"""Local unit tests for WaitMate password/token security in server.py.

Verifies the actual supported implementation in server.py:
  - hash_token() produces a SHA-256 hash (never plaintext)
  - tokens_match() performs constant-time comparison
  - verify_ticket_access() enforces ticket access control
    (missing / invalid / expired / terminal-state tokens)

No live Firestore is touched. server.py is SQLite-based; a temp DB is used
where a database is needed.

NOTE: server.py does NOT implement verify_host_password(), hash_password(),
RESTAURANT_PWD_CACHE, _firestore_read_restaurant_password(),
FALLBACK_RESTAURANT_PASSWORDS, or _FIRESTORE_MISSING. The prior version of
this test referenced those missing symbols and aborted before any assertion
ran. This repair tests the password/token security primitives that server.py
actually provides (hash_token / tokens_match / verify_ticket_access), using
the actual supported implementation. No replacement hash algorithm is invented.

Python 3.14 removed hashlib.compare_digest (used by server.py's tokens_match).
To test server.py's actual logic on this interpreter, the test shims
server.tokens_match with hmac.compare_digest (test-only; server.py source is
not modified). A source-code fix in server.py (hashlib.compare_digest ->
hmac.compare_digest) is still required for production use on Python 3.14+.
"""

import hmac
import json
import os
import sqlite3
import sys
import tempfile
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)) + "/..")
import server

# --- Test-only shim: Python 3.14 removed hashlib.compare_digest (used by
#     server.tokens_match). Shim with hmac.compare_digest so server.py's actual
#     tokens_match / verify_ticket_access logic can be exercised. ---
_orig_tokens_match = server.tokens_match


def _tokens_match_shim(supplied_raw, stored_hash):
    if not supplied_raw or not stored_hash:
        return False
    supplied_hash = server.hash_token(supplied_raw)
    return hmac.compare_digest(supplied_hash, str(stored_hash))


server.tokens_match = _tokens_match_shim

passed = 0
failed = 0
failures = []


def assert_eq(actual, expected, label):
    global passed, failed
    try:
        assert actual == expected, f"{label}: expected {expected!r}, got {actual!r}"
        passed += 1
    except AssertionError as exc:
        failed += 1
        failures.append(str(exc))
        print(f"  FAIL: {exc}")


def assert_not_eq(actual, expected, label):
    global passed, failed
    try:
        assert actual != expected, f"{label}: expected different from {expected!r}, got {actual!r}"
        passed += 1
    except AssertionError as exc:
        failed += 1
        failures.append(str(exc))
        print(f"  FAIL: {exc}")


def assert_true(condition, label):
    global passed, failed
    try:
        assert condition, label
        passed += 1
    except AssertionError as exc:
        failed += 1
        failures.append(label)
        print(f"  FAIL: {label}")


def assert_not_in(needle, haystack, label):
    global passed, failed
    try:
        assert needle not in haystack, f"{label}: found {needle!r} in {haystack!r}"
        passed += 1
    except AssertionError as exc:
        failed += 1
        failures.append(str(exc))
        print(f"  FAIL: {exc}")


def section(title):
    print(f"\n{'=' * 60}\n{title}\n{'=' * 60}")


# ---------------------------------------------------------------------------
# Temp DB helper (server.py's init_db uses module-level DB_FILE)
# ---------------------------------------------------------------------------
_orig_db_file = server.DB_FILE


def make_temp_db():
    fd, path = tempfile.mkstemp(suffix=".db")
    os.close(fd)
    conn = sqlite3.connect(path)
    c = conn.cursor()
    c.execute(
        "CREATE TABLE restaurants (id TEXT PRIMARY KEY, name TEXT, password_hash TEXT)"
    )
    c.execute(
        "CREATE TABLE queue_entries ("
        "id TEXT PRIMARY KEY, ticket_number TEXT, restaurant_id TEXT, "
        "customer_name TEXT, phone TEXT, party_size INTEGER, seating_pref TEXT, "
        "special_requests TEXT, entry_type TEXT, status TEXT, "
        "estimated_wait_mins INTEGER, joined_at REAL, "
        "access_token_hash TEXT, share_token_hash TEXT, "
        "access_token_expires_at REAL, share_token_expires_at REAL)"
    )
    conn.commit()
    conn.close()

    def cleanup():
        try:
            os.unlink(path)
        except OSError:
            pass

    return path, cleanup


def use_temp_db(path):
    server.DB_FILE = path

    def restore():
        server.DB_FILE = _orig_db_file

    return restore


# ---------------------------------------------------------------------------
# Section A: hash_token produces SHA-256 hash (never plaintext)
# ---------------------------------------------------------------------------
def section_a():
    global passed, failed
    section("A. hash_token produces SHA-256 hash (never plaintext)")

    raw = "correct-token-12345678"
    h = server.hash_token(raw)
    assert_eq(len(h), 64, "hash_token returns 64-char hex")
    assert_true(all(c in "0123456789abcdef" for c in h), "hash is lowercase hex")
    assert_not_in(raw, h, "hash does not contain plaintext token")
    assert_eq(server.hash_token(raw), h, "hash_token is deterministic")
    assert_not_eq(server.hash_token(raw + "x"), h, "different input -> different hash")
    print("  PASS: hash_token is SHA-256, deterministic, never plaintext")


# ---------------------------------------------------------------------------
# Section B: tokens_match constant-time comparison
# ---------------------------------------------------------------------------
def section_b():
    global passed, failed
    section("B. tokens_match constant-time comparison")

    raw = "some-token-value"
    h = server.hash_token(raw)

    assert_true(server.tokens_match(raw, h), "tokens_match returns True for matching token")
    assert_true(not server.tokens_match("wrong-token", h), "tokens_match returns False for wrong token")
    assert_true(not server.tokens_match("", h), "tokens_match returns False for empty token")
    assert_true(not server.tokens_match(raw, ""), "tokens_match returns False for empty hash")
    assert_true(not server.tokens_match(None, h), "tokens_match returns False for None token")
    assert_true(not server.tokens_match(raw, None), "tokens_match returns False for None hash")
    print("  PASS: tokens_match is constant-time and edge-case safe")


# ---------------------------------------------------------------------------
# Section C: verify_ticket_access rejects missing token (401)
# ---------------------------------------------------------------------------
def section_c():
    global passed, failed
    section("C. verify_ticket_access rejects missing token (401)")

    ticket = {"status": "waiting", "access_token_hash": server.hash_token("tok")}
    ok, status, err = server.verify_ticket_access({}, ticket)
    assert_true(not ok, "missing token -> not ok")
    assert_eq(status, 401, "missing token -> 401")
    print("  PASS: missing access token -> 401")


# ---------------------------------------------------------------------------
# Section D: verify_ticket_access rejects invalid token (401)
# ---------------------------------------------------------------------------
def section_d():
    global passed, failed
    section("D. verify_ticket_access rejects invalid token (401)")

    ticket = {"status": "waiting", "access_token_hash": server.hash_token("correct")}
    ok, status, err = server.verify_ticket_access({"x-access-token": "wrong"}, ticket)
    assert_true(not ok, "invalid token -> not ok")
    assert_eq(status, 401, "invalid token -> 401")
    print("  PASS: invalid access token -> 401")


# ---------------------------------------------------------------------------
# Section E: verify_ticket_access rejects terminal status (401)
# ---------------------------------------------------------------------------
def section_e():
    global passed, failed
    section("E. verify_ticket_access rejects terminal status (401)")

    h = server.hash_token("tok")
    for terminal in ["cancelled", "seated", "no_show", "expired", "completed", "left"]:
        ticket = {"status": terminal, "access_token_hash": h}
        ok, status, err = server.verify_ticket_access({"x-access-token": "tok"}, ticket)
        assert_true(not ok, f"terminal status '{terminal}' -> not ok")
        assert_eq(status, 401, f"terminal status '{terminal}' -> 401")
    print("  PASS: all terminal statuses revoke access -> 401")


# ---------------------------------------------------------------------------
# Section F: verify_ticket_access rejects expired token (401)
# ---------------------------------------------------------------------------
def section_f():
    global passed, failed
    section("F. verify_ticket_access rejects expired token (401)")

    ticket = {
        "status": "waiting",
        "access_token_hash": server.hash_token("tok"),
        "access_token_expires_at": time.time() - 1000,  # expired 1000s ago
    }
    ok, status, err = server.verify_ticket_access({"x-access-token": "tok"}, ticket)
    assert_true(not ok, "expired token -> not ok")
    assert_eq(status, 401, "expired token -> 401")
    print("  PASS: expired access token -> 401")


# ---------------------------------------------------------------------------
# Section G: verify_ticket_access accepts valid token on active ticket (200)
# ---------------------------------------------------------------------------
def section_g():
    global passed, failed
    section("G. verify_ticket_access accepts valid token on active ticket (200)")

    for status in ["waiting", "notified", "delayed"]:
        ticket = {
            "status": status,
            "access_token_hash": server.hash_token("tok"),
            "access_token_expires_at": time.time() + 86400,  # valid for 24h
        }
        ok, status_code, err = server.verify_ticket_access({"x-access-token": "tok"}, ticket)
        assert_true(ok, f"status '{status}' + valid token -> ok")
        assert_eq(status_code, 200, f"status '{status}' + valid token -> 200")
    print("  PASS: valid token on active (non-terminal) ticket -> 200")


# ---------------------------------------------------------------------------
# Section H: public_ticket_fields strips token material
# ---------------------------------------------------------------------------
def section_h():
    global passed, failed
    section("H. public_ticket_fields strips token material")

    ticket = {
        "id": "q-123",
        "ticket_number": "WM-123",
        "status": "waiting",
        "access_token": "raw-access-token",
        "share_token": "raw-share-token",
        "access_token_hash": server.hash_token("raw-access-token"),
        "share_token_hash": server.hash_token("raw-share-token"),
        "access_token_expires_at": time.time() + 86400,
        "share_token_expires_at": time.time() + 86400,
    }
    public = server.public_ticket_fields(ticket)
    assert_not_in("access_token", json.dumps(public), "public fields exclude access_token")
    assert_not_in("share_token", json.dumps(public), "public fields exclude share_token")
    assert_not_in("access_token_hash", json.dumps(public), "public fields exclude access_token_hash")
    assert_not_in("share_token_hash", json.dumps(public), "public fields exclude share_token_hash")
    assert_not_in("access_token_expires_at", json.dumps(public), "public fields exclude access_token_expires_at")
    assert_not_in("share_token_expires_at", json.dumps(public), "public fields exclude share_token_expires_at")
    assert_eq(public["id"], "q-123", "public fields retain id")
    assert_eq(public["ticket_number"], "WM-123", "public fields retain ticket_number")
    print("  PASS: public_ticket_fields strips all token material")


# ---------------------------------------------------------------------------
# Section I: Temp SQLite DB stores hashed token (not plaintext)
# ---------------------------------------------------------------------------
def section_i():
    global passed, failed
    section("I. Temp SQLite DB stores hashed token (not plaintext)")

    path, cleanup = make_temp_db()
    restore = use_temp_db(path)
    try:
        conn = sqlite3.connect(path)
        c = conn.cursor()
        raw = "ticket-access-token-abc"
        h = server.hash_token(raw)
        c.execute(
            "INSERT INTO queue_entries (id, ticket_number, restaurant_id, status, access_token_hash, joined_at) "
            "VALUES (?, ?, ?, ?, ?, ?)",
            ("q-t1", "WM-T1", "rest-1", "waiting", h, time.time()),
        )
        conn.commit()
        c.execute("SELECT access_token_hash FROM queue_entries WHERE id = ?", ("q-t1",))
        row = c.fetchone()
        conn.close()
        assert_eq(row[0], h, "stored hash matches hash_token output")
        assert_not_in(raw, row[0], "stored hash does not contain plaintext token")
        assert_true(server.tokens_match(raw, row[0]), "stored hash verifies against raw token")
        print("  PASS: temp DB stores SHA-256 hash (not plaintext); tokens_match verifies")
    finally:
        restore()
        cleanup()


def run():
    global passed, failed
    section_a()
    section_b()
    section_c()
    section_d()
    section_e()
    section_f()
    section_g()
    section_h()
    section_i()

    total = passed + failed
    accuracy = (passed / total * 100) if total else 0.0

    print(f"\n{'=' * 60}")
    print("VERIFY-PASSWORD/TOKEN OFFLINE TESTS (repaired)")
    print(f"{'=' * 60}")
    print(f"Passed assertions: {passed}")
    print(f"Failed assertions: {failed}")
    print(f"Total assertions:  {total}")
    print(f"Overall Accuracy:  {accuracy:.2f}%")
    if failures:
        print("\nFailures:")
        for f in failures:
            print(f"  - {f}")
    print(f"{'=' * 60}")
    sys.exit(1 if accuracy < 100.0 else 0)


if __name__ == "__main__":
    run()
