const crypto = require("crypto");

let PROJECT_ID = process.env.FIREBASE_PROJECT_ID || process.env.GCLOUD_PROJECT || null;
if (!PROJECT_ID) {
  const _saRaw = process.env.FIREBASE_SERVER_ACCOUNT || process.env.FIREBASE_SERVICE_ACCOUNT ||
                 process.env.FIREBASE_SERVICE_ACCOUNT_KEY || process.env.FIREBASE_CREDENTIALS ||
                 process.env.FIREBASE_CONFIG || process.env.GOOGLE_APPLICATION_CREDENTIALS ||
                 process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON;
  if (_saRaw) {
    const _parsed = parseServiceAccount(_saRaw);
    if (_parsed.credentials && _parsed.credentials.project_id) PROJECT_ID = _parsed.credentials.project_id;
  }
}
let BASE = PROJECT_ID ? `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents` : null;
let cachedAccessToken = null;
let cachedAccessTokenExpiry = 0;

const TTL_MS = 15000;
const cache = {
  restaurants: { data: null, expires: 0 },
  queue_entries: { data: null, expires: 0 }
};

let useMemoryFallback = false;
// Why the memory fallback is active: "test" when enableMemoryFallback() was
// called (tests / local dev, rate limiting intentionally skipped), or
// "store-unavailable" when the shared Firestore store returned an error and
// the fallback was engaged automatically (production). Used by the rate
// limiter to decide whether to skip rate limiting (tests) or fail closed
// (production store failure).
let memoryFallbackReason = null;

// ---------------------------------------------------------------------------
// Isolated in-memory Firestore-compatible test store.
//
// Activated by enableMemoryFallback(). Every read/write operates only on this
// in-memory store: no network call, no OAuth2 token, no production project id,
// and no production credentials are ever consulted. This is the store used by
// the backend integration tests so they can never touch production Firestore.
//
// A Firestore emulator (FIRESTORE_EMULATOR_HOST) is an alternative isolated
// target: when that variable is set and memory fallback is off, firestoreRequest
// routes to the local emulator instead of production firestore.googleapis.com.
// ---------------------------------------------------------------------------
const memoryStore = new Map(); // collection name -> Map<docId, { name, fields, createTime, updateTime }>

function memoryCollection(collection) {
  if (!memoryStore.has(collection)) memoryStore.set(collection, new Map());
  return memoryStore.get(collection);
}

function memoryDocName(collection, id) {
  const project = PROJECT_ID || "test-project";
  return `projects/${project}/databases/(default)/documents/${encodeSegment(collection)}/${encodeSegment(id)}`;
}

function memoryNow() {
  return new Date().toISOString();
}

function memoryCloneFields(fields) {
  return JSON.parse(JSON.stringify(fields || {}));
}

function memoryDocumentSnapshot(collection, id) {
  const doc = memoryCollection(collection).get(id);
  if (!doc) return null;
  return { id, name: doc.name, fields: memoryCloneFields(doc.fields), createTime: doc.createTime, updateTime: doc.updateTime };
}

function memorySetDocument(collection, id, fields) {
  const coll = memoryCollection(collection);
  const now = memoryNow();
  const existing = coll.get(id);
  const name = memoryDocName(collection, id);
  const entry = {
    name,
    fields: toFirestoreFields(fields || {}),
    createTime: existing ? existing.createTime : now,
    updateTime: now
  };
  coll.set(id, entry);
  return { name, fields: entry.fields, updateTime: now };
}

function memoryDeleteDocument(collection, id) {
  return memoryCollection(collection).delete(id);
}

function memoryListCollection(collection) {
  const out = [];
  for (const [id, doc] of memoryCollection(collection)) {
    out.push({ id, ...fromFirestoreFields(doc.fields || {}) });
  }
  return out;
}

function memoryCommitWrites(writes) {
  const results = [];
  for (const write of writes || []) {
    if (write.update) {
      const name = write.update.name;
      const match = name && String(name).match(/^projects\/[^/]+\/databases\/\(default\)\/documents\/(.+)$/);
      let collection, id;
      if (match) {
        const parts = String(match[1]).split("/").map(encodeURIComponent).map(decodeURIComponent);
        collection = parts[0];
        id = parts.slice(1).join("/");
      } else {
        collection = null; id = null;
      }
      if (collection && id !== undefined) {
        results.push(memorySetDocument(collection, id, write.update.fields));
      }
    } else if (write.set) {
      const name = write.set.name;
      const match = name && String(name).match(/^projects\/[^/]+\/databases\/\(default\)\/documents\/(.+)$/);
      let collection, id;
      if (match) {
        const parts = String(match[1]).split("/").map(encodeURIComponent).map(decodeURIComponent);
        collection = parts[0];
        id = parts.slice(1).join("/");
      } else {
        collection = null; id = null;
      }
      if (collection && id !== undefined) {
        results.push(memorySetDocument(collection, id, write.set.fields));
      }
    } else if (write.delete) {
      const name = write.delete;
      const match = String(name).match(/^projects\/[^/]+\/databases\/\(default\)\/documents\/(.+)$/);
      let collection, id;
      if (match) {
        const parts = String(match[1]).split("/").map(encodeURIComponent).map(decodeURIComponent);
        collection = parts[0];
        id = parts.slice(1).join("/");
      } else {
        collection = null; id = null;
      }
      if (collection && id !== undefined) {
        memoryDeleteDocument(collection, id);
        results.push({ name });
      }
    } else if (write.transform) {
      const doc = write.transform.document;
      const match = String(doc).match(/^projects\/[^/]+\/databases\/\(default\)\/documents\/(.+)$/);
      let collection, id;
      if (match) {
        const parts = String(match[1]).split("/").map(encodeURIComponent).map(decodeURIComponent);
        collection = parts[0];
        id = parts.slice(1).join("/");
      } else {
        collection = null; id = null;
      }
      if (collection && id) {
        const existing = memoryCollection(collection).get(id) || { fields: {} };
        const cur = {};
        for (const [k, v] of Object.entries(existing.fields || {})) cur[k] = fromFirestoreValue(v);
        const merged = { ...cur };
        for (const tf of write.transform.fieldTransforms || []) {
          if (tf.increment && tf.fieldPath) {
            merged[tf.fieldPath] = Number(cur[tf.fieldPath] || 0) + Number(tf.increment.integerValue || 0);
          }
        }
        results.push(memorySetDocument(collection, id, merged));
      }
    }
  }
  return results;
}

function memorySafeUpdate(collection, id, updates) {
  const coll = memoryCollection(collection);
  const existing = coll.get(id);
  if (!existing) {
    const err = new Error("Document not found");
    err.status = 404;
    throw err;
  }
  const cur = {};
  for (const [k, v] of Object.entries(existing.fields || {})) cur[k] = fromFirestoreValue(v);
  const prefixedUpdates = {};
  for (const [k, v] of Object.entries(updates || {})) {
    prefixedUpdates[NUMBERED_KEY_MAP[k] || k] = v;
  }
  const merged = { ...cur, ...prefixedUpdates };
  memorySetDocument(collection, id, merged);
  return merged;
}

function resetMemoryStore() {
  memoryStore.clear();
}

function memoryStoreSize(collection) {
  return memoryCollection(collection).size;
}

function fetchWithTimeout(url, opts, ms = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  const promise = fetch(url, { ...opts, signal: controller.signal });
  return promise.then(
    (res) => { clearTimeout(timer); return res; },
    (err) => { clearTimeout(timer); if (err.name === "AbortError") { const t = new Error(`Firebase request timed out after ${ms}ms`); t.status = 504; t.code = "ETIMEDOUT"; throw t; } throw err; }
  );
}

function encodeSegment(value) {
  return encodeURIComponent(String(value));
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
  return fields;
}

function fromFirestoreFields(fields) {
  const object = {};
  for (const [key, value] of Object.entries(fields || {})) object[key] = fromFirestoreValue(value);
  return object;
}

function parseServiceAccount(raw) {
  if (!raw || typeof raw !== "string") {
    return { error: "FIREBASE_SERVICE_ACCOUNT is empty or not a string" };
  }

  let str = raw.trim();

  if ((str.startsWith("'") && str.endsWith("'")) || (str.startsWith("`") && str.endsWith("`"))) {
    str = str.slice(1, -1).trim();
  } else if (str.startsWith('"') && str.endsWith('"') && !str.startsWith('{"')) {
    try {
      str = JSON.parse(str);
    } catch (_) {
      str = str.slice(1, -1).trim();
    }
  }

  if (!str.startsWith("{")) {
    try {
      const decoded = Buffer.from(str, "base64").toString("utf8").trim();
      if (decoded.startsWith("{")) str = decoded;
    } catch (_) {}
  }

  let parsed = null;
  let parseError = null;
  try {
    parsed = JSON.parse(str);
  } catch (e1) {
    parseError = e1;
  }

  if (!parsed) {
    try {
      const fixed = str.replace(/\r?\n/g, "\\n");
      parsed = JSON.parse(fixed);
    } catch (e2) {
      try {
        const unescaped = str.replace(/\\\\n/g, "\\n");
        parsed = JSON.parse(unescaped);
      } catch (e3) {
        const emailMatch = str.match(/"client_email"\s*:\s*"([^"]+)"/);
        const keyMatch = str.match(/"private_key"\s*:\s*"([\s\S]*?)(?:"\s*,\s*"|"\s*})/);
        const projectMatch = str.match(/"project_id"\s*:\s*"([^"]+)"/);
        if (emailMatch && keyMatch) {
          parsed = {
            client_email: emailMatch[1],
            private_key: keyMatch[1],
            project_id: projectMatch ? projectMatch[1] : PROJECT_ID
          };
        } else {
          return { error: `Invalid FIREBASE_SERVICE_ACCOUNT JSON: ${parseError?.message || e2?.message || e3?.message || "Invalid JSON"}` };
        }
      }
    }
  }

  if (!parsed || typeof parsed !== "object") {
    return { error: "Service account is not a valid JSON object" };
  }

  if (!parsed.client_email) {
    return { error: "Service account JSON is missing client_email" };
  }

  if (!parsed.private_key) {
    return { error: "Service account JSON is missing private_key" };
  }

  let privateKey = String(parsed.private_key);
  if (privateKey.includes("\\n")) {
    privateKey = privateKey.replace(/\\n/g, "\n");
  }
  privateKey = privateKey.replace(/\r/g, "");

  parsed.private_key = privateKey;
  return { credentials: parsed };
}

async function getAccessToken() {
  if (cachedAccessToken && Date.now() < cachedAccessTokenExpiry) return cachedAccessToken;

  let raw = process.env.FIREBASE_SERVICE_ACCOUNT ||
            process.env.FIREBASE_SERVER_ACCOUNT ||
            process.env.FIREBASE_SERVICE_ACCOUNT_KEY ||
            process.env.FIREBASE_CREDENTIALS ||
            process.env.FIREBASE_CONFIG ||
            process.env.GOOGLE_APPLICATION_CREDENTIALS ||
            process.env.GOOGLE_APPLICATION_CREDENTIALS_JSON;

  if (!raw) {
    const projectId = process.env.FIREBASE_PROJECT_ID || process.env.GCLOUD_PROJECT || PROJECT_ID;
    const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
    const privateKey = process.env.FIREBASE_PRIVATE_KEY;
    if (clientEmail && privateKey) {
      raw = JSON.stringify({
        type: "service_account",
        project_id: projectId,
        private_key: privateKey,
        client_email: clientEmail
      });
    }
  }

  if (!raw) {
    const presentKeys = Object.keys(process.env).filter(k =>
      k.includes("FIREBASE") || k.includes("GOOGLE") || k.includes("SERVICE")
    );
    const err = new Error(
      presentKeys.length
        ? `Missing FIREBASE_SERVICE_ACCOUNT env var (detected env keys: ${presentKeys.join(", ")})`
        : "Missing FIREBASE_SERVICE_ACCOUNT env var"
    );
    err.status = 503;
    throw err;
  }

  const { credentials, error: parseError } = parseServiceAccount(raw);
  if (parseError || !credentials) {
    const err = new Error(`Firebase credentials invalid: ${parseError}`);
    err.status = 503;
    throw err;
  }

  PROJECT_ID = credentials.project_id || process.env.FIREBASE_PROJECT_ID || process.env.GCLOUD_PROJECT || PROJECT_ID;
  BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents`;

  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    iss: credentials.client_email,
    scope: "https://www.googleapis.com/auth/datastore",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600
  })).toString("base64url");
  const unsignedToken = `${header}.${payload}`;

  let signature;
  try {
    signature = crypto.sign("RSA-SHA256", Buffer.from(unsignedToken), credentials.private_key).toString("base64url");
  } catch (signErr) {
    const err = new Error(`Invalid PEM private_key format: ${signErr.message}`);
    err.status = 503;
    throw err;
  }

  const tokenResponse = await fetchWithTimeout("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: `${unsignedToken}.${signature}`
    })
  }, 10000);
  const tokenData = await tokenResponse.json();
  if (!tokenResponse.ok) {
    const msg = tokenData.error_description || tokenData.error || `HTTP ${tokenResponse.status}`;
    const err = new Error(`Google OAuth2 authentication failed: ${msg}`);
    err.status = 503;
    throw err;
  }

  cachedAccessToken = tokenData.access_token;
  cachedAccessTokenExpiry = Date.now() + Math.max(60, Number(tokenData.expires_in || 3600) - 300) * 1000;
  return cachedAccessToken;
}

async function firestoreRequest(path, options = {}) {
  if (useMemoryFallback) {
    const err = new Error("Using memory fallback");
    err.status = 503;
    err.code = "RESOURCE_EXHAUSTED";
    throw err;
  }

  const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST;
  const isEmulator = Boolean(emulatorHost);
  const project = PROJECT_ID || "test-project";
  const baseUrl = isEmulator
    ? `http://${emulatorHost}/v1/projects/${project}/databases/(default)/documents`
    : BASE;
  if (!baseUrl) {
    const err = new Error("Firestore is not configured: no project id and no emulator host.");
    err.status = 503;
    throw err;
  }

  // The Firestore emulator does not require a valid OAuth2 access token; a
  // bearer header is enough. Production requires a real access token.
  let accessToken = null;
  if (!isEmulator) {
    accessToken = await getAccessToken();
  }
  const url = `${baseUrl}${path}`;
  const response = await fetchWithTimeout(url, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(accessToken ? { "Authorization": `Bearer ${accessToken}` } : {}),
      ...(options.headers || {})
    }
  }, 10000);
  const text = await response.text();
  let data = null;
  if (text) {
    try { data = JSON.parse(text); } catch { data = { message: text }; }
  }
  if (!response.ok) {
    const error = new Error(data?.error?.message || data?.message || `Firestore request failed (${response.status})`);
    if (response.status === 429 || data?.error?.status === "RESOURCE_EXHAUSTED") {
      useMemoryFallback = true;
      memoryFallbackReason = "store-unavailable";
      error.status = 503;
      error.code = "RESOURCE_EXHAUSTED";
    } else {
      error.status = response.status;
    }
    error.originalStatus = response.status;
    error.code = data?.error?.status;
    throw error;
  }
  return data;
}

function documentId(document) {
  return String(document.name || "").split("/").pop();
}

function invalidateCache(collection) {
  if (cache[collection]) {
    cache[collection].data = null;
    cache[collection].expires = 0;
  }
}

async function listCollection(collection) {
  if (useMemoryFallback) {
    return memoryListCollection(collection);
  }
  const now = Date.now();
  const entry = cache[collection];
  if (entry && entry.data !== null && now < entry.expires) {
    return entry.data;
  }

  const data = await firestoreRequest(`/${encodeSegment(collection)}?pageSize=100`);
  const docs = (data.documents || []).map(document => ({ id: documentId(document), ...fromFirestoreFields(document.fields) }));
  cache[collection] = { data: docs, expires: now + TTL_MS };
  return docs;
}

async function getDocument(collection, id) {
  if (useMemoryFallback) {
    const snap = memoryDocumentSnapshot(collection, id);
    if (!snap) return null;
    return { id: snap.id, ...fromFirestoreFields(snap.fields) };
  }
  try {
    const document = await firestoreRequest(`/${encodeSegment(collection)}/${encodeSegment(id)}`);
    return { id: documentId(document), ...fromFirestoreFields(document.fields) };
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

async function commitWrites(writes) {
  if (useMemoryFallback) {
    return memoryCommitWrites(writes);
  }
  try {
    return await firestoreRequest(`:commit`, {
      method: "POST",
      body: JSON.stringify({ writes })
    });
  } catch (error) {
    console.warn("Firestore commitWrites error:", error.message || error);
    throw error;
  }
}

// Delete a single document via the native document DELETE endpoint (the
// `:commit` "delete" verb is not accepted by this Firestore instance, so
// all removals go through individual DELETE calls here).
async function deleteDocument(collection, id) {
  if (useMemoryFallback) {
    return memoryDeleteDocument(collection, id);
  }
  try {
    return await firestoreRequest(`/${encodeSegment(collection)}/${encodeSegment(id)}`, {
      method: "DELETE"
    });
  } catch (error) {
    if (error.status === 404) return null; // already gone
    throw error;
  }
}

function setDocument(collection, id, fields) {
  if (useMemoryFallback) {
    return memorySetDocument(collection, id, fields);
  }
  invalidateCache(collection);
  return {
    update: {
      name: `projects/${PROJECT_ID}/databases/(default)/documents/${encodeSegment(collection)}/${encodeSegment(id)}`,
      fields: toFirestoreFields(fields)
    }
  };
}

// Maps unprefixed field names to their Firestore numbered storage keys.
// safeUpdate accepts unprefixed keys (as produced by normalizeQueueEntry)
// and converts them before merging into the numbered document.
const NUMBERED_KEY_MAP = {
  "status": "10_status",
  "has_arrived": "11_has_arrived",
  "hasArrived": "11_has_arrived",
  "promised_wait_mins": "12_promised_wait_mins",
  "promisedWaitMins": "12_promised_wait_mins",
  "estimated_wait_mins": "12_promised_wait_mins",
  "estimatedWaitMins": "12_promised_wait_mins",
  "joined_at_ms": "22_joined_at_ms",
  "joinedAtMs": "22_joined_at_ms",
  "hold_until": "23_hold_until",
  "holdUntil": "23_hold_until",
  "hold_used": "24_hold_used",
  "holdUsed": "24_hold_used",
  "last_seen_at": "25_last_seen_at",
  "lastSeenAt": "25_last_seen_at",
  "access_token": "26_access_token",
  "accessToken": "26_access_token",
  "share_token": "27_share_token",
  "shareToken": "27_share_token",
  "ticket_number": "01_ticket_number",
  "ticketNumber": "01_ticket_number",
  "restaurant_id": "02_restaurant_id",
  "restaurantId": "02_restaurant_id",
  "restaurant_name": "03_restaurant_name",
  "restaurantName": "03_restaurant_name",
  "guest_name": "04_guest_name",
  "guestName": "04_guest_name",
  "customer_name": "04_guest_name",
  "customerName": "04_guest_name",
  "phone": "05_phone",
  "party_size": "06_party_size",
  "partySize": "06_party_size",
  "seating_pref": "07_seating_pref",
  "seatingPref": "07_seating_pref",
  "special_requests": "08_special_requests",
  "specialRequests": "08_special_requests",
  "channel": "09_channel",
  "entry_type": "09_channel",
  "entryType": "09_channel",
  "notified_at": "15_notified_time_ist",
  "notifiedAt": "15_notified_time_ist",
  "notified_time_ist": "15_notified_time_ist",
  "notifiedTimeIst": "15_notified_time_ist",
  "arrived_at": "14_arrived_time_ist",
  "arrivedAt": "14_arrived_time_ist",
  "arrived_time_ist": "14_arrived_time_ist",
  "arrivedTimeIst": "14_arrived_time_ist",
  "seated_at": "16_seated_time_ist",
  "seatedAt": "16_seated_time_ist",
  "seated_time_ist": "16_seated_time_ist",
  "seatedTimeIst": "16_seated_time_ist",
  "actual_wait_mins": "17_actual_wait_mins",
  "actualWaitMins": "17_actual_wait_mins",
  "rated": "18_rated",
  "rating": "19_rating",
  "review_comment": "20_review_comment",
  "reviewComment": "20_review_comment",
  "comment": "20_review_comment",
  "rated_at": "21_rated_time_ist",
  "ratedAt": "21_rated_time_ist",
  "rated_time_ist": "21_rated_time_ist",
  "ratedTimeIst": "21_rated_time_ist",
  "joined_at": "22_joined_at_ms",
  "joinedAt": "22_joined_at_ms",
  "joined_time_ist": "13_joined_time_ist",
  "joinedTimeIst": "13_joined_time_ist"
};

// Optimistic-concurrency update: read current doc, merge updates, write back
// with currentDocument precondition. Returns merged fields on success; throws
// with status 409 on conflict (another writer changed the doc in between).
async function safeUpdate(collection, id, updates) {
  if (useMemoryFallback) {
    return memorySafeUpdate(collection, id, updates);
  }
  const docPath = `/${encodeSegment(collection)}/${encodeSegment(id)}`;
  let rawDoc;
  try {
    rawDoc = await firestoreRequest(docPath);
  } catch (err) {
    if (err.status === 404) {
      const err404 = new Error("Document not found");
      err404.status = 404;
      throw err404;
    }
    throw err;
  }
  // Read current fields as JS values, keeping the numbered storage keys.
  const currentFields = {};
  for (const [k, v] of Object.entries(rawDoc.fields || {})) {
    currentFields[k] = fromFirestoreValue(v);
  }
  // Convert unprefixed update keys to numbered storage keys so they merge
  // correctly with the numbered fields already stored in Firestore.
  const prefixedUpdates = {};
  for (const [k, v] of Object.entries(updates || {})) {
    prefixedUpdates[NUMBERED_KEY_MAP[k] || k] = v;
  }
  const merged = { ...currentFields, ...prefixedUpdates };
  try {
    await commitWrites([{
      update: {
        name: `projects/${PROJECT_ID}/databases/(default)/documents/${encodeSegment(collection)}/${encodeSegment(id)}`,
        fields: toFirestoreFields(merged)
      },
      currentDocument: rawDoc.updateTime ? { updateTime: rawDoc.updateTime } : { exists: true }
    }]);
  } catch (err) {
    if (err.status === 409 || (err.code && err.code === "ABORTED") || err.status === 400 || (err.code && err.code === "FAILED_PRECONDITION")) {
      const err409 = new Error("Optimistic concurrency conflict");
      err409.status = 409;
      throw err409;
    }
    throw err;
  }
  invalidateCache(collection);
  return merged;
}

function enableMemoryFallback(reason = "test") {
  useMemoryFallback = true;
  memoryFallbackReason = reason;
}

function isMemoryFallbackActive() {
  return useMemoryFallback;
}

function getProjectId() { return PROJECT_ID; }
function getMemoryFallbackReason() { return memoryFallbackReason; }

module.exports = {
  getAccessToken,
  firestoreRequest,
  listCollection,
  getDocument,
  commitWrites,
  setDocument,
  safeUpdate,
  deleteDocument,
  toFirestoreFields,
  fromFirestoreFields,
  PROJECT_ID,
  getProjectId,
  getMemoryFallbackReason,
  encodeSegment,
  enableMemoryFallback,
  isMemoryFallbackActive,
  resetMemoryStore,
  memoryStoreSize,
  getEmulatorHost,
  memoryStore
};

function getEmulatorHost() { return process.env.FIRESTORE_EMULATOR_HOST || null; }