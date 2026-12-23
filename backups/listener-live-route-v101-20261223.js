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

