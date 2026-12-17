# Production Secrets Layout (`ops/secrets/`)

Do **not** commit real secret files (`*.txt`, `*.key`, `*.pem`) to Git. Only this README belongs in version control.
On the production host, create each file below with `chmod 0400` (owned by root/deploy user) and **no trailing newline** (though `entrypoint.sh` strips `\r\n` defensively).

## Required Secret Files

| File | Mounted Target | Services | Purpose |
| --- | --- | --- | --- |
| `postgres_password.txt` | `/run/secrets/postgres_password` | `postgres` | Password for schema-owner role (`POSTGRES_USER`, e.g. `lawoffice_owner`). |
| `postgres_app_password.txt` | `/run/secrets/postgres_app_password` | `postgres` | Password for least-privilege DML role `lawoffice_app` created by `01-init-roles.sh`. |
| `migrate_database_url.txt` | `/run/secrets/database_url` | `migrate` | `postgresql://lawoffice_owner:<POSTGRES_PASSWORD>@postgres:5432/lawoffice_prod` |
| `app_database_url.txt` | `/run/secrets/database_url` | `app`, `worker` | `postgresql://lawoffice_app:<POSTGRES_APP_PASSWORD>@postgres:5432/lawoffice_prod` |
| `better_auth_secret.txt` | `/run/secrets/better_auth_secret` | `app`, `worker` | >= 32-char random secret for Better Auth session signing. |
| `party_identity_encryption_key.txt` | `/run/secrets/party_identity_encryption_key` | `app`, `worker` | 32-byte key (64 hex chars or 44-char base64) for field-level party identity encryption. |
| `party_identity_previous_keys.txt` | `/run/secrets/party_identity_previous_keys` | `app`, `worker` | Optional/empty (`""`) or `keyId:key,...` / JSON map of retired keys retained for decrypting historical records & backups. |
| `party_idempotency_secret.txt` | `/run/secrets/party_idempotency_secret` | `app`, `worker` | >= 32-char random secret for party identity idempotency HMACs. |
| `tunnel_token.txt` | `/run/secrets/tunnel_token` | `cloudflared` | Cloudflare Tunnel connector token (read via `--token-file /run/secrets/tunnel_token`). |

## Key Rotation & Backup Retention Rule

- **Never discard `PARTY_IDENTITY_PREVIOUS_KEYS` after rotating `PARTY_IDENTITY_ENCRYPTION_KEY`.**
- Retain all historical key IDs in `party_identity_previous_keys.txt` for as long as any database row or retained backup references them, and store an encrypted offline copy of both current and previous keys in the owner's break-glass vault (required by `T19` restore drills).