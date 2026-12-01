/**
 * FIELDLINE — SQLite Database
 * Manages users (Privy + LemonSqueezy) and rate limits.
 */

const Database = require('better-sqlite3');
const path = require('path');

const DB_PATH = path.join(__dirname, 'fieldline.db');
const db = new Database(DB_PATH);

// Enable WAL mode for better concurrent read performance
db.pragma('journal_mode = WAL');

// ─── Schema ──────────────────────────────────────────────────────────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    privy_user_id      TEXT PRIMARY KEY,
    email              TEXT,
    lemon_customer_id  TEXT,
    subscription_status TEXT DEFAULT 'none',
    subscription_id    TEXT,
    created_at         DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at         DATETIME DEFAULT CURRENT_TIMESTAMP
  );

  CREATE TABLE IF NOT EXISTS rate_limits (
    ip_address   TEXT NOT NULL,
    search_date  TEXT NOT NULL,
    search_count INTEGER DEFAULT 0,
    PRIMARY KEY (ip_address, search_date)
  );

  CREATE TABLE IF NOT EXISTS search_logs (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    ip_address      TEXT,
    user_tier       TEXT,
    search_query    TEXT NOT NULL,
    part_number     TEXT,
    product_type    TEXT,
    category        TEXT,
    region          TEXT,
    ai_response     TEXT,
    created_at      DATETIME DEFAULT CURRENT_TIMESTAMP
  );
`);

// ─── Cache + events (added for caching, quote tracking, stats) ───────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS search_cache (
    cache_key   TEXT PRIMARY KEY,
    response    TEXT NOT NULL,
    created_at  INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS events (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    event_type  TEXT NOT NULL,
    region      TEXT,
    branch      TEXT,
    part_number TEXT,
    created_at  DATETIME DEFAULT CURRENT_TIMESTAMP
  );
  CREATE INDEX IF NOT EXISTS idx_search_logs_created ON search_logs(created_at);
  CREATE INDEX IF NOT EXISTS idx_events_created ON events(created_at);
`);
// Older databases: add the cached flag to search_logs if missing
if (!db.prepare("PRAGMA table_info(search_logs)").all().some(c => c.name === 'cached')) {
  db.exec('ALTER TABLE search_logs ADD COLUMN cached INTEGER DEFAULT 0');
}

// ─── Prepared Statements ─────────────────────────────────────────────────────

const getUser = db.prepare('SELECT * FROM users WHERE privy_user_id = ?');

const upsertUser = db.prepare(`
  INSERT INTO users (privy_user_id, email, updated_at)
  VALUES (?, ?, CURRENT_TIMESTAMP)
  ON CONFLICT(privy_user_id) DO UPDATE SET
    email = excluded.email,
    updated_at = CURRENT_TIMESTAMP
`);

const updateSubscription = db.prepare(`
  UPDATE users SET
    subscription_status = ?,
    subscription_id = ?,
    lemon_customer_id = ?,
    updated_at = CURRENT_TIMESTAMP
  WHERE privy_user_id = ?
`);

const getRateLimit = db.prepare(`
  SELECT search_count FROM rate_limits
  WHERE ip_address = ? AND search_date = ?
`);

const upsertRateLimit = db.prepare(`
  INSERT INTO rate_limits (ip_address, search_date, search_count)
  VALUES (?, ?, 1)
  ON CONFLICT(ip_address, search_date) DO UPDATE SET
    search_count = search_count + 1
`);

const insertSearchLog = db.prepare(`
  INSERT INTO search_logs (ip_address, user_tier, search_query, part_number, product_type, category, region, ai_response, cached)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

const getRecentSearches = db.prepare(`
  SELECT id, ip_address, user_tier, search_query, part_number, product_type, category, region, created_at,
         LENGTH(ai_response) as response_size
  FROM search_logs
  ORDER BY created_at DESC
  LIMIT ?
`);

const getSearchLogById = db.prepare(`
  SELECT * FROM search_logs WHERE id = ?
`);

const getCached = db.prepare('SELECT response, created_at FROM search_cache WHERE cache_key = ? AND created_at > ?');
const putCached = db.prepare(`
  INSERT INTO search_cache (cache_key, response, created_at) VALUES (?, ?, ?)
  ON CONFLICT(cache_key) DO UPDATE SET response = excluded.response, created_at = excluded.created_at
`);
const pruneCache = db.prepare('DELETE FROM search_cache WHERE created_at < ?');
const insertEvent = db.prepare('INSERT INTO events (event_type, region, branch, part_number) VALUES (?, ?, ?, ?)');

// ─── Usage stats for the admin dashboard (no IP addresses exposed) ──────────
const q = (sql) => db.prepare(sql);
const statsQueries = {
  totals: q(`SELECT
      COUNT(*) AS all_time,
      SUM(created_at >= datetime('now','-7 days')) AS last_7d,
      SUM(created_at >= datetime('now','start of day')) AS today,
      SUM(cached) AS cached,
      COUNT(DISTINCT ip_address) AS unique_visitors
    FROM search_logs WHERE category IS NOT 'takeoff'`),
  takeoffs: q(`SELECT COUNT(*) AS n FROM search_logs WHERE category = 'takeoff'`),
  quotes: q(`SELECT COUNT(*) AS all_time, SUM(created_at >= datetime('now','-7 days')) AS last_7d FROM events WHERE event_type = 'quote_click'`),
  daily: q(`SELECT date(created_at) AS day, COUNT(*) AS n FROM search_logs
            WHERE created_at >= datetime('now','-30 days') AND category IS NOT 'takeoff' GROUP BY day ORDER BY day`),
  byRegion: q(`SELECT COALESCE(region,'(none)') AS label, COUNT(*) AS n FROM search_logs
               WHERE category IS NOT 'takeoff' GROUP BY label ORDER BY n DESC LIMIT 12`),
  byCategory: q(`SELECT COALESCE(category,'(none)') AS label, COUNT(*) AS n FROM search_logs GROUP BY label ORDER BY n DESC`),
  topParts: q(`SELECT part_number AS label, COUNT(*) AS n FROM search_logs
               WHERE part_number IS NOT NULL AND part_number <> '' GROUP BY lower(part_number) ORDER BY n DESC LIMIT 15`),
  quotesByBranch: q(`SELECT COALESCE(branch,'(unknown)') AS label, COUNT(*) AS n FROM events
                     WHERE event_type = 'quote_click' GROUP BY label ORDER BY n DESC LIMIT 12`),
  recent: q(`SELECT created_at, COALESCE(part_number, search_query) AS query, category, region, cached FROM search_logs
             ORDER BY id DESC LIMIT 25`),
};
function getStats() {
  const S = statsQueries;
  return {
    totals: S.totals.get(),
    takeoffs: S.takeoffs.get().n,
    quotes: S.quotes.get(),
    daily: S.daily.all(),
    byRegion: S.byRegion.all(),
    byCategory: S.byCategory.all(),
    topParts: S.topParts.all(),
    quotesByBranch: S.quotesByBranch.all(),
    recent: S.recent.all().map(r => ({ ...r, query: String(r.query || '').slice(0, 120) })),
  };
}

// ─── Exports ─────────────────────────────────────────────────────────────────
module.exports = {
  db,
  getUser,
  upsertUser,
  updateSubscription,
  getRateLimit,
  upsertRateLimit,
  insertSearchLog,
  getRecentSearches,
  getSearchLogById,
  getCached,
  putCached,
  pruneCache,
  insertEvent,
  getStats,
};
