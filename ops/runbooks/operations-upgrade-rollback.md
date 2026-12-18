# LawOffice OS — Operations, Upgrade, and Rollback Runbook

## 1. Timezone, NTP & Scheduling Semantics

- **Container & Storage Timezone:** All containers run with `TZ=UTC`. Database timestamps are stored in UTC (`timestamptz`).
- **Cairo Business Scheduling:** Domain deadline/hearing/reminder scheduling computes Egypt local dates and DST transitions in `Africa/Cairo` before persisting UTC instants.
- **Host NTP:** Verify host clock synchronization (`timedatectl status` / `chronyc tracking`) before launch and during incident triage; clock drift >5s can break TOTP MFA codes and Cloudflare Access JWT validation.

## 2. Operational Health, Disk Thresholds & T19 Boundary

- **Liveness vs. Readiness:**
  - Docker `app` healthcheck probes `http://127.0.0.1:3000/api/health/live` so transient PostgreSQL outages do not trigger restart loops.
  - External Cloudflare Worker (`ops/cloudflare/health-monitor-worker/`) polls `/api/health/ready` every 5 minutes using a dedicated Access Service Token (`redirect: 'manual'`), validating a closed schema, observation timestamp freshness (`MAX_OBSERVATION_AGE_MS = 180s`, `MAX_OBSERVATION_FUTURE_SKEW_MS = 60s`), and closed alert/component vocabularies before dispatching sanitized alerts.
  - **Worker KV State (`schemaVersion: 2`) vs. Stateless Mode:** When `STATE_KV` is bound, the worker maintains a bounded priority-aware `pendingIncidents` queue (`MAX_PENDING_INCIDENTS = 5`, coalescing matching signatures, preserving index `0` earliest incident and high-priority `critical` failures, and folding excess into `pendingOverflow` -> `ALERT_QUEUE_OVERFLOW`), separates observed state from confirmed webhook delivery (`at-least-once` semantics if `POST` succeeds before a failed `KV.put`), preserves existing durable KV state on `STATE_READ_FAILED` without calling `KV.put` or emitting `HEALTH_RECOVERY`, and fails closed on `STATE_CORRUPT` / `UNKNOWN_STATE_SCHEMA` without overwriting KV with `ok: true`. If `STATE_KV` is omitted (stateless mode), every failing poll dispatches an alert without cooldown deduplication or recovery notifications.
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

- **Post-Squash Baseline Independence:** CI release verification (`release-verify-amd64` and `release-verify-arm64`) must not depend on an unreachable or squashed Git commit remaining in shallow history. Instead, `PRIOR_RELEASE_BASELINE` points to a checked-in, integrity-verified baseline manifest under `ops/release-baselines/<baseline-id>/manifest.json` (initially `ops/release-baselines/t18-r1-6aa090e/manifest.json`), materialized and verified by `ops/scripts/release-baseline.mjs`.
- **Integrity Verification:** Each baseline overlay file is stored with `eol=lf` (`.gitattributes`), verified against both its SHA-256 digest and its Git blob SHA-1 in `manifest.json`, and checked against `schemaCompatibility.requiredMigrations` and `sourceTreeHash !== candidateTreeHash` (failing closed on missing, tampered, incompatible, or identical baselines).
- **Rotation Policy:** Rotate the checked-in prior release baseline after a major release or schema-breaking migration once the new production baseline is verified on `main`; retain at least the current active baseline in `ops/release-baselines/` and update `.github/workflows/ci.yml` (`PRIOR_RELEASE_BASELINE`) in the same PR.