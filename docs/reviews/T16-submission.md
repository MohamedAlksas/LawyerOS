# Task T16 Submission Report — Arabic Printing and Authorized Private Exports

## Summary & Git Publication Metadata

- **Task ID**: `T16` (`docs/tasks/T16.md`) — Arabic printing (hearing list, matter summary, administrative receipt, client statement) and authorized private exports (server-side Playwright PDF with local `Noto Sans Arabic`, OWASP formula-safe UTF-8 CSV, `fflate` private Matter ZIP, 24-hour export expiry & isolated cleanup, S13 `/reports` Arabic RTL UI).
- **Base commit / snapshot**: `e1819bde04c408ba13c4c2f8f9db7da43bc47e27` (`origin/main`, PR #32 integrating T15a/T15b/T15c).
- **Branch / upstream / PR URL**: `feature/t16-print-export` / `origin/feature/t16-print-export` / [Draft PR #33](https://github.com/MohamedAlksas/LawyerOS/pull/33) -> `main`
- **Final Verified Implementation SHA (Checkpoint #2)**: `888bb9615503ed5538d7e8488a3124b744e22c6f` (preceded by Checkpoint #1 `3aa83d4def1c330c641f5ceb11128ae03f590b45`).
- **Submission Report Attestation**: Committed directly on top of `888bb9615503ed5538d7e8488a3124b744e22c6f` touching only `docs/reviews/T16-submission.md` and pushed to `origin/feature/t16-print-export`.

## Changed Files (`e1819bd..888bb96` + Submission Attestation)

### Added (`23` files, incl. `T16-submission.md`)
- `docs/reviews/T16-submission.md`
- `playwright.t16.config.ts`
- `prisma/migrations/20261207020000_t16_export_jobs/migration.sql`
- `src/app/(app)/reports/page.tsx`
- `src/app/api/exports/[id]/download/route.ts`
- `src/app/api/exports/[id]/retry/route.ts`
- `src/app/api/exports/[id]/route.ts`
- `src/app/api/exports/route.ts`
- `src/app/api/reports/preview/route.ts`
- `src/components/reports/reports-workspace.tsx`
- `src/modules/operations/export-csv.ts`
- `src/modules/operations/export-data.ts`
- `src/modules/operations/export-http.ts`
- `src/modules/operations/export-service.ts`
- `src/modules/operations/export-storage.ts`
- `src/modules/operations/export-types.ts`
- `src/modules/operations/export-zip.ts`
- `src/modules/operations/index.ts`
- `src/modules/operations/pdf-renderer.ts`
- `src/modules/operations/print-templates.ts`
- `tests/e2e/t16-print-exports.spec.ts`
- `tests/integration/t16-print-exports.test.ts`
- `tests/unit/t16-export-csv-templates.test.ts`

### Modified (`18` files)
- `.env.example`
- `.github/workflows/ci.yml`
- `docs/DEPENDENCIES.md`
- `next.config.ts`
- `package-lock.json`
- `package.json`
- `prisma/schema.prisma`
- `public/sw.js`
- `src/components/desktop-sidebar.tsx`
- `src/components/finance/finance-workspace.tsx`
- `src/components/matters/matter-detail-client.tsx`
- `src/components/productivity/agenda-view.tsx`
- `src/components/tablet-drawer.tsx`
- `src/lib/command-palette.ts`
- `src/lib/env.ts`
- `src/worker/index.ts`
- `tests/integration/migration-upgrade.test.ts`
- `tests/unit/audit-fixes.test.ts`

## Skills Loaded

- `D:/Lawyer/.agents/skills/lawoffice-delivery/SKILL.md` — governed worktree isolation (`D:\Lawyer-t16`), predecessor verification on `origin/main`, Checkpoint #1/#2 freeze, native Agency delegation, and honest reporting.
- `D:/Lawyer/.agents/skills/lawoffice-security-operations/SKILL.md` — governed `EXPORT_DATA` + domain permission checks at request/execution/download, private `exports/` storage isolation, 24h expiry & cleanup preserving `AuditEvent`/`ready/`/`BackupFilePin`, OWASP CSV formula neutralization, `RESTORE_MODE`, and `no-store`/SW non-caching.
- `D:/Lawyer/.agents/skills/lawoffice-arabic-ui/SKILL.md` — governed S13 `/reports` Arabic RTL layout, `<bdi dir="ltr">` mixed-direction isolation, `"الساعة غير محددة"`, administrative receipt labeling, keyboard/focus/`390`/`768`/`1440`/`200%` zoom, and multipage Arabic PDF inspection.
- `D:/Lawyer/.agents/skills/lawoffice-testing/SKILL.md` — governed unit/integration/PG/HTTP/E2E verification of `T16-TC-01` through `T16-TC-07`, `AC-15`, and `20261207020000_t16_export_jobs` migration upgrade.

## Slice Routing Decision & Agency Agent Evidence

- **Slice routing decision**: Retained default T16 routing from `docs/AGENCY_AGENT_ROUTING.json` (`agency-frontend-developer` as Lead; `agency-document-generator` and `agency-application-security-engineer` as independent read-only Supports). All three canonical native profiles were invoked directly via `invoke_subagent` (`Model: "inherit"`, `Workspace: "inherit"`) in `D:\Lawyer-t16` without needing `lawoffice-native-*` aliases.

| Role/profile | Native invocation / conversation ID | Definition path | Loaded profile path/name/hash | Owned/examined paths | Inspected SHA | Result and evidence |
|---|---|---|---|---|---|---|
| Lead: `agency-frontend-developer` | `97a7bccb-817d-4c05-b829-d43841ce52d7` | `D:/Lawyer-t16/.agents/agents/agency-frontend-developer.md` | `D:/Lawyer-t16/.agents/skills/engineering-frontend-developer/SKILL.md` / `agency-frontend-developer` / `69D473C132831E0861BBF3CC50BB933C1DC231D74872B08731C3B453D79925F0` (drift: none) | Owned all T16 implementation & test files in `D:/Lawyer-t16` across Phase 1, Step A, and Phase 4 reconciliation | `e1819bd`, `888bb96` (uncommitted working tree prior to Checkpoint #2) | Preflight PASS; Phase 1 + Step A + Phase 4 reconciliation complete (`lint` 0, `typecheck` 0, `test` 453/453, `t16-print-exports.test.ts` 6/6, `build` 0, `test:e2e:t16` 3/3) |
| Support 1: `agency-document-generator` | `ad4c81c4-ca18-4df5-bd7a-925f4e7f6ae6` | `D:/Lawyer-t16/.agents/agents/agency-document-generator.md` | `D:/Lawyer-t16/.agents/skills/specialized-document-generator/SKILL.md` / `agency-document-generator` / `B739AC3DE64D11B7FDC7E38E4DF401963F61B259871FCBD70581A4FC0976BC58` (drift: none) | Examined `print-templates.ts`, `pdf-renderer.ts`, `export-data.ts`, `export-csv.ts`, `export-zip.ts`, `reports-workspace.tsx`, `work/t16-evidence/*` | `3aa83d4`, `888bb96` | Preflight PASS; Checkpoint #1 raised P1 (E2E CSV selector race), P2 (1-page `sample-hearings.pdf`), P3 (`footerTemplate` missing embedded Arabic font). Re-verified Checkpoint #2 (`888bb96`) + `work/t16-evidence/`: **CLEAN** (all 3 resolved; `t16-export-csv-templates.test.ts` 5/5). Integration/E2E suites `NOT RUN` by reviewer |
| Support 2: `agency-application-security-engineer` | `e478069f-3fcf-4517-9fe9-0255568e3f49` | `D:/Lawyer-t16/.agents/agents/agency-application-security-engineer.md` | `D:/Lawyer-t16/.agents/skills/security-appsec-engineer/SKILL.md` / `agency-application-security-engineer` / `77C29A754E6C25B97F189C06d8459B02FD29F4D8DE8602CA53740F4C92A1F259` (drift: none) | Examined `schema.prisma`, `20261207020000_t16_export_jobs/migration.sql`, `export-*.ts`, `pdf-renderer.ts`, API routes, `reports/page.tsx`, `next.config.ts`, `public/sw.js`, T16 tests | `3aa83d4`, `888bb96` | Preflight PASS; Checkpoint #1 **CLEAN** (0 findings); Checkpoint #2 delta (`3aa83d4..888bb96`) **CLEAN holds** (0 findings). Static inspection only; test suites `NOT RUN` by reviewer |

- **Lead reconciliation**: Lead `agency-frontend-developer` (`97a7bccb-817d-4c05-b829-d43841ce52d7`) resolved all 3 findings from `agency-document-generator` in Checkpoint #2 (`888bb96`), re-ran all T16 verification suites, and both supports independently confirmed `CLEAN` on `888bb96`.

## Behavior Delivered

- **Database & Jobs (`export_job` + `EXPORT_GENERATE`)**: Added `ExportJob`, enums (`ExportReportType`, `ExportFormat`, `ExportJobStatus`), `JobType.EXPORT_GENERATE`, and DB `CHECK` constraints (`export_job_ready_fields_chk`, `export_job_non_ready_no_storage_chk`, `export_job_size_positive_chk`) in `prisma/migrations/20261207020000_t16_export_jobs/migration.sql`. Wired `runExportWorkerTick` and `cleanupExpiredExports` into `src/worker/index.ts`.
- **Operations Module (`src/modules/operations/`)**:
  - **Authorized Data Builders (`export-data.ts`)**: Reuses `reprintReceipt`, `getMatterFinanceSummary`, `getClientStatement`, `getMatter`, `listDocuments`, and `getOfficeSettings` — no duplicated finance calculations or auth bypasses.
  - **Arabic HTML & Playwright PDF (`print-templates.ts`, `pdf-renderer.ts`)**: Offline Chromium (`offline: true`, `javaScriptEnabled: false`, `page.route('**/*', route => route.abort())`), embedded local `Noto Sans Arabic` WOFF2 fonts (both document body and `footerTemplate`), `<html lang="ar-EG" dir="rtl">`, `<bdi dir="ltr">` mixed-direction isolation, `"الساعة غير محددة"` for unknown times, repeated `thead` & `break-inside: avoid` rows, administrative non-tax receipt label, and 3 separate balance categories.
  - **CSV & Private Matter ZIP (`export-csv.ts`, `export-zip.ts`)**: UTF-8 BOM + CRLF + OWASP formula neutralization (`=`, `+`, `-`, `@`, `\t`, `\r` including leading whitespace/control chars); `fflate@0.8.2` Matter ZIP containing `matter-summary.pdf`, optional `hearings.csv`, `finance-statement.csv`, `READY` documents scoped strictly to `matterId` via `authorizeDownload`, and `manifest.json` with SHA-256s and zero `objectKey`s/paths/secrets.
  - **Private Storage, Concurrency & 24h Lifecycle (`export-storage.ts`, `export-service.ts`)**: Dedicated `<storageRoot>/exports/{tmp,ready}` isolated from `ready/` and `quarantine/`, `pg_advisory_xact_lock` concurrency bound (`EXPORT_MAX_CONCURRENCY`, default `2`), live session/role/MFA re-verification at execution and download, 24-hour expiry (`410 Gone`), `RESTORE_MODE`-aware cleanup preserving `AuditEvent`, `ExportJob` metadata, `ready/` source documents, and `BackupFilePin`s.
- **API & S13 UI (`/reports`)**: Added `/api/reports/preview`, `/api/exports`, `/api/exports/[id]`, `/api/exports/[id]/retry`, `/api/exports/[id]/download`, S13 `/reports` page (`ReportsWorkspace`), sidebar/drawer/command-palette navigation links, and deep-link shortcuts from Agenda, Matter, and Finance screens.

## Requirements & Acceptance Matrix (`AC-15`, `T16-TC-01` .. `T16-TC-07`)

| ID | Level | Result | Evidence |
|---|---|---|---|
| `T16-TC-01` / `AC-15` | Integration + E2E + Artifact | **PASS** | `t16-print-exports.test.ts` + `t16-print-exports.spec.ts` + `work/t16-evidence/sample-hearings.pdf` (6 pages, 34 hearings, 334,173 B; inspected pages 1–6) |
| `T16-TC-02` / `AC-15` | Integration + E2E | **PASS** | `t16-print-exports.test.ts` + `t16-print-exports.spec.ts` (matter summary, administrative receipt + reprint reusing exact `receiptNumber`, statement matching `getClientStatement`) |
| `T16-TC-03` / `AC-15` | Unit + Integration + E2E + Artifact | **PASS** | `t16-export-csv-templates.test.ts` + `t16-print-exports.test.ts` + `work/t16-evidence/sample-hearings.csv` (10,240 B, UTF-8 BOM, 35 lines; OWASP formula triggers neutralized) |
| `T16-TC-04` | Integration + E2E + Artifact | **PASS** | `t16-print-exports.test.ts` + `fflate.unzipSync` on `work/t16-evidence/sample-matter.zip` (207,700 B; only Matter 1 `READY` docs & records, verified SHA-256 manifest, zero secrets/`objectKey`s) |
| `T16-TC-05` | Integration (PG + HTTP) | **PASS** | `t16-print-exports.test.ts` (unauthenticated & `MAINTAINER` denied; post-queue and post-ready session revocation & role downgrade fail execution and reject copied download URLs with 0 bytes) |
| `T16-TC-06` | Integration (PG + File + Clock) | **PASS** | `t16-print-exports.test.ts` (fault injection cleans staged bytes & sets `FAILED` with `storageKey = null`; retry succeeds; >24h expiry returns `410`; cleanup sets `EXPIRED`, preserves `AuditEvent`, `ready/` docs, and `BackupFilePin`s; `RESTORE_MODE` skips cleanup) |
| `T16-TC-07` | Browser E2E + Integration | **PASS** | `t16-print-exports.spec.ts` (`desktop-1440`, `tablet-768`, `mobile-390`, `200%` text zoom, keyboard Tab/Enter, `snapshotStorage` clean, failure/retry UI) + `t16-print-exports.test.ts` (concurrency cap <= 2) |

## Commands Actually Run + Exit Status

### On Final Implementation SHA `888bb9615503ed5538d7e8488a3124b744e22c6f` (in `D:\Lawyer-t16`)
1. `git diff --check` -> **exit `0`**
2. `npm.cmd run lint` -> **exit `0`** (`0` errors, `0` warnings)
3. `npm.cmd run typecheck` -> **exit `0`**
4. `npm.cmd test` -> **exit `0`** (`26/26` files, `453/453` unit tests passed)
5. `npx.cmd vitest run tests/integration/t16-print-exports.test.ts` -> **exit `0`** (`1/1` file, `6/6` integration tests passed)
6. `$env:NODE_ENV='production'; npm.cmd run build` -> **exit `0`** (`35/35` routes built)
7. `$env:NODE_ENV='test'; $env:PLAYWRIGHT_PORT='3318'; npm.cmd run test:e2e:t16` -> **exit `0`** (`3/3` E2E tests passed: `desktop-1440`, `tablet-768`, `mobile-390`)

### On Checkpoint #1 `3aa83d4def1c330c641f5ceb11128ae03f590b45` (prior to `888bb96` test-only/font-footer diff)
- `npx.cmd prisma validate` / `npx.cmd prisma generate` / `npx.cmd prisma migrate deploy` -> **exit `0`** (`20261207020000_t16_export_jobs` applied)
- `npx.cmd vitest run tests/integration/migration-upgrade.test.ts` -> **exit `1`** (`36/38` passed, including `T16 export_job migration upgrade and CHECK constraints (T16)` in `1646ms`; `2` pre-existing T15 tests `20261206030000 -> 20261206040000` and `20261206040000 -> 20261206050000` hit their hardcoded `120000ms` per-test timeout under local Windows PG I/O).

## Sample Artifacts & Visual Observations

- `work/t16-evidence/reports-1440.png` (`129,630 B`), `reports-768.png` (`103,508 B`), `reports-390.png` (`99,833 B`): Verified Arabic RTL S13 layout, active sidebar/drawer navigation, 5 report cards stacking cleanly across desktop/tablet/mobile, touch-friendly `>=44px` controls, and zero horizontal overflow.
- `work/t16-evidence/sample-hearings.pdf` (`334,173 B`, 6 pages): Visually inspected pages 1–6 via `read_file`; connected `Noto Sans Arabic` text, right-aligned office header, metadata block (creator, Cairo timestamp, filter summary), repeated table header across all 6 pages, complete unsplit rows, `<bdi dir="ltr">` codes/docket numbers, `"الساعة غير محددة"` for unknown times, and Arabic footer `صفحة X من 6`.
- `work/t16-evidence/sample-hearings.csv` (`10,240 B`, 35 lines): Verified UTF-8 BOM + Arabic header + 34 hearing rows.
- `work/t16-evidence/sample-matter.zip` (`207,700 B`): Verified via `fflate.unzipSync` (`matter-summary.pdf`, `hearings.csv`, `finance-statement.csv`, `documents/001-...pdf`, `manifest.json`).

## Schema/Data Migrations & Rollback Notes

- Migration `prisma/migrations/20261207020000_t16_export_jobs/migration.sql` is purely additive (`JobType` enum value, `ExportReportType`/`ExportFormat`/`ExportJobStatus` enums, `export_job` table + CHECK constraints). Safe to apply on existing T15c databases (`prisma migrate deploy`) without modifying or migrating existing domain tables.
- Rollback: revert application release, drop `export_job` and the 3 new export enums if needed (note: PostgreSQL does not remove an added enum value `EXPORT_GENERATE` from `JobType` without recreating the enum, which is harmless if unused).

## Known Limitations / NOT RUN Checks

- Full repository E2E suite (`npm.cmd run test:e2e` across T03–T15c) and non-T16 integration suites (`t03`–`t15c`) were `NOT RUN` locally in `D:\Lawyer-t16` (covered by CI matrix on PR #33).
- In `migration-upgrade.test.ts` on local Windows PG, `36/38` passed (including T16's upgrade test) while `2` pre-existing T15 tests hit their `120s` per-test timeout due to local Windows disk I/O across 45 migrations.
- Spreadsheet rendering in desktop Excel/LibreOffice Calc was `NOT RUN` (CSV formula neutralization and RFC 4180 round-trip verified via `parseCsv` unit/integration tests and raw byte inspection).

## Security & Privacy Effects

- All `/reports` pages and `/api/reports/*`, `/api/exports/*` routes enforce `requireActor` + `EXPORT_DATA` + domain permissions (`READ_CLIENT_DATA`, `READ_FINANCE`, `READ_DOCUMENTS`), origin/CSRF checks, and `Cache-Control: private, no-store` (`public/sw.js` never caches `/reports` or `/api/exports/*`).
- Playwright PDF rendering runs offline with `javaScriptEnabled: false` and `page.route('**/*', route => route.abort())` to prevent SSRF.
- Export files live under `<storageRoot>/exports/{tmp,ready}`, expire after 24 hours (`410`), and cleanup never touches `AuditEvent`, `ready/` source documents, or `BackupFilePin`s.

## Code Review Remediation Addendum (2026-12-08)

- **Migration Collision & Production Dependency**:
  - Renamed T16 migration from `20261207020000_t16_export_jobs` to `prisma/migrations/20261208000000_t16_export_jobs` to eliminate timestamp collision with `20261207020000_t15_final_audit_remediation` (published separately in [PR #34](https://github.com/MohamedAlksas/LawyerOS/pull/34)).
  - Added pinned `playwright-core@1.65.0` to `package.json` `dependencies` (and `package-lock.json` + `docs/DEPENDENCIES.md`) so server-side Arabic PDF rendering works in `--omit=dev` production environments.
- **Security, Worker Lease & Storage Lifecycle (`src/modules/operations/export-service.ts`)**:
  - Enforced domain-scoped permissions (`assertExportScopePermissions`: `READ_FINANCE` / `READ_DOCUMENTS`) across `getExportJob`, `retryExportJob`, and `authorizeExportDownload`.
  - Brought `verifyJobActorAndSession` to full parity with `requireActor` (fail closed on missing `requestedSessionId`, `twoFactors[0].verified === true`, 12h max lifetime, 30m inactivity timeout, and `session.createdAt >= account.updatedAt`).
  - Added `JobRun` lease tracking (`lockedBy`, `leaseUntil`, `DEFAULT_EXPORT_LEASE_MS = 5m`) and automatic stale `GENERATING` recovery in `runExportWorkerTick` so worker crashes cannot deadlock concurrency slots.
  - Fixed `retryExportJob` vs `cleanupExpiredExports` race and orphan file leak: `retryExportJob` locks with `FOR UPDATE`, supports expired-by-clock `READY` rows, and deletes `previousStorageKey`; `cleanupExpiredExports` claims rows atomically with `updateMany` before deleting files; `mapExportJobToDTO` surfaces clock-expired `READY` rows as `EXPIRED`.
- **Arabic Localization, Cairo Dates, Completeness & S13 UI**:
  - Added `src/modules/operations/export-labels.ts` and localized all Prisma enum outputs in PDF/CSV (`MatterStatus`, `MatterPartyRole`, `DocumentType`, `PaymentMethod`, `MoneyTransactionKind`, `MoneyTransactionStatus`).
  - Fixed `ADMINISTRATIVE_RECEIPT` issued date in `print-templates.ts` to use `getCairoTodayDateString(new Date(r.issuedAt))` instead of UTC `.slice(0, 10)`.
  - Rendered `deadlines` and `tasks` in `MATTER_SUMMARY` PDF, respected `includeDocuments` for `MATTER_ARCHIVE_ZIP`, paginated `listDocuments` up to 1,000 docs, raised matter row limits to 500 with `truncationWarnings`, forwarded `prismaOverride`, and added 30s timeouts in `pdf-renderer.ts`.
  - Hardened `src/app/(app)/reports/page.tsx` (`READ_CLIENT_DATA`, `READ_FINANCE` gating for receipts, deep-link hydration, and week-range default scoped only to `HEARING_LIST`) and `src/components/reports/reports-workspace.tsx` (per-report date state, strict `scopePayload`, `formatCairoInstantArabic`, and `effectiveStatus` handling).
- **Observed Verification Results (2026-12-08)**:
  - `npx.cmd prisma validate` / `npx.cmd prisma generate` / `npx.cmd prisma migrate deploy` (`20261208000000_t16_export_jobs` on `lawoffice_test`) -> **exit `0`**
  - `npm.cmd run lint` -> **exit `0`** (`0` errors, `0` warnings)
  - `npm.cmd run typecheck` -> **exit `0`**
  - `npm.cmd test` -> **exit `0`** (`26/26` files, `454/454` unit tests passed)
  - `npx.cmd vitest run tests/integration/t16-print-exports.test.ts` -> **exit `0`** (`1/1` file, `7/7` tests passed)
  - `npx.cmd vitest run tests/integration/migration-upgrade.test.ts -t "T16 export_job"` -> **exit `0`** (`1` passed, `37` skipped)
  - `$env:NODE_ENV='production'; npm.cmd run build` -> **exit `0`** (`35/35` routes built)
  - `$env:NODE_ENV='test'; $env:PLAYWRIGHT_PORT='3319'; npm.cmd run test:e2e:t16` -> **exit `0`** (`3/3` viewports passed)

## Main Merge Sync & Final Polish Addendum (2026-12-08)

- **Main Integration & CI E2E Fixes (`28d6887`)**:
  - Merged `origin/main` (`38f9166`, PR #34) into `feature/t16-print-export` with both `20261207020000_t15_final_audit_remediation` and `20261208000000_t16_export_jobs` intact.
  - Updated `tests/helpers/t04-constants.ts` to include `/reports` (`navReports`) in `T04_ALLOWED_NAV_HREFS` and remove it from `T04_FORBIDDEN_MODULE_ROUTES`.
  - Placed `export-receipt-pdf-link` before `reprint-receipt-button` in `src/components/finance/finance-workspace.tsx` to preserve `Tab` adjacency to `open-refund-tx-button`.
  - Verified locally: `migration-upgrade.test.ts -t "T16 export_job"` (`1/1`), `test:e2e:t04` (`47/47`), `test:e2e:t15b` (`5/5`), `test:e2e:t16` (`3/3`).
- **Final Hardening Pass**:
  - `src/modules/operations/export-service.ts`: guarded `runExportWorkerTick` `catch` block with `lockedBy: workerId` ownership before marking `FAILED`; verified `SHA-256` integrity and used `recordAuditEvent` in `authorizeExportDownload`; aligned `listExportJobs` `READY`/`EXPIRED` filters with clock expiry.
  - `src/modules/operations/export-http.ts` & `/api/exports/*`: added `sanitizeExportRequestId` and `405 Allow: GET` handlers (`HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`) on `/api/exports/[id]/download`.
  - `src/worker/index.ts`: passed `workerId` to `runExportWorkerTick({ workerId })` and guarded `cleanupExpiredExports()` with `if (!stopping)`.
- **Observed Final Verification Results**:
  - `npm.cmd run lint` -> **exit `0`** (`0` errors, `0` warnings)
  - `npm.cmd run typecheck` -> **exit `0`**
  - `npm.cmd test` -> **exit `0`** (`26/26` files, `455/455` unit tests passed)
  - `npx.cmd vitest run tests/integration/t16-print-exports.test.ts` -> **exit `0`** (`1/1` file, `7/7` integration tests passed)
  - `$env:NODE_ENV='production'; npm.cmd run build` -> **exit `0`** (`35/35` routes built)
  - `$env:NODE_ENV='test'; $env:PLAYWRIGHT_PORT='3322'; npm.cmd run test:e2e:t16` -> **exit `0`** (`3/3` viewports passed)
