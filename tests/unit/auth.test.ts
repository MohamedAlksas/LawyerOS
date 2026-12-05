import { afterAll, describe, it, expect } from 'vitest';
import {
  authorize,
  assertAuthorized,
  Actor,
  Permission,
  AuthorizationError,
  AuthenticationError,
} from '@/modules/identity';
import { validateEnv, EnvironmentValidationError, getEnv } from '@/lib/env';
import { getAuth } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import { NextRequest } from 'next/server';
import { GET as authRouteGet, POST as authRoutePost } from '@/app/api/auth/[...all]/route';
import { GET as viewSessionGet } from '@/app/api/auth/view-session/route';

describe('Identity & Authorization Unit Tests', () => {
  const ownerActor: Actor = {
    id: 'user-owner-123',
    name: 'الأستاذ عادل المالك',
    email: 'adel@example.com',
    role: 'OWNER',
    sessionId: 'session-owner-123',
    twoFactorVerified: true,
  };

  const maintainerActor: Actor = {
    id: 'user-maintainer-456',
    name: 'مهندس الصيانة التقنية',
    email: 'maintainer@example.com',
    role: 'MAINTAINER',
    sessionId: 'session-maintainer-456',
    twoFactorVerified: true,
  };

  describe('Canonical Least-Privilege Authorization (authorize & assertAuthorized)', () => {
    const operationalPermissions: Permission[] = [
      'READ_OPERATIONS',
      'MANAGE_OPERATIONS',
    ];

    const confidentialClientPermissions: Permission[] = [
      'READ_CLIENT_DATA',
      'WRITE_CLIENT_DATA',
      'READ_FINANCE',
      'WRITE_FINANCE',
      'READ_DOCUMENTS',
      'WRITE_DOCUMENTS',
      'MANAGE_SECURITY',
      'EXPORT_DATA',
    ];

    it('grants OWNER role full access across all operational and confidential permissions', () => {
      const allPermissions = [...operationalPermissions, ...confidentialClientPermissions];
      for (const perm of allPermissions) {
        expect(authorize(ownerActor, perm)).toBe(true);
        expect(() => assertAuthorized(ownerActor, perm)).not.toThrow();
      }
    });

    it('grants MAINTAINER role access ONLY to operational diagnostics', () => {
      for (const perm of operationalPermissions) {
        expect(authorize(maintainerActor, perm)).toBe(true);
        expect(() => assertAuthorized(maintainerActor, perm)).not.toThrow();
      }
    });

    it('strictly denies MAINTAINER role from reading or mutating confidential client data, finance, documents, or security', () => {
      for (const perm of confidentialClientPermissions) {
        expect(authorize(maintainerActor, perm)).toBe(false);
        expect(() => assertAuthorized(maintainerActor, perm)).toThrowError(AuthorizationError);
      }
    });

    it('throws AuthorizationError with code FORBIDDEN and Arabic message on unauthorized access', () => {
      try {
        assertAuthorized(maintainerActor, 'READ_CLIENT_DATA');
        expect.unreachable('Should have thrown AuthorizationError');
      } catch (err) {
        expect(err).toBeInstanceOf(AuthorizationError);
        const authErr = err as AuthorizationError;
        expect(authErr.code).toBe('FORBIDDEN');
        expect(authErr.message).toContain('غير مصرح');
      }
    });
  });

  describe('Auth Environment Schema Validation (BETTER_AUTH_SECRET & BETTER_AUTH_URL)', () => {
    const baseValidEnv = {
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://lawoffice_user:synthetic@127.0.0.1:5432/lawoffice_dev',
      TEST_DATABASE_URL: 'postgresql://lawoffice_user:synthetic@127.0.0.1:5433/lawoffice_test',
      CI: 'false',
    };

    it('rejects BETTER_AUTH_SECRET shorter than 32 characters and sanitizes error output', () => {
      const shortSecretEnv = {
        ...baseValidEnv,
        BETTER_AUTH_SECRET: 'short_secret_123',
      };

      expect(() => validateEnv(shortSecretEnv)).toThrowError(EnvironmentValidationError);

      try {
        validateEnv(shortSecretEnv);
      } catch (err) {
        const envErr = err as EnvironmentValidationError;
        expect(envErr.invalidKeys).toContain('BETTER_AUTH_SECRET');
        expect(envErr.message).toContain('BETTER_AUTH_SECRET must be at least 32 characters');
        // Redaction verification: ensure the secret string is not reflected in error
        expect(envErr.message).not.toContain('short_secret_123');
      }
    });

    it('accepts well-formed BETTER_AUTH_SECRET of 32 or more characters', () => {
      const validSecretEnv = {
        ...baseValidEnv,
        BETTER_AUTH_SECRET: 'a_very_strong_synthetic_test_secret_32_characters_minimum',
      };

      const validated = validateEnv(validSecretEnv);
      expect(validated.BETTER_AUTH_SECRET).toBe('a_very_strong_synthetic_test_secret_32_characters_minimum');
      expect(validated.BETTER_AUTH_URL).toBe('http://127.0.0.1:3000');
    });

    it('rejects invalid BETTER_AUTH_URL format', () => {
      const invalidUrlEnv = {
        ...baseValidEnv,
        BETTER_AUTH_SECRET: 'a_very_strong_synthetic_test_secret_32_characters_minimum',
        BETTER_AUTH_URL: 'not-a-valid-http-url',
      };

      expect(() => validateEnv(invalidUrlEnv)).toThrowError(EnvironmentValidationError);
    });
  });

  describe('Authentication Errors & Sanitization', () => {
    it('provides clear Arabic error codes without leaking server internals', () => {
      const unauthErr = new AuthenticationError('UNAUTHENTICATED', 'يجب تسجيل الدخول.');
      expect(unauthErr.code).toBe('UNAUTHENTICATED');
      expect(unauthErr.name).toBe('AuthenticationError');

      const mfaErr = new AuthenticationError('MFA_REQUIRED', 'يلزم استكمال التحقق الثنائي.');
      expect(mfaErr.code).toBe('MFA_REQUIRED');

      const inactiveErr = new AuthenticationError('SESSION_INACTIVE', 'تم قفل الجلسة لعدم النشاط.');
      expect(inactiveErr.code).toBe('SESSION_INACTIVE');
    });

    it('disables unsafe Better Auth session and two-factor endpoints in getAuth()', async () => {
      const prevDbUrl = process.env.DATABASE_URL;
      const prevTestUrl = process.env.TEST_DATABASE_URL;
      const prevSecret = process.env.BETTER_AUTH_SECRET;
      const prevUrl = process.env.BETTER_AUTH_URL;
      delete (globalThis as Record<string, unknown>).__lawoffice_auth;
      delete (globalThis as Record<string, unknown>).__lawoffice_prisma;

      process.env.DATABASE_URL =
        'postgresql://lawoffice_user:synthetic@127.0.0.1:5432/lawoffice_unit_dev?schema=public';
      process.env.TEST_DATABASE_URL =
        'postgresql://lawoffice_user:synthetic@127.0.0.1:5432/lawoffice_unit_test?schema=public';
      process.env.BETTER_AUTH_SECRET = '0123456789abcdef0123456789abcdef';
      process.env.BETTER_AUTH_URL = 'http://127.0.0.1:3000';
      getEnv(true);

      try {
        const disabled = getAuth().options.disabledPaths ?? [];
        expect(disabled).toContain('/two-factor/get-totp-uri');
        expect(disabled).toContain('/two-factor/disable');
        expect(disabled).toContain('/list-sessions');
        expect(disabled).toContain('/revoke-session');
      } finally {
        delete (globalThis as Record<string, unknown>).__lawoffice_auth;
        delete (globalThis as Record<string, unknown>).__lawoffice_prisma;
        await closeDbPool();
        if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
        else process.env.DATABASE_URL = prevDbUrl;
        if (prevTestUrl === undefined) delete process.env.TEST_DATABASE_URL;
        else process.env.TEST_DATABASE_URL = prevTestUrl;
        if (prevSecret === undefined) delete process.env.BETTER_AUTH_SECRET;
        else process.env.BETTER_AUTH_SECRET = prevSecret;
        if (prevUrl === undefined) delete process.env.BETTER_AUTH_URL;
        else process.env.BETTER_AUTH_URL = prevUrl;
        getEnv(true);
      }
    });

    it('detects uppercase HTTPS:// protocol for defaultCookieAttributes.secure in getAuth()', async () => {
      const prevDbUrl = process.env.DATABASE_URL;
      const prevTestUrl = process.env.TEST_DATABASE_URL;
      const prevSecret = process.env.BETTER_AUTH_SECRET;
      const prevUrl = process.env.BETTER_AUTH_URL;
      delete (globalThis as Record<string, unknown>).__lawoffice_auth;
      delete (globalThis as Record<string, unknown>).__lawoffice_prisma;

      process.env.DATABASE_URL =
        'postgresql://lawoffice_user:synthetic@127.0.0.1:5432/lawoffice_unit_dev?schema=public';
      process.env.TEST_DATABASE_URL =
        'postgresql://lawoffice_user:synthetic@127.0.0.1:5432/lawoffice_unit_test?schema=public';
      process.env.BETTER_AUTH_SECRET = '0123456789abcdef0123456789abcdef';
      process.env.BETTER_AUTH_URL = 'HTTPS://lawoffice.example.com';
      getEnv(true);

      try {
        const cookieAttrs = getAuth().options.advanced?.defaultCookieAttributes as
          | { secure?: boolean }
          | undefined;
        expect(cookieAttrs?.secure).toBe(true);
      } finally {
        delete (globalThis as Record<string, unknown>).__lawoffice_auth;
        delete (globalThis as Record<string, unknown>).__lawoffice_prisma;
        await closeDbPool();
        if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
        else process.env.DATABASE_URL = prevDbUrl;
        if (prevTestUrl === undefined) delete process.env.TEST_DATABASE_URL;
        else process.env.TEST_DATABASE_URL = prevTestUrl;
        if (prevSecret === undefined) delete process.env.BETTER_AUTH_SECRET;
        else process.env.BETTER_AUTH_SECRET = prevSecret;
        if (prevUrl === undefined) delete process.env.BETTER_AUTH_URL;
        else process.env.BETTER_AUTH_URL = prevUrl;
        getEnv(true);
      }
    });

    it('rejects cross-site and same-site GET /api/auth/view-session requests fail-closed with private no-store headers', async () => {
      for (const site of ['cross-site', 'same-site', '   ']) {
        const response = await viewSessionGet(
          new Request('http://127.0.0.1:3000/api/auth/view-session', {
            headers: { 'sec-fetch-site': site },
          })
        );
        expect(response.status).toBe(403);
        expect(response.headers.get('cache-control')).toBe('private, no-store');
        expect(response.headers.get('content-security-policy')).toBe("default-src 'none'; frame-ancestors 'none'");
        expect(response.headers.get('x-frame-options')).toBe('DENY');
      }

      const untrustedOriginRes = await viewSessionGet(
        new Request('http://127.0.0.1:3000/api/auth/view-session', {
          headers: { origin: 'https://evil.example.com' },
        })
      );
      expect(untrustedOriginRes.status).toBe(403);
      expect(untrustedOriginRes.headers.get('x-frame-options')).toBe('DENY');
    });

    it('sets X-Frame-Options: DENY on noStoreJson and privateAuthResponse and rejects generate-backup-codes without application/json', async () => {
      const trustedOrigin = new URL(getEnv().BETTER_AUTH_URL).origin;

      const missingCtRes = await authRoutePost(
        new NextRequest(`${trustedOrigin}/api/auth/two-factor/generate-backup-codes`, {
          method: 'POST',
          headers: { origin: trustedOrigin, 'content-type': 'text/plain' },
          body: JSON.stringify({ currentPassword: 'SyntheticPassword2026!' }),
        })
      );
      expect(missingCtRes.status).toBe(400);
      expect(missingCtRes.headers.get('cache-control')).toBe('private, no-store');
      expect(missingCtRes.headers.get('x-frame-options')).toBe('DENY');

      const noCtRes = await authRoutePost(
        new NextRequest(`${trustedOrigin}/api/auth/two-factor/generate-backup-codes`, {
          method: 'POST',
          headers: { origin: trustedOrigin },
        })
      );
      expect(noCtRes.status).toBe(400);
      expect(noCtRes.headers.get('x-frame-options')).toBe('DENY');

      const prevDbUrl = process.env.DATABASE_URL;
      const prevTestUrl = process.env.TEST_DATABASE_URL;
      const prevSecret = process.env.BETTER_AUTH_SECRET;
      const prevUrl = process.env.BETTER_AUTH_URL;
      delete (globalThis as Record<string, unknown>).__lawoffice_auth;
      delete (globalThis as Record<string, unknown>).__lawoffice_prisma;

      process.env.DATABASE_URL =
        'postgresql://lawoffice_user:synthetic@127.0.0.1:5432/lawoffice_unit_dev?schema=public';
      process.env.TEST_DATABASE_URL =
        'postgresql://lawoffice_user:synthetic@127.0.0.1:5432/lawoffice_unit_test?schema=public';
      process.env.BETTER_AUTH_SECRET = '0123456789abcdef0123456789abcdef';
      process.env.BETTER_AUTH_URL = 'http://127.0.0.1:3000';
      getEnv(true);

      try {
        const getSessionRes = await authRouteGet(
          new NextRequest('http://127.0.0.1:3000/api/auth/get-session', {
            method: 'GET',
            headers: { origin: 'http://127.0.0.1:3000', host: '127.0.0.1:3000' },
          })
        );
        expect(getSessionRes.status).toBe(200);
        expect(getSessionRes.headers.get('cache-control')).toBe('private, no-store');
        expect(getSessionRes.headers.get('content-security-policy')).toBe(
          "default-src 'none'; frame-ancestors 'none'"
        );
        expect(getSessionRes.headers.get('x-content-type-options')).toBe('nosniff');
        expect(getSessionRes.headers.get('x-frame-options')).toBe('DENY');
      } finally {
        delete (globalThis as Record<string, unknown>).__lawoffice_auth;
        delete (globalThis as Record<string, unknown>).__lawoffice_prisma;
        await closeDbPool();
        if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
        else process.env.DATABASE_URL = prevDbUrl;
        if (prevTestUrl === undefined) delete process.env.TEST_DATABASE_URL;
        else process.env.TEST_DATABASE_URL = prevTestUrl;
        if (prevSecret === undefined) delete process.env.BETTER_AUTH_SECRET;
        else process.env.BETTER_AUTH_SECRET = prevSecret;
        if (prevUrl === undefined) delete process.env.BETTER_AUTH_URL;
        else process.env.BETTER_AUTH_URL = prevUrl;
        getEnv(true);
      }
    });

    it('rejects malformed auth paths, missing POST Origin, and >32 KiB auth JSON payloads cleanly', async () => {
      const trustedOrigin = new URL(getEnv().BETTER_AUTH_URL).origin;

      const slashRes = await authRoutePost(
        new NextRequest(`${trustedOrigin}/api/auth/sign-in/email/`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: trustedOrigin },
          body: '{}',
        })
      );
      expect(slashRes.status).toBe(404);

      const doubleSlashRes = await authRoutePost(
        new NextRequest(`${trustedOrigin}/api/auth//sign-in/email`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: trustedOrigin },
          body: '{}',
        })
      );
      expect(doubleSlashRes.status).toBe(404);

      const noOriginRes = await authRoutePost(
        new NextRequest(`${trustedOrigin}/api/auth/sign-in/email`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{"email":"a@b.c","password":"x"}',
        })
      );
      expect(noOriginRes.status).toBe(403);

      const oversizedBody = JSON.stringify({ email: 'a@b.c', password: 'x'.repeat(33 * 1024) });
      const tooLargeRes = await authRoutePost(
        new NextRequest(`${trustedOrigin}/api/auth/sign-in/email`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: trustedOrigin },
          body: oversizedBody,
        })
      );
      expect(tooLargeRes.status).toBe(413);
      expect((await tooLargeRes.json()).code).toBe('PAYLOAD_TOO_LARGE');
    });

    it('rejects empty and non-canonical Host headers on auth routes', async () => {
      const trustedOrigin = new URL(getEnv().BETTER_AUTH_URL).origin;
      for (const badHost of ['', '127.1:3000', '127.0.0.1:03000']) {
        const res = await authRoutePost(
          new NextRequest(`${trustedOrigin}/api/auth/sign-in/email`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              origin: trustedOrigin,
              host: badHost,
            },
            body: '{"email":"a@b.c","password":"x"}',
          })
        );
        expect(res.status).toBe(403);
      }
    });

    it('rejects verify-totp and verify-backup-code without a two_factor cookie and blocks disableSession on verify-backup-code', async () => {
      const trustedOrigin = new URL(getEnv().BETTER_AUTH_URL).origin;
      for (const path of ['/api/auth/two-factor/verify-totp', '/api/auth/two-factor/verify-backup-code']) {
        const res = await authRoutePost(
          new NextRequest(`${trustedOrigin}${path}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              origin: trustedOrigin,
              cookie: 'better-auth.session_token=forged-or-inactive-session',
            },
            body: '{"code":"123456"}',
          })
        );
        expect(res.status).toBe(401);
      }

      const disableSessionRes = await authRoutePost(
        new NextRequest(`${trustedOrigin}/api/auth/two-factor/verify-backup-code`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            origin: trustedOrigin,
            cookie: 'better-auth.two_factor=some-token',
          },
          body: '{"code":"BACKUP12","disableSession":true}',
        })
      );
      expect(disableSessionRes.status).toBe(400);

      for (const path of ['/api/auth/two-factor/verify-totp', '/api/auth/two-factor/verify-backup-code']) {
        const nonJsonRes = await authRoutePost(
          new NextRequest(`${trustedOrigin}${path}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/x-www-form-urlencoded',
              origin: trustedOrigin,
              cookie: 'better-auth.two_factor=some-token',
            },
            body: 'code=123456',
          })
        );
        expect(nonJsonRes.status).toBe(400);
      }
    });

    it('rejects non-canonical Host headers on GET /api/auth/view-session', async () => {
      const trustedOrigin = new URL(getEnv().BETTER_AUTH_URL).origin;
      for (const badHost of ['', '127.1:3000', '127.0.0.1:03000']) {
        const res = await viewSessionGet(
          new Request(`${trustedOrigin}/api/auth/view-session`, {
            method: 'GET',
            headers: {
              host: badHost,
              origin: trustedOrigin,
            },
          })
        );
        expect(res.status).toBe(403);
      }
    });
  });

  afterAll(async () => {
    delete (globalThis as Record<string, unknown>).__lawoffice_auth;
    delete (globalThis as Record<string, unknown>).__lawoffice_prisma;
    await closeDbPool();
  });
});