import crypto from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import { getPrismaClient } from '@/lib/auth';
import { recordAuditEvent } from '@/lib/audit';
import { getEnv, isRestoreModeEnvActive, redactErrorMessage } from '@/lib/env';
import { assertAuthorized } from '@/modules/identity/authorize';
import type { Actor, Permission } from '@/modules/identity/types';
import {
  assertWritesAllowed,
  assertWritesAllowedInTx,
  isBackupWriteGateActive,
} from '@/modules/operations/backup-gate';
import {
  REMOTE_BATCH_LEASE_TTL_MS,
  REMOTE_BATCH_MAX_TOTAL_MS,
  REMOTE_HELPER_HEARTBEAT_TTL_MS,
  REMOTE_HELPER_PROTOCOL_VERSION,
  REMOTE_PAIRING_CHALLENGE_TTL_MS,
  REMOTE_PAIRING_MAX_ATTEMPTS,
  REMOTE_PAIRING_RATE_LIMIT_MAX,
  REMOTE_PAIRING_RATE_LIMIT_WINDOW_MS,
  RICOH_SP3500SF_MAX_ADF_SHEETS,
  ScannerAdapterError,
  computeRemotePairingLookupTag,
  estimatePdfAssemblyOverheadBytes,
  generateConfirmationCode,
  generatePairingSecretHash,
  generateRemotePairingCode,
  inspectImageDimensionsAndPixelBudget,
  mintRemoteDeviceToken,
  normalizeRemotePairingCode,
  parseRemoteDeviceToken,
  resolveScannerRuntimePolicy,
  verifyPairingCode,
  verifyRemoteDeviceToken,
  type RemoteHelperClaimedBatchDTO,
  type RemoteHelperProgressEvent,
  type ScannerFaultCode,
} from '@/modules/scanner';
import { computeRemoteBatchMaxTotalMs } from '@/modules/scanner/remote-bridge-contract';
import { detectDocumentMimeFromBytes } from './content-validator';
import { MAX_DOCUMENT_BYTES, UnauthorizedError } from './document-types';
import {
  checkAndConsumeRemoteRateLimit,
  deleteScannerPageFile,
  listRemoteChallengeIds,
  listRemoteDeviceIds,
  listScannerJobIds,
  readRemoteChallengeRecord,
  readRemoteDeviceRecord,
  readScannerJobRecord,
  withScannerFileLock,
  writeRemoteChallengeRecord,
  writeRemoteDeviceRecord,
  writeScannerJobRecord,
  writeScannerPageBytes,
  type ScannerStorageOptions,
  type StoredRemoteDeviceRecord,
  type StoredRemotePairingChallengeRecord,
  type StoredRemoteSubmittedPage,
  type StoredScannerJobRecord,
  type StoredScannerPageRecord,
} from './scanner-storage';
import {
  SCANNER_MAX_PAGES_PER_JOB,
  ScannerDisabledError,
  ScannerTransientStorageError,
  confirmRemotePairingChallengeSchema,
  createRemotePairingChallengeSchema,
  type ConfirmRemotePairingChallengeInput,
  type CreateRemotePairingChallengeInput,
  type ScannerPairingDTO,
  type ScannerPendingRemoteChallengeDTO,
  type ScannerRemoteDeviceSummaryDTO,
} from './scanner-types';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const IDEM_KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;
const PAIR_HANDOFF_HKDF_INFO = 'diwan:scanner:pair-handoff:v1';
const DEVICE_ROTATE_INTERVAL_MS = 30 * 24 * 60 * 60 * 1000;
const REMOTE_PAIRING_ORIGIN_RATE_LIMIT_MAX = 10;
const SPLIT_BATCH_GUIDANCE_AR =
  'حجم الصفحات يتجاوز الحد الأقصى المسموح به للمستند (25 ميجابايت). يرجى تقسيم الملف الكبير (مثل 20 صفحة) إلى دفعات أصغر (من 5 إلى 10 صفحات لكل مستند PDF).';

const ALLOWED_PROGRESS_EVENTS = new Set<RemoteHelperProgressEvent>([
  'CONSENT_GRANTED',
  'CONSENT_DENIED',
  'PROGRESS',
  'FAILED',
  'COMPLETED',
]);

const ALLOWED_FAULT_CODES = new Set<ScannerFaultCode>([
  'DEVICE_OFFLINE',
  'MISSING_DRIVER',
  'UNPAIRED_DEVICE',
  'PAPER_JAM',
  'DISCONNECT_DURING_TRANSFER',
  'MISSING_PAGE_DROP',
  'OVERSIZED_PAGE',
  'CORRUPT_PAGE_BYTES',
  'UNSUPPORTED_CAPABILITY',
  'CANCELLED',
  'UNSUPPORTED_BROWSER',
]);

export class ScannerRemoteHttpError extends Error {
  public readonly statusCode: number;
  public readonly code: string;
  public readonly retryAfterSeconds?: number;
  public readonly faultCode?: ScannerFaultCode;
  public readonly retryable?: boolean;

  constructor(
    statusCode: number,
    code: string,
    message: string,
    extra?: {
      retryAfterSeconds?: number;
      faultCode?: ScannerFaultCode;
      retryable?: boolean;
    }
  ) {
    super(message);
    this.name = 'ScannerRemoteHttpError';
    this.statusCode = statusCode;
    this.code = code;
    this.retryAfterSeconds = extra?.retryAfterSeconds;
    this.faultCode = extra?.faultCode;
    this.retryable = extra?.retryable;
  }
}

export interface RemoteServiceOptions {
  storageRoot?: string;
  db?: PrismaClient;
  now?: Date;
  origin?: string | null;
  nodeEnvOverride?: string;
  adapterModeOverride?: string;
  env?: Record<string, string | undefined>;
}

function getDb(options?: { db?: PrismaClient }): PrismaClient {
  return options?.db ?? getPrismaClient();
}

function getNow(options?: { now?: Date }): Date {
  return options?.now ?? new Date();
}

function assertActorAuthorized(actor: Actor | null | undefined, permission: Permission): Actor {
  if (!actor || !actor.id || !actor.role || !actor.sessionId) {
    throw new UnauthorizedError('يجب تسجيل الدخول للوصول إلى ربط برنامج المسح.');
  }
  assertAuthorized(actor, permission);
  return actor;
}

function assertRemoteOrigin(origin: string | null | undefined): string {
  if (!origin || typeof origin !== 'string') {
    throw new ScannerRemoteHttpError(403, 'FORBIDDEN', 'مصدر الطلب غير موثوق أو مفقود.');
  }
  try {
    const parsed = new URL(origin);
    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      origin !== parsed.origin
    ) {
      throw new Error('invalid origin');
    }
    return parsed.origin;
  } catch {
    throw new ScannerRemoteHttpError(403, 'FORBIDDEN', 'مصدر الطلب غير صالح.');
  }
}

export function assertRemoteHelperPolicyEnabled(options?: RemoteServiceOptions): void {
  const policy = resolveScannerRuntimePolicy({
    env: options?.env,
    nodeEnvOverride: options?.nodeEnvOverride,
    adapterModeOverride: options?.adapterModeOverride,
  });
  if (!policy.enabled || policy.mode !== 'remote_windows_helper' || policy.isSyntheticSimulator) {
    throw new ScannerDisabledError(policy.messageAr, policy.reasonCode);
  }
}

function assertNotRestoreMode(): void {
  if (isRestoreModeEnvActive()) {
    throw new ScannerRemoteHttpError(
      503,
      'RESTORE_MODE_ACTIVE',
      'العملية موقوفة مؤقتاً أثناء تفعيل وضع الاستعادة (RESTORE_MODE).'
    );
  }
}

async function assertRemoteHelperWritesAllowed(db: PrismaClient, now: Date): Promise<void> {
  assertNotRestoreMode();
  let active = true;
  try {
    active = await isBackupWriteGateActive(db, now);
  } catch {
    throw new ScannerRemoteHttpError(
      503,
      'MAINTENANCE_WRITE_BLOCKED',
      'تعذر التحقق من حالة نافذة الصيانة؛ تم إيقاف العملية احترازياً.'
    );
  }
  if (active) {
    throw new ScannerRemoteHttpError(
      503,
      'MAINTENANCE_WRITE_BLOCKED',
      'النظام في نافذة صيانة لأخذ نسخة احتياطية؛ يرجى إعادة المحاولة بعد لحظات.'
    );
  }
}

function readHandoffEncryptionKey(secretOverride?: string): Buffer {
  let rawSecret = secretOverride;
  if (!rawSecret) {
    try {
      rawSecret = getEnv().BETTER_AUTH_SECRET;
    } catch {
      rawSecret = (process.env.BETTER_AUTH_SECRET ?? '').trim();
    }
  }
  const trimmed = (rawSecret ?? '').trim();
  if (Buffer.byteLength(trimmed, 'utf8') < 32) {
    throw new ScannerRemoteHttpError(
      503,
      'PAIRING_CRYPTO_UNAVAILABLE',
      'مفتاح التشفير غير متاح حالياً لإتمام تبادل رمز الاقتران بأمان.'
    );
  }
  return Buffer.from(
    crypto.hkdfSync(
      'sha256',
      Buffer.from(trimmed, 'utf8'),
      Buffer.alloc(0),
      Buffer.from(PAIR_HANDOFF_HKDF_INFO, 'utf8'),
      32
    )
  );
}

function encryptPendingToken(
  challengeId: string,
  deviceId: string,
  deviceToken: string
): { ciphertext: string; iv: string; tag: string } {
  const key = readHandoffEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`${challengeId}:${deviceId}`, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(deviceToken, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    ciphertext: encrypted.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
  };
}

function decryptPendingToken(
  challengeId: string,
  deviceId: string,
  ciphertext: string,
  ivB64: string,
  tagB64: string
): string {
  const key = readHandoffEncryptionKey();
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
  decipher.setAAD(Buffer.from(`${challengeId}:${deviceId}`, 'utf8'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(ciphertext, 'base64')),
    decipher.final(),
  ]);
  return plain.toString('utf8');
}

function computePairingLookupTagOrThrow(normalizedCode: string): string {
  try {
    return computeRemotePairingLookupTag(normalizedCode);
  } catch {
    throw new ScannerRemoteHttpError(
      503,
      'PAIRING_CRYPTO_UNAVAILABLE',
      'مفتاح التشفير غير متاح حالياً لمعالجة رمز الاقتران بأمان.'
    );
  }
}

function constantTimeHexMatch(candidateHex: string | undefined, expectedBuf: Buffer): boolean {
  if (typeof candidateHex !== 'string' || !SHA256_HEX_RE.test(candidateHex)) {
    return false;
  }
  const candidateBuf = Buffer.from(candidateHex, 'hex');
  return (
    candidateBuf.byteLength === expectedBuf.byteLength &&
    crypto.timingSafeEqual(candidateBuf, expectedBuf)
  );
}

export async function getDbRestoreEpoch(db: PrismaClient): Promise<string> {
  const rows = await db.$queryRaw<Array<{ cnt: bigint | number | string; latest_id: string }>>`
    SELECT COUNT(*)::bigint AS cnt,
      COALESCE(
        (SELECT "id" FROM "restore_verification_record" ORDER BY "created_at" DESC, "id" DESC LIMIT 1),
        'none'
      ) AS latest_id
    FROM "restore_verification_record"
  `;
  const row = rows[0];
  if (!row) {
    return '0:none';
  }
  return `${String(row.cnt)}:${String(row.latest_id ?? 'none')}`;
}

export function isRemoteHelperOnline(
  device: StoredRemoteDeviceRecord,
  nowMs: number
): boolean {
  if (device.status !== 'ACTIVE' || !device.lastHeartbeatAt) {
    return false;
  }
  const hbMs = Date.parse(device.lastHeartbeatAt);
  if (!Number.isFinite(hbMs)) {
    return false;
  }
  return nowMs - hbMs <= REMOTE_HELPER_HEARTBEAT_TTL_MS && hbMs <= nowMs + 60_000;
}

export function mapRemoteDeviceSummary(
  device: StoredRemoteDeviceRecord,
  nowMs: number
): ScannerRemoteDeviceSummaryDTO {
  const helperOnline = isRemoteHelperOnline(device, nowMs);
  return {
    deviceId: device.deviceId,
    displayName: device.displayName,
    helperOnline,
    scannerOnline: helperOnline && device.scannerOnline,
    driverAvailable: helperOnline && device.driverAvailable,
    lastHeartbeatAt: device.lastHeartbeatAt,
    helperVersion: device.helperVersion,
    protocolVersion: device.protocolVersion,
    requiresWindowsPcOnline: true,
  };
}

export function mapRemoteDeviceToPairingDTO(
  device: StoredRemoteDeviceRecord
): ScannerPairingDTO {
  return {
    pairingId: device.pairingId,
    deviceId: device.deviceId,
    displayName: device.displayName,
    model: device.model,
    transport: 'REMOTE_WINDOWS_HELPER',
    isSynthetic: false,
    status: device.status === 'ACTIVE' ? 'PAIRED' : 'REVOKED',
    pairedAt: device.createdAt,
    expiresAt: device.rotateAfter,
  };
}

function assertCleanOptionalSha256(val: unknown): string | null {
  if (val === undefined || val === null || val === '') return null;
  if (typeof val !== 'string' || !SHA256_HEX_RE.test(val.trim())) {
    throw new ScannerRemoteHttpError(400, 'VALIDATION_ERROR', 'بصمة أداة المسح غير صالحة.');
  }
  return val.trim().toLowerCase();
}

function assertNonEmptyString(val: unknown, label: string, maxLen: number): string {
  if (typeof val !== 'string') {
    throw new ScannerRemoteHttpError(400, 'VALIDATION_ERROR', `${label} مطلوب.`);
  }
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > maxLen) {
    throw new ScannerRemoteHttpError(400, 'VALIDATION_ERROR', `${label} غير صالح أو طويل جداً.`);
  }
  return trimmed;
}

async function recordRemoteAudit(
  db: PrismaClient,
  now: Date,
  params: {
    userId: string;
    action: string;
    entityType: string;
    entityId: string;
    changedFields: Record<string, unknown>;
  }
): Promise<void> {
  await db.$transaction(async (tx) => {
    await assertWritesAllowedInTx(tx, { now, blockInRestoreMode: true });
    await recordAuditEvent(tx, {
      userId: params.userId,
      action: params.action,
      entityType: params.entityType,
      entityId: params.entityId,
      changedFields: params.changedFields,
    });
  });
}

async function cleanupSubmittedBatchFiles(
  jobId: string,
  submittedPages: Record<string, StoredRemoteSubmittedPage> | undefined,
  storageOpts: ScannerStorageOptions
): Promise<void> {
  if (!submittedPages) return;
  for (const page of Object.values(submittedPages)) {
    await deleteScannerPageFile(jobId, page.pageId, page.extension, storageOpts).catch(() => {});
  }
}

export async function findActiveRemoteDeviceForActor(
  actor: Actor,
  origin: string | null | undefined,
  db: PrismaClient,
  storageOpts: ScannerStorageOptions
): Promise<StoredRemoteDeviceRecord | null> {
  if (origin === null) {
    return null;
  }
  const currentEpoch = await getDbRestoreEpoch(db);
  const ids = await listRemoteDeviceIds(storageOpts);
  let best: StoredRemoteDeviceRecord | null = null;
  for (const id of ids) {
    const dev = await readRemoteDeviceRecord(id, storageOpts);
    if (!dev || dev.status !== 'ACTIVE') continue;
    if (dev.actorId !== actor.id) continue;
    if (origin !== undefined && dev.origin !== origin) continue;
    if (dev.dbRestoreEpoch !== currentEpoch) continue;
    if (!best || Date.parse(dev.createdAt) > Date.parse(best.createdAt)) {
      best = dev;
    }
  }
  return best;
}

export async function findPendingRemoteChallengeForActor(
  actor: Actor,
  origin: string | null | undefined,
  nowMs: number,
  storageOpts: ScannerStorageOptions
): Promise<ScannerPendingRemoteChallengeDTO | null> {
  if (origin === null) {
    return null;
  }
  const ids = await listRemoteChallengeIds(storageOpts);
  let best: StoredRemotePairingChallengeRecord | null = null;
  for (const id of ids) {
    const ch = await readRemoteChallengeRecord(id, storageOpts);
    if (!ch || ch.actorId !== actor.id) continue;
    if (origin !== undefined && ch.origin !== origin) continue;
    if (ch.status !== 'OPEN' && ch.status !== 'PENDING_OWNER_CONFIRMATION') continue;
    const expiresMs = Date.parse(ch.expiresAt);
    if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) continue;
    if (!best || Date.parse(ch.createdAt) > Date.parse(best.createdAt)) {
      best = ch;
    }
  }
  if (!best) return null;
  return {
    challengeId: best.challengeId,
    status: best.status === 'PENDING_OWNER_CONFIRMATION' ? 'PENDING_OWNER_CONFIRMATION' : 'OPEN',
    confirmationCode: best.confirmationCode,
    claimedByLabel: best.claimedByLabel,
    claimedHelperVersion: best.claimedHelperVersion,
    expiresAt: best.expiresAt,
  };
}

export async function createRemotePairingChallenge(
  actor: Actor,
  input?: CreateRemotePairingChallengeInput,
  options?: RemoteServiceOptions
): Promise<{ challengeId: string; pairingCode: string; expiresAt: string }> {
  assertActorAuthorized(actor, 'WRITE_DOCUMENTS');
  const db = getDb(options);
  const now = getNow(options);
  await assertWritesAllowed(db, { now, blockInRestoreMode: true });
  assertRemoteHelperPolicyEnabled(options);
  const origin = assertRemoteOrigin(options?.origin);

  const parsed = createRemotePairingChallengeSchema.safeParse(input ?? {});
  if (!parsed.success) {
    throw new ScannerRemoteHttpError(400, 'VALIDATION_ERROR', 'بيانات إنشاء رمز الاقتران غير صالحة.');
  }

  const storageOpts = { storageRoot: options?.storageRoot };
  const rate = await checkAndConsumeRemoteRateLimit(
    `challenge-create:${actor.id}`,
    REMOTE_PAIRING_RATE_LIMIT_MAX,
    REMOTE_PAIRING_RATE_LIMIT_WINDOW_MS,
    now.getTime(),
    storageOpts
  );
  if (!rate.allowed) {
    throw new ScannerRemoteHttpError(
      429,
      'RATE_LIMITED',
      'تم تجاوز الحد الأقصى لإنشاء رموز الاقتران مؤقتاً. يرجى الانتظار والمحاولة مجدداً.',
      { retryAfterSeconds: rate.retryAfterSeconds }
    );
  }

  const pairingCode = generateRemotePairingCode();
  const normalizedCode = normalizeRemotePairingCode(pairingCode);
  if (!normalizedCode) {
    throw new ScannerRemoteHttpError(500, 'INTERNAL_ERROR', 'تعذر توليد رمز اقتران صالح.');
  }
  const { saltHex, hashHex } = generatePairingSecretHash(normalizedCode);
  const pairingLookupHex = computePairingLookupTagOrThrow(normalizedCode);
  const challengeId = crypto.randomUUID();
  const expiresAt = new Date(now.getTime() + REMOTE_PAIRING_CHALLENGE_TTL_MS).toISOString();

  const record: StoredRemotePairingChallengeRecord = {
    challengeId,
    actorId: actor.id,
    origin,
    pairingSaltHex: saltHex,
    pairingHashHex: hashHex,
    pairingLookupHex,
    status: 'OPEN',
    attempts: 0,
    maxAttempts: REMOTE_PAIRING_MAX_ATTEMPTS,
    claimedByLabel: parsed.data.displayName ?? null,
    claimedHelperVersion: null,
    claimedProtocolVersion: null,
    claimedWorkerSha256: null,
    claimSecretSaltHex: null,
    claimSecretHashHex: null,
    confirmationCode: null,
    confirmedDeviceId: null,
    pendingTokenCiphertext: null,
    pendingTokenIv: null,
    pendingTokenTag: null,
    createdAt: now.toISOString(),
    expiresAt,
    updatedAt: now.toISOString(),
    consumedAt: null,
  };

  await writeRemoteChallengeRecord(record, storageOpts);
  return { challengeId, pairingCode, expiresAt };
}

export async function claimRemotePairingChallenge(
  body: Record<string, unknown>,
  options: RemoteServiceOptions & { clientKey: string }
): Promise<{
  challengeId: string;
  claimSecret: string;
  confirmationCode: string;
  expiresAt: string;
}> {
  assertRemoteHelperPolicyEnabled(options);
  const db = getDb(options);
  const now = getNow(options);
  await assertRemoteHelperWritesAllowed(db, now);
  const origin = assertRemoteOrigin(options.origin);
  const storageOpts = { storageRoot: options.storageRoot };

  // Enforce per-clientKey cap before origin cap so one noisy client cannot exhaust the origin budget.
  const clientRate = await checkAndConsumeRemoteRateLimit(
    `pair-claim:${options.clientKey}`,
    REMOTE_PAIRING_RATE_LIMIT_MAX,
    REMOTE_PAIRING_RATE_LIMIT_WINDOW_MS,
    now.getTime(),
    storageOpts
  );
  if (!clientRate.allowed) {
    throw new ScannerRemoteHttpError(
      429,
      'RATE_LIMITED',
      'تم تجاوز الحد الأقصى لمحاولات الاقتران. يرجى الانتظار قليلاً.',
      { retryAfterSeconds: clientRate.retryAfterSeconds }
    );
  }

  const originRate = await checkAndConsumeRemoteRateLimit(
    `origin:${origin}:pair-claim`,
    REMOTE_PAIRING_ORIGIN_RATE_LIMIT_MAX,
    REMOTE_PAIRING_RATE_LIMIT_WINDOW_MS,
    now.getTime(),
    storageOpts
  );
  if (!originRate.allowed) {
    throw new ScannerRemoteHttpError(
      429,
      'RATE_LIMITED',
      'تم تجاوز الحد الأقصى لمحاولات الاقتران لهذا الخادم مؤقتاً. يرجى الانتظار قليلاً.',
      { retryAfterSeconds: originRate.retryAfterSeconds }
    );
  }

  const protocolVersion = body.protocolVersion;
  if (protocolVersion !== REMOTE_HELPER_PROTOCOL_VERSION) {
    throw new ScannerRemoteHttpError(
      426,
      'INCOMPATIBLE_PROTOCOL',
      'إصدار بروتوكول برنامج كمبيوتر المكتب غير متوافق مع الخادم.'
    );
  }

  let targetedChallengeId: string | null = null;
  if (body.challengeId !== undefined && body.challengeId !== null && body.challengeId !== '') {
    if (typeof body.challengeId !== 'string' || !UUID_RE.test(body.challengeId.trim())) {
      throw new ScannerRemoteHttpError(400, 'VALIDATION_ERROR', 'معرف طلب الاقتران غير صالح.');
    }
    targetedChallengeId = body.challengeId.trim().toLowerCase();
  }

  const normalizedCode = normalizeRemotePairingCode(
    typeof body.pairingCode === 'string' ? body.pairingCode : ''
  );
  if (!normalizedCode) {
    throw new ScannerRemoteHttpError(400, 'INVALID_PAIRING_CODE', 'صيغة رمز الاقتران غير صالحة.');
  }

  const deviceLabel = assertNonEmptyString(body.deviceLabel, 'اسم جهاز المكتب', 120);
  const helperVersion = assertNonEmptyString(body.helperVersion, 'إصدار برنامج المسح', 40);
  const workerSha256 = assertCleanOptionalSha256(body.workerSha256);

  const lookupTagBuf = Buffer.from(computePairingLookupTagOrThrow(normalizedCode), 'hex');
  const nowMs = now.getTime();
  let matchedChallengeId: string | null = targetedChallengeId;

  if (!matchedChallengeId) {
    const challengeIds = await listRemoteChallengeIds(storageOpts);
    for (const id of challengeIds) {
      const ch = await readRemoteChallengeRecord(id, storageOpts);
      if (!ch || ch.origin !== origin || ch.status !== 'OPEN') continue;
      const expiresMs = Date.parse(ch.expiresAt);
      if (!Number.isFinite(expiresMs) || expiresMs <= nowMs || ch.attempts >= ch.maxAttempts) {
        continue;
      }
      // Skip legacy challenges lacking pairingLookupHex; never run scrypt or increment attempts across unrelated challenges.
      if (!constantTimeHexMatch(ch.pairingLookupHex, lookupTagBuf)) {
        continue;
      }
      matchedChallengeId = id;
      break;
    }
  }

  if (!matchedChallengeId) {
    throw new ScannerRemoteHttpError(
      403,
      'INVALID_PAIRING_CODE',
      'رمز الاقتران غير صحيح أو منتهي الصلاحية أو مستخدم مسبقاً.'
    );
  }

  const invalidChallengeError = () =>
    new ScannerRemoteHttpError(
      403,
      'INVALID_PAIRING_CODE',
      'رمز الاقتران غير صحيح أو منتهي الصلاحية أو مستخدم مسبقاً.'
    );

  return await withScannerFileLock(
    `remote-challenge:${matchedChallengeId}`,
    async () => {
      const ch = await readRemoteChallengeRecord(matchedChallengeId!, storageOpts);
      if (!ch || ch.origin !== origin) {
        throw invalidChallengeError();
      }
      const expiresMs = Date.parse(ch.expiresAt);
      if (!Number.isFinite(expiresMs) || expiresMs <= nowMs) {
        throw invalidChallengeError();
      }
      if (ch.status !== 'OPEN') {
        throw invalidChallengeError();
      }
      if (ch.attempts >= ch.maxAttempts) {
        throw invalidChallengeError();
      }

      const lookupMatches = ch.pairingLookupHex
        ? constantTimeHexMatch(ch.pairingLookupHex, lookupTagBuf)
        : targetedChallengeId !== null;
      const scryptMatches =
        lookupMatches &&
        Boolean(ch.pairingSaltHex && ch.pairingHashHex) &&
        verifyPairingCode(normalizedCode, ch.pairingSaltHex, ch.pairingHashHex);

      if (!scryptMatches) {
        const nextAttempts = ch.attempts + 1;
        const exhausted = nextAttempts >= ch.maxAttempts;
        await writeRemoteChallengeRecord(
          {
            ...ch,
            attempts: nextAttempts,
            status: exhausted ? 'EXPIRED' : 'OPEN',
            pairingSaltHex: exhausted ? '' : ch.pairingSaltHex,
            pairingHashHex: exhausted ? '' : ch.pairingHashHex,
            pairingLookupHex: exhausted ? '' : ch.pairingLookupHex,
            updatedAt: now.toISOString(),
          },
          storageOpts
        );
        throw invalidChallengeError();
      }

      const claimSecret = crypto.randomBytes(32).toString('base64url');
      const { saltHex, hashHex } = generatePairingSecretHash(claimSecret);
      const confirmationCode = generateConfirmationCode();

      const updated: StoredRemotePairingChallengeRecord = {
        ...ch,
        status: 'PENDING_OWNER_CONFIRMATION',
        pairingSaltHex: '',
        pairingHashHex: '',
        pairingLookupHex: '',
        claimedByLabel: deviceLabel,
        claimedHelperVersion: helperVersion,
        claimedProtocolVersion: REMOTE_HELPER_PROTOCOL_VERSION,
        claimedWorkerSha256: workerSha256,
        claimSecretSaltHex: saltHex,
        claimSecretHashHex: hashHex,
        confirmationCode,
        updatedAt: now.toISOString(),
      };
      await writeRemoteChallengeRecord(updated, storageOpts);

      return {
        challengeId: updated.challengeId,
        claimSecret,
        confirmationCode,
        expiresAt: updated.expiresAt,
      };
    },
    storageOpts
  );
}

export async function confirmRemotePairingChallenge(
  actor: Actor,
  input: ConfirmRemotePairingChallengeInput,
  options?: RemoteServiceOptions
): Promise<{
  challengeId: string;
  status: 'CONFIRMED' | 'REJECTED';
  device: ScannerRemoteDeviceSummaryDTO | null;
}> {
  assertActorAuthorized(actor, 'WRITE_DOCUMENTS');
  const db = getDb(options);
  const now = getNow(options);
  await assertWritesAllowed(db, { now, blockInRestoreMode: true });
  assertRemoteHelperPolicyEnabled(options);
  const origin = assertRemoteOrigin(options?.origin);

  const parsed = confirmRemotePairingChallengeSchema.safeParse(input);
  if (!parsed.success) {
    throw new ScannerRemoteHttpError(400, 'VALIDATION_ERROR', 'بيانات تأكيد الاقتران غير صالحة.');
  }

  const storageOpts = { storageRoot: options?.storageRoot };

  return await withScannerFileLock(
    `remote-challenge:${parsed.data.challengeId}`,
    async () => {
      const ch = await readRemoteChallengeRecord(parsed.data.challengeId, storageOpts);
      if (!ch) {
        throw new ScannerRemoteHttpError(404, 'PAIRING_NOT_FOUND', 'طلب الاقتران غير موجود.');
      }
      if (ch.actorId !== actor.id || actor.role !== 'OWNER') {
        throw new ScannerRemoteHttpError(403, 'FORBIDDEN', 'غير مصرح بتأكيد طلب اقتران يخص مستخدماً آخر.');
      }
      if (ch.origin !== origin) {
        throw new ScannerRemoteHttpError(403, 'FORBIDDEN', 'مصدر الطلب لا يطابق مصدر طلب الاقتران.');
      }
      const expiresMs = Date.parse(ch.expiresAt);
      if (!Number.isFinite(expiresMs) || expiresMs <= now.getTime()) {
        throw new ScannerRemoteHttpError(410, 'PAIRING_EXPIRED', 'انتهت صلاحية طلب الاقتران.');
      }
      if (ch.status !== 'PENDING_OWNER_CONFIRMATION') {
        throw new ScannerRemoteHttpError(
          409,
          'PAIRING_NOT_PENDING',
          'طلب الاقتران ليس في حالة انتظار التأكيد.'
        );
      }

      if (parsed.data.action === 'REJECT') {
        await writeRemoteChallengeRecord(
          {
            ...ch,
            status: 'REJECTED',
            pairingSaltHex: '',
            pairingHashHex: '',
            pairingLookupHex: '',
            claimSecretSaltHex: null,
            claimSecretHashHex: null,
            pendingTokenCiphertext: null,
            pendingTokenIv: null,
            pendingTokenTag: null,
            updatedAt: now.toISOString(),
          },
          storageOpts
        );
        await recordRemoteAudit(db, now, {
          userId: actor.id,
          action: 'SCANNER_DEVICE_UNPAIRED',
          entityType: 'ScannerRemoteChallenge',
          entityId: ch.challengeId,
          changedFields: {
            status: 'REJECTED',
            isSynthetic: false,
            transport: 'REMOTE_WINDOWS_HELPER',
          },
        });
        return { challengeId: ch.challengeId, status: 'REJECTED', device: null };
      }

      // Revoke any prior active remote device owned by this owner
      const existingDevIds = await listRemoteDeviceIds(storageOpts);
      for (const devId of existingDevIds) {
        const existingDev = await readRemoteDeviceRecord(devId, storageOpts);
        if (existingDev && existingDev.status === 'ACTIVE' && existingDev.actorId === actor.id) {
          await revokeRemoteDevice(actor, existingDev.deviceId, {
            ...options,
            origin,
          });
        }
      }

      const dbRestoreEpoch = await getDbRestoreEpoch(db);
      const deviceId = crypto.randomUUID();
      const pairingId = crypto.randomUUID();
      const minted = mintRemoteDeviceToken(deviceId);
      const encrypted = encryptPendingToken(ch.challengeId, deviceId, minted.token);
      const displayName =
        parsed.data.displayName?.trim() || ch.claimedByLabel || 'كمبيوتر المكتب (Windows)';

      const deviceRecord: StoredRemoteDeviceRecord = {
        deviceId,
        pairingId,
        actorId: actor.id,
        origin,
        displayName,
        model: 'Ricoh Aficio SP 3500SF',
        helperVersion: ch.claimedHelperVersion,
        protocolVersion: ch.claimedProtocolVersion ?? REMOTE_HELPER_PROTOCOL_VERSION,
        workerSha256: ch.claimedWorkerSha256,
        status: 'ACTIVE',
        tokenSaltHex: minted.saltHex,
        tokenVerifierHex: minted.verifierHex,
        dbRestoreEpoch,
        scannerOnline: false,
        driverAvailable: false,
        supportsDuplex: false,
        maxAdfSheets: RICOH_SP3500SF_MAX_ADF_SHEETS,
        lastHeartbeatAt: null,
        rotateAfter: new Date(now.getTime() + DEVICE_ROTATE_INTERVAL_MS).toISOString(),
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
        revokedAt: null,
      };

      await writeRemoteDeviceRecord(deviceRecord, storageOpts);
      await writeRemoteChallengeRecord(
        {
          ...ch,
          status: 'CONFIRMED',
          confirmedDeviceId: deviceId,
          pendingTokenCiphertext: encrypted.ciphertext,
          pendingTokenIv: encrypted.iv,
          pendingTokenTag: encrypted.tag,
          updatedAt: now.toISOString(),
        },
        storageOpts
      );

      await recordRemoteAudit(db, now, {
        userId: actor.id,
        action: 'SCANNER_DEVICE_PAIRED',
        entityType: 'ScannerRemoteDevice',
        entityId: deviceId,
        changedFields: {
          pairingId,
          model: deviceRecord.model,
          transport: 'REMOTE_WINDOWS_HELPER',
          isSynthetic: false,
          helperVersion: deviceRecord.helperVersion,
          protocolVersion: deviceRecord.protocolVersion,
        },
      });

      return {
        challengeId: ch.challengeId,
        status: 'CONFIRMED',
        device: mapRemoteDeviceSummary(deviceRecord, now.getTime()),
      };
    },
    storageOpts
  );
}

export async function completeRemotePairingChallenge(
  body: Record<string, unknown>,
  options: RemoteServiceOptions & { clientKey: string }
): Promise<
  | { pending: true; status: 'PENDING_OWNER_CONFIRMATION'; expiresAt: string }
  | { pending: false; deviceId: string; deviceToken: string; origin: string; deviceLabel: string }
> {
  assertRemoteHelperPolicyEnabled(options);
  const db = getDb(options);
  const now = getNow(options);
  await assertRemoteHelperWritesAllowed(db, now);
  const origin = assertRemoteOrigin(options.origin);
  const storageOpts = { storageRoot: options.storageRoot };

  const rate = await checkAndConsumeRemoteRateLimit(
    `pair-complete:${options.clientKey}`,
    30,
    REMOTE_PAIRING_RATE_LIMIT_WINDOW_MS,
    now.getTime(),
    storageOpts
  );
  if (!rate.allowed) {
    throw new ScannerRemoteHttpError(
      429,
      'RATE_LIMITED',
      'تم تجاوز الحد الأقصى لمحاولات استكمال الاقتران مؤقتاً.',
      { retryAfterSeconds: rate.retryAfterSeconds }
    );
  }

  const challengeId =
    typeof body.challengeId === 'string' && UUID_RE.test(body.challengeId.trim())
      ? body.challengeId.trim().toLowerCase()
      : null;
  if (!challengeId) {
    throw new ScannerRemoteHttpError(400, 'VALIDATION_ERROR', 'معرف طلب الاقتران غير صالح.');
  }
  const claimSecret = assertNonEmptyString(body.claimSecret, 'رمز استكمال الاقتران', 128);

  return await withScannerFileLock(
    `remote-challenge:${challengeId}`,
    async () => {
      const ch = await readRemoteChallengeRecord(challengeId, storageOpts);
      if (!ch) {
        throw new ScannerRemoteHttpError(404, 'PAIRING_NOT_FOUND', 'طلب الاقتران غير موجود.');
      }
      if (ch.origin !== origin) {
        throw new ScannerRemoteHttpError(403, 'FORBIDDEN', 'مصدر الطلب لا يطابق مصدر الاقتران.');
      }
      if (ch.status === 'CONSUMED') {
        throw new ScannerRemoteHttpError(409, 'PAIRING_ALREADY_CONSUMED', 'تم استلام رمز الجهاز مسبقاً.');
      }
      if (ch.status === 'REJECTED') {
        throw new ScannerRemoteHttpError(403, 'PAIRING_REJECTED', 'تم رفض طلب الاقتران من المالك.');
      }
      const expiresMs = Date.parse(ch.expiresAt);
      if (ch.status === 'EXPIRED' || !Number.isFinite(expiresMs) || expiresMs <= now.getTime()) {
        throw new ScannerRemoteHttpError(410, 'PAIRING_EXPIRED', 'انتهت صلاحية طلب الاقتران.');
      }
      if (ch.status === 'OPEN') {
        throw new ScannerRemoteHttpError(409, 'PAIRING_NOT_CLAIMED', 'لم تتم المطالبة بطلب الاقتران بعد.');
      }
      if (!ch.claimSecretSaltHex || !ch.claimSecretHashHex || ch.attempts >= ch.maxAttempts) {
        throw new ScannerRemoteHttpError(410, 'PAIRING_LOCKED', 'تم إقفال طلب الاقتران.');
      }

      if (!verifyPairingCode(claimSecret, ch.claimSecretSaltHex, ch.claimSecretHashHex)) {
        const nextAttempts = ch.attempts + 1;
        const exhausted = nextAttempts >= ch.maxAttempts;
        await writeRemoteChallengeRecord(
          {
            ...ch,
            attempts: nextAttempts,
            status: exhausted ? 'EXPIRED' : ch.status,
            claimSecretSaltHex: exhausted ? null : ch.claimSecretSaltHex,
            claimSecretHashHex: exhausted ? null : ch.claimSecretHashHex,
            pendingTokenCiphertext: exhausted ? null : ch.pendingTokenCiphertext,
            pendingTokenIv: exhausted ? null : ch.pendingTokenIv,
            pendingTokenTag: exhausted ? null : ch.pendingTokenTag,
            updatedAt: now.toISOString(),
          },
          storageOpts
        );
        throw new ScannerRemoteHttpError(403, 'INVALID_CLAIM_SECRET', 'رمز استكمال الاقتران غير صحيح.');
      }

      if (ch.status === 'PENDING_OWNER_CONFIRMATION') {
        return {
          pending: true,
          status: 'PENDING_OWNER_CONFIRMATION',
          expiresAt: ch.expiresAt,
        };
      }

      if (
        !ch.confirmedDeviceId ||
        !ch.pendingTokenCiphertext ||
        !ch.pendingTokenIv ||
        !ch.pendingTokenTag
      ) {
        throw new ScannerRemoteHttpError(409, 'PAIRING_STATE_INVALID', 'بيانات استلام الرمز غير مكتملة.');
      }

      const device = await readRemoteDeviceRecord(ch.confirmedDeviceId, storageOpts);
      if (!device || device.status !== 'ACTIVE') {
        throw new ScannerRemoteHttpError(401, 'DEVICE_REVOKED', 'تم إلغاء الجهاز قبل استلام الرمز.');
      }
      const currentEpoch = await getDbRestoreEpoch(db);
      if (device.dbRestoreEpoch !== currentEpoch) {
        throw new ScannerRemoteHttpError(
          401,
          'DEVICE_INVALIDATED_BY_RESTORE',
          'تمت استعادة قاعدة البيانات؛ يرجى إعادة اقتران برنامج كمبيوتر المكتب.'
        );
      }

      const deviceToken = decryptPendingToken(
        ch.challengeId,
        device.deviceId,
        ch.pendingTokenCiphertext,
        ch.pendingTokenIv,
        ch.pendingTokenTag
      );

      await writeRemoteChallengeRecord(
        {
          ...ch,
          status: 'CONSUMED',
          pairingSaltHex: '',
          pairingHashHex: '',
          pairingLookupHex: '',
          claimSecretSaltHex: null,
          claimSecretHashHex: null,
          pendingTokenCiphertext: null,
          pendingTokenIv: null,
          pendingTokenTag: null,
          consumedAt: now.toISOString(),
          updatedAt: now.toISOString(),
        },
        storageOpts
      );

      return {
        pending: false,
        deviceId: device.deviceId,
        deviceToken,
        origin: device.origin,
        deviceLabel: device.displayName,
      };
    },
    storageOpts
  );
}

export async function authenticateRemoteHelper(
  params: {
    authorizationHeader: string | null;
    protocolHeader: string | null;
    origin: string | null;
  },
  options?: RemoteServiceOptions
): Promise<StoredRemoteDeviceRecord> {
  assertRemoteHelperPolicyEnabled(options);
  assertNotRestoreMode();

  if (
    !params.protocolHeader ||
    params.protocolHeader.trim() !== String(REMOTE_HELPER_PROTOCOL_VERSION)
  ) {
    throw new ScannerRemoteHttpError(
      426,
      'INCOMPATIBLE_PROTOCOL',
      'إصدار بروتوكول برنامج كمبيوتر المكتب غير متوافق مع الخادم.'
    );
  }

  const origin = assertRemoteOrigin(params.origin);
  const rawAuth = params.authorizationHeader?.trim() ?? '';
  if (!/^Bearer\s+\S+$/i.test(rawAuth)) {
    throw new ScannerRemoteHttpError(401, 'UNAUTHORIZED', 'رمز جهاز برنامج المسح مفقود أو غير صالح.');
  }
  const token = rawAuth.replace(/^Bearer\s+/i, '').trim();
  const parsed = parseRemoteDeviceToken(token);
  if (!parsed) {
    throw new ScannerRemoteHttpError(401, 'UNAUTHORIZED', 'صيغة رمز جهاز برنامج المسح غير صالحة.');
  }

  const db = getDb(options);
  const storageOpts = { storageRoot: options?.storageRoot };
  const device = await readRemoteDeviceRecord(parsed.deviceId, storageOpts);
  if (!device || device.status !== 'ACTIVE') {
    throw new ScannerRemoteHttpError(401, 'UNAUTHORIZED', 'جهاز برنامج المسح غير نشط أو تم إلغاء اقترانه.');
  }
  if (device.origin !== origin) {
    throw new ScannerRemoteHttpError(403, 'ORIGIN_MISMATCH', 'مصدر الطلب لا يطابق مصدر اقتران الجهاز.');
  }

  const currentEpoch = await getDbRestoreEpoch(db);
  if (device.dbRestoreEpoch !== currentEpoch) {
    throw new ScannerRemoteHttpError(
      401,
      'DEVICE_INVALIDATED_BY_RESTORE',
      'تمت استعادة قاعدة البيانات؛ يرجى إعادة اقتران جهاز المكتب.'
    );
  }

  if (
    !verifyRemoteDeviceToken(
      token,
      device.deviceId,
      device.tokenSaltHex,
      device.tokenVerifierHex
    )
  ) {
    throw new ScannerRemoteHttpError(401, 'UNAUTHORIZED', 'رمز جهاز برنامج المسح غير صحيح.');
  }

  return device;
}

export async function recordRemoteHelperHeartbeat(
  device: StoredRemoteDeviceRecord,
  body: Record<string, unknown>,
  options?: RemoteServiceOptions
): Promise<{ serverTime: string; activeBatchId: string | null; rotateRecommended: boolean }> {
  assertRemoteHelperPolicyEnabled(options);
  const db = getDb(options);
  const now = getNow(options);
  await assertRemoteHelperWritesAllowed(db, now);
  const storageOpts = { storageRoot: options?.storageRoot };

  if (body.protocolVersion !== REMOTE_HELPER_PROTOCOL_VERSION) {
    throw new ScannerRemoteHttpError(
      426,
      'INCOMPATIBLE_PROTOCOL',
      'إصدار بروتوكول برنامج كمبيوتر المكتب غير متوافق مع الخادم.'
    );
  }

  const helperVersion = assertNonEmptyString(body.helperVersion, 'إصدار برنامج المسح', 40);
  const workerSha256 = assertCleanOptionalSha256(body.workerSha256);
  const scannerOnline = body.scannerOnline === true;
  const driverAvailable = body.driverAvailable === true;

  let activeBatchId: string | null = null;
  const jobIds = await listScannerJobIds(storageOpts);
  for (const jobId of jobIds) {
    const job = await readScannerJobRecord(jobId, storageOpts);
    if (
      job &&
      job.deviceId === device.deviceId &&
      job.remoteBatch &&
      (job.state === 'AWAITING_LOCAL_CONSENT' || job.state === 'CAPTURING')
    ) {
      activeBatchId = job.remoteBatch.batchId;
      break;
    }
  }

  const rotateRecommended = await withScannerFileLock(
    `remote-device:${device.deviceId}`,
    async () => {
      const fresh = await readRemoteDeviceRecord(device.deviceId, storageOpts);
      if (!fresh || fresh.status !== 'ACTIVE') {
        throw new ScannerRemoteHttpError(401, 'UNAUTHORIZED', 'تم إلغاء اقتران الجهاز.');
      }
      await writeRemoteDeviceRecord(
        {
          ...fresh,
          helperVersion,
          protocolVersion: REMOTE_HELPER_PROTOCOL_VERSION,
          workerSha256: workerSha256 ?? fresh.workerSha256,
          scannerOnline,
          driverAvailable,
          lastHeartbeatAt: now.toISOString(),
          updatedAt: now.toISOString(),
        },
        storageOpts
      );
      const rotateMs = Date.parse(fresh.rotateAfter);
      return Number.isFinite(rotateMs) && rotateMs <= now.getTime();
    },
    storageOpts
  );

  return {
    serverTime: now.toISOString(),
    activeBatchId,
    rotateRecommended,
  };
}

export async function rotateRemoteDeviceToken(
  device: StoredRemoteDeviceRecord,
  options?: RemoteServiceOptions
): Promise<{ deviceId: string; deviceToken: string }> {
  assertRemoteHelperPolicyEnabled(options);
  const db = getDb(options);
  const now = getNow(options);
  await assertRemoteHelperWritesAllowed(db, now);
  const storageOpts = { storageRoot: options?.storageRoot };

  return await withScannerFileLock(
    `remote-device:${device.deviceId}`,
    async () => {
      const fresh = await readRemoteDeviceRecord(device.deviceId, storageOpts);
      if (!fresh || fresh.status !== 'ACTIVE') {
        throw new ScannerRemoteHttpError(401, 'UNAUTHORIZED', 'جهاز برنامج المسح غير نشط.');
      }
      const currentEpoch = await getDbRestoreEpoch(db);
      if (fresh.dbRestoreEpoch !== currentEpoch) {
        throw new ScannerRemoteHttpError(
          401,
          'DEVICE_INVALIDATED_BY_RESTORE',
          'تمت استعادة قاعدة البيانات؛ يرجى إعادة الاقتران.'
        );
      }

      const minted = mintRemoteDeviceToken(fresh.deviceId);
      await writeRemoteDeviceRecord(
        {
          ...fresh,
          tokenSaltHex: minted.saltHex,
          tokenVerifierHex: minted.verifierHex,
          rotateAfter: new Date(now.getTime() + DEVICE_ROTATE_INTERVAL_MS).toISOString(),
          updatedAt: now.toISOString(),
        },
        storageOpts
      );
      return { deviceId: fresh.deviceId, deviceToken: minted.token };
    },
    storageOpts
  );
}

async function interruptRemoteJob(
  jobId: string,
  code: ScannerFaultCode,
  messageAr: string,
  now: Date,
  storageOpts: ScannerStorageOptions
): Promise<boolean> {
  return await withScannerFileLock(
    `job:${jobId}`,
    async () => {
      const job = await readScannerJobRecord(jobId, storageOpts);
      if (!job) return false;
      if (
        job.state !== 'QUEUED_FOR_HELPER' &&
        job.state !== 'AWAITING_LOCAL_CONSENT' &&
        job.state !== 'CAPTURING'
      ) {
        return false;
      }
      await cleanupSubmittedBatchFiles(jobId, job.remoteBatch?.submittedPages, storageOpts);
      await writeScannerJobRecord(
        {
          ...job,
          state: 'INTERRUPTED',
          version: job.version + 1,
          remoteBatch: null,
          lastError: { code, messageAr, retryable: true },
          updatedAt: now.toISOString(),
        },
        storageOpts
      );
      return true;
    },
    storageOpts
  );
}

export async function revokeRemoteDevice(
  actor: Actor,
  deviceId: string,
  options?: RemoteServiceOptions
): Promise<ScannerRemoteDeviceSummaryDTO> {
  assertActorAuthorized(actor, 'WRITE_DOCUMENTS');
  const db = getDb(options);
  const now = getNow(options);
  await assertWritesAllowed(db, { now, blockInRestoreMode: true });
  const origin = assertRemoteOrigin(options?.origin);
  const validDeviceId = deviceId.trim().toLowerCase();
  if (!UUID_RE.test(validDeviceId)) {
    throw new ScannerRemoteHttpError(400, 'VALIDATION_ERROR', 'معرف الجهاز غير صالح.');
  }
  const storageOpts = { storageRoot: options?.storageRoot };

  const updated = await withScannerFileLock(
    `remote-device:${validDeviceId}`,
    async () => {
      const fresh = await readRemoteDeviceRecord(validDeviceId, storageOpts);
      if (!fresh) {
        throw new ScannerRemoteHttpError(404, 'NOT_FOUND', 'جهاز برنامج المسح غير موجود.');
      }
      if (fresh.actorId !== actor.id || actor.role !== 'OWNER' || fresh.origin !== origin) {
        throw new ScannerRemoteHttpError(403, 'FORBIDDEN', 'غير مصرح بإلغاء اقتران هذا الجهاز.');
      }

      if (fresh.status === 'REVOKED') {
        return fresh;
      }

      const revoked: StoredRemoteDeviceRecord = {
        ...fresh,
        status: 'REVOKED',
        tokenSaltHex: '',
        tokenVerifierHex: '',
        scannerOnline: false,
        driverAvailable: false,
        revokedAt: now.toISOString(),
        updatedAt: now.toISOString(),
      };
      await writeRemoteDeviceRecord(revoked, storageOpts);

      await recordRemoteAudit(db, now, {
        userId: actor.id,
        action: 'SCANNER_DEVICE_UNPAIRED',
        entityType: 'ScannerRemoteDevice',
        entityId: validDeviceId,
        changedFields: {
          pairingId: fresh.pairingId,
          transport: 'REMOTE_WINDOWS_HELPER',
          isSynthetic: false,
          status: 'REVOKED',
        },
      });
      return revoked;
    },
    storageOpts
  );

  const jobIds = await listScannerJobIds(storageOpts);
  for (const jobId of jobIds) {
    const job = await readScannerJobRecord(jobId, storageOpts);
    if (
      job &&
      job.deviceId === validDeviceId &&
      (job.state === 'QUEUED_FOR_HELPER' ||
        job.state === 'AWAITING_LOCAL_CONSENT' ||
        job.state === 'CAPTURING')
    ) {
      await interruptRemoteJob(
        jobId,
        'UNPAIRED_DEVICE',
        'تم إلغاء اقتران كمبيوتر المكتب أثناء انتظار أو تنفيذ المسح.',
        now,
        storageOpts
      );
    }
  }

  return mapRemoteDeviceSummary(updated, now.getTime());
}

function getBatchExpiryReason(
  job: StoredScannerJobRecord,
  device: StoredRemoteDeviceRecord | null,
  currentEpoch: string,
  nowMs: number
): { code: ScannerFaultCode; messageAr: string } | null {
  if (!device || device.status !== 'ACTIVE') {
    return {
      code: 'UNPAIRED_DEVICE',
      messageAr: 'تم إلغاء اقتران كمبيوتر المكتب أثناء انتظار أو تنفيذ المسح.',
    };
  }
  if (device.dbRestoreEpoch !== currentEpoch) {
    return {
      code: 'UNPAIRED_DEVICE',
      messageAr: 'تمت استعادة قاعدة البيانات؛ يرجى إعادة اقتران كمبيوتر المكتب.',
    };
  }
  const rb = job.remoteBatch;
  if (!rb) {
    return {
      code: 'DISCONNECT_DURING_TRANSFER',
      messageAr: 'فُقدت بيانات دفعة المسح عن بُعد. يمكنك إعادة المحاولة.',
    };
  }
  const jobExpiresMs = Date.parse(job.expiresAt);
  if (!Number.isFinite(jobExpiresMs) || jobExpiresMs <= nowMs) {
    return {
      code: 'CANCELLED',
      messageAr: 'انتهت صلاحية جلسة المسح قبل اكتمال استلام الصفحات.',
    };
  }
  if (job.state === 'QUEUED_FOR_HELPER') {
    const queuedMs = Date.parse(rb.queuedAt);
    if (
      !Number.isFinite(queuedMs) ||
      nowMs - queuedMs > REMOTE_BATCH_MAX_TOTAL_MS + REMOTE_BATCH_LEASE_TTL_MS
    ) {
      return {
        code: 'DEVICE_OFFLINE',
        messageAr: 'انتهت مهلة انتظار استجابة كمبيوتر المكتب. تأكد من فتح البرنامج ثم أعد المحاولة.',
      };
    }
    return null;
  }
  const leaseMs = rb.leaseExpiresAt ? Date.parse(rb.leaseExpiresAt) : NaN;
  const capMs =
    Date.parse(rb.claimedAt ?? rb.queuedAt) +
    computeRemoteBatchMaxTotalMs(rb.source, rb.maxPages);
  if (!Number.isFinite(leaseMs) || leaseMs <= nowMs || nowMs > capMs) {
    return {
      code: 'DISCONNECT_DURING_TRANSFER',
      messageAr: 'انتهت مهلة عملية المسح على كمبيوتر المكتب. تم حفظ الصفحات السابقة ويمكنك إعادة المحاولة.',
    };
  }
  return null;
}

export async function reconcileRemoteHelperJobs(options?: {
  storageRoot?: string;
  db?: PrismaClient;
  now?: Date;
  onlyJobId?: string;
  onlyDeviceId?: string;
}): Promise<{ interruptedCount: number }> {
  if (isRestoreModeEnvActive()) {
    return { interruptedCount: 0 };
  }
  const db = getDb(options);
  const now = getNow(options);
  let gateActive = true;
  try {
    gateActive = await isBackupWriteGateActive(db, now);
  } catch {
    return { interruptedCount: 0 };
  }
  if (gateActive) {
    return { interruptedCount: 0 };
  }

  const storageOpts = { storageRoot: options?.storageRoot };
  const currentEpoch = await getDbRestoreEpoch(db);
  const jobIds = options?.onlyJobId
    ? [options.onlyJobId]
    : await listScannerJobIds(storageOpts);

  let interruptedCount = 0;
  for (const jobId of jobIds) {
    let job: StoredScannerJobRecord | null;
    try {
      job = await readScannerJobRecord(jobId, storageOpts);
    } catch (err) {
      if (err instanceof ScannerTransientStorageError) {
        continue;
      }
      throw err;
    }
    if (!job) continue;
    if (job.transport !== 'REMOTE_WINDOWS_HELPER') continue;
    if (options?.onlyDeviceId && job.deviceId !== options.onlyDeviceId) continue;
    if (
      job.state !== 'QUEUED_FOR_HELPER' &&
      job.state !== 'AWAITING_LOCAL_CONSENT' &&
      job.state !== 'CAPTURING'
    ) {
      continue;
    }

    const device = await readRemoteDeviceRecord(job.deviceId, storageOpts);
    const reason = getBatchExpiryReason(job, device, currentEpoch, now.getTime());
    if (reason) {
      const changed = await interruptRemoteJob(jobId, reason.code, reason.messageAr, now, storageOpts);
      if (changed) interruptedCount += 1;
    }
  }

  return { interruptedCount };
}

export async function claimRemoteScanBatch(
  device: StoredRemoteDeviceRecord,
  body: Record<string, unknown>,
  options?: RemoteServiceOptions
): Promise<RemoteHelperClaimedBatchDTO | null> {
  assertRemoteHelperPolicyEnabled(options);
  const db = getDb(options);
  const now = getNow(options);
  await assertRemoteHelperWritesAllowed(db, now);

  if (body.protocolVersion !== REMOTE_HELPER_PROTOCOL_VERSION) {
    throw new ScannerRemoteHttpError(
      426,
      'INCOMPATIBLE_PROTOCOL',
      'إصدار بروتوكول برنامج كمبيوتر المكتب غير متوافق مع الخادم.'
    );
  }

  const storageOpts = { storageRoot: options?.storageRoot };
  return await withScannerFileLock(
    `remote-device:${device.deviceId}`,
    async () => {
      await reconcileRemoteHelperJobs({
        storageRoot: options?.storageRoot,
        db,
        now,
        onlyDeviceId: device.deviceId,
      });

      const jobIds = await listScannerJobIds(storageOpts);
      const queuedJobs: StoredScannerJobRecord[] = [];
      for (const jobId of jobIds) {
        const job = await readScannerJobRecord(jobId, storageOpts);
        if (!job || job.transport !== 'REMOTE_WINDOWS_HELPER' || job.deviceId !== device.deviceId) {
          continue;
        }
        if (job.state === 'AWAITING_LOCAL_CONSENT' || job.state === 'CAPTURING') {
          // Single-device active lease: never claim a second batch concurrently.
          return null;
        }
        if (job.state === 'QUEUED_FOR_HELPER' && job.remoteBatch) {
          queuedJobs.push(job);
        }
      }

      if (queuedJobs.length === 0) {
        return null;
      }

      queuedJobs.sort((a, b) =>
        Date.parse(a.remoteBatch!.queuedAt) - Date.parse(b.remoteBatch!.queuedAt)
      );

      for (const candidate of queuedJobs) {
        const claimed = await withScannerFileLock(
          `job:${candidate.jobId}`,
          async (): Promise<RemoteHelperClaimedBatchDTO | null> => {
            const fresh = await readScannerJobRecord(candidate.jobId, storageOpts);
            if (!fresh || fresh.state !== 'QUEUED_FOR_HELPER' || !fresh.remoteBatch) {
              return null;
            }
            if (fresh.deviceId !== device.deviceId) {
              return null;
            }

            const owner = await db.user.findUnique({
              where: { id: fresh.actorId },
              select: { id: true, role: true },
            });
            if (!owner || owner.role !== 'OWNER') {
              await writeScannerJobRecord(
                {
                  ...fresh,
                  state: 'INTERRUPTED',
                  version: fresh.version + 1,
                  remoteBatch: null,
                  lastError: {
                    code: 'UNPAIRED_DEVICE',
                    messageAr: 'تعذر التحقق من صلاحية صاحب طلب المسح.',
                    retryable: false,
                  },
                  updatedAt: now.toISOString(),
                },
                storageOpts
              );
              return null;
            }

            const leaseId = crypto.randomUUID();
            const leaseExpiresAt = new Date(
              now.getTime() + REMOTE_BATCH_LEASE_TTL_MS
            ).toISOString();
            const rb = fresh.remoteBatch;
            const updated: StoredScannerJobRecord = {
              ...fresh,
              state: 'AWAITING_LOCAL_CONSENT',
              version: fresh.version + 1,
              remoteBatch: {
                ...rb,
                leaseId,
                leaseExpiresAt,
                claimedAt: now.toISOString(),
              },
              updatedAt: now.toISOString(),
            };
            await writeScannerJobRecord(updated, storageOpts);

            const remainingByteBudget = Math.max(
              0,
              MAX_DOCUMENT_BYTES -
                fresh.totalPageBytes -
                estimatePdfAssemblyOverheadBytes(fresh.pages.length + rb.maxPages)
            );
            const sourceAr = rb.source === 'ADF' ? 'المُغذّي التلقائي (ADF)' : 'الزجاج المسطح';
            return {
              jobId: updated.jobId,
              batchId: rb.batchId,
              leaseId,
              leaseExpiresAt,
              source: rb.source,
              colorMode: rb.colorMode,
              dpi: rb.dpi,
              paperSize: rb.paperSize,
              duplex: false,
              maxPages: rb.maxPages,
              remainingByteBudget,
              consentSummaryAr: `طلب مسح وارد من ديوان (${sourceAr} — حتى ${rb.maxPages} صفحة). يرجى الموافقة من جهاز المكتب للمتابعة.`,
            };
          },
          storageOpts
        );
        if (claimed) {
          return claimed;
        }
      }

      return null;
    },
    storageOpts
  );
}

export async function reportRemoteBatchProgress(
  device: StoredRemoteDeviceRecord,
  jobId: string,
  body: Record<string, unknown>,
  options?: RemoteServiceOptions
): Promise<{ jobId: string; batchId: string; state: string; leaseExpiresAt: string | null }> {
  assertRemoteHelperPolicyEnabled(options);
  const db = getDb(options);
  const now = getNow(options);
  await assertRemoteHelperWritesAllowed(db, now);

  const validJobId = jobId.trim().toLowerCase();
  if (!UUID_RE.test(validJobId)) {
    throw new ScannerRemoteHttpError(400, 'VALIDATION_ERROR', 'معرف جلسة المسح غير صالح.');
  }
  const batchId =
    typeof body.batchId === 'string' && UUID_RE.test(body.batchId.trim())
      ? body.batchId.trim().toLowerCase()
      : null;
  const leaseId =
    typeof body.leaseId === 'string' && UUID_RE.test(body.leaseId.trim())
      ? body.leaseId.trim().toLowerCase()
      : null;
  const event = body.event as RemoteHelperProgressEvent;
  if (!batchId || !leaseId || !ALLOWED_PROGRESS_EVENTS.has(event)) {
    throw new ScannerRemoteHttpError(400, 'VALIDATION_ERROR', 'بيانات تحديث حالة المسح غير صالحة.');
  }

  const capturedCount =
    typeof body.capturedCount === 'number' && Number.isInteger(body.capturedCount) && body.capturedCount >= 0
      ? body.capturedCount
      : 0;
  const expectedCount =
    typeof body.expectedCount === 'number' && Number.isInteger(body.expectedCount) && body.expectedCount >= 0
      ? body.expectedCount
      : 0;
  const rawFault = typeof body.faultCode === 'string' ? (body.faultCode as ScannerFaultCode) : null;
  const faultCode: ScannerFaultCode =
    rawFault && ALLOWED_FAULT_CODES.has(rawFault) ? rawFault : 'DEVICE_OFFLINE';
  const rawMessage =
    typeof body.messageAr === 'string' && body.messageAr.trim()
      ? redactErrorMessage(body.messageAr.trim(), 240)
      : null;

  const storageOpts = { storageRoot: options?.storageRoot };
  return await withScannerFileLock(
    `job:${validJobId}`,
    async () => {
      const job = await readScannerJobRecord(validJobId, storageOpts);
      if (!job) {
        throw new ScannerRemoteHttpError(404, 'NOT_FOUND', 'جلسة المسح غير موجودة.');
      }
      if (job.transport !== 'REMOTE_WINDOWS_HELPER' || job.deviceId !== device.deviceId) {
        throw new ScannerRemoteHttpError(403, 'FORBIDDEN', 'غير مصرح بتحديث جلسة مسح لجهاز آخر.');
      }
      const rb = job.remoteBatch;
      if (!rb || rb.batchId !== batchId || rb.leaseId !== leaseId) {
        throw new ScannerRemoteHttpError(409, 'LEASE_MISMATCH', 'انتهت صلاحية حجز الدفعة أو تم إلغاؤها.');
      }

      const nowMs = now.getTime();
      const leaseMs = rb.leaseExpiresAt ? Date.parse(rb.leaseExpiresAt) : NaN;
      const capMs =
        Date.parse(rb.claimedAt ?? rb.queuedAt) +
        computeRemoteBatchMaxTotalMs(rb.source, rb.maxPages);
      if (!Number.isFinite(leaseMs) || leaseMs <= nowMs || nowMs > capMs) {
        await cleanupSubmittedBatchFiles(validJobId, rb.submittedPages, storageOpts);
        await writeScannerJobRecord(
          {
            ...job,
            state: 'INTERRUPTED',
            version: job.version + 1,
            remoteBatch: null,
            lastError: {
              code: 'DISCONNECT_DURING_TRANSFER',
              messageAr: 'انتهت مهلة حجز دفعة المسح.',
              retryable: true,
            },
            updatedAt: now.toISOString(),
          },
          storageOpts
        );
        throw new ScannerRemoteHttpError(409, 'LEASE_EXPIRED', 'انتهت مهلة حجز دفعة المسح.');
      }

      const renewedLeaseAt = new Date(Math.min(nowMs + REMOTE_BATCH_LEASE_TTL_MS, capMs)).toISOString();

      if (event === 'CONSENT_GRANTED') {
        if (job.state !== 'AWAITING_LOCAL_CONSENT') {
          throw new ScannerRemoteHttpError(409, 'INVALID_STATE', 'الحالة الحالية لا تسمح ببدء المسح.');
        }
        await writeScannerJobRecord(
          {
            ...job,
            state: 'CAPTURING',
            version: job.version + 1,
            remoteBatch: {
              ...rb,
              consentGrantedAt: now.toISOString(),
              leaseExpiresAt: renewedLeaseAt,
            },
            updatedAt: now.toISOString(),
          },
          storageOpts
        );
        return { jobId: validJobId, batchId, state: 'CAPTURING', leaseExpiresAt: renewedLeaseAt };
      }

      if (event === 'CONSENT_DENIED') {
        if (job.state !== 'AWAITING_LOCAL_CONSENT') {
          throw new ScannerRemoteHttpError(409, 'INVALID_STATE', 'الحالة الحالية لا تسمح برفض الموافقة.');
        }
        await cleanupSubmittedBatchFiles(validJobId, rb.submittedPages, storageOpts);
        await writeScannerJobRecord(
          {
            ...job,
            state: 'INTERRUPTED',
            version: job.version + 1,
            remoteBatch: null,
            lastError: {
              code: 'CANCELLED',
              messageAr:
                'تم إلغاء المسح من شاشة كمبيوتر المكتب. يمكنك إعادة المحاولة عند الجاهزية.',
              retryable: true,
            },
            updatedAt: now.toISOString(),
          },
          storageOpts
        );
        return { jobId: validJobId, batchId, state: 'INTERRUPTED', leaseExpiresAt: null };
      }

      if (event === 'PROGRESS') {
        if (job.state !== 'CAPTURING') {
          throw new ScannerRemoteHttpError(409, 'INVALID_STATE', 'الجلسة ليست في حالة مسح نشط.');
        }
        await writeScannerJobRecord(
          {
            ...job,
            remoteBatch: {
              ...rb,
              capturedCount: Math.max(rb.capturedCount, Math.min(capturedCount, rb.maxPages)),
              expectedCount: Math.max(expectedCount, rb.expectedCount),
              leaseExpiresAt: renewedLeaseAt,
            },
            updatedAt: now.toISOString(),
          },
          storageOpts
        );
        return { jobId: validJobId, batchId, state: 'CAPTURING', leaseExpiresAt: renewedLeaseAt };
      }

      if (event === 'FAILED') {
        if (job.state !== 'AWAITING_LOCAL_CONSENT' && job.state !== 'CAPTURING') {
          throw new ScannerRemoteHttpError(409, 'INVALID_STATE', 'لا يمكن إنهاء الدفعة في الحالة الحالية.');
        }
        await cleanupSubmittedBatchFiles(validJobId, rb.submittedPages, storageOpts);
        const preserveForReview = faultCode === 'OVERSIZED_PAGE' && job.pages.length > 0;
        const nextState = preserveForReview ? 'READY_FOR_REVIEW' : 'INTERRUPTED';
        await writeScannerJobRecord(
          {
            ...job,
            state: nextState,
            version: job.version + 1,
            remoteBatch: null,
            lastError: {
              code: faultCode,
              messageAr: rawMessage ?? 'تعذر إتمام عملية المسح على كمبيوتر المكتب.',
              retryable:
                faultCode !== 'UNSUPPORTED_CAPABILITY' &&
                faultCode !== 'MISSING_DRIVER' &&
                faultCode !== 'OVERSIZED_PAGE',
            },
            updatedAt: now.toISOString(),
          },
          storageOpts
        );
        return { jobId: validJobId, batchId, state: nextState, leaseExpiresAt: null };
      }

      // COMPLETED
      if (job.state !== 'CAPTURING') {
        throw new ScannerRemoteHttpError(409, 'INVALID_STATE', 'لا يمكن إتمام الدفعة قبل بدء المسح.');
      }
      const submitted = Object.values(rb.submittedPages).sort((a, b) => a.pageSeq - b.pageSeq);
      if (submitted.length === 0) {
        throw new ScannerRemoteHttpError(
          400,
          'NO_PAGES_SUBMITTED',
          'لم تُرفع أي صفحة في هذه الدفعة قبل إرسال إشعار الاكتمال.'
        );
      }

      const orderedExisting = [...job.pages].sort((a, b) => a.orderIndex - b.orderIndex);
      if (rb.targetPageId) {
        const idx = orderedExisting.findIndex((p) => p.id === rb.targetPageId);
        if (idx === -1) {
          await cleanupSubmittedBatchFiles(validJobId, rb.submittedPages, storageOpts);
          throw new ScannerRemoteHttpError(409, 'TARGET_PAGE_MISSING', 'الصفحة المطلوب إعادة مسحها لم تعد موجودة.');
        }
        const oldPage = orderedExisting[idx]!;
        const replacement = submitted[0]!;
        const nextPages = [...orderedExisting];
        nextPages[idx] = {
          id: replacement.pageId,
          pageNumber: oldPage.pageNumber,
          orderIndex: oldPage.orderIndex,
          mimeType: replacement.mimeType,
          extension: replacement.extension,
          widthPx: replacement.widthPx,
          heightPx: replacement.heightPx,
          dpi: rb.dpi,
          colorMode: rb.colorMode,
          source: rb.source,
          rotation: 0,
          sizeBytes: replacement.sizeBytes,
          sha256: replacement.sha256,
          createdAt: replacement.createdAt,
        };
        const nextTotalBytes = nextPages.reduce((sum, p) => sum + p.sizeBytes, 0);
        await writeScannerJobRecord(
          {
            ...job,
            state: 'READY_FOR_REVIEW',
            version: job.version + 1,
            pages: nextPages,
            totalPageBytes: nextTotalBytes,
            remoteBatch: null,
            lastError: null,
            finalizeAttemptId: null,
            finalizeIdempotencyKey: null,
            finalizeRequestHash: null,
            finalizeStartedAt: null,
            updatedAt: now.toISOString(),
          },
          storageOpts
        );
        await deleteScannerPageFile(validJobId, oldPage.id, oldPage.extension, storageOpts).catch(() => {});
        for (const extra of submitted.slice(1)) {
          await deleteScannerPageFile(validJobId, extra.pageId, extra.extension, storageOpts).catch(() => {});
        }
        return { jobId: validJobId, batchId, state: 'READY_FOR_REVIEW', leaseExpiresAt: null };
      }

      const nextPageNumberBase = Math.max(0, ...orderedExisting.map((p) => p.pageNumber));
      const appended: StoredScannerPageRecord[] = submitted.map((pg, i) => ({
        id: pg.pageId,
        pageNumber: nextPageNumberBase + i + 1,
        orderIndex: orderedExisting.length + i,
        mimeType: pg.mimeType,
        extension: pg.extension,
        widthPx: pg.widthPx,
        heightPx: pg.heightPx,
        dpi: rb.dpi,
        colorMode: rb.colorMode,
        source: rb.source,
        rotation: 0,
        sizeBytes: pg.sizeBytes,
        sha256: pg.sha256,
        createdAt: pg.createdAt,
      }));
      const nextPages = [...orderedExisting, ...appended];
      const nextTotalBytes = nextPages.reduce((sum, p) => sum + p.sizeBytes, 0);
      await writeScannerJobRecord(
        {
          ...job,
          state: 'READY_FOR_REVIEW',
          version: job.version + 1,
          pages: nextPages,
          totalPageBytes: nextTotalBytes,
          remoteBatch: null,
          lastError: null,
          finalizeAttemptId: null,
          finalizeIdempotencyKey: null,
          finalizeRequestHash: null,
          finalizeStartedAt: null,
          updatedAt: now.toISOString(),
        },
        storageOpts
      );
      return { jobId: validJobId, batchId, state: 'READY_FOR_REVIEW', leaseExpiresAt: null };
    },
    storageOpts
  );
}

async function readBoundedBinaryBody(request: Request, maxBytes: number): Promise<Buffer> {
  const rawLen = request.headers.get('content-length');
  if (rawLen !== null) {
    const trimmed = rawLen.trim();
    if (!/^\d+$/.test(trimmed)) {
      throw new ScannerRemoteHttpError(400, 'VALIDATION_ERROR', 'ترويسة Content-Length غير صالحة.');
    }
    const parsedLen = Number(trimmed);
    if (!Number.isSafeInteger(parsedLen) || parsedLen <= 0) {
      throw new ScannerRemoteHttpError(400, 'VALIDATION_ERROR', 'بيانات الصفحة المرفوعة فارغة.');
    }
    if (parsedLen > maxBytes) {
      throw new ScannerRemoteHttpError(413, 'PAYLOAD_TOO_LARGE', SPLIT_BATCH_GUIDANCE_AR, {
        faultCode: 'OVERSIZED_PAGE',
      });
    }
  }

  if (!request.body) {
    throw new ScannerRemoteHttpError(400, 'VALIDATION_ERROR', 'بيانات الصفحة المرفوعة فارغة.');
  }

  const reader = request.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ScannerRemoteHttpError(413, 'PAYLOAD_TOO_LARGE', SPLIT_BATCH_GUIDANCE_AR, {
          faultCode: 'OVERSIZED_PAGE',
        });
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore already released lock
    }
  }

  if (total === 0) {
    throw new ScannerRemoteHttpError(400, 'VALIDATION_ERROR', 'بيانات الصفحة المرفوعة فارغة.');
  }
  return Buffer.concat(chunks, total);
}

export async function uploadRemoteScannedPage(
  device: StoredRemoteDeviceRecord,
  jobId: string,
  request: Request,
  options?: RemoteServiceOptions
): Promise<{ pageId: string; duplicate: boolean }> {
  assertRemoteHelperPolicyEnabled(options);
  const db = getDb(options);
  const now = getNow(options);
  await assertRemoteHelperWritesAllowed(db, now);

  const validJobId = jobId.trim().toLowerCase();
  if (!UUID_RE.test(validJobId)) {
    throw new ScannerRemoteHttpError(400, 'VALIDATION_ERROR', 'معرف جلسة المسح غير صالح.');
  }

  const contentType = request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() ?? '';
  if (contentType !== 'image/png' && contentType !== 'image/jpeg') {
    throw new ScannerRemoteHttpError(
      400,
      'CORRUPT_PAGE_BYTES',
      'صيغة الصفحة المرفوعة غير مدعومة (المسموح PNG أو JPEG فقط).',
      { faultCode: 'CORRUPT_PAGE_BYTES' }
    );
  }

  const leaseId = request.headers.get('x-diwan-lease-id')?.trim().toLowerCase() ?? '';
  const batchId = request.headers.get('x-diwan-batch-id')?.trim().toLowerCase() ?? '';
  const rawSeq = request.headers.get('x-diwan-page-seq')?.trim() ?? '';
  const idemKey = request.headers.get('x-diwan-idempotency-key')?.trim() ?? '';
  const expectedSha = request.headers.get('x-diwan-page-sha256')?.trim().toLowerCase() ?? '';

  if (
    !UUID_RE.test(leaseId) ||
    !UUID_RE.test(batchId) ||
    !/^\d+$/.test(rawSeq) ||
    !IDEM_KEY_RE.test(idemKey) ||
    !SHA256_HEX_RE.test(expectedSha)
  ) {
    throw new ScannerRemoteHttpError(400, 'VALIDATION_ERROR', 'ترويسات رفع الصفحة الممسوحة غير صالحة.');
  }
  const pageSeq = Number.parseInt(rawSeq, 10);
  if (!Number.isInteger(pageSeq) || pageSeq < 1 || pageSeq > SCANNER_MAX_PAGES_PER_JOB) {
    throw new ScannerRemoteHttpError(400, 'VALIDATION_ERROR', 'ترتيب الصفحة الممسوحة غير صالح.');
  }

  const bytes = await readBoundedBinaryBody(request, MAX_DOCUMENT_BYTES);
  const actualSha = crypto.createHash('sha256').update(bytes).digest('hex');
  if (actualSha !== expectedSha) {
    throw new ScannerRemoteHttpError(
      400,
      'CORRUPT_PAGE_BYTES',
      'بصمة SHA-256 للصفحة المرفوعة لا تطابق محتوى الملف.',
      { faultCode: 'CORRUPT_PAGE_BYTES' }
    );
  }

  const detectedMime = detectDocumentMimeFromBytes(bytes);
  if (detectedMime !== 'image/png' && detectedMime !== 'image/jpeg') {
    throw new ScannerRemoteHttpError(
      400,
      'CORRUPT_PAGE_BYTES',
      'محتوى الصفحة الفعلي لا يطابق صورة PNG أو JPEG صالحة.',
      { faultCode: 'CORRUPT_PAGE_BYTES' }
    );
  }
  if (detectedMime !== contentType) {
    throw new ScannerRemoteHttpError(
      400,
      'CORRUPT_PAGE_BYTES',
      'صيغة الصفحة المعلنة (Content-Type) لا تطابق توقيع الملف الفعلي.',
      { faultCode: 'CORRUPT_PAGE_BYTES' }
    );
  }

  let dimensions: { widthPx: number; heightPx: number };
  try {
    dimensions = inspectImageDimensionsAndPixelBudget(bytes, detectedMime);
  } catch (err) {
    if (err instanceof ScannerAdapterError) {
      throw new ScannerRemoteHttpError(
        err.code === 'OVERSIZED_PAGE' ? 413 : 400,
        err.code === 'OVERSIZED_PAGE' ? 'PAYLOAD_TOO_LARGE' : 'CORRUPT_PAGE_BYTES',
        err.code === 'OVERSIZED_PAGE' ? SPLIT_BATCH_GUIDANCE_AR : err.messageAr,
        { faultCode: err.code }
      );
    }
    throw err;
  }

  const storageOpts = { storageRoot: options?.storageRoot };
  return await withScannerFileLock(
    `job:${validJobId}`,
    async () => {
      const job = await readScannerJobRecord(validJobId, storageOpts);
      if (!job) {
        throw new ScannerRemoteHttpError(404, 'NOT_FOUND', 'جلسة المسح غير موجودة.');
      }
      if (job.transport !== 'REMOTE_WINDOWS_HELPER' || job.deviceId !== device.deviceId) {
        throw new ScannerRemoteHttpError(403, 'FORBIDDEN', 'غير مصرح برفع صفحة لجلسة تخص جهازاً آخر.');
      }
      if (job.state !== 'CAPTURING') {
        throw new ScannerRemoteHttpError(
          409,
          'INVALID_STATE',
          'تم إيقاف أو إلغاء جلسة المسح ولا يمكن استقبال صفحات إضافية.'
        );
      }
      const rb = job.remoteBatch;
      if (!rb || rb.batchId !== batchId || rb.leaseId !== leaseId) {
        throw new ScannerRemoteHttpError(
          409,
          'LEASE_MISMATCH',
          'انتهت صلاحية حجز الدفعة أو لا يطابق الدفعة الحالية.'
        );
      }

      const nowMs = now.getTime();
      const leaseMs = rb.leaseExpiresAt ? Date.parse(rb.leaseExpiresAt) : NaN;
      const capMs =
        Date.parse(rb.claimedAt ?? rb.queuedAt) +
        computeRemoteBatchMaxTotalMs(rb.source, rb.maxPages);
      if (!Number.isFinite(leaseMs) || leaseMs <= nowMs || nowMs > capMs) {
        throw new ScannerRemoteHttpError(409, 'LEASE_EXPIRED', 'انتهت مهلة حجز دفعة المسح.');
      }

      const seqKey = String(pageSeq);
      const existingBySeq = rb.submittedPages[seqKey];
      const existingByIdem = Object.values(rb.submittedPages).find(
        (entry) => entry.idempotencyKey === idemKey
      );
      if (existingBySeq || existingByIdem) {
        const match = existingBySeq ?? existingByIdem!;
        if (
          match.pageSeq === pageSeq &&
          match.idempotencyKey === idemKey &&
          match.sha256 === actualSha
        ) {
          return { pageId: match.pageId, duplicate: true };
        }
        throw new ScannerRemoteHttpError(
          409,
          'IDEMPOTENCY_CONFLICT',
          'تعارض في مفتاح منع التكرار أو ترتيب الصفحة مع بيانات مختلفة.'
        );
      }

      const pendingEntries = Object.values(rb.submittedPages);
      if (rb.targetPageId) {
        if (pendingEntries.length + 1 > 1) {
          throw new ScannerRemoteHttpError(
            400,
            'VALIDATION_ERROR',
            'إعادة المسح تقبل صفحة واحدة فقط.'
          );
        }
      } else {
        if (pendingEntries.length + 1 > rb.maxPages) {
          throw new ScannerRemoteHttpError(
            400,
            'VALIDATION_ERROR',
            'عدد الصفحات المرفوعة يتجاوز الحد المسموح لهذه الدفعة.'
          );
        }
        if (job.pages.length + pendingEntries.length + 1 > SCANNER_MAX_PAGES_PER_JOB) {
          throw new ScannerRemoteHttpError(
            400,
            'VALIDATION_ERROR',
            `إجمالي صفحات الجلسة يتجاوز الحد الأقصى (${SCANNER_MAX_PAGES_PER_JOB} صفحة).`
          );
        }
      }

      const replacedBytes = rb.targetPageId
        ? (job.pages.find((p) => p.id === rb.targetPageId)?.sizeBytes ?? 0)
        : 0;
      const pendingBytes = pendingEntries.reduce((sum, p) => sum + p.sizeBytes, 0);
      const nextPageCount = rb.targetPageId
        ? job.pages.length
        : job.pages.length + pendingEntries.length + 1;
      const reservedOverhead = estimatePdfAssemblyOverheadBytes(nextPageCount);
      if (
        job.totalPageBytes - replacedBytes + pendingBytes + bytes.byteLength + reservedOverhead >
        MAX_DOCUMENT_BYTES
      ) {
        throw new ScannerRemoteHttpError(413, 'PAYLOAD_TOO_LARGE', SPLIT_BATCH_GUIDANCE_AR, {
          faultCode: 'OVERSIZED_PAGE',
        });
      }

      const pageId = crypto.randomUUID();
      const extension: 'png' | 'jpg' = detectedMime === 'image/png' ? 'png' : 'jpg';
      await writeScannerPageBytes(validJobId, pageId, extension, bytes, storageOpts);

      try {
        const entry: StoredRemoteSubmittedPage = {
          pageId,
          pageSeq,
          idempotencyKey: idemKey,
          sha256: actualSha,
          mimeType: detectedMime,
          extension,
          widthPx: dimensions.widthPx,
          heightPx: dimensions.heightPx,
          sizeBytes: bytes.byteLength,
          createdAt: now.toISOString(),
        };
        const renewedLeaseAt = new Date(
          Math.min(nowMs + REMOTE_BATCH_LEASE_TTL_MS, capMs)
        ).toISOString();
        await writeScannerJobRecord(
          {
            ...job,
            remoteBatch: {
              ...rb,
              capturedCount: Math.max(rb.capturedCount, pendingEntries.length + 1),
              leaseExpiresAt: renewedLeaseAt,
              submittedPages: {
                ...rb.submittedPages,
                [seqKey]: entry,
              },
            },
            updatedAt: now.toISOString(),
          },
          storageOpts
        );
        return { pageId, duplicate: false };
      } catch (err) {
        await deleteScannerPageFile(validJobId, pageId, extension, storageOpts).catch(() => {});
        throw err;
      }
    },
    storageOpts
  );
}
