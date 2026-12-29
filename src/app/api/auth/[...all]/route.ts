import { auth, getPrismaClient, getTrustedOrigins, isTrustedHostHeader } from '@/lib/auth';
import { getEnv, getPasskeyConfig, parseTrustedProxyIps, redactErrorMessage } from '@/lib/env';
import { getIP } from 'better-auth/api';
import { NextRequest, NextResponse } from 'next/server';
import { requireActor } from '@/modules/identity/require-actor';
import { regenerateRecoveryCodes } from '@/modules/identity/recovery-codes';
import {
  PASSKEY_FRESH_AUTH_WINDOW_MS,
  PASSKEY_MAX_NAME_LENGTH,
  assertFreshSessionForPasskeyManagement,
  assertFreshStrongAuthSession,
  clearStrongAuthProofs,
  listUserPasskeys,
  reauthenticateForFreshSession,
  recordStrongAuthProof,
  serializePasskeySummary,
  verifyPasskeyAssertionServerSide,
} from '@/modules/identity/passkeys';
import {
  REMEMBERED_BROWSER_COOKIE_HTTP,
  REMEMBERED_BROWSER_COOKIE_HTTPS,
  REMEMBERED_BROWSER_MFA_INTENT_PREFIX,
  SIGN_OUT_RETRY_COOKIE_HTTP,
  SIGN_OUT_RETRY_COOKIE_HTTPS,
  SIGN_OUT_RETRY_TTL_SECONDS,
  type SignOutRememberedBrowserResult,
  type SignOutRetryPayload,
  createSignOutRetryCookieValue,
  deleteSessionMarkers,
  doesCookieMatchGrantHash,
  extractRememberedBrowserTokenFromHeaders,
  getRememberedBrowserCookieAttributes,
  hasAnyRememberedBrowserCookie,
  hashRememberedBrowserToken,
  isRememberedBrowserWithinCap,
  issueRememberedBrowser,
  markPasskeyUvSession,
  parseSignOutRetryCookieFromHeaders,
  revokeAllRememberedBrowsersForUser,
  revokeRememberedBrowserByHeadersOrSession,
} from '@/modules/identity/remembered-browsers';
import {
  ACCOUNT_MAX_FAILED_ATTEMPTS,
  isAccountLocked,
  isSignInLocked,
  isTwoFactorLocked,
  recordAccountAuthFailure,
  recordSignInAuthFailure,
  resetAccountAuthFailure,
  resetSignInAuthFailure,
  withUserAuthSerialization,
} from '@/modules/identity/lockout';
import { AuthenticationError, AuthorizationError } from '@/modules/identity/types';
import { recordAuditEvent } from '@/lib/audit';
import { randomUUID, createHmac, timingSafeEqual } from 'crypto';
import {
  getUserCredentialVersion,
  setSessionCredentialVersion,
  isSessionCredentialVersionMismatched,
  extractRawTokens,
} from '@/modules/identity/credential-version';
import { stripCookiesByName } from '@/modules/identity/cookie-header';

import { MAX_SESSION_LIFETIME_MS, INACTIVITY_TIMEOUT_MS } from '@/modules/identity/session-limits';

const MAX_AUTH_BODY_BYTES = 32 * 1024; // 32 KiB
const ALLOWED_GET_AUTH_PATHS = new Set([
  '/api/auth/get-session',
  '/api/auth/passkey/generate-register-options',
  '/api/auth/passkey/generate-authenticate-options',
  '/api/auth/passkey/list-user-passkeys',
]);
const ALLOWED_POST_AUTH_PATHS = new Set([
  '/api/auth/sign-in/email',
  '/api/auth/sign-out',
  '/api/auth/change-password',
  '/api/auth/two-factor/verify-totp',
  '/api/auth/two-factor/verify-backup-code',
  '/api/auth/two-factor/generate-backup-codes',
  '/api/auth/passkey/verify-registration',
  '/api/auth/passkey/verify-authentication',
  '/api/auth/passkey/delete-passkey',
  '/api/auth/passkey/update-passkey',
  '/api/auth/passkey/reauthenticate',
]);
const PASSKEY_CEREMONY_PATHS = new Set([
  '/api/auth/passkey/generate-register-options',
  '/api/auth/passkey/generate-authenticate-options',
  '/api/auth/passkey/verify-registration',
  '/api/auth/passkey/verify-authentication',
]);

function isMalformedAuthPath(pathname: string): boolean {
  return pathname.includes('//') || pathname.endsWith('/');
}

function resolveAuthClientIp(request: NextRequest): string | null {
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

function noStoreJson(body: unknown, init?: ResponseInit): NextResponse {
  const res = NextResponse.json(body, init);
  res.headers.set('Cache-Control', 'private, no-store');
  res.headers.set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  res.headers.set('X-Content-Type-Options', 'nosniff');
  res.headers.set('X-Frame-Options', 'DENY');
  return res;
}

function verifyAuthRequestOrigin(request: NextRequest): NextResponse | null {
  const secFetchSite = request.headers.get('sec-fetch-site')?.trim().toLowerCase();
  if (secFetchSite !== undefined && secFetchSite !== 'same-origin' && secFetchSite !== 'none') {
    return noStoreJson({ error: 'Origin غير صالح أو غير موثوق.' }, { status: 403 });
  }
  try {
    const trustedOrigins = getTrustedOrigins();
    const host = request.headers.get('host');
    if (host !== null && !isTrustedHostHeader(host, trustedOrigins)) {
      return noStoreJson({ error: 'Origin غير صالح أو غير موثوق.' }, { status: 403 });
    }
    const origin = request.headers.get('origin');
    if (request.method === 'POST') {
      if (!origin || !trustedOrigins.has(origin)) {
        return noStoreJson({ error: 'Origin غير صالح أو غير موثوق.' }, { status: 403 });
      }
    } else if (origin !== null && !trustedOrigins.has(origin)) {
      return noStoreJson({ error: 'Origin غير صالح أو غير موثوق.' }, { status: 403 });
    }
  } catch {
    return noStoreJson(
      { error: 'حدث خطأ غير متوقع أثناء التحقق من مصدر الطلب.' },
      { status: 500 }
    );
  }
  return null;
}

function verifyPasskeyRequestOrigin(request: NextRequest): NextResponse | null {
  try {
    const allowedOrigins = new Set(getPasskeyConfig().origins);
    const host = request.headers.get('host');
    if (host !== null && !isTrustedHostHeader(host, allowedOrigins)) {
      return noStoreJson({ error: 'نطاق مفتاح المرور (RP/Origin) غير مسموح به.' }, { status: 403 });
    }
    const origin = request.headers.get('origin');
    if (request.method === 'POST') {
      if (!origin || !allowedOrigins.has(origin)) {
        return noStoreJson({ error: 'مصدر الطلب غير مسموح به لمفتاح المرور.' }, { status: 403 });
      }
    } else if (origin !== null && !allowedOrigins.has(origin)) {
      return noStoreJson({ error: 'مصدر الطلب غير مسموح به لمفتاح المرور.' }, { status: 403 });
    }
  } catch {
    return noStoreJson(
      { error: 'حدث خطأ غير متوقع أثناء التحقق من إعدادات مفاتيح المرور.' },
      { status: 500 }
    );
  }
  return null;
}

function signSessionCookieValue(token: string, secret: string): string {
  const sig = createHmac('sha256', secret).update(token).digest('base64');
  return `${token}.${sig}`;
}

async function readBoundedAuthBody(
  request: NextRequest
): Promise<{ bodyBytes: Buffer | null; errorResponse?: NextResponse }> {
  const contentLengthHeader = request.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const trimmedLength = contentLengthHeader.trim();
    if (!/^\d+$/.test(trimmedLength)) {
      return {
        bodyBytes: null,
        errorResponse: noStoreJson(
          { error: 'ترويسة طول المحتوى (Content-Length) غير صالحة.', code: 'BAD_REQUEST' },
          { status: 400 }
        ),
      };
    }
    const parsedLength = Number(trimmedLength);
    if (!Number.isSafeInteger(parsedLength) || parsedLength > MAX_AUTH_BODY_BYTES) {
      return {
        bodyBytes: null,
        errorResponse: noStoreJson(
          { error: 'حجم الطلب يتجاوز الحد الأقصى المسموح به.', code: 'PAYLOAD_TOO_LARGE' },
          { status: 413 }
        ),
      };
    }
  }

  if (!request.body) {
    return { bodyBytes: null };
  }

  const reader = request.body.getReader();
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      totalBytes += value.byteLength;
      if (totalBytes > MAX_AUTH_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        return {
          bodyBytes: null,
          errorResponse: noStoreJson(
            { error: 'حجم الطلب يتجاوز الحد الأقصى المسموح به.', code: 'PAYLOAD_TOO_LARGE' },
            { status: 413 }
          ),
        };
      }
      chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore already released lock
    }
  }

  return { bodyBytes: chunks.length > 0 ? Buffer.concat(chunks) : Buffer.alloc(0) };
}

const TRUSTED_DEVICE_COOKIE_NAMES = new Set([
  'better-auth.trust_device',
  '__Secure-better-auth.trust_device',
  'better-auth.dont_remember',
  '__Secure-better-auth.dont_remember',
]);

const MFA_STRIP_COOKIE_NAMES = new Set([
  'better-auth.session_token',
  '__Secure-better-auth.session_token',
  'better-auth.dont_remember',
  '__Secure-better-auth.dont_remember',
]);

function stripTrustedDeviceCookieHeader(cookieHeader: string | null): string | null {
  return stripCookiesByName(cookieHeader, TRUSTED_DEVICE_COOKIE_NAMES);
}

function stripMfaBypassCookieHeader(cookieHeader: string | null): string | null {
  return stripCookiesByName(cookieHeader, MFA_STRIP_COOKIE_NAMES);
}

function buildBoundedNextRequest(request: NextRequest, bodyBytes: Buffer | null): NextRequest {
  if (bodyBytes === null) {
    return request;
  }
  const nextHeaders = new Headers(request.headers);
  nextHeaders.delete('content-length');
  if (
    request.nextUrl.pathname === '/api/auth/sign-in/email' ||
    request.nextUrl.pathname === '/api/auth/passkey/verify-authentication'
  ) {
    const cleaned = stripTrustedDeviceCookieHeader(nextHeaders.get('cookie'));
    if (cleaned === '') {
      nextHeaders.delete('cookie');
    } else if (cleaned !== null) {
      nextHeaders.set('cookie', cleaned);
    }
  }
  return new NextRequest(request.url, {
    method: request.method,
    headers: nextHeaders,
    body: bodyBytes.byteLength > 0 ? new Uint8Array(bodyBytes) : undefined,
  });
}

function parseBoundedJsonObject(bodyBytes: Buffer | null): Record<string, unknown> | null {
  if (!bodyBytes || bodyBytes.byteLength === 0) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(bodyBytes.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function formatSetCookieHeader(
  name: string,
  value: string,
  options: {
    path?: string;
    maxAge?: number;
    expires?: Date;
    httpOnly?: boolean;
    sameSite?: 'lax' | 'strict' | 'none';
    secure?: boolean;
  }
): string {
  const parts = [`${name}=${encodeURIComponent(value)}`];
  if (options.path) {
    parts.push(`Path=${options.path}`);
  }
  if (options.maxAge !== undefined) {
    parts.push(`Max-Age=${Math.floor(options.maxAge)}`);
  }
  if (options.expires) {
    parts.push(`Expires=${options.expires.toUTCString()}`);
  }
  if (options.httpOnly) {
    parts.push('HttpOnly');
  }
  if (options.sameSite) {
    const label =
      options.sameSite === 'lax'
        ? 'Lax'
        : options.sameSite === 'strict'
          ? 'Strict'
          : 'None';
    parts.push(`SameSite=${label}`);
  }
  if (options.secure) {
    parts.push('Secure');
  }
  return parts.join('; ');
}

function appendSetCookie(
  target: NextResponse,
  name: string,
  value: string,
  options: Parameters<typeof formatSetCookieHeader>[2]
): void {
  target.headers.append('set-cookie', formatSetCookieHeader(name, value, options));
}

function clearAuthCookie(res: NextResponse, name: string): void {
  appendSetCookie(res, name, '', {
    path: '/',
    maxAge: 0,
    httpOnly: true,
    sameSite: 'lax',
    secure: name.startsWith('__Secure-'),
  });
}

function clearRememberedBrowserCookies(res: NextResponse): void {
  clearAuthCookie(res, REMEMBERED_BROWSER_COOKIE_HTTP);
  clearAuthCookie(res, REMEMBERED_BROWSER_COOKIE_HTTPS);
}

function clearSignOutRetryCookies(res: NextResponse): void {
  for (const name of [SIGN_OUT_RETRY_COOKIE_HTTP, SIGN_OUT_RETRY_COOKIE_HTTPS]) {
    appendSetCookie(res, name, '', {
      path: '/api/auth/sign-out',
      maxAge: 0,
      httpOnly: true,
      sameSite: 'lax',
      secure: name.startsWith('__Secure-'),
    });
  }
}

function clearAllLocalSignOutCookies(res: NextResponse): void {
  clearAuthCookie(res, 'better-auth.session_token');
  clearAuthCookie(res, '__Secure-better-auth.session_token');
  clearRememberedBrowserCookies(res);
}

function appendSetCookies(target: NextResponse, source: Response): void {
  const cookies = source.headers.getSetCookie?.() ?? [];
  if (cookies.length > 0) {
    for (const cookie of cookies) {
      target.headers.append('set-cookie', cookie);
    }
    return;
  }
  const single = source.headers.get('set-cookie');
  if (single) {
    target.headers.append('set-cookie', single);
  }
}

function isHttpsAuthUrl(): boolean {
  return new URL(getEnv().BETTER_AUTH_URL).protocol === 'https:';
}

function getActiveTwoFactorCookieName(): '__Secure-better-auth.two_factor' | 'better-auth.two_factor' {
  return isHttpsAuthUrl()
    ? '__Secure-better-auth.two_factor'
    : 'better-auth.two_factor';
}

function getActiveSessionCookieName():
  | '__Secure-better-auth.session_token'
  | 'better-auth.session_token' {
  return isHttpsAuthUrl()
    ? '__Secure-better-auth.session_token'
    : 'better-auth.session_token';
}

function unquoteCookieValue(val: string): string {
  if (val.length >= 2 && val.startsWith('"') && val.endsWith('"')) {
    return val.slice(1, -1);
  }
  return val;
}

/**
 * Verifies a Better Auth HMAC-SHA256 signed cookie entry (`name=value.base64Sig`).
 * Returns the verified raw cookie payload if valid, or null on any format/signature mismatch.
 */
function verifySignedCookieEntry(cookieEntry: string, secret: string): string | null {
  const pair = cookieEntry.split(';', 1)[0]?.trim() ?? '';
  const eqIdx = pair.indexOf('=');
  if (eqIdx === -1) return null;
  const rawVal = unquoteCookieValue(pair.slice(eqIdx + 1).trim());
  if (!rawVal) return null;

  let decodedVal: string;
  try {
    decodedVal = decodeURIComponent(rawVal);
  } catch {
    return null;
  }

  const dotIdx = decodedVal.lastIndexOf('.');
  if (dotIdx < 1) return null;

  const signedValue = decodedVal.substring(0, dotIdx);
  const signature = decodedVal.substring(dotIdx + 1);
  if (signature.length !== 44 || !signature.endsWith('=')) {
    return null;
  }

  const expectedSig = createHmac('sha256', secret).update(signedValue).digest('base64');
  const sigBuf = Buffer.from(signature, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expectedBuf.length || !timingSafeEqual(sigBuf, expectedBuf)) {
    return null;
  }

  return signedValue;
}

function findNonEmptyCookieEntries(cookies: string[], name: string): string[] {
  return cookies.filter((c) => {
    const eqIdx = c.indexOf('=');
    if (eqIdx === -1) return false;
    const key = c.slice(0, eqIdx).trim();
    if (key !== name) return false;
    const rawVal = c.slice(eqIdx + 1).trim();
    return unquoteCookieValue(rawVal).trim().length > 0;
  });
}

function isUndefinedTableError(error: unknown): boolean {
  let curr: unknown = error;
  for (let depth = 0; depth < 6 && curr && typeof curr === 'object'; depth++) {
    const obj = curr as { code?: unknown; message?: unknown; cause?: unknown };
    if (obj.code === '42P01' || obj.code === 'P2021') {
      return true;
    }
    if (typeof obj.message === 'string' && /relation\s+"?audit_event"?\s+does not exist/i.test(obj.message)) {
      return true;
    }
    curr = obj.cause;
  }
  return false;
}

async function auditIdentityOutcome(
  userId: string,
  action: string,
  options: { changedFields?: Record<string, unknown>; failClosed?: boolean } = {}
) {
  try {
    await recordAuditEvent(getPrismaClient(), {
      userId,
      action,
      entityType: 'User',
      entityId: userId,
      ...(options.changedFields ? { changedFields: options.changedFields } : {}),
    });
  } catch (err) {
    if (options.failClosed && !isUndefinedTableError(err)) {
      throw err;
    }
    console.error(`[Identity Audit] Failed to persist ${action}: ${redactErrorMessage(err)}`);
  }
}

function auditSignInMfa(
  userId: string,
  accepted: boolean,
  method: 'totp' | 'backup_code',
  failClosed = false
) {
  return auditIdentityOutcome(
    userId,
    accepted ? 'VERIFY_SIGN_IN_MFA' : 'REJECT_SIGN_IN_MFA',
    { changedFields: { method }, failClosed }
  );
}

async function handleAuthSecurityGuards(
  request: NextRequest,
  normalizedPath: string
): Promise<NextResponse | null> {
  // R02: Strip trusted device cookies on sign-in and passkey verification
  if (
    normalizedPath === '/api/auth/sign-in/email' ||
    normalizedPath === '/api/auth/passkey/verify-authentication'
  ) {
    const cleaned = stripTrustedDeviceCookieHeader(request.headers.get('cookie'));
    if (cleaned !== null) {
      try {
        request.headers.set('cookie', cleaned);
      } catch {
        // Headers may be immutable in some runtimes; buildBoundedNextRequest also strips them.
      }
    }
  }

  const isSessionLifecycleExempt =
    (request.method === 'POST' &&
      (normalizedPath === '/api/auth/sign-out' ||
        normalizedPath === '/api/auth/sign-in/email' ||
        normalizedPath === '/api/auth/passkey/verify-authentication' ||
        normalizedPath === '/api/auth/two-factor/verify-totp' ||
        normalizedPath === '/api/auth/two-factor/verify-backup-code')) ||
    (request.method === 'GET' &&
      normalizedPath === '/api/auth/passkey/generate-authenticate-options');

  // B1 / B2: Resolve verified session authoritatively through provider without refresh/cache
  const cookieHeader = request.headers.get('cookie');
  if (
    !isSessionLifecycleExempt &&
    cookieHeader &&
    (cookieHeader.includes('better-auth.session_token') ||
      cookieHeader.includes('__Secure-better-auth.session_token'))
  ) {
    try {
      // Evaluate session using original request headers without synthetic cookie rewriting (R02, R03)
      // The guard and downstream provider handler must evaluate the exact same provider-configured session.
      const sessionData = await auth.api.getSession({
        headers: request.headers,
        query: {
          disableRefresh: true,
          disableCookieCache: true,
        },
      });

      if (sessionData && sessionData.session) {
        const { session } = sessionData;
        const now = Date.now();
        const sessionCreatedAt = new Date(session.createdAt).getTime();
        const sessionUpdatedAt = new Date(session.updatedAt).getTime();
        const sessionExpiresAt = new Date(session.expiresAt).getTime();

        const isExpired =
          sessionExpiresAt <= now ||
          now - sessionCreatedAt > MAX_SESSION_LIFETIME_MS;
        const isInactive = now - sessionUpdatedAt > INACTIVITY_TIMEOUT_MS;

        // Check if credential was changed after session creation (B3 & R11-01)
        let isCredentialInvalidated = false;
        const prisma = getPrismaClient();
        const account = await prisma.account.findFirst({
          where: { userId: session.userId, providerId: 'credential' },
          orderBy: { id: 'asc' },
        });
        if (account && sessionCreatedAt < new Date(account.updatedAt).getTime()) {
          isCredentialInvalidated = true;
        }

        // R11-01: Enforce session.credentialVersion === user.credentialVersion
        const isVersionMismatched = await isSessionCredentialVersionMismatched(
          session.userId,
          session.id
        );
        if (isVersionMismatched) {
          isCredentialInvalidated = true;
        }

        if (isExpired || isInactive || isCredentialInvalidated) {
          // Immediately evict session from database so library handlers cannot revive it
          await prisma.session.delete({ where: { id: session.id } }).catch(() => {});

          const response = noStoreJson(
            {
              error: isInactive
                ? 'تم قفل الجلسة لعدم النشاط لمدة تتجاوز 60 دقيقة.'
                : isCredentialInvalidated
                  ? 'تم تغيير كلمة المرور الخاصة بالحساب. يلزم إعادة تسجيل الدخول.'
                  : 'انتهت مدة صلاحية الجلسة (الحد الأقصى 12 ساعة).',
            },
            { status: 401 }
          );
          clearAuthCookie(response, 'better-auth.session_token');
          clearAuthCookie(response, '__Secure-better-auth.session_token');
          if (isCredentialInvalidated) {
            await revokeAllRememberedBrowsersForUser(session.userId, {
              actorId: session.userId,
              reason: 'CREDENTIAL_INVALIDATED',
            }).catch(() => {});
            clearRememberedBrowserCookies(response);
          }
          return response;
        }

        const rbLink = await prisma.rememberedBrowserSession.findUnique({
          where: { sessionId: session.id },
          select: {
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
        });
        if (rbLink) {
          const grant = rbLink.rememberedBrowser;
          const grantValid =
            Boolean(grant) &&
            grant.userId === session.userId &&
            !isVersionMismatched &&
            isRememberedBrowserWithinCap(grant, now);
          const cookieMatches =
            grantValid && doesCookieMatchGrantHash(request.headers, grant.tokenHash);
          if (!grantValid || (!cookieMatches && rbLink.freshUntil === null)) {
            await prisma.session.delete({ where: { id: session.id } }).catch(() => {});
            const response = noStoreJson(
              {
                error: !grantValid
                  ? 'انتهت صلاحية المتصفح المتذكّر أو تم إلغاؤه. يلزم إعادة تسجيل الدخول.'
                  : 'تم فقدان رمز المتصفح المتذكّر. يلزم إعادة تسجيل الدخول.',
              },
              { status: 401 }
            );
            clearAuthCookie(response, 'better-auth.session_token');
            clearAuthCookie(response, '__Secure-better-auth.session_token');
            if (!grantValid) {
              clearRememberedBrowserCookies(response);
            }
            return response;
          }
        }

        const dbUser = await prisma.user.findUnique({
          where: { id: session.userId },
          select: {
            role: true,
            twoFactorEnabled: true,
            twoFactors: { orderBy: { id: 'asc' }, select: { verified: true } },
          },
        });
        const twoFactorRecord = dbUser?.twoFactors[0];
        const mfaRequiredForOwner =
          dbUser?.role === 'OWNER' && dbUser.twoFactorEnabled !== true;
        const mfaIncomplete =
          dbUser?.twoFactorEnabled === true &&
          (!twoFactorRecord || twoFactorRecord.verified !== true);

        if (!dbUser || mfaRequiredForOwner || mfaIncomplete) {
          await prisma.session.delete({ where: { id: session.id } }).catch(() => {});
          await revokeAllRememberedBrowsersForUser(session.userId, {
            actorId: session.userId,
            reason: 'MFA_REQUIRED',
          }).catch(() => {});
          const response = noStoreJson(
            {
              error: mfaRequiredForOwner
                ? 'المصادقة الثنائية إلزامية لحساب المالك ولا يمكن تعطيلها أو تجاوزها.'
                : 'يلزم استكمال التحقق الثنائي (TOTP) للوصول.',
            },
            { status: 403 }
          );
          clearAuthCookie(response, 'better-auth.session_token');
          clearAuthCookie(response, '__Secure-better-auth.session_token');
          clearRememberedBrowserCookies(response);
          return response;
        }
      }
    } catch {
      // Database not reachable or transient error: fail closed!
      return noStoreJson(
        { error: 'حدث خطأ غير متوقع أثناء التحقق من أمان الجلسة.' },
        { status: 500 }
      );
    }
  }

  return null;
}

async function privateAuthResponse(response: Response): Promise<Response> {
  const headers = new Headers(response.headers);
  headers.set('Cache-Control', 'private, no-store');
  headers.set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  if (
    response.status === 204 ||
    !response.body ||
    !headers.get('content-type')?.toLowerCase().includes('application/json')
  ) {
    return new Response(response.body, { status: response.status, headers });
  }
  const text = await response.text();
  if (!text) {
    return new Response(null, { status: response.status, headers });
  }
  headers.delete('content-length');
  headers.delete('content-encoding');
  try {
    const data: unknown = JSON.parse(text);
    return new Response(
      JSON.stringify(data, (key, value) =>
        key === 'token' || key === 'publicKey' || key === 'credentialID'
          ? undefined
          : value
      ),
      {
        status: response.status,
        headers,
      }
    );
  } catch {
    return new Response(text, {
      status: response.status,
      headers,
    });
  }
}

function mapPasskeyAuthError(err: unknown): NextResponse {
  if (err instanceof AuthenticationError) {
    if (err.code === 'RATE_LIMITED' || err.code === 'ACCOUNT_LOCKED') {
      return noStoreJson({ error: err.message, code: err.code }, { status: 429 });
    }
    if (err.code === 'SESSION_NOT_FRESH') {
      return noStoreJson({ error: err.message, code: 'SESSION_NOT_FRESH' }, { status: 403 });
    }
    if (err.code === 'MFA_REQUIRED') {
      const mfaRes = noStoreJson({ error: err.message, code: 'MFA_REQUIRED' }, { status: 403 });
      clearAuthCookie(mfaRes, 'better-auth.session_token');
      clearAuthCookie(mfaRes, '__Secure-better-auth.session_token');
      return mfaRes;
    }
    if (
      err.code === 'UNAUTHENTICATED' ||
      err.code === 'SESSION_EXPIRED' ||
      err.code === 'SESSION_INACTIVE'
    ) {
      const authRes = noStoreJson({ error: err.message, code: err.code }, { status: 401 });
      if (err.code === 'SESSION_EXPIRED' || err.code === 'SESSION_INACTIVE') {
        clearAuthCookie(authRes, 'better-auth.session_token');
        clearAuthCookie(authRes, '__Secure-better-auth.session_token');
      }
      return authRes;
    }
    return noStoreJson(
      {
        error: err.message,
        code: err.code,
        ...(err.remainingAttempts !== undefined
          ? { remainingAttempts: err.remainingAttempts }
          : {}),
      },
      { status: 400 }
    );
  }
  if (err instanceof AuthorizationError) {
    return noStoreJson({ error: err.message, code: 'FORBIDDEN' }, { status: 403 });
  }
  return noStoreJson(
    { error: 'حدث خطأ غير متوقع أثناء معالجة طلب مفتاح المرور.' },
    { status: 500 }
  );
}

export async function GET(request: NextRequest) {
  const originBlocked = verifyAuthRequestOrigin(request);
  if (originBlocked) return originBlocked;

  const normalizedPath = request.nextUrl.pathname;
  if (isMalformedAuthPath(normalizedPath) || !ALLOWED_GET_AUTH_PATHS.has(normalizedPath)) {
    return noStoreJson({ error: 'المسار غير موجود.' }, { status: 404 });
  }

  if (PASSKEY_CEREMONY_PATHS.has(normalizedPath)) {
    const passkeyOriginBlocked = verifyPasskeyRequestOrigin(request);
    if (passkeyOriginBlocked) return passkeyOriginBlocked;
  }

  const blocked = await handleAuthSecurityGuards(request, normalizedPath);
  if (blocked) return blocked;

  if (normalizedPath === '/api/auth/passkey/list-user-passkeys') {
    try {
      const actor = await requireActor({ headers: request.headers });
      const passkeys = await listUserPasskeys(actor.id);
      return noStoreJson(passkeys.map(serializePasskeySummary), { status: 200 });
    } catch (err) {
      return mapPasskeyAuthError(err);
    }
  }

  if (normalizedPath === '/api/auth/passkey/generate-register-options') {
    try {
      const actor = await requireActor({ headers: request.headers });
      await assertFreshSessionForPasskeyManagement(actor.sessionId, actor.id);
    } catch (err) {
      return mapPasskeyAuthError(err);
    }
  }

  if (normalizedPath === '/api/auth/passkey/generate-authenticate-options') {
    const authRes = await auth.handler(request);
    if (authRes.ok && request.nextUrl.searchParams.get('hint') === 'hybrid') {
      const payload = (await authRes.clone().json().catch(() => null)) as
        | Record<string, unknown>
        | null;
      if (payload) {
        const res = noStoreJson(
          {
            ...payload,
            hints: ['hybrid'],
          },
          { status: authRes.status }
        );
        appendSetCookies(res, authRes);
        return res;
      }
    }
    return privateAuthResponse(authRes);
  }

  return privateAuthResponse(await auth.handler(request));
}

export async function POST(request: NextRequest) {
  const originBlocked = verifyAuthRequestOrigin(request);
  if (originBlocked) return originBlocked;

  const normalizedPath = request.nextUrl.pathname;
  if (isMalformedAuthPath(normalizedPath)) {
    return noStoreJson({ error: 'المسار غير موجود.' }, { status: 404 });
  }

  // R02: Block public sign-up unconditionally
  if (
    normalizedPath === '/api/auth/sign-up' ||
    normalizedPath.startsWith('/api/auth/sign-up/')
  ) {
    return noStoreJson(
      { error: 'التسجيل العام محظور في نظام LawOffice OS.' },
      { status: 403 }
    );
  }

  // R02: Block two-factor disable unconditionally for all clients
  if (normalizedPath === '/api/auth/two-factor/disable') {
    return noStoreJson(
      { error: 'تعطيل المصادقة الثنائية محظور في نظام LawOffice OS لحماية حساب المالك.' },
      { status: 403 }
    );
  }

  if (!ALLOWED_POST_AUTH_PATHS.has(normalizedPath)) {
    return noStoreJson({ error: 'المسار غير موجود.' }, { status: 404 });
  }

  if (PASSKEY_CEREMONY_PATHS.has(normalizedPath)) {
    const passkeyOriginBlocked = verifyPasskeyRequestOrigin(request);
    if (passkeyOriginBlocked) return passkeyOriginBlocked;
  }

  const skipsGuard =
    normalizedPath === '/api/auth/two-factor/generate-backup-codes' ||
    normalizedPath === '/api/auth/passkey/reauthenticate';

  if (!skipsGuard) {
    const blocked = await handleAuthSecurityGuards(request, normalizedPath);
    if (blocked) return blocked;
  }

  const { bodyBytes, errorResponse: bodyError } = await readBoundedAuthBody(request);
  if (bodyError) return bodyError;

  const boundedRequest = buildBoundedNextRequest(request, bodyBytes);
  const clientIp = resolveAuthClientIp(boundedRequest);

  // Step-up reauthentication endpoint: verifies password (+ TOTP for OWNER / 2FA accounts)
  // and rotates the caller's session to a fresh session row before passkey enrollment/removal.
  if (normalizedPath === '/api/auth/passkey/reauthenticate') {
    const contentType = boundedRequest.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
    if (contentType !== 'application/json') {
      return noStoreJson({ error: 'صيغة الطلب غير صالحة.' }, { status: 400 });
    }
    try {
      const actor = await requireActor({ headers: boundedRequest.headers });
      const body = parseBoundedJsonObject(bodyBytes);
      if (!body) {
        return noStoreJson({ error: 'صيغة الطلب غير صالحة.' }, { status: 400 });
      }
      const currentPassword =
        typeof body.currentPassword === 'string'
          ? body.currentPassword
          : typeof body.password === 'string'
            ? body.password
            : '';
      const totpCode = typeof body.totpCode === 'string' ? body.totpCode : undefined;
      if (!currentPassword.trim()) {
        return noStoreJson(
          { error: 'كلمة المرور الحالية مطلوبة لتأكيد الهوية.', code: 'INVALID_CREDENTIALS' },
          { status: 400 }
        );
      }

      const fresh = await reauthenticateForFreshSession(actor, {
        currentPassword,
        totpCode,
        ipAddress: clientIp,
        userAgent: boundedRequest.headers.get('user-agent'),
      });
      const activeSessionName = getActiveSessionCookieName();
      const signedValue = signSessionCookieValue(
        fresh.sessionToken,
        getEnv().BETTER_AUTH_SECRET
      );
      const res = noStoreJson(
        {
          status: true,
          freshUntil: fresh.freshUntil.toISOString(),
        },
        { status: 200 }
      );
      const maxAge = Math.max(
        1,
        Math.min(12 * 3600, Math.floor((fresh.expiresAt.getTime() - Date.now()) / 1000))
      );
      appendSetCookie(res, activeSessionName, signedValue, {
        path: '/',
        httpOnly: true,
        sameSite: 'lax',
        secure: isHttpsAuthUrl(),
        maxAge,
      });
      return res;
    } catch (err) {
      return mapPasskeyAuthError(err);
    }
  }

  // Passkey registration verification: enforce active MFA actor, fresh session, and forbid createSession
  if (normalizedPath === '/api/auth/passkey/verify-registration') {
    const contentType = boundedRequest.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
    if (contentType !== 'application/json') {
      return noStoreJson({ error: 'صيغة الطلب غير صالحة.' }, { status: 400 });
    }
    const body = parseBoundedJsonObject(bodyBytes);
    if (!body) {
      return noStoreJson({ error: 'صيغة الطلب غير صالحة.' }, { status: 400 });
    }
    if (body.createSession === true) {
      return noStoreJson({ error: 'إنشاء جلسة أثناء التسجيل غير مسموح به.' }, { status: 400 });
    }
    if (typeof body.name === 'string' && body.name.trim().length > PASSKEY_MAX_NAME_LENGTH) {
      return noStoreJson(
        { error: `اسم مفتاح المرور يجب ألا يتجاوز ${PASSKEY_MAX_NAME_LENGTH} حرفاً.` },
        { status: 400 }
      );
    }
    let actorId: string;
    try {
      const actor = await requireActor({ headers: boundedRequest.headers });
      await assertFreshSessionForPasskeyManagement(actor.sessionId, actor.id);
      actorId = actor.id;
    } catch (err) {
      return mapPasskeyAuthError(err);
    }
    const sanitizedBody = { ...body };
    delete sanitizedBody.createSession;
    const nextHeaders = new Headers(boundedRequest.headers);
    nextHeaders.delete('content-length');
    const regReq = new NextRequest(boundedRequest.url, {
      method: boundedRequest.method,
      headers: nextHeaders,
      body: JSON.stringify(sanitizedBody),
    });
    const regRes = await auth.handler(regReq);
    if (regRes.ok) {
      const cloned = (await regRes.clone().json().catch(() => null)) as {
        id?: unknown;
        deviceType?: unknown;
        backedUp?: unknown;
      } | null;
      await auditIdentityOutcome(actorId, 'REGISTER_PASSKEY', {
        changedFields: {
          passkeyId: typeof cloned?.id === 'string' ? cloned.id : undefined,
          deviceType: typeof cloned?.deviceType === 'string' ? cloned.deviceType : undefined,
          backedUp: typeof cloned?.backedUp === 'boolean' ? cloned.backedUp : undefined,
        },
      });
    }
    return privateAuthResponse(regRes);
  }

  // Passkey delete: enforce active MFA actor, fresh session, and strict ownership check
  if (normalizedPath === '/api/auth/passkey/delete-passkey') {
    const contentType = boundedRequest.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
    if (contentType !== 'application/json') {
      return noStoreJson({ error: 'صيغة الطلب غير صالحة.' }, { status: 400 });
    }
    const body = parseBoundedJsonObject(bodyBytes);
    if (!body || typeof body.id !== 'string' || !body.id.trim()) {
      return noStoreJson({ error: 'معرّف مفتاح المرور غير صالح.' }, { status: 400 });
    }
    const passkeyId = body.id.trim();
    let actorId: string;
    let actorSessionId: string;
    try {
      const actor = await requireActor({ headers: boundedRequest.headers });
      await assertFreshSessionForPasskeyManagement(actor.sessionId, actor.id);
      actorId = actor.id;
      actorSessionId = actor.sessionId;
    } catch (err) {
      return mapPasskeyAuthError(err);
    }
    const existing = await getPrismaClient().passkey.findUnique({
      where: { id: passkeyId },
      select: { id: true, userId: true },
    });
    if (!existing) {
      await auditIdentityOutcome(actorId, 'REJECT_DELETE_PASSKEY', {
        changedFields: { passkeyId, reason: 'NOT_FOUND' },
      });
      return noStoreJson({ error: 'مفتاح المرور غير موجود.' }, { status: 404 });
    }
    if (existing.userId !== actorId) {
      await auditIdentityOutcome(actorId, 'REJECT_DELETE_PASSKEY', {
        changedFields: { passkeyId, reason: 'CROSS_ACCOUNT_DENIED' },
      });
      return noStoreJson({ error: 'غير مصرح بحذف هذا المفتاح.' }, { status: 403 });
    }
    const delRes = await auth.handler(boundedRequest);
    if (delRes.ok) {
      try {
        await revokeAllRememberedBrowsersForUser(actorId, {
          keepSessionId: actorSessionId,
          actorId,
          action: 'REVOKE_ALL_REMEMBERED_BROWSERS',
          reason: 'PASSKEY_DELETED',
        });
      } catch (err) {
        console.error(
          '[Identity Audit] Failed to revoke remembered browsers after passkey deletion:',
          redactErrorMessage(err)
        );
        const failRes = noStoreJson(
          {
            error:
              'تم حذف مفتاح المرور لكن تعذر إنهاء المتصفحات المتذكَّرة. يرجى إلغاؤها من إعدادات الأمان فوراً أو تغيير كلمة المرور.',
            code: 'REMEMBERED_BROWSER_REVOCATION_FAILED',
          },
          { status: 500 }
        );
        clearRememberedBrowserCookies(failRes);
        return failRes;
      }
      await auditIdentityOutcome(actorId, 'DELETE_PASSKEY', {
        changedFields: { passkeyId },
      });
      if (hasAnyRememberedBrowserCookie(boundedRequest.headers)) {
        const payload = (await delRes.clone().json().catch(() => null)) ?? { status: true };
        const res = noStoreJson(payload, { status: delRes.status });
        appendSetCookies(res, delRes);
        clearRememberedBrowserCookies(res);
        return privateAuthResponse(res);
      }
    }
    return privateAuthResponse(delRes);
  }

  // Passkey rename: enforce active MFA actor, bounded name, and strict ownership check
  if (normalizedPath === '/api/auth/passkey/update-passkey') {
    const contentType = boundedRequest.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
    if (contentType !== 'application/json') {
      return noStoreJson({ error: 'صيغة الطلب غير صالحة.' }, { status: 400 });
    }
    const body = parseBoundedJsonObject(bodyBytes);
    if (
      !body ||
      typeof body.id !== 'string' ||
      !body.id.trim() ||
      typeof body.name !== 'string' ||
      !body.name.trim()
    ) {
      return noStoreJson({ error: 'بيانات تحديث مفتاح المرور غير صالحة.' }, { status: 400 });
    }
    const passkeyId = body.id.trim();
    const cleanName = body.name.trim();
    if (cleanName.length > PASSKEY_MAX_NAME_LENGTH) {
      return noStoreJson(
        { error: `اسم مفتاح المرور يجب ألا يتجاوز ${PASSKEY_MAX_NAME_LENGTH} حرفاً.` },
        { status: 400 }
      );
    }
    let actorId: string;
    try {
      const actor = await requireActor({ headers: boundedRequest.headers });
      actorId = actor.id;
    } catch (err) {
      return mapPasskeyAuthError(err);
    }
    const existing = await getPrismaClient().passkey.findUnique({
      where: { id: passkeyId },
      select: { id: true, userId: true },
    });
    if (!existing) {
      await auditIdentityOutcome(actorId, 'REJECT_UPDATE_PASSKEY', {
        changedFields: { passkeyId, reason: 'NOT_FOUND' },
      });
      return noStoreJson({ error: 'مفتاح المرور غير موجود.' }, { status: 404 });
    }
    if (existing.userId !== actorId) {
      await auditIdentityOutcome(actorId, 'REJECT_UPDATE_PASSKEY', {
        changedFields: { passkeyId, reason: 'CROSS_ACCOUNT_DENIED' },
      });
      return noStoreJson({ error: 'غير مصرح بتعديل هذا المفتاح.' }, { status: 403 });
    }
    const nextHeaders = new Headers(boundedRequest.headers);
    nextHeaders.delete('content-length');
    const updReq = new NextRequest(boundedRequest.url, {
      method: boundedRequest.method,
      headers: nextHeaders,
      body: JSON.stringify({ id: passkeyId, name: cleanName }),
    });
    const updRes = await auth.handler(updReq);
    if (updRes.ok) {
      await auditIdentityOutcome(actorId, 'UPDATE_PASSKEY', {
        changedFields: { passkeyId },
      });
    }
    return privateAuthResponse(updRes);
  }

  // F06 & R11-03: Intercept raw POST /api/auth/two-factor/generate-backup-codes to enforce
  // Identity authorization, password reauthentication, and atomic lockout budget
  if (normalizedPath === '/api/auth/two-factor/generate-backup-codes') {
    const contentType = boundedRequest.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
    if (contentType !== 'application/json') {
      return noStoreJson({ error: 'صيغة الطلب غير صالحة.' }, { status: 400 });
    }
    try {
      const actor = await requireActor({
        headers: boundedRequest.headers,
        requiredPermission: 'MANAGE_SECURITY',
      });
      const body = parseBoundedJsonObject(bodyBytes);
      if (!body) {
        return noStoreJson({ error: 'صيغة الطلب غير صالحة.' }, { status: 400 });
      }
      const password = body.currentPassword || body.password;
      if (!password || typeof password !== 'string' || password.trim().length === 0) {
        return noStoreJson(
          { error: 'كلمة المرور الحالية مطلوبة لتأكيد الهوية.' },
          { status: 400 }
        );
      }

      const backupCodes = await regenerateRecoveryCodes(actor, password);
      const res = noStoreJson({ backupCodes, status: true }, { status: 200 });
      clearRememberedBrowserCookies(res);
      return res;
    } catch (err) {
      if (err instanceof AuthenticationError) {
        if (err.code === 'RATE_LIMITED') {
          return noStoreJson({ error: err.message }, { status: 429 });
        }
        if (err.code === 'SESSION_NOT_FRESH') {
          return noStoreJson({ error: err.message, code: 'SESSION_NOT_FRESH' }, { status: 403 });
        }
        if (err.code === 'MFA_REQUIRED') {
          const mfaRes = noStoreJson({ error: err.message }, { status: 403 });
          clearAuthCookie(mfaRes, 'better-auth.session_token');
          clearAuthCookie(mfaRes, '__Secure-better-auth.session_token');
          return mfaRes;
        }
        if (
          err.code === 'UNAUTHENTICATED' ||
          err.code === 'SESSION_EXPIRED' ||
          err.code === 'SESSION_INACTIVE'
        ) {
          const authRes = noStoreJson({ error: err.message }, { status: 401 });
          if (err.code === 'SESSION_EXPIRED' || err.code === 'SESSION_INACTIVE') {
            clearAuthCookie(authRes, 'better-auth.session_token');
            clearAuthCookie(authRes, '__Secure-better-auth.session_token');
          }
          return authRes;
        }
        return noStoreJson({ error: err.message }, { status: 400 });
      }
      if (err instanceof AuthorizationError) {
        return noStoreJson({ error: err.message }, { status: 403 });
      }
      return noStoreJson(
        { error: 'حدث خطأ غير متوقع أثناء معالجة رموز الاسترداد.' },
        { status: 500 }
      );
    }
  }

  // R11-01 & R13-01: In POST /api/auth/sign-in/email and /api/auth/passkey/verify-authentication:
  // Capture user's current credentialVersion before Better Auth executes.
  // Fail closed immediately with HTTP 500 if database query throws.
  let signInUserCredentialVersion: number | null = null;
  let signInUserId: string | null = null;
  let normalizedSignInEmail: string | null = null;
  let signInJsonBody: Record<string, unknown> | null = null;
  let parsedPasskeyJsonBody: Record<string, unknown> | null = null;
  let rememberBrowserRequested = false;
  const isPasskeySignIn = normalizedPath === '/api/auth/passkey/verify-authentication';
  if (isPasskeySignIn) {
    const contentType = boundedRequest.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
    if (contentType !== 'application/json') {
      return noStoreJson({ error: 'صيغة الطلب غير صالحة.' }, { status: 400 });
    }
    const parsedPasskeyBody = parseBoundedJsonObject(bodyBytes);
    if (
      !parsedPasskeyBody ||
      !parsedPasskeyBody.response ||
      typeof parsedPasskeyBody.response !== 'object' ||
      Array.isArray(parsedPasskeyBody.response)
    ) {
      return noStoreJson({ error: 'صيغة طلب مفتاح المرور غير صالحة.' }, { status: 400 });
    }
    if (
      parsedPasskeyBody.rememberBrowser !== undefined &&
      typeof parsedPasskeyBody.rememberBrowser !== 'boolean'
    ) {
      return noStoreJson({ error: 'قيمة خيار تذكّر المتصفح غير صالحة.' }, { status: 400 });
    }
    rememberBrowserRequested = parsedPasskeyBody.rememberBrowser === true;
    parsedPasskeyJsonBody = parsedPasskeyBody;
    const respObj = parsedPasskeyBody.response as Record<string, unknown>;
    if (typeof respObj.id === 'string' && respObj.id.trim().length > 0) {
      try {
        const pkRow = await getPrismaClient().passkey.findUnique({
          where: { credentialID: respObj.id },
          select: {
            userId: true,
            user: { select: { credentialVersion: true } },
          },
        });
        if (pkRow) {
          signInUserId = pkRow.userId;
          signInUserCredentialVersion = pkRow.user.credentialVersion;
        }
      } catch {
        return noStoreJson(
          { error: 'فشل في قراءة حالة أمان الحساب. يرجى إعادة المحاولة.' },
          { status: 500 }
        );
      }
    }

    const passkeyConfig = getPasskeyConfig();
    const assertionCheck = verifyPasskeyAssertionServerSide({
      response: respObj,
      expectedRpId: passkeyConfig.rpID,
      allowedOrigins: passkeyConfig.origins,
    });
    if (!assertionCheck.ok) {
      if (assertionCheck.reason === 'INVALID_FORMAT') {
        return noStoreJson({ error: 'صيغة استجابة مفتاح المرور غير صالحة.' }, { status: 400 });
      }
      if (assertionCheck.reason === 'ORIGIN_MISMATCH') {
        if (signInUserId) {
          await auditIdentityOutcome(signInUserId, 'SIGN_IN_PASSKEY_FAILED', {
            changedFields: { reason: assertionCheck.reason },
          });
        }
        return noStoreJson({ error: 'مصدر الطلب غير مسموح به لمفتاح المرور.' }, { status: 403 });
      }
      if (signInUserId) {
        try {
          const lockRes = await recordSignInAuthFailure(signInUserId, clientIp);
          await auditIdentityOutcome(signInUserId, 'SIGN_IN_PASSKEY_FAILED', {
            changedFields: { reason: assertionCheck.reason, locked: lockRes.locked },
          });
          if (lockRes.locked) {
            return noStoreJson(
              {
                error: `تم تجاوز الحد الأقصى للمحاولات غير الصحيحة (${ACCOUNT_MAX_FAILED_ATTEMPTS} محاولات). تم قفل الحساب مؤقتاً لمدة 15 دقيقة.`,
                code: 'RATE_LIMITED',
              },
              { status: 429 }
            );
          }
        } catch {
          console.error('[Identity Audit] Failed to record failed passkey assertion');
        }
      }
      if (assertionCheck.reason === 'UV_REQUIRED' || assertionCheck.reason === 'UP_REQUIRED') {
        return noStoreJson(
          {
            error: 'يتطلب تسجيل الدخول بمفتاح المرور التحقق الحيوي أو رمز قفل الجهاز (UV).',
            code: 'PASSKEY_UV_REQUIRED',
          },
          { status: 401 }
        );
      }
      return noStoreJson(
        {
          error: 'فشل التحقق من مفتاح المرور.',
          code: 'AUTHENTICATION_FAILED',
        },
        { status: 401 }
      );
    }
  }
  if (normalizedPath === '/api/auth/sign-in/email') {
    const contentType = boundedRequest.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
    if (contentType !== 'application/json' && contentType !== 'application/x-www-form-urlencoded') {
      return noStoreJson({ error: 'صيغة الطلب غير صالحة.' }, { status: 400 });
    }
    let email: unknown;
    if (contentType === 'application/x-www-form-urlencoded') {
      const formParams = new URLSearchParams(bodyBytes ? bodyBytes.toString('utf8') : '');
      const emailFields = formParams.getAll('email');
      if (emailFields.length > 1) {
        return noStoreJson({ error: 'أدخل عنوان بريد إلكتروني واحداً.' }, { status: 400 });
      }
      email = emailFields[0];
      const rbRaw = formParams.get('rememberBrowser')?.trim().toLowerCase();
      rememberBrowserRequested = rbRaw === 'true' || rbRaw === '1' || rbRaw === 'on';
    } else {
      signInJsonBody = parseBoundedJsonObject(bodyBytes);
      if (!signInJsonBody) {
        return noStoreJson({ error: 'صيغة الطلب غير صالحة.' }, { status: 400 });
      }
      if (
        signInJsonBody.rememberBrowser !== undefined &&
        typeof signInJsonBody.rememberBrowser !== 'boolean'
      ) {
        return noStoreJson({ error: 'قيمة خيار تذكّر المتصفح غير صالحة.' }, { status: 400 });
      }
      rememberBrowserRequested = signInJsonBody.rememberBrowser === true;
      email = signInJsonBody.email;
    }
    if (typeof email === 'string' && email.trim()) {
      normalizedSignInEmail = email.trim();
      try {
        const userRow = await getPrismaClient().user.findFirst({
          where: { email: { equals: normalizedSignInEmail, mode: 'insensitive' } },
          select: { id: true, credentialVersion: true },
        });
        if (userRow) {
          signInUserId = userRow.id;
          signInUserCredentialVersion = userRow.credentialVersion;
        }
      } catch {
        return noStoreJson(
          { error: 'فشل في قراءة حالة أمان الحساب. يرجى إعادة المحاولة.' },
          { status: 500 }
        );
      }
    }
  }

  // F10, R10-01 & R11-01: Two-factor challenge pre-handler: capture challenge metadata and reject stale challenges
  let challengeCreatedAt: Date | null = null;
  let targetUserId: string | null = null;
  let expectedCredVer: number | null = null;
  let mfaRawToken: string | null = null;
  let parsedMfaBody: Record<string, unknown> | null = null;
  const mfaMethod: 'totp' | 'backup_code' =
    normalizedPath === '/api/auth/two-factor/verify-backup-code' ? 'backup_code' : 'totp';

  if (
    normalizedPath === '/api/auth/two-factor/verify-totp' ||
    normalizedPath === '/api/auth/two-factor/verify-backup-code'
  ) {
    const contentType = boundedRequest.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
    if (contentType !== 'application/json') {
      return noStoreJson({ error: 'صيغة الطلب غير صالحة.' }, { status: 400 });
    }
    parsedMfaBody = parseBoundedJsonObject(bodyBytes);
    if (!parsedMfaBody) {
      return noStoreJson({ error: 'صيغة الطلب غير صالحة.' }, { status: 400 });
    }
    if (parsedMfaBody.trustDevice === true) {
      return noStoreJson({ error: 'خيار الوثوق بالجهاز غير مسموح.' }, { status: 400 });
    }
    if (
      normalizedPath === '/api/auth/two-factor/verify-backup-code' &&
      parsedMfaBody.disableSession === true
    ) {
      return noStoreJson({ error: 'معامل تعطيل الجلسة غير مسموح.' }, { status: 400 });
    }

    const rejectMissingTwoFactorCookie = () => {
      const errRes = noStoreJson(
        { error: 'انتهت صلاحية جلسة التحقق الثنائي. يرجى تسجيل الدخول مجدداً.' },
        { status: 401 }
      );
      clearAuthCookie(errRes, 'better-auth.two_factor');
      clearAuthCookie(errRes, '__Secure-better-auth.two_factor');
      return errRes;
    };

    const cookieHeader = boundedRequest.headers.get('cookie');
    if (!cookieHeader) {
      return rejectMissingTwoFactorCookie();
    }
    const cookies = cookieHeader.split(';').map((c) => c.trim());
    const standardTfCookies = findNonEmptyCookieEntries(cookies, 'better-auth.two_factor');
    const secureTfCookies = findNonEmptyCookieEntries(cookies, '__Secure-better-auth.two_factor');
    if (
      standardTfCookies.length > 1 ||
      secureTfCookies.length > 1 ||
      (standardTfCookies.length > 0 && secureTfCookies.length > 0)
    ) {
      const errRes = noStoreJson(
        { error: 'جلسة التحقق الثنائي غير صالحة أو متعارضة. يرجى تسجيل الدخول مجدداً.' },
        { status: 401 }
      );
      clearAuthCookie(errRes, 'better-auth.two_factor');
      clearAuthCookie(errRes, '__Secure-better-auth.two_factor');
      return errRes;
    }
    const activeTfName = getActiveTwoFactorCookieName();
    const tfCookie =
      activeTfName === '__Secure-better-auth.two_factor'
        ? secureTfCookies[0]
        : standardTfCookies[0];
    if (!tfCookie) {
      return rejectMissingTwoFactorCookie();
    }
    const verifiedTwoFactorPayload = verifySignedCookieEntry(tfCookie, getEnv().BETTER_AUTH_SECRET);
    if (!verifiedTwoFactorPayload) {
      return rejectMissingTwoFactorCookie();
    }
    const strippedPayload = verifiedTwoFactorPayload.startsWith('s:')
      ? verifiedTwoFactorPayload.slice(2)
      : verifiedTwoFactorPayload;
    const rawToken = strippedPayload.startsWith('2fa-')
      ? strippedPayload.slice(4)
      : strippedPayload;
    const candidateIdentifiers = rawToken ? [`2fa-${rawToken}`] : [];
    if (!rawToken || candidateIdentifiers.length === 0) {
      return rejectMissingTwoFactorCookie();
    }
    const attemptCandidates = candidateIdentifiers.map((id) => `2fa-attempts-${id}`);
    try {
      mfaRawToken = rawToken;
      const prisma = getPrismaClient();
      const verifRecord = await prisma.verification.findFirst({
        where: { identifier: { in: candidateIdentifiers } },
      });
      if (!verifRecord) {
        return rejectMissingTwoFactorCookie();
      }
      if (verifRecord.expiresAt && new Date(verifRecord.expiresAt).getTime() <= Date.now()) {
        const companionCandidates = [
          `2fa-cred-ver-${verifRecord.value}-${rawToken}`,
          `${REMEMBERED_BROWSER_MFA_INTENT_PREFIX}${verifRecord.value}-${rawToken}`,
          ...candidateIdentifiers.map((id) => `2fa-cred-ver-${verifRecord.value}-${id}`),
          ...candidateIdentifiers.map((id) => `${REMEMBERED_BROWSER_MFA_INTENT_PREFIX}${verifRecord.value}-${id}`),
        ];
        await prisma.verification.deleteMany({
          where: {
            OR: [
              { id: verifRecord.id },
              { identifier: { in: [...candidateIdentifiers, ...attemptCandidates, ...companionCandidates] } },
            ],
          },
        }).catch(() => {});
        return rejectMissingTwoFactorCookie();
      }
      challengeCreatedAt = new Date(verifRecord.createdAt);
      targetUserId = verifRecord.value;

      // Load user-scoped companion 2fa-cred-ver-${targetUserId}-${rawToken}
      const companionCandidates = Array.from(
        new Set([
          `2fa-cred-ver-${targetUserId}-${rawToken}`,
          `${REMEMBERED_BROWSER_MFA_INTENT_PREFIX}${targetUserId}-${rawToken}`,
          ...candidateIdentifiers.map((id) => `2fa-cred-ver-${targetUserId}-${id}`),
          ...candidateIdentifiers.map((id) => `${REMEMBERED_BROWSER_MFA_INTENT_PREFIX}${targetUserId}-${id}`),
        ])
      );

      const targetUser = await prisma.user.findUnique({
        where: { id: targetUserId },
        select: {
          twoFactorEnabled: true,
          twoFactors: { orderBy: { id: 'asc' }, select: { verified: true } },
        },
      });
      if (
        !targetUser ||
        targetUser.twoFactorEnabled !== true ||
        targetUser.twoFactors.length === 0 ||
        targetUser.twoFactors[0]?.verified !== true
      ) {
        await prisma.verification.deleteMany({
          where: {
            OR: [
              { id: verifRecord.id },
              { identifier: { in: [...candidateIdentifiers, ...attemptCandidates] } },
              { identifier: { in: companionCandidates } },
            ],
          },
        }).catch(() => {});
        const errRes = noStoreJson(
          { error: 'حساب التحقق الثنائي غير مفعل أو غير مكتمل التأكيد.' },
          { status: 403 }
        );
        clearAuthCookie(errRes, 'better-auth.two_factor');
        clearAuthCookie(errRes, '__Secure-better-auth.two_factor');
        await auditSignInMfa(targetUserId, false, mfaMethod);
        return errRes;
      }

      const credVerRecord = await prisma.verification.findFirst({
        where: {
          identifier: {
            in: [
              `2fa-cred-ver-${targetUserId}-${rawToken}`,
              ...candidateIdentifiers.map((id) => `2fa-cred-ver-${targetUserId}-${id}`),
            ],
          },
        },
      });

      let currentCredVer: number;
      try {
        currentCredVer = await getUserCredentialVersion(targetUserId);
        expectedCredVer = currentCredVer;
      } catch {
        // Fail closed if version resolution fails
        await prisma.verification.deleteMany({
          where: {
            OR: [
              { id: verifRecord.id },
              { identifier: { in: [...candidateIdentifiers, ...attemptCandidates] } },
              { identifier: { in: companionCandidates } },
            ],
          },
        }).catch(() => {});
        const errRes = noStoreJson(
          {
            error:
              'تم تغيير كلمة المرور. تم إلغاء جلسة التحقق السابقة، يرجى تسجيل الدخول مجدداً بكلمة المرور الجديدة.',
          },
          { status: 401 }
        );
        clearAuthCookie(errRes, 'better-auth.two_factor');
        clearAuthCookie(errRes, '__Secure-better-auth.two_factor');
        await auditSignInMfa(targetUserId, false, mfaMethod);
        return errRes;
      }

      const account = await prisma.account.findFirst({
        where: { userId: targetUserId, providerId: 'credential' },
        orderBy: { id: 'asc' },
      });

      const isStaleByAccount =
        account && challengeCreatedAt < new Date(account.updatedAt);
      const isStaleByCredVer =
        !credVerRecord || Number(credVerRecord.value) !== currentCredVer;

      // R12-01: Enforce credVerRecord presence: if missing, mismatched, or stale, fail closed
      if (!credVerRecord || isStaleByAccount || isStaleByCredVer) {
        // Stale challenge created under prior password or missing companion record! Delete and reject fail-closed!
        await prisma.verification.deleteMany({
          where: {
            OR: [
              { id: verifRecord.id },
              { identifier: { in: [...candidateIdentifiers, ...attemptCandidates] } },
              { identifier: { in: companionCandidates } },
            ],
          },
        }).catch(() => {});

        const errRes = noStoreJson(
          {
            error:
              'تم تغيير كلمة المرور. تم إلغاء جلسة التحقق السابقة، يرجى تسجيل الدخول مجدداً بكلمة المرور الجديدة.',
          },
          { status: 401 }
        );
        clearAuthCookie(errRes, 'better-auth.two_factor');
        clearAuthCookie(errRes, '__Secure-better-auth.two_factor');
        await auditSignInMfa(targetUserId, false, mfaMethod);
        return errRes;
      }
    } catch {
      return noStoreJson(
        { error: 'حدث خطأ غير متوقع أثناء التحقق من أمان الجلسة.' },
        { status: 500 }
      );
    }
  }

  // R10-01: Change password pre-handler: ensure Better Auth receives revokeOtherSessions flag
  let reqToExecute = boundedRequest;
  if (isPasskeySignIn && parsedPasskeyJsonBody) {
    const nextHeaders = new Headers(boundedRequest.headers);
    nextHeaders.delete('content-length');
    reqToExecute = new NextRequest(boundedRequest.url, {
      method: boundedRequest.method,
      headers: nextHeaders,
      body: JSON.stringify({ response: parsedPasskeyJsonBody.response }),
    });
  }
  if (normalizedPath === '/api/auth/sign-in/email') {
    const contentType = boundedRequest.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
    if (contentType === 'application/x-www-form-urlencoded') {
      const formParams = new URLSearchParams(bodyBytes ? bodyBytes.toString('utf8') : '');
      if (formParams.has('rememberMe') || formParams.has('rememberBrowser')) {
        formParams.delete('rememberMe');
        formParams.delete('rememberBrowser');
        const nextHeaders = new Headers(boundedRequest.headers);
        nextHeaders.delete('content-length');
        reqToExecute = new NextRequest(boundedRequest.url, {
          method: boundedRequest.method,
          headers: nextHeaders,
          body: formParams.toString(),
        });
      }
    } else if (contentType === 'application/json' && signInJsonBody) {
      const sanitizedBody = { ...signInJsonBody };
      delete sanitizedBody.rememberMe;
      delete sanitizedBody.rememberBrowser;
      const nextHeaders = new Headers(boundedRequest.headers);
      nextHeaders.delete('content-length');
      reqToExecute = new NextRequest(boundedRequest.url, {
        method: boundedRequest.method,
        headers: nextHeaders,
        body: JSON.stringify(sanitizedBody),
      });
    }
  }
  if (
    (normalizedPath === '/api/auth/two-factor/verify-totp' ||
      normalizedPath === '/api/auth/two-factor/verify-backup-code') &&
    parsedMfaBody
  ) {
    // Strip session_token and dont_remember cookies so verifyTwoFactor() always runs sign-in lockout & 12h policy.
    // Re-serialize the validated JSON body so route guards and Better Auth parse identical bytes.
    const nextHeaders = new Headers(boundedRequest.headers);
    nextHeaders.delete('content-length');
    const rawCookies = nextHeaders.get('cookie');
    const stripped = stripMfaBypassCookieHeader(rawCookies);
    if (stripped !== null && stripped !== rawCookies) {
      if (stripped) {
        nextHeaders.set('cookie', stripped);
      } else {
        nextHeaders.delete('cookie');
      }
    }
    reqToExecute = new NextRequest(boundedRequest.url, {
      method: boundedRequest.method,
      headers: nextHeaders,
      body: JSON.stringify(parsedMfaBody),
    });
  }
  let passwordChangeUserId: string | null = null;
  let passwordChangeSessionId: string | null = null;

  if (normalizedPath === '/api/auth/change-password') {
    const contentType = boundedRequest.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
    if (contentType !== 'application/json') {
      return noStoreJson({ error: 'صيغة الطلب غير صالحة.' }, { status: 400 });
    }
    const parsedBody = parseBoundedJsonObject(bodyBytes);
    if (!parsedBody) {
      return noStoreJson({ error: 'صيغة الطلب غير صالحة.' }, { status: 400 });
    }

    let actorIdForFreshnessAudit: string | null = null;
    try {
      const actor = await requireActor({ headers: boundedRequest.headers });
      actorIdForFreshnessAudit = actor.id;
      await assertFreshStrongAuthSession(
        actor.sessionId,
        actor.id,
        'يلزم إعادة تأكيد الهوية بكلمة المرور ورمز التحقق الثنائي قبل تغيير كلمة المرور.'
      );
      passwordChangeUserId = actor.id;
      passwordChangeSessionId = actor.sessionId;
    } catch (err) {
      if (err instanceof AuthenticationError) {
        if (err.code === 'SESSION_NOT_FRESH') {
          if (actorIdForFreshnessAudit) {
            await auditIdentityOutcome(actorIdForFreshnessAudit, 'REJECT_PASSWORD_CHANGE', {
              changedFields: { reason: 'SESSION_NOT_FRESH' },
            });
          }
          return noStoreJson({ error: err.message, code: 'SESSION_NOT_FRESH' }, { status: 403 });
        }
        if (err.code === 'MFA_REQUIRED') {
          const mfaRes = noStoreJson({ error: err.message, code: 'MFA_REQUIRED' }, { status: 403 });
          clearAuthCookie(mfaRes, 'better-auth.session_token');
          clearAuthCookie(mfaRes, '__Secure-better-auth.session_token');
          return mfaRes;
        }
        if (
          err.code === 'UNAUTHENTICATED' ||
          err.code === 'SESSION_EXPIRED' ||
          err.code === 'SESSION_INACTIVE'
        ) {
          const authRes = noStoreJson({ error: err.message, code: err.code }, { status: 401 });
          if (err.code === 'SESSION_EXPIRED' || err.code === 'SESSION_INACTIVE') {
            clearAuthCookie(authRes, 'better-auth.session_token');
            clearAuthCookie(authRes, '__Secure-better-auth.session_token');
          }
          return authRes;
        }
        return noStoreJson({ error: err.message, code: err.code }, { status: 403 });
      }
      if (err instanceof AuthorizationError) {
        return noStoreJson({ error: err.message, code: 'FORBIDDEN' }, { status: 403 });
      }
      return noStoreJson(
        { error: 'فشل في قراءة حالة أمان الحساب. يرجى إعادة المحاولة.' },
        { status: 500 }
      );
    }

    const nextHeaders = new Headers(boundedRequest.headers);
    nextHeaders.delete('content-length');
    reqToExecute = new NextRequest(boundedRequest.url, {
      method: boundedRequest.method,
      headers: nextHeaders,
      body: JSON.stringify({ ...parsedBody, revokeOtherSessions: true }),
    });
  }

  // Capture userId, sessionId, RB token hash, and any revocation-only retry cookie before sign-out
  let signOutUserId: string | null = null;
  let signOutSessionId: string | null = null;
  let signOutHasSessionCookie = false;
  let signOutRbTokenHash: string | null = null;
  let signOutLinkedGrantId: string | null = null;
  let signOutRbConflict = false;
  let signOutRetryPayload: SignOutRetryPayload | null = null;
  let signOutIsRetryRevocation = false;
  let signOutSessionLookupFailed = false;
  let signOutProviderFailed = false;
  if (normalizedPath === '/api/auth/sign-out') {
    const signOutBody = parseBoundedJsonObject(bodyBytes);
    signOutIsRetryRevocation = signOutBody?.retryRevocation === true;
    const rawCookieHeader = boundedRequest.headers.get('cookie') ?? '';
    const rawCookieEntries = rawCookieHeader
      ? rawCookieHeader.split(';').map((c) => c.trim())
      : [];
    signOutHasSessionCookie =
      findNonEmptyCookieEntries(rawCookieEntries, 'better-auth.session_token').length > 0 ||
      findNonEmptyCookieEntries(rawCookieEntries, '__Secure-better-auth.session_token').length > 0;
    const rbExtraction = extractRememberedBrowserTokenFromHeaders(boundedRequest.headers);
    signOutRbConflict = rbExtraction.status === 'conflict';
    signOutRbTokenHash =
      rbExtraction.status === 'present'
        ? hashRememberedBrowserToken(rbExtraction.rawToken)
        : null;
    signOutRetryPayload = parseSignOutRetryCookieFromHeaders(boundedRequest.headers);
    try {
      const sessionData = await auth.api.getSession({
        headers: boundedRequest.headers,
        query: {
          disableRefresh: true,
          disableCookieCache: true,
        },
      });
      signOutUserId = sessionData?.session?.userId ?? null;
      signOutSessionId = sessionData?.session?.id ?? null;
      // Provider sign-out deletes the session and cascades its browser link.
      // Keep the verified target and its revocation-only retry hash first.
      if (signOutSessionId && signOutUserId) {
        const link = await getPrismaClient().rememberedBrowserSession.findFirst({
          where: {
            sessionId: signOutSessionId,
            session: { userId: signOutUserId },
            rememberedBrowser: { userId: signOutUserId },
          },
          select: { rememberedBrowser: { select: { id: true, tokenHash: true } } },
        });
        if (link) {
          const { id, tokenHash } = link.rememberedBrowser;
          if (signOutRbTokenHash && signOutRbTokenHash !== tokenHash) signOutRbConflict = true;
          signOutLinkedGrantId = id;
          signOutRbTokenHash = tokenHash;
        }
      }
    } catch (err) {
      signOutSessionLookupFailed = true;
      console.error(
        `[Identity Audit] Failed to inspect session before sign-out: ${redactErrorMessage(err)}`
      );
    }
  }

  const executeAuthCriticalSection = async (): Promise<{
    response: Response;
    earlyReturn?: NextResponse;
  }> => {
    if ((normalizedPath === '/api/auth/sign-in/email' || isPasskeySignIn) && signInUserId) {
      try {
        if (
          (await isSignInLocked(signInUserId, clientIp)) ||
          (await isAccountLocked(signInUserId)) ||
          (await isTwoFactorLocked(signInUserId))
        ) {
          await auditIdentityOutcome(
            signInUserId,
            isPasskeySignIn ? 'SIGN_IN_PASSKEY_FAILED' : 'SIGN_IN_PASSWORD_FAILED',
            {
              changedFields: { locked: true },
            }
          );
          return {
            response: new Response(null, { status: 429 }),
            earlyReturn: noStoreJson(
              {
                error: `تم تجاوز الحد الأقصى للمحاولات غير الصحيحة (${ACCOUNT_MAX_FAILED_ATTEMPTS} محاولات). تم قفل الحساب مؤقتاً لمدة 15 دقيقة.`,
                code: 'RATE_LIMITED',
              },
              { status: 429 }
            ),
          };
        }
      } catch {
        return {
          response: new Response(null, { status: 500 }),
          earlyReturn: noStoreJson(
            { error: 'فشل في قراءة حالة أمان الحساب. يرجى إعادة المحاولة.' },
            { status: 500 }
          ),
        };
      }
    }

    if (normalizedPath === '/api/auth/change-password' && passwordChangeUserId) {
      try {
        if (
          (await isAccountLocked(passwordChangeUserId)) ||
          (await isTwoFactorLocked(passwordChangeUserId))
        ) {
          await auditIdentityOutcome(passwordChangeUserId, 'REJECT_PASSWORD_CHANGE', {
            changedFields: { locked: true },
          });
          return {
            response: new Response(null, { status: 429 }),
            earlyReturn: noStoreJson(
              {
                error: `تم تجاوز الحد الأقصى للمحاولات غير الصحيحة (${ACCOUNT_MAX_FAILED_ATTEMPTS} محاولات). تم قفل الحساب مؤقتاً لمدة 15 دقيقة.`,
                code: 'RATE_LIMITED',
              },
              { status: 429 }
            ),
          };
        }
      } catch {
        return {
          response: new Response(null, { status: 500 }),
          earlyReturn: noStoreJson(
            { error: 'فشل في قراءة حالة أمان الحساب. يرجى إعادة المحاولة.' },
            { status: 500 }
          ),
        };
      }
    }

    if (
      (normalizedPath === '/api/auth/two-factor/verify-totp' ||
        normalizedPath === '/api/auth/two-factor/verify-backup-code') &&
      targetUserId
    ) {
      try {
        if (
          (await isAccountLocked(targetUserId)) ||
          (await isSignInLocked(targetUserId, clientIp))
        ) {
          return {
            response: new Response(null, { status: 429 }),
            earlyReturn: noStoreJson(
              {
                error: `تم تجاوز الحد الأقصى للمحاولات غير الصحيحة (${ACCOUNT_MAX_FAILED_ATTEMPTS} محاولات). تم قفل الحساب مؤقتاً لمدة 15 دقيقة.`,
                code: 'RATE_LIMITED',
              },
              { status: 429 }
            ),
          };
        }
      } catch {
        return {
          response: new Response(null, { status: 500 }),
          earlyReturn: noStoreJson(
            { error: 'فشل في قراءة حالة أمان الحساب. يرجى إعادة المحاولة.' },
            { status: 500 }
          ),
        };
      }
    }

    let authResponse: Response;
    if (normalizedPath === '/api/auth/sign-out') {
      try {
        // Preserve the session link for the cleanup transaction or signed retry
        // if the verified session's grant lookup failed.
        authResponse = signOutSessionLookupFailed && signOutSessionId
          ? new Response(null, { status: 503 })
          : await auth.handler(reqToExecute);
      } catch (err) {
        signOutProviderFailed = true;
        console.error(
          `[Identity Audit] Sign-out provider handler failed: ${redactErrorMessage(err)}`
        );
        authResponse = new Response(null, { status: 503 });
      }
    } else {
      authResponse = await auth.handler(reqToExecute);
    }

    // Successful rotations are audited atomically by DB trigger trg_audit_password_rotation ('CHANGE_PASSWORD').
    if (normalizedPath === '/api/auth/change-password' && passwordChangeUserId) {
      if (!authResponse.ok) {
        let locked = false;
        let isInvalidCurrentPassword =
          authResponse.status === 401 || authResponse.status === 403;
        if (!isInvalidCurrentPassword && authResponse.status === 400) {
          const errBody = (await authResponse
            .clone()
            .json()
            .catch(() => null)) as { code?: unknown; message?: unknown } | null;
          isInvalidCurrentPassword =
            errBody?.code === 'INVALID_PASSWORD' ||
            (typeof errBody?.message === 'string' &&
              /invalid password/i.test(errBody.message));
        }
        if (isInvalidCurrentPassword) {
          try {
            const lockRes = await recordAccountAuthFailure(passwordChangeUserId);
            locked = lockRes.locked;
          } catch {
            // Best-effort lockout recording
          }
        }
        await auditIdentityOutcome(passwordChangeUserId, 'REJECT_PASSWORD_CHANGE', {
          ...(locked ? { changedFields: { locked: true } } : {}),
        });
        if (locked) {
          return {
            response: authResponse,
            earlyReturn: noStoreJson(
              {
                error: `تم تجاوز الحد الأقصى للمحاولات غير الصحيحة (${ACCOUNT_MAX_FAILED_ATTEMPTS} محاولات). تم قفل الحساب مؤقتاً لمدة 15 دقيقة.`,
                code: 'RATE_LIMITED',
              },
              { status: 429 }
            ),
          };
        }
      } else {
        await resetAccountAuthFailure(passwordChangeUserId).catch(() => {});
        if (passwordChangeSessionId) {
          await clearStrongAuthProofs(getPrismaClient(), [passwordChangeSessionId]).catch(() => {});
        }
        await revokeAllRememberedBrowsersForUser(passwordChangeUserId, {
          actorId: passwordChangeUserId,
          action: 'REVOKE_ALL_REMEMBERED_BROWSERS',
          reason: 'PASSWORD_CHANGED',
        }).catch((err) => {
          console.error(
            '[Identity Audit] Failed to revoke remembered browsers after password change:',
            redactErrorMessage(err)
          );
        });
      }
    }

    if (
      (normalizedPath === '/api/auth/sign-in/email' || isPasskeySignIn) &&
      authResponse.ok &&
      signInUserId
    ) {
      await resetSignInAuthFailure(signInUserId, clientIp).catch(() => {});
    }

    if (isPasskeySignIn && !authResponse.ok && signInUserId) {
      try {
        const lockRes = await recordSignInAuthFailure(signInUserId, clientIp);
        await auditIdentityOutcome(signInUserId, 'SIGN_IN_PASSKEY_FAILED', {
          changedFields: { locked: lockRes.locked },
        });
        if (lockRes.locked) {
          return {
            response: authResponse,
            earlyReturn: noStoreJson(
              {
                error: `تم تجاوز الحد الأقصى للمحاولات غير الصحيحة (${ACCOUNT_MAX_FAILED_ATTEMPTS} محاولات). تم قفل الحساب مؤقتاً لمدة 15 دقيقة.`,
                code: 'RATE_LIMITED',
              },
              { status: 429 }
            ),
          };
        }
      } catch {
        console.error('[Identity Audit] Failed to record failed passkey sign-in audit');
      }
    }

    if (
      normalizedPath === '/api/auth/sign-in/email' &&
      (authResponse.status === 401 || authResponse.status === 403) &&
      normalizedSignInEmail &&
      signInUserCredentialVersion !== null
    ) {
      try {
        const failedUserId =
          signInUserId ??
          (
            await getPrismaClient().user.findFirst({
              where: { email: { equals: normalizedSignInEmail, mode: 'insensitive' } },
              select: { id: true },
            })
          )?.id ??
          null;
        if (failedUserId) {
          const lockRes = await recordSignInAuthFailure(failedUserId, clientIp);
          await auditIdentityOutcome(failedUserId, 'SIGN_IN_PASSWORD_FAILED', {
            changedFields: { locked: lockRes.locked },
          });
          if (lockRes.locked) {
            return {
              response: authResponse,
              earlyReturn: noStoreJson(
                {
                  error: `تم تجاوز الحد الأقصى للمحاولات غير الصحيحة (${ACCOUNT_MAX_FAILED_ATTEMPTS} محاولات). تم قفل الحساب مؤقتاً لمدة 15 دقيقة.`,
                  code: 'RATE_LIMITED',
                },
                { status: 429 }
              ),
            };
          }
        }
      } catch {
        console.error('[Identity Audit] Failed to resolve user for failed sign-in audit');
      }
    }

    return { response: authResponse };
  };

  const authLockUserId =
    (normalizedPath === '/api/auth/sign-in/email' || isPasskeySignIn) && signInUserId
      ? `sign-in:${signInUserId}:${clientIp ?? 'unknown'}`
      : (signInUserId ?? passwordChangeUserId ?? targetUserId);
  const { response, earlyReturn } = authLockUserId
    ? await withUserAuthSerialization(authLockUserId, executeAuthCriticalSection)
    : await executeAuthCriticalSection();

  if (earlyReturn) {
    return earlyReturn;
  }

  if (normalizedPath === '/api/auth/change-password' && response.ok) {
    const payload = (await response.clone().json().catch(() => null)) ?? { status: true };
    const res = noStoreJson(payload, { status: response.status });
    appendSetCookies(res, response);
    clearRememberedBrowserCookies(res);
    return privateAuthResponse(res);
  }

  if (normalizedPath === '/api/auth/sign-out') {
    if (!response.ok && response.status >= 500) {
      signOutProviderFailed = true;
    }

    let rbResult: SignOutRememberedBrowserResult | null = null;
    let rbRevocationFailed = false;
    try {
      rbResult = await revokeRememberedBrowserByHeadersOrSession({
        headers: boundedRequest.headers,
        linkedGrantId: signOutLinkedGrantId,
        sessionId: signOutSessionId,
        userId: signOutUserId,
        retryPayload: signOutRetryPayload,
      });
    } catch (err) {
      rbRevocationFailed = true;
      console.error(
        `[Identity Audit] Failed to revoke remembered browser on sign-out: ${redactErrorMessage(err)}`
      );
    }

    const sessionIdsForMarkerCleanup = Array.from(
      new Set(
        [signOutSessionId, signOutRetryPayload?.sessionId].filter(
          (sid): sid is string => Boolean(sid) && !sid!.startsWith('rb:')
        )
      )
    );
    if (!rbRevocationFailed && sessionIdsForMarkerCleanup.length > 0) {
      try {
        await deleteSessionMarkers(getPrismaClient(), sessionIdsForMarkerCleanup);
      } catch (err) {
        rbRevocationFailed = true;
        console.error(
          `[Identity Audit] Failed to clear session markers on sign-out: ${redactErrorMessage(err)}`
        );
      }
    }

    const auditUid = signOutUserId ?? rbResult?.userId ?? signOutRetryPayload?.userId ?? null;
    const hasAnyTarget = Boolean(
      signOutHasSessionCookie ||
        signOutRbTokenHash ||
        signOutSessionId ||
        signOutRetryPayload?.tokenHash ||
        signOutRetryPayload?.sessionId ||
        rbResult?.grantId
    );
    const incomplete =
      signOutProviderFailed ||
      rbRevocationFailed ||
      signOutRbConflict ||
      (signOutSessionLookupFailed && signOutHasSessionCookie);

    if (incomplete) {
      if (auditUid) {
        await auditIdentityOutcome(auditUid, 'SIGN_OUT_INCOMPLETE', {
          changedFields: {
            ...(signOutProviderFailed ? { providerFailed: true } : {}),
            ...(rbRevocationFailed ? { rbRevocationFailed: true } : {}),
            ...(signOutRbConflict ? { rbCookieConflict: true } : {}),
            ...(signOutSessionLookupFailed ? { sessionLookupFailed: true } : {}),
          },
        });
      }
      const res = noStoreJson(
        {
          success: false,
          code: 'SIGN_OUT_REVOCATION_INCOMPLETE',
          error: 'تم تسجيل الخروج من هذا الجهاز، لكن تعذر تأكيد إلغاء التذكّر على الخادم.',
          localCookiesCleared: true,
          serverRevocationConfirmed: false,
          ...(signOutRbConflict ? { rememberedBrowserRevocation: 'conflict' } : {}),
        },
        { status: 503 }
      );
      appendSetCookies(res, response);
      clearAllLocalSignOutCookies(res);
      const retryTokenHash = signOutRbTokenHash ?? signOutRetryPayload?.tokenHash ?? null;
      const retrySessionId = signOutSessionId ?? signOutRetryPayload?.sessionId ?? null;
      if (retryTokenHash || retrySessionId) {
        const nowMs = Date.now();
        const maxRetryExp = nowMs + SIGN_OUT_RETRY_TTL_SECONDS * 1000;
        const retryExp =
          signOutRetryPayload?.exp !== undefined
            ? Math.min(signOutRetryPayload.exp, maxRetryExp)
            : maxRetryExp;
        const retryMaxAge = Math.max(1, Math.floor((retryExp - nowMs) / 1000));
        const retryCookieName = isHttpsAuthUrl()
          ? SIGN_OUT_RETRY_COOKIE_HTTPS
          : SIGN_OUT_RETRY_COOKIE_HTTP;
        const retryCookieValue = createSignOutRetryCookieValue({
          tokenHash: retryTokenHash,
          sessionId: retrySessionId,
          userId: auditUid,
          now: new Date(nowMs),
          exp: retryExp,
        });
        appendSetCookie(res, retryCookieName, retryCookieValue, {
          path: '/api/auth/sign-out',
          httpOnly: true,
          sameSite: 'lax',
          secure: isHttpsAuthUrl(),
          maxAge: retryMaxAge,
        });
      }
      return privateAuthResponse(res);
    }

    if (signOutIsRetryRevocation && !hasAnyTarget) {
      const res = noStoreJson(
        {
          success: false,
          code: 'SIGN_OUT_RETRY_TARGET_MISSING',
          error:
            'تعذر تحديد الجلسة أو التذكّر المطلوب تأكيد إلغائه. يرجى تسجيل الدخول ومراجعة الجلسات والمتصفحات المتذكَّرة من «الإعدادات ← الأمان».',
          localCookiesCleared: true,
          serverRevocationConfirmed: false,
          revocationTargetFound: false,
        },
        { status: 409 }
      );
      appendSetCookies(res, response);
      clearAllLocalSignOutCookies(res);
      clearSignOutRetryCookies(res);
      return privateAuthResponse(res);
    }

    if (auditUid) {
      await auditIdentityOutcome(auditUid, 'SIGN_OUT', {
        changedFields: {
          rememberedBrowserRevocation: rbResult?.status ?? 'absent',
        },
      });
    }
    const res = noStoreJson(
      {
        success: true,
        serverRevocationConfirmed: true,
        localCookiesCleared: true,
        revocationTargetFound: hasAnyTarget,
        rememberedBrowserRevocation: rbResult?.status ?? 'absent',
      },
      { status: 200 }
    );
    appendSetCookies(res, response);
    clearAllLocalSignOutCookies(res);
    clearSignOutRetryCookies(res);
    return privateAuthResponse(res);
  }

  // R11-01 & R12-01: In POST /api/auth/sign-in/email and /api/auth/passkey/verify-authentication:
  // When Better Auth issues a 2FA challenge cookie, stamp companion record in verification:
  // identifier: '2fa-cred-ver-' + verifUserId + '-' + rawToken, value: String(userCredentialVersion), with matching expiresAt.
  if (normalizedPath === '/api/auth/sign-in/email' || isPasskeySignIn) {

    const setCookies = response.headers.getSetCookie?.() || [
      response.headers.get('set-cookie') || '',
    ];
    const activeTfPrefix = `${getActiveTwoFactorCookieName()}=`;
    const tfCookie = setCookies.find(
      (c) => c.startsWith(activeTfPrefix) && !/\bmax-age=0\b/i.test(c)
    );
    if (tfCookie) {
      const { rawToken, candidateIdentifiers } = extractRawTokens(tfCookie);
      const prisma = getPrismaClient();
      let verifRecordId: string | null = null;
      let verifUserId: string | null = null;
      let companionCandidates: string[] = [];
      try {
        if (!rawToken) {
          throw new Error('Failed to extract two-factor challenge token');
        }
        const verifRecord = await prisma.verification.findFirst({
          where: { identifier: { in: candidateIdentifiers } },
        });
        if (!verifRecord) {
          throw new Error(`Verification challenge record not found for token ${rawToken}`);
        }
        verifRecordId = verifRecord.id;
        verifUserId = verifRecord.value;
        companionCandidates = [
          ...candidateIdentifiers.map((id) => `2fa-cred-ver-${verifUserId}-${id}`),
          ...candidateIdentifiers.map((id) => `${REMEMBERED_BROWSER_MFA_INTENT_PREFIX}${verifUserId}-${id}`),
        ];

        const expiresAt =
          verifRecord.expiresAt || new Date(Date.now() + 10 * 60 * 1000);

        // R13-01: Fail closed if credential version was not captured before authentication.
        // NEVER reconstruct or read credential version after provider authentication!
        if (signInUserCredentialVersion === null || signInUserCredentialVersion === undefined) {
          throw new Error('Credential version not captured before authentication');
        }
        const credVer = signInUserCredentialVersion;

        await prisma.verification.deleteMany({
          where: { identifier: { in: companionCandidates } },
        });

        await prisma.verification.create({
          data: {
            id: randomUUID(),
            identifier: `2fa-cred-ver-${verifUserId}-${rawToken}`,
            value: String(credVer),
            expiresAt,
          },
        });
        if (rememberBrowserRequested && !isPasskeySignIn) {
          await prisma.verification.create({
            data: {
              id: randomUUID(),
              identifier: `${REMEMBERED_BROWSER_MFA_INTENT_PREFIX}${verifUserId}-${rawToken}`,
              value: '1',
              expiresAt,
            },
          });
        }
        await auditIdentityOutcome(
          verifUserId,
          isPasskeySignIn
            ? 'SIGN_IN_PASSKEY_MFA_CHALLENGE_ISSUED'
            : 'SIGN_IN_MFA_CHALLENGE_ISSUED',
          {
            failClosed: true,
          }
        );
      } catch {
        // R12-01: Prevent companion insert failure suppression!
        // If inserting 2fa-cred-ver-${verifUserId}-${rawToken} fails, clean up created verification record,
        // clear 2FA cookies, and return HTTP 500 fail-closed
        if (verifRecordId || candidateIdentifiers.length > 0 || companionCandidates.length > 0) {
          const attemptCandidates = candidateIdentifiers.map((id) => `2fa-attempts-${id}`);
          await prisma.verification.deleteMany({
            where: {
              OR: [
                ...(verifRecordId ? [{ id: verifRecordId }] : []),
                ...(candidateIdentifiers.length > 0
                  ? [{ identifier: { in: [...candidateIdentifiers, ...attemptCandidates] } }]
                  : []),
                ...(companionCandidates.length > 0
                  ? [{ identifier: { in: companionCandidates } }]
                  : []),
              ],
            },
          }).catch(() => {});
        }

        const errRes = noStoreJson(
          { error: 'فشل في تهيئة سياق أمان التحقق الثنائي.' },
          { status: 500 }
        );
        clearAuthCookie(errRes, 'better-auth.two_factor');
        clearAuthCookie(errRes, '__Secure-better-auth.two_factor');
        return errRes;
      }
    }

    // Also if a direct session was issued without 2FA:
    const activeSessionPrefix = `${getActiveSessionCookieName()}=`;
    const sessionCookie = setCookies.find(
      (c) => c.startsWith(activeSessionPrefix) && !/\bmax-age=0\b/i.test(c)
    );
    if (sessionCookie) {
      let directSessionId: string | null = null;
      const prisma = getPrismaClient();
      const { rawToken, candidateIdentifiers } = extractRawTokens(sessionCookie);
      try {
        if (signInUserCredentialVersion === null || signInUserCredentialVersion === undefined) {
          throw new Error('Credential version not captured before authentication');
        }
        if (!rawToken) {
          throw new Error('Failed to extract direct session token');
        }
        const session = await prisma.session.findFirst({
          where: {
            OR: candidateIdentifiers.map((token) => ({ token })),
          },
        });
        if (!session) {
          throw new Error('Issued session not found in database');
        }
        directSessionId = session.id;
        const postUser = await prisma.user.findUnique({
          where: { id: session.userId },
          select: {
            role: true,
            twoFactorEnabled: true,
            credentialVersion: true,
            twoFactors: { orderBy: { id: 'asc' }, select: { verified: true } },
          },
        });
        if (!postUser) {
          throw new Error('Issued session user not found');
        }
        const postTwoFactor = postUser.twoFactors?.[0];
        const mfaRequiredForOwner =
          postUser.role === 'OWNER' && postUser.twoFactorEnabled !== true;
        const mfaIncomplete =
          postUser.twoFactorEnabled === true &&
          (!postTwoFactor || postTwoFactor.verified !== true);

        if (isPasskeySignIn) {
          if (mfaRequiredForOwner || mfaIncomplete) {
            await prisma.session.delete({ where: { id: session.id } }).catch(() => {});
            const mfaBlockedRes = noStoreJson(
              {
                error: mfaRequiredForOwner
                  ? 'المصادقة الثنائية إلزامية لحساب المالك ولا يمكن تجاوزها.'
                  : 'حساب التحقق الثنائي غير مفعل أو غير مكتمل التأكيد.',
                code: 'MFA_REQUIRED',
              },
              { status: 403 }
            );
            clearAuthCookie(mfaBlockedRes, 'better-auth.session_token');
            clearAuthCookie(mfaBlockedRes, '__Secure-better-auth.session_token');
            await auditIdentityOutcome(session.userId, 'REJECT_PASSKEY_SIGN_IN_DIRECT');
            return mfaBlockedRes;
          }
        } else if (postUser.role === 'OWNER' || postUser.twoFactorEnabled === true) {
          await prisma.session.delete({ where: { id: session.id } }).catch(() => {});
          const mfaBlockedRes = noStoreJson(
            { error: 'المصادقة الثنائية إلزامية لحساب المالك ولا يمكن تجاوزها.' },
            { status: 403 }
          );
          clearAuthCookie(mfaBlockedRes, 'better-auth.session_token');
          clearAuthCookie(mfaBlockedRes, '__Secure-better-auth.session_token');
          await auditIdentityOutcome(session.userId, 'REJECT_SIGN_IN_DIRECT');
          return mfaBlockedRes;
        }
        if (postUser.credentialVersion !== signInUserCredentialVersion) {
          await prisma.session.delete({ where: { id: session.id } }).catch(() => {});
          const rotatedRes = noStoreJson(
            { error: 'تم تغيير كلمة المرور أثناء تسجيل الدخول. يرجى المحاولة مجدداً.' },
            { status: 401 }
          );
          clearAuthCookie(rotatedRes, 'better-auth.session_token');
          clearAuthCookie(rotatedRes, '__Secure-better-auth.session_token');
          await auditIdentityOutcome(
            session.userId,
            isPasskeySignIn ? 'REJECT_PASSKEY_SIGN_IN_DIRECT' : 'REJECT_SIGN_IN_DIRECT'
          );
          return rotatedRes;
        }
        await setSessionCredentialVersion(
          prisma,
          session.id,
          signInUserCredentialVersion
        );
        if (isPasskeySignIn) {
          // Defense-in-depth: passkey UV sessions are never fresh regardless of remember-browser choice.
          await markPasskeyUvSession(session.id, session.expiresAt);
          let issuedGrant: Awaited<ReturnType<typeof issueRememberedBrowser>> | null = null;
          if (rememberBrowserRequested) {
            issuedGrant = await issueRememberedBrowser({
              userId: session.userId,
              sessionId: session.id,
              authMethod: 'passkey_uv',
              freshUntil: null,
              ipAddress: clientIp,
              userAgent: boundedRequest.headers.get('user-agent'),
            });
          }
          await auditIdentityOutcome(session.userId, 'SIGN_IN_PASSKEY_UV', {
            changedFields: {
              rememberBrowser: Boolean(issuedGrant),
              ...(issuedGrant ? { rememberedBrowserId: issuedGrant.id } : {}),
            },
            failClosed: true,
          });
          const providerBody = (await response.clone().json().catch(() => null)) as
            | Record<string, unknown>
            | null;
          const res = noStoreJson(
            {
              ...(providerBody ?? {}),
              authMethod: 'passkey_uv',
              rememberBrowserExpiresAt: issuedGrant?.expiresAt.toISOString() ?? null,
            },
            { status: 200 }
          );
          appendSetCookies(res, response);
          if (issuedGrant) {
            appendSetCookie(
              res,
              issuedGrant.cookieName,
              issuedGrant.rawToken,
              getRememberedBrowserCookieAttributes(issuedGrant.expiresAt)
            );
          }
          return privateAuthResponse(res);
        }
        if (postUser.role !== 'OWNER' && postUser.twoFactorEnabled !== true) {
          const verifiedAt = new Date(session.createdAt);
          await recordStrongAuthProof(prisma, {
            sessionId: session.id,
            userId: session.userId,
            credentialVersion: signInUserCredentialVersion,
            method: 'password',
            verifiedAt,
            freshUntil: new Date(verifiedAt.getTime() + PASSKEY_FRESH_AUTH_WINDOW_MS),
          });
        }
        await auditIdentityOutcome(session.userId, 'SIGN_IN_DIRECT', { failClosed: true });
      } catch {
        if (directSessionId) {
          await prisma.session.delete({ where: { id: directSessionId } }).catch(() => {});
        } else if (candidateIdentifiers.length > 0) {
          await prisma.session
            .deleteMany({
              where: { OR: candidateIdentifiers.map((token) => ({ token })) },
            })
            .catch(() => {});
        }
        const errRes = noStoreJson(
          { error: 'فشل في تهيئة أمان الجلسة.' },
          { status: 500 }
        );
        clearAuthCookie(errRes, 'better-auth.session_token');
        clearAuthCookie(errRes, '__Secure-better-auth.session_token');
        return errRes;
      }
    }
  }

  // F10, R10-01, R11-01 & R13-01: Two-factor verification post-handler:
  // When MFA succeeds, assert user's version hasn't rotated while completing;
  // verify newly issued session.credentialVersion in PostgreSQL matches expectedCredVer.
  if (
    (normalizedPath === '/api/auth/two-factor/verify-totp' ||
      normalizedPath === '/api/auth/two-factor/verify-backup-code') &&
    response.status === 200
  ) {
    let newSessionId: string | null = null;
    let sessionCandidateIdentifiers: string[] = [];
    const prisma = getPrismaClient();
    try {
      const setCookies = response.headers.getSetCookie?.() || [
        response.headers.get('set-cookie') || '',
      ];
      const activeSessionPrefix = `${getActiveSessionCookieName()}=`;
      const sessionCookie = setCookies.find(
        (c) => c.startsWith(activeSessionPrefix) && !/\bmax-age=0\b/i.test(c)
      );
      if (sessionCookie) {
        const { rawToken, candidateIdentifiers } = extractRawTokens(sessionCookie);
        sessionCandidateIdentifiers = candidateIdentifiers;
        if (!rawToken) {
          throw new Error('Failed to extract issued session token');
        }
        const newSession = await prisma.session.findFirst({
          where: {
            OR: candidateIdentifiers.map((t) => ({ token: t })),
          },
        });
        if (!newSession) {
          throw new Error('Issued session not found in database');
        }
        newSessionId = newSession.id;

        const uid = targetUserId || newSession.userId;
        const postCredVer =
          targetUserId !== null && newSession.userId === targetUserId
            ? await getUserCredentialVersion(targetUserId)
            : null;

        if (
          targetUserId === null ||
          newSession.userId !== targetUserId ||
          expectedCredVer === null ||
          postCredVer !== expectedCredVer ||
          newSession.credentialVersion !== expectedCredVer
        ) {
          // Credential was rotated while completing MFA or session version mismatch! Evict session and fail closed!
          await prisma.session.delete({ where: { id: newSession.id } }).catch(() => {});
          const errRes = noStoreJson(
            {
              error:
                'تم تغيير كلمة المرور. تم إلغاء جلسة التحقق السابقة، يرجى تسجيل الدخول مجدداً بكلمة المرور الجديدة.',
            },
            { status: 401 }
          );
          clearAuthCookie(errRes, 'better-auth.session_token');
          clearAuthCookie(errRes, '__Secure-better-auth.session_token');
          clearAuthCookie(errRes, 'better-auth.two_factor');
          clearAuthCookie(errRes, '__Secure-better-auth.two_factor');
          await auditSignInMfa(uid, false, mfaMethod);
          return errRes;
        }

        if (mfaMethod === 'totp') {
          const verifiedAt = new Date(newSession.createdAt);
          await recordStrongAuthProof(prisma, {
            sessionId: newSession.id,
            userId: targetUserId,
            credentialVersion: expectedCredVer,
            method: 'password_totp',
            verifiedAt,
            freshUntil: new Date(verifiedAt.getTime() + PASSKEY_FRESH_AUTH_WINDOW_MS),
          });
        }

        // Clean up user-scoped companion verification records and read remembered-browser intent
        let mfaRememberBrowserIntent = false;
        if (mfaRawToken && targetUserId) {
          const intentIdentifiers = [
            `${REMEMBERED_BROWSER_MFA_INTENT_PREFIX}${targetUserId}-${mfaRawToken}`,
            `${REMEMBERED_BROWSER_MFA_INTENT_PREFIX}${targetUserId}-2fa-${mfaRawToken}`,
          ];
          const intentRecord = await prisma.verification.findFirst({
            where: { identifier: { in: intentIdentifiers } },
            select: { id: true, value: true },
          });
          mfaRememberBrowserIntent = Boolean(intentRecord && intentRecord.value === '1');
          await prisma.verification.deleteMany({
            where: {
              OR: [
                { identifier: `2fa-cred-ver-${targetUserId}-${mfaRawToken}` },
                { identifier: `2fa-cred-ver-${targetUserId}-2fa-${mfaRawToken}` },
                { identifier: { in: intentIdentifiers } },
              ],
            },
          }).catch(() => {});
        }
        await auditSignInMfa(targetUserId, true, mfaMethod, true);

        if (mfaMethod === 'backup_code') {
          // Recovery-code sessions MUST NEVER receive a strong-auth proof (never fresh).
          // Emergency recovery invalidates all prior remembered-browser trust and never issues a new grant.
          await revokeAllRememberedBrowsersForUser(targetUserId, {
            keepSessionId: newSession.id,
            actorId: targetUserId,
            action: 'REVOKE_ALL_REMEMBERED_BROWSERS',
            reason: 'BACKUP_CODE_RECOVERY',
          });
          const providerBody = (await response.clone().json().catch(() => null)) as
            | Record<string, unknown>
            | null;
          const res = noStoreJson(
            {
              ...(providerBody ?? {}),
              rememberBrowserExpiresAt: null,
            },
            { status: 200 }
          );
          appendSetCookies(res, response);
          clearRememberedBrowserCookies(res);
          return privateAuthResponse(res);
        }

        if (mfaMethod === 'totp' && mfaRememberBrowserIntent) {
          const issuedGrant = await issueRememberedBrowser({
            userId: targetUserId,
            sessionId: newSession.id,
            authMethod: 'password_totp',
            freshUntil: new Date(newSession.createdAt.getTime() + PASSKEY_FRESH_AUTH_WINDOW_MS),
            ipAddress: clientIp,
            userAgent: boundedRequest.headers.get('user-agent'),
          });
          const providerBody = (await response.clone().json().catch(() => null)) as
            | Record<string, unknown>
            | null;
          const res = noStoreJson(
            {
              ...(providerBody ?? {}),
              rememberBrowserExpiresAt: issuedGrant.expiresAt.toISOString(),
            },
            { status: 200 }
          );
          appendSetCookies(res, response);
          appendSetCookie(
            res,
            issuedGrant.cookieName,
            issuedGrant.rawToken,
            getRememberedBrowserCookieAttributes(issuedGrant.expiresAt)
          );
          return privateAuthResponse(res);
        }
      } else {
        throw new Error('Expected session cookie missing after 2FA verification');
      }
    } catch {
      // R13-01: Fail closed if post-MFA security verification fails
      if (newSessionId) {
        await prisma.session.delete({ where: { id: newSessionId } }).catch(() => {});
      } else if (sessionCandidateIdentifiers.length > 0) {
        await prisma.session
          .deleteMany({
            where: { OR: sessionCandidateIdentifiers.map((token) => ({ token })) },
          })
          .catch(() => {});
      }
      const errRes = noStoreJson(
        { error: 'حدث خطأ غير متوقع أثناء التحقق من أمان الجلسة.' },
        { status: 500 }
      );
      clearAuthCookie(errRes, 'better-auth.session_token');
      clearAuthCookie(errRes, '__Secure-better-auth.session_token');
      clearAuthCookie(errRes, 'better-auth.two_factor');
      clearAuthCookie(errRes, '__Secure-better-auth.two_factor');
      if (targetUserId) {
        await auditSignInMfa(targetUserId, false, mfaMethod);
      }
      return errRes;
    }
  }

  if (
    targetUserId &&
    response.status !== 200 &&
    (normalizedPath === '/api/auth/two-factor/verify-totp' ||
      normalizedPath === '/api/auth/two-factor/verify-backup-code')
  ) {
    if (mfaRawToken) {
      const prisma = getPrismaClient();
      const stillExists = await prisma.verification.findFirst({
        where: { identifier: `2fa-${mfaRawToken}` },
        select: { id: true },
      }).catch(() => ({ id: 'unknown' }));
      if (!stillExists) {
        await prisma.verification.deleteMany({
          where: {
            OR: [
              { identifier: `2fa-cred-ver-${targetUserId}-${mfaRawToken}` },
              { identifier: `2fa-cred-ver-${targetUserId}-2fa-${mfaRawToken}` },
              { identifier: `${REMEMBERED_BROWSER_MFA_INTENT_PREFIX}${targetUserId}-${mfaRawToken}` },
              { identifier: `${REMEMBERED_BROWSER_MFA_INTENT_PREFIX}${targetUserId}-2fa-${mfaRawToken}` },
            ],
          },
        }).catch(() => {});
      }
    }
    await auditSignInMfa(targetUserId, false, mfaMethod);
  }
  return privateAuthResponse(response);
}

