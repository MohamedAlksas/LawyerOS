# Task T15b Submission Report — Actual Refunds and Fee Adjustments

## Summary

- **Task ID**: `T15b` (`docs/tasks/T15b.md`) — Partial and full actual cash refunds (`REFUND`) with `originalLineId` / `refundOfId` / `MoneyAllocation(RELEASE)` lineage and remaining-refundable capacity locking, plus non-cash fee adjustments (`FEE_ADJUSTMENT`: `FEE_REDUCTION` and explicitly reviewed `RECLASSIFY_FEE_TO_ADVANCE`), S11 Arabic RTL refund dialog & fee-adjustment section, and PostgreSQL integrity migration.
- **Base commit / snapshot**: `c1a5bd36c456513a36a16cf1397bad13c8b651dd` (`feature/t15a-reversals`, per explicit project owner directive `"نفذ T15b و T15c على نفس الفرع"` stacking T15b and T15c on the T15a branch / Draft PR #32)
- **Branch / upstream / PR URL**: `feature/t15a-reversals` / `origin/feature/t15a-reversals` / [Draft PR #32](https://github.com/MohamedAlksas/LawyerOS/pull/32) -> `main`
- **Local HEAD / Checkpoint SHAs**:
  - Implementation Checkpoint #1 SHA: `f5938867d9c8517e9cb12abd780277e9cf8159fa`
  - Final Verified Implementation SHA (Checkpoint #2): `9aedd16698fffbf85b39e2eb2a46849b1051b9a4`
  - Submission / Report-Only Attestation Commit: committed directly on top of `9aedd16698fffbf85b39e2eb2a46849b1051b9a4`, touching only `docs/reviews/T15b-submission.md` (remote push combined with T15c at end of branch per same-branch directive).

## Changed Files (`c1a5bd3..9aedd16` + Report Attestation)

### Added (`8` files, incl. `T15b-submission.md`)
- `docs/reviews/T15b-submission.md`
- `playwright.t15b.config.ts`
- `prisma/migrations/20261206020000_t15b_refunds_adjustments_guards/migration.sql`
- `src/app/api/finance/transactions/[id]/refund-preview/route.ts`
- `src/components/finance/fee-adjustment-section.tsx`
- `src/components/finance/transaction-refund-dialog.tsx`
- `tests/e2e/t15b-refunds-adjustments.spec.ts`
- `tests/integration/t15b-refunds-adjustments.test.ts`

### Modified (`10` files)
- `.github/workflows/ci.yml` (added `t15b` to E2E matrix shard `t12-t15b`)
- `package.json` (added `test:e2e:t15b` and appended `--config=playwright.t15b.config.ts` to `test:e2e`)
- `src/components/finance/finance-workspace.tsx` (integrated `TransactionRefundDialog`, `FeeAdjustmentSection`, `useLeaveGuard`, distinct badges, and `receipt-refunds-notice`)
- `src/modules/finance/finance-errors.ts` (mapped `RefundCapacityExceededError`)
- `src/modules/finance/finance-http.ts` (mapped `REFUND_EXCEEDS_AVAILABLE` to HTTP `409`)
- `src/modules/finance/finance-service.ts` (updated `applyLineToBucket`, `getClientStatement` reconciliation, `consumeClientAdvanceFifo`, `getTransactionReversalPreview`; implemented `getTransactionRefundPreview`, `postRefund`, `postFeeAdjustment`)
- `src/modules/finance/finance-types.ts` (enabled `REFUND`/`FEE_ADJUSTMENT`, added `RefundCapacityExceededError`, `postRefundSchema`, `postFeeAdjustmentSchema`, `RefundPreviewDTO`, enriched DTOs)
- `tests/integration/migration-upgrade.test.ts` (added `20261206010000` -> `20261206020000` upgrade and DB guard test)
- `tests/integration/t13-finance-ledger.test.ts` (updated future-kind loop and added `reason` to raw SQL `FEE_ADJUSTMENT` inserts)
- `tests/unit/finance-validation.test.ts` (added `postRefundSchema`, `postFeeAdjustmentSchema`, `RefundCapacityExceededError`, and `applyLineToBucket` reclassification tests)

## Skills Loaded

- `D:/Lawyer/.agents/skills/lawoffice-delivery/SKILL.md`
- `D:/Lawyer/.agents/skills/lawoffice-finance/SKILL.md`
- `D:/Lawyer/.agents/skills/lawoffice-arabic-ui/SKILL.md`
- `D:/Lawyer/.agents/skills/lawoffice-testing/SKILL.md`

## Slice Routing Decision & Agency Agent Evidence

- **Slice routing decision**: Retained default T15b routing from `docs/AGENCY_AGENT_ROUTING.json` (`Lead`: `agency-backend-architect`; `Support`: `agency-database-optimizer`, `agency-test-automation-engineer`).

| Role/profile | Native invocation or conversation ID | Definition path & SHA-256 | Loaded profile path/name/hash & drift | Owned/examined paths | Inspected SHA | Result and evidence |
|---|---|---|---|---|---|---|
| Lead: `agency-backend-architect` | `535f4284-94b3-475c-bc9d-16d17fb5e3d6` | `D:/Lawyer/.agents/agents/agency-backend-architect.md` (`B501E3156C6FFC17F5CD20D98B0D7594028562A0702F2A2C229D8CE2893BDD84`) | `D:/Lawyer/.agents/skills/engineering-backend-architect/SKILL.md` / `agency-backend-architect` / `05A2FD1CBC4E1C05147B3574FE4CAD69A08E851A72D43A4591427DF6BD061AAF` (drift: none) | Owned all 17 T15b code/migration/UI/test/CI files; reconciled DB P3 (`getTransactionReversalPreview` `isReclassification`) & E2E P2/P3 (`snapshotStorage` + 200% zoom overflow check) | `c1a5bd3` -> `f593886` -> `9aedd16` | Preflight PASS; `prisma validate/generate/migrate deploy`, `typecheck`, `lint` (`0` warnings), `npm test` (`25/25`, `445` tests), `t15b-refunds-adjustments.test.ts` (`6/6`), `test:e2e:t15b` (`5/5`) all `exit 0` |
| Support: `agency-database-optimizer` | `6eea13b8-baa1-44ad-8510-d012199ee116` | `D:/Lawyer/.agents/agents/agency-database-optimizer.md` (`93455FB6A66B8DADFE76F34059FD31244F7E349BBC26EF6C100A45AC3E84EF96`) | `D:/Lawyer/.agents/skills/engineering-database-optimizer/SKILL.md` / `agency-database-optimizer` / `BD5F5E6813C8931C1387689F6A4D6137E3385734D402F72BD0DFC4292F7EE068` (drift: none) | Examined `20261206020000_t15b_refunds_adjustments_guards/migration.sql`, `finance-service.ts`, `finance-types.ts`, `migration-upgrade.test.ts` | `c1a5bd3`, `f593886`, `9aedd16` | Preflight PASS; Checkpoint #1 **CLEAN** on DB/locking/reconciliation with 1 P3 (`getTransactionReversalPreview` `isReclassification`); Checkpoint #2 re-verification **CLEAN (0 findings)**. Live execution `NOT RUN` by support |
| Support: `agency-test-automation-engineer` | `95fcb6b0-87a7-4438-ada2-b53b408ba39b` | `D:/Lawyer/.agents/agents/agency-test-automation-engineer.md` (`BF299D591248367363C1A5EC348233B8AB8EAC3516CE2F77CBFE137C3ED041D6`) | `D:/Lawyer/.agents/skills/testing-test-automation-engineer/SKILL.md` / `agency-test-automation-engineer` / `AF5A9B7EF8ECEDF45988AE39EE169050B036037466A4D7FC4BF476FAD847CAB4` (drift: none) | Examined all T15b unit/integration/migration/E2E tests, `playwright.t15b.config.ts`, `package.json`, `ci.yml` | `c1a5bd3`, `f593886`, `9aedd16` | Preflight PASS; Checkpoint #1 flagged P2 (`snapshotStorage` in `T15b-TC-07`) & P3 (200% zoom overflow assertion); Checkpoint #2 re-verification **CLEAN (0 findings)**. Live execution `NOT RUN` by support |

## Behavior Delivered & Cash-vs-Ledger Verification

| Scenario | Expected Result | Observed (`T15b-TC-01` .. `T15b-TC-04`) |
|---|---|---|
| `T15b-TC-01`: 15,000 fees, 5,000 collected -> `REFUND` 1,000 | `feesDue = 11,000`, `feesCashCollected = 4,000`, `recordedCashNet = 4,000`, 1 `REFUND`, 0 `REVERSAL`, immutable receipt | `feesDuePiastres = '1100000'`, `feesCashCollectedPiastres = '400000'`, `recordedCashNetPiastres = '400000'`, `reconciled = true` |
| `T15b-TC-02`: 2,000 advance, 700 spent -> `REFUND` 400 -> try 901; source cap even with other funds | `advanceAvailable = 900`, cash `-400`, zero fee income; both excessive cases fail | `advanceAvailablePiastres = '90000'`; `90100` & source-cap excess rejected (`409`) |
| `T15b-TC-03`: 1,200 reimbursement -> `REFUND` 300 | `expensesDue = 300`, fee debt & collection unchanged | `expensesDuePiastres = '30000'`, fee totals unchanged |
| `T15b-TC-04`: `FEE_REDUCTION` 500 on 2,000 + `RECLASSIFY_FEE_TO_ADVANCE` 1,000 | 1,500 due after reduction; zero cash change; reclassified advance spendable | `feesDue = 1,500`, `recordedCashNet` unchanged, `ADVANCE_SPEND` from reclassified source succeeds |

## Requirements & Acceptance Matrix (`T15b-TC-01` .. `T15b-TC-07`)

- `T15b-TC-01` (PG + Browser): Passed (`t15b-refunds-adjustments.test.ts` + `t15b-refunds-adjustments.spec.ts`).
- `T15b-TC-02` (PG): Passed (`t15b-refunds-adjustments.test.ts`).
- `T15b-TC-03` (PG): Passed (`t15b-refunds-adjustments.test.ts`).
- `T15b-TC-04` (PG + Browser): Passed (`t15b-refunds-adjustments.test.ts` + `t15b-refunds-adjustments.spec.ts`).
- `T15b-TC-05` (PG + HTTP): Passed (`t15b-refunds-adjustments.test.ts`).
- `T15b-TC-06` (PG): Passed (`t15b-refunds-adjustments.test.ts` — both `simulateAllocationFailure: true` and `simulateFailure: true` rolled back and replayed cleanly).
- `T15b-TC-07` (Browser `@responsive @a11y` at `1440`/`768`/`390` + `200%` zoom + `snapshotStorage` + screenshots): Passed (`t15b-refunds-adjustments.spec.ts`).

## Commands Actually Run + Exit Status

- `npx.cmd prisma validate` / `generate` / `migrate deploy` / `migrate status` -> **exit `0`**
- `npm.cmd run typecheck` -> **exit `0`**
- `npm.cmd run lint` -> **exit `0`** (`0` errors, `0` warnings)
- `npm.cmd test` -> **exit `0`** (`25/25` files, `445/445` unit tests)
- `npx.cmd vitest run tests/integration/t15b-refunds-adjustments.test.ts tests/integration/t15a-reversals.test.ts` (on Checkpoint #2 `9aedd16`) -> **exit `0`** (`2/2` files, `11/11` tests)
- `npx.cmd vitest run tests/integration/t14-expenses-advances.test.ts tests/integration/t13-finance-ledger.test.ts` (on `f593886`) -> **exit `0`** (`20/20` tests)
- `npx.cmd vitest run tests/integration/migration-upgrade.test.ts -t "20261206020000_t15b_refunds_adjustments_guards"` (on `f593886`) -> **exit `0`** (`1` passed, `31` skipped; full 32-test file runs at end of T15c)
- `$env:NODE_ENV='production'; npm.cmd run build` (on Checkpoint #2 `9aedd16`) -> **exit `0`** (`32/32` static pages)
- `$env:PLAYWRIGHT_PORT='3316'; npm.cmd run test:e2e:t15b` (on Checkpoint #2 `9aedd16`) -> **exit `0`** (`5/5` tests)
- `$env:PLAYWRIGHT_PORT='3315'; npm.cmd run test:e2e:t15a` (on `f593886`) -> **exit `0`** (`4/4` tests)
- `Test-Path D:\Lawyer\storage` -> **`False`**

## Known Limitations / `NOT RUN` Checks

- Multi-client distribution (`MIXED_RECEIPT`) and `OPENING_BALANCE` belong to `T15c` (executed next on this same branch per owner directive); PDF binary exports belong to `T16` (`NOT RUN`).
- Remote push for `T15b` + `T15c` is performed together after `T15c` completion on `feature/t15a-reversals`.


## Post-Submission Audit & Remediation (2026-12-06)

- **Hardening Commit Recorded**: `30d698b` (`20261206040000_t15_audit_hardening`).
- **Review Fixes (`20261206050000_t15_review_fixes`)**:
  - **Refunding `RECLASSIFY_FEE_TO_ADVANCE` (`FEE_ADJUSTMENT`)**: updated `trg_money_transaction_reversal_guard()` in `prisma/migrations/20261206050000_t15_review_fixes/migration.sql`, `loadTransactionsDTO`, `getTransactionRefundPreview`, `postRefundInternal`, and `finance-workspace.tsx` to permit refunding `CLIENT_ADVANCE` credit lines created by `RECLASSIFY_FEE_TO_ADVANCE` while blocking `FEE_REDUCTION`.
  - **Opening Fee Reduction (`FEE_REDUCTION`)**: updated `postFeeReductionSchema` (`finance-types.ts`), `postFeeAdjustmentInternal` (`finance-service.ts`), and `FeeAdjustmentSection` (`fee-adjustment-section.tsx`) to support reducing open `FEE_RECEIVABLE` opening balance lines (`openingReceivableLineId`), plus per-line client/cap selection (`eligibleFeeLines`) in `RECLASSIFY_FEE_TO_ADVANCE`.
  - **Refund Preview & Dialog Polish**: populated `allocations` across all eligible non-advance lines with `sourceLineId`, `FEE_CHARGE`/`EXPENSE` mapping, opening line descriptions, and `matterTitle`; fixed `dirty` tracking via `initialAmountEgpRef`, per-line remaining limit, account-type labels, and `payeePartyId` fallback in `transaction-refund-dialog.tsx`.
  - **Tests Added**: unit validation for `openingReceivableLineId`, migration upgrade test for `20261206050000_t15_review_fixes`, and PG integration tests for `RECLASSIFY_FEE_TO_ADVANCE` refunds, opening `FEE_REDUCTION`, and `RESTORED_ALLOCATION_EXCEEDS_BOUNDS`.
- **Fresh Verification Results**:
  - `npm.cmd run typecheck` -> exit `0`
  - `npm.cmd run lint` -> exit `0`
  - `npm.cmd test` -> `25/25` files, `447/447` passed
  - `tests/integration/t15b-refunds-adjustments.test.ts` -> `8/8` passed
  - `tests/integration/migration-upgrade.test.ts -t "202612060"` -> `5/5` passed (`30` skipped)
  - `npm.cmd run test:e2e:t15b` -> `5/5` passed

## Full Review Remediation (2026-12-07)

- **Remediation Commit**: `64a5f6f77de42f83a3e0857d176abfa980c2890d` (`64a5f6f`) on `feature/t15a-reversals`.
- **Key Fixes**:
  - `prisma/migrations/20261207000000_t15_full_review_remediation/migration.sql`: enforced per-source `CLIENT_ADVANCE` refund capacity cap on `REFUND` and excluded reversed `REFUND`s in `trg_advance_application_bounds()`.
  - `src/modules/finance/finance-service.ts`: blocked `FEE_REDUCTION` in `getTransactionRefundPreview` (`canRefund: false`), added `reclassifiableRemainingPiastres` on `FEE_RECEIVABLE` credit lines, sorted `allocationReleases`, and validated/fell back `resolvedPayeePartyId` when default payer is archived.
  - `src/components/finance/transaction-refund-dialog.tsx` & `fee-adjustment-section.tsx`: added `selectableParties` payee selector (`refund-payee-select`), line-specific amounts, RTL minus `<bdi>`, `401` session-expiry handling, inline `fieldErrors`, `"إلغاء المحاولة وتعديل البيانات"`, tab-switch reset, `formatEgpPiastres('0')`, and `noValidate`.
  - Added regression tests in `tests/integration/t15b-refunds-adjustments.test.ts` (`T15b-Reg-01`), `tests/integration/migration-upgrade.test.ts` (`20261207000000`), and `tests/e2e/t15b-refunds-adjustments.spec.ts`.
  - Repo inventory note: `44` integration test files and `15` Playwright configs.
- **Observed Verification Results (on `64a5f6f`)**:
  - `git diff --check a51195e..HEAD`, `npx.cmd prisma validate`, `npx.cmd tsc --noEmit`, `npm.cmd run lint` -> exit `0`
  - `npm.cmd run test` -> exit `0` (`25/25` files, `447/447` unit tests)
  - `t13..t15c` integration suite -> exit `0` (`5/5` files, `42/42` tests; `t15b-refunds-adjustments.test.ts` `9/9`)
  - `migration-upgrade.test.ts -t "20261207000000"` -> exit `0` (`1` passed, `35` skipped)
  - T05–T12 regression integration suite -> exit `0` (`6/6` files, `48/48` tests)
  - `$env:NODE_ENV='production'; npm.cmd run build` -> exit `0` (`32/32` pages)
  - Playwright E2E: `t15a` (`4/4`), `t15b` (`5/5`), `t15c` (`5/5`), `t13` (`10/10`), `t14` (`4/4`) -> all exit `0`

## Deep-Audit Remediation Addendum (2026-12-07)

- **Migration & DB Hardening (`prisma/migrations/20261207010000_t15_deep_audit_remediation/migration.sql`)**:
  - `C2`: Restricted `REFUND` lines to `CASH_CLEARING` `CREDIT` (`original_line_id IS NULL`) and non-cash `DEBIT` (`original_line_id IS NOT NULL`) on `FEE_RECEIVABLE`/`EXPENSE_RECEIVABLE`/`CLIENT_ADVANCE`.
  - `H1`: Unified `CLIENT_ADVANCE` refund bounds through `trg_advance_application_bounds` to eliminate AB-BA lock inversion.
- **Backend & UI Fixes**:
  - `src/modules/finance/finance-types.ts` & `finance-service.ts`: converted `postFeeAdjustmentSchema` to `z.discriminatedUnion('adjustmentType', ...)` (`L2`), added `payeePartyId`/`payeeName` (`L3`), `alreadyRefundedPiastres` on `RefundPreviewDTO['refundableLines']` (`H11`), active-first `defaultPayee` fallback (`M2`), `selectableParties` on `MatterFinanceSummaryDTO` (`M1`), and aligned lock order (`money_account` before `money_line`) in `postRefundInternal`/`postFeeAdjustmentInternal`.
  - `src/components/finance/transaction-refund-dialog.tsx` & `fee-adjustment-section.tsx`: fixed `EgpReadOnly` formatting (`H7`), removed premature `setFrozenPayload` (`H8`), preserved frozen payloads across `401` with new-tab `/login` links (`H9`), fixed `alreadyRefundedPiastres` display (`H11`), added `confirmDiscardFrozen`, focus management, and `text-base sm:text-sm` inputs (`M10`).
  - `tests/integration/t15b-refunds-adjustments.test.ts` & `tests/helpers/matter-test-helper.ts`: fixed tautological `FINANCE_REFUND_POSTED` audit count check, unique DB name, `120_000` `beforeAll` timeout, `M2`/`H11` assertions, and leaf-first `money_line` cleanup compatible with `C2`.
- **Observed Verification Results (Post-Remediation)**:
  - `npm.cmd run typecheck` & `npm.cmd run lint` (`0` errors, `0` warnings) -> exit `0`
  - `npm.cmd test` -> exit `0` (`25/25` files, `448/448` unit tests)
  - `tests/integration/t15b-refunds-adjustments.test.ts` -> exit `0` (`9/9`)
  - `tests/integration/migration-upgrade.test.ts` (`20261206050000`, `20261207000000`, `20261207010000`) -> exit `0`
  - `$env:NODE_ENV='production'; npm.cmd run build` -> exit `0` (`32/32` pages)
  - `npm.cmd run test:e2e:t15b` -> exit `0` (`5/5`, zero cleanup warnings).


## Final Audit Remediation Addendum (2026-12-07)

- **Migration (`prisma/migrations/20261207020000_t15_final_audit_remediation/migration.sql`)**:
  - Enforced `REFUND` `RELEASE` allocation matching against `original_line_id` and per-line debit bounds in `trg_money_allocation_integrity()` and `trg_assert_posted_transaction_balanced()`.
- **Backend & UI Fixes**:
  - `src/modules/finance/finance-service.ts`: validated `sourceTransactionId` `status`/`kind`/`reversedBy` before `ScopeMismatchError` in `RECLASSIFY_FEE_TO_ADVANCE`, added `simulateAllocationFailure` hook to `postFeeAdjustmentInternal`, threw `AlreadyReversedError` on reversed opening reduction, selected sole eligible non-archived/non-exhausted line when `sourceLineId` is omitted in `postRefundInternal`, reported advance portion as `originalAmountPiastres` in `OPENING_BALANCE` refund preview, and enforced unconditional archived-client check in `lockMatterAndClientAndParties`.
  - `src/components/finance/transaction-refund-dialog.tsx`: selected first line with `refundableRemainingPiastres > 0n` and added `aria-busy` + retry spinner text.
  - `tests/integration/t15b-refunds-adjustments.test.ts` & `tests/integration/migration-upgrade.test.ts`: added regressions for `400` bad-kind reclassification, `simulateAllocationFailure`, archived-client rejection, archived-matter zeroed capacities, and `20261207020000` SQL guards.
- **Observed Verification Results**:
  - `npx.cmd prisma validate`, `generate`, `migrate deploy` (45 migrations), `migrate status` -> exit `0`
  - `npm.cmd run typecheck` & `npm.cmd run lint` (`0` errors, `0` warnings) -> exit `0`
  - `npm.cmd test` -> `25/25` files, `448/448` unit tests -> exit `0`
  - `tests/integration/t15b-refunds-adjustments.test.ts` (`9/9`), `t13` (`12/12`), `t14` (`8/8`) -> exit `0`
  - `tests/integration/migration-upgrade.test.ts -t "20261207010000|20261207020000"` (`2` passed, `36` skipped) -> exit `0`
  - `$env:NODE_ENV='production'; npm.cmd run build` -> exit `0` (`32/32` pages)
  - Playwright E2E: `t15a` (`4/4`), `t15b` (`5/5`), `t15c` (`5/5`), `t13` (`10/10`), `t14` (`4/4`) -> all exit `0`, `storage_exists=False`.