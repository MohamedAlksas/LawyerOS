#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import {
  assertNoSecretCliFlags,
  estimateR2StorageProjection,
  parseCliFlags,
  readSecretEnvOrFile,
  runRestic,
} from './backup-lib.mjs';

export function runRetentionPolicy({
  resticRepo,
  resticPassword,
  keepDaily = 14,
  keepWeekly = 8,
  keepMonthly = 12,
  dryRun = false,
  checkReadData = true,
  currentBytes = 0,
  resticEnv = {},
}) {
  const forgetArgs = [
    'forget',
    '--json',
    '--keep-daily', String(keepDaily),
    '--keep-weekly', String(keepWeekly),
    '--keep-monthly', String(keepMonthly),
  ];
  if (dryRun) {
    forgetArgs.push('--dry-run');
  } else {
    forgetArgs.push('--prune');
  }

  const forgetRes = runRestic({
    repo: resticRepo,
    password: resticPassword,
    envExtra: resticEnv,
    args: forgetArgs,
  });
  if (forgetRes.status !== 0) {
    throw new Error(`RESTIC_RETENTION_FAILED: ${forgetRes.stderr || forgetRes.stdout}`);
  }

  let checkOk = false;
  if (!dryRun) {
    const checkArgs = checkReadData ? ['check', '--read-data'] : ['check'];
    const checkRes = runRestic({
      repo: resticRepo,
      password: resticPassword,
      envExtra: resticEnv,
      args: checkArgs,
    });
    if (checkRes.status !== 0) {
      throw new Error(`RESTIC_CHECK_AFTER_PRUNE_FAILED: ${checkRes.stderr || checkRes.stdout}`);
    }
    checkOk = true;
  }

  const snapsRes = runRestic({
    repo: resticRepo,
    password: resticPassword,
    envExtra: resticEnv,
    args: ['snapshots', '--json'],
  });
  const preservedSnapshots = snapsRes.status === 0 ? JSON.parse(snapsRes.stdout || '[]') : [];

  const projection = estimateR2StorageProjection({
    currentBytes,
    dailyRetained: keepDaily,
    weeklyRetained: keepWeekly,
    monthlyRetained: keepMonthly,
  });

  return {
    ok: true,
    dryRun,
    policy: { keepDaily, keepWeekly, keepMonthly },
    preservedSnapshotCount: preservedSnapshots.length,
    preservedSnapshotIds: preservedSnapshots.map((s) => s.id ?? s.short_id).filter(Boolean),
    checkAfterPruneOk: checkOk,
    r2StorageProjection: projection,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const flags = parseCliFlags(process.argv.slice(2));
  assertNoSecretCliFlags(flags, ['restic-password']);
  try {
    const res = runRetentionPolicy({
      resticRepo: flags['restic-repo'] ?? process.env.RESTIC_PRUNE_REPOSITORY ?? process.env.RESTIC_REPOSITORY,
      resticPassword:
        readSecretEnvOrFile('RESTIC_PRUNE_PASSWORD', 'RESTIC_PRUNE_PASSWORD_FILE') ??
        readSecretEnvOrFile('RESTIC_PASSWORD', 'RESTIC_PASSWORD_FILE'),
      keepDaily: flags['keep-daily'] ? Number(flags['keep-daily']) : 14,
      keepWeekly: flags['keep-weekly'] ? Number(flags['keep-weekly']) : 8,
      keepMonthly: flags['keep-monthly'] ? Number(flags['keep-monthly']) : 12,
      dryRun: flags['dry-run'] === true,
      checkReadData: flags['skip-read-data'] !== true,
      currentBytes: flags['current-bytes'] ? Number(flags['current-bytes']) : 0,
    });
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
