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
// Older databases: add newer columns to search_logs if missing
function addColumn(table, col, def) {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === col)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
  }
}
addColumn('search_logs', 'cached', 'INTEGER DEFAULT 0');
addColumn('search_logs', 'cache_key', 'TEXT');
addColumn('search_logs', 'facts_used', 'INTEGER DEFAULT 0');

// ─── Learning loop: feedback, confirmations, verified knowledge ─────────────
db.exec(`
  CREATE TABLE IF NOT EXISTS feedback (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    search_log_id INTEGER NOT NULL,
    rating        INTEGER NOT NULL,          -- 1 = accurate, -1 = not accurate
    issue         TEXT,                      -- wrong_product | wrong_distributor | bad_contact | missing_info | other
    correction    TEXT,                      -- what the user says is correct
    ip_address    TEXT,
    status        TEXT DEFAULT 'open',       -- open | approved | dismissed
    created_at    DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (search_log_id, ip_address)
  );

  -- One row per (part, answer, visitor) thumbs-up; 2+ visitors agreeing becomes a fact
  CREATE TABLE IF NOT EXISTS confirmations (
    part_key     TEXT NOT NULL,
    answer_key   TEXT NOT NULL,
    ip_address   TEXT NOT NULL,
    created_at   DATETIME DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (part_key, answer_key, ip_address)
  );

  -- Verified knowledge injected into future searches
  CREATE TABLE IF NOT EXISTS knowledge (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    scope       TEXT NOT NULL,               -- part | manufacturer | global
    match_key   TEXT,                        -- normalized part number or manufacturer name (null for global)
    fact        TEXT NOT NULL,
    source      TEXT NOT NULL,               -- staff | feedback | confirmed
    feedback_id INTEGER,
    active      INTEGER DEFAULT 1,
    times_used  INTEGER DEFAULT 0,
    created_at  DATETIME DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (scope, match_key, fact)
  );
`);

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
  INSERT INTO search_logs (ip_address, user_tier, search_query, part_number, product_type, category, region, ai_response, cached, cache_key, facts_used)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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

// ─── Learning loop statements ─────────────────────────────────────────────────
const learning = {
  getSearchForFeedback: db.prepare('SELECT id, part_number, search_query, ai_response, cache_key, ip_address FROM search_logs WHERE id = ?'),
  insertFeedback: db.prepare(`
    INSERT INTO feedback (search_log_id, rating, issue, correction, ip_address) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(search_log_id, ip_address) DO UPDATE SET rating = excluded.rating, issue = excluded.issue,
      correction = excluded.correction, status = 'open', created_at = CURRENT_TIMESTAMP`),
  deleteCacheKey: db.prepare('DELETE FROM search_cache WHERE cache_key = ?'),
  insertConfirmation: db.prepare('INSERT OR IGNORE INTO confirmations (part_key, answer_key, ip_address) VALUES (?, ?, ?)'),
  countConfirmations: db.prepare('SELECT COUNT(*) AS n FROM confirmations WHERE part_key = ? AND answer_key = ?'),
  activeFacts: db.prepare('SELECT id, scope, match_key, fact, source FROM knowledge WHERE active = 1'),
  insertFact: db.prepare(`INSERT INTO knowledge (scope, match_key, fact, source, feedback_id) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(scope, match_key, fact) DO UPDATE SET active = 1`),
  deactivateFact: db.prepare('UPDATE knowledge SET active = 0 WHERE id = ?'),
  bumpFactUse: db.prepare('UPDATE knowledge SET times_used = times_used + 1 WHERE id = ?'),
  setFeedbackStatus: db.prepare('UPDATE feedback SET status = ? WHERE id = ?'),
  openFeedback: db.prepare(`
    SELECT f.id, f.rating, f.issue, f.correction, f.created_at, s.part_number, s.search_query, s.region, s.ai_response
    FROM feedback f JOIN search_logs s ON s.id = f.search_log_id
    WHERE f.status = 'open' AND f.rating < 0 ORDER BY f.id DESC LIMIT 50`),
  listFacts: db.prepare('SELECT id, scope, match_key, fact, source, times_used, created_at FROM knowledge WHERE active = 1 ORDER BY id DESC LIMIT 200'),
  learningTotals: db.prepare(`SELECT
      (SELECT COUNT(*) FROM feedback WHERE rating > 0) AS up,
      (SELECT COUNT(*) FROM feedback WHERE rating < 0) AS down,
      (SELECT COUNT(*) FROM feedback WHERE rating < 0 AND status = 'open') AS pending,
      (SELECT COUNT(*) FROM knowledge WHERE active = 1) AS facts,
      (SELECT COUNT(*) FROM search_logs WHERE facts_used > 0) AS searches_with_facts`),
};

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
  learning,
};
