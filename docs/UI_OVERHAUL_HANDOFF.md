# UI overhaul hand-off: Nusuh Books software and website

Written 2026-12-06 for the chat that will do the UI overhaul and the new design system. Everything below was read from the code, not from memory. Where something was not checked, it says so.

## 0. The two products (separate repositories, kept separate on purpose)

| | Software (the app) | Website (marketing) |
|---|---|---|
| Repo | `SheikhSiyaf/SheikhSiyaf` (local `/home/user/sheikhsiyaf/sheikhsiyaf`) | `SheikhSiyaf/nusuh-website` (local `/home/user/nusuh-website`) |
| Address | app.nusuhbooks.com | nusuhbooks.com |
| Host | Render, auto-deploys on push to the tracked branch | Cloudflare Workers, deploys from `main` |
| Stack | TypeScript, Fastify API, PostgreSQL 16 (row-level security), React 19 + Vite 8 web app | No framework: a ~300-line Node build script, plain HTML + CSS + one small JS file, two Cloudflare Functions |
| Languages | English and Arabic, full right-to-left | English only, left-to-right (no Arabic found in the site source) |
| Work branch | `claude/readiness-fixes` (head `8676757`, not merged, not deployed) | `claude/readiness-fixes` (head `a932ed8`, not merged, not deployed) |

Product: accounting software for Saudi Arabia and the UAE (VAT, ZATCA e-invoicing). Brand: rounded teal "N" mark with an amber dot, product name "Nusuh Books" / نصوح بوكس.

**The overhaul must not change what the software does.** All backend work is finished and tested. This is a visual and interaction redesign.

## 1. The software UI today

### 1.1 Build and size
- Location `web/` (Vite config `web/vite.config.ts`, entry `web/src/main.tsx`, shell `web/src/App.tsx`). React 19, no UI library, no CSS framework, no component library.
- One stylesheet, `web/src/styles.css` (1,145 lines, about 674 class rules, 39 media queries, 13 `!important`). Compiled CSS 74 KB.
- One JavaScript bundle, `web/dist/assets/index-*.js`, about 2.1 MB (not code-split; the split is an open owner decision).
- About 5,200 `className=` uses and about 690 inline `style={{` uses across the `.tsx` files. Inline styles are the main thing that will fight a new design system.
- Strings: `web/src/i18n.tsx` (12,628 lines, around 5,800 keys, English block then Arabic block). **Every visible string must go through `t('key')` and exist in both languages.** A test enforces key parity.
- Custom path router in `web/src/router.ts` (History API; the demo build keeps the path in memory).
- Theme: `web/src/theme.ts` (light/dark toggle stored in `localStorage` key `nb.theme`, follows the system by default).
- Three builds from one source: the real app, a self-contained demo (`VITE_DEMO=1`, sample data from `web/src/demo/mockApi.ts`, 5,900 lines) and a preview. A redesign has to work in all three.

### 1.2 Current design system (what exists)
There is **no documented design system**. This is the de-facto one, all in `web/src/styles.css`:

**Colour tokens** (CSS custom properties on `:root`, dark variants under `@media (prefers-color-scheme: dark)` and `[data-theme]`):
- Light: `--bg #f5f7f9`, `--card #fff`, `--ink #14213d`, `--mut #5b6b7b`, `--teal #0f766e`, `--tealbg #e1f2f0`, `--line #e2e8ee`, `--bad #b42318`, `--badbg #fbdcdc`, `--warn #5c4400`, `--warnbg #fdf0c8`, `--good #0f5132`, `--goodbg #d7f0e2`, `--onteal #fff`, `--amber #f2b33d`, `--brandbar #9fcac5`.
- Dark: `--bg #0d1a1a`, `--card #152727`, `--ink #e3f1f0`, `--mut #8fb0ae`, `--teal #35b9bb`, `--tealbg #1b3a3a`, `--line #254242`, `--bad #ff8a80`, `--good #9be3bb`, and so on.
- Problem: raw hex values still appear outside the tokens (`#fff` 35 times, `#0f766e` 21 times, `#5b6b7b` 19 times, `#d5dde5`, `#b42318` and others), and about 22 hex colours sit inside `.tsx` files. Semantic roles (surface, border, text-muted, focus, danger) are not fully tokenised, and there are no tokens for spacing, radius, shadow, type scale or z-index.

**Typography**
- Body: `system-ui, -apple-system, "Segoe UI", "Noto Sans Arabic", Tahoma, sans-serif`, 15px / 1.45.
- Brand wordmark only: "Nusuh Rounded" = Nunito (Latin) + Baloo Bhaijaan 2 (Arabic), self-hosted woff2 in `web/public/fonts/` (SIL OFL). Used for the sidebar brand and little else.
- Sizes are ad hoc: 13px (32 uses), 12px (31), 14px, 11px, 16px, 15px, 17px, 20px. No type scale.

**Shape and spacing**
- Radii in use: 12px (25), 10px (19), 8px (10), 20px (8), 6px (6), cards 14px. No scale. Spacing is hard-coded px (6, 8, 10, 12, 14).
- Shadows: almost none (a dropdown menu uses `0 8px 24px rgba(0,0,0,.12)`).

**Layout**
- Left sidebar 220px (`nav.side`, sticky, collapses to a horizontal strip under 760px) + `main` content + a top row (`.top`). Grid helpers `.grid` (auto-fit, 170px min), `.row`, `.card`, `.fig` (KPI figure).
- One mobile breakpoint, 760px. Journal lines turn into stacked rows on phones.

**Components (class-based, no component library)**
- Buttons: `button.b`, `button.p` (primary), `a.b`, `label.b`, `button.link`. Form: `label.f` + `input/select/textarea`, `.lines` tables, `PasswordInput`.
- Surfaces: `.card`, `.notice` (`.warn`, `.bad`), `.badge` (`.good .warn .bad`), `.demo-banner`.
- Data: bare `table` with `.num` (right-aligned tabular numbers), `.wrap` (horizontal scroll), `tr.total`.
- Shared React helpers in `web/src/ui.tsx` (140 lines): `ErrorNote`, `Loading`, `TopControls`, `Sidebar`, `ConfirmBar`, `InviteBox`, `PasswordInput`. Everything else (modals, tabs, date pickers, toasts, empty states, skeletons) is built ad hoc per screen or does not exist.
- Icons: `web/src/icons.tsx`, 24 hand-drawn line icons for the menu only, one stroke width. No icon set elsewhere.
- Charts: `web/src/dash/charts.tsx` (hand-written SVG).
- Brand: `web/src/brand.tsx` (the N mark in SVG, uses `--teal`, `--amber`, `--brandbar`).

**Right-to-left and Arabic (must survive the redesign)**
- Uses logical CSS (`inline-start/end`, `text-align: start`, `border-inline-end`). Numbers use `.ltr` (`direction: ltr; unicode-bidi: isolate`) and are aligned to the RTL layout. Arabic uses Baloo for the wordmark and system Arabic fonts for text.
- Every new component must be checked in `dir="rtl"`, in dark mode and at phone width.

### 1.3 The screens (all of them)
Sidebar groups and modules, from `web/src/books/nav.ts` (a module has sub-pages; "menu: false" pages are reachable by links and search):
- **Today:** Home, Portal, Calendar, Approvals
- **Money:** Sales (overview, customers, quotations, invoices, credit/debit notes, payments received, e-invoicing/ZATCA, online payments, statements, reminders, aged), Purchases (suppliers, purchase orders, bills, supplier credits, payments made), Expenses (expenses, claims, categories, recurring), Bank (accounts, import, reconcile, rules)
- **Operations (optional paid modules):** Inventory, Restaurant, Rooms, Assets, Rentals, Manpower, Projects
- **People:** HRM (employees, attendance, leave, payroll, loans, end of service), CRM (pipeline, leads, campaigns)
- **Books:** Journal, Ledger (chart of accounts, general/customer/supplier ledgers, currencies, import data), Ownership, Reports (P&L, balance sheet, cash flow, trial balance, ageing, VAT return, owner summary), Review (checks, queries, checklist, sign-off), Settings (company settings, go-live/migration)

Outside the client workspace:
- **Auth and onboarding:** Login (email, Google, authenticator code), Sign-up with Cloudflare Turnstile, verify email, accept invite, confirm email, security (2FA), trial bar / trial ended / buy / closed account screens, demo picker.
- **Public pages with no sign-in:** shared document by link (`/i/...`), customer approval (`/approve/...`), sandbox pay, order landing (`/order`).
- **Accountant firm console (`/admin/...`):** clients, new company, billing, users and invitations.
- **Platform owner console (`/owner/...`):** dashboard (customers, trials, subscriptions, health), billing, payments, trials, staff, review, website content, settings, ZATCA Production switch per company.
- **Print/PDF:** `web/src/print/` (in-browser print host) and, separately, server-made PDFs in `src/pdf/` (tax invoices, credit/debit notes, quotations, purchase orders, receipts, statements; PDF/A-3 with the ZATCA XML attached). The PDFs have their own renderer and layout (`src/pdf/taxDocument.ts`, `accountDocuments.ts`, `engine.ts`); only the company accent colour and logo come from settings. **A web redesign does not change them.** Their format is a separate piece of work.

Largest screens by code size (likely the heaviest redesign effort): sales (11 files, 2,500 lines), admin consoles (14 files, 3,000 lines), books/Workspace and reports (17 files, 2,300 lines), HRM, rooms, inventory, manpower, bank, dashboard (`web/src/dash`, widgets and charts).

Newest screens (this session, least polished): Migration / go-live (`web/src/books/GoLive.tsx`) and Import data (`web/src/books/ImportData.tsx`, now 13 import kinds), owner ZATCA Production panel (`web/src/admin/OwnerDashboard.tsx`), sign-up with Turnstile. The owner Production panel and the new import kinds were only tested through code, never opened in a real browser.

## 2. What needs to change (findings)

1. **No design tokens beyond colour.** Add scales for spacing, radius, elevation, type, motion and z-index; replace every raw hex and `px` in `styles.css` and the `.tsx` files with tokens.
2. **~690 inline styles and ~22 hex colours in `.tsx`.** Move them into classes or component props so the theme can change in one place.
3. **No component layer.** Buttons, inputs, tables, cards, badges, notices exist only as CSS classes with per-screen variations. Needed: button, input family, select, date field, table (sticky header, density, empty and loading states), modal/drawer, tabs, toast, tooltip, menu, pagination, stat card, empty state, skeleton.
4. **Typography:** one body stack, a rounded brand font used for the wordmark only. Decide the product typeface for Latin and Arabic (must be self-hosted; see CSP), and a real type scale.
5. **Dense data screens:** accounting tables with many columns are the core experience; they need a considered density, number alignment, sticky headers and keyboard use. Currently plain tables with `.num`.
6. **Navigation:** about 25 modules in one sidebar plus per-module sub-pages shown as "More" links. A search (`QuickSearch.tsx`) exists. Information architecture and the mobile menu (horizontal scroll strip under 760px) are weak candidates for redesign.
7. **Mobile and tablet:** one breakpoint (760px). Define a real breakpoint set.
8. **Accessibility:** focus ring exists (2px teal outline). Contrast, keyboard paths, reduced motion, and screen-reader labels were not audited. The Arabic UI has not been through a visual review.
9. **Dark mode:** works through tokens, but colours outside the tokens (charts, badges, raw hex) may not adapt. Not audited screen by screen.
10. **The demo and the preview** use the same components and must keep working.
11. **Website alignment:** see section 3. The app and the site currently look different (see below).

## 3. The website today

- Location `/home/user/nusuh-website`. 45 static pages from `src/pages/*.html` with shared partials in `src/partials`, built by `scripts/` into `dist/`. Forms in `src/forms`. Config-driven numbers: `config/pricing.json`, `modules.json`, `site.json`, `forms.json`, `admin-data.json`.
- Pages: Home, Modules (+ 16 module pages), Industries (+ 7), For firms, Pricing, About, Security, Security measures, FAQ, Contact, Book a demo, Order/Cart, Payment, Payment confirmation, legal pages (Terms, Privacy, Cookies, DPA, Acceptable use, Disclaimer, Website terms), 404.
- Styling: `public/css/base.css` (425 lines), `home.css` (524), `extra.css` (75). JS: `public/js/site.js` (245 lines: menu, forms, Turnstile widget, prices).
- **Its design language is different from the app:** tokens `--ink #0B1F2A`, `--night #06222B`, `--teal #0F766E`, `--teal-2 #14A399`, `--mint #5EEAD4`, `--mint-soft #D5F7F0`, `--amber #F5B942`, `--paper #EEF4F3`; radii 36/28/18px; glass panels (`backdrop-filter`), gradient text (`.accent`), pill buttons 54px high, big fluid headings (`clamp`), light background with dark hero sections. Fonts: Plus Jakarta Sans (headings) and Inter (body), self-hosted.
- Imagery: AVIF/WebP/JPG photo sets and app/phone screenshots in `public/assets` (generated from the real app screens; they will go stale when the app is redesigned).
- **Constraints:** strict CSP (`public/_headers`: `font-src 'self'`, `script-src 'self'` plus Cloudflare Turnstile, `style-src 'self' 'unsafe-inline'`, `img-src 'self' data:`). No external fonts, CDNs or analytics. Fonts must be bundled in the repo.
- Tests: `tests/site.test.mjs`, `forms.test.mjs`, `sitedata.test.mjs`, `browser.test.mjs` (55 tests pass). A redesign must keep them green.
- The site is English only and left-to-right.

## 4. Constraints that must not break

**Software**
- All text through `t()`, English and Arabic, no hard-coded strings. RTL must be correct. Money and numbers: tabular figures, left-to-right inside Arabic, `NUMERIC(18,2)` shown with two decimals.
- No new outside request: the CSP (`src/api/hardening.ts`) allows `'self'` for fonts and scripts, `data:` for fonts, plus Google sign-in and Turnstile. New fonts and icons must be self-hosted.
- Element ids and visible text are used by the browser tests (`#golive-...`, `#imp-...`, `#login...` and so on, 95 tests in `test-browser/ui.test.ts`). A redesign must keep ids and accessible names, or update the tests in the same change.
- Role-based visibility, permissions and the "your role does not include this" states are part of the UI; do not remove them.
- Posted records are immutable; screens that show posted documents are read-only by design.
- The server-made PDFs are separate (see 1.3).
- Demo build (`npm run build:demo`) and preview build must keep working.

**Quality gates** (run before any commit): `npm test` (backend + web unit tests; 145 files, 1,639 tests pass), `npm run typecheck`, `npm run test:browser` (builds the web app and runs 95 Playwright tests, about 6 minutes). Website: `npm test` in its repo.

**Environment notes:** Postgres can stop between runs here (`service postgresql start`). Both repos have the work on branch `claude/readiness-fixes`; nothing is merged or deployed. Merging to the tracked branch triggers an automatic deploy (Render for the app, Cloudflare for the site), so keep the overhaul on its own branch until the owner approves.

## 5. Suggested order for the overhaul
1. Agree the brand direction and the one design language for app and site (decision for the owner: should the app adopt the website's look, the reverse, or a new shared one).
2. Write the design system first (tokens, type, spacing, components) as a living reference page inside the app (a dev-only route) plus a short written spec in `docs/`.
3. Replace tokens and base components in `styles.css` and `ui.tsx` without changing screens; run all three test suites.
4. Migrate screens module by module, starting with the shell (sidebar, top bar, dashboard), then Sales, then the rest; remove inline styles as each is done.
5. Review Arabic, dark mode and phone widths for every migrated module.
6. Redo the website with the same system, then regenerate its app screenshots from the new app.
7. Separately, decide whether the server-made PDFs get a matching layout.

## 6. Not checked / open
- The live app and the live site were never opened in a browser during this work; everything is from source and automated tests.
- No accessibility, contrast, Arabic-visual or dark-mode screen-by-screen audit was done.
- Bundle size split, sign-in lockout and merge/deploy decisions are open owner decisions.
- The count of about 5,800 i18n keys is an estimate from line counts.
