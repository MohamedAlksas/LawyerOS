#!/usr/bin/env node
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import pg from 'pg';
import {
  assertNoSecretCliFlags,
  BACKUP_RUN_LOCK_NS,
  collectCredentialSecrets,
  createRedactedError,
  parseCliFlags,
  readSecretEnvOrFile,
  redactErrorForOutput,
} from './backup-lib.mjs';

const { Client } = pg;
const ACTIVE_STATUSES = ['RUNNING', 'DRAINING', 'SNAPSHOTTING', 'PINNED', 'UPLOADING', 'VERIFYING'];

export async function reconcileBackupRuns({
  databaseUrl,
  staleAfterMs = 15 * 60_000,
  includeFailedPins = true,
  note = 'RECONCILED_BY_OPERATOR',
}) {
  const secretValues = collectCredentialSecrets([databaseUrl]);
  const client = new Client({ connectionString: databaseUrl });
  try {
    await client.connect();
    const now = new Date();
    const cutoff = new Date(now.getTime() - Math.max(0, staleAfterMs));
    const staleRunsRes = await client.query(
      `SELECT "id", "backup_id"
       FROM "backup_run"
       WHERE "status"::text = ANY($1::text[])
         AND "updated_at" <= $2`,
      [ACTIVE_STATUSES, cutoff]
    );

    const reconciledBackupIds = [];
    const skippedLiveBackupIds = [];
    let releasedGatesCount = 0;
    let releasedPinsCount = 0;

    for (const candidate of staleRunsRes.rows) {
      await client.query('BEGIN');
      try {
        const lockedRes = await client.query(
          `SELECT "id", "backup_id", "owner_token", "status"::text AS "status"
           FROM "backup_run"
           WHERE "id" = $1
             AND "status"::text = ANY($2::text[])
             AND "updated_at" <= $3
           FOR UPDATE SKIP LOCKED`,
          [candidate.id, ACTIVE_STATUSES, cutoff]
        );
        if (lockedRes.rowCount !== 1) {
          await client.query('ROLLBACK');
          continue;
        }
        const run = lockedRes.rows[0];
        const lockCheckRes = await client.query(
          `SELECT pg_try_advisory_xact_lock($1, hashtext($2)) AS acquired`,
          [BACKUP_RUN_LOCK_NS, run.backup_id]
        );
        if (lockCheckRes.rows[0]?.acquired !== true) {
          await client.query('ROLLBACK');
          skippedLiveBackupIds.push(run.backup_id);
          continue;
        }

        const fencedToken = `reconciled:${crypto.randomBytes(12).toString('hex')}`;
        const gateRes = await client.query(
          `UPDATE "system_maintenance_gate"
           SET "active" = false, "reason_code" = NULL, "owner_backup_id" = NULL,
               "owner_token" = NULL, "locked_at" = NULL, "expires_at" = NULL, "updated_at" = $3
           WHERE "id" = 'backup-write-gate'
             AND "owner_backup_id" = $1
             AND "owner_token" = $2
           RETURNING "id"`,
          [run.backup_id, run.owner_token, now]
        );
        if (gateRes.rowCount === 1) releasedGatesCount += 1;

        const pinRes = await client.query(
          `UPDATE "backup_file_pin" SET "released_at" = $2 WHERE "backup_id" = $1 AND "released_at" IS NULL`,
          [run.backup_id, now]
        );
        releasedPinsCount += pinRes.rowCount ?? 0;

        await client.query(
          `UPDATE "backup_run"
           SET "status" = 'RECONCILED',
               "owner_token" = $4,
               "reconciled_at" = $2,
               "reconciliation_note" = $3,
               "pins_released_at" = COALESCE("pins_released_at", $2),
               "error_code" = COALESCE("error_code", 'RUN_ABANDONED_RECONCILED'),
               "completed_at" = COALESCE("completed_at", $2),
               "updated_at" = CURRENT_TIMESTAMP
           WHERE "id" = $1 AND "owner_token" = $5`,
          [run.id, now, note.slice(0, 500), fencedToken, run.owner_token]
        );
        await client.query('COMMIT');
        reconciledBackupIds.push(run.backup_id);
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      }
    }

    // Release expired gate whose owner is no longer active (never touch a gate held by a live run)
    const expiredGateRes = await client.query(
      `UPDATE "system_maintenance_gate" g
       SET "active" = false, "reason_code" = NULL, "owner_backup_id" = NULL,
           "owner_token" = NULL, "locked_at" = NULL, "expires_at" = NULL, "updated_at" = $2
       WHERE g."id" = 'backup-write-gate'
         AND g."active" = true
         AND g."expires_at" IS NOT NULL
         AND g."expires_at" <= $2
         AND NOT EXISTS (
           SELECT 1 FROM "backup_run" r
           WHERE r."backup_id" = g."owner_backup_id"
             AND r."status"::text = ANY($1::text[])
         )
       RETURNING g."id"`,
      [ACTIVE_STATUSES, now]
    );
    releasedGatesCount += expiredGateRes.rowCount ?? 0;

    if (includeFailedPins) {
      const orphanPinsRes = await client.query(
        `UPDATE "backup_file_pin" p
         SET "released_at" = $2
         WHERE p."released_at" IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM "backup_run" r
             WHERE r."backup_id" = p."backup_id"
               AND r."status"::text = ANY($1::text[])
           )`,
        [ACTIVE_STATUSES, now]
      );
      releasedPinsCount += orphanPinsRes.rowCount ?? 0;
    }

    return {
      ok: true,
      reconciledAtUtc: now.toISOString(),
      reconciledBackupIds,
      skippedLiveBackupIds,
      releasedGatesCount,
      releasedPinsCount,
    };
  } catch (err) {
    throw createRedactedError(err, secretValues);
  } finally {
    await client.end().catch(() => {});
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const flags = parseCliFlags(process.argv.slice(2));
  assertNoSecretCliFlags(flags, ['database-url']);
  let staleAfterMs = 15 * 60_000;
  if (flags['stale-after-ms'] !== undefined) {
    const raw = String(flags['stale-after-ms']).trim();
    if (!/^(?:0|[1-9][0-9]*)$/.test(raw)) {
      process.stderr.write(`INVALID_STALE_AFTER_MS: "${raw}" must be a non-negative integer\n`);
      process.exitCode = 1;
    } else {
      staleAfterMs = Number(raw);
    }
  }
  if (!process.exitCode) {
    const cliSecrets = [];
    try {
      const databaseUrl = readSecretEnvOrFile('DATABASE_URL', 'DATABASE_URL_FILE');
      cliSecrets.push(databaseUrl);
      reconcileBackupRuns({
        databaseUrl,
        staleAfterMs,
        note: flags.note ? String(flags.note) : 'RECONCILED_BY_OPERATOR',
      })
        .then((res) => process.stdout.write(JSON.stringify(res, null, 2) + '\n'))
        .catch((err) => {
          process.stderr.write(`${redactErrorForOutput(err, cliSecrets)}\n`);
          process.exitCode = 1;
        });
    } catch (err) {
      process.stderr.write(`${redactErrorForOutput(err, cliSecrets)}\n`);
      process.exitCode = 1;
    }
  }
}
