'use strict';
/*
 * RONAQ Chat API — single Vercel serverless function.
 * vercel.json rewrites /api/chat/:path* -> /api/chat.js?path=:path*
 * (the handler also parses the raw pathname, so it works either way).
 *
 * Auth: Authorization: Bearer <HMAC token>. Errors: { error } + HTTP status.
 * Messages are stored on the server (Postgres). This is NOT end-to-end
 * encrypted and the API never claims otherwise.
 */
const crypto = require('crypto');
const L = require('./_lib');

const SIGNAL_TYPES = new Set(['offer', 'answer', 'ice', 'end', 'reject', 'busy', 'ringing']);

/* ---------------- plumbing ---------------- */

function send(res, status, obj) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(obj));
}
function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Ronaq-Client');
  res.setHeader('Access-Control-Max-Age', '86400');
}

async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') {
    if (!req.body.trim()) return {};
    try { return JSON.parse(req.body); } catch (_) { throw L.httpError(400, 'JSON ghalat hai.'); }
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 3 * 1024 * 1024) throw L.httpError(413, 'Request bohat bari hai.');
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try { return JSON.parse(raw); } catch (_) { throw L.httpError(400, 'JSON ghalat hai.'); }
}

function routeOf(req) {
  const url = new URL(req.url || '/', 'http://localhost');
  let path = '';
  const qp = url.searchParams.get('path');
  if (qp) path = qp;
  else path = url.pathname.replace(/^\/api\/chat\/?/, '').replace(/^\/api\/chat\.js\/?/, '');
  const segments = path.split('/').filter(Boolean).map((s) => {
    try { return decodeURIComponent(s); } catch (_) { return s; }
  });
  return { segments, query: url.searchParams };
}

async function requireUser(req) {
  const header = String((req.headers && req.headers.authorization) || '');
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const payload = L.verifyToken(token);
  if (!payload) throw L.httpError(401, 'Login karein.');
  const r = await L.q('SELECT * FROM chat_users WHERE id=$1', [payload.sub]);
  const user = r.rows[0];
  if (!user || !user.verified) throw L.httpError(401, 'Login karein.');
  if (user.disabled) throw L.httpError(403, 'Ye account band hai. Admin se rabta karein.');
  // QR-login tokens carry a linked-device id: a revoked (or deleted) device
  // rejects the token. Normal login tokens have no device id and are
  // unaffected, exactly as before.
  user._deviceId = payload.dev ? String(payload.dev) : null;
  // Admin logs in only with email + password (owner rule): a linked-device
  // (QR / link-code) token never works for the admin account.
  if (user._deviceId && L.isAdminEmail(user.email)) {
    throw L.httpError(401, 'This account can only log in with email and password.');
  }
  if (user._deviceId) {
    const dev = (await L.q(
      'SELECT id, revoked, last_seen FROM chat_devices WHERE id=$1 AND user_id=$2',
      [user._deviceId, user.id])).rows[0];
    if (!dev || dev.revoked) {
      throw L.httpError(401, 'Ye device band kar diya gaya hai. Dobara login karein.');
    }
    if (!dev.last_seen || Date.now() - new Date(dev.last_seen).getTime() > 30 * 1000) {
      await L.q('UPDATE chat_devices SET last_seen=now() WHERE id=$1', [dev.id]).catch(() => {});
    }
  }
  // Presence heartbeat (throttled): online = seen within 90 seconds.
  if (!user.last_seen || Date.now() - new Date(user.last_seen).getTime() > 30 * 1000) {
    await L.q('UPDATE chat_users SET last_seen=now() WHERE id=$1', [user.id]).catch(() => {});
    user.last_seen = new Date();
  }
  return user;
}
function requireAdmin(user) {
  if (!L.isAdminEmail(user.email)) throw L.httpError(403, 'Sirf admin ke liye hai.');
}

/* App-wide settings: only the admin page can read/change these.
   Defaults keep the app fully open until the admin changes them. */
const APP_SETTING_DEFAULTS = { signupOpen: true, channelsOpen: true, statusOpen: true, announcement: '' };
async function getAppSettings() {
  const rows = (await L.q('SELECT key, value FROM chat_app_settings')).rows;
  const out = Object.assign({}, APP_SETTING_DEFAULTS);
  for (const r of rows) {
    if (r.key === 'announcement') out.announcement = String(r.value || '').slice(0, 300);
    else if (r.key in out) out[r.key] = r.value !== '0';
  }
  return out;
}
async function requireAppOpen(key, email, message) {
  if (L.isAdminEmail(email)) return; // admin is never locked out
  const st = await getAppSettings();
  if (!st[key]) throw L.httpError(403, message);
}
// Blue verified tick from aliased columns (email used for the check only,
// never included in any response).
function badgeOf(email, granted) {
  return L.isAdminEmail(email) || !!granted;
}

/* Permanent admin number lock (owner rule): the mobile number registered
 * with the admin email becomes permanent once verified. It can never be
 * changed, and nobody else can register it. Admin status stays tied to
 * that email + that number. */
async function adminLockRow() {
  // Lazily lock an already-verified admin account (registered before
  // this lock existed).
  const admin = L.adminEmail();
  if (admin) {
    const u = (await L.q(
      'SELECT id, phone FROM chat_users WHERE email=$1 AND verified=true', [admin])).rows[0];
    if (u) {
      await L.q(
        `INSERT INTO chat_admin_lock (id, phone, user_id) VALUES (1,$1,$2)
         ON CONFLICT (id) DO NOTHING`, [u.phone, u.id]).catch(() => {});
    }
  }
  return (await L.q('SELECT phone, user_id FROM chat_admin_lock WHERE id=1')).rows[0] || null;
}
async function checkAdminLock(email, phone) {
  const lock = await adminLockRow();
  if (!lock) return;
  if (L.isAdminEmail(email) && phone !== lock.phone) {
    throw L.httpError(409, 'This account number is permanent and cannot be changed.');
  }
  if (!L.isAdminEmail(email) && phone === lock.phone) {
    throw L.httpError(409, 'Ye mobile number pehle se registered hai.');
  }
}

/* ---------------- verification codes ---------------- */

/**
 * Issue a fresh expiring one-time code for an email and email it.
 * Old unused codes are invalidated. DB-enforced: 60s cooldown, max 6/hour.
 * opts.soft: instead of throwing on cooldown/limit, report { recent:true }
 * (used by signup, where a code may already be on its way).
 */
async function issueCode(email, opts) {
  const soft = !!(opts && opts.soft);
  const recent = await L.q(
    `SELECT created_at FROM chat_codes WHERE email=$1 ORDER BY created_at DESC LIMIT 1`, [email]);
  if (recent.rows[0] && Date.now() - new Date(recent.rows[0].created_at).getTime() < 60 * 1000) {
    if (soft) return { recent: true, queued: false, sent: false };
    throw L.httpError(429, 'Code abhi bheja hai. 1 minute baad dobara try karein.');
  }
  const count = await L.q(
    `SELECT COUNT(*)::int AS n FROM chat_codes WHERE email=$1 AND created_at > now() - interval '1 hour'`,
    [email]);
  if (count.rows[0].n >= 6) {
    if (soft) return { recent: true, queued: false, sent: false };
    throw L.httpError(429, 'Bohat zyada codes. 1 ghante baad try karein.');
  }
  const code = L.newCode();
  await L.q('UPDATE chat_codes SET used_at=now() WHERE email=$1 AND used_at IS NULL', [email]);
  await L.q(
    `INSERT INTO chat_codes (id, email, code_hash, expires_at)
     VALUES ($1,$2,$3, now() + interval '30 minutes')`,
    [crypto.randomUUID(), email, L.codeHash(email, code)]);
  const result = await L.sendCodeEmail(email, code);
  return { sent: !!result.sent, queued: !!result.queued, providerError: !!result.providerError };
}
function codeDeliveryFields(r) {
  return { emailSent: !!r.sent, emailQueued: !!r.queued };
}

/* ---------------- auth routes ---------------- */

async function signup(req, body) {
  // Product rule: account creation only in the installed mobile app.
  // The client sends this header only in standalone mobile mode.
  // NOTE: a web header can be spoofed; this enforces the product rule
  // for normal users, it is not absolute proof of a phone.
  const client = String((req.headers && (req.headers['x-ronaq-client'] || req.headers['X-Ronaq-Client'])) || '');
  if (client !== 'mobile-app') {
    throw L.httpError(403, 'Account sirf mobile app mein banta hai. Phone par app install karke account banayein, phir computer par QR scan karke login karein.');
  }
  L.rateLimit('signup:' + L.clientIp(req), 10, 3600 * 1000);
  const name = L.cleanName(body.name);
  const phone = L.cleanPhone(body.phone);
  const email = L.cleanEmail(body.email);
  const password = L.cleanPassword(body.password);
  await requireAppOpen('signupOpen', email, 'New accounts are closed right now. Please try later.');

  await checkAdminLock(email, phone);
  const byEmail = (await L.q('SELECT * FROM chat_users WHERE email=$1', [email])).rows[0];
  const byPhone = (await L.q('SELECT * FROM chat_users WHERE phone=$1', [phone])).rows[0];
  if (byEmail && byEmail.verified) throw L.httpError(409, 'Ye email pehle se registered hai. Login karein.');
  if (byPhone && (!byEmail || byPhone.id !== byEmail.id)) {
    throw L.httpError(409, 'Ye mobile number pehle se registered hai.');
  }
  if (byEmail && byEmail.disabled) throw L.httpError(403, 'Ye account band hai. Admin se rabta karein.');

  const hash = await L.hashPassword(password);
  if (byEmail) {
    // Unverified account re-signing up: refresh details, send a fresh code.
    await L.q(
      'UPDATE chat_users SET name=$1, phone=$2, password_hash=$3, updated_at=now() WHERE id=$4',
      [name, phone, hash, byEmail.id]);
  } else {
    await L.q(
      `INSERT INTO chat_users (id, name, phone, email, password_hash)
       VALUES ($1,$2,$3,$4,$5)`,
      [crypto.randomUUID(), name, phone, email, hash]);
  }
  const delivery = await issueCode(email, { soft: true });
  return { status: 200, body: Object.assign({ ok: true, pending: true }, codeDeliveryFields(delivery)) };
}

async function verify(req, body) {
  const email = L.cleanEmail(body.email);
  L.rateLimit('verify:' + L.clientIp(req) + ':' + email, 20, 15 * 60 * 1000);
  const code = String(body.code || '').trim();
  if (!/^\d{6}$/.test(code)) throw L.httpError(400, '6-digit code likhein.');
  const user = (await L.q('SELECT * FROM chat_users WHERE email=$1', [email])).rows[0];
  const generic = () => L.httpError(400, 'Code ghalat hai ya expire ho gaya. Naya code mangwayein.');
  if (!user) throw generic();
  if (user.disabled) throw L.httpError(403, 'Ye account band hai. Admin se rabta karein.');
  const row = (await L.q(
    `SELECT * FROM chat_codes WHERE email=$1 AND used_at IS NULL
     ORDER BY created_at DESC LIMIT 1`, [email])).rows[0];
  if (!row || new Date(row.expires_at).getTime() < Date.now() || row.attempts >= 5) throw generic();
  const expected = Buffer.from(row.code_hash);
  const given = Buffer.from(L.codeHash(email, code));
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
    await L.q('UPDATE chat_codes SET attempts=attempts+1 WHERE id=$1', [row.id]);
    throw generic();
  }
  await L.q('UPDATE chat_codes SET used_at=now() WHERE id=$1', [row.id]);
  await checkAdminLock(user.email, user.phone);
  const updated = (await L.q(
    'UPDATE chat_users SET verified=true, last_seen=now(), updated_at=now() WHERE id=$1 RETURNING *',
    [user.id])).rows[0];
  if (L.isAdminEmail(updated.email)) {
    // First verified admin registration locks this number permanently.
    await L.q(
      `INSERT INTO chat_admin_lock (id, phone, user_id) VALUES (1,$1,$2)
       ON CONFLICT (id) DO NOTHING`, [updated.phone, updated.id]);
  }
  return { status: 200, body: { ok: true, token: L.signToken(updated.id), user: L.publicUser(updated) } };
}

async function resend(req, body) {
  L.rateLimit('resend:' + L.clientIp(req), 10, 3600 * 1000);
  const email = L.cleanEmail(body.email);
  const user = (await L.q('SELECT * FROM chat_users WHERE email=$1', [email])).rows[0];
  // Generic answer for unknown / already-verified emails (no account probing).
  if (!user || user.verified || user.disabled) {
    return { status: 200, body: { ok: true, pending: true, emailSent: false, emailQueued: false } };
  }
  const delivery = await issueCode(email, { soft: false });
  return { status: 200, body: Object.assign({ ok: true, pending: true }, codeDeliveryFields(delivery)) };
}

async function login(req, body) {
  const email = L.cleanEmail(body.email);
  L.rateLimit('login:' + L.clientIp(req) + ':' + email, 10, 10 * 60 * 1000);
  L.rateLimit('login-ip:' + L.clientIp(req), 40, 10 * 60 * 1000);
  const user = (await L.q('SELECT * FROM chat_users WHERE email=$1', [email])).rows[0];
  const ok = user ? await L.checkPassword(String(body.password || ''), user.password_hash) : false;
  if (!user || !ok) throw L.httpError(401, 'Email ya password ghalat hai.');
  // Desktop email/password form is for the admin only; normal users link
  // the computer from the mobile app (QR / link code) as before.
  if (body.adminOnly === true && !L.isAdminEmail(user.email)) {
    throw L.httpError(403, 'On a computer, link your mobile app with QR code or phone number.');
  }
  if (!user.verified) {
    throw L.httpError(403, 'Pehle email par aaya code daal kar account verify karein.', { pending: true });
  }
  if (user.disabled) throw L.httpError(403, 'Ye account band hai. Admin se rabta karein.');
  await L.q('UPDATE chat_users SET last_seen=now() WHERE id=$1', [user.id]).catch(() => {});
  return { status: 200, body: { ok: true, token: L.signToken(user.id), user: L.publicUser(user) } };
}

/* ---------------- QR login (linked-device style) ----------------
 * Flow: the logged-out device (e.g. computer) calls qr/start, shows the QR
 * and polls with its private pollSecret. The already-logged-in phone scans
 * the QR (which carries only qrId + approveCode, never the pollSecret) and
 * calls qr/approve with its Bearer token. The next poll returns the login
 * token exactly once (atomic consume), then the session is 'consumed'.
 * Sessions are one-time and expire after 2 minutes. Secrets are stored
 * only as SHA-256 hashes and are never logged. Email codes remain the
 * signup verification; QR is only for logging in an existing account.
 */
const QR_TTL_MS = 2 * 60 * 1000;

function cleanDeviceName(v) {
  const name = String(v || '').trim().replace(/\s+/g, ' ').slice(0, 80);
  return name || 'Linked device';
}

async function qrStart(req, body) {
  L.rateLimit('qr-start:' + L.clientIp(req), 20, 10 * 60 * 1000);
  const qrId = crypto.randomUUID();
  const pollSecret = crypto.randomBytes(32).toString('base64url');
  const approveCode = crypto.randomBytes(12).toString('base64url');
  const manualCode = makeLinkCode();
  const expiresAt = new Date(Date.now() + QR_TTL_MS);
  await L.q(
    `INSERT INTO chat_qr_sessions
       (id, poll_secret_hash, approve_code_hash, manual_code_hash, status, device_name, expires_at)
     VALUES ($1,$2,$3,$4,'pending',$5,$6)`,
    [qrId, L.secretHash(pollSecret), L.secretHash(approveCode),
     L.secretHash(manualCode.replace('-', '')),
     body && body.deviceName ? cleanDeviceName(body.deviceName) : null,
     expiresAt.toISOString()]);
  // Opportunistic cleanup of long-dead sessions (best-effort).
  await L.q(
    "DELETE FROM chat_qr_sessions WHERE expires_at < now() - interval '1 day'"
  ).catch(() => {});
  const qrText = JSON.stringify({ app: 'RONAQ Chat', qrId, approveCode });
  let qrSvg = null;
  try {
    // Lazy require: if the qrcode package is missing/fails, the frontend
    // falls back to showing qrText / the manual approve code.
    const QRCode = require('qrcode');
    qrSvg = await QRCode.toString(qrText, { type: 'svg', margin: 1, width: 320 });
  } catch (_) {
    qrSvg = null;
  }
  return {
    status: 200,
    body: { ok: true, qrId, pollSecret, qrText, qrSvg, manualCode, expiresAt: expiresAt.toISOString() },
  };
}

async function qrPoll(req, query) {
  const qrId = String(query.get('qrId') || '');
  const pollSecret = String(query.get('pollSecret') || '');
  if (!qrId || !pollSecret) throw L.httpError(400, 'QR maloomat mukammal nahi.');
  // Polling every ~2s for the 2-minute life is ~60 calls; allow headroom.
  L.rateLimit('qr-poll:' + L.clientIp(req) + ':' + qrId, 180, 5 * 60 * 1000);
  const row = (await L.q('SELECT * FROM chat_qr_sessions WHERE id=$1', [qrId])).rows[0];
  if (!row) return { status: 200, body: { status: 'expired' } };
  if (!L.secretMatches(pollSecret, row.poll_secret_hash)) {
    throw L.httpError(401, 'QR maloomat ghalat hai.');
  }
  if (row.status === 'consumed') return { status: 200, body: { status: 'consumed' } };
  if (row.status === 'revoked') return { status: 200, body: { status: 'revoked' } };
  if (row.status === 'expired' || new Date(row.expires_at).getTime() <= Date.now()) {
    if (row.status !== 'expired') {
      await L.q(
        "UPDATE chat_qr_sessions SET status='expired' WHERE id=$1 AND status IN ('pending','approved')",
        [qrId]).catch(() => {});
    }
    return { status: 200, body: { status: 'expired' } };
  }
  if (row.status === 'pending') {
    return { status: 200, body: { status: 'pending', expiresAt: L.iso(row.expires_at) } };
  }
  // status === 'approved': consume atomically so the token is issued once.
  const consumed = (await L.q(
    `UPDATE chat_qr_sessions SET status='consumed', consumed_at=now()
     WHERE id=$1 AND status='approved' AND expires_at > now() RETURNING *`,
    [qrId])).rows[0];
  if (!consumed) return { status: 200, body: { status: 'consumed' } };
  const user = (await L.q('SELECT * FROM chat_users WHERE id=$1', [consumed.user_id])).rows[0];
  if (!user || !user.verified || user.disabled || L.isAdminEmail(user.email)) {
    return { status: 200, body: { status: 'revoked' } };
  }
  if (consumed.device_id) {
    const dev = (await L.q(
      'SELECT revoked FROM chat_devices WHERE id=$1 AND user_id=$2',
      [consumed.device_id, user.id])).rows[0];
    if (!dev || dev.revoked) return { status: 200, body: { status: 'revoked' } };
    await L.q('UPDATE chat_devices SET last_seen=now() WHERE id=$1', [consumed.device_id])
      .catch(() => {});
  }
  await L.q('UPDATE chat_users SET last_seen=now() WHERE id=$1', [user.id]).catch(() => {});
  return {
    status: 200,
    body: {
      ok: true, status: 'approved',
      token: L.signToken(user.id, consumed.device_id || null),
      user: L.publicUser(user),
      deviceId: consumed.device_id || null,
    },
  };
}

async function qrApprove(req, me, body) {
  if (L.isAdminEmail(me.email)) {
    throw L.httpError(403, 'This account can only log in with email and password.');
  }
  L.rateLimit('qr-approve:' + me.id, 20, 10 * 60 * 1000);
  L.rateLimit('qr-approve-ip:' + L.clientIp(req), 40, 10 * 60 * 1000);
  const deviceName = cleanDeviceName(body.deviceName);
  const generic = () => L.httpError(400, 'QR code ghalat hai ya expire ho gaya. Naya QR banwayein.');
  let row = null;
  const manualCode = String(body.manualCode || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (manualCode) {
    if (manualCode.length !== 8) throw generic();
    const rows = (await L.q(
      `SELECT * FROM chat_qr_sessions
       WHERE status='pending' AND expires_at > now() AND manual_code_hash IS NOT NULL
       ORDER BY created_at DESC LIMIT 50`)).rows;
    row = rows.find((r) => L.secretMatches(manualCode, r.manual_code_hash)) || null;
    if (!row) throw generic();
  } else {
    const qrId = String(body.qrId || '');
    const approveCode = String(body.approveCode || '');
    if (!qrId || !approveCode) throw generic();
    row = (await L.q('SELECT * FROM chat_qr_sessions WHERE id=$1', [qrId])).rows[0];
    if (!row || row.status !== 'pending'
        || new Date(row.expires_at).getTime() <= Date.now()
        || !L.secretMatches(approveCode, row.approve_code_hash)) {
      throw generic();
    }
  }
  const qrId = row.id;
  // Create the linked device first, then flip the session atomically, so a
  // poll can never consume an approved session before its device is linked.
  const deviceId = crypto.randomUUID();
  await L.q(
    'INSERT INTO chat_devices (id, user_id, name, last_seen) VALUES ($1,$2,$3,now())',
    [deviceId, me.id, deviceName]);
  const approved = (await L.q(
    `UPDATE chat_qr_sessions
     SET status='approved', user_id=$1, device_name=$2, device_id=$3, approved_at=now()
     WHERE id=$4 AND status='pending' AND expires_at > now() RETURNING id`,
    [me.id, deviceName, deviceId, qrId])).rows[0];
  if (!approved) {
    await L.q('DELETE FROM chat_devices WHERE id=$1', [deviceId]).catch(() => {});
    throw generic();
  }
  return { status: 200, body: { ok: true, deviceId, device: { id: deviceId, name: deviceName } } };
}

/* ---- Link with phone number (8-character code, linked-device style) ----
 * Computer/browser: user types their mobile number, screen shows an
 * 8-character code (XXXX-XXXX). In the mobile app: Linked devices >
 * Link with phone number, type the code to approve. One-time, 3-minute
 * expiry, session revocable from Linked Devices like QR sessions. */
const LINK_TTL_MS = 3 * 60 * 1000;
function makeLinkCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let out = '';
  const bytes = crypto.randomBytes(8);
  for (let i = 0; i < 8; i += 1) out += alphabet[bytes[i] % alphabet.length];
  return out.slice(0, 4) + '-' + out.slice(4);
}
async function linkStart(req, body) {
  L.rateLimit('link-start:' + L.clientIp(req), 10, 10 * 60 * 1000);
  const entered = L.cleanPhone(body && body.phone);
  if (!entered) throw L.httpError(400, 'Mobile number sahi likhein.');
  const variants = new Set([entered]);
  if (entered.startsWith('+92')) { variants.add('0' + entered.slice(3)); variants.add(entered.slice(1)); }
  else if (entered.startsWith('92') && entered.length >= 12) { variants.add('0' + entered.slice(2)); variants.add('+' + entered); }
  else if (entered.startsWith('0')) { variants.add('+92' + entered.slice(1)); variants.add('92' + entered.slice(1)); }
  const variantList = [...variants];
  const user = (await L.q(
    `SELECT id, email, phone FROM chat_users
     WHERE phone IN (${variantList.map((_, i) => '$' + (i + 1)).join(',')})
       AND verified=true AND disabled=false`,
    variantList)).rows[0];
  const phone = user ? user.phone : entered;
  if (!user) throw L.httpError(404, 'Is number par RONAQ Chat account nahi mila. Pehle mobile app mein account banayein.');
  if (L.isAdminEmail(user.email)) {
    throw L.httpError(403, 'This account can only log in with email and password.');
  }
  const linkId = crypto.randomUUID();
  const pollSecret = crypto.randomBytes(32).toString('base64url');
  const code = makeLinkCode();
  const expiresAt = new Date(Date.now() + LINK_TTL_MS);
  await L.q(
    `INSERT INTO chat_qr_sessions
       (id, poll_secret_hash, approve_code_hash, status, device_name, phone, expires_at)
     VALUES ($1,$2,$3,'pending',$4,$5,$6)`,
    [linkId, L.secretHash(pollSecret), L.secretHash(code.replace('-', '')),
     body && body.deviceName ? cleanDeviceName(body.deviceName) : null,
     phone, expiresAt.toISOString()]);
  return { status: 200, body: { ok: true, linkId, pollSecret, code, expiresAt: expiresAt.toISOString() } };
}
async function linkApprove(req, me, body) {
  if (L.isAdminEmail(me.email)) {
    throw L.httpError(403, 'This account can only log in with email and password.');
  }
  L.rateLimit('link-approve:' + me.id, 20, 10 * 60 * 1000);
  const code = String(body.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const generic = () => L.httpError(400, 'Code ghalat hai ya expire ho gaya. Computer par naya code banwayein.');
  if (code.length !== 8) throw generic();
  const rows = (await L.q(
    `SELECT * FROM chat_qr_sessions
     WHERE phone=$1 AND status='pending' AND expires_at > now()
     ORDER BY created_at DESC LIMIT 5`, [me.phone])).rows;
  const row = rows.find((r) => L.secretMatches(code, r.approve_code_hash));
  if (!row) throw generic();
  const deviceName = cleanDeviceName(body.deviceName || row.device_name);
  const deviceId = crypto.randomUUID();
  await L.q(
    'INSERT INTO chat_devices (id, user_id, name, last_seen) VALUES ($1,$2,$3,now())',
    [deviceId, me.id, deviceName]);
  const approved = (await L.q(
    `UPDATE chat_qr_sessions
     SET status='approved', user_id=$1, device_name=$2, device_id=$3, approved_at=now()
     WHERE id=$4 AND status='pending' AND expires_at > now() RETURNING id`,
    [me.id, deviceName, deviceId, row.id])).rows[0];
  if (!approved) {
    await L.q('DELETE FROM chat_devices WHERE id=$1', [deviceId]).catch(() => {});
    throw generic();
  }
  return { status: 200, body: { ok: true, deviceId, device: { id: deviceId, name: deviceName } } };
}

async function listDevices(me) {
  const rows = (await L.q(
    `SELECT id, name, created_at, last_seen, revoked FROM chat_devices
     WHERE user_id=$1 AND revoked=false ORDER BY created_at DESC LIMIT 50`,
    [me.id])).rows;
  return {
    status: 200,
    body: {
      devices: rows.map((r) => ({
        id: r.id, name: r.name,
        createdAt: L.iso(r.created_at), lastSeen: L.iso(r.last_seen),
        current: !!me._deviceId && r.id === me._deviceId,
      })),
    },
  };
}

async function revokeDevice(me, body) {
  const deviceId = String(body.deviceId || '');
  if (!deviceId) throw L.httpError(400, 'Device chunein.');
  const row = (await L.q(
    'UPDATE chat_devices SET revoked=true WHERE id=$1 AND user_id=$2 RETURNING id',
    [deviceId, me.id])).rows[0];
  if (!row) throw L.httpError(404, 'Device nahi mila.');
  // Any approved-but-not-yet-polled QR session for this device dies too.
  await L.q(
    "UPDATE chat_qr_sessions SET status='revoked' WHERE device_id=$1 AND status='approved'",
    [deviceId]).catch(() => {});
  return { status: 200, body: { ok: true } };
}

/* ---------------- people & contacts ----------------
 * Privacy (settings): privacy_last_seen / privacy_photo are
 * everyone | contacts | nobody. 'contacts' here means the viewer saved
 * that person's number (chat_contacts owner=viewer). Nobody = hidden
 * from everyone else; the owner always sees their own data.
 */
function privacyAllows(setting, viewerSaved, fallback) {
  const v = setting || fallback || 'everyone';
  if (v === 'everyone') return true;
  if (v === 'contacts') return !!viewerSaved;
  return false; // 'nobody' (and any unknown value fails closed)
}

async function listUsers(me, query) {
  const search = String(query.get('search') || '').trim().slice(0, 80);
  let rows;
  if (search.length >= 2) {
    const like = '%' + search.replace(/[%_\\]/g, '\\$&') + '%';
    const digits = search.replace(/[^\d+]/g, '');
    rows = (await L.q(
      `SELECT u.id, u.name, u.phone, u.about, u.photo, u.photo_video, u.last_seen,
              u.privacy_last_seen, u.privacy_photo, u.email, u.badge_verified,
              (c.contact_id IS NOT NULL) AS saved
       FROM chat_users u
       LEFT JOIN chat_contacts c ON c.owner_id=$1 AND c.contact_id=u.id
       WHERE u.id<>$1 AND u.verified=true AND u.disabled=false
         AND (u.name ILIKE $2 OR ($3<>'' AND u.phone LIKE '%' || $3 || '%'))
       ORDER BY saved DESC, u.name ASC LIMIT 50`,
      [me.id, like, digits])).rows;
  } else {
    // No search: people I saved.
    rows = (await L.q(
      `SELECT u.id, u.name, u.phone, u.about, u.photo, u.photo_video, u.last_seen,
              u.privacy_last_seen, u.privacy_photo, u.email, u.badge_verified,
              true AS saved
       FROM chat_contacts c JOIN chat_users u ON u.id=c.contact_id
       WHERE c.owner_id=$1 AND u.verified=true AND u.disabled=false
       ORDER BY u.name ASC LIMIT 200`, [me.id])).rows;
  }
  return {
    status: 200,
    body: {
      users: rows.map((r) => {
        const seeLast = privacyAllows(r.privacy_last_seen, r.saved, 'everyone');
        const seePhoto = privacyAllows(r.privacy_photo, r.saved, 'everyone');
        return {
          id: r.id, name: r.name, phone: r.phone, about: r.about || '',
          photo: seePhoto ? (r.photo || null) : null,
          photoVideo: seePhoto ? (r.photo_video || null) : null,
          online: seeLast ? L.isOnline(r.last_seen) : false,
          lastSeen: seeLast ? L.iso(r.last_seen) : null,
          saved: !!r.saved,
          verifiedBadge: badgeOf(r.email, r.badge_verified),
        };
      }),
    },
  };
}

async function saveContact(me, body) {
  const userId = String(body.userId || '');
  if (!userId || userId === me.id) throw L.httpError(400, 'Sahi user chunein.');
  const target = (await L.q(
    'SELECT id FROM chat_users WHERE id=$1 AND verified=true AND disabled=false', [userId])).rows[0];
  if (!target) throw L.httpError(404, 'User nahi mila.');
  await L.q(
    'INSERT INTO chat_contacts (owner_id, contact_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
    [me.id, userId]);
  return { status: 200, body: { ok: true } };
}

async function deleteContact(me, userId) {
  await L.q('DELETE FROM chat_contacts WHERE owner_id=$1 AND contact_id=$2', [me.id, userId]);
  return { status: 200, body: { ok: true } };
}


/* ---- rich message meta: sticker/location/poll/document/contact/view-once ---- */
function cleanMeta(body) {
  const m = (body && body.meta && typeof body.meta === 'object') ? body.meta : {};
  const kind = String(m.kind || '');
  if (!kind) return {};
  if (kind === 'sticker') {
    const emoji = String(m.emoji || '').slice(0, 16);
    if (!emoji) throw L.httpError(400, 'Sticker chunein.');
    return { kind, emoji };
  }
  if (kind === 'location') {
    const lat = Number(m.lat), lng = Number(m.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180)
      throw L.httpError(400, 'Location sahi nahi hai.');
    return { kind, lat, lng, label: String(m.label || '').slice(0, 120) };
  }
  if (kind === 'poll') {
    const question = String(m.question || '').trim().slice(0, 300);
    const options = (Array.isArray(m.options) ? m.options : [])
      .map((o) => String(o || '').trim().slice(0, 120)).filter(Boolean).slice(0, 12);
    if (!question || options.length < 2) throw L.httpError(400, 'Poll mein sawal aur kam se kam 2 options hon.');
    return { kind, question, options };
  }
  if (kind === 'document') {
    const data = String(m.data || '');
    if (!/^data:[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+;base64,[A-Za-z0-9+/=]+$/.test(data))
      throw L.httpError(400, 'Document file sahi nahi hai.');
    if (data.length > 1900000) throw L.httpError(413, 'Document bohat bara hai. 1.4 MB se chhota bhejein.');
    return { kind, name: String(m.name || 'Document').slice(0, 160),
      mime: String(m.mime || '').slice(0, 100), size: Math.min(2000000, Number(m.size) || 0), data };
  }
  if (kind === 'contact') {
    const name = String(m.name || '').trim().slice(0, 80);
    const phone = String(m.phone || '').trim().slice(0, 30);
    if (!name || !phone) throw L.httpError(400, 'Contact ka naam aur number ho.');
    return { kind, name, phone, userId: m.userId ? String(m.userId).slice(0, 80) : null };
  }
  if (kind === 'viewonce') return { kind };
  throw L.httpError(400, 'Ye message type nahi chalega.');
}
function metaPreview(meta, body, image, audio, video) {
  const k = meta && meta.kind;
  if (k === 'sticker') return meta.emoji || 'Sticker';
  if (k === 'location') return '📍 Location';
  if (k === 'poll') return '📊 ' + (meta.question || 'Poll');
  if (k === 'document') return '📄 ' + (meta.name || 'Document');
  if (k === 'contact') return '👤 ' + (meta.name || 'Contact');
  if (k === 'viewonce') return '📷 View once photo';
  return body ? String(body).slice(0, 120) : (audio ? '🎤 Voice message' : (video ? '🎬 Video' : (image ? '📷 Photo' : '')));
}
async function pollVotesFor(ids, meId) {
  const out = {};
  if (!ids.length) return out;
  const ph = ids.map((_, i) => '$' + (i + 1)).join(',');
  const rows = (await L.q(
    `SELECT target_id, user_id, option_index FROM chat_poll_votes WHERE target_id IN (${ph})`, ids)).rows;
  for (const r of rows) {
    const e = out[r.target_id] = out[r.target_id] || { counts: {}, total: 0, myVote: null };
    e.counts[r.option_index] = (e.counts[r.option_index] || 0) + 1;
    e.total++;
    if (r.user_id === meId) e.myVote = r.option_index;
  }
  return out;
}
function pollShape(meta, votes) {
  if (!meta || meta.kind !== 'poll') return meta || {};
  const v = votes || { counts: {}, total: 0, myVote: null };
  return Object.assign({}, meta, {
    counts: (meta.options || []).map((_, i) => v.counts[i] || 0),
    totalVotes: v.total, myVote: v.myVote,
  });
}

/* ---------------- conversations & messages ---------------- */

async function listConversations(me, query) {
  const lite = !!(query && query.get('lite') === '1'); // Data saver: no photo data URLs in polls
  const rows = (await L.q(
    `SELECT c.id, c.type, c.title, c.photo, c.updated_at, c.disappearing_seconds, m.last_read_at, m.muted, m.cleared_at, m.archived, m.pinned, m.locked, m.deleted_at, m.role AS my_role,
            ou.id AS other_id, ou.name AS other_name, ou.photo AS other_photo, ou.photo_video AS other_photo_video,
            ou.phone AS other_phone, ou.last_seen AS other_last_seen,
            ou.privacy_last_seen AS other_privacy_last_seen,
            ou.privacy_photo AS other_privacy_photo,
            ou.email AS other_email, ou.badge_verified AS other_badge,
            (oc.contact_id IS NOT NULL) AS other_saved
     FROM chat_members m
     JOIN chat_conversations c ON c.id=m.conversation_id
     LEFT JOIN chat_members om
       ON om.conversation_id=c.id AND om.user_id<>$1 AND c.type='direct'
     LEFT JOIN chat_users ou ON ou.id=om.user_id
     LEFT JOIN chat_contacts oc ON oc.owner_id=$1 AND oc.contact_id=ou.id
     WHERE m.user_id=$1
     ORDER BY c.updated_at DESC LIMIT 200`, [me.id])).rows;
  const out = [];
  for (const r of rows) {
    const lm = (await L.q(
      `SELECT body, image, audio, video, meta, deleted_everyone, created_at, sender_id FROM chat_messages
       WHERE conversation_id=$1 AND (expires_at IS NULL OR expires_at > now())
         AND ($2::timestamptz IS NULL OR created_at > $2)
         AND id NOT IN (SELECT message_id FROM chat_message_hidden WHERE user_id=$3)
       ORDER BY created_at DESC LIMIT 1`,
      [r.id, r.cleared_at ? new Date(r.cleared_at).toISOString() : null, me.id])).rows[0] || {};
    const unreadRow = (await L.q(
      `SELECT COUNT(*)::int AS n FROM chat_messages
       WHERE conversation_id=$1 AND sender_id<>$2 AND (expires_at IS NULL OR expires_at > now())
         AND ($3::timestamptz IS NULL OR created_at > $3)
         AND ($4::timestamptz IS NULL OR created_at > $4)`,
      [r.id, me.id, r.last_read_at ? new Date(r.last_read_at).toISOString() : null,
       r.cleared_at ? new Date(r.cleared_at).toISOString() : null])).rows[0] || {};
    const mc = (await L.q(
      'SELECT COUNT(*)::int AS n FROM chat_members WHERE conversation_id=$1', [r.id])).rows[0] || {};
    if (r.deleted_at && (!lm.created_at || new Date(lm.created_at) <= new Date(r.deleted_at))) continue;
    const typingRows = (await L.q(
      `SELECT u.name FROM chat_members mm JOIN chat_users u ON u.id=mm.user_id
       WHERE mm.conversation_id=$1 AND mm.user_id<>$2 AND mm.typing_at > now() - interval '7 seconds'`,
      [r.id, me.id])).rows;
    const seeLast = privacyAllows(r.other_privacy_last_seen, r.other_saved, 'everyone');
    const seePhoto = privacyAllows(r.other_privacy_photo, r.other_saved, 'everyone');
    out.push({
      id: r.id,
      type: r.type,
      title: r.type === 'group' ? (r.title || 'Group') : (r.other_name || 'User'),
      photo: lite ? null : (r.type === 'group' ? (r.photo || null) : (seePhoto ? (r.other_photo || null) : null)),
      photoVideo: lite ? null : (r.type === 'group' ? null : (seePhoto ? (r.other_photo_video || null) : null)),
      hasPhoto: !!(r.type === 'group' ? r.photo : (seePhoto && r.other_photo)),
      hasPhotoVideo: !!(r.type !== 'group' && seePhoto && r.other_photo_video),
      lastMessage: lm.deleted_everyone ? '🚫 This message was deleted'
        : metaPreview(lm.meta, lm.body, lm.image, lm.audio, lm.video),
      muted: !!r.muted, archived: !!r.archived, pinned: !!r.pinned, locked: !!r.locked,
      disappearingSeconds: r.disappearing_seconds || 0, myRole: r.my_role || 'member',
      typing: typingRows.map((t) => t.name),
      lastSenderId: lm.sender_id || null,
      lastAt: L.iso(lm.created_at || r.updated_at),
      unread: unreadRow.n || 0,
      otherId: r.type === 'direct' ? (r.other_id || null) : null,
      verifiedBadge: r.type === 'direct' ? badgeOf(r.other_email, r.other_badge) : false,
      otherPhone: r.type === 'direct' ? (r.other_phone || null) : null,
      online: (r.type === 'direct' && seeLast) ? L.isOnline(r.other_last_seen) : false,
      lastSeen: (r.type === 'direct' && seeLast) ? L.iso(r.other_last_seen) : null,
      memberCount: mc.n || 0,
      _sort: new Date(lm.created_at || r.updated_at).getTime(),
    });
  }
  out.sort((a, b) => ((b.pinned ? 1 : 0) - (a.pinned ? 1 : 0)) || (b._sort - a._sort));
  out.forEach((x) => delete x._sort);
  return { status: 200, body: { conversations: out } };
}

async function createDirect(me, body) {
  const userId = String(body.userId || '');
  if (!userId || userId === me.id) throw L.httpError(400, 'Sahi user chunein.');
  const target = (await L.q(
    'SELECT id FROM chat_users WHERE id=$1 AND verified=true AND disabled=false', [userId])).rows[0];
  if (!target) throw L.httpError(404, 'User nahi mila.');
  const blocked = (await L.q(
    `SELECT 1 FROM chat_blocks WHERE (blocker_id=$1 AND blocked_id=$2)
        OR (blocker_id=$2 AND blocked_id=$1)`, [me.id, userId])).rows[0];
  if (blocked) throw L.httpError(403, 'Is user se chat nahi ho sakti.');
  const key = [me.id, userId].sort().join(':');
  const existing = (await L.q(
    'SELECT id FROM chat_conversations WHERE direct_key=$1', [key])).rows[0];
  if (existing) return { status: 200, body: { ok: true, id: existing.id } };
  const id = crypto.randomUUID();
  const inserted = (await L.q(
    `INSERT INTO chat_conversations (id, type, direct_key, created_by)
     VALUES ($1,'direct',$2,$3) ON CONFLICT (direct_key) DO NOTHING RETURNING id`,
    [id, key, me.id])).rows[0];
  const convId = inserted ? inserted.id
    : (await L.q('SELECT id FROM chat_conversations WHERE direct_key=$1', [key])).rows[0].id;
  await L.q(
    `INSERT INTO chat_members (conversation_id, user_id) VALUES ($1,$2),($1,$3)
     ON CONFLICT DO NOTHING`, [convId, me.id, userId]);
  return { status: 200, body: { ok: true, id: convId } };
}

async function createGroup(me, body) {
  const name = String(body.name || '').trim().slice(0, 80);
  if (name.length < 2) throw L.httpError(400, 'Group ka naam likhein.');
  const photo = L.cleanImage(body.photo, L.CAPS.groupPhoto, 'Group photo');
  const rawIds = Array.isArray(body.memberIds) ? body.memberIds : [];
  const memberIds = [...new Set(rawIds.map(String))].filter((id) => id && id !== me.id);
  if (memberIds.length < 1) throw L.httpError(400, 'Kam se kam 1 member chunein.');
  if (memberIds.length > 100) throw L.httpError(400, 'Zyada se zyada 100 members.');
  const placeholders = memberIds.map((_, i) => '$' + (i + 1)).join(',');
  const found = (await L.q(
    'SELECT id FROM chat_users WHERE id IN (' + placeholders + ') AND verified=true AND disabled=false',
    memberIds)).rows;
  if (found.length !== memberIds.length) throw L.httpError(400, 'Kuch members nahi mile.');
  const id = crypto.randomUUID();
  await L.q(
    `INSERT INTO chat_conversations (id, type, title, photo, created_by)
     VALUES ($1,'group',$2,$3,$4)`, [id, name, photo, me.id]);
  const all = [me.id, ...memberIds];
  for (const uid of all) {
    await L.q(
      'INSERT INTO chat_members (conversation_id, user_id, role) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
      [id, uid, uid === me.id ? 'admin' : 'member']);
  }
  return { status: 200, body: { ok: true, id } };
}

async function memberRow(me, convId) {
  const row = (await L.q(
    `SELECT m.*, c.disappearing_seconds, c.type AS conv_type, c.invite_code
     FROM chat_members m JOIN chat_conversations c ON c.id=m.conversation_id
     WHERE m.conversation_id=$1 AND m.user_id=$2`,
    [convId, me.id])).rows[0];
  if (!row) throw L.httpError(404, 'Conversation nahi mili.');
  return row;
}

async function listMessages(me, convId, query) {
  const mine = await memberRow(me, convId);
  let limit = Number(query.get('limit') || 100);
  if (!Number.isFinite(limit)) limit = 100;
  limit = Math.min(200, Math.max(1, Math.floor(limit)));
  const before = query.get('before');
  const lite = query.get('lite') === '1'; // Data saver: media fetched on tap only
  const params = [convId, me.id,
    mine.cleared_at ? new Date(mine.cleared_at).toISOString() : null];
  let beforeSql = '';
  if (before && !Number.isNaN(Date.parse(before))) {
    params.push(new Date(before).toISOString());
    beforeSql = ' AND msg.created_at < $' + params.length;
  }
  params.push(limit);
  const rows = (await L.q(
    `SELECT msg.id, msg.sender_id, msg.body, msg.image, msg.audio, msg.video,
            msg.audio_duration, msg.reply_to, msg.forwarded, msg.meta,
            msg.edited_at, msg.expires_at,
            msg.deleted_everyone, msg.created_at, msg.client_id,
            u.name AS sender_name, u.photo AS sender_photo,
            u.email AS sender_email, u.badge_verified AS sender_badge,
            q.body AS quote_body, q.image AS quote_image, q.audio AS quote_audio,
            q.deleted_everyone AS quote_deleted, qu.name AS quote_sender,
            qu.email AS quote_email, qu.badge_verified AS quote_badge
     FROM chat_messages msg JOIN chat_users u ON u.id=msg.sender_id
     LEFT JOIN chat_messages q ON q.id=msg.reply_to
     LEFT JOIN chat_users qu ON qu.id=q.sender_id
     WHERE msg.conversation_id=$1 AND (msg.expires_at IS NULL OR msg.expires_at > now())
       AND ($3::timestamptz IS NULL OR msg.created_at > $3)
       AND msg.id NOT IN (SELECT message_id FROM chat_message_hidden WHERE user_id=$2)
       ${beforeSql}
     ORDER BY msg.created_at DESC LIMIT $${params.length}`, params)).rows.reverse();
  const members = (await L.q(
    `SELECT m.user_id, m.last_read_at, m.typing_at, u.name, u.read_receipts
     FROM chat_members m JOIN chat_users u ON u.id=m.user_id WHERE m.conversation_id=$1`, [convId])).rows;
  const typing = members.filter((m) => m.user_id !== me.id && m.typing_at
    && Date.now() - new Date(m.typing_at).getTime() < 7000).map((m) => m.name);
  const myReceipts = me.read_receipts !== false;
  const pollIds = rows.filter((r) => r.meta && r.meta.kind === 'poll').map((r) => r.id);
  const votesByMsg = await pollVotesFor(pollIds, me.id);
  const viewOnceIds = rows.filter((r) => r.meta && r.meta.kind === 'viewonce').map((r) => r.id);
  const viewedByMe = {}; const openedCount = {};
  if (viewOnceIds.length) {
    const ph2 = viewOnceIds.map((_, i) => '$' + (i + 1)).join(',');
    const vrows = (await L.q(
      `SELECT message_id, user_id FROM chat_message_views WHERE message_id IN (${ph2})`, viewOnceIds)).rows;
    for (const v of vrows) {
      openedCount[v.message_id] = (openedCount[v.message_id] || 0) + 1;
      if (v.user_id === me.id) viewedByMe[v.message_id] = true;
    }
  }
  const readAt = {};
  for (const m of members) readAt[m.user_id] = m.last_read_at ? new Date(m.last_read_at).getTime() : 0;
  // Reactions for the returned messages.
  const reactionsByMsg = {};
  if (rows.length) {
    const ids = rows.map((r) => r.id);
    const ph = ids.map((_, i) => '$' + (i + 1)).join(',');
    const reacts = (await L.q(
      `SELECT message_id, user_id, emoji FROM chat_message_reactions
       WHERE message_id IN (${ph}) ORDER BY created_at ASC`, ids)).rows;
    for (const r of reacts) {
      (reactionsByMsg[r.message_id] = reactionsByMsg[r.message_id] || [])
        .push({ userId: r.user_id, emoji: r.emoji, mine: r.user_id === me.id });
    }
  }
  return {
    status: 200,
    body: {
      typing,
      disappearingSeconds: mine.disappearing_seconds || 0,
      messages: rows.map((r) => {
        const t = new Date(r.created_at).getTime();
        const others = members.filter((m) => m.user_id !== r.sender_id);
        const deleted = !!r.deleted_everyone;
        return {
          id: r.id,
          clientId: r.client_id || null,
          senderId: r.sender_id,
          senderName: r.sender_name,
          senderPhoto: lite ? null : (r.sender_photo || null),
          senderVerifiedBadge: badgeOf(r.sender_email, r.sender_badge),
          body: deleted ? '' : (r.body || ''),
          meta: deleted ? {} : (() => { const mm = pollShape(r.meta || {}, votesByMsg[r.id]);
            if (lite && mm && mm.data) { const c = Object.assign({}, mm); delete c.data; c.hasData = true; return c; } return mm; })(),
          edited: !!r.edited_at,
          expiresAt: L.iso(r.expires_at),
          viewOnceOpened: !!(r.meta && r.meta.kind === 'viewonce' && viewedByMe[r.id]),
          viewOnceOpenedCount: openedCount[r.id] || 0,
          image: (lite || deleted || (r.meta && r.meta.kind === 'viewonce')) ? null : (r.image || null),
          audio: (lite || deleted) ? null : (r.audio || null),
          video: (lite || deleted) ? null : (r.video || null),
          hasImage: !deleted && !(r.meta && r.meta.kind === 'viewonce') && !!r.image,
          hasAudio: !deleted && !!r.audio,
          hasVideo: !deleted && !!r.video,
          audioDuration: deleted ? null : (r.audio_duration || null),
          forwarded: !!r.forwarded,
          deleted,
          replyTo: (!deleted && r.reply_to) ? {
            id: r.reply_to,
            senderName: r.quote_sender || '',
            senderVerifiedBadge: badgeOf(r.quote_email, r.quote_badge),
            body: r.quote_deleted ? 'This message was deleted'
              : (r.quote_body || (r.quote_audio ? '🎤 Voice message'
                : (r.quote_image ? '📷 Photo' : ''))),
          } : null,
          reactions: reactionsByMsg[r.id] || [],
          createdAt: L.iso(r.created_at),
          readByMe: !!(r.sender_id === me.id
            || (mine.last_read_at && new Date(mine.last_read_at).getTime() >= t)),
          readByOther: myReceipts && others.length > 0 && others.every((m) => m.read_receipts === false || (readAt[m.user_id] || 0) >= t) && others.some((m) => m.read_receipts !== false && (readAt[m.user_id] || 0) >= t),
        };
      }),
    },
  };
}

async function sendMessage(me, convId, body) {
  L.rateLimit('msg:' + me.id, 60, 60 * 1000);
  await memberRow(me, convId);
  const conv = (await L.q(
    'SELECT type FROM chat_conversations WHERE id=$1', [convId])).rows[0];
  if (conv && conv.type === 'direct') {
    const other = (await L.q(
      'SELECT user_id FROM chat_members WHERE conversation_id=$1 AND user_id<>$2',
      [convId, me.id])).rows[0];
    if (other) {
      const blocked = (await L.q(
        `SELECT 1 FROM chat_blocks WHERE (blocker_id=$1 AND blocked_id=$2)
            OR (blocker_id=$2 AND blocked_id=$1)`, [me.id, other.user_id])).rows[0];
      if (blocked) throw L.httpError(403, 'Is user se chat nahi ho sakti.');
    }
  }
  const text = String(body.body || '').trim().slice(0, 4000);
  const meta = cleanMeta(body);
  const image = L.cleanImage(body.image, L.CAPS.messageImage, 'Photo');
  const audio = L.cleanAudio(body.audio, L.CAPS.voiceMessage);
  const video = L.cleanVideo(body.video, L.CAPS.messageVideo, 'Video');
  let audioDuration = Number(body.audioDuration || 0);
  if (!Number.isFinite(audioDuration) || audioDuration < 0) audioDuration = 0;
  audioDuration = Math.min(600, Math.round(audioDuration));
  if (!text && !image && !audio && !video && !meta.kind) throw L.httpError(400, 'Message, photo, video ya voice bhejein.');
  if (meta.kind === 'viewonce' && !image) throw L.httpError(400, 'View once ke liye photo bhejein.');
  let replyTo = body.replyTo ? String(body.replyTo) : null;
  if (replyTo) {
    const q = (await L.q(
      'SELECT id FROM chat_messages WHERE id=$1 AND conversation_id=$2',
      [replyTo, convId])).rows[0];
    if (!q) replyTo = null;
  }
  const forwarded = !!body.forwarded;
  const clientId = body.clientId ? String(body.clientId).slice(0, 80) : null;
  if (clientId) {
    const existing = (await L.q(
      'SELECT id, created_at FROM chat_messages WHERE sender_id=$1 AND client_id=$2',
      [me.id, clientId])).rows[0];
    if (existing) {
      return { status: 200, body: { ok: true, id: existing.id, duplicate: true,
        message: { id: existing.id, clientId, senderId: me.id, senderName: me.name,
          senderPhoto: me.photo || null, senderVerifiedBadge: L.hasVerifiedBadge(me),
          body: text, image, audio, video,
          audioDuration: audio ? audioDuration : null, forwarded, deleted: false,
          replyTo: null, reactions: [], createdAt: L.iso(existing.created_at),
          readByMe: true, readByOther: false } } };
    }
  }
  const id = crypto.randomUUID();
  let row;
  try {
    row = (await L.q(
      `INSERT INTO chat_messages
         (id, conversation_id, sender_id, body, image, audio, audio_duration, reply_to, forwarded, client_id, meta, expires_at, video)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,
         CASE WHEN $12::int > 0 THEN now() + ($12::int || ' seconds')::interval ELSE NULL END, $13) RETURNING *`,
      [id, convId, me.id, text, image, audio, audio ? audioDuration : null, replyTo, forwarded, clientId,
       JSON.stringify(meta), Number((await memberRow(me, convId)).disappearing_seconds) || 0, video])).rows[0];
  } catch (e) {
    if (clientId && /unique|duplicate/i.test(String(e && e.message))) {
      const existing = (await L.q(
        'SELECT id, created_at FROM chat_messages WHERE sender_id=$1 AND client_id=$2',
        [me.id, clientId])).rows[0];
      if (existing) return { status: 200, body: { ok: true, id: existing.id, duplicate: true } };
    }
    throw e;
  }
  await L.q('UPDATE chat_conversations SET updated_at=now() WHERE id=$1', [convId]);
  await L.q('UPDATE chat_members SET archived=false, deleted_at=NULL WHERE conversation_id=$1', [convId]);
  await L.q(
    'UPDATE chat_members SET last_read_at=now() WHERE conversation_id=$1 AND user_id=$2',
    [convId, me.id]);
  return {
    status: 200,
    body: {
      ok: true, id,
      message: {
        id, clientId, senderId: me.id, senderName: me.name, senderPhoto: me.photo || null,
        senderVerifiedBadge: L.hasVerifiedBadge(me),
        body: text, image: meta.kind === 'viewonce' ? null : image, audio, video, audioDuration: audio ? audioDuration : null,
        meta: pollShape(meta, null), edited: false,
        forwarded, deleted: false, replyTo: null, reactions: [],
        createdAt: L.iso(row.created_at),
        readByMe: true, readByOther: false,
      },
    },
  };
}

/* ---------------- message actions + chat menu ---------------- */

const REACTION_EMOJIS = new Set(['❤️', '😂', '😮', '😢', '🙏', '👍', '🔥', '🎉']);

async function reactMessage(me, convId, messageId, body) {
  await memberRow(me, convId);
  const msg = (await L.q(
    'SELECT id, deleted_everyone FROM chat_messages WHERE id=$1 AND conversation_id=$2',
    [messageId, convId])).rows[0];
  if (!msg || msg.deleted_everyone) throw L.httpError(404, 'Message nahi mila.');
  const emoji = String(body.emoji || '');
  if (!emoji) {
    await L.q('DELETE FROM chat_message_reactions WHERE message_id=$1 AND user_id=$2',
      [messageId, me.id]);
    return { status: 200, body: { ok: true, emoji: null } };
  }
  if (!REACTION_EMOJIS.has(emoji)) throw L.httpError(400, 'Ye emoji nahi chalega.');
  await L.q(
    `INSERT INTO chat_message_reactions (message_id, user_id, emoji) VALUES ($1,$2,$3)
     ON CONFLICT (message_id, user_id) DO UPDATE SET emoji=EXCLUDED.emoji, created_at=now()`,
    [messageId, me.id, emoji]);
  return { status: 200, body: { ok: true, emoji } };
}

async function deleteMessage(me, convId, messageId, body) {
  await memberRow(me, convId);
  const msg = (await L.q(
    'SELECT sender_id, created_at FROM chat_messages WHERE id=$1 AND conversation_id=$2',
    [messageId, convId])).rows[0];
  if (!msg) throw L.httpError(404, 'Message nahi mila.');
  const scope = String(body.scope || 'me');
  if (scope === 'everyone') {
    if (msg.sender_id !== me.id) {
      throw L.httpError(403, 'Sirf apna message sab ke liye delete kar sakte hain.');
    }
    if (Date.now() - new Date(msg.created_at).getTime() > 48 * 3600 * 1000) {
      throw L.httpError(400, '48 ghante se purana message sab ke liye delete nahi hota.');
    }
    await L.q(
      `UPDATE chat_messages SET deleted_everyone=true, body='', image=NULL, audio=NULL, video=NULL, meta='{}'::jsonb
       WHERE id=$1`, [messageId]);
    await L.q('DELETE FROM chat_message_reactions WHERE message_id=$1', [messageId]);
    return { status: 200, body: { ok: true, scope } };
  }
  await L.q(
    `INSERT INTO chat_message_hidden (message_id, user_id) VALUES ($1,$2)
     ON CONFLICT DO NOTHING`, [messageId, me.id]);
  return { status: 200, body: { ok: true, scope: 'me' } };
}

async function conversationInfo(me, convId) {
  const mine = await memberRow(me, convId);
  const conv = (await L.q(
    'SELECT id, type, title, photo, created_by, created_at FROM chat_conversations WHERE id=$1',
    [convId])).rows[0];
  if (!conv) throw L.httpError(404, 'Conversation nahi mili.');
  const members = (await L.q(
    `SELECT u.id, u.name, u.phone, u.photo, u.photo_video, u.about, u.last_seen, m.role,
            u.privacy_photo, u.privacy_last_seen, u.email, u.badge_verified,
            (ct.contact_id IS NOT NULL) AS saved
     FROM chat_members m JOIN chat_users u ON u.id=m.user_id
     LEFT JOIN chat_contacts ct ON ct.owner_id=$2 AND ct.contact_id=u.id
     WHERE m.conversation_id=$1 ORDER BY u.name ASC`, [convId, me.id])).rows;
  const other = conv.type === 'direct'
    ? members.find((m) => m.id !== me.id) : null;
  let blockedByMe = false;
  if (other) {
    blockedByMe = !!(await L.q(
      'SELECT 1 FROM chat_blocks WHERE blocker_id=$1 AND blocked_id=$2',
      [me.id, other.id])).rows[0];
  }
  const shape = (m) => ({
    id: m.id, name: m.name, phone: m.phone, about: m.about || '',
    photo: (m.id === me.id || privacyAllows(m.privacy_photo, m.saved, 'everyone'))
      ? (m.photo || null) : null,
    photoVideo: (m.id === me.id || privacyAllows(m.privacy_photo, m.saved, 'everyone'))
      ? (m.photo_video || null) : null,
    online: privacyAllows(m.privacy_last_seen, m.saved, 'everyone')
      ? L.isOnline(m.last_seen) : false,
    saved: !!m.saved, role: m.role || 'member',
    verifiedBadge: badgeOf(m.email, m.badge_verified),
  });
  return {
    status: 200,
    body: {
      id: conv.id, type: conv.type,
      title: conv.type === 'group' ? (conv.title || 'Group')
        : (other ? other.name : 'Chat'),
      photo: conv.type === 'group' ? (conv.photo || null)
        : (other ? shape(other).photo : null),
    photoVideo: conv.type === 'group' ? null
        : (other ? shape(other).photoVideo : null),
      muted: !!mine.muted, archived: !!mine.archived, pinned: !!mine.pinned,
      locked: !!mine.locked, myRole: mine.role || 'member',
      disappearingSeconds: mine.disappearing_seconds || 0,
      inviteCode: conv.type === 'group' ? (mine.invite_code || null) : null,
      blockedByMe,
      memberCount: members.length,
      members: members.map(shape),
      other: other ? shape(other) : null,
      verifiedBadge: other ? badgeOf(other.email, other.badge_verified) : false,
      createdAt: L.iso(conv.created_at),
    },
  };
}

async function muteConversation(me, convId, body) {
  await memberRow(me, convId);
  const muted = !!body.muted;
  await L.q('UPDATE chat_members SET muted=$1 WHERE conversation_id=$2 AND user_id=$3',
    [muted, convId, me.id]);
  return { status: 200, body: { ok: true, muted } };
}

async function clearConversation(me, convId) {
  await memberRow(me, convId);
  await L.q(
    'UPDATE chat_members SET cleared_at=now(), last_read_at=now() WHERE conversation_id=$1 AND user_id=$2',
    [convId, me.id]);
  return { status: 200, body: { ok: true } };
}

async function blockUser(me, convId, body) {
  await memberRow(me, convId);
  const conv = (await L.q(
    'SELECT type FROM chat_conversations WHERE id=$1', [convId])).rows[0];
  if (!conv || conv.type !== 'direct') throw L.httpError(400, 'Block sirf direct chat mein hota hai.');
  const other = (await L.q(
    'SELECT user_id FROM chat_members WHERE conversation_id=$1 AND user_id<>$2',
    [convId, me.id])).rows[0];
  if (!other) throw L.httpError(404, 'User nahi mila.');
  const blocked = !!body.blocked;
  if (blocked) {
    await L.q(
      `INSERT INTO chat_blocks (blocker_id, blocked_id) VALUES ($1,$2)
       ON CONFLICT DO NOTHING`, [me.id, other.user_id]);
  } else {
    await L.q('DELETE FROM chat_blocks WHERE blocker_id=$1 AND blocked_id=$2',
      [me.id, other.user_id]);
  }
  return { status: 200, body: { ok: true, blocked } };
}

async function reportConversation(me, convId, body) {
  await memberRow(me, convId);
  const reason = String(body.reason || '').trim().slice(0, 500);
  const other = (await L.q(
    `SELECT m.user_id FROM chat_members m JOIN chat_conversations c ON c.id=m.conversation_id
     WHERE m.conversation_id=$1 AND m.user_id<>$2 AND c.type='direct'`,
    [convId, me.id])).rows[0];
  await L.q(
    `INSERT INTO chat_reports (id, reporter_id, reported_id, conversation_id, reason)
     VALUES ($1,$2,$3,$4,$5)`,
    [crypto.randomUUID(), me.id, other ? other.user_id : null, convId, reason]);
  return { status: 200, body: { ok: true } };
}


/* ---- chat prefs / typing / disappearing / edit / poll / view-once ---- */
async function chatPrefs(me, convId, body) {
  await memberRow(me, convId);
  const sets = []; const params = [];
  for (const k of ['archived', 'pinned', 'locked', 'muted']) {
    if (body[k] !== undefined) { params.push(!!body[k]); sets.push(k + '=$' + params.length); }
  }
  if (!sets.length) throw L.httpError(400, 'Kuch change nahi bheja.');
  params.push(convId, me.id);
  const row = (await L.q(
    `UPDATE chat_members SET ${sets.join(', ')} WHERE conversation_id=$${params.length - 1} AND user_id=$${params.length}
     RETURNING archived, pinned, locked, muted`, params)).rows[0];
  return { status: 200, body: { ok: true, archived: !!row.archived, pinned: !!row.pinned, locked: !!row.locked, muted: !!row.muted } };
}
async function deleteChat(me, convId) {
  await memberRow(me, convId);
  await L.q(`UPDATE chat_members SET deleted_at=now(), cleared_at=now(), last_read_at=now(), archived=false, pinned=false
             WHERE conversation_id=$1 AND user_id=$2`, [convId, me.id]);
  return { status: 200, body: { ok: true } };
}
async function typingPing(me, convId) {
  await memberRow(me, convId);
  await L.q('UPDATE chat_members SET typing_at=now() WHERE conversation_id=$1 AND user_id=$2', [convId, me.id]);
  return { status: 200, body: { ok: true } };
}
async function setDisappearing(me, convId, body) {
  await memberRow(me, convId);
  const allowed = [0, 86400, 604800, 7776000];
  const sec = Number(body.seconds);
  if (!allowed.includes(sec)) throw L.httpError(400, 'Sirf off, 24 hours, 7 days ya 90 days.');
  await L.q('UPDATE chat_conversations SET disappearing_seconds=$1 WHERE id=$2', [sec, convId]);
  return { status: 200, body: { ok: true, disappearingSeconds: sec } };
}
async function editMessage(me, convId, messageId, body) {
  await memberRow(me, convId);
  const text = String(body.body || '').trim().slice(0, 4000);
  if (!text) throw L.httpError(400, 'Message likhein.');
  const msg = (await L.q(
    'SELECT sender_id, created_at, deleted_everyone, meta FROM chat_messages WHERE id=$1 AND conversation_id=$2',
    [messageId, convId])).rows[0];
  if (!msg || msg.deleted_everyone) throw L.httpError(404, 'Message nahi mila.');
  if (msg.sender_id !== me.id) throw L.httpError(403, 'Sirf apna message edit kar sakte hain.');
  if (msg.meta && msg.meta.kind) throw L.httpError(400, 'Ye message edit nahi hota.');
  if (Date.now() - new Date(msg.created_at).getTime() > 15 * 60 * 1000)
    throw L.httpError(400, '15 minute se purana message edit nahi hota.');
  await L.q('UPDATE chat_messages SET body=$1, edited_at=now() WHERE id=$2', [text, messageId]);
  return { status: 200, body: { ok: true, body: text, edited: true } };
}
async function votePoll(me, targetId, body, convId, channelId) {
  const idx = Number(body.optionIndex);
  if (!Number.isInteger(idx) || idx < 0 || idx > 11) throw L.httpError(400, 'Option chunein.');
  let meta;
  if (convId) {
    await memberRow(me, convId);
    const msg = (await L.q('SELECT meta FROM chat_messages WHERE id=$1 AND conversation_id=$2', [targetId, convId])).rows[0];
    if (!msg) throw L.httpError(404, 'Poll nahi mila.');
    meta = msg.meta;
  } else {
    const post = (await L.q('SELECT meta FROM chat_channel_posts WHERE id=$1 AND channel_id=$2', [targetId, channelId])).rows[0];
    if (!post) throw L.httpError(404, 'Poll nahi mila.');
    meta = post.meta;
  }
  if (!meta || meta.kind !== 'poll' || idx >= (meta.options || []).length)
    throw L.httpError(400, 'Ye poll option nahi hai.');
  await L.q(`INSERT INTO chat_poll_votes (target_id, user_id, option_index) VALUES ($1,$2,$3)
             ON CONFLICT (target_id, user_id) DO UPDATE SET option_index=EXCLUDED.option_index`,
    [targetId, me.id, idx]);
  const votes = await pollVotesFor([targetId], me.id);
  return { status: 200, body: { ok: true, meta: pollShape(meta, votes[targetId]) } };
}
async function openViewOnce(me, convId, messageId) {
  await memberRow(me, convId);
  const msg = (await L.q(
    'SELECT sender_id, image, meta, deleted_everyone FROM chat_messages WHERE id=$1 AND conversation_id=$2',
    [messageId, convId])).rows[0];
  if (!msg || msg.deleted_everyone || !msg.meta || msg.meta.kind !== 'viewonce')
    throw L.httpError(404, 'Photo nahi mili.');
  if (msg.sender_id === me.id) return { status: 200, body: { ok: true, image: msg.image, own: true } };
  const seen = (await L.q(
    'SELECT 1 FROM chat_message_views WHERE message_id=$1 AND user_id=$2', [messageId, me.id])).rows[0];
  if (seen) throw L.httpError(410, 'Ye photo ek baar dekhi ja chuki hai.');
  await L.q('INSERT INTO chat_message_views (message_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
    [messageId, me.id]);
  return { status: 200, body: { ok: true, image: msg.image } };
}
async function messageInfo(me, convId, messageId) {
  await memberRow(me, convId);
  const msg = (await L.q(
    'SELECT sender_id, created_at FROM chat_messages WHERE id=$1 AND conversation_id=$2',
    [messageId, convId])).rows[0];
  if (!msg) throw L.httpError(404, 'Message nahi mila.');
  const members = (await L.q(
    `SELECT u.id, u.name, u.photo, u.email, u.badge_verified, m.last_read_at
     FROM chat_members m JOIN chat_users u ON u.id=m.user_id
     WHERE m.conversation_id=$1 AND m.user_id<>$2 ORDER BY u.name`, [convId, msg.sender_id])).rows;
  const t = new Date(msg.created_at).getTime();
  return { status: 200, body: {
    sentAt: L.iso(msg.created_at),
    readBy: members.filter((m) => m.last_read_at && new Date(m.last_read_at).getTime() >= t)
      .map((m) => ({ id: m.id, name: m.name, photo: m.photo || null, verifiedBadge: badgeOf(m.email, m.badge_verified), readAt: L.iso(m.last_read_at) })),
    deliveredTo: members.filter((m) => !(m.last_read_at && new Date(m.last_read_at).getTime() >= t))
      .map((m) => ({ id: m.id, name: m.name, photo: m.photo || null, verifiedBadge: badgeOf(m.email, m.badge_verified) })),
  } };
}
async function toggleStarred(me, body) {
  const messageId = String(body.messageId || ''); const convId = String(body.conversationId || '');
  await memberRow(me, convId);
  const msg = (await L.q('SELECT id FROM chat_messages WHERE id=$1 AND conversation_id=$2', [messageId, convId])).rows[0];
  if (!msg) throw L.httpError(404, 'Message nahi mila.');
  if (body.starred) {
    await L.q(`INSERT INTO chat_starred (user_id, message_id, conversation_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
      [me.id, messageId, convId]);
  } else {
    await L.q('DELETE FROM chat_starred WHERE user_id=$1 AND message_id=$2', [me.id, messageId]);
  }
  return { status: 200, body: { ok: true, starred: !!body.starred } };
}
async function listBlocked(me) {
  const rows = (await L.q(
    `SELECT u.id, u.name, u.phone, u.photo, u.photo_video, u.email, u.badge_verified
     FROM chat_blocks b JOIN chat_users u ON u.id=b.blocked_id
     WHERE b.blocker_id=$1 ORDER BY u.name`, [me.id])).rows;
  return { status: 200, body: { blocked: rows.map((r) => ({
    id: r.id, name: r.name, phone: r.phone, photo: r.photo || null,
    photoVideo: r.photo_video || null,
    verifiedBadge: badgeOf(r.email, r.badge_verified),
  })) } };
}
async function setBlocked(me, body) {
  const userId = String(body.userId || '');
  if (!userId || userId === me.id) throw L.httpError(400, 'Sahi user chunein.');
  if (body.blocked) {
    await L.q('INSERT INTO chat_blocks (blocker_id, blocked_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [me.id, userId]);
  } else {
    await L.q('DELETE FROM chat_blocks WHERE blocker_id=$1 AND blocked_id=$2', [me.id, userId]);
  }
  return { status: 200, body: { ok: true, blocked: !!body.blocked } };
}
async function markUnread(me, convId) {
  await memberRow(me, convId);
  // WhatsApp-style: only the latest message counts as unread.
  await L.q(
    `UPDATE chat_members SET last_read_at=COALESCE(
       (SELECT created_at FROM chat_messages WHERE conversation_id=$1
        ORDER BY created_at DESC OFFSET 1 LIMIT 1), 'epoch'::timestamptz)
     WHERE conversation_id=$1 AND user_id=$2`, [convId, me.id]);
  return { status: 200, body: { ok: true } };
}
async function clearCallLog(me) {
  await L.q('UPDATE chat_users SET calls_cleared_at=now() WHERE id=$1', [me.id]);
  return { status: 200, body: { ok: true } };
}
async function listStarred(me) {
  const rows = (await L.q(
    `SELECT st.message_id, st.conversation_id, msg.body, msg.image, msg.audio, msg.meta, msg.created_at,
            u.name AS sender_name, c.type, c.title
     FROM chat_starred st
     JOIN chat_messages msg ON msg.id=st.message_id
     JOIN chat_users u ON u.id=msg.sender_id
     JOIN chat_conversations c ON c.id=st.conversation_id
     WHERE st.user_id=$1 AND msg.deleted_everyone=false
     ORDER BY st.created_at DESC LIMIT 200`, [me.id])).rows;
  const otherNames = {};
  for (const r of rows) {
    if (r.type !== 'group' && !otherNames[r.conversation_id]) {
      const o = (await L.q(
        `SELECT ou.name FROM chat_members om JOIN chat_users ou ON ou.id=om.user_id
         WHERE om.conversation_id=$1 AND om.user_id<>$2 LIMIT 1`, [r.conversation_id, me.id])).rows[0];
      otherNames[r.conversation_id] = o ? o.name : 'Chat';
    }
  }
  return { status: 200, body: { starred: rows.map((r) => ({
    convId: r.conversation_id, msgId: r.message_id,
    chatTitle: r.type === 'group' ? (r.title || 'Group') : (otherNames[r.conversation_id] || 'Chat'),
    senderName: r.sender_name,
    body: metaPreview(r.meta, r.body, r.image, r.audio),
    at: L.iso(r.created_at),
  })) } };
}
async function statusMute(me, body) {
  const userId = String(body.userId || '');
  if (!userId || userId === me.id) throw L.httpError(400, 'Sahi user chunein.');
  if (body.muted) {
    await L.q('INSERT INTO chat_status_mutes (owner_id, muted_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [me.id, userId]);
  } else {
    await L.q('DELETE FROM chat_status_mutes WHERE owner_id=$1 AND muted_id=$2', [me.id, userId]);
  }
  return { status: 200, body: { ok: true, muted: !!body.muted } };
}
/* ---- group admin controls + invite link ---- */
async function requireGroupAdmin(me, convId) {
  const mine = await memberRow(me, convId);
  if (mine.conv_type !== 'group') throw L.httpError(400, 'Ye group nahi hai.');
  if (mine.role !== 'admin') throw L.httpError(403, 'Sirf group admin ye kar sakta hai.');
  return mine;
}
async function groupUpdate(me, convId, body) {
  await requireGroupAdmin(me, convId);
  const sets = []; const params = [];
  if (body.title !== undefined) {
    const title = String(body.title || '').trim().slice(0, 80);
    if (title.length < 2) throw L.httpError(400, 'Group ka naam likhein.');
    params.push(title); sets.push('title=$' + params.length);
  }
  if (body.photo !== undefined) {
    params.push(L.cleanImage(body.photo, L.CAPS.groupPhoto, 'Group photo'));
    sets.push('photo=$' + params.length);
  }
  if (!sets.length) throw L.httpError(400, 'Kuch change nahi bheja.');
  params.push(convId);
  await L.q(`UPDATE chat_conversations SET ${sets.join(', ')}, updated_at=now() WHERE id=$${params.length}`, params);
  return { status: 200, body: { ok: true } };
}
async function groupMembersAdmin(me, convId, body) {
  await requireGroupAdmin(me, convId);
  const action = String(body.action || ''); const userId = String(body.userId || '');
  if (!userId) throw L.httpError(400, 'User chunein.');
  if (action === 'add') {
    const target = (await L.q('SELECT id FROM chat_users WHERE id=$1 AND verified=true AND disabled=false', [userId])).rows[0];
    if (!target) throw L.httpError(404, 'User nahi mila.');
    await L.q(`INSERT INTO chat_members (conversation_id, user_id, role) VALUES ($1,$2,'member')
               ON CONFLICT DO NOTHING`, [convId, userId]);
  } else if (action === 'remove') {
    if (userId === me.id) throw L.httpError(400, 'Apne aap ko remove nahi kar sakte.');
    await L.q('DELETE FROM chat_members WHERE conversation_id=$1 AND user_id=$2', [convId, userId]);
  } else if (action === 'admin' || action === 'member') {
    await L.q('UPDATE chat_members SET role=$1 WHERE conversation_id=$2 AND user_id=$3',
      [action, convId, userId]);
  } else throw L.httpError(400, 'Action sahi nahi hai.');
  return { status: 200, body: { ok: true } };
}
async function groupInvite(me, convId, body) {
  const mine = await requireGroupAdmin(me, convId);
  if (body.reset || !mine.invite_code) {
    const code = crypto.randomBytes(9).toString('base64url');
    await L.q('UPDATE chat_conversations SET invite_code=$1 WHERE id=$2', [code, convId]);
    return { status: 200, body: { ok: true, inviteCode: code } };
  }
  return { status: 200, body: { ok: true, inviteCode: mine.invite_code } };
}
async function joinByInvite(me, body) {
  const code = String(body.code || '').trim();
  if (!code) throw L.httpError(400, 'Invite code likhein.');
  const conv = (await L.q(
    "SELECT id, title FROM chat_conversations WHERE invite_code=$1 AND type='group'", [code])).rows[0];
  if (!conv) throw L.httpError(404, 'Invite link sahi nahi hai.');
  await L.q(`INSERT INTO chat_members (conversation_id, user_id, role) VALUES ($1,$2,'member')
             ON CONFLICT DO NOTHING`, [conv.id, me.id]);
  return { status: 200, body: { ok: true, id: conv.id, title: conv.title } };
}
async function profileQr(me) {
  let svg = '';
  try {
    const QRCode = require('qrcode');
    svg = await QRCode.toString('RONAQ Chat\n' + me.name + '\n' + me.phone, { type: 'svg', margin: 1, width: 260 });
  } catch (e) { svg = ''; }
  return { status: 200, body: { ok: true, svg, name: me.name, phone: me.phone } };
}

/* ---------------- communities ---------------- */

async function listCommunities(me) {
  const rows = (await L.q(
    `SELECT c.id, c.owner_id, c.name, c.description, c.photo, c.announcement,
            c.updated_at, ou.email AS owner_email,
            ou.badge_verified AS owner_badge
     FROM chat_communities c JOIN chat_users ou ON ou.id=c.owner_id
     ORDER BY c.updated_at DESC LIMIT 100`, [])).rows;
  const out = [];
  for (const r of rows) {
    const mc = (await L.q(
      'SELECT COUNT(*)::int AS n FROM chat_community_members WHERE community_id=$1',
      [r.id])).rows[0] || {};
    const gc = (await L.q(
      'SELECT COUNT(*)::int AS n FROM chat_community_groups WHERE community_id=$1',
      [r.id])).rows[0] || {};
    const joined = !!(await L.q(
      'SELECT 1 FROM chat_community_members WHERE community_id=$1 AND user_id=$2',
      [r.id, me.id])).rows[0];
    out.push({
      id: r.id, name: r.name, description: r.description || '',
      photo: r.photo || null, announcement: r.announcement || '',
      memberCount: mc.n || 0, groupCount: gc.n || 0,
      joined, mine: r.owner_id === me.id,
      ownerVerifiedBadge: badgeOf(r.owner_email, r.owner_badge),
      updatedAt: L.iso(r.updated_at),
      _sort: (joined ? 1e15 : 0) + new Date(r.updated_at).getTime(),
    });
  }
  out.sort((a, b) => b._sort - a._sort);
  out.forEach((x) => delete x._sort);
  return { status: 200, body: { communities: out } };
}

async function communityDetail(me, communityId) {
  const c = (await L.q(
    `SELECT c.*, ou.email AS owner_email, ou.badge_verified AS owner_badge
     FROM chat_communities c JOIN chat_users ou ON ou.id=c.owner_id
     WHERE c.id=$1`, [communityId])).rows[0];
  if (!c) throw L.httpError(404, 'Community nahi mili.');
  const joined = !!(await L.q(
    'SELECT 1 FROM chat_community_members WHERE community_id=$1 AND user_id=$2',
    [communityId, me.id])).rows[0];
  const groupRows = (await L.q(
    `SELECT cv.id, cv.title, cv.photo
     FROM chat_community_groups cg
     JOIN chat_conversations cv ON cv.id=cg.conversation_id
     WHERE cg.community_id=$1 ORDER BY cv.title ASC`, [communityId])).rows;
  const groups = [];
  for (const g of groupRows) {
    const mc2 = (await L.q(
      'SELECT COUNT(*)::int AS n FROM chat_members WHERE conversation_id=$1',
      [g.id])).rows[0] || {};
    const iam = !!(await L.q(
      'SELECT 1 FROM chat_members WHERE conversation_id=$1 AND user_id=$2',
      [g.id, me.id])).rows[0];
    groups.push({ id: g.id, title: g.title, photo: g.photo,
      member_count: mc2.n || 0, i_am_member: iam });
  }
  const mc = (await L.q(
    'SELECT COUNT(*)::int AS n FROM chat_community_members WHERE community_id=$1',
    [communityId])).rows[0] || {};
  return {
    status: 200,
    body: {
      id: c.id, name: c.name, description: c.description || '',
      photo: c.photo || null, announcement: c.announcement || '',
      memberCount: mc.n || 0, joined, mine: c.owner_id === me.id,
      ownerVerifiedBadge: badgeOf(c.owner_email, c.owner_badge),
      groups: groups.map((g) => ({
        id: g.id, title: g.title || 'Group', photo: g.photo || null,
        memberCount: g.member_count || 0, iAmMember: !!g.i_am_member,
      })),
    },
  };
}

async function createCommunity(me, body) {
  L.rateLimit('community:' + me.id, 10, 3600 * 1000);
  const name = String(body.name || '').trim().slice(0, 80);
  if (name.length < 2) throw L.httpError(400, 'Community ka naam likhein.');
  const description = String(body.description || '').trim().slice(0, 300);
  const announcement = String(body.announcement || '').trim().slice(0, 1000);
  const photo = L.cleanImage(body.photo, L.CAPS.groupPhoto, 'Community photo');
  const groupIds = [...new Set((Array.isArray(body.groupIds) ? body.groupIds : []).map(String))]
    .filter(Boolean).slice(0, 20);
  // Only groups I belong to can be linked.
  let linked = [];
  if (groupIds.length) {
    const ph = groupIds.map((_, i) => '$' + (i + 2)).join(',');
    linked = (await L.q(
      `SELECT c.id FROM chat_conversations c
       JOIN chat_members m ON m.conversation_id=c.id AND m.user_id=$1
       WHERE c.type='group' AND c.id IN (${ph})`, [me.id, ...groupIds])).rows
      .map((r) => r.id);
  }
  const id = crypto.randomUUID();
  await L.q(
    `INSERT INTO chat_communities (id, owner_id, name, description, photo, announcement)
     VALUES ($1,$2,$3,$4,$5,$6)`, [id, me.id, name, description, photo, announcement]);
  await L.q(
    'INSERT INTO chat_community_members (community_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
    [id, me.id]);
  for (const gid of linked) {
    await L.q(
      'INSERT INTO chat_community_groups (community_id, conversation_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
      [id, gid]);
  }
  return { status: 200, body: { ok: true, id } };
}

async function joinCommunity(me, communityId) {
  const c = (await L.q('SELECT id FROM chat_communities WHERE id=$1', [communityId])).rows[0];
  if (!c) throw L.httpError(404, 'Community nahi mili.');
  await L.q(
    'INSERT INTO chat_community_members (community_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
    [communityId, me.id]);
  return { status: 200, body: { ok: true, joined: true } };
}

async function leaveCommunity(me, communityId) {
  const c = (await L.q(
    'SELECT owner_id FROM chat_communities WHERE id=$1', [communityId])).rows[0];
  if (!c) throw L.httpError(404, 'Community nahi mili.');
  if (c.owner_id === me.id) throw L.httpError(400, 'Owner community nahi chhor sakta.');
  await L.q('DELETE FROM chat_community_members WHERE community_id=$1 AND user_id=$2',
    [communityId, me.id]);
  return { status: 200, body: { ok: true, joined: false } };
}

async function communityAnnouncement(me, communityId, body) {
  const c = (await L.q(
    'SELECT owner_id FROM chat_communities WHERE id=$1', [communityId])).rows[0];
  if (!c) throw L.httpError(404, 'Community nahi mili.');
  if (c.owner_id !== me.id) throw L.httpError(403, 'Sirf owner announcement badal sakta hai.');
  const announcement = String(body.announcement || '').trim().slice(0, 1000);
  await L.q('UPDATE chat_communities SET announcement=$1, updated_at=now() WHERE id=$2',
    [announcement, communityId]);
  return { status: 200, body: { ok: true, announcement } };
}

async function communityAddGroup(me, communityId, body) {
  const c = (await L.q(
    'SELECT owner_id FROM chat_communities WHERE id=$1', [communityId])).rows[0];
  if (!c) throw L.httpError(404, 'Community nahi mili.');
  if (c.owner_id !== me.id) throw L.httpError(403, 'Sirf owner group jor sakta hai.');
  const groupId = String(body.groupId || '');
  const g = (await L.q(
    `SELECT c.id FROM chat_conversations c
     JOIN chat_members m ON m.conversation_id=c.id AND m.user_id=$2
     WHERE c.id=$1 AND c.type='group'`, [groupId, me.id])).rows[0];
  if (!g) throw L.httpError(404, 'Group nahi mila ya aap member nahi hain.');
  await L.q(
    'INSERT INTO chat_community_groups (community_id, conversation_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
    [communityId, groupId]);
  return { status: 200, body: { ok: true } };
}

async function markRead(me, convId) {
  await memberRow(me, convId);
  await L.q(
    'UPDATE chat_members SET last_read_at=now() WHERE conversation_id=$1 AND user_id=$2',
    [convId, me.id]);
  return { status: 200, body: { ok: true } };
}

/* ---------------- status (24h) ----------------
 * Visibility rule: my own status always; admin status to everyone
 * (even if the admin's own privacy_status says otherwise); otherwise
 * the poster's privacy_status setting decides: 'everyone' = all users,
 * 'contacts' (default) = MUTUAL saved numbers only: viewer saved the
 * poster's number AND poster saved the viewer's number (both sides),
 * 'nobody' = only the poster.
 */
const STATUS_VISIBLE = `(
  s.user_id=$1
  OR ($2<>'' AND lower(u.email)=$2)
  OR COALESCE(u.privacy_status, 'contacts')='everyone'
  OR (COALESCE(u.privacy_status, 'contacts')='contacts'
      AND EXISTS (SELECT 1 FROM chat_contacts ct
                  WHERE ct.owner_id=$1 AND ct.contact_id=s.user_id)
      AND EXISTS (SELECT 1 FROM chat_contacts ct2
                  WHERE ct2.owner_id=s.user_id AND ct2.contact_id=$1))
)`;

async function listStatus(me, query) {
  const lite = !!(query && query.get('lite') === '1');
  const rows = (await L.q(
    `SELECT s.id, s.user_id, s.text, s.image, s.video, s.created_at, s.expires_at,
            u.name, u.photo, u.photo_video, u.phone, u.email AS poster_email, u.privacy_photo,
            u.badge_verified AS poster_badge,
            (ct.contact_id IS NOT NULL) AS poster_saved,
            (mv.status_id IS NOT NULL) AS viewed_by_me,
            (sm.muted_id IS NOT NULL) AS muted_by_me,
            COUNT(v.status_id)::int AS viewer_count
     FROM chat_status s JOIN chat_users u ON u.id=s.user_id
     LEFT JOIN chat_status_views v ON v.status_id=s.id
     LEFT JOIN chat_contacts ct ON ct.owner_id=$1 AND ct.contact_id=s.user_id
     LEFT JOIN chat_contacts ct2 ON ct2.owner_id=s.user_id AND ct2.contact_id=$1
     LEFT JOIN chat_status_views mv ON mv.status_id=s.id AND mv.viewer_id=$1
     LEFT JOIN chat_status_mutes sm ON sm.owner_id=$1 AND sm.muted_id=s.user_id
     WHERE s.expires_at > now() AND u.disabled=false AND (
       s.user_id=$1 OR ($2<>'' AND lower(u.email)=$2)
       OR COALESCE(u.privacy_status, 'contacts')='everyone'
       OR (COALESCE(u.privacy_status, 'contacts')='contacts'
           AND ct.contact_id IS NOT NULL AND ct2.contact_id IS NOT NULL))
     GROUP BY s.id, s.user_id, s.text, s.image, s.video, s.created_at, s.expires_at, u.name, u.photo, u.phone, u.email, u.privacy_photo, u.badge_verified, ct.contact_id, ct2.contact_id, mv.status_id, sm.muted_id
     ORDER BY s.created_at DESC LIMIT 200`, [me.id, L.adminEmail()])).rows;
  // Viewers list only for my own statuses.
  const myIds = rows.filter((r) => r.user_id === me.id).map((r) => r.id);
  const viewersByStatus = {};
  if (myIds.length) {
    const ph = myIds.map((_, i) => '$' + (i + 1)).join(',');
    const views = (await L.q(
      `SELECT v.status_id, v.viewed_at, u.id, u.name, u.phone, u.photo,
              u.email, u.badge_verified
       FROM chat_status_views v JOIN chat_users u ON u.id=v.viewer_id
       WHERE v.status_id IN (${ph}) ORDER BY v.viewed_at DESC`, myIds)).rows;
    for (const v of views) {
      (viewersByStatus[v.status_id] = viewersByStatus[v.status_id] || []).push({
        id: v.id, name: v.name, phone: v.phone, photo: lite ? null : (v.photo || null),
        verifiedBadge: badgeOf(v.email, v.badge_verified),
        viewedAt: L.iso(v.viewed_at),
      });
    }
  }
  return {
    status: 200,
    body: {
      statuses: rows.map((r) => ({
        id: r.id, userId: r.user_id, name: r.name, phone: r.phone,
        photo: lite ? null : ((r.user_id === me.id
          || privacyAllows(r.privacy_photo, r.poster_saved, 'everyone'))
          ? (r.photo || null) : null),
        photoVideo: lite ? null : ((r.user_id === me.id
          || privacyAllows(r.privacy_photo, r.poster_saved, 'everyone'))
          ? (r.photo_video || null) : null),
        text: r.text || '', image: lite ? null : (r.image || null), video: lite ? null : (r.video || null),
        hasImage: !!r.image, hasVideo: !!r.video,
        createdAt: L.iso(r.created_at), expiresAt: L.iso(r.expires_at),
        viewers: viewersByStatus[r.id] || [],
        viewerCount: r.viewer_count || 0,
        mine: r.user_id === me.id,
        viewedByMe: !!r.viewed_by_me, mutedByMe: !!r.muted_by_me,
        admin: L.isAdminEmail(r.poster_email), // boolean only, never the email
        verifiedBadge: badgeOf(r.poster_email, r.poster_badge),
      })),
    },
  };
}

async function postStatus(me, body) {
  L.rateLimit('status:' + me.id, 30, 3600 * 1000);
  await requireAppOpen('statusOpen', me.email, 'Status posting is closed right now.');
  const text = String(body.text || '').trim().slice(0, 500);
  const image = L.cleanImage(body.image, L.CAPS.statusImage, 'Status photo');
  const video = L.cleanVideo(body.video, L.CAPS.statusVideo, 'Status video');
  if (!text && !image && !video) throw L.httpError(400, 'Status mein text, photo ya video ho.');
  const id = crypto.randomUUID();
  const row = (await L.q(
    `INSERT INTO chat_status (id, user_id, text, image, video, expires_at)
     VALUES ($1,$2,$3,$4,$5, now() + interval '24 hours') RETURNING *`,
    [id, me.id, text, image, video])).rows[0];
  return {
    status: 200,
    body: {
      ok: true, id,
      status: {
        id, userId: me.id, name: me.name, phone: me.phone, photo: me.photo || null, photoVideo: me.photo_video || null,
        text, image, video, createdAt: L.iso(row.created_at), expiresAt: L.iso(row.expires_at),
        viewers: [], viewerCount: 0, mine: true, admin: L.isAdminEmail(me.email),
        verifiedBadge: L.hasVerifiedBadge(me),
      },
    },
  };
}

async function viewStatus(me, statusId) {
  const row = (await L.q(
    `SELECT s.id, s.user_id, u.email AS poster_email, u.privacy_status
     FROM chat_status s JOIN chat_users u ON u.id=s.user_id
     WHERE s.id=$1 AND s.expires_at > now() AND u.disabled=false`,
    [statusId])).rows[0];
  if (!row) throw L.httpError(404, 'Status nahi mila.');
  const privacy = row.privacy_status || 'contacts';
  let visible = row.user_id === me.id || L.isAdminEmail(row.poster_email) || privacy === 'everyone';
  if (!visible && privacy === 'contacts') {
    const a = (await L.q('SELECT 1 FROM chat_contacts WHERE owner_id=$1 AND contact_id=$2', [me.id, row.user_id])).rows[0];
    const b = (await L.q('SELECT 1 FROM chat_contacts WHERE owner_id=$1 AND contact_id=$2', [row.user_id, me.id])).rows[0];
    visible = !!(a && b);
  }
  if (!visible) throw L.httpError(404, 'Status nahi mila.');
  if (row.user_id !== me.id) {
    await L.q(
      `INSERT INTO chat_status_views (status_id, viewer_id) VALUES ($1,$2)
       ON CONFLICT DO NOTHING`, [statusId, me.id]);
  }
  return { status: 200, body: { ok: true } };
}

/* Data saver: fetch one item's media only when the person taps it. */
async function messageMedia(me, convId, msgId) {
  await memberRow(me, convId);
  const r = (await L.q(
    'SELECT image, audio, video, meta, deleted_everyone FROM chat_messages WHERE id=$1 AND conversation_id=$2',
    [msgId, convId])).rows[0];
  if (!r || r.deleted_everyone) throw L.httpError(404, 'Message nahi mila.');
  const viewOnce = r.meta && r.meta.kind === 'viewonce';
  return { status: 200, body: {
    image: viewOnce ? null : (r.image || null),
    audio: r.audio || null, video: r.video || null,
    data: (r.meta && r.meta.data) || null,
  } };
}

async function statusMedia(me, statusId) {
  const row = (await L.q(
    `SELECT s.user_id, s.image, s.video, u.email AS poster_email, u.privacy_status
     FROM chat_status s JOIN chat_users u ON u.id=s.user_id
     WHERE s.id=$1 AND s.expires_at > now() AND u.disabled=false`,
    [statusId])).rows[0];
  if (!row) throw L.httpError(404, 'Status nahi mila.');
  const privacy = row.privacy_status || 'contacts';
  let visible = row.user_id === me.id || L.isAdminEmail(row.poster_email) || privacy === 'everyone';
  if (!visible && privacy === 'contacts') {
    const a = (await L.q('SELECT 1 FROM chat_contacts WHERE owner_id=$1 AND contact_id=$2', [me.id, row.user_id])).rows[0];
    const b = (await L.q('SELECT 1 FROM chat_contacts WHERE owner_id=$1 AND contact_id=$2', [row.user_id, me.id])).rows[0];
    visible = !!(a && b);
  }
  if (!visible) throw L.httpError(404, 'Status nahi mila.');
  return { status: 200, body: { image: row.image || null, video: row.video || null } };
}

async function channelPostMedia(me, channelId, postId) {
  const ch = await channelRow(channelId);
  if (!ch.is_admin && ch.owner_id !== me.id) {
    const follow = (await L.q(
      'SELECT 1 FROM chat_channel_followers WHERE channel_id=$1 AND user_id=$2',
      [channelId, me.id])).rows[0];
    if (!follow) throw L.httpError(403, 'Pehle is channel ko follow karein.');
  }
  const r = (await L.q(
    'SELECT image FROM chat_channel_posts WHERE id=$1 AND channel_id=$2',
    [postId, channelId])).rows[0];
  if (!r) throw L.httpError(404, 'Post nahi mili.');
  return { status: 200, body: { image: r.image || null } };
}

async function deleteStatus(me, statusId) {
  const row = (await L.q('SELECT user_id FROM chat_status WHERE id=$1', [statusId])).rows[0];
  if (!row) throw L.httpError(404, 'Status nahi mila.');
  if (row.user_id !== me.id && !L.isAdminEmail(me.email)) {
    throw L.httpError(403, 'Sirf apna status delete kar sakte hain.');
  }
  await L.q('DELETE FROM chat_status WHERE id=$1', [statusId]);
  return { status: 200, body: { ok: true } };
}

/* ---------------- calls & WebRTC signaling ---------------- */

async function listCalls(me) {
  const rows = (await L.q(
    `SELECT c.id, c.caller_id, c.callee_id, c.status, c.kind, c.started_at, c.ended_at,
            cu.name AS caller_name, cu.photo AS caller_photo,
            cu.email AS caller_email, cu.badge_verified AS caller_badge,
            eu.name AS callee_name, eu.photo AS callee_photo,
            eu.email AS callee_email, eu.badge_verified AS callee_badge
     FROM chat_calls c
     JOIN chat_users cu ON cu.id=c.caller_id
     JOIN chat_users eu ON eu.id=c.callee_id
     WHERE (c.caller_id=$1 OR c.callee_id=$1)
       AND c.started_at > COALESCE((SELECT calls_cleared_at FROM chat_users WHERE id=$1), '-infinity'::timestamptz)
     ORDER BY c.started_at DESC LIMIT 50`, [me.id])).rows;
  return {
    status: 200,
    body: {
      calls: rows.map((r) => {
        const outgoing = r.caller_id === me.id;
        return {
          id: r.id, callerId: r.caller_id, calleeId: r.callee_id,
          otherId: outgoing ? r.callee_id : r.caller_id,
          otherName: outgoing ? r.callee_name : r.caller_name,
          otherPhoto: (outgoing ? r.callee_photo : r.caller_photo) || null,
          otherVerifiedBadge: outgoing
            ? badgeOf(r.callee_email, r.callee_badge)
            : badgeOf(r.caller_email, r.caller_badge),
          direction: outgoing ? 'outgoing' : 'incoming',
          kind: r.kind || 'voice',
          status: r.status,
          startedAt: L.iso(r.started_at), endedAt: L.iso(r.ended_at),
        };
      }),
    },
  };
}

async function findActiveCall(meId, otherId, callId) {
  if (callId) {
    const row = (await L.q(
      `SELECT * FROM chat_calls WHERE id=$1
         AND ((caller_id=$2 AND callee_id=$3) OR (caller_id=$3 AND callee_id=$2))`,
      [String(callId), meId, otherId])).rows[0];
    if (row) return row;
  }
  return (await L.q(
    `SELECT * FROM chat_calls
     WHERE ((caller_id=$1 AND callee_id=$2) OR (caller_id=$2 AND callee_id=$1))
       AND status IN ('ringing','ongoing')
       AND started_at > now() - interval '2 hours'
     ORDER BY started_at DESC LIMIT 1`, [meId, otherId])).rows[0] || null;
}

async function signal(me, body) {
  L.rateLimit('signal:' + me.id, 240, 60 * 1000);
  const toUserId = String(body.toUserId || '');
  const type = String(body.type || '');
  if (!SIGNAL_TYPES.has(type)) throw L.httpError(400, 'Call signal type ghalat hai.');
  if (!toUserId || toUserId === me.id) throw L.httpError(400, 'Sahi user chunein.');
  const target = (await L.q(
    'SELECT id FROM chat_users WHERE id=$1 AND verified=true AND disabled=false', [toUserId])).rows[0];
  if (!target) throw L.httpError(404, 'User nahi mila.');
  let data = (body.data && typeof body.data === 'object') ? body.data : {};
  if (JSON.stringify(data).length > 30000) throw L.httpError(413, 'Call data bohat bara hai.');

  let callId = data.callId ? String(data.callId) : null;
  if (type === 'offer') {
    callId = crypto.randomUUID();
    const kind = data.kind === 'video' ? 'video' : 'voice';
    await L.q(
      `INSERT INTO chat_calls (id, caller_id, callee_id, status, kind)
       VALUES ($1,$2,$3,'ringing',$4)`, [callId, me.id, toUserId, kind]);
    data = Object.assign({}, data, { callId, kind });
  } else if (type === 'answer') {
    const call = await findActiveCall(me.id, toUserId, callId);
    if (call) {
      callId = call.id;
      await L.q("UPDATE chat_calls SET status='ongoing' WHERE id=$1 AND status='ringing'", [call.id]);
      data = Object.assign({}, data, { callId });
    }
  } else if (type === 'end' || type === 'reject' || type === 'busy') {
    const call = await findActiveCall(me.id, toUserId, callId);
    if (call) {
      callId = call.id;
      const status = type === 'reject' ? 'rejected' : type === 'busy' ? 'busy' : 'ended';
      await L.q(
        'UPDATE chat_calls SET status=$1, ended_at=now() WHERE id=$2 AND ended_at IS NULL',
        [status, call.id]);
      data = Object.assign({}, data, { callId });
    }
  }

  const id = crypto.randomUUID();
  await L.q(
    `INSERT INTO chat_signals (id, from_user_id, to_user_id, type, data, expires_at)
     VALUES ($1,$2,$3,$4,$5::jsonb, now() + interval '2 minutes')`,
    [id, me.id, toUserId, type, JSON.stringify(data)]);
  return { status: 200, body: { ok: true, signalId: id, callId } };
}

async function pollSignals(me) {
  const rows = (await L.q(
    `SELECT s.id, s.from_user_id, s.type, s.data, s.created_at,
            u.name AS from_name, u.photo AS from_photo,
            u.email AS from_email, u.badge_verified AS from_badge
     FROM chat_signals s JOIN chat_users u ON u.id=s.from_user_id
     WHERE s.to_user_id=$1 AND s.expires_at > now()
     ORDER BY s.created_at ASC LIMIT 50`, [me.id])).rows;
  if (rows.length) {
    await L.q('DELETE FROM chat_signals WHERE id = ANY($1)', [rows.map((r) => r.id)]);
  }
  await L.q(
    'DELETE FROM chat_signals WHERE to_user_id=$1 AND expires_at <= now()', [me.id]
  ).catch(() => {});
  return {
    status: 200,
    body: {
      signals: rows.map((r) => ({
        id: r.id, fromUserId: r.from_user_id, fromName: r.from_name,
        fromPhoto: r.from_photo || null,
        fromVerifiedBadge: badgeOf(r.from_email, r.from_badge),
        type: r.type,
        data: r.data || {}, createdAt: L.iso(r.created_at),
      })),
    },
  };
}

/* ---------------- profile ---------------- */

async function updateProfile(me, body) {
  if (body.phone !== undefined && L.cleanPhone(body.phone) !== me.phone) {
    throw L.httpError(409, 'Mobile number cannot be changed.');
  }
  const sets = [];
  const params = [];
  const add = (col, val) => { params.push(val); sets.push(col + '=$' + params.length); };
  if (body.name !== undefined) add('name', L.cleanName(body.name));
  if (body.about !== undefined) add('about', String(body.about || '').trim().slice(0, 200));
  if (body.photo !== undefined) add('photo', L.cleanImage(body.photo, L.CAPS.profilePhoto, 'Profile photo'));
  if (body.photoVideo !== undefined) add('photo_video', L.cleanProfileVideo(body.photoVideo, L.CAPS.profileVideo));
  if (!sets.length) throw L.httpError(400, 'Kuch change nahi bheja.');
  params.push(me.id);
  const row = (await L.q(
    `UPDATE chat_users SET ${sets.join(', ')}, updated_at=now()
     WHERE id=$${params.length} RETURNING *`, params)).rows[0];
  return { status: 200, body: { ok: true, user: L.publicUser(row) } };
}

async function changePassword(me, body) {
  L.rateLimit('pw:' + me.id, 10, 3600 * 1000);
  const ok = await L.checkPassword(String(body.oldPassword || ''), me.password_hash);
  if (!ok) throw L.httpError(401, 'Purana password ghalat hai.');
  const hash = await L.hashPassword(L.cleanPassword(body.newPassword));
  await L.q('UPDATE chat_users SET password_hash=$1, updated_at=now() WHERE id=$2', [hash, me.id]);
  return { status: 200, body: { ok: true } };
}

/* ---------------- channels (one-way broadcast) ----------------
 * Only the channel owner posts; followers read. A channel created by
 * the admin account has is_admin=true: it is listed for every user
 * with following=true forced, and everyone may read its posts.
 */

async function listChannels(me) {
  const rows = (await L.q(
    `SELECT ch.id, ch.owner_id, ch.name, ch.description, ch.photo,
            ch.is_admin, ch.created_at,
            owner.email AS owner_email, owner.badge_verified AS owner_badge,
            COALESCE(fc.follower_count,0)::int AS follower_count,
            (mf.user_id IS NOT NULL) AS following
     FROM chat_channels ch
     JOIN chat_users owner ON owner.id=ch.owner_id
     LEFT JOIN (SELECT channel_id, COUNT(*) AS follower_count
                FROM chat_channel_followers GROUP BY channel_id) fc
       ON fc.channel_id=ch.id
     LEFT JOIN chat_channel_followers mf
       ON mf.channel_id=ch.id AND mf.user_id=$1
     WHERE owner.verified=true AND owner.disabled=false
     ORDER BY ch.is_admin DESC, ch.created_at DESC LIMIT 200`, [me.id])).rows;
  for (const r of rows) {
    const lp = (await L.q(
      `SELECT body, image, created_at FROM chat_channel_posts
       WHERE channel_id=$1 ORDER BY created_at DESC LIMIT 1`, [r.id])).rows[0] || {};
    const fr = (await L.q(
      'SELECT created_at, last_read_at FROM chat_channel_followers WHERE channel_id=$1 AND user_id=$2',
      [r.id, me.id])).rows[0];
    const since = fr ? (fr.last_read_at || fr.created_at) : null;
    r.unread = (r.owner_id === me.id || !since) ? 0 : ((await L.q(
      'SELECT COUNT(*)::int AS n FROM chat_channel_posts WHERE channel_id=$1 AND created_at > $2',
      [r.id, new Date(since).toISOString()])).rows[0] || {}).n || 0;
    r.last_body = lp.body || null;
    r.last_image = lp.image || null;
    r.last_at = lp.created_at || null;
  }
  rows.sort((a, b) => (b.is_admin - a.is_admin)
    || (new Date(b.last_at || b.created_at) - new Date(a.last_at || a.created_at)));
  return {
    status: 200,
    body: {
      channels: rows.map((r) => ({
        id: r.id,
        name: r.name,
        description: r.description || '',
        photo: r.photo || null,
        ownerId: r.owner_id,
        mine: r.owner_id === me.id,
        isAdmin: !!r.is_admin,
        verifiedBadge: !!r.is_admin || badgeOf(r.owner_email, r.owner_badge),
        // Admin channels reach everyone: following is forced true.
        following: !!r.is_admin || r.owner_id === me.id || !!r.following,
        followerCount: r.follower_count || 0,
        unread: r.unread || 0,
        lastPost: r.last_body ? String(r.last_body).slice(0, 120)
          : (r.last_image ? '📷 Photo' : null),
        lastAt: L.iso(r.last_at),
      })),
    },
  };
}


async function createChannel(me, body) {
  L.rateLimit('channel-create:' + me.id, 10, 3600 * 1000);
  await requireAppOpen('channelsOpen', me.email, 'Creating channels is closed right now.');
  const name = L.cleanName(body.name);
  const description = String(body.description || '').trim().slice(0, 500);
  const photo = L.cleanImage(body.photo, L.CAPS.channelPhoto, 'Channel photo');
  const isAdmin = L.isAdminEmail(me.email);
  const id = crypto.randomUUID();
  await L.q(
    `INSERT INTO chat_channels (id, owner_id, name, description, photo, is_admin)
     VALUES ($1,$2,$3,$4,$5,$6)`, [id, me.id, name, description, photo, isAdmin]);
  return { status: 200, body: { ok: true, id, isAdmin } };
}

async function channelRow(channelId) {
  const row = (await L.q(
    `SELECT ch.* FROM chat_channels ch
     JOIN chat_users owner ON owner.id=ch.owner_id
     WHERE ch.id=$1 AND owner.verified=true AND owner.disabled=false`,
    [channelId])).rows[0];
  if (!row) throw L.httpError(404, 'Channel nahi mila.');
  return row;
}

async function followChannel(me, channelId) {
  const ch = await channelRow(channelId);
  await L.q(
    `INSERT INTO chat_channel_followers (channel_id, user_id) VALUES ($1,$2)
     ON CONFLICT DO NOTHING`, [channelId, me.id]);
  return { status: 200, body: { ok: true, following: true, isAdmin: !!ch.is_admin } };
}

async function unfollowChannel(me, channelId) {
  const ch = await channelRow(channelId);
  await L.q(
    'DELETE FROM chat_channel_followers WHERE channel_id=$1 AND user_id=$2',
    [channelId, me.id]);
  // An admin channel still reaches everyone after unfollow.
  return { status: 200, body: { ok: true, following: !!ch.is_admin, isAdmin: !!ch.is_admin } };
}

async function listChannelPosts(me, channelId, query) {
  const lite = !!(query && query.get('lite') === '1');
  const ch = await channelRow(channelId);
  if (!ch.is_admin && ch.owner_id !== me.id) {
    const follow = (await L.q(
      'SELECT 1 FROM chat_channel_followers WHERE channel_id=$1 AND user_id=$2',
      [channelId, me.id])).rows[0];
    if (!follow) throw L.httpError(403, 'Pehle is channel ko follow karein.');
  }
  const rows = (await L.q(
    `SELECT id, body, image, meta, created_at FROM chat_channel_posts
     WHERE channel_id=$1 ORDER BY created_at DESC LIMIT 200`, [channelId])).rows;
  const votes = await pollVotesFor(rows.filter((r) => r.meta && r.meta.kind === 'poll').map((r) => r.id), me.id);
  const reactionsByPost = {};
  if (rows.length) {
    const ph = rows.map((_, i) => '$' + (i + 1)).join(',');
    const reacts = (await L.q(
      `SELECT post_id, user_id, emoji FROM chat_channel_post_reactions WHERE post_id IN (${ph})`,
      rows.map((r) => r.id))).rows;
    for (const r of reacts) {
      (reactionsByPost[r.post_id] = reactionsByPost[r.post_id] || [])
        .push({ userId: r.user_id, emoji: r.emoji, mine: r.user_id === me.id });
    }
  }
  return {
    status: 200,
    body: {
      posts: rows.map((r) => ({
        id: r.id, body: r.body || '', image: lite ? null : (r.image || null), hasImage: !!r.image,
        meta: pollShape(r.meta || {}, votes[r.id]),
        reactions: reactionsByPost[r.id] || [],
        createdAt: L.iso(r.created_at),
      })),
    },
  };
}

async function createChannelPost(me, channelId, body) {
  L.rateLimit('channel-post:' + me.id, 60, 3600 * 1000);
  const ch = await channelRow(channelId);
  if (ch.owner_id !== me.id) {
    throw L.httpError(403, 'Sirf channel ka owner post kar sakta hai.');
  }
  const text = String(body.body || '').trim().slice(0, 4000);
  const meta = cleanMeta(body);
  if (meta.kind && meta.kind !== 'poll') throw L.httpError(400, 'Channel par sirf poll lag sakta hai.');
  const image = L.cleanImage(body.image, L.CAPS.channelPostImage, 'Photo');
  if (!text && !image && !meta.kind) throw L.httpError(400, 'Post mein text ya photo ho.');
  const id = crypto.randomUUID();
  const row = (await L.q(
    `INSERT INTO chat_channel_posts (id, channel_id, body, image, meta)
     VALUES ($1,$2,$3,$4,$5::jsonb) RETURNING *`, [id, channelId, text, image, JSON.stringify(meta)])).rows[0];
  return {
    status: 200,
    body: {
      ok: true, id,
      post: { id, body: text, image, meta: pollShape(meta, null), reactions: [], createdAt: L.iso(row.created_at) },
    },
  };
}

async function channelPostReact(me, channelId, postId, body) {
  await channelRow(channelId);
  const post = (await L.q('SELECT id FROM chat_channel_posts WHERE id=$1 AND channel_id=$2', [postId, channelId])).rows[0];
  if (!post) throw L.httpError(404, 'Post nahi mili.');
  const emoji = String(body.emoji || '');
  if (!emoji) {
    await L.q('DELETE FROM chat_channel_post_reactions WHERE post_id=$1 AND user_id=$2', [postId, me.id]);
    return { status: 200, body: { ok: true, emoji: null } };
  }
  if (!REACTION_EMOJIS.has(emoji)) throw L.httpError(400, 'Ye emoji nahi chalega.');
  await L.q(`INSERT INTO chat_channel_post_reactions (post_id, user_id, emoji) VALUES ($1,$2,$3)
             ON CONFLICT (post_id, user_id) DO UPDATE SET emoji=EXCLUDED.emoji`,
    [postId, me.id, emoji]);
  return { status: 200, body: { ok: true, emoji } };
}
async function channelMarkRead(me, channelId) {
  await channelRow(channelId);
  await L.q(`INSERT INTO chat_channel_followers (channel_id, user_id, last_read_at) VALUES ($1,$2,now())
             ON CONFLICT (channel_id, user_id) DO UPDATE SET last_read_at=now()`, [channelId, me.id]);
  return { status: 200, body: { ok: true } };
}

/* ---------------- settings ---------------- */

const PRIVACY_VALUES = new Set(['everyone', 'contacts', 'nobody']);

function settingsOf(user) {
  return {
    privacyLastSeen: user.privacy_last_seen || 'everyone',
    privacyPhoto: user.privacy_photo || 'everyone',
    privacyStatus: user.privacy_status || 'contacts',
    notifications: user.notifications === null || user.notifications === undefined
      ? true : !!user.notifications,
    readReceipts: user.read_receipts === null || user.read_receipts === undefined
      ? true : !!user.read_receipts,
  };
}

async function getSettings(me) {
  return { status: 200, body: { settings: settingsOf(me) } };
}

async function updateSettings(me, body) {
  const sets = [];
  const params = [];
  const add = (col, val) => { params.push(val); sets.push(col + '=$' + params.length); };
  const privacyField = (key, col) => {
    if (body[key] === undefined) return;
    const v = String(body[key] || '').trim().toLowerCase();
    if (!PRIVACY_VALUES.has(v)) {
      throw L.httpError(400, key + ' sirf everyone, contacts ya nobody ho sakta hai.');
    }
    add(col, v);
  };
  privacyField('privacyLastSeen', 'privacy_last_seen');
  privacyField('privacyPhoto', 'privacy_photo');
  privacyField('privacyStatus', 'privacy_status');
  if (body.notifications !== undefined) {
    if (typeof body.notifications !== 'boolean') {
      throw L.httpError(400, 'notifications sirf true ya false ho sakta hai.');
    }
    add('notifications', body.notifications);
  }
  if (body.readReceipts !== undefined) {
    if (typeof body.readReceipts !== 'boolean') throw L.httpError(400, 'readReceipts sirf true ya false ho sakta hai.');
    add('read_receipts', body.readReceipts);
  }
  if (!sets.length) throw L.httpError(400, 'Kuch change nahi bheja.');
  params.push(me.id);
  const row = (await L.q(
    `UPDATE chat_users SET ${sets.join(', ')}, updated_at=now()
     WHERE id=$${params.length} RETURNING *`, params)).rows[0];
  return { status: 200, body: { ok: true, settings: settingsOf(row) } };
}

/* ---------------- assistant (rule-based, NOT an AI model) ----------------
 * Keyword matching only: no paid API, no external calls, no model.
 * Answers are fixed easy English text about this app. Urdu keyword
 * matching stays so people writing Urdu in chat still get help.
 * Anything unmatched gets the topic list. Response is labelled
 * ruleBased:true so the frontend can say so honestly.
 */
/* Multilingual fallback: answers in the language the person wrote in
   (Urdu script, Roman Urdu, English, Arabic, Hindi, Persian, Pashto,
   Bengali, Punjabi, Spanish, French, German, Portuguese, Turkish).
   Full open-ended AI answers still need GEMINI_API_KEY in server env. */
function detectLang(message) {
  const t = String(message || '');
  if (/[\u0600-\u06FF]/.test(t)) {
    if (/[ٹڈڑےھں]/.test(t) || /(کیا|ہے|میں|نہیں|کرو|بتاؤ|چاہیے|میرا|تم|آپ|کیسے|کہاں|کب|کیوں)/.test(t)) return 'ur';
    if (/[ڳڻڍ]/.test(t) || /(زه|تاسو|څنګه|مننه|هو|نه يم)/.test(t)) return 'ps';
    if (/[پچگژ]/.test(t) && /(می|است|شما|چطور|سلام|لطفا|ممنون)/.test(t)) return 'fa';
    if (/(كيف|ما|هل|شكرا|مرحبا|أريد|يمكن)/.test(t)) return 'ar';
    return 'ur';
  }
  if (/[\u0900-\u097F]/.test(t)) return 'hi';
  if (/[\u0980-\u09FF]/.test(t)) return 'bn';
  if (/[\u0A00-\u0A7F]/.test(t)) return 'pa';
  const low = ' ' + t.toLowerCase() + ' ';
  const romanWords = [' kya ', ' hai ', ' nahi ', ' karo ', ' batao ', ' chahiye ', ' mera ', ' meri ', ' tum ', ' aap ', ' kaise ', ' kahan ', ' kab ', ' kyun ', ' mujhe ', ' wala ', ' wali ', ' hoga ', ' karein ', ' shukriya ', ' salam ', ' theek ', ' acha ', ' bhai ', ' yar ', ' yaar ', ' mein ', ' se ', ' ko ', ' ka ', ' ki ', ' ke ', ' aur ', ' bhi ', ' ho ', ' gaya ', ' jaye ', ' bhejo ', ' dekho ', ' suno ', ' abhi ', ' phir ', ' lekin ', ' agar ', ' toh ', ' matlab ', ' samajh ', ' jawab ', ' sawal ', ' parho ', ' likho ', ' banao ', ' madad '];
  let romanHits = 0;
  for (const w of romanWords) if (low.includes(w)) romanHits++;
  if (romanHits >= 2) return 'roman';
  if (/\b(hola|gracias|como|qué|quiero|puedes|ayuda|por favor)\b/.test(low)) return 'es';
  if (/\b(bonjour|merci|comment|je veux|aide|s'il vous plaît)\b/.test(low)) return 'fr';
  if (/\b(hallo|danke|wie geht|ich möchte|hilfe|bitte)\b/.test(low)) return 'de';
  if (/\b(olá|obrigado|como vai|quero|ajuda|por favor)\b/.test(low)) return 'pt';
  if (/\b(merhaba|teşekkür|nasıl|istiyorum|yardım|lütfen)\b/.test(low)) return 'tr';
  if (romanHits === 1) return 'roman';
  return 'en';
}

const ASSISTANT_TEXT = {
  en: {
    topics: 'I can help with these things:\n1. Creating an account\n2. QR login\n3. Link with phone number (code)\n4. Status\n5. Groups\n6. Channels\n7. Calls\n8. Installing the app\n9. Settings / privacy\n10. Linked devices\nAsk in simple words, for example: "How do I use QR login?"',
    hello: 'Hello! ', thanks: 'You are welcome! Ask if you have another question.\n',
    sorry: 'Sorry, I do not have a full answer for that yet. ',
    owner: 'Hello Imran! I recognize you — you are the owner of RONAQ Chat. How can I help you today?',
  },
  ur: {
    topics: 'میں ان چیزوں میں مدد کر سکتا ہوں:\n1. اکاؤنٹ بنانا\n2. QR لاگ اِن\n3. نمبر سے لنک (کوڈ)\n4. اسٹیٹس\n5. گروپ\n6. چینل\n7. کال\n8. ایپ انسٹال کرنا\n9. سیٹنگ / پرائیویسی\n10. لنک ڈیوائس\nسادہ لفظوں میں پوچھو، جیسے: "QR لاگ اِن کیسے کروں؟"',
    hello: 'السلام علیکم! ', thanks: 'کوئی بات نہیں! اور کوئی سوال ہو تو پوچھو۔\n',
    sorry: 'معذرت، اس کا مکمل جواب ابھی میرے پاس نہیں ہے۔ ',
    owner: 'السلام علیکم عمران! میں نے تمہیں پہچان لیا — تم RONAQ Chat کے مالک ہو۔ آج کیا مدد کروں؟',
  },
  roman: {
    topics: 'Main in cheezon mein madad kar sakta hoon:\n1. Account banana\n2. QR login\n3. Number se link (code)\n4. Status\n5. Group\n6. Channel\n7. Call\n8. App install karna\n9. Settings / privacy\n10. Linked devices\nSaada lafzon mein poochho, jaise: "QR login kaise karoon?"',
    hello: 'Assalam-o-Alaikum! ', thanks: 'Koi baat nahi! Aur koi sawal ho to poochho.\n',
    sorry: 'Maazrat, is ka mukammal jawab abhi mere paas nahi hai. ',
    owner: 'Assalam-o-Alaikum Imran! Maine tumhein pehchan liya — tum RONAQ Chat ke owner ho. Aaj kya madad karoon?',
  },
  ar: {
    topics: 'يمكنني المساعدة في: إنشاء حساب، تسجيل الدخول بـ QR، الربط برقم الهاتف، الحالة، المجموعات، القنوات، المكالمات، تثبيت التطبيق، الإعدادات والخصوصية، الأجهزة المرتبطة. اسأل بكلمات بسيطة.',
    hello: 'مرحبا! ', thanks: 'على الرحب والسعة! اسأل إذا كان لديك سؤال آخر.\n',
    sorry: 'عذرا، ليس لدي إجابة كاملة عن ذلك بعد. ',
    owner: 'مرحبا عمران! تعرفت عليك — أنت صاحب RONAQ Chat. كيف أساعدك اليوم؟',
  },
  hi: {
    topics: 'मैं इन चीजों में मदद कर सकता हूँ: खाता बनाना, QR लॉगिन, नंबर से लिंक, स्टेटस, ग्रुप, चैनल, कॉल, ऐप इंस्टॉल, सेटिंग/प्राइवेसी, लिंक डिवाइस। आसान शब्दों में पूछो।',
    hello: 'नमस्ते! ', thanks: 'कोई बात नहीं! और कोई सवाल हो तो पूछो।\n',
    sorry: 'माफ़ करना, इसका पूरा जवाब अभी मेरे पास नहीं है। ',
    owner: 'नमस्ते इमरान! मैंने तुम्हें पहचान लिया — तुम RONAQ Chat के मालिक हो। आज क्या मदद करूँ?',
  },
  fa: {
    topics: 'می‌توانم در این موارد کمک کنم: ساخت حساب، ورود با QR، اتصال با شماره تلفن، وضعیت، گروه‌ها، کانال‌ها، تماس‌ها، نصب برنامه، تنظیمات و حریم خصوصی، دستگاه‌های متصل. ساده بپرسید.',
    hello: 'سلام! ', thanks: 'خواهش می‌کنم! اگر سؤال دیگری دارید بپرسید.\n',
    sorry: 'ببخشید، هنوز پاسخ کامل آن را ندارم. ',
    owner: 'سلام عمران! تو را شناختم — تو صاحب RONAQ Chat هستی. امروز چطور کمک کنم؟',
  },
  ps: {
    topics: 'زه په دې شیانو کې مرسته کولی شم: حساب جوړول، QR ننوتل، په شمېره نښلول، حالت، ډلې، چینلونه، زنګونه، اپ نصبول، تنظیمات او محرمیت، نښلول شوي وسایل. په ساده ټکو وپوښتئ.',
    hello: 'سلام! ', thanks: 'مننه! که بله پوښتنه لرئ وپوښتئ.\n',
    sorry: 'بخښنه غواړم، د دې بشپړ ځواب لا نه لرم. ',
    owner: 'سلام عمران! ما وپېژندلې — ته د RONAQ Chat خاوند یې. نن څنګه مرسته وکړم؟',
  },
  bn: {
    topics: 'আমি এসব বিষয়ে সাহায্য করতে পারি: অ্যাকাউন্ট তৈরি, QR লগইন, নম্বর দিয়ে লিংক, স্ট্যাটাস, গ্রুপ, চ্যানেল, কল, অ্যাপ ইনস্টল, সেটিংস/গোপনীয়তা, লিংক ডিভাইস। সহজ ভাষায় জিজ্ঞেস করো।',
    hello: 'হ্যালো! ', thanks: 'স্বাগতম! আর কোনো প্রশ্ন থাকলে জিজ্ঞেস করো।\n',
    sorry: 'দুঃখিত, এর পূর্ণ উত্তর এখনো আমার কাছে নেই। ',
    owner: 'হ্যালো ইমরান! তোমাকে চিনেছি — তুমি RONAQ Chat-এর মালিক। আজ কী সাহায্য করব?',
  },
  pa: {
    topics: 'ਮੈਂ ਇਹਨਾਂ ਚੀਜ਼ਾਂ ਵਿੱਚ ਮਦਦ ਕਰ ਸਕਦਾ ਹਾਂ: ਖਾਤਾ ਬਣਾਉਣਾ, QR ਲਾਗਇਨ, ਨੰਬਰ ਨਾਲ ਲਿੰਕ, ਸਟੇਟਸ, ਗਰੁੱਪ, ਚੈਨਲ, ਕਾਲ, ਐਪ ਇੰਸਟਾਲ, ਸੈਟਿੰਗ/ਪਰਾਈਵੇਸੀ, ਲਿੰਕ ਡਿਵਾਈਸ। ਸੌਖੇ ਸ਼ਬਦਾਂ ਵਿੱਚ ਪੁੱਛੋ।',
    hello: 'ਸਤਿ ਸ੍ਰੀ ਅਕਾਲ! ', thanks: 'ਕੋਈ ਗੱਲ ਨਹੀਂ! ਹੋਰ ਕੋਈ ਸਵਾਲ ਹੋਵੇ ਤਾਂ ਪੁੱਛੋ।\n',
    sorry: 'ਮਾਫ਼ ਕਰਨਾ, ਇਸ ਦਾ ਪੂਰਾ ਜਵਾਬ ਅਜੇ ਮੇਰੇ ਕੋਲ ਨਹੀਂ ਹੈ। ',
    owner: 'ਸਤਿ ਸ੍ਰੀ ਅਕਾਲ ਇਮਰਾਨ! ਮੈਂ ਤੈਨੂੰ ਪਛਾਣ ਲਿਆ — ਤੂੰ RONAQ Chat ਦਾ ਮਾਲਕ ਹੈਂ। ਅੱਜ ਕੀ ਮਦਦ ਕਰਾਂ?',
  },
  es: {
    topics: 'Puedo ayudar con: crear una cuenta, inicio con QR, enlazar con número de teléfono, estados, grupos, canales, llamadas, instalar la app, ajustes/privacidad y dispositivos enlazados. Pregunta con palabras simples.',
    hello: '¡Hola! ', thanks: '¡De nada! Pregunta si tienes otra duda.\n',
    sorry: 'Perdón, aún no tengo una respuesta completa para eso. ',
    owner: '¡Hola Imran! Te reconozco: eres el dueño de RONAQ Chat. ¿En qué te ayudo hoy?',
  },
  fr: {
    topics: "Je peux aider pour : créer un compte, connexion QR, lier avec le numéro de téléphone, statuts, groupes, chaînes, appels, installer l'app, réglages/confidentialité et appareils liés. Pose ta question simplement.",
    hello: 'Bonjour ! ', thanks: "De rien ! Pose une autre question si tu veux.\n",
    sorry: "Pardon, je n'ai pas encore de réponse complète à cela. ",
    owner: "Bonjour Imran ! Je te reconnais : tu es le propriétaire de RONAQ Chat. Comment puis-je t'aider aujourd'hui ?",
  },
  de: {
    topics: 'Ich kann helfen bei: Konto erstellen, QR-Anmeldung, mit Telefonnummer verbinden, Status, Gruppen, Kanäle, Anrufe, App installieren, Einstellungen/Datenschutz und verbundene Geräte. Frag in einfachen Worten.',
    hello: 'Hallo! ', thanks: 'Gern geschehen! Frag, wenn du noch etwas wissen willst.\n',
    sorry: 'Entschuldigung, dazu habe ich noch keine vollständige Antwort. ',
    owner: 'Hallo Imran! Ich erkenne dich — du bist der Besitzer von RONAQ Chat. Wie kann ich dir heute helfen?',
  },
  pt: {
    topics: 'Posso ajudar com: criar conta, login por QR, conectar com número de telefone, status, grupos, canais, chamadas, instalar o app, configurações/privacidade e dispositivos conectados. Pergunte com palavras simples.',
    hello: 'Olá! ', thanks: 'De nada! Pergunte se tiver outra dúvida.\n',
    sorry: 'Desculpe, ainda não tenho uma resposta completa para isso. ',
    owner: 'Olá Imran! Eu te reconheço — você é o dono do RONAQ Chat. Como posso ajudar hoje?',
  },
  tr: {
    topics: 'Şunlarda yardım edebilirim: hesap oluşturma, QR ile giriş, telefon numarasıyla bağlama, durum, gruplar, kanallar, aramalar, uygulamayı kurma, ayarlar/gizlilik ve bağlı cihazlar. Basit kelimelerle sor.',
    hello: 'Merhaba! ', thanks: 'Rica ederim! Başka sorun olursa sor.\n',
    sorry: 'Üzgünüm, buna henüz tam cevabım yok. ',
    owner: 'Merhaba Imran! Seni tanıdım — RONAQ Chat sahibisin. Bugün nasıl yardım edeyim?',
  },
};
function assistantText(lang) { return ASSISTANT_TEXT[lang] || ASSISTANT_TEXT.en; }
const ASSISTANT_TOPICS = ASSISTANT_TEXT.en.topics;

const ASSISTANT_RULES = [
  {
    keys: ['admin status', 'admin ka status', 'admin channel', 'admin broadcast',
      'ایڈمن اسٹیٹس', 'ایڈمن چینل'],
    reply: 'The admin status and admin channel are visible to all users, whether ' +
      'or not you have saved the admin number. An admin status stays for 24 hours. ' +
      'You do not need to follow the admin channel; everyone gets it automatically.',
    ur: 'ایڈمن اسٹیٹس اور ایڈمن چینل سب کو نظر آتے ہیں، چاہے ایڈمن کا نمبر سیف ہو یا نہ ہو۔ ایڈمن اسٹیٹس 24 گھنٹے رہتا ہے۔ ایڈمن چینل کو فالو کرنے کی ضرورت نہیں، وہ سب کو خود ملتا ہے۔',
    roman: 'Admin status aur admin channel sab ko nazar aate hain, chahe admin ka number save ho ya na ho. Admin status 24 ghantay rehta hai. Admin channel ko follow karne ki zaroorat nahi, wo sab ko khud milta hai.',
  },
  {
    keys: ['admin'],
    reply: 'The admin status and admin channel are visible to everyone. If you have ' +
      'a complaint about an account, contact the admin. Never give your password ' +
      'or code to anyone; the admin will never ask for it.',
    ur: 'ایڈمن اسٹیٹس اور ایڈمن چینل سب کو نظر آتے ہیں۔ کسی اکاؤنٹ کی شکایت ہو تو ایڈمن سے رابطہ کرو۔ اپنا پاس ورڈ یا کوڈ کسی کو نہ دو، ایڈمن کبھی نہیں مانگے گا۔',
    roman: 'Admin status aur admin channel sab ko nazar aate hain. Kisi account ki shikayat ho to admin se rabta karo. Apna password ya code kisi ko na do, admin kabhi nahi mangay ga.',
  },
  {
    keys: ['link with phone', 'phone number code', 'phone number se link',
      'number se link', '8 character', '8 digit', '8 wala code', 'xxxx',
      'computer par code', 'code computer', 'نمبر سے لنک', 'فون نمبر کوڈ'],
    reply: 'Link with phone number works like this:\n' +
      '1. On the computer login page, choose "Link with phone number".\n' +
      '2. Enter your mobile number; an 8-character code will appear (for example ABCD-EFGH).\n' +
      '3. In the mobile app, open Profile > Linked devices > Link with phone number.\n' +
      '4. Enter the same code in the mobile app and the computer will log in.\n' +
      'The code works for 3 minutes and can be used only once. Do not share it with anyone.',
    ur: 'نمبر سے لنک ایسے ہوتا ہے:\n1. کمپیوٹر کے لاگ اِن صفحے پر "Link with phone number" چنو۔\n2. اپنا موبائل نمبر لکھو، 8 حرفوں والا کوڈ آئے گا۔\n3. موبائل ایپ میں Profile > Linked devices > Link with phone number کھولو۔\n4. وہی کوڈ موبائل ایپ میں لکھو، کمپیوٹر لاگ اِن ہو جائے گا۔\nکوڈ 3 منٹ چلتا ہے اور ایک بار استعمال ہوتا ہے۔ کسی کو نہ بتاؤ۔',
    roman: 'Number se link aise hota hai:\n1. Computer ke login page par "Link with phone number" chuno.\n2. Apna mobile number likho, 8 harfon wala code aaye ga.\n3. Mobile app mein Profile > Linked devices > Link with phone number kholo.\n4. Wohi code mobile app mein likho, computer login ho jaye ga.\nCode 3 minute chalta hai aur aik baar istemal hota hai. Kisi ko na batao.',
  },
  {
    keys: ['qr', 'scan', 'کیو آر'],
    reply: 'QR login works like this:\n' +
      '1. Open the login page on your computer; a QR code will be shown.\n' +
      '2. Log in on the mobile app, then go to Linked devices and scan the QR code.\n' +
      '3. The computer will log in automatically.\n' +
      'The QR code works for 2 minutes and can be used only once. ' +
      'Never scan a QR code sent by someone else, and never send a photo of your QR code to anyone.',
    ur: 'QR لاگ اِن ایسے ہوتا ہے:\n1. کمپیوٹر پر لاگ اِن صفحہ کھولو، QR کوڈ آئے گا۔\n2. موبائل ایپ میں لاگ اِن کر کے Linked devices میں جا کر QR اسکین کرو۔\n3. کمپیوٹر خود لاگ اِن ہو جائے گا۔\nQR کوڈ 2 منٹ چلتا ہے اور ایک بار استعمال ہوتا ہے۔ کسی کا بھیجا QR کبھی اسکین نہ کرو اور اپنے QR کی تصویر کسی کو نہ بھیجو۔',
    roman: 'QR login aise hota hai:\n1. Computer par login page kholo, QR code aaye ga.\n2. Mobile app mein login kar ke Linked devices mein ja kar QR scan karo.\n3. Computer khud login ho jaye ga.\nQR code 2 minute chalta hai aur aik baar istemal hota hai. Kisi ka bheja QR kabhi scan na karo aur apne QR ki tasveer kisi ko na bhejo.',
  },
  {
    keys: ['linked device', 'linked devices', 'device band', 'device logout',
      'device remove', 'dusra device', 'doosra device', 'computer logout',
      'لنکڈ ڈیوائس', 'لنک ڈیوائس'],
    reply: 'To see linked devices, open Profile > Linked devices in the mobile app. ' +
      'You will see the devices logged in by QR code or phone-number code. ' +
      'If a device is not yours, revoke it there and its login will end at once. ' +
      'To add a new device, use QR scan or Link with phone number.',
    ur: 'لنک ڈیوائس دیکھنے کے لیے موبائل ایپ میں Profile > Linked devices کھولو۔ وہاں QR یا نمبر کوڈ سے لاگ اِن ڈیوائس نظر آئیں گی۔ جو ڈیوائس تمہاری نہ ہو اسے وہیں ختم کر دو، اس کا لاگ اِن فوراً بند ہو جائے گا۔ نئی ڈیوائس کے لیے QR اسکین یا نمبر سے لنک استعمال کرو۔',
    roman: 'Linked devices dekhne ke liye mobile app mein Profile > Linked devices kholo. Wahan QR ya number code se login devices nazar aayen gi. Jo device tumhari na ho use wahin khatam kar do, us ka login foran band ho jaye ga. Nayi device ke liye QR scan ya number se link istemal karo.',
  },
  {
    keys: ['account banana', 'account banan', 'naya account', 'account kaise',
      'signup', 'sign up', 'register', 'create account', 'create an account', 'make an account', 'make account', 'open an account', 'creating an account', 'new account', 'account create', 'اکاؤنٹ', 'نیا اکاؤنٹ'],
    reply: 'Accounts are created only in the mobile app, not on a computer.\n' +
      '1. Install the app on your phone and open it.\n' +
      '2. Enter your name, mobile number, email and password.\n' +
      '3. A 6-digit code will be sent to your email; enter it and your account is ready.\n' +
      'After that, you can log in on a computer with QR scan or Link with phone number.',
    ur: 'اکاؤنٹ صرف موبائل ایپ میں بنتا ہے، کمپیوٹر پر نہیں۔\n1. فون میں ایپ انسٹال کر کے کھولو۔\n2. نام، موبائل نمبر، ای میل اور پاس ورڈ لکھو۔\n3. ای میل پر 6 ہندسوں کا کوڈ آئے گا، وہ لکھو تو اکاؤنٹ بن جائے گا۔\nاس کے بعد کمپیوٹر پر QR اسکین یا نمبر سے لنک کر کے لاگ اِن کر سکتے ہو۔',
    roman: 'Account sirf mobile app mein banta hai, computer par nahi.\n1. Phone mein app install kar ke kholo.\n2. Naam, mobile number, email aur password likho.\n3. Email par 6 hindson ka code aaye ga, wo likho to account ban jaye ga.\nIs ke baad computer par QR scan ya number se link kar ke login kar sakte ho.',
  },
  {
    keys: ['install', 'download', 'play store', 'app kahan', 'app kaise mile',
      'انسٹال', 'ڈاؤن لوڈ'],
    reply: 'To install the app, open the install link and download the app file. ' +
      'Android may ask you to allow installing from your browser once. ' +
      'The app is not on the Play Store yet. ' +
      'After installing, open it from your phone home screen. Install once — ' +
      'changes come into the app by themselves.',
    ur: 'ایپ انسٹال کرنے کے لیے انسٹال لنک کھول کر ایپ فائل ڈاؤن لوڈ کرو۔ اینڈرائیڈ ایک بار براؤزر سے انسٹال کی اجازت مانگ سکتا ہے۔ ایپ ابھی پلے اسٹور پر نہیں ہے۔ انسٹال کے بعد فون کی ہوم اسکرین سے کھولو۔ ایک بار انسٹال کرو، تبدیلیاں خود ایپ میں آ جائیں گی۔',
    roman: 'App install karne ke liye install link khol kar app file download karo. Android aik baar browser se install ki ijazat mang sakta hai. App abhi Play Store par nahi hai. Install ke baad phone ki home screen se kholo. Aik baar install karo, tabdeeliyan khud app mein aa jayen gi.',
  },
  {
    keys: ['channel', 'چینل', 'follow'],
    reply: 'A channel is a one-way broadcast: only the channel owner posts, and ' +
      'followers can only read, not reply.\n' +
      'To create a channel, go to Channels and create a new one with a name and ' +
      'description. Follow someone else\'s channel to see their posts. ' +
      'Everyone gets the admin channel automatically; no need to follow it.',
    ur: 'چینل ایک طرفہ ہوتا ہے: صرف چینل والا لکھتا ہے، فالو کرنے والے صرف پڑھتے ہیں، جواب نہیں دیتے۔ چینل بنانے کے لیے Channels میں جا کر نام اور تفصیل کے ساتھ نیا چینل بناؤ۔ کسی اور کا چینل فالو کرو تو اس کی پوسٹ نظر آئے گی۔ ایڈمن چینل سب کو خود ملتا ہے، فالو کی ضرورت نہیں۔',
    roman: 'Channel aik tarafah hota hai: sirf channel wala likhta hai, follow karne wale sirf parhte hain, jawab nahi dete. Channel banane ke liye Channels mein ja kar naam aur tafseel ke saath naya channel banao. Kisi aur ka channel follow karo to us ki post nazar aaye gi. Admin channel sab ko khud milta hai, follow ki zaroorat nahi.',
  },
  {
    keys: ['group', 'گروپ'],
    reply: 'To create a group, choose New chat / New group, enter a group name ' +
      'and pick members. Members are people whose number you have saved or found ' +
      'by search. Everyone in the group can send messages and photos.',
    ur: 'گروپ بنانے کے لیے New chat / New group چنو، گروپ کا نام لکھو اور بندے چنو۔ بندے وہی ہوں گے جن کا نمبر تم نے سیف کیا ہو یا تلاش سے ملے ہوں۔ گروپ میں سب پیغام اور تصویر بھیج سکتے ہیں۔',
    roman: 'Group banane ke liye New chat / New group chuno, group ka naam likho aur banday chuno. Banday wohi hon ge jin ka number tum ne save kiya ho ya talash se mile hon. Group mein sab paigham aur tasveer bhej sakte hain.',
  },
  {
    keys: ['status', 'اسٹیٹس', 'whatsapp story', 'my story'],
    reply: 'A status stays for 24 hours, with text or a photo. ' +
      'You can see a person\'s status only when you have saved each other\'s number. ' +
      'Only you can see who viewed your status. The admin status is visible to everyone.',
    ur: 'اسٹیٹس 24 گھنٹے رہتا ہے، لکھا ہوا یا تصویر۔ کسی کا اسٹیٹس تبھی نظر آتا ہے جب دونوں نے ایک دوسرے کا نمبر سیف کیا ہو۔ تمہارا اسٹیٹس کس نے دیکھا، یہ صرف تم دیکھ سکتے ہو۔ ایڈمن اسٹیٹس سب کو نظر آتا ہے۔',
    roman: 'Status 24 ghantay rehta hai, likha hua ya tasveer. Kisi ka status tabhi nazar aata hai jab dono ne aik dusre ka number save kiya ho. Tumhara status kis ne dekha, ye sirf tum dekh sakte ho. Admin status sab ko nazar aata hai.',
  },
  {
    keys: ['call', 'voice', 'کال', 'ویڈیو کال'],
    reply: 'To call someone, open their chat and tap the call button. ' +
      'Voice and video calls are available. Both sides need internet and the other ' +
      'person must be logged in to the app. Calls may not connect on some mobile ' +
      'networks; try Wi-Fi in that case. Your call list is in the Calls tab.',
    ur: 'کسی کو کال کرنے کے لیے اس کی چیٹ کھول کر کال والا بٹن دباؤ۔ آواز اور ویڈیو دونوں کال ہوتی ہیں۔ دونوں طرف انٹرنیٹ چاہیے اور دوسرا بندہ ایپ میں لاگ اِن ہو۔ کچھ موبائل نیٹ ورک پر کال نہیں ملتی، تب وائی فائی آزماؤ۔ کالوں کی فہرست Calls میں ہے۔',
    roman: 'Kisi ko call karne ke liye us ki chat khol kar call wala button dabao. Aawaz aur video dono call hoti hain. Dono taraf internet chahiye aur dusra banda app mein login ho. Kuch mobile network par call nahi milti, tab Wi-Fi aazmao. Callon ki fehrist Calls mein hai.',
  },
  {
    keys: ['setting', 'privacy', 'last seen', 'online chhup', 'photo chhup',
      'notification', 'سیٹنگ', 'پرائیویسی'],
    reply: 'In Settings you can change:\n' +
      '- Last seen / online: Everyone, Contacts or Nobody\n' +
      '- Profile photo: Everyone, Contacts or Nobody\n' +
      '- Status: Everyone, Contacts or Nobody\n' +
      '- Notifications: on or off\n' +
      'Contacts means only people who have saved your number. ' +
      'Nobody means no one can see it.',
    ur: 'سیٹنگ میں یہ بدل سکتے ہو:\n- آخری بار دیکھا / آن لائن: سب، رابطے یا کوئی نہیں\n- پروفائل تصویر: سب، رابطے یا کوئی نہیں\n- اسٹیٹس: سب، رابطے یا کوئی نہیں\n- اطلاع: آن یا آف\nرابطے کا مطلب صرف وہ لوگ جنہوں نے تمہارا نمبر سیف کیا ہو۔ کوئی نہیں کا مطلب کوئی بھی نہیں دیکھ سکتا۔',
    roman: 'Settings mein ye badal sakte ho:\n- Last seen / online: sab, rabte ya koi nahi\n- Profile tasveer: sab, rabte ya koi nahi\n- Status: sab, rabte ya koi nahi\n- Notification: on ya off\nRabte ka matlab sirf wo log jinhon ne tumhara number save kiya ho. Koi nahi ka matlab koi bhi nahi dekh sakta.',
  },
  {
    keys: ['password bhool', 'password bhul', 'login nahi', 'login kaise',
      'sign in', 'لاگ ان', 'لاگ اِن'],
    reply: 'There are three ways to log in:\n' +
      '1. Email and password (in the mobile app).\n' +
      '2. QR scan: scan the computer QR code with the mobile app.\n' +
      '3. Link with phone number: enter the 8-character code shown on the computer in the mobile app.\n' +
      'Accounts are created first in the mobile app; new accounts cannot be created on a computer.',
    ur: 'لاگ اِن کے تین طریقے ہیں:\n1. ای میل اور پاس ورڈ (موبائل ایپ میں)۔\n2. QR اسکین: کمپیوٹر کا QR موبائل ایپ سے اسکین کرو۔\n3. نمبر سے لنک: کمپیوٹر پر آیا 8 حرفوں والا کوڈ موبائل ایپ میں لکھو۔\nاکاؤنٹ پہلے موبائل ایپ میں بنتا ہے، کمپیوٹر پر نیا اکاؤنٹ نہیں بنتا۔',
    roman: 'Login ke teen tareeqay hain:\n1. Email aur password (mobile app mein).\n2. QR scan: computer ka QR mobile app se scan karo.\n3. Number se link: computer par aaya 8 harfon wala code mobile app mein likho.\nAccount pehle mobile app mein banta hai, computer par naya account nahi banta.',
  },
  {
    keys: ['code nahi aaya', 'code nahi aya', 'email code', 'verification code',
      '6 digit', '6-digit', 'کوڈ نہیں آیا', 'کوڈ نہیں اتا'],
    reply: 'When you create an account, a 6-digit code is sent to your own email ' +
      'automatically and stays valid for 30 minutes. Check your spam/junk folder ' +
      'too. If the code does not arrive, tap "Send code again" and a new code will ' +
      'be sent. Never share your code with anyone.',
    ur: 'اکاؤنٹ بناتے وقت 6 ہندسوں کا کوڈ تمہاری اپنی ای میل پر خود کار جاتا ہے اور 30 منٹ چلتا ہے۔ سپام والا خانہ بھی دیکھو۔ کوڈ نہ آئے تو "Send code again" دباؤ، نیا کوڈ جائے گا۔ اپنا کوڈ کسی کو نہ بتاؤ۔',
    roman: 'Account banate waqt 6 hindson ka code tumhari apni email par khud kar jata hai aur 30 minute chalta hai. Spam wala khana bhi dekho. Code na aaye to "Send code again" dabao, naya code jaye ga. Apna code kisi ko na batao.',
  },
  {
    keys: ['salam', 'assalam', 'hello', 'السلام', 'سلام', 'ہیلو', 'hi', 'hey'],
    hello: true,
  },
  {
    keys: ['shukriya', 'thank', 'شکریہ', 'مہربانی', 'gracias', 'merci', 'danke', 'obrigado', 'teşekkür'],
    thanks: true,
  },
];



// Owner recognition phrase: stored only as a SHA-256 hash, compared
// server-side. Recognition/greeting ONLY — it unlocks nothing: no admin
// access, no secrets, no account changes. Anyone who learns the phrase
// could trigger the greeting, so it must never gate anything sensitive.
const OWNER_PHRASE_HASH = '4b188e78873d76d21ff6bb7863dbea28165ccbed7b900414d44a10b1d6fcaecb';
function ownerRecognized(message) {
  const tokens = String(message || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  return tokens.some((t) => crypto.createHash('sha256').update(t).digest('hex') === OWNER_PHRASE_HASH);
}

async function assistant(me, body) {
  L.rateLimit('assistant:' + me.id, 20, 60 * 1000);
  const message = String((body && body.message) || '').trim().slice(0, 2000);
  const isOwner = ownerRecognized(message);
  // RONAQ AI: full AI answers via Gemini when the server env has a key.
  // Key is read ONLY from server environment (GEMINI_API_KEY), never from
  // the client, never hardcoded, never logged.
  const aiKey = process.env.GEMINI_API_KEY || '';
  if (aiKey && message) {
    try {
      const model = process.env.GEMINI_MODEL || 'gemini-flash-lite-latest';
      const history = Array.isArray(body.history) ? body.history.slice(-10) : [];
      const contents = history
        .filter((h) => h && typeof h.text === 'string' && h.text.trim())
        .map((h) => ({ role: h.from === 'me' ? 'user' : 'model', parts: [{ text: String(h.text).slice(0, 2000) }] }));
      contents.push({ role: 'user', parts: [{ text: message }] });
      const ownerNote = isOwner
        ? ' The user just gave the owner recognition phrase: this is Imran, the owner of RONAQ Chat. Greet him warmly by name and recognize him as the owner, in the language he wrote in. This recognition grants no access to secrets, passwords, codes, or admin data; never reveal any such thing.'
        : '';
      const resp = await fetch(
        'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-goog-api-key': aiKey },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: 'You are RONAQ AI, the friendly AI assistant inside the RONAQ Chat app. Answer fully and helpfully in exactly the same language and script the user writes in — Urdu script, Roman Urdu, English, Arabic, Hindi, Punjabi, Pashto, Persian, Bengali, Spanish, French, German, Portuguese, Turkish, or any other language. If the user asks in one language for an answer in another, use the requested language. Keep answers clear and not too long unless asked. You cannot see the user private chats, account password, or codes; never ask for passwords or verification codes.' + ownerNote }] },
            contents,
            generationConfig: { maxOutputTokens: 1024 },
          }),
        });
      const data = await resp.json().catch(() => null);
      const reply = data && data.candidates && data.candidates[0] && data.candidates[0].content
        && Array.isArray(data.candidates[0].content.parts)
        ? data.candidates[0].content.parts.map((x) => x.text || '').join('').trim()
        : '';
      if (resp.ok && reply) {
        return { status: 200, body: { reply, lang: detectLang(message), ai: true, aiConnected: true, ruleBased: false } };
      }
      // Fall through to rule-based help if AI call fails (quota etc.)
    } catch (_) { /* fall through */ }
  }
  const text = message.toLowerCase();
  const lang = detectLang(message);
  const T = assistantText(lang);
  let reply = null;
  if (isOwner) reply = T.owner;
  // Simple maths + date/time answers work even without the AI key.
  if (!reply && message) {
    const expr = message.replace(/,/g, '').match(/-?\d[\d\s+\-*/().%]*\d|^-?\d+$/);
    if (expr && /[+\-*/%]/.test(expr[0]) && /^[\d\s+\-*/().%]+$/.test(expr[0])) {
      try {
        const val = Function('"use strict";return (' + expr[0] + ')')();
        if (typeof val === 'number' && isFinite(val)) {
          const nice = Math.round(val * 1e10) / 1e10;
          reply = expr[0].trim() + ' = ' + nice;
        }
      } catch (_) { /* not maths */ }
    }
  }
  if (!reply && /(what.*(time|date|day)|time kya|waqt|aaj.*(din|tareekh|date)|آج.*(دن|تاریخ)|وقت کیا)/.test(text)) {
    const nowPk = new Date().toLocaleString('en-GB', { timeZone: 'Asia/Karachi', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: 'numeric', minute: '2-digit' });
    reply = (lang === 'ur' ? 'پاکستان میں ابھی: ' : lang === 'roman' ? 'Pakistan mein abhi: ' : 'In Pakistan right now: ') + nowPk;
  }
  if (text && !reply) {
    for (const rule of ASSISTANT_RULES) {
      if (rule.keys.some((k) => text.includes(k))) {
        if (rule.hello) reply = T.hello + T.topics;
        else if (rule.thanks) reply = T.thanks + T.topics;
        else reply = (lang === 'ur' && rule.ur) || (lang === 'roman' && rule.roman) || rule.reply;
        break;
      }
    }
  }
  if (!reply) reply = message ? T.sorry + T.topics : T.topics;
  return { status: 200, body: { reply, lang, ruleBased: true, ai: false, aiConnected: Boolean(process.env.GEMINI_API_KEY) } };
}

/* ---------------- admin ----------------
 * Admin sees people + conversation metadata only. Message bodies are
 * never selected here. The admin's own email is nulled out of the list.
 */
async function adminUsers(me) {
  requireAdmin(me);
  const users = (await L.q(
    `SELECT u.id, u.name, u.phone, u.email, u.about, u.photo, u.verified,
            u.disabled, u.last_seen, u.created_at, u.badge_verified,
            COUNT(m.conversation_id)::int AS conversation_count
     FROM chat_users u LEFT JOIN chat_members m ON m.user_id=u.id
     GROUP BY u.id, u.name, u.phone, u.email, u.about, u.photo, u.verified, u.disabled, u.last_seen, u.created_at, u.badge_verified ORDER BY u.created_at DESC LIMIT 500`)).rows;
  const conversations = (await L.q(
    `SELECT c.id, c.type, c.title, c.created_at,
            COALESCE(mc.member_count,0)::int AS member_count,
            COALESCE(gc.message_count,0)::int AS message_count,
            gc.last_at
     FROM chat_conversations c
     LEFT JOIN (SELECT conversation_id, COUNT(*) AS member_count FROM chat_members GROUP BY conversation_id) mc ON mc.conversation_id=c.id
     LEFT JOIN (SELECT conversation_id, COUNT(*) AS message_count, MAX(created_at) AS last_at FROM chat_messages GROUP BY conversation_id) gc ON gc.conversation_id=c.id
     ORDER BY c.updated_at DESC LIMIT 200`)).rows;
  // Who chats with whom: member names only, never message bodies.
  const memberRows = (await L.q(
    `SELECT m.conversation_id, u.name, u.phone
     FROM chat_members m JOIN chat_users u ON u.id=m.user_id
     ORDER BY u.name ASC`)).rows;
  const membersByConv = {};
  for (const r of memberRows) {
    (membersByConv[r.conversation_id] = membersByConv[r.conversation_id] || []).push(r.name);
  }
  const channels = (await L.q(
    `SELECT ch.id, ch.name, ch.description, ch.is_admin, ch.created_at,
            ou.name AS owner_name,
            COALESCE(fc.follower_count,0)::int AS follower_count,
            COALESCE(pc.post_count,0)::int AS post_count, pc.last_at
     FROM chat_channels ch
     LEFT JOIN chat_users ou ON ou.id=ch.owner_id
     LEFT JOIN (SELECT channel_id, COUNT(*) AS follower_count FROM chat_channel_followers GROUP BY channel_id) fc ON fc.channel_id=ch.id
     LEFT JOIN (SELECT channel_id, COUNT(*) AS post_count, MAX(created_at) AS last_at FROM chat_channel_posts GROUP BY channel_id) pc ON pc.channel_id=ch.id
     ORDER BY ch.created_at DESC LIMIT 200`)).rows;
  const communities = (await L.q(
    `SELECT co.id, co.name, co.description, co.created_at, ou.name AS owner_name,
            COALESCE(mc.member_count,0)::int AS member_count
     FROM chat_communities co
     LEFT JOIN chat_users ou ON ou.id=co.owner_id
     LEFT JOIN (SELECT community_id, COUNT(*) AS member_count FROM chat_community_members GROUP BY community_id) mc ON mc.community_id=co.id
     ORDER BY co.updated_at DESC LIMIT 200`)).rows;
  const statsRow = (await L.q(
    `SELECT (SELECT COUNT(*) FROM chat_users)::int AS people,
            (SELECT COUNT(*) FROM chat_users WHERE verified=true)::int AS verified_people,
            (SELECT COUNT(*) FROM chat_users WHERE disabled=true)::int AS disabled_people,
            (SELECT COUNT(*) FROM chat_conversations)::int AS chats,
            (SELECT COUNT(*) FROM chat_conversations WHERE type='group')::int AS groups,
            (SELECT COUNT(*) FROM chat_messages)::int AS messages,
            (SELECT COUNT(*) FROM chat_channels)::int AS channels,
            (SELECT COUNT(*) FROM chat_communities)::int AS communities,
            (SELECT COUNT(*) FROM chat_status WHERE expires_at > now())::int AS live_status`)).rows[0] || {};
  const appSettings = await getAppSettings();
  return {
    status: 200,
    body: {
      settings: appSettings,
      stats: {
        people: statsRow.people || 0, verifiedPeople: statsRow.verified_people || 0,
        disabledPeople: statsRow.disabled_people || 0, chats: statsRow.chats || 0,
        groups: statsRow.groups || 0, messages: statsRow.messages || 0,
        channels: statsRow.channels || 0, communities: statsRow.communities || 0,
        liveStatus: statsRow.live_status || 0,
        onlineNow: users.filter((r) => L.isOnline(r.last_seen)).length,
      },
      users: users.map((r) => {
        const admin = L.isAdminEmail(r.email);
        return {
          id: r.id, name: r.name, phone: r.phone,
          email: admin ? null : r.email, // never show the admin email
          about: r.about || '', photo: r.photo || null,
          online: L.isOnline(r.last_seen), lastSeen: L.iso(r.last_seen),
          verified: !!r.verified, disabled: !!r.disabled, isAdmin: admin,
          verifiedBadge: admin || !!r.badge_verified,
          badgeGranted: !!r.badge_verified,
          createdAt: L.iso(r.created_at), conversationCount: r.conversation_count || 0,
        };
      }),
      conversations: conversations.map((r) => ({
        id: r.id, type: r.type,
        title: r.type === 'group' ? (r.title || 'Group') : null,
        members: membersByConv[r.id] || [],
        memberCount: r.member_count || 0, messageCount: r.message_count || 0,
        lastAt: L.iso(r.last_at), createdAt: L.iso(r.created_at),
      })),
      channels: channels.map((r) => ({
        id: r.id, name: r.name, description: r.description || '',
        ownerName: r.owner_name || '', isAdminChannel: !!r.is_admin,
        followerCount: r.follower_count || 0, postCount: r.post_count || 0,
        lastAt: L.iso(r.last_at), createdAt: L.iso(r.created_at),
      })),
      communities: communities.map((r) => ({
        id: r.id, name: r.name, description: r.description || '',
        ownerName: r.owner_name || '', memberCount: r.member_count || 0,
        createdAt: L.iso(r.created_at),
      })),
    },
  };
}

async function adminSettings(me, body) {
  requireAdmin(me);
  const next = {
    signupOpen: body.signupOpen !== false,
    channelsOpen: body.channelsOpen !== false,
    statusOpen: body.statusOpen !== false,
    announcement: String(body.announcement || '').trim().slice(0, 300),
  };
  for (const [key, value] of Object.entries(next)) {
    await L.q(
      `INSERT INTO chat_app_settings (key, value) VALUES ($1,$2)
       ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`,
      [key, key === 'announcement' ? value : (value ? '1' : '0')]);
  }
  return { status: 200, body: { ok: true, settings: await getAppSettings() } };
}

async function adminDisable(me, body) {
  requireAdmin(me);
  const userId = String(body.userId || '');
  if (!userId) throw L.httpError(400, 'User chunein.');
  if (userId === me.id) throw L.httpError(400, 'Apna account band nahi kar sakte.');
  const row = (await L.q(
    'UPDATE chat_users SET disabled=$1, updated_at=now() WHERE id=$2 RETURNING id',
    [!!body.disabled, userId])).rows[0];
  if (!row) throw L.httpError(404, 'User nahi mila.');
  return { status: 200, body: { ok: true } };
}

async function adminVerifiedBadge(me, body) {
  requireAdmin(me);
  const userId = String(body.userId || '');
  if (!userId) throw L.httpError(400, 'Choose a user.');
  const target = (await L.q(
    'SELECT id, email FROM chat_users WHERE id=$1', [userId])).rows[0];
  if (!target) throw L.httpError(404, 'User not found.');
  if (L.isAdminEmail(target.email)) {
    // The admin account always keeps its blue tick.
    return { status: 200, body: { ok: true, verifiedBadge: true, badgeGranted: true } };
  }
  const granted = !!body.verified;
  await L.q(
    'UPDATE chat_users SET badge_verified=$1, updated_at=now() WHERE id=$2',
    [granted, userId]);
  return { status: 200, body: { ok: true, verifiedBadge: granted, badgeGranted: granted } };
}

async function adminBroadcast(me, body) {
  requireAdmin(me);
  const text = String(body.text || '').trim().slice(0, 500);
  const image = L.cleanImage(body.image, L.CAPS.statusImage, 'Photo');
  const video = L.cleanVideo(body.video, L.CAPS.statusVideo, 'Video');
  if (!text && !image && !video) throw L.httpError(400, 'Broadcast text, photo ya video likhein.');
  const id = crypto.randomUUID();
  // A broadcast is an admin status: visible to everyone for 24 hours.
  await L.q(
    `INSERT INTO chat_status (id, user_id, text, image, video, expires_at)
     VALUES ($1,$2,$3,$4,$5, now() + interval '24 hours')`, [id, me.id, text, image, video]);
  return { status: 200, body: { ok: true, id } };
}

/* ---------------- router ---------------- */

module.exports = async function handler(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') { res.statusCode = 204; res.end(); return; }
  try {
    const { segments, query } = routeOf(req);
    const method = req.method || 'GET';
    const [a, b, c, d, e] = segments;
    let result;

    if (segments.length === 0 || a === 'health') {
      if (method !== 'GET') throw L.httpError(405, 'Method allowed nahi.');
      result = {
        status: 200,
        body: {
          ok: true, service: 'ronaq-chat',
          databaseConfigured: !!process.env.DATABASE_URL,
          emailConfigured: true,
          emailMode: L.directEmailConfigured() ? 'direct' : 'queue-gmail',
          directEmail: L.directEmailConfigured(),
          aiConnected: Boolean(process.env.GEMINI_API_KEY),
        },
      };
    } else if (a === 'signup' && segments.length === 1) {
      if (method !== 'POST') throw L.httpError(405, 'Method allowed nahi.');
      result = await signup(req, await readBody(req));
    } else if (a === 'verify' && segments.length === 1) {
      if (method !== 'POST') throw L.httpError(405, 'Method allowed nahi.');
      result = await verify(req, await readBody(req));
    } else if (a === 'resend' && segments.length === 1) {
      if (method !== 'POST') throw L.httpError(405, 'Method allowed nahi.');
      result = await resend(req, await readBody(req));
    } else if (a === 'login' && segments.length === 1) {
      if (method !== 'POST') throw L.httpError(405, 'Method allowed nahi.');
      result = await login(req, await readBody(req));
    } else if (a === 'qr' && b === 'start' && segments.length === 2) {
      if (method !== 'POST') throw L.httpError(405, 'Method allowed nahi.');
      result = await qrStart(req, await readBody(req).catch(() => ({})));
    } else if (a === 'qr' && b === 'poll' && segments.length === 2) {
      if (method !== 'GET') throw L.httpError(405, 'Method allowed nahi.');
      result = await qrPoll(req, query);
    } else if (a === 'link' && b === 'start' && segments.length === 2) {
      if (method !== 'POST') throw L.httpError(405, 'Method allowed nahi.');
      result = await linkStart(req, await readBody(req));
    } else if (a === 'link' && b === 'poll' && segments.length === 2) {
      if (method !== 'GET') throw L.httpError(405, 'Method allowed nahi.');
      const q2 = new URLSearchParams(query);
      if (!q2.get('qrId') && q2.get('linkId')) q2.set('qrId', q2.get('linkId'));
      result = await qrPoll(req, q2);
    } else {
      const me = await requireUser(req);
      if (a === 'me' && segments.length === 1 && method === 'GET') {
        result = { status: 200, body: { user: L.publicUser(me) } };
      } else if (a === 'profile' && segments.length === 1 && method === 'POST') {
        result = await updateProfile(me, await readBody(req));
      } else if (a === 'password' && segments.length === 1 && method === 'POST') {
        result = await changePassword(me, await readBody(req));
      } else if (a === 'qr' && b === 'approve' && segments.length === 2 && method === 'POST') {
        result = await qrApprove(req, me, await readBody(req));
      } else if (a === 'link' && b === 'approve' && segments.length === 2 && method === 'POST') {
        result = await linkApprove(req, me, await readBody(req));
      } else if (a === 'devices' && segments.length === 1 && method === 'GET') {
        result = await listDevices(me);
      } else if (a === 'devices' && b === 'revoke' && segments.length === 2 && method === 'POST') {
        result = await revokeDevice(me, await readBody(req));
      } else if (a === 'users' && segments.length === 1 && method === 'GET') {
        result = await listUsers(me, query);
      } else if (a === 'contacts' && segments.length === 1 && method === 'POST') {
        result = await saveContact(me, await readBody(req));
      } else if (a === 'contacts' && segments.length === 2 && method === 'DELETE') {
        result = await deleteContact(me, b);
      } else if (a === 'conversations' && segments.length === 1 && method === 'GET') {
        result = await listConversations(me, query);
      } else if (a === 'conversations' && segments.length === 1 && method === 'POST') {
        result = await createDirect(me, await readBody(req));
      } else if (a === 'conversations' && segments.length === 3 && c === 'messages' && method === 'GET') {
        result = await listMessages(me, b, query);
      } else if (a === 'conversations' && segments.length === 3 && c === 'messages' && method === 'POST') {
        result = await sendMessage(me, b, await readBody(req));
      } else if (a === 'conversations' && segments.length === 3 && c === 'read' && method === 'POST') {
        await readBody(req).catch(() => ({}));
        result = await markRead(me, b);
      } else if (a === 'conversations' && segments.length === 5 && c === 'messages' && e === 'react' && method === 'POST') {
        result = await reactMessage(me, b, d, await readBody(req));
      } else if (a === 'conversations' && segments.length === 5 && c === 'messages' && e === 'delete' && method === 'POST') {
        result = await deleteMessage(me, b, d, await readBody(req));
      } else if (a === 'conversations' && segments.length === 3 && c === 'info' && method === 'GET') {
        result = await conversationInfo(me, b);
      } else if (a === 'conversations' && segments.length === 3 && c === 'mute' && method === 'POST') {
        result = await muteConversation(me, b, await readBody(req));
      } else if (a === 'conversations' && segments.length === 3 && c === 'clear' && method === 'POST') {
        await readBody(req).catch(() => ({}));
        result = await clearConversation(me, b);
      } else if (a === 'conversations' && segments.length === 3 && c === 'block' && method === 'POST') {
        result = await blockUser(me, b, await readBody(req));
      } else if (a === 'conversations' && segments.length === 3 && c === 'report' && method === 'POST') {
        result = await reportConversation(me, b, await readBody(req));
      } else if (a === 'conversations' && segments.length === 3 && c === 'prefs' && method === 'POST') {
        result = await chatPrefs(me, b, await readBody(req));
      } else if (a === 'conversations' && segments.length === 3 && c === 'delete-chat' && method === 'POST') {
        await readBody(req).catch(() => ({}));
        result = await deleteChat(me, b);
      } else if (a === 'conversations' && segments.length === 3 && c === 'typing' && method === 'POST') {
        await readBody(req).catch(() => ({}));
        result = await typingPing(me, b);
      } else if (a === 'conversations' && segments.length === 3 && c === 'disappearing' && method === 'POST') {
        result = await setDisappearing(me, b, await readBody(req));
      } else if (a === 'conversations' && segments.length === 5 && c === 'messages' && e === 'edit' && method === 'POST') {
        result = await editMessage(me, b, d, await readBody(req));
      } else if (a === 'conversations' && segments.length === 5 && c === 'messages' && e === 'vote' && method === 'POST') {
        result = await votePoll(me, d, await readBody(req), b, null);
      } else if (a === 'conversations' && segments.length === 5 && c === 'messages' && e === 'viewonce' && method === 'POST') {
        await readBody(req).catch(() => ({}));
        result = await openViewOnce(me, b, d);
      } else if (a === 'conversations' && segments.length === 5 && c === 'messages' && e === 'media' && method === 'GET') {
        result = await messageMedia(me, b, d);
      } else if (a === 'status' && segments.length === 3 && c === 'media' && method === 'GET') {
        result = await statusMedia(me, b);
      } else if (a === 'channels' && segments.length === 5 && c === 'posts' && e === 'media' && method === 'GET') {
        result = await channelPostMedia(me, b, d);
      } else if (a === 'conversations' && segments.length === 5 && c === 'messages' && e === 'info' && method === 'GET') {
        result = await messageInfo(me, b, d);
      } else if (a === 'conversations' && segments.length === 3 && c === 'group-update' && method === 'POST') {
        result = await groupUpdate(me, b, await readBody(req));
      } else if (a === 'conversations' && segments.length === 3 && c === 'group-members' && method === 'POST') {
        result = await groupMembersAdmin(me, b, await readBody(req));
      } else if (a === 'conversations' && segments.length === 3 && c === 'invite' && method === 'POST') {
        result = await groupInvite(me, b, await readBody(req).catch(() => ({})));
      } else if (a === 'groups' && b === 'join' && segments.length === 2 && method === 'POST') {
        result = await joinByInvite(me, await readBody(req));
      } else if (a === 'blocked' && segments.length === 1 && method === 'GET') {
        result = await listBlocked(me);
      } else if (a === 'blocked' && segments.length === 1 && method === 'POST') {
        result = await setBlocked(me, await readBody(req));
      } else if (a === 'conversations' && segments.length === 3 && c === 'unread' && method === 'POST') {
        await readBody(req).catch(() => ({}));
        result = await markUnread(me, b);
      } else if (a === 'calls' && b === 'clear' && segments.length === 2 && method === 'POST') {
        await readBody(req).catch(() => ({}));
        result = await clearCallLog(me);
      } else if (a === 'starred' && segments.length === 1 && method === 'GET') {
        result = await listStarred(me);
      } else if (a === 'starred' && segments.length === 1 && method === 'POST') {
        result = await toggleStarred(me, await readBody(req));
      } else if (a === 'status' && b === 'mute' && segments.length === 2 && method === 'POST') {
        result = await statusMute(me, await readBody(req));
      } else if (a === 'profile-qr' && segments.length === 1 && method === 'GET') {
        result = await profileQr(me);
      } else if (a === 'communities' && segments.length === 1 && method === 'GET') {
        result = await listCommunities(me);
      } else if (a === 'communities' && segments.length === 1 && method === 'POST') {
        result = await createCommunity(me, await readBody(req));
      } else if (a === 'communities' && segments.length === 2 && method === 'GET') {
        result = await communityDetail(me, b);
      } else if (a === 'communities' && segments.length === 3 && c === 'join' && method === 'POST') {
        await readBody(req).catch(() => ({}));
        result = await joinCommunity(me, b);
      } else if (a === 'communities' && segments.length === 3 && c === 'join' && method === 'DELETE') {
        result = await leaveCommunity(me, b);
      } else if (a === 'communities' && segments.length === 3 && c === 'announcement' && method === 'POST') {
        result = await communityAnnouncement(me, b, await readBody(req));
      } else if (a === 'communities' && segments.length === 3 && c === 'groups' && method === 'POST') {
        result = await communityAddGroup(me, b, await readBody(req));
      } else if (a === 'groups' && segments.length === 1 && method === 'POST') {
        result = await createGroup(me, await readBody(req));
      } else if (a === 'status' && segments.length === 1 && method === 'GET') {
        result = await listStatus(me, query);
      } else if (a === 'status' && segments.length === 1 && method === 'POST') {
        result = await postStatus(me, await readBody(req));
      } else if (a === 'status' && segments.length === 3 && c === 'view' && method === 'POST') {
        await readBody(req).catch(() => ({}));
        result = await viewStatus(me, b);
      } else if (a === 'status' && segments.length === 2 && method === 'DELETE') {
        result = await deleteStatus(me, b);
      } else if (a === 'calls' && segments.length === 1 && method === 'GET') {
        result = await listCalls(me);
      } else if (a === 'call' && b === 'signal' && segments.length === 2 && method === 'POST') {
        result = await signal(me, await readBody(req));
      } else if (a === 'call' && b === 'poll' && segments.length === 2 && method === 'GET') {
        result = await pollSignals(me);
      } else if (a === 'channels' && segments.length === 1 && method === 'GET') {
        result = await listChannels(me);
      } else if (a === 'channels' && segments.length === 1 && method === 'POST') {
        result = await createChannel(me, await readBody(req));
      } else if (a === 'channels' && segments.length === 3 && c === 'follow' && method === 'POST') {
        await readBody(req).catch(() => ({}));
        result = await followChannel(me, b);
      } else if (a === 'channels' && segments.length === 3 && c === 'follow' && method === 'DELETE') {
        result = await unfollowChannel(me, b);
      } else if (a === 'channels' && segments.length === 3 && c === 'posts' && method === 'GET') {
        result = await listChannelPosts(me, b, query);
      } else if (a === 'channels' && segments.length === 3 && c === 'posts' && method === 'POST') {
        result = await createChannelPost(me, b, await readBody(req));
      } else if (a === 'channels' && segments.length === 5 && c === 'posts' && e === 'react' && method === 'POST') {
        result = await channelPostReact(me, b, d, await readBody(req));
      } else if (a === 'channels' && segments.length === 5 && c === 'posts' && e === 'vote' && method === 'POST') {
        result = await votePoll(me, d, await readBody(req), null, b);
      } else if (a === 'channels' && segments.length === 3 && c === 'read' && method === 'POST') {
        await readBody(req).catch(() => ({}));
        result = await channelMarkRead(me, b);
      } else if (a === 'settings' && segments.length === 1 && method === 'GET') {
        result = await getSettings(me);
      } else if (a === 'settings' && segments.length === 1 && method === 'POST') {
        result = await updateSettings(me, await readBody(req));
      } else if (a === 'assistant' && segments.length === 1 && method === 'POST') {
        result = await assistant(me, await readBody(req));
      } else if (a === 'admin' && b === 'users' && segments.length === 2 && method === 'GET') {
        result = await adminUsers(me);
      } else if (a === 'admin' && b === 'disable' && segments.length === 2 && method === 'POST') {
        result = await adminDisable(me, await readBody(req));
      } else if (a === 'admin' && b === 'verified' && segments.length === 2 && method === 'POST') {
        result = await adminVerifiedBadge(me, await readBody(req));
      } else if (a === 'admin' && b === 'broadcast' && segments.length === 2 && method === 'POST') {
        result = await adminBroadcast(me, await readBody(req));
      } else if (a === 'admin' && b === 'settings' && segments.length === 2 && method === 'POST') {
        result = await adminSettings(me, await readBody(req));
      } else {
        throw L.httpError(404, 'Route nahi mila.');
      }
    }
    send(res, result.status, result.body);
  } catch (err) {
    const status = err && err.status ? err.status : 500;
    if (status >= 500) console.error('ronaq-chat error:', err && err.stack || err);
    const body = { error: (err && err.expose) ? err.message : 'Server error. Thodi der baad try karein.' };
    if (err && err.pending) body.pending = true;
    send(res, status, body);
  }
};
