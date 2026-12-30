#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import {
  collectCredentialSecrets,
  computeLegacyDoublePrefixHostId,
  estimateR2StorageProjection,
  parseStrictBooleanValue,
  readSecretEnvOrFile,
  redactErrorForOutput,
  redactSecretsInText,
  resolveBackupSetIdentity,
  resolveEffectiveRestoreMode,
  runRestic,
} from './backup-lib.mjs';
import { acquireGenerationFileLeaseSync } from './backup-replication/generation-publisher.mjs';

const FORBIDDEN_RETENTION_SECRET_FLAGS = new Set([
  'restic-password',
  'restic-prune-password',
]);
const ALLOWED_RETENTION_BOOLEAN_FLAGS = new Map([
  ['dry-run', 'RETENTION_DRY_RUN'],
  ['skip-read-data', 'SKIP_READ_DATA'],
]);
const ALLOWED_RETENTION_VALUE_FLAGS = new Set([
  'restic-repo',
  'keep-daily',
  'keep-weekly',
  'keep-monthly',
  'current-bytes',
  'office-id',
  'backup-env',
  'set-name',
  'backup-host-id',
  'backup-set-id',
  'lease-file',
]);
const NUMERIC_RETENTION_FLAGS = new Set([
  'keep-daily',
  'keep-weekly',
  'keep-monthly',
  'current-bytes',
]);
const NON_NEGATIVE_INT_RE = /^[0-9]+$/;

export function parseRetentionCliArgs(argv, env = process.env) {
  if (!Array.isArray(argv)) {
    throw new Error('INVALID_RETENTION_CLI_OPTION: argv must be an array');
  }
  const seenFlags = new Set();
  const values = {};

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (typeof token !== 'string') {
      throw new Error('INVALID_RETENTION_CLI_OPTION: non-string argument');
    }
    if (!token.startsWith('--')) {
      throw new Error(`INVALID_RETENTION_CLI_OPTION: unexpected argument "${token.slice(0, 64)}"`);
    }
    if (token === '--' || token.startsWith('--=')) {
      throw new Error(`INVALID_RETENTION_CLI_OPTION: malformed option "${token.slice(0, 64)}"`);
    }

    const eq = token.indexOf('=');
    const hasInlineValue = eq > 0;
    const name = hasInlineValue ? token.slice(2, eq) : token.slice(2);
    if (!name) {
      throw new Error(`INVALID_RETENTION_CLI_OPTION: malformed option "${token.slice(0, 64)}"`);
    }

    if (FORBIDDEN_RETENTION_SECRET_FLAGS.has(name)) {
      throw new Error(
        `FORBIDDEN_SECRET_CLI_FLAG: --${name} is forbidden on argv; pass secrets via environment variables or *_FILE secret paths`
      );
    }

    if (seenFlags.has(name)) {
      throw new Error(`DUPLICATE_RETENTION_FLAG: --${name} was supplied more than once`);
    }

    if (ALLOWED_RETENTION_BOOLEAN_FLAGS.has(name)) {
      const label = ALLOWED_RETENTION_BOOLEAN_FLAGS.get(name);
      seenFlags.add(name);
      if (hasInlineValue) {
        values[name] = parseStrictBooleanValue(token.slice(eq + 1), label);
      } else if (i + 1 < argv.length && !String(argv[i + 1]).startsWith('--')) {
        values[name] = parseStrictBooleanValue(argv[i + 1], label);
        i += 1;
      } else {
        values[name] = true;
      }
      continue;
    }

    if (ALLOWED_RETENTION_VALUE_FLAGS.has(name)) {
      seenFlags.add(name);
      let rawVal;
      if (hasInlineValue) {
        rawVal = token.slice(eq + 1);
      } else if (i + 1 < argv.length && !String(argv[i + 1]).startsWith('--')) {
        rawVal = argv[i + 1];
        i += 1;
      } else {
        throw new Error(`INVALID_RETENTION_CLI_OPTION: --${name} requires a value`);
      }
      if (typeof rawVal !== 'string' || rawVal.includes('\r') || rawVal.includes('\n')) {
        throw new Error(`INVALID_RETENTION_CLI_OPTION: --${name} value cannot be multiline`);
      }
      const trimmedVal = rawVal.trim();
      if (trimmedVal.length === 0) {
        throw new Error(`INVALID_RETENTION_CLI_OPTION: --${name} requires a non-empty value`);
      }
      if (NUMERIC_RETENTION_FLAGS.has(name)) {
        if (!NON_NEGATIVE_INT_RE.test(trimmedVal)) {
          throw new Error(
            `INVALID_RETENTION_CLI_OPTION: --${name} must be a non-negative integer`
          );
        }
        const num = Number(trimmedVal);
        if (!Number.isSafeInteger(num)) {
          throw new Error(
            `INVALID_RETENTION_CLI_OPTION: --${name} exceeds safe integer bounds`
          );
        }
        values[name] = num;
      } else {
        values[name] = trimmedVal;
      }
      continue;
    }

    throw new Error(`INVALID_RETENTION_CLI_OPTION: unknown option "--${name.slice(0, 64)}"`);
  }

  const hasCliDryRun = Object.hasOwn(values, 'dry-run');
  const cliDryRun = hasCliDryRun ? values['dry-run'] : null;

  const hasEnvDryRun =
    env !== null &&
    typeof env === 'object' &&
    Object.hasOwn(env, 'RETENTION_DRY_RUN') &&
    env.RETENTION_DRY_RUN !== undefined;
  const envDryRun = hasEnvDryRun
    ? parseStrictBooleanValue(env.RETENTION_DRY_RUN, 'RETENTION_DRY_RUN')
    : null;

  if (hasCliDryRun && hasEnvDryRun && cliDryRun !== envDryRun) {
    throw new Error(
      `CONFLICTING_RETENTION_DRY_RUN: CLI --dry-run (${cliDryRun}) disagrees with RETENTION_DRY_RUN (${envDryRun})`
    );
  }

  const dryRun = hasCliDryRun ? cliDryRun : hasEnvDryRun ? envDryRun : false;

  return {
    resticRepo: values['restic-repo'],
    keepDaily: values['keep-daily'] ?? 14,
    keepWeekly: values['keep-weekly'] ?? 8,
    keepMonthly: values['keep-monthly'] ?? 12,
    dryRun,
    checkReadData: values['skip-read-data'] !== true,
    currentBytes: values['current-bytes'] ?? 0,
    officeId: values['office-id'],
    environment: values['backup-env'],
    setName: values['set-name'],
    backupHostId: values['backup-host-id'],
    backupSetId: values['backup-set-id'],
    leaseFilePath: values['lease-file'],
  };
}

function snapshotIdOf(snap) {
  const raw = snap?.id ?? snap?.short_id ?? '';
  return typeof raw === 'string' && raw.trim() ? raw.trim() : '';
}

function sortUnique(ids) {
  return Array.from(new Set(ids.filter(Boolean))).sort();
}

function listAllSnapshots({ repo, password, envExtra }) {
  const secretValues = collectCredentialSecrets([
    password,
    envExtra?.AWS_SECRET_ACCESS_KEY,
    envExtra?.AWS_SESSION_TOKEN,
    process.env.AWS_SECRET_ACCESS_KEY,
    process.env.AWS_SESSION_TOKEN,
  ]);
  const snapsRes = runRestic({
    repo,
    password,
    envExtra,
    args: ['snapshots', '--json'],
  });
  if (snapsRes.status !== 0) {
    throw new Error(
      `RESTIC_SNAPSHOTS_FAILED: ${redactSecretsInText(snapsRes.stderr || snapsRes.stdout || 'restic snapshots failed', secretValues)}`
    );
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
  leaseFilePath,
  env = process.env,
}) {
  if (resolveEffectiveRestoreMode({ env }).effective) {
    throw new Error('RESTORE_MODE_ACTIVE: retention/prune is blocked while RESTORE_MODE is enabled');
  }
  if (typeof dryRun !== 'boolean') {
    throw new Error('INVALID_RETENTION_DRY_RUN: dryRun must be a boolean');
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

  const effectiveLeaseFilePath =
    leaseFilePath ??
    (env?.REPLICATION_LEASE_FILE && String(env.REPLICATION_LEASE_FILE).trim()
      ? String(env.REPLICATION_LEASE_FILE).trim()
      : null);
  const fileLease = effectiveLeaseFilePath
    ? acquireGenerationFileLeaseSync({ leaseFilePath: effectiveLeaseFilePath })
    : null;

  try {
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
    const secretValues = collectCredentialSecrets([
      resticPassword,
      resticEnv?.AWS_SECRET_ACCESS_KEY,
      resticEnv?.AWS_SESSION_TOKEN,
      process.env.AWS_SECRET_ACCESS_KEY,
      process.env.AWS_SESSION_TOKEN,
    ]);
    if (forgetRes.status !== 0) {
      throw new Error(
        `RESTIC_RETENTION_FAILED: ${redactSecretsInText(forgetRes.stderr || forgetRes.stdout, secretValues)}`
      );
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
        throw new Error(
          `RESTIC_CHECK_AFTER_PRUNE_FAILED: ${redactSecretsInText(checkRes.stderr || checkRes.stdout, secretValues)}`
        );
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
  } finally {
    if (fileLease) fileLease.release();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const cliSecrets = [];
  try {
    if (resolveEffectiveRestoreMode().effective) {
      throw new Error('RESTORE_MODE_ACTIVE: retention/prune is blocked while RESTORE_MODE is enabled');
    }
    const parsed = parseRetentionCliArgs(process.argv.slice(2), process.env);
    if (typeof parsed.dryRun !== 'boolean') {
      throw new Error('INVALID_RETENTION_DRY_RUN: dryRun must be a boolean');
    }
    resolveBackupSetIdentity({
      officeId: parsed.officeId,
      environment: parsed.environment,
      setName: parsed.setName,
      hostId: parsed.backupHostId,
      backupSetId: parsed.backupSetId,
    });
    const resticPassword =
      readSecretEnvOrFile('RESTIC_PRUNE_PASSWORD', 'RESTIC_PRUNE_PASSWORD_FILE') ??
      readSecretEnvOrFile('RESTIC_PASSWORD', 'RESTIC_PASSWORD_FILE');
    cliSecrets.push(
      resticPassword,
      process.env.AWS_SECRET_ACCESS_KEY,
      process.env.AWS_SESSION_TOKEN
    );
    const res = runRetentionPolicy({
      resticRepo:
        parsed.resticRepo ?? process.env.RESTIC_PRUNE_REPOSITORY ?? process.env.RESTIC_REPOSITORY,
      resticPassword,
      keepDaily: parsed.keepDaily,
      keepWeekly: parsed.keepWeekly,
      keepMonthly: parsed.keepMonthly,
      dryRun: parsed.dryRun,
      checkReadData: parsed.checkReadData,
      currentBytes: parsed.currentBytes,
      officeId: parsed.officeId,
      environment: parsed.environment,
      setName: parsed.setName,
      backupHostId: parsed.backupHostId,
      backupSetId: parsed.backupSetId,
      leaseFilePath: parsed.leaseFilePath ?? process.env.REPLICATION_LEASE_FILE,
    });
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
  } catch (err) {
    process.stderr.write(`${redactErrorForOutput(err, cliSecrets)}\n`);
    process.exitCode = 1;
  }
}
