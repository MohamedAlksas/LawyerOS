import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { getPrismaClient } from '@/lib/auth';

export const ACCOUNT_MAX_FAILED_ATTEMPTS = 5;
export const ACCOUNT_LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 minutes
const PASSWORD_LOCKOUT_IDENTIFIER_PREFIX = 'password-lockout:';
const SIGN_IN_LOCKOUT_IDENTIFIER_PREFIX = 'sign-in-lockout:';
const PASSWORD_LOCKOUT_RETENTION_MS = 24 * 60 * 60 * 1000;

interface PasswordLockoutState {
  attempts: number;
  lockedUntil: string | null;
}

function getLockoutIdentifier(userId: string): string {
  return `${PASSWORD_LOCKOUT_IDENTIFIER_PREFIX}${userId}`;
}

function normalizeLockoutClientIp(clientIp?: string | null): string {
  const trimmed = typeof clientIp === 'string' ? clientIp.trim().toLowerCase() : '';
  return trimmed.length > 0 ? trimmed.slice(0, 128) : 'unknown';
}

function getSignInLockoutIdentifier(userId: string, clientIp?: string | null): string {
  return `${SIGN_IN_LOCKOUT_IDENTIFIER_PREFIX}${userId}:${normalizeLockoutClientIp(clientIp)}`;
}

function parseLockoutState(raw: string | null | undefined): PasswordLockoutState {
  if (!raw) return { attempts: 0, lockedUntil: null };
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      return { attempts: 0, lockedUntil: null };
    }
    const obj = parsed as { attempts?: unknown; lockedUntil?: unknown };
    const attempts =
      typeof obj.attempts === 'number' && Number.isInteger(obj.attempts) && obj.attempts >= 0
        ? obj.attempts
        : 0;
    const lockedUntil = typeof obj.lockedUntil === 'string' ? obj.lockedUntil : null;
    return { attempts, lockedUntil };
  } catch {
    return { attempts: 0, lockedUntil: null };
  }
}

async function isIdentifierLocked(identifier: string): Promise<boolean> {
  const prisma = getPrismaClient();
  const record = await prisma.verification.findFirst({
    where: { identifier },
    orderBy: { updatedAt: 'desc' },
    select: { value: true, expiresAt: true },
  });
  const state = parseLockoutState(record?.value);
  return Boolean(state.lockedUntil && new Date(state.lockedUntil) > new Date());
}

export async function isAccountLocked(userId: string): Promise<boolean> {
  return isIdentifierLocked(getLockoutIdentifier(userId));
}

export async function isSignInLocked(userId: string, clientIp?: string | null): Promise<boolean> {
  return isIdentifierLocked(getSignInLockoutIdentifier(userId, clientIp));
}

export async function isTwoFactorLocked(userId: string): Promise<boolean> {
  const prisma = getPrismaClient();
  const tf = await prisma.twoFactor.findFirst({
    where: { userId },
    orderBy: { id: 'asc' },
    select: { lockedUntil: true },
  });
  return Boolean(tf?.lockedUntil && new Date(tf.lockedUntil) > new Date());
}

async function recordIdentifierAuthFailure(
  userId: string,
  identifier: string,
  tx?: Prisma.TransactionClient
): Promise<{ hasRecord: boolean; locked: boolean; remainingAttempts: number }> {
  const execute = async (client: Prisma.TransactionClient) => {
    const rows = await client.$queryRaw<Array<{ id: string }>>`
      SELECT id
      FROM "user"
      WHERE id = ${userId}
      FOR UPDATE
    `;
    if (!rows[0]) {
      return { hasRecord: false, locked: false, remainingAttempts: ACCOUNT_MAX_FAILED_ATTEMPTS };
    }

    const existing = await client.verification.findFirst({
      where: { identifier },
      orderBy: { updatedAt: 'desc' },
      select: { id: true, value: true, expiresAt: true },
    });
    const state = parseLockoutState(existing?.value);
    const now = new Date();
    if (state.lockedUntil && new Date(state.lockedUntil) > now) {
      return { hasRecord: true, locked: true, remainingAttempts: 0 };
    }

    const isRetentionExpired = Boolean(existing?.expiresAt && new Date(existing.expiresAt) <= now);
    const currentCount = state.lockedUntil || isRetentionExpired ? 0 : state.attempts;
    const newCount = currentCount + 1;
    const shouldLock = newCount >= ACCOUNT_MAX_FAILED_ATTEMPTS;
    const lockUntil = shouldLock ? new Date(now.getTime() + ACCOUNT_LOCKOUT_DURATION_MS) : null;
    const serialized = JSON.stringify({
      attempts: newCount,
      lockedUntil: lockUntil ? lockUntil.toISOString() : null,
    });
    const expiresAt = lockUntil ?? new Date(now.getTime() + PASSWORD_LOCKOUT_RETENTION_MS);

    if (existing) {
      await client.verification.update({
        where: { id: existing.id },
        data: { value: serialized, expiresAt },
      });
    } else {
      await client.verification.create({
        data: {
          id: randomUUID(),
          identifier,
          value: serialized,
          expiresAt,
        },
      });
    }

    return {
      hasRecord: true,
      locked: shouldLock,
      remainingAttempts: Math.max(0, ACCOUNT_MAX_FAILED_ATTEMPTS - newCount),
    };
  };

  if (tx) {
    return execute(tx);
  }
  const prisma = getPrismaClient();
  return prisma.$transaction(execute);
}

export async function recordAccountAuthFailure(
  userId: string,
  tx?: Prisma.TransactionClient
): Promise<{ hasRecord: boolean; locked: boolean; remainingAttempts: number }> {
  return recordIdentifierAuthFailure(userId, getLockoutIdentifier(userId), tx);
}

export async function recordSignInAuthFailure(
  userId: string,
  clientIp?: string | null,
  tx?: Prisma.TransactionClient
): Promise<{ hasRecord: boolean; locked: boolean; remainingAttempts: number }> {
  return recordIdentifierAuthFailure(userId, getSignInLockoutIdentifier(userId, clientIp), tx);
}

async function resetIdentifierAuthFailure(
  userId: string,
  identifier: string,
  tx?: Prisma.TransactionClient
): Promise<void> {
  const execute = async (client: Prisma.TransactionClient) => {
    await client.$queryRaw<Array<{ id: string }>>`
      SELECT id
      FROM "user"
      WHERE id = ${userId}
      FOR UPDATE
    `;
    await client.verification.deleteMany({
      where: { identifier },
    });
  };

  if (tx) {
    await execute(tx);
    return;
  }
  const prisma = getPrismaClient();
  await prisma.$transaction(execute);
}

export async function resetAccountAuthFailure(
  userId: string,
  tx?: Prisma.TransactionClient
): Promise<void> {
  return resetIdentifierAuthFailure(userId, getLockoutIdentifier(userId), tx);
}

export async function resetSignInAuthFailure(
  userId: string,
  clientIp?: string | null,
  tx?: Prisma.TransactionClient
): Promise<void> {
  return resetIdentifierAuthFailure(userId, getSignInLockoutIdentifier(userId, clientIp), tx);
}

const userAuthSerializationQueues = new Map<string, Promise<unknown>>();

/**
 * Serializes auth lockout check -> credential verification -> failure counter update per userId
 * within the Node process so concurrent request bursts cannot exceed ACCOUNT_MAX_FAILED_ATTEMPTS.
 */
export async function withUserAuthSerialization<T>(
  userId: string,
  fn: () => Promise<T>
): Promise<T> {
  const prev = userAuthSerializationQueues.get(userId) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  const tail = next.then(
    () => undefined,
    () => undefined
  );
  userAuthSerializationQueues.set(userId, tail);
  try {
    return await next;
  } finally {
    if (userAuthSerializationQueues.get(userId) === tail) {
      userAuthSerializationQueues.delete(userId);
    }
  }
}
