#!/bin/sh
set -eu

load_secret() {
  var_name="$1"
  secret_name="$2"
  secret_path="/run/secrets/${secret_name}"

  if [ -r "${secret_path}" ]; then
    secret_val="$(tr -d '\r\n' < "${secret_path}")"
    if [ -n "${secret_val}" ]; then
      export "${var_name}=${secret_val}"
    fi
    unset secret_val
  fi
}

load_secret "DATABASE_URL" "database_url"
load_secret "POSTGRES_PASSWORD" "postgres_password"
load_secret "BETTER_AUTH_SECRET" "better_auth_secret"
load_secret "PARTY_IDENTITY_ENCRYPTION_KEY" "party_identity_encryption_key"
load_secret "PARTY_IDENTITY_PREVIOUS_KEYS" "party_identity_previous_keys"
load_secret "PARTY_IDEMPOTENCY_SECRET" "party_idempotency_secret"
load_secret "TUNNEL_TOKEN" "tunnel_token"

exec "$@"