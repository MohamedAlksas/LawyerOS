# T20 Pilot Scenarios — Setup, Expected Outcomes & Verification Status

> Every scenario distinguishes **Technical Dry Run (by Gemini on disposable DB — 17/17 PASS)** from **Actual Lawyer Observation (Phase B — NOT RUN)**.
> Dry-run evidence JSON: `D:\LawOffice-T20-Evidence\dry-run-results.json` (run `2026-12-26T22:55Z`).

| Scenario ID | Linked Case | Training Session | Setup / Target Data | Actions | Expected Outcome | Technical Dry-Run Status | Actual Lawyer Observation |
|---|---|---|---|---|---|---|---|
| `SC-01` | `T20-TC-02` | Session 1 | `H1` (`10:00`), `H2` (`null` / appeal), `H3` (`11:30`, `M2`) | Open `/today` and `/agenda`; identify today's hearings and unknown time | All three today hearings visible; `H2` explicitly displays `الساعة غير محددة` (never midnight/09:00) | **PASS** (`DR-02-TODAY-UNKNOWN-TIME`, `DR-03-AGENDA-MONTH-COURT`) | `NOT RUN` |
| `SC-02` | `T20-TC-02` | Session 1 | `P1` (client in `M1` & `M2`), `P2` (similar-name opponent in `M2`), `PR1A` + `PR1B`, `SL1` | Search `P1`, open `M1`, distinguish `PR1A` (`1420/2026`) vs `PR1B` (`518/2026`), read paper location `T20-01` | Correct Matter/Proceeding selected without merging `P1`/`P2`; paper location visible | **PASS** (`DR-04-SEARCH-MIXED`, `DR-05-MATTER-PROCEEDING-PAPER`) | `NOT RUN` |
| `SC-03` | `T20-TC-03` | Session 2 | `H1` (`SCHEDULED`, `PR1A`) | Open hearing result form, record synthetic result + next date + follow-up task | Atomic save: result, single next hearing, and task appear together once | **PASS** (UI check `DR-09-HEARING-RESULT-UI`; atomic save covered by `t08` E2E) | `NOT RUN` |
| `SC-04` | `T20-TC-03` | Session 2 | `H7` (past hearing with pre-recorded synthetic result) | Correct saved result with explicit reason; inspect revision history | Prior decision preserved alongside new revision and reason | Covered by existing `t08` E2E suite (seeded `H7` verified in `DR-00-SEED`) | `NOT RUN` |
| `SC-05` | `T20-TC-04` | Session 3 | `D1` (20-page PDF), `D2` (JPEG copy), local fixture bundle | Preview/download 20-page PDF, verify `لم يُفحص ضد الفيروسات`, upload phone image, distinguish copy vs original | HTTP 200 authenticated download, exactly 20 pages, original location clearly separate | **PASS** (`DR-08-DOC-20PAGE-AUTH-DOWNLOAD`: HTTP `200`, `20` pages, unscanned notice visible) | `NOT RUN` |
| `SC-06` | `T20-TC-04` | Session 3 | `D4` (`v1` + `v2`), `T20-ملف-مرفوض-للتدريب.exe`, `v3` candidate PDF | Attempt `.exe` upload (observe rejection), then upload `v3` on `D4` | `.exe` rejected cleanly without affecting ready files; `v1`, `v2`, `v3` all remain immutable | Covered by existing `t11`/`t12` E2E suites (seeded `D4` v1+v2 verified in `DR-00-SEED`) | `NOT RUN` |
| `SC-07` | `T20-TC-04` | Session 4 | `M1` finance (`10k/4k/6k`, `750`, `2k/500/1.5k`) | Inspect three separate buckets, toggle privacy masking, open `/reports` and print statement | Exact balances `6,000`, `750`, `1,500` EGP; masking hides summaries (`••••`); print PDF clean | **PASS** (`DR-06-FINANCE-SEPARATION`, `DR-07-PRIVACY-MASKING`, `DR-10-PRINT-MEDIA`) | `NOT RUN` |
| `SC-08` | `T20-TC-04` | Session 4 | `M2` finance (`5,000` agreement, `1,000` payment earmarked for reversal) | Locate reversal workflow with reason; verify no direct edit/delete of posted ledger entry | Opposing reversal entry releases allocation and restores `5,000` due without touching `M1` | Covered by existing `t15a` E2E suite | `NOT RUN` |
| `SC-09` | `T20-TC-05` | Session 5 | Browser-level offline emulation & intercepted response retry | Simulate lost connectivity during save, uncertain response, retry with same idempotency key | Offline notice visible; no duplicate hearing/task/payment/document created | **PASS** (`FAIL-A-OFFLINE-EMULATION`; idempotent retry covered by `t08`/`t13` E2E) | `NOT RUN` |
| `SC-10` | `T20-TC-05` | Session 5 | Two isolated browser contexts on `M4`, revoked session, printed dated schedule | Trigger concurrent stale-version edit, mid-session revocation, follow paper fallback checklist | Conflict prevents silent overwrite; revoked session blocked immediately (`401`); printed schedule includes issue date/time | **PASS** (`FAIL-DE-TWO-DEVICE-CONFLICT`, `FAIL-H-SESSION-REVOKED` HTTP `401`); physical 2-device test `NOT RUN` | `NOT RUN` |

## Safe Failure & Two-Device Drills Matrix (A–J)

| Drill | Description | Technical Verification Method | Observed Result | Physical / Live Observation |
|---|---|---|---|---|
| **A** | Connection loss during save | Playwright `context.setOffline(true)` inside isolated context (host network untouched) | **PASS** (`navigator.onLine`: `true → false → true`) | `NOT RUN` |
| **B** | Request reaches server, response interrupted | Covered by existing idempotent retry tests (`t08`, `t11`, `t13`) | Verified by existing E2E suites | `NOT RUN` |
| **C** | Retry after uncertain result | Same idempotency key returns prior committed entity without duplication | Verified by existing E2E suites + live seed idempotency | `NOT RUN` |
| **D** | Two independent browser contexts open same Matter | Dual Playwright `BrowserContext` sessions in `run-technical-dry-run.ts` | **PASS** (Server Actions handle updates; `PATCH` API returns `404`) | `NOT RUN` (real 2 physical devices pending) |
| **E** | Stale version conflict | Server Action optimistic `expectedVersion` guard verified by `t06`/`t08` suites | Verified by existing E2E suites | `NOT RUN` |
| **F** | Navigating away from unsaved form | Existing UI dirty-form / memory preservation behavior (`t04`/`t08` E2E) | Verified by existing E2E suites | `NOT RUN` |
| **G** | Failed document upload recovery | Timeout/abort/rejected-file tests (`t11-upload-timeout-regression`, `t12-version-upload-timeout-regression`) | Verified by existing E2E suites | `NOT RUN` |
| **H** | Session termination mid-operation | Server-side session deletion immediately blocks `/api/documents/:id/content` | **PASS** (`HTTP 401`) | `NOT RUN` |
| **I** | Using printed schedule during outage | Printable A4 checklist (`DAILY-RECONCILIATION-AR.md`) & `/reports` PDF print media | **PASS** (`185,859` B valid `%PDF-` generated) | `NOT RUN` |
| **J** | Reconciling changes after connectivity returns | Checklist + transfer table in `DAILY-RECONCILIATION-AR.md` + non-destructive rerun test | Verified (`createdInThisRun: 0` on persistent DB rerun) | `NOT RUN` |

## Responsive & Accessibility Dry-Run Results (`run-technical-dry-run.ts`)

| Check ID | Viewport / Condition | Actual Observed Result | Status | Screenshot Evidence |
|---|---|---|---|---|
| `A11Y-DESKTOP-1440` | `1440×900`, `100%` & `200%` text scaling, keyboard `Tab` | `homeOverflow100=false`, `reportsOverflow=false`, `zoom200Overflow=false (1440/1440)`, `focusTag=BUTTON outline=3px` (see `T20-DR-01` P3 note) | **PASS** | `a11y-home-200pct-1440.png` |
| `A11Y-MOBILE-390` | `390×844`, `prefers-reduced-motion: reduce`, long Arabic title `M3` | `homeOverflow=false`, `m3LongTitleOverflow=false`, `osReducedMotion=true` | **PASS** | `a11y-home-390.png`, `a11y-m3-long-title-390.png` |
| `A11Y-TABLET-768` | `768×1024` | `homeOverflow=false` | **PASS** | `a11y-home-768.png` |
| Physical devices | Real phone/tablet | Hardware not attached/approved in Phase A | `NOT RUN` | — |
| Screen reader (NVDA/VoiceOver) | Assistive technology | Manual SR session not run in Phase A | `NOT RUN` | — |
