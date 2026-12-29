# T20 Workstream A (`t20-auth7`) — Round 1 Security Remediation Submission (`R1-01`, `R1-02`, `R1-03`)

## 1. Publication & Git Metadata

- **Task:** PR #46 Round 1 Security Remediation (`R1-01`, `R1-02`, `R1-03`)
- **Repository:** `https://github.com/MohamedAlksas/LawyerOS.git`
- **Existing Branch:** `feature/t20-android-passkey-trusted-device`
- **Upstream:** `origin/feature/t20-android-passkey-trusted-device`
- **Existing Draft PR:** `https://github.com/MohamedAlksas/LawyerOS/pull/46` (`OPEN`, `isDraft: true` — NOT merged, NOT marked ready, NOT auto-merged)
- **Reviewed `main` Baseline (after PR #47 GHCR):** `4fdcbe98238f2e6167e7b58b3592013efa93151f`
- **Original Reviewed PR #46 Head:** `f5cdd8924cb5d591d1a48c3bfc5e488354010657`
- **Prior Gemini Submission:** `10e5ef6a7e93e298762c167bd58bcc3bf930a58e`
- **Implementation Checkpoint 1 SHA:** `da82cfd7af0976c4d9dbab45f1d4a317f76f4de9` (20 files changed)
- **Implementation Checkpoint 2 SHA (post-Agent E/F reconciliation):** `02ece9569b5b21028d74761d2da249c04d15748c` (6 files changed vs Checkpoint 1)
- **Final Docs/Submission Commit:** This file (`docs/reviews/t20-auth7-round1-submission.md`; zero code/test diff vs `02ece9569b5b21028d74761d2da249c04d15748c`).
- **Source Review Report:** `PR46-security-review-f5cdd89.md` (Codex independent review)
- **Preserved Assets:** `.github/workflows/ci.yml`, `.github/workflows/mirror-ci-images.yml`, `.github/scripts/*`, `package-lock.json`, `ops/scripts/backup-lib.mjs`, `ops/scripts/verify-t18-compose.mjs`, `src/components/diwan-launch-stage.tsx`, logo, PWA manifest/identity, `docs/reviews/T20-submission.md`, and all sibling worktrees (`D:\Lawyer`, `D:\Diwan-T20-Roll`, `D:\Diwan-T20-Scanner`, `D:\Diwan-T20-Launch`, `D:\Diwan-Codex-46`, `D:\Diwan-CI-GHCR`).

## 2. Finding-by-Finding Remediation Table

| Finding | Original Issue | Confirmed Root Cause on `f5cdd89` | Actual Correction | Changed Files | Regression Tests | Before / After Evidence | Independent Reviewer Verdict | Status |
|---|---|---|---|---|---|---|---|---|
| **R1-01** (High) | Missing consistent recent Password + TOTP verification for sensitive changes | `POST /api/auth/change-password` relied only on Better Auth session + currentPassword; `POST /api/auth/two-factor/generate-backup-codes` & `regenerateRecoveryCodes()` checked enrolled factor + password without checking recency/method of last Password + TOTP verification. `SecurityClient` also remounted on `sessionId` rotation (`key={`${actor.id}:${actor.sessionId}`}`), wiping newly generated recovery codes after step-up! | Added positive strong-auth proof helpers (`recordStrongAuthProof`, `clearStrongAuthProofs`, `assertFreshStrongAuthSession`) and enforced 10-minute strict `<` Password + TOTP freshness uniformly on `change-password`, `generate-backup-codes`, `regenerateRecoveryCodes`, `regenerateBackupCodesAction`, passkey enroll, and passkey delete. Rejected calls return `403 SESSION_NOT_FRESH` before password check / lockout / state mutation. Changed `SecurityClient` `key={actor.id}` so one-time recovery codes remain visible across same-user `sessionId` rotation. Reused unified Arabic RTL «تأكيد الهوية» step-up dialog without duplicate password prompt. | `src/modules/identity/passkeys.ts`, `src/modules/identity/recovery-codes.ts`, `src/app/settings/security/actions.ts`, `src/app/settings/security/page.tsx`, `src/app/settings/security/security-client.tsx`, `src/app/api/auth/[...all]/route.ts`, `docs/SECURITY_OPERATIONS.md` | `tests/integration/r1-security-remediation.test.ts` (6 R1-01 tests), `tests/unit/ui-shell-fixes.test.ts` (#15 non-fresh test), `tests/e2e/auth.spec.ts` (R04 replacement non-fresh check), `tests/e2e/remembered-browser.spec.ts` (unified step-up regen E2E at 320/390/768/1440px + 200% zoom) | Before: pre-fix code inspection confirmed zero freshness gate on `change-password` / `generate-backup-codes` / `regenerateRecoveryCodes` (pre-fix Vitest run blocked by busy mutex). After: **20/20** `r1-security-remediation` integration tests pass; **19/19** Playwright WebAuthn E2E pass. | Agent E: **`RESOLVED`**; Agent F: **`PASS WITH NO BLOCKING FINDINGS`** | **`RESOLVED`** |
| **R1-02** (High) | Freshness may be upgraded when remembered-browser sessions are unlinked | `getSessionFreshnessInfo()` fell back to `session.createdAt + 10m` when `remembered_browser_session` link was absent and `isPasskeyUvSession` was false (and `verify-authentication` with `rememberBrowser: true` omitted `markPasskeyUvSession`). Emergency backup-code sessions also fell through to `session.createdAt`. | Refactored `getSessionFreshnessInfo()` to require positive server-side proof in existing `public.verification` (`identifier = 'strong-auth-proof:' + sessionId`, `expiresAt = freshUntil`, JSON `{ userId, credentialVersion, method, verifiedAt, freshUntil }`). **Never** falls back to `session.createdAt`. Enforces `method === 'password_totp'` for `OWNER` / 2FA users, `credentialVersion` match on both `session` and `user`, strict `<`, `Math.min` with `rbLink.freshUntil`, and defense-in-depth `markPasskeyUvSession` on BOTH passkey UV branches. Backup-code, passkey UV, resumed, and `change-password` replacement sessions never receive a proof. | `src/modules/identity/passkeys.ts`, `src/modules/identity/remembered-browsers.ts`, `src/modules/identity/sessions.ts`, `src/app/api/auth/[...all]/route.ts` | `tests/integration/r1-security-remediation.test.ts` (6 R1-02 tests incl. concurrent unlink + freshness reads), `tests/unit/remembered-browser.test.ts` (positive proof provenance matrix) | Before: code inspection confirmed `createdAt` fallback promoted unlinked resumed sessions & backup-code sessions. After: unlinked resumed/passkey UV/backup-code/replacement sessions stay `{ isFresh: false, freshUntil: null }`; fresh Password+TOTP retains only original `freshUntil`. | Agent E: **`RESOLVED`**; Agent F: **`PASS WITH NO BLOCKING FINDINGS`** | **`RESOLVED`** |
| **R1-03** (High) | Sign-out suppresses remembered-browser revocation errors and reports success | `POST /api/auth/sign-out` called `revokeRememberedBrowserByHeadersOrSession(...).catch(() => {})` and always returned `200` from provider. Checkpoint 1 independent reviews also caught `P2-01` (targetless retry false-positive `200`) and `P2-02` (conflicted RB cookie treated as `absent`). | Structured `revokeRememberedBrowserByHeadersOrSession()` returning `'revoked' | 'already_revoked' | 'expired' | 'absent'` and propagating DB errors. `sign-out` always clears all 4 local auth/RB cookies, returns HTTP `503 SIGN_OUT_REVOCATION_INCOMPLETE` (`localCookiesCleared: true`, `serverRevocationConfirmed: false`) on DB/provider/conflict errors, mints HMAC-signed revocation-only retry cookie (`Path=/api/auth/sign-out`, strict scheme binding, `timingSafeEqual`, only 64-hex `tokenHash`, non-sliding 15m `exp`), rejects targetless `{ retryRevocation: true }` with HTTP `409 SIGN_OUT_RETRY_TARGET_MISSING`, and reports `rememberedBrowserRevocation: 'conflict'` on duplicate/mixed-scheme RB cookies. Updated `auth-client.ts` & `/login?signout=incomplete` banner with retry UI. | `src/modules/identity/remembered-browsers.ts`, `src/modules/identity/sessions.ts`, `src/app/api/auth/[...all]/route.ts`, `src/lib/auth-client.ts`, `src/app/login/page.tsx` | `tests/integration/r1-security-remediation.test.ts` (8 R1-03 tests incl. real PG `BEFORE UPDATE` trigger fault, retry cookie non-auth check, P2-01 `409`, P2-02 `503`), `tests/unit/remembered-browser.test.ts` (`signOutRetry` HMAC tests), `tests/unit/ui-shell-fixes.test.ts` (`signOutAndReset` tests), `tests/e2e/remembered-browser.spec.ts` (`/login?signout=incomplete` E2E) | Before: `.catch(() => {})` swallowed revocation errors and returned `200`. After: DB trigger fault returns `503`, clears local cookies, sets scoped non-auth retry cookie, and completes revocation on retry (`200`, `revocationTargetFound: true`); targetless retry returns `409`; conflicted RB cookie returns `503`. | Agent E: **`RESOLVED`** on `02ece95`; Agent F: **`PASS WITH NO BLOCKING FINDINGS`** (P2-1 fixed in `02ece95`) | **`RESOLVED`** |

## 3. Authentication Behavior Matrix

| Flow | Ordinary Inactivity / Cap | Remembered-Browser 7-Day (168h fixed, non-sliding) | Second TOTP on Sign-In | Freshness (`strong-auth-proof:`) | Sensitive Actions (`change-password`, recovery regen, passkey enroll/delete) |
|---|---|---|---|---|---|
| Password + TOTP login | 60m idle / 12h max | Optional (unchecked opt-in) | Required | `password_totp`, valid `< 10m` | Allowed while `< 10m` (still verifies current password) |
| Passkey UV sign-in (`UP=1 && UV=1`) | 60m idle / 12h max | Optional (unchecked opt-in) | **Not required** (direct session) | **None** (`isFresh: false`, `freshUntil: null`) | Rejected `403 SESSION_NOT_FRESH` → unified «تأكيد الهوية» step-up |
| Silently resumed remembered session | 60m bypassed up to fixed 168h | Preserved (never extended) | Not required while `< 168h` | **None** (`freshUntil: null`) | Rejected `403 SESSION_NOT_FRESH` → unified «تأكيد الهوية» step-up |
| Emergency backup-code recovery | 60m idle / 12h max | Revokes all grants; ignores opt-in | Backup code used | **None** (`freshUntil: null`) | Rejected `403 SESSION_NOT_FRESH` → unified «تأكيد الهوية» step-up |
| Explicit step-up (`passkey/reauthenticate`) | Rotates session | Preserves grant (never extends 168h) | Required for `OWNER` / 2FA | New `password_totp`, `< 10m` | Allowed while `< 10m` (no duplicate password prompt in UI) |
| `change-password` replacement session | Fresh 60m/12h session | Revokes all grants; bumps `credentialVersion` | N/A | **None** (old proof cleared) | Rejected `403 SESSION_NOT_FRESH` until reauthenticated |
| Unlink / revoke grant keeping session | Ordinary limits apply | Removed | N/A | **Preserves exact prior proof** (never promotes or extends) | Follows existing proof strictly |
| Sign-out (confirmed) | Session deleted + markers cleared | Grant revoked + sibling sessions deleted | N/A | Markers cleared | Local cookies cleared; `200 serverRevocationConfirmed: true` |
| Sign-out (DB/provider/conflict failure) | Local cookies cleared | Scoped HMAC revocation-only retry cookie (`Path=/api/auth/sign-out`, 15m non-sliding) | N/A | Cannot authenticate | `503 SIGN_OUT_REVOCATION_INCOMPLETE` → `/login?signout=incomplete` retry |

## 4. Database Migration & Recovery Impact

- **New Database Migration:** **None required.** Schema remains at **55 migrations** (`20261229000000_add_remembered_browser`).
- **Storage Reused:** Existing indexed `public.verification` table (`identifier = 'strong-auth-proof:' + sessionId`, `expiresAt = freshUntil`).
- **Restore Invalidation:** `ops/scripts/run-restore.mjs` step 5g ALREADY executes `DELETE FROM "session"`, `DELETE FROM "remembered_browser"`, `DELETE FROM "verification"`, and `UPDATE "user" SET "credentialVersion" = "credentialVersion" + 1`. Restored environments automatically purge all strong-auth proofs, passkey UV markers, remembered browsers, and prior sessions.
- **No live database or deployment was touched.**

## 5. Native Swarm Execution Evidence

All 6 agents ran as distinct native child sessions using canonical `.agents/agents/<name>.md` definitions (inherited model, single writer per path, independent read-only reviewers). SHA-256 hashes were verified on disk in `D:\Diwan-T20-Auth`.

| Role | Agent & Conversation ID | Definition Path & SHA-256 | Skill Profile Path & SHA-256 | Owned Scope / Checkpoint | Summary & Reconciled Findings |
|---|---|---|---|---|---|
| **Agent A** (Lead) | `agency-identity-access-engineer` / `9cf9509a-0ac1-4fc6-a9a1-f824841e5b9f` | `.agents/agents/agency-identity-access-engineer.md` (`7e83396aedd3f7fe7fbdb2c163eb598b253d491abac8c1af2fd9c453196e11a0`) | `.agents/skills/engineering-identity-access-engineer/SKILL.md` (`34163d05151805a8f320bf89c4a25ce2743cb96090592ea0d6d34da6533ef618`) | `passkeys.ts`, `recovery-codes.ts`, `actions.ts`, `page.tsx`, `route.ts` (R1-01/02), `SECURITY_OPERATIONS.md` | Implemented positive `strong-auth-proof:` model, 10m freshness gate, fixed `page.tsx` `key={actor.id}` remount bug, polished `SECURITY_OPERATIONS.md` table (`P3-5`). `eslint` & `git diff --check` exit `0`. |
| **Agent B** | `agency-backend-architect` / `9fffd5f2-39db-4176-b93f-230f3f90fea2` | `.agents/agents/agency-backend-architect.md` (`b501e3156c6ffc17f5cd20d98b0d7594028562a0702f2a2c229d8ce2893bdd84`) | `.agents/skills/engineering-backend-architect/SKILL.md` (`05a2fd1cbc4e1c05147b3574fe4cad69a08e851a72d43a4591427df6bd061aaf`) | `remembered-browsers.ts`, `sessions.ts`, `route.ts` (sign-out) | Implemented R1-03 structured revocation, strict active-scheme HMAC retry cookie, marker cleanup, and reconciled `P2-01` (`409`), `P2-02` (`503 conflict`), and `P3-5` (non-sliding `exp`). `eslint` & `git diff --check` exit `0`. |
| **Agent C** | `agency-frontend-developer` / `55b04b06-dc5f-40d0-8d4a-b55bbb997ceb` | `.agents/agents/agency-frontend-developer.md` (`c711d1f92c1f72555ab31e891dda47d84d1de7b4494ac186d0d27d93898acd63`) | `.agents/skills/engineering-frontend-developer/SKILL.md` (`69d473c132831e0861bbf3cc50bb933c1dc231d74872b08731c3b453d79925f0`) | `auth-client.ts`, `security-client.tsx`, `login/page.tsx` | Unified Arabic step-up dialog for recovery regen without duplicate password prompt, safe `baseUrl` in `auth-client.ts`, `/login?signout=incomplete` retry banner requiring `revocationTargetFound === true`. `eslint` & `git diff --check` exit `0`. |
| **Agent D** | `agency-test-automation-engineer` / `a8688b9c-f684-4614-ae68-282cc2b2d375` | `.agents/agents/agency-test-automation-engineer.md` (`bf299d591248367363c1a5ec348233b8ab8eac3516ce2f77cbfe137c3ed041d6`) | `.agents/skills/testing-test-automation-engineer/SKILL.md` (`af5a9b7ef8ecedf45988ae39ee169050b036037466a4d7fc4bf476fad847cab4`) | `tests/integration/r1-security-remediation.test.ts`, `tests/unit/*`, `tests/integration/*`, `tests/e2e/*` | Authored 20-test R1 PostgreSQL suite (incl. P2-01/P2-02), `signOutRetry` & provenance unit tests, caught R04 backup-code login in `auth.spec.ts`, added 2 responsive E2E suites. `eslint` & `git diff --check` exit `0`. |
| **Agent E** (Independent) | `agency-application-security-engineer` / `8bb4069e-399d-496b-8557-0c33ceea31c9` | `.agents/agents/agency-application-security-engineer.md` (`54ce453d1b97a0a3af101008029ab276771101068f5c7d210d4278f9d25d0c0e`) | `.agents/skills/security-appsec-engineer/SKILL.md` (`77c29a754e6c25b97f189c06d8459b02fd29f4d8de8602ca53740f4c92a1f259`) | Read-only review of `da82cfd` and `02ece95` | Checkpoint 1: `R1-01` & `R1-02` `RESOLVED`, flagged `P2-01`/`P2-02`. Checkpoint 2 (`02ece95`): **`R1-01`, `R1-02`, `R1-03`, `P2-01`, `P2-02`, `P3-5` all `RESOLVED` (`0 P0 / 0 P1 / 0 P2`, 5 non-blocking `P3`).** |
| **Agent F** (Independent) | `agency-reality-checker` / `c6009fb4-439b-4c42-af23-7fea525d110d` | `.agents/agents/agency-reality-checker.md` (`4dce061fddd5305e96e2da1eb36e78bcccf3836681119c41e382ed417be7c637`) | `.agents/skills/testing-reality-checker/SKILL.md` (`d6bc996bbf602b38b77641eff4cf74215a3f6644238321bca202a255dc4183d6`) | Read-only review of `da82cfd` | **`PASS WITH NO BLOCKING FINDINGS` (`0 P0 / 0 P1`)**. Verified GHCR/lockfile/launch/logo/PWA untouched, test integrity strengthened, `t04-11` Tab order preserved. Flagged `P2-1` (fixed in `02ece95`), `P2-2` (E2E mocked first 503; real trigger retry verified in integration), and `P3-5` (fixed in `02ece95`). |

## 6. Local Verification & HTTPS Cookie Evidence

### Local Commands & Exits (`D:\Diwan-T20-Auth`, `postgres:16.8-alpine` on `127.0.0.1:55561`, `DISK_D_FREE_GB=3.1`)
- `prisma migrate deploy` (55 migrations on `lawoffice_test` and `lawoffice_dev_t20_auth7`): exit `0`.
- `Validate-AntigravityKit.ps1` (PS 5.1): `PASS` (23 cards, 7 skills, 0 issues, exit `0`).
- `regen-master-plan.mjs --write` (`outputs/LawOffice-OS-Master-Plan.md`): exit `0` (74 docs, 290 links, 0 broken).
- `tsc --noEmit`: exit `0` (on both `da82cfd` and `02ece95`).
- `eslint` on all edited TS/TSX files: exit `0` (0 errors, 0 warnings).
- `git diff --check`: exit `0`.
- Unit tests (`task-854` on `da82cfd`): `42/42` passed (`remembered-browser` 9, `ui-shell-fixes` 10, `auth` 20, `security-audit-auth-availability` 3), exit `0`; re-run on `02ece95` (`task-900`): `19/19` passed (`remembered-browser` + `ui-shell-fixes`), exit `0`.
- Integration tests (`task-854` on `da82cfd`): `121/121` passed (`r1-security-remediation` 18, `remembered-browser-integration` 4, `passkey-integration` 13, `auth-integration` 64, `http-origin-matrix` 22), exit `0`; re-run on `02ece95` (`task-900`): **`24/24` passed** (`r1-security-remediation` **20/20** incl. P2-01/P2-02 + `remembered-browser-integration` **4/4**), exit `0`.
- Production `next build` + `ops/scripts/write-build-release-identity.mjs`: exit `0` (on both `da82cfd` and `02ece95`).
- Playwright WebAuthn (`playwright.passkey.config.ts`, `PLAYWRIGHT_PASSKEY_PORT=3311`): **`19/19` passed** across `desktop-1440`, `tablet-768`, and `mobile-390` (on both `da82cfd` 2.5m and `02ece95` 4.0m), exit `0`.

### Isolated Local HTTPS `__Secure-` Cookie Verification (`verify-https-cookies.mjs` on ephemeral `https://localhost:3315` → `127.0.0.1:3314`)
- No system-wide certificates installed; temporary self-signed cert and disposable `lawoffice_https_*_test` DB dropped in `finally`.
- Result JSON (`"ok": true`):
  - `__Secure-better-auth.session_token`: `secure: true`, `httpOnly: true`, `sameSite: "Lax"` (no plain HTTP cookie).
  - `__Secure-lawoffice.remembered_browser`: `secure: true`, `httpOnly: true`, `sameSite: "Lax"`, TTL `168` hours (no plain HTTP cookie).
  - Non-`__Secure-` `lawoffice.remembered_browser` cookie on HTTPS: rejected **`401`**.
  - Persistent browser close & reopen: stayed authenticated on `https://localhost:3315/settings/security`.
  - `POST /api/auth/passkey/reauthenticate`: HTTP `200`, rotated `__Secure-better-auth.session_token`, preserved `__Secure-lawoffice.remembered_browser` with unchanged expiry.
  - `POST /api/auth/sign-out`: HTTP `200`, `serverRevocationConfirmed: true`, `rememberedBrowserRevocation: "revoked"`, `remainingSecureCookies: []`.

*(Note: After all assertions logged `"ok": true`, the scratch reverse proxy printed one benign `ERR_HTTP_HEADERS_SENT` during `finally` shutdown when `taskkill` stopped `nextProc`.)*

### Sanitized Screenshots (outside Git)
Stored under `C:\Users\Alksas\.gemini\antigravity\brain\de749e7c-afd2-4fd1-9daa-1460415e871d\scratch\screenshots\`:
- `stepup-modal-1440.png`, `stepup-modal-390.png`, `stepup-modal-zoom-200-390.png` (visually verified RTL, `max-h-[90vh] overflow-y-auto` scrollable at 200% zoom)
- `signout-incomplete-1440.png`, `signout-incomplete-390.png`, `signout-incomplete-zoom-200-390.png` (visually verified RTL, zero clipping)

## 7. Remaining Findings by Severity

- **P0:** 0
- **P1:** 0
- **P2:** 0 (Agent E `P2-01` & `P2-02` resolved on `02ece95`; Agent F `P2-1` resolved on `02ece95`; `P2-2` E2E mock note mitigated by real PG trigger + retry-cookie round-trip in `r1-security-remediation.test.ts`).
- **P3 (non-blocking hygiene backlog):** Pre-lock freshness TOCTOU window (`route.ts:1713`, `recovery-codes.ts:38`); `.catch` on post-password-change cleanup (mitigated by atomic `credentialVersion` bump); minor orphaned `verification` marker cleanup on error/resume; unlocked grant read in `reauthenticateForFreshSession` (mitigated by `requireActor`); duplicated `STRONG_AUTH_PROOF_PREFIX` constant; redundant `deleteSessionMarkers` on `sign-out`; `signOutAndReset` vs `/login` success-check consistency; defense-in-depth on `deleteSessionMarkers` when `fallbackUserId` is null.

## 8. Explicit `NOT RUN` & Pending Items

- **Pre-fix Vitest execution of `r1-security-remediation.test.ts` on `f5cdd89`:** `NOT RUN` (`Local\DiwanT20HeavyChecks` mutex was held by a concurrent T20 session at Step 1; pre-fix defects were verified directly in source code on `f5cdd89`).
- **Full remote GitHub Actions CI & Planning validation on final pushed HEAD:** Recorded in PR #46 body and final report after push completes (target: **16/16 checks passing** with GHCR digest provenance).
- **Physical Android + Windows 11 Edge/Chrome Bluetooth/QR passkey ceremony & PC reboot test:** `NOT RUN` (owner-only physical acceptance gate below — virtual WebAuthn authenticators do NOT substitute for physical device biometrics).
- **Live `diwan.pp.ua` HTTPS deployment verification:** `NOT RUN` / NOT authorized.

## 9. قائمة تحقق المالك (اختبار فعلي — Android + Windows 11)

> اختبار خاص بالمالك فقط على بيئة **اختبار HTTPS مصرح بها** (لا تستخدم الإنتاج أو بيانات موكلين حقيقية، ولا تشارك PIN أو OTP أو كلمات مرور).

1. **تسجيل مفتاح المرور على Android:** افتح بيئة الاختبار من هاتف Android، ادخل بكلمة المرور وTOTP، افتح «الإعدادات ← الأمان»، وأكمل نافذة «تأكيد الهوية» لتسجيل passkey بالبصمة/الوجه/قفل الجهاز.
2. **الدخول من Windows 11 (Edge/Chrome) بالموبايل بدون TOTP ثانٍ:** تأكد أن «تذكّر هذا الجهاز لمدة ٧ أيام» غير محددة، اضغط «الدخول باستخدام الموبايل»، امسح QR من Android مع تشغيل Bluetooth القريب، وأكّد قفل الشاشة. تأكد من فتح ديوان مباشرة **بدون طلب TOTP ثانٍ**.
3. **الدخول مع تذكّر الجهاز ٧ أيام:** سجّل الخروج، حدّد «تذكّر هذا الجهاز لمدة ٧ أيام» واقرأ تحذير الجهاز غير المقفل، ثم ادخل مرة أخرى.
4. **الاستمرار بعد الخمول وإعادة التشغيل (المالك فقط):** اترك الجهاز أكثر من 60 دقيقة، ثم أغلق المتصفح وأعد تشغيل Windows 11، وافتح نفس المتصفح/ملف PWA على بيئة الاختبار؛ تأكد من الفتح المباشر بدون إعادة دخول.
5. **العمليات الحساسة (اختبار `R1-01` و`R1-02`):** من جلسة passkey أو جلسة متصفح متذكّر، اضغط «إعادة توليد رموز الاسترداد» (أو أضف/احذف مفتاح مرور أو غيّر كلمة المرور)؛ تأكد من ظهور نافذة «تأكيد الهوية» الموحدة لطلب كلمة المرور + TOTP، وعرض الرموز الـ 10 الجديدة مباشرة **بدون طلب كلمة المرور مرتين**.
6. **إدارة الإلغاء وتسجيل الخروج (اختبار `R1-03`):** راجع المتصفحات المتذكَّرة في «الإعدادات ← الأمان» (بتوقيت القاهرة)، جرّب إلغاء جهاز أو تسجيل الخروج الصريح، وتأكد أن الدخول التالي يطلب التحقق مجدداً.
7. **فصل المهام الحرجة:** تأكد أن شاشة البداية وحركة ديوان لم تتأثر، وأن المزامنة غير متاحة في وضع عدم الاتصال كالمعتاد.

## 10. Safety Confirmations

- Other workstreams (`D:\Lawyer`, `D:\Diwan-T20-Roll`, `D:\Diwan-T20-Scanner`, `D:\Diwan-T20-Launch`, `D:\Diwan-Codex-46`, `D:\Diwan-CI-GHCR`), `lawoffice-t20-scanner-pg` (`55563`), live deployment (`diwan.pp.ua`), Cloudflare, home server, backups, and real client data were **untouched**.
- No merge occurred, PR #46 remains **Draft**, and **T21 was NOT started**.
