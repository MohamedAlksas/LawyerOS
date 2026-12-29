# CI container mirrors

## Scope and verification

Repeated public registry limits prevented PostgreSQL service startup before test
code could run. The CI jobs now pull by digest on each fresh GitHub-hosted
runner. They prefer GHCR, try ECR Public and finally Docker Hub, and fail closed
if the pinned image cannot be verified. Fork PRs skip GHCR login. Each test VM
starts its own loopback-only PostgreSQL service after the pull. The existing
database readiness, migrations, tests and aggregate gate still run.

The [one-time bootstrap](https://github.com/MohamedAlksas/LawyerOS/actions/runs/52427583214)
verified both original SHA-256 indexes and Linux amd64 and arm64 entries.
Only upstream Node and PostgreSQL were copied. Registry choice is independent
per image. Release verification uses an ephemeral Dockerfile for each build and
a temporary Compose overlay. The prior archive and deployment files stay intact.
Backup tooling retains its original source outside GitHub Actions.

Local checks include `node --test .github/scripts/ci-images.test.mjs` and
`bash .github/scripts/test-ci-images.sh`. The latter uses a fake Docker CLI to
exercise outages, absent credentials and digest mismatch. The PR records actual
runner results against its head. Require successful native release verification
and both integration shards as well as E2E and quality checks.

## Maintenance and recovery

The permanent mirror job only accepts manual dispatch on main by the owner.
It has package write access, checks out no application code and accepts no
user-supplied references. The consumers have package read access only. Keep
package access linked to this repository. Update the pins together in a reviewed
PR. New pins can fall back to the original registries before the owner runs
**Mirror pinned CI images** on main. Check both verified hashes in the log.
To recover from a missing mirror, run the same job. To roll back the CI change,
revert the PR. No database migration or service restart is involved.

[GHCR storage and bandwidth](https://docs.github.com/en/billing/concepts/product-billing/github-packages)
are currently free. [Standard GitHub-hosted runners](https://docs.github.com/en/billing/concepts/product-billing/github-actions)
are free for this public repository. Reassess if pricing, visibility or runner
class changes. This change adds no artifact uploads, cache storage or subscriptions.
Other dependencies such as Restic and cloudflared keep their existing sources.
