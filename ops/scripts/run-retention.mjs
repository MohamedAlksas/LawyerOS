#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import {
  assertNoSecretCliFlags,
  computeLegacyDoublePrefixHostId,
  estimateR2StorageProjection,
  isRestoreModeValue,
  parseCliFlags,
  readSecretEnvOrFile,
  resolveBackupSetIdentity,
  runRestic,
} from './backup-lib.mjs';

function snapshotIdOf(snap) {
  const raw = snap?.id ?? snap?.short_id ?? '';
  return typeof raw === 'string' && raw.trim() ? raw.trim() : '';
}

function sortUnique(ids) {
  return Array.from(new Set(ids.filter(Boolean))).sort();
}

function listAllSnapshots({ repo, password, envExtra }) {
  const snapsRes = runRestic({
    repo,
    password,
    envExtra,
    args: ['snapshots', '--json'],
  });
  if (snapsRes.status !== 0) {
    throw new Error(`RESTIC_SNAPSHOTS_FAILED: ${snapsRes.stderr || snapsRes.stdout || 'restic snapshots failed'}`);
  }
  const trimmed = String(snapsRes.stdout || '').trim();
  if (!trimmed || trimmed === 'null') return [];
  const parsed = JSON.parse(trimmed);
  if (!Array.isArray(parsed)) {
    throw new Error('RESTIC_SNAPSHOTS_INVALID_JSON: expected array from restic snapshots --json');
  }
  return parsed;
}

function partitionSnapshots(snapshots, identity) {
  const scoped = [];
  const unclassified = [];
  const unrelated = [];
  const legacyHostMismatch = [];
  const legacyDoublePrefixHostId = computeLegacyDoublePrefixHostId({
    officeId: identity.officeId,
    environment: identity.environment,
  });
  for (const snap of snapshots) {
    const id = snapshotIdOf(snap);
    if (!id) continue;
    const tags = Array.isArray(snap?.tags) ? snap.tags : [];
    const hasScopedTag = tags.includes(identity.backupSetTag);
    const hasAnySetTag = tags.some((t) => typeof t === 'string' && t.startsWith('backup-set:'));
    if (snap?.hostname === identity.hostId && hasScopedTag) {
      scoped.push(id);
    } else if (!hasAnySetTag) {
      unclassified.push(id);
    } else {
      unrelated.push(id);
      if (hasScopedTag && (snap?.hostname !== identity.hostId || snap?.hostname === legacyDoublePrefixHostId)) {
        legacyHostMismatch.push(id);
      }
    }
  }
  return {
    scopedSnapshotIds: sortUnique(scoped),
    unclassifiedSnapshotIds: sortUnique(unclassified),
    unrelatedSnapshotIds: sortUnique(unrelated),
    legacyHostMismatchSnapshotIds: sortUnique(legacyHostMismatch),
  };
}

function parseForgetOutput(stdout) {
  const trimmed = String(stdout || '').trim();
  if (!trimmed || trimmed === 'null') {
    return { plannedKeepIds: [], plannedRemoveIds: [] };
  }
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    if (!(err instanceof SyntaxError)) {
      throw err;
    }
    const arrayLine = trimmed
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.startsWith('['));
    if (!arrayLine) {
      const snippet = trimmed.replace(/\s+/g, ' ').slice(0, 120);
      throw new Error(`RESTIC_FORGET_PARSE_ERROR: no JSON array line found (${snippet})`);
    }
    try {
      parsed = JSON.parse(arrayLine);
    } catch {
      const snippet = arrayLine.replace(/\s+/g, ' ').slice(0, 120);
      throw new Error(`RESTIC_FORGET_PARSE_ERROR: invalid JSON array line (${snippet})`);
    }
  }
  if (!Array.isArray(parsed)) {
    throw new Error('RESTIC_FORGET_PARSE_ERROR: expected JSON array of forget groups');
  }
  const groups = parsed;
  const keep = [];
  const remove = [];
  for (const group of groups) {
    if (Array.isArray(group?.keep)) {
      for (const s of group.keep) {
        const id = snapshotIdOf(s);
        if (id) keep.push(id);
      }
    }
    if (Array.isArray(group?.remove)) {
      for (const s of group.remove) {
        const id = snapshotIdOf(s);
        if (id) remove.push(id);
      }
    }
  }
  return {
    plannedKeepIds: sortUnique(keep),
    plannedRemoveIds: sortUnique(remove),
  };
}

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
  officeId,
  environment,
  setName,
  backupHostId,
  backupSetId,
}) {
  if (isRestoreModeValue(process.env.RESTORE_MODE)) {
    throw new Error('RESTORE_MODE_ACTIVE: retention/prune is blocked while RESTORE_MODE is enabled');
  }
  if (!Number.isInteger(keepDaily) || keepDaily < 0) {
    throw new Error(`INVALID_RETENTION_POLICY: keepDaily must be a non-negative integer`);
  }
  if (!Number.isInteger(keepWeekly) || keepWeekly < 0) {
    throw new Error(`INVALID_RETENTION_POLICY: keepWeekly must be a non-negative integer`);
  }
  if (!Number.isInteger(keepMonthly) || keepMonthly < 0) {
    throw new Error(`INVALID_RETENTION_POLICY: keepMonthly must be a non-negative integer`);
  }

  const identity = resolveBackupSetIdentity({
    officeId,
    environment,
    setName,
    hostId: backupHostId,
    backupSetId,
  });

  const preSnapshots = listAllSnapshots({
    repo: resticRepo,
    password: resticPassword,
    envExtra: resticEnv,
  });
  const prePartition = partitionSnapshots(preSnapshots, identity);

  const forgetArgs = [
    'forget',
    '--json',
    '--host', identity.hostId,
    '--tag', identity.backupSetTag,
    '--group-by', 'host',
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

  const { plannedKeepIds, plannedRemoveIds } = parseForgetOutput(forgetRes.stdout);

  let checkOk = false;
  let preservedSnapshotIds = prePartition.scopedSnapshotIds;
  let removedSnapshotIds = [];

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

    const postSnapshots = listAllSnapshots({
      repo: resticRepo,
      password: resticPassword,
      envExtra: resticEnv,
    });
    const postAllIds = new Set(postSnapshots.map(snapshotIdOf).filter(Boolean));
    for (const id of prePartition.unclassifiedSnapshotIds) {
      if (!postAllIds.has(id)) {
        throw new Error(`RETENTION_SAFETY_VIOLATION: unclassified snapshot "${id}" was removed`);
      }
    }
    for (const id of prePartition.unrelatedSnapshotIds) {
      if (!postAllIds.has(id)) {
        throw new Error(`RETENTION_SAFETY_VIOLATION: unrelated snapshot "${id}" was removed`);
      }
    }
    const postPartition = partitionSnapshots(postSnapshots, identity);
    preservedSnapshotIds = postPartition.scopedSnapshotIds;
    const postScopedSet = new Set(preservedSnapshotIds);
    removedSnapshotIds = sortUnique(
      prePartition.scopedSnapshotIds.filter((id) => !postScopedSet.has(id))
    );
  }

  const projection = estimateR2StorageProjection({
    currentBytes,
    dailyRetained: keepDaily,
    weeklyRetained: keepWeekly,
    monthlyRetained: keepMonthly,
  });

  return {
    ok: true,
    dryRun,
    backupSetId: identity.backupSetId,
    backupHostId: identity.hostId,
    policy: { keepDaily, keepWeekly, keepMonthly },
    plannedKeepIds,
    plannedRemoveIds,
    removedSnapshotIds,
    preservedSnapshotIds,
    preservedSnapshotCount: preservedSnapshotIds.length,
    unclassifiedSnapshotIds: prePartition.unclassifiedSnapshotIds,
    unrelatedSnapshotIds: prePartition.unrelatedSnapshotIds,
    legacyHostMismatchSnapshotIds: prePartition.legacyHostMismatchSnapshotIds,
    otherSnapshotsPreservedCount:
      prePartition.unclassifiedSnapshotIds.length + prePartition.unrelatedSnapshotIds.length,
    checkAfterPruneOk: checkOk,
    r2StorageProjection: projection,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const flags = parseCliFlags(process.argv.slice(2));
  assertNoSecretCliFlags(flags, ['restic-password', 'restic-prune-password']);
  try {
    const res = runRetentionPolicy({
      resticRepo: flags['restic-repo'] ?? process.env.RESTIC_PRUNE_REPOSITORY ?? process.env.RESTIC_REPOSITORY,
      resticPassword:
        readSecretEnvOrFile('RESTIC_PRUNE_PASSWORD', 'RESTIC_PRUNE_PASSWORD_FILE') ??
        readSecretEnvOrFile('RESTIC_PASSWORD', 'RESTIC_PASSWORD_FILE'),
      keepDaily: flags['keep-daily'] !== undefined ? Number(flags['keep-daily']) : 14,
      keepWeekly: flags['keep-weekly'] !== undefined ? Number(flags['keep-weekly']) : 8,
      keepMonthly: flags['keep-monthly'] !== undefined ? Number(flags['keep-monthly']) : 12,
      dryRun: flags['dry-run'] === true,
      checkReadData: flags['skip-read-data'] !== true,
      currentBytes: flags['current-bytes'] !== undefined ? Number(flags['current-bytes']) : 0,
      officeId: flags['office-id'],
      environment: flags['backup-env'],
      setName: flags['set-name'],
      backupHostId: flags['backup-host-id'],
      backupSetId: flags['backup-set-id'],
    });
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
