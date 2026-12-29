# Diwan Ricoh Aficio SP 3500SF — 32-bit Windows TWAIN Worker

Minimal, auditable, user-level **32-bit (`x86`)** CLI helper compiled from `DiwanTwainWorker.cs` and `DocumentImageEncoder.cs` using the built-in Windows `.NET Framework 4.x` compiler (`C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe`) and built-in WPF/WIC assemblies (`PresentationCore.dll`, `WindowsBase.dll`, `System.Xaml.dll`). Zero third-party SDKs, zero NuGet packages, zero background services.

## Why 32-bit (`x86`)?

Ricoh's official **Network TWAIN Driver Ver. 1.05** (`C:\Windows\twain_32\Ricoh\SP3500SFN\GKETPTL.ds`, ProductName `SP 3500SF/3510SF LAN`) is a 32-bit TWAIN 1.9 Data Source. It installs cleanly on Windows 11 `x64`, but can **only** be loaded by a 32-bit (`x86`) scanning process — never directly by 64-bit Node.js or 64-bit browsers.

## Security & Least-Privilege Model

- **User-level CLI only:** Invoked per request by `src/modules/scanner/windows-twain-adapter.ts` (`shell: false`, `windowsHide: true`, sanitized minimal environment — no `BETTER_AUTH_SECRET`, no `DATABASE_URL`, no session cookies).
- **No Windows service / no SYSTEM privilege / no startup entry.**
- **No open LAN listener / no firewall exception / no wildcard CORS / no browser CSP exception.**
- **Single-instance lock (`Local\DiwanRicohTwainDeviceLock`):** Honors Ricoh `COLCFG.INI` (`"Multiple accesses to Scan Manager are not allowed"`). Handles `AbandonedMutexException` so a previous watchdog termination never deadlocks subsequent scans.
- **Zero retained document data:** Captures strictly into a private per-capture temp directory that the Node adapter deletes in `finally`.

## Measured Driver Quirks Handled

1. **Empty-ADF internal hang (`HW-10`):** On an empty ADF tray, `GKETPTL.ds` can block internally past the WinForms message-loop timeout. `DiwanTwainWorker.cs` includes an internal timer, **and** `windows-twain-adapter.ts` enforces an **external child-process watchdog PID kill** (`taskkill.exe /PID <pid> /T /F` after grace) so the host never hangs and the scanner recovers cleanly.
2. **Color 24-bpp `ICAP_BITDEPTH` quirk (`HW-04`):** Setting `ICAP_BITDEPTH=24` for `TWPT_RGB` returns `RC=1 CC=10` (`TWCC_BADVALUE`). The worker skips `ICAP_BITDEPTH` for `color`, letting the driver auto-select 24-bpp RGB.
3. **Adaptive document compression (`DocumentImageEncoder.cs`):** Physical Ricoh 3-page grayscale scans at 300 DPI (`2481×3507`) previously inflated to ~13 MiB when stored as indexed PNGs and expanded to 24-bpp RGB `/FlateDecode`. With `--format auto` (default):
   - Direct `BI_RGB` DIB decoding avoids GDI+ bloat and handles bottom-up/top-down orientation and palette luminance normalization (normal and inverted palettes).
   - `bw` emits true lossless **1-bpp Grayscale PNG** (`ColorType = 0, BitDepth = 1`, `pHYs` DPI, best of PNG filter 0 vs filter 2).
   - `gray` emits true **1-channel `Gray8` JPEG** via WIC `JpegBitmapEncoder` (`/DeviceGray`) followed by lossless pure-C# **Annex K.2 optimal Huffman re-encoding**, guarded against the `.NET Framework 4.x` WPF `QualityLevel = 75` bug (`75 -> 76`, since `75` silently encodes at `Q=90`). Adaptive quality ladder from original raw `Gray8`: `{80, 76, 70}` (`maxPages <= 10`) or `{76, 70}` (`maxPages > 10`), hard floor `70`. Ultra-clean/binary pages (`>= 90%` exact `0`/`255` and average horizontal diff `< 1.0`) also test lossless `png-gray8` and keep PNG if smaller.
   - `color` emits **3-channel 4:2:0 YCbCr JPEG** (`/DeviceRGB`) with the same `75 -> 76` guard and Annex K.2 optimal Huffman re-encoding; adaptive ladder `{82, 78, 74}` (`maxPages <= 10`) or `{78, 74}` (`maxPages > 10`), hard floor `74`.
   - Optional CLI args: `--max-total-bytes <1048576..26214400>` (default `25600000`) and `--jpeg-quality <60..95>`. Additive JSON page fields: `encoding`, `quality`, `components`, `bitsPerComponent`, `compressionAttempts`.
   - Explicit `--format png` emits true `png-1bpp`, `png-gray8`, or `png-rgb24` (never indexed `ColorType=3`). Explicit `--format jpeg` emits 1-channel `jpeg-gray8` for `bw`/`gray` and `jpeg-rgb` for `color`.
4. **No double-read on save:** `DiwanTwainWorker.cs` writes encoded bytes with `FileMode.CreateNew` + `Flush()` and reuses the in-memory SHA-256 without `File.ReadAllBytes`.
5. **Simplex only (`CAP_DUPLEX = 0`):** Duplex scanning is NOT supported on SP 3500SF.
6. **Locale-safe JSON:** All JSON numbers use `CultureInfo.InvariantCulture`.

## Build

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\ricoh-twain-worker\build.ps1
```

Default output (refuses writing inside `src/` or `tools/`):
`work\t20-scanner\bin\DiwanTwainWorker.exe`

You can specify an explicit path outside `src/` and `tools/` using `-OutPath <path-to-exe>`.

## Verify (Without Printing or Changing Printer Queues)

```powershell
.\work\t20-scanner\bin\DiwanTwainWorker.exe --mode probe --match "SP 3500SF" --timeout-sec 15
```

Expected single-line JSON output when the unit is reachable:
`{"ok":true,"mode":"probe","driverAvailable":true,"online":true,"productName":"SP 3500SF/3510SF LAN",...,"supportsDuplex":false,"maxAdfSheets":35,"errorCode":null,"error":null}`

## Uninstall

1. Stop any active scan request and remove `work\t20-scanner\bin\DiwanTwainWorker.exe` (or the custom `-OutPath` file).
2. Unset `SCANNER_HARDWARE_VERIFIED` and `SCANNER_TWAIN_WORKER_PATH` and keep `SCANNER_ADAPTER_MODE=disabled`.
3. No service, scheduled task, startup entry, firewall rule, or printer-queue change was created by this worker, so the Windows Ricoh print queue remains completely untouched.