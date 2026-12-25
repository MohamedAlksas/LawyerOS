# Diwan 2.1 | Daily work on small screens

## Scope and ownership

The owner requested implementation of the Diwan usability review in the current session. This independent UI correction starts at `2ff0cdff316e51b6b51739c2e5eaf0cb969c3089` on main. It does not include the unpublished checkout, the changes in PR #40, a T20 pilot, production use or migration of office data.

Branch `feature/diwan-2-1` targets main. See the PR for the final head, remote verification, run links, and updated results. The implementation and checks are by a single session, with no delegated review or Agency invocations. Owner review remains pending.

- UI and interaction scope covers the daily overview, agenda, hearing result, paper location, upload queue, reminder inbox, financial scope, and session display preferences.
- The agenda read model adds the existing proceeding instance for the hearing identity. The result page reads the same authorized proceeding. There are no schema changes or new write operations.
- The original hierarchy of legal dates, independent tasks, court-mode navigation, privacy masking, retry keys, permission checks and archive confirmation remains in effect. Failed and unconfirmed uploads are different states.
- The display-size setting affects screens only and resets with the existing in-memory preferences. No information is written to browser storage.

## Acceptance scenarios

1. At 390 px, open a populated agenda. A hearing should be in view before scrolling. Identify untimed hearings, open the secondary controls by keyboard, filter to a different court, collapse the controls, and verify the selected filter remains apparent. Check print and 200% text reflow.
2. Compare two proceedings within a matter. Check the court instance and reference in the remaining-hearings list and again in the result form. An unknown time must stay unknown.
3. Locate a paper file or the missing-location action immediately below the matter identity. Open management on a narrow screen. Check keyboard focus on the archive modal and return focus on Escape.
4. Submit a synthetic three-file batch. Verify two successful files remain available and a rejected invalid file is offered for replacement. A separate interrupted-transfer case must preserve recovery.
5. Check that the inbox keeps the failure notice visible, puts incoming items before diagnostics and keeps the failed-job action available. Check the distinct fees, expenses and client-money figures with privacy masking.
6. Increase the display font in settings and return to the default. Test account switching, reduced motion and print separately from the font preference.

## Evidence and limits

Project references include `PRODUCT.md`, `GLOSSARY.md`, `docs/PRD.md`, `DESIGN.md`, `docs/SCREENS.md`, `docs/GIT_WORKFLOW.md`, and `docs/REVIEW_PROTOCOL.md`. Local skills used include `.agents/skills/lawoffice-arabic-ui/SKILL.md`, `.agents/skills/lawoffice-testing/SKILL.md`, `.agents/skills/lawoffice-delivery/SKILL.md` and the installed `impeccable/SKILL.md` design guidance.

- Isolated worktree, Node 26 and disposable PostgreSQL 16.8, synthetic records only. Dependency installation and test migration deployment returned 0.
- Initial build and ten focused unit suites returned 0. Vitest ran 147 tests with retries disabled. Subsequent display-setting and copy changes require verification on the published head.
- The browser cases in the changed T04 and T07–T11 suites cover the new interactions. The PR records local outcomes separately from CI. Unfinished checks are pending.
- Lawyer observation, real office data, live rollout, and manual device acceptance were not run. For a rollback, revert the UI change through normal review. No data repair or migration rollback is needed.
