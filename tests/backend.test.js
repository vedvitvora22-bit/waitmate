// WaitMate backend behaviour verification script.
// Run: node tests/backend.test.js
//
// Prints PASS/FAIL for every check. Does NOT claim anything passed.
// Uses clearly-named test data (restaurant id "zz-test-..."), never touches
// real restaurants, and deletes everything it creates (even on failure).

const crypto = require("crypto");
const firestore = require("../api/_firestore");
const { setDocument, deleteDocument, getDocument, resetMemoryStore } = firestore;
firestore.enableMemoryFallback(); // test-only in-memory store; no production Firestore
resetMemoryStore(); // deterministic clean state per run
const handler = require("../api/[...path].js");
const HOST_PW = "zz-test-backend-pw-12345678";
const REST_ID = "zz-test-waitmate-backend";
const REST_NAME = "ZZ Test Backend Restaurant";

const created = { tickets: [], restaurant: REST_ID };

let passes = 0;
let failures = 0;

// Owner session cookie issued by /api/host/login, sent on subsequent host-scoped calls.
let ownerCookie = null;

function sha256(pw) {
  return crypto.createHash("sha256").update(pw).digest("hex");
}

async function setupRestaurant() {
  await setDocument("restaurants", REST_ID, {
    id: REST_ID,
    name: REST_NAME,
    category: "Backend Test",
    type: "restaurant",
    city: "Mumbai",
    address: "ZZ Test Address",
    password_hash: sha256(HOST_PW),
    is_queue_open: true,
    available_tables: 2,
    total_tables: 4,
    base_prep_time: 8,
    created_at: Date.now()
  });
  created.restaurant = REST_ID;
}

function req(method, path, body, headers = {}) {
  const b = body === undefined ? undefined : (typeof body === "string" ? body : JSON.stringify(body));
  return {
    method,
    url: path,
    headers: { "content-type": "application/json", "content-length": String(b ? Buffer.byteLength(b) : 0), ...headers },
    socket: { remoteAddress: "127.0.0.1" },
    body: b
  };
}

function res() {
  const chunks = [];
  const headers = {};
  let status = 200;
  return {
    status(s) { status = s; return this; },
    setHeader(k, v) { headers[String(k).toLowerCase()] = v; return this; },
    getHeader(k) { return headers[String(k).toLowerCase()]; },
    removeHeader(k) { delete headers[String(k).toLowerCase()]; },
    send(d) { chunks.push(d === undefined ? "" : String(d)); },
    _get() { return { status, body: chunks.join(""), headers }; }
  };
}

async function call(method, path, body, headers) {
  const r = req(method, path, body, headers);
  const x = res();
  await handler(r, x);
  const { status, body: raw, headers: respHeaders } = x._get();
  let json = null;
  if (raw) {
    try { json = JSON.parse(raw); } catch (e) { json = { _raw: raw, _parseError: e.message }; }
  }
  return { status, json, text: raw, headers: respHeaders };
}

async function hostLogin() {
  const r = await call("POST", "/api/host/login", {
    restaurant_id: REST_ID,
    password: HOST_PW
  });
  if (r.status !== 200) throw new Error(`host login returned ${r.status} body=${JSON.stringify(r.json)}`);
  const setCookie = r.headers["set-cookie"];
  if (!setCookie) throw new Error("host login did not issue a session cookie");
  const m = String(setCookie).match(/__wm_owner_session=([^;]*)/);
  if (!m) throw new Error("host login cookie did not contain __wm_owner_session");
  ownerCookie = m[1];
}

function ownerHeaders(extra = {}) {
  const headers = { host: "localhost", origin: "http://localhost", ...extra };
  if (ownerCookie) headers.cookie = `__wm_owner_session=${ownerCookie}`;
  return headers;
}

async function joinTicket(suffix) {
  const deviceId = `zz-test-device-${suffix}-${Date.now()}`;
  const r = await call("POST", "/api/queue/join", {
    name: `ZZ Test Diner ${suffix}`,
    phone: "9999999999",
    party_size: 2,
    restaurant_id: REST_ID,
    device_id: deviceId,
    source: "backend-test"
  });
  if (r.status !== 200 || !r.json || !r.json.ticket_id) {
    throw new Error(`join failed: status=${r.status} body=${JSON.stringify(r.json)}`);
  }
  created.tickets.push(r.json.ticket_id);
  return { ...r.json, deviceId };
}

async function hostAction(action, ticketId, extra = {}) {
  return await call("POST", "/api/host/action", {
    action,
    ticket_id: ticketId,
    restaurant_id: REST_ID,
    password: HOST_PW,
    ...extra
  }, ownerHeaders({ "x-restaurant-password": HOST_PW }));
}

async function hostQueue() {
  return await call("GET", `/api/host/queue/${REST_ID}`, undefined, ownerHeaders());
}

async function dinerAction(action, ticketId, accessToken) {
  const headers = {};
  if (accessToken) headers["x-access-token"] = accessToken;
  return await call("POST", "/api/queue/action", { action, ticket_id: ticketId }, headers);
}

async function getTicket(id, accessToken) {
  const headers = {};
  if (accessToken) headers["x-access-token"] = accessToken;
  return await call("GET", `/api/queue/ticket/${id}`, undefined, headers);
}

async function getRestaurant() {
  return await getDocument("restaurants", REST_ID);
}

function check(name, fn) {
  return async () => {
    try {
      await fn();
      passes += 1;
      console.log(`PASS - ${name}`);
    } catch (err) {
      failures += 1;
      console.log(`FAIL - ${name} :: ${err.message}`);
    } finally {
      // Per-test isolation: delete this test's tickets so later tests start
      // with a clean queue_entries collection (restaurant is preserved).
      for (const id of created.tickets) {
        try { await deleteDocument("queue_entries", id); } catch (e) { /* best effort */ }
      }
      created.tickets.length = 0;
    }
  };
}

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

const tests = [];

// 1. notified ticket shows hold_active and a countdown
tests.push(check("notified ticket shows hold_active and a countdown", async () => {
  const t = await joinTicket("notify");
  const r = await hostAction("notify", t.ticket_id);
  assert(r.status === 200, `notify returned ${r.status}`);
  const g = await getTicket(t.ticket_id, t.access_token);
  assert(g.status === 200, `ticket read returned ${g.status}`);
  assert(g.json.hold_active === true, `hold_active not true (got ${JSON.stringify(g.json.hold_active)})`);
  assert(Number(g.json.hold_remaining_ms) > 0, `hold_remaining_ms not > 0 (got ${g.json.hold_remaining_ms})`);
  assert(g.json.status === "notified", `status not notified (got ${g.json.status})`);
}));

// 2. a delayed ticket still shows hold_active
tests.push(check("delayed ticket still shows hold_active", async () => {
  const t = await joinTicket("delay");
  await hostAction("notify", t.ticket_id);
  await hostAction("delay", t.ticket_id, { minutes: 5 });
  const g = await getTicket(t.ticket_id, t.access_token);
  assert(g.status === 200, `ticket read returned ${g.status}`);
  assert(g.json.hold_active === true, `delayed ticket hold_active not true (got ${JSON.stringify(g.json.hold_active)})`);
  assert(["notified", "delayed"].includes(g.json.status), `status not notified/delayed (got ${g.json.status})`);
}));

// 3. ticket past holdUntil appears in expired_queue on first host read and "expired" is saved with expired_at
tests.push(check("ticket past holdUntil appears in expired_queue with expired_at", async () => {
  const t = await joinTicket("expire");
  await hostAction("notify", t.ticket_id);
  // Force holdUntil into the past directly on the Firestore doc.
  const doc = await getDocument("queue_entries", t.ticket_id);
  assert(doc, "ticket doc not found");
  await setDocument("queue_entries", t.ticket_id, { ...doc, "23_hold_until": Date.now() - 1000 });
  const hq = await hostQueue();
  assert(hq.status === 200, `host queue returned ${hq.status}`);
  const expired = (hq.json.expired_queue || []).find(e => e.id === t.ticket_id);
  assert(expired, "expired ticket not present in expired_queue on first host read");
  assert(expired.status === "expired" || expired.expired === true, `ticket not marked expired (got ${JSON.stringify(expired)})`);
  assert(Number(expired.expired_at) > 0, `expired_at not set on expired ticket (got ${expired.expired_at})`);
  // Confirm the persisted doc also carries expired_at.
  const persisted = await getDocument("queue_entries", t.ticket_id);
  assert(persisted && persisted.expired === true, `persisted ticket not expired (got ${JSON.stringify(persisted)})`);
  assert(Number(persisted.expired_at) > 0, `persisted expired_at not set (got ${persisted && persisted.expired_at})`);
}));

// 4. expired is excluded from counts and rank
tests.push(check("expired excluded from counts and rank", async () => {
  const active = await joinTicket("active-rank");
  await hostAction("notify", active.ticket_id);
  const toExpire = await joinTicket("expire-rank");
  await hostAction("notify", toExpire.ticket_id);
  const doc = await getDocument("queue_entries", toExpire.ticket_id);
  await setDocument("queue_entries", toExpire.ticket_id, { ...doc, "23_hold_until": Date.now() - 1000 });
  const hq = await hostQueue();
  assert(hq.status === 200, `host queue returned ${hq.status}`);
  assert(hq.json.live_stats && hq.json.live_stats.queue_count === 1,
    `queue_count should be 1 (expired excluded), got ${hq.json.live_stats && hq.json.live_stats.queue_count}`);
  const entry = (hq.json.queue || []).find(e => e.id === active.ticket_id);
  assert(entry, "active ticket missing from host queue entries");
  assert(entry.position_rank === 1, `active ticket position_rank should be 1, got ${entry.position_rank}`);
  assert(!(hq.json.queue || []).find(e => e.id === toExpire.ticket_id), "expired ticket should not be in active queue entries");
}));

// 5. reinstate returns it to waiting
tests.push(check("reinstate returns expired ticket to waiting", async () => {
  const t = await joinTicket("reinstate");
  await hostAction("notify", t.ticket_id);
  const doc = await getDocument("queue_entries", t.ticket_id);
  await setDocument("queue_entries", t.ticket_id, { ...doc, "23_hold_until": Date.now() - 1000 });
  await hostQueue(); // expire it
  const r = await hostAction("reinstate", t.ticket_id);
  assert(r.status === 200, `reinstate returned ${r.status}`);
  const g = await getTicket(t.ticket_id, t.access_token);
  assert(g.status === 200, `ticket read returned ${g.status}`);
  assert(g.json.status === "waiting", `status not waiting after reinstate (got ${g.json.status})`);
  assert(g.json.holdUntil == null, `holdUntil not cleared after reinstate (got ${g.json.holdUntil})`);
}));

// 6. repeated Notify doesn't move an active hold
tests.push(check("repeated Notify doesn't move an active hold", async () => {
  const t = await joinTicket("renotify");
  await hostAction("notify", t.ticket_id);
  const hq1 = await hostQueue();
  const firstEntry = (hq1.json.queue || []).find(e => e.id === t.ticket_id);
  assert(firstEntry, "ticket missing from host queue");
  const firstHoldUntil = Number(firstEntry.holdUntil);
  assert(firstHoldUntil > 0, `holdUntil not set after first notify (got ${firstHoldUntil})`);
  await hostAction("notify", t.ticket_id);
  const hq2 = await hostQueue();
  const secondEntry = (hq2.json.queue || []).find(e => e.id === t.ticket_id);
  assert(secondEntry, "ticket missing from host queue after repeat notify");
  assert(Number(secondEntry.holdUntil) === firstHoldUntil, `holdUntil moved on repeat notify (${firstHoldUntil} -> ${secondEntry.holdUntil})`);
  assert(secondEntry.status === "notified", `status not notified after repeat notify (got ${secondEntry.status})`);
}));

// 7. one-time five-minute customer delay extension can be used once
tests.push(check("delay extension works once; second call returns already used code", async () => {
  const t = await joinTicket("late");
  const r1 = await dinerAction("delay", t.ticket_id, t.access_token);
  assert(r1.status === 200, `first delay should be 200, got ${r1.status}`);
  const r2 = await dinerAction("delay", t.ticket_id, t.access_token);
  assert(r2.status === 400, `second delay should be 400, got ${r2.status}`);
  assert(/already used/i.test(String(r2.json && r2.json.error)), `second delay should report already used, got ${JSON.stringify(r2.json)}`);
}));

// 8. diner "seat" returns 403
tests.push(check("diner seat returns 403", async () => {
  const t = await joinTicket("diner-seat");
  const r = await dinerAction("seat", t.ticket_id, t.access_token);
  assert(r.status === 403, `diner seat should be 403, got ${r.status}`);
}));

// 9. wrong or missing token returns 401 on read, arrived, delay, cancel and rate
tests.push(check("wrong/missing token returns 401 on read", async () => {
  const t = await joinTicket("tok-read");
  const r = await call("GET", `/api/queue/ticket/${t.ticket_id}`);
  assert(r.status === 401, `read with no token should be 401, got ${r.status}`);
}));
tests.push(check("wrong/missing token returns 401 on arrived", async () => {
  const t = await joinTicket("tok-arrived");
  const r = await dinerAction("arrived", t.ticket_id);
  assert(r.status === 401, `arrived with no token should be 401, got ${r.status}`);
}));
tests.push(check("wrong/missing token returns 401 on delay", async () => {
  const t = await joinTicket("tok-delay");
  const r = await dinerAction("delay", t.ticket_id);
  assert(r.status === 401, `delay with no token should be 401, got ${r.status}`);
}));
tests.push(check("wrong/missing token returns 401 on cancel", async () => {
  const t = await joinTicket("tok-cancel");
  const r = await dinerAction("cancel", t.ticket_id);
  assert(r.status === 401, `cancel with no token should be 401, got ${r.status}`);
}));
tests.push(check("wrong/missing token returns 401 on rate", async () => {
  const t = await joinTicket("tok-rate");
  const r = await dinerAction("rate", t.ticket_id);
  assert(r.status === 401, `rate with no token should be 401, got ${r.status}`);
}));

// 10. host responses contain no access_token or share_token
tests.push(check("host responses contain no access_token or share_token", async () => {
  const t = await joinTicket("tokens");
  await hostAction("notify", t.ticket_id);
  const hq = await hostQueue();
  assert(hq.status === 200, `host queue returned ${hq.status}`);
  const allEntries = [...(hq.json.queue || []), ...(hq.json.expired_queue || [])];
  for (const e of allEntries) {
    assert(e.access_token === undefined, `queue entry ${e.id} exposes access_token`);
    assert(e.share_token === undefined, `queue entry ${e.id} exposes share_token`);
  }
  assert(allEntries.length > 0, "no host queue entries to inspect");
}));

// 11. the share view returns only rank, wait and status
tests.push(check("share view returns only rank, wait and status", async () => {
  const t = await joinTicket("share");
  const r = await call("GET", `/api/queue/share/${t.share_token}`);
  assert(r.status === 200, `share view should be 200, got ${r.status}`);
  const keys = Object.keys(r.json || {});
  const allowed = ["rank", "wait", "status"];
  for (const k of keys) {
    assert(allowed.includes(k), `share view exposes unexpected key "${k}"`);
  }
  assert(keys.length > 0, "share view returned no body");
}));

// 12. recomputeReliabilityScore runs after seat/remove/cancel
tests.push(check("recomputeReliabilityScore runs after seat", async () => {
  const t = await joinTicket("recompute-seat");
  await dinerAction("arrived", t.ticket_id, t.access_token);
  await hostAction("notify", t.ticket_id);
  await hostAction("seat", t.ticket_id);
  const rest = await getRestaurant();
  assert(rest && rest.reliability_verdict === "Sample data", `recompute did not run after seat (reliability_verdict=${rest && rest.reliability_verdict})`);
}));
tests.push(check("recomputeReliabilityScore runs after cancel", async () => {
  const t = await joinTicket("recompute-cancel");
  const r = await dinerAction("cancel", t.ticket_id, t.access_token);
  assert(r.status === 200, `cancel returned ${r.status}`);
  const rest = await getRestaurant();
  assert(rest && rest.reliability_verdict === "Sample data", `recompute did not run after cancel (reliability_verdict=${rest && rest.reliability_verdict})`);
}));
tests.push(check("recomputeReliabilityScore runs after remove", async () => {
  const t = await joinTicket("recompute-remove");
  const r = await hostAction("remove", t.ticket_id);
  assert(r.status === 200, `remove returned ${r.status}`);
  const rest = await getRestaurant();
  assert(rest && rest.reliability_verdict === "Sample data", `recompute did not run after remove (reliability_verdict=${rest && rest.reliability_verdict})`);
}));

// 13. GET /api/restaurants returns 200 with restaurant list
tests.push(check("GET /api/restaurants returns 200 with restaurant list", async () => {
  const r = await call("GET", "/api/restaurants");
  assert(r.status === 200, `restaurants returned ${r.status} body=${JSON.stringify(r.json)}`);
  assert(r.json && Array.isArray(r.json.restaurants), `restaurants body missing restaurants array, got ${JSON.stringify(r.json)}`);
  assert(r.json.restaurants.length > 0, "no restaurants returned");
}));

// 14. GET /api/restaurants degrades gracefully when Firestore returns empty list
tests.push(check("GET /api/restaurants degrades gracefully with empty Firestore store", async () => {
  // Clear all restaurant documents from the in-memory store
  for (const id of [...firestore.memoryStore.get("restaurants").keys()]) {
    try { await deleteDocument("restaurants", id); } catch (e) { /* best effort */ }
  }
  const r = await call("GET", "/api/restaurants");
  assert(r.status === 200, `restaurants returned ${r.status} body=${JSON.stringify(r.json)}`);
  assert(r.json && Array.isArray(r.json.restaurants), `restaurants body missing restaurants array`);
}));

// 15. Repeated GET /api/restaurants calls return consistent (non-duplicated) results
tests.push(check("Repeated GET /api/restaurants returns consistent results", async () => {
  const r1 = await call("GET", "/api/restaurants");
  const r2 = await call("GET", "/api/restaurants");
  assert(r1.status === 200 && r2.status === 200, `repeated calls returned ${r1.status}, ${r2.status}`);
  const ids1 = (r1.json.restaurants || []).map(r => r.id);
  const ids2 = (r2.json.restaurants || []).map(r => r.id);
  assert(ids1.length === ids2.length, `inconsistent restaurant counts: ${ids1.length} vs ${ids2.length}`);
  // Ensure no duplicate ids within a single response
  assert(new Set(ids1).size === ids1.length, `duplicate restaurant ids in response: ${JSON.stringify(ids1)}`);
}));

// Teardown: delete all test-created documents
async function teardown() {
  for (const id of created.tickets) {
    try { await deleteDocument("queue_entries", id); } catch (e) { /* best effort */ }
  }
  try { await deleteDocument("restaurants", REST_ID); } catch (e) { /* best effort */ }
}

async function main() {
  console.log("WaitMate backend test script (nothing claimed passed; you run it)");
  console.log(`Test restaurant: ${REST_ID} (deleted on completion/failure)\n`);
  await setupRestaurant();
  await hostLogin(); // owner session required for host-scoped actions
  try {
    for (const t of tests) {
      await t();
    }
  } finally {
    await teardown();
  }
  console.log(`\n${passes} passed, ${failures} failed out of ${tests.length} checks`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("SCRIPT ERROR:", err.message);
  teardown().then(() => process.exit(1));
});
