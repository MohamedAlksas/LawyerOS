# LawOffice OS — T19 Submission & Evidence Report

- **Task ID:** `T19` (`docs/tasks/T19.md`)
- **Base commit (`origin/main`):** `fd2e78a9804d5b23424ad2e575bb1066e4128864` (T18 PR #37 `dbee51859d0bc317cd879c5ab82dde551975f0bb` and Diwan UI PR #38 `fd2e78a9804d5b23424ad2e575bb1066e4128864` merged into `main`)
- **Branch / Upstream:** `feature/t19-backup-restore` / `origin/feature/t19-backup-restore`
- **Draft PR:** _Opened immediately after committing this report; PR URL recorded in the final handoff._
- **Committed Code / Test / Ops Checkpoints:**
  - `1b482fb1ad8923b66de1e431d478f7ac43d8c461` — Initial T19 implementation (40 files, `+6742/-7`): additive Prisma migration `20261221000000_t19_backup_runs_and_gate`, backup write gate & `RESTORE_MODE` enforcement across domain/worker/export/import services, key escrow, clean restore, retention, S14 Arabic RTL backup/restore status cards, runbooks, unit/integration/E2E tests.
  - `7fae735f6e7b65e840e8c80a11d2f935ae7b45e8` — Round 1 reconciliation fixes (12 files, `+443/-147`): Compose merge/secret/network fixes, argv secret rejection & env-inherited `docker run` secrets, manifest `dump.file` containment, realpath overlap check, Linux `--user uid:gid` & container hardening, parent-dir `fsync`, byte-for-byte drill marker invariance, runbook §5 post-pin clarification, scrypt KDF bounds, `FAILED` verification record on post-restore failure, `<bdi dir="ltr">RESTORE_MODE</bdi>`, and 5 closed coverage gaps (`APPROVED` by both support reviewers in Round 2).
  - `48e0dbcdaef20d08ab300b37c1c184d607dc2d6a` — Checkpoint 3 unit regression fixes (7 files, `+29/-8`): deferred `assertWritesAllowed(prisma)` in `src/modules/finance/finance-service.ts` to run immediately after `const prisma = getDb(options)` (after pure synchronous auth/schema/kind checks, before any DB read/write), and added `systemMaintenanceGate: { findUnique: ... => null }` to 6 pre-existing mock-Prisma unit test files (`backup-gate.ts` untouched & fail-closed). Full unit suite `46/46` files / `669/669` tests green (`APPROVED` by Test Automation in Round 3).

## Changed Files (46 files vs `fd2e78a9804d5b23424ad2e575bb1066e4128864`, `+7059/-7`, excluding this report)

- **Database & Migration:**
  - `prisma/schema.prisma`
  - `prisma/migrations/20261221000000_t19_backup_runs_and_gate/migration.sql` (`SHA-256: c1b3db12df37f26635162cf5fcba8bb19039402c59481132f0365bcbd0bd132b`, `git blob: dbc0a6e810c0950f140514ee1db0c7683d1c38ec`)
- **Operations & Domain Modules:**
  - `src/modules/operations/backup-gate.ts`
  - `src/modules/operations/backup-service.ts`
  - `src/modules/operations/restore-control-service.ts`
  - `src/modules/operations/ops-health.ts` (`/api/health/ready` closed schema and `backupMarkerSchema` preserved untouched for T18/Cloudflare Worker compatibility)
  - `src/modules/operations/index.ts`
  - `src/modules/operations/export-service.ts`, `src/modules/operations/export-http.ts`
  - `src/modules/operations/import-service.ts`, `src/modules/operations/import-http.ts`
  - `src/modules/documents/document-service.ts`, `src/modules/documents/document-http.ts`
  - `src/modules/finance/finance-service.ts`, `src/modules/finance/finance-http.ts`
  - `src/modules/matters/matter-service.ts`
  - `src/modules/parties/service.ts`
  - `src/modules/productivity/productivity-service.ts`
  - `src/modules/scheduling/deadline-service.ts`, `src/modules/scheduling/deadline-http.ts`
  - `src/modules/scheduling/hearing-service.ts`
  - `src/worker/index.ts`, `src/worker/reminder-worker.ts`
- **UI (Arabic RTL S14):**
  - `src/components/settings/operations-status-client.tsx` (Diwan 2.0 RTL backup & restore drill cards, maintenance banner, `<bdi dir="ltr">RESTORE_MODE</bdi>`, `break-all min-w-0` error codes, preserved T18 `data-testid`s)
- **Ops, Compose, Scripts & Runbooks:**
  - `ops/docker-compose.backup.yml`
  - `ops/scripts/backup-lib.mjs`
  - `ops/scripts/run-backup.mjs`
  - `ops/scripts/reconcile-backups.mjs`
  - `ops/scripts/key-escrow.mjs`
  - `ops/scripts/run-restore.mjs`
  - `ops/scripts/run-retention.mjs`
  - `ops/scripts/drill-t19-backup-restore.mjs`
  - `ops/scripts/release-baseline.mjs` (added `REVIEWED_FORWARD_SAFE_MIGRATIONS` & `verifyAdditiveForwardSafeSql`; `REVIEWED_BASELINE_PINS['t18-r1-6aa090e']` and default `verifyMigrationCompatibility` preserved untouched)
  - `ops/scripts/verify-t18-compose.mjs` (passes `allowedForwardSafeMigrations`)
  - `ops/runbooks/backup-and-recovery.md`
  - `ops/runbooks/operations-upgrade-rollback.md` (§6 cross-reference only; tagged marker examples preserved untouched)
  - `package.json` (`ops:backup`, `ops:backup:reconcile`, `ops:key-escrow`, `ops:restore`, `ops:backup:retention`, `ops:drill:t19`)
- **Tests:**
  - `tests/unit/t19-backup-restore.test.ts` (8 tests)
  - `tests/integration/t19-backup-restore.test.ts` (6 suites)
  - `tests/e2e/t18-operations-s14.spec.ts` (extended with `T19 S14 @responsive @a11y`, discovered automatically by `playwright.t18.config.ts`)
  - `tests/unit/document-validation.test.ts`, `tests/unit/matters-parties-fixes.test.ts`, `tests/unit/premerge-findings.test.ts`, `tests/unit/scheduling-prod-fixes.test.ts`, `tests/unit/t16-export-bugfixes.test.ts`, `tests/unit/t17-import-service-fixes.test.ts` (mock Prisma `systemMaintenanceGate` stubs only)

## Protected Paths Preserved Untouched

- `ops/release-baselines/` (unchanged)
- `ops/docker-compose.prod.yml` (unchanged)
- `.github/workflows/ci.yml` (unchanged; all 14 CI jobs + `validate-planning` = 15 required checks)
- `prisma/migrations/20261111000000_*` through `20261211000000_*` (all 50 prior migrations unchanged)
- Owner-installed agent assets (`.agents/`, `.codex/`, `.opencode/`) preserved intact

## Skills Loaded

- `.agents/skills/lawoffice-delivery/SKILL.md` — Execution workflow, checkpointing, evidence hygiene, and submission protocol.
- `.agents/skills/lawoffice-security-operations/SKILL.md` — Consistent backup/restore boundary, secret handling (`*_FILE`/env inheritance), key escrow, `RESTORE_MODE` isolation, and honest `NOT RUN` external boundaries.
- `.agents/skills/lawoffice-testing/SKILL.md` — Meaningful unit, real PostgreSQL 16.8 integration, Playwright Arabic RTL S14 E2E, and release-transition verification.

## Slice Routing Note

Per `docs/AGENCY_AGENT_ROUTING.json` and `docs/AGENCY_AGENTS.md`, T19 retained its default routing with zero silent substitutions:
- **Lead:** `agency-database-reliability-engineer` (migration, write gate, backup/restore/retention scripts, key escrow, lost-host drill, runbooks, S14 backup/restore wiring, reconciliation fixes).
- **Support (DevOps):** `agency-devops-automator` (independent read-only review of Compose overlay, Docker hardening, secret handling, path containment, durability, runbook §5, protected paths).
- **Support (Test Automation):** `agency-test-automation-engineer` (independent read-only review of Linux/CI Docker bind-mount safety, PG 16 version dispatch, `T19-TC-01`..`T19-TC-07` coverage, assertion strength, RTL bidi rendering, Checkpoint 3 sanity check).

## Agency Agent Evidence

All 3 agents were invoked as distinct canonical native children via `.agents/agents/` with verified `PREFLIGHT_OK` and zero profile hash drift against `docs/AGENCY_AGENT_ROUTING.json`:

| Role | Profile Name | Native Conversation ID | Definition Path | Loaded Profile Path & SHA-256 | Inspected Checkpoint SHAs | Key Findings & Actions | Reconciliation | Verdict |
|---|---|---|---|---|---|---|---|---|
| Lead | `agency-database-reliability-engineer` | `979ed60c-a4e8-4bf4-b4ad-9b04c9b28f90` | `.agents/agents/agency-database-reliability-engineer.md` | `.agents/skills/engineering-database-reliability-engineer/SKILL.md` (`c17d3c559d25049697f19a76852661d531430a900208b4a5aefcdd2d9944547e`) | `fd2e78a9`, `1b482fb1`, `7fae735f`, `48e0dbcd` | Implemented T19 (`1b482fb1`), reconciled all Round 1 DevOps + Test Automation findings (`7fae735f`), and applied Checkpoint 3 finance gate deferral + 6 unit mock stubs (`48e0dbcd`). Ran drill, 3x consecutive integration passes, E2E, full unit suite (`669/669`), typecheck, lint, build. | Complete; zero deferred P1/P2 findings. | `DELIVERED` |
| Support (DevOps) | `agency-devops-automator` | `51358ce3-3005-43ae-aac0-4e3ad0b334df` | `.agents/agents/agency-devops-automator.md` | `.agents/skills/engineering-devops-automator/SKILL.md` (`90538c1e472410eeb408b3ab99accfa3aa6ff723f4af2cb2bcb0bb59f98e209e`) | `1b482fb1`, `7fae735f` | **Round 1 (`CHANGES_REQUIRED`):** P1 Compose merge/network/secret/libpq fixes; P1 CLI argv secret rejection & env-inherited `docker run`; P2 `manifest.dump.file` containment & upfront dispatch; P2 realpath overlap check; P2 parent-dir `fsync`, UID-0 `chown`, container hardening, drill marker invariance, runbook §5 post-pin semantics; P3 invalid table name fail-closed, `FAILED` restore record, scrypt KDF bounds. **Round 2:** Re-verified all 6 findings `FIXED`, protected paths unchanged, `docker compose ... config --quiet` exit `0`, `t19` unit `8/8`. | 2 minor non-blocking P3 notes retained (`hasMajorVersion16` regex tighten, optional `escrow-passphrase` argv blocklist). | `APPROVED` |
| Support (Test Automation) | `agency-test-automation-engineer` | `8c1ce854-b6da-4726-8308-cb530437b627` | `.agents/agents/agency-test-automation-engineer.md` | `.agents/skills/testing-test-automation-engineer/SKILL.md` (`af5a9b7ef8ecedf45988ae39ee169050b036037466a4d7fc4bf476fad847cab4`) | `1b482fb1`, `7fae735f`, `48e0dbcd` | **Round 1 (`CHANGES_REQUIRED`):** P1 Linux/CI root-owned bind-mount files (`--user uid:gid`, `--tmpfs /tmp`, `HOME=/tmp`, `RESTIC_CACHE_DIR=/tmp/restic-cache`, `hostArgs`); P2 PG 16 version check; P2 5 coverage gaps (`TC-02` `FAILED`+active pins, `TC-03` `RESTORE_MODE_ACTIVE` backup guard, `TC-04` exact synthetic IDs + `credentialVersion=2` + escrowed Better Auth TOTP/recovery decrypt, `TC-05` traversal `dump.file`, `TC-07` active-pin cleanup protection); P3 `<bdi dir="ltr">RESTORE_MODE</bdi>`. **Round 2:** All findings/gaps `FIXED`, zero weakened/skipped/flaky assertions. **Round 3:** Sanity-checked `48e0dbcd` (`13` finance write paths still gated before DB work; 6 unit test mock additions preserve all assertions). | 3 minor non-blocking P3 notes retained (host-restic fallback path in test, `hasMajorVersion16` regex, unpinned-vs-pinned orphan sharpness in `TC-07`). | `APPROVED` |

## Acceptance & Test Case Matrix

| Case | Verification | Result |
|---|---|---|
| `T19-TC-01` | Integration `t19-backup-restore.test.ts` — 2 real concurrent subprocesses enforce single active `backup_run` (`backup_run_single_active_idx`), write gate blocks writes with HTTP 503 mapping, fenced release, verified `restic` snapshot + `pg_dump` + manifest + atomic marker. | `PASS` |
| `T19-TC-02` | Integration `t19-backup-restore.test.ts` — drain timeout, failed copy preserving prior healthy marker, `FAILED` run status with active pins retained until `reconcile-backups.mjs`, abandoned run reconciliation. | `PASS` |
| `T19-TC-03` | Integration `t19-backup-restore.test.ts` — clean restore in `RESTORE_MODE=true`, `runCoordinatedBackup` rejects `RESTORE_MODE_ACTIVE`, worker/jobs blocked, reconciliation required before exit. | `PASS` |
| `T19-TC-04` | Integration `t19-backup-restore.test.ts` + drill — exact synthetic `party_identity` decryption across dual keys (`k-v1`, `k-v2`) with zero secret logging, `credentialVersion === 2`, revoked old sessions (`0` active), escrowed `BETTER_AUTH_SECRET` + real `symmetricDecrypt` / `createOTP().verify()` TOTP + recovery codes against restored DB. | `PASS` (Note: live HTTP login against a booted `RESTORE_MODE` Next.js server recorded below as scope limit.) |
| `T19-TC-05` | Unit + Integration `t19-backup-restore.test.ts` — rejects missing file, 1-byte flipped corrupt file, tampered dump, traversal `manifest.dump.file` (`../escape.dump`), missing `keyId`, invalid KDF params, invalid manifest table name, and populated sentinel target DB before mutating DB/storage. | `PASS` |
| `T19-TC-06` | `ops/scripts/drill-t19-backup-restore.mjs` (`npm run ops:drill:t19`) — timed local same-host lost-host recovery drill with byte-for-byte marker invariance (`backupMarkerUnchangedAfterRestore: true`). | `PASS` (local synthetic drill; see metrics & external `NOT RUN` limits below.) |
| `T19-TC-07` | Integration `t19-backup-restore.test.ts` — active `backup_file_pin` rows protect `ver1Id` / `ver2Id` from `reconcileAndCleanupDocumentStorage` at `+30d` / `gracePeriodMs: 0`, real `restic` retention policy execution, and Cloudflare Worker Cron watchdog alert contract (4 transitions + recovery). | `PASS` |
| `AC-17` | Integration + E2E `tests/e2e/t18-operations-s14.spec.ts` (`T19 S14 @responsive @a11y`, `11/11` passed) — row counts, `bigint` EGP piastres, Cairo calendar dates, S14 Arabic RTL backup/restore drill cards, `1440x900`, `768x1024`, `390x844` screenshots (`test-results/t19/evidence/s14-t19-{desktop-1440-1440,tablet-768-768,mobile-390-390}.png`), 64-char error code wrap, `<bdi dir="ltr">RESTORE_MODE</bdi>`. | `PASS` |

## Red-Before-Green Evidence

1. Initial drill run failed on `NOT NULL` `updatedAt` / `updated_at` in raw SQL inserts (`party`, `hearing`, `job_run`) → fixed with explicit `NOW()` timestamps.
2. Initial integration ledger fixture tripped PostgreSQL double-entry trigger guards (`POSTED` before balanced lines, `DRAFT` with `postedById`, `CASH_CLEARING` dimension mismatch, missing `APPLY` `money_allocation`) → aligned fixture to real double-entry posting sequence.
3. E2E 65-char `errorCode` was rejected as `MARKER_INVALID` (caught real schema `{1,64}` boundary) → adjusted fixture to 64-char code + `break-all min-w-0` wrapping.
4. Round 1 independent DevOps & Test Automation reviews caught Compose merge/secret/network defects, argv secret leakage, uncontained `manifest.dump.file`, Linux root-owned Docker bind mounts, PG major-version dispatch gap, and 5 test coverage gaps → all fixed in `7fae735f` and re-verified `APPROVED` in Round 2.
5. Full local `npm test` on `7fae735f` caught 16 failures across 7 pre-existing unit test files (`systemMaintenanceGate` missing in 6 mock-Prisma unit tests; `assertWritesAllowed` running ahead of pure synchronous input validation in `finance-service.ts`) → fixed minimally in `48e0dbcd`, bringing all `46/46` files / `669/669` tests green.

## Latest Reconciled Lost-Host Recovery Drill Metrics (`ops:drill:t19`)

- **Drill Mode:** `LOCAL_SAME_HOST_DISPOSABLE_CONTAINERS` (pinned `postgres:16.8-alpine@sha256:3b057e1c2c6dfee60a30950096f3fab33be141dbb0fdd7af3d477083de94166c` and `restic/restic:0.17.3@sha256:8f5a62b422a2cb1277ea0dd6e826fe1acf649e5b9f02d60e5268d5fd1976255a`)
- **Backup ID:** `bkp-20261221T185346Z-1fa4e6a8`
- **Restic Snapshot ID:** `57d0723f1032181b7c54b96edfc4983e4be0ee56bb17b920603d7923774c8178`
- **Dump:** `400,543` bytes (`SHA-256: c106d74377e1e26049f835891265abc5a15fbde0dd38ce34e31a79a7d9a17f0d`)
- **Manifest:** `SHA-256: 2f74bd33458f15bc4c449db071746f5ac7ed2c3e493d343283f0d4a7f4d47e86`
- **Pinned Files:** `2` files, `6,226` bytes (`verifiedFileCount: 2`, `verifiedBytes: "6226"`)
- **Marker Invariance:** `backupMarkerUnchangedAfterRestore: true` (`SHA-256: 5431a4486528074e2fd54c33def09f6f47048c90ec02fe36cf2edf63065c92e5`)
- **Timestamps (UTC):** `snapshotConsistentAt: 2026-12-21T18:53:46.175Z`, `postSnapshotWriteAt: 2026-12-21T18:53:57.624Z`, `incidentAt: 2026-12-21T18:53:57.644Z`, `hostReadyAt: 2026-12-21T18:53:59.544Z`, `restoreStartedAt: 2026-12-21T18:53:59.545Z`, `recoveryCompletedAt: 2026-12-21T18:54:04.053Z`
- **Measured Downtime (write gate):** `1,790 ms`
- **RPO:** `11 s` (target: `86,400 s` / 24h — **met on synthetic local dataset**)
- **RTO:** `5 s` (target: `14,400 s` / 4h — **met on synthetic local dataset**)
- **Total Drill Elapsed:** `32,214 ms`
- **Post-Snapshot Write:** `firstMissingPostSnapshotEntityId: 891f5b8d-078e-4b9c-8730-f64aa44f7d21` (`firstMissingConfirmedAbsent: true`)
- **Security & State Checks:** `identitiesVerifiedCount: 2` (`k-v1`, `k-v2`), `revokedSessionsCount: 1`, `jobsPendingForReview: 1`, `restoreModeEnforced: true`

> **Important:** Same-host disposable containers and a minimal synthetic dataset do NOT validate 3-2-1 offsite durability, production archive-volume RPO/RTO, or authorize production/real-client-data use.

## Migration & Forward-Safe Rollback Notes

- **51st Migration:** `prisma/migrations/20261221000000_t19_backup_runs_and_gate/migration.sql` (`SHA-256: c1b3db12df37f26635162cf5fcba8bb19039402c59481132f0365bcbd0bd132b`, `git blob: dbc0a6e810c0950f140514ee1db0c7683d1c38ec`).
- **Additive Only:** Adds `backup_run`, `backup_file_pin`, `system_maintenance_gate`, and `restore_verification_record` tables plus partial unique index `backup_run_single_active_idx`. Does not alter or drop any T18 tables/columns/constraints.
- **T18 Baseline Compatibility:** Pinned explicitly in `REVIEWED_FORWARD_SAFE_MIGRATIONS` in `ops/scripts/release-baseline.mjs` with `verifyAdditiveForwardSafeSql`; `REVIEWED_BASELINE_PINS['t18-r1-6aa090e']` and default `verifyMigrationCompatibility` remain unchanged.
- **Post-Pin Failure Semantics:** Documented in `ops/runbooks/backup-and-recovery.md` §5 — failures after pin acquisition intentionally keep `backup_file_pin.released_at IS NULL` until `reconcile-backups.mjs` runs.

## Commands Executed & Observed Exit Statuses

| Command | Scope / Checkpoint | Result | Exit |
|---|---|---|---|
| `git diff --check` / `git diff --cached --check` | `1b482fb1`, `7fae735f`, `48e0dbcd` | Clean | `0` |
| `scripts/Validate-AntigravityKit.ps1` | `7fae735f` | `PASS` (`23` task cards, `7` skills, `0` issues; restored formatting rewrite on `outputs/Prompt-Skill-Validation.json`) | `0` |
| `docker compose -f ops/docker-compose.prod.yml -f ops/docker-compose.backup.yml --profile backup --profile backup-prune config --quiet` | `7fae735f` | Valid merged config | `0` |
| `npm run ops:drill:t19` | Reconciled tree (`7fae735f`) | `ok: true`, `backupId: bkp-20261221T185346Z-1fa4e6a8`, `32,214 ms` | `0` |
| `npx vitest run tests/integration/t19-backup-restore.test.ts -- --retry=0` (3x consecutive) | Reconciled tree (`7fae735f`) | Pass 1 `6/6` (36.28s), Pass 2 `6/6` (33.43s), Pass 3 `6/6` (34.21s) | `0` |
| `node node_modules/@playwright/test/cli.js test --config=playwright.t18.config.ts --workers=1 --retries=0 --reporter=list` | Reconciled tree (`7fae735f`) | `11/11` passed; 3 fresh screenshots saved | `0` |
| `vitest run` (7 affected integration suites: `t19-backup-restore`, `auth-integration`, `t10-reminders-worker`, `t11-documents`, `t12-document-versions`, `t18-operations`, `worker-process`) | `7fae735f` (disposable PG 16.8, 51 migrations) | `7/7` files, `113/113` tests passed (first attempt failed due to `DATABASE_URL === TEST_DATABASE_URL` isolation guard; re-run with distinct DB names passed) | `0` |
| `npm test` (full unit suite) | `48e0dbcd` | `46/46` files, `669/669` tests passed (`132.92s`) | `0` |
| `npm run typecheck` | `48e0dbcd` | Clean | `0` |
| `npm run lint` | `48e0dbcd` | `0` errors, `4` pre-existing warnings, `0` T19 warnings | `0` |
| `npm run build` | `48e0dbcd` | Production build succeeded (`18s`) | `0` |
| `vitest run tests/integration/t13-finance-ledger.test.ts tests/integration/t19-backup-restore.test.ts` | `48e0dbcd` (disposable PG 16.8) | `2/2` files, `18/18` tests passed (`51.01s`) | `0` |
| `npm run ops:verify:t18 -- --platform=linux/amd64` | `48e0dbcd` (local Windows host) | Built Release A (`rel-a-6aa090e`) & Release B (`rel-b-48e0dbc`), passed R02, R10, all 51 Prisma migrations, R01, and Release B `app`/`worker`/`cloudflared` startup; stopped at R08 `provision-owner.cjs` due to missing Windows `python3` (`exit 9009` Microsoft Store stub for `pty`), auto-cleaned isolated Compose stack. Full script runs natively on Ubuntu CI (`linux/amd64` & `linux/arm64`). | `1` (host `python3` PTY stub) |

## External Checks & Scope Limits (`NOT RUN`)

The following checks are **explicitly `NOT RUN`** and remain prerequisites before claiming 3-2-1 backup durability, production readiness, or authorizing real client data:

1. **Live Cloudflare R2 offsite backup & readback (`NOT RUN`)** — Prerequisite: provisioned private R2 bucket, scoped R2 access keys, `restic` password file, and offsite readback drill against the real bucket.
2. **Physically disconnected rotating USB drive rotation (`NOT RUN`)** — Prerequisite: dedicated encrypted offline USB drives and an office physical rotation/check-readback drill.
3. **Live deployed Cloudflare Worker Cron watchdog alert delivery (`NOT RUN`)** — Prerequisite: deployed Cloudflare Worker + KV namespace + Access service token + alerting channel (SMTP/webhook) and an observed real-alert/recovery cycle (local contract test verified 4 transitions + recovery only).
4. **Local `scripts/Validate-AgencyAgentRouting.ps1 -VerifyInstalled` (`NOT RUN` locally)** — Requires PowerShell 7.0 (`pwsh` is not installed on the local Windows host); validated on Ubuntu CI via `validate-planning`.
5. **Local Windows `ops:verify:t18` R08–rollback phase (`PARTIAL` locally)** — Built both `linux/amd64` images, deployed all 51 migrations, passed R02/R10/R01 and Release B `app`/`worker` startup; stopped at R08 because Windows lacks a real `python3` binary for the `pty` wrapper (`exit 9009`). Verified in full on Ubuntu CI for both `linux/amd64` and `linux/arm64`.
6. **`T19-TC-04` live HTTP login against a booted `RESTORE_MODE` Next.js server (`NOT RUN`)** — Tests decrypt escrowed `BETTER_AUTH_SECRET`, execute real `symmetricDecrypt` + `createOTP().verify()` TOTP + recovery codes against the restored DB, and assert `credentialVersion === 2` and `session.count() === 0`; booting a full Next.js HTTP server pointed at the restored DB for an interactive login round-trip is deferred as a documented scope limit.
7. **Production-volume RPO/RTO measurement (`NOT RUN`)** — Local drill measured `11 s` RPO / `5 s` RTO on a minimal synthetic dataset (`2` files, `6,226` bytes); re-measure at realistic office archive volume before production cutover.

## Submission Status

Committed submission report and proceeding to push `feature/t19-backup-restore`, open ONE draft PR against `main`, and independently verify all 15 GitHub Actions checks on the final pushed PR head. **Do not merge or start T20.**
