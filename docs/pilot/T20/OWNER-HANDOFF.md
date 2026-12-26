# T20 Phase A — Owner Handoff

## 1. What Is Ready Right Now

- **Isolated Worktree & Branch:** `D:\Lawyer-T20-Pilot` on `feature/t20-lawyer-pilot` (based on `origin/main` `5bf4946226cd9920a7ab93edbeec503e5d2b826f`).
- **Isolated Persistent Pilot Environment:** Loopback-only app at `http://127.0.0.1:3200`, PostgreSQL 16.8 container `lawoffice-t20-pilot-pg` on `127.0.0.1:55440` (`lawoffice_t20_pilot`), private storage at `D:\LawOffice-T20-Runtime\storage\documents`.
- **Owner Preview Preserved:** Your active preview (`http://127.0.0.1:3001`, `diwan-preview-41-db-1226`, port `12015`, `D:\Diwan-Preview-41-1226`, `C:\Users\Alksas\AppData\Local\DiwanPreview41-1226`) was never touched, queried, restarted, or modified.
- **Real Synthetic Account & MFA:** `pilot.t20@diwan.test` provisioned with real Better Auth password + TOTP MFA + recovery codes. Credentials are stored **only** in the private local file below (never in Git, PRs, logs, or screenshots):
  - **Private Access Card:** `D:\LawOffice-T20-Runtime\access\PILOT-ACCESS-PRIVATE.md`
  - **Local Training Session 3 Fixture Files:** `D:\LawOffice-T20-Runtime\fixtures\`
  - **Printable Arabic PDFs (outside Git):** `D:\LawOffice-T20-Evidence\pdfs\`
    - `T20-Training-Sessions-AR.pdf`
    - `T20-Observation-Log-AR.pdf`
    - `T20-Daily-Reconciliation-AR.pdf`
- **Deterministic Synthetic Dataset (`t20-phase-a-v1`):** 5 core active Matters (`M1`–`M5`), 10 Parties (with scoped roles & similar names), 6 Proceedings (incl. linked first instance + appeal), 7 Hearings (incl. 2 unknown-time hearings with `null` time + 1 past result for correction), 5 Tasks, 2 Deadlines (`DRAFT` + manually confirmed `CONFIRMED`), 4 Documents / 5 Versions (incl. real 20-page Arabic PDF & camera JPEG), and verified exact EGP balances (`M1`: `6,000` fees due, `750` reimbursable expense due, `1,500` client advance available; `M2`: `1,000` payment earmarked for reversal drill).
- **Complete Documentation Package:** `docs/pilot/T20/` + submission `docs/reviews/T20-submission.md`.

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
