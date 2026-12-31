// Ronaq Deals - Express app: storefront API, checkout, order tracking,
// contact messages and the server-side admin panel (password + TOTP 2FA).
//
// All admin authentication happens here on the server. No password, secret or
// credential is ever sent to the browser. The storefront never shows the
// store contact email address.

require('dotenv').config();
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const session = require('express-session');
const pgSession = require('connect-pg-simple')(session);
const bcrypt = require('bcryptjs');
const speakeasy = require('speakeasy');
const QRCode = require('qrcode');
const { Pool } = require('pg');

// Seeding from the admin panel (POST /api/admin/seed) reuses the same
// idempotent upsert as `npm run seed`. Requiring the module does not run
// the seed - db/seed.js only seeds when run directly.
const { seedDatabase } = require('./db/seed');

const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------

// Supabase session pooler (port 5432) allows only 15 clients total; every
// warm serverless instance of both stores holds one, so the pool fills and
// queries fail with EMAXCONNSESSION (2026-12-15 and again 2026-12-17,
// order-email feed + catalogue 500s). The same pooler host on port 6543 is
// transaction mode, built for serverless: connections are shared per
// transaction instead of per instance. Same host/user/password, only the
// port changes. Direct (non-pooler) URLs are left untouched.
function dbConnectionString() {
  const raw = process.env.DATABASE_URL || '';
  try {
    const u = new URL(raw);
    if (/\.pooler\.supabase\.com$/i.test(u.hostname) && (!u.port || u.port === '5432')) {
      u.port = '6543';
      return u.toString();
    }
  } catch (e) { /* fall through with the original string */ }
  return raw;
}

const pool = new Pool({
  connectionString: dbConnectionString(),
  ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false,
  // Serverless: many warm instances share Supabase's session pool (15 clients),
  // so keep each instance tiny and release idle connections fast (2026-12-15:
  // Digital hit EMAXCONNSESSION with the default pool size of 10).
  // 2026-12-17: order-email feed + catalogue hit EMAXCONNSESSION 500s.
  // One connection per warm instance halves session-pool use; nested
  // queries while a client is held now reuse that client (see getSettings).
  max: 1,
  idleTimeoutMillis: 5000,
  connectionTimeoutMillis: 15000,
});

pool.on('error', (err) => console.error('Database pool error:', err.message));

function dbAvailable() {
  return Boolean(process.env.DATABASE_URL);
}

async function query(text, params) {
  if (!dbAvailable()) {
    const err = new Error('Database is not configured (DATABASE_URL is missing).');
    err.code = 'DB_NOT_CONFIGURED';
    throw err;
  }
  // Supabase session pool (15 clients) is shared by every warm serverless
  // instance of both stores + the test site. When it is momentarily full,
  // Postgres rejects with EMAXCONNSESSION; idle instances release within
  // seconds, so retry briefly instead of returning a 500 to the visitor /
  // the order-email cron (2026-12-17).
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      return await pool.query(text, params);
    } catch (err) {
      lastErr = err;
      const msg = String((err && err.message) || '');
      const poolFull = err.code === 'EMAXCONNSESSION' || /EMAXCONNSESSION|max clients|too many clients/i.test(msg);
      if (!poolFull || attempt === 3) throw err;
      await new Promise((r) => setTimeout(r, 700 * (attempt + 1)));
    }
  }
  throw lastErr;
}

// Admin stats: how many people came (page visits) and how many tapped
// WhatsApp. Both are counted on the server so the admin page can show
// them — Analytics alone cannot feed the admin page. One row per visit
// (once per browser session, counted by the storefront) and one row per
// WhatsApp tap. No names, phone numbers or addresses are ever stored.
const STATS_DDL =
  `CREATE TABLE IF NOT EXISTS page_visits (
     id SERIAL PRIMARY KEY,
     store TEXT NOT NULL,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   );
   CREATE TABLE IF NOT EXISTS whatsapp_clicks (
     id SERIAL PRIMARY KEY,
     store TEXT NOT NULL,
     source TEXT NOT NULL DEFAULT 'store',
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`;

let statsTablesPromise = null;
function ensureStatsTables() {
  if (!statsTablesPromise) {
    statsTablesPromise = dbAvailable()
      ? query(STATS_DDL, []).catch((err) => {
          statsTablesPromise = null;
          throw err;
        })
      : Promise.resolve();
  }
  return statsTablesPromise;
}


// One-time 5% price reduction (owner request, 2026-12-13) was applied on
// 2026-12-13 via a temporary migration (price_adjustments key
// 'price_cut_5pct_2026_12_13'); verified live (e.g. Earbuds Rs 877). The
// migration code was removed from the request path the same day because
// re-running its check on fresh serverless instances made GET /api/products
// fail with 500. Prices must NOT be cut again.

// ---------------------------------------------------------------------------
// Middleware
// ---------------------------------------------------------------------------

app.use(express.json({ limit: '4mb' }));
app.use(express.urlencoded({ extended: false, limit: '2mb' }));

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'same-origin');
  next();
});

// Public catalogue responses are the same for every visitor, so the edge may
// cache them briefly (60s, stale served while revalidating). New products
// then appear publicly within a minute of saving. Admin, checkout and
// per-order endpoints must never use this.
function setPublicCache(res) {
  res.set('Cache-Control', 'public, max-age=0, s-maxage=60, stale-while-revalidate=300');
}

const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
if (!process.env.SESSION_SECRET) {
  console.warn('WARNING: SESSION_SECRET is not set. Admin sessions will not survive a restart.');
}

// Sessions live in Postgres (connect-pg-simple) so an admin login survives
// across serverless invocations on Vercel, where each request may run in a
// fresh instance and in-memory sessions would be lost. The `session` table
// is created by migrations/003-session-table.sql - run it in Supabase once,
// next to the base schema and migration 002. When no DATABASE_URL is set
// (local boot without a database) the built-in memory store is used instead,
// exactly as before, and the app still boots with an honest 503.
const sessionStore = dbAvailable()
  ? new pgSession({ pool, tableName: 'session', createTableIfMissing: false })
  : undefined;
if (sessionStore) {
  sessionStore.on('error', (err) => console.error('Session store error:', err.message));
}

app.use(
  session({
    name: 'ronaq_admin',
    secret: SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    store: sessionStore,
    cookie: {
      httpOnly: true,
      sameSite: 'lax',
      secure: process.env.NODE_ENV === 'production',
      maxAge: 12 * 60 * 60 * 1000,
    },
  })
);

// Simple in-memory login rate limit: 8 attempts per IP per 15 minutes.
const loginAttempts = new Map();
function loginRateLimit(req, res, next) {
  const key = req.ip || 'unknown';
  const now = Date.now();
  const entry = loginAttempts.get(key) || { count: 0, resetAt: now + 15 * 60 * 1000 };
  if (now > entry.resetAt) {
    entry.count = 0;
    entry.resetAt = now + 15 * 60 * 1000;
  }
  entry.count += 1;
  loginAttempts.set(key, entry);
  if (entry.count > 8) {
    return res.status(429).json({ error: 'Too many login attempts. Please wait 15 minutes and try again.' });
  }
  next();
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const CATEGORIES = [
  'Electronics',
  'Fashion',
  'Home & Kitchen',
  'Beauty & Personal Care',
  'Mobile Accessories',
  'Sports & Fitness',
  'Toys & Gifts',
  'Other Products',
];

const ORDER_STATUSES = ['Pending', 'Confirmed', 'Shipped', 'Delivered', 'Cancelled'];
const PAYMENT_METHODS = ['COD', 'JazzCash', 'Easypaisa'];
const DEFAULT_SETTINGS = {
  free_delivery_min: '5000',
  delivery_fees: JSON.stringify({ default: 200 }),
  jazzcash_instructions: 'You will get the JazzCash number on WhatsApp. Please contact us on WhatsApp after placing your order.',
  easypaisa_instructions: 'You will get the Easypaisa number on WhatsApp. Please contact us on WhatsApp after placing your order.',
  store_whatsapp: '+923372856143',
  store_city: 'Mailsi, District Vehari, Punjab',
  store_name: 'Ronaq Deals',
  tagline: 'PAKISTAN • MAILSI, PUNJAB',
  logo_image: '', banner_image: '', store_phone: '', contact_email: '',
  footer_text: '', seo_title: '', seo_description: '',
  social_facebook: '', social_instagram: '', social_tiktok: '', social_youtube: '',
  announcement_on: 'no', announcement_text: '', maintenance_on: 'no',
  opening_on: 'yes', opening_text: '🎉 Grand Opening — 30 December, 3:00 AM',
  opening_open_text: '🎉 We are OPEN — Welcome!', opening_at: '2026-12-30T03:00:00+05:00',
  maintenance_text: 'We are updating the store. Please come back soon.',
  pay_cod: 'yes', pay_jazzcash: 'yes', pay_easypaisa: 'yes', order_note: '',
  colors: '{"primary":"#064e3b","primary2":"#065f46","primary3":"#047857","accent":"#f97316","accent_dark":"#ea580c","button":"#f97316","background":"#faf6ef","card":"#ffffff","text":"#17201b","muted":"#5b6b62","line":"#e7e0d4"}',
  categories: '["Electronics","Fashion","Home & Kitchen","Beauty & Personal Care","Mobile Accessories","Sports & Fitness","Toys & Gifts","Other Products"]',
  custom_settings: '[]', offers: '[]', logo_video: '', banner_video: '', item_videos: '{}', category_videos: '{}', review_videos: '{}', google_client_id: '',
  delivery_charge: '200',
};

const STORE_SETTING_KEYS = [
  'store_name', 'tagline', 'logo_image', 'banner_image', 'store_phone', 'store_whatsapp',
  'contact_email', 'store_city', 'footer_text', 'seo_title', 'seo_description',
  'social_facebook', 'social_instagram', 'social_tiktok', 'social_youtube',
  'announcement_on', 'announcement_text', 'maintenance_on', 'maintenance_text',
  'opening_on', 'opening_text', 'opening_open_text', 'opening_at',
  'pay_cod', 'pay_jazzcash', 'pay_easypaisa', 'jazzcash_instructions', 'easypaisa_instructions',
  'order_note', 'colors', 'categories', 'custom_settings', 'offers', 'logo_video', 'banner_video', 'item_videos', 'category_videos', 'review_videos',
];
const SETTINGS_PREFIX = 'deals_';
function logicalSettings(rows) {
  const out = { ...DEFAULT_SETTINGS };
  for (const row of rows) {
    if (row.key.startsWith(SETTINGS_PREFIX)) out[row.key.slice(SETTINGS_PREFIX.length)] = row.value;
    else if (!row.key.startsWith('deals_') && !row.key.startsWith('digital_') && !(row.key in out && out[row.key] !== DEFAULT_SETTINGS[row.key])) {
      if (row.key in DEFAULT_SETTINGS || STORE_SETTING_KEYS.includes(row.key)) out[row.key] = row.value;
    }
  }
  // Prefixed (per-store) values win over legacy shared keys.
  for (const row of rows) {
    if (row.key.startsWith(SETTINGS_PREFIX)) out[row.key.slice(SETTINGS_PREFIX.length)] = row.value;
  }
  return out;
}
function validateSetting(key, value) {
  if (['logo_image', 'banner_image'].includes(key) && value.length > 450000) return 'Picture is too large. Choose a smaller photo.';
  if (key === 'custom_settings' && value.length > 900000) return 'Custom settings are too large.';
  if (key === 'offers' && value.length > 3500000) return 'Offers are too large. Use smaller pictures.';
  if (!['logo_image', 'banner_image', 'custom_settings', 'offers', 'logo_video', 'banner_video', 'item_videos', 'category_videos', 'review_videos'].includes(key) && value.length > 5000) return 'Setting value is too long.';
  if (key === 'colors') {
    try {
      const c = JSON.parse(value);
      for (const v of Object.values(c)) if (!/^#[0-9a-fA-F]{6}$/.test(v)) return 'Colours must be valid colour codes.';
    } catch (e) { return 'Colours must be valid JSON.'; }
  }
  if (['categories', 'custom_settings', 'offers'].includes(key)) {
    try { if (!Array.isArray(JSON.parse(value))) return key + ' must be a list.'; }
    catch (e) { return key + ' must be valid JSON.'; }
  }
  if (key === 'offers') {
    let arr; try { arr = JSON.parse(value); } catch (e) { return 'Offers must be valid JSON.'; }
    if (!Array.isArray(arr) || arr.length > 50) return 'Offers must be a list of at most 50 offers.';
    for (const o of arr) {
      if (!o || !String(o.title || '').trim()) return 'Every offer needs a title.';
      if (!['percent','fixed','free_delivery','custom'].includes(o.discount_type)) return 'Offer discount type is not valid.';
      const v = Number(o.value) || 0;
      if (o.discount_type === 'percent' && (v < 1 || v > 100)) return 'Percent offer must be 1 to 100.';
      if (o.discount_type === 'fixed' && v < 1) return 'Fixed offer amount must be 1 or more.';
      if (o.code && !/^[A-Za-z0-9_-]{3,30}$/.test(String(o.code).trim())) return 'Offer code must be 3-30 letters/numbers.';
      if (o.start_date && o.end_date && o.end_date < o.start_date) return 'Offer end date must be after start date.';
    }
  }
  if (['logo_video','banner_video'].includes(key) && value.length > 1800000) return 'Video is too large. Paste a YouTube/TikTok link instead.';
  if (['item_videos','category_videos','review_videos'].includes(key)) {
    if (value.length > 3500000) return 'Videos are too large. Use video links for big videos.';
    try { const o = JSON.parse(value); if (!o || typeof o !== 'object' || Array.isArray(o)) return key + ' must be a map.'; }
    catch (e) { return key + ' must be valid JSON.'; }
  }
  if (/_on$/.test(key) || key.startsWith('pay_')) {
    if (!['yes', 'no'].includes(value)) return 'On/off settings must be yes or no.';
  }
  if (key === 'google_client_id' && value && !/^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/.test(value.trim())) return 'Google Client ID must end with .apps.googleusercontent.com';
  if (key === 'contact_email' && value && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return 'Contact email is not valid.';
  return null;
}
async function saveSettings(updates, editable) {
  for (const key of editable) {
    if (typeof updates[key] !== 'string') continue;
    const value = updates[key];
    const problem = validateSetting(key, value);
    if (problem) return problem;
    if (key === 'free_delivery_min' || key === 'delivery_charge') {
      const n = parseInt(value, 10);
      if (Number.isNaN(n) || n < 0) return 'Amount must be 0 or more.';
    }
    if (key === 'delivery_fees') {
      try {
        const parsed = JSON.parse(value);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('bad');
      } catch (e) { return 'Delivery charges must be valid JSON, for example {"default": 200, "Lahore": 250}.'; }
    }
    await query(
      'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
      [SETTINGS_PREFIX + key, value]
    );
  }
  clearSettingsCache();
  return null;
}

let settingsCache = null;
let settingsCacheAt = 0;

async function getSettings(client) {
  const now = Date.now();
  if (settingsCache && now - settingsCacheAt < 60 * 1000) return settingsCache;
  let merged = { ...DEFAULT_SETTINGS };
  try {
    // When a transaction client is already held, reuse it: pool max is 1,
    // so a separate pool query here would wait for itself (deadlock).
    const res = client
      ? await client.query('SELECT key, value FROM settings', [])
      : await query('SELECT key, value FROM settings', []);
    merged = logicalSettings(res.rows);
  } catch (err) {
    if (err.code !== 'DB_NOT_CONFIGURED') throw err;
  }
  settingsCache = merged;
  settingsCacheAt = now;
  return merged;
}

function clearSettingsCache() {
  settingsCache = null;
}

// --- Offers (DB-backed via namespaced settings key, e.g. deals_offers) ---
function parseOffers(settings){
  try{const a=JSON.parse((settings&&settings.offers)||'[]');return Array.isArray(a)?a:[];}catch(e){return[];}
}
function offerDate(v,end){
  if(!v)return null;
  const s=String(v);
  const d=s.includes('T')?new Date(s):new Date(s+(end?'T23:59:59+05:00':'T00:00:00+05:00'));
  return isNaN(d)?null:d;
}
function offerWindow(o,now){
  if(!o||o.active===false||o.active==='no')return 'inactive';
  const start=offerDate(o.start_date,false);
  if(start&&start>now)return 'not_started';
  const end=offerDate(o.end_date,true);
  if(end&&end<now)return 'expired';
  return 'live';
}
function publicOffer(o,now){
  return {id:o.id||'',title:o.title||'',description:o.description||'',discount_type:o.discount_type||'custom',
    value:Number(o.value)||0,code:o.code||'',image:o.image||'',video:o.video||'',start_date:o.start_date||'',end_date:o.end_date||'',
    category:o.category||'all',link:o.link||'',status:offerWindow(o,now||new Date())};
}

function parseVideoMap(settings,key){
  try{const o=JSON.parse((settings&&settings[key])||'{}');return o&&typeof o==='object'&&!Array.isArray(o)?o:{};}catch(e){return{};}
}
async function saveVideoMapEntry(key,id,video){
  const settings=await getSettings(); const map=parseVideoMap(settings,key);
  const v=String(video||'').trim().slice(0,1800000);
  if(v)map[String(id)]=v; else delete map[String(id)];
  const problem=await saveSettings({[key]:JSON.stringify(map)},[key]);
  if(problem)throw new Error(problem);
}
// Contact-admin messages (leave-a-message form + assistant). One shared
// table; the store column keeps each store's messages in its own admin.
// Created/extended lazily on first contact use — never in catalogue routes.
const CONTACT_DDL =
  `CREATE TABLE IF NOT EXISTS contact_messages (
     id SERIAL PRIMARY KEY,
     name TEXT NOT NULL,
     phone TEXT NOT NULL DEFAULT '',
     message TEXT NOT NULL,
     is_read BOOLEAN NOT NULL DEFAULT FALSE,
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   );
   ALTER TABLE contact_messages ADD COLUMN IF NOT EXISTS store TEXT NOT NULL DEFAULT 'deals';
   ALTER TABLE contact_messages ADD COLUMN IF NOT EXISTS replied BOOLEAN NOT NULL DEFAULT FALSE`;
let contactTablePromise = null;
function ensureContactTable() {
  if (!contactTablePromise) {
    contactTablePromise = dbAvailable()
      ? query(CONTACT_DDL, []).catch((err) => { contactTablePromise = null; throw err; })
      : Promise.resolve();
  }
  return contactTablePromise;
}
function findOfferByCode(settings,code){
  const wanted=String(code||'').trim().toUpperCase(); if(!wanted)return null;
  return parseOffers(settings).find(o=>String(o.code||'').trim().toUpperCase()===wanted)||null;
}
async function currentCategories() {
  try {
    const settings = await getSettings();
    const parsed = JSON.parse(settings.categories || '[]');
    if (Array.isArray(parsed) && parsed.length) return parsed;
  } catch (e) {}
  return CATEGORIES;
}

function parseDeliveryFees(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') return parsed;
  } catch (err) {
    // fall through to default
  }
  return { default: 200 };
}

function deliveryFeeFor(itemsTotal, city, settings) {
  const threshold = parseInt(settings.free_delivery_min, 10) || 5000;
  if (itemsTotal >= threshold) return 0;
  const fees = parseDeliveryFees(settings.delivery_fees);
  const wanted = (city || '').trim().toLowerCase();
  for (const key of Object.keys(fees)) {
    if (key.toLowerCase() === wanted) {
      const fee = parseInt(fees[key], 10);
      if (!Number.isNaN(fee) && fee >= 0) return fee;
    }
  }
  const fallback = parseInt(fees.default, 10);
  return Number.isNaN(fallback) || fallback < 0 ? 200 : fallback;
}

function normalizePhone(raw) {
  const digits = String(raw || '').replace(/[^0-9]/g, '');
  if (/^03\d{9}$/.test(digits)) return digits;
  if (/^92\d{10}$/.test(digits)) return '0' + digits.slice(2);
  return null;
}

function generateOrderNumber() {
  const rand = crypto.randomInt(100000, 999999);
  return 'SDP-' + Date.now().toString().slice(-6) + rand.toString().slice(0, 2);
}

function publicProduct(row, videos) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    price: row.price,
    old_price: row.old_price == null ? null : row.old_price,
    tag: row.tag || '',
    category: row.category,
    image: row.image,
    video: (videos && videos[String(row.id)]) || '',
    stock: row.stock,
    // The public store only shows a WhatsApp order button for this product
    // when whatsapp_enabled is true (set in the admin panel, default Yes).
    whatsapp_enabled: row.whatsapp_enabled !== false,
  };
}

function requireAdmin(req, res, next) {
  if (!req.session || !req.session.adminId) {
    return res.status(401).json({ error: 'Admin login required.' });
  }
  next();
}

function handleError(res, err) {
  if (err.code === 'DB_NOT_CONFIGURED') {
    return res.status(503).json({ error: 'Database is not set up yet. Please finish the Supabase + Render setup in the README.' });
  }
  console.error(err);
  return res.status(500).json({ error: 'Something went wrong. Please try again.' });
}


// ---------------------------------------------------------------------------
// Ronaq POS (2026-12-20): public product page + separate POS admin.
// Products live in the shared Supabase DB so what admin adds appears on the
// public POS link for everyone. POS admin has its own login (email+password
// set by owner on first setup); session token is random, only its hash stored.
// ---------------------------------------------------------------------------
let posTablesReady = null;
function ensurePosTables() {
  if (!posTablesReady) {
    posTablesReady = (async () => {
      await query(`CREATE TABLE IF NOT EXISTS pos_admin (id INT PRIMARY KEY DEFAULT 1, email TEXT NOT NULL, password_hash TEXT NOT NULL, created_at TIMESTAMPTZ DEFAULT now())`);
      await query(`CREATE TABLE IF NOT EXISTS pos_sessions (token_hash TEXT PRIMARY KEY, created_at TIMESTAMPTZ DEFAULT now())`);
      await query(`CREATE TABLE IF NOT EXISTS pos_products (id SERIAL PRIMARY KEY, name TEXT NOT NULL, price NUMERIC NOT NULL DEFAULT 0, cost NUMERIC NOT NULL DEFAULT 0, stock INT NOT NULL DEFAULT 0, category TEXT DEFAULT '', image TEXT DEFAULT '', description TEXT DEFAULT '', created_at TIMESTAMPTZ DEFAULT now())`);
      await query(`CREATE TABLE IF NOT EXISTS pos_sales (id SERIAL PRIMARY KEY, items JSONB NOT NULL, total NUMERIC NOT NULL DEFAULT 0, created_at TIMESTAMPTZ DEFAULT now())`);
    })().catch((e) => { posTablesReady = null; throw e; });
  }
  return posTablesReady;
}
function posCors(req, res, next) {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
}
async function requirePosAdmin(req, res, next) {
  try {
    await ensurePosTables();
    const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!token) return res.status(401).json({ error: 'Login required.' });
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    const r = await query('SELECT token_hash FROM pos_sessions WHERE token_hash=$1', [hash]);
    if (!r.rows.length) return res.status(401).json({ error: 'Login required.' });
    next();
  } catch (e) { handleError(res, e); }
}
async function posNewToken() {
  const token = crypto.randomBytes(32).toString('hex');
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  await query('INSERT INTO pos_sessions(token_hash) VALUES($1)', [hash]);
  return token;
}
function posProductRow(r) {
  return { id: r.id, name: r.name, price: Number(r.price), cost: Number(r.cost), stock: r.stock, category: r.category || '', image: r.image || '', description: r.description || '' };
}
app.use('/api/pos', posCors);
app.get('/api/pos/status', async (req, res) => {
  try {
    await ensurePosTables();
    const a = await query('SELECT id FROM pos_admin WHERE id=1');
    const c = await query('SELECT COUNT(*)::int AS n FROM pos_products');
    res.json({ ok: true, has_admin: a.rows.length > 0, products: c.rows[0].n });
  } catch (e) { handleError(res, e); }
});
app.get('/api/pos/products', async (req, res) => {
  try {
    await ensurePosTables();
    const r = await query('SELECT * FROM pos_products ORDER BY id DESC');
    res.set('Cache-Control', 'no-store');
    res.json({ products: r.rows.map(posProductRow) });
  } catch (e) { handleError(res, e); }
});
app.post('/api/pos/setup', async (req, res) => {
  try {
    await ensurePosTables();
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    if (!email.includes('@') || password.length < 6) return res.status(400).json({ error: 'Email and password (6+ characters) required.' });
    const a = await query('SELECT id FROM pos_admin WHERE id=1');
    if (a.rows.length) return res.status(400).json({ error: 'Admin already created. Please login.' });
    const hash = await bcrypt.hash(password, 10);
    await query('INSERT INTO pos_admin(id,email,password_hash) VALUES(1,$1,$2)', [email, hash]);
    res.json({ ok: true, token: await posNewToken() });
  } catch (e) { handleError(res, e); }
});
app.post('/api/pos/login', async (req, res) => {
  try {
    await ensurePosTables();
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    const a = await query('SELECT * FROM pos_admin WHERE id=1');
    if (!a.rows.length) return res.status(400).json({ error: 'Admin not created yet.' });
    if (a.rows[0].email !== email || !(await bcrypt.compare(password, a.rows[0].password_hash))) {
      return res.status(401).json({ error: 'Wrong email or password.' });
    }
    res.json({ ok: true, token: await posNewToken() });
  } catch (e) { handleError(res, e); }
});
app.post('/api/pos/products', requirePosAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const name = String(b.name || '').trim();
    if (!name) return res.status(400).json({ error: 'Product name required.' });
    const r = await query(
      'INSERT INTO pos_products(name,price,cost,stock,category,image,description) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING *',
      [name, Number(b.price) || 0, Number(b.cost) || 0, Math.max(0, parseInt(b.stock, 10) || 0),
       String(b.category || ''), String(b.image || '').slice(0, 1500000), String(b.description || '')]);
    res.json({ ok: true, product: posProductRow(r.rows[0]) });
  } catch (e) { handleError(res, e); }
});
app.put('/api/pos/products/:id', requirePosAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const r = await query(
      'UPDATE pos_products SET name=$1,price=$2,cost=$3,stock=$4,category=$5,image=$6,description=$7 WHERE id=$8 RETURNING *',
      [String(b.name || '').trim(), Number(b.price) || 0, Number(b.cost) || 0, Math.max(0, parseInt(b.stock, 10) || 0),
       String(b.category || ''), String(b.image || '').slice(0, 1500000), String(b.description || ''), parseInt(req.params.id, 10)]);
    if (!r.rows.length) return res.status(404).json({ error: 'Product not found.' });
    res.json({ ok: true, product: posProductRow(r.rows[0]) });
  } catch (e) { handleError(res, e); }
});
app.delete('/api/pos/products/:id', requirePosAdmin, async (req, res) => {
  try {
    await query('DELETE FROM pos_products WHERE id=$1', [parseInt(req.params.id, 10)]);
    res.json({ ok: true });
  } catch (e) { handleError(res, e); }
});
app.post('/api/pos/sale', requirePosAdmin, async (req, res) => {
  try {
    const items = Array.isArray(req.body.items) ? req.body.items : [];
    if (!items.length) return res.status(400).json({ error: 'No items.' });
    let total = 0; const lines = [];
    for (const it of items) {
      const qty = Math.max(1, parseInt(it.qty, 10) || 1);
      const r = await query('SELECT * FROM pos_products WHERE id=$1', [parseInt(it.id, 10)]);
      if (!r.rows.length) continue;
      const p = r.rows[0];
      if (p.stock < qty) return res.status(400).json({ error: 'Not enough stock: ' + p.name });
      total += Number(p.price) * qty;
      lines.push({ id: p.id, name: p.name, price: Number(p.price), qty });
    }
    for (const l of lines) await query('UPDATE pos_products SET stock=stock-$1 WHERE id=$2', [l.qty, l.id]);
    const s = await query('INSERT INTO pos_sales(items,total) VALUES($1,$2) RETURNING id,total,created_at', [JSON.stringify(lines), total]);
    res.json({ ok: true, sale: s.rows[0], lines });
  } catch (e) { handleError(res, e); }
});
app.get('/api/pos/sales', requirePosAdmin, async (req, res) => {
  try {
    await ensurePosTables();
    const r = await query('SELECT * FROM pos_sales ORDER BY id DESC LIMIT 100');
    res.json({ sales: r.rows });
  } catch (e) { handleError(res, e); }
});

// ---------------------------------------------------------------------------
// Public pages
// ---------------------------------------------------------------------------

// RONAQ Chat (separate app, own tables; store routes untouched)
const ronaqChatHandler = require('./chat-api/chat');
app.all('/api/chat', ronaqChatHandler);
app.all('/api/chat/*', ronaqChatHandler);

app.use(express.static(path.join(__dirname, 'public')));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

app.get('/cart', (req, res) => {
  res.sendFile(path.join(__dirname, 'cart.html'));
});

app.get('/track', (req, res) => {
  res.redirect('/#track');
});

app.get('/admin', (req, res) => {
  res.sendFile(path.join(__dirname, 'admin.html'));
});

// ---------------------------------------------------------------------------
// Public API: products, reviews, settings
// ---------------------------------------------------------------------------

app.get('/api/products', async (req, res) => {
  setPublicCache(res);
  try {
    const category = String(req.query.category || '').trim();
    const search = String(req.query.q || '').trim();
    const clauses = ['active = TRUE'];
    const params = [];
    if (category) {
      params.push(category);
      clauses.push('category = $' + params.length);
    }
    if (search) {
      params.push('%' + search.toLowerCase() + '%');
      clauses.push('(LOWER(name) LIKE $' + params.length + ' OR LOWER(description) LIKE $' + params.length + ')');
    }
    const result = await query(
      'SELECT id, name, description, price, old_price, tag, category, image, stock, whatsapp_enabled FROM products WHERE ' +
        clauses.join(' AND ') + ' ORDER BY id ASC',
      params
    );
    const vids = parseVideoMap(await getSettings(), 'item_videos');
    res.json({ products: result.rows.map((r) => publicProduct(r, vids)), categories: await currentCategories() });
  } catch (err) {
    handleError(res, err);
  }
});

app.get('/api/products/:id', async (req, res) => {
  setPublicCache(res);
  try {
    const id = parseInt(req.params.id, 10);
    if (Number.isNaN(id)) return res.status(400).json({ error: 'Invalid product.' });
    const result = await query(
      'SELECT id, name, description, price, old_price, tag, category, image, stock, whatsapp_enabled FROM products WHERE id = $1 AND active = TRUE',
      [id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Product not found.' });
    res.json({ product: publicProduct(result.rows[0], parseVideoMap(await getSettings(), 'item_videos')) });
  } catch (err) {
    handleError(res, err);
  }
});

app.get('/api/products/:id/reviews', async (req, res) => {
  setPublicCache(res);
  try {
    const id = parseInt(req.params.id, 10);
    if (Number.isNaN(id)) return res.status(400).json({ error: 'Invalid product.' });
    const result = await query(
      'SELECT id, name, rating, comment, created_at FROM reviews WHERE product_id = $1 AND approved = TRUE ORDER BY created_at DESC LIMIT 50',
      [id]
    );
    const rvids = parseVideoMap(await getSettings(), 'review_videos');
    res.json({ reviews: result.rows.map((r) => ({ ...r, video: rvids[String(r.id)] || '' })) });
  } catch (err) {
    handleError(res, err);
  }
});

app.post('/api/products/:id/reviews', async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const name = String(req.body.name || '').trim().slice(0, 60);
    const comment = String(req.body.comment || '').trim().slice(0, 500);
    const rating = parseInt(req.body.rating, 10);
    if (Number.isNaN(id)) return res.status(400).json({ error: 'Invalid product.' });
    if (!name || !comment || !(rating >= 1 && rating <= 5)) {
      return res.status(400).json({ error: 'Please give your name, a rating from 1 to 5, and a short review.' });
    }
    const product = await query('SELECT id FROM products WHERE id = $1 AND active = TRUE', [id]);
    if (product.rows.length === 0) return res.status(404).json({ error: 'Product not found.' });
    await query(
      'INSERT INTO reviews (product_id, name, rating, comment, approved) VALUES ($1, $2, $3, $4, FALSE)',
      [id, name, rating, comment]
    );
    res.json({ ok: true, message: 'Thank you! Your review will appear after the store checks it.' });
  } catch (err) {
    handleError(res, err);
  }
});

// Only safe, public settings are exposed here. The contact email is never sent.
app.get('/api/public-settings', async (req, res) => {
  try {
    const settings = await getSettings();
    const out = {};
    for (const key of STORE_SETTING_KEYS) {
      if (key === 'contact_email' || key === 'custom_settings' || key === 'offers') continue;
      out[key] = settings[key];
    }
    out.free_delivery_min = parseInt(settings.free_delivery_min, 10) || 5000;
    out.delivery_charge = parseInt(settings.delivery_charge, 10) || 200;
    out.delivery_fees = parseDeliveryFees(settings.delivery_fees);
    res.set('Cache-Control', 'public, max-age=30');
    res.json(out);
  } catch (err) {
    handleError(res, err);
  }
});

app.get('/api/offers', async (req, res) => {
  try {
    const settings = await getSettings();
    const now = new Date();
    const offers = parseOffers(settings).filter(o => ['live','not_started'].includes(offerWindow(o, now))).map(o => publicOffer(o, now));
    res.set('Cache-Control', 'public, max-age=30');
    res.json({ offers });
  } catch (err) { handleError(res, err); }
});


// ---------------------------------------------------------------------------
// Checkout + orders
// ---------------------------------------------------------------------------

async function validateCoupon(client, code, itemsTotal, categoryTotals) {
  if (!code) return { discount: 0, code: '' };
  const res = await client.query(
    'SELECT code, discount_type, discount_value, min_order, active, expires_at FROM coupons WHERE UPPER(code) = UPPER($1)',
    [code]
  );
  if (res.rows.length === 0) {
    const settings = await getSettings();
    const offer = findOfferByCode(settings, code);
    if (!offer) return { error: 'Coupon code not found.' };
    const win = offerWindow(offer, new Date());
    if (win === 'inactive') return { error: 'This offer is no longer active.' };
    if (win === 'not_started') return { error: 'This offer has not started yet.' };
    if (win === 'expired') return { error: 'This offer has expired.' };
    let eligible = itemsTotal;
    if (offer.category && offer.category !== 'all') {
      eligible = (categoryTotals && categoryTotals[offer.category]) || 0;
      if (!eligible) return { error: 'This offer is only for ' + offer.category + ' products.' };
    }
    let discount = 0;
    if (offer.discount_type === 'percent') discount = Math.floor((eligible * (Number(offer.value) || 0)) / 100);
    else if (offer.discount_type === 'fixed') discount = Number(offer.value) || 0;
    discount = Math.min(discount, eligible);
    return { discount, code: offer.code, freeDelivery: offer.discount_type === 'free_delivery',
      offer_title: offer.title || '', offer_note: offer.discount_type === 'custom' ? (offer.description || offer.title || '') : '' };
  }
  const coupon = res.rows[0];
  if (!coupon.active) return { error: 'This coupon is no longer active.' };
  if (coupon.expires_at && new Date(coupon.expires_at) < new Date()) {
    return { error: 'This coupon has expired.' };
  }
  if (itemsTotal < coupon.min_order) {
    return { error: 'This coupon needs a minimum order of Rs ' + coupon.min_order + '.' };
  }
  let discount = 0;
  if (coupon.discount_type === 'percent') {
    discount = Math.floor((itemsTotal * coupon.discount_value) / 100);
  } else {
    discount = coupon.discount_value;
  }
  discount = Math.min(discount, itemsTotal);
  return { discount, code: coupon.code };
}

app.post('/api/checkout-quote', async (req, res) => {
  try {
    const items = Array.isArray(req.body.items) ? req.body.items : [];
    const city = String(req.body.city || '');
    const couponCode = String(req.body.coupon || '').trim();
    if (items.length === 0) return res.status(400).json({ error: 'Your cart is empty.' });
    const ids = [];
    const quantities = new Map();
    for (const item of items) {
      const id = parseInt(item.id, 10);
      const qty = parseInt(item.quantity, 10);
      if (Number.isNaN(id) || !(qty > 0 && qty <= 20)) {
        return res.status(400).json({ error: 'Invalid cart item.' });
      }
      ids.push(id);
      quantities.set(id, qty);
    }
    const result = await query(
      'SELECT id, price, stock, active, category FROM products WHERE id = ANY($1::int[])',
      [ids]
    );
    const found = new Map(result.rows.map((r) => [r.id, r]));
    let itemsTotal = 0;
    const categoryTotals = {};
    for (const id of ids) {
      const row = found.get(id);
      if (!row || !row.active) return res.status(400).json({ error: 'A product in your cart is no longer available.' });
      const qty = quantities.get(id);
      if (row.stock < qty) {
        return res.status(400).json({ error: 'Not enough stock for one of the products in your cart.' });
      }
      itemsTotal += row.price * qty;
      categoryTotals[row.category] = (categoryTotals[row.category] || 0) + row.price * qty;
    }
    const settings = await getSettings();
    const client = await pool.connect();
    let coupon;
    try {
      coupon = await validateCoupon(client, couponCode, itemsTotal, categoryTotals);
    } finally {
      client.release();
    }
    if (coupon.error) return res.status(400).json({ error: coupon.error });
    const fee = coupon.freeDelivery ? 0 : deliveryFeeFor(itemsTotal - coupon.discount, city, settings);
    res.json({
      items_total: itemsTotal,
      discount: coupon.discount,
      delivery_fee: fee,
      total: itemsTotal - coupon.discount + fee,
      offer_title: coupon.offer_title || '',
      offer_note: coupon.offer_note || '',
    });
  } catch (err) {
    handleError(res, err);
  }
});

// Admin stats counters (public, fire-and-forget from the storefront).
// A tap or a visit must never break the store, so failures are swallowed
// on both ends and the response is always { ok: true }.
app.post('/api/whatsapp-click', async (req, res) => {
  try {
    await ensureStatsTables();
    const source = String(((req.body || {}).source || 'store')).slice(0, 100);
    await query('INSERT INTO whatsapp_clicks (store, source) VALUES ($1, $2)', ['deals', source]);
  } catch (err) { /* count is best-effort; never break the storefront */ }
  res.json({ ok: true });
});

app.post('/api/visit', async (req, res) => {
  try {
    await ensureStatsTables();
    await query('INSERT INTO page_visits (store) VALUES ($1)', ['deals']);
  } catch (err) { /* best-effort */ }
  res.json({ ok: true });
});

app.post('/api/orders', async (req, res) => {
  if (!dbAvailable()) {
    return res.status(503).json({ error: 'Database is not set up yet. Please finish the Supabase + Render setup in the README.' });
  }
  await ensureGoogleTables().catch(() => {});
  await ensureOrderEmailTable().catch(() => {});
  const client = await pool.connect();
  try {
    const name = String(req.body.name || '').trim().slice(0, 80);
    const phone = normalizePhone(req.body.phone);
    const address = String(req.body.address || '').trim().slice(0, 300);
    const city = String(req.body.city || '').trim().slice(0, 60);
    const notes = String(req.body.notes || '').trim().slice(0, 500);
    const paymentMethod = String(req.body.payment_method || '');
    const couponCode = String(req.body.coupon || '').trim();
    const email = String(req.body.email || '').trim().slice(0, 120);
    const items = Array.isArray(req.body.items) ? req.body.items : [];

    if (!name) return res.status(400).json({ error: 'Please enter your name.' });
    if (!phone) return res.status(400).json({ error: 'Please enter a valid Pakistani mobile number (03XXXXXXXXX).' });
    if (email && !EMAIL_RE.test(email)) return res.status(400).json({ error: 'Please enter a valid email, or leave it empty.' });
    if (!address) return res.status(400).json({ error: 'Please enter your full delivery address.' });
    if (!city) return res.status(400).json({ error: 'Please enter your city.' });
    if (!PAYMENT_METHODS.includes(paymentMethod)) {
      return res.status(400).json({ error: 'Please choose a payment method.' });
    }
    const orderSettings = await getSettings(client);
    if (orderSettings.maintenance_on === 'yes') return res.status(503).json({ error: orderSettings.maintenance_text || 'Store is under maintenance.' });
    const payKey = { COD: 'pay_cod', JazzCash: 'pay_jazzcash', Easypaisa: 'pay_easypaisa' }[paymentMethod];
    if (orderSettings[payKey] === 'no') return res.status(400).json({ error: paymentMethod + ' is not available right now. Please choose another payment method.' });
    if (items.length === 0 || items.length > 30) {
      return res.status(400).json({ error: 'Your cart is empty.' });
    }

    const quantities = new Map();
    for (const item of items) {
      const id = parseInt(item.id, 10);
      const qty = parseInt(item.quantity, 10);
      if (Number.isNaN(id) || !(qty > 0 && qty <= 20)) {
        return res.status(400).json({ error: 'Invalid cart item.' });
      }
      quantities.set(id, (quantities.get(id) || 0) + qty);
    }
    const ids = [...quantities.keys()];

    await client.query('BEGIN');
    const locked = await client.query(
      'SELECT id, name, price, stock, active, category FROM products WHERE id = ANY($1::int[]) FOR UPDATE',
      [ids]
    );
    const found = new Map(locked.rows.map((r) => [r.id, r]));
    let itemsTotal = 0;
    const categoryTotals = {};
    const lines = [];
    for (const id of ids) {
      const row = found.get(id);
      const qty = quantities.get(id);
      if (!row || !row.active) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'A product in your cart is no longer available.' });
      }
      if (row.stock < qty) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Not enough stock for "' + row.name + '" (only ' + row.stock + ' left).' });
      }
      itemsTotal += row.price * qty;
      categoryTotals[row.category] = (categoryTotals[row.category] || 0) + row.price * qty;
      lines.push({ product_id: id, product_name: row.name, price: row.price, quantity: qty });
    }

    const coupon = await validateCoupon(client, couponCode, itemsTotal, categoryTotals);
    if (coupon.error) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: coupon.error });
    }
    const settings = orderSettings;
    const fee = coupon.freeDelivery ? 0 : deliveryFeeFor(itemsTotal - coupon.discount, city, settings);
    const total = itemsTotal - coupon.discount + fee;
    const orderNotes = coupon.offer_title
      ? (notes + (notes ? ' | ' : '') + 'Offer: ' + coupon.code + ' (' + coupon.offer_title + ')' + (coupon.offer_note ? ' - ' + coupon.offer_note : '')).slice(0, 500)
      : notes;

    const customer = await client.query(
      `INSERT INTO customers (name, phone, address, city) VALUES ($1, $2, $3, $4)
       ON CONFLICT (phone) DO UPDATE SET name = EXCLUDED.name, address = EXCLUDED.address, city = EXCLUDED.city
       RETURNING id`,
      [name, phone, address, city]
    );
    const customerId = customer.rows[0].id;

    let orderNumber = '';
    let created = null;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      orderNumber = generateOrderNumber();
      try {
        created = await client.query(
          `INSERT INTO orders (order_number, customer_id, customer_name, phone, address, city, notes,
             items_total, delivery_fee, discount, total, payment_method, payment_status, status, coupon_code, google_user_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'Unpaid', 'Pending', $13, $14)
           RETURNING id, order_number`,
          [orderNumber, customerId, name, phone, address, city, orderNotes, itemsTotal, fee, coupon.discount, total, paymentMethod, coupon.code,
           (req.session && req.session.googleUserId) || null]
        );
        break;
      } catch (err) {
        if (err.code !== '23505') throw err;
      }
    }
    if (!created) {
      await client.query('ROLLBACK');
      return res.status(500).json({ error: 'Could not create the order. Please try again.' });
    }
    const orderId = created.rows[0].id;
    for (const line of lines) {
      await client.query(
        'INSERT INTO order_items (order_id, product_id, product_name, price, quantity) VALUES ($1, $2, $3, $4, $5)',
        [orderId, line.product_id, line.product_name, line.price, line.quantity]
      );
      await client.query('UPDATE products SET stock = stock - $2 WHERE id = $1', [line.product_id, line.quantity]);
    }
    const itemLines = lines.map((l) => '- ' + l.product_name + ' x' + l.quantity + ' = Rs ' + (l.price * l.quantity)).join('\n');
    await queueOrderEmails('deals', orderNumber, email,
      'New order ' + orderNumber + ' - Ronaq Deals - Rs ' + total,
      'New order on Ronaq Deals!\n\nOrder: ' + orderNumber + '\nName: ' + name + '\nWhatsApp/Phone: ' + phone + (email ? '\nEmail: ' + email : '') + '\nCity: ' + city + '\nAddress: ' + address + '\n\nItems:\n' + itemLines + '\n\nItems total: Rs ' + itemsTotal + '\nDiscount: Rs ' + coupon.discount + '\nDelivery: Rs ' + fee + '\nTotal: Rs ' + total + '\nPayment: ' + paymentMethod + (orderNotes ? '\nNotes: ' + orderNotes : '') + '\n\nAdmin: https://ronaq-deals.vercel.app/admin',
      'Order confirmed ' + orderNumber + ' - Ronaq Deals',
      'Assalam-o-Alaikum ' + name + ',\n\nYour order ' + orderNumber + ' on Ronaq Deals has been received.\n\nItems:\n' + itemLines + '\n\nTotal: Rs ' + total + ' (delivery Rs ' + fee + ')\nPayment: ' + paymentMethod + '\n\nThe store will confirm your order on WhatsApp (' + phone + '). Save your order number to track it: https://ronaq-deals.vercel.app\n\nThank you for shopping with Ronaq Deals.', client, orderSettings);
    await client.query('COMMIT');
    res.json({
      ok: true,
      order_number: orderNumber,
      total,
      delivery_fee: fee,
      discount: coupon.discount,
      payment_method: paymentMethod,
      message: 'Your order has been saved. The store can see it in the admin panel.',
    });
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      // ignore - connection may already be released
    }
    handleError(res, err);
  } finally {
    client.release();
  }
});

app.get('/api/orders/track', async (req, res) => {
  try {
    const orderNumber = String(req.query.number || '').trim().toUpperCase();
    const phone = normalizePhone(req.query.phone);
    if (!orderNumber || !phone) {
      return res.status(400).json({ error: 'Please enter your order number and phone number.' });
    }
    const result = await query(
      `SELECT o.order_number, o.customer_name, o.city, o.items_total, o.delivery_fee, o.discount,
              o.total, o.payment_method, o.payment_status, o.status, o.created_at,
              COALESCE(json_agg(json_build_object('name', i.product_name, 'price', i.price, 'quantity', i.quantity)
                ORDER BY i.id) FILTER (WHERE i.id IS NOT NULL), '[]') AS items
       FROM orders o
       LEFT JOIN order_items i ON i.order_id = o.id
       WHERE o.order_number = $1 AND o.phone = $2
       GROUP BY o.id`,
      [orderNumber, phone]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'No order found with that number and phone number.' });
    }
    res.json({ order: result.rows[0] });
  } catch (err) {
    handleError(res, err);
  }
});






// ---- Order email queue (owner alert + customer confirmation) ----
// On every order we queue emails in the shared DB; Muse's 5-minute cron
// fetches unsent rows via the token-gated watch feed and sends them from
// the owner's connected Gmail (free, no SMTP service). Best-effort only:
// queueing must never break placing an order.
const ORDER_EMAIL_DDL = `CREATE TABLE IF NOT EXISTS order_email_queue (
  id SERIAL PRIMARY KEY, store TEXT NOT NULL, kind TEXT NOT NULL,
  order_number TEXT NOT NULL, recipient TEXT NOT NULL, subject TEXT NOT NULL,
  body TEXT NOT NULL, sent BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), sent_at TIMESTAMPTZ)`;
let orderEmailTablePromise = null;
function ensureOrderEmailTable() {
  if (!orderEmailTablePromise) {
    orderEmailTablePromise = dbAvailable()
      ? query(ORDER_EMAIL_DDL, []).catch((err) => { orderEmailTablePromise = null; throw err; })
      : Promise.resolve();
  }
  return orderEmailTablePromise;
}
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
async function queueOrderEmails(store, orderNumber, customerEmail, ownerSubject, ownerBody, customerSubject, customerBody, client, knownSettings) {
  try {
    if (!client) await ensureOrderEmailTable();
    const settings = knownSettings || await getSettings().catch(() => ({}));
    const run = client ? (t, a) => client.query(t, a) : query;
    const owner = EMAIL_RE.test(String(settings.contact_email || '').trim())
      ? String(settings.contact_email).trim() : 'muhammadtaseen651@gmail.com';
    await run('INSERT INTO order_email_queue (store,kind,order_number,recipient,subject,body) VALUES ($1,$2,$3,$4,$5,$6)',
      [store, 'owner', orderNumber, owner, ownerSubject, ownerBody]);
    if (customerEmail && EMAIL_RE.test(customerEmail)) {
      await run('INSERT INTO order_email_queue (store,kind,order_number,recipient,subject,body) VALUES ($1,$2,$3,$4,$5,$6)',
        [store, 'customer', orderNumber, customerEmail, customerSubject, customerBody]);
    }
  } catch (err) { /* never break the order */ }
}
function watchTokenOk(req) {
  const expected = String(process.env.ORDERS_WATCH_TOKEN || '');
  const provided = String((req.query && req.query.token) || (req.body && req.body.token) || '');
  return !!expected && provided.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
}
app.get('/api/watch/order-emails', async (req, res) => {
  try {
    if (!watchTokenOk(req)) return res.status(404).json({ error: 'Not found.' });
    await ensureOrderEmailTable();
    await query('ALTER TABLE order_email_queue ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ', []);
    const r = await query(`UPDATE order_email_queue SET claimed_at=now()
      WHERE id IN (SELECT id FROM order_email_queue
                   WHERE sent=false AND (claimed_at IS NULL OR claimed_at < now() - interval '10 minutes')
                   ORDER BY created_at ASC LIMIT 100)
        AND sent=false AND (claimed_at IS NULL OR claimed_at < now() - interval '10 minutes')
      RETURNING id,store,kind,order_number,recipient,subject,body,created_at`, []);
    res.json({ emails: r.rows });
  } catch (err) { handleError(res, err); }
});
app.post('/api/watch/order-emails/sent', async (req, res) => {
  try {
    if (!watchTokenOk(req)) return res.status(404).json({ error: 'Not found.' });
    await ensureOrderEmailTable();
    const ids = (Array.isArray(req.body.ids) ? req.body.ids : []).map((n) => parseInt(n, 10)).filter((n) => !Number.isNaN(n));
    if (ids.length) await query('UPDATE order_email_queue SET sent=true, sent_at=now() WHERE id = ANY($1)', [ids]);
    res.json({ ok: true, marked: ids.length });
  } catch (err) { handleError(res, err); }
});


// RONAQ Chat signup-code queue (user approved 2026-12-30: codes sent from
// onlinetest2027.28@gmail.com by the scheduled queue sender; no fallback).
// Claiming flips pending -> sending so a code gets one send attempt until
// its outcome is settled (marked sent, or released after a known failure).
async function ensureChatEmailQueue() {
  await query(`CREATE TABLE IF NOT EXISTS chat_email_queue (
    id TEXT PRIMARY KEY, to_email TEXT NOT NULL, subject TEXT NOT NULL,
    body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(), sent_at TIMESTAMPTZ)`, []);
  await query('ALTER TABLE chat_email_queue ADD COLUMN IF NOT EXISTS attempts INT NOT NULL DEFAULT 0', []);
  await query('ALTER TABLE chat_email_queue ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ', []);
}
app.get('/api/watch/chat-code-emails', async (req, res) => {
  try {
    if (!watchTokenOk(req)) return res.status(404).json({ error: 'Not found.' });
    await ensureChatEmailQueue();
    // Never send an expired code: codes live 30 minutes from queueing.
    await query(`UPDATE chat_email_queue SET status='expired'
      WHERE status IN ('pending','sending') AND created_at < now() - interval '30 minutes'`, []);
    const r = await query(
      `UPDATE chat_email_queue SET status='sending', attempts=attempts+1, claimed_at=now()
       WHERE status='pending' AND id IN (SELECT id FROM chat_email_queue WHERE status='pending'
                    ORDER BY created_at ASC LIMIT 20)
       RETURNING id,to_email,subject,body,created_at,attempts`, []);
    // Stuck 'sending' rows (outcome unknown) are reported separately so the
    // sender checks Sent mail before any resend; they are not re-claimed.
    const stuck = await query(
      `SELECT id,to_email,subject,created_at,attempts FROM chat_email_queue
       WHERE status='sending' AND claimed_at < now() - interval '10 minutes'
       ORDER BY created_at ASC LIMIT 20`, []);
    res.json({ emails: r.rows, stuck: stuck.rows });
  } catch (err) { handleError(res, err); }
});
app.post('/api/watch/chat-code-emails/sent', async (req, res) => {
  try {
    if (!watchTokenOk(req)) return res.status(404).json({ error: 'Not found.' });
    await ensureChatEmailQueue();
    const ids = (Array.isArray(req.body.ids) ? req.body.ids : []).map(String).filter(Boolean);
    let marked = 0;
    if (ids.length) {
      const r = await query(
        `UPDATE chat_email_queue SET status='sent', sent_at=now(), body=''
         WHERE id = ANY($1) AND status IN ('pending','sending')`, [ids]);
      marked = r.rowCount || 0;
    }
    res.json({ ok: true, marked });
  } catch (err) { handleError(res, err); }
});
app.post('/api/watch/chat-code-emails/failed', async (req, res) => {
  try {
    if (!watchTokenOk(req)) return res.status(404).json({ error: 'Not found.' });
    await ensureChatEmailQueue();
    const ids = (Array.isArray(req.body.ids) ? req.body.ids : []).map(String).filter(Boolean);
    const error = String(req.body.error || 'send failed').slice(0, 300);
    let released = 0;
    if (ids.length) {
      // Known-not-sent failure (e.g. reauthorization): release for a later
      // run while still inside the 30-minute code life; never past expiry.
      const r = await query(
        `UPDATE chat_email_queue SET status='pending', error=$2
         WHERE id = ANY($1) AND status='sending'
           AND created_at > now() - interval '30 minutes'`, [ids, error]);
      released = r.rowCount || 0;
    }
    res.json({ ok: true, released });
  } catch (err) { handleError(res, err); }
});

// Counts-only pending check for the event hook that wakes the email sender
// the moment a RONAQ Chat code (or other queued email) appears, so codes go
// out automatically within seconds instead of waiting for a timed job.
app.get('/api/watch/email-pending-counts', async (req, res) => {
  try {
    if (!watchTokenOk(req)) return res.status(404).json({ error: 'Not found.' });
    await ensureChatEmailQueue();
    await ensureOrderEmailTable();
    await ensureTestTables();
    const one = async (sql) => { try { const r = await query(sql, []); return Number(r.rows[0].n || 0); } catch (e) { return 0; } };
    const chatCodes = await one("SELECT count(*)::int AS n FROM chat_email_queue WHERE status='pending' AND created_at > now() - interval '30 minutes'");
    const orderEmails = await one('SELECT count(*)::int AS n FROM order_email_queue WHERE sent=false');
    const resultEmails = await one('SELECT count(*)::int AS n FROM test_result_emails WHERE sent=false');
    res.json({ ok: true, chatCodes, orderEmails, resultEmails });
  } catch (err) { handleError(res, err); }
});

// Token-gated cleanup for TEST orders only (name must start with TEST):
// deletes the order + items, restores stock, removes queued emails.
app.post('/api/watch/test-order-cleanup', async (req, res) => {
  try {
    if (!watchTokenOk(req)) return res.status(404).json({ error: 'Not found.' });
    const num = String(req.body.order_number || '').trim().toUpperCase();
    const found = await query('SELECT id, customer_name FROM orders WHERE order_number=$1', [num]);
    if (!found.rows.length) return res.json({ ok: true, deleted: false });
    if (!/^TEST\b/i.test(found.rows[0].customer_name)) return res.status(403).json({ error: 'Only TEST orders can be cleaned up.' });
    const id = found.rows[0].id;
    const items = await query('SELECT product_id, quantity FROM order_items WHERE order_id=$1', [id]);
    for (const it of items.rows) await query('UPDATE products SET stock = stock + $2 WHERE id = $1', [it.product_id, it.quantity]);
    await query('DELETE FROM order_items WHERE order_id=$1', [id]);
    await query('DELETE FROM orders WHERE id=$1', [id]);
    await ensureOrderEmailTable().catch(() => {});
    await query('DELETE FROM order_email_queue WHERE order_number=$1', [num]).catch(() => {});
    res.json({ ok: true, deleted: true });
  } catch (err) { handleError(res, err); }
});

// Private watch feed for the owner's 6-hourly order checks: returns the
// newest orders, but ONLY with the secret ORDERS_WATCH_TOKEN (set in
// Vercel env). Without the token it answers 404, so the endpoint is
// invisible to everyone else. No admin session is needed - a scheduled
// check cannot log in as the admin (the password is the owner's).
app.get('/api/watch/orders', async (req, res) => {
  try {
    const expected = String(process.env.ORDERS_WATCH_TOKEN || '');
    const provided = String(req.query.token || '');
    if (!expected || provided.length !== expected.length ||
        !crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected))) {
      return res.status(404).json({ error: 'Not found.' });
    }
    const result = await query(
      `SELECT o.id, o.order_number, o.customer_name, o.phone, o.total, o.payment_method,
              o.payment_status, o.status, o.created_at,
              COALESCE(json_agg(json_build_object('name', i.product_name, 'quantity', i.quantity)
                ORDER BY i.id) FILTER (WHERE i.id IS NOT NULL), '[]') AS items
       FROM orders o
       LEFT JOIN order_items i ON i.order_id = o.id
       GROUP BY o.id ORDER BY o.created_at DESC LIMIT 50`,
      []
    );
    res.json({ orders: result.rows });
  } catch (err) {
    handleError(res, err);
  }
});


// Weekly test reminder registrations from the public test site
// (imranyaseen1122.github.io/online-test-2027-28). Stored privately in
// contact_messages with store='test-reminder'; never shown publicly.
// The list is readable only via the token-gated watch feed below.
app.options('/api/test-reminder', (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type');
  res.sendStatus(204);
});
app.post('/api/test-reminder', async (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  try {
    const name = String(req.body.name || '').trim().slice(0, 80);
    const cls = String(req.body.class || '').trim().slice(0, 10);
    const email = String(req.body.email || '').trim().slice(0, 120);
    const phone = String(req.body.phone || '').trim().slice(0, 20);
    const consent = req.body.consent === true || req.body.consent === 'yes';
    if (!name || !['1','2','3','4','5','6','7','8','9','10'].includes(cls) || !consent) {
      return res.status(400).json({ error: 'Name, class and consent are required.' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Valid email is required.' });
    }
    if (phone.replace(/\D/g, '').length < 10) {
      return res.status(400).json({ error: 'Valid phone/WhatsApp number is required.' });
    }
    await ensureContactTable();
    const message = 'WEEKLY TEST REMINDER | class=' + cls + ' | email=' + email + ' | consent=yes';
    await query(
      'INSERT INTO contact_messages (name, phone, message, store) VALUES ($1, $2, $3, $4)',
      [name, phone, message, 'test-reminder']
    );
    res.json({ ok: true, message: 'Registered for weekly test reminder.' });
  } catch (err) {
    handleError(res, err);
  }
});
app.get('/api/watch/test-reminders', async (req, res) => {
  try {
    const expected = String(process.env.ORDERS_WATCH_TOKEN || '');
    const provided = String(req.query.token || '');
    if (!expected || provided.length !== expected.length ||
        !crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected))) {
      return res.status(404).json({ error: 'Not found.' });
    }
    await ensureContactTable();
    const result = await query(
      "SELECT id, name, phone, message, created_at FROM contact_messages WHERE store='test-reminder' ORDER BY created_at DESC LIMIT 500",
      []
    );
    res.json({ registrations: result.rows });
  } catch (err) {
    handleError(res, err);
  }
});

// ---- Online Test accounts + admin (free Supabase DB via this app) ----
const TEST_ADMIN_EMAIL_HASH = 'ba25be3fcd05f19c14e6ed13dc617d6d20e72c1a3fd0022e889966f3b042b220';
const TEST_DDL = `
CREATE TABLE IF NOT EXISTS test_students (
  id SERIAL PRIMARY KEY, name TEXT NOT NULL, class TEXT NOT NULL,
  school TEXT NOT NULL DEFAULT '', roll TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL UNIQUE, phone TEXT NOT NULL DEFAULT '',
  pass_hash TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS test_records (
  id SERIAL PRIMARY KEY, student_id INT, name TEXT, class TEXT, subject TEXT,
  chapter TEXT, score INT, total INT, status TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS test_admin (
  id INT PRIMARY KEY, pass_hash TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS test_settings (
  key TEXT PRIMARY KEY, value TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS test_result_emails (
  id SERIAL PRIMARY KEY, record_id INT, student_id INT, name TEXT, email TEXT NOT NULL,
  class TEXT, subject TEXT, chapter TEXT, score INT, total INT,
  sent BOOLEAN NOT NULL DEFAULT false, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at TIMESTAMPTZ);
CREATE TABLE IF NOT EXISTS test_paper_opens (
  student_id INT NOT NULL, paper_key TEXT NOT NULL, paper_title TEXT NOT NULL DEFAULT '',
  opened_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (student_id, paper_key));
CREATE TABLE IF NOT EXISTS test_attendance (
  id SERIAL PRIMARY KEY, student_id INT NOT NULL, att_date DATE NOT NULL,
  status TEXT NOT NULL DEFAULT 'present', method TEXT NOT NULL DEFAULT 'self',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (student_id, att_date));
CREATE TABLE IF NOT EXISTS test_notifications (
  id SERIAL PRIMARY KEY, student_id INT, class_target TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'message', title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS test_notification_reads (
  notification_id INT NOT NULL, student_id INT NOT NULL,
  read_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (notification_id, student_id));
CREATE TABLE IF NOT EXISTS test_monthly_attendance_emails (
  id SERIAL PRIMARY KEY, student_id INT NOT NULL, month TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '', email TEXT NOT NULL, class TEXT NOT NULL DEFAULT '',
  present_days INT NOT NULL DEFAULT 0, absent_days INT NOT NULL DEFAULT 0,
  total_days INT NOT NULL DEFAULT 0, percent INT NOT NULL DEFAULT 0,
  subject TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '',
  sent BOOLEAN NOT NULL DEFAULT false, inbox_sent BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), sent_at TIMESTAMPTZ,
  UNIQUE (student_id, month));
CREATE TABLE IF NOT EXISTS test_monthly_events (
  id SERIAL PRIMARY KEY, monthly_id TEXT NOT NULL, student_id INT NOT NULL,
  event TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS test_monthly_reminder_emails (
  id SERIAL PRIMARY KEY, monthly_id TEXT NOT NULL, student_id INT NOT NULL,
  name TEXT NOT NULL DEFAULT '', email TEXT NOT NULL, class TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '',
  sent BOOLEAN NOT NULL DEFAULT false, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at TIMESTAMPTZ, UNIQUE (monthly_id, student_id));
ALTER TABLE test_students ADD COLUMN IF NOT EXISTS picture TEXT NOT NULL DEFAULT '';
ALTER TABLE test_students ADD COLUMN IF NOT EXISTS gender TEXT NOT NULL DEFAULT '';
ALTER TABLE test_students ADD COLUMN IF NOT EXISTS address TEXT NOT NULL DEFAULT '';`;
let testTablePromise = null;
function ensureTestTables() {
  if (!testTablePromise) {
    testTablePromise = query(TEST_DDL, []).catch((err) => { testTablePromise = null; throw err; });
  }
  return testTablePromise;
}
function testCors(req, res) {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type, X-Test-Admin');
}
app.options('/api/test-*', (req, res) => { testCors(req, res); res.sendStatus(204); });
function adminToken() {
  const secret = String(process.env.SESSION_SECRET || process.env.ORDERS_WATCH_TOKEN || 'test-admin');
  return crypto.createHmac('sha256', secret).update('test-admin-v1').digest('hex');
}
function studentToken(id){const secret=String(process.env.SESSION_SECRET||process.env.ORDERS_WATCH_TOKEN||'test-admin');return crypto.createHmac('sha256',secret).update('test-student-'+id).digest('hex');}
function cardCode(id){const secret=String(process.env.SESSION_SECRET||process.env.ORDERS_WATCH_TOKEN||'test-admin');return 'PT2027-'+id+'-'+crypto.createHmac('sha256',secret).update('test-card-'+id).digest('hex').slice(0,8).toUpperCase();}
function studentOut(s){return {id:s.id,name:s.name,class:s.class,school:s.school,roll:s.roll,email:s.email,phone:s.phone,gender:s.gender||'',address:s.address||'',picture:s.picture||'',token:studentToken(s.id),card_code:cardCode(s.id)};}
async function notifyStudent(studentId, kind, title, body) {
  try { await query('INSERT INTO test_notifications (student_id,kind,title,body) VALUES ($1,$2,$3,$4)',
    [studentId, kind, String(title).slice(0,200), String(body||'').slice(0,1000)]); } catch (e) {}
}
app.get('/api/test-notifications', async (req, res) => {
  testCors(req, res);
  try {
    const id = parseInt(req.query.student_id) || 0;
    if (!id || String(req.query.token || '') !== studentToken(id)) return res.status(401).json({ error: 'Login again.' });
    await ensureTestTables();
    const st = await query('SELECT class FROM test_students WHERE id=$1', [id]);
    const cls = st.rows.length ? String(st.rows[0].class) : '';
    const r = await query(`SELECT n.id,n.kind,n.title,n.body,n.created_at,
      (rd.notification_id IS NOT NULL) AS is_read
      FROM test_notifications n
      LEFT JOIN test_notification_reads rd ON rd.notification_id=n.id AND rd.student_id=$1
      WHERE n.student_id=$1 OR (n.student_id IS NULL AND (n.class_target='' OR n.class_target=$2))
      ORDER BY n.created_at DESC LIMIT 100`, [id, cls]);
    res.json({ ok: true, notifications: r.rows, unread: r.rows.filter((x) => !x.is_read).length });
  } catch (err) { handleError(res, err); }
});
app.post('/api/test-notifications/read', async (req, res) => {
  testCors(req, res);
  try {
    const id = parseInt(req.body.student_id) || 0;
    if (!id || String(req.body.token || '') !== studentToken(id)) return res.status(401).json({ error: 'Login again.' });
    await ensureTestTables();
    const st = await query('SELECT class FROM test_students WHERE id=$1', [id]);
    const cls = st.rows.length ? String(st.rows[0].class) : '';
    await query(`INSERT INTO test_notification_reads (notification_id,student_id)
      SELECT n.id,$1 FROM test_notifications n
      WHERE n.student_id=$1 OR (n.student_id IS NULL AND (n.class_target='' OR n.class_target=$2))
      ON CONFLICT DO NOTHING`, [id, cls]);
    res.json({ ok: true });
  } catch (err) { handleError(res, err); }
});
app.post('/api/test-admin/notify', async (req, res) => {
  if (!(await requireTestAdmin(req, res))) return;
  try {
    const title = String(req.body.title || 'Pacta test 2027').slice(0, 200);
    const body = String(req.body.body || '').slice(0, 1000);
    if (!body) return res.status(400).json({ error: 'Write the message first.' });
    const target = String(req.body.target || 'all');
    if (target === 'student' && parseInt(req.body.student_id)) {
      await query('INSERT INTO test_notifications (student_id,kind,title,body) VALUES ($1,$2,$3,$4)',
        [parseInt(req.body.student_id), 'message', title, body]);
    } else {
      const cls = target === 'class' ? String(req.body.class || '') : '';
      await query('INSERT INTO test_notifications (student_id,class_target,kind,title,body) VALUES (NULL,$1,$2,$3,$4)',
        [cls, 'message', title, body]);
    }
    res.json({ ok: true, message: '✔ Message sent to student inbox. No personal number used.' });
  } catch (err) { handleError(res, err); }
});
async function requireTestAdmin(req, res) {
  testCors(req, res);
  if (String(req.headers['x-test-admin'] || '') !== adminToken()) {
    res.status(401).json({ error: 'Admin login required.' });
    return false;
  }
  await ensureTestTables();
  return true;
}
app.post('/api/test-account', async (req, res) => {
  testCors(req, res);
  try {
    await ensureTestTables();
    const name = String(req.body.name || '').trim().slice(0, 80);
    const cls = String(req.body.class || '').trim();
    const school = String(req.body.school || '').trim().slice(0, 120);
    const roll = String(req.body.roll || '').trim().slice(0, 30);
    const email = String(req.body.email || '').trim().toLowerCase().slice(0, 120);
    const phone = String(req.body.phone || '').trim().slice(0, 20);
    const password = String(req.body.password || '');
    const gender = String(req.body.gender || '').trim().slice(0, 20);
    const address = String(req.body.address || '').trim().slice(0, 200);
    let picture = String(req.body.picture || '');
    if (picture && !picture.startsWith('data:image/')) return res.status(400).json({ error: 'Picture is not valid.' });
    if (picture.length > 400000) return res.status(400).json({ error: 'Picture is too big. Choose a smaller picture.' });
    if (!name || !school || !roll || !['1','2','3','4','5','6','7','8','9','10'].includes(cls)) {
      return res.status(400).json({ error: 'Name, class, school and roll number are required.' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Valid email is required.' });
    if (phone.replace(/\D/g, '').length < 10) return res.status(400).json({ error: 'Valid phone/WhatsApp number is required.' });
    if (password.length < 6) return res.status(400).json({ error: 'Password must be at least 6 characters.' });
    const hash = await bcrypt.hash(password, 10);
    const r = await query(
      'INSERT INTO test_students (name,class,school,roll,email,phone,pass_hash,picture,gender,address) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id',
      [name, cls, school, roll, email, phone, hash, picture, gender, address]);
    const nr=await query('SELECT * FROM test_students WHERE id=$1',[r.rows[0].id]); await notifyStudent(r.rows[0].id,'welcome','🎉 Welcome to Pacta test 2027','Assalam-o-Alaikum '+name+'! Your account is ready. Class 1 to 10 papers are open for you. Weekly test every Thursday.'); res.json({ ok: true, id: r.rows[0].id, student: studentOut(nr.rows[0]), message: 'Account created. Weekly test reminder will come on your email and phone/WhatsApp.' });
  } catch (err) {
    if (err && err.code === '23505') return res.status(400).json({ error: 'This email already has an account. Please login.' });
    handleError(res, err);
  }
});
app.post('/api/test-login', async (req, res) => {
  testCors(req, res);
  try {
    await ensureTestTables();
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    const r = await query('SELECT * FROM test_students WHERE email=$1', [email]);
    if (!r.rows.length || !(await bcrypt.compare(password, r.rows[0].pass_hash))) {
      return res.status(401).json({ error: 'Email or password is wrong.' });
    }
    const s = r.rows[0];
    res.json({ ok: true, student: studentOut(s) });
  } catch (err) { handleError(res, err); }
});
app.post('/api/test-profile', async (req, res) => {
  testCors(req, res);
  try {
    await ensureTestTables();
    let id = parseInt(req.body.id) || 0;
    let r = id ? await query('SELECT * FROM test_students WHERE id=$1', [id]) : { rows: [] };
    if (!r.rows.length && req.body.email) {
      r = await query('SELECT * FROM test_students WHERE email=$1', [String(req.body.email).trim().toLowerCase()]);
      if (r.rows.length) id = r.rows[0].id;
    }
    if (!r.rows.length) return res.status(404).json({ error: 'Account not found.' });
    // Old sessions saved before student tokens existed have no token:
    // accept the student's own current password instead of forcing re-login.
    const tokenOk = String(req.body.token || '') === studentToken(id);
    const passOk = !!req.body.current_password && await bcrypt.compare(String(req.body.current_password), r.rows[0].pass_hash);
    if (!tokenOk && !passOk) return res.status(401).json({ error: 'Write your current password above, then press Save Profile.' });
    const name = String(req.body.name || '').trim().slice(0, 80);
    const cls = String(req.body.class || '').trim();
    const school = String(req.body.school || '').trim().slice(0, 120);
    const roll = String(req.body.roll || '').trim().slice(0, 30);
    const phone = String(req.body.phone || '').trim().slice(0, 20);
    let picture = String(req.body.picture || '');
    if (picture && !picture.startsWith('data:image/')) return res.status(400).json({ error: 'Picture is not valid.' });
    if (picture.length > 400000) return res.status(400).json({ error: 'Picture is too big. Choose a smaller picture.' });
    if (!name || !school || !roll || !['1','2','3','4','5','6','7','8','9','10'].includes(cls)) return res.status(400).json({ error: 'Name, class, school and roll number are required.' });
    if (phone.replace(/\D/g, '').length < 10) return res.status(400).json({ error: 'Valid phone number is required.' });
    const newPass = String(req.body.new_password || '');
    if (newPass) {
      if (!(await bcrypt.compare(String(req.body.current_password || ''), r.rows[0].pass_hash))) return res.status(400).json({ error: 'Current password is wrong.' });
      if (newPass.length < 6) return res.status(400).json({ error: 'New password must be at least 6 characters.' });
      const hash = await bcrypt.hash(newPass, 10);
      await query('UPDATE test_students SET name=$1,class=$2,school=$3,roll=$4,phone=$5,picture=$6,pass_hash=$7 WHERE id=$8', [name, cls, school, roll, phone, picture, hash, id]);
    } else {
      await query('UPDATE test_students SET name=$1,class=$2,school=$3,roll=$4,phone=$5,picture=$6 WHERE id=$7', [name, cls, school, roll, phone, picture, id]);
    }
    const nr = await query('SELECT * FROM test_students WHERE id=$1', [id]);
    res.json({ ok: true, student: studentOut(nr.rows[0]), message: 'Profile saved.' });
  } catch (err) { handleError(res, err); }
});
// One paper, one account, one open only (Admin setting: site_design.oneAttempt, default ON).
app.post('/api/test-paper-open', async (req, res) => {
  testCors(req, res);
  try {
    await ensureTestTables();
    const id = parseInt(req.body.student_id);
    const paperKey = String(req.body.paper_key || '').slice(0, 200);
    const paperTitle = String(req.body.paper_title || '').slice(0, 200);
    const subject = String(req.body.subject || '').slice(0, 60);
    if (!id || !paperKey) return res.status(400).json({ error: 'Account and paper are required.' });
    if (String(req.body.token || '') !== studentToken(id)) {
      return res.status(401).json({ error: 'Login again to open this paper.' });
    }
    const st = await query('SELECT id FROM test_students WHERE id=$1', [id]);
    if (!st.rows.length) return res.status(404).json({ error: 'Account not found.' });
    // Admin on/off lives in site_design; missing setting means ON.
    let oneAttempt = true;
    try {
      await query("CREATE TABLE IF NOT EXISTS test_questions (key TEXT PRIMARY KEY, value TEXT NOT NULL)", []);
      const d = await query("SELECT value FROM test_questions WHERE key='site_design'", []);
      if (d.rows.length) oneAttempt = JSON.parse(d.rows[0].value).oneAttempt !== false;
    } catch (e) { /* keep default ON */ }
    if (!oneAttempt) return res.json({ ok: true, allowed: true, one_attempt: false });
    // Already submitted before this rule existed counts as already given.
    if (paperTitle) {
      const done = await query(
        'SELECT id FROM test_records WHERE student_id=$1 AND subject=$2 AND chapter=$3 LIMIT 1',
        [id, subject, paperTitle]);
      if (done.rows.length) {
        return res.status(409).json({ ok: false, already: true, error: 'Already given. One account can open one paper only once.' });
      }
    }
    const ins = await query(
      `INSERT INTO test_paper_opens (student_id, paper_key, paper_title)
       VALUES ($1,$2,$3) ON CONFLICT (student_id, paper_key) DO NOTHING RETURNING student_id`,
      [id, paperKey, paperTitle]);
    if (!ins.rows.length) {
      return res.status(409).json({ ok: false, already: true, error: 'Already given. One account can open one paper only once.' });
    }
    res.json({ ok: true, allowed: true, one_attempt: true });
  } catch (err) { handleError(res, err); }
});
app.post('/api/test-record', async (req, res) => {
  testCors(req, res);
  try {
    await ensureTestTables();
    const rec = await query('INSERT INTO test_records (student_id,name,class,subject,chapter,score,total,status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
      [req.body.student_id || null, String(req.body.name || '').slice(0, 80), String(req.body.class || ''),
       String(req.body.subject || '').slice(0, 60), String(req.body.chapter || '').slice(0, 200),
       parseInt(req.body.score) || 0, parseInt(req.body.total) || 0, String(req.body.status || '').slice(0, 40)]);
    let emailQueued = false;
    if (req.body.student_id) {
      const st = await query('SELECT name,email FROM test_students WHERE id=$1', [req.body.student_id]);
      if (st.rows.length && st.rows[0].email) {
        await query('INSERT INTO test_result_emails (record_id,student_id,name,email,class,subject,chapter,score,total) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)',
          [rec.rows[0].id, req.body.student_id, st.rows[0].name, st.rows[0].email, String(req.body.class || ''),
           String(req.body.subject || '').slice(0, 60), String(req.body.chapter || '').slice(0, 200),
           parseInt(req.body.score) || 0, parseInt(req.body.total) || 0]);
        emailQueued = true;
        const sc=parseInt(req.body.score)||0, tt=parseInt(req.body.total)||0;
        const pc=tt?Math.round(sc*100/tt):0;
        await notifyStudent(req.body.student_id,'result','📊 Your Result: '+sc+'/'+tt+' ('+pc+'%)',
          (pc>=50?'🎉 Mubarak ho! ':'💪 Koshish jari rakho! ')+'Class '+String(req.body.class||'')+' — '+String(req.body.subject||'').slice(0,60)+' — '+String(req.body.chapter||'').slice(0,200)+'. Marks: '+sc+' / '+tt+'. Result email bhi aap ki email par bheja jayega.');
      }
    }
    res.json({ ok: true, email_queued: emailQueued });
  } catch (err) { handleError(res, err); }
});


// Auto-absent: any past day (Pakistan date) with no attendance mark counts
// as Absent automatically. Counting starts on the account-creation day, but
// never before 2026-12-17 (the day daily attendance + this rule started),
// so old accounts are not back-filled with absents from before the feature.
// Today is never auto-marked: the student has the whole day to mark Present.
// Admin can still override an auto-absent by marking that date Present.
async function fillAutoAbsent(studentId) {
  await query(`INSERT INTO test_attendance (student_id,att_date,status,method)
    SELECT s.id, d::date, 'absent', 'auto'
    FROM test_students s
    CROSS JOIN generate_series(
      GREATEST((s.created_at AT TIME ZONE 'Asia/Karachi')::date, DATE '2026-12-17'),
      (now() AT TIME ZONE 'Asia/Karachi')::date - 1,
      interval '1 day') AS d
    WHERE ($1::int IS NULL OR s.id = $1)
    ON CONFLICT (student_id,att_date) DO NOTHING`, [studentId || null]);
}

// ---- Student ID card / daily attendance / performance ----
app.get('/api/test-mydata', async (req, res) => {
  testCors(req, res);
  try {
    const id = parseInt(req.query.student_id) || 0;
    if (!id || String(req.query.token || '') !== studentToken(id)) return res.status(401).json({ error: 'Login again.' });
    await ensureTestTables();
    await fillAutoAbsent(id).catch(() => {});
    const records = await query('SELECT * FROM test_records WHERE student_id=$1 ORDER BY created_at DESC LIMIT 200', [id]);
    const att = await query("SELECT att_date::text AS att_date,status,method FROM test_attendance WHERE student_id=$1 ORDER BY att_date DESC LIMIT 120", [id]);
    const st = await query('SELECT * FROM test_students WHERE id=$1', [id]);
    res.json({ ok: true, records: records.rows, attendance: att.rows, card_code: cardCode(id), student: st.rows.length ? studentOut(st.rows[0]) : null });
  } catch (err) { handleError(res, err); }
});
app.post('/api/test-attendance', async (req, res) => {
  testCors(req, res);
  try {
    const id = parseInt(req.body.student_id) || 0;
    if (!id) return res.status(400).json({ error: 'Account is required.' });
    await ensureTestTables();
    // Old sessions saved before student tokens existed have no token:
    // accept the student's own password inline instead of forcing logout/login.
    let student = null;
    if (String(req.body.token || '') !== studentToken(id)) {
      const st = await query('SELECT * FROM test_students WHERE id=$1', [id]);
      const passOk = st.rows.length && !!req.body.password &&
        await bcrypt.compare(String(req.body.password), st.rows[0].pass_hash);
      if (!passOk) return res.status(401).json({ error: 'Write your password here, then press Mark Present. No logout needed.' });
      student = studentOut(st.rows[0]); // carries fresh token; session upgrades silently
    }
    const r = await query(`INSERT INTO test_attendance (student_id,att_date,status,method)
      VALUES ($1,(now() AT TIME ZONE 'Asia/Karachi')::date,'present','self')
      ON CONFLICT (student_id,att_date) DO UPDATE SET status='present'
      RETURNING att_date::text AS att_date,status`, [id]);
    res.json({ ok: true, attendance: r.rows[0], student, message: '✔ Attendance marked: Present today.' });
  } catch (err) { handleError(res, err); }
});
app.post('/api/test-admin/attendance', async (req, res) => {
  if (!(await requireTestAdmin(req, res))) return;
  try {
    let id = parseInt(req.body.student_id) || 0;
    const code = String(req.body.code || '').trim().toUpperCase();
    if (!id && code) {
      const m = code.match(/PT2027-(\d+)-([0-9A-F]{8})/);
      if (!m || cardCode(parseInt(m[1])) !== 'PT2027-' + m[1] + '-' + m[2]) return res.status(400).json({ error: 'Card code is wrong. Check the card and try again.' });
      id = parseInt(m[1]);
    }
    if (!id) return res.status(400).json({ error: 'Scan the card QR or write the card code.' });
    const st = await query('SELECT id,name,class,roll FROM test_students WHERE id=$1', [id]);
    if (!st.rows.length) return res.status(404).json({ error: 'Student not found.' });
    const status = req.body.status === 'absent' ? 'absent' : 'present';
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.date || '')) ? req.body.date : null;
    const r = await query(`INSERT INTO test_attendance (student_id,att_date,status,method)
      VALUES ($1,COALESCE($2::date,(now() AT TIME ZONE 'Asia/Karachi')::date),$3,'admin-qr')
      ON CONFLICT (student_id,att_date) DO UPDATE SET status=$3,method='admin-qr'
      RETURNING att_date::text AS att_date,status`, [id, date, status]);
    res.json({ ok: true, student: st.rows[0], attendance: r.rows[0], message: '✔ ' + st.rows[0].name + ' (Class ' + st.rows[0].class + ', Roll ' + st.rows[0].roll + ') — ' + status + ' marked.' });
  } catch (err) { handleError(res, err); }
});

function watchTokenOk(req) {
  const expected = String(process.env.ORDERS_WATCH_TOKEN || '');
  const provided = String((req.query && req.query.token) || (req.body && req.body.token) || '');
  return !!expected && provided.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
}
app.get('/api/watch/test-result-emails', async (req, res) => {
  try {
    if (!watchTokenOk(req)) return res.status(404).json({ error: 'Not found.' });
    await ensureTestTables();
    await query('ALTER TABLE test_result_emails ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ', []);
    const r = await query(`UPDATE test_result_emails SET claimed_at=now()
      WHERE id IN (SELECT id FROM test_result_emails
                   WHERE sent=false AND (claimed_at IS NULL OR claimed_at < now() - interval '10 minutes')
                   ORDER BY created_at ASC LIMIT 100)
        AND sent=false AND (claimed_at IS NULL OR claimed_at < now() - interval '10 minutes')
      RETURNING *`, []);
    res.json({ pending: r.rows });
  } catch (err) { handleError(res, err); }
});
app.post('/api/watch/test-result-emails/sent', async (req, res) => {
  try {
    if (!watchTokenOk(req)) return res.status(404).json({ error: 'Not found.' });
    await ensureTestTables();
    const ids = (Array.isArray(req.body.ids) ? req.body.ids : []).map((x) => parseInt(x)).filter(Boolean);
    if (ids.length) await query('UPDATE test_result_emails SET sent=true, sent_at=now() WHERE id = ANY($1)', [ids]);
    res.json({ ok: true, marked: ids.length });
  } catch (err) { handleError(res, err); }
});
// Monthly attendance report: one queued email + one inbox message per
// student per month. Generating is idempotent (UNIQUE student+month), so
// retries never duplicate the inbox message. Unsent emails stay queued
// and are returned again on later calls until marked sent.
function previousMonthPK() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Karachi', year: 'numeric', month: '2-digit'
  }).formatToParts(new Date());
  let y = parseInt(parts.find((p) => p.type === 'year').value);
  let m = parseInt(parts.find((p) => p.type === 'month').value) - 1;
  if (m === 0) { m = 12; y -= 1; }
  return y + '-' + String(m).padStart(2, '0');
}
app.get('/api/watch/test-monthly-attendance', async (req, res) => {
  try {
    if (!watchTokenOk(req)) return res.status(404).json({ error: 'Not found.' });
    await ensureTestTables();
    await fillAutoAbsent(null).catch(() => {});
    let month = String(req.query.month || '').trim();
    if (!/^\d{4}-\d{2}$/.test(month)) month = previousMonthPK();
    const [yy, mm] = month.split('-').map(Number);
    if (mm < 1 || mm > 12) return res.status(400).json({ error: 'Invalid month.' });
    const monthStart = month + '-01';
    const monthEndDate = new Date(Date.UTC(yy, mm, 0));
    const monthEnd = monthEndDate.toISOString().slice(0, 10);
    const students = await query(
      `SELECT s.id,s.name,s.email,s.class,
              (s.created_at AT TIME ZONE 'Asia/Karachi')::date::text AS created_date
       FROM test_students s ORDER BY s.class,s.name`, []);
    let generated = 0;
    for (const s of students.rows) {
      if (!s.email) continue;
      // Counting starts at the latest of: month start, account creation,
      // and 2026-12-17 (when daily attendance began).
      let start = monthStart;
      if (s.created_date > start) start = s.created_date;
      if ('2026-12-17' > start) start = '2026-12-17';
      if (start > monthEnd) continue;
      const total = Math.round((Date.parse(monthEnd) - Date.parse(start)) / 86400000) + 1;
      const att = await query(
        `SELECT COUNT(*)::int AS present FROM test_attendance
         WHERE student_id=$1 AND status='present' AND att_date>=$2::date AND att_date<=$3::date`,
        [s.id, start, monthEnd]);
      const present = Math.min(att.rows[0].present || 0, total);
      const absent = total - present;
      const percent = total ? Math.round(present * 100 / total) : 0;
      const monthName = new Intl.DateTimeFormat('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' })
        .format(new Date(Date.UTC(yy, mm - 1, 1)));
      const praise = percent >= 90 ? 'بہت خوب! آپ کی حاضری بہترین رہی۔'
        : percent >= 75 ? 'شاباش! حاضری اچھی رہی، اسی طرح جاری رکھیں۔'
        : percent >= 50 ? 'کوشش جاری رکھیں، اگلے مہینے حاضری اور بہتر کریں۔'
        : 'روزانہ حاضری لگانا بہت ضروری ہے، اگلے مہینے باقاعدگی سے حاضری لگائیں۔';
      const subject = 'Pacta test 2027 — ' + monthName + ' Attendance Report';
      const body = 'السلام علیکم ' + s.name + '!\n\n'
        + 'Pacta test 2027 پر آپ کی ' + monthName + ' کی حاضری کی رپورٹ:\n\n'
        + 'حاضر دن: ' + present + '\n'
        + 'غیر حاضر دن: ' + absent + '\n'
        + 'کل دن: ' + total + '\n'
        + 'حاضری: ' + percent + '%\n\n'
        + praise + '\n\n'
        + 'روزانہ حاضری لگائیں اور ٹیسٹ دیتے رہیں:\nhttps://online-test-pacta.vercel.app/';
      const ins = await query(
        `INSERT INTO test_monthly_attendance_emails
           (student_id,month,name,email,class,present_days,absent_days,total_days,percent,subject,body,inbox_sent)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,true)
         ON CONFLICT (student_id,month) DO NOTHING RETURNING id`,
        [s.id, month, s.name, s.email, s.class, present, absent, total, percent, subject, body]);
      if (ins.rows.length) {
        generated += 1;
        await notifyStudent(s.id, 'attendance',
          '✔ Monthly Attendance: ' + present + ' Present, ' + absent + ' Absent (' + percent + '%)',
          monthName + ' — Present: ' + present + ' days, Absent: ' + absent + ' days, Total: ' + total + ' days. ' + praise);
      }
    }
    const pending = await query(
      'SELECT * FROM test_monthly_attendance_emails WHERE sent=false ORDER BY month ASC,id ASC LIMIT 500', []);
    res.json({ ok: true, month, generated, pending: pending.rows });
  } catch (err) { handleError(res, err); }
});
app.post('/api/watch/test-monthly-attendance/sent', async (req, res) => {
  try {
    if (!watchTokenOk(req)) return res.status(404).json({ error: 'Not found.' });
    await ensureTestTables();
    const ids = (Array.isArray(req.body.ids) ? req.body.ids : []).map((x) => parseInt(x)).filter(Boolean);
    if (ids.length) await query(
      'UPDATE test_monthly_attendance_emails SET sent=true, sent_at=now() WHERE id = ANY($1)', [ids]);
    res.json({ ok: true, marked: ids.length });
  } catch (err) { handleError(res, err); }
});
// Daily auto-attendance for the owner's own student account only
// (user asked 2026-12-19: mark present every day at this time and tell me
// daily). Server-side/admin-side marking: no student password is stored
// or used. Token-gated like the other watch endpoints; the email is
// hard-coded so this can never mark anyone else present. Past unmarked
// days still become Absent via fillAutoAbsent (today only is Present).
const AUTO_ATTENDANCE_EMAIL = 'epiclaugha@gmail.com';
app.post('/api/watch/test-daily-auto-attendance', async (req, res) => {
  try {
    if (!watchTokenOk(req)) return res.status(404).json({ error: 'Not found.' });
    await ensureTestTables();
    const st = await query(
      'SELECT id,name,class,roll FROM test_students WHERE lower(email)=$1', [AUTO_ATTENDANCE_EMAIL]);
    if (!st.rows.length) return res.status(404).json({ ok: false, error: 'Student account not found.' });
    const id = st.rows[0].id;
    await fillAutoAbsent(id).catch(() => {});
    const before = await query(
      `SELECT status FROM test_attendance
       WHERE student_id=$1 AND att_date=(now() AT TIME ZONE 'Asia/Karachi')::date`, [id]);
    const alreadyPresent = !!(before.rows.length && before.rows[0].status === 'present');
    const r = await query(`INSERT INTO test_attendance (student_id,att_date,status,method)
      VALUES ($1,(now() AT TIME ZONE 'Asia/Karachi')::date,'present','auto-daily')
      ON CONFLICT (student_id,att_date) DO UPDATE
        SET status='present',
            method=CASE WHEN test_attendance.status='present' THEN test_attendance.method ELSE 'auto-daily' END
      RETURNING att_date::text AS att_date,status,method`, [id]);
    res.json({ ok: true, already_present: alreadyPresent,
      student: { name: st.rows[0].name, class: st.rows[0].class, roll: st.rows[0].roll },
      attendance: r.rows[0] });
  } catch (err) { handleError(res, err); }
});

// Publish a weekly test entry into weekly_list (owner asked Muse to prepare
// and publish the Class 8 Urdu weekly test 2026-12-19). Token-gated like the
// other watch endpoints. Replaces any entry with the same id; admin can
// delete it later from Admin > Weekly Test. Nothing auto-changes it after.
app.post('/api/watch/test-weekly-publish', async (req, res) => {
  try {
    if (!watchTokenOk(req)) return res.status(404).json({ error: 'Not found.' });
    await ensureTestTables();
    await query("CREATE TABLE IF NOT EXISTS test_questions (key TEXT PRIMARY KEY, value TEXT NOT NULL)", []);
    const entry = req.body && req.body.entry;
    if (!entry || !entry.id || !entry.cls || !entry.subject || !entry.title)
      return res.status(400).json({ error: 'Invalid weekly entry.' });
    const cur = await query("SELECT value FROM test_questions WHERE key='weekly_list'", []);
    let list = [];
    if (cur.rows.length) { try { list = JSON.parse(cur.rows[0].value).list || []; } catch (e) {} }
    list = list.filter((x) => String(x.id) !== String(entry.id));
    list.push(entry);
    const value = JSON.stringify({ list });
    if (value.length > 900000) return res.status(400).json({ error: 'Weekly list too big.' });
    await query("INSERT INTO test_questions (key,value) VALUES ('weekly_list',$1) ON CONFLICT (key) DO UPDATE SET value=$1", [value]);
    res.json({ ok: true, count: list.length, id: entry.id, title: entry.title });
  } catch (err) { handleError(res, err); }
});
// Monthly camera test (user agreed 2026-12-21): camera stays open on the
// student's own device only. No video is sent, recorded or stored anywhere.
// Only start / leave-app / finish events are logged for Admin.
app.post('/api/test-monthly-event', async (req, res) => {
  testCors(req, res);
  try {
    const id = parseInt(req.body.student_id) || 0;
    if (!id || String(req.body.token || '') !== studentToken(id)) return res.status(401).json({ error: 'Login again.' });
    const ev = String(req.body.event || '');
    if (!['start','leave','finish','cancelled'].includes(ev)) return res.status(400).json({ error: 'Bad event.' });
    await ensureTestTables();
    await query('INSERT INTO test_monthly_events (monthly_id,student_id,event,detail) VALUES ($1,$2,$3,$4)',
      [String(req.body.monthly_id || '').slice(0, 40), id, ev, String(req.body.detail || '').slice(0, 200)]);
    res.json({ ok: true });
  } catch (err) { handleError(res, err); }
});
// Admin-only reopen of a cancelled monthly paper (user pick 2026-12-21).
// Clears the server one-open lock and logs 'reopened'; the student page
// then clears its local cancel lock. Students cannot call this.
app.post('/api/test-admin/monthly-reopen', async (req, res) => {
  if (!(await requireTestAdmin(req, res))) return;
  try {
    await ensureTestTables();
    const sid = parseInt(req.body.student_id) || 0;
    const mid = String(req.body.monthly_id || '').slice(0, 40);
    if (!sid || !mid) return res.status(400).json({ error: 'Student and monthly test are required.' });
    const st = await query('SELECT id,name FROM test_students WHERE id=$1', [sid]);
    if (!st.rows.length) return res.status(404).json({ error: 'Student not found.' });
    await query('DELETE FROM test_paper_opens WHERE student_id=$1 AND paper_key=$2', [sid, mid.startsWith('weekly:') ? mid : 'monthly:' + mid]);
    await query('INSERT INTO test_monthly_events (monthly_id,student_id,event,detail) VALUES ($1,$2,$3,$4)',
      [mid, sid, 'reopened', 'admin ne paper dobara khola']);
    const isWeekly = mid.startsWith('weekly:');
    await notifyStudent(sid, 'monthly', isWeekly ? '📷 Weekly Test dobara khul gaya hai' : '📷 Monthly Test dobara khul gaya hai',
      'Admin ne aap ka cancelled paper dobara khol diya hai. ' + (isWeekly ? 'Weekly Test' : 'Monthly Test') + ' page par ja kar test dobara dein. Camera khula rahega, video record nahi hogi. https://online-test-pacta.vercel.app/');
    res.json({ ok: true, name: st.rows[0].name });
  } catch (err) { handleError(res, err); }
});
// Student checks own monthly cancel/reopen state (latest of the two wins).
app.post('/api/test-monthly-status', async (req, res) => {
  testCors(req, res);
  try {
    const id = parseInt(req.body.student_id) || 0;
    if (!id || String(req.body.token || '') !== studentToken(id)) return res.status(401).json({ error: 'Login again.' });
    await ensureTestTables();
    const r = await query(
      "SELECT monthly_id,event,created_at FROM test_monthly_events WHERE student_id=$1 AND event IN ('cancelled','reopened','finish') ORDER BY created_at DESC,id DESC LIMIT 200", [id]);
    const out = {};
    for (const x of r.rows) { if (!(x.monthly_id in out)) out[x.monthly_id] = x.event; }
    res.json({ ok: true, status: out });
  } catch (err) { handleError(res, err); }
});
// Monthly test reminder: queues one email + inbox message per student of
// the class when the test starts within the next hour (checked every
// 5 minutes by cron). Sending itself is done by cron ONLY from
// onlinetest2027.28@gmail.com; if that Gmail needs reconnecting the mail
// stays queued here, never sent from any other account.
app.get('/api/watch/test-monthly-reminders', async (req, res) => {
  try {
    if (!watchTokenOk(req)) return res.status(404).json({ error: 'Not found.' });
    await ensureTestTables();
    await query("CREATE TABLE IF NOT EXISTS test_questions (key TEXT PRIMARY KEY, value TEXT NOT NULL)", []);
    const cur = await query("SELECT value FROM test_questions WHERE key='monthly_list'", []);
    let list = [];
    if (cur.rows.length) { try { list = JSON.parse(cur.rows[0].value).list || []; } catch (e) {} }
    // Weekly tests get the SAME automatic reminders (user 2026-12-21):
    // 1 day before + 1 hour before, camera/cheating rules, site link.
    // Weekly entries may only have a date; default time 09:00 PKT.
    const curW = await query("SELECT value FROM test_questions WHERE key='weekly_list'", []);
    if (curW.rows.length) {
      try {
        for (const w of (JSON.parse(curW.rows[0].value).list || [])) {
          const dt = w.datetime || (w.date ? (w.date + 'T' + (w.time || '09:00') + ':00+05:00') : '');
          list.push(Object.assign({}, w, { datetime: dt, _weekly: true }));
        }
      } catch (e) {}
    }
    const now = Date.now(); let queued = 0;
    for (const t of list) {
      const start = Date.parse(t.datetime || '');
      if (!start || now >= start) continue;
      // Two automatic reminders (user 2026-12-21): 1 DAY before and
      // 1 HOUR before. The queue key carries the kind so both can queue.
      const kind = (now >= start - 3600000) ? '1hour'
        : (now >= start - 86400000) ? '1day' : null;
      if (!kind) continue;
      const students = await query('SELECT id,name,email,class FROM test_students WHERE class=$1', [String(t.cls || '')]);
      for (const s of students.rows) {
        if (!s.email) continue;
        const when = new Date(start).toLocaleString('en-GB', { timeZone: 'Asia/Karachi' });
        const chapter = String(t.chapterName || (t.chapterIdx != null ? ('Chapter ' + (Number(t.chapterIdx) + 1)) : ''));
        const kindName = t._weekly ? 'ہفتہ وار ٹیسٹ' : 'منتھلی ٹیسٹ';
        const subject = kind === '1day'
          ? 'Pacta test 2027 — کل ' + kindName + ' ہے: ' + String(t.title || kindName)
          : 'Pacta test 2027 — ایک گھنٹے بعد ' + kindName + ' ہے: ' + String(t.title || kindName);
        const body = 'السلام علیکم ' + s.name + '!\n\n'
          + (kind === '1day' ? 'کل آپ کا ' + kindName + ' ہے۔\n' : 'ایک گھنٹے بعد آپ کا ' + kindName + ' ہے۔\n')
          + 'Class ' + t.cls + ' — کتاب: ' + String(t.subject || '') + (chapter ? ' — چیپٹر: ' + chapter : '') + ' — ' + String(t.title || '') + '\n'
          + 'تاریخ اور وقت: ' + when + ' (Pakistan time)\n\n'
          + 'ٹیسٹ کیمرے کے سامنے ہوگا۔ کیمرہ کھلا رہے گا، ویڈیو ریکارڈ نہیں ہوگی۔\n'
          + 'کسی قسم کی نقل کرنا منع ہے۔ ٹیسٹ چھوڑ کر دوسری ایپ کھولنے پر پیپر فوراً کینسل ہو جائے گا اور دوبارہ نہیں کھلے گا۔\n\n'
          + 'ٹیسٹ یہاں دیں:\nhttps://online-test-pacta.vercel.app/';
        const ins = await query(
          `INSERT INTO test_monthly_reminder_emails (monthly_id,student_id,name,email,class,subject,body)
           VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (monthly_id,student_id) DO NOTHING RETURNING id`,
          [(t._weekly ? 'weekly:' : '') + String(t.id) + ':' + kind, s.id, s.name, s.email, String(t.cls || ''), subject, body]);
        if (ins.rows.length) {
          queued += 1;
          await notifyStudent(s.id, 'monthly',
            kind === '1day'
              ? '📷 کل ' + kindName + ' ہے — ' + String(t.title || '')
              : '📷 ایک گھنٹے بعد ' + kindName + ' ہے — ' + String(t.title || ''),
            'Class ' + t.cls + ' — کتاب: ' + String(t.subject || '') + (chapter ? ' — چیپٹر: ' + chapter : '')
            + '۔ تاریخ اور وقت: ' + when + ' (Pakistan time)۔ ٹیسٹ کیمرے کے سامنے ہوگا، کیمرہ کھلا رکھنا ضروری ہے، ویڈیو ریکارڈ نہیں ہوگی۔ کسی قسم کی نقل کرنا منع ہے۔ ٹیسٹ چھوڑ کر دوسری ایپ کھولنے پر پیپر فوراً کینسل ہو جائے گا اور دوبارہ نہیں کھلے گا۔ https://online-test-pacta.vercel.app/');
        }
      }
    }
    const pending = await query('SELECT * FROM test_monthly_reminder_emails WHERE sent=false ORDER BY id ASC LIMIT 200', []);
    res.json({ ok: true, queued, pending: pending.rows });
  } catch (err) { handleError(res, err); }
});
app.post('/api/watch/test-monthly-reminders/sent', async (req, res) => {
  try {
    if (!watchTokenOk(req)) return res.status(404).json({ error: 'Not found.' });
    await ensureTestTables();
    const ids = (Array.isArray(req.body.ids) ? req.body.ids : []).map((x) => parseInt(x)).filter(Boolean);
    if (ids.length) await query('UPDATE test_monthly_reminder_emails SET sent=true, sent_at=now() WHERE id = ANY($1)', [ids]);
    res.json({ ok: true, marked: ids.length });
  } catch (err) { handleError(res, err); }
});
app.get('/api/test-settings', async (req, res) => {
  testCors(req, res);
  try {
    await ensureTestTables();
    const r = await query('SELECT key,value FROM test_settings', []);
    const out = {}; r.rows.forEach((x) => { out[x.key] = x.value; });
    res.json({ settings: out });
  } catch (err) { handleError(res, err); }
});
app.post('/api/test-admin-login', async (req, res) => {
  testCors(req, res);
  try {
    await ensureTestTables();
    const email = String(req.body.email || '').trim().toLowerCase();
    const password = String(req.body.password || '');
    const emailHash = crypto.createHash('sha256').update(email).digest('hex');
    if (emailHash !== TEST_ADMIN_EMAIL_HASH) return res.status(401).json({ error: 'This admin area is restricted to the owner email.' });
    const r = await query('SELECT pass_hash FROM test_admin WHERE id=1', []);
    if (!r.rows.length) {
      if (password.length < 8) return res.status(400).json({ error: 'First setup: choose an admin password of at least 8 characters.', setup: true });
      const hash = await bcrypt.hash(password, 10);
      await query('INSERT INTO test_admin (id,pass_hash) VALUES (1,$1)', [hash]);
      return res.json({ ok: true, token: adminToken(), setup: true, message: 'Admin password set. Keep it safe.' });
    }
    if (!(await bcrypt.compare(password, r.rows[0].pass_hash))) return res.status(401).json({ error: 'Admin password is wrong.' });
    res.json({ ok: true, token: adminToken() });
  } catch (err) { handleError(res, err); }
});
app.get('/api/test-admin/data', async (req, res) => {
  if (!(await requireTestAdmin(req, res))) return;
  try {
    const students = await query('SELECT id,name,class,school,roll,email,phone,gender,address,picture,created_at FROM test_students ORDER BY class,name', []);
    const records = await query('SELECT * FROM test_records ORDER BY created_at DESC LIMIT 500', []);
    const reminders = await query("SELECT id,name,phone,message,created_at FROM contact_messages WHERE store='test-reminder' ORDER BY created_at DESC LIMIT 500", []).catch(() => ({ rows: [] }));
    const settings = await query('SELECT key,value FROM test_settings', []);
    const resultEmails = await query('SELECT * FROM test_result_emails ORDER BY created_at DESC LIMIT 500', []).catch(() => ({ rows: [] }));
    await ensureTestTables().catch(() => {});
    await fillAutoAbsent(null).catch(() => {});
    const monthlyEvents = await query("SELECT e.id,e.monthly_id,e.student_id,e.event,e.detail,e.created_at,s.name,s.class,s.roll FROM test_monthly_events e LEFT JOIN test_students s ON s.id=e.student_id ORDER BY e.created_at DESC LIMIT 500", []).catch(() => ({ rows: [] }));
    const monthlyReminders = await query("SELECT monthly_id,class,sent,created_at FROM test_monthly_reminder_emails ORDER BY id DESC LIMIT 500", []).catch(() => ({ rows: [] }));
    const attendance = await query("SELECT a.student_id,a.att_date::text AS att_date,a.status,a.method,s.name,s.class,s.roll FROM test_attendance a LEFT JOIN test_students s ON s.id=a.student_id ORDER BY a.att_date DESC,a.id DESC LIMIT 1000", []).catch(() => ({ rows: [] }));
    res.json({ students: students.rows.map((x) => Object.assign({}, x, { card_code: cardCode(x.id) })), records: records.rows, reminders: reminders.rows, settings: settings.rows, result_emails: resultEmails.rows, attendance: attendance.rows, monthly_events: monthlyEvents.rows, monthly_reminders: monthlyReminders.rows });
  } catch (err) { handleError(res, err); }
});
app.post('/api/test-admin/student', async (req, res) => {
  if (!(await requireTestAdmin(req, res))) return;
  try {
    const b = req.body;
    if (b.id) {
      await query('UPDATE test_students SET name=$1,class=$2,school=$3,roll=$4,email=$5,phone=$6 WHERE id=$7',
        [b.name, b.class, b.school, b.roll, String(b.email || '').toLowerCase(), b.phone, b.id]);
    } else {
      if(String(b.password||'').length<6) return res.status(400).json({error:'Student password at least 6 characters.'});
      const hash = await bcrypt.hash(String(b.password), 10);
      await query('INSERT INTO test_students (name,class,school,roll,email,phone,pass_hash) VALUES ($1,$2,$3,$4,$5,$6,$7)',
        [b.name, b.class, b.school, b.roll, String(b.email || '').toLowerCase(), b.phone, hash]);
    }
    res.json({ ok: true });
  } catch (err) { handleError(res, err); }
});
app.delete('/api/test-admin/student/:id', async (req, res) => {
  if (!(await requireTestAdmin(req, res))) return;
  try { await query('DELETE FROM test_students WHERE id=$1', [req.params.id]); res.json({ ok: true }); }
  catch (err) { handleError(res, err); }
});
app.delete('/api/test-admin/record/:id', async (req, res) => {
  if (!(await requireTestAdmin(req, res))) return;
  try { await query('DELETE FROM test_records WHERE id=$1', [req.params.id]); res.json({ ok: true }); }
  catch (err) { handleError(res, err); }
});
app.post('/api/test-admin/setting', async (req, res) => {
  if (!(await requireTestAdmin(req, res))) return;
  try {
    await query('INSERT INTO test_settings (key,value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=$2',
      [String(req.body.key || '').slice(0, 60), String(req.body.value || '').slice(0, 2000)]);
    res.json({ ok: true });
  } catch (err) { handleError(res, err); }
});


app.get('/api/test-questions', async (req, res) => {
  testCors(req, res);
  try {
    await ensureTestTables();
    await query("CREATE TABLE IF NOT EXISTS test_questions (key TEXT PRIMARY KEY, value TEXT NOT NULL)", []);
    const r = await query('SELECT key,value FROM test_questions', []);
    const out = {}; r.rows.forEach((x) => { try { out[x.key] = JSON.parse(x.value); } catch (e) {} });
    res.json({ overrides: out });
  } catch (err) { handleError(res, err); }
});
app.post('/api/test-admin/questions', async (req, res) => {
  if (!(await requireTestAdmin(req, res))) return;
  try {
    await query("CREATE TABLE IF NOT EXISTS test_questions (key TEXT PRIMARY KEY, value TEXT NOT NULL)", []);
    const key = String(req.body.key || '').slice(0, 200);
    const value = JSON.stringify(req.body.value || {});
    if (!key || value.length > 100000) return res.status(400).json({ error: 'Invalid questions.' });
    await query('INSERT INTO test_questions (key,value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=$2', [key, value]);
    res.json({ ok: true });
  } catch (err) { handleError(res, err); }
});

app.post('/api/contact', async (req, res) => {
  try {
    const name = String(req.body.name || '').trim().slice(0, 80);
    const phone = String(req.body.phone || '').trim().slice(0, 20);
    const message = String(req.body.message || '').trim().slice(0, 1000);
    if (!name || !message) {
      return res.status(400).json({ error: 'Please enter your name and message.' });
    }
    await ensureContactTable();
    await query(
      'INSERT INTO contact_messages (name, phone, message, store) VALUES ($1, $2, $3, $4)',
      [name, phone, message, 'deals']
    );
    res.json({ ok: true, message: 'Message received. The admin will reply on your phone/WhatsApp.' });
  } catch (err) {
    handleError(res, err);
  }
});

// ---------------------------------------------------------------------------
// Customer Google Sign-In (Google Identity Services ID-token flow)
// ---------------------------------------------------------------------------
// The browser gets a signed ID token from Google; the server verifies the
// RS256 signature against Google's published keys and checks issuer,
// audience and expiry before trusting anything. No client secret is used
// in this flow; the client ID is public by design. It comes from the
// GOOGLE_CLIENT_ID env var when set, otherwise from the admin Settings
// field (google_client_id) so the owner can paste it without a redeploy.
// Signed-in customers are stored in google_users (+ per-store login rows)
// and shown in the admin Users tab. Orders placed while signed in carry
// google_user_id so customers can see "My orders" and admin sees counts.

const GOOGLE_STORE = 'deals';
const GOOGLE_ORDERS_TABLE = 'orders';

const GOOGLE_DDL =
  `CREATE TABLE IF NOT EXISTS google_users (
     id SERIAL PRIMARY KEY,
     google_sub TEXT NOT NULL UNIQUE,
     email TEXT NOT NULL DEFAULT '',
     name TEXT NOT NULL DEFAULT '',
     picture TEXT NOT NULL DEFAULT '',
     created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     last_login_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
   );
   CREATE TABLE IF NOT EXISTS google_user_stores (
     google_user_id INTEGER NOT NULL REFERENCES google_users(id) ON DELETE CASCADE,
     store TEXT NOT NULL,
     first_login_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     last_login_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
     login_count INTEGER NOT NULL DEFAULT 1,
     PRIMARY KEY (google_user_id, store)
   );
   ALTER TABLE orders ADD COLUMN IF NOT EXISTS google_user_id INTEGER`;

let googleTablesPromise = null;
function ensureGoogleTables() {
  if (!googleTablesPromise) {
    googleTablesPromise = dbAvailable()
      ? (async () => {  await query(GOOGLE_DDL, []); })()
          .catch((err) => { googleTablesPromise = null; throw err; })
      : Promise.resolve();
  }
  return googleTablesPromise;
}

async function googleClientId() {
  const fromEnv = String(process.env.GOOGLE_CLIENT_ID || '').trim();
  if (fromEnv) return fromEnv;
  try {
    const settings = await getSettings();
    return String(settings.google_client_id || '').trim();
  } catch (e) { return ''; }
}

let googleJwksCache = { keys: null, at: 0 };
async function googleJwks() {
  if (googleJwksCache.keys && Date.now() - googleJwksCache.at < 60 * 60 * 1000) {
    return googleJwksCache.keys;
  }
  const resp = await fetch('https://www.googleapis.com/oauth2/v3/certs');
  if (!resp.ok) throw new Error('Could not fetch Google keys.');
  const data = await resp.json();
  googleJwksCache = { keys: data.keys || [], at: Date.now() };
  return googleJwksCache.keys;
}

function b64urlToBuffer(s) {
  return Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

async function verifyGoogleIdToken(token, clientId) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new Error('Invalid Google token.');
  const header = JSON.parse(b64urlToBuffer(parts[0]).toString('utf8'));
  const payload = JSON.parse(b64urlToBuffer(parts[1]).toString('utf8'));
  if (header.alg !== 'RS256' || !header.kid) throw new Error('Invalid Google token.');
  const keys = await googleJwks();
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) throw new Error('Google key not found.');
  const publicKey = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const signed = Buffer.from(parts[0] + '.' + parts[1]);
  const signature = b64urlToBuffer(parts[2]);
  const ok = crypto.verify('RSA-SHA256', signed, publicKey, signature);
  if (!ok) throw new Error('Google token signature is not valid.');
  const now = Math.floor(Date.now() / 1000);
  if (!['accounts.google.com', 'https://accounts.google.com'].includes(payload.iss)) {
    throw new Error('Google token issuer is not valid.');
  }
  if (payload.aud !== clientId) throw new Error('Google token was not issued for this store.');
  if (!payload.exp || payload.exp < now) throw new Error('Google token has expired. Please sign in again.');
  if (!payload.sub) throw new Error('Google token has no user id.');
  if (payload.email_verified !== true && payload.email_verified !== 'true') {
    throw new Error('Your Google email is not verified.');
  }
  return payload;
}

function publicGoogleUser(row) {
  return row ? { id: row.id, name: row.name, email: row.email, picture: row.picture } : null;
}

app.get('/api/auth/config', async (req, res) => {
  try {
    const clientId = await googleClientId();
    res.set('Cache-Control', 'no-store');
    res.json({ google_enabled: Boolean(clientId), google_client_id: clientId || null });
  } catch (err) { handleError(res, err); }
});

app.post('/api/auth/google', loginRateLimit, async (req, res) => {
  try {
    const clientId = await googleClientId();
    if (!clientId) {
      return res.status(503).json({ error: 'Google Sign-In is not set up yet on this store.' });
    }
    const credential = String((req.body || {}).credential || '');
    if (!credential) return res.status(400).json({ error: 'Missing Google credential.' });
    let payload;
    try {
      payload = await verifyGoogleIdToken(credential, clientId);
    } catch (err) {
      return res.status(401).json({ error: err.message || 'Google sign-in failed.' });
    }
    await ensureGoogleTables();
    const upsert = await query(
      `INSERT INTO google_users (google_sub, email, name, picture)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (google_sub) DO UPDATE
         SET email = EXCLUDED.email, name = EXCLUDED.name,
             picture = EXCLUDED.picture, last_login_at = NOW()
       RETURNING id, name, email, picture`,
      [String(payload.sub), String(payload.email || '').slice(0, 200),
       String(payload.name || '').slice(0, 120), String(payload.picture || '').slice(0, 500)]
    );
    const user = upsert.rows[0];
    await query(
      `INSERT INTO google_user_stores (google_user_id, store)
       VALUES ($1, $2)
       ON CONFLICT (google_user_id, store) DO UPDATE
         SET last_login_at = NOW(), login_count = google_user_stores.login_count + 1`,
      [user.id, GOOGLE_STORE]
    );
    req.session.googleUserId = user.id;
    req.session.cookie.maxAge = 30 * 24 * 60 * 60 * 1000;
    res.json({ ok: true, user: publicGoogleUser(user) });
  } catch (err) { handleError(res, err); }
});

app.get('/api/auth/me', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const id = req.session && req.session.googleUserId;
    if (!id) return res.json({ user: null });
    await ensureGoogleTables();
    const result = await query('SELECT id, name, email, picture FROM google_users WHERE id = $1', [id]);
    if (result.rows.length === 0) {
      delete req.session.googleUserId;
      return res.json({ user: null });
    }
    res.json({ user: publicGoogleUser(result.rows[0]) });
  } catch (err) { handleError(res, err); }
});

app.post('/api/auth/logout', (req, res) => {
  if (req.session) delete req.session.googleUserId;
  res.json({ ok: true });
});

app.get('/api/auth/my-orders', async (req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const id = req.session && req.session.googleUserId;
    if (!id) return res.status(401).json({ error: 'Please sign in with Google first.' });
    await ensureGoogleTables();
    const result = await query(
      `SELECT order_number, total, payment_method, payment_status, status, created_at
       FROM orders WHERE google_user_id = $1 ORDER BY created_at DESC LIMIT 50`, [id]);
    res.json({ orders: result.rows });
  } catch (err) { handleError(res, err); }
});

// Admin: customers who signed in with Google on this store.
app.get('/api/admin/users', requireAdmin, async (req, res) => {
  try {
    await ensureGoogleTables();
    const q = String(req.query.q || '').trim().toLowerCase();
    const params = [GOOGLE_STORE];
    let searchClause = '';
    if (q) {
      params.push('%' + q + '%');
      searchClause = ' AND (LOWER(u.name) LIKE $2 OR LOWER(u.email) LIKE $2)';
    }
    const result = await query(
      `SELECT u.id, u.name, u.email, u.picture, u.created_at,
              s.first_login_at, s.last_login_at, s.login_count,
              (SELECT COUNT(*)::int FROM ${GOOGLE_ORDERS_TABLE} o WHERE o.google_user_id = u.id) AS order_count
       FROM google_users u
       JOIN google_user_stores s ON s.google_user_id = u.id AND s.store = $1
       WHERE TRUE ${searchClause}
       ORDER BY s.last_login_at DESC LIMIT 500`,
      params
    );
    const clientId = await googleClientId();
    res.json({ users: result.rows, google_enabled: Boolean(clientId) });
  } catch (err) { handleError(res, err); }
});

app.delete('/api/admin/users/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (Number.isNaN(id)) return res.status(400).json({ error: 'Invalid user.' });
    await ensureGoogleTables();
    await query(`UPDATE ${GOOGLE_ORDERS_TABLE} SET google_user_id = NULL WHERE google_user_id = $1`, [id]);
    await query('DELETE FROM google_user_stores WHERE google_user_id = $1 AND store = $2', [id, GOOGLE_STORE]);
    // Remove the account record itself only when it has no other store left.
    await query(
      `DELETE FROM google_users WHERE id = $1
         AND NOT EXISTS (SELECT 1 FROM google_user_stores WHERE google_user_id = $1)`,
      [id]
    );
    res.json({ ok: true });
  } catch (err) { handleError(res, err); }
});

// ---------------------------------------------------------------------------
// Admin: setup, login, TOTP
// ---------------------------------------------------------------------------

app.get('/api/admin/status', async (req, res) => {
  try {
    const count = await query('SELECT COUNT(*)::int AS n FROM admin_users', []);
    // The admin email address is NEVER sent to the browser, so it can never
    // appear on any page. The panel only needs to know whether someone is in.
    res.json({
      has_admin: count.rows[0].n > 0,
      logged_in: Boolean(req.session && req.session.adminId),
      totp_enabled: Boolean(req.session && req.session.totpEnabled),
    });
  } catch (err) {
    handleError(res, err);
  }
});

// Create the FIRST admin account. Only works when no admin exists yet.
// There is no preset password anywhere in this code.
app.post('/api/admin/setup', loginRateLimit, async (req, res) => {
  try {
    // The admin login name is an email address. It is stored in admin_users
    // and is never shown on any page.
    const username = String(req.body.email || req.body.username || '').trim().slice(0, 120);
    const password = String(req.body.password || '');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(username)) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    if (password.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters.' });
    }
    const count = await query('SELECT COUNT(*)::int AS n FROM admin_users', []);
    if (count.rows[0].n > 0) {
      return res.status(403).json({ error: 'An admin account already exists. Please log in.' });
    }
    const hash = await bcrypt.hash(password, 12);
    const created = await query(
      'INSERT INTO admin_users (username, password_hash) VALUES ($1, $2) RETURNING id, username',
      [username, hash]
    );
    req.session.adminId = created.rows[0].id;
    req.session.username = created.rows[0].username;
    req.session.totpEnabled = false;
    res.json({ ok: true, message: 'Admin account created. Please set up the authenticator code next.' });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(400).json({ error: 'That email already has an admin account.' });
    }
    handleError(res, err);
  }
});

app.post('/api/admin/login', loginRateLimit, async (req, res) => {
  try {
    const username = String(req.body.email || req.body.username || '').trim();
    const password = String(req.body.password || '');
    const token = String(req.body.token || '').trim();
    const result = await query(
      'SELECT id, username, password_hash, totp_secret, totp_enabled FROM admin_users WHERE username = $1',
      [username]
    );
    if (result.rows.length === 0) {
      return res.status(401).json({ error: 'Wrong email or password.' });
    }
    const admin = result.rows[0];
    const passwordOk = await bcrypt.compare(password, admin.password_hash);
    if (!passwordOk) {
      return res.status(401).json({ error: 'Wrong email or password.' });
    }
    if (admin.totp_enabled) {
      if (!token) {
        req.session.pendingAdminId = admin.id;
        return res.json({ need_totp: true });
      }
      const verified = speakeasy.totp.verify({
        secret: admin.totp_secret,
        encoding: 'base32',
        token,
        window: 1,
      });
      if (!verified) {
        return res.status(401).json({ error: 'Wrong authenticator code.' });
      }
    }
    req.session.adminId = admin.id;
    req.session.username = admin.username;
    req.session.totpEnabled = Boolean(admin.totp_enabled);
    delete req.session.pendingAdminId;
    res.json({ ok: true, totp_setup_required: !admin.totp_enabled });
  } catch (err) {
    handleError(res, err);
  }
});

app.post('/api/admin/totp-verify', loginRateLimit, async (req, res) => {
  try {
    const token = String(req.body.token || '').trim();
    const pendingId = req.session ? req.session.pendingAdminId : null;
    if (!pendingId) {
      return res.status(400).json({ error: 'Please log in with your password first.' });
    }
    const result = await query(
      'SELECT id, username, totp_secret, totp_enabled FROM admin_users WHERE id = $1',
      [pendingId]
    );
    if (result.rows.length === 0) {
      return res.status(401).json({ error: 'Admin account not found.' });
    }
    const admin = result.rows[0];
    const verified = speakeasy.totp.verify({
      secret: admin.totp_secret,
      encoding: 'base32',
      token,
      window: 1,
    });
    if (!verified) {
      return res.status(401).json({ error: 'Wrong authenticator code.' });
    }
    req.session.adminId = admin.id;
    req.session.username = admin.username;
    req.session.totpEnabled = true;
    delete req.session.pendingAdminId;
    res.json({ ok: true });
  } catch (err) {
    handleError(res, err);
  }
});

// Step 1 of 2FA setup: show the QR code. Only for a logged-in admin.
app.get('/api/admin/totp-setup', requireAdmin, async (req, res) => {
  try {
    const secret = speakeasy.generateSecret({ name: 'Ronaq Deals Admin' });
    // NOTE: the secret name never contains the admin email address.
    req.session.totpTempSecret = secret.base32;
    const qr = await QRCode.toDataURL(secret.otpauth_url);
    res.json({ qr, manual_key: secret.base32 });
  } catch (err) {
    handleError(res, err);
  }
});

// Step 2 of 2FA setup: confirm the first code, then turn 2FA on.
app.post('/api/admin/totp-enable', requireAdmin, async (req, res) => {
  try {
    const token = String(req.body.token || '').trim();
    const tempSecret = req.session ? req.session.totpTempSecret : null;
    if (!tempSecret) {
      return res.status(400).json({ error: 'Please open the QR code step first.' });
    }
    const verified = speakeasy.totp.verify({
      secret: tempSecret,
      encoding: 'base32',
      token,
      window: 1,
    });
    if (!verified) {
      return res.status(401).json({ error: 'Wrong code. Please try the current code from your authenticator app.' });
    }
    await query(
      'UPDATE admin_users SET totp_secret = $1, totp_enabled = TRUE WHERE id = $2',
      [tempSecret, req.session.adminId]
    );
    req.session.totpEnabled = true;
    delete req.session.totpTempSecret;
    res.json({ ok: true, message: 'Two-factor authentication is now on.' });
  } catch (err) {
    handleError(res, err);
  }
});

app.post('/api/admin/logout', (req, res) => {
  req.session.destroy(() => {
    res.clearCookie('ronaq_admin');
    res.json({ ok: true });
  });
});

// Seed the store data from the admin panel (Vercel has no server shell, so
// `npm run seed` cannot be run there). Admin-only: requires a logged-in
// admin session, exactly like every other admin API. Runs the same
// idempotent upsert as `npm run seed` and returns the counts, so the admin
// can fill a fresh database from the panel itself.
app.post('/api/admin/seed', requireAdmin, async (req, res) => {
  try {
    const counts = await seedDatabase(pool);
    res.json({ ok: true, ...counts });
  } catch (err) {
    handleError(res, err);
  }
});

// ---------------------------------------------------------------------------
// Admin API: orders
// ---------------------------------------------------------------------------

// Admin stats: how many people came (visits) and how many tapped WhatsApp.
app.get('/api/admin/stats', requireAdmin, async (req, res) => {
  try {
    await ensureStatsTables();
    const visits = await query('SELECT COUNT(*)::int AS n FROM page_visits WHERE store = $1', ['deals']);
    const taps = await query('SELECT COUNT(*)::int AS n FROM whatsapp_clicks WHERE store = $1', ['deals']);
    res.json({ visitors: visits.rows[0].n, whatsapp_clicks: taps.rows[0].n });
  } catch (err) {
    handleError(res, err);
  }
});

app.get('/api/admin/orders', requireAdmin, async (req, res) => {
  try {
    const status = String(req.query.status || '').trim();
    const clauses = [];
    const params = [];
    if (ORDER_STATUSES.includes(status)) {
      params.push(status);
      clauses.push('o.status = $' + params.length);
    }
    const where = clauses.length ? 'WHERE ' + clauses.join(' AND ') : '';
    const result = await query(
      `SELECT o.id, o.order_number, o.customer_name, o.phone, o.address, o.city, o.notes,
              o.items_total, o.delivery_fee, o.discount, o.total, o.payment_method,
              o.payment_status, o.status, o.coupon_code, o.created_at,
              COALESCE(json_agg(json_build_object('name', i.product_name, 'price', i.price, 'quantity', i.quantity)
                ORDER BY i.id) FILTER (WHERE i.id IS NOT NULL), '[]') AS items
       FROM orders o
       LEFT JOIN order_items i ON i.order_id = o.id
       ${where}
       GROUP BY o.id ORDER BY o.created_at DESC LIMIT 200`,
      params
    );
    res.json({ orders: result.rows });
  } catch (err) {
    handleError(res, err);
  }
});

app.put('/api/admin/orders/:id', requireAdmin, async (req, res) => {
  if (!dbAvailable()) {
    return res.status(503).json({ error: 'Database is not set up yet. Please finish the Supabase + Render setup in the README.' });
  }
  const client = await pool.connect();
  try {
    const id = parseInt(req.params.id, 10);
    const status = String(req.body.status || '');
    const paymentStatus = String(req.body.payment_status || '');
    if (Number.isNaN(id)) return res.status(400).json({ error: 'Invalid order.' });
    if (status && !ORDER_STATUSES.includes(status)) {
      return res.status(400).json({ error: 'Invalid status.' });
    }
    if (paymentStatus && !['Unpaid', 'Paid', 'Refunded'].includes(paymentStatus)) {
      return res.status(400).json({ error: 'Invalid payment status.' });
    }
    await client.query('BEGIN');
    const current = await client.query('SELECT status FROM orders WHERE id = $1 FOR UPDATE', [id]);
    if (current.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Order not found.' });
    }
    // Restock items only when an active order is cancelled for the first time.
    if (status === 'Cancelled' && current.rows[0].status !== 'Cancelled') {
      const items = await client.query(
        'SELECT product_id, quantity FROM order_items WHERE order_id = $1 AND product_id IS NOT NULL',
        [id]
      );
      for (const item of items.rows) {
        await client.query('UPDATE products SET stock = stock + $2 WHERE id = $1', [item.product_id, item.quantity]);
      }
    }
    const sets = ['updated_at = NOW()'];
    const params = [id];
    if (status) {
      params.push(status);
      sets.push('status = $' + params.length);
    }
    if (paymentStatus) {
      params.push(paymentStatus);
      sets.push('payment_status = $' + params.length);
    }
    await client.query('UPDATE orders SET ' + sets.join(', ') + ' WHERE id = $1', params);
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      // ignore
    }
    handleError(res, err);
  } finally {
    client.release();
  }
});

// ---------------------------------------------------------------------------
// Admin API: products
// ---------------------------------------------------------------------------

// Admin can remove a test or spam order. Stock the order took is put
// back on the products first (same idea as the Digital store's delete).
app.delete('/api/admin/orders/:id', requireAdmin, async (req, res) => {
  if (!dbAvailable()) {
    return res.status(503).json({ error: 'Database is not set up yet.' });
  }
  const client = await pool.connect();
  try {
    const id = parseInt(req.params.id, 10);
    if (Number.isNaN(id)) return res.status(400).json({ error: 'Invalid order.' });
    await client.query('BEGIN');
    const items = await client.query('SELECT product_id, quantity FROM order_items WHERE order_id = $1', [id]);
    for (const it of items.rows) {
      await client.query('UPDATE products SET stock = stock + $2 WHERE id = $1', [it.product_id, it.quantity]);
    }
    const result = await client.query('DELETE FROM orders WHERE id = $1', [id]);
    if (result.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Order not found.' });
    }
    await client.query('COMMIT');
    res.json({ ok: true });
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      // ignore - connection may already be released
    }
    handleError(res, err);
  } finally {
    client.release();
  }
});

app.get('/api/admin/products', requireAdmin, async (req, res) => {
  try {
    const result = await query(
      'SELECT id, name, description, price, old_price, tag, category, image, stock, whatsapp_enabled, active, created_at FROM products ORDER BY id ASC',
      []
    );
    const vids = parseVideoMap(await getSettings(), 'item_videos');
    res.json({ products: result.rows.map((r) => ({ ...r, video: vids[String(r.id)] || '' })), categories: await currentCategories() });
  } catch (err) {
    handleError(res, err);
  }
});

const PRODUCT_TAGS = ['', 'best', 'deal', 'featured', 'new', 'special'];

function validateProductInput(body) {
  const name = String(body.name || '').trim().slice(0, 120);
  const description = String(body.description || '').trim().slice(0, 1000);
  const price = parseInt(body.price, 10);
  const category = String(body.category || '').trim();
  const image = String(body.image || '').trim().slice(0, 400000);
  const stock = parseInt(body.stock, 10);
  const active = body.active !== false && body.active !== 'false';
  // WhatsApp button toggle from the admin form: Yes (default) = the product
  // shows a WhatsApp order button on the public store; No = it does not.
  const whatsappEnabled = body.whatsapp_enabled !== false && body.whatsapp_enabled !== 'false' && body.whatsapp_enabled !== 'no';
  const oldPriceRaw = body.old_price === '' || body.old_price == null ? null : parseInt(body.old_price, 10);
  const oldPrice = oldPriceRaw == null ? null : oldPriceRaw;
  const tag = PRODUCT_TAGS.includes(String(body.tag || '').trim()) ? String(body.tag).trim() : '';
  if (!name) return { error: 'Product name is required.' };
  if (Number.isNaN(price) || price < 0) return { error: 'Price must be 0 or more.' };
  if (oldPrice != null && (Number.isNaN(oldPrice) || oldPrice < 0)) {
    return { error: 'Old price must be empty or 0 or more.' };
  }
  if (!category || category.length > 60) return { error: 'Please choose a valid category.' };
  if (Number.isNaN(stock) || stock < 0) return { error: 'Stock must be 0 or more.' };
  return { name, description, price, old_price: oldPrice, tag, category, image, stock, active, whatsapp_enabled: whatsappEnabled };
}

app.post('/api/admin/products', requireAdmin, async (req, res) => {
  try {
    const input = validateProductInput(req.body);
    if (input.error) return res.status(400).json({ error: input.error });
    const result = await query(
      'INSERT INTO products (name, description, price, old_price, tag, category, image, stock, whatsapp_enabled, active) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id',
      [input.name, input.description, input.price, input.old_price, input.tag, input.category, input.image, input.stock, input.whatsapp_enabled, input.active]
    );
    if (typeof req.body.video === 'string') await saveVideoMapEntry('item_videos', result.rows[0].id, req.body.video);
    res.json({ ok: true, id: result.rows[0].id });
  } catch (err) {
    handleError(res, err);
  }
});

app.put('/api/admin/products/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (Number.isNaN(id)) return res.status(400).json({ error: 'Invalid product.' });
    const input = validateProductInput(req.body);
    if (input.error) return res.status(400).json({ error: input.error });
    const result = await query(
      'UPDATE products SET name = $2, description = $3, price = $4, old_price = $5, tag = $6, category = $7, image = $8, stock = $9, whatsapp_enabled = $10, active = $11, updated_at = NOW() WHERE id = $1',
      [id, input.name, input.description, input.price, input.old_price, input.tag, input.category, input.image, input.stock, input.whatsapp_enabled, input.active]
    );
    if (result.rowCount === 0) return res.status(404).json({ error: 'Product not found.' });
    if (typeof req.body.video === 'string') await saveVideoMapEntry('item_videos', id, req.body.video);
    res.json({ ok: true });
  } catch (err) {
    handleError(res, err);
  }
});

app.delete('/api/admin/products/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (Number.isNaN(id)) return res.status(400).json({ error: 'Invalid product.' });
    // Keep order history safe: products in past orders are hidden, not deleted.
    const used = await query('SELECT COUNT(*)::int AS n FROM order_items WHERE product_id = $1', [id]);
    if (used.rows[0].n > 0) {
      await query('UPDATE products SET active = FALSE WHERE id = $1', [id]);
      return res.json({ ok: true, message: 'Product is in past orders, so it was hidden instead of deleted.' });
    }
    await query('DELETE FROM products WHERE id = $1', [id]);
    res.json({ ok: true });
  } catch (err) {
    handleError(res, err);
  }
});

// ---------------------------------------------------------------------------
// Admin API: settings, coupons, reviews, messages
// ---------------------------------------------------------------------------

const EDITABLE_SETTINGS = [...STORE_SETTING_KEYS, 'free_delivery_min', 'delivery_fees', 'delivery_charge', 'google_client_id'];

app.get('/api/admin/settings', requireAdmin, async (req, res) => {
  try {
    const settings = await getSettings();
    const out = {};
    for (const key of EDITABLE_SETTINGS) out[key] = settings[key];
    res.json({ settings: out });
  } catch (err) {
    handleError(res, err);
  }
});

app.put('/api/admin/settings', requireAdmin, async (req, res) => {
  try {
    const problem = await saveSettings(req.body.settings || {}, EDITABLE_SETTINGS);
    if (problem) return res.status(400).json({ error: problem });
    res.json({ ok: true });
  } catch (err) {
    handleError(res, err);
  }
});

app.get('/api/admin/coupons', requireAdmin, async (req, res) => {
  try {
    const result = await query(
      'SELECT id, code, discount_type, discount_value, min_order, active, expires_at FROM coupons ORDER BY id ASC',
      []
    );
    res.json({ coupons: result.rows });
  } catch (err) {
    handleError(res, err);
  }
});

app.post('/api/admin/coupons', requireAdmin, async (req, res) => {
  try {
    const code = String(req.body.code || '').trim().toUpperCase().slice(0, 30);
    const discountType = String(req.body.discount_type || '');
    const discountValue = parseInt(req.body.discount_value, 10);
    const minOrder = parseInt(req.body.min_order, 10) || 0;
    const expiresAt = String(req.body.expires_at || '').trim() || null;
    if (!/^[A-Z0-9]{3,30}$/.test(code)) {
      return res.status(400).json({ error: 'Coupon code must be 3-30 letters/numbers.' });
    }
    if (!['percent', 'fixed'].includes(discountType) || Number.isNaN(discountValue) || discountValue <= 0) {
      return res.status(400).json({ error: 'Invalid discount.' });
    }
    if (discountType === 'percent' && discountValue > 90) {
      return res.status(400).json({ error: 'Percent discount cannot be more than 90.' });
    }
    await query(
      'INSERT INTO coupons (code, discount_type, discount_value, min_order, expires_at) VALUES ($1, $2, $3, $4, $5)',
      [code, discountType, discountValue, minOrder, expiresAt]
    );
    res.json({ ok: true });
  } catch (err) {
    if (err.code === '23505') {
      return res.status(400).json({ error: 'That coupon code already exists.' });
    }
    handleError(res, err);
  }
});

app.delete('/api/admin/coupons/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (Number.isNaN(id)) return res.status(400).json({ error: 'Invalid coupon.' });
    await query('DELETE FROM coupons WHERE id = $1', [id]);
    res.json({ ok: true });
  } catch (err) {
    handleError(res, err);
  }
});

app.get('/api/admin/reviews', requireAdmin, async (req, res) => {
  try {
    const result = await query(
      `SELECT r.id, r.product_id, p.name AS product_name, r.name, r.rating, r.comment, r.approved, r.created_at
       FROM reviews r JOIN products p ON p.id = r.product_id ORDER BY r.created_at DESC LIMIT 200`,
      []
    );
    const rvids = parseVideoMap(await getSettings(), 'review_videos');
    res.json({ reviews: result.rows.map((r) => ({ ...r, video: rvids[String(r.id)] || '' })) });
  } catch (err) {
    handleError(res, err);
  }
});

app.put('/api/admin/reviews/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (Number.isNaN(id)) return res.status(400).json({ error: 'Invalid review.' });
    if (typeof req.body.video === 'string') await saveVideoMapEntry('review_videos', id, req.body.video);
    if (typeof req.body.comment === 'string') {
      await query('UPDATE reviews SET comment = $2 WHERE id = $1', [id, req.body.comment.trim().slice(0, 500)]);
    } else {
      await query('UPDATE reviews SET approved = $2 WHERE id = $1', [id, Boolean(req.body.approved)]);
    }
    res.json({ ok: true });
  } catch (err) {
    handleError(res, err);
  }
});

app.delete('/api/admin/reviews/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (Number.isNaN(id)) return res.status(400).json({ error: 'Invalid review.' });
    await query('DELETE FROM reviews WHERE id = $1', [id]);
    res.json({ ok: true });
  } catch (err) {
    handleError(res, err);
  }
});

app.get('/api/admin/messages', requireAdmin, async (req, res) => {
  try {
    await ensureContactTable();
    const result = await query(
      `SELECT id, name, phone, message, is_read, replied, created_at
       FROM contact_messages WHERE store = $1 ORDER BY created_at DESC LIMIT 200`,
      ['deals']
    );
    res.json({ messages: result.rows });
  } catch (err) {
    handleError(res, err);
  }
});

app.put('/api/admin/messages/:id/read', requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (Number.isNaN(id)) return res.status(400).json({ error: 'Invalid message.' });
    await ensureContactTable();
    await query('UPDATE contact_messages SET is_read = TRUE WHERE id = $1 AND store = $2', [id, 'deals']);
    res.json({ ok: true });
  } catch (err) {
    handleError(res, err);
  }
});

app.put('/api/admin/messages/:id/replied', requireAdmin, async (req, res) => {
  try {
    await ensureContactTable();
    await query('UPDATE contact_messages SET replied = $2, is_read = TRUE WHERE id = $1 AND store = $3',
      [parseInt(req.params.id, 10), req.body.replied !== false, 'deals']);
    res.json({ ok: true });
  } catch (err) {
    handleError(res, err);
  }
});

// ---------------------------------------------------------------------------
// Fallback + error handler
// ---------------------------------------------------------------------------

app.use((req, res) => {
  if (req.path.startsWith('/api/')) {
    return res.status(404).json({ error: 'Not found.' });
  }
  res.status(404).sendFile(path.join(__dirname, 'index.html'));
});

app.use((err, req, res, next) => {
  console.error(err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: 'Something went wrong. Please try again.' });
});

// ---------------------------------------------------------------------------
// First admin from environment variables.
// On startup, if no admin user exists yet and ADMIN_EMAIL + ADMIN_PASSWORD are
// set, create that admin (bcrypt hash, same as the setup form). This runs once
// and never overwrites an existing admin. No password, email or secret is ever
// logged or written to a file; the values come only from the environment.
// ---------------------------------------------------------------------------
async function ensureAdminFromEnv() {
  const email = String(process.env.ADMIN_EMAIL || '').trim();
  const password = String(process.env.ADMIN_PASSWORD || '');
  if (!email || !password) return 'skipped-no-env';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    console.warn('WARNING: ADMIN_EMAIL is not a valid email address. Admin was not created.');
    return 'skipped-bad-email';
  }
  if (password.length < 8) {
    console.warn('WARNING: ADMIN_PASSWORD must be at least 8 characters. Admin was not created.');
    return 'skipped-short-password';
  }
  if (!dbAvailable()) {
    console.warn('WARNING: DATABASE_URL is not set, so the admin account could not be created yet.');
    return 'skipped-no-db';
  }
  try {
    const count = await query('SELECT COUNT(*)::int AS n FROM admin_users', []);
    if (count.rows[0].n > 0) return 'already-exists';
    const hash = await bcrypt.hash(password, 12);
    await query('INSERT INTO admin_users (username, password_hash) VALUES ($1, $2)', [email, hash]);
    console.log('Admin account created from environment (first admin).');
    return 'created';
  } catch (err) {
    console.error('Could not create the admin account from environment:', err.message);
    return 'error';
  }
}

module.exports = app;
module.exports.ensureAdminFromEnv = ensureAdminFromEnv;

app.put('/api/admin/coupons/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const code = String(req.body.code || '').trim().toUpperCase().slice(0, 30);
    const type = req.body.discount_type === 'fixed' ? 'fixed' : 'percent';
    const value = parseInt(req.body.discount_value, 10);
    const minOrder = parseInt(req.body.min_order, 10) || 0;
    const expires = req.body.expires_at || null;
    if (!/^[A-Z0-9_-]{3,30}$/.test(code) || Number.isNaN(value) || value < 1) {
      return res.status(400).json({ error: 'Please give a valid code and discount value.' });
    }
    await query('UPDATE coupons SET code=$2, discount_type=$3, discount_value=$4, min_order=$5, expires_at=$6 WHERE id=$1',
      [id, code, type, value, minOrder, expires]);
    res.json({ ok: true });
  } catch (err) { handleError(res, err); }
});

app.delete('/api/admin/messages/:id', requireAdmin, async (req, res) => {
  try {
    await ensureContactTable();
    await query('DELETE FROM contact_messages WHERE id = $1 AND store = $2', [parseInt(req.params.id, 10), 'deals']);
    res.json({ ok: true });
  } catch (err) { handleError(res, err); }
});
