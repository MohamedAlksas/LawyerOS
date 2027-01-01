#!/usr/bin/env bash
# Simulate registry outages without a daemon, network calls or real credentials.
set -euo pipefail
tmp="$(mktemp -d)"
trap 'rm -f "$tmp/docker" "$tmp/env" "$tmp/log" "$tmp/run.log" "$tmp/log.err"; rmdir "$tmp"' EXIT
cat > "$tmp/docker" <<'MOCK'
#!/usr/bin/env bash
set -eu
case "$1" in
  login)
    [[ "$2" == ghcr.io && "$(cat)" == synthetic ]]
    ;;
  pull)
    [[ -z "${GHCR_TOKEN:-}" && "$3" == *@sha256:* ]]
    echo "$3" >> "$TRACE"
    [[ "$3" == "$OK/"* || "$OK" == bad ]]
    ;;
  image)
    if [[ "$OK" == bad ]]; then echo wrong; exit 0; fi
    echo "${3%%:*}@${3#*@}"
    ;;
  run)
    echo "$*" >> "$RUN_TRACE"
    [[ "$*" == *--pull=never* ]] && echo demo
    ;;
  inspect) echo healthy ;;
  *) exit 2 ;;
esac
MOCK
chmod +x "$tmp/docker"
export PATH="$tmp:$PATH" TRACE="$tmp/log" RUN_TRACE="$tmp/run.log" GITHUB_ENV="$tmp/env"
: > "$RUN_TRACE"
export GITHUB_ACTIONS=true RUNNER_ENVIRONMENT=github-hosted GITHUB_ACTOR=demo
export GHCR_TOKEN=synthetic
script=.github/scripts/prepare-ci-images.sh
[[ "$(command -v docker)" == "$tmp/docker" ]]
OK=ghcr.io bash "$script" integration
grep -qx DIWAN_CI_POSTGRES_SOURCE=ghcr "$GITHUB_ENV"
grep -qx DIWAN_CI_NODE_SOURCE=ghcr "$GITHUB_ENV"
[[ $(wc -l < "$TRACE") == 2 ]]
[[ $(wc -l < "$RUN_TRACE") == 1 ]]
: > "$TRACE"
: > "$RUN_TRACE"
OK=public.ecr.aws bash "$script" e2e 2>"$TRACE.err"
grep -qx DIWAN_CI_POSTGRES_SOURCE=ecr "$GITHUB_ENV"
[[ $(wc -l < "$TRACE") == 2 ]]
[[ $(wc -l < "$RUN_TRACE") == 1 ]]
: > "$TRACE"
: > "$RUN_TRACE"
: > "$GITHUB_ENV"
GHCR_TOKEN='' OK=docker.io bash "$script" release 2>"$TRACE.err"
if grep -q ghcr.io "$TRACE"; then exit 1; fi
grep -qx DIWAN_CI_NODE_SOURCE=hub "$GITHUB_ENV"
[[ $(wc -l < "$RUN_TRACE") == 0 ]]
: > "$TRACE"
: > "$RUN_TRACE"
: > "$GITHUB_ENV"
OK=ghcr.io bash "$script" recovery 2>"$TRACE.err"
grep -qx DIWAN_CI_POSTGRES_SOURCE=ghcr "$GITHUB_ENV"
if grep -q DIWAN_CI_NODE_SOURCE "$GITHUB_ENV"; then exit 1; fi
[[ $(wc -l < "$TRACE") == 1 ]]
grep -q 'postgres:' "$TRACE"
if grep -q 'node:' "$TRACE"; then exit 1; fi
[[ $(wc -l < "$RUN_TRACE") == 0 ]]
if OK=bad bash "$script" release 2>"$TRACE.err"; then exit 1; fi
grep -q 'No registry supplied' "$TRACE.err"
rm -f "$TRACE.err"
echo 'Image fallback tests passed'
