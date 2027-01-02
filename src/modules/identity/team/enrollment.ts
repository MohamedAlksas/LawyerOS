import { randomBytes, randomUUID } from 'node:crypto';
import {
  generateRandomString,
  hashPassword,
  symmetricDecrypt,
  symmetricEncrypt,
} from 'better-auth/crypto';
import { base32 } from '@better-auth/utils/base32';
import { createOTP } from '@better-auth/utils/otp';
import { z } from 'zod';
import { getPrismaClient } from '@/lib/auth';
import { getEnv } from '@/lib/env';
import { recordAuditEvent } from '@/lib/audit';
import { AuthorizationError } from '../types';
import { parseAndValidateOtp } from '../otp-input';
import { requireTeam } from './gate';
import { address, hashToken } from './service';
import { policySchema } from './policy';

const claim = { email: address, token: z.string().regex(/^[A-Za-z0-9_-]{43}$/) };
export const enrollmentSchema = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('begin'), ...claim }),
  z.strictObject({
    operation: z.literal('finish'),
    ...claim,
    password: z
      .string()
      .min(8)
      .max(128)
      .refine((s) => s.trim().length > 0),
    code: z.string().max(24),
  }),
]);

export async function enrollLawyer(input: unknown) {
  requireTeam();
  const cmd = enrollmentSchema.parse(input);
  const key = getEnv().BETTER_AUTH_SECRET;
  const digest = hashToken(cmd.token);
  const result = await getPrismaClient().$transaction(async (tx) => {
    // Serialize acceptance, failed OTP attempts, resends and cancellation.
    await tx.$queryRaw`SELECT id FROM team_member WHERE "inviteHash"=${digest} FOR UPDATE`;
    const row = await tx.teamMember.findUnique({ where: { inviteHash: digest } });
    if (
      !row ||
      row.status !== 'INVITED' ||
      row.email !== cmd.email ||
      !row.inviteUntil ||
      row.inviteUntil.getTime() <= Date.now() ||
      row.attempts >= 5
    )
      return null;
    const policy = policySchema.parse(row.policy);
    if (policy.access.S08 && Date.parse(policy.access.S08) <= Date.now()) return null;
    if (
      await tx.user.findFirst({
        where: { email: { equals: row.email, mode: 'insensitive' } },
        select: { id: true },
      })
    )
      return null;

    if (cmd.operation === 'begin') {
      // Exchange the original bearer secret once. Reopening requires an owner reissue.
      if (row.pendingFactor) return null;
      const secret = base32.encode(randomBytes(20));
      const token = randomBytes(32).toString('base64url');
      const pendingFactor = await symmetricEncrypt({ key, data: 'base32:' + secret });
      await tx.teamMember.update({
        where: { id: row.id },
        data: {
          pendingFactor,
          inviteHash: hashToken(token),
          inviteUntil: new Date(Math.min(row.inviteUntil.getTime(), Date.now() + 600_000)),
        },
      });
      return { secret, token };
    }
    if (!row.pendingFactor) return null;
    const otp = parseAndValidateOtp(cmd.code);
    const secret = await symmetricDecrypt({ key, data: row.pendingFactor });
    const verifier = createOTP(base32.decode(secret.slice('base32:'.length)), {
      digits: 6,
      period: 30,
    });
    if (!otp.valid || !(await verifier.verify(otp.normalizedCode))) {
      const last = row.attempts === 4;
      await tx.teamMember.update({
        where: { id: row.id },
        data: {
          attempts: { increment: 1 },
          ...(last
            ? {
                status: 'REVOKED',
                inviteHash: null,
                inviteUntil: null,
                pendingFactor: null,
                revision: { increment: 1 },
              }
            : {}),
        },
      });
      return null;
    }
    const backupCodes = Array.from({ length: 10 }, () => {
      const raw = generateRandomString(10, 'a-z', '0-9', 'A-Z');
      return raw.slice(0, 5) + '-' + raw.slice(5);
    });
    const userId = randomUUID();
    const password = await hashPassword(cmd.password);
    const encryptedCodes = await symmetricEncrypt({ key, data: JSON.stringify(backupCodes) });
    if (row.inviteUntil.getTime() <= Date.now()) return null;
    await tx.user.create({
      data: {
        id: userId,
        email: row.email,
        name: row.name,
        role: 'LAWYER',
        emailVerified: false,
        twoFactorEnabled: true,
        accounts: {
          create: { id: randomUUID(), accountId: userId, providerId: 'credential', password },
        },
        twoFactors: {
          create: {
            id: randomUUID(),
            secret: row.pendingFactor,
            backupCodes: encryptedCodes,
            verified: true,
          },
        },
      },
    });
    await tx.teamMember.update({
      where: { id: row.id },
      data: {
        userId,
        status: 'ACTIVE',
        revision: { increment: 1 },
        pendingFactor: null,
        inviteHash: null,
        inviteUntil: null,
        attempts: 0,
      },
    });
    await recordAuditEvent(tx, {
      userId,
      action: 'TEAM_ENROLLED',
      entityType: 'TeamMember',
      entityId: row.id,
    });
    return { backupCodes };
  });
  if (!result) throw new AuthorizationError();
  return result;
}
