import { getPrismaClient } from '@/lib/auth';
import { getEnv } from '@/lib/env';
import { recordAuditEvent } from '@/lib/audit';
import { verifyPassword, symmetricEncrypt, generateRandomString } from 'better-auth/crypto';
import { Actor, AuthenticationError } from './types';
import { assertAuthorized } from './authorize';
import { assertFreshStrongAuthSession } from './passkeys';
import { revokeAllRememberedBrowsersForUser } from './remembered-browsers';
import {
  ACCOUNT_MAX_FAILED_ATTEMPTS,
  isAccountLocked,
  isTwoFactorLocked,
  recordAccountAuthFailure,
  resetAccountAuthFailure,
  withUserAuthSerialization,
} from './lockout';

const MAX_FAILED_ATTEMPTS = ACCOUNT_MAX_FAILED_ATTEMPTS;

export async function regenerateRecoveryCodes(
  actor: Actor,
  currentPassword: string
): Promise<string[]> {
  if (!currentPassword || typeof currentPassword !== 'string' || currentPassword.trim().length === 0) {
    throw new AuthenticationError('INVALID_CREDENTIALS', 'كلمة المرور الحالية مطلوبة لتأكيد الهوية.');
  }

  if (currentPassword.length > 128) {
    throw new AuthenticationError('INVALID_CREDENTIALS', 'كلمة المرور الحالية غير صالحة.');
  }

  assertAuthorized(actor, 'MANAGE_SECURITY');

  const prisma = getPrismaClient();
  const env = getEnv();

  try {
    await assertFreshStrongAuthSession(
      actor.sessionId,
      actor.id,
      'يلزم إعادة تأكيد الهوية بكلمة المرور ورمز التحقق الثنائي قبل إعادة توليد رموز الاسترداد.'
    );
  } catch (err) {
    if (err instanceof AuthenticationError && err.code === 'SESSION_NOT_FRESH') {
      await recordAuditEvent(prisma, {
        userId: actor.id,
        action: 'REJECT_RECOVERY_CODE_REGENERATION',
        entityType: 'User',
        entityId: actor.id,
        changedFields: { reason: 'SESSION_NOT_FRESH' },
      }).catch(() => {});
    }
    throw err;
  }

  interface TwoFactorRow {
    id: string;
    userId: string;
    secret: string;
    backupCodes: string;
    failedVerificationCount: number;
    lockedUntil: Date | null;
    verified: boolean;
  }

  type TxResult =
    | { status: 'NO_MFA' }
    | { status: 'LOCKED' }
    | { status: 'NO_ACCOUNT' }
    | { status: 'INVALID_PASSWORD'; shouldLock: boolean; remainingAttempts: number }
    | { status: 'SUCCESS'; freshBackupCodes: string[] };

  const outcome = await withUserAuthSerialization(actor.id, async (): Promise<TxResult> => {
    if ((await isAccountLocked(actor.id)) || (await isTwoFactorLocked(actor.id))) {
      return { status: 'LOCKED' };
    }

    const txOutcome = await prisma.$transaction(async (tx): Promise<
      | { status: 'NO_MFA' }
      | { status: 'LOCKED' }
      | { status: 'NO_ACCOUNT' }
      | { status: 'INVALID_PASSWORD' }
      | { status: 'SUCCESS'; freshBackupCodes: string[] }
    > => {
      // Lock user row first to maintain canonical user -> twoFactor lock ordering.
      await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id
        FROM "user"
        WHERE id = ${actor.id}
        FOR UPDATE
      `;

      // Acquire row-level lock on twoFactor record to serialize concurrent attempts (R09)
      const rows = await tx.$queryRaw<TwoFactorRow[]>`
        SELECT id, "userId", secret, "backupCodes", "failedVerificationCount", "lockedUntil", verified
        FROM "twoFactor"
        WHERE "userId" = ${actor.id}
        ORDER BY id ASC
        LIMIT 1
        FOR UPDATE
      `;

      const twoFactorRecord = rows[0];
      if (!twoFactorRecord || !twoFactorRecord.verified) {
        return { status: 'NO_MFA' };
      }

      const now = new Date();
      if (twoFactorRecord.lockedUntil && new Date(twoFactorRecord.lockedUntil) > now) {
        return { status: 'LOCKED' };
      }

      const account = await tx.account.findFirst({
        where: {
          userId: actor.id,
          providerId: 'credential',
        },
        orderBy: { id: 'asc' },
      });

      if (!account || !account.password) {
        return { status: 'NO_ACCOUNT' };
      }

      const isValid = await verifyPassword({
        hash: account.password,
        password: currentPassword,
      });

      if (!isValid) {
        return { status: 'INVALID_PASSWORD' };
      }

      await resetAccountAuthFailure(actor.id, tx);

      const freshBackupCodes: string[] = Array.from({ length: 10 }).map(() => {
        const raw = generateRandomString(10, 'a-z', '0-9', 'A-Z');
        return `${raw.slice(0, 5)}-${raw.slice(5)}`;
      });

      const encryptedBackupCodes = await symmetricEncrypt({
        key: env.BETTER_AUTH_SECRET,
        data: JSON.stringify(freshBackupCodes),
      });

      await tx.twoFactor.update({
        where: { id: twoFactorRecord.id },
        data: {
          backupCodes: encryptedBackupCodes,
          failedVerificationCount: 0,
          lockedUntil: null,
        },
      });

      await revokeAllRememberedBrowsersForUser(actor.id, {
        tx,
        keepSessionId: actor.sessionId,
        actorId: actor.id,
        action: 'REVOKE_ALL_REMEMBERED_BROWSERS',
        reason: 'RECOVERY_CODES_REGENERATED',
        now,
      });

      await recordAuditEvent(tx, {
        userId: actor.id,
        action: 'REGENERATE_RECOVERY_CODES',
        entityType: 'User',
        entityId: actor.id,
      });
      return {
        status: 'SUCCESS',
        freshBackupCodes,
      };
    });

    if (txOutcome.status === 'INVALID_PASSWORD') {
      const failure = await prisma.$transaction(async (failureTx) => {
        const recorded = await recordAccountAuthFailure(actor.id, failureTx);
        await recordAuditEvent(failureTx, {
          userId: actor.id,
          action: 'REJECT_RECOVERY_CODE_REGENERATION',
          entityType: 'User',
          entityId: actor.id,
          changedFields: { locked: recorded.locked },
        });
        return recorded;
      });
      return {
        status: 'INVALID_PASSWORD',
        shouldLock: failure.locked,
        remainingAttempts: failure.remainingAttempts,
      };
    }

    return txOutcome;
  });

  if (outcome.status === 'NO_MFA') {
    throw new AuthenticationError(
      'MFA_REQUIRED',
      'لم يتم العثور على إعدادات التحقق الثنائي لهذا الحساب.'
    );
  }

  if (outcome.status === 'LOCKED') {
    throw new AuthenticationError(
      'RATE_LIMITED',
      `تم تجاوز الحد الأقصى للمحاولات غير الصحيحة (${MAX_FAILED_ATTEMPTS} محاولات). تم قفل الإجراء مؤقتاً لمدة 15 دقيقة.`
    );
  }

  if (outcome.status === 'NO_ACCOUNT') {
    throw new AuthenticationError('INVALID_CREDENTIALS', 'لا يمكن التحقق من بيانات الدخول.');
  }

  if (outcome.status === 'INVALID_PASSWORD') {
    if (outcome.shouldLock) {
      throw new AuthenticationError(
        'RATE_LIMITED',
        `تم تجاوز الحد الأقصى للمحاولات غير الصحيحة (${MAX_FAILED_ATTEMPTS} محاولات). تم قفل الإجراء مؤقتاً لمدة 15 دقيقة.`
      );
    }

    throw new AuthenticationError(
      'INVALID_CREDENTIALS',
      `كلمة المرور الحالية غير صحيحة. المحاولات المتبقية: ${outcome.remainingAttempts}.`,
      outcome.remainingAttempts
    );
  }

  return outcome.freshBackupCodes;
}
