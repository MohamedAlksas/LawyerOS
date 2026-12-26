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
| 5 | Central Add | `src/components/app-header.tsx` | `.diwan-quick-add-plus` rotation; synchronous Radix unmount + sanitized visual exit ghost (`useDialogExitGhost` callback ref `captureContentNode`, 155 ms); rapid reopen focus handling and cleanup. | `t04` `V04a-2` (3/3), `t09-diwan-motion` (12/12 × 3) |
| 6 | Agenda tools | `src/components/productivity/agenda-view.tsx` | `DiwanDisclosure` for `#agenda-extra-tools` with `alwaysVisibleQuery="(min-width: 1024px)"`, `inert` on close, rapid reversal height continuity, and 190 ms safety fallback. | `t09-diwan-motion` (390/768/1440), `agenda-390.png` |
| 7 | Agenda range | `src/components/productivity/agenda-view.tsx` | `useSlidingIndicator(normalizedRangeView)` behind `list`/`day`/`week`/`month` buttons; native focus and `aria-pressed` intact. | `t09-diwan-motion` (`activeCount >= 1`), `agenda-*.png` |
| 8 | Calendar | `src/components/productivity/agenda-view.tsx`, `src/components/productivity/diwan-month-navigator.tsx` | RTL-logical month slides (`.diwan-month-slide-next`/`.diwan-month-slide-prev` in agenda toolbar + card arrows via `stepPeriod`; stable-node WAAPI slide in `DiwanMonthNavigator` with `setSlideState` reset and sticky-header vertical clearance on Jump Today). | `t09` `R03a-1` (3/3), `t09-diwan-motion` (8/8) |
| 9 | Matters pins | `src/components/matters/matter-list-client.tsx`, `src/components/matters/matter-detail-client.tsx` | `useSlidingIndicator(quickTab)`, `.diwan-pin-pop` feedback aligned to pin state, `DiwanDisclosure` for `#matters-advanced-filters`, `.diwan-popover-in` on client picker. | `t06` (38/38), `t07` (17/17) |
| 10 | Matter detail tabs | `src/components/matters/matter-detail-client.tsx` | Reused upgraded `useSlidingIndicator(activeTab)`; all tabs, keyboard behavior, and compact `<select>` preserved. | `t06` (38/38), `matter-detail-390.png` |
| 11 | Matter management | `src/components/matters/matter-detail-client.tsx` | `DiwanDisclosure` for `#matter-management`; `archive-matter-modal` focus trap, Escape return, paper location, and quick actions preserved. | `t09-diwan-motion` (390/768/1440), `t07` (17/17) |
| 12 | Hearings | `src/components/hearings/hearing-list.tsx`, `src/components/matters/matter-detail-client.tsx`, `src/app/(app)/hearings/[id]/result/hearing-result-client.tsx` | `DiwanDetailsDisclosure` for revision/note histories (`duration-[180ms]`), `.diwan-pressable` on row controls; routes and identifiers unchanged. | `t08` (10/10) |
| 13 | Hearing result | `src/app/(app)/hearings/[id]/result/hearing-result-client.tsx` | Spinner during submit; `<DiwanCheckmark dataTestId="hearing-result-success-check" />` only on confirmed server success; drafts, errors, uncertainty, offline recovery, and `returnTo` preserved. | `t08` (10/10), `t09-diwan-motion` (8/8) |
| 14 | Tasks | `src/components/productivity/tasks-view.tsx` | `<DiwanCheckmark />` only on confirmed `completeTaskAction` success (`justCompletedTaskIds`), cleared on reopen; no strike-through or closure of legal deadlines. | `t09` (all task tests), `t09-diwan-motion` (8/8) |
| 15 | Documents transition | `src/lib/document-preview-transition.ts`, `src/components/documents/documents-view.tsx`, `src/components/documents/document-detail-view.tsx` | Ephemeral in-memory rect/UUID store (4000 ms TTL, consume-once, clears on `lawoffice:session-ended`, zero confidential data). Fade fallback when origin is absent. | `diwan-motion.test.ts` (11/11), `t11` (6/6), `t12` (6/6) |
| 16 | File selection | `src/components/documents/document-upload-form.tsx` | `.diwan-dropzone-active` on supported drag/drop, `useNewItemIds` on newly queued cards; camera/file inputs and validation unchanged. | `t09-diwan-motion` (dropzone + `.exe` reject), `t11` (6/6) |
| 17 | Upload queue | `src/components/documents/document-ui-helpers.ts`, `src/components/documents/document-upload-form.tsx`, `src/components/documents/document-detail-view.tsx` | Added `putFileWithProgress` (`XMLHttpRequest` with `upload.onprogress`, pre-abort guard, settle-before-abort `TimeoutError`/`AbortError` ordering, native `xhr.ontimeout`, late-progress guard, sync cleanup); per-step 120 s timeouts in both upload views; indeterminate bar when length unknown/`VALIDATING`; `<DiwanCheckmark />` only on confirmed `READY`. | `document-upload-progress.test.ts` (12/12), `t11-upload-timeout-regression` (2/2 × 3), `t12-version-upload-timeout-regression` (2/2 × 3), `t11` (8/8), `t12` (8/8), `t18` (11/11) |
| 18 | Inbox bell | `src/components/reminders/header-notifications-menu.tsx` | `seenUnreadIdsRef` initialized on first load; single `.diwan-bell-nudge` pulse only on genuinely new unread alert IDs; `.diwan-popover-in` on popover. | `t09-diwan-motion` (`data-bell-pulse-count="0"` on load), `t10` (8/8) |
| 19 | Inbox list | `src/components/reminders/inbox-view.tsx` | `useNewItemIds` called unconditionally at top level, keyed by `item.id` with `.diwan-list-insert` on new arrivals only; zero replay on load. | `t09-diwan-motion`, `t10` (8/8) |
| 20 | Activity list | `src/components/matters/matter-detail-client.tsx`, `src/components/home/diwan-home-view.tsx` | `useNewItemIds` insertion pattern on genuinely new entries; no raw audit fields exposed. | `t06` (38/38), `t09` `D2-04` (2/2) |
| 21 | Command palette | `src/components/command-palette.tsx` | `useAnimatedPresence(effectiveOpen, 180)` wrapper + `sessionKey` exit/reset (outliving the 155 ms exit ghost inside `AccessibleDialog`), immediate unmount when `!enabled`; `useSlidingIndicator(activeOption?.id ?? null, { duration: 160 })`; IME `isComposingRef` + `nativeEvent.isComposing` guard. | `t04` (`t04-04`), `t07` (17/17), `t09-diwan-motion` (12/12 × 3) |
| 22 | Finance | `src/components/finance/finance-workspace.tsx` | `.diwan-appear` + `<DiwanCheckmark />` inside `finance-success-banner` only; zero animation on amounts/balances/receipts/IDs; immediate privacy masking (`•••• ج.م`). | `t13` (11/11), `t14` (4/4), `t15a` (4/4), `t15b` (5/5), `t15c` (5/5), `t09-diwan-motion` |
| 23 | Settings | `src/components/settings/settings-hub-client.tsx`, `src/components/tablet-drawer.tsx`, `src/components/diwan-preferences.tsx` | `DiwanSwitchVisual` (`onDark` contrast variant inside pine buttons), `flex-wrap` rows for narrow/large-text layouts, live cancellation of in-flight animations. | `t04` `D2-03`, `t09-diwan-motion`, `settings-large-text-390.png` |
| 24 | Shared dialogs, sheets, toasts | `src/components/accessible-dialog.tsx`, `src/components/confirm-modal.tsx`, `src/components/tablet-drawer.tsx`, `src/components/app-header.tsx`, `src/app/globals.css`, `src/components/diwan-motion.tsx` | Unified enter/exit signatures (pure `opacity` + `translateY` entry and dialog-exit keyframes so touch targets stay `>= 44px`); synchronous Radix `<Dialog.Portal>` unmount with sanitized non-interactive exit ghost via callback ref `captureContentNode` and active ghost registry `clearAllDialogExitGhosts` so `DismissableLayer`, `hideOthers`, and `<RemoveScroll>` clear immediately at 0 ms; scrubs file/password/hidden/OTP/sensitive nodes, strips scripts/media/private document URLs; live reduced-motion/privacy/session-end ghost removal. | `t04` `V04a-2` (3/3) / `D2-07` (3/3), `t11` (8/8), `t12` (8/8), `t09-diwan-motion` (12/12 × 3) |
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
8. **CI run `51962374891` (`4b2ceca`) — `T12-TC-07` (`42.90px < 44px` on frame 1):** removed `scale(0.975)` / `scale(0.985)` from `@keyframes diwanDialogIn`, `diwanPopoverIn`, and `loScaleFadeIn` in `src/app/globals.css` so entry animations use pure `opacity` + `translateY` and preserve full `>= 44px` touch targets from frame 1.
9. **CI run `51962374891` (`4b2ceca`) — `T12-TC-04` (90 s timeout on rapid deadline close→reopen) & `T11-TC-06 [tablet-768]` (drawer detached during rapid close→reopen):** removed `forceMount` from Radix `<Dialog.Portal>` / `<Dialog.Content>` in `accessible-dialog.tsx`, `confirm-modal.tsx`, `tablet-drawer.tsx`, and `app-header.tsx` so `DismissableLayer` (deferred outside-click dismissal), `hideOthers`, and `<RemoveScroll>` unmount synchronously at 0 ms on close. Added `sanitizeExitGhostTree`, `useDialogExitGhost`, and `DialogExitCapture` in `src/components/diwan-motion.tsx` to preserve the 155–160 ms visual exit animation on a sanitized, `inert`, `aria-hidden`, `pointer-events: none` clone with live form values copied and all `id`/`data-testid`/`role`/`aria-modal`/`tabindex`/`name` attributes stripped and controls disabled, plus `isUnmountedRef` teardown guard, live reduced-motion ghost removal in `src/components/diwan-preferences.tsx`, `isOpenRef` pathname guard in `tablet-drawer.tsx`, and 180 ms wrapper hold in `command-palette.tsx`. Verified locally: `diwan-motion.test.ts` 11/11, `typecheck` exit 0, `lint` exit 0 (0 errors, 4 pre-existing warnings), production `build` exit 0, `t11` 6/6, `t12` 6/6, `t09-diwan-motion.spec.ts` 8/8, `t04` `V04a-2` 1/1, and `t04` `D2-07` 1/1.

## Risks, deferrals, and rollback

- **Risks:** Presentation animations run across high-frequency overlays and disclosures; although reduced-motion and safety timers prevent stuck states, physical-device low-power testing remains unrun.
- **Deferral:** Cult UI quick-view detail drawer (Item 25) is deferred as a separate owner proposal; existing `agenda-selected-day-panel` received subtle arrival motion instead.
- **Rollback:** Revert the Diwan 2.2 commit(s) on `feature/diwan-2-1` (or via PR revert after merge). No database migrations, data repairs, or dependency removals are needed.

---

## Round 1 Independent Review Remediation (PR #41)

**Execution mode:** Single Gemini session (explicit owner override); AI subagents invoked: 0; native child agents invoked: 0; delegated implementation/review: None.

**Note on prior `DialogExitCapture` claim:** Earlier note #9 above described `DialogExitCapture` as preserving exit animations on close. Independent runtime verification proved that mechanism failed to create the exit clone. It has been removed and superseded by the callback-ref lifecycle described below.

### R1-01 — Dialog exit animation did not run (P1)

1. **Original defect:** Closing `AccessibleDialog`, `ConfirmModal`, Quick-Add sheet, or `TabletDrawer` unmounted the interactive Radix dialog immediately, but the intended 155–160 ms non-interactive visual exit clone was never created (`exit ghosts: 0`).
2. **Verified root cause:** `DialogExitCapture` read `contentRef.current` inside a child layout effect before the parent ref settled reliably under Radix Portal/Presence composition, leaving the captured node `null` on unmount. Additionally, `sanitizeExitGhostTree` blindly assigned `dstInput.value = srcInput.value` (throwing `InvalidStateError` on selected file inputs) and did not scrub password/hidden/OTP fields, `[data-sensitive="true"]` containers, scripts, or private document preview URLs.
3. **Implementation correction:**
   - Removed `DialogExitCapture` from `src/components/diwan-motion.tsx` and all four consumers (`accessible-dialog.tsx`, `confirm-modal.tsx`, `tablet-drawer.tsx`, `app-header.tsx`).
   - Replaced it with a stable callback ref (`captureContentNode`) returned from `useDialogExitGhost`, spawning the sanitized ghost inside the parent's `useIsomorphicLayoutEffect` on the `isOpen: true -> false` transition while checking `disabled` (`viewLocked`), route changes, live/OS reduced motion, privacy mode, and unmount.
   - Added module-level `activeExitGhosts` registry + `clearAllDialogExitGhosts()` invoked from `diwan-preferences.tsx` (on reduced-motion, privacy mode, and `lawoffice:session-ended`) and `app-shell.tsx` (`conceal()`).
   - Guarded `command-palette.tsx` with `if (!enabled || !shouldRender) return null;` and marked recovery codes grid in `src/app/settings/security/security-client.tsx` with `data-sensitive="true"`.
   - Hardened `sanitizeExitGhostTree`: never assigns `.value` on `type="file"` inputs; clears `password`/`hidden`/sensitive autocomplete/`data-sensitive`/`data-private` values and containers; removes `<script>` tags; strips `src`/`srcdoc`/`data`/`poster`/`srcset` on embedded media and private `/api/documents/` or `blob:` images; strips `id`, `data-testid`, `role`, `aria-*`, `name`, `tabindex`, `for`, `form`, `autofocus`, `action`, `method`, `href`, `download`, `target`, `contenteditable`; disables all controls and applies `inert`, `aria-hidden="true"`, and `pointer-events: none`.
   - Updated `@keyframes diwanDialogExit` in `src/app/globals.css` to pure `opacity` + `translateY`.
4. **Red-to-green evidence:**
   - **Before (`f126295`):** Unit `R1-01-L` threw `InvalidStateError`; browser `t09-diwan-motion.spec.ts --grep R1-01` failed `R1-01-A..O` (`added` never fired) and `R1-01-M` on both `desktop-1440` and `tablet-768` (`removed` count 0).
   - **After:** Unit `diwan-motion.test.ts` **12/12 passed**; browser `t09-diwan-motion.spec.ts` **12/12 passed** across 3 consecutive runs with `--retries=0` (36/36 total).

### R1-02 — Upload timeout misclassified as abort (P1)

5. **Original defect:** `putFileWithProgress` called `xhr.abort()` before rejecting with `TimeoutError`. Synchronous `onabort` dispatch settled the promise with `AbortError` first, causing timeout errors to display the network disconnect message in the initial upload UI.
6. **Verified root cause:** Race between `xhr.abort()` synchronous event dispatch and `fail(TimeoutError)` inside the timeout timer, missing `xhr.ontimeout`, missing pre-abort check before creating XHR, missing `settled` guard on `upload.onprogress`, missing `try/catch` cleanup on sync `open`/`setRequestHeader`/`send` throws, and catch blocks in `document-detail-view.tsx` ignoring the caught exception name.
7. **Implementation correction:**
   - In `src/components/documents/document-ui-helpers.ts` (`putFileWithProgress`): check `params.signal?.aborted` before constructing `XMLHttpRequest`; track `terminalReason: 'timeout' | 'abort' | null`; settle with `TimeoutError`/`AbortError` **before** calling `xhr.abort()`; wire native `xhr.ontimeout` and `xhr.timeout`; guard `upload.onprogress` with `if (settled || !params.onProgress) return;`; clear timers/listeners/handlers in `cleanup()`; wrap `open`/`setRequestHeader`/`send` in `try/catch` calling `fail()`.
   - In `src/components/documents/document-upload-form.tsx` (`resolveUploadErrorMessage`) and `src/components/documents/document-detail-view.tsx` (`getAbortErrorMessage(err)`): inspect `err.name` (`TimeoutError` / `AbortError`) alongside `uploadAbortReasonRef.current`, clear `progressPct: undefined` on failure, and align `document-detail-view.tsx` to per-step 120,000 ms timeouts (begin, put, finalize).
8. **Red-to-green evidence:**
   - **Before (`f126295`):** Unit `document-upload-progress.test.ts` **6/12 failed** (`R1-02-A` rejected with `AbortError` instead of `TimeoutError`, missing `xhr.ontimeout`, `R1-02-C`, `R1-02-G`, `R1-02-J`, `R1-02-Q`); browser `t11-upload-timeout-regression.spec.ts` failed `R1-02-K/N/P` (displayed `"الاتصال انقطع، البيانات لسه ما اتحفظتش"` instead of `"انتهت مهلة الاتصال بالخادم، يرجى إعادة المحاولة."`). On `f126295`, `t12-version-upload-timeout-regression.spec.ts` was masked by the old outer 120 s timer racing ahead of `putFileWithProgress`.
   - **After:** Unit `document-upload-progress.test.ts` **12/12 passed**; browser `t11-upload-timeout-regression.spec.ts` **2/2 passed** (3 consecutive runs, 6/6) and `t12-version-upload-timeout-regression.spec.ts` **2/2 passed** (3 consecutive runs, 6/6).

### New regression test identifiers

- Unit: `tests/unit/diwan-motion.test.ts` (`R1-01-L`), `tests/unit/document-upload-progress.test.ts` (`R1-02-A`, `R1-02-A (native ontimeout)`, `R1-02-B`, `R1-02-C`, `R1-02-D`, `R1-02-E`, `R1-02-F`, `R1-02-G`, `R1-02-H`, `R1-02-I`, `R1-02-J`, `R1-02-Q`).
- Browser E2E: `tests/e2e/t09-diwan-motion.spec.ts` (`R1-01-A..O`, `R1-01-I`, `R1-01-M` @tablet), `tests/e2e/t11-upload-timeout-regression.spec.ts` (`R1-02-K/N/P`, `R1-02-M`), `tests/e2e/t12-version-upload-timeout-regression.spec.ts` (`R1-02-L/N/O/P`, `R1-02-M`).

### Fresh visual QA and performance remeasurement (Round 1 corrected build `ZptagtDt0U-jYZAF1Pwji`)

Captured outside the repository in `D:\Lawyer\work\diwan-2.2-round1-final-evidence` (`metrics.json`, screenshots, `home-print.pdf`, `agenda-print.pdf`, `.webm` recordings; Chromium `158.0.8127.18`, Node `v26.13.0`, isolated PostgreSQL 16.8):

- **Dialog exit observations (MutationObserver):**
  - `commandPalette`: 1 created, `activeImmediatelyAfter: 0`, `diwanDialogExit` `0.155s`, `webAnimationsOnAdd: 1`, lifetime `171.5 ms`, cleaned up to `0`, focus restored to `command-palette-trigger`.
  - `quickAdd`: 1 created, `activeImmediatelyAfter: 0`, `diwanDialogExit` `0.155s`, `webAnimationsOnAdd: 1`, lifetime `203.0 ms`, cleaned up to `0`, focus restored to `header-quick-add-button`.
  - `confirmModal`: 1 created, `activeImmediatelyAfter: 0`, `diwanDialogExit` `0.155s`, `webAnimationsOnAdd: 1`, lifetime `197.6 ms`, cleaned up to `0`, focus restored to `nav-button-logout`.
  - `tabletDrawer`: 1 created, `activeImmediatelyAfter: 0`, `diwanDrawerExit` `0.16s`, `webAnimationsOnAdd: 1`, lifetime `206.1 ms`, cleaned up to `0`, focus restored to `drawer-toggle-button`. (Prior build `ExPRnSE6I-YyABdsQawd0` also captured mid-flight `opacity: 0.769401` / `translateX(+5.53438px)` at 65 ms.)
- **CI run `52000021252` (`d598f02`) follow-up — `V04` backdrop-click race fix:**
  - `E2E (t03-t05)` failed on `V04: quick-add sheet` (reproduced 1/5 locally) because `mouse.click(10, 10)` fired 4 ms after opening, inside `@radix-ui/react-dismissable-layer`'s `useEffect` + `setTimeout(0)` window before its `pointerdown` outside listener attached.
  - Added explicit `onClick` dismissal on `<Dialog.Overlay>` in `src/components/app-header.tsx` and `src/components/accessible-dialog.tsx` (with single-shot `dismissedInTickRef` guard), matching `tablet-drawer.tsx`. Verified locally: `V04` **10/10 passed** (`--repeat-each=10 --retries=0`), full `t04` **70/70 passed**, `t09-diwan-motion` **12/12**, `t11` R1-02 **2/2**, `t12` R1-02 **2/2**.
- **Bundle & responsiveness (fresh contexts / 4–5 samples each):**
  - Home encoded JS (14 scripts): `290,648 B` (vs baseline `290,581 B`, `+67 B` / `+0.02%`; vs previous `293,419 B`, `-2,771 B`).
  - Agenda encoded JS (14 scripts): `298,761 B` (vs baseline `293,561 B`, `+5,200 B` / `+1.77%`; vs previous `296,408 B`, `+2,353 B`).
  - Command palette open median: `280.3 ms` (n=5, min `117.5`, max `402.3`, p95 `402.3`); close median: `92.6 ms` (n=5).
  - Tablet drawer open median: `110.3 ms` (n=5); close median: `451.2 ms` (n=5, incl. `waitFor('hidden')` + layout).
  - Agenda tools toggle median: `277.6 ms` (n=4); Agenda month switch median: `176.5 ms` (n=4).
  - Immediate reopen: `517.5 ms`, stale ghosts: `0`.
  - Agenda animations: `15` normal / `0` OS-only reduced motion.
  - Stability: CLS `0`, long tasks `0`, remaining exit ghosts `0`.
- **Accessibility, reduced motion, upload recovery, and remaining limits:**
  - Verified visually at 390×844, 768×1024, 1440×900, 390×844 200% zoom, settings large-text mode, OS-only reduced motion, privacy masking, file rejection recovery, and explicit version upload cancellation preserving Version 1.
  - Physical-device testing, screen-reader testing (NVDA/VoiceOver), observed-lawyer pilot (T20), production deployment, and real client data remain **NOT RUN**. Cult UI cross-route quick-view drawer remains deferred pending owner approval.
  - See PR #41 for exact final commit SHA, tested merge commit parents, and GitHub Actions run links (including Ubuntu CI execution of both integration shards, full E2E matrix, both T18 release architectures, planning validation, and T19 restore proofs).
