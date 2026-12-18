# Production Secrets Layout (`ops/secrets/` -> `/etc/lawoffice/secrets/`)

Do **not** commit real secret files (`*.txt`, `*.key`, `*.pem`) to Git. Only this README belongs in version control.
On the production host, store secrets in `/etc/lawoffice/secrets/` (`chown root:root /etc/lawoffice/secrets && chmod 0700 /etc/lawoffice/secrets`) with **no trailing newline** (though `entrypoint.sh` strips `\r\n` defensively).

## Required Secret Files & Per-Secret Least-Privilege Ownership (`chmod 0400`)

| File | Host Ownership & Mode | Mounted Target | Services | Purpose |
| --- | --- | --- | --- | --- |
| `postgres_password.txt` | `chown 70:70`, `chmod 0400` | `/run/secrets/postgres_password` | `postgres` | Password for schema-owner role (`POSTGRES_USER`, e.g. `lawoffice_owner`). |
| `postgres_app_password.txt` | `chown 70:70`, `chmod 0400` | `/run/secrets/postgres_app_password` | `postgres` | Password for least-privilege DML role `lawoffice_app` created by `01-init-roles.sh`. |
| `migrate_database_url.txt` | `chown 10001:10001`, `chmod 0400` | `/run/secrets/database_url` | `migrate` | `postgresql://lawoffice_owner:<POSTGRES_PASSWORD>@postgres:5432/lawoffice_prod` |
| `app_database_url.txt` | `chown 10001:10001`, `chmod 0400` | `/run/secrets/database_url` | `app`, `worker` | `postgresql://lawoffice_app:<POSTGRES_APP_PASSWORD>@postgres:5432/lawoffice_prod` |
| `better_auth_secret.txt` | `chown 10001:10001`, `chmod 0400` | `/run/secrets/better_auth_secret` | `app`, `worker` | >= 32-char random secret for Better Auth session signing. |
| `party_identity_encryption_key.txt` | `chown 10001:10001`, `chmod 0400` | `/run/secrets/party_identity_encryption_key` | `app`, `worker` | 32-byte key (64 hex chars or 44-char base64) for field-level party identity encryption. |
| `party_identity_previous_keys.txt` | `chown 10001:10001`, `chmod 0400` | `/run/secrets/party_identity_previous_keys` | `app`, `worker` | Optional/empty (`""`) or `keyId:key,...` / JSON map of retired keys retained for decrypting historical records & backups. |
| `party_idempotency_secret.txt` | `chown 10001:10001`, `chmod 0400` | `/run/secrets/party_idempotency_secret` | `app`, `worker` | >= 32-char random secret for party identity idempotency HMACs. |
| `tunnel_token.txt` | `chown 65532:65532`, `chmod 0400` | `/run/secrets/tunnel_token` | `cloudflared` | Cloudflare Tunnel connector token (read via `--token-file /run/secrets/tunnel_token`). |

> Note: UID/GID `70:70` is the `postgres` user in `postgres:16.8-alpine`; `10001:10001` is the unprivileged `lawoffice` user in `app`/`worker`/`migrate`; `65532:65532` is the unprivileged user in `cloudflared`. `entrypoint.sh` fails closed (`exit 1` with redacted `stderr` message) if any required secret for `LAWOFFICE_SERVICE_ROLE` is missing, unreadable, non-file, or empty.

## Key Rotation & Backup Retention Rule

- **Never discard `PARTY_IDENTITY_PREVIOUS_KEYS` after rotating `PARTY_IDENTITY_ENCRYPTION_KEY`.**
- Retain all historical key IDs in `party_identity_previous_keys.txt` for as long as any database row or retained backup references them, and store an encrypted offline copy of both current and previous keys in the owner's break-glass vault (required by `T19` restore drills).