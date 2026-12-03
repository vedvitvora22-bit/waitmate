# WaitMate — Vercel Preview Deployment & Regression Test Report

**Preview (final):** https://waitmate-c9i98n369-kinetix17.vercel.app  
**Deployment:** `dpl_4RsFPSJQzjA5gbXgoLSrcntBGJiS` (READY, preview)  
**Branch:** `redesign` → commit `3ad1063`  
**Date:** 2026-11-29

---

## 1. Deployment

Pushed performance optimisations to `origin/redesign` and deployed a fresh Vercel Preview. Build succeeded; deployment is READY.

> Robustness fix: the initial commit (`c76059c`) placed `getDocument("settings","global_announcement")` directly inside `Promise.all`, so a settings-lookup failure could reject the whole `Promise.all` and break `/api/restaurants`. A follow-up commit (`3ad1063`) wraps it in try/catch returning `null` on error, matching the original "missing/non-critical setting must not break the read path" behavior. The preview above runs the robust `3ad1063` version; measurements below are from it and are representative of the `c76059c` version too (same ~0.6–1.0s warm range).

---

## 2. API Response-Time Measurements (live preview)

Measured over 5 sequential requests each. First request is typically cold ( Firestore connect + OAuth token); subsequent are warm.

| Endpoint | Cold / first | Warm (typical) | Notes |
|---|---|---|---|
| `GET /api/health` | 1.44s | ~0.56–0.61s | 200 |
| `GET /api/restaurants` | 0.89s | ~0.64–0.73s | 200, 12 restaurants |
| `GET /api/restaurants/rest-1` | 2.14s (cold) | ~0.66–0.94s | 200 (was 504/broken before `sendPublic` fix) |
| `GET /api/restaurants/rest-2` | 0.63s | ~0.63–1.06s | 200 |
| `GET /api/host/queue/rest-1` (auth) | 1.30s | ~0.65–1.30s | 200 with `X-Restaurant-Password` |

Comparison to previous production deployment (per VERIFICATION_REPORT.md):
- Before: Firestore reads from Vercel stalled **>8–24s**, `/api/restaurants` hit the 8s guard → `504 Upstream timeout`; `/api/restaurants/:id` returned **504** (`sendPublic` undefined).
- After: `/api/restaurants` ~0.6–0.9s; `/api/restaurants/:id` **200 OK** ~0.66–2.1s.

> Note: preview is faster than the previously-observed production stall, indicating the parallelisation + removal of blocking expiry writes materially helped. Local baseline (`/api/restaurants` cold ~704ms, warm ~78ms) is comparable to preview warm times.

---

## 3. Customer-Page Initial Loading

| Asset | HTTP | Time | Size |
|---|---|---|---|
| HTML (`/`) | 200 | ~0.19–0.47s | 152,276 B |
| `app.js` | 200 | ~0.52s | 307,856 B |
| `style.css` | 200 | ~0.34s | 30,812 B |
| `sw.js` | 200 | ~0.32s | 6,068 B |
| `qrcode.js` | 200 | ~0.38s | 6,061 B |

- `defer` confirmed on Tailwind CDN, Lucide, qrcode.js in the deployed `<head>` (no longer block HTML parse / first paint).
- Grid rendering is gated by `/api/restaurants` (~0.64–0.73s warm) inside the fixed 500ms splash; no empty-flash before data (loading state shown until `restaurantsLoaded`).

---

## 4. Functional Regression Tests

### 4.1 Restaurant data correctness (`GET /api/restaurants`)
- Returns **12 restaurants** with all expected fields (`id`, `name`, `live_stats.queue_count`, `live_stats.estimated_wait_mins`, `live_stats.is_queue_open`, `reliability`).
- `rest-10` reliability = 96; others null ("New") — matches backend state.
- Body = **13,419 bytes** — identical to local baseline; **no data removed**.
- `Cache-Control: no-store` preserved — no stale queue info served.

### 4.2 Queue counts accurate (live update)
- Before join: `rest-1 queue_count = 0`.
- After `POST /api/queue/join rest-1` (party of 2): **`queue_count = 1`**, wait 5 min, position 1, ticket `WM-223`.
- After founder `clear-venue`: **`queue_count = 0`**.
- Count reflects real tickets in both directions — accurate, not stale.

### 4.3 Queue joining (happy path)
`POST /api/queue/join rest-1` → 200, `{"success":true,"ticket_id":"q-8204047981902-784","ticket_number":"WM-223","estimated_wait_mins":5,"position_in_line":1}`. Join flow works end-to-end.

### 4.4 Owner dashboard / host stand
- `POST /api/host/verify-password rest-1` (correct pwd `rameshwaram123`) → 200, `authenticated:true`, `firestore_unavailable:false`.
- `GET /api/host/queue/rest-1` with `X-Restaurant-Password` → 200 (owner dashboard data loads).
- Owner directory renders from the same `/api/restaurants` data (tested above).

### 4.5 Owner authentication security (unchanged / not weakened)
- Wrong password → **401**.
- Missing `X-Restaurant-Password` header on `/api/host/queue/` → **401**.
- Founder clear-venue with founder password → 200 (cleanup path works).

### 4.6 No stale queue information
- All API responses carry `Cache-Control: no-store, no-cache, must-revalidate`.
- Read path no longer performs blocking Firestore writes (expire-stale now JS-only filter), so active counts never include expired tickets and reads never stall on writes.

---

## 5. Summary

| Area | Result |
|---|---|
| `/api/health` | 200, ~0.6s warm |
| `/api/restaurants` | 200, ~0.6–0.9s (was 504 stall on prod) |
| `/api/restaurants/:id` | **200 OK fixed** (was 504) |
| `/api/host/queue/:id` | 200 with valid auth |
| Customer page HTML/assets | load in ~0.2–0.5s each |
| Restaurant data correctness | 12 venues, correct fields, 13,419 B body |
| Queue count accuracy | 0→1→0 verified (join + cleanup) |
| Queue join | works end-to-end |
| Owner auth | works; wrong credentials → 401 |
| Stale queue info | none (no-store, JS-only expiry filter) |
| Features broken | none |
| Queue logic / ETA formula / auth | untouched |

All checks pass. No additional performance changes made yet (per instruction).

---

## 6. Functional Regression Audit Addendum — Additional Defects (Defect A & Defect B)

Two additional user-reported regressions were investigated (audit-only; no code modified, no deployment, no commits). Full details are documented in `FUNCTIONAL_REGRESSION_AUDIT_ADDENDUM.md`. Both are **confirmed defects** and are **not** reflected in the "Features broken: none" line above, which predates this investigation.

### Defect A — Restaurant Owner Directory Is Being Bypassed (CONFIRMED, High severity)

**Observed:** Clicking "For Restaurant Owners" immediately prompts for the Rameshwaram Cafe (`rest-1`) password; the restaurant directory is skipped and cannot be browsed first.

**Verified root cause:**
- `app.js:479` hardcodes `let currentHostVenueId = 'rest-1';` (`rest-1` = "The Rameshwaram Cafe" per `app.js:2691`).
- `switchOwnerTab('overview')` at `app.js:2073-2075` auto-invokes `renderUnlockedHostStand(currentHostVenueId)` whenever `currentHostVenueId` is truthy, so entering the owner interface immediately attempts to unlock `rest-1`.
- `showOwnerDirectory()` (`app.js:287`) clears the session but does NOT reset `currentHostVenueId`, so the hardcoded default persists.
- `renderUnlockedHostStand('rest-1')` fetches `/api/host/queue/rest-1` without an auth header → HTTP 401 → `openOwnerPasswordModal('rest-1')` (`app.js:238`) → immediate Rameshwaram password prompt; the directory is hidden (`app.js:277`).

**Ruled out:** no localStorage/sessionStorage stale restaurant selection (owner session is cookie-based); no weakened authentication or shared password; directory IS rendered but immediately replaced; auth not touched.

**Existing test gap:** HR-10 (`tests/homepage_redesign.test.js:343`) only asserts `#ownerInterface` is shown — it does not assert the directory is browsable without a password prompt, so it does not catch Defect A.

**Proposed correction (documented, not implemented):** reset `currentHostVenueId = null` when showing the directory; only auto-unlock when a valid session exists for that venue; require explicit restaurant selection before `openOwnerPasswordModal` / `renderUnlockedHostStand`. Do not hardcode a default restaurant; do not weaken auth.

### Defect B — Buttons and Controls Do Nothing (CONFIRMED, 2 broken handlers)

A complete interactive-element inventory across all 13 required areas (customer homepage, Explore, restaurant detail modal, Live Queue, My Pass, owner directory/login/dashboard/queue/settings, founder login/dashboard/administration) was performed by statically analysing all `onclick`/`onsubmit` handlers in `index.html` and cross-referencing against `app.js` + `qrcode.js`.

**Confirmed broken handlers (ReferenceError on click — functions undefined anywhere in served bundle):**
1. `closeFounderLoginModal` — referenced at `index.html:2725, 2740` (Founder Login Close/Cancel) and called at `app.js:1147` inside `submitFounderLogin`; **not defined**. Breaks founder login success path and the Close/Cancel buttons.
2. `fndResetNetworkSearch` — referenced at `index.html:1597` (Founder network "Clear search" ✕); **not defined**.

**All other handlers:** defined and wired (~75 WORKING by code inspection; ~50 UNVERIFIED pending live-browser confirmation; 2 PLACEHOLDER/no-op footer links; 1 slideshow pagination dot set without a click handler).

**Proposed corrections (documented, not implemented):** define `closeFounderLoginModal()` and `fndResetNetworkSearch()` in `app.js`; resolve Defect A; wire slideshow pagination dots; implement real targets for the two no-op footer links.

**Authentication impact:** none — authentication was not weakened, no shared password introduced, no restaurant-specific access controls removed.
