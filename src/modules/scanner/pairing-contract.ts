import crypto from 'node:crypto';

export const DEFAULT_EPHEMERAL_GRANT_TTL_MS = 5 * 60 * 1000;
export const MAX_EPHEMERAL_GRANT_TTL_MS = 15 * 60 * 1000;
export const EPHEMERAL_GRANT_HKDF_INFO = 'diwan:scanner:ephemeral-grant:v1';

export const SCANNER_HELPER_BRIDGE_POLICY = {
  allowedBindHost: '127.0.0.1',
  allowOpenLanListener: false,
  allowWildcardCors: false,
  allowDiwanSessionCookie: false,
  requireSameOriginHttpsBridge: true,
  provisionalWinHelperArch: 'win-x86',
  provisionalWinHelperRuntime:
    'Windows x86 user-level C# (.NET Framework 4.x) TWAIN 1.9 worker (verified on dev PC)',
} as const;

export type ScannerPairingStatus = 'PENDING' | 'ACTIVE' | 'REVOKED' | 'EXPIRED';

export interface ScannerPairingRecord {
  pairingId: string;
  actorId: string;
  displayName: string;
  deviceModel: string;
  transport: 'LAN_UNVERIFIED' | 'TWAIN_32_UNVERIFIED' | 'TWAIN_32_VERIFIED';
  status: ScannerPairingStatus;
  secretSaltHex: string;
  secretHashHex: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
}

export interface ScannerEphemeralGrantPayload {
  version: 1;
  grantId: string;
  pairingId: string;
  jobId: string;
  actorId: string;
  sessionId: string;
  matterId: string;
  proceedingId: string | null;
  origin: string;
  issuedAtMs: number;
  expiresAtMs: number;
}

export interface ScannerHelperBridgeContract {
  claimJobPath: string;
  uploadPagePath: string;
  completeJobPath: string;
  failJobPath: string;
  authorizationHeaderScheme: 'Bearer';
  allowsSessionCookie: false;
  connectSrcRequirement: "'self'";
  policy: typeof SCANNER_HELPER_BRIDGE_POLICY;
}

export interface MintEphemeralScanGrantInput {
  pairingId: string;
  jobId: string;
  actorId: string;
  sessionId: string;
  matterId: string;
  proceedingId: string | null;
  origin: string;
  ttlMs?: number;
  secret?: string;
  nowMs?: number;
}

export interface MintedEphemeralScanGrant {
  token: string;
  grantId: string;
  expiresAt: string;
}

export interface VerifyEphemeralScanGrantExpected {
  pairingId?: string;
  jobId: string;
  actorId: string;
  sessionId: string;
  matterId: string;
  proceedingId: string | null;
  origin: string;
  secret?: string;
  nowMs?: number;
}

export type VerifyEphemeralScanGrantResult =
  | { valid: true; payload: ScannerEphemeralGrantPayload }
  | { valid: false; reason: string };

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const HEX_RE = /^[0-9a-fA-F]+$/;
const MIN_SECRET_BYTES = 32;
const MIN_PAIRING_CODE_LENGTH = 6;
const PAIRING_SALT_BYTES = 16;
const PAIRING_HASH_BYTES = 32;

function readRuntimeEnv(key: string): string | undefined {
  const env = process.env as Record<string, string | undefined>;
  return env[key];
}

function deriveGrantKey(secretOverride?: string): Buffer {
  const rawSecret = secretOverride ?? readRuntimeEnv('BETTER_AUTH_SECRET') ?? '';
  const trimmed = rawSecret.trim();
  if (Buffer.byteLength(trimmed, 'utf8') < MIN_SECRET_BYTES) {
    throw new Error('Scanner ephemeral grant secret is missing or shorter than 32 bytes.');
  }
  const derived = crypto.hkdfSync(
    'sha256',
    Buffer.from(trimmed, 'utf8'),
    Buffer.alloc(0),
    Buffer.from(EPHEMERAL_GRANT_HKDF_INFO, 'utf8'),
    32
  );
  return Buffer.from(derived);
}

function normalizeExactOrigin(rawOrigin: string): string | null {
  if (typeof rawOrigin !== 'string' || !rawOrigin) {
    return null;
  }
  try {
    const parsed = new URL(rawOrigin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    if (rawOrigin !== parsed.origin) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function assertNonEmptyField(value: string, fieldName: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`Scanner ephemeral grant field "${fieldName}" must be a non-empty string.`);
  }
  return value.trim();
}

function signEncodedPayload(encodedPayload: string, key: Buffer): Buffer {
  return crypto.createHmac('sha256', key).update(`v1.${encodedPayload}`, 'ascii').digest();
}

function isValidGrantPayload(value: unknown): value is ScannerEphemeralGrantPayload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  const nonEmptyString = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
  return (
    record.version === 1 &&
    nonEmptyString(record.grantId) &&
    nonEmptyString(record.pairingId) &&
    nonEmptyString(record.jobId) &&
    nonEmptyString(record.actorId) &&
    nonEmptyString(record.sessionId) &&
    nonEmptyString(record.matterId) &&
    (record.proceedingId === null || nonEmptyString(record.proceedingId)) &&
    nonEmptyString(record.origin) &&
    typeof record.issuedAtMs === 'number' &&
    Number.isFinite(record.issuedAtMs) &&
    typeof record.expiresAtMs === 'number' &&
    Number.isFinite(record.expiresAtMs)
  );
}

/**
 * Mints a short-lived, domain-separated HMAC-SHA256 scan grant bound strictly
 * to one job, actor, session, matter, optional proceeding, pairing, and origin.
 * Never carries or substitutes for Diwan session cookies.
 */
export function mintEphemeralScanGrant(
  input: MintEphemeralScanGrantInput
): MintedEphemeralScanGrant {
  const key = deriveGrantKey(input.secret);
  const ttlMs = input.ttlMs ?? DEFAULT_EPHEMERAL_GRANT_TTL_MS;
  if (!Number.isInteger(ttlMs) || ttlMs <= 0 || ttlMs > MAX_EPHEMERAL_GRANT_TTL_MS) {
    throw new Error(
      `Scanner ephemeral grant ttlMs must be an integer between 1 and ${MAX_EPHEMERAL_GRANT_TTL_MS}.`
    );
  }

  const normalizedOrigin = normalizeExactOrigin(input.origin);
  if (!normalizedOrigin) {
    throw new Error(
      'Scanner ephemeral grant origin must be an exact http(s) origin without path or trailing slash.'
    );
  }

  if (
    input.proceedingId !== null &&
    (typeof input.proceedingId !== 'string' || input.proceedingId.trim().length === 0)
  ) {
    throw new Error('Scanner ephemeral grant proceedingId must be a non-empty string or null.');
  }

  const nowMs = input.nowMs ?? Date.now();
  if (!Number.isFinite(nowMs)) {
    throw new Error('Scanner ephemeral grant nowMs must be finite.');
  }

  const grantId = crypto.randomUUID();
  const expiresAtMs = nowMs + ttlMs;
  const payload: ScannerEphemeralGrantPayload = {
    version: 1,
    grantId,
    pairingId: assertNonEmptyField(input.pairingId, 'pairingId'),
    jobId: assertNonEmptyField(input.jobId, 'jobId'),
    actorId: assertNonEmptyField(input.actorId, 'actorId'),
    sessionId: assertNonEmptyField(input.sessionId, 'sessionId'),
    matterId: assertNonEmptyField(input.matterId, 'matterId'),
    proceedingId: input.proceedingId === null ? null : input.proceedingId.trim(),
    origin: normalizedOrigin,
    issuedAtMs: nowMs,
    expiresAtMs,
  };

  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = signEncodedPayload(encodedPayload, key).toString('base64url');

  return {
    token: `v1.${encodedPayload}.${signature}`,
    grantId,
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

/**
 * Verifies an ephemeral scan grant in constant time and enforces exact expiry
 * and scope binding. Always fails closed without throwing on untrusted tokens.
 */
export function verifyEphemeralScanGrant(
  token: string,
  expected: VerifyEphemeralScanGrantExpected
): VerifyEphemeralScanGrantResult {
  let key: Buffer;
  try {
    key = deriveGrantKey(expected.secret);
  } catch {
    return { valid: false, reason: 'GRANT_SECRET_UNAVAILABLE' };
  }

  if (typeof token !== 'string' || token.length === 0) {
    return { valid: false, reason: 'MALFORMED_TOKEN' };
  }

  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') {
    return { valid: false, reason: 'MALFORMED_TOKEN' };
  }

  const encodedPayload = parts[1]!;
  const encodedSig = parts[2]!;
  if (
    !encodedPayload ||
    !encodedSig ||
    !BASE64URL_RE.test(encodedPayload) ||
    !BASE64URL_RE.test(encodedSig)
  ) {
    return { valid: false, reason: 'MALFORMED_TOKEN' };
  }

  const decodedPayloadBuf = Buffer.from(encodedPayload, 'base64url');
  const providedSig = Buffer.from(encodedSig, 'base64url');
  if (decodedPayloadBuf.toString('base64url') !== encodedPayload) {
    return { valid: false, reason: 'MALFORMED_TOKEN' };
  }
  if (providedSig.toString('base64url') !== encodedSig) {
    return { valid: false, reason: 'INVALID_SIGNATURE' };
  }

  const expectedSig = signEncodedPayload(encodedPayload, key);
  if (
    providedSig.byteLength !== expectedSig.byteLength ||
    !crypto.timingSafeEqual(providedSig, expectedSig)
  ) {
    return { valid: false, reason: 'INVALID_SIGNATURE' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(decodedPayloadBuf.toString('utf8'));
  } catch {
    return { valid: false, reason: 'INVALID_PAYLOAD' };
  }

  if (!isValidGrantPayload(parsed)) {
    return { valid: false, reason: 'INVALID_PAYLOAD' };
  }

  const nowMs = expected.nowMs ?? Date.now();
  if (!Number.isFinite(nowMs)) {
    return { valid: false, reason: 'INVALID_CLOCK' };
  }

  if (parsed.expiresAtMs <= parsed.issuedAtMs) {
    return { valid: false, reason: 'INVALID_TTL' };
  }
  if (parsed.expiresAtMs - parsed.issuedAtMs > MAX_EPHEMERAL_GRANT_TTL_MS) {
    return { valid: false, reason: 'INVALID_TTL' };
  }
  if (parsed.issuedAtMs > nowMs) {
    return { valid: false, reason: 'NOT_YET_VALID' };
  }
  if (nowMs >= parsed.expiresAtMs) {
    return { valid: false, reason: 'EXPIRED' };
  }

  const expectedOrigin = normalizeExactOrigin(expected.origin);
  if (!expectedOrigin || parsed.origin !== expectedOrigin) {
    return { valid: false, reason: 'ORIGIN_MISMATCH' };
  }
  if (expected.pairingId !== undefined && parsed.pairingId !== expected.pairingId) {
    return { valid: false, reason: 'PAIRING_MISMATCH' };
  }
  if (parsed.jobId !== expected.jobId) {
    return { valid: false, reason: 'JOB_MISMATCH' };
  }
  if (parsed.actorId !== expected.actorId) {
    return { valid: false, reason: 'ACTOR_MISMATCH' };
  }
  if (parsed.sessionId !== expected.sessionId) {
    return { valid: false, reason: 'SESSION_MISMATCH' };
  }
  if (parsed.matterId !== expected.matterId) {
    return { valid: false, reason: 'MATTER_MISMATCH' };
  }
  if (parsed.proceedingId !== expected.proceedingId) {
    return { valid: false, reason: 'PROCEEDING_MISMATCH' };
  }

  return { valid: true, payload: parsed };
}

/**
 * Generates a salted scrypt hash for a one-time scanner pairing code.
 */
export function generatePairingSecretHash(pairingCode: string): {
  saltHex: string;
  hashHex: string;
} {
  if (typeof pairingCode !== 'string') {
    throw new Error('Pairing code must be a string.');
  }
  const normalized = pairingCode.trim();
  if (normalized.length < MIN_PAIRING_CODE_LENGTH) {
    throw new Error(`Pairing code must be at least ${MIN_PAIRING_CODE_LENGTH} characters.`);
  }
  const salt = crypto.randomBytes(PAIRING_SALT_BYTES);
  const hash = crypto.scryptSync(normalized, salt, PAIRING_HASH_BYTES);
  return {
    saltHex: salt.toString('hex'),
    hashHex: hash.toString('hex'),
  };
}

/**
 * Verifies a scanner pairing code against a stored salted scrypt hash in constant time.
 */
export function verifyPairingCode(
  pairingCode: string,
  saltHex: string,
  expectedHashHex: string
): boolean {
  if (
    typeof pairingCode !== 'string' ||
    typeof saltHex !== 'string' ||
    typeof expectedHashHex !== 'string'
  ) {
    return false;
  }
  const normalized = pairingCode.trim();
  if (normalized.length < MIN_PAIRING_CODE_LENGTH) {
    return false;
  }
  if (
    saltHex.length < PAIRING_SALT_BYTES * 2 ||
    saltHex.length % 2 !== 0 ||
    !HEX_RE.test(saltHex) ||
    expectedHashHex.length !== PAIRING_HASH_BYTES * 2 ||
    !HEX_RE.test(expectedHashHex)
  ) {
    return false;
  }

  try {
    const salt = Buffer.from(saltHex, 'hex');
    const expectedBuf = Buffer.from(expectedHashHex, 'hex');
    const computed = crypto.scryptSync(normalized, salt, expectedBuf.byteLength);
    if (computed.byteLength !== expectedBuf.byteLength) {
      return false;
    }
    return crypto.timingSafeEqual(computed, expectedBuf);
  } catch {
    return false;
  }
}