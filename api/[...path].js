const crypto = require("crypto");
const {
  getAccessToken,
  firestoreRequest,
  listCollection,
  getDocument,
  commitWrites,
  setDocument,
  safeUpdate,
  deleteDocument,
  PROJECT_ID,
  getProjectId,
  encodeSegment,
  isMemoryFallbackActive,
  fromFirestoreFields,
  toFirestoreFields
} = require("./_firestore");

const auth = require("./_auth");
const rateLimit = require("./_ratelimit");
const { NO_RELIABILITY, reliabilityFromRestaurant, platformAverage } = require("./_reliability");
const logger = require("./_logger");

// Validate a Founder session cookie on every protected founder request.
// Returns null on success, or { status, error } on failure so callers can
// respond consistently without leaking whether a founder credential exists.
async function requireFounder(request) {
  try {
    await auth.requireFounderSession(request);
    return null;
  } catch (err) {
    return { status: err.status || 401, error: err.message || "Founder session required." };
  }
}

const {
  isTerminalStatus,
  recordTerminalTransition
} = require("./_history");

const now = Date.now();

// Hold rule constant: default 5-minute hold once a ticket is marked notified/ready.
const HOLD_MINUTES = 5;

// Constant-time token comparison that never throws on length mismatch.
// Hashes both sides to a fixed 32-byte digest before timingSafeEqual so a
// short/empty supplied token cannot be distinguished from a long one by an
// attacker and never causes ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH.
function tokensEqual(supplied, expected) {
  const sa = String(supplied || "");
  const sb = String(expected || "");
  const ha = crypto.createHash("sha256").update(sa).digest();
  const hb = crypto.createHash("sha256").update(sb).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// ---------------------------------------------------------------------------
// Customer ticket access tokens (Phase 6B.4)
//
// Every new ticket receives two independent, cryptographically random tokens:
//   * access_token  — held only by the ticket holder; authorises reads of and
//                     permitted actions on THAT ticket (arrive/delay/cancel/etc).
//   * share_token   — separate read-only token for public share links (?share=).
//
// Only SHA-256 hashes and absolute expiry timestamps (epoch ms) are persisted.
// Raw tokens are returned exactly once (in the join response) and never appear
// in any other response, URL, or notification payload.
// ---------------------------------------------------------------------------
const TOKEN_TTL_MS = 24 * 60 * 60 * 1000; // maximum token lifetime: 24 hours

function generateToken() {
  return crypto.randomBytes(32).toString("hex"); // 256 bits, 64 hex chars
}

function hashToken(raw) {
  return crypto.createHash("sha256").update(String(raw || "")).digest("hex");
}

function tokensMatch(suppliedRaw, storedHash) {
  // Compare SHA-256(supplied) with the stored SHA-256 hash in constant time.
  const suppliedHash = hashToken(suppliedRaw);
  const a = Buffer.from(suppliedHash, "hex");
  const b = Buffer.from(String(storedHash || ""), "hex");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

const TERMINAL_STATUSES = new Set(["cancelled", "seated", "no_show", "expired", "completed", "left"]);

// Actions the ticket holder (access token) is explicitly permitted to perform.
// Anything else (seat/seated, host actions, arbitrary writes) is rejected here.
const CUSTOMER_ACTIONS = new Set(["arrived", "delay", "cancel", "rate", "skip"]);

// Verify the bearer-style x-access-token against a ticket document.
// Returns { ok: true } or { ok: false, status, error }. Never leaks whether a
// ticket id exists when no/ wrong token is supplied beyond the status class.
function verifyTicketAccess(request, ticket) {
  const supplied = request.headers["x-access-token"] || "";
  if (!supplied) {
    return { ok: false, status: 401, error: "Access token required" };
  }
  const st = String(ticket.status || "").toLowerCase();
  if (TERMINAL_STATUSES.has(st)) {
    return { ok: false, status: 401, error: "Ticket access revoked" };
  }
  const expiresAt = Number(ticket.access_token_expires_at || 0);
  if (expiresAt > 0 && Date.now() > expiresAt) {
    return { ok: false, status: 401, error: "Access token expired" };
  }
  const storedHash = String(ticket.access_token_hash || "");
  if (!storedHash) {
    // Legacy ticket created before token support: no token can ever match.
    // Ticket ID alone is not an authorization credential.
    return { ok: false, status: 401, error: "Ticket not authorized for customer access" };
  }
  if (!tokensMatch(supplied, storedHash)) {
    return { ok: false, status: 401, error: "Invalid access token" };
  }
  return { ok: true };
}

// Strip token material from any customer-facing ticket payload.
function publicTicketFields(ticket) {
  const out = { ...ticket };
  delete out.access_token;
  delete out.share_token;
  delete out.access_token_hash;
  delete out.share_token_hash;
  delete out.access_token_expires_at;
  delete out.share_token_expires_at;
  return out;
}

// In-memory cooldown guard (module scope) so warm Vercel invocations can short-
// circuit repeated simulation ticks on back-to-back requests without touching
// Firestore. Mirrors the persisted last_simulated_at cooldown (120s here is
// intentionally stricter than the 60s persistence guard).
global._lastSimCache = global._lastSimCache || {};
const LAST_SIM_COOLDOWN_MS = 120000;

// ---------------------------------------------------------------------------
// Rate limiting is now provided by the shared Firestore-backed limiter
// (api/_ratelimit.js) so the limit is enforced consistently across all
// serverless instances. MAX_BODY_BYTES is retained for body parsing.
// ---------------------------------------------------------------------------
const MAX_BODY_BYTES = 100 * 1024; // 100KB request body cap

// Founder authentication is now server-session based (see api/_auth.js).
// The hardcoded FOUNDER_MASTER_PASSWORD, unsalted SHA-256 founder hashing and
// plaintext X-Founder-Password comparison have been removed. Founder
// credentials are verified via auth.verifyFounderPassword() against a bcrypt
// hash (FOUNDER_PASSWORD env var or a Firestore-stored hash). No hardcoded
// founder fallback is retained.

// Restaurant owner password verification uses bcrypt via api/_auth.js.
// The universal host password, hardcoded fallbackRestaurants table, and
// unsalted SHA-256 password comparison have been removed. No plaintext or
// reversible password fallbacks are retained.

function sanitizeRestaurant(restaurant) {
  const copy = { ...restaurant };
  delete copy.password_hash;
  delete copy.password;
  return copy;
}

async function verifyRestaurantPassword(restaurant, password) {
  const provided = String(password || "").trim();
  if (!provided || !restaurant || !restaurant.password_hash) return false;
  const hash = String(restaurant.password_hash);
  // bcrypt hash (modern)
  if (hash.startsWith("$2a$") || hash.startsWith("$2b$") || hash.startsWith("$2c$")) {
    return await auth.verifyPassword(provided, hash);
  }
  // Legacy SHA-256 migration: verify then mark for rehash on success.
  if (auth.isLegacySha256(hash) && auth.sha256Hex(provided) === hash) {
    return { ok: true, needsRehash: true };
  }
  return false;
}

// CORS origin applied to API responses.
// No wildcard fallback is ever used. An explicit allowlist must be configured
// via CORS_ALLOWED_ORIGINS (comma-separated). When the request origin matches
// an allowed origin it is echoed back (required for credentialed requests);
// otherwise no Access-Control-Allow-Origin header is emitted, so browsers
// block cross-origin reads. Same-origin requests need no CORS header and are
// unaffected. Local development is configured separately through its own
// CORS_ALLOWED_ORIGINS value; production requires an explicit allowlist.
let corsOrigin = null;
function resolveCorsOrigin(request) {
  const configured = process.env.CORS_ALLOWED_ORIGINS;
  const origins = configured ? String(configured).split(",").map(s => s.trim()).filter(Boolean) : [];
  const origin = request && request.headers && (request.headers.origin || request.headers["Origin"]);
  if (origin && origins.includes(origin)) return origin;
  // Unauthorized or missing origin: reject by omitting the CORS header.
  return null;
}

function send(response, status, data, headers = {}) {
  response.status(status);
  response.setHeader("Content-Type", "application/json");
  // Only emit Access-Control-Allow-Origin for an allowed origin. A null
  // corsOrigin (unauthorized / unconfigured) means no header: same-origin
  // requests are unaffected, cross-origin reads are blocked by the browser.
  if (corsOrigin) {
    response.setHeader("Access-Control-Allow-Origin", corsOrigin);
  }
  response.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Founder-Password");
  response.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
  // Live queue/ticket data must never be cached by browsers or proxies, so the
  // Host Stand and diner passes always reflect the latest Firestore state.
  response.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  response.setHeader("Pragma", "no-cache");
  response.setHeader("Expires", "0");
  for (const [key, value] of Object.entries(headers || {})) {
    response.setHeader(key, value);
  }
  response.send(JSON.stringify(data));
}

// Public variant of send() for single-restaurant / public reads. Keeps the
// same no-store semantics so queue information is never served stale, but
// exists as a defined hook so GET /api/restaurants/:id no longer references
// an undefined function (previously a 500 on every single-restaurant fetch).
function sendPublic(response, status, data) {
  return send(response, status, data);
}

async function parseBody(request) {
  // GET and HEAD requests have no meaningful body — skip parsing entirely
  // to avoid hanging on Vercel's request stream which may not emit "end".
  const method = (request.method || "GET").toUpperCase();
  if (method === "GET" || method === "HEAD") {
    return {};
  }

  // Body size cap: reject oversized payloads before parsing to protect memory/quota.
  const contentLength = request.headers && request.headers["content-length"];
  if (contentLength !== undefined) {
    const len = Number(contentLength);
    if (!Number.isNaN(len) && len > MAX_BODY_BYTES) {
      return { _oversized: true };
    }
  }

  // 1. If request.body is already populated (Buffer, string, object), use it directly
  if (request.body !== undefined && request.body !== null) {
    if (Buffer.isBuffer(request.body)) {
      try { return JSON.parse(request.body.toString("utf8")); } catch (e) { throw new Error(`Invalid JSON body: ${e.message}`); }
    }
    if (typeof request.body === "string") {
      try { return JSON.parse(request.body); } catch (e) { throw new Error(`Invalid JSON body: ${e.message}`); }
    }
    if (typeof request.body === "object") {
      if (typeof request.body.pipe === "function" || typeof request.body[Symbol.asyncIterator] === "function") {
        const chunks = [];
        let bytes = 0;
        for await (const chunk of request.body) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
          bytes += buf.length;
          if (bytes > MAX_BODY_BYTES) return { _oversized: true };
          chunks.push(buf);
        }
        const buf = Buffer.concat(chunks);
        if (buf.length === 0) return {};
        try { return JSON.parse(buf.toString("utf8")); } catch (e) { throw new Error(`Invalid JSON body: ${e.message}`); }
      }
      return request.body;
    }
    try { return JSON.parse(String(request.body)); } catch (e) { throw new Error(`Invalid JSON body: ${e.message}`); }
  }
  // 2. request.body is undefined/null: read raw stream chunks from request itself (Vercel IncomingMessage)
  if (request !== null && typeof request === "object") {
    // Read stream with a hard timeout so incomplete or stalled bodies cannot hang forever.
    const readBodyStream = async () => {
      const chunks = [];
      let bytes = 0;
      // Try async iteration (Node.js Readable stream)
      if (typeof request[Symbol.asyncIterator] === "function") {
        for await (const chunk of request) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
          bytes += buf.length;
          if (bytes > MAX_BODY_BYTES) return { _oversized: true };
          chunks.push(buf);
        }
        const buf = Buffer.concat(chunks);
        if (buf.length > 0) {
          try { return JSON.parse(buf.toString("utf8")); } catch (e) { throw new Error(`Invalid JSON body: ${e.message}`); }
        }
        return {};
      }
      // Try EventEmitter 'data'/'end' events
      if (typeof request.on === "function") {
        return new Promise((resolve, reject) => {
          const chunks = [];
          let bytes = 0;
          let resolved = false;
          const timer = setTimeout(() => {
            if (!resolved) {
              resolved = true;
              reject(new Error("Request body read timed out"));
            }
          }, 5000);
          request.on("data", (chunk) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
            bytes += buf.length;
            if (bytes > MAX_BODY_BYTES) {
              if (!resolved) { resolved = true; clearTimeout(timer); reject(new Error("Request body too large")); return; }
            }
            chunks.push(buf);
          });
          request.on("end", () => {
            if (!resolved) {
              resolved = true;
              clearTimeout(timer);
              const buf = Buffer.concat(chunks);
              if (buf.length > 0) {
                try { resolve(JSON.parse(buf.toString("utf8"))); } catch (e) { reject(new Error(`Invalid JSON body: ${e.message}`)); }
              } else {
                resolve({});
              }
            }
          });
          request.on("error", (err) => {
            if (!resolved) {
              resolved = true;
              clearTimeout(timer);
              reject(err);
            }
          });
        });
      }
      return {};
    };

    try {
      return await readBodyStream();
    } catch (err) {
      // Do not silently convert read/parse failures into {} — propagate so the
      // caller can return a proper error response.
      throw err;
    }
  }
  return {};
}

async function findRestaurantById(id) {
  try {
    const doc = await getDocument("restaurants", id);
    if (doc) return doc;
    return null;
  } catch (error) {
    if (isMemoryFallbackActive()) {
      return null;
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// queue_entries schema helpers
//
// Firestore documents are stored with numbered field prefixes (01_ … 22_) so
// the Firebase Console lists them top-to-bottom in a logical order. The diner
// app and Founder dashboard keep reading the original unprefixed field names,
// so every read passes through normalizeQueueEntry() (which understands both
// the new numbered documents and legacy unprefixed documents) and every write
// passes through toNumberedEntry() (which emits the clean 22-field document).
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Guest source/type standardization. Every guest record saved to Firebase
// (Firestore/Realtime Database) MUST explicitly store a `source` field with
// one of two exact values: "walk-in" or "remote".
// ---------------------------------------------------------------------------
function normalizeSource(source, channel) {
  if (source) {
    const s = String(source).trim().toLowerCase();
    if (s === "walk-in" || s === "walkin" || s === "walk_in") return "walk-in";
    if (s === "remote" || s === "remote_join" || s === "online") return "remote";
  }
  if (channel === "walk_in" || channel === "walkin" || channel === "walk-in") return "walk-in";
  return "remote";
}

// Map an unprefixed/numbered queue entry to the canonical unprefixed shape the
// frontend consumes. Accepts both new (01_…) and legacy documents seamlessly.
function normalizeQueueEntry(raw) {
  if (!raw || typeof raw !== "object") return raw;
  const pick = (...keys) => {
    for (const k of keys) {
      if (raw[k] !== undefined && raw[k] !== null) return raw[k];
    }
    return undefined;
  };
  const channelRaw = pick("09_channel", "channel", "entry_type");
  let channel;
  if (channelRaw !== undefined && channelRaw !== null && String(channelRaw).trim() !== "") {
    channel = (channelRaw === "walkin" || channelRaw === "walk-in" || channelRaw === "walk_in") ? "walk_in" : "remote";
  } else {
    // Fall back to the legacy is_walk_in boolean when no explicit channel is stored.
    channel = pick("is_walk_in") ? "walk_in" : "remote";
  }
  const guestName = pick("04_guest_name", "guest_name", "customer_name") || "";
  const joinedMsRaw = pick("22_joined_at_ms", "joined_at");
  const joinedMs = joinedMsRaw !== undefined ? Number(joinedMsRaw) : Date.now();
  const ratingRaw = pick("19_rating", "rating", "stars");
  const actualRaw = pick("17_actual_wait_mins", "actual_wait_mins");
  const promisedRaw = pick("12_promised_wait_mins", "promised_wait_mins", "estimated_wait_mins");

  const entry = {
    ticket_number: pick("01_ticket_number", "ticket_number"),
    restaurant_id: pick("02_restaurant_id", "restaurant_id"),
    restaurant_name: pick("03_restaurant_name", "restaurant_name") || "",
    guest_name: guestName,
    customer_name: guestName,
    phone: pick("05_phone", "phone") || "",
    party_size: Number(pick("06_party_size", "party_size") || 2),
    seating_pref: pick("07_seating_pref", "seating_pref") || "First Available",
    special_requests: pick("08_special_requests", "special_requests") || "",
    channel,
    entry_type: channel,
    source: normalizeSource(pick("source"), channel),
    status: pick("10_status", "status") || "waiting",
    has_arrived: Boolean(pick("11_has_arrived", "has_arrived")),
    isRealHuman: pick("isRealHuman", "is_real_human") === true,
    promised_wait_mins: Number(promisedRaw || 0),
    estimated_wait_mins: Number(promisedRaw || 0),
    joined_time_ist: pick("13_joined_time_ist", "joined_time_ist") || (joinedMs ? formatIST(joinedMs) : null),
    arrived_time_ist: pick("14_arrived_time_ist", "arrived_time_ist") || null,
    notified_time_ist: pick("15_notified_time_ist", "notified_time_ist") || null,
    seated_time_ist: pick("16_seated_time_ist", "seated_time_ist") || null,
    actual_wait_mins: actualRaw === undefined || actualRaw === null ? null : Number(actualRaw),
    rated: Boolean(pick("18_rated", "rated")),
    rating: ratingRaw === undefined || ratingRaw === null ? null : Number(ratingRaw),
    review_comment: pick("20_review_comment", "review_comment", "comment") || "",
    comment: pick("20_review_comment", "comment", "review_comment") || "",
    rated_time_ist: pick("21_rated_time_ist", "rated_time_ist") || null,
    joined_at_ms: joinedMs,
    joined_at: joinedMs,
    id: raw.id,
    holdUntil: pick("23_hold_until", "hold_until", "holdUntil") !== null && pick("23_hold_until", "hold_until", "holdUntil") !== undefined ? Number(pick("23_hold_until", "hold_until", "holdUntil")) : null,
    hold_used: Boolean(pick("24_hold_used", "hold_used", "holdUsed")),
    parties_ahead_at_join: Math.max(0, Number(pick("28_parties_ahead_at_join", "parties_ahead_at_join", "parties_ahead") || 0)),
    available_tables_at_join: Math.max(0, Number(pick("29_available_tables_at_join", "available_tables_at_join") || 0)),
    total_tables_at_join: Math.max(1, Number(pick("30_total_tables_at_join", "total_tables_at_join") || 0)),
    occupied_tables_at_join: Math.max(0, Math.max(1, Number(pick("30_total_tables_at_join", "total_tables_at_join") || 1)) - Math.max(0, Number(pick("29_available_tables_at_join", "available_tables_at_join") || 0))),
    access_token_hash: pick("26_access_token_hash", "access_token_hash"),
    share_token_hash: pick("27_share_token_hash", "share_token_hash"),
    access_token_expires_at: pick("31_access_token_expires_at", "access_token_expires_at"),
    share_token_expires_at: pick("32_share_token_expires_at", "share_token_expires_at")
  };

  // Preserve any legacy/auxiliary fields the UI still relies on (delay_mins,
  // parties_ahead, *_at ms stamps, arrival_status, etc.) while dropping the
  // numbered storage keys so API responses stay clean.
  for (const [key, value] of Object.entries(raw)) {
    if (/^\d{2}_/.test(key)) continue;
    if (entry[key] === undefined) entry[key] = value;
  }
  // "stars" was a legacy duplicate of rating; never surface it.
  delete entry.stars;
  return entry;
}

// Map a canonical (unprefixed) queue entry to the numbered 22-field Firestore
// document. Missing *_ist strings are derived from their ms timestamps.
function toNumberedEntry(entry) {
  const e = entry || {};
  const chanRaw = e.channel || e.entry_type || "remote";
  const channel = chanRaw === "walkin" || chanRaw === "walk-in" || chanRaw === "walk_in" ? "walk_in" : "remote";
  const guestName = e.guest_name || e.customer_name || "";
  const joinedMs = e.joined_at_ms !== undefined && e.joined_at_ms !== null
    ? Number(e.joined_at_ms)
    : (e.joined_at !== undefined && e.joined_at !== null ? Number(e.joined_at) : Date.now());
  const ist = (ms) => (ms === undefined || ms === null || ms === "" ? null : formatIST(ms));
  const promised = e.promised_wait_mins !== undefined ? e.promised_wait_mins : (e.estimated_wait_mins || 0);

  const numbered = {
    "01_ticket_number": e.ticket_number || "",
    "02_restaurant_id": e.restaurant_id || "",
    "03_restaurant_name": e.restaurant_name || "",
    "04_guest_name": guestName,
    "05_phone": e.phone || "",
    "06_party_size": Number(e.party_size || 2),
    "07_seating_pref": e.seating_pref || "First Available",
    "08_special_requests": e.special_requests || "",
    "09_channel": channel,
    "10_status": e.status || "waiting",
    "11_has_arrived": Boolean(e.has_arrived),
    "12_promised_wait_mins": Number(promised || 0),
    "device_id": String(e.device_id || ""),
    "source": normalizeSource(e.source, channel),
    "isRealHuman": Boolean(e.isRealHuman),
    "13_joined_time_ist": e.joined_time_ist || ist(joinedMs) || "",
    "14_arrived_time_ist": e.arrived_time_ist || ist(e.arrived_at) || null,
    "15_notified_time_ist": e.notified_time_ist || ist(e.notified_at) || null,
    "16_seated_time_ist": e.seated_time_ist || ist(e.seated_at) || null,
    "17_actual_wait_mins": e.actual_wait_mins === undefined || e.actual_wait_mins === null ? null : Number(e.actual_wait_mins),
    "delay_mins": Number(e.delay_mins || 0),
    "18_rated": Boolean(e.rated),
    "19_rating": e.rating === undefined || e.rating === null ? null : Number(e.rating),
    "20_review_comment": e.review_comment || e.comment || "",
    "21_rated_time_ist": e.rated_time_ist || ist(e.rated_at) || null,
    "22_joined_at_ms": joinedMs,
    "23_hold_until": e.holdUntil !== undefined && e.holdUntil !== null ? Number(e.holdUntil) : null,
    "24_hold_used": Boolean(e.hold_used),
    "28_parties_ahead_at_join": Math.max(0, Number(e.parties_ahead_at_join || e.parties_ahead || 0)),
    "29_available_tables_at_join": Math.max(0, Number(e.available_tables_at_join || 0)),
    "30_total_tables_at_join": Math.max(1, Number(e.total_tables_at_join || 0)),
    "26_access_token_hash": e.access_token_hash || "",
    "27_share_token_hash": e.share_token_hash || "",
    "31_access_token_expires_at": e.access_token_expires_at || null,
    "32_share_token_expires_at": e.share_token_expires_at || null
  };
  return numbered;
}

// Read helpers that normalize on the way out so callers always get the
// canonical unprefixed shape regardless of how the document is stored.
// Legacy "AI ghost queue" tickets (ticket_number "WM-G*", or any ticket that is
// not a verified real human) must NEVER be displayed, counted, or written. They
// were produced by the removed simulation worker and survive only as stale
// Firestore documents. Real join/walk-in tickets always set isRealHuman:true and
// receive a "WM-<digits>" number, so this filter never hides a genuine diner.
function isGhostTicket(entry) {
  if (!entry) return false;
  const num = String(entry.ticket_number || "").trim().toUpperCase();
  if (num.startsWith("WM-G")) return true;
  if (num && entry.isRealHuman !== true) return true;
  return false;
}

// ---------------------------------------------------------------------------
// Auto-expiry for stale unarrived tickets.
//
// A ticket that is still "waiting" and whose diner has NOT clicked "I've
// Arrived at the Venue" (has_arrived !== true) is expired once its join age
// exceeds the expiration window:
//   windowMins = Math.max(estimated_wait_mins + 20, 45)
// (i.e. estimated wait + 20 minutes, with a hard 45-minute floor).
//
// Expired tickets are persisted as status="expired" in Firestore and are
// excluded from every active queue count so they never inflate diner numbers.
// ---------------------------------------------------------------------------
function ticketExpiryWindowMins(entry) {
  const waitMins = Number(entry.estimated_wait_mins || entry.promised_wait_mins || 0);
  return Math.max(waitMins + 20, 45);
}

function ticketExpiredAt(entry) {
  const joinedMs = Number(entry.joined_at || entry.created_at || Date.now());
  if (!Number.isFinite(joinedMs) || joinedMs <= 0) return Date.now() + ticketExpiryWindowMins(entry) * 60000;
  return joinedMs + ticketExpiryWindowMins(entry) * 60000;
}

function isStaleUnarrivedTicket(entry) {
  if (!entry) return false;
  const st = String(entry.status || "").toLowerCase();
  if (st !== "waiting") return false;
  if (entry.has_arrived === true) return false;
  return Date.now() > ticketExpiredAt(entry);
}

// Evaluate hold expiry server-side. Returns the (possibly mutated) entry with
// status="expired" when a hold has elapsed and the diner has not arrived.
function checkHoldExpiry(entry) {
  if (!entry) return entry;
  if (entry.status === "expired") return entry;
  if (entry.has_arrived === true) return entry;
  const holdUntil = Number(entry.holdUntil || 0);
  if (holdUntil && Date.now() > holdUntil) {
    entry.status = "expired";
    entry.expired = true;
  }
  return entry;
}

function isActiveTicketStatus(status) {
  const st = String(status || "").toLowerCase();
  return st === "waiting" || st === "arrived" || st === "delayed" || st === "notified";
}

// Expire every stale unarrived ticket in `entries`, persisting status="expired"
// to Firestore, refreshing affected restaurant aggregates, and returning the
// entries (expired ones now marked "expired") plus the set of expired ids.
async function expireStaleUnarrivedTickets(entries) {
  const now = Date.now();
  const expiredIds = [];
  const affectedRestaurants = new Set();
  const out = [];
  for (const raw of entries) {
    const entry = normalizeQueueEntry(raw);
    if (isStaleUnarrivedTicket(entry)) {
      entry.status = "expired";
      entry["10_status"] = "expired";
      expiredIds.push(entry.id);
      if (entry.restaurant_id) affectedRestaurants.add(entry.restaurant_id);
      try {
        const merged = await safeUpdate("queue_entries", entry.id, { status: "expired", expired: true, expired_at: now });
        entry.status = merged.status;
        entry.expired = merged.expired;
        // Phase 1.1: record expired ticket in history. Only fires when a ticket
        // is actually being expired (not on every read). Idempotent via h_<ticket_id>.
        await recordTerminalTransition(merged, "expired", Date.now()).catch((err) => {
          console.warn("history write failed for expired ticket:", entry.id, err.message || err);
        });
      } catch (err) {
        console.error("expireStaleUnarrivedTickets: failed to persist", entry.id, err);
      }
    }
    out.push(entry);
  }
  for (const restId of affectedRestaurants) {
    try { await updateRestaurantAggregates(restId); } catch (err) { /* aggregates best-effort */ }
  }
  return { entries: out, expiredIds };
}

async function fetchQueueEntries() {
  try {
    const docs = await listCollection("queue_entries");
    return docs.map(normalizeQueueEntry).filter(e => !isGhostTicket(e));
  } catch (error) {
    if (isMemoryFallbackActive()) {
      return [];
    }
    throw error;
  }
}

async function fetchQueueEntry(id) {
  try {
    const doc = await getDocument("queue_entries", id);
    const normalized = normalizeQueueEntry(doc);
    return isGhostTicket(normalized) ? null : normalized;
  } catch (error) {
    if (isMemoryFallbackActive()) {
      return null;
    }
    throw error;
  }
}

// Force the seated invariants (status = seated, has_arrived = true, seated IST
// populated) used by both the owner "Seat" action and any rating submission.
function markSeated(updates) {
  const now = Date.now();
  updates.status = "seated";
  updates.has_arrived = true;
  if (!updates.arrived_at) updates.arrived_at = now;
  if (!updates.arrived_time_ist) updates.arrived_time_ist = formatIST(updates.arrived_at);
  if (!updates.seated_at) updates.seated_at = now;
  if (!updates.seated_time_ist) updates.seated_time_ist = formatIST(updates.seated_at);
  return updates;
}

// Returns ONLY Firestore queue entries (no in-memory merge).
// In-memory fallbacks REMOVED: all live data must come from Firestore.
function allQueueEntries(firestoreEntries) {
  const byId = {};
  for (const entry of (firestoreEntries || [])) {
    const normalized = normalizeQueueEntry(entry);
    if (normalized && normalized.id) byId[normalized.id] = normalized;
  }
  return Object.values(byId);
}

// Strict Firestore commit: throws on ANY error, NO memory fallback.
// Callers must handle errors explicitly - no silent degradation.
async function safeCommit(writes) {
  return await commitWrites(writes);
}

// ---------------------------------------------------------------------------
// Permanent, monotonic ticket-number generator.
// A guest's ticketNumber (e.g. "WM-101") is generated EXACTLY ONCE, at the
// moment they join (customer Join-Queue form or host add_walkin), and is then
// stored verbatim inside the Firestore queue document (01_ticket_number). It is
// NEVER recomputed, renumbered, or derived from the queue array index/length
// afterward. queueRank (#1, #2, ...) is a separate, purely dynamic value.
//
// The number comes from a single Firestore atomic counter document
// (counters/ticket_seq). A commit with a `transform` + `increment` is atomic
// across concurrent Vercel invocations, so two guests joining at the same
// instant can never receive the same ticketNumber. The transform creates the
// counter document on first use (starting from 0 -> first number is 101).
// If Firestore is unreachable, the error propagates - NO memory fallback.
// ---------------------------------------------------------------------------

async function nextTicketNumber() {
  const counterDoc = `projects/${PROJECT_ID}/databases/(default)/documents/counters/ticket_seq`;
  try {
    await commitWrites([
      {
        transform: {
          document: counterDoc,
          fieldTransforms: [{ fieldPath: "seq", increment: { integerValue: "1" } }]
        }
      }
    ]);
    // Read back the counter to get the current seq value after the atomic increment.
    // Firestore's commit response may not include transformResults in all cases,
    // so reading the document directly is more reliable.
    const counter = await getDocument("counters", "ticket_seq");
    const seq = Number(counter?.seq || 0);
    if (Number.isFinite(seq) && seq > 0) {
      return `WM-${100 + seq}`;
    }
    // Counter document wasn't created by transform (edge case), initialize it
    console.warn("nextTicketNumber: counter not found after increment, initializing");
    await safeCommit([setDocument("counters", "ticket_seq", { seq: 1 })]);
    return "WM-101";
  } catch (error) {
    console.error("nextTicketNumber: Firestore counter error:", error.message || error);
    throw new Error(`Failed to generate ticket number from Firestore counter: ${error.message || error}`);
  }
}

// Atomic dedup reservation: claims a short-lived reservation document for a
// (restaurant, guest name, party size) within the current dedup window using a
// Firestore currentDocument { exists: false } precondition. Two concurrent
// identical joins can never both win: the loser detects the conflict and hands
// back the winner's ticket instead of creating a duplicate queue entry.
// Returns true when this call won the reservation, false when another call
// already holds it for this window. Throws on unexpected store errors (fail
// closed: a duplicate is never silently risked).
async function claimDedupReservation(restaurantId, dedupName, dedupParty, windowMs) {
  const windowStart = Math.floor(Date.now() / windowMs) * windowMs;
  const key = String(restaurantId || "") + "|" + dedupName + "|" + String(dedupParty) + "|" + windowStart;
  const docId = "dd_" + encodeSegment(key).replace(/%/g, "_").slice(0, 280);
  const path = `projects/${PROJECT_ID}/databases/(default)/documents/dedup_reservations/${encodeSegment(docId)}`;
  try {
    await commitWrites([{
      set: {
        name: path,
        fields: toFirestoreFields({ restaurant_id: restaurantId, name: dedupName, party_size: Number(dedupParty || 0), window_start: windowStart, created_at: Date.now() }),
        currentDocument: { exists: false }
      }
    }]);
    return true;
  } catch (err) {
    if (err.status === 409 || err.code === "FAILED_PRECONDITION" || err.status === 400) return false;
    throw err;
  }
}

// Recompute and persist a restaurant's aggregate queue fields (queue_count,
// total_waiting_people, active_diners, occupied/available tables). 
// Throws on Firestore failure - NO silent memory fallback.
async function updateRestaurantAggregates(restaurantId) {
  const entries = await fetchQueueEntries();
  const allEntries = allQueueEntries(entries);
  const active = allEntries.filter(e => e.restaurant_id === restaurantId && isActiveTicketStatus(e.status));
  const queueCount = active.length;
  const totalWaitingPeople = active.reduce((s, e) => s + Number(e.party_size || 0), 0);
  const activeDiners = active.reduce((s, e) => s + Number(e.party_size || 0), 0);
  const seated = allEntries.filter(e => e.restaurant_id === restaurantId && e.status === "seated");
  const restaurant = await getRawRestaurant(restaurantId);
  if (!restaurant) return;
  const totalTables = Math.max(1, Number(restaurant.total_tables || 1));
  const occupiedTables = Math.min(totalTables, seated.length);
  const availableTables = Math.max(0, totalTables - occupiedTables);
  const aggregates = { queue_count: queueCount, total_waiting_people: totalWaitingPeople, active_diners: activeDiners, occupied_tables: occupiedTables, available_tables: availableTables };
  await safeCommit([setDocument("restaurants", restaurantId, { ...restaurant, ...aggregates })]);
}

async function recomputeReliabilityScore(restaurantId) {
  try {
    const entries = await fetchQueueEntries();
    const now = Date.now();
    const thirtyDaysAgo = now - 30 * 24 * 60 * 60 * 1000;
    // One restaurant's rated entries within a 30-day window.
    const rated = entries.filter(e =>
      e.restaurant_id === restaurantId && e.rated &&
      Number(e.rated_at || e.created_at || 0) >= thirtyDaysAgo
    );
    const ratingCount = rated.length;
    const restaurant = await getRawRestaurant(restaurantId);
    if (!restaurant) return;
    const updates = { ...restaurant };
    if (ratingCount > 0) {
      const avgRating = rated.reduce((s, e) => s + Number(e.rating || e.stars || 0), 0) / ratingCount;
      // Map avg 1-5 stars to a 0-100 reliability score (5 stars = 100).
      const score = Math.round((avgRating / 5) * 100);
      const grade = score >= 95 ? "A+" : score >= 90 ? "A" : score >= 80 ? "B" : "C";
      updates.reliability_score = score;
      updates.reliability_grade = grade;
      updates.total_verified_checkins = ratingCount;
      updates.average_rating = Math.round(avgRating * 10) / 10;
      updates.reliability_verdict = grade === "A+" ? "Exceptional" : grade === "A" ? "Highly Reliable" : grade === "B" ? "Reliable" : "Moderate";
    } else {
      // No rated check-ins yet: leave score null so the UI labels it "sample".
      updates.reliability_score = null;
      updates.reliability_grade = null;
      updates.total_verified_checkins = 0;
      updates.reliability_verdict = "Sample data";
    }
    await safeCommit([setDocument("restaurants", restaurantId, updates)]);
  } catch (err) {
    console.warn("Reliability recompute failed:", err);
  }
}

// Raw restaurant lookup from Firestore ONLY. Throws on failure - NO memory fallback.
async function getRawRestaurant(id) {
  try {
    const doc = await getDocument("restaurants", id);
    if (doc) return doc;
    return null;
  } catch (error) {
    if (isMemoryFallbackActive()) {
      return null;
    }
    throw error;
  }
}

function publicRestaurant(r) {
  return r;
}

async function ensureRestaurants() {
  try {
    const docs = await listCollection("restaurants");
    const publicRestaurants = docs.map(publicRestaurant);
    
    if (!publicRestaurants.length) {
      return [];
    }
    
    return publicRestaurants;
  } catch (error) {
    if (isMemoryFallbackActive()) {
      return [];
    }
    throw error;
  }
}

const PROTO_PROFILES = {
  "rest-1": { rush: [[8,11],[18,22]], peakP: [4,7], peakW: [22,34], offP: [2,3], offW: [12,18] },
  "rest-2": { rush: [[12,15],[19,23]], peakP: [5,8], peakW: [28,42], offP: [2,2], offW: [14,14] },
  "rest-3": { rush: [[19,25]], peakP: [6,9], peakW: [20,32], offP: [0,1], offW: [0,6] },
  "rest-4": { rush: [[17,24]], peakP: [4,7], peakW: [30,48], offP: [0,0], offW: [0,0] },
  "rest-5": { rush: [[9,11],[16,20]], peakP: [3,6], peakW: [10,18], offP: [1,1], offW: [5,5] },
  "rest-6": { rush: [[13,15],[20,22.5]], peakP: [3,5], peakW: [24,36], offP: [0,0], offW: [0,0] },
  "rest-7": { rush: [[12,15.5]], peakP: [6,9], peakW: [32,45], offP: [1,2], offW: [8,12] },
  "rest-8": { rush: [[8,11.5],[16,19]], peakP: [3,5], peakW: [12,20], offP: [0,0], offW: [0,0] },
  "rest-9": { rush: [[17,22]], peakP: [5,8], peakW: [25,38], offP: [2,2], offW: [10,10] },
  "rest-10": { rush: [[18,24]], peakP: [5,8], peakW: [16,26], offP: [0,0], offW: [0,0] },
  "rest-11": { rush: [[17,22]], peakP: [4,7], peakW: [12,20], offP: [0,1], offW: [3,8] },
  "rest-12": { rush: [[18,23]], peakP: [3,6], peakW: [18,30], offP: [1,2], offW: [8,14] }
};

function hashProfile(id) {
  let h = 0; for (let i = 0; i < String(id).length; i++) h = (h * 31 + String(id).charCodeAt(i)) >>> 0;
  const windows = [[[8,11],[18,22]],[[12,15],[19,23]],[[19,25]],[[17,24]],[[9,11],[16,20]]];
  return { rush: windows[h % windows.length], peakP: [3,6], peakW: [18,30], offP: [1,2], offW: [6,12] };
}

const VALID_MEAL_TIMES = ["Breakfast", "Lunch", "Snacks", "Dinner", "Late Night"];

const MEAL_RUSH_WINDOWS = {
  Breakfast: [[7, 11]],
  Lunch: [[12, 15]],
  Snacks: [[15, 17]],
  Dinner: [[18, 22]],
  "Late Night": [[22, 26]]
};

function rushWindowsForMealTimes(mealTimes) {
  const windows = [];
  for (const m of (mealTimes || [])) {
    if (MEAL_RUSH_WINDOWS[m]) windows.push(...MEAL_RUSH_WINDOWS[m]);
  }
  return windows.length ? windows : null;
}

function normalizeMealTimes(mealTimes) {
  if (!Array.isArray(mealTimes) || mealTimes.length === 0) return ["Lunch", "Dinner"];
  const cleaned = mealTimes.filter(m => VALID_MEAL_TIMES.includes(m));
  return cleaned.length ? cleaned : ["Lunch", "Dinner"];
}

// Mumbai IST peak windows: Lunch 13:00-15:00, Snacks 17:30-19:00, Dinner 20:00-22:30
function isMumbaiPeakWindow() {
  const d = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
  const t = d.getHours() * 60 + d.getMinutes();
  return [[13 * 60, 15 * 60], [17 * 60 + 30, 19 * 60], [20 * 60, 22 * 60 + 30]].some(([s, e]) => t >= s && t < e);
}

function calculateRealisticDuration(baseMinutes, partySize) {
  const sizeBuffer = partySize > 2 ? (partySize - 2) * 10 : 0;
  const variance = Math.floor(Math.random() * 31) - 10; // -10 .. +20
  return Math.max(30, baseMinutes + sizeBuffer + variance);
}

function defaultTables(n) {
  n = Math.max(1, Number(n || 1));
  const out = [];
  for (let i = 1; i <= n; i++) out.push({ id: `T${i}`, seats: i % 2 === 1 ? 2 : 4, freeAt: null });
  return out;
}

// Seat waiting customers into open tables without mutating the inputs.
// Arrival order is preserved. Returns { seated: [...], remaining: [...] }.
function processLiveQueue(queue, availableTables) {
  const ordered = [...queue];
  const remaining = [...ordered];
  const seated = [];
  for (const table of [...availableTables].sort((a, b) => a.seats - b.seats)) {
    const i = remaining.findIndex((c) => Number(c.size || 2) <= Number(table.seats));
    if (i !== -1) {
      seated.push({ customer: remaining[i], table });
      remaining.splice(i, 1);
    }
  }
  return { seated, remaining };
}

function restaurantMealTimes(restaurant) {
  const mt = restaurant.meal_times;
  return Array.isArray(mt) && mt.length ? mt : null;
}

function computePrototypeRestaurantMetrics(restaurant, realWaitingParties, realWaitingGuests) {
  const id = restaurant.id;
  const isOpen = Boolean(restaurant.is_queue_open);
  const manual = restaurant.manual_override_wait;
  const realP = Number(realWaitingParties || 0);
  const realG = Number(realWaitingGuests || 0);

  const mealTimes = restaurantMealTimes(restaurant);

  // Wait calculation uses ONLY real parties (to match /api/join and displayed queue_count)
  const availableTables = Math.max(1, Number(restaurant.available_tables || 0));
  const partiesAhead = Math.max(0, realP - availableTables);
  const estimated = getEstimatedWaitMinutes(restaurant, partiesAhead, availableTables);

  const activeDiners = realG;
  return {
    queue_count: realP,
    total_waiting_people: realG,
    estimated_wait_mins: estimated,
    algorithmic_wait_mins: estimated,
    has_manual_override: manual !== null && manual !== undefined,
    is_queue_open: isOpen,
    active_parties: realP,
    active_guests: activeDiners,
    active_diners: activeDiners,
    meal_slot: null,
    serves_current_slot: true,
  };
}

// ---------------------------------------------------------------------------
// SINGLE SHARED WAIT-TIME FORMULA
// Used by: browsing card (GET /api/restaurants), join endpoint (/api/queue/join),
// ticket display (/api/queue/ticket/:id), and frontend boarding pass.
// ---------------------------------------------------------------------------
// partiesAhead = count of active (waiting/notified/delayed) parties already in line
// before this guest. Does NOT include the joining guest.
// availableTables = restaurant.available_tables (tables free to seat new parties)
// basePrep = restaurant.base_prep_time (typical dining duration in minutes)
// Formula: wait = partiesAhead * (basePrep * 0.6), clamped to [5, 60]
// If manual_override_wait is set, use that instead (clamped to 60).
// ---------------------------------------------------------------------------
function getEstimatedWaitMinutes(restaurant, partiesAhead, availableTables) {
  const manual = restaurant.manual_override_wait;
  if (manual !== null && manual !== undefined) {
    return Math.min(60, Math.max(5, Number(manual)));
  }
  const basePrep = Number(restaurant.base_prep_time || 12);
  const perPartyMinutes = basePrep * 0.6;
  const wait = Math.floor(partiesAhead * perPartyMinutes);
  return Math.min(60, Math.max(5, wait));
}


async function getLiveStats(restaurant, queueEntries) {
  const active = queueEntries.filter(entry => entry.restaurant_id === restaurant.id && isActiveTicketStatus(entry.status));
  const queueCount = active.length;
  const people = active.reduce((sum, entry) => sum + Number(entry.party_size || 0), 0);
  const availableTables = Math.max(1, Number(restaurant.available_tables || 0));
  // Parties ahead of open tables = parties waiting beyond what tables can immediately seat
  const partiesAhead = Math.max(0, queueCount - availableTables);
  const estimated = getEstimatedWaitMinutes(restaurant, partiesAhead, availableTables);
  const manual = restaurant.manual_override_wait;
  return {
    queue_count: queueCount,
    total_waiting_people: people,
    estimated_wait_mins: estimated,
    algorithmic_wait_mins: estimated,
    has_manual_override: manual !== null && manual !== undefined,
    is_queue_open: Boolean(restaurant.is_queue_open)
  };
}

// ---------------------------------------------------------------------------
// Strict input validation for public/mutation endpoints. All checks are
// additive: they only reject malformed/oversized payloads and never alter
// valid login credentials or existing restaurant passwords.
// ---------------------------------------------------------------------------
function capString(value, max) {
  if (value === undefined || value === null) return value;
  const s = String(value);
  return s.length > max ? s.slice(0, max) : s;
}

function validateOversized(body) {
  if (body && body._oversized) return { ok: false, status: 413, error: "Request body too large." };
  if (body && body._malformedJson) return { ok: false, status: 400, error: "Malformed JSON body." };
  return null;
}

function validateJoinBody(body) {
  const err = validateOversized(body);
  if (err) return err;
  if (!body || !body.restaurant_id || typeof body.restaurant_id !== "string") {
    return { ok: false, status: 400, error: "restaurant_id is required." };
  }
  if (String(body.restaurant_id).length > 64) return { ok: false, status: 400, error: "restaurant_id too long." };
  if (!body.name || typeof body.name !== "string") {
    return { ok: false, status: 400, error: "name is required." };
  }
  if (String(body.name).length > 100) return { ok: false, status: 400, error: "name too long." };
  const partySize = Number(body.party_size);
  if (!Number.isFinite(partySize) || partySize < 1 || partySize > 20) {
    return { ok: false, status: 400, error: "party_size must be between 1 and 20." };
  }
  if (body.device_id && String(body.device_id).length > 128) {
    return { ok: false, status: 400, error: "device_id too long." };
  }
  if (body.seating_pref && String(body.seating_pref).length > 64) {
    return { ok: false, status: 400, error: "seating_pref too long." };
  }
  if (body.special_requests && String(body.special_requests).length > 500) {
    return { ok: false, status: 400, error: "special_requests too long." };
  }
  return null;
}

function validateReviewBody(body) {
  const err = validateOversized(body);
  if (err) return err;
  if (!body || !body.restaurantId || typeof body.restaurantId !== "string") {
    return { ok: false, status: 400, error: "restaurantId is required." };
  }
  if (String(body.restaurantId).length > 64) return { ok: false, status: 400, error: "restaurantId too long." };
  if (!body.restaurantName || typeof body.restaurantName !== "string") {
    return { ok: false, status: 400, error: "restaurantName is required." };
  }
  if (String(body.restaurantName).length > 120) return { ok: false, status: 400, error: "restaurantName too long." };
  const rating = Number(body.rating);
  if (!Number.isFinite(rating) || rating < 1 || rating > 5) {
    return { ok: false, status: 400, error: "rating must be between 1 and 5." };
  }
  if (body.comment && String(body.comment).length > 1000) {
    return { ok: false, status: 400, error: "comment too long." };
  }
  if (body.ticket_id && String(body.ticket_id).length > 128) {
    return { ok: false, status: 400, error: "ticket_id too long." };
  }
  return null;
}

function validatePasswordBody(body, field = "password") {
  const err = validateOversized(body);
  if (err) return err;
  if (!body || body[field] === undefined || body[field] === null) {
    return { ok: false, status: 400, error: field + " is required." };
  }
  if (String(body[field]).length > 128) return { ok: false, status: 400, error: field + " too long." };
  return null;
}

async function route(request, response, pathParts) {
  const normalized = pathParts[0] === "api" ? pathParts : ["api", ...pathParts];
  const path = `/${normalized.join("/")}`;

  // Reject oversized / malformed bodies early for mutating endpoints.
  const body = await parseBody(request);
  const oversized = validateOversized(body);
  if (oversized) return send(response, oversized.status, oversized);


  if (request.method === "OPTIONS") return send(response, 204, {});

  // Diagnostic: reports the active storage backend and live data counts
  if (request.method === "GET" && path === "/api/health/storage") {
    let storage = "firebase_firestore";
    let reason = null;
    try {
      await getAccessToken();
      await listCollection("restaurants");
    } catch (error) {
      storage = "firebase_unreachable";
      reason = String(error.message || error || "Firebase unreachable");
      return send(response, 200, {
        storage,
        storage_status: "error",
        reason,
        demo_mode: String(process.env.DEMO_MODE || "").toLowerCase() === "true",
        restaurants: 0,
        active_queue_entries: 0,
      firestore_project_id: getProjectId()
    });
  }

  // CSP violation report target (report-uri in the HTML meta policy). Same-origin
  // only. Logs the report (structured, secrets redacted) and returns 204. Never
  // stores sensitive page data; external CSP collection is a Phase 9 item.
  if (request.method === "POST" && path === "/api/csp-report") {
    const report = (body && body["csp-report"]) || body || {};
    logger.warn("csp_violation", path, {
      directive: report.directive || null,
      blocked_uri: report.blocked_uri || null,
      status_code: report.status_code || null,
      referrer: report.referrer || null,
      effective_directive: report.effective_directive || null
    });
    return send(response, 204, {});
  }

    const restaurants = await listCollection("restaurants");
    const entries = await fetchQueueEntries();
    const activeQueue = entries.filter(e => isActiveTicketStatus(e.status));
    return send(response, 200, {
      storage,
      storage_status: storage === "firebase_firestore" ? "firebase" : "error",
      reason,
      demo_mode: String(process.env.DEMO_MODE || "").toLowerCase() === "true",
      restaurants: restaurants.length,
      active_queue_entries: activeQueue.length,
      firestore_project_id: getProjectId()
    });
  }

  // Quick health check endpoint for production monitoring
  if (request.method === "GET" && path === "/api/health") {
    let firestore_ok = false;
    let firestore_error = null;
    try {
      await getAccessToken();
      await listCollection("restaurants");
      firestore_ok = true;
    } catch (error) {
      firestore_error = String(error.message || error || "Firebase unreachable");
    }
    return send(response, firestore_ok ? 200 : 503, {
      status: firestore_ok ? "ok" : "degraded",
      storage: "firebase_firestore",
      storage_status: firestore_ok ? "firebase" : "error",
      firestore: firestore_ok ? "connected" : "unreachable",
      firestore_error,
      reason: firestore_error,
      timestamp: new Date().toISOString(),
      timestamp_ist: new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) + ' IST',
      firestore_project_id: getProjectId()
    });
  }

  if (request.method === "GET" && path === "/api/restaurants") {
    // Run the three independent data fetches in parallel instead of waiting on
    // each one sequentially. None depends on the others.
    // getDocument("settings", "global_announcement") is wrapped to ignore errors
    // (matches original behavior: missing/non-critical setting must not break the read path).
    const [restaurants, firestoreEntriesRaw, g] = await Promise.all([
      ensureRestaurants(),
      fetchQueueEntries(),
      (async () => {
        try { return await getDocument("settings", "global_announcement"); }
        catch { return null; }
      })()
    ]);
    let globalAnnouncement = "";
    if (g && g.value !== undefined) globalAnnouncement = String(g.value);
    // Stale unarrived tickets are filtered out in JavaScript only on the read
    // path. No Firestore writes are performed here so a read never stalls on
    // writes (matches the /api/founder/queues fix). Active-count correctness is
    // preserved because getLiveStats / computePrototypeRestaurantMetrics count
    // only active statuses via isStaleUnarrivedTicket / isActiveTicketStatus.
    let queueEntries = allQueueEntries(firestoreEntriesRaw).filter(e => !isStaleUnarrivedTicket(e));
    const result = [];
    for (const restaurant of restaurants) {
      const realActive = queueEntries.filter(entry => entry.restaurant_id === restaurant.id && isActiveTicketStatus(entry.status));
      const realParties = realActive.length;
      const realGuests = realActive.reduce((s,e)=>s+Number(e.party_size||0),0);
      const activeDinerEntries = queueEntries.filter(entry => entry.restaurant_id === restaurant.id && isActiveTicketStatus(entry.status));
      const realActiveDiners = activeDinerEntries.reduce((s,e)=>s+Number(e.party_size||0),0);
      const liveStats = await getLiveStats(restaurant, queueEntries);
      const metrics = computePrototypeRestaurantMetrics(restaurant, realParties, realGuests);
      liveStats.estimated_wait_mins = metrics.estimated_wait_mins;
      liveStats.queue_count = realParties;
      liveStats.total_waiting_people = realGuests;
      result.push({ ...sanitizeRestaurant(restaurant), live_stats: liveStats, active_diners: metrics.active_diners || realActiveDiners, reliability: reliabilityFromRestaurant(restaurant), announcement: restaurant.announcement || '' });
    }
    const body = { 
      restaurants: result,
      global_announcement: globalAnnouncement,
      storage_status: "firebase",
      storage_backend: "firebase"
    };
    return send(response, 200, body);
  }

  if (request.method === "GET" && path.startsWith("/api/restaurants/")) {
    const id = normalized[normalized.length - 1];
    const restaurant = await findRestaurantById(id);
    if (!restaurant) return send(response, 404, { error: "Restaurant not found" });
    // Use aggregate fields from restaurant document (no queue_entries scan)
    const queueCount = Number(restaurant.queue_count || 0);
    const totalWaitingPeople = Number(restaurant.total_waiting_people || 0);
    const activeDiners = Number(restaurant.active_diners || 0);
    const occupiedTables = Number(restaurant.occupied_tables || 0);
    const availableTables = Number(restaurant.available_tables || 0);
    const basePrep = Number(restaurant.base_prep_time || 12);
    const manual = restaurant.manual_override_wait;
    // IST time-of-day baseline (pure math, zero Firestore writes) layered on top
    // of the real stored queue count for realistic wait times by meal window.
    const metrics = computePrototypeRestaurantMetrics(restaurant, queueCount, totalWaitingPeople);
    let algorithmic = metrics.estimated_wait_mins;
    const estimated = manual !== null && manual !== undefined ? Math.min(60, Number(manual)) : algorithmic;
    const liveStats = {
      queue_count: queueCount,
      total_waiting_people: totalWaitingPeople,
      estimated_wait_mins: estimated,
      algorithmic_wait_mins: algorithmic,
      has_manual_override: manual !== null && manual !== undefined,
      is_queue_open: Boolean(restaurant.is_queue_open)
    };
    return sendPublic(response, 200, { ...sanitizeRestaurant(restaurant), live_stats: liveStats, active_diners: activeDiners, occupied_tables: occupiedTables, available_tables: availableTables, reliability: reliabilityFromRestaurant(restaurant), announcement: restaurant.announcement || '' });
  }

  if (request.method === "POST" && (path === "/api/host/verify-password" || /^\/api\/restaurants\/[^/]+\/verify-password$/.test(path))) {
    const restId = body.restaurant_id;
    const pwdErr = validatePasswordBody(body, "password");
    if (pwdErr) return send(response, pwdErr.status, { error: pwdErr.error });
    if (!restId || typeof restId !== "string" || String(restId).length > 64) {
      return send(response, 400, { error: "restaurant_id is required." });
    }
    const password = String(body.password || "").trim();
    let restaurant = null;
    let firestoreFailed = false;
    try {
      restaurant = await findRestaurantById(restId);
    } catch (error) {
      firestoreFailed = true;
      console.warn(`[verify-password] Firestore read failed for ${restId}:`, error.message || error);
    }
    if (!restaurant) return send(response, 404, { ok: false, valid: false, authenticated: false, success: false, error: "Restaurant not found" });
    const result = await verifyRestaurantPassword(restaurant, password);
    const ok = result === true || (result && result.ok === true);
    const needsRehash = result && result.needsRehash === true;
    if (!ok) {
      return send(response, 401, { ok: false, valid: false, authenticated: false, success: false, error: "Incorrect restaurant password." });
    }
    // Rehash legacy SHA-256 password to bcrypt and persist (best-effort).
    if (needsRehash) {
      try {
        const newHash = await auth.hashPassword(password);
        await safeCommit([setDocument("restaurants", restaurant.id, { ...restaurant, password_hash: newHash })]);
      } catch (rehashErr) {
        console.warn(`[verify-password] bcrypt rehash failed for ${restId}:`, rehashErr.message || rehashErr);
      }
    }
    return send(response, 200, { ok: true, valid: true, authenticated: true, success: true, message: "Access granted.", firestore_unavailable: firestoreFailed });
  }

  // ---------------------------------------------------------------------------
  // Restaurant owner session infrastructure (cookie-based, shared with _auth.js).
  // ---------------------------------------------------------------------------

  // Validate the owner session cookie and return the session, or null.
  async function getOwnerSession(request) {
    try {
      return await auth.requireOwnerSession(request);
    } catch {
      return null;
    }
  }

  // POST /api/host/login — verify restaurant credentials and create a
  // server-managed owner session with an HttpOnly SameSite=Strict cookie.
  if (request.method === "POST" && path === "/api/host/login") {
    const restId = body.restaurant_id;
    const pwdErr = validatePasswordBody(body, "password");
    if (pwdErr) return send(response, pwdErr.status, { error: pwdErr.error });
    if (!restId || typeof restId !== "string" || String(restId).length > 64) {
      return send(response, 400, { error: "restaurant_id is required." });
    }
    const password = String(body.password || "").trim();
    if (!password) return send(response, 400, { error: "Password is required." });

    let restaurant;
    try {
      restaurant = await findRestaurantById(restId);
    } catch (error) {
      return send(response, 503, { error: "Database unavailable." });
    }
    if (!restaurant) return send(response, 404, { error: "Restaurant not found" });

    const result = await verifyRestaurantPassword(restaurant, password);
    const ok = result === true || (result && result.ok === true);
    const needsRehash = result && result.needsRehash === true;
    if (!ok) return send(response, 401, { error: "Incorrect restaurant password." });

    // Rehash legacy SHA-256 password to bcrypt and persist (best-effort).
    if (needsRehash) {
      try {
        const newHash = await auth.hashPassword(password);
        await safeCommit([setDocument("restaurants", restaurant.id, { ...restaurant, password_hash: newHash })]);
      } catch (rehashErr) {
        console.warn(`[login] bcrypt rehash failed for ${restId}:`, rehashErr.message || rehashErr);
      }
    }

    const session = await auth.createSession(restaurant.id, auth.OWNER_ROLE);
    const secure = auth.isSecureConnection(request);
    const cookieHeader = auth.createOwnerSessionCookie(session.sessionId, secure);

    return send(response, 200, {
      ok: true,
      authenticated: true,
      restaurant_id: restaurant.id,
      role: "owner",
      message: "Owner session created."
    }, {
      "Set-Cookie": cookieHeader,
      "Access-Control-Allow-Credentials": "true"
    });
  }

  // POST /api/host/logout — revoke the current owner session and clear the cookie.
  if (request.method === "POST" && path === "/api/host/logout") {
    try { auth.assertSameOrigin(request); } catch (err) {
      return send(response, err.status || 403, { error: err.message || "Origin mismatch." });
    }
    const sessionId = auth.getOwnerSessionCookieFromRequest(request);
    if (sessionId) {
      try { await auth.revokeSession(sessionId); } catch { /* ignore */ }
    }
    const secure = auth.isSecureConnection(request);
    return send(response, 200, { ok: true, message: "Logged out." }, {
      "Set-Cookie": auth.clearOwnerSessionCookie(secure),
      "Access-Control-Allow-Credentials": "true"
    });
  }

  // GET /api/host/session — return the current owner session (for frontend
  // session restoration) or 401 if none.
  if (request.method === "GET" && path === "/api/host/session") {
    const session = await getOwnerSession(request);
    if (!session) return send(response, 401, { error: "No active owner session." });
    return send(response, 200, {
      ok: true,
      authenticated: true,
      restaurant_id: session.principalId,
      role: session.role,
      expires_at: session.expiresAt
    });
  }

  if (request.method === "POST" && path === "/api/customer/lead") {
    // Zero-cost lead capture: store the diner's verified +91 number in the
    // customer_leads collection with an IST timestamp. Service-account write,
    // so no client Firebase config and no security-rule changes needed.
    const phone = String(body.phone || "").trim();
    if (!/^\+91[6-9]\d{9}$/.test(phone)) {
      return send(response, 400, { error: "Invalid phone number. Use a 10-digit Indian mobile starting with 6–9." });
    }
    const leadId = `lead-${String(Date.now()).slice(-8)}-${Math.floor(1000 + Math.random() * 9000)}`;
    const now = Date.now();
    await safeCommit([setDocument("customer_leads", leadId, {
      phone,
      source: String(body.source || "landing"),
      created_at: now,
      created_at_ist: new Date(now).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }) + ' IST'
    })]);
    return send(response, 200, { success: true, lead_id: leadId, phone });
  }

  if (request.method === "POST" && path === "/api/queue/join") {
    const joinErr = validateJoinBody(body);
    if (joinErr) return send(response, joinErr.status, { error: joinErr.error });
    const restaurant = await findRestaurantById(body.restaurant_id);
    if (!restaurant) return send(response, 404, { error: "Invalid restaurant" });
    if (!restaurant.is_queue_open) return send(response, 400, { error: "Queue is currently closed" });

    // Handle background re-sync (_rejoin flag from frontend after cold start)
    if (body._rejoin && body._original_ticket_id) {
      const existingTicket = await fetchQueueEntry(body._original_ticket_id);
      if (existingTicket) {
        // Ticket exists, return it with the same ID
        const promised = existingTicket.promised_wait_mins ?? existingTicket.estimated_wait_mins ?? null;
        return send(response, 200, { success: true, ticket_id: body._original_ticket_id, ticket_number: existingTicket.ticket_number, estimated_wait_mins: promised, promised_wait_mins: promised, message: "Ticket re-synced." });
      }
      // If original ticket truly gone, fall through to create new (but this shouldn't happen with localStorage persistence)
    }

    const firestoreEntries = await fetchQueueEntries();
    const entries = allQueueEntries(firestoreEntries);

    // Enforce one active ticket per device: a device that already holds an
    // active (waiting / arrived, not expired) ticket at ANY restaurant cannot
    // join a second queue.
    const deviceId = String(body.device_id || "").trim();
    if (!deviceId) {
      return send(response, 400, { error: "device_id is required." });
    }
    const existingActive = entries.find(entry =>
      String(entry.device_id || "") === deviceId && isActiveTicketStatus(entry.status)
    );
    if (existingActive) {
      return send(response, 409, {
        success: false,
        blocked: true,
        error: `You already have an active ticket (#${existingActive.ticket_number} at ${existingActive.restaurant_name}). Finish or leave your current queue before joining another.`,
        existing_ticket: {
          id: existingActive.id,
          ticket_number: existingActive.ticket_number,
          restaurant_id: existingActive.restaurant_id,
          restaurant_name: existingActive.restaurant_name,
          status: existingActive.status
        }
      });
    }

    // Strict 60-second deduplication on real customer joins:
    // restaurantId + guestName + partySize. Prevents accidental double-submits
    // from creating duplicate queue entries.
    const DEDUP_WINDOW_MS = 60 * 1000;
    const dedupNow = Date.now();
    const dedupName = String(body.name || "").trim().toLowerCase();
    const dedupParty = Number(body.party_size || 2);
    const duplicateEntry = entries.find(entry =>
      entry.restaurant_id === body.restaurant_id &&
      ["waiting", "notified", "delayed"].includes(entry.status) &&
      String(entry.customer_name || entry.guest_name || "").trim().toLowerCase() === dedupName &&
      Number(entry.party_size || 0) === dedupParty &&
      Number(entry.joined_at || 0) > 0 &&
      dedupNow - Number(entry.joined_at) <= DEDUP_WINDOW_MS
    );
    if (duplicateEntry) {
      return send(response, 200, {
        success: true,
        duplicate: true,
        ticket_id: duplicateEntry.id,
        ticket_number: duplicateEntry.ticket_number,
        estimated_wait_mins: duplicateEntry.promised_wait_mins ?? duplicateEntry.estimated_wait_mins ?? null,
        promised_wait_mins: duplicateEntry.promised_wait_mins ?? duplicateEntry.estimated_wait_mins ?? null,
        parties_ahead: duplicateEntry.parties_ahead ?? 0,
        position_in_line: (duplicateEntry.parties_ahead ?? 0) + 1,
        message: "You already have an active spot for this party."
      });
    }

    // Atomic reservation so two concurrent identical joins (same restaurant,
    // name and party within the window) can never both create a ticket. The
    // loser hands back the winner's ticket instead of duplicating it.
    const dedupWon = await claimDedupReservation(body.restaurant_id, dedupName, dedupParty, DEDUP_WINDOW_MS);
    if (!dedupWon) {
      const fresher = await fetchQueueEntries();
      const raced = allQueueEntries(fresher).find(entry =>
        entry.restaurant_id === body.restaurant_id &&
        ["waiting", "notified", "delayed"].includes(entry.status) &&
        String(entry.customer_name || entry.guest_name || "").trim().toLowerCase() === dedupName &&
        Number(entry.party_size || 0) === dedupParty
      );
      if (raced) {
        return send(response, 200, {
          success: true,
          duplicate: true,
          ticket_id: raced.id,
          ticket_number: raced.ticket_number,
          estimated_wait_mins: raced.promised_wait_mins ?? raced.estimated_wait_mins ?? null,
          promised_wait_mins: raced.promised_wait_mins ?? raced.estimated_wait_mins ?? null,
          parties_ahead: raced.parties_ahead ?? 0,
          position_in_line: (raced.parties_ahead ?? 0) + 1,
          message: "You already have an active spot for this party."
        });
      }
      // Reservation holder may have failed before writing: allow this join.
    }

    // Compute the exact same wait calculation that the restaurant discovery
    // card (GET /api/restaurants) shows, so the Digital Boarding Pass starts
    // at the promised wait time. We compute partiesAhead as the number of
    // active parties already in line beyond what available tables can seat.
    const realActive = entries.filter(entry => entry.restaurant_id === body.restaurant_id && ["waiting","notified","delayed"].includes(entry.status));
    const realParties = realActive.length;
    const realGuests = realActive.reduce((sum, entry) => sum + Number(entry.party_size || 0), 0);
    const availableTables = Math.max(1, Number(restaurant.available_tables || 0));
    const partiesAheadOfTables = Math.max(0, realParties - availableTables);
    const promisedWait = getEstimatedWaitMinutes(restaurant, partiesAheadOfTables, availableTables);

    const revTs = String(9999999999999 - Date.now()).padStart(13, "0");
    const ticketId = `q-${revTs}-${Math.floor(100 + Math.random() * 900)}`;
    // Permanent ticket number, generated once from the atomic counter. Never
    // derived from entries.length or the queue index, so it never changes.
    const ticketNumber = await nextTicketNumber();
    // Defensive: a real human ticket must never carry the retired ghost prefix.
    if (String(ticketNumber).toUpperCase().startsWith("WM-G")) {
      return send(response, 500, { error: "Refused to issue a ghost ticket number." });
    }
    const joinedAt = Date.now();
    const expiresAt = joinedAt + TOKEN_TTL_MS;
    const partySize = Number(body.party_size || 2);
    // Entry channel: "walk_in" when the diner is already at the venue (QR/deep
    // link or the in-modal channel selector), otherwise "remote".
    const isWalkin = body.entry_type === "walk_in" || body.entry_type === "walkin" || body.channel === "walk_in";
    // parties_ahead stored on ticket = total active parties already in line (for display)
    const partiesAhead = realParties;
    // Cryptographically random, ticket-specific access tokens (256-bit each).
    // Raw values are returned to the customer exactly once (below); only hashes
    // and expiry are persisted.
    const accessTokenRaw = generateToken();
    const shareTokenRaw = generateToken();
    const ticket = {
      id: ticketId,
      ticket_number: ticketNumber,
      restaurant_id: body.restaurant_id,
      restaurant_name: restaurant.name || "",
      customer_name: String(body.name).trim(),
      phone: String(body.phone || ""),
      party_size: partySize,
      seating_pref: body.seating_pref || "First Available",
      special_requests: body.special_requests || "",
      "09_channel": isWalkin ? "walk_in" : "remote",
      channel: isWalkin ? "walk_in" : "remote",
      entry_type: isWalkin ? "walk_in" : "remote",
      source: (isWalkin ? "walk-in" : "remote"),
      status: "waiting",
      device_id: deviceId,
      estimated_wait_mins: promisedWait,
      promised_wait_mins: promisedWait,
      actual_wait_mins: 0,
      createdAt: joinedAt,
      joined_at: joinedAt,
      joined_time_ist: new Date(joinedAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }) + ' IST',
      notified_at: null,
      arrived_at: null,
      arrived_time_ist: null,
      seated_at: null,
      seated_time_ist: null,
      has_arrived: false,
      delay_mins: 0,
      parties_ahead: partiesAhead,
      isRealHuman: true,
      access_token_hash: hashToken(accessTokenRaw),
      share_token_hash: hashToken(shareTokenRaw),
      access_token_expires_at: expiresAt,
      share_token_expires_at: expiresAt
    };
    await safeCommit([setDocument("queue_entries", ticketId, toNumberedEntry(ticket))]);
    return send(response, 200, { success: true, ticket_id: ticketId, ticket_number: ticketNumber, estimated_wait_mins: promisedWait, promised_wait_mins: promisedWait, parties_ahead: partiesAhead, position_in_line: partiesAhead + 1, access_token: accessTokenRaw, share_token: shareTokenRaw, message: `Spot confirmed! Your ticket is ${ticketNumber}.` });
  }

  if (request.method === "GET" && path.startsWith("/api/queue/ticket/")) {
    const id = pathParts[pathParts.length - 1];
    const ticket = await fetchQueueEntry(id);
    if (!ticket) return send(response, 404, { error: "Ticket not found" });

    // Customer ticket access is authorized ONLY by a valid access token bound
    // to this specific ticket. Ticket ID alone is never sufficient.
    const access = verifyTicketAccess(request, ticket);
    if (!access.ok) return send(response, access.status, { error: access.error });

    // Run hold expiry before any counts so host/diner views agree.
    const expiredEntry = checkHoldExpiry({ ...ticket });
    if (expiredEntry.status === "expired") {
      try {
        const merged = await safeUpdate("queue_entries", id, { status: "expired", expired: true, expired_at: Date.now() });
        ticket.status = merged.status;
        ticket.expired = merged.expired;
      } catch (err) {
        // Another writer already updated this ticket; re-fetch and continue.
        const refetched = await getDocument("queue_entries", id);
        if (refetched) { ticket.status = refetched.status; ticket.expired = refetched.expired === true; }
      }
    }

    // Auto-expire a stale unarrived ticket on read so the diner sees a clear
    // "Ticket Expired" state instead of a stuck waiting pass.
    if (isStaleUnarrivedTicket(ticket)) {
      const { entries } = await expireStaleUnarrivedTickets([ticket]);
      ticket.status = "expired";
      ticket.expired = true;
      Object.assign(ticket, entries[0] || {});
    }
    const restaurant = await getDocument("restaurants", ticket.restaurant_id);
    const firestoreEntries = await fetchQueueEntries();
    const entries = allQueueEntries(firestoreEntries);
    // Parties strictly ahead of this ticket (joined before this ticket) — expired
    // tickets are excluded by isActiveTicketStatus.
    const ahead = entries.filter(entry => entry.restaurant_id === ticket.restaurant_id && isActiveTicketStatus(entry.status) && Number(entry.joined_at) < Number(ticket.joined_at)).length;
    const position = ahead + 1;
    const elapsed = Math.floor((Date.now() - Number(ticket.joined_at || Date.now())) / 60000);
    const availableTables = Math.max(1, Number(restaurant?.available_tables || 0));
    // Parties ahead that must wait for tables = parties strictly ahead minus available tables
    const partiesAheadOfTables = Math.max(0, ahead - availableTables);
    // Promised wait using the SAME shared formula as discovery/join
    const promised = restaurant
      ? getEstimatedWaitMinutes(restaurant, partiesAheadOfTables, availableTables)
      : Number(ticket.promised_wait_mins ?? ticket.estimated_wait_mins ?? null);
    // When 0 parties ahead of tables, reflect venue base prep pace (5-10 mins)
    const promisedFinal = partiesAheadOfTables === 0
      ? (restaurant ? Math.max(5, Math.min(10, Number(restaurant.base_prep_time || 8))) : 8)
      : promised;
    // Remaining wait counts down from promised based on elapsed time; clamped.
    const rawRemaining = (ticket.status === "waiting" || ticket.status === "delayed")
      ? promisedFinal + Number(ticket.delay_mins ?? 0) - elapsed
      : 0;
    const dueNow = rawRemaining <= 0;
    const remaining = dueNow ? 0 : Math.max(1, rawRemaining);

    const serverNow = Date.now();
    // Adjust server_now for round-trip time (half of elapsed since nowMs was captured).
    const adjustedServerNow = serverNow - Math.max(0, Math.floor((serverNow - Date.now()) / 2));
    const holdUntil = Number(ticket.holdUntil || 0);
    // hold_active is true whenever holdUntil is in the future and the diner has
    // not arrived, regardless of status (so delayed tickets show their countdown).
    const holdActive = holdUntil > 0 && adjustedServerNow < holdUntil && !ticket.has_arrived;
    const holdRemainingMs = holdActive ? Math.max(0, holdUntil - adjustedServerNow) : 0;

    return send(response, 200, {
      ...publicTicketFields(ticket),
      position_in_line: position,
      parties_ahead: ahead,
      estimated_remaining_mins: remaining,
      promised_wait_mins: promisedFinal,
      estimated_wait_mins: promisedFinal,
      due_now: dueNow,
      is_table_near: ["waiting", "delayed"].includes(ticket.status) && (position <= 2 || remaining <= 7),
      is_table_ready: ticket.status === "notified",
      hold_active: holdActive,
      hold_remaining_ms: holdRemainingMs,
      restaurant: restaurant ? { name: restaurant.name, address: restaurant.address, category: restaurant.category, image_url: restaurant.image_url } : null
    });
  }

  // GET /api/queue/share/:token — read-only public share view.
  // Authorised by the separate share token (never the customer access token).
  // Returns ONLY queue position, wait and status — no customer PII, no tokens,
  // and no ability to cancel, delay or modify the ticket.
  if (request.method === "GET" && path.startsWith("/api/queue/share/")) {
    const rawToken = pathParts[pathParts.length - 1] || "";
    if (!rawToken) return send(response, 404, { error: "Share link not found" });
    const shareHash = hashToken(rawToken);

    const entries = await fetchQueueEntries();
    let match = null;
    for (const entry of entries) {
      const stored = String(entry.share_token_hash || "");
      if (!stored) continue;
      try {
        if (crypto.timingSafeEqual(Buffer.from(shareHash, "hex"), Buffer.from(stored, "hex"))) {
          match = entry;
          break;
        }
      } catch { /* length mismatch — not a match */ }
    }
    if (!match) return send(response, 404, { error: "Share link not found" });

    const st = String(match.status || "").toLowerCase();
    if (TERMINAL_STATUSES.has(st)) return send(response, 404, { error: "Share link not found" });
    const expiresAt = Number(match.share_token_expires_at || 0);
    if (expiresAt > 0 && Date.now() > expiresAt) return send(response, 404, { error: "Share link not found" });

    const restaurant = await getDocument("restaurants", match.restaurant_id);
    const firestoreEntries = await fetchQueueEntries();
    const allEntries = allQueueEntries(firestoreEntries);
    const ahead = allEntries.filter(entry => entry.restaurant_id === match.restaurant_id && isActiveTicketStatus(entry.status) && Number(entry.joined_at) < Number(match.joined_at)).length;
    const rank = ahead + 1;
    const elapsed = Math.floor((Date.now() - Number(match.joined_at || Date.now())) / 60000);
    const availableTables = Math.max(1, Number(restaurant?.available_tables || 0));
    const partiesAheadOfTables = Math.max(0, ahead - availableTables);
    const promised = restaurant
      ? getEstimatedWaitMinutes(restaurant, partiesAheadOfTables, availableTables)
      : Number(match.promised_wait_mins ?? match.estimated_wait_mins ?? null);
    const promisedFinal = partiesAheadOfTables === 0
      ? (restaurant ? Math.max(5, Math.min(10, Number(restaurant.base_prep_time || 8))) : 8)
      : promised;
    const rawRemaining = (match.status === "waiting" || match.status === "delayed")
      ? promisedFinal + Number(match.delay_mins ?? 0) - elapsed
      : 0;
    const wait = rawRemaining <= 0 ? 0 : Math.max(1, rawRemaining);

    return send(response, 200, { rank, wait, status: match.status });
  }

  if (request.method === "GET" && path.startsWith("/api/host/queue/")) {
    const id = pathParts[pathParts.length - 1];
    const restaurant = await findRestaurantById(id);
    if (!restaurant) return send(response, 404, { error: "Restaurant not found" });
    const session = await getOwnerSession(request);
    if (!session) return send(response, 401, { error: "Owner session required." });
    if (String(session.principalId) !== String(id)) return send(response, 403, { error: "Access denied: session restaurant does not match." });
    const firestoreQueue = await fetchQueueEntries();
    let queue = allQueueEntries(firestoreQueue);
    // Hold expiry: mark notified/delayed tickets whose holdUntil has passed as expired, and persist.
    const now = Date.now();
    for (const entry of queue) {
      if ((entry.status === "notified" || entry.status === "delayed") && !entry.has_arrived) {
        const holdUntil = Number(entry.holdUntil || 0);
        if (holdUntil > 0 && now > holdUntil) {
          entry.status = "expired";
          entry["10_status"] = "expired";
          entry.expired = true;
          entry.expired_at = now;
          try {
            const merged = await safeUpdate("queue_entries", entry.id, { status: "expired", expired: true, expired_at: now });
            entry.status = merged.status;
            entry.expired = merged.expired;
          } catch (err) { /* best-effort persist; in-memory state still reflects expiry */ }
        }
      }
    }
    // Stale unarrived expiry (waiting, not arrived, past window).
    const { entries: expiryResult } = await expireStaleUnarrivedTickets(queue);
    queue = expiryResult;
    // Active entries only — expired excluded from counts, ranks, and wait estimates.
    const entries = queue.filter(entry => entry.restaurant_id === id && entry.status !== "expired" && ["waiting", "notified", "delayed"].includes(entry.status)).sort((a, b) => Number(a.joined_at || 0) - Number(b.joined_at || 0));
    // Expired entries: only the last 60 minutes, capped at 20, newest first.
    const expiredEntries = queue
      .filter(entry => entry.restaurant_id === id && entry.status === "expired")
      .filter(entry => {
        const expTs = Number(entry.expired_at || entry.updated_at || entry.joined_at || 0);
        return expTs > 0 && now - expTs <= 60 * 60 * 1000;
      })
      .sort((a, b) => Number(b.expired_at || b.updated_at || b.joined_at || 0) - Number(a.expired_at || a.updated_at || a.joined_at || 0))
      .slice(0, 20);
    const liveStats = await getLiveStats(restaurant, entries);
    return send(response, 200, {
      restaurant: sanitizeRestaurant(restaurant),
      live_stats: liveStats,
      reliability: reliabilityFromRestaurant(restaurant),
      queue: entries.map((entry, index) => {
        const { access_token, share_token, ...safe } = entry;
        return { ...safe, position_rank: index + 1, is_table_near: index < 2 && ["waiting", "delayed"].includes(safe.status) };
      }),
      expired_queue: expiredEntries.map(entry => {
        const { access_token, share_token, ...safe } = entry;
        return { ...safe, expired: true };
      })
    });
  }

  // POST /api/founder/login — verify founder credential and create a
  // server-managed session (8-hour absolute / 30-minute idle) with an
  // HttpOnly SameSite=Strict cookie. Prevents session fixation by issuing a
  // fresh session id on every login.
  if (request.method === "POST" && path === "/api/founder/login") {
    const provided = String(body.password || "").trim();
    if (provided.length > 128) {
      return send(response, 400, { error: "Password too long." });
    }
    if (!provided) {
      return send(response, 401, { ok: false, success: false, authorized: false, error: "Missing password in request body." });
    }
    const ok = await auth.verifyFounderPassword(provided);
    if (!ok) {
      return send(response, 401, { ok: false, success: false, authorized: false, error: "Incorrect Founder password." });
    }
    // Fresh session id → prevents session fixation.
    const session = await auth.createSession(auth.FOUNDER_PRINCIPAL, auth.FOUNDER_ROLE);
    const secure = auth.isSecureConnection(request);
    return send(response, 200, {
      ok: true,
      success: true,
      authorized: true,
      message: "Founder session created."
    }, { "Set-Cookie": auth.createSessionCookie(session.sessionId, secure) });
  }

  // POST /api/founder/logout — revoke the server-side session and clear the
  // session cookie. Rejects CSRF-invalid origins.
  if (request.method === "POST" && path === "/api/founder/logout") {
    try {
      auth.assertSameOrigin(request);
    } catch (err) {
      return send(response, err.status || 403, { error: err.message || "Origin mismatch." });
    }
    const sessionId = auth.getSessionCookieFromRequest(request);
    if (sessionId) {
      try {
        await auth.revokeSession(sessionId);
      } catch {
        /* best-effort revocation */
      }
    }
    const secure = auth.isSecureConnection(request);
    return send(response, 200, { success: true, message: "Founder session revoked." }, { "Set-Cookie": auth.clearSessionCookie(secure) });
  }

  // GET /api/founder/session — returns the current Founder session principal
  // and role if a valid unexpired session cookie is present, otherwise 401.
  // Used by the frontend to restore founder UI state on page load without
  // storing any credential in browser storage.
  if (request.method === "GET" && path === "/api/founder/session") {
    try {
      const session = await auth.requireFounderSession(request);
      return send(response, 200, { ok: true, authenticated: true, principal: session.principalId, role: session.role });
    } catch (err) {
      return send(response, err.status || 401, { ok: false, authenticated: false, error: err.message || "Founder session required." });
    }
  }

  if (request.method === "POST" && path === "/api/founder/change-password") {
    const session = await auth.requireFounderSession(request);
    auth.assertSameOrigin(request);
    const currentPwd = String(body.current_password || "").trim();
    if (!currentPwd) {
      return send(response, 400, { error: "Current password is required." });
    }
    const ok = await auth.verifyFounderPassword(currentPwd);
    if (!ok) {
      return send(response, 401, { error: "Current Founder password is incorrect." });
    }
    const nextPwd = String(body.new_password || "").trim();
    if (nextPwd.length < 8) {
      return send(response, 400, { error: "New password must be at least 8 characters." });
    }
    const newHash = await auth.hashPassword(nextPwd);
    // Invalidate ALL existing founder sessions before rotating the credential.
    await auth.revokeAllSessionsForPrincipal(auth.FOUNDER_PRINCIPAL, auth.FOUNDER_ROLE);
    await safeCommit([setDocument("settings", "founder", { password_hash: newHash, updated_at: Date.now() })]);
    auth.clearFounderHashCache();
    const secure = auth.isSecureConnection(request);
    return send(response, 200, { success: true, message: "Founder password updated. All sessions invalidated." }, { "Set-Cookie": auth.clearSessionCookie(secure) });
  }

  if (request.method === "GET" && path === "/api/founder/analytics") {
    const founderErr = await requireFounder(request);
    if (founderErr) return send(response, founderErr.status, { error: founderErr.error });
    const restaurants = await ensureRestaurants();
    const firestoreEntries = await fetchQueueEntries();
    let queueEntries = allQueueEntries(firestoreEntries);
    // Auto-expire stale unarrived tickets whenever founder data is loaded.
    const { entries: expiredEntries } = await expireStaleUnarrivedTickets(queueEntries);
    queueEntries = expiredEntries;
    const active = queueEntries.filter(entry => isActiveTicketStatus(entry.status));
    const seated = queueEntries.filter(entry => entry.status === "seated");
    const enriched = [];
    for (const restaurant of restaurants) {
      const realActive = queueEntries.filter(entry => entry.restaurant_id === restaurant.id && isActiveTicketStatus(entry.status));
      const liveStats = await getLiveStats(restaurant, queueEntries);
      liveStats.queue_count = realActive.length;
      liveStats.total_waiting_people = realActive.reduce((s,e)=>s+Number(e.party_size||0),0);
      enriched.push({ ...restaurant, live_stats: liveStats, reliability: reliabilityFromRestaurant(restaurant) });
    }
    return send(response, 200, { summary: { total_restaurants: restaurants.length, total_cities: new Set(restaurants.map(r => r.city)).size, cities_list: [...new Set(restaurants.map(r => r.city))], active_parties_in_queue: active.length, active_diners_in_queue: active.reduce((sum, entry) => sum + Number(entry.party_size || 0), 0), total_seated_parties: seated.length, total_seated_diners: seated.reduce((sum, entry) => sum + Number(entry.party_size || 0), 0), platform_avg_reliability: platformAverage(restaurants) }, restaurants: enriched, recent_queues: queueEntries.slice(-15).reverse().map(({ phone, ...q }) => ({ ...q, phone: "" })), recent_reviews: [] });
  }

  if (request.method === "POST" && path === "/api/queue/action") {
    // Body already parsed once at the top of route(); reuse it to avoid
    // re-reading an already-consumed request stream (double-parse fix).
    const ticket = await fetchQueueEntry(body.ticket_id);
    if (!ticket) return send(response, 404, { error: "Ticket not found" });

    // Every customer action requires a valid access token bound to this ticket.
    const access = verifyTicketAccess(request, ticket);
    if (!access.ok) return send(response, access.status, { error: access.error });

    const action = String(body.action || "");
    // Seating is recorded by the host only (with owner password). The diner
    // endpoint must never accept a diner-set seated status.
    if (action === "seat" || action === "seated" || action === "seat_self") {
      return send(response, 403, { error: "Seating is recorded by the host only." });
    }
    if (!CUSTOMER_ACTIONS.has(action)) {
      return send(response, 400, { error: "Unknown action" });
    }
    // Terminal tickets have revoked tokens — no further customer actions.
    const st = String(ticket.status || "").toLowerCase();
    if (TERMINAL_STATUSES.has(st)) {
      return send(response, 401, { error: "Ticket access revoked" });
    }
    
    let updates = { ...ticket };
    if (body.action === "seat_self") {
      if (!ticket) {
        const restId = body.restaurant_id || "rest-1";
        const now = Date.now();
        updates = {
          id: body.ticket_id,
          ticket_number: await nextTicketNumber(),
          restaurant_id: restId,
          customer_name: body.customer_name || "Arrived Guest",
          phone: "",
          party_size: 2,
          seating_pref: "First Available",
          special_requests: "",
          entry_type: "remote",
          status: "seated",
          estimated_wait_mins: 8,
          actual_wait_mins: 0,
          joined_at: now - 300000,
          notified_at: null,
          arrived_at: now,
          arrived_time_ist: new Date(now).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }) + ' IST',
          seated_at: now,
          seated_time_ist: new Date(now).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }) + ' IST',
          has_arrived: true,
          delay_mins: 0,
          rated: false
        };
      } else {
        updates.status = "seated";
        updates.arrived_at = Date.now();
        updates.arrived_time_ist = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }) + ' IST';
        updates.seated_at = Date.now();
        updates.seated_time_ist = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }) + ' IST';
        updates.has_arrived = true;
      }
    } else if (body.action === "arrived") {
      updates.has_arrived = true;
      updates.arrived_at = Date.now();
      updates.arrived_time_ist = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }) + ' IST';
      // Keep status as "waiting" - customer has arrived but not yet seated
      updates.status = "waiting";
    } else if (body.action === "delay") {
      // One-time five-minute delay extension: a ticket may be extended once.
      // Repeated extension requests are rejected to preserve queue integrity.
      if (Number(ticket.delay_mins || 0) > 0) {
        return send(response, 400, { error: "Delay extension already used." });
      }
      updates.delay_mins = Number(ticket.delay_mins || 0) + Number(body.minutes || 5);
      updates.status = "delayed";
    } else if (body.action === "cancel") {
      if (!ticket) {
        return send(response, 404, { error: "Ticket not found" });
      }
      updates.status = "cancelled";
    } else if (body.action === "seated") {
      // Diner cannot set seated status — only the host (with owner password) can seat.
      return send(response, 403, { error: "Seating is recorded by the host only. Diner cannot set seated status." });
    } else if (body.action === "rate") {
      // Save the post-seating 1-5 star rating and mark the ticket as rated.
      // A submitted rating always implies the party was seated, so enforce the
      // seated invariants here (fixes entries where status stayed "notified"
      // and seated_time_ist stayed null even though a rating was recorded).
      if (!ticket) return send(response, 404, { error: "Ticket not found" });
      // Idempotency: a ticket can only be rated once per visit. If it was
      // already rated (e.g. a duplicate submission while the first request was
      // still in flight), ignore it safely instead of double-counting the
      // reliability_score.
      if (ticket.rated) return send(response, 200, { success: true, message: "Ticket already rated. Duplicate submission ignored.", ticket: ticket });
      const stars = Number(body.rating) || 0;
      if (stars < 1 || stars > 5) return send(response, 400, { error: "Rating must be between 1 and 5" });
      markSeated(updates);
      if (updates.actual_wait_mins === undefined || updates.actual_wait_mins === null) {
        updates.actual_wait_mins = Math.max(1, Math.floor((Date.now() - Number(ticket.joined_at || Date.now())) / 60000));
      }
      updates.rated = true;
      updates.rating = stars;
      updates.comment = String(body.comment || "");
      updates.review_comment = updates.comment;
      updates.rated_at = Date.now();
      updates.rated_time_ist = formatIST(updates.rated_at);
    } else if (body.action === "skip") {
      // Diner dismissed the rating screen without submitting stars. Close the
      // visit exactly once by persisting rated:true (and the seated invariants)
      // so the real-time listener never re-opens the rating prompt for this
      // ticket on reloads or other devices.
      if (!ticket) return send(response, 404, { error: "Ticket not found" });
      markSeated(updates);
      updates.rated = true;
      updates.skipped = true;
      if (!updates.rated_at) updates.rated_at = Date.now();
      if (!updates.rated_time_ist) updates.rated_time_ist = formatIST(updates.rated_at);
    } else return send(response, 400, { error: "Unknown action" });
    await safeCommit([setDocument("queue_entries", updates.id, toNumberedEntry(updates))]);
    try { await recomputeReliabilityScore(ticket.restaurant_id); } catch (e) { console.warn("post-action reliability recompute failed:", e); }
    return send(response, 200, { success: true, message: "Queue action saved.", ticket: publicTicketFields(updates) });
  }

  if (request.method === "POST" && path === "/api/host/action") {
    const session = await getOwnerSession(request);
    if (!session) return send(response, 401, { error: "Owner session required." });
    try { auth.assertSameOrigin(request); } catch (err) {
      return send(response, err.status || 403, { error: err.message || "Origin mismatch." });
    }
    const ownerRestaurantId = String(session.principalId);

    if (body.action === "notify" || body.action === "seat" || body.action === "remove" || body.action === "reinstate") {
      const ticket = await fetchQueueEntry(body.ticket_id);
      if (!ticket) return send(response, 404, { error: "Ticket not found" });
      const restaurant = await findRestaurantById(ticket.restaurant_id);
      if (!restaurant) return send(response, 404, { error: "Restaurant not found" });
      // Never trust client-supplied restaurant IDs; enforce session binding.
      if (String(ticket.restaurant_id) !== ownerRestaurantId) return send(response, 403, { error: "Access denied: ticket belongs to a different restaurant." });
      
      // Enforce arrival requirement for seating - customer must have clicked "I've Arrived at the Venue"
      if (body.action === "seat" && !ticket.has_arrived) {
        return send(response, 400, { error: "Customer must click I've Arrived at the Venue before seating" });
      }
      
      const updates = { ...ticket };
      if (body.action === "notify") {
        const nowMs = Date.now();
        const holdUntil = Number(ticket.holdUntil || 0);
        const holdActive = holdUntil > 0 && nowMs < holdUntil && !ticket.has_arrived;
        updates.status = "notified";
        updates.notified_at = nowMs;
        updates.notified_time_ist = formatIST(nowMs);
        if (!holdActive && !ticket.has_arrived) {
          updates.holdUntil = nowMs + HOLD_MINUTES * 60000;
        }
      }
      if (body.action === "seat") { 
        const now = Date.now();
        updates.rated = false;
        markSeated(updates);
        updates.actual_wait_mins = Math.max(1, Math.floor((now - Number(ticket.joined_at || now)) / 60000)); 
      }
      if (body.action === "remove") updates.status = "no_show";
      if (body.action === "reinstate") {
        updates.status = "waiting";
        updates.holdUntil = null;
        updates.hold_used = false;
      }
      await safeCommit([setDocument("queue_entries", ticket.id, toNumberedEntry(updates))]);
      if (body.action === "seat" || body.action === "remove") {
        try { await recomputeReliabilityScore(ticket.restaurant_id); } catch (e) { console.warn("post-host-action reliability recompute failed:", e); }
      }
      return send(response, 200, { success: true, message: "Host action saved." });
    }
    if (body.action === "toggle_queue") {
      const restaurant = await getRawRestaurant(body.restaurant_id);
      if (!restaurant) return send(response, 404, { error: "Restaurant not found" });
      if (String(restaurant.id) !== ownerRestaurantId) return send(response, 403, { error: "Access denied: session restaurant does not match." });
      const newState = Boolean(body.is_open);
      await safeCommit([setDocument("restaurants", restaurant.id, { ...restaurant, is_queue_open: newState })]);
      return send(response, 200, { success: true, message: "Queue status updated." });
    }

    if (body.action === "update_announcement") {
      const restaurant = await getRawRestaurant(body.restaurant_id);
      if (!restaurant) return send(response, 404, { error: "Restaurant not found" });
      if (String(restaurant.id) !== ownerRestaurantId) return send(response, 403, { error: "Access denied: session restaurant does not match." });
      const announcement = String(body.announcement || '');
      await safeCommit([setDocument("restaurants", restaurant.id, { ...restaurant, announcement })]);
      return send(response, 200, { success: true, message: "Announcement published.", announcement });
    }

    if (body.action === "update_wait_estimate") {
      const restaurant = await getRawRestaurant(body.restaurant_id);
      if (!restaurant) return send(response, 404, { error: "Restaurant not found" });
      if (String(restaurant.id) !== ownerRestaurantId) return send(response, 403, { error: "Access denied: session restaurant does not match." });
      await safeCommit([setDocument("restaurants", restaurant.id, { ...restaurant, manual_override_wait: body.manual_wait_mins })]);
      return send(response, 200, { success: true, message: "Wait time estimate updated." });
    }
    if (body.action === "update_whatsapp_phone") {
      const restaurant = await getRawRestaurant(body.restaurant_id);
      if (!restaurant) return send(response, 404, { error: "Restaurant not found" });
      if (String(restaurant.id) !== ownerRestaurantId) return send(response, 403, { error: "Access denied: session restaurant does not match." });
      const phone = String(body.whatsappAlertPhone || "").trim();
      if (phone !== "" && !/^[6-9]\d{9}$/.test(phone)) {
        return send(response, 400, { error: "Enter a valid 10-digit Indian mobile number (must start with 6–9) or leave blank to disable WhatsApp alerts." });
      }
      await safeCommit([setDocument("restaurants", restaurant.id, { ...restaurant, whatsappAlertPhone: phone })]);
      return send(response, 200, { success: true, message: "WhatsApp alert number updated.", whatsappAlertPhone: phone });
    }
    if (body.action === "add_walkin") {
      const restaurant = await findRestaurantById(body.restaurant_id);
      if (!restaurant) return send(response, 404, { error: "Restaurant not found" });
      if (String(restaurant.id) !== ownerRestaurantId) return send(response, 403, { error: "Access denied: session restaurant does not match." });
      const firestoreWalkinEntries = await fetchQueueEntries();
      const entries = allQueueEntries(firestoreWalkinEntries);
      const ticketNumber = await nextTicketNumber();
      const revTs2 = String(9999999999999 - Date.now()).padStart(13, "0");
      const ticketId = `q-${revTs2}-${Math.floor(100 + Math.random() * 900)}`;
      const now = Date.now();
      const realActiveWalkin = entries.filter(entry => entry.restaurant_id === body.restaurant_id && ["waiting","notified","delayed"].includes(entry.status));
      const realPartiesWalkin = realActiveWalkin.length;
      const availableTablesWalkin = Math.max(1, Number(restaurant.available_tables || 0));
      const partiesAheadWalkin = Math.max(0, realPartiesWalkin - availableTablesWalkin);
      const promisedWalkin = getEstimatedWaitMinutes(restaurant, partiesAheadWalkin, availableTablesWalkin);
      const ticket = { id: ticketId, ticket_number: ticketNumber, restaurant_id: body.restaurant_id, restaurant_name: restaurant.name || "", customer_name: String(body.name || "Walk-in Guest").trim(), guest_name: String(body.name || "Walk-in Guest").trim(), phone: String(body.phone || ""), party_size: Number(body.party_size || 2), seating_pref: body.seating_pref || "First Available", special_requests: "", "09_channel": "walk_in", channel: "walk_in", entry_type: "walk_in", source: "walk-in", status: "waiting", estimated_wait_mins: promisedWalkin, promised_wait_mins: promisedWalkin, actual_wait_mins: 0, createdAt: now, joined_at: now, joined_time_ist: formatIST(now), notified_at: null, arrived_at: null, arrived_time_ist: null, seated_at: null, seated_time_ist: null, has_arrived: false, delay_mins: 0, parties_ahead: realPartiesWalkin };
      await safeCommit([setDocument("queue_entries", ticketId, toNumberedEntry(ticket))]);
      await updateRestaurantAggregates(body.restaurant_id);
      return send(response, 200, { success: true, ticket_id: ticketId, ticket_number: ticketNumber, message: "Walk-in guest added." });
    }
    return send(response, 400, { error: "Unknown host action" });
  }

  if (request.method === "POST" && path === "/api/founder/restaurant/toggle") {
    const founderErr = await requireFounder(request);
    if (founderErr) return send(response, founderErr.status, { error: founderErr.error });
    try { auth.assertSameOrigin(request); } catch (err) { return send(response, err.status || 403, { error: err.message || "Origin mismatch." }); }
    // `body` is parsed at the top of route(); do not re-read the raw stream.
    let restaurant;
    try {
      restaurant = await getRawRestaurant(body.restaurant_id);
    } catch (error) {
      if (error.status === 503 || error.status === 403 || error.status === 404 || error instanceof SyntaxError) {
        restaurant = null;
      } else {
        throw error;
      }
    }
    if (!restaurant) return send(response, 404, { error: "Restaurant not found" });
    const newState = !Boolean(restaurant.is_queue_open);
    await safeCommit([setDocument("restaurants", restaurant.id, { ...restaurant, is_queue_open: newState })]);
    return send(response, 200, { success: true, new_state: newState ? 1 : 0, message: "Restaurant queue state updated." });
  }

  if (request.method === "POST" && path === "/api/founder/restaurant/add") {
    const founderErr = await requireFounder(request);
    if (founderErr) return send(response, founderErr.status, { error: founderErr.error });
    try { auth.assertSameOrigin(request); } catch (err) { return send(response, err.status || 403, { error: err.message || "Origin mismatch." }); }
    const name = String(body.name || "").trim();
    const category = String(body.category || "").trim();
    const type = body.type || "restaurant";
    const city = "Mumbai";
    const address = String(body.address || "").trim();
    const priceRange = body.price_range || "₹₹";
    const password = String(body.password || "").trim();
    const totalTables = Number(body.total_tables || 16);
    const basePrepTime = Number(body.base_prep_time || 15);
    const imageUrl = body.image_url || "https://images.unsplash.com/photo-1517248135467-4c7edcad34c4?w=800&auto=format&fit=crop&q=80";
    const description = body.description || `Authentic ${category} located in ${city}.`;
    const mealTimes = normalizeMealTimes(body.meal_times);

    if (!name || !address || !password) return send(response, 400, { error: "Restaurant name, address, and owner dashboard password are required." });
    if (password.length < 8) return send(response, 400, { error: "Owner dashboard password must be at least 8 characters." });

    const whatsappAlertPhone = String(body.whatsappAlertPhone || "").trim();
    if (whatsappAlertPhone !== "" && !/^[6-9]\d{9}$/.test(whatsappAlertPhone)) {
      return send(response, 400, { error: "Host WhatsApp Alert Number must be a 10-digit Indian mobile number (6–9 start) or left blank." });
    }

    const id = `rest-${Date.now()}`;
    const restaurant = {
      id,
      name,
      category,
      type,
      city,
      address,
      distance_km: 1.0,
      price_range: priceRange,
      meal_times: mealTimes,
      image_url: imageUrl,
      description,
      password_hash: await auth.hashPassword(password),
      whatsappAlertPhone,
      base_prep_time: basePrepTime,
      available_tables: Math.max(1, Math.floor(totalTables / 4)),
      total_tables: totalTables,
      manual_override_wait: null,
      is_queue_open: true,
      created_at: Date.now()
    };

    await safeCommit([setDocument("restaurants", id, restaurant)]);
    return send(response, 200, { success: true, restaurant_id: id, message: `Congratulations! '${name}' was added to WaitMate India (demo).`, restaurant: sanitizeRestaurant(restaurant) });
  }

  if (request.method === "POST" && path === "/api/founder/restaurant/delete") {
    const founderErr = await requireFounder(request);
    if (founderErr) return send(response, founderErr.status, { error: founderErr.error });
    try { auth.assertSameOrigin(request); } catch (err) {
      return send(response, err.status || 403, { error: err.message || "Origin mismatch." });
    }
    const restaurantId = body.restaurant_id;
    if (!restaurantId) return send(response, 400, { error: "Missing restaurant_id" });

    // Remove queue entries for this restaurant from Firestore
    const entries = await fetchQueueEntries();
    const targets = entries.filter(e => e.restaurant_id === restaurantId);
    for (const e of targets) await deleteDocument("queue_entries", e.id);

    // Remove the restaurant document from Firestore
    await deleteDocument("restaurants", restaurantId);

    return send(response, 200, { success: true, message: "Restaurant removed from WaitMate Mumbai network." });
  }

  if (request.method === "POST" && (path === "/api/restaurants" || path === "/api/owner/restaurants/create")) {
    const founderErr = await requireFounder(request);
    if (founderErr) return send(response, founderErr.status, { error: founderErr.error });
    try { auth.assertSameOrigin(request); } catch (err) { return send(response, err.status || 403, { error: err.message || "Origin mismatch." }); }
    if (!body.name || !body.category || !body.address) return send(response, 400, { error: "Please provide Restaurant Name, Cuisine Category, and Address." });
    const id = `rest-${Date.now().toString().slice(-6)}`;
    const newHash = await auth.hashPassword(body.password);
    const restaurant = { id, password_hash: newHash, name: body.name, category: body.category, type: body.type || "restaurant", city: body.city || "Mumbai", address: body.address, distance_km: 1.0, price_range: body.price_range || "₹₹", meal_times: normalizeMealTimes(body.meal_times), image_url: body.image_url || "https://images.unsplash.com/photo-1517248135467-4c7edcad34c4?w=800&auto=format&fit=crop&q=80", description: body.description || "", owner_name: body.owner_name || "Owner", owner_phone: body.owner_phone || "", base_prep_time: Number(body.base_prep_time || 12), available_tables: Math.max(1, Math.floor(Number(body.total_tables || 16) / 4)), total_tables: Number(body.total_tables || 16), manual_override_wait: null, is_queue_open: true, created_at: Date.now() };
    await safeCommit([setDocument("restaurants", id, restaurant)]);

    return send(response, 200, { success: true, restaurant_id: id, message: `Congratulations! '${body.name}' was added to WaitMate India (demo).`, restaurant: sanitizeRestaurant(restaurant) });
  }

  if (request.method === "POST" && path === "/api/host/change-password") {
    const session = await getOwnerSession(request);
    if (!session) return send(response, 401, { error: "Owner session required." });
    try { auth.assertSameOrigin(request); } catch (err) {
      return send(response, err.status || 403, { error: err.message || "Origin mismatch." });
    }
    const restaurant = await findRestaurantById(body.restaurant_id);
    if (!restaurant) return send(response, 404, { error: "Restaurant not found" });
    if (String(restaurant.id) !== String(session.principalId)) return send(response, 403, { error: "Access denied: session restaurant does not match." });
    const result = await verifyRestaurantPassword(restaurant, body.current_password);
    const ok = result === true || (result && result.ok === true);
    if (!ok) return send(response, 401, { error: "Current password is incorrect." });
    const nextPwd = String(body.new_password || "").trim();
    if (nextPwd.length < 8) return send(response, 400, { error: "New password must be at least 8 characters." });
    const newHash = await auth.hashPassword(nextPwd);
    await safeCommit([setDocument("restaurants", restaurant.id, { ...restaurant, password_hash: newHash })]);
    // Revoke all owner sessions for this restaurant so the password change
    // takes effect immediately across all devices.
    await auth.revokeAllSessionsForPrincipal(restaurant.id, auth.OWNER_ROLE);
    const secure = auth.isSecureConnection(request);
    return send(response, 200, {
      success: true,
      message: "Restaurant password updated successfully. All sessions revoked."
    }, {
      "Set-Cookie": auth.clearOwnerSessionCookie(secure),
      "Access-Control-Allow-Credentials": "true"
    });
  }

  if (request.method === "POST" && path === "/api/founder/restaurant/reset-password") {
    const founderErr = await requireFounder(request);
    if (founderErr) return send(response, founderErr.status, { error: founderErr.error });
    try { auth.assertSameOrigin(request); } catch (err) { return send(response, err.status || 403, { error: err.message || "Origin mismatch." }); }
    const restaurant = await findRestaurantById(body.restaurant_id);
    if (!restaurant) return send(response, 404, { error: "Restaurant not found" });
    const nextPwd = String(body.new_password || "").trim();
    if (nextPwd.length < 8) return send(response, 400, { error: "New password must be at least 8 characters." });
    const newHash = await auth.hashPassword(nextPwd);
    await safeCommit([setDocument("restaurants", restaurant.id, { ...restaurant, password_hash: newHash })]);
    // Invalidate all owner sessions belonging to the affected restaurant.
    await auth.revokeAllSessionsForPrincipal(restaurant.id, auth.OWNER_ROLE);
    return send(response, 200, { success: true, message: "Password reset successfully. All owner sessions invalidated." });
  }

  if (request.method === "POST" && (path === "/api/feedback" || path === "/api/reliability/feedback")) {
    return send(response, 200, { success: true, message: "Thank you! Your check-in feedback updated the Reliability Score." });
  }

  // POST /api/reviews - Submit a new review
  if (request.method === "POST" && path === "/api/reviews") {
    const reviewErr = validateReviewBody(body);
    if (reviewErr) return send(response, reviewErr.status, { error: reviewErr.error });
    const { restaurantId, restaurantName, rating, comment } = body;

    const ticketId = body.ticket_id;
    const customerName = String(body.customer_name || body.guest_name || body.name || body.customerName || 'Guest').trim();
    const delta = {5:2,4:0.5,3:-0.5,2:-2,1:-3}[Number(rating)] || 0;
    const now = Date.now();
    const review = {
      id: ticketId || `rev-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      restaurant_id: restaurantId,
      restaurant_name: restaurantName,
      customer_name: customerName,
      guest_name: customerName,
      rating: Number(rating),
      stars: Number(rating),
      review_comment: String(comment || '').trim(),
      comment: String(comment || '').trim(),
      ticket_id: ticketId || null,
      accuracy_tag: body.accuracy_tag || null,
      is_sample: body.isSample ? 1 : 0,
      rated: true,
      rated_at: now,
      rated_time_ist: new Date(now).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }) + ' IST',
      created_at: now
    };
    if (ticketId) {
      const t = await fetchQueueEntry(ticketId);
      if (t) {
        // Idempotency: a ticket can only be rated once per visit. Ignore
        // duplicate submissions instead of double-counting the score.
        if (t.rated) return send(response, 200, { success: true, message: "Ticket already rated. Duplicate submission ignored.", ticket: t });
        // A submitted rating implies the party was seated: enforce the seated
        // invariants so status/seated_time_ist can never stay "notified"/null.
        const merged = markSeated({ ...t });
        merged.rated = true;
        merged.rating = Number(rating);
        merged.comment = String(comment || '').trim();
        merged.review_comment = merged.comment;
        merged.rated_at = now;
        merged.rated_time_ist = review.rated_time_ist;
        merged.restaurant_name = merged.restaurant_name || restaurantName;
        delete merged.stars; // no duplicate "stars" field in queue_entries
        const numbered = toNumberedEntry(merged);
        await safeCommit([setDocument("queue_entries", ticketId, numbered)]);
        // Update aggregates after rating (which changes status to seated)
        await updateRestaurantAggregates(restaurantId);
      }
    }
    const rest = await findRestaurantById(restaurantId);
    if (rest) {
      const entries = await fetchQueueEntries();
      const rated = entries.filter(e => e.restaurant_id === restaurantId && e.rated);
      const ratingCount = rated.length;
      const avgRating = ratingCount ? rated.reduce((s, e) => s + Number(e.rating || e.stars || 0), 0) / ratingCount : 0;
      const recentCheckins = rated.slice(-10).reverse();
      let score = Number(rest.reliability_score || 90) + delta;
      score = Math.max(50, Math.min(99, score));
      const grade = score >= 95 ? "A+" : score >= 90 ? "A" : score >= 80 ? "B" : "C";
      await safeCommit([setDocument("restaurants", rest.id, { ...rest, reliability_score: score, grade, rating_count: ratingCount, average_rating: avgRating, recent_checkins: recentCheckins, recent_reviews: recentCheckins })]);
    }
    await safeCommit([setDocument("reviews", review.id, review)]);
    return send(response, 200, { success: true, message: "Review submitted successfully!", review });
  }

  // GET /api/reviews?restaurantId=... - Fetch reviews for a restaurant
  if (request.method === "GET" && path === "/api/reviews") {
    const restaurantId = request.query?.restaurantId;
    if (!restaurantId) {
      return send(response, 400, { error: "restaurantId query parameter is required" });
    }

    const docs = await listCollection("reviews");
    const firestoreReviews = docs.filter(r => r.restaurant_id === restaurantId);
    const uniqueReviews = Object.values(firestoreReviews.reduce((acc, r) => { acc[r.id] = r; return acc; }, {}));

    uniqueReviews.sort((a, b) => Number(b.created_at) - Number(a.created_at));

    return send(response, 200, { reviews: uniqueReviews });
  }

  // POST /api/reviews/seed - One-time sample reviews for all 12 Mumbai restaurants
  // Protected: founder session + same-origin CSRF (matches other founder state-changing endpoints).
  if (request.method === "POST" && path === "/api/reviews/seed") {
    const founderErr = await requireFounder(request);
    if (founderErr) return send(response, founderErr.status, { error: founderErr.error });
    try { auth.assertSameOrigin(request); } catch (err) {
      return send(response, err.status || 403, { error: err.message || "Origin mismatch." });
    }
    const restaurants = await ensureRestaurants();
    const now = Date.now();
    const SAMPLE_NAMES = [
      "Rohan Mehta", "Sneha Kulkarni", "Vikram Singh", "Ananya Reddy",
      "Kabir Nair", "Meera Desai", "Aditya Joshi", "Pooja Menon",
      "Aarav Patel", "Diya Sharma", "Raghav Menon", "Saanvi Pillai",
      "Kavya Nair", "Tanya Shah", "Samar Kulkarni", "Dev Patel",
    ];
    const SAMPLE_COMMENTS = {
      "rest-1": ["Token called exactly when estimated. Sizzling hot ghee dosa ready!", "Got in earlier than expected, host service was super efficient.", "Filter coffee and podi idli was ready right on cue!"],
      "rest-2": ["Slight wait for family AC booth, but Andhra biryani was phenomenal.", "Host bumped us up as our party of 2 fit a high table immediately.", "Boneless chicken biryani was worth every minute of the wait."],
      "rest-3": ["Rolls were piping hot and handed over as soon as token showed #1.", "Best seekh kebab rolls in Colaba, buttery rumali roti on point.", "Late-night charcoal flavor beats everything else in Mumbai."],
      "rest-4": ["Table held up due to lingering group, but host kept us updated.", "Tint-in-Wit and woodfired pizza made the Friday wait worth it.", "Host seated us earlier than the quoted 30-min wait."],
      "rest-5": ["Fresh chai and bun maska handed over in 4 mins flat!", "Best kulhad chai on Juhu Tara Road, students' favorite.", "Samosas arrived hot and the queue moved lightning fast."],
      "rest-6": ["Quoted 35 mins, took nearly an hour during Saturday 9 PM rush.", "Dal Makhani was slow-simmered perfection, worth the delay.", "Tandoori platters arrived on time despite the Palladium crowd."],
      "rest-7": ["Mutton Berry Pulao arrived right on token time.", "Sali Boti table ready earlier than quoted. Caramel custard divine.", "Legendary 1923 Parsi cafe never disappoints, spot-on service."],
      "rest-8": ["Bun maska and Irani chai served piping hot on cue.", "Mawa Cake was fresh, Keema Pav demolished in minutes.", "Ultra-rapid turnover at Marine Lines, exactly as estimated."],
      "rest-9": ["Irish Coffee and paratha arrived right when promised.", "Weekend brunch crowd ran about 3 minutes late.", "Bamboo courtyard vibe + Suleimani Chai = perfect Juhu stop."],
      "rest-10": ["Lunch rush pav bhaji took 2 extra minutes, worth the wait.", "Extra-butter Pav Bhaji and Masala Tawa Pulao hit the spot.", "Street food counter turnover was faster than the quoted wait."],
      "rest-11": ["Pav bhaji arrived right on time, butter was fresh!", "Tawa pulao ready quicker than quoted. Great beach snack.", "Chowpatty sunset + loaded pav bhaji = Mumbai magic."],
      "rest-12": ["Pizza needed extra wood-fire time for perfect crust char.", "Margherita came out early! Hot honey drizzle is a game changer.", "Neapolitan crust was worth the slight delay on a busy Bandra night."],
    };

    let seeded = 0;
    const writes = [];
    for (const restaurant of restaurants) {
      const restId = restaurant.id;
      const comments = SAMPLE_COMMENTS[restId] || ["Arrived exactly when the token said. Great food!", "Service was quick and the food was delicious.", "Fair wait estimate, solid neighborhood spot."];
      for (let i = 0; i < 3; i++) {
        const rating = [5, 4, 5][i % 3];
        const reviewId = `seed-${restId}-${i}-${String(now).slice(-9)}`;
        const review = {
          id: reviewId,
          restaurant_id: restId,
          restaurant_name: restaurant.name,
          customer_name: SAMPLE_NAMES[(seeded + i) % SAMPLE_NAMES.length],
          guest_name: SAMPLE_NAMES[(seeded + i) % SAMPLE_NAMES.length],
          rating,
          stars: rating,
          comment: comments[i % comments.length],
          review_comment: comments[i % comments.length],
          ticket_id: "",
          is_sample: 1,
          created_at: now - (3 - i) * 3600,
        };
        writes.push(setDocument("reviews", reviewId, review));
        if (writes.length >= 20) { await safeCommit(writes); writes.length = 0; }
        seeded++;
      }
    }
    if (writes.length) { await safeCommit(writes); }
    return send(response, 200, { success: true, message: `Seeded ${seeded} sample reviews across ${restaurants.length} restaurants.`, seeded });
  }

  // -----------------------------------------------------------------------
  // Reliability derived from a restaurant record (manual founder overrides
  // stored on the restaurant document win over the algorithmic fallback).
  // Implemented in api/_reliability.js and imported at module scope.
  // -----------------------------------------------------------------------

  // -----------------------------------------------------------------------
  // FOUNDER SUPER-ADMIN ("GOD MODE") ENDPOINTS
  // Every endpoint below is protected with a server-side Founder session
  // (requireFounder) plus CSRF origin validation on state-changing requests.
  // -----------------------------------------------------------------------

  // Full restaurant directory for the Founder edit table (no password hashes)
  if (request.method === "GET" && path === "/api/founder/restaurants") {
    const founderErr = await requireFounder(request);
    if (founderErr) return send(response, founderErr.status, { error: founderErr.error });
    const restaurants = await ensureRestaurants();
    const firestoreEntries = await fetchQueueEntries();
    let queueEntries = allQueueEntries(firestoreEntries);
    // Auto-expire stale unarrived tickets whenever founder data is loaded.
    const { entries: expiredEntries } = await expireStaleUnarrivedTickets(queueEntries);
    queueEntries = expiredEntries;
    const result = [];
    for (const r of restaurants) {
      const realActive = queueEntries.filter(e => e.restaurant_id === r.id && isActiveTicketStatus(e.status));
      const seated = queueEntries.filter(e => e.restaurant_id === r.id && e.status === "seated");
      const rated = queueEntries.filter(e => e.restaurant_id === r.id && e.rated && Number(e.rating) > 0);
      const ratingCount = rated.length;
      const averageRating = ratingCount
        ? Math.round((rated.reduce((s, e) => s + Number(e.rating || 0), 0) / ratingCount) * 10) / 10
        : Number(r.average_rating || 0);
      const liveStats = await getLiveStats(r, queueEntries);
      liveStats.queue_count = realActive.length;
      liveStats.total_waiting_people = realActive.reduce((s, e) => s + Number(e.party_size || 0), 0);
      result.push({
        ...sanitizeRestaurant(r),
        live_stats: liveStats,
        reliability: reliabilityFromRestaurant(r),
        announcement: r.announcement || '',
        active_parties: realActive.length,
        seated_parties: seated.length,
        seated_diners: seated.reduce((s, e) => s + Number(e.party_size || 0), 0),
        average_rating: averageRating,
        rating_count: ratingCount
      });
    }
    return send(response, 200, { success: true, restaurants: result });
  }

  // Update any restaurant: name, category, type, city, address, price tier,
  // table capacity, dining pace, cover photo, bio, queue state.
  if (request.method === "POST" && path === "/api/founder/restaurant/update") {
    const founderErr = await requireFounder(request);
    if (founderErr) return send(response, founderErr.status, { error: founderErr.error });
    try { auth.assertSameOrigin(request); } catch (err) { return send(response, err.status || 403, { error: err.message || "Origin mismatch." }); }
    const restaurantId = body.restaurant_id;
    if (!restaurantId) return send(response, 400, { error: "Missing restaurant_id" });
    const restaurant = await getRawRestaurant(restaurantId);
    if (!restaurant) return send(response, 404, { error: "Restaurant not found" });
    const updatable = ["name","category","type","city","address","price_range","image_url","description","total_tables","base_prep_time","is_queue_open","meal_times","whatsappAlertPhone"];
    const updates = { ...restaurant };
    let changed = false;
    for (const field of updatable) {
      if (body[field] !== undefined) {
        if (field === "whatsappAlertPhone") {
          const phone = String(body[field] || "").trim();
          if (phone !== "" && !/^[6-9]\d{9}$/.test(phone)) {
            return send(response, 400, { error: "Host WhatsApp Alert Number must be a 10-digit Indian mobile number (6–9 start) or left blank." });
          }
          updates[field] = phone;
        } else if (field === "meal_times") {
          const normalized = normalizeMealTimes(body[field]);
          updates[field] = normalized;
        } else {
          updates[field] = field === "is_queue_open" ? Boolean(body[field]) : body[field];
        }
        changed = true;
      }
    }
    if (!changed) return send(response, 400, { error: "No updatable fields provided" });
    if (Number.isFinite(Number(updates.total_tables))) updates.available_tables = Math.max(1, Math.floor(Number(updates.total_tables) / 4));
    await safeCommit([setDocument("restaurants", restaurantId, updates)]);
    return send(response, 200, { success: true, message: "Restaurant updated.", restaurant: sanitizeRestaurant(updates) });
  }

  // Direct override of a restaurant's Reliability Score and Grade
  if (request.method === "POST" && path === "/api/founder/restaurant/reliability") {
    const founderErr = await requireFounder(request);
    if (founderErr) return send(response, founderErr.status, { error: founderErr.error });
    try { auth.assertSameOrigin(request); } catch (err) { return send(response, err.status || 403, { error: err.message || "Origin mismatch." }); }
    const restaurantId = body.restaurant_id;
    if (!restaurantId) return send(response, 400, { error: "Missing restaurant_id" });
    const restaurant = await getRawRestaurant(restaurantId);
    if (!restaurant) return send(response, 404, { error: "Restaurant not found" });
    const score = Math.max(0, Math.min(100, parseInt(body.score, 10) || 0));
    if (Number.isNaN(score)) return send(response, 400, { error: "Invalid reliability score" });
    const grade = score >= 95 ? "A+" : score >= 90 ? "A" : score >= 80 ? "B" : "C";
    const verdicts = { "A+": "Highly Reliable", "A": "Highly Reliable", "B": "Moderate Variance", "C": "Unpredictable Peak Waits" };
    const badgeColors = { "A+": "emerald", "A": "emerald", "B": "amber", "C": "rose" };
    const updates = {
      ...restaurant,
      reliability_score: score,
      reliability_grade: grade,
      reliability_verdict: body.verdict || verdicts[grade],
      reliability_badge_color: body.badge_color || badgeColors[grade],
      reliability_manual_override: true,
      avg_variance_mins: body.avg_variance_mins !== undefined ? Number(body.avg_variance_mins) : restaurant.avg_variance_mins || 2.5,
      total_verified_checkins: body.total_verified_checkins !== undefined ? Number(body.total_verified_checkins) : restaurant.total_verified_checkins || 0
    };
    await safeCommit([setDocument("restaurants", restaurantId, updates)]);
    return send(response, 200, { success: true, message: `Reliability Score overridden to ${score}% (Grade ${grade}).`, reliability: reliabilityFromRestaurant(updates) });
  }

  // Publish / edit / clear a single venue's live announcement
  if (request.method === "POST" && path === "/api/founder/restaurant/announcement") {
    const founderErr = await requireFounder(request);
    if (founderErr) return send(response, founderErr.status, { error: founderErr.error });
    try { auth.assertSameOrigin(request); } catch (err) { return send(response, err.status || 403, { error: err.message || "Origin mismatch." }); }
    const restaurantId = body.restaurant_id;
    if (!restaurantId) return send(response, 400, { error: "Missing restaurant_id" });
    const restaurant = await getRawRestaurant(restaurantId);
    if (!restaurant) return send(response, 404, { error: "Restaurant not found" });
    const announcement = String(body.announcement === undefined ? "" : body.announcement);
    const updates = { ...restaurant, announcement };
    await safeCommit([setDocument("restaurants", restaurantId, updates)]);
    return send(response, 200, { success: true, message: announcement ? "Announcement published." : "Announcement cleared.", announcement });
  }

  // Force-override a restaurant's live estimated wait time
  if (request.method === "POST" && path === "/api/founder/restaurant/manual-wait") {
    const founderErr = await requireFounder(request);
    if (founderErr) return send(response, founderErr.status, { error: founderErr.error });
    try { auth.assertSameOrigin(request); } catch (err) { return send(response, err.status || 403, { error: err.message || "Origin mismatch." }); }
    const restaurantId = body.restaurant_id;
    if (!restaurantId) return send(response, 400, { error: "Missing restaurant_id" });
    const restaurant = await getRawRestaurant(restaurantId);
    if (!restaurant) return send(response, 404, { error: "Restaurant not found" });
    const manualWait = body.manual_wait_mins === null || body.manual_wait_mins === undefined || body.manual_wait_mins === "" ? null : Number(body.manual_wait_mins);
    if (manualWait !== null && (Number.isNaN(manualWait) || manualWait < 0 || manualWait > 180)) {
      return send(response, 400, { error: "Manual wait must be between 0 and 180 minutes" });
    }
    const updates = { ...restaurant, manual_override_wait: manualWait };
    await safeCommit([setDocument("restaurants", restaurantId, updates)]);
    return send(response, 200, { success: true, message: manualWait === null ? "Wait estimate reset to algorithmic." : `Wait estimate overridden to ${manualWait} mins.`, manual_override_wait: manualWait });
  }

  // Global network banner shown across all venues
  if (request.method === "POST" && path === "/api/founder/announcement/global") {
    const founderErr = await requireFounder(request);
    if (founderErr) return send(response, founderErr.status, { error: founderErr.error });
    try { auth.assertSameOrigin(request); } catch (err) { return send(response, err.status || 403, { error: err.message || "Origin mismatch." }); }
    const value = String(body.announcement === undefined ? "" : body.announcement);
    await safeCommit([setDocument("settings", "global_announcement", { value, updated_at: Date.now() })]);
    return send(response, 200, { success: true, message: value ? "Global network banner published." : "Global network banner cleared.", announcement: value });
  }

  // Read runtime settings (global banner, etc.)
  if (request.method === "GET" && path === "/api/founder/settings") {
    const founderErr = await requireFounder(request);
    if (founderErr) return send(response, founderErr.status, { error: founderErr.error });
    const settings = await listCollection("settings");
    const found = settings.find(s => s.id === "global_announcement");
    return send(response, 200, { success: true, settings, global_announcement: found ? (found.value || "") : "" });
  }

  // Live cross-platform queue stream: every active party across all venues
  if (request.method === "GET" && path === "/api/founder/queues") {
    const founderErr = await requireFounder(request);
    if (founderErr) return send(response, founderErr.status, { error: founderErr.error });
    const firestoreEntries = await fetchQueueEntries();
    let entries = allQueueEntries(firestoreEntries);
    // ?status=all returns seated / cancelled / no_show / expired history too; default is live queues only.
    // Stale-ticket expiration is best-effort and never blocks the founder read path.
    const showAll = String(request.query?.status || "").toLowerCase() === "all";
    const active = showAll ? entries : entries.filter(e => isActiveTicketStatus(e.status));
    const restaurants = await ensureRestaurants();
    const byId = {};
    for (const r of restaurants) byId[r.id] = r;
    const enriched = active.map(e => {
      const r = byId[e.restaurant_id];
      return {
        ...e,
        phone: e.phone || "",
        restaurant_name: (r ? r.name : e.restaurant_name) || "Unknown Venue",
        joined_time_ist: e.joined_time_ist || formatIST(e.joined_at),
        notified_time_ist: e.notified_time_ist || (e.notified_at ? formatIST(e.notified_at) : null),
        arrived_time_ist: e.arrived_time_ist || (e.arrived_at ? formatIST(e.arrived_at) : null),
        seated_time_ist: e.seated_time_ist || (e.seated_at ? formatIST(e.seated_at) : null)
      };
    });
    enriched.sort((a, b) => Number(b.joined_at || 0) - Number(a.joined_at || 0));
    return send(response, 200, { success: true, queues: enriched, status_filter: showAll ? "all" : "active" });
  }

  // Founder queue action on any ticket: notify / seat / remove / edit party size
  if (request.method === "POST" && path === "/api/founder/queue/action") {
    const founderErr = await requireFounder(request);
    if (founderErr) return send(response, founderErr.status, { error: founderErr.error });
    try { auth.assertSameOrigin(request); } catch (err) { return send(response, err.status || 403, { error: err.message || "Origin mismatch." }); }
    const ticket = await fetchQueueEntry(body.ticket_id);
    if (!ticket) return send(response, 404, { error: "Ticket not found" });
    const updates = { ...ticket };
    if (body.action === "notify") {
      updates.status = "notified";
      updates.notified_at = Date.now();
      updates.notified_time_ist = formatIST(updates.notified_at);
    } else if (body.action === "seat") {
      if (!ticket.has_arrived) {
        // Founder god mode: seat any customer even if they never tapped "I've Arrived"
        ticket.has_arrived = true;
        ticket.arrived_at = ticket.arrived_at || Date.now();
        ticket.arrived_time_ist = ticket.arrived_time_ist || formatIST(ticket.arrived_at);
      }
      const now = Date.now();
      markSeated(updates);
      updates.actual_wait_mins = Math.max(1, Math.floor((now - Number(ticket.joined_at || now)) / 60000));
    } else if (body.action === "remove") {
      updates.status = "no_show";
    } else if (body.action === "edit_party_size") {
      const size = Number(body.party_size);
      if (!Number.isFinite(size) || size < 1 || size > 20) return send(response, 400, { error: "Party size must be between 1 and 20" });
      updates.party_size = size;
    } else {
      return send(response, 400, { error: "Unknown queue action" });
    }
    await safeCommit([setDocument("queue_entries", ticket.id, toNumberedEntry(updates))]);
    // Update aggregates after founder queue action
    await updateRestaurantAggregates(ticket.restaurant_id);
    return send(response, 200, { success: true, message: "Queue action updated.", ticket: updates });
  }

  // Clear a venue's active queue (waiting / notified / delayed tickets removed)
  if (request.method === "POST" && path === "/api/founder/queue/clear-venue") {
    const founderErr = await requireFounder(request);
    if (founderErr) return send(response, founderErr.status, { error: founderErr.error });
    try { auth.assertSameOrigin(request); } catch (err) { return send(response, err.status || 403, { error: err.message || "Origin mismatch." }); }
    const restaurantId = body.restaurant_id;
    if (!restaurantId) return send(response, 400, { error: "Missing restaurant_id" });
    const firestoreEntries = await fetchQueueEntries();
    const entries = allQueueEntries(firestoreEntries);
    const targets = entries.filter(e => e.restaurant_id === restaurantId && ["waiting","notified","delayed"].includes(e.status));
    for (const e of targets) await deleteDocument("queue_entries", e.id);
    // Update aggregates after clearing venue queue
    await updateRestaurantAggregates(restaurantId);
    return send(response, 200, { success: true, message: `Cleared ${targets.length} active ticket(s) from the venue queue.`, cleared: targets.length });
  }

  // Purge test / stale entries: all historical (non-active) queue entries
  if (request.method === "POST" && path === "/api/founder/queue/purge") {
    const founderErr = await requireFounder(request);
    if (founderErr) return send(response, founderErr.status, { error: founderErr.error });
    try { auth.assertSameOrigin(request); } catch (err) { return send(response, err.status || 403, { error: err.message || "Origin mismatch." }); }
    const firestoreEntries = await fetchQueueEntries();
    const entries = allQueueEntries(firestoreEntries);
    const targets = entries.filter(e => !["waiting","notified","delayed"].includes(e.status));
    for (const e of targets) await deleteDocument("queue_entries", e.id);
    const affectedIds = new Set(targets.map(e => e.restaurant_id));
    // Update aggregates for all affected restaurants after purge
    for (const id of affectedIds) {
      await updateRestaurantAggregates(id);
    }
    return send(response, 200, { success: true, message: `Purged ${targets.length} stale/test queue entry(ies).`, purged: targets.length });
  }

  // Permanently delete EVERY legacy AI ghost-queue ticket (ticket_number "WM-G*"
  // or any non-real-human entry) from Firestore. Reads the RAW collection so the
  // display filter above cannot hide the very documents we intend to delete.
  if (request.method === "POST" && path === "/api/founder/queue/purge-ghosts") {
    const founderErr = await requireFounder(request);
    if (founderErr) return send(response, founderErr.status, { error: founderErr.error });
    try { auth.assertSameOrigin(request); } catch (err) { return send(response, err.status || 403, { error: err.message || "Origin mismatch." }); }
    const rawEntries = await listCollection("queue_entries");
    const ghosts = rawEntries.filter(e => isGhostTicket(normalizeQueueEntry(e)));
    for (const e of ghosts) await deleteDocument("queue_entries", e.id);
    const affectedIds = new Set(ghosts.map(e => normalizeQueueEntry(e).restaurant_id).filter(Boolean));
    for (const id of affectedIds) {
      await updateRestaurantAggregates(id);
    }
    return send(response, 200, { success: true, message: `Permanently deleted ${ghosts.length} ghost ticket(s).`, deleted: ghosts.length });
  }

  // Full network review feed for the Reliability Audit Watchdog
  if (request.method === "GET" && path === "/api/founder/reviews") {
    const founderErr = await requireFounder(request);
    if (founderErr) return send(response, founderErr.status, { error: founderErr.error });
    const docs = await listCollection("reviews");
    const firestoreReviews = docs;
    const unique = Object.values(firestoreReviews.reduce((acc, r) => { if (r && r.id) acc[r.id] = r; return acc; }, {}));
    unique.sort((a, b) => Number(b.created_at || b.rated_at || 0) - Number(a.created_at || a.rated_at || 0));
    const restaurants = await ensureRestaurants();
    const byId = {};
    for (const r of restaurants) byId[r.id] = r;
    const enriched = unique.map(r => ({ ...r, restaurant_name: (byId[r.restaurant_id] || {}).name || r.restaurant_name || "Unknown Venue" }));
    return send(response, 200, { success: true, reviews: enriched });
  }

  // Delete / hide a review and recalculate the restaurant's Reliability Score
  if (request.method === "DELETE" && path.startsWith("/api/founder/reviews/")) {
    const founderErr = await requireFounder(request);
    if (founderErr) return send(response, founderErr.status, { error: founderErr.error });
    try { auth.assertSameOrigin(request); } catch (err) { return send(response, err.status || 403, { error: err.message || "Origin mismatch." }); }
    const reviewId = path.split("/").pop();
    if (!reviewId) return send(response, 400, { error: "Missing review id" });
    const docs = await listCollection("reviews");
    const firestoreReviews = docs;
    const target = firestoreReviews.find(r => r.id === reviewId);
    const restaurantId = target ? target.restaurant_id : null;
    if (target) await deleteDocument("reviews", reviewId);
    // Also un-rate the linked ticket so it can't be double counted
    if (target && target.ticket_id) {
      const t = await fetchQueueEntry(target.ticket_id);
      if (t) {
        const unticket = { ...t, rated: false, rating: null, review_comment: "", comment: "", rated_at: null, rated_time_ist: null };
        await safeCommit([setDocument("queue_entries", target.ticket_id, toNumberedEntry(unticket))]);
      }
    }
    // Recalculate Reliability Score from remaining reviews
    if (restaurantId) {
      const all = await listCollection("reviews");
      const rated = all.filter(r => r.restaurant_id === restaurantId);
      const uniq = Object.values(rated.reduce((acc, r) => { acc[r.id] = r; return acc; }, {}));
      if (uniq.length) {
        const avg = uniq.reduce((s, r) => s + Number(r.rating || 0), 0) / uniq.length;
        const score = Math.max(50, Math.min(99, Math.round(55 + (avg - 1) * 11)));
        const grade = score >= 95 ? "A+" : score >= 90 ? "A" : score >= 80 ? "B" : "C";
        const rest = await findRestaurantById(restaurantId);
        if (rest) {
          await safeCommit([setDocument("restaurants", rest.id, { ...rest, reliability_score: score, reliability_grade: grade, reliability_manual_override: false, total_verified_checkins: uniq.length, average_rating: avg })]);
        }
      }
    }
    return send(response, 200, { success: true, message: "Review deleted and Reliability Score recalculated." });
  }

  // Edit a review (rating / comment) and recalculate the restaurant's Reliability Score
  if (request.method === "PATCH" && path.startsWith("/api/founder/reviews/")) {
    const founderErr = await requireFounder(request);
    if (founderErr) return send(response, founderErr.status, { error: founderErr.error });
    try { auth.assertSameOrigin(request); } catch (err) { return send(response, err.status || 403, { error: err.message || "Origin mismatch." }); }
    const reviewId = path.split("/").pop();
    if (!reviewId) return send(response, 400, { error: "Missing review id" });
    const docs = await listCollection("reviews");
    const target = docs.find(r => r && r.id === reviewId);
    if (!target) return send(response, 404, { error: "Review not found" });
    const restaurantId = target.restaurant_id;
    const updates = { ...target };
    let changed = false;
    if (body.rating !== undefined) {
      const stars = Number(body.rating);
      if (Number.isNaN(stars) || stars < 1 || stars > 5) return send(response, 400, { error: "Rating must be between 1 and 5" });
      updates.rating = stars;
      updates.stars = stars;
      updates.rated = true;
      changed = true;
    }
    if (body.comment !== undefined || body.review_comment !== undefined) {
      const text = String(body.review_comment !== undefined ? body.review_comment : body.comment || "").trim();
      updates.review_comment = text;
      updates.comment = text;
      changed = true;
    }
    if (!changed) return send(response, 400, { error: "No review fields provided" });
    updates.rated_at = updates.rated_at || Date.now();
    updates.rated_time_ist = updates.rated_time_ist || formatIST(updates.rated_at);
    await safeCommit([setDocument("reviews", reviewId, updates)]);
    // Mirror the change onto the linked queue-entry ticket so the rating stays consistent
    if (target.ticket_id) {
      const t = await fetchQueueEntry(target.ticket_id);
      if (t) {
        const merged = { ...t };
        if (updates.rating !== undefined) { merged.rating = updates.rating; merged.rated = true; }
        if (updates.review_comment !== undefined) { merged.review_comment = updates.review_comment; merged.comment = updates.review_comment; }
        await safeCommit([setDocument("queue_entries", target.ticket_id, toNumberedEntry(merged))]);
      }
    }
    // Recalculate Reliability Score from remaining reviews
    if (restaurantId) {
      const all = await listCollection("reviews");
      const rated = all.filter(r => r.restaurant_id === restaurantId);
      const uniq = Object.values(rated.reduce((acc, r) => { acc[r.id] = r; return acc; }, {}));
      if (uniq.length) {
        const avg = uniq.reduce((s, r) => s + Number(r.rating || 0), 0) / uniq.length;
        const score = Math.max(50, Math.min(99, Math.round(55 + (avg - 1) * 11)));
        const grade = score >= 95 ? "A+" : score >= 90 ? "A" : score >= 80 ? "B" : "C";
        const rest = await findRestaurantById(restaurantId);
        if (rest) {
          await safeCommit([setDocument("restaurants", rest.id, { ...rest, reliability_score: score, reliability_grade: grade, reliability_manual_override: false, total_verified_checkins: uniq.length, average_rating: avg })]);
        }
      }
    }
    return send(response, 200, { success: true, message: "Review updated and Reliability Score recalculated.", review: updates });
  }

  // Recalculate a restaurant's Reliability Score from its current reviews (clears manual override)
  if (request.method === "POST" && path === "/api/founder/reliability/recalculate") {
    const founderErr = await requireFounder(request);
    if (founderErr) return send(response, founderErr.status, { error: founderErr.error });
    try { auth.assertSameOrigin(request); } catch (err) { return send(response, err.status || 403, { error: err.message || "Origin mismatch." }); }
    const restaurantId = body.restaurant_id;
    if (!restaurantId) return send(response, 400, { error: "Missing restaurant_id" });
    const all = await listCollection("reviews");
    const uniq = Object.values(all.filter(r => r.restaurant_id === restaurantId).reduce((acc, r) => { acc[r.id] = r; return acc; }, {}));
    const rest = await findRestaurantById(restaurantId);
    if (!rest) return send(response, 404, { error: "Restaurant not found" });
    if (!uniq.length) return send(response, 400, { error: "No reviews to calculate from" });
    const avg = uniq.reduce((s, r) => s + Number(r.rating || 0), 0) / uniq.length;
    const score = Math.max(50, Math.min(99, Math.round(55 + (avg - 1) * 11)));
    const grade = score >= 95 ? "A+" : score >= 90 ? "A" : score >= 80 ? "B" : "C";
    await safeCommit([setDocument("restaurants", rest.id, { ...rest, reliability_score: score, reliability_grade: grade, reliability_verdict: "Recalculated from reviews", reliability_manual_override: false, total_verified_checkins: uniq.length, average_rating: avg })]);
    return send(response, 200, { success: true, message: `Reliability Score recalculated to ${score}% (Grade ${grade}) from ${uniq.length} review(s).`, reliability: { score, grade, avg } });
  }

  // Reorder a restaurant's live queue: move ticket_id to new_position (1-based, earliest joined first)
  if (request.method === "POST" && path === "/api/founder/queue/reorder") {
    const founderErr = await requireFounder(request);
    if (founderErr) return send(response, founderErr.status, { error: founderErr.error });
    try { auth.assertSameOrigin(request); } catch (err) { return send(response, err.status || 403, { error: err.message || "Origin mismatch." }); }
    const restaurantId = body.restaurant_id;
    const ticketId = body.ticket_id;
    const newPosition = Number(body.new_position);
    if (!restaurantId || !ticketId) return send(response, 400, { error: "Missing restaurant_id or ticket_id" });
    if (!Number.isFinite(newPosition) || newPosition < 1) return send(response, 400, { error: "new_position must be >= 1" });
    const firestoreEntries = await fetchQueueEntries();
    const entries = allQueueEntries(firestoreEntries).filter(e => e.restaurant_id === restaurantId && ["waiting", "notified", "delayed"].includes(e.status));
    entries.sort((a, b) => Number(a.joined_at || 0) - Number(b.joined_at || 0));
    if (!entries.find(e => e.id === ticketId)) return send(response, 404, { error: "Ticket not found in this venue's active queue" });
    const position = Math.min(newPosition, entries.length);
    const ordered = entries.filter(e => e.id !== ticketId);
    ordered.splice(position - 1, 0, entries.find(e => e.id === ticketId));
    const now = Date.now();
    const writes = ordered.map((e, index) => {
      const spaced = { ...e, joined_at: now - (ordered.length - 1 - index) * 60000, joined_at_ms: now - (ordered.length - 1 - index) * 60000 };
      spaced.joined_time_ist = spaced.joined_time_ist || formatIST(spaced.joined_at);
      return setDocument("queue_entries", e.id, toNumberedEntry(spaced));
    });
    if (writes.length) await safeCommit(writes);
    await updateRestaurantAggregates(restaurantId);
    return send(response, 200, { success: true, message: `Ticket moved to position ${position}.`, position });
  }

  // Export full network data (JSON). CSV is rendered client-side from this payload.
  if (request.method === "GET" && path === "/api/founder/export") {
    const founderErr = await requireFounder(request);
    if (founderErr) return send(response, founderErr.status, { error: founderErr.error });
    const restaurants = await ensureRestaurants().then(list => list.map(sanitizeRestaurant));
    const firestoreEntries = await fetchQueueEntries();
    const queueEntries = allQueueEntries(firestoreEntries);
    const docs = await listCollection("reviews");
    const firestoreReviews = docs;
    const settings = await listCollection("settings");
    const reviews = Object.values(firestoreReviews.reduce((acc, r) => { if (r && r.id) acc[r.id] = r; return acc; }, {}));
    return send(response, 200, {
      success: true,
      exported_at: new Date().toISOString(),
      exported_at_ist: new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) + ' IST',
      restaurants,
      queue_entries: queueEntries,
      reviews,
      settings
    });
  }

  // Founder impersonation: open any restaurant's Host Stand Dashboard without
  // the restaurant owner password (Founder authorization only).
  if (request.method === "GET" && path.startsWith("/api/founder/host-stand/queue/")) {
    const founderErr = await requireFounder(request);
    if (founderErr) return send(response, founderErr.status, { error: founderErr.error });
    const id = pathParts[pathParts.length - 1];
    const restaurant = await findRestaurantById(id);
    if (!restaurant) return send(response, 404, { error: "Restaurant not found" });
    const firestoreQueue = await fetchQueueEntries();
    let queue = allQueueEntries(firestoreQueue);
    // Auto-expire stale unarrived tickets whenever founder host-stand queues are loaded.
    const { entries: expiredQueue } = await expireStaleUnarrivedTickets(queue);
    queue = expiredQueue;
    const entries = queue.filter(entry => entry.restaurant_id === id && ["waiting", "notified", "delayed"].includes(entry.status)).sort((a, b) => Number(a.joined_at || 0) - Number(b.joined_at || 0));
    return send(response, 200, {
      restaurant: sanitizeRestaurant(restaurant),
      live_stats: getLiveStats(restaurant, entries),
      reliability: reliabilityFromRestaurant(restaurant),
      announcement: restaurant.announcement || '',
      queue: entries.map((entry, index) => { const { phone, ...safe } = entry; return { ...safe, phone: "", position_rank: index + 1, is_table_near: index < 2 && ["waiting", "delayed"].includes(safe.status) }; })
    });
  }

  return send(response, 404, { error: "Endpoint not found" });
}


function formatIST(ms) {
  return new Date(ms).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: true }) + " IST";
}
module.exports = async function handler(request, response) {
  corsOrigin = resolveCorsOrigin(request);
  const log = logger.requestLogger(request);
  response.setHeader("X-Request-Id", log.correlationId);
  if (request.method === "OPTIONS") {
    log.info("api.options", { path: String(request.url) });
    return send(response, 204, {});
  }

  let pathParts = Array.isArray(request.query?.path)
    ? request.query.path
    : String(request.query?.path || "").split("/").filter(Boolean);

  if (!pathParts.length && request.url) {
    const requestUrl = new URL(request.url, "http://localhost");
    pathParts = requestUrl.pathname.split("/").filter(Boolean);
  }

  log.info("api.request", { method: request.method, path: pathParts.join("/") });

  // Shared (cross-instance) rate limit. Fail closed if the store is
  // unreachable so rate-limit bypass is impossible and behaviour matches the
  // existing Firestore-degraded (503) handling.
  let rl;
  try {
    rl = await rateLimit.checkRateLimitShared(request, pathParts);
  } catch (rateErr) {
    return send(response, 503, { error: "Rate limiting unavailable." });
  }
  if (!rl.allowed) {
    log.warn("api.rate_limited", { path: pathParts.join("/"), limit: rl.limit, remaining: rl.remaining, reset: rl.reset });
    response.setHeader("Retry-After", Math.ceil((rl.reset - Date.now()) / 1000) || "1");
    return send(response, 429, { error: "Too many requests. Please slow down.", retry_after_ms: rl.reset - Date.now() });
  }

  try {
    // Hard response-time guard: Vercel functions must always answer, even when
    // an outbound Firestore/OAuth2 fetch stalls without timing out.
    await Promise.race([
      route(request, response, pathParts),
      new Promise((_, reject) => setTimeout(() => reject(new Error("Upstream timeout")), 12000))
    ]);
  } catch (error) {
    logger.captureException(error, {
      path: pathParts.join("/"),
      method: request.method,
      correlationId: log.correlationId
    });
    // Never leak internal stack traces, raw Firestore errors, or credential
    // details to the client. Return clean, generic messages only.
    if (error.status === 503 || error.status === 403) return send(response, 503, { error: "Service temporarily unavailable." });
    if (error.status === 404) return send(response, 503, { error: "Database is not available yet." });
    if (error instanceof SyntaxError) return send(response, 503, { error: "Service configuration error." });
    return send(response, 504, { error: "Upstream timeout." });
  }
};

// Testable surface for CORS and logging behaviour (unit tests only).
// Attaching properties to the handler function keeps api/index.js (which calls
// the handler directly) unchanged while exposing internals for tests.
module.exports.resolveCorsOrigin = resolveCorsOrigin;
module.exports.corsOriginForTest = {
  get() { return corsOrigin; },
  set(v) { corsOrigin = v; }
};
module.exports.sendForTest = send;
module.exports.loggerForTest = logger;

