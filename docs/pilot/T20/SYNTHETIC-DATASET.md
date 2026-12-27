# T20 Synthetic Dataset Manifest & Expected Financial Worksheet

- **Dataset Version:** `t20-phase-a-v1`
- **Source Specification:** [`scripts/pilot/t20/dataset-spec.ts`](../../../scripts/pilot/t20/dataset-spec.ts)
- **Seeder:** [`scripts/pilot/t20/seed-pilot.ts`](../../../scripts/pilot/t20/seed-pilot.ts)
- **Synthetic Data Guarantee:** 100% fictional names, organizations, phone numbers (`01000000001`–`01000000010`), reserved email domain (`@diwan.test`), zero real national IDs, zero real client documents.
- **Date Anchoring:** All hearing, task, and deadline dates are anchored relative to the strictly validated `Africa/Cairo` calendar date (`referenceDateCairo`, `YYYY-MM-DD`). Invalid calendar dates are rejected fail-closed before any database write. Rerunning the seeder on the **same date** reuses existing records (`createdInThisRun: 0`) and verifies every persisted date/time against the manifest (`verifiedDates.allMatched: true`). Attempting a **different date** in default `--dataset-scope single` mode against an existing dataset fails closed with `UNSAFE_DATE_REUSE`. To prepare a later pilot start date, prefer a fresh date-specific database/instance, or pass `--reference-date YYYY-MM-DD --dataset-scope date` so new records and financial references are isolated (`[YYYY-MM-DD]`, `T20-YYYYMMDD-*`) without moving, rewriting, or double-counting earlier dates or lawyer-created records.

## 1. Office Settings & Reference Data

- **Office Name:** `مكتب التجربة القانوني — بيانات تجريبية (T20)`
- **Courts (3):**
  - `C1`: `محكمة شمال القاهرة الابتدائية` (`T20-NC-PRIM`)
  - `C2`: `محكمة استئناف القاهرة` (`T20-CAI-APP`)
  - `C3`: `محكمة جنوب الجيزة الابتدائية` (`T20-SG-PRIM`)
- **Practice Areas (4):** `T20-COM`, `T20-RE`, `T20-TORT`, `T20-SIG`
- **Paper Storage Locations (5):** `SL1` (`دولاب أ — رف 1 — حافظة T20-01`) through `SL5` (`دولاب ب — رف 3 — حافظة T20-05`)

## 2. Synthetic Parties (10 — Matter-Scoped Roles)

| Key | Kind | Display Name | Email | Phone | Role / Purpose |
|---|---|---|---|---|---|
| `P1` | PERSON | أحمد محمود عبد الرحمن الشربيني | `p1.sherbiny@diwan.test` | `01000000001` | **CLIENT** in **M1** AND **CLIENT** in **M2** (one client, two independent Matters) |
| `P2` | PERSON | أحمد محمود عبد الرحمن الشرقاوي | `p2.sharkawy@diwan.test` | `01000000002` | Similar name to `P1` (selection accuracy test); **OPPONENT** in **M2** |
| `P3` | ORGANIZATION | شركة النيل للتوريدات التجريبية ش.م.م | `p3.nile.supplies@diwan.test` | `01000000003` | **OPPONENT** in **M1** |
| `P4` | PERSON | سارة حسن مصطفى العطار | `p4.sara.attar@diwan.test` | `01000000004` | **CLIENT** #1 in **M3** (primary contact, billing enabled) |
| `P5` | PERSON | خالد حسن مصطفى العطار | `p5.khaled.attar@diwan.test` | `01000000005` | **CLIENT** #2 in **M3** (multi-client Matter, billing enabled) |
| `P6` | ORGANIZATION | شركة الرواد للنقل والتخزين التجريبية | `p6.rowad.logistics@diwan.test` | `01000000006` | **OPPONENT** in **M3** |
| `P7` | PERSON | محمود فؤاد إبراهيم النجار | `p7.mahmoud.naggar@diwan.test` | `01000000007` | **CLIENT** in **M4** |
| `P8` | ORGANIZATION | مجموعة الأمل للتطوير العقاري التجريبية | `p8.amal.dev@diwan.test` | `01000000008` | **OPPONENT** in **M4** |
| `P9` | PERSON | منى عبد العزيز سالم الجندي | `p9.mona.gendi@diwan.test` | `01000000009` | **CLIENT** in **M5** |
| `P10` | PERSON | عادل عبد الحميد منصور | `p10.adel.mansour@diwan.test` | `01000000010` | **OPPONENT** in **M5** |

## 3. Five Core Active Near-Term Matters

| Key | Arabic Title | Paper Code & Location | Parties | Notable Usability Case |
|---|---|---|---|---|
| `M1` | مطالبة بقيمة توريدات — عقد رقم `SUP-2026-410` (بيانات تجريبية) | `T20-PAPER-01` / `SL1` | Client: `P1`; Opponent: `P3` | Two linked Proceedings (`PR1A` first instance + `PR1B` appeal), 20-page PDF, camera photo, full M1 financial showcase |
| `M2` | فسخ عقد إيجار محل تجاري — شارع التجربة رقم 14 (بيانات تجريبية) | `T20-PAPER-02` / `SL2` | Client: `P1`; Opponent: `P2` | Second Matter for `P1`, similar-name opponent `P2`, past hearing result (`H7`) for correction drill, v1+v2 document (`D4`), financial reversal drill |
| `M3` | دعوى تعويض عن تلف بضاعة وشحنة منقولة بموجب بوليصة رقم `BL-2026-8891-EG` مع المطالبة بالتعويض المادي والأدبي وفوائد التأخير القانونية — ملف تجريبي طويل العنوان (بيانات تجريبية) | `T20-PAPER-03` / `SL3` | Clients: `P4`, `P5`; Opponent: `P6` | Unusually long Arabic title, mixed Arabic/Latin identifier, two clients in one Matter, confirmed synthetic deadline (`DL2`) |
| `M4` | تسليم وحدة سكنية — عمارة `7B` مشروع التجربة (بيانات تجريبية) | `T20-PAPER-04` / `SL4` | Client: `P7`; Opponent: `P8` | Within-7-days hearing (`H5`), completed task (`T4`), two-device edit conflict target |
| `M5` | دعوى صحة توقيع — عقد بيع ابتدائي `REF-2026-05` (بيانات تجريبية) | `T20-PAPER-05` / `SL5` | Client: `P9`; Opponent: `P10` | Next-month hearing (`H6`) with unknown time (`null`) |

## 4. Proceedings (6 — Separate from Matters)

| Key | Matter | Court | Instance | Parent | Register / Number / Year | Circuit |
|---|---|---|---|---|---|---|
| `PR1A` | `M1` | `C1` (شمال القاهرة الابتدائية) | `FIRST_INSTANCE` | `null` | تجاري كلي — `1420 / 2026` | الدائرة 4 تجاري |
| `PR1B` | `M1` | `C2` (استئناف القاهرة) | `APPEAL` | `PR1A` | استئناف تجاري — `518 / 2026` | الدائرة 2 استئناف تجاري |
| `PR2A` | `M2` | `C3` (جنوب الجيزة الابتدائية) | `FIRST_INSTANCE` | `null` | إيجارات كلي — `2305 / 2026` | الدائرة 7 إيجارات |
| `PR3A` | `M3` | `C1` (شمال القاهرة الابتدائية) | `FIRST_INSTANCE` | `null` | مدني كلي — `889 / 2026` | الدائرة 9 مدني |
| `PR4A` | `M4` | `C3` (جنوب الجيزة الابتدائية) | `FIRST_INSTANCE` | `null` | مدني كلي — `3112 / 2026` | الدائرة 3 مدني |
| `PR5A` | `M5` | `C1` (شمال القاهرة الابتدائية) | `FIRST_INSTANCE` | `null` | صحة توقيع — `409 / 2026` | الدائرة 1 صحة توقيع |

## 5. Hearings (7 — Unknown Times Stay Strictly `null`)

| Key | Proceeding | Offset (Cairo) | Time | Scenario |
|---|---|---|---|---|
| `H1` | `PR1A` | `T+0` (Today) | `10:00` | Today, known time — result/adjournment drill |
| `H2` | `PR1B` | `T+0` (Today) | **`null`** (`الساعة غير محددة`) | Today, appeal, unknown time, different court |
| `H3` | `PR2A` | `T+0` (Today) | `11:30` | Today, same client `P1`'s second Matter, third court |
| `H4` | `PR3A` | `T+1` (Tomorrow) | `09:30` | Tomorrow, linked follow-up task `T2` |
| `H5` | `PR4A` | `T+4` (Next 7 days) | `10:30` | Upcoming hearing within 7 days |
| `H6` | `PR5A` | `T+21` (Next month) | **`null`** (`الساعة غير محددة`) | Next month, unknown time |
| `H7` | `PR2A` | `T-3` (Past) | `09:00` | Pre-recorded synthetic `HearingResult` for correction-with-reason exercise |

## 6. Tasks (5) and Legal Deadlines (2)

- **Tasks:** `T1` (`URGENT`, `M1/PR1A/H1`, `T+0`), `T2` (`NORMAL`, `M3/PR3A/H4`, `T+1`), `T3` (`HIGH`, overdue `M2/PR2A`, `T-2`), `T4` (`LOW`, **`DONE`**, `M4/PR4A`, `T-1`), `T5` (`NORMAL`, follow-up `M1/PR1A/H1`, `T+2`).
- **Deadlines:**
  - `DL1` (`M1/PR1A`, `T+10`): **`DRAFT`** — never auto-confirmed.
  - `DL2` (`M3/PR3A`, `T+14`): **`CONFIRMED`** — deliberately confirmed during fixture setup via `confirmDeadline` with explicit synthetic source & review trail.

## 7. Document Fixtures (4 Documents, 5 Immutable Versions)

All synthetic PDFs visibly carry: **`مستند تجريبي — لا يحتوي على بيانات حقيقية`**. All uploads follow the approved ADR-0003 flow and truthfully show `NOT_SCANNED_POLICY` (`لم يُفحص ضد الفيروسات`).

| Key | Matter | Type | Original Paper Status | Paper Location | Details |
|---|---|---|---|---|---|
| `D1` | `M1/PR1A` | `EVIDENCE` (PDF) | `YES` | `SL1` (`T20-01`) | Actual **20-page Arabic RTL PDF** |
| `D2` | `M1/PR1A` | `EVIDENCE` (JPEG) | `NO` (with client) | لدى الموكل | Phone-camera-style JPEG copy |
| `D3` | `M3/PR3A` | `CORRESPONDENCE` (PDF) | `YES` | `SL3` (`T20-03`) | Long Arabic title + mixed `BL-2026-8891-EG` |
| `D4` | `M2/PR2A` | `MEMORANDUM` (PDF) | `YES` | `SL2` (`T20-02`) | Starts with **v1 + v2** preserved; ready for Session 3 v3 upload |

Local sample files for Training Session 3 are written outside Git to `D:\LawOffice-T20-Runtime\fixtures\`, including a synthetic rejected `.exe` payload (`T20-ملف-مرفوض-للتدريب.exe`, `MZ` signature, non-executable text body) and `T20-نسخة-جديدة-للتدريب-v3-تجريبي.pdf`.

## 8. Expected Financial Balances Worksheet (Independent Oracle)

### Matter `M1` — Client `P1` (Canonical Three-Category Separation)

| Event | Reference | Amount (EGP) | Amount (Piastres) | Category Effect |
|---|---|---:|---:|---|
| Fee agreement approved | — | `10,000.00` | `1,000,000` | `FEE_RECEIVABLE` +`10,000.00` |
| Partial fee payment (bank transfer, allocated) | `T20-M1-FEE-PAY-01` | `4,000.00` | `400,000` | `FEE_RECEIVABLE` −`4,000.00` |
| **Expected Outstanding Fees (`المتبقي من الأتعاب`)** | — | **`6,000.00`** | **`600,000`** | **Balance = `10,000 − 4,000`** |
| Lawyer-funded reimbursable expense (`COURT_FEES`, `CASH`) | `T20-M1-EXP-REIMB-01` | `750.00` | `75,000` | `EXPENSE_RECEIVABLE` +`750.00` |
| **Expected Reimbursable Expenses Due (`مصروفات قابلة للاسترداد`)** | — | **`750.00`** | **`75,000`** | **Independent of fees and advances** |
| Client advance received (`INSTAPAY`) | `T20-M1-ADV-REC-01` | `2,000.00` | `200,000` | `CLIENT_ADVANCE` +`2,000.00` |
| Spending from client advance (`PHOTOCOPY_PRINTING`, `CASH`) | `T20-M1-ADV-SPEND-01` | `500.00` | `50,000` | `CLIENT_ADVANCE` −`500.00` (NOT a reimbursable expense!) |
| **Expected Remaining Client Advance (`المتبقي من أموال الموكل`)** | — | **`1,500.00`** | **`150,000`** | **Balance = `2,000 − 500`** |

### Matter `M2` — Client `P1` (Reversal / Correction Exercise)

| Event | Reference | Amount (EGP) | Amount (Piastres) | After Authorized Reversal |
|---|---|---:|---:|---|
| Fee agreement approved | — | `5,000.00` | `500,000` | `5,000.00` due |
| Fee payment allocated (earmarked for reversal drill) | `T20-M2-FEE-REV-DRILL` | `1,000.00` | `100,000` | Reversed with opposing entry + reason; balance returns to `5,000.00` |
| **Starting Outstanding Fees (`M2`)** | — | **`4,000.00`** | **`400,000`** | **Leaves `M1` untouched** |

## 9. Reproducibility & Non-Destructive Preservation Rules

- Every record lookup uses stable synthetic identifiers (`@diwan.test` emails, deterministic matter titles, court+number+year+instance, transaction references, deterministic idempotency keys).
- Running `seed-pilot.ts` a second time produces **`createdInThisRun: 0`** and leaves existing records untouched.
- Any records created manually by the lawyer during the pilot are strictly preserved; the seeder never deletes, truncates, or overwrites them.
- Posted financial entries remain immutable and are corrected strictly via the supported reversal/refund/adjustment workflows.
