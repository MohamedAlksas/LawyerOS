# Shared POSIX /bin/sh RESTORE_MODE guard for LawOffice OS (BusyBox ash & Debian dash compatible).
# Usage:
#   . /path/to/restore-mode-guard.sh
#   resolve_lawoffice_restore_mode [--require-file] [--block-if-active "<message>"]

_rm_trim_blanks() {
  printf '%s' "$1" | sed 's/^[[:blank:]]*//;s/[[:blank:]]*$//'
}

_rm_parse_bool() {
  _rm_pb_raw="$1"
  _rm_pb_label="$2"
  case "${_rm_pb_raw}" in
    *"${_rm_nl}"*|*"${_rm_cr}"*)
      printf '%s\n' "INVALID_RESTORE_MODE: multiline or CR ${_rm_pb_label} value is not permitted" >&2
      exit 1
      ;;
  esac
  _rm_pb_norm="$(_rm_trim_blanks "${_rm_pb_raw}" | tr '[:upper:]' '[:lower:]')"
  case "${_rm_pb_norm}" in
    true|1|yes)
      _rm_pb_out="true"
      ;;
    false|0|no|off)
      _rm_pb_out="false"
      ;;
    *)
      printf '%s\n' "INVALID_RESTORE_MODE: unrecognized ${_rm_pb_label} value" >&2
      exit 1
      ;;
  esac
}

_lawoffice_parse_restore_mode_file() {
  _rm_pf_path="$1"
  _rm_pf_present=0
  _rm_pf_val=""

  if [ -z "${_rm_pf_path}" ]; then
    printf '%s\n' 'UNREADABLE_RESTORE_MODE_FILE: LAWOFFICE_RESTORE_MODE_FILE is empty' >&2
    exit 1
  fi
  if [ -L "${_rm_pf_path}" ] || [ ! -f "${_rm_pf_path}" ] || [ ! -r "${_rm_pf_path}" ]; then
    printf '%s\n' 'UNREADABLE_RESTORE_MODE_FILE: env file must be a readable regular non-symlink file' >&2
    exit 1
  fi

  _rm_line_no=0
  _rm_count=0
  while IFS= read -r _rm_line || [ -n "${_rm_line}" ]; do
    _rm_line_no=$((_rm_line_no + 1))
    if [ "${_rm_line_no}" -eq 1 ]; then
      _rm_line="${_rm_line#"${_rm_bom}"}"
    fi
    # Strip a single trailing CR (CRLF); any remaining CR is an embedded/bare CR -> fail closed.
    _rm_line="${_rm_line%"${_rm_cr}"}"
    case "${_rm_line}" in
      *"${_rm_cr}"*)
        printf '%s\n' 'INVALID_RESTORE_MODE: multiline or CR value is not permitted' >&2
        exit 1
        ;;
    esac

    _rm_start="$(printf '%s' "${_rm_line}" | sed 's/^[[:blank:]]*//')"
    case "${_rm_start}" in
      ""|'#'*) continue ;;
    esac

    _rm_body="${_rm_start}"
    case "${_rm_start}" in
      export[[:blank:]]*)
        _rm_body="$(printf '%s' "${_rm_start}" | sed 's/^export[[:blank:]][[:blank:]]*//')"
        ;;
    esac

    _rm_is_key=0
    _rm_rest=""
    case "${_rm_body}" in
      RESTORE_MODE)
        _rm_is_key=1
        _rm_rest=""
        ;;
      RESTORE_MODE[A-Za-z0-9_]*)
        _rm_is_key=0
        ;;
      RESTORE_MODE*)
        _rm_is_key=1
        _rm_rest="${_rm_body#RESTORE_MODE}"
        ;;
    esac
    [ "${_rm_is_key}" -eq 1 ] || continue

    _rm_rest_trim="$(printf '%s' "${_rm_rest}" | sed 's/^[[:blank:]]*//')"
    case "${_rm_rest_trim}" in
      =*)
        _rm_rhs="${_rm_rest_trim#=}"
        ;;
      :*)
        _rm_rhs="${_rm_rest_trim#:}"
        ;;
      *)
        printf '%s\n' 'INVALID_RESTORE_MODE: malformed RESTORE_MODE declaration in env file' >&2
        exit 1
        ;;
    esac

    _rm_count=$((_rm_count + 1))
    if [ "${_rm_count}" -gt 1 ]; then
      printf '%s\n' 'CONTRADICTORY_RESTORE_MODE: multiple RESTORE_MODE entries found in env file' >&2
      exit 1
    fi

    _rm_val="$(_rm_trim_blanks "${_rm_rhs}")"
    case "${_rm_val}" in
      \"*\")
        if [ "${#_rm_val}" -lt 2 ]; then
          printf '%s\n' 'INVALID_RESTORE_MODE: unclosed quote in env file' >&2
          exit 1
        fi
        _rm_inner="${_rm_val#\"}"
        _rm_inner="${_rm_inner%\"}"
        case "${_rm_inner}" in
          *\"*)
            printf '%s\n' 'INVALID_RESTORE_MODE: unexpected quote or trailing content in env file' >&2
            exit 1
            ;;
        esac
        _rm_val="${_rm_inner}"
        ;;
      \'*\')
        if [ "${#_rm_val}" -lt 2 ]; then
          printf '%s\n' 'INVALID_RESTORE_MODE: unclosed quote in env file' >&2
          exit 1
        fi
        _rm_inner="${_rm_val#\'}"
        _rm_inner="${_rm_inner%\'}"
        case "${_rm_inner}" in
          *\'*)
            printf '%s\n' 'INVALID_RESTORE_MODE: unexpected quote or trailing content in env file' >&2
            exit 1
            ;;
        esac
        _rm_val="${_rm_inner}"
        ;;
      \"*|\'*|*\"|*\')
        printf '%s\n' 'INVALID_RESTORE_MODE: multiline or unclosed quote in env file' >&2
        exit 1
        ;;
    esac

    _rm_parse_bool "${_rm_val}" "env file"
    _rm_pf_val="${_rm_pb_out}"
    _rm_pf_present=1
  done < "${_rm_pf_path}"
}

resolve_lawoffice_restore_mode() {
  _rm_require_file=0
  _rm_block_msg=""
  _rm_block_active=0

  while [ "$#" -gt 0 ]; do
    case "$1" in
      --require-file)
        _rm_require_file=1
        shift
        ;;
      --block-if-active)
        if [ "$#" -lt 2 ]; then
          printf '%s\n' 'INVALID_RESTORE_MODE: --block-if-active requires a message argument' >&2
          exit 1
        fi
        _rm_block_active=1
        _rm_block_msg="$2"
        shift 2
        ;;
      *)
        printf '%s\n' "INVALID_RESTORE_MODE: unknown guard option: $1" >&2
        exit 1
        ;;
    esac
  done

  _rm_nl="$(printf '\nX')"
  _rm_nl="${_rm_nl%X}"
  _rm_cr="$(printf '\r')"
  _rm_bom="$(printf '\357\273\277')"

  _rm_file_present=0
  _rm_file_val=""
  _rm_mode_file=""
  _rm_mode_file_set=0

  if [ "${_rm_require_file}" -eq 1 ] && [ "${LAWOFFICE_RESTORE_MODE_FILE+set}" != "set" ]; then
    printf '%s\n' 'UNREADABLE_RESTORE_MODE_FILE: LAWOFFICE_RESTORE_MODE_FILE is not set' >&2
    exit 1
  fi

  if [ "${LAWOFFICE_RESTORE_MODE_FILE+set}" = "set" ]; then
    _rm_mode_file="${LAWOFFICE_RESTORE_MODE_FILE}"
    _rm_mode_file_set=1
    _lawoffice_parse_restore_mode_file "${_rm_mode_file}"
    _rm_file_present="${_rm_pf_present}"
    _rm_file_val="${_rm_pf_val}"
  fi

  _rm_sec_present=0
  _rm_sec_val=""
  if [ "${LAWOFFICE_RESTORE_MODE_SECONDARY_FILE+set}" = "set" ]; then
    _rm_sec_file="${LAWOFFICE_RESTORE_MODE_SECONDARY_FILE}"
    _rm_sec_trimmed="$(_rm_trim_blanks "${_rm_sec_file}")"
    if [ -z "${_rm_sec_trimmed}" ]; then
      printf '%s\n' 'UNREADABLE_RESTORE_MODE_FILE: LAWOFFICE_RESTORE_MODE_SECONDARY_FILE is empty' >&2
      exit 1
    fi
    if [ -L "${_rm_sec_file}" ] || [ ! -f "${_rm_sec_file}" ] || [ ! -r "${_rm_sec_file}" ]; then
      printf '%s\n' 'UNREADABLE_RESTORE_MODE_FILE: secondary env file must be a readable regular non-symlink file' >&2
      exit 1
    fi
    _rm_skip_sec=0
    if [ "${_rm_mode_file_set}" -eq 1 ]; then
      if [ "${_rm_sec_file}" = "${_rm_mode_file}" ]; then
        _rm_skip_sec=1
      elif [ "${_rm_sec_file}" -ef "${_rm_mode_file}" ] 2>/dev/null; then
        _rm_skip_sec=1
      fi
    fi
    if [ "${_rm_skip_sec}" -eq 0 ]; then
      _lawoffice_parse_restore_mode_file "${_rm_sec_file}"
      _rm_sec_present="${_rm_pf_present}"
      _rm_sec_val="${_rm_pf_val}"
    fi
  fi

  _rm_shell_present=0
  _rm_shell_val=""
  _rm_shell_raw="${LAWOFFICE_SHELL_RESTORE_MODE-__UNSET__}"
  if [ "${_rm_shell_raw}" != "__UNSET__" ]; then
    _rm_parse_bool "${_rm_shell_raw}" "shell"
    _rm_shell_val="${_rm_pb_out}"
    _rm_shell_present=1
  fi

  _rm_env_present=0
  _rm_env_val=""
  if [ "${RESTORE_MODE+set}" = "set" ]; then
    _rm_parse_bool "${RESTORE_MODE}" "RESTORE_MODE"
    _rm_env_val="${_rm_pb_out}"
    _rm_env_present=1
  fi

  if [ "${_rm_file_present}" -eq 1 ] && [ "${_rm_sec_present}" -eq 1 ] && [ "${_rm_file_val}" != "${_rm_sec_val}" ]; then
    printf '%s\n' 'RESTORE_MODE_CONFLICT: primary RESTORE_MODE file disagrees with secondary env file RESTORE_MODE' >&2
    exit 1
  fi
  if [ "${_rm_file_present}" -eq 0 ] && [ "${_rm_sec_present}" -eq 1 ]; then
    _rm_file_present=1
    _rm_file_val="${_rm_sec_val}"
  fi
  if [ "${_rm_file_present}" -eq 1 ] && [ "${_rm_shell_present}" -eq 1 ] && [ "${_rm_file_val}" != "${_rm_shell_val}" ]; then
    printf '%s\n' 'RESTORE_MODE_CONFLICT: env file RESTORE_MODE disagrees with shell RESTORE_MODE' >&2
    exit 1
  fi
  if [ "${_rm_file_present}" -eq 1 ] && [ "${_rm_env_present}" -eq 1 ] && [ "${_rm_file_val}" != "${_rm_env_val}" ]; then
    printf '%s\n' 'RESTORE_MODE_CONFLICT: env file RESTORE_MODE disagrees with RESTORE_MODE' >&2
    exit 1
  fi
  if [ "${_rm_shell_present}" -eq 1 ] && [ "${_rm_env_present}" -eq 1 ] && [ "${_rm_shell_val}" != "${_rm_env_val}" ]; then
    printf '%s\n' 'RESTORE_MODE_CONFLICT: shell RESTORE_MODE disagrees with RESTORE_MODE' >&2
    exit 1
  fi

  _rm_effective="false"
  if [ "${_rm_file_present}" -eq 1 ]; then
    _rm_effective="${_rm_file_val}"
  elif [ "${_rm_shell_present}" -eq 1 ]; then
    _rm_effective="${_rm_shell_val}"
  elif [ "${_rm_env_present}" -eq 1 ]; then
    _rm_effective="${_rm_env_val}"
  fi

  if [ "${_rm_block_active}" -eq 1 ] && [ "${_rm_effective}" = "true" ]; then
    printf '%s\n' "${_rm_block_msg}" >&2
    exit 1
  fi

  export RESTORE_MODE="${_rm_effective}"
  export LAWOFFICE_SHELL_RESTORE_MODE="__UNSET__"
}
