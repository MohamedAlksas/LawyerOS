import { getPrismaClient } from '@/lib/auth';
import { Actor, AuthorizationError, SessionInfo } from './types';
import { authorize } from './authorize';
import { recordAuditEvent } from '@/lib/audit';
import {
  deleteSessionMarkers,
  isRememberedBrowserWithinCap,
  revokeAllRememberedBrowsersForUser,
} from './remembered-browsers';
import { INACTIVITY_TIMEOUT_MS, MAX_SESSION_LIFETIME_MS } from './session-limits';

/**
 * Lists all active, non-expired sessions for the specified user.
 * Includes ordinary sessions within 60m/12h limits and sessions linked to an active
 * remembered-browser grant within its immutable 168h cap.
 */
export async function listActiveSessions(
  userId: string,
  currentSessionId?: string
): Promise<SessionInfo[]> {
  const prisma = getPrismaClient();
  const now = new Date();
  const nowMs = now.getTime();

  const user = await prisma.user.findUnique({ where: { id: userId }, select: { credentialVersion: true } });
  if (!user) return [];

  const sessions = await prisma.session.findMany({
    where: {
      userId,
      credentialVersion: user.credentialVersion,
      expiresAt: { gt: now },
      OR: [
        {
          createdAt: { gte: new Date(nowMs - MAX_SESSION_LIFETIME_MS) },
          updatedAt: { gte: new Date(nowMs - INACTIVITY_TIMEOUT_MS) },
        },
        {
          rememberedBrowserSession: {
            is: {
              rememberedBrowser: {
                revokedAt: null,
                credentialVersion: user.credentialVersion,
                expiresAt: { gt: now },
              },
            },
          },
        },
      ],
    },
    orderBy: {
      updatedAt: 'desc',
    },
    include: {
      rememberedBrowserSession: {
        select: {
          rememberedBrowser: {
            select: {
              createdAt: true,
              expiresAt: true,
              revokedAt: true,
              credentialVersion: true,
            },
          },
        },
      },
    },
  });

  return sessions
    .filter((s) => {
      const rb = s.rememberedBrowserSession?.rememberedBrowser;
      if (rb) {
        return (
          rb.credentialVersion === user.credentialVersion &&
          isRememberedBrowserWithinCap(rb, nowMs)
        );
      }
      return (
        nowMs - s.createdAt.getTime() <= MAX_SESSION_LIFETIME_MS &&
        nowMs - s.updatedAt.getTime() <= INACTIVITY_TIMEOUT_MS
      );
    })
    .map((s) => ({
      id: s.id,
      ipAddress: s.ipAddress,
      userAgent: s.userAgent,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      expiresAt: s.expiresAt,
      isCurrent: s.id === currentSessionId,
    }));
}

/**
 * Revokes an individual session by its identifier.
 * If the session belongs to a remembered browser, atomically revokes that grant and
 * deletes all sibling sessions linked to it.
 */
export async function revokeSession(sessionId: string, actor: Actor): Promise<void> {
  const prisma = getPrismaClient();
  const target = await prisma.session.findUnique({
    where: { id: sessionId },
    include: {
      rememberedBrowserSession: {
        select: { rememberedBrowserId: true },
      },
    },
  });

  if (!target) {
    return;
  }

  const isSelf = target.userId === actor.id;
  const isSecurityAdmin = authorize(actor, 'MANAGE_SECURITY');

  if (!isSelf && !isSecurityAdmin) {
    throw new AuthorizationError('غير مصرح لك بإنهاء جلسات تابعة لمستخدم آخر.');
  }

  await prisma.$transaction(async (tx) => {
    const now = new Date();
    const linkedGrantId = target.rememberedBrowserSession?.rememberedBrowserId ?? null;
    if (linkedGrantId) {
      const siblingLinks = await tx.rememberedBrowserSession.findMany({
        where: { rememberedBrowserId: linkedGrantId },
        select: { sessionId: true },
      });
      const siblingIds = siblingLinks.map((l) => l.sessionId);
      const { count: grantCount } = await tx.rememberedBrowser.updateMany({
        where: { id: linkedGrantId, userId: target.userId, revokedAt: null },
        data: { revokedAt: now },
      });
      const idsToDelete = Array.from(new Set([sessionId, ...siblingIds]));
      const { count } = await tx.session.deleteMany({
        where: { id: { in: idsToDelete }, userId: target.userId },
      });
      await deleteSessionMarkers(tx, idsToDelete);
      if (count > 0 || grantCount > 0) {
        await recordAuditEvent(tx, {
          userId: actor.id,
          action: 'REVOKE_SESSION',
          entityType: 'User',
          entityId: target.userId,
          changedFields: {
            targetSessionId: sessionId,
            rememberedBrowserId: linkedGrantId,
            revokedSessionsCount: count,
            selfRevoke: isSelf,
          },
        });
      }
      return;
    }

    const { count } = await tx.session.deleteMany({ where: { id: sessionId, userId: target.userId } });
    await deleteSessionMarkers(tx, [sessionId]);
    if (count > 0) {
      await recordAuditEvent(tx, {
        userId: actor.id,
        action: 'REVOKE_SESSION',
        entityType: 'User',
        entityId: target.userId,
        changedFields: { targetSessionId: sessionId, selfRevoke: isSelf },
      });
    }
  });
}

/**
 * Revokes all other sessions belonging to the actor, preserving only their current active session
 * (and its own remembered-browser grant, if any). All other remembered-browser grants are revoked.
 */
export async function revokeOtherSessions(actor: Actor): Promise<number> {
  const prisma = getPrismaClient();

  return prisma.$transaction(async (tx) => {
    let keepGrantId: string | null = actor.rememberedBrowserId ?? null;
    if (!keepGrantId && !actor.sessionId.startsWith('rb:')) {
      const currentLink = await tx.rememberedBrowserSession.findUnique({
        where: { sessionId: actor.sessionId },
        select: { rememberedBrowserId: true },
      });
      keepGrantId = currentLink?.rememberedBrowserId ?? null;
    }

    const revokedGrantsCount = await revokeAllRememberedBrowsersForUser(actor.id, {
      tx,
      keepGrantId,
      keepSessionId: actor.sessionId,
      actorId: actor.id,
      action: 'REVOKE_OTHER_REMEMBERED_BROWSERS',
      reason: 'REVOKE_OTHER_SESSIONS',
    });

    const otherSessions = await tx.session.findMany({
      where: {
        userId: actor.id,
        ...(actor.sessionId.startsWith('rb:') ? {} : { id: { not: actor.sessionId } }),
      },
      select: { id: true },
    });
    const otherSessionIds = otherSessions.map((s) => s.id);

    const { count } = await tx.session.deleteMany({
      where: {
        userId: actor.id,
        ...(actor.sessionId.startsWith('rb:') ? {} : { id: { not: actor.sessionId } }),
      },
    });
    if (otherSessionIds.length > 0) {
      await deleteSessionMarkers(tx, otherSessionIds);
    }
    if (count > 0 || revokedGrantsCount > 0) {
      await recordAuditEvent(tx, {
        userId: actor.id,
        action: 'REVOKE_OTHER_SESSIONS',
        entityType: 'User',
        entityId: actor.id,
        changedFields: { revokedCount: count, revokedGrantsCount },
      });
    }
    return count;
  });
}