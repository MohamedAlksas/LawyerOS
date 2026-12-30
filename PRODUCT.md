# LawOffice OS — Product context

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

The primary user is the project owner's father: a lawyer in Egypt who works alone, handles varied case types, and currently relies on paper. The project owner is responsible for setting up and maintaining the system; this does not automatically grant access to the contents of every matter.

## Product Purpose

Organize the whole office: clients, internal matter files, court case numbers, hearings, documents, assignments, fees, and expenses. Provide access from desktop and mobile while maintaining links to the paper files.

## Operating Context

The desktop is used to enter files, review accounts, and print. The mobile is used to check today's schedule, record a hearing result, and photograph a document. This is a private office system; opening a client portal or selling subscriptions to other offices is outside the first version.

## Capabilities and Constraints

- Planning documents and implementation instructions are in English. The intended application remains in simple Egyptian Arabic with an RTL interface, with technical terms and codes isolated in LTR direction.
- One matter may involve multiple clients and opponents, as well as multiple court instances and court case numbers.
- Legal deadlines are entered or reviewed by the lawyer; the application does not determine them independently.
- Paper remains in use during the transition, and its location is part of the matter's data.
- Fees, matter expenses, and client money received for future spending remain separate. Office operating expenses (rent, internet, utilities and supplies) are outside V1 by owner decision; see docs/adr/0004-exclude-office-operating-expenses.md.
- The current request assigns planning and review to Codex and implementation to Gemini 3.8 Flash, using the model name specified by the project owner. Model availability, operation, and file access have not been tested.

## Stack

The planning proposal continues the previous conversation: Next.js, TypeScript, PostgreSQL, Prisma, and Docker Compose. Selecting, pinning, and testing compatible versions is an M0 task, before implementing real features. The final hosting choice must be resolved before transferring real data; no deployment or service purchase has taken place.

## Evidence on Hand

The previous conversation, "اقتراحات نظام محاماة" (law office system suggestions), has been reviewed. No actual case files, documents, visual identity, or operating figures have been supplied. Names, amounts, and dataset sizes in the plan are illustrative, and speed targets are estimates that must be measured.

## Product Principles

1. Find all information about the work through its matter file without mixing court instances.
2. Recording a hearing result on mobile matters more than the number of available options.
3. Correct deadlines, accurate accounts, and successful data recovery are actual operating requirements.
4. Migrate paper gradually, starting with upcoming hearings.
5. Any later AI or OCR produces suggestions for review and never automatically changes approved information.

## Open Decisions

Owner decision, 17 November 2026: malware scanning/ClamAV is deferred for the initial release. Private uploads still require type/size/signature validation, authorization and atomic finalization, and must be recorded as unscanned rather than CLEAN. See [ADR 0003](docs/adr/0003-initial-malware-scan-deferral.md). Future activation is a separate owner-approved assignment.

Owner decision, 9 December 2026: hosting and cross-provider offsite operations target **Oracle Cloud Always Free ARM64** (`VM.Standard.A1.Flex` Ampere on PAYG strictly within Always Free limits with a `$1` budget alert) integrated with **Cloudflare Tunnel + Access**, **Cloudflare R2** encrypted `restic` offsite backups + rotating disconnected USB drive, and **Cloudflare Worker Cron** external monitoring. See [ADR 0006](docs/adr/0006-oracle-cloud-cloudflare-hosting.md). For the **home-hosted pilot** backup variant (no PAYG upgrade, no R2 activation: home Linux server + Windows LAN 6h pull + OCI Object Storage Always Free `me-jeddah-1` + Cloudflare Workers Free copier + private Google Drive, with disabled-by-default Telegram alerts and no disconnected USB drive), see [ADR 0007](docs/adr/0007-home-pilot-encrypted-backup-replication.md). Selected OCI Home Region confidentiality review, custom domain, archive size, external alert destination, and actual printers and devices remain open before real data. These decisions do not prevent implementing or testing with synthetic data.
