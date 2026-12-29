# T20 Workstream C Submission — Ricoh Aficio SP 3500SF Network Scanning & Private Multi-Page Matter Attachments

## PR #49 update — direct owner requests and multi-batch scanning

This owner-requested Codex correction supersedes the per-batch desktop dialog described in the historical evidence below. It does not authorize deployment. Upgrade both the server and Windows helper (1.2.0, protocol 2) together. A signed-in owner on a phone can now initiate physical scanning on a paired PC. Keep unrelated originals off the scanner. Pairing, operator review before saving, device revocation and private document authorization remain in effect.

- The ADF defaults to all available sheets up to the smaller of 35 and the remaining 50-page capacity. Automatic mode cannot identify sheets travelling together. Manual mode reports a short batch. Append the missing sheets, arrange them in the review grid and save once. The 25 MiB document limit still applies.
- Codex coordinated server, Windows helper and cross-platform checks on top of `0011745`. Codex children `/root/ui` (frontend) and `/root/e2e` (browser automation) owned the scanner components and T11 scanner specs respectively. Independent read-only review by `/root/security` at `d46dfb0` identified job expiry between claim and start. A PostgreSQL regression reproduced that case before adding the expiry check. These are Codex sessions, not Antigravity invocation IDs.
- Project skills under `.agents/skills/` were `lawoffice-delivery`, `lawoffice-testing`, `lawoffice-arabic-ui`, and `lawoffice-security-operations` (each `SKILL.md`). The specialist definitions in `.agents/agents/` were `agency-frontend-developer.md`, `agency-test-automation-engineer.md` and `agency-application-security-engineer.md`. Respective profile files and SHA-256 values under `.agents/skills/` follow.
  - `engineering-frontend-developer/SKILL.md` — `69d473c132831e0861bbf3cc50bb933c1dc231d74872b08731c3b453d79925f0`
  - `testing-test-automation-engineer/SKILL.md` — `af5a9b7ef8ecedf45988ae39ee169050b036037466a4d7fc4bf476fad847cab4`
  - `security-appsec-engineer/SKILL.md` — `77c29a754e6c25b97f189c06d8459b02fd29f4d8de8602ca53740f4c92a1f259`
- Local synthetic checks included 22 passing native Windows protocol tests, 7 simulator browser cases and 4 remote browser cases. The 35 + 15 integration scenario verifies the ordered embedded image hashes in the downloaded PDF and rejects maintenance access. No real hardware was operated for this correction. The physical checklist remains open.

- **Task ID:** `T20 — Workstream C` (owner-authorized parallel workstream combining Ricoh capability proof and document integration; separate from `docs/reviews/T20-submission.md`)
- **Base commit / snapshot:** Approved baseline `6b43c344c9a3eac1b2294eb836378b5abbf9aedd` (immediately after merged PR #44). Current `origin/main` verified at `e9acdfb1aaa6ed8992c7b85d70f30688e2c074df` (after PR #47 GHCR CI image mirrors and PR #45 launch handoff — zero overlapping files).
- **Branch / upstream / PR:** `feature/t20-scanner-integration` → `origin/feature/t20-scanner-integration` → single Draft PR #49 (`https://github.com/MohamedAlksas/LawyerOS/pull/49`) targeting `main`, titled `feat(documents): Ricoh scanner capture and private multi-page matter attachments` (keep DRAFT until physical acceptance gates and owner review complete)
- **Commit chain (CP1 → CP10):**
  - CP1 `daf54e4641e995fb9f04fea79a598a069d6d7db1` — capability record, adapter boundary, simulator, streaming PDF 1.4 assembler, pairing contract
  - CP2 `bf9f175bb3c8f68e663cca9fdd66fa8f2e2d7991` — private scanner staging, crash recovery, 9 scoped API route handlers
  - CP3 `8fb885c9537e66eb8420701926fddfad0225531f` — Arabic RTL scanner capture workflow in matter and documents views
  - CP4a `d82c76fe1afda13fa3efd76ea34622cc84ba9d32` — unit, real PG integration, E2E suites, T19 backup/restore rehearsal, canonical base64url check
  - CP4b `2c5d33a11581e05986e8947563a0f0cc742f19db` — security remediation (stale finalize invalidation, PDF assembler symlink/dimension hardening)
  - CP5 `02b385bdb85790dcd3496d6173c4a3ea597a4a56` — verified Windows 32-bit Ricoh TWAIN worker, `WindowsTwainRicohAdapter`, backend opt-in wiring, updated pilot docs
  - CP6 `ea6d171377fe5d1270630e829863c12704be6b8a` — AppSec P2/P3 hardening (`SaveDib` overflow/cap, UNC/device path rejection, SHA-256 worker pinning, cross-instance single-flight lock, E2E title/tab fixes)
  - CP7 `a89bcb97fed89bd63a8fa57edb6d0cd9b2cdc0ea` — E2E `:visible` strict-mode selector fix, T19 rehearsal `_test` DB name fix, initial submission report (16/16 CI checks passed)
  - CP8 `61d9e8e6c2084560fa6434dbb244a4e017385229` — outbound-only paired Windows helper bridge (`DiwanScannerHelper.cs`, `remote-bridge-contract.ts`, `scanner-remote-service.ts`, 9 new routes, Arabic two-step pairing UI, `P3-NEW-1` fix, cross-OS script & tests)
  - CP9 `2ffa46bdacf2fca7130882da21c9ce914e55389e` — resolved CP8 AppSec P2/P3 hardening (`pairingLookupHex` HKDF+HMAC lookup tag, optional `challengeId`, `SCANNER_TRUST_PROXY_HEADERS` gate, strict MIME match, `RESTORE_MODE` helper guards, monotonic `pageNumber`, helper HTTP `413` / stdout-overflow kill / `pair/complete` origin validation, `playwright.t11.config.ts` env passthrough)
  - CP10 (`HEAD` on this branch; exact pushed SHA recorded in PR #49 description) — stabilized `t11-remote-helper.spec.ts` queued-state waits, fixed `verify-remote-helper-cross-os.mjs` (`GIT_REVISION`, `Connection: close`, phase logs, DB `object_key` verification), and updated this submission report
- **Verdict:** **`SOFTWARE READY — PHYSICAL ACCEPTANCE PENDING`** (PR #49 kept **DRAFT**; no merge, no deployment, no T21, no AC-18 claim)

---

## Changed files (59 files vs `origin/main`; zero schema, migration, CSP, lockfile, shared CI, or `outputs/` edits)

- **Pilot capability, architecture & acceptance docs (3):**
  - `docs/pilot/T20/REMOTE-WINDOWS-HELPER-ARCHITECTURE.md`
  - `docs/pilot/T20/RICOH-SP3500SF-CAPABILITY-RECORD.md`
  - `docs/pilot/T20/SCANNER-PHYSICAL-ACCEPTANCE-AR.md`
- **Submission report (1):**
  - `docs/reviews/t20-scanner-submission.md`
- **Windows 32-bit TWAIN worker & outbound-only helper source (6 — compiled `.exe` binaries stay outside Git):**
  - `tools/ricoh-twain-worker/DiwanTwainWorker.cs`
  - `tools/ricoh-twain-worker/build.ps1`
  - `tools/ricoh-twain-worker/README.md`
  - `tools/diwan-scanner-helper/DiwanScannerHelper.cs`
  - `tools/diwan-scanner-helper/build.ps1`
  - `tools/diwan-scanner-helper/README.md`
- **Scanner domain module (10):**
  - `src/modules/scanner/types.ts`
  - `src/modules/scanner/release-guard.ts`
  - `src/modules/scanner/disabled-adapter.ts`
  - `src/modules/scanner/synthetic-sheet-renderer.ts`
  - `src/modules/scanner/synthetic-simulator-adapter.ts`
  - `src/modules/scanner/pdf-assembler.ts`
  - `src/modules/scanner/pairing-contract.ts`
  - `src/modules/scanner/remote-bridge-contract.ts`
  - `src/modules/scanner/windows-twain-adapter.ts`
  - `src/modules/scanner/index.ts`
- **Documents integration layer & API routes (24):**
  - `src/modules/documents/scanner-types.ts`
  - `src/modules/documents/scanner-storage.ts`
  - `src/modules/documents/scanner-service.ts`
  - `src/modules/documents/scanner-remote-service.ts`
  - `src/modules/documents/scanner-http.ts`
  - `src/modules/documents/index.ts`
  - `src/app/api/documents/scanner/status/route.ts`
  - `src/app/api/documents/scanner/pairing/route.ts`
  - `src/app/api/documents/scanner/pairing/[pairingId]/route.ts`
  - `src/app/api/documents/scanner/remote/pairing/challenge/route.ts`
  - `src/app/api/documents/scanner/remote/pairing/confirm/route.ts`
  - `src/app/api/documents/scanner/helper/pair/claim/route.ts`
  - `src/app/api/documents/scanner/helper/pair/complete/route.ts`
  - `src/app/api/documents/scanner/helper/heartbeat/route.ts`
  - `src/app/api/documents/scanner/helper/rotate/route.ts`
  - `src/app/api/documents/scanner/helper/jobs/claim/route.ts`
  - `src/app/api/documents/scanner/helper/jobs/[jobId]/progress/route.ts`
  - `src/app/api/documents/scanner/helper/jobs/[jobId]/pages/route.ts`
  - `src/app/api/documents/scanner/jobs/route.ts`
  - `src/app/api/documents/scanner/jobs/[jobId]/route.ts`
  - `src/app/api/documents/scanner/jobs/[jobId]/capture/route.ts`
  - `src/app/api/documents/scanner/jobs/[jobId]/pages/route.ts`
  - `src/app/api/documents/scanner/jobs/[jobId]/pages/[pageId]/preview/route.ts`
  - `src/app/api/documents/scanner/jobs/[jobId]/finalize/route.ts`
- **Arabic RTL UI & entrypoints (6):**
  - `src/components/documents/scanner-ui-helpers.ts`
  - `src/components/documents/scanner-capture-panel.tsx`
  - `src/components/documents/documents-view.tsx`
  - `src/components/matters/matter-detail-client.tsx`
  - `src/app/(app)/matters/[id]/page.tsx`
  - `src/app/(app)/documents/page.tsx`
- **Tests & rehearsals (9):**
  - `playwright.t11.config.ts` (+4 env passthrough lines total)
  - `tests/unit/t20-scanner-adapter-and-pdf.test.ts`
  - `tests/unit/t20-remote-helper-bridge.test.ts`
  - `tests/integration/t20-scanner-documents.test.ts`
  - `tests/integration/t20-remote-helper-documents.test.ts`
  - `tests/e2e/t11-scanner-capture.spec.ts`
  - `tests/e2e/t11-remote-helper.spec.ts`
  - `scripts/pilot/t20/verify-scanner-t19-backup-restore.mjs`
  - `scripts/pilot/t20/verify-remote-helper-cross-os.mjs`

*(Verified excluded: `prisma/schema.prisma`, `prisma/migrations/**`, `next.config.ts`, `package-lock.json`, `.github/workflows/**`, `outputs/**`, `PRE-LIVE-PLAN.md`, `OFFICE-TRIAL-AR.md`, `docs/reviews/T20-submission.md`, launch animation, logo, PWA manifest/SW, auth/passkey, agenda/court-roll.)*

---

## Skills loaded

Exact project-local skill files read under `D:\Lawyer\.agents\skills\` (bundled locally; Antigravity UI auto-discovery not assumed):
1. `D:\Lawyer\.agents\skills\lawoffice-delivery\SKILL.md` — single-task scope, native Agency execution, honest submission and owner review gates.
2. `D:\Lawyer\.agents\skills\lawoffice-foundation\SKILL.md` — compatibility proof, pinned versions, isolated local runtime.
3. `D:\Lawyer\.agents\skills\lawoffice-testing\SKILL.md` — public Module Interface, real PostgreSQL, Arabic RTL responsive/a11y browser verification.
4. `D:\Lawyer\.agents\skills\lawoffice-arabic-ui\SKILL.md` — Arabic RTL (`ar-EG`), `bdi` mixed-direction isolation, real UI states, zero confidential browser storage.
5. `D:\Lawyer\.agents\skills\lawoffice-security-operations\SKILL.md` — private storage, ADR 0003 `NOT_SCANNED_POLICY`, fail-closed validation, `RESTORE_MODE`, and T19 recovery.
6. `D:\Lawyer\.agents\skills\lawoffice-domain\SKILL.md` — Matter vs Proceeding separation, same-matter invariants, atomic commands, no invented data.

---

## Slice routing decision

Task-level Agency routing from `docs/AGENCY_AGENT_ROUTING.json` was split into bounded single-writer phases so no profile silently substituted another:
- `agency-software-architect` owned hardware feasibility, device capability contract, streaming PDF assembler, pairing contract, `tools/ricoh-twain-worker/`, `WindowsTwainRicohAdapter`, and CP6 P2/P3 worker/adapter hardening.
- `agency-backend-architect` owned `src/modules/documents/scanner-*.ts` and the 9 API routes reusing the existing T11 upload pipeline and database schema.
- `agency-frontend-developer` owned the Arabic RTL scanner journey under `src/components/documents/`, `matter-detail-client.tsx`, and the two server page wrappers.
- `agency-test-automation-engineer` owned unit, real PostgreSQL integration, E2E browser suites, T19 backup/restore rehearsal, and CP6 test fixes/coverage.
- `agency-application-security-engineer` performed strictly read-only independent audits on frozen committed SHAs (`d82c76f`, `2c5d33a`, `02b385b`, `ea6d171`) with zero edit rights.

---

## Agency Agent evidence

All 5 required canonical Agency profiles executed in distinct native subagent sessions (`inherit` model, zero nested agents, zero SHA-256 drift):

| Role | Canonical Profile & Definition Path | Native Conversation ID | Resolved `SKILL.md` Path & SHA-256 | Owned Paths | Inspected Checkpoints | Concrete Findings / Actions & Reconciliation |
|---|---|---|---|---|---|---|
| Lead (HW / Adapter / Worker) | `agency-software-architect` (`.agents/agents/agency-software-architect.md`) | `4fde99d0-203a-496e-8bc2-bef9e10979bd` | `.agents/skills/engineering-software-architect/SKILL.md` (`77c26fb9f7072ac351e864446e97c9c9ca6ca0de91183f3d42c95b60202daa8b`) | `docs/pilot/T20/*`, `src/modules/scanner/*`, `tools/ricoh-twain-worker/*`, `tools/diwan-scanner-helper/*` | Base `6b43c34` → CP1 `daf54e4`, CP4b `2c5d33a`, CP5 `02b385b`, CP6 `ea6d171`, CP8 `61d9e8e`, CP9 `2ffa46b` | Built capability record, release guard, simulator, PDF 1.4 assembler, pairing contract, `DiwanTwainWorker.cs`, `WindowsTwainRicohAdapter` (`P3-NEW-1` fix), `REMOTE-WINDOWS-HELPER-ARCHITECTURE.md`, `remote-bridge-contract.ts` (`computeRemotePairingLookupTag` HKDF+HMAC), `DiwanScannerHelper.cs` (C# 5, DPAPI, ACL, TLS 1.2, Allow/Cancel UI, P3-4 `413`→`OVERSIZED_PAGE`, P3-5a immediate stdout-overflow kill, P3-5b `pair/complete` origin validation). |
| Lead (Backend Integration) | `agency-backend-architect` (`.agents/agents/agency-backend-architect.md`) | `2f2fd237-46be-47c7-b23c-31c41617bb39` | `.agents/skills/engineering-backend-architect/SKILL.md` (`05a2fd1cbc4e1c05147b3574fe4cad69a08e851a72d43a4591427df6bd061aaf`) | `src/modules/documents/scanner-*.ts`, `src/modules/documents/index.ts`, `src/app/api/documents/scanner/**` | Base `6b43c34` → CP2 `bf9f175`, CP4b `2c5d33a`, CP5 `02b385b`, CP8 `61d9e8e`, CP9 `2ffa46b` | Implemented private staging, crash recovery, 18 total scanner routes reusing T11 pipeline, `scanner-remote-service.ts` (zero migrations, AES-256-GCM handoff, `dbRestoreEpoch`, `RESTORE_MODE` `503`), and CP9 hardening: `pairingLookupHex`, optional `challengeId`, `5/10m` per-client + `10/10m` per-origin caps, `SCANNER_TRUST_PROXY_HEADERS` gate, strict MIME check (`400 CORRUPT_PAGE_BYTES`), consistent `assertRemoteHelperWritesAllowed`, monotonic `pageNumber`. |
| Lead (Arabic RTL UI) | `agency-frontend-developer` (`.agents/agents/agency-frontend-developer.md`) | `6445b002-2460-4b60-9c7e-dbcc7e377ec7` | `.agents/skills/engineering-frontend-developer/SKILL.md` (`69d473c132831e0861bbf3cc50bb933c1dc231d74872b08731c3b453d79925f0`) | `src/components/documents/scanner-*.ts*`, `documents-view.tsx`, `matter-detail-client.tsx`, `matters/[id]/page.tsx`, `documents/page.tsx` | Base `6b43c34` → CP3 `8fb885c`, CP8 `61d9e8e` | Delivered Egyptian Arabic RTL scanner panel, deliberate confirmation, preview/rotate/reorder/delete/rescan/cancel/retry, matter/proceeding prominence, `bdi` isolation, zero browser storage, CP8 two-step pairing UI, distinct «برنامج المسح على الكمبيوتر غير متصل» vs «الماسح غير متاح», PC-must-be-on banner, `1.5s` async job polling, early 25 MiB split-batch guidance. |
| Lead (Tests & Recovery) | `agency-test-automation-engineer` (`.agents/agents/agency-test-automation-engineer.md`) | `ffbb3662-aa50-4487-802f-b2add59fc59f` | `.agents/skills/testing-test-automation-engineer/SKILL.md` (`af5a9b7ef8ecedf45988ae39ee169050b036037466a4d7fc4bf476fad847cab4`) | `tests/unit/t20-*.test.ts`, `tests/integration/t20-*.test.ts`, `tests/e2e/t11-scanner-capture.spec.ts`, `tests/e2e/t11-remote-helper.spec.ts`, `playwright.t11.config.ts`, `scripts/pilot/t20/verify-*.mjs` | Base `6b43c34` → CP4a `d82c76f`, CP4b `2c5d33a`, CP5 `02b385b`, CP6 `ea6d171`, CP8 `61d9e8e`, CP9 `2ffa46b` | Built 25+9 unit tests (incl. CP8 Linux-opt-in & `P3-NEW-1` RED→GREEN), 10+4 PG integration tests (incl. CP9 P2 bogus-code/spoofed-proxy & P3-1 MIME regressions), 4+4 E2E specs, T19 20-page restore script, `verify-remote-helper-cross-os.mjs`, and `playwright.t11.config.ts` `SCANNER_REMOTE_HELPER_ENABLED` passthrough. |
| Support (Read-Only AppSec) | `agency-application-security-engineer` (`.agents/agents/agency-application-security-engineer.md`) | `4144fcb7-aab6-410d-a5b3-484dafd15892` | `.agents/skills/security-appsec-engineer/SKILL.md` (`77c29a754e6c25b97f189c06d8459b02fd29f4d8de8602ca53740f4c92a1f259`) | Read-only audit across all commits | Frozen SHAs `d82c76f`, `2c5d33a`, `02b385b`, `ea6d171`, `61d9e8e`, `2ffa46b` | `d82c76f`: `CHANGES_REQUIRED` → `2c5d33a`: `PASS_WITH_NON_BLOCKING_NOTES` (`0 P0/P1/P2`). `02b385b` → `ea6d171`: `0 P0/P1/P2`, `P3-NEW-1` note. `61d9e8e`: `PASS_WITH_NON_BLOCKING_NOTES` (`0 P0/P1`, `1 P2`, `6 P3`; `P3-NEW-1` `RESOLVED`) → re-verified **`2ffa46b`**: **`PASS_WITH_NON_BLOCKING_NOTES` (`0 P0 / 0 P1 / 0 P2 / 2 P3`)** — all CP8 findings `RESOLVED`, 0 leaks/binaries across all 34 bridge files (+9,953 added lines). |

---

## Phase A stalled-test diagnosis

An earlier coordinator run (`task-254`) appeared slow (~20+ min) inside integration testing. Investigation proved it was **NOT stalled**:
- **Root cause:** `npm.cmd run test:integration -- tests/integration/t20-scanner-documents.test.ts` expanded `package.json`'s `"test:integration": "vitest run tests/integration"` into `vitest run tests/integration tests/integration/t20-scanner-documents.test.ts`, running the **entire** `tests/integration/` suite starting with Docker/restic-heavy `t19-backup-restore.test.ts` (~38 min under host contention).
- **Evidence:** Multi-sample CPU/I/O/Docker progress checks confirmed active Docker container churn and 0 PostgreSQL blocking locks. The T3 server restart later cancelled `task-254` cleanly with 0 orphan processes.
- **Corrective action:** Invoking `npx.cmd vitest run tests/integration/t20-scanner-documents.test.ts tests/integration/t11-documents.test.ts` directly completed all **22/22** real PostgreSQL tests in **45.64 s**.

---

## Behavior delivered & requirements / ACs covered

- **Zero-migration architecture:** Reuses existing T11 `Document`, `DocumentVersion`, `UploadAttempt`, `IdempotencyRecord`, `AuditEvent`, and `BackupFilePin` tables and the `beginUpload` → `uploadAttemptBytes` → `finalizeUpload` → `authorizeDownload` pipeline (no schema/migration/CSP/lockfile changes). Private temporary jobs/pairings/pages reside under `<DOCUMENTS_STORAGE_ROOT>/scanner-staging/`.
- **Strict release-mode guard:** Dynamic runtime `NODE_ENV` reading prevents Next.js build-time inlining. `simulator` is strictly forbidden outside runtime `NODE_ENV === 'test'`. `ricoh_twain_helper` stays disabled unless all four gates hold: `SCANNER_ADAPTER_MODE=ricoh_twain_helper`, `win32` platform, `SCANNER_HARDWARE_VERIFIED=true`, and an existing regular non-symlink local drive-letter `.exe` (with optional constant-time `SCANNER_TWAIN_WORKER_SHA256` pin). Unproven/offline hardware never falls back silently to the simulator.
- **Verified 32-bit Windows TWAIN worker (`tools/ricoh-twain-worker/`):** User-level `.NET Framework 4.x` (`csc.exe /platform:x86`) CLI with zero third-party SDKs, zero persistent Windows service, zero startup registry entry, zero open LAN listener, zero firewall rule, and zero Diwan cookies. Enforces `Local\DiwanRicohTwainDeviceLock` (with `AbandonedMutexException` recovery), bounded `checked` DIB validation (`<= 16,384 px`, `<= 256 MiB`), `FileMode.CreateNew` non-overwrite output, lossless 8-bit PNG for gray/bw (converting sub-8bpp monochrome for `pdf-assembler.ts`), and JPEG q=85 for color (fitting multi-page color inside the 25 MiB limit).
- **Hardened `WindowsTwainRicohAdapter`:** `shell: false`, `windowsHide: true`, 9-key sanitized OS-only child env allowlist, cross-instance `globalThis` single-flight lock, external watchdog PID/tree kill (`taskkill.exe /PID <pid> /T /F` mitigating the live `HW-10` empty-ADF `GKETPTL.ds` hang), `AbortSignal` cancellation, private `mkdtempSync` staging with `realpathSync` containment + `O_NOFOLLOW` + `dev`/`ino` parity + MIME + SHA-256 + dimension/duplicate-path checks, and retried temp deletion in `finally`.
- **Arabic RTL UI & workflow:** Accessible inside a matter's documents tab («مسح ضوئي من الاسكانر») and `/documents`, showing target matter/optional proceeding, device/capabilities, A4/300 DPI defaults, flatbed/ADF (35-sheet simplex, no duplex), preview, rotate, reorder, delete, rescan, cancel, retry, explicit save confirmation, duplicate warning handling, normal upload coexistence, `bdi` direction isolation, and zero `localStorage`/`IndexedDB`/SW caching of scanned pages.
- **ACs covered (software scope):** `AC-01`, `AC-06`, `AC-10` (ADR 0003 `NOT_SCANNED_POLICY` fail-closed), `AC-11`, `AC-17` (T19 20-page scanner PDF backup/restore rehearsal). `AC-18` (live office acceptance by lawyer) remains **PENDING / `NOT RUN`**.

---

## Outbound-only remote Windows helper bridge (CP8 → CP10)

### Why Linux-hosted Diwan now works without local `.exe` or DB migrations
Previously, local TWAIN activation required `process.platform === 'win32'`, `SCANNER_HARDWARE_VERIFIED=true`, and a local `DiwanTwainWorker.exe`, so a Linux-hosted Diwan instance could not launch the Ricoh TWAIN worker even when the lawyer's browser ran on Windows. The new opt-in **`remote_windows_helper`** mode separates concerns strictly:
- **Linux server (Diwan + PostgreSQL + private storage):** Serves the browser over same-origin APIs only, persists short-lived pairing challenges/devices/jobs/staged pages under `<DOCUMENTS_STORAGE_ROOT>/scanner-staging/` (zero DB migrations), validates MIME/dimensions/SHA-256, and reuses the T11 quarantine/`NOT_SCANNED_POLICY`/atomic finalization pipeline. Zero `.exe` files exist inside the Linux container.
- **Paired Windows helper PC (`DiwanScannerHelper.exe`):** Runs unprivileged per-user on Windows, maintains **outbound-only** HTTPS (`TLS 1.2`, `AllowAutoRedirect=false`, `CookieContainer=null`, `X-Diwan-Helper-Protocol: 1`) to the configured Diwan origin, stores its revocable per-device Bearer token in **DPAPI (`CurrentUser`)** with owner-only NTFS ACL, validates the pinned `DiwanTwainWorker.exe` SHA-256/local-drive/non-reparse-point before launching with a 9-key OS-only env allowlist and PID-scoped `taskkill.exe`, and requires local Arabic **`السماح بالمسح / إلغاء`** consent for real hardware.
- **No inbound Windows listener, no localhost CORS bypass, no browser-to-helper traffic, no Diwan session cookies passed to the helper, and no case/client/matter/proceeding titles sent to the helper.**
- **IMPORTANT OPERATIONAL REQUIREMENT:** In `remote_windows_helper` mode, the **paired Windows helper PC must remain powered ON with `DiwanScannerHelper.exe` running** to claim and execute scans. When it is offline, Diwan honestly displays **«برنامج المسح على الكمبيوتر غير متصل»** (distinct from **«الماسح غير متاح»** when the helper is online but Ricoh is off/unreachable).
- **Restore invalidation:** `dbRestoreEpoch` is derived from `restore_verification_record`; `RESTORE_MODE=true` fails closed with `503 RESTORE_MODE_ACTIVE` across helper routes, staged `scanner-staging/` devices/queues are excluded from `ready/` backups, and any pre-restore helper token is rejected with `401 DEVICE_INVALIDATED_BY_RESTORE` (helper exits `4` with `UNAUTHORIZED_STOP`).

### Build, run, rotate & uninstall helper commands (gitignored build outputs)
- Build helper: `powershell.exe -NoProfile -ExecutionPolicy Bypass -File tools/diwan-scanner-helper/build.ps1` → `work/t20-scanner/bin/DiwanScannerHelper.exe` (`43,008 B`, SHA-256 **`8c591590fa0cf4a8dd29533b031524ae8d0e83d00197f6f0fc0010f047445043`**).
- Build TWAIN worker: `powershell.exe -NoProfile -ExecutionPolicy Bypass -File tools/ricoh-twain-worker/build.ps1` → `work/t20-scanner/bin/DiwanTwainWorker.exe` (`30,208 B`, SHA-256 **`0ac6f5c4a80811655831991e7e403abab6baaa781eba9cec45e3901a7670c55b`**).
- Diagnostics: `DiwanScannerHelper.exe --mode diagnostics` (verified exit `0`, `tls12Enabled: true`, `processArch: x86`).
- Pair (2-step owner confirmation): `DiwanScannerHelper.exe --mode pair --origin <https://origin> --state-dir <dir> --device-label <label> --code <XXXX-XXXX-XXXX>`.
- Run (production requires HTTPS; `--allow-loopback-http` is strictly restricted to `127.0.0.1`/`localhost`): `DiwanScannerHelper.exe --mode run --origin <https://origin> --state-dir <dir> --worker-path <exe> --worker-sha256 <sha256>`.
- Rotate / unpair / uninstall: Unpair from Diwan UI (immediately revokes server verifier), or stop helper and delete `<state-dir>` + `DiwanScannerHelper.exe` (no Windows service, no autorun registry key, no firewall rule created).
- Server mode rollback (zero DB rollback): Set `SCANNER_REMOTE_HELPER_ENABLED=false` or `SCANNER_ADAPTER_MODE=disabled` (default).

### CP8 → CP10 verification results (all green on local Windows + real Linux Docker)

| Check / Command | Exit | Result |
|---|---|---|
| RED proof (before CP8 production edits): `npx.cmd vitest run tests/unit/t20-remote-helper-bridge.test.ts` | `1` | 2/2 failed as expected (`remote_windows_helper` returned `disabled`/`HARDWARE_UNVERIFIED` on Linux; `P3-NEW-1` `mkdtempSync` throw leaked `workerLockKey`) |
| `tools\diwan-scanner-helper\build.ps1` + `--mode diagnostics` (CP9 rebuild) | `0` | `43,008 B`, SHA-256 `8c591590fa0cf4a8dd29533b031524ae8d0e83d00197f6f0fc0010f047445043`, `tls12Enabled: true`, `processArch: x86` |
| `npm.cmd run typecheck` (CP9 & post-CP10 edits) | `0` | 0 TypeScript errors |
| `npm.cmd run lint` (CP9 & post-CP10 edits) | `0` | 0 errors, 4 pre-existing warnings |
| `npm.cmd test` (all 63 unit files) | `0` | **63/63 files, 892 passed, 3 skipped (895)** (`62/63` in parallel run + `tests/unit/t18-round5-regressions.test.ts` passed **8/8** solo at `50,568 ms` after hitting `60,000 ms` under parallel Windows I/O load) |
| `NODE_ENV=production npm.cmd run build` | `0` | All 18 scanner routes built cleanly |
| `npx.cmd vitest run tests/integration/t20-remote-helper-documents.test.ts tests/integration/t20-scanner-documents.test.ts tests/integration/t11-documents.test.ts` | `0` | **3/3 files, 26/26 passed** (`78.48s`) — incl. CP9 P2 bogus-code/spoofed-proxy & P3-1 MIME-mismatch regressions on real PostgreSQL |
| `PLAYWRIGHT_PORT=3331 SCANNER_ADAPTER_MODE=simulator SCANNER_REMOTE_HELPER_ENABLED='' npm.cmd run test:e2e:t11` | `0` | **14/14 passed, 4 remote skipped as expected** (`4.0m`) |
| `PLAYWRIGHT_PORT=3334 SCANNER_ADAPTER_MODE=remote_windows_helper SCANNER_REMOTE_HELPER_ENABLED=true npx.cmd playwright test --config=playwright.t11.config.ts tests/e2e/t11-remote-helper.spec.ts` | `0` | **4/4 passed** (`2.0m`) — two-step pairing, reject flow, distinct offline copy, flatbed & 3-page ADF, consent deny/retry, cancel, 320/390/768/1440px + 200% zoom, zero storage leaks |
| `PLAYWRIGHT_PASSKEY_PORT=3332 npm.cmd run test:e2e:passkey` | `0` | **7/7 passed** (`1.6m`) — incl. active SW check |
| `node scripts/pilot/t20/verify-scanner-t19-backup-restore.mjs` (`port 3339`) | `0` | **PASS** (`63.55s`), `bkp-20261229T133213Z-518da2b1`, 20-page PDF `sha256Matched: true`, `matterMatched: true`, `proceedingMatched: true`, `pageMarkersMatched: true` |
| **`node scripts/pilot/t20/verify-remote-helper-cross-os.mjs`** (real Linux Docker `127.0.0.1:3333` ↔ real Windows `DiwanScannerHelper.exe`) | `0` | **`ok: true`** (`337.72s`), `linuxPlatform: "linux"`, zero `.exe` in `/app`, `pairingVerified: true`, `consentDeniedInterrupted: true`, flatbed 1-page (`b9f581e3...`, cross-actor `403`), ADF 3→2 pages (`0e1d8cc2...`, `pageMarkers: [2,1]`, `rotations: [0,90]`, cross-actor `403`), `containerRestartPairingSurvived: true`, T19 backup `bkp-20261229T135826Z-6e4909db` (`resticSnapshotId: 261dd005963d37d053e679671a2f1bcbec4894839c1d69555e3c4d45d8e3b892`), `sessionCountAfterRestore: 0`, `queuedJobsAfterRestore: 0`, `deviceRecordsRestoredCount: 0`, `helperPostRestoreExitCode: 4` (`UNAUTHORIZED_STOP`), `restoredPairingInvalidated: true` |
| `powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/Validate-AntigravityKit.ps1` | `0` | `TaskCards: 23, ProjectSkills: 7, Result: PASS, Issues: 0` (`outputs/Prompt-Skill-Validation.json` restored clean) |

*(Note: During CP10 execution, two test-harness issues were fixed without weakening assertions: (1) `t11-remote-helper.spec.ts` called `helperClaimBatch` immediately after click before the browser's `POST .../capture` completed — added waits for `'بانتظار استلام كمبيوتر المكتب'`; (2) `verify-remote-helper-cross-os.mjs` lacked `GIT_REVISION` inside Docker for `write-build-release-identity.mjs`, lacked `Connection: close` for Windows Docker keep-alive reuse, and attempted to read `objectKey` from the redacted HTTP DTO instead of the restored `"document_version"` SQL row.)*

---

## Physical hardware evidence (Dev PC only — strictly separated from automated tests)

Tested on the owner's **Windows 11 development PC** (`AMD64`, `IsAdmin=False`) against LAN IP `192.168.1.17` on `2026-12-29` (father's office PC and Linux home server completely untouched). All details sanitized (zero MAC addresses, zero Quick Dial hostnames, zero real client text; raw real-document test captures deleted immediately after measurement):

| Check ID | Result | Measured Evidence |
|---|---|---|
| `HW-01` | **PASS** | Ping OK (`68 ms`, `5 ms`). Read-only Web Image Monitor confirmed exact model **`RICOH Aficio SP 3500SF`** (NOT `SP 3510SF`), Network Version `E0.10`, `100 Mbps Full Duplex`, Tray 1 `A4 Plain Paper`. |
| Option A (Driverless) | **UNAVAILABLE** | `GET /eSCL/ScannerCapabilities` → `404 Not Found`; `WIA.DeviceManager` = 0 devices; `Get-PnpDevice -Class Image` = 0 devices. |
| Option B (Owner-approved driver) | **PASS** | Official Ricoh **Network TWAIN Driver Ver. 1.05** (`z92653L10.exe`, `14,076,576 B`, SHA-256 `a7f0b29298e08b2972686fd454055ff94c8bcff152b3599da1b082e8f2d9e3e2`, Authenticode `Valid`, `RICOH Company, Limited`). Installed via UAC (`exit 0`, no reboot). `GKETPTL.ds` ProductName `SP 3500SF/3510SF LAN`, Proto `1.9`, Ver `1.5`, `CAP_DUPLEX = 0` (`TWDX_NONE` — simplex only). |
| Worker Build & Probe | **PASS** | `build.ps1` exit `0` (`DiwanTwainWorker.exe`, SHA-256 `0ac6f5c4a80811655831991e7e403abab6baaa781eba9cec45e3901a7670c55b`). `--mode probe --match 'SP 3500SF' --timeout-sec 15` exit `0`: `{"ok":true,"mode":"probe","driverAvailable":true,"online":true,"supportsDuplex":false,"maxAdfSheets":35}`. |
| `HW-02` / `HW-03` | **PASS** | Flatbed A4 300 DPI Grayscale (`ShowUI=0`, `29,699 ms`, `2481×3507`, `Format8bppIndexed`, `1,175,426 B`, SHA-256 `2443ad01...`). `CAP_AUTOFEED`/`CAP_FEEDERLOADED` return `RC=1 CC=13` (non-fatal). |
| `HW-04` | **PASS** | Flatbed A4 300 DPI Color (`ShowUI=0`, `19,764 ms`, `2481×3507`, `Format24bppRgb`, `12,783,490 B` raw PNG, SHA-256 `1fb038c8...`; `nonWhitePct=14.99%`, `chromaPct=15.58%`). `ICAP_BITDEPTH=24` returned `RC=1 CC=10` (skipped in worker; driver auto-selects 24-bpp RGB). |
| `HW-05` / `HW-06` | **PASS (with notes)** | ADF 2-page A4 300 DPI Grayscale (`ShowUI=0`, `37,985 ms`, `MSG_ENDXFER count=1 → 0`, clean teardown). Observed 180° orientation (confirming value of Diwan rotation controls) and thin vertical streak (dust on narrow ADF slit glass). Test sheets were incidentally real legal documents; all raw images/PDFs deleted immediately (`adf_real_doc_temp_files_deleted=true`). |
| `HW-08` | **PASS** | `assembleScannedPagesToPdfFile` produced valid `%PDF-1.4`: flatbed 2-page (`14,773,628 B`, SHA-256 `09086987...`, `pageMarkers=[1,2]`), ADF 2-page gray under default 25 MiB cap (`4,232,370 B`, SHA-256 `280ba074...`, `pageMarkers=[1,2]`). |
| `HW-09` | **PASS** | Grayscale portrait A4 Arabic text crisp and readable at 300 DPI. |
| `HW-10` | **PASS (driver quirk mitigated)** | Empty-ADF test blocked inside `GKETPTL.ds` >44 s after `[TIMEOUT] Elapsed 30s` (0 partial files created). Terminated owned PID only; recovery probe returned `MSG_OPENDSM RC=0, MSG_CLOSEDSM RC=0`. Mitigated by external watchdog PID/tree kill in `WindowsTwainRicohAdapter`. |
| `HW-11` | **PASS** | Windows printers unchanged: `OneNote (Desktop)`, `Microsoft Print to PDF`, `AnyDesk Printer`. |
| `HW-07` | **`NOT RUN`** | Larger 20-sheet synthetic A4 ADF batch awaits owner-loaded numbered blank sheets. |
| Live Diwan UI hardware scan | **`NOT RUN`** | End-to-end synthetic paper capture via isolated Diwan UI (including Linux Docker → Windows `DiwanScannerHelper.exe` → Ricoh → Linux private PDF) + T19 restore of physically scanned synthetic PDF awaits owner-confirmed synthetic numbered A4 sheets. |
| Office PC (`B`) & Home Server (`C`) | **`NOT RUN`** | Father's Windows 11 PC and Linux home server remain completely untouched until owner authorizes office acceptance. |

### Short Arabic office trial checklist (for later supervised run)
1. تأكد أن كمبيوتر المكتب المقترن (`Windows 11`) مفتوح وموصول بنفس شبكة الراوتر وأن برنامج `DiwanScannerHelper.exe` يعمل ومقترن بالمكتب الصحيح.
2. تأكد أن طابعة `Ricoh Aficio SP 3500SF` تعمل وأنه لا توجد مستندات عملاء فعلية على الزجاج أو في الـ `ADF`.
3. جهّز أوراق `A4` تجريبية مرقمة (`1..20`) — اختبر ورقة واحدة على الزجاج المسطح أولًا ثم `2–3` ورقات ثم `20` ورقة (`HW-07`، وجه واحد فقط، بدون دبلِكس).
4. افتح ملف قضية تجريبي في «ديوان» ← «المستندات والتوكيلات» ← «مسح ضوئي من الاسكانر»، ووافق محليًا من شاشة كمبيوتر المكتب عند ظهور نافذة «السماح بالمسح».
5. راجع المعاينة والترتيب والتدوير (لاحظ أي خط عمودي خفيف ناتج عن غبار عدسة الـ `ADF`) واحفظ `PDF` واحدًا ثم أعد فتحه وتأكد من عدد الصفحات وترتيبها وبقاء إعدادات الطباعة العادية دون تغيير.

---

## Commands actually run + exit status + short output

Environment: `Microsoft Windows NT 10.0.26300.0`, `Node v26.13.0`, `Playwright Version 1.65.0`, isolated PostgreSQL `lawoffice-t20-scanner-pg` (`127.0.0.1:55563`, `postgres:16.8-alpine` tmpfs). Heavy steps serialized via `Local\DiwanT20HeavyChecks` with `NODE_OPTIONS=--max-old-space-size=4096`.

| Command | Exit | Result |
|---|---|---|
| `npm.cmd ci` | `0` | Clean pinned install |
| `npx.cmd prisma migrate deploy` | `0` | 54 migrations applied on disposable PG |
| `tools\ricoh-twain-worker\build.ps1` + `--mode probe` | `0` | Worker built (`0ac6f5c4...`), probe `ok: true, online: true` |
| `npm.cmd run typecheck` | `0` | 0 TypeScript errors |
| `npm.cmd run lint` | `0` | 0 errors, 4 pre-existing warnings |
| `npx.cmd eslint tests/e2e/t11-scanner-capture.spec.ts` | `0` | 0 errors, 0 warnings after CP7 `:visible` selector fix |
| `npm.cmd test` | `0` | **62/62 files, 883 passed, 3 skipped (886)** (`307.07s`) |
| `NODE_ENV=production npm.cmd run build` | `0` | `rel-0.1.0-ea6d171377fe`, all 9 scanner routes built |
| `npx.cmd vitest run tests/integration/t20-scanner-documents.test.ts tests/integration/t11-documents.test.ts` | `0` | **2/2 files, 22/22 passed** (10 scanner + 12 T11, `45.64s`) |
| `PLAYWRIGHT_PORT=3331 SCANNER_ADAPTER_MODE=simulator npm.cmd run test:e2e:t11` | `0` | **14/14 passed** (`3.1m`) — flatbed, 20-page ADF, recovery, upload coexistence, 320/390/768/1440px + 200% zoom |
| `PLAYWRIGHT_PASSKEY_PORT=3332 npm.cmd run test:e2e:passkey` | `0` | **7/7 passed** (`1.2m`) — incl. SW-enabled passkey proof |
| `node scripts/pilot/t20/verify-scanner-t19-backup-restore.mjs` | `0` | **PASS** (`26.59s`), `backupId: bkp-20261229T035027Z-c2713c46`, `resticSnapshotId: 7fdd5f0cd7f22dac41d72b79c5963a9aa7a64f5d4031d4beb66b6a5cb2ad7fd8`, 20-page PDF `sha256Matched: true`, `matterMatched: true`, `proceedingMatched: true`, `identitiesVerifiedCount: 1` |
| `powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/Validate-AntigravityKit.ps1` | `0` | `TaskCards: 23, ProjectSkills: 7, Result: PASS, Issues: 0` (`outputs/Prompt-Skill-Validation.json` restored clean) |
| `Validate-AgencyAgentRouting.ps1` | `NOT RUN` | Requires `pwsh` 7 (not installed on Windows dev PC); runs on GitHub Actions CI |
| Other integration shards & E2E suites outside `t11` + `passkey` | `NOT RUN` locally | Full matrix executes on GitHub Actions CI for this PR |

*(Note: during CP6 test execution, two test-side bugs were found and fixed without weakening assertions: (1) `sanitizePdfTitle` strips non-ASCII Arabic chars so identical deterministic synthetic sheets with Arabic-only titles collided on PDF SHA-256 — resolved by distinct ASCII tokens `pre-${runSuffix}` and `uncertain-${runId}` while keeping `DUPLICATE_CHECKSUM_WARNING` tests intact; (2) mobile `<740px` renders `<select data-testid="matter-tab-select">` instead of desktop tab bar — resolved in `openMatterScanner()` using a `:visible` selector; (3) T19 rehearsal DB names changed to `scanner_src_test` / `scanner_restored_test` to satisfy `TEST_DATABASE_URL` guard.)*

---

## Screenshots (sanitized synthetic data only — kept outside Git)

Generated under `D:\Diwan-T20-Scanner\work\t20-scanner\screenshots\` (gitignored, zero real client content):
- `scanner-desktop-1440.png` (`348,439 B`) — visually inspected: crisp Arabic RTL, `PAGE 01 / 02` & `PAGE 02 / 02` previews, zero clipping
- `scanner-tablet-768.png` (`278,415 B`)
- `scanner-mobile-390.png` (`281,953 B`)
- `scanner-narrow-320.png` (`291,522 B`) — visually inspected: clean vertical stacking at 320px, zero horizontal overflow
- `scanner-zoom-200.png` (`686,303 B`)
- `scanner-error-recovery.png` (`237,972 B`) — visually inspected: clear Arabic disconnect recovery banner & retry button
- `remote-helper-desktop-1440.png` (`218,733 B`) — visually inspected: crisp Arabic RTL, «برنامج المسح على الكمبيوتر غير متصل» badge, «يجب أن يكون كمبيوتر المكتب المقترن مفتوحاً لتشغيل المسح.» amber note, distinct «برنامج الكمبيوتر: غير متصل» / «الماسح: غير متاح» chips
- `remote-helper-tablet-768.png` (`179,374 B`) — visually inspected: clean tablet RTL layout
- `remote-helper-mobile-390.png` (`170,158 B`) — visually inspected: clean mobile stacking, zero scanner-panel overflow
- `remote-helper-narrow-320.png` (`166,196 B`) — visually inspected: clean 320px vertical stacking, zero scanner-panel overflow
- `remote-helper-zoom-200.png` (`424,889 B`) — visually inspected: readable controls; minor non-blocking note that 3-column `<select>` labels slightly narrow at 200% zoom, and Playwright `fullPage` stitch captures sticky shell chrome mid-page while scrolled

---

## Manual demo steps

1. Run in isolated test mode (`NODE_ENV=test`, `SCANNER_ADAPTER_MODE=simulator`, disposable PostgreSQL DB) or on Windows with verified `DiwanTwainWorker.exe` (`SCANNER_ADAPTER_MODE=ricoh_twain_helper`, `SCANNER_HARDWARE_VERIFIED=true`, `SCANNER_TWAIN_WORKER_PATH=<local .exe>`, `SCANNER_TWAIN_WORKER_SHA256=<sha256>`).
2. Open a synthetic matter → Documents & Authorizations tab → «مسح ضوئي من الاسكانر».
3. Verify prominent matter/optional proceeding header, device capabilities (simplex only, A4/300 DPI default), pair device, capture 1 flatbed page or multi-batch ADF pages, preview/rotate/reorder/delete/rescan, check confirmation checkbox, and save.
4. Reopen the finalized PDF from the matter, confirm `NOT_SCANNED_POLICY` badge, exact page order, SHA-256 download match, and unchanged normal upload workflow.

---

## Schema/data migrations

**NONE.** Zero changes to `prisma/schema.prisma`, `prisma/migrations/**`, `next.config.ts`, or `package-lock.json`.

---

## Security / privacy effects

- **0 P0, 0 P1, 0 P2, 2 P3 (non-blocking notes)** on frozen CP9 (`2ffa46bdacf2fca7130882da21c9ce914e55389e`) per independent read-only `agency-application-security-engineer` re-verification (`PASS_WITH_NON_BLOCKING_NOTES`).
- **Resolved CP8 findings (all `RESOLVED` in CP9):** `P2-1a` (cross-challenge pairing DoS / `scryptSync` amplification closed via HKDF+HMAC `pairingLookupHex`, optional `challengeId`, and dual `5/10m` per-client + `10/10m` per-origin caps), `P2-1b` (`SCANNER_TRUST_PROXY_HEADERS` default-false gate), `P3-1` (`400 CORRUPT_PAGE_BYTES` on MIME mismatch), `P3-2` (`assertRemoteHelperWritesAllowed` on all 3 helper mutation routes), `P3-4` (`413`→`OVERSIZED_PAGE`), `P3-5a` (immediate race-free stdout-overflow kill), `P3-5b` (strict `pair/complete` origin match before DPAPI save), `P3-6` (monotonic `pageNumber`), and `P3-NEW-1` (`windows-twain-adapter.ts` `mkdtempSync` lock leak fixed inside `try/finally`).
- **Remaining non-blocking P3 notes:** (1) `P3-3` deferred single-instance stale-lock reclaim TOCTOU note in `src/modules/documents/scanner-storage.ts:982`; (2) `P3-NEW-CP9` deployment/info note that when `SCANNER_TRUST_PROXY_HEADERS=true` is enabled behind a reverse proxy, the proxy must overwrite/strip client-supplied `X-Real-IP` / `X-Forwarded-For` headers (default `false` collapses to `'direct'`).
- **Secret/leak hygiene scan:** 0 leaks, 0 `.exe`/`.dll`/`.dpapi`/`.env`/images/PDFs/logs, 0 MACs/Quick Dial hostnames, 0 wildcard CORS, 0 browser storage APIs across all 34 bridge files (`a89bcb97..2ffa46bd`).
- **Additional operational guidance:** Make `SCANNER_TWAIN_WORKER_SHA256` mandatory with a non-writable install directory ACL before office PC (`B`) deployment; RFC 1918 LAN IP `192.168.1.17` appears in pilot docs (acceptable for private repo; generalize if repo visibility expands).
- **No browser storage exposure:** Scanned pages, pairing codes, confirmation codes, `deviceToken`, and `leaseId` are never stored in `localStorage`, `sessionStorage`, `IndexedDB`, Service Worker caches, public URLs, logs, reports, or Git.
- **No cookie/secret sharing:** Both `DiwanTwainWorker.exe` and `DiwanScannerHelper.exe` receive zero Diwan cookies, auth secrets, or DB URLs; `DiwanScannerHelper.exe` stores its revocable per-device Bearer token in DPAPI (`CurrentUser`) with owner-only NTFS ACL.

---

## Rollback / recovery notes

- Application rollback: revert the PR branch commit(s), set `SCANNER_REMOTE_HELPER_ENABLED=false`, or omit `SCANNER_ADAPTER_MODE` (defaults to `disabled`, hiding/disabling capture safely with zero DB rollback needed because no migrations were added).
- Dev PC driver rollback (optional): uninstall `SP 3500SF/3510SF LAN` (`1.05.0.0`, Publisher `Ricoh`) from Windows Installed Apps; Windows print queues remain untouched.
- Worker & helper binary removal: delete `DiwanTwainWorker.exe`, `DiwanScannerHelper.exe`, and the helper's DPAPI `<state-dir>` (no Windows service, no registry startup key, no firewall rule installed).

---

## Unresolved decisions / remaining owner-only gates

1. Execute `HW-07` (20-sheet numbered synthetic A4 ADF batch) and gently clean the narrow ADF slit glass to remove the faint vertical streak observed in `HW-06`.
2. Execute a supervised end-to-end synthetic paper capture through the isolated Linux Diwan UI (`127.0.0.1:3333`) → Windows `DiwanScannerHelper.exe` → Ricoh → Linux private PDF + T19 restore rehearsal on that physically scanned synthetic PDF.
3. Explicitly approve/run office acceptance on the father's Windows 11 PC (`B`, verifying Ricoh print queue unchanged and mandatory `SCANNER_TWAIN_WORKER_SHA256` pin + non-writable folder ACL) and confirm whether the Linux home server (`C`) connects via the paired Windows PC (remembering that the Windows PC must stay ON).
4. Optional follow-up UX polish: support UTF-16BE BOM Arabic `/Info /Title` encoding in `pdf-assembler.ts` (currently non-ASCII characters are stripped from PDF metadata `/Title` only; database `Document.title` stores full Arabic text cleanly), and review minor `zoom-200` `<select>` label narrowing. (`P3-NEW-1` is already `RESOLVED` in CP8/CP9.)
5. Owner reviews GitHub Actions CI + PR diff and explicitly decides merge/release timing (PR remains **DRAFT**).
