import { visibleClient } from './visible-entries';
import { betterAuth } from 'better-auth';
import { prismaAdapter } from '@better-auth/prisma-adapter';
import { passkey } from '@better-auth/passkey';
import { twoFactor } from 'better-auth/plugins';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { deleteSessionCookie } from 'better-auth/cookies';
import { PrismaClient } from '@prisma/client';
import { createPrismaPgAdapter } from './prisma-pg-adapter';
import { getDbPool, registerDbPoolCloseHook } from './db';
import { getEnv, getPasskeyConfig, parseTrustedProxyIps } from './env';
import { stripCookiesByName } from '@/modules/identity/cookie-header';
import { isLegacyRole } from '@/modules/identity/types';

declare global {
  var __lawoffice_prisma: PrismaClient | undefined;
  var __lawoffice_auth: ReturnType<typeof createAuthInstance> | undefined;
  var __lawoffice_auth_close_hook: (() => void) | undefined;
  var __lawoffice_auth_close_hook_registered: boolean | undefined;
}

const authCloseHook =
  globalThis.__lawoffice_auth_close_hook ??
  (() => {
    globalThis.__lawoffice_auth = undefined;
  });
globalThis.__lawoffice_auth_close_hook = authCloseHook;

if (!globalThis.__lawoffice_auth_close_hook_registered || !globalThis.__lawoffice_db_close_hooks?.has(authCloseHook)) {
  registerDbPoolCloseHook(authCloseHook);
  globalThis.__lawoffice_auth_close_hook_registered = true;
}

/**
 * Returns a singleton PrismaClient configured with PrismaPg driver adapter
 * over the shared database pool.
 */
const scopedClients = new WeakMap<PrismaClient, PrismaClient>();
export function getPrismaClient(): PrismaClient {
  const raw = getRecoveryPrisma();
  let scoped = scopedClients.get(raw);
  if (!scoped) {
    scoped = visibleClient(raw);
    scopedClients.set(raw, scoped);
  }
  return scoped;
}

// Used only by the authorized recovery module to see retained records.
export function getRecoveryPrisma(): PrismaClient {
  if (typeof window !== 'undefined') {
    throw new Error('PrismaClient cannot be instantiated in client-side code.');
  }

  const cached = global.__lawoffice_prisma;
  if (cached) {
    return cached;
  }

  const pool = getDbPool();
  const adapter = createPrismaPgAdapter(pool);
  const client = new PrismaClient({ adapter });

  global.__lawoffice_prisma = client;
  return client;
}

export function getTrustedOrigins(): Set<string> {
  const env = getEnv();
  const parsed = new URL(env.BETTER_AUTH_URL);
  const origins = new Set<string>([parsed.origin]);
  const portStr = parsed.port ? `:${parsed.port}` : '';
  if (parsed.hostname === '127.0.0.1') {
    origins.add(`${parsed.protocol}//localhost${portStr}`);
  } else if (parsed.hostname === 'localhost') {
    origins.add(`${parsed.protocol}//127.0.0.1${portStr}`);
  }
  const passkeyConfig = getPasskeyConfig(env);
  for (const origin of passkeyConfig.origins) {
    origins.add(origin);
  }
  return origins;
}

export function isCanonicalHostHeader(host: string): boolean {
  if (!host || /[\s@/?#\\]/.test(host)) {
    return false;
  }

  let hostPart = host;
  let portPart: string | null = null;

  if (host.startsWith('[')) {
    const closeIdx = host.indexOf(']');
    if (closeIdx <= 1) return false;
    hostPart = host.slice(0, closeIdx + 1);
    const rest = host.slice(closeIdx + 1);
    if (rest.length > 0) {
      if (!rest.startsWith(':')) return false;
      portPart = rest.slice(1);
    }
  } else {
    const firstColon = host.indexOf(':');
    if (firstColon !== -1) {
      if (host.indexOf(':', firstColon + 1) !== -1) {
        return false;
      }
      hostPart = host.slice(0, firstColon);
      portPart = host.slice(firstColon + 1);
    }
  }

  if (portPart !== null) {
    if (!/^[1-9]\d{0,4}$/.test(portPart) || Number(portPart) > 65535) {
      return false;
    }
  }

  if (!hostPart) return false;
  if (hostPart.startsWith('[')) {
    return /^\[[0-9a-fA-F:]+\]$/.test(hostPart);
  }

  // Reject shorthand, decimal, hex, or octal IPv4 forms (e.g. 127.1, 2130706433, 0x7f000001)
  if (/^(?:\d+|0x[0-9a-fA-F]+)(?:\.(?:\d+|0x[0-9a-fA-F]+))*$/i.test(hostPart)) {
    const octets = hostPart.split('.');
    if (octets.length !== 4) return false;
    return octets.every((o) => /^(?:0|[1-9]\d{0,2})$/.test(o) && Number(o) <= 255);
  }

  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(
    hostPart
  );
}

export function isTrustedHostHeader(host: string, trustedOrigins: Set<string>): boolean {
  if (!isCanonicalHostHeader(host)) {
    return false;
  }
  return Array.from(trustedOrigins).some((to) => {
    try {
      const parsedTo = new URL(to);
      const parsedHost = new URL(`${parsedTo.protocol}//${host}`);
      if (
        parsedHost.username ||
        parsedHost.password ||
        parsedHost.pathname !== '/' ||
        parsedHost.search ||
        parsedHost.hash
      ) {
        return false;
      }
      const defaultPort = parsedTo.protocol === 'https:' ? '443' : '80';
      return (
        parsedHost.hostname.toLowerCase() === parsedTo.hostname.toLowerCase() &&
        (parsedHost.port || defaultPort) === (parsedTo.port || defaultPort)
      );
    } catch {
      return false;
    }
  });
}

function createAuthInstance() {
  const env = getEnv();
  const isProd = env.NODE_ENV === 'production';
  const prisma = getPrismaClient();
  const passkeyConfig = getPasskeyConfig(env);

  return betterAuth({
    database: prismaAdapter(prisma, {
      provider: 'postgresql',
      // Keep password mutation, trigger invalidation and replacement issuance atomic.
      transaction: true,
    }),
    secret: env.BETTER_AUTH_SECRET,
    databaseHooks: {
      session: {
        create: {
          before: async ({ userId }) => {
            const principal = await prisma.user.findUnique({ where: { id: userId }, select: { role: true } });
            if (!isLegacyRole(principal?.role)) return false;
          },
        },
      },
    },
    baseURL: env.BETTER_AUTH_URL,
    trustedOrigins: Array.from(getTrustedOrigins()),
    // Session revocation and sensitive 2FA management endpoints are blocked or exposed through audited application flows.
    disabledPaths: [
      '/list-sessions',
      '/revoke-session',
      '/revoke-sessions',
      '/revoke-other-sessions',
      '/two-factor/get-totp-uri',
      '/two-factor/disable',
      '/two-factor/enable',
      '/two-factor/send-otp',
      '/two-factor/verify-otp',
      '/verify-password',
      '/update-user',
      '/list-accounts',
      '/update-session',
      '/unlink-account',
      '/link-social',
      '/sign-in/social',
      '/request-password-reset',
      '/reset-password',
      '/change-email',
      '/delete-user',
      '/send-verification-email',
      '/verify-email',
      '/account-info',
      '/get-access-token',
      '/refresh-token',
    ],
    emailAndPassword: {
      enabled: true,
      disableSignUp: true, // Public self-registration is strictly forbidden
      autoSignIn: false,
    },
    session: {
      expiresIn: 12 * 3600, // Maximum session lifetime: 12 hours
      updateAge: 300,       // Session timestamp updated every 5 minutes when active
      freshAge: 10 * 60,    // Fresh-auth window (10 min) required for passkey registration
      disableSessionRefresh: true,
      cookieCache: {
        enabled: false,     // Authoritative server-side database session validation
      },
    },
    advanced: {
      disableOriginCheck: false,
      disableCSRFCheck: false,
      useSecureCookies: new URL(env.BETTER_AUTH_URL).protocol === 'https:',
      ipAddress: {
        trustedProxies: parseTrustedProxyIps(env.TRUSTED_PROXY_IPS),
      },
      defaultCookieAttributes: {
        httpOnly: true,
        sameSite: 'lax',
        secure: new URL(env.BETTER_AUTH_URL).protocol === 'https:',
      },
    },
    // shortcut: in-memory rate-limit storage per process; switch to secondaryStorage if horizontally scaled
    rateLimit: {
      enabled: isProd,
      window: 60,
      max: 60,
      customRules: {
        '/sign-in/email': {
          window: 60,
          max: 10,
        },
        '/change-password': {
          window: 10,
          max: 3,
        },
        '/two-factor/verify-totp': {
          window: 60,
          max: 10,
        },
        '/two-factor/verify-backup-code': {
          window: 60,
          max: 10,
        },
        '/passkey/generate-authenticate-options': {
          window: 60,
          max: 20,
        },
        '/passkey/verify-authentication': {
          window: 60,
          max: 10,
        },
        '/passkey/generate-register-options': {
          window: 60,
          max: 10,
        },
        '/passkey/verify-registration': {
          window: 60,
          max: 10,
        },
        '/passkey/delete-passkey': {
          window: 60,
          max: 10,
        },
        '/passkey/update-passkey': {
          window: 60,
          max: 20,
        },
      },
    },
    plugins: [
      {
        id: 'lawoffice-security-policy',
        hooks: {
          before: [
            {
              matcher(context) {
                return Boolean(
                  context.path?.includes('/sign-in') ||
                    context.path === '/passkey/verify-authentication'
                );
              },
              handler: createAuthMiddleware(async (ctx) => {
                const cookieHeader = ctx.headers?.get('cookie');
                if (cookieHeader) {
                  const cleaned =
                    stripCookiesByName(
                      cookieHeader,
                      new Set([
                        'better-auth.trust_device',
                        '__Secure-better-auth.trust_device',
                        'better-auth.dont_remember',
                        '__Secure-better-auth.dont_remember',
                      ])
                    ) ?? '';
                  try {
                    if (cleaned === '') {
                      ctx.headers?.delete('cookie');
                    } else {
                      ctx.headers?.set('cookie', cleaned);
                    }
                  } catch {
                    // Ignore immutable Request headers outside route wrapper
                  }
                }
              }),
            },
          ],
          after: [
            {
              // Passkey UV sign-in policy:
              // - OWNER without 2FA enabled or any 2FA user with unverified TOTP setup is strictly blocked (403 MFA_REQUIRED).
              // - Eligible users who complete WebAuthn verification with UP=1 & UV=1 receive a session directly
              //   without a second TOTP prompt (handled as non-fresh for step-up sensitive actions).
              // - Password sign-in continues to require TOTP/backup code unconditionally.
              matcher(context) {
                return context.path === '/passkey/verify-authentication';
              },
              handler: createAuthMiddleware(async (ctx) => {
                const data = ctx.context.newSession;
                if (!data?.session || !data?.user?.id) return;

                const dbUser = await prisma.user.findUnique({
                  where: { id: data.user.id },
                  select: {
                    role: true,
                    twoFactorEnabled: true,
                    twoFactors: { orderBy: { id: 'asc' }, select: { verified: true } },
                  },
                });

                const evictTransientSession = async () => {
                  deleteSessionCookie(ctx, true);
                  await ctx.context.internalAdapter.deleteSession(data.session.token);
                  ctx.context.setNewSession(null);
                };

                if (!dbUser) {
                  await evictTransientSession();
                  throw new APIError('UNAUTHORIZED', {
                    message: 'User not found',
                    code: 'USER_NOT_FOUND',
                  });
                }

                if (dbUser.role === 'OWNER' && dbUser.twoFactorEnabled !== true) {
                  await evictTransientSession();
                  throw new APIError('FORBIDDEN', {
                    message: 'المصادقة الثنائية إلزامية لحساب المالك ولا يمكن تجاوزها.',
                    code: 'MFA_REQUIRED',
                  });
                }

                if (dbUser.twoFactorEnabled === true) {
                  const tfRecord = dbUser.twoFactors[0];
                  if (!tfRecord || tfRecord.verified !== true) {
                    await evictTransientSession();
                    throw new APIError('FORBIDDEN', {
                      message: 'حساب التحقق الثنائي غير مفعل أو غير مكتمل التأكيد.',
                      code: 'MFA_REQUIRED',
                    });
                  }
                }
              }),
            },
          ],
        },
      },
      passkey({
        rpID: passkeyConfig.rpID,
        rpName: passkeyConfig.rpName,
        origin: passkeyConfig.origins,
        authenticatorSelection: {
          residentKey: 'required',
          userVerification: 'required',
        },
        registration: {
          requireSession: true,
        },
        authentication: {
          afterVerification({ verification }) {
            if (!verification.verified || !verification.authenticationInfo?.userVerified) {
              throw new APIError('UNAUTHORIZED', {
                message: 'يتطلب تسجيل الدخول بمفتاح المرور التحقق الحيوي أو رمز قفل الجهاز (UV).',
                code: 'PASSKEY_UV_REQUIRED',
              });
            }
          },
        },
      }),
      twoFactor({
        issuer: 'LawOffice OS',
        trustDeviceMaxAge: 0,
        totpOptions: {
          period: 30,
          digits: 6,
        },
        accountLockout: {
          enabled: true,
          maxFailedAttempts: 5,
          durationSeconds: 900,
        },
      }),
    ],
  });
}

/**
 * Lazy singleton Better Auth server instance.
 * Defers database pool acquisition and environment validation until an auth endpoint or query is executed.
 */
export function getAuth(): ReturnType<typeof createAuthInstance> {
  const cached = global.__lawoffice_auth;
  if (cached) {
    return cached;
  }

  const instance = createAuthInstance();
  global.__lawoffice_auth = instance;
  return instance;
}

export const auth = new Proxy({} as ReturnType<typeof createAuthInstance>, {
  get(_target, prop) {
    const instance = getAuth();
    const val = Reflect.get(instance, prop);
    return typeof val === 'function' ? val.bind(instance) : val;
  },
});
