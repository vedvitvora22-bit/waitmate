# WaitMate Design System — Phase 1

Contemporary Premium Editorial design foundation for the WaitMate platform
(customer, restaurant-owner and founder experiences). This document describes
the **implemented** code in `style.css`, `js/theme-init.js`, `app.js` and
`index.html`.

## 1. Design principles

- Contemporary modernity (50%), premium editorial sophistication (35%),
  modern hospitality personality (15%).
- Confident visual hierarchy, large intentional photography, generous spacing,
  clear content grouping, refined interactive surfaces, subtle motion.
- Not vintage, retro, beige/sepia-heavy, serif-everywhere, or generic SaaS
  dashboard. Serif is used selectively for editorial headlines only.
- One shared design language across customer, owner and founder interfaces.
- WCAG 2.2 AA target: semantic HTML, visible focus states, touch targets ≥44px,
  colour never used alone for status.

## 2. Colour tokens

Defined in `style.css` as CSS custom properties. Default (no `data-theme`) is
the **dark** theme; `data-theme="light"` on `<html>` activates the **light**
theme. Both themes are deliberately designed (not colour inversions).

Dark theme (`:root` defaults):
- Background page: `#1A1816` (warm deep)
- Surface: `#23201C`, surface-alt: `#2A2622`
- Primary text: `#F3EFE6`, secondary: `#C9C2B6`, muted: `#8E8676`
- Primary accent (terracotta): `#B65F43`, hover: `#C97A5A`
- Secondary (muted olive): `#788064`
- Borders: `#3D3832`
- Success/sage: `#5C7A5A`, warning/clay: `#B88A5C`, error: `#B5433C`

Light theme (`html[data-theme="light"]`):
- Background page: `#F5F1E9` (warm ivory)
- Surface: `#FFFFFF`, surface-alt: `#F7F3EC`
- Primary text: `#24251F` (deep charcoal), secondary: `#5A564A`, muted: `#8A8476`
- Primary accent (terracotta): `#B65F43`, hover: `#A44E35`
- Secondary (muted olive): `#788064`
- Borders: `#D8D2C4`
- Success/sage: `#5C7A5A`, warning/clay: `#B88A5C`, error: `#B5433C`

Token groups: `--wm-bg-*`, `--wm-fg-*`, `--wm-bg-accent-*`, `--wm-status-*`,
`--wm-border-*`, `--wm-shadow-*`, `--wm-radius-*`, `--wm-space-*`,
`--wm-font-*`, `--wm-transition-*`.

Homepage tokens (`--hp-*`) derive from `--wm-*` so the homepage follows the
active theme automatically.

## 3. Typography

Loaded from Google Fonts in `index.html`:
- `DM Serif Display` (400, italic) — editorial/display headings
- `DM Sans` (400, 500, 600, 700) — interface/body/navigation
- Fallback system sans-serif stack.

Type scale tokens: `--wm-text-xs` (12px) through `--wm-text-5xl` (56px), with
line heights `--wm-line-height-tight/snug/base/relaxed` and letter-spacing
tokens. Body minimum 16px. `.font-heading` applies `DM Serif Display`.

## 4. Theme architecture

Files: `js/theme-init.js`, `app.js` (`toggleLandingTheme`, `syncThemeIcons`,
`setThemeToggleLabel`, `syncFounderThemeDataTheme`), `style.css`.

Contract (preserved):
- Default (no `data-theme`) = dark theme.
- `data-theme="light"` on `<html>` = light theme.
- Preference persisted to `localStorage` key `wm_landing_theme` (`'light'` /
  `'dark'`). Key is **not** changed; existing user preferences are honoured.

Behaviour:
1. `theme-init.js` runs parser-blocking in `<head>` before body paint → zero
   flash of the wrong theme. It applies the saved theme, or honours
   `prefers-color-scheme: light` when no explicit preference exists (otherwise
   dark default).
2. `toggleLandingTheme()` flips `data-theme` on `<html>`, `<body>`, and all
   view wrappers (`#landingView`, `#customerView`, `#ownerInterface`,
   `#founderInterface`), persists to `wm_landing_theme`, updates the
   `aria-label`/`title` of every theme toggle, and swaps sun/moon icons.
3. One coherent controller (`THEME_TOGGLES`) serves landing, customer, owner
   and founder toggle buttons. No conflicting theme controllers.
4. `syncFounderThemeDataTheme()` keeps the founder shell consistent when the
   founder view is entered.
5. Applies to modals, dropdowns, cards, forms, tables and empty states via the
   `data-theme` attribute on `<html>` (CSS `html[data-theme="light"]` and
   token-driven rules).
6. Respects `prefers-reduced-motion` for motion.

Theme toggle buttons exist in the landing header, customer navbar, owner Host
Stand header and founder appbar; all share one controller and stay in sync.

## 5. Layout & spacing

- `--wm-space-1` (4px) through `--wm-space-16` (64px).
- Homepage container `--hp-container: 1200px`, centred with responsive gutters.
- Homepage grid: 1 column (mobile) → 2 (480px+) → 3 (768px+).
- Mobile nav: hamburger reveals vertical menu below 768px; desktop row above.
- `html, body { overflow-x: hidden; max-width: 100%; }` prevents horizontal
  overflow.

## 6. Components (`.wm-*`, additive)

Defined in `style.css` and built on `--wm-*` tokens:
- Buttons: `.wm-btn`, `.wm-btn--primary`, `.wm-btn--secondary`,
  `.wm-btn--primary-on-light` (44px touch targets for host queue row actions).
- Inputs: `.wm-input` with focus ring (`--wm-bg-accent`).
- Cards: `.wm-card`, `.wm-card--dark`.
- Chips: `.wm-chip`, `.wm-chip--active`, `.hp-chip`.
- Status badges: `.wm-status--ready/--near/--late/--no-show/--waiting/--seated`
  (colour + icon + text, never colour alone).
- Homepage: `.hp-header`, `.hp-nav`, `.hp-btn-primary`, `.hp-hero`,
  `.hp-card`, `.hp-grid`, `.hp-mechanic`, `.hp-partner`, `.hp-footer`.

## 7. Customer view architecture (Home / Explore / Live Queue / My Pass)

Four genuinely separate, navigable customer views, implemented via `switchView`
and persisted in the URL (`syncViewUrl` / `onViewPopstate`). Active ticket
state (`waitmate_active_ticket` / `waitmate_ticket_id` localStorage,
module-level `activeTicketData` / `currentTicketId`) persists across all of
them — navigating never drops an in-progress ticket.

| View | Element id | URL hash | Purpose |
|------|-----------|----------|---------|
| Home | `#landingView` | `` (none) | Brand-led landing: hero, value proposition, how-it-works, partners. **No** restaurant listings, cards, wait times or live queue. |
| Explore | `#customerView` | `#explore` | Restaurant discovery: area pills, search, category filters, sort, open-only toggle, live restaurant grid. Real data connection preserved. |
| Live Queue | `#queueView` | `#live-queue` | Dedicated live queue: active ticket (venue, ticket #, status, ETA, position, party, joined-at) + I've Arrived / Share / My Pass actions. Empty state when no ticket. |
| My Pass | `#mypassView` | `#mypass` | Personal queue pass: ticket detail (party, channel, address, seating, special requests) + I've Arrived / Running late / Leave Queue / Share Pass actions. Empty state when no pass. |

Navigation: `openExplore()`, `openLiveQueue()`, `openMyPass()`, `openHomepage()`.
Theme toggles exist on all four views and share the single `THEME_TOGGLES`
controller; `renderPassState()` reflects the active ticket in Live Queue and
My Pass.

## 8. Motion

- Subtle transitions (`--wm-transition-fast/base/slow`: 150/250/400ms).
- `soft-pulse` live dot, hero grid/radar drift, scroll-reveal (`.reveal`).
- `prefers-reduced-motion: reduce` disables animations.

## 9. Photography

- Hero uses a hospitality photograph (Unsplash, `photo-1517248135467`) with a
  warm overlay for text legibility, `background-size: cover`,
  `background-position: center`.
- Restaurant cover images come from live records (`image_url`), then
  `IMAGES_BY_ID`/`IMAGES_BY_NAME` maps (Unsplash), with
  `/images/restaurant-placeholder.svg` fallback and `onerror` fallback to the
  placeholder.
- `object-fit: cover` with consistent aspect ratios on card media.
- Meaningful `alt` text on all images.

Note: most restaurant imagery is still hotlinked Unsplash URLs. Phase 2 should
replace these with locally managed, licensed assets for important production
imagery.

## 10. Responsive breakpoints

- 320–375px small mobile, 390–430px standard mobile, 768px tablet,
  1024px small desktop, 1366–1440px desktop, 1920px large desktop.
- Mobile is designed intentionally (vertical nav, stacked grids), not as
  compressed desktop.

## 11. Accessibility

- Semantic HTML, visible focus outlines (`focus-visible`), `aria-label` on all
  theme toggles and icon buttons, `sr-only` for visually-hidden labels.
- Colour never sole conveyor of status (icon + text).
- Touch targets ≥ 44px.
- `prefers-reduced-motion` respected.

## 12. Extending to Phase 2 & Phase 3

- Add new screens using existing `.wm-*` components and `--wm-*` tokens.
- Do not add one-off colour overrides; extend the token set if a new value is
  needed.
- Keep theme behaviour through the single `data-theme` controller; do not add
  competing theme logic.
- Phase 2 requirements carried forward (see handover):
  - Full customer homepage redesign
  - Remove Sardar Pav Bhaji (rest-10) from Featured without deleting its record
  - Dedicated Live Queue page separate from the first customer screen
  - Dedicated My Pass experience
  - Complete customer discovery and restaurant details
  - Customer responsive navigation and interactions

## 13. Testing

- Build: `npm run build` (syntax checks `app.js`, `sw.js`, `qrcode.js`,
  `js/boot.js`, API files).
- Regression: `tests/auth.test.js` (20), `tests/token_auth.test.js` (25),
  `tests/owner_security.test.js` (36), `tests/accessibility.test.js` (18) =
  99 passing.
- New: `tests/theme.test.js` (8) covering switching, persistence, restore,
  cross-role, icon/label sync, and modal theme behaviour.
- Total: 107 passing, 0 failed.
