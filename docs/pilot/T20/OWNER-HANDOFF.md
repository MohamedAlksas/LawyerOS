# T20 Phase A — Owner Handoff

## 1. What Is Ready Right Now

- **Existing Persistent Pilot (Untouched in Round 1):** `D:\Lawyer-T20-Pilot` remains at Round 0 revision `14e963b` (`lawoffice-t20-pilot-pg` on `127.0.0.1:55440`, DB `lawoffice_t20_pilot`, `D:\LawOffice-T20-Runtime`, `D:\LawOffice-T20-Evidence`). It was **not** modified, restarted, rebuilt, or reseeded during Round 1.
- **Round 1 Verification Worktree & Evidence (Isolated):** Verified in `D:\Lawyer-T20-R1-Work` on `feature/t20-lawyer-pilot` with fresh runtime/evidence dirs (`D:\LawOffice-T20-R1-Evidence\`, including `ui-before\`, `ui-after\`, `screenshots\`, `pdfs\`, `dry-run-results.json`). Disposable PostgreSQL container `lawoffice-t20-r1-test-pg` (`55441`) is removed after Round 1 verification.
- **Owner Preview Preserved:** Your active preview (`http://127.0.0.1:3001`, `diwan-preview-41-db-1226`, port `12015`, `D:\Diwan-Preview-41-1226`, `D:\Diwan-Preview-41-5bf4946`, `C:\Users\Alksas\AppData\Local\DiwanPreview41-1226`) was never touched, queried, restarted, or modified.
- **Real Synthetic Account & MFA (existing persistent pilot):** `pilot.t20@diwan.test` — credentials reside ONLY in `D:\LawOffice-T20-Runtime\access\PILOT-ACCESS-PRIVATE.md` (never committed or printed).
- **Updated Round 1 Printable Arabic PDFs (outside Git):** `D:\LawOffice-T20-R1-Evidence\pdfs\`
  - `T20-Training-Sessions-AR.pdf`
  - `T20-Observation-Log-AR.pdf`
  - `T20-Daily-Reconciliation-AR.pdf`
- **Round 1 Fixes Delivered on Draft PR #42:**
  - `R1-01` (real two-context concurrent Matter `M4` edit conflict + explicit recovery)
  - `R1-02` (pre-send failure, real server commit before lost response, identical key-hash retry, zero duplicates)
  - `R1-03` (verified start/stop/restart lifecycle helper `pilot-lifecycle.ts`, retired unconditional PID-tree kill, future reconciliation runbook for existing pilot)
  - `R1-04` (strict reference date validation, `UNSAFE_DATE_REUSE` guard, `DATE_ISOLATED` multi-date scoping, persisted date readback verification)
  - `T20-DR-01` (`200%` text scaling header search & `"يحتاج انتباهك"` panel layout fix via container queries + fixed `40px` icon box)
  - `T20-DR-02` (natural `ar-EG` Arabic alert count formatters for draft deadlines, overdue confirmed deadlines, and overdue tasks)
- **Rolling Forward Later (Owner Decision):** After you review and authorize the updated revision, follow `ENVIRONMENT-RUNBOOK.md` Section 5 (safe reconciliation) and Section 6 (fresh date-specific instance or `--reference-date YYYY-MM-DD --dataset-scope date`). Do **not** run destructive resets on `lawoffice_t20_pilot`.

## 2. How to Launch Your First Isolated Login Check

1. Open `D:\LawOffice-T20-Runtime\access\PILOT-ACCESS-PRIVATE.md` locally (do not share or commit it).
2. Enroll the TOTP secret in your authenticator app (or use your preferred password manager).
3. Launch the **cookie-isolated** browser window so port `3001` cookies are untouched:
   ```powershell
   Start-Process "msedge.exe" "--user-data-dir=D:\LawOffice-T20-Runtime\browser-profile --new-window http://127.0.0.1:3200/login"
   ```
4. Sign in with `pilot.t20@diwan.test`, password, and live 6-digit TOTP code.

## 3. Remaining Owner Decisions Required Before Phase B (Observed Pilot)

| Decision | Why Required | Current Status |
|---|---|---|
| **Review & authorize Phase A PR** | Confirms preparation quality before inviting the lawyer | `PENDING` |
| **Lawyer availability & pilot start date** | Starts the real 7–14-day observation clock aligned to court schedule | `PENDING` |
| **Approved devices (desktop / tablet / mobile)** | Determines which physical devices participate in `T20-TC-02..05` | `PENDING` |
| **Two-device private access method** | Needed to test mobile + desktop concurrently over HTTPS without public exposure (see options in `ENVIRONMENT-RUNBOOK.md` Section 7) | `PENDING` |
| **Confirm synthetic vs. reviewed real matters** | Default is synthetic only; real data requires explicit owner & lawyer authorization + production T19 gates | `SYNTHETIC ONLY` |
| **Daily observation availability** | Ensures honest daily logging and paper-vs-digital reconciliation | `PENDING` |
| **Physical printer availability** | Needed to observe real A4 agenda & client statement printing | `PENDING` |
| **Production-only T19 gates (before any T21)** | Live Cloudflare R2 offsite backup/readback, disconnected rotating USB drives, live Worker Cron watchdog alert delivery, production-volume RPO/RTO | `NOT RUN` |

## 4. Explicit Pending Gates

- **Observed lawyer pilot (Phase B):** `NOT RUN`
- **`AC-18` (independent lawyer usability):** `PENDING — ACTUAL LAWYER OBSERVATION REQUIRED`
- **Physical mobile/tablet & screen-reader testing:** `NOT RUN`
- **PR merge / auto-merge:** `NOT AUTHORIZED` (PR stays **Draft** until owner review)
- **`T21` (real migration / go-live):** `NOT STARTED`
