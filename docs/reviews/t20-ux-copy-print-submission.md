# DIWAN 2.3 | T20 Usability Follow-up | Swarm B — Submission Report

> **Scope:** Lawyer-facing Arabic copy, hearing outcome summary, court roll heading, and Home print-day removal (`B1`–`B4`).
> **Status:** Complete implementation & evidence report for owner review on Draft PR #53. Does **not** mark the T20 lawyer pilot complete or authorize merge, deployment, or real client data use.

## Owner follow-up after f7a5114

The owner authorized Codex to implement and self-review these three frontend corrections on PR #53 without subagents. The independent reviews and local runs below apply to the original submission. Project skills read under `.agents/skills/` include `lawoffice-arabic-ui/SKILL.md` and `lawoffice-testing/SKILL.md`.

- Document filters must reflow with available width and text size. Check the active filters, keyboard access and overflow at 200% text size.
- Upload rows must retain selection order through partial failure. Check both saved links against file identities and keep rejection and replacement controls available.
- Use the same Arabic matter kinds as the matter list in recent and pinned Home rows. Keep recent visits in session memory. Check all four kinds with synthetic records.

Scope covers the affected components under `src/components/{documents,home,matters}`, in-memory preferences, the existing Home DTO's kind type in `src/modules/productivity/productivity-types.ts` and browser assertions in `t09-t20-ux-copy-print.spec.ts` and `t11-documents.spec.ts`. No database or wire format changes. See the current PR head for follow-up results.

## Metadata
- **Canonical origin:** `https://github.com/MohamedAlksas/LawyerOS.git`
- **Base branch & SHA:** `main` at `1c800777756ea661f8519f27475da68b385ca47b` (`feat(documents): Ricoh scanner capture and private multi-page matter attachments (#49)`)
- **Assigned branch / upstream:** `feature/t20-ux-copy-print` → `origin/feature/t20-ux-copy-print`
- **Draft PR:** [#53 — `[T20 UX-B] Lawyer-facing Arabic copy, hearing summary and printing`](https://github.com/MohamedAlksas/LawyerOS/pull/53) (`isDraft: true`, `autoMergeRequest: null`)
- **Implementation Checkpoint 1 (`CHECKPOINT_SHA`):** `35f9e448134ba3cfb9f55e033c58ac4c657df843`
- **Reconciled Code Checkpoint 2 (`CHECKPOINT_SHA_2`):** `30156ecda6ae6d323728fc2711b23236318107cd`
- **Isolated checkout:** `D:\Diwan-T20-UX-B` (fresh independent clone; NOT a worktree of `D:\Lawyer`)
- **Private untracked artifacts root:** `D:\Diwan-T20-UX-B-Artifacts` (`storage`, `after`, `after-r2`, `logs`, `scripts`)
- **Docker prefix / disposable DB container:** `diwan-t20-ux-b` / `diwan-t20-ux-b-pg-test` (`127.0.0.1:15442`, `postgres:16.8-alpine`, `--tmpfs /var/lib/postgresql/data`) — torn down after `R-3`
- **Final CI URLs & final submission-SHA status:** Recorded in the PR #53 body to avoid evidence-only commit loops after green CI.

---

## Skills Loaded
All required project-local skills and routed Agency profiles were verified inside the isolated clone (`D:\Diwan-T20-UX-B`) with **0 SHA-256 drift** against `docs/AGENCY_AGENT_ROUTING.json`:

| Skill / Profile | Path Read | SHA-256 | Application |
|---|---|---|---|
| `lawoffice-delivery` | `.agents/skills/lawoffice-delivery/SKILL.md` | `cef6dc7388742f2cf7daf83dc7fbb90bfe2ff84ca03e2da5f26c7bb6e2be1ccb` | Task boundaries, evidence-based submission, Draft PR governance |
| `lawoffice-arabic-ui` | `.agents/skills/lawoffice-arabic-ui/SKILL.md` | `d5c2b85b93b2cb4a573ee18467bd08e056e5806e1a796788124eb26272a64c00` | Egyptian legal Arabic RTL, Diwan tokens, print layouts, 390/768/1440 & 200% scaling |
| `lawoffice-testing` | `.agents/skills/lawoffice-testing/SKILL.md` | `bdccb867a132ae51479723323c02b45f154e9250330cd6d7936203350f59a40` | Unit, isolated PostgreSQL integration, Playwright E2E, PDF verification |
| `lawoffice-domain` | `.agents/skills/lawoffice-domain/SKILL.md` | `fac9033fdaef2c4f8c2935a9d03be12044dfee888b88e38b859a035cba3ef230` | Hearing/proceeding/party/matter/deadline/task invariants preserved |
| `lawoffice-security-operations` | `.agents/skills/lawoffice-security-operations/SKILL.md` | `f18dad8619d92e3b972a61cb09b483d1064f5250323b55435b5a7e3670b44ce2` | ADR 0003 deferred scan policy, private document protections, isolated test storage |
| `agency-frontend-developer` | `.agents/skills/engineering-frontend-developer/SKILL.md` | `69d473c132831e0861bbf3cc50bb933c1dc231d74872b08731c3b453d79925f0` | Lead implementer for B1–B4 UI, print templates, copy edits, tests |
| `agency-document-generator` | `.agents/skills/specialized-document-generator/SKILL.md` | `b739ac3de64d11b7fdc7e38e4df401963f61b259871fcbd70581a4fc0976bc58` | Support 1 — independent HTML/Playwright Arabic PDF & browser print inspection |
| `agency-accessibility-auditor` | `.agents/skills/testing-accessibility-auditor/SKILL.md` | `1b099d10cc4f82568ded01d9918cd63e24ad177702f5dc76b991e60e7eff71dd` | Support 2 — WCAG 2.2 AA, plain Arabic meaning, ADR 0003 balance, responsive/200% zoom |

**Tooling availability notes:**
- **Skillpedia MCP:** Skipped per `AGENTS.md` rule #4 because all matching skills were already saved locally in `.agents/skills/`.
- **Context7 MCP:** Unavailable in this session; verified Next.js `16.4.6` local documentation path under `D:\Diwan-T20-UX-B\node_modules\next\dist\docs\`.
- **PowerShell 7 (`pwsh`):** Absent on Windows host; planning validation scripts (`#requires -Version 7.0`) run inside the cached `mcr.microsoft.com/powershell:7.4-ubuntu-22.04` Docker image.
- **Native shell note:** `npm.ps1` blocked by host ExecutionPolicy; used `npm.cmd` and `npx.cmd`.

---

## Agency Agent Evidence
Explicit specialty refinement for Swarm B under `docs/AGENCY_AGENTS.md` (T20 observation lead remains responsible solely for genuine pilot evidence). All 3 profiles executed as distinct native `invoke_subagent` sessions using canonical `.agents/agents/` definitions (`Model: inherit`, no persona fallback):

| Agent / Role | Conversation ID | Definition Path & SHA-256 | Resolved Profile Path & SHA-256 | Assigned Ownership | Inspected SHAs | Round 1 Findings (`35f9e448`) | Reconciliation & Final Verdict (`30156ec`) |
|---|---|---|---|---|---|---|---|
| `agency-frontend-developer` (Lead Implementer) | `2fd4d686-cb2f-4de4-87da-c1982c3fa2d7` | `.agents/agents/agency-frontend-developer.md` (`C711D1F92C1F72555AB31E891DDA47D84D1DE7B4494AC186D0D27D93898ACD63`) | `.agents/skills/engineering-frontend-developer/SKILL.md` (`69d473c132831e0861bbf3cc50bb933c1dc231d74872b08731c3b453d79925f0`) | Sole writer for B1–B4 `src/`, `DESIGN.md`, `docs/SCREENS.md`, updated tests, and 3 new test files | `1c800777` → `35f9e448` → `30156ec` | Implemented B1–B4 + Phase 2 test strengthening (54 modified + 3 new files). | Reconciled both support reviews + all 6 cloud CI exact-text assertions (`20` files, `+88/-74`) in `30156ec`. |
| `agency-document-generator` (Support 1) | `5ba21a96-ceea-4d6e-a12b-09c93d1fe19a` | `.agents/agents/agency-document-generator.md` (`55F24A9049D3689815CFB349DF58D94C7E955E5A025651BA56BD12C2D301B1B8`) | `.agents/skills/specialized-document-generator/SKILL.md` (`b739ac3de64d11b7fdc7e38e4df401963f61b259871fcbd70581a4fc0976bc58`) | Read-only B1/B2 print & PDF verification (`after/` & `after-r2/`, `export-data.ts` & `print-templates.ts` untouched) | `35f9e448` → `30156ec` | `APPROVE_SCOPE` (0 `P0`/0 `P1`; 2 `P2`: `#F5F6F2` `#app-shell-content` print tint in browser PDFs, `توجد`/`بهما`/`بها` agreement in `court-roll-data.ts`). | **`APPROVE_SCOPE`** — **0 `P0`, 0 `P1`, 0 `P2`**. FlateDecode RGB scan confirmed pure `0,0,0` / `1,1,1` across all 3 `after-r2` PDFs (`NORM_LEN: 8362`, 0 sentinels). |
| `agency-accessibility-auditor` (Support 2) | `5c375168-e628-4857-bcee-5b9269a7be33` | `.agents/agents/agency-accessibility-auditor.md` (`DA159B4F7BFF893DB55A5DF36577B6141ECF3812FFCD4C13D0669D72C252E8E7`) | `.agents/skills/testing-accessibility-auditor/SKILL.md` (`1b099d10cc4f82568ded01d9918cd63e24ad177702f5dc76b991e60e7eff71dd`) | Read-only B2/B3/B4 accessibility, copy meaning, ADR 0003 balance & `390/768/1440/200%` visual audit | `35f9e448` → `30156ec` | `CHANGES_REQUESTED` — 4 `P1`s (`ولم تُحفظ بعد` uncertain-outcome wording; `.pdf` mid-token wrap + `200%` filter grid; ADR 0003 clause above direct `تحميل`; `الحجر الخاص`/`الحلقات الدائرية`) + `P2` polish. | **`APPROVE_SCOPE`** — **0 `P0`, 0 `P1`**. Visual addendum completed across all 12 `after-r2` B3/B4 PNGs. 2 non-blocking `P2`s retained (see below). |

**Disclosed non-blocking residual items (`P2` / `NOT RUN`):**
- `src/components/documents/documents-view.tsx:590` — `xl:grid-cols-3` still matches `1440px >= 1280px` at `200%` root text scaling, narrowing the 3 filter inputs (placeholder/select truncation, no horizontal overflow). Filename `.pdf` wrapping (`memo_869d62.pdf`) is resolved.
- `src/components/documents/document-upload-form.tsx:1001` — Upload-queue `.sort()` reordering intentionally deferred because `tests/e2e/t11-documents.spec.ts` asserts `queue-ready-link-0/1` indices in 6 places.
- `src/modules/operations/court-roll-data.ts:884` — Info note: `بها` for `>= 11` conflict days is slightly colloquial vs `به` (correct for `3–10` days).
- Live screen-reader runs (NVDA/JAWS/VoiceOver), interactive keyboard-only walkthrough on the running app (including Forced Colors), scroll-to-bottom viewport clearance outside `fullPage: true` stitched screenshots, physical printer/scanner output, and axe-core/Lighthouse scans are **`NOT RUN`**.

---

## Acceptance Matrix (B1–B4)

| Area | Requirement | Implementation | Evidence & Artifacts (`D:\Diwan-T20-UX-B-Artifacts\after-r2\`) | Result |
|---|---|---|---|---|
| **B1** | Court roll displays configured `officeName` once (safe fallback `'مكتب المحاماة'`); removes `lawyerName`, `address`, `phone`, `email` from DTO/preview/CSS/PDF; no spurious fallback notice when only `officeName` is set; blank `رول`/`القرار`; A4 layout, repeated `thead`, day breaks, non-roll reports & DB intact. | `court-roll-{types,data,shared,template}.ts`, `court-roll-{sheet,workspace}.tsx`, `authenticated-app-shell.tsx:478`, `globals.css:863` | Unit (`t20-ux-copy-print.test.ts`, `court-roll.test.ts`), Integration (54 rows across 3 days `>=3` pp + empty range + non-roll `meta.office` preserved + DB unchanged), E2E (`t09-court-roll-printing.spec.ts`, `t09-t20-ux-copy-print.spec.ts`), `b1-court-roll-multipage.pdf` (5 pp, pure B&W), `b1-court-roll-browser-print.pdf` (5 pp, pure B&W, `NORM_LEN: 8362`), `b1-court-roll-single-{390,768,1440}.png`. | **PASS** |
| **B2** | Removes «طباعة اليوم» button across breakpoints & orphaned client print-tasks requests/state/errors; privacy-safe browser `Ctrl+P` pointer notice with zero amounts or task lists; preserves Court Mode, privacy eye, and backend `/api/home/print-tasks`. | `diwan-home-view.tsx`, `DESIGN.md` | E2E (`t09-diwan-today.spec.ts` `D2-R1-R06`/`D2-R2-R06a`/`D2-R3-R06b`, `t09-t20-ux-copy-print.spec.ts`), `b2-home-{390,768,1440,200pct}.png`, `b2-home-print-notice.pdf` (1 p, pure `0,0,0`/`1,1,1`, zero amounts/tasks). | **PASS** |
| **B3** | Compact live «ملخص الجلسة» (and «ملخص تصحيح النتيجة») card above save with Diwan pale-green tokens, thin dividers, outlined icons, `<bdi dir="auto">`, explicit `'الساعة غير محددة'`, Arabic singular/dual/plural task counts, omitted when empty, NO `aria-live` chatter; `'حفظ النتيجة'`/`'حفظ التصحيح'`/`'جارٍ الحفظ…'`; all-or-nothing save, retry, correction & DB integrity. | `hearing-ui-types.ts`, `hearing-result-client.tsx`, `docs/SCREENS.md` | Unit (`t20-ux-copy-print.test.ts`, `hearing-ui-types.test.ts`), E2E (`t08-hearings.spec.ts` 11/11, `t09-t20-ux-copy-print.spec.ts` 12/12: empty omission, unknown time, 1→2→3→remove→2 tasks, live edit, failed save+retry, DB rev 1 + follow-up `Hearing`/`Task` + correction rev 2), `b3-hearing-summary-{390,768,1440,200pct}.png`, `b3-hearing-correction-1440.png`. | **PASS** |
| **B4** | Product-wide Arabic copy audit across 16 areas; remove atomic/normalization/crypto/hash/ADR-0003/request-key/raw-version/server jargon & false persistence claims; consolidate ADR 0003 routine unscanned noise while keeping truthful `'لم يُفحص ضد الفيروسات'` on file detail & `/settings/operations` and distinct non-policy alerts; `SHA-256` & policy codes inside `DiwanDetailsDisclosure`; move upload `%` out of `aria-live`; `role="note"` on archived party banner. | 30+ components listed in inventory below (`document-types.ts`, `document-ui-helpers.ts`, `documents-view.tsx`, `document-detail-view.tsx`, `document-upload-form.tsx`, `scanner-capture-panel.tsx`, forms, modals, finance, imports, inbox, settings, `idempotency.ts`). | Unit (`shouldShowEverydayScanAlert` all 7 statuses + `null`/`undefined`), E2E (`t06-matters-failure-ux`, `t07`, `t08`, `t10`, `t11-documents`, `t11-remote-helper`, `t12-document-versions`, `t18-operations-s14`, `t09-t20-ux-copy-print`), `b4-documents-list-{390,768,1440,200pct}.png`, `b4-document-detail-{390,768,1440}.png`. | **PASS** |

---

## B4 Product-Wide Arabic Copy Inventory (All 16 Areas)

| Area | Source File(s) | Previous Copy | Reason | Replacement Copy | Proof |
|---|---|---|---|---|---|
| **Home** | `src/components/home/diwan-home-view.tsx` | «طباعة اليوم» button + `#printDay` task/money print layout | Partial print & privacy risk (B2) | Button removed; `#printHomeNotice` directs to «طباعة رول الجلسات» and «التقارير» | `t09-diwan-today` (104/104 `t09`), `b2-home-print-notice.pdf` |
| **Search & Matter form** | `src/components/matters/matter-form.tsx`, `src/components/proceedings/proceeding-form.tsx` | `يدعم التوحيد اللغوي للألف والهمزة`, `بعد التطبيع`, `تعارض في التعديل المتزامن`, `لمنع الحلقات الدائرية.`, `في ذاكرة الصفحة... ولم تُحفظ بعد` | Search/graph/concurrency jargon & ambiguous save state | `ابحث باسم الموكل`, `توجد قيود مطابقة/مشابهة، راجعها قبل الحفظ`, `البيانات اتعدلت من شاشة تانية`, `ولتجنب ربط القيد بنفسه أو بقيد تابع له.`, `ولم يتأكد حفظها بعد` (pre-commit conflict keeps `ولم تُحفظ بعد`) | `t06-matters-failure-ux` (19/19), `t09-t20-ux-copy-print` (12/12) |
| **Matter detail** | `src/components/matters/matter-detail-client.tsx` | `مجمّدة`, `بنفس مفتاح الطلب`, `على الخادم`, always-on linked doc scan badges | Internal retry jargon & routine scan spam | `طلب معلق`, `بنفس البيانات والسبب الأصلي`, badges gated via `shouldShowEverydayScanAlert` | `t09-t20-ux-copy-print` (12/12), `t07` (17/17) |
| **Parties & POA** | `src/components/parties/party-form.tsx`, `party-profile-client.tsx`, `poa-section.tsx`, `src/app/(app)/parties/[id]/edit/page.tsx` | `AES-256-GCM`, `خادمياً`, `نصاً صريحاً`, `التضارب المتزامن`, `role="alert"` on static archived banner, routine scan badges | Crypto/server jargon & misused alert role | `تُحفظ بيانات الهوية بشكل محمي ومشفّر، ولا يظهر الرقم الكامل إلا عند الطلب.`, `حفظ نسخة واحدة محدثة دون تعارض`, `role="note"`, gated scan badges | `t09-t20-ux-copy-print` (12/12), `t05` (16/16) |
| **Documents (list)** | `src/components/documents/documents-view.tsx`, `document-types.ts`, `document-ui-helpers.ts` | Yellow `documents-adr0003-banner`, per-row `NOT_SCANNED_POLICY` badges, repeated per-card `role="note"` device-retention box, `ADR 0003` ref, `border-[#206452/20]` | Repetitive alarm noise & invalid Tailwind syntax | Removed top banner & per-row routine badges; single concise `documents-safety-note` (`الملفات لا تُفحص ضد الفيروسات تلقائياً؛ تحقّق من مصدر الملف قبل تحميله أو فتحه (تفاصيل الحالة داخل صفحة المستند).`) + single `documents-device-retention-note`; `border-[#206452]/20`; `.pdf`-safe wrap | `t11-documents` (6/6), `t11` (15/15 non-remote), `b4-documents-list-{390,768,1440,200pct}.png` |
| **Documents (detail)** | `src/components/documents/document-detail-view.tsx` | `البيانات القانونية والتقنية للمستند`, inline `SHA-256` & `scanPolicyCode`, `الحجر الخاص`, `على الخادم.`, hover-only short `SHA-256` in version history, `%` inside `aria-live`, `border-[#206452/20]` | Technical clutter, jargon, hover-only data, SR chatter | Kept truthful `لم يُفحص ضد الفيروسات` badge + tightened notice; renamed `بيانات المستند`; moved `SHA-256` & policy codes + full version `ver.sha256` (`break-all select-all`) into `DiwanDetailsDisclosure` (`تفاصيل فنية للملف`); `'تعذر حفظ الملف مؤقتاً أثناء التحقق.'`; `%` outside `aria-live` | `t11-documents` (6/6), `t12-document-versions` (8/8), `b4-document-detail-{390,768,1440}.png` |
| **Documents (upload)** | `src/components/documents/document-upload-form.tsx` | `بصمة الملف (SHA-256)`, `الحجر الخاص`, unscanned suffix in success card, `%` inside `aria-live` | Hash/quarantine jargon, routine noise, SR chatter | `هذا الملف موجود بالفعل. تأكد قبل الحفظ كنسخة منفصلة.`, `'تعذر حفظ الملف مؤقتاً أثناء التحقق.'`, routine unscanned suffix removed, `%` outside `aria-live` | `t11-documents` (6/6), unit `t20-ux-copy-print` |
| **Scanner** | `src/components/documents/scanner-capture-panel.tsx` | `البصمة الرقمية`, `على الخادم`, `ولم تُحفظ بعد` (uncertain), routine queue badge | Hash/server jargon & ambiguous save state | `الملف المطابق`, `'تعذر تأكيد إلغاء جلسة المسح. اضغط «تحديث الحالة» للتأكد.'`, `'ولم يتأكد حفظها بعد'`, badge gated | `t11-remote-helper` (4/4, 0 flaky/skipped), unit |
| **Hearings & Result** | `src/app/(app)/hearings/[id]/result/hearing-result-client.tsx`, `hearings/[id]/page.tsx`, `hearing-list.tsx`, `{cancel,reschedule,schedule}-hearing-modal.tsx` | `عملية ذرية`, `جارٍ الحفظ الذري...`, `مفتاح الطلب`, `بنفس المفتاح`, `عدم يقين`, `المراجعة #1`, `ولم تُحفظ بعد`, narrower `حكم منهي للخصومة` | Dev/idempotency jargon & ambiguous uncertainty wording | Live `ملخص الجلسة` / `ملخص تصحيح النتيجة`, `حفظ النتيجة`/`حفظ التصحيح`/`جارٍ الحفظ…`, `تعذّر تأكيد الحفظ. أعد المحاولة بنفس الطلب...`, `ولم يتأكد حفظها بعد`, revision shown only when `> 1`, `لا توجد جلسة أخرى (انتهت الدعوى / حجز للحكم)` | `t08-hearings` (11/11), `t09-t20-ux-copy-print` (12/12), `t12` (8/8) |
| **Deadlines** | `src/components/deadlines/deadlines-view.tsx` | `تعارض في التعديل المتزامن`, `مجمّدة`, `بنفس المفتاح`, raw version numbers, always-on linked doc scan badges | Concurrency/key jargon & noise | `البيانات اتعدلت من شاشة تانية`, `طلب معلق`, `بنفس الطلب`, manual review warnings preserved, badges gated | `t09` (104/104) |
| **Tasks** | `src/components/productivity/tasks-view.tsx` | `مجمّدة`, `بنفس المفتاح`, `محفوظة محلياً`, `ولم تُحفظ بعد` (session expired) | Jargon & false local-persistence claim | `طلب معلق`, `بنفس الطلب`, truthful page-only copy (`ولم يتأكد حفظها بعد`) | `t09` (104/104) |
| **Money / Finance** | `src/components/finance/{finance-workspace,expenses-advances-section,fee-adjustment-section,mixed-receipt-section,opening-balance-section,transaction-refund-dialog,transaction-reversal-dialog}.tsx` | `مفتاح منع التكرار`, `بنفس المفتاح`, `الاحتفاظ بالمفتاح`, `إغلاق النافذة وتجاهل المفتاح`, `مجمّد`, `الخادم` | Key/server jargon | `بنفس الطلب`, `الاحتفاظ بالطلب`, `إغلاق النافذة وإلغاء الطلب`, `طلب معلق`, explicit retry-first + verify statement/ledger before starting new entry | `t13` (11/11), `t14` (4/4), `t15a` (4/4), `t15b` (5/5), `t15c` (5/5) |
| **Inbox** | `src/components/reminders/inbox-view.tsx` | `• الإصدار {rule.version}` | Raw DB version number | Removed suffix (version bump still enforced server-side & tested in DB) | `t10-reminders-inbox` (8/8) |
| **Reports / Court Roll** | `src/modules/operations/court-roll-{types,data,shared,template}.ts`, `court-roll-{sheet,workspace}.tsx` | `بصمة معاينة`, `بيانات ترويسة المكتب افتراضية أو غير مكتملة`, `ولا يُحفظ على الخادم أو في ذاكرة المتصفح.`, `يوجد` / `به` grammar | Hash/server jargon & spurious warning | `بيانات معاينة رول الجلسات غير صالحة.`, `اسم المكتب في الترويسة افتراضي.`, `ولا يُحفظ داخل النظام أو في المتصفح.`, `توجد` + `به`/`بهما`/`بها`, `«عرض الفترة»` vs `«تحديث المعاينة»` | `t09` (`t09-court-roll-printing`), `t16` (3/3), `court-roll` int |
| **Settings** | `src/components/settings/reference-settings-client.tsx`, `operations-status-client.tsx:1156` | `بنفس المفتاح`, `ولم تُحفظ بعد` (session expired), `تعارض في التعديل المتزامن`, `border-[#206452/20]` | Key jargon, ambiguous save state, invalid Tailwind class | `بنفس الطلب`, `ولم يتأكد حفظها بعد` (pre-commit conflicts stay `ولم تُحفظ بعد`), `البيانات اتعدلت من شاشة تانية`, `border-[#206452]/20` | `t06-matters-failure-ux` (19/19), `t18` (11/11) |
| **Shared / Auth** | `src/lib/idempotency.ts` | `مفتاح التكرار نفسه` | Internal mechanism jargon | `الطلب نفسه` / `طلب مشابه قيد التنفيذ حالياً` | Unit `t20-ux-copy-print` (68/68 files) |

### Intentional Exceptions (Left Untouched)
- **`src/components/settings/operations-status-client.tsx`** — Administrator diagnostics (`ops-scan-badge`, `ADR 0003`, `ClamAV`, `NOT_SCANNED_POLICY`) intentionally preserved.
- **`src/app/settings/security/security-client.tsx`** — Technical security diagnostics intentionally preserved.
- **`src/app/login/page.tsx`** — WebAuthn passkey (`مفتاح المرور`), biometric (`البصمة`), and remote-logout (`على الخادم`) copy intentionally preserved (covered by `remembered-browser.spec.ts:623`).
- **`src/components/command-palette.tsx:259`** — `مفتاح الإدخال` means keyboard Enter key.
- **`src/modules/finance/finance-service.ts:150-179`** — Internal `ADR 0004` server guard messages preserved for API test compatibility.
- **`src/modules/operations/export-data.ts` & `print-templates.ts`** — Non-roll report contact headers intentionally preserved.
- **`src/app/api/home/print-tasks/route.ts`, `home-overview-service.ts`, `src/lib/home-print-consistency.ts`** — Backend API/helpers/tests preserved per B2 scope.
- **`src/modules/scanner/windows-twain-adapter.ts` & `scanner-remote-service.ts`** — Adapter integrity/SHA-256 verification errors are operational diagnostics.
- **`src/modules/*-types.ts` & `validation.ts` Zod schemas** — API-level `idempotencyKey` validation strings preserved.
- **Pre-existing out-of-scope note:** `src/components/home/diwan-home-view.tsx:101-121` `matterKindLabel` checks legacy enum names instead of `LITIGATION|CONSULTATION|CONTRACT|OTHER` (logged for separate follow-up; not modified in Swarm B).
- **Deferred `P2`:** `src/components/documents/document-upload-form.tsx:1001` upload-queue `.sort()` order preserved to avoid breaking `queue-ready-link-0/1` index assertions in `t11-documents.spec.ts`.

---

## Sibling Integration & Overlap Risks (A / B / C / D)
Swarm B worked strictly against `origin/main` (`1c800777756ea661f8519f27475da68b385ca47b`) with zero cross-branch imports, merges, or cherry-picks. Do **not** assume A/B/C/D integrate cleanly until separately merged and tested by the owner. Likely overlapping files requiring careful merge review:
- **With A (scheduling & inline party):** `hearing-result-client.tsx`, `hearing-ui-types.ts`, `{cancel,reschedule,schedule}-hearing-modal.tsx`, `matter-form.tsx`, `proceeding-form.tsx`, `party-form.tsx`, `party-profile-client.tsx`, `poa-section.tsx`.
- **With C (date components):** `hearing-result-client.tsx`, `deadlines-view.tsx`, `tasks-view.tsx`, `matter-form.tsx`, `proceeding-form.tsx`, `court-roll-workspace.tsx`.
- **With D (lifecycle, visibility, recovery):** `matter-detail-client.tsx`, `documents-view.tsx`, `document-detail-view.tsx`, `diwan-home-view.tsx`, `hearing-result-client.tsx`, `deadlines-view.tsx`, `tasks-view.tsx`, `reference-settings-client.tsx`.
- **Shared docs & generated planning bundle:** `DESIGN.md`, `docs/SCREENS.md`, `outputs/LawOffice-OS-Master-Plan.md`, `outputs/LawOffice-OS-Planning-Kit.zip`, `outputs/Planning-Validation.json` (regenerate `outputs/` via `Build-PlanningKit.ps1` after integrating sibling branches).

---

## Database, Migration & Rollback Impact
- **Prisma schema / migrations:** **None** (zero changes to `prisma/schema.prisma` or `prisma/migrations/`).
- **OfficeSettings data:** Read-only select narrowed to `{ officeName: true }` in `court-roll-data.ts`; zero DB writes or personal data changes.
- **Rollback:** Safe single-revert of `feature/t20-ux-copy-print` commits on `main` (pure UI/copy/template/test changes; zero persisted data migration to unwind).

---

## Verification Results

### Local Verification on `CHECKPOINT_SHA_2` (`30156ecda6ae6d323728fc2711b23236318107cd`, `D:\Diwan-T20-UX-B`)
*Isolated PostgreSQL `diwan-t20-ux-b-pg-test` (`127.0.0.1:15442`, `postgres:16.8-alpine`, `--tmpfs`), unique loopback ports `3603`–`3634`, `Local\DiwanT20HeavyChecks` mutex respected throughout. Container removed cleanly after `R-3`.*

| Check | Command / Port | Exit | Result / Totals | Duration | Log (`D:\Diwan-T20-UX-B-Artifacts\logs\`) |
|---|---|---|---|---|---|
| ESLint | `npm.cmd run lint` | `0` | 0 errors, 3 pre-existing warnings (`generate-release-baseline.mjs`, `scheduling-prod-fixes.test.ts`, `t16-export-bugfixes.test.ts`) | `112.3s` | `r2/lint.log` |
| TypeScript | `npm.cmd run typecheck` | `0` | Clean | `27.1s` | `r2/typecheck.log` |
| Unit tests | `npm.cmd test` | `0` | 68/68 files, **966 passed \| 3 skipped (969)** | `357.2s` (Vitest `354.80s`) | `r2/unit.log` |
| Production build | `NODE_ENV=production npm.cmd run build` | `0` | Built + `release-identity.json` written | `80.4s` | `r2/build.log` |
| CI image pins (unit) | `node --test .github/scripts/ci-images.test.mjs` | `0` | **3/3 passed** | `0.5s` | `phase4-r2/ci-images-unit.log` |
| CI image fallback (shell) | `bash .github/scripts/test-ci-images.sh` | `0` | **PASS** (both GHCR pins verified) | `9.5s` | `phase4-r2/ci-images-sh.log` |
| Integration shard 1/2 | `npm.cmd run test:integration -- --shard=1/2` | `1` | 27/30 files, 266/277 tests; 3 parallel Docker/DB timeout files retried sequentially in `R-0` below | `4783.9s` (Vitest `4778.78s`) | `r2/int-shard-1.log` |
| Integration shard 1 seq retry (`R-0`) | `vitest run --fileParallelism=false` (3 timed-out files) | `1` | 2/3 files, **62/63 passed**: `t19-backup-restore.test.ts` (22/22, `2057.2s`), `migration-upgrade.test.ts` (40/40, `946.8s`); `prev-release-53-to-54-recovery.test.ts` **local timeout** (`420000ms` cap, `482482ms` total file time, 0 assertion errors — **PASS in CI `Integration Tests (1/2)`**) | `3518.1s` (Vitest `3511.14s`) | `phase4-r2/int-shard1-seq-3.log` |
| Integration shard 2/2 | `npm.cmd run test:integration -- --shard=2/2` | `0` | **30/30 files, 310/310 passed** | `1078.5s` (Vitest `1072.54s`) | `r2/int-shard-2.log` |
| E2E `t03` (`R-1`) | `npm.cmd run test:e2e:t03` | `0` | **28/28 passed** | `270.6s` | `phase4-r2/e2e-t03.log` |
| E2E `t04` (`R-1`) | `npm.cmd run test:e2e:t04` | `1` | **92/93 passed**; 1 transient timing flake in `t04-10-diwan-shell.spec.ts:685` (`V04a:`), passed on targeted retry & CI `E2E (t03-t05)` | `830.2s` | `phase4-r2/e2e-t04.log` |
| E2E `t04 V04a` retry (`R-2`) | `npm.cmd run test:e2e:t04 -- t04-10-diwan-shell.spec.ts -g 'V04a:'` (`3604`) | `0` | **1/1 passed** | `27.5s` (`26.6s` PW) | `phase4-r2/e2e-t04-v04a-retry.log` |
| E2E `t05` (`R-1`) | `npm.cmd run test:e2e:t05` | `0` | **16/16 passed** | `160.9s` | `phase4-r2/e2e-t05.log` |
| E2E `t06` (`R-1`) | `npm.cmd run test:e2e:t06` | `0` | **39/39 passed** (includes `t06-matters-failure-ux` 19/19 in `r2/e2e-t06-failure-ux.log`) | `448.8s` | `phase4-r2/e2e-t06.log` |
| E2E `t07` (`R-1`) | `npm.cmd run test:e2e:t07` | `0` | **17/17 passed** | `217.6s` | `phase4-r2/e2e-t07.log` |
| E2E `t08` (`r2`) | `npm.cmd run test:e2e:t08` (`3608`) | `0` | **11/11 passed** | `171.0s` | `r2/e2e-t08.log` |
| E2E `t09-uxb` (`r2`) | `npm.cmd run test:e2e:t09 -- t09-t20-ux-copy-print.spec.ts` (`3609`) | `0` | **12/12 passed** + 22 `after-r2` artifacts captured | `171.3s` | `r2/e2e-t09-uxb.log` |
| E2E `t09` full (`R-2`) | `npm.cmd run test:e2e:t09` (`3609`) | `0` | **104/104 passed** (includes `t09-court-roll-printing`, `t09-diwan-today`, `t09-t20-ux-copy-print`) | `1690.5s` (`28.2m` PW) | `phase4-r2/e2e-t09.log` |
| E2E `t10` (`r2`) | `npm.cmd run test:e2e:t10` (`3610`) | `0` | **8/8 passed** | `114.8s` | `r2/e2e-t10.log` |
| E2E `t11` (`R-2`) | `npm.cmd run test:e2e:t11` (`3611`) | `0` | **15 passed \| 4 skipped** (the 4 `t11-remote-helper` specs run separately below; includes `t11-documents` 6/6) | `169.4s` | `phase4-r2/e2e-t11.log` |
| E2E `t11-remote-helper` (`R-2`) | `SCANNER_ADAPTER_MODE=remote_windows_helper` (`3634`) | `0` | **4/4 passed** (`expected=4, skipped=0, unexpected=0, flaky=0`, `81376.5ms`) | `82.8s` | `phase4-r2/e2e-t11-remote-helper.log` |
| E2E `t12` (`r2`) | `npm.cmd run test:e2e:t12` (`3612`) | `0` | **8/8 passed** | `207.1s` | `r2/e2e-t12.log` |
| E2E `t13` (`R-2`) | `npm.cmd run test:e2e:t13` (`3613`) | `0` | **11/11 passed** | `150.6s` | `phase4-r2/e2e-t13.log` |
| E2E `t14` (`R-2`) | `npm.cmd run test:e2e:t14` (`3614`) | `0` | **4/4 passed** | `67.5s` | `phase4-r2/e2e-t14.log` |
| E2E `t15a` (`R-3`) | `npm.cmd run test:e2e:t15a` (`3615`) | `0` | **4/4 passed** | `57.3s` | `phase4-r2/e2e-t15a.log` |
| E2E `t15b` (`R-3`) | `npm.cmd run test:e2e:t15b` (`3616`) | `0` | **5/5 passed** | `70.7s` | `phase4-r2/e2e-t15b.log` |
| E2E `t15c` (`R-3`) | `npm.cmd run test:e2e:t15c` (`3617`) | `0` | **5/5 passed** | `75.2s` | `phase4-r2/e2e-t15c.log` |
| E2E `t16` (`R-3`) | `npm.cmd run test:e2e:t16` (`3620`) | `0` | **3/3 passed** | `41.3s` | `phase4-r2/e2e-t16.log` |
| E2E `t17` (`R-3`) | `npm.cmd run test:e2e:t17` (`3621`) | `0` | **18/18 passed** | `289.2s` | `phase4-r2/e2e-t17.log` |
| E2E `t18` (`R-3`) | `npm.cmd run test:e2e:t18` (`3622`) | `0` | **11/11 passed** | `87.1s` | `phase4-r2/e2e-t18.log` |
| E2E `passkey` (`R-3`) | `PLAYWRIGHT_PASSKEY_PORT=3623 npm.cmd run test:e2e:passkey` | `0` | **19/19 passed** | `118.9s` | `phase4-r2/e2e-passkey.log` |
| T19 backup/restore drill (`R-3`) | `npm.cmd run ops:drill:t19` | `0` | **`VERIFIED`** (`drill-20261230T210501Z-c21c03`, `bkp-20261230T210513Z-2124d53f`, `gitRevision=30156ecda6ae6d323728fc2711b23236318107cd`, `rpoGapSeconds=13`, `rtoDurationSeconds=42`, `scriptDurationSeconds=5`, `verifiedFileCount=2`, `verifiedBytes=2998`, `identitiesVerifiedCount=2`, login/recovery/session-revocation/PDF-finance/jobs-blocked all `true`) | `79.1s` | `phase4-r2/ops-drill-t19.log` |
| `ops:verify:t18` (`linux/amd64`, `linux/arm64`) | N/A locally | **`NOT RUN`** | Windows host unsupported: `ops/scripts/verify-t18-compose.mjs:285` spawns `python3` with POSIX `pty.openpty()`. Verified via GitHub Actions `Release Verify (linux/amd64)` & `Release Verify (linux/arm64)` (`pass`). | — | PR #53 CI |
| Planning package validation | `mcr.microsoft.com/powershell:7.4-ubuntu-22.04` (`Validate-AntigravityKit`, `Validate-AgencyAgentRouting -VerifyInstalled`, `Update-AgencyAgentPrompts`, `Build-TaskPromptIndex`, `Build-PlanningKit`) | Run immediately before commit | Earlier run on `35f9e448` passed (23 task cards, 7 skills, 0 issues, 0 broken links); final run & exact exit/CI URL recorded in PR #53 body. | — | `logs/planning-validation-pwsh7.log` |

**Honest local timing limits (not hidden):**
- `tests/integration/prev-release-53-to-54-recovery.test.ts` timed out locally at its hardcoded `420000ms` cap (`482482ms` total file time, zero assertion failures) under Windows Docker overhead; passed cleanly in CI `Integration Tests (1/2)` on `30156ec`.
- `tests/e2e/t04-10-diwan-shell.spec.ts:685` (`V04a:`) flaked once during the initial `R-1` full `t04` run (`92/93`); passed standalone (`1/1`, `26.6s`) in `R-2` and in CI `E2E (t03-t05)` on `30156ec`.
- GitHub Actions on code checkpoint `30156ec` passed **16/16 jobs** (`Planning package validation` run `52778518409` + `CI` run `52778518415`). Exact final-head CI/planning status and job URLs are documented in PR #53's body.

### Prohibited Actions Confirmation
- `D:\Lawyer`, `D:\Lawyer\work\uxd`, PR #50 (`feature/t20-encrypted-backup-replication`), `D:\Diwan-T20-Backup`, and sibling containers/locks were **not** modified or stopped.
- No force push, direct push to `main`, merge, auto-merge, deployment, hardware printing/scanning, live credentials, real client data, Docker prune, or T21 work occurred.
- No secrets, private PDFs, screenshots, `.env.test`, or `test-results/` were committed to Git.

## Owner Verification Steps
1. Open `/agenda` → click «طباعة رول الجلسات» → verify single configured office heading, zero contact/lawyer lines, blank `رول`/`القرار` cells, pure B&W browser print (`Ctrl+P`) and PDF download.
2. Open `/` → confirm «طباعة اليوم» is absent beside «وضع المحكمة» across breakpoints, and `Ctrl+P` shows only the clean white privacy-safe pointer notice.
3. Open a scheduled hearing's result page → confirm empty state omits «ملخص الجلسة», fill decision/date/tasks (1, 2, 3, edit, remove) → confirm live card updates cleanly without premature success wording → save and open correction mode to confirm next hearing/tasks are omitted from «ملخص تصحيح النتيجة».
4. Open `/documents` → verify no yellow top banner, no per-card routine scan badges, single safety + device-retention notice above cards, clean wrapping at 200% zoom, and full `لم يُفحص ضد الفيروسات` + collapsed `SHA-256` disclosure inside `/documents/[id]`.
5. Note: T20 real lawyer pilot observation and sign-off remain a separate task; this submission covers Swarm B usability fixes only.
