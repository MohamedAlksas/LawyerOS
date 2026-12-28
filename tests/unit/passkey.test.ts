import { afterAll, describe, expect, it } from 'vitest';
import { validateEnv, getPasskeyConfig, EnvironmentValidationError, getEnv } from '@/lib/env';
import { sanitizeAuditPayload } from '@/lib/audit';
import { getAuth } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';

const baseValidEnv = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgresql://lawoffice_user:synthetic@127.0.0.1:5432/lawoffice_dev',
  TEST_DATABASE_URL: 'postgresql://lawoffice_user:synthetic@127.0.0.1:5433/lawoffice_test',
  BETTER_AUTH_SECRET: '0123456789abcdef0123456789abcdef',
  BETTER_AUTH_URL: 'http://localhost:3190',
  CI: 'false',
};

describe('Passkey configuration, audit redaction, and auth plugin policy', () => {
  afterAll(async () => {
    delete (globalThis as Record<string, unknown>).__lawoffice_auth;
    delete (globalThis as Record<string, unknown>).__lawoffice_prisma;
    await closeDbPool().catch(() => {});
  });

  describe('validateEnv & getPasskeyConfig', () => {
    it('accepts explicit isolated localhost HTTP config', () => {
      const validated = validateEnv({
        ...baseValidEnv,
        PASSKEY_RP_ID: 'localhost',
        PASSKEY_ALLOWED_ORIGINS: 'http://localhost:3190',
        PASSKEY_RP_NAME: 'ديوان تجريبي',
      });
      const cfg = getPasskeyConfig(validated);
      expect(cfg).toEqual({
        rpID: 'localhost',
        rpName: 'ديوان تجريبي',
        origins: ['http://localhost:3190'],
      });
    });

    it('accepts explicit production HTTPS domain config', () => {
      const validated = validateEnv({
        ...baseValidEnv,
        NODE_ENV: 'production',
        BETTER_AUTH_URL: 'https://diwan.pp.ua',
        PASSKEY_RP_ID: 'diwan.pp.ua',
        PASSKEY_ALLOWED_ORIGINS: 'https://diwan.pp.ua',
      });
      const cfg = getPasskeyConfig(validated);
      expect(cfg).toEqual({
        rpID: 'diwan.pp.ua',
        rpName: 'ديوان — LawOffice OS',
        origins: ['https://diwan.pp.ua'],
      });
    });

    it('maps loopback IP BETTER_AUTH_URL to localhost RP ID and origin by default', () => {
      const validated = validateEnv({
        ...baseValidEnv,
        BETTER_AUTH_URL: 'http://127.0.0.1:3100',
      });
      const cfg = getPasskeyConfig(validated);
      expect(cfg.rpID).toBe('localhost');
      expect(cfg.origins).toEqual(['http://localhost:3100']);
    });

    it('rejects IP literals, wildcards, schemes, and ports in PASSKEY_RP_ID', () => {
      for (const badRpId of [
        '127.0.0.1',
        '::1',
        '[::1]',
        '*.example.com',
        'https://diwan.pp.ua',
        'diwan.pp.ua:443',
        'diwan.pp.ua/login',
        'singlelabel',
      ]) {
        expect(() =>
          validateEnv({ ...baseValidEnv, PASSKEY_RP_ID: badRpId })
        ).toThrowError(EnvironmentValidationError);
      }
    });

    it('rejects mismatched origins, HTTP non-localhost origins, wildcards, paths, and trailing slashes', () => {
      for (const badOrigin of [
        'https://evil.example.com',
        'http://diwan.pp.ua',
        'http://127.0.0.1:3190',
        'https://*.diwan.pp.ua',
        'https://diwan.pp.ua/login',
        'https://diwan.pp.ua/',
        'ftp://localhost:3190',
      ]) {
        expect(() =>
          validateEnv({
            ...baseValidEnv,
            PASSKEY_RP_ID: 'diwan.pp.ua',
            BETTER_AUTH_URL: 'https://diwan.pp.ua',
            PASSKEY_ALLOWED_ORIGINS: badOrigin,
          })
        ).toThrowError(EnvironmentValidationError);
      }
    });

    it('rejects localhost RP ID and HTTP origins in production HTTPS deployments', () => {
      expect(() =>
        validateEnv({
          ...baseValidEnv,
          NODE_ENV: 'production',
          BETTER_AUTH_URL: 'https://diwan.pp.ua',
          PASSKEY_RP_ID: 'localhost',
        })
      ).toThrowError(EnvironmentValidationError);

      expect(() =>
        validateEnv({
          ...baseValidEnv,
          NODE_ENV: 'production',
          BETTER_AUTH_URL: 'https://diwan.pp.ua',
          PASSKEY_RP_ID: 'diwan.pp.ua',
          PASSKEY_ALLOWED_ORIGINS: 'http://localhost:3190',
        })
      ).toThrowError(EnvironmentValidationError);
    });

    it('rejects explicit PASSKEY_RP_ID that does not match derived BETTER_AUTH_URL origin when PASSKEY_ALLOWED_ORIGINS is omitted', () => {
      expect(() =>
        validateEnv({
          ...baseValidEnv,
          NODE_ENV: 'production',
          BETTER_AUTH_URL: 'https://diwan.pp.ua',
          PASSKEY_RP_ID: 'other.example.com',
        })
      ).toThrowError(EnvironmentValidationError);

      // Subdomain of explicit PASSKEY_RP_ID remains valid
      const subdomainValidated = validateEnv({
        ...baseValidEnv,
        NODE_ENV: 'production',
        BETTER_AUTH_URL: 'https://app.diwan.pp.ua',
        PASSKEY_RP_ID: 'diwan.pp.ua',
      });
      expect(getPasskeyConfig(subdomainValidated)).toEqual({
        rpID: 'diwan.pp.ua',
        rpName: 'ديوان — LawOffice OS',
        origins: ['https://app.diwan.pp.ua'],
      });
    });
  });

  describe('Audit redaction for WebAuthn material', () => {
    it('redacts publicKey, credentialID, challenge, attestation, clientDataJSON, authenticatorData, signature, and rawId', () => {
      const sanitized = sanitizeAuditPayload({
        passkeyId: 'pk-safe-id-1',
        deviceType: 'multiDevice',
        backedUp: true,
        publicKey: 'raw-base64-public-key',
        credentialID: 'cred-id-secret',
        challenge: 'random-challenge-xyz',
        attestation: 'att-obj',
        clientDataJSON: 'eyJ0eXBlIjoid2ViYXV0aG4uY3JlYXRlIn0',
        authenticatorData: 'auth-data-bytes',
        signature: 'sig-bytes',
        rawId: 'raw-id-bytes',
      }) as Record<string, unknown>;

      expect(sanitized.passkeyId).toBe('pk-safe-id-1');
      expect(sanitized.deviceType).toBe('multiDevice');
      expect(sanitized.backedUp).toBe(true);
      expect(sanitized.publicKey).toBe('[REDACTED_SECRET]');
      expect(sanitized.credentialID).toBe('[REDACTED_SECRET]');
      expect(sanitized.challenge).toBe('[REDACTED_SECRET]');
      expect(sanitized.attestation).toBe('[REDACTED_SECRET]');
      expect(sanitized.clientDataJSON).toBe('[REDACTED_SECRET]');
      expect(sanitized.authenticatorData).toBe('[REDACTED_SECRET]');
      expect(sanitized.signature).toBe('[REDACTED_SECRET]');
      expect(sanitized.rawId).toBe('[REDACTED_SECRET]');
    });
  });

  describe('Better Auth server plugin policy', () => {
    it('registers passkey plugin with userVerification=required, residentKey=required, requireSession=true, and session.freshAge=600', () => {
      const prevDbUrl = process.env.DATABASE_URL;
      const prevTestUrl = process.env.TEST_DATABASE_URL;
      const prevSecret = process.env.BETTER_AUTH_SECRET;
      const prevUrl = process.env.BETTER_AUTH_URL;
      const prevRpId = process.env.PASSKEY_RP_ID;
      const prevOrigins = process.env.PASSKEY_ALLOWED_ORIGINS;

      delete (globalThis as Record<string, unknown>).__lawoffice_auth;
      delete (globalThis as Record<string, unknown>).__lawoffice_prisma;

      process.env.DATABASE_URL = baseValidEnv.DATABASE_URL;
      process.env.TEST_DATABASE_URL = baseValidEnv.TEST_DATABASE_URL;
      process.env.BETTER_AUTH_SECRET = baseValidEnv.BETTER_AUTH_SECRET;
      process.env.BETTER_AUTH_URL = 'http://localhost:3190';
      process.env.PASSKEY_RP_ID = 'localhost';
      process.env.PASSKEY_ALLOWED_ORIGINS = 'http://localhost:3190';
      getEnv(true);

      try {
        const instance = getAuth();
        expect(instance.options.session?.freshAge).toBe(600);
        const plugins = instance.options.plugins ?? [];
        const passkeyPlugin = plugins.find((p) => p.id === 'passkey') as
          | {
              id: string;
              options?: {
                rpID?: string;
                origin?: string[];
                authenticatorSelection?: {
                  userVerification?: string;
                  residentKey?: string;
                };
                registration?: { requireSession?: boolean };
              };
            }
          | undefined;
        expect(passkeyPlugin).toBeDefined();
        expect(passkeyPlugin?.options?.rpID).toBe('localhost');
        expect(passkeyPlugin?.options?.origin).toEqual(['http://localhost:3190']);
        expect(passkeyPlugin?.options?.authenticatorSelection?.userVerification).toBe('required');
        expect(passkeyPlugin?.options?.authenticatorSelection?.residentKey).toBe('required');
        expect(passkeyPlugin?.options?.registration?.requireSession).toBe(true);
      } finally {
        delete (globalThis as Record<string, unknown>).__lawoffice_auth;
        delete (globalThis as Record<string, unknown>).__lawoffice_prisma;
        if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
        else process.env.DATABASE_URL = prevDbUrl;
        if (prevTestUrl === undefined) delete process.env.TEST_DATABASE_URL;
        else process.env.TEST_DATABASE_URL = prevTestUrl;
        if (prevSecret === undefined) delete process.env.BETTER_AUTH_SECRET;
        else process.env.BETTER_AUTH_SECRET = prevSecret;
        if (prevUrl === undefined) delete process.env.BETTER_AUTH_URL;
        else process.env.BETTER_AUTH_URL = prevUrl;
        if (prevRpId === undefined) delete process.env.PASSKEY_RP_ID;
        else process.env.PASSKEY_RP_ID = prevRpId;
        if (prevOrigins === undefined) delete process.env.PASSKEY_ALLOWED_ORIGINS;
        else process.env.PASSKEY_ALLOWED_ORIGINS = prevOrigins;
        getEnv(true);
      }
    });
  });
});
