# T20 Isolated Pilot Environment Runbook

> **Critical Boundary:** This runbook governs **ONLY** the isolated T20 synthetic pilot resources.
> It must **NEVER** be pointed at the owner's active preview (`127.0.0.1:3001`, container `diwan-preview-41-db-1226`, port `12015`, DB `diwan_preview_41`, `D:\Diwan-Preview-41-1226`, `D:\Diwan-Preview-41-5bf4946`, or `C:\Users\Alksas\AppData\Local\DiwanPreview41-1226`).

## 1. Resource Isolation Map

| Resource | Protected Owner Preview (DO NOT TOUCH) | Persistent T20 Pilot (Existing — Untouched in Round 1) | Round 1 Disposable Verification |
|---|---|---|---|
| **App URL / Port** | `http://127.0.0.1:3001` | `http://127.0.0.1:3200` (loopback only) | Ephemeral `http://127.0.0.1:3210` |
| **PostgreSQL Container** | `diwan-preview-41-db-1226` | `lawoffice-t20-pilot-pg` | `lawoffice-t20-r1-test-pg` (removed after Round 1) |
| **PostgreSQL Port** | `127.0.0.1:12015` | `127.0.0.1:55440` | `127.0.0.1:55441` |
| **Database Name** | `diwan_preview_41` | `lawoffice_t20_pilot` | `lawoffice_t20_r1_test` / `lawoffice_t20_dryrun_*_test` |
| **Database Role** | *(protected, untouched)* | `lawoffice_t20_pilot_user` | `lawoffice_t20_r1_user` |
| **Git Checkout / Revision** | `D:\Diwan-Preview-41-1226` / `-5bf4946` | `D:\Lawyer-T20-Pilot` (`14e963b` — untouched) | `D:\Lawyer-T20-R1-Work` (`feature/t20-lawyer-pilot`) |
| **Storage Root** | `D:\Diwan-Preview-41-1226\data\documents` | `D:\LawOffice-T20-Runtime\storage\documents` | `D:\LawOffice-T20-R1-Runtime\storage\documents` |
| **Browser Profile** | *(owner's regular profile)* | `D:\LawOffice-T20-Runtime\browser-profile` | Ephemeral Playwright contexts |
| **Private Config / Access** | `C:\Users\Alksas\AppData\Local\DiwanPreview41-1226` | `D:\LawOffice-T20-Runtime\config\pilot.env` & `access\PILOT-ACCESS-PRIVATE.md` | `D:\LawOffice-T20-R1-Runtime\config\test.env` |
| **Evidence Directory** | — | `D:\LawOffice-T20-Evidence\` (original 17/17 retained) | `D:\LawOffice-T20-R1-Evidence\` (fresh Round 1) |

## 2. Fail-Closed Environment Guards (`scripts/pilot/t20/env-guard.ts`)

Every T20 write, seed, dedicated database creation, lifecycle, or verification script invokes `assertSafeT20Target()` (and `validateDedicatedTestDatabaseTarget()` / `createSafeDedicatedT20Database()` for disposable DB creation) **before** opening any database socket or touching storage:
- Validates both `DATABASE_URL` and `TEST_DATABASE_URL` (when present or required) for `postgresql://`, loopback host, valid port, role, and DB name.
- Rejects protected owner preview ports (`3001`, `12015`), DB names (`diwan_preview_41`, `lawoffice_dev`, `lawoffice_prod`), and protected paths (`diwan-preview`, `diwanpreview`).
- Rejects unexpected inherited ambient PostgreSQL environment variables (`PGHOST`, `PGHOSTADDR`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGSERVICE`, `PGSERVICEFILE`) if they point to protected targets, non-loopback hosts, or conflict with the validated destination.
- Rejects origin mismatches between `BETTER_AUTH_URL` and `LAWOFFICE_T20_APP_URL`.
- In `PILOT_DISPOSABLE_VERIFY`, unconditionally blocks persistent pilot DB (`lawoffice_t20_pilot`), persistent DB port (`55440`), persistent app port (`3200`), and persistent runtime/evidence paths.
- Unconditionally forbids `allowDestructive: true` on `PILOT_PERSISTENT`.
- Rejects `DOCUMENTS_STORAGE_ROOT` inside repository `public/` or `.next/`.

## 3. Cookie Isolation (CRITICAL on Loopback!)

Different ports on `127.0.0.1` (`3001` vs `3200`) **share browser cookies**. Always launch the T20 pilot in its dedicated browser user-data directory so logging into T20 never affects the owner's session on port `3001`:

```powershell
Start-Process "msedge.exe" "--user-data-dir=D:\LawOffice-T20-Runtime\browser-profile --new-window http://127.0.0.1:3200/login"
```

*(Or substitute `chrome.exe` with the exact same `--user-data-dir`.)*

## 4. Verified Startup (`scripts/pilot/t20/pilot-lifecycle.ts`)

Round 2 requires an explicit `LAWOFFICE_T20_PILOT_MODE`, a matching loopback application URL and a built Next.js application. Use `PILOT_PERSISTENT` only on `3200` with database port `55440`. For `PILOT_DISPOSABLE_VERIFY` choose a separate port, database and directory. Clear any unrelated inherited `PORT`. Set the auth and pilot URLs to the same `http://127.0.0.1:<port>` origin. When managing PostgreSQL through this helper, make Docker available on PATH. Persistent mode uses `lawoffice-t20-pilot-pg`. Disposable names follow `lawoffice-t20-test-pg` or `lawoffice-t20-r<number>-test-pg`. The single loopback mapping for container port 5432 must match the validated database port.

Restart checks the replacement environment, build, paths, listener port, mode and managed database identity before taking down the current listener. A preflight refusal preserves the existing instance. Runtime failure after preflight can still require manual recovery. After a failed start, inspect state, listener ownership and the database before retrying.

Unconditional `taskkill /PID ... /T /F` against a stale wrapper PID is **retired**. Use the verified lifecycle helper, which:
1. Refuses to start if a lifecycle state file already exists (`EXISTING_STATE_FILE`) or the target loopback port is already occupied (`PORT_ALREADY_OCCUPIED`).
2. Refuses protected owner preview ports (`3001`, `12015`) and paths (`Diwan-Preview`).
3. Spawns `node node_modules/next/dist/bin/next start -H 127.0.0.1 -p <port>` directly (`windowsHide: true`).
4. Waits for `GET /api/health/ready` HTTP `200`.
5. Resolves the **actual OS TCP listener PID** separately from the wrapper PID, verifies it is a Node.js process spawned by this launch (or its verified descendant), and records `launchId`, `startedAtIso`, `appIdentity`, `mode`, `workingDirectory`, `port`, `wrapperPid`, `wrapperStartTimeIso`, `listenerPid`, `listenerStartTimeIso`, `listenerProcessName`, `readinessUrl`, and optional `databaseContainerName`. **Zero secrets and zero full command lines are stored.**
6. Atomically publishes the state JSON file **only after** readiness and ownership succeed.

```powershell
# 1. Start ONLY the target PostgreSQL container
docker start lawoffice-t20-pilot-pg

# 2. Start the isolated pilot server via verified lifecycle helper
Set-Location D:\Lawyer-T20-Pilot
npx.cmd tsx scripts/pilot/t20/pilot-lifecycle.ts start `
  --env-file D:\LawOffice-T20-Runtime\config\pilot.env `
  --state-file D:\LawOffice-T20-Runtime\logs\pilot-server.json `
  --port 3200 `
  --working-dir D:\Lawyer-T20-Pilot `
  --db-container lawoffice-t20-pilot-pg

# 3. Inspect live ownership & health status (read-only)
npx.cmd tsx scripts/pilot/t20/pilot-lifecycle.ts status `
  --state-file D:\LawOffice-T20-Runtime\logs\pilot-server.json
```

## 5. Verified Shutdown & Restart

Before stopping any process or container, `pilot-lifecycle.ts stop`:
1. Validates the state JSON schema, `appIdentity`, port, working directory, and protected-target blocklist.
2. Re-probes the live TCP listener on `127.0.0.1:<port>` and refuses `STALE_STATE_NO_LISTENER`, `AMBIGUOUS_LISTENER`, or `LISTENER_PID_MISMATCH`.
3. Re-inspects the OS process and verifies **both** process name and creation timestamp match the recorded instance (preventing PID-reuse kills).
4. **Every refusal exits nonzero with zero side effects** (never calls termination or `docker stop`).
5. Confirms the wrapper start time and process ancestry. Requires exact creation times, including subsecond precision where available. On Windows the helper rechecks a pinned process handle and terminates that specific process. Windows termination is not a graceful application drain. Finish any active test operation first.
6. For `--stop-db`, verifies the saved full Docker ID, name, running state and loopback mapping before touching the application and again after confirming the listener closed. It stops by immutable ID. A changed or missing container blocks the operation. After partial failure, preserve the record and inspect both resources manually. A legacy record without binding metadata cannot authorize a stop. Archive it only after confirming the old instance is gone.

```powershell
# Verified app-only shutdown (DB stays running, data & volume preserved)
npx.cmd tsx scripts/pilot/t20/pilot-lifecycle.ts stop `
  --state-file D:\LawOffice-T20-Runtime\logs\pilot-server.json `
  --port 3200 `
  --working-dir D:\Lawyer-T20-Pilot

# Verified app + DB container stop (preserves volume lawoffice_t20_pilot_pgdata!)
npx.cmd tsx scripts/pilot/t20/pilot-lifecycle.ts stop `
  --state-file D:\LawOffice-T20-Runtime\logs\pilot-server.json `
  --port 3200 `
  --working-dir D:\Lawyer-T20-Pilot `
  --stop-db

# Verified restart (stops verified listener, leaves DB running, starts fresh verified instance)
npx.cmd tsx scripts/pilot/t20/pilot-lifecycle.ts restart `
  --env-file D:\LawOffice-T20-Runtime\config\pilot.env `
  --state-file D:\LawOffice-T20-Runtime\logs\pilot-server.json `
  --port 3200 `
  --working-dir D:\Lawyer-T20-Pilot `
  --db-container lawoffice-t20-pilot-pg
```

> **Never run:** `taskkill /PID ... /T /F` from a stale PID file, `Stop-Process -Name node`, `docker system prune`, `docker volume prune`, `docker container prune`, or `docker compose down -v`.

### Future Reconciliation Procedure for Existing Persistent Pilot (NOT Applied in Round 1)

Historical observation from Phase A Round 0: `D:\LawOffice-T20-Runtime\logs\pilot-server.pid` recorded PID `31368`, while the observed listener was PID `2208` and wrapper PID was `22300` (all historical references — **never kill them blindly**). On the Round 1 preflight (`2026-12-27T01:53+02:00`), port `3200` had no listener and PID `2208` was absent, while `lawoffice-t20-pilot-pg` remained running on `127.0.0.1:55440`.

When the project owner later chooses to roll out an approved revision to `D:\Lawyer-T20-Pilot`:
1. Perform read-only inspection first (`Get-NetTCPConnection -State Listen -LocalPort 3200`, `Get-CimInstance Win32_Process` for any reported PID, `docker ps --filter name=lawoffice-t20-pilot-pg`).
2. Confirm no active listener belongs to an unrelated process. If an old manually launched Node listener exists, confirm its exact PID, creation time, and working directory manually before requesting graceful shutdown.
3. Archive (do not silently overwrite) the historical `pilot-server.pid` file as `pilot-server.pid.round0-retired`.
4. Pull/build the owner-approved revision inside `D:\Lawyer-T20-Pilot` (only when explicitly authorized by the owner).
5. Start the server using `pilot-lifecycle.ts start` writing the new verified `pilot-server.json` state file.

### Technical rehearsal cleanup

The 24 workflow checks and five cleanup checks must all succeed. Inspect `CLEANUP-BROWSER`, `CLEANUP-SERVER`, `CLEANUP-PRISMA`, `CLEANUP-POOL` and `CLEANUP-DATABASE` in the new run's JSON. Missing, failed or blocked cleanup prevents PASS. If stopping the server fails, the dedicated database is retained. Reconcile the exact verified listener and owned disposable database before retrying. Never remove an unrelated container or volume. Keep earlier evidence directories intact.

## 6. Date-Correct Synthetic Data & Non-Destructive Future Start Dates (R1-04)

- Persistent pilot data lives in Docker volume `lawoffice_t20_pilot_pgdata` and `D:\LawOffice-T20-Runtime\storage\documents`.
- Same-date reruns of `seed-pilot.ts` are strictly idempotent (`createdInThisRun: 0`) and never delete, move, or overwrite lawyer-created records or previously observed records.
- **`--reference-date YYYY-MM-DD`** is strictly validated as a real Gregorian calendar date (`2026-02-30`, `2026-13-01`, etc. are rejected fail-closed).
- If existing T20 hearings, tasks, or deadlines already exist on a **different** date, default `--dataset-scope single` **fails closed** with `UNSAFE_DATE_REUSE` rather than silently reusing wrong dates.
- **Recommended procedure for a future pilot start date:**
  1. **Preferred:** Provision a fresh isolated date-specific database/instance (e.g., new DB name & runtime folder) and run `seed-pilot.ts --reference-date YYYY-MM-DD`.
  2. **Explicit alternative (same DB only when owner-approved):** Pass `--reference-date YYYY-MM-DD --dataset-scope date` so new parties, matters, hearings, tasks, deadlines, documents, and financial references are cleanly date-scoped (`[YYYY-MM-DD]`, `T20-YYYYMMDD-*`) without touching, moving, or double-counting earlier dates or lawyer-created records.
- Every run reads back **all** persisted hearing, task, and deadline dates/times/statuses from PostgreSQL and records them in `manifest.verifiedDates` (`allMatched: true`).

## 7. Recommendation for Future Owner-Approved Two-Device Connectivity

In T20 Phase A, the pilot binds strictly to loopback (`127.0.0.1`). When the owner later approves testing with a physical phone alongside the desktop during Phase B:
1. **Option A (preferred private LAN HTTPS):** `Tailscale Serve` on the owner's private tailnet (HTTPS certificate, zero public internet exposure, `Funnel` disabled).
2. **Option B (local HTTPS reverse proxy):** Local `Caddy` with trusted local CA certificate bound solely to the office Wi-Fi interface and firewall-restricted to owner devices.
3. **Option C (approved staging cloud stack):** The T18/ADR-0006 `Oracle Cloud + Cloudflare Tunnel + Access` architecture once Home Region confidentiality review and owner authorization are completed.

Do not expose port `3200` directly to `0.0.0.0` or open router/firewall ports.
