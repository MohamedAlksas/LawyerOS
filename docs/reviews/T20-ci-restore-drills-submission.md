# DIWAN T20 — GitHub Actions Optimization & Full Synthetic Recovery Drills Submission

```text
Task ID: DIWAN T20 (GitHub Actions optimization and full synthetic recovery drills)
Base commit / snapshot: 242788d95a94c15a64c8161cd402400c480ee7a6 (origin/main)
Branch / upstream / PR URL: feature/t20-github-restore-drills / origin/feature/t20-github-restore-drills / (see PR body for draft PR URL)
Local HEAD / independently verified remote pushed SHA: (recorded in PR body & final response after push; checkpoints f7b2bb2a39a24156aa71600580af07e38de4214d, a0f65d5c9b7405ac464d0cb4a63903479cad98cc)
Changed files:
  - .github/workflows/ci.yml
  - .github/scripts/prepare-ci-images.sh
  - .github/scripts/test-ci-images.sh
  - .github/scripts/ci-images.test.mjs
  - .github/scripts/ci-test-plan.mjs
  - .github/scripts/ci-test-plan.test.mjs
  - .github/scripts/run-recovery-drill.mjs
  - .github/scripts/run-recovery-drill.test.mjs
  - .github/scripts/ci-summary.mjs
  - .github/scripts/ci-summary.test.mjs
  - docs/reviews/T20-ci-restore-drills-submission.md
```

## Slice routing decision

`docs/AGENCY_AGENT_ROUTING.json` routes the default `T20` card (`docs/tasks/T20.md`) to `agency-reality-checker` (with `agency-accessibility-auditor` and `agency-frontend-developer`) for the observed lawyer pilot. Per `docs/AGENCY_AGENTS.md` slice routing, this independent CI-optimization and full synthetic recovery-drill assignment explicitly refines routing for this slice only:

- **Lead / sole workflow writer:** `agency-devops-automator` (`.github/workflows/ci.yml`, image preparation scripts/tests, and `ci-summary.mjs`/tests).
- **Test planning & equivalence specialist:** `agency-test-automation-engineer` (`.github/scripts/ci-test-plan.mjs` and `.github/scripts/ci-test-plan.test.mjs`).
- **Recovery drill wrapper specialist:** `agency-backend-architect` (`.github/scripts/run-recovery-drill.mjs` and `.github/scripts/run-recovery-drill.test.mjs`).
- **Independent read-only security reviewer:** `agency-application-security-engineer` (authored zero files; reviewed frozen checkpoints `f7b2bb2a...` and `a0f65d5c...`).
- **Independent read-only matrix/reliability/recovery reviewer:** `agency-database-reliability-engineer` (authored zero files; reviewed frozen checkpoints `f7b2bb2a...` and `a0f65d5c...`).

No overlap with active open PRs was confirmed prior to editing:
- PR #56 (`fix/t20-scanner-staging`): `src/modules/documents/scanner-storage.ts`, `src/worker/index.ts`, scanner tests.
- PR #57 (`fix/t20-replica-freshness-memory`): `ops/scripts/backup-replication/*.mjs`, `tests/unit/t20-backup-replication.test.ts`.
- Main checkout `D:\Lawyer` (dirty on `feature/t19-backup-restore`) was left completely untouched; all work occurred in the isolated ignored worktree `D:\Lawyer\work\t20-github-restore-drills`.

## Skills loaded

Resolved from `D:\Lawyer` / `D:\Lawyer\work\t20-github-restore-drills`:
- `.agents/skills/lawoffice-delivery/SKILL.md` — isolated worktree, exact ownership, native delegation, submission format, no self-merge.
- `.agents/skills/lawoffice-testing/SKILL.md` — behavioral verification, set-equality proof, negative fixture coverage, honest `NOT RUN` reporting.
- `.agents/skills/lawoffice-security-operations/SKILL.md` — least privilege, fork-safe registry token handling, environment isolation, private artifacts, synthetic recovery evidence contract.
- `.agents/skills/lawoffice-foundation/SKILL.md` — pinned versions, CI reproducibility, no stack changes.
- Installed Next.js `16.4.6` guides consulted: `node_modules/next/dist/docs/01-app/02-guides/building.md`, `node_modules/next/dist/docs/01-app/02-guides/ci-build-caching.md`.
- Note on MCP tools: `context7` MCP is not configured in this session; local installed `node_modules/next/dist/docs/` and checked-in source contracts were consulted directly. `skillpedia` MCP was skipped because local project skills (`lawoffice-*` and installed Agency profiles) directly cover this task.

## Agency Agent evidence

All 5 required roles executed in distinct native Antigravity `invoke_subagent` sessions using canonical `.agents/agents/<profile-name>.md` definitions (zero alias registration required, zero same-session persona fallback). Exact resolved underlying model IDs are not exposed by the runtime (inherited model policy).

| Role/profile | Native conversation ID | Definition path | Loaded profile path/name/hash (drift) | Owned/examined paths | Inspected SHA | Result and evidence |
|---|---|---|---|---|---|---|
| Lead / sole workflow writer (`agency-devops-automator`) | `e673668a-6fa4-4a5d-8aee-b4032bddefe5` | `.agents/agents/agency-devops-automator.md` | `.agents/skills/engineering-devops-automator/SKILL.md` / `agency-devops-automator` / `90538c1e472410eeb408b3ab99accfa3aa6ff723f4af2cb2bcb0bb59f98e209e` (NONE) | Owned: `.github/workflows/ci.yml`, `.github/scripts/prepare-ci-images.sh`, `test-ci-images.sh`, `ci-images.test.mjs`, `ci-summary.mjs`, `ci-summary.test.mjs` | `242788d95a94c15a64c8161cd402400c480ee7a6` | Preflight + Phase 2B complete. All 4 node test suites (`34 pass, 0 fail, 1 OS symlink skip`), `test-ci-images.sh` (exit `0`), `verify-integration-equivalence` (exit `0`), `verify-e2e-static` (exit `0`), zero unpinned actions, zero forbidden tokens. |
| Test planning & equivalence (`agency-test-automation-engineer`) | `6efce338-5e97-48ca-9adf-92a7a2468ea3` | `.agents/agents/agency-test-automation-engineer.md` | `.agents/skills/testing-test-automation-engineer/SKILL.md` / `agency-test-automation-engineer` / `af5a9b7ef8ecedf45988ae39ee169050b036037466a4d7fc4bf476fad847cab4` (NONE) | Owned: `.github/scripts/ci-test-plan.mjs`, `.github/scripts/ci-test-plan.test.mjs` | `242788d95a94c15a64c8161cd402400c480ee7a6` | Preflight + Phase 2A complete. `ci-test-plan.test.mjs` (`13/13` pass, exit `0`); integration LPT balance `30/511s` vs `33/511s` (`balanceRatio: 1`); fixed JSDoc comment syntax error caught by `node --check`. |
| Recovery drill wrapper (`agency-backend-architect`) | `1c255bab-31b9-4eae-964c-84f46ad5cf81` | `.agents/agents/agency-backend-architect.md` | `.agents/skills/engineering-backend-architect/SKILL.md` / `agency-backend-architect` / `05a2fd1cbc4e1c05147b3574fe4cad69a08e851a72d43a4591427df6bd061aaf` (NONE) | Owned: `.github/scripts/run-recovery-drill.mjs`, `.github/scripts/run-recovery-drill.test.mjs` | `242788d95a94c15a64c8161cd402400c480ee7a6` (Phase 2A), `f7b2bb2a39a24156aa71600580af07e38de4214d` (hardening pass) | Preflight + Phase 2A + reconciliation pass complete. Fixed `Object.hasOwn` env-forwarding bug and applied P2-2/P3-1/P3-2 hardening fixes. `run-recovery-drill.test.mjs` (`11 pass, 0 fail, 1 OS symlink skip`, exit `0`). |
| Independent security reviewer (`agency-application-security-engineer`) | `c3f3e49f-025a-46ee-9dc6-68077326463d` | `.agents/agents/agency-application-security-engineer.md` | `.agents/skills/security-appsec-engineer/SKILL.md` / `agency-application-security-engineer` / `77c29a754e6c25b97f189c06d8459b02fd29f4d8de8602ca53740f4c92a1f259` (NONE) | Examined read-only: all 10 changed files + cross-checks against `ops/scripts/`, `mirror-ci-images.yml`, `planning-validation.yml`, `passkey-ci-guard.test.ts` | `f7b2bb2a39a24156aa71600580af07e38de4214d`, delta `a0f65d5c9b7405ac464d0cb4a63903479cad98cc` | **`PASS_WITH_NOTES`** (0 P0, 0 P1). Initial P2-2, P3-1 (snapshot), and P3-2 resolved in `a0f65d5c...`. P2-1 (`releaseIdentity` absent in `drill-t20` return) deferred cleanly as out-of-scope `ops/` follow-up. |
| Independent matrix/reliability/recovery reviewer (`agency-database-reliability-engineer`) | `18075a2c-e9ac-44dd-92a2-7bccd1ddfaea` | `.agents/agents/agency-database-reliability-engineer.md` | `.agents/skills/engineering-database-reliability-engineer/SKILL.md` / `agency-database-reliability-engineer` / `c17d3c559d25049697f19a76852661d531430a900208b4a5aefcdd2d9944547e` (NONE) | Examined read-only: all workflow/helper scripts + cross-checks against `package.json`, `vitest.config.mjs`, all 19 `playwright*.config.ts`, `t11`/`t18`/`t17`/`t09` specs, and `ops/scripts/` contracts | `f7b2bb2a39a24156aa71600580af07e38de4214d`, delta `a0f65d5c9b7405ac464d0cb4a63903479cad98cc` | **`PASS_WITH_NOTES`** (0 P0, 0 P1). Matrix completeness, T09/T11/T17 wiring, drill contract agreement, and fail-closed aggregate verified. Deferred P2s: unmirrored `PINNED_RESTIC_IMAGE` pull dependency and top-level `releaseIdentity` in `drill-t20`. |

### Lead reconciliation of review findings

- **Resolved in `a0f65d5c9b7405ac464d0cb4a63903479cad98cc` (in scope):**
  - Security P2-2 / DBRE P3: removed bare `true` shortcuts in `validateT20Report` for `stage2AppVerify.preBackupSessionRejected` (now requires `{ status: 401 }`) and `stage2AppVerify.workerBlockedVerified` (now requires the 6-field proof object).
  - Security P3-2 / DBRE P3: extended `SCRUB_EXACT_ENV_KEYS` with `ADMIN_DATABASE_URL`, `LAWOFFICE_OPS_DIR`, `BACKUP_*`, `REMINDER_DISPATCH_DISABLED`, and 13 `PG*` vars plus `PGSSL` prefix regex.
  - Security P3-1 / DBRE P3: aligned `listScopedDockerContainers` to `--no-trunc` and made `snapshotDockerContainerIds` fail closed with `DOCKER_UNAVAILABLE` on non-zero `docker ps`.
- **Deferred follow-ups (explicitly out of scope for this CI-only PR):**
  - Security P2-1 / DBRE P2: `ops/scripts/drill-t20-backup-replication.mjs` omits top-level `releaseIdentity` from its returned report (Stage 2 still enforces `expectedReleaseIdentity` internally via `verifyRestoredAppHttp`); emit it in a future `ops/` PR and make it mandatory in `validateT20Report`.
  - DBRE P2: `PINNED_RESTIC_IMAGE` (`docker.io/restic/restic:0.17.3@sha256:8f5a62b422a2cb1277ea0dd6e826fe1acf649e5b9f02d60e5268d5fd1976255a`) is not yet mirrored in `mirror-ci-images.yml` / pre-pulled in `prepare-ci-images.sh recovery`; when host `restic` is absent on `ubuntu-latest`, `runRestic` pulls it directly by digest from Docker Hub. Track mirroring in a separate owner-approved `mirror-ci-images.yml` PR.
  - Remaining P3 defense-in-depth notes: `SIGINT`/`SIGTERM` synchronous exit in `run-recovery-drill.mjs` (mitigated on ephemeral GitHub-hosted runners + workflow `if: always()` cleanup), `NODE_OPTIONS`/`HTTP_PROXY`/`HTTPS_PROXY` scrubbing, `gen2.ociSkippedImmutable === 0` coupling to PUT-receipt behavior, `verifyE2ePlanStatic` `entry.label` uniqueness check, `verify-e2e-run` per-project non-empty check (already enforced in `quality-and-build`), and minor `ci-summary.mjs` display/atomic-write polish.

## Baseline comparison (4 latest successful `main` CI runs)

Measured via GitHub Actions API before edits (queue time `q` separated from execution time `exec`):

| Run ID | Head SHA | Wall | `Quality & Build` | `Int (1/2)` | `Int (2/2)` | `E2E (t09-t11)` | `E2E (t03-t05)` | `E2E (t06-t08)` | `Release amd64` | `Release arm64` |
|---|---|---|---|---|---|---|---|---|---|---|
| `53072054117` | `242788d9` | `1739s` (28m59s) | q=5s exec=180s | q=14s exec=826s | q=2s exec=384s | q=2s exec=1530s | q=2s exec=849s | q=2s exec=840s | q=2s exec=541s | q=4s exec=384s |
| `52896864006` | `0e721d07` | `2029s` (33m49s) | q=5s exec=244s | q=17s exec=905s | q=2s exec=380s | q=7s exec=1753s | q=11s exec=875s | q=21s exec=866s | q=5s exec=554s | q=4s exec=483s |
| `52887939016` | `fc0cd89e` | `2125s` (35m25s) | q=6s exec=331s | q=6s exec=1176s | q=2s exec=346s | q=7s exec=1770s | q=5s exec=894s | q=5s exec=837s | q=6s exec=673s | q=4s exec=490s |
| `52873883356` | `832b4372` | `1814s` (30m14s) | q=6s exec=278s | q=6s exec=1239s | q=18s exec=398s | q=6s exec=1515s | q=7s exec=961s | q=8s exec=1001s | q=14s exec=505s | q=5s exec=464s |

Run `53072054117` detailed breakdown:
- `Quality & Production Build`: lint `47s`, typecheck `25s`, unit `52s`, build `17s`.
- `E2E (t09-t11)`: `t09` `124` tests in `20.4m` (`desktop-1440`: 66 tests / `585.0s`; `tablet-768`: 23 / `182.1s`; `mobile-390`: 23 / `181.1s`; `cairo-profile`: 6 / `127.5s`; `newyork-profile`: 6 / `128.1s`; non-desktop sum `618.8s`), `t10` `8` tests / `59.6s`, `t11` `15` pass + `4` intentional remote skips / `2.0m`, `t11-remote-helper` `4` pass / `61s`.
- `Integration (1/2)`: `32` files, `721.3s` test sum (heavyweight `t19-backup-restore.test.ts` `383.8s`, `migration-upgrade.test.ts` `178.5s`, `prev-release-53-to-54-recovery.test.ts` `55.3s` all landed in shard 1). `Integration (2/2)`: `31` files, `295.1s` test sum.
- Neither standalone full `ops:drill:t19` nor `ops:drill:t20-replication -- --with-app-verify=true` ran in CI; `tests/integration/t20-backup-replication.test.ts` ran with `withAppVerify: false`.

## Behavior delivered

1. **Two mandatory, independently visible recovery jobs** running in parallel after `quality-and-build` on standard `ubuntu-latest` runners (no Playwright install, no artifact uploads, `prepare-ci-images.sh recovery` pulls pinned PostgreSQL only with fork-safe `GHCR_TOKEN`):
   - `Recovery T19 — Full restore` (`recovery-t19`)
   - `Recovery T20 — Replication restore` (`recovery-t20`)
2. **Isolated CI-only recovery wrapper (`.github/scripts/run-recovery-drill.mjs`):**
   - Verifies non-empty, non-symlink `.next/BUILD_ID`, `.next/server/server-reference-manifest.json`, `.next/release-identity.json`, full digest via `readBuildReleaseIdentity`, `HEAD === gitRevision === EXPECTED_EVENT_SHA`, and PR synthetic merge commit vs `PR_HEAD_SHA` inclusion.
   - Rejects unsafe CLI flags (`--report-url`, `--database-url`, `--no-app-verify`, `--with-app-verify`, etc.), scrubs inherited DB/report/restic/escrow/auth/party/storage/`RESTORE_MODE`/`BACKUP_*`/`PG*`/cloud/Telegram env vars, explicitly forces `reportUrl: null` (T19) and `adminDatabaseUrl: null, withAppVerify: true` (T20), enforces loopback-only disposable containers, cleans up only post-snapshot scoped containers (`--no-trunc`) and private workspace dirs.
   - Validates full T19 & T20 structured recovery proofs, RPO/RTO gates, fault/independence invariants, and zero secret/path leakage before emitting strictly allowlisted summary JSON labeled `SYNTHETIC_GITHUB_RUNNER_ONLY`.
3. **Balanced critical path with exact coverage verification (`.github/scripts/ci-test-plan.mjs`):**
   - Weighted LPT integration 2-shard partitioner across all `63` auto-discovered files (`30` / `511s` vs `33` / `511s`, `balanceRatio: 1`), preserving `fileParallelism: false` and auto-including future files (fallback weight `10s`).
   - E2E matrix keeps all 9 exact `shard` IDs required by `tests/unit/passkey-ci-guard.test.ts` (unmodified) while splitting `t09` into `desktop-1440` (`t09-desktop`) vs `tablet-768 mobile-390 cairo-profile newyork-profile` (`t09-responsive-tz-t16`), moving `t10`/`t11`/remote-helper to `t10-t11-t18`, `t08` to `t08-t12-t14`, and `t05` to `t05-t15a-t15c`.
   - Enforces canonical test ID set equality (`verify-e2e-equivalence`) in `quality-and-build` and executed-vs-discovered + unexplained-skip verification (`verify-e2e-run`, `verify-integration-run`) per shard, separating `t11` `default` and `remote_windows_helper` modes and preserving `t17` evidence screenshots on `t17` only.
4. **Fail-closed aggregate gate & leak-safe step summaries (`.github/scripts/ci-summary.mjs`):**
   - Preserves final check name `Lint, Test, and Build` (`test-and-build`), now requiring explicit `success` across all 7 mandatory upstream jobs (`quality-and-build`, `integration`, `e2e`, `release-verify-amd64`, `release-verify-arm64`, `recovery-t19`, `recovery-t20`).
   - Emits concise markdown GitHub Step Summaries covering coverage, synthetic RPO/RTO timings, durations, attempt number, failure category, and flaky/retried tests where present.

## Cost, security, and isolation verification

- Repository `MohamedAlksas/LawyerOS` verified `PUBLIC` (`isPrivate: false`) before edits and again before push.
- Standard GitHub-hosted `ubuntu-latest` runners only (plus existing `ubuntu-24.04-arm` for `release-verify-arm64`); no paid/larger/self-hosted runners, no third-party services, no new persistent caches, no new artifact uploads, no retention increases.
- Zero changes to `mirror-ci-images.yml`, `planning-validation.yml`, `ops/`, `src/`, `tests/`, `package.json`, branch protection, billing, or deployment logic.
- All GitHub Actions pinned to full 40-char SHAs; `persist-credentials: false` on all 8 checkouts; zero `${{ }}` inside `run:` blocks; zero `pull_request_target` or `packages: write`.

## Commands run locally

Executed in `D:\Lawyer\work\t20-github-restore-drills` (no Docker, DBs, builds, or full suites run locally):
- `node --test .github/scripts/ci-images.test.mjs .github/scripts/ci-test-plan.test.mjs .github/scripts/run-recovery-drill.test.mjs .github/scripts/ci-summary.test.mjs` — exit `0` (`35` tests: `34` pass, `0` fail, `1` skipped — Windows unprivileged symlink test).
- `"C:\Program Files\Git\bin\bash.exe" .github/scripts/test-ci-images.sh` — exit `0` (`Image fallback tests passed`).
- `node .github/scripts/ci-test-plan.mjs verify-integration-equivalence --total=2` — exit `0` (`63` files, `30/511s` vs `33/511s`, `balanceRatio: 1`).
- `node .github/scripts/ci-test-plan.mjs verify-e2e-static` — exit `0` (`9` shards, `19` suites, `t09` `1+4` projects, `remoteHelperShard: "t18"`, `t17EvidenceShard: "t17"`).
- `git diff --check 242788d95a94c15a64c8161cd402400c480ee7a6..HEAD` — exit `0`.

## Known limitations / `NOT RUN` checks

- Local Docker, PostgreSQL, `.next` build, full unit/integration/E2E suites, and standalone T19/T20 drills: `NOT RUN` locally by assignment constraint (verified via GitHub Actions on this PR head; live results recorded in PR body and final response).
- Windows unprivileged symlink rejection test in `run-recovery-drill.test.mjs`: `SKIPPED` locally on Windows (`EPERM`/`EACCES`); executes on Linux in CI `quality-and-build`.
- Synthetic runner recovery timings do **not** represent real offsite recovery (OCI/Drive/R2/USB), physical Windows host coverage, office internet bandwidth, or production-volume archive RPO/RTO. Does not authorize real client data or deployment.

## Rollback / recovery notes

Pure CI wiring and CI-only helper scripts — no database migrations, application behavior, deployment config, or live state changes. Roll back cleanly by reverting this PR's commits (`git revert`) on a PR targeting `main`.

## Unresolved decisions

- Owner review and merge authorization required on the draft PR.
- Recommended required status checks for downstream B/C/D PRs (configured only by owner if desired): `Lint, Test, and Build`, `Recovery T19 — Full restore`, `Recovery T20 — Replication restore`, and `Planning package validation` (when planning/docs files change).
