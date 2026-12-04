// WaitMate Phase 6B.4 — Customer Ticket Access Authorization tests.
// Mocked Firestore (in-memory). Never touches production Firestore.
// Run: node tests/token_auth.test.js

// ---------------------------------------------------------------------------
// 1. Mock Firestore module (in-memory) — injected before the handler loads.
// ---------------------------------------------------------------------------

const crypto = require("crypto");
const Module = require("module");
const path = require("path");

// In-memory store: collection -> docId -> { fields, updateTime }
const store = new Map();
let conflictOnNextWrite = false;

function col(coll) {
  if (!store.has(coll)) store.set(coll, new Map());
  return store.get(coll);
}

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
  fromFirestoreFields,
  toFirestoreFields,
  async getAccessToken() { throw new Error("getAccessToken not mocked"); },
  async getDocument(collection, id) {
    const doc = col(collection).get(String(id));
    if (!doc) return null;
    return { id: String(id), ...fromFirestoreFields(doc.fields) };
  },
  async listCollection(collection) {
    const out = [];
    for (const [id, doc] of col(collection)) {
      out.push({ id, ...fromFirestoreFields(doc.fields) });
    }
    return out;
  },
  setDocument(collection, id, fields) {
    return {
      update: {
        name: `projects/waitmate-test/databases/(default)/documents/${collection}/${id}`,
        fields: toFirestoreFields(fields).fields
      }
    };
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
      } else if (w.delete) {
        // individual delete
      }
    }
    return {};
  },
  async safeUpdate(collection, id, updates) {
    if (conflictOnNextWrite) {
      conflictOnNextWrite = false;
      const err = new Error("Optimistic concurrency conflict");
      err.status = 409;
      throw err;
    }
    const doc = col(collection).get(String(id));
    if (!doc) {
      const err = new Error("Document not found");
      err.status = 404;
      throw err;
    }
    const current = fromFirestoreFields(doc.fields || {});
    const merged = { ...current, ...updates };
    col(collection).set(String(id), { fields: toFirestoreFields(merged).fields, updateTime: String(Date.now()) });
    return merged;
  },
  async deleteDocument(collection, id) {
    col(collection).delete(String(id));
    return null;
  },
  async firestoreRequest() { throw new Error("not mocked"); },
  encodeSegment(v) { return encodeURIComponent(String(v)); },
  enableMemoryFallback() {},
  isMemoryFallbackActive() { return false; },
  conflict() { conflictOnNextWrite = true; },
  toFirestoreFields,
  fromFirestoreFields
};

// Patch require.cache so require("./api/_firestore") returns our mock.
const fsPath = path.resolve(__dirname, "..", "api/_firestore.js");
const handlerPath = path.resolve(__dirname, "..", "api/[...path].js");
// Remove cached copies so we get a fresh load with the mock.
delete require.cache[fsPath];
delete require.cache[handlerPath];
// Also clear auth/history caches to avoid side effects.
try { delete require.cache[path.resolve(__dirname, "..", "api/_auth.js")]; } catch {}
try { delete require.cache[path.resolve(__dirname, "..", "api/_history.js")]; } catch {}

// Override the module loader for _firestore only.
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "./_firestore" || request === path.resolve(__dirname, "..", "api/_firestore.js") || request === fsPath) {
    return mockFirestore;
  }
  return origLoad.call(this, request, parent, isMain);
};

// Also patch the already-resolved cache entry if _firestore was loaded.
for (const key of Object.keys(require.cache)) {
  if (key.includes("api/_firestore.js")) {
    require.cache[key].exports = mockFirestore;
  }
}

// ---------------------------------------------------------------------------
// 2. Load the handler (now bound to the mocked Firestore).
// ---------------------------------------------------------------------------

const handler = require(handlerPath);

// Restore original loader.
Module._load = origLoad;

// ---------------------------------------------------------------------------
// 3. Test harness.
// ---------------------------------------------------------------------------

let ipCounter = 0;
function req(method, pathStr, body, headers = {}) {
  const b = body === undefined ? undefined : (typeof body === "string" ? body : JSON.stringify(body));
  ipCounter += 1;
  return {
    method,
    url: pathStr,
    headers: { "content-type": "application/json", "content-length": String(b ? Buffer.byteLength(b) : 0), "x-forwarded-for": `127.0.0.${ipCounter % 254}`, ...headers },
    socket: { remoteAddress: `127.0.0.${ipCounter % 254}` },
    body: b
  };
}

function res() {
  const chunks = [];
  let status = 200;
  return {
    status(s) { status = s; return this; },
    setHeader() {},
    getHeader() {},
    removeHeader() {},
    send(d) { chunks.push(d === undefined ? "" : String(d)); },
    _get() { return { status, body: chunks.join("") }; }
  };
}

async function call(method, pathStr, body, headers) {
  const r = req(method, pathStr, body, headers);
  const x = res();
  await handler(r, x);
  const { status, body: raw } = x._get();
  let json = null;
  if (raw) {
    try { json = JSON.parse(raw); } catch (e) { json = { _raw: raw, _parseError: e.message }; }
  }
  return { status, json, text: raw };
}

const REST_ID = "zz-test-rest-token";
const TOKEN_TTL_SECONDS = 24 * 60 * 60;

let passes = 0;
let failures = 0;

function check(name, fn) {
  return async () => {
    try {
      await fn();
      passes += 1;
      console.log(`PASS - ${name}`);
    } catch (err) {
      failures += 1;
      console.log(`FAIL - ${name} :: ${err.message}`);
    }
  };
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

function assertEq(actual, expected, msg) {
  if (actual !== expected) throw new Error(`${msg} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`);
}

const tests = [];

async function setupRestaurant() {
  // Insert a restaurant into the mock store via commitWrites (same as the handler)
  await mockFirestore.commitWrites([mockFirestore.setDocument("restaurants", REST_ID, {
    id: REST_ID,
    name: "ZZ Test Token Restaurant",
    category: "Test",
    type: "restaurant",
    city: "Mumbai",
    address: "ZZ Test Address",
    is_queue_open: true,
    available_tables: 2,
    total_tables: 4,
    base_prep_time: 8,
    created_at: Date.now()
  })]);
}

async function createTicketInStore(ticketId, ticketNumber, overrides = {}) {
  const now = Date.now();
  const expiresAt = now + TOKEN_TTL_SECONDS;
  const accessRaw = crypto.randomBytes(32).toString("hex");
  const shareRaw = crypto.randomBytes(32).toString("hex");
  const entry = {
    id: ticketId,
    "01_ticket_number": ticketNumber,
    "02_restaurant_id": REST_ID,
    "03_restaurant_name": "ZZ Test Token Restaurant",
    "04_guest_name": "ZZ Test Diner",
    "05_phone": "+91 99999 99999",
    "06_party_size": 2,
    "07_seating_pref": "First Available",
    "08_special_requests": "",
    "09_channel": "remote",
    "10_status": overrides.status || "waiting",
    "11_has_arrived": overrides.has_arrived || false,
    "12_promised_wait_mins": overrides.estimated_wait_mins ?? 10,
    "13_joined_time_ist": new Date(now).toLocaleString("en-IN", { timeZone: "Asia/Kolkata" }) + " IST",
    "22_joined_at_ms": now,
    "26_access_token_hash": crypto.createHash("sha256").update(accessRaw).digest("hex"),
    "27_share_token_hash": crypto.createHash("sha256").update(shareRaw).digest("hex"),
    "31_access_token_expires_at": expiresAt,
    "32_share_token_expires_at": expiresAt,
    ...overrides.fields
  };
  await mockFirestore.setDocument("queue_entries", ticketId, entry);
  return { ticket_id: ticketId, ticket_number: ticketNumber, access_token: accessRaw, share_token: shareRaw, ...overrides };
}

async function joinTicketViaAPI(suffix) {
  const r = await call("POST", "/api/queue/join", {
    name: `ZZ Test Diner ${suffix}`,
    phone: "9999999999",
    party_size: 2,
    restaurant_id: REST_ID,
    device_id: `zz-test-device-${suffix}-${Date.now()}`,
    source: "token-test"
  });
  if (r.status !== 200 || !r.json || !r.json.ticket_id) {
    throw new Error(`join failed: status=${r.status} body=${JSON.stringify(r.json)}`);
  }
  return r.json;
}

// ===========================================================================
// TESTS
// ===========================================================================

// 1. Join generates a random access token and share token
tests.push(check("join generates random access and share tokens", async () => {
  const t = await joinTicketViaAPI("gen");
  assert(t.access_token && t.access_token.length === 64, `access_token not 64 hex chars: ${t.access_token}`);
  assert(t.share_token && t.share_token.length === 64, `share_token not 64 hex chars: ${t.share_token}`);
  assert(t.access_token !== t.share_token, "access and share tokens must differ");
  // Tokens should be random (not predictable from ticket_id)
  assert(!/^[0-9a-f]{64}$/.test(t.ticket_id) || t.access_token !== t.ticket_id, "access token must not equal ticket id");
}));

// 2. Only token hash is stored (raw token not in stored doc)
tests.push(check("only token hash is stored, not raw token", async () => {
  const t = await joinTicketViaAPI("hash");
  const stored = await mockFirestore.getDocument("queue_entries", t.ticket_id);
  assert(stored, "ticket not stored");
  // Stored in Firestore numbered format: 26_access_token_hash
  assert(stored["26_access_token_hash"], "access_token_hash missing");
  assert(stored["26_access_token_hash"].length === 64, "access_token_hash not 64 chars");
  assert(stored["26_access_token_hash"] !== t.access_token, "stored hash must not equal raw token");
  assert(!stored.access_token, "raw access_token must not be stored");
  assert(!stored.share_token, "raw share_token must not be stored");
  assert(stored["27_share_token_hash"], "share_token_hash missing");
  assert(stored["31_access_token_expires_at"], "access_token_expires_at missing");
  assert(stored["32_share_token_expires_at"], "share_token_expires_at missing");
}));

// 3. Raw token returned only in join response (not elsewhere)
tests.push(check("raw token not exposed in ticket GET response", async () => {
  const t = await joinTicketViaAPI("raw");
  const g = await call("GET", `/api/queue/ticket/${t.ticket_id}`, undefined, { "x-access-token": t.access_token });
  assert(g.status === 200, `ticket GET returned ${g.status}`);
  assert(!g.json.access_token, "ticket GET exposes access_token");
  assert(!g.json.access_token_hash, "ticket GET exposes access_token_hash");
  assert(!g.json.share_token, "ticket GET exposes share_token");
  assert(!g.json.share_token_hash, "ticket GET exposes share_token_hash");
}));

// 4. Valid token accesses its own ticket
tests.push(check("valid token accesses its own ticket", async () => {
  const t = await joinTicketViaAPI("own");
  const g = await call("GET", `/api/queue/ticket/${t.ticket_id}`, undefined, { "x-access-token": t.access_token });
  assert(g.status === 200, `ticket GET returned ${g.status}`);
  assert(g.json.id === t.ticket_id, `wrong ticket returned: ${g.json.id} !== ${t.ticket_id}`);
  assert(g.json.ticket_number === t.ticket_number, "ticket number mismatch");
}));

// 5. Token cannot access another ticket
tests.push(check("token cannot access another customer's ticket", async () => {
  const t1 = await joinTicketViaAPI("a");
  const t2 = await joinTicketViaAPI("b");
  const g = await call("GET", `/api/queue/ticket/${t2.ticket_id}`, undefined, { "x-access-token": t1.access_token });
  assert(g.status === 401, `cross-ticket read should be 401, got ${g.status}`);
})) ;

// 6. Ticket ID alone is insufficient (no token)
tests.push(check("ticket ID alone is insufficient (no token)", async () => {
  const t = await joinTicketViaAPI("none");
  const g = await call("GET", `/api/queue/ticket/${t.ticket_id}`);
  assert(g.status === 401, `read with no token should be 401, got ${g.status}`);
}));

// 7. Invalid token rejected
tests.push(check("invalid token rejected", async () => {
  const t = await joinTicketViaAPI("bad");
  const g = await call("GET", `/api/queue/ticket/${t.ticket_id}`, undefined, { "x-access-token": "deadbeef" });
  assert(g.status === 401, `invalid token should be 401, got ${g.status}`);
}));

// 8. Expired token rejected
tests.push(check("expired token rejected", async () => {
  const t = await joinTicketViaAPI("expire");
  // Force expiry to the past on the stored doc
  const stored = await mockFirestore.getDocument("queue_entries", t.ticket_id);
  assert(stored, "stored doc missing");
  await mockFirestore.safeUpdate("queue_entries", t.ticket_id, {
    "31_access_token_expires_at": Date.now() - 1000,
    "32_share_token_expires_at": Date.now() - 1000
  });
  const g = await call("GET", `/api/queue/ticket/${t.ticket_id}`, undefined, { "x-access-token": t.access_token });
  assert(g.status === 401, `expired token should be 401, got ${g.status}`);
}));

// 9. Cancel requires authorization
tests.push(check("cancel requires authorization", async () => {
  const t = await joinTicketViaAPI("cancel");
  const r = await call("POST", "/api/queue/action", { ticket_id: t.ticket_id, action: "cancel" });
  assert(r.status === 401, `cancel with no token should be 401, got ${r.status}`);
}));
// Cancel with valid token succeeds
tests.push(check("cancel succeeds with valid token", async () => {
  const t = await joinTicketViaAPI("cancel-ok");
  const r = await call("POST", "/api/queue/action", { ticket_id: t.ticket_id, action: "cancel" }, { "x-access-token": t.access_token });
  assert(r.status === 200, `cancel with token should be 200, got ${r.status}`);
  assert(r.json.success === true, `cancel should succeed`);
}));

// 10. Cancel cannot cancel another's ticket
tests.push(check("cancel cannot modify another customer's ticket", async () => {
  const t1 = await joinTicketViaAPI("cancel-victim");
  const t2 = await joinTicketViaAPI("cancel-attacker");
  const r = await call("POST", "/api/queue/action", { ticket_id: t1.ticket_id, action: "cancel" }, { "x-access-token": t2.access_token });
  assert(r.status === 401, `cross-ticket cancel should be 401, got ${r.status}`);
}));

// 11. Arrive requires authorization
tests.push(check("arrive requires authorization", async () => {
  const t = await joinTicketViaAPI("arrive");
  const r = await call("POST", "/api/queue/action", { ticket_id: t.ticket_id, action: "arrived" });
  assert(r.status === 401, `arrive with no token should be 401, got ${r.status}`);
}));
// Arrive with valid token succeeds
tests.push(check("arrive succeeds with valid token", async () => {
  const t = await joinTicketViaAPI("arrive-ok");
  const r = await call("POST", "/api/queue/action", { ticket_id: t.ticket_id, action: "arrived" }, { "x-access-token": t.access_token });
  assert(r.status === 200, `arrive with token should be 200, got ${r.status}`);
}));

// 12. Delay requires authorization
tests.push(check("delay requires authorization", async () => {
  const t = await joinTicketViaAPI("delay");
  const r = await call("POST", "/api/queue/action", { ticket_id: t.ticket_id, action: "delay", minutes: 5 });
  assert(r.status === 401, `delay with no token should be 401, got ${r.status}`);
}));
// Delay with valid token succeeds
tests.push(check("delay succeeds with valid token", async () => {
  const t = await joinTicketViaAPI("delay-ok");
  const r = await call("POST", "/api/queue/action", { ticket_id: t.ticket_id, action: "delay", minutes: 5 }, { "x-access-token": t.access_token });
  assert(r.status === 200, `delay with token should be 200, got ${r.status}`);
}));

// 13. Seat is rejected (host-only)
tests.push(check("seat action rejected for customer", async () => {
  const t = await joinTicketViaAPI("seat");
  const r = await call("POST", "/api/queue/action", { ticket_id: t.ticket_id, action: "seat" }, { "x-access-token": t.access_token });
  assert(r.status === 403, `seat should be 403, got ${r.status}`);
}));

// 14. Share token provides read-only access
tests.push(check("share token provides read-only access", async () => {
  const t = await joinTicketViaAPI("share");
  const r = await call("GET", `/api/queue/share/${t.share_token}`);
  assert(r.status === 200, `share GET should be 200, got ${r.status}`);
  assert(r.json.rank !== undefined, "share view missing rank");
  assert(r.json.wait !== undefined, "share view missing wait");
  assert(r.json.status !== undefined, "share view missing status");
})) ;

// 15. Share view exposes no customer PII
tests.push(check("shared view exposes no customer PII", async () => {
  const t = await joinTicketViaAPI("pii");
  const r = await call("GET", `/api/queue/share/${t.share_token}`);
  assert(r.status === 200, `share GET should be 200, got ${r.status}`);
  const keys = Object.keys(r.json || {});
  const forbidden = ["customer_name", "phone", "guest_name", "access_token", "share_token"];
  for (const f of forbidden) {
    assert(!keys.includes(f), `share view exposes forbidden field "${f}"`);
  }
}));

// 16. Share token cannot perform ticket actions
tests.push(check("share token cannot perform ticket actions", async () => {
  const t = await joinTicketViaAPI("share-act");
  // Share token used as access token on action endpoint
  const r = await call("POST", "/api/queue/action", { ticket_id: t.ticket_id, action: "cancel" }, { "x-access-token": t.share_token });
  assert(r.status === 401, `share token on action should be 401, got ${r.status}`);
}));
// Share token cannot read ticket via ticket endpoint either
tests.push(check("share token cannot read via ticket endpoint", async () => {
  const t = await joinTicketViaAPI("share-read");
  const r = await call("GET", `/api/queue/ticket/${t.ticket_id}`, undefined, { "x-access-token": t.share_token });
  assert(r.status === 401, `share token on ticket GET should be 401, got ${r.status}`);
}));

// 17. Existing ticket migration behaves safely (no hash -> no access)
tests.push(check("existing ticket without token hash cannot be accessed", async () => {
  // Insert a legacy ticket with no token hash
  const now = Date.now();
  await mockFirestore.commitWrites([mockFirestore.setDocument("queue_entries", "legacy-ticket", {
    id: "legacy-ticket",
    "01_ticket_number": "WM-999",
    "02_restaurant_id": REST_ID,
    "03_restaurant_name": "ZZ Test Token Restaurant",
    "04_guest_name": "Legacy Diner",
    "05_phone": "+91 99999 88888",
    "06_party_size": 2,
    "09_channel": "remote",
    "10_status": "waiting",
    "11_has_arrived": false,
    "12_promised_wait_mins": 10,
    "22_joined_at_ms": now,
    "isRealHuman": true,
    // No access_token_hash, share_token_hash, or expiry fields
  })]);
  // Ticket ID alone must not grant access
  const r = await call("GET", "/api/queue/ticket/legacy-ticket");
  assert(r.status === 401, `legacy ticket read with no token should be 401, got ${r.status}`);
  // Even with the ticket ID as "token", no access
  const r2 = await call("GET", "/api/queue/ticket/legacy-ticket", undefined, { "x-access-token": "legacy-ticket" });
  assert(r2.status === 401, `legacy ticket with ID as token should be 401, got ${r2.status}`);
  // Actions on legacy ticket rejected
  const r3 = await call("POST", "/api/queue/action", { ticket_id: "legacy-ticket", action: "cancel" }, { "x-access-token": "anything" });
  assert(r3.status === 401, `legacy ticket action should be 401, got ${r3.status}`);
}));

// 18. Token invalidated when ticket reaches terminal state (cancelled)
tests.push(check("token invalidated on cancelled ticket", async () => {
  const t = await joinTicketViaAPI("term");
  // Cancel the ticket
  await call("POST", "/api/queue/action", { ticket_id: t.ticket_id, action: "cancel" }, { "x-access-token": t.access_token });
  // Read should now fail
  const g = await call("GET", `/api/queue/ticket/${t.ticket_id}`, undefined, { "x-access-token": t.access_token });
  assert(g.status === 401, `cancelled ticket read should be 401, got ${g.status}`);
  // Action should fail
  const a = await call("POST", "/api/queue/action", { ticket_id: t.ticket_id, action: "delay", minutes: 5 }, { "x-access-token": t.access_token });
  assert(a.status === 401, `cancelled ticket action should be 401, got ${a.status}`);
}));

// 19. Ticket IDs and displayed numbers remain unchanged
tests.push(check("ticket IDs and numbers unchanged by token logic", async () => {
  const t = await joinTicketViaAPI("id");
  const g = await call("GET", `/api/queue/ticket/${t.ticket_id}`, undefined, { "x-access-token": t.access_token });
  assert(g.status === 200, `ticket GET returned ${g.status}`);
  assert(g.json.id === t.ticket_id, `ticket_id changed: ${g.json.id} !== ${t.ticket_id}`);
  assert(g.json.ticket_number === t.ticket_number, "ticket_number changed");
}));

// 20. Notification action works with token authorization (SW flow)
tests.push(check("notification action works with token authorization", async () => {
  const t = await joinTicketViaAPI("notify");
  const r = await call("POST", "/api/queue/action", { ticket_id: t.ticket_id, action: "arrived" }, { "x-access-token": t.access_token });
  assert(r.status === 200, `notification action should be 200, got ${r.status}`);
}));
// Notification action without token rejected
tests.push(check("notification action without token rejected", async () => {
  const t = await joinTicketViaAPI("notify-not");
  const r = await call("POST", "/api/queue/action", { ticket_id: t.ticket_id, action: "arrived" });
  assert(r.status === 401, `notification action no token should be 401, got ${r.status}`);
}));

// ===========================================================================
// RUN
// ===========================================================================

async function main() {
  console.log("WaitMate Phase 6B.4 — Token Access Authorization tests (mocked Firestore)\n");
  await setupRestaurant();
  try {
    for (const t of tests) await t();
  } finally {
    // Clean up all test data
    for (const id of ["legacy-ticket"]) {
      try { await mockFirestore.deleteDocument("queue_entries", id); } catch {}
    }
    // Clear queue_entries collection
    const docs = await mockFirestore.listCollection("queue_entries");
    for (const d of docs) {
      if (String(d.id).startsWith("q-") || d.id === "legacy-ticket") {
        try { await mockFirestore.deleteDocument("queue_entries", d.id); } catch {}
      }
    }
    try { await mockFirestore.deleteDocument("restaurants", REST_ID); } catch {}
  }
  console.log(`\n${passes} passed, ${failures} failed out of ${tests.length} checks`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("SCRIPT ERROR:", err.message);
  process.exit(1);
});
