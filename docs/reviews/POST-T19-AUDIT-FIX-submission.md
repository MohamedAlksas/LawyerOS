# LawOffice OS — POST-T19-AUDIT-FIX Submission & Evidence Report

- **Task ID:** `POST-T19-AUDIT-FIX` (Independent correction after merged PR #39 / T19)
- **Base commit / snapshot (`origin/main`):** `2ff0cdff316e51b6b51739c2e5eaf0cb969c3089` (PR #39 squash merge; tree `b881e0ced2597561fa26a689b0452903c5f4e374`; PR #39 left untouched and `MERGED`)
- **Branch / Upstream:** `fix/post-t19-audit-regressions` / `origin/fix/post-t19-audit-regressions`
- **Implementation commits:**
  - `2160f50ddde35d83cef9cf593bd91211514ce44a` — 24 implementation files (19 verified post-T19 fixes + `ops-health.ts` readiness cache invalidation refinement)
  - `5f3c43708e5d51417146c5be96e99b15b42a28b1` — 7 test files (4 transaction fixture repairs, 3 new regression test files, strengthened `auth.test.ts`, and `t18-operations-s14.spec.ts` alignment)
- **Final publication SHA / PR URL / live GitHub Actions rollup:** Recorded in the pull request description and owner handoff after the final push to avoid a self-referencing commit loop.

## Single-Session Owner Override

> **One-time owner exception for `POST-T19-AUDIT-FIX`:** The project owner explicitly waived the repository's native Agency lead, support, child-agent, delegation, and `BLOCKED_NATIVE_AGENTS` requirements for this assignment only. All review, fixture repairs, verification, edits, commits, and publication were executed by a single Gemini session using zero subagents, zero browser agents, zero delegated reviews, zero parallel AI sessions, and zero simulated personas. No policy, routing, validator, or installed agent files were modified.

## Skills Loaded & Canonical References Read

- `.agents/skills/lawoffice-delivery/SKILL.md` — task boundaries, isolated worktree discipline, honest reporting, and owner-review stop gate.
- `.agents/skills/lawoffice-testing/SKILL.md` — behavioral verification, real PostgreSQL integration, full Playwright RTL matrix, and no weakened assertions.
- `.agents/skills/lawoffice-security-operations/SKILL.md` — auth request validation, restore-mode enforcement, backup write gates, escrow/redaction hygiene, and recovery proofs.
- Canonical docs inspected: `PRODUCT.md`, `GLOSSARY.md`, `docs/PRD.md`, `docs/REVIEW_PROTOCOL.md`, `docs/GIT_WORKFLOW.md`, `.github/PULL_REQUEST_TEMPLATE.md`, `docs/tasks/T19.md`, `package.json`, `vitest.config.mjs`, `.github/workflows/ci.yml`, `.github/workflows/planning-validation.yml`.

## Agency Agent Evidence

- **Not applicable by explicit one-time owner override for `POST-T19-AUDIT-FIX`.** Zero subagents or delegated roles were invoked.

## Slice Routing Decision

- **Single-session owner-assigned slice:** Bounded defect correction porting the 19 reviewed local security/operations fixes on top of merged T19 (`2ff0cdff316e51b6b51739c2e5eaf0cb969c3089`), repairing the 4 missing transaction-mock fixtures, resolving 2 real interactions found during local T18/T19 Playwright E2E verification, and adding focused regression coverage. No schema, dependency, lockfile, workflow, deployment, or T20 changes.

## Changed Files (31 code/test files + this report)

### Implementation (24 files — commit `2160f50`)
- `ops/scripts/backup-lib.mjs`
- `ops/scripts/key-escrow.mjs`
- `ops/scripts/pdf-verify.mjs`
- `ops/scripts/reconcile-backups.mjs`
- `ops/scripts/run-backup.mjs`
- `ops/scripts/run-retention.mjs`
- `src/app/api/auth/[...all]/route.ts`
- `src/app/api/imports/[id]/commit/route.ts`
- `src/app/api/imports/[id]/rollback/route.ts`
- `src/app/api/imports/preview/route.ts`
- `src/app/api/operations/restore-drills/route.ts`
- `src/lib/env.ts`
- `src/modules/documents/document-service.ts`
- `src/modules/identity/lockout.ts`
- `src/modules/operations/backup-gate.ts`
- `src/modules/operations/export-service.ts`
- `src/modules/operations/import-http.ts`
- `src/modules/operations/import-service.ts`
- `src/modules/operations/ops-health.ts`
- `src/modules/operations/restore-control-service.ts`
- `src/modules/reminders/reminder-errors.ts`
- `src/modules/reminders/reminder-service.ts`
- `src/modules/settings/reference-actions.ts`
- `src/modules/settings/reference-service.ts`

### Tests (7 files — commit `5f3c437`)
- `tests/unit/auth.test.ts` (modified — `F-0ad614f309`, `X-0e71fc7d74`, `X-56a1a4f563`, valid forwarding checks)
- `tests/unit/matters-parties-fixes.test.ts` (modified — added inactive `systemMaintenanceGate.findUnique` to hoisted `mockTx`)
- `tests/unit/scheduling-prod-fixes.test.ts` (modified — added inactive `systemMaintenanceGate.findUnique` to both `#12` local `tx` objects)
- `tests/unit/security-audit-auth-availability.test.ts` (new — `X-8fa5e2e2cf`, `X-041a31a346` incl. default 2s TTL & marker invalidation, `F-f064d6e706`)
- `tests/unit/security-audit-ops-scripts.test.ts` (new — `F-9982fcf1c3`, `F-974d52f3d4`, `F-57aae64b76`, `X-aa08abca34`, `F-00a972fc71`)
- `tests/unit/security-audit-write-gates.test.ts` (new — `X-7d25813a33`, `F-411d668fa4`, `X-89211c0746`, `X-9990ae878f`, `F-ca85da66ca`, `X-7edf24db41`, `X-bbcdf3e6fd`, `F-c93c50f324`)
- `tests/e2e/t18-operations-s14.spec.ts` (modified — explicitly asserts HTTP `503 BACKUP_MAINTENANCE_ACTIVE` while the write gate is active, then toggles the gate off during drill report POSTs and back on for S14 banner verification)

## Behavior Delivered

### Repair of the 4 Pre-Existing Unit Failures
- **Before fix (`--retry=0`):** `tests/unit/matters-parties-fixes.test.ts` (both `#42` cases) and `tests/unit/scheduling-prod-fixes.test.ts` (both `#12` cases) failed with `TypeError: Cannot read properties of undefined (reading 'findUnique')` inside `assertWritesAllowedInTx` → `readGateStatusInTx` → `getBackupWriteGateStatus` because `systemMaintenanceGate.findUnique` was mocked only on outer `mockPrisma`, not on the transaction objects passed to `$transaction` callbacks.
- **Minimal fix:** Added `systemMaintenanceGate: { findUnique: vi.fn().mockResolvedValue(null) }` to hoisted `mockTx` in `matters-parties-fixes.test.ts` and to both `#12` local `tx` objects in `scheduling-prod-fixes.test.ts`. Preserved outer mocks, all original assertions, and all production write-gate checks.
- **After fix (`--retry=0`):** `matters-parties-fixes.test.ts` (7/7), `scheduling-prod-fixes.test.ts` (8/8), and `security-audit-write-gates.test.ts` (8/8) passed (`23/23`).

### Additional Refinements Found During Full Local Verification
1. **Readiness cache staleness (`src/modules/operations/ops-health.ts` — `X-041a31a346`):** Local E2E `T18-R04` failed after clicking Refresh when `backup-status.json` transitioned from missing to `SUCCESS` within the 2s production TTL. Added a lightweight `lstatSync` marker fingerprint (`ino:size:mtimeNs:ctimeNs:type` or error code) to the `getSanitizedReadinessSummary` cache key so `/api/health/ready` keeps full 2s caching + in-flight coalescing while immediately invalidating on marker changes, and passed `{ cacheTtlMs: 0 }` from `getAuthorizedOperationalStatus` so authenticated `/api/operations/status` and `/settings/operations` SSR/Refresh always observe live state.
2. **T19 S14 E2E write-gate alignment (`tests/e2e/t18-operations-s14.spec.ts` — `X-7edf24db41`):** Local E2E `T19 S14` previously posted drill reports expecting `201` while `backup-write-gate` was explicitly active, which now correctly returns HTTP `503 BACKUP_MAINTENANCE_ACTIVE`. Kept `X-7edf24db41` completely intact, added an explicit `503 BACKUP_MAINTENANCE_ACTIVE` E2E assertion during the active gate, and deactivated the gate only for drill report submissions before re-enabling it to verify the maintenance banner alongside drill cards.
3. **Export worker test mock parity (`tests/unit/security-audit-write-gates.test.ts`):** Added `credentialVersion: 1` to the `user.findUnique` mock so the `X-9990ae878f` test exercises the intended render-failure and gate-activation paths rather than short-circuiting with `SESSION_EXPIRED`.

### 19 Verified Local Corrections

| # | ID | Path / Symbol | Verification Summary | Result |
|---|---|---|---|---|
| 1 | `F-0ad614f309` | `src/app/api/auth/[...all]/route.ts` (`POST`) | Rejects non-allowlisted sign-in `Content-Type` headers with 400 + `no-store`/`DENY` before parsing/forwarding; valid JSON and form sign-in forwarded with `rememberMe` stripped (`auth.test.ts`) | Verified |
| 2 | `X-0e71fc7d74` | `src/app/api/auth/[...all]/route.ts` (`POST`, `parseBoundedJsonObject`) | Rejects UTF-8 BOM, malformed JSON, `null`, `[]`, numbers, strings, empty body; forwards validated reserialized JSON object (`auth.test.ts`) | Verified |
| 3 | `X-56a1a4f563` | `src/app/api/auth/[...all]/route.ts` (`POST` MFA routes) | Rejects UTF-8 BOM, `null`, `[]`, malformed JSON before cookie/handler execution; retains `trustDevice`/`disableSession` guards and reserializes validated body (`auth.test.ts`) | Verified |
| 4 | `X-8fa5e2e2cf` | `src/modules/identity/lockout.ts`, `src/app/api/auth/[...all]/route.ts` | Unauthenticated sign-in counters scoped by `(userId, normalizedClientIp)` using `getIP` + `TRUSTED_PROXY_IPS`; case/whitespace normalized; authenticated lockout remains separate (`security-audit-auth-availability.test.ts`) | Verified |
| 5 | `X-041a31a346` | `src/modules/operations/ops-health.ts` (`getSanitizedReadinessSummary`, `getAuthorizedOperationalStatus`) | Shares in-flight work, caches 2s outside test mode, invalidates immediately on backup marker stat change, and bypasses cache for authenticated S14 operator status (`security-audit-auth-availability.test.ts`, `t18` E2E) | Verified |
| 6 | `F-f064d6e706` | `src/modules/operations/import-http.ts`, import preview/commit/rollback routes | Streaming byte-limit enforcement without relying on `Content-Length`, malformed length rejection, strict media types (`security-audit-auth-availability.test.ts`) | Verified |
| 7 | `X-7d25813a33` | `src/lib/env.ts` (`isRestoreModeEnvActive`), `backup-gate.ts`, `document-service.ts` | Shared helper honors `LAWOFFICE_SHELL_RESTORE_MODE` (ignoring `__UNSET__`) across backup gate and document pinning (`security-audit-write-gates.test.ts`) | Verified |
| 8 | `F-411d668fa4` | `src/modules/documents/document-service.ts` (`cancelUploadAttempt`, `rejectOversizedUpload`) | Checks write gate before and inside transaction for both active and mid-tx gate activation without mutating DB or deleting quarantine (`security-audit-write-gates.test.ts`) | Verified |
| 9 | `X-89211c0746` | `src/modules/documents/document-service.ts` (`closeOpenAttempt`, `uploadAttemptBytes`) | Failure/attempt closure uses gated transactions and propagates `MaintenanceWriteBlockedError` while preserving old quarantine key (`security-audit-write-gates.test.ts`) | Verified |
| 10 | `X-9990ae878f` | `src/modules/operations/export-service.ts` (`runExportWorkerTick`) | Checks gate before artifact write and inside completion/failure transactions; enforces `status: 'RUNNING'` + `leaseUntil > now`; preserves artifact when gate activates post-write (`security-audit-write-gates.test.ts`) | Verified |
| 11 | `F-ca85da66ca` | `src/modules/operations/import-service.ts` (`commitImport`, `finalizePendingImportStagingDeletion`, `cleanupExpiredImportStaging`) | Failure handling, finalization, staging deletion, and stale `.part` temp sweep all respect active write gate (`security-audit-write-gates.test.ts`) | Verified |
| 12 | `X-7edf24db41` | `src/modules/operations/restore-control-service.ts`, `src/app/api/operations/restore-drills/route.ts` | Blocks restore-drill reporting during maintenance and returns HTTP `503 BACKUP_MAINTENANCE_ACTIVE` (`security-audit-write-gates.test.ts`, `t18` E2E) | Verified |
| 13 | `X-bbcdf3e6fd` | `src/modules/reminders/reminder-service.ts`, `reminder-errors.ts` | Guards `markReminderRead`, `retryFailedReminderJob`, and `updateReminderRule` before and inside transactions; maps `BACKUP_MAINTENANCE_ACTIVE` (`security-audit-write-gates.test.ts`) | Verified |
| 14 | `F-c93c50f324` | `src/modules/settings/reference-service.ts`, `reference-actions.ts` | Guards `updateOfficeSettings`, `createReferenceItem`, and `updateReferenceItem` before and inside transactions; maps `BACKUP_MAINTENANCE_ACTIVE` in actions (`security-audit-write-gates.test.ts`) | Verified |
| 15 | `F-9982fcf1c3` | `ops/scripts/key-escrow.mjs` (`encryptKeyEscrowBundle`, `decryptKeyEscrowBundle`) | Validates required string fields, salt (16B), IV (12B), authTag (16B, explicit `authTagLength`), and non-empty ciphertext; confirms round-trip escrow recovery (`security-audit-ops-scripts.test.ts`) | Verified |
| 16 | `F-974d52f3d4` | `ops/scripts/pdf-verify.mjs` (`parseIndirectObjects`, `extractPdfText`, `verifyPdfContent`) | Enforces 16 MiB single-stream and 64 MiB cumulative `FlateDecode` limits with `PDF_DECOMPRESSION_LIMIT_EXCEEDED` (`security-audit-ops-scripts.test.ts`) | Verified |
| 17 | `F-57aae64b76` | `ops/scripts/pdf-verify.mjs` (`extractTextFromContentStream`) | Advances past unmatched closing delimiters (`]`, `)`, `>`) without looping while preserving valid text extraction (`security-audit-ops-scripts.test.ts`) | Verified |
| 18 | `X-aa08abca34` | `ops/scripts/backup-lib.mjs`, `reconcile-backups.mjs`, `run-retention.mjs` | Redacts URL credentials, env assignments, and raw secret markers in thrown errors and CLI stderr (`security-audit-ops-scripts.test.ts`) | Verified |
| 19 | `F-00a972fc71` | `ops/scripts/backup-lib.mjs`, `run-backup.mjs` | Redacts `pg_dump`/`restic` failures, rethrown errors, and CLI stderr using synthetic markers (`security-audit-ops-scripts.test.ts`) | Verified |

## Local Verification Commands & Results

- `git diff --check`: exit `0`.
- `npm.cmd run lint`: exit `0` (`0` errors, `4` pre-existing unrelated warnings in untouched files).
- `npm.cmd run typecheck`: exit `0` (after typing `getBackupMarkerStatFingerprint` parameter as `string | null | undefined`).
- `node node_modules/vitest/vitest.mjs run tests/unit/matters-parties-fixes.test.ts tests/unit/scheduling-prod-fixes.test.ts --retry=0` (pre-fix): exit `1` (`4 failed | 11 passed` — reproduced all 4 expected `systemMaintenanceGate.findUnique` failures).
- `node node_modules/vitest/vitest.mjs run tests/unit/matters-parties-fixes.test.ts tests/unit/scheduling-prod-fixes.test.ts tests/unit/security-audit-write-gates.test.ts --retry=0` (post-fix): exit `0` (`23/23` passed).
- `node node_modules/vitest/vitest.mjs run tests/unit/security-audit-auth-availability.test.ts --retry=0` (after `ops-health.ts` refinement): exit `0` (`3/3` passed, including default 2s TTL expiry and marker-change cache invalidation).
- `npm.cmd run test` (initial full unfiltered run before `ops-health.ts` refinement): exit `1` (`48/49` files, `704/705` passed; sole failure `t19-backup-restore.test.ts` `R3-02` timed out at `12,296ms` vs default `10,000ms` timeout on Windows). Separate diagnostic run `node node_modules/vitest/vitest.mjs run tests/unit/t19-backup-restore.test.ts --testTimeout=60000 --retry=0` passed `25/25` (`R3-02` `9,054ms`). A later unfiltered re-run after Docker BuildKit pressure passed `45/49` files (`698/705`, `7` Windows host-contention 10s timeouts). Canonical Linux unit pass verified via GitHub Actions `Quality & Production Build`.
- `npm.cmd run build` (`NODE_ENV=production`, after `ops-health.ts` fix): exit `0` (`.next/BUILD_ID`, `.next/server/server-reference-manifest.json`, `.next/release-identity.json` present).
- `npm.cmd run test:integration -- --shard=1/2` (disposable `postgres:16.8-alpine`, 53 migrations): `24/25` files (`228/235` passed); all T19 cases passed with proof records below; `migration-upgrade.test.ts` hit 7 WSL2/Docker PG connection-timeout drops near end of the 63m run (standalone re-run: `33/40` before the same connection drop). Verified on native Linux in GitHub Actions.
- `npm.cmd run test:integration -- --shard=2/2` (fresh disposable `postgres:16.8-alpine`, 53 migrations): `24/25` files (`277/278` passed); sole failure `premerge-findings.test.ts` `P1-04` timed out at `60,031ms` under Windows Docker PG latency (standalone re-run: `15/17`). Verified on native Linux in GitHub Actions.
- Playwright E2E matrix (`t03`–`t18`, incl. `t15a`, `t15b`, `t15c`, fresh disposable `postgres:16.8-alpine`): **18/18 suites green** after fixing the two `t18` interactions above:
  - `t03` (28), `t04` (70), `t05` (16), `t06` (38), `t07` (17), `t08` (10), `t09` (74), `t10` (8), `t11` (6), `t12` (6), `t13` (11), `t14` (4), `t15a` (4), `t15b` (5), `t15c` (5), `t16` (3), `t17` (18), `t18` (11 on post-fix re-run, exit `0`).
- `npm.cmd run ops:verify:t18 -- --platform=linux/amd64`: exit `1` locally during BuildKit `RUN npm ci --ignore-scripts` (`rpc error: code = Unavailable desc = error reading from server: EOF` on Windows Docker Desktop). `linux/arm64` marked `NOT RUN` locally for the same BuildKit daemon EOF. Both platforms verified on native Linux GitHub Actions runners.
- Isolated planning validation (`scripts/Validate-AntigravityKit.ps1` on clean archived copy): `PASS` (`TaskCards=23, ProjectSkills=7, Issues=0`, `git diff --exit-code` exit `0`). `scripts/Validate-AgencyAgentRouting.ps1 -VerifyInstalled`: `NOT RUN` locally (requires `pwsh` 7; verified via GitHub Actions `validate-planning`).

### Local T19 Restore & Retention Proof Records (Extracted from Disposable Shard 1/2)
- `F05_OLDEST_SURVIVOR_PROOF`: `expectedOldestRetainedId === actualOldestSurvivingId === restoredSnapshotId === c09149c8b0696b1683eac0f74d1a50192e698c823cd39443a73b7a1f8f5ab563`, `oldestTimestamp: 2025-12-15T12:00:00Z`, `oldestBundleBackupId: bkp-20261225T175332Z-7fb734d7`, `survivingCount: 29`, `removedCount: 9`, `stage2Verified: true`.
- `R3_03_LEGACY_52_MIGRATION_PROOF`: `sourceCommit: c6a7495b24daa9fc3313b0e49abcfca275d15239`, `gitHistoryCrossChecked: true`, `snapshotId: 4b39e32acc37e5aa3bef94dc9ab5dfdcd6e8e6a0de69c4bb119604bb7bfeac4e`, `backupId: bkp-20261225T181008Z-a212974d`, `52 → 53`, `recoveryMode: ARCHIVAL_LEGACY_INSPECTION`, `legacyReleaseMetadataWaived: true`, `reconciledInheritedGate: true`, `ordinaryCertifyRefused: true`, `missingTimingTableRefused: true`, `postImportHookResidualVerified: true`.
- `R4_02_RETENTION_ISOLATION_PROOF`: `poisonedParentNeutralized: true`, `decoyBeforeCount: 18`, `decoyAfterCount: 18`, `decoyUntouched: true`, `dryRunFormsVerified: 5`, `beforeCount: 23`, `plannedRemoveCount: 4`, `actualRemovedCount: 4`, `afterCount: 19`, `checkReadDataOk: true`.
- `R4_03_PARTIAL_IMPORT_STATE_PROOF`: `atomicRollbackActualTables: 0`, `atomicRollbackReusable: true`, `nonAtomicPartialActualTables: 55`, `nonAtomicPartialReusable: false`, `dirtyDestinationRejected: true`, `freshDestinationSucceeded: true`, `unavailableInspectionState: UNKNOWN`, `credentialsRedacted: true`, `markerUnchanged: true`.
- `R7_01_NODE_DEFAULT_MODE_PROOF`: `revision: 2ff0cdff316e51b6b51739c2e5eaf0cb969c3089`, `casesVerified: 43`, `blockedCases: 39`, `blockedToolCalls: 0`, `interceptedPruneCount: 1`, `interceptedDryRunCount: 3`, `cleanHostIsolationVerified: true`, `secretHintFailClosedVerified: true`, `poisonedAmbientEnvNeutralized: true`.
- `R4_01_RESTORE_MODE_MATRIX_PROOF` (`configRowsVerified: 7`, `blockedMaintenanceChecksPassed: 69`, `blockedCanaryHitsObserved: 0`), `R5_01_NODE_MODE_PROOF` (`casesVerified: 17`), `R5_02_COMPOSE_MODE_PROOF` (`matrixCasesPerRole: 15`, `blockedRuns: 20`), `R6_01_COMPOSE_DEFAULTS_PROOF` (`casesVerified: 22`, `totalRoleExecutions: 104`, `blockedRuns: 71`).

## Manual Demo Scenario

1. Start an isolated disposable stack with synthetic credentials and an active `backup-write-gate` row.
2. Call `POST /api/auth/sign-in/email` with `Content-Type: text/plain` or a UTF-8 BOM JSON body → observe HTTP `400` with `Cache-Control: private, no-store`.
3. Call `POST /api/operations/restore-drills` while `backup-write-gate` is active → observe HTTP `503` with `code: BACKUP_MAINTENANCE_ACTIVE`.
4. Deactivate `backup-write-gate`, post a synthetic restore-drill report, update `backup-status.json` from missing to `SUCCESS`, and click Refresh on `/settings/operations` → observe immediate transition to `سليم`.

## Schema / Data Migrations

- **None.** Zero Prisma schema or migration edits.

## Security / Privacy Effects

- Tightens request media-type/JSON parsing, isolates unauthenticated sign-in lockout by `(userId, clientIp)`, prevents stale readiness reads on marker updates and S14 refresh, enforces backup write-gate checks across documents/exports/imports/reminders/settings/restore drills, validates key-escrow envelope lengths, bounds PDF decompression and closes unmatched-delimiter loops, and redacts credentials from backup/retention/reconciliation diagnostics.

## Rollback / Recovery Notes

- Pure application/script/test change with no database migrations. Reverting the PR commits cleanly restores `2ff0cdff316e51b6b51739c2e5eaf0cb969c3089` behavior without data loss.

## Known Limitations / `NOT RUN` Checks

- Live Cloudflare R2 offsite bucket, rotating disconnected USB drive, external deployed Cloudflare Worker watchdog alerts, and production-volume RPO/RTO remain `NOT RUN` (out of scope; synthetic disposable environment only).
- Local `ops:verify:t18` (`linux/amd64` and `linux/arm64`) and `scripts/Validate-AgencyAgentRouting.ps1 -VerifyInstalled` (`pwsh` 7) are verified on Ubuntu GitHub Actions runners.
- Local `migration-upgrade.test.ts` and `premerge-findings.test.ts` (`P1-04`/`P2-01`) experienced Windows/WSL2 Docker PostgreSQL latency timeouts; verified on native Linux GitHub Actions runners.
- No merge, approval, auto-merge, deployment, or T20 work performed.
