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
| `"?? 10"` (`?? estimated_wait_mins ?? 10`) | api/[...path].js | removed — replaced with `?? null`; no `?? 10` anywhere | done |
| Offline join fallback `':15'` | NOT FOUND anywhere | not done |
| sw.js cache version | sw.js:1,3 = `waitmate-v20261129-screen3-frontend-v74` | done (v73 → v74 bumped) |

### Fixes applied (this session)
- app.js updateTicketUI: rewrote button logic to match spec — waiting/table-not-called → "I've arrived" only; table-called (hold_active) & not arrived → both buttons; late-already-used & not arrived → "I've arrived" only + "Extension used" note; arrived → no buttons + "You're checked in" note; expired/cancelled/no_show → no buttons (rejoin state). "I'm running late" never shows after arrival. Added btnLateAction, extensionUsedNote, checkedInNote elements in index.html:1266+.
- app.js: "Due now" now shows whenever `estimated_remaining_mins <= 0` (was `=== 0` only) — lines 3423, 3440 fixed.
- app.js `dinerArrivedAction`: 409 conflict now refetches the ticket and skips the re-send only when the server's `has_arrived` is true; on ultimate failure the optimistic arrival UI is rolled back via `rollbackArrivalOptimisticUI()`. Wrapped the transmit block in try/finally so `window.__arriveInFlight` is always reset (6 return statements: no-ticket guard, in-flight guard, 409 already-arrived, 409 retry done, 401, 400).
- app.js `fetchTicketStatus` 401: captures venue id + ticket data before `clearCurrentTicket()` (single clear; polling stops via `clearCurrentTicket`), shows "We can't verify this ticket on this device. Rejoin the queue." (one toast only), `showRejoinScreen()` no longer clears/toasts; `joinFreshQueue()` rejoins the ticket's venue via `btnJoinFreshQueue.dataset.venueId`.
- app.js host stand: reliability fallback is now `null` (shown as "New" / "—"), `estimated_wait_mins` default is `null` (shown as "—"); KPIs guarded against null.
- app.js/index.html screen 3: removed "I'm at the Entrance" (index.html:1159) and "Need +5 Mins" (index.html:1222); removed `graceUntil` and its "Grace (+5m)" countdown; `hold_remaining_ms` + `performance.now()` countdown remains.
- sw.js: notificationclick handles "arrived" → POST /api/queue/action action=arrived and "late" → action=delay, with x-access-token from notification data (never in URL); "dismiss" is a safe no-op; cache version bumped to v74; shows result notification "Updated" / "Couldn't update. Open WaitMate" on ok / 401 / 409 / network failure.
- app.js `updateTicketUI`: pass renders exactly two buttons — "I've Arrived at the Venue" (not arrived) and "I'm running late (+5 min)" (arrived), in waiting/notified/delayed/arrived states; removed leftover "+5m Grace" (index.html:1158) and "Extend Hold" (index.html:1077) buttons.
- app.js `openTicketModal` + `visibilitychange`: refetches the ticket when the pass modal opens and when the tab becomes visible (app.js:3566, app.js:3588).

### Still-pending items resolved (this session)
- tests/backend.test.js — already present; uses `zz-test-` prefixed data (REST_ID `zz-test-waitmate-backend`, `zz-test-device-...`), deletes everything it creates in a `finally` block (runs even on failure), and reports PASS/FAIL from actually-run assertions without pre-claiming anything passed.
- 41,385-line commit: `fb42896` "Redesign WIP: phases 1-5 in progress (preview only)" — 31 files, 41,385 insertions / 2,502 deletions. Main files: app.js (1,923), index.html (1,198), style.css (297), api/[...path].js (236), api/_firestore.js (121), api/_history.js (185), plus public/ and dist/ build copies, ml/* (eta_model.joblib, preprocessor.joblib, train_model.py, simulate_data.py, simulated_queue_history.json), firestore.rules (67), vercel.json. This was the primary phases 1-5 redesign commit (customer/host/founder views, live queue, reliability, ML data collection, notifications).
- Live ETA calculation: server-side formula only — `getEstimatedWaitMinutes()` at api/[...path].js:899 (manual override clamped 5–60 min, else `base_prep_time * 0.6 * partiesAhead` clamped 5–60; `partiesAhead = queueCount − availableTables`); remaining = promised − elapsed, "Due now" when <= 0 (api/[...path].js:1371–1375). **No live path uses ML**: ml/eta_model.joblib, preprocessor.joblib, train_model.py, verify_model.py exist under ml/ but are offline training/verification only; ml/verify_model.py:124–125 asserts `"eta_model" not in api_content` and `"joblib" not in api_content`; api/[...path].js, server.py, app.js and sw.js never import joblib or call predict().
- api/_history.js: writes one immutable record per terminal ticket (seated/cancelled/no_show/expired) to `queue_history` / `queue_history_test` (doc id `h_<ticket_id>`, idempotent). Fields: ticket_id, restaurant_id, restaurant_name, status, joined/terminal timestamps (ms + IST), actual/promised/estimated_wait_mins, party_size, parties_ahead_at_join, available/total/occupied_tables_at_join, channel, source, day_of_week, hour_of_day, is_weekend, meal_window, outcome_type, is_seated, is_test, created_at. **Stores no PII** — explicitly no phone numbers, no customer names, no tokens; ticket_id/restaurant_id are pseudonymous only.
- firestore.rules: replaced with deny-all — single `match /{document=**} { allow read, write: if false; }`. All data access goes through the /api/* Vercel proxy (service account bypasses rules); rules are defense-in-depth only.

### Git status
Branch: main, up to date with origin/main.
Modified (10): api/[...path].js, api/_firestore.js, app.js, dist/app.js, dist/index.html, dist/style.css, firestore.rules, index.html, style.css, sw.js
Untracked: api/_history.js, images/, ml/, tests/backend.test.js

### Build
`npm run build` → **WaitMate build OK** (all files pass `node --check`)
Old commit a7015ea:`api/[...path].js` → valid. Current file → valid.

### Production deployment (approved) — 2026-11-29
- `npx vercel deploy --prod` → READY (status: ok)
- Production deployment ID: dpl_C3SMwNarrPoRZbFsnRgifjWq5gro
- Production URL: https://waitmate-weld.vercel.app (Production environment)
- Aliased: https://waitmate-weld.vercel.app
- Project: kinetix17/waitmate (org: team_K6Kvwhl60sPQ0NwUaE5l08Ig)
- Verification: HTTP 200 on production URL; WaitMate landing page title confirmed; serves root source `app.js` (no `dist/app.js` reference); Screen 3A markers present (hostQueueTableBody, Expired, reinstate, hold_remaining — 10 matches)
- Build: WaitMate build OK
- ML model NOT integrated; existing ETA formula NOT modified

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

## Phase 5 — UI-only fixes (2026-11-29, not committed/pushed)
| Item | Status | Basis |
|------|--------|-------|
| 1 Footer "For restaurants" link | PASS | index.html:420 calls `openHostStand()` → `switchInterface('owner')` → `showOwnerDirectory()` (app.js:6444-6446, app.js:1408-1414). Small text link, not a button. |
| 2 Taglines | PASS | No "YOUR TAGLINE" matches in index.html or app.js. Hero tagline (index.html:169): "Know before you go." Footer tagline (index.html:419): "Smarter <span style="background:#C6F432;">restaurant queues</span>, happier dining." |
| 3 Square-bracket placeholders | PASS | All `[]` matches in landing section are Tailwind arbitrary values/CSS (`bg-[#0B0B0B]`, `min-h-[100dvh]`, etc.), not text placeholders. No `[]` placeholder text remains. |
| 4 Pass buttons per state | PASS | `updateTicketUI` app.js:3514-3551 matches spec: waiting → "I've arrived" only (3549-3550); hold_active & not arrived → both buttons (3544-3547); hold_used & not arrived → "I've arrived" + "Extension used" (3540-3543); arrived → no buttons + "You're checked in." (3537-3539); expired/cancelled/no_show → no buttons (3535-3536). `isArrived` check precedes `isHoldActive` so "I'm running late" never shows after arrival. HTML: btnArrivedAction (index.html:1266), btnLateAction (index.html:1270), extensionUsedNote (index.html:1274), checkedInNote (index.html:1275). |

## Phase Status
|-------|------|--------|-------|
| Phase 1 | Server hold rules | done, unverified | hold_active regardless of status; hold_remaining_ms; expired_at on all expiry paths; notify sets holdUntil only when no active hold; double-notify protected; reinstate clears holdUntil+hold_used |
| Phase 1 | Reliability formula | done, unverified | reliabilityFallback() + recomputeReliabilityScore() + reliabilityFromRestaurant(); "New" verdict for null score |
| Phase 1 | Host queue endpoint | done, unverified | hold-expiry loop + safeUpdate precondition; expired excluded from counts/ranks/wait; 60-min/20/newest-first expired_queue; tokens stripped |
| Phase 2 | Landing page | done, verified | REBUILT 2026-11-29 (UI-only): hero tagline "Know before you go.", #landingDemo self-contained interactive demo (3 tappable stages, rank/ETA/badge/progress animation, 4s auto-advance until tapped, Pause/Play, prefers-reduced-motion, no API), "Example"-labeled Quoted 10 min / Actual 35 min comparison, 4 FAQs incl. "I'm running late" (+5 min hold once per ticket, expires when hold runs out), footer tagline with lime background highlighter on "restaurant queues" + demo disclaimer. Dark card: #FFF primary / #D1D5DB secondary / #C6F432 ETA — all contrast ≥ 7:1 vs #0B0B0B. No lime text on light; no `[]` placeholders. role tabs / "Open Host Stand" buttons / stats bar / unmeasured claims removed from landing view. Footer "For restaurants" link calls openHostStand() → switchInterface('owner') (index.html:420, app.js:6444). api/, server.py, tests, scoring, Firestore untouched. Build OK. Deployed https://waitmate-weld.vercel.app |
| Phase 3 | Screen 1 | not done | Need to confirm in app.js; not verified by script |
| Phase 3 | Screen 2 | not done | Need to confirm in app.js; not verified by script |
| Phase 3 | Screen 3a | done | Expired section (renderHostSection 'Expired'), Reinstate button -> POST /api/host/action action=reinstate, live hold countdown (tickHostHoldTicker 1s MM:SS, duplicate-interval guard), "No number" indicator, WhatsApp disabled when no phone. FIX: renderUnlockedHostStand now includes expired_queue in hostData (was dropped, section always empty). |
| Phase 3 | Screen 3b | not done | Need to confirm in app.js; not verified by script |
| Phase 3 | Screen 3c | not done | Need to confirm in app.js; not verified by script |
| Phase 3 | Screen 4 | not done | Need to confirm in app.js; not verified by script |
| Phase 4 | Part A (founder view) | done, unverified | Needs re-verification against real files |
| Phase 4 | Part B (owner host stand) | done, unverified | Needs re-verification against real files |
| Phase 4 | Part C | done | Screen 3A implemented + preview + production deployed: https://waitmate-weld.vercel.app |
| Pre-Part C Cleanup | Task 1 source/dist mismatch | done | Root source is source of truth; vercel.json deploys root source; dist/ stale, not served, preserved |
| Pre-Part C Cleanup | Task 2 dead code removal | done | recomputeQueueAggregates already absent; updateRestaurantAggregates intact |
| Pre-Part C Cleanup | Task 3 verification | done | node --check all pass; npm run build OK; backend intact |
| Phase 5 | Items 1-10 | not done | Need to confirm against real files |

---

## Pending Corrections from Prior Reports
1. sw.js cache version is **v73**, not v72.
2. Frontend files (app.js, index.html, style.css, dist/*) ARE heavily modified — the front end HAS been touched.
3. `dinerConfirmSeatedAction` exists only in dist/app.js, not in app.js source — source/dist mismatch confirmed. `dist/` is NOT served by Vercel (vercel.json copies root source to `public/`). No action needed on dist.
4. `recomputeQueueAggregates` **removed** (was dead code, byte-identical to `updateRestaurantAggregates`).
5. Offline join fallback `':15'` not found anywhere.

---

## Later (deferred, out of scope for this UI-only task)
- Backend work: api/, server.py, tests, scoring, Firestore — explicitly not touched in this session.

## Phase 4A — Homepage structure (Hospitality Pulse) — done (2026-11-30)
- Replaced the old `#landingView` landing-page layout in index.html (lines 135–425) with the Hospitality Pulse design: obsidian #0B0B0B canvas, lime #C6F432 accent, white cards.
- Sections implemented: header & navigation (hp-header / hp-nav), hero (hp-hero), Live Restaurant Discovery structure (hp-discovery / hp-grid, static cards — no live data), Trust & Mechanics (hp-trust / hp-mechanics-grid), restaurant partner strip (hp-partners / hp-partner-strip), footer (hp-footer).
- Added `--hp-*` design tokens + responsive homepage CSS to style.css (hp-header, hp-hero, hp-discovery, hp-trust, hp-partners, hp-footer; breakpoints 480/768/1024; light-theme overrides preserving the theme-toggle contract).
- Preserved JS-referenced IDs (`#landingThemeToggle`, `#landingThemeIconSun/Moon`) and call sites (`openCustomerFlow`, `setAreaFilter`, `openHostStand`, `toggleLandingTheme`). Removed `#landingDemo`, `#landingEta`, `#landingGrade` — their app.js accessors guard with `if (!el) return`, so no runtime impact.
- No live filtering / discovery JS (deferred to Phase 4B). Backend, API, scoring, Firestore untouched.
- Build OK (`node --check` all pass).

## Phase 4B — Live Discovery & Shared Functionality — done (2026-11-30)
- Extracted shared filtering engine `getFilteredRestaurants()` in app.js:2366 — returns filtered + sorted restaurant array using existing global state (`currentCity`, `currentArea`, `currentCategory`, `currentSearch`, `openOnly`, `currentSort`, `favorites`). `renderRestaurantsGrid()` now calls `getFilteredRestaurants()`; no duplicated filter/sort logic.
- Implemented homepage discovery rendering in app.js:4308+ — `renderHomepageView()`, `renderHomepageDiscovery(filtered)`, `renderHomepageCard(r)`, `renderHomepageLoading()`, `renderHomepageError()`, `renderHomepageFeatured(filtered)`, `getFeaturedRestaurant(filtered)`. Renders into `#hpRestaurantGrid` (the actual existing grid ID).
- Connected homepage filter controls: `setHomepageAreaFilter(area)`, `applyHomepageFilters()`, `resetHomepageFilters()` — search input, area pills (all/west/south/central), sort select (reliability/wait_asc).
- Featured restaurant selection: deterministic — prefers open queue + reliability score + usable image; falls back to queue-open restaurant, then first in filtered list.
- Queue/reliability actions: Join Queue → `openJoinModal(venueId, 'remote')`; Walk-in → `openJoinModal(venueId, 'walk_in')`; Reliability → `openReliabilityModal(venueId)`; For Restaurants → `openHostStand()`.
- Loading/empty/error states: homepage shows loader while loading, empty state when no matches, error state with retry on API failure.
- Theme integration: homepage theme toggle (`#landingThemeToggle`, `#landingThemeIconSun/Moon`) reuses existing `toggleLandingTheme()` / `syncLandingThemeIcon()` / `wm_landing_theme`. Light theme overrides added for all new HP classes.
- `switchView('landing')` now calls `renderHomepageView()`. `loadRestaurants()` calls `renderHomepageLoading()` at start, `renderHomepageView()` on success, `renderHomepageError()` on failure.
- Customer-directory rendering preserved: `renderRestaurantsGrid()` unchanged except using `getFilteredRestaurants()`. All existing entry points (customer, owner, founder) unaffected.
- Build OK (`node --check` all pass). No backend, API, Firestore, auth, queue, ticket, ETA, or service-worker changes.

## Landing acceptance (reported by code read; this environment cannot render the page)
| # | Criterion | Result | Basis |
|---|-----------|--------|-------|
| 1 | Hero headline, "See live queues" button, 3 area chips fit 375x667 without scrolling | PASS | hero section is min-height 100dvh single screen; max-w-sm mx-auto; no fixed widths |
| 2 | Dark card text-pair contrast (computed from hex values) | PASS | #FFF on #0B0B0B ≈ 19.7:1; #D1D5DB on #0B0B0B ≈ 12.9:1; #C6F432 on #0B0B0B ≈ 15.4:1 — all ≥ 7:1 (AAA) |
| 3 | No horizontal scroll at 375px | PASS | overflow-x-hidden + max-width:100% on html/body; critical fallback CSS in index.html |
| 4 | All 7 sections present (hero, demo, problem, solve-it, how-it-works, FAQ, footer) | PASS | verified by grep of index.html headings/ids |
| 5 | No square-bracket placeholders | PASS | "[YOUR TAGLINE]" removed; remaining brackets are input placeholder attributes / Tailwind arbitrary values |
| 6 | Old landing ids and functions guarded and wired | PASS | landingView, openCustomerFlow, setAreaFilter, toggleCard, toggleFaqItem present in index.html and app.js; app.js accessors guard with `if (!el) return` |

*Read at the start of every future task. Update at the end.*
