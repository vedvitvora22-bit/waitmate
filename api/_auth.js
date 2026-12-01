"use strict";

const crypto = require("crypto");
const bcrypt = require("bcryptjs");

// ---------------------------------------------------------------------------
// Firestore dependency (injected for tests, defaults to the real helper).
// ---------------------------------------------------------------------------
const _firestore = require("./_firestore");
let firestore = _firestore;

function setFirestoreForTesting(fs) {
  firestore = fs;
}

// ---------------------------------------------------------------------------
// Password hashing (bcryptjs — pure JS, compatible with the Vercel Node.js
// serverless runtime; no native compilation required).
// Cost 12 ≈ ~250ms per hash on contemporary hardware, unique salt per password.
// ---------------------------------------------------------------------------
const BCRYPT_COST = 12;

async function hashPassword(password) {
  return await bcrypt.hash(String(password || ""), BCRYPT_COST);
}

async function verifyPassword(password, hash) {
  if (!hash || typeof hash !== "string") return false;
  return await bcrypt.compare(String(password || ""), hash);
}

// Detect legacy unsalted SHA-256 hashes (64 lowercase hex chars) for temporary
// migration verification. Never used to store new passwords.
function isLegacySha256(hash) {
  return /^[0-9a-f]{64}$/.test(String(hash || ""));
}

function sha256Hex(text) {
  return crypto.createHash("sha256").update(String(text || "")).digest("hex");
}

// ---------------------------------------------------------------------------
// Session infrastructure.
// ---------------------------------------------------------------------------
const SESSIONS_COLLECTION = "sessions";
const SESSION_COOKIE_NAME = "__wm_founder_session";
const OWNER_SESSION_COOKIE_NAME = "__wm_owner_session";
const SESSION_ABSOLUTE_TTL_MS = 8 * 60 * 60 * 1000; // 8-hour absolute lifetime
const SESSION_ABSOLUTE_TTL_SEC = Math.floor(SESSION_ABSOLUTE_TTL_MS / 1000); // 28800
const SESSION_IDLE_TTL_MS = 30 * 60 * 1000; // 30-minute idle timeout
// Only persist a last-activity refresh when the session has been idle for at
// least this long, to avoid a Firestore write on every authenticated read.
const LAST_ACTIVITY_WRITE_MIN_MS = 60 * 1000;

const FOUNDER_ROLE = "founder";
const FOUNDER_PRINCIPAL = "founder";
const OWNER_ROLE = "owner";

function generateSessionId() {
  return crypto.randomBytes(32).toString("hex"); // 256 bits of entropy
}

function hashSessionId(sessionId) {
  return crypto.createHash("sha256").update(String(sessionId || "")).digest("hex");
}

// Determines whether the current connection is HTTPS (production/Vercel sets
// x-forwarded-proto; local dev does not, so Secure is off there).
function isSecureConnection(request) {
  return String(request.headers["x-forwarded-proto"] || "").toLowerCase() === "https";
}

function expectedOrigin(request) {
  const proto = String(request.headers["x-forwarded-proto"] || "http");
  const host = request.headers["host"];
  if (!host) return null;
  return proto + "://" + host;
}

// Assert the Origin header matches the same origin for state-changing,
// cookie-authenticated requests (CSRF defence in addition to SameSite=Strict).
function assertSameOrigin(request) {
  const origin = request.headers["origin"];
  const expected = expectedOrigin(request);
  if (!expected || !origin || String(origin) !== expected) {
    const err = new Error("Origin mismatch.");
    err.status = 403;
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Founder credential resolution.
// The founder credential is configured exclusively via the FOUNDER_PASSWORD
// environment variable (required — fail closed when missing). A hash stored in
// Firestore (settings/founder.password_hash) takes precedence once a password
// change has been performed; otherwise the hash is derived from FOUNDER_PASSWORD.
// No hardcoded master password is ever accepted.
// ---------------------------------------------------------------------------
async function getFounderHash() {
  if (global._wmFounderHash) return global._wmFounderHash;

  // 1. Firestore-stored hash (set by /api/founder/change-password).
  try {
    const doc = await firestore.getDocument("settings", "founder");
    if (doc && doc.password_hash) {
      global._wmFounderHash = String(doc.password_hash);
      return global._wmFounderHash;
    }
  } catch {
    /* ignore read errors, fall through to env var */
  }

  // 2. FOUNDER_PASSWORD environment variable (bootstrap / recovery credential).
  const pwd = process.env.FOUNDER_PASSWORD;
  if (!pwd) return null; // fail closed: no founder credential configured
  const hash = await hashPassword(pwd);
  global._wmFounderHash = hash;
  return hash;
}

function clearFounderHashCache() {
  global._wmFounderHash = null;
}

// Verify a founder password. Supports bcrypt (modern) and legacy SHA-256
// (temporary migration). On a successful legacy verify, rehashes with bcrypt
// and persists to Firestore.
async function verifyFounderPassword(provided) {
  const hash = await getFounderHash();
  if (!hash) return false; // fail closed

  if (await verifyPassword(provided, hash)) return true;

  // Legacy SHA-256 migration path.
  if (isLegacySha256(hash) && sha256Hex(provided) === hash) {
    const newHash = await hashPassword(provided);
    try {
      await firestore.commitWrites([
        firestore.setDocument("settings", "founder", { password_hash: newHash })
      ]);
    } catch {
      /* persist best-effort; in-memory cache still updated below */
    }
    global._wmFounderHash = newHash;
    return true;
  }

  return false;
}

// ---------------------------------------------------------------------------
// Session lifecycle.
// ---------------------------------------------------------------------------
async function createSession(principalId, role) {
  const sessionId = generateSessionId();
  const sessionIdHash = hashSessionId(sessionId);
  const now = Date.now();
  const fields = {
    sessionIdHash,
    principalId: String(principalId),
    role: String(role),
    createdAt: now,
    lastActivityAt: now,
    expiresAt: now + SESSION_ABSOLUTE_TTL_MS,
    revoked: false
  };
  await firestore.commitWrites([
    firestore.setDocument("sessions", sessionIdHash, fields)
  ]);
  return { sessionId, principalId, role, createdAt: now, expiresAt: now + SESSION_ABSOLUTE_TTL_MS };
}

async function getSession(sessionId) {
  const sessionIdHash = hashSessionId(sessionId);
  return await firestore.getDocument("sessions", sessionIdHash);
}

// Validate a bearer session cookie. Returns the session principal/role or
// throws (401 missing/invalid/expired/idle-expired, 403 wrong role).
async function validateSession(sessionId, expectedRole) {
  const sessionIdHash = hashSessionId(sessionId);
  const doc = await firestore.getDocument("sessions", sessionIdHash);
  if (!doc) {
    const err = new Error("Invalid session.");
    err.status = 401;
    throw err;
  }
  if (doc.revoked === true) {
    const err = new Error("Session revoked.");
    err.status = 401;
    throw err;
  }
  const now = Date.now();
  if (now >= Number(doc.expiresAt || 0)) {
    const err = new Error("Session expired.");
    err.status = 401;
    throw err;
  }
  if (now >= Number(doc.lastActivityAt || 0) + SESSION_IDLE_TTL_MS) {
    const err = new Error("Session idle expired.");
    err.status = 401;
    throw err;
  }
  if (String(doc.role || "") !== String(expectedRole || "")) {
    const err = new Error("Invalid session role.");
    err.status = 403;
    throw err;
  }
  // Refresh last activity (throttled) so the idle window slides on use.
  if (now - Number(doc.lastActivityAt || 0) > LAST_ACTIVITY_WRITE_MIN_MS) {
    try {
      await firestore.commitWrites([
        firestore.setDocument("sessions", sessionIdHash, { lastActivityAt: now })
      ]);
    } catch {
      /* best-effort activity refresh; validation result stands */
    }
  }
  return {
    sessionId,
    principalId: doc.principalId,
    role: doc.role,
    createdAt: doc.createdAt,
    expiresAt: doc.expiresAt
  };
}

async function revokeSession(sessionId) {
  const sessionIdHash = hashSessionId(sessionId);
  const now = Date.now();
  await firestore.commitWrites([
    firestore.setDocument("sessions", sessionIdHash, { revoked: true, revokedAt: now })
  ]);
}

async function revokeAllSessionsForPrincipal(principalId, role) {
  const docs = await firestore.listCollection(SESSIONS_COLLECTION);
  const now = Date.now();
  const writes = [];
  for (const doc of docs || []) {
    if (String(doc.principalId) !== String(principalId)) continue;
    if (String(doc.role) !== String(role)) continue;
    if (doc.revoked === true) continue;
    writes.push(firestore.setDocument(SESSIONS_COLLECTION, doc.id || doc.sessionIdHash, {
      revoked: true,
      revokedAt: now
    }));
  }
  if (writes.length) await firestore.commitWrites(writes);
}

// ---------------------------------------------------------------------------
// Secure cookie helpers.
// ---------------------------------------------------------------------------
function createSessionCookie(sessionId, secure) {
  const parts = [
    `${SESSION_COOKIE_NAME}=${String(sessionId || "")}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${SESSION_ABSOLUTE_TTL_SEC}`
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

function clearSessionCookie(secure) {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    "Max-Age=0",
    "Expires=Thu, 01 Jan 1970 00:00:00 GMT"
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

function createOwnerSessionCookie(sessionId, secure) {
  const parts = [
    `${OWNER_SESSION_COOKIE_NAME}=${String(sessionId || "")}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${SESSION_ABSOLUTE_TTL_SEC}`
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

function clearOwnerSessionCookie(secure) {
  const parts = [
    `${OWNER_SESSION_COOKIE_NAME}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    "Max-Age=0",
    "Expires=Thu, 01 Jan 1970 00:00:00 GMT"
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

function getSessionCookieFromRequest(request) {
  const header = request.headers && (request.headers.cookie || request.headers["Cookie"]);
  if (!header) return null;
  const match = String(header).match(/(?:^|;\s*)__wm_founder_session=([^;]*)/);
  return match ? match[1] : null;
}

function getOwnerSessionCookieFromRequest(request) {
  const header = request.headers && (request.headers.cookie || request.headers["Cookie"]);
  if (!header) return null;
  const match = String(header).match(/(?:^|;\s*)__wm_owner_session=([^;]*)/);
  return match ? match[1] : null;
}

// ---------------------------------------------------------------------------
// Founder session middleware + CSRF.
// ---------------------------------------------------------------------------
async function requireFounderSession(request) {
  const sessionId = getSessionCookieFromRequest(request);
  if (!sessionId) {
    const err = new Error("Founder session required.");
    err.status = 401;
    throw err;
  }
  return await validateSession(sessionId, FOUNDER_ROLE);
}

async function requireOwnerSession(request) {
  const sessionId = getOwnerSessionCookieFromRequest(request);
  if (!sessionId) {
    const err = new Error("Owner session required.");
    err.status = 401;
    throw err;
  }
  return await validateSession(sessionId, OWNER_ROLE);
}

// ---------------------------------------------------------------------------
// Module surface.
// ---------------------------------------------------------------------------
module.exports = {
  hashPassword,
  verifyPassword,
  isLegacySha256,
  sha256Hex,
  verifyFounderPassword,
  clearFounderHashCache,
  getFounderHash,
  generateSessionId,
  hashSessionId,
  createSession,
  getSession,
  validateSession,
  revokeSession,
  revokeAllSessionsForPrincipal,
  createSessionCookie,
  clearSessionCookie,
  getSessionCookieFromRequest,
  requireFounderSession,
  assertSameOrigin,
  expectedOrigin,
  isSecureConnection,
  setFirestoreForTesting,
  SESSIONS_COLLECTION,
  SESSION_COOKIE_NAME,
  OWNER_SESSION_COOKIE_NAME,
  FOUNDER_ROLE,
  OWNER_ROLE,
  FOUNDER_PRINCIPAL,
  SESSION_ABSOLUTE_TTL_MS,
  SESSION_ABSOLUTE_TTL_SEC,
  SESSION_IDLE_TTL_MS,
  createOwnerSessionCookie,
  clearOwnerSessionCookie,
  getOwnerSessionCookieFromRequest,
  requireOwnerSession
};
