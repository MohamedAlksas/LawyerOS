# LawOffice OS — T20 Pilot Protection Submission: Encrypted Backup Replication (OCI Object Storage Always Free)

- **Assignment:** DIWAN | T20 pilot protection | Encrypted backups with limited home bandwidth (owner-approved architecture update replacing Cloudflare R2 with **OCI Object Storage Always Free** in `me-jeddah-1`).
- **Repository / Origin:** `https://github.com/MohamedAlksas/LawyerOS.git`
- **Isolated Worktree:** `D:\Diwan-T20-Backup` (`D:\Lawyer` left untouched on `feature/t19-backup-restore` at `fd819d027ea4f4515f1d0059e1df9d4b2816f778`).
- **Branch:** `feature/t20-encrypted-backup-replication`
- **Base SHA (`origin/main`):** `1c800777756ea661f8519f27475da68b385ca47b` (PR #49 merged)
- **Implementation Checkpoint Head (pre-submission doc):** `7f4809a4ca335e7d22713e330c56e0d66be5df2b`
- **Upstream / Pushed SHA / PR URL / CI Conclusions:** _Updated in final publication commit after push and CI completion._
- **Authorization Boundary:** Pilot design and isolated implementation/testing only. **Zero** paid usage, **no** PAYG upgrade, **no** Cloudflare R2 provisioning/activation, **no** live deployment/scheduling, **no** real client data, **no** merge authorization, and **no** T21 work.

> **Important status distinction:** Owner acceptance of this pilot design is **not** production readiness, **not** approval to migrate real client data, and **not** a claim that a disconnected/offline backup copy exists.

---

## 1. Architecture Summary & Pilot Departure from Disconnected USB

Recorded canonically in [ADR 0007](../adr/0007-home-pilot-encrypted-backup-replication.md) (with surgical cross-references in `PRODUCT.md`, `docs/ARCHITECTURE.md`, `docs/DATA_LIFECYCLE.md`, `docs/PLAN_REVIEW.md`, `docs/ROADMAP.md`, `docs/SECURITY_OPERATIONS.md`, `docs/adr/0006-oracle-cloud-cloudflare-hosting.md`, and `ops/runbooks/backup-and-recovery.md` §10):

1. **Home Linux server** — original application and data (every 6h local verified `restic` backup; unchanged local verification guarantees).
2. **Father's Windows PC** — encrypted LAN pull every 6 hours via restricted read-only OpenSSH `internal-sftp -R` (pinned host key, disabled-by-default reversible Task Scheduler task, non-synced destination with least-privilege NTFS ACLs).
3. **Oracle Cloud Infrastructure (OCI) Object Storage Always Free** — encrypted incremental daily offsite backup (`me-jeddah-1`, Saudi Arabia West Jeddah, Standard private bucket, S3-compatible API with AWS4-HMAC-SHA256 SigV4, **no PAYG upgrade**, **no compute VM**).
4. **Cloudflare Workers Free** — scheduled cloud-side copier (`scheduled()` only; `fetch()` returns `404`; `workers_dev = false`; zero decryption secrets; read-only OCI Customer Secret Key) transferring completed encrypted objects directly from OCI to Google Drive with zero home/n8n relay.
5. **Private Google Drive** — independent daily encrypted cloud-to-cloud replica (dedicated MFA-protected personal Google account, minimal `drive.file` scope, private app-owned folder, independent recovery verified after wiping the OCI test bucket).
6. **Telegram-only operational alerts** — disabled by default (`TELEGRAM_ALERTS_ENABLED=false`), blocked in `RESTORE_MODE=true`, sanitized technical status and opaque IDs only.

### Explicit Pilot Departure & Residual Risk
- **No disconnected USB drive in this pilot:** Two connected cloud services plus a LAN-connected PC do **not** constitute an offline/air-gapped backup copy. Offline ransomware isolation is lost for this pilot.
- **Compensating controls:** Client-side `restic` encryption, zero decryption keys on replicas or in the Cloudflare Worker, append-only bucket-scoped OCI IAM omitting `OBJECT_DELETE` and `OBJECT_OVERWRITE`, evaluated unlocked time-bound bucket-level OCI Retention Rules (irreversible lock kept **off** without explicit approval), dedicated MFA-protected Google account with `drive.file` scope, read-only LAN SFTP pull, and zero automatic delete propagation.
- **Residual risks:** Simultaneous compromise of live host + cloud credentials or irreversible retention mistakes (mitigated by keeping locks off and maintaining non-DPAPI-only key escrow offline).
- **Historical evidence preserved:** `docs/reviews/T19-submission.md` and `docs/reviews/T20-submission.md` were **not** modified.

---

## 2. Provider Allowances, Zero-Cost Posture & Feasibility Analysis

All external/cloud operations ship **disabled by default** (`CLOUD_REPLICATION_ENABLED=false`, `TELEGRAM_ALERTS_ENABLED=false`, Worker cron commented out, Windows Task Scheduler `-Enabled:$false`, Linux systemd timers `.example`). The budget guard fails closed when tenancy tier is unverified (`OCI_TENANCY_STATUS_UNVERIFIED`), PAYG is detected (`OCI_PAYG_NOT_AUTHORIZED`), or account-wide OCI/Drive usage telemetry is missing/stale/exceeded (`BUDGET_USAGE_UNKNOWN`, `BUDGET_USAGE_STALE`, `BUDGET_DRIVE_QUOTA_EXCEEDED`).

| Provider / Component | Verified Allowance (Official Docs, 2026-12-30) | Conservative Default Guard Ceiling | Key Platform Constraint / Note |
|---|---|---|---|
| **OCI Object Storage Always Free (`me-jeddah-1`)** | 20 GB combined (Standard + IA + Archive), 50,000 API req/month, 10 TB/month outbound transfer (Always Free-only tenancy, no PAYG) | 80% minus other tenancy workloads: 16 decimal GB, 40,000 req/month, 8 TB/month egress | Retention Rules are **bucket-level only** (no prefix support); locking a rule is **permanent and irreversible** after a mandatory **14-day delay**. Dedicated IAM users (`diwan-backup-writers` / `diwan-backup-readers`) strictly separate from admin & existing Oracle instance reservation automation. |
| **Google Drive (personal My Drive)** | 15 GB shared across Gmail, Photos, and Drive | 80% of total + min 2 GB free reserve | **Tighter storage bottleneck than OCI (15 GB < 20 GB).** External OAuth apps in `Testing` publishing status expire refresh tokens after **7 days**; switch manually to `In Production` and reauthorize for durable unattended sync. |
| **Cloudflare Workers Free** | 100,000 req/day, 10 ms CPU/invocation, 128 MB RAM, 50 subrequests/invocation, 5 Cron Triggers/account, 1,000 KV writes/day | `MAX_SUBREQUESTS_PER_RUN=36` (hard cap 48), `CHUNK_SIZE_BYTES=4 MiB`, 1 KV checkpoint write/run | **Must benchmark real Workers runtime** before live activation to verify `10 ms` CPU budget per invocation. Native `r2_buckets` bindings are **not** used. |
| **Cloudflare R2** | _Not used / superseded by owner decision_ | Disabled / not provisioned | Zero R2 provisioning, credentials, or metered billing risk in this pilot. |

### Modeled Initial Seed, 30-Day Growth & Costed Periodic Full Restore Drill
From `node ops/scripts/backup-replication/usage-estimator.mjs --json` (defaults: 25 MB DB dump, 150 initial scanned PDFs × 8 pages × 350 KB, 5 new PDFs/day, 25% DB dedup ratio, 15% retry overhead, 5 Mbps upload / 20 Mbps download home WAN, retention 14d/8w/12m):

| Metric | Initial Seed | Daily Incremental | 30-Day Cumulative | Share of Allowance |
|---|---:|---:|---:|---:|
| Encrypted `restic` repo size | 0.4583 GB (29 packs) | 20.86 MB/day (2 packs) | 1.0841 GB (68 packs) | OCI: **5.42%** (20 GB) / Drive: **7.23%** (15 GB) |
| OCI API requests (cached inventory) | — | — | **647 req/mo** | **1.29%** (50,000/mo) — vs naive HEAD-all: 5,339 (10.68%) |
| OCI outbound transfer (incl. 1 drill) | — | — | 2.3308 GB/mo | **0.02%** (10 TB/mo) |
| Workers Free invocations / KV writes | 19 inv / 136 KV | 3 inv/day / 10 KV/day | 2/5 cron triggers | Within limits (CPU `10 ms` real-runtime check still required) |
| Home WAN upload (with 15% retry) | 527.1 MB (**14.1m** @ 5 Mbps) | 24.0 MB (**38.4s** @ 5 Mbps) | — | Saves **1,542.4 MB/day** vs daily full `check --read-data` + restore |
| **Monthly Full Restore Drill (1/mo)** | — | — | **1.0841 GB** download, 78 OCI API reqs, **\$0 egress** | **7.2m** @ 20 Mbps on disposable local host (\$0 cloud VM cost) |

---

## 3. Delivered Files

- **Phase 1 (Core, Recovery, Estimator & Canonical Docs):**
  - `ops/scripts/backup-replication/common.mjs`, `generation-publisher.mjs`, `reconstruct-and-restore.mjs`, `usage-estimator.mjs`
  - `docs/adr/0007-home-pilot-encrypted-backup-replication.md`
  - Surgical updates: `docs/adr/0006-oracle-cloud-cloudflare-hosting.md`, `docs/SECURITY_OPERATIONS.md`, `docs/DATA_LIFECYCLE.md`, `PRODUCT.md`, `docs/ARCHITECTURE.md`, `docs/PLAN_REVIEW.md`, `docs/ROADMAP.md`, `ops/runbooks/backup-and-recovery.md` (§10), `scripts/Build-PlanningKit.ps1`
- **Phase 2 (Transport, OCI, Windows/Linux Templates, Worker, OAuth & Alerts):**
  - `ops/scripts/backup-replication/s3-compat-client.mjs`, `oci-object-storage.mjs`, `budget-guard.mjs`, `oci-exporter.mjs`, `lan-pull.mjs`, `google-oauth-bootstrap.mjs`, `schedule-and-alerts.mjs`
  - `ops/cloudflare/oci-to-drive-worker/src/index.mjs`, `ops/cloudflare/oci-to-drive-worker/wrangler.toml.example`
  - `ops/windows/pull-encrypted-backup.ps1`, `ops/windows/register-backup-pull-task.ps1`, `ops/windows/README.md`
  - `ops/linux/backup-replication/lawoffice-backup-sftp.conf.example`, `lawoffice-local-backup.{service,timer}.example`, `lawoffice-oci-export.{service,timer}.example`
  - `ops/oci/iam-policies.example.txt`, `ops/oci/retention-strategy.example.json`
  - `package.json` (added 5 `ops:backup:*` / `ops:drill:t20-replication` scripts only; `dependencies`, `devDependencies`, and `package-lock.json` untouched)
- **Phase 3 (Test Doubles, Unit/Fault Suite, Integration Test & Stage 2 E2E Drill):**
  - `tests/helpers/backup-replication-doubles.ts`
  - `tests/unit/t20-backup-replication.test.ts` (17 tests incl. binary `restic` `config` regression, `CAIRO_SLOT_RE` cross-module test, SigV4 parity, PowerShell `-DryRun` Task XML, and real Windows NTFS `icacls` ACL check)
  - `ops/scripts/drill-t20-backup-replication.mjs`
  - `tests/integration/t20-backup-replication.test.ts`
- **Maintained Deliverables:** Regenerated `outputs/LawOffice-OS-Master-Plan.md`, `outputs/LawOffice-OS-Planning-Kit.zip`, and `outputs/Planning-Validation.json` via PowerShell 7.4 container (`Build-PlanningKit.ps1`).

---

## 4. Measured Verification Results & Real Bugs Caught

### Real Bugs Caught & Fixed During Execution
1. **Phase 1 real `restic` binary `config` bug** (caught by `drill-t20-backup-replication.mjs` on real `restic 0.17.3`): `generation-publisher.mjs` called `JSON.parse()` on the encrypted binary `restic` `config` file. Fixed by validating regular non-symlink non-empty file `<= 1 MiB` and recording SHA-256; regression test added in `tests/unit/t20-backup-replication.test.ts` and committed in `694506d`.
2. **Cross-module `CAIRO_SLOT_RE` mismatch** (caught by DevOps Checkpoint 3 review): widened `CAIRO_SLOT_RE` in `common.mjs` to accept `getCairoScheduleSlot().slotId` values (`local_6h`, `windows_lan_6h`, `oci_daily`, `drive_worker_daily`); unit regression added and committed in `78e77e9`.
3. **Drill hardening & runbook precision** (caught by DevOps Checkpoint 3 review): expanded `forbiddenSecrets` in `drill-t20-backup-replication.mjs` (incl. `ownerBackupCodes`), added explicit PII/secret scan on captured Telegram alerts, aligned `backupSetId` to `bkp.backupSetId`, updated runbook §10.1 (`Every 6 hours`) and §10.4 (bucket-level only + 14-day mandatory lock delay); committed in `78e77e9`.
4. **Stage 2 `verifyRestoredAppHttp` argument mismatch** (caught when running full Stage 2 drill after `npm run build`): wired full `sourceApp` pre-backup cookie capture, `runWorkerAndCleanupRestoreModeChecks`, `verifyRestoredAppHttp`, and `certifyRestoredEnvironment` arguments; committed in `7f4809a`.

### Full Stage 2 E2E Drill (`node ops/scripts/drill-t20-backup-replication.mjs` on `7f4809a`, exit `0`, 184.28s)
Real PostgreSQL 16.8 + real `restic 0.17.3` + local HTTP doubles (OCI S3v4, Google Drive v3/OAuth, read-only LAN HTTP, synthetic Telegram sink) + built Next.js app (`.next/release-identity.json` pinned to `78e77e9ba79a3c5a369c60344ebd2d5ace6a2618`):

| Generation | LAN Bytes / Skipped | OCI Upload Bytes / Skipped / API Reqs | Worker Drive Ticks / Bytes / Skipped | Home Relay Writes During Worker |
|---|---:|---:|---:|---:|
| Gen 1 (`gen-20261230T020533Z-dfb91a29`) | 77,403 B / 0 | 77,403 B / 0 / 9 reqs | 1 tick / 77,403 B / 0 | **0** |
| Gen 2 (`gen-20261230T020546Z-5161befb`, identical DB/files) | — / 6 skipped | 78,047 B / **6 skipped** / 6 reqs | 1 tick / 78,047 B / **6 skipped** | **0** |
| Gen 3 (`gen-20261230T020559Z-9798784a`, +1 PDF & DB change) | 80,217 B / — | 80,217 B / **10 skipped** / 6 reqs | 1 tick / 80,217 B / **10 skipped** (max 36 subreqs) | **0** |

*(Note: Gen 2 still uploads ~78 KB because every `runCoordinatedBackup` creates a new `pg_dump -Fc` with fresh header/timestamp and `backup_run`/manifest row; all 6 unchanged immutable PDF/config/key objects from Gen 1 are skipped.)*

- **Faults verified:** `competingLeaseBlocked: true`, `offlineCatchupRecovered: true`, `budgetBlockedOci: true`, `quotaFaultStatus: "QUOTA_EXCEEDED"`, `authFaultStatus: "AUTH_REVOKED"`, `driveFilesPreservedAfterFaults: true`.
- **5 Independent restores (`sourceRepoDeletedBeforeRestore: true`, `ociBucketWipedBeforeDriveRestore: true`):**
  - `windowsLanGen1` & `googleDriveGen1`: 1 hearing (`2026-10-30`), 1 PDF SHA-256 verified, 2 identities decrypted (`k2026_01` + `k2026_02`), 0 old sessions, piastres `{ feeCharge: "1500000", feePayment: "500000", reimbursableExpense: "120000", advanceReceipt: "300000" }`.
  - `windowsLanGen3`, `ociGen3`, & `googleDriveGen3` (post-OCI wipe): 2 hearings (`2026-10-30`, `2026-11-15`), 2 multipage PDFs SHA-256 verified, 2 identities decrypted, 0 old sessions, piastres `{ feeCharge: "1500000", feePayment: "750000", reimbursableExpense: "120000", advanceReceipt: "300000" }`.
- **Stage 2 app certification:** `certifiedStatus: "VERIFIED"`, `preBackupSessionRejected: { status: 401 }`, `workerBlockedVerified` (reminder/export/cleanup/backup/retention all blocked under `RESTORE_MODE=true`), `rpoGapSeconds: 13` (target `<= 86400s`), `rtoDurationSeconds: 65` (total drill `116s`, target `<= 14400s`).
- **Security & cleanup:** `driveSecretLeakViolations: 0`, `telegramAlertsCaptured: 2`, `telegramLeaksChecked: true`, `inboundPortsOpened: 0`, 0 leftover `t20-drill` Docker containers or temp dirs.

### Commands Executed & Exit Statuses
| Command | SHA | Result |
|---|---|---|
| `npm.cmd ci` | `1c80077` | Exit `0` (Prisma Client v7.10.1 generated) |
| `npm.cmd run lint` | `7f4809a` | Exit `0` (0 errors, 4 pre-existing unrelated warnings) |
| `npm.cmd run typecheck` | `7f4809a` | Exit `0` (0 errors) |
| `npm.cmd run test` (with CI synthetic env) | `78e77e9` | Exit `0` — **68/68 files, 977 passed / 3 skipped (980)** |
| `npx.cmd vitest run tests/unit/t20-backup-replication.test.ts` | `78e77e9` | Exit `0` — **17/17 passed** |
| `npm.cmd run build` (`NODE_ENV=production`) | `78e77e9` | Exit `0` (`.next/release-identity.json` pinned) |
| `npx.cmd vitest run tests/integration/t20-backup-replication.test.ts` | `694506d` | Exit `0` — **1/1 passed** (108.32s) |
| `node ops/scripts/drill-t20-backup-replication.mjs --out %TEMP%\t20-drill-stage2.json` | `7f4809a` | Exit `0` — **`VERIFIED`** (184.28s) |
| `node ops/scripts/backup-replication/usage-estimator.mjs --json` | `7f4809a` | Exit `0` |
| `Validate-AntigravityKit.ps1` / `Validate-AgencyAgentRouting.ps1 -VerifyInstalled` / `Update-AgencyAgentPrompts.ps1` / `Build-TaskPromptIndex.ps1` / `Build-PlanningKit.ps1` (pwsh 7.4 container) | `7f4809a` | Exit `0` (23 task cards, 7 skills, 305 links checked, 0 broken) |

---

## 5. Evidence Matrix: Emulated vs Provider-Tested vs Live

| Scope | Status | Notes |
|---|---|---|
| Local generation protocol, real `restic 0.17.3`, real PostgreSQL 16.8, Stage 2 restored app, Windows NTFS `icacls` ACL & Task XML dry-run | **TESTED (local synthetic)** | Passed with exit `0` as recorded above |
| OCI S3v4 SigV4 parity, IAM writer/reader separation, retention `409`, Drive resumable `308`/`410`/`401`/`403`, Telegram sink, LAN HTTP range resume | **EMULATED (loopback HTTP doubles)** | Does not prove live provider behavior |
| Real OCI Object Storage Always Free bucket (`me-jeddah-1`), real IAM policies, real unlocked retention rule | **`NOT RUN`** | Requires owner provisioning & usage verification |
| Real Cloudflare Workers Free runtime (`10 ms` CPU benchmark, KV checkpoint, Cron Triggers) | **`NOT RUN`** | Must benchmark on real Workers Free before activation |
| Real Google Drive personal account OAuth (`drive.file`, 7-day Testing vs Production consent) & upload | **`NOT RUN`** | Requires owner Google account & local bootstrap |
| Real Father's Windows PC OpenSSH SFTP pull & live Task Scheduler registration | **`NOT RUN`** | Dev PC must not be assumed to be the father's PC |
| Real Telegram bot alert delivery | **`NOT RUN`** | Owner deferred Telegram setup; adapter disabled by default |
| Disconnected/offline USB backup rotation | **DEPARTED (not present in pilot)** | Recorded in ADR 0007; no offline copy claimed |
| Real client data migration / T21 / production deployment | **`NOT RUN` / NOT AUTHORIZED** | Stopped pending owner review |

---

## 6. Skills Loaded

- `D:\Lawyer\.agents\skills\lawoffice-delivery\SKILL.md` — delivery boundaries, worktree isolation, submission format, and stop-for-owner-review gate.
- `D:\Lawyer\.agents\skills\lawoffice-security-operations\SKILL.md` — private files, `RESTORE_MODE`, backup/key-escrow invariants, and fail-closed verification.
- `D:\Lawyer\.agents\skills\lawoffice-testing\SKILL.md` — real PostgreSQL + real `restic` behavioral verification, fault cases, and honest `NOT RUN` reporting.

---

## 7. Agency Agent Evidence

All three required specialists ran in distinct native Antigravity sessions with canonical definitions under `.agents/agents/` (`model: inherit`, no nested agents, no persona fallback).

| Role / Profile | Native Conversation ID | Canonical Definition Path | Loaded Profile Path / Name / SHA-256 / Drift | Owned / Examined Paths | Inspected SHA | Result & Evidence |
|---|---|---|---|---|---|---|
| Lead: `agency-database-reliability-engineer` | `7f1eb0af-3ad2-4d10-be49-188400bb5c45` | `.agents/agents/agency-database-reliability-engineer.md` | `.agents/skills/engineering-database-reliability-engineer/SKILL.md` / `agency-database-reliability-engineer` / `c17d3c559d25049697f19a76852661d531430a900208b4a5aefcdd2d9944547e` / `NO_DRIFT` | Phase 1: `common.mjs`, `generation-publisher.mjs`, `reconstruct-and-restore.mjs`, `usage-estimator.mjs`, ADR 0007, canonical docs, runbook §10, `Build-PlanningKit.ps1`; fixes (`config` binary check, `CAIRO_SLOT_RE`, runbook §10); final Lead sign-off | `1c80077` → `53c9a39` → `78e77e9` → `7f4809a` | Preflight `PREFLIGHT_OK`; Phase 1 + 2 fixes verified (`node --check`, `eslint` exit `0`, smoke tests); final read-only sign-off confirming invariants, untouched T19/T20 submissions, and `NOT RUN` disclosures |
| Support / Phase 2: `agency-devops-automator` | `b90fbc07-6dc4-43fe-a43a-10cfd798ed15` | `.agents/agents/agency-devops-automator.md` | `.agents/skills/engineering-devops-automator/SKILL.md` / `agency-devops-automator` / `90538c1e472410eeb408b3ab99accfa3aa6ff723f4af2cb2bcb0bb59f98e209e` / `NO_DRIFT` | Phase 2: `s3-compat-client.mjs`, `oci-object-storage.mjs`, `budget-guard.mjs`, `oci-exporter.mjs`, `lan-pull.mjs`, `google-oauth-bootstrap.mjs`, `schedule-and-alerts.mjs`, `ops/windows/*`, `ops/linux/*`, `ops/oci/*`, `ops/cloudflare/oci-to-drive-worker/*`, `package.json` scripts; read-only review of Phase 1 & Phase 3 | `53c9a39` → `72029d2` → `694506d` → `78e77e9` | Preflight `PREFLIGHT_OK`; Phase 2 verified (`eslint`, SigV4 Node/WebCrypto parity, Task XML `-DryRun` exit `0`); Checkpoint 3 review found 1 Medium + 3 Low items; Checkpoint 4 re-verification **PASS (0 open findings)** |
| Support / Phase 3: `agency-test-automation-engineer` | `aaaafd9b-8b17-4309-8ada-651c44fea873` | `.agents/agents/agency-test-automation-engineer.md` | `.agents/skills/testing-test-automation-engineer/SKILL.md` / `agency-test-automation-engineer` / `af5a9b7ef8ecedf45988ae39ee169050b036037466a4d7fc4bf476fad847cab4` / `NO_DRIFT` | Phase 3: `tests/helpers/backup-replication-doubles.ts`, `tests/unit/t20-backup-replication.test.ts`, `ops/scripts/drill-t20-backup-replication.mjs`, `tests/integration/t20-backup-replication.test.ts` | `72029d2` → `694506d` → `78e77e9` → `7f4809a` | Preflight `PREFLIGHT_OK`; caught real `restic` binary `config` bug; unit 17/17 exit `0`; integration 1/1 exit `0`; Stage 2 drill `VERIFIED` exit `0` (184.28s, 0 leaks, 0 leftover containers/temp dirs) |

---

## 8. Grouped Owner Manual Setup Checklist (Do NOT Send Secrets in Chat)

1. **Oracle Cloud Always Free (`me-jeddah-1`, no PAYG upgrade):**
   - Confirm tenancy status is **Always Free-only** (not PAYG) and check current combined Object Storage (`20 GB`) and monthly API request (`50,000/mo`) consumption from other workloads.
   - Create one private Standard bucket dedicated to DIWAN encrypted backups.
   - Create two **new** dedicated least-privilege IAM users/groups + Customer Secret Keys (`diwan-backup-writers` and `diwan-backup-readers`) using `ops/oci/iam-policies.example.txt`. **Never** reuse admin credentials or the existing Oracle instance reservation automation.
   - Optionally evaluate an **unlocked** time-bound bucket-level Retention Rule (`ops/oci/retention-strategy.example.json`, `locked: false`). Do **not** enable irreversible locking without explicit review of the 14-day delay and 20 GB Always Free ceiling.
2. **Dedicated Private Google Account & OAuth:**
   - Create/use a dedicated Google account with MFA; check actual remaining storage on the shared `15 GB` quota (tighter bottleneck than OCI's 20 GB).
   - Configure OAuth consent (`drive.file` scope only; review `Testing` 7-day refresh-token expiry vs `In Production` publishing status manually).
   - Run `npm run ops:backup:oauth-bootstrap` locally on an owner-controlled machine and store the encrypted token bundle safely (do not rely on DPAPI alone).
3. **Cloudflare Workers Free (`oci-to-drive-worker`):**
   - Confirm free Workers & KV capacity (cron trigger count `<= 5/account`, KV writes `<= 1,000/day`).
   - Provision KV namespace, configure `wrangler.toml` (keeping `workers_dev = false` and zero routes), upload read-only OCI Customer Secret Key + Google OAuth secrets via `wrangler secret put`, and benchmark real `10 ms` CPU usage on synthetic data **before** uncommenting the cron trigger.
4. **Father's Windows PC (restricted LAN pull):**
   - Configure restricted read-only OpenSSH `internal-sftp -R` on the Linux server (`ops/linux/backup-replication/lawoffice-backup-sftp.conf.example`) and pin its SSH host key in `known_hosts`.
   - Choose a non-synced local destination folder (never OneDrive/Google Drive/Dropbox), apply `Set-BackupDestinationAcl`, and register the task disabled first via `ops/windows/register-backup-pull-task.ps1`; enable only after one successful manual synthetic pull.
5. **Independent Key Escrow & Optional Telegram Alerts:**
   - Keep the encrypted key-escrow bundle and passphrase in two separate locations independent of both the Linux server and the Windows profile (no DPAPI-only dependency).
   - Telegram alerts remain deferred/disabled; when ready, configure a dedicated bot token/chat ID outside existing n8n webhooks and verify with synthetic test status only.

### Rollback Steps
- **Windows task:** Run `ops/windows/register-backup-pull-task.ps1 -Uninstall` (leaves already-pulled encrypted snapshots intact).
- **Linux timers:** `systemctl disable --now lawoffice-oci-export.timer` (or `lawoffice-local-backup.timer`).
- **Cloudflare Worker:** Comment out/remove cron trigger or delete the `lawoffice-oci-to-drive` Worker (leaves Drive & OCI encrypted backups untouched).
- **OCI bucket / credentials:** Revoke the dedicated `diwan-backup-writers` / `diwan-backup-readers` Customer Secret Keys in IAM (never affects admin or reservation automation).
- **Code rollback:** Revert this PR's merge commit — zero database schema migrations were added by this assignment.

---

## 9. Round 1 Remediation (Findings `R1-01` through `R1-06` on Draft PR #50)

- **Reviewed Reference SHA:** `145e53fd43f65d3eaaa3645d38408f3cea1adbae`
- **Round 1 Checkpoints:**
  - `21d88750617302a159af2d93848f57c1c4758f70` — Phase R1-A (`common.mjs`, `run-local-backup-and-publish.mjs`, `drive-recovery-adapter.mjs`, `reconstruct-and-restore.mjs`, `usage-estimator.mjs`, `ops/runbooks/backup-and-recovery.md` §10)
  - `b0e151664fa8592f02eace0b41398b49c6336ed5` — Phase R1-B (`s3-compat-client.mjs`, `budget-guard.mjs`, `oci-exporter.mjs`, `ops/linux/backup-replication/*.example`, `ops/cloudflare/oci-to-drive-worker/*`, `schedule-and-alerts.mjs`, `package.json` scripts)
  - `37fb50163f6610f8becd5b7f2501c7f950771341` — Phase R1-C (`tests/helpers/backup-replication-doubles.ts`, `tests/unit/t20-backup-replication.test.ts`, `ops/scripts/drill-t20-backup-replication.mjs`, `tests/integration/t20-backup-replication.test.ts`)
  - `32dace995b89332c9f676f1cb79120b1807ad029` — Phase R1-D (review follow-ups: `DRIVE_FOLDER_ID_RE` validation in `drive-recovery-adapter.mjs`, idle-recheck-before-OAuth + `doneSet` sync in Worker `index.mjs`)

### Before / After Finding Matrix

| ID | Severity | Before-Fix Reproduced Failure (`145e53f`) | Root Cause & Fix | Regression Coverage & After-Fix Measurement | Verdict |
|---|---|---|---|---|---|
| **R1-01** | Critical | Warm-cache export skipped deleted pack `repo/data/bf/bfa5a24f...` on both 1-pack (`skipped=5, uploaded=1`) and 12-pack (`skipped=16, uploaded=1`), returned `ok: true`, and published Gen B `COMPLETE.json` with pack absent. | Cache was trusted without live listing. Now always executes live paginated `ListObjectsV2(prefix='repo/')` (with loop/truncation detection), validates single-part lowercase MD5 `ETag`, repairs absent packs via create-only `PUT` with `x-amz-meta-sha256`/`size`/optional HMAC `integrity-sig`, `HeadObject`-checks uncached objects, verifies `412` conflicts strictly, preserves `lastKnownGoodGenerationId`/`lastDeliveredAt` on `INTEGRITY_BLOCKED`, and reconciles exact LIST/HEAD/GET/PUT costs in the budget ledger. | `R1-01` unit suite (3 tests: 1-pack repair, 12-pack repair, same-size wrong content / truncated list / bad HEAD meta / `412` metadata conflict / `403`/`409` fail-closed). Missing packs repaired & Gen B reconstructs; tampered pack blocks with zero `COMPLETE.json`. | **FIXED** |
| **R1-02** | High | Exact `ExecStart` from `lawoffice-local-backup.service.example` exited `1` (`INVALID_GENERATION_MANIFEST: backupSetId is required`); both systemd units lacked `ReadWritePaths` under `ProtectSystem=strict`. | Bare `generation-publisher.mjs` lacked fresh backup handoff. Added coordinated `run-local-backup-and-publish.mjs` (`npm run ops:backup:local-and-publish`) running `runCoordinatedBackup` (`verifyReadData: true`) + strict metadata validation + DST-safe `cairoScheduleSlot` + `previousGenerationId` chaining + `O_EXCL` lockfile + `RESTORE_MODE` guard + `--skip-read-data` rejection. Updated both systemd units with `ReadWritePaths`, `ReadOnlyPaths`, `ProtectHome=true`, `TimeoutStartSec=900`, and ordering. | `R1-02` unit suite (2 tests) + live execution of `runLocalBackupAndPublish` for Gen 2 inside `drill-t20-backup-replication.mjs` (`cairoScheduleSlot: "2026-12-30#local_6h#slot-00"`, `verifiedReadData: true`). Note: `systemd-analyze` is `NO_SYSTEMD_ANALYZE` in local container; unit syntax/paths verified by automated contract tests (`NOT RUN` with host `systemd`). | **FIXED** |
| **R1-03** | High | 12 × 32 KiB packs + 4 meta needed 3 invocations (`IN_PROGRESS`, `IN_PROGRESS`, `COMPLETE`: 36/35/7 subreqs) vs 1×/day cron (`0 1 * * *` = 3 days). | Single daily cron lacked continuation ticks. Updated disabled-by-default `wrangler.toml.example` to `# crons = ["*/5 0-3 * * *", "15 4-23 * * *"]` (48 primary ticks in Cairo `03:00–05:59` year-round + 20 catch-up ticks), added `NOOP_IDLE` fast path (`0` OCI/Drive calls, `0` KV writes), idle-recheck-before-OAuth, `pendingGenerationId` + starvation cap, `doneSet` sync on `catch`, and updated `usage-estimator.mjs` (`seedElapsedMinutesAt5MinTicks: 95`, `dailyElapsedMinutesAt5MinTicks: 15`). | `R1-03` wall-clock cron simulation (12-pack, 1 MiB multi-chunk `308`, winter/summer Cairo DST, `NOOP_IDLE`, newer gen mid-transfer, window-exceeding warning). All passed inside primary window with fresh Worker invocations & KV-only state. | **FIXED** |
| **R1-04** | High | `drill-t20-backup-replication.mjs` passed `drive.createAdapter()` (emulator memory backdoor); no production HTTP Drive recovery adapter or CLI existed. | Added `drive-recovery-adapter.mjs` (`npm run ops:backup:restore:drive`) using OAuth `drive.file` scope (encrypted scrypt+AES-256-GCM token bundle or env/`*_FILE`), `verifyRootFolder()` ownership/non-trashed check, paginated `files.list` with parent/trashed/safe-path checks, duplicate conflict/ambiguity rejection, `redirect: 'manual'` (never forwarding `Authorization` cross-origin), single `401` refresh, bounded retries, size + `sha256Checksum` + `diwanSha256` verification, and read-only `RESTORE_MODE=true` support. Removed `drive.createAdapter()` from drill & integration test; OCI server is explicitly closed (`await oci.close()`) before Drive restores. | `R1-04` unit suite + Stage 2 drill (`ociClosedBeforeDriveRestore: true`, `driveAdapterType: "http_production_adapter"`, Gen 1 & Gen 3 independently restored over HTTP with `restic check --read-data` + clean DB/storage restore). | **FIXED** |
| **R1-05** | Medium | Replaying unchanged generation grew Drive files `7 -> 9 -> 11` (1-pack) and `18 -> 20 -> 22` (12-pack) while reporting `uploadedObjects: 0`. | `manifest.json` and `COMPLETE.json` bypassed Drive deduplication. Worker now runs paginated `findAllDriveObjectsByRepoPath` for `repo/*`, `manifest.json`, and `COMPLETE.json`, validates all matching records (failing closed with `DRIVE_METADATA_CONFLICT` / `DRIVE_IMMUTABLE_CONFLICT` without deleting duplicates), and skips identical objects with `0` create requests and `0` uploaded bytes. | `R1-05` unit suite (1-pack & 12-pack: normal replay, cleared KV, partial crashes, conflict block) + Stage 2 drill `workerReplay`: `{ status: "COMPLETE", replayNoop: true, driveCreateRequests: 0, driveBytesUploaded: 0, filesAdded: 0 }`. | **FIXED** |
| **R1-06** | Medium | Cold-cache disabled export (`cloudReplicationEnabled: false`) made `1` live `ListObjectsV2` OCI request before throwing `CLOUD_REPLICATION_DISABLED`. | `bootstrapRemoteInventory` ran before `evaluateCloudBudgetGuard`. Added zero-I/O `evaluateCloudPreflightGuard` + two-phase discovery/transfer reservation in `budget-guard.mjs`, running **before** `s3Client` creation in `oci-exporter.mjs`. Added fail-closed `WORKER_SYNC_ENABLED !== 'true'` guard (`WORKER_SYNC_DISABLED`, `0` calls) in Worker `index.mjs` & `wrangler.toml.example`. | `R1-06` unit suite (`oci.requestLog.length === 0` across disabled cold/warm cache, unverified tenancy, PAYG, missing/stale usage, corrupt ledger, `RESTORE_MODE=true`, discovery exhaustion, disabled Worker) + Stage 2 drill `disabledOciPreflightRequests: 0`. | **FIXED** |

### Round 1 Verification Totals (Checkpoint R1-D `32dace995b89332c9f676f1cb79120b1807ad029`)

| Command | Result |
|---|---|
| `npm.cmd run lint` | Exit `0` (0 errors, 4 pre-existing unrelated warnings) |
| `npm.cmd run typecheck` | Exit `0` (0 errors) |
| `npm.cmd run test` (CI synthetic env) | Exit `0` — **68/68 files, 987 passed / 3 skipped (990)** |
| `npx.cmd vitest run tests/unit/t20-backup-replication.test.ts` | Exit `0` — **27/27 passed** (`13.98s`) |
| `npm.cmd run build` (`NODE_ENV=production`) | Exit `0` (`.next/release-identity.json` pinned to `32dace9`) |
| `npm.cmd run ops:drill:t19` | Exit `0` — **`VERIFIED`**, RPO `14s`, RTO `44s`, downtime `2,587 ms` |
| `node ops/scripts/drill-t20-backup-replication.mjs` (Stage 2) | Exit `0` — **`VERIFIED`** (`131.76s`), RPO `7s` (Stage 2 `8s`), RTO `88s` (Stage 2 `47s`), `ociClosedBeforeDriveRestore: true`, `workerReplay` (`+0` files / `0` bytes), `disabledOciPreflightRequests: 0`, `0` leaks, `0` inbound ports |
| `npx.cmd vitest run tests/integration/t20-backup-replication.test.ts` | Exit `0` — **1/1 passed** (`84.49s`) |
| `node ops/scripts/backup-replication/usage-estimator.mjs --json` | Exit `0` — 30d OCI storage `1.0841 GB` (`5.42%`), cached API `820` (`1.64%`), naive HEAD-all `5,512` (`11.02%`), Drive `7.23%` (tighter bottleneck), Workers `19` seed / `3` steady ticks/day |
| `ops/windows/register-backup-pull-task.ps1 -DryRun` | Exit `0` (`enabled=False`) |
| Docker Linux `systemd-analyze` probe | `NO_SYSTEMD_ANALYZE` in `mcr.microsoft.com/powershell:7.4-ubuntu-22.04`; host systemd untouched (`NOT RUN`) |

### Round 1 Native Agency Review Evidence

| Role / Conversation ID | Reviewed SHA | Verdict & Notes |
|---|---|---|
| Lead: `agency-database-reliability-engineer` (`7f1eb0af-3ad2-4d10-be49-188400bb5c45`) | `37fb501` → `32dace9` | **PASS** — identified 2 non-blocking Worker efficiency items (idle recheck before OAuth, `doneSet` sync in `catch`), both fixed in `32dace9`; applied `DRIVE_FOLDER_ID_RE` guard |
| Support: `agency-devops-automator` (`b90fbc07-6dc4-43fe-a43a-10cfd798ed15`) | `37fb501` → `32dace9` | **PASS (no blocking findings)** — identified 2 Low defense-in-depth notes (`DRIVE_FOLDER_ID_RE` fixed in `32dace9`; same-origin redirect `401` retry noted as non-blocking) |
| Support: `agency-test-automation-engineer` (`aaaafd9b-8b17-4309-8ada-651c44fea873`) | `145e53f` → `37fb501` | Before-fix reproduction confirmed all 6 findings; Phase R1-C regressions (27/27 unit, 1/1 integration, Stage 2 drill `VERIFIED`) all green |

### Recovering Without the Home Server or OCI & Running a Later Authorized Synthetic Pilot
- **Recovery without home server or OCI:** On a clean isolated machine with `RESTORE_MODE=true`, decrypt your offline key-escrow bundle and Google OAuth token bundle (same OAuth client ID with `drive.file` scope that created the Worker's backup files), then run `npm run ops:backup:restore:drive` targeting an empty disposable PostgreSQL database and empty storage directory. It validates root folder ownership, downloads objects via `alt=media` with byte/SHA-256 verification, runs `restic check --read-data`, restores via `runCleanRestore`, and blocks writes/notifications until reviewed.
- **Still disabled by default:** `CLOUD_REPLICATION_ENABLED=false`, `WORKER_SYNC_ENABLED=false`, `TELEGRAM_ALERTS_ENABLED=false`, Worker cron triggers commented out, Windows Task Scheduler `-Enabled:$false`, Linux systemd timers disabled, OCI retention rules unlocked (`locked: false`).
- **Later owner-authorized synthetic pilot:** Verify OCI tenancy is Always Free-only (`me-jeddah-1`), create dedicated writer/reader IAM users & Customer Secret Keys (never admin or reservation automation), create a dedicated MFA-protected Google account & OAuth app (`drive.file`), upload Worker secrets + benchmark `10 ms` CPU on real Workers Free with synthetic data only, then enable a bounded synthetic cycle before ever considering real client data.

---

## 10. Round 2 Remediation (Findings `R2-01` through `R2-06` on Draft PR #50)

- **Reviewed Reference SHA:** `2b0607ae33a70d87dbfdf724a82c90bc4852a499` (base `1c800777756ea661f8519f27475da68b385ca47b`)
- **Round 2 Checkpoints:**
  - `e2bd29cb51ce46dc1b723856cff635fb999d3671` — Integrated Phase R2-A (Lead), Phase R2-B (DevOps), and Phase R2-C (Test Automation) fixes & 39 unit tests
  - `c043f02f881518b8b1bbb6244325b097925c7f00` — Phase R2-E reconciliation fixes from independent cross-reviews (Lead + DevOps)

### Before / After Finding Matrix

| ID | Severity | Before-Fix Reproduced Failure (`2b0607a`) | Root Cause & Fix | Regression Coverage & After-Fix Measurement | Verdict |
|---|---|---|---|---|---|
| **R2-01** | Critical | **Case A:** 12-pack (32 KiB) transfer resumed after deleting 1 already-copied pack returned `["IN_PROGRESS","IN_PROGRESS","COMPLETE"]` with `17/18` Drive files & `COMPLETE.json` present. **Case B:** Post-`COMPLETE` 1-pack with 1 deleted pack + `+31m` clock returned `COMPLETE` with `6/7` files & `0` Drive requests. | Saved hints (`completedKeys`, `metadataUploaded`, unchanged OCI gen ID) bypassed real Drive verification. Worker now runs a resumable paginated `VERIFYING` pass (`verifyPageToken`, `verifiedPaths`, persisted `verifySeenTokens` cycle guard) validating `!trashed`, parent folder, path, size, and required 64-hex `sha256Checksum` before writing `COMPLETE.json` and during post-`COMPLETE` drift checks (`DRIFT_CHECK_INTERVAL_MS`). Missing objects transition back to `COPYING` to repair from verified OCI bytes; corrupt/absent-checksum objects transition to `DEGRADED` / `INTEGRITY_BLOCKED` with exponential cooldown, preserving `lastKnownGoodGenerationId` & prior `lastVerifiedAtUtc` without deleting history. `NOOP_IDLE` makes `0` OCI/Drive calls and never refreshes `lastVerifiedAtUtc`. | `R2-01` unit suite (Case A 12-pack repairs to **18/18** & restores over HTTP after `oci.close()`; Case B repairs to **7/7**; missing manifest/`COMPLETE.json` with `pageSizeCap=2`; same-size corruption & absent `sha256Checksum` fail closed) + Stage 2 drill `driveDriftRepair`: `{ repairedObjects: 1, restoredFileCount: 20, matchesBeforeCount: true }`. | **FIXED** |
| **R2-02** | High | Two simultaneous `runOciToDriveSync` calls on empty shared KV + 1-pack destination both returned `COMPLETE`, creating **14 Drive files** for 7 unique paths (7 duplicates). | Eventually consistent KV `get`/`put` cannot enforce exclusive ownership. Added SQLite-backed Cloudflare Durable Object `class BackupSyncCoordinator` (`sync_coordinator_state` single row, monotonic `fencing_epoch`, unique `lease_token`, `assertLease`/`saveCheckpoint`/`releaseLease` fencing) + `createInMemorySyncCoordinator` for tests. Worker fails closed (`MISSING_SYNC_COORDINATOR`, `0` outbound calls) if neither `deps.coordinator` nor `env.SYNC_COORDINATOR` is supplied; removed `createMemoryKv` fallback. Added `reconcileUncertainCreate()` for dropped responses & delayed Drive listing visibility. Updated `wrangler.toml.example` to commented SQLite DO binding (`new_sqlite_classes`, still disabled by default). | `R2-02` unit suite (4 tests: 1-pack & 12-pack barrier overlap -> **exact 7 & 18 files**, `0` duplicates; `MISSING_SYNC_COORDINATOR`; expired lease rejects stale `saveCheckpoint`/`releaseLease` with `STALE_LEASE_OWNER`; dropped create + delayed listing visibility reconciles cleanly) + Stage 2 drill `workerOverlap`: `{ blockedCount: 1, statuses: ["IN_PROGRESS","BLOCKED"] }`. | **FIXED** |
| **R2-03** | High | 12-pack `IN_PROGRESS` checkpoint with injected `generationAttempts = 50` and newer Gen B on OCI returned `GENERATION_ATTEMPTS_EXCEEDED` on 3 consecutive ticks; `genBDiscovered: false`. | Exhaustion short-circuited before discovering newer generations and conflated healthy progress ticks with failures. Separated `progressTicks` (resets `consecutiveFailures = 0`) from `consecutiveFailures`/`totalFailures`/`generationAttempts` (now incremented once per active `IN_PROGRESS` tick), persisted bounded `failedGenerations[]` (cap 20), added exponential cooldown (`COOLDOWN` → `EXHAUSTED_WAIT_NEWER`) and persistent cooldown/alert suppression for `AUTH_REVOKED` & `DEGRADED`. Always polls OCI for newer valid generation before cooling down or exhausting and switches immediately when `latestId > generationId`. | `R2-03` unit suite: injected `generationAttempts=50` discovers & completes newer Gen B without manual wipe; transient `503` outage enters bounded cooldown (`<= 2` alerts) and recovers partial progress for Gen C. | **FIXED** |
| **R2-04** | High | `lawoffice-local-backup.service.example` omitted `--lease-file`, resolving default lease to `/var/backups/lawoffice/.replication-lease.lock` (outside `ReadWritePaths`); read-only Linux Docker proof returned `EROFS: Read-only file system`. | Default lease resolved to parent of `restic-repo`. Added explicit `--lease-file /var/lib/lawoffice/ops/.replication-lease.lock` and `--lock-file /var/lib/lawoffice/ops/.local-backup-publish.lock` (plus `REPLICATION_LEASE_FILE`, `CacheDirectory=lawoffice-backup`, `CacheDirectoryMode=0750`, `RESTIC_CACHE_DIR`, `XDG_CACHE_HOME`, `TMPDIR=/tmp`) under preserved `ProtectSystem=strict`/`ProtectHome=true`/`PrivateTmp=true`/`NoNewPrivileges=true`/`User=lawoffice-backup`. Extracted `acquireGenerationFileLeaseSync` in `generation-publisher.mjs` and wired optional `leaseFilePath`/`env.REPLICATION_LEASE_FILE` into synchronous `run-retention.mjs`. `run-local-backup-and-publish.mjs` rejects identical lock & lease paths (`INVALID_LOCK_LEASE_CONFIG`). | `R2-04` unit suite (2 tests: parsed unit directives + lock/lease rejection + `runRetentionPolicy` `GENERATION_LEASE_HELD`) + **real read-only-root Linux Docker sandbox** (`lawoffice-os/runtime:rel-0.1.0-1c800777756e`, `--read-only --tmpfs /tmp --user 10001:10001`, real PostgreSQL 16.8 with 55/55 migrations, real `restic 0.17.3` repo): confirmed `EROFS` on `/var/backups/lawoffice/.replication-lease.lock`, storage, and `/opt/lawoffice`; happy path, competing lease/lock blocks, failure cleanup, and CLI guards all `PASS` with `0` leftovers. `systemd-analyze` / live host `systemd` = `NOT RUN` (unavailable in local containers / Windows host). | **FIXED** |
| **R2-05** | High | 1-pack OCI export with wrapped `putObject` returning `etag: null` after deleting the pack returned `ok: true` and wrote `COMPLETE.json` with `targetPackPresent: false`. | Local MD5 digest was substituted when provider ETag was missing, and `oci-exporter.mjs` called `getObject` (requiring `OBJECT_READ`). Removed `OBJECT_READ` from `diwan-backup-writers` in `ops/oci/iam-policies.example.txt` (`OBJECT_CREATE` + `OBJECT_INSPECT` ONLY), sent `Content-MD5` on `PUT`, removed local MD5 fallback and all `getObject` calls from `oci-exporter.mjs`, attached `x-amz-meta-sha256`/`size`/optional HMAC `integrity-sig` to every `PUT` (incl. `manifest.json` & `COMPLETE.json`), and added `verifyUploadedObjectReceipt()` (`HEAD`-verifying missing/malformed ETags, `412`, and uncertain network errors; `404` -> `REMOTE_UPLOAD_UNVERIFIED`/`REMOTE_MARKER_UNVERIFIED`, `403` -> `REMOTE_VERIFICATION_FORBIDDEN`). Per R2-E review fix, `PUT`-only receipts record `metaSha256Verified: false, hmacVerified: false` so the next run `HEAD`-verifies metadata before cache-skipping. `common.mjs` preserves `lastKnownGoodGenerationId`, `lastDeliveredAt`, and `lastIndependentlyRestoredAt` on `INTEGRITY_BLOCKED`. | `R2-05` unit suite (0 writer non-list `GET`s, missing ETag + lost pack -> `REMOTE_UPLOAD_UNVERIFIED` with no `COMPLETE.json`, missing ETag + intact pack -> `HEAD`-verified with `0` `GET`s, multipart ETag + `HEAD 403` -> `REMOTE_VERIFICATION_FORBIDDEN`) + Stage 2 drill `ociWriterNoObjectRead: true` + `gen2.ociHeadVerified: 6` → `gen3.ociSkippedImmutable: 6`. | **FIXED** |
| **R2-06** | Medium | 12-pack OCI fixture with `maxKeys=1` and `ociApiRequestsUsed=39987` (`13` remaining under `40,000` ceiling) made **16 wire requests** (`40,003`) before throwing `BUDGET_OCI_API_EXCEEDED`. | Multi-page `ListObjectsV2` discovery lacked per-request pre-dispatch budget enforcement. Added `withBudgetLedgerLock` (`O_EXCL` lockfile + PID/stale check + owner-fenced unlink), `consumeBudgetIncrement` (locked pre-dispatch check counting `otherPending` and retaining stale `PENDING` reservations until snapshot passes `expiresAtUtc`), `createInMemoryRunBudgetGuard` (for ledger-less callers), and `beforeRequest` hook in `s3-compat-client.mjs` (plus `wrapInjectedS3Client` with `ArrayBuffer.isView` byte calculation & per-key `chargedPutKeys` dedup on retries). Blocks before dispatching request #14! | `R2-06` unit suite (`0` remaining capacity -> `0` wire requests; `13` remaining with `maxKeys=1` -> stops strictly at **13 requests**, **0 request #14**, ledger `actualApiRequests === 13`; concurrent `reserveBudget` calls preserve all reservations). | **FIXED** |

### Updated Verification Totals (Round 2 Reconciled Revision `c043f02f881518b8b1bbb6244325b097925c7f00` + Integration Assertion Fix)

| Command | Result |
|---|---|
| `npm.cmd run lint` | Exit `0` (0 errors, 4 pre-existing unrelated warnings) |
| `npm.cmd run typecheck` | Exit `0` (0 errors) |
| `npx.cmd vitest run tests/unit/t20-backup-replication.test.ts` | Exit `0` — **39/39 passed** (`34.38s`) |
| `npm.cmd run test -- --maxWorkers=2` (CI synthetic env) | Exit `0` — **68/68 files, 999 passed / 3 skipped (1002)** (`603.45s`) |
| `npm.cmd run build` (`NODE_ENV=production`) | Exit `0` (`.next/release-identity.json` pinned to `c043f02f881518b8b1bbb6244325b097925c7f00`) |
| `npm.cmd run ops:drill:t19` | Exit `0` — **`VERIFIED`**, RPO `72s`, RTO `73s`, downtime `29,638 ms`, script `12s` |
| `node ops/scripts/drill-t20-backup-replication.mjs --with-app-verify` | Exit `0` — **`VERIFIED`** (`227.35s`), `stage2AppVerify.executed: true`, `certifiedStatus: "VERIFIED"`, `preBackupSessionRejected: 401`, RPO `10s`, Stage 2 RTO `83s` (overall `160s`), `ociClosedBeforeDriveRestore: true`, `driveAdapterType: "http_production_adapter"`, `workerOverlap.blockedCount: 1`, `driveDriftRepair`: `{ repairedObjects: 1, restoredFileCount: 20, matchesBeforeCount: true }`, `workerReplay`: `{ replayNoop: true, driveCreateRequests: 0, driveBytesUploaded: 0, filesAdded: 0 }`, `ociWriterNoObjectRead: true`, `disabledOciPreflightRequests: 0`, `driveSecretLeakViolations: 0`, `telegramAlertsCaptured: 2`, `inboundPortsOpened: 0` |
| `npx.cmd vitest run tests/integration/t20-backup-replication.test.ts` | Exit `0` — **1/1 passed** (`149.78s`; updated Gen 2 assertion to `ociHeadVerified > 0` & `ociSkippedImmutable === 0` after R2-E `PUT`-only cache fix, Gen 3 `ociSkippedImmutable: 6`, accumulated `gen3.driveSkipped` across overlapping ticks) |
| Linux read-only-root sandbox (`lawoffice-os/runtime:rel-0.1.0-1c800777756e`, `--read-only --tmpfs /tmp --user 10001:10001`) | Exit `0` — all checks passed (`EROFS` on `/var/backups/lawoffice/.replication-lease.lock`, storage, `/opt/lawoffice`; 55/55 PG migrations; real `restic 0.17.3` repo; competing locks; failure cleanup; `0` leftovers) |
| `node ops/scripts/backup-replication/usage-estimator.mjs --json` | Exit `0` — 30d OCI storage `1.0841 GB` (`5.42%`), cached+List/Head/verify API `960` (`1.92%`), naive HEAD-all `5,652` (`11.30%`), egress `2.3308 GB` (`0.02%`), Drive `7.23%` (tighter bottleneck), Workers `19` seed / `3` steady ticks/day, SQLite DO `BackupSyncCoordinator` (`68` req/day, `101` rows read/day, `18` rows written/day, `65.5 KB` storage, `withinFreeTier: true`), Drive verify calls `300/mo` |
| `ops/windows/register-backup-pull-task.ps1 -DryRun` | Exit `0` (`<Enabled>false</Enabled>`, `IgnoreNew`, `StartWhenAvailable=true`, `RunOnlyIfNetworkAvailable=true`) |

### Round 2 Independent Cross-Review & Native Agency Agent Evidence

| Role / Profile | Native Conversation ID | Profile Path / SHA-256 / Drift | Checkpoints | Cross-Review Findings & Reconciliation |
|---|---|---|---|---|
| Lead: `agency-database-reliability-engineer` | `7f1eb0af-3ad2-4d10-be49-188400bb5c45` | `.agents/skills/engineering-database-reliability-engineer/SKILL.md` / `c17d3c559d25049697f19a76852661d531430a900208b4a5aefcdd2d9944547e` / `NO_DRIFT` | R2-A (`e2bd29c`), Cross-review of R2-B (`e2bd29c`), R2-E (`c043f02`) | Found 1 High (`generationAttempts` never incremented), 3 Medium (`AUTH_REVOKED` alert storm, `seenVerifyTokens` not persisted, `DEGRADED` hot loop), 1 Low (synthesized `PUT` metadata) in Worker `index.mjs` — all fixed by DevOps in `c043f02`. Fixed DevOps's 4 findings on `oci-exporter.mjs` & `run-retention.mjs` in `c043f02`. |
| Support: `agency-devops-automator` | `b90fbc07-6dc4-43fe-a43a-10cfd798ed15` | `.agents/skills/engineering-devops-automator/SKILL.md` / `90538c1e472410eeb408b3ab99accfa3aa6ff723f4af2cb2bcb0bb59f98e209e` / `NO_DRIFT` | R2-B (`e2bd29c`), Cross-review of R2-A (`e2bd29c`), R2-E (`c043f02`) | Found 1 High (cache v2 marking metadata/HMAC verified on `PUT`-only receipt), 1 Medium (injected-client retry note & `PUT` retry byte double-counting), 2 Low (`Uint8Array` size calc, `run-retention.mjs` injectable `env`) — all fixed by Lead in `c043f02`. Fixed Lead's 5 findings on Worker `index.mjs` in `c043f02`. |
| Support: `agency-test-automation-engineer` | `aaaafd9b-8b17-4309-8ada-651c44fea873` | `.agents/skills/testing-test-automation-engineer/SKILL.md` / `af5a9b7ef8ecedf45988ae39ee169050b036037466a4d7fc4bf476fad847cab4` / `NO_DRIFT` | R2-0 (`2b0607a`), R2-C (`e2bd29c`), R2-D Linux sandbox (`e2bd29c`) | Reproduced all 7 baseline failures (`R2-01A/B`, `R2-02`–`R2-06`); implemented upgraded HTTP doubles, 39 unit tests (incl. combined resilience), updated drill & integration test; ran read-only-root Linux sandbox (`PASS`, `0` leftovers). |

### Remaining `NOT RUN` Live-Provider & Host-Specific Checks
- Live **OCI Object Storage Always Free** (`me-jeddah-1`) bucket, real `OBJECT_CREATE` + `OBJECT_INSPECT`-only writer IAM policy, real `Content-MD5` / ETag / `HeadObject` behavior, and unlocked Retention Rule evaluation (`NOT RUN` — separate owner-authorized pilot required).
- Live **Cloudflare Workers Free** runtime (`10 ms` CPU benchmark, real **SQLite-backed Durable Object `BackupSyncCoordinator`** billing/free-tier enforcement & `new_sqlite_classes` migration, real Cron Triggers) (`NOT RUN`).
- Live **Google Drive** personal account OAuth (`drive.file` scope, `Testing` 7-day expiry vs `In Production`, `sha256Checksum` calculation latency on large uploads, `appProperties` indexing delay) (`NOT RUN`).
- Live **Father's Windows PC** OpenSSH `internal-sftp -R` pull and Task Scheduler registration (`NOT RUN`).
- Host **`systemd-analyze verify`** and live Linux `systemd` timer/unit execution (`NOT RUN` — `systemd-analyze` unavailable in local containers on Windows host).
- Live **Telegram** bot alert delivery (`NOT RUN` — deferred by owner; disabled by default).
- Disconnected/offline **USB backup media** (`DEPARTED` per ADR 0007 — not present in pilot; no offline copy claimed).

## Round 3 — Drive publication and recovery

Reviewed baseline `aa5a025f0838aa741ffd4dd04fdd4f508de4eadc`. The owner authorized direct Codex implementation without subagents for this correction. Independent review of this revision is pending. Earlier agent evidence applies only to its original revisions. Keep PR #50 in draft.

- R3-01. The old inventory retained verified paths across independent listings. A synthetic 32/33-file copy returned COMPLETE and then failed Drive-only recovery with REPLICA_OBJECT_MISSING. A sweep now binds its evidence to the root, generation, manifest digest, marker digest, verification mode and a Drive changes token. Legacy sweeps restart. A change or incomplete feed invalidates the sweep before publication. A multi-tick regression interrupts finalization, removes a verified pack, restarts from serialized state and requires repair, 33 unique paths and strict Drive-only reconstruction with OCI stopped.
- R3-02. With 5,969 historical files the baseline repeatedly scanned 31 pages and still lacked a marker on tick 53. An explicit end-of-list flag lets the next tick check for changes and finalize with reserved budget. The 30, 31 and 32 page regressions enforce at most 36 requests per invocation and an 18-tick test bound, including a combined failure case.
- R3-03. The baseline created eight files for seven paths after a lost manifest response. Persist the assigned Drive ID under the current lease before starting an upload. Check the same ID directly after ambiguous responses and reuse it for retries. Require marker list visibility before reporting success. Exercise lost responses on packs, manifest and marker with delayed listings, followed by strict recovery.

The isolated replication suite passed 48/48, including nine new cases. A local SQLite smoke test of BackupSyncCoordinator verified checkpoint persistence after reopening, lease expiry, handoff and stale-write/release rejection. This test used a local SQLite adapter. No live Cloudflare Durable Object, Oracle, Drive, LAN, Telegram, systemd or office machine was used. See the PR checks for the final commit and full CI evidence.

Limitations. Drive does not provide an atomic directory snapshot and marker write. The check covers changes visible to the app through the final pre-publication read. Later changes require subsequent drift checks. Unrelated app-visible mutations can also invalidate a sweep. Keep the backup integration isolated and disabled pending separate approval. No deployment or T21 activity.

Project skills read from `.agents/skills/` include `lawoffice-delivery/SKILL.md`, `lawoffice-security-operations/SKILL.md` and `lawoffice-testing/SKILL.md`. API references are [Drive pre-generated IDs](https://developers.google.com/workspace/drive/api/guides/create-file) and [Drive changes](https://developers.google.com/workspace/drive/api/reference/rest/v3/changes/list).
