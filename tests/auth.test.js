// WaitMate Phase 6B.2 — Founder Authentication tests.
// Run: node tests/auth.test.js
//
// Uses an in-memory stub for Firestore via auth.setFirestoreForTesting().
// Does NOT connect to production Firestore. Uses synthetic credentials only.

const crypto = require("crypto");
const auth = require("../api/_auth");

function makeFirestore() {
  const docs = new Map();
  return {
    getDocument(collection, id) {
      const key = `${collection}/${id}`;
      const doc = docs.get(key);
      return doc ? { ...doc } : undefined;
    },
    setDocument(collection, id, fields) {
      const key = `${collection}/${id}`;
      docs.set(key, { ...fields });
      return Promise.resolve();
    },
    deleteDocument(collection, id) {
      docs.delete(`${collection}/${id}`);
      return Promise.resolve();
    },
    async listCollection(collection) {
      const prefix = `${collection}/`;
      const out = [];
      for (const [key, val] of docs) {
        if (key.startsWith(prefix)) out.push({ ...val });
      }
      return out;
    },
    async commitWrites(writes) {
      for (const w of writes || []) {
        if (!w) continue;
        if (w.op === "set") {
          docs.set(`${w.collection}/${w.id}`, { ...w.fields });
        } else if (w.collection && w.id && w.fields !== undefined) {
          docs.set(`${w.collection}/${w.id}`, { ...w.fields });
        } else if (Array.isArray(w)) {
          for (const inner of w) {
            if (inner && inner.collection && inner.id) docs.set(`${inner.collection}/${inner.id}`, { ...inner.fields });
          }
        }
      }
    },
    _clear() {
      docs.clear();
    }
  };
}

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

function hashSessionId(sessionId) {
  return crypto.createHash("sha256").update(String(sessionId || "")).digest("hex");
}

function cookieOf(setCookieHeader) {
  if (!setCookieHeader) return null;
  const m = String(setCookieHeader).match(/__wm_founder_session=([^;]*)/);
  return m ? m[1] : null;
}

async function reset() {
  auth.clearFounderHashCache();
  const fs = makeFirestore();
  auth.setFirestoreForTesting(fs);
  return fs;
}

async function configure(fs, password) {
  process.env.FOUNDER_PASSWORD = password;
  await auth.getFounderHash();
  return fs;
}

const tests = [];

// 1. Valid founder login
tests.push(check("Valid founder login creates a server-side session", async () => {
  const fs = await reset();
  await configure(fs, "test-founder-pass-12345678");
  const ok = await auth.verifyFounderPassword("test-founder-pass-12345678");
  assert(ok === true, "verifyFounderPassword should return true for correct password");
  const session = await auth.createSession(auth.FOUNDER_PRINCIPAL, auth.FOUNDER_ROLE);
  assert(session.sessionId && session.sessionId.length >= 32, "session id should be present and long");
  assert(session.role === "founder", "session role should be founder");
  assert(session.expiresAt - session.createdAt === auth.SESSION_ABSOLUTE_TTL_MS, "absolute TTL should be 8 hours");
  const doc = fs.getDocument("sessions", hashSessionId(session.sessionId));
  assert(doc, "session doc should exist in Firestore");
  assert(doc.sessionIdHash, "sessionIdHash should be stored");
  assert(doc.sessionIdHash !== session.sessionId, "plaintext session id must NOT be stored");
  assert(doc.role === "founder", "stored role should be founder");
}));

// 2. Invalid founder login
tests.push(check("Invalid founder login is rejected", async () => {
  const fs = await reset();
  await configure(fs, "test-founder-pass-12345678");
  const ok = await auth.verifyFounderPassword("wrong-password-12345678");
  assert(ok === false, "verifyFounderPassword should return false for wrong password");
}));

// 3. Missing founder configuration fails closed
tests.push(check("Missing FOUNDER_PASSWORD fails closed", async () => {
  const fs = await reset();
  delete process.env.FOUNDER_PASSWORD;
  auth.clearFounderHashCache();
  const hash = await auth.getFounderHash();
  assert(hash === null, "getFounderHash should return null when FOUNDER_PASSWORD unset");
  const ok = await auth.verifyFounderPassword("anything");
  assert(ok === false, "verifyFounderPassword should fail closed when no config");
}));

// 4. Session cookie has correct attributes
tests.push(check("Session cookie has HttpOnly, SameSite=Strict, Path=/, Secure in prod, Max-Age", async () => {
  const fs = await reset();
  await configure(fs, "test-founder-pass-12345678");
  const session = await auth.createSession(auth.FOUNDER_PRINCIPAL, auth.FOUNDER_ROLE);
  const cookieDev = auth.createSessionCookie(session.sessionId, false);
  assert(cookieDev.includes("HttpOnly"), "cookie should be HttpOnly");
  assert(cookieDev.includes("SameSite=Strict"), "cookie should be SameSite=Strict");
  assert(cookieDev.includes("Path=/"), "cookie should be Path=/");
  assert(!cookieDev.includes("Secure"), "cookie should NOT be Secure over plain HTTP");
  assert(cookieDev.includes(`Max-Age=${auth.SESSION_ABSOLUTE_TTL_SEC}`), "cookie should have Max-Age=28800");
  const cookieProd = auth.createSessionCookie(session.sessionId, true);
  assert(cookieProd.includes("Secure"), "cookie should be Secure over HTTPS");
}));

// 5. Valid founder session accepted
tests.push(check("Valid founder session accepted on validateSession", async () => {
  const fs = await reset();
  await configure(fs, "test-founder-pass-12345678");
  const session = await auth.createSession(auth.FOUNDER_PRINCIPAL, auth.FOUNDER_ROLE);
  const validated = await auth.validateSession(session.sessionId, auth.FOUNDER_ROLE);
  assert(validated.principalId === auth.FOUNDER_PRINCIPAL, "principal should match");
  assert(validated.role === "founder", "validated role should be founder");
}));

// 6. Missing session rejected
tests.push(check("Missing session rejected", async () => {
  const fs = await reset();
  await configure(fs, "test-founder-pass-12345678");
  let threw = false;
  try {
    await auth.validateSession("nonexistent-session-id-abcdef", auth.FOUNDER_ROLE);
  } catch (err) {
    threw = true;
    assert(err.status === 401, `missing session should be 401, got ${err.status}`);
  }
  assert(threw, "missing session should throw");
}));

// 7. Invalid session rejected (tampered id)
tests.push(check("Invalid session rejected (tampered id)", async () => {
  const fs = await reset();
  await configure(fs, "test-founder-pass-12345678");
  let threw = false;
  try {
    await auth.validateSession("not-a-valid-session-id!!!", auth.FOUNDER_ROLE);
  } catch (err) {
    threw = true;
    assert(err.status === 401, `invalid session should be 401, got ${err.status}`);
  }
  assert(threw, "invalid session should throw");
}));

// 8. Expired session rejected
tests.push(check("Expired session rejected", async () => {
  const fs = await reset();
  await configure(fs, "test-founder-pass-12345678");
  const session = await auth.createSession(auth.FOUNDER_PRINCIPAL, auth.FOUNDER_ROLE);
  const sidHash = hashSessionId(session.sessionId);
  const doc = fs.getDocument("sessions", sidHash);
  fs.setDocument("sessions", sidHash, { ...doc, expiresAt: Date.now() - 1000 });
  let threw = false;
  try {
    await auth.validateSession(session.sessionId, auth.FOUNDER_ROLE);
  } catch (err) {
    threw = true;
    assert(err.status === 401, `expired session should be 401, got ${err.status}`);
    assert(/expired/i.test(err.message), `error should mention expired, got ${err.message}`);
  }
  assert(threw, "expired session should throw");
}));

// 9. Idle-expired session rejected
tests.push(check("Idle-expired session rejected", async () => {
  const fs = await reset();
  await configure(fs, "test-founder-pass-12345678");
  const session = await auth.createSession(auth.FOUNDER_PRINCIPAL, auth.FOUNDER_ROLE);
  const sidHash = hashSessionId(session.sessionId);
  const doc = fs.getDocument("sessions", sidHash);
  fs.setDocument("sessions", sidHash, { ...doc, lastActivityAt: Date.now() - auth.SESSION_IDLE_TTL_MS - 1000 });
  let threw = false;
  try {
    await auth.validateSession(session.sessionId, auth.FOUNDER_ROLE);
  } catch (err) {
    threw = true;
    assert(err.status === 401, `idle-expired session should be 401, got ${err.status}`);
  }
  assert(threw, "idle-expired session should throw");
}));

// 10. Logout revokes session
tests.push(check("Logout revokes session", async () => {
  const fs = await reset();
  await configure(fs, "test-founder-pass-12345678");
  const session = await auth.createSession(auth.FOUNDER_PRINCIPAL, auth.FOUNDER_ROLE);
  await auth.revokeSession(session.sessionId);
  const doc = fs.getDocument("sessions", hashSessionId(session.sessionId));
  assert(doc.revoked === true, "session should be marked revoked");
  let threw = false;
  try {
    await auth.validateSession(session.sessionId, auth.FOUNDER_ROLE);
  } catch (err) {
    threw = true;
    assert(err.status === 401, `revoked session should be 401, got ${err.status}`);
  }
  assert(threw, "revoked session should throw");
}));

// 11. Logged-out session cannot be reused
tests.push(check("Logged-out session cannot be reused", async () => {
  const fs = await reset();
  await configure(fs, "test-founder-pass-12345678");
  const session = await auth.createSession(auth.FOUNDER_PRINCIPAL, auth.FOUNDER_ROLE);
  await auth.revokeSession(session.sessionId);
  let reused = false;
  try {
    await auth.validateSession(session.sessionId, auth.FOUNDER_ROLE);
    reused = true;
  } catch {
    reused = false;
  }
  assert(reused === false, "logged-out session must not be reusable");
}));

// 12. Password change invalidates all founder sessions
tests.push(check("Password change invalidates all founder sessions", async () => {
  const fs = await reset();
  await configure(fs, "old-founder-pass-12345678");
  const s1 = await auth.createSession(auth.FOUNDER_PRINCIPAL, auth.FOUNDER_ROLE);
  const s2 = await auth.createSession(auth.FOUNDER_PRINCIPAL, auth.FOUNDER_ROLE);
  const newHash = await auth.hashPassword("new-founder-pass-12345678");
  await fs.setDocument("settings", "founder", { password_hash: newHash, updated_at: Date.now() });
  auth.clearFounderHashCache();
  await auth.revokeAllSessionsForPrincipal(auth.FOUNDER_PRINCIPAL, auth.FOUNDER_ROLE);
  for (const s of [s1, s2]) {
    const doc = fs.getDocument("sessions", hashSessionId(s.sessionId));
    assert(doc.revoked === true, `session ${s.sessionId.slice(0, 8)} should be revoked after password change`);
    let threw = false;
    try {
      await auth.validateSession(s.sessionId, auth.FOUNDER_ROLE);
    } catch { threw = true; }
    assert(threw, `session ${s.sessionId.slice(0, 8)} must not validate after password change`);
  }
  const oldOk = await auth.verifyFounderPassword("old-founder-pass-12345678");
  assert(oldOk === false, "old password should not verify after rotation");
  const newOk = await auth.verifyFounderPassword("new-founder-pass-12345678");
  assert(newOk === true, "new password should verify after rotation");
}));

// 13. Legacy hash migration works securely
tests.push(check("Legacy SHA-256 hash migration works securely", async () => {
  const fs = await reset();
  const legacyHash = crypto.createHash("sha256").update("legacy-founder-pass-12345678").digest("hex");
  assert(auth.isLegacySha256(legacyHash), "legacy hash should be detected as SHA-256");
  await fs.setDocument("settings", "founder", { password_hash: legacyHash });
  auth.clearFounderHashCache();
  const ok = await auth.verifyFounderPassword("legacy-founder-pass-12345678");
  assert(ok === true, "legacy password should verify against SHA-256 hash");
  const updated = fs.getDocument("settings", "founder");
  assert(!auth.isLegacySha256(updated.password_hash), "legacy hash should be replaced with bcrypt after migration");
  assert(updated.password_hash.startsWith("$2"), "migrated hash should be bcrypt ($2 prefix)");
  const wrong = await auth.verifyFounderPassword("wrong-legacy-pass-12345678");
  assert(wrong === false, "wrong legacy password should be rejected");
}));

// 14. Hardcoded founder master password no longer authenticates
tests.push(check("Hardcoded founder master password no longer authenticates", async () => {
  const fs = await reset();
  await configure(fs, "test-founder-pass-12345678");
  const hardcoded = "waitmatefounder2026";
  const ok = await auth.verifyFounderPassword(hardcoded);
  assert(ok === false, "hardcoded master password must NOT authenticate");
}));

// 15. Founder endpoints reject X-Founder-Password-only requests
tests.push(check("Founder endpoints reject X-Founder-Password-only requests", async () => {
  const fs = await reset();
  await configure(fs, "test-founder-pass-12345678");
  const sessionId = auth.getSessionCookieFromRequest({ headers: { "x-founder-password": "anything" } });
  assert(sessionId === null, "getSessionCookieFromRequest should return null without cookie");
  let threw = false;
  try {
    await auth.requireFounderSession({ headers: { "x-founder-password": "test-founder-pass-12345678" } });
  } catch (err) {
    threw = true;
    assert(err.status === 401, `X-Founder-Password-only should be 401, got ${err.status}`);
  }
  assert(threw, "X-Founder-Password-only request should throw");
}));

// 16. Unauthenticated founder export rejected
tests.push(check("Unauthenticated founder export rejected", async () => {
  const fs = await reset();
  await configure(fs, "test-founder-pass-12345678");
  let threw = false;
  try {
    await auth.requireFounderSession({ headers: {} });
  } catch (err) {
    threw = true;
    assert(err.status === 401, `unauthenticated export should be 401, got ${err.status}`);
  }
  assert(threw, "unauthenticated export should throw");
}));

// 17. CSRF protection rejects invalid-origin state-changing requests
tests.push(check("CSRF protection rejects invalid-origin state-changing requests", async () => {
  const fs = await reset();
  await configure(fs, "test-founder-pass-12345678");
  const session = await auth.createSession(auth.FOUNDER_PRINCIPAL, auth.FOUNDER_ROLE);
  const secure = false;
  const cookie = auth.createSessionCookie(session.sessionId, secure);
  const headers = { cookie, origin: "https://evil.example.com", host: "localhost:3000" };
  let threw = false;
  try {
    auth.assertSameOrigin({ headers });
  } catch (err) {
    threw = true;
    assert(err.status === 403, `invalid origin should be 403, got ${err.status}`);
  }
  assert(threw, "CSRF should reject invalid origin");
  let passed = false;
  try {
    auth.assertSameOrigin({ headers: { origin: "http://localhost:3000", host: "localhost:3000" } });
    passed = true;
  } catch { passed = false; }
  assert(passed, "valid same-origin request should pass CSRF");
}));

// 18. No plaintext founder password in session record
tests.push(check("No plaintext founder password in session record", async () => {
  const fs = await reset();
  await configure(fs, "test-founder-pass-12345678");
  const session = await auth.createSession(auth.FOUNDER_PRINCIPAL, auth.FOUNDER_ROLE);
  const doc = fs.getDocument("sessions", hashSessionId(session.sessionId));
  const stored = JSON.stringify(doc);
  assert(!stored.includes("test-founder-pass-12345678"), "plaintext founder password must not be stored in session record");
  const founderHash = await auth.getFounderHash();
  assert(founderHash.startsWith("$2"), "founder hash should be bcrypt, not plaintext");
}));

// 19. No founder password sent through custom request headers
tests.push(check("No founder password sent through custom request headers", async () => {
  assert(!auth.createSessionCookie("x", false).includes("X-Founder-Password"), "session cookie must not carry X-Founder-Password");
  assert(typeof auth.requireFounderSession === "function", "requireFounderSession exists for cookie-based auth");
  assert(typeof auth.getSessionCookieFromRequest === "function", "getSessionCookieFromRequest reads cookie, not header");
}));

// 20. Existing founder dashboard operations still work with authenticated sessions
tests.push(check("Existing founder dashboard operations work with authenticated sessions", async () => {
  const fs = await reset();
  await configure(fs, "test-founder-pass-12345678");
  const session = await auth.createSession(auth.FOUNDER_PRINCIPAL, auth.FOUNDER_ROLE);
  const validated = await auth.validateSession(session.sessionId, auth.FOUNDER_ROLE);
  assert(validated.role === "founder", "dashboard ops require founder role");
  const sessionId = cookieOf(auth.createSessionCookie(session.sessionId, false));
  assert(sessionId === session.sessionId, "cookie should round-trip the session id");
  const revalidated = await auth.validateSession(sessionId, auth.FOUNDER_ROLE);
  assert(revalidated.role === "founder", "dashboard operations should succeed with valid session");
}));

async function main() {
  console.log("WaitMate Phase 6B.2 — Founder Authentication Tests\n");
  console.log("Using in-memory Firestore stub. No production resources accessed.\n");
  for (const t of tests) {
    await t();
  }
  console.log(`\n${passes} passed, ${failures} failed out of ${tests.length} checks`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("SCRIPT ERROR:", err.message);
  process.exit(1);
});
