import { betterAuth } from 'better-auth';
import { prismaAdapter } from '@better-auth/prisma-adapter';
import { twoFactor } from 'better-auth/plugins';
import { createAuthMiddleware } from 'better-auth/api';
import { PrismaClient } from '@prisma/client';
import { createPrismaPgAdapter } from './prisma-pg-adapter';
import { getDbPool, registerDbPoolCloseHook } from './db';
import { getEnv, parseTrustedProxyIps } from './env';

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
export function getPrismaClient(): PrismaClient {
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
  const base = new URL(env.BETTER_AUTH_URL).origin;
  const origins = new Set<string>([base]);
  try {
    const parsed = new URL(env.BETTER_AUTH_URL);
    const portStr = parsed.port ? `:${parsed.port}` : '';
    if (parsed.hostname === '127.0.0.1') {
      origins.add(`${parsed.protocol}//localhost${portStr}`);
    } else if (parsed.hostname === 'localhost') {
      origins.add(`${parsed.protocol}//127.0.0.1${portStr}`);
    }
  } catch {
    // Ignore URL parsing errors
  }
  return origins;
}

function createAuthInstance() {
  const env = getEnv();
  const isProd = env.NODE_ENV === 'production';
  const prisma = getPrismaClient();

  return betterAuth({
    database: prismaAdapter(prisma, {
      provider: 'postgresql',
      // Keep password mutation, trigger invalidation and replacement issuance atomic.
      transaction: true,
    }),
    secret: env.BETTER_AUTH_SECRET,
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
      disableSessionRefresh: true,
      cookieCache: {
        enabled: false,     // Authoritative server-side database session validation
      },
    },
    advanced: {
      disableOriginCheck: false,
      disableCSRFCheck: false,
      ipAddress: {
        trustedProxies: parseTrustedProxyIps(env.TRUSTED_PROXY_IPS),
      },
      defaultCookieAttributes: {
        httpOnly: true,
        sameSite: 'lax',
        secure: new URL(env.BETTER_AUTH_URL).protocol === 'https:',
      },
    },
    rateLimit: {
      window: 60,
      max: isProd ? 60 : 100,
      customRules: {
        '/sign-in/email': {
          window: isProd ? 60 : 10,
          max: isProd ? 10 : 50,
        },
        '/two-factor/verify-totp': {
          window: isProd ? 60 : 10,
          max: isProd ? 10 : 50,
        },
        '/two-factor/verify-backup-code': {
          window: isProd ? 60 : 10,
          max: isProd ? 10 : 50,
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
                return Boolean(context.path?.includes('/sign-in'));
              },
              handler: createAuthMiddleware(async (ctx) => {
                const cookieHeader = ctx.headers?.get('cookie');
                if (cookieHeader) {
                  const cleaned = cookieHeader
                    .split(';')
                    .map((c) => c.trim())
                    .filter(
                      (c) =>
                        !c.startsWith('better-auth.trust_device=') &&
                        !c.startsWith('__Secure-better-auth.trust_device=') &&
                        !c.startsWith('better-auth.dont_remember=') &&
                        !c.startsWith('__Secure-better-auth.dont_remember=')
                    )
                    .join('; ');
                  try {
                    ctx.headers?.set('cookie', cleaned);
                  } catch {
                    // Ignore immutable Request headers outside route wrapper
                  }
                }
              }),
            },
          ],
        },
      },
      twoFactor({
        issuer: 'LawOffice OS',
        trustDeviceMaxAge: 0,
        otpOptions: {
          period: 30,
          digits: 6,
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
