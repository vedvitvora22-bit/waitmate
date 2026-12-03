# WaitMate — Customer Page Performance Audit & Optimisation Report

**Scope:** Customer (discovery/directory) page loading experience on the Vercel Preview (commit 1bb98f8).  
**Method:** Code audit + local baseline measurement of the real API handler (`api/[...path].js`) against Firestore (`waitmate-live`), before and after changes. `npm run build` (`node --check` on all entry points) passes.

---

## 1. Bottlenecks identified (Phase 1 — Diagnose)

### Backend — `GET /api/restaurants` (`api/[...path].js:1120`)
This is the single call that gates the customer directory becoming usable (the page shows a spinner until it resolves).

1. **Blocking Firestore WRITES on a read path.** `expireStaleUnarrivedTickets()` ran on every `/api/restaurants` load: for each stale ticket it did `safeUpdate` (read + optimistic-commit with precondition) and then `updateRestaurantAggregates` per affected restaurant (another `fetchQueueEntries` + `getRawRestaurant` + `commitWrites`). A read endpoint performing multiple sequential writes is exactly what made founder reads stall >8–24s on Vercel (already fixed on `/api/founder/queues` in VERIFICATION_REPORT.md; the same bug remained on `/api/restaurants`).
2. **Sequential independent fetches.** `ensureRestaurants()`, `fetchQueueEntries()`, and `getDocument("settings","global_announcement")` were awaited one after another even though none depends on the others.
3. **`sendPublic` undefined.** `GET /api/restaurants/:id` (used by the join modal to refresh live stats) referenced an undefined function → `ReferenceError` → 504 on every single-restaurant fetch (confirmed locally).

### Frontend — `app.js` / `index.html`
4. **Render-blocking external scripts in `<head>`**: Tailwind CDN, Lucide icons, and qrcode.js were blocking `<script>` tags (no `defer`), blocking HTML parse / first paint.
5. **Sequential pre-load data fetches.** `DOMContentLoaded` awaited `loadRestaurants()`, then `loadActivePassData()`, then `preloadVenueReviews()` one after another (`app.js:981`).
6. **Image loading.** Restaurant cover images (external `images.unsplash.com` URLs) used `loading="lazy"` but no `decoding`/`fetchpriority` hints.

### Baseline measurements (local, real Firestore)
| Endpoint | Cold | Warm (cached) |
|---|---|---|
| `GET /api/restaurants` | ~704 ms | ~78 ms |
| `GET /api/restaurants/rest-1` | 504 (broken) | — |
| Response body | 13,419 bytes (12 restaurants) | — |

Time-to-usable ≈ fixed 500 ms splash + `/api/restaurants` time (grid renders inside `loadRestaurants`).

---

## 2. Optimisations implemented (Phase 2)

### `api/[...path].js`
- Removed `expireStaleUnarrivedTickets()` writes from the `GET /api/restaurants` read path. Stale unarrived tickets are now filtered out in JavaScript only (`.filter(e => !isStaleUnarrivedTicket(e))`), so a read never stalls on Firestore writes. Active-count correctness is preserved because `getLiveStats` / `computePrototypeRestaurantMetrics` count only active statuses. This mirrors the already-verified fix applied to `/api/founder/queues`.
- Parallelised the three independent top-level fetches with `Promise.all([ensureRestaurants(), fetchQueueEntries(), getDocument("settings","global_announcement")])`.
- Defined `sendPublic` (delegates to `send`, keeping `Cache-Control: no-store` so queue info is never served stale), fixing the 504 on `GET /api/restaurants/:id`.

### `app.js`
- Parallelised the independent post-restaurant data loads: after `loadRestaurants()`, `loadActivePassData()` and `preloadVenueReviews()` now run via `Promise.all` instead of sequential `await`s.
- Added `decoding="async"` and `fetchpriority="low"` to restaurant cover images (they are below-the-fold, lazy-loaded images).

### `index.html`
- Added `defer` to the three render-blocking external scripts in `<head>`: Tailwind CDN, Lucide icons, qrcode.js. The inline `tailwind.config` still runs first (document order preserved); critical fallback CSS keeps the layout from breaking on first paint.

### Constraints respected
- No features removed; no queue logic / ETA formula / queue calculations changed.
- Firebase/Firestore retained; no simulated data introduced.
- Owner authentication/security untouched (no auth or password logic modified).
- `/api/restaurants` still sends `no-store` — no stale queue info is cached by browsers/proxies.

---

## 3. Before-and-after measurements

| Endpoint | Before | After | Change |
|---|---|---|---|
| `GET /api/restaurants` cold | ~704 ms | ~541 ms | −23% |
| `GET /api/restaurants` warm | ~78 ms | ~59 ms | −24% |
| `GET /api/restaurants/:id` (rest-1) | 504 (broken) | 200 OK, ~55 ms | fixed |
| Response body size | 13,419 B | 13,419 B | unchanged (no data removed) |

Estimated customer page time-to-usable (500 ms splash + API):
- Warm: ~578 ms → ~559 ms
- Cold: ~1.2 s → ~1.04 s

**Note:** These are local measurements where Firestore is fast. On the actual Vercel Preview, Firestore reads from the function runtime stall (>8–24 s observed), so removing the blocking writes from the read path is the larger real-world win there; the local numbers understate the production benefit.

---

## 4. Files modified
- `api/[...path].js` — `GET /api/restaurants` read path (parallel fetches, JS-only expiry filter, no writes); added `sendPublic`.
- `app.js` — `DOMContentLoaded` data pre-load parallelisation; image `decoding`/`fetchpriority` hints.
- `index.html` — `defer` on Tailwind CDN, Lucide, qrcode.js scripts.

---

## 5. Remaining performance issues
- Restaurant cover images are served from `images.unsplash.com` (external origin, no same-origin/CDN edge). They are lazy-loaded but still cross-origin requests; self-hosting or a dedicated image CDN would further reduce cover-image load time.
- Tailwind CSS and Lucide remain external CDN scripts (now deferred; first paint no longer blocked by them).
- Single monolithic `app.js` (~307 KB) with no code splitting; acceptable for this SPA but limits granular caching.
- `/api/restaurants` sends `Cache-Control: no-store` (correct for queue freshness); repeat loads rely on the 15 s server-side `listCollection` cache rather than browser caching — intentional, avoids stale queue data.
- `dataPromise` is fire-and-forget (never awaited), so its parallelisation settles background work sooner but is not on the critical render path.

---

## 6. Functional Regression Audit Addendum — Additional Defects (Defect A & Defect B)

Two additional user-reported regressions were investigated (audit-only; no code modified, no deployment, no commits). Full details are documented in `FUNCTIONAL_REGRESSION_AUDIT_ADDENDUM.md`. Both are **confirmed defects**.

### Defect A — Restaurant Owner Directory Is Being Bypassed (CONFIRMED, High severity)

**Observed:** Clicking "For Restaurant Owners" immediately prompts for the Rameshwaram Cafe (`rest-1`) password; the restaurant directory is skipped and cannot be browsed first.

**Verified root cause:**
- `app.js:479` hardcodes `let currentHostVenueId = 'rest-1';` (`rest-1` = "The Rameshwaram Cafe" per `app.js:2691`).
- `switchOwnerTab('overview')` at `app.js:2073-2075` auto-invokes `renderUnlockedHostStand(currentHostVenueId)` whenever `currentHostVenueId` is truthy.
- `showOwnerDirectory()` (`app.js:287`) clears the session but does NOT reset `currentHostVenueId`.
- `renderUnlockedHostStand('rest-1')` fetches `/api/host/queue/rest-1` without an auth header → HTTP 401 → `openOwnerPasswordModal('rest-1')` (`app.js:238`) → immediate Rameshwaram password prompt; directory hidden (`app.js:277`).

**Ruled out:** no localStorage/sessionStorage stale restaurant selection; no weakened authentication or shared password; directory IS rendered but immediately replaced; auth not touched.

**Proposed correction (documented, not implemented):** reset `currentHostVenueId = null` when showing the directory; only auto-unlock when a valid session exists for that venue; require explicit restaurant selection before unlock/login. Do not hardcode a default restaurant; do not weaken auth.

### Defect B — Buttons and Controls Do Nothing (CONFIRMED, 2 broken handlers)

A complete interactive-element inventory across all 13 required areas was performed by statically analysing all `onclick`/`onsubmit` handlers in `index.html` and cross-referencing against `app.js` + `qrcode.js`.

**Confirmed broken handlers (ReferenceError on click — functions undefined anywhere in served bundle):**
1. `closeFounderLoginModal` — referenced at `index.html:2725, 2740` (Founder Login Close/Cancel) and called at `app.js:1147` inside `submitFounderLogin`; **not defined**. Breaks founder login success path and Close/Cancel buttons.
2. `fndResetNetworkSearch` — referenced at `index.html:1597` (Founder network "Clear search" ✕); **not defined**.

**All other handlers:** defined and wired (~75 WORKING by code inspection; ~50 UNVERIFIED pending live-browser confirmation; 2 PLACEHOLDER/no-op footer links; 1 slideshow pagination dot set without a click handler).

**Proposed corrections (documented, not implemented):** define `closeFounderLoginModal()` and `fndResetNetworkSearch()` in `app.js`; resolve Defect A; wire slideshow pagination dots; implement real targets for the two no-op footer links.

**Authentication impact:** none — authentication was not weakened, no shared password introduced, no restaurant-specific access controls removed.
