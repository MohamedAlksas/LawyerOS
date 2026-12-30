# DIWAN 2.3 | T20 UX-C Submission — Shared Arabic Date Picker and Date Ranges

## Owner-requested follow-up on PR #52

The original CP1–CP6 submission below is historical. The owner authorized direct Codex implementation and verification without subagents for this correction. Earlier independent reviews cover CP6 only.

- Shared date input accepts eight DDMMYYYY digits from a numeric keyboard and formats a valid date on completion. Partial and impossible dates stay invalid. ISO paste, bounds and the single ISO transport field are preserved.
- The explicitly non-clearable agenda filter restores its active date on empty blur. Clearing required form entries still propagates deletion for validation.
- Calendar columns fit their container. Weekdays use shorter visual labels at constrained text widths while retaining accessible names. Narrow and 200% zoom browser assertions check internal overflow as well as the page.
- Scope and evidence follow `.agents/skills/lawoffice-arabic-ui/SKILL.md`, `.agents/skills/lawoffice-testing/SKILL.md` and `.agents/skills/lawoffice-delivery/SKILL.md`. Final SHA, CI and local restore results are tracked in the PR description. No database, authorization or deployment changes.

## Original submission at af7bd80

```text
Task ID: DIWAN 2.3 | T20 usability follow-up | Swarm C | v1.0
Base commit / snapshot: 1c800777756ea661f8519f27475da68b385ca47b (origin/main)
Branch / upstream / PR URL: feature/t20-ux-calendar -> origin/feature/t20-ux-calendar | https://github.com/MohamedAlksas/LawyerOS/pull/52 (Draft, autoMergeRequest=null)
Implementation checkpoint SHA (frozen): f34796c79566e27fa1a023411fa1653e9517b1d9
Submission document commit: docs-only commit immediately following f34796c79566e27fa1a023411fa1653e9517b1d9 (final local/remote/PR HEAD SHA and post-push CI URLs recorded in PR #52 body to avoid commit loops)
Private checkout: D:\Diwan-T20-UX-C (fresh isolated clone of https://github.com/MohamedAlksas/LawyerOS.git)
Docker prefix: diwan-t20-ux-c (disposable diwan-t20-ux-c-pg created on 127.0.0.1:58588 and removed cleanly after verification)
Status: BLOCKED ON LOCAL ops:drill:t19 (Local\DiwanT20HeavyChecks exit 75) — NOT claiming full READY FOR OWNER REVIEW while ops:drill:t19 remains unexecuted locally; CP6 f34796c passed 16/16 GitHub Actions jobs
```

---

## 1. Checkpoint History

| Checkpoint | Full SHA | Summary |
|---|---|---|
| Base (`origin/main`) | `1c800777756ea661f8519f27475da68b385ca47b` | Predecessor snapshot; 35 literal `type="date"` inputs across 22 TSX files, 8 preserved non-date exceptions |
| CP1 | `0541efa5544f267b6c9ec930938f35855260b13a` | Shared controls (`src/lib/arabic-date-input.ts`, `arabic-calendar-surface.tsx`, `arabic-date-picker.tsx`, `arabic-date-range-picker.tsx`), `globals.css`, `react-day-picker@10.0.3` + `docs/DEPENDENCIES.md`, all 35 caller migrations in 22 TSX files, 3 updated stale E2E assertions, `t20-ux-calendar-date-utils.test.ts` |
| CP2 | `249a7c7c9f49a472a41262ff07b250ed157eee1` | Resolved all 14 CP1 Accessibility & QA findings; added `t20-ux-calendar-mapping.test.ts`, `t20-ux-calendar-roundtrip.test.ts`, and `tests/e2e/t09-ux-calendar.spec.ts` |
| CP3 | `acad798aa23ad82f3117d0b7cbcc077db2a64b6e` | Cleared stale date validity errors on `deadlines-view.tsx`, `finance-workspace.tsx`, and `court-roll-workspace.tsx`; hardened invalid border cascade (`border-[#A83828]!`); darkened outside-day dotted border `#cbd5ce` -> `#74877e` (WCAG 1.4.11 non-text contrast) |
| CP4 | `0d63fd4ea5f94eef1cdc8c2c4e6a39dfe69d4976` | Fixed `data-day-iso={dateToCairoIso(day.date)}` (ASCII ISO under `numerals="arab"`); wrapped `٢٥/١٢/٢٠٢٦` in LRI/PDI `\u2066...\u2069` bidi isolates; fixed 4 E2E selector/assertion bugs and added CP3 stale-error reset & `border-top-color` assertions |
| CP5 | `1a79c44631b95fa642bed5967a8a1874e6a202fb` | Bounded desktop `.diwan-date-popover` height to viewport (`max-h-[min(calc(100dvh-1.5rem),var(--radix-popover-content-available-height,calc(100dvh-1.5rem)))] overflow-y-auto overscroll-contain`); tightened `exact: true` quick-button selectors and 200%-zoom `boundingBox()` viewport guard |
| CP6 (frozen impl) | `f34796c79566e27fa1a023411fa1653e9517b1d9` | Fixed weekday overlap at `200%` zoom on `390px` (`.diwan-rdp-months { max-width: 100%; overflow-x: auto; }` and `min-width: 18rem;` on `.diwan-rdp-month` & `.diwan-rdp-month-grid`); awaited CSS animation completion before `boundingBox()` and captured `mobile-zoom-200.png` |

---

## 2. Changed Files (36 implementation/test files vs `1c80077`, plus this submission doc)

- **Dependencies & docs:** `package.json`, `package-lock.json`, `docs/DEPENDENCIES.md`
- **New shared calendar foundation (4 files):**
  - `src/lib/arabic-date-input.ts`
  - `src/components/ui/arabic-calendar-surface.tsx`
  - `src/components/ui/arabic-date-picker.tsx`
  - `src/components/ui/arabic-date-range-picker.tsx`
- **Styles:** `src/app/globals.css` (`+306` lines: Diwan pine/cream/gold calendar surface, popover/sheet animations, reduced-motion overrides, print suppression, outside-day contrast, 200%-zoom horizontal scroll containment)
- **Migrated caller files (22 TSX files, 35 original `type="date"` sites):** listed in Section 4
- **Tests (6 files — 2 updated + 4 new):**
  - `tests/e2e/t04-10-diwan-shell.spec.ts` (updated stale `.toHaveValue(iso)` assertions)
  - `tests/e2e/t08-hearings.spec.ts` (updated stale `.toHaveValue(iso)` assertions)
  - `tests/unit/t20-ux-calendar-date-utils.test.ts` (12 unit tests)
  - `tests/unit/t20-ux-calendar-mapping.test.ts` (5 structural inventory/audit tests)
  - `tests/integration/t20-ux-calendar-roundtrip.test.ts` (6 real-PostgreSQL round-trip tests)
  - `tests/e2e/t09-ux-calendar.spec.ts` (6 test blocks executed across 5 Playwright projects -> 14 executions)
- **Submission doc:** `docs/reviews/t20-ux-calendar-submission.md`

---

## 3. Dependency & Foundation Evaluation

- **Selected package:** `react-day-picker@10.0.3` pinned exact in `package.json` (`dependencies`, MIT license), peer-compatible with React `19.3.1` (`react >= 16.8.0`, `@types/react >= 16.8.0`).
- **Transitive dependencies:** `date-fns@4.4.0` (MIT) and `@date-fns/tz@1.5.0` (MIT).
- **SSR & bundle discipline:** Client-only (`'use client'`) rendering prevents hydration mismatches (`useIsMobileCalendarViewport` defaults to desktop on SSR). Subpath locale import `react-day-picker/locale/ar-EG` and custom Diwan CSS (omitting `react-day-picker/style.css`) maintain tree-shaking. No remote runtime code, CDN, tracking, blind registry installers, or wholesale UI kits added.
- **Visual references:** Animate UI Radix popover motion and Motion Primitives transitions were evaluated as visual references only; overlays and motion reuse existing `@radix-ui/react-popover@1.3.2`, `@radix-ui/react-dialog@1.3.2`, and local Diwan CSS tokens (`diwanDatePopoverIn` `0.17s`, `diwanSheetIn` `0.31s`, `prefers-reduced-motion: reduce` overrides).
- **Documentation:** Recorded in `docs/DEPENDENCIES.md`.

---

## 4. Complete Caller Migration Inventory (35 Sites / 22 Files) & 8 Preserved Exceptions

Verified programmatically by `tests/unit/t20-ux-calendar-mapping.test.ts` (zero remaining literal or dynamic `type="date"` inputs in `src/app` and `src/components`; single visible `type="text"` input carries **no** `name=` attribute while the single hidden input carries `name={name}`, preventing double form payloads).

### 4.1 Migrated Caller Sites (31 `ArabicDateField` + 2 `ArabicDateRangeField` × 2 endpoints = 35 sites)

| # | File | Baseline Line | Component (slot) | Identifier | Purpose |
|---:|---|---:|---|---|---|
| 1 | `src/app/(app)/hearings/[id]/result/hearing-result-client.tsx` | 1283 | `ArabicDateField` | `next-hearing-date-input` | Next hearing date on hearing result entry screen |
| 2 | `src/app/(app)/hearings/[id]/result/hearing-result-client.tsx` | 1373 | `ArabicDateField` | `task-due-${idx}` | Optional follow-up task due date on hearing result entry screen |
| 3 | `src/components/deadlines/deadlines-view.tsx` | 3538 | `ArabicDateField` | `id="deadline-date-input"` | Deadline draft/create due date |
| 4 | `src/components/deadlines/deadlines-view.tsx` | 3886 | `ArabicDateField` | `id="change-dl-date"` | Change deadline due date modal |
| 5 | `src/components/deadlines/deadlines-view.tsx` | 4064 | `ArabicDateField` | `id="deadline-completion-date-input"` | Deadline execution completion date modal |
| 6 | `src/components/documents/document-detail-view.tsx` | 2139 | `ArabicDateField` | `metadata-date-input` | Document metadata edit date |
| 7 | `src/components/documents/document-upload-form.tsx` | 1558 | `ArabicDateField` | `upload-date-input` | Document upload date |
| 8 | `src/components/documents/scanner-capture-panel.tsx` | 3004 | `ArabicDateField` | `scanner-doc-date-input` | Scanner capture document date |
| 9 | `src/components/finance/expenses-advances-section.tsx` | 922 | `ArabicDateField` | `id="exp-date"` | Reimbursable/advance-spend expense date |
| 10 | `src/components/finance/expenses-advances-section.tsx` | 1214 | `ArabicDateField` | `id="adv-date"` | Client advance receipt date |
| 11 | `src/components/finance/expenses-advances-section.tsx` | 1319 | `ArabicDateField` | `id="reimb-date"` | Expense reimbursement date |
| 12 | `src/components/finance/expenses-advances-section.tsx` | 1460 | `ArabicDateField` | `id="atf-date"` | Advance-to-fee transfer date |
| 13 | `src/components/finance/fee-adjustment-section.tsx` | 606 | `ArabicDateField` | `adj-date-input` | Fee adjustment transaction date |
| 14 | `src/components/finance/finance-workspace.tsx` | 2192 | `ArabicDateField` | `draft-date-input` | Fee agreement draft date |
| 15 | `src/components/finance/finance-workspace.tsx` | 2565 | `ArabicDateField` | `inst-due-${row.key}` | Installment due date during fee agreement approval |
| 16 | `src/components/finance/finance-workspace.tsx` | 2624 | `ArabicDateField` | `approve-tx-date` | Fee agreement approval transaction date (non-form) |
| 17 | `src/components/finance/finance-workspace.tsx` | 2913 | `ArabicDateField` | `pay-date-input` | Fee payment collection date |
| 18 | `src/components/finance/mixed-receipt-section.tsx` | 814 | `ArabicDateField` | `mixed-date-input` | Mixed receipt transaction date |
| 19 | `src/components/finance/opening-balance-section.tsx` | 409 | `ArabicDateField` | `opening-cutover-input` | Opening balance cutover date |
| 20 | `src/components/finance/transaction-refund-dialog.tsx` | 671 | `ArabicDateField` | `refund-date-input` | Actual refund transaction date |
| 21 | `src/components/finance/transaction-reversal-dialog.tsx` | 507 | `ArabicDateField` | `reversal-date-input` | Correction reversal transaction date |
| 22 | `src/components/hearings/reschedule-hearing-modal.tsx` | 287 | `ArabicDateField` | `reschedule-new-date-input` | Rescheduled hearing replacement date |
| 23 | `src/components/hearings/reschedule-hearing-modal.tsx` | 426 | `ArabicDateField` | `الموعد الجديد لمهمة ${task.title}` | Rescheduled linked task due date |
| 24 | `src/components/hearings/schedule-hearing-modal.tsx` | 271 | `ArabicDateField` | `schedule-hearing-date-input` | Schedule hearing date modal |
| 25 | `src/components/matters/matter-form.tsx` | 675 | `ArabicDateField` | `matter-opening-date-input` | Matter opening date |
| 26 | `src/components/matters/matter-form.tsx` | 729 | `ArabicDateField` | `matter-closing-date-input` | Matter closing date |
| 27 | `src/components/parties/communication-notes-section.tsx` | 349 | `ArabicDateField` | `note-follow-up-date-input` | Communication note follow-up date (date-only) |
| 28 | `src/components/parties/poa-section.tsx` | 464 | `ArabicDateField` | `poa-date-input` | Power of attorney issue date |
| 29 | `src/components/proceedings/proceeding-form.tsx` | 1182 | `ArabicDateField` | `proceeding-filing-date-input` | Proceeding filing date |
| 30 | `src/components/productivity/agenda-view.tsx` | 1573 | `ArabicDateField` | `agenda-date-input` | Agenda anchor date control |
| 31 | `src/components/productivity/court-roll-workspace.tsx` | 747 | `ArabicDateRangeField` (`from`) | `court-roll-date-from` | Court roll custom range start date |
| 32 | `src/components/productivity/court-roll-workspace.tsx` | 776 | `ArabicDateRangeField` (`to`) | `court-roll-date-to` | Court roll custom range end date |
| 33 | `src/components/productivity/tasks-view.tsx` | 1783 | `ArabicDateField` | `task-due-date-input` | Task create modal due date |
| 34 | `src/components/reports/reports-workspace.tsx` | 940 | `ArabicDateRangeField` (`from`) | `filter-date-from` | Reports preview/export range start date |
| 35 | `src/components/reports/reports-workspace.tsx` | 954 | `ArabicDateRangeField` (`to`) | `filter-date-to` | Reports preview/export range end date |

### 4.2 Preserved Exceptions (8 Native Non-Date Inputs) & Agenda Month Grid

| # | File | Baseline Line | Input Type | Identifier | Reason |
|---:|---|---:|---|---|---|
| 1 | `src/app/(app)/hearings/[id]/result/hearing-result-client.tsx` | 1300 | `time` | `nextHearingTime` | Optional clock time paired with `nextHearingDate` (unknown time remains `null`). |
| 2 | `src/components/deadlines/deadlines-view.tsx` | 3561 | `time` | `deadline-time-input` | Optional clock time for deadline draft/create. |
| 3 | `src/components/deadlines/deadlines-view.tsx` | 3903 | `time` | `change-dl-time` | Optional clock time when changing deadline date. |
| 4 | `src/components/hearings/reschedule-hearing-modal.tsx` | 339 | `time` | `reschedule-new-time` | Optional clock time when rescheduling a hearing. |
| 5 | `src/components/hearings/schedule-hearing-modal.tsx` | 324 | `time` | `schedule-hearing-time` | Optional clock time when scheduling a hearing. |
| 6 | `src/components/parties/communication-notes-section.tsx` | 266 | `datetime-local` | `communicationAt` | Combined event timestamp for communication log entry (not date-only). |
| 7 | `src/components/productivity/tasks-view.tsx` | 1806 | `time` | `task-due-time-input` | Optional clock time for a task due date. |
| 8 | `src/components/reminders/inbox-view.tsx` | 962 | `time` | `reminderTime` | Wall-clock reminder time preference (time-only, no calendar date). |

- **Agenda month grid:** Preserved intact with Saturday–Friday ordering and `data-testid="agenda-month-day-..."` in `src/components/productivity/agenda-view.tsx`.

---

## 5. Behavior Delivered

- Egyptian Arabic RTL Gregorian calendar (`ar-EG`, Saturday start through Friday end, Arabic-Indic display digits, Western + Arabic-Indic + Persian manual input, ISO paste, directional-mark stripping, explicit unambiguous `يوم/شهر/سنة` hint with bidi-isolated example `\u2066٢٥/١٢/٢٠٢٦\u2069`).
- Strict Gregorian validation without silent auto-correction: leap years, impossible dates, partial edits, mixed separators, timestamps, inclusive `min`/`max` bounds, and non-blocking dirty/invalid draft guards across `deadlines-view.tsx`, `finance-workspace.tsx`, and `court-roll-workspace.tsx` (stale errors cleared on every modal/panel transition).
- Transport dates remain validated `YYYY-MM-DD` strings (or existing nullable contract) derived from `src/lib/cairo-date.ts` and UTC-noon helpers — never shifted by device timezone or DST.
- Single controlled `ArabicDateField` (with one hidden `name={name}` input and no `name` on visible text input) and coordinated `ArabicDateRangeField` (dismissed unconfirmed drafts never alter filters or trigger fetches; inclusive endpoints including `from === to` supported).
- Desktop anchored Radix Popover with collision avoidance & viewport-bounded scroll; mobile accessible Radix Dialog bottom sheet with safe-area padding & comfortable touch targets; `200%` zoom horizontal scroll inside `.diwan-rdp-months` preventing weekday overlap on `390px`.
- Quick buttons `«اليوم»`, `«غدًا»`, and `«مسح»` shown only when meaningful/permitted, `type="button"` to prevent accidental form submits, keyboard navigation with RTL arrow semantics, nested-modal Escape isolation, focus restoration, and print-media suppression.
- No automatic legal deadline calculation, no auth changes, no database/migration edits.

---

## 6. Production Route-Size Comparison (`baseline` vs `CP6`)

Measured via `npm.cmd run build` on `1c80077` (`buildId: og6S-p-PHVG1G-RkDCERi`, `totalChunksBytes: 3,608,018`) vs `f34796c` (`buildId: gEpE024sJx8qs_xR-OJZ3`, `totalChunksBytes: 3,721,042`, **delta: `+113,024 B`** shared chunk total; raw per-route uncompressed JS/CSS totals below):

| Route | Baseline JS (B) | CP6 JS (B) | JS Delta (B) | Baseline CSS (B) | CP6 CSS (B) | CSS Delta (B) | Chunks |
|---|---:|---:|---:|---:|---:|---:|---|
| `/agenda` | 441,799 | 642,915 | +201,116 | 127,987 | 134,636 | +6,649 | 11 -> 13 |
| `/agenda/court-roll` | 298,250 | 503,663 | +205,413 | 129,410 | 136,059 | +6,649 | 10 -> 12 |
| `/reports` | 407,004 | 611,823 | +204,819 | 127,987 | 134,636 | +6,649 | 11 -> 13 |
| `/deadlines` | 535,888 | 683,720 | +147,832 | 127,987 | 134,636 | +6,649 | 12 -> 13 |
| `/tasks` | 469,945 | 617,649 | +147,704 | 127,987 | 134,636 | +6,649 | 12 -> 13 |
| `/matters/[id]` | 1,133,814 | 1,280,648 | +146,834 | 127,987 | 134,636 | +6,649 | 16 -> 17 |
| `/hearings/[id]/result` | 420,611 | 622,397 | +201,786 | 127,987 | 134,636 | +6,649 | 11 -> 13 |
| `/finance` | 725,764 | 872,946 | +147,182 | 127,987 | 134,636 | +6,649 | 12 -> 13 |
| `/documents` | 532,124 | 733,330 | +201,206 | 127,987 | 134,636 | +6,649 | 13 -> 15 |
| `/parties/[id]` | 478,512 | 626,127 | +147,615 | 127,987 | 134,636 | +6,649 | 12 -> 13 |

---

## 7. Opening-Motion & CLS Benchmark (CP4 `0d63fd4`, `measure-calendar-motion.mts`)

Executed against built app (`NODE_ENV=test`, `127.0.0.1:58589`, `N=5` runs per configuration; CP4 task exited `0`, `58s`, task-owned PID `25916` stopped cleanly). Baseline `1c80077` used browser-native `<input type="date">` OS popups, which do not expose DOM `animationName`, `animationDuration`, or layout-shift metrics to Chromium.

| Mode | Viewport | `reducedMotion` | `animationName` | `animationDuration` | Latencies (ms) | Median (ms) | CLS |
|---|---|---|---|---|---|---:|---:|
| Desktop `/agenda` popover | `1440×900` | `no-preference` | `diwanDatePopoverIn` | `0.17s` | `723.1, 579.2, 596.9, 644.7, 511.6` | `596.9` | `0` |
| Desktop `/agenda` popover | `1440×900` | `reduce` | `none` | `0s` | `881.9, 545.6, 568.3, 453.7, 386.0` | `545.6` | `0` |
| Mobile `/agenda/court-roll` sheet | `390×844` | `no-preference` | `diwanSheetIn` | `0.31s` | `811.6, 767.0, 717.9, 742.5, 824.9` | `767.0` | `0` |
| Mobile `/agenda/court-roll` sheet | `390×844` | `reduce` | `none` | `0s` | `921.5, 695.7, 839.6, 727.4, 745.8` | `745.8` | `0` |

*(No changes to motion keyframes or transition durations occurred in CP5 or CP6.)*

---

## 8. Skills Loaded (Read-Only from `D:\Lawyer\.agents\`, Verified SHA-256)

All 11 required files were verified identical (0 drift) between `D:\Lawyer` and `docs/AGENCY_AGENT_ROUTING.json` (and never modified or deleted):

| Path | SHA-256 | Application |
|---|---|---|
| `.agents/skills/lawoffice-delivery/SKILL.md` | `cef6dc7388742f2cf7daf83dc7fbb90bfe2ff84ca03e2da5f26c7bb6e2be1ccb` | Single-task scoping, native Agency evidence, honest `NOT RUN`, Draft PR owner gate |
| `.agents/skills/lawoffice-arabic-ui/SKILL.md` | `d5c2b85b93b2cb4a573ee18467bd08e056e5806e1a796788124eb26272a64c00` | Arabic RTL (`ar-EG`, `dir="rtl"`), Cairo dates, Diwan tokens, `390`/`768`/`1440`/`200%`/print checks |
| `.agents/skills/lawoffice-testing/SKILL.md` | `bdccb867a132ae51479723323c02b45f154e92509330cd6d7936203350f59a40` | Behavioral unit/integration/E2E verification, real PostgreSQL, explicit `NOT RUN` |
| `.agents/skills/lawoffice-domain/SKILL.md` | `fac9033fdaef2c4f8c2935a9d03be12044dfee888b88e38b859a035cba3ef230` | Date-only hearings/deadlines, optional time remaining `null`, manual legal deadline review |
| `.agents/skills/lawoffice-security-operations/SKILL.md` | `f18dad8619d92e3b972a61cb09b483d1064f5250323b55435b5a7e3670b44ce2` | Auth/session boundaries, private test storage, isolated disposable container rules |
| `.agents/skills/engineering-frontend-developer/SKILL.md` | `69d473c132831e0861bbf3cc50bb933c1dc231d74872b08731c3b453d79925f0` | Frontend lead React/Next.js RTL controls, CSS cascade, responsive polish |
| `.agents/skills/testing-accessibility-auditor/SKILL.md` | `1b099d10cc4f82568ded01d9918cd63e24ad177702f5dc76b991e60e7eff71dd` | WCAG 2.2 AA contrast, keyboard/focus/ARIA review, honest `NOT TESTED` limits |
| `.agents/skills/testing-test-automation-engineer/SKILL.md` | `af5a9b7ef8ecedf45988ae39ee169050b036037466a4d7fc4bf476fad847cab4` | Deterministic zero-sleep Vitest/Playwright automation and caller mapping |
| `.agents/agents/agency-frontend-developer.md` | `c711d1f92c1f72555ab31e891dda47d84d1de7b4494ac186d0d27d93898acd63` | Native definition for Frontend Lead |
| `.agents/agents/agency-accessibility-auditor.md` | `da159b4f7bff893db55a5df36577b6141ecf3812ffcd4c13d0669d72c252e8e7` | Native definition for Accessibility Reviewer |
| `.agents/agents/agency-test-automation-engineer.md` | `bf299d591248367363c1a5ec348233b8ab8eac3516ce2f77cbfe137c3ed041d6` | Native definition for QA Test Engineer |

**Tool availability:** `skillpedia` MCP available (reused local saved skills). `context7` MCP **NOT AVAILABLE** in this session (relied on installed `node_modules` docs/types). Windows PowerShell 5.1 default `ExecutionPolicy` is `Undefined` across all scopes (effective `Restricted`); `pwsh` is not installed; `npm.cmd` / `npx.cmd` used without altering ExecutionPolicy. `C:\Program Files\Git\bin\bash.exe` present. `Node v26.13.0`, `npm 11.20.0`, `Docker 29.9.2` (`buildx` `desktop-linux*` advertises `linux/amd64` and `linux/arm64`).

---

## 9. Slice Routing Decision & Agency Agent Evidence

**Slice routing decision:** Explicit refinement under `docs/AGENCY_AGENTS.md` for T20 usability correction Swarm C. The original T20 observation lead retains ownership of genuine pilot evidence only. Frontend Lead owned shared date controls, caller bindings, and CSS polish; Accessibility Reviewer independently audited typing, RTL, dialogs, contrast, and mobile touch read-only; QA Test Engineer independently authored/audited round-trip, Cairo boundary, mapping, and Playwright checks. All three ran in distinct native inherited-model sessions via `invoke_subagent` (no same-session persona fallback, no model override).

| Role / Profile | Native Conversation ID | Definition Path | Loaded Profile Path / Name / SHA-256 | Owned / Examined Paths | Inspected SHA | Result & Evidence |
|---|---|---|---|---|---|---|
| Frontend Lead (`agency-frontend-developer`) | `e380500c-671e-468e-af4a-84b8617c2ef9` | `.agents/agents/agency-frontend-developer.md` | `.agents/skills/engineering-frontend-developer/SKILL.md` (`69d473c1...925f0`, 0 drift) | Shared controls (`src/lib/arabic-date-input.ts`, `src/components/ui/arabic-*.tsx`), `src/app/globals.css`, 22 migrated TSX caller files, `docs/DEPENDENCIES.md` | `0541efa`..`f34796c` (CP6 CSS edit: `globals.css:910-911,923,1023`) | Implemented CP1–CP6 fixes, reconciled all 14 CP1 A11y/QA findings, invalid border `border-[#A83828]!`, outside-day `#74877e`, `data-day-iso`, bidi isolates, popover max-height, and `200%` horizontal scroll containment. |
| Accessibility Reviewer (`agency-accessibility-auditor`) | `fb39192c-1a88-46c7-8e2e-bc7562d32156` | `.agents/agents/agency-accessibility-auditor.md` | `.agents/skills/testing-accessibility-auditor/SKILL.md` (`1b099d10...f71dd`, 0 drift) | Read-only audit of `src/components/ui/arabic-*.tsx`, `src/lib/arabic-date-input.ts`, `src/app/globals.css`, migrated callers, `acad798..f34796c` diff | `f34796c79566e27fa1a023411fa1653e9517b1d9` (clean tree) | **PASS — 0 open P0/P1/P2 findings** (discloses non-blocking P3 notes: error copy phrasing, `white-space: nowrap` caption, `38px` day btn at `<=359px`, pre-existing `text-xs`/`text-sm`, and explicit `NOT TESTED` limits: NVDA/VoiceOver/TalkBack, `axe-core`/Lighthouse, real mobile hardware, High Contrast, live PDF, independent pixel review). |
| QA Test Engineer (`agency-test-automation-engineer`) | `d497cb39-d003-4f1a-b342-cbeafb667c2a` | `.agents/agents/agency-test-automation-engineer.md` | `.agents/skills/testing-test-automation-engineer/SKILL.md` (`af5a9b7e...cab4`, 0 drift) | `tests/unit/t20-ux-calendar-*.test.ts`, `tests/integration/t20-ux-calendar-roundtrip.test.ts`, `tests/e2e/t09-ux-calendar.spec.ts`, read-only audit of `acad798..f34796c` | `f34796c79566e27fa1a023411fa1653e9517b1d9` (clean tree) | **QA SIGN-OFF GRANTED — 0 open P0/P1/P2 findings** (`waitForTimeout`/`setTimeout` = `0`, `test.only` = `0`, 6 test blocks across 5 Playwright projects; P3 hygiene notes: redundant resets in test helpers, unused `.diwan-date-backdrop` print selector). |

*Note: Coordinator independently inspected all 8 rendered CP6 screenshots in `test-results/t20-ux-c-evidence/` (`desktop-popover.png`, `desktop-range-popover.png`, `nested-modal-popover.png`, `validation-error.png`, `mobile-bottom-sheet.png`, `mobile-range-sheet.png`, `zoom-200.png`, `mobile-zoom-200.png`) — RTL Saturday–Friday order, Arabic-Indic digits, pine/cream/gold tokens, zero weekday overlap in `mobile-zoom-200.png`, full viewport containment in `zoom-200.png`.*

---

## 10. Verification Matrix (Local vs CI Kept Strictly Separate)

### 10.1 Executed Local Checks (`D:\Diwan-T20-UX-C`)

| Command / Check | Checkpoint SHA | Exit | Result / Observations |
|---|---|---:|---|
| `node --test .github/scripts/ci-images.test.mjs` | `0541efa`+ | `0` | `3/3` passed (`415ms`) |
| `bash.exe .github/scripts/test-ci-images.sh` | `0541efa`+ | `0` | `Image fallback tests passed` |
| `npm.cmd run lint` | `f34796c` | `0` | `0` errors, `4` pre-existing warnings (`124.2s`) |
| `npm.cmd run typecheck` | `f34796c` | `0` | Clean (`14.2s`) |
| `npm.cmd run build` | `f34796c` | `0` | Clean (`33s`, `buildId: gEpE024sJx8qs_xR-OJZ3`, `totalChunksBytes +113,024 B`; compiled CSS verified `.border-\[\#A83828\]\!` on CP3) |
| `npm.cmd test` (full unit suite) | `0541efa` (CP1) | `0` | `68/68` files, `972 passed | 3 skipped | 0 failed` |
| `vitest run tests/unit/t20-ux-calendar-mapping.test.ts tests/unit/t20-ux-calendar-date-utils.test.ts` | `0d63fd4` (CP4) | `0` | `2/2` files, `17/17` passed (`8.9s`; unchanged in CP5–CP6) |
| `vitest run tests/integration/t20-ux-calendar-roundtrip.test.ts` | `0d63fd4` (CP4) | `0` | `1/1` file, `6/6` passed on real PostgreSQL 16.8-alpine (`32s`; unchanged in CP5–CP6) |
| `npx.cmd tsx measure-calendar-motion.mts` | `0d63fd4` (CP4) | `0` | `CLS=0` across all 4 modes; `diwanDatePopoverIn 0.17s`, `diwanSheetIn 0.31s`, `none`/`0s` under reduced motion (`58s`) |
| `npm.cmd run test:e2e:t09 -- t09-ux-calendar.spec.ts` | `f34796c` (CP6) | `0` | **`14/14` passed** across `desktop-1440`, `tablet-768`, `mobile-390`, `cairo-profile`, `newyork-profile` (`226.6s`) |

### 10.2 `NOT RUN locally` (Exact Reasons & Timestamps)

| Check | Status | Reason / Evidence |
|---|---|---|
| `npm.cmd run ops:drill:t19` | **`NOT RUN locally`** | Blocked by host-wide `Local\DiwanT20HeavyChecks` mutex contention (`task-647`, `2026-12-30T18:26:29+02:00` → `18:46:29+02:00`, `exit 75 TIMED_OUT_MUTEX after 1200.1s`). Does **not** run in GitHub Actions CI. Mutex was never bypassed or stolen. |
| `npm.cmd test` (re-run on CP6 `f34796c`) | **`NOT RUN locally`** | Contended in `task-563` (`17:21:50+02:00`, 25m `exit 75`), `task-584` (`17:47:42+02:00`, 35m `exit 75`), and `task-647` (`18:26:29+02:00`, 20m `exit 75`). Verified on GitHub Actions CI (`Quality & Production Build`). |
| `npm.cmd run test:integration -- --shard=1/2` & `2/2` | **`NOT RUN locally`** | Same mutex contention (`task-563`, `task-584`, `task-647`, `exit 75`). Verified separately on GitHub Actions CI (`Integration Tests (1/2)`, `(2/2)`). |
| Local `npm.cmd run test:e2e:t03`..`t18`, `passkey`, `t11-remote-helper` | **`NOT RUN locally`** | Skipped after Priority Batch A timed out (`exit 75`). Verified separately on GitHub Actions CI (all 9 E2E matrix shards). |
| Local `npm.cmd run ops:verify:t18 -- --platform=linux/amd64` & `linux/arm64` | **`NOT RUN locally`** | Skipped after Priority Batch A timed out (`exit 75`); `arm64` native runner unavailable locally. Both verified separately on GitHub Actions CI (`Release Verify (linux/amd64)` and `ubuntu-24.04-arm`). |
| Local `./scripts/*.ps1` planning validators | **`NOT RUN locally`** | Windows PowerShell 5.1 default `ExecutionPolicy` is `Undefined` (effective `Restricted`) and `pwsh` is absent; policy was not altered or bypassed. Verified in CI `Planning package validation` (`validate-planning`). |
| Physical screen readers (NVDA, VoiceOver, TalkBack), `axe-core`/Lighthouse, real mobile hardware, Windows High Contrast, live rendered PDF | **`NOT TESTED`** | Outside emulated Chromium / CSS print-media verification scope. |

### 10.3 GitHub Actions CI on Frozen Implementation CP6 (`f34796c79566e27fa1a023411fa1653e9517b1d9`)

- **Planning package validation** (`52777892979`, attempt 1): **`completed / success`** (`validate-planning` green)
- **CI** (`52777892957`, attempt 1): **`completed / success`** — all **15/15** jobs green (`Quality & Production Build`, `Integration Tests (1/2)`, `(2/2)`, all 9 E2E shards `t03-t05`..`t18` + `passkey` including T11 remote-helper, `Release Verify (linux/amd64)`, `Release Verify (linux/arm64)`, aggregate `Lint, Test, and Build`).
- **PR #52 synthetic merge commit on `f34796c`:** `909ca33b84157c5ff59265251faee4910cef0d90`, parents `1c800777756ea661f8519f27475da68b385ca47b,f34796c79566e27fa1a023411fa1653e9517b1d9`.
- **Final-HEAD CI runs** (triggered by adding this submission file): recorded directly in PR #52 body with job URLs and attempts so no post-green commit is required.

---

## 11. Security, Privacy, Migrations & Rollback

- **Database / Schema migrations:** None. Zero Prisma schema or migration files modified.
- **Auth / Session / Private documents:** Unchanged. No confidential data or browser caches added; synthetic fixtures only. No secrets, private PDFs, screenshots, `test-results/`, or `.env.test` committed.
- **Rollback:** Revert the commits on `feature/t20-ux-calendar` (or skip merging PR #52); no data migration or backup reversal required.
- **Disposable resources:** `diwan-t20-ux-c-pg` removed (`docker rm -f diwan-t20-ux-c-pg`, exit `0`); verified zero leftover `diwan-t20-ux-c*`, `t19-drill-*`, or `lawoffice-t18-verify-*` containers. Sibling containers untouched.

---

## 12. Parallel Swarm Overlap & Integration Notes (Read-Only Awareness)

No cross-branch edits, imports, merges, or cherry-picks were made. The following files modified by UX-C may overlap with sibling Draft PRs (`#51` `feature/t20-ux-recovery`, `#53` `feature/t20-ux-copy-print`, `#54` `fix/t20-ux-forms`) and should be reconciled carefully when the owner integrates them onto `main`:

- `src/components/productivity/agenda-view.tsx`, `src/components/productivity/court-roll-workspace.tsx`, `src/components/productivity/tasks-view.tsx`
- `src/app/(app)/hearings/[id]/result/hearing-result-client.tsx`, `src/components/hearings/schedule-hearing-modal.tsx`, `src/components/hearings/reschedule-hearing-modal.tsx`
- `src/components/deadlines/deadlines-view.tsx`, `src/components/finance/finance-workspace.tsx`
- `src/components/matters/matter-form.tsx`, `src/components/proceedings/proceeding-form.tsx`, `src/components/reports/reports-workspace.tsx`
- `src/components/parties/communication-notes-section.tsx`, `src/components/parties/poa-section.tsx`
- `src/components/documents/document-detail-view.tsx`, `src/components/documents/document-upload-form.tsx`, `src/components/documents/scanner-capture-panel.tsx`
- `src/app/globals.css`, `package.json`, `package-lock.json`, `docs/DEPENDENCIES.md`

Compatibility between sibling branches has **not** been tested until integrated onto a common base by the owner.

---

## 13. Manual Owner Verification Steps & Unresolved Items

1. Re-run `npm run ops:drill:t19` on an uncontended host (and optionally local full `npm test`, `test:integration`, `test:e2e`, and `ops:verify:t18 -- --platform=linux/amd64`) before authorizing merge/pilot sign-off.
2. Perform hands-on testing with the lawyer (T20 pilot remains separate — this PR does **not** fabricate lawyer sign-off) on real mobile hardware (touch targets, numeric soft keyboard, native `<select>` wheel pickers, safe-area insets) and Windows/NVDA if required.
3. Review final Draft PR #52 diff and verify all expected GitHub Actions checks on the final HEAD (linked in PR #52 body) before deciding whether to integrate onto `main`.
