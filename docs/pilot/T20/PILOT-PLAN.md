# T20 Pilot Plan — Synthetic Lawyer Usability Pilot

## 1. Objective

Validate that the project owner's father (an Egyptian solo lawyer accustomed to paper files) can reliably use the Arabic RTL **Diwan** interface for core daily legal-office workflows without continual coaching, before any real-data migration or production cutover (`T21`) is ever considered.

## 2. Pilot Phases

| Phase | Scope | Data Allowed | Status |
|---|---|---|---|
| **Phase A** | Isolated pilot environment, deterministic synthetic fixtures, five Arabic training sessions, observation framework, technical dry run, automated verification, draft PR | Synthetic only | **Current assignment** |
| **Phase B** | Five hands-on training sessions + 7–14-day observed daily pilot with the real lawyer on owner-approved devices | Synthetic by default (real data requires separate explicit owner & lawyer authorization + production gates) | **NOT STARTED** |
| **Phase C** | Owner review of real observation findings, scoped remediation PRs for any comprehension or functional issues, re-observation where needed | Per owner decision | **NOT STARTED** |

## 3. Roles and Responsibilities

| Role | Person | Responsibility |
|---|---|---|
| **Pilot Participant** | Project owner's father | Performs training and independent tasks; validates Egyptian legal terminology, clarity, and daily workflow fit |
| **Observer / Technical Host** | Project owner | Runs the isolated environment, observes without coaching during independent tasks, logs exact timings/errors/assistance, safeguards privacy |
| **Preparation Agent (Phase A)** | Gemini (single session) | Builds isolated tooling, synthetic data, Arabic training docs, templates, and technical dry-run evidence; never fabricates human participation |

## 4. Proposed Timing (Phase B — Not Started)

- **Day 0 (Pre-session):** Owner confirms device(s), cookie-isolated browser profile (or approved private LAN/HTTPS access method for two-device test), prints Arabic handouts (`TRAINING-AR.md`, `OBSERVATION-LOG.md`, `DAILY-RECONCILIATION-AR.md`), and verifies `/api/health/ready` returns `200`.
- **Days 1–2 (Training Sessions 1–5):** Five short sessions (15–25 minutes each), split across comfortable sittings. Each session separates the brief explanation/practice task from the independent unobserved-coaching task.
- **Days 3–14 (Observation Window):** Target 7–14 real calendar days aligned to the lawyer's availability and actual hearing schedule. The clock has **NOT** started.

## 5. Synthetic-Data & Safety Boundaries

- Zero real client names, phone numbers, national IDs, addresses, court files, or money.
- All synthetic emails use the reserved `@diwan.test` domain.
- All synthetic documents carry the visible Arabic banner: **`مستند تجريبي — لا يحتوي على بيانات حقيقية`**.
- The synthetic pilot database (`lawoffice_t20_pilot` on `127.0.0.1:55440`) is completely separate from:
  - the owner's active preview (`diwan_preview_41` on `127.0.0.1:12015`, app `127.0.0.1:3001`), and
  - disposable automated test databases (`lawoffice_t20_test` on `127.0.0.1:55441`).
- Real Better Auth password login, TOTP MFA, recovery codes, and server-side session checks remain enabled.
- Re-running the seeder never deletes, resets, or overwrites lawyer-created records.

## 6. Entry Criteria (Before Phase B Begins)

1. Owner reviews and approves T20 Phase A draft PR and accepts preparation readiness.
2. Owner confirms lawyer availability and target pilot start date.
3. Owner approves exact test devices (desktop, tablet, and/or mobile) and printer.
4. Owner confirms access method for two-device scenarios (loopback-only stays single-machine until owner approves a private network/HTTPS path).
5. Owner completes authenticator (TOTP) enrollment for `pilot.t20@diwan.test` using the private local access file and prepares date-correct synthetic fixtures for the chosen start date (`ENVIRONMENT-RUNBOOK.md` Section 6 — fresh isolated instance preferred).
6. Printed Arabic materials are ready on the lawyer's desk.

## 7. Exit Criteria (For Later Phase B Assessment — Not Achieved in Phase A)

1. Lawyer completes core workflows across Sessions 1–5 independently (agenda, search, paper lookup, hearing result + adjournment + task + correction, document upload/review/versioning, separate fee/expense/advance entry + printing, disconnection/conflict/fallback drill).
2. Observation log covers real dates across the agreed 7–14-day window (adjusted to actual hearing availability).
3. Daily paper-vs-digital reconciliation records exist for observed sessions.
4. All `P0` and `P1` usability/functional defects discovered during observation are resolved via separately authorized remediation tasks and retested.
5. Project owner explicitly signs off on `AC-18` (and confirms any remaining production-only T19 gates before considering `T21`).

> **Provisional speed targets (`DESIGN.md`):** Identifying the next hearing within 15 seconds, finding a document within 30 seconds, and recording a simple hearing result in roughly one minute are **unmeasured trial targets** until genuinely timed during Phase B. Accuracy, clear failure handling, and zero duplication take precedence over speed.
