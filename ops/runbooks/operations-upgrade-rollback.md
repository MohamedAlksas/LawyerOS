# LawOffice OS — Operations, Upgrade, and Rollback Runbook

## 1. Timezone, NTP & Scheduling Semantics

- **Container & Storage Timezone:** All containers run with `TZ=UTC`. Database timestamps are stored in UTC (`timestamptz`).
- **Cairo Business Scheduling:** Domain deadline/hearing/reminder scheduling computes Egypt local dates and DST transitions in `Africa/Cairo` before persisting UTC instants.
- **Host NTP:** Verify host clock synchronization (`timedatectl status` / `chronyc tracking`) before launch and during incident triage; clock drift >5s can break TOTP MFA codes and Cloudflare Access JWT validation.

## 2. Operational Health, Disk Thresholds & T19 Boundary

- **Liveness vs. Readiness:**
  - Docker `app` healthcheck probes `http://127.0.0.1:3000/api/health/live` so transient PostgreSQL outages do not trigger restart loops.
  - External Cloudflare Worker (`ops/cloudflare/health-monitor-worker/`) polls `/api/health/ready` every 5 minutes using a dedicated Access Service Token (`redirect: 'manual'`), validating a closed schema, observation timestamp freshness (`MAX_OBSERVATION_AGE_MS = 180s`, `MAX_OBSERVATION_FUTURE_SKEW_MS = 60s`), and closed alert/component vocabularies before dispatching sanitized alerts.
  - **Worker KV State (`schemaVersion: 2`) vs. Stateless Mode:** When `STATE_KV` is bound, the worker maintains a bounded priority-aware `pendingIncidents` queue (`MAX_PENDING_INCIDENTS = 5`, coalescing matching signatures, preserving index `0` earliest incident and high-priority `critical` failures, and folding excess into `pendingOverflow` -> `ALERT_QUEUE_OVERFLOW`), separates observed state from confirmed webhook delivery (`at-least-once` semantics if `POST` succeeds before a failed `KV.put`), preserves existing durable KV state on `STATE_READ_FAILED` without calling `KV.put` or emitting `HEALTH_RECOVERY`, and fails closed on `STATE_CORRUPT` / `UNKNOWN_STATE_SCHEMA` without overwriting KV with `ok: true` or crashing `runHealthCheck` (so urgent alerts are still delivered). If `STATE_KV` is omitted (stateless mode), every failing poll dispatches an alert without cooldown deduplication or recovery notifications.
  - **Strict KV Validation & Bounded Timestamps (R06a / R06c):**
    - `schemaVersion: 2` records require boolean `ok`, array `pendingIncidents`, boolean `activeIncidentDelivered` (when present), plain-object `pendingOverflow`/`pendingRecovery` (when non-null), and credible justification for `pendingRecovery` (`activeIncidentDelivered || pendingIncidents.length > 0 || pendingOverflow !== null`).
    - Legacy (`schemaVersion: 1` or unversioned) `pendingNotification.kind === 'RECOVERY'` retries are accepted only when `raw.ok === true`, `raw.lastObservedSignature` (if present and non-null) is `'OK|info||200'`, `raw.lastObservedAtMs` (if present) satisfies `isValidRepresentableEpochMs`, `signature === 'OK|info||200'`, `httpStatus === 200`, `attempts` is an integer in `[1, 1_000_000]`, and optional fields match `severity === 'info'`, `reason === 'RECOVERED'`, `operationalStatus === 'ok'`, `components === []`, and valid ISO `observedAt`. Any malformed or contradictory legacy recovery record returns `null` from `normalizeState`, routing to `STATE_CORRUPT` without emitting `HEALTH_RECOVERY` or calling `KV.put` (preserving the corrupt record for inspection while still delivering urgent alerts).
    - Healthy recovery emission requires `pendingIncidents.length === 0 && pendingOverflow === null && activeIncidentDelivered`. If a new incident occurs while `pendingRecovery` is awaiting retry, the incident branch drains/dispatches the incident and clears `pendingRecovery`.
    - Legacy/restored epoch timestamps (`lastObservedAtMs`, `lastDeliveredAtMs`) are bounded by `MAX_VALID_ISO_EPOCH_MS` (`9999-12-31T23:59:59.999Z`) via `isValidRepresentableEpochMs` and `safeEpochMsToIso` (falling back to `fallbackIso` / `0` instead of throwing `RangeError` on out-of-range values). `readState` wraps `normalizeState` in `try/catch` returning `STATE_CORRUPT`.
- **Disk Thresholds:** `75%` used -> `warning` (`degraded`); `85%` used -> `urgent`/`critical`.
- **T19 Backup-Marker Boundary & Schema:** `T18` reads and surfaces sanitized operational/backup-age status markers from `lawoffice_ops` (`/var/lib/lawoffice/ops`), while `T19` owns `restic` backup execution, R2 offsite replication, disconnected USB copies, and full restore drills.
  - **Marker Path Precedence:** `BACKUP_STATUS_MARKER_PATH` > `${LAWOFFICE_OPS_DIR}/backup-status.json` > `NOT_CONFIGURED` (both default to `/var/lib/lawoffice/ops/backup-status.json` in `ops/env/prod.env.example`).
  - **Ownership & Mount:** Host/backup tooling writes the marker on `lawoffice_ops` with `10001:10001` ownership; `app` and `worker` mount `lawoffice_ops:/var/lib/lawoffice/ops:ro`.
  - **Marker File & Security Constraints:** Regular file only (no symlinks), maximum `16,384` bytes (`16 KiB`), `EACCES`/`EPERM` -> `MARKER_UNREADABLE`, and **zero secrets, filesystem paths, or PII**.
  - **Marker JSON Schema (`schemaVersion: 1`):**
    - `schemaVersion`: `1` (required)
    - `lastAttemptStatus`: `"SUCCESS" | "FAILED"` (uppercase required)
    - `lastAttemptAt`: required ISO-8601 UTC timestamp (`Z` or explicit `±HH:MM` offset; max `+5` min future skew -> `FUTURE_TIMESTAMP`)
    - `lastHealthyBackupAt`: required key, ISO-8601 UTC timestamp (`Z` or explicit `±HH:MM` offset; max `+5` min future skew -> `FUTURE_TIMESTAMP`) or `null` if never healthy
    - Optional sanitized metadata: `backupId` (`/^[A-Za-z0-9._-]{1,64}$/`), `repository` (`'r2' | 'usb' | 'local'`), `errorCode` (`/^[A-Z0-9_.-]{1,64}$/`)
  - **Evaluation Precedence:**
    1. Unconfigured (`NOT_CONFIGURED`) or missing file (`MARKER_MISSING`) -> `status: 'unknown'`, `operationalStatus: 'degraded'`.
    2. Unreadable (`EACCES`/`EPERM` -> `MARKER_UNREADABLE`), malformed/symlink/oversized (`MARKER_INVALID`), or timestamp > +5 min in the future (`FUTURE_TIMESTAMP`) -> `status: 'invalid'`, `operationalStatus: 'critical'`.
    3. `lastAttemptStatus === 'FAILED'` -> `status: 'failed'`, `reasonCode: 'LAST_ATTEMPT_FAILED'`, `operationalStatus: 'critical'`.
    4. `lastAttemptStatus === 'SUCCESS'` with `lastHealthyBackupAt === null` -> `status: 'failed'`, `reasonCode: 'NO_HEALTHY_BACKUP'`, `operationalStatus: 'critical'`.
    5. `age <= 24h` -> `status: 'healthy'`, `reasonCode: 'OK'`, `operationalStatus: 'ok'`.
    6. `age > 24h` -> `status: 'stale'`, `reasonCode: 'BACKUP_OVERDUE_24H'`, `operationalStatus: 'degraded'`.
  - **Synthetic Marker Examples:**

<!-- marker-example:success -->
```json
{
  "schemaVersion": 1,
  "lastAttemptStatus": "SUCCESS",
  "lastAttemptAt": "2026-12-18T02:00:00Z",
  "lastHealthyBackupAt": "2026-12-18T02:00:00Z",
  "backupId": "snap-20261218-0200",
  "repository": "r2"
}
```

<!-- marker-example:failed-with-healthy -->
```json
{
  "schemaVersion": 1,
  "lastAttemptStatus": "FAILED",
  "lastAttemptAt": "2026-12-18T02:05:00Z",
  "lastHealthyBackupAt": "2026-12-17T02:00:00Z",
  "repository": "r2",
  "errorCode": "RESTIC_UPLOAD_TIMEOUT"
}
```

<!-- marker-example:failed-no-healthy -->
```json
{
  "schemaVersion": 1,
  "lastAttemptStatus": "FAILED",
  "lastAttemptAt": "2026-12-18T02:05:00Z",
  "lastHealthyBackupAt": null,
  "repository": "local",
  "errorCode": "REPO_INIT_FAILED"
}
```

## 3. Reproducible Release Build & Safe Upgrade Procedure

1. Confirm no active `RESTORE_MODE=true` lock and verify a recent `T19` backup exists before applying schema changes.
2. Build and tag immutable release images (`lawoffice-os/runtime:<release-id>` and `lawoffice-os/migrator:<release-id>`), recording exact image IDs and retaining at least the previous verified release image on the host for rollback:
   ```bash
   export APP_RELEASE_VERSION="rel-20261218-01"
   export GIT_REVISION="$(git rev-parse HEAD)"
   docker build --target runtime --build-arg APP_RELEASE_VERSION="$APP_RELEASE_VERSION" --build-arg GIT_REVISION="$GIT_REVISION" -t "lawoffice-os/runtime:${APP_RELEASE_VERSION}" .
   docker build --target migrator --build-arg APP_RELEASE_VERSION="$APP_RELEASE_VERSION" --build-arg GIT_REVISION="$GIT_REVISION" -t "lawoffice-os/migrator:${APP_RELEASE_VERSION}" .
   docker image inspect --format '{{.Id}} {{json .Config.Labels}}' "lawoffice-os/runtime:${APP_RELEASE_VERSION}" "lawoffice-os/migrator:${APP_RELEASE_VERSION}"
   ```
3. Select the target release images via `LAWOFFICE_RUNTIME_IMAGE` and `LAWOFFICE_MIGRATOR_IMAGE`, then apply database migrations:
   ```bash
   export LAWOFFICE_RUNTIME_IMAGE="lawoffice-os/runtime:${APP_RELEASE_VERSION}"
   export LAWOFFICE_MIGRATOR_IMAGE="lawoffice-os/migrator:${APP_RELEASE_VERSION}"
   docker compose -f ops/docker-compose.prod.yml --profile ops run --rm migrate
   ```
4. Recreate `app` and `worker` with the pinned release image:
   ```bash
   docker compose -f ops/docker-compose.prod.yml up -d app worker
   ```
5. Verify `/api/health/live` and `/api/health/ready` return `200` and worker heartbeat updates.

## 4. Rollback Decision Matrix (Image vs. Schema / Data / Key Recovery)

**Critical rule:** Reverting a container image tag/digest does **not** revert an applied PostgreSQL schema migration, data mutation, or rotated encryption key.

| Failure Scenario | Safe Action | Why Image-Only Rollback Fails |
| --- | --- | --- |
| App/worker code bug with **no** schema change | Switch `LAWOFFICE_RUNTIME_IMAGE` to the retained previous verified release image (`lawoffice-os/runtime:<prev-release-id>` or `sha256:...` digest), **keep `LAWOFFICE_MIGRATOR_IMAGE` exported** (Compose validates both required image variables on every invocation), and run `docker compose -f ops/docker-compose.prod.yml up -d --no-build app worker`. | Safe only when DB schema and data format are backward-compatible. |
| Failed or incompatible **schema migration** | Set `RESTORE_MODE=true`, stop `app`/`worker`, restore pre-upgrade PostgreSQL dump + matching files per `T19` runbook, then start the matching `LAWOFFICE_RUNTIME_IMAGE` (with `LAWOFFICE_MIGRATOR_IMAGE` exported). | Older app code may fail against new/altered columns or constraints. |
| Accidental **data corruption/deletion** | Enter `RESTORE_MODE=true` immediately to halt dispatch/cleanup, then execute `T19` point-in-time/snapshot restore. | Image rollback does not restore deleted or overwritten database rows/files. |
| **Encryption key rotation** (`PARTY_IDENTITY_ENCRYPTION_KEY`) | Keep all retired keys in `PARTY_IDENTITY_PREVIOUS_KEYS` (`ops/secrets/party_identity_previous_keys.txt`). | Dropping previous keys breaks decryption of existing records and historical backups. |

## 5. Durable Rollback Baseline & Rotation Policy

- **Self-Contained Archive Independence (R11a):** CI release verification (`release-verify-amd64` and `release-verify-arm64`) must not depend on an unreachable/squashed Git commit or copy candidate `repoRoot` files into the prior release tree. Instead, `PRIOR_RELEASE_BASELINE` points to a checked-in, self-contained baseline archive and manifest under `ops/release-baselines/<baseline-id>/` (`source.tar.gz` + `manifest.json` with `schemaVersion: 2`, `sourceKind: "self-contained-archive"`), initially `ops/release-baselines/t18-r1-6aa090e/manifest.json`.
- **Integrity & Compatibility Verification (`ops/scripts/release-baseline.mjs`):**
  - `resolveAndMaterializeBaseline` verifies the archive size and SHA-256, parses the deterministic POSIX USTAR `source.tar.gz` in pure Node (rejecting symlinks, hardlinks, devices/FIFOs, path traversal, duplicates, and missing/extra entries before writing), verifies every file's size, SHA-256, and Git blob SHA-1, extracts into an empty isolated `targetDir` with exact modes (`0755`/`0644`), recomputes `canonicalTreeHash` over `BUILD_INPUT_SCOPE` from disk, and verifies `sourceTreeHash !== candidateTreeHash` with zero bytes copied from `repoRoot`.
  - `verifyMigrationCompatibility` verifies applied database migrations against the pinned `schemaCompatibility.migrations` checksums on disk in the materialized baseline, failing closed on absent migrations or checksum mismatches.
- **Rotation Policy:** Rotate the checked-in prior release baseline after a major release or schema-breaking migration once the new production baseline is verified on `main`:
  1. Generate the new deterministic baseline archive and manifest from the verified `main` commit using explicit CLI flags (for example, `node ops/scripts/generate-release-baseline.mjs --commit=<40-hex-sha> --baseline-id=<new-baseline-id> --version-label=<rel-label> --out-dir=ops/release-baselines/<new-baseline-id>`).
  2. Retain at least the active prior baseline archive under `ops/release-baselines/` and independently verify the generated `archiveSha256`, `archiveSizeBytes`, `commitTreeHash`, `canonicalTreeHash`, `fileCount`, and `migrationCount` from the JSON summary and `manifest.json`.
  3. Update `REVIEWED_BASELINE_PINS` and `DEFAULT_BASELINE_MANIFEST` in `ops/scripts/release-baseline.mjs`, and update `PRIOR_RELEASE_BASELINE` in `.github/workflows/ci.yml` in the same reviewed PR.
  4. Verify both `release-verify-amd64` and `release-verify-arm64` CI jobs pass against the rotated baseline before merging.

## 6. Coordinated Backup & Recovery Cross-Reference (T19)

For coordinated `pg_dump` + immutable-file manifest + `BackupFilePin` + client-side encrypted `restic` backups, separate encrypted key escrow, interrupted-run reconciliation, retention (`14d / 8w / 12m`), and timed clean-destination recovery in `RESTORE_MODE`, see [backup-and-recovery.md](backup-and-recovery.md).
- Operational backup Compose overlay: `ops/docker-compose.backup.yml` (keeps `ops/docker-compose.prod.yml` unchanged).
- Forward-safe additive migrations (`20261221000000_t19_backup_runs_and_gate`, `20261221010000_t19_restore_drill_evidence`, `20261222000000_t19_restore_stage_metrics`, `20261227000000_add_passkey`, and `20261229000000_add_remembered_browser`, taking the 50-migration `t18-r1-6aa090e` baseline to 55) are pinned under `REVIEWED_FORWARD_SAFE_MIGRATIONS` in `ops/scripts/release-baseline.mjs`; `REVIEWED_BASELINE_PINS['t18-r1-6aa090e']` and `verifyMigrationCompatibility` default behavior remain unchanged.
- **Controlled previous-release recovery & upgrade (`6c7730e`, 53 → 53 → 55):** Recovering a 53-migration backup (`6c7730efc91d7426cde98342d5bc3320be066b2e`, tree `5c92b12eb840801bbc3ba0e62e24790cf9c49aae`) requires certifying Stage 2 against a matching isolated `6c7730e` build (`.next/release-identity.json` verified via `readBuildReleaseIdentity()` and observed via `/api/operations/status` with `releaseIdentity.buildVerified === true`), then running `runControlledDestinationUpgrade` separately under `RESTORE_MODE=true`. `runControlledDestinationUpgrade` requires `sourceDbUrl` (`MISSING_SOURCE_DB_URL`), rejects malformed URLs or `?host=`/`?port=`/`?hostaddr=` overrides (`INVALID_SOURCE_DB_URL` / `INVALID_TARGET_DB_URL`), blocks equivalent loopback/default-port targets (`UNSAFE_RESTORE_DESTINATION`), rejects caller `migrationsDir` overrides (`UNSUPPORTED_MIGRATION_SOURCE_OVERRIDE`), verifies drift-free canonical migration bytes via `captureReviewedMigrationPlan` + `assertMigrationPlanUnchanged` (`MIGRATION_PLAN_DRIFT_DETECTED`), executes `prisma migrate deploy --config <snapshot>/prisma.config.mjs` from an isolated temporary snapshot (`materializeVerifiedMigrationSnapshot`) with an allowlisted `DATABASE_URL` child env, and preserves immutable Stage 1/Stage 2 provenance. URL comparison proves normalized connection-target separation only — operators must maintain physical separation across DNS aliases, reverse proxies, NAT, and port-forwarding tunnels independently. See Scenario B in [backup-and-recovery.md](backup-and-recovery.md) for the complete procedure, failure/retry rules, and operational cleanup.
- **Restore revocation of remembered browsers:** During Step 5g of `ops/scripts/run-restore.mjs`, when `public.remembered_browser` exists, all pre-restore `remembered_browser` rows (and cascading `remembered_browser_session` rows) are deleted alongside `session` and `verification`, `credentialVersion` is incremented, and `revokedRememberedBrowsersCount` is recorded (`0` when restoring 52/53/54-migration snapshots without the table).

## Reversible entries (56)

Migration `20261230000000_t20_reversible_entries` adds nullable lifecycle fields, partial indexes and write guards. Upgrade in an isolated restore first. Verify office visibility, retained records, versions, audit and reminder state. An older runtime cannot filter retained rows. Do not point it at a database with hidden entries. Roll back via a separately verified, compatible restore after owner reconciliation. Never remove lifecycle columns or reset data to downgrade.

## Team identity (57)

Migration `20270102000000_team_identity` adds an explicit LAWYER role, memberships, scoped assignments and an owner-only document default. It removes only the implicit OWNER default. Existing accounts keep their roles. Verify the current owner, bootstrap binding, MFA, trusted credentials, scanner pairing and document visibility on an isolated copy. The team gate remains closed. Restore revokes pending invitations and enrollment material along with pre-restore sessions.

Block a downgrade to any release that does not understand existing principals or protected records. Keep the gate closed and use a reviewed forward repair or a separately verified compatible restore with owner reconciliation. Never change roles, reinstate the OWNER default or remove access controls to make rollback succeed.
