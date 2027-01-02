import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { getAuthenticatorName } from '@better-auth/passkey';
import { base32 } from '@better-auth/utils/base32';
import { createOTP } from '@better-auth/utils/otp';
import { verifyPassword, symmetricDecrypt } from 'better-auth/crypto';
import { getPrismaClient } from '@/lib/auth';
import { getEnv } from '@/lib/env';
import { recordAuditEvent } from '@/lib/audit';
import { parseAndValidateOtp } from './otp-input';
import {
  clearPasskeyUvSessionMarker,
  isPasskeyUvSession,
  isRememberedBrowserWithinCap,
} from './remembered-browsers';
import {
  ACCOUNT_MAX_FAILED_ATTEMPTS,
  isAccountLocked,
  isTwoFactorLocked,
  recordAccountAuthFailure,
  resetAccountAuthFailure,
  withUserAuthSerialization,
} from './lockout';
import { Actor, AuthenticationError } from './types';

export const PASSKEY_FRESH_AUTH_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
export const PASSKEY_SESSION_LIFETIME_MS = 12 * 60 * 60 * 1000; // 12 hours
export const PASSKEY_MAX_NAME_LENGTH = 80;
export const STRONG_AUTH_PROOF_PREFIX = 'strong-auth-proof:';

export type StrongAuthMethod = 'password_totp' | 'password';

export interface StrongAuthProofPayload {
  userId: string;
  credentialVersion: number;
  method: StrongAuthMethod;
  verifiedAt: string;
  freshUntil: string;
}

/**
 * Records an explicit server-side proof of recent strong authentication for a session.
 * Uses the existing indexed public.verification table with zero schema migration.
 */
export async function recordStrongAuthProof(
  client: Prisma.TransactionClient | ReturnType<typeof getPrismaClient>,
  input: {
    sessionId: string;
    userId: string;
    credentialVersion: number;
    method: StrongAuthMethod;
    verifiedAt: Date;
    freshUntil: Date;
  }
): Promise<void> {
  if (!input.sessionId || input.sessionId.startsWith('rb:')) {
    throw new Error('Cannot record strong-auth proof for invalid or resumed session.');
  }
  const verifiedAtMs = input.verifiedAt.getTime();
  const freshUntilMs = input.freshUntil.getTime();
  if (
    !Number.isFinite(verifiedAtMs) ||
    !Number.isFinite(freshUntilMs) ||
    freshUntilMs < verifiedAtMs ||
    freshUntilMs - verifiedAtMs > PASSKEY_FRESH_AUTH_WINDOW_MS
  ) {
    throw new Error('Invalid strong-auth proof freshness window.');
  }

  const identifier = `${STRONG_AUTH_PROOF_PREFIX}${input.sessionId}`;
  const payload: StrongAuthProofPayload = {
    userId: input.userId,
    credentialVersion: input.credentialVersion,
    method: input.method,
    verifiedAt: input.verifiedAt.toISOString(),
    freshUntil: input.freshUntil.toISOString(),
  };

  await client.verification.deleteMany({ where: { identifier } });
  await client.verification.create({
    data: {
      id: randomUUID(),
      identifier,
      value: JSON.stringify(payload),
      expiresAt: input.freshUntil,
    },
  });
}

/**
 * Deletes strong-auth proof markers for the given session IDs (ignoring rb:* pseudo-IDs).
 */
export async function clearStrongAuthProofs(
  client: Prisma.TransactionClient | ReturnType<typeof getPrismaClient>,
  sessionIds: readonly string[]
): Promise<void> {
  const identifiers = Array.from(
    new Set(
      sessionIds
        .filter(
          (sid): sid is string =>
            typeof sid === 'string' && sid.length > 0 && !sid.startsWith('rb:')
        )
        .map((sid) => `${STRONG_AUTH_PROOF_PREFIX}${sid}`)
    )
  );
  if (identifiers.length === 0) {
    return;
  }
  await client.verification.deleteMany({
    where: { identifier: { in: identifiers } },
  });
}

export interface SafePasskeySummary {
  id: string;
  name: string | null;
  deviceType: string;
  backedUp: boolean;
  transports: string[];
  createdAt: Date | null;
  providerLabel: string | null;
}

export interface SerializedPasskeySummary {
  id: string;
  name: string | null;
  deviceType: string;
  backedUp: boolean;
  transports: string[];
  createdAt: string | null;
  providerLabel: string | null;
}

interface RawPasskeyRow {
  id: string;
  name: string | null;
  deviceType: string;
  backedUp: boolean;
  transports: string | null;
  createdAt: Date | null;
  aaguid: string | null;
}

/**
 * Strips raw credential material (publicKey, credentialID, counter) so management
 * endpoints and UI props expose only safe non-secret metadata.
 */
export function sanitizePasskeyRecord(row: RawPasskeyRow): SafePasskeySummary {
  const transports =
    typeof row.transports === 'string' && row.transports.trim().length > 0
      ? row.transports
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean)
      : [];
  return {
    id: row.id,
    name: row.name ?? null,
    deviceType: row.deviceType,
    backedUp: Boolean(row.backedUp),
    transports,
    createdAt: row.createdAt ?? null,
    providerLabel: getAuthenticatorName(row.aaguid) ?? null,
  };
}

export function serializePasskeySummary(summary: SafePasskeySummary): SerializedPasskeySummary {
  return {
    ...summary,
    createdAt: summary.createdAt ? summary.createdAt.toISOString() : null,
  };
}

/**
 * Lists sanitized passkey metadata owned exclusively by the specified userId.
 */
export async function listUserPasskeys(userId: string): Promise<SafePasskeySummary[]> {
  const prisma = getPrismaClient();
  const rows = await prisma.passkey.findMany({
    where: { userId },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: {
      id: true,
      name: true,
      deviceType: true,
      backedUp: true,
      transports: true,
      createdAt: true,
      aaguid: true,
    },
  });
  return rows.map(sanitizePasskeyRecord);
}

export type PasskeyAssertionCheckResult =
  | { ok: true; userPresent: true; userVerified: true }
  | {
      ok: false;
      reason:
        | 'INVALID_FORMAT'
        | 'UP_REQUIRED'
        | 'UV_REQUIRED'
        | 'RP_ID_MISMATCH'
        | 'TYPE_MISMATCH'
        | 'ORIGIN_MISMATCH';
    };

function decodeBase64Url(input: unknown): Buffer | null {
  if (typeof input !== 'string' || !input.trim()) {
    return null;
  }
  const clean = input.trim();
  if (!/^[A-Za-z0-9_-]+=*$/.test(clean)) {
    return null;
  }
  try {
    return Buffer.from(clean, 'base64url');
  } catch {
    return null;
  }
}

/**
 * Defense-in-depth server-side assertion inspection before Better Auth executes.
 * Verifies WebAuthn authenticatorData length (>= 37 bytes), UP (0x01) and UV (0x04) flags,
 * SHA-256 RP ID hash, clientDataJSON type ('webauthn.get'), and exact origin membership.
 * Cryptographic signature verification remains enforced by @simplewebauthn/server inside Better Auth.
 */
export function verifyPasskeyAssertionServerSide(input: {
  response: Record<string, unknown>;
  expectedRpId: string;
  allowedOrigins: readonly string[];
}): PasskeyAssertionCheckResult {
  const nested = input.response.response;
  if (!nested || typeof nested !== 'object' || Array.isArray(nested)) {
    return { ok: false, reason: 'INVALID_FORMAT' };
  }
  const assertion = nested as Record<string, unknown>;
  const authData = decodeBase64Url(assertion.authenticatorData);
  const clientDataBytes = decodeBase64Url(assertion.clientDataJSON);
  if (!authData || authData.length < 37 || !clientDataBytes || clientDataBytes.length === 0) {
    return { ok: false, reason: 'INVALID_FORMAT' };
  }

  let clientData: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(clientDataBytes.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, reason: 'INVALID_FORMAT' };
    }
    clientData = parsed as Record<string, unknown>;
  } catch {
    return { ok: false, reason: 'INVALID_FORMAT' };
  }

  if (clientData.type !== 'webauthn.get') {
    return { ok: false, reason: 'TYPE_MISMATCH' };
  }

  if (
    typeof clientData.origin !== 'string' ||
    !input.allowedOrigins.includes(clientData.origin)
  ) {
    return { ok: false, reason: 'ORIGIN_MISMATCH' };
  }

  const expectedRpHash = createHash('sha256')
    .update(input.expectedRpId, 'utf8')
    .digest();
  const actualRpHash = authData.subarray(0, 32);
  if (
    actualRpHash.length !== expectedRpHash.length ||
    !timingSafeEqual(actualRpHash, expectedRpHash)
  ) {
    return { ok: false, reason: 'RP_ID_MISMATCH' };
  }

  const flags = authData[32] ?? 0;
  if ((flags & 0x01) === 0) {
    return { ok: false, reason: 'UP_REQUIRED' };
  }
  if ((flags & 0x04) === 0) {
    return { ok: false, reason: 'UV_REQUIRED' };
  }

  return { ok: true, userPresent: true, userVerified: true };
}

/**
 * Returns session creation time and freshness deadline for sensitive step-up checks.
 * Fail-closed: freshness requires an explicit, valid server-side strong-auth proof row.
 * Never infers freshness from session.createdAt.
 */
export async function getSessionFreshnessInfo(
  sessionId: string,
  userId: string,
  now: Date = new Date(),
  client?: Prisma.TransactionClient,
): Promise<{ isFresh: boolean; createdAt: Date; freshUntil: Date | null } | null> {
  if (sessionId.startsWith('rb:')) {
    return { isFresh: false, createdAt: now, freshUntil: null };
  }
  const prisma = client ?? getPrismaClient();
  const session = await prisma.session.findFirst({
    where: { id: sessionId, userId },
    select: {
      createdAt: true,
      credentialVersion: true,
      user: {
        select: {
          role: true,
          twoFactorEnabled: true,
          credentialVersion: true,
        },
      },
      rememberedBrowserSession: {
        select: { freshUntil: true },
      },
    },
  });
  if (!session) {
    return null;
  }
  const createdAt = new Date(session.createdAt);
  if (await isPasskeyUvSession(sessionId, client)) {
    return { isFresh: false, createdAt, freshUntil: null };
  }

  const row = await prisma.verification.findFirst({
    where: { identifier: `${STRONG_AUTH_PROOF_PREFIX}${sessionId}` },
    orderBy: { createdAt: 'desc' },
    select: { value: true, expiresAt: true },
  });
  if (!row) {
    return { isFresh: false, createdAt, freshUntil: null };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(row.value);
  } catch {
    return { isFresh: false, createdAt, freshUntil: null };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { isFresh: false, createdAt, freshUntil: null };
  }

  const proof = parsed as Partial<StrongAuthProofPayload>;
  if (
    proof.userId !== userId ||
    typeof proof.credentialVersion !== 'number' ||
    !Number.isInteger(proof.credentialVersion) ||
    proof.credentialVersion !== session.credentialVersion ||
    proof.credentialVersion !== session.user.credentialVersion
  ) {
    return { isFresh: false, createdAt, freshUntil: null };
  }

  const requiresMfa = session.user.role === 'OWNER' || session.user.twoFactorEnabled === true;
  if (requiresMfa) {
    if (proof.method !== 'password_totp') {
      return { isFresh: false, createdAt, freshUntil: null };
    }
  } else if (proof.method !== 'password' && proof.method !== 'password_totp') {
    return { isFresh: false, createdAt, freshUntil: null };
  }

  if (typeof proof.verifiedAt !== 'string' || typeof proof.freshUntil !== 'string') {
    return { isFresh: false, createdAt, freshUntil: null };
  }
  const verifiedAtMs = Date.parse(proof.verifiedAt);
  const freshUntilMs = Date.parse(proof.freshUntil);
  const rowExpiresAtMs = new Date(row.expiresAt).getTime();
  if (
    !Number.isFinite(verifiedAtMs) ||
    !Number.isFinite(freshUntilMs) ||
    !Number.isFinite(rowExpiresAtMs) ||
    verifiedAtMs > freshUntilMs ||
    freshUntilMs - verifiedAtMs > PASSKEY_FRESH_AUTH_WINDOW_MS
  ) {
    return { isFresh: false, createdAt, freshUntil: null };
  }

  let effectiveFreshUntilMs = Math.min(freshUntilMs, rowExpiresAtMs);
  if (session.rememberedBrowserSession) {
    if (session.rememberedBrowserSession.freshUntil === null) {
      return { isFresh: false, createdAt, freshUntil: null };
    }
    const rbFreshUntilMs = new Date(session.rememberedBrowserSession.freshUntil).getTime();
    if (!Number.isFinite(rbFreshUntilMs)) {
      return { isFresh: false, createdAt, freshUntil: null };
    }
    effectiveFreshUntilMs = Math.min(effectiveFreshUntilMs, rbFreshUntilMs);
  }

  return {
    isFresh: now.getTime() < effectiveFreshUntilMs,
    createdAt,
    freshUntil: new Date(effectiveFreshUntilMs),
  };
}

/**
 * Enforces recent strong-auth provenance before sensitive account security operations.
 */
export async function assertFreshStrongAuthSession(
  sessionId: string,
  userId: string,
  message = 'يلزم إعادة تأكيد الهوية بكلمة المرور ورمز التحقق الثنائي قبل متابعة هذا الإجراء.'
): Promise<void> {
  const info = await getSessionFreshnessInfo(sessionId, userId);
  if (!info) {
    throw new AuthenticationError('UNAUTHENTICATED', 'جلسة غير صالحة أو تم إنهاؤها.');
  }
  if (!info.isFresh) {
    throw new AuthenticationError('SESSION_NOT_FRESH', message);
  }
}

/**
 * Enforces recent authentication before sensitive passkey enrollment or removal.
 */
export async function assertFreshSessionForPasskeyManagement(
  sessionId: string,
  userId: string
): Promise<void> {
  await assertFreshStrongAuthSession(
    sessionId,
    userId,
    'يلزم إعادة تأكيد الهوية بكلمة المرور ورمز التحقق الثنائي قبل إدارة مفاتيح المرور.'
  );
}

export interface ReauthenticateInput {
  currentPassword: string;
  totpCode?: string;
  ipAddress?: string | null;
  userAgent?: string | null;
}

export interface ReauthenticateResult {
  sessionId: string;
  sessionToken: string;
  createdAt: Date;
  expiresAt: Date;
  freshUntil: Date;
}

interface TwoFactorRow {
  id: string;
  userId: string;
  secret: string;
  verified: boolean;
  lockedUntil: Date | null;
}

/**
 * Performs server-side step-up reauthentication (password + mandatory TOTP for OWNER / 2FA users)
 * and atomically rotates the caller's session to a fresh session row under the existing
 * credentialVersion and lockout budget.
 */
export async function reauthenticateForFreshSession(
  actor: Actor,
  input: ReauthenticateInput
): Promise<ReauthenticateResult> {
  const currentPassword = input.currentPassword;
  if (!currentPassword || typeof currentPassword !== 'string' || currentPassword.length > 128) {
    throw new AuthenticationError('INVALID_CREDENTIALS', 'كلمة المرور الحالية مطلوبة.');
  }

  const prisma = getPrismaClient();
  const env = getEnv();

  type Outcome =
    | { status: 'LOCKED' }
    | { status: 'NO_USER' }
    | { status: 'MFA_REQUIRED' }
    | { status: 'INVALID_OTP_FORMAT'; message: string }
    | { status: 'INVALID_CREDENTIAL'; shouldLock: boolean; remainingAttempts: number }
    | { status: 'SUCCESS'; result: ReauthenticateResult };

  const outcome = await withUserAuthSerialization(actor.id, async (): Promise<Outcome> => {
    if ((await isAccountLocked(actor.id)) || (await isTwoFactorLocked(actor.id))) {
      return { status: 'LOCKED' };
    }

    const txOutcome = await prisma.$transaction(async (tx): Promise<
      | { status: 'LOCKED' }
      | { status: 'NO_USER' }
      | { status: 'MFA_REQUIRED' }
      | { status: 'INVALID_OTP_FORMAT'; message: string }
      | { status: 'INVALID_CREDENTIAL' }
      | { status: 'SUCCESS'; result: ReauthenticateResult }
    > => {
      const userRows = await tx.$queryRaw<
        Array<{
          id: string;
          role: string;
          twoFactorEnabled: boolean | null;
          credentialVersion: number;
        }>
      >`
        SELECT id, role, "twoFactorEnabled", "credentialVersion"
        FROM "user"
        WHERE id = ${actor.id}
        FOR UPDATE
      `;
      const user = userRows[0];
      if (!user) {
        return { status: 'NO_USER' };
      }

      const account = await tx.account.findFirst({
        where: { userId: actor.id, providerId: 'credential' },
        orderBy: { id: 'asc' },
        select: { password: true },
      });
      if (!account || !account.password) {
        return { status: 'INVALID_CREDENTIAL' };
      }

      const passwordValid = await verifyPassword({
        hash: account.password,
        password: currentPassword,
      });
      if (!passwordValid) {
        return { status: 'INVALID_CREDENTIAL' };
      }

      const requiresMfa = user.role === 'OWNER' || user.twoFactorEnabled === true;
      if (requiresMfa) {
        const tfRows = await tx.$queryRaw<TwoFactorRow[]>`
          SELECT id, "userId", secret, verified, "lockedUntil"
          FROM "twoFactor"
          WHERE "userId" = ${actor.id}
          ORDER BY id ASC
          LIMIT 1
          FOR UPDATE
        `;
        const tfRecord = tfRows[0];
        if (!tfRecord || !tfRecord.verified) {
          return { status: 'MFA_REQUIRED' };
        }
        if (tfRecord.lockedUntil && new Date(tfRecord.lockedUntil) > new Date()) {
          return { status: 'LOCKED' };
        }

        const parsedOtp = parseAndValidateOtp(input.totpCode ?? '');
        if (!parsedOtp.valid) {
          return { status: 'INVALID_OTP_FORMAT', message: parsedOtp.message };
        }

        let decryptedSecret: string;
        try {
          decryptedSecret = await symmetricDecrypt({
            key: env.BETTER_AUTH_SECRET,
            data: tfRecord.secret,
          });
        } catch {
          return { status: 'MFA_REQUIRED' };
        }
        const rawBase32 = decryptedSecret.startsWith('base32:')
          ? decryptedSecret.slice(7)
          : decryptedSecret;
        const secretBytes = base32.decode(rawBase32.toUpperCase());
        const verifier = createOTP(secretBytes, { period: 30, digits: 6 });
        const totpValid = await verifier.verify(parsedOtp.normalizedCode);
        if (!totpValid) {
          return { status: 'INVALID_CREDENTIAL' };
        }
      }

      await resetAccountAuthFailure(actor.id, tx);

      const now = new Date();
      const freshUntil = new Date(now.getTime() + PASSKEY_FRESH_AUTH_WINDOW_MS);
      const sessionId = randomUUID();
      const sessionToken = randomBytes(32).toString('base64url');

      let activeGrantId: string | null = null;
      let expiresAt = new Date(now.getTime() + PASSKEY_SESSION_LIFETIME_MS);

      if (actor.sessionId.startsWith('rb:')) {
        const candidateGrantId = actor.rememberedBrowserId ?? actor.sessionId.slice(3);
        const grant = await tx.rememberedBrowser.findUnique({
          where: { id: candidateGrantId },
          select: {
            id: true,
            userId: true,
            credentialVersion: true,
            createdAt: true,
            expiresAt: true,
            revokedAt: true,
          },
        });
        if (
          grant &&
          grant.userId === actor.id &&
          grant.credentialVersion === user.credentialVersion &&
          isRememberedBrowserWithinCap(grant, now.getTime())
        ) {
          activeGrantId = grant.id;
          expiresAt = new Date(
            Math.min(now.getTime() + PASSKEY_SESSION_LIFETIME_MS, grant.expiresAt.getTime())
          );
        }
      } else {
        const existingLink = await tx.rememberedBrowserSession.findUnique({
          where: { sessionId: actor.sessionId },
          select: {
            rememberedBrowser: {
              select: {
                id: true,
                userId: true,
                credentialVersion: true,
                createdAt: true,
                expiresAt: true,
                revokedAt: true,
              },
            },
          },
        });
        const grant = existingLink?.rememberedBrowser;
        if (
          grant &&
          grant.userId === actor.id &&
          grant.credentialVersion === user.credentialVersion &&
          isRememberedBrowserWithinCap(grant, now.getTime())
        ) {
          activeGrantId = grant.id;
          expiresAt = new Date(
            Math.min(now.getTime() + PASSKEY_SESSION_LIFETIME_MS, grant.expiresAt.getTime())
          );
        }
      }

      await tx.session.create({
        data: {
          id: sessionId,
          token: sessionToken,
          userId: actor.id,
          credentialVersion: user.credentialVersion,
          expiresAt,
          createdAt: now,
          updatedAt: now,
          ipAddress: input.ipAddress ?? null,
          userAgent: input.userAgent ?? null,
        },
      });

      if (activeGrantId) {
        await tx.rememberedBrowserSession.create({
          data: {
            sessionId,
            rememberedBrowserId: activeGrantId,
            freshUntil,
            createdAt: now,
          },
        });
      }

      await recordStrongAuthProof(tx, {
        sessionId,
        userId: actor.id,
        credentialVersion: user.credentialVersion,
        method: requiresMfa ? 'password_totp' : 'password',
        verifiedAt: now,
        freshUntil,
      });

      if (!actor.sessionId.startsWith('rb:')) {
        await clearStrongAuthProofs(tx, [actor.sessionId]);
        await clearPasskeyUvSessionMarker(tx, actor.sessionId);
        await tx.session.deleteMany({
          where: { id: actor.sessionId, userId: actor.id },
        });
      }

      await recordAuditEvent(tx, {
        userId: actor.id,
        action: 'STEP_UP_REAUTHENTICATE',
        entityType: 'User',
        entityId: actor.id,
        changedFields: { method: requiresMfa ? 'password_totp' : 'password' },
      });

      return {
        status: 'SUCCESS',
        result: {
          sessionId,
          sessionToken,
          createdAt: now,
          expiresAt,
          freshUntil,
        },
      };
    });

    if (txOutcome.status === 'INVALID_CREDENTIAL') {
      const failure = await prisma.$transaction(async (failureTx) => {
        const recorded = await recordAccountAuthFailure(actor.id, failureTx);
        await recordAuditEvent(failureTx, {
          userId: actor.id,
          action: 'REJECT_STEP_UP_REAUTH',
          entityType: 'User',
          entityId: actor.id,
          changedFields: { locked: recorded.locked },
        });
        return recorded;
      });
      return {
        status: 'INVALID_CREDENTIAL',
        shouldLock: failure.locked,
        remainingAttempts: failure.remainingAttempts,
      };
    }

    return txOutcome;
  });

  if (outcome.status === 'LOCKED') {
    throw new AuthenticationError(
      'RATE_LIMITED',
      `تم تجاوز الحد الأقصى للمحاولات غير الصحيحة (${ACCOUNT_MAX_FAILED_ATTEMPTS} محاولات). تم قفل الإجراء مؤقتاً لمدة 15 دقيقة.`
    );
  }
  if (outcome.status === 'NO_USER') {
    throw new AuthenticationError('UNAUTHENTICATED', 'المستخدم غير موجود.');
  }
  if (outcome.status === 'MFA_REQUIRED') {
    throw new AuthenticationError('MFA_REQUIRED', 'المصادقة الثنائية غير مكتملة لهذا الحساب.');
  }
  if (outcome.status === 'INVALID_OTP_FORMAT') {
    throw new AuthenticationError('INVALID_CREDENTIALS', outcome.message);
  }
  if (outcome.status === 'INVALID_CREDENTIAL') {
    if (outcome.shouldLock) {
      throw new AuthenticationError(
        'RATE_LIMITED',
        `تم تجاوز الحد الأقصى للمحاولات غير الصحيحة (${ACCOUNT_MAX_FAILED_ATTEMPTS} محاولات). تم قفل الإجراء مؤقتاً لمدة 15 دقيقة.`
      );
    }
    throw new AuthenticationError(
      'INVALID_CREDENTIALS',
      `بيانات تأكيد الهوية غير صحيحة. المحاولات المتبقية: ${outcome.remainingAttempts}.`,
      outcome.remainingAttempts
    );
  }

  return outcome.result;
}
