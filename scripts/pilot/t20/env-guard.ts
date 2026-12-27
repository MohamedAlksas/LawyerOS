import fs from 'node:fs';
import path from 'node:path';
import type { Pool } from 'pg';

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
  persistentPilotPathSubstrings: Object.freeze([
    'lawyer-t20-pilot',
    'lawoffice-t20-runtime/storage',
    'lawoffice-t20-runtime/config/pilot.env',
    'lawoffice-t20-runtime/access',
    'lawoffice-t20-runtime/manifest',
    'lawoffice-t20-runtime/browser-profile',
    'lawoffice-t20-evidence',
  ]),
});

const AMBIENT_PG_ENV_VARS = Object.freeze([
  'PGHOST',
  'PGHOSTADDR',
  'PGPORT',
  'PGDATABASE',
  'PGUSER',
  'PGSERVICE',
  'PGSERVICEFILE',
]);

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
  requireTestDatabaseUrl?: boolean;
  protectedAppPorts?: number[];
}

export interface VerifiedT20Target {
  mode: T20PilotMode;
  databaseHost: string;
  databasePort: number;
  databaseName: string;
  databaseRole: string;
  testDatabaseName: string | null;
  testDatabasePort: number | null;
  appUrl: string | null;
  documentsStorageRoot: string | null;
}

interface ParsedPgTarget {
  host: string;
  port: number;
  databaseName: string;
  role: string;
  url: string;
}

function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return normalized === '127.0.0.1' || normalized === 'localhost' || normalized === '::1';
}

function normalizeForPathCheck(rawPath: string): string {
  return path.resolve(rawPath).replace(/\\/g, '/').toLowerCase();
}

function checkProtectedPath(rawPath: string, label: string, expectedMode: T20PilotMode): void {
  const normalized = normalizeForPathCheck(rawPath);
  for (const forbidden of PROTECTED_PREVIEW_BOUNDARIES.pathSubstrings) {
    if (normalized.includes(forbidden.toLowerCase())) {
      throw new T20TargetSafetyError(
        'PROTECTED_PREVIEW_PATH',
        `${label} overlaps protected owner preview path boundary (${forbidden}).`
      );
    }
  }
  if (expectedMode === 'PILOT_DISPOSABLE_VERIFY') {
    for (const forbidden of PROTECTED_PREVIEW_BOUNDARIES.persistentPilotPathSubstrings) {
      if (normalized.includes(forbidden.toLowerCase())) {
        throw new T20TargetSafetyError(
          'DISPOSABLE_TARGETS_PERSISTENT_PATH',
          `${label} overlaps protected persistent pilot path (${forbidden}).`
        );
      }
    }
  }
}

function parseAndValidatePgUrl(
  rawUrl: string | undefined,
  label: 'DATABASE_URL' | 'TEST_DATABASE_URL',
  expectedMode: T20PilotMode,
  env: Record<string, string | undefined>,
  enforceExpectedOverrides: boolean
): ParsedPgTarget {
  const trimmed = rawUrl?.trim();
  if (!trimmed) {
    throw new T20TargetSafetyError(
      label === 'DATABASE_URL' ? 'MISSING_DATABASE_URL' : 'MISSING_TEST_DATABASE_URL',
      `${label} is required and must never fall back silently to another database.`
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new T20TargetSafetyError(
      'MALFORMED_DATABASE_URL',
      `${label} is malformed and could not be parsed.`
    );
  }

  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
    throw new T20TargetSafetyError(
      'INVALID_DB_PROTOCOL',
      `${label} must use postgresql:// protocol (received ${parsed.protocol}).`
    );
  }

  const host = parsed.hostname.trim().toLowerCase();
  if (!isLoopbackHost(host)) {
    throw new T20TargetSafetyError(
      'NON_LOOPBACK_DB_HOST',
      `T20 Phase A permits loopback-only database hosts in ${label} (received "${host}").`
    );
  }

  const port = parsed.port ? Number.parseInt(parsed.port, 10) : 5432;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new T20TargetSafetyError(
      'INVALID_DB_PORT',
      `${label} port is invalid (${parsed.port}).`
    );
  }

  if ((PROTECTED_PREVIEW_BOUNDARIES.dbPorts as readonly number[]).includes(port)) {
    throw new T20TargetSafetyError(
      'PROTECTED_PREVIEW_DB_PORT',
      `Refusing protected owner preview database port ${port} in ${label}.`
    );
  }

  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\/+/, '')).trim();
  if (!databaseName) {
    throw new T20TargetSafetyError(
      'MISSING_DB_NAME',
      `${label} must explicitly specify a database name.`
    );
  }

  const lowerDbName = databaseName.toLowerCase();
  for (const forbidden of PROTECTED_PREVIEW_BOUNDARIES.dbNames) {
    if (lowerDbName === forbidden || lowerDbName.includes('diwan_preview')) {
      throw new T20TargetSafetyError(
        'PROTECTED_PREVIEW_DB_NAME',
        `Refusing protected or non-pilot database name "${databaseName}" in ${label}.`
      );
    }
  }

  const role = decodeURIComponent(parsed.username || '').trim();
  if (!role) {
    throw new T20TargetSafetyError(
      'MISSING_DB_ROLE',
      `${label} must explicitly specify a database role.`
    );
  }

  if (expectedMode === 'PILOT_DISPOSABLE_VERIFY') {
    if (lowerDbName === PROTECTED_PREVIEW_BOUNDARIES.canonicalPilotDbName) {
      throw new T20TargetSafetyError(
        'DISPOSABLE_TARGETS_PERSISTENT_DB',
        `PILOT_DISPOSABLE_VERIFY must never target persistent pilot database "${databaseName}" in ${label}.`
      );
    }
    if (port === PROTECTED_PREVIEW_BOUNDARIES.canonicalPilotDbPort) {
      throw new T20TargetSafetyError(
        'DISPOSABLE_TARGETS_PERSISTENT_PORT',
        `PILOT_DISPOSABLE_VERIFY must never target persistent pilot port ${port} in ${label}.`
      );
    }
  }

  if (enforceExpectedOverrides) {
    const expectedDbOverride = env.LAWOFFICE_T20_EXPECTED_DB?.trim();
    if (expectedDbOverride && databaseName !== expectedDbOverride) {
      throw new T20TargetSafetyError(
        'EXPECTED_DB_MISMATCH',
        `${label} targets "${databaseName}", which does not match LAWOFFICE_T20_EXPECTED_DB="${expectedDbOverride}".`
      );
    }

    const expectedPortOverride = env.LAWOFFICE_T20_EXPECTED_PORT?.trim();
    if (expectedPortOverride) {
      const expectedPortNum = Number.parseInt(expectedPortOverride, 10);
      if (!Number.isInteger(expectedPortNum) || port !== expectedPortNum) {
        throw new T20TargetSafetyError(
          'EXPECTED_PORT_MISMATCH',
          `${label} port ${port} does not match LAWOFFICE_T20_EXPECTED_PORT="${expectedPortOverride}".`
        );
      }
    }

    const expectedRoleOverride = env.LAWOFFICE_T20_EXPECTED_ROLE?.trim();
    if (expectedRoleOverride && role !== expectedRoleOverride) {
      throw new T20TargetSafetyError(
        'EXPECTED_ROLE_MISMATCH',
        `${label} role "${role}" does not match LAWOFFICE_T20_EXPECTED_ROLE="${expectedRoleOverride}".`
      );
    }
  }

  return { host, port, databaseName, role, url: parsed.toString() };
}

function validateAmbientPgEnv(
  env: Record<string, string | undefined>,
  target: ParsedPgTarget,
  expectedMode: T20PilotMode
): void {
  for (const key of AMBIENT_PG_ENV_VARS) {
    const raw = env[key]?.trim();
    if (!raw) continue;

    if (key === 'PGSERVICE' || key === 'PGSERVICEFILE') {
      throw new T20TargetSafetyError(
        'UNEXPECTED_INHERITED_PG_ENV',
        `Unexpected inherited PostgreSQL environment variable ${key} could redirect connections.`
      );
    }

    if (key === 'PGHOST' || key === 'PGHOSTADDR') {
      if (!isLoopbackHost(raw)) {
        throw new T20TargetSafetyError(
          'UNEXPECTED_INHERITED_PG_ENV',
          `Inherited ${key}="${raw}" points to a non-loopback host.`
        );
      }
      continue;
    }

    if (key === 'PGPORT') {
      const pgPort = Number.parseInt(raw, 10);
      if (!Number.isInteger(pgPort)) {
        throw new T20TargetSafetyError(
          'UNEXPECTED_INHERITED_PG_ENV',
          `Inherited PGPORT="${raw}" is malformed.`
        );
      }
      if ((PROTECTED_PREVIEW_BOUNDARIES.dbPorts as readonly number[]).includes(pgPort)) {
        throw new T20TargetSafetyError(
          'UNEXPECTED_INHERITED_PG_ENV',
          `Inherited PGPORT=${pgPort} targets a protected owner preview port.`
        );
      }
      if (
        expectedMode === 'PILOT_DISPOSABLE_VERIFY' &&
        pgPort === PROTECTED_PREVIEW_BOUNDARIES.canonicalPilotDbPort
      ) {
        throw new T20TargetSafetyError(
          'UNEXPECTED_INHERITED_PG_ENV',
          `Inherited PGPORT=${pgPort} targets the persistent pilot database port.`
        );
      }
      if (pgPort !== target.port) {
        throw new T20TargetSafetyError(
          'UNEXPECTED_INHERITED_PG_ENV',
          `Inherited PGPORT=${pgPort} conflicts with validated target port ${target.port}.`
        );
      }
      continue;
    }

    if (key === 'PGDATABASE') {
      const lower = raw.toLowerCase();
      if (
        (PROTECTED_PREVIEW_BOUNDARIES.dbNames as readonly string[]).includes(lower) ||
        lower.includes('diwan_preview') ||
        (expectedMode === 'PILOT_DISPOSABLE_VERIFY' &&
          lower === PROTECTED_PREVIEW_BOUNDARIES.canonicalPilotDbName)
      ) {
        throw new T20TargetSafetyError(
          'UNEXPECTED_INHERITED_PG_ENV',
          `Inherited PGDATABASE="${raw}" targets a protected database.`
        );
      }
      if (raw !== target.databaseName) {
        throw new T20TargetSafetyError(
          'UNEXPECTED_INHERITED_PG_ENV',
          `Inherited PGDATABASE="${raw}" conflicts with validated target database "${target.databaseName}".`
        );
      }
      continue;
    }

    if (key === 'PGUSER' && raw !== target.role) {
      throw new T20TargetSafetyError(
        'UNEXPECTED_INHERITED_PG_ENV',
        `Inherited PGUSER="${raw}" conflicts with validated target role "${target.role}".`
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
 * fixture seeding, dedicated DB creation, or verification operation.
 */
export function assertSafeT20Target(
  env: Record<string, string | undefined>,
  options: AssertSafeT20TargetOptions
): VerifiedT20Target {
  const {
    expectedMode,
    allowDestructive = false,
    repoRoot,
    requireTestDatabaseUrl = false,
    protectedAppPorts = [],
  } = options;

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

  const hasTestDbUrl = Boolean(env.TEST_DATABASE_URL?.trim());
  if (requireTestDatabaseUrl && !hasTestDbUrl) {
    throw new T20TargetSafetyError(
      'MISSING_TEST_DATABASE_URL',
      'TEST_DATABASE_URL is required for this verification operation.'
    );
  }

  const dbTarget = parseAndValidatePgUrl(
    env.DATABASE_URL,
    'DATABASE_URL',
    expectedMode,
    env,
    !(expectedMode === 'PILOT_DISPOSABLE_VERIFY' && hasTestDbUrl)
  );

  let testDbTarget: ParsedPgTarget | null = null;
  if (hasTestDbUrl) {
    testDbTarget = parseAndValidatePgUrl(
      env.TEST_DATABASE_URL,
      'TEST_DATABASE_URL',
      expectedMode,
      env,
      true
    );
  }

  // Primary effective target for ambient PG* conflict check
  const effectivePrimary = testDbTarget && expectedMode === 'PILOT_DISPOSABLE_VERIFY' ? testDbTarget : dbTarget;
  validateAmbientPgEnv(env, effectivePrimary, expectedMode);

  if (expectedMode === 'PILOT_PERSISTENT') {
    const requiredPersistentDb =
      env.LAWOFFICE_T20_EXPECTED_DB?.trim() || PROTECTED_PREVIEW_BOUNDARIES.canonicalPilotDbName;
    if (dbTarget.databaseName !== requiredPersistentDb) {
      throw new T20TargetSafetyError(
        'PERSISTENT_DB_MISMATCH',
        `PILOT_PERSISTENT mode requires database "${requiredPersistentDb}" (received "${dbTarget.databaseName}").`
      );
    }
  }

  const rawBetterAuthUrl = env.BETTER_AUTH_URL?.trim() || null;
  const rawPilotAppUrl = env.LAWOFFICE_T20_APP_URL?.trim() || null;
  if (rawBetterAuthUrl && rawPilotAppUrl) {
    let a: URL;
    let b: URL;
    try {
      a = new URL(rawBetterAuthUrl);
      b = new URL(rawPilotAppUrl);
    } catch {
      throw new T20TargetSafetyError(
        'MALFORMED_APP_URL',
        'BETTER_AUTH_URL or LAWOFFICE_T20_APP_URL is malformed.'
      );
    }
    if (a.origin !== b.origin) {
      throw new T20TargetSafetyError(
        'APP_URL_MISMATCH',
        `BETTER_AUTH_URL (${a.origin}) does not match LAWOFFICE_T20_APP_URL (${b.origin}).`
      );
    }
  }

  const rawAppUrl = rawBetterAuthUrl ?? rawPilotAppUrl;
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
    if (
      expectedMode === 'PILOT_DISPOSABLE_VERIFY' &&
      appPort === PROTECTED_PREVIEW_BOUNDARIES.canonicalPilotAppPort
    ) {
      throw new T20TargetSafetyError(
        'DISPOSABLE_TARGETS_PERSISTENT_APP_PORT',
        `PILOT_DISPOSABLE_VERIFY must never target persistent pilot app port ${appPort}.`
      );
    }
    if (protectedAppPorts.includes(appPort)) {
      throw new T20TargetSafetyError(
        'PROTECTED_APP_PORT',
        `Refusing explicitly protected application port ${appPort}.`
      );
    }
  }

  const rawStorageRoot = env.DOCUMENTS_STORAGE_ROOT?.trim() || null;
  if (rawStorageRoot) {
    checkProtectedPath(rawStorageRoot, 'DOCUMENTS_STORAGE_ROOT', expectedMode);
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
    checkProtectedPath(rawOpsDir, 'LAWOFFICE_OPS_DIR', expectedMode);
  }

  return {
    mode: expectedMode,
    databaseHost: effectivePrimary.host,
    databasePort: effectivePrimary.port,
    databaseName: effectivePrimary.databaseName,
    databaseRole: effectivePrimary.role,
    testDatabaseName: testDbTarget?.databaseName ?? null,
    testDatabasePort: testDbTarget?.port ?? null,
    appUrl: rawAppUrl,
    documentsStorageRoot: rawStorageRoot ? path.resolve(rawStorageRoot) : null,
  };
}

export interface ValidatedDedicatedTestTarget {
  dbName: string;
  adminTestDatabaseUrl: string;
  dedicatedUrl: string;
  dummyDatabaseUrl: string;
  verifiedAdmin: VerifiedT20Target;
  verifiedDedicated: VerifiedT20Target;
}

/**
 * Validates the EXACT admin TEST_DATABASE_URL, derived dedicated database URL,
 * DATABASE_URL separation, and ambient PG* env vars used by createDedicatedTestDatabase
 * BEFORE opening any PostgreSQL connection.
 */
export function validateDedicatedTestDatabaseTarget(
  dbName: string,
  overrides: Record<string, string | undefined> = {},
  baseEnv: Record<string, string | undefined> = process.env,
  repoRoot?: string
): ValidatedDedicatedTestTarget {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]{0,57}_test$/.test(dbName) || dbName.length > 63) {
    throw new T20TargetSafetyError(
      'INVALID_DEDICATED_DB_NAME',
      `Dedicated test database name must match /^[a-zA-Z_][a-zA-Z0-9_]{0,57}_test$/ (got "${dbName}").`
    );
  }

  const merged: Record<string, string | undefined> = { ...baseEnv, ...overrides };
  const verifiedAdmin = assertSafeT20Target(merged, {
    expectedMode: 'PILOT_DISPOSABLE_VERIFY',
    allowDestructive: true,
    requireTestDatabaseUrl: true,
    repoRoot,
  });

  const adminTestUrl = new URL(merged.TEST_DATABASE_URL!.trim());
  const dbUrl = new URL(merged.DATABASE_URL!.trim());

  const loopbacks = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
  const adminHost = adminTestUrl.hostname.toLowerCase();
  const dbHost = dbUrl.hostname.toLowerCase();
  const adminPort = adminTestUrl.port || '5432';
  const dbPort = dbUrl.port || '5432';
  const hostsMatch = adminHost === dbHost || (loopbacks.has(adminHost) && loopbacks.has(dbHost));

  if (hostsMatch && adminPort === dbPort && adminTestUrl.pathname === dbUrl.pathname) {
    throw new T20TargetSafetyError(
      'DATABASE_AND_TEST_DB_COINCIDE',
      'TEST_DATABASE_URL must not coincide with DATABASE_URL.'
    );
  }

  const dedicatedParsed = new URL(adminTestUrl.toString());
  dedicatedParsed.pathname = `/${dbName}`;

  if (hostsMatch && adminPort === dbPort && dedicatedParsed.pathname === dbUrl.pathname) {
    throw new T20TargetSafetyError(
      'DEDICATED_DB_COINCIDES_WITH_DATABASE_URL',
      `Derived dedicated database "${dbName}" must not coincide with DATABASE_URL.`
    );
  }

  const verifiedDedicated = assertSafeT20Target(
    {
      ...merged,
      TEST_DATABASE_URL: dedicatedParsed.toString(),
      LAWOFFICE_T20_EXPECTED_DB: dbName,
    },
    {
      expectedMode: 'PILOT_DISPOSABLE_VERIFY',
      allowDestructive: true,
      requireTestDatabaseUrl: true,
      repoRoot,
    }
  );

  return {
    dbName,
    adminTestDatabaseUrl: adminTestUrl.toString(),
    dedicatedUrl: dedicatedParsed.toString(),
    dummyDatabaseUrl: dbUrl.toString(),
    verifiedAdmin,
    verifiedDedicated,
  };
}

export type DedicatedDbHandle = {
  url: string;
  pool: Pool;
  drop: () => Promise<void>;
};

export type CreateDedicatedDbFn = (
  dbName?: string,
  overrides?: Record<string, string | undefined>
) => Promise<DedicatedDbHandle>;

/**
 * Wraps createDedicatedTestDatabase with fail-closed validation of the exact
 * effective admin + dedicated database targets before opening any socket.
 */
export async function createSafeDedicatedT20Database(
  dbName: string,
  overrides: Record<string, string | undefined> = {},
  deps?: {
    baseEnv?: Record<string, string | undefined>;
    repoRoot?: string;
    createDbFn?: CreateDedicatedDbFn;
  }
): Promise<DedicatedDbHandle & { validated: ValidatedDedicatedTestTarget }> {
  const validated = validateDedicatedTestDatabaseTarget(
    dbName,
    overrides,
    deps?.baseEnv ?? process.env,
    deps?.repoRoot
  );

  const createFn =
    deps?.createDbFn ??
    (await import('../../../tests/helpers/test-db')).createDedicatedTestDatabase;

  const handle = await createFn(validated.dbName, {
    ...overrides,
    DATABASE_URL: validated.dummyDatabaseUrl,
    TEST_DATABASE_URL: validated.adminTestDatabaseUrl,
  });

  return { ...handle, validated };
}
