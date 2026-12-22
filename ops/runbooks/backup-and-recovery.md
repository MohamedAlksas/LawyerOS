# LawOffice OS — Backup, Key Escrow, and Recovery Runbook (T19)

Status: Operational runbook implementing the ADR 0006 coordinated backup and clean-destination recovery procedure. Scope intentionally excludes HA, replication, failover topology, and WAL/PITR archiving.

## 1. 3-2-1 Cross-Provider Backup Architecture (ADR 0006)

Three copies across independent providers/media:
1. **Primary live copy:** OCI Always Free `VM.Standard.A1.Flex` Block Volume (PostgreSQL + private immutable document storage).
2. **Offsite encrypted daily copy:** Client-side encrypted `restic` repository targeting **Cloudflare R2** (S3-compatible, independent provider from Oracle, **$0 egress** allowing `restic check --read-data` and full restore drills without egress fees).
3. **Disconnected encrypted weekly copy:** Two rotating USB drives stored offline/off-site, swapped weekly so a single compromised cloud account cannot destroy every copy.

**Explicit exclusion:** A second directory on the production disk, a dump without referenced immutable files, or **OCI Object Storage alone** (same Oracle tenancy/account) is **NOT** a compliant offsite backup.

## 2. Retention Policy, Backup-Set Identity & R2 10 GB Free-Tier Planning

Initial retention schedule (configurable in `ops/scripts/run-retention.mjs`):
- **14 daily** snapshots
- **8 weekly** snapshots
- **12 monthly** snapshots

### Stable Backup-Set Identity (F05)
Every backup snapshot is tagged with an explicit, stable host and backup-set identity so retention/pruning can **never** delete unrelated or legacy snapshots sharing a repository:
- `BACKUP_OFFICE_ID` (default `lawoffice-default`)
- `BACKUP_ENV` (default `prod`)
- `BACKUP_SET_NAME` (default `primary`)
- `BACKUP_SET_ID` (default `${BACKUP_OFFICE_ID}:${BACKUP_ENV}:${BACKUP_SET_NAME}`, e.g. `lawoffice-default:prod:primary`)
- `BACKUP_HOST_ID` (default `${officeId}-${environment}` when `officeId` already starts with `lawoffice-`, else `lawoffice-${officeId}-${environment}`; default `lawoffice-default-prod` — never double-prefixed `lawoffice-lawoffice-default-prod`)

`run-backup.mjs` passes `--host <hostId>` and `--tag backup-set:<backupSetId>` on both native and Docker `restic` invocations and records `backupSetId` and `backupHostId` in `manifest.json`.
`ops/docker-compose.backup.yml` resolves `BACKUP_SET_ID` and `BACKUP_HOST_ID` using the exact same defaults, precedence, whitespace trimming, conflict rejection, and regex validation inside `restic-prune`.
All five services (`app`, `worker`, `pg-tools`, `restic-backup`, and `restic-prune`) enforce a single shared `RESTORE_MODE` contract via `ops/docker/restore-mode-guard.sh` (mirrored in `ops/scripts/backup-lib.mjs` for Node CLIs):
- **Three independently validated inputs:**
  1. The read-only mounted mode file (`LAWOFFICE_RESTORE_MODE_FILE=/run/lawoffice/restore-mode.env`, sourced from `${LAWOFFICE_RESTORE_MODE_HOST_FILE:-${LAWOFFICE_ENV_FILE:-/etc/lawoffice/prod.env}}` — operators may point `LAWOFFICE_RESTORE_MODE_HOST_FILE` at a dedicated, secret-free mode-only file so maintenance containers never mount unrelated application settings or secrets; do not place secrets in it).
  2. The host shell value forwarded as `LAWOFFICE_SHELL_RESTORE_MODE=${RESTORE_MODE-__UNSET__}` (the exact sentinel `__UNSET__` is reserved strictly for this forwarding mechanism).
  3. Direct container/process `RESTORE_MODE` (including `-e RESTORE_MODE=...` overrides on maintenance containers; literal `RESTORE_MODE=__UNSET__` is rejected as `INVALID_RESTORE_MODE`).
- **Supported file syntax:** Both `=` and `:` separators (with optional `export ` prefix and optional spaces/tabs around the separator, e.g., `RESTORE_MODE=true`, `RESTORE_MODE: true`, `export RESTORE_MODE = "true"`). A single leading UTF-8 BOM on line 1 is stripped and CRLF endings are normalized. Distinct variable names such as `RESTORE_MODE_EXTRA=1` are ignored. Any other malformed `RESTORE_MODE` declaration (such as bare `RESTORE_MODE`, `export RESTORE_MODE`, `RESTORE_MODE true`, or `RESTORE_MODE;true`) fails closed with `INVALID_RESTORE_MODE`. Multiple `RESTORE_MODE` declarations across `=` and `:` (including mixed duplicates such as `RESTORE_MODE=false` with `RESTORE_MODE: true`) fail closed with `CONTRADICTORY_RESTORE_MODE`.
- **Strict boolean vocabulary (case-insensitive, trimmed):** `true`, `1`, `yes` → `true`; `false`, `0`, `no`, `off` → `false`. Explicit empty values, typos, inline comments (e.g., `RESTORE_MODE=true # comment`), multiline/CR values (including embedded/bare CR), unclosed/mismatched/trailing quotes, literal `__UNSET__` in file or direct `RESTORE_MODE`, or unreadable/symlink/directory files fail closed before reading secrets or invoking `pg_dump` / `restic` / app startup. Direct `validateEnv()` calls outside `ops/docker/entrypoint.sh` continue to accept only `"true"`, `"false"`, `"1"`, or `"0"`; Compose/`entrypoint.sh`/CLI scripts normalize `"yes"`/`"no"`/`"off"` to canonical `"true"`/`"false"` before `node` executes.
- **Pairwise conflict rejection & defaults:** Every supplied input (primary file, secondary env file, forwarded shell, direct `RESTORE_MODE`) is validated before selecting the effective mode. Any disagreement between any pair (including direct `-e RESTORE_MODE=false` against file `RESTORE_MODE=true`, direct `-e RESTORE_MODE=true` against file `RESTORE_MODE=false`, or forwarded shell vs direct `RESTORE_MODE`) exits non-zero with `RESTORE_MODE_CONFLICT`. Maintenance containers also mount `LAWOFFICE_RESTORE_MODE_SECONDARY_FILE=/run/lawoffice/env-restore-mode.env` from `${LAWOFFICE_ENV_FILE:-${LAWOFFICE_RESTORE_MODE_HOST_FILE:-/etc/lawoffice/prod.env}}` so that setting both `LAWOFFICE_RESTORE_MODE_HOST_FILE` and `LAWOFFICE_ENV_FILE` to distinct files fails closed with `RESTORE_MODE_CONFLICT` across all five services and Node CLIs (when only `LAWOFFICE_RESTORE_MODE_HOST_FILE` is set, only that narrow mode-only file is mounted). When using a dedicated `LAWOFFICE_RESTORE_MODE_HOST_FILE` with `app`/`worker`, keep `RESTORE_MODE` absent from `LAWOFFICE_ENV_FILE` or keep both values identical. If only one valid source sets `RESTORE_MODE`, that value governs; if none sets it, `RESTORE_MODE` defaults to `false`.
- **Guard file integrity:** `Dockerfile` ships `ops/docker/restore-mode-guard.sh` alongside `entrypoint.sh` (mode `0755`, LF line endings enforced via `.gitattributes`) in both `runtime` and `migrator` stages; maintenance containers mount it read-only at `/run/lawoffice/restore-mode-guard.sh` and fail closed with `UNREADABLE_RESTORE_MODE_GUARD` if missing, unreadable, or a symlink.
- **Host file readability:** On Linux hosts, ensure the mode file mounted read-only at `/run/lawoffice/restore-mode.env` is a regular non-symlink file readable by the container user (for `app` and `worker`, UID `10001`).
- **Recreating running services:** Changing `RESTORE_MODE` in `LAWOFFICE_RESTORE_MODE_HOST_FILE`, `LAWOFFICE_ENV_FILE`, or the shell requires recreating already-running `app` and `worker` containers so the preflight runs cleanly:
  ```bash
  docker compose -f ops/docker-compose.prod.yml up -d --no-build --force-recreate app worker
  ```
- **Maintenance dry-run safety:** `restic-prune` forwards `RETENTION_DRY_RUN=${RETENTION_DRY_RUN-__UNSET__}` (genuinely unset defaults to `--prune`; explicit `true`/`1`/`yes` selects `--dry-run`; explicit `false`/`0`/`no`/`off` selects `--prune`; explicit empty string or unrecognized values exit non-zero with `INVALID_RETENTION_DRY_RUN`).

`run-retention.mjs` enforces `resolveEffectiveRestoreMode()` **first** (so `RESTORE_MODE=true` always blocks retention with `RESTORE_MODE_ACTIVE`, even when `--dry-run` is requested), then parses CLI flags strictly via `parseRetentionCliArgs()` before reading credentials or invoking `restic`:
- **Dry-run syntax:** bare `--dry-run`, `--dry-run=true`, `--dry-run true`, `--dry-run=1`, `--dry-run=yes`, or `false`/`0`/`no`/`off` forms (trimmed, case-insensitive). Any typo, empty value (`--dry-run=` or `--dry-run ""`), duplicate flag, unknown/misleading option (`--dryrun`, `--dry_run`, `-dry-run`, `--no-dry-run`, `--prune`, `--live`), positional argument, or secret CLI flag fails closed before touching storage.
- **Env precedence (`RETENTION_DRY_RUN`):** when both CLI `--dry-run` and `RETENTION_DRY_RUN` are set and disagree, the CLI fails closed with `CONFLICTING_RETENTION_DRY_RUN`. When only one is set, that boolean governs; when neither is set, `dryRun` defaults to `false` (scheduled live retention). Explicit empty/malformed `RETENTION_DRY_RUN` fails with `INVALID_RETENTION_DRY_RUN`.
- **Safe dry-run examples:**
  ```bash
  node ops/scripts/run-retention.mjs --dry-run --restic-repo "$RESTIC_REPOSITORY"
  RETENTION_DRY_RUN=true node ops/scripts/run-retention.mjs --restic-repo "$RESTIC_REPOSITORY"
  ```
`run-retention.mjs` scopes `restic forget` with `--host <hostId> --tag backup-set:<backupSetId> --group-by host`, and **never** removes:
- **Unclassified legacy snapshots** (snapshots without any `backup-set:*` tag) — reported in `unclassifiedSnapshotIds` for conservative manual operator review before any deletion decision.
- **Unrelated backup-set snapshots** (snapshots with a different `backup-set:*` tag or host) — reported in `unrelatedSnapshotIds`.
- **Legacy host-mismatch snapshots** (snapshots carrying the matching `backup-set:<backupSetId>` tag but a different host, specifically including legacy double-prefix `lawoffice-lawoffice-default-prod`) — strictly kept inside `unrelatedSnapshotIds` and additionally surfaced in `legacyHostMismatchSnapshotIds` for manual operator review (never automatically pruned).

Restic deduplicates immutable document versions across snapshots. Because Cloudflare R2 includes a **10 GB Standard free tier** (~`$0.015/GB-month` above 10 GB, `$0` egress):
- Monitor repository size via `run-retention.mjs` output (`r2StorageProjection`).
- Review archive growth quarterly against actual scanned PDF sizes (illustrative baseline: ~20,000 pages × 0.5 MB ≈ 10 GB before versions/overhead).
- Do not silently drop historical snapshots or encryption keys needed by retained backups.
- Live Cloudflare R2 offsite bucket checks, rotating disconnected USB media, and external Cloudflare Worker Cron watchdog alerts remain explicit operator-owned external checks until provisioned (never conflate same-host disposable drills with live 3-2-1 resilience).

## 3. Separate Token Scoping (Write vs. Prune)

Where supported by Cloudflare R2 / S3 policies:
- **Daily backup writer token (`R2_WRITE_*`):** Scoped strictly to append/read objects in the backup bucket (no bucket deletion or lifecycle modification).
- **Retention/prune token (`R2_PRUNE_*`):** Stored separately from the routine daily runner and used only during scheduled `run-retention.mjs` runs (`--profile backup-prune`).
- **Never** commit tokens, `RESTIC_PASSWORD`, or database passwords to Git, Compose defaults, or CLI argv (always pass via environment variables or secret files).

## 4. Separate Encrypted Key Escrow & Owner-Only Recovery

Decryption keys are **never** stored inside PostgreSQL, `manifest.json`, the `restic` backup repository, or Git.
The escrow bundle (`ops/scripts/key-escrow.mjs`, `AES-256-GCM` + `scrypt`) stores:
- Current and **all historical** `PARTY_IDENTITY_*` 32-byte keys (`keyId -> key`) required by retained backups
- `BETTER_AUTH_SECRET` (and `PARTY_IDEMPOTENCY_SECRET` if configured separately)
- `restic` repository URL/password & R2 recovery metadata
- Plain-language emergency instructions

**Key rotation rule:** Never delete an old `keyId` from the escrow bundle while any retained snapshot references it.
**Owner-only recovery:** Keep the encrypted escrow file and its passphrase in **two separate locations** (e.g., owner password manager + sealed physical copy in office safe) so the office owner can recover even if the technical maintainer is unavailable.

## 5. Coordinated Backup Flow (`ops/scripts/run-backup.mjs`)

1. Acquire single-active `backup_run` record (enforced by PostgreSQL partial unique index `backup_run_single_active_idx`).
2. Acquire exclusive `system_maintenance_gate` row (`id = 'backup-write-gate'`) with TTL (default 10 min). Mutating app APIs return HTTP `503` / `BACKUP_MAINTENANCE_ACTIVE`.
3. Drain in-flight write transactions (`pg_stat_activity`), `VALIDATING` uploads, and `RUNNING` leased jobs within `drainTimeoutMs` (default 30s). On timeout, release own gate and record `FAILED` — never leave a permanent write freeze.
4. Execute `pg_dump -Fc` and build deterministic `manifest.json` covering every `READY` or current `document_version`, table counts, schema migrations, distinct `party_identity.keyId` values, and mandatory verified build release identity (`appReleaseVersion`, `gitRevision`, `nextBuildId`, and `buildArtifactSha256` from `.next/release-identity.json`, generated at build time by `ops/scripts/write-build-release-identity.mjs` — never placeholder values such as `dev`, `unknown`, or `null`).
5. Under a single transaction with bounded `SET LOCAL lock_timeout` and strict lock order (`pg_advisory_xact_lock` → `system_maintenance_gate FOR UPDATE` → `backup_file_pin` → `backup_run`), verify the live unexpired gate using `clock_timestamp()`, acquire all `backup_file_pin` rows, transition `backup_run` → `PINNED`, and conditionally release `system_maintenance_gate` (fenced by `backup_id` + `owner_token`) **before** reopening writes. Heartbeat renewal is drained before `BEGIN` and is never revived on pin-transaction failure.
6. Record `measured_downtime_ms` from the `clock_timestamp()` gate open timestamp through the post-commit wall-clock close timestamp (`max(postCommitAt, releaseClosedAt)`).
7. Stage verified manifest files (excluding `quarantine/`, `tmp/`, and unreferenced files), run `restic backup`, verify via `restic check --read-data` + clean readback SHA-256 of dump, manifest, and every file.
8. Only after full verification: mark `backup_run` `SUCCEEDED`, release `backup_file_pin` rows, and atomically publish `backup-status.json` (`schemaVersion: 1`, `<= 16 KiB`).

On **any** failure: `lastHealthyBackupAt` is **never** refreshed; `lastAttemptStatus: "FAILED"` is published with a closed `errorCode`; the run's own write gate is released immediately. If the failure occurs **after** `backup_file_pin` acquisition (for example, during staging copy, `restic backup`, or readback verification), the run intentionally leaves `backup_file_pin.released_at IS NULL` so referenced immutable files stay protected from cleanup until `reconcile-backups.mjs` confirms safe cleanup and releases orphaned pins.

## 6. Verification & Drill Cadence

- **Daily:** Automated coordinated backup + `backup-status.json` update + Cloudflare Worker Cron watchdog monitoring `/api/health/ready` via Access Service Token (alerts if backup age `> 24h`, attempt failed, worker stale, or disk `>= 75%` / `>= 85%`).
- **Weekly:** `restic check`, USB offline copy rotation, review S14 operational status.
- **Periodic:** `restic check --read-data` (full repository integrity read at `$0` R2 egress).
- **Monthly & pre-launch:** Timed clean-destination lost-host restore drill (`npm run ops:drill:t19`) measuring RPO gap vs `<= 24h` target and RTO duration vs `<= 4h` target. (These are targets, not guarantees.)

## 7. Interrupted-Run Reconciliation & Safe Retry

If a backup crashes mid-run leaving an active row, expired gate, or orphaned pins:
1. Run `npm run ops:backup:reconcile` (with `DATABASE_URL` or `DATABASE_URL_FILE` set in env — never pass database URLs or passwords on CLI argv).
   - Reconciliation is **liveness-aware (F07):** it filters stale candidates by `updated_at` (kept fresh by the backup heartbeat) and checks a non-blocking PostgreSQL transaction advisory lock matching the backup's session advisory lock (`BACKUP_RUN_LOCK_NS`, `hashtext(backup_id)`). Live slow backups are reported in `skippedLiveBackupIds` and are **never** stripped of their gate or pins.
2. Confirm `system_maintenance_gate.active = false` and orphaned pins released.
3. Inspect the redacted `error_code` on `backup_run` and S14 status.
4. Retry cleanly with `npm run ops:backup`. Never manually edit `backup-status.json` to fake `SUCCESS`.

## 8. Clean Recovery in `RESTORE_MODE` (`ops/scripts/run-restore.mjs`)

Restore verification is strictly split into **two stages (F06)** so script-only restoration can never claim `VERIFIED`:

### Stage 1 — Data, Files, Key Recovery & Atomic Snapshot Reconciliation (`STARTED`)
1. Provision a **clean, empty** host/database and **empty** private storage root (never overwrite an active DB). Record `hostReadyAt` when the clean replacement host/database becomes ready.
2. Set `RESTORE_MODE=true` (or `RESTORE_MODE: true`) in `LAWOFFICE_RESTORE_MODE_HOST_FILE` / `LAWOFFICE_ENV_FILE` (and leave shell `RESTORE_MODE` and direct `-e RESTORE_MODE` overrides unset or matching `true` so no `RESTORE_MODE_CONFLICT` is raised), then recreate already-running `app` and `worker` containers (`docker compose -f ops/docker-compose.prod.yml up -d --no-build --force-recreate app worker`). `RESTORE_MODE=true` blocks outbound dispatch, jobs, cleanup, backup scheduling, and retention pruning across all five services and CLIs.
3. Verify escrow bundle independently (`npm run ops:key-escrow -- verify --bundle <path>`).
4. Run `npm run ops:restore` with `RESTORE_DATABASE_URL` / `RESTORE_DATABASE_URL_FILE`, `RESTIC_PASSWORD` / `RESTIC_PASSWORD_FILE`, and `KEY_ESCROW_PASSPHRASE` / `KEY_ESCROW_PASSPHRASE_FILE` set via environment or secret files, plus non-secret flags `--target-storage-root`, `--restic-repo`, `--snapshot-id`, `--escrow-bundle`, `--incident-at`, and `--host-ready-at`.
   - Fails closed before modifying destination if manifest, bundle root entries, dump checksum, any file byte length/SHA-256, extra unlisted file, or any required `keyId` is missing/corrupt.
   - Restores dump + immutable files, verifies migration count/latest migration, every table count, bidirectional DB↔manifest↔disk reconciliation, and actual `AES-256-GCM` decryption of **every** `party_identity` row across all key IDs.
   - **F02 inherited snapshot reconciliation:** Atomically reconciles only the snapshot's own inherited `SNAPSHOTTING` `backup_run` (matching `manifest.backupId`, fenced with a fresh token) and its matching maintenance write gate; fails closed (`AMBIGUOUS_INHERITED_BACKUP_OWNERSHIP`) on any mismatch or extra active run.
   - Revokes all pre-restore sessions (`session` + `verification` deleted, `user.credentialVersion` incremented).
   - Writes `restore_verification_record` with `status = 'STARTED'` and records Stage 1 timing (`stage1CompletedAt`, `scriptDurationMs`, `scriptDurationSeconds`) plus manifest release identity in `restore_drill_stage_timing` (and `scriptDurationSeconds` in `restore_drill_evidence`) — kept strictly **separate** from `totalRecoveryElapsedMs` and `rtoDurationSeconds` (measured from `hostReadyAt`, **F04**). Never mutates `backup-status.json`.
   - **Legacy archival 52-migration recovery (`ARCHIVAL_LEGACY_INSPECTION`):** Snapshots written before mandatory release metadata (`appReleaseVersion: null` and `gitRevision: null`) fail closed by default. To restore such a historical snapshot for archival inspection, pass `--allow-legacy-missing-release-metadata` strictly (accepted forms: bare flag, `=true`/`true`/`=1`/`=yes`, or `=false`/`false`/`=0`/`=no`/`=off`; typos, empty values, duplicates, unknown flags, positional args, and secret CLI flags fail closed before touching DB/storage).
     - `run-restore.mjs` enforces `resolveEffectiveRestoreMode()` before touching the destination (rejecting conflicts, malformed/multiline values, or unreadable/symlink/dir env files).
     - For a recognized pre-timing-table 52-migration dump (ending at `20261221010000_t19_restore_drill_evidence`, with `restore_verification_record` and `restore_drill_evidence` present and no unfinished/failed Prisma migrations), **all original validations** (migration history match, required table counts, bidirectional DB↔manifest↔disk reconciliation, `AES-256-GCM` decryption of every `party_identity`, inherited F02 snapshot reconciliation, job/reminder inventory, and session revocation) execute against the **untouched 52-migration database first**.
     - Only after those validations succeed does `run-restore.mjs` verify that the repository's sole pending 53rd migration is `20261222000000_t19_restore_stage_metrics` (matching the pinned SHA-256 in `REVIEWED_FORWARD_SAFE_MIGRATIONS` and `verifyAdditiveForwardSafeSql`), then run a bounded destination-only `prisma migrate deploy` targeting only `RESTORE_DATABASE_URL` (with an allowlisted child environment — never touching source DB or ambient `DATABASE_URL`) and re-verify 53 completed migrations, 0 unfinished migrations, and the existence of `restore_drill_stage_timing`.
     - Original vs destination schema provenance are reported separately in `runCleanRestore` output (`recoveryMode`, `originalSchemaMigrationCount` / `originalLatestMigrationName` vs `destinationSchemaMigrationCount` / `destinationLatestMigrationName`, `destinationSchemaUpgraded`, `destinationAppliedMigrations`), while PostgreSQL persists `manifest_* = NULL` and `legacy_release_metadata_waived = true` (no 54th migration added). Ordinary Stage 2 certification refuses waived snapshots (`LEGACY_RELEASE_METADATA_CANNOT_CERTIFY_MATCH`) unless `allowLegacyReleaseCertification: true` is explicitly passed. Modern snapshots missing `restore_drill_stage_timing` fail closed (`RESTORE_SCHEMA_TABLE_MISSING`) and are never silently migrated.
   - **Atomic import & residual state on failure (R4-03):** Both native and Docker `pg_restore` paths run atomically with `--no-owner --no-privileges --exit-on-error --single-transaction -Fc`. On any failure, `run-restore.mjs` removes only files and directories created by this invocation (never deleting pre-existing sibling/source files or automatically dropping/truncating any database), verifies the ready storage directory state (`storageState`: `CLEAN` | `CLEANED_UP` | `RESIDUAL_OR_UNKNOWN`), and — whenever `pg_restore` was attempted — runs an independent catalog inspection (`inspectDestinationDbState`) on a fresh connection with bounded connection/statement timeouts (`10s`), checking PostgreSQL system catalogs (`pg_class`, `pg_type`, `pg_proc`, `pg_namespace`, and `to_regclass('public.restore_verification_record')`) without querying application tables or inferring cleanliness from the exit code, `--single-transaction`, or a missing evidence row.
     - The CLI emits a backwards-compatible redacted `RESTORE_RESIDUAL_STATE` JSON payload on stderr (and attaches it to the thrown error) containing: `failurePhase` (`PRE_IMPORT` | `IMPORT_FAILED` | `POST_IMPORT`), `atomicImportRequested`, `atomicRollbackVerified`, `dbState` (`CLEAN` | `POPULATED` | `UNKNOWN`), `dbPopulated` (`false` | `true` | `null`), `dbStateUncertain`, `dbInspectionStatus` (`NOT_NEEDED` | `VERIFIED_CLEAN` | `VERIFIED_POPULATED` | `UNAVAILABLE`), `observedPublicTableCount`, `observedResidualObjectDelta`, `storageState`, `filesCleanedUp`, `destinationReusableAsEmpty`, and `recoveryAction`.
     - **Operator reuse rule:** `destinationReusableAsEmpty` is `true` **only** when `failurePhase === 'PRE_IMPORT'` (import never started) or when independent inspection confirms atomic rollback (`atomicRollbackVerified: true`, `dbInspectionStatus: 'VERIFIED_CLEAN'`, `0` public tables, `0` residual object delta) and storage is `CLEAN` or `CLEANED_UP`. Whenever `dbState` is `POPULATED` or `UNKNOWN`, or `storageState` is `RESIDUAL_OR_UNKNOWN`, **provision a fresh empty database and empty private storage root before retrying** — never reuse a populated or uncertain destination and never rely on automatic drop/truncate.
     - A `FAILED` row is written to `restore_verification_record` **only** when `dbState === 'POPULATED'` and the table exists (never recording `STARTED`/`VERIFIED` on failure). `postgres://user:pass@` and `postgresql://user:pass@` credentials are redacted from thrown error messages, stack traces, and CLI stderr.

### Stage 2 — Observed Application Verification & Certification (`VERIFIED`)
5. Start the matching application release in `RESTORE_MODE=true`. Verify:
   - Pre-backup session cookie is rejected (`401`).
   - Fresh Owner password + TOTP login succeeds (`200`) and observes `restoreMode: true`.
   - `/api/operations/status` returns build-verified `releaseIdentity` (`buildVerified: true`) matching the manifest's `appReleaseVersion`, `gitRevision`, `nextBuildId`, and `buildArtifactSha256` from the running build's `.next/release-identity.json` (never injected via ambient environment variables).
   - Separate single-use recovery-code login succeeds and reuse is rejected (`400`/`401`).
   - Restored current **genuine multi-page PDF** + historical version download with matching SHA-256.
   - `/api/finance/statement` matches exact `bigint` piastre totals (fees, expenses, and separate advance).
   - `/api/agenda` preserves Cairo date-only hearing dates.
   - Worker/cleanup ticks (`reminder`, `export`, `upload`, `import`, `document`), backups, and retention are all blocked under `RESTORE_MODE=true`.
6. Call `certifyRestoredEnvironment` with the observed verification proof (including `releaseIdentityVerified`) and measured `incidentAt`, `hostReadyAt`, `restoreStartedAt`, and `recoveryCompletedAt` timestamps. Only then does the record transition from `STARTED` → `VERIFIED` with exact `rpoGapSeconds`, `rtoDurationSeconds` (from `hostReadyAt`), preserved Stage 1 `scriptDurationMs` / `scriptDurationSeconds` (`null` ms for legacy records lacking `restore_drill_stage_timing`), and separate `totalRecoveryElapsedMs`.
7. Review queued/overdue jobs via `listRestoreReviewQueue` and explicitly reconcile with `reconcileRestoredJobs` (cancelling stale overdue reminders/exports with audit trail — **never** auto-replaying old notifications).
8. Lift `RESTORE_MODE` only after owner sign-off and run a fresh coordinated backup.

### Opt-In Redacted Drill Reporting to S14 (F08)
By default, `npm run ops:drill:t19` stays fully isolated with no outbound HTTP calls. To report a completed (or failed) redacted drill summary to an authorized S14 endpoint (`POST /api/operations/restore-drills`), pass the token **strictly via env or file** (never CLI argv):
```bash
# Linux / POSIX (ensure file mode 0600, >= 32-char random token)
OPS_DRILL_REPORT_TOKEN_FILE=/etc/lawoffice/secrets/drill_report_token \
  npm run ops:drill:t19 -- --report-url https://<private-host>
```
```powershell
# PowerShell
$env:OPS_DRILL_REPORT_TOKEN_FILE = 'C:\path\to\drill_report_token.txt'
npm run ops:drill:t19 -- --report-url http://127.0.0.1:<port>
```
- **Hardened sender contract:** `--report-url` must use `https://` for all non-loopback hosts (`http://` allowed only for `127.0.0.1`, `localhost`, `::1`, `[::1]`) with no credentials, query string, or fragment. The sender uses a single timeout covering headers and bounded streaming body read (`<= 16 KiB`), sets `redirect: 'manual'` (rejecting any `3xx`), requires `application/json`, and strictly validates `201` (`ok: true, idempotentReplay: false`) or `200` (`ok: true, idempotentReplay: true`) acknowledgements including exact `drillId`, `status`, boolean `displacedLatest`, and canonical UTC `eventTimestamp`.
- **Integrity vs. delivery separation:** Failed drills (before Stage 2 verification) also report `status: "FAILED"` with a redacted `errorCode`. When Stage 2 already certified `VERIFIED` and only report delivery fails, the drill keeps `drillIntegrityOk: true` (never sending a contradictory `FAILED` report), records `reportDelivery.ok: false`, and exits non-zero.

## 9. Rollback & Alert Ownership

- **Image rollback != data rollback:** Reverting an application container image does not revert schema migrations or data. Only forward-safe additive migrations may run without a pre-migration backup; otherwise restore the pre-migration backup into a clean destination.
- **Alert ownership:** Cloudflare Worker Cron alerts route to the technical maintainer first (sanitized status & IDs only — never client names or case numbers), with S14 visibly surfacing degraded/critical backup or drill state to the office owner.

---

## One-Page Owner Manual Walkthrough (Quick Reference)

1. **Check status (S14):** Open Settings → Operational Status. Confirm **آخر نسخة احتياطية موثقة** is green (`<= 24h`) and **آخر تجربة استعادة موثقة** shows `VERIFIED` with measured RPO/RTO.
2. **If backup shows red/overdue:** Do not ignore. Contact technical maintainer. If maintainer is unavailable, locate the sealed **Escrow Passphrase** and encrypted **Key Escrow Bundle** (stored separately from server).
3. **Run local verification drill (synthetic/disposable):**
   ```bash
   npm run ops:drill:t19
   ```
   Confirm `ok: true`, `rpoTargetMet: true`, `rtoTargetMet: true`, `identitiesVerifiedCount >= 2`, `oldSessionsRevoked: true`.
4. **Recover after server loss:** Boot clean host → set `RESTORE_MODE=true` → decrypt escrow bundle → run `npm run ops:restore` → sign in with fresh password + TOTP/recovery code → verify hearing dates, balances, and PDFs → reconcile overdue jobs → disable `RESTORE_MODE` → run fresh `npm run ops:backup`.
5. **Weekly offline safety:** Connect the rotating USB drive, sync the encrypted `restic` repository, disconnect, and swap drives off-site.
