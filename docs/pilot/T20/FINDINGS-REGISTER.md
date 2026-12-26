# T20 Prioritized Findings Register

> **Rule:** Never invent findings. Keep **Technical Dry-Run Findings** strictly separate from **Actual Lawyer Observation Findings**.
> **Do not auto-fix application defects inside T20 Phase A.** Any application defect discovered during preparation or observation requires a separate owner-authorized remediation task.

## Severity Definitions (`docs/REVIEW_PROTOCOL.md` aligned)

| Severity | Meaning | Blocking Impact |
|---|---|---|
| **P0** | Risk of data loss, incorrect financial posting, confidentiality breach, or critical operational failure | Immediately blocks pilot / merge / operation |
| **P1** | A core daily workflow cannot be completed reliably | Must be resolved before milestone acceptance |
| **P2** | Significant confusion, unnecessary effort, or repeated assistance required (with workaround) | Recorded for owner prioritization |
| **P3** | Cosmetic or lower-impact usability improvement | Backlog item |

## 1. Technical Dry-Run Findings (Gemini — Phase A)

> *No P0, P1, or P2 application defects were observed during the 17/17 Chromium technical dry run (`D:\LawOffice-T20-Evidence\dry-run-results.json`). Two minor P3 visual/copy polish items were observed during screenshot inspection and are logged below without modifying `src/`.*

| Finding ID | Date | Scenario ID | Device | Screen | Actual Behavior | Expected Behavior | User Impact | Reproduction Steps | Assistance Required | Evidence Ref | Severity | Priority | Proposed Correction | Responsible Party | Status | Retest Result | Owner Decision |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `T20-DR-01` | 2026-12-27 | `A11Y-DESKTOP-1440` | Desktop `1440×900` (emulated `200%` root font scale) | Home `/` | At `root font-size: 32px` (`200%`), top search input narrows and clips placeholder to `"اب..."`, and the left `"يحتاج انتباهك"` alert card wraps tightly word-per-line. Horizontal overflow remains `false` (`1440/1440`) and controls stay reachable. | More comfortable column stacking/min-width for header search and alert panel at `200%` text scaling. | Minor visual tightness only at `200%` zoom; no loss of functionality or horizontal overflow. | Load `/` at `1440×900`, set `document.documentElement.style.fontSize = '32px'`. | N/A (technical check) | `D:\LawOffice-T20-Evidence\screenshots\a11y-home-200pct-1440.png` | `P3` | Low | Consider a separate scoped CSS refinement allowing header search to span or collapse cleanly and widening/stacking the alert column above ~`160%` zoom. | Future owner-authorized UI PR | `OPEN (BACKLOG)` | `NOT RUN` | `PENDING` |
| `T20-DR-02` | 2026-12-27 | `DR-01-LOGIN-MFA-RTL` | Desktop `1440×900` | Home `/` | Alert counter strings render `"يوجد 1 موعداً قانونياً في حالة مسودة تحتاج مراجعة واعتماداً يدوياً"` and `"يوجد 1 مهمة متأخرة عن تاريخ استحقاقها"`. | Natural Arabic singular phrasing (`"يوجد موعد قانوني واحد..."` / `"توجد مهمة متأخرة واحدة..."`). | Pure Arabic grammar polish; meaning remains clear and accurate. | Seed `1` draft deadline and `1` overdue task, open `/`. | N/A (technical check) | `D:\LawOffice-T20-Evidence\screenshots\dryrun-home-1440.png` | `P3` | Low | Apply Arabic plural/singular formatting helper in the home alert summary copy in a future scoped UI copy PR. | Future owner-authorized UI PR | `OPEN (BACKLOG)` | `NOT RUN` | `PENDING` |

## 2. Actual Lawyer Observation Findings (Phase B — Empty)

> **Status:** `NOT RUN — Awaiting actual observed participation by the project owner's father.`

| Finding ID | Date | Scenario ID | Device | Screen | Actual Behavior | Expected Behavior | User Impact | Reproduction Steps | Assistance Required | Evidence Ref | Severity | Priority | Proposed Correction | Responsible Party | Status | Retest Result | Owner Decision |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| *None recorded yet — awaiting real pilot sessions.* | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — | — |
