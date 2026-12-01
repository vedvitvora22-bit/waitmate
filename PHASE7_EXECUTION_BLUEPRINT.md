# WaitMate — Phase 7 Execution Blueprint
## QA, Performance & Reliability Audit (Read-Only Preparation)

**Status:** Preparation only — Phase 6B.5 (owner auth) is in progress. No source files, server.py, production resources, dependencies, commits, or deploys are touched by this blueprint.
**Prepared:** 2026-12-01
**Working tree:** `main`, uncommitted modifications present (`.gitignore`, `PROGRESS.md`, `api/[...path].js`, `app.js`, `index.html`, `package-lock.json`, `package.json`, `spa_test.js`, `style.css`); untracked `.env.example`, `ENVIRONMENT_SETUP.md`, `api/_auth.js`, `server.py`, `tests/auth.test.js`, `tests/token_auth.test.js`.

---

## 0. Current State Inventory

### 0.1 Test harnesses already present (`tests/`)
| File | Purpose | Backend target | Data store | Production access? | Run command |
|------|---------|----------------|------------|--------------------|-------------|
| `tests/backend.test.js` | Backend behaviour verification (queue hold/notify/delay/expire/reinstate/late/tokens) | `api/[...path].js` + `api/_firestore.js` | Real Firestore (`zz-test-*` data, `finally` cleanup) | No (test-prefix data) | `node tests/backend.test.js` |
| `tests/auth.test.js` | Phase 6B.2 Founder Authentication (20 checks) | `api/_auth.js` | In-memory Firestore stub | No | `node tests/auth.test.js` |
| `tests/token_auth.test.js` | Phase 6B.4 Customer Token Access Authorization (20 checks) | `api/[...path].js` | Mocked Firestore (in-memory, module-loader patch) | No | `node tests/token_auth.test.js` |
| `tests/test_verify_password_firestore_down.py` | server.py host verify-password under Firestore outage (A–F sections) | `server.py` | SQLite temp DB + monkeypatched Firestore | No | `python tests/test_verify_password_firestore_down.py` |
| `spa_test.js` | JSDOM SPA smoke test for founder login/session/customer views | `index.html` + `app.js` (fetch stubbed) | None (stubbed fetch) | No | `node spa_test.js` |

### 0.2 Package/test tooling
- `package.json` scripts: `build` = `node --check` on all entry points; `test` = `echo "No tests configured"` (no test runner configured).
- Installed dev/runtime deps in `node_modules/`: `bcryptjs`, `jsdom` (already present; no install needed for the above harnesses).
- No Jest/Mocha/Playwright/Cypress/Puppeteer configured.

### 0.3 Authentication implementation inspected (read-only, Phase 6B.2/6B.3/6B.4)

**Phase 6B.2 — Founder auth (`api/_auth.js`, enforced in `api/[...path].js`)**
- Password: bcrypt (cost 12) via `bcryptjs`; legacy SHA-256 migration path; fail-closed when `FOUNDER_PASSWORD` unset; no hardcoded master password (`verifyFounderPassword`, `getFounderHash`, `clearFounderHashCache`).
- Sessions: server-managed, `__wm_founder_session` cookie (HttpOnly, SameSite=Strict, Path=/, Secure only over HTTPS, Max-Age=28800s); 8h absolute TTL, 30m idle TTL (throttled last-activity refresh); session id hashed (SHA-256) before Firestore storage; plaintext id never stored.
- Lifecycle: `createSession`, `validateSession` (401 missing/invalid/expired/idle-expired, 403 wrong role), `revokeSession`, `revokeAllSessionsForPrincipal` (password rotation invalidates all sessions).
- CSRF: `assertSameOrigin` (Origin must match scheme://host) on state-changing founder requests.
- Endpoints: `POST /api/founder/login`, `POST /api/founder/logout` (CSRF-guarded), `GET /api/founder/session`, `POST /api/founder/change-password` (revokes all founder sessions).
- Guards: `requireFounder(request)` / `requireFounderSession(request)`.

**Phase 6B.3 — Owner/host stand auth (in `api/[...path].js`, 6B.5 in progress)**
- `verifyRestaurantPassword(restaurant, password)`: bcrypt via `auth.verifyPassword`; legacy SHA-256 verify + best-effort rehash.
- Sessions: `__wm_owner_session` cookie (same attributes as founder); `createSession(restaurant.id, OWNER_ROLE)`.
- Endpoints: `POST /api/host/login` (404 not found, 401 incorrect, 503 DB unavailable), `POST /api/host/logout`, `GET /api/host/session`.
- Authorization: `getOwnerSession(request)`; owner-session binding enforced on host-queue writes (`session.principalId === restaurant.id`, else 403).
- Rate limiting: in-memory fixed-window per IP+endpoint (`/api/host/verify-password` 15/min, `/api/founder/login` 15/min).

**Phase 6B.4 — Customer ticket access (`api/[...path].js` + `server.py`)**
- `generateToken()`/`hashToken()`: 256-bit random (`crypto.randomBytes(32).hex`), SHA-256 hash stored; raw token returned exactly once at join.
- `verifyTicketAccess(request, ticket)`: requires `x-access-token`; rejects terminal statuses (cancelled/seated/no_show/expired/completed/left) → 401; enforces `access_token_expires_at` (24h); rejects legacy tickets with no hash; constant-time `tokensMatch`.
- `publicTicketFields(ticket)`: strips token material from customer-facing payloads.
- `CUSTOMER_ACTIONS` = {arrived, delay, cancel, rate, skip}; seat is host-only (403).
- `server.py` mirrors this (SQLite): `verify_ticket_access`, `public_ticket_fields`, `TOKEN_TTL_SECONDS`, `TERMINAL_STATUSES`, `CUSTOMER_ACTIONS`.

### 0.4 Other relevant files
- `api/_firestore.js`: Firestore REST client, service-account OAuth2 JWT, `fetchWithTimeout` (10s), memory-fallback flag (`useMemoryFallback`), `safeUpdate` optimistic concurrency (409 on conflict), per-collection 15s cache, deny-all `firestore.rules` (access only via `/api/*` proxy).
- `api/_history.js`: immutable terminal-ticket history records (`queue_history` / `queue_history_test`), no PII.
- `server.py`: standalone Python HTTP server (port 8080, SQLite `waitmate.db`), separate token implementation, seed data (6 restaurants, queue entries, reliability logs).
- Reports: `VERIFICATION_REPORT.md` (founder, 41/41 live), `PERFORMANCE_AUDIT_REPORT.md` (customer page), `DEPLOYMENT_REGRESSION_REPORT.md` (preview regression).
- Deployed preview: `https://waitmate-c9i98n369-kinetix17.vercel.app`; production `https://waitmate-weld.vercel.app`.

---

## 1. Phase 5C Outstanding Results (per task: 29 PASS / 2 FAIL / 48 BLOCKED)

**Finding:** No document in the repository enumerates the individual Phase 5C test cases or which 2 FAIL and which 48 BLOCKED remain unresolved. The counts are stated in the task brief only; there is no `tests/phase5c*` file, no results artifact, and no per-test PASS/FAIL/BLOCKED record on disk.

**Required before Phase 7 execution:** Re-derive the unresolved set by executing the current harnesses against the present code and recording per-test outcomes:
1. `node tests/auth.test.js` (6B.2 founder, 20 checks)
2. `node tests/token_auth.test.js` (6B.4 customer token, 20 checks)
3. `node tests/backend.test.js` (backend behaviour, requires live Firestore — likely the BLOCKED portion here)
4. `python tests/test_verify_password_firestore_down.py` (server.py offline fallback)
5. `node spa_test.js` (founder/customer SPA smoke)

Until those runs are performed, "exactly which tests remain unresolved" cannot be stated with certainty from the repo. The blueprint below treats **re-deriving the Phase 5C fail/blocked list** as the first execution step (order item 1).

---

## 2. Reusable Test Harnesses (no rebuild needed)

| Harness | Reuse for Phase 7 | Notes / adaptation needed |
|---------|-------------------|---------------------------|
| `tests/auth.test.js` | 7A (founder auth regression), 7C (auth under load/concurrency) | Already in-memory, no prod access. Can be extended with more role-boundary and CSRF cases. |
| `tests/token_auth.test.js` | 7A (customer auth regression), 7C (token expiry/terminal-state invalidation) | Mocked Firestore; mock supports `conflict()` for 409 simulation — reusable for concurrency tests. |
| `tests/backend.test.js` | 7A (queue hold/notify/expire/reinstate), 7C (Firestore read/write behaviour) | Uses real Firestore via `zz-test-*` data + cleanup. Blocked without Firestore credentials/network. |
| `tests/test_verify_password_firestore_down.py` | 7C (Firestore failure/recovery for host password) | Fully offline (monkeypatched Firestore, SQLite temp DB). Excellent template for failure-injection tests. |
| `spa_test.js` | 7B (founder/customer view smoke), 7D (DOM/structure checks) | JSDOM + stubbed fetch; no browser, no real network. Extensible to more routes/viewports via JSDOM viewport is not supported (needs real browser for 7B). |
| `npm run build` (`node --check`) | All (syntax gate) | Runs on every change; fast syntax gate before deeper tests. |
| `firestore.rules` (deny-all) | 7C/7D (defense-in-depth check) | Static rules file; verify it remains deny-all and that all access is via `/api/*`. |

---

## 3. Tests That Need Rebuilding (not yet present)

| Area | What is missing | Why it must be built |
|------|----------------|----------------------|
| 7A functional regression (customer/owner/founder UI flows) | No end-to-end UI regression suite; existing tests are API/unit only. | `spa_test.js` only smokes founder/customer with stubbed fetch; no full join→notify→seat→arrive flow through a real server. |
| 7A owner/host stand flows (6B.3/6B.5) | No test harness for `/api/host/login`, `/api/host/queue/:id` owner authorization, session binding (403 cross-restaurant). | 6B.5 in progress; owner auth has no dedicated test file. |
| 7B browser/responsive (Chrome, Safari, 375/768/1440) | No browser automation harness at all (no Playwright/Puppeteer/Cypress). | Requires a stable isolated test server + CDP (see 7B). |
| 7C performance baselines & concurrency | No load/concurrence harness; no baseline measurement tooling. | `PERFORMANCE_AUDIT_REPORT.md` has manual local measurements only, not automated/repeatable. |
| 7C Firestore failure & recovery | `test_verify_password_firestore_down.py` covers host password only; no queue/ticket/founder-path failure injection. | `api/_firestore.js` has `enableMemoryFallback()`/`isMemoryFallbackActive()` — reusable for forcing 503/RESOURCE_EXHAUSTED. |
| 7D accessibility/usability | No axe-core/pa11y/Lighthouse harness; no keyboard/navigation/screen-reader coverage. | Contrast claims exist in `PROGRESS.md` (manual hex computation) but are not automated. |

---

## 4. Environment Dependencies

| Dependency | Required for | Local status | Production access needed? |
|------------|--------------|--------------|---------------------------|
| Node.js + `bcryptjs`, `jsdom` | `auth.test.js`, `token_auth.test.js`, `backend.test.js`, `spa_test.js`, build | `node_modules/` present | No |
| Python 3 + `server.py` | `test_verify_password_firestore_down.py` | `server.py` present, `waitmate.db` present | No |
| Firestore service account (`FIREBASE_SERVICE_ACCOUNT`/`FIREBASE_SERVER_ACCOUNT`) | `backend.test.js` (real Firestore), any `api/_firestore.js`-dependent test | `.env` exists locally (secrets, not inspected) | No — must NOT access production |
| `FOUNDER_PASSWORD` | Founder auth paths | `.env` present locally | No |
| Stable isolated test server (localhost:8080 via `server.py` or `api/[...path].js` via Vercel CLI/dev) | 7B browser tests, 7C perf | Not running yet | No |
| Chrome + Safari (or CDP-compatible browsers) | 7B responsive testing | Not confirmed installed | No |
| CDP tooling (Playwright/Puppeteer) | 7B automated viewport/navigation tests | Not installed; must not install per STRICT | No — flagged as blocker unless user approves install |
| Firestore (staging project) for staged measurements | 7C staged perf | Not available in this env | No — must NOT access production |

**STRICT constraints honored:** no `npm install`, no production Firestore/Vercel access, no secret inspection (`.env` not read for values), no commits/pushes/deploys.

---

## 5. Expected Test Data

| Data set | Source | Use |
|----------|--------|-----|
| `zz-test-*` restaurant/ticket/device ids | `tests/backend.test.js` | Backend regression; cleaned up in `finally`. |
| Synthetic founder/owner/customer credentials | `tests/auth.test.js`, `tests/token_auth.test.js` | Auth regression; no real passwords. |
| Seed restaurants (rest-1..rest-6) + queue entries | `server.py` `seed_data()` | `server.py`-based perf/functional tests via localhost. |
| Legacy ticket without token hash | `tests/token_auth.test.js` #17 | Token-migration boundary cases. |
| `zz-test-waitmate-backend` restaurant | `tests/backend.test.js` | Hold/notify/expire/reinstate/late scenarios. |

No production customer, owner, or founder data may be used. All test data must be synthetic/`zz-test-*`-prefixed and cleaned up.

---

## 6. Risks & Blockers

| # | Risk / Blocker | Impact | Mitigation |
|---|----------------|--------|------------|
| R1 | Phase 5C unresolved tests not enumerated anywhere in repo | Cannot scope 7A precisely until re-derived | Run all harnesses first; record per-test PASS/FAIL/BLOCKED. |
| R2 | `backend.test.js` needs live Firestore (blocked offline) | 48 BLOCKED likely concentrated here | Run only when Firestore creds/network available; otherwise mark BLOCKED and use `token_auth.test.js`/`auth.test.js` (offline) for 7A/7C. |
| R3 | No browser automation tool installed; STRICT forbids `npm install` | 7B cannot be automated in this session | Document 7B as a manual plan + prerequisites; execute when tooling is approved/installed. |
| R4 | Uncommitted working-tree changes (9 modified + untracked) | Blueprints may drift if source changes mid-prep | Treat current tree as the baseline; note `dist/` is stale (not served by Vercel). |
| R5 | `server.py` (SQLite) and `api/[...path].js` (Firestore) are two divergent backends | Tests written against one may not apply to the other | Maintain parallel test suites: Node harnesses for API handler; Python harness for `server.py`. |
| R6 | Firestore reads from Vercel stall (>8–24s) per `VERIFICATION_REPORT.md` §5 | Staged/prod perf measurements may be dominated by network | Separate mocked (local, deterministic) from staged (real server) measurements in 7C; never measure prod directly. |
| R7 | `dist/` is a stale build copy, not deployed | Confusion over source of truth | `vercel.json` deploys root source; `dist/` preserved but ignored. Do not test against `dist/`. |
| R8 | No test runner / CI config (`"test": "echo No tests configured"`) | No automated gate | Add a `npm test` wiring to existing harnesses as a Phase 7 enabler (non-source change, config only). |

---

## 7. Approximate Execution Order

1. **Re-derive Phase 5C** — run all 5 harnesses; record which 2 FAIL and which 48 BLOCKED; convert BLOCKED to a tracked list.
2. **7A checkpoints** — functional regression matrix (offline harnesses first: `auth.test.js`, `token_auth.test.js`, `test_verify_password_firestore_down.py`, `spa_test.js`; then `backend.test.js` when Firestore available).
3. **7B checkpoints** — browser/responsive plan (requires test server + CDP; manual until tooling approved).
4. **7C checkpoints** — mocked performance/concurrency/failure tests locally; staged measurements deferred to a staging environment (never production).
5. **7D checkpoints** — accessibility/usability audit (contrast/keyboard/structure; automated where tooling allows, manual otherwise).
6. **Execution-order recommendation:** 7A → 7D → 7C(mocked) → 7B → 7C(staged), with Phase 5C fail/blocked triage interleaved at the start.

---

## 8. Phase 7A — Functional Regression Test Matrix (Customer / Owner / Founder)

**Scope:** All three roles against the local API handler (`api/[...path].js` via localhost server or `server.py`). Offline-first; `backend.test.js` portion requires Firestore.

### 7A.1 Customer (diner)
| # | Test | Expected | Harness |
|---|------|----------|---------|
| C1 | Join queue returns `ticket_id`, `ticket_number`, both tokens (64 hex, distinct), `estimated_wait_mins` | 200; tokens random, differ from ticket id | `token_auth.test.js` #1 (extend) |
| C2 | Only token hashes stored, never raw tokens | Stored doc has `*_hash`, no `access_token`/`share_token` fields | `token_auth.test.js` #2 |
| C3 | Raw token not exposed in ticket GET response | 200; no token fields in body | `token_auth.test.js` #3 |
| C4 | Valid access token reads its own ticket | 200; correct `ticket_id`/`ticket_number` | `token_auth.test.js` #4 |
| C5 | Token cannot read another customer's ticket | 401 | `token_auth.test.js` #5 |
| C6 | Ticket ID alone insufficient (no token) | 401 | `token_auth.test.js` #6 |
| C7 | Invalid token rejected | 401 | `token_auth.test.js` #7 |
| C8 | Expired token rejected | 401 | `token_auth.test.js` #8 |
| C9 | Cancel requires authorization (no token) | 401 | `token_auth.test.js` #9 |
| C10 | Cancel succeeds with valid token | 200 `success:true` | `token_auth.test.js` #10 |
| C11 | Cross-ticket cancel rejected | 401 | `token_auth.test.js` #11 |
| C12 | Arrive/delay require + succeed with valid token | 401 without; 200 with | `token_auth.test.js` #12–#13 |
| C13 | Seat rejected for customer (host-only) | 403 | `token_auth.test.js` #14 (extend) |
| C14 | Share token read-only: share view returns rank/wait/status; no PII; cannot perform actions | 200 share; forbidden keys absent; action → 401 | `token_auth.test.js` #15–#18 |
| C15 | Legacy ticket (no token hash) inaccessible | 401 for read/actions | `token_auth.test.js` #17 |
| C16 | Token invalidated on terminal state (cancelled) | Read/action → 401 after cancel | `token_auth.test.js` #18 |
| C17 | Ticket IDs/numbers unchanged by token logic | id/ticket_number stable | `token_auth.test.js` #19 |
| C18 | Notification/SW action (arrived) authorized by token | 200 with token; 401 without | `token_auth.test.js` #20 |

### 7A.2 Owner / host stand (Phase 6B.3 + 6B.5 in progress)
| # | Test | Expected | Harness |
|---|------|----------|---------|
| O1 | Owner login with correct password creates session + cookie | 200; `Set-Cookie: __wm_owner_session`; `authenticated:true` | **NEW** (none exists) |
| O2 | Owner login wrong password → 401 | 401 `Incorrect restaurant password` | **NEW** |
| O3 | Owner login missing restaurant_id/password → 400 | 400 | **NEW** |
| O4 | Owner login unknown restaurant → 404 | 404 | **NEW** |
| O5 | Owner login DB unavailable → 503 | 503 (simulate) | **NEW** |
| O6 | Owner session cookie attributes (HttpOnly, SameSite=Strict, Path=/, Secure in prod, Max-Age) | Cookie asserts | **NEW** (model on `auth.test.js` #4) |
| O7 | `/api/host/session` returns current owner session or 401 | 200 with `restaurant_id`; 401 when none | **NEW** |
| O8 | Owner logout revokes session + clears cookie | Revoked; `Set-Cookie` Max-Age=0 | **NEW** |
| O9 | Host queue read requires owner session bound to same restaurant | 401 no session; 403 wrong restaurant; 200 owner's own | **NEW** (`getOwnerSession` binding) |
| O10 | Host actions (seat/remove/toggle) require owner session + restaurant binding | 401/403 violations; 200 valid | **NEW** |
| O11 | Legacy SHA-256 owner password verifies + rehashes to bcrypt | verify true; stored hash becomes `$2*` | **NEW** (model on founder migration) |
| O12 | Rate limiting on `/api/host/verify-password` | 429 after 15/min per IP | **NEW** |

### 7A.3 Founder (Phase 6B.2; covered by `auth.test.js` + `VERIFICATION_REPORT.md`)
| # | Test | Expected | Harness |
|---|------|----------|---------|
| F1 | Valid founder login creates server-side session (8h TTL, hashed id, no plaintext) | `auth.test.js` #1 |
| F2 | Invalid founder password rejected | `auth.test.js` #2 |
| F3 | Missing `FOUNDER_PASSWORD` fails closed | `auth.test.js` #3 |
| F4 | Founder cookie attributes | `auth.test.js` #4 |
| F5 | Valid founder session accepted | `auth.test.js` #5 |
| F6 | Missing/invalid/expired/idle-expired session → 401 | `auth.test.js` #6–#9 |
| F7 | Logout revokes; revoked session not reusable | `auth.test.js` #10–#11 |
| F8 | Password change invalidates all founder sessions + rotates hash | `auth.test.js` #12 |
| F9 | Legacy SHA-256 founder hash migrates to bcrypt | `auth.test.js` #13 |
| F10 | Hardcoded master password rejected | `auth.test.js` #14 |
| F11 | Founder endpoints reject X-Founder-Password-only (cookie required) | `auth.test.js` #15 |
| F12 | Unauthenticated founder export/action → 401 | `auth.test.js` #16 |
| F13 | CSRF rejects invalid origin; passes same-origin | `auth.test.js` #17 |
| F14 | No plaintext password in session record; founder hash is bcrypt | `auth.test.js` #18–#19 |
| F15 | Founder dashboard ops work with authenticated session | `auth.test.js` #20 |
| F16 | Founder CRUD: add/list/update/toggle/delete restaurant (live, per `VERIFICATION_REPORT.md`) | 41/41 live assertions | `VERIFICATION_REPORT.md` harness (re-run against staging only) |

**7A exit criteria:** All automated (offline) checks PASS; FAIL/BLOCKED from Phase 5C re-derivation are either fixed or tracked as known issues with owner; no new regressions introduced vs. baseline.

---

## 9. Phase 7B — Browser & Responsive Testing Plan

### 7B.1 Target browsers & viewports
| Browser | Viewport (px) | Notes |
|---------|---------------|-------|
| Chrome | 375 × 667 (mobile) | Primary mobile |
| Chrome | 768 × 1024 (tablet) | |
| Chrome | 1440 × 900 (desktop) | Primary desktop |
| Safari | 375 × 667 | Mobile (iOS Safari) |
| Safari | 1440 × 900 | Desktop (macOS Safari) |

### 7B.2 Requirements
1. **Stable isolated test server:** Run `server.py` (port 8080, SQLite `waitmate.db`) or serve `api/[...path].js` locally via Vercel dev CLI on a fixed localhost port, with a seeded `waitmate.db` and deterministic test data (`zz-test-*` / seed restaurants). Must not depend on network/Firestore for UI tests where possible; stub outbound API where real backend is unavailable.
2. **CDP (Chrome DevTools Protocol):** Drive Chrome/Safari (or Chromium-based Safari alternative) via CDP to set viewport, navigate, capture screenshots, and assert DOM/state per viewport. Requires a CDP client (Playwright/Puppeteer) — **not installed; `npm install` is forbidden by STRICT.**
3. **Isolation:** Each test starts from a fresh DB/seed state; no cross-test state leakage; no production URLs; no `vercel.app` access.

### 7B.3 Test cases (per browser × viewport)
| Area | Cases |
|------|-------|
| Layout | No horizontal scroll at 375px; hero + 3 area chips fit one screen; no overlap at 768/1440. |
| Navigation | Role tabs / "Open Host Stand" / founder entry (`?founder=1`) render and switch interfaces at each viewport. |
| Customer flow | Landing → directory → join modal → ticket pass renders at 375/768/1440; buttons ("I've arrived", "I'm running late") visible and tappable. |
| Host stand | Owner login, host queue table, seat/remove/toggle actions at each viewport. |
| Founder | Founder login, restaurant table, add/edit/delete, queue/reviews at each viewport. |
| Pass/modal | Ticket modal open/close, share view, rejoin screen at mobile width. |
| Performance | First-paint / time-to-usable per viewport (coordinate with 7C). |
| Accessibility spot checks | Contrast, focus order, tap-target size at 375px (overlap with 7D). |

### 7B.4 Execution model (when tooling approved)
- Write a CDP-based script (Playwright/Puppeteer) parameterized by browser × viewport.
- Capture screenshot + DOM snapshot per case; diff against baseline.
- Run against localhost test server only; never against `waitmate-weld.vercel.app` or the preview.

**7B blocker:** No browser automation tool installed and `npm install` prohibited → 7B is a documented plan ready to execute once tooling is approved; manual browser checks can proceed in the meantime.

---

## 10. Phase 7C — Performance, Concurrency, Firestore Failure & Recovery

### 7C.1 Separation: mocked vs. staged measurements
| | Mocked (local, this env) | Staged (separate env, NOT production) |
|---|--------------------------|---------------------------------------|
| Data store | In-memory stubs (`auth.test.js`, `token_auth.test.js`), SQLite temp DB (`test_verify_password_firestore_down.py`) | Staging Firestore project + staging `server.py` DB |
| Network | None / localhost | Staging API endpoint only |
| Purpose | Deterministic, repeatable, no creds | Real-world latency, cold/warm, Vercel function behavior |
| Production? | Never | Never — production is explicitly excluded |

### 7C.2 Performance tests
| # | Test | Measurement | Harness |
|---|------|-------------|---------|
| P1 | `GET /api/restaurants` cold/warm response time | ms (cold, warm, p95 over N runs) | Local `server.py` or API handler |
| P2 | `GET /api/restaurants/:id` (was 504, now 200 via `sendPublic`) | 200 OK, ~ms | Local handler |
| P3 | Customer page time-to-usable (splash + `/api/restaurants`) | ms | `spa_test.js` timing + local server |
| P4 | Join queue latency | ms | `backend.test.js` / `token_auth.test.js` |
| P5 | Asset load (HTML, `app.js` ~307KB, `style.css`, `sw.js`, `qrcode.js`) | HTTP time/size | `DEPLOYMENT_REGRESSION_REPORT.md` method (preview only, not prod) |
| P6 | Baseline before/after (regression gate) | delta vs. `PERFORMANCE_AUDIT_REPORT.md` baseline | Local |

### 7C.3 Concurrency tests
| # | Test | Expected | Harness |
|---|------|----------|---------|
| X1 | Optimistic concurrency conflict → 409 on `safeUpdate` | `mockFirestore.conflict()` throws 409 | `token_auth.test.js` mock supports `conflict()` |
| X2 | Repeated Notify does not move active hold (`holdUntil` stable) | `holdUntil` unchanged on second notify | `backend.test.js` #6 |
| X3 | Parallel join tickets for same restaurant | All succeed; queue_count accurate | Extend `backend.test.js` |
| X4 | Session under concurrent validation | No session corruption | Extend `auth.test.js` |

### 7C.4 Firestore failure & recovery tests
| # | Test | Expected | Harness |
|---|------|----------|---------|
| R1 | Host verify-password wrong password with Firestore down → 401, never "Quota exceeded"/500 | `test_verify_password_firestore_down.py` §A |
| R2 | Host verify-password correct password with Firestore down → 200 unlocked | §B |
| R3 | Fresh in-memory cache → no Firestore call at all | §C |
| R4 | Stale (expired) cache → Firestore raises → SQLite fallback → 200 | §D |
| R5 | Env fallback map (`FALLBACK_RESTAURANT_PASSWORDS`) unlocks/rejects offline | §E |
| R6 | Unknown restaurant (Firestore reachable, no doc) → 404 | §F |
| R7 | `api/_firestore.js` `enableMemoryFallback()` → 503 RESOURCE_EXHAUSTED on reads/writes | Handler degrades fast (503/504) not hang | **NEW** (uses existing `enableMemoryFallback`/`isMemoryFallbackActive`) |
| R8 | Founder path under Firestore outage → fast error, no indefinite hang | `fetchWithTimeout` 10s + route 8s guard | **NEW** |

**7C exit criteria:** Mocked suite fully green locally; staged suite run against staging only with documented baselines; no production measurement.

---

## 11. Phase 7D — Accessibility & Usability Audit

### 7D.1 Automated (where tooling allows)
- Color contrast: verify dark-card text pairs meet WCAG AA (4.5:1) / AAA (7:1) vs `#0B0B0B` — `PROGRESS.md` already computes #FFF≈19.7:1, #D1D5DB≈12.9:1, #C6F432≈15.4:1 (all AAA). Automate with axe-core/pa11y if installed.
- No `[YOUR TAGLINE]` / `[]` text placeholders (already PASS in PROGRESS.md — confirm programmatically).
- `defer` on render-blocking scripts (Tailwind, Lucide, qrcode.js) — confirm present in deployed `<head>`.
- `loading="lazy"` + `decoding="async"` + `fetchpriority="low"` on cover images.

### 7D.2 Manual / usability
| Area | Checks |
|------|--------|
| Keyboard | All interactive elements reachable via Tab; visible focus indicators; modal focus trap (founder login, ticket pass, add-restaurant modal). |
| Screen reader | ARIA labels on buttons/modals; role announcements for queue status changes; live region for toasts. |
| Touch targets | ≥44×44px at 375px viewport (join/arrive/late/seat/remove buttons). |
| Reduced motion | `prefers-reduced-motion` honored (landing demo auto-advance pauses). |
| Forms | Labels associated with inputs; error messages announced; password fields masked. |
| Error handling | Toasts/actionable messages (not silent failures); `founderSetQueueView` logs actual error (already added). |
| Language/locale | IST timestamps; Indian phone normalization; no hardcoded English-only assumptions blocking localization. |

### 7D.3 Exit criteria
- Contrast ≥ AA everywhere (AAA on dark cards); no placeholder text; keyboard navigable core flows; modal focus management; errors surfaced, not swallowed.

---

## 12. Summary of Deliverables for Phase 7 Execution

1. Phase 5C fail/blocked re-derivation (run 5 harnesses; produce per-test list).
2. 7A functional regression matrix (customer C1–C18, owner O1–O12, founder F1–F16).
3. 7B browser/responsive plan (Chrome/Safari × 375/768/1440; requires test server + CDP).
4. 7C performance/concurrency/failure tests (mocked local + staged; separated; never production).
5. 7D accessibility/usability audit (contrast, keyboard, screen reader, touch targets).
6. Reusable harness list, rebuild list, environment dependencies, expected test data, risks/blockers, execution order (all above).

**No source files, server.py, production resources, dependencies, commits, pushes, or deploys were touched in preparing this blueprint.** Execution is the next phase, contingent on resolving blockers R1–R8 (notably tooling approval for 7B and Firestore access for `backend.test.js`).
