# WaitMate — Homepage Product Correction Report

## Summary
Two focused product changes to the WaitMate restaurant-discovery SPA:
1. Sardar Pav Bhaji removed from the Featured restaurant selection (record preserved, still discoverable, queue intact).
2. The customer-facing Live Queue moved to a separate, dedicated page; the homepage remains a clean restaurant discovery experience.

No backend, Firestore schema, security rule, or API contract changes. No new framework or routing dependency introduced.

---

## 1. Why Sardar Pav Bhaji was previously featured

Sardar Pav Bhaji Express Truck (stable id `rest-10`) was never hardcoded as featured. It was surfaced dynamically by `getFeaturedRestaurant()` (app.js), which selects the first restaurant in the filtered list that has an open queue, a reliability score, and a usable image; falling back to the first open-queue restaurant, then the first restaurant in the list. Because rest-10 sat early in the reliability-sorted filtered list and met the eligibility criteria (open queue + reliability score + cover image), it was selected as the Featured restaurant. The mechanism was a generic "first eligible" rule with no exclusion, so whichever eligible restaurant sorted first won — and that was Sardar Pav Bhaji.

---

## 2. How the exclusion was implemented

**File:** `app.js` — `getFeaturedRestaurant()` (and `FEATURED_EXCLUDED_IDS`).

A stable-id exclusion set was added:

```js
const FEATURED_EXCLUDED_IDS = new Set(['rest-10']); // Sardar Pav Bhaji Express Truck
```

`getFeaturedRestaurant()` now filters the candidate list to exclude any restaurant whose `id` is in `FEATURED_EXCLUDED_IDS` before applying the existing preference order (open queue + reliability + image → open queue → first eligible). Because exclusion is by **id**, not display name, renames cannot break it.

Behavior:
- Sardar Pav Bhaji (`rest-10`) is never returned as featured.
- The next eligible restaurant is selected automatically (verified: Rameshwaram Cafe is featured when both are eligible).
- If no eligible restaurants remain (e.g. Sardar is the only restaurant), `getFeaturedRestaurant()` returns `null` and `renderHomepageFeatured()` leaves `#hpFeaturedRestaurant` empty — an appropriate empty/reduced featured state, never the excluded restaurant.
- `getFilteredRestaurants()` (shared by discovery cards) is untouched, so Sardar remains in normal restaurant discovery, its queue stays functional, and its reliability score / record are unmodified.

**Verified (JSDOM):** Featured excludes Sardar; another eligible restaurant is featured; Sardar remains in the discovery grid; with Sardar as the only restaurant the Featured section renders empty while the discovery grid still lists Sardar.

---

## 3. The new Live Queue page and navigation behavior

The existing `customerView` (`#customerView`, Section C) is now the dedicated customer Live Queue page. It already renders the live restaurant directory (live queue counts, ETAs, reliability grades, join-queue flow) with loading, empty, error, and retry states via `renderRestaurantsGrid()`. Changes:

- **Clear heading + explanation:** Section C heading is now "Live Queue" with an explanatory paragraph ("Real-time queue overview across Mumbai venues…").
- **Route back to discovery:** the Section C back button now calls `openHomepage()` (`switchView('landing')`), returning to restaurant discovery.
- **Navigation item:** Homepage header (`#hpNav`, also the mobile hamburger menu) and footer now link to the Live Queue page via a new `openLiveQueue()` (`switchView('customer')`), replacing the old in-page `#discovery` anchor.
- **Direct navigation / refresh / back-forward:** A hash-based URL convention (`#live-queue` ⇔ Live Queue page, empty hash ⇔ homepage) is reflected in `switchView()` via `syncViewUrl()` (`history.pushState`/`replaceState`). A `popstate` handler restores the correct view on back/forward (never disrupting Owner Host Stand or Founder Command Center). `boot.js` opens the Live Queue page when the URL carries `#live-queue`, so direct URL navigation and refresh land on the right view.
- **Theme/responsive/a11y:** unchanged — theme persists via `data-theme="light"`/`wm_landing_theme` across all views; the hamburger menu, area chips, and modals keep their existing keyboard/aria behavior.

What was intentionally NOT moved or broken:
- Individual restaurant wait-time and reliability information remains on homepage discovery cards (`renderHomepageCard` untouched).
- The customer's personal digital queue pass, ticket tracking, arrive/delay/cancel/rate, and "I've Arrived" remain in their existing global modals (`ticketModal`, `joinQueueModal`, `activeTicketPill`) and flows — untouched.
- No private customer information (access tokens, phones) is exposed on the public Live Queue page; it only shows aggregate public queue data already returned by `/api/restaurants`.
- Owner and founder interfaces are unchanged.

---

## 4. Files modified

Root source (source of truth; also synced to `public/` since Vercel builds `public` from root):

| File | Change |
|------|--------|
| `app.js` | `FEATURED_EXCLUDED_IDS`; `getFeaturedRestaurant()` excludes `rest-10` by id; `LIVE_QUEUE_HASH`, `openLiveQueue()`, `openHomepage()`, `viewHashFor()`, `syncViewUrl()`, `onViewPopstate()`, `initViewRouting()`; `switchView()` syncs URL; DOMContentLoaded calls `initViewRouting()`. |
| `index.html` | Header nav "Live Queue" → `openLiveQueue()` (`href="#live-queue"`); footer "Live Queue" link → `openLiveQueue()`; Section C heading → "Live Queue" + explanation; back button → `openHomepage()` ("Back to restaurant discovery"). |
| `js/boot.js` | After splash, reads `#live-queue` hash and opens `switchView('customer')` (Live Queue page); otherwise `switchView('landing')`. Deep links (founder/ticket/venue) unchanged. |
| `public/app.js` | Synced copy of root `app.js` (deployed output). |
| `public/index.html` | Synced copy of root `index.html` (deployed output). |

No API, Firestore, security-rules, or backend files were modified.

---

## 5. Test results

`npm run build` → `WaitMate build OK` (all `node --check` syntax checks pass).

| Test | Result |
|------|--------|
| `tests/accessibility.test.js` (JSDOM) | 18 passed, 0 failed |
| `tests/auth.test.js` (Founder auth) | 20 passed, 0 failed |
| `tests/token_auth.test.js` (Customer tokens) | 25 passed, 0 failed |
| `tests/owner_security.test.js` (Owner security) | 36 passed, 0 failed |
| `spa_test.js` (SPA smoke, `/`, `/?founder=1`, `/founder`) | ran all URLs, no crashes |
| Product verification (custom JSDOM script) | Sardar excluded from Featured; eligible restaurant auto-featured; Sardar stays in discovery; empty-featured edge case; Live Queue routing/open/back all pass |

Note: `tests/backend.test.js` does not run as-is from the repo root because it requires `./api/_firestore` relative to the `tests/` directory (a pre-existing module-path issue in the test, unrelated to these changes — no source or backend files were touched).

---

## 6. Remaining limitations

- `backend.test.js` has a pre-existing require-path defect (`require('./api/_firestore')` from `tests/`) and could not be executed; it is unrelated to this change and would need the test's require path corrected to run.
- Live Queue/Discover routing uses `history.pushState`/`replaceState`; in environments where the History API is unavailable, `syncViewUrl()` silently no-ops and view switching still works (URL just won't reflect the view).
- The public/ directory is a build output synced to root; it will be regenerated by the Vercel build command on deploy.
- No production deploy was performed (per instructions, deploy only with explicit release authorization).

---

## Conclusion

The homepage is now a clean restaurant discovery experience (branding, navigation, hero, search/area filters, Featured excluding Sardar Pav Bhaji, discovery grid, CTAs), and the customer-facing Live Queue is a separate, dedicated, bookmarkable page reachable via a clear navigation item, with back/forward, direct URL, refresh, loading/empty/error/retry states, theme support, and a route back to discovery. All Phase 1–9 functionality, security, design systems, and backend contracts are preserved. Ready for review and, on explicit release authorization, a dedicated commit and deploy to Vercel Production.
