import { randomBytes, randomUUID } from 'node:crypto';
import { getAuthenticatorName } from '@better-auth/passkey';
import { base32 } from '@better-auth/utils/base32';
import { createOTP } from '@better-auth/utils/otp';
import { verifyPassword, symmetricDecrypt } from 'better-auth/crypto';
import { getPrismaClient } from '@/lib/auth';
import { getEnv } from '@/lib/env';
import { recordAuditEvent } from '@/lib/audit';
import { parseAndValidateOtp } from './otp-input';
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

/**
 * Returns session creation time and freshness deadline for passkey management step-up checks.
 */
export async function getSessionFreshnessInfo(
  sessionId: string,
  userId: string
): Promise<{ isFresh: boolean; createdAt: Date; freshUntil: Date } | null> {
  const prisma = getPrismaClient();
  const session = await prisma.session.findFirst({
    where: { id: sessionId, userId },
    select: { createdAt: true },
  });
  if (!session) {
    return null;
  }
  const createdAt = new Date(session.createdAt);
  const freshUntil = new Date(createdAt.getTime() + PASSKEY_FRESH_AUTH_WINDOW_MS);
  return {
    isFresh: Date.now() - createdAt.getTime() < PASSKEY_FRESH_AUTH_WINDOW_MS,
    createdAt,
    freshUntil,
  };
}

/**
 * Enforces recent authentication before sensitive passkey enrollment or removal.
 */
export async function assertFreshSessionForPasskeyManagement(
  sessionId: string,
  userId: string
): Promise<void> {
  const info = await getSessionFreshnessInfo(sessionId, userId);
  if (!info) {
    throw new AuthenticationError('UNAUTHENTICATED', 'جلسة غير صالحة أو تم إنهاؤها.');
  }
  if (!info.isFresh) {
    throw new AuthenticationError(
      'SESSION_NOT_FRESH',
      'يلزم إعادة تأكيد الهوية بكلمة المرور ورمز التحقق الثنائي قبل إدارة مفاتيح المرور.'
    );
  }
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
      const expiresAt = new Date(now.getTime() + PASSKEY_SESSION_LIFETIME_MS);
      const sessionId = randomUUID();
      const sessionToken = randomBytes(32).toString('base64url');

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

      await tx.session.deleteMany({
        where: { id: actor.sessionId, userId: actor.id },
      });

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
          freshUntil: new Date(now.getTime() + PASSKEY_FRESH_AUTH_WINDOW_MS),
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
