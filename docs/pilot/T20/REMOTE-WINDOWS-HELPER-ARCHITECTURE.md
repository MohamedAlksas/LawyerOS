# Remote Windows Helper Bridge — Architecture Decision Record

> **Status:** `ACCEPTED FOR IMPLEMENTATION — HARDWARE OFFICE TEST PENDING`
> **Protocol Version:** `v2` (`X-Diwan-Helper-Protocol: 2`)
> **Model Target:** `Ricoh Aficio SP 3500SF` (35-sheet simplex ADF, `CAP_DUPLEX = 0`, 32-bit Network TWAIN Driver Ver. 1.05)
> **Privacy:** Zero MAC addresses, zero secrets, zero real client records.

## 1. Context & Decision

Diwan may be hosted on a **Linux** server (`process.platform !== 'win32'`), whereas Ricoh's verified **Network TWAIN Driver Ver. 1.05** (`GKETPTL.ds`) is a **32-bit Windows** TWAIN 1.9 Data Source with no eSCL/AirPrint/Mopria/modern-Linux-SANE equivalent.

To support scanning from the Linux-hosted Diwan web app **without** opening inbound ports on the office Windows PC, relaxing browser CSP (`connect-src 'self'`), adding CORS exceptions, or sharing Diwan session cookies, Diwan introduces a **user-level outbound-only Windows helper** (`tools/diwan-scanner-helper/DiwanScannerHelper.exe`) running on the paired office Windows PC.

> **Operational requirement:** The paired **Windows helper PC must remain powered ON** and connected while scanning. When offline or stale (`> 35s` since last heartbeat), Diwan displays an honest offline state (`الكمبيوتر المقترن غير متصل حالياً`) and never silently falls back to the synthetic simulator.

## 2. End-to-End Sequence Diagram

```mermaid
sequenceDiagram
    participant B as "Browser (Diwan Arabic RTL)"
    participant S as "Linux Diwan Server (HTTPS)"
    participant H as "Windows Helper (Outbound-Only)"
    participant W as "DiwanTwainWorker.exe (x86)"
    participant R as "Ricoh SP 3500SF (LAN TWAIN)"

    B->>S: Create remote scan batch (matter/proceeding scoped)
    S-->>B: Batch state = QUEUED_FOR_HELPER
    H->>S: POST /jobs/claim (Bearer dwh1 + Protocol v2)
    S-->>H: 200 jobId, batchId, leaseId, source, dpi, color, maxPages, startMode=OWNER_REQUEST
    Note over H: Zero matterId/proceedingId/title/client names sent
    H->>S: POST /jobs/:jobId/progress (CAPTURE_STARTING)
    alt Stale, cancelled or expired session, wrong lease or missing acknowledgement
        H->>H: Abort before scanning
    else Server confirms CAPTURING and live lease for this batch
        H->>H: Verify local drive .exe + non-symlink + pinned SHA-256
        H->>W: Spawn x86 worker (minimal OS env, PID watchdog)
        W->>R: TWAIN 1.9 native transfer (headless ShowUI=0)
        R-->>W: DIB pages (1-bpp PNG bw, 1-ch Gray8 JPEG/PNG gray, 4:2:0 JPEG color)
        W-->>H: Single-line JSON summary + temp page files
        loop Each captured page (bounded, streaming 64 KiB chunks)
            H->>S: POST /jobs/:jobId/pages (streamed binary + lease + seq + idempotency + SHA-256)
            S->>S: Verify token, lease, MIME, dimensions, <=64 MiB pixels, SHA-256
            S-->>H: 200 pageId (duplicate-safe)
        end
        H->>S: POST /jobs/:jobId/progress (COMPLETED)
        H->>H: Delete private temp dir in finally with retries
        S-->>B: Batch state = READY_FOR_REVIEW
        B->>S: Preview, rotate, reorder, delete, explicit T11 finalize
        S-->>B: Private immutable PDF attachment (ADR 0003 notice)
    end
```

## 3. Durable Batch State Machine

```mermaid
stateDiagram-v2
    [*] --> OPEN
    OPEN --> QUEUED_FOR_HELPER: Owner queues remote scan
    QUEUED_FOR_HELPER --> AWAITING_CAPTURE_START: Helper claims lease
    AWAITING_CAPTURE_START --> CAPTURING: CAPTURE_STARTING acknowledged
    CAPTURING --> READY_FOR_REVIEW: COMPLETED (>=1 verified page)
    CAPTURING --> INTERRUPTED: FAILED / lease timeout / disconnect
    QUEUED_FOR_HELPER --> EXPIRED: TTL elapsed before claim
    AWAITING_CAPTURE_START --> EXPIRED: Lease TTL elapsed (no auto-requeue)
    CAPTURING --> EXPIRED: Batch deadline elapsed (180 to 480s)
    QUEUED_FOR_HELPER --> CANCELLED: Owner cancels
    AWAITING_CAPTURE_START --> CANCELLED: Owner cancels
    CAPTURING --> CANCELLED: Owner cancels
    READY_FOR_REVIEW --> FINALIZING: Explicit owner save
    FINALIZING --> FINALIZED: Private PDF committed
    FINALIZING --> INTERRUPTED: Finalize error
    READY_FOR_REVIEW --> CANCELLED: Owner discards draft
    INTERRUPTED --> CANCELLED: Owner discards
    FINALIZED --> [*]
    CANCELLED --> [*]
    EXPIRED --> [*]
```

**Owner decision for PR #49.** The paired helper no longer displays a second confirmation. An authenticated owner can now initiate physical scanning remotely. Clear unrelated papers before enabling the helper. A compromised owner session could request scans of any loaded originals. Revoke pairing or stop the helper to disable this capability. Upgrade the helper and server together. Old requests lack the batch-specific initiating session and must never be started.

The server verifies the requesting session, expiration, owner role and credential version at claim and again on start. The 90-second start window runs from the explicit owner request. Active transfer renewals do not extend the start window. Each append or replacement requires another explicit action. The helper waits for a matching, live CAPTURING acknowledgement before invoking the worker. No automatic re-queue occurs after timeout or disconnect to prevent unexpected double-scans or unrequested sheet feeding on the office hardware.

## 4. Threat Model & Mitigations

| Threat | Mitigation |
|---|---|
| Pairing hijacking / brute force | 12-char unambiguous Base32 CSPRNG code (60-bit, `XXXX-XXXX-XXXX`), 5-min challenge TTL, max 5 attempts (`REMOTE_PAIRING_MAX_ATTEMPTS`), rate limit 5/10 min, plus 6-char confirmation code (`XXX-XXX`) matched visually on both browser and helper before owner confirmation. |
| Credential theft on Windows PC | Device token (`dwh1.<deviceId>.<secretB64u>`) encrypted at rest with **Windows DPAPI** (`DataProtectionScope.CurrentUser`) plus restrictive NTFS ACL (inheritance disabled, `FullControl` strictly for `WindowsIdentity.GetCurrent().User`). Never printed to stdout/stderr/logs. |
| Token replay / cookie confusion | Bearer-only credential independent of Diwan session cookies (`CookieContainer = null`). Server stores only random salt + `HMAC-SHA256(HKDF(BETTER_AUTH_SECRET, "diwan:scanner:remote-device:v1"), salt || secret)` verified via `crypto.timingSafeEqual`. Supports rotation (`/rotate`) and instant revocation. |
| Redirect token exfiltration / downgrade | `HttpWebRequest.AllowAutoRedirect = false` on every request. TLS 1.2 enforced. `validateRemoteBridgeOrigin` rejects non-`https://` in release mode and non-loopback `http://` everywhere. |
| Tampered or UNC worker binary | Helper validates `--worker-path` is a rooted local drive-letter `.exe` (`^[A-Za-z]:\\`), non-reparse-point/non-symlink, and constant-time SHA-256 matches `--worker-sha256` before every probe/capture. |
| Inbound attack surface / CSP erosion | Zero inbound Windows listener, zero firewall rule, zero CORS relaxation, zero CSP change (`connect-src 'self'` untouched). |
| Metadata leakage to office helper | `RemoteHelperClaimedBatchDTO` intentionally excludes `matterId`, `proceedingId`, `title`, party/client names, and server filesystem paths. Only technical capture parameters and the direct-start marker cross the wire. |
| Malicious / huge page uploads | Server validates raw magic bytes (`detectDocumentMimeFromBytes`), declared `Content-Type`, SHA-256, header dimensions (`<= 16,384 px`), 1-bit or 8-bit non-interlaced PNG / 8-bit Gray-or-RGB JPEG, and decoded RGBA pixel budget (`<= 64 MiB`). Idempotent per `(batchId, seq, idempotencyKey)`. |
| 32-bit helper RAM pressure & oversized scans | Helper `1.1.0` streams page SHA-256 and uploads in 64 KiB chunks from private temp files deleted in `finally`, passes `remainingByteBudget` (`--max-total-bytes`) to `DiwanTwainWorker.exe`, and relies on `DocumentImageEncoder.cs` (direct `BI_RGB` decode, lossless `1-bpp` grayscale PNG for PDF `CCITTFaxDecode`/compact embedding, true 1-channel `Gray8` JPEG with Annex K.2 optimal Huffman + WPF `q=75 -> 76` guard, and bounded adaptive quality ladders). `MAX_DOCUMENT_BYTES` remains `26,214,400` (25 MiB). |
| Hung `GKETPTL.ds` empty-ADF driver (`HW-10`) | External PID-scoped watchdog kill (`taskkill.exe /PID <pid> /T /F`) terminates only the exact spawned child PID. `DiwanTwainWorker.exe` handles `AbandonedMutexException`. |
| Clean restore / stale pairing replay | Under `RESTORE_MODE`, claiming/uploading/finalizing pause. Clean restore bumps `dbRestoreEpoch`, invalidating previously issued device credentials and pending challenges until re-paired. |

## 5. Protocol v2 HTTP Contract

All helper routes require header `X-Diwan-Helper-Protocol: 2` (except owner session routes, which use standard Diwan owner auth + CSRF protection).

| Route | Auth | Purpose / Key Payload |
|---|---|---|
| `POST /api/documents/scanner/pairing/challenges` | Diwan owner session | Create 5-min pairing challenge (`pairingCode`, `confirmationCode`, `expiresAt`). |
| `POST /api/documents/scanner/pairing/confirm` | Diwan owner session | Approve/reject claimed challenge after visual confirmation-code match; revoke/list paired devices via sibling owner endpoints. |
| `POST /api/documents/scanner/helper/pair/claim` | Pairing code | `{ pairingCode, deviceLabel, helperVersion, protocolVersion: 2, workerSha256 }` → `{ challengeId, claimSecret, confirmationCode, expiresAt }`. |
| `POST /api/documents/scanner/helper/pair/complete` | `challengeId` + `claimSecret` | Returns `202` while pending owner confirmation, `200 { deviceId, deviceToken, origin, deviceLabel }` once confirmed, or `403`/`409`/`410` on reject/conflict/expiry. |
| `POST /api/documents/scanner/helper/heartbeat` | `Authorization: Bearer dwh1...` | `{ helperVersion, protocolVersion: 2, scannerOnline, driverAvailable, supportsDuplex: false, maxAdfSheets: 35, workerSha256 }` → `{ serverTime, activeBatchId, rotateRecommended }`. |
| `POST /api/documents/scanner/helper/rotate` | `Authorization: Bearer dwh1...` | `{}` → `{ deviceId, deviceToken }` (atomic DPAPI replacement on helper). |
| `POST /api/documents/scanner/helper/jobs/claim` | `Authorization: Bearer dwh1...` | `{ helperVersion, protocolVersion: 2, scannerOnline, driverAvailable }` → `204` idle or `200` `RemoteHelperClaimedBatchDTO` (including optional `remainingByteBudget`). |
| `POST /api/documents/scanner/helper/jobs/{jobId}/progress` | `Authorization: Bearer dwh1...` | `{ batchId, leaseId, event, capturedCount, expectedCount, faultCode?, messageAr? }`. |
| `POST /api/documents/scanner/helper/jobs/{jobId}/pages` | `Authorization: Bearer dwh1...` | Binary `image/png` or `image/jpeg` + headers `X-Diwan-Lease-Id`, `X-Diwan-Batch-Id`, `X-Diwan-Page-Seq`, `X-Diwan-Idempotency-Key`, `X-Diwan-Page-Sha256` → `{ pageId, duplicate }`. |

## 6. Runtime Mode Selection & Rollback

| `SCANNER_ADAPTER_MODE` | Required Gates | Host OS | Behavior |
|---|---|---|---|
| `disabled` (default) | None | Any | Disabled offline stub. |
| `simulator` | Runtime `NODE_ENV === 'test'` | Any | Test-only synthetic Ricoh simulator. Forbidden in `production`/`development`/unset. |
| `ricoh_twain_helper` | `platform === 'win32'`, `SCANNER_HARDWARE_VERIFIED=true`, valid local drive `.exe` (+ optional `SCANNER_TWAIN_WORKER_SHA256`) | Windows | Direct local 32-bit `DiwanTwainWorker.exe` execution. |
| `remote_windows_helper` | `SCANNER_REMOTE_HELPER_ENABLED=true`, valid `BETTER_AUTH_URL` (`https://` in release; `https://` or loopback `http://127.0.0.1`/`localhost` in non-release) | Linux or Windows | Enables durable remote helper bridge; `createConfiguredScannerAdapter` returns `RemoteWindowsHelperStubAdapter` (`requiresWindowsPcOnline: true`, synchronous `capture()` throws `UNSUPPORTED_CAPABILITY`). |

**Rollback:** Set `SCANNER_REMOTE_HELPER_ENABLED=false` or unset `SCANNER_ADAPTER_MODE` (reverts to `disabled`), optionally revoke devices from owner settings, and run `DiwanScannerHelper.exe --mode unpair` + delete `DiwanScannerHelper.exe` and `%LOCALAPPDATA%\DiwanScannerHelper`. The Ricoh print queue is never modified.