# Diwan Remote Windows Scanner Helper

User-level, **outbound-only**, 32-bit (`x86`) Windows companion CLI (`DiwanScannerHelper.exe`) compiled with built-in `.NET Framework 4.x` `csc.exe`. Bridges a Linux-hosted Diwan server to the local `Ricoh Aficio SP 3500SF` via `DiwanTwainWorker.exe` without inbound ports, Windows services, autorun entries, CORS changes, CSP exceptions, or Diwan session cookies.

> **Important:** The paired **Windows PC must remain powered ON** and connected while scanning.

## Security Model

- **Zero inbound listener / zero firewall rule / zero Windows service / zero autorun.**
- **DPAPI + NTFS ACL:** Device token (`dwh1.<deviceId>.<secretB64u>`) is stored in `%LOCALAPPDATA%\DiwanScannerHelper\device-credential.dpapi` encrypted with `DataProtectionScope.CurrentUser` and restricted NTFS ACL (inheritance disabled, `FullControl` only for the current user SID). Secrets are never printed to stdout/stderr/logs.
- **TLS 1.2 + `AllowAutoRedirect = false` + `CookieContainer = null`:** Prevents token forwarding on redirects and enforces HTTPS (loopback `http://127.0.0.1` / `localhost` permitted only with explicit `--allow-loopback-http`).
- **Worker integrity pinning:** Validates `--worker-path` is a rooted local drive-letter `.exe`, non-reparse-point, and matches `--worker-sha256` in constant time before every probe/capture.
- **Minimal env + PID watchdog:** Spawns `DiwanTwainWorker.exe` with 9 OS-only env vars (zero device tokens) and kills only the exact child PID tree on timeout (`HW-10` empty-ADF mitigation).
- **Local Arabic RTL consent prompt:** Every hardware scan shows a WinForms `السماح بالمسح` / `إلغاء` modal (`--test-consent` applies strictly to `--test-synthetic-dir`).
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

## Uninstall

1. Stop any running `DiwanScannerHelper.exe` window (`Ctrl+C`).
2. Revoke the device in Diwan Settings and run `--mode unpair`.
3. Delete `DiwanScannerHelper.exe` and `%LOCALAPPDATA%\DiwanScannerHelper`.
4. No service, scheduled task, startup entry, firewall rule, or Ricoh print-queue change exists.