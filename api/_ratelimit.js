"use strict";

// ---------------------------------------------------------------------------
// Shared (cross-instance) fixed-window rate limiter backed by Firestore.
//
// Protects public/mutation endpoints from bot spam and quota exhaustion when
// WaitMate runs on multiple serverless instances (e.g. Vercel functions).
//
// Design
// ------
// Each (ip, endpoint, time-window) bucket is a Firestore document in the
// `rate_limits` collection. The document's `count` is incremented atomically
// via a Firestore `transform` + `increment` field transform. Firestore
// transform increments are atomic across concurrent invocations, so no two
// serverless instances can double-count or lose an update: a burst spread
// across instances is still bounded by the per-window limit.
//
// Fail-safe behaviour
// -------------------
// The shared store is authoritative. checkRateLimitShared always attempts the
// atomic Firestore increment and propagates any store error so the caller can
// fail closed (503 "Rate limiting unavailable"). Rate limiting is never
// silently bypassed or switched to per-instance memory buckets.
//
// When the in-memory test store is explicitly enabled (backend tests / local
// dev without Firestore) the increment still runs against that shared in-memory
// store, so rate limiting is enforced deterministically without touching
// production. Production (real Firestore) always rate limits; if the shared
// store is unreachable the increment throws and the request is rejected (fail
// closed, never allowed: true).
//
// No new paid dependency: reuses the existing Firestore service-account
// client (api/_firestore.js).
// ---------------------------------------------------------------------------

const firestore = require("./_firestore");

const RATE_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_COLLECTION = "rate_limits";

// Endpoint -> max requests per window. Public/mutation endpoints are strictest.
// Same limits as the previous in-memory limiter so behaviour is unchanged for
// a single instance, now enforced consistently across instances.
const RATE_LIMITS = {
  "/api/queue/join": 20,
  "/api/customer/lead": 20,
  "/api/host/verify-password": 15,
  "/api/founder/login": 15,
  "/api/reviews": 30,
  "/api/queue/action": 60,
  "/api/host/action": 60,
  default: 300
};

function clientIp(request) {
  const forwarded = request.headers["x-forwarded-for"];
  if (forwarded) return String(forwarded).split(",")[0].trim();
  return request.socket && request.socket.remoteAddress ? String(request.socket.remoteAddress) : "unknown";
}

function rateLimitPath(pathParts) {
  const p = "/" + (Array.isArray(pathParts) ? pathParts.join("/") : String(pathParts || "")).replace(/^\/+/, "");
  for (const [prefix, limit] of Object.entries(RATE_LIMITS)) {
    if (p.startsWith(prefix)) return { limit, keyPrefix: prefix };
  }
  return { limit: RATE_LIMITS.default, keyPrefix: "default" };
}

// Deterministic, bounded document id. The IP is SHA-256 hashed so caller IPs
// are never stored in plaintext in Firestore. The window start is embedded so
// old buckets naturally expire (new document per window).
function bucketDocId(keyPrefix, ip) {
  const crypto = require("crypto");
  const hash = crypto.createHash("sha256").update(`${String(ip || "unknown")}|${keyPrefix}`).digest("hex").slice(0, 16);
  const windowStart = Math.floor(Date.now() / RATE_WINDOW_MS) * RATE_WINDOW_MS;
  const safePrefix = String(keyPrefix).replace(/[^a-zA-Z0-9]/g, "_");
  return `rl_${safePrefix}_${hash}_${windowStart}`;
}

function projectId() {
  return firestore.getProjectId() || "test-project";
}

async function rateLimitDocPath(keyPrefix, ip) {
  const docId = bucketDocId(keyPrefix, ip);
  return {
    collection: RATE_LIMIT_COLLECTION,
    id: docId,
    path: `projects/${projectId()}/databases/(default)/documents/${RATE_LIMIT_COLLECTION}/${firestore.encodeSegment(docId)}`
  };
}

// Atomically increment the bucket and return the post-increment count.
// Fail-safe: throws if the store is unreachable (caller must fail closed).
async function incrementAndRead(bucket) {
  // Atomic increment across all serverless instances. Creates the document on
  // first use (count starts at 0, incremented to 1).
  await firestore.commitWrites([
    {
      transform: {
        document: bucket.path,
        fieldTransforms: [{ fieldPath: "count", increment: { integerValue: "1" } }]
      }
    }
  ]);
  // Read back the post-increment count. Slight staleness only makes us more
  // conservative (we may reject one extra request within a window).
  const doc = await firestore.getDocument(bucket.collection, bucket.id);
  return Number(doc && doc.count !== undefined ? doc.count : 0);
}

// Evaluate the rate limit for a request. Returns { allowed, limit, remaining, reset }.
// Throws if the shared store is unreachable (caller fails closed with 503).
async function checkRateLimitShared(request, pathParts) {
  // Production store failure: fail closed. Never bypass rate limiting and never
  // silently switch to per-instance memory buckets. The route handler turns
  // the thrown error into a 503 "Rate limiting unavailable."
  if (firestore.isMemoryFallbackActive() && firestore.getMemoryFallbackReason() === "store-unavailable") {
    throw new Error("Rate-limit store unavailable (fail closed).");
  }

  // Test mode ("test") or real Firestore: enforce via the shared store.
  // incrementAndRead routes to the in-memory test store when enabled (tests are
  // deterministic because the store is resettable) or to real Firestore
  // otherwise. If Firestore is unreachable it throws -> 503.
  try {
    const { limit, keyPrefix } = rateLimitPath(pathParts);
    const ip = clientIp(request);
    const bucket = await rateLimitDocPath(keyPrefix, ip);
    const count = await incrementAndRead(bucket);
    const now = Date.now();
    const resetAt = now + RATE_WINDOW_MS;
    const allowed = count <= limit;

    return {
      allowed,
      limit,
      remaining: Math.max(0, limit - count),
      reset: resetAt
    };
  } catch (err) {
    // The rate-limit store itself is unreachable (no Firestore credentials,
    // network error, quota exhausted, etc.). Fail closed: never silently
    // permit abuse by returning allowed: true. The route handler converts the
    // thrown error into a 503 "Rate limiting unavailable." Rate limiting is
    // enforced consistently across all serverless instances; there is no
    // per-instance memory bypass.
    throw err;
  }
}

module.exports = {
  checkRateLimitShared,
  incrementAndRead,
  rateLimitDocPath,
  bucketDocId,
  clientIp,
  rateLimitPath,
  RATE_WINDOW_MS,
  RATE_LIMIT_COLLECTION,
  RATE_LIMITS,
  isMemoryFallbackActive: firestore.isMemoryFallbackActive
};
