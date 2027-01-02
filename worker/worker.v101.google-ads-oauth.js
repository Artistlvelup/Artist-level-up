var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// V101 push self-test endpoint deployment trigger
// workers/auth/password-auth.js
var PASSWORD_ITERATIONS = 1e5;
var VERIFY_TTL_SECONDS = 60 * 60 * 24;
var RATE_WINDOW_SECONDS = 15 * 60;
var RATE_MAX_ATTEMPTS = 8;
function response(data, status, cors) {
  const headers = new Headers(cors);
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(JSON.stringify(data), { status, headers });
}
__name(response, "response");
function encode(bytes) {
  let binary = "";
  for (const byte of bytes)
    binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
__name(encode, "encode");
function decode(value) {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}
__name(decode, "decode");
async function derivePassword(password, salt, iterations = PASSWORD_ITERATIONS) {
  const material = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    material,
    256
  );
  return encode(new Uint8Array(bits));
}
__name(derivePassword, "derivePassword");
function requirePepper(env) {
  const pepper = String(env.SESSION_PEPPER || "");
  if (pepper.length < 32)
    throw new Error("SESSION_PEPPER_NOT_CONFIGURED");
  return pepper;
}
__name(requirePepper, "requirePepper");
async function hashToken(token, pepper) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(pepper + ":" + token)
  );
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
__name(hashToken, "hashToken");
function validEmail(value) {
  return typeof value === "string" && value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}
__name(validEmail, "validEmail");
function validPassword(value) {
  return typeof value === "string" && value.length >= 12 && value.length <= 128 && !/[\u0000-\u001f\u007f]/.test(value);
}
__name(validPassword, "validPassword");
async function readBody(request) {
  const type = request.headers.get("Content-Type") || "";
  if (!type.toLowerCase().includes("application/json"))
    return null;
  const raw = await request.text();
  if (new TextEncoder().encode(raw).byteLength > 8192)
    return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}
__name(readBody, "readBody");
async function rateAllowed(env, key, now) {
  const row = await env.DB.prepare(
    "SELECT window_started_at, attempts, blocked_until FROM app_auth_rate_limits WHERE bucket_key = ? LIMIT 1"
  ).bind(key).first();
  if (row?.blocked_until && row.blocked_until > now)
    return false;
  if (!row || now - row.window_started_at >= RATE_WINDOW_SECONDS) {
    await env.DB.prepare(
      "INSERT INTO app_auth_rate_limits (bucket_key, window_started_at, attempts, blocked_until) VALUES (?, ?, 1, NULL) ON CONFLICT(bucket_key) DO UPDATE SET window_started_at = excluded.window_started_at, attempts = 1, blocked_until = NULL"
    ).bind(key, now).run();
    return true;
  }
  if (row.attempts >= RATE_MAX_ATTEMPTS) {
    await env.DB.prepare(
      "UPDATE app_auth_rate_limits SET blocked_until = ? WHERE bucket_key = ?"
    ).bind(now + RATE_WINDOW_SECONDS, key).run();
    return false;
  }
  await env.DB.prepare(
    "UPDATE app_auth_rate_limits SET attempts = attempts + 1 WHERE bucket_key = ?"
  ).bind(key).run();
  return true;
}
__name(rateAllowed, "rateAllowed");
async function sendVerificationEmail(env, email, token) {
  const apiKey = String(env.RESEND_API_KEY || "");
  const from = String(env.AUTH_EMAIL_FROM || "");
  const appUrl = String(env.APP_PUBLIC_URL || "");
  if (!apiKey || !from || !/^https:\/\//i.test(appUrl)) {
    throw new Error("EMAIL_DELIVERY_NOT_CONFIGURED");
  }
  const verifyUrl = appUrl.replace(/\/$/, "") + "/?auth_verify=" + encodeURIComponent(token);
  const result = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({
      from,
      to: [email],
      subject: "Verify your Artist Level Up account",
      html: '<p>Welcome to Artist Level Up.</p><p><a href="' + verifyUrl + '">Verify your email address</a></p><p>This link expires in 24 hours. If you did not create this account, ignore this email.</p>'
    })
  });
  if (!result.ok)
    throw new Error("EMAIL_DELIVERY_FAILED");
}
__name(sendVerificationEmail, "sendVerificationEmail");
async function registerPasswordAccount(request, env, cors) {
  const body = await readBody(request);
  if (!body)
    return response({ error: "INVALID_JSON" }, 400, cors);
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const password = body.password;
  const accountType = body.account_type === "artist" ? "artist" : "member";
  const artistName = accountType === "artist" && typeof body.artist_name === "string" ? body.artist_name.trim().slice(0, 100) : "";
  const artistCountry = accountType === "artist" && typeof body.artist_country === "string" ? body.artist_country.trim().slice(0, 80) : "Nigeria";
  if (accountType === "artist" && !artistName) return response({ error: "Artist or stage name is required." }, 400, cors);
  if (!validEmail(email) || !validPassword(password)) {
    return response({ error: "Use a valid email and a password of at least 12 characters." }, 400, cors);
  }
  if (!env.RESEND_API_KEY || !env.AUTH_EMAIL_FROM || !env.APP_PUBLIC_URL) {
    return response({ error: "Email verification is not configured yet." }, 503, cors);
  }
  const now = Math.floor(Date.now() / 1e3);
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (!await rateAllowed(env, "register:ip:" + ip, now) || !await rateAllowed(env, "register:email:" + email, now)) {
    return response({ error: "Too many attempts. Please try again later." }, 429, cors);
  }
  const existing = await env.DB.prepare(
    "SELECT user_id FROM app_credentials WHERE email_normalized = ? LIMIT 1"
  ).bind(email).first();
  if (existing)
    return response({ error: "An account with this email already exists." }, 409, cors);
  const userId = crypto.randomUUID();
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const passwordHash = await derivePassword(password, salt);
  const saltText = encode(salt);
  const tokenBytes = crypto.getRandomValues(new Uint8Array(32));
  const token = encode(tokenBytes);
  const tokenHash = await hashToken(token, requirePepper(env));
  const expiresAt = now + VERIFY_TTL_SECONDS;
  try {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO app_users (user_id, is_anonymous, status, created_at, updated_at) VALUES (?, 0, 'active', ?, ?)"
      ).bind(userId, now, now),
      env.DB.prepare(
        "INSERT INTO app_credentials (user_id, email_normalized, password_hash, password_salt, password_iterations, email_verified_at, password_changed_at) VALUES (?, ?, ?, ?, ?, NULL, ?)"
      ).bind(userId, email, passwordHash, saltText, PASSWORD_ITERATIONS, now),
      env.DB.prepare(
        "INSERT INTO app_email_verification_tokens (token_hash, user_id, email_normalized, created_at, expires_at, consumed_at) VALUES (?, ?, ?, ?, ?, NULL)"
      ).bind(tokenHash, userId, email, now, expiresAt),
      env.DB.prepare(
        "INSERT INTO user_account_types (user_id, account_type, artist_name, artist_country, created_at) VALUES (?, ?, ?, ?, ?)"
      ).bind(userId, accountType, accountType === "artist" ? artistName : null, artistCountry, now)
    ]);
    await sendVerificationEmail(env, email, token);
  } catch (error) {
    try {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM app_email_verification_tokens WHERE user_id = ?").bind(userId),
        env.DB.prepare("DELETE FROM app_credentials WHERE user_id = ?").bind(userId),
        env.DB.prepare("DELETE FROM app_users WHERE user_id = ? AND is_anonymous = 0").bind(userId)
      ]);
    } catch (cleanupError) {
      console.error("V101 registration rollback error", cleanupError?.message || cleanupError);
    }
    console.error("V101 registration delivery error", error?.message || error);
    return response({ error: error?.message === "EMAIL_DELIVERY_NOT_CONFIGURED" ? "Email verification is not configured yet." : "We could not complete registration. Please try again." }, 503, cors);
  }
  return response({ ok: true, verificationRequired: true }, 202, cors);
}
__name(registerPasswordAccount, "registerPasswordAccount");
async function resendPasswordVerification(request, env, cors) {
  const body = await readBody(request);
  if (!body)
    return response({ error: "INVALID_JSON" }, 400, cors);
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!validEmail(email))
    return response({ ok: true, message: "If the account needs verification, an email will be sent." }, 202, cors);
  const now = Math.floor(Date.now() / 1e3);
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (!await rateAllowed(env, "resend:ip:" + ip, now) || !await rateAllowed(env, "resend:email:" + email, now)) {
    return response({ error: "Too many attempts. Please try again later." }, 429, cors);
  }
  const row = await env.DB.prepare(
    "SELECT c.user_id FROM app_credentials c JOIN app_users u ON u.user_id = c.user_id WHERE c.email_normalized = ? AND c.email_verified_at IS NULL AND u.status = 'active' AND u.is_anonymous = 0 LIMIT 1"
  ).bind(email).first();
  if (row) {
    const token = encode(crypto.getRandomValues(new Uint8Array(32)));
    const tokenHash = await hashToken(token, requirePepper(env));
    await env.DB.prepare(
      "INSERT INTO app_email_verification_tokens (token_hash, user_id, email_normalized, created_at, expires_at, consumed_at) VALUES (?, ?, ?, ?, ?, NULL)"
    ).bind(tokenHash, row.user_id, email, now, now + VERIFY_TTL_SECONDS).run();
    try {
      await sendVerificationEmail(env, email, token);
      await env.DB.prepare(
        "UPDATE app_email_verification_tokens SET consumed_at = ? WHERE user_id = ? AND token_hash <> ? AND consumed_at IS NULL"
      ).bind(now, row.user_id, tokenHash).run();
    } catch (error) {
      await env.DB.prepare(
        "UPDATE app_email_verification_tokens SET consumed_at = ? WHERE token_hash = ? AND consumed_at IS NULL"
      ).bind(now, tokenHash).run();
      console.error("V101 resend verification error", error?.message || error);
    }
  }
  return response({ ok: true, message: "If the account needs verification, an email will be sent." }, 202, cors);
}
__name(resendPasswordVerification, "resendPasswordVerification");
async function verifyPasswordAccount(request, env, cors) {
  const body = await readBody(request);
  const token = typeof body?.token === "string" ? body.token : "";
  if (token.length < 40 || token.length > 128) {
    return response({ error: "Invalid or expired verification link." }, 400, cors);
  }
  const now = Math.floor(Date.now() / 1e3);
  const tokenHash = await hashToken(token, requirePepper(env));
  const row = await env.DB.prepare(
    "SELECT user_id FROM app_email_verification_tokens WHERE token_hash = ? AND consumed_at IS NULL AND expires_at > ? LIMIT 1"
  ).bind(tokenHash, now).first();
  if (!row)
    return response({ error: "Invalid or expired verification link." }, 400, cors);
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE app_credentials SET email_verified_at = ? WHERE user_id = ? AND email_verified_at IS NULL"
    ).bind(now, row.user_id),
    env.DB.prepare(
      "UPDATE app_email_verification_tokens SET consumed_at = ? WHERE token_hash = ? AND consumed_at IS NULL"
    ).bind(now, tokenHash)
  ]);
  return response({ ok: true, verified: true }, 200, cors);
}
__name(verifyPasswordAccount, "verifyPasswordAccount");
async function requestPasswordReset(request, env, cors) {
  const body = await readBody(request);
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!validEmail(email))
    return response({ error: "Enter a valid email address." }, 400, cors);
  if (!env.RESEND_API_KEY || !env.AUTH_EMAIL_FROM || !env.APP_PUBLIC_URL) {
    return response({ error: "Email password reset is not configured yet." }, 503, cors);
  }
  const now = Math.floor(Date.now() / 1e3);
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (!await rateAllowed(env, "pwreset:ip:" + ip, now) || !await rateAllowed(env, "pwreset:email:" + email, now)) {
    return response({ error: "Too many attempts. Please try again later." }, 429, cors);
  }
  const row = await env.DB.prepare(
    "SELECT c.user_id FROM app_credentials c JOIN app_users u ON u.user_id = c.user_id WHERE c.email_normalized = ? AND c.email_verified_at IS NOT NULL AND u.status = 'active' AND u.is_anonymous = 0 LIMIT 1"
  ).bind(email).first();
  if (row) {
    const token = encode(crypto.getRandomValues(new Uint8Array(32)));
    const tokenHash = await hashToken("password-reset:" + token, requirePepper(env));
    const expiresAt = now + 30 * 60;
    await env.DB.prepare(
      "INSERT INTO app_email_verification_tokens (token_hash, user_id, email_normalized, created_at, expires_at, consumed_at) VALUES (?, ?, ?, ?, ?, NULL)"
    ).bind(tokenHash, row.user_id, email, now, expiresAt).run();
    const resetUrl = String(env.APP_PUBLIC_URL).replace(/\/$/, "") + "/?auth_reset=" + encodeURIComponent(token);
    try {
      const sent = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + String(env.RESEND_API_KEY),
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          from: String(env.AUTH_EMAIL_FROM),
          to: [email],
          subject: "Reset your Artist Level Up password",
          html: '<p>We received a request to reset your Artist Level Up password.</p><p><a href="' + resetUrl + '">Choose a new password</a></p><p>This link expires in 30 minutes. If you did not request this, ignore this email.</p>'
        })
      });
      if (!sent.ok)
        throw new Error("EMAIL_DELIVERY_FAILED");
    } catch (error) {
      await env.DB.prepare(
        "UPDATE app_email_verification_tokens SET consumed_at = ? WHERE token_hash = ? AND consumed_at IS NULL"
      ).bind(now, tokenHash).run();
      console.error("V101 password reset delivery error", error?.message || error);
      return response({ error: "We could not send your password reset link. Please try again." }, 503, cors);
    }
  }
  return response({
    ok: true,
    message: "If a verified account exists for that email, a password reset link has been sent."
  }, 200, cors);
}
__name(requestPasswordReset, "requestPasswordReset");
async function resetPasswordAccount(request, env, cors) {
  const body = await readBody(request);
  const token = typeof body?.token === "string" ? body.token : "";
  const password = body?.password;
  if (token.length < 40 || token.length > 128 || !validPassword(password)) {
    return response({ error: "Use a valid reset link and a password of at least 12 characters." }, 400, cors);
  }
  const now = Math.floor(Date.now() / 1e3);
  const tokenHash = await hashToken("password-reset:" + token, requirePepper(env));
  const row = await env.DB.prepare(
    "SELECT t.user_id FROM app_email_verification_tokens t JOIN app_users u ON u.user_id = t.user_id WHERE t.token_hash = ? AND t.consumed_at IS NULL AND t.expires_at > ? AND u.status = 'active' AND u.is_anonymous = 0 LIMIT 1"
  ).bind(tokenHash, now).first();
  if (!row) {
    return response({ error: "This password reset link is invalid or expired. Request a new one." }, 400, cors);
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const saltText = encode(salt);
  const passwordHash = await derivePassword(password, salt);
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE app_credentials SET password_hash = ?, password_salt = ?, password_iterations = ?, password_changed_at = ? WHERE user_id = ?"
    ).bind(passwordHash, saltText, PASSWORD_ITERATIONS, now, row.user_id),
    env.DB.prepare(
      "UPDATE app_email_verification_tokens SET consumed_at = ? WHERE token_hash = ? AND consumed_at IS NULL"
    ).bind(now, tokenHash)
  ]);
  return response({ ok: true, message: "Password updated. You can now log in." }, 200, cors);
}
__name(resetPasswordAccount, "resetPasswordAccount");
async function loginPasswordAccount(request, env, cors, createSession) {
  const body = await readBody(request);
  if (!body)
    return response({ error: "INVALID_JSON" }, 400, cors);
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const password = body.password;
  if (!validEmail(email) || typeof password !== "string" || password.length > 128) {
    return response({ error: "Invalid email or password." }, 400, cors);
  }
  const now = Math.floor(Date.now() / 1e3);
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (!await rateAllowed(env, "login:ip:" + ip, now) || !await rateAllowed(env, "login:email:" + email, now)) {
    return response({ error: "Too many attempts. Please try again later." }, 429, cors);
  }
  const row = await env.DB.prepare(
    "SELECT c.user_id, c.password_hash, c.password_salt, c.password_iterations, c.email_verified_at, u.status, u.is_anonymous, COALESCE(uat.account_type, 'member') AS account_type FROM app_credentials c JOIN app_users u ON u.user_id = c.user_id LEFT JOIN user_account_types uat ON uat.user_id = c.user_id WHERE c.email_normalized = ? LIMIT 1"
  ).bind(email).first();
  if (!row)
    return response({ error: "Invalid email or password." }, 401, cors);
  const actual = await derivePassword(password, decode(row.password_salt), row.password_iterations);
  if (actual !== row.password_hash || row.status !== "active" || row.is_anonymous !== 0) {
    return response({ error: "Invalid email or password." }, 401, cors);
  }
  if (!row.email_verified_at)
    return response({ error: "Please verify your email before signing in." }, 403, cors);
  const session = await createSession(env, row.user_id);
  return response({ ...session, role: row.account_type === "artist" ? "artist" : "member", accountType: row.account_type }, 200, cors);
}
__name(loginPasswordAccount, "loginPasswordAccount");
async function requestPasswordlessLogin(request, env, cors) {
  const body = await readBody(request);
  if (!body)
    return response({ error: "INVALID_JSON" }, 400, cors);
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!validEmail(email))
    return response({ error: "Enter a valid email address." }, 400, cors);
  if (!env.RESEND_API_KEY || !env.AUTH_EMAIL_FROM || !env.APP_PUBLIC_URL) {
    return response({ error: "Email login is not configured yet." }, 503, cors);
  }
  const now = Math.floor(Date.now() / 1e3);
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (!await rateAllowed(env, "magic-login:ip:" + ip, now) || !await rateAllowed(env, "magic-login:email:" + email, now)) {
    return response({ error: "Too many attempts. Please try again later." }, 429, cors);
  }
  const row = await env.DB.prepare(
    "SELECT c.user_id FROM app_credentials c JOIN app_users u ON u.user_id = c.user_id WHERE c.email_normalized = ? AND c.email_verified_at IS NOT NULL AND u.status = 'active' AND u.is_anonymous = 0 LIMIT 1"
  ).bind(email).first();
  if (row) {
    const token = encode(crypto.getRandomValues(new Uint8Array(32)));
    const tokenHash = await hashToken(token, requirePepper(env));
    const expiresAt = now + 15 * 60;
    await env.DB.prepare(
      "INSERT INTO app_login_link_tokens (token_hash, user_id, email_normalized, created_at, expires_at, consumed_at) VALUES (?, ?, ?, ?, ?, NULL)"
    ).bind(tokenHash, row.user_id, email, now, expiresAt).run();
    const loginUrl = env.APP_PUBLIC_URL.replace(/\/$/, "") + "/?auth_login=" + encodeURIComponent(token);
    try {
      const sent = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: "Bearer " + env.RESEND_API_KEY, "Content-Type": "application/json" },
        body: JSON.stringify({
          from: env.AUTH_EMAIL_FROM,
          to: [email],
          subject: "Your Artist Level Up sign-in link",
          html: '<p>Use the secure link below to sign in to Artist Level Up.</p><p><a href="' + loginUrl + '">Sign in to Artist Level Up</a></p><p>This link expires in 15 minutes and can only be used once. If you did not request it, ignore this email.</p>'
        })
      });
      if (!sent.ok)
        throw new Error("EMAIL_DELIVERY_FAILED");
    } catch (error) {
      await env.DB.prepare("UPDATE app_login_link_tokens SET consumed_at = ? WHERE token_hash = ? AND consumed_at IS NULL").bind(now, tokenHash).run();
      console.error("V101 login link delivery error", error?.message || error);
      return response({ error: "We could not send your login link. Please try again." }, 503, cors);
    }
  }
  return response({ ok: true, message: "If a verified account exists for this email, a sign-in link will be sent." }, 202, cors);
}
__name(requestPasswordlessLogin, "requestPasswordlessLogin");
async function verifyPasswordlessLogin(request, env, cors, createSession) {
  const body = await readBody(request);
  const token = typeof body?.token === "string" ? body.token : "";
  if (token.length < 40 || token.length > 128) {
    return response({ error: "This sign-in link is invalid or has expired." }, 400, cors);
  }
  const now = Math.floor(Date.now() / 1e3);
  const tokenHash = await hashToken(token, requirePepper(env));
  const row = await env.DB.prepare(
    "SELECT t.user_id, u.status, u.is_anonymous, c.email_verified_at FROM app_login_link_tokens t JOIN app_users u ON u.user_id = t.user_id JOIN app_credentials c ON c.user_id = t.user_id WHERE t.token_hash = ? AND t.consumed_at IS NULL AND t.expires_at > ? LIMIT 1"
  ).bind(tokenHash, now).first();
  if (!row || row.status !== "active" || row.is_anonymous !== 0 || !row.email_verified_at) {
    return response({ error: "This sign-in link is invalid or has expired." }, 400, cors);
  }
  const consumed = await env.DB.prepare(
    "UPDATE app_login_link_tokens SET consumed_at = ? WHERE token_hash = ? AND consumed_at IS NULL AND expires_at > ?"
  ).bind(now, tokenHash, now).run();
  if (!consumed?.meta?.changes)
    return response({ error: "This sign-in link has already been used." }, 400, cors);
  const session = await createSession(env, row.user_id);
  return response({ ...session, ok: true }, 200, cors);
}
__name(verifyPasswordlessLogin, "verifyPasswordlessLogin");

// workers/auth/worker.js
var SESSION_TTL_SECONDS = 60 * 60 * 24 * 30;
function allowedOrigins(env) {
  return new Set(String(env.ALLOWED_ORIGINS || "").split(",").map((x) => x.trim()).filter(Boolean));
}
__name(allowedOrigins, "allowedOrigins");
function corsHeaders(request, env) {
  const origin = request.headers.get("Origin") || "";
  const headers = new Headers({
    "Vary": "Origin",
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "86400"
  });
  if (allowedOrigins(env).has(origin)) {
    headers.set("Access-Control-Allow-Origin", origin);
  }
  return headers;
}
__name(corsHeaders, "corsHeaders");
function json(data, status, cors) {
  const headers = new Headers(cors);
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(JSON.stringify(data), { status, headers });
}
__name(json, "json");
function bearer(request) {
  const value = request.headers.get("Authorization") || "";
  const match = /^Bearer ([A-Za-z0-9_-]{40,})$/.exec(value);
  return match ? match[1] : null;
}
__name(bearer, "bearer");
function base64url(bytes) {
  let binary = "";
  for (const b of bytes)
    binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
__name(base64url, "base64url");
async function newToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return base64url(bytes);
}
__name(newToken, "newToken");
async function hashToken2(token, pepper) {
  const input = new TextEncoder().encode(pepper + ":" + token);
  const digest = await crypto.subtle.digest("SHA-256", input);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
__name(hashToken2, "hashToken");
var MAX_BODY_BYTES = 16 * 1024;
async function readJson(request) {
  const type = request.headers.get("Content-Type") || "";
  if (!type.toLowerCase().includes("application/json"))
    throw new Error("JSON_REQUIRED");
  const declared = Number(request.headers.get("Content-Length") || 0);
  if (declared > MAX_BODY_BYTES)
    throw new Error("BODY_TOO_LARGE");
  const raw = await request.text();
  if (new TextEncoder().encode(raw).byteLength > MAX_BODY_BYTES)
    throw new Error("BODY_TOO_LARGE");
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error("INVALID_JSON");
  }
}
__name(readJson, "readJson");
function cleanText(value, max, required = false) {
  if (value == null && !required)
    return null;
  if (typeof value !== "string")
    throw new Error("INVALID_FIELD");
  const clean = value.trim();
  if (required && !clean || clean.length > max)
    throw new Error("INVALID_FIELD");
  return clean || null;
}
__name(cleanText, "cleanText");
async function profileRoute(request, env, userId) {
  if (request.method === "GET") {
    const row2 = await env.DB.prepare(
      "SELECT id, display_name, avatar_url, role, created_at, updated_at FROM profiles WHERE id = ? LIMIT 1"
    ).bind(userId).first();
    return json({ profile: row2 || null }, 200, corsHeaders(request, env));
  }
  if (request.method !== "PUT")
    return null;
  const body = await readJson(request);
  const displayName = cleanText(body.display_name, 80);
  const avatarUrl = cleanText(body.avatar_url, 2048);
  const now = (/* @__PURE__ */ new Date()).toISOString();
  await env.DB.prepare(
    "INSERT INTO profiles (id, display_name, avatar_url, role, created_at, updated_at) VALUES (?, ?, ?, 'user', ?, ?) ON CONFLICT(id) DO UPDATE SET display_name = excluded.display_name, avatar_url = excluded.avatar_url, updated_at = excluded.updated_at"
  ).bind(userId, displayName, avatarUrl, now, now).run();
  const row = await env.DB.prepare(
    "SELECT id, display_name, avatar_url, role, created_at, updated_at FROM profiles WHERE id = ? LIMIT 1"
  ).bind(userId).first();
  return json({ profile: row }, 200, corsHeaders(request, env));
}
__name(profileRoute, "profileRoute");
async function artistRoute(request, env, userId) {
  const accountTypeRow = await env.DB.prepare("SELECT account_type FROM user_account_types WHERE user_id = ? LIMIT 1").bind(userId).first();
  if (accountTypeRow?.account_type !== "artist") {
    if (request.method === "GET")
      return json({ artist: null }, 200, corsHeaders(request, env));
    return json({ error: "Artist account required" }, 403, corsHeaders(request, env));
  }
  if (request.method === "GET") {
    let row2 = await env.DB.prepare(
      "SELECT id, user_id, artist_name, bio, genre, country, status, created_at, updated_at FROM artists WHERE user_id = ? LIMIT 1"
    ).bind(userId).first();
    if (!row2) {
      const account = await env.DB.prepare(
        "SELECT account_type, artist_name, artist_country FROM user_account_types WHERE user_id = ? LIMIT 1"
      ).bind(userId).first();
      if (account?.account_type === "artist" && account.artist_name) {
        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        await env.DB.prepare(
          "INSERT INTO artists (id, user_id, artist_name, bio, genre, country, status, created_at, updated_at, suspended) VALUES (?, ?, ?, '', '', ?, 'pending', ?, ?, 0) ON CONFLICT(user_id) DO NOTHING"
        ).bind(id, userId, account.artist_name, account.artist_country || "Nigeria", now, now).run();
        row2 = await env.DB.prepare(
          "SELECT id, user_id, artist_name, bio, genre, country, status, created_at, updated_at FROM artists WHERE user_id = ? LIMIT 1"
        ).bind(userId).first();
      }
    }
    return json({ artist: row2 || null }, 200, corsHeaders(request, env));
  }
  if (request.method === "PUT") {
    const body2 = await readJson(request);
    const artistName2 = cleanText(body2.artist_name, 100, true);
    const bio2 = cleanText(body2.bio, 2e3);
    const genre2 = cleanText(body2.genre, 80);
    const country2 = cleanText(body2.country, 80);
    if (!artistName2)
      return json({ error: "Artist name is required" }, 400, corsHeaders(request, env));
    const result = await env.DB.prepare(
      "UPDATE artists SET artist_name = ?, bio = ?, genre = ?, country = ?, updated_at = ? WHERE user_id = ? AND suspended = 0"
    ).bind(artistName2, bio2, genre2, country2, (/* @__PURE__ */ new Date()).toISOString(), userId).run();
    if (!result.meta?.changes)
      return json({ error: "Active artist account not found" }, 404, corsHeaders(request, env));
    const row2 = await env.DB.prepare(
      "SELECT id, user_id, artist_name, bio, genre, country, status, created_at, updated_at FROM artists WHERE user_id = ? LIMIT 1"
    ).bind(userId).first();
    return json({ artist: row2 }, 200, corsHeaders(request, env));
  }
  if (request.method !== "POST")
    return null;
  const body = await readJson(request);
  const artistName = cleanText(body.artist_name, 100, true);
  const bio = cleanText(body.bio, 2e3);
  const genre = cleanText(body.genre, 80);
  const country = cleanText(body.country, 80);
  const existing = await env.DB.prepare("SELECT id FROM artists WHERE user_id = ? LIMIT 1").bind(userId).first();
  if (existing)
    return json({ error: "Artist account already exists" }, 409, corsHeaders(request, env));
  const id = crypto.randomUUID();
  const now = (/* @__PURE__ */ new Date()).toISOString();
  await env.DB.prepare(
    "INSERT INTO artists (id, user_id, artist_name, bio, genre, country, status, created_at, updated_at, suspended) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, 0)"
  ).bind(id, userId, artistName, bio, genre, country, now, now).run();
  const row = await env.DB.prepare(
    "SELECT id, user_id, artist_name, bio, genre, country, status, created_at, updated_at FROM artists WHERE id = ? LIMIT 1"
  ).bind(id).first();
  return json({ artist: row }, 201, corsHeaders(request, env));
}
__name(artistRoute, "artistRoute");
async function songsRoute(request, env, userId, url) {
  const cors = corsHeaders(request, env);
  const artist = await env.DB.prepare(
    "SELECT id FROM artists WHERE user_id = ? AND suspended = 0 LIMIT 1"
  ).bind(userId).first();
  if (!artist)
    return json({ error: "Active artist account required" }, 403, cors);
  if (url.pathname === "/api/me/songs" && request.method === "GET") {
    const rows = await env.DB.prepare(
      "SELECT id, artist_id, title, genre, audio_url, cover_url, duration_seconds, status, created_at, updated_at FROM songs WHERE artist_id = ? ORDER BY created_at DESC LIMIT 100"
    ).bind(artist.id).all();
    return json({ songs: rows.results || [] }, 200, cors);
  }
  if (url.pathname === "/api/me/songs" && request.method === "POST") {
    const body = await readJson(request);
    if (body?.rights_confirmed !== true || body?.rights_statement_version !== "2026-12-21-v1") {
      return json({ error: "Confirm that you own or have permission to use this music before uploading." }, 400, cors);
    }
    const title = cleanText(body.title, 160, true);
    const genre = cleanText(body.genre, 80);
    const audioUrl = cleanText(body.audio_url, 2048, true);
    const coverUrl = cleanText(body.cover_url, 2048);
    if (!trustedR2ObjectUrl(audioUrl, env, artist.id, "audio")) {
      return json({ error: "AUDIO_URL_MUST_BE_AN_OWNED_R2_UPLOAD" }, 400, cors);
    }
    if (coverUrl && !trustedR2ObjectUrl(coverUrl, env, artist.id, "thumbnails")) {
      return json({ error: "COVER_URL_MUST_BE_AN_OWNED_R2_UPLOAD" }, 400, cors);
    }
    const duration = body.duration_seconds == null ? null : Number(body.duration_seconds);
    if (duration !== null && (!Number.isInteger(duration) || duration < 1 || duration > 86400)) {
      return json({ error: "INVALID_DURATION" }, 400, cors);
    }
    const id = crypto.randomUUID();
    const now = (/* @__PURE__ */ new Date()).toISOString();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO songs (id, artist_id, title, genre, audio_url, cover_url, duration_seconds, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)").bind(id, artist.id, title, genre, audioUrl, coverUrl, duration, now, now),
      env.DB.prepare("INSERT INTO song_upload_rights_declarations (id, song_id, user_id, artist_id, statement_version, statement_text, accepted_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").bind(crypto.randomUUID(), id, userId, artist.id, body.rights_statement_version, "I confirm that I own or have obtained all permissions required to upload, store, stream and make this recording available on Artist Level Up.", now, now)
    ]);
    const row = await env.DB.prepare(
      "SELECT id, artist_id, title, genre, audio_url, cover_url, duration_seconds, status, created_at, updated_at FROM songs WHERE id = ? AND artist_id = ? LIMIT 1"
    ).bind(id, artist.id).first();
    return json({ song: row }, 201, cors);
  }
  const match = /^\/api\/me\/songs\/([0-9a-f-]{36})$/.exec(url.pathname);
  if (match && request.method === "PATCH") {
    const body = await readJson(request);
    const existing = await env.DB.prepare(
      "SELECT id FROM songs WHERE id = ? AND artist_id = ? LIMIT 1"
    ).bind(match[1], artist.id).first();
    if (!existing)
      return json({ error: "Song not found" }, 404, cors);
    const fields = [];
    const values = [];
    if (Object.hasOwn(body, "title")) {
      fields.push("title = ?");
      values.push(cleanText(body.title, 160, true));
    }
    if (Object.hasOwn(body, "genre")) {
      fields.push("genre = ?");
      values.push(cleanText(body.genre, 80));
    }
    if (Object.hasOwn(body, "audio_url")) {
      const audioUrl = cleanText(body.audio_url, 2048, true);
      if (!trustedR2ObjectUrl(audioUrl, env, artist.id, "audio")) {
        return json({ error: "AUDIO_URL_MUST_BE_AN_OWNED_R2_UPLOAD" }, 400, cors);
      }
      fields.push("audio_url = ?");
      values.push(audioUrl);
    }
    if (Object.hasOwn(body, "cover_url")) {
      fields.push("cover_url = ?");
      values.push(cleanText(body.cover_url, 2048));
    }
    if (Object.hasOwn(body, "duration_seconds")) {
      const duration = body.duration_seconds == null ? null : Number(body.duration_seconds);
      if (duration !== null && (!Number.isInteger(duration) || duration < 1 || duration > 86400)) {
        return json({ error: "INVALID_DURATION" }, 400, cors);
      }
      fields.push("duration_seconds = ?");
      values.push(duration);
    }
    if (!fields.length)
      return json({ error: "No editable fields supplied" }, 400, cors);
    fields.push("updated_at = ?");
    values.push((/* @__PURE__ */ new Date()).toISOString(), match[1], artist.id);
    await env.DB.prepare(
      "UPDATE songs SET " + fields.join(", ") + " WHERE id = ? AND artist_id = ?"
    ).bind(...values).run();
    const row = await env.DB.prepare(
      "SELECT id, artist_id, title, genre, audio_url, cover_url, duration_seconds, status, created_at, updated_at FROM songs WHERE id = ? AND artist_id = ? LIMIT 1"
    ).bind(match[1], artist.id).first();
    return json({ song: row }, 200, cors);
  }
  return null;
}
__name(songsRoute, "songsRoute");
async function streamingListenRoute(request, env, url) {
  const cors = corsHeaders(request, env);
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405, cors);
  const origin = request.headers.get("Origin") || "";
  if (!origin || !allowedOrigins(env).has(origin)) return json({ error: "Listening must start inside Artist Level Up." }, 403, cors);
  if (!env.SESSION_PEPPER) return json({ error: "Streaming service is temporarily unavailable" }, 503, cors);
  const body = await readJson(request);
  const listenerToken = cleanText(body?.listener_token, 128, true);
  if (!listenerToken || listenerToken.length < 20) return json({ error: "A valid listener token is required" }, 400, cors);
  const listenerHash = await hashToken2("alu-stream-listener:" + listenerToken, env.SESSION_PEPPER);
  const now = new Date().toISOString();
  if (url.pathname === "/api/public/streams/start") {
    const songId = cleanText(body?.song_id, 80, true);
    if (!songId) return json({ error: "Song is required" }, 400, cors);
    const song = await env.DB.prepare("SELECT s.id,s.artist_id,a.user_id FROM songs s JOIN artists a ON a.id=s.artist_id WHERE s.id=? AND s.status IN ('published','approved') AND a.suspended=0 LIMIT 1").bind(songId).first();
    if (!song) return json({ error: "Published song not found" }, 404, cors);
    const subscription = await env.DB.prepare("SELECT plan,status,starts_at,expires_at FROM artist_pro_subscriptions WHERE user_id=? LIMIT 1").bind(song.user_id).first();
    if (!subscription || subscription.status !== "active" || subscription.plan !== "Monthly" || Date.parse(subscription.starts_at) > Date.now() || Date.parse(subscription.expires_at) <= Date.now()) return json({ error: "An active monthly Artist Pro subscription is required for this song to qualify." }, 403, cors);
    const prior = await env.DB.prepare("SELECT id FROM stream_listen_events WHERE song_id=? AND listener_hash=? AND qualified_day=date('now') LIMIT 1").bind(songId,listenerHash).first();
    if (prior) return json({ ok: true, already_qualified: true }, 200, cors);
    const pending = await env.DB.prepare("SELECT id,started_at FROM stream_listen_events WHERE song_id=? AND listener_hash=? AND qualified_at IS NULL AND started_at>=datetime('now','-10 minutes') ORDER BY started_at DESC LIMIT 1").bind(songId,listenerHash).first();
    if (pending) return json({ ok: true, event_id: pending.id, started_at: pending.started_at, resumed: true }, 200, cors);
    const id=crypto.randomUUID();
    await env.DB.prepare("INSERT INTO stream_listen_events (id,song_id,artist_id,listener_hash,started_at,last_heartbeat_at,created_at) VALUES (?,?,?,?,?,?,?)").bind(id,song.id,song.artist_id,listenerHash,now,now,now).run();
    return json({ok:true,event_id:id,started_at:now},201,cors);
  }
  if (url.pathname === "/api/public/streams/heartbeat") {
    const eventId=cleanText(body?.event_id,80,true);
    if(!eventId)return json({error:"Listening session is required."},400,cors);
    const event=await env.DB.prepare("SELECT id,last_heartbeat_at,server_played_seconds,qualified_at FROM stream_listen_events WHERE id=? AND listener_hash=? LIMIT 1").bind(eventId,listenerHash).first();
    if(!event)return json({error:"Listening session not found."},404,cors);
    if(event.qualified_at)return json({ok:true,qualified:true,played_seconds:Number(event.server_played_seconds||0)},200,cors);
    const lastMs=Date.parse(event.last_heartbeat_at||""), elapsed=Number.isFinite(lastMs)?Math.floor((Date.now()-lastMs)/1000):0;
    if(elapsed<8)return json({ok:true,accepted:false,played_seconds:Number(event.server_played_seconds||0),retry_after:8-elapsed},200,cors);
    const credit=elapsed<=20?Math.min(12,elapsed):0;
    const result=await env.DB.prepare("UPDATE stream_listen_events SET last_heartbeat_at=?,heartbeat_count=heartbeat_count+1,server_played_seconds=server_played_seconds+? WHERE id=? AND listener_hash=? AND qualified_at IS NULL AND last_heartbeat_at=?").bind(now,credit,eventId,listenerHash,event.last_heartbeat_at).run();
    if(!result.meta?.changes)return json({ok:true,accepted:false,played_seconds:Number(event.server_played_seconds||0)},200,cors);
    return json({ok:true,accepted:credit>0,played_seconds:Number(event.server_played_seconds||0)+credit},200,cors);
  }
  if (url.pathname === "/api/public/streams/complete") {
    const eventId=cleanText(body?.event_id,80,true);
    if(!eventId)return json({error:"Invalid listening completion"},400,cors);
    const event=await env.DB.prepare("SELECT e.id,e.song_id,e.started_at,e.qualified_at,e.server_played_seconds,s.duration_seconds FROM stream_listen_events e JOIN songs s ON s.id=e.song_id WHERE e.id=? AND e.listener_hash=? LIMIT 1").bind(eventId,listenerHash).first();
    if(!event)return json({error:"Listening session not found"},404,cors);
    if(event.qualified_at)return json({ok:true,qualified:true,already_qualified:true},200,cors);
    const elapsed=Math.floor((Date.now()-Date.parse(event.started_at))/1000), duration=Number(event.duration_seconds||0);
    const requiredSeconds=duration>0?Math.max(1,Math.min(30,Math.ceil(duration*0.5))):30;
    const serverPlayed=Number(event.server_played_seconds||0);
    if(!Number.isFinite(elapsed)||elapsed<requiredSeconds-2||serverPlayed<requiredSeconds)return json({ok:true,qualified:false,required_seconds:requiredSeconds,verified_played_seconds:serverPlayed},200,cors);
    const day=now.slice(0,10);
    try{
      const result=await env.DB.prepare("UPDATE stream_listen_events SET completed_at=?,listened_seconds=?,qualified_day=?,qualified_at=? WHERE id=? AND listener_hash=? AND qualified_at IS NULL").bind(now,serverPlayed,day,now,eventId,listenerHash).run();
      if(!result.meta?.changes)return json({ok:true,qualified:false},200,cors);
    }catch(error){
      if(String(error?.message||"").toLowerCase().includes("unique"))return json({ok:true,qualified:false,already_qualified:true},200,cors);
      throw error;
    }
    return json({ok:true,qualified:true,required_seconds:requiredSeconds},200,cors);
  }
  return null;
}
__name(streamingListenRoute, "streamingListenRoute");
async function adminStreamingRevenueRoute(request, env, session) {
  const cors=corsHeaders(request,env);
  if(session?.role!=="admin")return json({error:"Admin access required"},403,cors);
  if(request.method==="GET"){
    const rows=await env.DB.prepare("SELECT id,source,external_reference,period_start,period_end,gross_minor,deductions_minor,net_minor,currency,received_at,verification_note,created_at FROM streaming_revenue_receipts ORDER BY received_at DESC LIMIT 100").all();
    return json({receipts:rows.results||[]},200,cors);
  }
  if(request.method==="POST")return json({error:"Advertising receipts can only be recorded through a verified advertising-provider integration. Manual revenue entries are disabled."},503,cors);
  return json({error:"Method not allowed"},405,cors);
}
__name(adminStreamingRevenueRoute, "adminStreamingRevenueRoute");
async function adminCloseStreamingRoyaltiesRoute(request, env, session) {
  const cors=corsHeaders(request,env);
  if(session?.role!=="admin")return json({error:"Admin access required"},403,cors);
  if(request.method!=="POST")return json({error:"Method not allowed"},405,cors);
  const body=await readJson(request), start=String(body?.period_start||""), end=String(body?.period_end||""), currency=String(body?.currency||"NGN").trim().toUpperCase();
  if(!/^\d{4}-\d{2}-\d{2}$/.test(start)||!/^\d{4}-\d{2}-\d{2}$/.test(end)||end<start||! /^[A-Z]{3}$/.test(currency))return json({error:"A valid monthly period and currency are required."},400,cors);
  const startDate=new Date(start+"T00:00:00Z"), endDate=new Date(end+"T00:00:00Z");
  const nextDay=new Date(endDate.getTime()+86400000);
  if(!Number.isFinite(startDate.getTime())||!Number.isFinite(endDate.getTime())||start.slice(8,10)!=="01"||start.slice(0,7)!==end.slice(0,7)||nextDay.toISOString().slice(8,10)!=="01")return json({error:"Royalty calculations must cover one complete calendar month."},400,cors);
  const existing=await env.DB.prepare("SELECT id,status FROM streaming_royalty_periods WHERE period_start=? AND period_end=? AND currency=? LIMIT 1").bind(start,end,currency).first();
  if(existing)return json({error:"This royalty period has already been created.",period_id:existing.id,status:existing.status},409,cors);
  const receipts=await env.DB.prepare("SELECT COALESCE(SUM(net_minor),0) AS net_minor FROM streaming_revenue_receipts WHERE currency=? AND period_start=? AND period_end=?").bind(currency,start,end).first();
  const net=Math.max(0,Number(receipts?.net_minor||0));
  if(!net)return json({error:"No verified advertising revenue has been recorded for this period. Royalties cannot be calculated."},409,cors);
  const pool=Math.floor(net*0.30), platform=net-pool;
  const streams=await env.DB.prepare("WITH eligible_songs AS (SELECT song_id,artist_id FROM stream_listen_events WHERE qualified_at IS NOT NULL AND substr(qualified_at,1,10)>=date(?,'-29 days') AND substr(qualified_at,1,10)<=? GROUP BY song_id,artist_id HAVING COUNT(*)>=5000) SELECT e.artist_id,COUNT(*) AS qualified_streams FROM stream_listen_events e JOIN eligible_songs s ON s.song_id=e.song_id AND s.artist_id=e.artist_id WHERE e.qualified_at IS NOT NULL AND substr(e.qualified_at,1,10)>=? AND substr(e.qualified_at,1,10)<=? GROUP BY e.artist_id ORDER BY e.artist_id").bind(end,end,start,end).all();
  const rows=streams.results||[], total=rows.reduce((sum,row)=>sum+Number(row.qualified_streams||0),0);
  const allocations=rows.map(row=>{const raw=total?pool*Number(row.qualified_streams||0)/total:0;return{artist_id:row.artist_id,qualified_streams:Number(row.qualified_streams||0),share_minor:Math.floor(raw),remainder:raw-Math.floor(raw)};});
  let remaining=total?pool-allocations.reduce((sum,row)=>sum+row.share_minor,0):0;
  allocations.sort((a,b)=>b.remainder-a.remainder||a.artist_id.localeCompare(b.artist_id));
  for(let i=0;i<allocations.length&&remaining>0;i++,remaining--)allocations[i].share_minor++;
  const periodId=crypto.randomUUID(), now=new Date().toISOString();
  const statements=[env.DB.prepare("INSERT INTO streaming_royalty_periods (id,period_start,period_end,currency,eligible_net_minor,artist_pool_minor,platform_share_minor,artist_share_percent,status,created_at) VALUES (?,?,?,?,?,?,?,30,'draft',?)").bind(periodId,start,end,currency,net,pool,platform,now)];
  for(const row of allocations)statements.push(env.DB.prepare("INSERT INTO streaming_royalties (id,period_id,artist_id,qualified_streams,total_qualified_streams,share_minor,currency,status,created_at) VALUES (?,?,?,?,?,?,?,'pending',?)").bind(crypto.randomUUID(),periodId,row.artist_id,row.qualified_streams,total,row.share_minor,currency,now));
  await env.DB.batch(statements);
  return json({ok:true,period:{id:periodId,period_start:start,period_end:end,currency,eligible_net_minor:net,artist_pool_minor:pool,platform_share_minor:platform,artist_share_percent:30,total_qualified_streams:total,artists_with_qualified_songs:rows.length,status:"draft"},allocations:allocations.map(({remainder,...row})=>row),note:"Draft only. No wallet credit or bank transfer has been made."},201,cors);
}
__name(adminCloseStreamingRoyaltiesRoute, "adminCloseStreamingRoyaltiesRoute");
async function memberStreamingRoyaltiesRoute(request, env, userId) {
  const cors = corsHeaders(request, env);
  if (request.method !== "GET") return json({ error: "Method not allowed" }, 405, cors);
  const artist = await env.DB.prepare("SELECT id FROM artists WHERE user_id=? AND suspended=0 LIMIT 1").bind(userId).first();
  if (!artist) return json({ royalties: [] }, 200, cors);
  const rows = await env.DB.prepare("SELECT r.id,r.qualified_streams,r.total_qualified_streams,r.share_minor,r.currency,r.status,p.period_start,p.period_end,p.status AS period_status FROM streaming_royalties r JOIN streaming_royalty_periods p ON p.id=r.period_id WHERE r.artist_id=? AND p.status IN ('approved','paid') ORDER BY p.period_start DESC LIMIT 36").bind(artist.id).all();
  return json({ royalties: rows.results || [] }, 200, cors);
}
__name(memberStreamingRoyaltiesRoute, "memberStreamingRoyaltiesRoute");

async function artistFollowRoute(request,env,userId){
 const cors=corsHeaders(request,env);
 if(request.method==="GET"){
  const rows=await env.DB.prepare("SELECT a.id AS artist_id,a.artist_name,p.avatar_url,(SELECT COUNT(*) FROM artist_follows f WHERE f.artist_id=a.id) AS follower_count,EXISTS(SELECT 1 FROM artist_follows mine WHERE mine.artist_id=a.id AND mine.user_id=?) AS is_following FROM artists a LEFT JOIN profiles p ON p.id=a.user_id WHERE a.status='approved' AND a.suspended=0 ORDER BY follower_count DESC,a.artist_name COLLATE NOCASE LIMIT 200").bind(userId||"").all();
  return json({artists:rows.results||[]},200,cors);
 }
 if(request.method!=="POST")return json({error:"Method not allowed"},405,cors);
 const body=await readJson(request);
 const artistId=cleanText(body?.artist_id,64,true);
 const action=String(body?.action||"");
 if(!/^[0-9a-f-]{36}$/i.test(artistId)||!["follow","unfollow"].includes(action))return json({error:"Choose a valid artist and follow action."},400,cors);
 const artist=await env.DB.prepare("SELECT id,user_id FROM artists WHERE id=? AND status='approved' AND suspended=0 LIMIT 1").bind(artistId).first();
 if(!artist)return json({error:"Artist not found or unavailable."},404,cors);
 if(artist.user_id===userId)return json({error:"You cannot follow your own artist profile."},400,cors);
 const now=new Date().toISOString();
 if(action==="follow")await env.DB.prepare("INSERT OR IGNORE INTO artist_follows(artist_id,user_id,created_at) VALUES(?,?,?)").bind(artistId,userId,now).run();
 else await env.DB.prepare("DELETE FROM artist_follows WHERE artist_id=? AND user_id=?").bind(artistId,userId).run();
 const [count,mine]=await Promise.all([
  env.DB.prepare("SELECT COUNT(*) AS follower_count FROM artist_follows WHERE artist_id=?").bind(artistId).first(),
  env.DB.prepare("SELECT 1 AS following FROM artist_follows WHERE artist_id=? AND user_id=? LIMIT 1").bind(artistId,userId).first()
 ]);
 return json({ok:true,artist_id:artistId,follower_count:Number(count?.follower_count||0),is_following:!!mine},200,cors);
}
async function monthlyTop20Rankings(env,monthStart,qualificationEnd){
 const rows=await env.DB.prepare(`SELECT ranked.* FROM (
  SELECT a.id AS artist_id,a.artist_name,p.avatar_url,
   (SELECT COUNT(*) FROM stream_listen_events e WHERE e.artist_id=a.id AND e.qualified_at IS NOT NULL AND e.qualified_at>=? AND e.qualified_at<=?) AS qualified_streams,
   (SELECT COUNT(*) FROM artist_follows f WHERE f.artist_id=a.id) AS follower_count,
   (SELECT s.title FROM songs s WHERE s.artist_id=a.id AND s.status IN ('approved','published') ORDER BY (SELECT COUNT(*) FROM stream_listen_events se WHERE se.song_id=s.id AND se.qualified_at IS NOT NULL AND se.qualified_at>=? AND se.qualified_at<=?) DESC,s.created_at ASC LIMIT 1) AS featured_song_title
  FROM artists a LEFT JOIN profiles p ON p.id=a.user_id
  WHERE a.status='approved' AND a.suspended=0
 ) ranked
 WHERE ranked.qualified_streams>0 AND ranked.follower_count>0
 ORDER BY (ranked.qualified_streams*ranked.follower_count) DESC,ranked.qualified_streams DESC,ranked.follower_count DESC,ranked.artist_name COLLATE NOCASE ASC
 LIMIT 20`).bind(monthStart,qualificationEnd,monthStart,qualificationEnd).all();
 return rows.results||[];
}
async function finalizeMonthlyTop20(env,monthKey,monthStart,qualificationEnd,votingEnd,now){
 const existing=await env.DB.prepare("SELECT top20_frozen_at,status FROM monthly_artist_competitions WHERE month_key=? LIMIT 1").bind(monthKey).first();
 if(existing?.top20_frozen_at)return existing;
 const ranked=await monthlyTop20Rankings(env,monthStart,qualificationEnd);
 const statements=ranked.map((a,i)=>env.DB.prepare("INSERT OR IGNORE INTO monthly_artist_competition_candidates(month_key,artist_id,artist_name_snapshot,avatar_url_snapshot,qualified_streams,follower_count,qualification_score,qualification_rank,featured_song_title) VALUES(?,?,?,?,?,?,?,?,?)").bind(monthKey,a.artist_id,a.artist_name,a.avatar_url||null,Number(a.qualified_streams||0),Number(a.follower_count||0),Number(a.qualified_streams||0)*Number(a.follower_count||0),i+1,a.featured_song_title||null));
 statements.push(env.DB.prepare("UPDATE monthly_artist_competitions SET status=?,voting_start=?,top20_frozen_at=?,closed_at=?,updated_at=? WHERE month_key=? AND top20_frozen_at IS NULL").bind(ranked.length?"voting":"closed",ranked.length?now:null,now,ranked.length?null:now,now,monthKey));
 await env.DB.batch(statements);
 return await env.DB.prepare("SELECT top20_frozen_at,status FROM monthly_artist_competitions WHERE month_key=? LIMIT 1").bind(monthKey).first();
}
async function monthlyTop20Route(request,env,userId,url){
 const cors=corsHeaders(request,env);
 const body=request.method==="POST"?await readJson(request):null;
 const monthKey=String(body?.month_key||url.searchParams.get("month")||new Date().toISOString().slice(0,7));
 if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(monthKey))return json({error:"Month must use YYYY-MM format."},400,cors);
 const now=new Date(),nowIso=now.toISOString(),currentMonth=nowIso.slice(0,7);
 if(monthKey>currentMonth)return json({error:"This competition month has not started yet."},400,cors);
 const [yy,mm]=monthKey.split("-").map(Number);
 const monthStart=new Date(Date.UTC(yy,mm-1,1)).toISOString();
 const qualificationEnd=new Date(Date.UTC(yy,mm-1,20,23,59,59,999)).toISOString();
 const votingEnd=new Date(Date.UTC(yy,mm,0,23,59,59,999)).toISOString();
 let competition=await env.DB.prepare("SELECT * FROM monthly_artist_competitions WHERE month_key=? LIMIT 1").bind(monthKey).first();
 if(!competition&&monthKey!==currentMonth)return json({error:"No saved competition exists for that month."},404,cors);
 if(!competition){
  await env.DB.prepare("INSERT OR IGNORE INTO monthly_artist_competitions(month_key,qualification_start,qualification_end,voting_end,status,created_at,updated_at) VALUES(?,?,?,?,'qualifying',?,?)").bind(monthKey,monthStart,qualificationEnd,votingEnd,nowIso,nowIso).run();
  competition=await env.DB.prepare("SELECT * FROM monthly_artist_competitions WHERE month_key=? LIMIT 1").bind(monthKey).first();
 }
 if(!competition.top20_frozen_at&&nowIso>qualificationEnd){
  await finalizeMonthlyTop20(env,monthKey,monthStart,qualificationEnd,votingEnd,nowIso);
  competition=await env.DB.prepare("SELECT * FROM monthly_artist_competitions WHERE month_key=? LIMIT 1").bind(monthKey).first();
 }
 if(competition.top20_frozen_at&&competition.status==="voting"&&nowIso>votingEnd){
  await env.DB.prepare("UPDATE monthly_artist_competitions SET status='closed',closed_at=?,updated_at=? WHERE month_key=? AND status='voting'").bind(nowIso,nowIso,monthKey).run();
  competition=await env.DB.prepare("SELECT * FROM monthly_artist_competitions WHERE month_key=? LIMIT 1").bind(monthKey).first();
 }
 if(request.method==="POST"){
  if(!userId)return json({error:"Sign in before voting."},401,cors);
  const artistId=cleanText(body?.artist_id,64,true),requestKey=cleanText(body?.request_key,128,true);
  if(body?.action!=="vote"||!/^[0-9a-f-]{36}$/i.test(artistId)||!requestKey||requestKey.length<16)return json({error:"A valid artist and vote request are required."},400,cors);
  if(competition.status!=="voting"||!competition.top20_frozen_at||nowIso>votingEnd)return json({error:"Voting is not open for this competition."},403,cors);
  const candidate=await env.DB.prepare("SELECT artist_id FROM monthly_artist_competition_candidates WHERE month_key=? AND artist_id=? LIMIT 1").bind(monthKey,artistId).first();
  if(!candidate)return json({error:"This artist is not in the qualified Top 20."},400,cors);
  const accountKey="user:"+userId,id=crypto.randomUUID(),ledgerId=crypto.randomUUID();
  await env.DB.batch([
   env.DB.prepare("INSERT OR IGNORE INTO live_gift_wallets(account_key,account_type,owner_user_id,balance_coins,created_at,updated_at) VALUES(?,'user',?,0,?,?)").bind(accountKey,userId,nowIso,nowIso),
   env.DB.prepare("INSERT OR IGNORE INTO monthly_artist_competition_votes(id,month_key,artist_id,voter_user_id,request_key,coins_spent,debit_applied,created_at) SELECT ?,?,?,?,?,25,0,? WHERE EXISTS(SELECT 1 FROM monthly_artist_competitions WHERE month_key=? AND status='voting' AND top20_frozen_at IS NOT NULL) AND EXISTS(SELECT 1 FROM monthly_artist_competition_candidates WHERE month_key=? AND artist_id=?) AND EXISTS(SELECT 1 FROM live_gift_wallets WHERE account_key=? AND balance_coins>=25)").bind(id,monthKey,artistId,userId,requestKey,nowIso,monthKey,monthKey,artistId,accountKey),
   env.DB.prepare("UPDATE live_gift_wallets SET balance_coins=balance_coins-25,updated_at=? WHERE account_key=? AND balance_coins>=25 AND EXISTS(SELECT 1 FROM monthly_artist_competition_votes WHERE request_key=? AND voter_user_id=? AND debit_applied=0)").bind(nowIso,accountKey,requestKey,userId),
   env.DB.prepare("UPDATE monthly_artist_competition_votes SET debit_applied=1 WHERE request_key=? AND voter_user_id=? AND debit_applied=0").bind(requestKey,userId),
   env.DB.prepare("INSERT OR IGNORE INTO monthly_competition_coin_ledger(id,vote_id,month_key,voter_user_id,artist_id,coins_spent,created_at) SELECT ?,id,month_key,voter_user_id,artist_id,coins_spent,created_at FROM monthly_artist_competition_votes WHERE request_key=? AND voter_user_id=? AND debit_applied=1").bind(ledgerId,requestKey,userId)
  ]);
  const [vote,wallet]=await Promise.all([
   env.DB.prepare("SELECT id,artist_id,coins_spent,debit_applied,created_at FROM monthly_artist_competition_votes WHERE request_key=? AND voter_user_id=? LIMIT 1").bind(requestKey,userId).first(),
   env.DB.prepare("SELECT balance_coins FROM live_gift_wallets WHERE account_key=? LIMIT 1").bind(accountKey).first()
  ]);
  if(!vote)return json({error:Number(wallet?.balance_coins||0)<25?"You need at least 25 coins to vote.":"The vote could not be recorded. Please try again."},402,cors);
  if(!vote.debit_applied)return json({error:"The coin debit could not be confirmed. Please contact support before retrying."},409,cors);
  return json({ok:true,duplicate:vote.created_at!==nowIso,vote:{id:vote.id,artist_id:vote.artist_id,coins_spent:25},balance_coins:Number(wallet?.balance_coins||0)},200,cors);
 }
 if(request.method!=="GET")return json({error:"Method not allowed"},405,cors);
 let candidates=[];
 if(competition.top20_frozen_at){
  const rows=await env.DB.prepare("SELECT c.artist_id,c.artist_name_snapshot AS artist_name,c.avatar_url_snapshot AS avatar_url,c.qualified_streams,c.follower_count,c.qualification_score,c.qualification_rank,c.featured_song_title,COUNT(v.id) AS vote_count FROM monthly_artist_competition_candidates c LEFT JOIN monthly_artist_competition_votes v ON v.month_key=c.month_key AND v.artist_id=c.artist_id AND v.debit_applied=1 WHERE c.month_key=? GROUP BY c.artist_id ORDER BY c.qualification_rank ASC").bind(monthKey).all();
  candidates=rows.results||[];
 }else{
  const rows=await monthlyTop20Rankings(env,monthStart,qualificationEnd);
  candidates=rows.map((a,i)=>({...a,qualification_score:Number(a.qualified_streams||0)*Number(a.follower_count||0),qualification_rank:i+1,vote_count:0}));
 }
 const totals=await env.DB.prepare("SELECT COUNT(*) AS total_votes,COALESCE(SUM(coins_spent),0) AS total_coins_used FROM monthly_artist_competition_votes WHERE month_key=? AND debit_applied=1").bind(monthKey).first();
 let winners=[];
 if(competition.status==="closed"){
  const result=await env.DB.prepare("SELECT c.artist_id,c.artist_name_snapshot AS artist_name,c.avatar_url_snapshot AS avatar_url,c.qualified_streams,c.follower_count,c.qualification_score,c.qualification_rank,c.featured_song_title,COUNT(v.id) AS vote_count FROM monthly_artist_competition_candidates c LEFT JOIN monthly_artist_competition_votes v ON v.month_key=c.month_key AND v.artist_id=c.artist_id AND v.debit_applied=1 WHERE c.month_key=? GROUP BY c.artist_id ORDER BY vote_count DESC,c.qualification_rank ASC LIMIT 5").bind(monthKey).all();
  winners=result.results||[];
 }
 return json({ok:true,month_key:monthKey,status:competition.status,qualification_start:monthStart,qualification_end:qualificationEnd,voting_start:competition.voting_start||null,voting_end:votingEnd,top20_frozen:!!competition.top20_frozen_at,candidates,total_votes:Number(totals?.total_votes||0),total_coins_used:Number(totals?.total_coins_used||0),winners},200,cors);
}
async function monthlyTop20RevenueRoute(request,env,session,url){
 const cors=corsHeaders(request,env);
 const monthKey=String(url.searchParams.get("month")||new Date().toISOString().slice(0,7));
 if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(monthKey))return json({error:"Month must use YYYY-MM format."},400,cors);
 const totals=await env.DB.prepare("SELECT COUNT(*) AS total_votes,COALESCE(SUM(coins_spent),0) AS total_coins_used FROM monthly_artist_competition_votes WHERE month_key=? AND debit_applied=1").bind(monthKey).first();
 const votes=Number(totals?.total_votes||0),coins=Number(totals?.total_coins_used||0);
 return json({ok:true,month_key:monthKey,total_votes:votes,coins_per_vote:25,total_coins_used:coins},200,cors);
}

async function artistCommunityRoute(request,env,userId,url){
 const cors=corsHeaders(request,env);
 const now=new Date().toISOString();
 const ensure=async()=>env.DB.prepare("INSERT OR IGNORE INTO artist_communities(id,artist_id,title,description,created_at) SELECT id,id,artist_name,'Official artist community',? FROM artists WHERE status='approved' AND suspended=0").bind(now).run();
 if(request.method==="GET"){
  await ensure();
  const communityId=cleanText(url.searchParams.get("community_id"),64);
  if(!communityId){
   const [rows,polls]=await Promise.all([
    env.DB.prepare("SELECT c.id,c.artist_id,c.title,c.description,c.created_at,a.artist_name,(SELECT COUNT(*) FROM artist_community_members m WHERE m.community_id=c.id) AS member_count,EXISTS(SELECT 1 FROM artist_community_members mine WHERE mine.community_id=c.id AND mine.user_id=?) AS is_member,EXISTS(SELECT 1 FROM artist_community_follows f WHERE f.artist_id=a.id AND f.user_id=?) AS is_following,(SELECT COUNT(*) FROM artist_community_follows f WHERE f.artist_id=a.id) AS follower_count FROM artist_communities c JOIN artists a ON a.id=c.artist_id WHERE a.status='approved' AND a.suspended=0 ORDER BY member_count DESC,c.created_at DESC LIMIT 60").bind(userId,userId).all(),
    env.DB.prepare("SELECT p.id,p.community_id,p.question,p.options_json,p.ends_at,p.created_at,a.artist_name,(SELECT COUNT(*) FROM artist_community_votes v WHERE v.poll_id=p.id) AS vote_count,(SELECT option_index FROM artist_community_votes mine WHERE mine.poll_id=p.id AND mine.user_id=?) AS my_vote FROM artist_community_polls p JOIN artist_communities c ON c.id=p.community_id JOIN artists a ON a.id=c.artist_id WHERE a.status='approved' AND a.suspended=0 AND (p.ends_at IS NULL OR p.ends_at>?) ORDER BY p.created_at DESC LIMIT 100").bind(userId,now).all()
   ]);
   return json({communities:rows.results||[],public_polls:(polls.results||[]).map(p=>({...p,options:JSON.parse(p.options_json||"[]")}))},200,cors);
  }
  const community=await env.DB.prepare("SELECT c.id,c.artist_id,c.title,c.description,c.created_at,a.artist_name,a.user_id AS owner_user_id,(SELECT COUNT(*) FROM artist_community_members m WHERE m.community_id=c.id) AS member_count,EXISTS(SELECT 1 FROM artist_community_members mine WHERE mine.community_id=c.id AND mine.user_id=?) AS is_member,EXISTS(SELECT 1 FROM artist_community_follows f WHERE f.artist_id=a.id AND f.user_id=?) AS is_following,(SELECT COUNT(*) FROM artist_community_follows f WHERE f.artist_id=a.id) AS follower_count FROM artist_communities c JOIN artists a ON a.id=c.artist_id WHERE c.id=? AND a.status='approved' AND a.suspended=0").bind(userId,userId,communityId).first();
  if(!community)return json({error:"Artist community not found."},404,cors);
  community.is_owner=community.owner_user_id===userId;delete community.owner_user_id;
  const [posts,polls]=await Promise.all([
   env.DB.prepare("SELECT p.id,p.user_id,p.body,p.media_url,p.media_type,p.created_at,CASE WHEN p.user_id=a.user_id THEN a.artist_name ELSE 'Community member' END AS author_name FROM artist_community_posts p JOIN artist_communities c ON c.id=p.community_id JOIN artists a ON a.id=c.artist_id WHERE p.community_id=? ORDER BY p.created_at DESC LIMIT 40").bind(communityId).all(),
   env.DB.prepare("SELECT p.id,p.question,p.options_json,p.ends_at,p.created_at,(SELECT COUNT(*) FROM artist_community_votes v WHERE v.poll_id=p.id) AS vote_count,(SELECT option_index FROM artist_community_votes mine WHERE mine.poll_id=p.id AND mine.user_id=?) AS my_vote FROM artist_community_polls p WHERE p.community_id=? ORDER BY p.created_at DESC LIMIT 20").bind(userId,communityId).all()
  ]);
  return json({community,posts:posts.results||[],polls:(polls.results||[]).map(p=>({...p,options:JSON.parse(p.options_json||"[]")}))},200,cors);
 }
 if(request.method!=="POST")return json({error:"Method not allowed"},405,cors);
 const b=await readJson(request),action=cleanText(b.action,24,true),communityId=cleanText(b.community_id,64,true);
 const community=await env.DB.prepare("SELECT c.id,c.artist_id,a.user_id AS owner_user_id,a.artist_name FROM artist_communities c JOIN artists a ON a.id=c.artist_id WHERE c.id=? AND a.status='approved' AND a.suspended=0").bind(communityId).first();
 if(!community)return json({error:"Artist community not found."},404,cors);
 const isOwner=community.owner_user_id===userId;
 if(action==="follow"){await env.DB.prepare("INSERT OR IGNORE INTO artist_community_follows(artist_id,user_id,created_at) VALUES(?,?,?)").bind(community.artist_id,userId,now).run();return json({ok:true},200,cors)}
 if(action==="unfollow"){await env.DB.prepare("DELETE FROM artist_community_follows WHERE artist_id=? AND user_id=?").bind(community.artist_id,userId).run();return json({ok:true},200,cors)}
 if(action==="join"){
  await env.DB.prepare("INSERT OR IGNORE INTO artist_community_members(community_id,user_id,role,created_at) VALUES(?,?,?,?)").bind(communityId,userId,isOwner?"artist":"member",now).run();
  return json({ok:true},200,cors);
 }
 if(action==="leave"){
  if(isOwner)return json({error:"The artist owner cannot leave their own community."},400,cors);
  await env.DB.prepare("DELETE FROM artist_community_members WHERE community_id=? AND user_id=?").bind(communityId,userId).run();
  return json({ok:true},200,cors);
 }
  if(action==="vote"){
  const pollId=cleanText(b.poll_id,64,true),index=Number(b.option_index);
  if(!Number.isInteger(index)||index<0)return json({error:"Choose a valid poll option."},400,cors);
  const poll=await env.DB.prepare("SELECT options_json FROM artist_community_polls WHERE id=? AND community_id=?").bind(pollId,communityId).first();
  if(!poll||index>=JSON.parse(poll.options_json||"[]").length)return json({error:"Poll option not found."},404,cors);
  try{await env.DB.prepare("INSERT INTO artist_community_votes(poll_id,user_id,option_index,created_at) VALUES(?,?,?,?)").bind(pollId,userId,index,now).run()}catch(e){return json({error:"You have already voted in this poll."},409,cors)}
  return json({ok:true},200,cors);
 }
const member=await env.DB.prepare("SELECT 1 AS ok FROM artist_community_members WHERE community_id=? AND user_id=?").bind(communityId,userId).first();
 if(!member)return json({error:"Join this artist community first."},403,cors);
 if(action==="post"){
  const body=cleanText(b.body,1000,true);if(!body)return json({error:"Write a community message first."},400,cors);
  const id=crypto.randomUUID();await env.DB.prepare("INSERT INTO artist_community_posts(id,community_id,user_id,body,created_at) VALUES(?,?,?,?,?)").bind(id,communityId,userId,body,now).run();
  return json({ok:true,id},201,cors);
 }
 if(action==="create_poll"){
  if(!isOwner)return json({error:"Only the artist can create community polls."},403,cors);
  const question=cleanText(b.question,240,true),options=Array.isArray(b.options)?b.options.map(x=>cleanText(x,80,true)).filter(Boolean):[];
  if(!question||options.length<2||options.length>5)return json({error:"Add a question and between 2 and 5 options."},400,cors);
  const id=crypto.randomUUID();await env.DB.prepare("INSERT INTO artist_community_polls(id,community_id,user_id,question,options_json,ends_at,created_at) VALUES(?,?,?,?,?,?,?)").bind(id,communityId,userId,question,JSON.stringify(options),null,now).run();
  return json({ok:true,id},201,cors);
 }
 return json({error:"Unknown community action."},400,cors);
}
__name(artistCommunityRoute,"artistCommunityRoute");
async function communityPostsRoute(request,env,userId){const cors=corsHeaders(request,env);if(request.method==="GET"){const rows=await env.DB.prepare("SELECT id,user_id,media_type,media_url,caption,created_at FROM community_posts WHERE status='published' ORDER BY created_at DESC LIMIT 50").all();return json({posts:rows.results||[]},200,cors)}if(request.method==="POST"){const b=await readJson(request),t=cleanText(b.media_type,12,true),u=cleanText(b.media_url,2048,true),c=cleanText(b.caption,500),ct=cleanText(b.content_type,100,true).toLowerCase();if(!["picture","video"].includes(t))return json({error:"Choose picture or video."},400,cors);const prefix=String(env.R2_PUBLIC_BASE_URL||"").replace(/\/$/,"")+"/community/"+userId+"/";let p;try{p=new URL(u)}catch{return json({error:"Invalid uploaded media URL."},400,cors)}if(!prefix.startsWith("https://")||!u.startsWith(prefix)||p.origin!==new URL(prefix).origin||p.search||p.hash)return json({error:"Upload must belong to your signed-in account."},400,cors);const objectKey=decodeURIComponent(p.pathname.replace(/^\//,""));if(!objectKey.startsWith("community/"+userId+"/"))return json({error:"Invalid community storage path."},400,cors);const stored=await env.MEDIA_BUCKET.head(objectKey);if(!stored||String(stored.httpMetadata?.contentType||"").toLowerCase()!==ct)return json({error:"Uploaded media could not be verified in storage."},400,cors);if(!(t==="video"?VIDEO_TYPES:IMAGE_TYPES).has(ct))return json({error:"Unsupported media type."},415,cors);const id=crypto.randomUUID(),now=new Date().toISOString();await env.DB.prepare("INSERT INTO community_posts(id,user_id,media_type,media_url,content_type,caption,status,created_at) VALUES(?,?,?,?,?,?,'published',?)").bind(id,userId,t,u,ct,c,now).run();return json({ok:true,post:{id,media_type:t,media_url:u,caption:c,created_at:now}},201,cors)}if(request.method==="DELETE"){const b=await readJson(request),id=cleanText(b.id,64,true);if(!/^[0-9a-f-]{36}$/i.test(id))return json({error:"Invalid post."},400,cors);const r=await env.DB.prepare("DELETE FROM community_posts WHERE id=? AND user_id=?").bind(id,userId).run();if(!r.meta?.changes)return json({error:"Post not found or not yours."},404,cors);return json({ok:true},200,cors)}return json({error:"Method not allowed"},405,cors)}
__name(communityPostsRoute,"communityPostsRoute");
async function publicVideosRoute(request, env, url) {
  if (request.method !== "GET" || url.pathname !== "/api/public/videos")
    return null;
  const rawLimit = Number(url.searchParams.get("limit") || 20);
  if (!Number.isInteger(rawLimit) || rawLimit < 1)
    return json({ error: "Invalid limit" }, 400, corsHeaders(request, env));
  const limit = Math.min(50, rawLimit);
  const [rows, community] = await Promise.all([
    env.DB.prepare(
      "SELECT v.id, v.artist_id, a.artist_name, v.title, v.description, v.video_url, v.thumbnail_url, v.status, v.tiktok_url, v.instagram_url, v.facebook_url, v.youtube_url, v.views, v.likes, v.created_at, v.song_id, s.title AS song_title, s.audio_url AS song_audio_url, s.cover_url AS song_cover_url, s.status AS song_status FROM artist_videos v LEFT JOIN artists a ON a.id = v.artist_id LEFT JOIN songs s ON s.id = v.song_id WHERE v.status IN ('approved', 'published') ORDER BY v.created_at DESC LIMIT ?"
    ).bind(limit).all(),
    env.DB.prepare(
      "SELECT 'community_' || id AS id, NULL AS artist_id, 'ALU Member' AS artist_name, 'Community Video' AS title, caption AS description, media_url AS video_url, NULL AS thumbnail_url, 'published' AS status, NULL AS tiktok_url, NULL AS instagram_url, NULL AS facebook_url, NULL AS youtube_url, 0 AS views, 0 AS likes, created_at, NULL AS song_id, NULL AS song_title, NULL AS song_audio_url, NULL AS song_cover_url, NULL AS song_status FROM community_posts WHERE status='published' AND media_type='video' ORDER BY created_at DESC LIMIT ?"
    ).bind(limit).all()
  ]);
  const videos = [...(rows.results || []), ...(community.results || [])]
    .sort((a,b) => Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0))
    .slice(0, limit);
  return json({ videos }, 200, corsHeaders(request, env));
}
__name(publicVideosRoute, "publicVideosRoute");
async function publicSongsRoute(request, env, url) {
  if (request.method !== "GET" || url.pathname !== "/api/public/songs")
    return null;
  const requestedId = String(url.searchParams.get("id") || "").trim();
  if (requestedId) {
    const row = await env.DB.prepare(
      "SELECT s.id, s.artist_id, a.artist_name, s.title, s.genre, s.audio_url, s.cover_url, s.duration_seconds, s.status, s.created_at FROM songs s LEFT JOIN artists a ON a.id=s.artist_id WHERE s.id=? AND s.status='published' LIMIT 1"
    ).bind(requestedId).first();
    return row ? json({ song: row }, 200, corsHeaders(request, env)) : json({ error: "Published song not found" }, 404, corsHeaders(request, env));
  }
  const rawLimit = Number(url.searchParams.get("limit") || 20);
  if (!Number.isInteger(rawLimit) || rawLimit < 1)
    return json({ error: "Invalid limit" }, 400, corsHeaders(request, env));
  const limit = Math.min(50, rawLimit);
  const rows = await env.DB.prepare(
    "SELECT s.id, s.artist_id, a.artist_name, s.title, s.genre, s.audio_url, s.cover_url, s.duration_seconds, s.status, s.created_at FROM songs s LEFT JOIN artists a ON a.id = s.artist_id WHERE s.status IN ('published', 'approved') ORDER BY s.created_at DESC LIMIT ?"
  ).bind(limit).all();
  return json({ songs: rows.results || [] }, 200, corsHeaders(request, env));
}
__name(publicSongsRoute, "publicSongsRoute");

async function campaignPricing(env) {
  const row = await env.DB.prepare("SELECT setting_value FROM platform_settings WHERE setting_key = 'campaign_package_pricing' LIMIT 1").first();
  if (!row?.setting_value) return null;
  try { return JSON.parse(row.setting_value); } catch { return null; }
}
async function campaignCheckoutRoute(request, env, userId) {
  const cors = corsHeaders(request, env);
  if (request.method !== "POST") return json({error:"Method not allowed"},405,cors);
  if (String(env.PROMOTION_DELIVERY_READY || "").toLowerCase() !== "true") {
    return json({error:"Campaign checkout is temporarily unavailable while promotion delivery is being completed. No payment was taken."},503,cors);
  }
  const body = await readJson(request);
  const promotionId = cleanText(body?.promotion_id,80,true);
  const packageKey = String(body?.package_key || "");
  const allowed = new Set(["starter_google_youtube","growth_google","growth_youtube","growth_tiktok","growth_all_three"]);
  if (!promotionId || !allowed.has(packageKey)) return json({error:"Choose a valid campaign and package."},400,cors);
  const pricing = await campaignPricing(env);
  const price = pricing?.[packageKey];
  if (!price || !Number.isSafeInteger(Number(price.total_amount_ngn)) || Number(price.total_amount_ngn) <= 0)
    return json({error:"Campaign pricing has not been configured yet. No payment was taken."},503,cors);
  const promotion = await env.DB.prepare("SELECT p.id,a.user_id FROM promotions p JOIN artists a ON a.id=p.artist_id WHERE p.id=? AND a.user_id=? LIMIT 1").bind(promotionId,userId).first();
  if (!promotion) return json({error:"Campaign not found for this artist."},404,cors);
  const credentials = await env.DB.prepare("SELECT email_normalized,email_verified_at FROM app_credentials WHERE user_id=? LIMIT 1").bind(userId).first();
  if (!credentials?.email_normalized || !credentials.email_verified_at) return json({error:"Verify your member email before checkout."},403,cors);
  if (!env.PAYSTACK_SECRET_KEY) return json({error:"Paystack is not configured."},503,cors);
  const platforms = Array.isArray(price.platforms) ? price.platforms : [];
  const platformMap = {google_ads:"google_ads",youtube_ads:"youtube_ads",tiktok_ads:"tiktok_ads"};
  if (!platforms.length || platforms.some(p=>!platformMap[p])) return json({error:"Campaign platform pricing is incomplete."},503,cors);
  let linkedYoutubeChannel = null;
  if (platforms.includes("youtube_ads")) {
    linkedYoutubeChannel = await env.DB.prepare("SELECT channel_id,channel_title FROM artist_youtube_oauth_connections WHERE user_id=? AND status='connected' LIMIT 1").bind(userId).first();
    if (!linkedYoutubeChannel) return json({error:"Connect your own YouTube channel in Artist Profile before ordering YouTube promotion."},403,cors);
  }
  const amounts = ["total_amount_ngn","ad_spend_ngn","platform_fee_ngn","tax_ngn","maintenance_ngn"].map(k=>Number(price[k]||0));
  if (amounts.some(n=>!Number.isFinite(n)||n<0) || amounts[0] <= 0 || Math.round(amounts.slice(1).reduce((a,b)=>a+b,0)) > amounts[0])
    return json({error:"Campaign pricing breakdown is invalid."},503,cors);
  const [total,adSpend,fee,tax,maintenance]=amounts;
  const orderId=crypto.randomUUID(), reference="ALU-CAM-"+crypto.randomUUID(), now=new Date().toISOString();
  const metadata={purpose:"campaign",promotion_id:promotionId,package_key:packageKey,user_id:userId};
  if (linkedYoutubeChannel) {
    metadata.youtube_channel_id = linkedYoutubeChannel.channel_id;
    metadata.youtube_channel_title = linkedYoutubeChannel.channel_title;
  }
  await env.DB.prepare("INSERT INTO promotion_orders (id,promotion_id,user_id,package_key,platforms_json,currency,total_amount_ngn,ad_spend_ngn,platform_fee_ngn,tax_ngn,maintenance_ngn,status,payment_reference,metadata_json,created_at) VALUES (?,?,?,?,?,'NGN',?,?,?,?,?,'pending',?,?,?)")
    .bind(orderId,promotionId,userId,packageKey,JSON.stringify(platforms),total,adSpend,fee,tax,maintenance,reference,JSON.stringify(metadata),now).run();
  for (const platform of platforms) await env.DB.prepare("INSERT INTO promotion_deliveries (id,order_id,platform,status,created_at,updated_at) VALUES (?,?,?,'awaiting_payment',?,?)").bind(crypto.randomUUID(),orderId,platform,now,now).run();
  try {
    const callback=String(env.APP_PUBLIC_URL||"https://artistlevelup.com.ng")+"?campaign_payment=return";
    const checkout=await initializePaystack(env,{email:credentials.email_normalized,amountNgn:total,reference,metadata,returnUrl:callback});
    return json({ok:true,order_id:orderId,reference,authorization_url:checkout.authorization_url,total_amount_ngn:total,currency:"NGN"},200,cors);
  } catch(e) {
    await env.DB.prepare("UPDATE promotion_orders SET status='failed' WHERE id=? AND status='pending'").bind(orderId).run();
    return json({error:String(e?.message||"Campaign checkout could not start.")},503,cors);
  }
}
async function campaignVerifyRoute(request,env,userId) {
  const cors=corsHeaders(request,env);
  if(request.method!=="POST") return json({error:"Method not allowed"},405,cors);
  const body=await readJson(request), reference=cleanText(body?.reference,160,true);
  if(!reference) return json({error:"Payment reference is required."},400,cors);
  const order=await env.DB.prepare("SELECT id,user_id,total_amount_ngn,currency,status FROM promotion_orders WHERE payment_reference=? AND user_id=? LIMIT 1").bind(reference,userId).first();
  if(!order) return json({error:"Campaign order not found."},404,cors);
  if(order.status==="paid") return json({ok:true,paid:true,order_id:order.id},200,cors);
  const response=await fetch("https://api.paystack.co/transaction/verify/"+encodeURIComponent(reference),{headers:{Authorization:"Bearer "+env.PAYSTACK_SECRET_KEY}});
  const result=await response.json().catch(()=>({}));
  if(!response.ok||result.status!==true||result.data?.status!=="success"||Number(result.data?.amount)!==Math.round(Number(order.total_amount_ngn)*100)||String(result.data?.currency)!=="NGN")
    return json({error:"Paystack has not confirmed this campaign payment yet."},409,cors);
  const paidAt=new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare("UPDATE promotion_orders SET status='paid',paid_at=COALESCE(paid_at,?) WHERE id=? AND status='pending'").bind(paidAt,order.id),
    env.DB.prepare("UPDATE promotion_deliveries SET status='queued',updated_at=? WHERE order_id=? AND status='awaiting_payment'").bind(paidAt,order.id)
  ]);
  await sendPushToUser(env,userId,{title:"Promotion payment confirmed",body:"Your promotion payment is confirmed and delivery has been queued.",url:"/#promotions"});
  return json({ok:true,paid:true,order_id:order.id,delivery_status:"queued"},200,cors);
}


async function adminCampaignDeliveriesRoute(request, env, session, url) {
  const cors = corsHeaders(request, env);
  if (session.role !== "admin") return json({ error: "Admin access required" }, 403, cors);
  if (request.method === "GET") {
    const rawLimit = Number(url.searchParams.get("limit") || 100);
    if (!Number.isInteger(rawLimit) || rawLimit < 1) return json({ error: "Invalid limit" }, 400, cors);
    const limit = Math.min(100, rawLimit);
    const rows = await env.DB.prepare(
      "SELECT d.id, d.order_id, d.platform, d.provider_customer_id, d.provider_campaign_id, d.status, d.response_json, d.created_at, d.updated_at, o.status AS order_status, o.package_key, o.total_amount_ngn, o.currency, o.paid_at, p.title AS promotion_title, a.artist_name, pr.display_name FROM promotion_deliveries d JOIN promotion_orders o ON o.id=d.order_id LEFT JOIN promotions p ON p.id=o.promotion_id LEFT JOIN artists a ON a.id=p.artist_id LEFT JOIN profiles pr ON pr.id=o.user_id ORDER BY d.created_at DESC LIMIT ?"
    ).bind(limit).all();
    return json({ deliveries: rows.results || [] }, 200, cors);
  }
  if (request.method === "PATCH") {
    const deliveryId = url.pathname.slice("/api/admin/campaign-deliveries/".length);
    if (!/^[0-9a-f-]{36}$/i.test(deliveryId)) return json({ error: "Invalid delivery ID" }, 400, cors);
    let body;
    try { body = await readJson(request); } catch { return json({ error: "Invalid JSON body" }, 400, cors); }
    const status = String(body?.status || "");
    const allowed = new Set(["queued", "paused", "active", "failed", "completed", "cancelled"]);
    if (!allowed.has(status)) return json({ error: "Choose a valid delivery status." }, 400, cors);
    const note = cleanText(body?.note, 500, status === "active" || status === "completed" || status === "failed");
    if ((status === "active" || status === "completed" || status === "failed") && !note)
      return json({ error: "Add a delivery note or evidence before setting this status." }, 400, cors);
    const existing = await env.DB.prepare(
      "SELECT d.id, d.order_id, d.response_json, o.status AS order_status FROM promotion_deliveries d JOIN promotion_orders o ON o.id=d.order_id WHERE d.id=? LIMIT 1"
    ).bind(deliveryId).first();
    if (!existing) return json({ error: "Campaign delivery not found." }, 404, cors);
    if (existing.order_status !== "paid") return json({ error: "Only paid campaign orders can be moved through delivery. No payment status was changed." }, 409, cors);
    let prior = {};
    try { prior = JSON.parse(existing.response_json || "{}"); } catch {}
    const history = Array.isArray(prior.admin_updates) ? prior.admin_updates : [];
    history.push({ status, note: note || null, updated_at: new Date().toISOString(), updated_by: session.user_id });
    const responseJson = JSON.stringify({ ...prior, admin_updates: history.slice(-20) });
    const providerCampaignId = body?.provider_campaign_id == null ? null : cleanText(body.provider_campaign_id, 160, false);
    const result = await env.DB.prepare(
      "UPDATE promotion_deliveries SET status=?, provider_campaign_id=COALESCE(?,provider_campaign_id), response_json=?, updated_at=? WHERE id=?"
    ).bind(status, providerCampaignId, responseJson, new Date().toISOString(), deliveryId).run();
    if (!result.meta?.changes) return json({ error: "Campaign delivery was not updated." }, 409, cors);
    return json({ success: true, id: deliveryId, status }, 200, cors);
  }
  return json({ error: "Method not allowed" }, 405, cors);
}
__name(adminCampaignDeliveriesRoute, "adminCampaignDeliveriesRoute");

async function promotionRoute(request, env, userId) {
  const cors = corsHeaders(request, env);
  if (request.method !== "POST")
    return null;
  let body;
  try {
    body = await readJson(request);
    if (!body || typeof body !== "object" || Array.isArray(body))
      return json({ error: "A valid campaign request is required." }, 400, cors);
    const title = cleanText(body.title, 160, true);
    const description = cleanText(body.description, 1e3);
    const targetType = String(body.target_type || "music").trim().toLowerCase();
    const budget = Number(body.budget ?? 0);
    const videoId = targetType === "video" ? cleanText(body.video_id, 80, true) : null;
    if (!["music", "video"].includes(targetType))
      return json({ error: "Choose music or video promotion." }, 400, cors);
    if (!Number.isFinite(budget) || budget < 0 || budget > 1e8)
      return json({ error: "Enter a valid campaign budget." }, 400, cors);
    const artist = await env.DB.prepare(
      "SELECT id, status, suspended FROM artists WHERE user_id = ? LIMIT 1"
    ).bind(userId).first();
    if (!artist || artist.suspended || artist.status === "rejected")
      return json({ error: "An active Artist Account is required to submit a campaign." }, 403, cors);
    const youtubeConnection = await env.DB.prepare(
      "SELECT channel_id, channel_title FROM artist_youtube_oauth_connections WHERE user_id = ? AND status = 'connected' LIMIT 1"
    ).bind(userId).first();
    if (!youtubeConnection)
      return json({ error: "Connect your own YouTube channel in Artist Profile before submitting a YouTube promotion request." }, 403, cors);
    if (targetType === "video") {
      const video = await env.DB.prepare(
        "SELECT id FROM artist_videos WHERE id = ? AND artist_id = ? AND status IN ('approved','published') LIMIT 1"
      ).bind(videoId, artist.id).first();
      if (!video)
        return json({ error: "Choose one of your approved or published videos." }, 400, cors);
    }
    const id = crypto.randomUUID();
    const now = (/* @__PURE__ */ new Date()).toISOString();
    await env.DB.prepare(
      "INSERT INTO promotions (id, artist_id, title, description, budget, status, starts_at, ends_at, created_at, target_type, video_id) VALUES (?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, ?, ?)"
    ).bind(id, artist.id, title, description, budget, now, targetType, videoId).run();
    return json({
      ok: true,
      promotion: {
        id,
        artist_id: artist.id,
        title,
        description,
        budget,
        status: "pending",
        target_type: targetType,
        video_id: videoId,
        created_at: now,
        payment_required: false,
        delivery_status: "not_started"
      },
      message: "Campaign request saved for review. No payment was taken and no advertisement has been launched."
    }, 201, cors);
  } catch (error) {
    if (String(error?.message || "").includes("INVALID_FIELD"))
      return json({ error: "Check the campaign title, description and selected video." }, 400, cors);
    console.error("Campaign request could not be saved:", error);
    return json({ error: "Campaign request could not be saved. Please try again." }, 500, cors);
  }
}
__name(promotionRoute, "promotionRoute");
const LIVE_ARTIST_MIN_WITHDRAWAL_NGN = 50000;
async function withdrawalRoute(request, env, userId) {
  const cors = corsHeaders(request, env);
  if (request.method !== "POST")
    return null;
  let body;
  try {
    body = await readJson(request);
  } catch {
    return json({ error: "A valid withdrawal request is required." }, 400, cors);
  }
  const amount = Number(body?.amount);
  if (!Number.isSafeInteger(amount) || amount < 1)
    return json({ error: "Enter a valid whole-naira withdrawal amount.", minimum_withdrawal_ngn: LIVE_ARTIST_MIN_WITHDRAWAL_NGN }, 400, cors);
  if (amount < LIVE_ARTIST_MIN_WITHDRAWAL_NGN)
    return json({ error: "The minimum LIVE artist withdrawal is ₦50,000. Only available LIVE gift earnings count; pending earnings do not count.", minimum_withdrawal_ngn: LIVE_ARTIST_MIN_WITHDRAWAL_NGN }, 400, cors);
  return json({ error: "LIVE artist withdrawals are not open yet. Secure server-side payout processing is still being completed.", minimum_withdrawal_ngn: LIVE_ARTIST_MIN_WITHDRAWAL_NGN }, 503, cors);
}
__name(withdrawalRoute, "withdrawalRoute");
async function adminWithdrawalsRoute(request, env, session, url) {
  const cors = corsHeaders(request, env);
  if (session.role !== "admin")
    return json({ error: "Admin access required" }, 403, cors);
  if (request.method !== "GET")
    return json({ error: "Method not allowed" }, 405, cors);
  const status = url.searchParams.get("status");
  const allowed = /* @__PURE__ */ new Set(["pending", "approved", "rejected", "paid"]);
  if (status && !allowed.has(status))
    return json({ error: "Invalid withdrawal status" }, 400, cors);
  const rawLimit = Number(url.searchParams.get("limit") || 100);
  if (!Number.isInteger(rawLimit) || rawLimit < 1)
    return json({ error: "Invalid limit" }, 400, cors);
  const limit = Math.min(100, rawLimit);
  const query = status ? env.DB.prepare("SELECT w.id, w.user_id, p.display_name, w.amount, w.bank_name, w.account_name, w.account_number, w.status, w.created_at FROM withdrawals w LEFT JOIN profiles p ON p.id = w.user_id WHERE w.status = ? ORDER BY w.created_at DESC LIMIT ?").bind(status, limit) : env.DB.prepare("SELECT w.id, w.user_id, p.display_name, w.amount, w.bank_name, w.account_name, w.account_number, w.status, w.created_at FROM withdrawals w LEFT JOIN profiles p ON p.id = w.user_id ORDER BY w.created_at DESC LIMIT ?").bind(limit);
  const rows = await query.all();
  return json({ withdrawals: rows.results || [] }, 200, cors);
}
__name(adminWithdrawalsRoute, "adminWithdrawalsRoute");
async function adminSongsRoute(request, env, session, url) {
  const cors = corsHeaders(request, env);
  if (session.role !== "admin")
    return json({ error: "Admin access required" }, 403, cors);
  if (request.method === "GET") {
    const status = url.searchParams.get("status");
    const allowed = /* @__PURE__ */ new Set(["draft", "pending", "approved", "published", "rejected", "archived"]);
    if (status && !allowed.has(status))
      return json({ error: "Invalid song status" }, 400, cors);
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") || 100)));
    if (!Number.isInteger(limit))
      return json({ error: "Invalid limit" }, 400, cors);
    const query = status ? env.DB.prepare("SELECT s.id, s.artist_id, a.artist_name, s.title, s.genre, s.audio_url, s.cover_url, s.duration_seconds, s.status, s.created_at, s.updated_at FROM songs s LEFT JOIN artists a ON a.id = s.artist_id WHERE s.status = ? ORDER BY s.created_at DESC LIMIT ?").bind(status, limit) : env.DB.prepare("SELECT s.id, s.artist_id, a.artist_name, s.title, s.genre, s.audio_url, s.cover_url, s.duration_seconds, s.status, s.created_at, s.updated_at FROM songs s LEFT JOIN artists a ON a.id = s.artist_id ORDER BY s.created_at DESC LIMIT ?").bind(limit);
    const rows = await query.all();
    return json({ songs: rows.results || [] }, 200, cors);
  }
  if (request.method === "PATCH") {
    const songId = url.pathname.slice("/api/admin/songs/".length);
    if (!/^[0-9a-f-]{36}$/i.test(songId))
      return json({ error: "Invalid song ID" }, 400, cors);
    let body;
    try {
      body = await readJson(request);
    } catch {
      return json({ error: "Invalid JSON body" }, 400, cors);
    }
    const status = String(body?.status || "");
    if (!(/* @__PURE__ */ new Set(["approved", "published", "rejected", "archived"])).has(status)) {
      return json({ error: "Status must be approved, published, rejected, or archived" }, 400, cors);
    }
    const result = await env.DB.prepare("UPDATE songs SET status = ?, updated_at = ? WHERE id = ?").bind(status, (/* @__PURE__ */ new Date()).toISOString(), songId).run();
    if (!result.meta?.changes)
      return json({ error: "Song not found" }, 404, cors);
    return json({ success: true, id: songId, status }, 200, cors);
  }
  return json({ error: "Method not allowed" }, 405, cors);
}
__name(adminSongsRoute, "adminSongsRoute");
async function adminVideosRoute(request, env, session, url) {
  const cors = corsHeaders(request, env);
  if (session.role !== "admin")
    return json({ error: "Admin access required" }, 403, cors);
  if (request.method === "GET") {
    const status = url.searchParams.get("status");
    const allowed = /* @__PURE__ */ new Set(["pending", "approved", "published", "rejected"]);
    if (status && !allowed.has(status))
      return json({ error: "Invalid video status" }, 400, cors);
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") || 100)));
    if (!Number.isInteger(limit))
      return json({ error: "Invalid limit" }, 400, cors);
    const query = status ? env.DB.prepare("SELECT id, artist_id, title, description, video_url, thumbnail_url, status, tiktok_url, instagram_url, facebook_url, youtube_url, views, likes, created_at FROM artist_videos WHERE status = ? ORDER BY created_at DESC LIMIT ?").bind(status, limit) : env.DB.prepare("SELECT id, artist_id, title, description, video_url, thumbnail_url, status, tiktok_url, instagram_url, facebook_url, youtube_url, views, likes, created_at FROM artist_videos ORDER BY created_at DESC LIMIT ?").bind(limit);
    const rows = await query.all();
    return json({ videos: rows.results || [] }, 200, cors);
  }
  const videoId = url.pathname.slice("/api/admin/videos/".length);
  if (url.pathname !== "/api/admin/videos" && !/^[0-9a-f-]{36}$/.test(videoId)) {
    return json({ error: "Invalid video ID" }, 400, cors);
  }
  if (request.method === "PATCH") {
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "Invalid JSON body" }, 400, cors);
    }
    const status = String(body?.status || "");
    if (!(/* @__PURE__ */ new Set(["approved", "published", "rejected"])).has(status)) {
      return json({ error: "Status must be approved, published, or rejected" }, 400, cors);
    }
    const result = await env.DB.prepare("UPDATE artist_videos SET status = ? WHERE id = ?").bind(status, videoId).run();
    if (!result.meta?.changes)
      return json({ error: "Video not found" }, 404, cors);
    return json({ success: true, id: videoId, status }, 200, cors);
  }
  if (request.method === "DELETE") {
    const result = await env.DB.prepare("DELETE FROM artist_videos WHERE id = ?").bind(videoId).run();
    if (!result.meta?.changes)
      return json({ error: "Video not found" }, 404, cors);
    return json({ success: true, id: videoId, storageObjectRetained: true }, 200, cors);
  }
  return json({ error: "Method not allowed" }, 405, cors);
}
__name(adminVideosRoute, "adminVideosRoute");
async function deriveAdminPinHash(pin, salt, iterations) {
  const material = await crypto.subtle.importKey("raw", new TextEncoder().encode(pin), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt: new TextEncoder().encode(salt), iterations, hash: "SHA-256" },
    material,
    256
  );
  return paystackHex(bits);
}
__name(deriveAdminPinHash, "deriveAdminPinHash");
function constantTimeTextEqual(a, b) {
  const left = new TextEncoder().encode(String(a || ""));
  const right = new TextEncoder().encode(String(b || ""));
  if (left.length !== right.length)
    return false;
  let diff = 0;
  for (let i = 0; i < left.length; i++)
    diff |= left[i] ^ right[i];
  return diff === 0;
}
__name(constantTimeTextEqual, "constantTimeTextEqual");
async function memberAccountPinRoute(request, env, session) {
  const cors = corsHeaders(request, env);
  if (request.method !== "POST")
    return json({ error: "Method not allowed" }, 405, cors);
  let body;
  try {
    body = await readJson(request);
  } catch {
    return json({ error: "Invalid JSON body" }, 400, cors);
  }
  const pin = String(body?.pin || "");
  if (!/^\d{4,6}$/.test(pin))
    return json({ error: "PIN must contain 4\u20136 digits" }, 400, cors);
  const salt = paystackHex(crypto.getRandomValues(new Uint8Array(16)));
  const iterations = 21e4;
  const hash = await deriveAdminPinHash(pin, salt, iterations);
  await env.DB.prepare(
    "INSERT INTO member_account_pins (user_id, pin_hash, pin_salt, pin_iterations, pin_changed_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET pin_hash = excluded.pin_hash, pin_salt = excluded.pin_salt, pin_iterations = excluded.pin_iterations, pin_changed_at = excluded.pin_changed_at"
  ).bind(session.user_id, hash, salt, iterations, (/* @__PURE__ */ new Date()).toISOString()).run();
  return json({ ok: true, pinConfigured: true }, 200, cors);
}
__name(memberAccountPinRoute, "memberAccountPinRoute");
async function verifyMemberAccountPin(request, env, session) {
  const cors = corsHeaders(request, env);
  if (request.method !== "POST")
    return json({ error: "Method not allowed" }, 405, cors);
  let body;
  try {
    body = await readJson(request);
  } catch {
    return json({ error: "Invalid JSON body" }, 400, cors);
  }
  const pin = String(body?.pin || "");
  if (!/^\d{4,6}$/.test(pin))
    return json({ error: "Enter your 4\u20136 digit PIN" }, 400, cors);
  const saved = await env.DB.prepare(
    "SELECT pin_hash, pin_salt, pin_iterations FROM member_account_pins WHERE user_id = ? LIMIT 1"
  ).bind(session.user_id).first();
  if (!saved?.pin_hash || !saved?.pin_salt || !saved?.pin_iterations) {
    return json({ error: "Account PIN has not been configured", pinConfigured: false }, 409, cors);
  }
  const hash = await deriveAdminPinHash(pin, saved.pin_salt, Number(saved.pin_iterations));
  if (!constantTimeTextEqual(hash, saved.pin_hash))
    return json({ error: "Incorrect PIN" }, 401, cors);
  return json({ ok: true, verified: true }, 200, cors);
}
__name(verifyMemberAccountPin, "verifyMemberAccountPin");
async function adminPinRoute(request, env, session) {
  const cors = corsHeaders(request, env);
  if (session.role !== "admin")
    return json({ error: "Admin access required" }, 403, cors);
  const admin = await env.DB.prepare("SELECT pin_hash, pin_salt, pin_iterations FROM platform_admins WHERE user_id = ? AND active = 1 LIMIT 1").bind(session.user_id).first();
  if (!admin)
    return json({ error: "Admin account not found" }, 403, cors);
  let body;
  try {
    body = await readJson(request);
  } catch {
    return json({ error: "Invalid JSON body" }, 400, cors);
  }
  if (request.method === "POST" && new URL(request.url).pathname === "/api/admin/pin/setup") {
    const pin = String(body?.pin || "");
    if (!/^\d{4,6}$/.test(pin))
      return json({ error: "PIN must contain 4\u20136 digits" }, 400, cors);
    if (admin.pin_hash)
      return json({ error: "Admin PIN is already configured" }, 409, cors);
    const salt = paystackHex(crypto.getRandomValues(new Uint8Array(16)));
    const iterations = 21e4;
    const hash = await deriveAdminPinHash(pin, salt, iterations);
    await env.DB.prepare("UPDATE platform_admins SET pin_hash = ?, pin_salt = ?, pin_iterations = ?, pin_changed_at = ? WHERE user_id = ?").bind(hash, salt, iterations, (/* @__PURE__ */ new Date()).toISOString(), session.user_id).run();
    return json({ ok: true, pinConfigured: true }, 200, cors);
  }
  if (request.method === "POST" && new URL(request.url).pathname === "/api/admin/pin/verify") {
    if (!admin.pin_hash || !admin.pin_salt || !admin.pin_iterations)
      return json({ error: "Admin PIN has not been configured", pinConfigured: false }, 409, cors);
    const pin = String(body?.pin || "");
    if (!/^\d{4,6}$/.test(pin))
      return json({ error: "Enter your 4\u20136 digit PIN" }, 400, cors);
    const hash = await deriveAdminPinHash(pin, admin.pin_salt, Number(admin.pin_iterations));
    if (!constantTimeTextEqual(hash, admin.pin_hash))
      return json({ error: "Incorrect Admin PIN" }, 401, cors);
    return json({ ok: true, verified: true }, 200, cors);
  }
  if (request.method === "PUT" && new URL(request.url).pathname === "/api/admin/pin") {
    if (!admin.pin_hash || !admin.pin_salt || !admin.pin_iterations)
      return json({ error: "Admin PIN has not been configured" }, 409, cors);
    const currentPin = String(body?.currentPin || ""), newPin = String(body?.newPin || "");
    if (!/^\d{4,6}$/.test(newPin))
      return json({ error: "New PIN must contain 4\u20136 digits" }, 400, cors);
    const currentHash = await deriveAdminPinHash(currentPin, admin.pin_salt, Number(admin.pin_iterations));
    if (!constantTimeTextEqual(currentHash, admin.pin_hash))
      return json({ error: "Current PIN is incorrect" }, 401, cors);
    const salt = paystackHex(crypto.getRandomValues(new Uint8Array(16))), iterations = 21e4;
    const hash = await deriveAdminPinHash(newPin, salt, iterations);
    await env.DB.prepare("UPDATE platform_admins SET pin_hash = ?, pin_salt = ?, pin_iterations = ?, pin_changed_at = ? WHERE user_id = ?").bind(hash, salt, iterations, (/* @__PURE__ */ new Date()).toISOString(), session.user_id).run();
    return json({ ok: true, pinConfigured: true }, 200, cors);
  }
  return json({ error: "Method not allowed" }, 405, cors);
}
__name(adminPinRoute, "adminPinRoute");
async function adminDashboardRoute(request, env, session) {
  const cors = corsHeaders(request, env);
  if (request.method !== "GET")
    return null;
  if (session.role !== "admin")
    return json({ error: "Admin access required" }, 403, cors);
  const [sales, beats, users, orders, recent, music, videos, pictures] = await Promise.all([
    env.DB.prepare("SELECT COALESCE(SUM(CASE WHEN status = 'paid' THEN amount_ngn ELSE 0 END), 0) AS totalSales, COALESCE(SUM(CASE WHEN status = 'paid' THEN platform_fee_ngn ELSE 0 END), 0) AS platformCommission, COALESCE(SUM(CASE WHEN status = 'paid' THEN producer_payout_ngn ELSE 0 END), 0) AS producerPayouts, SUM(CASE WHEN status = 'paid' THEN 1 ELSE 0 END) AS paidOrders, SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pendingOrders, COUNT(*) AS totalOrders FROM marketplace_orders").first(),
    env.DB.prepare("SELECT COUNT(*) AS publishedBeats, (SELECT COUNT(*) FROM marketplace_producer_payouts WHERE status = 'active') AS connectedProducers FROM marketplace_beats WHERE status = 'published'").first(),
    env.DB.prepare("SELECT COUNT(*) AS totalUsers FROM app_users WHERE status = 'active'").first(),
    env.DB.prepare("SELECT COUNT(*) AS totalOrders FROM marketplace_orders").first(),
    env.DB.prepare("SELECT beat_title, producer_name, amount_ngn, platform_fee_ngn, producer_payout_ngn, paid_at, paystack_reference FROM marketplace_orders WHERE status = 'paid' ORDER BY paid_at DESC LIMIT 10").all(),
    env.DB.prepare("SELECT COUNT(*) AS totalMusic, SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pendingMusic FROM songs").first(),
    env.DB.prepare("SELECT COUNT(*) AS totalVideos, SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pendingVideos FROM artist_videos").first(),
    env.DB.prepare("SELECT COUNT(*) AS totalPictures, SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pendingPictures FROM picture_posts").first()
  ]);
  return json({
    ok: true,
    stats: {
      totalSales: Number(sales?.totalSales || 0),
      platformCommission: Number(sales?.platformCommission || 0),
      producerPayouts: Number(sales?.producerPayouts || 0),
      paidOrders: Number(sales?.paidOrders || 0),
      pendingOrders: Number(sales?.pendingOrders || 0),
      totalOrders: Number(sales?.totalOrders || orders?.totalOrders || 0),
      publishedBeats: Number(beats?.publishedBeats || 0),
      connectedProducers: Number(beats?.connectedProducers || 0),
      totalUsers: Number(users?.totalUsers || 0),
      totalMusic: Number(music?.totalMusic || 0),
      pendingMusic: Number(music?.pendingMusic || 0),
      totalVideos: Number(videos?.totalVideos || 0),
      pendingVideos: Number(videos?.pendingVideos || 0),
      totalPictures: Number(pictures?.totalPictures || 0),
      pendingPictures: Number(pictures?.pendingPictures || 0)
    },
    recentSales: recent.results || []
  }, 200, cors);
}
__name(adminDashboardRoute, "adminDashboardRoute");
async function adminCommissionRoute(request, env, session) {
  const cors = corsHeaders(request, env);
  if (request.method !== "GET")
    return null;
  if (session.role !== "admin")
    return json({ error: "Admin access required" }, 403, cors);
  const limit = Math.min(100, Math.max(1, Number(new URL(request.url).searchParams.get("limit") || 50)));
  if (!Number.isInteger(limit))
    return json({ error: "Invalid limit" }, 400, cors);
  const rows = await env.DB.prepare(
    "SELECT id, beat_title, producer_name, amount_ngn, status, platform_fee_percent, platform_fee_ngn, producer_payout_ngn, paid_at, paystack_reference FROM marketplace_orders WHERE status = 'paid' ORDER BY paid_at DESC LIMIT ?"
  ).bind(limit).all();
  return json({ orders: rows.results || [] }, 200, cors);
}
__name(adminCommissionRoute, "adminCommissionRoute");
function paystackHex(bytes) {
  return [...new Uint8Array(bytes)].map((value) => value.toString(16).padStart(2, "0")).join("");
}
__name(paystackHex, "paystackHex");
async function verifyPaystackSignature(rawBody, signature, secret) {
  if (!secret || !signature)
    return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-512" },
    false,
    ["sign"]
  );
  const digest = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(rawBody));
  return paystackHex(digest) === String(signature).toLowerCase();
}
__name(verifyPaystackSignature, "verifyPaystackSignature");
async function initializePaystack(env, { email, amountNgn, reference, metadata, returnUrl, subaccount, bearer, secretKey }) {
  const paystackSecretKey = secretKey || env.PAYSTACK_SECRET_KEY;
  if (!paystackSecretKey)
    throw new Error("Paystack secret key is not configured in the Cloudflare Worker.");
  const callback = String(returnUrl || env.APP_PUBLIC_URL || "https://artistlevelup.com.ng");
  const safeCallback = /^https:\/\/(artistlevelup\.com\.ng|www\.artistlevelup\.com\.ng)(\/|$)/i.test(callback) ? callback : "https://artistlevelup.com.ng";
  const response2 = await fetch("https://api.paystack.co/transaction/initialize", {
    method: "POST",
    headers: { Authorization: "Bearer " + paystackSecretKey, "Content-Type": "application/json" },
    body: JSON.stringify({
      email,
      amount: Math.round(Number(amountNgn) * 100),
      reference,
      callback_url: safeCallback,
      metadata,
      ...(subaccount ? { subaccount } : {}),
      ...(bearer === "account" || bearer === "subaccount" ? { bearer } : {})
    })
  });
  const payload = await response2.json().catch(() => ({}));
  if (!response2.ok || payload.status !== true || !payload.data?.authorization_url) {
    throw new Error(payload.message || "Paystack could not initialize checkout.");
  }
  return payload.data;
}
__name(initializePaystack, "initializePaystack");

async function activateArtistProSubscription(env, payment, reference, paidAt) {
  const meta = JSON.parse(payment.metadata_json || "{}");
  const plan = meta.plan === "Yearly" ? "Yearly" : meta.plan === "Monthly" ? "Monthly" : "";
  const amount = plan === "Yearly" ? 25000 : plan === "Monthly" ? 2500 : 0;
  if (!plan || Number(payment.amount_ngn) !== amount || payment.currency !== "NGN") throw new Error("Artist Pro payment configuration mismatch");
  const current = await env.DB.prepare("SELECT status, expires_at FROM artist_pro_subscriptions WHERE user_id = ? LIMIT 1").bind(payment.user_id).first();
  const nowMs = Date.parse(paidAt);
  const endMs = current?.status === "active" ? Date.parse(current.expires_at) : 0;
  const startMs = Number.isFinite(endMs) && endMs > nowMs ? endMs : nowMs;
  const startsAt = new Date(startMs).toISOString();
  const expiresAt = new Date(startMs + (plan === "Yearly" ? 365 : 30) * 86400000).toISOString();
  await env.DB.batch([
    env.DB.prepare("UPDATE payment_transactions SET status = 'paid', paid_at = COALESCE(paid_at, ?) WHERE reference = ? AND user_id = ?").bind(paidAt, reference, payment.user_id),
    env.DB.prepare("INSERT INTO artist_pro_subscriptions (id,user_id,plan,amount_ngn,status,starts_at,expires_at,payment_reference,updated_at) VALUES (?,?,?,?,'active',?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET plan=excluded.plan,amount_ngn=excluded.amount_ngn,status='active',starts_at=excluded.starts_at,expires_at=excluded.expires_at,payment_reference=excluded.payment_reference,updated_at=excluded.updated_at").bind(crypto.randomUUID(),payment.user_id,plan,amount,startsAt,expiresAt,reference,paidAt)
  ]);
  return {plan,amount_ngn:amount,status:"active",starts_at:startsAt,expires_at:expiresAt,payment_reference:reference};
}
__name(activateArtistProSubscription, "activateArtistProSubscription");

async function liveCoinCheckoutRoute(request, env, userId) {
  const cors=corsHeaders(request,env);
  if(request.method!=="POST") return json({error:"Method not allowed"},405,cors);
  if(env.LIVE_COIN_PURCHASES_ENABLED!=="true") return json({error:"LIVE coin purchases are not open yet."},503,cors);
  const body=await readJson(request), coins=Number(body?.coins);
  if(!Number.isSafeInteger(coins)||![50,100,200,500,1000,2000,5000].includes(coins)) return json({error:"Choose one of the available LIVE coin packages."},400,cors);
  const credentials=await env.DB.prepare("SELECT email_normalized,email_verified_at FROM app_credentials WHERE user_id=? LIMIT 1").bind(userId).first();
  if(!credentials?.email_normalized||!credentials.email_verified_at) return json({error:"Verify your member email before buying LIVE coins."},403,cors);
  if(!env.PAYSTACK_SECRET_KEY) return json({error:"Paystack is not configured for LIVE coin purchases."},503,cors);
  const amount=coins*15, reference="ALU-COIN-"+crypto.randomUUID(), now=new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare("INSERT OR IGNORE INTO live_gift_wallets (account_key,account_type,owner_user_id,balance_coins,created_at,updated_at) VALUES (?,'user',?,0,?,?)").bind("user:"+userId,userId,now,now),
    env.DB.prepare("INSERT INTO live_coin_purchase_orders (id,reference,user_id,amount_ngn,currency,coin_amount,status,created_at) VALUES (?,?,?,?,'NGN',?,'pending',?)").bind(crypto.randomUUID(),reference,userId,amount,coins,now)
  ]);
  try {
    const metadata={purpose:"live_coin_purchase",user_id:userId,coin_amount:coins};
    const callback=String(env.APP_PUBLIC_URL||"https://artistlevelup.com.ng")+"/?alu_live_coin_payment=1";
    const checkout=await initializePaystack(env,{email:credentials.email_normalized,amountNgn:amount,reference,metadata,returnUrl:callback});
    return json({ok:true,authorization_url:checkout.authorization_url,reference,amount_ngn:amount,coin_amount:coins,coin_price_ngn:15},200,cors);
  } catch(error) {
    await env.DB.prepare("UPDATE live_coin_purchase_orders SET status='failed' WHERE reference=? AND status='pending'").bind(reference).run();
    return json({error:String(error?.message||"LIVE coin checkout failed")},503,cors);
  }
}
__name(liveCoinCheckoutRoute,"liveCoinCheckoutRoute");

async function artistProCheckoutRoute(request,env,userId) {
  const cors=corsHeaders(request,env);
  if(request.method!=="POST") return json({error:"Method not allowed"},405,cors);
  const body=await readJson(request);
  const plan=body?.plan==="Yearly"?"Yearly":body?.plan==="Monthly"?"Monthly":"";
  if(!plan) return json({error:"Choose a valid Artist Pro plan."},400,cors);
  const c=await env.DB.prepare("SELECT email_normalized,email_verified_at FROM app_credentials WHERE user_id=? LIMIT 1").bind(userId).first();
  if(!c?.email_normalized||!c.email_verified_at) return json({error:"Verify your member email before checkout."},403,cors);
  if(!env.PAYSTACK_SECRET_KEY) return json({error:"Paystack is not configured."},503,cors);
  const amount=plan==="Yearly"?25000:2500, reference="ALU-PRO-"+crypto.randomUUID(), now=new Date().toISOString();
  const metadata={purpose:"artist_pro",plan,user_id:userId};
  await env.DB.prepare("INSERT INTO payment_transactions (id,reference,user_id,purpose,amount_ngn,currency,status,metadata_json,created_at) VALUES (?,?,?,'artist_pro',?,'NGN','pending',?,?)").bind(crypto.randomUUID(),reference,userId,amount,JSON.stringify(metadata),now).run();
  try {
    const callback=String(env.APP_PUBLIC_URL||"https://artistlevelup.com.ng")+"/?alu_pro_payment=1";
    const checkout=await initializePaystack(env,{email:c.email_normalized,amountNgn:amount,reference,metadata,returnUrl:callback});
    return json({ok:true,authorization_url:checkout.authorization_url,reference},200,cors);
  } catch(e) {
    await env.DB.prepare("UPDATE payment_transactions SET status='failed' WHERE reference=?").bind(reference).run();
    return json({error:String(e?.message||"Artist Pro checkout failed")},503,cors);
  }
}
__name(artistProCheckoutRoute, "artistProCheckoutRoute");

async function artistProVerifyRoute(request,env,userId) {
  const cors=corsHeaders(request,env);
  if(request.method!=="POST") return json({error:"Method not allowed"},405,cors);
  const body=await readJson(request), reference=cleanText(body?.reference,120,true);
  if(!reference) return json({error:"Payment reference is required."},400,cors);
  const payment=await env.DB.prepare("SELECT reference,user_id,amount_ngn,currency,status,metadata_json FROM payment_transactions WHERE reference=? AND user_id=? AND purpose='artist_pro' LIMIT 1").bind(reference,userId).first();
  if(!payment) return json({error:"Artist Pro payment reference was not found."},404,cors);
  if(payment.status==="paid") {
    const sub=await env.DB.prepare("SELECT plan,amount_ngn,status,starts_at,expires_at,payment_reference FROM artist_pro_subscriptions WHERE user_id=? AND payment_reference=? LIMIT 1").bind(userId,reference).first();
    if(sub) return json({ok:true,paid:true,subscription:sub},200,cors);
    return json({error:"Payment is recorded but the subscription needs review."},409,cors);
  }
  const v=await fetch("https://api.paystack.co/transaction/verify/"+encodeURIComponent(reference),{headers:{Authorization:"Bearer "+env.PAYSTACK_SECRET_KEY}});
  const result=await v.json().catch(()=>({})), meta=JSON.parse(payment.metadata_json||"{}");
  const expected=meta.plan==="Yearly"?2500000:meta.plan==="Monthly"?250000:0;
  if(!v.ok||result.status!==true||result.data?.status!=="success"||Number(result.data?.amount)!==expected||String(result.data?.currency)!=="NGN"||Number(payment.amount_ngn)*100!==expected||payment.currency!=="NGN") return json({error:"Paystack has not confirmed this Artist Pro payment yet."},409,cors);
  const sub=await activateArtistProSubscription(env,payment,reference,new Date().toISOString());
  await sendPushToUser(env,userId,{title:"Artist Pro activated",body:"Your Artist Pro subscription is now active.",url:"/#pro"});
  return json({ok:true,paid:true,subscription:sub},200,cors);
}
__name(artistProVerifyRoute, "artistProVerifyRoute");

async function artistProStatusRoute(request,env,userId) {
  const cors=corsHeaders(request,env);
  if(request.method!=="GET") return json({error:"Method not allowed"},405,cors);
  const sub=await env.DB.prepare("SELECT plan,amount_ngn,status,starts_at,expires_at,payment_reference FROM artist_pro_subscriptions WHERE user_id=? LIMIT 1").bind(userId).first();
  const active=!!sub&&sub.status==="active"&&Date.parse(sub.expires_at)>Date.now();
  return json({ok:true,active,subscription:active?sub:null},200,cors);
}
__name(artistProStatusRoute, "artistProStatusRoute");

async function musicUploadFeeCheckoutRoute(request,env,userId) {
  const cors=corsHeaders(request,env);
  if(request.method!=="POST") return json({error:"Method not allowed"},405,cors);
  const body=await readJson(request);
  if(body?.upload_type!=="music") return json({error:"Choose a valid music upload type."},400,cors);
  const c=await env.DB.prepare("SELECT email_normalized,email_verified_at FROM app_credentials WHERE user_id=? LIMIT 1").bind(userId).first();
  if(!c?.email_normalized||!c.email_verified_at) return json({error:"Verify your member email before checkout."},403,cors);
  if(!env.PAYSTACK_SECRET_KEY) return json({error:"Paystack is not configured."},503,cors);
  const reference="ALU-MUSIC-"+crypto.randomUUID(), now=new Date().toISOString(), metadata={purpose:"song_upload",upload_type:"music",user_id:userId};
  await env.DB.prepare("INSERT INTO payment_transactions (id,reference,user_id,purpose,amount_ngn,currency,status,metadata_json,created_at) VALUES (?,?,?,'song_upload',5000,'NGN','pending',?,?)").bind(crypto.randomUUID(),reference,userId,JSON.stringify(metadata),now).run();
  try {
    const callback=String(env.APP_PUBLIC_URL||"https://artistlevelup.com.ng")+"/?upload_fee=return";
    const checkout=await initializePaystack(env,{email:c.email_normalized,amountNgn:5000,reference,metadata,returnUrl:callback});
    return json({ok:true,authorization_url:checkout.authorization_url,reference,fee_display:"₦5,000"},200,cors);
  } catch(e) {
    await env.DB.prepare("UPDATE payment_transactions SET status='failed' WHERE reference=?").bind(reference).run();
    return json({error:String(e?.message||"Music upload checkout failed")},503,cors);
  }
}
__name(musicUploadFeeCheckoutRoute, "musicUploadFeeCheckoutRoute");

async function musicUploadFeeVerifyRoute(request,env,userId) {
  const cors=corsHeaders(request,env);
  if(request.method!=="POST") return json({error:"Method not allowed"},405,cors);
  const body=await readJson(request), reference=cleanText(body?.reference,120,true);
  if(!reference) return json({error:"Payment reference is required."},400,cors);
  const payment=await env.DB.prepare("SELECT reference,user_id,amount_ngn,currency,status FROM payment_transactions WHERE reference=? AND user_id=? AND purpose='song_upload' LIMIT 1").bind(reference,userId).first();
  if(!payment) return json({error:"Music upload payment reference was not found."},404,cors);
  if(payment.status==="paid") return json({ok:true,paid:true,reference,fee_display:"₦5,000"},200,cors);
  const v=await fetch("https://api.paystack.co/transaction/verify/"+encodeURIComponent(reference),{headers:{Authorization:"Bearer "+env.PAYSTACK_SECRET_KEY}});
  const result=await v.json().catch(()=>({}));
  if(!v.ok||result.status!==true||result.data?.status!=="success"||Number(result.data?.amount)!==500000||String(result.data?.currency)!=="NGN"||Number(payment.amount_ngn)!==5000||payment.currency!=="NGN") return json({error:"Paystack has not confirmed this music upload payment yet."},409,cors);
  await env.DB.prepare("UPDATE payment_transactions SET status='paid',paid_at=COALESCE(paid_at,?) WHERE reference=? AND user_id=?").bind(new Date().toISOString(),reference,userId).run();
  return json({ok:true,paid:true,reference,fee_display:"₦5,000"},200,cors);
}
__name(musicUploadFeeVerifyRoute, "musicUploadFeeVerifyRoute");



// V101 country-to-local-currency map used by both FX display and CPC billing.
const AD_COUNTRY_CURRENCY_V101 = Object.freeze({"AW":"AWG","AF":"AFN","AO":"AOA","AI":"XCD","AX":"EUR","AL":"ALL","AD":"EUR","AE":"AED","AR":"ARS","AM":"AMD","AS":"USD","TF":"EUR","AG":"XCD","AU":"AUD","AT":"EUR","AZ":"AZN","BI":"BIF","BE":"EUR","BJ":"XOF","BQ":"USD","BF":"XOF","BD":"BDT","BG":"BGN","BH":"BHD","BS":"BSD","BA":"BAM","BL":"EUR","BY":"BYN","BZ":"BZD","BM":"BMD","BO":"BOB","BR":"BRL","BB":"BBD","BN":"BND","BT":"INR","BV":"NOK","BW":"BWP","CF":"XAF","CA":"CAD","CC":"AUD","CH":"CHF","CL":"CLP","CN":"CNY","CI":"XOF","CM":"XAF","CD":"CDF","CG":"XAF","CK":"NZD","CO":"COP","KM":"KMF","CV":"CVE","CR":"CRC","CU":"CUP","CW":"XCG","CX":"AUD","KY":"KYD","CY":"EUR","CZ":"CZK","DE":"EUR","DJ":"DJF","DM":"XCD","DK":"DKK","DO":"DOP","DZ":"DZD","EC":"USD","EG":"EGP","ER":"ERN","EH":"MAD","ES":"EUR","EE":"EUR","ET":"ETB","FI":"EUR","FJ":"FJD","FK":"FKP","FR":"EUR","FO":"DKK","FM":"USD","GA":"XAF","GB":"GBP","GE":"GEL","GG":"GBP","GH":"GHS","GI":"GIP","GN":"GNF","GP":"EUR","GM":"GMD","GW":"XOF","GQ":"XAF","GR":"EUR","GD":"XCD","GL":"DKK","GT":"GTQ","GF":"EUR","GU":"USD","GY":"GYD","HK":"HKD","HM":"AUD","HN":"HNL","HR":"EUR","HT":"HTG","HU":"HUF","ID":"IDR","IM":"GBP","IN":"INR","IO":"USD","IE":"EUR","IR":"IRR","IQ":"IQD","IS":"ISK","IL":"ILS","IT":"EUR","JM":"JMD","JE":"GBP","JO":"JOD","JP":"JPY","KZ":"KZT","KE":"KES","KG":"KGS","KH":"KHR","KI":"AUD","KN":"XCD","KR":"KRW","KW":"KWD","LA":"LAK","LB":"LBP","LR":"LRD","LY":"LYD","LC":"XCD","LI":"CHF","LK":"LKR","LS":"ZAR","LT":"EUR","LU":"EUR","LV":"EUR","MO":"MOP","MF":"EUR","MA":"MAD","MC":"EUR","MD":"MDL","MG":"MGA","MV":"MVR","MX":"MXN","MH":"USD","MK":"MKD","ML":"XOF","MT":"EUR","MM":"MMK","ME":"EUR","MN":"MNT","MP":"USD","MZ":"MZN","MR":"MRU","MS":"XCD","MQ":"EUR","MU":"MUR","MW":"MWK","MY":"MYR","YT":"EUR","NA":"ZAR","NC":"XPF","NE":"XOF","NF":"AUD","NG":"NGN","NI":"NIO","NU":"NZD","NL":"EUR","NO":"NOK","NP":"NPR","NR":"AUD","NZ":"NZD","OM":"OMR","PK":"PKR","PA":"PAB","PN":"NZD","PE":"PEN","PH":"PHP","PW":"USD","PG":"PGK","PL":"PLN","PR":"USD","KP":"KPW","PT":"EUR","PY":"PYG","PS":"ILS","PF":"XPF","QA":"QAR","RE":"EUR","RO":"RON","RU":"RUB","RW":"RWF","SA":"SAR","SD":"SDG","SN":"XOF","SG":"SGD","GS":"GBP","SH":"SHP","SJ":"NOK","SB":"SBD","SL":"SLE","SV":"USD","SM":"EUR","SO":"SOS","PM":"EUR","RS":"RSD","SS":"SSP","ST":"STN","SR":"SRD","SK":"EUR","SI":"EUR","SE":"SEK","SZ":"SZL","SX":"XCG","SC":"SCR","SY":"SYP","TC":"USD","TD":"XAF","TG":"XOF","TH":"THB","TJ":"TJS","TK":"NZD","TM":"TMT","TL":"USD","TO":"TOP","TT":"TTD","TN":"TND","TR":"TRY","TV":"AUD","TW":"TWD","TZ":"TZS","UG":"UGX","UA":"UAH","UM":"USD","UY":"UYU","US":"USD","UZ":"UZS","VA":"EUR","VC":"XCD","VE":"VES","VG":"USD","VI":"USD","VN":"VND","VU":"VUV","WF":"XPF","WS":"WST","YE":"YER","ZA":"ZAR","ZM":"ZMW","ZW":"USD","XK":"EUR"});

// Agreed General Artist Level Up CPC rule:
// - Nigeria: NGN 20 per valid click.
// - Iran and Lebanon: agreed NGN-50-equivalent local amounts.
// - Every other mapped country: 2 units of its own local currency per valid click.
// The NGN ledger amount is calculated from the daily FX rate and rounded up to at
// least NGN 1 because the existing campaign ledger stores whole naira.
const AD_CLICK_PRICING_V101 = Object.freeze({
  NG: Object.freeze({ currency: "NGN", amount: 20, naira_reference: 20 }),
  IR: Object.freeze({ currency: "IRR", amount: 72000, naira_reference: 50 }),
  LB: Object.freeze({ currency: "LBP", amount: 3300, naira_reference: 50 })
});

async function adClickPriceForCountry(country) {
  const code=String(country||"").toUpperCase();
  const special=AD_CLICK_PRICING_V101[code];
  if(special) return special;
  const currency=AD_COUNTRY_CURRENCY_V101[code];
  if(!currency) return null;
  try {
    const fx=await getAdCurrencyToNgnRate(currency);
    const charge=Math.max(1,Math.ceil(2*Number(fx.rate)));
    if(!Number.isSafeInteger(charge)||charge<=0) return null;
    return {currency,amount:2,naira_reference:charge,fx_rate:Number(fx.rate),fx_updated_at:fx.updated_at||null};
  } catch {
    return null;
  }
}
async function adVisitorHash(request,campaignId) {
  const ip=request.headers.get("CF-Connecting-IP")||"unknown";
  const ua=(request.headers.get("User-Agent")||"").slice(0,300);
  const digest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(ip+"|"+ua+"|"+campaignId));
  return [...new Uint8Array(digest)].map(x=>x.toString(16).padStart(2,"0")).join("");
}
async function publicAdFeedRoute(request,env) {
  const cors=corsHeaders(request,env);
  if(request.method!=="GET") return json({error:"Method not allowed"},405,cors);
  const country=String(request.cf?.country||"").toUpperCase().slice(0,2);
  // Resolve the agreed local-currency CPC price before serving paid inventory.
  const clickPrice=await adClickPriceForCountry(country);
  if(!clickPrice) return json({ok:true,placement:"global_video",ads:[],reason:"advertising_currency_rate_unavailable"},200,cors);
  const now=new Date().toISOString();
  const clickCostNgn=Number(clickPrice.naira_reference);
  const rows=await env.DB.prepare("SELECT c.id,c.campaign_type,c.title,c.description,c.creative_url,c.thumbnail_url,c.destination_url,c.call_to_action FROM ad_campaigns c WHERE c.status='approved' AND c.spent_ngn+?<=c.total_budget_ngn AND (c.starts_at IS NULL OR c.starts_at<=?) AND (c.ends_at IS NULL OR c.ends_at>?) AND EXISTS (SELECT 1 FROM ad_campaign_payments p WHERE p.campaign_id=c.id AND p.status='paid') AND (EXISTS (SELECT 1 FROM json_each(c.target_countries_json) j WHERE j.value=?) OR EXISTS (SELECT 1 FROM json_each(c.target_countries_json) j WHERE j.value='ALL')) ORDER BY RANDOM() LIMIT 60").bind(clickCostNgn,now,now,country).all();
  const candidates=rows.results||[];
  const eligible=await Promise.all(candidates.map(async ad=>{
    const hash=await adVisitorHash(request,ad.id);
    const prior=await env.DB.prepare("SELECT id FROM ad_campaign_events WHERE campaign_id=? AND event_type='impression' AND visitor_hash=? AND created_at>=? LIMIT 1").bind(ad.id,hash,new Date(Date.now()-24*60*60*1000).toISOString()).first();
    return prior?null:ad;
  }));
  return json({ok:true,placement:"global_video",ads:eligible.filter(Boolean).slice(0,12)},200,cors);
}
async function adCampaignEventRoute(request,env) {
  const cors=corsHeaders(request,env);
  if(request.method!=="POST") return json({error:"Method not allowed"},405,cors);
  const body=await readJson(request), campaignId=cleanText(body?.campaign_id,64,true);
  const eventType=["impression","click","landing_visit"].includes(body?.event_type)?body.event_type:"";
  if(!campaignId||!eventType) return json({error:"Invalid advertising event."},400,cors);
  const country=String(request.cf?.country||"").toUpperCase().slice(0,2);
  const botScore=Number(request.cf?.botManagement?.score);
  if(Number.isFinite(botScore)&&botScore>0&&botScore<30) return json({ok:true,recorded:false,filtered:true},200,cors);
  const campaign=await env.DB.prepare("SELECT id,status,total_budget_ngn,spent_ngn,starts_at,ends_at FROM ad_campaigns WHERE id=? LIMIT 1").bind(campaignId).first();
  const now=new Date().toISOString();
  if(!campaign||campaign.status!=="approved"||Number(campaign.spent_ngn)>=Number(campaign.total_budget_ngn)||(campaign.starts_at&&campaign.starts_at>now)||(campaign.ends_at&&campaign.ends_at<=now)) return json({ok:true,recorded:false},200,cors);
  const paidPayment=await env.DB.prepare("SELECT id FROM ad_campaign_payments WHERE campaign_id=? AND status='paid' LIMIT 1").bind(campaignId).first();
  if(!paidPayment) return json({ok:true,recorded:false,reason:"verified_payment_required"},200,cors);
  const visitorHash=await adVisitorHash(request,campaignId);
  const dedupeHours=eventType==="impression"?24:1;
  const since=new Date(Date.now()-dedupeHours*60*60*1000).toISOString();
  if(eventType==="click"||eventType==="landing_visit") {
    const prerequisite=eventType==="click"?"impression":"click";
    const priorAction=await env.DB.prepare("SELECT id FROM ad_campaign_events WHERE campaign_id=? AND event_type=? AND visitor_hash=? AND created_at>=? LIMIT 1").bind(campaignId,prerequisite,visitorHash,new Date(Date.now()-24*60*60*1000).toISOString()).first();
    if(!priorAction) return json({ok:true,recorded:false,reason:"prior_engagement_required"},200,cors);
  }
  if(eventType==="click") {
    const price=await adClickPriceForCountry(country);
    if(!price) return json({ok:true,recorded:false,reason:"click_pricing_not_configured"},200,cors);
    const ip=request.headers.get("CF-Connecting-IP")||"unknown";
    const rateNow=Math.floor(Date.now()/1000);
    if(!await rateAllowed(env,"ad-click:ip:"+ip,rateNow)) return response({error:"Too many advertising clicks. Please try again shortly."},429,cors);
    const eventId=crypto.randomUUID();
    const chargeNgn=Number(price.naira_reference);
    if(!Number.isSafeInteger(chargeNgn)||chargeNgn<=0) return json({error:"Advertising click price is not configured safely."},503,cors);
    const insert=env.DB.prepare("INSERT INTO ad_campaign_events (id,campaign_id,event_type,placement,visitor_hash,created_at,country_code,local_currency,local_price,charge_ngn) SELECT ?,?,?,'global_video',?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM ad_campaign_events WHERE campaign_id=? AND event_type=? AND visitor_hash=? AND created_at>=?) AND EXISTS (SELECT 1 FROM ad_campaigns WHERE id=? AND status='approved' AND spent_ngn+?<=total_budget_ngn)").bind(eventId,campaignId,eventType,visitorHash,now,country,price.currency,price.amount,chargeNgn,campaignId,eventType,visitorHash,since,campaignId,chargeNgn);
    const spend=env.DB.prepare("UPDATE ad_campaigns SET spent_ngn=spent_ngn+?,status=CASE WHEN spent_ngn+?>=total_budget_ngn THEN 'completed' ELSE status END,updated_at=? WHERE id=? AND EXISTS (SELECT 1 FROM ad_campaign_events WHERE id=? AND event_type='click' AND charge_ngn=?)").bind(chargeNgn,chargeNgn,now,campaignId,eventId,chargeNgn);
    const results=await env.DB.batch([insert,spend]);
    const changed=Number(results?.[0]?.meta?.changes||0)>0;
    return json({ok:true,recorded:changed,deduplicated:!changed,charged_ngn:changed?chargeNgn:0,country,local_currency:price.currency,local_price:price.amount},changed?201:200,cors);
  }
  const insert=await env.DB.prepare("INSERT INTO ad_campaign_events (id,campaign_id,event_type,placement,visitor_hash,created_at,country_code,charge_ngn) SELECT ?,?,?,'global_video',?,?,?,0 WHERE NOT EXISTS (SELECT 1 FROM ad_campaign_events WHERE campaign_id=? AND event_type=? AND visitor_hash=? AND created_at>=?)").bind(crypto.randomUUID(),campaignId,eventType,visitorHash,now,country,campaignId,eventType,visitorHash,since).run();
  const changed=Number(insert?.meta?.changes||0)>0;
  return json({ok:true,recorded:changed,deduplicated:!changed},changed?201:200,cors);
}
async function publicAdLandingRoute(request,env,url) {
  const cors=corsHeaders(request,env);
  if(request.method!=="GET") return json({error:"Method not allowed"},405,cors);
  const campaignId=cleanText(url.searchParams.get("campaign_id"),64,true);
  if(!campaignId) return json({error:"Campaign not found."},400,cors);
  const campaign=await env.DB.prepare("SELECT id,destination_url,status FROM ad_campaigns WHERE id=? LIMIT 1").bind(campaignId).first();
  if(!campaign||!["approved","completed"].includes(campaign.status)||!campaign.destination_url) return json({error:"This advert is no longer available."},404,cors);
  const paid=await env.DB.prepare("SELECT id FROM ad_campaign_payments WHERE campaign_id=? AND status='paid' LIMIT 1").bind(campaignId).first();
  if(!paid) return json({error:"This advert is not available."},404,cors);
  let destination;
  try { destination=new URL(campaign.destination_url); if(!["http:","https:"].includes(destination.protocol)||destination.username||destination.password) throw new Error("invalid"); }
  catch { return json({error:"Advert destination is invalid."},410,cors); }
  const country=String(request.cf?.country||"").toUpperCase().slice(0,2);
  const visitorHash=await adVisitorHash(request,campaignId);
  const since=new Date(Date.now()-24*60*60*1000).toISOString();
  const priorClick=await env.DB.prepare("SELECT id FROM ad_campaign_events WHERE campaign_id=? AND event_type='click' AND visitor_hash=? AND created_at>=? LIMIT 1").bind(campaignId,visitorHash,since).first();
  if(priorClick) {
    const now=new Date().toISOString();
    await env.DB.prepare("INSERT INTO ad_campaign_events (id,campaign_id,event_type,placement,visitor_hash,created_at,country_code,charge_ngn) SELECT ?,?,'landing_visit','global_video',?,?,?,0 WHERE NOT EXISTS (SELECT 1 FROM ad_campaign_events WHERE campaign_id=? AND event_type='landing_visit' AND visitor_hash=? AND created_at>=?)").bind(crypto.randomUUID(),campaignId,visitorHash,now,country,campaignId,visitorHash,new Date(Date.now()-60*60*1000).toISOString()).run();
  }
  return new Response(null,{status:302,headers:{...cors,Location:destination.toString(),"Cache-Control":"no-store"}});
}
async function adCampaignReportRoute(request,env,userId) {
  const cors=corsHeaders(request,env);
  if(request.method!=="GET") return json({error:"Method not allowed"},405,cors);
  const rows=await env.DB.prepare("SELECT c.id,c.title,c.status,c.total_budget_ngn,c.spent_ngn,c.created_at,COALESCE(SUM(CASE WHEN e.event_type='impression' THEN 1 ELSE 0 END),0) AS impressions,COALESCE(SUM(CASE WHEN e.event_type='click' THEN 1 ELSE 0 END),0) AS clicks,COALESCE(SUM(CASE WHEN e.event_type='landing_visit' THEN 1 ELSE 0 END),0) AS landing_visits FROM ad_campaigns c LEFT JOIN ad_campaign_events e ON e.campaign_id=c.id WHERE c.user_id=? GROUP BY c.id ORDER BY c.created_at DESC LIMIT 100").bind(userId).all();
  const campaigns=(rows.results||[]).map(x=>({...x,ctr:Number(x.impressions)>0?Number((Number(x.clicks)/Number(x.impressions)*100).toFixed(2)):0}));
  return json({ok:true,campaigns},200,cors);
}

async function getAdCurrencyToNgnRate(currency) {
  const code=String(currency||"").toUpperCase();
  if(!/^[A-Z]{3}$/.test(code)) throw new Error("Invalid currency code.");
  if(code==="NGN") return {rate:1,updated_at:"Local currency"};
  const cacheKey=new Request("https://alu-fx-cache.invalid/latest/"+code);
  let response=await caches.default.match(cacheKey);
  if(!response) {
    response=await fetch("https://open.er-api.com/v6/latest/"+code,{headers:{"Accept":"application/json"},cf:{cacheTtl:3600,cacheEverything:true}});
    if(!response.ok) throw new Error("Exchange rate service unavailable.");
    const data=await response.clone().json();
    if(data?.result!=="success"||!Number.isFinite(Number(data?.rates?.NGN))||Number(data.rates.NGN)<=0) throw new Error("Exchange rate unavailable for "+code+".");
    const cached=new Response(JSON.stringify({rate:Number(data.rates.NGN),updated_at:data.time_last_update_utc||null}),{headers:{"Content-Type":"application/json","Cache-Control":"public, max-age=3600"}});
    await caches.default.put(cacheKey,cached);
    return {rate:Number(data.rates.NGN),updated_at:data.time_last_update_utc||null};
  }
  return await response.json();
}
async function publicAdFxRoute(request,env) {
  const cors=corsHeaders(request,env);
  if(request.method!=="GET") return json({error:"Method not allowed"},405,cors);
  const requested=new URL(request.url).searchParams.get("currency")||"LOCAL";
  const country=String(request.cf?.country||"").toUpperCase();
  const localCurrencyByCountry=AD_COUNTRY_CURRENCY_V101;;
  const code=requested.toUpperCase()==="LOCAL"?localCurrencyByCountry[country]:requested.toUpperCase();
  if(!code) return json({error:"Local currency is not available for this location. Please contact support."},422,cors);
  try {
    const fx=await getAdCurrencyToNgnRate(code);
    return json({ok:true,currency:code,country,base_currency:"NGN",rate:fx.rate,updated_at:fx.updated_at,source:"ExchangeRate-API" },200,cors);
  } catch(e) { return json({error:String(e?.message||"Currency conversion unavailable.")},503,cors); }
}
async function adCampaignsRoute(request,env,userId) {
  const cors=corsHeaders(request,env);
  if(request.method==="GET") {
    const rows=await env.DB.prepare("SELECT id,campaign_type,title,description,creative_url,thumbnail_url,destination_url,call_to_action,target_countries_json,target_audience_json,currency,total_budget_ngn,spent_ngn,status,review_note,starts_at,ends_at,created_at,updated_at FROM ad_campaigns WHERE user_id=? ORDER BY created_at DESC LIMIT 100").bind(userId).all();
    return json({ok:true,campaigns:rows.results||[]},200,cors);
  }
  if(request.method!=="POST") return json({error:"Method not allowed"},405,cors);
  const credentials=await env.DB.prepare("SELECT email_normalized,email_verified_at FROM app_credentials WHERE user_id=? LIMIT 1").bind(userId).first();
  if(!credentials?.email_normalized||!credentials.email_verified_at) return json({error:"Verify your email before creating an advertising campaign."},403,cors);
  const body=await readJson(request);
  const type=["video","website","product","service","business"].includes(body?.campaign_type)?body.campaign_type:"";
  const title=cleanText(body?.title,100,true);
  const description=cleanText(body?.description||"",500,false)||"";
  const creativeUrl=cleanText(body?.creative_url,2048,false);
  const thumbnailUrl=cleanText(body?.thumbnail_url,2048,false);
  const destinationUrl=cleanText(body?.destination_url,2048,false);
  const cta=["LEARN_MORE","VISIT_WEBSITE","SHOP_NOW","WATCH_NOW","JOIN_NOW","SIGN_UP","CONTACT_US"].includes(body?.call_to_action)?body.call_to_action:"LEARN_MORE";
  const safeUrl=(value)=>{if(!value)return true;try{const u=new URL(value);return (u.protocol==="https:"||u.protocol==="http:")&&!u.username&&!u.password;}catch{return false;}};
  if(!type) return json({error:"Choose a valid campaign type."},400,cors);
  if(!safeUrl(creativeUrl)||!safeUrl(thumbnailUrl)||!safeUrl(destinationUrl)) return json({error:"Campaign links must be valid HTTP or HTTPS URLs."},400,cors);
  if(type==="video"&&!creativeUrl) return json({error:"A video URL is required for a video campaign."},400,cors);
  if(["website","product","service","business"].includes(type)&&!destinationUrl) return json({error:"A destination website URL is required."},400,cors);
  const budgetCurrency=String(body?.budget_currency||"NGN").toUpperCase();
  const enteredBudget=Number(body?.budget_amount??body?.total_budget_ngn);
  if(!/^[A-Z]{3}$/.test(budgetCurrency)||!Number.isFinite(enteredBudget)||enteredBudget<=0||enteredBudget>1000000) return json({error:"Enter a valid campaign budget and currency."},400,cors);
  let fxRate=1,fxUpdatedAt="Local currency",budget=Math.round(enteredBudget);
  try {
    const fx=await getAdCurrencyToNgnRate(budgetCurrency);
    fxRate=Number(fx.rate);fxUpdatedAt=fx.updated_at||null;
    budget=Math.round(enteredBudget*fxRate);
  } catch(e) { return json({error:"Could not convert "+budgetCurrency+" to NGN. Please try again later."},503,cors); }
  if(!Number.isSafeInteger(budget)||budget<1000||budget>100000000) return json({error:"Converted campaign budget must be between ₦1,000 and ₦100,000,000."},400,cors);
  let countries=Array.isArray(body?.target_countries)?body.target_countries:["NG"];
  countries=[...new Set(countries.filter(x=>typeof x==="string"&&(x==="ALL"||/^[A-Z]{2}$/.test(x))).slice(0,10))];
  if(!countries.length) countries=["NG"];
  const audience=body?.target_audience&&typeof body.target_audience==="object"&&!Array.isArray(body.target_audience)?body.target_audience:{};
  audience.__alu_budget_display={amount:enteredBudget,currency:budgetCurrency,ngn_amount:budget,fx_rate:fxRate,fx_updated_at:fxUpdatedAt,fx_source:"ExchangeRate-API"};
  if(JSON.stringify(audience).length>3000) return json({error:"Audience settings are too large."},400,cors);
  const now=new Date().toISOString(), id=crypto.randomUUID();
  const starts=body?.starts_at?new Date(body.starts_at):null, ends=body?.ends_at?new Date(body.ends_at):null;
  if((starts&&!Number.isFinite(starts.getTime()))||(ends&&!Number.isFinite(ends.getTime()))||(starts&&ends&&ends<=starts)) return json({error:"Campaign dates are invalid."},400,cors);
  await env.DB.prepare("INSERT INTO ad_campaigns (id,user_id,campaign_type,title,description,creative_url,thumbnail_url,destination_url,call_to_action,target_countries_json,target_audience_json,total_budget_ngn,status,starts_at,ends_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'draft',?,?,?,?)").bind(id,userId,type,title,description,creativeUrl,thumbnailUrl,destinationUrl,cta,JSON.stringify(countries),JSON.stringify(audience),budget,starts?starts.toISOString():null,ends?ends.toISOString():null,now,now).run();
  return json({ok:true,campaign:{id,campaign_type:type,title,total_budget_ngn:budget,currency:"NGN",budget_amount:enteredBudget,budget_currency:budgetCurrency,fx_rate:fxRate,fx_updated_at:fxUpdatedAt,status:"draft"}},201,cors);
}
async function adCampaignCheckoutRoute(request,env,userId) {
  const cors=corsHeaders(request,env);
  if(request.method!=="POST") return json({error:"Method not allowed"},405,cors);
  if(!env.PAYSTACK_SECRET_KEY) return json({error:"Paystack is not configured."},503,cors);
  const body=await readJson(request), id=cleanText(body?.campaign_id,64,true);
  const campaign=await env.DB.prepare("SELECT id,user_id,total_budget_ngn,status FROM ad_campaigns WHERE id=? AND user_id=? LIMIT 1").bind(id,userId).first();
  if(!campaign) return json({error:"Advertising campaign not found."},404,cors);
  if(!["draft","pending_payment"].includes(campaign.status)) return json({error:"This campaign is not awaiting payment."},409,cors);
  const c=await env.DB.prepare("SELECT email_normalized,email_verified_at FROM app_credentials WHERE user_id=? LIMIT 1").bind(userId).first();
  if(!c?.email_normalized||!c.email_verified_at) return json({error:"Verify your email before checkout."},403,cors);
  const amount=Number(campaign.total_budget_ngn);
  if(!Number.isSafeInteger(amount)||amount<1000) return json({error:"Campaign budget is invalid."},409,cors);
  const reference="ALU-AD-"+crypto.randomUUID(), now=new Date().toISOString();
  await env.DB.prepare("INSERT INTO ad_campaign_payments (id,campaign_id,user_id,reference,amount_ngn,currency,status,provider,created_at) VALUES (?,?,?,?,?,'NGN','pending','paystack',?)").bind(crypto.randomUUID(),id,userId,reference,amount,now).run();
  await env.DB.prepare("UPDATE ad_campaigns SET status='pending_payment',updated_at=? WHERE id=? AND user_id=?").bind(now,id,userId).run();
  try {
    const checkout=await initializePaystack(env,{email:c.email_normalized,amountNgn:amount,reference,metadata:{purpose:"advertising_campaign",campaign_id:id,user_id:userId},returnUrl:String(env.APP_PUBLIC_URL||"https://artistlevelup.com.ng")+"/?alu_ad_payment=1"});
    return json({ok:true,authorization_url:checkout.authorization_url,reference,campaign_id:id,amount_ngn:amount,currency:"NGN"},200,cors);
  } catch(e) {
    await env.DB.batch([
      env.DB.prepare("UPDATE ad_campaign_payments SET status='failed' WHERE reference=? AND status='pending'").bind(reference),
      env.DB.prepare("UPDATE ad_campaigns SET status='draft',updated_at=? WHERE id=? AND status='pending_payment'").bind(new Date().toISOString(),id)
    ]);
    return json({error:String(e?.message||"Advertising checkout failed.")},503,cors);
  }
}
async function adCampaignVerifyRoute(request,env,userId) {
  const cors=corsHeaders(request,env);
  if(request.method!=="POST") return json({error:"Method not allowed"},405,cors);
  if(!env.PAYSTACK_SECRET_KEY) return json({error:"Paystack is not configured."},503,cors);
  const body=await readJson(request), reference=cleanText(body?.reference,120,true);
  const payment=await env.DB.prepare("SELECT id,campaign_id,user_id,reference,amount_ngn,currency,status FROM ad_campaign_payments WHERE reference=? AND user_id=? LIMIT 1").bind(reference,userId).first();
  if(!payment) return json({error:"Advertising payment reference not found."},404,cors);
  if(payment.status==="paid") {
    const campaign=await env.DB.prepare("SELECT id,status FROM ad_campaigns WHERE id=? AND user_id=?").bind(payment.campaign_id,userId).first();
    return json({ok:true,paid:true,campaign},200,cors);
  }
  const response=await fetch("https://api.paystack.co/transaction/verify/"+encodeURIComponent(reference),{headers:{Authorization:"Bearer "+env.PAYSTACK_SECRET_KEY}});
  const result=await response.json().catch(()=>({}));
  if(!response.ok||result.status!==true||result.data?.status!=="success"||String(result.data?.reference)!==reference||Number(result.data?.amount)!==Number(payment.amount_ngn)*100||String(result.data?.currency)!=="NGN"||payment.currency!=="NGN") return json({error:"Paystack has not confirmed this advertising payment yet."},409,cors);
  const paidAt=new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare("UPDATE ad_campaign_payments SET status='paid',provider_transaction_id=?,paid_at=COALESCE(paid_at,?) WHERE reference=? AND user_id=? AND status='pending'").bind(String(result.data?.id||""),paidAt,reference,userId),
    env.DB.prepare("UPDATE ad_campaigns SET status='pending_review',updated_at=? WHERE id=? AND user_id=? AND status IN ('draft','pending_payment')").bind(paidAt,payment.campaign_id,userId)
  ]);
  return json({ok:true,paid:true,status:"pending_review",message:"Payment confirmed. Your advert is waiting for review."},200,cors);
}
async function adminAdCampaignsRoute(request,env,session,url) {
  const cors=corsHeaders(request,env);
  if(session?.role!=="admin") return json({error:"Admin access required"},403,cors);
  if(request.method==="GET") {
    const rows=await env.DB.prepare("SELECT c.id,c.user_id,c.campaign_type,c.title,c.description,c.creative_url,c.thumbnail_url,c.destination_url,c.call_to_action,c.target_countries_json,c.total_budget_ngn,c.spent_ngn,c.status,c.created_at,p.reference,p.amount_ngn,p.status AS payment_status,p.paid_at FROM ad_campaigns c LEFT JOIN ad_campaign_payments p ON p.campaign_id=c.id AND p.status='paid' WHERE c.status='pending_review' ORDER BY c.created_at ASC LIMIT 100").all();
    return json({ok:true,campaigns:rows.results||[]},200,cors);
  }
  const match=/^\/api\/admin\/advertising\/campaigns\/([0-9a-f-]{36})\/review$/i.exec(url.pathname);
  if(request.method!=="POST"||!match) return json({error:"Method not allowed"},405,cors);
  const body=await readJson(request), decision=body?.decision;
  if(!["approve","reject"].includes(decision)) return json({error:"Choose approve or reject."},400,cors);
  const note=cleanText(body?.review_note||"",500,false)||"";
  const campaign=await env.DB.prepare("SELECT id,status FROM ad_campaigns WHERE id=? LIMIT 1").bind(match[1]).first();
  if(!campaign) return json({error:"Campaign not found."},404,cors);
  if(campaign.status!=="pending_review") return json({error:"Only paid campaigns awaiting review can be reviewed."},409,cors);
  const paid=await env.DB.prepare("SELECT id FROM ad_campaign_payments WHERE campaign_id=? AND status='paid' LIMIT 1").bind(match[1]).first();
  if(!paid) return json({error:"A verified payment is required before approval."},409,cors);
  const status=decision==="approve"?"approved":"rejected", now=new Date().toISOString();
  await env.DB.prepare("UPDATE ad_campaigns SET status=?,review_note=?,updated_at=? WHERE id=? AND status='pending_review'").bind(status,note,now,match[1]).run();
  return json({ok:true,campaign_id:match[1],status,review_note:note},200,cors);
}

async function paystackWebhookRoute(request, env) {
  if (request.method !== "POST")
    return json({ error: "Method not allowed" }, 405);
  if (!env.PAYSTACK_SECRET_KEY)
    return json({ error: "Payment provider is not configured" }, 503);
  const raw = await request.text();
  const signature = request.headers.get("x-paystack-signature") || "";
  if (!await verifyPaystackSignature(raw, signature, env.PAYSTACK_SECRET_KEY)) {
    return json({ error: "Invalid Paystack signature" }, 401);
  }
  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    return json({ error: "Invalid webhook payload" }, 400);
  }
  const transferEvents=new Set(["transfer.success","transfer.failed","transfer.reversed"]);
  if(transferEvents.has(String(event?.event||""))){
    const transferReference=String(event?.data?.reference||"").trim();
    if(!transferReference)return json({error:"Missing transfer reference."},400);
    if(/^(?:alu-reserve-|ALU-RESERVE-)/.test(transferReference)){
      const reservePayout=await env.DB.prepare("SELECT id,reserve_coins,amount_ngn,reference,status,paystack_transfer_code FROM live_reserve_payouts WHERE reference=? LIMIT 1").bind(transferReference).first();
      if(reservePayout){
        if(Number(event?.data?.amount)!==Number(reservePayout.amount_ngn)*100||String(event?.data?.currency||"")!=="NGN")return json({error:"Paystack Reserve payout webhook amount or currency does not match the request."},409);
        const eventKey=String(event.event)+":"+transferReference+":"+String(event?.data?.transfer_code||event?.data?.id||"");
        const seen=await env.DB.prepare("SELECT id FROM live_reserve_payout_events WHERE event_key=? LIMIT 1").bind(eventKey).first();
        if(seen)return json({received:true,duplicate:true},200);
        await applyLiveReserveTransferEvent(env,reservePayout,String(event.event),event.data||{},eventKey);
        return json({received:true,live_reserve_payout_updated:true,event:event.event},200);
      }
    }
    if (transferEvents.has(String(event?.event||"")) && /^alu-live-payout-/.test(String(event?.data?.reference||""))) {
        const transferReference = String(event?.data?.reference||"").trim();
        if (!transferReference) return json({error:"Missing transfer reference."},400);
        const payout = await env.DB.prepare(
          "SELECT id,beneficiary_type,amount_ngn,status FROM live_payout_requests WHERE reference=? LIMIT 1"
        ).bind(transferReference).first();
        if (!payout) return json({received:true,ignored:true},200);
        if (Number(event?.data?.amount) !== Number(payout.amount_ngn)*100 ||
            String(event?.data?.currency||"") !== "NGN") {
          return json({error:"Paystack transfer webhook amount or currency does not match the payout request."},409);
        }
        const eventKey = String(event.event)+":"+transferReference+":"+String(event?.data?.transfer_code||event?.data?.id||"");
        const seen = await env.DB.prepare("SELECT id FROM live_payout_transfer_events WHERE event_key=? LIMIT 1").bind(eventKey).first();
        if (seen) return json({received:true,duplicate:true},200);
        const ledgerTable = payout.beneficiary_type==="artist" ? "live_artist_cash_ledger" : "live_listener_cash_ledger";
        const now = new Date().toISOString();
        const rawEvent = JSON.stringify({
          event:event.event,reference:transferReference,
          transfer_code:event?.data?.transfer_code||null,status:event?.data?.status||null
        });
        const statements = [
          env.DB.prepare(
            "INSERT OR IGNORE INTO live_payout_transfer_events (id,payout_request_id,event_key,event_type,payload_json,received_at) VALUES (?,?,?,?,?,?)"
          ).bind(crypto.randomUUID(),payout.id,eventKey,String(event.event),rawEvent,now)
        ];
        if (event.event==="transfer.success") {
          statements.push(
            env.DB.prepare("UPDATE live_payout_requests SET status='success',paystack_transfer_code=COALESCE(?,paystack_transfer_code),completed_at=COALESCE(completed_at,?),updated_at=? WHERE id=? AND status IN ('queued','processing')").bind(event?.data?.transfer_code||null,now,now,payout.id),
            env.DB.prepare("UPDATE live_payout_ledger_claims SET status='settled',updated_at=? WHERE payout_request_id=? AND status='reserved'").bind(now,payout.id),
            env.DB.prepare("UPDATE "+ledgerTable+" SET status='withdrawn' WHERE id IN (SELECT ledger_row_id FROM live_payout_ledger_claims WHERE payout_request_id=?) AND status='pending'").bind(payout.id)
          );
        } else {
          const failedStatus = event.event==="transfer.reversed" ? "reversed" : "failed";
          const failure = cleanText(event?.data?.reason||event?.data?.gateway_response||event.event,240,true);
          const allowedPriorStatuses = failedStatus==="reversed" ? "('queued','processing','success')" : "('queued','processing')";
          statements.push(
            env.DB.prepare("UPDATE live_payout_requests SET status=?,failure_reason=?,paystack_transfer_code=COALESCE(?,paystack_transfer_code),completed_at=?,updated_at=? WHERE id=? AND status IN "+allowedPriorStatuses).bind(failedStatus,failure,event?.data?.transfer_code||null,now,now,payout.id),
            env.DB.prepare("UPDATE live_payout_ledger_claims SET status='released',updated_at=? WHERE payout_request_id=? AND status IN ('reserved','settled') AND EXISTS (SELECT 1 FROM live_payout_requests WHERE id=? AND status=?)").bind(now,payout.id,payout.id,failedStatus),
            env.DB.prepare("UPDATE "+ledgerTable+" SET status='available' WHERE id IN (SELECT ledger_row_id FROM live_payout_ledger_claims WHERE payout_request_id=? AND status='released') AND status IN ('pending','withdrawn') AND EXISTS (SELECT 1 FROM live_payout_requests WHERE id=? AND status=?)").bind(payout.id,payout.id,failedStatus)
          );
        }
        await env.DB.batch(statements);
        return json({received:true,live_payout_updated:true,status:event.event.split(".")[1]},200);
      }
    return json({received:true,ignored:true},200);
  }
  if (event?.event !== "charge.success")
    return json({ received: true }, 200);
  const reference = String(event?.data?.reference || "").trim();
  if (!reference)
    return json({ error: "Missing payment reference" }, 400);
  const coinOrder=await env.DB.prepare("SELECT id,user_id,amount_ngn,currency,coin_amount,status FROM live_coin_purchase_orders WHERE reference=? LIMIT 1").bind(reference).first();
  if(coinOrder) {
    let verifiedPayment;
    try {
      const verifyResponse=await fetch("https://api.paystack.co/transaction/verify/"+encodeURIComponent(reference),{headers:{Authorization:"Bearer "+env.PAYSTACK_SECRET_KEY,"Accept":"application/json"}});
      const verifyResult=await verifyResponse.json().catch(()=>({}));
      verifiedPayment=verifyResult?.data;
      if(!verifyResponse.ok||verifyResult?.status!==true||verifiedPayment?.status!=="success"||String(verifiedPayment?.reference||"")!==reference) return json({error:"Paystack could not independently verify this LIVE coin payment."},503);
    } catch {
      return json({error:"Paystack verification is temporarily unavailable; the webhook can be retried."},503);
    }
    const expectedAmount=Math.round(Number(coinOrder.amount_ngn)*100);
    const providerTransactionId=Number(verifiedPayment?.id);
    let verifiedMetadata=verifiedPayment?.metadata;
    if(typeof verifiedMetadata==="string") {
      try { verifiedMetadata=JSON.parse(verifiedMetadata); } catch { verifiedMetadata=null; }
    }
    const eventTransactionId=Number(event?.data?.id);
    if(!Number.isSafeInteger(providerTransactionId)||providerTransactionId<=0||eventTransactionId!==providerTransactionId||Number(verifiedPayment?.amount)!==expectedAmount||String(verifiedPayment?.currency||"")!=="NGN"||String(event?.data?.status||"")!=="success"||Number(event?.data?.amount||0)!==expectedAmount||String(event?.data?.currency||"")!=="NGN"||coinOrder.currency!=="NGN"||Number(coinOrder.coin_amount)*15!==Number(coinOrder.amount_ngn)||!verifiedMetadata||verifiedMetadata.purpose!=="live_coin_purchase"||String(verifiedMetadata.user_id||"")!==String(coinOrder.user_id)||Number(verifiedMetadata.coin_amount)!==Number(coinOrder.coin_amount)) return json({error:"LIVE coin payment amount, currency, transaction ID or metadata does not match the purchase order."},400);
    if(coinOrder.status==="paid") return json({received:true,duplicate:true,live_coins_credited:true},200);
    if(coinOrder.status!=="pending") return json({error:"This LIVE coin purchase is not pending."},409);
    const now=new Date().toISOString(), transactionId=crypto.randomUUID(), accountKey="user:"+coinOrder.user_id;
    await env.DB.batch([
      env.DB.prepare("INSERT OR IGNORE INTO live_gift_wallets (account_key,account_type,owner_user_id,balance_coins,created_at,updated_at) VALUES (?,'user',?,0,?,?)").bind(accountKey,coinOrder.user_id,now,now),
      env.DB.prepare("INSERT INTO live_gift_transactions (id,reference,transaction_type,sender_user_id,coin_amount,created_at) SELECT ?,?,'coin_purchase',?,?,? WHERE EXISTS (SELECT 1 FROM live_coin_purchase_orders WHERE reference=? AND status='pending')").bind(transactionId,"livecoin:"+reference,coinOrder.user_id,coinOrder.coin_amount,now,reference),
      env.DB.prepare("UPDATE live_gift_wallets SET balance_coins=balance_coins+?,updated_at=? WHERE account_key=? AND EXISTS (SELECT 1 FROM live_gift_transactions WHERE id=?)").bind(coinOrder.coin_amount,now,accountKey,transactionId),
      env.DB.prepare("INSERT INTO live_gift_ledger (id,transaction_id,account_key,amount_coins,created_at) SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM live_gift_transactions WHERE id=?)").bind(crypto.randomUUID(),transactionId,accountKey,coinOrder.coin_amount,now,transactionId),
      env.DB.prepare("UPDATE live_coin_purchase_orders SET status='paid',provider_transaction_id=?,paid_at=? WHERE reference=? AND status='pending' AND EXISTS (SELECT 1 FROM live_gift_transactions WHERE id=?)").bind(String(providerTransactionId),now,reference,transactionId)
    ]);
    const credited=await env.DB.prepare("SELECT status FROM live_coin_purchase_orders WHERE reference=? LIMIT 1").bind(reference).first();
    if(credited?.status!=="paid") return json({error:"LIVE coin credit could not be confirmed; Paystack will retry this webhook."},503);
    await sendPushToUser(env,coinOrder.user_id,{title:"LIVE coins added",body:Number(coinOrder.coin_amount)+" LIVE coins have been added to your wallet.",url:"/#live"});
    return json({received:true,live_coins_credited:true,coin_amount:Number(coinOrder.coin_amount)},200);
  }
  const advertisingPayment = await env.DB.prepare("SELECT id,campaign_id,user_id,amount_ngn,currency,status FROM ad_campaign_payments WHERE reference=? LIMIT 1").bind(reference).first();
  if (advertisingPayment) {
    if (Number(event?.data?.amount || 0) !== Number(advertisingPayment.amount_ngn) * 100 || String(event?.data?.currency || "") !== "NGN" || advertisingPayment.currency !== "NGN") return json({ error: "Advertising payment amount or currency does not match" }, 400);
    if (advertisingPayment.status !== "paid") {
      const paidAtAd = new Date().toISOString();
      await env.DB.batch([
        env.DB.prepare("UPDATE ad_campaign_payments SET status='paid',provider_transaction_id=?,paid_at=COALESCE(paid_at,?) WHERE reference=? AND status='pending'").bind(String(event?.data?.id || ""),paidAtAd,reference),
        env.DB.prepare("UPDATE ad_campaigns SET status='pending_review',updated_at=? WHERE id=? AND status IN ('draft','pending_payment')").bind(paidAtAd,advertisingPayment.campaign_id)
      ]);
      await sendPushToUser(env,advertisingPayment.user_id,{title:"Advertising payment confirmed",body:"Your campaign payment is confirmed and is awaiting review.",url:"/#advertising"});
    }
    return json({ received:true, advertising_campaign_paid:true, review_status:"pending_review" },200);
  }
  const distributionPayment = await env.DB.prepare(
    "SELECT request_id, user_id, amount_ngn, currency, status FROM music_distribution_payments WHERE reference = ? LIMIT 1"
  ).bind(reference).first();
  if (distributionPayment) {
    const expected = Math.round(Number(distributionPayment.amount_ngn || 0) * 100);
    if (Number(event?.data?.amount || 0) !== expected || String(event?.data?.currency || "") !== String(distributionPayment.currency || "NGN")) {
      return json({ error: "Distribution payment amount or currency does not match" }, 400);
    }
    if (distributionPayment.status !== "paid") {
      const paidAt2 = (/* @__PURE__ */ new Date()).toISOString();
      await env.DB.batch([
        env.DB.prepare("UPDATE music_distribution_payments SET status = 'paid', paid_at = COALESCE(paid_at, ?) WHERE reference = ?").bind(paidAt2, reference),
        env.DB.prepare("UPDATE music_distribution_requests SET status = 'paid', paid_at = COALESCE(paid_at, ?), updated_at = ? WHERE id = ? AND user_id = ? AND status = 'quoted'").bind(paidAt2, paidAt2, distributionPayment.request_id, distributionPayment.user_id)
      ]);
      await sendPushToUser(env,distributionPayment.user_id,{title:"Music distribution payment confirmed",body:"Your music distribution payment is confirmed.",url:"/#distribution"});
    }
    return json({ received: true, distribution_paid: true }, 200);
  }
  const campaignOrder = await env.DB.prepare("SELECT id,total_amount_ngn,currency,status FROM promotion_orders WHERE payment_reference=? LIMIT 1").bind(reference).first();
  if (campaignOrder) {
    if (Number(event?.data?.amount || 0) !== Math.round(Number(campaignOrder.total_amount_ngn) * 100) || String(event?.data?.currency || "") !== String(campaignOrder.currency || "NGN"))
      return json({ error: "Campaign payment amount or currency does not match" }, 400);
    if (campaignOrder.status !== "paid") {
      const paidAtCampaign = new Date().toISOString();
      await env.DB.batch([
        env.DB.prepare("UPDATE promotion_orders SET status='paid',paid_at=COALESCE(paid_at,?) WHERE id=? AND status='pending'").bind(paidAtCampaign,campaignOrder.id),
        env.DB.prepare("UPDATE promotion_deliveries SET status='queued',updated_at=? WHERE order_id=? AND status='awaiting_payment'").bind(paidAtCampaign,campaignOrder.id)
      ]);
      const campaignOwner=await env.DB.prepare("SELECT user_id FROM promotion_orders WHERE id=? LIMIT 1").bind(campaignOrder.id).first();
      if(campaignOwner?.user_id)await sendPushToUser(env,campaignOwner.user_id,{title:"Promotion payment confirmed",body:"Your promotion payment is confirmed and delivery has been queued.",url:"/#promotions"});
    }
    return json({ received:true,campaign_paid:true,delivery_status:"queued" },200);
  }
  const payment = await env.DB.prepare(
    "SELECT id, user_id, purpose, status, amount_ngn, currency, metadata_json FROM payment_transactions WHERE reference = ? LIMIT 1"
  ).bind(reference).first();
  if (!payment)
    return json({ received: true, ignored: true }, 200);
  const expectedAmount = Number(payment.amount_ngn || 0) * 100;
  const eventAmount = Number(event?.data?.amount || 0);
  const eventCurrency = String(event?.data?.currency || "");
  if (eventAmount !== expectedAmount || eventCurrency !== String(payment.currency || "NGN")) {
    return json({ error: "Payment amount or currency does not match the transaction" }, 400);
  }
  if (payment.purpose === "course") {
    if (Number(payment.amount_ngn) !== 15e3 || String(payment.currency) !== "NGN") {
      return json({ error: "Course payment configuration mismatch" }, 409);
    }
    const paidAt2 = (/* @__PURE__ */ new Date()).toISOString();
    await env.DB.prepare("UPDATE payment_transactions SET status = 'paid', paid_at = COALESCE(paid_at, ?) WHERE reference = ?").bind(paidAt2, reference).run();
    await env.DB.prepare(
      "INSERT OR IGNORE INTO course_enrollments (id, user_id, course_key, payment_reference, amount_ngn, currency, status, enrolled_at) VALUES (?, ?, 'music-growth-2026', ?, 15000, 'NGN', 'active', ?)"
    ).bind(crypto.randomUUID(), payment.user_id, reference, paidAt2).run();
    await sendPushToUser(env,payment.user_id,{title:"Course payment confirmed",body:"Your course enrollment is active.",url:"/#course"});
    return json({ received: true, enrolled: true }, 200);
  }
  if (payment.purpose === "artist_pro") {
    if (payment.status === "paid") return json({ received: true, duplicate: true, artist_pro: true }, 200);
    const paidAtPro = (/* @__PURE__ */ new Date()).toISOString();
    const subscription = await activateArtistProSubscription(env, payment, reference, paidAtPro);
    await sendPushToUser(env,payment.user_id,{title:"Artist Pro activated",body:"Your Artist Pro subscription is now active.",url:"/#pro"});
    return json({ received: true, artist_pro_activated: true, plan: subscription.plan }, 200);
  }
  if (payment.status === "paid")
    return json({ received: true, duplicate: true }, 200);
  const paidAt = (/* @__PURE__ */ new Date()).toISOString();
  await env.DB.prepare("UPDATE payment_transactions SET status = 'paid', paid_at = ? WHERE reference = ?").bind(paidAt, reference).run();
  if (payment.purpose === "marketplace_beat") {
    const metadata = JSON.parse(payment.metadata_json || "{}");
    await env.DB.batch([
      env.DB.prepare("UPDATE marketplace_orders SET status = 'paid', paid_at = ? WHERE id = ? AND paystack_reference = ?").bind(paidAt, metadata.order_id, reference),
      env.DB.prepare("UPDATE marketplace_beats SET status = 'sold_out' WHERE id = (SELECT beat_id FROM marketplace_orders WHERE id = ? AND paystack_reference = ? AND status = 'paid')").bind(metadata.order_id, reference)
    ]);
    await sendPushToUser(env,payment.user_id,{title:"Beat purchase confirmed",body:"Your beat purchase is confirmed. Your download is ready in My Purchases.",url:"/#marketplace"});
  } else {
    await sendPushToUser(env,payment.user_id,{title:"Payment confirmed",body:"Your Artist Level Up payment has been confirmed.",url:"/#notifications"});
  }
  return json({ received: true }, 200);
}
__name(paystackWebhookRoute, "paystackWebhookRoute");
async function courseCheckoutRoute(request, env, userId) {
  const cors = corsHeaders(request, env);
  if (request.method !== "POST")
    return null;
  const credentials = await env.DB.prepare(
    "SELECT email_normalized, email_verified_at FROM app_credentials WHERE user_id = ? LIMIT 1"
  ).bind(userId).first();
  if (!credentials?.email_normalized || !credentials.email_verified_at) {
    return json({ error: "Verify your member email before checkout" }, 403, cors);
  }
  const existing = await env.DB.prepare(
    "SELECT id FROM course_enrollments WHERE user_id = ? AND course_key = 'music-growth-2026' AND status = 'active' LIMIT 1"
  ).bind(userId).first();
  if (existing)
    return json({ ok: true, enrolled: true }, 200, cors);
  const lessonReadiness = await env.DB.prepare(
    "SELECT COUNT(*) AS published FROM course_lessons WHERE course_key = 'music-growth-2026' AND status = 'published' AND r2_object_key IS NOT NULL"
  ).first();
  if (Number(lessonReadiness?.published || 0) < 15) {
    return json({ error: "Course checkout will open after all 15 lessons are uploaded to secure course storage.", code: "COURSE_CONTENT_NOT_READY", published_lessons: Number(lessonReadiness?.published || 0) }, 409, cors);
  }
  if (!env.PAYSTACK_SECRET_KEY)
    return json({ error: "Paystack is not configured. Course checkout is disabled." }, 503, cors);
  const body = await readJson(request);
  const reference = "ALU-COURSE-" + crypto.randomUUID();
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const metadata = { purpose: "artist_level_up_course", course_key: "music-growth-2026", user_id: userId };
  await env.DB.prepare(
    "INSERT INTO payment_transactions (id, reference, user_id, purpose, amount_ngn, currency, status, metadata_json, created_at) VALUES (?, ?, ?, 'course', 15000, 'NGN', 'pending', ?, ?)"
  ).bind(crypto.randomUUID(), reference, userId, JSON.stringify(metadata), now).run();
  try {
    const checkout = await initializePaystack(env, {
      email: credentials.email_normalized,
      amountNgn: 15e3,
      reference,
      metadata: { ...metadata, producer_user_id: beat.producer_user_id },
      returnUrl: body?.return_url,
      subaccount: producerPayout.subaccount_code,
      bearer: "account"
    });
    return json({ ok: true, authorization_url: checkout.authorization_url, reference }, 200, cors);
  } catch (error) {
    await env.DB.prepare("UPDATE payment_transactions SET status = 'failed' WHERE reference = ?").bind(reference).run();
    return json({ error: String(error?.message || "Paystack checkout failed") }, 503, cors);
  }
}
__name(courseCheckoutRoute, "courseCheckoutRoute");
async function courseAccessRoute(request, env, userId) {
  const cors = corsHeaders(request, env);
  if (request.method !== "GET")
    return null;
  const requestedReference = new URL(request.url).searchParams.get("reference");
  if (requestedReference && env.PAYSTACK_SECRET_KEY) {
    const pending = await env.DB.prepare(
      "SELECT reference, amount_ngn, currency, status FROM payment_transactions WHERE reference = ? AND user_id = ? AND purpose = 'course' LIMIT 1"
    ).bind(requestedReference, userId).first();
    if (pending && pending.status !== "paid") {
      const verifyResponse = await fetch("https://api.paystack.co/transaction/verify/" + encodeURIComponent(requestedReference), {
        headers: { Authorization: "Bearer " + env.PAYSTACK_SECRET_KEY }
      });
      const verified = await verifyResponse.json().catch(() => ({}));
      if (verifyResponse.ok && verified.status === true && verified.data?.status === "success" && Number(verified.data.amount) === 15e5 && verified.data.currency === "NGN" && Number(pending.amount_ngn) === 15e3 && pending.currency === "NGN") {
        const paidAt = (/* @__PURE__ */ new Date()).toISOString();
        await env.DB.prepare("UPDATE payment_transactions SET status = 'paid', paid_at = COALESCE(paid_at, ?) WHERE reference = ?").bind(paidAt, requestedReference).run();
        await env.DB.prepare(
          "INSERT OR IGNORE INTO course_enrollments (id, user_id, course_key, payment_reference, amount_ngn, currency, status, enrolled_at) VALUES (?, ?, 'music-growth-2026', ?, 15000, 'NGN', 'active', ?)"
        ).bind(crypto.randomUUID(), userId, requestedReference, paidAt).run();
      }
    }
  }
  const enrollment = await env.DB.prepare(
    "SELECT course_key, enrolled_at FROM course_enrollments WHERE user_id = ? AND course_key = 'music-growth-2026' AND status = 'active' LIMIT 1"
  ).bind(userId).first();
  const latest = await env.DB.prepare(
    "SELECT reference, status, amount_ngn, currency FROM payment_transactions WHERE user_id = ? AND purpose = 'course' ORDER BY created_at DESC LIMIT 1"
  ).bind(userId).first();
  const lessonReadiness = await env.DB.prepare(
    "SELECT COUNT(*) AS published FROM course_lessons WHERE course_key = 'music-growth-2026' AND status = 'published' AND r2_object_key IS NOT NULL"
  ).first();
  const publishedLessons = Number(lessonReadiness?.published || 0);
  return json({ ok: true, enrolled: !!enrollment, enrollment: enrollment || null, payment: latest || null, published_lessons: publishedLessons, ready: publishedLessons >= 15 }, 200, cors);
}
__name(courseAccessRoute, "courseAccessRoute");

async function paystackPayoutApi(env, path, method = "GET", body) {
  if (!env.PAYSTACK_SECRET_KEY) throw new Error("Paystack is not configured.");
  const response = await fetch("https://api.paystack.co" + path, {
    method, headers: { Authorization: "Bearer " + env.PAYSTACK_SECRET_KEY, "Content-Type": "application/json" },
    body: body == null ? undefined : JSON.stringify(body)
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || payload.status !== true) throw new Error(payload.message || "Paystack request failed.");
  return payload.data;
}
async function marketplacePayoutBanksRoute(request, env) {
  const cors = corsHeaders(request, env);
  if (request.method !== "GET") return json({ error: "Method not allowed" }, 405, cors);
  try {
    const data = await paystackPayoutApi(env, "/bank?country=nigeria&perPage=200");
    const banks = (Array.isArray(data) ? data : []).filter(b => b && b.active !== false && (!b.type || b.type === "nuban")).map(b => ({ name: String(b.name || ""), code: String(b.code || "") })).filter(b => b.name && b.code);
    return json({ ok: true, banks }, 200, cors);
  } catch (e) { return json({ error: String(e?.message || "Could not load Paystack banks.") }, 503, cors); }
}
async function marketplacePayoutResolveRoute(request, env) {
  const cors = corsHeaders(request, env);
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405, cors);
  let body; try { body = await readJson(request); } catch { return json({ error: "Invalid JSON body" }, 400, cors); }
  const accountNumber = String(body?.account_number || "").replace(/\D/g, "");
  const bankCode = cleanText(body?.bank_code, 12, true);
  if (!/^\d{10}$/.test(accountNumber) || !/^\d{2,8}$/.test(bankCode)) return json({ error: "Enter a valid 10-digit Nigerian account number and choose a bank." }, 400, cors);
  try {
    const data = await paystackPayoutApi(env, "/bank/resolve?account_number=" + encodeURIComponent(accountNumber) + "&bank_code=" + encodeURIComponent(bankCode));
    if (!data?.account_name) return json({ error: "Paystack could not verify this bank account." }, 422, cors);
    return json({ ok: true, account_name: String(data.account_name), bank_code: bankCode }, 200, cors);
  } catch (e) { return json({ error: String(e?.message || "Account verification failed.") }, 422, cors); }
}
async function marketplacePayoutStatusRoute(request, env, userId) {
  const cors = corsHeaders(request, env);
  if (request.method !== "GET") return json({ error: "Method not allowed" }, 405, cors);
  const payout = await env.DB.prepare("SELECT bank_name, account_name, account_last4, percentage_charge, status, created_at FROM marketplace_producer_payouts WHERE user_id = ? LIMIT 1").bind(userId).first();
  return json({ ok: true, connected: !!(payout && payout.status === "active"), payout: payout || null, platform_percent: 15, producer_percent: 85 }, 200, cors);
}
async function marketplacePayoutConnectRoute(request, env, userId) {
  const cors = corsHeaders(request, env);
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405, cors);
  let body; try { body = await readJson(request); } catch { return json({ error: "Invalid JSON body" }, 400, cors); }
  const accountNumber = String(body?.account_number || "").replace(/\D/g, "");
  const bankCode = cleanText(body?.bank_code, 12, true);
  const expectedName = cleanText(body?.confirmed_account_name, 120, true);
  if (!/^\d{10}$/.test(accountNumber) || !/^\d{2,8}$/.test(bankCode) || !expectedName) return json({ error: "Verify the bank account and confirm the exact account name first." }, 400, cors);
  const existing = await env.DB.prepare("SELECT subaccount_code, bank_name, account_name, account_last4, status FROM marketplace_producer_payouts WHERE user_id = ? LIMIT 1").bind(userId).first();
  if (existing?.subaccount_code && existing.status === "active") return json({ ok: true, connected: true, payout: { bank_name: existing.bank_name, account_name: existing.account_name, account_last4: existing.account_last4 } }, 200, cors);
  const credentials = await env.DB.prepare("SELECT email_normalized FROM app_credentials WHERE user_id = ? LIMIT 1").bind(userId).first();
  if (!credentials?.email_normalized) return json({ error: "A verified member email is required." }, 403, cors);
  try {
    const resolved = await paystackPayoutApi(env, "/bank/resolve?account_number=" + encodeURIComponent(accountNumber) + "&bank_code=" + encodeURIComponent(bankCode));
    const normalize = v => String(v || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!resolved?.account_name || normalize(resolved.account_name) !== normalize(expectedName)) return json({ error: "The confirmed account name does not match Paystack's verified bank account name." }, 422, cors);
    const bankList = await paystackPayoutApi(env, "/bank?country=nigeria&perPage=200");
    const bank = (Array.isArray(bankList) ? bankList : []).find(b => String(b.code) === bankCode && b.active !== false);
    if (!bank) return json({ error: "Choose an active bank from Paystack's Nigerian bank list." }, 400, cors);
    const sub = await paystackPayoutApi(env, "/subaccount", "POST", {
      business_name: String(resolved.account_name).slice(0, 100), settlement_bank: bankCode, account_number: accountNumber,
      percentage_charge: 15, primary_contact_email: credentials.email_normalized,
      metadata: JSON.stringify({ user_id: userId, purpose: "artist_level_up_marketplace_producer" })
    });
    if (!sub?.subaccount_code) throw new Error("Paystack did not return a producer subaccount code.");
    const now = new Date().toISOString();
    await env.DB.prepare("INSERT INTO marketplace_producer_payouts (user_id,subaccount_code,bank_code,bank_name,account_name,account_last4,percentage_charge,status,created_at,updated_at) VALUES (?,?,?,?,?,?,15,'active',?,?) ON CONFLICT(user_id) DO UPDATE SET subaccount_code=excluded.subaccount_code,bank_code=excluded.bank_code,bank_name=excluded.bank_name,account_name=excluded.account_name,account_last4=excluded.account_last4,percentage_charge=15,status='active',updated_at=excluded.updated_at").bind(userId, sub.subaccount_code, bankCode, String(bank.name), String(resolved.account_name), accountNumber.slice(-4), now, now).run();
    return json({ ok: true, connected: true, payout: { bank_name: String(bank.name), account_name: String(resolved.account_name), account_last4: accountNumber.slice(-4), percentage_charge: 15 }, producer_percent: 85 }, 201, cors);
  } catch (e) { return json({ error: String(e?.message || "Could not connect the Paystack payout account.") }, 503, cors); }
}

async function marketplaceCheckoutRoute(request, env, userId) {
  const cors = corsHeaders(request, env);
  if (request.method !== "POST")
    return null;
  let body;
  try {
    body = await readJson(request);
  } catch {
    return json({ error: "Invalid JSON body" }, 400, cors);
  }
  const beatId = cleanText(body?.beat_id, 80, true);
  const license = String(body?.license || "Premium");
  if (!beatId || !(/* @__PURE__ */ new Set(["Basic", "Premium", "Exclusive"])).has(license)) {
    return json({ error: "Choose a valid beat and licence" }, 400, cors);
  }
  const beat = await env.DB.prepare(
    "SELECT id, title, producer_name, producer_user_id, price_ngn, status, moderation_status, EXISTS(SELECT 1 FROM marketplace_orders o WHERE o.beat_id = marketplace_beats.id AND o.status = 'paid') AS already_sold FROM marketplace_beats WHERE id = ? LIMIT 1"
  ).bind(beatId).first();
  if (beat?.status === "sold_out" || Number(beat?.already_sold || 0) === 1) return json({ error: "This beat has already been sold out." }, 409, cors);
  if (!beat || beat.status !== "published" || beat.moderation_status !== "approved") {
    return json({ error: "This beat is not available for purchase" }, 404, cors);
  }
  if (!beat.producer_user_id) return json({ error: "This beat is not linked to a producer account." }, 409, cors);
  const producerPayout = await env.DB.prepare("SELECT subaccount_code FROM marketplace_producer_payouts WHERE user_id = ? AND status = 'active' LIMIT 1").bind(beat.producer_user_id).first();
  if (!producerPayout?.subaccount_code) return json({ error: "Producer must connect a verified Paystack payout account before this beat can be purchased." }, 409, cors);
  const credentials = await env.DB.prepare(
    "SELECT email_normalized, email_verified_at FROM app_credentials WHERE user_id = ? LIMIT 1"
  ).bind(userId).first();
  if (!credentials?.email_normalized || !credentials.email_verified_at) {
    return json({ error: "Verify your member email before checkout" }, 403, cors);
  }
  const base = Number(beat.price_ngn || 0);
  const amount = Math.round(base); // One producer-set price for every buyer; no licence multipliers.
  if (!Number.isFinite(amount) || amount <= 0)
    return json({ error: "Beat price is not configured" }, 409, cors);
  if (!env.PAYSTACK_SECRET_KEY)
    return json({ error: "Paystack is not connected yet. Checkout is safely disabled." }, 503, cors);
  const id = crypto.randomUUID();
  const reference = "ALU-" + crypto.randomUUID();
  const fee = Math.round(amount * 0.15 * 100) / 100;
  const payout = Math.round((amount - fee) * 100) / 100;
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const metadata = { order_id: id, beat_id: beat.id, license, purpose: "marketplace_beat" };
  await env.DB.prepare(
    "INSERT INTO marketplace_orders (id, buyer_user_id, beat_id, beat_title, producer_name, license, amount_ngn, currency, status, platform_fee_percent, platform_fee_ngn, producer_payout_ngn, paystack_reference, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'NGN', 'pending', 15, ?, ?, ?, ?)"
  ).bind(id, userId, beat.id, beat.title, beat.producer_name, license, amount, fee, payout, reference, now).run();
  await env.DB.prepare(
    "INSERT INTO payment_transactions (id, reference, user_id, purpose, amount_ngn, currency, status, metadata_json, created_at) VALUES (?, ?, ?, 'marketplace_beat', ?, 'NGN', 'pending', ?, ?)"
  ).bind(crypto.randomUUID(), reference, userId, amount, JSON.stringify(metadata), now).run();
  try {
    const checkout = await initializePaystack(env, {
      email: credentials.email_normalized,
      amountNgn: amount,
      reference,
      metadata,
      returnUrl: body?.return_url,
      subaccount: producerPayout.subaccount_code
    });
    return json({ ok: true, authorization_url: checkout.authorization_url, reference, order_id: id }, 200, cors);
  } catch (error) {
    await env.DB.prepare("UPDATE marketplace_orders SET status = 'failed' WHERE id = ?").bind(id).run();
    await env.DB.prepare("UPDATE payment_transactions SET status = 'failed' WHERE reference = ?").bind(reference).run();
    return json({ error: String(error?.message || "Paystack checkout failed") }, 503, cors);
  }
}
__name(marketplaceCheckoutRoute, "marketplaceCheckoutRoute");
async function marketplaceVerifyRoute(request, env, userId) {
  const cors = corsHeaders(request, env);
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405, cors);
  let body;
  try { body = await readJson(request); } catch { return json({ error: "Invalid JSON body" }, 400, cors); }
  const reference = cleanText(body?.reference, 120, true);
  if (!reference || !/^ALU-[A-Za-z0-9-]{8,100}$/.test(reference)) return json({ error: "A valid Paystack reference is required." }, 400, cors);
  const order = await env.DB.prepare("SELECT id, amount_ngn, currency, status FROM marketplace_orders WHERE paystack_reference = ? AND buyer_user_id = ? LIMIT 1").bind(reference, userId).first();
  if (!order) return json({ error: "Marketplace order not found for this account." }, 404, cors);
  if (order.status === "paid") return json({ ok: true, paid: true, order_id: order.id, reference }, 200, cors);
  const payment = await env.DB.prepare("SELECT amount_ngn, currency, status FROM payment_transactions WHERE reference = ? AND user_id = ? AND purpose = 'marketplace_beat' LIMIT 1").bind(reference, userId).first();
  if (!payment) return json({ error: "Marketplace payment record not found." }, 404, cors);
  if (!env.PAYSTACK_SECRET_KEY) return json({ error: "Paystack is not configured. Payment verification is unavailable." }, 503, cors);
  const expectedKobo = Math.round(Number(order.amount_ngn) * 100);
  if (!Number.isFinite(expectedKobo) || expectedKobo < 1 || Number(payment.amount_ngn) !== Number(order.amount_ngn) || String(payment.currency) !== String(order.currency) || String(order.currency) !== "NGN") return json({ error: "Marketplace order amount or currency does not match its payment record." }, 409, cors);
  const response = await fetch("https://api.paystack.co/transaction/verify/" + encodeURIComponent(reference), { headers: { Authorization: "Bearer " + env.PAYSTACK_SECRET_KEY } });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.status !== true || result.data?.status !== "success" || String(result.data?.reference || "") !== reference || Number(result.data?.amount) !== expectedKobo || String(result.data?.currency) !== "NGN") return json({ error: "Paystack has not confirmed this marketplace payment yet." }, 409, cors);
  const paidAt = new Date().toISOString();
  await env.DB.batch([
   env.DB.prepare("UPDATE payment_transactions SET status = 'paid', paid_at = COALESCE(paid_at, ?) WHERE reference = ? AND user_id = ? AND purpose = 'marketplace_beat'").bind(paidAt, reference, userId),
   env.DB.prepare("UPDATE marketplace_orders SET status = 'paid', paid_at = COALESCE(paid_at, ?) WHERE id = ? AND buyer_user_id = ? AND paystack_reference = ?").bind(paidAt, order.id, userId, reference),
   env.DB.prepare("UPDATE marketplace_beats SET status = 'sold_out' WHERE id = (SELECT beat_id FROM marketplace_orders WHERE id = ? AND buyer_user_id = ? AND paystack_reference = ? AND status = 'paid')").bind(order.id, userId, reference)
  ]);
  await sendPushToUser(env,userId,{title:"Beat purchase confirmed",body:"Your beat purchase is confirmed. Your download is ready in My Purchases.",url:"/#marketplace"});
  return json({ ok: true, paid: true, order_id: order.id, reference }, 200, cors);
}
__name(marketplaceVerifyRoute, "marketplaceVerifyRoute");
async function marketplaceDownloadRoute(request, env, userId, url) {
  if (request.method !== "GET")
    return null;
  const orderId = url.pathname.slice("/api/me/marketplace/orders/".length).replace(/\/download$/, "");
  const order = await env.DB.prepare(
    "SELECT o.id, o.status, o.beat_title, b.audio_file_url FROM marketplace_orders o LEFT JOIN marketplace_beats b ON b.id = o.beat_id WHERE o.id = ? AND o.buyer_user_id = ? LIMIT 1"
  ).bind(orderId, userId).first();
  if (!order || order.status !== "paid")
    return json({ error: "Paid order not found" }, 404, corsHeaders(request, env));
  const masterKey = String(order.audio_file_url || "");
  if (!masterKey)
    return json({ error: "The producer has not uploaded the licensed audio file yet" }, 409, corsHeaders(request, env));
  if (!/^[0-9a-f-]{36}\/beats-private\/[A-Za-z0-9._-]{1,180}$/i.test(masterKey))
    return json({ error: "This beat is awaiting secure master-file migration. Please contact support." }, 409, corsHeaders(request, env));
  if (!env.MARKETPLACE_BUCKET || typeof env.MARKETPLACE_BUCKET.get !== "function")
    return json({ error: "Secure marketplace storage is temporarily unavailable." }, 503, corsHeaders(request, env));
  try {
    const storedObject = await env.MARKETPLACE_BUCKET.head(masterKey);
    if (!storedObject) return json({ error: "The licensed master file is not available in private storage yet." }, 404, corsHeaders(request, env));
    const downloadUrl = await presignR2Object(env, masterKey, "GET", "", String(env.MARKETPLACE_R2_BUCKET || "artist-level-up-marketplace-private"), 60);
    return json({ ok: true, title: order.beat_title, download_url: downloadUrl, expires_in: 60 }, 200, corsHeaders(request, env));
  } catch (error) {
    console.error("MARKETPLACE_PRIVATE_DOWNLOAD_ERROR", error);
    return json({ error: "Secure download could not be prepared." }, 503, corsHeaders(request, env));
  }
}
__name(marketplaceDownloadRoute, "marketplaceDownloadRoute");
async function adminMigrateMarketplacePrivateMastersRoute(request, env, session) {
  const cors = corsHeaders(request, env);
  if (session?.role !== "admin") return json({ error: "Admin access required" }, 403, cors);
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405, cors);
  if (!env.MEDIA_BUCKET || !env.MARKETPLACE_BUCKET || typeof env.MEDIA_BUCKET.get !== "function" || typeof env.MARKETPLACE_BUCKET.put !== "function") {
    return json({ error: "Private marketplace storage is not configured." }, 503, cors);
  }
  const baseText = String(env.R2_PUBLIC_BASE_URL || "").replace(/\/$/, "");
  let base;
  try { base = new URL(baseText); } catch { return json({ error: "Public media storage configuration is invalid." }, 503, cors); }
  const rows = await env.DB.prepare(
    "SELECT b.id, b.audio_file_url, b.audio_preview_url, a.id AS artist_id FROM marketplace_beats b JOIN artists a ON a.user_id = b.producer_user_id WHERE substr(b.audio_file_url, 1, length(?)) = ? ORDER BY b.created_at ASC LIMIT 100"
  ).bind(baseText + "/", baseText + "/").all();
  let migrated = 0, skipped = 0, failed = 0;
  const details = [];
  for (const row of rows.results || []) {
    try {
      if (String(row.audio_preview_url || "") === String(row.audio_file_url || "")) {
        skipped++;
        details.push({ id: row.id, reason: "preview_is_full_master_upload_a_separate_preview_first" });
        continue;
      }
      const oldUrl = new URL(String(row.audio_file_url || ""));
      if (oldUrl.origin !== base.origin || oldUrl.search || oldUrl.hash) { skipped++; continue; }
      const key = decodeURIComponent(oldUrl.pathname.replace(/^\//, ""));
      if (!key.startsWith(String(row.artist_id) + "/beats/") || !/^[0-9a-f-]{36}\/beats\/[A-Za-z0-9._-]{1,180}$/i.test(key)) { skipped++; continue; }
      const object = await env.MEDIA_BUCKET.get(key);
      if (!object) { failed++; details.push({ id: row.id, reason: "source_object_missing" }); continue; }
      const filename = key.split("/").pop().replace(/[^A-Za-z0-9._-]/g, "_");
      const privateKey = String(row.artist_id) + "/beats-private/" + crypto.randomUUID() + "-" + filename;
      await env.MARKETPLACE_BUCKET.put(privateKey, object.body, {
        httpMetadata: object.httpMetadata,
        customMetadata: object.customMetadata
      });
      const update = await env.DB.prepare("UPDATE marketplace_beats SET audio_file_url = ? WHERE id = ? AND audio_file_url = ?").bind(privateKey, row.id, row.audio_file_url).run();
      if (!update.meta?.changes) {
        await env.MARKETPLACE_BUCKET.delete(privateKey);
        skipped++;
        continue;
      }
      await env.MEDIA_BUCKET.delete(key);
      migrated++;
      details.push({ id: row.id, status: "migrated" });
    } catch (error) {
      failed++;
      details.push({ id: row.id, reason: String(error?.message || "migration_failed").slice(0, 120) });
    }
  }
  return json({ ok: failed === 0, scanned: (rows.results || []).length, migrated, skipped, failed, details }, 200, cors);
}
__name(adminMigrateMarketplacePrivateMastersRoute, "adminMigrateMarketplacePrivateMastersRoute");
async function picturePostsRoute(request, env, userId, url, mode = "member") {
  const cors = corsHeaders(request, env);
  if (mode === "public" && request.method === "GET") {
    const [rows, community] = await Promise.all([
      env.DB.prepare(
        "SELECT p.id, p.image_url, p.caption, p.artist_name, p.created_at, p.sound_title, p.sound_audio_url FROM picture_posts p WHERE p.status IN ('approved','published') ORDER BY p.created_at DESC LIMIT 50"
      ).all(),
      env.DB.prepare(
        "SELECT 'community_' || id AS id, media_url AS image_url, caption, 'ALU Member' AS artist_name, created_at, NULL AS sound_title, NULL AS sound_audio_url FROM community_posts WHERE status='published' AND media_type='picture' ORDER BY created_at DESC LIMIT 50"
      ).all()
    ]);
    const pictures = [...(rows.results || []), ...(community.results || [])]
      .sort((a,b) => Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0))
      .slice(0, 50);
    return json({ pictures }, 200, cors);
  }
  if (mode === "admin") {
    if (request.method === "GET") {
      const rows = await env.DB.prepare(
        "SELECT id, user_id, artist_id, image_url, caption, artist_name, status, created_at, sound_title, sound_audio_url FROM picture_posts ORDER BY created_at DESC LIMIT 100"
      ).all();
      return json({ pictures: rows.results || [] }, 200, cors);
    }
    if (request.method === "PATCH") {
      const id = url.pathname.slice("/api/admin/pictures/".length);
      if (!/^[0-9a-f-]{36}$/i.test(id))
        return json({ error: "Invalid picture ID" }, 400, cors);
      let body;
      try {
        body = await readJson(request);
      } catch {
        return json({ error: "Invalid JSON body" }, 400, cors);
      }
      const status = String(body?.status || "");
      if (!(/* @__PURE__ */ new Set(["approved", "published", "rejected", "hidden"])).has(status))
        return json({ error: "Invalid picture status" }, 400, cors);
      const result = await env.DB.prepare("UPDATE picture_posts SET status = ? WHERE id = ?").bind(status, id).run();
      if (!result.meta?.changes)
        return json({ error: "Picture not found" }, 404, cors);
      return json({ ok: true, id, status }, 200, cors);
    }
    return null;
  }
  if (request.method === "GET") {
    const rows = await env.DB.prepare(
      "SELECT id, image_url, caption, artist_name, status, created_at, sound_title, sound_audio_url FROM picture_posts WHERE user_id = ? ORDER BY created_at DESC LIMIT 50"
    ).bind(userId).all();
    return json({ pictures: rows.results || [] }, 200, cors);
  }
  if (request.method === "POST") {
    const artist = await env.DB.prepare("SELECT id, artist_name FROM artists WHERE user_id = ? AND suspended = 0 LIMIT 1").bind(userId).first();
    if (!artist)
      return json({ error: "Active artist account required" }, 403, cors);
    let body;
    try {
      body = await readJson(request);
    } catch {
      return json({ error: "Invalid JSON body" }, 400, cors);
    }
    const imageUrl = cleanText(body?.image_url, 2048, true);
    if (!imageUrl || !trustedR2ObjectUrl(imageUrl, env, artist.id, "pictures"))
      return json({ error: "PICTURE_URL_MUST_BE_AN_OWNED_R2_UPLOAD" }, 400, cors);
    const id = crypto.randomUUID(), now = (/* @__PURE__ */ new Date()).toISOString();
    const caption = cleanText(body?.caption, 1e3);
    const soundTitle = cleanText(body?.sound_title, 160);
    const soundAudioUrl = cleanText(body?.sound_audio_url, 2048);
    await env.DB.prepare(
      "INSERT INTO picture_posts (id, user_id, artist_id, image_url, caption, artist_name, status, created_at, sound_title, sound_audio_url) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)"
    ).bind(id, userId, artist.id, imageUrl, caption, artist.artist_name, now, soundTitle, soundAudioUrl).run();
    return json({ ok: true, picture: { id, image_url: imageUrl, caption, artist_name: artist.artist_name, status: "pending", created_at: now } }, 201, cors);
  }
  return null;
}
__name(picturePostsRoute, "picturePostsRoute");
async function marketplaceBeatsRoute(request, env, userId, url, admin = false) {
  const cors = corsHeaders(request, env);
  if (admin && request.method === "GET") {
    const rows = await env.DB.prepare(
      "SELECT id, producer_user_id, title, producer_name, genre, mood, bpm, price_ngn, default_license, audio_preview_url, audio_file_url, status, moderation_status, created_at FROM marketplace_beats ORDER BY created_at DESC LIMIT 100"
    ).all();
    return json({ beats: rows.results || [] }, 200, cors);
  }
  if (!admin && request.method === "GET" && url.pathname === "/api/me/marketplace/beats") {
    const rows = await env.DB.prepare(
      "SELECT id, title, producer_name, genre, mood, bpm, price_ngn, default_license, audio_preview_url, audio_file_url, status, moderation_status, created_at FROM marketplace_beats WHERE producer_user_id = ? ORDER BY created_at DESC LIMIT 100"
    ).bind(userId).all();
    return json({ beats: rows.results || [] }, 200, cors);
  }
  if (!admin && request.method === "GET") {
    const rows = await env.DB.prepare(
      "SELECT id, title, producer_name, genre, mood, bpm, price_ngn, default_license, audio_preview_url, created_at, CASE WHEN status = 'sold_out' OR EXISTS(SELECT 1 FROM marketplace_orders o WHERE o.beat_id = marketplace_beats.id AND o.status = 'paid') THEN 'sold_out' ELSE status END AS sale_status FROM marketplace_beats WHERE status IN ('published','sold_out') AND moderation_status = 'approved' ORDER BY created_at DESC LIMIT 100"
    ).all();
    return json({ beats: rows.results || [] }, 200, cors);
  }
  if (!admin && request.method === "POST" && url.pathname === "/api/me/marketplace/beats") {
    const sub = await env.DB.prepare("SELECT status, expires_at FROM artist_pro_subscriptions WHERE user_id = ? LIMIT 1").bind(userId).first();
    if (!sub || sub.status !== "active" || Date.parse(sub.expires_at) <= Date.now()) return json({ error: "An active Artist Pro subscription is required to upload marketplace beats during the launch promotion." }, 403, cors);
    const artist = await env.DB.prepare("SELECT id, artist_name FROM artists WHERE user_id = ? AND suspended = 0 LIMIT 1").bind(userId).first();
    if (!artist)
      return json({ error: "Active artist account required" }, 403, cors);
    let body;
    try {
      body = await readJson(request);
    } catch {
      return json({ error: "Invalid JSON body" }, 400, cors);
    }
    const title = cleanText(body?.title, 120, true);
    const genre = cleanText(body?.genre, 80);
    const mood = cleanText(body?.mood, 80);
    const bpm = body?.bpm == null || body.bpm === "" ? null : Number(body.bpm);
    const price = Number(body?.price_ngn);
    const audioUrl = cleanText(body?.audio_file_url, 512, true);
    const previewUrl = cleanText(body?.audio_preview_url, 2048, true);
    const license = cleanText(body?.default_license || "Premium", 24, true);
    if (!title || !audioUrl || !previewUrl || !Number.isFinite(price) || price <= 0 || bpm != null && (!Number.isInteger(bpm) || bpm < 30 || bpm > 300)) {
      return json({ error: "Enter a title, valid price, and uploaded beat master and preview" }, 400, cors);
    }
    const privateMasterPrefix = artist.id + "/beats-private/";
    if (!audioUrl.startsWith(privateMasterPrefix) || !/^[0-9a-f-]{36}\/beats-private\/[A-Za-z0-9._-]{1,180}$/i.test(audioUrl) || !trustedR2ObjectUrl(previewUrl, env, artist.id, "beats")) {
      return json({ error: "BEAT_MASTER_MUST_USE_PRIVATE_STORAGE_AND_PREVIEW_MUST_BE_AN_OWNED_R2_UPLOAD" }, 400, cors);
    }
    if (!(/* @__PURE__ */ new Set(["Basic", "Premium", "Exclusive"])).has(license))
      return json({ error: "Invalid default licence" }, 400, cors);
    const id = crypto.randomUUID(), now = (/* @__PURE__ */ new Date()).toISOString();
    await env.DB.prepare(
      "INSERT INTO marketplace_beats (id, producer_user_id, title, producer_name, genre, mood, bpm, price_ngn, default_license, audio_preview_url, audio_file_url, status, moderation_status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', 'pending', ?)"
    ).bind(id, userId, title, artist.artist_name, genre, mood, bpm, price, license, previewUrl, audioUrl, now).run();
    return json({ ok: true, beat: { id, title, producer_name: artist.artist_name, status: "draft", moderation_status: "pending" } }, 201, cors);
  }
  if (admin && request.method === "PATCH") {
    const beatId = url.pathname.slice("/api/admin/marketplace/beats/".length);
    if (!/^[0-9a-f-]{36}$/i.test(beatId))
      return json({ error: "Invalid beat ID" }, 400, cors);
    let body;
    try {
      body = await readJson(request);
    } catch {
      return json({ error: "Invalid JSON body" }, 400, cors);
    }
    const status = String(body?.status || "");
    if (!(/* @__PURE__ */ new Set(["approved", "rejected", "archived"])).has(status))
      return json({ error: "Invalid moderation status" }, 400, cors);
    if (status === "approved") {
      const priorSale = await env.DB.prepare("SELECT id FROM marketplace_orders WHERE beat_id = ? AND status = 'paid' LIMIT 1").bind(beatId).first();
      if (priorSale) return json({ error: "This beat has already been sold. Sold-out beats cannot be republished." }, 409, cors);
    }
    const published = status === "approved" ? "published" : status === "archived" ? "archived" : "draft";
    const result = await env.DB.prepare("UPDATE marketplace_beats SET moderation_status = ?, status = ? WHERE id = ?").bind(status, published, beatId).run();
    if (!result.meta?.changes)
      return json({ error: "Beat not found" }, 404, cors);
    return json({ ok: true, id: beatId, status }, 200, cors);
  }
  return null;
}
__name(marketplaceBeatsRoute, "marketplaceBeatsRoute");
async function marketplaceRoute(request, env, userId, url) {
  const cors = corsHeaders(request, env);
  if (url.pathname === "/api/marketplace/beats" && request.method === "GET") {
    const rows = await env.DB.prepare(
      "SELECT id, title, producer_name, genre, mood, bpm, price_ngn, default_license, audio_preview_url, created_at, CASE WHEN status = 'sold_out' OR EXISTS(SELECT 1 FROM marketplace_orders o WHERE o.beat_id = marketplace_beats.id AND o.status = 'paid') THEN 'sold_out' ELSE status END AS sale_status FROM marketplace_beats WHERE status IN ('published','sold_out') AND moderation_status = 'approved' ORDER BY created_at DESC LIMIT 100"
    ).all();
    return json({ beats: rows.results || [] }, 200, cors);
  }
  if (url.pathname === "/api/me/marketplace/orders" && request.method === "GET") {
    const rows = await env.DB.prepare(
      "SELECT id, beat_id, beat_title, producer_name, license, amount_ngn, currency, status, paystack_reference, paid_at, created_at FROM marketplace_orders WHERE buyer_user_id = ? ORDER BY created_at DESC LIMIT 100"
    ).bind(userId).all();
    return json({ orders: rows.results || [] }, 200, cors);
  }
  return null;
}
__name(marketplaceRoute, "marketplaceRoute");
var VIDEO_SOCIAL_FIELDS = ["tiktok_url", "instagram_url", "facebook_url", "youtube_url"];
function trustedR2ObjectUrl(value, env, artistId, folder) {
  const base = String(env.R2_PUBLIC_BASE_URL || "").replace(/\/$/, "");
  if (!base || !/^https:\/\//i.test(base))
    return false;
  let candidate, root;
  try {
    candidate = new URL(value);
    root = new URL(base);
  } catch {
    return false;
  }
  if (candidate.origin !== root.origin || candidate.username || candidate.password || candidate.search || candidate.hash)
    return false;
  const prefix = root.pathname.replace(/\/$/, "") + "/" + artistId + "/" + folder + "/";
  return candidate.pathname.startsWith(prefix) && candidate.pathname.length > prefix.length;
}
__name(trustedR2ObjectUrl, "trustedR2ObjectUrl");
function safeSocialUrl(value) {
  if (value == null || value === "")
    return null;
  const clean = cleanText(value, 2048);
  try {
    const parsed = new URL(clean);
    return parsed.protocol === "https:" && !parsed.username && !parsed.password ? parsed.toString() : null;
  } catch {
    return null;
  }
}
__name(safeSocialUrl, "safeSocialUrl");
async function myVideosRoute(request, env, userId, url) {
  const cors = corsHeaders(request, env);
  const artist = await env.DB.prepare(
    "SELECT id FROM artists WHERE user_id = ? AND suspended = 0 LIMIT 1"
  ).bind(userId).first();
  if (!artist)
    return json({ error: "Active artist account required" }, 403, cors);
  if (url.pathname === "/api/me/videos" && request.method === "GET") {
    const rows = await env.DB.prepare(
      "SELECT id, artist_id, title, description, video_url, thumbnail_url, status, tiktok_url, instagram_url, facebook_url, youtube_url, views, likes, created_at FROM artist_videos WHERE artist_id = ? ORDER BY created_at DESC LIMIT 100"
    ).bind(artist.id).all();
    return json({ videos: rows.results || [] }, 200, cors);
  }
  if (url.pathname === "/api/me/videos" && request.method === "POST") {
    const body = await readJson(request);
    const title = cleanText(body.title, 160, true);
    const description = cleanText(body.description, 2e3);
    const videoUrl = cleanText(body.video_url, 2048, true);
    if (!trustedR2ObjectUrl(videoUrl, env, artist.id, "videos")) {
      return json({ error: "VIDEO_URL_MUST_BE_AN_OWNED_R2_UPLOAD" }, 400, cors);
    }
    const thumbnailUrl = body.thumbnail_url == null || body.thumbnail_url === "" ? null : cleanText(body.thumbnail_url, 2048);
    if (thumbnailUrl && !trustedR2ObjectUrl(thumbnailUrl, env, artist.id, "thumbnails")) {
      return json({ error: "THUMBNAIL_URL_MUST_BE_AN_OWNED_R2_UPLOAD" }, 400, cors);
    }
    const socials = {};
    for (const field of VIDEO_SOCIAL_FIELDS) {
      const raw = body[field] == null ? null : cleanText(body[field], 2048);
      const parsed = raw == null ? null : safeSocialUrl(raw);
      if (raw && !parsed)
        return json({ error: "INVALID_SOCIAL_URL", field }, 400, cors);
      socials[field] = parsed;
    }
    const id = crypto.randomUUID();
    const now = (/* @__PURE__ */ new Date()).toISOString();
    await env.DB.prepare(
      "INSERT INTO artist_videos (id, artist_id, title, description, video_url, thumbnail_url, status, tiktok_url, instagram_url, facebook_url, youtube_url, views, likes, created_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, 0, 0, ?)"
    ).bind(id, artist.id, title, description, videoUrl, thumbnailUrl, socials.tiktok_url, socials.instagram_url, socials.facebook_url, socials.youtube_url, now).run();
    const video = await env.DB.prepare(
      "SELECT id, artist_id, title, description, video_url, thumbnail_url, status, tiktok_url, instagram_url, facebook_url, youtube_url, views, likes, created_at FROM artist_videos WHERE id = ? AND artist_id = ? LIMIT 1"
    ).bind(id, artist.id).first();
    return json({ video }, 201, cors);
  }
  const match = /^\/api\/me\/videos\/([0-9a-f-]{36})$/i.exec(url.pathname);
  if (!match)
    return null;
  const videoId = match[1];
  const existing = await env.DB.prepare(
    "SELECT id FROM artist_videos WHERE id = ? AND artist_id = ? LIMIT 1"
  ).bind(videoId, artist.id).first();
  if (!existing)
    return json({ error: "Video not found" }, 404, cors);
  if (request.method === "PATCH") {
    const body = await readJson(request);
    const fields = [], values = [];
    if (Object.hasOwn(body, "title")) {
      fields.push("title = ?");
      values.push(cleanText(body.title, 160, true));
    }
    if (Object.hasOwn(body, "description")) {
      fields.push("description = ?");
      values.push(cleanText(body.description, 2e3));
    }
    if (Object.hasOwn(body, "thumbnail_url")) {
      const value = body.thumbnail_url == null || body.thumbnail_url === "" ? null : cleanText(body.thumbnail_url, 2048);
      if (value && !trustedR2ObjectUrl(value, env, artist.id, "thumbnails")) {
        return json({ error: "THUMBNAIL_URL_MUST_BE_AN_OWNED_R2_UPLOAD" }, 400, cors);
      }
      fields.push("thumbnail_url = ?");
      values.push(value);
    }
    for (const field of VIDEO_SOCIAL_FIELDS) {
      if (!Object.hasOwn(body, field))
        continue;
      const raw = body[field] == null ? null : cleanText(body[field], 2048);
      const parsed = raw == null ? null : safeSocialUrl(raw);
      if (raw && !parsed)
        return json({ error: "INVALID_SOCIAL_URL", field }, 400, cors);
      fields.push(field + " = ?");
      values.push(parsed);
    }
    if (!fields.length)
      return json({ error: "No editable fields supplied" }, 400, cors);
    values.push(videoId, artist.id);
    await env.DB.prepare(
      "UPDATE artist_videos SET " + fields.join(", ") + " WHERE id = ? AND artist_id = ?"
    ).bind(...values).run();
    const video = await env.DB.prepare(
      "SELECT id, artist_id, title, description, video_url, thumbnail_url, status, tiktok_url, instagram_url, facebook_url, youtube_url, views, likes, created_at FROM artist_videos WHERE id = ? AND artist_id = ? LIMIT 1"
    ).bind(videoId, artist.id).first();
    return json({ video }, 200, cors);
  }
  if (request.method === "DELETE") {
    await env.DB.prepare("DELETE FROM artist_videos WHERE id = ? AND artist_id = ?").bind(videoId, artist.id).run();
    return json({ success: true, id: videoId, record_deleted: true, media_object_deleted: false }, 200, cors);
  }
  return json({ error: "Method not allowed" }, 405, cors);
}
__name(myVideosRoute, "myVideosRoute");
var MAX_VIDEO_BYTES = 5 * 1024 * 1024 * 1024;
var VIDEO_TYPES = /* @__PURE__ */ new Set(["video/mp4", "video/webm", "video/quicktime", "video/x-msvideo", "video/x-matroska", "video/x-m4v"]);
var IMAGE_TYPES = /* @__PURE__ */ new Set(["image/jpeg", "image/png", "image/webp"]);
var AUDIO_TYPES = /* @__PURE__ */ new Set(["audio/mpeg", "audio/mp3", "audio/mp4", "audio/aac", "audio/wav", "audio/x-wav", "audio/ogg", "audio/webm", "audio/flac", "audio/x-flac", "audio/m4a", "audio/x-m4a"]);
var MAX_AUDIO_BYTES = 100 * 1024 * 1024;
function awsEncode(value) {
  return encodeURIComponent(String(value)).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}
__name(awsEncode, "awsEncode");
function awsPath(path) {
  return path.split("/").map(awsEncode).join("/");
}
__name(awsPath, "awsPath");
function awsQuery(params) {
  return [...params.entries()].map(([k, v]) => [awsEncode(k), awsEncode(v)]).sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1])).map(([k, v]) => k + "=" + v).join("&");
}
__name(awsQuery, "awsQuery");
async function hmacSha256(key, value) {
  const cryptoKey = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(value)));
}
__name(hmacSha256, "hmacSha256");
function hex(bytes) {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}
__name(hex, "hex");
async function presignR2Put(env, objectKey, contentType) {
  const account = String(env.CLOUDFLARE_ACCOUNT_ID || "");
  const accessKey = String(env.R2_ACCESS_KEY_ID || "");
  const secret = String(env.R2_SECRET_ACCESS_KEY || "");
  const bucket = String(env.R2_BUCKET || "artist-level-up-videos");
  if (!/^[a-f0-9]{32}$/i.test(account) || !accessKey || !secret || !bucket) {
    throw new Error("R2_NOT_CONFIGURED");
  }
  const host = account + ".r2.cloudflarestorage.com";
  const path = "/" + awsEncode(bucket) + "/" + awsPath(objectKey);
  const now = /* @__PURE__ */ new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const region = "auto";
  const service = "s3";
  const scope = dateStamp + "/" + region + "/" + service + "/aws4_request";
  const params = new URLSearchParams({
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": accessKey + "/" + scope,
    "X-Amz-Date": amzDate,
    "X-Amz-Expires": "300",
    "X-Amz-SignedHeaders": "content-type;host"
  });
  const canonicalQuery = awsQuery(params);
  const canonicalRequest = ["PUT", path, canonicalQuery, "content-type:" + contentType + "\nhost:" + host + "\n", "content-type;host", "UNSIGNED-PAYLOAD"].join("\n");
  const encoder = new TextEncoder();
  const requestHash = hex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(canonicalRequest))));
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, requestHash].join("\n");
  const kDate = await hmacSha256(encoder.encode("AWS4" + secret), dateStamp);
  const kRegion = await hmacSha256(kDate, region);
  const kService = await hmacSha256(kRegion, service);
  const kSigning = await hmacSha256(kService, "aws4_request");
  const signature = hex(await hmacSha256(kSigning, stringToSign));
  const uploadUrl = "https://" + host + path + "?" + canonicalQuery + "&X-Amz-Signature=" + signature;
    const configuredPublicBase = String(env.R2_PUBLIC_BASE_URL || "");
    const publicBase = configuredPublicBase.endsWith("/") ? configuredPublicBase.slice(0, -1) : configuredPublicBase;
    if (!/^https:\/\//i.test(publicBase)) throw new Error("R2_PUBLIC_URL_NOT_CONFIGURED");
  return { uploadUrl, publicUrl: publicBase + "/" + objectKey.split("/").map(awsEncode).join("/"), objectKey, contentType, expiresIn: 300 };
}
__name(presignR2Put, "presignR2Put");
async function audioPromoUploadIntentRoute(request, env, userId) {
  const cors=corsHeaders(request,env);
  if(request.method!=="POST") return json({error:"Method not allowed"},405,cors);
  const artist=await env.DB.prepare("SELECT id FROM artists WHERE user_id=? AND suspended=0 AND status='approved' LIMIT 1").bind(userId).first();
  if(!artist) return json({error:"An approved artist account is required."},403,cors);
  const body=await readJson(request);
  const filename=cleanText(body?.filename,180,true);
  const contentType=cleanText(body?.contentType,100,true).toLowerCase();
  const size=Number(body?.size);
  const allowed=new Set(["audio/mpeg","audio/mp4","audio/aac","audio/ogg","audio/wav","audio/webm"]);
  if(!allowed.has(contentType)) return json({error:"Use MP3, M4A, AAC, OGG, WAV or WebM audio."},415,cors);
  if(!Number.isSafeInteger(size)||size<1||size>15*1024*1024) return json({error:"The spoken introduction must be 15 MB or smaller."},413,cors);
  const ext=(filename.includes(".")?filename.split(".").pop():"mp3").toLowerCase().replace(/[^a-z0-9]/g,"").slice(0,8)||"mp3";
  const key=artist.id+"/audio-promotions/"+crypto.randomUUID()+"."+ext;
  if(!env.AUDIO_PROMO_BUCKET) return json({error:"Promotional audio storage is not configured."},503,cors);
  return json({ok:true,object_key:key,upload_url:"/api/me/audio-promotions/upload?key="+encodeURIComponent(key),method:"PUT",headers:{"Content-Type":contentType},expires_in:300},200,cors);
}
async function audioPromoUploadRoute(request,env,userId,url) {
  const cors=corsHeaders(request,env);
  if(request.method!=="PUT") return json({error:"Method not allowed"},405,cors);
  const contentType=String(request.headers.get("Content-Type")||"").split(";")[0].trim().toLowerCase();
  const allowed=new Set(["audio/mpeg","audio/mp4","audio/aac","audio/ogg","audio/wav","audio/webm"]);
  if(!allowed.has(contentType)) return json({error:"Unsupported promotional audio type."},415,cors);
  const declaredSize=Number(request.headers.get("Content-Length")||0);
  if(declaredSize>15*1024*1024) return json({error:"The spoken introduction must be 15 MB or smaller."},413,cors);
  const key=cleanText(url.searchParams.get("key"),300,true);
  if(!key) return json({error:"Upload key is required."},400,cors);
  const artist=await env.DB.prepare("SELECT id FROM artists WHERE user_id=? AND suspended=0 AND status='approved' LIMIT 1").bind(userId).first();
  if(!artist) return json({error:"An approved artist account is required."},403,cors);
  if(!key.startsWith(artist.id+"/audio-promotions/")||key.includes("..")) return json({error:"Invalid promotional audio upload."},403,cors);
  if(!env.AUDIO_PROMO_BUCKET) return json({error:"Promotional audio storage is not configured."},503,cors);
  const bytes=await request.arrayBuffer();
  if(!bytes.byteLength||bytes.byteLength>15*1024*1024) return json({error:"The spoken introduction must be between 1 byte and 15 MB."},413,cors);
  await env.AUDIO_PROMO_BUCKET.put(key,bytes,{httpMetadata:{contentType}});
  return json({ok:true,object_key:key,size:bytes.byteLength},201,cors);
}
async function audioPromoAudioRoute(request,env,url) {
  const cors=corsHeaders(request,env);
  if(request.method!=="GET"&&request.method!=="HEAD") return json({error:"Method not allowed"},405,cors);
  const campaignId=cleanText(decodeURIComponent(url.pathname.split("/").pop()||""),64,true);
  if(!campaignId) return json({error:"Promotion not found."},404,cors);
  const campaign=await env.DB.prepare("SELECT intro_audio_key FROM audio_promo_campaigns WHERE id=? AND status='active' AND (starts_at IS NULL OR starts_at<=?) AND (ends_at IS NULL OR ends_at>?) LIMIT 1").bind(campaignId,new Date().toISOString(),new Date().toISOString()).first();
  if(!campaign||!env.AUDIO_PROMO_BUCKET) return json({error:"Promotion audio is unavailable."},404,cors);
  const object=await env.AUDIO_PROMO_BUCKET.get(campaign.intro_audio_key);
  if(!object) return json({error:"Promotion audio is unavailable."},404,cors);
  const headers=new Headers(cors);
  headers.set("Content-Type",object.httpMetadata?.contentType||"audio/mpeg");
  headers.set("Cache-Control","private, max-age=60");
  headers.set("Accept-Ranges","none");
  if(object.size!=null) headers.set("Content-Length",String(object.size));
  if(object.httpEtag) headers.set("ETag",object.httpEtag);
  return new Response(request.method==="HEAD"?null:object.body,{status:200,headers});
}
async function audioPromoArtistRoute(request,env,userId) {
  const cors=corsHeaders(request,env);
  const artist=await env.DB.prepare("SELECT id,artist_name FROM artists WHERE user_id=? AND suspended=0 AND status='approved' LIMIT 1").bind(userId).first();
  if(!artist) return json({error:"An approved artist account is required."},403,cors);
  if(request.method==="GET") {
    const rows=await env.DB.prepare("SELECT c.id,c.title,c.song_id,c.hook_start_seconds,c.hook_end_seconds,c.hook_duration_seconds,c.budget_ngn,c.spent_ngn,c.status,c.review_note,c.created_at,c.updated_at,(SELECT COUNT(*) FROM audio_promo_events e WHERE e.campaign_id=c.id AND e.event_type='impression') AS impressions,(SELECT COUNT(*) FROM audio_promo_events e WHERE e.campaign_id=c.id AND e.event_type='intro_started') AS intro_starts,(SELECT COUNT(*) FROM audio_promo_events e WHERE e.campaign_id=c.id AND e.event_type='completed') AS completed_listens,(SELECT COUNT(DISTINCT visitor_hash) FROM audio_promo_events e WHERE e.campaign_id=c.id AND e.event_type='completed') AS unique_listeners,(SELECT COUNT(*) FROM audio_promo_events e WHERE e.campaign_id=c.id AND e.event_type='click') AS clicks FROM audio_promo_campaigns c WHERE c.user_id=? ORDER BY c.created_at DESC LIMIT 100").bind(userId).all();
    const songs=await env.DB.prepare("SELECT id,title,duration_seconds,audio_url FROM songs WHERE artist_id=? AND status='published' ORDER BY created_at DESC LIMIT 200").bind(artist.id).all();
    return json({ok:true,campaigns:rows.results||[],songs:songs.results||[]},200,cors);
  }
  if(request.method!=="POST") return json({error:"Method not allowed"},405,cors);
  const body=await readJson(request);
  const title=cleanText(body?.title,100,true);
  const songId=cleanText(body?.song_id,64,true);
  const objectKey=cleanText(body?.intro_audio_key,300,true);
  const start=Number(body?.hook_start_seconds), end=Number(body?.hook_end_seconds);
  const duration=end-start, budget=Number(body?.budget_ngn);
  if(!title||!songId||!objectKey||!Number.isFinite(start)||!Number.isFinite(end)||start<0||end<=start||!Number.isSafeInteger(budget)||budget<20000)
    return json({error:"Provide a title, released song, uploaded spoken intro, a valid hook start and end time, and a budget of at least ₦20,000."},400,cors);
  const song=await env.DB.prepare("SELECT id,duration_seconds FROM songs WHERE id=? AND artist_id=? AND status IN ('published','approved','live') LIMIT 1").bind(songId,artist.id).first();
  if(!song) return json({error:"Choose one of your released songs."},404,cors);
  const songDuration=song.duration_seconds===null||song.duration_seconds===undefined?null:Number(song.duration_seconds);
  if(songDuration!==null&&Number.isFinite(songDuration)&&songDuration>0&&end>songDuration) return json({error:"The hook selection is beyond the song duration."},400,cors);
  if(!objectKey.startsWith(artist.id+"/audio-promotions/")) return json({error:"Invalid promotional audio upload."},400,cors);
  try {
    if(!env.AUDIO_PROMO_BUCKET||!await env.AUDIO_PROMO_BUCKET.head(objectKey)) return json({error:"The spoken introduction has not finished uploading."},409,cors);
  } catch { return json({error:"Unable to verify the uploaded introduction."},503,cors); }
  const now=new Date().toISOString(),id=crypto.randomUUID();
  await env.DB.prepare("INSERT INTO audio_promo_campaigns (id,user_id,artist_id,song_id,title,intro_audio_key,hook_start_seconds,hook_end_seconds,hook_duration_seconds,budget_ngn,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,'pending_payment',?,?)")
    .bind(id,userId,artist.id,songId,title,objectKey,start,end,duration,budget,now,now).run();
  return json({ok:true,campaign_id:id,status:"pending_payment",message:"Promotion submitted. Payment and admin review are required before it can play."},201,cors);
}

async function audioPromoCheckoutRoute(request,env,userId) {
  const cors=corsHeaders(request,env);
  if(request.method!=="POST") return json({error:"Method not allowed"},405,cors);
  const paystackSecretKey=env.AUDIO_PROMO_PAYSTACK_MODE==="test"?env.PAYSTACK_TEST_SECRET_KEY:env.PAYSTACK_SECRET_KEY;
  if(!paystackSecretKey) return json({error:env.AUDIO_PROMO_PAYSTACK_MODE==="test"?"Paystack test key is not configured.":"Paystack live key is not configured."},503,cors);
  const body=await readJson(request),campaignId=cleanText(body?.campaign_id,64,true);
  if(!campaignId) return json({error:"Promotion ID is required."},400,cors);
  const campaign=await env.DB.prepare("SELECT id,budget_ngn,status FROM audio_promo_campaigns WHERE id=? AND user_id=? LIMIT 1").bind(campaignId,userId).first();
  if(!campaign) return json({error:"Promotion not found for this artist."},404,cors);
  if(campaign.status!=="pending_payment") return json({error:"This promotion is not awaiting payment."},409,cors);
  const credentials=await env.DB.prepare("SELECT email_normalized,email_verified_at FROM app_credentials WHERE user_id=? LIMIT 1").bind(userId).first();
  if(!credentials?.email_normalized||!credentials.email_verified_at) return json({error:"Verify your member email before checkout."},403,cors);
  const amount=Number(campaign.budget_ngn);
  if(!Number.isSafeInteger(amount)||amount<20000) return json({error:"Promotion budget must be at least ₦20,000."},400,cors);
  let payment=await env.DB.prepare("SELECT id,reference,amount_ngn,authorization_url FROM audio_promo_payments WHERE campaign_id=? AND user_id=? AND status='pending' ORDER BY created_at DESC LIMIT 1").bind(campaignId,userId).first();
  if(payment&&Number(payment.amount_ngn)!==amount) return json({error:"Pending payment amount does not match this promotion."},409,cors);
  if(payment?.authorization_url) return json({ok:true,campaign_id:campaignId,reference:payment.reference,authorization_url:payment.authorization_url,amount_ngn:amount,currency:"NGN",reused:true},200,cors);
  if(!payment){
    const paymentId=crypto.randomUUID(),reference="ALU-AUDIO-"+crypto.randomUUID(),now=new Date().toISOString();
    await env.DB.prepare("INSERT INTO audio_promo_payments (id,campaign_id,user_id,provider,reference,amount_ngn,status,created_at,updated_at) VALUES (?,?,?,'paystack',?,?,'pending',?,?)").bind(paymentId,campaignId,userId,reference,amount,now,now).run();
    payment={id:paymentId,reference,amount_ngn:amount};
  }
  try {
    const checkout=await initializePaystack(env,{email:credentials.email_normalized,amountNgn:amount,reference:payment.reference,metadata:{purpose:"audio_promo",campaign_id:campaignId,user_id:userId},returnUrl:String(env.APP_PUBLIC_URL||"https://artistlevelup.com.ng").replace(/\/$/,"")+"/?audio_promo_payment=return",secretKey:paystackSecretKey});
    await env.DB.prepare("UPDATE audio_promo_payments SET authorization_url=?,updated_at=? WHERE id=? AND status='pending'").bind(checkout.authorization_url,new Date().toISOString(),payment.id).run();
    return json({ok:true,campaign_id:campaignId,reference:payment.reference,authorization_url:checkout.authorization_url,amount_ngn:amount,currency:"NGN"},200,cors);
  } catch(error) {
    await env.DB.prepare("UPDATE audio_promo_payments SET status='failed',updated_at=? WHERE id=? AND status='pending'").bind(new Date().toISOString(),payment.id).run();
    return json({error:String(error?.message||"Promotion checkout could not start.")},503,cors);
  }
}

async function audioPromoVerifyRoute(request,env,userId) {
  const cors=corsHeaders(request,env);
  if(request.method!=="POST") return json({error:"Method not allowed"},405,cors);
  const paystackSecretKey=env.AUDIO_PROMO_PAYSTACK_MODE==="test"?env.PAYSTACK_TEST_SECRET_KEY:env.PAYSTACK_SECRET_KEY;
  if(!paystackSecretKey) return json({error:env.AUDIO_PROMO_PAYSTACK_MODE==="test"?"Paystack test key is not configured.":"Paystack live key is not configured."},503,cors);
  const body=await readJson(request),reference=cleanText(body?.reference,160,true);
  if(!reference) return json({error:"Payment reference is required."},400,cors);
  const payment=await env.DB.prepare("SELECT id,campaign_id,amount_ngn,status FROM audio_promo_payments WHERE reference=? AND user_id=? LIMIT 1").bind(reference,userId).first();
  if(!payment) return json({error:"Promotion payment not found."},404,cors);
  if(payment.status==="paid") return json({ok:true,paid:true,campaign_id:payment.campaign_id},200,cors);
  const response=await fetch("https://api.paystack.co/transaction/verify/"+encodeURIComponent(reference),{headers:{Authorization:"Bearer "+paystackSecretKey,"Accept":"application/json"}});
  const result=await response.json().catch(()=>({})),data=result?.data;
  if(!response.ok||result?.status!==true||data?.status!=="success"||String(data?.reference||"")!==reference||Number(data?.amount)!==Number(payment.amount_ngn)*100||String(data?.currency||"")!=="NGN") return json({error:"Paystack has not confirmed this promotion payment yet."},409,cors);
  const campaign=await env.DB.prepare("SELECT id,status,budget_ngn FROM audio_promo_campaigns WHERE id=? AND user_id=? LIMIT 1").bind(payment.campaign_id,userId).first();
  if(!campaign||campaign.status!=="pending_payment"||Number(campaign.budget_ngn)!==Number(payment.amount_ngn)) return json({error:"Promotion payment does not match an eligible campaign."},409,cors);
  const now=new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare("UPDATE audio_promo_payments SET status='paid',paid_at=COALESCE(paid_at,?),provider_payload=?,updated_at=? WHERE id=? AND status='pending'").bind(now,JSON.stringify({transaction_id:data.id,channel:data.channel}),now,payment.id),
    env.DB.prepare("UPDATE audio_promo_campaigns SET status='pending_review',updated_at=? WHERE id=? AND status='pending_payment'").bind(now,payment.campaign_id)
  ]);
  const confirmed=await env.DB.prepare("SELECT status FROM audio_promo_payments WHERE id=? LIMIT 1").bind(payment.id).first();
  if(confirmed?.status!=="paid") return json({error:"Payment confirmation could not be saved. Please retry verification."},503,cors);
  return json({ok:true,paid:true,campaign_id:payment.campaign_id,status:"pending_review"},200,cors);
}

async function publicAudioPromoFeedRoute(request,env) {
  const cors=corsHeaders(request,env);
  if(request.method!=="GET") return json({error:"Method not allowed"},405,cors);
  const costPerListen=Number(env.AUDIO_PROMO_COST_PER_COMPLETED_LISTEN_NGN ?? 50);
  if(!Number.isSafeInteger(costPerListen)||costPerListen<1) return json({ok:true,promotions:[],unavailable_reason:"Audio promotion completed-listen pricing is not configured."},200,cors);
  const now=new Date().toISOString();
  const rows=await env.DB.prepare("SELECT c.id,c.title,c.song_id,c.intro_audio_key,c.hook_start_seconds,c.hook_end_seconds,c.hook_duration_seconds,c.artist_id,a.artist_name,s.title AS song_title,s.audio_url FROM audio_promo_campaigns c JOIN artists a ON a.id=c.artist_id JOIN songs s ON s.id=c.song_id WHERE c.status='active' AND (c.starts_at IS NULL OR c.starts_at<=?) AND (c.ends_at IS NULL OR c.ends_at>?) AND c.budget_ngn-c.spent_ngn>=? ORDER BY RANDOM() LIMIT 8").bind(now,now,costPerListen).all();
  const items=(rows.results||[]).map(row=>({...row,intro_audio_url:"/api/public/audio-promotions/audio/"+encodeURIComponent(row.id)}));
  return json({ok:true,promotions:items},200,cors);
}
async function audioPromoEventRoute(request,env) {
  const cors=corsHeaders(request,env);
  if(request.method!=="POST") return json({error:"Method not allowed"},405,cors);
  const body=await readJson(request),campaignId=cleanText(body?.campaign_id,64,true);
  const type=["impression","intro_started","hook_completed","completed","click"].includes(body?.event_type)?body.event_type:"";
  if(!campaignId||!type) return json({error:"Invalid promotion event."},400,cors);
  const costPerListen=Number(env.AUDIO_PROMO_COST_PER_COMPLETED_LISTEN_NGN ?? 50);
  if(type==="completed"&&(!Number.isSafeInteger(costPerListen)||costPerListen<1)) return json({error:"Audio promotion completed-listen pricing is not configured."},503,cors);
  const visitor=await adVisitorHash(request,campaignId);
  const since=new Date(Date.now()-(type==="impression"?24:type==="intro_started"?10/3600:1)*60*60*1000).toISOString();
  const eventId=crypto.randomUUID(),now=new Date().toISOString();
  let recorded=false;
  if(type==="completed"){
    const playbackId=cleanText(body?.playback_id,64,true);
    if(!playbackId) return json({error:"A valid playback session is required to confirm a completed listen."},400,cors);
    const campaign=await env.DB.prepare("SELECT hook_duration_seconds FROM audio_promo_campaigns WHERE id=? AND status='active' AND budget_ngn-spent_ngn>=? LIMIT 1").bind(campaignId,costPerListen).first();
    if(!campaign) return json({ok:true,recorded:false},200,cors);
    const minStartedAt=new Date(Date.now()-Math.max(5,Number(campaign.hook_duration_seconds)||5)*1000).toISOString();
    const maxStartedAt=new Date(Date.now()-15*60*1000).toISOString();
    const results=await env.DB.batch([
      env.DB.prepare("INSERT INTO audio_promo_events (id,campaign_id,event_type,visitor_hash,placement,created_at) SELECT ?,?,'completed',?,'music_player',? WHERE EXISTS (SELECT 1 FROM audio_promo_campaigns c JOIN audio_promo_events p ON p.id=? AND p.campaign_id=c.id AND p.event_type='intro_started' AND p.visitor_hash=? AND p.created_at>=? AND p.created_at<=? WHERE c.id=? AND c.status='active' AND c.budget_ngn-c.spent_ngn>=?) AND NOT EXISTS (SELECT 1 FROM audio_promo_events WHERE campaign_id=? AND event_type='completed' AND visitor_hash=? AND created_at>=?)")
        .bind(eventId,campaignId,visitor,now,playbackId,visitor,maxStartedAt,minStartedAt,campaignId,costPerListen,campaignId,visitor,since),
      env.DB.prepare("UPDATE audio_promo_campaigns SET spent_ngn=spent_ngn+?,status=CASE WHEN spent_ngn+?>=budget_ngn THEN 'paused' ELSE status END,updated_at=? WHERE id=? AND status='active' AND budget_ngn-spent_ngn>=? AND EXISTS (SELECT 1 FROM audio_promo_events WHERE id=? AND campaign_id=? AND event_type='completed')")
        .bind(costPerListen,costPerListen,now,campaignId,costPerListen,eventId,campaignId)
    ]);
    recorded=Number(results?.[0]?.meta?.changes||0)>0 && Number(results?.[1]?.meta?.changes||0)>0;
    if(!recorded) await env.DB.prepare("DELETE FROM audio_promo_events WHERE id=? AND campaign_id=? AND event_type='completed'").bind(eventId,campaignId).run();
  } else {
    const campaign=await env.DB.prepare("SELECT id FROM audio_promo_campaigns WHERE id=? AND status='active' AND spent_ngn<budget_ngn LIMIT 1").bind(campaignId).first();
    if(!campaign) return json({ok:true,recorded:false},200,cors);
    const result=await env.DB.prepare("INSERT INTO audio_promo_events (id,campaign_id,event_type,visitor_hash,placement,created_at) SELECT ?,?,?,?,'music_player',? WHERE NOT EXISTS (SELECT 1 FROM audio_promo_events WHERE campaign_id=? AND event_type=? AND visitor_hash=? AND created_at>=?)")
      .bind(eventId,campaignId,type,visitor,now,campaignId,type,visitor,since).run();
    recorded=Number(result?.meta?.changes||0)>0;
  }
  return json({ok:true,recorded,...(type==="intro_started"&&recorded?{playback_id:eventId}: {})},recorded?201:200,cors);
}

async function adminAudioPromoRoute(request,env,session,url) {
  const cors=corsHeaders(request,env);
  if(session?.role!=="admin") return json({error:"Admin access required"},403,cors);
  if(request.method==="GET") {
    const rows=await env.DB.prepare("SELECT c.*,a.artist_name,s.title AS song_title,(SELECT COUNT(*) FROM audio_promo_events e WHERE e.campaign_id=c.id AND e.event_type='impression') AS impressions,(SELECT COUNT(*) FROM audio_promo_events e WHERE e.campaign_id=c.id AND e.event_type='intro_started') AS intro_starts,(SELECT COUNT(*) FROM audio_promo_events e WHERE e.campaign_id=c.id AND e.event_type='completed') AS completed_listens,(SELECT COUNT(DISTINCT visitor_hash) FROM audio_promo_events e WHERE e.campaign_id=c.id AND e.event_type='completed') AS unique_listeners,(SELECT COUNT(*) FROM audio_promo_events e WHERE e.campaign_id=c.id AND e.event_type='click') AS clicks FROM audio_promo_campaigns c JOIN artists a ON a.id=c.artist_id JOIN songs s ON s.id=c.song_id WHERE c.status IN ('pending_payment','pending_review','approved','active','paused','rejected') ORDER BY c.created_at DESC LIMIT 150").all();
    return json({ok:true,campaigns:rows.results||[]},200,cors);
  }
  const match=/^\/api\/admin\/audio-promotions\/([0-9a-f-]{36})\/review$/i.exec(url.pathname);
  if(request.method!=="POST"||!match) return json({error:"Method not allowed"},405,cors);
  const body=await readJson(request),decision=body?.decision;
  if(!["approve","reject"].includes(decision)) return json({error:"Choose approve or reject."},400,cors);
  const campaign=await env.DB.prepare("SELECT id,status FROM audio_promo_campaigns WHERE id=? LIMIT 1").bind(match[1]).first();
  if(!campaign) return json({error:"Promotion not found."},404,cors);
  if(campaign.status!=="pending_review") return json({error:"Only paid promotions awaiting review can be reviewed."},409,cors);
  const paid=await env.DB.prepare("SELECT id FROM audio_promo_payments WHERE campaign_id=? AND status='paid' AND amount_ngn=(SELECT budget_ngn FROM audio_promo_campaigns WHERE id=?) LIMIT 1").bind(match[1],match[1]).first();
  if(!paid) return json({error:"Verified payment is required before approval."},409,cors);
  const status=decision==="approve"?"active":"rejected",note=cleanText(body?.review_note||"",500,false)||"",now=new Date().toISOString();
  await env.DB.prepare("UPDATE audio_promo_campaigns SET status=?,review_note=?,updated_at=? WHERE id=? AND status='pending_review'").bind(status,note,now,match[1]).run();
  return json({ok:true,campaign_id:match[1],status},200,cors);
}

async function videoUploadIntentRoute(request, env, userId) {
  const cors = corsHeaders(request, env);
  if (request.method !== "POST")
    return null;
  const artist = await env.DB.prepare(
    "SELECT id FROM artists WHERE user_id = ? AND suspended = 0 LIMIT 1"
  ).bind(userId).first();
  if (!artist)
    return json({ error: "Active artist account required" }, 403, cors);
  const body = await readJson(request);
  const purpose = body.purpose == null ? "video" : cleanText(body.purpose, 16, true);
  if (purpose === "audio") {
    if (body?.rights_confirmed !== true || body?.rights_statement_version !== "2026-12-21-v1") {
      return json({ error: "Confirm that you own or have permission to use this music before uploading." }, 400, cors);
    }
    const sub = await env.DB.prepare("SELECT status, expires_at FROM artist_pro_subscriptions WHERE user_id = ? LIMIT 1").bind(userId).first();
    if (!sub || sub.status !== "active" || Date.parse(sub.expires_at) <= Date.now()) {
      return json({ error: "An active Artist Pro subscription is required to upload music." }, 403, cors);
    }
  }
  if (purpose === "beat") {
    const sub = await env.DB.prepare("SELECT status, expires_at FROM artist_pro_subscriptions WHERE user_id = ? LIMIT 1").bind(userId).first();
    if (!sub || sub.status !== "active" || Date.parse(sub.expires_at) <= Date.now()) return json({ error: "An active Artist Pro subscription is required to upload marketplace beats during the launch promotion." }, 403, cors);
  }
  if (!["video", "thumbnail", "audio", "beat", "picture"].includes(purpose))
    return json({ error: "INVALID_PURPOSE" }, 400, cors);
  const filename = cleanText(body.filename, 180, true);
  const contentType = cleanText(body.contentType, 100, true).toLowerCase();
  const size = Number(body.size);
  const allowed = purpose === "video" ? VIDEO_TYPES : purpose === "audio" || purpose === "beat" ? AUDIO_TYPES : IMAGE_TYPES;
  const maxBytes = purpose === "video" ? MAX_VIDEO_BYTES : purpose === "audio" || purpose === "beat" ? MAX_AUDIO_BYTES : 10 * 1024 * 1024;
  if (!allowed.has(contentType))
    return json({ error: "UNSUPPORTED_CONTENT_TYPE" }, 415, cors);
  if (!Number.isSafeInteger(size) || size < 1 || size > maxBytes)
    return json({ error: "INVALID_FILE_SIZE" }, 413, cors);
  const defaultExtension = purpose === "audio" || purpose === "beat" ? "mp3" : purpose === "video" ? "mp4" : "jpg";
  const extension = (filename.includes(".") ? filename.split(".").pop() : defaultExtension).toLowerCase();
  const key = artist.id + "/" + (purpose === "video" ? "videos" : purpose === "audio" ? "audio" : purpose === "beat" ? "beats" : purpose === "picture" ? "pictures" : "thumbnails") + "/" + crypto.randomUUID() + "." + extension;
  try {
    const signed = await presignR2Put(env, key, contentType);
    return json(signed, 200, cors);
  } catch (error) {
    if (error?.message === "R2_NOT_CONFIGURED" || error?.message === "R2_PUBLIC_URL_NOT_CONFIGURED") {
      return json({ error: "R2 upload service is not configured" }, 503, cors);
    }
    throw error;
  }
}
__name(videoUploadIntentRoute, "videoUploadIntentRoute");
async function presignR2Object(env, objectKey, method, contentType = "", bucketOverride = "", expiresSeconds = 300) {
  const account = String(env.CLOUDFLARE_ACCOUNT_ID || "");
  const accessKey = String(env.R2_ACCESS_KEY_ID || "");
  const secret = String(env.R2_SECRET_ACCESS_KEY || "");
  const bucket = String(bucketOverride || env.R2_DISTRIBUTION_BUCKET || "");
  if (!/^[a-f0-9]{32}$/i.test(account) || !accessKey || !secret || !bucket) {
    throw new Error("DISTRIBUTION_R2_NOT_CONFIGURED");
  }
  const host = account + ".r2.cloudflarestorage.com";
  const path = "/" + awsEncode(bucket) + "/" + awsPath(objectKey);
  const now = /* @__PURE__ */ new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const scope = dateStamp + "/auto/s3/aws4_request";
  const params = new URLSearchParams({
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": accessKey + "/" + scope,
    "X-Amz-Date": amzDate,
    "X-Amz-Expires": String(Math.max(1, Math.min(604800, Math.floor(Number(expiresSeconds) || 300)))),
    "X-Amz-SignedHeaders": method === "PUT" ? "content-type;host" : "host"
  });
  const headers = method === "PUT" ? "content-type:" + contentType + "\nhost:" + host + "\n" : "host:" + host + "\n";
  const signedHeaders = method === "PUT" ? "content-type;host" : "host";
  const canonicalRequest = [method, path, awsQuery(params), headers, signedHeaders, "UNSIGNED-PAYLOAD"].join("\n");
  const encoder = new TextEncoder();
  const requestHash = hex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(canonicalRequest))));
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, requestHash].join("\n");
  const kDate = await hmacSha256(encoder.encode("AWS4" + secret), dateStamp);
  const kRegion = await hmacSha256(kDate, "auto");
  const kService = await hmacSha256(kRegion, "s3");
  const kSigning = await hmacSha256(kService, "aws4_request");
  const signature = hex(await hmacSha256(kSigning, stringToSign));
  return "https://" + host + path + "?" + awsQuery(params) + "&X-Amz-Signature=" + signature;
}
__name(presignR2Object, "presignR2Object");
async function distributionObjectExists(env, key) {
  const url = await presignR2Object(env, key, "HEAD");
  const response2 = await fetch(url, { method: "HEAD" });
  return response2.ok;
}
__name(distributionObjectExists, "distributionObjectExists");
function parseDistributionRow(row) {
  return {
    id: row.id,
    artist_name: row.artist_name,
    release_title: row.release_title,
    release_type: row.release_type,
    genre: row.genre,
    preferred_release_date: row.preferred_release_date,
    explicit_content: row.explicit_content,
    notes: row.notes,
    platforms: JSON.parse(row.platforms_json || "[]"),
    audio_files: JSON.parse(row.audio_files_json || "[]"),
    artwork_key: row.artwork_key,
    status: row.status,
    quote_amount_minor: row.quote_amount_minor,
    quote_currency: row.quote_currency,
    admin_note: row.admin_note,
    created_at: row.created_at,
    updated_at: row.updated_at,
    paid_at: row.paid_at,
    portal_transfer_status: "not_configured"
  };
}
__name(parseDistributionRow, "parseDistributionRow");
async function mediaUploadProxyRoute(request, env, userId, url) {
  const cors = corsHeaders(request, env);
  if (request.method !== "POST")
    return json({ error: "Method not allowed" }, 405, cors);
  const purpose = cleanText(url.searchParams.get("purpose"), 24, true);
  const filename = cleanText(url.searchParams.get("filename"), 180, true);
  const contentType = cleanText(request.headers.get("Content-Type"), 100, true).toLowerCase();
  if (!["audio", "beat", "beat-master", "thumbnail", "picture", "video", "community-picture", "community-video", "advertising-video", "advertising-thumbnail", "private-message-picture"].includes(purpose))
    return json({ error: "INVALID_PURPOSE" }, 400, cors);
  const communityUpload = purpose === "community-picture" || purpose === "community-video";
  const advertisingUpload = purpose === "advertising-video" || purpose === "advertising-thumbnail";
  const privateMessageUpload = purpose === "private-message-picture";
  const privateRoomId = cleanText(url.searchParams.get("room_id"), 36, true);
  if (privateMessageUpload) {
    if (!/^[0-9a-f-]{36}$/i.test(privateRoomId)) return json({ error: "PRIVATE_MESSAGE_ROOM_REQUIRED" }, 400, cors);
    const room = await env.DB.prepare("SELECT id FROM live_private_message_rooms WHERE id=? AND status='open' AND (artist_user_id=? OR audience_user_id=?) LIMIT 1").bind(privateRoomId,userId,userId).first();
    if (!room) return json({ error: "Private conversation not found." }, 403, cors);
  }
  const artist = communityUpload || advertisingUpload || privateMessageUpload ? null : await env.DB.prepare(
    "SELECT id FROM artists WHERE user_id = ? AND suspended = 0 LIMIT 1"
  ).bind(userId).first();
  if (!communityUpload && !advertisingUpload && !privateMessageUpload && !artist)
    return json({ error: "Active artist account required" }, 403, cors);
  if (purpose === "audio") {
    if (request.headers.get("X-ALU-Rights-Confirmed") !== "true" || request.headers.get("X-ALU-Rights-Statement-Version") !== "2026-12-21-v1") {
      return json({ error: "Confirm that you own or have permission to use this music before uploading." }, 400, cors);
    }
    const sub = await env.DB.prepare("SELECT status, expires_at FROM artist_pro_subscriptions WHERE user_id = ? LIMIT 1").bind(userId).first();
    if (!sub || sub.status !== "active" || Date.parse(sub.expires_at) <= Date.now()) {
      return json({ error: "An active Artist Pro subscription is required to upload music." }, 403, cors);
    }
  }
  if (purpose === "beat" || purpose === "beat-master") {
    const sub = await env.DB.prepare("SELECT status, expires_at FROM artist_pro_subscriptions WHERE user_id = ? LIMIT 1").bind(userId).first();
    if (!sub || sub.status !== "active" || Date.parse(sub.expires_at) <= Date.now()) return json({ error: "An active Artist Pro subscription is required to upload marketplace beats during the launch promotion." }, 403, cors);
  }
  const allowed = purpose === "audio" || purpose === "beat" || purpose === "beat-master" ? AUDIO_TYPES : purpose === "video" || purpose === "community-video" || purpose === "advertising-video" ? VIDEO_TYPES : IMAGE_TYPES;
  if (!allowed.has(contentType))
    return json({ error: "UNSUPPORTED_CONTENT_TYPE" }, 415, cors);
  const declaredSizeHeader = request.headers.get("Content-Length");
  const declaredSize = declaredSizeHeader === null ? null : Number(declaredSizeHeader);
  const maxBytes = privateMessageUpload ? 4 * 1024 * 1024 : purpose === "audio" || purpose === "beat" || purpose === "beat-master" ? MAX_AUDIO_BYTES : purpose === "community-video" ? 50 * 1024 * 1024 : purpose === "video" || purpose === "advertising-video" ? MAX_VIDEO_BYTES : 10 * 1024 * 1024;
  if (declaredSize !== null && (!Number.isSafeInteger(declaredSize) || declaredSize < 1 || declaredSize > maxBytes))
    return json({ error: "INVALID_FILE_SIZE" }, 413, cors);
  const defaultExtension = purpose === "audio" || purpose === "beat-master" || purpose === "beat" ? "mp3" : purpose === "video" || purpose === "advertising-video" ? "mp4" : "jpg";
  const extension = (filename.includes(".") ? filename.split(".").pop() : defaultExtension).toLowerCase();
  const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120);
  const privateMaster = purpose === "beat-master";
  const folder = privateMessageUpload ? "private-messages/" + privateRoomId + "/" + userId : communityUpload ? "community/" + userId : advertisingUpload ? "advertising/" + userId : purpose === "audio" ? "audio" : privateMaster ? "beats-private" : purpose === "beat" ? "beats" : purpose === "thumbnail" ? "thumbnails" : purpose === "picture" ? "pictures" : "videos";
  const key = (communityUpload || advertisingUpload || privateMessageUpload ? "" : artist.id + "/") + folder + "/" + crypto.randomUUID() + "-" + (safeName || ("upload." + extension));
  try {
    const targetBucket = privateMaster || privateMessageUpload ? env.MARKETPLACE_BUCKET : env.MEDIA_BUCKET;
    if (!targetBucket || typeof targetBucket.put !== "function")
      throw new Error(privateMaster ? "MARKETPLACE_PRIVATE_BUCKET_NOT_CONFIGURED" : "R2_BINDING_NOT_CONFIGURED");
    const configuredPublicBase = String(env.R2_PUBLIC_BASE_URL || "");
    const publicBase = configuredPublicBase.endsWith("/") ? configuredPublicBase.slice(0, -1) : configuredPublicBase;
    if (!privateMaster && !privateMessageUpload && !publicBase.startsWith("https://"))
      throw new Error("R2_PUBLIC_URL_NOT_CONFIGURED");
    if (!request.body) throw new Error("UPLOAD_BODY_MISSING");
    let uploadBody;
    if (declaredSize === null) {
      // Mobile browsers may omit Content-Length for File uploads. Buffer these bounded
      // unknown-length uploads so R2 receives a concrete byte array and we can verify size.
      const bytes = await request.arrayBuffer();
      if (bytes.byteLength < 1) throw new Error("UPLOAD_BODY_EMPTY");
      if (bytes.byteLength > maxBytes) throw new Error("UPLOAD_TOO_LARGE");
      uploadBody = bytes;
    } else {
      if (!request.body) throw new Error("UPLOAD_BODY_MISSING");
      uploadBody = request.body;
    }
    await targetBucket.put(key, uploadBody, { httpMetadata: { contentType } });
    if (privateMaster || privateMessageUpload) return json({ remote: true, path: key, private: true, contentType }, 200, cors);
    const publicUrl = publicBase + "/" + key.split("/").map(awsEncode).join("/");
    return json({ remote: true, path: key, url: publicUrl, contentType }, 200, cors);
  } catch (error) {
    console.error("R2_MEDIA_UPLOAD_ERROR", error);
    return json({ error: "Cloudflare could not store this file securely." }, 502, cors);
  }
}
__name(mediaUploadProxyRoute, "mediaUploadProxyRoute");
async function distributionUploadIntentRoute(request, env, session) {
  const cors = corsHeaders(request, env);
  if (request.method !== "POST")
    return json({ error: "Method not allowed" }, 405, cors);
  const body = await readJson(request);
  const requestId = cleanText(body.request_id, 64, true);
  const purpose = cleanText(body.purpose, 16, true);
  const filename = cleanText(body.filename, 180, true);
  const contentType = cleanText(body.contentType, 100, true).toLowerCase();
  const size = Number(body.size);
  if (!/^[0-9a-f-]{36}$/i.test(requestId) || !["audio", "artwork"].includes(purpose)) {
    return json({ error: "INVALID_UPLOAD_REQUEST" }, 400, cors);
  }
  const owned = await env.DB.prepare(
    "SELECT id FROM music_distribution_requests WHERE id = ? AND user_id = ? AND status = 'draft' LIMIT 1"
  ).bind(requestId, session.user_id).first();
  if (!owned)
    return json({ error: "Distribution draft not found" }, 404, cors);
  const allowed = purpose === "audio" ? AUDIO_TYPES : IMAGE_TYPES;
  const maxBytes = purpose === "audio" ? 250 * 1024 * 1024 : 15 * 1024 * 1024;
  if (!allowed.has(contentType) || !Number.isSafeInteger(size) || size < 1 || size > maxBytes) {
    return json({ error: "UNSUPPORTED_FILE_OR_SIZE" }, 415, cors);
  }
  const extension = (filename.match(/\\.([a-z0-9]{1,8})$/i)?.[1] || (purpose === "audio" ? "mp3" : "jpg")).toLowerCase();
  const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120);
  const objectName = /\\.[a-z0-9]{1,8}$/i.test(safeName) ? safeName : safeName + "." + extension;
  const objectKey = session.user_id + "/" + requestId + "/" + purpose + "/" + crypto.randomUUID() + "-" + objectName;
  try {
    const uploadUrl = await presignR2Object(env, objectKey, "PUT", contentType);
    return json({ uploadUrl, objectKey, contentType, expiresIn: 300 }, 200, cors);
  } catch (error) {
    return json({ error: error?.message === "DISTRIBUTION_R2_NOT_CONFIGURED" ? "Private music distribution storage is not configured." : "Could not prepare secure upload." }, 503, cors);
  }
}
__name(distributionUploadIntentRoute, "distributionUploadIntentRoute");
async function verifyDistributionPayment(env, userId, reference) {
  if (!env.PAYSTACK_SECRET_KEY)
    throw new Error("Paystack is not configured.");
  const payment = await env.DB.prepare(
    "SELECT request_id, amount_ngn, currency, status FROM music_distribution_payments WHERE reference = ? AND user_id = ? LIMIT 1"
  ).bind(reference, userId).first();
  if (!payment)
    throw new Error("Distribution payment reference not found.");
  if (payment.status !== "paid") {
    const response2 = await fetch("https://api.paystack.co/transaction/verify/" + encodeURIComponent(reference), {
      headers: { Authorization: "Bearer " + env.PAYSTACK_SECRET_KEY }
    });
    const result = await response2.json().catch(() => ({}));
    if (!response2.ok || result.status !== true || result.data?.status !== "success" || Number(result.data?.amount) !== Math.round(Number(payment.amount_ngn) * 100) || String(result.data?.currency) !== String(payment.currency)) {
      throw new Error("Paystack has not confirmed this distribution payment.");
    }
    const paidAt = (/* @__PURE__ */ new Date()).toISOString();
    await env.DB.batch([
      env.DB.prepare("UPDATE music_distribution_payments SET status = 'paid', paid_at = COALESCE(paid_at, ?) WHERE reference = ?").bind(paidAt, reference),
      env.DB.prepare("UPDATE music_distribution_requests SET status = 'paid', paid_at = COALESCE(paid_at, ?), updated_at = ? WHERE id = ? AND user_id = ? AND status = 'quoted'").bind(paidAt, paidAt, payment.request_id, userId)
    ]);
  }
  return { ok: true, paid: true, reference, request_id: payment.request_id };
}
__name(verifyDistributionPayment, "verifyDistributionPayment");
async function musicDistributionRoute(request, env, session, url, admin = false) {
  const cors = corsHeaders(request, env);
  if (request.method !== "POST")
    return json({ error: "Method not allowed" }, 405, cors);
  const body = await readJson(request);
  const operation = cleanText(body.operation, 32, true);
  const isAdmin = session.role === "admin";
  if (operation === "admin_list" || operation === "quote" || operation === "set_status") {
    if (!isAdmin)
      return json({ error: "Admin access required" }, 403, cors);
  }
  if (operation === "create_draft") {
    const artist = await env.DB.prepare(
      "SELECT id, artist_name FROM artists WHERE user_id = ? AND suspended = 0 LIMIT 1"
    ).bind(session.user_id).first();
    if (!artist)
      return json({ error: "Active artist account required" }, 403, cors);
    const credentials = await env.DB.prepare(
      "SELECT email_verified_at FROM app_credentials WHERE user_id = ? LIMIT 1"
    ).bind(session.user_id).first();
    if (!credentials?.email_verified_at)
      return json({ error: "Verify your member email before submitting a release." }, 403, cors);
    const artistName = cleanText(body.artist_name || artist.artist_name, 100, true);
    const releaseTitle = cleanText(body.release_title, 160, true);
    const releaseType = cleanText(body.release_type || "Single", 16, true);
    const genre = cleanText(body.genre || "Afrobeats", 80, true);
    if (!["Single", "EP", "Album"].includes(releaseType))
      return json({ error: "Invalid release type" }, 400, cors);
    const platforms = Array.isArray(body.platforms) ? body.platforms.map((x) => cleanText(x, 60, true)).filter(Boolean).slice(0, 20) : [];
    if (!platforms.length)
      return json({ error: "Choose at least one streaming platform." }, 400, cors);
    if (body.rights_confirmed !== true)
      return json({ error: "Confirm that you own or control the rights to this release." }, 400, cors);
    const now = (/* @__PURE__ */ new Date()).toISOString();
    let requestId = cleanText(body.request_id, 64);
    if (requestId) {
      const existing = await env.DB.prepare(
        "SELECT id FROM music_distribution_requests WHERE id = ? AND user_id = ? AND status = 'draft' LIMIT 1"
      ).bind(requestId, session.user_id).first();
      if (!existing)
        requestId = null;
    }
    if (requestId) {
      await env.DB.prepare(
        "UPDATE music_distribution_requests SET artist_name = ?, release_title = ?, release_type = ?, genre = ?, preferred_release_date = ?, explicit_content = ?, notes = ?, platforms_json = ?, updated_at = ? WHERE id = ? AND user_id = ? AND status = 'draft'"
      ).bind(artistName, releaseTitle, releaseType, genre, cleanText(body.preferred_release_date, 20), cleanText(body.explicit_content || "No", 8), cleanText(body.notes, 2e3), JSON.stringify(platforms), now, requestId, session.user_id).run();
    } else {
      requestId = crypto.randomUUID();
      await env.DB.prepare(
        "INSERT INTO music_distribution_requests (id, user_id, artist_id, artist_name, release_title, release_type, genre, preferred_release_date, explicit_content, notes, platforms_json, audio_files_json, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', 'draft', ?, ?)"
      ).bind(requestId, session.user_id, artist.id, artistName, releaseTitle, releaseType, genre, cleanText(body.preferred_release_date, 20), cleanText(body.explicit_content || "No", 8), cleanText(body.notes, 2e3), JSON.stringify(platforms), now, now).run();
    }
    const row = await env.DB.prepare("SELECT * FROM music_distribution_requests WHERE id = ? AND user_id = ? LIMIT 1").bind(requestId, session.user_id).first();
    return json({ ok: true, request: parseDistributionRow(row) }, 200, cors);
  }
  if (operation === "list_mine") {
    const rows = await env.DB.prepare(
      "SELECT * FROM music_distribution_requests WHERE user_id = ? ORDER BY created_at DESC LIMIT 50"
    ).bind(session.user_id).all();
    return json({ ok: true, requests: (rows.results || []).map(parseDistributionRow) }, 200, cors);
  }
  if (operation === "submit") {
    const requestId = cleanText(body.request_id, 64, true);
    const row = await env.DB.prepare(
      "SELECT * FROM music_distribution_requests WHERE id = ? AND user_id = ? AND status = 'draft' LIMIT 1"
    ).bind(requestId, session.user_id).first();
    if (!row)
      return json({ error: "Distribution draft not found or already submitted." }, 404, cors);
    const audioFiles = Array.isArray(body.audio_files) ? body.audio_files : [];
    const artworkKey = cleanText(body.artwork_key, 512, true);
    if (row.release_type === "Single" && audioFiles.length !== 1 || ["EP", "Album"].includes(row.release_type) && audioFiles.length < 2 || audioFiles.length > 30) {
      return json({ error: "The number of audio masters does not match the selected release type." }, 400, cors);
    }
    const expectedPrefix = session.user_id + "/" + requestId + "/";
    const validAudio = audioFiles.every((f) => typeof f?.path === "string" && f.path.startsWith(expectedPrefix + "audio/") && Number(f.size) > 0 && Number(f.size) <= 250 * 1024 * 1024 && AUDIO_TYPES.has(String(f.type || "").toLowerCase()));
    if (!validAudio || !artworkKey.startsWith(expectedPrefix + "artwork/")) {
      return json({ error: "Uploaded files do not belong to this distribution request." }, 400, cors);
    }
    try {
      const checks = await Promise.all([
        ...audioFiles.map((f) => distributionObjectExists(env, f.path)),
        distributionObjectExists(env, artworkKey)
      ]);
      if (checks.some((ok) => !ok))
        return json({ error: "One or more uploaded files are missing from secure storage. Upload them again." }, 400, cors);
    } catch (error) {
      return json({ error: "Could not verify private R2 uploads. Please retry." }, 503, cors);
    }
    const now = (/* @__PURE__ */ new Date()).toISOString();
    await env.DB.prepare(
      "UPDATE music_distribution_requests SET audio_files_json = ?, artwork_key = ?, status = 'submitted', updated_at = ? WHERE id = ? AND user_id = ? AND status = 'draft'"
    ).bind(JSON.stringify(audioFiles), artworkKey, now, requestId, session.user_id).run();
    const updated = await env.DB.prepare("SELECT * FROM music_distribution_requests WHERE id = ? LIMIT 1").bind(requestId).first();
    return json({ ok: true, request: parseDistributionRow(updated) }, 200, cors);
  }
  if (operation === "checkout") {
    const requestId = cleanText(body.request_id, 64, true);
    const row = await env.DB.prepare(
      "SELECT id, status, quote_amount_minor FROM music_distribution_requests WHERE id = ? AND user_id = ? LIMIT 1"
    ).bind(requestId, session.user_id).first();
    if (!row || row.status !== "quoted" || !Number.isInteger(Number(row.quote_amount_minor)) || Number(row.quote_amount_minor) < 1e4) {
      return json({ error: "A valid admin quote is required before payment." }, 409, cors);
    }
    const credentials = await env.DB.prepare("SELECT email_normalized, email_verified_at FROM app_credentials WHERE user_id = ? LIMIT 1").bind(session.user_id).first();
    if (!credentials?.email_verified_at)
      return json({ error: "Verify your member email before payment." }, 403, cors);
    if (!env.PAYSTACK_SECRET_KEY)
      return json({ error: "Paystack is not configured. Payment is disabled." }, 503, cors);
    const amountNgn = Number(row.quote_amount_minor) / 100;
    const reference = "ALU-DIST-" + crypto.randomUUID();
    const now = (/* @__PURE__ */ new Date()).toISOString();
    await env.DB.prepare(
      "INSERT INTO music_distribution_payments (id, request_id, user_id, reference, amount_ngn, currency, status, created_at) VALUES (?, ?, ?, ?, ?, 'NGN', 'pending', ?)"
    ).bind(crypto.randomUUID(), requestId, session.user_id, reference, amountNgn, now).run();
    try {
      const checkout = await initializePaystack(env, {
        email: credentials.email_normalized,
        amountNgn,
        reference,
        metadata: { purpose: "music_distribution", request_id: requestId, user_id: session.user_id },
        returnUrl: body.return_url
      });
      return json({ ok: true, authorization_url: checkout.authorization_url, reference }, 200, cors);
    } catch (error) {
      await env.DB.prepare("UPDATE music_distribution_payments SET status = 'failed' WHERE reference = ?").bind(reference).run();
      return json({ error: String(error?.message || "Paystack checkout failed") }, 503, cors);
    }
  }
  if (operation === "verify_payment") {
    try {
      return json(await verifyDistributionPayment(env, session.user_id, cleanText(body.reference, 120, true)), 200, cors);
    } catch (error) {
      return json({ error: error?.message || "Payment verification failed" }, 409, cors);
    }
  }
  if (operation === "admin_list") {
    const rows = await env.DB.prepare(
      "SELECT r.*, c.email_normalized AS contact_email FROM music_distribution_requests r LEFT JOIN app_credentials c ON c.user_id = r.user_id ORDER BY r.created_at DESC LIMIT 100"
    ).all();
    const requests = [];
    for (const row of rows.results || []) {
      const item = parseDistributionRow(row);
      item.contact_email = row.contact_email || "";
      item.signed_files = {};
      for (const file of item.audio_files) {
        if (file?.path)
          item.signed_files[file.path] = await presignR2Object(env, file.path, "GET");
      }
      if (item.artwork_key)
        item.signed_files[item.artwork_key] = await presignR2Object(env, item.artwork_key, "GET");
      requests.push(item);
    }
    return json({ ok: true, requests }, 200, cors);
  }
  if (operation === "quote") {
    const requestId = cleanText(body.request_id, 64, true);
    const amount = Number(body.amount_ngn);
    if (!Number.isSafeInteger(amount) || amount < 100 || amount > 1e7)
      return json({ error: "Enter a valid distribution fee in naira." }, 400, cors);
    const note = cleanText(body.admin_note, 2e3);
    const result = await env.DB.prepare(
      "UPDATE music_distribution_requests SET status = 'quoted', quote_amount_minor = ?, quote_currency = 'NGN', admin_note = ?, updated_at = ? WHERE id = ? AND status IN ('submitted','quoted')"
    ).bind(amount * 100, note, (/* @__PURE__ */ new Date()).toISOString(), requestId).run();
    if (!result.meta?.changes)
      return json({ error: "Submitted distribution request not found." }, 404, cors);
    return json({ ok: true, id: requestId, status: "quoted" }, 200, cors);
  }
  if (operation === "set_status") {
    const requestId = cleanText(body.request_id, 64, true);
    const status = cleanText(body.status, 20, true);
    if (!["in_review", "approved", "rejected"].includes(status))
      return json({ error: "Invalid distribution review status." }, 400, cors);
    const result = await env.DB.prepare(
      "UPDATE music_distribution_requests SET status = ?, admin_note = ?, updated_at = ? WHERE id = ? AND status IN ('paid','in_review')"
    ).bind(status, cleanText(body.admin_note, 2e3), (/* @__PURE__ */ new Date()).toISOString(), requestId).run();
    if (!result.meta?.changes)
      return json({ error: "Paid distribution request not found." }, 404, cors);
    return json({ ok: true, id: requestId, status }, 200, cors);
  }
  return json({ error: "Unknown music distribution operation." }, 400, cors);
}
__name(musicDistributionRoute, "musicDistributionRoute");
async function revokeSessionFamily(env, familyId, now) {
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE app_session_families SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL"
    ).bind(now, familyId),
    env.DB.prepare(
      "UPDATE app_sessions SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL"
    ).bind(now, familyId)
  ]);
}
__name(revokeSessionFamily, "revokeSessionFamily");
async function refreshSession(request, env) {
  const cors = corsHeaders(request, env);
  const oldToken = bearer(request);
  if (!oldToken)
    return json({ error: "Bearer session required" }, 401, cors);
  const now = Math.floor(Date.now() / 1e3);
  const oldHash = await hashToken2(oldToken, env.SESSION_PEPPER);
  const newSessionToken = await newToken();
  const newHash = await hashToken2(newSessionToken, env.SESSION_PEPPER);
  const expiresAt = now + SESSION_TTL_SECONDS;
  const results = await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO app_sessions (token_hash, user_id, family_id, created_at, expires_at, revoked_at) SELECT ?, s.user_id, s.family_id, ?, ?, NULL FROM app_sessions s JOIN app_users u ON u.user_id = s.user_id JOIN app_session_families f ON f.family_id = s.family_id WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ? AND u.status = 'active' AND f.revoked_at IS NULL"
    ).bind(newHash, now, expiresAt, oldHash, now),
    env.DB.prepare(
      "UPDATE app_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?"
    ).bind(now, oldHash, now)
  ]);
  if (!results?.[0]?.meta || results[0].meta.changes !== 1) {
    const previous = await env.DB.prepare(
      "SELECT family_id, revoked_at FROM app_sessions WHERE token_hash = ? LIMIT 1"
    ).bind(oldHash).first();
    if (previous?.family_id && previous.revoked_at !== null) {
      await revokeSessionFamily(env, previous.family_id, now);
    }
    return json({ error: "Invalid or expired session" }, 401, cors);
  }
  return json({ token: newSessionToken, expiresAt }, 200, cors);
}
__name(refreshSession, "refreshSession");
async function createUserSession(env, userId) {
  const token = await newToken();
  const tokenHash = await hashToken2(token, env.SESSION_PEPPER);
  const now = Math.floor(Date.now() / 1e3);
  const expiresAt = now + SESSION_TTL_SECONDS;
  const familyId = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO app_session_families (family_id, user_id, created_at, revoked_at) VALUES (?, ?, ?, NULL)"
    ).bind(familyId, userId, now),
    env.DB.prepare(
      "INSERT INTO app_sessions (token_hash, user_id, family_id, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, NULL)"
    ).bind(tokenHash, userId, familyId, now, expiresAt)
  ]);
  return { userId, token, expiresAt };
}
__name(createUserSession, "createUserSession");
function validConfig(env) {
  return Boolean(env.DB && env.SESSION_PEPPER && String(env.SESSION_PEPPER).length >= 32);
}
__name(validConfig, "validConfig");
async function createAnonymous(env) {
  const userId = crypto.randomUUID();
  const token = await newToken();
  const tokenHash = await hashToken2(token, env.SESSION_PEPPER);
  const now = Math.floor(Date.now() / 1e3);
  const expires = now + SESSION_TTL_SECONDS;
  const familyId = crypto.randomUUID();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO app_users (user_id, is_anonymous, status, created_at, updated_at) VALUES (?, 1, 'active', ?, ?)"
    ).bind(userId, now, now),
    env.DB.prepare(
      "INSERT INTO app_session_families (family_id, user_id, created_at, revoked_at) VALUES (?, ?, ?, NULL)"
    ).bind(familyId, userId, now),
    env.DB.prepare(
      "INSERT INTO app_sessions (token_hash, user_id, family_id, created_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, NULL)"
    ).bind(tokenHash, userId, familyId, now, expires)
  ]);
  return { userId, token, expiresAt: expires };
}
__name(createAnonymous, "createAnonymous");
async function validateSession(request, env) {
  const token = bearer(request);
  if (!token)
    return null;
  const tokenHash = await hashToken2(token, env.SESSION_PEPPER);
  const now = Math.floor(Date.now() / 1e3);
  await env.DB.prepare(
    "UPDATE app_sessions SET expires_at = MIN(expires_at, created_at + ?) WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?"
  ).bind(SESSION_TTL_SECONDS, tokenHash, now).run();
  const row = await env.DB.prepare(
    "SELECT s.user_id, s.expires_at, c.email_normalized, c.email_verified_at, CASE WHEN EXISTS (SELECT 1 FROM platform_admins pa WHERE pa.user_id = s.user_id AND pa.active = 1) THEN 'admin' ELSE 'user' END AS role FROM app_sessions s JOIN app_users u ON u.user_id = s.user_id JOIN app_session_families f ON f.family_id = s.family_id LEFT JOIN app_credentials c ON c.user_id = s.user_id WHERE s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ? AND u.status = 'active' AND f.revoked_at IS NULL LIMIT 1"
  ).bind(tokenHash, now).first();
  if (!row)
    return null;
  const configuredOwner = String(env.OWNER_EMAIL || "").trim().toLowerCase();
  if (configuredOwner && row.email_verified_at && String(row.email_normalized || "").toLowerCase() === configuredOwner && row.role !== "admin") {
    await env.DB.prepare(
      "INSERT INTO platform_admins (user_id, active, created_at, created_by) VALUES (?, 1, ?, ?) ON CONFLICT(user_id) DO UPDATE SET active = 1"
    ).bind(row.user_id, (/* @__PURE__ */ new Date()).toISOString(), row.user_id).run();
    row.role = "admin";
  }
  return row;
}
__name(validateSession, "validateSession");

async function adminApkStorageRoute(request, env, url, cors) {
  const path = url.pathname;
  if (path === "/api/internal/admin-apk/upload" || path === "/api/internal/admin-apk/keystore") {
    const isKeystore = path.endsWith("/keystore");
    const allowedMethod = isKeystore ? (request.method === "GET" || request.method === "POST") : request.method === "POST";
    if (!allowedMethod) return json({ error: "Method not allowed" }, 405, new Headers());
    const supplied = bearer(request);
    const expected = String(env.ADMIN_APK_UPLOAD_TOKEN || "");
    if (!supplied || expected.length < 40) return json({ error: "Upload authorization unavailable" }, 503, new Headers());
    const encoder = new TextEncoder();
    const [suppliedHash, expectedHash] = await Promise.all([
      crypto.subtle.digest("SHA-256", encoder.encode(supplied)),
      crypto.subtle.digest("SHA-256", encoder.encode(expected))
    ]);
    const a = new Uint8Array(suppliedHash), b = new Uint8Array(expectedHash);
    let mismatch = 0;
    for (let i = 0; i < a.length; i++) mismatch |= a[i] ^ b[i];
    if (mismatch !== 0) return json({ error: "Unauthorized" }, 401, new Headers());
    if (!env.ADMIN_APK_BUCKET || typeof env.ADMIN_APK_BUCKET.get !== "function" || typeof env.ADMIN_APK_BUCKET.put !== "function") return json({ error: "Private APK storage is not configured" }, 503, new Headers());
    const objectKey = isKeystore ? "admin-control-room/signing/admin-release.p12" : "admin-control-room/latest.apk";
    if (isKeystore && request.method === "GET") {
      const object = await env.ADMIN_APK_BUCKET.get(objectKey);
      if (!object) return json({ error: "Permanent signing key has not been created yet" }, 404, new Headers());
      const headers = new Headers();
      headers.set("Content-Type", "application/octet-stream");
      headers.set("Cache-Control", "private, no-store, max-age=0");
      headers.set("X-Content-Type-Options", "nosniff");
      headers.set("Content-Length", String(object.size));
      return new Response(object.body, { status: 200, headers });
    }
    const maxBytes = isKeystore ? 1024 * 1024 : 50 * 1024 * 1024;
    const declaredLength = Number(request.headers.get("Content-Length") || 0);
    if (declaredLength > maxBytes) return json({ error: "Upload exceeds the allowed size" }, 413, new Headers());
    const bytes = await request.arrayBuffer();
    if (!bytes.byteLength || bytes.byteLength > maxBytes) return json({ error: "Invalid upload size" }, 400, new Headers());
    if (!isKeystore) {
      const magic = new Uint8Array(bytes.slice(0, 4));
      if (magic[0] !== 0x50 || magic[1] !== 0x4b) return json({ error: "Uploaded file is not an APK/ZIP package" }, 400, new Headers());
    }
    await env.ADMIN_APK_BUCKET.put(objectKey, bytes, {
      httpMetadata: { contentType: isKeystore ? "application/octet-stream" : "application/vnd.android.package-archive", cacheControl: "private, no-store" },
      customMetadata: isKeystore ? { purpose: "encrypted-android-release-keystore", uploadedAt: new Date().toISOString() } : { packageName: "com.artistlevelup.admin", uploadedAt: new Date().toISOString() }
    });
    return json({ ok: true, stored: true, bytes: bytes.byteLength }, 201, new Headers());
  }
  if (path === "/api/admin/android/apk") {
    if (request.method !== "GET" && request.method !== "HEAD") return json({ error: "Method not allowed" }, 405, cors);
    const session = await validateSession(request, env);
    const ownerEmail = String(env.OWNER_EMAIL || "").trim().toLowerCase();
    if (!session || session.role !== "admin" || !ownerEmail || !session.email_verified_at || String(session.email_normalized || "").toLowerCase() !== ownerEmail) {
      return json({ error: "Owner access required" }, 403, cors);
    }
    if (!env.ADMIN_APK_BUCKET || typeof env.ADMIN_APK_BUCKET.get !== "function") return json({ error: "Private APK storage is not configured" }, 503, cors);
    const object = await env.ADMIN_APK_BUCKET.get("admin-control-room/latest.apk");
    if (!object) return json({ error: "No private Admin APK has been published yet" }, 404, cors);
    const headers = new Headers(cors);
    object.writeHttpMetadata(headers);
    headers.set("Content-Type", "application/vnd.android.package-archive");
    headers.set("Content-Disposition", 'attachment; filename="Artist-Level-Up-Admin-Control-Room.apk"');
    headers.set("Cache-Control", "private, no-store, max-age=0");
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Content-Length", String(object.size));
    return new Response(request.method === "HEAD" ? null : object.body, { status: 200, headers });
  }
  return null;
}
__name(adminApkStorageRoute, "adminApkStorageRoute");


async function googleAdsOauthEncrypt(value, env) {
  const pepper = requirePepper(env);
  const rawKey = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("ALU-GOOGLE-ADS-OAUTH-V1:" + pepper));
  const key = await crypto.subtle.importKey("raw", rawKey, { name: "AES-GCM" }, false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(value));
  return base64url(iv) + "." + base64url(new Uint8Array(encrypted));
}
async function googleAdsOauthDecrypt(value, env) {
  const parts = String(value || "").split(".");
  if (parts.length !== 2) throw new Error("GOOGLE_ADS_TOKEN_INVALID");
  const decode = (part) => {
    const normalized = part.replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  };
  const pepper = requirePepper(env);
  const rawKey = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("ALU-GOOGLE-ADS-OAUTH-V1:" + pepper));
  const key = await crypto.subtle.importKey("raw", rawKey, { name: "AES-GCM" }, false, ["decrypt"]);
  const plain = await crypto.subtle.decrypt({ name: "AES-GCM", iv: decode(parts[0]) }, key, decode(parts[1]));
  return new TextDecoder().decode(plain);
}

async function googleAdsOauthRoute(request, env, url, cors, session) {
  const path = url.pathname;
  const redirectUri = "https://artistlevelup.com.ng/api/admin/google-ads/oauth/callback";
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) return json({ error: "GOOGLE_OAUTH_NOT_CONFIGURED" }, 503, cors);
  if (path === "/api/admin/google-ads/oauth/start" && request.method === "GET") {
    if (!session || session.role !== "admin") return json({ error: "Admin access required" }, 403, cors);
    const state = await newToken();
    const stateHash = await hashToken2(state, requirePepper(env));
    const now = Math.floor(Date.now() / 1000);
    await env.DB.prepare("INSERT INTO google_ads_oauth_states (state_hash, user_id, created_at, expires_at, consumed_at) VALUES (?, ?, ?, ?, NULL)").bind(stateHash, session.user_id, now, now + 600).run();
    const params = new URLSearchParams({ client_id: String(env.GOOGLE_CLIENT_ID), redirect_uri: redirectUri, response_type: "code", scope: "openid email https://www.googleapis.com/auth/adwords", access_type: "offline", prompt: "consent", include_granted_scopes: "true", state });
    return json({ authorization_url: "https://accounts.google.com/o/oauth2/v2/auth?" + params.toString(), redirect_uri: redirectUri }, 200, cors);
  }
  if (path === "/api/admin/google-ads/oauth/status" && request.method === "GET") {
    if (!session || session.role !== "admin") return json({ error: "Admin access required" }, 403, cors);
    const row = await env.DB.prepare("SELECT google_email, scope, status, created_at, updated_at FROM google_ads_oauth_connections WHERE connection_id = 'primary' LIMIT 1").first();
    return json({ connected: !!row && row.status === "connected", connection: row || null, redirect_uri: redirectUri }, 200, cors);
  }
  if (path === "/api/admin/google-ads/accounts" && request.method === "GET") {
    if (!session || session.role !== "admin") return json({ error: "Admin access required" }, 403, cors);
    try {
      const row = await env.DB.prepare("SELECT refresh_token_ciphertext, google_email, status FROM google_ads_oauth_connections WHERE connection_id = 'primary' LIMIT 1").first();
      if (!row || row.status !== "connected" || !row.refresh_token_ciphertext)
        return json({ connected: false, accounts: [], error: "Connect the Google Ads account first." }, 409, cors);
      const refreshToken = await googleAdsOauthDecrypt(row.refresh_token_ciphertext, env);
      const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: String(env.GOOGLE_CLIENT_ID),
          client_secret: String(env.GOOGLE_CLIENT_SECRET),
          refresh_token: refreshToken,
          grant_type: "refresh_token"
        })
      });
      const tokenData = await tokenResponse.json().catch(() => ({}));
      if (!tokenResponse.ok || !tokenData.access_token) {
        console.error("Google Ads access token refresh failed", tokenData.error || tokenResponse.status);
        return json({ connected: true, accounts: [], error: "Google Ads authorization needs to be reconnected." }, 502, cors);
      }
      const adsResponse = await fetch("https://googleads.googleapis.com/v26/customers:listAccessibleCustomers", {
        method: "GET",
        headers: { Authorization: "Bearer " + tokenData.access_token }
      });
      const adsData = await adsResponse.json().catch(() => ({}));
      if (!adsResponse.ok) {
        const apiError = adsData?.error?.status || adsData?.error?.message || "Google Ads API request failed.";
        console.error("Google Ads account discovery failed", adsResponse.status, apiError);
        return json({ connected: true, accounts: [], error: "Google Ads account check failed: " + String(apiError).slice(0, 180) }, 502, cors);
      }
      const accounts = Array.isArray(adsData.resourceNames) ? adsData.resourceNames.map((name) => ({
        customer_id: String(name).replace(/^customers\//, "")
      })) : [];
      return json({ connected: true, google_email: row.google_email, accounts, account_count: accounts.length, api_version: "v26" }, 200, cors);
    } catch (error) {
      console.error("Google Ads account verification failed", error);
      return json({ error: "Google Ads account verification could not be completed." }, 500, cors);
    }
  }
  if (path === "/api/admin/google-ads/customer-profile" && request.method === "GET") {
    if (!session || session.role !== "admin") return json({ error: "Admin access required" }, 403, cors);
    const customerId = String(url.searchParams.get("customer_id") || "").replace(/-/g, "");
    if (!/^\d{10}$/.test(customerId)) return json({ error: "A valid 10-digit customer_id is required." }, 400, cors);
    try {
      const row = await env.DB.prepare("SELECT refresh_token_ciphertext, google_email, status FROM google_ads_oauth_connections WHERE connection_id = 'primary' LIMIT 1").first();
      if (!row || row.status !== "connected" || !row.refresh_token_ciphertext)
        return json({ connected: false, error: "Google Ads account is not connected." }, 409, cors);
      const refreshToken = await googleAdsOauthDecrypt(row.refresh_token_ciphertext, env);
      const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: String(env.GOOGLE_CLIENT_ID),
          client_secret: String(env.GOOGLE_CLIENT_SECRET),
          refresh_token: refreshToken,
          grant_type: "refresh_token"
        })
      });
      const tokenData = await tokenResponse.json().catch(() => ({}));
      if (!tokenResponse.ok || !tokenData.access_token) {
        console.error("Google Ads profile token refresh failed", tokenData.error || tokenResponse.status);
        return json({ error: "Google Ads authorization could not be refreshed." }, 502, cors);
      }
      const adsResponse = await fetch("https://googleads.googleapis.com/v26/customers/" + customerId + "/googleAds:search", {
        method: "POST",
        headers: { Authorization: "Bearer " + tokenData.access_token, "Content-Type": "application/json" },
        body: JSON.stringify({ query: "SELECT customer.id, customer.descriptive_name, customer.currency_code, customer.time_zone, customer.manager, customer.test_account, customer.status FROM customer" })
      });
      const adsData = await adsResponse.json().catch(() => ({}));
      if (!adsResponse.ok) {
        const googleAdsFailure = Array.isArray(adsData?.error?.details) ? adsData.error.details.find((detail) => Array.isArray(detail?.errors) && detail.errors.length) : null;
        const googleAdsIssue = googleAdsFailure?.errors?.[0] || null;
        const googleAdsCode = googleAdsIssue?.errorCode ? Object.values(googleAdsIssue.errorCode).find(Boolean) : "";
        const googleAdsMessage = googleAdsIssue?.message || adsData?.error?.message || "Google Ads customer profile request failed.";
        console.error("Google Ads customer profile request failed", adsResponse.status, googleAdsCode || adsData?.error?.status, googleAdsMessage, googleAdsFailure?.requestId || "");
        return json({
          error: "Google Ads profile check failed: " + String(googleAdsCode || adsData?.error?.status || "API_ERROR") + " - " + String(googleAdsMessage).slice(0, 260),
          api_status: adsResponse.status,
          google_ads_error_code: googleAdsCode || null,
          google_ads_request_id: googleAdsFailure?.requestId || null
        }, 502, cors);
      }
      const customer = adsData?.results?.[0]?.customer;
      if (!customer) return json({ error: "Google Ads returned no customer profile for this account." }, 404, cors);
      return json({
        connected: true,
        google_email: row.google_email,
        customer: {
          customer_id: String(customer.id || customerId),
          descriptive_name: customer.descriptiveName || "",
          currency_code: customer.currencyCode || "",
          time_zone: customer.timeZone || "",
          manager: !!customer.manager,
          test_account: !!customer.testAccount,
          status: customer.status || "UNKNOWN"
        },
        read_only: true
      }, 200, cors);
    } catch (error) {
      console.error("Google Ads customer profile check failed", error);
      return json({ error: "Google Ads customer profile could not be retrieved." }, 500, cors);
    }
  }
  if (path === "/api/admin/google-ads/oauth/callback" && request.method === "GET") {
    const code = url.searchParams.get("code") || "";
    const state = url.searchParams.get("state") || "";
    if (url.searchParams.get("error")) return new Response("Google Ads connection was not authorized. Return to Artist Level Up.", { status: 400 });
    if (!code || !state) return new Response("Missing Google OAuth code or state.", { status: 400 });
    const stateHash = await hashToken2(state, requirePepper(env));
    const now = Math.floor(Date.now() / 1000);
    const pending = await env.DB.prepare("SELECT state_hash, user_id FROM google_ads_oauth_states WHERE state_hash = ? AND expires_at > ? AND consumed_at IS NULL LIMIT 1").bind(stateHash, now).first();
    if (!pending) return new Response("Google connection link expired. Return to Artist Level Up and try again.", { status: 400 });
    const consumed = await env.DB.prepare("UPDATE google_ads_oauth_states SET consumed_at = ? WHERE state_hash = ? AND consumed_at IS NULL").bind(now, stateHash).run();
    if (!consumed.meta || consumed.meta.changes !== 1) return new Response("Google connection link already used.", { status: 409 });
    const tokenResponse = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ code, client_id: String(env.GOOGLE_CLIENT_ID), client_secret: String(env.GOOGLE_CLIENT_SECRET), redirect_uri: redirectUri, grant_type: "authorization_code" }) });
    const tokenData = await tokenResponse.json().catch(() => ({}));
    if (!tokenResponse.ok || !tokenData.refresh_token) {
      console.error("Google Ads OAuth token exchange failed", tokenData.error || tokenResponse.status);
      return new Response("Google did not return a refresh token. Reconnect and approve access when prompted.", { status: 502 });
    }
    const profileResponse = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", { headers: { Authorization: "Bearer " + tokenData.access_token } });
    const profile = profileResponse.ok ? await profileResponse.json().catch(() => ({})) : {};
    const encrypted = await googleAdsOauthEncrypt(tokenData.refresh_token, env);
    const timestamp = new Date().toISOString();
    await env.DB.prepare("INSERT INTO google_ads_oauth_connections (connection_id, connected_by_user_id, google_email, refresh_token_ciphertext, scope, status, created_at, updated_at) VALUES ('primary', ?, ?, ?, ?, 'connected', ?, ?) ON CONFLICT(connection_id) DO UPDATE SET connected_by_user_id = excluded.connected_by_user_id, google_email = excluded.google_email, refresh_token_ciphertext = excluded.refresh_token_ciphertext, scope = excluded.scope, status = 'connected', updated_at = excluded.updated_at").bind(pending.user_id, String(profile.email || ""), encrypted, String(tokenData.scope || ""), timestamp, timestamp).run();
    return new Response("Google Ads account connected to Artist Level Up successfully. Return to the Admin Control Room.", { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
  }
  return null;
}

async function youtubeOauthEncrypt(value, env) {
  const pepper = requirePepper(env);
  const rawKey = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("ALU-YOUTUBE-OAUTH-V1:" + pepper));
  const key = await crypto.subtle.importKey("raw", rawKey, { name: "AES-GCM" }, false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(value));
  return base64url(iv) + "." + base64url(new Uint8Array(encrypted));
}
async function artistYoutubeOauthRoute(request, env, url, cors, session) {
  const path = url.pathname, redirectUri = "https://artistlevelup.com.ng/api/admin/google-ads/oauth/callback";
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) return json({ error: "GOOGLE_OAUTH_NOT_CONFIGURED" }, 503, cors);
  if (path === "/api/me/youtube/oauth/start" && request.method === "GET") {
    if (!session) return json({ error: "Invalid or expired session" }, 401, cors);
    const state = await newToken(), stateHash = await hashToken2(state, requirePepper(env)), now = Math.floor(Date.now() / 1000);
    await env.DB.prepare("INSERT INTO artist_youtube_oauth_states (state_hash, user_id, created_at, expires_at, consumed_at) VALUES (?, ?, ?, ?, NULL)").bind(stateHash, session.user_id, now, now + 600).run();
    const params = new URLSearchParams({ client_id: String(env.GOOGLE_CLIENT_ID), redirect_uri: redirectUri, response_type: "code", scope: "openid email https://www.googleapis.com/auth/youtube.readonly", access_type: "offline", prompt: "consent", include_granted_scopes: "true", state });
    return json({ authorization_url: "https://accounts.google.com/o/oauth2/v2/auth?" + params.toString(), redirect_uri: redirectUri }, 200, cors);
  }
  if (path === "/api/me/youtube/oauth/status" && request.method === "GET") {
    if (!session) return json({ error: "Invalid or expired session" }, 401, cors);
    const row = await env.DB.prepare("SELECT google_email, channel_id, channel_title, status, created_at, updated_at FROM artist_youtube_oauth_connections WHERE user_id = ? LIMIT 1").bind(session.user_id).first();
    return json({ connected: !!row && row.status === "connected", connection: row || null }, 200, cors);
  }
  if (path === "/api/me/youtube/oauth/disconnect" && request.method === "POST") {
    if (!session) return json({ error: "Invalid or expired session" }, 401, cors);
    await env.DB.prepare("UPDATE artist_youtube_oauth_connections SET status = 'revoked', refresh_token_ciphertext = '', updated_at = ? WHERE user_id = ?").bind(new Date().toISOString(), session.user_id).run();
    return json({ ok: true }, 200, cors);
  }
  if (path === "/api/me/youtube/oauth/callback" && request.method === "GET") {
    const code = url.searchParams.get("code") || "", state = url.searchParams.get("state") || "";
    if (url.searchParams.get("error")) return new Response("YouTube channel connection was not authorized. Return to Artist Level Up and try again.", { status: 400 });
    if (!code || !state) return new Response("Missing YouTube authorization code or state.", { status: 400 });
    const stateHash = await hashToken2(state, requirePepper(env)), now = Math.floor(Date.now() / 1000);
    const pending = await env.DB.prepare("SELECT state_hash, user_id FROM artist_youtube_oauth_states WHERE state_hash = ? AND expires_at > ? AND consumed_at IS NULL LIMIT 1").bind(stateHash, now).first();
    if (!pending) return new Response("Artist YouTube connection link expired. Return to Artist Level Up and try again.", { status: 400 });
    const consumed = await env.DB.prepare("UPDATE artist_youtube_oauth_states SET consumed_at = ? WHERE state_hash = ? AND consumed_at IS NULL").bind(now, stateHash).run();
    if (!consumed.meta || consumed.meta.changes !== 1) return new Response("Artist YouTube connection link already used.", { status: 409 });
    const tokenResponse = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ code, client_id: String(env.GOOGLE_CLIENT_ID), client_secret: String(env.GOOGLE_CLIENT_SECRET), redirect_uri: redirectUri, grant_type: "authorization_code" }) });
    const tokenData = await tokenResponse.json().catch(() => ({}));
    if (!tokenResponse.ok || !tokenData.refresh_token) return new Response("Google did not return a YouTube refresh token. Return to Artist Level Up and reconnect.", { status: 502 });
    const channelResponse = await fetch("https://www.googleapis.com/youtube/v3/channels?part=id,snippet&mine=true", { headers: { Authorization: "Bearer " + tokenData.access_token } });
    const channelData = await channelResponse.json().catch(() => ({})), channel = channelData.items && channelData.items[0];
    if (!channelResponse.ok || !channel) return new Response("We could not verify a YouTube channel for this Google account. Make sure the channel exists, then reconnect.", { status: 502 });
    const profileResponse = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", { headers: { Authorization: "Bearer " + tokenData.access_token } });
    const profile = profileResponse.ok ? await profileResponse.json().catch(() => ({})) : {};
    const encrypted = await youtubeOauthEncrypt(tokenData.refresh_token, env), timestamp = new Date().toISOString();
    await env.DB.prepare("INSERT INTO artist_youtube_oauth_connections (user_id, google_email, channel_id, channel_title, refresh_token_ciphertext, scope, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'connected', ?, ?) ON CONFLICT(user_id) DO UPDATE SET google_email = excluded.google_email, channel_id = excluded.channel_id, channel_title = excluded.channel_title, refresh_token_ciphertext = excluded.refresh_token_ciphertext, scope = excluded.scope, status = 'connected', updated_at = excluded.updated_at").bind(pending.user_id, String(profile.email || ""), String(channel.id), String(channel.snippet?.title || ""), encrypted, String(tokenData.scope || ""), timestamp, timestamp).run();
    return new Response(`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>YouTube connected - Artist Level Up</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#101116;color:#fff;font:16px Arial,sans-serif;padding:20px;box-sizing:border-box}.panel{width:min(100%,440px);box-sizing:border-box;background:#1b1c23;border:1px solid #5e4c16;border-radius:18px;padding:28px;text-align:center}.mark{font-size:42px}.muted{color:#b8b8c2;line-height:1.6}.btn{display:block;margin-top:22px;padding:15px 18px;border-radius:12px;background:#ffd21c;color:#111;text-decoration:none;font-weight:800}</style></head>
<body><main class="panel"><div class="mark">✓</div><h1>YouTube channel connected!</h1><p class="muted">Your YouTube channel is connected to your Artist Level Up account.</p><a class="btn" href="https://artistlevelup.com.ng/#promote">← Return to Artist Level Up Promotion</a></main></body></html>`, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
  }
  return null;
}

async function youtubeOauthRoute(request, env, url, cors, session) {
  const path = url.pathname, redirectUri = "https://artistlevelup.com.ng/api/admin/google-ads/oauth/callback";
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET) return json({ error: "GOOGLE_OAUTH_NOT_CONFIGURED" }, 503, cors);
  if (path === "/api/admin/youtube/oauth/start" && request.method === "GET") {
    if (!session || session.role !== "admin") return json({ error: "Admin access required" }, 403, cors);
    const state = await newToken(), stateHash = await hashToken2(state, requirePepper(env)), now = Math.floor(Date.now() / 1000);
    await env.DB.prepare("INSERT INTO youtube_oauth_states (state_hash, user_id, created_at, expires_at, consumed_at) VALUES (?, ?, ?, ?, NULL)").bind(stateHash, session.user_id, now, now + 600).run();
    const params = new URLSearchParams({ client_id: String(env.GOOGLE_CLIENT_ID), redirect_uri: redirectUri, response_type: "code", scope: "openid email https://www.googleapis.com/auth/youtube.readonly", access_type: "offline", prompt: "consent", include_granted_scopes: "true", state });
    return json({ authorization_url: "https://accounts.google.com/o/oauth2/v2/auth?" + params.toString(), redirect_uri: redirectUri }, 200, cors);
  }
  if (path === "/api/admin/youtube/oauth/status" && request.method === "GET") {
    if (!session || session.role !== "admin") return json({ error: "Admin access required" }, 403, cors);
    const row = await env.DB.prepare("SELECT google_email, channel_id, channel_title, scope, status, created_at, updated_at FROM youtube_oauth_connections WHERE connection_id = 'primary' LIMIT 1").first();
    return json({ connected: !!row && row.status === "connected", connection: row || null, redirect_uri: redirectUri }, 200, cors);
  }
  if (path === "/api/admin/youtube/oauth/callback" && request.method === "GET") {
    const code = url.searchParams.get("code") || "", state = url.searchParams.get("state") || "";
    if (url.searchParams.get("error")) return new Response("YouTube channel connection was not authorized. Return to the Admin Control Room.", { status: 400 });
    if (!code || !state) return new Response("Missing YouTube authorization code or state.", { status: 400 });
    const stateHash = await hashToken2(state, requirePepper(env)), now = Math.floor(Date.now() / 1000);
    const pending = await env.DB.prepare("SELECT state_hash, user_id FROM youtube_oauth_states WHERE state_hash = ? AND expires_at > ? AND consumed_at IS NULL LIMIT 1").bind(stateHash, now).first();
    if (!pending) return new Response("YouTube connection link expired. Return to the Admin Control Room and try again.", { status: 400 });
    const consumed = await env.DB.prepare("UPDATE youtube_oauth_states SET consumed_at = ? WHERE state_hash = ? AND consumed_at IS NULL").bind(now, stateHash).run();
    if (!consumed.meta || consumed.meta.changes !== 1) return new Response("YouTube connection link already used.", { status: 409 });
    const tokenResponse = await fetch("https://oauth2.googleapis.com/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ code, client_id: String(env.GOOGLE_CLIENT_ID), client_secret: String(env.GOOGLE_CLIENT_SECRET), redirect_uri: redirectUri, grant_type: "authorization_code" }) });
    const tokenData = await tokenResponse.json().catch(() => ({}));
    if (!tokenResponse.ok || !tokenData.refresh_token) return new Response("Google did not return a YouTube refresh token. Reconnect and approve access when prompted.", { status: 502 });
    const channelResponse = await fetch("https://www.googleapis.com/youtube/v3/channels?part=id,snippet&mine=true", { headers: { Authorization: "Bearer " + tokenData.access_token } });
    const channelData = await channelResponse.json().catch(() => ({})), channel = channelData.items && channelData.items[0];
    if (!channelResponse.ok) {
      const apiError = channelData.error || {}, apiDetail = Array.isArray(apiError.errors) ? apiError.errors[0] : null;
      const diagnostic = String(apiDetail?.reason || apiError.status || "YOUTUBE_API_ERROR") + ": " + String(apiError.message || "YouTube Data API request failed");
      return new Response("YouTube verification failed (HTTP " + channelResponse.status + "): " + diagnostic, { status: 502, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
    }
    if (!channel) return new Response("YouTube API responded successfully but returned no channel for this Google account (items: " + (Array.isArray(channelData.items) ? channelData.items.length : 0) + "). Check that the channel is created under this account, then reconnect.", { status: 502, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
    const profileResponse = await fetch("https://www.googleapis.com/oauth2/v2/userinfo", { headers: { Authorization: "Bearer " + tokenData.access_token } });
    const profile = profileResponse.ok ? await profileResponse.json().catch(() => ({})) : {};
    const encrypted = await youtubeOauthEncrypt(tokenData.refresh_token, env), timestamp = new Date().toISOString();
    await env.DB.prepare("INSERT INTO youtube_oauth_connections (connection_id, connected_by_user_id, google_email, channel_id, channel_title, refresh_token_ciphertext, scope, status, created_at, updated_at) VALUES ('primary', ?, ?, ?, ?, ?, ?, 'connected', ?, ?) ON CONFLICT(connection_id) DO UPDATE SET connected_by_user_id = excluded.connected_by_user_id, google_email = excluded.google_email, channel_id = excluded.channel_id, channel_title = excluded.channel_title, refresh_token_ciphertext = excluded.refresh_token_ciphertext, scope = excluded.scope, status = 'connected', updated_at = excluded.updated_at").bind(pending.user_id, String(profile.email || ""), String(channel.id), String(channel.snippet?.title || ""), encrypted, String(tokenData.scope || ""), timestamp, timestamp).run();
    return new Response("YouTube channel connected and verified successfully. Return to the Artist Level Up Admin Control Room.", { status: 200, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
  }
  return null;
}


async function verifyGoogleLoginIdToken(idToken, env) {
 const parts=String(idToken||"").split("."); if(parts.length!==3)return null;
 let header,claims; try{header=JSON.parse(new TextDecoder().decode(decode(parts[0])));claims=JSON.parse(new TextDecoder().decode(decode(parts[1])))}catch{return null}
 const now=Math.floor(Date.now()/1000),aud=claims.aud;
 const audOk=Array.isArray(aud)?aud.includes(String(env.GOOGLE_CLIENT_ID)):aud===String(env.GOOGLE_CLIENT_ID);
 if(header.alg!=="RS256"||!header.kid||!audOk||(Array.isArray(aud)&&claims.azp!==String(env.GOOGLE_CLIENT_ID))||
 !["accounts.google.com","https://accounts.google.com"].includes(claims.iss)||!Number.isFinite(Number(claims.exp))||
 Number(claims.exp)<=now||Number(claims.iat||0)>now+60||Number(claims.iat||0)<now-3600||typeof claims.nonce!=="string"||
 !(claims.email_verified===true||claims.email_verified==="true")||!validEmail(String(claims.email||""))||!String(claims.sub||""))return null;
 const response=await fetch("https://www.googleapis.com/oauth2/v3/certs");if(!response.ok)return null;
 const certs=await response.json(),jwk=(certs.keys||[]).find(x=>x.kid===header.kid&&x.kty==="RSA"&&x.use==="sig");if(!jwk)return null;
 try{const key=await crypto.subtle.importKey("jwk",jwk,{name:"RSASSA-PKCS1-v1_5",hash:"SHA-256"},false,["verify"]);
 const ok=await crypto.subtle.verify({name:"RSASSA-PKCS1-v1_5"},key,decode(parts[2]),new TextEncoder().encode(parts[0]+"."+parts[1]));return ok?claims:null}catch{return null}
}
async function googleLoginRoute(request,env,url,cors){
 const callback="/api/auth/google/callback",redirectUri="https://artistlevelup.com.ng"+callback;
 if(!env.GOOGLE_CLIENT_ID||!env.GOOGLE_CLIENT_SECRET)return json({error:"GOOGLE_OAUTH_NOT_CONFIGURED"},503,cors);
 if(url.pathname==="/auth/google/start"&&request.method==="GET"){
  const state=await newToken(),nonce=await newToken(),now=Math.floor(Date.now()/1000),pepper=requirePepper(env);
  const stateHash=await hashToken2(state,pepper),nonceHash=await hashToken2(nonce,pepper);
  await env.DB.prepare("DELETE FROM google_login_oauth_states WHERE expires_at < ? OR (consumed_at IS NOT NULL AND created_at < ?)").bind(now-600,now-86400).run();
  await env.DB.prepare("INSERT INTO google_login_oauth_states (state_hash,nonce_hash,created_at,expires_at,consumed_at) VALUES (?,?,?,?,NULL)").bind(stateHash,nonceHash,now,now+600).run();
  const params=new URLSearchParams({client_id:String(env.GOOGLE_CLIENT_ID),redirect_uri:redirectUri,response_type:"code",scope:"openid email profile",state,nonce,prompt:"select_account"});
  return json({authorization_url:"https://accounts.google.com/o/oauth2/v2/auth?"+params.toString(),redirect_uri:redirectUri},200,cors);
 }
 if(url.pathname!==callback||request.method!=="GET")return null;
 const fail=code=>new Response(null,{status:302,headers:{Location:"https://artistlevelup.com.ng/?google_error="+encodeURIComponent(code),"Cache-Control":"no-store"}});
 if(url.searchParams.get("error"))return fail("access_denied");
 const code=url.searchParams.get("code")||"",state=url.searchParams.get("state")||"";if(!code||!state)return fail("missing_code_or_state");
 const now=Math.floor(Date.now()/1000),pepper=requirePepper(env),stateHash=await hashToken2(state,pepper);
 const pending=await env.DB.prepare("SELECT state_hash,nonce_hash FROM google_login_oauth_states WHERE state_hash=? AND expires_at>? AND consumed_at IS NULL LIMIT 1").bind(stateHash,now).first();
 if(!pending)return fail("invalid_or_expired_state");
 const tokenResponse=await fetch("https://oauth2.googleapis.com/token",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({code,client_id:String(env.GOOGLE_CLIENT_ID),client_secret:String(env.GOOGLE_CLIENT_SECRET),redirect_uri:redirectUri,grant_type:"authorization_code"})});
 if(!tokenResponse.ok)return fail("token_exchange_failed");
 const tokenData=await tokenResponse.json(),claims=await verifyGoogleLoginIdToken(tokenData.id_token,env);
 if(!claims||await hashToken2(claims.nonce,pepper)!==pending.nonce_hash)return fail("google_identity_not_verified");
 const consumed=await env.DB.prepare("UPDATE google_login_oauth_states SET consumed_at=? WHERE state_hash=? AND consumed_at IS NULL AND expires_at>?").bind(now,stateHash,now).run();
 if(!consumed?.meta?.changes)return fail("state_already_used");
 let email=String(claims.email).trim().toLowerCase();const sub=String(claims.sub);
 const identity=await env.DB.prepare("SELECT user_id,email_normalized FROM google_login_identities WHERE google_sub=? LIMIT 1").bind(sub).first();
 let userId=identity?.user_id||"";
 if(userId){
  email=String(identity.email_normalized||email).toLowerCase();
  const active=await env.DB.prepare("SELECT user_id FROM app_users WHERE user_id=? AND status='active' AND is_anonymous=0 LIMIT 1").bind(userId).first();
  if(!active)return fail("account_unavailable");
 }else{
  const existing=await env.DB.prepare("SELECT c.user_id,u.status,u.is_anonymous FROM app_credentials c JOIN app_users u ON u.user_id=c.user_id WHERE c.email_normalized=? LIMIT 1").bind(email).first();
  if(existing){
   if(existing.status!=="active"||existing.is_anonymous!==0)return fail("account_unavailable");
   userId=existing.user_id;
   await env.DB.prepare("UPDATE app_credentials SET email_verified_at=COALESCE(email_verified_at,?) WHERE user_id=?").bind(now,userId).run();
  }else{
   userId=crypto.randomUUID();const salt=crypto.getRandomValues(new Uint8Array(16)),randomPassword=encode(crypto.getRandomValues(new Uint8Array(48)));
   const passwordHash=await derivePassword(randomPassword,salt);
   await env.DB.batch([
    env.DB.prepare("INSERT INTO app_users (user_id,is_anonymous,status,created_at,updated_at) VALUES (?,0,'active',?,?)").bind(userId,now,now),
    env.DB.prepare("INSERT INTO app_credentials (user_id,email_normalized,password_hash,password_salt,password_iterations,email_verified_at,password_changed_at) VALUES (?,?,?,?,?,?,?)").bind(userId,email,passwordHash,encode(salt),PASSWORD_ITERATIONS,now,now)
   ]);
  }
  await env.DB.prepare("INSERT INTO google_login_identities (google_sub,user_id,email_normalized,created_at) VALUES (?,?,?,?)").bind(sub,userId,email,now).run();
 }
 const session=await createUserSession(env,userId);
 return new Response(null,{status:302,headers:{Location:"https://artistlevelup.com.ng/#google_session="+encodeURIComponent(session.token)+"&google_email="+encodeURIComponent(email)+"&google_name="+encodeURIComponent(String(claims.name||"")),"Cache-Control":"no-store"}});
}


function b64urlBytes(value){const normalized=String(value||"").replace(/-/g,"+").replace(/_/g,"/");const binary=atob(normalized+"=".repeat((4-normalized.length%4)%4));return Uint8Array.from(binary,c=>c.charCodeAt(0));}
function concatBytes(){const arrays=[...arguments].map(x=>x instanceof Uint8Array?x:new Uint8Array(x));const out=new Uint8Array(arrays.reduce((n,x)=>n+x.length,0));let p=0;for(const a of arrays){out.set(a,p);p+=a.length;}return out;}
async function aluPushHmacSha256V101(keyBytes,data){const key=await crypto.subtle.importKey("raw",keyBytes,{name:"HMAC",hash:"SHA-256"},false,["sign"]);return new Uint8Array(await crypto.subtle.sign("HMAC",key,data));}
async function hkdfExpand(prk,info,length){let t=new Uint8Array(0),out=new Uint8Array(0),i=1;while(out.length<length){t=await aluPushHmacSha256V101(prk,concatBytes(t,info,new Uint8Array([i++])));out=concatBytes(out,t);}return out.slice(0,length);}
async function encryptWebPush(subscription, payload, env){
 const privateJwk=JSON.parse(String(env.VAPID_PRIVATE_JWK||""));
 const publicKey=b64urlBytes(env.VAPID_PUBLIC_KEY||"");
 if(!privateJwk.d||publicKey.length!==65)throw new Error("VAPID_KEYS_NOT_CONFIGURED");
 const endpoint=new URL(subscription.endpoint);
 const now=Math.floor(Date.now()/1000);
 const header=encode(new TextEncoder().encode(JSON.stringify({typ:"JWT",alg:"ES256"})));
 const claims=encode(new TextEncoder().encode(JSON.stringify({aud:endpoint.origin,exp:now+43200,sub:"mailto:support@artistlevelup.com.ng"})));
 const unsigned=header+"."+claims;
 const signingKey=await crypto.subtle.importKey("jwk",privateJwk,{name:"ECDSA",namedCurve:"P-256"},false,["sign"]);
 const signature=new Uint8Array(await crypto.subtle.sign({name:"ECDSA",hash:"SHA-256"},signingKey,new TextEncoder().encode(unsigned)));
 const authHeader="vapid t="+unsigned+"."+encode(signature)+", k="+encode(publicKey);
 const userPublic=b64urlBytes(subscription.keys.p256dh), authSecret=b64urlBytes(subscription.keys.auth);
 const peer=await crypto.subtle.importKey("raw",userPublic,{name:"ECDH",namedCurve:"P-256"},false,[]);
 const ephemeral=await crypto.subtle.generateKey({name:"ECDH",namedCurve:"P-256"},true,["deriveBits"]);
 const serverPublic=new Uint8Array(await crypto.subtle.exportKey("raw",ephemeral.publicKey));
 const shared=new Uint8Array(await crypto.subtle.deriveBits({name:"ECDH",public:peer},ephemeral.privateKey,256));
 const authPrk=await aluPushHmacSha256V101(authSecret,shared);
 const keyInfo=concatBytes(new TextEncoder().encode("WebPush: info\0"),userPublic,serverPublic);
 const ikm=await hkdfExpand(authPrk,keyInfo,32);
 const salt=crypto.getRandomValues(new Uint8Array(16));
 const prk=await aluPushHmacSha256V101(salt,ikm);
 const cek=await hkdfExpand(prk,new TextEncoder().encode("Content-Encoding: aes128gcm\0"),16);
 const nonce=await hkdfExpand(prk,new TextEncoder().encode("Content-Encoding: nonce\0"),12);
 const plaintext=concatBytes(new TextEncoder().encode(JSON.stringify(payload)),new Uint8Array([2]));
 const aes=await crypto.subtle.importKey("raw",cek,{name:"AES-GCM"},false,["encrypt"]);
 const ciphertext=new Uint8Array(await crypto.subtle.encrypt({name:"AES-GCM",iv:nonce,tagLength:128},aes,plaintext));
 const prefix=new Uint8Array(21);prefix.set(salt,0);new DataView(prefix.buffer).setUint32(16,4096,false);prefix[20]=serverPublic.length;
 return {body:concatBytes(prefix,serverPublic,ciphertext),authorization:authHeader};
}
async function sendPushToUser(env,userId,payload){
 if(!env.VAPID_PRIVATE_JWK||!env.VAPID_PUBLIC_KEY)return {sent:0,failed:0,error:"VAPID is not configured"};
 const rows=await env.DB.prepare("SELECT id, endpoint, subscription_json FROM push_subscriptions WHERE user_id = ?").bind(userId).all();
 const result={sent:0,failed:0,statuses:[]};
 for(const row of rows.results||[]){
  try{
   const subscription=JSON.parse(row.subscription_json);
   const encrypted=await encryptWebPush(subscription,payload,env);
   const response=await fetch(subscription.endpoint,{method:"POST",headers:{Authorization:encrypted.authorization,"Content-Encoding":"aes128gcm","Content-Type":"application/octet-stream","TTL":"2419200"},body:encrypted.body});
   result.statuses.push(response.status);
   if(response.ok)result.sent++;
   else result.failed++;
   if(response.status===404||response.status===410)await env.DB.prepare("DELETE FROM push_subscriptions WHERE id = ?").bind(row.id).run();
  }catch(error){result.failed++;console.error("Push delivery failed",error);}
 }
 return result;
}
async function pushRoute(request,env,session,url){
 if(url.pathname==="/api/push/public-key"&&request.method==="GET")return json({publicKey:String(env.VAPID_PUBLIC_KEY||"")},200,corsHeaders(request,env));
 if(!session)return json({error:"Invalid or expired session"},401,corsHeaders(request,env));
 if(url.pathname==="/api/me/push/status"&&request.method==="GET"){
  const row=await env.DB.prepare("SELECT COUNT(*) AS count FROM push_subscriptions WHERE user_id = ?").bind(session.user_id).first();
  return json({enabled:Number(row?.count||0)>0,subscriptions:Number(row?.count||0)},200,corsHeaders(request,env));
 }
 if(url.pathname==="/api/me/push/test"&&request.method==="POST"){
  if(session.role!=="admin")return json({error:"Admin access required"},403,corsHeaders(request,env));
  const row=await env.DB.prepare("SELECT COUNT(*) AS count FROM push_subscriptions WHERE user_id = ?").bind(session.user_id).first();
  if(!Number(row?.count||0))return json({error:"No phone subscription is registered for this account"},409,corsHeaders(request,env));
  const result=await sendPushToUser(env,session.user_id,{title:"Artist Level Up test alert",body:"Your phone push notifications are working. You can receive Artist Level Up alerts even when the app is closed.",url:"/#notifications",tag:"alu-push-self-test"});
  if(result.sent>0)return json({ok:true,sent:result.sent,failed:result.failed,statuses:result.statuses},200,corsHeaders(request,env));
  return json({ok:false,error:"The push provider did not accept the test alert.",failed:result.failed,statuses:result.statuses},502,corsHeaders(request,env));
 }
 if(url.pathname==="/api/me/push/subscribe"&&request.method==="POST"){
  const body=await readJson(request),sub=body?.subscription;
  if(!sub||typeof sub.endpoint!=="string"||!sub.endpoint.startsWith("https://")||!sub.keys?.p256dh||!sub.keys?.auth)return json({error:"Invalid push subscription"},400,corsHeaders(request,env));
  const id=crypto.randomUUID(),now=new Date().toISOString();
  await env.DB.prepare("INSERT INTO push_subscriptions (id,user_id,endpoint,subscription_json,created_at,updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(endpoint) DO UPDATE SET user_id=excluded.user_id,subscription_json=excluded.subscription_json,updated_at=excluded.updated_at").bind(id,session.user_id,sub.endpoint,JSON.stringify(sub),now,now).run();
  return json({ok:true},200,corsHeaders(request,env));
 }
 if(url.pathname==="/api/me/push/subscribe"&&request.method==="DELETE"){
  const body=await readJson(request),endpoint=String(body?.endpoint||"");
  if(endpoint)await env.DB.prepare("DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?").bind(session.user_id,endpoint).run();
  return json({ok:true},200,corsHeaders(request,env));
 }
 return null;
}


function liveB64(value) {
  return base64url(new TextEncoder().encode(JSON.stringify(value)));
}
async function createLiveKitAccessToken(env, userId, roomName, canPublish) {
  const apiKey = String(env.LIVEKIT_API_KEY || "");
  const apiSecret = String(env.LIVEKIT_API_SECRET || "");
  const serverUrl = String(env.LIVEKIT_URL || "");
  if (!apiKey || apiSecret.length < 24 || !/^wss:\/\//i.test(serverUrl)) {
    throw new Error("LIVEKIT_NOT_CONFIGURED");
  }
  const now = Math.floor(Date.now() / 1000);
  const header = liveB64({ alg: "HS256", typ: "JWT" });
  const payload = liveB64({
    iss: apiKey,
    sub: userId,
    nbf: now - 5,
    exp: now + 3600,
    video: {
      roomJoin: true,
      room: roomName,
      canPublish: !!canPublish,
      canSubscribe: true,
      canPublishData: false
    }
  });
  const unsigned = header + "." + payload;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(apiSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = new Uint8Array(await crypto.subtle.sign(
    "HMAC", key, new TextEncoder().encode(unsigned)
  ));
  return { token: unsigned + "." + base64url(signature), serverUrl };
}
async function livePayoutDestinationRoute(request, env, session, url) {
  const cors = corsHeaders(request, env);
  const path = url.pathname;
  if (path !== "/api/me/live/payout-destination" && path !== "/api/me/live/payout-request" && path !== "/api/me/live/payout-status" && path !== "/api/me/live/payout-banks" && path !== "/api/admin/live/payout-finalize") return null;
  if (!session) return json({error:"Authentication required."},401,cors);
  if (path === "/api/me/live/payout-banks") {
    if (request.method !== "GET") return json({error:"Method not allowed."},405,cors);
    const secret = String(env.PAYSTACK_SECRET_KEY||"");
    if (!secret) return json({error:"Paystack is not configured."},503,cors);
    let bankResponse, bankPayload;
    try {
      bankResponse = await fetch("https://api.paystack.co/bank?country=nigeria&perPage=200",{headers:{Authorization:"Bearer "+secret,"Accept":"application/json"}});
      bankPayload = await bankResponse.json().catch(()=>({}));
    } catch (error) {
      return json({error:"The bank list is temporarily unavailable."},502,cors);
    }
    if (!bankResponse.ok || bankPayload.status !== true || !Array.isArray(bankPayload.data)) return json({error:bankPayload.message||"Paystack could not load Nigerian banks."},502,cors);
    const banks = bankPayload.data.filter(item=>item && item.active!==false && item.code && item.name && (!item.type || item.type==="nuban"))
      .map(item=>({name:cleanText(item.name,100,true),code:String(item.code)})).filter(item=>item.name && item.code);
    return json({ok:true,banks},200,cors);
  }
  if (path === "/api/admin/live/payout-finalize") {
    if (request.method !== "POST") return json({error:"Method not allowed."},405,cors);
    if (session.role !== "admin") return json({error:"Admin access required."},403,cors);
    if (env.LIVE_PAYOUTS_ENABLED !== "true") return json({error:"LIVE payouts are not enabled."},503,cors);
    const secret = String(env.PAYSTACK_SECRET_KEY||"");
    if (!secret) return json({error:"Paystack is not configured."},503,cors);
    let body;
    try { body = await readJson(request); } catch { return json({error:"Invalid request body."},400,cors); }
    const reference = cleanText(body?.reference,120,true);
    const otp = String(body?.otp||"").trim();
    if (!reference || !/^\d{4,8}$/.test(otp)) return json({error:"Provide the payout reference and valid OTP."},400,cors);
    const payout = await env.DB.prepare(
      "SELECT id,beneficiary_type,amount_ngn,paystack_transfer_code,status FROM live_payout_requests WHERE reference=? LIMIT 1"
    ).bind(reference).first();
    if (!payout) return json({error:"Payout request not found."},404,cors);
    if (!payout.paystack_transfer_code) return json({error:"This payout has no transfer awaiting OTP approval."},409,cors);
    if (!["queued","processing"].includes(String(payout.status))) return json({error:"This payout is not awaiting approval."},409,cors);
    const otpAttemptNow = Math.floor(Date.now()/1000);
    if (!await rateAllowed(env,"live-payout-otp:"+session.user_id+":"+reference,otpAttemptNow)) {
      return json({error:"Too many OTP approval attempts. Wait 15 minutes before trying again."},429,cors);
    }
    let finalizeResponse, finalized;
    try {
      finalizeResponse = await fetch("https://api.paystack.co/transfer/finalize_transfer",{
        method:"POST",headers:{Authorization:"Bearer "+secret,"Content-Type":"application/json"},
        body:JSON.stringify({transfer_code:payout.paystack_transfer_code,otp})
      });
      finalized = await finalizeResponse.json().catch(()=>({}));
    } catch (error) {
      return json({ok:true,reference,status:payout.status,message:"Paystack approval response is pending. Earnings remain reserved; verify the payout status before retrying."},202,cors);
    }
    if (!finalizeResponse.ok || finalized.status !== true || !finalized.data) {
      return json({error:finalized.message||"Paystack could not finalize this transfer. Earnings remain reserved."},422,cors);
    }
    const transfer = finalized.data;
    if (String(transfer.reference||"") !== reference ||
        String(transfer.transfer_code||"") !== String(payout.paystack_transfer_code) ||
        Number(transfer.amount) !== Number(payout.amount_ngn)*100 ||
        String(transfer.currency||"") !== "NGN") {
      return json({error:"Paystack transfer details do not match this payout request. Earnings remain reserved."},409,cors);
    }
    const providerStatus = String(transfer.status||"pending").toLowerCase();
    const now = new Date().toISOString();
    const ledgerTable = payout.beneficiary_type==="artist" ? "live_artist_cash_ledger" : "live_listener_cash_ledger";
    if (providerStatus === "success") {
      await env.DB.batch([
        env.DB.prepare("UPDATE live_payout_requests SET status='success',completed_at=COALESCE(completed_at,?),updated_at=? WHERE id=? AND status IN ('queued','processing')").bind(now,now,payout.id),
        env.DB.prepare("UPDATE live_payout_ledger_claims SET status='settled',updated_at=? WHERE payout_request_id=? AND status='reserved'").bind(now,payout.id),
        env.DB.prepare("UPDATE "+ledgerTable+" SET status='withdrawn' WHERE id IN (SELECT ledger_row_id FROM live_payout_ledger_claims WHERE payout_request_id=?) AND status='pending'").bind(payout.id)
      ]);
    } else {
      await env.DB.prepare("UPDATE live_payout_requests SET status='processing',processed_at=COALESCE(processed_at,?),updated_at=? WHERE id=? AND status='queued'").bind(now,now,payout.id).run();
    }
    return json({ok:true,reference,status:providerStatus,message:providerStatus==="success"?"Paystack approved the transfer.":"Paystack accepted the OTP; the transfer is processing."},200,cors);
  }
  if (path === "/api/me/live/payout-status") {
    if (request.method !== "GET") return json({error:"Method not allowed."},405,cors);
    const reference = cleanText(url.searchParams.get("reference"),120,true);
    if (!reference) return json({error:"A payout reference is required."},400,cors);
    const payout = await env.DB.prepare(
      "SELECT id,beneficiary_type,amount_ngn,status,paystack_transfer_code FROM live_payout_requests WHERE user_id=? AND reference=? LIMIT 1"
    ).bind(session.user_id,reference).first();
    if (!payout) return json({error:"Payout request not found."},404,cors);
    if (["failed","reversed","cancelled"].includes(String(payout.status))) {
      return json({ok:true,reference,status:payout.status,amount_ngn:Number(payout.amount_ngn),message:"This payout already has a final status."},200,cors);
    }
    const secret = String(env.PAYSTACK_SECRET_KEY||"");
    if (!secret) return json({error:"Paystack is not configured."},503,cors);
    let verifyResponse, verified;
    try {
      verifyResponse = await fetch("https://api.paystack.co/transfer/verify/"+encodeURIComponent(reference),{
        headers:{Authorization:"Bearer "+secret,"Accept":"application/json"}
      });
      verified = await verifyResponse.json().catch(()=>({}));
    } catch (error) {
      return json({ok:true,reference,status:payout.status,provider_status:"unavailable",message:"Paystack status could not be checked. Your earnings remain reserved; check again later."},202,cors);
    }
    if (!verifyResponse.ok || verified.status !== true || !verified.data) {
      if (verifyResponse.status === 404) {
        return json({ok:true,reference,status:payout.status,provider_status:"not_found",message:"Paystack has not recorded this transfer yet. Your earnings remain reserved; check again later. Do not submit another payout."},200,cors);
      }
      return json({error:verified.message||"Paystack could not verify this payout yet."},502,cors);
    }
    const transfer = verified.data;
    if (String(transfer.reference||"") !== reference ||
        Number(transfer.amount) !== Number(payout.amount_ngn)*100 ||
        String(transfer.currency||"") !== "NGN") {
      return json({error:"Paystack transfer reference, amount or currency does not match this payout request."},409,cors);
    }
    const providerStatus = String(transfer.status||"").toLowerCase();
    const ledgerTable = payout.beneficiary_type==="artist" ? "live_artist_cash_ledger" : "live_listener_cash_ledger";
    const now = new Date().toISOString();
    const transferCode = transfer.transfer_code||null;
    const eventKey = "verify:"+reference+":"+providerStatus+":"+String(transferCode||"");
    const statements = [
      env.DB.prepare("INSERT OR IGNORE INTO live_payout_transfer_events (id,payout_request_id,event_key,event_type,payload_json,received_at) VALUES (?,?,?,?,?,?)")
        .bind(crypto.randomUUID(),payout.id,eventKey,"transfer.verify",JSON.stringify({reference,status:providerStatus,transfer_code:transferCode}),now)
    ];
    let nextStatus = payout.status;
    let message = "Paystack is still processing this transfer. Your earnings remain reserved.";
    if (providerStatus === "success") {
      nextStatus = "success";
      message = "Paystack confirms this payout was successful.";
      statements.push(
        env.DB.prepare("UPDATE live_payout_requests SET status='success',paystack_transfer_code=COALESCE(?,paystack_transfer_code),completed_at=COALESCE(completed_at,?),updated_at=? WHERE id=? AND status IN ('queued','processing')").bind(transferCode,now,now,payout.id),
        env.DB.prepare("UPDATE live_payout_ledger_claims SET status='settled',updated_at=? WHERE payout_request_id=? AND status='reserved'").bind(now,payout.id),
        env.DB.prepare("UPDATE "+ledgerTable+" SET status='withdrawn' WHERE id IN (SELECT ledger_row_id FROM live_payout_ledger_claims WHERE payout_request_id=?) AND status='pending'").bind(payout.id)
      );
    } else if (providerStatus === "failed" || providerStatus === "abandoned") {
      if (payout.status === "success") {
        return json({ok:true,reference,status:payout.status,provider_status:providerStatus,message:"A completed payout conflicts with Paystack's current failure response. Earnings remain settled while this discrepancy is reviewed."},409,cors);
      }
      nextStatus = "failed";
      message = "Paystack confirms this payout failed. The eligible earnings have been released back to your available balance.";
      statements.push(
        env.DB.prepare("UPDATE live_payout_requests SET status='failed',failure_reason=?,paystack_transfer_code=COALESCE(?,paystack_transfer_code),completed_at=?,updated_at=? WHERE id=? AND status IN ('queued','processing')").bind(cleanText(transfer.failures?.message||transfer.gateway_response||providerStatus,240,true),transferCode,now,now,payout.id),
        env.DB.prepare("UPDATE live_payout_ledger_claims SET status='released',updated_at=? WHERE payout_request_id=? AND status='reserved'").bind(now,payout.id),
        env.DB.prepare("UPDATE "+ledgerTable+" SET status='available' WHERE id IN (SELECT ledger_row_id FROM live_payout_ledger_claims WHERE payout_request_id=?) AND status='pending'").bind(payout.id)
      );
    } else if (providerStatus === "reversed") {
      nextStatus = "reversed";
      message = "Paystack confirms this payout was reversed. The eligible earnings have been returned to your available balance.";
      statements.push(
        env.DB.prepare("UPDATE live_payout_requests SET status='reversed',failure_reason='Paystack transfer reversed.',paystack_transfer_code=COALESCE(?,paystack_transfer_code),completed_at=?,updated_at=? WHERE id=? AND status IN ('queued','processing','success')").bind(transferCode,now,now,payout.id),
        env.DB.prepare("UPDATE live_payout_ledger_claims SET status='released',updated_at=? WHERE payout_request_id=? AND status IN ('reserved','settled')").bind(now,payout.id),
        env.DB.prepare("UPDATE "+ledgerTable+" SET status='available' WHERE id IN (SELECT ledger_row_id FROM live_payout_ledger_claims WHERE payout_request_id=?) AND status IN ('pending','withdrawn')").bind(payout.id)
      );
    } else {
      nextStatus = "processing";
      if (providerStatus === "otp") message = "Paystack requires the account owner to approve this transfer with an OTP. Your earnings remain reserved; do not submit another payout.";
      statements.push(
        env.DB.prepare("UPDATE live_payout_requests SET status='processing',paystack_transfer_code=COALESCE(?,paystack_transfer_code),processed_at=COALESCE(processed_at,?),updated_at=? WHERE id=? AND status='queued'").bind(transferCode,now,now,payout.id)
      );
    }
    await env.DB.batch(statements);
    return json({ok:true,reference,status:nextStatus,provider_status:providerStatus,amount_ngn:Number(payout.amount_ngn),message},200,cors);
  }
  if (path === "/api/me/live/payout-request") {
    if (request.method !== "POST") return json({error:"Method not allowed."},405,cors);
    if (env.LIVE_PAYOUTS_ENABLED !== "true") {
      return json({error:"LIVE bank payouts are not enabled. Your earnings remain in your wallet."},503,cors);
    }
    const secret = String(env.PAYSTACK_SECRET_KEY||"");
    if (!secret) return json({error:"Paystack is not configured."},503,cors);
    let body;
    try { body = await readJson(request); } catch { return json({error:"Invalid request body."},400,cors); }
    const type = body?.beneficiary_type;
    if (!["artist","listener"].includes(type)) return json({error:"Choose artist or listener payout."},400,cors);
    const account = await env.DB.prepare("SELECT status FROM app_users WHERE user_id=? LIMIT 1").bind(session.user_id).first();
    if (!account || account.status !== "active") return json({error:"An active account is required."},403,cors);
    const destination = await env.DB.prepare(
      "SELECT id,paystack_recipient_code FROM live_payout_destinations WHERE user_id=? AND beneficiary_type=? AND status='active' LIMIT 1"
    ).bind(session.user_id,type).first();
    if (!destination) return json({error:"Register and verify your bank account first."},409,cors);
    const ledgerTable = type === "artist" ? "live_artist_cash_ledger" : "live_listener_cash_ledger";
    const ownerColumn = type === "artist" ? "artist_user_id" : "listener_user_id";
    const rows = await env.DB.prepare(
      "SELECT l.id,l.amount_ngn FROM "+ledgerTable+" l WHERE l."+ownerColumn+"=? AND l.status='available' " +
      "AND NOT EXISTS (SELECT 1 FROM live_payout_ledger_claims c WHERE c.beneficiary_type=? AND c.ledger_row_id=l.id AND c.status IN ('reserved','settled')) " +
      "ORDER BY l.created_at ASC"
    ).bind(session.user_id,type).all();
    const earnings = rows.results||[];
    const amountNgn = earnings.reduce((sum,row)=>sum+Number(row.amount_ngn||0),0);
    if (amountNgn < 50000) return json({error:"The minimum LIVE withdrawal is ₦50,000.",available_ngn:amountNgn},400,cors);
    if (!Number.isSafeInteger(amountNgn) || amountNgn<=0) return json({error:"Invalid earnings balance."},409,cors);
    const now = new Date().toISOString(), payoutId=crypto.randomUUID();
    const reference = "alu-live-payout-"+crypto.randomUUID().replace(/-/g,"");
    const statements = [
      env.DB.prepare(
        "INSERT INTO live_payout_requests (id,user_id,beneficiary_type,destination_id,amount_ngn,currency,reference,status,requested_at,updated_at) VALUES (?,?,?, ?,?,'NGN',?,'queued',?,?)"
      ).bind(payoutId,session.user_id,type,destination.id,amountNgn,reference,now,now),
      env.DB.prepare(
        "INSERT INTO live_payout_ledger_claims (id,payout_request_id,beneficiary_type,ledger_row_id,amount_ngn,status,created_at,updated_at) " +
        "SELECT lower(hex(randomblob(16))),?,?,l.id,l.amount_ngn,'reserved',?,? FROM "+ledgerTable+" l " +
        "WHERE l."+ownerColumn+"=? AND l.status='available' " +
        "AND NOT EXISTS (SELECT 1 FROM live_payout_ledger_claims c WHERE c.beneficiary_type=? AND c.ledger_row_id=l.id AND c.status IN ('reserved','settled')) " +
        "ON CONFLICT(beneficiary_type,ledger_row_id) DO UPDATE SET payout_request_id=excluded.payout_request_id,amount_ngn=excluded.amount_ngn,status='reserved',updated_at=excluded.updated_at " +
        "WHERE live_payout_ledger_claims.status='released'"
      ).bind(payoutId,type,now,now,session.user_id,type),
      env.DB.prepare(
        "UPDATE "+ledgerTable+" SET status='pending' WHERE "+ownerColumn+"=? AND status='available' " +
        "AND id IN (SELECT ledger_row_id FROM live_payout_ledger_claims WHERE payout_request_id=? AND beneficiary_type=? AND status='reserved')"
      ).bind(session.user_id,payoutId,type)
    ];
    try { await env.DB.batch(statements); }
    catch (error) { return json({error:"Could not safely reserve your earnings. No transfer was started."},409,cors); }
    const claimed = await env.DB.prepare(
      "SELECT COUNT(*) AS row_count,COALESCE(SUM(amount_ngn),0) AS amount_ngn FROM live_payout_ledger_claims WHERE payout_request_id=? AND status='reserved'"
    ).bind(payoutId).first();
    if (Number(claimed?.row_count||0)!==earnings.length || Number(claimed?.amount_ngn||0)!==amountNgn) {
      await env.DB.batch([
        env.DB.prepare("UPDATE live_payout_requests SET status='failed',failure_reason='Earnings were already reserved by another payout request.',processed_at=?,updated_at=? WHERE id=? AND status='queued'").bind(now,now,payoutId),
        env.DB.prepare("UPDATE live_payout_ledger_claims SET status='released',updated_at=? WHERE payout_request_id=? AND status='reserved'").bind(now,payoutId),
        env.DB.prepare("UPDATE "+ledgerTable+" SET status='available' WHERE id IN (SELECT ledger_row_id FROM live_payout_ledger_claims WHERE payout_request_id=? AND status='released') AND status='pending'").bind(payoutId)
      ]);
      return json({error:"These earnings were already reserved by another payout request. No transfer was started; any reservation created by this request has been released."},409,cors);
    }
    let transferResponse, transfer;
    try {
      transferResponse = await fetch("https://api.paystack.co/transfer",{
        method:"POST",
        headers:{Authorization:"Bearer "+secret,"Content-Type":"application/json"},
        body:JSON.stringify({
          source:"balance",amount:amountNgn*100,recipient:destination.paystack_recipient_code,
          reference,currency:"NGN",reason:"Artist Level Up LIVE gift earnings"
        })
      });
      transfer = await transferResponse.json().catch(()=>({}));
    } catch (error) {
      return json({ok:true,payout_id:payoutId,reference,status:"queued",amount_ngn:amountNgn,
        message:"Payout request is reserved. Transfer response is pending reconciliation; do not submit another request."},202,cors);
    }
    if (!transferResponse.ok || transfer.status!==true || !transfer.data?.transfer_code) {
      const definiteRejection = transferResponse.status>=400 && transferResponse.status<500 && transfer.status===false;
      if (!definiteRejection) {
        return json({ok:true,payout_id:payoutId,reference,status:"queued",amount_ngn:amountNgn,
          message:"Paystack's response is uncertain. Earnings remain reserved while the transfer is reconciled; do not submit another payout."},202,cors);
      }
      const reason=cleanText(transfer.message||"Paystack rejected the transfer.",240,true);
      await env.DB.batch([
        env.DB.prepare("UPDATE live_payout_requests SET status='failed',failure_reason=?,processed_at=?,updated_at=? WHERE id=? AND status='queued'").bind(reason,now,now,payoutId),
        env.DB.prepare("UPDATE live_payout_ledger_claims SET status='released',updated_at=? WHERE payout_request_id=? AND status='reserved'").bind(now,payoutId),
        env.DB.prepare("UPDATE "+ledgerTable+" SET status='available' WHERE id IN (SELECT ledger_row_id FROM live_payout_ledger_claims WHERE payout_request_id=?) AND status='pending'").bind(payoutId)
      ]);
      return json({error:reason,payout_id:payoutId},422,cors);
    }
    if (String(transfer.data.reference||"") !== reference ||
        Number(transfer.data.amount) !== amountNgn*100 ||
        String(transfer.data.currency||"") !== "NGN") {
      return json({ok:true,payout_id:payoutId,reference,status:"queued",amount_ngn:amountNgn,
        message:"Paystack accepted a transfer response that does not match this payout. Earnings remain reserved while the transfer is reconciled; do not submit another payout."},202,cors);
    }
    const paystackStatus=String(transfer.data.status||"pending").toLowerCase();
    const finalSuccess=paystackStatus==="success";
    const nextStatus=finalSuccess?"success":"processing";
    await env.DB.batch([
      env.DB.prepare("UPDATE live_payout_requests SET status=?,paystack_transfer_code=?,processed_at=?,completed_at=?,updated_at=? WHERE id=? AND status='queued'").bind(nextStatus,transfer.data.transfer_code,now,finalSuccess?now:null,now,payoutId),
      env.DB.prepare("UPDATE live_payout_ledger_claims SET status=?,updated_at=? WHERE payout_request_id=? AND status='reserved'").bind(finalSuccess?"settled":"reserved",now,payoutId),
      ...(finalSuccess?[env.DB.prepare("UPDATE "+ledgerTable+" SET status='withdrawn' WHERE id IN (SELECT ledger_row_id FROM live_payout_ledger_claims WHERE payout_request_id=?) AND status='pending'").bind(payoutId)]:[])
    ]);
    return json({ok:true,payout_id:payoutId,reference,status:nextStatus,amount_ngn:amountNgn,
      message:finalSuccess?"Payout completed.":"Paystack is processing your transfer."},201,cors);
  }
  if (request.method === "GET") {
    const [rows,payouts] = await Promise.all([
      env.DB.prepare(
        "SELECT beneficiary_type,bank_name,account_name,account_last4,status,verified_at,created_at " +
        "FROM live_payout_destinations WHERE user_id=? AND status='active' ORDER BY created_at DESC"
      ).bind(session.user_id).all(),
      env.DB.prepare(
        "SELECT beneficiary_type,reference,amount_ngn,status,requested_at,updated_at FROM live_payout_requests " +
        "WHERE user_id=? ORDER BY requested_at DESC LIMIT 10"
      ).bind(session.user_id).all()
    ]);
    return json({
      ok:true,
      destinations:rows.results||[],
      payouts:payouts.results||[],
      destination_registration_enabled:env.LIVE_PAYOUT_DESTINATIONS_ENABLED==="true",
      payouts_enabled:env.LIVE_PAYOUTS_ENABLED==="true",
      minimum_withdrawal_ngn:50000
    },200,cors);
  }
  if (request.method !== "POST") return json({error:"Method not allowed."},405,cors);
  if (env.LIVE_PAYOUT_DESTINATIONS_ENABLED !== "true") {
    return json({error:"Bank destination registration is not enabled yet. No bank details were saved."},503,cors);
  }
  const secret = String(env.PAYSTACK_SECRET_KEY||"");
  if (!secret) return json({error:"Paystack is not configured."},503,cors);
  let body;
  try { body = await readJson(request); } catch { return json({error:"Invalid request body."},400,cors); }
  const type = body?.beneficiary_type;
  const bankCode = String(body?.bank_code||"").trim();
  const bankName = cleanText(body?.bank_name,100,true);
  const accountNumber = String(body?.account_number||"").replace(/\s/g,"");
  if (!["artist","listener"].includes(type) || !/^\d{3,10}$/.test(bankCode) ||
      !bankName || !/^\d{10}$/.test(accountNumber)) {
    return json({error:"Provide a valid beneficiary type, bank and 10-digit account number."},400,cors);
  }
  const user = await env.DB.prepare(
    "SELECT u.status,c.email_verified_at FROM app_users u LEFT JOIN app_credentials c ON c.user_id=u.user_id WHERE u.user_id=? LIMIT 1"
  ).bind(session.user_id).first();
  if (!user || user.status !== "active" || !user.email_verified_at) {
    return json({error:"An active account with verified email is required."},403,cors);
  }
  const destinationAttemptNow = Math.floor(Date.now()/1000);
  if (!await rateAllowed(env,"live-payout-destination:"+session.user_id+":"+type,destinationAttemptNow)) {
    return json({error:"Too many bank destination changes. Wait 15 minutes before trying again."},429,cors);
  }
  const headers = {Authorization:"Bearer "+secret,"Content-Type":"application/json"};
  const resolveUrl = new URL("https://api.paystack.co/bank/resolve");
  resolveUrl.searchParams.set("account_number",accountNumber);
  resolveUrl.searchParams.set("bank_code",bankCode);
  const resolvedResponse = await fetch(resolveUrl.toString(),{headers});
  const resolved = await resolvedResponse.json().catch(()=>({}));
  if (!resolvedResponse.ok || resolved.status !== true || !resolved.data?.account_name) {
    return json({error:resolved.message||"Paystack could not verify this bank account."},422,cors);
  }
  const accountName = cleanText(resolved.data.account_name,120,true);
  const recipientResponse = await fetch("https://api.paystack.co/transferrecipient",{
    method:"POST",headers,
    body:JSON.stringify({
      type:"nuban",name:accountName,account_number:accountNumber,
      bank_code:bankCode,currency:"NGN"
    })
  });
  const recipient = await recipientResponse.json().catch(()=>({}));
  if (!recipientResponse.ok || recipient.status !== true || !recipient.data?.recipient_code) {
    return json({error:recipient.message||"Paystack could not create the verified transfer recipient."},422,cors);
  }
  const now = new Date().toISOString(), id = crypto.randomUUID();
  try {
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE live_payout_destinations SET status='disabled',updated_at=? WHERE user_id=? AND beneficiary_type=? AND status='active'"
      ).bind(now,session.user_id,type),
      env.DB.prepare(
        "INSERT INTO live_payout_destinations (id,user_id,beneficiary_type,bank_code,bank_name,account_name,account_last4,paystack_recipient_code,status,verified_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,'active',?,?,?)"
      ).bind(id,session.user_id,type,bankCode,bankName,accountName,accountNumber.slice(-4),recipient.data.recipient_code,now,now,now)
    ]);
  } catch (error) {
    return json({error:"The verified recipient could not be saved. Contact support before retrying."},409,cors);
  }
  return json({
    ok:true,verified:true,beneficiary_type:type,bank_name:bankName,
    account_name:accountName,account_last4:accountNumber.slice(-4),
    payouts_enabled:env.LIVE_PAYOUTS_ENABLED==="true",message:env.LIVE_PAYOUTS_ENABLED==="true"?"Bank account verified and saved. LIVE payouts are enabled.":"Bank account verified and saved. Your earnings remain in the wallet until LIVE payouts are enabled."
  },201,cors);
}

async function listenerLiveRoute(request, env, session, url) {
  const cors = corsHeaders(request, env);
  const path = url.pathname;
  const now = new Date().toISOString();
  const hasActiveListenerPro = async userId => {
    const sub = await env.DB.prepare(
      "SELECT plan,status,starts_at,expires_at FROM artist_pro_subscriptions WHERE user_id=? LIMIT 1"
    ).bind(userId).first();
    return !!sub && sub.status === "active" && ["Monthly","Yearly"].includes(sub.plan) &&
      Date.parse(sub.starts_at) <= Date.now() && Date.parse(sub.expires_at) > Date.now();
  };

  if (path === "/api/live/discover" && request.method === "GET") {
    const staleCutoff = new Date(Date.now() - 60000).toISOString();
    await env.DB.prepare(
      "UPDATE live_sessions SET status='ended',ended_at=?,updated_at=? WHERE status='live' AND id IN (" +
      "SELECT l.id FROM live_sessions l JOIN artists a ON a.id=l.artist_id LEFT JOIN live_participants p ON p.live_session_id=l.id AND p.role='host' " +
      "WHERE a.suspended<>0 OR p.id IS NULL OR p.left_at IS NOT NULL OR p.last_seen_at<?)"
    ).bind(now, now, staleCutoff).run();
    await env.DB.prepare(
      "UPDATE live_participants SET left_at=?,last_seen_at=? WHERE left_at IS NULL AND live_session_id IN " +
      "(SELECT id FROM live_sessions WHERE status='ended' AND ended_at=?)"
    ).bind(now, now, now).run();
    await env.DB.prepare(
      "UPDATE listener_live_sessions SET status='ended',ended_at=?,updated_at=? WHERE status='live' AND id IN (" +
      "SELECT l.id FROM listener_live_sessions l LEFT JOIN listener_live_participants p ON p.listener_live_session_id=l.id AND p.role='host' " +
      "WHERE p.id IS NULL OR p.left_at IS NOT NULL OR p.last_seen_at<? OR EXISTS (SELECT 1 FROM app_users u WHERE u.user_id=l.host_user_id AND u.status<>'active'))"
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
      minimum_withdrawal_ngn:50000,transactions:history.results||[],withdrawals_enabled:env.LIVE_PAYOUTS_ENABLED==="true"
    },200,cors);
  }

  if (path === "/api/me/live/status" && request.method === "GET") {
    const row = await env.DB.prepare(
      "SELECT l.id,l.title,l.cover_url,l.room_name,l.status,l.started_at,l.ended_at," +
      "COALESCE(NULLIF(p.display_name,''),'Listener') AS artist_name,'listener' AS host_type " +
      "FROM listener_live_sessions l LEFT JOIN profiles p ON p.id=l.host_user_id " +
      "WHERE l.host_user_id=? AND l.status='live' ORDER BY l.started_at DESC LIMIT 1"
    ).bind(session.user_id).first();
    if (row) {
      return json({live:row},200,cors);
    }
    return null;
  }

  if (path === "/api/me/live/start" && request.method === "POST") {
    const account = await env.DB.prepare(
      "SELECT COALESCE(uat.account_type,'member') AS account_type,u.is_anonymous,c.email_verified_at " +
      "FROM app_users u LEFT JOIN user_account_types uat ON uat.user_id=u.user_id " +
      "LEFT JOIN app_credentials c ON c.user_id=u.user_id WHERE u.user_id=? AND u.status='active' LIMIT 1"
    ).bind(session.user_id).first();
    if (account?.account_type !== "member") return null;
    const artistRecord = await env.DB.prepare(
      "SELECT id,status,suspended FROM artists WHERE user_id=? LIMIT 1"
    ).bind(session.user_id).first();
    if (Number(artistRecord?.suspended) !== 0 && artistRecord) {
      return json({error:"This account's artist access is suspended and cannot host LIVE."},403,cors);
    }
    if (artistRecord?.status === "approved") return null;
    if (Number(account.is_anonymous) !== 0 || !account.email_verified_at) {
      return json({error:"A verified member account is required to host LIVE."},403,cors);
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
    const message = typeof body?.message === "string" ? body.message.trim().split("").filter(ch => { const code=ch.charCodeAt(0); return code>=32 && code!==127; }).join("").slice(0,500) : "";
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
    if (!Number.isSafeInteger(totalCoins) || totalCoins <= 0) {
      return json({error:"This gift has an invalid coin value."},409,cors);
    }
    const hostProActive = await hasActiveListenerPro(live.host_user_id);
    if (hostProActive && totalCoins % 5 !== 0) {
      return json({error:"This gift cannot be split exactly under the Pro listener 20/60/20 allocation."},409,cors);
    }

    const listenerShare = hostProActive ? Math.floor(totalCoins * 0.20) : 0;
    const reserveShare = hostProActive ? Math.floor(totalCoins * 0.20) : 0;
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
      allocation:{listener_percent:hostProActive?20:0,main_account_percent:hostProActive?60:100,reserve_percent:hostProActive?20:0}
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

async function applyLiveReserveTransferEvent(env, payout, eventType, transferData, eventKey) {
  const now = new Date().toISOString();
  const transferCode = transferData?.transfer_code || null;
  const rawEvent = JSON.stringify({reference:payout.reference,event:eventType,status:transferData?.status||null,transfer_code:transferCode});
  if (eventType === "transfer.success" || eventType === "admin.finalize.success" || eventType === "admin.verify.success") {
    await env.DB.batch([
      env.DB.prepare("UPDATE live_gift_wallets SET balance_coins=balance_coins-?,updated_at=? WHERE account_key='platform:live-operating-reserve' AND balance_coins>=? AND EXISTS (SELECT 1 FROM live_reserve_payouts WHERE id=? AND status IN ('initiating','queued','processing','unknown')) AND NOT EXISTS (SELECT 1 FROM live_reserve_payout_events WHERE event_key=?)").bind(Number(payout.reserve_coins),now,Number(payout.reserve_coins),payout.id,eventKey),
      env.DB.prepare("UPDATE live_reserve_payouts SET status='success',paystack_transfer_code=COALESCE(?,paystack_transfer_code),completed_at=COALESCE(completed_at,?),updated_at=? WHERE id=? AND status IN ('initiating','queued','processing','unknown') AND changes()=1").bind(transferCode,now,now,payout.id),
      env.DB.prepare("INSERT OR IGNORE INTO live_reserve_payout_events (id,payout_id,event_key,event_type,payload_json,received_at) SELECT ?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM live_reserve_payouts WHERE id=? AND status='success')").bind(crypto.randomUUID(),payout.id,eventKey,eventType,rawEvent,now,payout.id)
    ]);
    return;
  }
  if (eventType === "transfer.reversed") {
    await env.DB.batch([
      env.DB.prepare("UPDATE live_gift_wallets SET balance_coins=balance_coins+?,updated_at=? WHERE account_key='platform:live-operating-reserve' AND EXISTS (SELECT 1 FROM live_reserve_payouts WHERE id=? AND status='success') AND NOT EXISTS (SELECT 1 FROM live_reserve_payout_events WHERE event_key=?)").bind(Number(payout.reserve_coins),now,payout.id,eventKey),
      env.DB.prepare("UPDATE live_reserve_payouts SET status='reversed',failure_reason='Paystack reversed the reserve payout.',completed_at=?,updated_at=? WHERE id=? AND status='success' AND changes()=1").bind(now,now,payout.id),
      env.DB.prepare("INSERT OR IGNORE INTO live_reserve_payout_events (id,payout_id,event_key,event_type,payload_json,received_at) SELECT ?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM live_reserve_payouts WHERE id=? AND status='reversed')").bind(crypto.randomUUID(),payout.id,eventKey,eventType,rawEvent,now,payout.id)
    ]);
    return;
  }
  const failure=cleanText(transferData?.reason||transferData?.gateway_response||eventType,240,true);
  await env.DB.batch([
    env.DB.prepare("UPDATE live_reserve_payouts SET status='failed',failure_reason=?,paystack_transfer_code=COALESCE(?,paystack_transfer_code),completed_at=?,updated_at=? WHERE id=? AND status IN ('initiating','queued','processing','unknown')").bind(failure,transferCode,now,now,payout.id),
    env.DB.prepare("INSERT OR IGNORE INTO live_reserve_payout_events (id,payout_id,event_key,event_type,payload_json,received_at) SELECT ?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM live_reserve_payouts WHERE id=? AND status='failed')").bind(crypto.randomUUID(),payout.id,eventKey,eventType,rawEvent,now,payout.id)
  ]);
}

async function paystackReserveApprovalRoute(request, env) {
  if (request.method !== "POST") return new Response("", { status: 405 });
  let body;
  try { body = await request.json(); } catch { return new Response("", { status: 400 }); }
  const payload = body?.data && typeof body.data === "object" ? body.data : body;
  const reference = String(payload?.reference || "").trim();
  const amountMinor = Number(payload?.amount);
  const currency = String(payload?.currency || "").toUpperCase();
  const source = String(payload?.source || "").toLowerCase();
  const reason = String(payload?.reason || "");
  const allowedReasons = new Set([
    "Artist Level Up LIVE Operations Reserve settlement",
    "Artist Level Up LIVE Operations Reserve scheduled settlement"
  ]);
  if (!/^(?:alu-reserve-|ALU-RESERVE-)[a-z0-9-]+$/.test(reference) ||
      !Number.isSafeInteger(amountMinor) || amountMinor < 1 ||
      amountMinor % 100 !== 0 || currency !== "NGN" ||
      source !== "balance" || !allowedReasons.has(reason)) {
    return new Response("", { status: 400 });
  }
  try {
    const payout = await env.DB.prepare(
      "SELECT p.id FROM live_reserve_payouts p JOIN live_reserve_payout_settings s ON s.id='primary' WHERE p.reference=? AND p.amount_ngn=? AND p.currency='NGN' AND p.status='initiating' AND s.paystack_recipient_code<>'' AND s.verified_at<>'' LIMIT 1"
    ).bind(reference, amountMinor / 100).first();
    if (!payout) return new Response("", { status: 400 });
    const now = new Date().toISOString();
    await env.DB.prepare(
      "INSERT OR IGNORE INTO live_reserve_payout_events (id,payout_id,event_key,event_type,payload_json,received_at) VALUES (?,?,?,?,?,?)"
    ).bind(crypto.randomUUID(), payout.id, "approval-url:" + reference, "paystack.approval.accepted", JSON.stringify({ reference, amount: amountMinor, currency }), now).run();
    return new Response("", { status: 200 });
  } catch (error) {
    console.error("V101 Paystack Reserve approval validation failed");
    return new Response("", { status: 400 });
  }
}

async function liveReservePayoutRoute(request, env, session, url) {
  const cors=corsHeaders(request,env);
  const path=url.pathname;
  const statusPath="/api/admin/live/reserve/payout";
  const finalizePath="/api/admin/live/reserve/payout-finalize";
  const setupPath="/api/admin/live/reserve/recipient-setup";
  if(path!==statusPath&&path!==finalizePath&&path!==setupPath)return null;
  if(!session||session.role!=="admin")return json({error:"Admin access required."},403,cors);
  const secret=String(env.PAYSTACK_SECRET_KEY||"");
  const recipientSettings=await env.DB.prepare("SELECT paystack_subaccount_code,paystack_recipient_code,bank_name,account_name,account_last4,verified_at FROM live_reserve_payout_settings WHERE id='primary' LIMIT 1").first();
  const recipientCode=String(recipientSettings?.paystack_recipient_code||"").trim();
  const enabled=env.LIVE_RESERVE_PAYOUTS_ENABLED==="true";
  if(path===setupPath){
    if(request.method!=="POST")return json({error:"Method not allowed."},405,cors);
    if(!secret)return json({error:"Paystack is not configured."},503,cors);
    let body;try{body=await readJson(request);}catch{return json({error:"Invalid request body."},400,cors);}
    if(body?.confirm!==true)return json({error:"Explicit admin confirmation is required."},400,cors);
    const subaccountCode="ACCT_utzd4gjl6qvt9vr";
    let subaccountResponse,subaccountPayload;
    try{
      subaccountResponse=await fetch("https://api.paystack.co/subaccount/"+encodeURIComponent(subaccountCode),{headers:{Authorization:"Bearer "+secret,"Accept":"application/json"}});
      subaccountPayload=await subaccountResponse.json().catch(()=>({}));
    }catch(error){return json({error:"Paystack could not retrieve the saved WEMA subaccount. No recipient was created."},502,cors);}
    const subaccount=subaccountPayload?.data;
    if(!subaccountResponse.ok||subaccountPayload.status!==true||!subaccount||String(subaccount.subaccount_code||"")!==subaccountCode||String(subaccount.currency||"")!=="NGN"||!subaccount.active||subaccount.is_verified!==true){
      return json({error:subaccountPayload.message||"The saved WEMA Operations Reserve subaccount could not be verified as active NGN destination."},422,cors);
    }
    const accountNumber=String(subaccount.account_number||"").trim();
    const expectedName=String(subaccount.account_name||"").trim();
    const settlementBank=String(subaccount.settlement_bank||"").trim();
    if(!/^\d{10}$/.test(accountNumber)||!expectedName||!settlementBank)return json({error:"Paystack did not return complete WEMA subaccount bank details. No recipient was created."},422,cors);
    let banksResponse,banksPayload;
    try{
      banksResponse=await fetch("https://api.paystack.co/bank?country=nigeria",{headers:{Authorization:"Bearer "+secret,"Accept":"application/json"}});
      banksPayload=await banksResponse.json().catch(()=>({}));
    }catch(error){return json({error:"Paystack bank list could not be checked. No recipient was created."},502,cors);}
    const normBank=value=>String(value||"").toLowerCase().replace(/[^a-z0-9]/g,"");
    const bank=(banksPayload?.data||[]).find(item=>normBank(item.name)===normBank(settlementBank)&&item.active!==false);
    if(!banksResponse.ok||banksPayload.status!==true||!bank?.code)return json({error:"Paystack could not match the WEMA subaccount bank to an active bank code. No recipient was created."},422,cors);
    const resolveUrl=new URL("https://api.paystack.co/bank/resolve");
    resolveUrl.searchParams.set("account_number",accountNumber);
    resolveUrl.searchParams.set("bank_code",String(bank.code));
    let resolveResponse,resolved;
    try{
      resolveResponse=await fetch(resolveUrl.toString(),{headers:{Authorization:"Bearer "+secret,"Accept":"application/json"}});
      resolved=await resolveResponse.json().catch(()=>({}));
    }catch(error){return json({error:"Paystack could not resolve the WEMA account. No recipient was created."},502,cors);}
    const resolvedName=String(resolved?.data?.account_name||"").trim();
    const normName=value=>String(value||"").toLowerCase().replace(/[^a-z0-9]/g,"");
    if(!resolveResponse.ok||resolved.status!==true||!resolvedName||normName(resolvedName)!==normName(expectedName)){
      return json({error:"The WEMA account name returned by Paystack does not match the saved subaccount name. No recipient was created."},422,cors);
    }
    let recipientResponse,recipient;
    try{
      recipientResponse=await fetch("https://api.paystack.co/transferrecipient",{
        method:"POST",headers:{Authorization:"Bearer "+secret,"Content-Type":"application/json","Accept":"application/json"},
        body:JSON.stringify({type:"nuban",name:resolvedName,account_number:accountNumber,bank_code:String(bank.code),currency:"NGN",description:"Artist Level Up Operations Reserve"})
      });
      recipient=await recipientResponse.json().catch(()=>({}));
    }catch(error){return json({error:"Paystack did not confirm creation of the WEMA payout recipient. Check Paystack before retrying."},502,cors);}
    const recipientCodeCreated=String(recipient?.data?.recipient_code||"").trim();
    if(!recipientResponse.ok||recipient.status!==true||!/^RCP_/.test(recipientCodeCreated)){
      return json({error:recipient.message||"Paystack could not create a verified WEMA payout recipient."},422,cors);
    }
    const now=new Date().toISOString();
    await env.DB.prepare("INSERT INTO live_reserve_payout_settings (id,paystack_subaccount_code,paystack_recipient_code,bank_name,account_name,account_last4,verified_at,created_at,updated_at) VALUES ('primary',?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET paystack_subaccount_code=excluded.paystack_subaccount_code,paystack_recipient_code=excluded.paystack_recipient_code,bank_name=excluded.bank_name,account_name=excluded.account_name,account_last4=excluded.account_last4,verified_at=excluded.verified_at,updated_at=excluded.updated_at").bind(subaccountCode,recipientCodeCreated,String(bank.name),resolvedName,accountNumber.slice(-4),now,now,now).run();
    return json({ok:true,recipient_configured:true,destination_label:"ALU Operations Reserve · Wema Bank",bank_name:String(bank.name),account_name:resolvedName,account_last4:accountNumber.slice(-4),message:"Paystack verified the saved WEMA subaccount and created its payout recipient. No money was moved."},200,cors);
  }
  if(path===statusPath&&request.method==="GET"){
    const verifyReference=cleanText(url.searchParams.get("reference"),140,false);
    if(verifyReference){
      if(!/^(?:alu-reserve-|ALU-RESERVE-)/.test(verifyReference))return json({error:"A valid ALU-RESERVE reference is required."},400,cors);
      const payout=await env.DB.prepare("SELECT id,reserve_coins,amount_ngn,reference,paystack_transfer_code,status FROM live_reserve_payouts WHERE reference=? LIMIT 1").bind(verifyReference).first();
      if(!payout)return json({error:"Reserve payout request not found."},404,cors);
      if(["success","failed","reversed"].includes(String(payout.status)))return json({ok:true,reference:verifyReference,status:payout.status,amount_ngn:Number(payout.amount_ngn),message:"This Reserve payout already has a final recorded status."},200,cors);
      if(!secret)return json({error:"Paystack is not configured."},503,cors);
      let verifyResponse,verified;
      try{
        verifyResponse=await fetch("https://api.paystack.co/transfer/verify/"+encodeURIComponent(verifyReference),{headers:{Authorization:"Bearer "+secret,"Accept":"application/json"}});
        verified=await verifyResponse.json().catch(()=>({}));
      }catch(error){return json({ok:true,reference:verifyReference,status:payout.status,provider_status:"unavailable",message:"Paystack status could not be checked. The Reserve remains locked; check again later."},202,cors);}
      if(!verifyResponse.ok||verified.status!==true||!verified.data){
        if(verifyResponse.status===404)return json({ok:true,reference:verifyReference,status:payout.status,provider_status:"not_found",message:"Paystack has not confirmed this reference yet. The Reserve remains locked; do not submit another payout."},200,cors);
        return json({error:verified.message||"Paystack could not verify this Reserve payout yet."},502,cors);
      }
      const transfer=verified.data;
      if(String(transfer.reference||"")!==verifyReference||Number(transfer.amount)!==Number(payout.amount_ngn)*100||String(transfer.currency||"")!=="NGN")return json({error:"Paystack transfer reference, amount or currency does not match this Reserve payout."},409,cors);
      const providerStatus=String(transfer.status||"pending").toLowerCase();
      const transferCode=transfer.transfer_code||payout.paystack_transfer_code||null;
      if(providerStatus==="success")await applyLiveReserveTransferEvent(env,payout,"admin.verify.success",transfer,"verify:"+verifyReference+":"+providerStatus+":"+String(transferCode||""));
      else if(providerStatus==="failed"||providerStatus==="abandoned")await applyLiveReserveTransferEvent(env,payout,"transfer.failed",transfer,"verify:"+verifyReference+":"+providerStatus+":"+String(transferCode||""));
      else if(providerStatus==="reversed")await applyLiveReserveTransferEvent(env,payout,"transfer.reversed",transfer,"verify:"+verifyReference+":"+providerStatus+":"+String(transferCode||""));
      else{
        const nextStatus=providerStatus==="otp"?"queued":"processing",now=new Date().toISOString();
        await env.DB.prepare("UPDATE live_reserve_payouts SET status=?,paystack_transfer_code=COALESCE(?,paystack_transfer_code),processed_at=COALESCE(processed_at,?),updated_at=? WHERE id=? AND status IN ('initiating','queued','processing','unknown')").bind(nextStatus,transferCode,now,now,payout.id).run();
      }
      const current=await env.DB.prepare("SELECT status FROM live_reserve_payouts WHERE id=? LIMIT 1").bind(payout.id).first();
      return json({ok:true,reference:verifyReference,status:current?.status||payout.status,provider_status:providerStatus,amount_ngn:Number(payout.amount_ngn),message:providerStatus==="success"?"Paystack confirms the Reserve payout succeeded.":providerStatus==="failed"||providerStatus==="abandoned"?"Paystack confirms the payout failed; the Reserve has been released.":providerStatus==="reversed"?"Paystack reversed the payout; the Reserve was restored.":"Paystack is still processing this Reserve payout. The Reserve remains locked."},200,cors);
    }
    const [wallet,pending,history]=await Promise.all([
      env.DB.prepare("SELECT balance_coins FROM live_gift_wallets WHERE account_key='platform:live-operating-reserve' LIMIT 1").first(),
      env.DB.prepare("SELECT COALESCE(SUM(reserve_coins),0) AS reserved_coins FROM live_reserve_payouts WHERE status IN ('initiating','queued','processing','unknown')").first(),
      env.DB.prepare("SELECT reference,reserve_coins,amount_ngn,status,failure_reason,requested_at,completed_at FROM live_reserve_payouts ORDER BY requested_at DESC LIMIT 10").all()
    ]);
    const balanceCoins=Number(wallet?.balance_coins||0),reservedCoins=Number(pending?.reserved_coins||0),availableCoins=Math.max(0,balanceCoins-reservedCoins);
    return json({ok:true,currency:"NGN",coin_price_ngn:15,reserve_balance_coins:balanceCoins,reserved_coins:reservedCoins,available_coins:availableCoins,available_ngn:availableCoins*15,payouts_enabled:enabled,auto_payouts_enabled:env.LIVE_RESERVE_AUTO_PAYOUTS_ENABLED==="true",paystack_configured:Boolean(secret),recipient_configured:Boolean(recipientCode),recipient_bank_name:recipientSettings?.bank_name||null,recipient_account_name:recipientSettings?.account_name||null,recipient_account_last4:recipientSettings?.account_last4||null,recipient_verified_at:recipientSettings?.verified_at||null,destination_label:"ALU Operations Reserve · Wema Bank",history:history.results||[]},200,cors);
  }
  if(!enabled)return json({error:"Reserve payouts are disabled. Enable LIVE_RESERVE_PAYOUTS_ENABLED only after the WEMA recipient is verified."},503,cors);
  if(!secret)return json({error:"Paystack is not configured."},503,cors);
  if(!recipientCode)return json({error:"Verify the saved WEMA subaccount and create its Paystack payout recipient first."},503,cors);
  if(path===statusPath){
    if(request.method!=="POST")return json({error:"Method not allowed."},405,cors);
    let body;try{body=await readJson(request);}catch{return json({error:"Invalid request body."},400,cors);}
    if(body?.confirm!==true)return json({error:"Explicit admin confirmation is required."},400,cors);
    const [wallet,pending]=await Promise.all([
      env.DB.prepare("SELECT balance_coins FROM live_gift_wallets WHERE account_key='platform:live-operating-reserve' LIMIT 1").first(),
      env.DB.prepare("SELECT COALESCE(SUM(reserve_coins),0) AS reserved_coins FROM live_reserve_payouts WHERE status IN ('initiating','queued','processing','unknown')").first()
    ]);
    const availableCoins=Math.max(0,Number(wallet?.balance_coins||0)-Number(pending?.reserved_coins||0));
    if(!Number.isSafeInteger(availableCoins)||availableCoins<1)return json({error:"There is no available LIVE Operations Reserve balance to settle."},409,cors);
    const amountNgn=availableCoins*15;
    if(!Number.isSafeInteger(amountNgn)||!Number.isSafeInteger(amountNgn*100))return json({error:"Reserve payout amount is outside the supported range."},409,cors);
    const now=new Date().toISOString(),id=crypto.randomUUID(),reference="alu-reserve-"+Date.now()+"-"+crypto.randomUUID().replace(/-/g,"").slice(0,12);
    try{await env.DB.prepare("INSERT INTO live_reserve_payouts (id,reserve_coins,amount_ngn,currency,reference,status,requested_at,updated_at) VALUES (?,?,?,'NGN',?,'initiating',?,?)").bind(id,availableCoins,amountNgn,reference,now,now).run();}
    catch(error){return json({error:"A Reserve payout is already being processed or the payout record could not be created. Check the payout status before retrying."},409,cors);}
    let transferResponse,transfer;
    try{
      transferResponse=await fetch("https://api.paystack.co/transfer",{method:"POST",headers:{Authorization:"Bearer "+secret,"Content-Type":"application/json","Accept":"application/json"},body:JSON.stringify({source:"balance",amount:amountNgn*100,recipient:recipientCode,currency:"NGN",reference,reason:"Artist Level Up LIVE Operations Reserve settlement"})});
      transfer=await transferResponse.json().catch(()=>({}));
    }catch(error){
      await env.DB.prepare("UPDATE live_reserve_payouts SET status='unknown',failure_reason='Paystack response was not received. Verify this reference before retrying.',updated_at=? WHERE id=? AND status='initiating'").bind(new Date().toISOString(),id).run();
      return json({ok:true,reference,status:"unknown",amount_ngn:amountNgn,message:"Paystack's response is uncertain. The reserve remains locked; verify this exact reference before retrying."},202,cors);
    }
    if(!transferResponse.ok||transfer.status!==true||!transfer.data){
      const definiteRejection=transferResponse.status>=400&&transferResponse.status<500&&transfer.status===false,nextStatus=definiteRejection?"failed":"unknown";
      await env.DB.prepare("UPDATE live_reserve_payouts SET status=?,failure_reason=?,updated_at=? WHERE id=? AND status='initiating'").bind(nextStatus,cleanText(transfer.message||"Paystack did not confirm the reserve payout.",240,true),new Date().toISOString(),id).run();
      return json({ok:false,reference,status:nextStatus,error:transfer.message||"Paystack did not confirm the reserve payout. Check its status before retrying."},definiteRejection?422:202,cors);
    }
    const data=transfer.data;
    if(String(data.reference||"")!==reference||Number(data.amount)!==amountNgn*100||String(data.currency||"")!=="NGN"){
      await env.DB.prepare("UPDATE live_reserve_payouts SET status='unknown',failure_reason='Paystack response did not match the requested reference, amount or currency.',updated_at=? WHERE id=? AND status='initiating'").bind(new Date().toISOString(),id).run();
      return json({ok:true,reference,status:"unknown",message:"Paystack returned mismatched transfer details. The reserve remains locked for reconciliation."},202,cors);
    }
    const providerStatus=String(data.status||"pending").toLowerCase(),transferCode=data.transfer_code||null,now2=new Date().toISOString();
    const nextStatus=providerStatus==="success"?"processing":providerStatus==="otp"?"queued":providerStatus==="failed"||providerStatus==="abandoned"?"failed":"processing";
    await env.DB.prepare("UPDATE live_reserve_payouts SET status=?,paystack_transfer_code=?,failure_reason=?,processed_at=COALESCE(processed_at,?),updated_at=? WHERE id=? AND status='initiating'").bind(nextStatus,transferCode,nextStatus==="failed"?cleanText(data.failures?.message||data.gateway_response||providerStatus,240,true):null,now2,now2,id).run();
    if(providerStatus==="success")await applyLiveReserveTransferEvent(env,{...data,id,reserve_coins:availableCoins,reference},"admin.finalize.success",data,"admin-init:"+reference+":"+String(transferCode||""));
    return json({ok:nextStatus!=="failed",reference,status:providerStatus==="otp"?"otp":providerStatus,amount_ngn:amountNgn,transfer_code:transferCode,message:providerStatus==="otp"?"Paystack requires an OTP. Enter it below to finalize this Reserve payout.":providerStatus==="success"?"Paystack reports success; settlement is being reconciled.":"Paystack accepted the Reserve payout request. Check its status before retrying."},providerStatus==="failed"||providerStatus==="abandoned"?422:200,cors);
  }
  if(path===finalizePath){
    if(request.method!=="POST")return json({error:"Method not allowed."},405,cors);
    let body;try{body=await readJson(request);}catch{return json({error:"Invalid request body."},400,cors);}
    const reference=cleanText(body?.reference,140,true),otp=String(body?.otp||"").trim();
    if(!reference||!/^(?:alu-reserve-|ALU-RESERVE-)/.test(reference)||!/^\d{4,8}$/.test(otp))return json({error:"Provide the exact Reserve payout reference and a valid 4–8 digit Paystack OTP."},400,cors);
    const payout=await env.DB.prepare("SELECT id,reserve_coins,amount_ngn,reference,paystack_transfer_code,status FROM live_reserve_payouts WHERE reference=? LIMIT 1").bind(reference).first();
    if(!payout)return json({error:"Reserve payout request not found."},404,cors);
    if(!payout.paystack_transfer_code||!["queued","processing"].includes(String(payout.status)))return json({error:"This Reserve payout is not awaiting OTP approval."},409,cors);
    if(!await rateAllowed(env,"live-reserve-otp:"+session.user_id+":"+reference,Math.floor(Date.now()/1000)))return json({error:"Too many Reserve OTP attempts. Wait 15 minutes before trying again."},429,cors);
    let finalizeResponse,finalized;
    try{finalizeResponse=await fetch("https://api.paystack.co/transfer/finalize_transfer",{method:"POST",headers:{Authorization:"Bearer "+secret,"Content-Type":"application/json"},body:JSON.stringify({transfer_code:payout.paystack_transfer_code,otp})});finalized=await finalizeResponse.json().catch(()=>({}));}
    catch(error){return json({ok:true,reference,status:payout.status,message:"Paystack approval response is pending. The Reserve remains locked; verify the same reference before retrying."},202,cors);}
    if(!finalizeResponse.ok||finalized.status!==true||!finalized.data)return json({error:finalized.message||"Paystack could not finalize this Reserve payout. The reserve remains locked."},422,cors);
    const data=finalized.data;
    if(String(data.reference||"")!==reference||String(data.transfer_code||"")!==String(payout.paystack_transfer_code)||Number(data.amount)!==Number(payout.amount_ngn)*100||String(data.currency||"")!=="NGN")return json({error:"Paystack transfer details do not match this Reserve payout. The reserve remains locked."},409,cors);
    const providerStatus=String(data.status||"pending").toLowerCase(),now3=new Date().toISOString();
    if(providerStatus==="success")await applyLiveReserveTransferEvent(env,payout,"admin.finalize.success",data,"admin-finalize:"+reference+":"+String(data.transfer_code||""));
    else await env.DB.prepare("UPDATE live_reserve_payouts SET status='processing',processed_at=COALESCE(processed_at,?),updated_at=? WHERE id=? AND status IN ('queued','processing')").bind(now3,now3,payout.id).run();
    return json({ok:true,reference,status:providerStatus,message:providerStatus==="success"?"Paystack approved the Reserve payout.":"Paystack accepted the OTP; the Reserve payout is processing."},200,cors);
  }
  return json({error:"Method not allowed."},405,cors);
}

async function artistLiveRoute(request, env, session, url) {
  const cors = corsHeaders(request, env);
  const path = url.pathname;
  const now = new Date().toISOString();
  const meStatus = path === "/api/me/live/status";
  if (path === "/api/me/wallet" && request.method === "GET") {
    await env.DB.prepare("INSERT OR IGNORE INTO live_gift_wallets (account_key,account_type,owner_user_id,balance_coins,created_at,updated_at) VALUES (?,'user',?,0,?,?)").bind("user:"+session.user_id,session.user_id,now,now).run();
    const wallet=await env.DB.prepare("SELECT balance_coins FROM live_gift_wallets WHERE account_key=?").bind("user:"+session.user_id).first();
    const history=await env.DB.prepare("SELECT t.id,t.transaction_type,t.created_at,e.amount_coins,e.account_key FROM live_gift_ledger e JOIN live_gift_transactions t ON t.id=e.transaction_id WHERE e.account_key=? ORDER BY t.created_at DESC LIMIT 25").bind("user:"+session.user_id).all();
    const purchases=await env.DB.prepare("SELECT reference,amount_ngn,coin_amount,status,created_at,paid_at FROM live_coin_purchase_orders WHERE user_id=? ORDER BY created_at DESC LIMIT 10").bind(session.user_id).all();
    return json({balance_coins:Number(wallet?.balance_coins||0),transactions:history.results||[],purchases:purchases.results||[],coin_purchases_enabled:env.LIVE_COIN_PURCHASES_ENABLED==="true"},200,cors);
  }
  if (path === "/api/me/live/artist-earnings" && request.method === "GET") {
    const [totals,history]=await Promise.all([
      env.DB.prepare("SELECT COALESCE(SUM(amount_ngn),0) AS total_earned_ngn,COALESCE(SUM(CASE WHEN status='available' THEN amount_ngn ELSE 0 END),0) AS available_ngn,COALESCE(SUM(CASE WHEN status='pending' THEN amount_ngn ELSE 0 END),0) AS pending_ngn FROM live_artist_cash_ledger WHERE artist_user_id=?").bind(session.user_id).first(),
      env.DB.prepare("SELECT l.amount_ngn,l.coin_equivalent,l.created_at,t.live_session_id,t.gift_key FROM live_artist_cash_ledger l JOIN live_gift_transactions t ON t.id=l.transaction_id WHERE l.artist_user_id=? ORDER BY l.created_at DESC LIMIT 30").bind(session.user_id).all()
    ]);
    return json({ok:true,currency:"NGN",source:"LIVE gifts only",total_earned_ngn:Number(totals?.total_earned_ngn||0),available_ngn:Number(totals?.available_ngn||0),pending_ngn:Number(totals?.pending_ngn||0),minimum_withdrawal_ngn:50000,transactions:history.results||[],withdrawals_enabled:false},200,cors);
  }
  if (path === "/api/admin/live/financials" && request.method === "GET") {
    if(session.role!=="admin")return json({error:"Admin access required."},403,cors);
    const [totals,accounts,unspent,listenerHostTotals]=await Promise.all([
      env.DB.prepare("SELECT COALESCE(SUM(coin_total),0) AS gift_coins,COALESCE(SUM(amount_ngn),0) AS gift_value_ngn,COALESCE(SUM(artist_coins),0) AS artist_coins,COALESCE(SUM(reserve_coins),0) AS reserve_coins,COALESCE(SUM(owner_coins),0) AS owner_coins,COALESCE(SUM(artist_coins),0)*15 AS artist_value_ngn,COALESCE(SUM(reserve_coins),0)*15 AS reserve_value_ngn,COALESCE(SUM(owner_coins),0)*15 AS owner_value_ngn,COALESCE(SUM(CASE WHEN eligibility_status='eligible' THEN coin_total ELSE 0 END),0) AS eligible_gift_coins,COALESCE(SUM(CASE WHEN eligibility_status='ineligible' THEN coin_total ELSE 0 END),0) AS ineligible_gift_coins FROM live_gift_financial_allocations").first(),
      env.DB.prepare("SELECT account_key,balance_coins,balance_coins*15 AS balance_ngn FROM live_gift_wallets WHERE account_key IN ('platform:live-operating-reserve','platform:live-owner-share')").all(),
      env.DB.prepare("SELECT COALESCE(SUM(balance_coins),0) AS unspent_viewer_coins FROM live_gift_wallets WHERE account_type='user'").first(),
      env.DB.prepare("SELECT COALESCE(SUM(coin_total),0) AS gift_coins,COALESCE(SUM(amount_ngn),0) AS gift_value_ngn,COALESCE(SUM(listener_coins),0) AS listener_coins,COALESCE(SUM(reserve_coins),0) AS reserve_coins,COALESCE(SUM(owner_coins),0) AS owner_coins,COALESCE(SUM(listener_coins),0)*15 AS listener_value_ngn,COALESCE(SUM(reserve_coins),0)*15 AS reserve_value_ngn,COALESCE(SUM(owner_coins),0)*15 AS owner_value_ngn FROM live_listener_gift_financial_allocations").first()
    ]);
    return json({ok:true,currency:"NGN",coin_price_ngn:15,allocation_percentages:{eligible_artist:40,operating_reserve:20,owner:40,ineligible_artist:0,ineligible_reserve:20,ineligible_owner:80},gift_totals:totals,listener_host_allocation_percentages:{listener:20,operating_reserve:20,owner:60},listener_host_gift_totals:listenerHostTotals,platform_accounts:accounts.results||[],unspent_viewer_coins:Number(unspent?.unspent_viewer_coins||0),unspent_viewer_value_ngn:Number(unspent?.unspent_viewer_coins||0)*15,bank_transfers_enabled:false,bank_destination_configured:false},200,cors);
  }
  if (path === "/api/live/discover" && request.method === "GET") {
    const staleCutoff = new Date(Date.now() - 60000).toISOString();
    await env.DB.prepare(
      "UPDATE live_sessions SET status='ended',ended_at=?,updated_at=? WHERE status='live' AND id IN (" +
      "SELECT l.id FROM live_sessions l JOIN artists a ON a.id=l.artist_id LEFT JOIN live_participants p ON p.live_session_id=l.id AND p.role='host' " +
      "WHERE a.suspended<>0 OR p.id IS NULL OR p.left_at IS NOT NULL OR p.last_seen_at<?)"
    ).bind(now, now, staleCutoff).run();
    await env.DB.prepare(
      "UPDATE live_participants SET left_at=?,last_seen_at=? WHERE left_at IS NULL AND live_session_id IN " +
      "(SELECT id FROM live_sessions WHERE status='ended' AND ended_at=?)"
    ).bind(now, now, now).run();
    const cutoff = new Date(Date.now() - 45000).toISOString();
    const rows = await env.DB.prepare(
      "SELECT l.id,l.title,l.cover_url,l.room_name,l.started_at,a.id AS artist_id,a.artist_name," +
      "(SELECT COUNT(*) FROM live_participants p WHERE p.live_session_id=l.id AND p.role='viewer' AND p.left_at IS NULL AND p.last_seen_at>=?) AS viewer_count " +
      "FROM live_sessions l JOIN artists a ON a.id=l.artist_id WHERE l.status='live' AND a.suspended=0 " +
      "ORDER BY l.started_at DESC LIMIT 50"
    ).bind(cutoff).all();
    return json({ lives: rows.results || [] }, 200, cors);
  }
  if (meStatus && request.method === "GET") {
    const row = await env.DB.prepare(
      "SELECT l.id,l.title,l.cover_url,l.room_name,l.status,l.started_at,l.ended_at,a.artist_name " +
      "FROM live_sessions l JOIN artists a ON a.id=l.artist_id WHERE l.host_user_id=? AND l.status='live' ORDER BY l.started_at DESC LIMIT 1"
    ).bind(session.user_id).first();
    return json({ live: row || null }, 200, cors);
  }
  if (path === "/api/me/live/start" && request.method === "POST") {
    const body = await readJson(request);
    const title = cleanText(body?.title, 120, true);
    const artist = await env.DB.prepare(
      "SELECT id,artist_name,status,suspended FROM artists WHERE user_id=? LIMIT 1"
    ).bind(session.user_id).first();
    if (!artist || artist.status !== "approved" || artist.suspended) {
      return json({ error: "An approved, active artist account is required to go LIVE." }, 403, cors);
    }
    const existing = await env.DB.prepare(
      "SELECT id FROM live_sessions WHERE host_user_id=? AND status='live' LIMIT 1"
    ).bind(session.user_id).first();
    if (existing) return json({ error: "You already have a live broadcast running." }, 409, cors);
    const id = crypto.randomUUID();
    const roomName = "alu-live-" + id;
    let access;
    try { access = await createLiveKitAccessToken(env, session.user_id, roomName, true); }
    catch (error) {
      if (error?.message === "LIVEKIT_NOT_CONFIGURED") return json({ error: "LIVE_STREAM_PROVIDER_NOT_CONFIGURED" }, 503, cors);
      throw error;
    }
    await env.DB.prepare(
      "INSERT INTO live_sessions (id,artist_id,host_user_id,room_name,title,status,started_at,created_at,updated_at) VALUES (?,?,?,?,?,'live',?,?,?)"
    ).bind(id, artist.id, session.user_id, roomName, title, now, now, now).run();
    await env.DB.prepare(
      "INSERT INTO live_participants (id,live_session_id,user_id,role,joined_at,last_seen_at,left_at) VALUES (?,?,?,'host',?,?,NULL) " +
      "ON CONFLICT(live_session_id,user_id) DO UPDATE SET role='host',joined_at=excluded.joined_at,last_seen_at=excluded.last_seen_at,left_at=NULL"
    ).bind(crypto.randomUUID(), id, session.user_id, now, now).run();
    return json({ live: { id, title, room_name: roomName, artist_name: artist.artist_name, started_at: now }, token: access.token, server_url: access.serverUrl }, 201, cors);
  }
  if (path === "/api/me/live/end" && request.method === "POST") {
    const body = await readJson(request);
    const liveId = cleanText(body?.live_id, 80, true);
    const row = await env.DB.prepare(
      "SELECT id FROM live_sessions WHERE id=? AND host_user_id=? AND status='live' LIMIT 1"
    ).bind(liveId, session.user_id).first();
    if (!row) return json({ error: "Your active live session was not found." }, 404, cors);
    await env.DB.batch([
      env.DB.prepare("UPDATE live_sessions SET status='ended',ended_at=?,updated_at=? WHERE id=? AND host_user_id=? AND status='live'").bind(now, now, liveId, session.user_id),
      env.DB.prepare("UPDATE live_participants SET left_at=?,last_seen_at=? WHERE live_session_id=? AND left_at IS NULL").bind(now, now, liveId)
    ]);
    return json({ ok: true, ended_at: now }, 200, cors);
  }

  const privateRoomMatch = /^\/api\/live\/([0-9a-f-]{36})\/private-room$/.exec(path);
  if (privateRoomMatch && (request.method === "GET" || request.method === "POST")) {
    const liveId = privateRoomMatch[1];
    const liveRoom = await env.DB.prepare("SELECT id,artist_id,host_user_id,status FROM live_sessions WHERE id=? LIMIT 1").bind(liveId).first();
    if (!liveRoom) return json({ error: "LIVE_ROOM_NOT_FOUND" }, 404, cors);
    if (liveRoom.status !== "live") return json({ error: "This LIVE room has ended." }, 410, cors);
    if (session.user_id === liveRoom.host_user_id && request.method === "GET") {
      const rooms = await env.DB.prepare("SELECT r.id,r.audience_user_id,r.updated_at,COALESCE(NULLIF(p.display_name,''),'Audience member') AS audience_name,(SELECT m.message FROM live_private_messages m WHERE m.room_id=r.id ORDER BY m.created_at DESC LIMIT 1) AS last_message FROM live_private_message_rooms r LEFT JOIN profiles p ON p.id=r.audience_user_id WHERE r.live_session_id=? AND r.artist_user_id=? AND r.status='open' ORDER BY r.updated_at DESC LIMIT 100").bind(liveId,session.user_id).all();
      return json({ rooms: rooms.results || [] }, 200, cors);
    }
    if (session.user_id !== liveRoom.host_user_id && request.method === "POST") {
      const participant = await env.DB.prepare("SELECT id FROM live_participants WHERE live_session_id=? AND user_id=? AND role='viewer' AND left_at IS NULL LIMIT 1").bind(liveId,session.user_id).first();
      if (!participant) return json({ error: "Join this LIVE before starting a private message." }, 403, cors);
      let room = await env.DB.prepare("SELECT id,status FROM live_private_message_rooms WHERE live_session_id=? AND audience_user_id=? LIMIT 1").bind(liveId,session.user_id).first();
      if (!room) {
        const roomId=crypto.randomUUID();
        await env.DB.prepare("INSERT OR IGNORE INTO live_private_message_rooms (id,live_session_id,artist_id,artist_user_id,audience_user_id,status,created_at,updated_at) VALUES (?,?,?,?,?,'open',?,?)").bind(roomId,liveId,liveRoom.artist_id,liveRoom.host_user_id,session.user_id,now,now).run();
        room=await env.DB.prepare("SELECT id,status FROM live_private_message_rooms WHERE live_session_id=? AND audience_user_id=? LIMIT 1").bind(liveId,session.user_id).first();
      }
      if (!room || room.status!=="open") return json({ error: "This private conversation is unavailable." }, 409, cors);
      return json({ room: { id: room.id, audience_user_id: session.user_id, artist_user_id: liveRoom.host_user_id } }, 200, cors);
    }
    return json({ error: "You are not allowed to open this private room." }, 403, cors);
  }
  const privateMessagesMatch = /^\/api\/private-message-rooms\/([0-9a-f-]{36})\/messages$/.exec(path);
  if (privateMessagesMatch && (request.method === "GET" || request.method === "POST")) {
    const roomId=privateMessagesMatch[1];
    const room=await env.DB.prepare("SELECT id,artist_user_id,audience_user_id,status FROM live_private_message_rooms WHERE id=? LIMIT 1").bind(roomId).first();
    if(!room)return json({error:"PRIVATE_ROOM_NOT_FOUND"},404,cors);
    if(session.user_id!==room.artist_user_id&&session.user_id!==room.audience_user_id)return json({error:"You are not a member of this private conversation."},403,cors);
    if(room.status!=="open")return json({error:"This private conversation is closed."},410,cors);
    if(request.method==="GET"){
      const rows=await env.DB.prepare("SELECT m.id,m.sender_user_id,m.message,m.created_at,m.attachment_type,CASE WHEN m.attachment_key IS NOT NULL THEN 1 ELSE 0 END AS has_attachment,COALESCE(NULLIF(a.artist_name,''),NULLIF(p.display_name,''),'Member') AS display_name FROM live_private_messages m LEFT JOIN artists a ON a.user_id=m.sender_user_id LEFT JOIN profiles p ON p.id=m.sender_user_id WHERE m.room_id=? ORDER BY m.created_at DESC LIMIT 100").bind(roomId).all();
      return json({messages:(rows.results||[]).reverse()},200,cors);
    }
    const body=await readJson(request);
    const message=typeof body?.message==="string"?body.message.trim().slice(0,2000):"";
    const attachmentKey=typeof body?.attachment_key==="string"?body.attachment_key.trim():"";
    let attachmentType=null;
    if(attachmentKey){
      const prefix="private-messages/"+roomId+"/"+session.user_id+"/";
      if(!attachmentKey.startsWith(prefix)||attachmentKey.length>500)return json({error:"Invalid private picture upload."},400,cors);
      const stored=await env.MARKETPLACE_BUCKET.head(attachmentKey);
      attachmentType=String(stored?.httpMetadata?.contentType||"").toLowerCase();
      if(!stored||!IMAGE_TYPES.has(attachmentType))return json({error:"Private picture could not be verified in storage."},400,cors);
    }
    const storedMessage=message||(attachmentKey?"Photo":"");
    if(!storedMessage)return json({error:"Type a private message or attach a picture first."},400,cors);
    const recent=await env.DB.prepare("SELECT id FROM live_private_messages WHERE sender_user_id=? AND created_at>=? ORDER BY created_at DESC LIMIT 1").bind(session.user_id,new Date(Date.now()-900).toISOString()).first();
    if(recent)return json({error:"Please wait a moment before sending another message."},429,cors);
    const id=crypto.randomUUID();
    await env.DB.batch([env.DB.prepare("INSERT INTO live_private_messages (id,room_id,sender_user_id,message,attachment_key,attachment_type,created_at) VALUES (?,?,?,?,?,?,?)").bind(id,roomId,session.user_id,storedMessage,attachmentKey||null,attachmentType,now),env.DB.prepare("UPDATE live_private_message_rooms SET updated_at=? WHERE id=?").bind(now,roomId)]);
    return json({ok:true,message:{id,sender_user_id:session.user_id,message:storedMessage,has_attachment:!!attachmentKey,attachment_type:attachmentType,created_at:now}},201,cors);
  }
  const privateMediaMatch = /^\/api\/private-message-rooms\/([0-9a-f-]{36})\/media\/([0-9a-f-]{36})$/.exec(path);
  if (privateMediaMatch && request.method === "GET") {
    const roomId=privateMediaMatch[1],messageId=privateMediaMatch[2];
    const member=await env.DB.prepare("SELECT id FROM live_private_message_rooms WHERE id=? AND status='open' AND (artist_user_id=? OR audience_user_id=?) LIMIT 1").bind(roomId,session.user_id,session.user_id).first();
    if(!member)return json({error:"You are not a member of this private conversation."},403,cors);
    const row=await env.DB.prepare("SELECT attachment_key,attachment_type FROM live_private_messages WHERE id=? AND room_id=? LIMIT 1").bind(messageId,roomId).first();
    if(!row?.attachment_key)return json({error:"Private picture not found."},404,cors);
    const object=await env.MARKETPLACE_BUCKET.get(row.attachment_key);
    if(!object)return json({error:"Private picture is no longer available."},404,cors);
    const bytes=new Uint8Array(await object.arrayBuffer());let binary="";
    for(let i=0;i<bytes.length;i+=0x8000)binary+=String.fromCharCode(...bytes.subarray(i,i+0x8000));
    return json({data_url:"data:"+row.attachment_type+";base64,"+btoa(binary)},200,cors);
  }
  const match = /^\/api\/live\/([0-9a-f-]{36})(?:\/(join|leave|heartbeat|chat|like|gifts))?$/.exec(path);
  if (!match) return null;
  const liveId = match[1], action = match[2] || "";
  const live = await env.DB.prepare(
    "SELECT l.id,l.artist_id,l.host_user_id,l.room_name,l.title,l.status,l.started_at,a.artist_name,a.suspended " +
    "FROM live_sessions l JOIN artists a ON a.id=l.artist_id WHERE l.id=? LIMIT 1"
  ).bind(liveId).first();
  if (!live) return json({ error: "LIVE_ROOM_NOT_FOUND" }, 404, cors);
  if (live.suspended) return json({ error: "This artist's LIVE access is unavailable." }, 410, cors);
  if (action === "join" && request.method === "POST") {
    if (live.status !== "live") return json({ error: "This live broadcast has ended." }, 410, cors);
    const host = live.host_user_id === session.user_id;
    let access;
    try { access = await createLiveKitAccessToken(env, session.user_id, live.room_name, host); }
    catch (error) { if (error?.message === "LIVEKIT_NOT_CONFIGURED") return json({ error: "LIVE_STREAM_PROVIDER_NOT_CONFIGURED" }, 503, cors); throw error; }
    await env.DB.prepare(
      "INSERT INTO live_participants (id,live_session_id,user_id,role,joined_at,last_seen_at,left_at) VALUES (?,?,?,?,?,?,NULL) " +
      "ON CONFLICT(live_session_id,user_id) DO UPDATE SET role=excluded.role,last_seen_at=excluded.last_seen_at,left_at=NULL"
    ).bind(crypto.randomUUID(), liveId, session.user_id, host ? "host" : "viewer", now, now).run();
    const likeCount = await env.DB.prepare("SELECT (SELECT COUNT(*) FROM live_likes WHERE live_session_id=?) + (SELECT COUNT(*) FROM live_like_events WHERE live_session_id=?) AS total").bind(liveId, liveId).first();
    return json({ live: { ...live, like_count: Number(likeCount?.total || 0) }, role: host ? "host" : "viewer", token: access.token, server_url: access.serverUrl }, 200, cors);
  }
  if (action === "leave" && request.method === "POST") {
    await env.DB.prepare("UPDATE live_participants SET left_at=?,last_seen_at=? WHERE live_session_id=? AND user_id=?").bind(now, now, liveId, session.user_id).run();
    return json({ ok: true }, 200, cors);
  }
  if (action === "heartbeat" && request.method === "POST") {
    const updated = await env.DB.prepare(
      "UPDATE live_participants SET last_seen_at=? WHERE live_session_id=? AND user_id=? AND left_at IS NULL"
    ).bind(now, liveId, session.user_id).run();
    if (!updated.meta?.changes) return json({ error: "Join this live room first." }, 403, cors);
    const cutoff = new Date(Date.now() - 45000).toISOString();
    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS total FROM live_participants WHERE live_session_id=? AND role='viewer' AND left_at IS NULL AND last_seen_at>=?"
    ).bind(liveId, cutoff).first();
    const likes = await env.DB.prepare("SELECT (SELECT COUNT(*) FROM live_likes WHERE live_session_id=?) + (SELECT COUNT(*) FROM live_like_events WHERE live_session_id=?) AS total").bind(liveId, liveId).first();
    return json({ ok: true, viewer_count: Number(count?.total || 0), likes: Number(likes?.total || 0) }, 200, cors);
  }
  if (action === "chat" && (request.method === "GET" || request.method === "POST")) {
    const participant = await env.DB.prepare(
      "SELECT id FROM live_participants WHERE live_session_id=? AND user_id=? AND left_at IS NULL LIMIT 1"
    ).bind(liveId, session.user_id).first();
    if (!participant) return json({ error: "Join this live room before using chat." }, 403, cors);
    if (request.method === "GET") {
      const rows = await env.DB.prepare(
        "SELECT id,user_id,display_name,message,created_at FROM live_chat_messages WHERE live_session_id=? AND moderation_status='visible' ORDER BY created_at DESC LIMIT 50"
      ).bind(liveId).all();
      return json({ messages: (rows.results || []).reverse() }, 200, cors);
    }
    const body = await readJson(request);
    const message = typeof body?.message === "string" ? body.message.trim().replace(/[\u0000-\u001f\u007f]/g, "").slice(0,500) : "";
    if (!message) return json({ error: "Enter a message first." }, 400, cors);
    const recent = await env.DB.prepare(
      "SELECT id FROM live_chat_messages WHERE user_id=? AND created_at>=? ORDER BY created_at DESC LIMIT 1"
    ).bind(session.user_id, new Date(Date.now()-1200).toISOString()).first();
    if (recent) return json({ error: "Please wait a moment before sending another comment." }, 429, cors);
    const profile = await env.DB.prepare(
      "SELECT COALESCE(NULLIF(a.artist_name,''),NULLIF(p.display_name,''),'Member') AS display_name " +
      "FROM app_users u LEFT JOIN artists a ON a.user_id=u.user_id LEFT JOIN profiles p ON p.id=u.user_id WHERE u.user_id=? LIMIT 1"
    ).bind(session.user_id).first();
    const id = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO live_chat_messages (id,live_session_id,user_id,display_name,message,moderation_status,created_at) VALUES (?,?,?,?,?,'visible',?)"
    ).bind(id, liveId, session.user_id, profile?.display_name || "Member", message, now).run();
    return json({ message: { id, user_id: session.user_id, display_name: profile?.display_name || "Member", message, created_at: now } }, 201, cors);
  }
  if (action === "gifts" && request.method === "GET") {
    const gifts=await env.DB.prepare("SELECT gift_key,name,coin_cost,animation_key,is_active,sort_order FROM live_gift_catalog ORDER BY sort_order ASC").all();
    return json({gifts:gifts.results||[]},200,cors);
  }
  if (action === "gifts" && request.method === "POST") {
    if(live.status!=="live")return json({error:"This LIVE has ended."},410,cors);
    if(live.host_user_id===session.user_id)return json({error:"Hosts cannot send gifts to their own LIVE."},400,cors);
    const participant=await env.DB.prepare("SELECT id FROM live_participants WHERE live_session_id=? AND user_id=? AND role='viewer' AND left_at IS NULL LIMIT 1").bind(liveId,session.user_id).first();
    if(!participant)return json({error:"Join this LIVE before sending a gift."},403,cors);
    const body=await readJson(request),giftKey=cleanText(body?.gift_key,40,true);
    const gift=await env.DB.prepare("SELECT gift_key,name,coin_cost,animation_key FROM live_gift_catalog WHERE gift_key=? AND is_active=1 LIMIT 1").bind(giftKey).first();
    if(!gift)return json({error:"This gift is not available yet."},404,cors);
    const platformShareBps=Number(env.LIVE_GIFT_PLATFORM_FEE_BPS);
    if(platformShareBps!==6000)return json({error:"LIVE gifts remain closed until the approved 40/20/40 revenue allocation is configured."},503,cors);
    const totalCoins=Number(gift.coin_cost);
    if(!Number.isSafeInteger(totalCoins)||totalCoins<=0||totalCoins%5!==0)return json({error:"This gift cannot be split exactly under the approved revenue allocation."},409,cors);
    const subscription=await env.DB.prepare("SELECT plan,status,starts_at,expires_at FROM artist_pro_subscriptions WHERE user_id=? LIMIT 1").bind(live.host_user_id).first();
    const subscriptionActive=!!subscription&&subscription.status==="active"&&["Monthly","Yearly"].includes(subscription.plan)&&Date.parse(subscription.starts_at)<=Date.now()&&Date.parse(subscription.expires_at)>Date.now();
    const campaign=await env.DB.prepare("SELECT c.id FROM ad_campaigns c WHERE c.user_id=? AND c.status IN ('approved','completed') AND EXISTS (SELECT 1 FROM ad_campaign_payments p WHERE p.campaign_id=c.id AND p.user_id=c.user_id AND p.status='paid') AND EXISTS (SELECT 1 FROM ad_campaign_events e WHERE e.campaign_id=c.id AND e.event_type='impression') LIMIT 1").bind(live.host_user_id).first();
    const artistEligible=subscriptionActive&&!!campaign;
    const artistShare=artistEligible?Math.floor(totalCoins*0.40):0;
    const reserveShare=Math.floor(totalCoins*0.20);
    const ownerShare=totalCoins-artistShare-reserveShare;
    const senderKey="user:"+session.user_id;
    const reserveKey="platform:live-operating-reserve",ownerKey="platform:live-owner-share";
    const txId=crypto.randomUUID(),reference="livegift:"+txId,amountNgn=totalCoins*15;
    await env.DB.batch([
      env.DB.prepare("INSERT OR IGNORE INTO live_gift_wallets (account_key,account_type,owner_user_id,balance_coins,created_at,updated_at) VALUES (?,'user',?,0,?,?)").bind(senderKey,session.user_id,now,now),
      env.DB.prepare("INSERT OR IGNORE INTO live_gift_wallets (account_key,account_type,owner_user_id,balance_coins,created_at,updated_at) VALUES (?,'platform',NULL,0,?,?)").bind(reserveKey,now,now),
      env.DB.prepare("INSERT OR IGNORE INTO live_gift_wallets (account_key,account_type,owner_user_id,balance_coins,created_at,updated_at) VALUES (?,'platform',NULL,0,?,?)").bind(ownerKey,now,now),
      env.DB.prepare("INSERT INTO live_gift_transactions (id,reference,transaction_type,live_session_id,sender_user_id,recipient_user_id,gift_key,coin_amount,created_at) SELECT ?,?,'gift',?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM live_gift_wallets WHERE account_key=? AND balance_coins>=?) AND EXISTS (SELECT 1 FROM live_gift_catalog WHERE gift_key=? AND is_active=1)").bind(txId,reference,liveId,session.user_id,live.host_user_id,gift.gift_key,totalCoins,now,senderKey,totalCoins,gift.gift_key),
      env.DB.prepare("UPDATE live_gift_wallets SET balance_coins=balance_coins-?,updated_at=? WHERE account_key=? AND balance_coins>=? AND EXISTS (SELECT 1 FROM live_gift_transactions WHERE id=?)").bind(totalCoins,now,senderKey,totalCoins,txId),
      env.DB.prepare("INSERT INTO live_artist_cash_ledger (id,transaction_id,artist_user_id,amount_ngn,coin_equivalent,created_at) SELECT ?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM live_gift_transactions WHERE id=?) AND ?>0").bind(crypto.randomUUID(),txId,live.host_user_id,artistShare*15,artistShare,now,txId,artistShare),
      env.DB.prepare("UPDATE live_gift_wallets SET balance_coins=balance_coins+?,updated_at=? WHERE account_key=? AND EXISTS (SELECT 1 FROM live_gift_transactions WHERE id=?)").bind(reserveShare,now,reserveKey,txId),
      env.DB.prepare("UPDATE live_gift_wallets SET balance_coins=balance_coins+?,updated_at=? WHERE account_key=? AND EXISTS (SELECT 1 FROM live_gift_transactions WHERE id=?)").bind(ownerShare,now,ownerKey,txId),
      env.DB.prepare("INSERT INTO live_gift_ledger (id,transaction_id,account_key,amount_coins,created_at) SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM live_gift_transactions WHERE id=?) AND ?<>0").bind(crypto.randomUUID(),txId,senderKey,-totalCoins,now,txId,-totalCoins),
      env.DB.prepare("INSERT INTO live_gift_ledger (id,transaction_id,account_key,amount_coins,created_at) SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM live_gift_transactions WHERE id=?) AND ?<>0").bind(crypto.randomUUID(),txId,reserveKey,reserveShare,now,txId,reserveShare),
      env.DB.prepare("INSERT INTO live_gift_ledger (id,transaction_id,account_key,amount_coins,created_at) SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM live_gift_transactions WHERE id=?) AND ?<>0").bind(crypto.randomUUID(),txId,ownerKey,ownerShare,now,txId,ownerShare),
      env.DB.prepare("INSERT INTO live_gift_financial_allocations (id,transaction_id,coin_total,amount_ngn,artist_coins,reserve_coins,owner_coins,eligibility_status,created_at) SELECT ?,?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM live_gift_transactions WHERE id=?)").bind(crypto.randomUUID(),txId,totalCoins,amountNgn,artistShare,reserveShare,ownerShare,artistEligible?"eligible":"ineligible",now,txId)
    ]);
    const result=await env.DB.prepare("SELECT id FROM live_gift_transactions WHERE id=?").bind(txId).first();
    if(!result)return json({error:"Not enough coins in your wallet."},409,cors);
    const balance=await env.DB.prepare("SELECT balance_coins FROM live_gift_wallets WHERE account_key=?").bind(senderKey).first();
    return json({ok:true,gift:{gift_key:gift.gift_key,name:gift.name,coin_cost:gift.coin_cost,animation_key:gift.animation_key},balance_coins:Number(balance?.balance_coins||0),transaction_id:txId},201,cors);
  }
  if (action === "like" && request.method === "POST") {
    const participant = await env.DB.prepare(
      "SELECT id FROM live_participants WHERE live_session_id=? AND user_id=? AND left_at IS NULL LIMIT 1"
    ).bind(liveId, session.user_id).first();
    if (!participant) return json({ error: "Join this live room before liking." }, 403, cors);
    await env.DB.prepare(
      "INSERT INTO live_like_events (id,live_session_id,user_id,created_at) VALUES (?,?,?,?)"
    ).bind(crypto.randomUUID(), liveId, session.user_id, now).run();
    const count = await env.DB.prepare("SELECT (SELECT COUNT(*) FROM live_likes WHERE live_session_id=?) + (SELECT COUNT(*) FROM live_like_events WHERE live_session_id=?) AS total").bind(liveId, liveId).first();
    return json({ ok: true, likes: Number(count?.total || 0) }, 200, cors);
  }
  return json({ error: "Method not allowed" }, 405, cors);
}


async function runScheduledLiveReservePayout(env, scheduledAt) {
  if (env.LIVE_RESERVE_AUTO_PAYOUTS_ENABLED !== "true" || env.LIVE_RESERVE_PAYOUTS_ENABLED !== "true") return;
  const secret = String(env.PAYSTACK_SECRET_KEY || "");
  if (!secret) return;
  const settings = await env.DB.prepare("SELECT paystack_recipient_code, verified_at FROM live_reserve_payout_settings WHERE id='primary' LIMIT 1").first();
  const recipientCode = String(settings?.paystack_recipient_code || "").trim();
  if (!recipientCode || !settings?.verified_at) return;
  const [wallet, pending] = await Promise.all([
    env.DB.prepare("SELECT balance_coins FROM live_gift_wallets WHERE account_key='platform:live-operating-reserve' LIMIT 1").first(),
    env.DB.prepare("SELECT COALESCE(SUM(reserve_coins),0) AS reserved_coins FROM live_reserve_payouts WHERE status IN ('initiating','queued','processing','unknown')").first()
  ]);
  const availableCoins = Math.max(0, Number(wallet?.balance_coins || 0) - Number(pending?.reserved_coins || 0));
  if (!Number.isSafeInteger(availableCoins) || availableCoins < 1) return;
  const amountNgn = availableCoins * 15;
  if (!Number.isSafeInteger(amountNgn) || !Number.isSafeInteger(amountNgn * 100)) return;
  const now = new Date(scheduledAt || Date.now()).toISOString();
  const id = crypto.randomUUID();
  const reference = "alu-reserve-" + Date.now() + "-" + crypto.randomUUID().replace(/-/g, "").slice(0, 12);
  try {
    await env.DB.prepare("INSERT INTO live_reserve_payouts (id,reserve_coins,amount_ngn,currency,reference,status,requested_at,updated_at) VALUES (?,?,?,'NGN',?,'initiating',?,?)").bind(id, availableCoins, amountNgn, reference, now, now).run();
  } catch (error) {
    // The active-payout uniqueness constraint is the final duplicate-payment guard.
    return;
  }
  let responseData;
  try {
    const response = await fetch("https://api.paystack.co/transfer", {
      method: "POST",
      headers: { Authorization: "Bearer " + secret, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({
        source: "balance",
        amount: amountNgn * 100,
        recipient: recipientCode,
        currency: "NGN",
        reference,
        reason: "Artist Level Up LIVE Operations Reserve scheduled settlement"
      })
    });
    responseData = await response.json().catch(() => ({}));
    if (!response.ok || responseData.status !== true || !responseData.data) {
      const definiteRejection = response.status >= 400 && response.status < 500 && responseData.status === false;
      await env.DB.prepare("UPDATE live_reserve_payouts SET status=?,failure_reason=?,updated_at=? WHERE id=? AND status='initiating'")
        .bind(definiteRejection ? "failed" : "unknown", cleanText(responseData.message || "Paystack did not confirm the scheduled Reserve payout.", 240, true), new Date().toISOString(), id).run();
      return;
    }
  } catch (error) {
    await env.DB.prepare("UPDATE live_reserve_payouts SET status='unknown',failure_reason='Paystack response was not received. Verify this reference before retrying.',updated_at=? WHERE id=? AND status='initiating'")
      .bind(new Date().toISOString(), id).run();
    return;
  }
  const data = responseData.data;
  if (String(data.reference || "") !== reference || Number(data.amount) !== amountNgn * 100 || String(data.currency || "") !== "NGN") {
    await env.DB.prepare("UPDATE live_reserve_payouts SET status='unknown',failure_reason='Paystack response did not match the requested reference, amount or currency.',updated_at=? WHERE id=? AND status='initiating'")
      .bind(new Date().toISOString(), id).run();
    return;
  }
  const providerStatus = String(data.status || "pending").toLowerCase();
  const transferCode = data.transfer_code || null;
  const nextStatus = providerStatus === "otp" ? "queued" : providerStatus === "failed" || providerStatus === "abandoned" ? "failed" : "processing";
  const updatedAt = new Date().toISOString();
  await env.DB.prepare("UPDATE live_reserve_payouts SET status=?,paystack_transfer_code=?,failure_reason=?,processed_at=COALESCE(processed_at,?),updated_at=? WHERE id=? AND status='initiating'")
    .bind(nextStatus, transferCode, nextStatus === "failed" ? cleanText(data.failures?.message || data.gateway_response || providerStatus, 240, true) : null, updatedAt, updatedAt, id).run();
  if (providerStatus === "success") {
    await applyLiveReserveTransferEvent(env, { ...data, id, reserve_coins: availableCoins, reference }, "transfer.success", data, "scheduled-init:" + reference + ":" + String(transferCode || ""));
  }
}


async function customerCareRoute(request, env, cors) {
  if (request.method !== "POST") return json({ error: "Method not allowed" }, 405, cors);
  if (!env.AI || typeof env.AI.run !== "function") {
    return json({ error: "Customer Care AI is temporarily unavailable." }, 503, cors);
  }
  try {
    const body = await readJson(request);
    const subject = typeof body.subject === "string" ? body.subject.trim().slice(0, 300) : "";
    const message = typeof body.message === "string" ? body.message.trim().slice(0, 6000) : "";
    if (!message) return json({ error: "Please describe the problem first." }, 400, cors);
    const history = Array.isArray(body.history) ? body.history.slice(-12).map((item) => ({
      role: item && item.role === "assistant" ? "assistant" : "user",
      content: String(item && item.content || "").slice(0, 4000)
    })).filter((item) => item.content) : [];
    const system = [
      "You are the official Artist Level Up Customer Care AI Agent.",
      "Help Artist Level Up users solve app problems clearly, safely and step by step.",
      "The app includes artist and user accounts, registration, login, Global Feed, uploads, songs and beats, video uploads, Studio, Beat Marketplace, Paystack payments, downloads, privacy settings and cloud saving/sync.",
      "Identify the likely feature, ask for the exact on-screen message when needed, give one or two concrete checks at a time, and explain what the user should tap next.",
      "Use the user's wording and Nigerian English/Pidgin naturally when helpful, while remaining clear and professional.",
      "Never ask for passwords, PINs, OTPs, card numbers, secret keys, recovery codes or other credentials.",
      "Never claim you changed code, accessed an account, checked a database, processed a payment or performed an action unless a real tool actually did it.",
      "If the issue needs an app-side code fix or staff intervention, say so clearly and gather the exact error and steps that caused it.",
      "For cloud messages such as Saved on this device or Cloud will retry, distinguish local saving from cloud synchronization and ask what type of item is affected before giving targeted steps.",
      "For payment issues, never request card details. Ask for a transaction reference only if the user is comfortable sharing a non-secret reference.",
      "Do not invent app buttons or settings. If unsure a control exists, say so and ask what the user currently sees.",
      "Keep answers concise but useful. Do not dump a long checklist unless the user asks for detail."
    ].join(" ");
    const messages = [
      { role: "system", content: system },
      ...history,
      { role: "user", content: (subject ? "Subject: " + subject + "\n" : "") + message }
    ];
    const result = await env.AI.run("@cf/meta/llama-3.3-70b-instruct-fp8-fast", {
      messages,
      max_tokens: 1200,
      temperature: 0.2
    });
    const reply = result?.response || result?.choices?.[0]?.message?.content;
    if (typeof reply !== "string" || !reply.trim()) {
      console.error("V101 Customer Care AI returned an empty response");
      return json({ error: "Customer Care AI could not prepare a reply. Please try again." }, 502, cors);
    }
    return json({ reply: reply.trim() }, 200, cors);
  } catch (error) {
    if (["JSON_REQUIRED", "BODY_TOO_LARGE", "INVALID_JSON"].includes(error?.message)) {
      const status = error.message === "BODY_TOO_LARGE" ? 413 : 400;
      return json({ error: error.message }, status, cors);
    }
    console.error("V101 Customer Care AI request failed", error);
    return json({ error: "Customer Care AI is temporarily unavailable. Please try again." }, 502, cors);
  }
}
__name(customerCareRoute, "customerCareRoute");

var worker_default = {
  async scheduled(controller, env) {
    const now = new Date(controller?.scheduledTime || Date.now());
    const nowIso = now.toISOString();
    const pad = n => String(n).padStart(2,"0");
    // Reserve settlement runs only on its dedicated daily cron, not on the existing monthly competition triggers.
    if (controller?.cron === "10 0 * * *") {
      try { await runScheduledLiveReservePayout(env, nowIso); } catch (error) { console.error("V101 scheduled LIVE Reserve settlement failed", error); }
    }
    if (controller?.cron === "5 0 21 * *" && now.getUTCDate() === 21) {
      const monthKey = now.getUTCFullYear()+"-"+pad(now.getUTCMonth()+1);
      const y=now.getUTCFullYear(),m=now.getUTCMonth();
      const monthStart=new Date(Date.UTC(y,m,1)).toISOString();
      const qualificationEnd=new Date(Date.UTC(y,m,20,23,59,59,999)).toISOString();
      const votingEnd=new Date(Date.UTC(y,m+1,0,23,59,59,999)).toISOString();
      await env.DB.prepare("INSERT OR IGNORE INTO monthly_artist_competitions(month_key,qualification_start,qualification_end,voting_end,status,created_at,updated_at) VALUES(?,?,?,?,'qualifying',?,?)").bind(monthKey,monthStart,qualificationEnd,votingEnd,nowIso,nowIso).run();
      await finalizeMonthlyTop20(env,monthKey,monthStart,qualificationEnd,votingEnd,nowIso);
    }
    if (controller?.cron === "5 0 1 * *" && now.getUTCDate() === 1) {
      const previous = new Date(Date.UTC(now.getUTCFullYear(),now.getUTCMonth(),0));
      const previousKey=previous.getUTCFullYear()+"-"+pad(previous.getUTCMonth()+1);
      await env.DB.prepare("UPDATE monthly_artist_competitions SET status='closed',closed_at=?,updated_at=? WHERE month_key=? AND status='voting'").bind(nowIso,nowIso,previousKey).run();
    }
  },
  async fetch(request, env) {
    const cors = corsHeaders(request, env);
    const origin = request.headers.get("Origin");
    if (origin && !allowedOrigins(env).has(origin)) {
      return json({ error: "Origin not allowed" }, 403, cors);
    }
    if (request.method === "OPTIONS") {
      if (origin && !allowedOrigins(env).has(origin)) {
        return json({ error: "Origin not allowed" }, 403, cors);
      }
      return new Response(null, { status: 204, headers: cors });
    }
    const url = new URL(request.url);
    if (url.pathname === "/api/push/public-key") { const result = await pushRoute(request, env, null, url); if (result) return result; }
    if (url.pathname.startsWith("/api/me/push/")) { const session = await validateSession(request, env); const result = await pushRoute(request, env, session, url); if (result) return result; }
    if (url.pathname === "/api/customer-care") { return await customerCareRoute(request, env, cors); }
    if (url.pathname === "/health" && request.method === "GET") {
      return json({ ok: true, service: "artist-level-up-v101", status: "online" }, 200, cors);
    }
    if (url.pathname === "/api/payments/health" && request.method === "GET") {
      const paystackKey = String(env.PAYSTACK_SECRET_KEY || "");
      const paystackMode = paystackKey.startsWith("sk_live_") ? "live" : paystackKey.startsWith("sk_test_") ? "test" : "unknown";
      return json({ paystack_configured: !!paystackKey, paystack_mode: paystackMode, webhook_url: "https://artistlevelup.com.ng/api/payments/paystack/webhook" }, 200, cors);
    }
    if (url.pathname === "/api/payments/paystack/reserve-approval") {
      return await paystackReserveApprovalRoute(request, env);
    }
    if (url.pathname === "/api/payments/paystack/webhook") {
      return await paystackWebhookRoute(request, env);
    }
    const isPrivateApkStorageRoute = url.pathname === "/api/internal/admin-apk/upload" || url.pathname === "/api/internal/admin-apk/keystore";
    if (!validConfig(env) && !isPrivateApkStorageRoute) {
      return json({ error: "Authentication service is not configured" }, 503, cors);
    }
    try {
      if (isPrivateApkStorageRoute || url.pathname === "/api/admin/android/apk") {
        const apkResult = await adminApkStorageRoute(request, env, url, cors);
        if (apkResult) return apkResult;
      }
      if (url.pathname === "/api/live/discover" || url.pathname === "/api/me/wallet" || url.pathname === "/api/admin/live/financials" || url.pathname === "/api/admin/live/payout-finalize" || url.pathname.startsWith("/api/admin/live/reserve/") || url.pathname.startsWith("/api/me/live/") || url.pathname.startsWith("/api/live/") || url.pathname.startsWith("/api/private-message-rooms/")) {
        if (url.pathname === "/api/live/discover" && request.method === "GET") {
          const listenerResult = await listenerLiveRoute(request, env, null, url);
          if (listenerResult) return listenerResult;
          const result = await artistLiveRoute(request, env, null, url);
          if (result) return result;
        } else {
          const session = await validateSession(request, env);
          if (!session) return json({ error: "Invalid or expired session" }, 401, cors);
          const reservePayoutResult=await liveReservePayoutRoute(request,env,session,url);
          if(reservePayoutResult)return reservePayoutResult;
          const livePayoutResult=await livePayoutDestinationRoute(request,env,session,url);
          if(livePayoutResult)return livePayoutResult;
          const listenerResult = await listenerLiveRoute(request, env, session, url);
          if (listenerResult) return listenerResult;
          const result = await artistLiveRoute(request, env, session, url);
          if (result) return result;
        }
      }
      if (url.pathname === "/auth/google/start" || url.pathname === "/api/auth/google/callback") {
        const result = await googleLoginRoute(request, env, url, cors);
        if (result) return result;
      }
      if (url.pathname === "/api/me/youtube/oauth/callback" && request.method === "GET") {
        const result = await artistYoutubeOauthRoute(request, env, url, cors, null);
        if (result) return result;
      }
      if (url.pathname === "/api/admin/youtube/oauth/callback" && request.method === "GET") {
        const result = await youtubeOauthRoute(request, env, url, cors, null);
        if (result) return result;
      }
      if (url.pathname === "/api/admin/google-ads/oauth/callback" && request.method === "GET") {
        const callbackState = url.searchParams.get("state") || "";
        if (callbackState) {
          const callbackHash = await hashToken2(callbackState, requirePepper(env));
          const artistYoutubePending = await env.DB.prepare("SELECT state_hash FROM artist_youtube_oauth_states WHERE state_hash = ? AND expires_at > ? AND consumed_at IS NULL LIMIT 1").bind(callbackHash, Math.floor(Date.now() / 1000)).first();
          if (artistYoutubePending) {
            const artistYoutubeCallbackUrl = new URL(url.toString());
            artistYoutubeCallbackUrl.pathname = "/api/me/youtube/oauth/callback";
            const artistYoutubeResult = await artistYoutubeOauthRoute(request, env, artistYoutubeCallbackUrl, cors, null);
            if (artistYoutubeResult) return artistYoutubeResult;
          }
          const youtubePending = await env.DB.prepare("SELECT state_hash FROM youtube_oauth_states WHERE state_hash = ? AND expires_at > ? AND consumed_at IS NULL LIMIT 1").bind(callbackHash, Math.floor(Date.now() / 1000)).first();
          if (youtubePending) {
            const youtubeCallbackUrl = new URL(url.toString());
            youtubeCallbackUrl.pathname = "/api/admin/youtube/oauth/callback";
            const youtubeResult = await youtubeOauthRoute(request, env, youtubeCallbackUrl, cors, null);
            if (youtubeResult) return youtubeResult;
          }
        }
        const result = await googleAdsOauthRoute(request, env, url, cors, null);
        if (result) return result;
      }
      if (url.pathname === "/api/me/youtube/oauth/start" || url.pathname === "/api/me/youtube/oauth/status" || url.pathname === "/api/me/youtube/oauth/disconnect") {
        const session = await validateSession(request, env);
        if (!session) return json({ error: "Invalid or expired session" }, 401, cors);
        const result = await artistYoutubeOauthRoute(request, env, url, cors, session);
        if (result) return result;
      }
      if (url.pathname === "/api/admin/youtube/oauth/start" || url.pathname === "/api/admin/youtube/oauth/status") {
        const session = await validateSession(request, env);
        if (!session) return json({ error: "Invalid or expired session" }, 401, cors);
        const result = await youtubeOauthRoute(request, env, url, cors, session);
        if (result) return result;
      }
      if (url.pathname === "/api/admin/google-ads/oauth/start" || url.pathname === "/api/admin/google-ads/oauth/status" || url.pathname === "/api/admin/google-ads/accounts" || url.pathname === "/api/admin/google-ads/customer-profile") {
        const session = await validateSession(request, env);
        if (!session) return json({ error: "Invalid or expired session" }, 401, cors);
        const result = await googleAdsOauthRoute(request, env, url, cors, session);
        if (result) return result;
      }
      if (url.pathname === "/auth/register" && request.method === "POST") {
        return await registerPasswordAccount(request, env, cors);
      }
      if (url.pathname === "/auth/resend-verification" && request.method === "POST") {
        return await resendPasswordVerification(request, env, cors);
      }
      if (url.pathname === "/auth/verify-email" && request.method === "POST") {
        return await verifyPasswordAccount(request, env, cors);
      }
      if (url.pathname === "/auth/password-reset/request" && request.method === "POST") {
        return await requestPasswordReset(request, env, cors);
      }
      if (url.pathname === "/auth/password-reset" && request.method === "POST") {
        return await resetPasswordAccount(request, env, cors);
      }
      if (url.pathname === "/auth/request-login-link" && request.method === "POST") {
        return await requestPasswordlessLogin(request, env, cors);
      }
      if (url.pathname === "/auth/verify-login-link" && request.method === "POST") {
        return await verifyPasswordlessLogin(request, env, cors, createUserSession);
      }
      if (url.pathname === "/auth/login" && request.method === "POST") {
        return await loginPasswordAccount(request, env, cors, createUserSession);
      }
      if (url.pathname === "/api/marketplace/beats") {
        const result = await marketplaceRoute(request, env, null, url);
        if (result)
          return result;
        return json({ error: "Method not allowed" }, 405, cors);
      }
      if (url.pathname === "/api/admin/songs" || url.pathname.startsWith("/api/admin/songs/")) {
        const session = await validateSession(request, env);
        if (!session)
          return json({ error: "Invalid or expired session" }, 401, cors);
        const result = await adminSongsRoute(request, env, session, url);
        if (result)
          return result;
      }
      if (url.pathname === "/api/admin/videos" || url.pathname.startsWith("/api/admin/videos/")) {
        const session = await validateSession(request, env);
        if (!session)
          return json({ error: "Invalid or expired session" }, 401, cors);
        const result = await adminVideosRoute(request, env, session, url);
        if (result)
          return result;
      }
      if (url.pathname === "/api/admin/withdrawals") {
        const session = await validateSession(request, env);
        if (!session)
          return json({ error: "Invalid or expired session" }, 401, cors);
        return await adminWithdrawalsRoute(request, env, session, url);
      }
      if (url.pathname === "/api/admin/marketplace/commissions") {
        const session = await validateSession(request, env);
        if (!session)
          return json({ error: "Invalid or expired session" }, 401, cors);
        const result = await adminCommissionRoute(request, env, session);
        if (result)
          return result;
        return json({ error: "Method not allowed" }, 405, cors);
      }
      if (url.pathname === "/api/admin/dashboard" && request.method === "GET") {
        const session = await validateSession(request, env);
        if (!session)
          return json({ error: "Invalid or expired session" }, 401, cors);
        const result = await adminDashboardRoute(request, env, session);
        if (result)
          return result;
      }
      if (url.pathname === "/api/admin/marketplace/migrate-private-masters") {
        try {
          const session = await validateSession(request, env);
          if (!session) return json({ error: "Invalid or expired session" }, 401, cors);
          if (session.role !== "admin") return json({ error: "Admin access required" }, 403, cors);
          return await adminMigrateMarketplacePrivateMastersRoute(request, env, session);
        } catch (error) {
          console.error("V101_MARKETPLACE_PRIVATE_MIGRATION_ROUTE_ERROR", error);
          const detail = String(error?.message || "Unknown migration error").replace(/[\r\n]+/g, " ").slice(0, 180);
          return json({ error: "Private master migration failed: " + detail }, 500, cors);
        }
      }
      if (url.pathname === "/api/admin/marketplace/beats" || /^\/api\/admin\/marketplace\/beats\/[0-9a-f-]{36}$/i.test(url.pathname)) {
        const session = await validateSession(request, env);
        if (!session)
          return json({ error: "Invalid or expired session" }, 401, cors);
        if (session.role !== "admin")
          return json({ error: "Admin access required" }, 403, cors);
        const result = await marketplaceBeatsRoute(request, env, session.user_id, url, true, session.role);
        if (result)
          return result;
      }
      if (url.pathname === "/api/admin/pictures" || /^\/api\/admin\/pictures\/[0-9a-f-]{36}$/i.test(url.pathname)) {
        const session = await validateSession(request, env);
        if (!session)
          return json({ error: "Invalid or expired session" }, 401, cors);
        if (session.role !== "admin")
          return json({ error: "Admin access required" }, 403, cors);
        const result = await picturePostsRoute(request, env, session.user_id, url, "admin");
        if (result)
          return result;
      }
      if (url.pathname === "/api/me/pin" || url.pathname === "/api/me/pin/verify") {
        const session = await validateSession(request, env);
        if (!session)
          return json({ error: "Invalid or expired session" }, 401, cors);
        if (url.pathname === "/api/me/pin/verify")
          return await verifyMemberAccountPin(request, env, session);
        return await memberAccountPinRoute(request, env, session);
      }
      if (url.pathname === "/api/me/pictures") {
        const session = await validateSession(request, env);
        if (!session)
          return json({ error: "Invalid or expired session" }, 401, cors);
        const result = await picturePostsRoute(request, env, session.user_id, url, "member");
        if (result)
          return result;
      }
      if (url.pathname === "/api/public/pictures" && request.method === "GET") {
        return await picturePostsRoute(request, env, null, url, "public");
      }
      if (url.pathname === "/api/marketplace/beats" && request.method === "GET") {
        const result = await marketplaceRoute(request, env, null, url);
        if (result)
          return result;
      }
      if (url.pathname === "/api/public/marketplace/beats" && request.method === "GET") {
        const result = await marketplaceBeatsRoute(request, env, null, url, false);
        if (result)
          return result;
      }
      if (url.pathname === "/api/me/course/checkout") {
        const session = await validateSession(request, env);
        if (!session)
          return json({ error: "Invalid or expired session" }, 401, cors);
        return await courseCheckoutRoute(request, env, session.user_id);
      }
      if (url.pathname === "/api/public/audio-promotions/feed" && request.method === "GET") return await publicAudioPromoFeedRoute(request,env);
      if (url.pathname === "/api/public/audio-promotions/event" && request.method === "POST") return await audioPromoEventRoute(request,env);
      if (url.pathname.startsWith("/api/public/audio-promotions/audio/")) return await audioPromoAudioRoute(request,env,url);
      if (url.pathname === "/api/me/audio-promotions/upload" || url.pathname === "/api/me/audio-promotions/upload-intent" || url.pathname === "/api/me/audio-promotions" || url.pathname === "/api/me/audio-promotions/checkout" || url.pathname === "/api/me/audio-promotions/verify") {
        const session=await validateSession(request,env);
        if(!session) return json({error:"Invalid or expired session"},401,cors);
        if(url.pathname.endsWith("/upload-intent")) return await audioPromoUploadIntentRoute(request,env,session.user_id);
        if(url.pathname.endsWith("/upload")) return await audioPromoUploadRoute(request,env,session.user_id,url);
        if(url.pathname.endsWith("/checkout")) return await audioPromoCheckoutRoute(request,env,session.user_id);
        if(url.pathname.endsWith("/verify")) return await audioPromoVerifyRoute(request,env,session.user_id);
        return await audioPromoArtistRoute(request,env,session.user_id);
      }
      if (url.pathname === "/api/admin/audio-promotions" || /^\/api\/admin\/audio-promotions\/[0-9a-f-]{36}\/review$/i.test(url.pathname)) {
        const session=await validateSession(request,env);
        if(!session) return json({error:"Invalid or expired session"},401,cors);
        return await adminAudioPromoRoute(request,env,session,url);
      }
      if (url.pathname === "/api/public/advertising/fx" && request.method === "GET") return await publicAdFxRoute(request,env);
      if (url.pathname === "/api/public/advertising/feed" && request.method === "GET") return await publicAdFeedRoute(request,env);
      if (url.pathname === "/api/public/advertising/visit" && request.method === "GET") return await publicAdLandingRoute(request,env,url);
      if (url.pathname === "/api/public/advertising/event" && request.method === "POST") return await adCampaignEventRoute(request,env);
      if (url.pathname === "/api/me/advertising/report") {
        const session=await validateSession(request,env);
        if(!session) return json({error:"Invalid or expired session"},401,cors);
        return await adCampaignReportRoute(request,env,session.user_id);
      }
      if (url.pathname === "/api/me/advertising/campaigns" || url.pathname === "/api/me/advertising/checkout" || url.pathname === "/api/me/advertising/verify") {
        const session = await validateSession(request, env);
        if (!session) return json({ error: "Invalid or expired session" }, 401, cors);
        if (url.pathname.endsWith("/checkout") || url.pathname.endsWith("/verify")) {
          return json({ error: "Advertising checkout is temporarily unavailable while campaign billing and tracking are being finalized." }, 503, cors);
        }
        return await adCampaignsRoute(request, env, session.user_id);
      }
      if (url.pathname === "/api/admin/advertising/campaigns" || /^\/api\/admin\/advertising\/campaigns\/[0-9a-f-]{36}\/review$/i.test(url.pathname)) {
        const session = await validateSession(request, env);
        if (!session) return json({ error: "Invalid or expired session" }, 401, cors);
        return await adminAdCampaignsRoute(request, env, session, url);
      }
      if (url.pathname === "/api/me/live/coins/checkout") {
        const session = await validateSession(request, env);
        if (!session) return json({ error: "Invalid or expired session" }, 401, cors);
        return await liveCoinCheckoutRoute(request, env, session.user_id);
      }
      if (url.pathname === "/api/me/artist-pro/checkout" || url.pathname === "/api/me/artist-pro/verify" || url.pathname === "/api/me/artist-pro/status") {
        const session = await validateSession(request, env);
        if (!session) return json({ error: "Invalid or expired session" }, 401, cors);
        if (url.pathname.endsWith("/checkout")) return await artistProCheckoutRoute(request, env, session.user_id);
        if (url.pathname.endsWith("/verify")) return await artistProVerifyRoute(request, env, session.user_id);
        return await artistProStatusRoute(request, env, session.user_id);
      }
      if (url.pathname === "/api/me/course/access" && request.method === "GET") {
        const session = await validateSession(request, env);
        if (!session)
          return json({ error: "Invalid or expired session" }, 401, cors);
        return await courseAccessRoute(request, env, session.user_id);
      }
      if (url.pathname === "/api/me/marketplace/payout/banks") {
        const session = await validateSession(request, env);
        if (!session) return json({ error: "Invalid or expired session" }, 401, cors);
        return await marketplacePayoutBanksRoute(request, env);
      }
      if (url.pathname === "/api/me/marketplace/payout/resolve") {
        const session = await validateSession(request, env);
        if (!session) return json({ error: "Invalid or expired session" }, 401, cors);
        return await marketplacePayoutResolveRoute(request, env);
      }
      if (url.pathname === "/api/me/marketplace/payout/connect") {
        const session = await validateSession(request, env);
        if (!session) return json({ error: "Invalid or expired session" }, 401, cors);
        return await marketplacePayoutConnectRoute(request, env, session.user_id);
      }
      if (url.pathname === "/api/me/marketplace/payout") {
        const session = await validateSession(request, env);
        if (!session) return json({ error: "Invalid or expired session" }, 401, cors);
        return await marketplacePayoutStatusRoute(request, env, session.user_id);
      }
      if (url.pathname === "/api/me/marketplace/verify") {
        const session = await validateSession(request, env);
        if (!session) return json({ error: "Invalid or expired session" }, 401, cors);
        return await marketplaceVerifyRoute(request, env, session.user_id);
      }
      if (url.pathname === "/api/me/marketplace/checkout") {
        const session = await validateSession(request, env);
        if (!session)
          return json({ error: "Invalid or expired session" }, 401, cors);
        return await marketplaceCheckoutRoute(request, env, session.user_id);
      }
      if (url.pathname === "/api/me/marketplace/beats") {
        const session = await validateSession(request, env);
        if (!session)
          return json({ error: "Invalid or expired session" }, 401, cors);
        const result = await marketplaceBeatsRoute(request, env, session.user_id, url, false);
        if (result)
          return result;
        return json({ error: "Method not allowed" }, 405, cors);
      }
      if (url.pathname === "/api/me/marketplace/orders" || /^\/api\/me\/marketplace\/orders\/[0-9a-f-]{36}\/download$/i.test(url.pathname)) {
        const session = await validateSession(request, env);
        if (!session)
          return json({ error: "Invalid or expired session" }, 401, cors);
        if (url.pathname.includes("/download")) {
          const result2 = await marketplaceDownloadRoute(request, env, session.user_id, url);
          if (result2)
            return result2;
        }
        const result = await marketplaceRoute(request, env, session.user_id, url);
        if (result)
          return result;
        return json({ error: "Method not allowed" }, 405, cors);
      }
      if (url.pathname === "/api/me/videos" || /^\/api\/me\/videos\/[0-9a-f-]{36}$/i.test(url.pathname)) {
        const session = await validateSession(request, env);
        if (!session)
          return json({ error: "Invalid or expired session" }, 401, cors);
        const result = await myVideosRoute(request, env, session.user_id, url);
        if (result)
          return result;
        return json({ error: "Method not allowed" }, 405, cors);
      }
      if (url.pathname === "/api/public/artist-follows" && request.method === "GET") { const session=await validateSession(request,env); return await artistFollowRoute(request,env,session?.user_id||null); }
      if (url.pathname === "/api/artist-follows") { const session=await validateSession(request,env); if(!session)return json({error:"Invalid or expired session"},401,cors); return await artistFollowRoute(request,env,session.user_id); }
      if (url.pathname === "/api/monthly-top20") { const session=await validateSession(request,env); if(request.method==="POST"&&!session)return json({error:"Invalid or expired session"},401,cors); return await monthlyTop20Route(request,env,session?.user_id||null,url); }
      if (url.pathname === "/api/admin/monthly-top20/revenue") { const session=await validateSession(request,env); if(!session)return json({error:"Invalid or expired session"},401,cors); if(session.role!=="admin")return json({error:"Admin access required"},403,cors); return await monthlyTop20RevenueRoute(request,env,session,url); }
      if (url.pathname === "/api/artist-communities") { const session=await validateSession(request,env); if(!session)return json({error:"Invalid or expired session"},401,cors); return await artistCommunityRoute(request,env,session.user_id,url); }
      if (url.pathname === "/api/community/posts") { const session=await validateSession(request,env); if(!session)return json({error:"Invalid or expired session"},401,cors); return await communityPostsRoute(request,env,session.user_id); }
      if (url.pathname === "/api/me/media/upload") {
        const session = await validateSession(request, env);
        if (!session)
          return json({ error: "Invalid or expired session" }, 401, cors);
        return await mediaUploadProxyRoute(request, env, session.user_id, url);
      }
      if (url.pathname === "/api/me/videos/upload-intent") {
        const session = await validateSession(request, env);
        if (!session)
          return json({ error: "Invalid or expired session" }, 401, cors);
        const result = await videoUploadIntentRoute(request, env, session.user_id);
        if (result)
          return result;
        return json({ error: "Method not allowed" }, 405, cors);
      }
      if (url.pathname === "/api/me/withdrawals") {
        const session = await validateSession(request, env);
        if (!session)
          return json({ error: "Invalid or expired session" }, 401, cors);
        const result = await withdrawalRoute(request, env, session.user_id);
        if (result)
          return result;
        return json({ error: "Method not allowed" }, 405, cors);
      }
      if (url.pathname === "/api/me/distribution/upload-intent") {
        const session = await validateSession(request, env);
        if (!session)
          return json({ error: "Invalid or expired session" }, 401, cors);
        return await distributionUploadIntentRoute(request, env, session);
      }
      if (url.pathname === "/api/me/distribution") {
        const session = await validateSession(request, env);
        if (!session)
          return json({ error: "Invalid or expired session" }, 401, cors);
        return await musicDistributionRoute(request, env, session, url, false);
      }
      if (url.pathname === "/api/admin/campaign-deliveries" || url.pathname.startsWith("/api/admin/campaign-deliveries/")) {
        const session = await validateSession(request, env);
        if (!session) return json({ error: "Invalid or expired session" }, 401, cors);
        return await adminCampaignDeliveriesRoute(request, env, session, url);
      }
      if (url.pathname === "/api/admin/paystack/test/initialize" || url.pathname === "/api/admin/paystack/test/verify") {
        const session = await validateSession(request, env);
        if (!session) return json({ error: "Invalid or expired session" }, 401, cors);
        if (session.role !== "admin") return json({ error: "Admin access required" }, 403, cors);
        if (!env.PAYSTACK_TEST_SECRET_KEY) return json({ error: "Paystack test secret is not configured" }, 503, cors);
        if (request.method !== "POST") return json({ error: "Method not allowed" }, 405, cors);
        if (url.pathname.endsWith("/initialize")) {
          if (!session.email_normalized) return json({ error: "Admin account email is unavailable" }, 400, cors);
          const reference = "ALU-TEST-" + crypto.randomUUID();
          const callback = String(env.APP_PUBLIC_URL || "https://artistlevelup.com.ng") + "/admin-control/?alu_paystack_test=1";
          const response = await fetch("https://api.paystack.co/transaction/initialize", { method: "POST", headers: { Authorization: "Bearer " + env.PAYSTACK_TEST_SECRET_KEY, "Content-Type": "application/json" }, body: JSON.stringify({ email: session.email_normalized, amount: 10000, currency: "NGN", reference, callback_url: callback, metadata: { purpose: "alu_admin_paystack_test", test_only: true } }) });
          const payload = await response.json().catch(() => ({}));
          if (!response.ok || payload.status !== true || !payload.data?.authorization_url) return json({ error: payload.message || "Paystack test checkout could not be initialized" }, 502, cors);
          return json({ ok: true, test_only: true, amount_ngn: 100, reference, authorization_url: payload.data.authorization_url }, 200, cors);
        }
        const body = await readJson(request);
        const reference = cleanText(body?.reference, 160, true);
        if (!reference || !reference.startsWith("ALU-TEST-")) return json({ error: "A valid ALU test reference is required" }, 400, cors);
        const response = await fetch("https://api.paystack.co/transaction/verify/" + encodeURIComponent(reference), { headers: { Authorization: "Bearer " + env.PAYSTACK_TEST_SECRET_KEY } });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok || payload.status !== true) return json({ error: payload.message || "Paystack test verification failed" }, 502, cors);
        const verified = payload.data || {};
        if (verified.reference !== reference || verified.status !== "success" || Number(verified.amount) !== 10000 || verified.currency !== "NGN") {
          return json({ ok: false, test_only: true, reference, status: verified.status || "unknown", amount_kobo: Number(verified.amount || 0), currency: verified.currency || null, error: "Sandbox payment must be successful, exactly NGN 100.00, and match the requested reference." }, 409, cors);
        }
        return json({ ok: true, test_only: true, reference, status: verified.status, amount_kobo: Number(verified.amount), currency: verified.currency }, 200, cors);
      }
      if (url.pathname === "/api/admin/distribution") {
        const session = await validateSession(request, env);
        if (!session)
          return json({ error: "Invalid or expired session" }, 401, cors);
        if (session.role !== "admin")
          return json({ error: "Admin access required" }, 403, cors);
        return await musicDistributionRoute(request, env, session, url, true);
      }
      if (url.pathname === "/api/me/campaigns/checkout" || url.pathname === "/api/me/campaigns/verify") {
        const session = await validateSession(request, env);
        if (!session) return json({ error: "Invalid or expired session" }, 401, cors);
        return url.pathname.endsWith("/checkout") ? await campaignCheckoutRoute(request, env, session.user_id) : await campaignVerifyRoute(request, env, session.user_id);
      }
      if (url.pathname === "/api/me/promotions") {
        const session = await validateSession(request, env);
        if (!session)
          return json({ error: "Invalid or expired session" }, 401, cors);
        const result = await promotionRoute(request, env, session.user_id);
        if (result)
          return result;
        return json({ error: "Method not allowed" }, 405, cors);
      }
      if (url.pathname.startsWith("/api/public/videos")) {
        const result = await publicVideosRoute(request, env, url);
        if (result)
          return result;
      }
      if (url.pathname === "/api/admin/streaming/revenue") {
        const session = await validateSession(request, env);
        if (!session) return json({ error: "Invalid or expired session" }, 401, cors);
        return await adminStreamingRevenueRoute(request, env, session);
      }
      if (url.pathname === "/api/admin/streaming/royalties/close") {
        const session = await validateSession(request, env);
        if (!session) return json({ error: "Invalid or expired session" }, 401, cors);
        return await adminCloseStreamingRoyaltiesRoute(request, env, session);
      }
      if (url.pathname === "/api/me/streaming/royalties") {
        const session = await validateSession(request, env);
        if (!session) return json({ error: "Invalid or expired session" }, 401, cors);
        return await memberStreamingRoyaltiesRoute(request, env, session.user_id);
      }
      if (url.pathname === "/api/public/streams/start" || url.pathname === "/api/public/streams/heartbeat" || url.pathname === "/api/public/streams/complete") {
        return await streamingListenRoute(request, env, url);
      }
      if (url.pathname.startsWith("/api/public/songs")) {
        const result = await publicSongsRoute(request, env, url);
        if (result)
          return result;
      }
      if (url.pathname === "/api/me/songs" || url.pathname.startsWith("/api/me/songs/")) {
        const session = await validateSession(request, env);
        if (!session)
          return json({ error: "Invalid or expired session" }, 401, cors);
        const result = await songsRoute(request, env, session.user_id, url);
        if (result)
          return result;
        return json({ error: "Method not allowed" }, 405, cors);
      }
      if (url.pathname === "/api/me/profile" || url.pathname === "/api/me/artist") {
        const session = await validateSession(request, env);
        if (!session)
          return json({ error: "Invalid or expired session" }, 401, cors);
        const result = url.pathname.endsWith("/profile") ? await profileRoute(request, env, session.user_id) : await artistRoute(request, env, session.user_id);
        if (result)
          return result;
        return json({ error: "Method not allowed" }, 405, cors);
      }
      if (url.pathname === "/auth/refresh" && request.method === "POST") {
        return await refreshSession(request, env);
      }
      if (url.pathname === "/auth/anonymous" && request.method === "POST") {
        const session = await createAnonymous(env);
        return json(session, 201, cors);
      }
      if (url.pathname === "/auth/session" && request.method === "GET") {
        const session = await validateSession(request, env);
        if (!session)
          return json({ error: "Invalid or expired session" }, 401, cors);
        const account = await env.DB.prepare("SELECT account_type FROM user_account_types WHERE user_id = ? LIMIT 1").bind(session.user_id).first();
        return json({ userId: session.user_id, email: session.email_normalized || "", expiresAt: session.expires_at, role: session.role, accountType: account?.account_type === "artist" ? "artist" : "member" }, 200, cors);
      }
      if (url.pathname === "/api/admin/session" && request.method === "GET") {
        const session = await validateSession(request, env);
        if (!session)
          return json({ error: "Invalid or expired session" }, 401, cors);
        return json({ ok: true, isAdmin: session.role === "admin", role: session.role }, 200, cors);
      }
      if (["/api/admin/pin/setup", "/api/admin/pin/verify", "/api/admin/pin"].includes(url.pathname)) {
        const session = await validateSession(request, env);
        if (!session)
          return json({ error: "Invalid or expired session" }, 401, cors);
        return await adminPinRoute(request, env, session);
      }
      if (url.pathname === "/auth/logout" && request.method === "POST") {
        const token = bearer(request);
        if (!token)
          return json({ error: "Bearer session required" }, 401, cors);
        const tokenHash = await hashToken2(token, env.SESSION_PEPPER);
        const now = Math.floor(Date.now() / 1e3);
        const current = await env.DB.prepare(
          "SELECT family_id FROM app_sessions WHERE token_hash = ? LIMIT 1"
        ).bind(tokenHash).first();
        if (current?.family_id)
          await revokeSessionFamily(env, current.family_id, now);
        return json({ ok: true }, 200, cors);
      }
      return json({ error: "Not found" }, 404, cors);
    } catch (error) {
      if (["JSON_REQUIRED", "BODY_TOO_LARGE", "INVALID_JSON", "INVALID_FIELD"].includes(error?.message)) {
        const status = error.message === "BODY_TOO_LARGE" ? 413 : 400;
        return json({ error: error.message }, status, cors);
      }
      console.error("V101 auth Worker error", error);
      return json({ error: "Authentication request failed" }, 500, cors);
    }
  }
};
export {
  worker_default as default
};
//# sourceMappingURL=worker.js.map
// V101: deploy push self-test endpoint through the preserved-binding Wrangler workflow.

// V101: restrict push self-test to the verified owner account only.
