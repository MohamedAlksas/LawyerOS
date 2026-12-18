import { spawnSync } from 'node:child_process';

export const REQUIRED_COMPOSE_IMAGE_VARS = ['LAWOFFICE_RUNTIME_IMAGE', 'LAWOFFICE_MIGRATOR_IMAGE'];

const MINIMAL_OS_ENV_KEYS = new Set([
  'PATH',
  'SYSTEMROOT',
  'COMSPEC',
  'TEMP',
  'TMP',
  'HOME',
  'USERPROFILE',
  'DOCKER_HOST',
  'DOCKER_CONFIG',
  'XDG_RUNTIME_DIR',
]);

export function buildCleanComposeEnv({
  runtimeImage,
  migratorImage,
  envFile,
  secretsDir,
  extraEnv,
  baseEnv = process.env,
} = {}) {
  const clean = {};

  if (baseEnv && typeof baseEnv === 'object') {
    for (const [key, value] of Object.entries(baseEnv)) {
      if (value === undefined) continue;
      if (MINIMAL_OS_ENV_KEYS.has(key.toUpperCase())) {
        clean[key] = String(value);
      }
    }
  }

  if (typeof runtimeImage === 'string' && runtimeImage.trim().length > 0) {
    clean.LAWOFFICE_RUNTIME_IMAGE = runtimeImage.trim();
  }
  if (typeof migratorImage === 'string' && migratorImage.trim().length > 0) {
    clean.LAWOFFICE_MIGRATOR_IMAGE = migratorImage.trim();
  }
  if (typeof envFile === 'string' && envFile.trim().length > 0) {
    clean.LAWOFFICE_ENV_FILE = envFile.trim();
  }
  if (typeof secretsDir === 'string' && secretsDir.trim().length > 0) {
    clean.LAWOFFICE_SECRETS_DIR = secretsDir.trim();
  }

  if (extraEnv && typeof extraEnv === 'object') {
    for (const [key, value] of Object.entries(extraEnv)) {
      if (value !== undefined && value !== null) {
        clean[key] = String(value);
      }
    }
  }

  return clean;
}

export function validateComposeConfig({
  composeFiles = ['ops/docker-compose.prod.yml'],
  env = {},
  cwd = process.cwd(),
} = {}) {
  const files = Array.isArray(composeFiles) ? composeFiles : [composeFiles];
  const fileArgs = files.flatMap((file) => ['-f', file]);

  const quietRes = spawnSync('docker', ['compose', ...fileArgs, 'config', '--quiet'], {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  });

  if (quietRes.status !== 0) {
    return {
      status: quietRes.status ?? 1,
      stdout: quietRes.stdout ?? '',
      stderr: quietRes.stderr ?? (quietRes.error ? quietRes.error.message : ''),
      config: null,
    };
  }

  const jsonRes = spawnSync('docker', ['compose', ...fileArgs, 'config', '--format', 'json'], {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 20 * 1024 * 1024,
  });

  if (jsonRes.status !== 0) {
    return {
      status: jsonRes.status ?? 1,
      stdout: jsonRes.stdout ?? '',
      stderr: jsonRes.stderr ?? (jsonRes.error ? jsonRes.error.message : ''),
      config: null,
    };
  }

  let config = null;
  try {
    config = JSON.parse(jsonRes.stdout);
  } catch (err) {
    return {
      status: 1,
      stdout: jsonRes.stdout ?? '',
      stderr: err instanceof Error ? err.message : 'Failed to parse compose config JSON',
      config: null,
    };
  }

  return {
    status: 0,
    stdout: jsonRes.stdout ?? '',
    stderr: jsonRes.stderr ?? '',
    config,
  };
}

export function extractOrderedFirstBootCommands(runbookMarkdown) {
  if (typeof runbookMarkdown !== 'string' || !runbookMarkdown.trim()) {
    throw new Error('extractOrderedFirstBootCommands requires non-empty markdown');
  }

  const sectionMatch = /##\s+4\.\s+Secrets,[\s\S]*?(?=\r?\n##\s+5\.|(?![\s\S]))/.exec(runbookMarkdown);
  if (!sectionMatch) {
    throw new Error('Runbook missing Section 4 (Secrets, Least Privilege & First-Boot Steps)');
  }

  const section = sectionMatch[0];
  const commands = [];
  const blockRe = /```bash[\r\n]+([\s\S]*?)```/g;
  let match;
  while ((match = blockRe.exec(section)) !== null) {
    const lines = match[1]
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith('#'));
    commands.push(...lines);
  }
  return commands;
}