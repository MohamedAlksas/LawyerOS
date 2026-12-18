# LawOffice OS — T18 Submission & Evidence Report

- **Task ID:** `T18` (`docs/tasks/T18.md`, `work/Gemini-T18.md`, `work/Gemini-T18-premerge-round-1.md`)
- **Base commit (`origin/main`):** `11024e1aa3aba3520e2f782e6288085204cae4f9` (T17 PR #36 merged at `2026-12-17T17:05:29Z`; post-merge CI `50109236362` and Planning Validation `50109236212` passed 12/12)
- **Branch / Upstream:** `feature/t18-restricted-deployment` / `origin/feature/t18-restricted-deployment`
- **Draft PR:** `https://github.com/MohamedAlksas/LawyerOS/pull/37` (Draft)
- **Reviewed Historical Baseline (Superseded):** `83c0e27bcdad7d1798f8568c5660680ae97ac989` (CI [`50175255817`](https://github.com/MohamedAlksas/LawyerOS/actions/runs/50175255817), Planning [`50175255754`](https://github.com/MohamedAlksas/LawyerOS/actions/runs/50175255754); 13/13 checks, 553 unit + 475 integration + 229 browser = 1,257 historical total)
- **Round 1 Code Checkpoints:**
  - `abbec751858d9d7ae62ab6b95fde7fa2468e0266` — Round 1 R01–R09 fixes + permanent regression suite (`APPROVED` by `agency-security-architect` and `agency-devops-automator`)
  - `61d44f9b0dc09a47cb38017044cb3b4f870f33f4` — `ops/scripts/verify-t18-compose.mjs` distroless `cloudflared`, Prisma `court`/`proceeding`/`hearing` columns, `idempotencyKey`, and `READY` export status fixes (`APPROVED` by `agency-security-architect` and `agency-devops-automator`)
  - `6b0adc205dd1596cff68aa3667a2e193fe7fe3ed` / `67b91c61ed055af2ecdc5720b859f9c6ab385b44` / `15acf08f89adbef39b36c75d93af96156369c3a3` — `buildx --load`, `docker run --network none`, interactive owner provisioning via `/app/ops/docker/entrypoint.sh`, valid PDF header/catalog upload fixture, and `ops/runbooks/deployment-and-access.md` Step 5 alignment
  - Latest CI-fix commit (this push) — `shouldUseInProcessExportDispatch` role guard (`LAWOFFICE_SERVICE_ROLE !== 'app'`) in `src/modules/operations/export-service.ts`, closing-socket `57P01` `client.on('error')` guard in `src/lib/db.ts` & `tests/helpers/test-db.ts`, 500ms Fault 2 `QUEUED` assertion in `ops/scripts/verify-t18-compose.mjs`, and regression test in `tests/unit/t18-operations.test.ts` (`APPROVED` by `agency-security-architect` `01df155a` and `agency-devops-automator` `e6b7ae4e`)

## Changed Files (39 files, excluding this report)

- `.dockerignore`
- `.github/workflows/ci.yml`
- `.gitignore`
- `Dockerfile`
- `ops/cloudflare/access-policies.example.json`
- `ops/cloudflare/cache-rules.example.json`
- `ops/cloudflare/health-monitor-worker/src/index.mjs`
- `ops/cloudflare/health-monitor-worker/wrangler.toml.example`
- `ops/cloudflare/tunnel-config.example.yml`
- `ops/docker-compose.prod.local-test.yml`
- `ops/docker-compose.prod.yml`
- `ops/docker/entrypoint.sh`
- `ops/env/prod.env.example`
- `ops/postgres/init/01-init-roles.sh`
- `ops/runbooks/deployment-and-access.md`
- `ops/runbooks/operations-upgrade-rollback.md`
- `ops/scripts/check-oci-storage-budget.mjs`
- `ops/scripts/verify-t18-compose.mjs`
- `ops/secrets/README.md`
- `package.json`
- `playwright.t18.config.ts`
- `src/app/api/health/ready/route.ts`
- `src/app/api/operations/status/route.ts`
- `src/app/page.tsx`
- `src/app/settings/operations/page.tsx`
- `src/components/dashboard-status.tsx`
- `src/components/desktop-sidebar.tsx`
- `src/components/mobile-bottom-nav.tsx`
- `src/components/settings/operations-status-client.tsx`
- `src/components/tablet-drawer.tsx`
- `src/lib/command-palette.ts`
- `src/lib/env.ts`
- `src/lib/sanitize-return-to.ts`
- `src/modules/operations/index.ts`
- `src/modules/operations/ops-health.ts`
- `src/worker/index.ts`
- `tests/e2e/t18-operations-s14.spec.ts`
- `tests/helpers/t04-constants.ts`
- `tests/integration/t18-operations.test.ts`
- `tests/unit/t18-operations.test.ts`

## Skills Loaded

- `d:\Lawyer\.agents\skills\lawoffice-delivery\SKILL.md` — Execution workflow, checkpointing, evidence hygiene, and submission protocol.
- `d:\Lawyer\.agents\skills\lawoffice-security-operations\SKILL.md` — Restricted deployment, zero inbound ports, least privilege, private document headers, and operational health checks.
- `d:\Lawyer\.agents\skills\lawoffice-arabic-ui\SKILL.md` — Arabic RTL S14 operational status screen (`/settings/operations`), responsive viewports (`1440x900`, `768x1024`, `390x844`), 200% zoom, and keyboard accessibility.
- `d:\Lawyer\.agents\skills\lawoffice-testing\SKILL.md` — Unit, real PostgreSQL 16.8 integration, Playwright E2E, and honest `NOT RUN` reporting.
- `d:\Lawyer\.agents\skills\engineering-devops-automator\SKILL.md` — Multi-arch Docker build, Compose hardening, and operational runbooks.
- `d:\Lawyer\.agents\skills\security-architect\SKILL.md` — Trust boundaries, Cloudflare Access/Tunnel, database role separation, and secret hygiene.
- `d:\Lawyer\.agents\skills\testing-test-automation-engineer\SKILL.md` — Resilient E2E selectors, isolated test data, and CI shard integration.
- `d:\Lawyer\.agents\skills\engineering-backend-architect\SKILL.md` — Module health/status service boundaries and closed error-code DTO design.
- `d:\Lawyer\.agents\skills\engineering-frontend-developer\SKILL.md` — Accessible React/Next.js App Router RTL UI and role-scoped navigation.

## Round 1 Remediation Summary (`T18-R01` .. `T18-R09`)

| Finding | Root Cause & Paths | Before-Fix Reproduction (`83c0e27`) | Fix & After-Fix Regression Evidence | Checkpoint | Verdict |
|---|---|---|---|---|---|
| `T18-R01` | `ops/secrets/README.md`, `ops/runbooks/deployment-and-access.md`, `ops/docker-compose.prod.yml`, `ops/docker/entrypoint.sh`: root `0400` secrets unreadable to `10001`/`65532`/`70`; `entrypoint.sh` silently ignored unreadable/missing files. | `docker run --rm --user 10001:10001 ... sh /entrypoint.sh ...` exited `0` with `DATABASE_URL_SET=false`. | Per-UID `0400` host ownership (`70:70` Postgres, `10001:10001` app/worker/migrate, `65532:65532` cloudflared) under `/etc/lawoffice/secrets`; `lawoffice_ops:ro` on `app`/`worker`; fail-closed `LAWOFFICE_SERVICE_ROLE` validation in `entrypoint.sh` (with readable-if-present optional `party_identity_previous_keys`). Exercised in `ops/scripts/verify-t18-compose.mjs` (`amd64` & `arm64` CI release jobs). | `abbec75`, `61d44f9` | Closed (verified in CI release jobs) |
| `T18-R02` | `.gitignore`, `.dockerignore`, `Dockerfile`, `ops/postgres/init/01-init-roles.sh`: live `ops/secrets/*.txt` & `ops/env/prod.env` not ignored; `Dockerfile` `COPY . .`; `01-init-roles.sh` passed `--set=app_password=...` in `psql` argv. | `git check-ignore -v ops/secrets/app_database_url.txt` and `ops/env/prod.env` both returned exit `1`. | Added live secret/env/Cloudflare exclusions to `.gitignore` & `.dockerignore`; replaced `COPY . .` with explicit allowlisted `COPY` in `Dockerfile` + OCI release labels; rewrote `01-init-roles.sh` to stream base64 via `\copy _init_app_secret (pwd_b64) FROM STDIN` (`-q --set=ECHO=none`). Verified in `tests/unit/t18-operations.test.ts` (`T18-R02`, 3 tests) + disposable `r02-repo` build scan in `verify-t18-compose.mjs`. | `abbec75`, `61d44f9` | Closed |
| `T18-R03` | `src/modules/operations/ops-health.ts`, `src/worker/index.ts`, `src/app/api/health/ready/route.ts`, `src/components/settings/operations-status-client.tsx`: regex-filtered raw `sanitizedLastError` leaked `CASE-CANARY-18` and `name.pdf`. | `evaluateWorkerHeartbeat(...)` returned `sanitizedLastError: "Failed CASE-CANARY-18 for أحمد محمود القصاص at [REDACTED_PATH] folder/confidential brief name.pdf"`. | Replaced `sanitizedLastError` with closed 8-member `WorkerErrorCode` union (`lastErrorCode`) + `classifyWorkerErrorCode`; `src/worker/index.ts` persists closed codes; S14 UI renders static Arabic descriptions + code badge. Verified in unit (`t18-operations.test.ts`), PG integration (`t18-operations.test.ts`), and Chromium E2E (`t18-operations-s14.spec.ts`, SSR HTML & refreshed DOM for `OWNER`/`MAINTAINER`). | `abbec75` | Closed |
| `T18-R04` | `src/lib/env.ts`, `src/modules/operations/ops-health.ts`, `ops/env/prod.env.example`, `ops/runbooks/operations-upgrade-rollback.md`, `src/components/settings/operations-status-client.tsx`: `prod.env.example` set `LAWOFFICE_OPS_DIR` while runtime only read `BACKUP_STATUS_MARKER_PATH`. | `prod.env.example` had `hasMarkerPath: false`; `readAndEvaluateBackupMarker(undefined)` returned `NOT_CONFIGURED`. | Added `LAWOFFICE_OPS_DIR` to `baseEnvSchema` + `resolveBackupMarkerPath` (`BACKUP_STATUS_MARKER_PATH` > `${LAWOFFICE_OPS_DIR}/backup-status.json` > `NOT_CONFIGURED`) + `MARKER_UNREADABLE` (`EACCES`/`EPERM`) + explicit `BACKUP_STATUS_MARKER_PATH` in `prod.env.example` + T19 marker schema docs. Verified in unit, PG integration (parsed `prod.env.example` + real `/api/health/ready` -> `runHealthCheck`), and `verify-t18-compose.mjs` `:ro` mount lifecycle. | `abbec75` | Closed |
| `T18-R05` | `ops/cloudflare/health-monitor-worker/src/index.mjs`, `src/app/api/health/ready/route.ts`: accepted `checks: {}` as recovery and forwarded untrusted `CANARY_PRIVATE_TEST` status into webhook payload. | `runHealthCheck` with `operationalStatus: 'CANARY_PRIVATE_TEST', checks: {}` forwarded `CANARY_PRIVATE_TEST` to webhook; `checks: {}` with `ok` returned `RECOVERY`. | Strict `validateReadinessPayload` validates `body.database`, `checks.{worker,disk,backup}`, finite numbers, `[0..100]` percents, closed enums, and contradictions (`CONTRADICTORY_PAYLOAD`); strict HTTPS/no-credential URL checks (`redirect: 'manual'`, Access headers isolated from webhook); zero raw strings forwarded. Verified in `t18-operations.test.ts` (including `scheduled()`). | `abbec75` | Closed |
| `T18-R06` | `ops/cloudflare/health-monitor-worker/src/index.mjs`: updated `lastAlertAtMs` before confirming webhook delivery and collapsed concurrent incidents into one key. | Webhook `503` followed 5m later returned `DEDUPLICATED` (`alertSent: false`) despite 0 successful deliveries. | Separated observation state from confirmed delivery state (`pendingNotification` retried immediately on next poll, `ALERT_DELIVERY_FAILED`/`RECOVERY_DELIVERY_FAILED`); component-aware signatures prevent disk warning from suppressing worker outage or escalation; graceful KV error/stateless handling. Verified in `t18-operations.test.ts`. | `abbec75` | Closed |
| `T18-R07` | `ops/cloudflare/cache-rules.example.json`: used Cloudflare Business/Enterprise `matches` regex and omitted `/imports`. | `cache-rules.example.json` contained `http.request.uri.path matches "^/api/.*"` and lacked `/imports`. | Removed `matches` completely; Rule 1 bypasses dedicated host (`http.host eq "office.example.com"`); Rule 2 covers `/api/`, `/sw.js`, `/imports`, and all dynamic routes via `eq` + `starts_with`. Verified via dynamic `src/app/` route walker + AST evaluator in `t18-operations.test.ts` and Chromium E2E (`t18-operations-s14.spec.ts`). | `abbec75` | Closed |
| `T18-R08` | `ops/scripts/verify-t18-compose.mjs`, `.github/workflows/ci.yml`: `68e3872` `--skip-arm64` predated `1774a97` `--only-shell`; Fault 2 used manual SQL backdate. | Local Docker Desktop containerd orphaned snapshot `1486` blocks local image load without global prune; `verify-t18-compose.mjs` lacked real worker PDF stream check & natural stale negative control. | Removed `--skip-arm64`, added `--platform=linux/amd64|linux/arm64`, OCI release labels, PTY `provision-owner.cjs`, TOTP sign-in, worker-generated `HEARING_LIST` PDF `NotoSansArabic` + `ToUnicode` check, natural stale heartbeat + negative control + queued export recovery, recreate persistence, rollback rehearsal, and CI `Release Verify (linux/amd64)` + `Release Verify (linux/arm64)` wired into `Lint, Test, and Build`. | `abbec75`, `61d44f9` | Closed (verified in CI release jobs; local Windows containerd limit disclosed) |
| `T18-R09` | `ops/runbooks/deployment-and-access.md`, `ops/scripts/check-oci-storage-budget.mjs`: `120–200 GB Block Volume (plus OS boot volume)` exceeded combined 200 GB Always Free limit. | `50 GB boot + 200 GB data = 250 GB > 200 GB` combined Always Free allowance. | Updated `ops/runbooks/deployment-and-access.md` with combined 200 GB Boot+Block rule (`50 GB + up to 150 GB = 200 GB` with 0 existing usage), Console verification, no `$0` guarantee, and non-enforcing `$1` budget alert; added `ops/scripts/check-oci-storage-budget.mjs` + table-driven unit tests. (Planning-doc conflict in `docs/SECURITY_OPERATIONS.md` & `docs/tasks/T18.md` noted below.) | `abbec75` | Closed |

## Round 1 Native Agency Agent Evidence (`83c0e27` -> `61d44f9`)

| Role | Specialist | Native Conversation ID | Profile Path | `SKILL.md` SHA-256 | Owned Scope | Inspected SHAs | Findings & Dispositions | Verdict |
|---|---|---|---|---|---|---|---|---|
| Round 1 Lead | `agency-devops-automator` | `e6b7ae4e-7ede-41a8-94fe-d447c1c1117c` | `D:/Lawyer/.agents/agents/agency-devops-automator.md` | `90538C1E472410EEB408B3AB99ACCFA3AA6FF723F4AF2CB2BCB0BB59F98E209E` | R01, R02, R04–R09 infra/worker/runbooks/CI + independent review of Slice 2D tests | `83c0e27`, `abbec75`, `61d44f9` | Delivered Slice 2C, aligned `index.mjs` with `/api/health/ready`, added JSDoc typing to `check-oci-storage-budget.mjs`, independently reviewed Slice 2D tests (`abbec75`) and delta (`61d44f9`) with 0 findings | `APPROVED` |
| Backend Slice | `agency-backend-architect` | `9458120a-260d-4076-8886-9eedad3f794e` | `D:/Lawyer/.agents/agents/agency-backend-architect.md` | `05A2FD1CBC4E1C05147B3574FE4CAD69A08E851A72D43A4591427DF6BD061AAF` | R03, R04, R05 server contracts (`src/lib/env.ts`, `ops-health.ts`, `worker/index.ts`, `ready/route.ts`) | `83c0e27` | Delivered `WorkerErrorCode` allowlist, `resolveBackupMarkerPath`, `MARKER_UNREADABLE`, unified `READY_HEADERS`, and restored sanitized `readiness.error` fallback for `health.test.ts` | `DELIVERED` |
| Frontend Slice | `agency-frontend-developer` | `3f8d7fc9-9d2a-40ee-bb28-635a308083b5` | `D:/Lawyer/.agents/agents/agency-frontend-developer.md` | `69D473C132831E0861BBF3CC50BB933C1DC231D74872B08731C3B453D79925F0` | R03, R04 Arabic RTL S14 UI (`operations-status-client.tsx`) | `83c0e27` | Delivered closed Arabic `WorkerErrorCode` localization and distinct backup marker states; `typecheck` & `lint` clean | `DELIVERED` |
| Test Automation | `agency-test-automation-engineer` | `2c1328da-f46a-4ec8-91f9-d01ece985849` | `D:/Lawyer/.agents/agents/agency-test-automation-engineer.md` | `AF5A9B7EF8ECEDF45988AE39EE169050B036037466A4D7FC4BF476FAD847CAB4` | R01–R09 regression tests (`tests/*/t18*`) & `ops/scripts/verify-t18-compose.mjs` | `83c0e27`, `abbec75` | Delivered unit, PG integration, Chromium E2E, and Compose harness fixes; applied 7 pre-CI harness fixes at `61d44f9` | `DELIVERED` |
| Independent Security | `agency-security-architect` | `01df155a-903f-4cce-a60d-7206efd3c265` | `D:/Lawyer/.agents/agents/agency-security-architect.md` | `16DBBF9883BD0766F9A865271A4210E01C6F3EEE7678640F0355DAB93F35CB85` | Read-only frozen-checkpoint security review of all R01–R09 fixes & harness | `83c0e27`, `abbec75`, `61d44f9` | Verified least-privilege `0400` ownership, fail-closed `entrypoint.sh`, STDIN `01-init-roles.sh`, closed `WorkerErrorCode`, strict monitor validation, Free cache rules, and `verify-t18-compose.mjs` delta with 0 findings | `APPROVED` |

*(Historical pre-Round-1 sessions `a2852233`, `5a24b7d4`, `b2891c4f`, `1a667473`, `6588f4c2` are retained strictly as historical records for `4be9ec8..1774a97`.)*

## Acceptance Matrix (`T18-TC-01` .. `T18-TC-06`)

| ID | Scope & Requirement | Status | Observed Evidence |
|---|---|---|---|
| `T18-TC-01` | Pinned multi-arch `Dockerfile`, hardened Compose (`UID 10001`, `read_only`, `cap_drop: ALL`, `lawoffice_app` least-privilege, per-UID `0400` secrets, zero inbound ports, Noto Sans Arabic fonts, `0700` storage, `cloudflared` `65532`) | `VERIFIED IN CI RELEASE JOBS` (`amd64` + `arm64`) / `BLOCKED LOCALLY` (Docker Desktop containerd snapshot `1486`) | `ops/scripts/verify-t18-compose.mjs` enforces per-UID `0400` ownership, root `0400` negative denial, empty-secret fail-fast, offline `cloudflared` token readability, exact `permission denied for schema public`, `UID 10001`, and `app`/`worker` identical image IDs on `linux/amd64` and `linux/arm64`. |
| `T18-TC-02` | Fault injection (`postgres` stop/recover, natural `worker` stale + negative control + queued PDF export recovery, recreate volume persistence), `/api/health/ready` & `/api/operations/status` closed error codes, S14 RTL UI + RBAC across `390`/`768`/`1440` + `200%` zoom | `PASSED` | Local unit (`17/17`), PG integration (`t18-operations.test.ts` + `48/48` suite), Chromium E2E (`7/7` across 3 viewports + 200% zoom + R03/R07), and CI `Release Verify (linux/amd64)` & `Release Verify (linux/arm64)`. |
| `T18-TC-03` | ADR 0003: zero ClamAV/scanner services, valid PDF upload/download with `NOT_SCANNED_POLICY`, disguised/oversized/malformed denial | `PASSED` | Verified in `tests/e2e/t18-operations-s14.spec.ts` (`T18-TC-03`), `tests/unit/t18-operations.test.ts`, and on the live Compose stack in `ops/scripts/verify-t18-compose.mjs`. |
| `T18-TC-04` | Private security headers (`private, no-store`), SW allowlist, Cloudflare Free Bypass Cache (`eq`/`starts_with`), Access templates, strict readiness/alert Worker (`R05`/`R06`) | `PASSED` (app, SW, AST & Worker harness) / `NOT RUN` (live Cloudflare edge) | Verified in `t18-operations.test.ts` (R05/R06/R07), `t18-operations-s14.spec.ts` (R07), and `t18-operations.test.ts` integration (`prod.env.example` + `/api/health/ready` -> `runHealthCheck`). Live Cloudflare edge execution remains `NOT RUN`. |
| `T18-TC-05` | Prior-version upgrade from T16 schema/data to T18 schema via `prisma migrate deploy` | `PASSED` | Verified on real PostgreSQL 16.8 in `tests/integration/t18-operations.test.ts` (synthetic records + private file SHA-256 preserved intact). |
| `T18-TC-06` | External OCI VM provisioning, host UFW/OCI NSG inbound checks, live Cloudflare Tunnel + Access + Bypass Cache + Worker Cron + real alerting | `NOT RUN` | Strictly out of bounds (external provisioning and real alerts prohibited). Runbooks in `ops/runbooks/` define owner prerequisites and checklist. |

## Vendor Documentation Verification (`2026-12-18`)

- **Oracle Cloud Always Free Resources** ([Oracle Docs](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm)): Verified combined **200 GB** total Boot Volume + Block Volume allowance in the Home Region; volumes outside Home Region or above 200 GB incur paid charges; OCI Budgets alert on monetary cost only and do **not** act as a hard cap. *(Upstream planning-doc note: `docs/SECURITY_OPERATIONS.md` and `docs/tasks/T18.md` still contain the phrase `120–200 GB Block Volume` and were left untouched per planning-validation scope; `ops/runbooks/deployment-and-access.md` and `ops/scripts/check-oci-storage-budget.mjs` enforce the exact combined 200 GB limit.)*
- **Cloudflare Ruleset Engine Operators** ([Cloudflare Docs](https://developers.cloudflare.com/ruleset-engine/rules-language/operators/#regular-expression-matching)): Verified `matches` regex operator is restricted to Business/Enterprise plans, while `eq` and `starts_with` are supported on Free plans.
- **Docker Compose Secrets** ([Docker Docs](https://docs.docker.com/compose/how-tos/use-secrets/)) & **Docker `.dockerignore`** ([Docker Docs](https://docs.docker.com/build/concepts/context/#dockerignore-files)): Verified standalone Compose bind-mounts host files with host UID/GID/mode preserved, and `.dockerignore` excludes sensitive paths from the build context.

## Local Verification Results (`61d44f9` + latest 5-file delta) vs CI & `NOT RUN` Limits

- **Executed Locally (`x86_64` Windows host + disposable PostgreSQL 16.8 `lawoffice-t18-pg-r1`):**
  - `npm.cmd run lint` -> `0` errors (`3` pre-existing warnings), exit `0` (re-verified on latest delta)
  - `npm.cmd run typecheck` -> exit `0` (re-verified on latest delta)
  - `npm.cmd run test` -> `36/36` files, `562/562` tests passed (`36.04s`), exit `0` (+9 new unit regression tests vs `553` baseline; re-verified on latest delta)
  - `npm.cmd run build` -> `39/39` routes (`1m45s`, `61d44f9`), exit `0`
  - `npm.cmd run test:integration` -> `48/48` files, `477/477` tests passed (`25m11s`, PostgreSQL 16.8 `UTF8`, `61d44f9`), exit `0` (+2 new integration tests in `t18-operations.test.ts` vs `475` baseline)
  - `npm.cmd run test:e2e:t18` -> `7/7` tests passed (`53.0s`, `61d44f9`), exit `0` (+2 new E2E tests for R03 & R07 vs `5` baseline)
  - `npm.cmd run test:e2e:t04` -> `47/47` tests passed (`1.4m`, `61d44f9`), exit `0`
  - `powershell -ExecutionPolicy Bypass -File scripts/Validate-AntigravityKit.ps1` -> `23` TaskCards, `7` ProjectSkills, `PASS` (`0` issues), exit `0`
  - `git diff --check` & `git diff --check origin/main...HEAD` -> exit `0` (re-verified on latest delta)
- **Deferred / Blocked Locally:**
  - `npm run ops:verify:t18` locally on Windows: blocked by Docker Desktop containerd orphaned overlayfs snapshot `1486` (`snapshots/1486/fs: no such file or directory`) without running forbidden global Docker prune; delegated to clean CI runners (`Release Verify (linux/amd64)` and `Release Verify (linux/arm64)`).
  - `Validate-AgencyAgentRouting.ps1 -VerifyInstalled`: `NOT RUN` locally (`pwsh` not installed); executed in CI `validate-planning`.
  - Full `t03..t17` E2E shards (except `t04`): `NOT RUN` locally; executed in CI shards.
  - `T18-TC-06` external OCI/Cloudflare/alerting checks & production cutover: **`NOT RUN` / `NOT APPROVED`**.
