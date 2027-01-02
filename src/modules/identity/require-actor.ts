import { getAuth, getPrismaClient } from '@/lib/auth';
import { Actor, AuthenticationError, Permission, isLegacyRole } from './types';
import { assertAuthorized } from './authorize';
import {
  doesCookieMatchGrantHash,
  isRememberedBrowserWithinCap,
  validateRememberedBrowserFromHeaders,
} from './remembered-browsers';
import { MAX_SESSION_LIFETIME_MS, INACTIVITY_TIMEOUT_MS } from './session-limits';

export interface RequireActorOptions {
  headers?: Headers | null;
  allowIncompleteMfa?: boolean;
  requiredPermission?: Permission;
  touchSession?: boolean;
}

async function resolveRememberedBrowserActor(
  headers: Headers,
  now: number,
  options: RequireActorOptions
): Promise<Actor | null> {
  if (options.allowIncompleteMfa) {
    return null;
  }
  const grant = await validateRememberedBrowserFromHeaders(headers, new Date(now));
  if (!grant || !isLegacyRole(grant.role)) {
    return null;
  }
  const actor: Actor = {
    id: grant.userId,
    name: grant.name,
    email: grant.email,
    role: grant.role,
    sessionId: `rb:${grant.grantId}`,
    twoFactorVerified: grant.twoFactorVerified,
    rememberedBrowserId: grant.grantId,
  };
  if (options.requiredPermission) {
    assertAuthorized(actor, options.requiredPermission);
  }
  return actor;
}

/**
 * Server-side extraction and authoritative validation of current verified session and actor.
 * Uses Better Auth's supported verification facility (auth.api.getSession) with:
 * - disableRefresh: true
 * - disableCookieCache: true
 *
 * Then applies application-level policy checks:
 * 1. 12-hour maximum ordinary session lifetime bound (from creation time).
 * 2. 60-minute ordinary inactivity timeout (from last activity update).
 * 3. Fixed 7-day (168h, non-sliding, strict `<`) remembered-browser grant fallback for SSR
 *    and expired/absent session cookies.
 * 4. Mandatory MFA for OWNER role.
 * 5. Completed Two-Factor Authentication (incomplete MFA rejected with MFA_REQUIRED).
 * 6. Credential invalidation (credentialVersion mismatch or session.createdAt < account.updatedAt).
 * 7. Slide inactivity window ONLY after all checks pass.
 * 8. Optional granular permission authorization.
 */
export async function requireActor(options: RequireActorOptions = {}): Promise<Actor> {
  let headers = options.headers;

  if (!headers) {
    try {
      const { headers: nextHeaders } = await import('next/headers');
      headers = await nextHeaders();
    } catch {
      // Not in Next.js request context (e.g. testing)
    }
  }

  if (!headers) {
    throw new AuthenticationError('UNAUTHENTICATED', 'يجب تسجيل الدخول للوصول إلى هذه الشاشة.');
  }

  const now = Date.now();
  const auth = getAuth();
  const sessionData = await auth.api.getSession({
    headers,
    query: { disableRefresh: true, disableCookieCache: true },
  });

  if (!sessionData || !sessionData.session || !sessionData.user) {
    const rbActor = await resolveRememberedBrowserActor(headers, now, options);
    if (rbActor) {
      return rbActor;
    }
    throw new AuthenticationError('UNAUTHENTICATED', 'جلسة غير صالحة أو تم إنهاؤها.');
  }

  const { session } = sessionData;
  const prisma = getPrismaClient();

  const dbSession = await prisma.session.findUnique({
    where: { id: session.id },
    select: {
      userId: true,
      credentialVersion: true,
      rememberedBrowserSession: {
        select: {
          rememberedBrowserId: true,
          freshUntil: true,
          rememberedBrowser: {
            select: {
              id: true,
              tokenHash: true,
              userId: true,
              credentialVersion: true,
              createdAt: true,
              expiresAt: true,
              revokedAt: true,
            },
          },
        },
      },
      user: {
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          twoFactorEnabled: true,
          credentialVersion: true,
          twoFactors: { orderBy: { id: 'asc' }, select: { verified: true } },
          accounts: {
            where: { providerId: 'credential' },
            orderBy: { id: 'asc' },
            select: { updatedAt: true },
          },
        },
      },
    },
  });

  const user = dbSession?.user;
  if (!user || dbSession.userId !== sessionData.user.id) {
    const rbActor = await resolveRememberedBrowserActor(headers, now, options);
    if (rbActor) {
      return rbActor;
    }
    throw new AuthenticationError('UNAUTHENTICATED', 'المستخدم المرتبط بهذه الجلسة غير موجود.');
  }

  if (!isLegacyRole(user.role)) {
    throw new AuthenticationError('UNAUTHENTICATED', 'الحساب غير متاح.');
  }
  // Mandatory MFA enforcement check (never bypassed by remembered browser):
  if (user.role === 'OWNER' && user.twoFactorEnabled !== true) {
    throw new AuthenticationError(
      'MFA_REQUIRED',
      'المصادقة الثنائية إلزامية لحساب المالك ولا يمكن تعطيلها أو تجاوزها.'
    );
  }

  const is2faEnabled = Boolean(user.twoFactorEnabled);
  const twoFactorRecord = user.twoFactors?.[0];

  if (is2faEnabled && !options.allowIncompleteMfa) {
    if (!twoFactorRecord || twoFactorRecord.verified === false) {
      throw new AuthenticationError('MFA_REQUIRED', 'يلزم استكمال التحقق الثنائي (TOTP) للوصول.');
    }
  }

  // Enforce session.credentialVersion === user.credentialVersion fail-closed (no RB fallback)
  if (
    dbSession.credentialVersion === null ||
    dbSession.credentialVersion === undefined ||
    user.credentialVersion === null ||
    user.credentialVersion === undefined ||
    dbSession.credentialVersion !== user.credentialVersion
  ) {
    await prisma.session.delete({ where: { id: session.id } }).catch(() => {});
    throw new AuthenticationError(
      'SESSION_EXPIRED',
      'تم تغيير كلمة المرور أو إثبات الهوية. يلزم إعادة تسجيل الدخول.'
    );
  }

  const sessionCreatedAt = new Date(session.createdAt).getTime();
  const sessionUpdatedAt = new Date(session.updatedAt).getTime();
  const sessionExpiresAt = new Date(session.expiresAt).getTime();

  // Check if credentials were changed after session creation (no RB fallback)
  const account = user.accounts?.[0];
  if (account && sessionCreatedAt < new Date(account.updatedAt).getTime()) {
    await prisma.session.delete({ where: { id: session.id } }).catch(() => {});
    throw new AuthenticationError(
      'SESSION_EXPIRED',
      'تم تغيير كلمة المرور الخاصة بالحساب. يلزم إعادة تسجيل الدخول.'
    );
  }

  const isPastOrdinaryLimits =
    sessionExpiresAt <= now ||
    now - sessionCreatedAt > MAX_SESSION_LIFETIME_MS ||
    now - sessionUpdatedAt > INACTIVITY_TIMEOUT_MS;

  const rbLink = dbSession.rememberedBrowserSession;
  let linkedGrantId: string | null = null;

  if (rbLink) {
    const grant = rbLink.rememberedBrowser;
    if (
      !grant ||
      grant.userId !== user.id ||
      grant.credentialVersion !== user.credentialVersion ||
      !isRememberedBrowserWithinCap(grant, now)
    ) {
      await prisma.session.delete({ where: { id: session.id } }).catch(() => {});
      throw new AuthenticationError(
        'SESSION_EXPIRED',
        'انتهت صلاحية المتصفح المتذكّر أو تم إلغاؤه. يلزم إعادة تسجيل الدخول.'
      );
    }

    const cookieMatches = doesCookieMatchGrantHash(headers, grant.tokenHash);
    if (!cookieMatches) {
      if (rbLink.freshUntil === null || isPastOrdinaryLimits) {
        await prisma.session.delete({ where: { id: session.id } }).catch(() => {});
        throw new AuthenticationError(
          'SESSION_EXPIRED',
          'تم فقدان رمز المتصفح المتذكّر. يلزم إعادة تسجيل الدخول.'
        );
      }
      // Fresh Password+TOTP session within ordinary 60m/12h limits remains usable without RB privilege.
      linkedGrantId = null;
    } else {
      linkedGrantId = grant.id;
    }
  }

  if (sessionExpiresAt <= now) {
    await prisma.session.delete({ where: { id: session.id } }).catch(() => {});
    const rbActor = await resolveRememberedBrowserActor(headers, now, options);
    if (rbActor) {
      return rbActor;
    }
    throw new AuthenticationError('SESSION_EXPIRED', 'انتهت صلاحية الجلسة. برجاء تسجيل الدخول مجدداً.');
  }

  if (now - sessionCreatedAt > MAX_SESSION_LIFETIME_MS) {
    await prisma.session.delete({ where: { id: session.id } }).catch(() => {});
    const rbActor = await resolveRememberedBrowserActor(headers, now, options);
    if (rbActor) {
      return rbActor;
    }
    throw new AuthenticationError(
      'SESSION_EXPIRED',
      'انتهت مدة الجلسة القصوى (12 ساعة). برجاء تسجيل الدخول مجدداً.'
    );
  }

  if (now - sessionUpdatedAt > INACTIVITY_TIMEOUT_MS) {
    await prisma.session.delete({ where: { id: session.id } }).catch(() => {});
    const rbActor = await resolveRememberedBrowserActor(headers, now, options);
    if (rbActor) {
      return rbActor;
    }
    throw new AuthenticationError(
      'SESSION_INACTIVE',
      'تم قفل الجلسة لعدم النشاط لمدة تتجاوز 60 دقيقة.'
    );
  }

  const actor: Actor = {
    id: user.id,
    name: user.name,
    email: user.email,
    role: user.role,
    sessionId: session.id,
    twoFactorVerified: is2faEnabled ? Boolean(twoFactorRecord?.verified) : true,
    rememberedBrowserId: linkedGrantId,
  };

  if (options.requiredPermission) {
    assertAuthorized(actor, options.requiredPermission);
  }

  // Update session updatedAt to slide the inactivity window ONLY after all auth + permission checks pass
  // Debounce DB writes (60s threshold << 60m INACTIVITY_TIMEOUT_MS) to avoid row-lock contention on parallel RSC requests.
  if (options.touchSession !== false && now - sessionUpdatedAt >= 60_000) {
    await prisma.session
      .updateMany({
        where: {
          id: session.id,
          userId: user.id,
          credentialVersion: user.credentialVersion,
        },
        data: { updatedAt: new Date() },
      })
      .catch(() => {});
  }

  return actor;
}
