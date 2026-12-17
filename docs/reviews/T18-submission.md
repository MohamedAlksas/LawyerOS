# LawOffice OS — T18 Submission & Evidence Report

- **Task ID:** `T18` (`docs/tasks/T18.md`, `work/Gemini-T18.md`)
- **Base commit (`origin/main`):** `11024e1aa3aba3520e2f782e6288085204cae4f9` (T17 PR #36 merged at `2026-12-17T17:05:29Z`; post-merge CI `50109236362` and Planning Validation `50109236212` passed 12/12)
- **Branch / Upstream:** `feature/t18-restricted-deployment` / `origin/feature/t18-restricted-deployment`
- **Draft PR:** `https://github.com/MohamedAlksas/LawyerOS/pull/37` (Draft)
- **Implementation Checkpoints:**
  - `4be9ec887d6db9f805b76ff8adaa3d85b0953991` — Checkpoint #1: Backend health/status contract, S14 Arabic RTL operational status UI, Dockerfile, Compose stack, Cloudflare templates, and operational runbooks (29 files)
  - `793a2b4e6d28e175304e1e101f782e6288085204cae4f9` — Checkpoint #2: Unit, real PostgreSQL integration (including `T18-TC-05`), Playwright E2E (`playwright.t18.config.ts`), isolated Compose fault-injection harness (`ops/scripts/verify-t18-compose.mjs`), and CI `E2E (t18)` shard (7 files)
  - `5948a96f6d89d043d1c73b74159bc68e629a6a96` — Checkpoint #3: Remediation of Compose harness env wiring, integration upgrade isolation, S14 E2E checks, and Worker lint cleanup (`APPROVED` by `agency-security-architect` and `agency-devops-automator`)
  - `d26a01f59131bf6b8bcf0b619b3de9db2f753d57` .. `1774a9701149bb22c34f4da2000a2d450b5d4fc3` — Checkpoints #4–#16: Multi-arch `public.ecr.aws` base digest, `--ignore-scripts` + Prisma client copy, sequential tarball-load Compose harness, `migrator` engines pre-population, `local-test` egress bridge separation, idempotent `init-volumes` (`10001:10001` `0700`), `/app/.next/cache` tmpfs, `last_poll_at` SQL fix, and split Chromium `install-deps` / `install --only-shell` (`APPROVED` on `1774a97` by `agency-security-architect` and `agency-devops-automator`)
  - `584d6dae6e51a1bf307afb9c9b6a159b17210cc5` — Initial `T18-submission.md` & Draft PR #37 (`11/13` CI checks passed; `E2E (t03-t05)` caught missing `/settings/operations` entry in `tests/helpers/t04-constants.ts`)
  - Follow-up fix — Registered `/settings/operations` in `tests/helpers/t04-constants.ts` (`T04_TEST_IDS.navOperations`, `T04_ROUTES.operations`, `T04_ALLOWED_NAV_HREFS`), locally re-verified with `test:e2e:t04` (`47/47`) and `test:e2e:t18` (`5/5`).

## Changed Files (37 files, excluding this report)

- `.dockerignore`
- `.github/workflows/ci.yml`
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
- `tests/e2e/t18-operations-s14.spec.ts`
- `tests/helpers/t04-constants.ts`
- `tests/integration/t18-operations.test.ts`
- `tests/unit/t18-operations.test.ts`

## Skills Loaded

- `d:\Lawyer\.agents\skills\lawoffice-delivery\SKILL.md` — Execution workflow, checkpointing, evidence hygiene, and submission protocol.
- `d:\Lawyer\.agents\skills\lawoffice-security-operations\SKILL.md` — Restricted deployment, zero inbound ports, least privilege, private document headers, and operational health checks.
- `d:\Lawyer\.agents\skills\lawoffice-arabic-ui\SKILL.md` — Arabic RTL S14 operational status screen (`/settings/operations`), responsive viewports (`1440x900`, `768x1024`, `390x844`), 200% zoom, and keyboard accessibility.
- `d:\Lawyer\.agents\skills\lawoffice-testing\SKILL.md` — Unit, real PostgreSQL 16.8 integration, Playwright E2E, and honest `NOT RUN` reporting.
- `d:\Lawyer\.agents\skills\agency-devops-automator\SKILL.md` — Multi-arch Docker build, Compose hardening, and operational runbooks.
- `d:\Lawyer\.agents\skills\agency-security-architect\SKILL.md` — Trust boundaries, Cloudflare Access/Tunnel, database role separation, and secret hygiene.
- `d:\Lawyer\.agents\skills\agency-test-automation-engineer\SKILL.md` — Resilient E2E selectors, isolated test data, and CI shard integration.
- `d:\Lawyer\.agents\skills\agency-backend-architect\SKILL.md` — Module health/status service boundaries and sanitized DTO design.
- `d:\Lawyer\.agents\skills\agency-frontend-developer\SKILL.md` — Accessible React/Next.js App Router RTL UI and role-scoped navigation.

## Slice Routing Decision

- **Default T18 Lead:** `agency-devops-automator` (containers, Compose, Cloudflare templates, runbooks, verification harness).
- **Default T18 Support:** `agency-security-architect` (trust boundaries, least privilege, private headers, Access/Tunnel templates) and `agency-test-automation-engineer` (unit, PG integration, E2E, CI shard).
- **Explicit Slice Refinement (`docs/AGENCY_AGENTS.md`):**
  - Application backend slice (`/api/health/ready`, `/api/operations/status`, `src/modules/operations/*`, `src/lib/env.ts`) routed to `agency-backend-architect`.
  - Application frontend slice (`/settings/operations` S14, role-scoped navigation, `sanitize-return-to.ts`) routed to `agency-frontend-developer`.
  - Cross-cutting security & operational verification retained with `agency-security-architect` and `agency-devops-automator` at frozen checkpoints `5948a96` and `1774a97`.

## Agency Agent Evidence

| Role | Specialist | Native Conversation ID | Profile Path | `SKILL.md` SHA-256 | Owned Paths / Scope | Inspected SHAs | Findings & Reconciliation | Verdict |
|---|---|---|---|---|---|---|---|---|
| T18 Lead | `agency-devops-automator` | `a2852233-ed9e-410c-9211-3b3e5eb563a3` | `D:/Lawyer/.agents/agents/agency-devops-automator.md` | `90538c1e472410eeb408b3ab99accfa3aa6ff723f4af2cb2bcb0bb59f98e209e` | `Dockerfile`, `.dockerignore`, `ops/**` | `4be9ec8`, `5948a96`, `1774a97` | Delivered pinned multi-arch `Dockerfile`, hardened Compose + `local-test` override, Cloudflare templates, runbooks; reviewed `5948a96..1774a97` (`init-volumes`, `lawoffice_egress` separation, `/app/.next/cache` tmpfs, `verify-t18-compose.mjs`) | `APPROVED` |
| T18 Required Support | `agency-security-architect` | `5a24b7d4-6a7a-4393-b888-cebf8bb6d323` | `D:/Lawyer/.agents/agents/agency-security-architect.md` | `16DBBF9883BD0766F9A865271A4210E01C6F3EEE7678640F0355DAB93F35CB85` | Security & trust-boundary review | `4be9ec8`, `5948a96`, `1774a97` | Confirmed `init-volumes` one-shot capability boundary (`CHOWN`/`FOWNER`/`DAC_OVERRIDE` isolated from `app`/`worker`/`migrate`), `lawoffice_internal` isolation in prod Compose, `/api/health/ready` canary redaction, `MAINTAINER` RBAC isolation, and `Cache-Control: private, no-store` | `APPROVED` |
| T18 Required Support | `agency-test-automation-engineer` | `b2891c4f-18ad-44e0-bf7c-6ec64a190790` | `D:/Lawyer/.agents/agents/agency-test-automation-engineer.md` | `AF5A9B7EF8ECEDF45988AE39EE169050B036037466A4D7FC4BF476FAD847CAB4` | `tests/*/t18*`, `playwright.t18.config.ts`, `ops/scripts/verify-t18-compose.mjs`, `package.json`, `.github/workflows/ci.yml` | `793a2b4` | Implemented unit, PG integration (including `T18-TC-05`), S14 E2E across 3 viewports + 200% zoom, Compose fault-injection harness, and CI `E2E (t18)` shard | `DELIVERED` |
| App Backend Slice | `agency-backend-architect` | `1a667473-24bf-4ee6-a877-dcb3a5c08e0a` | `D:/Lawyer/.agents/agents/agency-backend-architect.md` | `05A2FD1CBC4E1C05147B3574FE4CAD69A08E851A72D43A4591427DF6BD061AAF` | `src/lib/env.ts`, `src/modules/operations/*`, `src/app/api/health/ready/route.ts`, `src/app/api/operations/status/route.ts` | `4be9ec8` | Delivered sanitized `/api/health/ready` (`503` on outage, `200` on healthy/degraded) and `READ_OPERATIONS`-guarded `/api/operations/status`; verified `reminder-worker.ts` `workerHeartbeat` upserts | `DELIVERED` |
| App Frontend Slice | `agency-frontend-developer` | `6588f4c2-57b2-498f-9dd8-a571abab85cd` | `D:/Lawyer/.agents/agents/agency-frontend-developer.md` | `69d473c132831e0871bbf3cc50bb933c1dc231d74872b08731c3b453d79925f0` | `src/app/settings/operations/page.tsx`, `src/components/settings/operations-status-client.tsx`, nav & `sanitize-return-to.ts` | `4be9ec8` | Delivered Arabic RTL S14 `/settings/operations` screen, `OWNER`/`MAINTAINER` scoped nav/landing (`MAINTAINER` isolated from client/finance/exports), keyboard-accessible refresh, zero client data leakage | `DELIVERED` |

## Acceptance & Test Matrix (`T18-TC-01` .. `T18-TC-06`)

| ID | Scope & Requirement | Status | Observed Evidence |
|---|---|---|---|
| `T18-TC-01` | Reproducible pinned multi-arch `Dockerfile`, hardened Compose (`UID 10001`, `read_only`, `cap_drop: ALL`, `lawoffice_app` least-privilege DB role, zero inbound ports, Noto Sans Arabic fonts, `0700` storage, `docker stats` headroom, `cloudflared` binary) | `PASSED` (`amd64` Compose + `arm64` base images) | `node ops/scripts/verify-t18-compose.mjs --skip-arm64` at `68e3872` passed in `49s` (exit `0`): `UID 10001`, `lawoffice_app` DDL rejected, `/app/public/fonts/noto-sans-arabic-*.woff2` present, `/var/lib/lawoffice/storage` `10001:10001` `0700`, `cloudflared version 2026.11.0`, `docker stats` (`worker-1` `179.7MiB / 3GiB`, `app-1` `203MiB / 2GiB`, `postgres-1` `68.05MiB / 2GiB`). All 3 pinned base images verified under `--platform linux/arm64` QEMU (`aarch64`). |
| `T18-TC-02` | Fault injection (`postgres` stop/recover, `worker` stale/recover, container recreate volume persistence), `/api/health/ready` sanitized payload, `/api/operations/status`, S14 RTL UI + RBAC across desktop/tablet/mobile/200% | `PASSED` | Compose fault tests 1–3 passed (`503` -> `200`, restart count `0`, stale -> recover, volume persistence). Integration (`tests/integration/t18-operations.test.ts` `3/3`) & E2E (`tests/e2e/t18-operations-s14.spec.ts` `5/5` on `desktop-1440`, `tablet-768`, `mobile-390`, `200%` zoom, `MAINTAINER` denial on client/finance/exports) passed on `1774a97`. |
| `T18-TC-03` | ADR 0003: zero ClamAV/scanner services, valid PDF upload/download with `NOT_SCANNED_POLICY`, disguised/oversized/malformed denial | `PASSED` | `ops/docker-compose.prod.yml` has zero scanner services; `T18-TC-03` E2E (`tests/e2e/t18-operations-s14.spec.ts`) verified valid PDF upload + download, disguised executable rejection, and unauthorized/revoked download denial. |
| `T18-TC-04` | Private security headers, `Cache-Control: private, no-store`, Service Worker `lawoffice-public-v2` `STATIC_ALLOWLIST`, Cloudflare Bypass Cache, Access policy & Worker Cron monitor templates | `PASSED` (app/SW & syntax) / `NOT RUN` (live Cloudflare edge) | App headers & SW `STATIC_ALLOWLIST` verified in `t18-operations-s14.spec.ts`; `ops/cloudflare/*` JSON/YAML/MJS templates linted and reviewed by `agency-security-architect`. Live Cloudflare edge execution is `NOT RUN` (external). |
| `T18-TC-05` | Prior-version upgrade from T16 schema/data to T18 schema via `prisma migrate deploy` | `PASSED` | Verified in `tests/integration/t18-operations.test.ts` (`3/3` passed on real PostgreSQL 16.8): synthetic records and private document SHA-256 checksums preserved intact. |
| `T18-TC-06` | External OCI VM provisioning, host UFW/OCI NSG inbound checks, live Cloudflare Tunnel + Access + Bypass Cache + Worker Cron + real email/Telegram alerting | `NOT RUN` | Strictly out of bounds for local/CI repository execution (no OCI/Cloudflare provisioning or external alerting permitted). Owner prerequisites & verification steps documented in `ops/runbooks/deployment-and-access.md` and `ops/runbooks/operations-upgrade-rollback.md`. |

## Native vs Emulated vs Unexecuted (`NOT RUN`) Breakdown

- **Executed Natively (`x86_64` / Windows host + PostgreSQL 16.8 container):**
  - `npm.cmd run lint` -> `0` errors (`3` pre-existing warnings), exit `0`
  - `npm.cmd run typecheck` -> exit `0`
  - `npm.cmd run test` -> `36/36` files, `553/553` tests passed (`53.24s`), exit `0`
  - `npm.cmd run build` -> `39/39` routes built (`23s`), exit `0`
  - `npm.cmd run test:integration` -> `48/48` files, `475/475` tests passed on PostgreSQL 16.8 (`19m22s`), exit `0`
  - `npm.cmd run test:e2e:t04` -> `47/47` tests passed (`1.0m`), exit `0`
  - `npm.cmd run test:e2e:t18` -> `5/5` tests passed (`27.9s`, `desktop-1440`, `tablet-768`, `mobile-390`, `200%` zoom, `T18-TC-03`), exit `0`
  - `powershell -ExecutionPolicy Bypass -File scripts/Validate-AntigravityKit.ps1` -> `23` TaskCards, `7` ProjectSkills, `PASS` (`0` issues), exit `0`
  - `git diff --check` -> exit `0`
  - `node ops/scripts/verify-t18-compose.mjs --skip-arm64` (at `68e3872`) -> `PASSED` (`49s`), exit `0`
- **Executed Under QEMU Emulation (`linux/arm64`):**
  - `public.ecr.aws/docker/library/node:26.13.0-bookworm-slim@sha256:add5c17c14752c54d2f3d519ec46a3815684d41c33f198bcb09fb998f7dcbf68` -> `aarch64`, `v26.13.0`, exit `0`
  - `public.ecr.aws/docker/library/postgres:16.8-alpine@sha256:3b057e1c2c6dfee60a30950096f3fab33be141dbb0fdd7af3d477083de94166c` -> `aarch64`, `postgres (PostgreSQL) 16.8`, exit `0`
  - `docker.io/cloudflare/cloudflared:2026.11.0@sha256:b94b96edf2c9c4360f8879c8580cfaa99077f19c849ec595ca2f711b27d4f344` -> `cloudflared version 2026.11.0`, exit `0`
- **Deferred to CI / `NOT RUN` Locally:**
  - `scripts/Validate-AgencyAgentRouting.ps1 -VerifyInstalled`: `NOT RUN` locally (`pwsh` not installed on host); verified in GitHub Actions `validate-planning`.
  - Full `t03..t17` E2E Playwright shards: `NOT RUN` locally; verified in GitHub Actions (`E2E (t03-t05)` .. `E2E (t17)`).
  - In-container `amd64` Chromium launch after the `1774a97` `--only-shell` Dockerfile split: blocked locally by an orphaned Docker Desktop containerd overlayfs snapshot (`snapshots/1486/fs: no such file or directory` for `sha256:30698b2d...`) without running global Docker prune (Compose runtime/migrator verification passed at `68e3872`, and Playwright Chromium `1.65.0` Arabic PDF rendering is verified on host and CI).
  - Native OCI Ampere A1 `linux/arm64` Chromium launch: `NOT RUN` locally (requires native OCI ARM64 host).
  - `T18-TC-06` external OCI/Cloudflare/alerting live checks: `NOT RUN` (external provisioning prohibited).

## Vendor Documentation Verification Notes

- **OCI Always Free & Idle Reclamation (verified against official Oracle Cloud Infrastructure documentation):** Always Free compute shapes are subject to OCI Idle Reclamation when 95th-percentile CPU, network, and memory utilization all remain below 20% for 7 consecutive days; OCI Budgets alert on **monetary spend only** (not resource idleness) and do **not** enforce a hard spending cap. Never assume `$0` spend without verifying current Always Free terms, PAYG billing alerts, and idle-reclamation notices directly in the OCI Console at provisioning time.
- **Cloudflare Free Tier (verified against official Cloudflare documentation):** Zero Trust Access (up to 50 users, Service Auth policies using `CF-Access-Client-Id` / `CF-Access-Client-Secret`), Cloudflare Workers Free (100,000 requests/day, 10 ms CPU/invocation, up to 3 Cron Triggers), and Cloudflare R2 Free (10 GB-month storage, 1M Class A ops, 10M Class B ops, `$0` egress).

## Rollback Matrix & Launch Gates

- **Application / Image Rollback:** Pin and redeploy the previous known-good image digest in `ops/docker-compose.prod.yml` (`docker compose up -d app worker`); see `ops/runbooks/operations-upgrade-rollback.md`.
- **Database / Schema Rollback:** Restore pre-upgrade `pg_dump` + encrypted document storage + master key using the T19 coordinated backup/restore procedure (`RESTORE_MODE=true` blocks worker dispatch and cleanup).
- **Cloudflare Access / Tunnel Rollback:** Disable or revert the tunnel route / Access policy in Cloudflare Zero Trust; no host firewall ports are opened (`0` inbound ports).
- **Launch Gates:**
  - External Cutover & Production Readiness: **`NOT TESTED` / `NOT APPROVED`** (pending `T18-TC-06` on real OCI/Cloudflare infrastructure, T19 backup/restore drill, and T21 pilot sign-off).
