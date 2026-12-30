# T20 UX-D | Mistaken entries

Draft for the owner. No deployment or approval is implied. Source base 1c800777756ea661f8519f27475da68b385ca47b. The owner requested direct Codex completion without further subagents. No independent approval is claimed. The implementation uses the delivery, domain, security-operations, arabic-ui and testing profiles under .agents/skills/lawoffice-*/SKILL.md.

## Owner policy

Use the actions menu to mark an erroneous entry with a short reason. Use the existing cancellation, rescheduling, correction, archival or financial reversal workflow for a genuine event. No purge, bulk transition, identifier reuse, automated legal decision or cascaded hiding is available.

| Record | Eligible | Examples that stay protected |
|---|---|---|
| Matter | Empty draft or active file | Linked clients, proceedings, documents, history or financial activity |
| Party | Independent, unarchived person or organization | Linked records, identities or other dependent rows |
| Proceeding | Unlinked draft on an available file | Registered lifecycle, parent or dependent rows |
| Hearing | Independent scheduled hearing on an available proceeding | Outcome, rescheduled chain, tasks, documents or delivery history |
| Task | Open, independent of any hearing or deadline | Completed work, outcome tasks and delivery history |
| Deadline | Unconfirmed draft | Source document, prior change, confirmation or dependent tasks |

Retained children still protect their parents. Review dependencies explicitly. Use archival for real records with history. Import and upload provenance can prevent moving an otherwise empty item. Only the authenticated owner can perform a transition or open Settings → سلة المحذوفات. The guard reads data inside the transaction. A concurrent change invalidates the version. Retries reuse their request key. A restore never substitutes another record. Review the agenda after restoration as reminders due today or earlier are not backfilled.

## Technical scope and verification

- Database and release compatibility live in prisma, ops/scripts/release-baseline.mjs and ops/runbooks/operations-upgrade-rollback.md. The additive migration preserves keys, audit history and existing rows. A prior client cannot safely interpret hidden rows. Follow the runbook before reverting. Recheck migration ordering and the restore matrix independently before integrating any parallel backup work.
- Recovery commands and listing live under src/modules/recovery. Normal application reads use the scoped client in src/lib and explicit raw SQL conditions. Use the unfiltered client only inside the owner recovery boundary. Check the UI through src/components/recovery and src/app/settings/recovery.
- The isolated local PostgreSQL fixture accepted the full migration chain. Regression coverage is in tests/unit/recovery-scope.test.ts, tests/integration/recovery.test.ts and the T07 Playwright suite. Verify actual results in the PR checks and submission updates. The local environment is separate from the live pilot. No real files or credentials belong in test evidence.

## Owner verification on disposable fixtures

1. Create a synthetic empty case. Open its actions with the keyboard. Cancel once and check focus. Supply a reason and confirm. Check search, counts, direct navigation and first-page behavior.
2. Restore from settings on a narrow screen. Confirm the same file code and audit history. Try a second tab with an old version.
3. Repeat with a future scheduled hearing. Check agenda, roll, pending reminders and conflicts on restore. Verify that genuine cancellations retain their history.
4. Try protected dependencies and a maintenance account. Verify no transition or change to finances or attachments. Verify a restored backup in isolation before any rollout.
