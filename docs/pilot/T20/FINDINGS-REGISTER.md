# T20 Prioritized Findings Register

> **Rule:** Never invent findings. Keep **Technical Review / Dry-Run Findings** strictly separate from **Actual Lawyer Observation Findings**.

## Severity Definitions (`docs/REVIEW_PROTOCOL.md` aligned)

| Severity | Meaning | Blocking Impact |
|---|---|---|
| **P0** | Risk of data loss, incorrect financial posting, confidentiality breach, or critical operational failure | Immediately blocks pilot / merge / operation |
| **P1** | A core daily workflow cannot be completed reliably | Must be resolved before milestone acceptance |
| **P2** | Significant confusion, unnecessary effort, or repeated assistance required (with workaround) | Recorded for owner prioritization |
| **P3** | Cosmetic or lower-impact usability improvement | Backlog item |

## 1. Round 1 Review Corrections & Technical Dry-Run Findings (Phase A)

| Finding ID | Date | Severity | Area / Screen | Baseline Behavior (`14e963b`) | Fix Applied (Round 1) | Regression Test / Evidence | Status |
|---|---|---|---|---|---|---|---|
| `R1-01` | 2026-12-27 | `P1` | `run-technical-dry-run.ts` / Matter `M4` edit conflict | `PATCH /api/matters/:id` returned `404` and fallback branch still recorded `PASS`. | Removed false-positive fallback; replaced with real two-context `/matters/[id]/edit` Server Action conflict + explicit reload recovery, strict evaluator (`evaluateConcurrentConflictOutcome`), and mandatory check gate. | `tests/unit/t20-pilot-tooling.test.ts` (negative controls), `tests/e2e/t06-matters-failure-ux.spec.ts` (`R1-01`), `dryrun-r1-01-conflict-m4.png` | **FIXED — VERIFIED** |
| `R1-02` | 2026-12-27 | `P1` | `run-technical-dry-run.ts` / `H1` uncertain save & safe retry | Only toggled `navigator.onLine`; did not test pre-send failure or real-commit-then-lost-response retry. | Added `FAIL-B1-PRESEND-FAILURE` (zero DB effects, honest Arabic banner), `FAIL-B2-COMMIT-LOST-RESPONSE` (real server commit verified in DB before withholding response), and `FAIL-B3-SAFE-RETRY` (SHA-256 key/payload match, zero duplicate effects), plus strict evaluators. | `tests/unit/t20-pilot-tooling.test.ts` (negative controls), `tests/e2e/t08-hearings.spec.ts` (`R1-02`), `dryrun-r1-02-uncertain-h1.png` | **FIXED — VERIFIED** |
| `R1-03` | 2026-12-27 | `P2` | `ENVIRONMENT-RUNBOOK.md` / server startup & shutdown | Unconditional `taskkill /PID ... /T /F` using stale wrapper PID (`31368` vs listener `2208` / wrapper `22300`). | Added `scripts/pilot/t20/pilot-lifecycle.ts` capturing separate wrapper/listener PIDs, start times, readiness check, protected-target refusals, no-side-effect validation refusals, and DB-stop guard. Retired unconditional PID-tree kill and added future reconciliation procedure for `D:\Lawyer-T20-Pilot` (not applied live). | `tests/unit/t20-pilot-lifecycle.test.ts` (mock refusals + real ephemeral HTTP server) | **FIXED — VERIFIED** |
| `R1-04` | 2026-12-27 | `P2` | `seed-pilot.ts`, `dataset-spec.ts` / pilot dates | Matched hearings by purpose and tasks/deadlines by title without checking persisted dates, risking silent reuse of wrong dates. | Strict `validateStrictCalendarDate` validation, `UNSAFE_DATE_REUSE` conflict refusal in `SINGLE_DATE` mode, explicit `DATE_ISOLATED` (`--dataset-scope=date`) mode for multi-date isolation without touching prior records/balances, post-seed persisted date/time readback (`manifest.verifiedDates`), and UI date checks (`DATE-UI-*`). | `tests/unit/t20-pilot-tooling.test.ts` (date rollover & invalid refusal), `tests/integration/t20-pilot-seed.test.ts` (Day A -> repeat A -> lawyer record -> conflict refusal -> Day B -> repeat B) | **FIXED — VERIFIED** |
| `T20-DR-01` | 2026-12-27 | `P3` *(owner-authorized fix)* | `src/components/app-header.tsx`, `src/components/home/diwan-home-view.tsx`, `src/app/globals.css` | At `200%` root font scale (`32px`): `1440×900` search prompt clipped (`42/388` px, `"اب..."`), `"يحتاج انتباهك"` crushed (`329px` panel, `87px` alert text, 6–10 lines); `768×1024` search clipped (`231/388`) and alert text `64px` wide; `390×844` alert text `136px` wide due to `rem`-scaled icon box. | Allowed header wrapping with `min-w-[min(100%,18rem)]` and `max-w-[28rem]` search trigger; switched home grid to CSS container queries (`@container (min-width: 44rem)` / `48rem`) so `200%` stacks full width; fixed decorative alert icon box to `40px×40px`. Preserves `100%` Diwan layout. | `tests/e2e/t04-03-responsive-reflow.spec.ts`, `tests/e2e/t09-diwan-today.spec.ts`, `D:\LawOffice-T20-R1-Evidence\ui-before\` vs `ui-after\` | **FIXED — VERIFIED** |
| `T20-DR-02` | 2026-12-27 | `P3` *(owner-authorized fix)* | `src/lib/arabic-alerts.ts`, `src/modules/productivity/productivity-service.ts` | Singular alerts rendered `"يوجد 1 موعداً قانونياً..."` and `"يوجد 1 مهمة متأخرة..."`. | Added `src/lib/arabic-alerts.ts` (`formatDraftDeadlinesAlert`, `formatOverdueConfirmedDeadlinesAlert`, `formatOverdueTasksAlert`) handling `0` (hidden), singular, dual, plural, compound numbers (`100`, `101`, `102`, `111`, `200+`) naturally in `ar-EG`, preserving Latin digits and manual-review distinction. | `tests/unit/arabic-alerts.test.ts`, `tests/integration/t20-pilot-seed.test.ts`, `tests/e2e/t09-diwan-today.spec.ts`, `DR-11-ARABIC-ALERT-COUNTS` | **FIXED — VERIFIED** |

> *Historical note:* Original Round 0 (`14e963b`) `17/17` report remains untouched in `D:\LawOffice-T20-Evidence\dry-run-results.json`. Round 1 fresh results reside in `D:\LawOffice-T20-R1-Evidence\`.

### Round 2 follow-up to R1-03 and the technical verdict

| ID | Change | Regression evidence |
|---|---|---|
| R2-01 | Exact process start and wrapper identity required | Replacement after 1, 2000 or 2500 ms, changed ancestry |
| R2-02 | Pin full Docker ID and scope by name and PostgreSQL binding | Substituted name, ID, binding and missing container, including a change after application exit |
| R2-03 | Validate before stopping for restart | Invalid auth, missing DB, missing build and conflicting launch options leave current state intact |
| R2-04 | Explicit environment mode and matching listener URLs | Missing mode, persistent port, conflicting PORT and URL cases |
| R2-05 | Require five teardown outcomes before PASS | Failure injection for each release step and blocked database removal after shutdown failure |

See `tests/unit/t20-pilot-lifecycle.test.ts` and `tests/unit/t20-rehearsal-cleanup.test.ts`. These are technical findings only.

## 2. Actual Lawyer Observation Findings (Phase B — Empty)

> **Status:** `NOT RUN — Awaiting actual observed participation by the project owner's father.`

| Finding ID | Date | Scenario ID | Device | Screen | Actual Behavior | Expected Behavior | User Impact | Reproduction Steps | Assistance Required | Evidence Ref | Severity | Priority | Proposed Correction | Responsible Party | Status | Retest Result | Owner Decision |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| *None recorded yet — awaiting real pilot sessions.* | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — |
