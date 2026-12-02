# Task T13 Submission Report — Fees, Fee Agreements, Collections & Client Statements

## Summary

- **Task**: `T13` (`docs/tasks/T13.md`) — Fees, fee agreements (`DRAFT` / `APPROVED` / `CANCELLED`), balanced ledger postings, atomic fee collections & allocations, sequential receipts & reprints, client statements, matter Finance tab, and `/finance` standalone workspace.
- **Branch**: `feature/t13-fees-collections`
- **Upstream**: `origin/feature/t13-fees-collections`
- **Canonical Remote**: `https://github.com/MohamedAlksas/LawyerOS.git`
- **Pull Request**: [Draft PR #25](https://github.com/MohamedAlksas/LawyerOS/pull/25) -> `main` (unmerged; awaiting independent Codex review)
- **Base (`origin/main`)**: `b28fe86c06a9e6292bfc107a19ee10aee46ff16f` (includes merged PR #26 `fix/full-codebase-audit-hardening`, `2026-12-02T15:14:01Z`; original feature branch-off was `7c3d09ba28ff678e7f395ec3453d86732ab01dc5`)
- **Predecessors Verified Accepted & Merged on `origin/main`**:
  - PR #23 (`T12`) merge commit: `90ad1c2d1d7276191dc11d4f7076ea501b66d799`
  - PR #24 (`ADR 0005` docs) merge commit: `7c3d09ba28ff678e7f395ec3453d86732ab01dc5`
  - PR #26 (`fix/full-codebase-audit-hardening`) merge commit: `b28fe86c06a9e6292bfc107a19ee10aee46ff16f`
- **Implementation Checkpoints**:
  - `aa54924f3a7a40f02218c993229923ffe104c038` (Initial T13 implementation)
  - `3971bf47a2c3cb60dfd28cfe3a94e15df0d31617` (Lock order & status guard; initial submission report commit `972044f`)
  - `11f576dc6dcddf44e6f5294ac075a7fd34263f17` (Code review P2/P3 UI, print, 404, and unlink guards; report commit `736a40d`)
  - `fa911caa17f8895544acc7b3dfa6c6c79ea4de28` (4-phase Agency audit remediation; report commit `75d2661`)
  - `b23b9a09424c78d5d3da5886ec3e72d621e7bc0a` (Prior Swarm hardening; report commit `dc1dd47`)
  - `df9ebed2ccf5ab293af6b5b32fca07ad3eb8aebe` (6-agent audit follow-up & `20261128020000`; report commit `0d894f7`)
  - `189e8263425ad90f7e1aa26479597db51397ddd4` (5-agent audit follow-up & `20261128030000`; report commit `a2c9779`)
  - `16025714e4889d062f840b6c1da3b34e9b6cdb15` (`20261128040000` `AFTER UPDATE` parity triggers & test hardening; report commit `5aef999`)
  - `35dc7619e3f9744f58ebc2afa284eddae07af8ce` (`20261128050000` `updated_at` default, dynamic framing headers, `openCharges` filter & focus fixes; report commit `49bad2b`)
  - `a25918d46160fe93940c05530ccdd2e54b92d482` (`20261128060000` deferred parity check & attachment CSP `frame-ancestors 'none'`; report commit `f5db2fa`)
  - `2b9b6e6d2ba00a818b7619bcf7d586161db2e43d` (`t11-documents.spec.ts` `frame-ancestors 'none'` alignment; report commit `cdee7ce`)
  - `712d432b2da272c690e8f4358958591aca7d938d` (`20261128070000` `FOR SHARE` & parity message, backend lock-order/async hygiene, finance edit UI, `1b-2b`/`1b-2c` upgrade SQL tests; report commit `717dfd7`)
  - `84bce78263db673005a6b25500449d10dc50bdd2` (pre-merge statement error-clear, UNC redaction & test alignment; report commit `d7a9824`)
- **Final Verified Implementation SHA**: `f002590c924b6e153c4cff801ad3b17bd47ef609` (merge of `origin/main` `b28fe86` into `feature/t13-fees-collections` with full cross-branch conflict resolution)
- **Submission / Report-Only Attestation Commit (`HEAD` & Independently Verified Remote Pushed SHA)**: Committed directly on top of `f002590c924b6e153c4cff801ad3b17bd47ef609`, touching only `docs/reviews/T13-submission.md` (`git diff --name-only f002590c924b6e153c4cff801ad3b17bd47ef609..HEAD` verified report-only; see PR #25 head / `git ls-remote origin refs/heads/feature/t13-fees-collections`).

## Skills Loaded

Every implementation phase and verification step read the local project skills directly from disk:

- `d:/Lawyer/.agents/skills/lawoffice-delivery/SKILL.md` — Task execution order, strict GitHub branch/PR workflow, report-only attestation separation, and submission protocol.
- `d:/Lawyer/.agents/skills/lawoffice-finance/SKILL.md` — `bigint` EGP piastres, separation of fees vs reimbursable expenses vs client advances, immutability of posted financial entries, atomic transaction/receipt/idempotency rules.
- `d:/Lawyer/.agents/skills/lawoffice-domain/SKILL.md` — `Matter` vs `Proceeding` separation, scoped `ClientMatterParty` client checks, and unlinking/demotion obligation guards.
- `d:/Lawyer/.agents/skills/lawoffice-arabic-ui/SKILL.md` — Arabic RTL workspace, Bidi digit isolation, Cairo timezone dates, focus/modal accessibility, and `@media print` receipt formatting.
- `d:/Lawyer/.agents/skills/lawoffice-testing/SKILL.md` — Real PostgreSQL integration testing, migration/upgrade verification, E2E isolation, and strict `NOT RUN` accounting.

## Slice Routing Decision & Agency Agent Evidence

Task-level routing follows `docs/AGENCY_AGENT_ROUTING.json` (`T13`: Lead `agency-backend-architect`, Support `agency-database-optimizer`, `agency-test-automation-engineer`, supplemented by `agency-application-security-engineer` and `agency-frontend-developer` under `docs/AGENCY_AGENTS.md`). Same-session persona fallback was not used; all implementation, pre-merge audit, and final remediation passes ran in distinct native `invoke_subagent` sessions, with profile/skill SHA-256 verification (`no inventory drift` against `outputs/Agency-Profile-Recovery.json`) and coordinator/lead reconciliation into the final verified implementation commit `f002590c924b6e153c4cff801ad3b17bd47ef609`.

### Installed Profile & Skill Verification (SHA-256)

| Agency Role | Definition Path | Definition SHA-256 | Profile Skill Path | Profile SHA-256 |
| --- | --- | --- | --- | --- |
| `agency-backend-architect` | `D:/Lawyer/.agents/agents/agency-backend-architect.md` | `E357ED74D54D358E903F14F2F2C4A79E77E9B71C59CFEC3F1FD319B29CBA14B4` | `D:/Lawyer/.agents/skills/engineering-backend-architect/SKILL.md` | `05A2FD1CBC4E1C05147B3574FE4CAD69A08E851A72D43A4591427DF6BD061AAF` |
| `agency-database-optimizer` | `D:/Lawyer/.agents/agents/agency-database-optimizer.md` | `E260D8BBC32BB73A232571B1FBDDB452B680A83607B757BE374A662C3D5D95BE` | `D:/Lawyer/.agents/skills/engineering-database-optimizer/SKILL.md` | `BD5F5E6813C8931C1387689F6A4D6137E3385734D402F72BD0DFC4292F7EE068` |
| `agency-application-security-engineer` | `D:/Lawyer/.agents/agents/agency-application-security-engineer.md` | `CEB1DAE321159422C0076688DC479D26451EC0EF1E8497186F5576A427B383D9` | `D:/Lawyer/.agents/skills/security-appsec-engineer/SKILL.md` | `77C29A754E6C25B97F189C06D8459B02FD29F4D8DE8602CA53740F4C92A1F259` |
| `agency-frontend-developer` | `D:/Lawyer/.agents/agents/agency-frontend-developer.md` | `D893C2C1CD277F52595F4ABE77F8775B81A69B6D5E61CEE15061476F38943496` | `D:/Lawyer/.agents/skills/engineering-frontend-developer/SKILL.md` | `69D473C132831E0861BBF3CC50BB933C1DC231D74872B08731C3B453D79925F0` |
| `agency-test-automation-engineer` | `D:/Lawyer/.agents/agents/agency-test-automation-engineer.md` | `5CA889B023BAA6774E3BC13D5E015CBF9F06FC2C2157C646D5231642C3D4BC8E` | `D:/Lawyer/.agents/skills/testing-test-automation-engineer/SKILL.md` | `AF5A9B7EF8ECEDF45988AE39EE169050B036037466A4D7FC4BF476FAD847CAB4` |

### Native Agency Sessions — Pre-Merge Audits & Final Hardening (`a2c9779..f002590`)

One row per native Agency child (`invoke_subagent`) matching `docs/AGENCY_AGENTS.md` (exact definition/profile paths & SHA-256 above, no inventory drift; earlier cycles `7c3d09ba..189e8263` are recorded in checkpoint reports `972044f`, `736a40d`, `75d2661`, `dc1dd47`, `0d894f7`, `a2c9779`):

| Agency Role | Native Conversation ID | Checkpoint Inspected / Produced | Owned / Examined Paths & Concrete Findings / Actions | Verification / Status |
| --- | --- | --- | --- | --- |
| `agency-database-optimizer` (Audit) | `4dc07b14-2604-4c79-8f18-a32ec4110579` | `a2c9779` (read-only) | Examined `prisma/migrations/20261128020000`–`20261128030000`, `prisma/schema.prisma`, `src/cli/baseline-identity.ts`. Flagged missing `AFTER UPDATE` triggers for `trg_money_transaction_matter_parity` and `trg_matter_party_finance_immutable`, plus `fee_charge`/`money_line` `amount_piastres` parity. | Read-only audit (`NOT RUN`) |
| `agency-application-security-engineer` (Audit) | `a8fa2cde-0797-4a06-ae0b-f02cd23c1129` | `a2c9779` (read-only) | Examined `next.config.ts`, `src/modules/finance/finance-http.ts`, `src/app/api/finance/**`. Flagged `next.config.ts` header parity with Track B (`PAGE_SECURITY_HEADERS` vs `X-Frame-Options: SAMEORIGIN` on `/api/documents/:id/content`). | Read-only audit (`NOT RUN`) |
| `agency-backend-architect` (Audit) | `f108552a-b04f-4754-8577-a454f512694f` | `a2c9779` (read-only) | Examined `src/modules/finance/finance-service.ts`, `src/modules/matters/matter-service.ts`. Flagged `loadFeeAgreementsDTO` document metadata exposure without `READ_DOCUMENTS`, `listFinanceOverview` `qNorm` `feeCharge.description` filter, `matter-service.ts` scoped `matter_party` `FOR UPDATE` + non-client `billingEnabled` clamp. | Read-only audit (`NOT RUN`) |
| `agency-frontend-developer` (Audit) | `c696fc5b-cf8d-44c8-bbeb-1264c320414a` | `a2c9779` (read-only) | Examined `src/components/productivity/productivity-ui-types.ts`, `src/components/app-shell.tsx`, `src/components/tablet-drawer.tsx`, `src/components/finance/finance-workspace.tsx`. Flagged modal stack `inert` / `[hidden]` / `[inert]` guards, drawer inert handling, inline/fallback frozen banners + reset confirmation, `draftClientTouched` reset. | Read-only audit (`NOT RUN`) |
| `agency-test-automation-engineer` (Audit) | `63ef6bd1-eb8a-4958-8bea-28824ae3904c` | `a2c9779` (read-only) | Examined `tests/**`, `docs/reviews/T13-submission.md`. Flagged report errata (route count `33` vs `67`, `736a40d` mapping, Agency table granularity) and missing regression assertions. | Read-only audit (`NOT RUN`) |
| `agency-database-optimizer` (Fix) | `1a4c7aae-da6e-4dd7-8dc4-abed4d6e03e2` | `a2c9779` -> `1602571` | Owned `prisma/migrations/20261128040000_t13_after_update_parity_guards/migration.sql`. Added `AFTER UPDATE` triggers for `trg_money_transaction_matter_parity` & `trg_matter_party_finance_immutable` and `OR fc."amount_piastres" <> ml."amount_piastres"` in `trg_assert_fee_agreement_charges`. | `prisma validate` & `migrate deploy` exit `0` (`28` migrations) |
| `agency-application-security-engineer` (Fix) | `3fba4326-73fe-4812-9798-5bc8c7898e50` | `a2c9779` -> `1602571` | Owned `next.config.ts`. Aligned `PAGE_SECURITY_HEADERS` (`X-Frame-Options: DENY` + CSP) excluding `/api/documents/:id/content` (coordinator preserved `X-Frame-Options: SAMEORIGIN` for inline iframe preview) and `/finance` + `/finance/:path*` in `NO_STORE_PATHS`. | `tsc` & `eslint` exit `0`; verified by `t11-documents.spec.ts` |
| `agency-backend-architect` (Fix) | `dc6cc3e9-46cc-4c64-b6cc-8023bade0f9f` | `a2c9779` -> `1602571` | Owned `src/modules/finance/finance-service.ts`, `src/modules/matters/matter-service.ts`. Added `canReadDocuments` redaction in `loadFeeAgreementsDTO`, `feeCharge.description` filtering in `listFinanceOverview`, scoped `matter_party` `FOR UPDATE`, and non-client `billingEnabled` clamp. | `eslint`, `tsc`, & integration tests exit `0` |
| `agency-frontend-developer` (Fix) | `190583c4-32fd-4e07-bdc7-3ed325b5821e` | `a2c9779` -> `1602571` | Owned `src/components/productivity/productivity-ui-types.ts`, `src/components/app-shell.tsx`, `src/components/tablet-drawer.tsx`, `src/components/finance/finance-workspace.tsx`. Added `setDrawerShellInert`, `activeModalStack` visibility/`[inert]`/`[hidden]` guards, `frozen-payment-fallback-banner` & `frozen-draft-fallback-banner`, reset confirmation prompts, `setDraftClientTouched(false)`. | `eslint`, `tsc`, & E2E tests exit `0` |
| `agency-test-automation-engineer` (Fix) | `8681afb5-3ced-4b34-8967-0df988abd1d8` | `a2c9779` -> `1602571` | Owned `tests/integration/migration-upgrade.test.ts`, `tests/integration/t13-finance-ledger.test.ts`, `tests/e2e/t13-finance.spec.ts`, `tests/unit/audit-fixes.test.ts`, `tests/integration/t11-documents.test.ts`. Added `20261128040000` trigger checks, `READ_DOCUMENTS` redaction spy, `reopenMatter` `DRAFT` parity test, and header rule assertions. | Unit, integration & E2E suites exit `0` |
| `agency-database-optimizer` (Pre-Merge Audit) | `76708a5c-997e-442b-bb13-a231695ea36b` | `5aef999` (RO) | Examined `prisma/schema.prisma`, `prisma/migrations/**` (PR #25 & #26). Verified migration ordering; flagged `FeeAgreement.updatedAt` missing `@default(now())`. | Read-only (`NOT RUN`); fixed in `35dc761` |
| `agency-application-security-engineer` (Pre-Merge Audit) | `30e392b3-53e7-4600-a17b-9f46be982650` | `5aef999` (RO) | Examined `next.config.ts`, `.env.example`, `src/modules/documents/**`, `src/modules/finance/**`, `src/app/api/auth/**`. Flagged static `X-Frame-Options: SAMEORIGIN` conflict vs PR #26 + `.env.example` diff. | Read-only (`NOT RUN`); fixed in `35dc761` |
| `agency-backend-architect` (Pre-Merge Audit) | `ecec126e-4c90-4a87-be3c-0b2701274ffa` | `5aef999` (RO) | Examined `src/modules/finance/**`, `src/modules/matters/matter-service.ts`, `src/modules/documents/document-service.ts`. Flagged archived matters in `openCharges` picker & `TransactionWriteConflict` in `finance-errors.ts`. | Read-only (`NOT RUN`); fixed in `35dc761` |
| `agency-frontend-developer` (Pre-Merge Audit) | `195b2706-b8ed-48e3-b9d1-91e0eb3ddb6a` | `5aef999` (RO) | Examined `src/components/finance/finance-workspace.tsx`, shared shell/nav/detail files. Flagged frozen focus loss, duplicate per-field `role="alert"`, coarse validation focus target. | Read-only (`NOT RUN`); fixed in `35dc761` |
| `agency-test-automation-engineer` (Pre-Merge Audit) | `dbdd3b17-1da4-4883-bfa9-5d6d235e10f3` | `5aef999` (RO) | Examined `tests/**`, `docs/reviews/T13-submission.md`, CI workflows. Flagged `T13-submission.md` file list/HEAD/count drift, `t11`/`audit-fixes` parity, merge conflicts. | Read-only (`NOT RUN`); fixed in `35dc761` & this report |
| `agency-database-optimizer` (Final Fix) | `942f50c3-3e1a-4763-870a-0e217a1dfe69` | `5aef999` -> `35dc761` | Owned `prisma/schema.prisma`, `prisma/migrations/20261128050000_fee_agreement_updated_at_default/migration.sql`. Added `@default(now())` on `FeeAgreement.updatedAt` + `SET DEFAULT CURRENT_TIMESTAMP`. | Reconciled in `35dc761`; `prisma validate` & `migrate deploy` exit `0` |
| `agency-application-security-engineer` (Final Fix) | `4a94b07d-bea4-4dd6-b859-523316b6c6d0` | `5aef999` -> `35dc761` | Owned `src/modules/documents/document-service.ts`, `document-http.ts`, `next.config.ts`, `.env.example`. Adopted dynamic `isInline ? 'SAMEORIGIN' : 'DENY'`, `DOCUMENT_NO_STORE_HEADERS` `DENY`, removed static rule, aligned `.env.example`. | Reconciled in `35dc761`; `tsc`, `eslint`, unit, integration & E2E exit `0` |
| `agency-backend-architect` (Final Fix) | `2d2819f3-1941-4b28-a2ae-eee95553c284` | `5aef999` -> `35dc761` | Owned `src/modules/finance/finance-errors.ts`, `src/modules/finance/finance-service.ts`. Added `TransactionWriteConflict` detection and filtered archived matters from `openCharges`. | Reconciled in `35dc761`; `tsc`, `eslint` & integration exit `0` |
| `agency-frontend-developer` (Final Fix) | `c3daa579-2fe4-4015-a4d5-aca6bcf4d56f` | `5aef999` -> `35dc761` | Owned `src/components/finance/finance-workspace.tsx`, `src/components/productivity/productivity-ui-types.ts`. Added `focusFrozenRetry`, removed per-field `role="alert"`, focused installment/allocation inputs, trailing LF. | Reconciled in `35dc761`; `tsc`, `eslint` & E2E exit `0` |
| `agency-test-automation-engineer` (Final Fix) | `bdadd438-0344-426a-ad2e-ae7197690bad` | `5aef999` -> `35dc761` | Owned `tests/unit/audit-fixes.test.ts`, `tests/integration/{t11-documents,migration-upgrade,t13-finance-ledger}.test.ts`. Aligned `X-Frame-Options` & `TransactionWriteConflict` tests, `20261128050000` check, archived `openCharges` check. | Reconciled in `35dc761`; unit (`381`), integration (`386`) & E2E (`182`) exit `0` |
| `agency-database-optimizer` (Review Pass 1) | `96772ce6-5838-41cd-83f5-a0b823631787` | `49bad2b` (RO) | Examined PR #25 & #26 schemas/migrations/SQL triggers. Flagged missing `FOR SHARE` on `fee_agreement` / deferred `AFTER UPDATE` bypass on `DRAFT` `money_line` (`P1`). | Read-only (`NOT RUN`); addressed in `a25918d` & `712d432` |
| `agency-application-security-engineer` (Review Pass 1) | `3a3cc577-e5b5-48c3-b27f-2554325dd9ba` | `49bad2b` (RO) | Examined headers, auth routes, CSP, secret handling across PR #25 & #26. Flagged attachment CSP `frame-ancestors 'none'` alignment (`P2`) and `X-Frame-Options` consistency. | Read-only (`NOT RUN`); fixed in `a25918d` & `2b9b6e6` |
| `agency-backend-architect` (Review Pass 1) | `10919aef-0a6c-4dc2-baef-305652f2c3a2` | `49bad2b` (RO) | Examined backend services/lock order/transaction boundaries across PR #25 & #26. Verified invariants and flagged cross-entity lock-order & `tx` async hygiene. | Read-only (`NOT RUN`); hardened in `712d432` |
| `agency-frontend-developer` (Review Pass 1) | `7fdf9ff5-bb55-4e52-8196-920e86ba2ee2` | `49bad2b` (RO) | Examined RTL layout, modal stack, print scoping & focus management across PR #25 & #26. Verified core journeys and flagged field-level focus & Bidi isolation polish. | Read-only (`NOT RUN`); hardened in `712d432` |
| `agency-test-automation-engineer` (Review Pass 1) | `19911891-bb02-4569-9406-1bce8c900b31` | `49bad2b` (RO) | Examined unit/integration/E2E suites, CI workflows & report completeness. Verified suites and flagged report errata + deferred bypass coverage. | Read-only (`NOT RUN`); addressed in `712d432` & report |
| `agency-database-optimizer` (Exhaustive Audit) | `a2cb8738-3f23-4150-b1fb-7842f0a55d1f` | `cdee7ce` (RO) | Exhaustive DB/SQL review of PR #25 & #26 (`a25918d`/`2b9b6e6` + PR #26 `c42bed3`). Flagged missing `FOR SHARE` on `fee_agreement` + truncated `RAISE EXCEPTION` in `20261128060000`, global `closeHooks`, `tags` GIN index, trailing LF. | Read-only (`NOT RUN`); fixed in `712d432` / PR #26 `76604fe` |
| `agency-application-security-engineer` (Exhaustive Audit) | `4129d235-3f28-4036-9b81-4fa053e6895b` | `cdee7ce` (RO) | Exhaustive AppSec review of PR #25 & #26. Flagged `redactErrorMessage` Windows forward-slash path redaction, `provision-owner` catch sanitization, auth `AuditEvent` gaps & duplicate query params. | Read-only (`NOT RUN`); fixed in `712d432` / PR #26 `76604fe` |
| `agency-backend-architect` (Exhaustive Audit) | `a25dc3e6-ae09-4b6b-b801-3a0d76ac3618` | `cdee7ce` (RO) | Exhaustive domain/backend review of PR #25 & #26. Flagged `saveFeeAgreementDraft` `fee_agreement -> party` lock order, sequential `await` on `tx`, scoped `proceeding FOR UPDATE`, trailing LF. | Read-only (`NOT RUN`); fixed in `712d432` / PR #26 `76604fe` |
| `agency-frontend-developer` (Exhaustive Audit) | `8f19b23e-e2ee-49ad-be1f-1c45de40e2ae` | `cdee7ce` (RO) | Exhaustive RTL/a11y/UX review of PR #25 & #26. Flagged disabling `draft-matter-select` on edit, `statementClientKey` reset, `#draft-description-input` focus, `installments.*` fieldErrors, `<bdi dir="ltr">` around `#<digits>`. | Read-only (`NOT RUN`); fixed in `712d432` / PR #26 `76604fe` |
| `agency-test-automation-engineer` (Exhaustive Audit) | `18454d64-51f5-4ecb-ac21-820109243d88` | `cdee7ce` (RO) | Exhaustive tests/CI/docs review of PR #25 & #26. Flagged missing `1b-2b`/`1b-2c` `DRAFT` `money_line` bypass SQL tests, `finance-validation.test.ts` trailing LF, and `T13-submission.md` count/table/metadata drift. | Read-only (`NOT RUN`); fixed in `712d432` & this report |
| `agency-database-optimizer` (Final Remediation) | `7167fcb2-f611-4c07-881e-a8f1401d8319` | `cdee7ce` -> `712d432` | Owned `prisma/migrations/20261128070000_t13_fee_charge_parity_lock_and_message/migration.sql` (+ Track B DB fixes). Added `FOR SHARE` on `fee_agreement` + full parity `RAISE EXCEPTION` (`RETURNS void`, `SECURITY INVOKER`). | Reconciled in `712d432`; `prisma validate` & `migrate deploy` exit `0` (`31` migrations) |
| `agency-application-security-engineer` (Final Remediation) | `1803991f-05ff-4f04-bad5-e89caccf0196` | `cdee7ce` -> `712d432` | Owned `src/lib/env.ts`, `src/cli/provision-owner.ts` (+ Track B AppSec fixes). Added `[/\\]` in `redactErrorMessage` and `redactErrorMessage` catch handling in CLI. | Reconciled in `712d432`; `tsc`, `eslint`, unit (`381`), integration (`386`) exit `0` |
| `agency-backend-architect` (Final Remediation) | `beeb5f16-4e3e-4c16-a85c-2c983dc77555` | `cdee7ce` -> `712d432` | Owned `src/modules/matters/matter-service.ts`, `src/modules/finance/finance-service.ts` + finance TS trailing LF (+ Track B backend fixes). Enforced sequential `tx` awaits, `saveFeeAgreementDraft` `fee_agreement -> party` lock order, scoped `proceeding FOR UPDATE`, trailing LF. | Reconciled in `712d432`; `tsc`, `eslint`, unit, integration exit `0` |
| `agency-frontend-developer` (Final Remediation) | `3aeb5f94-1f74-4cb3-88eb-251da77838dc` | `cdee7ce` -> `712d432` | Owned `src/components/finance/finance-workspace.tsx` (+ Track B UI fixes). Disabled `draft-matter-select` on edit, reset `statementClientKey`, focused `#draft-description-input`, mapped/focused `installments.*` errors, wrapped `#<digits>` in `<bdi dir="ltr">`. | Reconciled in `712d432`; `tsc`, `eslint`, unit, integration & E2E (`182`) exit `0` |
| `agency-test-automation-engineer` (Final Remediation) | `65a8a932-f61d-4fb6-aeae-ebd5e222cf65` | `cdee7ce` -> `712d432` | Owned `tests/integration/migration-upgrade.test.ts` (`10` T13 migrations + `1b-2b`/`1b-2c` `DRAFT` `money_line` bypass SQL assertions), `tests/unit/finance-validation.test.ts` trailing LF (+ Track B tests; coordinator aligned `"nameNormalized"` & `money_account` columns in `1b-2c`). | Reconciled in `712d432`; unit (`381`), integration (`386`) & E2E (`182`) exit `0` |
| `agency-database-optimizer` (Pre-Merge Review) | `250fc5b0-d19b-47e8-b7c7-b537a533891b` | `717dfd7` / `76604fe` (RO) | Pre-merge DB/SQL review across PR #25 & #26: verified `20261128070000`, trigger interactions, schema parity, and expected merge-tree order (`0` findings). | Read-only (`NOT RUN`) |
| `agency-application-security-engineer` (Pre-Merge Review) | `bf649d9d-d5ec-4ea8-b52d-e03de7deac9f` | `717dfd7` / `76604fe` (RO) | Pre-merge AppSec review across PR #25 & #26: flagged `429`/`400` `SIGN_IN_PASSWORD_FAILED` audit logging (`P2`), missing MFA challenge/catch audit (`P3`), UNC path redaction (`P3`), and cross-PR merge hazards. | Read-only (`NOT RUN`); fixed in `84bce78` & PR #26 `1fe09b8` |
| `agency-backend-architect` (Pre-Merge Review) | `8b974f03-f34e-4e99-b258-2adc0501e37a` | `717dfd7` / `76604fe` (RO) | Pre-merge Backend review across PR #25 & #26: verified lock hierarchy/sequentials (`0 P0/P1/P2`), flagged `deadline-service` unscoped `FOR UPDATE` & `loadSourceSummaries` `Promise.all` (`P3`). | Read-only (`NOT RUN`); fixed in PR #26 `1fe09b8` |
| `agency-frontend-developer` (Pre-Merge Review) | `def9d0dd-0e09-4429-9c4a-948682ac71da` | `717dfd7` / `76604fe` (RO) | Pre-merge UI/RTL review across PR #25 & #26: flagged stale statement displayed on `handleLoadClientStatement` `catch` (`P2`), `tasks-view` focus timing & `deadlines-view` `initialDraftMissing` + `initialReviewTarget` (`P2`). | Read-only (`NOT RUN`); fixed in `84bce78` & PR #26 `1fe09b8` |
| `agency-test-automation-engineer` (Pre-Merge Review) | `e74578bf-31ad-4651-8d6a-f27c00a18508` | `717dfd7` / `76604fe` (RO) | Pre-merge Tests/Report review across PR #25 & #26: flagged `auth.test.ts` missing `200` status check, missing duplicate query/UNC/`baseline-identity`/`db-pool` regression tests (`P2`), and 2 minor `P3` doc errata. | Read-only (`NOT RUN`); fixed in `84bce78`, `1fe09b8`, & this report |
| `agency-application-security-engineer` (Ponytail Security Fix) | `f200eab8-6d04-4b22-a49f-6b129235b4a9` | `717dfd7` -> `84bce78` | Owned `src/lib/env.ts` (+ Track B `auth/[...all]/route.ts`, `env.ts`): extended Windows path redaction in `redactErrorMessage` to UNC (`\\\\...`) paths without capturing spaces. | Reconciled in `84bce78`; `tsc`, `eslint` & `env.test.ts` exit `0` |
| `agency-frontend-developer` (Ponytail UI Fix) | `f6abe684-54aa-484e-b5b7-98ab90e9dd25` | `717dfd7` -> `84bce78` | Owned `src/components/finance/finance-workspace.tsx` (+ Track B UI fixes): cleared `loadedStatement` & `statementClientKey` inside `handleLoadClientStatement` `catch` (`if (gen === statementGenRef.current)`). | Reconciled in `84bce78`; `tsc`, `eslint` & E2E (`182`) exit `0` |
| `agency-test-automation-engineer` (Ponytail Test Fix) | `c43ff6f0-b789-4741-b59d-7e70b27648ef` | `717dfd7` -> `84bce78` | Owned `tests/unit/env.test.ts` (+ Track B regression tests): added Windows forward-slash (`C:/Users/foo/bar.ts`) & UNC (`\\\\fileserver\\share\\secret.pdf`) `redactErrorMessage` unit assertions. | Reconciled in `84bce78`; unit (`381`), integration (`386`) & E2E (`182`) exit `0` |
| `agency-database-optimizer` (Main Merge Resolver) | `5dba397b-e3c3-4ba9-baf5-79504fc92460` | `b28fe86` + `d7a9824` -> `f002590` | Owned `prisma/schema.prisma`: resolved `IdempotencyRecord` & `Matter` relation hunks, preserving both `origin/main` (`uploadAttempt`, `communicationNotes`, `document_tags_gin_idx`, `@default(now())`) and `T13` finance models. | `prisma validate` & `generate` exit `0` (`32` migrations) |
| `agency-application-security-engineer` (Main Merge Resolver) | `d6879abc-cdc0-42a7-87f4-d3b0975764a3` | `b28fe86` + `d7a9824` -> `f002590` | Owned `src/lib/env.ts`, `src/modules/documents/document-service.ts`, `document-http.ts`, `next.config.ts`: resolved conflicts preserving PR #26 security hardening + `protectedVersionWhere` `{ feeAgreements: { some: {} } }` + `/finance` `NO_STORE_PATHS`. | `eslint` exit `0`; unit, integration & E2E exit `0` |
| `agency-backend-architect` (Main Merge Resolver) | `868a9324-36ea-4ebe-bc10-f986d598f5e4` | `b28fe86` + `d7a9824` -> `f002590` | Owned `src/modules/matters/matter-service.ts`, `src/app/(app)/matters/[id]/page.tsx`, `parties/[id]/page.tsx`: resolved all 4 conflict hunks keeping both PR #25 obligations/lock fixes & PR #26 hardening + SSR gates. | AST/TS & full integration (`40/40`) exit `0` |
| `agency-frontend-developer` (Main Merge Resolver) | `b5f36897-5187-4c85-94eb-9ae83e16c347` | `b28fe86` + `d7a9824` -> `f002590` | Owned `src/components/tablet-drawer.tsx`, `desktop-sidebar.tsx`, `matter-detail-client.tsx`, `party-profile-client.tsx`: kept `<ConfirmModal>`, modal-stack fixes, `<bdi>`/`aria-hidden` & `/finance` + `FinanceWorkspace` tab. | Marker/LF clean; E2E (`11/11`, `183/183`) exit `0` |
| `agency-test-automation-engineer` (Main Merge Resolver) | `1acad166-3eca-4043-bfe4-63baf185dd24` | `b28fe86` + `d7a9824` -> `f002590` | Owned `tests/e2e/t11-documents.spec.ts`, `tests/integration/{t11-documents,migration-upgrade}.test.ts`, `tests/unit/{audit-fixes,env}.test.ts`: kept PR #26 `t11` supersets, combined `audit-fixes.test.ts` + `/finance` headers, pinned `20261126020000` in `migration-upgrade.test.ts`. | Unit (`391/391`), integration (`397/397`), E2E (`183/183`) exit `0` |

*(Track B-only Ponytail remediation pass `agency-backend-architect` `9d406ef8-bc56-47da-a233-8a18fed0f57d` edited only PR #26 `deadline-service.ts` / `reminder-service.ts`, zero PR #25 edits.)*

## Changed Files (`b28fe86..f002590` + Report Attestation)

All `49` files below (`31` added incl. `T13-submission.md`, `18` modified; `48` code/test/migration files in `b28fe86..f002590`) match `git diff --name-status b28fe86c06a9e6292bfc107a19ee10aee46ff16f..HEAD` (the 10 shared hardening files from earlier checkpoints are now identical to merged `origin/main` `b28fe86`):

### Added (`31` files, incl. `T13-submission.md`)
- `docs/reviews/T13-submission.md`
- `playwright.t13.config.ts`
- `prisma/migrations/20261127000000_t13_balanced_ledger_fees_receipts/migration.sql`
- `prisma/migrations/20261127010000_t13_fee_agreement_status_guard/migration.sql`
- `prisma/migrations/20261128000000_t13_ledger_integrity_and_indexes/migration.sql`
- `prisma/migrations/20261128010000_t13_ledger_allocation_agreement_guards/migration.sql`
- `prisma/migrations/20261128020000_t13_audit_hardening_followup/migration.sql`
- `prisma/migrations/20261128030000_t13_draft_tx_matter_parity/migration.sql`
- `prisma/migrations/20261128040000_t13_after_update_parity_guards/migration.sql`
- `prisma/migrations/20261128050000_fee_agreement_updated_at_default/migration.sql`
- `prisma/migrations/20261128060000_t13_fee_charge_deferred_parity/migration.sql`
- `prisma/migrations/20261128070000_t13_fee_charge_parity_lock_and_message/migration.sql`
- `src/app/(app)/finance/page.tsx`
- `src/app/api/finance/agreements/[id]/approve/route.ts`
- `src/app/api/finance/agreements/route.ts`
- `src/app/api/finance/receipts/[id]/route.ts`
- `src/app/api/finance/route.ts`
- `src/app/api/finance/statement/route.ts`
- `src/app/api/finance/transactions/[id]/route.ts`
- `src/app/api/finance/transactions/route.ts`
- `src/components/finance/finance-workspace.tsx`
- `src/modules/finance/finance-errors.ts`
- `src/modules/finance/finance-http.ts`
- `src/modules/finance/finance-service.ts`
- `src/modules/finance/finance-types.ts`
- `src/modules/finance/index.ts`
- `src/modules/finance/receipt-allocator.ts`
- `tests/e2e/t13-finance.spec.ts`
- `tests/helpers/t13-ui-constants.ts`
- `tests/integration/t13-finance-ledger.test.ts`
- `tests/unit/finance-validation.test.ts`

### Modified (`18` existing files vs `b28fe86`)
- `next.config.ts` (`NO_STORE_PATHS` extended with `'/finance'` and `'/finance/:path*'` on top of PR #26 `PAGE_SECURITY_HEADERS`)
- `package.json` (`test:e2e` includes `playwright.t13.config.ts` and `test:e2e:t13`)
- `prisma/schema.prisma` (T13 finance models, 1:1 `MoneyLine.feeCharge`, `FeeAgreement.agreementDocument` `onDelete: Restrict`, constraints, indexes, `@default(now())` on `FeeAgreement.updatedAt` & `ReceiptSequence.updatedAt`, merged with PR #26 `document_tags_gin_idx`, `uploadAttempt`, and `communicationNotes`)
- `src/app/(app)/matters/[id]/page.tsx` (initial `MatterFinanceSummary` SSR load & `canReadFinance`/`canWriteFinance` props on top of PR #26 UUID validation)
- `src/app/(app)/parties/[id]/page.tsx` (SSR `canReadFinance` gate before rendering `/finance` access section on top of PR #26 UUID validation)
- `src/components/desktop-sidebar.tsx` (shows Finance navigation `/finance` only for allowed roles, excluding `MAINTAINER`, preserving PR #26 `<ConfirmModal>` logout)
- `src/components/matters/matter-detail-client.tsx` (Finance tab + `"إعادة المحاولة"` retry on SSR error + removal of `Future Modules Notice`, preserving PR #26 `<ConfirmModal>` / `print:hidden` / `aria-hidden` fixes)
- `src/components/parties/party-profile-client.tsx` (replaced stale notice with `canReadFinance`-gated `/finance` link card `data-testid="party-finance-link"`, preserving PR #26 `role="status"` / `<bdi dir="ltr">AES-256-GCM</bdi>` / `aria-hidden`)
- `src/components/tablet-drawer.tsx` (shows Finance navigation `/finance` only for allowed roles, excluding `MAINTAINER`, preserving PR #26 `<ConfirmModal>` logout & modal-stack handling)
- `src/lib/sanitize-return-to.ts` (`'/finance'` in `ALLOWED_EXACT_ROUTES`)
- `src/modules/documents/document-service.ts` (`protectedVersionWhere` includes `{ feeAgreements: { some: {} } }` alongside PR #26 hardened `authorizeDownload`)
- `src/modules/matters/matter-service.ts` (`assertNoClientFinancialObligations`, scoped `FOR UPDATE`, sequential `tx` awaits, `billingEnabled` clamp, and PR #26 `CLIENT`/`archivedAt`/`notes` hardening)
- `tests/helpers/matter-test-helper.ts` (`cleanupMatterFixtures` cleans conditional T13 finance rows safely and re-enables triggers sequentially, relying on PostgreSQL transactional DDL inside `prisma.$transaction(...)`)
- `tests/helpers/playwright-storage-teardown.ts` (tightened regex `/^lawoffice-t\d+-e2e-/`)
- `tests/helpers/t04-constants.ts` (aligned nav item helpers/assertions)
- `tests/integration/migration-upgrade.test.ts` (pins `20261126020000_t01_t12_audit_hardening` in `priorMigrations` and verifies all 10 T13 migrations / 32 total, `fee_agreement.updated_at` default, `1b-2b`/`1b-2c` `DRAFT` `money_line` bypass parity assertions, and trigger/check invariants)
- `tests/unit/audit-fixes.test.ts` (adds `/finance` + `/finance/:path*` `no-store` assertions and `financeError` `TransactionWriteConflict` `409` mapping alongside PR #26 unit regression checks)
- `tests/unit/sanitize-return-to.test.ts` (covers `'/finance'` & preserved query parameters)

## Acceptance Matrix (`T13-TC-01` .. `T13-TC-07` per `docs/tasks/T13.md`)

| TC ID | Acceptance Requirement (`docs/tasks/T13.md`) | Verified Test Cases & Coverage |
| --- | --- | --- |
| `T13-TC-01` | Draft fee agreement `15,000` EGP changes no balance; approve `6,000` + `9,000` creates balanced `1,500,000`-piastre obligation. | `tests/integration/t13-finance-ledger.test.ts` (`T13-TC-01..03`, `T13-P0-3-DB-GUARDS`, `T13-ARCHIVED-AND-ORDERING`) + `tests/e2e/t13-finance.spec.ts` (`T13-TC-01`, `T13-DRAFT-EDIT-AND-2CLIENT-EXCESS`) |
| `T13-TC-02` | Record `5,000` EGP fee collection toward matching charge -> `10,000` EGP remaining due, balanced `MoneyLine` rows, `PaymentAllocation`, sequential `Receipt`, audit entry, Arabic confirmation, updated statement. | `tests/integration/t13-finance-ledger.test.ts` + `tests/e2e/t13-finance.spec.ts` (`T13-TC-02`) |
| `T13-TC-03` | Retry with same `idempotencyKey` after committed post returns same transaction & receipt; same key with different payload rejects; reprint reuses same `receiptNumber` without new payment/number. | `tests/integration/t13-finance-ledger.test.ts` + `tests/e2e/t13-finance.spec.ts` (`T13-TC-03`, plus frozen draft/approve idempotent retry coverage) |
| `T13-TC-04` | Concurrent `4,000` collections on `5,000` remaining -> only 1 succeeds (`1,000` remaining, 1 receipt) via scoped `fee_charge` lock; concurrent draft edit vs approval resolves cleanly with `CONCURRENCY_CONFLICT` / `ALREADY_POSTED` and zero deadlocks. | `tests/integration/t13-finance-ledger.test.ts` (`T13-TC-04`, `T13-TC-04b`) |
| `T13-TC-05` | Negative checks: zero/negative/float amounts, unknown `.strict()` keys, missing/wrong-type fields, archived client approval/default-payer rejection, mismatched debtor/matter, unbalanced/empty `lines`, excess overpayment without implicit advance, `OFFICE_EXPENSE`, DB/HTTP `409` edit/delete rejection on posted ledger/approved/cancelled agreements/receipts. | `tests/unit/finance-validation.test.ts` (11 tests) + `tests/integration/t13-finance-ledger.test.ts` (`T13-TC-05`, `T13-P0-3-DB-GUARDS`, `T13-ARCHIVED-AND-ORDERING`) |
| `T13-TC-06` | Audit-log failure rolls back ledger, allocations, receipt, sequence & idempotency; unauthenticated/`MAINTAINER` requests receive `401`/`403`; Finance nav item hidden in desktop sidebar (`1440px`), `tablet-drawer` (`768px`), and `mobile-bottom-nav` (`390px`). | `tests/integration/t13-finance-ledger.test.ts` (`T13-TC-06`, HTTP `413` & `Sec-Fetch-Site` checks) + `tests/e2e/t13-finance.spec.ts` (`T13-TC-06`, `T13-AUTH-REDIRECT`) |
| `T13-TC-07` | UI verification: Arabic RTL matter Finance tab across `1440px`, `768px`, `390px`, `200%` text zoom, `Tab`/`Escape` focus management, `@media print` receipt view, standalone `/finance` workspace, and `/parties/[id]` `/finance` navigation link; zero client-document/storage leaks. | `tests/e2e/t13-finance.spec.ts` (`T13-TC-01..03`, `T13-TC-06` `@responsive`, `T13-TC-07` `@responsive @a11y`, `T13-DRAFT-EDIT-AND-2CLIENT-EXCESS`) |

## Verification Commands & Observed Results (Implementation SHA `f002590c924b6e153c4cff801ad3b17bd47ef609`)

All commands ran in `D:/Lawyer/work/t13-gemini` against the exact merged post-conflict-resolution tree committed as `f002590c924b6e153c4cff801ad3b17bd47ef609` (`origin/main` `b28fe86` + `PR #25`) with synthetic test data only:

1. `git diff --check` -> **exit `0`** (no whitespace or conflict-marker errors)
2. `npx prisma validate && npx prisma generate && npx prisma migrate deploy && npx prisma migrate status` -> **exit `0`** (`32 migrations found in prisma/migrations`, `Database schema is up to date!`)
3. `npm.cmd run lint` -> **exit `0`**
4. `npm.cmd run typecheck` -> **exit `0`**
5. `npm.cmd run test` -> **exit `0`**: **`24/24` files passed, `391/391` unit tests passed**
6. `npm.cmd run build` -> **exit `0`**: Next.js production build succeeded (`MANIFEST_ROUTES=67`, `33/33` static generation workers)
7. `npm.cmd run test:integration` -> **exit `0`**: **`40/40` files passed, `397/397` integration tests passed** (`679.28s`, full merged-tree run including `migration-upgrade.test.ts` `29/29` and `worker-process.test.ts`)
8. `npm.cmd run test:e2e` -> **exit `0`**: **`11/11` Playwright configs passed, `183/183` E2E tests passed** (full merged-tree run)
9. `Test-Path D:/Lawyer/work/t13-gemini/storage` -> **`False`** (zero leaked E2E storage directories)

## Manual Demo Steps and Observations

- Verified via Playwright runs (`playwright.t13.config.ts`) in Arabic RTL (`dir="rtl"`, Cairo date/time, `<bdi dir="ltr">` isolated numeric figures):
  - Created and edited a `DRAFT` fee agreement, exercised frozen draft reset and frozen approve idempotent retry under simulated network abort, verified inline frozen payment recovery survives `actionError` clear via `"تحديث الحسابات"`, and approved a split client agreement (`6,000` + `9,000` = `15,000` EGP).
  - Recorded a `5,000` EGP fee collection, verified remaining `10,000` EGP due, previewed/reprinted receipt with unchanged `receiptNumber`, and navigated via `party-finance-link` on `/parties/[id]` -> `/finance`.
  - Verified `MAINTAINER` sees no Finance nav link in desktop sidebar, tablet drawer (`768px`), or mobile bottom nav (`390px`) and receives HTTP `403`.

## Screenshots / Sample PDF Paths

- Automated Playwright runs capture screenshot attachments into ephemeral, gitignored `test-results/t13/` via `testInfo.attach` on `@responsive` / `@a11y` / print tests (`T13-TC-07`). No screenshots or real client PDFs are committed to Git.
- Sample PDF binary generation: `NOT RUN` (out of scope for T13; T13 delivers HTML/CSS `@media print` receipts inside the printable modal portal, while Playwright PDF binary export belongs to T16/later templates).

## Schema / Data Migrations

- `prisma/migrations/20261127000000_t13_balanced_ledger_fees_receipts/migration.sql` — Core T13 models, composite FKs, balanced ledger `DEFERRABLE` trigger, and immutability triggers.
- `prisma/migrations/20261127010000_t13_fee_agreement_status_guard/migration.sql` — Prevents mutating approved fee agreements and blocks non-`DRAFT` activation shortcuts.
- `prisma/migrations/20261128000000_t13_ledger_integrity_and_indexes/migration.sql` — `MoneyAccount`/`ReceiptSequence` immutability triggers, `BEFORE TRUNCATE` guards across all 8 finance tables, paired dimension check, cross-matter/client triggers, `1:1` `MoneyLine.feeCharge`, `ON DELETE RESTRICT` idempotency FK, and 6 hot query/FK indexes.
- `prisma/migrations/20261128010000_t13_ledger_allocation_agreement_guards/migration.sql` — `money_allocation` compatibility/bounds triggers (`BEFORE INSERT` + `DEFERRABLE INITIALLY DEFERRED`), `fee_charge`/`fee_agreement` deferred integrity (`SUM(charges) = total` & `APPROVED` binding), `money_transaction` `REVERSAL`/`REFUND` CHECKs + trigger, `receipt` `POSTED`/amount/`payment_method` trigger, `CANCELLED` + `APPROVED` full immutability + `ON DELETE RESTRICT` on `agreement_document_id`, and `DRAFT`-only editable `trg_money_line_immutable` (no `BEGIN;`/`COMMIT;`, `SET search_path = public, pg_catalog`).
- `prisma/migrations/20261128020000_t13_audit_hardening_followup/migration.sql` — Locks in `FOR SHARE` row locking in immutability/balance triggers, `approved_transaction_id` `POSTED`/`FEE_CHARGE` scope validation, `RELEASE` adjustment transaction validation, `CLIENT` role enforcement across all finance triggers + `trg_matter_party_finance_immutable`, `receipt` `kind`/`payment_method` checks, `money_line` `matter_id` parity, and non-blank actor/reason constraints.
- `prisma/migrations/20261128030000_t13_draft_tx_matter_parity/migration.sql` — `trg_money_transaction_matter_parity` (`BEFORE UPDATE OF "matter_id"` on `money_transaction`) rejecting matter-ID changes that diverge from existing non-null `money_line.matter_id` rows.
- `prisma/migrations/20261128040000_t13_after_update_parity_guards/migration.sql` — `AFTER UPDATE` parity triggers for `trg_money_transaction_matter_parity` and `trg_matter_party_finance_immutable`, plus `fc."amount_piastres" <> ml."amount_piastres"` check in `trg_assert_fee_agreement_charges`.
- `prisma/migrations/20261128050000_fee_agreement_updated_at_default/migration.sql` — Adds `DEFAULT CURRENT_TIMESTAMP` on `public."fee_agreement"."updated_at"`.
- `prisma/migrations/20261128060000_t13_fee_charge_deferred_parity/migration.sql` — Extends `trg_assert_fee_agreement_charges` deferred parity check to join `money_account` and verify `DEBIT` / `FEE_RECEIVABLE` / `matter_id` / `client_matter_party_id` against `fee_agreement` on `DRAFT`-mutated `money_line` rows.
- `prisma/migrations/20261128070000_t13_fee_charge_parity_lock_and_message/migration.sql` — Locks parent `fee_agreement` with `FOR SHARE` inside `trg_assert_fee_agreement_charges`, enforces full deferred parity `RAISE EXCEPTION` diagnostics (`DEBIT`/`FEE_RECEIVABLE`/`matter_id`/`client_matter_party_id`), and explicitly declares `RETURNS void` and `SECURITY INVOKER`.
- Migration upgrade path verified cleanly in `tests/integration/migration-upgrade.test.ts` (all `32` migrations from empty schema, including `20261126020000_t01_t12_audit_hardening` + all `10` T13 migrations/triggers/invariants and `1b-2b`/`1b-2c` `DRAFT` `money_line` bypass SQL guards).

## Security & Privacy Effects

- **Strict Validation & Origin/CSRF Guards** (`src/modules/finance/finance-types.ts`, `src/modules/finance/finance-http.ts`): All 8 Zod schemas enforce `.strict()` and Arabic error messages across all base primitives and `unrecognized_keys`; `verifyFinanceReadOrigin` / `verifyFinanceMutationOrigin` enforce same-origin + `Sec-Fetch-Site` (`same-origin` / `none`), `128 KB` body cap (`413`), `private, no-store`, `'X-Frame-Options': 'DENY'`, and strict CSP. `document-service.ts` / `document-http.ts` match PR #26's dynamic `'X-Frame-Options': isInline ? 'SAMEORIGIN' : 'DENY'` and emit `frame-ancestors 'none'` on `attachment` downloads so `/api/documents/:id/content` `attachment` responses remain framed-denied (`DENY`).
- **Authorization & Domain Guards**: Finance routes restrict access to `OWNER`, `LAWYER`, and `SECRETARY` (`MAINTAINER` denied `403`, unauthenticated `401`); `approveFeeAgreement` and `postTransaction` lock and reject archived `Party` rows; `saveFeeAgreementDraft` and `postTransaction` validate `matterId` scope before locking foreign `matter_party`/`fee_agreement` rows; `document-service.ts` (`protectedVersionWhere`) protects `feeAgreements`-linked documents; `matter-service.ts` blocks unlinking/demoting `CLIENT` parties with active financial obligations.
- **Audit & Remediation Traceability**: All implementation, pre-merge audits (`76708a5c`, `30e392b3`, `ecec126e`, `195b2706`, `dbdd3b17`), Ponytail remediation (`942f50c3`, `4a94b07d`, `2d2819f3`, `c3daa579`, `bdadd438`), prior read-only review (`96772ce6`, `3a3cc577`, `10919aef`, `7fdf9ff5`, `19911891`), exhaustive 5-agent audit (`a2cb8738`, `4129d235`, `a25dc3e6`, `8f19b23e`, `18454d64`) + native remediation (`7167fcb2`, `1803991f`, `beeb5f16`, `3aeb5f94`, `65a8a932` -> `712d432`), final pre-merge read-only review (`250fc5b0`, `bf649d9d`, `8b974f03`, `def9d0dd`, `e74578bf`) + Ponytail fixes (`f200eab8`, `f6abe684`, `c43ff6f0` -> `84bce78`), and `origin/main` (PR #26 `b28fe86`) merge conflict resolution (`5dba397b`, `d6879abc`, `868a9324`, `b5f36897`, `1acad166`) reconciled into `f002590c924b6e153c4cff801ad3b17bd47ef609` were completed through distinct native `invoke_subagent` sessions. An independent Codex review of `f002590c924b6e153c4cff801ad3b17bd47ef609` remains `NOT RUN`; PR #26 is already merged into `origin/main` (`b28fe86c06a9e6292bfc107a19ee10aee46ff16f`) and integrated cleanly here.

## Rollback / Recovery Notes

- Because PR #25 is unmerged and T13 tables hold no production client records, rollback before merge closes PR #25 and reverts branch `feature/t13-fees-collections`.
- Once T13 migrations are applied to an environment, preserve additive schema integrity or restore from coordinated PostgreSQL pre-upgrade dump/checkpoint rather than bypassing immutability/truncate triggers.

## Known Limitations / `NOT RUN` Checks

1. **Standalone `/finance` Responsive Matrix**: The `390px` / `768px` / `1440px` + `200%` zoom + `@media print` responsive E2E assertions (`T13-TC-06`, `T13-TC-07`) ran on the Matter Finance tab (`/matters/[id]`) and `MAINTAINER` sidebar/drawer/bottom-nav, while standalone `/finance` OWNER workflows ran at desktop `1440px` (`T13-TC-01..03`, `T13-AUTH-REDIRECT`, `T13-DRAFT-EDIT-AND-2CLIENT-EXCESS`). Both screens share `FinanceWorkspace`.
2. **Out-of-Scope / Later-Task Items (`NOT RUN`)**: Reimbursable expenses (`T14`), client advances & retainers (`T15a`), corrections/reversals/refunds (`T15b`), office billing-enabled gating (`T15c`), Playwright binary PDF rendering & ClamAV attachment scanning (`T16+`), and full production backup/restore drills (`T19`).
3. **GitHub Actions CI**: Triggered upon pushing this report-only attestation commit; final remote workflow status verified and reported with the submission update.
