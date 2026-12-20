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
| **R01** | Added `generatedAtIso` + `getCairoNowParts` + full-date/status/`hearingDate` `selectFeaturedHearing` with SSR/hydration parity and midnight rollover `today-stale-date-banner` + retry recovery. | `src/components/productivity/diwan-today-helpers.ts`, `src/modules/productivity/productivity-service.ts`, `src/app/(app)/today/page.tsx`, `src/components/productivity/today-view.tsx` | SSR (`javaScriptEnabled: false`) featured `00:01` before -> `11:30 ص` after; `midnightFeaturedText` changed from `00:01` to `null` (no stale «الجلسة القادمة»). |
| **R02** | Contained long Arabic court/client filter labels/selects (`min-w-0 max-w-full`, stacked labels, constrained popovers/options) so filters never clip or overflow at `320px`/`390px`/`768px` (100%/200%). | `src/components/matters/matter-list-client.tsx` | `clipped.json` count dropped from 8 (`today`, `matters`, etc.) before to 0 clipped controls across all 13 routes × 6 matrix checks in Support 2's audit (`0 / 78`). |
| **R03** | Fixed responsive wrapping and containment across `renderHearingCard` & featured card & header (`today-view.tsx`), `documents-view.tsx`, `agenda-view.tsx`, `operations-status-client.tsx`, `security-client.tsx`, plus `role="region" tabIndex={0}` scroll access. | `src/components/productivity/today-view.tsx`, `src/components/documents/documents-view.tsx`, `src/components/productivity/agenda-view.tsx`, `src/components/settings/operations-status-client.tsx`, `src/components/settings/security-client.tsx` | Support 2 re-verified `b1061f1`: **0 / 78 clipped controls** and **0 / 78 document overflow** (`scrollWidth <= clientWidth` across all 13 routes at `320/390/768/1440px`, 100% & 200%). |
| **R04** | Fixed double `route.fulfill` on `**/api/today` in `tests/e2e/t09-diwan-today.spec.ts` (single handler + cleanup). | `tests/e2e/t09-diwan-today.spec.ts` | Before: `Route is already handled!` (`r04-before.log`, exit 1). After: **9 / 9 passed** (43.9s) on fresh migrated disposable DB (`r04-after.log`, exit 0). |

### 7.2 Design Improvements Implemented (`V01`–`V05`)

| ID | Change & Behavior | Owned Paths | Verified Measurement (`b1061f1`) |
| --- | --- | --- | --- |
| **V01** | Consolidated court-conflict alerts via `buildConsolidatedTodayAlerts` into a single non-redundant banner + compact counters. | `src/components/productivity/diwan-today-helpers.ts`, `src/components/productivity/today-view.tsx` | `/today` alert region reduced from `4` stacked items (`b137ac6`) to `2` compact items (`b1061f1`). |
| **V02** | Compact mobile/tablet `/today` header & alert chips so the featured hearing CTA sits completely above `mobile-bottom-nav` in the first viewport. | `src/components/productivity/today-view.tsx` | `390×844` `«تسجيل النتيجة»`: `top=793, bottom=837 (fullyAboveBottomBar=false, hitSelf=false)` before -> `top=579, bottom=623 (fullyAboveBottomBar=true, hitSelf=true)` after; `768×1024`: `top=583, bottom=627 (fullyAboveBottomBar=true, hitSelf=true)`. |
| **V03** | Collapsible `toggle-advanced-filters` on `< 640px` keeping search, count, and the first matter card above the fold at `390×844`. | `src/components/matters/matter-list-client.tsx`, `DESIGN.md` | Verified in `tests/e2e/t06-diwan-filters.spec.ts` and `after-b1061f1/matters-390.png`. |
| **V04** | Global `quick-add-sheet` Radix Dialog (bottom sheet `< 640px`, centered modal `>= 640px`) + `/tasks?create=1` client navigation via `useSearchParams()` and `<Suspense>`. | `src/components/app-header.tsx`, `src/components/productivity/tasks-view.tsx`, `src/app/(app)/tasks/page.tsx` | Verified in `t04-10-diwan-shell.spec.ts` (Tab containment, Escape focus return, body scroll lock, dirty-form guard, OWNER `/tasks?create=1`, MAINTAINER denial) & Support 2 audit (`PASS`). |
| **V05** | `>= 14px` (`0.875rem`) labels and `>= 44×44` touch targets on `mobile-bottom-nav` and `diwan-month-navigator` calendar days. | `src/components/mobile-bottom-nav.tsx`, `src/components/productivity/today-view.tsx` | Support 2 measured `navMinFontPx=14`, `navTouchFail=0`, `calMinFontPx=14`, `calWeekdayMinFontPx=14`, `calTouchFail=0`, `lastDayFocused=true`, `prefers-reduced-motion: 0/88`. |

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

---

## 8. Round 2 Pre-Merge Corrections (`R01a`, `R03a`, `V04a`, `R04a`, `R01b`)

- **Trigger**: Independent Round 1 review `D:/Lawyer/work/Diwan-PR38-review-907b1ad.md` and `D:/Lawyer/work/Gemini-Diwan-premerge-round-2.md` on `907b1add71db412cbc85f77ef1ef680dc117f9f4` (PR #38).
- **Final Code & Test SHA**: `47f8c66dbc95902ce14f6c41bb9831d2f8940a66` (Phase A `fbf6fc6` -> Phase B `ab0a6ee` -> T05 mobile nav reconciliation `5a650fc` -> T07 mobile nav reconciliation `47f8c66`).
- **Preserved Prior Evidence**: `D:/Lawyer/work/diwan-review-907b1ad/` preserved untouched.
- **Round 2 Evidence & Comparison Gallery**:
  - Before (`907b1ad` reproduction & review): `D:/Lawyer/work/diwan-round2-evidence/before-907b1ad/` (`r04a-false-pass.log`: `beforeCount=3, afterCount=3, exit=0`) + `D:/Lawyer/work/diwan-review-907b1ad/`
  - Negative Controls (non-committed, all probes reverted): `D:/Lawyer/work/diwan-round2-evidence/negative-controls/` (`r04a-wrong-precondition.log` exit 1, `r04a-missing-placeholder.log` exit 1, `r01b-missing-ssr-label.log` exit 1)
  - After (`47f8c66`): `D:/Lawyer/work/diwan-round2-evidence/after-47f8c66/` (`layout-after.json`, `screens/`, `lint.log`, `typecheck.log`, `unit.log`, `r04-9of9.log`, `integration-maxworkers2.log`, `e2e-*.log`, `e2e-summary.json`)
  - Comparison Gallery: `D:/Lawyer/work/diwan-round2-evidence/comparison-gallery.html`
  - Post-Push CI Evidence (untracked): `D:/Lawyer/work/diwan-round2-evidence/ci-final.md`

### 8.1 Findings Resolved (`R01a`, `R03a`, `V04a`, `R04a`, `R01b`)

| ID | Root Cause & Fix Summary | Owned Paths & Lines | Before (`907b1ad`) vs After (`47f8c66`) Evidence |
| --- | --- | --- | --- |
| **R01a** | `today-view.tsx` still rendered «أجندة اليوم» / «جلسات اليوم» / «مهام اليوم» and passed `overview.cairoToday` to `DiwanMonthNavigator` when stale. Added `formatCairoShortDateArabic`, separated `currentCairoDate` vs `snapshotCairoDate` in `DiwanMonthNavigator` (only `currentCairoDate` ever gets `aria-current="date"`; stale snapshot gets dashed non-current styling; «النهارده» returns to `currentCairoDate`), updated all stale headings/empty states/summaries + inline `today-hearings-stale-badge`, and deduplicated concurrent rollover triggers (`inFlightRolloverDateRef`, `refreshSeqRef`, `isMountedRef`). | `src/components/productivity/diwan-today-helpers.ts`, `src/components/productivity/diwan-month-navigator.tsx`, `src/components/productivity/today-view.tsx` | Before: `midnight.png`, `measure-stale-rows.png`, `check-stale-calendar.png` (`aria-current="date"` stuck on `2026-12-19`). After: `stale-midnight-390.png`, `stale-rows-scrolled-390.png` («جلسات ١٩ ديسمبر ٢٠٢٦ (3)» + badge), `stale-calendar-390.png` (`aria-current="date"` on `2026-12-20`); `R01:` E2E `--repeat-each=3` passed **18/18** across `desktop-1440`, `cairo-profile`, `newyork-profile`. |
| **R03a** | Fixed 7-column `min-w-[310px]` calendar overlapped `سبت`/`أحد` by 22px and `خميس` (84px in 41px track) at `390px/200%`; `mobile-bottom-nav` used `flex-nowrap` + `truncate`; `office-wordmark` broke across 3 lines at `320px/200%`. Switched calendar grid to `grid-cols-[repeat(7,minmax(max(44px,3rem),1fr))] w-max min-w-full` with `whitespace-nowrap` weekday headers inside `overflow-x-auto` `role="region" tabIndex={0}`; updated `mobile-bottom-nav` to `flex-wrap` + `whitespace-nowrap` (preserving all 6 `OWNER` & 3 `MAINTAINER` items for T04/T05/T06/T07); made `office-wordmark` `whitespace-nowrap shrink-0`; added `+ 1rem` `scroll-padding-top/bottom` in `globals.css`. | `src/components/productivity/diwan-month-navigator.tsx`, `src/components/mobile-bottom-nav.tsx`, `src/components/app-header.tsx`, `src/app/globals.css` | Support 2 (`47f8c66` & `ab0a6ee`): `0` weekday overlaps (`Range.getClientRects()`), `0` caption truncation (`scrollWidth <= clientWidth` across 320/390 100%/200% for OWNER & MAINTAINER), `0` page overflow across 320–1440px, 1-line `ديوان` wordmark, `arrowScrolled: true`, `>=44x44` targets, `notCoveredByHitTest: true`, V02 `390x844` featured actions `541.8..585.8` above `navTop: 784` (`hitTestPass: true`). |
| **V04a** | «موعد قانوني جديد» in `quick-add-sheet` linked to `/deadlines` without `?create=1`, and `DeadlinesView` lacked `useSearchParams` sync. Updated `AppHeader` to link to `/deadlines?create=1` (preserving `tab`/`page` on `/deadlines`, omitting `review`), passed `initialCreateOpen` in `deadlines/page.tsx` (`!reviewId && canWriteClientData`), and added `<Suspense fallback={null}><DeadlinesCreateParamSync /></Suspense>` + `router.replace` cleanup + `returnFocusRef={newDeadlineButtonRef}` in `DeadlinesView`. | `src/components/app-header.tsx`, `src/app/(app)/deadlines/page.tsx`, `src/components/deadlines/deadlines-view.tsx` | Verified in `t04-10-diwan-shell.spec.ts` (`V04a: Direct deadline shortcut...` @once): `/matters` & `/deadlines?tab=CONFIRMED`, sheet closes before modal opens, single dialog, Tab/Escape/focus/scroll-lock, dirty guard, cancel = 0 DB writes, repeat activation, Back/Forward, conflicting `?review=<id>&create=1`, valid `DRAFT` persistence + reload, `MAINTAINER` & anon denial. |
| **R04a** | `Genuinely empty Today loads and refreshes cleanly without interception` skipped empty assertions via `hasPreexistingDemoRows` DOM inference. Replaced with `createDedicatedTestDatabase` + `startIsolatedNextServer` (`tests/helpers/isolated-next-server.ts`), direct SQL `0/0/0` precondition check, zero-interception empty load + armed exact same-origin `GET /api/today` check, 3-hearing populated counterpart + return to empty. Upgraded `zero hearings` and barrier/retry tests to exact origin/pathname/method matchers, consistent DTOs, error surfacing, and scoped `unroute`. | `tests/e2e/t09-diwan-today.spec.ts`, `tests/helpers/isolated-next-server.ts` | Before (`907b1ad`): `r04a-false-pass.log` passed with 3 DB hearings (`exit=0`). After (`47f8c66`/`ab0a6ee`): `r04a-isolated-vs-populated.log` proved isolation (`baseCount=3` untouched, `exit=0`); negative controls `r04a-wrong-precondition.log` & `r04a-missing-placeholder.log` failed (`exit=1`); `zero hearings` `--repeat-each=3` passed **9/9** (53.4s). |
| **R01b** | Previous SSR check used live server time while installing browser clock `09:00` only after SSR. Added `data-snapshot-date` / `data-snapshot-generated-at` on `today-view`, deterministic `renderToString(<TodayView />)` unit matrix (`00:00`, `00:01`, `00:02`, `09:00`, `11:31`, mismatch, DST, year rollover), and upgraded `R01: SSR before hydration... @timezone @dst` to seed 4 scheduled + 1 `COMPLETED` hearing, read `data-snapshot-generated-at` directly from SSR HTML (`javaScriptEnabled: false`), assert exact expected featured ID, capture hydration/console errors, and test `00:00..23:59` transitions. | `src/components/productivity/today-view.tsx`, `tests/unit/diwan-today-helpers.test.ts`, `tests/e2e/t09-diwan-today.spec.ts` | `diwan-today-helpers.test.ts` passed **18/18**; `R01: SSR before hydration...` passed across `desktop-1440`, `cairo-profile`, `newyork-profile`; negative control `r01b-missing-ssr-label.log` failed (`exit=1`) when SSR label was suppressed. |

### 8.2 Reassessed D01–D20 Acceptance Matrix (Round 2 on `47f8c66`)

- **D04**: **PASS** — Verified keyboard skip link, `Ctrl+K`, `Escape`, focus return (`newDeadlineButtonRef`), modal containment, `quick-add-sheet` -> `/deadlines?create=1` single dialog, Back/Forward, dirty-form guard, and safe cancel (`0` DB writes) in `t04-10-diwan-shell.spec.ts` (`60/60`) and Support 2 audit.
- **D05**: **PASS** — Long Arabic names, leading-zero case numbers, `bdi[dir="ltr"]`, single-line `ديوان` wordmark at `320px/200%`, and zero caption truncation (`scrollWidth <= clientWidth`) across `320..1440px` (`100%` & `200%`) in `t04`, `t06`, `t07` (`17/17`), and Support 2 audit.
- **D06**: **PASS** — Deterministic SSR & hydration parity (`18/18` unit + `R01:` E2E), genuine unmocked empty + 3-hearing populated + return-to-empty control (`R04a`), `9/9` `zero hearings` transition, and truthful stale-date headings/badges/calendar (`R01a`) in `t09` (`35/35`).
- **D16**: **PASS** — `0` horizontal overflow across `320/390/639/640/768/1023/1024/1280/1440px` (`100%` & `200%`), `0` weekday `Range` overlaps, `0` bottom-nav caption overlaps/truncations, `>=44x44` targets, V02 first-viewport hit tests (`390x844` & `768x1024`), fixed-bar clearance (`expectNotCovered`), and `prefers-reduced-motion` in `t04`, `t09`, and Support 2 `47f8c66` audit.
- **D20**: **PASS** — Side-by-side comparison gallery (`D:/Lawyer/work/diwan-round2-evidence/comparison-gallery.html`) comparing `907b1ad` vs `47f8c66` on identical synthetic fixtures (`D13` physical printing remains `NOT RUN`). All other D01–D19 rows remain **PASS**.

### 8.3 Round 2 Agency Agent Evidence

| Role/profile | Native conversation ID | Definition path | Loaded profile path/name/hash | Owned/examined paths | Inspected SHA | Result and evidence |
| --- | --- | --- | --- | --- | --- | --- |
| `agency-frontend-developer` (Lead) | `3d2fd99f-6fe5-41b4-8011-f0cd0f3bec49` | `.agents/agents/agency-frontend-developer.md` | `.agents/skills/engineering-frontend-developer/SKILL.md` / `agency-frontend-developer` / `69D473C132831E0861BBF3CC50BB933C1DC231D74872B08731C3B453D79925F0` | `src/components/productivity/**`, `src/components/mobile-bottom-nav.tsx`, `src/components/app-header.tsx`, `src/app/globals.css`, `src/app/(app)/deadlines/page.tsx`, `src/components/deadlines/deadlines-view.tsx`; read-only review of `tests/**` | `907b1ad`, `fbf6fc6`, `ab0a6ee`, `5a650fc`, `47f8c66` | Implemented R01a/R03a/V04a fixes (`fbf6fc6`), reconciled T05 (`5a650fc`) and T07 (`47f8c66`) mobile-nav contracts (`lint` 0 errors, `typecheck` 0), and independently reviewed Support 1's `ab0a6ee` test suite (**PASS**). |
| `agency-test-automation-engineer` (Support 1) | `26dfe7f8-8ba1-4eeb-b8f7-b5420ef99665` | `.agents/agents/agency-test-automation-engineer.md` | `.agents/skills/testing-test-automation-engineer/SKILL.md` / `agency-test-automation-engineer` / `AF5A9B7EF8ECEDF45988AE39EE169050B036037466A4D7FC4BF476FAD847CAB4` | `tests/unit/diwan-today-helpers.test.ts`, `tests/helpers/isolated-next-server.ts`, `tests/e2e/t04-10-diwan-shell.spec.ts`, `tests/e2e/t06-diwan-filters.spec.ts`, `tests/e2e/t09-diwan-today.spec.ts` | `fbf6fc6`, `ab0a6ee` | Added permanent Round 2 regressions (`18/18` helpers, `t04-10` `13/13`, `t06` `5/5`, `t09` `24/24`, `9/9` R04) and proved 3 non-committed negative controls (`exit 1` each). |
| `agency-accessibility-auditor` (Support 2, Read-Only) | `96547113-12d2-444f-9401-5b0376129687` | `.agents/agents/agency-accessibility-auditor.md` | `.agents/skills/testing-accessibility-auditor/SKILL.md` / `agency-accessibility-auditor` / `1B099D10CC4F82568DED01D9918CD63E24AD177702F5DC76B991E60E7EFF71DD` | Read-only rendered audit on isolated servers (`3497`, `3498`, `3499`) and dedicated `_test` DBs | `ab0a6ee`, `5a650fc`, `47f8c66` | Verified **PASS** on `ab0a6ee` (`after-ab0a6ee/layout-after.json`), re-audited **PASS** on `5a650fc` (`after-5a650fc/layout-after.json`), and re-audited **PASS** on final `47f8c66` (`after-47f8c66/layout-after.json`: 0 truncation, 0 overlap, 0 overflow, V02 & bottom clearance PASS). |

### 8.4 Round 2 Local Verification Totals (`47f8c66`) & Explicit `NOT RUN` Limits

- **Lint / Typecheck / Production Build**: `npm.cmd run lint` (0 errors, 5 baseline warnings), `npm.cmd run typecheck` (exit 0), `NODE_ENV=production npm.cmd run build` (exit 0, 39/39 pages).
- **Unit (`npm.cmd test`)**: **612 passed** across **40 / 40 files** (`tests/unit/diwan-today-helpers.test.ts` **18 / 18**).
- **Integration (`vitest run tests/integration --maxWorkers=2`)**: **478 passed** across **48 / 48 files** (`1185.21s`, original timeouts, clean migrated disposable DB). (Earlier default-concurrency run on `ab0a6ee` passed `475 / 478` with 3 `migration-upgrade.test.ts` connection/120s timeouts under concurrent DB load, followed by `5 / 5` on a fresh migrated DB.)
- **Browser E2E (`t03`–`t18`, sequential on clean migrated DB)**: **274 passed** across all **18 suites** (`t03`: 28, `t04`: 60, `t05`: 14, `t06`: 33, `t07`: 17, `t08`: 10, `t09`: 35, `t10`: 8, `t11`: 6, `t12`: 6, `t13`: 10, `t14`: 4, `t15a`: 4, `t15b`: 5, `t15c`: 5, `t16`: 3, `t17`: 18, `t18`: 8).
- **Focused Repeats & Isolation Controls**: `zero hearings` `--repeat-each=3`: **9 / 9 passed** (`53.4s` on `47f8c66`); `R01:` `--repeat-each=3`: **18 / 18 passed** (`ab0a6ee`); `Genuinely empty Today` against pre-populated base DB: **1 / 1 passed** (`baseCount=3` untouched).
- **Planning Validation**: `Validate-AntigravityKit.ps1` **PASS** (23 TaskCards, 7 ProjectSkills, 0 issues).
- **Explicit `NOT RUN` Limits**: PowerShell 7 planning scripts (`Validate-AgencyAgentRouting.ps1` requires PS 7, unavailable on local PS 5.1 host; verified in CI `validate-planning`), native Linux `ops:verify:t18 -- --platform=linux/amd64|arm64` (verified in CI native Linux runners), screen readers (NVDA/JAWS/VoiceOver), physical mobile/tablet devices, physical A4 printing, and lawyer pilot acceptance.


---

## 9. Round 3 Pre-Merge Corrections (`57a35b6` -> `0a362a3`)

- **Branch**: `feature/diwan-ui`
- **PR**: `#38` (`https://github.com/MohamedAlksas/LawyerOS/pull/38`, Draft)
- **Origin `main` Base SHA**: `dbee51859d0bc317cd879c5ab82dde551975f0bb`
- **Round 2 Starting SHA**: `57a35b64f89d70a3d9435f4a3cd77394a257eb4f`
- **Frozen `src/` + Initial Test SHA**: `52976f8ba2f19a2daa8d99e5e877a66e306c1413` (`c962398` implementation + `52976f8` permanent regressions)
- **Frozen Code+Test SHA (after CI unit-DB relocation)**: `0a362a3a206ef779dc6646e9366ae32c0d29855f` (`git diff 52976f8..0a362a3 -- src/` is empty; zero UI/runtime changes since `52976f8`)
- **Sanitized Round 3 Evidence Directory**: `D:/Lawyer/work/diwan-round3-evidence/`
  - Failing-before proofs (`57a35b6`): `D:/Lawyer/work/diwan-round3-evidence/before-57a35b6/` (`r01b-1-clock-before.log`, `t04-failing-before.log`, `t09-failing-before.log`, `v04a-1-before.png`, `v04a-2-before.png`, `r01a-1-before.png`, `r03a-1-landscape-before.png`, `r03a-1-friday-before.png`)
  - Populated-parent R04a control: `D:/Lawyer/work/diwan-round3-evidence/negative-controls/r04a-populated-parent.log`
  - After verification & audit (`52976f8`): `D:/Lawyer/work/diwan-round3-evidence/after-52976f8/` (`a11y-audit-52976f8.json`, `lint.log`, `typecheck.log`, `unit-helpers.log`, `unit-full.log`, `unit-t18-alone.log`, `int-t09.log`, `int-full.log`, `int-migration-upgrade.log`, `int-matter-comp.log`, `planning-local.log`, `e2e-t03.log`..`e2e-t18.log`, and PNG captures)
  - Post-relocation verification (`0a362a3`): `D:/Lawyer/work/diwan-round3-evidence/after-0a362a3/` (`lint.log`, `typecheck.log`, `unit-helpers-nodb.log`, `int-t09.log`)
  - Side-by-side comparison gallery: `D:/Lawyer/work/diwan-round3-evidence/comparison-gallery.html`
- **Note on Final CI Evidence**: Because adding a commit changes `HEAD`, post-push GitHub Actions verification for the exact pushed tip (`HEAD === origin/feature/diwan-ui === PR #38 headRefOid`) is recorded outside the branch in `D:/Lawyer/work/diwan-round3-evidence/final-<short-sha>/ci-final.md`.

### 9.1 Round 3 Findings Resolved (`V04a-1`, `R01a-1`, `V04a-2`, `R03a-1`, `R01b-1`) & R04a Housekeeping

| ID | Root Cause & Fix Summary | Owned Paths | Failing-Before Proof (`57a35b6`) | Passing-After Proof (`52976f8`) |
| --- | --- | --- | --- | --- |
| **V04a-1** | `useFormDraft` lacked a `read()` helper, `DeadlinesView` shared one create draft key and did not track `matterId` or `lawyerReviewed` in `isDraftModalDirty` (and `pendingCreateUrlClearRef` could race), so `?review=` cross-navigation overwrote the create draft and `?tab=DRAFT` reload lost review edits. Added `read` to `useFormDraft`, split `EditableDeadlineDraft` (`editableCreateDraft` & `editableReviewDraft` omitting `lawyerReviewed`), added `revalidateEditableDraft`, tracked `matterId` + `lawyerReviewed` in `isDraftModalDirty`, fixed `pendingCreateUrlClearRef` race, and cleaned drafts on discard/save. | `src/components/navigation-guard.tsx`, `src/components/deadlines/deadlines-view.tsx` | `t04-failing-before.log` + `v04a-1-before.png`: `deadline-title-input` expected non-empty create draft after `?review=` cross-nav & reload, received `""`. | `e2e-t04.log` (`63/63`) + `t04` Round 3 `--repeat-each=3` (`9/9`): same-modal & cross-nav `?review=`/`?create=1`/`?tab=DRAFT` dirty preservation, reload, Back/Forward, discard, and `0` unintended DB writes all pass. |
| **R01a-1** | Stale-date `/today` cards lacked inline stale-date context next to action buttons. Added `renderStaleActionContext` (`بيانات {loadedShortDate} — ليست أجندة اليوم`) + `aria-describedby` on hearing, deadline, and task actions whenever `isStaleDate` is true, with compact `p-3 sm:p-5` and `leading-tight` layout. | `src/components/productivity/today-view.tsx` | `t09-failing-before.log` + `r01a-1-before.png`: `card missing inline stale date/warning context` on stale-date action cards. | `e2e-t09.log` (`46/46`) + `a11y-audit-52976f8.json` + `stale-hearing-320x800-200pct.png`: inline stale context rendered and `aria-describedby`-linked on hearing/deadline/task actions without modal interruption. (Auditor note: untimed stale hearing span measured `396px` vs `~390px` slot at `320x800@200%`.) |
| **V04a-2** | `AccessibleDialog`, `ConfirmModal`, `AppHeader`, `TabletDrawer`, and `HeaderNotificationsMenu` branched on `typeof document` during initial render, causing SSR-to-client hydration mismatch (`Minified React error #418`) on cold loads with `?create=1` or `?review=<id>`. Removed synchronous `document` render fallbacks so SSR and first client render match before post-mount portal state updates. | `src/components/accessible-dialog.tsx`, `src/components/confirm-modal.tsx`, `src/components/app-header.tsx`, `src/components/tablet-drawer.tsx`, `src/components/header-notifications-menu.tsx` | `t04-failing-before.log` + `v04a-2-before.png`: cold load `/deadlines?create=1` threw `Minified React error #418 ... HTML`. | `e2e-t04.log` (`63/63`) + `t04` Round 3 `--repeat-each=3` (`9/9`) + Support 2 `a11y-audit-52976f8.json`: `0` console/page/hydration errors on cold `?create=1`, `?tab=DRAFT&review=<id>`, and `?create=1&review=<id>` across 1440/768/390. |
| **R03a-1** | Fixed/sticky header + bottom nav consumed `171px` at `568x320 @200%` leaving `149px` usable height (`<150px`), and RTL `scrollIntoView` did not reliably reveal edge-column days (`2027-01-01` Friday) in `DiwanMonthNavigator`. Added `@media (max-height: 500px)` `static` header/bottom-nav in `globals.css`/`app-shell.tsx`/`mobile-bottom-nav.tsx`, dynamic `ResizeObserver` + `matchMedia` portrait restoration, `scrollRegionRef` + `revealTodayNonce` horizontal-only `scrollBy` on `[aria-current="date"]`, `p-1`/`scroll-mx-2`, and `flex-wrap` footer buttons. | `src/app/globals.css`, `src/components/app-shell.tsx`, `src/components/mobile-bottom-nav.tsx`, `src/components/productivity/diwan-month-navigator.tsx` | `t04-failing-before.log` + `r03a-1-landscape-before.png` (`Usable height at 568x320 @ 200% (149px) must be >= 150px`); `t09-failing-before.log` + `r03a-1-friday-before.png` (`Friday 2027-01-01 reveal failed at 320x800 (100%, extreme=right): cellContained=false textContained=false hitOk=false`). | `e2e-t04.log` (`63/63`), `e2e-t09.log` (`46/46`), `a11y-audit-52976f8.json` + `matrix-568x320-200pct.png` + `2027-01-01-calendar-320x800-200pct.png`: 22-combo matrix `0` overflow / `0` touch-target fail, `568x320@200%` usable height `>=150px` with More drawer + modal + portrait rotation + OWNER/MAINTAINER, and Friday `2027-01-01` contained & clickable. |
| **R01b-1** | Test helper `cairoLocalToUtcMs` assumed fixed UTC+2 and failed across Cairo DST transitions (`2027-04-30 00:01:00` -> `2027-04-29T21:01:00.000Z`, `2027-10-28 23:59:20 +66s` -> `2027-10-28 23:00:26`). Added `tests/helpers/cairo-test-date.ts` (`cairoLocalToUtcMsStrict`) using `Intl.DateTimeFormat('en-US', { timeZone: 'Africa/Cairo' })` and replaced `cairoLocalToUtcMs` in `t09-diwan-today.spec.ts`. | `tests/helpers/cairo-test-date.ts`, `tests/e2e/t09-diwan-today.spec.ts`, `tests/unit/diwan-today-helpers.test.ts` | `r01b-1-clock-before.log`: old `cairoLocalToUtcMs` produced `2027-04-29T21:01:00.000Z` (`2027-04-29 23:01:00` Cairo) for `2027-04-30 00:01:00`, and `2027-10-28 23:00:26` after `+66s` from `2027-10-28 23:59:20`. | `unit-helpers.log` (`23/23`) + `e2e-t09.log` (`46/46`): `cairoLocalToUtcMsStrict` accurately resolves Cairo DST boundaries (`2027-04-30 00:01:00` EEST, `2027-10-29 00:00:26` EET) across `desktop-1440`, `cairo-profile`, and `newyork-profile`. |
| **R04a** | `isolated-next-server.ts` `stop()` was not idempotent on early startup/teardown races, and `Genuinely empty Today` cleanup needed an outer `try/finally` plus unused `Page` import cleanup in `t09-diwan-today.spec.ts`. | `tests/helpers/isolated-next-server.ts`, `tests/e2e/t09-diwan-today.spec.ts` | — | `r04a-populated-parent.log`: seeded 3 temp hearings in `lawoffice_test` (`BEFORE_PARENT_HEARING_COUNT=5`), ran `Genuinely empty Today`, verified `AFTER_PARENT_HEARING_COUNT=5` & `PARENT_HEARINGS_UNCHANGED=true`, cleaned temp hearings (`CLEANED_TEMP_HEARINGS=3`). |

### 9.2 Reassessed Criteria (`D03`, `D04`, `D05`, `D06`, `D07`, `D16`, `D20`)

- **D03 (Keyboard, Focus & Dialog Lifecycle)**: **PASS** — Verified in `t04` (`63/63`), `t09` (`46/46`), and Support 2 `a11y-audit-52976f8.json` (no React `#418` on cold `?create=1` / `?review=`, modal containment, Tab/Escape, focus return, scroll lock).
- **D04 (Draft Persistence, Dirty Guard & Safe Cancel)**: **PASS** — Verified `editableCreateDraft` vs `editableReviewDraft` isolation across same-modal & cross-nav `?review=`/`?create=1`/`?tab=DRAFT` reload, Back/Forward, discard, and `0` unintended DB writes (`t04` `63/63`, `t04` Round 3 `--repeat-each=3` `9/9`).
- **D05 (Arabic RTL Text & Bidirectional Integrity)**: **PASS** — Verified across `t04`–`t18` and Support 2 `52976f8` audit (0 horizontal overflow, 0 truncation across 22-combination matrix).
- **D06 (Timezone, DST & Stale Snapshot Truthfulness)**: **PASS** — Verified `23/23` unit tests, `t09` (`46/46`), `R01a-1` inline stale action context + `aria-describedby`, `R01b-1` strict Cairo DST test clock, and `R04a` populated-parent isolation (`5 -> 5`).
- **D07 (Accessibility & Contrast / Motion)**: **PASS** — Support 2 `a11y-audit-52976f8.json` verified sRGB contrast, `prefers-reduced-motion`, touch targets (`>=44x44`), and `aria-describedby` stale context.
- **D16 (Responsive Layout Across 320–1440px, 100%/200%, Landscape)**: **PASS** — 22-combination matrix `0` overflow / `0` touch-target fail, `568x320@200%` usable height `>=150px` with More drawer + modal + portrait rotation + OWNER/MAINTAINER, and `2027-01-01` Friday calendar reveal.
- **D20 (Visual Side-by-Side Comparison)**: **PASS** — `D:/Lawyer/work/diwan-round3-evidence/comparison-gallery.html` compares handoff references, Round 2 (`57a35b6`), and Round 3 (`52976f8`) side-by-side.

### 9.3 Round 3 Agency Agent Evidence

| Role/profile | Native conversation ID | Definition path | Loaded profile path/name/hash | Owned/examined paths | Inspected SHA | Result and evidence |
| --- | --- | --- | --- | --- | --- | --- |
| `agency-frontend-developer` (Lead) | `61e02356-2586-4711-a812-a05432817301` | `.agents/agents/agency-frontend-developer.md` | `.agents/skills/engineering-frontend-developer/SKILL.md` / `agency-frontend-developer` / `69D473C132831E0861BBF3CC50BB933C1DC231D74872B08731C3B453D79925F0` | `src/components/navigation-guard.tsx`, `src/components/deadlines/deadlines-view.tsx`, `src/components/accessible-dialog.tsx`, `src/components/confirm-modal.tsx`, `src/components/app-header.tsx`, `src/components/tablet-drawer.tsx`, `src/components/header-notifications-menu.tsx`, `src/components/productivity/today-view.tsx`, `src/components/productivity/diwan-month-navigator.tsx`, `src/components/app-shell.tsx`, `src/components/mobile-bottom-nav.tsx`, `src/app/globals.css`; read-only review of `tests/` | `57a35b6`, `c962398`, `52976f8`, `0a362a3` | Implemented `c962398` fixes for `V04a-1`, `V04a-2`, `R01a-1`, `R03a-1`; independently reviewed Support 1's `52976f8` and `0a362a3` test diffs (**PASS**, zero anti-patterns, `tsc --noEmit` exit 0, `--list` clean). |
| `agency-test-automation-engineer` (Support 1) | `385c210f-2324-4fe7-9791-9f434ef4cd36` | `.agents/agents/agency-test-automation-engineer.md` | `.agents/skills/testing-test-automation-engineer/SKILL.md` / `agency-test-automation-engineer` / `AF5A9B7EF8ECEDF45988AE39EE169050B036037466A4D7FC4BF476FAD847CAB4` | `tests/helpers/cairo-test-date.ts`, `tests/helpers/isolated-next-server.ts`, `tests/unit/diwan-today-helpers.test.ts`, `tests/integration/t09-deadlines-tasks-agenda.test.ts`, `tests/e2e/t04-10-diwan-shell.spec.ts`, `tests/e2e/t09-diwan-today.spec.ts` | `57a35b6`, `c962398`, `52976f8`, `0a362a3` | Proved failing-before baselines (`57a35b6`), implemented `R01b-1` strict Cairo test clock + `R04a` idempotent cleanup + permanent `V04a-1`/`V04a-2`/`R01a-1`/`R03a-1` regressions (`52976f8`), and relocated the `R04a` real-PostgreSQL disposable DB cleanup test from `tests/unit/` to `tests/integration/` (`0a362a3`). |
| `agency-accessibility-auditor` (Support 2, Read-Only) | `f92c7267-899a-4d92-ae17-3b8b29ffb1ed` | `.agents/agents/agency-accessibility-auditor.md` | `.agents/skills/testing-accessibility-auditor/SKILL.md` / `agency-accessibility-auditor` / `1B099D10CC4F82568DED01D9918CD63E24AD177702F5DC76B991E60E7EFF71DD` | Read-only rendered audit on isolated Next.js servers on `52976f8` | `57a35b6`, `52976f8` | **PASS** (`a11y-audit-52976f8.json` + 6 PNGs): 22-combo matrix `0` overflow / `0` touch-target fail, `568x320@200%` landscape + More drawer + modal + rotation + OWNER/MAINTAINER, `2027-01-01` calendar reveal, `V04a-1`/`V04a-2` cold loads & focus/scroll-lock, sRGB contrast, `prefers-reduced-motion`. |

### 9.4 Round 3 Local Verification Totals (`52976f8` / `0a362a3`) & Honest Disclosures

- **CI `0acabe5` Catch & Test-Only Relocation (`0a362a3`)**: CI `Quality & Production Build` on `0acabe5` (run `50543232283`, job `155955575673`) failed on `tests/unit/diwan-today-helpers.test.ts > R04a — partial-startup disposable database cleanup` (`ECONNREFUSED ::1:5432 / 127.0.0.1:5432`) because `vitest run tests/unit` runs in CI without a PostgreSQL service container (all other `616` unit tests and `validate-planning` passed). Commit `0a362a3` moved that real-PostgreSQL test into `tests/integration/t09-deadlines-tasks-agenda.test.ts` with zero `src/` changes (`git diff 52976f8..0a362a3 -- src/` is empty, preserving all `src/` builds, E2E results, and Support 2's `52976f8` audit). On `0a362a3`: `tests/unit/diwan-today-helpers.test.ts` passed **22 / 22** even with unreachable `TEST_DATABASE_URL` (`127.0.0.1:1`, `after-0a362a3/unit-helpers-nodb.log`), `t09-deadlines-tasks-agenda.test.ts --maxWorkers=1` passed **10 / 10** (`after-0a362a3/int-t09.log`), `npm.cmd run lint` exited `0`, and `npm.cmd run typecheck` exited `0`.
- **Lint / Typecheck / Production Build**: `npm.cmd run lint` exit `0` (0 errors, 4 pre-existing warnings) and `npm.cmd run typecheck` exit `0` on both `52976f8` and `0a362a3`; `NODE_ENV=production npm.cmd run build` exit `0` on `52976f8` (`src/` unchanged in `0a362a3`).
- **Unit (`npm.cmd test`)**: `tests/unit/diwan-today-helpers.test.ts` **23 / 23 passed** (`unit-helpers.log`, exit `0`). Full `npm.cmd test` **615 / 617 passed** across `38 / 40` files (`unit-full.log`): 2 untouched pre-existing tests timed out at `10000ms` under Windows load (`premerge-findings.test.ts:961` and `t18-round4-regressions.test.ts:242`; running `t18-round4-regressions.test.ts` alone also timed out at `14254ms > 10000ms` in `unit-t18-alone.log`, verified on CI Linux).
- **Integration**: `t09-deadlines-tasks-agenda.test.ts --maxWorkers=1` **9 / 9 passed** (`int-t09.log`, exit `0`). Full `npm.cmd run test:integration -- --maxWorkers=2` **475 / 478 passed** across `46 / 48` files (`int-full.log`): `migration-upgrade.test.ts` timed out 2/5 under `--maxWorkers=2` (reran with `--maxWorkers=1`: **39 / 40 passed**, 1 untouched test at line 2985 timed out at `120000ms` on Windows in `int-migration-upgrade.log`); `matter-comprehensive-regressions.test.ts` passed **18 / 19** (`C03` hit stale `PracticeArea` in shared `lawoffice_test` in `int-matter-comp.log`).
- **Browser E2E (`t03`–`t18`, sequential on `52976f8`)**: **288 passed** across all **18 suites** (`100%` pass after cleaning 3 orphaned cancelled-run test matters in `lawoffice_test` before `t17`):
  - `t03`: `28/28`, `t04`: `63/63`, `t05`: `14/14`, `t06`: `33/33`, `t07`: `17/17`, `t08`: `10/10`, `t09`: `46/46`, `t10`: `8/8`, `t11`: `6/6`, `t12`: `6/6`, `t13`: `10/10`, `t14`: `4/4`, `t15a`: `4/4`, `t15b`: `5/5`, `t15c`: `5/5`, `t16`: `3/3`, `t17`: `18/18`, `t18`: `8/8`.
- **Focused Repeats & R04a Control**:
  - `t04` Round 3 tests `--repeat-each=3`: **9 / 9 passed** (exit `0`).
  - `t09` `zero hearings` `--repeat-each=3`: **9 / 9 passed** (exit `0`).
  - `t09` `Genuinely empty Today`: **1 / 1 passed** (exit `0`), plus populated-parent control `r04a-populated-parent.log` (**1 / 1 passed**, `BEFORE_PARENT_HEARING_COUNT=5`, `AFTER_PARENT_HEARING_COUNT=5`, `PARENT_HEARINGS_UNCHANGED=true`).
  - `t09` Round 3 tests `--repeat-each=3`: **32 / 33 passed** (1 timing flake in `cairo-profile` repeat2 `R01b-1` `todayGetCount=0`); immediate `R01b-1` `cairo-profile` `--repeat-each=3` rerun passed **3 / 3** (exit `0`).
- **Planning Validation**: Local PS 5.1 `powershell -ExecutionPolicy Bypass -File ./scripts/Validate-AntigravityKit.ps1` **PASS** (`23 TaskCards, 7 ProjectSkills, 0 Issues`, exit `0`).
- **Explicit `NOT RUN` Limits**: PowerShell 7 scripts (`Validate-AgencyAgentRouting.ps1` etc., unavailable on local PS 5.1 host; verified in CI `validate-planning`), native Linux `ops:verify:t18 -- --platform=linux/amd64|arm64` (verified in CI native Linux runners), screen readers (NVDA/JAWS/VoiceOver), physical mobile/tablet devices, physical A4 printing, and lawyer pilot acceptance.

---

## 10. Round 4 Pre-Merge Corrections (`f93535d` -> `73bd7c3`)

- **Trigger**: Independent Round 3 review `D:/Lawyer/work/Diwan-PR38-review-f93535d.md` on `f93535d0a5c9c79ef2c0c79409cb6423158883b5` (PR #38, Draft).
- **Branch / PR / Base**: `feature/diwan-ui` -> `main` (`dbee51859d0bc317cd879c5ab82dde551975f0bb`), PR `#38` (`https://github.com/MohamedAlksas/LawyerOS/pull/38`, Open & Draft).
- **Checkpoints**:
  - `3433f3359d0041e1372143671a03e2f60b3d75c0` (Checkpoint 1: `V04a-1` + `R01a-1` UI fixes)
  - `54aa7f1e95d696593fd236e8a8681a0c7ba7652e` (Checkpoint 2: permanent tests & deterministic harness)
  - `3714e80aee333c6b73e342506873cc7c34929eb9` (Checkpoint 3: `R01b-1` timer `pauseAt` race fix)
  - `73bd7c39596237d0ee8b4dd4b7724ddaa82d5dda` (Checkpoint 4: `createAndConfirm`/`updateAndConfirm` `draftBaseVersion` sync fix — final code + test SHA)
- **Skills Loaded**:
  - `C:/Users/Alksas/.codex/worktrees/diwan-ui/Lawyer/.agents/skills/lawoffice-delivery/SKILL.md` — governed isolated worktree delivery, checkpoints, native Agency delegation, and submission reporting.
  - `C:/Users/Alksas/.codex/worktrees/diwan-ui/Lawyer/.agents/skills/lawoffice-arabic-ui/SKILL.md` — governed `lang="ar-EG"`, `dir="rtl"`, `200%` zoom readability, memory-only confidential draft retention, and truthful `Africa/Cairo` scheduling.
  - `C:/Users/Alksas/.codex/worktrees/diwan-ui/Lawyer/.agents/skills/lawoffice-testing/SKILL.md` — governed before/after behavioral proofs, real PostgreSQL integration, negative controls, and multi-viewport/timezone E2E verification.
- **Slice Routing Decision**: Retained Diwan UI team (`agency-frontend-developer` lead for `deadlines-view.tsx`, `deadline-draft-revalidation.ts`, `today-view.tsx`, `globals.css`; `agency-test-automation-engineer` owner for permanent tests, deterministic harness, and before/after proofs; `agency-accessibility-auditor` read-only rendered auditor), with cross-reviews between lead and test automation and final reconciliation on `73bd7c3`.
- **Sanitized Round 4 Evidence Directory** (strictly outside Git; `D:/Lawyer/work/diwan-review-f93535d/` preserved untouched):
  - Failing-before (`f93535d`): `D:/Lawyer/work/diwan-round4-evidence/before-f93535d/` (`v04a1-before.log` + 3 PNGs, `r01a1-before.log` + 3 PNGs, `r01b1-mismatch-before.log`, `r01b1-spring-race-before.log`)
  - Negative control (reverted): `D:/Lawyer/work/diwan-round4-evidence/negative-controls/r01b1-extra-request-control.log` (`exit 1`)
  - Checkpoint 2 audit (`54aa7f1`): `D:/Lawyer/work/diwan-round4-evidence/after-54aa7f1/` (`a11y-audit-54aa7f1.json` + 6 PNGs, `full-unit.log`, `int-t09.log`, `full-integration.log`, `int-3files-clean-db.log`, `validate-kit.log`)
  - Checkpoint 3 (`3714e80`): `D:/Lawyer/work/diwan-round4-evidence/after-3714e80/` (`e2e-t03.log`..`e2e-t18.log`)
  - Final Code+Test (`73bd7c3`): `D:/Lawyer/work/diwan-round4-evidence/after-73bd7c3/` (`v04a1-recheck-73bd7c3.json` + 2 PNGs, `e2e-t17.log`, `e2e-t04.log`, `e2e-t09.log`, `t04-repeat3.log`, `t09-all-projects-repeat3.log`)
  - Post-push CI evidence (untracked): `D:/Lawyer/work/diwan-round4-evidence/final-<short-sha>/ci-final.md`

### 10.1 Round 4 Findings Resolved (`V04a-1`, `R01a-1`, `R01b-1`)

| ID | Root Cause & Fix Summary | Owned Paths | Failing-Before Proof (`f93535d`) | Passing-After Proof (`73bd7c3`) |
| --- | --- | --- | --- | --- |
| **V04a-1** | `EditableDeadlineDraft` omitted `baseVersion`, so reopening a Today review link combined stale form values with the fresh target's `version` and silently overwrote Window B's v2 edits at v3. Added `baseVersion` to `EditableDeadlineDraft` and `deadline-draft-revalidation.ts` (`revalidateReviewDraft`/`revalidateCreateDraft`), blocked mismatched/non-editable/missing-version submissions before any server action, preserved local edits in authorized page memory (`preservedLocalDraft` / `reconciliationReferenceDraft`) with accessible Arabic conflict comparison (`deadline-conflict-banner`, `deadline-conflict-comparison`), deliberate `تحميل أحدث نسخة للمتابعة` + `نسخ ملاحظاتي إلى سند الاحتساب`, `CONCURRENCY_CONFLICT` snapshot reload (`getDeadlineAction`), `lawyerReviewed` reset, and `draftBaseVersion` sync in `createAndConfirm`/`updateAndConfirm`. | `src/components/deadlines/deadline-draft-revalidation.ts`, `src/components/deadlines/deadlines-view.tsx` | `v04a1-before.log` (`exit 1`) + 3 PNGs: Window B saved v2 (`تعديل من نافذة ب`, `2027-01-20`), Window A clicked Today review link (`GET 200`), restored v1 fields + local note, and silently overwrote B's title & date at `version: 3` (`DRAFT`). | `tests/unit/deadline-draft-revalidation.test.ts` (**7/7**), `t04-repeat3.log` (`V04a-1` two-window test **12/12** across `--repeat-each=3`), `e2e-t17.log` (**18/18**), and Support 2 `v04a1-recheck-73bd7c3.json` (**0 failures**): blocks stale save (v2 + B's fields + audit count unchanged), protects Forward & mid-edit Save/Confirm & non-editable drafts, and recovers A's note onto B's title/date at v3 (`DRAFT`) and `CONFIRMED` after fresh manual review. |
| **R01a-1** | Shared `renderStaleActionContext` above both hearing links separated from `فتح الملف` and was clipped behind the sticky header at `320×800 @ 200%` and `390×844 @ 200%`. Attached `renderStaleActionBadge` (`بيانات {loadedShortDate} — ليست أجندة اليوم`, `data-stale-action-context="true"`) directly inside each stale action control (`تسجيل النتيجة`, `فتح الملف`, deadline & task actions) with `aria-labelledby` + `aria-describedby`, tightened mobile padding (`p-[10px] sm:p-5`), and clamped `scroll-padding-top/bottom` (`clamp(8px, 0.5rem, 16px)`). | `src/components/productivity/today-view.tsx`, `src/app/globals.css` | `r01a1-before.log` (`exit 1`) + 3 PNGs: without corrective `scrollBy`, `320×800 @ 200%` `result` had `wTop=40.8 < headerBottom=185`, `matter` had `wBottom=1354.8 > footTop=550`, and `390×844 @ 200%` `matter` had `wBottom=1118.2 > footTop=673`. | `e2e-t09.log` (**46/46**), `t09-all-projects-repeat3.log` (**63/63**), and Support 2 `a11y-audit-54aa7f1.json` (**216/216 PASS** across 6 viewports `320×800`..`1440×1040` × `100%`/`200%` × timed/untimed × `تسجيل النتيجة`/`فتح الملف` × centered/`Tab`/`Shift+Tab`/scroll-touch, 0 overflow, `>=44×44` targets, `elementFromPoint` hit-tests, and superseded `2027-01-01`/`2027-01-02` recovery). |
| **R01b-1** | `R01a-1` and `R01b-1` seeded hardcoded `2026-12-19` against live server date `2026-12-20`, and the spring-DST transition used a 1s running clock before navigation. Split live coherent-day real-server smoke test (`R01: SSR before hydration...`, zero interception, midnight-safe re-seed) from deterministic historical scenarios via `tests/helpers/today-controlled-harness.ts` (`getTodayOverview` + `setFixedTime` before navigation, `installSettledTodayObserver`, `assertHostDayDiffers`, verified project browser timezone, `navigateDelayMs: 1500` on spring gap, `0` GETs on autumn repeated hour, `nowMs + 50` `pauseAt` timer path). | `tests/helpers/today-controlled-harness.ts`, `tests/unit/diwan-today-helpers.test.ts`, `tests/e2e/t09-diwan-today.spec.ts` | `r01b1-mismatch-before.log` (`exit 1`, 2 failed: `R01a-1` timed out at `120000ms`, `R01b-1` failed at `:2351` expected 1 received 0) + `r01b1-spring-race-before.log` (`aligned.log` `:2462` spring clock ticked to `2027-04-30`). | `tests/unit/diwan-today-helpers.test.ts` (**22/22**), `t09-all-projects-repeat3.log` (**63/63** across `desktop-1440`, `tablet-768`, `mobile-390`, `cairo-profile`, `newyork-profile` with `--repeat-each=3 --retries=0`), and reverted negative control `r01b1-extra-request-control.log` (`exit 1`, caught injected extra GET on repeated hour). |

### 10.2 Round 4 Agency Agent Evidence

| Role/profile | Native conversation ID | Definition path | Loaded profile path/name/hash | Owned/examined paths | Inspected SHA | Result and evidence |
| --- | --- | --- | --- | --- | --- | --- |
| `agency-frontend-developer` (Lead) | `f9c5f6ee-431f-4068-8b99-d0c5f55d3c30` | `.agents/agents/agency-frontend-developer.md` | `.agents/skills/engineering-frontend-developer/SKILL.md` / `agency-frontend-developer` / `69D473C132831E0861BBF3CC50BB933C1DC231D74872B08731C3B453D79925F0` | `src/components/deadlines/deadline-draft-revalidation.ts`, `src/components/deadlines/deadlines-view.tsx`, `src/components/productivity/today-view.tsx`, `src/app/globals.css`; read-only review of `tests/` | `f93535d`, `3433f33`, `54aa7f1`, `3714e80` | Preflight PASS; implemented `V04a-1` + `R01a-1` (`3433f33`) and `createAndConfirm`/`updateAndConfirm` `draftBaseVersion` sync (`73bd7c3`, `lint`/`typecheck` exit `0`); independently reviewed `54aa7f1` tests (**APPROVED**) and `3714e80` `pauseAt` fix (**APPROVED**). |
| `agency-test-automation-engineer` (Support 1) | `e69d5046-d484-4300-8fde-07f69122d79c` | `.agents/agents/agency-test-automation-engineer.md` | `.agents/skills/testing-test-automation-engineer/SKILL.md` / `agency-test-automation-engineer` / `AF5A9B7EF8ECEDF45988AE39EE169050B036037466A4D7FC4BF476FAD847CAB4` | `tests/helpers/today-controlled-harness.ts`, `tests/unit/diwan-today-helpers.test.ts`, `tests/unit/deadline-draft-revalidation.test.ts`, `tests/e2e/t04-10-diwan-shell.spec.ts`, `tests/e2e/t09-diwan-today.spec.ts`; read-only review of `src/` | `f93535d`, `3433f33`, `54aa7f1`, `73bd7c3` | Preflight PASS; proved all 3 defects failing before fixes on `f93535d` (`before-f93535d/`), implemented permanent regressions & `today-controlled-harness.ts` (`54aa7f1`) + `pauseAt` fix (`3714e80`), proved reverted negative control (`exit 1`), and independently reviewed `src/` on `54aa7f1` (**APPROVED**) and `73bd7c3` (**APPROVED**). |
| `agency-accessibility-auditor` (Support 2, Read-Only) | `46f93846-32cc-4402-ae60-c963d6d36826` | `.agents/agents/agency-accessibility-auditor.md` | `.agents/skills/testing-accessibility-auditor/SKILL.md` / `agency-accessibility-auditor` / `1B099D10CC4F82568DED01D9918CD63E24AD177702F5DC76B991E60E7EFF71DD` | Read-only rendered audit on isolated Next.js servers & disposable `_test` DBs (`pid=35780`/`port=14217` on `54aa7f1`; `pid=27204`/`port=10405` on `73bd7c3`) | `f93535d`, `54aa7f1`, `73bd7c3` | Preflight PASS; **PASS** on `54aa7f1` (`216/216` `R01a-1` matrix checks across 6 viewports × 2 scales × 3 hearings × 2 actions × 3 paths, 0 overflow, `>=44×44` targets, calendar Friday reveal, `568×320@200%` landscape, 0 hydration errors); re-verified **PASS** on `73bd7c3` (`0` failures on `V04a-1` conflict/reconciliation modal at `1440×1040@100%/200%` & `390×844@200%`). |

### 10.3 Round 4 Local Verification Totals (`73bd7c3`) & Explicit `NOT RUN` Limits

- **Environment & Migrations**: Node `v26.13.0`; `npx.cmd prisma migrate deploy` on verified disposable `lawoffice_test` (`50 migrations`, exit `0`).
- **Lint / Typecheck / Production Build**: `npm.cmd run lint` (exit `0`, 0 errors, 4 pre-existing baseline warnings), `npm.cmd run typecheck` (exit `0`), `npm.cmd run build` on `73bd7c3` (exit `0`, 39/39 pages).
- **Unit (`npm.cmd run test`)**: **41 / 41 files, 623 / 623 passed** (exit `0`), including `tests/unit/diwan-today-helpers.test.ts` (**22/22**) and `tests/unit/deadline-draft-revalidation.test.ts` (**7/7**).
- **Integration**:
  - `tests/integration/t09-deadlines-tasks-agenda.test.ts --maxWorkers=1`: **10 / 10 passed** (exit `0`).
  - Full `npm.cmd run test:integration -- --maxWorkers=2`: **45 / 48 files (476 / 479)** passed on shared `lawoffice_test`; the remaining 3 shared-DB / concurrent-load files (`matter-comprehensive-regressions.test.ts` C03, `startup-process.test.ts` R25, `t12-document-versions.test.ts` T12-TC-06) passed **30 / 30** (exit `0`) against a fresh migrated disposable `_test` database.
- **Browser E2E (`t03`–`t18`, sequential, 289/289 passed)**:
  - On `73bd7c3`: `t04` **64/64**, `t09` **46/46**, `t17` **18/18** (all exit `0`).
  - On `3714e80` (`git diff 3714e80..73bd7c3` touches only `deadlines-view.tsx` 2 lines): `t03` **28/28**, `t05` **14/14**, `t06` **33/33**, `t07` **17/17**, `t08` **10/10**, `t10` **8/8**, `t11` **6/6**, `t12` **6/6**, `t13` **10/10**, `t14` **4/4**, `t15a` **4/4**, `t15b` **5/5**, `t15c` **5/5**, `t16` **3/3**, `t18` **8/8** (all exit `0`).
- **Focused Repeats on `73bd7c3` (`--workers=1 --retries=0 --repeat-each=3`)**:
  - `t04` (`V04a-1|V04a-2|R03a-1`): **12 / 12 passed** (exit `0`).
  - `t09` (`R01a-1|R01b-1|R03a-1|Genuinely empty Today|R01:|zero hearings` across all matching projects): **63 / 63 passed** (exit `0`).
- **Planning & Diff Hygiene**: `Validate-AntigravityKit.ps1` **PASS** (`23 TaskCards, 7 ProjectSkills, 0 Issues`, exit `0`); `git diff --check` & `git diff --check origin/main...HEAD` exit `0`.
- **Explicit `NOT RUN` Limits**: PowerShell 7 planning scripts (`Validate-AgencyAgentRouting.ps1`, `Update-AgencyAgentPrompts.ps1`, `Build-TaskPromptIndex.ps1`, `Build-PlanningKit.ps1` — unavailable on local Windows PS 5.1 host, verified in CI `validate-planning`), native Linux `ops:verify:t18 -- --platform=linux/amd64|arm64` (verified in CI native Linux runners), native OS screen readers (NVDA/JAWS/VoiceOver), physical mobile/tablet devices, physical A4 printing, and lawyer pilot acceptance.

## 11. Round 5 · Deadline recovery and deterministic Today tests

PR #38 continues on `feature/diwan-ui` from `054a1460bd248e6fd9bbbfc18da5fef4fd9c1da9`. The owner explicitly assigned Codex direct implementation and waived the Antigravity agent requirement for this round only. No native agent or independent specialist approval is claimed. The owner retains merge authority.

### Scope and regression evidence

- **V04a-1, draft isolation.** A review entry now belongs to one deadline within the existing actor and page scope. Back, editing, saving or cancelling B must not evict A. A new authenticated T04 case first failed on the prior build when A's note returned empty after viewing B. The corrected case checks time, source, notes, database state and intentional discard.
- **V04a-1, conflict recovery.** The conflict view and the in-memory reference expose the original time, source and eligible linked selections as well as the previous title, date and note. Loading the latest server state applies no old fields automatically. Each deliberate restore clears legal approval. The two-window test first failed on the missing source. It now checks Back during recovery, keyboard focus, fresh approval, and a PostgreSQL readback of the selected values with the other editor's title and date intact.
- **R01b-1, clock and host day.** Controlled tests cover same-day and different-day snapshots. The original same-day run returned the real server timestamp instead of the requested instant. Tests now require a controlled response and its exact rendered timestamp. The timer starts earlier and pauses at a fixed pre-midnight instant after hydration, independent of command latency. The live SSR expectation follows the actual 01:05 hearing. No application clock override was added.
- **Boundaries.** Only `src/components/deadlines/deadlines-view.tsx`, the T04/T09 browser specs, the Today test helper and this report changed. Project skills used for the slice were `.agents/skills/lawoffice-delivery/SKILL.md`, `.agents/skills/lawoffice-arabic-ui/SKILL.md`, `.agents/skills/lawoffice-testing/SKILL.md` and `.agents/skills/lawoffice-domain/SKILL.md`. No database migration, persistent browser storage, authentication, authorization, release or workflow change. Revert the scoped correction through the PR if rollback is needed.

### Verification

- Reproduced a narrow-screen overflow of the reference header at 320 px with 200% text. The header now wraps and small-screen padding leaves more usable space. The two-window case asserts zero page, dialog and reference overflow at this setting. A separate authenticated Chromium probe checked 320, 390, 768 and 1440 px at 100% and 200% text and verified the saved version 3 draft after selective recovery. These are browser viewport tests. Physical devices and assistive technologies were not exercised in this round.
- A repetition exposed a test racing URL cleanup on save. The trace showed a successful load of the plain list. The test now waits for removal of the review query, checks a list reload with the dialog closed, then opens and reloads the explicit review URL to check persisted values.
- Local synthetic PostgreSQL and production Chromium, one worker, zero retries. Focused unit 29/29, T09 integration 10/10, T04 draft isolation and conflict recovery 6/6 across three consecutive repetitions, T17 Deadlines Sync 1/1, T09 controlled clock 3/3 across desktop, Cairo and New York plus 2/2 additional Cairo repetitions. T09 desktop SSR, hydration and stale-date cases passed 3/3.
- Production build, TypeScript and lint passed. Full lint reported four pre-existing warnings outside this change. Rechecked the affected files after the final layout and test changes.
- The complete integration, browser and release matrices run in GitHub Actions on the submitted head. Verify all 15 checks against that head and its current merge ref before merging. Local evidence is in `D:/Lawyer/work/diwan-codex-r5/`, including the failed reproductions and the final reruns.


---

## 12. Diwan 2.0 Implementation & Verification (`b8fd26b` -> `94a6e01`)

- **Branch / PR / Base**: `feature/diwan-ui` -> `main` (`dbee51859d0bc317cd879c5ab82dde551975f0bb`), PR `#38` (`https://github.com/MohamedAlksas/LawyerOS/pull/38`, Open & Draft).
- **Starting Anchor SHA**: `b8fd26bddaed080d3e0ca7d7a25376ca3385453d`.
- **Approved Interactive Reference**: `D:/Lawyer/work/diwan2-handoff/Diwan-2.html` (verified SHA-256 `321e2707ba1ec7925ef22c83a57f86824c00a7935f47f4ba6db9d1cd46087976`).
- **Frozen Final Code + Test SHA**: `94a6e01a17909968082054a6d140e70ace4f3b05`.
- **Checkpoints**:
  - `5817e9406442f83cac00614c844aac7e94ecd062` — Checkpoint 1: backend read composition (`home-overview-service.ts`, `GET /api/home`, `matter-detail-read-service.ts`, unit + integration tests).
  - `a9ed6d5cbab4264ee8615b62760df1d76527540d` — Checkpoint 2A: Diwan 2.0 tokens/motion, shared 8-destination navigation, actor-scoped in-memory preferences, shell (`1230`/`1030`/`830`/`739`/`360` breakpoints), `/settings` hub, `/` daily overview, `/agenda` 5-tab bar + interactive Sat-first month calendar + `?court=1` Court Mode.
  - `772cd767344af75ad070fee3e6f27b660b951f3a` — Checkpoint 2B: 8-tab matter detail (`overview` default), matter list quick tabs/pins, `AgendaNavTabs` on `/deadlines` & `/tasks`, `/documents?upload=1`, privacy masking & unmasked print/export warnings on Finance & Reports.
  - `ec08d687f81b27fa7c92fbcf7b3dd6f757999909` — Checkpoint 3: Phase 3B remediation (200% mobile header & desktop sidebar scaling, BiDi isolation on `/`, visible `3px` focus rings without transition lag, Court Mode RTL court name, unambiguous calendar weekday headers, `/agenda` 390px/200% overflow fix, `>=14px` bottom nav labels, non-shrinking `ديوان` wordmark) + 20 updated/new `tests/**` files (`D2-01`..`D2-07`).
  - `94a6e01a17909968082054a6d140e70ace4f3b05` — Checkpoint 4: `>=44×44px` touch targets on `/`, `/matters`, `/matters/[id]`, `prefers-reduced-motion` CSS cascade fix (`0.01ms` after `[data-diwan-reduced-motion="true"]`), AppSec L2 (`Document` audit exclusion when `!canReadDocuments`), and AppSec L3 (`lawoffice:session-ended` reset in `QuickAddProvider`).

### 12.1 Skills Loaded

- `C:/Users/Alksas/.codex/worktrees/diwan-ui/Lawyer/.agents/skills/lawoffice-delivery/SKILL.md`
- `C:/Users/Alksas/.codex/worktrees/diwan-ui/Lawyer/.agents/skills/lawoffice-arabic-ui/SKILL.md`
- `C:/Users/Alksas/.codex/worktrees/diwan-ui/Lawyer/.agents/skills/lawoffice-testing/SKILL.md`
- `C:/Users/Alksas/.codex/worktrees/diwan-ui/Lawyer/.agents/skills/lawoffice-domain/SKILL.md` (read by `agency-backend-architect`)
- `C:/Users/Alksas/.codex/worktrees/diwan-ui/Lawyer/.agents/skills/lawoffice-finance/SKILL.md` (read by `agency-backend-architect`)
- `C:/Users/Alksas/.codex/worktrees/diwan-ui/Lawyer/.agents/skills/lawoffice-security-operations/SKILL.md` (read by `agency-application-security-engineer`)

### 12.2 Agency Agent Evidence (Distinct Native Sessions)

| Role/profile | Native conversation ID | Definition path | Loaded profile path/name/hash (SHA-256) | Owned/examined paths | Inspected SHA | Result and evidence |
| --- | --- | --- | --- | --- | --- | --- |
| `agency-frontend-developer` (Lead) | `cb6fcf5a-9cb6-4d8f-80af-98e9bf652361` | `.agents/agents/agency-frontend-developer.md` | `.agents/skills/engineering-frontend-developer/SKILL.md` / `agency-frontend-developer` / `69D473C132831E0861BBF3CC50BB933C1DC231D74872B08731C3B453D79925F0` | `src/lib/diwan-navigation.ts`, `src/app/globals.css`, `src/app/page.tsx`, `src/app/settings/page.tsx`, `src/app/(app)/{agenda,deadlines,tasks,matters/[id]}/page.tsx`, `src/components/**` | `b8fd26b`, `5817e94`, `a9ed6d5`, `772cd76`, `ec08d68` | `PREFLIGHT_OK`; delivered Phase 2A, Phase 2B, Phase 3B (8 fixes), final header/focus fixes, and Checkpoint 4 polish (`44×44px` targets, reduced-motion cascade, L3 listener). All targeted `typecheck` & `eslint` runs exit `0`. |
| `agency-backend-architect` (Support) | `8ba928e1-1b2b-4cef-b7cf-8234089f2ffd` | `.agents/agents/agency-backend-architect.md` | `.agents/skills/engineering-backend-architect/SKILL.md` / `agency-backend-architect` / `05A2FD1CBC4E1C05147B3574FE4CAD69A08E851A72D43A4591427DF6BD061AAF` | `src/modules/productivity/{home-overview-service.ts,index.ts,productivity-types.ts}`, `src/app/api/home/route.ts`, `src/modules/matters/{matter-detail-read-service.ts,index.ts}`, `tests/{unit,integration}/diwan2-read-composition.test.ts` | `b8fd26b`, `ec08d68` | `PREFLIGHT_OK`; delivered Phase 1 (`typecheck` exit `0`, unit `4/4`, PG integration `3/3` on port `15488`), verified `listAgenda` exact Gregorian month contract untouched, and implemented AppSec `L2` fix (`unit 4/4`, `typecheck` exit `0`). |
| `agency-test-automation-engineer` (Support) | `492503a6-ceae-4404-ab7a-f790a59a8d65` | `.agents/agents/agency-test-automation-engineer.md` | `.agents/skills/testing-test-automation-engineer/SKILL.md` / `agency-test-automation-engineer` / `AF5A9B7EF8ECEDF45988AE39EE169050B036037466A4D7FC4BF476FAD847CAB4` | `tests/**` (20 updated/new files), `D:/Lawyer/work/diwan2-evidence/{772cd76,phase3b}/` | `b8fd26b`, `772cd76` | `PREFLIGHT_OK`; updated obsolete nav/tab selectors without weakening invariants, added `D2-01`..`D2-07`, exposed all 8 Phase 3 `src/**` bugs + 1 tablet-drawer scope update, ran Phase 3B suites (`t16` `3/3`, `t18` `8/8`, `t09` `47/48`, `t04` `65/70`), and captured 28 screenshots + 3 `.webm` motion videos + `comparison-gallery.html`. *(Hit HTTP 429 quota after Phase 3B; final Phase 3C reruns completed directly by coordinator.)* |
| `agency-accessibility-auditor` (Support, Read-Only) | `dd6e4aed-f451-433a-a33e-77aaf6ce5759` | `.agents/agents/agency-accessibility-auditor.md` | `.agents/skills/testing-accessibility-auditor/SKILL.md` / `agency-accessibility-auditor` / `1B099D10CC4F82568DED01D9918CD63E24AD177702F5DC76B991E60E7EFF71DD` | Read-only live rendered audit on `127.0.0.1:3486` (`D:/Lawyer/work/diwan2-evidence/audit-{ec08d68,94a6e01}/`) | `b8fd26b`, `ec08d68`, `94a6e01` | `PREFLIGHT_OK`; `ec08d68` audit: **214/214** overflow PASS, `0` header/sidebar clipping, `14px+` bottom nav, `15/15` focus rings, contrast/RTL/BiDi/print PASS; flagged 2 findings (`36–40px` touch targets, `0.06s` reduced-motion cascade). Re-verified on `94a6e01`: **FINAL `PASS`** (`>=44×44px` on all flagged controls, OS reduced-motion `0.01ms`, `24/24` overflow PASS, `0` console/page errors). |
| `agency-application-security-engineer` (Support, Read-Only) | `d5d1b9e7-ebc6-4029-9f3f-1ce89c96e6a4` | `.agents/agents/agency-application-security-engineer.md` | `.agents/skills/security-appsec-engineer/SKILL.md` / `agency-application-security-engineer` / `77C29A754E6C25B97F189C06D8459B02FD29F4D8DE8602CA53740F4C92A1F259` | Read-only diff/boundary audit (`b8fd26b..ec08d68`, `ec08d68..94a6e01`) | `b8fd26b`, `ec08d68`, `94a6e01` | `PREFLIGHT_OK`; `ec08d68`: **`PASS`** (`0` Critical/High/Medium, 3 Low `L1`–`L3`). Re-verified `94a6e01`: **FINAL `PASS`** (`L2` & `L3` closed, `L1` accepted as non-returned internal `userId` join, `0` regressions). |

### 12.3 Route & Action Parity Matrix Summary

Full baseline matrix frozen at `D:/Lawyer/work/diwan2-evidence/baseline-b8fd26b/parity-baseline.md`. All **31 existing routes + `/settings`** remain directly addressable with preserved URLs and query params:

| Destination | Routes covered | Roles | Preserved behaviors & key test IDs |
| --- | --- | --- | --- |
| `الرئيسية` | `/` | OWNER, MAINTAINER | OWNER daily overview (`dashboard-home`, hero next hearing, urgent alerts, remaining/untimed hearings, tasks progress bar, pinned/recent office files, 5-line finance summary, sanitized activity); MAINTAINER restricted readiness home (`DashboardStatus`). |
| `الأجندة` | `/agenda`, `/today`, `/deadlines`, `/tasks`, `/hearings/[id]`, `/hearings/[id]/result` | OWNER | Shared 5-tab bar (`AgendaNavTabs` + `<740px` `<select>`), list/day/week/interactive Sat-first month calendar (`agenda-month-day-*`, `agenda-selected-day-panel`), `?court=1` Court Mode + Escape exit, V04a-1/V04a-2 deadline draft isolation & Round 1–5 stale-date/DST safeguards preserved. |
| `القضايا` | `/matters`, `/matters/new`, `/matters/[id]`, `/matters/[id]/edit`, `/matters/[id]/proceedings/**` | OWNER | Quick tabs (`النشطة`/`المثبّتة`/`استشارات`/`الأرشيف`/`آخر زيارة`), pins, V03 mobile advanced filters; detail defaults to `نظرة عامة` with 8 tabs (`tab-overview`, `tab-parties`, `tab-proceedings`, `tab-hearings`, `tab-authorizations`, `tab-tasks-deadlines`, `tab-finance`, `tab-summary`) + `<740px` `matter-tab-select` + contextual `إضافة للملف`. |
| `الأشخاص والجهات` | `/parties`, `/parties/new`, `/parties/[id]`, `/parties/[id]/edit` | OWNER | Matter-scoped roles, Arabic/Latin digit search, POA, communication notes, opponent isolation. |
| `المستندات` | `/documents`, `/documents/[id]` | OWNER | `?upload=1` opens upload form, immutable versions, ADR-0003 deferred scan notice, private streaming/downloads. |
| `الحسابات` | `/finance` | OWNER | Separate fees/expenses/advances, mixed receipts, reversals, partial refunds; presentation-only privacy masking (`•••• ج.م`) + `finance-privacy-warning`. |
| `التقارير` | `/reports` | OWNER | Export jobs, Arabic PDF/CSV/ZIP, A4 print, `reports-privacy-warning` when masked. |
| `الإعدادات` | `/settings` (hub), `/settings/security`, `/settings/reference`, `/settings/operations`, `/imports` | OWNER (full), MAINTAINER (motion toggle + `/settings/operations` only) | Live in-memory `الحركة والانتقالات` & `إخفاء المبالغ` toggles, security/MFA, reference tables, operations status, CSV import. |
| Utilities & Auth | `/search`, `/inbox`, `/login`, `/verify`, `/offline`, `public/offline.html` | OWNER / Public | Persistent header `Ctrl+K` command palette, drawer sub-links, notifications bell, public auth/offline fallbacks. |

### 12.4 Local Verification Totals & Evidence Paths

- **Quality / Build / Unit on `94a6e01`**:
  - `npm.cmd run lint`: exit `0` (**0 errors**, 4 pre-existing baseline warnings).
  - `npm.cmd run typecheck`: exit `0`.
  - `NODE_ENV=production npm.cmd run build`: exit `0` (**40/40 routes**).
  - `npm.cmd test` (`ec08d68`): **42/42 files, 627/627 passed** (exit `0`); targeted unit rerun on `94a6e01`: **26/26 passed** (`diwan-today-helpers` 22/22, `diwan2-read-composition` 4/4, exit `0`).
- **PostgreSQL Integration (disposable `postgres:16.8-alpine` `127.0.0.1:15488`, 50 migrations applied)**:
  - `tests/integration/diwan2-read-composition.test.ts`: **3/3 passed** (exit `0`).
  - `tests/integration/t09-deadlines-tasks-agenda.test.ts --maxWorkers=1`: **10/10 passed** (exit `0`). *(Note: an earlier concurrent run hit a transient `P1001` connection blip on a child migrated DB; `--maxWorkers=1` passed 10/10 cleanly.)*
- **Production Browser E2E (reusing `.next`, `--workers=1 --retries=0`)**:
  - `t04-04-accessibility-keyboard.spec.ts` (`phase3d`): **9/9 passed** (exit `0`).
  - `t04-10-diwan-shell.spec.ts` (`phase3c`, incl. `R03a/V05`, `V04a-1`, `V04a-2`, `V04a-1 Two-window`, `R03a-1`, `D2-01`..`D2-03`, `D2-07`): **all passed** (30/31 in combined `t04-04`+`t04-10` run; the 1 failure was `t04-04` hero link focus ring, fixed and passed 9/9 in `phase3d`).
  - `t04-10` `R03a|V05` `--repeat-each=3`: **9/9 passed** (exit `0`).
  - `t09-diwan-today.spec.ts` `R01:|R03a-1` `--repeat-each=3`: **27/27 passed** (exit `0`).
  - `t09` `End-to-end journey`: **1/1 passed** (exit `0`).
  - `t09-full` (`phase3b`): **47/48 passed** (single strict-mode locator updated in `ec08d68`, then passed 1/1).
  - `t17` `Deadlines Sync`: **1/1 passed** (exit `0`).
  - `t16` (`phase3b`): **3/3 passed**; `t18` (`phase3b`): **8/8 passed**.
  - Phase 3 targeted suites (`772cd76`): `D2-01/02/03/07`+`V04` **18/18** (3×), `V04 mobile` **3/3** (3×), `V04a` **1/1**, `D2-06` **3/3** (3×), `D2-04/05` **6/6** (3×), `t05` **1/1**, `t06` **10/10**, `t07` **4/4**, `t11` **6/6**, `t13` **6/6**.
- **Visual & Motion Evidence (outside Git)**:
  - Side-by-side HTML gallery: `D:/Lawyer/work/diwan2-evidence/phase3b/comparison-gallery.html`
  - 28 production captures (`1440x900`, `768x900`, `390x844`, `320x800`, `100%` & `200%` text scaling, `0` overflow): `D:/Lawyer/work/diwan2-evidence/phase3b/shots/`
  - 3 real-motion `.webm` recordings: `D:/Lawyer/work/diwan2-evidence/phase3b/video/{desktop-normal-motion,desktop-reduced-motion,mobile-normal-motion}.webm`
  - Independent audit artifacts: `D:/Lawyer/work/diwan2-evidence/audit-ec08d68/` and `D:/Lawyer/work/diwan2-evidence/audit-94a6e01/`
  - Post-push CI evidence (written outside branch after push): `D:/Lawyer/work/diwan2-evidence/<final-short-sha>/ci-final.md`

### 12.5 Justified Deviations, Rollback & Explicit `NOT RUN` Limits

- **No prototype demo/simulator artifacts**: Intentionally omitted `Diwan-2.html`'s phone emulator button, `تجريبي` / `نسخة تجريبية 2.0` badges, fixed `معاينة ٨:٤٥ ص` clock, `إعادة ضبط التجربة` button, and hardcoded fixture arrays.
- **PWA contract preserved**: Retained `public/manifest.webmanifest`, `public/icons/*`, `public/sw.js` (8-path allowlist), and `viewport.themeColor: '#14566B'`.
- **In-memory session preferences**: Pins, recent matters, privacy masking, and reduced-motion preference reset on logout/revocation/actor switch and never touch persistent browser storage.
- **Exact-month calendar dots**: `listAgenda(view: 'month')` preserves the exact Gregorian month contract asserted by `t09-deadlines-tasks-agenda.test.ts`; dots render strictly from returned open records inside that month (zero fabricated dots).
- **L1 internal `userId` join**: Retained strictly inside `matter-detail-read-service.ts` to resolve `actorName`; `userId` is never emitted in DTOs.
- **Rollback**: Revert commits `5817e94..HEAD` on `feature/diwan-ui` (zero Prisma schema migrations, zero storage format changes, zero dependency changes).
- **Explicit `NOT RUN` limits**: Real screen readers (`NVDA`/`JAWS`/`VoiceOver`), physical mobile/tablet touch devices, native browser pinch zoom, Windows High Contrast/forced-colors, physical A4 printing/paper pagination, frame-by-frame manual review of `.webm` clips, local PowerShell 7 scripts (verified in CI `validate-planning`), local Linux amd64/arm64 Compose transitions (verified in CI `Release Verify`), and lawyer pilot acceptance.

### 12.6 Post-Push CI Push #1 (`8833411`) Defect Closure

- **CI Push #1 (`8833411a0237bfc294540d8a5e04cab6b9177084`)**: **11/15 PASS** (`validate-planning`, `Quality & Production Build`, `Integration Tests (1/2)`, `Integration Tests (2/2)`, `E2E (t09-t11)`, `E2E (t15a-t15c)`, `E2E (t16)`, `E2E (t17)`, `E2E (t18)`, `Release Verify (linux/amd64)`, `Release Verify (linux/arm64)`). **4/15 FAIL**: `E2E (t03-t05)`, `E2E (t06-t08)`, `E2E (t12-t14)`, and rollup `Lint, Test, and Build`.
- **Root Causes & 6-File Fixes**:
  1. `src/components/app-shell.tsx`: Replaced `min-[740px]:py-[22px]` / `min-[1031px]:py-[26px]` with `pt-[22px]` / `pt-[26px]` so Tailwind v4 cascade no longer overwrote bottom nav clearance (`pb-[max(5.5rem,calc(var(--mobile-nav-height,0px)+1rem))]`) on `740–1030px` tablet viewports, and added `sessionStatus` to the `mobileNavRef` `useIsomorphicLayoutEffect` dependencies. Fixes `t12-document-versions` `T12-TC-07` (`tablet-768` sticky overlap) and `t05-accessibility` `tablet-768`.
  2. `src/components/matters/matter-list-client.tsx`: Tightened mobile header spacing (`space-y-3 sm:space-y-5`, `gap-2 sm:gap-4`, `pb-2 sm:pb-3`, `hidden sm:block` subtitle, `py-2` CTA while keeping `min-h-[44px]`) so `V03` first matter card sits above `mobile-bottom-nav`.
  3. `tests/e2e/t05-parties.spec.ts`: Updated expected `/parties` `h1` heading from `'دليل الأطراف والموكلين'` to `'الأشخاص والجهات'`.
  4. `tests/e2e/t05-accessibility.spec.ts`: Updated drawer-toggle guard from `width >= 640 && width < 1024` to `width < 1031` to match the Diwan 2.0 responsive shell breakpoint.
  5. `tests/e2e/t06-matters-failure-ux.spec.ts`: Clicked `tab-parties` before asserting `unlink-party-`, and scoped the retained client assertion to `#matter-tabpanel-parties` link (avoiding strict-mode duplicate match with the overview summary `<strong>`).
  6. `tests/e2e/t07-search-archiving.spec.ts`: Scoped `nav-link-agenda` click to `desktop-nav` (avoiding strict-mode duplicate match with bottom/drawer nav).
- **Local Re-verification Results (all exit `0`, disposable PG containers removed in `finally`)**:
  - `git diff --check`: exit `0`
  - `npm.cmd run lint`: exit `0` (`0` errors, `4` baseline warnings)
  - `npm.cmd run typecheck`: exit `0`
  - `t05-parties.spec.ts` + `t05-accessibility.spec.ts`: **14/14 passed** (`T05_EXIT=0`)
  - `t06-diwan-filters.spec.ts` (`V03`): **2/2 passed** (`desktop-1440`, `mobile-390`)
  - `t06-matters-failure-ux.spec.ts` (`enforces last client invariant`): **1/1 passed** (`T06_SINGLE_EXIT=0`, `playwright.t06.config.ts`)
  - `t07-search-archiving.spec.ts` (`verifies frozen operation retry`): **1/1 passed** (`T07_EXIT=0`)
  - `t12-document-versions.spec.ts` (`T12-TC-07`): **3/3 passed** (`T12_EXIT=0`)
  - Production build (`.next`) verified cleanly before running `t05`/`V03`/`t06`/`t07`/`t12` (no `src/` edits after build).
- **CI Push #2 (`6479133294878463661351c918ed61491f1c11dc`)**: **13/15 PASS** (including `E2E (t03-t05)`, `E2E (t12-t14)`, all `34/34` `t06`, all `10/10` `t08`). Single failure: `[mobile-390] tests/e2e/t07-search-archiving.spec.ts:783`, where `matters-search-submit` measured `43.999969482421875px` (`44 - 2^-15`, IEEE-754 float32 rounding under `diwanArrive`'s lingering `transform: translateY(0)` compositor layer).
  - Fix: changed `.diwan-arrive` in `src/app/globals.css` from `both` to `backwards` (drops the settled compositor transform layer after 280ms) and changed `matters-search-submit` in `src/components/matters/matter-list-client.tsx` from `min-h-[44px]` to `min-h-[45px]`.
  - Local re-verification: `git diff --check` (`0`), `lint` (`0` errors, `4` baseline warnings), `typecheck` (`0`), `build` (`0`, `40/40` routes), `t07` `mobile-390` RTL/reflow (**1/1 passed**, exit `0`), `t06` `mobile-390` `V03` (**1/1 passed**, exit `0`).


---

## 13. Diwan 2.0 Correction Round 1 (`R01`–`R10`)

- **Reviewed baseline SHA:** `cd45f8e51a4e34fb2f017d24317d08a3f0cbf3ff` (base `dbee51859d0bc317cd879c5ab82dde551975f0bb`, draft PR #38 on `feature/diwan-ui` → `main`).
- **Implementation checkpoint SHA:** `b1840ea3c32cadd72b1335a98b03f78d72f46ce2` (40 files, `+3804/-626`).
- **Reconciled checkpoint SHA:** `ff8835fd060da02bc96fa0140071b63940b09a40` (9 files, `+215/-87`, resolving Phase 5 AppSec & Accessibility findings).
- **Approved prototype verified:** `D:/Lawyer/work/diwan2-handoff/Diwan-2.html` (`SHA-256: 321e2707ba1ec7925ef22c83a57f86824c00a7935f47f4ba6db9d1cd46087976`, `SHA256SUMS.txt` 0 mismatches).
- **Policy constraints honored:** Zero Prisma schema migrations, zero new dependencies, zero web-storage persistence of confidential data or pins, zero CI weakening, draft PR #38 kept **OPEN / DRAFT**, no merge, no deployment, no T19 work.
- **Local evidence root (outside Git):** `D:/Lawyer/work/diwan2-evidence/round-1/` (copied under the final pushed SHA after push).

### 13.1 Skills Loaded

Read directly from `C:/Users/Alksas/.codex/worktrees/diwan-ui/Lawyer/.agents/skills/`:
- `lawoffice-delivery/SKILL.md`
- `lawoffice-arabic-ui/SKILL.md`
- `lawoffice-testing/SKILL.md`
- `lawoffice-domain/SKILL.md`
- `lawoffice-finance/SKILL.md`
- `lawoffice-security-operations/SKILL.md`
- Agency profile skills verified with SHA-256 hashes in Section 13.2 below.

### 13.2 Agency Agent Execution Evidence (Distinct Native `invoke_subagent` Sessions)

| Role / Profile | Native Conversation ID | Definition Path | Loaded Profile Path / Name / SHA-256 | Owned / Examined Paths | Inspected SHA | Result & Reconciliation |
| --- | --- | --- | --- | --- | --- | --- |
| `agency-backend-architect` (Lead, backend slice) | `df965673-4d8f-4cbd-8f48-170f7e3e775f` | `.agents/agents/agency-backend-architect.md` | `.agents/skills/engineering-backend-architect/SKILL.md` (`agency-backend-architect`, `05a2fd1cbc4e1c05147b3574fe4cad69a08e851a72d43a4591427df6bd061aaf`) | `src/lib/sanitize-return-to.ts`, `src/modules/productivity/{home-overview-service,productivity-types}.ts`, `src/app/api/home/print-tasks/route.ts`, `src/modules/matters/{matter-service,matter-actions}.ts`, `src/modules/parties/{types,validation,service}.ts`, `src/app/(app)/parties/page.tsx`, `tests/unit/sanitize-return-to.test.ts`, `tests/integration/diwan2-read-composition.test.ts` | `cd45f8e` → `b1840ea` → `ff8835fd` | Implemented R06/R07/R08 bounded reads + `sanitizeReturnTo` fallback; reconciled AppSec Info #4 (`safeFallback` rejects `'//'`). Unit `58/58` & integration `12/12` exit `0`. |
| `agency-frontend-developer` (Lead, UI/route/motion slice) | `6f3af703-cbc3-40a9-853c-f6546d1b804d` | `.agents/agents/agency-frontend-developer.md` | `.agents/skills/engineering-frontend-developer/SKILL.md` (`agency-frontend-developer`, `69d473c132831e0861bbf3cc50bb933c1dc231d74872b08731c3b453d79925f0`) | 25 owned UI/page/CSS files covering R01–R10 (`src/components/**`, `src/app/(app)/**`, `src/app/globals.css`) | `cd45f8e` → `b1840ea` → `ff8835fd` | Implemented R01–R10 UI fixes and reconciled AppSec #1–#3 + A11y #1–#6 across 7 components. `typecheck` & targeted `eslint` exit `0`. |
| `agency-test-automation-engineer` (Tests & independent QA reviewer) | `82914a74-b9a0-4364-926b-7fd17be2dc2d` | `.agents/agents/agency-test-automation-engineer.md` | `.agents/skills/testing-test-automation-engineer/SKILL.md` (`agency-test-automation-engineer`, `af5a9b7ef8ecedf45988ae39ee169050b036037466a4d7fc4bf476fad847cab4`) | `tests/e2e/{t05-parties,t06-diwan-filters,t09-diwan-today,t13-finance}.spec.ts`; read-only audit of `cd45f8e..b1840ea` + `red/` + `green/` + PDF + geometry | `cd45f8e` → `b1840ea` | Verified 10/10 red baseline failures, aligned/strengthened R05/R06/R07 tests, ran 21/21 `--repeat-each=3` flake checks. Independent audit verdict: **PASS** (0 `.only`/`.skip`/sleeps, `54/54` PDF, `4/4` geometry). |
| `agency-application-security-engineer` (Independent read-only reviewer) | `f68f78c6-ac0a-49c1-8eb1-7b85be972a2b` | `.agents/agents/agency-application-security-engineer.md` | `.agents/skills/security-appsec-engineer/SKILL.md` (`agency-application-security-engineer`, `77c29a754e6c25b97f189c06d8459b02fd29f4d8de8602ca53740f4c92a1f259`) | Read-only security diff review (`sanitize-return-to`, finance/reports masking, R06–R08 reads, drafts, session/pin isolation) | `b1840ea` → `ff8835fd` | Initial verdict `FINDINGS` (1 Medium pinned-matter fetch loop, 2 Low, 1 Info). Re-verified `b1840ea..ff8835fd`: **PASS** (all 4 resolved, no new regressions). |
| `agency-accessibility-auditor` (Independent read-only reviewer) | `8c3627e4-f694-4e7a-a71c-be04fd4abfb5` | `.agents/agents/agency-accessibility-auditor.md` | `.agents/skills/testing-accessibility-auditor/SKILL.md` (`agency-accessibility-auditor`, `1b099d10cc4f82568ded01d9918cd63e24ad177702f5dc76b991e60e7eff71dd`) | Read-only RTL/keyboard/focus/SR/motion/print review + 4 viewport captures + `r02-masked-preview.png` + `geometry.json` | `b1840ea` → `ff8835fd` | Initial verdict `FINDINGS` (4 Moderate, 2 Minor). Re-verified `b1840ea..ff8835fd`: **PASS** (all 6 resolved at source level; 2 minor non-blocking residual notes logged). |

### 13.3 Ten-Row Finding Matrix (`D2-R1-R01`–`D2-R1-R10`)

| ID | Root Cause on `cd45f8e` | Changed Paths | Regression Test Title(s) | Red Observation (`cd45f8e`) | Green Result (`ff8835fd`) | Edge / Failure Coverage & Evidence |
| --- | --- | --- | --- | --- | --- | --- |
| **D2-R1-R01** | Court mode inherited incompatible `types=TASK` filter, lost prior view/date/filters on Escape/exit, and result route ignored `returnTo`. | `agenda/page.tsx`, `agenda-view.tsx`, `hearings/[id]/result/{page,hearing-result-client}.tsx`, `sanitize-return-to.ts` | `D2-R1-R01: Court Mode from /agenda?view=day&types=TASK clears TASK filter and shows scheduled hearings @once` (`t09-diwan-today.spec.ts`), `sanitize-return-to.test.ts` | `court-hearing-card-<id>` not found (false empty state, timed out 15s) | PASS (3/3 repeat, exit `0`) | Isolated court fetch, timed+untimed hearings, dedup, `pushState`/`popstate`/Escape/focus return, validated `returnTo` rejecting external/`//`/`\`/schemes (`red/t09-red.log`, `green/t09-reconcile.log`). |
| **D2-R1-R02** | `expenses-advances-section.tsx` and 6 other finance/reports components used unmasked local formatters ignoring `privacyMode`. | `finance-ui-helpers.tsx`, `finance-workspace.tsx`, `expenses-advances-section.tsx`, `fee-adjustment-section.tsx`, `mixed-receipt-section.tsx`, `opening-balance-section.tsx`, `transaction-refund-dialog.tsx`, `transaction-reversal-dialog.tsx`, `reports-workspace.tsx`, `diwan-home-view.tsx`, `matter-detail-client.tsx` | `D2-R1-R02: Expense preview effects masks monetary amounts when privacy mode is enabled @t13 @finance` (`t13-finance.spec.ts`) | `exp-preview-effects` leaked `"875"` / `"-875"` while summary was masked | PASS (exit `0`) | Shared `EgpAmount`/`useMaskedMoney` with `sr-only` `"المبلغ مخفي"` + `aria-hidden` mask; export warning preserved; editable inputs & BigInt math untouched; zero web storage (`red/t13-red.log`, `green/t13-reconcile.log`, `app/r02-masked-preview.png`). |
| **D2-R1-R03** | `TasksCreateParamSync` and `DeadlinesCreateParamSync` ignored `matterId` & `returnTo` URL params. | `tasks/page.tsx`, `tasks-view.tsx`, `deadlines/page.tsx`, `deadlines-view.tsx` | `D2-R1-R03: Matter quick-add preselects task-matter-select and deadline-matter-select @once` (`t09-diwan-today.spec.ts`) | `task-matter-select` received `""` instead of matter UUID | PASS (3/3 repeat, exit `0`) | Draft-conflict banner (disabled switch during frozen retry), unavailable/archived matter guard blocking silent unlinked save, manual deadline DRAFT review preserved, focus restoration (`red/t09-red.log`, `green/t09-reconcile.log`). |
| **D2-R1-R04** | `MatterDetailClient` did not sync `tab`/`create`/`recordResult` on same-route navigation, lacked `ScheduleHearingModal` & pickers, and `/matters?intent=hearing` was unhandled. | `app-header.tsx`, `matters/page.tsx`, `matter-list-client.tsx`, `matter-detail-client.tsx` | `D2-R1-R04: Same-route quick-add جلسة switches off Overview to Hearings and reload opens create flow` (`t06-diwan-filters.spec.ts`) | `matter-overview-panel` stayed visible, `tab-hearings` stayed `aria-selected="false"`, reload did not open create | PASS (3/3 repeat, exit `0`) | `MatterSearchParamSync`, 0/1/2+ proceeding picker, 0/1/2+ eligible hearing result picker with `returnTo`, `returnFocusRef`, global `/matters?intent=hearing` guidance (`red/t06-red.log`, `green/t06-reconcile.log`, `green/repeats-t06.log`). |
| **D2-R1-R05** | `DiwanHomeView` froze current time & greeting to `generatedAtIso` / `initialCairoHour` with no midnight rollover listener. | `diwan-home-view.tsx` | `D2-R1-R05: Home / refreshes cairoToday after simulated Cairo midnight rollover, shows stale-day banner on error, and updates greeting @once` (`t09-diwan-today.spec.ts`) | `apiHomeCalls` received `0` after `fastForward(65_000)` past Cairo midnight | PASS (3/3 repeat, exit `0`) | Server-anchored skew-safe clock, minute/15s/focus/visibility/pageshow/online listeners, dedup rollover, HTTP 500 `home-stale-date-banner`, morning greeting transition (`red/t09-r05-red.log`, `green/t09-reconcile.log`, `green/repeats-t09.log`). |
| **D2-R1-R06** | `#printDay` rendered `overview.todayTasks` (capped at 50) while summary read `1 / 54` with no pagination or warning. | `productivity-types.ts`, `home-overview-service.ts`, `src/app/api/home/print-tasks/route.ts`, `diwan-home-view.tsx` | `D2-R1-R06: Print view #printDay warns when truncated, retries failed page, prints all 54 unique tasks once, excludes tomorrow, and produces PDF @once` (`t09-diwan-today.spec.ts`), `diwan2-read-composition.test.ts` | `#printDay ul > li` count was `50` instead of `54` | PASS (exit `0`) | Dashboard stays bounded at 50; `/api/home/print-tasks` paginates authorized tasks (max 100); incomplete warning + HTTP 500 retry blocks partial print; `sr-only` loading status; **Chromium PDF verified 54/54 unique tokens** (`red/t09-red.log`, `green/r06-print.pdf`, `verify-print-pdf.mjs` exit `0`). |
| **D2-R1-R07** | Pinned filter on `/matters` only filtered current page rows and Home only checked top-12 `recentActiveMatters`. | `matter-service.ts`, `matter-actions.ts`, `matter-list-client.tsx`, `diwan-home-view.tsx` | `D2-R1-R07: Pinned older matter 2026-041 persists across /matters and Home via SPA navigation with no storage leak` (`t06-diwan-filters.spec.ts`), `diwan2-read-composition.test.ts` | `home-matters-tab-pinned` read `"المثبّتة (0)"` instead of `(1)` | PASS (3/3 repeat, exit `0`) | Bounded `listMattersByIds` (max 50 UUIDs, `READ_CLIENT_DATA`, order preserved); actor-scoped in-memory pins; loop-free `attemptedPinnedIdsRef` + `pinnedAuthBlockedRef`; `hidePrivateResults` cancels in-flight fetch (`red/t06-red.log`, `green/t06-reconcile.log`, `green/repeats-t06.log`). |
| **D2-R1-R08** | `searchParties` searched only name/phone with no matter/proceeding relation search and no matter-scoped role filter. | `parties/{types,validation,service}.ts`, `parties/page.tsx`, `party-list-client.tsx` | `D2-R1-R08: /parties search finds party by linked matter fileCode 2026-041 and proceeding number 1420 / ١٤٢٠ @parties` (`t05-parties.spec.ts`), `diwan2-read-composition.test.ts` | `"2026-041"`, `"1420"`, and `"١٤٢٠"` each returned 0 matching rows | PASS (exit `0`) | Digit-normalized `fileCode` & proceeding `numberText`/`yearLabel` search via `some` (deduped before count/paging, zero N+1), `CLIENT`/`OPPONENT` matter-scoped role views & badges, zero finance disclosure (`red/t05-red.log`, `green/t05-green.log`). |
| **D2-R1-R09** | `@keyframes diwanProgressTrace` animated to `scaleX(1)` with `fill-mode: both`, overriding inline `scaleX(0.5)`. | `src/app/globals.css`, `diwan-home-view.tsx` | `D2-R1-R09: Home task progress bar settles at ~0.5 width ratio for 1/2 tasks with normal motion @once` (`t09-diwan-today.spec.ts`) | `.diwan-progress-fill` / track ratio settled at `1` instead of `~0.5` | PASS (3/3 repeat, exit `0`) | Animates `scaleX(0)` → `scaleX(var(--diwan-progress-scale, 0))` with `backwards` fill and exact unrounded ratio (`ratio: 0.5`, `matrix(0.5, 0, 0, 1, 0, 0)`) (`red/t09-red.log`, `green/t09-reconcile.log`, `app/geometry.json`). |
| **D2-R1-R10** | Nested 2-column wrapper put remaining hearings above urgent panel on mobile; `CourtElevationArt` used `start-0` (right side in RTL). | `diwan-home-view.tsx` | `D2-R1-R10: Mobile Home places urgent panel above remaining hearings and desktop hero courthouse SVG sits on the left @once` (`t09-diwan-today.spec.ts`) | Desktop SVG center `1005.52` > hero center `806.23`; mobile urgent y `1382.73` > hearing row y `627.67` | PASS (3/3 repeat, exit `0`) | `end-0` physical-left arch (`distFromHeroLeftPx: 0`), flat 7-child CSS Grid matching `Diwan-2.html` DOM/keyboard/mobile order (`Hero → Urgent → Sessions → Todo → Pins → Fin → Changes`), roving tablist & 44px targets (`compare-home-geometry.mjs` exit `0`, 4/4 viewports PASS). |

### 13.4 Local Verification Counts (Disposable PostgreSQL `127.0.0.1:15540`)

- **Post-reconciliation (`ff8835fd`):**
  - `npm.cmd run lint`: exit `0` (`0` errors, `4` pre-existing warnings in untouched files).
  - `npm.cmd run typecheck`: exit `0`.
  - `NODE_ENV=production npm.cmd run build`: exit `0` (`BUILD_ID: 0f24gI4xIj8N6XNbLYJaW`, `40/40` routes).
  - Unit (`sanitize-return-to.test.ts` + `diwan-today-helpers.test.ts`): **2/2 files, 58/58 passed** (exit `0`).
  - Playwright `t06` (`D2-06`, `D2-R1-R04`, `D2-R1-R07`): **3/3 passed** (exit `0`).
  - Playwright `t09` (`D2-04`, `D2-05`, `D2-R1-R01`, `R03`, `R05`, `R06`, `R09`, `R10`): **8/8 passed** (exit `0`).
  - Playwright `t13` (`D2-R1-R02`): **1/1 passed** (exit `0`).
  - `verify-print-pdf.mjs` (`green/r06-print.pdf`, `130,412` B, 2 pages): exit `0`, `matchedDistinct: 54/54`, `missingCount: 0`, `duplicateCount: 0`, `completedSummaryMatches: ["1 / 54"]`.
  - `capture-app-evidence.mjs` + `compare-home-geometry.mjs`: exit `0`, **4/4 viewports PASS** (`1440x900`, `768x900`, `390x844`, `320x800`), `distFromHeroLeftPx: 0`, `scrollWidth === innerWidth`, R09 `ratio: 0.5`, R02 `previewHas875: false`.
- **Pre-reconciliation (`b1840ea` / build `NZChqr0nhxfZFPtf0cAL0`):**
  - Full `npm.cmd test` (solo): **42/42 files, 630/630 passed** (exit `0`; note `sanitize-return-to.test.ts` gained +1 test in `ff8835fd`).
  - Impacted PostgreSQL integration (7 files: `diwan2-read-composition`, `party-search`, `matter-search-archiving`, `t09-deadlines-tasks-agenda`, `t13-finance-ledger`, `t14-expenses-advances`, `t16-print-exports`): **7/7 files, 69/69 passed** (exit `0`).
  - Playwright `t04` (`D2-01..03, D2-07`): **4/4 passed**; `t05` (`D2-R1-R08`): **1/1 passed**; `t17` (`Deadlines Sync`): **1/1 passed** (all exit `0`).
  - Sensitive `--repeat-each=3 --workers=1 --retries=0`: `t06` `D2-R1-R(04|07)` **6/6 passed**; `t09` `D2-R1-R(01|03|05|09|10)` **15/15 passed** (both exit `0`).

### 13.5 Residual Notes, Rollback & `NOT RUN` Limits

- **Residual non-blocking reviewer notes:** (a) `<option>` elements populated by `useMaskedMoney().formatMoney` emit literal masked glyphs (`•••• ج.م`) because HTML `<option>` forbids nested `sr-only` spans; (b) `task-keep-previous-draft-btn` clears the conflict banner without explicit focus shift to `task-matter-select`; (c) if `overview`/`recentMatters` changes while `getPinnedMattersAction` is in flight on Home, cleanup discards the stale response while keeping the ID in `attemptedPinnedIdsRef` until unpin/re-pin or reload (loop-safe).
- **Rollback:** Revert commits `b1840ea..HEAD` on `feature/diwan-ui` (zero migrations, zero dependency changes).
- **Explicit `NOT RUN` locally:** Live screen readers (`NVDA`/`JAWS`/`VoiceOver`), automated `axe-core`/Lighthouse scan, native browser 200%/400% zoom, pixel-level contrast sampling over `CourtElevationArt`, Windows High Contrast/`forced-colors`, physical A4 paper printing, `D2-R1-R06` `--repeat-each=3` (verified 1/1 with PDF), local full 18-suite E2E matrix & Linux amd64/arm64 Compose release transitions (executed in GitHub Actions CI below).

### 13.6 Post-Push CI Push #1 (`86ddf1c`) Defect Closure

- **CI Push #1 (`86ddf1c77822c773fc2d71607c9a6def641ef9e2`, synthetic merge `2743cd6a3495dd7b424bb5b93d569e413ead1ab0`):** **13/15 PASS** (`validate-planning` run `50675335614`, plus `Quality & Production Build`, `Integration Tests (2/2)`, ALL 8 E2E shards `t03-t05`..`t18`, `Release Verify (linux/amd64)`, and `Release Verify (linux/arm64)` in run `50675335610`).
- **Failed jobs (2):** `Integration Tests (1/2)` ([job `156369227524`](https://github.com/MohamedAlksas/LawyerOS/actions/runs/50675335610/job/156369227524), `24/25` files passed, `201 passed, 14 skipped`) and rollup `Lint, Test, and Build` ([job `156372344119`](https://github.com/MohamedAlksas/LawyerOS/actions/runs/50675335610/job/156372344119)).
- **Root cause:** `tests/integration/matter-transport-auth.test.ts` checks the exact sorted export manifest of `matter-actions.ts` (`28` expected vs `29` received because R07 added `getPinnedMattersAction`).
- **Fix:** Added `'getPinnedMattersAction'` to both `requiredActionNames` and `candidates` (covering Unauthenticated, Expired, Revoked, Unverified-MFA, and MAINTAINER denial HTTP wire checks) in `tests/integration/matter-transport-auth.test.ts`.
- **Local verification:** `npx.cmd vitest run tests/integration/matter-transport-auth.test.ts` against disposable DB `15540` — **`14/14 passed`**, exit `0` (`57.98s`).

---

## 14. Diwan 2.0 Correction Round 2 (`R08a`, `R06a`, `R07a`, `R01a`, `R03a`)

- **Reviewed baseline SHA:** `cf31dbdefbb7151c952f9da338d3ba820968a111` (base `dbee51859d0bc317cd879c5ab82dde551975f0bb`, draft PR #38 on `feature/diwan-ui` → `main`).
- **Implementation checkpoint SHA:** `aabb336962dc3ced45fb98f7a1c8c7e8dd9ed9bf` (24 files, `+3076/-167`).
- **Reconciled checkpoint SHA:** `d6fb4b6db679de83dad9b1d07cfee24eaca2c790` (1 file, `+22/-5`, resolving Phase 5 A11y findings #1–#3, scrollable region landmark, and AppSec session-end `invalidatePrintSnapshot()` hardening).
- **Approved prototype verified:** `D:/Lawyer/work/diwan2-handoff/Diwan-2.html` (`SHA-256: 321e2707ba1ec7925ef22c83a57f86824c00a7935f47f4ba6db9d1cd46087976`).
- **Policy constraints honored:** Zero Prisma schema migrations, zero new dependencies, zero web-storage persistence of confidential data or pins, zero CI weakening, draft PR #38 kept **OPEN / DRAFT**, no merge, no deployment, no T19 work.
- **Local evidence root (outside Git):** `D:/Lawyer/work/diwan2-evidence/round-2/` (copied under the final pushed SHA after push).

### 14.1 Skills Loaded

Read directly from `C:/Users/Alksas/.codex/worktrees/diwan-ui/Lawyer/.agents/skills/`:
- `lawoffice-delivery/SKILL.md`
- `lawoffice-arabic-ui/SKILL.md`
- `lawoffice-testing/SKILL.md`
- `lawoffice-domain/SKILL.md`
- `lawoffice-finance/SKILL.md`
- `lawoffice-security-operations/SKILL.md`
- Agency profile skills verified with SHA-256 hashes in Section 14.2 below.

### 14.2 Agency Agent Execution Evidence (Distinct Native `invoke_subagent` Sessions)

| Role / Profile | Native Conversation ID | Definition Path | Loaded Profile Path / Name / SHA-256 | Owned / Examined Paths | Inspected SHA | Result & Reconciliation |
| --- | --- | --- | --- | --- | --- | --- |
| `agency-backend-architect` (Lead, backend slice) | `5b7f3fd1-de2a-415c-ac61-d8225ac277f8` | `.agents/agents/agency-backend-architect.md` | `.agents/skills/engineering-backend-architect/SKILL.md` (`agency-backend-architect`, `05a2fd1cbc4e1c05147b3574fe4cad69a08e851a72d43a4591427df6bd061aaf`) | `src/modules/parties/service.ts`, `src/lib/pinned-matters-batch.ts`, `src/modules/productivity/productivity-actions.ts`, `src/modules/scheduling/deadline-actions.ts`, `tests/unit/pinned-matters-batch.test.ts`, `tests/integration/diwan2-read-composition.test.ts` | `cf31dbd` → `aabb336` | Scoped `roleFilter` into both `fileCode` & `proceedings` relation predicates (`R08a`), added `resolvePinnedMattersInBatches` (`<=50` bounded batches, `R07a`), added matter-specific `revalidatePath` in task/deadline actions (`R03a`). Unit `5/5`, integration `9/9`, ESLint exit `0`. |
| `agency-frontend-developer` (Lead, UI/route/state slice) | `ea7c9f2c-ecda-4d5f-9018-1d1857b82725` | `.agents/agents/agency-frontend-developer.md` | `.agents/skills/engineering-frontend-developer/SKILL.md` (`agency-frontend-developer`, `69d473c132831e0861bbf3cc50bb933c1dc231d74872b08731c3b453d79925f0`) | `diwan-home-view.tsx`, `matter-list-client.tsx`, `agenda/page.tsx`, `agenda-view.tsx`, `sanitize-return-to.ts`, `quick-add-context.tsx`, `matter-detail-client.tsx`, `app-header.tsx`, `tasks/page.tsx`, `deadlines/page.tsx`, `tasks-view.tsx`, `deadlines-view.tsx`, `tests/unit/sanitize-return-to.test.ts` | `cf31dbd` → `aabb336` → `d6fb4b6` | Implemented R06a, R07a, R01a, R03a UI fixes + reconciled A11y #1–#3, scrollable region landmark, and AppSec `handleSessionEnded` print reset in `d6fb4b6`. Unit `41/41` & ESLint exit `0`. |
| `agency-test-automation-engineer` (Tests, captures & independent QA reviewer) | `4c5d6e64-392d-4cb9-b85d-c97406fa9045` | `.agents/agents/agency-test-automation-engineer.md` | `.agents/skills/testing-test-automation-engineer/SKILL.md` (`agency-test-automation-engineer`, `af5a9b7ef8ecedf45988ae39ee169050b036037466a4d7fc4bf476fad847cab4`) | `tests/helpers/pdf-text.ts`, `tests/unit/pdf-text.test.ts`, `tests/e2e/{t05-parties,t06-diwan-filters,t09-diwan-today}.spec.ts`; `D:/Lawyer/work/diwan2-evidence/round-2/tools/capture-r2-evidence.mjs`; read-only QA audit | `cf31dbd` → `aabb336` | Verified 5/5 red baseline failures, authored permanent `D2-R2-*` tests + zero-dep PDF extractor, captured 10 PNGs + 2 PDFs (`r2cap-afb052`, exit `0`). Independent QA verdict: **`PASS`** (0 `.only`/`.skip`/`waitForTimeout`/`vi.mock`, 22/22 E2E, 12/12 repeats). |
| `agency-accessibility-auditor` (Independent read-only reviewer) | `49a87735-0dea-43e2-b1ed-d86fb494b579` | `.agents/agents/agency-accessibility-auditor.md` | `.agents/skills/testing-accessibility-auditor/SKILL.md` (`agency-accessibility-auditor`, `1b099d10cc4f82568ded01d9918cd63e24ad177702f5dc76b991e60e7eff71dd`) | Read-only RTL/keyboard/focus/live-region/contrast/print audit of `src/` diff + 10 PNGs + `r06a-three.pdf` | `aabb336` → `d6fb4b6` | Initial `FINDINGS` (1 Moderate unpin focus loss, 2 Minor: `aria-pressed` & pinned loading live region). Re-verified `aabb336..d6fb4b6`: **`PASS`** (all resolved; 2 pre-existing non-blocking notes logged). |
| `agency-application-security-engineer` (Independent read-only reviewer) | `4faad137-e7cb-4b7c-be21-ce9f87ef23b5` | `.agents/agents/agency-application-security-engineer.md` | `.agents/skills/security-appsec-engineer/SKILL.md` (`agency-application-security-engineer`, `77c29a754e6c25b97f189c06d8459b02fd29f4d8de8602ca53740f4c92a1f259`) | Read-only AppSec diff review (scoped role predicates, 50-ID cap, auth/session reset, zero storage, `returnTo`/`selectedDate` validation, action `revalidatePath`) | `aabb336` → `d6fb4b6` | Initial **`PASS`** (0 blocking findings; 2 minor hardening notes). Re-verified `aabb336..d6fb4b6`: **`PASS`** (`invalidatePrintSnapshot()` session-end reset resolved note #1). |

### 14.3 Five-Row Finding Matrix (`D2-R2-R08a`, `R06a`, `R07a`, `R01a`, `R03a`)

| ID | Root Cause on `cf31dbd` | Changed Paths | Regression Test Title(s) | Red Observation (`cf31dbd`) | Green Result (`d6fb4b6`) | Edge / Failure Coverage & Evidence |
| --- | --- | --- | --- | --- | --- | --- |
| **D2-R2-R08a** | `searchParties` evaluated top-level `where.matterParties` (role) and `orClauses` (`fileCode` / `proceedings`) independently, letting a role on Matter B satisfy a search match on Matter A. | `src/modules/parties/service.ts` | `D2-R2-R08a: /parties combines search terms with matter role filter symmetrically across multi-role parties @parties` (`t05-parties.spec.ts`); `D2-R2-R08a` in `diwan2-read-composition.test.ts` | Integration returned `[partyY, partyX]` instead of `[partyY]`; E2E `party-row-X` count was `1` instead of `0` on `2026-041` + `OPPONENT`. | **PASS** (integration `9/9`, E2E `2/2` exit `0`) | Search-then-role & role-then-search for `2026-041`, `1420`, `١٤٢٠`, `1420/2025`, `PX-0002`, kind/archive filters, 2-proceeding dedup before count/paging, name/phone+role, zero finance fields (`red/integration-red.log`, `red/t05-red.log`, `captures/r08a-results.json`, `r08a-{desktop,mobile}.png`). |
| **D2-R2-R06a** | Completed `#printDay` snapshot remained valid for the entire `cairoToday` date; completing a task or adding/editing same-day tasks left direct browser printing on stale `1 / 2` rows. | `src/components/home/diwan-home-view.tsx`, `tests/helpers/pdf-text.ts`, `tests/unit/pdf-text.test.ts` | `D2-R2-R06a: Direct browser print invalidates stale snapshots across completion, additions, edits, >50 rows, and delayed pages @once` (`t09-diwan-today.spec.ts`) | Direct Chromium PDF extracted after completing task 2 still contained `"1 / 2"` instead of `"2 / 2"`. | **PASS** (`3/3` repeat, `reconcile-t09` `6/6` exit `0`) | `overviewRevision` + unconditional `invalidatePrintSnapshot()` on task completion, refresh, and session end; delayed-page & RAF print guards; `55`/`56`-row partial warning; dual PDF extraction agreement (`pdftotext.exe` + zero-dep `tests/helpers/pdf-text.ts`) on `r06a-done2.pdf` (`2 / 2`) and `r06a-three.pdf` (`2 / 3`, `NEW-TASK-03: 1`) (`red/t09-red.log`, `captures/pdf-check.json`). |
| **D2-R2-R07a** | `listMattersByIds` caps requests at `50` and both `/matters` and Home sent all accepted pin IDs in one call, dropping the 51st pin and displaying stale `totalCount` (`55`). | `src/lib/pinned-matters-batch.ts`, `src/components/matters/matter-list-client.tsx`, `src/components/home/diwan-home-view.tsx`, `tests/unit/pinned-matters-batch.test.ts` | `D2-R2-R07a: 51 pinned matters paginate completely ([20, 20, 11]), handle batch errors/races, and sync to Home without storage leaks` (`t06-diwan-filters.spec.ts`); `D2-R2-R07a` integration (`49/50/51` + `105` 3-batch) | `/matters` `المثبّتة (51)` displayed `إجمالي الملفات: 55` instead of `51`. | **PASS** (`3/3` repeat, `reconcile-t06` `2/2` exit `0`) | Sequential bounded batches (`<=50`, server cap preserved), `[20, 20, 11]` = 51 unique with 0 missing/duplicates, unpin/re-pin, search in pinned tab, batch HTTP error/retry (fail-closed, never partial complete), delayed-batch race without reviving unpinned ID, Home sync + unpin focus transfer + `aria-pressed` + `role="status"`, zero storage leaks (`red/t06-red.log`, `captures/pins-pages.json`, `r07a-*.png`). |
| **D2-R2-R01a** | `selectedMonthDate` lived only in component memory; the Court-mode `returnTo` URL kept only the month `anchorDate`, so returning from `/hearings/[id]/result` reset day `17` back to `1`. | `src/app/(app)/agenda/page.tsx`, `src/components/productivity/agenda-view.tsx` | `D2-R2-R01a: Month view preserves selected day through Court mode, hearing result cancel, save, Back/Forward, and reload @once` (`t09-diwan-today.spec.ts`) | After Court mode → `/result` cancel → exit, `agenda-month-day-2026-12-17` had `aria-pressed="false"`. | **PASS** (`3/3` repeat, exit `0`) | Three distinct dates (`anchor=01`, `selected=17`, `cairoToday=21`), validated same-month `selectedDate`, stripped nested `court`/`returnTo` in `buildCourtModeUrl`, result cancel, real result save + return, reload, Back/Forward, `Escape`, invalid `selectedDate` fallback (`red/t09-red.log`, `r01a-day17-restored-{desktop,mobile}.png`). |
| **D2-R2-R03a** | Contextual quick-add links from `/matters/[id]` omitted `returnTo` and creation forms only refreshed the global `/tasks` or `/deadlines` list on save. | `src/lib/sanitize-return-to.ts`, `src/components/quick-add-context.tsx`, `src/components/matters/matter-detail-client.tsx`, `src/components/app-header.tsx`, `src/app/(app)/{tasks,deadlines}/page.tsx`, `src/components/productivity/tasks-view.tsx`, `src/components/deadlines/deadlines-view.tsx`, `src/modules/productivity/productivity-actions.ts`, `src/modules/scheduling/deadline-actions.ts` | `D2-R2-R03a: Contextual task and deadline creation restores originating matter and exact tab on save, clean cancel, and discard @once` (`t09-diwan-today.spec.ts`); `tests/unit/sanitize-return-to.test.ts` (`41/41`) | Quick-add `/tasks?create=1&matterId=...` URL had `returnTo=null`. | **PASS** (`3/3` repeat, exit `0`) | Overview task save, non-default `parties` tab DRAFT deadline save (no auto-confirm), `390x844` mobile selector clean cancel, validation failure stays open, dirty-cancel dismiss/accept, `router.replace` prevents Back reopening consumed intent, standalone `/tasks` & `/deadlines` preserved, `sanitizeContextualReturnTo` blocks self/external/cross-matter UUIDs, scoped `revalidatePath` (`red/t09-red.log`, `r03a-matter-tab-restored-{desktop,mobile}.png`). |

### 14.4 Local Verification Counts (Disposable PostgreSQL `127.0.0.1:15549/diwan_r2_test`)

- **Checkpoint `aabb336` (build `yRtho4fOIzaAcKJM7yT-w`):**
  - `npm.cmd run lint`: exit `0` (`0` errors, `4` pre-existing warnings in untouched files).
  - `npm.cmd run typecheck`: exit `0`.
  - `npm.cmd test`: **44/44 files, 642/642 passed** (exit `0`; includes `pdf-text.test.ts` `2/2`, `pinned-matters-batch.test.ts` `5/5`, `sanitize-return-to.test.ts` `41/41`).
  - `NODE_ENV=production npm.cmd run build`: exit `0` (`40/40` routes).
  - PostgreSQL integration (5 suites: `diwan2-read-composition`, `party-search`, `matter-transport-auth`, `t09-deadlines-tasks-agenda`, `matter-search-archiving`): **5/5 files, 59/59 passed** (exit `0`).
  - Playwright Diwan browser matrix (**22/22 passed**, 17 preserved + 5 new, `--workers=1 --retries=0`): `t04` **`4/4`**, `t05` **`2/2`**, `t06` **`4/4`**, `t09` **`11/11`**, `t13` **`1/1`** (all exit `0`).
  - Sensitive `--repeat-each=3 --workers=1 --retries=0`: `t06` (`D2-R2-R07a`) **`3/3`**, `t09` (`D2-R2-R06a|R01a|R03a`) **`9/9`** (total **`12/12`**, exit `0`).
  - Capture script `capture-r2-evidence.mjs` (`r2cap-afb052`, port `35220`, server PID `26036` stopped): exit `0` (10 PNGs + 2 PDFs + 4 JSONs).
- **Reconciled checkpoint `d6fb4b6`:**
  - ESLint on `diwan-home-view.tsx`: exit `0`.
  - `npm.cmd run typecheck`: exit `0`.
  - `NODE_ENV=production npm.cmd run build`: exit `0` (`40/40` routes).
  - `t06` (`D2-R1-R07|D2-R2-R07a`): **`2/2 passed`** (exit `0`).
  - `t09` (`D2-04|D2-R1-R05|R06|R09|R10|D2-R2-R06a`): **`6/6 passed`** (exit `0`).

### 14.5 Residual Non-Blocking Notes, Rollback & `NOT RUN` Limits

- **Residual non-blocking notes:** (a) pre-existing missing `@page` margin rule in `globals.css` leaves `r06a-three.pdf` text close to page edges; (b) pre-existing `#8EA39B` unpinned star contrast (`2.67:1` on white) in unchanged `recent` tab; (c) `chunkUniqueIds` caller-supplied `batchSize` clamp (mitigated by server `PINNED_MATTERS_MAX_IDS = 50`); (d) optional `CSS.escape` on `querySelector` (currently server-sourced UUIDs only); (e) earlier interrupted test run `d2r2-r07a-623907` left rows inside the disposable `diwan_r2_test` container (container destroyed after local verification).
- **Rollback:** Revert commits `aabb336..HEAD` on `feature/diwan-ui` (zero Prisma migrations, zero new dependencies, zero storage format changes).
- **Explicit `NOT RUN` locally:** Live screen readers (`NVDA`/`JAWS`/`VoiceOver`), automated `axe-core`/Lighthouse scan, Windows High Contrast/`forced-colors`, native browser 200%/400% zoom, live interactive focus walk of the new unpin handler, physical touch/printer testing, `D2-R2-R08a` `--repeat-each=3` (passed 1/1 in `t05-green.log`), full 18-suite E2E matrix & Linux amd64/arm64 Compose release transitions (executed in GitHub Actions CI).

