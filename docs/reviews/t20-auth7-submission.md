# T20 Workstream A (`t20-auth7`) Submission — Android Passkey Sign-In and Optional Seven-Day Remembered Browsers

## 1. Metadata & Git Publication

- **Task ID:** `T20 / t20-auth7` (Independent Workstream A — sign-in and remembered browsers)
- **PR Title:** `feat(auth): Android passkey sign-in and optional seven-day remembered browsers`
- **Repository:** `https://github.com/MohamedAlksas/LawyerOS.git`
- **Approved Baseline (`origin/main` after PR #44):** `6b43c344c9a3eac1b2294eb836378b5abbf9aedd`
- **Branch:** `feature/t20-android-passkey-trusted-device`
- **Upstream:** `origin/feature/t20-android-passkey-trusted-device`
- **Draft PR URL:** `https://github.com/MohamedAlksas/LawyerOS/pull/46` (OPEN, Draft — owner review required; NOT merged, NOT marked ready, NOT auto-merged)
- **Isolated Worktree:** `D:\Diwan-T20-Auth` (`core.hooksPath = .githooks`; `D:\Lawyer` untouched)
- **CI-Verified Code SHA:** `f71e461d8cc1e055e6d4b5f0fa4a3cd932c0e07a`
- **Observed Synthetic PR Merge SHA (during CI):** `be55709547992e2037f4e5c824fddcfabc5cdec4` (`refs/pull/46/merge`, distinct from branch head SHA)
- **Final Docs Commit SHA:** Recorded on branch HEAD (`git diff f71e461d8cc1e055e6d4b5f0fa4a3cd932c0e07a..HEAD --stat` touches ONLY `docs/reviews/t20-auth7-submission.md`; `.github/workflows/ci.yml` ignores `docs/**` on `pull_request`, while `planning-validation.yml` runs on the final HEAD).
- **Commit History (oldest → newest):**
  1. `f04ea8146463f850001f6d7247ed1899278d54db` — `feat(auth): Android passkey sign-in and optional 7-day remembered browsers`
  2. `bf9c728db1f5003f0cb74c821e0e01f921a254d3` — `fix(auth): reconcile security review findings on revocation and cookies`
  3. `59548490188a9c8cf4382b6504db013b43e11c7c` — `fix(auth): preserve Set-Cookie headers alongside remembered-browser cookie mutations`
  4. `f71e461d8cc1e055e6d4b5f0fa4a3cd932c0e07a` — `test(auth): align integration tests with 60m idle timeout, direct UV passkey, and remembered-browser schema`
  5. Docs submission commit (this file): `docs/reviews/t20-auth7-submission.md`

## 2. Changed Files (`origin/main...HEAD`)

42 code/test/doc files plus this submission report (`docs/reviews/T20-submission.md` was NOT created or modified):

- `docs/SECURITY_OPERATIONS.md` (M)
- `docs/reviews/t20-auth7-submission.md` (A)
- `ops/runbooks/backup-and-recovery.md` (M)
- `ops/runbooks/operations-upgrade-rollback.md` (M)
- `ops/scripts/release-baseline.mjs` (M)
- `ops/scripts/run-restore.mjs` (M)
- `outputs/LawOffice-OS-Master-Plan.md` (M)
- `playwright.passkey.config.ts` (M)
- `prisma/migrations/20261229000000_add_remembered_browser/migration.sql` (A)
- `prisma/schema.prisma` (M)
- `src/app/api/auth/[...all]/route.ts` (M)
- `src/app/api/auth/view-session/route.ts` (M)
- `src/app/login/page.tsx` (M)
- `src/app/settings/security/actions.ts` (M)
- `src/app/settings/security/page.tsx` (M)
- `src/app/settings/security/security-client.tsx` (M)
- `src/components/authenticated-app-shell.tsx` (M)
- `src/lib/auth.ts` (M)
- `src/modules/identity/index.ts` (M)
- `src/modules/identity/passkeys.ts` (M)
- `src/modules/identity/recovery-codes.ts` (M)
- `src/modules/identity/remembered-browsers.ts` (A)
- `src/modules/identity/require-actor.ts` (M)
- `src/modules/identity/session-limits.ts` (M)
- `src/modules/identity/sessions.ts` (M)
- `src/modules/identity/types.ts` (M)
- `src/modules/operations/export-service.ts` (M)
- `tests/e2e/passkey.spec.ts` (M)
- `tests/e2e/remembered-browser.spec.ts` (A)
- `tests/helpers/prev-release-6c7730e-producer.ts` (M)
- `tests/helpers/t19-r1-c6a7495-producer.ts` (M)
- `tests/integration/auth-integration.test.ts` (M)
- `tests/integration/matter-migration-upgrade.test.ts` (M)
- `tests/integration/passkey-backup-restore.test.ts` (M)
- `tests/integration/passkey-integration.test.ts` (M)
- `tests/integration/prev-release-53-to-54-recovery.test.ts` (M)
- `tests/integration/remembered-browser-integration.test.ts` (A)
- `tests/integration/t16-print-exports.test.ts` (M)
- `tests/integration/t19-backup-restore.test.ts` (M)
- `tests/unit/prev-release-53-to-54.test.ts` (M)
- `tests/unit/remembered-browser.test.ts` (A)
- `tests/unit/t19-backup-restore.test.ts` (M)
- `tests/unit/ui-shell-fixes.test.ts` (M)

Unchanged by scope rule: `package-lock.json`, `.github/workflows/ci.yml`, launch animation (`src/components/diwan-launch-stage.tsx`), logo, PWA manifest/identity, `docs/reviews/T20-submission.md`, sibling worktrees, `.agents/`, `.codex/`, `.opencode/`.

## 3. Skills Loaded

- `d:\Lawyer\.agents\skills\lawoffice-delivery\SKILL.md` — Single-task scope, verified baseline `6b43c34`, native Agency delegation, honest submission & draft-PR stop gate.
- `d:\Lawyer\.agents\skills\lawoffice-foundation\SKILL.md` — Version compatibility checks (`next@16.4.6`, `better-auth@1.7.20`, `@better-auth/passkey@1.7.20`, `prisma@7.10.1`), pinned lockfile, isolated loopback PostgreSQL (`127.0.0.1:55561`).
- `d:\Lawyer\.agents\skills\lawoffice-testing\SKILL.md` — Module behavior tests, real PostgreSQL integration (no SQLite/mocks), Arabic RTL Playwright WebAuthn journeys, honest `NOT RUN` reporting.
- `d:\Lawyer\.agents\skills\lawoffice-arabic-ui\SKILL.md` — Egyptian Arabic RTL (`ar-EG`, `Africa/Cairo`), mixed-direction values, 320/390/768/1440 px & 200% zoom inspection, no auth secrets in client storage.
- `d:\Lawyer\.agents\skills\lawoffice-security-operations\SKILL.md` — Better Auth/MFA/WebAuthn UV enforcement, opaque HttpOnly/SameSite/Secure cookie policy, `Set-Cookie` preservation, audit redaction, restore invalidation (`run-restore.mjs` step 5g).

## 4. Slice Routing Decision

This owner-authorized T20 Workstream A slice modifies authentication policy, session issuance/revocation, additive schema migration #55, Arabic RTL login/security settings UI, and regression/E2E suites. Ownership was split into five bounded native roles with a single writer per path and a frozen read-only security reviewer:

- Lead (`agency-identity-access-engineer`): trust decisions, `src/lib/auth.ts`, `src/modules/identity/`, `src/app/api/auth/`, `src/modules/operations/export-service.ts`, `docs/SECURITY_OPERATIONS.md`.
- DB Reliability (`agency-database-reliability-engineer`): `prisma/schema.prisma`, additive migration #55, `ops/scripts/release-baseline.mjs`, `ops/scripts/run-restore.mjs`, minimal backup/upgrade runbook updates.
- Frontend (`agency-frontend-developer`): `src/app/login/page.tsx`, `src/app/settings/security/*`, minimal `ViewSession` typing in `src/components/authenticated-app-shell.tsx`.
- Test Automation (`agency-test-automation-engineer`): new & updated unit, integration, and Playwright WebAuthn specs and helper producers.
- Independent Security Reviewer (`agency-application-security-engineer`): read-only review against frozen SHAs `f04ea81`, `bf9c728`, and `5954849`.

## 5. Agency Agent Evidence (Native Swarm)

All five agents were invoked natively using canonical `TypeName`s (zero drift, no registration aliases needed, no nested agents spawned, inherited model). Both `.agents/agents/<name>.md` and `.agents/skills/<skill>/SKILL.md` SHA-256 hashes were re-verified identically in `D:\Lawyer` and `D:\Diwan-T20-Auth`.

| Role | Agent / Conversation ID | Canonical Definition Path & SHA-256 | Skill Profile Path & SHA-256 | Owned Scope | Inspected SHAs | Concrete Findings / Actions | Reconciliation / Exits |
|---|---|---|---|---|---|---|---|
| Lead | `agency-identity-access-engineer` / `67b58919-369c-4c85-b853-e180105591e4` | `.agents/agents/agency-identity-access-engineer.md` (`7e83396aedd3f7fe7fbdb2c163eb598b253d491abac8c1af2fd9c453196e11a0`) | `.agents/skills/engineering-identity-access-engineer/SKILL.md` (`34163d05151805a8f320bf89c4a25ce2743cb96090592ea0d6d34da6533ef618`) | `src/lib/auth.ts`, `src/modules/identity/*`, `src/app/api/auth/*`, `src/modules/operations/export-service.ts`, `docs/SECURITY_OPERATIONS.md` | `6b43c34`, `f04ea81`, `bf9c728`, `5954849` | Implemented 60m/12h ordinary limits, 168h fixed non-sliding `remembered_browser` grants, direct UV-verified passkey sign-in (`UP=1 && UV=1`, `401 PASSKEY_UV_REQUIRED` otherwise), non-fresh `freshUntil: null` boundary, `?hint=hybrid`, strict boolean `rememberBrowser`, `verify-backup-code` / `regenerateRecoveryCodes` / `delete-passkey` revocations. Fixed P2 #1 (`delete-passkey` fail-closed `500`), P3 #1–#4/#6 in `bf9c728`, and Next.js `Set-Cookie` clobber via RFC 6265 `formatSetCookieHeader` + `appendSetCookie` in `5954849`. | All P0/P1/P2 reconciled; eslint exit `0`; CI `Quality`, `Int 1/2`, `Int 2/2`, `E2E (passkey)` `success`. |
| DB Reliability | `agency-database-reliability-engineer` / `921c1d63-742f-43c7-85b9-6186dc654862` | `.agents/agents/agency-database-reliability-engineer.md` (`08f9a4aebb981aa1f0fe48d8ad678cee89497485c1eb5d420668566a10287d45`) | `.agents/skills/engineering-database-reliability-engineer/SKILL.md` (`c17d3c559d25049697f19a76852661d531430a900208b4a5aefcdd2d9944547e`) | `prisma/schema.prisma`, `prisma/migrations/20261229000000_add_remembered_browser/migration.sql`, `ops/scripts/release-baseline.mjs`, `ops/scripts/run-restore.mjs`, minimal `ops/runbooks/*.md` | `6b43c34`, `f04ea81` | Added `RememberedBrowser` and `RememberedBrowserSession` tables without `ALTER TABLE` on existing tables (respecting `verifyAdditiveForwardSafeSql`: `{ ok: true, statementCount: 9 }`). Pinned migration #55 as 5th entry in `REVIEWED_FORWARD_SAFE_MIGRATIONS` (T18/T19 pins intact). Added `run-restore.mjs` step 5g deleting `remembered_browser` rows (cascading links) on restore. | Clean 55-migration deploy & 54→55 upgrade verified (`exit 0`); CI `Release Verify (amd64 & arm64)` `success`. |
| Frontend | `agency-frontend-developer` / `2f369826-dec8-4026-ae93-876c620eb89c` | `.agents/agents/agency-frontend-developer.md` (`c711d1f92c1f72555ab31e891dda47d84d1de7b4494ac186d0d27d93898acd63`) | `.agents/skills/engineering-frontend-developer/SKILL.md` (`69d473c132831e0861bbf3cc50bb933c1dc231d74872b08731c3b453d79925f0`) | `src/app/login/page.tsx`, `src/app/settings/security/*`, `src/components/authenticated-app-shell.tsx` | `6b43c34`, `f04ea81`, `bf9c728` | Added «الدخول باستخدام الموبايل» (`?hint=hybrid`) + instructions, native `navigator.credentials.get` helper (no transitive `@simplewebauthn/browser`), unchecked `#remember-browser` (`تذكّر هذا الجهاز لمدة ٧ أيام`) + visible unlocked-PC warning preserving `t04-11` Tab order & `DiwanAuthStage` intro. Added Security Settings remembered-browsers list (Cairo times, current badge, single/all revoke with `ConfirmModal`). Reconciled cookie clears on self-revoke/recovery regeneration in `bf9c728`. | Playwright `passkey` + `remembered-browser` 13/13 passed locally & on CI; 6 sanitized screenshots captured outside Git. |
| Test Automation | `agency-test-automation-engineer` / `453b8225-7752-42aa-87de-ded082bc1e83` | `.agents/agents/agency-test-automation-engineer.md` (`bf299d591248367363c1a5ec348233b8ab8eac3516ce2f77cbfe137c3ed041d6`) | `.agents/skills/testing-test-automation-engineer/SKILL.md` (`af5a9b7ef8ecedf45988ae39ee169050b036037466a4d7fc4bf476fad847cab4`) | `tests/unit/*`, `tests/integration/*`, `tests/e2e/*`, `tests/helpers/*`, `playwright.passkey.config.ts` | `6b43c34`, `f04ea81`, `5954849`, `f71e461` | Authored `remembered-browser` unit/integration/E2E suites, updated passkey & recovery fixtures while preserving `prev-release-6c7730e` provenance (`FIXTURE_6C7730E_EXCLUDED_MIGRATIONS`). Updated 4 CI-uncovered integration tests in `f71e461` (`prev-release-53-to-54-recovery`, `t16-print-exports`, `auth-integration`, `matter-migration-upgrade`) without modifying `src/` or weakening `require-actor.ts` fail-closed behavior. | eslint & `git diff --check` exit `0`; CI `Int 1/2` (28/28), `Int 2/2` (27/27), `Quality` (62/62), `E2E (passkey)` (13/13) `success`. |
| Independent Security Reviewer | `agency-application-security-engineer` / `5dd6ceb7-ef42-4542-a44d-263f1416b8e7` | `.agents/agents/agency-application-security-engineer.md` (`54ce453d1b97a0a3af101008029ab276771101068f5c7d210d4278f9d25d0c0e`) | `.agents/skills/security-appsec-engineer/SKILL.md` (`77c29a754e6c25b97f189c06d8459b02fd29f4d8de8602ca53740f4c92a1f259`) | Read-only review | `f04ea81`, `bf9c728`, `5954849` | On `f04ea81`: 0 P0, 0 P1, 1 P2 (`delete-passkey` `.catch(() => {})` fail-open), 6 P3 hygiene notes. Re-verified `bf9c728` and targeted `Set-Cookie` fix on `5954849`: **0 P0 / 0 P1 / 0 P2 remaining**. | Final verdict: no open P0/P1/P2 findings. |

## 6. Behavior Delivered, Before/After Policy Matrix & Risk Disclosure

| Control | Before (PR #43 / #44 baseline) | After (`t20-auth7` / T20 owner decision) |
|---|---|---|
| Ordinary inactivity timeout | 30 minutes | 60 minutes (`INACTIVITY_TIMEOUT_MS`) |
| Ordinary max session lifetime | 12 hours | 12 hours (`MAX_SESSION_LIFETIME_MS`) |
| Remembered browser grant | Disabled | Opt-in unchecked checkbox `تذكّر هذا الجهاز لمدة ٧ أيام`; fixed, immutable, non-sliding `168h` (`<` strict boundary); opaque 256-bit random cookie (`__Secure-lawoffice.remembered_browser` on HTTPS, `lawoffice.remembered_browser` on loopback HTTP; `HttpOnly; SameSite=Lax; Path=/`), HMAC-SHA256 hash only in `remembered_browser.tokenHash` |
| Passkey UV sign-in (`OWNER` with verified 2FA) | Always demanded second TOTP prompt | Direct session when server verifies challenge, exact origin & RP ID, signature, credential/account binding, `UP=1`, and `UV=1`; rejects unverified assertions (`401 PASSKEY_UV_REQUIRED`) |
| Password sign-in MFA | Required TOTP or backup code | Unchanged — required unconditionally before any remembered grant is issued |
| Sensitive step-up (passkey enroll/delete, password change, recovery codes) | Fresh Password + TOTP session (10 min) | Unchanged — `passkey_uv` and silently resumed remembered-browser sessions have `freshUntil: null` |
| Better Auth `trustDevice` cookie | Disabled (`0`) and stripped | Permanently disabled (`trustDeviceMaxAge: 0`) and stripped |
| Emergency backup-code sign-in | Issued ordinary session | Revokes all `remembered_browser` grants for the user and ignores `rememberBrowser` |
| Recovery-code regeneration & passkey deletion | Rotated codes / deleted passkey | Revokes all `remembered_browser` grants (unlinking initiating fresh session; `delete-passkey` fails closed with `500` on revocation error) and clears stale RB cookies |
| Explicit sign-out / remote revocation / restore | Revoked session(s) | Revokes linked grant(s) + sibling sessions, clears cookies; `run-restore.mjs` step 5g purges `remembered_browser` on restore |
| Android cross-device picker | Generic passkey button only | Adds «الدخول باستخدام الموبايل» (`?hint=hybrid` preference only, browser-native QR/BLE picker, Arabic instructions, password fallback) while preserving «الدخول بمفتاح مرور» |
| Security Settings (`الإعدادات ← الأمان`) | Sessions only | Lists remembered browsers (friendly label, current marker, Cairo expiry) with single/all revocation & unlocked-PC warning |

**Intentional decision note:** Unchecking `#remember-browser` on a browser that already holds an active grant prevents issuing a *new* grant without silently revoking the existing grant; explicit sign-out or Security Settings revocation clears it.

**Unlocked-PC / shared-device risk disclosure:** The fixed 7-day (`168h`) remembered browser option is an **explicit usability exception** authorized by the project owner — **not** a universal security recommendation. On a Windows 11 PC without a password or screen lock, anyone with access to the same browser profile can open Diwan and read authorized office data until the fixed 168-hour deadline expires or the grant is revoked. It must never be enabled on shared or borrowed devices.

**Official & Installed Package References:**
- Google Passkeys Use Cases: `https://developers.google.com/identity/passkeys/use-cases`
- OWASP Session Management Cheat Sheet: `https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html`
- Installed versions verified in `package-lock.json`: `next@16.4.6`, `better-auth@1.7.20`, `@better-auth/passkey@1.7.20`, `@simplewebauthn/server@13.3.3`, `prisma@7.10.1`, `@prisma/client@7.10.1`, `@playwright/test@1.65.0`, `vitest@5.1.0`, `typescript@5.8.3`.

## 7. Schema Migration #55, Upgrade & Rollback / Recovery Notes

- **Migration:** `prisma/migrations/20261229000000_add_remembered_browser/migration.sql` (1981 bytes, LF-only)
  - SHA-256: `73cd468db545752cf4055eeadce1055141bba04791e6aebd6c06b7b5a9769136`
  - Git blob SHA-1: `ed86d7e4ea601e16b806287ec272e41b0bbdf1b4`
  - Additive only: creates `remembered_browser` and `remembered_browser_session` with FKs to `user(id)` and `session(id)` (`ON DELETE CASCADE`). Zero `ALTER TABLE` on existing tables.
  - `verifyAdditiveForwardSafeSql`: `{ ok: true, statementCount: 9 }`.
- **Clean & Upgrade Verification:** Fresh 55-migration `prisma migrate deploy` and 54→55 upgrade verified on disposable PostgreSQL 16.8 (`t20-auth7-pg`, `127.0.0.1:55561`, `AFTER_UPGRADE_COUNT=55`, exit `0`).
- **Restore Invalidation:** `ops/scripts/run-restore.mjs` step 5g checks `to_regclass('public.remembered_browser')`, deletes all rows (cascading `remembered_browser_session`), and reports `revokedRememberedBrowsersCount`. `REVIEWED_BASELINE_PINS['t18-r1-6aa090e']` remains untouched.
- **Rollback Strategy:** Application rollback to the previous 54-migration release is non-destructive because existing tables (`user`, `session`, etc.) were not altered; existing unremembered sessions remain compatible. Before restarting the new release, deploy migration #55 first (`requireActor()` intentionally fails closed with `P2021` if `remembered_browser_session` is absent). Do NOT apply live migrations from this task.

## 8. Actual Checks & Results

### Environment
- Host OS: `Microsoft Windows NT 10.0.26300.0`
- Node.js: `v26.13.0`
- Playwright: `1.65.0` / Chromium `1254` (`chrome-win64\chrome.exe`)
- Isolated PostgreSQL: `postgres:16.8-alpine` (`t20-auth7-pg`, `127.0.0.1:55561`, `--tmpfs`, `TZ=UTC`)

### Local Commands & Exits
- `npm.cmd ci` (under `Local\DiwanT20HeavyChecks`): exit `0` (7m27s).
- `prisma migrate deploy` (clean 55 + 54→55 upgrade on temp DB): exit `0`.
- `eslint .` (`f04ea81`): exit `0` (0 errors, 4 pre-existing unrelated warnings); eslint on all modified files in `bf9c728`, `5954849`, and `f71e461`: exit `0` (0 errors, 0 warnings).
- `tsc --noEmit` (`f04ea81`): exit `0`.
- `vitest run tests/unit` (`task-225` at `f04ea81`): initial run 60/62 passed, 2 failed (`db-pool.test.ts` due to `.env.test` `PASSKEY_*` auto-load; `ui-shell-fixes.test.ts` missing mock tx models), 3 Windows symlink `EPERM` skips in `prev-release-53-to-54.test.ts`. Fixed both and re-ran targeted files: `db-pool.test.ts` (13/13 pass) and `ui-shell-fixes.test.ts` (8/8 pass). Full suite later passed **62/62 files** on CI (`Quality & Production Build`).
- `next build` + `ops/scripts/write-build-release-identity.mjs` (`f04ea81`): exit `0` (`BUILD_NEXT_EXIT=0 BUILD_ID_EXIT=0`).
- Local Playwright WebAuthn `passkey.spec.ts` + `remembered-browser.spec.ts` (`task-281` at `bf9c728`): **13/13 passed (3.9m, `PASSKEY_E2E_EXIT=0`)**.
- Local targeted integration (`task-281` at `bf9c728`): revealed 16/81 failures (12 missing migrations #54/#55 in helper, 1 wrong-origin `403` expectation, 3 caused by Next.js 16.4.6 `NextResponse.cookies.set` wiping appended `set-cookie` headers). All root causes fixed in `5954849` and `f71e461`; verified green on CI `Integration Tests (1/2)` (28/28) and `(2/2)` (27/27).
- `Validate-AntigravityKit.ps1` (PS 5.1): `PASS` (23 cards, 7 skills, 0 issues). `outputs/LawOffice-OS-Master-Plan.md` regenerated in scratch script and verified byte-for-byte against `pwsh 7` on GitHub Actions `Planning package validation`.
- `git diff --check origin/main...HEAD`: exit `0`.

### Sanitized Screenshots (outside Git)
Stored at `C:\Users\Alksas\.gemini\antigravity\brain\de749e7c-afd2-4fd1-9daa-1460415e871d\scratch\screenshots\` (never committed):
- `login-branded-rtl.png` (820,964 B)
- `login-zoom-200-390.png` (305,414 B)
- `security-remembered-browsers.png` (196,877 B)
- `security-settings-1440.png` (197,420 B)
- `protected-view-expired.png` (17,761 B)
- `protected-view-unavailable.png` (14,198 B)

### GitHub Actions Results on CI-Verified Code SHA `f71e461d8cc1e055e6d4b5f0fa4a3cd932c0e07a`

- **`Planning package validation`** (`https://github.com/MohamedAlksas/LawyerOS/actions/runs/52419414746`): **`success`**
- **`CI`** (`https://github.com/MohamedAlksas/LawyerOS/actions/runs/52419414868`): **13/14 matrix jobs `success`**, **1/14 matrix job `failure` (external infra)**, **aggregate `failure`**:

| Job | Status | Notes |
|---|---|---|
| `Quality & Production Build` (`162167529702`) | `success` | lint, typecheck, **62/62** unit test files (32.28s on initial attempt `162158659369`), production build |
| `Integration Tests (1/2)` (`162167586278`) | `success` | **28/28** test files passed (922.84s on retry 1 `162158656581`, incl. `prev-release-53-to-54-recovery` & `t16-print-exports`) |
| `Integration Tests (2/2)` (`162167596349`) | `success` | **27/27** test files passed (239.55s on initial `162158659433`, incl. `auth-integration`, `remembered-browser-integration`, `passkey-integration`, `matter-migration-upgrade`) |
| `E2E (passkey)` (`162167531183`) | `success` | **13/13** passed (1.3m on retry 1 `162158657157`) |
| `E2E (t03-t05)` (`162167606954`) | `success` | passed on retry 1 |
| `E2E (t06-t08)` (`162167530819`) | `success` | passed |
| `E2E (t09-t11)` (`162167529553`) | **`failure` (external ECR)** | Failed 3/3 times (initial + max 2 retries) solely at `docker pull public.ecr.aws/docker/library/postgres:16.8-alpine` → `Data limit exceeded`. NOT counted as `success` on `f71e461`. (Historical context only: `E2E (t09-t11)` passed on prior commit `5954849` in run `52415618949`; `f71e461` changed only 4 unrelated integration test files.) |
| `E2E (t12-t14)` (`162167531109`) | `success` | passed |
| `E2E (t15a-t15c)` (`162167583900`) | `success` | passed |
| `E2E (t16)` (`162167593228`) | `success` | passed |
| `E2E (t17)` (`162167572952`) | `success` | passed |
| `E2E (t18)` (`162167531453`) | `success` | passed on retry 1 |
| `Release Verify (linux/amd64)` (`162167606750`) | `success` | passed |
| `Release Verify (linux/arm64)` (`162167594596`) | `success` | passed |
| `Lint, Test, and Build` (`162167693540`) | **`failure` (aggregate)** | Blocked solely by `E2E (t09-t11)` ECR `Data limit exceeded` |

Per policy, retries stopped after 2 bounded attempts. Owner may re-run the failed job in run `52419414868` once anonymous `public.ecr.aws` pull quota resets.

## 9. Known Limitations & `NOT RUN` Checks

- **Local targeted re-run of `f71e461` under `Local\DiwanT20HeavyChecks`:** `NOT RUN` locally (shared mutex was held by a concurrent T20 session); executed instead on CI (`Integration Tests 1/2` 28/28, `Integration Tests 2/2` 27/27, `Quality` 62/62, `E2E (passkey)` 13/13 all `success`).
- **`E2E (t09-t11)` on `f71e461`:** Blocked by external AWS Public ECR `Data limit exceeded` across initial run + 2 bounded retries (recorded as `failure`, never counted as `success`).
- **Local `pwsh 7` planning scripts (`Validate-AgencyAgentRouting.ps1`, `Build-PlanningKit.ps1`):** `NOT RUN` locally (`pwsh` 7 not installed on host); authoritatively verified on GitHub Actions `Planning package validation` (`52419414746`, `success`).
- **Windows symlink tests in `tests/unit/prev-release-53-to-54.test.ts`:** 3 tests skipped locally (`EPERM` on unprivileged Windows symlinks); executed on Linux CI (`Quality & Production Build`, `success`).
- **Physical Android + Windows 11 BLE/QR hybrid passkey test & PC reboot test:** `NOT RUN` (owner-only physical acceptance gate below).
- **Live HTTPS `__Secure-lawoffice.remembered_browser` cookie check on an authorized staging/test origin:** `NOT RUN` (loopback HTTP `http://localhost:3311` tested locally and on CI).

## 10. قائمة تحقق سريعة للمالك (اختبار فعلي — موبايل Android + Windows 11)

> اختبار خاص بالمالك فقط على بيئة **اختبار HTTPS مصرح بها** (لا تستخدم الإنتاج أو بيانات موكلين حقيقية، ولا ترسل PIN أو OTP أو كلمات مرور لأي شخص).

1. **التسجيل المرة الأولى على Android:** افتح بيئة الاختبار من هاتف Android، سجّل الدخول بكلمة المرور وTOTP، ادخل «الإعدادات ← الأمان»، وأكمل خطوة التحقق القوية لتسجيل مفتاح مرور (passkey) قابل للاكتشاف على الهاتف.
2. **الدخول من Windows 11 (Edge/Chrome) بدون تذكّر الجهاز:** افتح صفحة الدخول على الكمبيوتر، تأكد أن خانة «تذكّر هذا الجهاز لمدة ٧ أيام» **غير محددة**، اضغط «الدخول باستخدام الموبايل»، امسح رمز QR من هاتف Android مع تفعيل Bluetooth القريب، وأكّد قفل الشاشة/البصمة على الهاتف. تأكد من فتح ديوان مباشرة **بدون طلب TOTP ثانٍ**.
3. **الدخول مع تذكّر الجهاز لمدة ٧ أيام:** سجّل الخروج، حدّد خانة «تذكّر هذا الجهاز لمدة ٧ أيام» واقرأ التحذير بوضوح (عدم استخدامها على جهاز مشترك أو غير مقفل)، ثم ادخل مرة أخرى بالموبايل (أو كلمة المرور + TOTP).
4. **اختبار إغلاق المتصفح وإعادة تشغيل الكمبيوتر (المالك فقط):** أغلق المتصفح تماماً، أعد تشغيل Windows 11، ثم افتح نفس المتصفح/ملف تعريف PWA على رابط بيئة الاختبار. تأكد من فتح الصفحة المصرح بها مباشرة دون طلب كلمة مرور أو QR أو TOTP (مع ظهور شاشة البداية لمرة واحدة عند التشغيل الجديد).
5. **الإلغاء والتراجع:** افتح «الإعدادات ← الأمان»، تأكد من ظهور الجهاز مع وقت الانتهاء بتوقيت القاهرة وشارة الجهاز الحالي. جرّب إلغاء جهاز واحد أو «إلغاء جميع المتصفحات المتذكّرة»، أو تسجيل الخروج الصريح، وتأكد أن الدخول التالي يطلب التحقق مجدداً.
6. **اختبار الإلغاء/غياب Bluetooth:** جرّب إلغاء نافذة المتصفح أو إيقاف Bluetooth مؤقتاً وتأكد من ظهور رسالة عربية واضحة وإمكانية العودة السلسة للدخول بكلمة المرور بدون أخطاء مكررة.
7. **تأكيد العمليات الحساسة:** من جلسة passkey أو جلسة متصفح متذكّر، حاول إضافة/حذف مفتاح مرور أو تغيير كلمة المرور أو إعادة توليد أكواد الاسترداد؛ تأكد أن النظام يطلب إعادة تحقق جديدة بكلمة المرور + TOTP.

## 11. Unresolved Decisions / Stop Gate

- Draft PR #46 stays **Draft** for owner review.
- No merge to `main`, no deployment, no live migration, no real client data, no `AC-18` approval, and no `T21` work.
- Owner follow-up action before merge: re-run failed job `E2E (t09-t11)` in CI run `52419414868` once AWS Public ECR quota resets, complete the physical Android + Windows 11 checklist above on an authorized HTTPS test origin, and review the unlocked-PC 168-hour usability risk decision.
