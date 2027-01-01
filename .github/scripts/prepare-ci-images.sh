#!/usr/bin/env bash
# Run only on a fresh GitHub-hosted VM. Never pass registry credentials to tests.
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted ]]
case "${1:-}" in integration|e2e|release|recovery) ;; *) exit 2 ;; esac

export DOCKER_CONFIG
DOCKER_CONFIG="$(mktemp -d)"
trap 'rm -f "$DOCKER_CONFIG/config.json"' EXIT
sources=(ecr hub)
if [[ -n "${GHCR_TOKEN:-}" ]] &&
    printf '%s' "$GHCR_TOKEN" | timeout 30s docker login ghcr.io -u "$GITHUB_ACTOR" --password-stdin; then
  sources=(ghcr ecr hub)
fi
unset GHCR_TOKEN

pull() {
  local image="$1" key="${1%%:*}" source ref
  for source in "${sources[@]}"; do
    case "$source" in
      ghcr) ref="ghcr.io/mohamedalksas/lawyeros-ci-$image" ;;
      ecr)  ref="public.ecr.aws/docker/library/$image" ;;
      hub)  ref="docker.io/library/$image" ;;
    esac
    if timeout 100s docker pull --quiet "$ref" >&2 &&
        docker image inspect "$ref" --format '{{range .RepoDigests}}{{println .}}{{end}}' |
          grep -F -x -e "${ref%%:*}@${image#*@}" -e "$key@${image#*@}" >/dev/null; then
      echo "Verified local image $ref" >&2
      echo "DIWAN_CI_${key^^}_SOURCE=$source" >> "$GITHUB_ENV"
      printf '%s' "$ref"
      return
    fi
    echo "::warning::Could not verify $key via $source" >&2
  done
  echo "::error::No registry supplied the pinned $image" >&2
  return 1
}

pg="$(pull 'postgres:16.8-alpine@sha256:3b057e1c2c6dfee60a30950096f3fab33be141dbb0fdd7af3d477083de94166c')"
if [[ "$1" != e2e && "$1" != recovery ]]; then
  pull 'node:26.13.0-bookworm-slim@sha256:add5c17c14752c54d2f3d519ec46a3815684d41c33f198bcb09fb998f7dcbf68' >/dev/null
fi
if [[ "$1" == release || "$1" == recovery ]]; then exit 0; fi

# Actions services start before steps and cannot retry with a different registry.
id="$(docker run --detach --pull=never --rm -p 127.0.0.1:5432:5432 \
  -e POSTGRES_USER=lawoffice_user -e POSTGRES_PASSWORD=lawoffice_dev_secret \
  -e POSTGRES_DB=lawoffice_test --health-cmd 'pg_isready -U lawoffice_user -d lawoffice_test' \
  --health-interval 5s --health-timeout 5s --health-retries 5 "$pg")"
for _ in {1..60}; do
  case "$(docker inspect --format '{{.State.Health.Status}}' "$id")" in
    healthy) exit 0 ;;
    unhealthy) break ;;
  esac
  sleep 1
done
echo '::error::PostgreSQL did not become healthy' >&2
exit 1
