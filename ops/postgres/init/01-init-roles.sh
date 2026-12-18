#!/bin/sh
set -eu

APP_ROLE="lawoffice_app"
SECRET_FILE="${POSTGRES_APP_PASSWORD_FILE:-/run/secrets/postgres_app_password}"

if [ ! -r "${SECRET_FILE}" ]; then
  echo "ERROR: Missing readable app role password secret file at ${SECRET_FILE}" >&2
  exit 1
fi

APP_PASSWORD_B64="$(tr -d '\r\n' < "${SECRET_FILE}" | base64 | tr -d '\n')"
if [ -z "${APP_PASSWORD_B64}" ]; then
  echo "ERROR: App role password secret is empty" >&2
  exit 1
fi

{
  cat <<EOSQL
CREATE TEMP TABLE _init_app_secret (pwd_b64 text NOT NULL);
\\copy _init_app_secret (pwd_b64) FROM STDIN
${APP_PASSWORD_B64}
\\.
DO \$\$
DECLARE
  v_pwd text;
BEGIN
  SELECT convert_from(decode(pwd_b64, 'base64'), 'UTF8') INTO v_pwd FROM _init_app_secret LIMIT 1;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_ROLE}') THEN
    EXECUTE format('CREATE ROLE %I WITH LOGIN PASSWORD %L NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION', '${APP_ROLE}', v_pwd);
  END IF;
END
\$\$;
DROP TABLE _init_app_secret;
EOSQL
  cat <<'EOSQL'
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

SELECT format('GRANT CONNECT ON DATABASE %I TO %I', :'db_name', :'app_role')
\gexec

SELECT format('GRANT USAGE ON SCHEMA public TO %I', :'app_role')
\gexec

SELECT format(
  'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %I',
  :'owner_role',
  :'app_role'
)
\gexec

SELECT format(
  'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO %I',
  :'owner_role',
  :'app_role'
)
\gexec
EOSQL
} | psql -q -v ON_ERROR_STOP=1 --set=ECHO=none --username "${POSTGRES_USER}" --dbname "${POSTGRES_DB}" \
  --set=app_role="${APP_ROLE}" \
  --set=db_name="${POSTGRES_DB}" \
  --set=owner_role="${POSTGRES_USER}"

unset APP_PASSWORD_B64