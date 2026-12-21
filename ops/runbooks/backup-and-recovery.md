# LawOffice OS — Backup, Key Escrow, and Recovery Runbook (T19)

Status: Operational runbook implementing the ADR 0006 coordinated backup and clean-destination recovery procedure. Scope intentionally excludes HA, replication, failover topology, and WAL/PITR archiving.

## 1. 3-2-1 Cross-Provider Backup Architecture (ADR 0006)

Three copies across independent providers/media:
1. **Primary live copy:** OCI Always Free `VM.Standard.A1.Flex` Block Volume (PostgreSQL + private immutable document storage).
2. **Offsite encrypted daily copy:** Client-side encrypted `restic` repository targeting **Cloudflare R2** (S3-compatible, independent provider from Oracle, **$0 egress** allowing `restic check --read-data` and full restore drills without egress fees).
3. **Disconnected encrypted weekly copy:** Two rotating USB drives stored offline/off-site, swapped weekly so a single compromised cloud account cannot destroy every copy.

**Explicit exclusion:** A second directory on the production disk, a dump without referenced immutable files, or **OCI Object Storage alone** (same Oracle tenancy/account) is **NOT** a compliant offsite backup.

## 2. Retention Policy & R2 10 GB Free-Tier Planning

Initial retention schedule (configurable in `ops/scripts/run-retention.mjs`):
- **14 daily** snapshots
- **8 weekly** snapshots
- **12 monthly** snapshots

Restic deduplicates immutable document versions across snapshots. Because Cloudflare R2 includes a **10 GB Standard free tier** (~`$0.015/GB-month` above 10 GB, `$0` egress):
- Monitor repository size via `run-retention.mjs` output (`r2StorageProjection`).
- Review archive growth quarterly against actual scanned PDF sizes (illustrative baseline: ~20,000 pages × 0.5 MB ≈ 10 GB before versions/overhead).
- Do not silently drop historical snapshots or encryption keys needed by retained backups.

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
4. Execute `pg_dump -Fc` and build deterministic `manifest.json` covering every `READY` or current `document_version`, table counts, schema migrations, release version, and distinct `party_identity.keyId` values.
5. Acquire `backup_file_pin` rows **before** reopening writes.
6. Release `system_maintenance_gate` (fenced by `backup_id` + `owner_token`) and record `measured_downtime_ms`.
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
2. Confirm `system_maintenance_gate.active = false` and orphaned pins released.
3. Inspect the redacted `error_code` on `backup_run` and S14 status.
4. Retry cleanly with `npm run ops:backup`. Never manually edit `backup-status.json` to fake `SUCCESS`.

## 8. Clean Recovery in `RESTORE_MODE` (`ops/scripts/run-restore.mjs`)

1. Provision a **clean, empty** host/database and **empty** private storage root (never overwrite an active DB).
2. Set `RESTORE_MODE=true` (blocks outbound dispatch, jobs, cleanup, and backup scheduling).
3. Verify escrow bundle independently (`npm run ops:key-escrow -- verify --bundle <path>`).
4. Run `npm run ops:restore` with `RESTORE_DATABASE_URL` / `RESTORE_DATABASE_URL_FILE`, `RESTIC_PASSWORD` / `RESTIC_PASSWORD_FILE`, and `KEY_ESCROW_PASSPHRASE` / `KEY_ESCROW_PASSPHRASE_FILE` set via environment or secret files, plus non-secret flags `--target-storage-root`, `--restic-repo`, `--snapshot-id`, and `--escrow-bundle`.
   - Fails closed before modifying destination if manifest, dump checksum, any file byte length/SHA-256, or any required `keyId` is missing/corrupt.
   - Restores dump + immutable files, verifies every table count, verifies actual `AES-256-GCM` decryption of **every** `party_identity` row across all key IDs, revokes all pre-restore sessions (`session` + `verification` deleted, `user.credentialVersion` incremented), and writes `restore_verification_record` (never mutates `backup-status.json`).
5. Start the matching application release in `RESTORE_MODE=true`. Verify owner fresh login + TOTP/recovery code, old session rejection, hearing dates, financial ledger/statement totals, and sample multipage PDFs.
6. Review queued/overdue jobs via `listRestoreReviewQueue` and explicitly reconcile with `reconcileRestoredJobs` (cancelling stale overdue reminders/exports with audit trail — **never** auto-replaying old notifications).
7. Lift `RESTORE_MODE` only after owner sign-off and run a fresh coordinated backup.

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
