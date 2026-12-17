# LawOffice OS — Deployment and Private Access Runbook (ADR 0006)

> **Authorization boundary:** This runbook documents the approved architecture and procedures. It does **not** authorize live cloud provisioning, service purchases, or real client-data migration without explicit owner approval.

## 1. Target Infrastructure (Oracle Cloud Always Free + PAYG Guardrails)

- **Compute Shape:** `VM.Standard.A1.Flex` (`linux/arm64`), **2 OCPUs**, **12 GB RAM** (do **not** use `AMD Micro` 1 GB RAM).
- **Storage:** **120–200 GB** OCI Block Volume (plus OS boot volume) strictly within Always Free quotas.
- **Home Region Review:** The OCI Home Region is immutable after account creation. Before any real client data is introduced, the office owner/lawyer must review and approve the selected Home Region against confidentiality and contractual obligations.
- **PAYG + Budget Alert:** Upgrade the OCI tenancy to **Pay-As-You-Go (PAYG)** while keeping all provisioned compute and block-volume resources strictly inside Always Free quotas, and configure an OCI **$1 monthly budget alert**.
  - **Idle Reclamation vs. Cost Tracking:** Oracle's 7-day Idle Reclamation policy (`<20%` 95th-percentile CPU, network, and memory utilization) applies to Always Free shapes on free-tier tenancies; PAYG exempts the Ampere A1 instance from idle reclamation. Note that **OCI Budgets track monetary cost, not idleness**—operators must monitor budget alerts for accidental paid-resource creation and monitor health/uptime externally.

## 2. Network & Access Architecture

- **Zero Open Inbound Ports:** Keep all application and database ports (`5432`, `3000`, `80`, `443`) closed on the OCI Security List / NSG and host firewall (`ufw`/`iptables`).
- **Outbound-Only Cloudflare Tunnel (`cloudflared`):** `cloudflared` runs inside `ops/docker-compose.prod.yml` on `lawoffice_internal` + `lawoffice_egress` and forwards `office.example.com` -> `http://app:3000` (catch-all `http_status:404`, see `ops/cloudflare/tunnel-config.example.yml`).
- **Cloudflare Access (Zero Trust Free):**
  - Interactive application policy (`/*`): requires authenticated office user + MFA (`ops/cloudflare/access-policies.example.json`).
  - Separate Service Auth policy (`/api/health/ready` only): allows the Cloudflare Health Monitor Worker via `CF-Access-Client-Id` and `CF-Access-Client-Secret`.
- **Cloudflare Bypass Cache:** Apply `ops/cloudflare/cache-rules.example.json` to force `Bypass Cache` (`cache: false`) on `/api/*`, `/sw.js`, and all dynamic routes. **Never** enable `Cache Everything`.
- **Private Host Administration:** Administer the host OS over **Tailscale** or tightly IP-restricted key-only SSH. **Tailscale Funnel must remain OFF.**
- **Non-Default Alternatives:** `Tailscale Serve` (end-to-end private-network HTTPS without Cloudflare edge TLS termination) and `Caddy` remain documented non-default alternatives if the owner selects them later; unlike Cloudflare Tunnel, Tailscale Serve does not terminate TLS at a third-party edge.

## 3. Initial Malware Scan Deferral (ADR 0003)

- `DOCUMENT_SCAN_POLICY_MODE=INITIAL_DEFERRED` is active for the initial release.
- `ops/docker-compose.prod.yml` intentionally omits ClamAV, `freshclam`, and scanner jobs.
- Validated uploads become `READY` with `scanStatus = NOT_SCANNED_POLICY` (`لم يُفحص ضد الفيروسات`), never falsely marked `CLEAN`.

## 4. Secrets, Least Privilege & First-Boot Steps

1. Prepare `ops/env/prod.env` from `ops/env/prod.env.example` and populate `ops/secrets/*.txt` per `ops/secrets/README.md` (`chmod 0400`).
2. Start PostgreSQL and wait for healthy state (runs `ops/postgres/init/01-init-roles.sh` on fresh initdb to create least-privilege `lawoffice_app`):
   ```bash
   docker compose -f ops/docker-compose.prod.yml up -d postgres
   ```
3. Run schema migrations as the schema-owner role (`migrate` profile):
   ```bash
   docker compose -f ops/docker-compose.prod.yml --profile ops run --rm migrate
   ```
4. Start `app`, `worker`, and `cloudflared`:
   ```bash
   docker compose -f ops/docker-compose.prod.yml up -d app worker cloudflared
   ```
5. Provision the initial `OWNER` account (public registration remains disabled):
   ```bash
   docker compose -f ops/docker-compose.prod.yml exec app node dist/provision-owner.cjs
   ```

## 5. External Verification Checklist (`T18-TC-06`)

When an owner-approved Cloudflare Tunnel + Access HTTPS endpoint is available, verify:
- [ ] Unauthenticated request to `https://<host>/` and `https://<host>/login` is intercepted by Cloudflare Access (302 to Access login, never reaching Next.js directly).
- [ ] Authenticated Cloudflare Access session + Better Auth password + TOTP MFA succeeds on desktop and mobile outside the home/office network.
- [ ] Installed PWA shell loads offline fallback (`/offline.html`) when disconnected, and confidential routes/documents/exports do **not** persist in browser Cache Storage or Cloudflare CDN cache (`CF-Cache-Status: DYNAMIC` or `BYPASS`).
- [ ] `/api/health/ready` rejects unauthenticated requests without valid `CF-Access-Client-Id` / `CF-Access-Client-Secret` and responds `200` JSON to the Health Monitor Worker.