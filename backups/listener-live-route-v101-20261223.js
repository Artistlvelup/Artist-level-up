async function listenerLiveRoute(request, env, session, url) {
  const cors = corsHeaders(request, env);
  const path = url.pathname;
  const now = new Date().toISOString();

  if (path === "/api/live/discover" && request.method === "GET") {
    const staleCutoff = new Date(Date.now() - 60000).toISOString();
    await env.DB.prepare(
      "UPDATE listener_live_sessions SET status='ended',ended_at=?,updated_at=? WHERE status='live' AND id IN (" +
      "SELECT l.id FROM listener_live_sessions l LEFT JOIN listener_live_participants p ON p.listener_live_session_id=l.id AND p.role='host' " +
      "WHERE p.id IS NULL OR p.left_at IS NOT NULL OR p.last_seen_at<?)"
    ).bind(now, now, staleCutoff).run();
    await env.DB.prepare(
      "UPDATE listener_live_participants SET left_at=?,last_seen_at=? WHERE left_at IS NULL AND listener_live_session_id IN " +
      "(SELECT id FROM listener_live_sessions WHERE status='ended' AND ended_at=?)"
    ).bind(now, now, now).run();
    const cutoff = new Date(Date.now() - 45000).toISOString();
    const [artists, listeners] = await Promise.all([
      env.DB.prepare(
        "SELECT l.id,l.title,l.cover_url,l.room_name,l.started_at,a.id AS artist_id,a.artist_name,'artist' AS host_type," +
        "(SELECT COUNT(*) FROM live_participants p WHERE p.live_session_id=l.id AND p.role='viewer' AND p.left_at IS NULL AND p.last_seen_at>=?) AS viewer_count " +
        "FROM live_sessions l JOIN artists a ON a.id=l.artist_id WHERE l.status='live' AND a.suspended=0 " +
        "ORDER BY l.started_at DESC LIMIT 50"
      ).bind(cutoff).all(),
      env.DB.prepare(
        "SELECT l.id,l.title,l.cover_url,l.room_name,l.started_at,NULL AS artist_id," +
        "COALESCE(NULLIF(p.display_name,''),'Listener') AS artist_name,'listener' AS host_type," +
        "(SELECT COUNT(*) FROM listener_live_participants lp WHERE lp.listener_live_session_id=l.id AND lp.role='viewer' AND lp.left_at IS NULL AND lp.last_seen_at>=?) AS viewer_count " +
        "FROM listener_live_sessions l JOIN app_users u ON u.user_id=l.host_user_id AND u.status='active' " +
        "LEFT JOIN profiles p ON p.id=l.host_user_id WHERE l.status='live' ORDER BY l.started_at DESC LIMIT 50"
      ).bind(cutoff).all()
    ]);
    const lives = [...(artists.results || []), ...(listeners.results || [])]
      .sort((a,b) => String(b.started_at || "").localeCompare(String(a.started_at || ""))).slice(0,50);
    return json({ lives }, 200, cors);
  }

  if (!session) return null;

  if (path === "/api/me/live/listener-earnings" && request.method === "GET") {
    const [totals, history] = await Promise.all([
      env.DB.prepare(
        "SELECT COALESCE(SUM(amount_ngn),0) AS total_earned_ngn," +
        "COALESCE(SUM(CASE WHEN status='available' THEN amount_ngn ELSE 0 END),0) AS available_ngn," +
        "COALESCE(SUM(CASE WHEN status='pending' THEN amount_ngn ELSE 0 END),0) AS pending_ngn " +
        "FROM live_listener_cash_ledger WHERE listener_user_id=?"
      ).bind(session.user_id).first(),
      env.DB.prepare(
        "SELECT l.amount_ngn,l.coin_equivalent,l.created_at,t.listener_live_session_id,t.gift_key " +
        "FROM live_listener_cash_ledger l JOIN live_gift_transactions t ON t.id=l.transaction_id " +
        "WHERE l.listener_user_id=? ORDER BY l.created_at DESC LIMIT 30"
      ).bind(session.user_id).all()
    ]);
    return json({
      ok:true,currency:"NGN",source:"Listener-hosted LIVE gifts only",
      total_earned_ngn:Number(totals?.total_earned_ngn||0),
      available_ngn:Number(totals?.available_ngn||0),
      pending_ngn:Number(totals?.pending_ngn||0),
      minimum_withdrawal_ngn:50000,transactions:history.results||[],withdrawals_enabled:false
    },200,cors);
  }

  if (path === "/api/me/live/status" && request.method === "GET") {
    const row = await env.DB.prepare(
      "SELECT l.id,l.title,l.cover_url,l.room_name,l.status,l.started_at,l.ended_at," +
      "COALESCE(NULLIF(p.display_name,''),'Listener') AS artist_name,'listener' AS host_type " +
      "FROM listener_live_sessions l LEFT JOIN profiles p ON p.id=l.host_user_id " +
      "WHERE l.host_user_id=? AND l.status='live' ORDER BY l.started_at DESC LIMIT 1"
    ).bind(session.user_id).first();
    if (row) return json({live:row},200,cors);
    return null;
  }

  if (path === "/api/me/live/start" && request.method === "POST") {
    const account = await env.DB.prepare(
      "SELECT COALESCE(uat.account_type,'member') AS account_type,u.is_anonymous,c.email_verified_at " +
      "FROM app_users u LEFT JOIN user_account_types uat ON uat.user_id=u.user_id " +
      "LEFT JOIN app_credentials c ON c.user_id=u.user_id WHERE u.user_id=? AND u.status='active' LIMIT 1"
    ).bind(session.user_id).first();
    if (account?.account_type !== "member") return null;
    if (Number(account.is_anonymous) !== 0 || !account.email_verified_at) {
      return json({error:"A verified member account is required to host LIVE."},403,cors);
    }
    const subscription = await env.DB.prepare(
      "SELECT plan,status,starts_at,expires_at FROM artist_pro_subscriptions WHERE user_id=? LIMIT 1"
    ).bind(session.user_id).first();
    const subscriptionActive = !!subscription && subscription.status === "active" &&
      ["Monthly","Yearly"].includes(subscription.plan) &&
      Date.parse(subscription.starts_at) <= Date.now() && Date.parse(subscription.expires_at) > Date.now();
    if (!subscriptionActive) {
      return json({error:"An active Pro subscription is required for listeners to host LIVE. Open Pro Membership to subscribe."},403,cors);
    }
    const body = await readJson(request);
    const title = cleanText(body?.title,120,true);
    if (!title) return json({error:"Enter a title for your LIVE room."},400,cors);
    const existing = await env.DB.prepare(
      "SELECT id FROM listener_live_sessions WHERE host_user_id=? AND status='live' LIMIT 1"
    ).bind(session.user_id).first();
    if (existing) return json({error:"You already have a live broadcast running."},409,cors);
    const id = crypto.randomUUID();
    const roomName = "alu-listener-live-" + id;
    let access;
    try { access = await createLiveKitAccessToken(env,session.user_id,roomName,true); }
    catch (error) {
      if (error?.message === "LIVEKIT_NOT_CONFIGURED") return json({error:"LIVE_STREAM_PROVIDER_NOT_CONFIGURED"},503,cors);
      throw error;
    }
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO listener_live_sessions (id,host_user_id,room_name,title,status,started_at,created_at,updated_at) VALUES (?,?,?,?,'live',?,?,?)"
      ).bind(id,session.user_id,roomName,title,now,now,now),
      env.DB.prepare(
        "INSERT INTO listener_live_participants (id,listener_live_session_id,user_id,role,joined_at,last_seen_at,left_at) VALUES (?,?,?,'host',?,?,NULL)"
      ).bind(crypto.randomUUID(),id,session.user_id,now,now)
    ]);
    const profile = await env.DB.prepare(
      "SELECT COALESCE(NULLIF(display_name,''),'Listener') AS display_name FROM profiles WHERE id=? LIMIT 1"
    ).bind(session.user_id).first();
    return json({
      live:{id,title,room_name:roomName,artist_name:profile?.display_name||"Listener",host_type:"listener",started_at:now},
      token:access.token,server_url:access.serverUrl
    },201,cors);
  }

  if (path === "/api/me/live/end" && request.method === "POST") {
    const body = await readJson(request);
    const liveId = cleanText(body?.live_id,80,true);
    const row = await env.DB.prepare(
      "SELECT id FROM listener_live_sessions WHERE id=? AND host_user_id=? AND status='live' LIMIT 1"
    ).bind(liveId,session.user_id).first();
    if (!row) return null;
    await env.DB.batch([
      env.DB.prepare("UPDATE listener_live_sessions SET status='ended',ended_at=?,updated_at=? WHERE id=? AND host_user_id=? AND status='live'").bind(now,now,liveId,session.user_id),
      env.DB.prepare("UPDATE listener_live_participants SET left_at=?,last_seen_at=? WHERE listener_live_session_id=? AND left_at IS NULL").bind(now,now,liveId)
    ]);
    return json({ok:true,ended_at:now},200,cors);
  }

  const routeMatch = path.match(new RegExp("^/api/live/([0-9a-f-]{36})(?:/(join|leave|heartbeat|chat|like|gifts))?$"));
  if (!routeMatch) return null;
  const liveId = routeMatch[1], action = routeMatch[2] || "";
  const live = await env.DB.prepare(
    "SELECT l.id,l.host_user_id,l.room_name,l.title,l.status,l.started_at," +
    "COALESCE(NULLIF(p.display_name,''),'Listener') AS artist_name " +
    "FROM listener_live_sessions l JOIN app_users u ON u.user_id=l.host_user_id AND u.status='active' " +
    "LEFT JOIN profiles p ON p.id=l.host_user_id WHERE l.id=? LIMIT 1"
  ).bind(liveId).first();
  if (!live) return null;

  if (action === "join" && request.method === "POST") {
    if (live.status !== "live") return json({error:"This LIVE broadcast has ended."},410,cors);
    const host = live.host_user_id === session.user_id;
    let access;
    try { access = await createLiveKitAccessToken(env,session.user_id,live.room_name,host); }
    catch (error) { if (error?.message === "LIVEKIT_NOT_CONFIGURED") return json({error:"LIVE_STREAM_PROVIDER_NOT_CONFIGURED"},503,cors); throw error; }
    await env.DB.prepare(
      "INSERT INTO listener_live_participants (id,listener_live_session_id,user_id,role,joined_at,last_seen_at,left_at) " +
      "VALUES (?,?,?,?,?,?,NULL) ON CONFLICT(listener_live_session_id,user_id) " +
      "DO UPDATE SET role=excluded.role,last_seen_at=excluded.last_seen_at,left_at=NULL"
    ).bind(crypto.randomUUID(),liveId,session.user_id,host?"host":"viewer",now,now).run();
    const likes = await env.DB.prepare(
      "SELECT COUNT(*) AS total FROM listener_live_like_events WHERE listener_live_session_id=?"
    ).bind(liveId).first();
    return json({
      live:{...live,host_type:"listener",like_count:Number(likes?.total||0)},
      role:host?"host":"viewer",token:access.token,server_url:access.serverUrl
    },200,cors);
  }

  if (action === "leave" && request.method === "POST") {
    await env.DB.prepare(
      "UPDATE listener_live_participants SET left_at=?,last_seen_at=? WHERE listener_live_session_id=? AND user_id=?"
    ).bind(now,now,liveId,session.user_id).run();
    return json({ok:true},200,cors);
  }

  if (action === "heartbeat" && request.method === "POST") {
    const updated = await env.DB.prepare(
      "UPDATE listener_live_participants SET last_seen_at=? WHERE listener_live_session_id=? AND user_id=? AND left_at IS NULL"
    ).bind(now,liveId,session.user_id).run();
    if (!updated.meta?.changes) return json({error:"Join this LIVE room first."},403,cors);
    const cutoff = new Date(Date.now()-45000).toISOString();
    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS total FROM listener_live_participants WHERE listener_live_session_id=? AND role='viewer' AND left_at IS NULL AND last_seen_at>=?"
    ).bind(liveId,cutoff).first();
    const likes = await env.DB.prepare(
      "SELECT COUNT(*) AS total FROM listener_live_like_events WHERE listener_live_session_id=?"
    ).bind(liveId).first();
    return json({ok:true,viewer_count:Number(count?.total||0),likes:Number(likes?.total||0)},200,cors);
  }

  if (action === "chat" && (request.method === "GET" || request.method === "POST")) {
    const participant = await env.DB.prepare(
      "SELECT id FROM listener_live_participants WHERE listener_live_session_id=? AND user_id=? AND left_at IS NULL LIMIT 1"
    ).bind(liveId,session.user_id).first();
    if (!participant) return json({error:"Join this LIVE room before using chat."},403,cors);
    if (request.method === "GET") {
      const rows = await env.DB.prepare(
        "SELECT id,user_id,display_name,message,created_at FROM listener_live_chat_messages " +
        "WHERE listener_live_session_id=? AND moderation_status='visible' ORDER BY created_at DESC LIMIT 50"
      ).bind(liveId).all();
      return json({messages:(rows.results||[]).reverse()},200,cors);
    }
    const body = await readJson(request);
    const message = typeof body?.message === "string" ? body.message.trim().slice(0,500) : "";
    if (!message) return json({error:"Enter a message first."},400,cors);
    const recent = await env.DB.prepare(
      "SELECT id FROM listener_live_chat_messages WHERE user_id=? AND created_at>=? ORDER BY created_at DESC LIMIT 1"
    ).bind(session.user_id,new Date(Date.now()-1200).toISOString()).first();
    if (recent) return json({error:"Please wait a moment before sending another comment."},429,cors);
    const profile = await env.DB.prepare(
      "SELECT COALESCE(NULLIF(a.artist_name,''),NULLIF(p.display_name,''),'Member') AS display_name " +
      "FROM app_users u LEFT JOIN artists a ON a.user_id=u.user_id LEFT JOIN profiles p ON p.id=u.user_id " +
      "WHERE u.user_id=? LIMIT 1"
    ).bind(session.user_id).first();
    const messageId = crypto.randomUUID();
    const displayName = profile?.display_name || "Member";
    await env.DB.prepare(
      "INSERT INTO listener_live_chat_messages (id,listener_live_session_id,user_id,display_name,message,moderation_status,created_at) " +
      "VALUES (?,?,?,?,?,'visible',?)"
    ).bind(messageId,liveId,session.user_id,displayName,message,now).run();
    return json({message:{id:messageId,user_id:session.user_id,display_name:displayName,message,created_at:now}},201,cors);
  }

  if (action === "gifts" && request.method === "GET") {
    const gifts = await env.DB.prepare(
      "SELECT gift_key,name,coin_cost,animation_key,is_active,sort_order FROM live_gift_catalog ORDER BY sort_order ASC"
    ).all();
    return json({gifts:gifts.results||[]},200,cors);
  }

  if (action === "gifts" && request.method === "POST") {
    if (live.status !== "live") return json({error:"This LIVE has ended."},410,cors);
    if (live.host_user_id === session.user_id) return json({error:"Hosts cannot send gifts to their own LIVE."},400,cors);
    const participant = await env.DB.prepare(
      "SELECT id FROM listener_live_participants WHERE listener_live_session_id=? AND user_id=? AND role='viewer' AND left_at IS NULL LIMIT 1"
    ).bind(liveId,session.user_id).first();
    if (!participant) return json({error:"Join this LIVE before sending a gift."},403,cors);
    const body = await readJson(request), giftKey = cleanText(body?.gift_key,40,true);
    const gift = await env.DB.prepare(
      "SELECT gift_key,name,coin_cost,animation_key FROM live_gift_catalog WHERE gift_key=? AND is_active=1 LIMIT 1"
    ).bind(giftKey).first();
    if (!gift) return json({error:"This gift is not available yet."},404,cors);
    if (Number(env.LIVE_GIFT_PLATFORM_FEE_BPS) !== 6000) {
      return json({error:"LIVE gifts remain closed until the approved platform allocation is configured."},503,cors);
    }
    const totalCoins = Number(gift.coin_cost);
    if (!Number.isSafeInteger(totalCoins) || totalCoins <= 0 || totalCoins % 5 !== 0) {
      return json({error:"This gift cannot be split exactly under the listener 20/60/20 allocation."},409,cors);
    }
    const subscription = await env.DB.prepare(
      "SELECT plan,status,starts_at,expires_at FROM artist_pro_subscriptions WHERE user_id=? LIMIT 1"
    ).bind(live.host_user_id).first();
    const hostProActive = !!subscription && subscription.status === "active" &&
      ["Monthly","Yearly"].includes(subscription.plan) &&
      Date.parse(subscription.starts_at) <= Date.now() && Date.parse(subscription.expires_at) > Date.now();
    if (!hostProActive) return json({error:"The listener host's Pro subscription is no longer active."},403,cors);

    const listenerShare = Math.floor(totalCoins * 0.20);
    const reserveShare = Math.floor(totalCoins * 0.20);
    const ownerShare = totalCoins - listenerShare - reserveShare;
    const senderKey = "user:" + session.user_id;
    const reserveKey = "platform:live-operating-reserve";
    const ownerKey = "platform:live-owner-share";
    const txId = crypto.randomUUID(), reference = "livegift:" + txId, amountNgn = totalCoins * 15;
    await env.DB.batch([
      env.DB.prepare(
        "INSERT OR IGNORE INTO live_gift_wallets (account_key,account_type,owner_user_id,balance_coins,created_at,updated_at) VALUES (?,'user',?,0,?,?)"
      ).bind(senderKey,session.user_id,now,now),
      env.DB.prepare(
        "INSERT OR IGNORE INTO live_gift_wallets (account_key,account_type,owner_user_id,balance_coins,created_at,updated_at) VALUES (?,'platform',NULL,0,?,?)"
      ).bind(reserveKey,now,now),
      env.DB.prepare(
        "INSERT OR IGNORE INTO live_gift_wallets (account_key,account_type,owner_user_id,balance_coins,created_at,updated_at) VALUES (?,'platform',NULL,0,?,?)"
      ).bind(ownerKey,now,now),
      env.DB.prepare(
        "INSERT INTO live_gift_transactions (id,reference,transaction_type,live_session_id,listener_live_session_id,sender_user_id,recipient_user_id,gift_key,coin_amount,created_at) " +
        "SELECT ?,?,'gift',NULL,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM live_gift_wallets WHERE account_key=? AND balance_coins>=?) " +
        "AND EXISTS (SELECT 1 FROM live_gift_catalog WHERE gift_key=? AND is_active=1)"
      ).bind(txId,reference,liveId,session.user_id,live.host_user_id,gift.gift_key,totalCoins,now,senderKey,totalCoins,gift.gift_key),
      env.DB.prepare(
        "UPDATE live_gift_wallets SET balance_coins=balance_coins-?,updated_at=? WHERE account_key=? AND balance_coins>=? AND EXISTS (SELECT 1 FROM live_gift_transactions WHERE id=?)"
      ).bind(totalCoins,now,senderKey,totalCoins,txId),
      env.DB.prepare(
        "INSERT INTO live_listener_cash_ledger (id,transaction_id,listener_user_id,amount_ngn,coin_equivalent,created_at) " +
        "SELECT ?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM live_gift_transactions WHERE id=?) AND ?>0"
      ).bind(crypto.randomUUID(),txId,live.host_user_id,listenerShare*15,listenerShare,now,txId,listenerShare),
      env.DB.prepare(
        "UPDATE live_gift_wallets SET balance_coins=balance_coins+?,updated_at=? WHERE account_key=? AND EXISTS (SELECT 1 FROM live_gift_transactions WHERE id=?)"
      ).bind(reserveShare,now,reserveKey,txId),
      env.DB.prepare(
        "UPDATE live_gift_wallets SET balance_coins=balance_coins+?,updated_at=? WHERE account_key=? AND EXISTS (SELECT 1 FROM live_gift_transactions WHERE id=?)"
      ).bind(ownerShare,now,ownerKey,txId),
      env.DB.prepare(
        "INSERT INTO live_gift_ledger (id,transaction_id,account_key,amount_coins,created_at) SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM live_gift_transactions WHERE id=?) AND ?<>0"
      ).bind(crypto.randomUUID(),txId,senderKey,-totalCoins,now,txId,-totalCoins),
      env.DB.prepare(
        "INSERT INTO live_gift_ledger (id,transaction_id,account_key,amount_coins,created_at) SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM live_gift_transactions WHERE id=?) AND ?<>0"
      ).bind(crypto.randomUUID(),txId,reserveKey,reserveShare,now,txId,reserveShare),
      env.DB.prepare(
        "INSERT INTO live_gift_ledger (id,transaction_id,account_key,amount_coins,created_at) SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM live_gift_transactions WHERE id=?) AND ?<>0"
      ).bind(crypto.randomUUID(),txId,ownerKey,ownerShare,now,txId,ownerShare),
      env.DB.prepare(
        "INSERT INTO live_listener_gift_financial_allocations (id,transaction_id,coin_total,amount_ngn,listener_coins,reserve_coins,owner_coins,created_at) " +
        "SELECT ?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM live_gift_transactions WHERE id=?)"
      ).bind(crypto.randomUUID(),txId,totalCoins,amountNgn,listenerShare,reserveShare,ownerShare,now,txId)
    ]);
    const result = await env.DB.prepare("SELECT id FROM live_gift_transactions WHERE id=?").bind(txId).first();
    if (!result) return json({error:"Not enough coins in your wallet."},409,cors);
    const balance = await env.DB.prepare("SELECT balance_coins FROM live_gift_wallets WHERE account_key=?").bind(senderKey).first();
    return json({
      ok:true,gift:{gift_key:gift.gift_key,name:gift.name,coin_cost:gift.coin_cost,animation_key:gift.animation_key},
      balance_coins:Number(balance?.balance_coins||0),transaction_id:txId,
      allocation:{listener_percent:20,main_account_percent:60,reserve_percent:20}
    },201,cors);
  }

  if (action === "like" && request.method === "POST") {
    const participant = await env.DB.prepare(
      "SELECT id FROM listener_live_participants WHERE listener_live_session_id=? AND user_id=? AND left_at IS NULL LIMIT 1"
    ).bind(liveId,session.user_id).first();
    if (!participant) return json({error:"Join this LIVE room before liking."},403,cors);
    await env.DB.prepare(
      "INSERT INTO listener_live_like_events (id,listener_live_session_id,user_id,created_at) VALUES (?,?,?,?)"
    ).bind(crypto.randomUUID(),liveId,session.user_id,now).run();
    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS total FROM listener_live_like_events WHERE listener_live_session_id=?"
    ).bind(liveId).first();
    return json({ok:true,likes:Number(count?.total||0)},200,cors);
  }
  return json({error:"Method not allowed"},405,cors);
}
