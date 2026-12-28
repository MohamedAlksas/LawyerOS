import { createHmac } from 'node:crypto';
import { NextResponse } from 'next/server';
import { getIP } from 'better-auth/api';
import { getPrismaClient, getTrustedOrigins, isTrustedHostHeader } from '@/lib/auth';
import { getEnv, parseTrustedProxyIps } from '@/lib/env';
import { requireActor } from '@/modules/identity/require-actor';
import {
  REMEMBERED_BROWSER_COOKIE_HTTP,
  REMEMBERED_BROWSER_COOKIE_HTTPS,
  hasAnyRememberedBrowserCookie,
  resumeSessionForRememberedBrowser,
} from '@/modules/identity/remembered-browsers';
import { AuthenticationError } from '@/modules/identity/types';

export const dynamic = 'force-dynamic';

function isHttpsAuthUrl(): boolean {
  return new URL(getEnv().BETTER_AUTH_URL).protocol === 'https:';
}

function getActiveSessionCookieName():
  | '__Secure-better-auth.session_token'
  | 'better-auth.session_token' {
  return isHttpsAuthUrl()
    ? '__Secure-better-auth.session_token'
    : 'better-auth.session_token';
}

function signSessionCookieValue(token: string, secret: string): string {
  const sig = createHmac('sha256', secret).update(token).digest('base64');
  return `${token}.${sig}`;
}

function clearRememberedBrowserCookies(res: NextResponse): void {
  for (const name of [REMEMBERED_BROWSER_COOKIE_HTTP, REMEMBERED_BROWSER_COOKIE_HTTPS]) {
    res.cookies.set(name, '', {
      path: '/',
      maxAge: 0,
      httpOnly: true,
      sameSite: 'lax',
      secure: name.startsWith('__Secure-'),
    });
  }
}

function resolveClientIp(request: Request): string | null {
  try {
    return getIP(request, {
      advanced: {
        ipAddress: {
          trustedProxies: parseTrustedProxyIps(getEnv().TRUSTED_PROXY_IPS),
        },
      },
    } as Parameters<typeof getIP>[1]);
  } catch {
    return null;
  }
}

export async function GET(request: Request) {
  const headers = {
    'Cache-Control': 'private, no-store',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    Vary: 'Cookie, Origin, Host',
  };
  const secFetchSite = request.headers.get('sec-fetch-site')?.trim().toLowerCase();
  if (secFetchSite !== undefined && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return new NextResponse(null, { status: 403, headers });
  }
  try {
    const trustedOrigins = getTrustedOrigins();
    const host = request.headers.get('host');
    if (host !== null && !isTrustedHostHeader(host, trustedOrigins)) {
      return new NextResponse(null, { status: 403, headers });
    }
    const origin = request.headers.get('origin');
    if (origin !== null && !trustedOrigins.has(origin)) {
      return new NextResponse(null, { status: 403, headers });
    }
    const actor = await requireActor({ headers: request.headers, touchSession: false });

    if (actor.sessionId.startsWith('rb:') && actor.rememberedBrowserId) {
      const resumed = await resumeSessionForRememberedBrowser(actor.rememberedBrowserId, {
        expectedUserId: actor.id,
        ipAddress: resolveClientIp(request),
        userAgent: request.headers.get('user-agent'),
      });
      if (!resumed) {
        const res = new NextResponse(null, { status: 401, headers });
        clearRememberedBrowserCookies(res);
        return res;
      }

      const maxAge = Math.max(
        1,
        Math.min(12 * 3600, Math.floor((resumed.expiresAt.getTime() - Date.now()) / 1000))
      );
      const res = NextResponse.json(
        {
          actorId: actor.id,
          sessionId: resumed.sessionId,
          role: actor.role,
          name: actor.name,
          email: actor.email,
          resumed: true,
          sessionExpiresAt: resumed.expiresAt.toISOString(),
          rememberedBrowserExpiresAt: resumed.rememberedBrowserExpiresAt.toISOString(),
        },
        { headers }
      );
      res.cookies.set(
        getActiveSessionCookieName(),
        signSessionCookieValue(resumed.sessionToken, getEnv().BETTER_AUTH_SECRET),
        {
          path: '/',
          httpOnly: true,
          sameSite: 'lax',
          secure: isHttpsAuthUrl(),
          maxAge,
        }
      );
      return res;
    }

    const prisma = getPrismaClient();
    const sessionRow = await prisma.session.findUnique({
      where: { id: actor.sessionId },
      select: {
        expiresAt: true,
        rememberedBrowserSession: {
          select: {
            rememberedBrowser: {
              select: { expiresAt: true },
            },
          },
        },
      },
    });

    return NextResponse.json(
      {
        actorId: actor.id,
        sessionId: actor.sessionId,
        role: actor.role,
        name: actor.name,
        email: actor.email,
        resumed: false,
        sessionExpiresAt: sessionRow?.expiresAt.toISOString() ?? null,
        rememberedBrowserExpiresAt:
          sessionRow?.rememberedBrowserSession?.rememberedBrowser?.expiresAt.toISOString() ?? null,
      },
      { headers }
    );
  } catch (error) {
    if (error instanceof AuthenticationError) {
      const res = new NextResponse(null, { status: 401, headers });
      if (hasAnyRememberedBrowserCookie(request.headers)) {
        clearRememberedBrowserCookies(res);
      }
      return res;
    }
    return new NextResponse(null, { status: 503, headers });
  }
}
