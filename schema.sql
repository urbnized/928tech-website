-- Cloudflare D1 Schema for 928Tech QR Code Manager & Analytics

CREATE TABLE IF NOT EXISTS qr_codes (
  id TEXT PRIMARY KEY,
  slug TEXT UNIQUE NOT NULL,
  label TEXT NOT NULL,
  project TEXT NOT NULL DEFAULT 'General',
  promotion TEXT NOT NULL DEFAULT '',
  target_url TEXT NOT NULL,
  utm_source TEXT NOT NULL DEFAULT 'qr',
  utm_medium TEXT NOT NULL DEFAULT 'print',
  utm_campaign TEXT NOT NULL DEFAULT '',
  fg_color TEXT NOT NULL DEFAULT '#040914',
  bg_color TEXT NOT NULL DEFAULT '#ffffff',
  is_active INTEGER NOT NULL DEFAULT 1,
  scan_count INTEGER NOT NULL DEFAULT 0,
  last_scanned_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS qr_scans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  qr_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  scanned_at TEXT NOT NULL,
  country TEXT NOT NULL DEFAULT 'Unknown',
  region TEXT NOT NULL DEFAULT '',
  city TEXT NOT NULL DEFAULT '',
  device_type TEXT NOT NULL DEFAULT 'unknown',
  os TEXT NOT NULL DEFAULT 'Unknown',
  browser TEXT NOT NULL DEFAULT 'Unknown',
  referer TEXT NOT NULL DEFAULT '',
  FOREIGN KEY (qr_id) REFERENCES qr_codes(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_qr_codes_slug ON qr_codes(slug);
CREATE INDEX IF NOT EXISTS idx_qr_codes_project ON qr_codes(project);
CREATE INDEX IF NOT EXISTS idx_qr_scans_qr_id ON qr_scans(qr_id);
CREATE INDEX IF NOT EXISTS idx_qr_scans_scanned_at ON qr_scans(scanned_at);
