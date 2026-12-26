import fs from 'node:fs';
import path from 'node:path';

export type T20PilotMode = 'PILOT_PERSISTENT' | 'PILOT_DISPOSABLE_VERIFY';

export const PROTECTED_PREVIEW_BOUNDARIES = Object.freeze({
  appPorts: Object.freeze([3001]),
  dbPorts: Object.freeze([12015]),
  dbNames: Object.freeze(['diwan_preview_41', 'lawoffice_dev', 'lawoffice_prod']),
  pathSubstrings: Object.freeze([
    'diwan-preview-41',
    'diwanpreview41',
    'diwan-preview',
    'diwanpreview',
  ]),
  containerSubstrings: Object.freeze(['diwan-preview-41', 'diwan-preview']),
  canonicalPilotDbName: 'lawoffice_t20_pilot',
  canonicalPilotDbPort: 55440,
  canonicalPilotAppPort: 3200,
});

export class T20TargetSafetyError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`[T20-ENV-GUARD:${code}] ${message}`);
    this.name = 'T20TargetSafetyError';
    this.code = code;
  }
}

export interface AssertSafeT20TargetOptions {
  expectedMode: T20PilotMode;
  allowDestructive?: boolean;
  repoRoot?: string;
}

export interface VerifiedT20Target {
  mode: T20PilotMode;
  databaseHost: string;
  databasePort: number;
  databaseName: string;
  databaseRole: string;
  appUrl: string | null;
  documentsStorageRoot: string | null;
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1';
}

function normalizeForPathCheck(rawPath: string): string {
  return path.resolve(rawPath).replace(/\\/g, '/').toLowerCase();
}

function checkProtectedPath(rawPath: string, label: string): void {
  const normalized = normalizeForPathCheck(rawPath);
  for (const forbidden of PROTECTED_PREVIEW_BOUNDARIES.pathSubstrings) {
    if (normalized.includes(forbidden.toLowerCase())) {
      throw new T20TargetSafetyError(
        'PROTECTED_PREVIEW_PATH',
        `${label} overlaps protected owner preview path boundary (${forbidden}).`
      );
    }
  }
}

/**
 * Loads a simple KEY=VALUE env file without printing secret values.
 * Existing entries in targetEnv take precedence when override=false (default).
 */
export function loadEnvFile(
  filePath: string,
  options: { override?: boolean } = {}
): Record<string, string> {
  if (!fs.existsSync(filePath)) {
    throw new T20TargetSafetyError(
      'ENV_FILE_MISSING',
      `Required environment file does not exist: ${filePath}`
    );
  }
  const content = fs.readFileSync(filePath, 'utf8');
  const parsed: Record<string, string> = {};
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    let value = trimmed.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    parsed[key] = value.replace(/\\\\/g, '\\');
    if (options.override || process.env[key] === undefined) {
      process.env[key] = parsed[key];
    }
  }
  return parsed;
}

/**
 * Fail-closed target guard executed before every T20 pilot write, migration check,
 * fixture seeding, or verification operation.
 *
 * Rejects:
 * - missing or malformed DATABASE_URL
 * - non-loopback database hosts
 * - protected owner preview ports (3001, 12015), databases (diwan_preview_41), and storage paths
 * - missing or mismatched LAWOFFICE_T20_PILOT_MODE marker
 * - destructive operations against PILOT_PERSISTENT
 * - targeting persistent pilot DB (lawoffice_t20_pilot) from disposable verification mode
 */
export function assertSafeT20Target(
  env: Record<string, string | undefined>,
  options: AssertSafeT20TargetOptions
): VerifiedT20Target {
  const { expectedMode, allowDestructive = false, repoRoot } = options;

  const actualMode = env.LAWOFFICE_T20_PILOT_MODE?.trim();
  if (!actualMode) {
    throw new T20TargetSafetyError(
      'MISSING_PILOT_MODE',
      `LAWOFFICE_T20_PILOT_MODE is required and must equal "${expectedMode}".`
    );
  }
  if (actualMode !== expectedMode) {
    throw new T20TargetSafetyError(
      'PILOT_MODE_MISMATCH',
      `Expected LAWOFFICE_T20_PILOT_MODE="${expectedMode}", received "${actualMode}".`
    );
  }

  if (expectedMode === 'PILOT_PERSISTENT' && allowDestructive) {
    throw new T20TargetSafetyError(
      'DESTRUCTIVE_ON_PERSISTENT_FORBIDDEN',
      'Destructive operations are unconditionally forbidden against PILOT_PERSISTENT.'
    );
  }

  const rawDbUrl = env.DATABASE_URL?.trim();
  if (!rawDbUrl) {
    throw new T20TargetSafetyError(
      'MISSING_DATABASE_URL',
      'DATABASE_URL is required and must never fall back silently to another database.'
    );
  }

  let parsedDbUrl: URL;
  try {
    parsedDbUrl = new URL(rawDbUrl);
  } catch {
    throw new T20TargetSafetyError(
      'MALFORMED_DATABASE_URL',
      'DATABASE_URL is malformed and could not be parsed.'
    );
  }

  if (parsedDbUrl.protocol !== 'postgresql:' && parsedDbUrl.protocol !== 'postgres:') {
    throw new T20TargetSafetyError(
      'INVALID_DB_PROTOCOL',
      `DATABASE_URL must use postgresql:// protocol (received ${parsedDbUrl.protocol}).`
    );
  }

  const databaseHost = parsedDbUrl.hostname.trim().toLowerCase();
  if (!isLoopbackHost(databaseHost)) {
    throw new T20TargetSafetyError(
      'NON_LOOPBACK_DB_HOST',
      `T20 Phase A permits loopback-only database hosts (received "${databaseHost}").`
    );
  }

  const databasePort = parsedDbUrl.port ? Number.parseInt(parsedDbUrl.port, 10) : 5432;
  if (!Number.isInteger(databasePort) || databasePort < 1 || databasePort > 65535) {
    throw new T20TargetSafetyError(
      'INVALID_DB_PORT',
      `DATABASE_URL port is invalid (${parsedDbUrl.port}).`
    );
  }

  if ((PROTECTED_PREVIEW_BOUNDARIES.dbPorts as readonly number[]).includes(databasePort)) {
    throw new T20TargetSafetyError(
      'PROTECTED_PREVIEW_DB_PORT',
      `Refusing protected owner preview database port ${databasePort}.`
    );
  }

  const databaseName = decodeURIComponent(parsedDbUrl.pathname.replace(/^\/+/, '')).trim();
  if (!databaseName) {
    throw new T20TargetSafetyError(
      'MISSING_DB_NAME',
      'DATABASE_URL must explicitly specify a database name.'
    );
  }

  const lowerDbName = databaseName.toLowerCase();
  for (const forbidden of PROTECTED_PREVIEW_BOUNDARIES.dbNames) {
    if (lowerDbName === forbidden || lowerDbName.includes('diwan_preview')) {
      throw new T20TargetSafetyError(
        'PROTECTED_PREVIEW_DB_NAME',
        `Refusing protected or non-pilot database name "${databaseName}".`
      );
    }
  }

  const databaseRole = decodeURIComponent(parsedDbUrl.username || '').trim();
  if (!databaseRole) {
    throw new T20TargetSafetyError(
      'MISSING_DB_ROLE',
      'DATABASE_URL must explicitly specify a database role.'
    );
  }

  const expectedDbOverride = env.LAWOFFICE_T20_EXPECTED_DB?.trim();
  if (expectedDbOverride && databaseName !== expectedDbOverride) {
    throw new T20TargetSafetyError(
      'EXPECTED_DB_MISMATCH',
      `DATABASE_URL targets "${databaseName}", which does not match LAWOFFICE_T20_EXPECTED_DB="${expectedDbOverride}".`
    );
  }

  const expectedPortOverride = env.LAWOFFICE_T20_EXPECTED_PORT?.trim();
  if (expectedPortOverride) {
    const expectedPortNum = Number.parseInt(expectedPortOverride, 10);
    if (!Number.isInteger(expectedPortNum) || databasePort !== expectedPortNum) {
      throw new T20TargetSafetyError(
        'EXPECTED_PORT_MISMATCH',
        `DATABASE_URL port ${databasePort} does not match LAWOFFICE_T20_EXPECTED_PORT="${expectedPortOverride}".`
      );
    }
  }

  const expectedRoleOverride = env.LAWOFFICE_T20_EXPECTED_ROLE?.trim();
  if (expectedRoleOverride && databaseRole !== expectedRoleOverride) {
    throw new T20TargetSafetyError(
      'EXPECTED_ROLE_MISMATCH',
      `DATABASE_URL role "${databaseRole}" does not match LAWOFFICE_T20_EXPECTED_ROLE="${expectedRoleOverride}".`
    );
  }

  if (expectedMode === 'PILOT_PERSISTENT') {
    const requiredPersistentDb = expectedDbOverride || PROTECTED_PREVIEW_BOUNDARIES.canonicalPilotDbName;
    if (databaseName !== requiredPersistentDb) {
      throw new T20TargetSafetyError(
        'PERSISTENT_DB_MISMATCH',
        `PILOT_PERSISTENT mode requires database "${requiredPersistentDb}" (received "${databaseName}").`
      );
    }
  } else {
    if (lowerDbName === PROTECTED_PREVIEW_BOUNDARIES.canonicalPilotDbName) {
      throw new T20TargetSafetyError(
        'DISPOSABLE_TARGETS_PERSISTENT_DB',
        `PILOT_DISPOSABLE_VERIFY must never target persistent pilot database "${databaseName}".`
      );
    }
    if (databasePort === PROTECTED_PREVIEW_BOUNDARIES.canonicalPilotDbPort) {
      throw new T20TargetSafetyError(
        'DISPOSABLE_TARGETS_PERSISTENT_PORT',
        `PILOT_DISPOSABLE_VERIFY must never target persistent pilot port ${databasePort}.`
      );
    }
  }

  const rawAppUrl = (env.BETTER_AUTH_URL ?? env.LAWOFFICE_T20_APP_URL)?.trim() || null;
  if (rawAppUrl) {
    let parsedAppUrl: URL;
    try {
      parsedAppUrl = new URL(rawAppUrl);
    } catch {
      throw new T20TargetSafetyError(
        'MALFORMED_APP_URL',
        `BETTER_AUTH_URL / LAWOFFICE_T20_APP_URL is malformed: "${rawAppUrl}".`
      );
    }
    if (!isLoopbackHost(parsedAppUrl.hostname)) {
      throw new T20TargetSafetyError(
        'NON_LOOPBACK_APP_URL',
        `T20 Phase A requires loopback-only application URL (received "${parsedAppUrl.hostname}").`
      );
    }
    const appPort = parsedAppUrl.port
      ? Number.parseInt(parsedAppUrl.port, 10)
      : parsedAppUrl.protocol === 'https:'
        ? 443
        : 80;
    if ((PROTECTED_PREVIEW_BOUNDARIES.appPorts as readonly number[]).includes(appPort)) {
      throw new T20TargetSafetyError(
        'PROTECTED_PREVIEW_APP_PORT',
        `Refusing protected owner preview application port ${appPort}.`
      );
    }
  }

  const rawStorageRoot = env.DOCUMENTS_STORAGE_ROOT?.trim() || null;
  if (rawStorageRoot) {
    checkProtectedPath(rawStorageRoot, 'DOCUMENTS_STORAGE_ROOT');
    if (repoRoot) {
      const normStorage = normalizeForPathCheck(rawStorageRoot);
      const normPublic = normalizeForPathCheck(path.join(repoRoot, 'public'));
      const normNext = normalizeForPathCheck(path.join(repoRoot, '.next'));
      if (normStorage === normPublic || normStorage.startsWith(`${normPublic}/`)) {
        throw new T20TargetSafetyError(
          'STORAGE_INSIDE_PUBLIC',
          'DOCUMENTS_STORAGE_ROOT must be outside the Next.js public/ directory.'
        );
      }
      if (normStorage === normNext || normStorage.startsWith(`${normNext}/`)) {
        throw new T20TargetSafetyError(
          'STORAGE_INSIDE_BUILD',
          'DOCUMENTS_STORAGE_ROOT must be outside the Next.js .next/ build directory.'
        );
      }
    }
  }

  const rawOpsDir = env.LAWOFFICE_OPS_DIR?.trim() || null;
  if (rawOpsDir) {
    checkProtectedPath(rawOpsDir, 'LAWOFFICE_OPS_DIR');
  }

  return {
    mode: expectedMode,
    databaseHost,
    databasePort,
    databaseName,
    databaseRole,
    appUrl: rawAppUrl,
    documentsStorageRoot: rawStorageRoot ? path.resolve(rawStorageRoot) : null,
  };
}
