# WaitMate — Progress Tracker

## Verification Facts (from real file inspection, 2026-11-29)

### Search results — which exist, with file:line
| Symbol | File:Line | Status |
|--------|-----------|--------|
| `openShareView` | app.js:1214 | done |
| `closeShareView` | app.js:1256 | done |
| `#shareView` | index.html:1300 | done |
| `handleQueueAction409` | app.js:3878 | done |
| `ticketRequestId` | app.js:461 | done |
| `pollBackoffMs` | app.js:462 | done |
| `clearCurrentTicket` | app.js:3586 | done |
| `fetchWithTimeout` | app.js:2093, api/_firestore.js:26 | done |
| `renderListError` | app.js:2155 | done |
| `wm-status--expired` | style.css:178, 260 | done |
| `wm-card--dark` | style.css:158 | done |
| `graceUntil` | app.js | removed — replaced by `hold_remaining_ms` + `performance.now()` countdown | done |
| `dinerConfirmSeatedAction` | dist/app.js:4034 only (NOT in app.js source) | unverified — source/dist mismatch |
| `"?? 10"` (`?? estimated_wait_mins ?? 10`) | api/[...path].js:1202, 1256, 1257, 1368 | done |
| Offline join fallback `':15'` | NOT FOUND anywhere | not done |
| sw.js cache version | sw.js:1,3 = `waitmate-v20261129-screen3-frontend-v74` | done (v73 → v74 bumped) |

### Fixes applied (this session)
- app.js `dinerArrivedAction`: 409 conflict now refetches the ticket and skips the re-send only when the server's `has_arrived` is true; on ultimate failure the optimistic arrival UI is rolled back via `rollbackArrivalOptimisticUI()`. Wrapped the transmit block in try/finally so `window.__arriveInFlight` is always reset (6 return statements: no-ticket guard, in-flight guard, 409 already-arrived, 409 retry done, 401, 400).
- app.js `fetchTicketStatus` 401: captures venue id + ticket data before `clearCurrentTicket()` (single clear; polling stops via `clearCurrentTicket`), shows "We can't verify this ticket on this device. Rejoin the queue." (one toast only), `showRejoinScreen()` no longer clears/toasts; `joinFreshQueue()` rejoins the ticket's venue via `btnJoinFreshQueue.dataset.venueId`.
- app.js host stand: reliability fallback is now `null` (shown as "New" / "—"), `estimated_wait_mins` default is `null` (shown as "—"); KPIs guarded against null.
- app.js/index.html screen 3: removed "I'm at the Entrance" (index.html:1159) and "Need +5 Mins" (index.html:1222); removed `graceUntil` and its "Grace (+5m)" countdown; `hold_remaining_ms` + `performance.now()` countdown remains.
- sw.js: notificationclick handles "arrived" → POST /api/queue/action action=arrived and "late" → action=delay, with x-access-token from notification data (never in URL); "dismiss" is a safe no-op; cache version bumped to v74.

### Git status
Branch: main, up to date with origin/main.
Modified (9): api/[...path].js, api/_firestore.js, app.js, dist/app.js, dist/index.html, dist/style.css, index.html, style.css, sw.js
Untracked: api/_history.js, firestore.rules, images/, ml/

### Build
`npm run build` → **WaitMate build OK** (all files pass `node --check`)
Old commit a7015ea:`api/[...path].js` → valid. Current file → valid.

### Source/dist mismatch (Task 1) — RESOLVED (findings only, no changes)
- `vercel.json` buildCommand copies root source files (`index.html style.css app.js sw.js qrcode.js manifest.json logo.* favicon.svg`) to `public/`; `outputDirectory` is `public`.
- **dist/ is NOT served in production.** Only root source files are deployed. `dist/app.js` is a stale copy not used by the build or deployment pipeline.
- `dist/` directory preserved (not deleted) per instructions.

### recomputeQueueAggregates (Task 2) — REMOVED
- `recomputeQueueAggregates` was defined at `api/[...path].js:733` as a standalone function.
- Functionally **identical** to `updateRestaurantAggregates` (line 679) — same body, same logic.
- **Zero references** outside its own definition (confirmed via grep across all non-node_modules files).
- **Removed** the unused function (lines 733-748). `updateRestaurantAggregates` and all 8 of its call sites are untouched.

### "sample" / "New" labels (reliability)
- `verdict: "New"` at api/[...path].js:2020 (in `reliabilityFallback()`).
- `result.state === "New"` references at api/[...path].js:703, 704, 711 (in `recomputeReliabilityScore`).
- `isSample: false` at api/[...path].js:2020.
- "Seeded N sample reviews" log at api/[...path].js:2010.
- String "sample" NOT found as a standalone label anywhere.

---

## Phase Status

| Phase | Item | Status | Notes |
|-------|------|--------|-------|
| Phase 1 | Server hold rules | done | hold_active regardless of status; hold_remaining_ms; expired_at on all expiry paths; notify sets holdUntil only when no active hold; double-notify protected; reinstate clears holdUntil+hold_used |
| Phase 1 | Reliability formula | done | reliabilityFallback() + recomputeReliabilityScore() + reliabilityFromRestaurant(); "New" verdict for null score |
| Phase 1 | Host queue endpoint | done | hold-expiry loop + safeUpdate precondition; expired excluded from counts/ranks/wait; 60-min/20/newest-first expired_queue; tokens stripped |
| Phase 2 | Landing page | done | index.html/style.css rewritten (hero, demo, problem, solve-it, steps, FAQ, footer) |
| Phase 3 | Screen 1 | unverified | Need to confirm in app.js |
| Phase 3 | Screen 2 | unverified | Need to confirm in app.js |
| Phase 3 | Screen 3a | not done | Expired section with Reinstate button from expired_queue; hold countdown column; "No number" + WhatsApp disabled |
| Phase 3 | Screen 3b | unverified | Need to confirm in app.js |
| Phase 3 | Screen 3c | unverified | Need to confirm in app.js |
| Phase 3 | Screen 4 | unverified | Need to confirm in app.js |
| Phase 4 | Part A (founder view) | done (per prior report) | Needs re-verification against real files |
| Phase 4 | Part B (owner host stand) | done (per prior report) | Needs re-verification against real files |
| Phase 4 | Part C | not done | Blocked on screen 3a; depends on backend hold/expiry (done) |
| Phase 5 | Items 1-10 | unverified | Need to confirm against real files |

---

## Pending Corrections from Prior Reports
1. sw.js cache version is **v73**, not v72.
2. Frontend files (app.js, index.html, style.css, dist/*) ARE heavily modified — the front end HAS been touched.
3. `dinerConfirmSeatedAction` exists only in dist/app.js, not in app.js source — source/dist mismatch confirmed. `dist/` is NOT served by Vercel (vercel.json copies root source to `public/`). No action needed on dist.
4. `recomputeQueueAggregates` **removed** (was dead code, byte-identical to `updateRestaurantAggregates`).
5. Offline join fallback `':15'` not found anywhere.

---

*Read at the start of every future task. Update at the end.*
