#!/bin/sh
set -eu

require_secret() {
  var_name="$1"
  secret_name="$2"
  secret_path="/run/secrets/${secret_name}"

  if [ ! -e "${secret_path}" ]; then
    echo "ERROR: Required secret '${secret_name}' is missing at ${secret_path}" >&2
    exit 1
  fi
  if [ ! -f "${secret_path}" ]; then
    echo "ERROR: Required secret '${secret_name}' is not a regular file at ${secret_path}" >&2
    exit 1
  fi
  if [ ! -r "${secret_path}" ]; then
    echo "ERROR: Required secret '${secret_name}' is not readable at ${secret_path}" >&2
    exit 1
  fi

  secret_val="$(tr -d '\r\n' < "${secret_path}")"
  if [ -z "${secret_val}" ]; then
    echo "ERROR: Required secret '${secret_name}' is empty at ${secret_path}" >&2
    exit 1
  fi

  export "${var_name}=${secret_val}"
  unset secret_val
}

load_optional_secret() {
  var_name="$1"
  secret_name="$2"
  secret_path="/run/secrets/${secret_name}"

  if [ -e "${secret_path}" ]; then
    if [ ! -f "${secret_path}" ]; then
      echo "ERROR: Optional secret '${secret_name}' is not a regular file at ${secret_path}" >&2
      exit 1
    fi
    if [ ! -r "${secret_path}" ]; then
      echo "ERROR: Optional secret '${secret_name}' is not readable at ${secret_path}" >&2
      exit 1
    fi
    secret_val="$(tr -d '\r\n' < "${secret_path}")"
    if [ -n "${secret_val}" ]; then
      export "${var_name}=${secret_val}"
    fi
    unset secret_val
  fi
}

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
GUARD_PATH="${SCRIPT_DIR}/restore-mode-guard.sh"
if [ ! -e "${GUARD_PATH}" ] && [ ! -L "${GUARD_PATH}" ]; then
  GUARD_PATH="/app/ops/docker/restore-mode-guard.sh"
fi
if [ -L "${GUARD_PATH}" ] || [ ! -f "${GUARD_PATH}" ] || [ ! -r "${GUARD_PATH}" ]; then
  printf '%s\n' "UNREADABLE_RESTORE_MODE_GUARD: ${GUARD_PATH} must be a readable regular non-symlink file" >&2
  exit 1
fi
. "${GUARD_PATH}"

case "${LAWOFFICE_SERVICE_ROLE:-}" in
  app|worker)
    resolve_lawoffice_restore_mode
    ;;
  *)
    if [ "${LAWOFFICE_RESTORE_MODE_FILE+set}" = "set" ] \
      || [ "${LAWOFFICE_RESTORE_MODE_SECONDARY_FILE+set}" = "set" ] \
      || { [ "${LAWOFFICE_SHELL_RESTORE_MODE+set}" = "set" ] && [ "${LAWOFFICE_SHELL_RESTORE_MODE}" != "__UNSET__" ]; } \
      || [ "${RESTORE_MODE+set}" = "set" ]; then
      resolve_lawoffice_restore_mode
    fi
    ;;
esac

case "${LAWOFFICE_SERVICE_ROLE:-}" in
  migrate)
    require_secret "DATABASE_URL" "database_url"
    ;;
  app|worker)
    require_secret "DATABASE_URL" "database_url"
    require_secret "BETTER_AUTH_SECRET" "better_auth_secret"
    require_secret "PARTY_IDENTITY_ENCRYPTION_KEY" "party_identity_encryption_key"
    require_secret "PARTY_IDEMPOTENCY_SECRET" "party_idempotency_secret"
    load_optional_secret "PARTY_IDENTITY_PREVIOUS_KEYS" "party_identity_previous_keys"
    ;;
  *)
    if [ -e "/run/secrets/database_url" ]; then
      require_secret "DATABASE_URL" "database_url"
    fi
    load_optional_secret "POSTGRES_PASSWORD" "postgres_password"
    load_optional_secret "BETTER_AUTH_SECRET" "better_auth_secret"
    load_optional_secret "PARTY_IDENTITY_ENCRYPTION_KEY" "party_identity_encryption_key"
    load_optional_secret "PARTY_IDENTITY_PREVIOUS_KEYS" "party_identity_previous_keys"
    load_optional_secret "PARTY_IDEMPOTENCY_SECRET" "party_idempotency_secret"
    load_optional_secret "TUNNEL_TOKEN" "tunnel_token"
    ;;
esac

exec "$@"
