# Ricoh Aficio SP 3500SF — Scanner Capability & Integration Record

> **Verification Date:** `2026-12-29`
> **Model Scope:** `Ricoh Aficio SP 3500SF` **only** (NOT sibling `SP 3510SF`)
> **Dev PC Measured Hardware Evidence Status:** `VERIFIED ON WINDOWS 11 DEV PC (AMD64, IsAdmin=False)` — `HW-01`..`HW-06`, `HW-08`..`HW-11` PASS
> **Pending / `NOT RUN` Scope:** `HW-07` (20-sheet synthetic ADF batch), live `Linux → Windows → Ricoh` remote-helper physical run, Father's Windows 11 office PC (`B`), Linux home server (`C`)
> **Production / Live Office Authorization:** `NOT AUTHORIZED` — Keep PR draft until `HW-07`, office PC verification, and owner review complete

This record strictly separates **(1) Official Vendor Documentation**, **(2) Transport Options & Architecture**, and **(3) Measured Device Evidence** (sanitized: zero MAC addresses, zero hostnames, zero real client document text).

---

## 1. Official Vendor Documentation

**Primary vendor sources (checked `2026-12-29`):**
- Ricoh Global Support Portal & Downloads: `https://support.ricoh.com/`
- Official Ricoh **Network TWAIN Driver Ver. 1.05**: `https://support.ricoh.com/bb/pub_e/dr_ut_e/0001322/0001322004/V105/z92653L10.exe`
- Official Ricoh Aficio SP 3500SF / SP 3510SF specification sheets (filtering strictly for **SP 3500SF**)

### 1.1 Exact Model Disambiguation (`SP 3500SF` ≠ `SP 3510SF`)

> **Critical rule:** Do **not** infer `SP 3500SF` capabilities from sibling model `SP 3510SF`.

| Attribute | **Ricoh Aficio SP 3500SF** (Confirmed Unit) | Ricoh Aficio SP 3510SF (Sibling — Out of Scope) |
|---|---|---|
| Device Class | Monochrome laser MFP, full-color CCD scanner | Monochrome laser MFP, full-color CCD scanner |
| Document Feeder | **35-sheet simplex ADF** | 50-sheet ARDF (reversing duplex feeder) |
| Native Duplex Scanning | **NOT supported** (measured `CAP_DUPLEX = 0`, `TWDX_NONE`) | Supported via ARDF |
| Enforced in Diwan Code | `maxAdfSheets: 35`, `supportsDuplex: false` | Must NOT be assumed for SP 3500SF |

### 1.2 Documented Hardware Specifications (`SP 3500SF`)

| Capability | Official Spec / Measured Constraint | Diwan Default / Enforcement |
|---|---|---|
| Optical scan resolution | Up to `1,200 × 1,200 dpi` (`ICAP_X/YRESOLUTION` `75..19200`) | Default `A4, 300 DPI`; adapter allows `150 / 200 / 300` |
| Platen flatbed max size | Up to `8.5" × 11.69"` (Letter / A4) | `A4` enforced in `WindowsTwainRicohAdapter`; `pageCount === 1` |
| ADF max size & capacity | Up to `8.5" × 14"` (Legal), **35-sheet simplex** | `1..35` sheets per ADF pull request (`A4` active default) |
| Duplex scanning | **NOT supported** (`CAP_DUPLEX = 0` confirmed live) | `supportsDuplex: false` |
| Color modes | Color, Grayscale, Monochrome (`ICAP_PIXELTYPE` `[0,1,2]`) | Default `GRAYSCALE` (PNG); `COLOR` uses JPEG q=85 (`auto`) |
| Physical interfaces | `10/100Base-TX Ethernet LAN`, `USB 2.0` | Ethernet LAN verified at `192.168.1.17` (`100 Mbps Full Duplex`) |
| Device push destinations | Scan-to-Email, Scan-to-Folder (SMB), Scan-to-FTP, Scan-to-USB | Passive SMB/FTP push excluded as silent pull substitute |

### 1.3 Driver & Protocol Facts

- **Driverless protocols unavailable (measured):** `GET /eSCL/ScannerCapabilities` returned `404 Not Found`; `WIA.DeviceManager` reported `0` devices; `Get-PnpDevice -Class Image` reported `0` devices.
- **Official Windows 11 64-bit (`x64`) Network TWAIN Driver Ver. 1.05 (verified live):**
  - Package: `z92653L10.exe` (`14,076,576` bytes, SHA-256 `a7f0b29298e08b2972686fd454055ff94c8bcff152b3599da1b082e8f2d9e3e2`)
  - Authenticode: `Valid`, publisher `RICOH Company, Limited`, DigiCert SHA2 Assured ID Code Signing CA, Thumbprint `AE9CDE2DA7ECA35925499DE50561A5F4A629EC0F`
  - Install: UAC `exit=0`, no reboot required
  - Installed Data Source: `C:\Windows\twain_32\Ricoh\SP3500SFN\GKETPTL.ds` (`ProductName: "SP 3500SF/3510SF LAN"`, Proto `1.9`, Ver `1.5`, **32-bit `x86` host required**)
  - USB TWAIN/WIA Driver Ver. 1.06: USB only, NOT LAN (not installed/used).
- **Linux SANE:** Direct LAN pull from the Linux home server remains `NOT RUN` (no modern official SANE driver expected).

---

## 2. Transport Options & Implemented Architecture

### Option A — Driverless Network Pull (`eSCL` / `WIA` / `Image` PnP)
- **Measured on dev PC (`2026-12-29`):** **Unavailable** (`404` on `/eSCL/ScannerCapabilities`, `0` WIA devices, `0` PnP Image devices).
- **Linux home server (`C`):** Direct LAN check with Windows PC powered off remains `NOT RUN`.

### Option B — Official Ricoh Network TWAIN Ver. 1.05 + User-Level 32-bit Worker (**VERIFIED ON DEV PC**)
- **Worker binary:** `tools/ricoh-twain-worker/DiwanTwainWorker.cs` compiled with built-in `.NET Framework 4.x` `csc.exe /platform:x86` via `tools/ricoh-twain-worker/build.ps1` (zero third-party SDKs/NuGet, user-level CLI, no Windows service, no `SYSTEM` privilege, no startup entry, no open LAN listener, no wildcard CORS, no CSP exception, no Diwan session cookies).
- **Adapter:** `src/modules/scanner/windows-twain-adapter.ts` (`WindowsTwainRicohAdapter`) enforces:
  - Fail-closed `release-guard.ts` activation requiring ALL FOUR gates: `SCANNER_ADAPTER_MODE=ricoh_twain_helper`, `process.platform === 'win32'`, `SCANNER_HARDWARE_VERIFIED=true`, and valid absolute non-symlink regular `.exe` at `SCANNER_TWAIN_WORKER_PATH`.
  - Single-flight JS lock + worker named mutex `Local\DiwanRicohTwainDeviceLock` (honoring Ricoh `COLCFG.INI` single-instance rule; handles `AbandonedMutexException` after watchdog kill).
  - Sanitized minimal child env (`SystemRoot`, `WINDIR`, `TEMP`, `TMP`, `LOCALAPPDATA`, `APPDATA`, `USERPROFILE`, `PATH`, `COMPUTERNAME` only — zero secrets/tokens).
  - `shell: false`, `windowsHide: true`, 1 MiB stdio cap, private per-capture temp dir deleted in `finally`, containment + non-symlink + `O_NOFOLLOW` + MIME magic-byte + SHA-256 verification.
  - **External child-process watchdog PID/tree kill (`taskkill.exe /PID <pid> /T /F`)** mitigating the measured `HW-10` empty-ADF driver hang.
  - `--format auto`: lossless PNG for `gray`/`bw` (converting 1-bpp/4-bpp DIBs to 8-bpp grayscale PNG for `pdf-assembler.ts` `bitDepth === 8` compatibility) and **JPEG quality 85** for `color` (avoiding ~12.2 MB/page raw color PNG bloat).
  - Skips `ICAP_BITDEPTH=24` for `TWPT_RGB` (driver returns `RC=1 CC=10` `TWCC_BADVALUE` and auto-selects 24-bpp RGB).

### Option C — Outbound-Only Remote Windows Helper Bridge (for Linux-Hosted Diwan)
- **Architecture ADR & CLI:** See [`REMOTE-WINDOWS-HELPER-ARCHITECTURE.md`](./REMOTE-WINDOWS-HELPER-ARCHITECTURE.md) and [`tools/diwan-scanner-helper/`](../../../tools/diwan-scanner-helper/).
- **Operational requirement:** In `remote_windows_helper` mode, the paired **Windows PC must remain powered ON** with `DiwanScannerHelper.exe` running. Every hardware scan requires explicit local user confirmation (**Allow / Cancel** WinForms dialog).
- **Security boundary:** Outbound-only HTTPS/TLS 1.2 (`AllowAutoRedirect = false`, zero inbound listener, zero CORS/CSP changes, DPAPI + owner-only NTFS ACL, pinned worker SHA-256, Bearer-only token independent of Diwan cookies, zero case/client metadata sent to the helper).
- **Status:** Live `Linux → Windows → Ricoh` physical end-to-end run remains **`NOT RUN`**.

### Excluded Passive Approach — Scan-to-Folder (SMB) / Scan-to-FTP
- Passive device push to shared folders/FTP is NOT direct pull scanning into Diwan and remains excluded.

---

## 3. Measured Device Evidence (`2026-12-29`, Sanitized Dev PC — `AMD64`, `IsAdmin=False`)

> **Privacy note:** Sheets tested in `HW-02`..`HW-06`/`HW-09` were incidentally real legal documents. All raw images and assembled PDFs were deleted immediately after technical measurement. Zero document content, zero MAC addresses, and zero hostnames are recorded here.

| Check ID | Scope | Status | Sanitized Measured Result |
|---|---|---|---|
| `HW-01` | LAN reachability & exact model identity | `PASS` | Ping `192.168.1.17` OK (`68 ms`, `5 ms`). Web Image Monitor (`http://192.168.1.17/main.asp?Lang=en-us`, `Server: GoAhead-Webs`) confirmed exact model `RICOH Aficio SP 3500SF` (NOT `SP 3510SF`), Network Version `E0.10`, Ethernet `100 Mbps Full Duplex`, Tray 1 `A4 Plain Paper`. |
| `Option A` | Driverless scan capability probe | `UNAVAILABLE` | `GET /eSCL/ScannerCapabilities` → `404 Not Found`; `WIA.DeviceManager` = `0` devices; `Get-PnpDevice -Class Image` = `0` devices. |
| `Option B` | Network TWAIN Ver. 1.05 install & caps | `PASS` | `z92653L10.exe` (`14,076,576 B`, SHA-256 `a7f0b29298e08b2972686fd454055ff94c8bcff152b3599da1b082e8f2d9e3e2`, Authenticode `Valid`, `RICOH Company, Limited`). DS `C:\Windows\twain_32\Ricoh\SP3500SFN\GKETPTL.ds` (`SP 3500SF/3510SF LAN`, Proto `1.9`, Ver `1.5`). `CAP_DUPLEX=0` (`TWDX_NONE`); `CAP_AUTOFEED`/`CAP_FEEDERLOADED` return `RC=1 CC=13`; `ICAP_X/YRESOLUTION` `75..19200` (default `300`); `ICAP_PIXELTYPE` `[0,1,2]`. |
| `HW-02 + HW-03` | Flatbed A4 300 DPI Grayscale (`ShowUI=0`) | `PASS` | `exit=0`, `29,699 ms`, `2481×3507`, `Format8bppIndexed`, `300×300 DPI`, `1,175,426 B`, SHA-256 `2443ad015b27766857ed6999f506f0d29f68d9fb66c95ed03ce60df940db003c`. |
| `HW-04` | Flatbed A4 300 DPI Color (`ShowUI=0`) | `PASS` | `exit=0`, `19,764 ms`, `2481×3507`, `Format24bppRgb`, `300×300 DPI`, `12,783,490 B` PNG, SHA-256 `1fb038c8f2154570ae763fc8b6853d10689a4d77f0dbf3fd1df4925c7a992850`. `ICAP_BITDEPTH=24` returned `RC=1 CC=10`; `ICAP_PIXELTYPE=2` auto-selects 24-bpp RGB. ~12.2 MB/page PNG justifies JPEG q=85 for color captures. |
| `HW-05` | ADF multi-page 300 DPI Grayscale (`ShowUI=0`) | `PASS` | `exit=0`, `37,985 ms`, 2/2 pages (`CAP_FEEDERENABLED=1`, `CAP_XFERCOUNT=-1`, `MSG_ENDXFER rc=0 count=1` then `count=0`, clean close). Page 1: `1,132,332 B` (`244151ca50c639ed8d1991fd90bb4ce5424c5343780e5f2d5592dd0e91808592`); Page 2: `1,180,744 B` (`4953eac1d795ff00fc14ce4d7d7540010293e02a49e7690d8a2825ec637eb5e5`). |
| `HW-06` | Orientation & image quality check | `OBSERVED` | Both ADF sheets captured rotated `180°` relative to feed direction (confirms need for Diwan's rotation controls). Thin vertical dark streak noted (likely dust on narrow ADF slit glass). All raw images and PDFs deleted immediately after measurement. |
| `HW-07` | Larger 20-sheet synthetic A4 ADF batch | `NOT RUN` | Pending supervised synthetic numbered batch test. |
| `HW-08` | PDF assembly (`assembleScannedPagesToPdfFile`) | `PASS` | Flatbed 2-page (gray+color) `%PDF-1.4` `14,773,628 B` (SHA-256 `0908698772d406b623022ca8ed57f11c408aede8802a1d4500d59ff27158e881`, `pageMarkers=[1,2]`, `rotations=[0,0]`). ADF 2-page gray `%PDF-1.4` `4,232,370 B` (fits default 25 MB limit, SHA-256 `280ba074b6d5911d12093cd617558921b3cabca22e06e822add4bd6f7d79ff3d`, `pageMarkers=[1,2]`, `rotations=[0,0]`). |
| `HW-09` | Arabic text readability at 300 DPI | `PASS` | Sharp portrait A4 Arabic text at 300 DPI. |
| `HW-10` | Empty-ADF recovery & driver hang quirk | `QUIRK + MITIGATED` | On empty ADF tray, `GKETPTL.ds` blocked internally even after WinForms 30s timeout fired (`>44s` extra wait, zero partial files). External child-process watchdog kill recovered the scanner cleanly (`twain-probe.exe --caps` exit `0`, `MSG_OPENDSM RC=0`, `MSG_CLOSEDSM RC=0`). Enforced via external PID/tree kill in `windows-twain-adapter.ts`. |
| `HW-11` | Existing Windows printers unchanged | `PASS` | `OneNote (Desktop)`, `Microsoft Print to PDF`, `AnyDesk Printer` intact before and after. |
| `Remote Helper (E2E)` | Live `Linux → Windows → Ricoh` remote-helper physical run | `NOT RUN` | Pending paired Windows PC + physical SP 3500SF test; PC must stay ON with Allow/Cancel prompt. |
| `Office PC (B)` | Father's Windows 11 office PC install & proof | `NOT RUN` | Office PC untouched. |
| `Linux Server (C)` | Isolated Linux server direct LAN pull (PC off) | `NOT RUN` | Linux home server untouched. |

---

## 4. Code Boundary Mapping

- `tools/ricoh-twain-worker/DiwanTwainWorker.cs`, `build.ps1`, `README.md` — Auditable 32-bit `x86` `.NET Framework 4.x` TWAIN 1.9 CLI worker.
- `tools/diwan-scanner-helper/DiwanScannerHelper.cs`, `build.ps1`, `README.md` — Outbound-only 32-bit `x86` remote Windows helper (direct owner-initiated start, fresh lease, DPAPI + ACL, pinned worker SHA-256).
- `docs/pilot/T20/REMOTE-WINDOWS-HELPER-ARCHITECTURE.md` — Protocol v2 remote-helper bridge ADR, sequence/state diagrams, and threat model.
- `src/modules/scanner/remote-bridge-contract.ts` — Protocol v2 constants, Base32 pairing codes, `computeRemotePairingLookupTag`, device-token HMAC/HKDF helpers, origin validator, and pixel-budget check.
- `src/modules/scanner/types.ts` — Shared contracts (`RICOH_TWAIN_HELPER_ACTIVE`, `REMOTE_WINDOWS_HELPER_ACTIVE`, `mode: 'disabled' | 'simulator' | 'ricoh_twain_helper' | 'remote_windows_helper'`, `transport: 'TWAIN_32_VERIFIED' | 'REMOTE_WINDOWS_HELPER'`).
- `src/modules/scanner/release-guard.ts` — Fail-closed 4-gate check for `ricoh_twain_helper` + simulator strictly restricted to runtime `NODE_ENV === 'test'`.
- `src/modules/scanner/windows-twain-adapter.ts` — Hardened Node adapter with single-flight lock, sanitized env, temp-dir containment, SHA-256 verification, and external watchdog PID/tree kill.
- `src/modules/scanner/disabled-adapter.ts` — Wires `createConfiguredScannerAdapter` to `WindowsTwainRicohAdapter` only when all 4 release-guard gates pass.
- `src/modules/scanner/pairing-contract.ts` — Records verified Windows `x86` worker runtime metadata and `TWAIN_32_VERIFIED` transport.
- `src/modules/scanner/pdf-assembler.ts` — Streaming single-page-at-a-time PDF 1.4 assembler (zero active PDF tokens; requires 8-bit PNG or JPEG).
- `src/modules/scanner/synthetic-simulator-adapter.ts` — Test-only deterministic SP 3500SF simulator.

> **Reminder:** Dev PC technical verification (`HW-01`..`HW-06`, `HW-08`..`HW-11`) and simulator tests do **not** authorize live office production use. Complete `HW-07`, office PC (`B`) verification, Linux server (`C`) check, and owner review before merging or lifting draft status.