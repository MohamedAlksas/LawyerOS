import { z } from 'zod';
import { symmetricDecrypt, symmetricEncrypt, verifyPassword } from 'better-auth/crypto';
import { getPrismaClient } from '@/lib/auth';
import { getEnv } from '@/lib/env';
import { bindProfile, browserProfile, inventory, readAdmission } from './profiles';
import { recordChange, type Change } from './events';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { recordAuditEvent } from '@/lib/audit';
import { AuthorizationError } from '../types';
import { getSessionFreshnessInfo } from '../passkeys';
import {
  doesCookieMatchGrantHash,
  PASSKEY_UV_SESSION_MARKER_PREFIX,
  revokeAllRememberedBrowsersForUser,
} from '../remembered-browsers';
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
type VerifiedSession = { userId: string; sessionId: string; headers?: Headers };

// The HTTP adapter stays closed. Only use a freshly issued, server-verified
// session here. Set profileCookie on the response after the transaction commits.
export function admitLawyerSession(tx: Tx, session: VerifiedSession) {
  return admit(tx, session, false);
}

async function admit(tx: Tx, session: VerifiedSession, recovery: boolean) {
  requireTeam();
  const { userId, sessionId } = session;
  const rows = await tx.$queryRaw<
    { revision: number }[]
  >`SELECT revision FROM team_member WHERE "userId"=${userId} AND status='ACTIVE' FOR UPDATE`;
  if (rows.length !== 1) throw new AuthorizationError();
  const current = await tx.session.findFirstOrThrow({
    where: { id: sessionId, userId },
    include: { rememberedBrowserSession: { include: { rememberedBrowser: true } } },
  });
  const now = new Date();
  const grant = current.rememberedBrowserSession?.rememberedBrowser;
  const passkey = await hasPasskey(tx, sessionId, now);
  const strong = (await getSessionFreshnessInfo(sessionId, userId, now, tx))?.isFresh === true;
  if (recovery ? grant || passkey || strong : !grant && !passkey && !strong)
    throw new AuthorizationError();
  const method = recovery
    ? 'backup_code'
    : grant?.authMethod === 'passkey_uv' || passkey
      ? 'passkey_uv'
      : 'password_totp';
  const { cookie, deviceId, created } = browserProfile(userId, session.headers, true);
  await bindProfile(
    tx,
    sessionId,
    current.expiresAt,
    {
      userId,
      credentialVersion: current.credentialVersion,
      revision: rows[0].revision,
      method,
      deviceId,
      grantId: grant?.id ?? null,
    },
    grant?.expiresAt,
  );
  const headers = new Headers(session.headers);
  if (created)
    headers.set(
      'cookie',
      [session.headers?.get('cookie'), cookie.name + '=' + cookie.value].filter(Boolean).join('; '),
    );
  const scope = await lawyerScope(tx, { ...session, headers }, rows[0].revision);
  return { ...scope, profileCookie: cookie };
}

async function hasPasskey(tx: Tx, sessionId: string, now: Date) {
  return !!(await tx.verification.findFirst({
    where: {
      identifier: PASSKEY_UV_SESSION_MARKER_PREFIX + sessionId,
      value: 'no-step-up',
      expiresAt: { gt: now },
    },
    select: { id: true },
  }));
}

// Internal recovery path only. Never accept a caller's "verified" flag. The
// password, encrypted one-use factor, trust revocation and session share a lock.
export async function recoverLawyerSession(
  userId: string,
  credentials: unknown,
  headers?: Headers,
) {
  requireTeam();
  const input = z
    .strictObject({
      password: z.string().min(1).max(128),
      code: z.string().regex(/^[a-zA-Z0-9]{5}-[a-zA-Z0-9]{5}$/),
    })
    .safeParse(credentials);
  if (!input.success) throw new AuthorizationError();
  const result = await getPrismaClient().$transaction(async (tx) => {
    const members = await tx.$queryRaw<
      { id: string }[]
    >`SELECT id FROM team_member WHERE "userId"=${userId} AND status='ACTIVE' FOR UPDATE`;
    if (members.length !== 1) throw new AuthorizationError();
    const user = await tx.user.findFirst({
      where: { id: userId, role: 'LAWYER', twoFactorEnabled: true },
      select: {
        credentialVersion: true,
        accounts: { where: { providerId: 'credential' }, select: { password: true } },
        twoFactors: { where: { verified: true } },
      },
    });
    const factor = user?.twoFactors[0];
    const hash = user?.accounts[0]?.password;
    if (
      !user ||
      user.accounts.length !== 1 ||
      !hash ||
      user.twoFactors.length !== 1 ||
      !factor ||
      (factor.lockedUntil && factor.lockedUntil > new Date())
    )
      throw new AuthorizationError();
    const key = getEnv().BETTER_AUTH_SECRET;
    const codes = z
      .array(z.string())
      .parse(JSON.parse(await symmetricDecrypt({ key, data: factor.backupCodes })));
    const valid = await verifyPassword({ password: input.data.password, hash });
    const code = input.data.code;
    if (!valid || !codes.includes(code)) {
      const count = (factor.lockedUntil ? 0 : factor.failedVerificationCount) + 1;
      await tx.twoFactor.update({
        where: { id: factor.id },
        data: {
          failedVerificationCount: count,
          lockedUntil: count >= 5 ? new Date(Date.now() + 5 * 60_000) : null,
        },
      });
      return null;
    }
    const consumed = await tx.twoFactor.updateMany({
      where: { id: factor.id, userId, verified: true, backupCodes: factor.backupCodes },
      data: {
        backupCodes: await symmetricEncrypt({
          key,
          data: JSON.stringify(codes.filter((c) => c !== code)),
        }),
        failedVerificationCount: 0,
        lockedUntil: null,
      },
    });
    if (consumed.count !== 1) throw new AuthorizationError();
    await revokeAllRememberedBrowsersForUser(userId, { tx, reason: 'BACKUP_CODE_RECOVERY' });
    const session = await tx.session.create({
      data: {
        id: randomUUID(),
        userId,
        credentialVersion: user.credentialVersion,
        token: randomBytes(32).toString('base64url'),
        expiresAt: new Date(Date.now() + MAX_SESSION_LIFETIME_MS),
      },
    });
    const { profileCookie } = await admit(tx, { userId, sessionId: session.id, headers }, true);
    await recordAuditEvent(tx, {
      userId,
      action: 'TEAM_RECOVERY_CODE_USED',
      entityType: 'TeamMember',
      entityId: members[0].id,
      requestId: randomUUID(),
    });
    // For the server-side cookie writer only. Never serialize this as a response.
    return { sessionId: session.id, token: session.token, profileCookie };
  });
  if (!result) throw new AuthorizationError();
  return result;
}

// Internal contract only. Bind to a verified server session before calling.
// Do not deserialize userId, sessionId, domain, ownership or device facts from a client.
export async function lawyerScope(tx: Tx, session: VerifiedSession, expectedRevision?: number) {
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
      !doesCookieMatchGrantHash(session.headers, grant.tokenHash) ||
      (grant.authMethod !== 'password_totp' && grant.authMethod !== 'passkey_uv') ||
      grant.expiresAt <= now ||
      grant.credentialVersion !== current.credentialVersion)
  )
    throw new AuthorizationError();
  const admission = await readAdmission(tx, sessionId, now);
  const profile = browserProfile(userId, session.headers);
  if (
    profile.deviceId !== admission.deviceId ||
    admission.userId !== userId ||
    admission.credentialVersion !== current.credentialVersion ||
    admission.revision !== member.revision ||
    admission.grantId !== (grant?.id ?? null)
  )
    throw new AuthorizationError();
  if (
    grant
      ? grant.authMethod !== admission.method
      : (admission.method === 'passkey_uv') !== (await hasPasskey(tx, sessionId, now))
  )
    throw new AuthorizationError();
  const { devices, activeIds } = await inventory(tx, userId, now);
  if (
    !activeIds.has(sessionId) ||
    !allowsLogin(
      policy.access,
      {
        method: admission.method,
        registeredProfiles: devices.length,
        rememberedAt: grant?.createdAt,
      },
      now,
    )
  )
    throw new AuthorizationError();
  const fresh =
    admission.method !== 'backup_code' &&
    (await getSessionFreshnessInfo(sessionId, userId, now, tx))?.isFresh === true;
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
    assertCanCreateMatter() {
      if (!permits(policy, 'M02', { domain: 'office', matterAssigned: false }))
        throw new AuthorizationError();
    },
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
          if (action === 'M02' || !permits(policy, action, { ...details, ...base }))
            throw new AuthorizationError();
        },
        async record(change: Change) {
          await recordChange(
            tx,
            { userId, memberId, revision: member.revision, policy, base, matterId, hearingId },
            change,
          );
        },
      };
    },
  };
}
