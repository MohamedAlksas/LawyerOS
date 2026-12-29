import crypto from 'node:crypto';
import {
  ScannerAdapterError,
  type ScannerColorMode,
  type ScannerFaultCode,
  type ScannerPaperSize,
  type ScannerSource,
} from './types';

export const REMOTE_HELPER_PROTOCOL_VERSION = 1;
export const REMOTE_HELPER_PROTOCOL_HEADER = 'x-diwan-helper-protocol';
export const REMOTE_HELPER_HEARTBEAT_TTL_MS = 35_000;
export const REMOTE_PAIRING_CHALLENGE_TTL_MS = 5 * 60 * 1000;
export const REMOTE_PAIRING_MAX_ATTEMPTS = 5;
export const REMOTE_PAIRING_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
export const REMOTE_PAIRING_RATE_LIMIT_MAX = 5;
export const REMOTE_BATCH_LEASE_TTL_MS = 90_000;
export const REMOTE_BATCH_MAX_TOTAL_MS = 180_000;
export const REMOTE_BATCH_LARGE_ADF_MIN_PAGES = 11;
export const REMOTE_BATCH_LARGE_ADF_PER_PAGE_MS = 18_000;
export const REMOTE_BATCH_LARGE_ADF_MAX_TOTAL_MS = 480_000;

export function computeRemoteBatchMaxTotalMs(
  source: ScannerSource,
  maxPages: number
): number {
  if (
    source !== 'ADF' ||
    !Number.isInteger(maxPages) ||
    maxPages < REMOTE_BATCH_LARGE_ADF_MIN_PAGES
  ) {
    return REMOTE_BATCH_MAX_TOTAL_MS;
  }
  const scaled = maxPages * REMOTE_BATCH_LARGE_ADF_PER_PAGE_MS;
  return Math.min(
    REMOTE_BATCH_LARGE_ADF_MAX_TOTAL_MS,
    Math.max(REMOTE_BATCH_MAX_TOTAL_MS, scaled)
  );
}
export const REMOTE_POLL_INTERVAL_IDLE_MS = 5_000;
export const REMOTE_POLL_INTERVAL_ACTIVE_MS = 1_500;
export const REMOTE_POLL_BACKOFF_MAX_MS = 30_000;
export const REMOTE_DEVICE_TOKEN_PREFIX = 'dwh1';
export const REMOTE_MAX_DECODED_PIXELS_BYTES = 64 * 1024 * 1024;
export const REMOTE_MAX_IMAGE_DIMENSION = 16_384;

const REMOTE_DEVICE_HKDF_INFO = 'diwan:scanner:remote-device:v1';
const REMOTE_PAIR_LOOKUP_HKDF_INFO = 'diwan:scanner:pair-lookup:v1';
const UNAMBIGUOUS_BASE32 = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const PAIRING_CODE_NORM_RE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{12}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOKEN_SECRET_B64U_RE = /^[A-Za-z0-9_-]{43}$/;
const HEX_RE = /^[0-9a-fA-F]+$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const MIN_SECRET_BYTES = 32;
const DEVICE_SECRET_BYTES = 32;
const DEVICE_SALT_BYTES = 16;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_ALLOWED_COLOR_TYPES = new Set([0, 2, 3, 4, 6]);

function readRuntimeEnv(key: string): string | undefined {
  const env = process.env as Record<string, string | undefined>;
  return env[key];
}

function randomBase32Chars(count: number): string {
  // 256 is divisible by 32, so (byte & 31) has zero modulo bias.
  const bytes = crypto.randomBytes(count);
  let out = '';
  for (let i = 0; i < count; i++) {
    out += UNAMBIGUOUS_BASE32[bytes[i]! & 31]!;
  }
  return out;
}

function deriveDomainKey(info: string, secretOverride?: string): Buffer {
  const rawSecret = secretOverride ?? readRuntimeEnv('BETTER_AUTH_SECRET') ?? '';
  const trimmed = rawSecret.trim();
  if (Buffer.byteLength(trimmed, 'utf8') < MIN_SECRET_BYTES) {
    throw new Error('Remote helper secret is missing or shorter than 32 bytes.');
  }
  const derived = crypto.hkdfSync(
    'sha256',
    Buffer.from(trimmed, 'utf8'),
    Buffer.alloc(0),
    Buffer.from(info, 'utf8'),
    32
  );
  return Buffer.from(derived);
}

function deriveRemoteDeviceKey(secretOverride?: string): Buffer {
  return deriveDomainKey(REMOTE_DEVICE_HKDF_INFO, secretOverride);
}

/**
 * Computes a deterministic domain-separated lookup tag for a pairing code so
 * challenges can be indexed without storing plaintext codes or using raw hashes.
 */
export function computeRemotePairingLookupTag(
  normalizedCode: string,
  secretOverride?: string
): string {
  const canonical = normalizeRemotePairingCode(normalizedCode);
  if (!canonical) {
    throw new Error(
      'Remote pairing code must normalize to 12 valid unambiguous Base32 characters.'
    );
  }
  const key = deriveDomainKey(REMOTE_PAIR_LOOKUP_HKDF_INFO, secretOverride);
  return crypto.createHmac('sha256', key).update(canonical, 'utf8').digest('hex');
}

function computeDeviceVerifier(key: Buffer, salt: Buffer, secret: Buffer): Buffer {
  return crypto.createHmac('sha256', key).update(Buffer.concat([salt, secret])).digest();
}

export function generateRemotePairingCode(): string {
  const chars = randomBase32Chars(12);
  return `${chars.slice(0, 4)}-${chars.slice(4, 8)}-${chars.slice(8, 12)}`;
}

export function normalizeRemotePairingCode(raw: string): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const normalized = raw.replace(/[\s-]+/g, '').toUpperCase();
  if (!PAIRING_CODE_NORM_RE.test(normalized)) {
    return null;
  }
  return normalized;
}

export function generateConfirmationCode(): string {
  const chars = randomBase32Chars(6);
  return `${chars.slice(0, 3)}-${chars.slice(3, 6)}`;
}

export interface MintedRemoteDeviceToken {
  token: string;
  saltHex: string;
  verifierHex: string;
}

export function mintRemoteDeviceToken(
  deviceId: string,
  secretOverride?: string
): MintedRemoteDeviceToken {
  if (typeof deviceId !== 'string' || !UUID_RE.test(deviceId.trim())) {
    throw new Error('Remote helper deviceId must be a valid UUID.');
  }
  const normalizedDeviceId = deviceId.trim().toLowerCase();
  const key = deriveRemoteDeviceKey(secretOverride);
  const secret = crypto.randomBytes(DEVICE_SECRET_BYTES);
  const salt = crypto.randomBytes(DEVICE_SALT_BYTES);
  const verifier = computeDeviceVerifier(key, salt, secret);

  return {
    token: `${REMOTE_DEVICE_TOKEN_PREFIX}.${normalizedDeviceId}.${secret.toString('base64url')}`,
    saltHex: salt.toString('hex'),
    verifierHex: verifier.toString('hex'),
  };
}

export interface ParsedRemoteDeviceToken {
  deviceId: string;
  secret: Buffer;
}

export function parseRemoteDeviceToken(token: string): ParsedRemoteDeviceToken | null {
  if (typeof token !== 'string' || token.length === 0) {
    return null;
  }
  const parts = token.split('.');
  if (parts.length !== 3 || parts[0] !== REMOTE_DEVICE_TOKEN_PREFIX) {
    return null;
  }
  const deviceIdPart = parts[1]!;
  const secretPart = parts[2]!;
  if (!UUID_RE.test(deviceIdPart) || !TOKEN_SECRET_B64U_RE.test(secretPart)) {
    return null;
  }
  const secretBuf = Buffer.from(secretPart, 'base64url');
  if (secretBuf.byteLength !== DEVICE_SECRET_BYTES || secretBuf.toString('base64url') !== secretPart) {
    return null;
  }
  return {
    deviceId: deviceIdPart.toLowerCase(),
    secret: secretBuf,
  };
}

export function verifyRemoteDeviceToken(
  token: string,
  expectedDeviceId: string,
  saltHex: string,
  expectedVerifierHex: string,
  secretOverride?: string
): boolean {
  try {
    if (
      typeof expectedDeviceId !== 'string' ||
      !UUID_RE.test(expectedDeviceId.trim()) ||
      typeof saltHex !== 'string' ||
      saltHex.length < DEVICE_SALT_BYTES * 2 ||
      saltHex.length % 2 !== 0 ||
      !HEX_RE.test(saltHex) ||
      typeof expectedVerifierHex !== 'string' ||
      !SHA256_HEX_RE.test(expectedVerifierHex)
    ) {
      return false;
    }

    const parsed = parseRemoteDeviceToken(token);
    if (!parsed || parsed.deviceId !== expectedDeviceId.trim().toLowerCase()) {
      return false;
    }

    const key = deriveRemoteDeviceKey(secretOverride);
    const salt = Buffer.from(saltHex, 'hex');
    const computed = computeDeviceVerifier(key, salt, parsed.secret);
    const expected = Buffer.from(expectedVerifierHex, 'hex');
    return (
      computed.byteLength === expected.byteLength && crypto.timingSafeEqual(computed, expected)
    );
  } catch {
    return false;
  }
}

export function validateRemoteBridgeOrigin(
  rawOrigin: string,
  isRelease: boolean
): string | null {
  if (typeof rawOrigin !== 'string' || rawOrigin.length === 0 || rawOrigin.trim() !== rawOrigin) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawOrigin);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password || rawOrigin !== parsed.origin) {
    return null;
  }
  if (parsed.protocol === 'https:') {
    return parsed.origin;
  }
  if (
    !isRelease &&
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
  ) {
    return parsed.origin;
  }
  return null;
}

function isJpegSof(marker: number): boolean {
  return (
    (marker >= 0xc0 && marker <= 0xc3) ||
    (marker >= 0xc5 && marker <= 0xc7) ||
    (marker >= 0xc9 && marker <= 0xcb) ||
    (marker >= 0xcd && marker <= 0xcf)
  );
}

export interface InspectedImageDimensions {
  widthPx: number;
  heightPx: number;
}

function assertImageDimensionsAndBudget(widthPx: number, heightPx: number): InspectedImageDimensions {
  if (
    !Number.isInteger(widthPx) ||
    !Number.isInteger(heightPx) ||
    widthPx <= 0 ||
    heightPx <= 0 ||
    widthPx > REMOTE_MAX_IMAGE_DIMENSION ||
    heightPx > REMOTE_MAX_IMAGE_DIMENSION
  ) {
    throw new ScannerAdapterError(
      'CORRUPT_PAGE_BYTES',
      `أبعاد الصورة المرسلة غير صالحة أو تتجاوز الحد المسموح به (${REMOTE_MAX_IMAGE_DIMENSION} بكسل).`,
      false
    );
  }
  if (widthPx * heightPx * 4 > REMOTE_MAX_DECODED_PIXELS_BYTES) {
    throw new ScannerAdapterError(
      'OVERSIZED_PAGE',
      'المساحة النقطية المفكوكة للصورة تتجاوز الحد الأمني المسموح به (64 ميجابايت).',
      false
    );
  }
  return { widthPx, heightPx };
}

/**
 * Validates PNG IHDR or JPEG SOF headers, enforces 8-bit (or 1-bit grayscale) non-interlaced
 * compatibility with pdf-assembler, and bounds decoded RGBA pixel footprint to <= 64 MiB.
 */
export function inspectImageDimensionsAndPixelBudget(
  bytes: Buffer,
  detectedMime: 'image/png' | 'image/jpeg'
): InspectedImageDimensions {
  if (!Buffer.isBuffer(bytes)) {
    throw new ScannerAdapterError('CORRUPT_PAGE_BYTES', 'بيانات الصورة غير صالحة.', false);
  }

  if (detectedMime === 'image/png') {
    if (bytes.byteLength < 33 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
      throw new ScannerAdapterError('CORRUPT_PAGE_BYTES', 'توقيع صورة PNG غير صالح.', false);
    }
    const ihdrLen = bytes.readUInt32BE(8);
    const ihdrType = bytes.subarray(12, 16).toString('ascii');
    if (ihdrType !== 'IHDR' || ihdrLen !== 13) {
      throw new ScannerAdapterError('CORRUPT_PAGE_BYTES', 'ترويسة IHDR لصورة PNG غير صالحة.', false);
    }
    const widthPx = bytes.readUInt32BE(16);
    const heightPx = bytes.readUInt32BE(20);
    const bitDepth = bytes[24]!;
    const colorType = bytes[25]!;
    const compression = bytes[26]!;
    const filter = bytes[27]!;
    const interlace = bytes[28]!;
    const isSupportedPngFormat =
      (bitDepth === 8 && PNG_ALLOWED_COLOR_TYPES.has(colorType)) ||
      (bitDepth === 1 && colorType === 0);
    if (!isSupportedPngFormat || compression !== 0 || filter !== 0 || interlace !== 0) {
      throw new ScannerAdapterError(
        'CORRUPT_PAGE_BYTES',
        'صيغة PNG الداخلية غير مدعومة (المطلوب 8 بت أو 1 بت أحادي اللون غير متداخل).',
        false
      );
    }
    return assertImageDimensionsAndBudget(widthPx, heightPx);
  }

  if (detectedMime === 'image/jpeg') {
    if (bytes.byteLength < 8 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
      throw new ScannerAdapterError('CORRUPT_PAGE_BYTES', 'توقيع صورة JPEG غير صالح.', false);
    }
    let pos = 2;
    while (pos < bytes.byteLength) {
      if (bytes[pos] !== 0xff) {
        break;
      }
      while (pos < bytes.byteLength && bytes[pos] === 0xff) {
        pos++;
      }
      if (pos >= bytes.byteLength) {
        break;
      }
      const marker = bytes[pos++];
      if (marker === 0xd9 || marker === 0xda) {
        break;
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        continue;
      }
      if (pos + 2 > bytes.byteLength) {
        break;
      }
      const segLen = bytes.readUInt16BE(pos);
      if (segLen < 2 || pos + segLen > bytes.byteLength) {
        break;
      }
      if (isJpegSof(marker)) {
        if (segLen < 8) {
          throw new ScannerAdapterError('CORRUPT_PAGE_BYTES', 'ترويسة SOF لصورة JPEG غير صالحة.', false);
        }
        const precision = bytes[pos + 2]!;
        const heightPx = bytes.readUInt16BE(pos + 3);
        const widthPx = bytes.readUInt16BE(pos + 5);
        const components = bytes[pos + 7]!;
        if (precision !== 8 || (components !== 1 && components !== 3)) {
          throw new ScannerAdapterError(
            'CORRUPT_PAGE_BYTES',
            'عمق ألوان أو قنوات صورة JPEG غير مدعومة (المطلوب 8 بت Gray/RGB).',
            false
          );
        }
        return assertImageDimensionsAndBudget(widthPx, heightPx);
      }
      pos += segLen;
    }
    throw new ScannerAdapterError('CORRUPT_PAGE_BYTES', 'تعذر قراءة أبعاد صورة JPEG.', false);
  }

  throw new ScannerAdapterError('CORRUPT_PAGE_BYTES', 'نوع الصورة غير مدعوم.', false);
}

// --- Protocol v1 HTTP Contracts (zero matter/proceeding/client/path fields) ---

export type RemoteBatchJobState =
  | 'OPEN'
  | 'QUEUED_FOR_HELPER'
  | 'AWAITING_LOCAL_CONSENT'
  | 'CAPTURING'
  | 'READY_FOR_REVIEW'
  | 'FINALIZING'
  | 'FINALIZED'
  | 'INTERRUPTED'
  | 'CANCELLED'
  | 'EXPIRED';

export interface RemoteHelperClaimChallengeRequest {
  pairingCode: string;
  deviceLabel: string;
  helperVersion: string;
  protocolVersion: typeof REMOTE_HELPER_PROTOCOL_VERSION;
  workerSha256?: string | null;
}

export interface RemoteHelperClaimChallengeResponse {
  challengeId: string;
  claimSecret: string;
  confirmationCode: string;
  expiresAt: string;
}

export interface RemoteHelperCompletePairingRequest {
  challengeId: string;
  claimSecret: string;
}

export interface RemoteHelperCompletePairingResponse {
  deviceId: string;
  deviceToken: string;
  origin: string;
  deviceLabel: string;
}

export interface RemoteHelperHeartbeatRequest {
  helperVersion: string;
  protocolVersion: typeof REMOTE_HELPER_PROTOCOL_VERSION;
  scannerOnline: boolean;
  driverAvailable: boolean;
  supportsDuplex: false;
  maxAdfSheets: number;
  workerSha256?: string | null;
}

export interface RemoteHelperHeartbeatResponse {
  serverTime: string;
  activeBatchId: string | null;
  rotateRecommended: boolean;
}

export interface RemoteHelperRotateResponse {
  deviceId: string;
  deviceToken: string;
}

export interface RemoteHelperJobClaimRequest {
  helperVersion: string;
  protocolVersion: typeof REMOTE_HELPER_PROTOCOL_VERSION;
  scannerOnline: boolean;
  driverAvailable: boolean;
}

/**
 * Intentionally excludes matterId, proceedingId, title, party/client names, and filesystem paths.
 */
export interface RemoteHelperClaimedBatchDTO {
  jobId: string;
  batchId: string;
  leaseId: string;
  leaseExpiresAt: string;
  source: ScannerSource;
  colorMode: ScannerColorMode;
  dpi: number;
  paperSize: ScannerPaperSize;
  duplex: false;
  maxPages: number;
  remainingByteBudget?: number;
  consentSummaryAr: string;
}

export type RemoteHelperProgressEvent =
  | 'CONSENT_GRANTED'
  | 'CONSENT_DENIED'
  | 'PROGRESS'
  | 'FAILED'
  | 'COMPLETED';

export interface RemoteHelperProgressRequest {
  batchId: string;
  leaseId: string;
  event: RemoteHelperProgressEvent;
  capturedCount: number;
  expectedCount: number;
  faultCode?: ScannerFaultCode | null;
  messageAr?: string | null;
}

export interface RemoteHelperPageUploadHeaders {
  'content-type': 'image/png' | 'image/jpeg';
  'x-diwan-helper-protocol': string;
  'x-diwan-lease-id': string;
  'x-diwan-batch-id': string;
  'x-diwan-page-seq': string;
  'x-diwan-idempotency-key': string;
  'x-diwan-page-sha256': string;
}

export interface RemoteHelperPageUploadResponse {
  pageId: string;
  duplicate: boolean;
}