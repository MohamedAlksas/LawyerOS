import { deviceIdSchema, inventory, revokeProfile } from './profiles';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { getPrismaClient } from '@/lib/auth';
import { recordAuditEvent } from '@/lib/audit';
import { AuthenticationError, AuthorizationError, type Actor } from '../types';
import { getSessionFreshnessInfo } from '../passkeys';
import { deleteSessionMarkers, revokeAllRememberedBrowsersForUser } from '../remembered-browsers';
import { policySchema } from './policy';
import { requireTeam } from './gate';

const target = { memberId: z.uuid(), revision: z.number().int().positive() };
export const address = z.string().trim().toLowerCase().pipe(z.email().max(254));
export const commandSchema = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('list') }),
  z.strictObject({ operation: z.literal('revokeDevice'), ...target, deviceId: deviceIdSchema }),
  z.strictObject({
    operation: z.literal('invite'),
    email: address,
    name: z.string().trim().min(1).max(100),
    policy: policySchema,
  }),
  z.strictObject({ operation: z.literal('policy'), ...target, policy: policySchema }),
  z.strictObject({
    operation: z.enum(['reissue', 'cancel', 'suspend', 'resume', 'revokeSessions', 'sessions']),
    ...target,
  }),
]);

export class TeamConflict extends Error {
  constructor() {
    super('TEAM_CONFLICT');
  }
}

type Tx = Prisma.TransactionClient;
const publicFields = {
  id: true,
  name: true,
  email: true,
  revision: true,
  status: true,
  policy: true,
  inviteUntil: true,
  updatedAt: true,
} as const;

export function hashToken(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

function invitation() {
  const token = randomBytes(32).toString('base64url');
  const fields = {
    inviteHash: hashToken(token),
    inviteUntil: new Date(Date.now() + 86400_000),
    pendingFactor: null,
    attempts: 0,
  };
  return { token, fields };
}

async function checkOwner(tx: Tx, actor: Actor) {
  if (actor.role !== 'OWNER' || !actor.twoFactorVerified || actor.sessionId.startsWith('rb:')) {
    throw new AuthorizationError();
  }
  // Serialize sensitive changes with session revocation. Recheck the persisted
  // owner, bootstrap binding and strong proof inside the same transaction.
  const locked = await tx.$queryRaw<{ id: string }[]>`
    SELECT u.id FROM "user" u JOIN "session" s ON s."userId"=u.id
    JOIN office_bootstrap b ON b."ownerId"=u.id
    WHERE b.id='singleton' AND b."isClosed" AND u.id=${actor.id} AND u.role='OWNER'
      AND u."twoFactorEnabled" AND s.id=${actor.sessionId} AND s."expiresAt">clock_timestamp()
      AND u."credentialVersion"=s."credentialVersion" FOR SHARE OF u,s,b`;
  if (locked.length !== 1) throw new AuthorizationError();
  if (!(await getSessionFreshnessInfo(actor.sessionId, actor.id, new Date(), tx))?.isFresh) {
    throw new AuthenticationError('SESSION_NOT_FRESH', 'يرجى تأكيد هويتك لإدارة الفريق.');
  }
}

async function revoke(tx: Tx, userId: string, actorId: string) {
  const bound = await tx.user.updateMany({
    where: { id: userId, role: 'LAWYER' },
    data: { credentialVersion: { increment: 1 } },
  });
  if (bound.count !== 1) throw new AuthorizationError();
  const sessions = await tx.session.findMany({ where: { userId }, select: { id: true } });
  await deleteSessionMarkers(
    tx,
    sessions.map((s) => s.id),
  );
  await revokeAllRememberedBrowsersForUser(userId, { tx, actorId });
  await tx.session.deleteMany({ where: { userId } });
}

export async function manageTeam(actor: Actor, input: unknown) {
  requireTeam();
  const cmd = commandSchema.parse(input);
  return getPrismaClient().$transaction(async (tx) => {
    await checkOwner(tx, actor);
    if (cmd.operation === 'list') {
      return {
        members: await tx.teamMember.findMany({ select: publicFields, orderBy: { id: 'asc' } }),
      };
    }
    if (cmd.operation === 'invite') {
      if (
        await tx.user.findFirst({
          where: { email: { equals: cmd.email, mode: 'insensitive' } },
          select: { id: true },
        })
      ) {
        throw new TeamConflict();
      }
      const { token, fields } = invitation();
      const member = await tx.teamMember.create({
        data: { name: cmd.name, email: cmd.email, policy: cmd.policy, ...fields },
        select: publicFields,
      });
      await recordAuditEvent(tx, {
        userId: actor.id,
        action: 'TEAM_INVITED',
        entityType: 'TeamMember',
        entityId: member.id,
      });
      // Only the issuing, freshly authenticated owner sees the one-time handoff.
      return { member, token };
    }

    await tx.$queryRaw`SELECT id FROM team_member WHERE id=${cmd.memberId} FOR UPDATE`;
    const current = await tx.teamMember.findUnique({ where: { id: cmd.memberId } });
    if (!current || current.revision !== cmd.revision) throw new TeamConflict();
    const data: Prisma.TeamMemberUpdateInput = { revision: { increment: 1 } };
    let token: string | undefined;
    const op = cmd.operation;
    if (op === 'cancel' || op === 'reissue') {
      if (current.status !== 'INVITED' && !(op === 'reissue' && current.status === 'REVOKED'))
        throw new TeamConflict();
      if (op === 'cancel') {
        Object.assign(data, {
          status: 'REVOKED',
          inviteHash: null,
          inviteUntil: null,
          pendingFactor: null,
        });
      } else {
        const next = invitation();
        token = next.token;
        Object.assign(data, next.fields, { status: 'INVITED' });
      }
    } else {
      if (!current.userId || current.userId === actor.id) throw new TeamConflict();
      if (op === 'sessions') {
        const { sessions, devices } = await inventory(tx, current.userId, new Date());
        return { sessions, devices };
      }
      if (op === 'revokeDevice') {
        if (!(await revokeProfile(tx, current.userId, cmd.deviceId, new Date())))
          throw new TeamConflict();
        await recordAuditEvent(tx, {
          userId: actor.id,
          entityType: 'TeamMember',
          entityId: current.id,
          action: 'TEAM_DEVICE_REVOKED',
          requestId: randomUUID(),
          changedFields: { deviceId: cmd.deviceId, revision: current.revision },
        });
        return { revoked: true };
      }
      if (op === 'policy') data.policy = cmd.policy;
      if (op === 'suspend' || op === 'resume') {
        if (current.status !== (op === 'suspend' ? 'ACTIVE' : 'SUSPENDED'))
          throw new TeamConflict();
        data.status = op === 'suspend' ? 'SUSPENDED' : 'ACTIVE';
      }
      await revoke(tx, current.userId, actor.id);
    }
    const member = await tx.teamMember.update({
      where: { id: current.id },
      data,
      select: publicFields,
    });
    await recordAuditEvent(tx, {
      userId: actor.id,
      action: 'TEAM_' + op.toUpperCase(),
      entityType: 'TeamMember',
      entityId: member.id,
      requestId: randomUUID(),
      changedFields: {
        previousRevision: current.revision,
        revision: member.revision,
        ...(op === 'policy' ? { previousPolicy: current.policy, policy: member.policy } : {}),
      },
    });
    return token ? { member, token } : { member };
  });
}
