/**
 * FIELDLINE — Backend Proxy Server
 * Keeps your Anthropic API key off the client.
 * Handles auth (Privy), rate limiting, distributor filtering, and LemonSqueezy webhooks.
 * Run: node server.js
 */

require('dotenv').config();
const express  = require('express');
const fetch    = require('node-fetch');
const path     = require('path');
const crypto   = require('crypto');
const { createRemoteJWKSet, jwtVerify } = require('jose');
const { getUser, upsertUser, updateSubscription, getRateLimit, upsertRateLimit, insertSearchLog, getRecentSearches, getSearchLogById, getCached, putCached, pruneCache, insertEvent, getStats, learning } = require('./db');

const app  = express();
const PORT = process.env.PORT || 3000;
const API_KEY = process.env.ANTHROPIC_API_KEY;
const PRIVY_APP_ID = process.env.PRIVY_APP_ID;
const LEMONSQUEEZY_WEBHOOK_SECRET = process.env.LEMONSQUEEZY_WEBHOOK_SECRET;
const LEMONSQUEEZY_STORE_ID = process.env.LEMONSQUEEZY_STORE_ID;
const LEMONSQUEEZY_VARIANT_ID = process.env.LEMONSQUEEZY_VARIANT_ID;

const DAILY_SEARCH_LIMIT = 5;

// Model and limits are fixed on the server — the browser can no longer choose them.
const MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5';
const SEARCH_MAX_TOKENS = 16000;
const TAKEOFF_MAX_TOKENS = 16000;
const WEB_SEARCH_MAX_USES = 8;
const SEARCHES_PER_HOUR = parseInt(process.env.SEARCHES_PER_HOUR, 10) || 30;
const TAKEOFFS_PER_HOUR = parseInt(process.env.TAKEOFFS_PER_HOUR, 10) || 10;
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || '';
const ANTHROPIC_BASE_URL = process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com';
const CACHE_DAYS = parseFloat(process.env.CACHE_DAYS) || 14;   // how long a saved search result is reused

if (!API_KEY) {
  console.error('\n❌  ANTHROPIC_API_KEY is not set. Copy .env.example → .env and add your key.\n');
  process.exit(1);
}

// Privy JWKS for JWT verification
const PRIVY_JWKS = PRIVY_APP_ID
  ? createRemoteJWKSet(new URL(`https://auth.privy.io/api/v1/apps/${PRIVY_APP_ID}/.well-known/jwks.json`))
  : null;

// Westlund locations mapped by region
const WESTLUND_LOCATIONS = {
  // British Columbia
  'BC — Vancouver':     { name: 'Westlund Vancouver (Surrey)', region: 'BC, Canada', phone: '604-882-5972', email: 'Vancouver@WestlundPVF.com', website: 'westlundpvf.com', notes: 'Address: 9714-192 Street, Surrey, BC V4N 4C6' },
  'BC — Maple Ridge':   { name: 'Westlund Maple Ridge', region: 'BC, Canada', phone: '604-882-5972', email: 'insidesales873@westlundpvf.com', website: 'westlundpvf.com', notes: 'Address: 20180 115A Ave, Maple Ridge, BC V2X 0Z4' },
  'BC — Surrey':        { name: 'Westlund Vancouver (Surrey)', region: 'BC, Canada', phone: '604-882-5972', email: 'Vancouver@WestlundPVF.com', website: 'westlundpvf.com', notes: 'Address: 9714-192 Street, Surrey, BC V4N 4C6' },
  'BC — Victoria':      { name: 'Westlund Vancouver Island', region: 'BC, Canada', phone: '250-746-0904', email: 'VancouverIsland@WestlundPVF.com', website: 'westlundpvf.com', notes: 'Address: 3-3107 Henry Road, Chemainus, BC V0R 1K4' },
  'BC — Kelowna':       { name: 'Westlund Kamloops', region: 'BC, Canada', phone: '604-882-5972', email: 'Vancouver@WestlundPVF.com', website: 'westlundpvf.com', notes: 'Serving interior BC — Contact for Kelowna area service' },
  'BC — Prince George': { name: 'Westlund Fort St. John', region: 'BC, Canada', phone: '250-785-6642', email: 'FortStJohn@WestlundPVF.com', website: 'westlundpvf.com', notes: 'Address: 10709 Alaska Road, Fort St. John, BC V1J 5P4 — Serving Northern BC' },

  // Alberta
  'AB — Calgary':       { name: 'Westlund Calgary', region: 'AB, Canada', phone: '403-215-7473', email: 'calgary@westlundpvf.com', website: 'westlundpvf.com', notes: 'Address: Bay 35, 4216-54 Ave SE, Calgary, AB T2C 2E3' },
  'AB — Edmonton':      { name: 'Westlund Edmonton (Nisku)', region: 'AB, Canada', phone: '780-463-7473', email: 'edmontonorders@westlundpvf.com', website: 'westlundpvf.com', notes: 'Address: 1130-34 Ave, Unit 1, Nisku, AB T9E 1K7' },
  'AB — Red Deer':      { name: 'Westlund Calgary', region: 'AB, Canada', phone: '403-215-7473', email: 'calgary@westlundpvf.com', website: 'westlundpvf.com', notes: 'Address: Bay 35, 4216-54 Ave SE, Calgary, AB T2C 2E3 — Serving Central Alberta' },
  'AB — Fort McMurray': { name: 'Westlund Fort McMurray', region: 'AB, Canada', phone: '780-791-7173', email: 'FortMcMurray@WestlundPVF.com', website: 'westlundpvf.com', notes: 'Address: 205 MacDonald Crescent, Fort McMurray, AB T9H 4B3' },

  // Saskatchewan
  'SK — Saskatoon':     { name: 'Westlund Saskatoon', region: 'SK, Canada', phone: '306-652-5545', email: '677sales@WestlundPVF.com', website: 'westlundpvf.com', notes: 'Address: 803 58th Street East, Saskatoon, SK S7K 6X5' },
  'SK — Regina':        { name: 'Westlund Regina', region: 'SK, Canada', phone: '306-569-5249', email: '677sales@WestlundPVF.com', website: 'westlundpvf.com', notes: 'Address: 117 Hodsman Road, Regina, SK S4N 5W5' },

  // Manitoba
  'MB — Winnipeg':      { name: 'Westlund Winnipeg', region: 'MB, Canada', phone: '204-925-8444', email: 'winnipeg@westlundpvf.com', website: 'westlundpvf.com', notes: 'Serving Manitoba' },
  'MB — Brandon':       { name: 'Westlund Winnipeg', region: 'MB, Canada', phone: '204-925-8444', email: 'winnipeg@westlundpvf.com', website: 'westlundpvf.com', notes: 'Serving Manitoba — Nearest branch in Winnipeg' },

  // Ontario
  'ON — Toronto':       { name: 'Westlund Toronto', region: 'ON, Canada', phone: '905-624-4575', email: 'toronto@westlundpvf.com', website: 'westlundpvf.com', notes: 'Address: 5188A Everest Drive, Mississauga, ON L4W 2R4' },
  'ON — Ottawa':        { name: 'Westlund Toronto', region: 'ON, Canada', phone: '905-624-4575', email: 'toronto@westlundpvf.com', website: 'westlundpvf.com', notes: 'Serving Eastern Ontario — Contact Toronto branch' },
  'ON — Hamilton':      { name: 'Westlund Niagara', region: 'ON, Canada', phone: '905-682-9044', email: 'niagara@westlundpvf.com', website: 'westlundpvf.com', notes: 'Address: 70 Provincial Street, Welland, ON L3B 5W7' },
  'ON — London':        { name: 'Westlund Toronto', region: 'ON, Canada', phone: '905-624-4575', email: 'toronto@westlundpvf.com', website: 'westlundpvf.com', notes: 'Serving Southwestern Ontario — Contact Toronto branch' },
  'ON — Sudbury':       { name: 'Westlund Sudbury', region: 'ON, Canada', phone: '705-675-3626', email: 'sudbury@westlundpvf.com', website: 'westlundpvf.com', notes: 'Address: 1367 Kelly Lake Road, Unit 2, Sudbury, ON P3E 5P5' },
  'ON — Thunder Bay':   { name: 'Westlund Sudbury', region: 'ON, Canada', phone: '705-675-3626', email: 'sudbury@westlundpvf.com', website: 'westlundpvf.com', notes: 'Serving Northern Ontario — Nearest branch in Sudbury' },

  // Quebec
  'QC — Montreal':      { name: 'Westlund Toronto', region: 'ON, Canada', phone: '905-624-4575', email: 'toronto@westlundpvf.com', website: 'westlundpvf.com', notes: 'Serving Quebec — Contact Toronto branch' },
  'QC — Quebec City':   { name: 'Westlund Toronto', region: 'ON, Canada', phone: '905-624-4575', email: 'toronto@westlundpvf.com', website: 'westlundpvf.com', notes: 'Serving Quebec — Contact Toronto branch' },

  // Atlantic
  'NB — Saint John':    { name: 'Westlund Saint John', region: 'NB, Canada', phone: '506-652-2233', email: 'RMacPhatter@westlundpvf.com', website: 'westlundpvf.com', notes: 'Address: 1143 Bayside Dr, Saint John, NB E2J 4Y2' },
  'NS — Halifax':       { name: 'Westlund Saint John', region: 'NB, Canada', phone: '506-652-2233', email: 'RMacPhatter@westlundpvf.com', website: 'westlundpvf.com', notes: 'Serving Atlantic Canada — Nearest branch in Saint John, NB' },
  'NL — St. John\'s':   { name: 'Westlund Saint John', region: 'NB, Canada', phone: '506-652-2233', email: 'RMacPhatter@westlundpvf.com', website: 'westlundpvf.com', notes: 'Serving Atlantic Canada — Nearest branch in Saint John, NB' },
  'PE — Charlottetown': { name: 'Westlund Saint John', region: 'NB, Canada', phone: '506-652-2233', email: 'RMacPhatter@westlundpvf.com', website: 'westlundpvf.com', notes: 'Serving Atlantic Canada — Nearest branch in Saint John, NB' },

  // Northern
  'NT — Yellowknife':   { name: 'Westlund Edmonton (Nisku)', region: 'AB, Canada', phone: '780-463-7473', email: 'edmontonorders@westlundpvf.com', website: 'westlundpvf.com', notes: 'Serving Northern Canada from Edmonton/Nisku' },
  'YT — Whitehorse':    { name: 'Westlund Fort St. John', region: 'BC, Canada', phone: '250-785-6642', email: 'FortStJohn@WestlundPVF.com', website: 'westlundpvf.com', notes: 'Serving Yukon from Fort St. John, BC' },
  'NU — Iqaluit':       { name: 'Westlund Edmonton (Nisku)', region: 'AB, Canada', phone: '780-463-7473', email: 'edmontonorders@westlundpvf.com', website: 'westlundpvf.com', notes: 'Serving Northern Canada from Edmonton/Nisku' },
};

// Default fallback
const DEFAULT_WESTLUND = { name: 'Westlund Maple Ridge', region: 'BC, Canada', phone: '604-882-5972', email: 'insidesales873@westlundpvf.com', website: 'westlundpvf.com', notes: 'Address: 20180 115A Ave, Maple Ridge, BC V2X 0Z4' };

function getWestlundForRegion(region) {
  const loc = WESTLUND_LOCATIONS[region] || DEFAULT_WESTLUND;
  return { type: 'Authorized Distributor', ...loc };
}

// ─── Middleware ───────────────────────────────────────────────────────────────
app.set('trust proxy', 'loopback'); // Caddy runs on the same box — use the real client IP

// LemonSqueezy webhook needs raw body for HMAC verification — register BEFORE express.json()
app.post('/api/webhooks/lemonsqueezy', express.raw({ type: 'application/json' }), (req, res) => {
  if (!LEMONSQUEEZY_WEBHOOK_SECRET) {
    return res.status(500).json({ error: 'Webhook secret not configured' });
  }

  // Verify signature
  const signature = req.headers['x-signature'];
  if (!signature) {
    return res.status(401).json({ error: 'Missing signature' });
  }

  const hmac = crypto.createHmac('sha256', LEMONSQUEEZY_WEBHOOK_SECRET);
  hmac.update(req.body);
  const digest = hmac.digest('hex');

  if (!crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(digest))) {
    return res.status(401).json({ error: 'Invalid signature' });
  }

  let payload;
  try {
    payload = JSON.parse(req.body.toString());
  } catch {
    return res.status(400).json({ error: 'Invalid JSON' });
  }

  const eventName = payload.meta?.event_name;
  const privyUserId = payload.meta?.custom_data?.privy_user_id;
  const attrs = payload.data?.attributes;

  if (!privyUserId) {
    console.warn('LemonSqueezy webhook missing privy_user_id in custom_data');
    return res.status(200).json({ received: true }); // Don't retry
  }

  const subscriptionId = payload.data?.id?.toString() || null;
  const customerId = attrs?.customer_id?.toString() || null;

  switch (eventName) {
    case 'subscription_created':
    case 'subscription_updated':
    case 'subscription_resumed': {
      const status = attrs?.status; // active, paused, cancelled, expired, etc.
      updateSubscription.run(status, subscriptionId, customerId, privyUserId);
      console.log(`✅ Subscription ${eventName}: user=${privyUserId} status=${status}`);
      break;
    }
    case 'subscription_cancelled':
    case 'subscription_expired': {
      updateSubscription.run(eventName.replace('subscription_', ''), subscriptionId, customerId, privyUserId);
      console.log(`⚠ Subscription ${eventName}: user=${privyUserId}`);
      break;
    }
    default:
      console.log(`ℹ LemonSqueezy event: ${eventName}`);
  }

  return res.status(200).json({ received: true });
});

const jsonSmall = express.json({ limit: '15mb' });  // search (incl. one nameplate photo)
const jsonLarge = express.json({ limit: '50mb' });  // drawing takeoffs (multi-page PDFs)
app.use(express.static(path.join(__dirname, 'public')));

// ─── Auth Middleware ──────────────────────────────────────────────────────────
async function resolveUser(req, res, next) {
  req.userTier = 'trial';
  req.privyUserId = null;
  req.userEmail = null;

  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ') || !PRIVY_JWKS) {
    return next();
  }

  const token = authHeader.slice(7);
  try {
    const { payload } = await jwtVerify(token, PRIVY_JWKS, {
      issuer: 'privy.io',
      audience: PRIVY_APP_ID,
    });

    req.privyUserId = payload.sub;

    // Look up user in DB
    const user = getUser.get(payload.sub);
    if (user) {
      req.userEmail = user.email;
      if (user.subscription_status === 'active') {
        req.userTier = 'paid';
      }
    }
  } catch (err) {
    // Invalid token — treat as trial
    console.warn('JWT verification failed:', err.message);
  }

  next();
}

// ─── Rate limiting (per IP, rolling 1-hour window, in memory) ────────────────
const hits = new Map(); // key -> array of timestamps
function rateLimit(bucket, perHour) {
  return (req, res, next) => {
    const key = `${bucket}:${req.ip}`;
    const now = Date.now();
    const recent = (hits.get(key) || []).filter(t => now - t < 3600_000);
    if (recent.length >= perHour) {
      const retryMin = Math.ceil((3600_000 - (now - recent[0])) / 60000);
      return res.status(429).json({ error: `Search limit reached. Please try again in about ${retryMin} minute(s).` });
    }
    recent.push(now);
    hits.set(key, recent);
    req.searchesRemaining = perHour - recent.length;
    next();
  };
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of hits) if (!v.some(t => now - t < 3600_000)) hits.delete(k);
}, 600_000).unref();

// ─── Admin auth ──────────────────────────────────────────────────────────────
function requireAdmin(req, res, next) {
  if (!ADMIN_TOKEN) return res.status(404).json({ error: 'Not found' }); // disabled unless configured
  const given = req.get('x-admin-token') || '';
  const a = Buffer.from(given), b = Buffer.from(ADMIN_TOKEN);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

// ─── Input validation helpers ────────────────────────────────────────────────
const IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const DOC_TYPES = new Set([...IMAGE_TYPES, 'application/pdf']);
const BASE64_RE = /^[A-Za-z0-9+/=\s]+$/;

function str(v, max) {
  if (v == null) return '';
  if (typeof v !== 'string') throw new Error('Invalid input');
  const t = v.trim();
  if (t.length > max) throw new Error('Input too long');
  return t;
}
function validRegion(r) {
  const region = str(r, 60);
  if (region && !WESTLUND_LOCATIONS[region]) throw new Error('Unknown region');
  return region;
}
function base64File(f, allowed) {
  if (!f || typeof f !== 'object') throw new Error('Invalid file');
  if (!allowed.has(f.media_type)) throw new Error('Unsupported file type');
  if (typeof f.data !== 'string' || !f.data || !BASE64_RE.test(f.data)) throw new Error('Invalid file data');
  return { type: 'base64', media_type: f.media_type, data: f.data };
}

// ─── Search prompt (built on the server, not in the browser) ─────────────────
const SEARCH_SYSTEM_PROMPT = `You are FIELDLINE, an expert industrial sourcing intelligence system for a supply company specializing in pipes, valves, fittings, flanges, and related industrial components. Your customers are mines, pipelines, refrigeration shops, and construction companies.

When given a part number, model number, nameplate photo, or description, you must perform thorough web research and return a STRUCTURED JSON response (no markdown fences, pure JSON only).

Return this exact JSON structure:
{
  "identified": {
    "manufacturer": "Company name",
    "product_line": "Product line or series name",
    "model": "Exact model/part number confirmed",
    "description": "1-2 sentence description of what this product is",
    "confidence": "high|medium|low"
  },
  "distributors": [
    {
      "name": "Distributor company name",
      "type": "Authorized Distributor|Rep Agent|Direct|Stocking Distributor",
      "region": "Region or territory",
      "phone": "Phone number or null",
      "email": "Email or null",
      "website": "URL or null",
      "notes": "Any useful notes like stocking status, specialties"
    }
  ],
  "manufacturer_contact": {
    "name": "Manufacturer full name",
    "hq_location": "City, State/Country",
    "phone": "Main phone or null",
    "sales_email": "Sales email or null",
    "website": "URL",
    "quote_portal": "URL to quote request portal or null",
    "rep_locator": "URL to rep/distributor locator tool or null",
    "notes": "Any useful notes"
  },
  "specs": [
    { "key": "Spec name", "value": "Spec value" }
  ],
  "documents": [
    { "type": "Datasheet|Install Manual|Drawing|Catalog", "title": "Document title", "url": "URL or null" }
  ],
  "alternates": [
    {
      "manufacturer": "Alt manufacturer",
      "model": "Alt model",
      "notes": "Why this is a valid cross-ref"
    }
  ],
  "sourcing_notes": "2-3 sentences with practical sourcing advice: lead times if known, whether it's a specialty item, any gotchas, stocking vs factory-order status."
}

CRITICAL RULES:
- Use web search aggressively. Search for the part number + "distributor", the manufacturer name + "sales contact", the model + "datasheet PDF", etc.
- Prioritize DISTRIBUTORS first — that's what matters most to this user.
- Never make up phone numbers or emails. If you can't confirm, use null.
- If the part number is ambiguous (multiple manufacturers), list the most likely match and note the ambiguity in sourcing_notes.
- Return ONLY the JSON object. No preamble, no explanation, no markdown.
- OUTPUT SECTIONS IN THIS EXACT ORDER and complete each section fully before starting the next: identified → distributors → manufacturer_contact → specs → documents → alternates → sourcing_notes. This is critical for progressive display.`;

// Turns the form fields the browser sends into the message for Claude.
function buildSearchRequest(body) {
  const mode = body.mode === 'image' ? 'image' : 'text';
  const region = validRegion(body.region);
  const regionLine = region || 'Any';

  if (mode === 'text') {
    const partNumber = str(body.partNumber, 200).replace(/\s+/g, ' ');
    if (!partNumber) throw new Error('Part/model number is required');
    const category = body.category === 'valves' ? 'Valves' : body.category === 'pipe' ? 'Pipe & Fittings' : 'Not specified';
    const productType = str(body.productType, 100);
    const context = str(body.context, 1000);
    let msg = `Find sourcing information for this industrial component:\n\nCategory: ${category}\nPart/Model Number: ${partNumber}`;
    if (productType) msg += `\nProduct Type: ${productType}`;
    if (context) msg += `\nAdditional Context: ${context}`;
    msg += `\nPreferred Region for Distributors: ${regionLine}`;
    msg += `\n\nSearch the web thoroughly. Return the JSON response as specified.`;
    const norm = (v) => v.toLowerCase().replace(/\s+/g, ' ');
    const facts = relevantFacts(`${partNumber} ${productType} ${context}`);
    // New or removed knowledge changes the key, so stale cached answers are skipped automatically
    const cacheKey = crypto.createHash('sha256')
      .update(JSON.stringify([MODEL, category, norm(partNumber), norm(productType), norm(context), region, facts.map(f => f.id)]))
      .digest('hex');
    return { region, cacheKey, facts, log: { query: msg, partNumber, productType, category },
             messages: [{ role: 'user', content: msg }] };
  }

  const image = base64File(body.image, IMAGE_TYPES);
  const notes = str(body.notes, 1000);
  const text = `Read all text and data from this industrial nameplate/tag photo. Extract the model number, manufacturer, part number, serial number, pressure ratings, materials, and any other visible specifications. Then search the web to find distributor contacts, manufacturer info, and spec sheets for this product.${notes ? '\n\nAdditional context: ' + notes : ''}\nPreferred region for distributors: ${regionLine}\n\nReturn the JSON response as specified.`;
  const facts = relevantFacts(notes);
  return { region, cacheKey: null, facts, log: { query: 'Nameplate photo' + (notes ? ': ' + notes : ''), partNumber: null, productType: null, category: 'image' },
           messages: [{ role: 'user', content: [{ type: 'image', source: image }, { type: 'text', text }] }] };
}

// ─── Health check ─────────────────────────────────────────────────────────────
app.get('/health', (_req, res) => res.json({ status: 'ok' }));

// ─── User sync endpoint (called after Privy login) ──────────────────────────
app.post('/api/auth/sync', jsonSmall, resolveUser, (req, res) => {
  const { email } = req.body;

  if (!req.privyUserId) {
    return res.status(401).json({ error: 'Not authenticated' });
  }

  // Upsert user record
  upsertUser.run(req.privyUserId, email || null);

  // Fetch updated user
  const user = getUser.get(req.privyUserId);

  return res.json({
    tier: user?.subscription_status === 'active' ? 'paid' : 'trial',
    subscription_status: user?.subscription_status || 'none',
  });
});

// ─── Checkout URL ────────────────────────────────────────────────────────────
app.get('/api/checkout', resolveUser, (req, res) => {
  if (!req.privyUserId) {
    return res.status(401).json({ error: 'Login required to upgrade' });
  }

  if (!LEMONSQUEEZY_STORE_ID || !LEMONSQUEEZY_VARIANT_ID) {
    return res.status(500).json({ error: 'Payment not configured yet' });
  }

  const user = getUser.get(req.privyUserId);
  const email = user?.email || '';

  const checkoutUrl = `https://${LEMONSQUEEZY_STORE_ID}.lemonsqueezy.com/checkout/buy/${LEMONSQUEEZY_VARIANT_ID}?checkout[custom][privy_user_id]=${encodeURIComponent(req.privyUserId)}&checkout[email]=${encodeURIComponent(email)}`;

  return res.json({ url: checkoutUrl });
});

// Parse Claude's JSON answer (tolerates cite tags, fences, stray newlines)
function parseResult(text) {
  const clean = String(text || '').replace(/<cite[^>]*>|<\/cite>/gi, '').replace(/```json|```/g, '');
  const a = clean.indexOf('{'), b = clean.lastIndexOf('}');
  if (a === -1 || b <= a) return null;
  try { return JSON.parse(clean.slice(a, b + 1).replace(/[\x00-\x1f]/g, ' ')); } catch { return null; }
}
// A result is worth caching only if it parses and identified a product
function looksComplete(text) {
  const parsed = parseResult(text);
  return !!(parsed && parsed.identified && parsed.distributors);
}

// ─── Learning loop: verified knowledge fed into future searches ──────────────
const partKey = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]/g, '');
const textKey = (v) => String(v || '').toLowerCase().replace(/\s+/g, ' ').trim();
const MAX_FACTS_PER_SEARCH = 15;

// Pick the approved facts that apply to this search: exact/overlapping part
// numbers first, then manufacturer-wide facts, then global facts.
function relevantFacts(query) {
  const qPart = partKey(query);
  const qText = textKey(query);
  const part = [], mfr = [], global = [];
  for (const f of learning.activeFacts.all()) {
    if (f.scope === 'global') global.push(f);
    else if (f.scope === 'part' && f.match_key && f.match_key.length >= 3 && qPart &&
             (qPart.includes(f.match_key) || (qPart.length >= 4 && f.match_key.includes(qPart)))) part.push(f);
    else if (f.scope === 'manufacturer' && f.match_key && qText.includes(f.match_key)) mfr.push(f);
  }
  return [...part, ...mfr, ...global].slice(0, MAX_FACTS_PER_SEARCH);
}

function systemPromptWithFacts(facts) {
  if (!facts.length) return SEARCH_SYSTEM_PROMPT;
  const lines = facts.map(f => `- ${f.fact}`).join('\n');
  return `${SEARCH_SYSTEM_PROMPT}

VERIFIED KNOWLEDGE (confirmed by Westlund staff and user feedback on earlier searches):
${lines}

Treat verified knowledge as more reliable than web results. If a web result contradicts it, follow the verified knowledge, and mention the conflict in sourcing_notes. Use it to search faster and more precisely, and never repeat a mistake it corrects.`;
}
setInterval(() => { try { pruneCache.run(Date.now() - CACHE_DAYS * 86400_000); } catch {} }, 6 * 3600_000).unref();

// ─── Usage events (e.g. "Request a quote" clicks) ────────────────────────────
app.post('/api/events', jsonSmall, rateLimit('event', 120), (req, res) => {
  try {
    const type = req.body?.type;
    if (type !== 'quote_click') throw new Error('Unknown event');
    const region = validRegion(req.body.region);
    const branch = (WESTLUND_LOCATIONS[region] || DEFAULT_WESTLUND).name;
    insertEvent.run(type, region || null, branch, str(req.body.part, 200) || null);
    return res.status(204).end();
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

// ─── Feedback on a result (👍 / 👎 + correction) ─────────────────────────────
const ISSUES = new Set(['wrong_product', 'wrong_distributor', 'bad_contact', 'missing_info', 'other']);
app.post('/api/feedback', jsonSmall, rateLimit('feedback', 60), (req, res) => {
  try {
    const b = req.body || {};
    const searchId = parseInt(b.search_id, 10);
    const rating = b.rating === 1 ? 1 : b.rating === -1 ? -1 : 0;
    if (!searchId || !rating) throw new Error('Invalid feedback');
    const issue = rating < 0 && ISSUES.has(b.issue) ? b.issue : null;
    const correction = rating < 0 ? str(b.correction, 1000) : '';
    const search = learning.getSearchForFeedback.get(searchId);
    if (!search) throw new Error('Search not found');
    const ip = req.ip || 'unknown';

    learning.insertFeedback.run(searchId, rating, issue, correction || null, ip);

    if (rating < 0 && search.cache_key) {
      // Don't keep serving an answer someone flagged as wrong
      learning.deleteCacheKey.run(search.cache_key);
    }

    if (rating > 0 && search.part_number) {
      // Two different visitors confirming the same answer becomes verified knowledge
      const id = parseResult(search.ai_response)?.identified;
      if (id?.manufacturer && id?.model) {
        const pk = partKey(search.part_number);
        const ak = `${textKey(id.manufacturer)}|${textKey(id.model)}`;
        learning.insertConfirmation.run(pk, ak, ip);
        if (pk.length >= 3 && learning.countConfirmations.get(pk, ak).n >= 2) {
          const line = `Users have confirmed that part "${search.part_number}" is ${id.manufacturer} ${id.model}${id.product_line ? ` (${id.product_line})` : ''}.`;
          learning.insertFact.run('part', pk, line.slice(0, 500), 'confirmed', null);
        }
      }
    }
    return res.status(204).end();
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

// ─── Claude streaming helper ─────────────────────────────────────────────────
// Streams one Messages API call, forwards text as it arrives, and rebuilds the
// full assistant content (text, server tool calls, search results) so a paused
// turn can be sent back. Enforces an idle timeout and an overall timeout.
const MAX_CONTINUATIONS = 3;
const IDLE_TIMEOUT_MS = parseInt(process.env.IDLE_TIMEOUT_MS, 10) || 60_000;      // no data for this long → give up
const TOTAL_TIMEOUT_MS = parseInt(process.env.TOTAL_TIMEOUT_MS, 10) || 180_000;   // hard cap per call

function streamClaude(body, { signal, beta, onText } = {}) {
  return new Promise(async (resolve, reject) => {
    const ctl = new AbortController();
    let settled = false, timedOut = false, idleT, totalT;
    const settle = (fn, v) => { if (settled) return; settled = true; clearTimeout(idleT); clearTimeout(totalT); fn(v); };
    const timeout = () => { timedOut = true; ctl.abort(); const e = new Error('Timed out waiting for Claude'); e.code = 'TIMEOUT'; settle(reject, e); };
    const bumpIdle = () => { clearTimeout(idleT); idleT = setTimeout(timeout, IDLE_TIMEOUT_MS); };
    totalT = setTimeout(timeout, TOTAL_TIMEOUT_MS);
    bumpIdle();
    const onParentAbort = () => { ctl.abort(); const e = new Error('Client disconnected'); e.code = 'ABORTED'; settle(reject, e); };
    if (signal) { if (signal.aborted) return onParentAbort(); signal.addEventListener('abort', onParentAbort, { once: true }); }

    let upstream;
    try {
      const headers = { 'Content-Type': 'application/json', 'x-api-key': API_KEY, 'anthropic-version': '2023-06-01' };
      if (beta) headers['anthropic-beta'] = beta;
      upstream = await fetch(`${ANTHROPIC_BASE_URL}/v1/messages`, {
        method: 'POST', signal: ctl.signal, headers, body: JSON.stringify({ ...body, stream: true }),
      });
    } catch (err) {
      if (settled) return;
      err.code = timedOut ? 'TIMEOUT' : 'UPSTREAM';
      return settle(reject, err);
    }
    if (!upstream.ok) {
      const data = await upstream.json().catch(() => ({}));
      const e = new Error(`HTTP ${upstream.status}: ${data.error?.message || 'upstream error'}`);
      e.code = 'UPSTREAM'; e.status = upstream.status;
      return settle(reject, e);
    }

    const blocks = [];
    let stopReason = null, usage = null, buffer = '';
    upstream.body.on('data', (chunk) => {
      bumpIdle();
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        if (!line.startsWith('data: ')) continue;
        let ev; try { ev = JSON.parse(line.slice(6)); } catch { continue; }
        switch (ev.type) {
          case 'content_block_start': {
            const b = { ...ev.content_block };
            if (b.type === 'text') b.text = b.text || '';
            if (b.type === 'server_tool_use' || b.type === 'tool_use') { b._json = ''; }
            blocks[ev.index] = b;
            break;
          }
          case 'content_block_delta': {
            const b = blocks[ev.index]; if (!b) break;
            const d = ev.delta || {};
            if (d.type === 'text_delta') { b.text += d.text; if (onText) onText(d.text); }
            else if (d.type === 'input_json_delta') b._json += d.partial_json || '';
            else if (d.type === 'citations_delta') (b.citations = b.citations || []).push(d.citation);
            break;
          }
          case 'content_block_stop': {
            const b = blocks[ev.index];
            if (b && '_json' in b) { try { b.input = b._json ? JSON.parse(b._json) : (b.input || {}); } catch { b.input = b.input || {}; } delete b._json; }
            break;
          }
          case 'message_delta':
            if (ev.delta?.stop_reason) stopReason = ev.delta.stop_reason;
            if (ev.usage) usage = ev.usage;
            break;
          case 'error': {
            const e = new Error(ev.error?.message || 'stream error'); e.code = 'UPSTREAM';
            settle(reject, e); ctl.abort();
            break;
          }
        }
      }
    });
    upstream.body.on('end', () => settle(resolve, { stopReason, content: blocks.filter(Boolean), usage }));
    upstream.body.on('error', (err) => { if (!settled) { err.code = timedOut ? 'TIMEOUT' : 'UPSTREAM'; settle(reject, err); } });
  });
}

// ─── Streaming search endpoint ───────────────────────────────────────────────
// The browser sends only form fields (part number, category, region, photo).
// Model, prompt, tools and output length are all fixed here.
app.post('/api/search/stream', jsonSmall, rateLimit('search', SEARCHES_PER_HOUR), resolveUser, async (req, res) => {
  let request;
  try {
    request = buildSearchRequest(req.body || {});
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  // Stop paying for the answer if the user closes the tab or navigates away
  const controller = new AbortController();
  let finished = false;
  res.on('close', () => { if (!finished) controller.abort(); });

  const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
  const done = () => { finished = true; res.write('data: [DONE]\n\n'); res.end(); };
  const logSearch = (text, cached) => {
    try {
      const l = request.log;
      const info = insertSearchLog.run(req.ip || 'unknown', req.userTier, l.query, l.partNumber, l.productType, l.category,
        request.region || null, text, cached ? 1 : 0, request.cacheKey, request.facts.length);
      return Number(info.lastInsertRowid);
    } catch (logErr) {
      console.warn('Search log failed:', logErr.message);
      return null;
    }
  };
  const finish = (text, cached) => {
    const searchId = logSearch(text, cached);
    if (searchId) send({ type: 'meta', search_id: searchId, facts_used: request.facts.length });
    done();
  };
  for (const f of request.facts) { try { learning.bumpFactUse.run(f.id); } catch {} }

  // Same part searched recently? Replay the saved answer instantly.
  if (request.cacheKey) {
    const hit = getCached.get(request.cacheKey, Date.now() - CACHE_DAYS * 86400_000);
    if (hit) {
      send({ type: 'cached', age_minutes: Math.round((Date.now() - hit.created_at) / 60000) });
      for (let i = 0; i < hit.response.length; i += 600) send({ type: 'text', text: hit.response.slice(i, i + 600) });
      return finish(hit.response, true);
    }
  }

  const fail = (msg) => { send({ error: msg }); done(); };
  const body = {
    model:      MODEL,
    max_tokens: SEARCH_MAX_TOKENS,
    system:     systemPromptWithFacts(request.facts),
    tools:      [{ type: 'web_search_20250305', name: 'web_search', max_uses: WEB_SEARCH_MAX_USES }],
    messages:   request.messages,
  };

  let fullText = '';
  let stopReason = null;
  try {
    // A long web-search turn can come back as "pause_turn"; send it back to let Claude finish.
    for (let attempt = 0; attempt <= MAX_CONTINUATIONS; attempt++) {
      const r = await streamClaude(body, {
        signal: controller.signal,
        beta: 'web-search-2025-03-05',
        onText: (t) => { fullText += t; send({ type: 'text', text: t }); },
      });
      stopReason = r.stopReason;
      if (stopReason !== 'pause_turn') break;
      body.messages = [...body.messages, { role: 'assistant', content: r.content }];
      // The paused assistant content is resent as-is; keep merging into the same turn
      if (body.messages.length > 2) {
        const [u, ...as] = body.messages;
        body.messages = [u, { role: 'assistant', content: as.flatMap(m => m.content) }];
      }
      console.log(`Search paused by API — continuing (${attempt + 1}/${MAX_CONTINUATIONS})`);
    }
  } catch (err) {
    if (controller.signal.aborted) return;                      // the user left — nothing to send
    console.error('Search failed:', err.code || '', err.message);
    if (err.code === 'TIMEOUT') return fail('The search took too long and was stopped. Please try again — adding the manufacturer or size usually makes it faster.');
    if (err.code === 'UPSTREAM') return fail('The search service is temporarily unavailable. Please try again in a moment.');
    return fail('The search was interrupted. Please try again.');
  }

  if (stopReason && stopReason !== 'end_turn') {
    console.warn(`Search ended early: stop_reason=${stopReason}`);
    send({ type: 'notice', stop_reason: stopReason });
  }
  finish(fullText, false);
  if (request.cacheKey && stopReason === 'end_turn' && looksComplete(fullText)) {
    try { putCached.run(request.cacheKey, fullText, Date.now()); } catch (e) { console.warn('Cache save failed:', e.message); }
  }
});

// ─── Admin: View search logs ─────────────────────────────────────────────────
app.get('/api/admin/stats', requireAdmin, (_req, res) => res.json(getStats()));

// ─── Admin: learning loop (review queue + knowledge base) ────────────────────
app.get('/api/admin/learning', requireAdmin, (_req, res) => {
  const open = learning.openFeedback.all().map(f => {
    const id = parseResult(f.ai_response)?.identified || {};
    return {
      id: f.id, issue: f.issue, correction: f.correction, created_at: f.created_at, region: f.region,
      part_number: f.part_number || String(f.search_query || '').slice(0, 80),
      answer: [id.manufacturer, id.model].filter(Boolean).join(' ') || '(no product identified)',
    };
  });
  res.json({ totals: learning.learningTotals.get(), open, facts: learning.listFacts.all() });
});

app.post('/api/admin/knowledge', jsonSmall, requireAdmin, (req, res) => {
  try {
    const b = req.body || {};
    const scope = ['part', 'manufacturer', 'global'].includes(b.scope) ? b.scope : null;
    if (!scope) throw new Error('Choose part, manufacturer or global');
    const fact = str(b.fact, 500);
    if (fact.length < 5) throw new Error('Write the fact you want the tool to remember');
    let key = '';
    if (scope === 'part') key = partKey(str(b.match_key, 200));
    if (scope === 'manufacturer') key = textKey(str(b.match_key, 200));
    if (scope !== 'global' && key.length < 2) throw new Error('Enter the part number or manufacturer this applies to');
    const feedbackId = parseInt(b.feedback_id, 10) || null;
    learning.insertFact.run(scope, key, fact, feedbackId ? 'feedback' : 'staff', feedbackId);
    if (feedbackId) learning.setFeedbackStatus.run('approved', feedbackId);
    return res.status(201).json({ ok: true });
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
});

app.delete('/api/admin/knowledge/:id', requireAdmin, (req, res) => {
  learning.deactivateFact.run(parseInt(req.params.id, 10) || 0);
  res.status(204).end();
});

app.post('/api/admin/feedback/:id/dismiss', requireAdmin, (req, res) => {
  learning.setFeedbackStatus.run('dismissed', parseInt(req.params.id, 10) || 0);
  res.status(204).end();
});

app.get('/privacy', (_req, res) => res.sendFile(path.join(__dirname, 'public', 'privacy.html')));

app.get('/admin', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.get('/api/admin/logs', requireAdmin, (req, res) => {
  const limit = Math.min(parseInt(req.query.limit) || 100, 500);
  const logs = getRecentSearches.all(limit);
  return res.json({ count: logs.length, logs });
});

app.get('/api/admin/logs/:id', requireAdmin, (req, res) => {
  const log = getSearchLogById.get(req.params.id);
  if (!log) return res.status(404).json({ error: 'Log not found' });
  return res.json(log);
});

// ─── Takeoff page ────────────────────────────────────────────────────────────
app.get('/takeoff', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'takeoff.html'));
});

// ─── BOM Takeoff (one sheet at a time, totals in code) ───────────────────────
// Flow: upload → split PDFs into single pages → Claude reads each sheet and
// reports what it sees (no arithmetic) → takeoff-logic.js merges sheets, sums
// quantities, converts pipe to footage/joints and calculates bolting.
const { PDFDocument } = require('pdf-lib');
const { compile: compileTakeoff } = require('./takeoff-logic');

const MAX_TAKEOFF_SHEETS = parseInt(process.env.MAX_TAKEOFF_SHEETS, 10) || 40;
const TAKEOFF_CONCURRENCY = 2;
const TAKEOFF_JOB_TTL_MS = 2 * 3600_000;

const SHEET_PROMPT = `You are a senior piping material estimator for an industrial PVF (pipe, valves, fittings, flanges) distributor. You will see ONE drawing sheet. Report exactly what is on it as JSON. Do NOT total across sheets, do NOT add allowances, do NOT invent anything — the software does all arithmetic.

Step 1 — identify the drawing type:
- "isometric": piping iso / spool sheet. Fittings are drawn as symbols and are usually NOT tagged; pipe runs have dimensions; there is often a BOM/material table.
- "pid": P&ID. Shows valves, instruments and specialty items with tags. It does NOT show pipe lengths or most fittings.
- "line_list" or "bom_table_only": a tabular list.
- "other": GA/plot plan/detail/anything else.

Step 2 — extract items by type:
ISOMETRIC:
- If the sheet has a BOM/material table, use it as the primary source (source "bom_table") and cross-check it against the drawing; note disagreements.
- Otherwise count every fitting SYMBOL on the drawing, tagged or not (elbows 90/45, tees, reducers concentric/eccentric, caps, couplings, unions, olets, swages, nipples), every flange, every valve (source "drawing_count").
- PIPE: one item per size/material/schedule with qty = total straight length on this sheet and unit "ft" (or "m" if the drawing is metric). Add up the run dimensions shown; if lengths are not readable, set qty null and explain in notes.
PID:
- List valves, instruments, control valves, relief valves, strainers and specialty items with their tags (source "tag"). Do NOT list pipe or fittings and do NOT guess lengths.

Step 3 — flanged joints (bolted connections: flange-to-flange, flange-to-valve, flange-to-equipment nozzle):
- Count them by size and pressure class in "flanged_joints". Each joint gets one gasket and one bolt set — the software calculates studs, nuts and gaskets from this, so do NOT also list gaskets or stud bolts as items.
- EXCEPTION: if the sheet's own BOM table lists gaskets/bolts, set sheet.bolting_listed_on_sheet = true, list them as items with "from_bom_table": true, and leave flanged_joints empty.

Rules:
- Sizes as shown in inches (e.g. 2", 2-1/2", 4" x 2" for reducing items) or DN if metric.
- rating = pressure class for flanges/valves (e.g. "Class 150") or schedule/wall for pipe and butt-weld fittings (e.g. "SCH 40", "STD").
- material from the drawing or BOM (e.g. A106 Gr B, A234 WPB, A105, A182 F316L). If only a line class/spec code is shown (e.g. "A1A"), put the code in "spec" and leave material null — never guess materials.
- qty must be a number you actually counted or read; use null if you cannot tell. Never default to 1.
- confidence: "high" (clearly legible), "medium", or "low" (partly illegible/assumed).
- If the sheet is too dense to finish, set sheet.incomplete = true.

Return ONLY this JSON (no markdown):
{
  "sheet": { "drawing_type": "isometric|pid|line_list|bom_table_only|other", "drawing_number": "", "revision": "", "title": "",
             "line_numbers": [], "spec_classes": [], "units": "imperial|metric", "has_bom_table": false,
             "bolting_listed_on_sheet": false, "incomplete": false },
  "items": [ { "category": "pipe|fitting|flange|valve|gasket|bolting|instrument|specialty|support|other",
               "tag": "", "description": "", "size": "", "material": null, "spec": "", "rating": "", "end_connection": "",
               "qty": 0, "unit": "ea|ft|m", "source": "bom_table|drawing_count|tag", "from_bom_table": false,
               "confidence": "high|medium|low", "notes": "" } ],
  "flanged_joints": [ { "size": "", "rating": "Class 150", "count": 0, "notes": "" } ],
  "notes": "Anything an estimator should know about this sheet: illegible areas, spec breaks, field welds, items by others, BOM vs drawing disagreements."
}`;

const takeoffJobs = new Map();
setInterval(() => {
  const now = Date.now();
  for (const [id, j] of takeoffJobs) if (now - j.createdAt > TAKEOFF_JOB_TTL_MS) takeoffJobs.delete(id);
}, 600_000).unref();

// Split uploaded files into single sheets (one PDF page or one image each)
async function splitIntoSheets(files) {
  const sheets = [];
  for (const f of files) {
    const source = base64File(f, DOC_TYPES);
    const name = str(f.name, 200) || 'drawing';
    if (source.media_type !== 'application/pdf') {
      sheets.push({ file: name, page: 1, block: { type: 'image', source } });
      continue;
    }
    let doc = null;
    try { doc = await PDFDocument.load(Buffer.from(source.data, 'base64'), { ignoreEncryption: true }); } catch {}
    const pages = doc ? doc.getPageCount() : 0;
    if (!doc || pages <= 1) {                       // single page or unsplittable — send as is
      sheets.push({ file: name, page: 1, block: { type: 'document', source } });
      continue;
    }
    for (let i = 0; i < pages; i++) {
      const one = await PDFDocument.create();
      const [pg] = await one.copyPages(doc, [i]);
      one.addPage(pg);
      const data = Buffer.from(await one.save()).toString('base64');
      sheets.push({ file: name, page: i + 1, block: { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } } });
    }
    if (sheets.length > MAX_TAKEOFF_SHEETS) break;
  }
  return sheets;
}

async function readSheet(job, sh, total) {
  sh.status = 'working';
  const body = {
    model: MODEL,
    max_tokens: TAKEOFF_MAX_TOKENS,
    system: SHEET_PROMPT,
    messages: [{ role: 'user', content: [sh.block, { type: 'text',
      text: `Sheet ${sh.index + 1} of ${total} — file "${sh.file}", page ${sh.page}. Extract this sheet only. Return the JSON.` }] }],
  };
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      let text = '';
      const r = await streamClaude(body, { onText: t => { text += t; } });
      const parsed = parseResult(text);
      if (!parsed) throw Object.assign(new Error('Unreadable response'), { code: 'PARSE' });
      if (r.stopReason === 'max_tokens') parsed.sheet = { ...(parsed.sheet || {}), incomplete: true };
      sh.result = parsed;
      sh.status = 'done';
      sh.ref = parsed.sheet?.drawing_number ? `${parsed.sheet.drawing_number}${sh.page > 1 ? ` p.${sh.page}` : ''}` : sh.ref;
      return;
    } catch (err) {
      console.warn(`Takeoff sheet ${sh.ref} attempt ${attempt} failed:`, err.code || '', err.message);
      if (attempt === 2) { sh.status = 'error'; sh.error = err.code === 'TIMEOUT' ? 'Timed out reading this sheet' : 'Could not read this sheet'; }
    }
  }
}

async function runTakeoffJob(job) {
  const queue = [...job.sheets];
  const worker = async () => { while (queue.length) await readSheet(job, queue.shift(), job.sheets.length); };
  await Promise.all(Array.from({ length: TAKEOFF_CONCURRENCY }, worker));
  for (const sh of job.sheets) delete sh.block;      // free memory once read
  job.finishedAt = Date.now();
  try {
    const c = compileTakeoff(job.sheets);
    insertSearchLog.run(job.ip, 'trial', `BOM Takeoff: ${job.sheets.length} sheet(s), ${c.totals.line_count} lines`, null, null, 'takeoff', null,
      JSON.stringify({ sheets: job.sheets.map(s => ({ ref: s.ref, status: s.status, result: s.result })) }), 0, null, 0);
  } catch (e) { console.warn('Takeoff log failed:', e.message); }
}

app.post('/api/takeoff/jobs', jsonLarge, rateLimit('takeoff', TAKEOFFS_PER_HOUR), resolveUser, async (req, res) => {
  let sheets;
  try {
    const files = req.body?.files;
    if (!Array.isArray(files) || files.length === 0) throw new Error('Upload at least one drawing');
    if (files.length > 20) throw new Error('Maximum 20 files per takeoff');
    sheets = await splitIntoSheets(files);
    if (sheets.length > MAX_TAKEOFF_SHEETS) throw new Error(`That's more than ${MAX_TAKEOFF_SHEETS} sheets. Split the package into smaller takeoffs.`);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }
  const id = crypto.randomBytes(16).toString('hex');
  const job = { id, createdAt: Date.now(), finishedAt: null, ip: req.ip || 'unknown',
    sheets: sheets.map((s, i) => ({ ...s, index: i, ref: `${s.file}${s.page > 1 || sheets.filter(x => x.file === s.file).length > 1 ? ` p.${s.page}` : ''}`, status: 'queued', result: null })) };
  takeoffJobs.set(id, job);
  runTakeoffJob(job).catch(err => console.error('Takeoff job crashed:', err));
  res.status(202).json({ job_id: id, sheets: job.sheets.map(s => ({ ref: s.ref, file: s.file, page: s.page })) });
});

// Poll progress; once finished, returns the compiled BOM. Changing the cut
// allowance or joint length just recompiles — no AI call.
app.get('/api/takeoff/jobs/:id', (req, res) => {
  const job = takeoffJobs.get(String(req.params.id));
  if (!job) return res.status(404).json({ error: 'This takeoff has expired. Please upload the drawings again.' });
  const done = job.sheets.filter(s => s.status === 'done' || s.status === 'error').length;
  const out = {
    status: job.finishedAt ? 'done' : 'working',
    progress: { done, total: job.sheets.length },
    sheets: job.sheets.map(s => ({ ref: s.ref, file: s.file, page: s.page, status: s.status, error: s.error || null,
      drawing_type: s.result?.sheet?.drawing_type || null, drawing_number: s.result?.sheet?.drawing_number || null,
      revision: s.result?.sheet?.revision || null, title: s.result?.sheet?.title || null,
      item_count: s.result?.items?.length || 0, notes: s.result?.notes || '' })),
  };
  if (job.finishedAt) {
    out.result = compileTakeoff(job.sheets, {
      cutAllowancePct: parseFloat(req.query.allowance ?? 5),
      jointLengthFt: parseInt(req.query.joint ?? 21, 10),
    });
  }
  res.json(out);
});

// ─── Catch-all → serve frontend ───────────────────────────────────────────────
app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ─── Start ────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  console.log(`\n✅  Fieldline running at http://localhost:${PORT}\n`);
});
