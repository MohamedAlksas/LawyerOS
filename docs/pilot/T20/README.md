# LawOffice OS — T20 Synthetic Lawyer Pilot Package

> **Phase Status:** `T20 Phase A — Preparation & Technical Verification`
> **Data Status:** `SYNTHETIC DATA ONLY — NO REAL CLIENT RECORDS`
> **Observed Lawyer Pilot Status:** `NOT RUN — Awaiting actual participation by the project owner's father`
> **AC-18 Status:** `PENDING — ACTUAL LAWYER OBSERVATION REQUIRED`
> **Production Readiness:** `NOT AUTHORIZED — T21 NOT STARTED`

## Purpose

This directory contains the complete, reproducible, and independently isolated preparation package for **LawOffice OS Task T20** (`docs/tasks/T20.md`): the observed lawyer usability pilot using the Arabic RTL **Diwan** interface for an Egyptian law office.

The primary user is the project owner's father. This Phase A package prepares the isolated runtime, deterministic synthetic dataset, five Egyptian-Arabic training sessions, empty 7–14-day observation log, acceptance traceability matrix, prioritized findings register, paper reconciliation templates, and safe operational runbooks.

## Important Boundaries

1. **No fabricated observations:** Zero lawyer sessions, completion times, feedback quotes, or elapsed pilot days have been fabricated or prefilled.
2. **Owner-authorized single-agent override:** For T20 Phase A only, the project owner explicitly required single-agent execution inside one Gemini session (zero AI subagents, zero native child agents, zero delegated reviews).
3. **Owner preview preserved:** The owner's existing local preview on `http://127.0.0.1:3001` (`diwan-preview-41-db-1226`, port `12015`, `D:\Diwan-Preview-41-1226`, `C:\Users\Alksas\AppData\Local\DiwanPreview41-1226`) is strictly untouched and isolated from every T20 resource.
4. **Loopback only:** The persistent synthetic pilot app runs strictly on `http://127.0.0.1:3200`. No LAN, tunnel, DNS, or public exposure is configured.
5. **No production or T21 action:** No real client data, no production migration, no production deployment, and no T21 work is included.

## Document Map

| File | Language | Audience | Purpose |
|---|---|---|---|
| [README.md](./README.md) | English | Owner / Reviewer | Package overview, boundaries, and navigation |
| [PILOT-PLAN.md](./PILOT-PLAN.md) | English | Owner / Observer | Pilot stages, roles, timing, entry/exit criteria |
| [SYNTHETIC-DATASET.md](./SYNTHETIC-DATASET.md) | English | Owner / Observer | Full deterministic fixture inventory, relationships, financial oracle |
| [TRAINING-AR.md](./TRAINING-AR.md) | Egyptian Arabic (RTL) | Lawyer & Observer | Five practical training sessions with independent tasks |
| [SCENARIOS.md](./SCENARIOS.md) | English | Owner / Observer | Scenario IDs, expected outcomes, technical dry-run vs observation status |
| [OBSERVATION-LOG.md](./OBSERVATION-LOG.md) | English / Arabic labels | Observer | Empty 7–14-day observation framework (proposed 0–4 assistance scale) |
| [FINDINGS-REGISTER.md](./FINDINGS-REGISTER.md) | English | Owner / Engineer | P0–P3 defect/usability register (technical findings separated from lawyer observations) |
| [ACCEPTANCE-MATRIX.md](./ACCEPTANCE-MATRIX.md) | English | Owner / Reviewer | Traceability for `T20-TC-01` through `T20-TC-06` and `AC-18` |
| [DAILY-RECONCILIATION-AR.md](./DAILY-RECONCILIATION-AR.md) | Arabic (RTL) | Lawyer & Owner | Daily paper-vs-digital checklist, 30-day check, outage fallback |
| [ENVIRONMENT-RUNBOOK.md](./ENVIRONMENT-RUNBOOK.md) | English | Owner / Operator | Isolated setup, startup/shutdown, cookie isolation, fail-closed guards |
| [OWNER-HANDOFF.md](./OWNER-HANDOFF.md) | English | Project Owner | What is ready, private access path, decisions needed before Phase B |

The canonical submission report is located at [`docs/reviews/T20-submission.md`](../../reviews/T20-submission.md).

## Helper Tooling & Tests

- `scripts/pilot/t20/env-guard.ts` — fail-closed target validation rejecting unexpected DBs, `TEST_DATABASE_URL` / ambient `PG*` conflicts, non-loopback hosts, and all protected preview & persistent pilot boundaries (incl. `validateDedicatedTestDatabaseTarget` / `createSafeDedicatedT20Database`).
- `scripts/pilot/t20/pilot-lifecycle.ts` — verified start/stop/restart/status helper recording separate wrapper vs. listener PIDs, start times, readiness checks, and no-side-effect refusal guards.
- `scripts/pilot/t20/dry-run-evaluator.ts` — strict evaluators for R1-01, R1-02, and mandatory check-inventory completeness.
- `scripts/pilot/t20/synthetic-files.ts` — deterministic synthetic 20-page PDF, camera JPEG, long mixed-language PDF, version candidate PDF, and rejected `.exe` test payload.
- `scripts/pilot/t20/dataset-spec.ts` — single source of truth for the synthetic dataset, strict Gregorian date validation, `SINGLE_DATE`/`DATE_ISOLATED` scoping, and independent expected financial balances.
- `scripts/pilot/t20/seed-pilot.ts` — idempotent, non-destructive seeder invoking real LawOffice OS module interfaces with `UNSAFE_DATE_REUSE` protection and post-seed persisted date readback.
- `scripts/pilot/t20/setup-pilot-account.ts` — real Better Auth + TOTP owner provisioning writing credentials only to private local storage outside Git.
- `scripts/pilot/t20/generate-printable-pdfs.ts` — renders polished Arabic RTL printable PDFs via existing Playwright Chromium `renderHtmlToPdfBuffer` (supports `--out-dir`).
- `scripts/pilot/t20/run-technical-dry-run.ts` — technical dry-run verifier operating strictly against a disposable verification database.
- `tests/unit/t20-pilot-tooling.test.ts`, `tests/unit/t20-pilot-lifecycle.test.ts`, `tests/unit/arabic-alerts.test.ts` — unit tests for guards, lifecycle refusals, evaluators, date rollovers, and natural Arabic alert counts.
- `tests/integration/t20-pilot-seed.test.ts` — real PostgreSQL integration test proving exact balances, unknown times, 20-page download, Day A/repeat A/conflict refusal/Day B/repeat B, and singular alert copy.

## Printable PDF Artifacts (Outside Git)

Round 0 historical copies: `D:\LawOffice-T20-Evidence\pdfs\`.
Round 1 regenerated copies: `D:\LawOffice-T20-R1-Evidence\pdfs\`:
- `T20-Training-Sessions-AR.pdf`
- `T20-Observation-Log-AR.pdf`
- `T20-Daily-Reconciliation-AR.pdf`
