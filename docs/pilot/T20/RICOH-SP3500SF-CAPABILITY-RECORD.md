# Ricoh Aficio SP 3500SF — Scanner Capability & Integration Record

> **Verification Date:** `2026-12-29`
> **Model Scope:** `Ricoh Aficio SP 3500SF` **only** (NOT sibling `SP 3510SF`)
> **Measured Device Evidence Status:** `NOT RUN` — Printer offline / no live access / no network probing performed
> **Production / Live Office Authorization:** `NOT AUTHORIZED` — Keep PR draft until owner-supervised physical acceptance completes

This record strictly separates **(1) Official Vendor Documentation**, **(2) Plausible Transport Options** in required evaluation order, and **(3) Measured Device Evidence**. No live LAN probing, SNMP/HTTP polling, driver installation, or physical paper scans were performed during Phase 1.

---

## 1. Official Vendor Documentation

**Primary vendor sources (checked `2026-12-29`):**
- Ricoh Global Support Portal & Downloads: `https://support.ricoh.com/`
- Official Ricoh Aficio SP 3500SF / SP 3510SF product specification sheets and brochure entries distributed via Ricoh Support (explicitly filtering for **SP 3500SF** rows only)
- Official Ricoh Windows driver listings for **Aficio SP 3500SF** (Network TWAIN Driver Ver. 1.05; USB TWAIN/WIA Driver Ver. 1.06)

### 1.1 Exact Model Disambiguation (`SP 3500SF` ≠ `SP 3510SF`)

> **Critical rule:** Do **not** infer `SP 3500SF` capabilities from sibling model `SP 3510SF`. Many third-party spec sites conflate both models.

| Attribute | **Ricoh Aficio SP 3500SF** (Target Unit) | Ricoh Aficio SP 3510SF (Sibling — Out of Scope) |
|---|---|---|
| Device Class | Monochrome laser MFP, full-color CCD scanner | Monochrome laser MFP, full-color CCD scanner |
| Document Feeder | **35-sheet simplex ADF** | 50-sheet ARDF (reversing duplex feeder) |
| Native Duplex Scanning | **NOT natively supported** (`supportsDuplex: false`) | Supported via ARDF |
| Assumed in Diwan Code | `maxAdfSheets: 35`, `supportsDuplex: false` | Must NOT be assumed for SP 3500SF |

### 1.2 Documented Hardware Specifications (`SP 3500SF`)

| Capability | Official Spec / Constraint | Diwan Phase 1 Default / Rule |
|---|---|---|
| Optical scan resolution | Up to `1,200 × 1,200 dpi` | Recommended Diwan default: **A4, 300 DPI** |
| Interpolated scan resolution | Up to `19,200 × 19,200 dpi` (via driver) | Not exposed by default; 150 / 200 / 300 / 600 DPI set |
| Platen flatbed max size | Up to `8.5" × 11.69"` (Letter / A4) | Reject `LEGAL` on `FLATBED`; enforce `pageCount === 1` |
| ADF max size & capacity | Up to `8.5" × 14"` (Legal), **35-sheet simplex** | Enforce `1..35` sheets per ADF pull request |
| Duplex scanning | **NOT natively supported** | `supportsDuplex: false` unless live unit proof ever contradicts |
| Color modes | Color, Grayscale, Monochrome | Supported (`COLOR`, `GRAYSCALE`, `MONOCHROME`); default `GRAYSCALE` |
| Rated scan speed (spec) | `< 5s` B&W/Grayscale, `< 10s` Color | Informational only; live throughput is `NOT RUN` |
| Physical interfaces | `10/100Base-TX Ethernet LAN`, `USB 2.0` | Prefer Ethernet LAN per evaluation order below |
| Device push destinations | Scan-to-Email, Scan-to-Folder (SMB), Scan-to-FTP, Scan-to-USB | Passive SMB/FTP push is **NOT** direct pull scanning into Diwan |

### 1.3 Official Driver & Protocol Notes

- **Network protocols:** Vendor and OpenPrinting evidence indicates the **SP 3500SF** does **not** support Apple AirPrint, eSCL (AirScan), Mopria Scan, or WSD Scan.
- **Linux SANE support:** No modern official Linux SANE driver is available for current Linux distributions for the SP 3500SF.
- **Official Windows 11 64-bit (`x64`) driver downloads:**
  - **Network TWAIN Driver Ver. 1.05** — **32-bit TWAIN driver**. Installs on Windows 11 `x64`, but **works ONLY with 32-bit (`x86`) scanning applications — NOT 64-bit (`x64`) applications**.
  - **USB TWAIN/WIA Driver Ver. 1.06** — **USB connection only**; does **NOT** operate over Ethernet LAN.

---

## 2. Plausible Transport Options (Required Evaluation Order)

Evaluation MUST proceed strictly in this order once the physical office unit is available:

### Option 1 — Direct LAN Pull from Isolated Linux Server (**Evaluate FIRST**)
- **Mechanism:** Direct network pull initiated by the isolated Linux application host against the SP 3500SF over Ethernet LAN, with the Windows office PC powered **off**.
- **Pre-test expectation:** Likely blocked because vendor/OpenPrinting evidence indicates absence of AirPrint, eSCL, Mopria Scan, WSD Scan, and modern official Linux SANE drivers.
- **Status:** `NOT RUN` (requires isolated Linux server with office PC powered off).

### Option 2 — Windows 11 64-bit Office PC Fallback (**Evaluate SECOND — only if Option 1 fails**)
- **Mechanism:** Ethernet LAN pull on the Windows 11 `x64` office PC via the official Ricoh **Network TWAIN Driver Ver. 1.05** hosted inside a **32-bit (`x86`)** process (64-bit scanning processes cannot load this 32-bit TWAIN data source).
- **Important distinction:** Do **not** substitute `USB TWAIN/WIA Driver Ver. 1.06` (USB only, not LAN).
- **Status:** `NOT RUN` (driver install, 32-bit capture proof, and Ricoh print-queue preservation check pending).

### Option 3 — Provisional User-Level 32-bit (`win-x86`) Windows Helper (**Fallback ONLY if Option 1 fails AND Option 2 passes live proof**)
- **Candidate runtime:** C# / .NET 8 compiled strictly as **`win-x86`** so it can load the 32-bit TWAIN Data Source Manager (DSM) and Ricoh Network TWAIN Driver Ver. 1.05.
- **Mandatory security & architecture constraints:**
  1. **Least privilege:** Runs strictly as a **user-level process** under the logged-in office Windows user account. **NO `SYSTEM` service**, **NO administrator daemon**.
  2. **No LAN listener / no CORS / no CSP relaxation:** **NO open LAN listener** (never bind `0.0.0.0`), **NO wildcard CORS**, and **NO browser CSP exception**.
  3. **Outbound same-origin HTTPS job bridge:** Diwan's browser UI talks strictly to Diwan's own origin so `connect-src 'self'` in `next.config.ts` remains completely intact. The helper polls/claims jobs and uploads scanned page artifacts outbound over HTTPS using a short-lived ephemeral scoped grant (see `src/modules/scanner/pairing-contract.ts`).
  4. **Zero Diwan session cookie sharing:** **Diwan session cookies are NEVER passed to, read by, or stored in the Windows helper.** Ephemeral scan grants are HMAC-SHA256 domain-separated (`diwan:scanner:ephemeral-grant:v1`), bound to `pairingId`, `jobId`, `actorId`, `sessionId`, `matterId`, `proceedingId`, and exact `origin`, with default TTL `5 min` (max `15 min`).
  5. **Explicit pairing:** One-time pairing code stored only as salted `scrypt` hash (`pairing-contract.ts`); pairings are individually revocable and auditable.
  6. **Trusted distribution & updates:** Authenticode code signing plus published SHA-256 checksums for every installer/binary; signed updates only.
  7. **Per-user startup & clean removal:** Optional per-user startup entry only; uninstalling the helper must cleanly remove its registration and leave the office **Ricoh print queue completely untouched**.

### Excluded Passive Approach — Scan-to-Folder (SMB) / Scan-to-FTP
- Passive device push to SMB or FTP folders is **NOT** direct pull scanning into Diwan. It bypasses matter-scoped capture attribution, requires exposing file-share/FTP credentials and staging folders on the office network, and leaves unattributed confidential files on shared disk. It must **not** be implemented as a silent substitute for pull scanning.

---

## 3. Measured Device Evidence (`NOT RUN`)

No live physical testing has been executed. All rows below remain strictly `NOT RUN` until supervised office verification is completed using synthetic A4 numbered sheets only.

| Check ID | Item to Measure on Live Office Hardware | Status | Evidence / Reason |
|---|---|---|---|
| `HW-01` | Physical faceplate/rear label confirms exact model `Ricoh Aficio SP 3500SF` (not `SP 3510SF`) | `NOT RUN` | Printer offline / no live access |
| `HW-02` | Approved static/reserved LAN IP, subnet, and reachability | `NOT RUN` | No network probing performed |
| `HW-03` | Installed device firmware revision | `NOT RUN` | Printer offline / no live access |
| `HW-04` | Duplex scanning capability confirmed absent or present on actual unit | `NOT RUN` | Assumed `false` per official SP 3500SF spec |
| `HW-05` | Flatbed platen single-page A4 scan at 300 DPI | `NOT RUN` | No live hardware access |
| `HW-06` | Actual ADF feed capacity & reliability (20-page numbered test within 35-sheet simplex spec) | `NOT RUN` | No live hardware access |
| `HW-07` | Option 1: Direct LAN pull from isolated Linux server with Windows office PC powered **off** | `NOT RUN` | No live server/device access |
| `HW-08` | Option 2: Windows 11 `x64` install of `Network TWAIN Driver Ver. 1.05` + 32-bit (`x86`) capture proof | `NOT RUN` | No live office PC/device access |
| `HW-09` | Office Windows Ricoh print queue unchanged before and after driver/helper testing | `NOT RUN` | No live office PC/device access |

---

## 4. Phase 1 Code Boundary Mapping

- `src/modules/scanner/types.ts` — Shared contracts (`supportsDuplex: boolean`, `RICOH_SP3500SF_MAX_ADF_SHEETS = 35`, `SCANNER_DEFAULT_DPI = 300`, `SCANNER_DEFAULT_PAPER_SIZE = 'A4'`, `MAX_SCAN_PAGES_PER_JOB = 50`).
- `src/modules/scanner/release-guard.ts` — Fail-closed runtime policy reading `NODE_ENV` / `SCANNER_ADAPTER_MODE` dynamically (never build-time inlined). Synthetic simulator allowed **only** when runtime `NODE_ENV === 'test'`.
- `src/modules/scanner/disabled-adapter.ts` — Default offline/unverified stub (`isSynthetic: false`, `online: false`, `driverAvailable: false`, `supportsDuplex: false`, `transport: 'NONE'`).
- `src/modules/scanner/synthetic-simulator-adapter.ts` — Deterministic synthetic SP 3500SF simulator for tests only (`isSynthetic: true`, `supportsDuplex: false`, `maxAdfSheets: 35`).
- `src/modules/scanner/pdf-assembler.ts` — Streaming single-page-at-a-time PDF 1.4 assembler reusing `detectDocumentMimeFromBytes` and `MAX_DOCUMENT_BYTES` (zero active PDF tokens).
- `src/modules/scanner/pairing-contract.ts` — Ephemeral grant mint/verify, `scrypt` pairing secret hashing, and `SCANNER_HELPER_BRIDGE_POLICY`.

> **Reminder:** Simulator green tests prove Diwan's software pipeline only. They **never** satisfy physical `SP 3500SF` acceptance.