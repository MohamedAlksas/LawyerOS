---
status: accepted-owner-decision
date: 2026-12-09
---

# ADR 0006 — Oracle Cloud Always Free (PAYG) and Cloudflare Free hosting, access, backup, and monitoring integration

## Decision and scope

The project owner approved integrating **Oracle Cloud Infrastructure (OCI) Always Free** compute and storage with **Cloudflare Free** access, offsite backup storage, and external monitoring as the default production hosting architecture for LawOffice OS (`T18`–`T21`).

This ADR updates planning documentation only. It does not authorize live infrastructure provisioning, service purchases, or real client-data migration before the `T18`–`T21` operational, backup/restore, and pilot gates pass.

## Compute and storage (Oracle Cloud Infrastructure)

1. **Target VM shape and architecture:** Run the Docker Compose modular monolith (`app`, `worker`, `postgres`, `cloudflared`, and coordinated backup job) on an OCI ARM64 instance (`VM.Standard.A1.Flex`, `linux/arm64`), up to **2 OCPUs / 12 GB RAM** and **120–200 GB Block Volume** within Always Free limits. Do **not** use `AMD Micro` (1 GB RAM), which is insufficient for Next.js, PostgreSQL, and Playwright PDF rendering.
2. **Pay-As-You-Go (PAYG) strictly within Always Free limits:** Upgrade the OCI tenancy to PAYG while constraining all provisioned compute and block-volume resources strictly inside Always Free quotas, with an OCI **\$1 monthly budget alert** configured. This keeps expected monthly compute/block-volume cost at **\$0** while exempting Ampere A1 instances from Oracle's **7-day Idle Reclamation** policy (`<20%` 95th-percentile CPU, network, and memory utilization).
3. **ARM64 image compatibility:** Pin `linux/arm64` (or multi-arch) container images for `app`, `worker`, `postgres:16.8-alpine`, and `cloudflared`, verifying ARM64 Playwright Chromium and locally hosted Arabic fonts in `T18`.
4. **Data-residency and fallback:** The OCI Home Region is immutable after account creation; before introducing real client files, the office owner/lawyer must review the selected Home Region against confidentiality and contractual obligations. Local Ubuntu at home or in the office remains supported for synthetic trials and as a local fallback.

## Private access and cache isolation (Cloudflare Tunnel + Access)

1. **Outbound-only tunnel, zero open inbound ports:** Expose the application exclusively through **Cloudflare Tunnel (`cloudflared`)** running inside the private Docker Compose network. Keep all inbound ports closed on OCI (`5432`, `3000`, `80`, `443` never publicly exposed); PostgreSQL and private document storage stay on an internal Docker network.
2. **Pre-application identity gate (Cloudflare Access):** Place **Cloudflare Access (Zero Trust Free, up to 50 users)** in front of the application hostname so unauthenticated internet traffic cannot reach `/login` or application routes. Better Auth password + TOTP MFA, server-side `requireActor` authorization, and disabled public registration remain mandatory inside the application.
3. **Private host administration:** Host/SSH administration remains off the public internet on a separate restricted channel (Tailscale or tightly IP-restricted key-only SSH).
4. **Strict cache bypass:** Configure Cloudflare rules to enforce **`Bypass Cache`** on all dynamic pages and `/api/*` routes (especially `/api/documents/[id]/content`, `/api/auth/*`, matter, and financial endpoints). Never enable `Cache Everything`; preserve application `Cache-Control: private, no-store` headers.
5. **TLS termination transparency & alternatives:** Unlike end-to-end Tailscale Serve, Cloudflare Tunnel/Access terminates TLS at the Cloudflare edge before re-encrypting over the tunnel to `cloudflared`. `Tailscale Serve` (end-to-end private-network HTTPS) and `Caddy` remain documented non-default alternatives if the owner selects them later.

## Cross-provider backups and off-server monitoring (Cloudflare R2 + Worker Cron)

1. **Daily offsite backup to Cloudflare R2:** Run daily client-side encrypted `restic` backups of `pg_dump`, immutable document files, manifest, and release/config metadata to **Cloudflare R2** (S3-compatible, independent provider from OCI). R2 provides **10 GB Standard storage/month**, **1M Class A / 10M Class B operations**, and **\$0 egress** (allowing `restic check --read-data` and full restore drills without transfer charges; pay-as-you-go `~\$0.015/GB-month` applies above `10 GB`).
2. **Cross-provider 3-2-1 rule:** Keep a weekly encrypted copy on a rotating **disconnected USB drive** alongside the live OCI Block Volume and daily R2 copy. Do **not** rely on OCI Object Storage (20 GB Always Free) as the sole offsite backup for an Oracle-hosted VM, because a single-tenancy account restriction or compromise could affect both compute and backups.
3. **Off-server monitoring (Cloudflare Worker + Cron Trigger):** Deploy a lightweight **Cloudflare Worker** on a **Cron Trigger** (Free tier) to poll `/api/health/ready` and report downtime, disk-threshold warnings (`75%`/`85%`), or backup age `>24h` via a dedicated **Cloudflare Access Service Token** (`CF-Access-Client-Id` / `CF-Access-Client-Secret` authorized by a **Service Auth** policy). Alerts must carry only redacted technical status and identifiers—never client names, case numbers, or secrets.

## Exclusions, prerequisites, and precedence

- **Monolith stays on OCI Docker Compose:** Do **not** move Next.js, PostgreSQL, Playwright PDF generation, background jobs, or private document storage into Cloudflare Workers or Pages; Workers lack persistent local POSIX storage, Chromium PDF rendering, and long-running PostgreSQL worker semantics.
- **Prerequisites:** Upgrading OCI to PAYG and activating Cloudflare R2 both require a payment card for account verification (even at `\$0` usage inside free limits). Cloudflare Tunnel + Access requires an owner-managed domain on Cloudflare DNS.
- **Preserved decisions:** [ADR 0003](0003-initial-malware-scan-deferral.md) (initial ClamAV deferral), [ADR 0004](0004-exclude-office-operating-expenses.md), and [ADR 0005](0005-post-v1-ai-legal-assistant.md) remain unchanged.
- **Precedence:** This ADR supersedes earlier `Tailscale Serve`-default and generic-VPS wording in [ARCHITECTURE](../ARCHITECTURE.md), [SECURITY_OPERATIONS](../SECURITY_OPERATIONS.md), [T18](../tasks/T18.md), and [T19](../tasks/T19.md) while preserving installed `.agents/` assets.
- **Home-hosted pilot backup note:** For the **home-hosted pilot** (where live compute runs on a home Linux server rather than an OCI VM), see [ADR 0007](0007-home-pilot-encrypted-backup-replication.md) for the owner-approved OCI Object Storage Always Free (`me-jeddah-1`, no PAYG upgrade) + Windows LAN 6h pull + Cloudflare Workers Free copier + private Google Drive backup architecture and the pilot-specific omission of a disconnected USB drive.
