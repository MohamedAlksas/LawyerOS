# T20 Workstream B Submission — Arabic Court Roll Printing

- **Task ID:** T20 — Workstream B (Arabic Court Roll Printing; separate owner-authorized slice alongside sibling T20 workstreams; does not modify `docs/reviews/T20-submission.md`)
- **Base commit / snapshot:** `origin/main` at `6b43c344c9a3eac1b2294eb836378b5abbf9aedd` (merged PR #44; note `origin/main` subsequently advanced by non-conflicting CI-mirror PR #47 `4fdcbe98238f2e6167e7b58b3592013efa93151f` touching only `.github/*`, `docs/reviews/ci-ghcr-submission.md`, `ops/scripts/backup-lib.mjs`, `ops/scripts/verify-t18-compose.mjs`, and `tests/integration/t19-backup-restore.test.ts` — zero overlap with Workstream B files)
- **Branch / upstream / PR URL:** `feature/t20-court-roll-printing` / `origin/feature/t20-court-roll-printing` / `https://github.com/MohamedAlksas/LawyerOS/pull/48` (Draft)
- **Implementation frozen SHA:** `8b73962fc34bf7cecc902cc93ac7470978e8d3c3` (following initial frozen checkpoint `3b5648378d6920d2d0062bc2d167122e365c0f7c` and accessibility remediation commit)
- **Local HEAD / independently verified remote pushed SHA:** Initial submission pushed at `1d6c9789593d033db201359f1715832714d58ec0`; final PR-URL sync commit HEAD is verified independently via `git rev-parse HEAD`, `git ls-remote`, and PR #48 `headRefOid` (see PR body and submission summary)

## Owner follow-up — one print action in Agenda

The primary «طباعة رول الجلسات» link replaces both shortcuts in the date row. Below 1024 px, expand «التاريخ والفلاتر والطباعة» to reach it. The list of hearings can still be exported from Reports. Earlier screenshots and audit results describe the initial submission.

Local checks on the updated implementation with synthetic data passed: Next.js production build, TypeScript, ESLint on the three edited source/test files, and seven focused T09 Playwright cases (court roll and TC-06c). The desktop test verifies alignment and keyboard activation. A separate local toolbar check covered 320, 390, 768 and 1440 px and 200% text scaling. No physical print job was sent.

## Changed files

Modified existing files (5):
- `src/components/productivity/agenda-view.tsx` — adds `<Link data-testid="agenda-court-roll-button">` labeled «طباعة رول الجلسات» passing the active agenda filter state and `returnTo`; the owner follow-up places this single primary print link alongside the date controls and removes the old print and export shortcuts. Court Mode, the browser print stylesheet and exports in Reports remain available.
- `src/modules/operations/export-http.ts` — maps `CourtRollSnapshotChangedError` to HTTP `409` `{ success: false, code: 'SNAPSHOT_CHANGED', error, currentSnapshotHash }` with `EXPORT_NO_STORE_HEADERS`.
- `src/modules/operations/index.ts` — exports court-roll types, data, shared helpers, and `renderCourtRollPrintHtml`.
- `src/modules/operations/pdf-renderer.ts` — additive optional `displayHeaderFooter?: boolean` (default `true`) and `margin?: RenderPdfMargin` (defaults unchanged); skips header/footer templates when `displayHeaderFooter === false`.
- `src/modules/operations/print-templates.ts` — re-exports `renderCourtRollPrintHtml` from `./court-roll-template`.

New source files (10):
- `src/modules/operations/court-roll-types.ts` — strict DTOs (`COURT_ROLL_MAX_ROWS = 300`), `courtRollRequestSchema`, `CourtRollSnapshotChangedError`, with zero target outcome or roll-number properties.
- `src/modules/operations/court-roll-data.ts` — `RepeatableRead` retrieval, O(1) bounded queries, proceeding-isolated previous-hearing resolution, Cairo date presets and DST-safe math, Arabic-Indic formatting, read-only `OfficeSettings` lookup (never calls upserting `getOfficeSettings()`), deterministic grouping/sorting, snapshot hash, and limit-split resolution metadata.
- `src/modules/operations/court-roll-shared.ts` — browser-safe constants and CSS (`COURT_ROLL_COLUMNS` tuned to `4/11/12/17/17/13/7/19%`, `COURT_ROLL_PAGE_MARGIN` `12mm/10mm`, `15mm` minimum row height, pure `#000000`/`#FFFFFF`, `.court-roll-day-lead` keep-with-first-row, repeating `thead`, zero ellipses/clipping).
- `src/modules/operations/court-roll-template.ts` — server-only `renderCourtRollPrintHtml` embedding local `Noto Sans Arabic`, throwing `ExportValidationError` on `exceedsLimit`, rendering literally empty `<td>` cells for columns 7 and 8.
- `src/app/api/agenda/court-roll/route.ts` — `POST`-only (`405 Allow: POST` otherwise) authorized preview/revalidation endpoint (`EXPORT_DATA` + `READ_CLIENT_DATA`, origin check, `EXPORT_NO_STORE_HEADERS`).
- `src/app/api/agenda/court-roll/pdf/route.ts` — `POST`-only authorized PDF export (`displayHeaderFooter: false`, blocks `exceedsLimit` before Playwright, fail-closed redacted `AuditEvent` `EXPORT_COURT_ROLL_PDF` inside transaction before returning bytes, `Content-Disposition: attachment`, `X-Court-Roll-Snapshot`, `EXPORT_NO_STORE_HEADERS`).
- `src/components/productivity/court-roll.module.css` — component-scoped scroll preview frame and print reset (zero edits to `src/app/globals.css`).
- `src/components/productivity/court-roll-sheet.tsx` — client sheet matching `renderCourtRollPrintHtml` one-to-one, exact 8 RTL columns, `<caption>`, `<th scope="col">`, `<bdi dir="ltr">`, empty blank cells, and `collectCourtRollReviewNotices`.
- `src/components/productivity/court-roll-workspace.tsx` — interactive Arabic RTL filter workspace, custom date validation with field-specific `aria-invalid` and focus movement, live polite count summary, `aria-disabled` transient busy states, empty/error/auth-expired/403/snapshot-stale/over-limit split controls, fallback heading notice, browser print instructions, `document.fonts.ready` + 2× `requestAnimationFrame` + `window.print()`, and ephemeral Blob PDF download (`URL.revokeObjectURL`).
- `src/app/(app)/agenda/court-roll/page.tsx` — Server Component enforcing `EXPORT_DATA` + `READ_CLIENT_DATA`, redirecting unauthenticated requests to `/agenda` (avoiding shared `src/lib/sanitize-return-to.ts` edits), rendering Arabic 403 panel on `AuthorizationError`, sanitizing `returnTo`, and preloading courts and initial roll.

New test files (3):
- `tests/unit/court-roll.test.ts` (20 unit tests)
- `tests/integration/court-roll.test.ts` (4 real PostgreSQL integration tests including O(1) query invariance and 115-row multi-page A4 PDF)
- `tests/e2e/t09-court-roll-printing.spec.ts` (4 Playwright E2E tests across `desktop-1440`, `tablet-768`, `mobile-390`)

Documentation added (1):
- `docs/reviews/t20-court-roll-submission.md` (this file)

Explicitly untouched: `prisma/schema.prisma`, `prisma/migrations/**`, `package.json`, `package-lock.json`, `src/app/globals.css`, `.github/workflows/**`, `outputs/**`, `docs/reviews/T20-submission.md`, launch animation, logo, PWA identity, authentication/scanner modules, and sibling worktrees.

## Skills loaded

- `D:\Lawyer\.agents\skills\lawoffice-delivery\SKILL.md` — single-task scope, baseline checks, honest `NOT RUN` reporting, native Agency evidence, exact PID cleanup.
- `D:\Lawyer\.agents\skills\lawoffice-foundation\SKILL.md` — pinned dependencies, isolated local PostgreSQL, clean reproducible build and checks.
- `D:\Lawyer\.agents\skills\lawoffice-testing\SKILL.md` — real PostgreSQL integration tests, independent expected rows, responsive/RTL/PDF checks, zero mocking of DB constraints.
- `D:\Lawyer\.agents\skills\lawoffice-arabic-ui\SKILL.md` — Arabic RTL (`lang="ar-EG"`, `dir="rtl"`), `<bdi dir="ltr">`, local `Noto Sans Arabic`, zero confidential browser storage, `320/390/768/1440/200%` verification.
- `D:\Lawyer\.agents\skills\lawoffice-security-operations\SKILL.md` — server auth/role gates, `private, no-store` headers, fail-closed redacted audit events, zero secrets/PII in Git/logs/caches.
- `D:\Lawyer\.agents\skills\lawoffice-domain\SKILL.md` — strict Matter vs Proceeding separation, scoped party capacities, Cairo date-only and unknown-time preservation, manual review discipline.

## Slice routing decision

Workstream B is a bounded T20 slice led by **`agency-frontend-developer`** because its primary contract is the Arabic RTL agenda entry, filter/preview workspace, A4 print layout, and print-template presentation. Support ownership stayed strictly partitioned: **`agency-backend-architect`** owned authorized `RepeatableRead` retrieval, DTO contracts, proceeding-isolated previous-hearing resolution, and deterministic ordering; **`agency-test-automation-engineer`** owned synthetic fixtures, unit/integration/E2E tests, and test-race/wrapping assertions; **`agency-accessibility-auditor`** performed independent read-only audits against committed frozen SHAs (`3b5648378d6920d2d0062bc2d167122e365c0f7c`, then re-verification on `8b73962fc34bf7cecc902cc93ac7470978e8d3c3`). No role substitution or same-session persona fallback occurred.

## Agency Agent evidence

| Role/profile | Native invocation / conversation ID | Definition path & SHA-256 | Loaded profile path / YAML name / SHA-256 / drift | Owned/examined paths | Inspected SHA | Result and evidence |
|---|---|---|---|---|---|---|
| Lead — `agency-frontend-developer` | `495bf2ba-fc72-48e2-90d0-23e8f371a248` | `.agents/agents/agency-frontend-developer.md` (`C711D1F92C1F72555AB31E891DDA47D84D1DE7B4494AC186D0D27D93898ACD63`) | `.agents/skills/engineering-frontend-developer/SKILL.md` (`69D473C132831E0861BBF3CC50BB933C1DC231D74872B08731C3B453D79925F0`, **0 drift**) | `agenda-view.tsx`, `court-roll-workspace.tsx`, `court-roll-sheet.tsx`, `court-roll.module.css`, `court-roll-shared.ts`, `court-roll-template.ts`, `print-templates.ts`, `agenda/court-roll/page.tsx` | `6b43c344` (impl), `3b564837` (audit reconciliation) | Delivered UI/preview/print template, tuned `القرار` `14%→19%` after `proof-v1`, reconciled all 10 auditor findings (fixed P2-1..P2-4, P3-3..P3-5 in `court-roll-workspace.tsx` `+127/-44`; deferred P3-1/P3-2; noted P3-6). Parent re-verified `typecheck`, `lint`, `build`, unit, E2E, Edge all exit `0`. |
| Support — `agency-backend-architect` | `6e94195b-ec61-433f-88d2-384b12573c1f` | `.agents/agents/agency-backend-architect.md` (`B501E3156C6FFC17F5CD20D98B0D7594028562A0702F2A2C229D8CE2893BDD84`) | `.agents/skills/engineering-backend-architect/SKILL.md` (`05A2FD1CBC4E1C05147B3574FE4CAD69A08E851A72D43A4591427DF6BD061AAF`, **0 drift**) | `court-roll-types.ts`, `court-roll-data.ts`, `export-http.ts`, `index.ts`, `pdf-renderer.ts`, `api/agenda/court-roll/route.ts`, `api/agenda/court-roll/pdf/route.ts` | `6b43c344` (impl) | Delivered zero-migration DTO & `RepeatableRead` retrieval, proceeding-isolated previous-hearing resolver, read-only `OfficeSettings`, `EXPORT_DATA` + `READ_CLIENT_DATA` gating, `409 SNAPSHOT_CHANGED`, fail-closed audit logging, O(1) bounded queries. Verified by `tests/integration/court-roll.test.ts` (4/4 exit `0`). |
| Support — `agency-test-automation-engineer` | `6bf09760-3764-4f0e-84ab-07f5979f709c` | `.agents/agents/agency-test-automation-engineer.md` (`BF299D591248367363C1A5EC348233B8AB8EAC3516CE2F77CBFE137C3ED041D6`) | `.agents/skills/testing-test-automation-engineer/SKILL.md` (`AF5A9B7EF8ECEDF45988AE39EE169050B036037466A4D7FC4BF476FAD847CAB4`, **0 drift**) | `tests/unit/court-roll.test.ts`, `tests/integration/court-roll.test.ts`, `tests/e2e/t09-court-roll-printing.spec.ts` | `6b43c344` (impl + fixes) | Fixed O(1) query invariance check (`queryCount115 === queryCount1Day <= 16`), per-row/per-cell secret isolation, replaced hardcoded owner surname in synthetic fixture with `الأستاذ طارق سالم`, added strict contiguous wrapped-court PDF assertions, and fixed stale-refresh banner race via `refreshFromStaleBanner()`. Verified by parent runs (unit 20/20, int 4/4, E2E 4/4 exit `0`). |
| Independent Reviewer — `agency-accessibility-auditor` | `bc67fd08-d173-4d47-b119-4b267d5231a9` | `.agents/agents/agency-accessibility-auditor.md` (`DA159B4F7BFF893DB55A5DF36577B6141ECF3812FFCD4C13D0669D72C252E8E7`) | `.agents/skills/testing-accessibility-auditor/SKILL.md` (`1B099D10CC4F82568DED01D9918CD63E24AD177702F5DC76B991E60E7EFF71DD`, **0 drift**) | Read-only audit of UI/template/E2E files + `court-roll-synthetic-a4.pdf` (p1, p7, p12), `page-01/06/12.png`, `edge-print-synthetic.pdf`, all 6 Edge PNGs | `3b5648378d6920d2d0062bc2d167122e365c0f7c`, then **`8b73962fc34bf7cecc902cc93ac7470978e8d3c3`** | Initial audit: **`PASS WITH MINOR FINDINGS`** (0 P0, 0 P1, 4 P2, 6 P3; exact WCAG contrast ratios computed). Re-verification on `8b73962fc34bf7cecc902cc93ac7470978e8d3c3`: **`PASS`** (0 P0, 0 P1, 0 open P2; deferred P3-1/P3-2/P3-6 accepted for draft PR). Formal WCAG 2.2 AA conformance remains `NOT DETERMINED` (manual SR/physical limits `NOT RUN`). |

## Behavior delivered

- Entry point «طباعة رول الجلسات» in `/agenda` routing to `/agenda/court-roll` while preserving filters and `returnTo`.
- Date presets (`TODAY`, `TOMORROW`, `THIS_WEEK`, `NEXT_WEEK`, inclusive `CUSTOM`) in `Africa/Cairo` using the application's established Saturday–Friday week definition, plus court selector (one court or all courts).
- Accessible Arabic validation for inverted/invalid custom ranges (field-specific `aria-invalid`, focus moved to first invalid input), loading, empty state, snapshot staleness (`409 SNAPSHOT_CHANGED`), auth expiration (`401`), access denial (`403`), over-limit (`>300` rows) split guidance, and fallback office-heading notice.
- Exact 8 RTL columns (right-to-left):
  1. `م` (`4%`) — daily consecutive Arabic-Indic sequence restarting at `١` each day
  2. `المحكمة` (`11%`) — recorded court label (and circuit if present)
  3. `رقم الدعوى` (`12%`) — proceeding number/year preserving order, leading zeros, and qualifiers inside `<bdi dir="ltr">`
  4. `اسم الموكل وصفته` (`17%`) — all clients with matter-scoped capacities (archived parties retained on active proceedings)
  5. `الخصم وصفته` (`17%`) — all opponents with matter-scoped capacities
  6. `الجلسة السابقة` (`13%`) — previous hearing date/result on the same proceeding, or `أول جلسة` when confirmed
  7. `رول` (`7%`) — literally empty `<td></td>` for pen entry
  8. `القرار` (`19%`, tuned from initial `14%` after `proof-v1`) — literally empty `<td></td>` for handwritten court decisions
- **Zero-leakage & blank-cell invariant:** Target `Hearing.rollNumber` and target `Hearing.results` are never selected or serialized into `CourtRollDataDTO`, and columns 7–8 remain strictly blank even when the database stores those values.
- **Zero-migration policy (`FIRST_HEARING`):** Without altering `prisma/schema.prisma`, `matter.verificationStatus === 'VERIFIED'` + zero prior hearings resolves to `FIRST_HEARING` (`أول جلسة`); `'UNREVIEWED' | 'DISPUTED'` + zero prior resolves to `UNVERIFIED_HISTORY` (blank on paper, review notice in preview); `null` + zero prior resolves to `NO_PRIOR_HEARING` (blank on paper, review notice in preview).
- **Grouping, inclusion & tie-breaking policy:** Grouped by **Day → Court → Stable within court** (`courtName` `ar` localeCompare → `courtId` → `hearingTime` ascending with `null` last and unknown time preserved → `createdAt` asc → `hearingId` asc). Reuses application status handling for cancelled, rescheduled (`ADJOURNED_TO`), adjourned, and same-day hearings; ambiguous same-day priors emit preview warnings rather than guessing.
- **Print & PDF parity:** A4 portrait (`594.96 × 841.92 pt`), pure `#000000` on `#FFFFFF`, thin `0.75pt` borders, `15mm` min row height, local `Noto Sans Arabic`, repeating `thead`, day-divider keep-with-first-row (`.court-roll-day-lead`), non-splitting rows, zero ellipses/clipping, zero app chrome/URLs/colors, frozen snapshot revalidation before `window.print()` and server PDF generation.

## Requirements and acceptance IDs covered

- Workstream B product contract items 1–6 (agenda entry, A4 proof-first tuning, exact 8-column RTL sheet with truly blank cols 7–8, proceeding-isolated previous hearing & authorization without N+1, pagination/font readiness/snapshot parity, synthetic owner artifacts & Ricoh SP 3500SF Arabic checklist).
- Related ACs: AC-01 (`401`/`403` `MAINTAINER` & unauthenticated enforcement), AC-03 (matter-scoped dual roles, first instance vs appeal isolation), AC-07 (Cairo date-only, DST/midnight boundaries, unknown time preservation), AC-15 (Arabic RTL PDF content & blank handwritten cells). **AC-18 (lawyer hands-on physical trial) remains explicitly `PENDING`.**

## Commands actually run + exit status + short output

Host environment: `Microsoft Windows 11 Pro Build 26300 (10.0.26300)`, `Node v26.13.0`, `Playwright 1.65.0`, `Microsoft Edge 159.0.4402.78`, `Docker version 29.9.2, build a82e528`. Isolated PostgreSQL container `t20-court-roll-postgres` (`postgres:16.8-alpine`, `tmpfs`, loopback `127.0.0.1:55562`); reserved loopback ports `3320–3329`.

**Pre-remediation baseline checks (on `3b5648378d6920d2d0062bc2d167122e365c0f7c` / prior dirty tree):**
- `npm.cmd ci` + `npx.cmd prisma migrate deploy` (isolated PG `55562`): **exit `0`** (643 packages, 54 migrations, `package-lock.json` unchanged).
- `npm.cmd run test` (initial parallel host run): `tests/unit/court-roll.test.ts` **20/20 passed (334ms)**; 58/62 files passed (872 passed, 3 skipped); 4 unrelated unit files hit timeouts under sibling CPU contention.
- Sequential single-worker retry of those 4 unrelated unit files:
  - `t18-round5-regressions.test.ts`: **8/8 passed** (exit `0`).
  - `premerge-findings.test.ts`: **12/12 passed** (exit `0`).
  - `npx.cmd vitest run --maxWorkers=1 tests/unit/t18-round4-regressions.test.ts`: **11/11 passed (133.69s)**, **exit `0`**.
  - `npx.cmd vitest run --maxWorkers=1 tests/unit/prev-release-53-to-54.test.ts`: **31 passed, 3 skipped (24.61s)**, **exit `0`**.
- `npx.cmd vitest run --maxWorkers=1 tests/integration/court-roll.test.ts`:
  - Run 1 failed only on `queryCount <= 12, got 15` (fixed to O(1) invariance `queryCount115 === queryCount1Day <= 16`).
  - Run 2 failed only on `verifyPdfContent` for wrapped `'استئناف القاهرة'` inside `11%` court column (fixed with strict word checks + contiguous wrapped-order assertion; hardcoded owner surname also replaced with `الأستاذ طارق سالم`).
  - Run 3 (`task-398`): **4/4 passed (50.80s)**, **exit `0`**.
- Earlier regression E2E suites (isolated ports `3320–3322`):
  - `npm.cmd run test:e2e:t09` (port `3320`): **90/91 passed** (all T09 agenda, DST/timezone, Home «طباعة اليوم» `D2-R1-R06`/`R2`/`R3` passed; only court-roll test #1 failed on whole-sheet `SECRET_SUMMARY_TOKEN`, fixed to per-row/per-cell isolation).
  - `npm.cmd run test:e2e:t16` (port `3321`): **3/3 passed**, **exit `0`**.
  - `npm.cmd run test:e2e:passkey` (port `3322`): **7/7 passed**, **exit `0`** (including active SW non-caching proof).
- `scripts\Validate-AntigravityKit.ps1`: **PASS** (23 TaskCards, 7 ProjectSkills, 0 Issues, exit `0`; CRLF churn on `outputs/Prompt-Skill-Validation.json` reverted to `origin/main`).
- `tests/e2e/t09-court-roll-printing.spec.ts` debugging iterations:
  - `task-382` (port `3320`): 3/4 passed; Test #1 failed at L519 on wrapped `'محكمة الرول الأولى'` (fixed strictly by `agency-test-automation-engineer`).
  - `task-404` (port `3320`): 3/4 passed; Test #1 failed at L469 (`Expected 409, Received 200`) due to a test race where `fetchRoll()` cleared `snapshotStale` synchronously before `POST /api/agenda/court-roll` finished (fixed via `refreshFromStaleBanner()` awaiting HTTP `200` + detached loading/stale banners).
  - `task-443` (port `3320`): **4/4 passed (2.6m)**, **exit `0`**, `PORT_3320_FREE_AFTER=True`.
- `verify-edge-pwa-screenshots.ts` (`Microsoft Edge 159.0.4402.78`, port `3324`):
  - Run 1 (`task-404`): `EDGE_HEADERS` exact 8 RTL cols, `EDGE_BLANK_CELLS=4 NON_BLANK=0`, `EDGE_SECRET_LEAKED=false`, failed on `ops/scripts/pdf-verify.mjs` decoding `'التجريبية'` as `ةيبيرجتل\b` (confirmed via raw CMap inspection of `OBJ 42`/`OBJ 80` that glyph `<08>` maps to `U+0627 'ا'` and `<1C>` to `U+062F 'د'` — PDF itself is valid and searchable; quirk is in shared `ops/scripts/pdf-verify.mjs`, left untouched as out-of-scope).
  - Run 2 (`task-423`): **exit `0`**, `EDGE_BLANK_CELLS=8 NON_BLANK=0`, `EDGE_SECRET_LEAKED=false`, `EDGE_PDF_SECRET_LEAKED=false`, `EDGE_TODAY_PDF_SECRET_LEAKED=false`, `320/390/768/1440/200%` all `OVERFLOW=false`, `cachedCourtRoll=[]`, `lsKeys=[]`, `ssKeys=["diwan_launch_seen"]`, `PORT_3324_FREE_AFTER=True`.

**Post-accessibility-remediation checks (exact final code SHA `8b73962fc34bf7cecc902cc93ac7470978e8d3c3`):**
- `npm.cmd run typecheck`: **exit `0`**.
- `npm.cmd run lint`: **exit `0`** (`0` errors, `4` pre-existing unrelated warnings in `ops/scripts/generate-release-baseline.mjs:327`, `src/components/documents/document-detail-view.tsx:51`, `tests/unit/scheduling-prod-fixes.test.ts:51`, `tests/unit/t16-export-bugfixes.test.ts:10`).
- `npm.cmd run build`: **exit `0`** (`nextBuildId: LG1l6bmGSyEXdKuS0uuUr`, `appReleaseVersion: rel-0.1.0-3b5648378d69` prior to committing the 1-file a11y delta).
- `npx.cmd vitest run --maxWorkers=1 tests/unit/court-roll.test.ts`: **20/20 passed (2.05s)**, **exit `0`**.
- `npx.cmd playwright test --config=playwright.t09.config.ts tests/e2e/t09-court-roll-printing.spec.ts` (port `3320`): **4/4 passed (58.8s)**, **exit `0`**, `PORT_3320_FREE_AFTER=True`.
- `verify-edge-pwa-screenshots.ts` (`Edge 159.0.4402.78`, port `3324`): **exit `0`**, `EDGE_BLANK_CELLS=12 NON_BLANK=0`, `EDGE_SECRET_LEAKED=false`, `EDGE_PDF_BYTES=133698 PAGE_COUNT=1 VERIFY_OK=true PDF_TEXT_LEN=1797`, `EDGE_PDF_SECRET_LEAKED=false`, `EDGE_TODAY_PDF_BYTES=116837 TODAY_PDF_SECRET_LEAKED=false`, `EDGE_VP_320=320/320`, `EDGE_VP_390=390/390`, `EDGE_VP_768=768/768`, `EDGE_VP_1440=1440/1440`, `EDGE_ZOOM_200=1440/1440` (all `OVERFLOW=false`), `EDGE_PWA={"manifestStatus":200,"display":"standalone","swCount":1,"cachedCourtRoll":[],"lsKeys":[],"ssKeys":["diwan_launch_seen"]}`, `PORT_3324_FREE_AFTER=True`.
- `git diff --check`: **exit `0`**.

## Manual demo steps and observations

1. Sign in as synthetic `OWNER` with TOTP and navigate to `/agenda`.
2. On narrow screens expand «التاريخ والفلاتر والطباعة». Select «طباعة رول الجلسات» in the date controls to open `/agenda/court-roll` with preserved agenda filters and `returnTo`.
3. Exercise `اليوم`, `غداً`, `هذا الأسبوع`, `الأسبوع القادم`, inclusive `فترة مخصصة` (confirming inverted-range alert, `aria-invalid`, and focus movement), and court selector.
4. Confirm exact 8 RTL columns, `١`-restarting daily dividers, `أول جلسة` / previous-hearing notes, warning notices on unreviewed/incomplete history, and completely blank `رول` and `القرار` cells.
5. Click «حفظ كملف PDF» and «طباعة» to verify parity, A4 portrait black-on-white styling, and `409 SNAPSHOT_CHANGED` blocking if data mutates after preview.
6. All 6 updated screenshots under `D:\Diwan-T20-Roll-Artifacts\screenshots\` plus `court-roll-synthetic-a4.pdf` (pages 1, 7, 12) and `edge-print-synthetic.pdf` (page 1) were visually inspected by both coordinator and independent `agency-accessibility-auditor`.

## Screenshots / sample PDF paths (private local owner artifacts, outside Git)

- `D:\Diwan-T20-Roll-Artifacts\proof-v1\court-roll-synthetic-a4.pdf` (pre-tuning `14%` `القرار`, 13 pages)
- `D:\Diwan-T20-Roll-Artifacts\court-roll-synthetic-a4.pdf` (tuned `19%` `القرار`, 12 pages, 115 synthetic rows across 4 days & 3 courts, razor-sharp vector A4)
- `D:\Diwan-T20-Roll-Artifacts\page-01-first.png`, `page-06-mid.png`, `page-12-last.png` (WinRT raster previews; minor stippling noted as rasterizer artifact, vector PDF verified clean)
- `D:\Diwan-T20-Roll-Artifacts\edge-print-synthetic.pdf` (1 page, Microsoft Edge 159.0.4402.78)
- `D:\Diwan-T20-Roll-Artifacts\screenshots\agenda-entry-1440.png`
- `D:\Diwan-T20-Roll-Artifacts\screenshots\court-roll-320.png`
- `D:\Diwan-T20-Roll-Artifacts\screenshots\court-roll-390.png`
- `D:\Diwan-T20-Roll-Artifacts\screenshots\court-roll-768.png`
- `D:\Diwan-T20-Roll-Artifacts\screenshots\court-roll-1440.png`
- `D:\Diwan-T20-Roll-Artifacts\screenshots\court-roll-200pct.png`
- `D:\Diwan-T20-Roll-Artifacts\RICOH-SP3500SF-TRIAL-CHECKLIST-AR.md` (updated for `١٢ صفحة` and printer powered-on status without LAN IP)

## Schema/data migrations and how to apply safely

**None.** Zero changes to `prisma/schema.prisma` or `prisma/migrations/**`.

## Known limitations / NOT RUN checks

- **Google Chrome** print preview and PDF output: `NOT RUN` (Google Chrome is not installed on host; Chromium via Playwright `1.65.0` and Microsoft Edge `159.0.4402.78` were exercised).
- **Real Windows OS print dialog** (manual `Headers & footers` / scaling toggles): `NOT RUN`.
- **Screen reader runtime** (NVDA / JAWS / VoiceOver), PDF/UA tag tree inspection, `prefers-reduced-motion` / `forced-colors` live check: `NOT RUN`.
- **Single-day `100+` hearings roll** (3-digit daily sequence `١٠٠`–`١١٥` inside `4%` `م` column): `NOT RUN` (12-page proof spans 4 days, max daily sequence `٣٠`).
- **Local `scripts\Validate-AgencyAgentRouting.ps1 -VerifyInstalled`**: `NOT RUN` locally (`pwsh` / PowerShell 7 absent on host; covered by GitHub `Planning package validation` / `validate-planning`).
- **Local `ops:verify:t18` and `ops:drill:t19` Compose/restore drills**: `NOT RUN` locally (fixed container names/ports outside reserved namespace; covered by GitHub `release-verify-amd64` / `release-verify-arm64`).
- **Full local `npm run test:integration` & non-T09/T16/passkey E2E suites**: `NOT RUN` locally (covered by GitHub CI shards).
- **Physical Ricoh Aficio SP 3500SF A4 printout, pen-writing space judgment, and lawyer AC-18 acceptance**: **PENDING explicit owner approval.** The printer is powered on, and **zero** printer drivers, setting changes, network probes, or physical print jobs were executed in this session.
- **Deferred P3 polish notes:** RTL native `<select>` caret spacing (P3-1, matches existing `agenda-view.tsx`), `A-00100 / 2026` 2-line wrap & `4%` `م` watch (P3-2, revisit with pen trial), WinRT raster stippling (P3-6, artifact-tool only), review-notice Western digit counts / `prevPrimary` `<bdi>` auto-isolation.

## Security/privacy effects

- All routes enforce `EXPORT_DATA` + `READ_CLIENT_DATA` (`401` unauthenticated, `403` `MAINTAINER`), origin checks, `POST`-only (`405 Allow: POST`), `EXPORT_NO_STORE_HEADERS` (`Cache-Control: private, no-store`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`).
- Fail-closed redacted `AuditEvent` (`EXPORT_COURT_ROLL_PDF`) written before returning PDF bytes.
- Target `Hearing.rollNumber` and target `Hearing.results` are never fetched or serialized into DTO/HTML/PDF.
- Zero persistent client storage of case data (`localStorage=[]`, `cachedCourtRoll=[]` verified in Edge & Chromium E2E).
- Synthetic data only; zero credentials, real client records, court-roll photo, owner surname, or private LAN IP in Git, logs, or PR text.

## Rollback / recovery notes

Because there are zero schema or data migrations and zero modifications to existing agenda actions, rollback is a single revert of the feature branch commits (`git revert`) with no database restore required.

## Unresolved decisions

- **Physical A4 pen-spacing approval (owner & lawyer):** confirm whether `القرار` (`19%`), `رول` (`7%`), `رقم الدعوى` (`12%`), `م` (`4%`), and `15mm` minimum row height feel comfortable with a ballpoint pen on physical Ricoh SP 3500SF output before accepting AC-18 or merging.
- **Shared `ops/scripts/pdf-verify.mjs` CMap decoding quirk** (`<08>`/`<1C>` unmapped on certain Skia subset ligatures) and **shared Diwan RTL `<select>` caret polish** (P3-1) are documented as out-of-scope follow-ups.
