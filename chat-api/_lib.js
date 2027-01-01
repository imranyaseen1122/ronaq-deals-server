'use strict';
/*
 * RONAQ Chat — shared library (not a route; underscore prefix).
 * Fresh code. Secrets come only from environment variables:
 *   DATABASE_URL, CHAT_SECRET, CHAT_ADMIN_EMAIL,
 *   BREVO_API_KEY + CHAT_FROM_EMAIL, or SMTP_* (optional nodemailer).
 * No email address, password or admin identity is hardcoded here.
 */
const crypto = require('crypto');

/* ---------------- config helpers ---------------- */

function adminEmail() {
  // Fallback to the host project's existing ADMIN_EMAIL (same owner) so the
  // chat can run inside an existing deployment without new env setup.
  return String(process.env.CHAT_ADMIN_EMAIL || process.env.ADMIN_EMAIL || '').trim().toLowerCase();
}
function isAdminEmail(email) {
  const a = adminEmail();
  return !!a && String(email || '').trim().toLowerCase() === a;
}
function chatSecret() {
  const s = String(process.env.CHAT_SECRET || process.env.SESSION_SECRET || '');
  if (s.length < 16) {
    const e = new Error('Server auth is not configured (set CHAT_SECRET, at least 16 characters).');
    e.status = 500; e.expose = true;
    throw e;
  }
  return s;
}
function httpError(status, message, extra) {
  const e = new Error(message);
  e.status = status; e.expose = true;
  if (extra) Object.assign(e, extra);
  return e;
}

/* ---------------- database ---------------- */

let pool = null;
let schemaPromise = null;

function fixedDatabaseUrl(raw) {
  // Supabase transaction pooler: session port 5432 -> transaction port 6543.
  try {
    const u = new URL(raw);
    if (u.hostname.endsWith('.pooler.supabase.com') && (u.port === '5432' || u.port === '')) {
      u.port = '6543';
    }
    return u.toString();
  } catch (_) {
    return raw;
  }
}

function getPool() {
  if (pool) return pool;
  const raw = String(process.env.DATABASE_URL || '');
  if (!raw) throw httpError(500, 'Server database is not configured (set DATABASE_URL).');
  const { Pool } = require('pg'); // lazy: lets CORS/health load without deps
  let host = '';
  try { host = new URL(raw).hostname; } catch (_) { /* keep empty */ }
  const local = host === 'localhost' || host === '127.0.0.1' || host === '';
  pool = new Pool({
    connectionString: fixedDatabaseUrl(raw),
    max: 1, // serverless: one connection per instance
    ssl: local ? false : { rejectUnauthorized: false },
  });
  pool.on('error', (err) => console.error('pg pool error:', err && err.message));
  return pool;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS chat_users (
     id TEXT PRIMARY KEY,
     name TEXT NOT NULL,
     phone TEXT NOT NULL UNIQUE,
     email TEXT NOT NULL UNIQUE,
     password_hash TEXT NOT NULL,
     about TEXT NOT NULL DEFAULT '',
     photo TEXT,
     verified BOOLEAN NOT NULL DEFAULT false,
     disabled BOOLEAN NOT NULL DEFAULT false,
     last_seen TIMESTAMPTZ,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  // Permanent admin number lock: once the admin account verifies, its
  // mobile number is locked to the admin email forever. The number can
  // never be changed or registered by anyone else (phone is also UNIQUE
  // on chat_users). No email is stored here.
  `CREATE TABLE IF NOT EXISTS chat_admin_lock (
     id INTEGER PRIMARY KEY CHECK (id = 1),
     phone TEXT NOT NULL UNIQUE,
     user_id TEXT,
     locked_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS chat_codes (
     id TEXT PRIMARY KEY,
     email TEXT NOT NULL,
     code_hash TEXT NOT NULL,
     attempts INTEGER NOT NULL DEFAULT 0,
     expires_at TIMESTAMPTZ NOT NULL,
     used_at TIMESTAMPTZ,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS chat_codes_email_idx ON chat_codes (email, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS chat_contacts (
     owner_id TEXT NOT NULL REFERENCES chat_users(id) ON DELETE CASCADE,
     contact_id TEXT NOT NULL REFERENCES chat_users(id) ON DELETE CASCADE,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (owner_id, contact_id)
   )`,
  `CREATE TABLE IF NOT EXISTS chat_conversations (
     id TEXT PRIMARY KEY,
     type TEXT NOT NULL CHECK (type IN ('direct','group')),
     title TEXT,
     photo TEXT,
     direct_key TEXT UNIQUE,
     created_by TEXT REFERENCES chat_users(id) ON DELETE SET NULL,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS chat_members (
     conversation_id TEXT NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
     user_id TEXT NOT NULL REFERENCES chat_users(id) ON DELETE CASCADE,
     last_read_at TIMESTAMPTZ,
     joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (conversation_id, user_id)
   )`,
  `CREATE INDEX IF NOT EXISTS chat_members_user_idx ON chat_members (user_id)`,
  `CREATE TABLE IF NOT EXISTS chat_messages (
     id TEXT PRIMARY KEY,
     conversation_id TEXT NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
     sender_id TEXT NOT NULL REFERENCES chat_users(id) ON DELETE CASCADE,
     body TEXT NOT NULL DEFAULT '',
     image TEXT,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS chat_messages_conv_idx ON chat_messages (conversation_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS chat_status (
     id TEXT PRIMARY KEY,
     user_id TEXT NOT NULL REFERENCES chat_users(id) ON DELETE CASCADE,
     text TEXT NOT NULL DEFAULT '',
     image TEXT,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     expires_at TIMESTAMPTZ NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS chat_status_exp_idx ON chat_status (expires_at DESC)`,
  `CREATE TABLE IF NOT EXISTS chat_status_views (
     status_id TEXT NOT NULL REFERENCES chat_status(id) ON DELETE CASCADE,
     viewer_id TEXT NOT NULL REFERENCES chat_users(id) ON DELETE CASCADE,
     viewed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (status_id, viewer_id)
   )`,
  `CREATE TABLE IF NOT EXISTS chat_calls (
     id TEXT PRIMARY KEY,
     caller_id TEXT NOT NULL REFERENCES chat_users(id) ON DELETE CASCADE,
     callee_id TEXT NOT NULL REFERENCES chat_users(id) ON DELETE CASCADE,
     status TEXT NOT NULL DEFAULT 'ringing',
     started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     ended_at TIMESTAMPTZ
   )`,
  `CREATE INDEX IF NOT EXISTS chat_calls_users_idx ON chat_calls (caller_id, callee_id, started_at DESC)`,
  `CREATE TABLE IF NOT EXISTS chat_signals (
     id TEXT PRIMARY KEY,
     from_user_id TEXT NOT NULL REFERENCES chat_users(id) ON DELETE CASCADE,
     to_user_id TEXT NOT NULL REFERENCES chat_users(id) ON DELETE CASCADE,
     type TEXT NOT NULL,
     data JSONB,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     expires_at TIMESTAMPTZ NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS chat_signals_to_idx ON chat_signals (to_user_id, created_at)`,
  `CREATE TABLE IF NOT EXISTS chat_devices (
     id TEXT PRIMARY KEY,
     user_id TEXT NOT NULL REFERENCES chat_users(id) ON DELETE CASCADE,
     name TEXT NOT NULL DEFAULT 'Linked device',
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     last_seen TIMESTAMPTZ,
     revoked BOOLEAN NOT NULL DEFAULT false
   )`,
  `CREATE INDEX IF NOT EXISTS chat_devices_user_idx ON chat_devices (user_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS chat_qr_sessions (
     id TEXT PRIMARY KEY,
     poll_secret_hash TEXT NOT NULL,
     approve_code_hash TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'pending'
       CHECK (status IN ('pending','approved','consumed','expired','revoked')),
     user_id TEXT REFERENCES chat_users(id) ON DELETE CASCADE,
     device_name TEXT,
     device_id TEXT REFERENCES chat_devices(id) ON DELETE SET NULL,
     phone TEXT,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     expires_at TIMESTAMPTZ NOT NULL,
     approved_at TIMESTAMPTZ,
     consumed_at TIMESTAMPTZ
   )`,
  `CREATE INDEX IF NOT EXISTS chat_qr_sessions_exp_idx ON chat_qr_sessions (expires_at)`,
  `ALTER TABLE chat_qr_sessions ADD COLUMN IF NOT EXISTS phone TEXT`,
  `ALTER TABLE chat_qr_sessions ADD COLUMN IF NOT EXISTS manual_code_hash TEXT`,
  // Settings / privacy columns (added to existing installs too).
  `ALTER TABLE chat_users ADD COLUMN IF NOT EXISTS privacy_last_seen TEXT DEFAULT 'everyone'`,
  `ALTER TABLE chat_users ADD COLUMN IF NOT EXISTS privacy_photo TEXT DEFAULT 'everyone'`,
  `ALTER TABLE chat_users ADD COLUMN IF NOT EXISTS privacy_status TEXT DEFAULT 'contacts'`,
  `ALTER TABLE chat_users ADD COLUMN IF NOT EXISTS notifications BOOLEAN DEFAULT true`,
  // Blue verified tick granted by the admin. The admin account itself
  // always shows the tick (by email match, never exposed).
  `ALTER TABLE chat_users ADD COLUMN IF NOT EXISTS badge_verified BOOLEAN NOT NULL DEFAULT false`,
  // Animated (moving) profile picture: short muted video data URL;
  // photo column keeps the poster/fallback image.
  `ALTER TABLE chat_users ADD COLUMN IF NOT EXISTS photo_video TEXT`,
  // Channels: one-way broadcast. Only the owner posts; followers read.
  // is_admin channels (created by the admin account) reach everyone.
  `CREATE TABLE IF NOT EXISTS chat_channels (
     id TEXT PRIMARY KEY,
     owner_id TEXT NOT NULL REFERENCES chat_users(id) ON DELETE CASCADE,
     name TEXT NOT NULL,
     description TEXT NOT NULL DEFAULT '',
     photo TEXT,
     is_admin BOOLEAN NOT NULL DEFAULT false,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS chat_channels_owner_idx ON chat_channels (owner_id, created_at DESC)`,
  `CREATE TABLE IF NOT EXISTS chat_channel_followers (
     channel_id TEXT NOT NULL REFERENCES chat_channels(id) ON DELETE CASCADE,
     user_id TEXT NOT NULL REFERENCES chat_users(id) ON DELETE CASCADE,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (channel_id, user_id)
   )`,
  `CREATE INDEX IF NOT EXISTS chat_channel_followers_user_idx ON chat_channel_followers (user_id)`,
  `CREATE TABLE IF NOT EXISTS chat_channel_posts (
     id TEXT PRIMARY KEY,
     channel_id TEXT NOT NULL REFERENCES chat_channels(id) ON DELETE CASCADE,
     body TEXT NOT NULL DEFAULT '',
     image TEXT,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE INDEX IF NOT EXISTS chat_channel_posts_channel_idx ON chat_channel_posts (channel_id, created_at DESC)`,
  // Voice messages, reply/quote, delete, forward.
  `ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS audio TEXT`,
  `ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS audio_duration INTEGER`,
  `ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS reply_to TEXT`,
  `ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS forwarded BOOLEAN NOT NULL DEFAULT false`,
  `ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS deleted_everyone BOOLEAN NOT NULL DEFAULT false`,
  `ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS client_id TEXT`,
  `CREATE UNIQUE INDEX IF NOT EXISTS chat_messages_client_idx ON chat_messages (sender_id, client_id)`,
  `CREATE TABLE IF NOT EXISTS chat_message_reactions (
     message_id TEXT NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
     user_id TEXT NOT NULL REFERENCES chat_users(id) ON DELETE CASCADE,
     emoji TEXT NOT NULL,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (message_id, user_id)
   )`,
  `CREATE TABLE IF NOT EXISTS chat_message_hidden (
     message_id TEXT NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
     user_id TEXT NOT NULL REFERENCES chat_users(id) ON DELETE CASCADE,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (message_id, user_id)
   )`,
  // Chat menu: mute + clear chat per member.
  `ALTER TABLE chat_members ADD COLUMN IF NOT EXISTS muted BOOLEAN NOT NULL DEFAULT false`,
  `ALTER TABLE chat_members ADD COLUMN IF NOT EXISTS cleared_at TIMESTAMPTZ`,
  // Block + report.
  `CREATE TABLE IF NOT EXISTS chat_blocks (
     blocker_id TEXT NOT NULL REFERENCES chat_users(id) ON DELETE CASCADE,
     blocked_id TEXT NOT NULL REFERENCES chat_users(id) ON DELETE CASCADE,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (blocker_id, blocked_id)
   )`,
  `CREATE TABLE IF NOT EXISTS chat_reports (
     id TEXT PRIMARY KEY,
     reporter_id TEXT NOT NULL REFERENCES chat_users(id) ON DELETE CASCADE,
     reported_id TEXT REFERENCES chat_users(id) ON DELETE SET NULL,
     conversation_id TEXT,
     reason TEXT NOT NULL DEFAULT '',
     created_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  // Communities: umbrella with announcement + linked groups.
  `CREATE TABLE IF NOT EXISTS chat_communities (
     id TEXT PRIMARY KEY,
     owner_id TEXT NOT NULL REFERENCES chat_users(id) ON DELETE CASCADE,
     name TEXT NOT NULL,
     description TEXT NOT NULL DEFAULT '',
     photo TEXT,
     announcement TEXT NOT NULL DEFAULT '',
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS chat_community_members (
     community_id TEXT NOT NULL REFERENCES chat_communities(id) ON DELETE CASCADE,
     user_id TEXT NOT NULL REFERENCES chat_users(id) ON DELETE CASCADE,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (community_id, user_id)
   )`,
  `CREATE TABLE IF NOT EXISTS chat_community_groups (
     community_id TEXT NOT NULL REFERENCES chat_communities(id) ON DELETE CASCADE,
     conversation_id TEXT NOT NULL REFERENCES chat_conversations(id) ON DELETE CASCADE,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (community_id, conversation_id)
   )`,
  // Call kind: voice or video.
  `ALTER TABLE chat_calls ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'voice'`,
  `CREATE TABLE IF NOT EXISTS chat_email_queue (
     id TEXT PRIMARY KEY,
     to_email TEXT NOT NULL,
     subject TEXT NOT NULL,
     body TEXT NOT NULL,
     status TEXT NOT NULL DEFAULT 'pending',
     error TEXT,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     sent_at TIMESTAMPTZ
   )`,
  // Missing-features pack 2027-01-01: archive/pin/lock, typing,
  // disappearing, view-once, polls, documents, channel reactions,
  // status mute/viewed, starred sync, group roles/invite, read receipts.
  `ALTER TABLE chat_members ADD COLUMN IF NOT EXISTS archived BOOLEAN NOT NULL DEFAULT false`,
  `ALTER TABLE chat_members ADD COLUMN IF NOT EXISTS pinned BOOLEAN NOT NULL DEFAULT false`,
  `ALTER TABLE chat_members ADD COLUMN IF NOT EXISTS locked BOOLEAN NOT NULL DEFAULT false`,
  `ALTER TABLE chat_members ADD COLUMN IF NOT EXISTS typing_at TIMESTAMPTZ`,
  `ALTER TABLE chat_members ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ`,
  `ALTER TABLE chat_members ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'member'`,
  `ALTER TABLE chat_conversations ADD COLUMN IF NOT EXISTS disappearing_seconds INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE chat_conversations ADD COLUMN IF NOT EXISTS invite_code TEXT`,
  `CREATE UNIQUE INDEX IF NOT EXISTS chat_conv_invite_idx ON chat_conversations (invite_code)`,
  `ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS meta JSONB NOT NULL DEFAULT '{}'::jsonb`,
  `ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS video TEXT`,
  `ALTER TABLE chat_status ADD COLUMN IF NOT EXISTS video TEXT`,
  `ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS edited_at TIMESTAMPTZ`,
  `ALTER TABLE chat_messages ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ`,
  `ALTER TABLE chat_channel_posts ADD COLUMN IF NOT EXISTS meta JSONB NOT NULL DEFAULT '{}'::jsonb`,
  `ALTER TABLE chat_channel_followers ADD COLUMN IF NOT EXISTS last_read_at TIMESTAMPTZ`,
  `ALTER TABLE chat_users ADD COLUMN IF NOT EXISTS read_receipts BOOLEAN NOT NULL DEFAULT true`,
  `ALTER TABLE chat_users ADD COLUMN IF NOT EXISTS calls_cleared_at TIMESTAMPTZ`,
  `CREATE TABLE IF NOT EXISTS chat_poll_votes (
     target_id TEXT NOT NULL,
     user_id TEXT NOT NULL REFERENCES chat_users(id) ON DELETE CASCADE,
     option_index INTEGER NOT NULL,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (target_id, user_id)
   )`,
  `CREATE TABLE IF NOT EXISTS chat_message_views (
     message_id TEXT NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
     user_id TEXT NOT NULL REFERENCES chat_users(id) ON DELETE CASCADE,
     viewed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (message_id, user_id)
   )`,
  `CREATE TABLE IF NOT EXISTS chat_channel_post_reactions (
     post_id TEXT NOT NULL REFERENCES chat_channel_posts(id) ON DELETE CASCADE,
     user_id TEXT NOT NULL REFERENCES chat_users(id) ON DELETE CASCADE,
     emoji TEXT NOT NULL,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (post_id, user_id)
   )`,
  `CREATE TABLE IF NOT EXISTS chat_status_mutes (
     owner_id TEXT NOT NULL REFERENCES chat_users(id) ON DELETE CASCADE,
     muted_id TEXT NOT NULL REFERENCES chat_users(id) ON DELETE CASCADE,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (owner_id, muted_id)
   )`,
  // App-wide settings controlled only from the admin page.
  `CREATE TABLE IF NOT EXISTS chat_app_settings (
     key TEXT PRIMARY KEY,
     value TEXT NOT NULL,
     updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
   )`,
  `CREATE TABLE IF NOT EXISTS chat_starred (
     user_id TEXT NOT NULL REFERENCES chat_users(id) ON DELETE CASCADE,
     message_id TEXT NOT NULL REFERENCES chat_messages(id) ON DELETE CASCADE,
     conversation_id TEXT NOT NULL,
     created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
     PRIMARY KEY (user_id, message_id)
   )`,
];

async function ensureSchema() {
  if (!schemaPromise) {
    schemaPromise = (async () => {
      const p = getPool();
      for (const sql of SCHEMA) await p.query(sql);
    })().catch((err) => { schemaPromise = null; throw err; });
  }
  return schemaPromise;
}

async function q(text, params) {
  await ensureSchema();
  return getPool().query(text, params || []);
}

/* ---------------- passwords & tokens ---------------- */

function bcrypt() { return require('bcryptjs'); } // lazy require
async function hashPassword(pw) { return bcrypt().hash(pw, 10); }
async function checkPassword(pw, hash) {
  try { return await bcrypt().compare(pw, hash || ''); } catch (_) { return false; }
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fromB64url(s) {
  return Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

/**
 * JWT-like HMAC token: base64url(payload).base64url(HMAC-SHA256). 30-day expiry.
 * Normal login tokens carry no device id (dev absent = allowed as before).
 * QR-login tokens carry `dev` (linked device id) so revoking that device
 * rejects the token on the next authenticated request.
 */
function signToken(userId, deviceId) {
  const now = Math.floor(Date.now() / 1000);
  const claims = { sub: userId, iat: now, exp: now + 30 * 24 * 3600 };
  if (deviceId) claims.dev = String(deviceId);
  const payload = b64url(JSON.stringify(claims));
  const sig = crypto.createHmac('sha256', chatSecret()).update(payload).digest();
  return payload + '.' + b64url(sig);
}
function verifyToken(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const expected = crypto.createHmac('sha256', chatSecret()).update(parts[0]).digest();
  let given;
  try { given = fromB64url(parts[1]); } catch (_) { return null; }
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  let payload;
  try { payload = JSON.parse(fromB64url(parts[0]).toString('utf8')); } catch (_) { return null; }
  if (!payload.sub || !payload.exp || payload.exp < Math.floor(Date.now() / 1000)) return null;
  return payload;
}

/* ---------------- verification codes ---------------- */

function newCode() {
  // 6-digit, cryptographically random, zero-padded.
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}
function codeHash(email, code) {
  return crypto.createHash('sha256')
    .update(String(email).toLowerCase() + ':' + String(code) + ':' + chatSecret())
    .digest('hex');
}
/** SHA-256 hash of a high-entropy secret (QR poll secret / approve code).
 *  Only the hash is stored; the raw secret is never logged or persisted. */
function secretHash(secret) {
  return crypto.createHash('sha256')
    .update(String(secret) + ':' + chatSecret())
    .digest('hex');
}
function secretMatches(secret, storedHash) {
  const expected = Buffer.from(String(storedHash || ''));
  const given = Buffer.from(secretHash(secret));
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}

/* ---------------- email ----------------
 * Direct server-side sending in the same request (target: code in the
 * inbox within seconds), falling back to the queue + automatic hook.
 * Order: Mailjet HTTP API -> Resend HTTP API -> Brevo HTTP API -> SMTP (Gmail app password
 * via GMAIL_SMTP_USER/GMAIL_SMTP_PASS, or generic SMTP_*) -> queue.
 * Secrets come only from hosting env vars, never hardcoded.
 * Returns { sent:true } or { queued:true }.
 */
function directEmailConfigured() {
  return !!(
    (process.env.MAILJET_API_KEY && process.env.MAILJET_SECRET_KEY && process.env.CHAT_FROM_EMAIL) ||
    (process.env.RESEND_API_KEY && process.env.CHAT_FROM_EMAIL) ||
    (process.env.BREVO_API_KEY && process.env.CHAT_FROM_EMAIL) ||
    (process.env.GMAIL_SMTP_USER && process.env.GMAIL_SMTP_PASS) ||
    (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS));
}
async function sendEmail(to, subject, text) {
  const from = String(process.env.CHAT_FROM_EMAIL || '').trim();
  const brevoKey = String(process.env.BREVO_API_KEY || '').trim();
  const resendKey = String(process.env.RESEND_API_KEY || '').trim();

  const mailjetKey = String(process.env.MAILJET_API_KEY || '').trim();
  const mailjetSecret = String(process.env.MAILJET_SECRET_KEY || '').trim();
  if (mailjetKey && mailjetSecret && from && typeof fetch === 'function') {
    try {
      const r = await fetch('https://api.mailjet.com/v3.1/send', {
        method: 'POST',
        signal: AbortSignal.timeout(4000),
        headers: {
          Authorization: 'Basic ' + Buffer.from(mailjetKey + ':' + mailjetSecret).toString('base64'),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ Messages: [{
          From: { Email: from, Name: 'RONAQ Chat' },
          To: [{ Email: to }],
          Subject: subject,
          TextPart: text,
        }] }),
      });
      if (r.ok) return { sent: true };
      const detail = await r.text().catch(() => '');
      throw new Error('Mailjet HTTP ' + r.status + ' ' + detail.slice(0, 200));
    } catch (err) {
      await queueEmail(to, subject, text, err.message);
      return { queued: true, providerError: true };
    }
  }

  if (resendKey && from && typeof fetch === 'function') {
    try {
      const r = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        signal: AbortSignal.timeout(4000),
        headers: { Authorization: 'Bearer ' + resendKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: 'RONAQ Chat <' + from + '>', to: [to], subject, text }),
      });
      if (r.ok) return { sent: true };
      const detail = await r.text().catch(() => '');
      throw new Error('Resend HTTP ' + r.status + ' ' + detail.slice(0, 200));
    } catch (err) {
      await queueEmail(to, subject, text, err.message);
      return { queued: true, providerError: true };
    }
  }

  if (brevoKey && from && typeof fetch === 'function') {
    try {
      const r = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        signal: AbortSignal.timeout(4000),
        headers: { 'api-key': brevoKey, 'Content-Type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          sender: { email: from, name: 'RONAQ Chat' },
          to: [{ email: to }],
          subject,
          textContent: text,
        }),
      });
      if (r.ok) return { sent: true };
      const detail = await r.text().catch(() => '');
      throw new Error('Brevo HTTP ' + r.status + ' ' + detail.slice(0, 200));
    } catch (err) {
      await queueEmail(to, subject, text, err.message);
      return { queued: true, providerError: true };
    }
  }

  const smtpHost = process.env.SMTP_HOST || (process.env.GMAIL_SMTP_USER ? 'smtp.gmail.com' : '');
  const smtpUser = process.env.SMTP_USER || process.env.GMAIL_SMTP_USER || '';
  const smtpPass = process.env.SMTP_PASS || process.env.GMAIL_SMTP_PASS || '';
  if (smtpHost && smtpUser && smtpPass) {
    let nodemailer = null;
    try { nodemailer = require('nodemailer'); } catch (_) { nodemailer = null; }
    if (nodemailer) {
      try {
        const port = Number(process.env.SMTP_PORT || (smtpHost === 'smtp.gmail.com' ? 465 : 587));
        const transport = nodemailer.createTransport({
          host: smtpHost,
          port,
          secure: String(process.env.SMTP_SECURE || '').toLowerCase() === 'true' || port === 465,
          auth: { user: smtpUser, pass: smtpPass },
          connectionTimeout: 4000, greetingTimeout: 4000, socketTimeout: 6000,
        });
        await transport.sendMail({
          from: from || smtpUser,
          to, subject, text,
        });
        return { sent: true };
      } catch (err) {
        await queueEmail(to, subject, text, err.message);
        return { queued: true, providerError: true };
      }
    }
    // SMTP configured but nodemailer not installed: fall through to queue (honest).
  }

  await queueEmail(to, subject, text, null);
  return { queued: true };
}

async function queueEmail(to, subject, text, error) {
  await q(
    `INSERT INTO chat_email_queue (id, to_email, subject, body, status, error)
     VALUES ($1,$2,$3,$4,'pending',$5)`,
    [crypto.randomUUID(), to, subject, text, error ? String(error).slice(0, 500) : null]
  );
}

async function sendCodeEmail(email, code) {
  const subject = 'RONAQ Chat verification code';
  const text =
    'Assalam-o-Alaikum,\n\n' +
    'Your RONAQ Chat verification code is: ' + code + '\n\n' +
    'This code expires in 30 minutes. Do not share it with anyone.\n' +
    'If you did not sign up for RONAQ Chat, ignore this email.\n';
  return sendEmail(email, subject, text);
}

/* ---------------- validation helpers ---------------- */

function cleanEmail(v) {
  const email = String(v || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || email.length > 254) {
    throw httpError(400, 'Valid email likhein.');
  }
  return email;
}
function cleanPhone(v) {
  const raw = String(v || '').trim().replace(/[\s\-()]/g, '');
  if (!/^\+?\d{7,15}$/.test(raw)) throw httpError(400, 'Valid mobile number likhein (e.g. 03xxxxxxxxx).');
  return raw;
}
function cleanName(v) {
  const name = String(v || '').trim().replace(/\s+/g, ' ');
  if (name.length < 2 || name.length > 80) throw httpError(400, 'Name 2-80 characters ka ho.');
  return name;
}
function cleanPassword(v) {
  const pw = String(v || '');
  if (pw.length < 6 || pw.length > 128) throw httpError(400, 'Password kam se kam 6 characters ka ho.');
  return pw;
}
/** Data-URL image with a hard size cap. Returns null for empty input. */
function cleanImage(v, maxChars, field) {
  if (v === undefined || v === null || v === '') return null;
  const s = String(v);
  if (!/^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(s)) {
    throw httpError(400, (field || 'Image') + ' sirf image file ho sakti hai.');
  }
  if (s.length > maxChars) {
    throw httpError(413, (field || 'Image') + ' bohat bari hai. Chhoti photo bhejein.');
  }
  return s;
}
/** Data-URL audio (voice message) with a hard size cap. */
function cleanAudio(v, maxChars) {
  if (v === undefined || v === null || v === '') return null;
  const s = String(v);
  if (!/^data:audio\/(webm|ogg|mp4|mpeg|wav|x-wav|aac|3gpp)(;codecs=[A-Za-z0-9._-]+)?;base64,[A-Za-z0-9+/=]+$/.test(s)) {
    throw httpError(400, 'Voice message sirf audio ho sakta hai.');
  }
  if (s.length > maxChars) {
    throw httpError(413, 'Voice message bohat bara hai. Chhota voice bhejein.');
  }
  return s;
}
function cleanProfileVideo(v, maxChars) {
  if (v === undefined || v === null || v === '') return null;
  const s = String(v);
  if (!/^data:video\/(mp4|webm|quicktime|3gpp);base64,[A-Za-z0-9+/=]+$/.test(s)) {
    throw httpError(400, 'Moving profile picture must be an MP4 or WebM video.');
  }
  if (s.length > maxChars) {
    throw httpError(413, 'Moving profile picture is too large. Use a short video under 2 MB.');
  }
  return s;
}
function cleanVideo(v, maxChars, field) {
  if (v === undefined || v === null || v === '') return null;
  const s = String(v);
  if (!/^data:video\/(mp4|webm|quicktime|3gpp);base64,[A-Za-z0-9+/=]+$/.test(s)) {
    throw httpError(400, (field || 'Video') + ' must be a video file (MP4 or WebM).');
  }
  if (s.length > maxChars) {
    throw httpError(413, (field || 'Video') + ' is too large. Send a short video under 3 MB.');
  }
  return s;
}
const CAPS = {
  profilePhoto: 700000,   // ~500 KB binary
  messageImage: 1400000,  // ~1 MB binary
  statusImage: 1400000,
  groupPhoto: 700000,
  channelPhoto: 700000,
  channelPostImage: 1400000,
  voiceMessage: 1900000, // ~1.4 MB binary, about 2 min opus
  profileVideo: 2800000, // ~2 MB binary short moving DP
  messageVideo: 4200000, // ~3 MB binary short video
  statusVideo: 4200000,
};

/* ---------------- rate limiting (in-memory, per instance) ----------------
 * Serverless instances are ephemeral, so this is a best-effort brake on
 * abuse, not a hard guarantee. Code attempts/cooldowns are also enforced
 * in the database (see chat.js).
 */
const buckets = new Map();
function rateLimit(key, max, windowMs) {
  const now = Date.now();
  let b = buckets.get(key);
  if (!b || b.resetAt <= now) {
    b = { count: 0, resetAt: now + windowMs };
    buckets.set(key, b);
    if (buckets.size > 5000) { // prune expired entries occasionally
      for (const [k, v] of buckets) if (v.resetAt <= now) buckets.delete(k);
    }
  }
  b.count += 1;
  if (b.count > max) throw httpError(429, 'Bohat zyada koshishein. Thodi der baad dobara try karein.');
}
function clientIp(req) {
  const fwd = req.headers && (req.headers['x-forwarded-for'] || req.headers['x-real-ip']);
  if (fwd) return String(fwd).split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

/* ---------------- shaping ---------------- */

function hasVerifiedBadge(row) {
  // Blue tick: admin account always; others only when admin granted it.
  // Accepts a user row (email + badge_verified). Email is never returned.
  if (!row) return false;
  return isAdminEmail(row.email) || !!row.badge_verified;
}
function publicUser(row) {
  // Own-account shape (includes own email, per contract). isAdmin is a
  // boolean only; the admin email itself is never added anywhere.
  return {
    id: row.id,
    name: row.name,
    phone: row.phone,
    email: row.email,
    about: row.about || '',
    photo: row.photo || null,
    photoVideo: row.photo_video || null,
    isAdmin: isAdminEmail(row.email),
    verifiedBadge: hasVerifiedBadge(row),
  };
}
function isOnline(lastSeen) {
  if (!lastSeen) return false;
  return Date.now() - new Date(lastSeen).getTime() < 90 * 1000;
}
function iso(v) { return v ? new Date(v).toISOString() : null; }

module.exports = {
  adminEmail, isAdminEmail, chatSecret, httpError,
  getPool, ensureSchema, q, fixedDatabaseUrl,
  hashPassword, checkPassword, signToken, verifyToken,
  newCode, codeHash, secretHash, secretMatches, sendEmail, sendCodeEmail, queueEmail,
  directEmailConfigured,
  cleanEmail, cleanPhone, cleanName, cleanPassword, cleanImage, cleanAudio, cleanProfileVideo, cleanVideo, CAPS,
  rateLimit, clientIp, publicUser, hasVerifiedBadge, isOnline, iso,
};
