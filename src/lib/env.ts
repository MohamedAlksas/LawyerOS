import fs from 'node:fs';
import { isIP } from 'node:net';
import path from 'node:path';
import { z } from 'zod';

/**
 * Validates the raw string syntax of a PostgreSQL connection URL before URL parsing.
 * Enforces a strict supported grammar that avoids triggering the installed driver's
 * whole-string repair branch (which repairs raw spaces and malformed percent escapes by rewriting %25HH).
 */
export function validateRawPostgresUrlSyntax(val: string): { valid: boolean; error?: string } {
  // 1. Reject raw whitespace and ASCII control characters across the complete string
  if (/[\s\u0000-\u001f\u007f]/u.test(val)) {
    return {
      valid: false,
      error: 'PostgreSQL connection string must not contain raw whitespace or control characters; percent-encode special characters (e.g. %20 for spaces)',
    };
  }

  // 2. Reject malformed percent escapes (any % not followed by exactly two hexadecimal digits)
  if (/%(?![0-9A-Fa-f]{2})/u.test(val)) {
    return {
      valid: false,
      error: 'PostgreSQL connection string contains malformed percent-encoding; every % must be followed by two hexadecimal digits',
    };
  }

  return { valid: true };
}

/**
 * Validates the structural integrity of a PostgreSQL connection URL.
 * Checks protocol, presence of host, valid port if specified, and presence of target database.
 * Sanitizes errors so that no credentials or secrets leak.
 */
export function validatePostgresUrlStructure(val: string): { valid: boolean; error?: string } {
  const rawCheck = validateRawPostgresUrlSyntax(val);
  if (!rawCheck.valid) {
    return rawCheck;
  }

  try {
    const parsed = new URL(val);
    if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
      return {
        valid: false,
        error: 'Must be a valid PostgreSQL connection string starting with postgresql:// or postgres://',
      };
    }
    const host = parsed.hostname;
    if (!host || host.trim().length === 0) {
      return {
        valid: false,
        error: 'PostgreSQL connection string must include a valid host (e.g. 127.0.0.1 or localhost)',
      };
    }

    // Reject percent-encoded hostnames (unsupported/ambiguous host representation)
    if (host.includes('%') && !host.startsWith('[')) {
      return {
        valid: false,
        error: 'PostgreSQL connection string must not use percent-encoded characters in hostname; specify a plain hostname or IP address',
      };
    }

    if (parsed.port) {
      const portNum = Number(parsed.port);
      if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
        return {
          valid: false,
          error: 'PostgreSQL connection string contains an invalid port number',
        };
      }
    }

    // Reject ambiguous routing query overrides (e.g. ?host= or ?port=)
    // Standard URL authority must be used; routing overrides via query string are rejected.
    for (const [key] of parsed.searchParams.entries()) {
      const lower = key.toLowerCase();
      if (lower === 'host' || lower === 'port') {
        return {
          valid: false,
          error: 'PostgreSQL connection string must not use query parameters to override host or port routing; specify host and port in authority',
        };
      }
    }

    const rawPath = parsed.pathname.replace(/^\//, '').split('?')[0];
    if (!rawPath || rawPath.trim().length === 0) {
      return {
        valid: false,
        error: 'PostgreSQL connection string must specify a target database name',
      };
    }
    try {
      decodeURI(rawPath);
    } catch {
      return {
        valid: false,
        error: 'PostgreSQL connection string contains a malformed URL-encoded database name',
      };
    }
    return { valid: true };
  } catch {
    return {
      valid: false,
      error: 'Invalid PostgreSQL connection URL structure',
    };
  }
}

export interface NormalizedDbIdentity {
  host: string;
  port: string;
  database: string;
}

/**
 * Safely extracts normalized database connection identity for driver-level equivalence checks.
 * Matches installed pg driver (pg-connection-string) semantics:
 * - Resolves query routing overrides (?host=, ?port=)
 * - Strips IPv6 brackets
 * - Decodes database path using decodeURI (matching pg-connection-string)
 * - Normalizes default port (5432)
 */
export function extractNormalizedDbIdentity(urlStr: string): NormalizedDbIdentity | null {
  const rawCheck = validateRawPostgresUrlSyntax(urlStr);
  if (!rawCheck.valid) {
    return null;
  }

  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') {
      return null;
    }

    // Driver-effective query parameter resolution matching installed pg-connection-string:
    // pg-connection-string only checks exact lowercase !config.host and !config.port
    const queryHost = parsed.searchParams.get('host') || undefined;
    const queryPort = parsed.searchParams.get('port') || undefined;

    // Decode hostname matching pg-connection-string: decodeURIComponent(hostname)
    const rawHostname = (queryHost || parsed.hostname).replace(/^\[(.+)\]$/, '$1');
    const host = decodeURIComponent(rawHostname).toLowerCase();
    if (!host) return null;

    const port = queryPort || parsed.port || '5432';
    const rawDb = parsed.pathname.replace(/^\//, '').split('?')[0];
    if (!rawDb) return null;

    let database: string;
    try {
      database = decodeURI(rawDb);
    } catch {
      return null;
    }

    return { host, port, database };
  } catch {
    return null;
  }
}

/**
 * Determines whether two database connection URLs resolve to the same database.
 * Driver semantics resolve both localhost and 127.0.0.1 on the same port to the same instance.
 */
export function areDatabaseIdentitiesEqual(url1: string, url2: string): boolean {
  const id1 = extractNormalizedDbIdentity(url1);
  const id2 = extractNormalizedDbIdentity(url2);
  if (!id1 || !id2) return false;

  // Databases must match
  if (id1.database !== id2.database) return false;

  // Ports must match
  if (id1.port !== id2.port) return false;

  // Hosts match or are equivalent loopback aliases
  if (id1.host === id2.host) return true;
  const loopbacks = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
  if (loopbacks.has(id1.host) && loopbacks.has(id2.host)) {
    return true;
  }

  return false;
}

const LOOPBACK_BETTER_AUTH_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);
const TRUSTED_PROXY_PREFIX_RE = /^[1-9]\d*$/;

function isIpv4MappedIpv6(ip: string): boolean {
  const halves = ip.split('::');
  if (halves.length > 2) return false;
  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null;
        const octets = tok.split('.').map(Number);
        if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
          return null;
        }
        out.push((octets[0]! << 8) | octets[1]!, (octets[2]! << 8) | octets[3]!);
      } else {
        const val = Number.parseInt(tok, 16);
        if (Number.isNaN(val)) return null;
        out.push(val);
      }
    }
    return out;
  };
  const left = parsePart(halves[0]!);
  const right = halves.length === 2 ? parsePart(halves[1]!) : [];
  if (!left || !right) return false;
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0;
  if (missing < 0 || (halves.length === 1 && left.length !== 8)) return false;
  const groups = [...left, ...new Array<number>(missing).fill(0), ...right];
  return (
    groups.length === 8 &&
    groups[0] === 0 &&
    groups[1] === 0 &&
    groups[2] === 0 &&
    groups[3] === 0 &&
    groups[4] === 0 &&
    groups[5] === 0xffff
  );
}

export function isValidTrustedProxyIpOrCidr(entry: string): boolean {
  if (!entry) return false;
  const slashIdx = entry.indexOf('/');
  if (slashIdx === -1) {
    return isIP(entry) !== 0;
  }

  const ipPart = entry.slice(0, slashIdx);
  const prefixPart = entry.slice(slashIdx + 1);
  const ipVersion = isIP(ipPart);
  if (ipVersion === 0 || !TRUSTED_PROXY_PREFIX_RE.test(prefixPart)) {
    return false;
  }
  if (ipVersion === 6 && isIpv4MappedIpv6(ipPart)) {
    return false;
  }

  const prefix = Number(prefixPart);
  const maxPrefix = ipVersion === 4 ? 32 : 128;
  return prefix >= 1 && prefix <= maxPrefix;
}

function parseTrustedProxyEntries(raw: string): { entries: string[]; hasInvalid: boolean } {
  const entries = raw.split(',').map((entry) => entry.trim());
  const hasInvalid = entries.some((entry) => !isValidTrustedProxyIpOrCidr(entry));
  return { entries, hasInvalid };
}

function isValidPartyIdentityKeyFormat(raw: string): boolean {
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return true;
  }
  if (/^[A-Za-z0-9+/]{43}=?$/.test(trimmed)) {
    const buf = Buffer.from(trimmed, 'base64');
    if (buf.length === 32) {
      const canonical = buf.toString('base64');
      if (trimmed === canonical || trimmed === canonical.replace(/=+$/, '')) {
        return true;
      }
    }
  }
  return false;
}

function isValidPartyPreviousKeysFormat(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return true;

  if (trimmed.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return false;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return false;
    }
    const seenIds = new Set<string>();
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      const cleanId = k.trim();
      if (
        !/^[A-Za-z0-9_-]{1,64}$/.test(cleanId) ||
        seenIds.has(cleanId) ||
        typeof v !== 'string' ||
        !v.trim() ||
        !isValidPartyIdentityKeyFormat(v)
      ) {
        return false;
      }
      seenIds.add(cleanId);
    }
    return true;
  }

  const seenIds = new Set<string>();
  for (const part of trimmed.split(',')) {
    const entry = part.trim();
    if (!entry) return false;
    const colonIdx = entry.indexOf(':');
    if (colonIdx <= 0) {
      return false;
    }
    const cleanId = entry.slice(0, colonIdx).trim();
    const keyVal = entry.slice(colonIdx + 1).trim();
    if (
      !/^[A-Za-z0-9_-]{1,64}$/.test(cleanId) ||
      !keyVal ||
      seenIds.has(cleanId) ||
      !isValidPartyIdentityKeyFormat(keyVal)
    ) {
      return false;
    }
    seenIds.add(cleanId);
  }
  return true;
}

function normalizePathForComparison(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function resolveRealPathWithSuffixForEnv(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const trailingSegments: string[] = [];
  let cursor = resolved;

  while (true) {
    try {
      fs.lstatSync(cursor);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        return resolved;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return resolved;
      }
      trailingSegments.unshift(path.basename(cursor));
      cursor = parent;
    }
  }

  try {
    const realBase = fs.realpathSync(cursor);
    return trailingSegments.length > 0 ? path.resolve(realBase, ...trailingSegments) : realBase;
  } catch {
    return resolved;
  }
}

function isPathInsideForbiddenAppDir(rawPath: string): boolean {
  const runtimeCwd = process['cwd']();
  const realTarget = resolveRealPathWithSuffixForEnv(rawPath);
  const forbiddenDirs = [
    resolveRealPathWithSuffixForEnv(path.resolve(runtimeCwd, 'public')),
    resolveRealPathWithSuffixForEnv(path.resolve(runtimeCwd, '.next')),
    resolveRealPathWithSuffixForEnv(path.resolve(runtimeCwd, 'src')),
  ];
  return forbiddenDirs.some((forbiddenDir) => {
    const rel = path.relative(
      normalizePathForComparison(forbiddenDir),
      normalizePathForComparison(realTarget)
    );
    if (rel === '') return true;
    return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
  });
}

/**
 * Server-only environment schema for LawOffice OS.
 * Validates presence, formatting, and safety of operational variables.
 */
const baseEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().positive().max(65535).default(3000),
  HOST: z.string().min(1).default('127.0.0.1'),
  DATABASE_URL: z
    .string()
    .min(1, 'DATABASE_URL is required')
    .superRefine((val, ctx) => {
      const check = validatePostgresUrlStructure(val);
      if (!check.valid) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: check.error || 'DATABASE_URL must be a valid PostgreSQL connection string',
        });
      }
    }),
  TEST_DATABASE_URL: z
    .string()
    .superRefine((val, ctx) => {
      const check = validatePostgresUrlStructure(val);
      if (!check.valid) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: check.error || 'TEST_DATABASE_URL must be a valid PostgreSQL connection string',
        });
      }
    })
    .optional(),
  CI: z.string().optional(),
  PARTY_IDEMPOTENCY_SECRET: z
    .string()
    .refine((val) => val.trim().length >= 32, {
      message: 'PARTY_IDEMPOTENCY_SECRET must be at least 32 characters',
    })
    .optional(),
  BETTER_AUTH_SECRET: z
    .string()
    .transform((val) => val.trim())
    .refine((val) => val.length >= 32, {
      message: 'BETTER_AUTH_SECRET must be at least 32 characters',
    }),
  BETTER_AUTH_URL: z
    .string()
    .url('BETTER_AUTH_URL must be a valid URL')
    .superRefine((val, ctx) => {
      let parsed: URL;
      try {
        parsed = new URL(val);
      } catch {
        // .url() already reported the malformed URL issue.
        return;
      }

      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'BETTER_AUTH_URL must use http:// or https:// protocol',
        });
        return;
      }

      if (parsed.protocol === 'http:' && !LOOPBACK_BETTER_AUTH_HOSTS.has(parsed.hostname.toLowerCase())) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'BETTER_AUTH_URL must use https:// for non-loopback hosts (http:// is allowed only for 127.0.0.1, localhost, or [::1])',
        });
      }
    }),
  PARTY_IDENTITY_ENCRYPTION_KEY: z.string().optional(),
  PARTY_IDENTITY_KEY_ID: z.string().optional(),
  PARTY_IDENTITY_PREVIOUS_KEYS: z.string().optional(),
  TRUSTED_PROXY_IPS: z.string().optional(),
  RESTORE_MODE: z.string().optional(),
  LAWOFFICE_SHELL_RESTORE_MODE: z.string().optional(),
  REMINDER_DISPATCH_DISABLED: z.string().optional(),
  WORKER_POLL_INTERVAL_MS: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.coerce.number().int().min(1000).max(86_400_000).optional()
  ),
  DOCUMENTS_STORAGE_ROOT: z.string().trim().min(1).optional(),
  DOCUMENT_SCAN_POLICY_MODE: z
    .enum(['INITIAL_DEFERRED', 'REQUIRED'])
    .default('INITIAL_DEFERRED'),
  EXPORT_MAX_CONCURRENCY: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.coerce.number().int().min(1).max(4).default(2)
  ),
  EXPORT_RETENTION_HOURS: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.coerce.number().int().min(1).max(168).default(24)
  ),
  IMPORT_STAGING_RETENTION_DAYS: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.coerce.number().int().min(1).max(30).default(7)
  ),
  WORKER_HEARTBEAT_STALE_MS: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.coerce.number().int().min(2000).max(86_400_000).default(180_000)
  ),
  BACKUP_STATUS_MARKER_PATH: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.string().trim().min(1).optional()
  ),
  LAWOFFICE_OPS_DIR: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.string().trim().min(1).optional()
  ),
  DISK_WARN_PERCENT: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.coerce.number().int().min(1).max(98).default(75)
  ),
  DISK_URGENT_PERCENT: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.coerce.number().int().min(2).max(99).default(85)
  ),
  APP_RELEASE_VERSION: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z
      .string()
      .trim()
      .max(64)
      .regex(/^[A-Za-z0-9._+-]{1,64}$/, 'APP_RELEASE_VERSION must match /^[A-Za-z0-9._+-]{1,64}$/')
      .optional()
  ),
  OPS_DRILL_REPORT_TOKEN: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.string().trim().min(32).max(256).optional()
  ),
  PASSKEY_RP_ID: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.string().trim().optional()
  ),
  PASSKEY_ALLOWED_ORIGINS: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.string().trim().optional()
  ),
  PASSKEY_RP_NAME: z.preprocess(
    (value) => (typeof value === 'string' && value.trim() === '' ? undefined : value),
    z.string().trim().min(1).max(100).optional()
  ),
}).superRefine((env, ctx) => {
  if (env.TRUSTED_PROXY_IPS !== undefined && env.TRUSTED_PROXY_IPS.trim().length > 0) {
    const { hasInvalid } = parseTrustedProxyEntries(env.TRUSTED_PROXY_IPS);
    if (hasInvalid) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['TRUSTED_PROXY_IPS'],
        message:
          'TRUSTED_PROXY_IPS must be a comma-separated list of valid IPv4/IPv6 addresses or CIDR blocks (e.g. 127.0.0.1,::1,10.0.0.0/8)',
      });
    }
  }
  // Direct validateEnv() accepts only "true"|"false"|"1"|"0" for RESTORE_MODE/REMINDER_DISPATCH_DISABLED
  // (preserving T10/audit contracts). Inside containers, ops/docker/entrypoint.sh accepts and normalizes
  // "true"|"1"|"yes" and "false"|"0"|"no"|"off" to canonical "true"|"false" before node executes.
  for (const flagKey of ['RESTORE_MODE', 'REMINDER_DISPATCH_DISABLED'] as const) {
    const raw = env[flagKey];
    if (raw !== undefined && raw.trim().length > 0) {
      const norm = raw.trim().toLowerCase();
      if (raw.includes('\r') || raw.includes('\n') || (norm !== 'true' && norm !== 'false' && norm !== '1' && norm !== '0')) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [flagKey],
          message: `${flagKey} must be a boolean string ("true", "false", "1", or "0")`,
        });
      }
    }
  }
  let parsedShellRestore: boolean | null = null;
  if (
    env.LAWOFFICE_SHELL_RESTORE_MODE !== undefined &&
    env.LAWOFFICE_SHELL_RESTORE_MODE !== '__UNSET__'
  ) {
    const rawShell = env.LAWOFFICE_SHELL_RESTORE_MODE;
    const normShell = rawShell.trim().toLowerCase();
    if (rawShell.includes('\r') || rawShell.includes('\n')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['LAWOFFICE_SHELL_RESTORE_MODE'],
        message: 'LAWOFFICE_SHELL_RESTORE_MODE must not contain newlines',
      });
    } else if (normShell === 'true' || normShell === '1' || normShell === 'yes') {
      parsedShellRestore = true;
    } else if (normShell === 'false' || normShell === '0' || normShell === 'no' || normShell === 'off') {
      parsedShellRestore = false;
    } else {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['LAWOFFICE_SHELL_RESTORE_MODE'],
        message:
          'LAWOFFICE_SHELL_RESTORE_MODE must be "__UNSET__" or a boolean string ("true", "false", "1", "0", "yes", "no", or "off")',
      });
    }
  }
  if (parsedShellRestore !== null && env.RESTORE_MODE !== undefined && env.RESTORE_MODE.trim().length > 0) {
    const normRestore = env.RESTORE_MODE.trim().toLowerCase();
    const parsedEnvRestore =
      normRestore === 'true' || normRestore === '1'
        ? true
        : normRestore === 'false' || normRestore === '0'
          ? false
          : null;
    if (parsedEnvRestore !== null && parsedEnvRestore !== parsedShellRestore) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['LAWOFFICE_SHELL_RESTORE_MODE'],
        message: 'RESTORE_MODE conflicts with LAWOFFICE_SHELL_RESTORE_MODE',
      });
    }
  }

  if (
    env.PARTY_IDENTITY_ENCRYPTION_KEY !== undefined &&
    env.PARTY_IDENTITY_ENCRYPTION_KEY.length > 0 &&
    !isValidPartyIdentityKeyFormat(env.PARTY_IDENTITY_ENCRYPTION_KEY)
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['PARTY_IDENTITY_ENCRYPTION_KEY'],
      message:
        'PARTY_IDENTITY_ENCRYPTION_KEY must be a valid 32-byte key encoded as 64 hex characters or canonical 44-character base64.',
    });
  }

  if (env.PARTY_IDENTITY_KEY_ID !== undefined && env.PARTY_IDENTITY_KEY_ID.length > 0) {
    const trimmedKeyId = env.PARTY_IDENTITY_KEY_ID.trim();
    if (!trimmedKeyId || !/^[A-Za-z0-9_-]{1,64}$/.test(trimmedKeyId)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['PARTY_IDENTITY_KEY_ID'],
        message:
          'PARTY_IDENTITY_KEY_ID must be 1 to 64 characters using only ASCII letters, digits, underscores, or hyphens.',
      });
    }
  }

  if (
    env.PARTY_IDENTITY_PREVIOUS_KEYS !== undefined &&
    env.PARTY_IDENTITY_PREVIOUS_KEYS.trim().length > 0 &&
    !isValidPartyPreviousKeysFormat(env.PARTY_IDENTITY_PREVIOUS_KEYS)
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['PARTY_IDENTITY_PREVIOUS_KEYS'],
      message:
        'PARTY_IDENTITY_PREVIOUS_KEYS must be a valid JSON object or comma-separated keyId:key list of 32-byte keys.',
    });
  }

  if (env.BACKUP_STATUS_MARKER_PATH !== undefined) {
    if (env.BACKUP_STATUS_MARKER_PATH.includes('\0')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['BACKUP_STATUS_MARKER_PATH'],
        message: 'BACKUP_STATUS_MARKER_PATH must not contain null bytes.',
      });
    } else if (isPathInsideForbiddenAppDir(env.BACKUP_STATUS_MARKER_PATH)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['BACKUP_STATUS_MARKER_PATH'],
        message: 'BACKUP_STATUS_MARKER_PATH must not resolve inside public, .next, or src directories.',
      });
    }
  }

  if (env.LAWOFFICE_OPS_DIR !== undefined) {
    if (env.LAWOFFICE_OPS_DIR.includes('\0')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['LAWOFFICE_OPS_DIR'],
        message: 'LAWOFFICE_OPS_DIR must not contain null bytes.',
      });
    } else if (isPathInsideForbiddenAppDir(env.LAWOFFICE_OPS_DIR)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['LAWOFFICE_OPS_DIR'],
        message: 'LAWOFFICE_OPS_DIR must not resolve inside public, .next, or src directories.',
      });
    }
  }

  if (env.DISK_URGENT_PERCENT <= env.DISK_WARN_PERCENT) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['DISK_URGENT_PERCENT'],
      message: 'DISK_URGENT_PERCENT must be strictly greater than DISK_WARN_PERCENT.',
    });
  }

  // Passkey (WebAuthn) RP ID and allowed origin strict validation
  let parsedAuthUrl: URL | null = null;
  try {
    parsedAuthUrl = new URL(env.BETTER_AUTH_URL);
  } catch {
    parsedAuthUrl = null;
  }
  const isProdNonLoopbackHttps =
    env.NODE_ENV === 'production' &&
    parsedAuthUrl !== null &&
    parsedAuthUrl.protocol === 'https:' &&
    !LOOPBACK_BETTER_AUTH_HOSTS.has(parsedAuthUrl.hostname.toLowerCase());

  if (env.PASSKEY_RP_ID !== undefined) {
    if (!isValidPasskeyRpId(env.PASSKEY_RP_ID)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['PASSKEY_RP_ID'],
        message:
          'PASSKEY_RP_ID must be a valid DNS hostname (no scheme, port, path, wildcard, whitespace, or IP address literal).',
      });
    } else if (isProdNonLoopbackHttps && env.PASSKEY_RP_ID.toLowerCase() === 'localhost') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['PASSKEY_RP_ID'],
        message:
          'PASSKEY_RP_ID must not be localhost in production with a non-loopback HTTPS BETTER_AUTH_URL.',
      });
    }
  }

  const effectiveRpId = resolveEffectivePasskeyRpId(env.PASSKEY_RP_ID, parsedAuthUrl);

  if (env.PASSKEY_ALLOWED_ORIGINS !== undefined) {
    const rawOrigins = env.PASSKEY_ALLOWED_ORIGINS.split(',').map((o) => o.trim());
    if (rawOrigins.length === 0 || rawOrigins.some((o) => !o)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['PASSKEY_ALLOWED_ORIGINS'],
        message:
          'PASSKEY_ALLOWED_ORIGINS must be a comma-separated list of valid exact origins (e.g. https://diwan.example.com).',
      });
    } else {
      for (const rawOrigin of rawOrigins) {
        const check = validatePasskeyOriginEntry(rawOrigin, effectiveRpId, isProdNonLoopbackHttps);
        if (!check.valid) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['PASSKEY_ALLOWED_ORIGINS'],
            message: check.error!,
          });
        }
      }
    }
  } else if (
    env.PASSKEY_RP_ID !== undefined &&
    isValidPasskeyRpId(env.PASSKEY_RP_ID) &&
    parsedAuthUrl !== null
  ) {
    const host = parsedAuthUrl.hostname.toLowerCase();
    const portStr = parsedAuthUrl.port ? `:${parsedAuthUrl.port}` : '';
    const defaultOrigin =
      host === '127.0.0.1' || host === '[::1]' || host === '::1'
        ? `${parsedAuthUrl.protocol}//localhost${portStr}`
        : parsedAuthUrl.origin;
    const check = validatePasskeyOriginEntry(
      defaultOrigin,
      effectiveRpId,
      isProdNonLoopbackHttps
    );
    if (!check.valid) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['PASSKEY_RP_ID'],
        message: check.error!,
      });
    }
  }
});

function isValidPasskeyRpId(raw: string): boolean {
  if (!raw || raw.length > 253) return false;
  if (/[\s/:?#@\\*]/.test(raw)) return false;
  if (raw.startsWith('[') || raw.endsWith(']')) return false;
  if (isIP(raw) !== 0) return false;
  // Reject shorthand/numeric IPv4 literals (e.g. 127.1, 2130706433, 0x7f000001)
  if (/^(?:\d+|0x[0-9a-fA-F]+)(?:\.(?:\d+|0x[0-9a-fA-F]+))*$/i.test(raw)) return false;
  const normalized = raw.toLowerCase();
  if (normalized === 'localhost') return true;
  const labels = normalized.split('.');
  if (labels.length < 2) return false;
  return labels.every(
    (label) =>
      label.length >= 1 &&
      label.length <= 63 &&
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)
  );
}

function resolveEffectivePasskeyRpId(
  explicitRpId: string | undefined,
  parsedAuthUrl: URL | null
): string {
  if (explicitRpId && isValidPasskeyRpId(explicitRpId)) {
    return explicitRpId.toLowerCase();
  }
  if (!parsedAuthUrl) return 'localhost';
  const host = parsedAuthUrl.hostname.toLowerCase();
  if (LOOPBACK_BETTER_AUTH_HOSTS.has(host)) {
    return 'localhost';
  }
  return host;
}

function validatePasskeyOriginEntry(
  rawOrigin: string,
  effectiveRpId: string,
  isProdNonLoopbackHttps: boolean
): { valid: boolean; error?: string; origin?: string } {
  if (/[\s*]/.test(rawOrigin) || rawOrigin.endsWith('/')) {
    return {
      valid: false,
      error:
        'PASSKEY_ALLOWED_ORIGINS entries must be exact origins without wildcards, whitespace, or trailing slashes.',
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    return {
      valid: false,
      error: 'PASSKEY_ALLOWED_ORIGINS contains an invalid origin URL.',
    };
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return {
      valid: false,
      error: 'PASSKEY_ALLOWED_ORIGINS entries must use https:// (or http:// only for localhost).',
    };
  }
  if (
    parsed.username ||
    parsed.password ||
    parsed.pathname !== '/' ||
    parsed.search ||
    parsed.hash ||
    rawOrigin !== parsed.origin
  ) {
    return {
      valid: false,
      error:
        'PASSKEY_ALLOWED_ORIGINS entries must contain only scheme, hostname, and optional port (no path, query, hash, or credentials).',
    };
  }
  const hostname = parsed.hostname.toLowerCase();
  if (hostname.startsWith('[') || isIP(hostname) !== 0) {
    return {
      valid: false,
      error:
        'PASSKEY_ALLOWED_ORIGINS must use DNS hostnames (or localhost), not IP address literals.',
    };
  }
  if (parsed.protocol === 'http:') {
    if (isProdNonLoopbackHttps || hostname !== 'localhost') {
      return {
        valid: false,
        error:
          'PASSKEY_ALLOWED_ORIGINS must use https:// for all non-localhost origins and in production HTTPS deployments.',
      };
    }
  }
  const matchesRpId =
    hostname === effectiveRpId || hostname.endsWith(`.${effectiveRpId}`);
  if (!matchesRpId) {
    return {
      valid: false,
      error: `PASSKEY_ALLOWED_ORIGINS host must match PASSKEY_RP_ID ('${effectiveRpId}') or be one of its subdomains.`,
    };
  }
  return { valid: true, origin: parsed.origin };
}

export interface PasskeyConfig {
  rpID: string;
  rpName: string;
  origins: string[];
}

export function getPasskeyConfig(
  env: Pick<
    AppEnv,
    'BETTER_AUTH_URL' | 'PASSKEY_RP_ID' | 'PASSKEY_ALLOWED_ORIGINS' | 'PASSKEY_RP_NAME' | 'NODE_ENV'
  > = getEnv()
): PasskeyConfig {
  const parsedAuthUrl = new URL(env.BETTER_AUTH_URL);
  const rpID = resolveEffectivePasskeyRpId(env.PASSKEY_RP_ID, parsedAuthUrl);
  const rpName = env.PASSKEY_RP_NAME?.trim() || 'ديوان — LawOffice OS';

  if (env.PASSKEY_ALLOWED_ORIGINS && env.PASSKEY_ALLOWED_ORIGINS.trim().length > 0) {
    const origins = Array.from(
      new Set(
        env.PASSKEY_ALLOWED_ORIGINS.split(',')
          .map((o) => o.trim())
          .filter(Boolean)
          .map((o) => new URL(o).origin)
      )
    );
    return { rpID, rpName, origins };
  }

  const host = parsedAuthUrl.hostname.toLowerCase();
  const portStr = parsedAuthUrl.port ? `:${parsedAuthUrl.port}` : '';
  if (host === '127.0.0.1' || host === '[::1]' || host === '::1') {
    return {
      rpID: 'localhost',
      rpName,
      origins: [`${parsedAuthUrl.protocol}//localhost${portStr}`],
    };
  }
  return {
    rpID,
    rpName,
    origins: [parsedAuthUrl.origin],
  };
}

export type AppEnv = z.infer<typeof baseEnvSchema>;

export class EnvironmentValidationError extends Error {
  public readonly missingKeys: string[];
  public readonly invalidKeys: string[];

  constructor(message: string, missingKeys: string[] = [], invalidKeys: string[] = []) {
    super(message);
    this.name = 'EnvironmentValidationError';
    this.missingKeys = missingKeys;
    this.invalidKeys = invalidKeys;
  }
}

/**
 * Validates the provided environment map with actionable, sanitized error reporting.
 * Explicitly excludes secret values from the output to prevent log leakage.
 */
export function validateEnv(
  source: Record<string, string | undefined> = process.env
): AppEnv {
  if (typeof window !== 'undefined') {
    throw new Error('Environment configuration must never be evaluated in client-side code.');
  }

  const effectiveSource = { ...source };
  const nodeEnv = effectiveSource.NODE_ENV || 'development';
  const isTest = nodeEnv === 'test';
  const nextPhase =
    'NEXT_PHASE' in source
      ? source.NEXT_PHASE
      : source === process.env
        ? process.env.NEXT_PHASE
        : undefined;
  const isProdRuntime = nodeEnv === 'production' && nextPhase !== 'phase-production-build';

  if (!isProdRuntime && effectiveSource.BETTER_AUTH_URL === undefined) {
    effectiveSource.BETTER_AUTH_URL = 'http://127.0.0.1:3000';
  }

  // Deterministic CI precedence (R11):
  // When caller explicitly specifies CI in source, that takes precedence over ambient process.env.CI
  if (!('CI' in source) && effectiveSource.CI === undefined && process.env.CI !== undefined) {
    effectiveSource.CI = process.env.CI;
  }

  // In test mode: TEST_DATABASE_URL is strictly required; operational DATABASE_URL fallback is forbidden.
  if (isTest) {
    if (!effectiveSource.TEST_DATABASE_URL) {
      throw new EnvironmentValidationError(
        'Environment validation failed.\nMissing required environment variable(s): TEST_DATABASE_URL\nIn test mode (NODE_ENV=test), TEST_DATABASE_URL is strictly required and must not fall back to operational DATABASE_URL.\nConsult .env.example for required configuration. Secret values are redacted.',
        ['TEST_DATABASE_URL'],
        []
      );
    }
  }


  // Validate operational DATABASE_URL structure upfront if provided (before comparison or test-mode replacement)
  if (effectiveSource.DATABASE_URL) {
    const dbStructure = validatePostgresUrlStructure(effectiveSource.DATABASE_URL);
    if (!dbStructure.valid) {
      throw new EnvironmentValidationError(
        `Environment validation failed.\nInvalid environment variable(s): DATABASE_URL\n${dbStructure.error}\nConsult .env.example for required configuration. Secret values are redacted.`,
        [],
        ['DATABASE_URL']
      );
    }
  }

  if (isTest) {
    // Validate structural validity of TEST_DATABASE_URL before identity checks
    const testStructure = validatePostgresUrlStructure(effectiveSource.TEST_DATABASE_URL!);
    if (!testStructure.valid) {
      throw new EnvironmentValidationError(
        `Environment validation failed.\nInvalid environment variable(s): TEST_DATABASE_URL\n${testStructure.error}\nConsult .env.example for required configuration. Secret values are redacted.`,
        [],
        ['TEST_DATABASE_URL']
      );
    }

    const testIdentity = extractNormalizedDbIdentity(effectiveSource.TEST_DATABASE_URL!);
    const testDbName = testIdentity?.database;

    // Check 1: Ensure TEST_DATABASE_URL does not target operational/development database or match DATABASE_URL (R02, R09)
    if (
      testDbName === 'lawoffice_dev' ||
      testDbName === 'lawoffice_prod' ||
      (effectiveSource.DATABASE_URL &&
        areDatabaseIdentitiesEqual(effectiveSource.TEST_DATABASE_URL!, effectiveSource.DATABASE_URL))
    ) {
      throw new EnvironmentValidationError(
        `Environment validation failed.\nInvalid environment variable(s): TEST_DATABASE_URL\nTEST_DATABASE_URL must not target the operational/development database ('${testDbName || 'unknown'}').\nConsult .env.example for required configuration. Secret values are redacted.`,
        [],
        ['TEST_DATABASE_URL']
      );
    }

    // Check 2: Ensure test database name is a dedicated test database (ending in _test)
    if (!testDbName || !testDbName.endsWith('_test')) {
      throw new EnvironmentValidationError(
        `Environment validation failed.\nInvalid environment variable(s): TEST_DATABASE_URL\nTEST_DATABASE_URL must point to a dedicated test database (e.g. ending in _test, such as lawoffice_test), but received database '${testDbName || 'unknown'}'.\nConsult .env.example for required configuration. Secret values are redacted.`,
        [],
        ['TEST_DATABASE_URL']
      );
    }

    // In test mode, effective DATABASE_URL for all database connections is TEST_DATABASE_URL
    effectiveSource.DATABASE_URL = effectiveSource.TEST_DATABASE_URL!;
  }

  const result = baseEnvSchema.safeParse(effectiveSource);

  if (!result.success) {
    const missingKeySet = new Set<string>();
    const invalidKeySet = new Set<string>();

    for (const issue of result.error.issues) {
      const key = issue.path.join('.');
      if (effectiveSource[key] === undefined) {
        missingKeySet.add(key);
      } else {
        invalidKeySet.add(key);
      }
    }

    const missingKeys = Array.from(missingKeySet);
    const invalidKeys = Array.from(invalidKeySet);

    const errorDetails: string[] = [];
    if (missingKeys.length > 0) {
      errorDetails.push(`Missing required environment variable(s): ${missingKeys.join(', ')}`);
    }
    if (invalidKeys.length > 0) {
      errorDetails.push(`Invalid environment variable(s): ${invalidKeys.join(', ')}`);
    }
    for (const issue of result.error.issues) {
      if (issue.message && !issue.message.startsWith('Invalid input') && issue.message !== 'Required') {
        errorDetails.push(issue.message);
      }
    }

    const message = [
      'Environment validation failed.',
      ...errorDetails,
      'Consult .env.example for required configuration. Secret values are redacted.',
    ].join('\n');

    throw new EnvironmentValidationError(message, missingKeys, invalidKeys);
  }

  return result.data;
}

let cachedEnv: AppEnv | null = null;

/**
 * Retrieves the validated application environment.
 * Validates once and caches the result for process lifetime, or revalidates if reload is requested.
 */
export function getEnv(reload = false): AppEnv {
  if (!cachedEnv || reload) {
    cachedEnv = validateEnv(process.env);
  }
  return cachedEnv;
}

/**
 * Supported runtime-startup validation boundary.
 * Called at server bootstrap (or instrumentation) to ensure missing/invalid required configuration
 * fails fast with actionable sanitized error reporting.
 */
export function validateStartupEnv(): AppEnv {
  cachedEnv = validateEnv(process.env);
  return cachedEnv;
}

function isTruthyFlag(val: string | undefined): boolean {
  if (!val) return false;
  if (val.includes('\r') || val.includes('\n')) return true;
  const norm = val.trim().toLowerCase();
  if (!norm || norm === 'false' || norm === '0' || norm === 'no' || norm === 'off') return false;
  // Fail-closed: any non-empty unrecognized value disables worker dispatch safely.
  return true;
}

/**
 * Returns true when operational RESTORE_MODE (direct or forwarded from shell) is active.
 */
export function isRestoreModeEnvActive(
  envOverride: Record<string, string | undefined> = process.env
): boolean {
  const shellRestore = envOverride.LAWOFFICE_SHELL_RESTORE_MODE;
  const shellRestoreActive =
    shellRestore !== undefined &&
    shellRestore !== '__UNSET__' &&
    isTruthyFlag(shellRestore);
  return isTruthyFlag(envOverride.RESTORE_MODE) || shellRestoreActive;
}

/**
 * Returns true when operational RESTORE_MODE or REMINDER_DISPATCH_DISABLED is active.
 * In this mode, background reminder workers must not claim or dispatch any jobs.
 */
export function isWorkerDispatchDisabled(
  envOverride: Record<string, string | undefined> = process.env
): boolean {
  return (
    isRestoreModeEnvActive(envOverride) ||
    isTruthyFlag(envOverride.REMINDER_DISPATCH_DISABLED)
  );
}

export function parseTrustedProxyIps(raw?: string): string[] {
  if (!raw || raw.trim().length === 0) {
    return ['127.0.0.1', '::1'];
  }
  const { entries, hasInvalid } = parseTrustedProxyEntries(raw);
  if (hasInvalid) {
    throw new EnvironmentValidationError(
      'Environment validation failed.\nInvalid environment variable(s): TRUSTED_PROXY_IPS\nTRUSTED_PROXY_IPS must be a comma-separated list of valid IPv4/IPv6 addresses or CIDR blocks.\nConsult .env.example for required configuration. Secret values are redacted.',
      [],
      ['TRUSTED_PROXY_IPS']
    );
  }
  return entries;
}

export const CANONICAL_BACKUP_MARKER_FILENAME = 'backup-status.json';

/**
 * Resolves the backup status marker path from explicit marker path or LAWOFFICE_OPS_DIR.
 * Precedence:
 * 1) BACKUP_STATUS_MARKER_PATH (resolved)
 * 2) <LAWOFFICE_OPS_DIR>/backup-status.json (resolved)
 * 3) undefined (NOT_CONFIGURED)
 */
export function resolveBackupMarkerPath(
  env: {
    BACKUP_STATUS_MARKER_PATH?: string;
    LAWOFFICE_OPS_DIR?: string;
    [key: string]: unknown;
  } = process.env
): string | undefined {
  const explicit = env.BACKUP_STATUS_MARKER_PATH?.trim();
  if (explicit && explicit.length > 0) {
    if (explicit.includes('\0')) return explicit;
    return path.resolve(explicit);
  }
  const opsDir = env.LAWOFFICE_OPS_DIR?.trim();
  if (opsDir && opsDir.length > 0) {
    if (opsDir.includes('\0')) return opsDir;
    return path.join(path.resolve(opsDir), CANONICAL_BACKUP_MARKER_FILENAME);
  }
  return undefined;
}

/**
 * Sanitizes error messages before persistence or UI/log exposure.
 * Strips connection strings, credentials, bearer tokens, JWTs, hex/base64 blobs,
 * OS file paths, and truncates length so secrets or document bytes never leak.
 */
export function redactErrorMessage(error: unknown, maxLength = 300): string {
  const raw =
    error instanceof Error
      ? error.message || error.name
      : typeof error === 'string'
        ? error
        : 'Unexpected worker error';

  let sanitized = raw.replace(/[\r\n\t\u0000-\u001f\u007f]+/g, ' ').trim();
  sanitized = sanitized
    // Full URLs / PostgreSQL connection strings (may contain user:pass@host)
    .replace(/[a-zA-Z][a-zA-Z0-9+.-]{0,31}:\/\/\S+/g, '[REDACTED_URL]')
    // Basic user:pass@host fragments without protocol
    .replace(/[^\s/:@]{1,128}:[^\s/@]{1,128}@[^\s/:]{1,255}/g, '[REDACTED_CREDENTIALS]')
    // Windows (drive-letter or UNC) and POSIX system/app paths
    .replace(/(?:\b[A-Za-z]:[/\\]|\\\\)[^\s"'`<>|*?]+/g, '[REDACTED_PATH]')
    .replace(
      /(?:^|(?<=[\s"'(=:,]))\/(?:var|home|srv|app|tmp|opt|etc|root|Users|mnt|data|usr|run)(?:\/[^\s"'`<>|*),;\]}/]+)+\/?/g,
      '[REDACTED_PATH]'
    )
    // Bearer / Basic / JWT tokens
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [REDACTED_TOKEN]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]')
    // Key-value / JSON secret assignments
    .replace(
      /("?\b(?:password|passwd|secret|token|api[_-]?key|encryption[_-]?key|auth[_-]?tag|ciphertext|cookie|session[_-]?id)\b"?\s*[=:]\s*)("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;}\]]+)/gi,
      '$1[REDACTED]'
    )
    // Long hex, 256-bit base64 keys, or raw base64 blobs (keys, encrypted bytes, raw file payloads)
    .replace(/\b[0-9a-fA-F]{32,}\b/g, '[REDACTED_HEX]')
    .replace(/(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{43}=?(?=\s|$|["',;}\]])/g, '[REDACTED_KEY]')
    .replace(/[A-Za-z0-9+/=_-]{48,}/g, '[REDACTED_BLOB]');

  if (!sanitized) {
    sanitized = 'Unexpected error';
  }
  if (sanitized.length > maxLength) {
    return `${sanitized.slice(0, Math.max(0, maxLength - 3))}...`;
  }
  return sanitized;
}
