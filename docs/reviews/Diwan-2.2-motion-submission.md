# Diwan 2.2 — Motion and interaction on PR #41

## Scope and ownership

This update adds restrained presentation-only motion and interaction feedback on top of the Diwan 2.1 baseline (`f77c57d6755aa543cbcb762353dae72292ddec5c` on `feature/diwan-2-1`, targeting `main` at `9ba5bafecda38b10a2d52f6c059cda18526f89a0` after PR #40). It keeps PR #41 as a draft, adds **zero npm dependencies**, and introduces **no backend, authentication, storage, backup, finance, database schema, or CI workflow changes**.

**One-time routing exception:** Per the owner's assignment (`D:\Lawyer\work\diwan-usability-review\Gemini-PR41-Motion.md`), this work was implemented and verified in a single Gemini session with **zero subagents** (no native child invocations, browser agents, parallel sessions, or delegated reviewers). Agent policy, routing JSON, validators, and installed agent assets were left unchanged. Owner review remains pending.

See PR #41 for the final pushed commit SHA, GitHub Actions run links, tested merge-commit parents, and post-push CI results.

## References and skills read

- Project docs: `AGENTS.md`, `PRODUCT.md`, `GLOSSARY.md`, `docs/PRD.md`, `DESIGN.md`, `docs/SCREENS.md`, `GEMINI.md`, `docs/GIT_WORKFLOW.md`, `docs/REVIEW_PROTOCOL.md`, `docs/reviews/Diwan-2.1-submission.md`, `package.json`, `.github/workflows/ci.yml`, `.github/workflows/planning-validation.yml`.
- Next.js local docs: `node_modules/next/dist/docs/01-app/01-getting-started/05-server-and-client-components.md`, `node_modules/next/dist/docs/01-app/01-getting-started/11-css.md`.
- Local project skills: `.agents/skills/lawoffice-arabic-ui/SKILL.md`, `.agents/skills/lawoffice-testing/SKILL.md`, `.agents/skills/lawoffice-delivery/SKILL.md`.

## Motion tokens and reduced-motion enforcement

- Reuses local CSS, inline SVG, and the Web Animations API (`element.animate()` / `document.getAnimations()`) with `cubic-bezier(0.16, 1, 0.3, 1)` and `DESIGN.md` durations (150–180 ms press/filters, 260 ms active indicator, 280 ms arrival, 240 ms slide, 290 ms dialog, 310 ms sheet, 155–160 ms exit, 220 ms toast enter / 160 ms toast exit, 340 ms progress, 320 ms SVG checkmark).
- Both `[data-diwan-reduced-motion="true"]` and `@media (prefers-reduced-motion: reduce)` enforce `animation: none !important; animation-duration: 0ms !important; transition: none !important; transition-duration: 0ms !important; scroll-behavior: auto !important;` in `src/app/globals.css`.
- `src/components/diwan-preferences.tsx` applies `data-diwan-reduced-motion="true"` before calling `document.getAnimations()` `.cancel()`, immediately halting in-flight WAAPI/CSS/SVG movement without persisting preferences to web storage.
- Final UI states never depend on `animationend` or `transitionend` (`DiwanDisclosure` includes a 190 ms safety timer). Print and PDF rules force `animation: none !important; transition: none !important;`.

## Checklist coverage (items 1–25)

| # | Surface | Component path(s) | Change / verified reuse | Evidence |
|---|---------|-------------------|-------------------------|----------|
| 1 | Login / Verify | `src/app/login/page.tsx`, `src/app/verify/page.tsx` | Brief `.diwan-logo-enter` (200 ms) and `.diwan-login-enter` (220 ms) without delaying inputs, autofocus, errors, or OTP. | `t03` (28/28), `login-*.png` |
| 2 | Home | `src/components/home/diwan-home-view.tsx` | `.diwan-secondary-arrive` on secondary sections only; hero/urgent immediate; `useSlidingIndicator` on office tabs; pin-pop; `useNewItemIds` on activity; checkmark gated by `!isReducedMotion`. | `t09` `D2-04` (2/2), `D2-R1-R10` (2/2), `home-*.png` |
| 3 | Desktop rail | `src/components/desktop-sidebar.tsx` | Reused existing `useSlidingIndicator(activeDest?.id ?? null)`; inherits live-rect interruption and zero-rect guard from upgraded hook. | `t04` `D2-01`/`D2-07`, `home-keyboard-focus-1440.png` |
| 4 | Mobile bottom nav | `src/components/mobile-bottom-nav.tsx`, `src/components/app-shell.tsx` | `.diwan-mobile-press` animates only inner `.diwan-nav-icon` so 44×44 touch targets never move; active icon scale; `aria-expanded` + `.diwan-quick-add-plus`. | `t04` `V05`, `home-390.png` |
| 5 | Central Add | `src/components/app-header.tsx` | `.diwan-quick-add-plus` rotation; `useAnimatedPresence(quickAddOpen, 155)`; explicit `{!isQuickAddClosing && <Dialog.Overlay />}` for synchronous scroll unlock + sibling exit fade; rapid reopen focus handling. | `t04` `V04`, `t09-diwan-motion` (8/8) |
| 6 | Agenda tools | `src/components/productivity/agenda-view.tsx` | `DiwanDisclosure` for `#agenda-extra-tools` with `alwaysVisibleQuery="(min-width: 1024px)"`, `inert` on close, rapid reversal height continuity, and 190 ms safety fallback. | `t09-diwan-motion` (390/768/1440), `agenda-390.png` |
| 7 | Agenda range | `src/components/productivity/agenda-view.tsx` | `useSlidingIndicator(normalizedRangeView)` behind `list`/`day`/`week`/`month` buttons; native focus and `aria-pressed` intact. | `t09-diwan-motion` (`activeCount >= 1`), `agenda-*.png` |
| 8 | Calendar | `src/components/productivity/agenda-view.tsx`, `src/components/productivity/diwan-month-navigator.tsx` | RTL-logical month slides (`.diwan-month-slide-next`/`.diwan-month-slide-prev` in agenda toolbar + card arrows via `stepPeriod`; stable-node WAAPI slide in `DiwanMonthNavigator` with `setSlideState` reset and sticky-header vertical clearance on Jump Today). | `t09` `R03a-1` (3/3), `t09-diwan-motion` (8/8) |
| 9 | Matters pins | `src/components/matters/matter-list-client.tsx`, `src/components/matters/matter-detail-client.tsx` | `useSlidingIndicator(quickTab)`, `.diwan-pin-pop` feedback aligned to pin state, `DiwanDisclosure` for `#matters-advanced-filters`, `.diwan-popover-in` on client picker. | `t06` (38/38), `t07` (17/17) |
| 10 | Matter detail tabs | `src/components/matters/matter-detail-client.tsx` | Reused upgraded `useSlidingIndicator(activeTab)`; all tabs, keyboard behavior, and compact `<select>` preserved. | `t06` (38/38), `matter-detail-390.png` |
| 11 | Matter management | `src/components/matters/matter-detail-client.tsx` | `DiwanDisclosure` for `#matter-management`; `archive-matter-modal` focus trap, Escape return, paper location, and quick actions preserved. | `t09-diwan-motion` (390/768/1440), `t07` (17/17) |
| 12 | Hearings | `src/components/hearings/hearing-list.tsx`, `src/components/matters/matter-detail-client.tsx`, `src/app/(app)/hearings/[id]/result/hearing-result-client.tsx` | `DiwanDetailsDisclosure` for revision/note histories (`duration-[180ms]`), `.diwan-pressable` on row controls; routes and identifiers unchanged. | `t08` (10/10) |
| 13 | Hearing result | `src/app/(app)/hearings/[id]/result/hearing-result-client.tsx` | Spinner during submit; `<DiwanCheckmark dataTestId="hearing-result-success-check" />` only on confirmed server success; drafts, errors, uncertainty, offline recovery, and `returnTo` preserved. | `t08` (10/10), `t09-diwan-motion` (8/8) |
| 14 | Tasks | `src/components/productivity/tasks-view.tsx` | `<DiwanCheckmark />` only on confirmed `completeTaskAction` success (`justCompletedTaskIds`), cleared on reopen; no strike-through or closure of legal deadlines. | `t09` (all task tests), `t09-diwan-motion` (8/8) |
| 15 | Documents transition | `src/lib/document-preview-transition.ts`, `src/components/documents/documents-view.tsx`, `src/components/documents/document-detail-view.tsx` | Ephemeral in-memory rect/UUID store (4000 ms TTL, consume-once, clears on `lawoffice:session-ended`, zero confidential data). Fade fallback when origin is absent. | `diwan-motion.test.ts` (10/10), `t11` (6/6), `t12` (6/6) |
| 16 | File selection | `src/components/documents/document-upload-form.tsx` | `.diwan-dropzone-active` on supported drag/drop, `useNewItemIds` on newly queued cards; camera/file inputs and validation unchanged. | `t09-diwan-motion` (dropzone + `.exe` reject), `t11` (6/6) |
| 17 | Upload queue | `src/components/documents/document-ui-helpers.ts`, `src/components/documents/document-upload-form.tsx`, `src/components/documents/document-detail-view.tsx` | Added `putFileWithProgress` (`XMLHttpRequest` with `upload.onprogress`, `AbortSignal`, timeout); indeterminate bar when length unknown/`VALIDATING`; `<DiwanCheckmark />` only on confirmed `READY`. | `t11` (6/6), `t12` (6/6), `t18` (11/11) |
| 18 | Inbox bell | `src/components/reminders/header-notifications-menu.tsx` | `seenUnreadIdsRef` initialized on first load; single `.diwan-bell-nudge` pulse only on genuinely new unread alert IDs; `.diwan-popover-in` on popover. | `t09-diwan-motion` (`data-bell-pulse-count="0"` on load), `t10` (8/8) |
| 19 | Inbox list | `src/components/reminders/inbox-view.tsx` | `useNewItemIds` called unconditionally at top level, keyed by `item.id` with `.diwan-list-insert` on new arrivals only; zero replay on load. | `t09-diwan-motion`, `t10` (8/8) |
| 20 | Activity list | `src/components/matters/matter-detail-client.tsx`, `src/components/home/diwan-home-view.tsx` | `useNewItemIds` insertion pattern on genuinely new entries; no raw audit fields exposed. | `t06` (38/38), `t09` `D2-04` (2/2) |
| 21 | Command palette | `src/components/command-palette.tsx` | `useAnimatedPresence` + `sessionKey` exit/reset; `useSlidingIndicator(activeOption?.id ?? null, { duration: 160 })`; IME `isComposingRef` + `nativeEvent.isComposing` guard. | `t04` (`t04-04`), `t07` (17/17), `t09-diwan-motion` (8/8) |
| 22 | Finance | `src/components/finance/finance-workspace.tsx` | `.diwan-appear` + `<DiwanCheckmark />` inside `finance-success-banner` only; zero animation on amounts/balances/receipts/IDs; immediate privacy masking (`•••• ج.م`). | `t13` (11/11), `t14` (4/4), `t15a` (4/4), `t15b` (5/5), `t15c` (5/5), `t09-diwan-motion` |
| 23 | Settings | `src/components/settings/settings-hub-client.tsx`, `src/components/tablet-drawer.tsx`, `src/components/diwan-preferences.tsx` | `DiwanSwitchVisual` (`onDark` contrast variant inside pine buttons), `flex-wrap` rows for narrow/large-text layouts, live cancellation of in-flight animations. | `t04` `D2-03`, `t09-diwan-motion`, `settings-large-text-390.png` |
| 24 | Shared dialogs, sheets, toasts | `src/components/accessible-dialog.tsx`, `src/components/confirm-modal.tsx`, `src/components/tablet-drawer.tsx`, `src/components/app-header.tsx`, `src/app/globals.css` | Unified enter/exit signatures; `{!isClosing && <Dialog.Overlay />}` unmounts Radix `<RemoveScroll>` synchronously while non-interactive `div.diwan-backdrop-exit` fades out; rapid close→reopen focus handling. | `t04` `V04a-2`, `t09-diwan-motion` (8/8) |
| 25 | Quick detail panel (Cult UI) | `src/components/productivity/agenda-view.tsx` | Applied `.diwan-side-panel-update` to the existing `agenda-selected-day-panel`. **Deferred:** a new cross-route quick-view drawer is proposed separately for owner approval (no new routes/fetches added). | `t09-diwan-motion` (8/8) |

**Copy-button audit:** Searching `src/` confirmed **zero** existing `navigator.clipboard` copy buttons (the only "نسخ" button in `deadlines-view.tsx` copies notes into a draft field locally). No unsolicited clipboard permissions or new buttons were added. A reusable `useCopyConfirmation` hook is exported from `src/components/diwan-motion.tsx` for future use.

## Files changed

- **Core primitives & styles:** `src/app/globals.css`, `src/components/diwan-motion.tsx`, `src/components/diwan-preferences.tsx`, `src/lib/document-preview-transition.ts` (new).
- **Shell & overlays:** `src/components/app-shell.tsx`, `src/components/app-header.tsx`, `src/components/mobile-bottom-nav.tsx`, `src/components/tablet-drawer.tsx`, `src/components/accessible-dialog.tsx`, `src/components/confirm-modal.tsx`, `src/components/command-palette.tsx`, `src/components/settings/settings-hub-client.tsx`.
- **Feature surfaces:** `src/app/login/page.tsx`, `src/app/verify/page.tsx`, `src/components/home/diwan-home-view.tsx`, `src/components/productivity/agenda-view.tsx`, `src/components/productivity/diwan-month-navigator.tsx`, `src/components/productivity/tasks-view.tsx`, `src/components/matters/matter-list-client.tsx`, `src/components/matters/matter-detail-client.tsx`, `src/components/hearings/hearing-list.tsx`, `src/app/(app)/hearings/[id]/result/hearing-result-client.tsx`, `src/components/reminders/header-notifications-menu.tsx`, `src/components/reminders/inbox-view.tsx`, `src/components/documents/document-ui-helpers.ts`, `src/components/documents/documents-view.tsx`, `src/components/documents/document-upload-form.tsx`, `src/components/documents/document-detail-view.tsx`, `src/components/finance/finance-workspace.tsx`.
- **Tests:** `tests/unit/diwan-motion.test.ts` (new), `tests/e2e/t09-diwan-motion.spec.ts` (new). `tests/e2e/t09-diwan-today.spec.ts` was left untouched.

## Baseline vs final measurements (production Next.js build, 1440/390)

| Metric | Baseline (`f77c57d`) | Final (Diwan 2.2) | Delta / Notes |
|--------|----------------------|-------------------|---------------|
| `home-390` / `home-1440` JS (encoded, 13 scripts) | 290,581 B (decoded 997,784 B) | 293,419 B (decoded 1,008,696 B) | +2,838 B (+0.98%) |
| `agenda-390` / `agenda-1440` JS (encoded, 13 scripts) | 293,561 B (decoded 1,012,431 B) | 296,408 B (decoded 1,022,988 B) | +2,847 B (+0.97%) |
| `home-1440-cold` uncached `transferSize` | not captured in baseline | 297,319 B (13 scripts) | Cold-load sample added in final capture |
| `agenda-1440-cold` uncached `transferSize` | not captured in baseline | 300,308 B (13 scripts) | Cold-load sample added in final capture |
| `matterTabSwitchMs` | 576 ms | 510 ms | Single warm production sample |
| `commandPaletteOpenMs` | 171 ms | 189 ms | Single warm production sample |
| `agendaToolsToggleMs` | 336 ms | 309 ms | Single warm production sample |
| Running animations on agenda switch (normal vs live reduced motion) | — | 14 normal / 0 reduced | Verified via SPA nav preserving in-memory preference |

Warm-cache `transferSize` was `0` on `home-390`, `home-1440`, and `agenda-1440` (`21,930`/`22,200` on `agenda-390`) because Chromium reused the session cache; encoded body sizes provide the apples-to-apples delta.

## Local verification summary

Environment: Windows 11, Node 26.13.0, Docker 29.9.2, isolated disposable PostgreSQL 16.8 container (`127.0.0.1:55432`, separate `lawoffice_dev` and `lawoffice_test`, synthetic records only; container removed after tests).

- **Static & build:** `git diff --check` exit 0; `npm.cmd run typecheck` exit 0; `npm.cmd run lint` exit 0 (0 errors, 4 pre-existing warnings); production `npm.cmd run build` exit 0; `Validate-AntigravityKit.ps1` PASS (23 TaskCards, 7 ProjectSkills, 0 issues; restored PowerShell 5.1 whitespace diff in `outputs/Prompt-Skill-Validation.json`).
- **Unit (`npm.cmd run test` with CI env):** `tests/unit/diwan-motion.test.ts` 10/10 passed; full suite 713/715 passed during parallel CPU load, solo rerun passed `t19-backup-restore.test.ts` 25/25 (incl. `R3-02`); `t18-round4-regressions.test.ts` `R11a` timed out at 10,175 ms against the 10 s Windows subprocess limit (verify on Ubuntu CI).
- **Integration:** Shard 2/2 passed 25/25 files (278/278). Shard 1/2 passed 23/25 files (232/235); 3 failures were Windows/Docker timeouts in untouched backend/ops files (`migration-upgrade.test.ts` 120 s timeout + subsequent connection timeout; `t19-backup-restore.test.ts` `R3-02/R4-02` 180 s timeout even though both JSON proofs printed cleanly). `F05_OLDEST_SURVIVOR_PROOF` (`stage2Verified: true`) and `R3_03_LEGACY_52_MIGRATION_PROOF` both passed locally.
- **Browser E2E (local):** `t03` 28/28, `t04` 67/70 full + 3/3 clean rerun after resetting stale interrupted-`t06` rows (incl. `V04a-2` and `D2-03` after polish), `t05` 16/16, `t06` 38/38, `t07` 17/17, `t08` 10/10, `t09` 79/82 + `R03a-1` 3/3 after sticky-header clearance fix, `D2-04` 2/2 (`--retries=0 --repeat-each=2`), `D2-R1-R10` 2/2 (`--retries=0 --repeat-each=2`), `t09-diwan-motion.spec.ts` 8/8, `t10` 8/8, `t11` 6/6, `t12` 6/6, `t13` 11/11, `t14` 4/4, `t15a` 4/4, `t15b` 5/5, `t15c` 5/5, `t16` 3/3, `t17` 18/18, `t18` 11/11.
- **Visual/print/motion artifacts (local scratch only, not committed):** Screenshots at 390/768/1440 (`login`, `home`, `agenda`, `matters`, `matter-detail`, `documents`, `finance`, `settings`), `settings-large-text-390.png`, `agenda-large-text-390.png`, `agenda-reduced-motion-390.png`, `home-keyboard-focus-1440.png`, `agenda-print.pdf` (231 KB), `home-print.pdf` (123 KB), `agenda-motion-comparison-390.webm` (685 KB).
- **CI-only / NOT RUN locally:** `Validate-AgencyAgentRouting.ps1 -VerifyInstalled` (requires `pwsh` 7, not installed locally), `Release Verify (linux/amd64)` and `Release Verify (linux/arm64)` container matrix, Ubuntu Linux runs of `t18-round4-regressions` `R11a` and full integration shard 1/2. Manual physical-device/screen-reader testing, observed-lawyer pilot (T20), production deployment, and real client data remain **NOT RUN**.

## Key defects caught and fixed during verification

1. `src/components/reminders/inbox-view.tsx`: moved `useNewItemIds` above conditional early returns (`react-hooks/rules-of-hooks`).
2. `src/components/diwan-motion.tsx` (`DiwanDisclosure`): deferred Tailwind `hidden` until close animation finishes (with 190 ms safety timer) so collapsing animates smoothly instead of snapping.
3. `src/app/globals.css`: changed reduced-motion overrides from `0.01ms` to `0ms` + `transition: none !important` so OS-only reduced motion leaves **0** active animations in `document.getAnimations()`.
4. `src/components/productivity/agenda-view.tsx`: wired `setMonthSlide` into `stepPeriod` so toolbar `التالي`/`السابق` buttons trigger RTL-logical calendar slides.
5. `src/components/accessible-dialog.tsx`, `src/components/confirm-modal.tsx`, `src/components/tablet-drawer.tsx`, `src/components/app-header.tsx`: wrapped `<Dialog.Overlay />` in `{!isClosing && ...}` because Radix `DialogOverlay` inherits `forceMount` from `Dialog.Portal`, ensuring `<RemoveScroll>` unlocks `body.overflow` synchronously at 0 ms while a non-interactive `div.diwan-backdrop-exit` fades out.
6. `src/components/productivity/diwan-month-navigator.tsx`: replaced remounting `key` with a stable-node WAAPI slide, reset `slideState` on `النهارده`, and scrolled vertically clear of a wrapped sticky `app-header` at 200% zoom (`R03a-1` fix).
7. `src/components/diwan-motion.tsx` & `src/components/settings/settings-hub-client.tsx` & `src/components/tablet-drawer.tsx`: added `onDark` contrast styling for `DiwanSwitchVisual` inside dark pine buttons and `flex-wrap` on narrow/large-text settings rows (caught visually in `settings-large-text-390.png`).

## Risks, deferrals, and rollback

- **Risks:** Presentation animations run across high-frequency overlays and disclosures; although reduced-motion and safety timers prevent stuck states, physical-device low-power testing remains unrun.
- **Deferral:** Cult UI quick-view detail drawer (Item 25) is deferred as a separate owner proposal; existing `agenda-selected-day-panel` received subtle arrival motion instead.
- **Rollback:** Revert the Diwan 2.2 commit on `feature/diwan-2-1` (or via PR revert after merge). No database migrations, data repairs, or dependency removals are needed.
