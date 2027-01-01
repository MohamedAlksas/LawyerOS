# T20 follow-up D · Today counts, hearing history and Agenda

Branch `fix/t20-today-agenda-hearing-navigation` targets `main` at `8a783885006a4c889e064be1430a0aad9aab30b7`. See [T20](../tasks/T20.md). The associated draft PR is the record of the published revision, checks and subsequent corrections.

## Assignment and evidence

The owner explicitly assigned implementation and self-review to Codex without subagents for this slice. No native agent or independent review is claimed. Frontend work covers Today, Home, Agenda, matter hearing history and the hearing detail return path. Read projections and bounded navigation support those views. Test ownership is limited to the D integration and T09 browser files. The existing picker and scheduling commands are unchanged.

Project skills read under `.agents/skills/` were `lawoffice-delivery/SKILL.md`, `lawoffice-testing/SKILL.md`, `lawoffice-arabic-ui/SKILL.md` and `lawoffice-domain/SKILL.md`.

- SIM-001. Keep the preview limit. Resolve totals only where a sentinel proves overflow, using the same visibility predicates and Cairo day. Drafts use the existing full count. Full lists require the client-data read permission and page by 50 with an ID tie-breaker. Today and overdue belong to one combined list. The home task progress includes completed tasks due today.
- UX-001 and LOGIC-003. Link to the canonical hearing. The history return target comes from the authorized hearing's actual matter. Show a notice beyond 100 rows.
- UX-002. One native disclosure lists days, courts, file codes and hearing links. Equal known start times across different courts get an explicit note. No duration is inferred. The existing agenda truncation warning applies to the returned preview.
- UX-003 through UX-007. Clarify Agenda navigation, dates and stale information. Enlarge inline targets. Finance, documents, operations, separate editing forms and paper output are outside D.

## Verification

Local `npm ci --prefer-offline --no-audit --no-fund`, `npm run typecheck`, `git diff --check` and the single-worker Today helpers suite passed (22 tests). The GitHub checks for the exact PR head are the authority for full quality, integration, browser, release, recovery and planning results. See the PR for run URLs and terminal outcomes.

- `tests/integration/diwan2-read-composition.test.ts` uses synthetic PostgreSQL records for permission checks, 200/201 boundaries, 204 deadlines, 305 tasks, 120 history entries and deterministic pagination. The initial CI discovery gate rejected a 64th integration file. This case now runs inside the existing read suite without altering partition rules.
- `tests/e2e/t09-t20-d-today-agenda.spec.ts` covers the calendar, disclosure, filters, history round trip and overflow navigation. It uses the T09 matrix with narrow and enlarged text checks.
- Manual lawyer acceptance, real databases, live deployment, hardware and manual assistive-technology checks were NOT RUN. No migration or configuration change. Revert the scoped code change through normal review if needed. No merge, deployment or T21 authorization.

## Owner-requested R1 corrections on PR #59

Codex handled the read services, Arabic screens and regression tests directly under the owner's no-subagent instruction. Review is self-review. The same project skills and isolation boundaries apply. Check the PR for executed results at the published SHA.

- R1-01. When hearings overflow, count multi-court days across the filtered schedule before limiting output. Exclude completed, archived and trashed data. Show at most 200 conflict days with a total for an open-ended list. Partially represented days link to dated, paginated scheduled hearings. Only equal known times in different courts are flagged.
- R1-02. Query the earliest remaining timed hearing when the preview cannot supply one on page load. An incomplete or untimed day prompts review instead of declaring the day clear. An out-of-preview candidate expires with the local Cairo clock.
- R1-03. Daily links carry the target date. Crossing Cairo midnight returns a restart prompt before using the old offset. Explicit court-day links stay on their selected calendar date.
- R1-04. A list read failure returns a dated retry for that list and page. The summary retry path remains separate.
- Regression coverage includes PostgreSQL schedule overflow, filtering and midnight transitions in the read suite, the T09 browser journey, and unit coverage for the upcoming candidate and failed-list retry.
