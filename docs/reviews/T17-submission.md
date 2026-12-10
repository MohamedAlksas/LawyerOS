# Task T17 Submission Report — Limited CSV Import, Preview, and Safe Batch Replay

## Summary & Git Publication Metadata

- **Task ID**: `T17` (`docs/tasks/T17.md`) — Limited V1 single-file CSV import (`V1_LIMITED_SINGLE_FILE_MATTERS` v1.0), private staging, Arabic RTL preview & row-by-row review, explicit `ALL_OR_NOTHING` vs `VALID_ONLY` approval, manual similar-party resolution, atomic per-row commit with persistent `ImportSourceLink`, resumable crash/retry recovery, rollback limits after later linked activity, and 7-day staging cleanup.
- **Base commit / snapshot**: `f54b8350a0fdb6e6be3e640180cc17e64932394e` (`origin/main`, PR #35; includes T16 `61cde66` PR #33).
- **Branch / upstream / PR URL**: `feature/t17-csv-import` / `origin/feature/t17-csv-import` / [Draft PR #36](https://github.com/MohamedAlksas/LawyerOS/pull/36) -> `main`
- **Final Verified Implementation SHA (Checkpoint #4)**: `b703c3d0a1496ca7b8a0a77aad63dd4d6564c164` (preceded by Checkpoint #3 `e8242dd31301c939daa359e2a7513449dc5523d3`, Checkpoint #2 `a5b13113beb5cac38577c22d7cd27fec9f000bda`, and Checkpoint #1 `d925051889b1ff3d65967541442a3d578bfddbee`).
- **Submission Report Attestation**: Updated directly on top of `b703c3d0a1496ca7b8a0a77aad63dd4d6564c164` touching only `docs/reviews/T17-submission.md` and pushed to `origin/feature/t17-csv-import`.

## Changed Files (`f54b835..a5b1311` + Submission Attestation)

### Added (`21` files, incl. `T17-submission.md`)
- `docs/IMPORT_TEMPLATE_V1.md`
- `docs/reviews/T17-submission.md`
- `docs/samples/import-v1-sample.csv`
- `playwright.t17.config.ts`
- `prisma/migrations/20261210010000_t17_csv_import/migration.sql`
- `src/app/(app)/imports/page.tsx`
- `src/app/api/imports/[id]/commit/route.ts`
- `src/app/api/imports/[id]/rollback/route.ts`
- `src/app/api/imports/[id]/route.ts`
- `src/app/api/imports/preview/route.ts`
- `src/app/api/imports/route.ts`
- `src/app/api/imports/template/route.ts`
- `src/components/imports/imports-workspace.tsx`
- `src/modules/operations/import-csv.ts`
- `src/modules/operations/import-http.ts`
- `src/modules/operations/import-service.ts`
- `src/modules/operations/import-storage.ts`
- `src/modules/operations/import-types.ts`
- `tests/e2e/t17-csv-import.spec.ts`
- `tests/integration/t17-csv-import.test.ts`
- `tests/unit/t17-import-csv-validation.test.ts`

### Modified (`15` files)
- `.env.example`
- `.github/workflows/ci.yml`
- `package.json`
- `prisma/schema.prisma`
- `public/sw.js`
- `src/components/desktop-sidebar.tsx`
- `src/components/matters/matter-detail-client.tsx`
- `src/components/matters/matter-list-client.tsx`
- `src/components/tablet-drawer.tsx`
- `src/lib/command-palette.ts`
- `src/lib/env.ts`
- `src/modules/matters/matter-service.ts`
- `src/modules/matters/matter-types.ts`
- `src/modules/operations/index.ts`
- `src/modules/parties/service.ts`
- `src/modules/scheduling/hearing-service.ts`
- `src/worker/index.ts`
- `tests/integration/migration-upgrade.test.ts`

## Skills Loaded

- `D:/Lawyer/.agents/skills/lawoffice-delivery/SKILL.md` — governed `feature/t17-csv-import` branch creation from `origin/main`, predecessor verification (`T16` merged in `origin/main`), Checkpoint #1/#2 freeze, native Agency delegation, and honest `NOT RUN` reporting.
- `D:/Lawyer/.agents/skills/lawoffice-domain/SKILL.md` — governed reusing `saveParty`, `openMatter`, `addProceeding`, and `scheduleHearing` inside per-row transactions (`tx`), keeping `Matter` != `Proceeding`, preserving genuine missing fields as explicit drafts, forbidding ambiguous date guessing, forbidding automatic party merging, and enforcing persistent `ImportSourceLink`s + non-destructive rollback limits.
- `D:/Lawyer/.agents/skills/lawoffice-arabic-ui/SKILL.md` — governed S15 `/imports` Arabic RTL layout, `<bdi dir="ltr">` mixed-direction isolation, `"الرقم غير مستكمل"`, `"موكل غير محدد — مسودة"`, `"البيانات لسه محتاجة مراجعة"`, keyboard navigation, `390`/`768`/`1440`/`200%` zoom reflow, failed-commit recovery UX, and zero confidential browser/SW caching.
- `D:/Lawyer/.agents/skills/lawoffice-testing/SKILL.md` — governed unit/integration/PG/HTTP/clock/fault-injection/E2E verification of `T17-TC-01`..`T17-TC-07`, `AC-16`, and `20261210010000_t17_csv_import` migration upgrade & `CHECK` constraints.

## Slice Routing Decision & Agency Agent Evidence

- **Slice routing decision**: Retained default T17 routing from `docs/AGENCY_AGENT_ROUTING.json` (`agency-backend-architect` as Lead; `agency-frontend-developer` and `agency-test-automation-engineer` as independent read-only Supports). All three canonical native profiles were invoked directly via `invoke_subagent` (`Model: "inherit"`, `Workspace: "inherit"`) in `D:\Lawyer` without needing `lawoffice-native-*` aliases.

| Role/profile | Native invocation / conversation ID | Definition path | Loaded profile path/name/hash | Owned/examined paths | Inspected SHA | Result and evidence |
|---|---|---|---|---|---|---|
| Lead: `agency-backend-architect` | `c63d7535-8643-481d-943e-cfd18da21f6f` | `D:/Lawyer/.agents/agents/agency-backend-architect.md` | `D:/Lawyer/.agents/skills/engineering-backend-architect/SKILL.md` / `agency-backend-architect` / `05a2fd1cbc4e1c05147b3574fe4cad69a08e851a72d43a4591427df6bd061aaf` (drift: none) | Owned all T17 implementation & test files in `D:/Lawyer` across Phase 1 and Checkpoint #2 reconciliation | `f54b835`, `d925051` (reconciliation working tree prior to `a5b1311`) | Preflight `PREFLIGHT_PASS`; Phase 1 implementation + reconciliation of all 5 Support findings complete (`lint` 0, `typecheck` 0, `test` 476/476, `t17-csv-import.test.ts` 6/6, `migration-upgrade` T17 1/1, `build` 0, `test:e2e:t17` 3/3) |
| Support 1: `agency-frontend-developer` | `de2f95b2-b886-46a1-9c61-7d942e07bbc8` | `D:/Lawyer/.agents/agents/agency-frontend-developer.md` | `D:/Lawyer/.agents/skills/engineering-frontend-developer/SKILL.md` / `agency-frontend-developer` / `69d473c132831e0861bbf3cc50bb933c1dc231d74872b08731c3b453d79925f0` (drift: none) | Examined `src/app/(app)/imports/page.tsx`, `src/components/imports/imports-workspace.tsx`, `desktop-sidebar.tsx`, `tablet-drawer.tsx`, `command-palette.ts`, `public/sw.js`, `work/t17-evidence/*.png` | `d925051`, `a5b1311` | Preflight `PREFLIGHT_PASS`; Checkpoint #1 **CLEAN** (0 P0/P1/P2; 2 P3 notes incl. Bidi `t.field` polish); Checkpoint #2 delta (`a5b1311`) **CLEAN** (P3 Bidi/wrap polish verified in `t17-preview-390.png` & `t17-preview-1440.png`). Live browser/axe audit `NOT RUN` by reviewer |
| Support 2: `agency-test-automation-engineer` | `35f1f573-02a5-41b3-838b-4ca29a3cc3df` | `D:/Lawyer/.agents/agents/agency-test-automation-engineer.md` | `D:/Lawyer/.agents/skills/testing-test-automation-engineer/SKILL.md` / `agency-test-automation-engineer` / `af5a9b7ef8ecedf45988ae39ee169050b036037466a4d7fc4bf476fad847cab4` (drift: none) | Examined `tests/unit/t17-import-csv-validation.test.ts`, `tests/integration/t17-csv-import.test.ts`, `tests/integration/migration-upgrade.test.ts`, `tests/e2e/t17-csv-import.spec.ts`, `playwright.t17.config.ts`, `.github/workflows/ci.yml`, `src/modules/operations/import-*`, `migration.sql` | `d925051`, `a5b1311` | Preflight `PREFLIGHT_PASS`; Checkpoint #1 raised 2 P2 (E2E keyboard nav & duplicate row; HTTP `MAINTAINER` `403`) + 2 P3 (direct `AuditEvent` query; remaining 4 SQL `CHECK` tests); Checkpoint #2 delta (`a5b1311`) **CLEAN** (all 4 resolved). Test suites `NOT RUN` by reviewer |
| Lead (Remediation): `agency-backend-architect` | `de0b0599-7890-45a5-8d05-d9fe0bc62c88` | `D:/Lawyer/.agents/agents/agency-backend-architect.md` | `D:/Lawyer/.agents/skills/engineering-backend-architect/SKILL.md` / `agency-backend-architect` / `05a2fd1cbc4e1c05147b3574fe4cad69a08e851a72d43a4591427df6bd061aaf` (drift: none) | Owned T17 ponytail remediation across `import-*`, `preview/route.ts`, `worker/index.ts`, `matters/*`, `imports-workspace.tsx`, `IMPORT_TEMPLATE_V1.md`, and unit/integration tests (`e8242dd`, `b703c3d`) | `d1e2372`, `e8242dd` | Preflight `PREFLIGHT_PASS`; implemented all ponytail fixes (`e8242dd`) and reconciled all 3 Support findings (`b703c3d`: `matter-list-client.tsx` P2 badge wrap, `imports-workspace.tsx` P3 44px link, `t17-csv-import.test.ts` P3 `MoneyLine`/`Proceeding.version` assertions) |
| Support 1 (Remediation): `agency-frontend-developer` | `6defeb9c-5c18-434d-bad7-8cc4a6b79b2f` | `D:/Lawyer/.agents/agents/agency-frontend-developer.md` | `D:/Lawyer/.agents/skills/engineering-frontend-developer/SKILL.md` / `agency-frontend-developer` / `69d473c132831e0861bbf3cc50bb933c1dc231d74872b08731c3b453d79925f0` (drift: none) | Examined `imports-workspace.tsx`, `matter-list-client.tsx`, `matter-detail-client.tsx`, `imports/page.tsx`, and refreshed `work/t17-evidence/*.png` | `e8242dd`, `b703c3d` | Preflight `PREFLIGHT_PASS`; Checkpoint #3 (`e8242dd`) raised 1 P2 (`matter-list-client.tsx` desktop `truncate` clipping badge) + 1 P3 (`44px` touch target on matter link); Checkpoint #4 (`b703c3d`) **CLEAN**. Live interactive browser/axe audit `NOT RUN` by reviewer |
| Support 2 (Remediation): `agency-test-automation-engineer` | `09e1a7c7-01fb-459f-801f-74f3c6a15030` | `D:/Lawyer/.agents/agents/agency-test-automation-engineer.md` | `D:/Lawyer/.agents/skills/testing-test-automation-engineer/SKILL.md` / `agency-test-automation-engineer` / `af5a9b7ef8ecedf45988ae39ee169050b036037466a4d7fc4bf476fad847cab4` (drift: none) | Examined `tests/unit/t17-import-csv-validation.test.ts`, `tests/integration/t17-csv-import.test.ts`, `tests/e2e/t17-csv-import.spec.ts`, `src/modules/operations/*`, `preview/route.ts`, `matter-service.ts`, `worker/index.ts` | `e8242dd`, `b703c3d` | Preflight `PREFLIGHT_PASS`; Checkpoint #3 (`e8242dd`) **CLEAN** (1 P3 note for direct `MoneyLine` + `Proceeding.version > 1` assertions); Checkpoint #4 (`b703c3d`) **CLEAN**. Test suites `NOT RUN` by reviewer |

- **Lead reconciliation (Checkpoint #4)**: Lead `agency-backend-architect` (`de0b0599-7890-45a5-8d05-d9fe0bc62c88`) resolved all 3 Support findings (`matter-list-client.tsx` P2, `imports-workspace.tsx` P3, `t17-csv-import.test.ts` P3) in Checkpoint #4 (`b703c3d`), and both Supports independently confirmed **CLEAN** on `b703c3d`.

- **Lead reconciliation**: Lead `agency-backend-architect` (`c63d7535-8643-481d-943e-cfd18da21f6f`) resolved all 5 findings (Support 1 P3 Bidi polish + Support 2 2×P2 & 2×P3) in Checkpoint #2 (`a5b1311`), re-ran all T17 checks, and both supports independently confirmed `CLEAN` on `a5b1311`.

## Behavior Delivered & Exact V1 Template Limits

- **Exact V1 Limited Template (`V1_LIMITED_SINGLE_FILE_MATTERS` v1.0, `docs/IMPORT_TEMPLATE_V1.md`, `docs/samples/import-v1-sample.csv`)**:
  - 17 single-file columns matching `docs/MIGRATION.md`: `source_row_id` (required), `paper_file_code`, `matter_title` (required), `client_name`, `client_phone`, `work_type`, `practice_area`, `court_name`, `register_type`, `case_number`, `case_year`, `next_hearing_date`, `next_hearing_time`, `paper_location`, `review_status`, `reviewer_name`, `review_date`.
  - Limits enforced fail-closed: max `2 MB` UTF-8 CSV, max `500` data rows, `sourceNamespace` slug `^[a-z0-9][a-z0-9._-]{1,63}$`, no universal migration engine, no multi-file linked batches, no financial/opening-balance columns (`opening_balance`, `balance`, `fees`, `paid`, `due`, `advance`, `amount`, `credit`, `debit`, Arabic equivalents rejected at header validation), no automatic party merging, no OCR/malware scanning.
  - Strict Gregorian `YYYY-MM-DD` date parsing (normalizes Arabic-Indic/Persian digits `٠-٩` -> `0-9` with transformation diff; rejects `DD/MM/YYYY`, `MM/DD/YYYY`, `DD-MM-YY`, text dates, and invalid calendar dates with `AMBIGUOUS_OR_INVALID_DATE`).
  - Multi-party/multi-proceeding cell ambiguity (`;`, `|`, `,`, `،`, newline, ` & `, ` + `) stops for review (`AMBIGUOUS_MULTI_PARTY` / `AMBIGUOUS_MULTI_PROCEEDING`).
  - Missing client preserves an explicit `DRAFT` matter (`"موكل غير محدد — مسودة"` + `UNREVIEWED`); court without complete registration preserves a `DRAFT` proceeding (`"الرقم غير مستكمل"`); empty hearing time stays `null` (`"الساعة غير محددة"`).
- **Private Staging, Replay, & Atomic Per-Row Commit (`src/modules/operations/import-*.ts`)**:
  - `previewImport` stages raw CSV privately under `<storageRoot>/imports/{tmp,staged}` (`wx` `0o600` atomic write), validates against active references (`Court`, `PracticeArea`, `StorageLocation`), detects intra-batch duplicate `source_row_id`, checks existing `ImportSourceLink(sourceNamespace, MATTER, sourceRowId)` (identical `rowHash` -> `SKIPPED`; changed `rowHash` -> `INVALID` conflict), detects similar existing parties via `findDuplicateWarnings`, and writes **zero** domain records.
  - `commitImport` supports explicit `ALL_OR_NOTHING` vs `VALID_ONLY` approval and per-row `partyResolutions` (`CREATE_NEW` vs `LINK_EXISTING`), checks batch expiry, claims `IdempotencyRecord` + `ImportBatch.commitLeaseUntil`, and commits each unsettled `PENDING` row in its own `prisma.$transaction` reusing `saveParty(..., { tx })`, `openMatter(..., { tx })`, `addProceeding(..., { tx })`, and `scheduleHearing(..., { tx })`. Controlled interruption resumes only unsettled `PENDING` rows without duplicating committed records.
  - `inspectImportBatchRollback` & `rollbackImportBatch` enforce non-destructive rollback limits: if any imported record has later linked activity (`Hearing`, `HearingResult`, `Task`, `Deadline`, `Document`, `UploadAttempt`, `MoneyTransaction`, `FeeAgreement`, `Expense`, `CommunicationNote`, `MatterAuthorization`, or post-import `version > 1`), destructive rollback is refused (`409` `ImportRollbackBlockedError`) and audited (`IMPORT_ROLLBACK_BLOCKED`).
  - `cleanupExpiredImportStaging` (wired into `src/worker/index.ts`, honoring `RESTORE_MODE`) purges expired raw CSV staging files and clears `rawPayload`/`normalizedPayload`/`transformations`/`similarPartyCandidates` after `IMPORT_STAGING_RETENTION_DAYS` (default `7`), expires abandoned unapproved batches (`EXPIRED`, never accepting rows), and retains redacted mappings/outcomes (`ImportSourceLink`, `rowHash`, `AuditEvent`).
- **API & S15 Arabic RTL UI (`/imports`, `/api/imports/*`)**:
  - Enforces `WRITE_CLIENT_DATA` + `READ_CLIENT_DATA` (`OWNER` only; `MAINTAINER` receives `403` / Arabic `role="alert"` without staged data).
  - Keyboard-accessible Arabic RTL workspace with `<bdi dir="ltr">` isolation, failed-commit recovery querying `GET /api/imports/[id]` (`cache: 'no-store'`), and zero `localStorage`/`IndexedDB`/SW caching (`public/sw.js`).

## Requirements & Acceptance Matrix (`AC-16`, `T17-TC-01` .. `T17-TC-07`)

| ID | Level | Result | Evidence |
|---|---|---|---|
| `T17-TC-01` / `AC-16` | PG + Unit + Browser | **PASS** | `t17-csv-import.test.ts` (zero domain writes on preview; 2 valid rows create expected `Party`/`Matter`/`Proceeding`/`Hearing`, `ImportSourceLink`s, and non-PII `AuditEvent`s `PREVIEW_IMPORT_BATCH`/`COMMIT_IMPORT_BATCH`) + `t17-csv-import.spec.ts` |
| `T17-TC-02` / `AC-16` | PG + Unit + Browser | **PASS** | `t17-csv-import.test.ts` + `t17-import-csv-validation.test.ts` + `t17-csv-import.spec.ts` (ambiguous date `28/12/2026` rejected without guessing; missing client/case number preserved as explicit `DRAFT`; invalid court/relation errors identify rows; `ALL_OR_NOTHING` vs `VALID_ONLY` verified separately) |
| `T17-TC-03` / `AC-16` | PG | **PASS** | `t17-csv-import.test.ts` (intra-batch duplicate rejected; identical batch/row replay skips without duplication; changed payload under original `sourceRowId` or `idempotencyKey` conflicts without overwrite; distinct `sourceNamespace` creates distinct record) |
| `T17-TC-04` / `AC-16` | PG | **PASS** | `t17-csv-import.test.ts` (`_faultInjectAfterUnits: 1` interrupts after 1st atomic unit; committed row retains IDs/outcome; same-key resume processes only unsettled rows with each live record existing once) |
| `T17-TC-05` | PG + HTTP + Browser | **PASS** | `t17-csv-import.test.ts` + `t17-csv-import.spec.ts` (no automatic merge on similar normalized party name; explicit `LINK_EXISTING` vs `CREATE_NEW` resolution; unauthenticated `401` and authenticated `MAINTAINER` `403` on preview/commit/get without leaking staged names) |
| `T17-TC-06` | PG + File + Clock | **PASS** | `t17-csv-import.test.ts` (later linked `Task`/activity blocks destructive rollback with `ImportRollbackBlockedError`; `RESTORE_MODE=true` skips cleanup; advancing clock past 7-day expiry deletes raw staging files, clears raw PII payloads, expires abandoned batch, and retains `ImportSourceLink` + redacted outcomes) |
| `T17-TC-07` | Browser | **PASS** | `t17-csv-import.spec.ts` (`desktop-1440`, `tablet-768`, `mobile-390`, `200%` text zoom, keyboard `Tab`/`ArrowDown`/`Space`/`Enter` navigation, duplicate/draft/error badges, simulated `503` commit failure showing actual persisted outcomes + same-key retry, clean `snapshotStorage`) |

## Commands Actually Run + Exit Status

### On Final Implementation SHA `b703c3d0a1496ca7b8a0a77aad63dd4d6564c164` (Checkpoint #4)
1. `git diff --check` -> **exit `0`**
2. `npm.cmd run lint` -> **exit `0`** (`0` errors, `0` warnings)
3. `npm.cmd run typecheck` -> **exit `0`**
4. `npx.cmd vitest run tests/integration/t17-csv-import.test.ts` -> **exit `0`** (`1/1` file, `7/7` integration tests passed against real PostgreSQL, incl. `TC-07` `MoneyLine` + `Proceeding.version > 1` rollback blockers)
5. `$env:NODE_ENV='production'; npm.cmd run build` -> **exit `0`** (`39/39` static pages + dynamic routes built)
6. `$env:NODE_ENV='test'; $env:PLAYWRIGHT_PORT='3419'; npm.cmd run test:e2e:t17` -> **exit `0`** (`3/3` E2E tests passed: `desktop-1440`, `tablet-768`, `mobile-390`; screenshots refreshed)

### On Checkpoint #3 `e8242dd31301c939daa359e2a7513449dc5523d3`
1. `npm.cmd run lint` -> **exit `0`**
2. `npm.cmd run typecheck` -> **exit `0`**
3. `npm.cmd test` -> **exit `0`** (`29/29` files, `477/477` unit tests passed, incl. `t17-import-csv-validation.test.ts` 7/7)
4. `npx.cmd vitest run tests/integration/t17-csv-import.test.ts tests/integration/matter-search-archiving.test.ts tests/integration/matter-atomicity-idempotency.test.ts tests/integration/hearing-transactions.test.ts tests/integration/party-basic.test.ts tests/integration/worker-process.test.ts` -> **exit `0`** (`6/6` files, `50/50` integration tests passed)
5. `npx.cmd vitest run tests/integration/migration-upgrade.test.ts -t "T17"` -> **exit `0`** (`1` passed, `39` skipped by `-t "T17"` filter)
6. `$env:NODE_ENV='production'; npm.cmd run build` -> **exit `0`**
7. `$env:NODE_ENV='test'; $env:PLAYWRIGHT_PORT='3419'; npm.cmd run test:e2e:t17` -> **exit `0`** (`3/3` E2E tests passed)

### On Earlier Checkpoints (`a5b1311`, `d925051`)
- `npx.cmd prisma validate` / `npx.cmd prisma generate` -> **exit `0`**
- `lint` (0), `typecheck` (0), `npm test` (476/476), `t17-csv-import.test.ts` (6/6), `migration-upgrade.test.ts -t "T17"` (1/1), `build` (0), `test:e2e:t17` (3/3) -> all **exit `0`**

## Screenshots & Sample Artifacts

- `work/t17-evidence/t17-preview-1440.png`, `t17-preview-768.png`, `t17-preview-390.png`: Verified Arabic RTL S15 layout, V1 template limits card, transformations (`<bdi dir="ltr">` with `whitespace-nowrap`), draft badges, similar-party resolution controls, ambiguous-date error (row #4), and intra-batch duplicate error (row #5) with zero horizontal overflow.
- `work/t17-evidence/t17-commit-failure-1440.png`, `t17-commit-failure-768.png`, `t17-commit-failure-390.png`: Verified simulated `503` commit failure recovery banner querying persisted batch state and offering same-idempotency-key retry without claiming uncommitted rows were written.
- `work/t17-evidence/t17-committed-1440.png`, `t17-committed-768.png`, `t17-committed-390.png`: Verified per-row `COMMITTED` outcomes (`"معتمد"`, `"معتمد (مسودة)"`), `"فتح الملف المنشأ"` links, and retained row #4/#5 errors under `VALID_ONLY`.
- `work/t17-evidence/t17-zoom200-1440.png`: Verified `200%` text zoom readability and control accessibility.

## Schema / Data Migrations & Rollback / Recovery Notes

- **Migration**: `prisma/migrations/20261210010000_t17_csv_import/migration.sql` (forward-only, additive: `MigrationVerificationStatus`, 4 nullable `Matter` columns, `ImportBatch`, `ImportRow`, `ImportSourceLink`, partial unique index `import_row_batch_entity_source_active_key`, and 7 SQL `CHECK` constraints). Apply via `npx prisma migrate deploy` after backing up PostgreSQL.
- **Rollback**: Destructive batch deletion is blocked once any imported record has later linked activity (`409` `ImportRollbackBlockedError`); use documented matter/proceeding/hearing/finance correction workflows instead. Unapproved or unlinked batches can be rolled back safely via `rollbackImportBatch`, removing raw staging and archiving unlinked records with an `AuditEvent`.

## Security / Privacy Effects & Known Limitations (`NOT RUN`)

- **Security / Privacy**: `OWNER`-only (`WRITE_CLIENT_DATA` + `READ_CLIENT_DATA`); `MAINTAINER` denied (`403` / forbidden view) with zero staged PII leakage. Raw CSVs live in private `<storageRoot>/imports/staged` (`0o600`), never in `public/`, browser `localStorage`/`IndexedDB`, or `sw.js` cache. `AuditEvent`, `IdempotencyRecord.resultPayload`, and worker logs contain only counts, hashes, and non-PII error codes; raw staging payloads are purged after `IMPORT_STAGING_RETENTION_DAYS` (default `7`).
- **Known Limitations / `NOT RUN` Checks**:
  - Full non-T17 integration suite (`npm run test:integration` across T02–T16) and full non-T17 E2E suite (`npm run test:e2e` across T03–T16) were **NOT RUN** in this task-scoped submission (only T17 unit/integration/migration/E2E + full repo `lint`/`typecheck`/`unit`/`build` ran).
  - Automated `axe-core` contrast scan and live lawyer pilot (`T20`) were **NOT RUN** (deferred to accessibility/pilot gates).
  - Real-data office migration is outside T17 scope (`T21`).
