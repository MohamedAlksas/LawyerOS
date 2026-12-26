# T20 Isolated Pilot Environment Runbook

> **Critical Boundary:** This runbook governs **ONLY** the isolated T20 synthetic pilot resources.
> It must **NEVER** be pointed at the owner's active preview (`127.0.0.1:3001`, container `diwan-preview-41-db-1226`, port `12015`, DB `diwan_preview_41`, `D:\Diwan-Preview-41-1226`, or `C:\Users\Alksas\AppData\Local\DiwanPreview41-1226`).

## 1. Resource Isolation Map

| Resource | Protected Owner Preview (DO NOT TOUCH) | Isolated T20 Persistent Pilot | Disposable T20 Verification (Cleaned Up After Phase A) |
|---|---|---|---|
| **App URL / Port** | `http://127.0.0.1:3001` | `http://127.0.0.1:3200` (loopback only) | Ephemeral `http://127.0.0.1:3210` |
| **PostgreSQL Container** | `diwan-preview-41-db-1226` | `lawoffice-t20-pilot-pg` | `lawoffice-t20-test-pg` (removed after tests) |
| **PostgreSQL Port** | `127.0.0.1:12015` | `127.0.0.1:55440` | `127.0.0.1:55441` |
| **Database Name** | `diwan_preview_41` | `lawoffice_t20_pilot` | `lawoffice_t20_test` |
| **Database Role** | *(protected, untouched)* | `lawoffice_t20_pilot_user` | `lawoffice_t20_test_user` |
| **Git Worktree** | `D:\Diwan-Preview-41-1226` / `-5bf4946` | `D:\Lawyer-T20-Pilot` (`feature/t20-lawyer-pilot`) | Same worktree (read-only code) |
| **Storage Root** | `D:\Diwan-Preview-41-1226\data\documents` | `D:\LawOffice-T20-Runtime\storage\documents` | `D:\LawOffice-T20-Runtime\test-storage\documents` |
| **Browser Profile** | *(owner's regular profile)* | `D:\LawOffice-T20-Runtime\browser-profile` | Ephemeral Playwright contexts |
| **Private Config / Access** | `C:\Users\Alksas\AppData\Local\DiwanPreview41-1226` | `D:\LawOffice-T20-Runtime\config\pilot.env` & `access\PILOT-ACCESS-PRIVATE.md` | `D:\LawOffice-T20-Runtime\config\test.env` |
| **Evidence Directory** | — | `D:\LawOffice-T20-Evidence\` | Same (disposable test screenshots & PDFs) |

## 2. Fail-Closed Environment Guards

Every T20 write/seed/verification script invokes `assertSafeT20Target()` (`scripts/pilot/t20/env-guard.ts`) **before** opening any database write connection or touching storage:
- Rejects missing, malformed, or non-`postgresql://` `DATABASE_URL`.
- Rejects non-loopback DB hosts and non-loopback `BETTER_AUTH_URL`.
- Rejects protected preview ports (`3001`, `12015`), DB names (`diwan_preview_41`, `lawoffice_dev`, `lawoffice_prod`), and protected paths (`diwan-preview`, `diwanpreview`).
- Requires explicit `LAWOFFICE_T20_PILOT_MODE` matching `PILOT_PERSISTENT` or `PILOT_DISPOSABLE_VERIFY`.
- Unconditionally forbids `allowDestructive: true` on `PILOT_PERSISTENT`.
- Unconditionally forbids `PILOT_DISPOSABLE_VERIFY` from targeting `lawoffice_t20_pilot` or port `55440`.
- Rejects `DOCUMENTS_STORAGE_ROOT` inside repository `public/` or `.next/`.

## 3. Cookie Isolation (CRITICAL on Loopback!)

Different ports on `127.0.0.1` (`3001` vs `3200`) **share browser cookies**. Always launch the T20 pilot in its dedicated browser user-data directory so logging into T20 never affects the owner's session on port `3001`:

```powershell
Start-Process "msedge.exe" "--user-data-dir=D:\LawOffice-T20-Runtime\browser-profile --new-window http://127.0.0.1:3200/login"
```

*(Or replace `msedge.exe` with `chrome.exe` using the exact same `--user-data-dir`.)*

## 4. Safe Startup (Persistent T20 Pilot Only)

```powershell
# 1. Start ONLY the T20 pilot PostgreSQL container
docker start lawoffice-t20-pilot-pg

# 2. Load pilot.env into THIS shell session only (never print values) and start Next.js on 127.0.0.1:3200
Set-Location D:\Lawyer-T20-Pilot
Get-Content "D:\LawOffice-T20-Runtime\config\pilot.env" | ForEach-Object {
  if ($_ -match '^\s*([A-Z0-9_]+)=(.*)$') {
    $k = $matches[1]; $v = $matches[2].Trim('"').Replace('\\','\')
    Set-Item -Path "env:$k" -Value $v
  }
}
$proc = Start-Process -FilePath "npx.cmd" -ArgumentList "next","start","-H","127.0.0.1","-p","3200" -WorkingDirectory "D:\Lawyer-T20-Pilot" -WindowStyle Hidden -PassThru
$proc.Id | Set-Content "D:\LawOffice-T20-Runtime\logs\pilot-server.pid"

# 3. Verify readiness (expect HTTP 200)
Invoke-WebRequest -Uri "http://127.0.0.1:3200/api/health/ready" -UseBasicParsing | Select-Object StatusCode,Content
```

## 5. Safe Shutdown (Stops ONLY T20 Pilot Resources)

```powershell
# Stop ONLY the exact recorded PID tree (NEVER stop all node processes!)
$pidFile = "D:\LawOffice-T20-Runtime\logs\pilot-server.pid"
if (Test-Path $pidFile) {
  $targetPid = Get-Content $pidFile
  taskkill /PID $targetPid /T /F
}

# Stop (do NOT remove!) the persistent pilot DB container to preserve all pilot data
docker stop lawoffice-t20-pilot-pg
```

> **Never run:** `docker system prune`, `docker volume prune`, `docker container prune`, `docker compose down -v`, or `Stop-Process -Name node`.

## 6. Preserving Pilot Data & Safe Re-Seeding

- Persistent pilot data lives in Docker volume `lawoffice_t20_pilot_pgdata` and `D:\LawOffice-T20-Runtime\storage\documents`.
- Rerunning `seed-pilot.ts` is idempotent and non-destructive — it never deletes or overwrites lawyer-created records.
- If a fresh dated scenario set is ever desired for a later pilot start date, pass `--reference-date YYYY-MM-DD` only after owner decision; do **not** rewrite previously observed records.

## 7. Recommendation for Future Owner-Approved Two-Device Connectivity

In T20 Phase A, the pilot binds strictly to `127.0.0.1:3200` (zero LAN/public exposure). When the owner later approves testing with a real physical phone alongside the desktop during Phase B, the recommended options are:
1. **Option A (preferred private LAN HTTPS):** `Tailscale Serve` on the owner's private tailnet (HTTPS certificate, zero public internet exposure, `Funnel` disabled).
2. **Option B (local HTTPS reverse proxy):** Local `Caddy` with trusted local CA certificate bound solely to the office Wi-Fi interface and firewall-restricted to the owner's devices (never plain HTTP over LAN because `Secure` cookies and PWA/camera contexts require HTTPS).
3. **Option C (approved staging cloud stack):** The T18/ADR-0006 `Oracle Cloud + Cloudflare Tunnel + Access` architecture once Home Region confidentiality review and owner authorization are completed.

Do not expose port `3200` directly to `0.0.0.0` or open router/firewall ports.
