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
All five services (`app`, `worker`, `pg-tools`, `restic-backup`, and `restic-prune`) enforce a single shared `RESTORE_MODE` contract via `ops/docker/restore-mode-guard.sh`, mirrored in `ops/scripts/backup-lib.mjs` for Node CLIs:
- **Reconciled inputs (no short-circuiting):**
  - **POSIX shell / Compose containers (4 inputs):**
    1. Primary read-only mounted mode file (`LAWOFFICE_RESTORE_MODE_FILE=/run/lawoffice/restore-mode.env`).
    2. Secondary read-only mounted runtime env file (`LAWOFFICE_RESTORE_MODE_SECONDARY_FILE=/run/lawoffice/env-restore-mode.env`), preserving the raw pre-Compose declarations (including duplicates and values masked by direct overrides). An explicitly empty `LAWOFFICE_RESTORE_MODE_SECONDARY_FILE=""` fails closed with `UNREADABLE_RESTORE_MODE_FILE`.
    3. Forwarded host shell value (`LAWOFFICE_SHELL_RESTORE_MODE=${RESTORE_MODE-__UNSET__}`; the exact sentinel `__UNSET__` is reserved strictly for this forwarding mechanism).
    4. Direct container/process `RESTORE_MODE` (including `-e RESTORE_MODE=...` overrides; literal `RESTORE_MODE=__UNSET__` is rejected as `INVALID_RESTORE_MODE`).
  - **Node CLIs (`resolveEffectiveRestoreMode()` in `ops/scripts/backup-lib.mjs`, 7 inputs + Linux default production runtime file):**
    - Explicit `envFilePath` argument (when provided), `LAWOFFICE_RESTORE_MODE_FILE`, `LAWOFFICE_RESTORE_MODE_SECONDARY_FILE`, `LAWOFFICE_RESTORE_MODE_HOST_FILE`, `LAWOFFICE_ENV_FILE`, `LAWOFFICE_SHELL_RESTORE_MODE`, and direct `RESTORE_MODE`.
    - **Default Linux production runtime file (`R7-01`):** When `LAWOFFICE_ENV_FILE` is **omitted** (`undefined`) on non-Windows hosts (`platform !== 'win32'`), `resolveEffectiveRestoreMode()` automatically inspects `/etc/lawoffice` via `fs.lstatSync`:
      - If `/etc/lawoffice` exists as a regular non-symlink directory, `/etc/lawoffice/prod.env` is added as a mandatory source and validated/reconciled alongside every other supplied input (no wrapper, no `NODE_ENV` assumption, and no dependence on the working directory). Missing `prod.env`, symlink/dangling link, directory, or unreadable file (`chmod 0000` / `EACCES`) fails closed with `UNREADABLE_RESTORE_MODE_FILE`.
      - If `/etc/lawoffice` is a symlink or non-directory, or if `lstatSync` fails with any non-`ENOENT` error (e.g., `EACCES`/`EPERM`), it fails closed with `UNREADABLE_RESTORE_MODE_FILE` (never converting access errors to absence).
      - If `/etc/lawoffice` is absent (`ENOENT`), any supplied secret/config hint pointing under `/etc/lawoffice` (`LAWOFFICE_SECRETS_DIR`, `DATABASE_URL_FILE`, `RESTORE_DATABASE_URL_FILE`, `SOURCE_DATABASE_URL_FILE`, `RESTIC_PASSWORD_FILE`, `RESTIC_PRUNE_PASSWORD_FILE`, or `KEY_ESCROW_PASSPHRASE_FILE`) fails closed with `UNREADABLE_RESTORE_MODE_FILE`. Otherwise (clean Linux host/CI container without `/etc/lawoffice`, or Windows development), no implicit default file is required.
      - **Distinction note:** A clean non-production host with no `/etc/lawoffice` directory and no `/etc/lawoffice/*` path hints cannot be distinguished from a host where the entire `/etc/lawoffice` directory was deleted without leaving any `/etc/lawoffice/*` env reference. Production cron/systemd jobs should keep `/etc/lawoffice/secrets/*` (or set `LAWOFFICE_ENV_FILE=/etc/lawoffice/prod.env` explicitly) so accidental deletion of `/etc/lawoffice` fails closed.
    - **Source-selection comparison (Node vs. Merged Compose vs. Standalone Compose):**

| `LAWOFFICE_ENV_FILE` | Direct Node CLIs (`run-backup`, `run-retention`, `run-restore`) | Merged Compose (`prod.yml` + `backup.yml`) | Standalone Compose (`backup.yml` + `backup.standalone.yml`) |
|---|---|---|---|
| Omitted (`undefined`) | Reads `/etc/lawoffice/prod.env` when `/etc/lawoffice` exists (Linux); fails closed if `/etc/lawoffice` exists without `prod.env` or if a secret path hints `/etc/lawoffice/*` | Resolves `/etc/lawoffice/prod.env` via `:-` on all 5 services (`app`, `worker`, `pg-tools`, `restic-backup`, `restic-prune`) | Ignores `prod.env`; requires `LAWOFFICE_RESTORE_MODE_HOST_FILE` (`:?`) at both `:ro` targets |
| Explicitly empty (`""`) | Fails closed with `UNREADABLE_RESTORE_MODE_FILE` (never treated as inactive or silently skipped) | Resolves `/etc/lawoffice/prod.env` via `:-` on all 5 services | Ignores `LAWOFFICE_ENV_FILE`; requires `LAWOFFICE_RESTORE_MODE_HOST_FILE` (`:?`) |
| Explicit valid path | Replaces `/etc/lawoffice/prod.env` with that file; all other supplied inputs remain independently validated and reconciled | Replaces `/etc/lawoffice/prod.env` with that file on all 5 services | Not mounted by standalone overlay; `LAWOFFICE_RESTORE_MODE_HOST_FILE` governs both targets |
| Explicit invalid/missing/symlink/dir | Fails closed with `UNREADABLE_RESTORE_MODE_FILE` | Fails closed on Compose/guard validation | Not mounted by standalone overlay |

    - Every supplied file path is validated independently (empty/whitespace-only paths, missing files, symlinks, directories, and unreadable files fail closed with `UNREADABLE_RESTORE_MODE_FILE`). Symlink rejection runs **before** physical-file deduplication (`dev:ino` via `lstatSync(..., { bigint: true })`, with lowercased `realpathSync` fallback on Windows when `ino === 0n`), so symlink aliases to the same file are rejected while hard links or repeated paths to the same regular file are parsed once without hiding intra-file duplicates.
    - `run-backup.mjs`, `run-retention.mjs`, and `run-restore.mjs` invoke `resolveEffectiveRestoreMode()` **before** parsing CLI flags, reading credentials, opening database connections, or calling `pg_dump` / `pg_restore` / `restic`.
    - **Production host manual & scheduled examples (no wrapper or path pre-export required):**
      ```bash
      # Default production host (automatically reads /etc/lawoffice/prod.env when /etc/lawoffice exists)
      npm run ops:backup
      npm run ops:backup:retention
      node ops/scripts/run-retention.mjs --dry-run
      npm run ops:restore -- --target-storage-root /var/lib/lawoffice-restore --restic-repo "$RESTIC_REPOSITORY" --snapshot-id "$SNAPSHOT_ID" --escrow-bundle /path/to/escrow.enc.json

      # Custom runtime env file (replaces /etc/lawoffice/prod.env for this invocation only)
      LAWOFFICE_ENV_FILE=/opt/lawoffice-staging/staging.env node ops/scripts/run-retention.mjs --dry-run
      ```
- **Per-service mounts & actual file exposure:**

| Service | `LAWOFFICE_RESTORE_MODE_FILE` (`:ro` host source → target) | `LAWOFFICE_RESTORE_MODE_SECONDARY_FILE` (`:ro` host source → target) | Compose `env_file:` | Container user |
|---|---|---|---|---|
| `app` | `${LAWOFFICE_RESTORE_MODE_HOST_FILE:-${LAWOFFICE_ENV_FILE:-/etc/lawoffice/prod.env}}` → `/run/lawoffice/restore-mode.env` | `${LAWOFFICE_ENV_FILE:-/etc/lawoffice/prod.env}` → `/run/lawoffice/env-restore-mode.env` | `${LAWOFFICE_ENV_FILE:-/etc/lawoffice/prod.env}` | UID `10001` |
| `worker` | `${LAWOFFICE_RESTORE_MODE_HOST_FILE:-${LAWOFFICE_ENV_FILE:-/etc/lawoffice/prod.env}}` → `/run/lawoffice/restore-mode.env` | `${LAWOFFICE_ENV_FILE:-/etc/lawoffice/prod.env}` → `/run/lawoffice/env-restore-mode.env` | `${LAWOFFICE_ENV_FILE:-/etc/lawoffice/prod.env}` | UID `10001` |
| `pg-tools` | `${LAWOFFICE_RESTORE_MODE_HOST_FILE:-${LAWOFFICE_ENV_FILE:-/etc/lawoffice/prod.env}}` → `/run/lawoffice/restore-mode.env` | `${LAWOFFICE_ENV_FILE:-/etc/lawoffice/prod.env}` → `/run/lawoffice/env-restore-mode.env` | None | Image default (`root`) |
| `restic-backup` | `${LAWOFFICE_RESTORE_MODE_HOST_FILE:-${LAWOFFICE_ENV_FILE:-/etc/lawoffice/prod.env}}` → `/run/lawoffice/restore-mode.env` | `${LAWOFFICE_ENV_FILE:-/etc/lawoffice/prod.env}` → `/run/lawoffice/env-restore-mode.env` | None | Image default (`root`) |
| `restic-prune` | `${LAWOFFICE_RESTORE_MODE_HOST_FILE:-${LAWOFFICE_ENV_FILE:-/etc/lawoffice/prod.env}}` → `/run/lawoffice/restore-mode.env` | `${LAWOFFICE_ENV_FILE:-/etc/lawoffice/prod.env}` → `/run/lawoffice/env-restore-mode.env` | None | Image default (`root`) |

  - **Important exposure, default-path & standalone clarification:** In the merged stack (`ops/docker-compose.prod.yml` + `ops/docker-compose.backup.yml`), **all five services** resolve both mount sources identically. Because Compose uses `:-` parameter expansion, leaving `LAWOFFICE_ENV_FILE` **unset or explicitly empty (`""`)** resolves the secondary mount (and `app`/`worker` `env_file:`) to `/etc/lawoffice/prod.env` on every service — safe for both interactive and scheduled/cron invocations even when `LAWOFFICE_ENV_FILE` is not exported. Setting `LAWOFFICE_RESTORE_MODE_HOST_FILE` alone does **not** prevent access to the runtime env file on any merged service (`app`/`worker` load it via both `env_file:` and `:ro` secondary mount; maintenance services mount it `:ro` at `/run/lawoffice/env-restore-mode.env` without injecting `env_file:` variables). Keep both `LAWOFFICE_RESTORE_MODE_HOST_FILE` and `LAWOFFICE_ENV_FILE` (including `/etc/lawoffice/prod.env`) **secret-free** (pass credentials via Docker secrets or `*_FILE` paths).
  - **Host interpolation vs. container `env_file:`:** Variables inside `${...}` (such as `LAWOFFICE_RUNTIME_IMAGE`, `LAWOFFICE_MIGRATOR_IMAGE`, `LAWOFFICE_ENV_FILE`, `LAWOFFICE_RESTORE_MODE_HOST_FILE`, `LAWOFFICE_SECRETS_DIR`, and shell `RESTORE_MODE`) are evaluated on the **host** before Compose starts containers; `/etc/lawoffice/prod.env` is only loaded into `app`/`worker`/`migrate` as container `env_file:` and mounted read-only for raw guard validation.
  - **Explicit standalone maintenance (dedicated mode file only, no `prod.yml` or `/etc/lawoffice/prod.env`):** To run maintenance containers without the production stack or runtime env file, explicitly layer `ops/docker-compose.backup.standalone.yml` (never merge it with `ops/docker-compose.prod.yml`). `LAWOFFICE_RESTORE_MODE_HOST_FILE` is **required** (`:?` fails closed when unset or empty) and is bound `:ro` to both `/run/lawoffice/restore-mode.env` and `/run/lawoffice/env-restore-mode.env`:
    ```bash
    LAWOFFICE_RESTORE_MODE_HOST_FILE=/etc/lawoffice/restore-mode.env \
      docker compose -f ops/docker-compose.backup.yml -f ops/docker-compose.backup.standalone.yml \
      --profile backup run --rm restic-backup snapshots
    ```
- **Supported file syntax:** Both `=` and `:` separators (with optional `export ` prefix and optional spaces/tabs around the separator, e.g., `RESTORE_MODE=true`, `RESTORE_MODE: true`, `export RESTORE_MODE = "true"`). A single leading UTF-8 BOM on line 1 is stripped and CRLF endings are normalized. Distinct variable names such as `RESTORE_MODE_EXTRA=1` are ignored. Any other malformed `RESTORE_MODE` declaration (such as bare `RESTORE_MODE`, `export RESTORE_MODE`, `RESTORE_MODE true`, or `RESTORE_MODE;true`) fails closed with `INVALID_RESTORE_MODE`. Multiple `RESTORE_MODE` declarations within any single distinct file across `=` and `:` (including same-value duplicates such as `RESTORE_MODE=true` + `RESTORE_MODE=true`, or mixed duplicates such as `RESTORE_MODE=false` + `RESTORE_MODE: true`) fail closed with `CONTRADICTORY_RESTORE_MODE`.
- **Strict boolean vocabulary (case-insensitive, trimmed):** `true`, `1`, `yes` → `true`; `false`, `0`, `no`, `off` → `false`. Explicit empty values, typos, inline comments (e.g., `RESTORE_MODE=true # comment`), multiline/CR values (including embedded/bare CR), unclosed/mismatched/trailing quotes, literal `__UNSET__` in file or direct `RESTORE_MODE`, or unreadable/symlink/directory files fail closed before reading secrets or invoking `pg_dump` / `restic` / app startup. Direct `validateEnv()` calls outside `ops/docker/entrypoint.sh` continue to accept only `"true"`, `"false"`, `"1"`, or `"0"`; Compose/`entrypoint.sh`/CLI scripts normalize `"yes"`/`"no"`/`"off"` to canonical `"true"`/`"false"` before `node` executes.
- **Validation order, pairwise conflict rejection & defaults:** Every supplied input (all files, forwarded shell, and direct `RESTORE_MODE`) is parsed and validated **before** any conflict check runs. Any disagreement between any pair (primary vs secondary file, 3+ distinct files in Node, file vs forwarded shell, file vs direct `-e RESTORE_MODE=...`, or forwarded shell vs direct `RESTORE_MODE`) exits non-zero with `RESTORE_MODE_CONFLICT` before child process `exec` or any tool call. A file containing no `RESTORE_MODE` declaration (e.g., comments only) never overrides or masks a declaration in another file. When all valid present sources agree, that value governs; if none sets `RESTORE_MODE`, it defaults to `false`.
- **Guard file integrity:** `Dockerfile` ships `ops/docker/restore-mode-guard.sh` alongside `entrypoint.sh` (mode `0755`, LF line endings enforced via `.gitattributes`) in both `runtime` and `migrator` stages; maintenance containers mount it read-only at `/run/lawoffice/restore-mode-guard.sh` and fail closed with `UNREADABLE_RESTORE_MODE_GUARD` if missing, unreadable, or a symlink.
- **Host file readability:** On Linux hosts, ensure `/etc/lawoffice` is mode `0755` (`chown root:root /etc/lawoffice`) and **both** mounted mode/env files (`/run/lawoffice/restore-mode.env` and `/run/lawoffice/env-restore-mode.env`, defaulting to `/etc/lawoffice/prod.env` mode `0644`) are secret-free regular non-symlink files readable by the container user (for `app` and `worker`, UID `10001`) and by the user running scheduled Node CLI commands.
- **Recreating running services:** Changing `RESTORE_MODE` in `LAWOFFICE_RESTORE_MODE_HOST_FILE`, `LAWOFFICE_ENV_FILE`, or the shell requires recreating already-running `app` and `worker` containers so the preflight runs cleanly:
  ```bash
  docker compose -f ops/docker-compose.prod.yml up -d --no-build --force-recreate app worker
  ```
- **Safe diagnostics:** Guard failures print only redacted reason codes (`RESTORE_MODE_CONFLICT`, `CONTRADICTORY_RESTORE_MODE`, `INVALID_RESTORE_MODE`, `UNREADABLE_RESTORE_MODE_FILE`, `UNREADABLE_RESTORE_MODE_GUARD`, `RESTORE_MODE_ACTIVE`, `RESTORE_MODE_REQUIRED`) — never file contents, secret values, or raw URLs with credentials.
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
2. Set `RESTORE_MODE=true` (or `RESTORE_MODE: true`) in `LAWOFFICE_RESTORE_MODE_HOST_FILE` / `LAWOFFICE_ENV_FILE` (default `/etc/lawoffice/prod.env` when `LAWOFFICE_ENV_FILE` is omitted on Linux hosts with `/etc/lawoffice` or unset/empty in Compose; ensure no conflicting or duplicate `RESTORE_MODE` lines remain in either file — all five merged services mount both files read-only and direct Node CLIs read `/etc/lawoffice/prod.env` automatically with no wrapper — and leave shell `RESTORE_MODE` and direct `-e RESTORE_MODE` overrides unset or matching `true` so no `RESTORE_MODE_CONFLICT` or `CONTRADICTORY_RESTORE_MODE` is raised), then recreate already-running `app` and `worker` containers (`docker compose -f ops/docker-compose.prod.yml up -d --no-build --force-recreate app worker`). `RESTORE_MODE=true` blocks outbound dispatch, jobs, cleanup, backup scheduling, and retention pruning (including `--dry-run`) across all five merged services, explicit standalone maintenance (`ops/docker-compose.backup.yml` + `ops/docker-compose.backup.standalone.yml`), and direct Node CLIs even when `LAWOFFICE_ENV_FILE` is omitted. Note that explicitly setting `LAWOFFICE_ENV_FILE=""` fails closed with `UNREADABLE_RESTORE_MODE_FILE` in direct Node CLIs.
3. Verify escrow bundle independently (`npm run ops:key-escrow -- verify --bundle <path>`).
4. Run `npm run ops:restore` with `RESTORE_DATABASE_URL` / `RESTORE_DATABASE_URL_FILE`, `RESTIC_PASSWORD` / `RESTIC_PASSWORD_FILE`, and `KEY_ESCROW_PASSPHRASE` / `KEY_ESCROW_PASSPHRASE_FILE` set via environment or secret files, plus non-secret flags `--target-storage-root`, `--restic-repo`, `--snapshot-id`, `--escrow-bundle`, `--incident-at`, and `--host-ready-at`.
   - Fails closed before modifying destination if manifest, bundle root entries, dump checksum, any file byte length/SHA-256, extra unlisted file, or any required `keyId` is missing/corrupt.
   - Restores dump + immutable files, verifies migration count/latest migration, every table count, bidirectional DB↔manifest↔disk reconciliation, and actual `AES-256-GCM` decryption of **every** `party_identity` row across all key IDs.
   - **F02 inherited snapshot reconciliation:** Atomically reconciles only the snapshot's own inherited `SNAPSHOTTING` `backup_run` (matching `manifest.backupId`, fenced with a fresh token) and its matching maintenance write gate; fails closed (`AMBIGUOUS_INHERITED_BACKUP_OWNERSHIP`) on any mismatch or extra active run.
   - Revokes all pre-restore sessions (`session` + `verification` deleted, `remembered_browser` deleted when present cascading `remembered_browser_session`, `user.credentialVersion` incremented) and records `revokedSessionsCount` and `revokedRememberedBrowsersCount`.
   - Writes `restore_verification_record` with `status = 'STARTED'` and records Stage 1 timing (`stage1CompletedAt`, `scriptDurationMs`, `scriptDurationSeconds`) plus manifest release identity in `restore_drill_stage_timing` (and `scriptDurationSeconds` in `restore_drill_evidence`) — kept strictly **separate** from `totalRecoveryElapsedMs` and `rtoDurationSeconds` (measured from `hostReadyAt`, **F04**). Never mutates `backup-status.json`.
   - **Stage 1 / Stage 2 recovery scenarios (current verified migration history):** Current repository migration checkpoints are **52** (`20261221010000_t19_restore_drill_evidence`), **53** (`20261222000000_t19_restore_stage_metrics`), **54** (`20261227000000_add_passkey`), and **55** (`20261229000000_add_remembered_browser`). Future reviewed forward-safe migrations extend this chain through `REVIEWED_FORWARD_SAFE_MIGRATIONS` in `ops/scripts/release-baseline.mjs` without invalidating these recovery paths.
     - **Scenario A — Historical archival recovery (`52 → 55` currently; reviewed forward-safe chain):**
       - Applies to a genuine historical 52-migration backup (`c6a7495`, ending at `20261221010000_t19_restore_drill_evidence`) written before mandatory release metadata (`appReleaseVersion: null` and `gitRevision: null`). Such snapshots fail closed by default unless `--allow-legacy-missing-release-metadata` is explicitly passed (accepted forms: bare flag, `=true`/`true`/`=1`/`=yes`, or `=false`/`false`/`=0`/`=no`/`=off`; typos, empty values, duplicates, unknown flags, positional args, and secret CLI flags fail closed before touching DB/storage).
       - `run-restore.mjs` enforces `resolveEffectiveRestoreMode()` before touching the destination (rejecting conflicts, malformed/multiline values, or unreadable/symlink/dir env files).
       - For a recognized pre-timing-table 52-migration dump (with `restore_verification_record` and `restore_drill_evidence` present and no unfinished/failed Prisma migrations), **all original validations** (migration history match, required table counts, bidirectional DB↔manifest↔disk reconciliation, `AES-256-GCM` decryption of every `party_identity`, inherited F02 snapshot reconciliation, job/reminder inventory, and session revocation) execute against the **untouched 52-migration database first**.
       - Only after those validations succeed does `run-restore.mjs` verify that all pending repository migrations after index 52 begin with `20261222000000_t19_restore_stage_metrics`, reside in regular non-symlink files, and match pinned SHA-256, `gitBlobSha`, and `verifyAdditiveForwardSafeSql` entries in `REVIEWED_FORWARD_SAFE_MIGRATIONS`. It then runs a bounded destination-only `prisma migrate deploy` targeting only `RESTORE_DATABASE_URL` (with an allowlisted child environment — never touching source DB or ambient `DATABASE_URL`) and verifies the exact ordered post-upgrade migration list, 0 unfinished migrations, and the existence of `restore_drill_stage_timing` (currently **52 → 55**: `20261222000000_t19_restore_stage_metrics`, `20261227000000_add_passkey`, and `20261229000000_add_remembered_browser`, plus any future reviewed forward-safe migrations).
       - Original vs destination schema provenance are reported separately in `runCleanRestore` output (`recoveryMode: 'ARCHIVAL_LEGACY_INSPECTION'`, `originalSchemaMigrationCount` / `originalLatestMigrationName` vs `destinationSchemaMigrationCount` / `destinationLatestMigrationName`, `destinationSchemaUpgraded`, `destinationAppliedMigrations`), while PostgreSQL persists `manifest_* = NULL` and `legacy_release_metadata_waived = true`. Ordinary Stage 2 certification refuses waived snapshots (`LEGACY_RELEASE_METADATA_CANNOT_CERTIFY_MATCH`) unless `allowLegacyReleaseCertification: true` is explicitly passed. Modern snapshots missing `restore_drill_stage_timing` fail closed (`RESTORE_SCHEMA_TABLE_MISSING`) and are never silently migrated.
     - **Scenario B — Previous modern release recovery (`53 → 53 → 54 / 55` via controlled upgrade):**
       - Applies to a genuine modern 53-migration backup (`6c7730efc91d7426cde98342d5bc3320be066b2e`, ending at `20261222000000_t19_restore_stage_metrics`) with complete mandatory release metadata (`appReleaseVersion`, `gitRevision`, `nextBuildId`, `buildArtifactSha256`) and an existing `restore_drill_stage_timing` table.
       - **Obtaining and verifying the matching historical release artifact (`6c7730e`):**
         - Identify the exact historical release by commit SHA `6c7730efc91d7426cde98342d5bc3320be066b2e` and Git tree `5c92b12eb840801bbc3ba0e62e24790cf9c49aae` (53 migrations ending at `20261222000000_t19_restore_stage_metrics`, with no `@better-auth/passkey` dependency and no `Passkey` model). CI checks out full history (`fetch-depth: 0`) and asserts `.next/release-identity.json` exists before integration tests run.
         - Check out that commit into a **separate clean, isolated directory** (never mixing files from a newer release checkout), build using its pinned lockfile and scripts (`npm ci --prefer-offline --no-audit --no-fund`, `next build`), and generate `.next/release-identity.json` using the historical release's own generator:
           ```bash
           node ops/scripts/write-build-release-identity.mjs --app-dir <historical-app-dir> --git-revision 6c7730efc91d7426cde98342d5bc3320be066b2e
           ```
           (Automated verification builds and validates this exact isolated artifact via `materializeAndBuildPrevRelease6c7730eApp` in `tests/helpers/prev-release-6c7730e-producer.ts`.)
         - Independently verify the artifact identity using `readBuildReleaseIdentity('<historical-app-dir>')` (exported by `ops/scripts/backup-lib.mjs`), confirming `.next/release-identity.json` is a regular non-symlink file whose `appReleaseVersion` (for `6c7730e`, `rel-0.1.0-6c7730efc91d`), `gitRevision`, `nextBuildId`, and `buildArtifactSha256` match the backup manifest exactly.
       - **Phase 1 (Stage 1 standard restore at schema 53):** Run protected recovery under `RESTORE_MODE=true` **without** `--allow-legacy-missing-release-metadata` (`recoveryMode: 'STANDARD_RECOVERY'`, `legacyReleaseMetadataWaived: false`). No automatic migration runs; the restored destination stays at 53 migrations and the source DB is untouched.
       - **Phase 2 (Historical runtime verification & Stage 2 match-release certification):**
         - Start the **matching historical `6c7730e` application** against the restored 53-migration database in isolated `RESTORE_MODE=true` (do not start the newer 54-migration build for certification, and never inject or hardcode release identity values via ambient environment variables).
         - Confirm via `GET /api/operations/status` that `restoreMode` is `true` and `releaseIdentity.buildVerified === true` with observed `appReleaseVersion`, `gitRevision`, `nextBuildId`, and `buildArtifactSha256` matching the backup manifest from the running build's `.next/release-identity.json`. Also verify pre-backup session rejection (`401`), Owner password + TOTP sign-in, single-use recovery-code verification, restored multi-page PDF/historical version SHA-256, exact `bigint` piastre financial statement totals, Cairo date-only hearing dates, and blocked worker ticks.
         - Complete Stage 2 `certifyRestoredEnvironment` using the genuine observed runtime proof (`releaseIdentityVerified`). Missing, unverified, stale, mismatched, or later-release build identities fail closed with `MISSING_RELEASE_IDENTITY`, `RELEASE_IDENTITY_MISMATCH`, or `STALE_BUILD_ARTIFACT`.
       - **Phase 3 (Separate controlled destination-only upgrade via `runControlledDestinationUpgrade`):**
         - After Stage 2 certification succeeds, run `runControlledDestinationUpgrade` (exported from `ops/scripts/run-restore.mjs`) against the isolated destination database with `RESTORE_MODE=true` explicitly active (`RESTORE_MODE_REQUIRED` otherwise):
           - **Mandatory `sourceDbUrl` isolation:** `sourceDbUrl` is required to prevent upgrading the live source database. Omitted, empty, or whitespace-only `sourceDbUrl` fails closed with `MISSING_SOURCE_DB_URL`. Malformed URLs, whitespace/control chars, invalid ports, or query routing overrides (`?host=`, `?port=`, `?hostaddr=`) fail closed with `INVALID_SOURCE_DB_URL` or `INVALID_TARGET_DB_URL`. Targets that match or resolve to equivalent loopback/default-port hosts (regardless of credentials) fail closed with `UNSAFE_RESTORE_DESTINATION`.
           - **Explicit isolation limitation:** URL comparison proves normalized connection-target separation under the supported URL contract; it cannot by itself prove physical database separation across external DNS aliases, reverse proxies, NAT, or port-forwarding tunnels. Operators must maintain independent physical/network separation between source and destination databases.
           - **Canonical migration source & snapshot binding:** `runControlledDestinationUpgrade` rejects caller-supplied `migrationsDir` overrides with `UNSUPPORTED_MIGRATION_SOURCE_OVERRIDE` and enforces the repository's canonical `prisma/migrations`. It validates regular non-symlink directories/files and `REVIEWED_FORWARD_SAFE_MIGRATIONS` pins (`sha256`, `gitBlobSha`, `verifyAdditiveForwardSafeSql`), captures verified in-memory bytes and `inventoryDigest` via `captureReviewedMigrationPlan`, immediately re-verifies no disk drift before execution via `assertMigrationPlanUnchanged` (`MIGRATION_PLAN_DRIFT_DETECTED`), and executes `prisma migrate deploy --config <snapshot>/prisma.config.mjs` from an isolated temporary snapshot created by `materializeVerifiedMigrationSnapshot` using an allowlisted child environment (`DATABASE_URL` plus safe OS/locale/TLS variables only — no ambient secrets or `SOURCE_DATABASE_URL`). The temporary snapshot directory is removed in `finally`.
           - **Post-upgrade history verification & immutable provenance:** Confirms exact upgraded migration `count`, `latest` migration name, exact ordered migration list, and `0` incomplete migrations (applying the reviewed forward-safe chain: `20261227000000_add_passkey` and `20261229000000_add_remembered_browser` for **53 → 55**). Original Stage 1 `restore_verification_record` and Stage 2 `restore_drill_stage_timing` release provenance remain immutable.
       - **Phase 4 (Post-upgrade verification of the upgraded current release):** Start the current 55-migration release against the upgraded destination and verify 55 applied migrations, the `passkey`, `remembered_browser`, and `remembered_browser_session` tables, FKs, and indexes, `0` fabricated passkey or remembered-browser rows, preserved domain/financial/document/identity data, preserved mandatory MFA and pre-backup session/remembered-browser revocation, and new Passkey enrollment/sign-in with mandatory MFA.
       - **Safe failure, retry & cleanup:**
         - On any controlled-upgrade rejection (`MISSING_SOURCE_DB_URL`, `INVALID_SOURCE_DB_URL`, `INVALID_TARGET_DB_URL`, `UNSAFE_RESTORE_DESTINATION`, `UNSUPPORTED_MIGRATION_SOURCE_OVERRIDE`, `MIGRATION_PLAN_DRIFT_DETECTED`, `CONTROLLED_UPGRADE_REJECTED`, or `CONTROLLED_UPGRADE_FAILED`), error messages and stack traces are redacted via `redactSecretsInText` before throwing/logging. Do not bypass isolation checks or reuse a populated or uncertain destination database; provision a fresh clean empty database and empty private storage directory before retrying.
         - Clean up only task-owned resources after verification or failure: temporary migration snapshot directories (`lawoffice-mig-exec-*`, auto-cleaned by `runBoundedDestinationMigration`), temporary historical build/checkout directories (e.g., `lawoffice-r301-6c7730e-app-*` via `cleanup()`), task-owned app server processes by exact recorded PID, and disposable drill databases. Never delete processes by executable name or remove unrelated workspace/agent files.
     - **Scenario C — Current / prior passkey release recovery (`54 → 54` / `55 → 55`):**
       - Applies to a genuine 54-migration backup ending at `20261227000000_add_passkey` containing enrolled Passkeys (or a 55-migration backup ending at `20261229000000_add_remembered_browser` containing enrolled Passkeys and remembered browsers).
       - Run standard protected recovery (`recoveryMode: 'STANDARD_RECOVERY'`, no `--allow-legacy-missing-release-metadata` waiver, no unnecessary additional migration).
       - Preserves existing Passkey rows and foreign keys, mandatory MFA (TOTP / single-use recovery codes), pre-restore session revocation, deletion of pre-restore `remembered_browser` rows (cascading `remembered_browser_session` when present; `revokedRememberedBrowsersCount: 0` when the table is absent on 52/53/54-migration restores), and `credentialVersion` bump.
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

---

## 10. Home-Hosted Pilot Encrypted Backup Replication (ADR 0007 — OCI Object Storage Always Free)

Status: Pilot architecture approved by owner on `2026-12-30` ([ADR 0007](../../docs/adr/0007-home-pilot-encrypted-backup-replication.md)). All live/cloud schedules remain **disabled by default**; this runbook does **not** authorize live provisioning, PAYG upgrades, R2 activation, real client data, or `T21`.

### 10.1 Five-Tier Topology & Always Free Allowances

| Tier | Role | Schedule (Default) | Quota / Constraint |
|---|---|---|---|
| 1. Home Linux server | Primary application, PostgreSQL, private files, local encrypted `restic` repo, generation publisher (`ops/scripts/backup-replication/generation-publisher.mjs`) | Every 6 hours local backup (00:00, 06:00, 12:00, 18:00 Africa/Cairo) | Local disk + 30% headroom |
| 2. Father's Windows PC | Encrypted LAN replica pulled over restricted **read-only SFTP** (no deletion propagation, zero decryption keys) | Every 6 hours (**disabled by default**) | Local drive; pull-only |
| 3. OCI Object Storage Always Free (`me-jeddah-1`, Saudi Arabia West Jeddah) | Private Standard bucket, S3-compatible API, append-only encrypted `restic` generations (**NO PAYG upgrade, NO compute VM required**) | Daily offsite (**disabled by default**) | **20 GB** combined storage (80% guard: `16 GB`), **50,000** API req/mo (80% guard: `40,000`), **10 TB/mo** egress (80% guard: `8 TB`) |
| 4. Cloudflare Workers Free | Scheduled Cron Trigger cloud-side copier from OCI Object Storage → private Google Drive (no home relay, no n8n relay) | Daily (**disabled by default**) | `100k` req/day, `10 ms` CPU/invocation, `128 MB` RAM, `50` subrequests/invocation, `5` cron triggers/account, `1,000` KV writes/day |
| 5. Private Google Drive | Independent cloud-to-cloud daily replica under a dedicated MFA-protected Google account (`drive.file` scope) | Daily (**disabled by default**) | **15 GB shared personal quota — SMALLER than OCI's 20 GB (tighter bottleneck!)** |

**Immutable layout (zero overwrites, zero client/matter IDs):**
- `repo/config`, `repo/keys/<64hex>`, `repo/snapshots/<64hex>`, `repo/index/<64hex>`, `repo/data/<2hex>/<64hex>` (strictly excludes `locks/*`, caches, plaintext dumps, escrow bundles, symlinks).
- `generations/gen-YYYYMMDDTHHMMSSZ-<8hex>/manifest.json`
- `generations/gen-YYYYMMDDTHHMMSSZ-<8hex>/COMPLETE.json` — written **strictly last** (optional `REPLICATION_MANIFEST_HMAC_KEY` non-decryption HMAC-SHA256 integrity signature).

**Independent per-target status ledger:** `local`, `windows_lan`, `oci_object_storage`, and `google_drive` are tracked separately. Local backup success **never** marks any remote target `verifiedReadData: true`, delivered, or independently restored.

### 10.2 Pilot Departure: No Disconnected USB Drive

This pilot deliberately omits a rotating **disconnected USB drive**.

- **Loss of offline/air-gapped protection:** Two continuously connected cloud services (OCI Object Storage and Google Drive) plus a LAN-connected Windows PC do **not** constitute an offline/air-gapped copy against coordinated ransomware or multi-account compromise.
- **Compensating controls:** client-side `restic` encryption; zero decryption keys on Windows pull host, OCI, Worker, or Drive; append-only bucket-scoped OCI IAM omitting `OBJECT_DELETE` and `OBJECT_OVERWRITE`; evaluated unlocked time-bound OCI Retention Rules; MFA-protected dedicated Google account with `drive.file` scope; read-only LAN SFTP pull; and zero automatic delete propagation across replicas.
- **Residual risk:** Accepted for the **synthetic/pilot phase only**. Add rotating disconnected USB media before requiring offline/air-gapped assurance.

### 10.3 OCI IAM Separation & Zero Reservation Automation

- **Daily backup writer IAM identity (`me-jeddah-1`):** Bucket-scoped policy allowing **only** `OBJECT_CREATE` and `OBJECT_INSPECT` (plus bucket inspect/read) on the dedicated private backup bucket. Strictly **omit** `OBJECT_READ`, `OBJECT_DELETE`, `OBJECT_OVERWRITE`, bucket management, IAM administration, and tenancy-wide permissions. Upload verification uses `Content-MD5`, provider receipt `ETag` / `x-amz-checksum-sha256`, and `HeadObject` (`OBJECT_INSPECT`) metadata checks — **never** `GetObject`.
- **Administrative / operator identity:** Kept strictly separate and offline/unused by automated scripts. Never supply admin credentials or Customer Secret Keys to scheduled jobs, Git, CLI argv, or the Cloudflare Worker.
- **Worker read-only OCI identity:** Separate bucket-scoped read-only Customer Secret Key allowing **only** listing/reading `generations/` and `repo/` objects.
- **No reservation automation:** Do **not** deploy or run any automated OCI compute-instance reservation or retry scripts; this pilot requires **no** OCI compute instance and **no** PAYG upgrade.

### 10.4 OCI Retention Rules (Unlocked Evaluation vs. Irreversible Lock Warning)

- OCI Object Storage Retention Rules are **bucket-level only** (no prefix-scoped rules are supported). During pilot evaluation, test **unlocked, time-bound OCI Retention Rules** only (matching retention window review without prematurely locking synthetic test objects).
- **WARNING — 14-day mandatory lock delay & irreversible lock:** OCI Retention Rules require a **14-day mandatory lock delay** before a locked rule becomes permanent and **irreversible**. Once permanently locked, objects cannot be deleted or overwritten by any user (including tenancy administrators) until the retention window expires, and locked rules cannot be shortened or unlocked. Never lock a retention rule during synthetic testing or without explicit owner approval after verifying quota impact against the **20 GB** Always Free combined storage limit.

### 10.5 Windows LAN Pull Setup & Rollback (6-Hour Schedule, Disabled by Default)

1. Provision a dedicated, non-admin SSH/SFTP account on the home Linux server `chroot`-jailed **read-only** to the published immutable staging export directory (`repo/` + `generations/`). Disable shell login, port forwarding, and write permissions.
2. On Father's Windows PC, pull append-only using the restricted SSH key (never storing `RESTIC_PASSWORD`, `PARTY_IDENTITY_*`, `BETTER_AUTH_SECRET`, or the key escrow bundle on the pull host). Verify `COMPLETE.json` + `manifestSha256` + object SHA-256 checksums before updating the `windows_lan` target in the ledger.
3. **Keep the Windows Scheduled Task disabled by default** until operator approval.
4. **Rollback:** Disable/delete the Scheduled Task, revoke the restricted SFTP public key on the Linux server, and remove the read-only export mount. Never delete prior verified generations automatically.

### 10.6 Cloudflare Workers Free Copier (OCI → Google Drive), Continuation Schedule & Google OAuth Consent

- **Cloud-side only with Durable Object coordination:** No home relay and no n8n relay. Uses a single SQLite-backed Durable Object (`BackupSyncCoordinator`, Free tier: `100k` req/day, `5M` rows read/day, `100k` rows written/day, `5 GB` storage, `13,000` GB-s/day) to serialize continuation runs, persist checkpoint state strongly (no eventual-consistency KV race), verify resumable Drive uploads against metadata/checksums, detect remote drift on periodic recheck, and enforce bounded failure cooldown/recovery. Uses cursor-paginated listing and chunked streaming (`4 MB` default chunk ceiling) to respect `50` subrequests/invocation, `128 MB` RAM, and `5` cron triggers/account.
- **Daily replication goal vs. continuation ticks (R1-03):** The replication goal is **daily**, executed via bounded continuation cron ticks: primary window **`*/5 0-3 * * *`** (`48` ticks/day across `00:00–03:59 UTC`, covering `03:00–05:59 Africa/Cairo` year-round across Cairo summer/winter DST changes) plus hourly catch-up **`15 4-23 * * *`** (`20` ticks/day; `68` scheduled ticks/day total). Idle ticks perform **0 OCI/Drive API calls and 0 KV writes**. Larger initial seeds or backlogs automatically spill cleanly into bounded catch-up ticks across subsequent hours/days without exceeding free-tier limits.
- **CPU budget gate:** Workers Free enforces **`10 ms` CPU/invocation**. Benchmark streaming pass-through and integrity checks on the real Workers runtime before enabling any live schedule.
- **Google OAuth scope & 7-day Testing expiry:** Use a dedicated MFA-protected Google account and least-privilege **`drive.file`** scope only. **Operational warning:** OAuth apps left in **Testing** publishing status issue refresh tokens that **expire after 7 days**, silently breaking scheduled copies until re-authorized. Before enabling continuous operation, either publish the OAuth consent screen appropriately (`In Production`, understanding Google verification requirements) or schedule explicit pre-expiry re-consent and alert monitoring.
- **Zero Worker secret exposure:** `redactReplicationSecrets()` strips OCI Customer Secret Keys, OAuth `code`, `access_token`, `refresh_token`, `client_secret`, Drive upload session URLs (`upload_id=...`), Telegram bot tokens, `chat_id`, and `REPLICATION_MANIFEST_HMAC_KEY`.

### 10.7 Telegram-Only Alerts (Disabled by Default)

- Alerts are **disabled by default** and configured solely for Telegram (`TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID` supplied via secret store, never committed or logged).
- Payloads carry **only** redacted status codes, target name (`local` | `windows_lan` | `oci_object_storage` | `google_drive`), opaque `generationId`, age hours, and budget guard status — **never** client names, case numbers, document filenames, tokens, or stack traces containing credentials.

### 10.8 Independent Key Escrow & Recovery After Simultaneous Linux + Windows Loss

- **Do NOT rely solely on Windows DPAPI** (DPAPI secrets become permanently unrecoverable if the Windows user profile/OS disk is lost alongside the home Linux server).
- Store the `AES-256-GCM` + `scrypt` encrypted escrow bundle (`ops/scripts/key-escrow.mjs`) and its passphrase in **at least two independent, non-server locations** accessible to the office owner (e.g., owner password manager synced independently + sealed physical recovery copy in the office safe).
- Retain **all historical `PARTY_IDENTITY_*` `keyId` entries** referenced by any retained generation on any target (no automatic delete propagation means old generations can remain readable long after key rotation).
- **Clean recovery from any target** (`windows_lan`, `oci_object_storage`, or `google_drive`): use `ops/scripts/backup-replication/reconstruct-and-restore.mjs` (`reconstructRepositoryFromTarget` + `restoreFromReplicatedTarget`) under `RESTORE_MODE=true`. The module verifies `COMPLETE.json` (plus optional HMAC), `manifestSha256`, exact byte size and SHA-256 of every object, runs `restic check --read-data`, restores into a clean empty PostgreSQL database and empty storage root via `runCleanRestore`, and records `lastIndependentlyRestoredAt`, `lastKnownGoodGenerationId`, `currentHealth: "HEALTHY"`, and `verifiedReadData: true` **only** for the exact target restored.
- **Independent Google Drive recovery when BOTH home server and OCI are lost (R1-04):**
  - Run `npm run ops:backup:restore:drive` (`ops/scripts/backup-replication/drive-recovery-adapter.mjs`) with `RESTORE_MODE=true`, `RESTORE_DATABASE_URL`/`_FILE`, `RESTORE_STORAGE_ROOT`, `RESTIC_PASSWORD`/`_FILE`, `KEY_ESCROW_PASSPHRASE`/`_FILE`, and either the encrypted OAuth token bundle (`GOOGLE_OAUTH_BUNDLE_PATH` + passphrase) or env/file credentials (`GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`, `GOOGLE_DRIVE_ROOT_FOLDER_ID`). Secrets on CLI argv are strictly rejected.
  - **Why `drive.file` works for recovery:** Using the **same OAuth client ID** that the Worker used to create the backup files grants full read-only access to those files and their private `appProperties` (`diwanRepoPath`, `diwanSha256`) without broadening scope to the entire Drive.
  - **Read-only guarantees:** Validates root folder ownership/non-trashed folder MIME type, rejects unauthorized parents and conflicting duplicates, uses `redirect: 'manual'` (never forwarding `Authorization: Bearer` cross-origin), verifies byte length + `sha256Checksum` + `diwanSha256`, performs at most one automatic `refresh_token` exchange on `401`, and fails closed with `DRIVE_AUTH_REVOKED` if revoked or expired (`Testing` mode expires tokens after 7 days; reauthorize via `google-oauth-bootstrap.mjs`).

### 10.8a Scheduled Local Backup & Atomic Publish (`R1-02`)

- **Coordinated entrypoint:** `ops/scripts/backup-replication/run-local-backup-and-publish.mjs` chains `runCoordinatedBackup` (`repositoryTarget: 'LOCAL'`, mandatory `verifyReadData: true` — `--skip-read-data` is rejected) directly into `publishLocalGeneration` using the **exact fresh snapshot metadata** returned by the verified backup (no guessing newest files, no stale snapshot publication).
- **Guards & ordering:** Checks `RESTORE_MODE` first (before lockfile/DB/restic), rejects secrets on CLI argv, holds an exclusive run lockfile (`--lock-file /var/lib/lawoffice/ops/.local-backup-publish.lock`, throwing `LOCAL_BACKUP_ALREADY_RUNNING`), coordinates generation/retention mutual exclusion via shared lease (`--lease-file /var/lib/lawoffice/ops/.replication-lease.lock`, also honored by `run-retention.mjs` via `REPLICATION_LEASE_FILE`), enforces DST-safe `getCairoScheduleSlot(snapshotConsistentAt, 'local_6h').slotId`, and chains `previousGenerationId` from the latest completed generation in `exportDir`.
- **Systemd hardening, exact directory provisioning & Cairo timer ordering:**
  - Service user/group: `lawoffice-backup:lawoffice-backup`.
  - `/var/lib/lawoffice/ops` (`0750`, `lawoffice-backup:lawoffice-backup`): writable for `replication-status.json`, `backup-status.json`, `oci-inventory-cache.json`, `oci-budget-ledger.json`, `.local-backup-publish.lock`, and `.replication-lease.lock`.
  - `/var/backups/lawoffice/restic-repo` (`0750`, `lawoffice-backup:lawoffice-backup`): writable for encrypted restic repository (**parent `/var/backups/lawoffice` remains read-only**).
  - `/srv/lawoffice-backup-export` (`0750`, `lawoffice-backup:lawoffice-backup`, read-only chroot for LAN SFTP pull user): writable for append-only `repo/` + `generations/`.
  - `CacheDirectory=lawoffice-backup` with `RESTIC_CACHE_DIR=%C/lawoffice-backup` (keeps restic cache inside systemd-managed writable dir under `ProtectSystem=strict` + `PrivateTmp=true`).
  - Staggered timers ensure local 6h backup completes before Windows LAN pull (`00:00, 06:00, 12:00, 18:00 Africa/Cairo`) and daily OCI export runs afterward.

### 10.8b Live OCI Verification, Pre-Dispatch Budget Ledger & Future Authorized Synthetic Pilot (`R1-01`, `R1-06`, `R2-05`, `R2-06`)

- **Live metadata & receipt verification (R1-01, R2-05):** OCI exports discover remote state via live `ListObjectsV2` pagination, send `Content-MD5` + `x-amz-meta-sha256` + domain-separated `x-amz-meta-integrity-sig` on every `PUT` (including `manifest.json` and `COMPLETE.json`), and **never** substitute local digests when a provider receipt is missing or ambiguous. Ambiguous/412/network-uncertain uploads are verified strictly via `HeadObject` (`OBJECT_INSPECT` only — never `GetObject`); missing objects throw `REMOTE_UPLOAD_UNVERIFIED` / `REMOTE_MARKER_UNVERIFIED`, and `403` on `HeadObject` throws `REMOTE_VERIFICATION_FORBIDDEN`. Any integrity failure prunes the stale cache key, never writes `COMPLETE.json`, sets `currentHealth: "INTEGRITY_BLOCKED"` / `verifiedReadData: false` / `lastIntegrityCheckedAt: null`, and preserves `lastKnownGoodGenerationId`, `lastDeliveredAt`, and `lastIndependentlyRestoredAt`.
- **Pre-dispatch atomic budget enforcement (R1-06, R2-06):** Zero-I/O local preflight runs before creating `s3Client`. Every physical wire request (including retries, `HEAD`, `LIST`, and `PUT`) executes a locked `consumeBudgetIncrement()` check (or `createInMemoryRunBudgetGuard()` when ledger-less) **right before dispatch**, blocking request `N+1` with `BUDGET_OCI_API_EXCEEDED` / `BUDGET_OCI_STORAGE_EXCEEDED` / `BUDGET_OCI_EGRESS_EXCEEDED` / `BUDGET_DRIVE_QUOTA_EXCEEDED` without touching the network. Stale `PENDING` reservations remain counted conservatively until settled or superseded by a newer `usageSnapshot`.
- **Later owner-authorized synthetic pilot checklist (NOT executed here):**
  1. Confirm immutable `me-jeddah-1` tenancy, zero PAYG upgrade, bucket-scoped append-only writer IAM, and separate read-only Worker IAM.
  2. Run `usage-estimator.mjs` against measured synthetic PDF sizes and verify Google Drive `15 GB` headroom.
  3. Enable unlocked time-bound Retention Rule for evaluation only (do **not** lock during synthetic pilot).
  4. Execute one end-to-end synthetic backup → LAN pull → OCI export → Worker cron copy → independent `npm run ops:backup:restore:drive` restore drill into a clean empty DB/storage root, recording real timings and `NOT RUN` gaps.

### 10.9 Costed Periodic Full Restore Drill & Usage Estimation

Run the zero-dependency estimator before onboarding data or changing retention/chunking:

```bash
node ops/scripts/backup-replication/usage-estimator.mjs
node ops/scripts/backup-replication/usage-estimator.mjs --json --input initialScannedPdfCount=300 --input homeUploadMbps=10
```

- Compares initial seed + 30-day cumulative growth (including `15%` retry overhead) against **OCI 20 GB / 50,000 API req/mo / 10 TB/mo egress**, **Google Drive 15 GB** (`driveIsTighterBottleneck`), **Workers Free** limits, and **home WAN upload/download durations**.
- Quantifies **cached-inventory API calls** vs naive `HEAD`-all-packs so growing archives stay safely under OCI's `50,000` API requests/month cap.
- Models **monthly full restore drills**: OCI egress cost (`$0` within `10 TB/mo`), API requests (`GET` all packs + metadata), home download duration at actual broadband speed, and local disposable compute (zero cloud VM cost).
