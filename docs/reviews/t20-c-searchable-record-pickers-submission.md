# T20 Follow-up Task C — Searchable Record Pickers Submission

- **Task ID:** T20 follow-up (Task C — Reachable records beyond list caps: `LOGIC-001`, `FIN-001`, `LOGIC-002`, `TECH-006`, deadline source-document overflow)
- **Base commit / snapshot:** `8a783885006a4c889e064be1430a0aad9aab30b7` (`origin/main`)
- **Branch:** `fix/t20-searchable-record-pickers`
- **Upstream:** `origin/fix/t20-searchable-record-pickers` (set on initial push)
- **Checkpoint #1 SHA:** `1a75e1145de2977af8a2eb144c5bedab0c985a19`
- **Checkpoint #2 SHA (code & tests frozen before submission doc):** `d9a688bfda432156d8bdc241abad2d433f83688b`
- **Local HEAD / remotely verified pushed SHA / Draft PR URL:** recorded in the Draft PR body and final owner handoff after push and CI completion (this document is committed on top of Checkpoint #2).

## Changed files (31 code/test files + this submission report)

### New backend picker module & routes
- `src/modules/pickers/picker-types.ts`
- `src/modules/pickers/picker-http.ts`
- `src/modules/pickers/picker-queries.ts`
- `src/modules/pickers/picker-service.ts`
- `src/app/api/pickers/matters/route.ts`
- `src/app/api/pickers/parties/route.ts`
- `src/app/api/pickers/courts/route.ts`
- `src/app/api/pickers/receipts/route.ts`
- `src/app/api/pickers/documents/route.ts`

### Updated services & SSR pages
- `src/modules/productivity/productivity-service.ts` (`listSelectableMatters` only — `listAgenda` and `getTodayOverview` untouched)
- `src/modules/finance/finance-service.ts` (selector blocks around `computeMatterFinanceSummaryInternal` and `listFinanceOverview`, plus write-creation `AND "trashed_at" IS NULL` guards in `approveFeeAgreement`, `lockMatterAndClientAndParties`, `lockProceedingAndEvidence`, and `postMixedReceiptInternal` — accounting math, allocations, locks, reversals, and refunds untouched)
- `src/app/(app)/tasks/page.tsx`
- `src/app/(app)/deadlines/page.tsx`
- `src/app/(app)/finance/page.tsx`
- `src/app/(app)/reports/page.tsx`

### New reusable UI component & updated consumers
- `src/components/ui/searchable-record-picker-state.ts`
- `src/components/ui/searchable-record-picker.tsx`
- `src/components/productivity/tasks-view.tsx`
- `src/components/deadlines/deadline-draft-revalidation.ts`
- `src/components/deadlines/deadlines-view.tsx`
- `src/components/finance/finance-workspace.tsx`
- `src/components/finance/mixed-receipt-section.tsx`
- `src/components/finance/opening-balance-section.tsx`
- `src/components/finance/transaction-refund-dialog.tsx`
- `src/components/reports/reports-workspace.tsx`

### Task-specific tests (zero edits to `.github/**`, `playwright.*.config.ts`, `vitest.config.mjs`, `tests/helpers/**`, or existing E2E specs)
- `tests/unit/t20-c-record-pickers.test.ts`
- `tests/integration/t20-c-record-pickers.suite.ts`
- `tests/integration/t15c-distribution-statements.test.ts` (3-line EOF import + `registerT20CRecordPickersSuite()` hook; existing tests untouched)
- `tests/e2e/t09-t20-c-picker.spec.ts`
- `tests/e2e/t13-t20-c-finance-picker.spec.ts`
- `tests/e2e/t16-t20-c-reports-picker.spec.ts`

### Zero-CI-edit boundary note
`.github/scripts/ci-test-plan.test.mjs` hardcodes the 63-file integration inventory (`discovered.length === 63`, `unknownWeightFiles: []`, `totalEstimatedSeconds: 1022`, shard counts `30/33`). Because Task C forbids modifying `.github/**`, the isolated PostgreSQL integration suite lives in `tests/integration/t20-c-record-pickers.suite.ts` (with its own `createDedicatedTestDatabase()` and zero shared state) and is invoked via a 2-line registration hook in `tests/integration/t15c-distribution-statements.test.ts` (Integration Tests shard 2/2). Smallest follow-up interface if a standalone 64th `.test.ts` file is later preferred: add `'tests/integration/t20-c-record-pickers.test.ts'` to `INTEGRATION_BASELINE_WEIGHTS` in `.github/scripts/ci-test-plan.mjs` and update the hardcoded inventory assertions in `.github/scripts/ci-test-plan.test.mjs`.

## Skills loaded
- `.agents/skills/lawoffice-delivery/SKILL.md` — delivery boundaries, native subagent execution contract, sanitized submission
- `.agents/skills/lawoffice-testing/SKILL.md` — real PostgreSQL, independent literal monetary assertions, browser/responsive/a11y proof
- `.agents/skills/lawoffice-arabic-ui/SKILL.md` — Arabic RTL, `<bdi dir="ltr">`, semantic Diwan light/dark tokens, no confidential browser storage, 44px touch targets
- `.agents/skills/lawoffice-domain/SKILL.md` — Matter vs Proceeding distinction, matter-scoped roles, archive/trash visibility rules
- `.agents/skills/lawoffice-finance/SKILL.md` — separate fees, reimbursable expenses, and client advances; `bigint` piastres as strings; immutable ledger
- `.agents/skills/lawoffice-security-operations/SKILL.md` — authorization before DB access, existence non-leakage, `no-store`/same-origin headers, zero secrets

*Note:* This records instruction files read directly from the repository; it does not imply automatic UI activation.

## Slice routing decision
- Explicit Task C engineering assignment refines the default T20 pilot routing under `docs/AGENCY_AGENTS.md`:
  - **Lead implementer:** `agency-backend-architect` (picker types/HTTP/service, API routes, SSR pages, scoped `listSelectableMatters` and `finance-service.ts` eligibility selectors + write-creation `trashed_at IS NULL` guards).
  - **Implementation supports:** `agency-database-optimizer` (`src/modules/pickers/picker-queries.ts` bounded Prisma ORM helpers, singular `trashedAt: null`, `{ id: 'asc' }` tie-breakers, Arabic search normalization), `agency-frontend-developer` (`searchable-record-picker-state.ts`, `searchable-record-picker.tsx`, and 8 consumer views), `agency-test-automation-engineer` (6 task-specific test files).
  - **Independent read-only reviewers:** `agency-application-security-engineer`, `agency-accessibility-auditor`, `agency-reality-checker` (all inspected frozen Checkpoint #1 and re-reviewed frozen Checkpoint #2 without editing source).
- Max 3 active children maintained at all times. Zero schema changes, zero lockfile changes, zero CI/backup/scanner/auth/deployment/T21 changes.

## Agency Agent evidence

| Role / Profile | Native Conversation ID | Canonical Definition Path | Loaded Profile Path / Name / SHA-256 / Drift | Owned / Examined Paths | Inspected SHAs | Result & Evidence |
|---|---|---|---|---|---|---|
| Lead — `agency-backend-architect` | `c12918d1-41a7-4eca-84bb-a6cbda2adce9` | `.agents/agents/agency-backend-architect.md` | `.agents/skills/engineering-backend-architect/SKILL.md` / `agency-backend-architect` / `05a2fd1cbc4e1c05147b3574fe4cad69a08e851a72d43a4591427df6bd061aaf` / drift: none | `picker-types.ts`, `picker-http.ts`, `picker-service.ts`, 5 `/api/pickers/*` routes, `productivity-service.ts` (`listSelectableMatters`), `finance-service.ts` (selectors + 3 write-creation `trashed_at IS NULL` guards), SSR pages (`tasks`, `deadlines`, `finance`, `reports`) | Base `8a783885`, CP1 `1a75e114`, CP2 `d9a688bf` | Preflight + Phase 1A/1B + CP2 lead reconciliation complete (restored 200-cap legacy `listSelectableMatters` for `/documents`, strict `includeArchived` forwarding, context permission peek before param parsing, widened `Prisma.TransactionClient`, `/finance` SSR totals). |
| Support — `agency-database-optimizer` | `abf20739-43d9-420a-aab5-d8983b9d4ee9` | `.agents/agents/agency-database-optimizer.md` | `.agents/skills/engineering-database-optimizer/SKILL.md` / `agency-database-optimizer` / `bd5f5e6813c8931c1387689f6a4d6137e3385734d402f72bd0dfc4292f7ee068` / drift: none | `src/modules/pickers/picker-queries.ts` | Base `8a783885`, CP1 `1a75e114`, CP2 `d9a688bf` | Preflight flagged `visibleClient` singular-relation gap; Phase 1A created 14 bounded Prisma ORM helpers (zero raw SQL, zero N+1, `{ id: 'asc' }` tie-breakers, explicit `trashedAt: null`); CP2 honored `includeArchived` on direct resolvers and tightened `buildPartySearchClause` (`role: 'CLIENT'` + `archivedAt: null`). |
| Support — `agency-frontend-developer` | `98c6e2f-4ecb-40c1-ae67-cce54b351c88` | `.agents/agents/agency-frontend-developer.md` | `.agents/skills/engineering-frontend-developer/SKILL.md` / `agency-frontend-developer` / `69d473c132831e0861bbf3cc50bb933c1dc231d74872b08731c3b453d79925f0` / drift: none | `searchable-record-picker-state.ts`, `searchable-record-picker.tsx`, `tasks-view.tsx`, `deadlines-view.tsx`, `deadline-draft-revalidation.ts`, `finance-workspace.tsx`, `mixed-receipt-section.tsx`, `opening-balance-section.tsx`, `transaction-refund-dialog.tsx`, `reports-workspace.tsx` | Base `8a783885`, CP1 `1a75e114`, CP2 `d9a688bf` | Preflight caught deadline `sourceDocumentId` wipe & unfiltered `MixedReceiptSection` skip; Phase 1B implemented inline combobox + synchronized native `<select>` + unfiltered pay targets; CP2 resolved all a11y P1/P2 fixes, endpoint-reset stale clearing, finance `initialTotal` props, `onSelect` blocking return, `reports-workspace` `onAuthError`, and `bdi` isolation. |
| Support — `agency-test-automation-engineer` | `4cb66188-0ce8-4da0-98c9-61027ecf5c27` | `.agents/agents/agency-test-automation-engineer.md` | `.agents/skills/testing-test-automation-engineer/SKILL.md` / `agency-test-automation-engineer` / `af5a9b7ef8ecedf45988ae39ee169050b036037466a4d7fc4bf476fad847cab4` / drift: none | 6 test files (unit, integration suite + 3-line `t15c` hook, 3 E2E specs) | Base `8a783885`, CP1 `1a75e114`, CP2 `d9a688bf` | Preflight caught hardcoded 63-file `ci-test-plan.test.mjs`; Phase 1B built all 6 files with zero `test.skip()`; CP2 added real Prisma `$on('query')` SQL counter, `<= 65_536` byte wire checks, legacy 200-cap test, `includeArchived=false` checks, opponent-only search exclusion, exact domain error classes, cross-matter doc / `proceedingId` / `Host`+`Origin` 403 checks, 200% zoom, `outlineStyle`, and theme delta checks. |
| Reviewer — `agency-application-security-engineer` | `8a3a94ae-3a4a-4f52-b3bd-c66d483c3d38` | `.agents/agents/agency-application-security-engineer.md` | `.agents/skills/security-appsec-engineer/SKILL.md` / `agency-application-security-engineer` / `77c29a754e6c25b97f189c06d8459b02fd29f4d8de8602ca53740f4c92a1f259` / drift: none | Read-only security audit of picker module, routes, SSR pages, client picker, and diff | CP1 `1a75e114`, CP2 `d9a688bf` | CP1: `PASS` (0 P0/P1/P2, 4 P3). CP2: **`PASS`** (P3-1, P3-2, P3-4 resolved; P3-3 accepted/documented; 0 new findings). |
| Reviewer — `agency-accessibility-auditor` | `bf5673cd-8008-4c23-a0e4-03cbd8d4865c` | `.agents/agents/agency-accessibility-auditor.md` | `.agents/skills/testing-accessibility-auditor/SKILL.md` / `agency-accessibility-auditor` / `1b099d10cc4f82568ded01d9918cd63e24ad177702f5dc76b991e60e7eff71dd` / drift: none | Read-only accessibility audit of `searchable-record-picker*`, CSS tokens, Tailwind v4 output, and all 15 consumer call sites | CP1 `1a75e114`, CP2 `d9a688bf` | CP1: `NEEDS_FIX` (2 P1, 5 P2, 6 P3). CP2: **`PASS`** (static/code — 2/2 P1 and 5/5 P2 resolved, 0 new P0/P1/P2; WCAG conformance `NOT DETERMINED` without live browser/AT). |
| Reviewer — `agency-reality-checker` | `ecd78ad1-f7dc-471f-827f-e3d0e0fba84c` | `.agents/agents/agency-reality-checker.md` | `.agents/skills/testing-reality-checker/SKILL.md` / `agency-reality-checker` / `d6bc996bbf602b38b77641eff4cf74215a3f6644238321bca202a255dc4183d6` / drift: none | Read-only scope, evidence, and test-quality audit of full diff | CP1 `1a75e114`, CP2 `d9a688bf` | CP1: `NEEDS_FIX` (1 P1, 4 P2, P3 notes). CP2: **`PASS`** (static/code delta — 1/1 P1 and 4/4 P2 resolved, zero scope violations; PG/Playwright/build/recovery deferred to CI). |

## Behavior delivered
1. **Bounded server search, deterministic pagination & separate direct ID resolution (`src/modules/pickers/*`, `/api/pickers/*`):**
   - Replaces first-100/200 eligibility lists across productivity matters (`tasks`, `deadlines`), finance matters & parties (`finance`, `mixed-receipt`, `opening-balance`, `refund-dialog`, `statement-party`), reports (`matters`, `courts`, `parties`, `receipts`), and deadline source documents (`deadlines`).
   - Enforces `DEFAULT_PICKER_LIMIT = 25`, `MAX_PICKER_LIMIT = 50`, `MAX_PICKER_PAGE = 1000`, `MAX_PICKER_QUERY_LEN = 120`, strict Zod `.strict()` query parsing, duplicate-parameter rejection, `id` mutual exclusion with `q`/`page`, and non-nullable sort columns with `{ id: 'asc' }` tie-breakers (no gaps/duplicates, no clamping on out-of-range pages).
   - Enforces permissions BEFORE any DB query (`READ_CLIENT_DATA`, plus `READ_FINANCE` / `EXPORT_DATA` / `READ_DOCUMENTS` per context); uniform `200 { success: true, data: { item: null } }` for missing/trashed/archived/ineligible IDs; same-origin/Host/Origin checks and `Cache-Control: private, no-store, no-cache, must-revalidate`, `Pragma: no-cache`, `Vary: Cookie`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'`.
   - Uses Arabic normalization (`@/lib/normalization`) for Alef/Taa Marbuta/Alif Maqsura/tashkeel/tatweel/Eastern digits, docket `num/year` slash pairs, file codes, paper codes, court names, and receipt numbers without mutating stored values.
   - Keeps explicit `trashedAt: null` on singular recoverable relations (`visibleClient` only auto-filters root/collection relations) and preserves immutable posted receipts in receipt search.
   - Preserves backwards-compatible 200-item `listSelectableMatters(actor)` default for unmigrated `/documents` callers while allowing bounded search/pagination/`matterId` resolution.
   - Hardens write-creation raw-SQL locks in `finance-service.ts` (`approveFeeAgreement`, `lockMatterAndClientAndParties`, `lockProceedingAndEvidence`, `postMixedReceiptInternal`) with `AND "trashed_at" IS NULL`.
2. **Accessible Arabic RTL inline combobox (`src/components/ui/searchable-record-picker.tsx`):**
   - Retains visible synchronized native `<select id=... data-testid=...>` for 100% backward compatibility with existing E2E specs and screen-reader familiarity.
   - Renders inline (zero body portals) inside `AccessibleDialog` with `AbortController` + monotonic sequence guards against out-of-order responses, in-memory `resolvedById` pinning (zero `localStorage`/`IndexedDB`/`sessionStorage`), persistent polite `role="status"` announcements, `role="alert"` error/retry preserving selection, `Escape` capture isolation (closes only picker panel, not parent dialog), `Enter` preventing premature form submit, `var(--pine)` high-contrast dark/light tokens, explicit `focus-visible:outline-solid focus-visible:outline-[3px]`, `<bdi dir="ltr">` isolation, and `>= 44px` touch targets.
   - Closes unfiltered `/finance` pay-target & `MixedReceiptSection` target-loading gaps for matters outside initial `LIMIT 200`, prevents silent wiping of searched deadline `sourceDocumentId` past doc #100, and wires real SSR totals across `/tasks`, `/deadlines`, `/finance`, and `/reports`.

## Requirements and acceptance IDs covered
- `LOGIC-001`: Active matters beyond 200 reachable via search/pagination/direct URL on `/tasks` and `/deadlines`.
- `FIN-001`: Active client-matters and parties beyond 100 reachable for payment, opening balance, mixed receipt, refund payee, and consolidated statements on `/finance`.
- `LOGIC-002`: Matters, courts, clients, and receipts beyond 100/50 reachable on `/reports` (including 150th client).
- `TECH-006`: Regression unit, isolated PostgreSQL integration (260 matters/parties, 99/100/101 & 199/200/201 boundaries, 110 courts/docs, 60 receipts, real SQL query counts & wire byte sizes, zero ledger writes, role-change write-time rejections), and Playwright E2E coverage (`t09`, `t13`, `t16`).
- Deadline source-document overflow: Ready documents beyond 100 searchable/selectable and directly resolvable without false `(مؤرشف)` labeling.

## Commands actually run locally (at Checkpoint #2 `d9a688bfda432156d8bdc241abad2d433f83688b`)
Synthetic CI env vars set for unit tests (`NODE_ENV=test`, synthetic `DATABASE_URL`, `TEST_DATABASE_URL`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `PARTY_IDENTITY_ENCRYPTION_KEY`, `PARTY_IDENTITY_KEY_ID`). No Docker, local DB, or `Local\DiwanT20HeavyChecks` touched.
- `node --test .github/scripts/*.test.mjs` — exit `0` (`35` passed, `1` skipped OS symlink policy, `0` failed)
- `node .github/scripts/ci-test-plan.mjs verify-integration-equivalence --total=2` — exit `0` (`discoveredCount: 63`, `unknownWeightFiles: []`, `totalEstimatedSeconds: 1022`, `balanceRatio: 1`)
- `node .github/scripts/ci-test-plan.mjs verify-e2e-static` — exit `0` (`shardCount: 9`, `suiteCount: 19`)
- `npm.cmd run lint` — exit `0` (`0` errors, `5` pre-existing warnings in unrelated files)
- `npm.cmd run typecheck` — exit `0`
- `node node_modules/vitest/vitest.mjs run --pool=forks --maxWorkers=1 tests/unit` — initial batch `73/75` files passed (`1,060` passed, `0` assertion failures; `2` unrelated CPU-load timeouts: `security-audit-ops-scripts.test.ts` and `t18-round5-regressions.test.ts`); immediate single rerun of those `2` files passed `13/13` (exit `0`) -> `75/75` unit files green overall
- `git diff --check` — exit `0`
- One coordinator fix applied between early lint and CP1: removed redundant `payTargetsLoadedRef` in `src/components/finance/finance-workspace.tsx` to resolve `react-hooks/refs`.

## Deferred baseline gaps & non-blocking residual notes (NOT edited in Task C)
- `src/modules/finance/finance-service.ts`: `postRefundInternal` raw SQL locks (~L9042, L9092, L9412) and `reverseTransaction` (~L8326) omit `AND "trashed_at" IS NULL`.
- `src/modules/productivity/productivity-service.ts`: `createTask` does not re-verify `hearingRef` inside lock after `lockTaskParents`.
- `src/app/(app)/documents/page.tsx`: retains legacy 200-cap `listSelectableMatters(actor)` until a dedicated `/documents` searchable-picker slice.
- Minor non-blocking P3 notes from reviewers: `finance-workspace` confirmation-modal rAF focus timing when `onSelect` returns `false` (`P3-N1`); `finance-matter-filter` `initialMattersTotal` comes from `finance_write` count; pre-existing light-mode border contrast tokens (`#E1E5DF`/`#C3D1D7`/`#b6c7bf`); residual `role="alert"` on 3 pre-existing field error `<p>` elements (`aria-describedby` already wired); `buildPickerResolveUrl` explicit `includeArchived: false` override when endpoint already carries `includeArchived=true`; `t09-t20-c-picker.spec.ts` `expectKeyboardFocusVisible` fallback.

## Known limitations / NOT RUN locally (deferred to GitHub CI / manual testing)
- Real PostgreSQL integration suite (`tests/integration/t15c-distribution-statements.test.ts` incl. `registerT20CRecordPickersSuite()`): **`NOT RUN` locally** (runs in GitHub CI `Integration Tests (2/2)`).
- Playwright E2E specs (`t09-t20-c-picker.spec.ts`, `t13-t20-c-finance-picker.spec.ts`, `t16-t20-c-reports-picker.spec.ts`), rendered dark/light screenshots, `390/768/1440` + `200%` text zoom: **`NOT RUN` locally** (run in GitHub CI E2E matrix).
- Production `next build`, release verify (`linux/amd64`, `linux/arm64`), and T19/T20 synthetic recovery drills: **`NOT RUN` locally** (run in GitHub CI).
- Manual screen-reader testing (NVDA/VoiceOver/JAWS), Windows High Contrast (`forced-colors`), automated axe-core scan, and real lawyer pilot observation: **`NOT RUN`**.

## Security, privacy, migrations, rollback & unresolved decisions
- **Security/privacy effects:** Minimal DTO projections only (zero national IDs, passports, ciphertexts, emails, addresses, notes, raw phones, or storage keys); zero persistent browser storage; `no-store` + same-origin read guards + permission checks before any DB access. Synthetic test data only.
- **Schema/data migrations:** None (`prisma/` untouched).
- **Rollback / recovery notes:** Pure application/UI/test revert; reverting the branch restores prior selectors cleanly with no DB migration rollback required.
- **Unresolved decisions / governance:** No merge, auto-merge, deployment, real-data access, or T21 started. PR remains Draft pending CI verification and explicit project owner review/merge authorization.
