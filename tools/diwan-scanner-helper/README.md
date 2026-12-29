# Diwan Remote Windows Scanner Helper

User-level, **outbound-only**, 32-bit (`x86`) Windows companion CLI (`DiwanScannerHelper.exe`) compiled with built-in `.NET Framework 4.x` `csc.exe`. Bridges a Linux-hosted Diwan server to the local `Ricoh Aficio SP 3500SF` via `DiwanTwainWorker.exe` without inbound ports, Windows services, autorun entries, CORS changes, CSP exceptions, or Diwan session cookies.

> **Important:** The paired **Windows PC must remain powered ON** and connected while scanning.

## Security Model

- **Zero inbound listener / zero firewall rule / zero Windows service / zero autorun.**
- **DPAPI + NTFS ACL:** Device token (`dwh1.<deviceId>.<secretB64u>`) is stored in `%LOCALAPPDATA%\DiwanScannerHelper\device-credential.dpapi` encrypted with `DataProtectionScope.CurrentUser` and restricted NTFS ACL (inheritance disabled, `FullControl` only for the current user SID). Secrets are never printed to stdout/stderr/logs.
- **TLS 1.2 + `AllowAutoRedirect = false` + `CookieContainer = null`:** Prevents token forwarding on redirects and enforces HTTPS (loopback `http://127.0.0.1` / `localhost` permitted only with explicit `--allow-loopback-http`).
- **Worker integrity pinning:** Validates `--worker-path` is a rooted local drive-letter `.exe`, non-reparse-point, and matches `--worker-sha256` in constant time before every probe/capture.
- **Minimal env + temp CWD + PID watchdog:** Spawns `DiwanTwainWorker.exe` with 14 allowlisted OS-only env vars (`SYSTEMROOT`, `WINDIR`, `TEMP`, `TMP`, `LOCALAPPDATA`, `APPDATA`, `USERPROFILE`, `PATH`, `COMPUTERNAME`, `SYSTEMDRIVE`, `PROGRAMDATA`, `ALLUSERSPROFILE`, `OS`, `COMSPEC`; zero device tokens or parent secrets), sets `WorkingDirectory` to `Path.GetTempPath()` so Windows/COM/TWAIN drivers cannot create literal `%SystemDrive%` cache folders in the repo/app directory, and kills only the exact child PID tree on timeout (`HW-10` empty-ADF mitigation).
- **Direct scanning (helper 1.2.0, protocol 2):** Pair the Windows helper with the owner first. Clicking Scan, Append or Rescan from an authorized owner browser, including a phone, can now feed paper immediately. Keep unrelated originals off the glass and feeder. Unpair or exit the helper when it should not accept requests.
- **Zero case metadata on wire:** Server never sends `matterId`, `proceedingId`, `title`, or client names to the helper.

## Build

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\diwan-scanner-helper\build.ps1
```

Default output: `work\t20-scanner\bin\DiwanScannerHelper.exe` (refuses writing inside `src/`, `tools/`, `public/`, `.next/`, or `.git/`).

## Usage

### 1. Pair (prefer stdin so the pairing code is not in process argv)
```powershell
"XXXX-XXXX-XXXX" | .\work\t20-scanner\bin\DiwanScannerHelper.exe --mode pair --origin https://diwan.example.local --device-label "Office Desk PC" --worker-sha256 <64-hex>
```
Match the printed `confirmationCode` visually in Diwan before clicking confirm.

### 2. Run (keep open while scanning; Ctrl+C stops cleanly)
```powershell
.\work\t20-scanner\bin\DiwanScannerHelper.exe --mode run --worker-path C:\DiwanTools\DiwanTwainWorker.exe --worker-sha256 <64-hex>
```

### 3. Status, Diagnostics, Rotate & Unpair
```powershell
.\work\t20-scanner\bin\DiwanScannerHelper.exe --mode status --worker-path C:\DiwanTools\DiwanTwainWorker.exe --worker-sha256 <64-hex>
.\work\t20-scanner\bin\DiwanScannerHelper.exe --mode diagnostics --worker-path C:\DiwanTools\DiwanTwainWorker.exe --worker-sha256 <64-hex>
.\work\t20-scanner\bin\DiwanScannerHelper.exe --mode rotate
.\work\t20-scanner\bin\DiwanScannerHelper.exe --mode unpair
```

## Streaming memory & adaptive compression (1.1.0)

The streaming path introduced in `1.1.0` removes full-page `byte[]` RAM buffering on the 32-bit (`x86`) helper:

- **Streaming SHA-256 and HTTP upload:** `CapturedPage` stores only metadata (`FilePath`, `MimeType`, `ByteLength`, `Sha256`). SHA-256 hashing (`ComputeFileSha256Hex`) and binary page uploads (`SendFileRequest`, 60 s timeout) stream from disk in 64 KiB chunks with exact `ContentLength`, `AllowAutoRedirect = false`, and `CookieContainer = null`.
- **Safe temp lifecycle:** `CaptureWithWorker` hands `workerTempDir` to `RunDaemonMode`, which deletes the directory with retries in a `try`/`finally` block covering capture and sequential uploads (including `401`, cancel, lease loss, and exception paths).
- **Remaining batch budget:** Parses optional `remainingByteBudget` from claimed jobs and passes `--max-total-bytes` (clamped to `1048576..26214400`, defaulting to `25600000` capped against `26214400 - (2048 + maxPages * 1024)`) to `DiwanTwainWorker.exe` (`DocumentImageEncoder.cs` adaptive grayscale/color JPEG + lossless 1-bpp PNG compression).

### Hardware probe caching & heartbeat continuity

- **Probe timeout and cache:** `WorkerProbeTimeoutSec = 45` (50 s watchdog bound) accommodates slow Ricoh TWAIN probes (~26–29 s). Successful/completed probes are cached for `HardwareProbeIntervalSec = 120` across regular idle polls while `ValidateWorkerBinary` still runs on every loop iteration (dropping cached `driverAvailable` / `scannerOnline` to `false` if the worker binary disappears or fails SHA-256 verification).
- **Pre-probe & keepalive heartbeats:** Regular heartbeats run every `HeartbeatIntervalSec = 15`. Before any re-probe when a prior heartbeat has succeeded, the helper sends a pre-probe heartbeat so `lastHeartbeatAt` starts at `0 s` age; during the probe, `RunWorkerWithWatchdog` sends a `20 s` keepalive heartbeat (leaving `15 s` headroom below the server's `35 s` `REMOTE_HELPER_HEARTBEAT_TTL_MS`). A `401` on pre-probe, keepalive, or regular heartbeat stops the helper immediately (terminating any active probe worker) with exit code `4` (`UNAUTHORIZED_STOP`).
- **Fault invalidation:** Capture failures with `DEVICE_OFFLINE` clear cached `scannerOnline` and force an immediate re-probe; `MISSING_DRIVER` clears both `driverAvailable` and `scannerOnline` and forces an immediate re-probe.

## Capture and completion acknowledgements (1.0.1)

Upgrade both ends together. Protocol 1 helpers cannot claim protocol 2 jobs. A direct request can start only within 90 seconds of the owner action. The server checks the initiating session and credential version again before authorizing the start. The helper rejects a job without `startMode: OWNER_REQUEST`. Never retry an uncertain start automatically.
Capture requires a matching server acknowledgement for the job and batch in `CAPTURING`
with a live lease. The helper sends `PROGRESS` about every 20 seconds during a long
capture. It reports zero pages until the worker returns. A rejected renewal stops that
worker. The active-lease TTL remains 90 seconds (with `PROGRESS` renewals every
20 seconds) and the probe timeout remains 45 seconds. Batch duration caps and
default worker timeouts scale boundedly by batch size: flatbed and up to
10-sheet ADF batches keep the 180-second server batch cap from claim (90 s
worker default for flatbed or 1-sheet ADF, 135 s for 2–10-sheet ADF), while
`> 10`-sheet ADF batches scale linearly up to a 480-second server cap
(`maxPages * 18 s`) and a 420-second worker cap (`maxPages * 15 s`, e.g.,
300 s for 20 sheets and 420 s for 35 sheets). `DiwanTwainWorker.cs` accepts
`--timeout-sec` in `5..60` for `probe` (default `15`) and `5..420` for
`capture` (default `90`). An explicit `--timeout-sec` is honored within those
bounds.

Only a matching `READY_FOR_REVIEW` reply produces `JOB_COMPLETED`. On
`PROGRESS_UNCONFIRMED`, check the job in Diwan before feeding paper again.
The helper never automatically repeats an uncertain batch. Exit codes for a single
attempt are 2 for unconfirmed work and 4 for rejected device authentication.

### Isolated Windows verification

Run from the repository root after building the helper. These checks use a temporary
loopback server, synthetic bytes and a sleeping test process. No scanner is required.
The watchdog test takes about two minutes. The shipping build excludes TestWatchdog.cs.

```powershell
node --test tools/diwan-scanner-helper/test-protocol.mjs
Push-Location tools/diwan-scanner-helper
try {
    $exe = [IO.Path]::GetFullPath((Join-Path (Get-Location) '..\..\work\t20-scanner\bin\TestWatchdog.exe'))
    & "$env:WINDIR\Microsoft.NET\Framework\v4.0.30319\csc.exe" /nologo /platform:x86 /r:System.dll /r:System.Drawing.dll /r:System.Security.dll /r:System.Windows.Forms.dll /main:DiwanScannerHelper.TestWatchdog "/out:$exe" DiwanScannerHelper.cs TestWatchdog.cs
    if ($LASTEXITCODE) { throw 'Test build failed' }
    & $exe
    if ($LASTEXITCODE) { throw 'Watchdog test failed' }
} finally {
    Pop-Location
}
```

The T11 CI shard also runs the remote Playwright suite separately with the helper enabled.
This browser run exercises the HTTP protocol and the UI using synthetic requests.
Keep the physical Ricoh and 20-sheet acceptance checks separate.

## Uninstall

1. Stop any running `DiwanScannerHelper.exe` window (`Ctrl+C`).
2. Revoke the device in Diwan Settings and run `--mode unpair`.
3. Delete `DiwanScannerHelper.exe` and `%LOCALAPPDATA%\DiwanScannerHelper`.
4. No service, scheduled task, startup entry, firewall rule, or Ricoh print-queue change exists.
