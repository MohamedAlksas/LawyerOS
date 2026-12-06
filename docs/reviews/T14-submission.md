# Task T14 Submission Report — Reimbursable Matter Expenses & Client Advances

## Summary

- **Task ID**: `T14` (`docs/tasks/T14.md`) — Separate reimbursable matter expenses, expense reimbursements, client advance receipts, client advance spending (`AdvanceApplication` FIFO lineage), explicit advance-to-fee transfers, ADR 0004 exclusion of office operating expenses, and S11 Arabic RTL four-card UI.
- **Base commit / snapshot**: `5e15a01947fd80180323cd5199a4ef2c1822a67e` (`origin/main`, includes merged T13 PR #25 `63e9301` and PR #28 `5e15a01`)
- **Branch / upstream / PR URL**: `feature/t14-expenses-advances` / `origin/feature/t14-expenses-advances` / [Draft PR #29](https://github.com/MohamedAlksas/LawyerOS/pull/29) -> `main`
- **Local HEAD / independently verified remote pushed SHA**:
  - Implementation Checkpoint #1 SHA: `628463c360619ab2db8de4f66e05faf761be0e7c`
  - Final Verified Implementation SHA (Checkpoint #2, tested locally and verified green on GitHub Actions CI run `47364557907`): `bac2f11f3777822199b8acbd480eb4a7012e8163`
  - Submission / Report-Only Attestation Commit: committed directly on top of `bac2f11f3777822199b8acbd480eb4a7012e8163`, touching only `docs/reviews/T14-submission.md` (verified via `git diff --name-only bac2f11f3777822199b8acbd480eb4a7012e8163..HEAD` and `git ls-remote --heads origin feature/t14-expenses-advances`).

## Changed Files (`5e15a01..bac2f11` + Report Attestation)

### Added (`6` files, incl. `T14-submission.md`)
- `docs/reviews/T14-submission.md`
- `playwright.t14.config.ts`
- `prisma/migrations/20261204000000_t14_expenses_advances/migration.sql`
- `src/components/finance/expenses-advances-section.tsx`
- `tests/e2e/t14-expenses-advances.spec.ts`
- `tests/integration/t14-expenses-advances.test.ts`

### Modified (`17` files)
- `.github/workflows/ci.yml` (updated E2E shard `t12-t13` -> `t12-t14` with `suites: t12 t13 t14`)
- `package.json` (added `test:e2e:t14` and appended `playwright.t14.config.ts` to `test:e2e`)
- `prisma/schema.prisma` (added `ExpenseFunding`, `ExpenseCategory`, `Expense`, `AdvanceApplication`, and inverse relations; no `OFFICE` / `OFFICE_EXPENSE`)
- `src/app/(app)/finance/page.tsx` (updated page subtitle to include reimbursable matter expenses and client advances)
- `src/components/finance/finance-workspace.tsx` (upgraded to 4 separate summary cards, integrated `<ExpensesAdvancesSection />`, updated receipt modal, statement view, and dirty-state guard)
- `src/components/matters/matter-detail-client.tsx` (updated `financeInitialOverview` memo with T14 fields)
- `src/modules/documents/document-service.ts` (added `{ expenses: { some: {} } }` to `protectedVersionWhere`)
- `src/modules/finance/finance-errors.ts` (mapped `InsufficientAdvanceError` -> `INSUFFICIENT_ADVANCE`)
- `src/modules/finance/finance-http.ts` (mapped `INSUFFICIENT_ADVANCE` -> HTTP `409`)
- `src/modules/finance/finance-service.ts` (implemented `assertNotOfficeOperatingExpense`, `REIMBURSABLE_EXPENSE` lawyer/mixed, `ADVANCE_SPEND`, `ADVANCE_RECEIPT`, `EXPENSE_REIMBURSEMENT`, `ADVANCE_TO_FEE`, FIFO `AdvanceApplication`, named wrapper exports, `READ_DOCUMENTS` redaction, and updated overview/summary/statement)
- `src/modules/finance/finance-types.ts` (added T14 enums, `InsufficientAdvanceError`, `.strict()` Zod schemas, DTOs, and `postTransaction` overloads)
- `src/modules/matters/matter-service.ts` (added `tx.expense.findFirst` check to `assertNoClientFinancialObligations`)
- `tests/e2e/t13-finance.spec.ts` (updated `finance-card-expenses` and `finance-card-advances` badge expectation from `'قيد التفعيل لاحقاً'` to `'مفعّل'`)
- `tests/helpers/matter-test-helper.ts` (extended `cleanupMatterFixtures` for `expense`, `advance_application`, and their audit events)
- `tests/integration/migration-upgrade.test.ts` (added T13 -> T14 upgrade & ADR 0004 / DB trigger verification)
- `tests/integration/t13-finance-ledger.test.ts` (updated unimplemented-kind loop to keep `OFFICE_EXPENSE` and T15 kinds rejected)
- `tests/unit/finance-validation.test.ts` (kept `OFFICE_EXPENSE`/T15 rejections and added T14 validation tests)

## Skills Loaded

All required project skills were read directly from disk before implementation and verification:

- `D:/Lawyer/.agents/skills/lawoffice-delivery/SKILL.md` — Single-task execution scope, GitHub feature-branch/PR workflow, native Agency child coordination, and report-only attestation commit separation.
- `D:/Lawyer/.agents/skills/lawoffice-finance/SKILL.md` — `bigint` EGP piastres, separation of fees vs reimbursable expenses vs client advances, ADR 0004 office-expense exclusion, immutability, FIFO advance lineage, locking, and idempotency.
- `D:/Lawyer/.agents/skills/lawoffice-arabic-ui/SKILL.md` — Arabic RTL (`dir="rtl"`, `lang="ar-EG"`), `<bdi dir="ltr">` numeric isolation, 44px touch targets, visible focus, zero confidential browser storage, and 390/768/1440px + 200% zoom verification.
- `D:/Lawyer/.agents/skills/lawoffice-testing/SKILL.md` — Test-first behavioral verification, real PostgreSQL concurrency/rollback/migration-upgrade checks, and E2E journey verification.

## Slice Routing Decision & Agency Agent Evidence

- **Slice routing decision**: Retained default T14 routing from `docs/AGENCY_AGENT_ROUTING.json` (`Lead`: `agency-backend-architect`; `Support`: `agency-database-optimizer`, `agency-test-automation-engineer`). The task is centered on relational ledger invariants, PostgreSQL concurrency/locking, and S11 financial workflows. Canonical `invoke_subagent` TypeNames worked directly without needing `lawoffice-native-*` aliases.

| Role/profile | Native invocation or conversation ID | Definition path & SHA-256 | Loaded profile path/name/hash & drift | Owned/examined paths | Inspected SHA | Result and evidence |
|---|---|---|---|---|---|---|
| Lead: `agency-backend-architect` | `f5208589-b15a-473c-9512-9faef07f73f9` | `D:/Lawyer/.agents/agents/agency-backend-architect.md` (`B501E3156C6FFC17F5CD20D98B0D7594028562A0702F2A2C229D8CE2893BDD84`) | `D:/Lawyer/.agents/skills/engineering-backend-architect/SKILL.md` / `agency-backend-architect` / `05a2fd1cbc4e1c05147b3574fe4cad69a08e851a72d43a4591427df6bd061aaf` (drift: none) | Owned implementation of all 22 T14 code/schema/UI/test/CI files; reconciled both P2 E2E findings + cleanup note | `5e15a01` -> `628463c` -> `bac2f11` | Preflight PASS; `prisma validate`/`generate` exit `0`, `typecheck` exit `0`, `lint` exit `0`, `npm.cmd test` `24/24` (`414` tests) exit `0`, `t14-expenses-advances.test.ts` `7/7` exit `0` |
| Support: `agency-database-optimizer` | `9353c100-a837-4999-826f-f3ff0cbe7adf` | `D:/Lawyer/.agents/agents/agency-database-optimizer.md` (`93455FB6A66B8DADFE76F34059FD31244F7E349BBC26EF6C100A45AC3E84EF96`) | `D:/Lawyer/.agents/skills/engineering-database-optimizer/SKILL.md` / `agency-database-optimizer` / `bd5f5e6813c8931c1387689f6a4d6137e3385734d402f72bd0dfc4292f7ee068` (drift: none) | Examined `prisma/schema.prisma`, `20261204000000_t14_expenses_advances/migration.sql`, `finance-service.ts`, `matter-service.ts`, `migration-upgrade.test.ts` | `5e15a01`, `628463c` | Preflight PASS; Checkpoint #1 review **CLEAN (0 findings)** across ADR 0004 schema, FKs, indexes, `SECURITY INVOKER` triggers, lock order, and `consumeClientAdvanceFifo`. Live DB execution `NOT RUN` by support (executed by coordinator) |
| Support: `agency-test-automation-engineer` | `8495d66f-d2d8-4762-bece-725d4c2260ba` | `D:/Lawyer/.agents/agents/agency-test-automation-engineer.md` (`BF299D591248367363C1A5EC348233B8AB8EAC3516CE2F77CBFE137C3ED041D6`) | `D:/Lawyer/.agents/skills/testing-test-automation-engineer/SKILL.md` / `agency-test-automation-engineer` / `af5a9b7ef8ecedf45988ae39ee169050b036037466a4d7fc4bf476fad847cab4` (drift: none) | Examined all T14/T13 unit, integration, migration, and E2E tests, `playwright.t14.config.ts`, `package.json`, `.github/workflows/ci.yml` | `5e15a01`, `628463c`, `bac2f11` | Preflight PASS; Checkpoint #1 flagged 2 P2 E2E gaps (`expectTouchTarget`/`expectVisibleFocus`/`snapshotStorage`, `ADVANCE_TO_FEE` + Matter `tab-finance` E2E) + `matter-test-helper.ts` cleanup note; reconciled by Lead into `bac2f11`; Checkpoint #2 re-verification **CLEAN**. Live execution `NOT RUN` by support (executed by coordinator) |

## Behavior Delivered

1. **Relational Schema & PostgreSQL Integrity (`prisma/schema.prisma`, `20261204000000_t14_expenses_advances`)**:
   - Added `ExpenseFunding` (`LAWYER`, `CLIENT_ADVANCE`), `ExpenseCategory` (9 matter-specific categories, no office categories), `Expense`, and `AdvanceApplication`.
   - Enforced `ON DELETE RESTRICT`, positive `amount_piastres`, `'EGP'` currency, funding-to-reimbursable parity, immutability & no-truncate triggers, `trg_expense_integrity`, deferred `trg_expense_group_integrity`, `trg_advance_application_integrity`, deferred `trg_advance_application_bounds`, deferred `trg_client_advance_non_negative`, and updated `trg_matter_party_finance_immutable` (`SECURITY INVOKER`, `SET search_path = public, pg_catalog`).
2. **Module Commands & ADR 0004 Enforcement (`src/modules/finance/`)**:
   - `REIMBURSABLE_EXPENSE` (lawyer-funded or mixed `CLIENT_ADVANCE` + `LAWYER` sharing `expenseGroupId`, one `MoneyTransaction`, one `evidenceDocumentId`, zero double-counted cash), `ADVANCE_SPEND`, `ADVANCE_RECEIPT` (issues sequential `Receipt`), `EXPENSE_REIMBURSEMENT` (settles `EXPENSE_RECEIVABLE` via `MoneyAllocation` + issues sequential `Receipt`), and `ADVANCE_TO_FEE` (non-cash, requires `explicitClientApprovalConfirmed: true` + `reason` + explicit `feeCharge` allocations).
   - `assertNotOfficeOperatingExpense` rejects `OFFICE_EXPENSE`, `OFFICE` funding, rent/internet/utilities/supplies categories (English & Arabic), and `LAWYER` + `reimbursable: false` before any DB write.
   - Strict lock ordering (`matter` -> `matter_party` -> `party` -> `proceeding` -> `document` -> `fee_charge`/`expense` -> `money_account`), FIFO `AdvanceApplication` tracking, `READ_DOCUMENTS` redaction, `{ simulateFailure }` audit rollback, and `ClientStatementDTO.reconciled` checking both fees and expenses.
3. **S11 Arabic RTL UI (`src/components/finance/`)**:
   - Four separate summary cards (`الأتعاب`, `مصاريف القضايا`, `أموال الموكل (العُهد)`, `صافي حركة الصندوق المسجّلة`), Arabic funding explanations, live 4-balance pre-save previews, frozen-payload idempotent retry, private `/documents/<id>` evidence links, updated receipt print modal, and statement view.

## Requirements & Acceptance Matrix (`T14-TC-01` .. `T14-TC-07`)

| TC ID | Level | Verified Behavior & Evidence |
|---|---|---|
| `T14-TC-01` | PG + Browser | `tests/integration/t14-expenses-advances.test.ts` + `tests/e2e/t14-expenses-advances.spec.ts`: 15,000 fees, 5,000 collected -> 1,200 lawyer-funded expense (`feesDue=10,000`, `expensesDue=1,200`, `recordedCashNet=3,800`) -> 1,200 reimbursement (`expensesDue=0`, `feesDue=10,000`, `feesCashCollected=5,000` unchanged, `recordedCashNet=5,000`, sequential receipt). |
| `T14-TC-02` | PG + Browser | `tests/integration/t14-expenses-advances.test.ts` + `tests/e2e/t14-expenses-advances.spec.ts`: Receive 2,000 advance (`advanceAvailable=2,000`, receipt issued, zero fee income) -> spend 700 (`advanceAvailable=1,300`, `expensesDue=0`, `AdvanceApplication` lineage, zero fee income). |
| `T14-TC-03` | PG + File + Browser | `tests/integration/t14-expenses-advances.test.ts` + `tests/e2e/t14-expenses-advances.spec.ts`: Mixed 900 expense = 400 advance + 500 lawyer with READY matter evidence document -> two `Expense` parts share `expenseGroupId`, `transactionId`, and `evidenceDocumentId`; advance decreases 400 once, expense debt increases 500 once; mismatched sum & cross-matter/unready/unauthorized evidence rejected; `READ_DOCUMENTS` redaction verified. |
| `T14-TC-04` | PG | `tests/integration/t14-expenses-advances.test.ts`: Client A has 700 advance, Client B has 2,000 -> concurrent `Promise.allSettled` 500 spends on A allow exactly one (`200` left), reject the other (`INSUFFICIENT_ADVANCE` / `CONCURRENCY_CONFLICT`), leave B untouched at `2,000`, and reject cross-client/cross-matter lineage. |
| `T14-TC-05` | PG + HTTP + Browser | `tests/integration/t14-expenses-advances.test.ts` + `tests/e2e/t14-expenses-advances.spec.ts`: `OFFICE_EXPENSE`, `OFFICE` funding, rent/internet/utilities/supplies, `reimbursable: false`, unauthenticated (`401`), and `MAINTAINER` (`403`) rejected with zero rows/balances/audit successes; zero office-expense options in UI/overview. |
| `T14-TC-06` | PG | `tests/integration/t14-expenses-advances.test.ts`: Split expense with frozen `idempotencyKey` + `simulateFailure: true` rolls back completely (zero tx/lines/expenses/advanceApplications/idempotency rows); retry commits once; identical replay returns same result; altered part with same key throws `IdempotencyPayloadMismatchError` (`409`). |
| `T14-TC-07` | Browser | `tests/e2e/t14-expenses-advances.spec.ts` (`@responsive @a11y` at `1440px`, `768px`, `390px` + `200%` zoom): Verifies 4 separated summary cards, Arabic funding explanations, `>= 44px` touch targets, `Tab` visible focus, zero horizontal overflow, explicit `ADVANCE_TO_FEE` separate confirmation flow, Matter Finance tab (`tab-finance`), and zero sensitive browser storage leaks. |

## Expected-vs-Actual Postings Verification

| Step | Expected Postings & Balances | Observed (`T14-TC-01`..`T14-TC-03` & `ADVANCE_TO_FEE`) |
|---|---|---|
| 1. Fee agreement 15,000 + collect 5,000 | `feesDue = 10,000`, `feesCashCollected = 5,000`, `recordedCashNet = 5,000` | `1000000`, `500000`, `500000` piastres |
| 2. Lawyer-funded expense 1,200 | `DR EXPENSE_RECEIVABLE 120,000 / CR CASH_CLEARING 120,000` -> `expensesDue = 1,200`, `feesDue = 10,000`, `recordedCashNet = 3,800` | `expensesDuePiastres = '120000'`, `feesDuePiastres = '1000000'`, `recordedCashNetPiastres = '380000'` |
| 3. Reimburse expense 1,200 | `DR CASH_CLEARING 120,000 / CR EXPENSE_RECEIVABLE 120,000` + `MoneyAllocation` -> `expensesDue = 0`, `feesDue = 10,000`, `feesCashCollected = 5,000` | `expensesDuePiastres = '0'`, `feesDuePiastres = '1000000'`, `feesCashCollectedPiastres = '500000'`, `recordedCashNetPiastres = '500000'` |
| 4. Receive advance 2,000 | `DR CASH_CLEARING 200,000 / CR CLIENT_ADVANCE 200,000` -> `advanceAvailable = 2,000`, zero fee income | `advanceAvailablePiastres = '200000'`, `feesCollectedPiastres = '500000'` |
| 5. Spend 700 from advance | `DR CLIENT_ADVANCE 70,000 / CR CASH_CLEARING 70,000` + `AdvanceApplication` -> `advanceAvailable = 1,300`, `expensesDue = 0`, zero fee income | `advanceAvailablePiastres = '130000'`, `expensesDuePiastres = '0'` |
| 6. Mixed 900 (400 advance + 500 lawyer) | `DR CLIENT_ADVANCE 40,000` + `DR EXPENSE_RECEIVABLE 50,000` / `CR CASH_CLEARING 90,000` -> `advanceAvailable = 900`, `expensesDue = 500` | `advanceAvailablePiastres = '90000'`, `expensesDuePiastres = '50000'`, two `Expense` parts sharing `expenseGroupId` |
| 7. Explicit `ADVANCE_TO_FEE` 400 | `DR CLIENT_ADVANCE 40,000 / CR FEE_RECEIVABLE 40,000` + `AdvanceApplication` + `MoneyAllocation` -> `advanceAvailable = 500`, `feesDue = 9,600`, `feesCashCollected = 5,000`, `feesSettledFromAdvance = 400` | `advanceAvailablePiastres = '50000'`, `feesDuePiastres = '960000'`, `feesCashCollectedPiastres = '500000'`, `feesSettledFromAdvancePiastres = '40000'` |

## Commands Actually Run + Exit Status + Short Output (SHA `bac2f11f3777822199b8acbd480eb4a7012e8163`)

1. `git diff --check` -> **exit `0`**
2. `npx.cmd prisma validate` -> **exit `0`** (`The schema at prisma\schema.prisma is valid`)
3. `npx.cmd prisma generate` -> **exit `0`** (`Generated Prisma Client (v7.10.1)`)
4. `npx.cmd prisma migrate deploy` (targeting `lawoffice-postgres-test` `127.0.0.1:15433/lawoffice_test`) -> **exit `0`** (`34 migrations found`, applied `20261204000000_t14_expenses_advances`)
5. `npx.cmd prisma migrate status` -> **exit `0`** (`Database schema is up to date!`)
6. `npm.cmd run typecheck` -> **exit `0`**
7. `npm.cmd run lint` -> **exit `0`** (0 errors, 0 warnings)
8. `npm.cmd test` -> **exit `0`**: **`24/24` files passed, `414/414` unit tests passed** (`16.45s`)
9. `npx.cmd vitest run tests/integration/t14-expenses-advances.test.ts tests/integration/t13-finance-ledger.test.ts tests/integration/migration-upgrade.test.ts` -> **exit `0`**: **`3/3` files passed, `49/49` tests passed** (`181.33s`: `migration-upgrade.test.ts` `30/30`, `t13-finance-ledger.test.ts` `12/12`, `t14-expenses-advances.test.ts` `7/7`)
10. `$env:NODE_ENV='production'; npm.cmd run build` -> **exit `0`** (`33/33` static pages)
11. `npm.cmd run test:e2e:t14` -> **exit `0`**: **`4/4` tests passed** (`32.6s`, `desktop-1440`, `tablet-768`, `mobile-390`)
12. `npm.cmd run test:e2e:t13` -> **exit `0`**: **`10/10` tests passed** (`47.0s`, `desktop-1440`, `tablet-768`, `mobile-390`)
13. `Test-Path D:\Lawyer\storage` -> **`False`** (no leaked E2E storage directories)
14. **GitHub Actions CI on PR #29 (`bac2f11f3777822199b8acbd480eb4a7012e8163`)** — [Run #47364557907](https://github.com/MohamedAlksas/LawyerOS/actions/runs/47364557907) -> **ALL 8 jobs `pass`**:
    - `Quality & Production Build`: `pass` (`1m49s`)
    - `Integration Tests (1/2)`: `pass` (`4m17s`)
    - `Integration Tests (2/2)`: `pass` (`2m37s`)
    - `E2E (t03-t05)`: `pass` (`3m10s`)
    - `E2E (t06-t08)`: `pass` (`3m18s`)
    - `E2E (t09-t11)`: `pass` (`2m38s`)
    - `E2E (t12-t14)`: `pass` (`2m43s`)
    - `Lint, Test, and Build`: `pass` (`3s`)

## Manual Demo Steps and Observations

- Verified end-to-end via Playwright (`playwright.t14.config.ts`) in Arabic RTL (`ar-EG`, `Africa/Cairo`):
  - Recorded lawyer-funded expense (`1,200` EGP) and reimbursed it (`1,200` EGP) with sequential receipt modal.
  - Recorded client advance (`2,000` EGP), spent (`700` EGP) from advance, and recorded mixed-funded expense (`900` EGP = `400` advance + `500` lawyer) with uploaded `READY` evidence document.
  - Verified explicit `ADVANCE_TO_FEE` transfer (`400` EGP) requires written reason + confirmation checkbox, updates `advances-available-value` and `fees-due-value` without affecting `fees-collected-value`, and confirmed all 4 summary cards on `/finance` and `/matters/[id]` (`tab-finance`).

## Screenshots / Sample PDF Paths

- Automated Playwright runs capture screenshot attachments into ephemeral, gitignored `test-results/t14/` via `testInfo.attach` on `T14-TC-07` (`1440px`, `768px`, `390px`). No screenshots or real client PDFs are committed to Git.
- Sample PDF binary generation: `NOT RUN` (out of scope for T14; PDF binary export belongs to T16).

## Schema / Data Migrations

- `prisma/migrations/20261204000000_t14_expenses_advances/migration.sql` — Additive migration creating `ExpenseFunding` & `ExpenseCategory` enums, `expense` & `advance_application` tables, FKs (`ON DELETE RESTRICT`), `CHECK` constraints, immutability/no-truncate/integrity/bounds/non-negative-advance triggers, and updating `trg_matter_party_finance_immutable`.
- Apply safely with `npx.cmd prisma migrate deploy`; verified on both fresh DB (`t14-expenses-advances.test.ts`) and T13 -> T14 upgrade (`migration-upgrade.test.ts` `30/30`).

## Known Limitations / `NOT RUN` Checks

- Full 40-file local `npm.cmd run test:integration` and full 12-config local `npm.cmd run test:e2e` were not run as single combined local commands; instead, targeted `t14-expenses-advances.test.ts` + `t13-finance-ledger.test.ts` + `migration-upgrade.test.ts` and `test:e2e:t14` + `test:e2e:t13` ran locally, and the **complete** 2-shard integration suite and all 4 E2E shards (`t03-t05`, `t06-t08`, `t09-t11`, `t12-t14`) ran and passed green in GitHub Actions CI run `47364557907`.
- Reversals (`T15a`), refunds/adjustments (`T15b`), multi-client distributions (`T15c`), and PDF exports (`T16`) remain out of scope for T14.

## Security / Privacy Effects

- Enforces `READ_FINANCE` / `WRITE_FINANCE` on all finance routes/commands (`401` unauthenticated, `403` `MAINTAINER`), `READ_DOCUMENTS` + `assertLinkableDocument` on evidence attachment and read-side redaction, `protectedVersionWhere` protection against orphan cleanup, zero confidential browser storage leaks (`snapshotStorage` verified), and ADR 0004 rejection of office operating expenses.

## Rollback / Recovery Notes

- Before PR #29 is merged to `main`, rollback closes PR #29 and discards `feature/t14-expenses-advances`.
- Once `20261204000000_t14_expenses_advances` is applied to an environment, preserve additive schema integrity or restore from a pre-upgrade PostgreSQL dump/checkpoint.

## Unresolved Decisions

- None.
