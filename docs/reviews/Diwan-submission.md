# Diwan UI Redesign — Evidence & Submission Report

- **Branch**: `feature/diwan-ui`
- **Base SHA (`origin/main`)**: `dbee51859d0bc317cd879c5ab82dde551975f0bb` (PR #37 T18 squash merge, verified via `preflight.cjs --start`)
- **Final Application & Test Code SHA**: `6927952ac64167d2ac2cd42435fd8f9976b86a76`
- **Design Reference Packet**: `D:/Lawyer/work/diwan-handoff/` (kept outside Git)
- **Local Comparison Gallery**: `D:/Lawyer/work/diwan-evidence/comparison-gallery.html` (Before `origin/main`, Diwan Reference, After `feature/diwan-ui` at `1440x1040`, `768x1024`, `390x844`; kept outside Git)

---

## 1. Skills Loaded

- `C:/Users/Alksas/.codex/worktrees/diwan-ui/Lawyer/.agents/skills/lawoffice-delivery/SKILL.md` — governed isolated worktree delivery, checkpoint commits, native Agency delegation, and evidence reporting.
- `C:/Users/Alksas/.codex/worktrees/diwan-ui/Lawyer/.agents/skills/lawoffice-arabic-ui/SKILL.md` — enforced `lang="ar-EG"`, `dir="rtl"`, local `Noto Sans Arabic`, `bdi[dir="ltr"]` isolation, truthful `Africa/Cairo` scheduling, and `200%` text scaling.
- `C:/Users/Alksas/.codex/worktrees/diwan-ui/Lawyer/.agents/skills/lawoffice-testing/SKILL.md` — governed real PostgreSQL integration checks, Playwright E2E regression suites across desktop/tablet/mobile, and negative-detection proof.
- Specialist Agency profiles read by native children:
  - `.agents/skills/engineering-frontend-developer/SKILL.md` (`agency-frontend-developer`, SHA-256 `69D473C132831E0861BBF3CC50BB933C1DC231D74872B08731C3B453D79925F0`)
  - `.agents/skills/testing-test-automation-engineer/SKILL.md` (`agency-test-automation-engineer`, SHA-256 `AF5A9B7EF8ECEDF45988AE39EE169050B036037466A4D7FC4BF476FAD847CAB4`)
  - `.agents/skills/testing-accessibility-auditor/SKILL.md` (`agency-accessibility-auditor`, SHA-256 `1B099D10CC4F82568DED01D9918CD63E24AD177702F5DC76B991E60E7EFF71DD`)

---

## 2. Agency Agent Evidence

| Role/profile | Native conversation ID | Definition path | Loaded profile path/name/hash | Owned/examined paths | Inspected SHA | Result and evidence |
| --- | --- | --- | --- | --- | --- | --- |
| `agency-frontend-developer` (Lead) | `7c2983c8-ed84-4ddb-b170-d1cf172f2b3a` | `.agents/agents/agency-frontend-developer.md` | `.agents/skills/engineering-frontend-developer/SKILL.md` / `agency-frontend-developer` / `69D473C132831E0861BBF3CC50BB933C1DC231D74872B08731C3B453D79925F0` | `src/app/**`, `src/components/**`, `public/offline.html`, `DESIGN.md`, `tests/unit/diwan-today-helpers.test.ts` | `dbee518`, `298f881`, `fda6531`, `5434f3d`, `b939493`, `023bf93` | Implemented Diwan tokens, `DiwanMark`/`CourtElevationArt`, shell, `/today`, all 31 routes/51+ components, `DESIGN.md`, `SkipLink` & `44x44` reconciliations; independently reviewed & APPROVED `t04-10-diwan-shell.spec.ts` & `t09-diwan-today.spec.ts`. |
| `agency-test-automation-engineer` (Support 1) | `feea9814-f77c-4958-add0-436c1242a179` | `.agents/agents/agency-test-automation-engineer.md` | `.agents/skills/testing-test-automation-engineer/SKILL.md` / `agency-test-automation-engineer` / `AF5A9B7EF8ECEDF45988AE39EE169050B036037466A4D7FC4BF476FAD847CAB4` | `tests/e2e/t04-10-diwan-shell.spec.ts`, `tests/e2e/t09-diwan-today.spec.ts` | `b939493` | Added 7 T04 shell tests (`t04` 54/54) & 11 T09 Today executions (`t09` 22/22); proved `--list` discovery & controlled negative detection (`toHaveCount(1)` caught injected duplicate `agenda-item-hearing-<id>`). |
| `agency-accessibility-auditor` (Support 2, Read-Only) | `0489e865-42a2-4239-8fb9-cc4fb85bf1d3` | `.agents/agents/agency-accessibility-auditor.md` | `.agents/skills/testing-accessibility-auditor/SKILL.md` / `agency-accessibility-auditor` / `1B099D10CC4F82568DED01D9918CD63E24AD177702F5DC76B991E60E7EFF71DD` | Read-only rendered audit on port `3298` (`/login`, `/today`, `/matters`, `/finance`, `/documents`, `/settings/operations`) | `b939493`, `023bf93`, `6927952` | 54/54 overflow checks (`320–1440px`), 6/6 200% zoom, `Ctrl+K`/drawer focus containment, and sRGB contrast all PASS. Flagged `SkipLink` focus & `<44px` day/filter links; re-verified **PASS** on `6927952` (`activeId: "main-content"`, `>= 44x44` targets, 0 overflow). |

---

## 3. Route & Fallback Checklist (31 Pages + Fallbacks)

| Route / File | Role(s) | Diwan Alignment & Preserved Behavior | Verified By |
| --- | --- | --- | --- |
| `/` (`src/app/page.tsx`) | OWNER, MAINTAINER | Role-aware home, Diwan surface/ink, `DashboardStatus` health probe | `t04`, `before/after` |
| `/today` (`src/app/(app)/today/page.tsx`) | OWNER | Two-column Diwan agenda, single truthful featured hearing (`#174C41`, `CourtElevationArt`, `#FFE6B1` CTA), Saturday month navigator, tasks, deadlines, weekly summary | `t09`, `t10`, `capture` |
| `/agenda` (`src/app/(app)/agenda/page.tsx`) | OWNER | Day/week/month navigation, `anchorDate`, A4 print layout | `t09`, `t16` |
| `/tasks` (`src/app/(app)/tasks/page.tsx`) | OWNER | Overdue/today/undated tasks, completion, filter tabs | `t09`, `t17` |
| `/deadlines` (`src/app/(app)/deadlines/page.tsx`) | OWNER | Draft manual review (`?review=`), confirmed/overdue/cancelled states | `t09`, `t17` |
| `/inbox` (`src/app/(app)/inbox/page.tsx`) | OWNER | Unread/read reminders, worker health notes, deep links | `t10` |
| `/matters`, `/matters/new`, `/matters/[id]`, `/matters/[id]/edit` | OWNER | Filter toolbar, paper location, tabs, archive guards, leading-zero `fileCode` | `t06`, `t07`, `capture` |
| `/matters/[id]/proceedings/new`, `[proceedingId]`, `[proceedingId]/edit` | OWNER | Separate court instances, appeal links, case number/year `bdi[dir="ltr"]` | `t06`, `t08` |
| `/hearings/[id]`, `/hearings/[id]/result` | OWNER | Outcome form, next date disposition, double-submit/retry idempotency | `t08`, `t09`, `capture` |
| `/parties`, `/parties/new`, `/parties/[id]`, `/parties/[id]/edit` | OWNER | Matter-scoped roles, POA, communication notes, Arabic/digit normalization | `t05` |
| `/documents`, `/documents/[id]` | OWNER | Upload, immutable versions, ADR-0003 deferred scan notice, private streaming | `t11`, `t12`, `t18`, `capture` |
| `/finance` | OWNER | Separate fees, expenses, client advances; immutable postings, reversals, refunds | `t13`–`t15c`, `capture` |
| `/search` | OWNER | Unified search across Arabic/Latin digits & entity types | `t07`, `capture` |
| `/reports` | OWNER | Export jobs, Arabic PDF, CSV, ZIP archive (no decorative art in print) | `t16`, `t17` |
| `/imports` | OWNER | Dry-run preview, validation errors, selective commit/rollback | `t17` |
| `/settings/security`, `/settings/reference`, `/settings/operations` | OWNER / MAINTAINER | Security/MFA, reference tables, S14 operations & backup marker status | `t03`, `t04`, `t18`, `capture` |
| `/login`, `/verify`, `/offline`, `public/offline.html`, `error.tsx`, `global-error.tsx`, `not-found.tsx` | Public / Fallback | Quiet centered Diwan card, `DiwanMark`, no private navigation or demo claims | `t03`, `t04`, `capture` |

---

## 4. D01–D20 Acceptance Matrix

| ID | Behavior to prove on the real app | Evidence or related coverage | Result |
| --- | --- | --- | --- |
| D01 | Public pages, login, verify, logout, expiry, session switch; private content hidden during check & after logout. | `t03` (28/28), `t04-05`, `t04-07`, `t04-10-diwan-shell.spec.ts` | PASS |
| D02 | OWNER reaches all permitted routes; MAINTAINER limited to operations; direct links/DOM do not leak client data. | `t04-09`, `t04-10-diwan-shell.spec.ts`, `t18` (8/8) | PASS |
| D03 | Fixed `232px` rail at `1440`, drawer at `768`, safe bottom bar at `390`; resize `639/640` & `1023/1024` clears `inert`. | `t04-01`, `t04-03`, `t04-10-diwan-shell.spec.ts`, Support 2 audit | PASS |
| D04 | Keyboard skip link (`#main-content`), `Ctrl+K`, `Escape`, focus return, modal containment, dirty-form guard. | `t04-04`, `t04-10-diwan-shell.spec.ts`, Support 2 re-verify on `6927952` | PASS |
| D05 | Long Arabic names, Arabic/Latin digits, leading-zero case numbers (`0045 / 2026`), `bdi[dir="ltr"]`. | `t04-02`, `t05`, `t07`, `t09-diwan-today.spec.ts`, Support 2 (`50/3/17` `bdi` elements) | PASS |
| D06 | Today with zero, single, multiple timed + untimed & conflicting hearings; single render per ID; truthful featured label. | `diwan-today-helpers.test.ts` (4/4), `t09-diwan-today.spec.ts` | PASS |
| D07 | Saturday-first month navigator, `anchorDate`, Cairo midnight/DST, zero fabricated dots. | `diwan-today-helpers.test.ts`, `t09` (22/22) | PASS |
| D08 | Today -> matter -> paper locator -> hearing result + successor date -> reload DB verification + retry/double-submit. | `t06` (28/28), `t08` (10/10), `t09-diwan-today.spec.ts` | PASS |
| D09 | Task completion, draft deadline stays unconfirmed until explicit review, overdue/undated visibility. | `t09` (22/22), `t10` (8/8), `t17` (18/18) | PASS |
| D10 | Search both digit sets, party matter roles, filters, appeals, archive guards. | `t05` (14/14), `t06` (28/28), `t07` (17/17) | PASS |
| D11 | Upload synthetic files, invalid type rejection, versions, deferred scan label, unauthorized download denial. | `t11` (6/6), `t12` (6/6), `t18` (8/8) | PASS |
| D12 | Separate fees/expenses/advances, mixed receipts, reversal, partial refund, immutable postings. | `t13` (10/10), `t14` (4/4), `t15a` (4/4), `t15b` (5/5), `t15c` (5/5) | PASS |
| D13 | A4 agenda & Arabic PDF exports, totals, headers, no decorative art/nav in print. | `t16` (3/3), `t17` (18/18), `globals.css` `@media print`; physical printing `NOT RUN` | PASS (digital) / NOT RUN (physical print) |
| D14 | Dry-run import, errors, selective confirmation, clean logout. | `t17` (18/18) | PASS |
| D15 | S14 operations warnings, sanitized errors, backup markers, role boundaries, offline & private cache exclusions. | `t04-07`, `t18` (8/8) | PASS |
| D16 | `320/390/639/640/768/1023/1024/1280/1440px` widths, `200%` text zoom, `>= 44x44` targets, contrast, zero overflow. | Support 2 audit (`54/54` overflow, `6/6` 200% zoom, sRGB contrast, `44x44` targets on `6927952`) | PASS |
| D17 | Loading, disabled, empty, invalid, failed save, conflict, disconnection, session expiry states. | `t04-05`, `t04-05b`, `t06`, `t08`, `t09-diwan-today.spec.ts`, `capture` | PASS |
| D18 | Installed app metadata, icons, offline page, SW 8-path allowlist, no demo content. | `t04-06`, `t04-07`, `t04-08` | PASS |
| D19 | All mapped routes + signed-out/signed-in shells + drawer/command-palette/add overlays inspected. | `capture-app.ts` (`before`/`after`), `comparison-gallery.html`, `t03`–`t18` | PASS |
| D20 | Side-by-side comparison on `main` vs `feature/diwan-ui` with identical synthetic records & justified departures. | `D:/Lawyer/work/diwan-evidence/comparison-gallery.html`, visual inspection, Section 5 below | PASS |

---

## 5. Justified Departures, Contrast & Geometry

- **PWA Contract Preservation**: Kept `public/manifest.webmanifest`, `public/icons/*`, `public/sw.js` (8-item allowlist), and `viewport.themeColor: '#14566B'` (`src/app/layout.tsx`, `public/offline.html`) unchanged to preserve T04 manifest/SW contract tests.
- **Mobile Bottom Navigation**: Retained existing role-authorized `MobileBottomNav` destinations (`الرئيسية`, `البحث`, `الملفات`, `الأطراف`, `الأمان` / `التشغيل`, `المزيد`) so no authorized shortcut or `t04-01` test contract was lost.
- **Desktop Sidebar Width**: Retained `232px` (vs `224px` in static preview) per `design.md` and `t04-01`.
- **Measured Chromium sRGB Contrast (Support 2)**: `ink/paper` `13.47:1`, `muted/canvas` `5.32:1`, `nav-text/nav (active)` `8.47:1`, `nav-muted/nav (inactive)` `10.82:1`, `paper/action` `8.20:1`, `input-border/paper` `3.81:1`.

---

## 6. Local Verification Totals & Explicit `NOT RUN` Limits

- **Lint / Typecheck**: `npm run lint` (0 errors, 4 baseline warnings), `npm run typecheck` (exit 0).
- **Unit (`npm test`)**: **598 passed** (40/40 files; +4 new tests in `tests/unit/diwan-today-helpers.test.ts` over 594 baseline).
- **Integration (`npm run test:integration`)**: **478 passed** (48/48 files; matches `209 + 269` baseline).
- **Production Build**: `npm run build` (exit 0).
- **Browser E2E (`t03`–`t18`)**: **250 passed** (`t03`: 28, `t04`: 54, `t05`: 14, `t06`: 28, `t07`: 17, `t08`: 10, `t09`: 22, `t10`: 8, `t11`: 6, `t12`: 6, `t13`: 10, `t14`: 4, `t15a`: 4, `t15b`: 5, `t15c`: 5, `t16`: 3, `t17`: 18, `t18`: 8; +18 new Diwan E2E executions over 232 baseline). **Total local: 1,326 passed.**
- **Explicit `NOT RUN` Limits**:
  - Screen reader testing (NVDA / JAWS / VoiceOver): `NOT RUN`.
  - Physical mobile/tablet devices & physical A4 printing: `NOT RUN`.
  - Lawyer pilot acceptance: `NOT RUN` (separate owner step).
  - Native Linux `linux/amd64` and `linux/arm64` `ops:verify:t18` compose verification: `NOT RUN` locally on Windows host; verified on GitHub Actions native Linux runners.

---

## 7. Round 1 Pre-Merge Corrections (`R01`–`R04` & `V01`–`V05`)

- **Trigger**: Independent pre-merge review `D:/Lawyer/work/Diwan-PR38-review-b137ac6.md` on `b137ac6ecbc2003a11ea9ff04354ea355630dabd` (PR #38).
- **Frozen Code & Test SHA**: `b1061f17991c6e97d06c023c534b7f62e68d8876` (checkpoints `084d87f` -> `5e76919` -> `5be389c` -> `b1061f1`).
- **Preserved Prior Evidence**: `D:/Lawyer/work/diwan-review-b137ac6/` preserved untouched (`104` files, latest timestamp `2026-12-18T23:03:14.9919043Z`).
- **Round 1 Evidence & Comparison Gallery**:
  - Before (`b137ac6`): `D:/Lawyer/work/diwan-round1-evidence/before-b137ac6/`
  - After (`b1061f1`): `D:/Lawyer/work/diwan-round1-evidence/after-b1061f1/`
  - Comparison Gallery: `D:/Lawyer/work/diwan-round1-evidence/comparison-gallery.html`
  - R04 9/9 Logs: `before-b137ac6/r04-before.log` (failed 1/1 with `Route is already handled!`) vs `after-b1061f1/r04-after.log` (**9/9 passed** in 43.9s on fresh migrated disposable DB)
  - Final CI Evidence: `D:/Lawyer/work/diwan-round1-evidence/ci-final.md`

### 7.1 Findings Resolved (`R01`–`R04`)

| ID | Root Cause & Fix Summary | Owned Paths | Before (`b137ac6`) vs After (`b1061f1`) Evidence |
| --- | --- | --- | --- |
| **R01** | Added `generatedAtIso` + `getCairoNowParts` + full-date/status/`hearingDate` `selectFeaturedHearing` with SSR/hydration parity and midnight rollover `today-stale-date-banner` + retry recovery. | `src/lib/diwan-today.ts`, `src/modules/productivity/service.ts`, `src/app/(app)/today/page.tsx`, `src/components/productivity/today-view.tsx` | SSR (`javaScriptEnabled: false`) featured `00:01` before -> `11:30 ص` after; `midnightFeaturedText` changed from `00:01` to `null` (no stale «الجلسة القادمة»). |
| **R02** | Contained long Arabic court/client filter labels/selects (`min-w-0 max-w-full`, stacked labels, constrained popovers/options) so filters never clip or overflow at `320px`/`390px`/`768px` (100%/200%). | `src/components/matters/matter-list-client.tsx` | `clipped.json` count dropped from 8 (`today`, `matters`, etc.) before to 0 clipped controls across all 13 routes × 6 matrix checks in Support 2's audit (`0 / 78`). |
| **R03** | Fixed responsive wrapping and containment across `renderHearingCard` & featured card & header (`today-view.tsx`), `documents-view.tsx`, `agenda-view.tsx`, `operations-status-client.tsx`, `security-client.tsx`, plus `role="region" tabIndex={0}` scroll access. | `src/components/productivity/today-view.tsx`, `src/components/documents/documents-view.tsx`, `src/components/productivity/agenda-view.tsx`, `src/components/settings/operations-status-client.tsx`, `src/components/settings/security-client.tsx` | Support 2 re-verified `b1061f1`: **0 / 78 clipped controls** and **0 / 78 document overflow** (`scrollWidth <= clientWidth` across all 13 routes at `320/390/768/1440px`, 100% & 200%). |
| **R04** | Fixed double `route.fulfill` on `**/api/today` in `tests/e2e/t09-diwan-today.spec.ts` (`times: 1` + cleanup/single handler). | `tests/e2e/t09-diwan-today.spec.ts` | Before: `Route is already handled!` (`r04-before.log`, exit 1). After: **9 / 9 passed** (43.9s) on fresh migrated disposable DB (`r04-after.log`, exit 0). |

### 7.2 Design Improvements Implemented (`V01`–`V05`)

| ID | Change & Behavior | Owned Paths | Verified Measurement (`b1061f1`) |
| --- | --- | --- | --- |
| **V01** | Consolidated court-conflict alerts via `buildConsolidatedTodayAlerts` into a single non-redundant banner + compact counters. | `src/lib/diwan-today.ts`, `src/components/productivity/today-view.tsx` | `/today` alert region reduced from `4` stacked items (`b137ac6`) to `2` compact items (`b1061f1`). |
| **V02** | Compact mobile/tablet `/today` header & alert chips so the featured hearing CTA sits completely above `mobile-bottom-nav` in the first viewport. | `src/components/productivity/today-view.tsx` | `390×844` `«تسجيل النتيجة»`: `top=793, bottom=837 (fullyAboveBottomBar=false, hitSelf=false)` before -> `top=579, bottom=623 (fullyAboveBottomBar=true, hitSelf=true)` after; `768×1024`: `top=583, bottom=627 (fullyAboveBottomBar=true, hitSelf=true)`. |
| **V03** | Collapsible `toggle-advanced-filters` on `< 640px` keeping search, count, and the first matter card above the fold at `390×844`. | `src/components/matters/matter-list-client.tsx`, `DESIGN.md` | Verified in `tests/e2e/t06-diwan-filters.spec.ts` and `after-b1061f1/matters-390.png`. |
| **V04** | Global `quick-add-sheet` Radix Dialog (bottom sheet `< 640px`, centered modal `>= 640px`) + `/tasks?create=1` client navigation via `useSearchParams()` and `<Suspense>`. | `src/components/layout/app-header.tsx`, `src/components/productivity/tasks-view.tsx`, `src/app/(app)/tasks/page.tsx` | Verified in `t04-10-diwan-shell.spec.ts` (Tab containment, Escape focus return, body scroll lock, dirty-form guard, OWNER `/tasks?create=1`, MAINTAINER denial) & Support 2 audit (`PASS`). |
| **V05** | `>= 14px` (`0.875rem`) labels and `>= 44×44` touch targets on `mobile-bottom-nav` and `diwan-month-navigator` calendar days. | `src/components/layout/mobile-bottom-nav.tsx`, `src/components/productivity/today-view.tsx` | Support 2 measured `navMinFontPx=14`, `navTouchFail=0`, `calMinFontPx=14`, `calWeekdayMinFontPx=14`, `calTouchFail=0`, `lastDayFocused=true`, `prefers-reduced-motion: 0/88`. |

### 7.3 Reassessed D01–D20 Impact

- **D03 / D04 / D16 / D17 / D19 / D20**: Upgraded from conditional/pre-fix to **PASS** on `b1061f1` after eliminating all 8 `b137ac6` clipped controls (`0 / 78` clipped, `0 / 78` overflow), fixing R01 SSR & midnight rollover, moving the `390×844` featured hearing CTA cleanly above `mobile-bottom-nav`, adding collapsible mobile filters & `quick-add-sheet`, and proving R04 9/9 repeatability. All other D-items remain **PASS** (`D13` physical print remains `NOT RUN`).

### 7.4 Round 1 Agency Agent Evidence

| Role/profile | Native conversation ID | Definition path | Loaded profile path/name/hash | Owned/examined paths | Inspected SHA | Result and evidence |
| --- | --- | --- | --- | --- | --- | --- |
| `agency-frontend-developer` (Lead) | `7c2983c8-ed84-4ddb-b170-d1cf172f2b3a` | `.agents/agents/agency-frontend-developer.md` | `.agents/skills/engineering-frontend-developer/SKILL.md` / `agency-frontend-developer` / `69D473C132831E0861BBF3CC50BB933C1DC231D74872B08731C3B453D79925F0` | `src/lib/diwan-today.ts`, `src/modules/productivity/service.ts`, `src/app/(app)/today/page.tsx`, `src/app/(app)/tasks/page.tsx`, `src/components/**`, `DESIGN.md` | `b137ac6`, `084d87f`, `5e76919`, `5be389c`, `b1061f1` | Implemented R01–R03 & V01–V05 across Checkpoints A/B and reconciled Support 1 (`/tasks?create=1`) & Support 2 (`today-view.tsx` `renderHearingCard` 320px clips); independently reviewed Support 1's 4 test files (**PASS**). |
| `agency-test-automation-engineer` (Support 1) | `feea9814-f77c-4958-add0-436c1242a179` | `.agents/agents/agency-test-automation-engineer.md` | `.agents/skills/testing-test-automation-engineer/SKILL.md` / `agency-test-automation-engineer` / `AF5A9B7EF8ECEDF45988AE39EE169050B036037466A4D7FC4BF476FAD847CAB4` | `tests/unit/diwan-today-helpers.test.ts`, `tests/e2e/t09-diwan-today.spec.ts`, `tests/e2e/t06-diwan-filters.spec.ts`, `tests/e2e/t04-10-diwan-shell.spec.ts` | `5e76919`, `5be389c` | Added/updated 4 test files covering R01–R04 & V01–V05 (`diwan-today-helpers` 12/12, `t09` 31/31, `t06` 33/33, `t04` 58/58, R04 9/9) and proved negative detection. |
| `agency-accessibility-auditor` (Support 2, Read-Only) | `0489e865-42a2-4239-8fb9-cc4fb85bf1d3` | `.agents/agents/agency-accessibility-auditor.md` | `.agents/skills/testing-accessibility-auditor/SKILL.md` / `agency-accessibility-auditor` / `1B099D10CC4F82568DED01D9918CD63E24AD177702F5DC76B991E60E7EFF71DD` | Read-only audit on port `3496` across 13 routes (`[390,1], [320,1], [390,2], [320,2], [768,1], [1440,1]`) | `5e76919`, `5be389c`, `b1061f1` | Caught `today-view.tsx` `w=320, z=2` clips on `5e76919` & `5be389c`; re-verified **FINAL PASS** on `b1061f1`: **0 / 78 clipped controls**, **0 / 78 overflow**, V02/V04/V05 PASS, contrast (`13.47:1`, `9.67:1`, `6.16:1`), `prefers-reduced-motion: 0/88`. |

### 7.5 Round 1 Local Verification Totals (`b1061f1`)

- **Lint / Typecheck / Production Build**: `npm run lint` (0 errors, 4 baseline warnings), `npm run typecheck` (exit 0), `NODE_ENV=production npm run build` (exit 0, 39/39 pages).
- **Unit (`npm test`)**: **606 passed** across **40 / 40 files** (`tests/unit/diwan-today-helpers.test.ts` **12 / 12**).
- **Integration (`npm run test:integration`)**: **46 / 48 files (476 / 478)** passed on shared `lawoffice_test`; the 2 remaining files (`matter-comprehensive-regressions.test.ts` C03 which hit a stale `PracticeArea` row in shared `lawoffice_test`, and `startup-process.test.ts` R25) passed **22 / 22** in 18.75s against clean migrated `lawoffice_diwan_r1_after_test`.
- **Browser E2E (`t03`–`t18`)**: **268 passed** across all 18 suites (`t03`: 28, `t04`: 58, `t05`: 14, `t06`: 33, `t07`: 17, `t08`: 10, `t09`: 31, `t10`: 8, `t11`: 6, `t12`: 6, `t13`: 10, `t14`: 4, `t15a`: 4, `t15b`: 5, `t15c`: 5, `t16`: 3, `t17`: 18, `t18`: 8; note: `t17` `mobile-390` timed out once during a Windows host sleep in the first batch and passed 18/18 on re-run alongside `t18` 8/8).
- **R04 9/9 Repeatability**: **9 / 9 passed** (43.9s) on fresh migrated disposable DB (`lawoffice_diwan_r1_r04_test`).
- **Explicit `NOT RUN` Limits**: Screen readers (NVDA/JAWS/VoiceOver), physical mobile/tablet devices, physical A4 printing, and lawyer pilot acceptance.

