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

resolve_restore_mode() {
  rm_nl="$(printf '\nX')"
  rm_nl="${rm_nl%X}"
  rm_cr="$(printf '\r')"
  rm_file_present=0
  rm_file_val=""

  if [ "${LAWOFFICE_RESTORE_MODE_FILE+set}" = "set" ]; then
    mode_file="${LAWOFFICE_RESTORE_MODE_FILE}"
    if [ -z "${mode_file}" ]; then
      echo "UNREADABLE_RESTORE_MODE_FILE: LAWOFFICE_RESTORE_MODE_FILE is empty" >&2
      exit 1
    fi
    if [ -L "${mode_file}" ] || [ ! -f "${mode_file}" ] || [ ! -r "${mode_file}" ]; then
      echo "UNREADABLE_RESTORE_MODE_FILE: env file must be a readable regular non-symlink file" >&2
      exit 1
    fi
    rm_bom="$(printf '\357\273\277')"
    rm_line_no=0
    rm_count=0
    while IFS= read -r rm_line || [ -n "${rm_line}" ]; do
      rm_line_no=$((rm_line_no + 1))
      if [ "${rm_line_no}" -eq 1 ]; then
        rm_line="${rm_line#"${rm_bom}"}"
      fi
      rm_line="${rm_line%"${rm_cr}"}"
      rm_start="$(printf '%s' "${rm_line}" | sed 's/^[[:blank:]]*//')"
      case "${rm_start}" in
        ""|'#'*) continue ;;
      esac
      rm_matched=0
      rm_rhs=""
      case "${rm_start}" in
        RESTORE_MODE=*)
          rm_matched=1
          rm_rhs="${rm_start#RESTORE_MODE=}"
          ;;
        RESTORE_MODE[[:blank:]]*=*)
          rm_prefix="${rm_start%%=*}"
          rm_prefix="$(printf '%s' "${rm_prefix}" | sed 's/[[:blank:]]*$//')"
          if [ "${rm_prefix}" = "RESTORE_MODE" ]; then
            rm_matched=1
            rm_rhs="${rm_start#*=}"
          fi
          ;;
        export[[:blank:]]*)
          rm_after="$(printf '%s' "${rm_start}" | sed 's/^export[[:blank:]][[:blank:]]*//')"
          case "${rm_after}" in
            RESTORE_MODE=*)
              rm_matched=1
              rm_rhs="${rm_after#RESTORE_MODE=}"
              ;;
            RESTORE_MODE[[:blank:]]*=*)
              rm_prefix="${rm_after%%=*}"
              rm_prefix="$(printf '%s' "${rm_prefix}" | sed 's/[[:blank:]]*$//')"
              if [ "${rm_prefix}" = "RESTORE_MODE" ]; then
                rm_matched=1
                rm_rhs="${rm_after#*=}"
              fi
              ;;
          esac
          ;;
      esac
      [ "${rm_matched}" -eq 1 ] || continue
      rm_count=$((rm_count + 1))
      if [ "${rm_count}" -gt 1 ]; then
        echo "CONTRADICTORY_RESTORE_MODE: multiple RESTORE_MODE entries found in env file" >&2
        exit 1
      fi
      case "${rm_rhs}" in
        *"${rm_cr}"*)
          echo "INVALID_RESTORE_MODE: multiline or CR value is not permitted" >&2
          exit 1
          ;;
      esac
      rm_val="$(printf '%s' "${rm_rhs}" | sed 's/^[[:blank:]]*//;s/[[:blank:]]*$//')"
      case "${rm_val}" in
        \"*\")
          if [ "${#rm_val}" -lt 2 ]; then
            echo "INVALID_RESTORE_MODE: unclosed quote in env file" >&2
            exit 1
          fi
          rm_inner="${rm_val#\"}"
          rm_inner="${rm_inner%\"}"
          case "${rm_inner}" in
            *\"*)
              echo "INVALID_RESTORE_MODE: unexpected quote or trailing content in env file" >&2
              exit 1
              ;;
          esac
          rm_val="${rm_inner}"
          ;;
        \'*\')
          if [ "${#rm_val}" -lt 2 ]; then
            echo "INVALID_RESTORE_MODE: unclosed quote in env file" >&2
            exit 1
          fi
          rm_inner="${rm_val#\'}"
          rm_inner="${rm_inner%\'}"
          case "${rm_inner}" in
            *\'*)
              echo "INVALID_RESTORE_MODE: unexpected quote or trailing content in env file" >&2
              exit 1
              ;;
          esac
          rm_val="${rm_inner}"
          ;;
        \"*|\'*|*\"|*\')
          echo "INVALID_RESTORE_MODE: multiline or unclosed quote in env file" >&2
          exit 1
          ;;
      esac
      rm_norm="$(printf '%s' "${rm_val}" | sed 's/^[[:blank:]]*//;s/[[:blank:]]*$//' | tr '[:upper:]' '[:lower:]')"
      case "${rm_norm}" in
        true|1|yes) rm_file_val="true" ;;
        false|0|no|off) rm_file_val="false" ;;
        *)
          echo "INVALID_RESTORE_MODE: unrecognized value in env file" >&2
          exit 1
          ;;
      esac
      rm_file_present=1
    done < "${mode_file}"
  fi

  rm_shell_raw="${LAWOFFICE_SHELL_RESTORE_MODE-__UNSET__}"
  rm_shell_present=0
  rm_shell_val=""
  if [ "${rm_shell_raw}" != "__UNSET__" ]; then
    case "${rm_shell_raw}" in
      *"${rm_nl}"*|*"${rm_cr}"*)
        echo "INVALID_RESTORE_MODE: multiline shell value is not permitted" >&2
        exit 1
        ;;
    esac
    rm_shell_norm="$(printf '%s' "${rm_shell_raw}" | sed 's/^[[:blank:]]*//;s/[[:blank:]]*$//' | tr '[:upper:]' '[:lower:]')"
    case "${rm_shell_norm}" in
      true|1|yes) rm_shell_val="true" ;;
      false|0|no|off) rm_shell_val="false" ;;
      *)
        echo "INVALID_RESTORE_MODE: unrecognized shell value" >&2
        exit 1
        ;;
    esac
    rm_shell_present=1
  fi

  rm_env_present=0
  rm_env_val=""
  if [ "${RESTORE_MODE+set}" = "set" ]; then
    case "${RESTORE_MODE}" in
      *"${rm_nl}"*|*"${rm_cr}"*)
        echo "INVALID_RESTORE_MODE: multiline RESTORE_MODE value is not permitted" >&2
        exit 1
        ;;
    esac
    rm_env_norm="$(printf '%s' "${RESTORE_MODE}" | sed 's/^[[:blank:]]*//;s/[[:blank:]]*$//' | tr '[:upper:]' '[:lower:]')"
    case "${rm_env_norm}" in
      true|1|yes) rm_env_val="true" ;;
      false|0|no|off) rm_env_val="false" ;;
      *)
        echo "INVALID_RESTORE_MODE: unrecognized RESTORE_MODE value" >&2
        exit 1
        ;;
    esac
    rm_env_present=1
  fi

  if [ "${rm_file_present}" -eq 1 ] && [ "${rm_shell_present}" -eq 1 ] && [ "${rm_file_val}" != "${rm_shell_val}" ]; then
    echo "RESTORE_MODE_CONFLICT: env file RESTORE_MODE disagrees with shell RESTORE_MODE" >&2
    exit 1
  fi
  if [ "${rm_file_present}" -eq 1 ] && [ "${rm_env_present}" -eq 1 ] && [ "${rm_file_val}" != "${rm_env_val}" ]; then
    echo "RESTORE_MODE_CONFLICT: env file RESTORE_MODE disagrees with RESTORE_MODE" >&2
    exit 1
  fi
  if [ "${rm_shell_present}" -eq 1 ] && [ "${rm_env_present}" -eq 1 ] && [ "${rm_shell_val}" != "${rm_env_val}" ]; then
    echo "RESTORE_MODE_CONFLICT: shell RESTORE_MODE disagrees with RESTORE_MODE" >&2
    exit 1
  fi

  rm_effective="false"
  if [ "${rm_file_present}" -eq 1 ]; then
    rm_effective="${rm_file_val}"
  elif [ "${rm_shell_present}" -eq 1 ]; then
    rm_effective="${rm_shell_val}"
  elif [ "${rm_env_present}" -eq 1 ]; then
    rm_effective="${rm_env_val}"
  fi

  export RESTORE_MODE="${rm_effective}"
  export LAWOFFICE_SHELL_RESTORE_MODE="__UNSET__"
}

case "${LAWOFFICE_SERVICE_ROLE:-}" in
  app|worker)
    resolve_restore_mode
    ;;
  *)
    if [ "${LAWOFFICE_RESTORE_MODE_FILE+set}" = "set" ] || { [ "${LAWOFFICE_SHELL_RESTORE_MODE+set}" = "set" ] && [ "${LAWOFFICE_SHELL_RESTORE_MODE}" != "__UNSET__" ]; }; then
      resolve_restore_mode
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
