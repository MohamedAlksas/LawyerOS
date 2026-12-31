---
status: accepted-owner-pilot-decision
date: 2026-12-30
---

# ADR 0007 — Home-hosted pilot encrypted backup replication (OCI Object Storage Always Free + Windows LAN + Cloudflare Workers Free + Google Drive)

## Decision and scope

For the **home-hosted LawOffice OS pilot**, the project owner approved replacing Cloudflare R2 offsite storage with **Oracle Cloud Infrastructure (OCI) Object Storage Always Free** (`me-jeddah-1`, Saudi Arabia West Jeddah) paired with a scheduled **Windows LAN pull**, a **Cloudflare Workers Free** cloud-side copier to **private Google Drive**, and disabled-by-default **Telegram-only** operational alerts.

This ADR applies strictly to the **home-hosted pilot** and does **not** supersede [ADR 0006](0006-oracle-cloud-cloudflare-hosting.md) for future OCI-compute-hosted production deployments. It does **not** authorize live cloud provisioning, PAYG upgrades, R2 activation, live scheduling, deployment, real client data, or `T21`. All live/cloud schedules remain disabled by default.

## Five-tier home-pilot backup architecture

1. **Home Linux server (primary live copy):** Runs the LawOffice OS application, PostgreSQL database, private immutable document storage, and local encrypted `restic` repository publisher (`ops/scripts/backup-replication/generation-publisher.mjs`).
2. **Father's Windows PC (LAN pull, every 6 hours, disabled by default):** Pulls immutable encrypted generations (`repo/` + `generations/gen-*/manifest.json` + `COMPLETE.json`) from the home Linux server over restricted, read-only SFTP. No deletion propagation and zero decryption keys stored on the pull host.
3. **OCI Object Storage Always Free (`me-jeddah-1`, daily offsite, disabled by default):** Private Standard bucket accessed via the S3-compatible API using client-side encrypted `restic` generations. **No Pay-As-You-Go (PAYG) upgrade and no OCI compute instance are required.** Always Free-only tenancy allowances:
   - **20 GB** combined object storage across Standard, Infrequent Access, and Archive tiers (80% guard ceiling: `16 GB`).
   - **50,000 API requests/month** (80% guard ceiling: `40,000/month`).
   - **10 TB/month** outbound transfer (80% guard ceiling: `8 TB/month`).
4. **Cloudflare Workers Free (cloud-side OCI → Google Drive copier, disabled by default):** Scheduled Cron Trigger Worker copying new immutable encrypted generation objects directly from OCI Object Storage to private Google Drive (no home relay and no n8n relay). Bounded by Workers Free limits: `100,000` requests/day, `10 ms` CPU/invocation, `128 MB` RAM, `50` subrequests/invocation, `5` cron triggers/account, and `1,000` KV writes/day. Streaming pass-through and cursor pagination are mandatory, and CPU feasibility must be benchmarked on the real Workers runtime before enabling live schedules.
5. **Private Google Drive (independent cloud-to-cloud daily replica, disabled by default):** Separate provider from OCI holding the append-only encrypted generation mirror under a dedicated MFA-protected Google account using least-privilege `drive.file` scope. **Tighter quota bottleneck:** personal Google Drive provides **15 GB shared storage**, which is **smaller than OCI's 20 GB Always Free allowance** (flagged explicitly by `ops/scripts/backup-replication/usage-estimator.mjs`).

**Operational alerts:** Telegram-only alerts carrying redacted status codes, target names, and opaque generation IDs — **never** client names, case numbers, credentials, tokens, or file bodies. Disabled by default.

## Pilot departure: no disconnected USB drive

This pilot deliberately omits a rotating **disconnected USB drive** (departing from the disconnected-copy requirement in [ADR 0006](0006-oracle-cloud-cloudflare-hosting.md) and [SECURITY_OPERATIONS](../SECURITY_OPERATIONS.md)).

- **Explicit risk statement — NO offline/air-gapped copy:** Two continuously connected cloud services (OCI Object Storage and Google Drive) plus a LAN-connected Windows PC do **not** constitute an offline or air-gapped copy. A coordinated compromise of credentials or network endpoints could affect connected copies simultaneously.
- **Compensating controls:**
  - Client-side `restic` encryption before objects leave the home Linux server.
  - Zero decryption keys (`RESTIC_PASSWORD`, `PARTY_IDENTITY_*`, `BETTER_AUTH_SECRET`, or escrow bundle) stored on Windows LAN pull host, OCI Object Storage, Cloudflare Worker, or Google Drive.
  - Append-only, bucket-scoped OCI IAM policy omitting `OBJECT_DELETE` and `OBJECT_OVERWRITE` for the daily writer (separate administrative identity kept offline/unused by automation).
  - Evaluation of **unlocked, time-bound OCI Retention Rules** (avoiding irreversible 14-day locked retention rules during synthetic pilot testing).
  - Dedicated MFA-protected Google account with least-privilege `drive.file` scope.
  - Restricted read-only SFTP pull from the Windows LAN host (the Windows PC pulls; the Linux server cannot push deletions to it).
  - Zero automatic delete propagation across any replica target.
- **Residual risk:** Loss of offline/air-gapped ransomware protection remains an accepted **pilot-only** residual risk. Before any transition beyond the pilot (or whenever offline assurance is required by the office owner), introduce rotating disconnected USB media.

## Invariants and key-escrow requirements

- **Immutable opaque generations:** `generations/gen-YYYYMMDDTHHMMSSZ-<8hex>/manifest.json` + `COMPLETE.json` written strictly last; zero client/matter identifiers; zero overwrites.
- **Per-target honest status ledger:** `local`, `windows_lan`, `oci_object_storage`, and `google_drive` are tracked independently (`verifiedReadData`, `lastDeliveredAt`, `lastIndependentlyRestoredAt`). Local backup success **never** marks a replica verified or restored.
- **No DPAPI-only key escrow:** The encrypted key escrow bundle (`ops/scripts/key-escrow.mjs`) and its passphrase must be independently recoverable after simultaneous loss of the Linux server and the Windows user profile (do **not** rely solely on Windows DPAPI-protected storage).
- **Cost & zero-PAYG boundary:** Zero additional monetary cost, no PAYG upgrade, no R2 activation, and no automated OCI resource reservation scripts.
- **Historical evidence preservation:** `docs/reviews/T19-submission.md` and `docs/reviews/T20-submission.md` remain unmodified historical records.
- **Cross-references:** [ADR 0006](0006-oracle-cloud-cloudflare-hosting.md), [SECURITY_OPERATIONS](../SECURITY_OPERATIONS.md), [DATA_LIFECYCLE](../DATA_LIFECYCLE.md), [backup-and-recovery.md](../../ops/runbooks/backup-and-recovery.md).
