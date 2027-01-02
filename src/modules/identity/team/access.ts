import type { Prisma } from '@prisma/client';
import { recordAuditEvent } from '@/lib/audit';
import { AuthorizationError } from '../types';
import { getSessionFreshnessInfo } from '../passkeys';
import { PASSKEY_UV_SESSION_MARKER_PREFIX } from '../remembered-browsers';
import { INACTIVITY_TIMEOUT_MS, MAX_SESSION_LIFETIME_MS } from '../session-limits';
import { requireTeam } from './gate';
import {
  allowsLogin,
  permits,
  policySchema,
  partyFields,
  type Action,
  type RecordFacts,
} from './policy';
import { TeamConflict } from './service';

type Tx = Prisma.TransactionClient;

// Internal contract only. Bind to a verified server session before calling.
// Do not deserialize userId, sessionId, domain, ownership or device facts from a client.
export async function lawyerScope(
  tx: Tx,
  session: { userId: string; sessionId: string },
  expectedRevision?: number,
) {
  requireTeam();
  const { userId, sessionId } = session;
  // Hold through the caller's transaction. The administration service takes
  // this same member lock before changing a policy or revoking a credential.
  const rows = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM team_member WHERE "userId"=${userId} AND status='ACTIVE' FOR SHARE`;
  if (rows.length !== 1) throw new AuthorizationError();
  const member = await tx.teamMember.findUniqueOrThrow({ where: { id: rows[0].id } });
  const current = await tx.session.findUnique({
    where: { id: sessionId },
    include: {
      user: {
        select: {
          role: true,
          credentialVersion: true,
          twoFactorEnabled: true,
          twoFactors: { select: { verified: true } },
        },
      },
      rememberedBrowserSession: { include: { rememberedBrowser: true } },
    },
  });
  const now = new Date();
  if (
    !current ||
    current.userId !== userId ||
    current.user.role !== 'LAWYER' ||
    !current.user.twoFactorEnabled ||
    !current.user.twoFactors.some((f) => f.verified) ||
    current.credentialVersion !== current.user.credentialVersion ||
    current.expiresAt <= now ||
    now.getTime() - current.createdAt.getTime() >= MAX_SESSION_LIFETIME_MS ||
    now.getTime() - current.updatedAt.getTime() >= INACTIVITY_TIMEOUT_MS
  )
    throw new AuthorizationError();
  if (expectedRevision !== undefined && expectedRevision !== member.revision)
    throw new TeamConflict();
  const policy = policySchema.parse(member.policy);
  const grant = current.rememberedBrowserSession?.rememberedBrowser;
  if (
    grant &&
    (grant.revokedAt ||
      grant.userId !== userId ||
      grant.expiresAt <= now ||
      grant.credentialVersion !== current.credentialVersion)
  )
    throw new AuthorizationError();
  const passkey = await tx.verification.findFirst({
    where: { identifier: PASSKEY_UV_SESSION_MARKER_PREFIX + sessionId, expiresAt: { gt: now } },
    select: { id: true },
  });
  // Count each trusted browser once, plus active ordinary logins without a
  // grant. Multiple unlinked sessions are conservatively separate profiles.
  const trusted = await tx.rememberedBrowser.count({
    where: { userId, revokedAt: null, expiresAt: { gt: now } },
  });
  const ordinary = await tx.session.count({
    where: {
      userId,
      expiresAt: { gt: now },
      rememberedBrowserSession: null,
      credentialVersion: current.credentialVersion,
      updatedAt: { gt: new Date(now.getTime() - INACTIVITY_TIMEOUT_MS) },
      createdAt: { gt: new Date(now.getTime() - MAX_SESSION_LIFETIME_MS) },
    },
  });
  if (
    !allowsLogin(
      policy.access,
      {
        method: passkey || grant?.authMethod === 'passkey_uv' ? 'passkey_uv' : 'password_totp',
        registeredProfiles: trusted + ordinary,
        rememberedAt: grant?.createdAt,
      },
      now,
    )
  )
    throw new AuthorizationError();
  const fresh = (await getSessionFreshnessInfo(sessionId, userId, now, tx))?.isFresh === true;
  const memberId = member.id;
  const matterWhere: Prisma.MatterWhereInput =
    policy.grants.M01 === 'all'
      ? { trashedAt: null }
      : policy.grants.M01 === 'assigned'
        ? { trashedAt: null, teamAssignments: { some: { memberId } } }
        : { id: { in: [] } };
  const hearingWhere: Prisma.HearingWhereInput = {
    trashedAt: null,
    proceeding: { trashedAt: null, matter: matterWhere },
    ...(policy.grants.H01 === 'all'
      ? {}
      : policy.grants.H01 === 'assigned'
        ? { teamAssignments: { some: { memberId } } }
        : { id: { in: [] } }),
  };
  return {
    userId,
    memberId,
    revision: member.revision,
    matterWhere,
    hearingWhere,
    async forMatter(matterId: string, domain: RecordFacts['domain'], hearingId?: string) {
      const matter = await tx.matter.findFirst({
        where: { AND: [matterWhere, { id: matterId }] },
        select: {
          teamAssignments: { where: { memberId }, select: { id: true } },
        },
      });
      if (!matter) throw new AuthorizationError();
      const hearing = hearingId
        ? await tx.hearing.findFirst({
            where: { AND: [hearingWhere, { id: hearingId, proceeding: { matterId } }] },
            select: { teamAssignments: { where: { memberId }, select: { id: true } } },
          })
        : null;
      if (hearingId !== undefined && !hearing) throw new AuthorizationError();
      const base = {
        domain,
        matterAssigned: matter.teamAssignments.length > 0,
        hearingAssigned: !!hearing?.teamAssignments.length,
        fresh,
      };
      return {
        fields: partyFields(policy, base),
        assert(
          action: Action,
          details: Pick<RecordFacts, 'ownTask' | 'ownNote' | 'visibility'> = {},
        ) {
          if (!permits(policy, action, { ...details, ...base })) throw new AuthorizationError();
        },
        async record(action: Action, version: number, requestId: string) {
          await recordAuditEvent(tx, {
            userId,
            action: 'TEAM_' + action,
            entityType: hearingId ? 'Hearing' : 'Matter',
            entityId: hearingId ?? matterId,
            requestId,
            changedFields: { version, policyRevision: member.revision },
          });
        },
      };
    },
  };
}
