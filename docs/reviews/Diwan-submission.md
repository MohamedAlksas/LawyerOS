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
