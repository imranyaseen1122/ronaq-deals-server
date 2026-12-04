-- Admin stats counters (2026-12-04): how many people came (page_visits)
-- and how many tapped WhatsApp (whatsapp_clicks). Created automatically
-- by the app itself on first use (ensureStatsTables); this file is the
-- record. Shared DB: the store column is 'deals' or 'digital'.
CREATE TABLE IF NOT EXISTS page_visits (
  id SERIAL PRIMARY KEY,
  store TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS whatsapp_clicks (
  id SERIAL PRIMARY KEY,
  store TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'store',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
