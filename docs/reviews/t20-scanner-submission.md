# T20 Workstream C Submission — Ricoh Aficio SP 3500SF Network Scanning & Private Multi-Page Matter Attachments

- **Task ID:** `T20 — Workstream C` (owner-authorized parallel workstream combining Ricoh capability proof and document integration; separate from `docs/reviews/T20-submission.md`)
- **Base commit / snapshot:** Approved baseline `6b43c344c9a3eac1b2294eb836378b5abbf9aedd` (immediately after merged PR #44). Current `origin/main` verified at `4fdcbe98238f2e6167e7b58b3592013efa93151f` (adds PR #47 GHCR CI image mirrors only — zero overlapping files).
- **Branch / upstream / PR:** `feature/t20-scanner-integration` → `origin/feature/t20-scanner-integration` → single Draft PR targeting `main` titled `feat(documents): Ricoh scanner capture and private multi-page matter attachments` (keep DRAFT until physical acceptance gates and owner review complete)
- **Commit chain (CP1 → CP7):**
  - CP1 `daf54e4641e995fb9f04fea79a598a069d6d7db1` — capability record, adapter boundary, simulator, streaming PDF 1.4 assembler, pairing contract
  - CP2 `bf9f175bb3c8f68e663cca9fdd66fa8f2e2d7991` — private scanner staging, crash recovery, 9 scoped API route handlers
  - CP3 `8fb885c9537e66eb8420701926fddfad0225531f` — Arabic RTL scanner capture workflow in matter and documents views
  - CP4a `d82c76fe1afda13fa3efd76ea34622cc84ba9d32` — unit, real PG integration, E2E suites, T19 backup/restore rehearsal, canonical base64url check
  - CP4b `2c5d33a11581e05986e8947563a0f0cc742f19db` — security remediation (stale finalize invalidation, PDF assembler symlink/dimension hardening)
  - CP5 `02b385bdb85790dcd3496d6173c4a3ea597a4a56` — verified Windows 32-bit Ricoh TWAIN worker, `WindowsTwainRicohAdapter`, backend opt-in wiring, updated pilot docs
  - CP6 `ea6d171377fe5d1270630e829863c12704be6b8a` — AppSec P2/P3 hardening (`SaveDib` overflow/cap, UNC/device path rejection, SHA-256 worker pinning, cross-instance single-flight lock, E2E title/tab fixes)
  - CP7 (`HEAD` on this branch; exact pushed SHA recorded in PR description) — E2E `:visible` strict-mode selector fix, T19 rehearsal `_test` DB name fix, and this submission report
- **Verdict:** **`SOFTWARE READY — PHYSICAL ACCEPTANCE PENDING`** (PR kept **DRAFT**; no merge, no deployment, no T21, no AC-18 claim)

---

## Changed files (40 files; zero schema, migration, CSP, lockfile, shared CI, or `outputs/` edits)

- **Pilot capability & acceptance docs (2):**
  - `docs/pilot/T20/RICOH-SP3500SF-CAPABILITY-RECORD.md`
  - `docs/pilot/T20/SCANNER-PHYSICAL-ACCEPTANCE-AR.md`
- **Submission report (1):**
  - `docs/reviews/t20-scanner-submission.md`
- **Windows 32-bit TWAIN worker source (3 — compiled `.exe` stays outside Git):**
  - `tools/ricoh-twain-worker/DiwanTwainWorker.cs`
  - `tools/ricoh-twain-worker/build.ps1`
  - `tools/ricoh-twain-worker/README.md`
- **Scanner domain module (9):**
  - `src/modules/scanner/types.ts`
  - `src/modules/scanner/release-guard.ts`
  - `src/modules/scanner/disabled-adapter.ts`
  - `src/modules/scanner/synthetic-sheet-renderer.ts`
  - `src/modules/scanner/synthetic-simulator-adapter.ts`
  - `src/modules/scanner/pdf-assembler.ts`
  - `src/modules/scanner/pairing-contract.ts`
  - `src/modules/scanner/windows-twain-adapter.ts`
  - `src/modules/scanner/index.ts`
- **Documents integration layer & API routes (14):**
  - `src/modules/documents/scanner-types.ts`
  - `src/modules/documents/scanner-storage.ts`
  - `src/modules/documents/scanner-service.ts`
  - `src/modules/documents/scanner-http.ts`
  - `src/modules/documents/index.ts`
  - `src/app/api/documents/scanner/status/route.ts`
  - `src/app/api/documents/scanner/pairing/route.ts`
  - `src/app/api/documents/scanner/pairing/[pairingId]/route.ts`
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
- **Tests & T19 rehearsal (5):**
  - `playwright.t11.config.ts` (+2 env passthrough lines)
  - `tests/unit/t20-scanner-adapter-and-pdf.test.ts`
  - `tests/integration/t20-scanner-documents.test.ts`
  - `tests/e2e/t11-scanner-capture.spec.ts`
  - `scripts/pilot/t20/verify-scanner-t19-backup-restore.mjs`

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
| Lead (HW / Adapter / Worker) | `agency-software-architect` (`.agents/agents/agency-software-architect.md`) | `4fde99d0-203a-496e-8bc2-bef9e10979bd` | `.agents/skills/engineering-software-architect/SKILL.md` (`77c26fb9f7072ac351e864446e97c9c9ca6ca0de91183f3d42c95b60202daa8b`) | `docs/pilot/T20/*`, `src/modules/scanner/*`, `tools/ricoh-twain-worker/*` | Base `6b43c34` → CP1 `daf54e4`, CP4b `2c5d33a`, CP5 `02b385b`, CP6 `ea6d171` | Built capability record, fail-closed release guard, simulator, streaming PDF 1.4 assembler, pairing contract, `DiwanTwainWorker.cs` (`bw` 8-bit PNG, color JPEG q=85, `AbandonedMutexException`), `WindowsTwainRicohAdapter` (external watchdog PID/tree kill), and resolved CP5 `P2-1`, `P2-2`, `P2-3`, `P3-1`–`P3-5`. |
| Lead (Backend Integration) | `agency-backend-architect` (`.agents/agents/agency-backend-architect.md`) | `2f2fd237-46be-47c7-b23c-31c41617bb39` | `.agents/skills/engineering-backend-architect/SKILL.md` (`05a2fd1cbc4e1c05147b3574fe4cad69a08e851a72d43a4591427df6bd061aaf`) | `src/modules/documents/scanner-*.ts`, `src/modules/documents/index.ts`, `src/app/api/documents/scanner/**` | Base `6b43c34` → CP2 `bf9f175`, CP4b `2c5d33a`, CP5 `02b385b` | Implemented private staging, pairing, crash recovery, 9 routes reusing T11 `beginUpload`→`uploadAttemptBytes`→`finalizeUpload`, P1-1 stale finalize invalidation + page snapshot hashing, P3-1/P3-2/P3-5 fixes, and opt-in `ricoh_twain_helper` wiring keeping `simulatedFault` strictly simulator-only. |
| Lead (Arabic RTL UI) | `agency-frontend-developer` (`.agents/agents/agency-frontend-developer.md`) | `6445b002-2460-4b60-9c7e-dbcc7e377ec7` | `.agents/skills/engineering-frontend-developer/SKILL.md` (`69d473c132831e0861bbf3cc50bb933c1dc231d74872b08731c3b453d79925f0`) | `src/components/documents/scanner-*.ts*`, `documents-view.tsx`, `matter-detail-client.tsx`, `matters/[id]/page.tsx`, `documents/page.tsx` | Base `6b43c34` → CP3 `8fb885c` | Delivered Egyptian Arabic RTL scanner panel, deliberate confirmation, preview/rotate/reorder/delete/rescan/cancel/retry, matter/proceeding prominence, `bdi` isolation, zero browser storage of pages, and fixed `react-hooks/set-state-in-effect` lint error. |
| Lead (Tests & Recovery) | `agency-test-automation-engineer` (`.agents/agents/agency-test-automation-engineer.md`) | `ffbb3662-aa50-4487-802f-b2add59fc59f` | `.agents/skills/testing-test-automation-engineer/SKILL.md` (`af5a9b7ef8ecedf45988ae39ee169050b036037466a4d7fc4bf476fad847cab4`) | `tests/unit/t20-scanner-adapter-and-pdf.test.ts`, `tests/integration/t20-scanner-documents.test.ts`, `tests/e2e/t11-scanner-capture.spec.ts`, `playwright.t11.config.ts`, `scripts/pilot/t20/verify-scanner-t19-backup-restore.mjs` | Base `6b43c34` → CP4a `d82c76f`, CP4b `2c5d33a`, CP5 `02b385b`, CP6 `ea6d171` | Wrote 25 unit tests (incl. CP6 UNC/SHA-256/lock/watchdog regressions), 10 PG integration tests (incl. P1-1), 4 E2E specs (mobile-390/tablet-768/desktop-1440), T19 20-page backup/restore script, fixed `preTitle`/`uncertainTitle` ASCII collisions and mobile `<select>` navigation. |
| Support (Read-Only AppSec) | `agency-application-security-engineer` (`.agents/agents/agency-application-security-engineer.md`) | `4144fcb7-aab6-410d-a5b3-484dafd15892` | `.agents/skills/security-appsec-engineer/SKILL.md` (`77c29a754e6c25b97f189c06d8459b02fd29f4d8de8602ca53740f4c92a1f259`) | Read-only audit across all commits | Frozen SHAs `d82c76f`, `2c5d33a`, `02b385b`, `ea6d171` | `d82c76f`: `CHANGES_REQUIRED` (P1-1, P2-1, P2-2, P3s) → re-verified `2c5d33a`: **`PASS_WITH_NON_BLOCKING_NOTES`** (0 P0/P1/P2). `02b385b`: `PASS_WITH_NON_BLOCKING_NOTES` (0 P0/P1, 3 P2s, 6 P3s) → re-verified `ea6d171`: **`PASS_WITH_NON_BLOCKING_NOTES`** (0 P0, 0 P1, 0 open P2; all CP5 P2/P3 `RESOLVED`; 1 minor non-blocking `P3-NEW-1`). |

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
| Live Diwan UI hardware scan | **`NOT RUN`** | End-to-end synthetic paper capture via isolated Diwan UI (`127.0.0.1:3331`) + T19 restore of physically scanned synthetic PDF awaits synthetic numbered sheets. |
| Office PC (`B`) & Home Server (`C`) | **`NOT RUN`** | Father's Windows 11 PC and Linux home server remain completely untouched until owner authorizes office acceptance. |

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
- `scanner-zoom-200.png` (`688,678 B`)
- `scanner-error-recovery.png` (`238,047 B`) — visually inspected: clear Arabic disconnect recovery banner & retry button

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

- **0 P0, 0 P1, 0 open P2** on frozen CP6 (`ea6d171`) per `agency-application-security-engineer`.
- **Non-blocking `P3-NEW-1` note:** `src/modules/scanner/windows-twain-adapter.ts:744–746` calls `fs.mkdtempSync` after `locks.add(this.workerLockKey)` and just before `try { ... } finally { locks.delete(...) }`; move `mkdtempSync` inside `try` in a follow-up hardening commit if desired so a `%TEMP%` failure cannot leave the in-memory lock set.
- **Additional non-blocking residual notes:** Make `SCANNER_TWAIN_WORKER_SHA256` mandatory with a non-writable install directory ACL before office PC (`B`) deployment; RFC 1918 LAN IP `192.168.1.17` appears in pilot docs (acceptable for private repo; generalize if repo visibility expands); `.NET Framework 4.x` `Path.IsPathRooted("\\foo")` returns `true` only for standalone CLI invocations (Node adapter always passes `C:\...`).
- **No browser storage exposure:** Scanned pages are never stored in `localStorage`, `IndexedDB`, Service Worker caches, public URLs, logs, reports, or Git.
- **No cookie/secret sharing:** Worker child env allows only 9 OS keys; zero Diwan cookies, auth secrets, or DB URLs pass to `DiwanTwainWorker.exe`.

---

## Rollback / recovery notes

- Application rollback: revert the PR branch commit(s) or omit `SCANNER_ADAPTER_MODE` (defaults to `disabled`, hiding/disabling capture safely with zero DB rollback needed because no migrations were added).
- Dev PC driver rollback (optional): uninstall `SP 3500SF/3510SF LAN` (`1.05.0.0`, Publisher `Ricoh`) from Windows Installed Apps; Windows print queues remain untouched.
- Worker binary removal: delete `DiwanTwainWorker.exe` (no Windows service, no registry startup key, no firewall rule installed).

---

## Unresolved decisions / remaining owner-only gates

1. Execute `HW-07` (20-sheet numbered synthetic A4 ADF batch) and gently clean the narrow ADF slit glass to remove the faint vertical streak observed in `HW-06`.
2. Execute a supervised end-to-end synthetic paper capture through the isolated Diwan UI (`127.0.0.1:3331`) + T19 restore rehearsal on that physically scanned synthetic PDF.
3. Explicitly approve/run office acceptance on the father's Windows 11 PC (`B`, verifying Ricoh print queue unchanged and mandatory `SCANNER_TWAIN_WORKER_SHA256` pin + non-writable folder ACL) and confirm whether the Linux home server (`C`) remains unused for scanning (Option A unavailable).
4. Optional follow-up UX polish: support UTF-16BE BOM Arabic `/Info /Title` encoding in `pdf-assembler.ts` (currently non-ASCII characters are stripped from PDF metadata `/Title` only; database `Document.title` stores full Arabic text cleanly), and close `P3-NEW-1`.
5. Owner reviews GitHub Actions CI + PR diff and explicitly decides merge/release timing (PR remains **DRAFT**).
