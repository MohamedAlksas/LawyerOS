# Task T15c Submission Report — Multi-Client Distribution, Statements, and Reconciliation

## Summary

- **Task ID**: `T15c` (`docs/tasks/T15c.md`) — Explicit multi-client / multi-matter payment distribution (`MIXED_RECEIPT` with independent third-party `payerPartyId` and unified sequential receipt), reviewed opening balances (`OPENING_BALANCE` via `OPENING_BRIDGE` with cutover date, source reference, owner confirmation, duplicate/historical-overlap guards, and direct `openingReceivableLineId` settlement), consolidated client statements across active and archived matters (`getClientStatement` & `/finance?partyId=...`), S09/S11/S13 Arabic RTL UI, and PostgreSQL integrity migration.
- **Base commit / snapshot**: `4adf3f26cdb3a40ee8ebe74d51f4f61968171161` (`feature/t15a-reversals`, per explicit project owner directive `"نفذ T15b و T15c على نفس الفرع"` stacking T15b and T15c on the T15a branch / Draft PR #32)
- **Branch / upstream / PR URL**: `feature/t15a-reversals` / `origin/feature/t15a-reversals` / [Draft PR #32](https://github.com/MohamedAlksas/LawyerOS/pull/32) -> `main`
- **Local HEAD / Checkpoint SHA**:
  - Final Verified Implementation SHA (T15c Checkpoint #1): `fdcdf08fa280e54ba04abf684cc16a510e6dba13`
  - Submission / Report-Only Attestation Commit: committed directly on top of `fdcdf08fa280e54ba04abf684cc16a510e6dba13`, touching only `docs/reviews/T15c-submission.md`, and pushed once to `origin/feature/t15a-reversals`.

## Changed Files (`4adf3f2..fdcdf08` + Report Attestation)

### Added (`7` files, incl. `T15c-submission.md`)
- `docs/reviews/T15c-submission.md`
- `playwright.t15c.config.ts`
- `prisma/migrations/20261206030000_t15c_opening_balance_distribution_guards/migration.sql`
- `src/components/finance/mixed-receipt-section.tsx`
- `src/components/finance/opening-balance-section.tsx`
- `tests/e2e/t15c-distribution-statements.spec.ts`
- `tests/integration/t15c-distribution-statements.test.ts`

### Modified (`14` files)
- `.github/workflows/ci.yml` (split E2E matrix cleanly into `t12-t14` and `t15a-t15c` with `suites: t15a t15b t15c`)
- `package.json` (added `test:e2e:t15c` and appended `--config=playwright.t15c.config.ts` to `test:e2e`)
- `src/app/(app)/finance/page.tsx` (added `?partyId=` support for consolidated client statement view)
- `src/app/api/finance/route.ts` (added `includeArchived` and `partyId` query parameter parsing)
- `src/components/finance/finance-workspace.tsx` (added `MIXED_RECEIPT` & `OPENING_BALANCE` labels, integrated `MixedReceiptSection` & `OpeningBalanceSection`, consolidated client statement with `"ملف مؤرشف"` badges and separate opening/collection/advance/refund/adjustment totals, and `headerSnapshot.distributions` receipt modal breakdown)
- `src/components/matters/matter-detail-client.tsx` (added `openingReceivableLines` to `financeInitialOverview`)
- `src/components/parties/party-profile-client.tsx` (linked client finance action to `/finance?partyId=${party.id}`)
- `src/modules/finance/finance-errors.ts` (mapped `OpeningBalanceConflictError`)
- `src/modules/finance/finance-http.ts` (mapped `OPENING_BALANCE_CONFLICT` to HTTP `409`)
- `src/modules/finance/finance-service.ts` (added `ensureOpeningBridgeAccount`, `openingReceivableLineId` allocation support in `postFeePaymentInternal`/`postExpenseReimbursementInternal`, `postMixedReceipt` / `postMixedReceiptInternal`, `postOpeningBalance` / `postOpeningBalanceInternal`, `selectableParties`, and consolidated/archived-matter statement & overview computation)
- `src/modules/finance/finance-types.ts` (enabled `MIXED_RECEIPT` & `OPENING_BALANCE`, added `OpeningBalanceConflictError`, `postMixedReceiptSchema`, `postOpeningBalanceSchema`, `OpeningReceivableLineDTO`, `ClientStatementDTO` opening/archived/per-matter fields, and `ReceiptHeaderSnapshot.distributions`)
- `tests/integration/migration-upgrade.test.ts` (added `20261206020000` -> `20261206030000` upgrade and DB guard test)
- `tests/integration/t13-finance-ledger.test.ts` (updated unsupported-kind loop to reflect `MIXED_RECEIPT`/`OPENING_BALANCE` now implemented while `OFFICE_EXPENSE`, `REVERSAL`, `FEE_CHARGE` remain rejected by `postTransaction`)
- `tests/unit/finance-validation.test.ts` (updated supported kinds and added `postMixedReceiptSchema`, `postOpeningBalanceSchema`, and `OpeningBalanceConflictError` / `postFeeAdjustmentSchema` `fieldErrors` tests)

## Skills Loaded

- `D:/Lawyer/.agents/skills/lawoffice-delivery/SKILL.md`
- `D:/Lawyer/.agents/skills/lawoffice-finance/SKILL.md`
- `D:/Lawyer/.agents/skills/lawoffice-arabic-ui/SKILL.md`
- `D:/Lawyer/.agents/skills/lawoffice-testing/SKILL.md`

## Slice Routing Decision & Agency Agent Evidence

- **Slice routing decision**: Retained default T15c routing from `docs/AGENCY_AGENT_ROUTING.json` (`Lead`: `agency-backend-architect`; `Support`: `agency-database-optimizer`, `agency-test-automation-engineer`).

| Role/profile | Native invocation or conversation ID | Definition path & SHA-256 | Loaded profile path/name/hash & drift | Owned/examined paths | Inspected SHA | Result and evidence |
|---|---|---|---|---|---|---|
| Lead: `agency-backend-architect` | `cd21ae25-76b1-427b-977d-1a5ccd3006dd` | `D:/Lawyer/.agents/agents/agency-backend-architect.md` (`B501E3156C6FFC17F5CD20D98B0D7594028562A0702F2A2C229D8CE2893BDD84`) | `D:/Lawyer/.agents/skills/engineering-backend-architect/SKILL.md` / `agency-backend-architect` / `05A2FD1CBC4E1C05147B3574FE4CAD69A08E851A72D43A4591427DF6BD061AAF` (drift: none) | Owned all 20 T15c code/migration/UI/test/CI files; fixed E2E `networkidle` timeout, added `selectableParties`, and `min-h-[44px]` touch targets | `4adf3f2` -> `fdcdf08` | Preflight PASS; `prisma validate/generate/migrate deploy`, `typecheck`, `lint` (`0` warnings), `npm test` (`25/25`, `446` tests), `t15c-distribution-statements.test.ts` (`6/6`), `npm run build`, `test:e2e:t15c` (`4/4`) all `exit 0` |
| Support: `agency-database-optimizer` | `b97f51e7-d592-4ef3-a0b5-ae3637a421ff` | `D:/Lawyer/.agents/agents/agency-database-optimizer.md` (`93455FB6A66B8DADFE76F34059FD31244F7E349BBC26EF6C100A45AC3E84EF96`) | `D:/Lawyer/.agents/skills/engineering-database-optimizer/SKILL.md` / `agency-database-optimizer` / `BD5F5E6813C8931C1387689F6A4D6137E3385734D402F72BD0DFC4292F7EE068` (drift: none) | Examined `20261206030000_t15c_opening_balance_distribution_guards/migration.sql`, `finance-service.ts`, `finance-types.ts`, `migration-upgrade.test.ts` | `4adf3f2`, `fdcdf08` | Preflight PASS; Checkpoint #1 review **CLEAN (0 findings)**. Live execution `NOT RUN` by support (executed by coordinator) |
| Support: `agency-test-automation-engineer` | `1c338069-c49a-4c25-8ec0-c68a272a4b60` | `D:/Lawyer/.agents/agents/agency-test-automation-engineer.md` (`BF299D591248367363C1A5EC348233B8AB8EAC3516CE2F77CBFE137C3ED041D6`) | `D:/Lawyer/.agents/skills/testing-test-automation-engineer/SKILL.md` / `agency-test-automation-engineer` / `AF5A9B7EF8ECEDF45988AE39EE169050B036037466A4D7FC4BF476FAD847CAB4` (drift: none) | Examined all T15c unit/integration/migration/E2E tests, `playwright.t15c.config.ts`, `package.json`, `ci.yml` | `4adf3f2`, `fdcdf08` | Preflight PASS; Checkpoint #1 review **CLEAN** (0 P0–P2; 1 P3 note that Client B/Payer P statements are verified in PG integration while Client A is verified in browser). Live execution `NOT RUN` by support |

## Cash-vs-Ledger Verification Table

| Scenario | Expected Result | Observed (`T15c-TC-01`, `T15c-TC-02`, `T15c-TC-05`) |
|---|---|---|
| `T15c-TC-01`: 3,000 `MIXED_RECEIPT` (2,000 A fees in S + 1,000 B advance in T, Payer P) | Cash `+3,000` once; A fees `-2,000`; B advance `+1,000`; Payer P unaffected; 1 receipt | `recordedCashNet = 300000`, A `feesDue` reduced `200000`, B `advanceAvailable = 100000`, Payer P `0`, 1 `Receipt` |
| `T15c-TC-02`: `OPENING_BALANCE` (10,000 fees, 1,200 expenses, 1,300 advance) + 2,000 fee payment | Balanced via `OPENING_BRIDGE`; `0` new cash on opening; replay idempotent; `8,000` fees due after 2,000 payment | `openingFeesPiastres = '1000000'`, `feesCashCollected = '0'` on opening, `feesDuePiastres = '800000'` after payment, `reconciled = true` |
| `T15c-TC-05`: Reference scenario + 1,000 `REFUND` + 500 `REVERSAL` | Reference: `10,000` fees due, `0` expenses due, `1,300` advance; after refund/reversal: `11,000` fees due, `1,000` refunds total, `4,000` cash collected | Exact match (`feesDuePiastres = '1100000'`, `refundsTotalPiastres = '100000'`, `feesCashCollectedPiastres = '400000'`, `reconciled = true`) |

## Requirements & Acceptance Matrix (`T15c-TC-01` .. `T15c-TC-07`)

- `T15c-TC-01` (PG + Browser): Passed (`t15c-distribution-statements.test.ts` + `t15c-distribution-statements.spec.ts`).
- `T15c-TC-02` (PG): Passed (`t15c-distribution-statements.test.ts`).
- `T15c-TC-03` (PG + HTTP): Passed (`t15c-distribution-statements.test.ts`).
- `T15c-TC-04` (PG): Passed (`t15c-distribution-statements.test.ts`).
- `T15c-TC-05` (PG + Browser): Passed (`t15c-distribution-statements.test.ts` + `t15c-distribution-statements.spec.ts`).
- `T15c-TC-06` (PG + Browser): Passed (`t15c-distribution-statements.test.ts` + `t15c-distribution-statements.spec.ts`).
- `T15c-TC-07` (Browser `@responsive @a11y` at `1440`/`768`/`390` + `200%` zoom + `snapshotStorage` + screenshots): Passed (`t15c-distribution-statements.spec.ts`).

## Commands Actually Run + Exit Status (Final Implementation SHA `fdcdf08fa280e54ba04abf684cc16a510e6dba13`)

1. `git diff --check` -> **exit `0`**
2. `npx.cmd prisma validate` / `generate` / `migrate deploy` (`40` migrations) / `migrate status` -> **exit `0`**
3. `npm.cmd run typecheck` -> **exit `0`**
4. `npm.cmd run lint` -> **exit `0`** (`0` errors, `0` warnings)
5. `npm.cmd test` -> **exit `0`**: **`25/25` files, `446/446` unit tests passed** (`16.38s`)
6. `npx.cmd vitest run tests/integration/t15c-distribution-statements.test.ts tests/integration/t15b-refunds-adjustments.test.ts tests/integration/t15a-reversals.test.ts tests/integration/t14-expenses-advances.test.ts tests/integration/t13-finance-ledger.test.ts` -> **exit `0`**: **`5/5` files, `37/37` tests passed** (`59.92s`)
7. `npx.cmd vitest run tests/integration/migration-upgrade.test.ts` -> **exit `0`**: **`1/1` file, `33/33` tests passed** (`184.52s`)
8. `$env:NODE_ENV='production'; npm.cmd run build` -> **exit `0`** (`32/32` static pages)
9. `$env:PLAYWRIGHT_PORT='3317'; npm.cmd run test:e2e:t15c` -> **exit `0`**: **`4/4` tests passed** (`39.5s`)
10. `$env:PLAYWRIGHT_PORT='3316'; npm.cmd run test:e2e:t15b` -> **exit `0`**: **`5/5` tests passed** (`38.2s`)
11. `$env:PLAYWRIGHT_PORT='3315'; npm.cmd run test:e2e:t15a` -> **exit `0`**: **`4/4` tests passed** (`31.1s`)
12. `$env:PLAYWRIGHT_PORT='3314'; npm.cmd run test:e2e:t14` -> **exit `0`**: **`4/4` tests passed** (`38.6s`)
13. `$env:PLAYWRIGHT_PORT='3313'; npm.cmd run test:e2e:t13` -> **exit `0`**: **`10/10` tests passed** (`1.1m`)
14. `Test-Path D:\Lawyer\storage` -> **`False`**

## Known Limitations / `NOT RUN` Checks

- Full 42-file local `npm.cmd run test:integration` and full 14-config local `npm.cmd run test:e2e` were not run as single combined local commands; all 5 finance integration suites (`37/37`), `migration-upgrade.test.ts` (`33/33`), and all 5 finance E2E suites (`27/27`) ran and passed locally on `fdcdf08fa280e54ba04abf684cc16a510e6dba13`, and the complete multi-shard CI workflow runs on PR #32.
- PDF, CSV, and ZIP exports belong to `T16` (`NOT RUN`).


## Post-Submission Audit & Remediation (2026-12-06)

- **Hardening Commit Recorded**: `30d698b` (`20261206040000_t15_audit_hardening`).
- **Review Fixes (`20261206050000_t15_review_fixes`)**:
  - **Backend Domain & Scoping**: rejected archived debtor clients in `postMixedReceiptInternal`; added `partyClientMatterPartyIds === undefined` & `params.matterId` guards in `listFinanceOverview`; scoped `computeMatterFinanceSummaryInternal` via `scopeTransactionsForDTO`; added non-locking scope pre-checks before `FOR NO KEY UPDATE` on opening lines and mixed-receipt targets.
  - **UI & Accessibility Polish**: wired `initialPartyId` through `finance/page.tsx` and `finance-workspace.tsx` (removing duplicate `refreshLoadedStatement`); added opening fee/expense allocation inputs to `finance-workspace.tsx` and `expenses-advances-section.tsx`; rendered `loadedStatement.openingReceivableLines`, `tx.refundOfReceiptNumber`, `tx.scopedAmountPiastres`, and multi-scope receipt header; removed `<bdi>` from `<option>`, added `min-h-[44px]`, `frozenPayload` lock/cancel controls, dirty/pending reset on success, and `defaultMatterId` clean sync in `mixed-receipt-section.tsx` and `opening-balance-section.tsx`.
- **Fresh Verification Results**:
  - `npm.cmd run typecheck` -> exit `0`
  - `npm.cmd run lint` -> exit `0`
  - `npm.cmd test` -> `25/25` files, `447/447` passed
  - `tests/integration/t15c-distribution-statements.test.ts` -> `7/7` passed
  - `tests/integration/t13-finance-ledger.test.ts` (`12/12`), `t14-expenses-advances.test.ts` (`8/8`), `t11-documents.test.ts` (`12/12`), `t12-document-versions.test.ts` (`8/8`), and T01–T12 regression suites (`7` files, `86/86`) passed
  - `NODE_ENV=production npm.cmd run build` -> exit `0`
  - `npm.cmd run test:e2e:t15c` (`4/4`), `t14` (`4/4`), `t13` (`10/10`) -> all passed

## Full Review Remediation (2026-12-07)

- **Remediation Commit**: `64a5f6f77de42f83a3e0857d176abfa980c2890d` (`64a5f6f`) on `feature/t15a-reversals`.
- **Key Fixes**:
  - `prisma/migrations/20261207000000_t15_full_review_remediation/migration.sql`: locked touched `money_account` rows on `OPENING_BALANCE`.
  - `src/modules/finance/finance-service.ts` & `finance-http.ts`: added `404 NotFoundError` / `403 ScopeMismatchError` / `recentTransactions` scoping for `partyId` in `listFinanceOverview`, `onlyActiveMatters: !params.matterId` for `openingReceivableLines`, cleared `extra.clientMatterPartyId` on multi-matter consolidated statements, and fixed `pathIdValue !== undefined` check.
  - `src/components/finance/finance-workspace.tsx`, `mixed-receipt-section.tsx`, `opening-balance-section.tsx`, `matter-detail-client.tsx`: enabled paying opening-only fee balances via the standard fee payment form (`hasAnyOpenFeeTarget`, `allocKey = opening-${lineId}`), added `statement-party-select` consolidated statement loader, removed duplicate `refreshLoadedStatement`, added `isFiltered` cross-matter target fetch, duplicate/over-allocation validation, `lockedMatterId`, `headingLevel`, split statement refunds/reductions + `recordedCashNetPiastres`, and updated cash card description.
  - Added regression tests in `tests/integration/t15c-distribution-statements.test.ts` (`T15c-Reg-01`) and `tests/e2e/t15c-distribution-statements.spec.ts` (`T15c-Reg-01`).
  - Repo inventory note: `44` integration test files and `15` Playwright configs.
- **Observed Verification Results (on `64a5f6f`)**:
  - `git diff --check a51195e..HEAD`, `npx.cmd prisma validate`, `npx.cmd tsc --noEmit`, `npm.cmd run lint` -> exit `0`
  - `npm.cmd run test` -> exit `0` (`25/25` files, `447/447` unit tests)
  - `t13..t15c` integration suite -> exit `0` (`5/5` files, `42/42` tests; `t15c-distribution-statements.test.ts` `8/8`)
  - `migration-upgrade.test.ts -t "20261207000000"` -> exit `0` (`1` passed, `35` skipped)
  - T05–T12 regression integration suite -> exit `0` (`6/6` files, `48/48` tests)
  - `$env:NODE_ENV='production'; npm.cmd run build` -> exit `0` (`32/32` pages)
  - Playwright E2E: `t15a` (`4/4`), `t15b` (`5/5`), `t15c` (`5/5`), `t13` (`10/10`), `t14` (`4/4`) -> all exit `0`

## Deep-Audit Remediation Addendum (2026-12-07)

- **Migration & DB Hardening (`prisma/migrations/20261207010000_t15_deep_audit_remediation/migration.sql`)**:
  - `M6` & `L5`: Hardened `OPENING_BALANCE` commit validation (non-bridge lock, intra-tx duplicate check, exact bridge symmetry), refined `money_transaction_opening_balance_source_idx`, and restored `20261206030000_t15c_opening_balance_distribution_guards/migration.sql` byte-for-byte to match `fdcdf08`.
- **Backend & UI Fixes**:
  - `src/modules/finance/finance-service.ts`: added `payeeParty.nameNormalized` & line-matter search + `openingReceivableLines` `q` filtering (`H4`), computed per-line `refundedPiastres`/`refundableRemainingPiastres` on `MIXED_RECEIPT` (`M3`), and used `FinanceValidationError` (400) for archived payer in `postMixedReceiptInternal` (`L4`).
  - `src/components/finance/mixed-receipt-section.tsx`, `opening-balance-section.tsx`, `finance-workspace.tsx`, `matter-detail-client.tsx`: enabled `MixedReceiptSection` inside S04 (`lockedMatterId`), added `finance-party-scope-banner` / `clear-party-scope-button` (`H5`), aborted in-flight statement requests on matter change/close (`H6`), prevented `401` frozen-payload loss (`H9`), prevented duplicate `CLIENT_ADVANCE` rows & invalidated stale `extraTargetsByMatter` (`H10`), added `confirmDiscardFrozen`, `<bdi dir="ltr">` isolation, and `text-sm` labels.
  - `tests/integration/t15c-distribution-statements.test.ts` & `tests/e2e/t15c-distribution-statements.spec.ts`: switched `T15c-TC-06` to `archiveMatter()`, added `T15c-Reg-02` (`M1`, `H4`, `M3`), and verified `finance-party-scope-banner` in browser.
- **Observed Verification Results (Post-Remediation)**:
  - `npm.cmd run typecheck` & `npm.cmd run lint` (`0` errors, `0` warnings) -> exit `0`
  - `npm.cmd test` -> exit `0` (`25/25` files, `448/448` unit tests)
  - `tests/integration/t15c-distribution-statements.test.ts` -> exit `0` (`9/9`)
  - `tests/integration/migration-upgrade.test.ts` (`20261206050000`, `20261207000000`, `20261207010000`) -> exit `0`
  - `$env:NODE_ENV='production'; npm.cmd run build` -> exit `0` (`32/32` pages)
  - `npm.cmd run test:e2e:t15c` -> exit `0` (`5/5`).


## Final Audit Remediation Addendum (2026-12-07)

- **Backend & UI Fixes**:
  - `src/modules/finance/finance-types.ts` & `finance-service.ts`: scoped `partyLinks` by `matterId` and combined `{ matterId, clientMatterPartyId }` line filter in `listFinanceOverview` (preventing phantom zero-line `MIXED_RECEIPT`s), fixed `!params.matterId && params.includeArchived === false` in `totals` SQL, aligned `postMixedReceiptInternal` `summaryMatterId` with `snapshotDistributions[0].matterId`, and added `ClientMatterBalanceDTO.partyArchived`.
  - `src/components/matters/matter-detail-client.tsx`, `finance-workspace.tsx`, `mixed-receipt-section.tsx`, `opening-balance-section.tsx`: filtered archived clients from S04 `selectableMatters`, added URL sync + dirty/pending guard to `clear-party-scope-button`, passed `isPartyScoped` and fixed `AbortController` race in `MixedReceiptSection`, and formatted/validated `OpeningBalanceSection` live preview.
  - `tests/integration/t15c-distribution-statements.test.ts` & `tests/e2e/t15c-distribution-statements.spec.ts`: added regressions for phantom `MIXED_RECEIPT`, `summaryMatterId` ordering, single-remaining-line auto-selection in `postRefund`, `OPENING_BALANCE` refund preview, archived `totals`, and `isPartyScoped` E2E target fetching.
- **Observed Verification Results**:
  - `npx.cmd prisma validate`, `generate`, `migrate deploy` (45 migrations), `migrate status` -> exit `0`
  - `npm.cmd run typecheck` & `npm.cmd run lint` (`0` errors, `0` warnings) -> exit `0`
  - `npm.cmd test` -> `25/25` files, `448/448` unit tests -> exit `0`
  - `tests/integration/t15c-distribution-statements.test.ts` (`9/9`) -> exit `0`
  - `tests/integration/migration-upgrade.test.ts -t "20261207010000|20261207020000"` (`2` passed, `36` skipped) -> exit `0`
  - `$env:NODE_ENV='production'; npm.cmd run build` -> exit `0` (`32/32` pages)
  - Playwright E2E: `t15a` (`4/4`), `t15b` (`5/5`), `t15c` (`5/5`), `t13` (`10/10`), `t14` (`4/4`) -> all exit `0`, `storage_exists=False`.