# Task T15a Submission Report — Full Reversal of an Erroneous Financial Record

## Summary

- **Task ID**: `T15a` (`docs/tasks/T15a.md`) — Full ledger reversal of an erroneous posted financial record (`reverseTransaction`, `getTransactionReversalPreview`), exact opposite `MoneyLine` mirroring with `originalLineId` lineage, atomic `MoneyAllocation(RELEASE)` and `AdvanceApplication` compensation, dependency blocking (later refunds, unresolved settlements, consumed advances), S11 Arabic RTL reversal confirmation dialog and history cross-references, and PostgreSQL integrity migration.
- **Base commit / snapshot**: `a51195e14c8967e9dd1c828b71211ae7fe7e40d3` (`origin/main`, includes merged T14 PR #29 `87e52bc` and PR #31 `a51195e`)
- **Branch / upstream / PR URL**: `feature/t15a-reversals` / `origin/feature/t15a-reversals` / [Draft PR #32](https://github.com/MohamedAlksas/LawyerOS/pull/32) -> `main`
- **Local HEAD / independently verified remote pushed SHA**:
  - Implementation Checkpoint #1 SHA: `e3a5a39a6b186d945f3000f87f99c3f9b0607035`
  - Final Verified Implementation SHA (Checkpoint #2, tested locally and pushed to `origin/feature/t15a-reversals`): `2e967b58c0867e37b26f0549df1b6326d00b97fe`
  - GitHub Actions CI Run on Checkpoint #2: [Run #47648672936](https://github.com/MohamedAlksas/LawyerOS/actions/runs/47648672936) (`in_progress` at submission commit time)
  - Submission / Report-Only Attestation Commit: committed directly on top of `2e967b58c0867e37b26f0549df1b6326d00b97fe`, touching only `docs/reviews/T15a-submission.md`.

## Changed Files (`a51195e..2e967b5` + Report Attestation)

### Added (`8` files, incl. `T15a-submission.md`)
- `docs/reviews/T15a-submission.md`
- `playwright.t15a.config.ts`
- `prisma/migrations/20261206010000_t15a_reversal_integrity_guards/migration.sql`
- `src/app/api/finance/transactions/[id]/reversal-preview/route.ts`
- `src/app/api/finance/transactions/[id]/reverse/route.ts`
- `src/components/finance/transaction-reversal-dialog.tsx`
- `tests/e2e/t15a-reversals.spec.ts`
- `tests/integration/t15a-reversals.test.ts`

### Modified (`10` files)
- `.github/workflows/ci.yml` (updated E2E shard `t12-t14` -> `t12-t15a` with `suites: t12 t13 t14 t15a`)
- `package.json` (added `test:e2e:t15a` and appended `--config=playwright.t15a.config.ts` to `test:e2e`)
- `src/components/finance/finance-workspace.tsx` (added `REVERSAL` label, reversal lineage badges, `عكس تسجيل خاطئ` action, `TransactionReversalDialog` integration, and `receipt-reversed-notice` cross-reference in `finance-receipt-dialog`)
- `src/modules/finance/finance-errors.ts` (mapped `AlreadyReversedError` and `ReversalBlockedError`)
- `src/modules/finance/finance-http.ts` (mapped `ALREADY_REVERSED` and `REVERSAL_BLOCKED` to HTTP `409`)
- `src/modules/finance/finance-service.ts` (enriched `loadTransactionsDTO` and `getReceipt`/`mapReceiptToDTO`; implemented `evaluateReversalBlockers`, `getTransactionReversalPreview`, and `reverseTransaction`)
- `src/modules/finance/finance-types.ts` (added `AlreadyReversedError`, `ReversalBlockedError`, `simulateAllocationFailure`, `assertNoPartialReversalFields`, `reverseTransactionSchema`, `ReversalBlockerDTO`, `ReversalPreviewDTO`, `ReverseTransactionInput`, `ReverseTransactionResult`, and enriched DTOs)
- `tests/helpers/matter-test-helper.ts` (updated `cleanupMatterFixtures` for FK-safe deletion of self-referencing reversal/refund rows)
- `tests/integration/migration-upgrade.test.ts` (added T14/code-review-hardening -> T15a upgrade & DB guard verification)
- `tests/unit/finance-validation.test.ts` (added `reverseTransactionSchema`, partial-key rejection, HTTP `409` mapping, and synthetic reversal balance tests)

## Skills Loaded

All required project skills were read directly from disk before implementation and verification:

- `D:/Lawyer/.agents/skills/lawoffice-delivery/SKILL.md` — Single-task execution scope, `feature/t15a-reversals` branch/PR workflow, native Agency child coordination, and report-only attestation commit separation.
- `D:/Lawyer/.agents/skills/lawoffice-finance/SKILL.md` — `bigint` EGP piastres, immutable posted entries, `REVERSAL` as ledger correction (no physical cash disbursement / no `REFUND` substitution), full-amount-only reversal, allocation release, dependency blocking, locking, and idempotency.
- `D:/Lawyer/.agents/skills/lawoffice-arabic-ui/SKILL.md` — Arabic RTL (`dir="rtl"`, `lang="ar-EG"`), `<bdi dir="ltr">` numeric/reference isolation, `>= 44px` touch targets, visible focus, zero confidential browser storage, and 390/768/1440px + 200% zoom verification.
- `D:/Lawyer/.agents/skills/lawoffice-testing/SKILL.md` — Test-first behavioral verification, real PostgreSQL concurrency/rollback/migration-upgrade checks, and E2E journey verification.

## Slice Routing Decision & Agency Agent Evidence

- **Slice routing decision**: Retained default T15a routing from `docs/AGENCY_AGENT_ROUTING.json` (`Lead`: `agency-backend-architect`; `Support`: `agency-database-optimizer`, `agency-test-automation-engineer`). The task is centered on relational ledger reversal invariants, PostgreSQL concurrency/locking/triggers, S11 reversal UI, and comprehensive PostgreSQL + Playwright verification. Canonical `invoke_subagent` TypeNames worked directly without needing `lawoffice-native-*` aliases.

| Role/profile | Native invocation or conversation ID | Definition path & SHA-256 | Loaded profile path/name/hash & drift | Owned/examined paths | Inspected SHA | Result and evidence |
|---|---|---|---|---|---|---|
| Lead: `agency-backend-architect` | `a6ca2b02-4cb0-4d09-93f2-c686ed830ce4` | `D:/Lawyer/.agents/agents/agency-backend-architect.md` (`B501E3156C6FFC17F5CD20D98B0D7594028562A0702F2A2C229D8CE2893BDD84`) | `D:/Lawyer/.agents/skills/engineering-backend-architect/SKILL.md` / `agency-backend-architect` / `05A2FD1CBC4E1C05147B3574FE4CAD69A08E851A72D43A4591427DF6BD061AAF` (drift: none) | Owned implementation of all 17 T15a code/schema/UI/test/CI files; reconciled `migration-upgrade.test.ts` transaction-boundary fix and fixed `t15a-reversals.spec.ts:156` formatting expectation | `a51195e` -> `e3a5a39` -> `2e967b5` | Preflight PASS; test-first failing unit run (`exit 1`) -> implementation green (`prisma validate/generate/migrate deploy`, `typecheck`, `lint`, `npm test` `25/25`, `t15a-reversals.test.ts` `5/5`, `test:e2e:t15a` `4/4` all `exit 0`) |
| Support: `agency-database-optimizer` | `d65e60a9-08d3-4a4e-bb67-140282686a55` | `D:/Lawyer/.agents/agents/agency-database-optimizer.md` (`93455FB6A66B8DADFE76F34059FD31244F7E349BBC26EF6C100A45AC3E84EF96`) | `D:/Lawyer/.agents/skills/engineering-database-optimizer/SKILL.md` / `agency-database-optimizer` / `BD5F5E6813C8931C1387689F6A4D6137E3385734D402F72BD0DFC4292F7EE068` (drift: none) | Examined `20261206010000_t15a_reversal_integrity_guards/migration.sql`, `finance-service.ts`, `matter-test-helper.ts`, `migration-upgrade.test.ts`, and `e3a5a39..2e967b5` diff | `a51195e`, `e3a5a39`, `2e967b5` | Preflight PASS; Checkpoint #1 review **CLEAN (0 findings)**; Checkpoint #2 re-verification **CLEAN (0 findings)**. Live DB execution `NOT RUN` by support (executed by coordinator) |
| Support: `agency-test-automation-engineer` | `c227eabc-9793-4d5b-9606-603aebb0bfe6` | `D:/Lawyer/.agents/agents/agency-test-automation-engineer.md` (`BF299D591248367363C1A5EC348233B8AB8EAC3516CE2F77CBFE137C3ED041D6`) | `D:/Lawyer/.agents/skills/testing-test-automation-engineer/SKILL.md` / `agency-test-automation-engineer` / `AF5A9B7EF8ECEDF45988AE39EE169050B036037466A4D7FC4BF476FAD847CAB4` (drift: none) | Examined all T15a unit, integration, migration, and E2E tests, `playwright.t15a.config.ts`, `package.json`, `.github/workflows/ci.yml`, and `e3a5a39..2e967b5` diff | `a51195e`, `e3a5a39`, `2e967b5` | Preflight PASS; `finance-validation.test.ts` (`19/19`) & `playwright --list` (`4` tests) `exit 0`; Checkpoint #1 review **CLEAN (0 findings)**; Checkpoint #2 re-verification **CLEAN (0 findings)**. Live PG/browser execution `NOT RUN` by support (executed by coordinator) |

## Behavior Delivered

1. **PostgreSQL Integrity Guards (`prisma/migrations/20261206010000_t15a_reversal_integrity_guards/migration.sql`)**:
   - Added partial unique index `money_line_tx_original_line_id_key` on `("transaction_id", "original_line_id") WHERE "original_line_id" IS NOT NULL`.
   - Updated `trg_money_line_integrity` (`SECURITY INVOKER`, `SET search_path = public, pg_catalog`) to reject `REVERSAL` lines whose `amount_piastres` differs from `original_line_id`.
   - Updated `trg_money_allocation_integrity` (`SECURITY INVOKER`, `SET search_path = public, pg_catalog`) so `REVERSAL` `RELEASE` rows must reference `v_settle."transaction_id"` (never silently releasing a settlement when reversing a receivable charge).
   - Updated `trg_assert_posted_transaction_balanced` (`SECURITY INVOKER`, `SET search_path = public, pg_catalog`) to block reversing a `CLIENT_ADVANCE` `CREDIT` line with non-zero net `advance_application`, and removed dead duplicate `REFUND` code.
2. **Module Commands & Reads (`src/modules/finance/`)**:
   - `getTransactionReversalPreview(actor, transactionId)` (`READ_FINANCE`, `RepeatableRead`) and `reverseTransaction(actor, rawInput, options?)` (`WRITE_FINANCE`, `runFinanceCommand`).
   - Enforces full-amount-only reversal (rejects partial keys before Zod), mandatory `reason`, deterministic lock ordering (`matter` -> `money_transaction` -> `money_line`s -> `money_account`s), dependency blockers (`DRAFT_TRANSACTION`, `CANNOT_REVERSE_REVERSAL`, `ALREADY_REVERSED`, `MATTER_ARCHIVED`, `HAS_LATER_REFUND`, `HAS_UNRESOLVED_SETTLEMENTS`, `ADVANCE_CONSUMED`), exact opposite `MoneyLine`s with `originalLineId`, `MoneyAllocation(RELEASE)` for active settlement allocations, `AdvanceApplication` compensation for `CLIENT_ADVANCE` debits, `AuditEvent` logging, and zero new `Receipt` creation.
   - HTTP routes: `GET /api/finance/transactions/[id]/reversal-preview` and `POST /api/finance/transactions/[id]/reverse`, while `PATCH`/`DELETE /api/finance/transactions/[id]` continue returning `409 IMMUTABLE_POSTED_RECORD`.
3. **S11 Arabic RTL Reversal UI (`src/components/finance/`)**:
   - `TransactionReversalDialog` displays read-only full amount, explicit Arabic ledger-correction-only notice (`لا يصرف أموالاً فعلية`), pre-posting 4-balance projection or actionable blockers, required reason, and frozen-payload idempotent retry.
   - `FinanceWorkspace` displays reversal lineage badges, `عكس تسجيل خاطئ` action on eligible posted records, and `receipt-reversed-notice` cross-reference banner in `finance-receipt-dialog` while keeping original immutable receipt headers intact.

## Cash-vs-Ledger Verification Table

| Scenario | Expected Ledger & Cash Effect | Observed (`T15a-TC-01` & `T15a-TC-02`) |
|---|---|---|
| 1. Agreement 15,000 + two 5,000 fee receipts (1 actual receipt entered twice) | `feesDue = 5,000`, `feesCashCollected = 10,000`, `recordedCashNet = 10,000` (erroneous duplicate) | `feesDuePiastres = '500000'`, `feesCashCollectedPiastres = '1000000'`, `recordedCashNetPiastres = '1000000'` |
| 2. Reverse ONLY duplicate 5,000 receipt (`REVERSAL`, no `REFUND`) | `feesDue = 10,000`, `feesCashCollected = 5,000`, `recordedCashNet = 5,000`, 0 `REFUND` rows, both original receipts preserved, `reconciled = true` | `feesDuePiastres = '1000000'`, `feesCashCollectedPiastres = '500000'`, `recordedCashNetPiastres = '500000'`, `refundCount = 0`, `reconciled = true` (PG `T15a-TC-01`) |
| 3. Reverse `ADVANCE_SPEND` 700 on 2,000 advance | `advanceAvailable` restores from `1,300` to `2,000` with compensating `AdvanceApplication` (`reversalOfId` + `reversalTransactionId`) | `advanceAvailablePiastres = '200000'`, compensating `AdvanceApplication` persisted (PG `T15a-TC-02`) |
| 4. Reverse unconsumed `ADVANCE_RECEIPT` 2,000 | `advanceAvailable = 0`, `recordedCashNet` decreases by `2,000` | `advanceAvailablePiastres = '0'` |

## Requirements & Acceptance Matrix (`T15a-TC-01` .. `T15a-TC-06`)

| TC ID | Level | Verified Behavior & Evidence |
|---|---|---|
| `T15a-TC-01` | PG + Browser | `tests/integration/t15a-reversals.test.ts` + `tests/e2e/t15a-reversals.spec.ts`: 15,000 EGP agreement + duplicate 5,000 EGP receipt -> reversing duplicate yields `feesDue = 10,000`, `feesCashCollected = 5,000`, `recordedCashNet = 5,000`, 0 `REFUND` rows, both originals visible, reversed receipt shows `receipt-reversed-notice` while retained receipt remains unreversed. |
| `T15a-TC-02` | PG | `tests/integration/t15a-reversals.test.ts`: Reversing allocated `FEE_PAYMENT` creates 1:1 opposite `MoneyLine`s with `originalLineId`, releases only its `MoneyAllocation` (`RELEASE`), reopens `FeeCharge` debt once (`1,000,000` piastres), writes `FINANCE_TRANSACTION_REVERSED` audit event; also verifies `ADVANCE_SPEND` compensation and unconsumed `ADVANCE_RECEIPT` reversal. |
| `T15a-TC-03` | PG | `tests/integration/t15a-reversals.test.ts`: Two concurrent sessions racing distinct reversal `idempotencyKey`s (`Promise.allSettled`) -> 1 succeeds, 1 fails (`AlreadyReversedError`); replay with winning key returns identical `reversalTransaction.id`; altered reason under winning key throws `IdempotencyPayloadMismatchError`. |
| `T15a-TC-04` | PG + HTTP | `tests/integration/t15a-reversals.test.ts`: Rejects `DRAFT`, already-reversed payment, charge with unresolved settlements, consumed advance, source with later `POSTED` `REFUND`, blank reason, partial reversal `amountPiastres`, `MAINTAINER` (`403` on `/reversal-preview` and `/reverse`), and `PATCH`/`DELETE` `/api/finance/transactions/[id]` (`409 IMMUTABLE_POSTED_RECORD`) with zero balance/allocation/original changes. |
| `T15a-TC-05` | PG | `tests/integration/t15a-reversals.test.ts`: Simulated allocation-write failure (`simulateAllocationFailure: true`) and audit-write failure (`simulateFailure: true`) both roll back completely (0 reversal rows, 0 `RELEASE` allocations, 0 `idempotencyRecord` rows, unchanged `feesDue` and `Receipt`). |
| `T15a-TC-06` | Browser | `tests/e2e/t15a-reversals.spec.ts` (`@responsive @a11y` at `1440px`, `768px`, `390px` + `200%` zoom): Verifies read-only full amount, Arabic ledger-correction copy, reason field, zero edit/delete/cash-refund controls, `>= 44px` touch targets, visible keyboard focus, zero horizontal overflow, zero sensitive browser storage leaks, and screenshot attachments. |

## Commands Actually Run + Exit Status + Short Output (Final SHA `2e967b58c0867e37b26f0549df1b6326d00b97fe`)

1. `git diff --check` -> **exit `0`**
2. `npx.cmd prisma validate` -> **exit `0`** (`The schema at prisma\schema.prisma is valid`)
3. `npx.cmd prisma generate` -> **exit `0`** (`Generated Prisma Client (v7.10.1)`)
4. `npx.cmd prisma migrate deploy` (targeting `lawoffice-postgres-test` `127.0.0.1:15433/lawoffice_test`) -> **exit `0`** (`38 migrations found`, `20261206010000_t15a_reversal_integrity_guards` applied)
5. `npx.cmd prisma migrate status` -> **exit `0`** (`Database schema is up to date!`)
6. `npm.cmd run typecheck` -> **exit `0`**
7. `npm.cmd run lint` -> **exit `0`**
8. `npm.cmd test` -> **exit `0`**: **`25/25` files passed, `444/444` unit tests passed** (`45.34s`)
9. `npx.cmd vitest run tests/integration/t15a-reversals.test.ts tests/integration/t14-expenses-advances.test.ts tests/integration/t13-finance-ledger.test.ts` -> **exit `0`**: **`3/3` files passed, `25/25` tests passed** (`t15a-reversals.test.ts` `5/5`, `t13-finance-ledger.test.ts` `12/12`, `t14-expenses-advances.test.ts` `8/8`)
10. `npx.cmd vitest run tests/integration/migration-upgrade.test.ts` -> **exit `0`**: **`1/1` file passed, `31/31` tests passed** (`199.17s`)
11. `$env:NODE_ENV='production'; npm.cmd run build` -> **exit `0`** (`32/32` static pages)
12. `$env:PLAYWRIGHT_PORT='3315'; npm.cmd run test:e2e:t15a` -> **exit `0`**: **`4/4` tests passed** (`desktop-1440`, `tablet-768`, `mobile-390`)
13. `$env:PLAYWRIGHT_PORT='3314'; npm.cmd run test:e2e:t14` -> **exit `0`**: **`4/4` tests passed** (`1.2m`)
14. `$env:PLAYWRIGHT_PORT='3313'; npm.cmd run test:e2e:t13` -> **exit `0`**: **`10/10` tests passed** (`1.7m`)
15. `Test-Path D:\Lawyer\storage` -> **`False`** (no leaked E2E storage directories)
16. **GitHub Actions CI on PR #32 (`2e967b58c0867e37b26f0549df1b6326d00b97fe`)** — [Run #47648672936](https://github.com/MohamedAlksas/LawyerOS/actions/runs/47648672936) (`in_progress` when PR #32 was opened)

## Manual Demo Steps and Observations

- Verified end-to-end via Playwright (`playwright.t15a.config.ts`) in Arabic RTL (`ar-EG`, `Africa/Cairo`):
  - Opened `/finance?matterId=...` on a matter with a `15,000` EGP fee agreement and two `5,000` EGP fee receipts.
  - Clicked `عكس تسجيل خاطئ` on the duplicate receipt, inspected the read-only `5,000 ج.م.` amount, `لا يصرف أموالاً فعلية` notice, and effect preview, entered the reason, and confirmed.
  - Verified the duplicate row switched to `تم عكسه دفترياً`, its reversal action disappeared, the retained receipt remained visible, and opening the reversed receipt's modal displayed `receipt-reversed-notice` with the reversal reason while preserving the original receipt number.

## Screenshots / Sample PDF Paths

- Automated Playwright runs capture screenshot attachments into ephemeral, gitignored `test-results/t15a/` via `testInfo.attach` on `T15a-TC-01` and `T15a-TC-06` (`1440px`, `768px`, `390px`). No screenshots or real client PDFs are committed to Git.
- Sample PDF binary generation: `NOT RUN` (out of scope for T15a; PDF binary export belongs to T16).

## Schema / Data Migrations

- `prisma/migrations/20261206010000_t15a_reversal_integrity_guards/migration.sql` — Additive migration creating `money_line_tx_original_line_id_key` partial unique index and hardening `trg_money_line_integrity`, `trg_money_allocation_integrity`, and `trg_assert_posted_transaction_balanced`.
- Apply safely with `npx.cmd prisma migrate deploy`; verified on both fresh DB (`t15a-reversals.test.ts`) and incremental upgrade from `20261206000000_code_review_hardening` (`migration-upgrade.test.ts` `31/31`).

## Known Limitations / `NOT RUN` Checks

- Full 41-file local `npm.cmd run test:integration` and full 13-config local `npm.cmd run test:e2e` were not run as single combined local commands; instead, all targeted finance & migration integration suites (`t15a-reversals.test.ts`, `t14-expenses-advances.test.ts`, `t13-finance-ledger.test.ts`, `migration-upgrade.test.ts` — `56/56` tests) and all finance E2E suites (`test:e2e:t15a`, `test:e2e:t14`, `test:e2e:t13` — `18/18` tests) ran and passed locally on `2e967b58c0867e37b26f0549df1b6326d00b97fe`.
- Actual refunds and fee adjustments (`T15b`), multi-client distributions (`T15c`), and PDF exports (`T16`) remain out of scope for T15a.

## Security / Privacy Effects

- Enforces `READ_FINANCE` / `WRITE_FINANCE` on `/api/finance/transactions/[id]/reversal-preview` and `/api/finance/transactions/[id]/reverse` (`401` unauthenticated, `403` `MAINTAINER`), `Cache-Control: private, no-store`, same-origin mutation checks, zero confidential browser storage (`snapshotStorage` verified), and immutable posted history (`PATCH`/`DELETE` return `409 IMMUTABLE_POSTED_RECORD`).

## Rollback / Recovery Notes

- Before PR #32 is merged to `main`, rollback closes PR #32 and discards `feature/t15a-reversals`.
- Once `20261206010000_t15a_reversal_integrity_guards` is applied to an environment, preserve additive schema integrity or restore from a pre-upgrade PostgreSQL dump/checkpoint.

## Unresolved Decisions

- None.


## Post-Submission Audit & Remediation (2026-12-06)

- **Hardening Commit Recorded**: `30d698b` (`20261206040000_t15_audit_hardening`) — added SQL triggers/guards for active `FEE_ADJUSTMENT` `RELEASE` rows and cross-matter reversal hardening.
- **Review Fixes (`20261206050000_t15_review_fixes`)**:
  - `reverseTransaction`: tightened lock order to lock `matter`, `money_transaction`, `money_line`, and `money_account` before `loadReversalCandidate`; added `evaluateReversalRestoreOverflowBlocker` (`RESTORED_ALLOCATION_EXCEEDS_BOUNDS`) to block reversing `REFUND`/`FEE_ADJUSTMENT` when restoring released allocations would overflow subsequent settlements.
  - `getTransactionReversalPreview`: included `RESTORED_ALLOCATION_EXCEEDS_BOUNDS` check and computed `beforeBalances`/`afterBalances` across all `distinctMatterIds` for multi-matter `MIXED_RECEIPT` transactions.
  - `tests/helpers/matter-test-helper.ts`: updated cleanup discovery to include `moneyLine.matterId` and linked `reversalOfId`/`refundOfId` transactions.
- **Fresh Verification Results**:
  - `npm.cmd run typecheck` -> exit `0`
  - `npm.cmd run lint` -> exit `0`
  - `npm.cmd test` -> `25/25` files, `447/447` passed
  - `tests/integration/t15a-reversals.test.ts` -> `5/5` passed
  - `tests/integration/migration-upgrade.test.ts -t "202612060"` -> `5/5` passed (`30` skipped)
  - `npm.cmd run test:e2e:t15a` -> `4/4` passed

## Full Review Remediation (2026-12-07)

- **Remediation Commit**: `64a5f6f77de42f83a3e0857d176abfa980c2890d` (`64a5f6f`) on `feature/t15a-reversals`.
- **Key Fixes**:
  - `prisma/migrations/20261207000000_t15_full_review_remediation/migration.sql`: hardened `trg_advance_application_bounds()` to exclude reversed `REFUND`s from used-advance capacity, and `trg_assert_posted_transaction_balanced()` to lock touched `money_account` rows for `OPENING_BALANCE` and enforce per-source `CLIENT_ADVANCE` refund capacity on `REFUND`.
  - `src/modules/finance/finance-types.ts`, `finance-http.ts`, `finance-service.ts`: trimmed `reverseTransactionSchema.transactionId`, added `isReversed` on `FeeAgreementDTO`/`ExpenseDTO`, `matterArchived` on `TransactionDTO`, live reversal/refund state on idempotent replay receipts, and explicit `REVERSAL` rejection message in `postTransaction`.
  - `src/components/finance/transaction-reversal-dialog.tsx`, `expenses-advances-section.tsx`, `finance-workspace.tsx`: reset preview state cleanly on `transaction.id` change, enforced `canReverse` guard, added `401` session-expiry handling, `"إلغاء المحاولة وتعديل البيانات"`, `"معكوس دفترياً"` agreement/expense badges, and hid reversal/refund actions on `tx.matterArchived`.
  - `tests/helpers/matter-test-helper.ts`: fixed-point `txIds` discovery and 3-step FK-safe `moneyTransaction` cleanup.
  - Repo inventory note: workspace contains `44` integration test files under `tests/integration/` and `15` Playwright configs (`playwright*.config.ts`).
- **Observed Verification Results (on `64a5f6f`)**:
  - `git diff --check a51195e..HEAD` -> exit `0`
  - `npx.cmd prisma validate` -> exit `0`
  - `npx.cmd tsc --noEmit` -> exit `0`
  - `npm.cmd run lint` -> exit `0` (`0` errors, `0` warnings)
  - `npm.cmd run test` -> exit `0` (`25/25` files, `447/447` unit tests)
  - `npx.cmd vitest run tests/integration/t13-finance-ledger.test.ts tests/integration/t14-expenses-advances.test.ts tests/integration/t15a-reversals.test.ts tests/integration/t15b-refunds-adjustments.test.ts tests/integration/t15c-distribution-statements.test.ts` -> exit `0` (`5/5` files, `42/42` tests; `t15a-reversals.test.ts` `5/5`)
  - `node ./node_modules/vitest/vitest.mjs run tests/integration/migration-upgrade.test.ts -t "20261207000000"` -> exit `0` (`1` passed, `35` skipped)
  - `npx.cmd vitest run tests/integration/party-basic.test.ts tests/integration/matter-lifecycle.test.ts tests/integration/hearing-transactions.test.ts tests/integration/t09-deadlines-tasks-agenda.test.ts tests/integration/t11-documents.test.ts tests/integration/t12-document-versions.test.ts` -> exit `0` (`6/6` files, `48/48` tests)
  - `$env:NODE_ENV='production'; npm.cmd run build` -> exit `0` (`32/32` pages)
  - `npx.cmd playwright test --config=playwright.t15a.config.ts` -> exit `0` (`4/4`)
  - `npx.cmd playwright test --config=playwright.t15b.config.ts` -> exit `0` (`5/5`)
  - `npx.cmd playwright test --config=playwright.t15c.config.ts` -> exit `0` (`5/5`)
  - `npx.cmd playwright test --config=playwright.t13.config.ts` -> exit `0` (`10/10`)
  - `npx.cmd playwright test --config=playwright.t14.config.ts` -> exit `0` (`4/4`)

## Deep-Audit Remediation Addendum (2026-12-07)

- **Migration & DB Hardening (`prisma/migrations/20261207010000_t15_deep_audit_remediation/migration.sql`)**:
  - `C1`: Prevented reversing `REFUND`/`FEE_ADJUSTMENT` from resurrecting allocations onto an already-reversed receivable or settlement, using deterministic `FOR SHARE` parent transaction locks.
  - `C3`: Hardened `trg_money_allocation_integrity` and `trg_assert_posted_transaction_balanced` for semantic `FEE_ADJUSTMENT` `RELEASE` validation and commit-time `RELEASE` sum enforcement.
  - `H1`, `H2`, `L5`: Eliminated AB-BA lock cycle in `CLIENT_ADVANCE` refund validation, revalidated kind-specific invariants on `DRAFT -> POSTED`, and scoped `OPENING_BALANCE` refund guard to `CLIENT_ADVANCE`.
- **Service & UI Fixes**:
  - `src/modules/finance/finance-service.ts`: added `transaction.reversedBy` checks + `FOR SHARE` parent locks in `evaluateReversalRestoreOverflowBlocker`/`reverseTransaction`, guarded `getTransactionReversalPreview` simulation on non-reversible/already-reversed transactions (`M5`), and included `input.transactionDate ?? null` in reversal idempotency hash (`L1`).
  - `src/components/finance/transaction-reversal-dialog.tsx`: fixed `EgpReadOnly` formatting (`H7`), removed premature `setFrozenPayload` (`H8`), added preview `401` handling + new-tab `/login` link (`H9`), disabled inputs when `!preview?.canReverse`, and added `confirmDiscardFrozen` (`M8`).
  - `tests/integration/t15a-reversals.test.ts`: added `T15a-Reg-01` covering reversal-of-reversal, `M5` preview guard, and `L1` date hashing.
- **Observed Verification Results (Post-Remediation)**:
  - `git diff --check -- prisma src tests docs` -> exit `0`
  - `npx.cmd prisma validate` & `npx.cmd prisma generate` -> exit `0`
  - `npm.cmd run typecheck` (`tsc --noEmit`) & `npm.cmd run lint` (`0` errors, `0` warnings) -> exit `0`
  - `npm.cmd test` (unit) -> exit `0` (`25/25` files, `448/448` tests)
  - `tests/integration/t15a-reversals.test.ts` -> exit `0` (`6/6`), `t13-finance-ledger.test.ts` -> exit `0` (`12/12`), `t14-expenses-advances.test.ts` -> exit `0` (`8/8`)
  - `tests/integration/migration-upgrade.test.ts` (`20261206050000`, `20261207000000`, `20261207010000`) -> exit `0`
  - `$env:NODE_ENV='production'; npm.cmd run build` -> exit `0` (`32/32` pages)
  - Playwright E2E: `t15a` (`4/4`), `t15b` (`5/5`), `t15c` (`5/5`), `t13` (`10/10`), `t14` (`4/4`) -> all exit `0`, `STORAGE_EXISTS=False`, `TEMP_LEAKS=0`.


## Final Audit Remediation Addendum (2026-12-07)

- **Migration (`prisma/migrations/20261207020000_t15_final_audit_remediation/migration.sql`)**:
  - Hardened `trg_money_allocation_integrity()` and `trg_assert_posted_transaction_balanced()` to enforce `REFUND` `RELEASE` allocation matching against `original_line_id` and per-line debit bounds.
- **Backend & UI Fixes**:
  - `src/modules/finance/finance-types.ts` & `finance-service.ts`: added `FeeChargeDTO.isReversed`, switched `loadOpeningReceivableLinesDTO` to `NOT: { reversedBy: { is: { status: 'POSTED', kind: 'REVERSAL' } } }`, guarded `getTransactionReversalPreview` `afterBalances` when `blockers.length > 0` and noted restored allocations in `effectSummaryAr`, and zeroed `reclassifiableRemainingPiastres`/`refundableRemainingPiastres` on archived matters.
  - `src/components/finance/transaction-reversal-dialog.tsx`: reset `transactionDate` on `transaction.id` change.
  - `tests/integration/t15a-reversals.test.ts` & `tests/integration/migration-upgrade.test.ts`: added `FeeChargeDTO.isReversed`, blocked-preview `afterBalances: null`, `REFUND` reversal preview, and `20261207020000` trigger regression tests.
- **Observed Verification Results**:
  - `npx.cmd prisma validate`, `generate`, `migrate deploy` (45 migrations on `lawoffice_test`), `migrate status` -> exit `0`
  - `npm.cmd run typecheck` & `npm.cmd run lint` (`0` errors, `0` warnings) -> exit `0`
  - `npm.cmd test` -> `25/25` files, `448/448` unit tests -> exit `0`
  - `tests/integration/t15a-reversals.test.ts` (`6/6`), `t13-finance-ledger.test.ts` (`12/12`), `t14-expenses-advances.test.ts` (`8/8`) -> exit `0`
  - `tests/integration/migration-upgrade.test.ts -t "20261207010000|20261207020000"` (`2` passed, `36` skipped) -> exit `0`
  - `$env:NODE_ENV='production'; npm.cmd run build` -> exit `0` (`32/32` pages)
  - Playwright E2E: `t15a` (`4/4`), `t15b` (`5/5`), `t15c` (`5/5`), `t13` (`10/10`), `t14` (`4/4`) -> all exit `0`, `storage_exists=False`.