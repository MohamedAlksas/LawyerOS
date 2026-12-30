# T20 UX-A Submission — Reliable Hearing Scheduling and Inline Party Creation

- **Task ID:** DIWAN 2.3 | T20 usability follow-up | Swarm A | v1.0
- **Base commit (`origin/main`):** `1c800777756ea661f8519f27475da68b385ca47b` (`feat(documents): Ricoh scanner capture and private multi-page matter attachments (#49)`)
- **Branch / upstream / PR URL:** `fix/t20-ux-forms` / `origin/fix/t20-ux-forms` / https://github.com/MohamedAlksas/LawyerOS/pull/54 (Draft; `autoMergeRequest: null`; never auto-merged)
- **Implementation checkpoint progression:**
  - `b26260d36773f9ca0dfbb8a8715856c02205da66` — Checkpoint 1 (19 scoped code/test files; Round 1 QA + A11y reviewed)
  - `7443fc0d01a0b4ee87e70a477138c2bbb9ac625d` — Checkpoint 2 (reconciled all 7 P2 findings `QA-A-01..04`, `A11Y-01..03` + `QA-A-05`, `A11Y-08`; Round 2 code-level pass; 13/14 CI jobs green, caught `A2-GREEN-13` strict-mode selector)
  - `c3b471e17b4cd41cd127b8fdc26362461d3935c1` — Checkpoint 3 (fixed `A2-GREEN-13` 740px breakpoint selector; local `t08-ux-a` 16/16 + CI `t08` 27/27; caught real Radix `Escape` race in `A3-GREEN-8` on CI and `FocusScope` cleanup race in `A3-GREEN-5` locally)
  - `9fbad2e536b02537e294f86a787e794cd4ecbf76` — Checkpoint 4 (fixed both Radix UI races + removed unused `prisma` lint warning; **15/15 CI jobs `SUCCESS`**, final QA + A11y **`PASS (no P0/P1/P2)`**, local `lint=0`, `typecheck=0`, `build=0`, `t06-ux-a` `14/14`, `ops:drill:t19` `exit 0`)
- **Final submission commit / CI verification:** Live final `HEAD`, pushed SHA, synthetic merge parents, and all 16 expected GitHub Actions job URLs/attempts (`15 CI + 1 validate-planning`) are recorded in PR #54's body to avoid post-green evidence-only commits.
- **Note on T20 pilot:** This PR covers only the scoped UX-A usability corrections. Genuine pilot observation and lawyer sign-off remain separate under `docs/tasks/T20.md`.

### Owner-requested copy follow-up to 1d3462e

The owner authorized Codex to make and self-review this correction without subagents on PR #54. The earlier independent reviews cover their recorded checkpoints only. The frontend scope is limited to Arabic recovery and privacy copy in `src/components/parties/inline-party-create-dialog.tsx`, related behavioral assertions in `tests/e2e/t06-ux-a-inline-party.spec.ts` and this note. Project guidance read from `.agents/skills/{lawoffice-arabic-ui,lawoffice-testing,lawoffice-domain,lawoffice-security-operations,lawoffice-delivery}/SKILL.md`.

Acceptance includes understandable retry actions after a lost response or expired session, explicit duplicate risk on close or restart, and unchanged payload replay and single-record checks. No changes to persistence, authentication or retry semantics. Use the checks for the current PR head for this follow-up. The local results below refer to earlier checkpoints.

---

## Changed Files (19 code/test files + this submission report)

### Modified (12)
- `src/components/accessible-dialog.tsx`
- `src/components/confirm-modal.tsx`
- `src/components/hearings/cancel-hearing-modal.tsx`
- `src/components/hearings/hearing-list.tsx`
- `src/components/hearings/hearing-recovery.ts`
- `src/components/hearings/reschedule-hearing-modal.tsx`
- `src/components/hearings/schedule-hearing-modal.tsx`
- `src/components/matters/matter-detail-client.tsx`
- `src/components/matters/matter-form.tsx`
- `src/components/navigation-guard.tsx`
- `src/components/productivity/productivity-ui-types.ts`
- `src/modules/scheduling/hearing-actions.ts`

### Created (8)
- `src/app/api/scheduling/hearings/route.ts`
- `src/components/draft-guard.ts`
- `src/components/parties/inline-party-create-dialog.tsx`
- `src/components/parties/party-form-validation.ts`
- `tests/e2e/t06-ux-a-inline-party.spec.ts`
- `tests/e2e/t08-ux-a-hearing-scheduling.spec.ts`
- `tests/unit/t20-ux-forms-lifecycle.test.ts`
- `docs/reviews/t20-ux-forms-submission.md` (this file)

Unchanged by design: `package.json`, `package-lock.json`, `prisma/schema.prisma`, `prisma/migrations/**`, `src/app/globals.css`, `src/components/parties/party-form.tsx`, `.agents/**`.

---

## Skills Loaded & Tooling Availability

All project-local skills were read from `D:\Diwan-T20-UX-A` (matching `D:\Lawyer` source hashes with zero drift):

| Skill path | SHA-256 | Application to Swarm A |
|---|---|---|
| `.agents/skills/lawoffice-delivery/SKILL.md` | `cef6dc7388742f2cf7daf83dc7fbb90bfe2ff84ca03e2da5f26c7bb6e2be1ccb` | Single-task isolation, native child execution contract, isolated processes/ports, submission protocol |
| `.agents/skills/lawoffice-arabic-ui/SKILL.md` | `d5c2b85b93b2cb4a573ee18467bd08e056e5806e1a796788124eb26272a64c00` | Arabic RTL (`dir="rtl"`, `lang="ar-EG"`), `<bdi>` mixed-direction handling, Diwan tokens, `44×44` touch targets, `200%` text zoom, in-memory-only drafts |
| `.agents/skills/lawoffice-testing/SKILL.md` | `bdccb867a132ae51479723323c02b45f154e92509330cd6d7936203350f59a40` | Genuine red-phase reproductions, real PostgreSQL DB assertions, race/retry/auth journeys, honest `NOT RUN` disclosure |
| `.agents/skills/lawoffice-domain/SKILL.md` | `fac9033fdaef2c4f8c2935a9d03be12044dfee888b88e38b859a035cba3ef230` | Matter vs Proceeding distinction, matter-scoped party roles, `hearingTime: null` when unspecified, `savePartySchema` duplicate review |
| `.agents/skills/lawoffice-security-operations/SKILL.md` | `f18dad8619d92e3b972aa61cb09b483d1064f5250323b55435b5a7e3670b44ce` | `READ_CLIENT_DATA`, `PRIVATE_NO_STORE_HEADERS`, `MAINTAINER` 403, no confidential browser storage, blanked identity number in drafts, isolated Docker/ports |

- **Missing / local capabilities:**
  - `pwsh` (PowerShell 7+) is **absent on PATH** locally (`PWSH=ABSENT_ON_PATH`); Windows PowerShell 5.1 only. Planning validator `.ps1` scripts requiring PowerShell 7 are `NOT RUN` locally and verified via GitHub Actions `validate-planning`.
  - `context7` MCP is not configured in this session; installed **Next.js `16.4.6`** documentation under `node_modules/next/dist/docs/` (`07-mutating-data.md`, `09-revalidating.md`) was read directly before framework edits.
  - Saved matching `.agents/skills/` profiles were reused directly per Skillpedia rule #4.
  - Model inheritance: definitions use `model: inherit` (canonical `invoke_subagent` types succeeded directly without needing `define_subagent` registration aliases).

---

## Slice Routing Decision (`docs/AGENCY_AGENTS.md`)

Explicit Swarm A specialty refinement under `docs/AGENCY_AGENTS.md` (T20 pilot observation lead retains genuine pilot evidence only):
- **Lead (`agency-frontend-developer`):** Owns route/draft lifecycle guards, dialog focus/Escape layering, hearing modals/list reconciliation, `GET /api/scheduling/hearings` route integration, inline party dialog + callers, and regression tests (`t20-ux-forms-lifecycle.test.ts`, `t08-ux-a-hearing-scheduling.spec.ts`, `t06-ux-a-inline-party.spec.ts`).
- **Support QA (`agency-test-automation-engineer`):** Read-only review of PostgreSQL DB effects, idempotency, retry payloads, browser races, authorization headers, test discovery, and assertion rigor across frozen SHAs.
- **Support Accessibility (`agency-accessibility-auditor`):** Read-only review of layered dialogs, Escape stacking, validation focus/announcements, RTL/`<bdi>`, `390/768/1440px` + `200%` text zoom screenshots, and honest assistive-tech limits.

---

## Agency Agent Evidence

All three children ran in distinct native Antigravity sessions using canonical `.agents/agents/` definitions (`model: inherit`), zero profile drift against `docs/AGENCY_AGENT_ROUTING.json`:

| Role / Profile | Native Conversation ID | Definition Path & SHA-256 | Loaded Profile Path / Name / SHA-256 | Owned / Examined Paths | Inspected SHAs | Result & Reconciliation |
|---|---|---|---|---|---|---|
| Lead / `agency-frontend-developer` | `721071d1-e7ac-4d85-9b54-a9d188bf34d3` | `.agents/agents/agency-frontend-developer.md` (`c711d1f92c1f72555ab31e891dda47d84d1de7b4494ac186d0d27d93898acd63`) | `.agents/skills/engineering-frontend-developer/SKILL.md` (`69d473c132831e0861bbf3cc50bb933c1dc231d74872b08731c3b453d79925f0`, drift: none) | All 19 Swarm A code/test files listed above | `1c800777` -> `b26260d` -> `7443fc0` -> `c3b471e` -> `9fbad2e` | Implemented A1/A2/A3 fixes; reconciled all 7 Round 1 P2 findings (`QA-A-01..04`, `A11Y-01..03`) + `QA-A-05` + `A11Y-08`, fixed `A2-GREEN-13` `vp.width < 740`, fixed Radix Escape (`confirm-modal.tsx`) & `FocusScope` (`matter-form.tsx`, `matter-detail-client.tsx`) races, removed unused `prisma` warning |
| Support QA / `agency-test-automation-engineer` | `4c02a814-9469-4731-98fd-e3884d51a782` | `.agents/agents/agency-test-automation-engineer.md` (`bf299d591248367363c1a5ec348233b8ab8eac3516ce2f77cbfe137c3ed041d6`) | `.agents/skills/testing-test-automation-engineer/SKILL.md` (`af5a9b7ef8ecedf45988ae39ee169050b036037466a4d7fc4bf476fad847cab4`, drift: none) | Read-only across all 19 Swarm A files, `hearing-service.ts`, `matter-detail-read-service.ts`, `vitest.config.mjs`, `playwright.t06/t08.config.ts` | Round 1: `b26260d`; Round 2: `7443fc0`; Final delta: `9fbad2e` | Round 1: `REWORK REQUIRED` (`QA-A-01..04` P2, `QA-A-05..06` P3). Round 2: `QA-A-01..05` **CLOSED**, `PASS (code-level)`. Final CP4 (`9fbad2e` + coordinator-observed local/CI exits): **`PASS (no P0/P1/P2)`** (non-blocking P3 `QA-A-06` & coverage notes retained below). Note: QA child ran zero builds/tests directly |
| Support A11y / `agency-accessibility-auditor` | `bab2698f-41af-4374-bdfb-348d284b0260` | `.agents/agents/agency-accessibility-auditor.md` (`da159b4f7bff893db55a5df36577b6141ecf3812ffcd4c13d0669d72c252e8e7`) | `.agents/skills/testing-accessibility-auditor/SKILL.md` (`1b099d10cc4f82568ded01d9918cd63e24ad177702f5dc76b991e60e7eff71dd`, drift: none) | Read-only across dialog/form/modal UI components + refreshed `work/evidence/ux-a-*.png` screenshots | Round 1: `b26260d`; Round 2: `7443fc0`; Final delta + 9 refreshed PNGs: `9fbad2e` | Round 1: `REWORK REQUIRED` (`A11Y-01..03` P2, `A11Y-04..09` P3). Round 2: `A11Y-01..03`, `A11Y-08` **CLOSED** (code/math). Final CP4 (`9fbad2e` + 9 refreshed `c3b471e` PNGs, zero visual diff in `9fbad2e`): **`PASS (no P0/P1/P2)`** (non-blocking P3 `A11Y-04..07`, `A11Y-09..13` + assistive-tech `NOT RUN` retained below) |

### Residual Non-Blocking P3 / Backlog Notes
- **`QA-A-06` (P3):** `GET /api/scheduling/hearings?proceedingId=<missing-valid-uuid>` returns `200 []` instead of `404` (inconsistent with `?matterId=<missing-valid-uuid>`).
- **Focus sequence note (P3):** `inlineClientFocusSeq` (`matter-form.tsx:270`) and `inlinePartyFocusSeq` (`matter-detail-client.tsx:1123`) stay `> 0` after firing; optional `e.repeat` guard on `confirm-modal.tsx:114`.
- **Test-depth notes:** `A3-GREEN-3..9` do not exercise `needsIdentityReentry` retry; `A2-GREEN-12` omits duplicate query param, untrusted `Origin` 403, and nonexistent UUID 404; `A3-GREEN-12` omits `prisma.party.count` for `frozenName`; `t08-ux-a:665,849` omits `try/finally` around `fulfilledDeferred.resolve()`.
- **Accessibility polish (`A11Y-04..07`, `A11Y-09..12`):** Error-summary jump links, pre-existing `<bdi>` around full `proceedingLabel` in `matter-detail-client.tsx:3077,3367`, pre-existing `add-party-panel` focus/Escape polish, `DiwanToast` z-index/auto-dismiss carry-over, `ConfirmModal` wording `إغلاق ومراجعة الدليل` (could clarify "close now and check directory in a new tab"), whitespace-only `defaultCircuit="   "` guard, and scroll-hint shadow on `max-h-[90vh]` modals at `200%` zoom.

---

## Behavior Delivered & Acceptance Matrix

### Confirmed Root Cause (A1)
`ScheduleHearingModal`, `CancelHearingModal`, and `RescheduleHearingModal` hardcoded `/matters/${matterId}/proceedings/${proceedingId}` as the `useFormDraft` pathname; when mounted on `/matters/${matterId}`, `draft.isCurrent()` returned `false` *after* the server write succeeded and *after* `draft.clear()` wiped `pending.current`, silently bypassing `onSuccess`/`onClose` and leaving a duplicate-submission risk. `ScheduleHearingModal` also omitted `proceedingId` from its draft key, colliding across proceedings on the same matter.

### Red-Phase Reproductions on Unmodified Base (`1c800777`, `task-162`)
- **`A1-RED-1`:** `/matters/{matterId}` persisted 1 hearing (`hearingTime: null`) in PostgreSQL while `getByRole('dialog')` stayed `visible`.
- **`A1-RED-2`:** `/matters/{matterId}?tab=hearings&create=1` multi-proceeding chooser persisted 1 hearing on `proc1` (`0` on `proc2`), closed chooser, yet left `ScheduleHearingModal` `visible`.
- **`A1-RED-3`:** `/matters/{matterId}/proceedings/{proceedingId}` persisted 1 hearing and closed dialog, yet `diwan-toast` stayed `""`.
- **`A3-RED-1`:** `/matters/new` rendered `a[href="/parties/new"][target="_blank"]` (count `1`, expected `0`).
- **`A3-RED-2`:** `/matters/{matterId}` Parties tab lacked `open-inline-create-matter-party-button`.

### Green-Phase Acceptance Coverage (`9fbad2e`)
| Requirement | Delivered Behavior | Verification |
|---|---|---|
| **A1 / A2 — Draft guard & scope** | `useFormDraft` accepts `{ activePathname?, instanceToken? }` + `key`, `captureGuard()`, `isGuardCurrent()`, `clearIfMatch()`; `hearingScheduleDraftScope` & `hearingActionDraftScope` isolate actor + matter + proceeding + action + context; `draft-guard.ts` prevents stale responses from closing a newly opened dialog, clearing another draft, or stealing focus | `t20-ux-forms-lifecycle.test.ts` (9/9); `A2-GREEN-7`, `A2-GREEN-10`, `A2-GREEN-14` |
| **A2 — Close, toast, refresh & retry** | Closes once via `closedOnceRef`; announces «تمت جدولة الجلسة بنجاح» in post-close `rAF` outside Radix `hideOthers`; reconciles `matterHearings`/`hearings` with `reconcileHearingsWithMutations` + `mutationSeqRef` + `refreshGenRef` (stale `router.refresh()` & GET cannot revert fresher rows; reschedule marks superseded row `RESCHEDULED` optimistically); preserves tab/scroll/query intent & keeps chooser closed; `GET /api/scheduling/hearings` failure offers retry without resubmitting POST | `A1-RED-1..3`, `A2-GREEN-5`, `A2-GREEN-11`, `A2-GREEN-12` |
| **A2 — Double-submit, validation, uncertain & session recovery** | Busy lock (`aria-busy`), focused `role="alert"` summary (`tabIndex={-1}`), `aria-invalid`/`aria-describedby` field errors, `hearingTime: null` when unspecified, byte-identical payload + idempotency key preserved in private memory only (zero `localStorage`/`sessionStorage`/`indexedDB`), `auditEvent`/`jobRun`/`idempotencyRecord` DB integrity asserted | `A2-GREEN-4`, `A2-GREEN-6`, `A2-GREEN-8`, `A2-GREEN-9` |
| **A3 — Inline party creation** | Replaced `target="_blank" href="/parties/new"` in `matter-form.tsx` and added inline creation for `CLIENT`/`OPPONENT`/`OTHER` in `matter-detail-client.tsx` Parties tab without auto-linking; `InlinePartyCreateDialog` (`layerLevel={1}`, `useId()`, outside parent `<form>`, zero nested `<form>`) reuses `savePartySchema` (no invented `overrideReason` field — exact `.strict()` contract honored) + duplicate review (select existing w/ 0 writes vs confirm distinct); search errors distinct from empty state; `inlinePartyDraftScope` isolates per `matterId`; blanked `identity.number` in memory drafts; honest `ConfirmModal` copy for discard/reset when `pending !== null`; directory-persistence note; standalone `/parties/new` & `/parties/[id]/edit` preserved | `A3-GREEN-1..12` (14/14 locally on `9fbad2e`, incl. `A3-GREEN-5` FocusScope fix, `A3-GREEN-8` `window`-capture Escape fix, `A3-GREEN-9` DB/idempotency integrity, `A3-GREEN-12` SPA cross-matter isolation) |
| **RTL / Zoom / Responsive / Touch** | `dir="rtl"`, `lang="ar-EG"`, `<bdi>` circuit isolation keeping `دائرة` in RTL with deduplicated prefix, container-query field pairs (`@[26rem]:grid-cols-2` / `@[28rem]:grid-cols-2`) stacking cleanly at `768px` @ `200%` zoom, full-width description under header row at `390px` @ `200%` zoom, `>=44×44` touch targets, zero horizontal overflow | `A2-GREEN-13` (3/3 viewports), `A3-GREEN-11` (3/3 viewports), 12 refreshed PNGs |

---

## Local Verification Results (Strictly Separate From CI)

Environment: `D:\Diwan-T20-UX-A`, isolated `diwan-t20-ux-a-postgres` (`postgres:16.8-alpine`, `tmpfs`, loopback `127.0.0.1:15543`), synthetic `.env.test` (never committed), `Local\DiwanT20HeavyChecks` FIFO mutex, `NODE_OPTIONS=--max-old-space-size=2048` on production builds.

| Run / Task | SHA | Command | Exit | Totals / Key Output | Duration |
|---|---|---|---|---|---|
| `task-514` (`ux-a-cp4-verify`) | `9fbad2e` | `npm.cmd run lint` | `0` | `0` errors, `4` pre-existing unrelated warnings (`0` Swarm A warnings) | — |
| `task-514` | `9fbad2e` | `npm.cmd run typecheck` | `0` | Clean | — |
| `task-514` | `9fbad2e` | `npm.cmd run build` (`NODE_ENV=production`) | `0` | `.next/BUILD_ID = r07RFx7fGEkv63K5Yi05I`, `release-identity.json` written | `576s` total batch |
| `task-514` | `9fbad2e` | `node node_modules\@playwright\test\cli.js test --config=playwright.t06.config.ts t06-ux-a-inline-party.spec.ts` (`PLAYWRIGHT_PORT=15606`) | `0` | **`14/14` passed** (incl. `A3-GREEN-5`, `A3-GREEN-8`, `A3-GREEN-9`, `A3-GREEN-11` ×3, `A3-GREEN-12`) | `4.7m` |
| `task-540` | `9fbad2e` | `node --test .github/scripts/ci-images.test.mjs` | `0` | `3/3` passed, `0` skipped | `0.25s` |
| `task-540` | `9fbad2e` | `bash .github/scripts/test-ci-images.sh` | `0` | `Image fallback tests passed` | — |
| `task-540` | `9fbad2e` | `git diff --exit-code -- .agents/agents docs/tasks docs/PROMPTS.md outputs/LawOffice-OS-Master-Plan.md outputs/LawOffice-OS-Gemini-Prompts.md outputs/LawOffice-OS-Antigravity-T01.md outputs/LawOffice-OS-Start-Here.md` | `0` | Clean | — |
| `task-538` (`ux-a-ops-t19-t18`) | `9fbad2e` | `npm.cmd run ops:drill:t19` (isolated disposable Docker stack) | `0` | `ok: true`, `drillIntegrityOk: true`, `drillId: drill-20261230T193311Z-0dace4`, `backupMarkerUnchangedAfterRestore: true`, `firstMissingConfirmedAbsent: true`, `55` migrations, `rpoGapSeconds: 25` (`<=86400`), `rtoDurationSeconds: 76` (`<=14400`), `appLoginVerified`/`recoveryCodeVerified`/`oldSessionRejectedVerified`/`pdfAndFinanceVerified`/`jobsBlockedVerified` all `true` | `150s` |
| `task-538` | `9fbad2e` | `npm.cmd run ops:verify:t18 -- --platform=linux/amd64` (`PRIOR_RELEASE_BASELINE=ops/release-baselines/t18-r1-6aa090e/manifest.json`) | `1` | **Local Docker Desktop BuildKit transient EOF** at step `#13 [builder 1/6] COPY --from=deps /app/node_modules ./node_modules` (`Unavailable: error reading from server: EOF`) after completing `#10`/`#11`/`#12`. Not re-run locally per owner-approved streamlined finalization; verified green natively in CI `Release Verify (linux/amd64)` | `266s` |
| `task-454` (prior `c3b471e`) | `c3b471e` | `node node_modules\@playwright\test\cli.js test --config=playwright.t08.config.ts t08-ux-a-hearing-scheduling.spec.ts` (`PLAYWRIGHT_PORT=15608`) | `0` | **`16/16` passed** (delta to `9fbad2e` is unused `prisma` var removal only); refreshed all 12 PNGs under `work/evidence/` | `5.0m` |
| `task-407` / `task-454` (prior `7443fc0`/`c3b471e`) | `7443fc0` / `c3b471e` | `npm.cmd test` + isolated rerun `npx.cmd vitest run tests/unit/t18-round5-regressions.test.ts --testTimeout=180000` | `1` / `0` | `67/68` files (`968/969` passed, `3` skipped; `t20-ux-forms-lifecycle.test.ts` `9/9`); `t18-round5-regressions.test.ts:749` timed out at `60s` (`71.4s`) under disk I/O contention, then passed **`8/8`** on isolated rerun (`144.9s`) | `627s` / `145s` |
| `task-216` (baseline regressions pre-reconcile) | pre-`b26260d` | `t08-hearings.spec.ts`; `t06-matters.spec.ts` + `t06-diwan-filters.spec.ts` | `0` | `11/11` passed; `8/8` passed | — |

### Refreshed Synthetic Screenshot Artifacts (Local, Gitignored)
Stored in `D:\Diwan-T20-UX-A\work\evidence\` (never committed to Git; all captured on `c3b471e`, zero CSS/layout changes in `9fbad2e`):
- `ux-a-schedule-{390,768,1440}.png` & `ux-a-schedule-{390,768,1440}-zoom200.png`
- `ux-a-inline-party-{390,768,1440}.png` & `ux-a-inline-party-{390,768,1440}-zoom200.png`

---

## Known Limitations & `NOT RUN` Checks

1. **Local `ops:verify:t18 -- --platform=linux/amd64`:** Failed (`exit 1`) on transient Docker Desktop BuildKit EOF (`Unavailable: error reading from server: EOF`) on the shared 16 GB Windows host; not re-run locally per owner-approved streamlined finalization. Verified natively in GitHub Actions `Release Verify (linux/amd64)`.
2. **Local `ops:verify:t18 -- --platform=linux/arm64`:** `NOT RUN locally` (shared 16 GB Windows host RAM pressure makes QEMU arm64 image+Playwright builds unsafe). Verified natively on `ubuntu-24.04-arm` in GitHub Actions `Release Verify (linux/arm64)`.
3. **Local PowerShell 7 planning validator scripts** (`Validate-AntigravityKit.ps1`, `Validate-AgencyAgentRouting.ps1 -VerifyInstalled`, `Update-AgencyAgentPrompts.ps1`, `Build-TaskPromptIndex.ps1`, `Build-PlanningKit.ps1`): `NOT RUN locally` (`pwsh` is absent on PATH). Tracked path diff checked cleanly locally (`exit 0`); full validation runs in GitHub Actions `validate-planning`.
4. **Duplicate local `test:integration` shards (`1/2`, `2/2`) and full local `t03..t18` / `passkey` reruns** (beyond `t06-ux-a`, `t08-ux-a`, `t08-hearings`, `t06-matters`, `t06-diwan-filters`): `NOT RUN locally` per owner-approved Option 2 due to >70m shared-host `Local\DiwanT20HeavyChecks` contention. Verified `15/15` green on GitHub Actions CI run `52808659099` (`9fbad2e`), and re-verified on the final head SHA in PR #54's body.
5. **Assistive-technology testing:** Real screen readers (**NVDA / VoiceOver / JAWS**), automated `axe-core` / Lighthouse scans, forced-colors / high-contrast mode, voice control, and `400%` zoom are `NOT RUN`. No WCAG conformance claim is made.
6. **Live / physical hardware / offsite targets:** Live server, Cloudflare/OCI/Drive/USB backup targets, physical scanner/printer, and real client data were intentionally untouched (`ops:drill:t19` used disposable same-host Docker containers and synthetic data only).

---

## Security, Privacy, Migrations & Rollback

- **Security / Privacy:** `GET /api/scheduling/hearings` enforces `isCrossSiteRequest`, `isTrustedHostHeader`, `trustedOrigins`, `requireActor({ requiredPermission: 'READ_CLIENT_DATA' })`, strict single-parameter UUID validation, and `PRIVATE_NO_STORE_HEADERS`. Static scans confirmed zero `localStorage`/`sessionStorage`/`indexedDB` draft storage and zero `eslint-disable` additions. `InlinePartyCreateDialog` blanks `identity.number` before storing in memory drafts/pending state (`blankIdentityForDraft`).
- **Schema / Data Migrations:** **None.** Zero Prisma schema or migration SQL changes; database stays at 55 migrations (`20261229000000_add_remembered_browser`).
- **Rollback:** Reverting this PR cleanly restores prior UI/API behavior with zero data migration or backfill required.

---

## Sibling PR Overlap & Integration Notes (Independent Against `main`)

No cross-branch imports, merges, cherry-picks, or assumptions are made against sibling PRs. Do not assume combined behavior until owner integration testing:

| Sibling PR | Branch | Overlapping Files | Risk |
|---|---|---|---|
| PR #51 | `feature/t20-ux-recovery` (Swarm D) | `src/components/hearings/hearing-list.tsx`, `src/components/matters/matter-detail-client.tsx` (2 files) | Merge reconciliation needed around list reconciliation & action panels |
| PR #52 | `feature/t20-ux-calendar` (Swarm C) | `src/components/hearings/reschedule-hearing-modal.tsx`, `src/components/hearings/schedule-hearing-modal.tsx`, `src/components/matters/matter-form.tsx` (3 files) | Merge reconciliation needed around date picker bindings inside modals/matter form |
| PR #53 | `feature/t20-ux-copy-print` (Swarm B) | `src/components/hearings/cancel-hearing-modal.tsx`, `src/components/hearings/hearing-list.tsx`, `src/components/hearings/reschedule-hearing-modal.tsx`, `src/components/hearings/schedule-hearing-modal.tsx`, `src/components/matters/matter-detail-client.tsx`, `src/components/matters/matter-form.tsx` (6 files) | Merge reconciliation needed around Arabic copy labels & hearing summary presentation |

PR #50 (`feature/t20-encrypted-backup-replication`) and `D:\Diwan-T20-Backup` were never inspected or modified.

---

## Manual Demo / Owner Verification Steps

1. Open `/matters/{matterId}` (with 1 proceeding and with >=2 proceedings), schedule a hearing from the Hearings tab and via `?tab=hearings&create=1`: confirm both dialogs close once, «تمت جدولة الجلسة بنجاح» announces, the new row renders once without manual reload, focus returns sensibly, and reload/back does not reopen the modal.
2. Open `/matters/new`, search a non-existent client name, click «إضافة موكل جديد» (same tab, no popup): confirm existing draft matter fields stay intact, create a client with Arabic-Indic or Western phone digits, confirm duplicate warning lets you select existing or confirm distinct, save & select inline, confirm focus lands on «إزالة واختيار موكل آخر», and confirm cancelling matter creation leaves the party in `/parties`.
3. Open a dirty `InlinePartyCreateDialog`, press `Escape` to open `ConfirmModal`, press `Escape` again: confirm only `ConfirmModal` closes and dialog input remains intact.
4. Repeat party creation on `/matters/{matterId}` Parties tab for `OPPONENT`, `OTHER`, and `CLIENT`: confirm the party is selected for linking without auto-linking.
