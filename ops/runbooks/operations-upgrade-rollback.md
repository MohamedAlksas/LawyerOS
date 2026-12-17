# LawOffice OS — Operations, Upgrade, and Rollback Runbook

## 1. Timezone, NTP & Scheduling Semantics

- **Container & Storage Timezone:** All containers run with `TZ=UTC`. Database timestamps are stored in UTC (`timestamptz`).
- **Cairo Business Scheduling:** Domain deadline/hearing/reminder scheduling computes Egypt local dates and DST transitions in `Africa/Cairo` before persisting UTC instants.
- **Host NTP:** Verify host clock synchronization (`timedatectl status` / `chronyc tracking`) before launch and during incident triage; clock drift >5s can break TOTP MFA codes and Cloudflare Access JWT validation.

## 2. Operational Health, Disk Thresholds & T19 Boundary

- **Liveness vs. Readiness:**
  - Docker `app` healthcheck probes `http://127.0.0.1:3000/api/health/live` so transient PostgreSQL outages do not trigger restart loops.
  - External Cloudflare Worker (`ops/cloudflare/health-monitor-worker/`) polls `/api/health/ready` every 5 minutes using a dedicated Access Service Token (`redirect: 'manual'`), alerting only on redacted technical status/identifiers.
- **Disk Thresholds:** `75%` used -> `warning` (`degraded`); `85%` used -> `urgent`/`critical`.
- **T19 Backup-Marker Boundary:** `T18` reads and surfaces sanitized operational/backup-age status markers from `lawoffice_ops` (`/var/lib/lawoffice/ops`), while `T19` owns `restic` backup execution, R2 offsite replication, disconnected USB copies, and full restore drills.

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