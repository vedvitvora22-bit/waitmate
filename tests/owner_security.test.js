// WaitMate Phase 6B.7 — Founder Delete CSRF Remediation & Owner Security tests.
// Mocked Firestore (in-memory). Never touches production Firestore.
// Run: node tests/owner_security.test.js

const crypto = require("crypto");
const path = require("path");
const Module = require("module");

// ---------------------------------------------------------------------------
// 1. Mock Firestore module (in-memory)
// ---------------------------------------------------------------------------
const store = new Map();
function col(coll) { if (!store.has(coll)) store.set(coll, new Map()); return store.get(coll); }
function toFirestoreValue(value) {
  if (value === null || value === undefined) return { nullValue: null };
  if (typeof value === "boolean") return { booleanValue: value };
  if (typeof value === "number") return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  return { stringValue: String(value) };
}
function fromFirestoreValue(value) {
  if (value === null || value === undefined) return null;
  if (Object.prototype.hasOwnProperty.call(value, "nullValue")) return null;
  if (Object.prototype.hasOwnProperty.call(value, "booleanValue")) return value.booleanValue;
  if (Object.prototype.hasOwnProperty.call(value, "integerValue")) return Number(value.integerValue);
  if (Object.prototype.hasOwnProperty.call(value, "doubleValue")) return Number(value.doubleValue);
  if (Object.prototype.hasOwnProperty.call(value, "stringValue")) return value.stringValue;
  if (value.mapValue) return fromFirestoreFields(value.mapValue.fields || {});
  if (value.arrayValue) return (value.arrayValue.values || []).map(fromFirestoreValue);
  return null;
}
function toFirestoreFields(object) {
  const fields = {};
  for (const [key, value] of Object.entries(object || {})) fields[key] = toFirestoreValue(value);
  return { fields };
}
function fromFirestoreFields(fields) {
  const object = {};
  for (const [key, value] of Object.entries(fields || {})) object[key] = fromFirestoreValue(value);
  return object;
}

const mockFirestore = {
  PROJECT_ID: "waitmate-test",
  getProjectId() { return "waitmate-test"; },
  async getAccessToken() { throw new Error("getAccessToken not mocked"); },
  async getDocument(collection, id) {
    const doc = col(collection).get(String(id));
    if (!doc) return null;
    return { id: String(id), ...fromFirestoreFields(doc.fields) };
  },
  async listCollection(collection) {
    const out = [];
    for (const [id, doc] of col(collection)) out.push({ id, ...fromFirestoreFields(doc.fields) });
    return out;
  },
  setDocument(collection, id, fields) {
    return { update: { name: `projects/waitmate-test/databases/(default)/documents/${collection}/${id}`, fields: toFirestoreFields(fields).fields } };
  },
  async commitWrites(writes) {
    for (const w of writes || []) {
      if (w.update) {
        const m = w.update.name.split("/documents/")[1];
        const [coll, ...rest] = m.split("/");
        const docId = rest.join("/");
        const fields = {};
        for (const [k, v] of Object.entries(w.update.fields || {})) fields[k] = fromFirestoreValue(v);
        col(coll).set(docId, { fields: toFirestoreFields(fields).fields, updateTime: String(Date.now()) });
      }
    }
    return {};
  },
  async safeUpdate(collection, id, updates) {
    const doc = col(collection).get(String(id));
    if (!doc) { const e = new Error("not found"); e.status = 404; throw e; }
    const current = fromFirestoreFields(doc.fields || {});
    const merged = { ...current, ...updates };
    col(collection).set(String(id), { fields: toFirestoreFields(merged).fields, updateTime: String(Date.now()) });
    return merged;
  },
  async deleteDocument(collection, id) { col(collection).delete(String(id)); return null; },
  async firestoreRequest() { throw new Error("not mocked"); },
  encodeSegment(v) { return encodeURIComponent(String(v)); },
  enableMemoryFallback() {},
  isMemoryFallbackActive() { return false; },
  conflict() { /* no-op for this mock */ },
  toFirestoreFields,
  fromFirestoreFields
};

const fsPath = path.resolve(__dirname, "..", "api/_firestore.js");
const handlerPath = path.resolve(__dirname, "..", "api/[...path].js");
delete require.cache[fsPath];
delete require.cache[handlerPath];
try { delete require.cache[path.resolve(__dirname, "..", "api/_auth.js")]; } catch {}
try { delete require.cache[path.resolve(__dirname, "..", "api/_history.js")]; } catch {}

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "./_firestore" || request === path.resolve(__dirname, "..", "api/_firestore.js") || request === fsPath) return mockFirestore;
  return origLoad.call(this, request, parent, isMain);
};
for (const key of Object.keys(require.cache)) {
  if (key.includes("api/_firestore.js")) require.cache[key].exports = mockFirestore;
}

const handler = require(handlerPath);
Module._load = origLoad;

// ---------------------------------------------------------------------------
// 2. Test harness
// ---------------------------------------------------------------------------
let ipCounter = 0;
function req(method, pathStr, body, headers = {}) {
  const b = body === undefined ? undefined : (typeof body === "string" ? body : JSON.stringify(body));
  ipCounter += 1;
  return {
    method, url: pathStr,
    headers: { "content-type": "application/json", "content-length": String(b ? Buffer.byteLength(b) : 0), "x-forwarded-for": `127.0.0.${ipCounter % 254}`, ...headers },
    socket: { remoteAddress: `127.0.0.${ipCounter % 254}` },
    body: b
  };
}
function res() {
  const chunks = []; let status = 200; const headers = [];
  return { status(s) { status = s; return this; },
    setHeader(k, v) { headers.push([k, v]); },
    getHeader() {}, removeHeader() {},
    send(data) { chunks.push(data === undefined ? "" : String(data)); },
    _get() { return { status, body: chunks.join(""), headers }; } };
}
async function call(method, pathStr, body, headers) {
  const r = req(method, pathStr, body, headers);
  const x = res();
  await handler(r, x);
  const { status, body: raw, headers: respHeaders } = x._get();
  let json = null;
  if (raw) { try { json = JSON.parse(raw); } catch { json = { _raw: raw }; } }
  return { status, json, text: raw, headers: respHeaders };
}

const auth = require(path.resolve(__dirname, "..", "api/_auth"));
auth.setFirestoreForTesting(mockFirestore);

const REST_A = "zz-owner-rest-a";
const REST_B = "zz-owner-rest-b";
let passes = 0; let failures = 0;

function check(name, fn) {
  return async () => { try { await fn(); passes += 1; console.log(`PASS - ${name}`); } catch (err) { failures += 1; console.log(`FAIL - ${name} :: ${err.message}`); } };
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }
function getCookie(headers, name) {
  if (!headers || !Array.isArray(headers)) return null;
  for (const entry of headers) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const k = String(entry[0] || "").toLowerCase();
    const v = String(entry[1] || "");
    if (k === "set-cookie") {
      const m = v.match(new RegExp(`(?:^|;\\s*)${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}=([^;]*)`));
      if (m) return m[1];
    }
  }
  return null;
}
function cookieHeaderValue(headers, name) {
  const c = getCookie(headers, name);
  return c ? `${name}=${c}` : "";
}
function assertEq(actual, expected, msg) { if (actual !== expected) throw new Error(`${msg} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`); }

const tests = [];

async function setup() {
  await mockFirestore.commitWrites([mockFirestore.setDocument("restaurants", REST_A, {
    id: REST_A, name: "ZZ Rest A", category: "Test", type: "restaurant", city: "Mumbai", address: "A St",
    is_queue_open: true, available_tables: 2, total_tables: 4, base_prep_time: 8,
    password_hash: await auth.hashPassword("restApass-12345678"), created_at: Date.now()
  })]);
  await mockFirestore.commitWrites([mockFirestore.setDocument("restaurants", REST_B, {
    id: REST_B, name: "ZZ Rest B", category: "Test", type: "restaurant", city: "Mumbai", address: "B St",
    is_queue_open: true, available_tables: 2, total_tables: 4, base_prep_time: 8,
    password_hash: await auth.hashPassword("restBpass-12345678"), created_at: Date.now()
  })]);
}

// Helper: login as owner and return session cookie
async function ownerLogin(restId, password) {
  const r = await call("POST", "/api/host/login", { restaurant_id: restId, password });
  return r;
}

// Helper: create owner session directly via auth
async function createOwnerSession(restId, role = auth.OWNER_ROLE) {
  return await auth.createSession(restId, role);
}

// ---------------------------------------------------------------------------
// TESTS
// ---------------------------------------------------------------------------

// Owner login valid
tests.push(check("Owner valid login creates session", async () => {
  const r = await ownerLogin(REST_A, "restApass-12345678");
  assert(r.status === 200, `login should be 200, got ${r.status}`);
  assert(r.json.authenticated === true, "should be authenticated");
  assert(r.json.role === "owner", "role should be owner");
  assert(r.json.restaurant_id === REST_A, "restaurant_id should match");
  // Cookie set in headers
  const cookie = getCookie(r.headers, "__wm_owner_session");
  assert(cookie && cookie.length > 0, "owner session cookie should be set in Set-Cookie header");
}));

// Owner login invalid password
tests.push(check("Owner invalid password rejected", async () => {
  const r = await ownerLogin(REST_A, "wrongpass-12345678");
  assert(r.status === 401, `invalid password should be 401, got ${r.status}`);
}));

// Owner login nonexistent restaurant
tests.push(check("Owner login nonexistent restaurant rejected", async () => {
  const r = await ownerLogin("zz-does-not-exist", "anything");
  assert(r.status === 404, `nonexistent restaurant should be 404, got ${r.status}`);
}));

// Owner session cookie attributes
tests.push(check("Owner session cookie has HttpOnly, SameSite=Strict", async () => {
  const r = await ownerLogin(REST_A, "restApass-12345678");
  const cookie = getCookie(r.headers, "__wm_owner_session") || "";
  // Find the raw Set-Cookie header value
  let raw = "";
  for (const entry of r.headers || []) {
    if (Array.isArray(entry) && entry.length >= 2 && String(entry[0]).toLowerCase() === "set-cookie") {
      raw = String(entry[1]);
      break;
    }
  }
  assert(raw.includes("HttpOnly"), "owner cookie should be HttpOnly");
  assert(raw.includes("SameSite=Strict"), "owner cookie should be SameSite=Strict");
  assert(raw.includes("Path=/"), "owner cookie should be Path=/");
  assert(!raw.includes("Secure"), "owner cookie should NOT be Secure over plain HTTP");
}));

// Owner can access own host queue
tests.push(check("Owner can access own host queue", async () => {
  const r = await ownerLogin(REST_A, "restApass-12345678");
  const sessionCookie = cookieHeaderValue(r.headers, "__wm_owner_session");
  const q = await call("GET", `/api/host/queue/${REST_A}`, undefined, { cookie: sessionCookie });
  assert(q.status === 200, `own queue should be 200, got ${q.status}`);
  assert(q.json.restaurant.id === REST_A, "should return own restaurant");
}));

// Owner CANNOT access another restaurant's host queue (cross-restaurant rejection)
tests.push(check("Owner cannot access another restaurant's host queue", async () => {
  const r = await ownerLogin(REST_A, "restApass-12345678");
  const sessionCookie = cookieHeaderValue(r.headers, "__wm_owner_session");
  const q = await call("GET", `/api/host/queue/${REST_B}`, undefined, { cookie: sessionCookie });
  assert(q.status === 403, `cross-restaurant queue should be 403, got ${q.status}`);
}));

// Owner without session rejected on host queue
tests.push(check("Owner host queue requires session", async () => {
  const q = await call("GET", `/api/host/queue/${REST_A}`);
  assert(q.status === 401, `no session should be 401, got ${q.status}`);
}));

// Owner session role cannot be forged (founder session used for owner endpoint)
tests.push(check("Founder session cannot access owner host queue", async () => {
  process.env.FOUNDER_PASSWORD = "founder-pass-12345678";
  auth.clearFounderHashCache();
  const founderSession = await auth.createSession(auth.FOUNDER_PRINCIPAL, auth.FOUNDER_ROLE);
  const founderCookie = auth.createSessionCookie(founderSession.sessionId, false);
  const q = await call("GET", `/api/host/queue/${REST_A}`, undefined, { cookie: founderCookie });
  assert(q.status === 401 || q.status === 403, `founder session on owner endpoint should be rejected, got ${q.status}`);
}));

// Owner session creation directly via auth (session id is random + hashed)
tests.push(check("Owner session id is cryptographically random and hashed", async () => {
  const session = await createOwnerSession(REST_A);
  assert(session.sessionId && session.sessionId.length === 64, "session id should be 64 hex chars");
  const doc = await mockFirestore.getDocument("sessions", auth.hashSessionId(session.sessionId));
  assert(doc, "session doc should exist");
  assert(doc.sessionIdHash !== session.sessionId, "plaintext session id must NOT be stored");
  assert(doc.principalId === REST_A, "principal should be restaurant id");
  assert(doc.role === "owner", "role should be owner");
}));

// Owner session expiry enforced
tests.push(check("Owner expired session rejected", async () => {
  const session = await createOwnerSession(REST_A);
  const sidHash = auth.hashSessionId(session.sessionId);
  const doc = await mockFirestore.getDocument("sessions", sidHash);
  await mockFirestore.safeUpdate("sessions", sidHash, { expiresAt: Date.now() - 1000 });
  let threw = false;
  try { await auth.validateSession(session.sessionId, auth.OWNER_ROLE); } catch (err) { threw = true; assert(err.status === 401, `expired should be 401`); }
  assert(threw, "expired session should throw");
}));

// Owner session revoked on logout
tests.push(check("Owner logout revokes session", async () => {
  const session = await createOwnerSession(REST_A);
  await auth.revokeSession(session.sessionId);
  let threw = false;
  try { await auth.validateSession(session.sessionId, auth.OWNER_ROLE); } catch (err) { threw = true; assert(err.status === 401, `revoked should be 401`); }
  assert(threw, "revoked session should throw");
}));

// Owner cannot access founder-only endpoints (founder session required)
tests.push(check("Owner cannot access founder analytics endpoint", async () => {
  const session = await createOwnerSession(REST_A);
  const ownerCookie = auth.createOwnerSessionCookie(session.sessionId, false);
  const r = await call("GET", "/api/founder/analytics", undefined, { cookie: ownerCookie });
  assert(r.status === 401, `owner on founder endpoint should be 401, got ${r.status}`);
}));

// Founder cannot access owner host queue (already tested above, but verify founder session on owner endpoint)
tests.push(check("Founder session rejected on owner host action", async () => {
  process.env.FOUNDER_PASSWORD = "founder-pass-12345678";
  auth.clearFounderHashCache();
  const founderSession = await auth.createSession(auth.FOUNDER_PRINCIPAL, auth.FOUNDER_ROLE);
  const founderCookie = auth.createSessionCookie(founderSession.sessionId, false);
  const r = await call("POST", "/api/host/action", { action: "notify", ticket_id: "some-ticket", restaurant_id: REST_A }, { cookie: founderCookie });
  // host/action doesn't check owner session in current handler - it just needs restaurant password
  // but founder shouldn't have a valid restaurant password. Let's verify it's rejected for missing password.
  assert(r.status === 400 || r.status === 401, `founder on host action should be rejected, got ${r.status}`);
}));

// Universal/fallback passwords no longer work (no hardcoded fallback)
tests.push(check("No universal host password works", async () => {
  const r = await ownerLogin(REST_A, "universal-host-password");
  assert(r.status === 401, `universal password should be 401, got ${r.status}`);
}));

// Owner session idle timeout enforced
tests.push(check("Owner idle-expired session rejected", async () => {
  const session = await createOwnerSession(REST_A);
  const sidHash = auth.hashSessionId(session.sessionId);
  const doc = await mockFirestore.getDocument("sessions", sidHash);
  await mockFirestore.safeUpdate("sessions", sidHash, { lastActivityAt: Date.now() - auth.SESSION_IDLE_TTL_MS - 1000 });
  let threw = false;
  try { await auth.validateSession(session.sessionId, auth.OWNER_ROLE); } catch (err) { threw = true; assert(err.status === 401, `idle-expired should be 401`); }
  assert(threw, "idle-expired session should throw");
}));

// Owner session restoration via /api/host/session
tests.push(check("Owner session restoration works", async () => {
  const r = await ownerLogin(REST_A, "restApass-12345678");
  const sessionCookie = cookieHeaderValue(r.headers, "__wm_owner_session");
  const s = await call("GET", "/api/host/session", undefined, { cookie: sessionCookie });
  assert(s.status === 200, `session restore should be 200, got ${s.status}`);
  assert(s.json.authenticated === true, "should be authenticated");
  assert(s.json.restaurant_id === REST_A, "restaurant id should match");
}));

// Owner logout clears cookie
tests.push(check("Owner logout clears session", async () => {
  const session = await createOwnerSession(REST_A);
  const cookie = auth.createOwnerSessionCookie(session.sessionId, false);
  const r = await call("POST", "/api/host/logout", undefined, {
    cookie,
    host: "localhost",
    "x-forwarded-proto": "http",
    origin: "http://localhost"
  });
  assert(r.status === 200, `logout should be 200, got ${r.status}`);
  let threw = false;
  try { await auth.validateSession(session.sessionId, auth.OWNER_ROLE); } catch (err) { threw = true; assert(err.status === 401); }
  assert(threw, "logged-out owner session should not validate");
}));

// Owner action on another restaurant's ticket rejected (cross-restaurant ticket action)
tests.push(check("Cross-restaurant ticket mutation rejected via host action", async () => {
  // First create a ticket at REST_A
  const join = await call("POST", "/api/queue/join", {
    name: "Cross Rest Diner", phone: "9999999999", party_size: 2,
    restaurant_id: REST_A, device_id: "zz-device-cross-2", source: "cross-test"
  });
  assert(join.status === 200, "join should succeed");
  const ticketId = join.json.ticket_id;

  // Login as REST_B owner
  const r = await ownerLogin(REST_B, "restBpass-12345678");
  const sessionCookie = cookieHeaderValue(r.headers, "__wm_owner_session");

  // REST_B owner tries to act on REST_A's ticket via host/action
  const q = await call("POST", "/api/host/action", { action: "notify", ticket_id: ticketId, restaurant_id: REST_A }, {
    cookie: sessionCookie,
    host: "localhost",
    "x-forwarded-proto": "http",
    origin: "http://localhost"
  });
  assert(q.status === 403, `cross-restaurant ticket action should be 403, got ${q.status}`);
}));

// Missing owner login credentials rejected
tests.push(check("Missing owner login credentials rejected", async () => {
  const r = await call("POST", "/api/host/login", {});
  assert(r.status === 400, `missing credentials should be 400, got ${r.status}`);
}));

// Invalid owner CSRF Origin rejected
tests.push(check("Invalid owner CSRF Origin rejected", async () => {
  const r = await ownerLogin(REST_A, "restApass-12345678");
  assert(r.status === 200, "login should succeed");
  const sessionCookie = cookieHeaderValue(r.headers, "__wm_owner_session");
  const q = await call("POST", "/api/host/action", { action: "toggle_queue", restaurant_id: REST_A, is_open: false }, {
    cookie: sessionCookie,
    host: "localhost",
    "x-forwarded-proto": "http",
    origin: "http://evil.com"
  });
  assert(q.status === 403, `invalid origin should be 403, got ${q.status}`);
}));

// Valid same-origin owner mutation accepted
tests.push(check("Valid same-origin owner mutation accepted", async () => {
  const r = await ownerLogin(REST_A, "restApass-12345678");
  const sessionCookie = cookieHeaderValue(r.headers, "__wm_owner_session");
  const q = await call("POST", "/api/host/action", { action: "update_announcement", restaurant_id: REST_A, announcement: "Security test announcement" }, {
    cookie: sessionCookie,
    host: "localhost",
    "x-forwarded-proto": "http",
    origin: "http://localhost"
  });
  assert(q.status === 200, `valid same-origin mutation should be 200, got ${q.status}`);
  assert(q.json.success === true, "should report success");
}));

// Owner password change succeeds
tests.push(check("Owner password change succeeds", async () => {
  const r = await ownerLogin(REST_A, "restApass-12345678");
  const sessionCookie = cookieHeaderValue(r.headers, "__wm_owner_session");
  const cp = await call("POST", "/api/host/change-password", { restaurant_id: REST_A, current_password: "restApass-12345678", new_password: "restAnew-12345678" }, {
    cookie: sessionCookie,
    host: "localhost",
    "x-forwarded-proto": "http",
    origin: "http://localhost"
  });
  assert(cp.status === 200, `password change should be 200, got ${cp.status}`);
  // Old password no longer works
  const old = await ownerLogin(REST_A, "restApass-12345678");
  assert(old.status === 401, `old password should be rejected after change, got ${old.status}`);
  // Restore original password
  const r2 = await ownerLogin(REST_A, "restAnew-12345678");
  const sessionCookie2 = cookieHeaderValue(r2.headers, "__wm_owner_session");
  await call("POST", "/api/host/change-password", { restaurant_id: REST_A, current_password: "restAnew-12345678", new_password: "restApass-12345678" }, {
    cookie: sessionCookie2,
    host: "localhost",
    "x-forwarded-proto": "http",
    origin: "http://localhost"
  });
}));

// Incorrect current password rejected on owner change
tests.push(check("Incorrect current password rejected on owner change", async () => {
  const r = await ownerLogin(REST_A, "restApass-12345678");
  const sessionCookie = cookieHeaderValue(r.headers, "__wm_owner_session");
  const cp = await call("POST", "/api/host/change-password", { restaurant_id: REST_A, current_password: "wrongcurrent-12345678", new_password: "restAnew2-12345678" }, {
    cookie: sessionCookie,
    host: "localhost",
    "x-forwarded-proto": "http",
    origin: "http://localhost"
  });
  assert(cp.status === 401, `incorrect current password should be 401, got ${cp.status}`);
}));

// Session invalidated after owner password change
tests.push(check("Session invalidated after owner password change", async () => {
  const r = await ownerLogin(REST_A, "restApass-12345678");
  const sessionCookie = cookieHeaderValue(r.headers, "__wm_owner_session");
  await call("POST", "/api/host/change-password", { restaurant_id: REST_A, current_password: "restApass-12345678", new_password: "restAnew3-12345678" }, {
    cookie: sessionCookie,
    host: "localhost",
    "x-forwarded-proto": "http",
    origin: "http://localhost"
  });
  const q = await call("GET", "/api/host/session", undefined, { cookie: sessionCookie });
  assert(q.status === 401, `old session should be 401 after password change, got ${q.status}`);
  // Restore password
  const r2 = await ownerLogin(REST_A, "restAnew3-12345678");
  const sessionCookie2 = cookieHeaderValue(r2.headers, "__wm_owner_session");
  await call("POST", "/api/host/change-password", { restaurant_id: REST_A, current_password: "restAnew3-12345678", new_password: "restApass-12345678" }, {
    cookie: sessionCookie2,
    host: "localhost",
    "x-forwarded-proto": "http",
    origin: "http://localhost"
  });
}));

// Founder reset invalidates owner sessions
tests.push(check("Founder reset invalidates owner sessions", async () => {
  process.env.FOUNDER_PASSWORD = "founder-pass-12345678";
  auth.clearFounderHashCache();
  const r = await ownerLogin(REST_A, "restApass-12345678");
  const sessionCookie = cookieHeaderValue(r.headers, "__wm_owner_session");
  const founderSession = await auth.createSession(auth.FOUNDER_PRINCIPAL, auth.FOUNDER_ROLE);
  const founderCookie = auth.createSessionCookie(founderSession.sessionId, false);
  const fr = await call("POST", "/api/founder/restaurant/reset-password", { restaurant_id: REST_A, new_password: "founderReset-12345678" }, {
    cookie: founderCookie,
    host: "localhost",
    "x-forwarded-proto": "http",
    origin: "http://localhost"
  });
  assert(fr.status === 200, `founder reset should be 200, got ${fr.status}`);
  const q = await call("GET", "/api/host/session", undefined, { cookie: sessionCookie });
  assert(q.status === 401, `owner session should be 401 after founder reset, got ${q.status}`);
  await call("POST", "/api/founder/restaurant/reset-password", { restaurant_id: REST_A, new_password: "restApass-12345678" }, {
    cookie: founderCookie,
    host: "localhost",
    "x-forwarded-proto": "http",
    origin: "http://localhost"
  });
  delete process.env.FOUNDER_PASSWORD;
  auth.clearFounderHashCache();
}));

// Customer token cannot access owner host action
tests.push(check("Customer token cannot access owner host action", async () => {
  const join = await call("POST", "/api/queue/join", {
    name: "Customer Token Tester", phone: "8888888888", party_size: 1,
    restaurant_id: REST_A, device_id: "zz-device-cust-token", source: "cust-token-test"
  });
  assert(join.status === 200, "join should succeed");
  const accessToken = join.json.access_token;
  const ticketId = join.json.ticket_id;
  const q = await call("POST", "/api/host/action", { action: "notify", ticket_id: ticketId, restaurant_id: REST_A }, {
    "x-access-token": accessToken,
    host: "localhost",
    "x-forwarded-proto": "http",
    origin: "http://localhost"
  });
  assert(q.status === 401, `customer token on owner endpoint should be 401, got ${q.status}`);
}));

// Founder delete CSRF protection
tests.push(check("Founder delete: unauthenticated request rejected", async () => {
  process.env.FOUNDER_PASSWORD = "founder-pass-12345678";
  auth.clearFounderHashCache();
  const q = await call("POST", "/api/founder/restaurant/delete", { restaurant_id: REST_A }, {
    host: "localhost",
    "x-forwarded-proto": "http",
    origin: "http://localhost"
  });
  assert(q.status === 401, `unauthenticated delete should be 401, got ${q.status}`);
  // Restaurant must still exist
  const exists = await mockFirestore.getDocument("restaurants", REST_A);
  assert(exists, "restaurant should still exist after unauthenticated delete attempt");
}));

tests.push(check("Founder delete: invalid Origin rejected", async () => {
  process.env.FOUNDER_PASSWORD = "founder-pass-12345678";
  auth.clearFounderHashCache();
  const founderSession = await auth.createSession(auth.FOUNDER_PRINCIPAL, auth.FOUNDER_ROLE);
  const founderCookie = auth.createSessionCookie(founderSession.sessionId, false);
  const q = await call("POST", "/api/founder/restaurant/delete", { restaurant_id: REST_A }, {
    cookie: founderCookie,
    host: "localhost",
    "x-forwarded-proto": "http",
    origin: "http://evil.com"
  });
  assert(q.status === 403, `invalid origin delete should be 403, got ${q.status}`);
  // Restaurant must still exist (no mutation)
  const exists = await mockFirestore.getDocument("restaurants", REST_A);
  assert(exists, "restaurant should still exist after CSRF-rejected delete");
}));

tests.push(check("Founder delete: missing Origin rejected", async () => {
  process.env.FOUNDER_PASSWORD = "founder-pass-12345678";
  auth.clearFounderHashCache();
  const founderSession = await auth.createSession(auth.FOUNDER_PRINCIPAL, auth.FOUNDER_ROLE);
  const founderCookie = auth.createSessionCookie(founderSession.sessionId, false);
  const q = await call("POST", "/api/founder/restaurant/delete", { restaurant_id: REST_A }, {
    cookie: founderCookie,
    host: "localhost",
    "x-forwarded-proto": "http"
  });
  assert(q.status === 403, `missing origin delete should be 403, got ${q.status}`);
  const exists = await mockFirestore.getDocument("restaurants", REST_A);
  assert(exists, "restaurant should still exist after missing-origin delete attempt");
}));

tests.push(check("Founder delete: valid same-origin request succeeds", async () => {
  process.env.FOUNDER_PASSWORD = "founder-pass-12345678";
  auth.clearFounderHashCache();
  // Create a dedicated restaurant for deletion testing
  await mockFirestore.commitWrites([mockFirestore.setDocument("restaurants", "zz-delete-test-rest", {
    id: "zz-delete-test-rest", name: "ZZ Delete Test", category: "Test", type: "restaurant", city: "Mumbai",
    address: "Delete St", is_queue_open: true, available_tables: 2, total_tables: 4, base_prep_time: 8,
    password_hash: await auth.hashPassword("deleteTestPass-12345678"), created_at: Date.now()
  })]);
  const founderSession = await auth.createSession(auth.FOUNDER_PRINCIPAL, auth.FOUNDER_ROLE);
  const founderCookie = auth.createSessionCookie(founderSession.sessionId, false);
  const q = await call("POST", "/api/founder/restaurant/delete", { restaurant_id: "zz-delete-test-rest" }, {
    cookie: founderCookie,
    host: "localhost",
    "x-forwarded-proto": "http",
    origin: "http://localhost"
  });
  assert(q.status === 200, `valid delete should be 200, got ${q.status}`);
  assert(q.json.success === true, "delete should report success");
  // Restaurant should be deleted
  const gone = await mockFirestore.getDocument("restaurants", "zz-delete-test-rest");
  assert(!gone, "restaurant should be deleted after valid delete request");
}));

tests.push(check("Founder delete: invalid Origin with valid founder session rejected", async () => {
  process.env.FOUNDER_PASSWORD = "founder-pass-12345678";
  auth.clearFounderHashCache();
  await mockFirestore.commitWrites([mockFirestore.setDocument("restaurants", "zz-delete-csrf-rest", {
    id: "zz-delete-csrf-rest", name: "ZZ Delete CSRF", category: "Test", type: "restaurant", city: "Mumbai",
    address: "CSRF St", is_queue_open: true, available_tables: 2, total_tables: 4, base_prep_time: 8,
    password_hash: await auth.hashPassword("deleteCsrfPass-12345678"), created_at: Date.now()
  })]);
  const founderSession = await auth.createSession(auth.FOUNDER_PRINCIPAL, auth.FOUNDER_ROLE);
  const founderCookie = auth.createSessionCookie(founderSession.sessionId, false);
  const q = await call("POST", "/api/founder/restaurant/delete", { restaurant_id: "zz-delete-csrf-rest" }, {
    cookie: founderCookie,
    host: "localhost",
    "x-forwarded-proto": "http",
    origin: "http://evil.com"
  });
  assert(q.status === 403, `invalid origin + valid session should be 403, got ${q.status}`);
  const exists = await mockFirestore.getDocument("restaurants", "zz-delete-csrf-rest");
  assert(exists, "restaurant should still exist after CSRF-rejected delete with valid session");
}));

// Founder seed CSRF protection
tests.push(check("Founder seed: unauthenticated request rejected", async () => {
  process.env.FOUNDER_PASSWORD = "founder-pass-12345678";
  auth.clearFounderHashCache();
  const beforeCount = (await mockFirestore.listCollection("reviews")).length;
  const q = await call("POST", "/api/reviews/seed", {}, {
    host: "localhost",
    "x-forwarded-proto": "http",
    origin: "http://localhost"
  });
  assert(q.status === 401, `unauthenticated seed should be 401, got ${q.status}`);
  const afterCount = (await mockFirestore.listCollection("reviews")).length;
  assert(afterCount === beforeCount, `no reviews should be written on unauthenticated seed`);
}));

tests.push(check("Founder seed: invalid Origin rejected", async () => {
  process.env.FOUNDER_PASSWORD = "founder-pass-12345678";
  auth.clearFounderHashCache();
  const founderSession = await auth.createSession(auth.FOUNDER_PRINCIPAL, auth.FOUNDER_ROLE);
  const founderCookie = auth.createSessionCookie(founderSession.sessionId, false);
  const beforeCount = (await mockFirestore.listCollection("reviews")).length;
  const q = await call("POST", "/api/reviews/seed", {}, {
    cookie: founderCookie,
    host: "localhost",
    "x-forwarded-proto": "http",
    origin: "http://evil.com"
  });
  assert(q.status === 403, `invalid origin seed should be 403, got ${q.status}`);
  const afterCount = (await mockFirestore.listCollection("reviews")).length;
  assert(afterCount === beforeCount, `no reviews should be written on CSRF-rejected seed`);
}));

tests.push(check("Founder seed: missing Origin rejected", async () => {
  process.env.FOUNDER_PASSWORD = "founder-pass-12345678";
  auth.clearFounderHashCache();
  const founderSession = await auth.createSession(auth.FOUNDER_PRINCIPAL, auth.FOUNDER_ROLE);
  const founderCookie = auth.createSessionCookie(founderSession.sessionId, false);
  const beforeCount = (await mockFirestore.listCollection("reviews")).length;
  const q = await call("POST", "/api/reviews/seed", {}, {
    cookie: founderCookie,
    host: "localhost",
    "x-forwarded-proto": "http"
  });
  assert(q.status === 403, `missing origin seed should be 403, got ${q.status}`);
  const afterCount = (await mockFirestore.listCollection("reviews")).length;
  assert(afterCount === beforeCount, `no reviews should be written on missing-origin seed`);
}));

tests.push(check("Founder seed: valid same-origin request succeeds", async () => {
  process.env.FOUNDER_PASSWORD = "founder-pass-12345678";
  auth.clearFounderHashCache();
  const founderSession = await auth.createSession(auth.FOUNDER_PRINCIPAL, auth.FOUNDER_ROLE);
  const founderCookie = auth.createSessionCookie(founderSession.sessionId, false);
  const beforeCount = (await mockFirestore.listCollection("reviews")).length;
  const q = await call("POST", "/api/reviews/seed", {}, {
    cookie: founderCookie,
    host: "localhost",
    "x-forwarded-proto": "http",
    origin: "http://localhost"
  });
  assert(q.status === 200, `valid seed should be 200, got ${q.status}`);
  assert(q.json.success === true, "seed should report success");
  const afterCount = (await mockFirestore.listCollection("reviews")).length;
  assert(afterCount > beforeCount, "reviews should be written after valid seed");
  // Verify seeded reviews are marked is_sample=1
  const seeded = (await mockFirestore.listCollection("reviews")).filter(r => r.is_sample === 1);
  assert(seeded.length > 0, "seeded reviews should be marked is_sample=1");
}));

tests.push(check("Founder seed: invalid Origin with valid founder session rejected", async () => {
  process.env.FOUNDER_PASSWORD = "founder-pass-12345678";
  auth.clearFounderHashCache();
  const founderSession = await auth.createSession(auth.FOUNDER_PRINCIPAL, auth.FOUNDER_ROLE);
  const founderCookie = auth.createSessionCookie(founderSession.sessionId, false);
  const beforeCount = (await mockFirestore.listCollection("reviews")).length;
  const q = await call("POST", "/api/reviews/seed", {}, {
    cookie: founderCookie,
    host: "localhost",
    "x-forwarded-proto": "http",
    origin: "http://evil.com"
  });
  assert(q.status === 403, `invalid origin + valid session should be 403, got ${q.status}`);
  const afterCount = (await mockFirestore.listCollection("reviews")).length;
  assert(afterCount === beforeCount, `no reviews should be written on CSRF-rejected seed with valid session`);
}));

// Cleanup
async function cleanup() {
  try { await mockFirestore.deleteDocument("restaurants", REST_A); } catch {}
  try { await mockFirestore.deleteDocument("restaurants", REST_B); } catch {}
  try { await mockFirestore.deleteDocument("restaurants", "zz-delete-test-rest"); } catch {}
  try { await mockFirestore.deleteDocument("restaurants", "zz-delete-csrf-rest"); } catch {}
  const docs = await mockFirestore.listCollection("sessions");
  for (const d of docs) { try { await mockFirestore.deleteDocument("sessions", d.id); } catch {} }
  const qdocs = await mockFirestore.listCollection("queue_entries");
  for (const d of qdocs) { try { await mockFirestore.deleteDocument("queue_entries", d.id); } catch {} }
  const rdocs = await mockFirestore.listCollection("reviews");
  for (const d of rdocs) { try { await mockFirestore.deleteDocument("reviews", d.id); } catch {} }
}

async function main() {
  console.log("WaitMate Phase 6B.5 — Owner & Cross-Role Security Tests\n");
  console.log("Using in-memory Firestore stub. No production resources accessed.\n");
  await setup();
  try {
    for (const t of tests) await t();
  } finally {
    await cleanup();
    delete process.env.FOUNDER_PASSWORD;
    auth.clearFounderHashCache();
  }
  console.log(`\n${passes} passed, ${failures} failed out of ${tests.length} checks`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("SCRIPT ERROR:", err.message);
  process.exit(1);
});
