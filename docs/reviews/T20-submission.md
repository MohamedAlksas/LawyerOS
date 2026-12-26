# LawOffice OS — T20 Phase A Submission & Preparation Evidence Report

- **Task ID:** `T20` — **Phase A only** (Synthetic Lawyer Pilot Preparation)
- **Base commit / snapshot (`origin/main`):** `5bf4946226cd9920a7ab93edbeec503e5d2b826f` (PR #41 merged `2026-12-26T21:10:39Z`; 53 committed Prisma migrations)
- **Branch / Worktree:** `feature/t20-lawyer-pilot` / `D:\Lawyer-T20-Pilot`
- **Draft PR / Final Pushed SHA / Live GitHub Actions Rollup:** Reported in the draft PR description and final owner handoff report immediately after pushing to avoid a self-referencing commit SHA loop.
- **Pilot Phase Status:** `PREPARATION & TECHNICAL VERIFICATION COMPLETE — ACTUAL LAWYER OBSERVATION NOT RUN`
- **AC-18 Status:** `PENDING — ACTUAL LAWYER OBSERVATION REQUIRED`
- **T21 Status:** `NOT STARTED`

## Owner-Authorized Single-Agent Exception (T20 Phase A Only)

> **Explicit owner directive for T20 Phase A:** The project owner required single-agent execution inside one Gemini session, overriding the normal multi-agent / native Agency child requirement for this assignment only. Repository governance (`docs/AGENCY_AGENTS.md`, `docs/AGENCY_AGENT_ROUTING.json`, `.agents/`) was **not** modified.
>
> - **Execution mode:** Single Gemini session
> - **AI subagents invoked:** `0`
> - **Native child agents invoked:** `0`
> - **Delegated implementation:** `None`
> - **Delegated review:** `None`
> - **Owner-authorized execution exception:** `T20 Phase A only`

## Skills & Technical Reference Profiles Loaded

Project-local skills read in full during this session:
- `.agents/skills/lawoffice-delivery/SKILL.md`
- `.agents/skills/lawoffice-arabic-ui/SKILL.md`
- `.agents/skills/lawoffice-testing/SKILL.md`
- `.agents/skills/lawoffice-foundation/SKILL.md`
- `.agents/skills/lawoffice-domain/SKILL.md`
- `.agents/skills/lawoffice-finance/SKILL.md`
- `.agents/skills/lawoffice-security-operations/SKILL.md`

Specialist profiles consulted strictly as **read-only reference material** inside this single session (NOT invoked as separate agents):
- `.agents/skills/testing-reality-checker/SKILL.md` (`agency-reality-checker`)
- `.agents/skills/testing-accessibility-auditor/SKILL.md` (`agency-accessibility-auditor`)
- `.agents/skills/engineering-frontend-developer/SKILL.md` (`agency-frontend-developer`)

Canonical docs inspected: `PRODUCT.md`, `GLOSSARY.md`, `DESIGN.md`, `docs/PRD.md`, `docs/tasks/T20.md`, `docs/ROADMAP.md`, `docs/MIGRATION.md`, `docs/SCREENS.md`, `docs/WORKFLOWS.md`, `docs/DATA_MODEL.md`, `docs/SECURITY_OPERATIONS.md`, `docs/REVIEW_PROTOCOL.md`, `docs/GIT_WORKFLOW.md`, `docs/ANTIGRAVITY.md`, `docs/AGENCY_AGENTS.md`, `docs/AGENCY_AGENT_ROUTING.json`, `docs/reviews/T18-submission.md`, `docs/reviews/T19-submission.md`, `docs/reviews/POST-T19-AUDIT-FIX-submission.md`, `docs/reviews/Diwan-2.1-submission.md`, `docs/reviews/Diwan-2.2-motion-submission.md`.

## Slice Routing Decision

- Single-session owner-assigned Phase A preparation slice covering isolated pilot tooling (`scripts/pilot/t20/`), unit/integration tests (`tests/unit/t20-pilot-tooling.test.ts`, `tests/integration/t20-pilot-seed.test.ts`), pilot documentation (`docs/pilot/T20/`), and this submission (`docs/reviews/T20-submission.md`).
- **Zero edits** to `src/`, `prisma/`, `package.json`, `package-lock.json`, `.github/`, `ops/`, or `.agents/`.

## Predecessor & T19 Recovery Readiness Verification (Live `origin/main`)

| Item | Verified Fact |
|---|---|
| `origin/main` SHA | `5bf4946226cd9920a7ab93edbeec503e5d2b826f` (53 migrations) |
| PR #37 (`T18`) | `MERGED` (`2026-12-18T19:16:24Z`, `dbee51859d0bc317cd879c5ab82dde551975f0bb`) |
| PR #38 (`Diwan 2.0`) | `MERGED` (`2026-12-21T17:49:10Z`, `fd2e78a9804d5b23424ad2e575bb1066e4128864`) |
| PR #39 (`T19`) | `MERGED` (`2026-12-25T15:55:00Z`, `2ff0cdff316e51b6b51739c2e5eaf0cb969c3089`) |
| PR #40 (`Post-T19 audit fixes`) | `MERGED` (`2026-12-26T01:55:48Z`, `9ba5bafecda38b10a2d52f6c059cda18526f89a0`) |
| PR #41 (`Diwan 2.1/2.2`) | `MERGED` (`2026-12-26T21:10:39Z`, `5bf4946226cd9920a7ab93edbeec503e5d2b826f`) |
| Post-merge CI Run `52009177696` | `14/14` jobs `success` (incl. `Integration Tests (1/2)` `160808480581`, `(2/2)` `160808480621`, `Release Verify (linux/amd64)` `160808480666`, `(linux/arm64)` `160808480583`, all 8 E2E shards) |
| Post-merge Planning Run `52009177755` | `validate-planning` (`160807257880`) `success` |
| `F05_OLDEST_SURVIVOR_PROOF` (live job `160808480581`) | `expectedOldestRetainedId === actualOldestSurvivingId === restoredSnapshotId === "8a46ee0968674f96631a834c4bf83f3266a6df5ea25d33a8092d57abc9470bf0"`, `oldestTimestamp: "2025-12-15T12:00:00Z"`, `oldestBundleBackupId: "bkp-20261226T211638Z-1072e197"`, `survivingCount: 29`, `removedCount: 9`, `stage2Verified: true` |
| `R3_03_LEGACY_52_MIGRATION_PROOF` (live job `160808480581`) | `sourceCommit: "c6a7495b24daa9fc3313b0e49abcfca275d15239"`, `snapshotId: "e82b055ea9b48bd51ace8c482df2c2473f888231bf6b392e8d152c4a05cfe771"`, `backupId: "bkp-20261226T212043Z-91c2d164"`, `originalSchemaMigrationCount: 52`, `destinationSchemaMigrationCount: 53`, `recoveryMode: "ARCHIVAL_LEGACY_INSPECTION"`, `legacyReleaseMetadataWaived: true`, `reconciledInheritedBackupId: "bkp-20261226T212043Z-91c2d164"`, `reconciledInheritedGate: true`, `ordinaryCertifyRefused: true`, `missingTimingTableRefused: true`, `postImportHookResidualVerified: true` |
| `R4_02_RETENTION_ISOLATION_PROOF` | `poisonedParentNeutralized: true`, `testRepoSelected: true`, `decoyUntouched: true` (`18→18`), `beforeCount: 23`, `actualRemovedCount: 4`, `afterCount: 19`, `checkReadDataOk: true` |
| `R5_02_COMPOSE_MODE_PROOF` | `matrixCasesPerRole: 15`, `rolesVerified: ["app","worker"]`, `blockedRuns: 20`, `blockedChildMarkerHits: 0`, `allowedControlHits: 10`, `uid10001ReadabilityVerified: true` |

**Unresolved production-only T19 gates (`NOT RUN` — do not block synthetic pilot, MUST precede real-data production):**
1. Live Cloudflare R2 offsite backup & readback verification.
2. Physically disconnected rotating USB drive backup drill.
3. Live deployed Cloudflare Worker Cron external watchdog notification delivery.
4. Production archive-volume RPO/RTO measurement.
5. Real production environment & OCI Home Region confidentiality review.

## Changed Files (All Scoped to T20 Phase A)

### Pilot Tooling (`scripts/pilot/t20/`)
- `scripts/pilot/t20/env-guard.ts`
- `scripts/pilot/t20/synthetic-files.ts`
- `scripts/pilot/t20/dataset-spec.ts`
- `scripts/pilot/t20/seed-pilot.ts`
- `scripts/pilot/t20/setup-pilot-account.ts`
- `scripts/pilot/t20/generate-printable-pdfs.ts`
- `scripts/pilot/t20/run-technical-dry-run.ts`

### Tests
- `tests/unit/t20-pilot-tooling.test.ts` (11 unit tests)
- `tests/integration/t20-pilot-seed.test.ts` (2 real PostgreSQL integration tests)

### Pilot Documentation Package (`docs/pilot/T20/` + Submission)
- `docs/pilot/T20/README.md`
- `docs/pilot/T20/PILOT-PLAN.md`
- `docs/pilot/T20/SYNTHETIC-DATASET.md`
- `docs/pilot/T20/TRAINING-AR.md`
- `docs/pilot/T20/SCENARIOS.md`
- `docs/pilot/T20/OBSERVATION-LOG.md`
- `docs/pilot/T20/FINDINGS-REGISTER.md`
- `docs/pilot/T20/ACCEPTANCE-MATRIX.md`
- `docs/pilot/T20/DAILY-RECONCILIATION-AR.md`
- `docs/pilot/T20/ENVIRONMENT-RUNBOOK.md`
- `docs/pilot/T20/OWNER-HANDOFF.md`
- `docs/reviews/T20-submission.md`

## Commands Actually Run & Observed Results (Local)

| Command | Exit | Key Observed Output |
|---|---|---|
| `npm.cmd ci` (in `D:\Lawyer-T20-Pilot`) | `0` | 619 packages added; Prisma Client v7.10.1 generated; Playwright 1.65.0 |
| `npx.cmd prisma migrate deploy` + `status` on `lawoffice_t20_pilot` (`55440`) | `0` | 53 migrations applied; `Database schema is up to date!` |
| `npx.cmd prisma migrate deploy` + `status` on `lawoffice_t20_test` (`55441`) | `0` | 53 migrations applied; `Database schema is up to date!` |
| `npm.cmd run build` (`NODE_ENV=production`) | `0` | `rel-0.1.0-5bf4946226cd`, `nextBuildId: HkxkKIXAfNXeBmvMHZgN7`, `buildArtifactSha256: 6b6709dfcd68db5f3713220841b8cf978b030904d1ad0d83360883722d16aab2` |
| `npm.cmd run lint` | `0` | `0 errors, 4 pre-existing warnings` (`0` warnings in T20 files) |
| `npm.cmd run typecheck` | `0` | Clean strict `tsc --noEmit` |
| `npm.cmd run test` (CI-equivalent env vars, sequential) | `1` → retry `0` | `51/52` files (`739/740` tests) passed, incl. `tests/unit/t20-pilot-tooling.test.ts` (`11/11` in `13ms`). Single pre-existing Windows disk I/O timeout in `t18-round4-regressions.test.ts` (`11106ms` vs `10000ms` default); standalone retry passed `11/11` (`5869ms`, exit `0`). |
| `npx.cmd vitest run tests/integration/t20-pilot-seed.test.ts` | `0` | `2/2` passed on real PostgreSQL 16.8 (`13561ms` initial seed + `1214ms` idempotent non-destructive rerun preserving lawyer-created matter) |
| `setup-pilot-account.ts --env-file pilot.env` | `0` | `PROVISIONED_AND_VERIFIED` (`pilot.t20@diwan.test`, `mfaVerified: true`, `10` recovery codes; zero secrets printed; saved to `D:\LawOffice-T20-Runtime\access\PILOT-ACCESS-PRIVATE.md`) |
| `seed-pilot.ts --env-file pilot.env --chromium-pdfs` (Run 1) | `0` | `createdInThisRun: 69`, `reusedInThisRun: 0`, `parties: 10`, `matters: 5`, `proceedings: 6`, `hearings: 7`, `tasks: 5`, `deadlines: 2`, `documents: 4`, `documentVersions: 5`, `pdf20PageCount: 20`, `matchesExpectedOracle: true` |
| `seed-pilot.ts --env-file pilot.env --chromium-pdfs` (Run 2) | `0` | `createdInThisRun: 0`, `reusedInThisRun: 59`, `matchesExpectedOracle: true` (live idempotency verified) |
| Persistent server `http://127.0.0.1:3200` (PID `31368`) | `0` | `/api/health/ready` `HTTP 200` (`database: connected`, `171ms`; honest `disk: urgent 91.34%`, `worker: unknown`, `backup: unknown/MARKER_MISSING`); `/login` `HTTP 200` (`dir="rtl"`, `lang="ar-EG"`) |
| `npx.cmd tsx scripts/pilot/t20/run-technical-dry-run.ts` | `0` | `17 PASS, 0 FAIL, 0 NOT_RUN` (`D:\LawOffice-T20-Evidence\dry-run-results.json`) |
| `npx.cmd tsx scripts/pilot/t20/generate-printable-pdfs.ts` | `0` | 3 polished printable PDFs generated & preview PNGs visually verified |
| `scripts/Validate-AntigravityKit.ps1` | `0` | `TaskCards=23, ProjectSkills=7, Result=PASS, Issues=0` (`-ExecutionPolicy Bypass`; PowerShell 5.1 CRLF churn on `outputs/Prompt-Skill-Validation.json` reverted) |

## Local Artifacts Outside Git

- Private access card: `D:\LawOffice-T20-Runtime\access\PILOT-ACCESS-PRIVATE.md` (NEVER committed or printed)
- Persistent pilot manifest: `D:\LawOffice-T20-Runtime\manifest\t20-pilot-manifest.json`
- Session 3 local fixture files: `D:\LawOffice-T20-Runtime\fixtures\`
- Printable PDFs:
  - `D:\LawOffice-T20-Evidence\pdfs\T20-Training-Sessions-AR.pdf` (`198,411` bytes)
  - `D:\LawOffice-T20-Evidence\pdfs\T20-Observation-Log-AR.pdf` (`171,627` bytes)
  - `D:\LawOffice-T20-Evidence\pdfs\T20-Daily-Reconciliation-AR.pdf` (`166,246` bytes)
- Dry-run JSON & screenshots: `D:\LawOffice-T20-Evidence\dry-run-results.json`, `D:\LawOffice-T20-Evidence\screenshots\`, `D:\LawOffice-T20-Evidence\pdfs\previews\`

## Schema / Data Migrations

- **None.** Existing 53 committed Prisma migrations were deployed verbatim to the two newly created isolated T20 databases (`55440` and `55441`). Zero migrations added or altered.

## Security / Privacy Effects

- Zero real client data, credentials, TOTP secrets, recovery codes, or encryption keys in Git, logs, PR text, screenshots, or reports.
- Independent secrets generated for T20 persistent pilot; zero reuse of owner preview secrets or storage.
- Owner's active preview (`http://127.0.0.1:3001`, `diwan-preview-41-db-1226`, port `12015`) strictly protected and untouched.
- Loopback-only binding (`127.0.0.1:3200`) with cookie isolation documented via dedicated browser profile (`D:\LawOffice-T20-Runtime\browser-profile`).
- Truthful `NOT_SCANNED_POLICY` (`لم يُفحص ضد الفيروسات`) preserved per ADR-0003.

## Technical Dry-Run Findings (No `src/` Edits Made)

- `T20-DR-01` (**P3**): At `200%` text scaling (`32px` root font-size) on `1440px`, header search placeholder clips to `"اب..."` and the narrow `"يحتاج انتباهك"` alert card wraps word-per-line (zero horizontal overflow; controls remain usable).
- `T20-DR-02` (**P3**): Home alert strings display `"يوجد 1 موعداً قانونياً"` / `"يوجد 1 مهمة متأخرة"` rather than natural Arabic singular phrasing.

## Known Limitations & `NOT RUN` Checks

- **Actual observed lawyer pilot (Phase B):** `NOT RUN` — awaiting participation by the project owner's father.
- **Elapsed 7–14-day pilot window:** `NOT STARTED`.
- **`AC-18`:** `PENDING — ACTUAL LAWYER OBSERVATION REQUIRED`.
- **Physical mobile/tablet devices & real two-device network test:** `NOT RUN`.
- **Manual screen-reader testing (NVDA/VoiceOver):** `NOT RUN`.
- **Local full integration shards (`1/2`, `2/2`) and all 18 local Playwright E2E configs (`t03`–`t18`):** Executed on Ubuntu GitHub Actions CI on the exact PR head SHA (avoiding extended Windows CPU contention against the owner's active preview).
- **Local `Release Verify (linux/amd64)` & `(linux/arm64)` and `validate-planning` (`pwsh`):** CI-only; verified via GitHub Actions job logs.
- **Production-only T19 gates (R2, USB, live Worker Cron watchdog, production-volume RPO/RTO):** `NOT RUN`.
- **Host disk headroom warning observed on `/api/health/ready`:** `disk.maxUsedPercent = 91.34%` (urgent threshold `85%`) — owner awareness note; T20 Phase A did not delete any unrelated files or Docker volumes.

## Rollback / Recovery Notes

- Revert this PR branch to remove T20 preparation scripts/tests/docs cleanly; zero application source or schema changes exist.
- Stop only T20 pilot server PID (`D:\LawOffice-T20-Runtime\logs\pilot-server.pid`) and `docker stop lawoffice-t20-pilot-pg` if desired without affecting owner preview or unrelated containers.

## Unresolved Decisions

See [`docs/pilot/T20/OWNER-HANDOFF.md`](../pilot/T20/OWNER-HANDOFF.md) Section 3 (lawyer availability, pilot start date, approved devices, two-device private HTTPS access method, printing availability, and production-only T19 gates before any `T21`).
