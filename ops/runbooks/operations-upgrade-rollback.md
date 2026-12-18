# LawOffice OS — Operations, Upgrade, and Rollback Runbook

## 1. Timezone, NTP & Scheduling Semantics

- **Container & Storage Timezone:** All containers run with `TZ=UTC`. Database timestamps are stored in UTC (`timestamptz`).
- **Cairo Business Scheduling:** Domain deadline/hearing/reminder scheduling computes Egypt local dates and DST transitions in `Africa/Cairo` before persisting UTC instants.
- **Host NTP:** Verify host clock synchronization (`timedatectl status` / `chronyc tracking`) before launch and during incident triage; clock drift >5s can break TOTP MFA codes and Cloudflare Access JWT validation.

## 2. Operational Health, Disk Thresholds & T19 Boundary

- **Liveness vs. Readiness:**
  - Docker `app` healthcheck probes `http://127.0.0.1:3000/api/health/live` so transient PostgreSQL outages do not trigger restart loops.
  - External Cloudflare Worker (`ops/cloudflare/health-monitor-worker/`) polls `/api/health/ready` every 5 minutes using a dedicated Access Service Token (`redirect: 'manual'`), validating a closed schema and alerting only on redacted technical status/identifiers/components.
  - **Worker KV State vs. Stateless Mode:** When `STATE_KV` is bound, the worker separates observed state from confirmed webhook delivery (`pendingNotification` retries on the next 5-minute poll if webhook delivery fails) and applies component-aware cooldown deduplication. If `STATE_KV` is omitted (stateless mode), every failing poll dispatches an alert without cooldown deduplication or recovery notifications.
- **Disk Thresholds:** `75%` used -> `warning` (`degraded`); `85%` used -> `urgent`/`critical`.
- **T19 Backup-Marker Boundary & Schema:** `T18` reads and surfaces sanitized operational/backup-age status markers from `lawoffice_ops` (`/var/lib/lawoffice/ops`), while `T19` owns `restic` backup execution, R2 offsite replication, disconnected USB copies, and full restore drills.
  - **Marker Path Precedence:** `BACKUP_STATUS_MARKER_PATH` overrides the default `${LAWOFFICE_OPS_DIR}/backup-status.json` (both default to `/var/lib/lawoffice/ops/backup-status.json` in `ops/env/prod.env.example`).
  - **Ownership & Mount:** Host/backup tooling writes the marker on `lawoffice_ops` with `10001:10001` ownership; `app` and `worker` mount `lawoffice_ops:/var/lib/lawoffice/ops:ro`.
  - **Marker JSON Schema (`schemaVersion: 1`):**
    - `schemaVersion`: `1` (required)
    - `lastAttemptStatus`: `'ok'` | `'success'` | `'failed'`
    - `lastAttemptAt`: ISO-8601 UTC timestamp
    - `lastHealthyBackupAt`: ISO-8601 UTC timestamp (or `null` if never healthy)
    - `backupId`, `repository`, `errorCode`: optional sanitized metadata
  - **Evaluation Rules:** `failed` if `lastAttemptStatus === 'failed'`; `stale` if `lastHealthyBackupAt` is older than 24 hours; `invalid` if JSON is malformed, `schemaVersion !== 1`, or timestamps are missing/in the future.

## 3. Safe Upgrade Procedure

1. Confirm no active `RESTORE_MODE=true` lock and verify a recent `T19` backup exists before applying schema changes.
2. Build/pull pinned digest images:
   ```bash
   docker compose -f ops/docker-compose.prod.yml build app worker migrate
   ```
3. Apply database migrations (while `app`/`worker` handle compatible transitions or during a brief maintenance window):
   ```bash
   docker compose -f ops/docker-compose.prod.yml --profile ops run --rm migrate
   ```
4. Recreate `app` and `worker`:
   ```bash
   docker compose -f ops/docker-compose.prod.yml up -d app worker
   ```
5. Verify `/api/health/live` and `/api/health/ready` return `200` and worker heartbeat updates.

## 4. Rollback Decision Matrix (Image vs. Schema / Data / Key Recovery)

**Critical rule:** Reverting a container image tag/digest does **not** revert an applied PostgreSQL schema migration, data mutation, or rotated encryption key.

| Failure Scenario | Safe Action | Why Image-Only Rollback Fails |
| --- | --- | --- |
| App/worker code bug with **no** schema change | Roll back `app`/`worker` to previous pinned image digest and restart. | Safe only when DB schema and data format are backward-compatible. |
| Failed or incompatible **schema migration** | Set `RESTORE_MODE=true`, stop `app`/`worker`, restore pre-upgrade PostgreSQL dump + matching files per `T19` runbook, then run matching app image. | Older app code may fail against new/altered columns or constraints. |
| Accidental **data corruption/deletion** | Enter `RESTORE_MODE=true` immediately to halt dispatch/cleanup, then execute `T19` point-in-time/snapshot restore. | Image rollback does not restore deleted or overwritten database rows/files. |
| **Encryption key rotation** (`PARTY_IDENTITY_ENCRYPTION_KEY`) | Keep all retired keys in `PARTY_IDENTITY_PREVIOUS_KEYS` (`ops/secrets/party_identity_previous_keys.txt`). | Dropping previous keys breaks decryption of existing records and historical backups. |