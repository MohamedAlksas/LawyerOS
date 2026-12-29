import { createHash, randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as authLib from '@/lib/auth';
import { getEnv } from '@/lib/env';
import {
  PASSKEY_FRESH_AUTH_WINDOW_MS,
  STRONG_AUTH_PROOF_PREFIX,
  getSessionFreshnessInfo,
  recordStrongAuthProof,
  verifyPasskeyAssertionServerSide,
} from '@/modules/identity/passkeys';
import {
  REMEMBERED_BROWSER_COOKIE_HTTP,
  REMEMBERED_BROWSER_COOKIE_HTTPS,
  SIGN_OUT_RETRY_COOKIE_HTTP,
  SIGN_OUT_RETRY_COOKIE_HTTPS,
  SIGN_OUT_RETRY_TTL_SECONDS,
  buildFriendlyDeviceLabel,
  createSignOutRetryCookieValue,
  doesCookieMatchGrantHash,
  extractRememberedBrowserTokenFromHeaders,
  getRememberedBrowserCookieAttributes,
  getRememberedBrowserCookieName,
  hasAnyRememberedBrowserCookie,
  hashRememberedBrowserToken,
  isRememberedBrowserWithinCap,
  parseSignOutRetryCookieFromHeaders,
} from '@/modules/identity/remembered-browsers';
import {
  INACTIVITY_TIMEOUT_MS,
  MAX_SESSION_LIFETIME_MS,
  REMEMBERED_BROWSER_LIFETIME_MS,
  REMEMBERED_BROWSER_LIFETIME_SECONDS,
} from '@/modules/identity/session-limits';

const EXPECTED_RP_ID = 'localhost';
const EXPECTED_ORIGIN = 'http://localhost:3190';
const VALID_TEST_TOKEN = 'A'.repeat(43);

function buildMockAssertionResponse(opts: {
  rpId?: string;
  origin?: string;
  type?: string;
  flags?: number;
  authDataLength?: number;
}): Record<string, unknown> {
  const rpIdHash = createHash('sha256')
    .update(opts.rpId ?? EXPECTED_RP_ID, 'utf8')
    .digest();
  const flags = opts.flags ?? (0x01 | 0x04); // UP | UV
  const signCount = Buffer.alloc(4);
  signCount.writeUInt32BE(1, 0);

  let authData = Buffer.concat([rpIdHash, Buffer.from([flags]), signCount]);
  if (typeof opts.authDataLength === 'number') {
    authData = authData.subarray(0, opts.authDataLength);
  }

  const clientDataJSON = Buffer.from(
    JSON.stringify({
      type: opts.type ?? 'webauthn.get',
      challenge: 'synthetic-challenge',
      origin: opts.origin ?? EXPECTED_ORIGIN,
      crossOrigin: false,
    }),
    'utf8'
  );

  return {
    id: 'cred-id',
    rawId: 'cred-id',
    type: 'public-key',
    response: {
      authenticatorData: authData.toString('base64url'),
      clientDataJSON: clientDataJSON.toString('base64url'),
      signature: randomBytes(64).toString('base64url'),
    },
  };
}

describe('Remembered browser & session-limit policy (unit)', () => {
  const savedAuthUrl = process.env.BETTER_AUTH_URL;
  const savedSecret = process.env.BETTER_AUTH_SECRET;
  const savedDbUrl = process.env.TEST_DATABASE_URL;

  beforeEach(() => {
    process.env.BETTER_AUTH_URL = 'http://localhost:3190';
    process.env.BETTER_AUTH_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef';
    process.env.TEST_DATABASE_URL =
      process.env.TEST_DATABASE_URL || 'postgresql://synth:synth@127.0.0.1:5432/lawoffice_unit_test';
    getEnv(true);
  });

  afterEach(() => {
    vi.useRealTimers();
    if (savedAuthUrl === undefined) delete process.env.BETTER_AUTH_URL;
    else process.env.BETTER_AUTH_URL = savedAuthUrl;
    if (savedSecret === undefined) delete process.env.BETTER_AUTH_SECRET;
    else process.env.BETTER_AUTH_SECRET = savedSecret;
    if (savedDbUrl === undefined) delete process.env.TEST_DATABASE_URL;
    else process.env.TEST_DATABASE_URL = savedDbUrl;
    getEnv(true);
  });

  it('pins exact session constants for 60m idle, 12h max lifetime, and 168h remembered browser', () => {
    expect(INACTIVITY_TIMEOUT_MS).toBe(60 * 60 * 1000);
    expect(MAX_SESSION_LIFETIME_MS).toBe(12 * 60 * 60 * 1000);
    expect(REMEMBERED_BROWSER_LIFETIME_MS).toBe(168 * 60 * 60 * 1000);
    expect(REMEMBERED_BROWSER_LIFETIME_MS).toBe(604_800_000);
    expect(REMEMBERED_BROWSER_LIFETIME_SECONDS).toBe(604_800);
  });

  it('evaluates controlled-time boundaries for 60m ordinary idle and 12h ordinary absolute cap', () => {
    vi.useFakeTimers();
    const base = new Date('2026-06-15T10:00:00.000Z');
    vi.setSystemTime(base);

    const baseMs = base.getTime();
    const isIdleExpired = (nowMs: number, updatedMs: number) => nowMs - updatedMs > INACTIVITY_TIMEOUT_MS;
    const isMaxExpired = (nowMs: number, createdMs: number) => nowMs - createdMs > MAX_SESSION_LIFETIME_MS;

    // 60m ordinary idle: 59m59s (active), 60m00s (boundary: not >), 60m01s (expired)
    expect(isIdleExpired(baseMs + 59 * 60_000 + 59_000, baseMs)).toBe(false);
    expect(isIdleExpired(baseMs + 60 * 60_000, baseMs)).toBe(false);
    expect(isIdleExpired(baseMs + 60 * 60_000 + 1_000, baseMs)).toBe(true);

    // 12h ordinary absolute cap: 11h59m59s (active), 12h00m00s (boundary: not >), 12h00m01s (expired)
    expect(isMaxExpired(baseMs + 11 * 3_600_000 + 59 * 60_000 + 59_000, baseMs)).toBe(false);
    expect(isMaxExpired(baseMs + 12 * 3_600_000, baseMs)).toBe(false);
    expect(isMaxExpired(baseMs + 12 * 3_600_000 + 1_000, baseMs)).toBe(true);
  });

  it('enforces strict < 168h cap on remembered browser grants (167h59m59s, 168h00m00s, 168h00m01s) and rejects revoked/tampered rows', () => {
    const createdAt = new Date('2026-06-15T10:00:00.000Z');
    const expiresAt = new Date(createdAt.getTime() + REMEMBERED_BROWSER_LIFETIME_MS);
    const grant = { createdAt, expiresAt, revokedAt: null as Date | null };

    expect(isRememberedBrowserWithinCap(grant, createdAt.getTime() + REMEMBERED_BROWSER_LIFETIME_MS - 1_000)).toBe(true);
    expect(isRememberedBrowserWithinCap(grant, createdAt.getTime() + REMEMBERED_BROWSER_LIFETIME_MS - 1)).toBe(true);
    // Exact 168h boundary MUST fail closed
    expect(isRememberedBrowserWithinCap(grant, createdAt.getTime() + REMEMBERED_BROWSER_LIFETIME_MS)).toBe(false);
    expect(isRememberedBrowserWithinCap(grant, createdAt.getTime() + REMEMBERED_BROWSER_LIFETIME_MS + 1_000)).toBe(false);

    // Revoked grant fails closed even on day 1
    expect(
      isRememberedBrowserWithinCap(
        { ...grant, revokedAt: new Date(createdAt.getTime() + 60_000) },
        createdAt.getTime() + 120_000
      )
    ).toBe(false);

    // Tampered expiresAt > createdAt + 168h still fails closed at createdAt + 168h
    const tamperedGrant = {
      createdAt,
      expiresAt: new Date(createdAt.getTime() + 30 * 24 * 3_600_000),
      revokedAt: null,
    };
    expect(isRememberedBrowserWithinCap(tamperedGrant, createdAt.getTime() + REMEMBERED_BROWSER_LIFETIME_MS)).toBe(false);
  });

  it('preserves exact 604,800,000 UTC ms across Africa/Cairo DST spring-forward and fall-back transitions', () => {
    const cairoFormatter = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Africa/Cairo',
      timeZoneName: 'shortOffset',
    });

    // Spring-forward: Egypt switches UTC+2 -> UTC+3 on last Friday of April 2026 (2026-04-24 00:00 local = 2026-04-23T22:00:00Z)
    const springCreated = new Date('2026-04-23T21:00:00.000Z');
    const springExpires = new Date(springCreated.getTime() + REMEMBERED_BROWSER_LIFETIME_MS);
    expect(cairoFormatter.format(springCreated)).toContain('GMT+2');
    expect(cairoFormatter.format(springExpires)).toContain('GMT+3');
    expect(springExpires.toISOString()).toBe('2026-04-30T21:00:00.000Z');
    expect(springExpires.getTime() - springCreated.getTime()).toBe(604_800_000);
    const springGrant = { createdAt: springCreated, expiresAt: springExpires, revokedAt: null };
    expect(isRememberedBrowserWithinCap(springGrant, Date.parse('2026-04-30T20:59:59.999Z'))).toBe(true);
    expect(isRememberedBrowserWithinCap(springGrant, Date.parse('2026-04-30T21:00:00.000Z'))).toBe(false);

    // Fall-back: Egypt switches UTC+3 -> UTC+2 on last Thursday of October 2026 (2026-10-29 24:00 local = 2026-10-29T21:00:00Z)
    const fallCreated = new Date('2026-10-28T20:00:00.000Z');
    const fallExpires = new Date(fallCreated.getTime() + REMEMBERED_BROWSER_LIFETIME_MS);
    expect(cairoFormatter.format(fallCreated)).toContain('GMT+3');
    expect(cairoFormatter.format(fallExpires)).toContain('GMT+2');
    expect(fallExpires.toISOString()).toBe('2026-11-04T20:00:00.000Z');
    expect(fallExpires.getTime() - fallCreated.getTime()).toBe(604_800_000);
    const fallGrant = { createdAt: fallCreated, expiresAt: fallExpires, revokedAt: null };
    expect(isRememberedBrowserWithinCap(fallGrant, Date.parse('2026-11-04T19:59:59.999Z'))).toBe(true);
    expect(isRememberedBrowserWithinCap(fallGrant, Date.parse('2026-11-04T20:00:00.000Z'))).toBe(false);
  });

  it('validates cookie name, attributes, hashing, constant-time match, and conflict rejection for HTTP and HTTPS', () => {
    const expires = new Date('2026-06-22T10:00:00.000Z');

    // HTTP mode
    expect(getRememberedBrowserCookieName()).toBe(REMEMBERED_BROWSER_COOKIE_HTTP);
    expect(getRememberedBrowserCookieAttributes(expires)).toEqual({
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: false,
      expires,
    });

    const hashA = hashRememberedBrowserToken(VALID_TEST_TOKEN);
    expect(hashA).toMatch(/^[0-9a-f]{64}$/);
    expect(hashA).not.toContain(VALID_TEST_TOKEN);
    expect(hashA).toBe(hashRememberedBrowserToken(VALID_TEST_TOKEN));

    const validHeaders = new Headers({
      cookie: `${REMEMBERED_BROWSER_COOKIE_HTTP}=${VALID_TEST_TOKEN}`,
    });
    expect(extractRememberedBrowserTokenFromHeaders(validHeaders)).toEqual({
      status: 'present',
      rawToken: VALID_TEST_TOKEN,
    });
    expect(hasAnyRememberedBrowserCookie(validHeaders)).toBe(true);
    expect(doesCookieMatchGrantHash(validHeaders, hashA)).toBe(true);
    expect(doesCookieMatchGrantHash(validHeaders, hashRememberedBrowserToken('B'.repeat(43)))).toBe(false);

    // Absent cookie
    expect(extractRememberedBrowserTokenFromHeaders(new Headers())).toEqual({ status: 'absent' });
    expect(hasAnyRememberedBrowserCookie(new Headers())).toBe(false);

    // Duplicate cookie -> conflict
    expect(
      extractRememberedBrowserTokenFromHeaders(
        new Headers({
          cookie: `${REMEMBERED_BROWSER_COOKIE_HTTP}=${VALID_TEST_TOKEN}; ${REMEMBERED_BROWSER_COOKIE_HTTP}=${'B'.repeat(43)}`,
        })
      )
    ).toEqual({ status: 'conflict' });

    // Mixed HTTP + __Secure- cookie -> conflict
    expect(
      extractRememberedBrowserTokenFromHeaders(
        new Headers({
          cookie: `${REMEMBERED_BROWSER_COOKIE_HTTP}=${VALID_TEST_TOKEN}; ${REMEMBERED_BROWSER_COOKIE_HTTPS}=${VALID_TEST_TOKEN}`,
        })
      )
    ).toEqual({ status: 'conflict' });

    // Inactive scheme cookie only -> conflict
    expect(
      extractRememberedBrowserTokenFromHeaders(
        new Headers({
          cookie: `${REMEMBERED_BROWSER_COOKIE_HTTPS}=${VALID_TEST_TOKEN}`,
        })
      )
    ).toEqual({ status: 'conflict' });

    // Too-short / malformed token -> conflict
    expect(
      extractRememberedBrowserTokenFromHeaders(
        new Headers({ cookie: `${REMEMBERED_BROWSER_COOKIE_HTTP}=short` })
      )
    ).toEqual({ status: 'conflict' });
    expect(
      extractRememberedBrowserTokenFromHeaders(
        new Headers({ cookie: `${REMEMBERED_BROWSER_COOKIE_HTTP}=%ZZ${'A'.repeat(40)}` })
      )
    ).toEqual({ status: 'conflict' });

    // HTTPS mode
    process.env.BETTER_AUTH_URL = 'https://diwan.internal.example';
    getEnv(true);
    expect(getRememberedBrowserCookieName()).toBe(REMEMBERED_BROWSER_COOKIE_HTTPS);
    expect(getRememberedBrowserCookieAttributes(expires)).toEqual({
      path: '/',
      httpOnly: true,
      sameSite: 'lax',
      secure: true,
      expires,
    });
    expect(
      extractRememberedBrowserTokenFromHeaders(
        new Headers({ cookie: `${REMEMBERED_BROWSER_COOKIE_HTTPS}=${VALID_TEST_TOKEN}` })
      )
    ).toEqual({ status: 'present', rawToken: VALID_TEST_TOKEN });
    expect(
      extractRememberedBrowserTokenFromHeaders(
        new Headers({ cookie: `${REMEMBERED_BROWSER_COOKIE_HTTP}=${VALID_TEST_TOKEN}` })
      )
    ).toEqual({ status: 'conflict' });
  });

  it('builds concise friendly device labels without exposing long raw UA headers', () => {
    expect(buildFriendlyDeviceLabel('')).toBe('متصفح ويب');
    expect(
      buildFriendlyDeviceLabel('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36')
    ).toBe('Windows · Chrome');
    expect(
      buildFriendlyDeviceLabel('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36')
    ).toBe('Android · Chrome');
    expect(
      buildFriendlyDeviceLabel('Mozilla/5.0 (Windows NT 10.0; Win64; x64) Edg/131.0.0.0')
    ).toBe('Windows · Edge');
    expect(
      buildFriendlyDeviceLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1')
    ).toBe('iPhone · Safari');
    expect(buildFriendlyDeviceLabel('Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Firefox/132.0')).toBe(
      'Linux · Firefox'
    );
  });

  it('verifies WebAuthn assertion flags, RP ID hash, origin, type, and authData length', () => {
    const allowedOrigins = [EXPECTED_ORIGIN];

    expect(
      verifyPasskeyAssertionServerSide({
        response: buildMockAssertionResponse({}),
        expectedRpId: EXPECTED_RP_ID,
        allowedOrigins,
      })
    ).toEqual({ ok: true, userPresent: true, userVerified: true });

    // UV=0 rejected
    expect(
      verifyPasskeyAssertionServerSide({
        response: buildMockAssertionResponse({ flags: 0x01 }),
        expectedRpId: EXPECTED_RP_ID,
        allowedOrigins,
      })
    ).toEqual({ ok: false, reason: 'UV_REQUIRED' });

    // UP=0 rejected
    expect(
      verifyPasskeyAssertionServerSide({
        response: buildMockAssertionResponse({ flags: 0x04 }),
        expectedRpId: EXPECTED_RP_ID,
        allowedOrigins,
      })
    ).toEqual({ ok: false, reason: 'UP_REQUIRED' });

    // Wrong origin rejected
    expect(
      verifyPasskeyAssertionServerSide({
        response: buildMockAssertionResponse({ origin: 'https://evil.example.com' }),
        expectedRpId: EXPECTED_RP_ID,
        allowedOrigins,
      })
    ).toEqual({ ok: false, reason: 'ORIGIN_MISMATCH' });

    // Wrong RP ID rejected
    expect(
      verifyPasskeyAssertionServerSide({
        response: buildMockAssertionResponse({ rpId: 'evil.example.com' }),
        expectedRpId: EXPECTED_RP_ID,
        allowedOrigins,
      })
    ).toEqual({ ok: false, reason: 'RP_ID_MISMATCH' });

    // Short authData (<37 bytes) rejected
    expect(
      verifyPasskeyAssertionServerSide({
        response: buildMockAssertionResponse({ authDataLength: 36 }),
        expectedRpId: EXPECTED_RP_ID,
        allowedOrigins,
      })
    ).toEqual({ ok: false, reason: 'INVALID_FORMAT' });

    // Wrong clientDataJSON type rejected
    expect(
      verifyPasskeyAssertionServerSide({
        response: buildMockAssertionResponse({ type: 'webauthn.create' }),
        expectedRpId: EXPECTED_RP_ID,
        allowedOrigins,
      })
    ).toEqual({ ok: false, reason: 'TYPE_MISMATCH' });
  });

  it('enforces positive strong-auth-proof provenance rules (OWNER method, credentialVersion, exact 10m <, malformed JSON, missing proof, rb:*)', async () => {
    const base = new Date('2026-06-15T10:00:00.000Z');
    const freshUntil = new Date(base.getTime() + PASSKEY_FRESH_AUTH_WINDOW_MS);
    const userId = 'owner-unit-1';
    const sessionId = 'sess-unit-1';

    const makeMockPrisma = (opts: {
      session?: Record<string, unknown> | null;
      proofRow?: { value: string; expiresAt: Date } | null;
      passkeyUvRow?: { id: string } | null;
    }) => ({
      session: {
        findFirst: vi.fn(async () => (opts.session === undefined ? null : opts.session)),
      },
      verification: {
        findFirst: vi.fn(async ({ where }: { where?: { identifier?: string } }) => {
          if (where?.identifier?.startsWith(STRONG_AUTH_PROOF_PREFIX)) {
            return opts.proofRow ?? null;
          }
          return opts.passkeyUvRow ?? null;
        }),
        deleteMany: vi.fn(async () => ({ count: 0 })),
        create: vi.fn(async () => ({ id: 'proof-created' })),
      },
    });

    const baseSession = {
      createdAt: base,
      credentialVersion: 2,
      user: { role: 'OWNER', twoFactorEnabled: true, credentialVersion: 2 },
      rememberedBrowserSession: null,
    };

    const validProofPayload = {
      userId,
      credentialVersion: 2,
      method: 'password_totp',
      verifiedAt: base.toISOString(),
      freshUntil: freshUntil.toISOString(),
    };

    // 1. rb:* pseudo-session is never fresh
    const rbSpy = vi.spyOn(authLib, 'getPrismaClient').mockReturnValue(makeMockPrisma({}) as never);
    try {
      const rbInfo = await getSessionFreshnessInfo('rb:grant-1', userId, base);
      expect(rbInfo?.isFresh).toBe(false);
      expect(rbInfo?.freshUntil).toBeNull();
    } finally {
      rbSpy.mockRestore();
    }

    // 2. Unlinked session with NO proof row is NOT fresh even at t = createdAt
    const noProofSpy = vi
      .spyOn(authLib, 'getPrismaClient')
      .mockReturnValue(makeMockPrisma({ session: baseSession, proofRow: null }) as never);
    try {
      const info = await getSessionFreshnessInfo(sessionId, userId, base);
      expect(info?.isFresh).toBe(false);
      expect(info?.freshUntil).toBeNull();
    } finally {
      noProofSpy.mockRestore();
    }

    // 3. OWNER / 2FA user rejects method: 'password' (requires 'password_totp')
    const pwdOnlySpy = vi.spyOn(authLib, 'getPrismaClient').mockReturnValue(
      makeMockPrisma({
        session: baseSession,
        proofRow: {
          value: JSON.stringify({ ...validProofPayload, method: 'password' }),
          expiresAt: freshUntil,
        },
      }) as never
    );
    try {
      const info = await getSessionFreshnessInfo(sessionId, userId, base);
      expect(info?.isFresh).toBe(false);
      expect(info?.freshUntil).toBeNull();
    } finally {
      pwdOnlySpy.mockRestore();
    }

    // 4. credentialVersion mismatch rejected (session vs proof AND user vs proof)
    const verMismatchSpy = vi.spyOn(authLib, 'getPrismaClient').mockReturnValue(
      makeMockPrisma({
        session: { ...baseSession, user: { ...baseSession.user, credentialVersion: 3 } },
        proofRow: {
          value: JSON.stringify(validProofPayload),
          expiresAt: freshUntil,
        },
      }) as never
    );
    try {
      const info = await getSessionFreshnessInfo(sessionId, userId, base);
      expect(info?.isFresh).toBe(false);
      expect(info?.freshUntil).toBeNull();
    } finally {
      verMismatchSpy.mockRestore();
    }

    // 5. Malformed JSON proof rejected
    const badJsonSpy = vi.spyOn(authLib, 'getPrismaClient').mockReturnValue(
      makeMockPrisma({
        session: baseSession,
        proofRow: { value: '{not-valid-json', expiresAt: freshUntil },
      }) as never
    );
    try {
      const info = await getSessionFreshnessInfo(sessionId, userId, base);
      expect(info?.isFresh).toBe(false);
      expect(info?.freshUntil).toBeNull();
    } finally {
      badJsonSpy.mockRestore();
    }

    // 6. Exact 10m strict < boundary: 9m59s fresh, 10m00s & 10m01s NOT fresh
    const boundarySpy = vi.spyOn(authLib, 'getPrismaClient').mockReturnValue(
      makeMockPrisma({
        session: baseSession,
        proofRow: { value: JSON.stringify(validProofPayload), expiresAt: freshUntil },
      }) as never
    );
    try {
      const at9m59 = await getSessionFreshnessInfo(
        sessionId,
        userId,
        new Date(base.getTime() + PASSKEY_FRESH_AUTH_WINDOW_MS - 1_000)
      );
      expect(at9m59?.isFresh).toBe(true);
      expect(at9m59?.freshUntil?.getTime()).toBe(freshUntil.getTime());

      const at10m00 = await getSessionFreshnessInfo(
        sessionId,
        userId,
        new Date(base.getTime() + PASSKEY_FRESH_AUTH_WINDOW_MS)
      );
      expect(at10m00?.isFresh).toBe(false);

      const at10m01 = await getSessionFreshnessInfo(
        sessionId,
        userId,
        new Date(base.getTime() + PASSKEY_FRESH_AUTH_WINDOW_MS + 1_000)
      );
      expect(at10m01?.isFresh).toBe(false);
    } finally {
      boundarySpy.mockRestore();
    }

    // 7. recordStrongAuthProof rejects rb:* and >10m freshness window
    const writeMock = makeMockPrisma({});
    await expect(
      recordStrongAuthProof(writeMock as never, {
        sessionId: 'rb:grant-1',
        userId,
        credentialVersion: 2,
        method: 'password_totp',
        verifiedAt: base,
        freshUntil,
      })
    ).rejects.toThrow();
    await expect(
      recordStrongAuthProof(writeMock as never, {
        sessionId,
        userId,
        credentialVersion: 2,
        method: 'password_totp',
        verifiedAt: base,
        freshUntil: new Date(base.getTime() + PASSKEY_FRESH_AUTH_WINDOW_MS + 1_000),
      })
    ).rejects.toThrow();
  });

  it('round-trips HMAC-signed signOutRetry cookies (HTTP & HTTPS), rejects tampered/expired/duplicate values, and stores only 64-hex tokenHash', () => {
    const now = new Date('2026-06-15T10:00:00.000Z');
    const tokenHash = hashRememberedBrowserToken(VALID_TEST_TOKEN);
    const cookieVal = createSignOutRetryCookieValue({
      tokenHash,
      sessionId: 'sess-retry-1',
      userId: 'user-retry-1',
      now,
    });

    // Encoded payload contains ONLY 64-hex tokenHash, never the raw RB token
    const [encodedPayload, signature] = cookieVal.split('.');
    expect(encodedPayload).toBeTruthy();
    expect(signature).toBeTruthy();
    const decodedJson = Buffer.from(encodedPayload!, 'base64url').toString('utf8');
    expect(decodedJson).not.toContain(VALID_TEST_TOKEN);
    expect(JSON.parse(decodedJson)).toEqual({
      tokenHash,
      sessionId: 'sess-retry-1',
      userId: 'user-retry-1',
      exp: now.getTime() + SIGN_OUT_RETRY_TTL_SECONDS * 1000,
    });

    // Valid round-trip (HTTP cookie name)
    const httpHeaders = new Headers({
      cookie: `${SIGN_OUT_RETRY_COOKIE_HTTP}=${encodeURIComponent(cookieVal)}`,
    });
    expect(parseSignOutRetryCookieFromHeaders(httpHeaders, now)).toEqual({
      tokenHash,
      sessionId: 'sess-retry-1',
      userId: 'user-retry-1',
      exp: now.getTime() + SIGN_OUT_RETRY_TTL_SECONDS * 1000,
    });

    // Valid round-trip (HTTPS __Secure- cookie name)
    process.env.BETTER_AUTH_URL = 'https://diwan.internal.example';
    getEnv(true);
    const httpsHeaders = new Headers({
      cookie: `${SIGN_OUT_RETRY_COOKIE_HTTPS}=${encodeURIComponent(cookieVal)}`,
    });
    expect(parseSignOutRetryCookieFromHeaders(httpsHeaders, now)).toEqual({
      tokenHash,
      sessionId: 'sess-retry-1',
      userId: 'user-retry-1',
      exp: now.getTime() + SIGN_OUT_RETRY_TTL_SECONDS * 1000,
    });

    // Tampered signature rejected
    const flippedLastChar = signature!.endsWith('A') ? 'B' : 'A';
    const tamperedCookieVal = `${encodedPayload}.${signature!.slice(0, -1)}${flippedLastChar}`;
    expect(
      parseSignOutRetryCookieFromHeaders(
        new Headers({
          cookie: `${SIGN_OUT_RETRY_COOKIE_HTTPS}=${encodeURIComponent(tamperedCookieVal)}`,
        }),
        now
      )
    ).toBeNull();

    // Expired token rejected (exact exp and past exp)
    expect(
      parseSignOutRetryCookieFromHeaders(
        httpsHeaders,
        new Date(now.getTime() + SIGN_OUT_RETRY_TTL_SECONDS * 1000)
      )
    ).toBeNull();
    expect(
      parseSignOutRetryCookieFromHeaders(
        httpsHeaders,
        new Date(now.getTime() + SIGN_OUT_RETRY_TTL_SECONDS * 1000 + 1_000)
      )
    ).toBeNull();

    // Duplicate cookies rejected
    expect(
      parseSignOutRetryCookieFromHeaders(
        new Headers({
          cookie: `${SIGN_OUT_RETRY_COOKIE_HTTPS}=${encodeURIComponent(cookieVal)}; ${SIGN_OUT_RETRY_COOKIE_HTTPS}=${encodeURIComponent(cookieVal)}`,
        }),
        now
      )
    ).toBeNull();

    // Non-hash raw RB token passed into createSignOutRetryCookieValue is dropped (stored as null)
    const rawAttemptVal = createSignOutRetryCookieValue({
      tokenHash: VALID_TEST_TOKEN,
      sessionId: 'rb:pseudo',
      userId: 'user-retry-1',
      now,
    });
    const rawAttemptJson = Buffer.from(rawAttemptVal.split('.')[0]!, 'base64url').toString('utf8');
    expect(rawAttemptJson).not.toContain(VALID_TEST_TOKEN);
    expect(JSON.parse(rawAttemptJson)).toMatchObject({
      tokenHash: null,
      sessionId: null,
      userId: 'user-retry-1',
    });
  });
});