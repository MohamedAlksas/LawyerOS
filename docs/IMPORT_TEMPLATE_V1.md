# LawOffice OS — V1 Limited CSV Import Template (`V1_LIMITED_SINGLE_FILE_MATTERS` v1.0)

This document defines the exact V1 limited CSV import template implemented in **T17**.
It is intentionally scoped to single-file paper migration batches and is **not** a universal or multi-file linked migration engine.

## Scope & Hard Limits

- **Encoding & Format:** Strict UTF-8 (optional BOM), RFC 4180 CSV. NUL bytes, invalid UTF-8, unclosed quotes, and ragged rows are rejected.
- **Batch Size Limits:** Maximum **2 MB** per file and **500 data rows** per batch.
- **Required Stable Source Identity:** Every import requires a `sourceNamespace` (2–64 ASCII chars matching `^[A-Za-z0-9][A-Za-z0-9._:-]{1,63}$`) and a non-empty `source_row_id` per row.
- **No Universal / Multi-File Engine:** Multi-party or multi-proceeding cells (separated by `,`, `،`, `;`, `|`, `&`, `+`, newlines, or `/` in names/courts/case numbers) are rejected for manual review rather than flattened into invented relationships.
- **No Financial Balance Import:** Balance, fee, expense, or advance columns are strictly rejected. Opening financial balances must be entered through the dedicated financial workflow.
- **No Automatic Party Merging:** Similar existing parties trigger an explicit per-row review choice (`LINK_EXISTING` vs `CREATE_NEW`).

## Exact 17-Column Template

| # | Column | Required | Rules & Normalization |
|---|---|---|---|
| 1 | `source_row_id` | **Yes** | Stable unique source identifier within `sourceNamespace` (max 120 chars). |
| 2 | `paper_file_code` | No | Paper file label/code stored on `Matter.paperFileCode`. |
| 3 | `matter_title` | **Yes** | Readable matter title (max 200 chars). |
| 4 | `client_name` | No | Single client name. If omitted, the matter is saved as `DRAFT` ("موكل غير محدد — مسودة"). |
| 5 | `client_phone` | No | Optional phone; Arabic-Indic digits (`٠-٩`) are normalized to ASCII and recorded in preview transformations. |
| 6 | `work_type` | No | `LITIGATION`, `CONSULTATION`, `CONTRACT`, `OTHER` (or Arabic equivalents; defaults to `LITIGATION`). |
| 7 | `practice_area` | No | Must match an active `PracticeArea` by name if provided. |
| 8 | `court_name` | No | Must match an active `Court` by name. Required if any proceeding field or `next_hearing_date` is provided. |
| 9 | `register_type` | No | Docket/register type. If `court_name` is present and any of `register_type`/`case_number`/`case_year` is missing, the proceeding is created as `DRAFT` ("الرقم غير مستكمل"). |
| 10 | `case_number` | No | Single court case number (never fabricated; `/` is rejected as multi-value ambiguity). |
| 11 | `case_year` | No | Case year label (Arabic digits normalized). |
| 12 | `next_hearing_date` | No | Strict Gregorian `YYYY-MM-DD` (Arabic digits normalized). Ambiguous formats (`DD/MM/YYYY`, `MM/DD/YYYY`, etc.) stop with `AMBIGUOUS_OR_INVALID_DATE`. |
| 13 | `next_hearing_time` | No | Optional strict `HH:mm` (24-hour). Cannot be set without `next_hearing_date`. Unknown time remains `null`. |
| 14 | `paper_location` | No | Must match an active `StorageLocation` by label or code if provided. |
| 15 | `review_status` | No | `UNREVIEWED`, `VERIFIED`, or `DISPUTED` (defaults to `UNREVIEWED`). |
| 16 | `reviewer_name` | No | Optional reviewer display name. |
| 17 | `review_date` | No | Strict Gregorian `YYYY-MM-DD` if provided. |

## Preview, Replay, Rollback & Lifecycle

1. **Private Preview (`POST /api/imports/preview`):** Stages the CSV privately under `<storageRoot>/imports/staged`, performs **zero domain writes**, and returns row-by-row validations, transformations, draft flags, and similar-party candidates.
2. **Explicit Approval (`POST /api/imports/[id]/commit`):** Requires choosing `ALL_OR_NOTHING` or `VALID_ONLY` plus an `idempotencyKey`. Commits 1 row = 1 atomic transaction with `ImportSourceLink(sourceNamespace, entityType, sourceRowId)` and `rowHash`.
3. **Safe Replay:** Re-importing an identical `sourceNamespace + source_row_id + rowHash` skips duplication. Re-importing the same key with a different payload fails with `SOURCE_LINK_PAYLOAD_CONFLICT` without overwriting existing records. Interrupted batches resume only unsettled `PENDING` rows.
4. **Rollback Limits (`POST /api/imports/[id]/rollback`):** Unlinked batches can be safely archived/cancelled (archiving imported matters/proceedings, cancelling scheduled hearings and pending reminder jobs, and purging raw staging payloads/files while retaining `ImportSourceLink` and `rowHash` audit history); once subsequent activity (hearings, results, tasks, deadlines, documents, extra parties/authorizations, communication notes, or financial entries) exists, destructive rollback is blocked (`409 IMPORT_ROLLBACK_BLOCKED`).
5. **7-Day Staging Cleanup:** Configurable via `IMPORT_STAGING_RETENTION_DAYS` (default `7`). Expired raw CSV files and raw staging payloads are purged while retaining `ImportSourceLink`, `rowHash`, and redacted outcome codes.