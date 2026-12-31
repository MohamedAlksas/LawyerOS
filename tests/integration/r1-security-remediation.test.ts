import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { base32 } from '@better-auth/utils/base32';
import { createOTP } from '@better-auth/utils/otp';
import { hashPassword, symmetricEncrypt } from 'better-auth/crypto';
import { GET as authRouteGET, POST as authRoutePOST } from '@/app/api/auth/[...all]/route';
import { GET as viewSessionGET } from '@/app/api/auth/view-session/route';
import { getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import { getEnv } from '@/lib/env';
import { getSessionFreshnessInfo } from '@/modules/identity/passkeys';
import { regenerateRecoveryCodes } from '@/modules/identity/recovery-codes';
import {
  REMEMBERED_BROWSER_COOKIE_HTTP,
  REMEMBERED_BROWSER_COOKIE_HTTPS,
  listRememberedBrowsers,
  revokeAllRememberedBrowsersForUser,
} from '@/modules/identity/remembered-browsers';
import { requireActor } from '@/modules/identity/require-actor';
import { AuthenticationError } from '@/modules/identity/types';
import { createDedicatedTestDatabase } from '../helpers/test-db';

const TEST_ORIGIN = 'http://localhost:3191';
const TEST_RP_ID = 'localhost';
const OWNER_EMAIL = 'r1.owner@example.test';
const OWNER_PASSWORD = 'SyntheticR1Owner2026!';
const OWNER_NEW_PASSWORD = 'SyntheticR1OwnerRotated2026!';
const OWNER_TOTP_SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const OWNER_BACKUP_CODE = 'R1REC-20001';
const SIGNOUT_RETRY_COOKIE_NAME = 'lawoffice.signout_retry';
const FRESH_WINDOW_MS = 10 * 60 * 1000;

function cborHead(major: number, value: number): Buffer {
  if (value < 24) return Buffer.from([(major << 5) | value]);
  if (value <= 0xff) return Buffer.from([(major << 5) | 24, value]);
  if (value <= 0xffff) {
    const b = Buffer.alloc(3);
    b[0] = (major << 5) | 25;
    b.writeUInt16BE(value, 1);
    return b;
  }
  const b = Buffer.alloc(5);
  b[0] = (major << 5) | 26;
  b.writeUInt32BE(value, 1);
  return b;
}

function cborEncode(val: unknown): Buffer {
  if (typeof val === 'number') {
    return val >= 0 ? cborHead(0, val) : cborHead(1, -1 - val);
  }
  if (Buffer.isBuffer(val)) return Buffer.concat([cborHead(2, val.length), val]);
  if (typeof val === 'string') {
    const buf = Buffer.from(val, 'utf8');
    return Buffer.concat([cborHead(3, buf.length), buf]);
  }
  if (val instanceof Map) {
    const parts: Buffer[] = [cborHead(5, val.size)];
    for (const [k, v] of val.entries()) {
      parts.push(cborEncode(k), cborEncode(v));
    }
    return Buffer.concat(parts);
  }
  throw new Error('Unsupported CBOR type');
}

function createSoftwareAuthenticator() {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  const cosePublicKey = cborEncode(
    new Map<unknown, unknown>([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, Buffer.from(jwk.x, 'base64url')],
      [-3, Buffer.from(jwk.y, 'base64url')],
    ])
  );
  const credentialId = randomBytes(32);
  const credentialIdB64Url = credentialId.toString('base64url');
  const aaguid = Buffer.alloc(16, 0);
  let signCount = 0;

  return {
    credentialIdB64Url,
    buildRegistrationResponse(challenge: string) {
      const rpIdHash = createHash('sha256').update(TEST_RP_ID).digest();
      const flags = 0x01 | 0x04 | 0x08 | 0x10 | 0x40;
      const sc = Buffer.alloc(4);
      const cidLen = Buffer.alloc(2);
      cidLen.writeUInt16BE(credentialId.length, 0);
      const authData = Buffer.concat([
        rpIdHash,
        Buffer.from([flags]),
        sc,
        aaguid,
        cidLen,
        credentialId,
        cosePublicKey,
      ]);
      const attestationObject = cborEncode(
        new Map<unknown, unknown>([
          ['fmt', 'none'],
          ['attStmt', new Map()],
          ['authData', authData],
        ])
      );
      const clientDataJSON = Buffer.from(
        JSON.stringify({
          type: 'webauthn.create',
          challenge,
          origin: TEST_ORIGIN,
          crossOrigin: false,
        }),
        'utf8'
      );
      return {
        id: credentialIdB64Url,
        rawId: credentialIdB64Url,
        type: 'public-key',
        authenticatorAttachment: 'platform',
        response: {
          attestationObject: attestationObject.toString('base64url'),
          clientDataJSON: clientDataJSON.toString('base64url'),
          transports: ['internal'],
        },
        clientExtensionResults: {},
      };
    },
    buildAuthenticationResponse(challenge: string, userVerified = true) {
      signCount += 1;
      const rpIdHash = createHash('sha256').update(TEST_RP_ID).digest();
      const flags = 0x01 | (userVerified ? 0x04 : 0x00);
      const sc = Buffer.alloc(4);
      sc.writeUInt32BE(signCount, 0);
      const authData = Buffer.concat([rpIdHash, Buffer.from([flags]), sc]);
      const clientDataJSON = Buffer.from(
        JSON.stringify({
          type: 'webauthn.get',
          challenge,
          origin: TEST_ORIGIN,
          crossOrigin: false,
        }),
        'utf8'
      );
      const clientDataHash = createHash('sha256').update(clientDataJSON).digest();
      const signature = sign('sha256', Buffer.concat([authData, clientDataHash]), privateKey);
      return {
        id: credentialIdB64Url,
        rawId: credentialIdB64Url,
        type: 'public-key',
        authenticatorAttachment: 'platform',
        response: {
          authenticatorData: authData.toString('base64url'),
          clientDataJSON: clientDataJSON.toString('base64url'),
          signature: signature.toString('base64url'),
        },
        clientExtensionResults: {},
      };
    },
  };
}

function mergeCookies(existing: string, response: Response): string {
  const jar = new Map<string, string>();
  if (existing) {
    for (const part of existing.split(';')) {
      const idx = part.indexOf('=');
      if (idx > 0) jar.set(part.slice(0, idx).trim(), part.slice(idx + 1).trim());
    }
  }
  const setCookies = response.headers.getSetCookie?.() || [];
  for (const sc of setCookies) {
    const first = sc.split(';', 1)[0];
    const idx = first.indexOf('=');
    if (idx <= 0) continue;
    const name = first.slice(0, idx).trim();
    const val = first.slice(idx + 1).trim();
    if (/max-age=0/i.test(sc) || val === '') jar.delete(name);
    else jar.set(name, val);
  }
  return Array.from(jar.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function pickCookie(cookieHeader: string, name: string): string {
  return cookieHeader
    .split(';')
    .map((p) => p.trim())
    .filter((p) => p.startsWith(`${name}=`))
    .join('; ');
}

function extractCookieValue(cookieHeader: string, name: string): string | null {
  const pair = pickCookie(cookieHeader, name);
  if (!pair) return null;
  const idx = pair.indexOf('=');
  if (idx === -1) return null;
  return decodeURIComponent(pair.slice(idx + 1));
}

function extractSetCookieLine(response: Response, name: string): string | null {
  const setCookies = response.headers.getSetCookie?.() || [];
  return setCookies.find((line) => line.trimStart().startsWith(`${name}=`)) ?? null;
}

function isCookieCleared(response: Response, name: string): boolean {
  const line = extractSetCookieLine(response, name);
  if (!line) return false;
  if (/max-age=0/i.test(line)) return true;
  const first = line.split(';', 1)[0];
  const val = first.slice(first.indexOf('=') + 1).trim();
  if (val === '') return true;
  const expMatch = /expires=([^;]+)/i.exec(line);
  if (expMatch) {
    const expMs = Date.parse(expMatch[1]);
    if (Number.isFinite(expMs) && expMs <= Date.now()) return true;
  }
  return false;
}

function extractRawSessionTokenFromResponse(response: Response): string | null {
  const line = extractSetCookieLine(response, 'better-auth.session_token');
  if (!line) return null;
  const first = line.split(';', 1)[0];
  const val = decodeURIComponent(first.slice(first.indexOf('=') + 1).trim());
  const dotIdx = val.lastIndexOf('.');
  return dotIdx > 0 ? val.slice(0, dotIdx) : val || null;
}

async function generateTotpCode(secret: string): Promise<string> {
  return createOTP(base32.decode(secret.toUpperCase()), { period: 30, digits: 6 }).totp();
}

async function applyAllMigrations(pool: import('pg').Pool) {
  const migrationsDir = path.resolve(process.cwd(), 'prisma/migrations');
  const names = fs
    .readdirSync(migrationsDir)
    .filter((n) => fs.existsSync(path.join(migrationsDir, n, 'migration.sql')))
    .sort();
  expect(names.length).toBe(56);
  expect(names.at(-1)).toBe('20261230000000_t20_reversible_entries');
  const client = await pool.connect();
  try {
    for (const name of names) {
      const sql = fs.readFileSync(path.join(migrationsDir, name, 'migration.sql'), 'utf8');
      await client.query(sql);
    }
  } finally {
    client.release();
  }
}

async function clearGlobalSingletons() {
  await globalThis.__lawoffice_prisma?.$disconnect();
  await closeDbPool().catch(() => {});
  const g = globalThis as Record<string, unknown>;
  delete g.__lawoffice_pg_pool;
  delete g.__lawoffice_prisma;
  delete g.__lawoffice_auth;
}

async function postAuth(pathname: string, body: unknown, cookie?: string) {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    origin: TEST_ORIGIN,
    host: new URL(TEST_ORIGIN).host,
  };
  if (cookie) headers.cookie = cookie;
  return authRoutePOST(
    new NextRequest(`${TEST_ORIGIN}${pathname}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    })
  );
}

async function getAuthEndpoint(pathname: string, cookie?: string) {
  const headers: Record<string, string> = { host: new URL(TEST_ORIGIN).host };
  if (cookie) headers.cookie = cookie;
  return authRouteGET(new NextRequest(`${TEST_ORIGIN}${pathname}`, { method: 'GET', headers }));
}

async function callViewSession(cookie: string) {
  return viewSessionGET(
    new Request(`${TEST_ORIGIN}/api/auth/view-session`, {
      headers: { cookie, host: new URL(TEST_ORIGIN).host },
    })
  );
}

async function getSecuritySnapshot(userId: string) {
  const prisma = getPrismaClient();
  const user = await prisma.user.findUniqueOrThrow({
    where: { id: userId },
    select: { credentialVersion: true },
  });
  const account = await prisma.account.findFirstOrThrow({
    where: { userId, providerId: 'credential' },
    select: { password: true },
  });
  const twoFactor = await prisma.twoFactor.findFirstOrThrow({
    where: { userId },
    select: { backupCodes: true, failedVerificationCount: true, lockedUntil: true },
  });
  return {
    credentialVersion: user.credentialVersion,
    passwordHash: account.password,
    backupCodes: twoFactor.backupCodes,
    failedVerificationCount: twoFactor.failedVerificationCount,
    lockedUntil: twoFactor.lockedUntil,
  };
}

describe('Round 1 Security Remediation (R1-01, R1-02, R1-03) — PostgreSQL integration', () => {
  let db: Awaited<ReturnType<typeof createDedicatedTestDatabase>>;
  let ownerId: string;
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const key of [
      'TEST_DATABASE_URL',
      'DATABASE_URL',
      'BETTER_AUTH_URL',
      'PASSKEY_RP_ID',
      'PASSKEY_ALLOWED_ORIGINS',
    ]) {
      savedEnv[key] = process.env[key];
    }
    db = await createDedicatedTestDatabase();
    await applyAllMigrations(db.pool);

    const envSecret = getEnv().BETTER_AUTH_SECRET;
    ownerId = randomUUID();
    const ownerHash = await hashPassword(OWNER_PASSWORD);
    const encryptedSecret = await symmetricEncrypt({
      key: envSecret,
      data: `base32:${OWNER_TOTP_SECRET}`,
    });
    const encryptedBackupCodes = await symmetricEncrypt({
      key: envSecret,
      data: JSON.stringify([OWNER_BACKUP_CODE]),
    });

    await db.pool.query(
      `INSERT INTO "user" (id, name, email, "emailVerified", role, "twoFactorEnabled", "createdAt", "updatedAt")
       VALUES ($1, 'مالك الأمان التجريبي', $2, true, 'OWNER', true, NOW(), NOW())`,
      [ownerId, OWNER_EMAIL]
    );
    await db.pool.query(
      `INSERT INTO "account" (id, "userId", "accountId", "providerId", password, "createdAt", "updatedAt")
       VALUES ($1, $2, $2, 'credential', $3, NOW() - interval '24 hours', NOW() - interval '24 hours')`,
      [randomUUID(), ownerId, ownerHash]
    );
    await db.pool.query(
      `INSERT INTO "twoFactor" (id, "userId", secret, "backupCodes", verified)
       VALUES ($1, $2, $3, $4, true)`,
      [randomUUID(), ownerId, encryptedSecret, encryptedBackupCodes]
    );

    process.env.TEST_DATABASE_URL = db.url;
    process.env.BETTER_AUTH_URL = TEST_ORIGIN;
    process.env.PASSKEY_RP_ID = TEST_RP_ID;
    process.env.PASSKEY_ALLOWED_ORIGINS = TEST_ORIGIN;
    getEnv(true);
    await clearGlobalSingletons();
  }, 120_000);

  beforeEach(async () => {
    vi.useRealTimers();
    await db.pool.query(`DROP TRIGGER IF EXISTS trg_test_fail_rb_update ON public.remembered_browser`);
    await db.pool.query(`DROP FUNCTION IF EXISTS public.test_fail_rb_update()`);
    await db.pool.query(`DELETE FROM "remembered_browser_session"`);
    await db.pool.query(`DELETE FROM "remembered_browser"`);
    await db.pool.query(`DELETE FROM "verification"`);
    await db.pool.query(`DELETE FROM "session"`);
    await db.pool.query(`DELETE FROM "passkey"`);
    const envSecret = getEnv().BETTER_AUTH_SECRET;
    const encryptedBackupCodes = await symmetricEncrypt({
      key: envSecret,
      data: JSON.stringify([OWNER_BACKUP_CODE]),
    });
    await db.pool.query(
      `UPDATE "twoFactor" SET "backupCodes" = $1, "failedVerificationCount" = 0, "lockedUntil" = NULL WHERE "userId" = $2`,
      [encryptedBackupCodes, ownerId]
    );
    await db.pool.query(`UPDATE "user" SET "credentialVersion" = 1 WHERE id = $1`, [ownerId]);
    const ownerHash = await hashPassword(OWNER_PASSWORD);
    await db.pool.query(
      `UPDATE "account" SET password = $1, "updatedAt" = NOW() - interval '24 hours' WHERE "userId" = $2 AND "providerId" = 'credential'`,
      [ownerHash, ownerId]
    );
  });

  afterAll(async () => {
    vi.useRealTimers();
    await clearGlobalSingletons();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    getEnv(true);
    await db?.drop();
  });

  async function loginPasswordTotp(rememberBrowser: boolean): Promise<{
    cookie: string;
    rememberedCookie: string;
    sessionId: string;
    createdAt: Date;
  }> {
    const loginRes = await postAuth('/api/auth/sign-in/email', {
      email: OWNER_EMAIL,
      password: OWNER_PASSWORD,
      rememberBrowser,
    });
    expect(loginRes.status).toBe(200);
    const tfCookie = mergeCookies('', loginRes);
    const totpRes = await postAuth(
      '/api/auth/two-factor/verify-totp',
      { code: await generateTotpCode(OWNER_TOTP_SECRET) },
      tfCookie
    );
    expect(totpRes.status).toBe(200);
    const cookie = mergeCookies(tfCookie, totpRes);
    const actor = await requireActor({ headers: new Headers({ cookie }) });
    const session = await getPrismaClient().session.findUniqueOrThrow({
      where: { id: actor.sessionId },
      select: { id: true, createdAt: true },
    });
    return {
      cookie,
      rememberedCookie: pickCookie(cookie, REMEMBERED_BROWSER_COOKIE_HTTP),
      sessionId: session.id,
      createdAt: session.createdAt,
    };
  }

  async function loginBackupCode(): Promise<{
    cookie: string;
    sessionId: string;
  }> {
    const loginRes = await postAuth('/api/auth/sign-in/email', {
      email: OWNER_EMAIL,
      password: OWNER_PASSWORD,
      rememberBrowser: true,
    });
    expect(loginRes.status).toBe(200);
    const tfCookie = mergeCookies('', loginRes);
    const bcRes = await postAuth(
      '/api/auth/two-factor/verify-backup-code',
      { code: OWNER_BACKUP_CODE },
      tfCookie
    );
    expect(bcRes.status).toBe(200);
    const cookie = mergeCookies(tfCookie, bcRes);
    const actor = await requireActor({ headers: new Headers({ cookie }) });
    return { cookie, sessionId: actor.sessionId };
  }

  async function enrollPasskey(cookie: string, authnr: ReturnType<typeof createSoftwareAuthenticator>) {
    const optRes = await getAuthEndpoint('/api/auth/passkey/generate-register-options?name=R1Key', cookie);
    expect(optRes.status).toBe(200);
    const opt = (await optRes.json()) as { challenge: string };
    const regCookie = mergeCookies(cookie, optRes);
    const verifyRes = await postAuth(
      '/api/auth/passkey/verify-registration',
      { response: authnr.buildRegistrationResponse(opt.challenge), name: 'R1Key' },
      regCookie
    );
    expect(verifyRes.status).toBe(200);
    return String(((await verifyRes.json()) as { id: string }).id);
  }

  async function loginPasskeyUv(
    authnr: ReturnType<typeof createSoftwareAuthenticator>,
    rememberBrowser: boolean
  ): Promise<{ cookie: string; rememberedCookie: string; sessionId: string }> {
    const optRes = await getAuthEndpoint('/api/auth/passkey/generate-authenticate-options');
    expect(optRes.status).toBe(200);
    const opt = (await optRes.json()) as { challenge: string };
    const challCookie = mergeCookies('', optRes);
    const verifyRes = await postAuth(
      '/api/auth/passkey/verify-authentication',
      { response: authnr.buildAuthenticationResponse(opt.challenge, true), rememberBrowser },
      challCookie
    );
    expect(verifyRes.status).toBe(200);
    const cookie = mergeCookies('', verifyRes);
    const actor = await requireActor({ headers: new Headers({ cookie }) });
    return {
      cookie,
      rememberedCookie: pickCookie(cookie, REMEMBERED_BROWSER_COOKIE_HTTP),
      sessionId: actor.sessionId,
    };
  }

  async function createResumedRememberedSession(): Promise<{
    cookie: string;
    rememberedCookie: string;
    sessionId: string;
  }> {
    const initial = await loginPasswordTotp(true);
    await db.pool.query(
      `UPDATE "session" SET "updatedAt" = NOW() - interval '61 minutes' WHERE id = $1`,
      [initial.sessionId]
    );
    const vsRes = await callViewSession(initial.cookie);
    expect(vsRes.status).toBe(200);
    const body = (await vsRes.json()) as { resumed: boolean; sessionId: string };
    expect(body.resumed).toBe(true);
    const cookie = mergeCookies(initial.rememberedCookie, vsRes);
    return {
      cookie,
      rememberedCookie: initial.rememberedCookie,
      sessionId: body.sessionId,
    };
  }

  async function assertAllThreeSensitiveActionsRejectNotFresh(cookie: string) {
    const before = await getSecuritySnapshot(ownerId);

    const cpRes = await postAuth(
      '/api/auth/change-password',
      { currentPassword: OWNER_PASSWORD, newPassword: OWNER_NEW_PASSWORD },
      cookie
    );
    expect(cpRes.status).toBe(403);
    const cpBody = (await cpRes.json()) as { code?: string };
    expect(cpBody.code).toBe('SESSION_NOT_FRESH');

    const gbcRes = await postAuth(
      '/api/auth/two-factor/generate-backup-codes',
      { currentPassword: OWNER_PASSWORD },
      cookie
    );
    expect(gbcRes.status).toBe(403);
    const gbcBody = (await gbcRes.json()) as { code?: string };
    expect(gbcBody.code).toBe('SESSION_NOT_FRESH');

    const actor = await requireActor({ headers: new Headers({ cookie }) });
    let regenErr: unknown;
    try {
      await regenerateRecoveryCodes(actor, OWNER_PASSWORD);
    } catch (err) {
      regenErr = err;
    }
    expect(regenErr).toBeInstanceOf(AuthenticationError);
    expect((regenErr as AuthenticationError).code).toBe('SESSION_NOT_FRESH');

    const after = await getSecuritySnapshot(ownerId);
    expect(after.passwordHash).toBe(before.passwordHash);
    expect(after.credentialVersion).toBe(before.credentialVersion);
    expect(after.backupCodes).toBe(before.backupCodes);
    expect(after.failedVerificationCount).toBe(before.failedVerificationCount);
    expect(after.lockedUntil).toEqual(before.lockedUntil);
  }

  describe('R1-01 — Recent Password + TOTP freshness enforcement (10m strict <)', () => {
    it('rejects passkey UV session (<1m old) on change-password, generate-backup-codes, and regenerateRecoveryCodes', async () => {
      const fresh = await loginPasswordTotp(false);
      const authnr = createSoftwareAuthenticator();
      await enrollPasskey(fresh.cookie, authnr);
      const pkSession = await loginPasskeyUv(authnr, false);

      await assertAllThreeSensitiveActionsRejectNotFresh(pkSession.cookie);
    });

    it('rejects silently resumed remembered-browser session (<1m old) on all 3 sensitive actions', async () => {
      const resumed = await createResumedRememberedSession();

      await assertAllThreeSensitiveActionsRejectNotFresh(resumed.cookie);
    });

    it('rejects emergency backup-code recovery session (<1m old) on all 3 sensitive actions', async () => {
      const recovery = await loginBackupCode();

      await assertAllThreeSensitiveActionsRejectNotFresh(recovery.cookie);
    });

    it('allows all 3 sensitive actions at 9m59s and rejects at exact 10m00s and 10m01s with SESSION_NOT_FRESH', async () => {
      const s1 = await loginPasswordTotp(false);
      try {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date(s1.createdAt.getTime() + FRESH_WINDOW_MS - 1_000));
        const gbcOk = await postAuth(
          '/api/auth/two-factor/generate-backup-codes',
          { currentPassword: OWNER_PASSWORD },
          s1.cookie
        );
        expect(gbcOk.status).toBe(200);
      } finally {
        vi.useRealTimers();
      }

      const s2 = await loginPasswordTotp(false);
      try {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date(s2.createdAt.getTime() + FRESH_WINDOW_MS - 1_000));
        const actor2 = await requireActor({ headers: new Headers({ cookie: s2.cookie }) });
        const codes = await regenerateRecoveryCodes(actor2, OWNER_PASSWORD);
        expect(codes).toHaveLength(10);
      } finally {
        vi.useRealTimers();
      }

      const s3 = await loginPasswordTotp(false);
      try {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date(s3.createdAt.getTime() + FRESH_WINDOW_MS - 1_000));
        const cpOk = await postAuth(
          '/api/auth/change-password',
          { currentPassword: OWNER_PASSWORD, newPassword: OWNER_NEW_PASSWORD },
          s3.cookie
        );
        expect(cpOk.status).toBe(200);
      } finally {
        vi.useRealTimers();
      }

      const restoredHash = await hashPassword(OWNER_PASSWORD);
      await db.pool.query(
        `UPDATE "account" SET password = $1, "updatedAt" = NOW() - interval '24 hours' WHERE "userId" = $2 AND "providerId" = 'credential'`,
        [restoredHash, ownerId]
      );
      await db.pool.query(`UPDATE "user" SET "credentialVersion" = 1 WHERE id = $1`, [ownerId]);

      const sExact = await loginPasswordTotp(false);
      try {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date(sExact.createdAt.getTime() + FRESH_WINDOW_MS));
        await assertAllThreeSensitiveActionsRejectNotFresh(sExact.cookie);
      } finally {
        vi.useRealTimers();
      }

      const sPast = await loginPasswordTotp(false);
      try {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date(sPast.createdAt.getTime() + FRESH_WINDOW_MS + 1_000));
        await assertAllThreeSensitiveActionsRejectNotFresh(sPast.cookie);
      } finally {
        vi.useRealTimers();
      }
    });

    it('enforces Password+TOTP step-up via reauthenticate (400 wrong password, invalid TOTP rejected, 429 lockout, valid unlocks actions and change-password replacement is NOT fresh)', async () => {
      const resumed = await createResumedRememberedSession();

      const badPwd = await postAuth(
        '/api/auth/passkey/reauthenticate',
        {
          currentPassword: 'WrongPassword!',
          totpCode: await generateTotpCode(OWNER_TOTP_SECRET),
        },
        resumed.cookie
      );
      expect(badPwd.status).toBe(400);
      expect((await getSessionFreshnessInfo(resumed.sessionId, ownerId))?.isFresh).toBe(false);

      const badTotpFormat = await postAuth(
        '/api/auth/passkey/reauthenticate',
        {
          currentPassword: OWNER_PASSWORD,
          totpCode: 'abc',
        },
        resumed.cookie
      );
      expect(badTotpFormat.status).toBe(400);
      expect((await getSessionFreshnessInfo(resumed.sessionId, ownerId))?.isFresh).toBe(false);

      for (let i = 0; i < 3; i++) {
        const res = await postAuth(
          '/api/auth/passkey/reauthenticate',
          { currentPassword: 'WrongPassword!', totpCode: '000000' },
          resumed.cookie
        );
        expect(res.status).toBe(400);
      }
      const lockRes = await postAuth(
        '/api/auth/passkey/reauthenticate',
        { currentPassword: 'WrongPassword!', totpCode: '000000' },
        resumed.cookie
      );
      expect(lockRes.status).toBe(429);

      await db.pool.query(
        `UPDATE "twoFactor" SET "failedVerificationCount" = 0, "lockedUntil" = NULL WHERE "userId" = $1`,
        [ownerId]
      );
      await db.pool.query(`DELETE FROM "verification" WHERE identifier = $1`, [
        `password-lockout:${ownerId}`,
      ]);

      const stepUpRes = await postAuth(
        '/api/auth/passkey/reauthenticate',
        {
          currentPassword: OWNER_PASSWORD,
          totpCode: await generateTotpCode(OWNER_TOTP_SECRET),
        },
        resumed.cookie
      );
      expect(stepUpRes.status).toBe(200);
      const stepUpBody = (await stepUpRes.json()) as { freshUntil?: string };
      expect(stepUpBody.freshUntil).toBeTruthy();
      const steppedUpCookie = mergeCookies(resumed.cookie, stepUpRes);
      const steppedUpActor = await requireActor({ headers: new Headers({ cookie: steppedUpCookie }) });
      expect(steppedUpActor.sessionId).not.toBe(resumed.sessionId);
      expect((await getSessionFreshnessInfo(steppedUpActor.sessionId, ownerId))?.isFresh).toBe(true);

      const gbcOk = await postAuth(
        '/api/auth/two-factor/generate-backup-codes',
        { currentPassword: OWNER_PASSWORD },
        steppedUpCookie
      );
      expect(gbcOk.status).toBe(200);

      const regenOk = await regenerateRecoveryCodes(steppedUpActor, OWNER_PASSWORD);
      expect(regenOk).toHaveLength(10);

      const cpOk = await postAuth(
        '/api/auth/change-password',
        { currentPassword: OWNER_PASSWORD, newPassword: OWNER_NEW_PASSWORD },
        steppedUpCookie
      );
      expect(cpOk.status).toBe(200);
      const replacementRawToken = extractRawSessionTokenFromResponse(cpOk);
      expect(replacementRawToken).toBeTruthy();
      const replacementSession = await getPrismaClient().session.findUniqueOrThrow({
        where: { token: replacementRawToken! },
        select: { id: true },
      });
      expect((await getSessionFreshnessInfo(replacementSession.id, ownerId))?.isFresh).toBe(false);
    });

    it('keeps ordinary 7-day remembered-browser read access uninterrupted (view-session returns 200)', async () => {
      const resumed = await createResumedRememberedSession();
      const vsRes = await callViewSession(resumed.cookie);
      expect(vsRes.status).toBe(200);
      const body = (await vsRes.json()) as { sessionId?: string };
      expect(body.sessionId).toBe(resumed.sessionId);
    });
  });

  describe('R1-02 — Positive strong-auth provenance preserved when remembered-browser links are removed', () => {
    it('resumed remembered-browser session stays NOT fresh after unlinking grant (<1m old)', async () => {
      const resumed = await createResumedRememberedSession();
      const revokedCount = await revokeAllRememberedBrowsersForUser(ownerId, {
        keepSessionId: resumed.sessionId,
        actorId: ownerId,
        reason: 'TEST_UNLINK',
      });
      expect(revokedCount).toBe(1);

      const freshness = await getSessionFreshnessInfo(resumed.sessionId, ownerId);
      expect(freshness?.isFresh).toBe(false);
      expect(freshness?.freshUntil).toBeNull();

      await assertAllThreeSensitiveActionsRejectNotFresh(
        pickCookie(resumed.cookie, 'better-auth.session_token')
      );
    });

    it('passkey UV remembered-browser session stays NOT fresh after unlinking grant (<1m old)', async () => {
      const fresh = await loginPasswordTotp(false);
      const authnr = createSoftwareAuthenticator();
      await enrollPasskey(fresh.cookie, authnr);
      const pkRemembered = await loginPasskeyUv(authnr, true);

      const revokedCount = await revokeAllRememberedBrowsersForUser(ownerId, {
        keepSessionId: pkRemembered.sessionId,
        actorId: ownerId,
        reason: 'TEST_UNLINK',
      });
      expect(revokedCount).toBe(1);

      const freshness = await getSessionFreshnessInfo(pkRemembered.sessionId, ownerId);
      expect(freshness?.isFresh).toBe(false);
      expect(freshness?.freshUntil).toBeNull();
    });

    it('emergency backup-code session (no grant link, <1m old) is NOT fresh', async () => {
      const recovery = await loginBackupCode();
      const freshness = await getSessionFreshnessInfo(recovery.sessionId, ownerId);
      expect(freshness?.isFresh).toBe(false);
      expect(freshness?.freshUntil).toBeNull();
    });

    it('fresh Password+TOTP remembered-browser session retains ONLY its original freshUntil after unlinking via regenerateRecoveryCodes', async () => {
      const freshRb = await loginPasswordTotp(true);
      const beforeFresh = await getSessionFreshnessInfo(freshRb.sessionId, ownerId);
      expect(beforeFresh?.isFresh).toBe(true);
      expect(beforeFresh?.freshUntil).not.toBeNull();

      const actor = await requireActor({ headers: new Headers({ cookie: freshRb.cookie }) });
      const codes = await regenerateRecoveryCodes(actor, OWNER_PASSWORD);
      expect(codes).toHaveLength(10);
      expect(await listRememberedBrowsers(ownerId)).toHaveLength(0);

      const afterFresh = await getSessionFreshnessInfo(freshRb.sessionId, ownerId);
      expect(afterFresh?.isFresh).toBe(true);
      expect(afterFresh?.freshUntil?.getTime()).toBe(beforeFresh?.freshUntil?.getTime());
    });

    it('replacement session issued by POST /api/auth/change-password is NOT fresh', async () => {
      const fresh = await loginPasswordTotp(false);
      const cpRes = await postAuth(
        '/api/auth/change-password',
        { currentPassword: OWNER_PASSWORD, newPassword: OWNER_NEW_PASSWORD },
        fresh.cookie
      );
      expect(cpRes.status).toBe(200);
      const replacementRawToken = extractRawSessionTokenFromResponse(cpRes);
      expect(replacementRawToken).toBeTruthy();
      const replacement = await getPrismaClient().session.findUniqueOrThrow({
        where: { token: replacementRawToken! },
        select: { id: true },
      });

      const freshness = await getSessionFreshnessInfo(replacement.id, ownerId);
      expect(freshness?.isFresh).toBe(false);
      expect(freshness?.freshUntil).toBeNull();
    });

    it('concurrent unlink + freshness reads never transiently report a non-fresh resumed session as fresh', async () => {
      const resumed = await createResumedRememberedSession();

      const unlinkPromise = revokeAllRememberedBrowsersForUser(ownerId, {
        keepSessionId: resumed.sessionId,
        actorId: ownerId,
        reason: 'CONCURRENT_UNLINK_TEST',
      });
      const readPromises = Array.from({ length: 12 }, () =>
        getSessionFreshnessInfo(resumed.sessionId, ownerId)
      );

      const [revokedCount, ...reads] = await Promise.all([unlinkPromise, ...readPromises]);
      expect(revokedCount).toBe(1);
      for (const info of reads) {
        if (info !== null) {
          expect(info.isFresh).toBe(false);
          expect(info.freshUntil).toBeNull();
        }
      }
      const afterFresh = await getSessionFreshnessInfo(resumed.sessionId, ownerId);
      expect(afterFresh?.isFresh).toBe(false);
      expect(afterFresh?.freshUntil).toBeNull();
    });
  });

  describe('R1-03 — Reliable sign-out & accurate server-side revocation reporting', () => {
    it('normal sign-out with remembered browser confirms revocation, clears cookies, deletes linked sessions, and audits', async () => {
      const prisma = getPrismaClient();
      const login = await loginPasswordTotp(true);
      const grantBefore = await prisma.rememberedBrowser.findFirstOrThrow({
        where: { userId: ownerId },
      });

      const outRes = await postAuth('/api/auth/sign-out', {}, login.cookie);
      expect(outRes.status).toBe(200);
      const body = (await outRes.json()) as Record<string, unknown>;
      expect(body).toMatchObject({
        success: true,
        serverRevocationConfirmed: true,
        localCookiesCleared: true,
        rememberedBrowserRevocation: 'revoked',
      });

      expect(isCookieCleared(outRes, 'better-auth.session_token')).toBe(true);
      expect(isCookieCleared(outRes, REMEMBERED_BROWSER_COOKIE_HTTP)).toBe(true);

      const grantAfter = await prisma.rememberedBrowser.findUniqueOrThrow({
        where: { id: grantBefore.id },
      });
      expect(grantAfter.revokedAt).not.toBeNull();
      expect(await prisma.session.count({ where: { userId: ownerId } })).toBe(0);

      const audits = await prisma.auditEvent.findMany({
        where: { userId: ownerId, entityId: ownerId },
        orderBy: { createdAt: 'desc' },
        select: { action: true },
      });
      const actions = audits.map((a) => a.action);
      expect(actions).toContain('REVOKE_REMEMBERED_BROWSER');
      expect(actions).toContain('SIGN_OUT');
    });

    it('repeated sign-out with already-revoked RB cookie returns 200 with serverRevocationConfirmed: true and already_revoked or absent', async () => {
      const login = await loginPasswordTotp(true);
      const firstOut = await postAuth('/api/auth/sign-out', {}, login.cookie);
      expect(firstOut.status).toBe(200);

      const secondOut = await postAuth('/api/auth/sign-out', {}, login.rememberedCookie);
      expect(secondOut.status).toBe(200);
      const body = (await secondOut.json()) as Record<string, unknown>;
      expect(body.success).toBe(true);
      expect(body.serverRevocationConfirmed).toBe(true);
      expect(['already_revoked', 'absent']).toContain(body.rememberedBrowserRevocation);
    });

    it('sign-out with expired ordinary session and active RB cookie revokes grant and deletes linked sessions', async () => {
      const prisma = getPrismaClient();
      const login = await loginPasswordTotp(true);
      const grantBefore = await prisma.rememberedBrowser.findFirstOrThrow({
        where: { userId: ownerId },
      });
      await db.pool.query(
        `UPDATE "session" SET "expiresAt" = NOW() - interval '1 hour' WHERE id = $1`,
        [login.sessionId]
      );

      const outRes = await postAuth('/api/auth/sign-out', {}, login.cookie);
      expect(outRes.status).toBe(200);
      const body = (await outRes.json()) as Record<string, unknown>;
      expect(body.success).toBe(true);
      expect(body.serverRevocationConfirmed).toBe(true);

      const grantAfter = await prisma.rememberedBrowser.findUniqueOrThrow({
        where: { id: grantBefore.id },
      });
      expect(grantAfter.revokedAt).not.toBeNull();
      expect(await prisma.session.count({ where: { userId: ownerId } })).toBe(0);
    });

    it('sign-out without RB cookie returns 200 with rememberedBrowserRevocation: absent', async () => {
      const login = await loginPasswordTotp(false);
      const outRes = await postAuth('/api/auth/sign-out', {}, login.cookie);
      expect(outRes.status).toBe(200);
      const body = (await outRes.json()) as Record<string, unknown>;
      expect(body).toMatchObject({
        success: true,
        serverRevocationConfirmed: true,
        localCookiesCleared: true,
        rememberedBrowserRevocation: 'absent',
      });
    });

    it('sign-out with expired remembered browser grant returns 200 with serverRevocationConfirmed: true and rememberedBrowserRevocation: expired', async () => {
      const prisma = getPrismaClient();
      const login = await loginPasswordTotp(true);
      const grantBefore = await prisma.rememberedBrowser.findFirstOrThrow({
        where: { userId: ownerId },
      });
      await db.pool.query(
        `UPDATE "remembered_browser" SET "createdAt" = NOW() - interval '170 hours', "expiresAt" = NOW() - interval '2 hours' WHERE id = $1`,
        [grantBefore.id]
      );

      const outRes = await postAuth('/api/auth/sign-out', {}, login.cookie);
      expect(outRes.status).toBe(200);
      const body = (await outRes.json()) as Record<string, unknown>;
      expect(body).toMatchObject({
        success: true,
        serverRevocationConfirmed: true,
        localCookiesCleared: true,
        rememberedBrowserRevocation: 'expired',
      });
      expect(isCookieCleared(outRes, REMEMBERED_BROWSER_COOKIE_HTTP)).toBe(true);
      expect(await prisma.session.count({ where: { userId: ownerId } })).toBe(0);
    });

    it('revokes the verified grant and siblings after cookie loss while keeping another browser active', async () => {
      const prisma = getPrismaClient();
      const login = await loginPasswordTotp(true);
      const sibling = await callViewSession(login.rememberedCookie);
      expect(sibling.status).toBe(200);
      const { sessionId, resumed } = await sibling.json();
      expect(resumed).toBe(true);
      expect(sessionId).not.toBe(login.sessionId);
      const other = await loginPasswordTotp(true);
      const grantFor = async (id: string) =>
        (await prisma.rememberedBrowserSession.findUniqueOrThrow({
          where: { sessionId: id },
        })).rememberedBrowserId;
      const grantId = await grantFor(login.sessionId);
      expect(await grantFor(sessionId)).toBe(grantId);
      const otherId = await grantFor(other.sessionId);
      expect(otherId).not.toBe(grantId);

      const out = await postAuth('/api/auth/sign-out', {}, pickCookie(login.cookie, 'better-auth.session_token'));
      expect(out.status).toBe(200);
      expect(await out.json()).toMatchObject({
        serverRevocationConfirmed: true, rememberedBrowserRevocation: 'revoked',
      });
      expect(await prisma.rememberedBrowser.count({ where: { id: grantId, revokedAt: null } })).toBe(0);
      expect(await prisma.session.count({ where: { id: { in: [sessionId, login.sessionId] } } })).toBe(0);
      expect(await prisma.rememberedBrowser.count({ where: { id: otherId, revokedAt: null } })).toBe(1);
      expect(await grantFor(other.sessionId)).toBe(otherId);
    });

    it.each([true, false])('reports 503 SIGN_OUT_REVOCATION_INCOMPLETE on DB failure and completes scoped retry without leaks (remember cookie present: %s)', async (present) => {
      const prisma = getPrismaClient();
      const login = await loginPasswordTotp(true);
      const rawRbToken = extractCookieValue(login.rememberedCookie, REMEMBERED_BROWSER_COOKIE_HTTP);
      expect(rawRbToken).toBeTruthy();
      const grantBefore = await prisma.rememberedBrowser.findFirstOrThrow({
        where: { userId: ownerId },
      });

      await db.pool.query(`
        CREATE OR REPLACE FUNCTION public.test_fail_rb_update()
        RETURNS trigger AS $$
        BEGIN
          RAISE EXCEPTION 'SYNTHETIC_RB_UPDATE_FAILURE';
        END;
        $$ LANGUAGE plpgsql;
        CREATE TRIGGER trg_test_fail_rb_update
        BEFORE UPDATE ON public.remembered_browser
        FOR EACH ROW
        EXECUTE FUNCTION public.test_fail_rb_update();
      `);

      let retryCookieHeader = '';
      try {
        const failOut = await postAuth('/api/auth/sign-out', {}, present
          ? login.cookie
          : pickCookie(login.cookie, 'better-auth.session_token'));
        expect(failOut.status).toBe(503);
        const failText = await failOut.clone().text();
        const failBody = (await failOut.json()) as Record<string, unknown>;
        expect(failBody).toMatchObject({
          success: false,
          code: 'SIGN_OUT_REVOCATION_INCOMPLETE',
          localCookiesCleared: true,
          serverRevocationConfirmed: false,
        });

        expect(isCookieCleared(failOut, 'better-auth.session_token')).toBe(true);
        expect(isCookieCleared(failOut, REMEMBERED_BROWSER_COOKIE_HTTP)).toBe(true);

        const retryLine = extractSetCookieLine(failOut, SIGNOUT_RETRY_COOKIE_NAME);
        expect(retryLine).toBeTruthy();
        expect(retryLine!).toMatch(/;\s*HttpOnly\b/i);
        expect(retryLine!).toMatch(/;\s*SameSite=Lax\b/i);
        expect(retryLine!).toMatch(/;\s*Path=\/api\/auth\/sign-out\b/i);

        retryCookieHeader = retryLine!.split(';', 1)[0];
        const retryCookieValue = decodeURIComponent(
          retryCookieHeader.slice(retryCookieHeader.indexOf('=') + 1)
        );

        expect(failText).not.toContain(rawRbToken!);
        expect(failText).not.toContain(OWNER_PASSWORD);
        expect(retryCookieValue).not.toContain(rawRbToken!);
        expect(retryCookieValue).not.toContain(OWNER_PASSWORD);

        const audits = await prisma.auditEvent.findMany({ where: { userId: ownerId } });
        const auditText = JSON.stringify(audits);
        expect(auditText).not.toContain(rawRbToken!);
        expect(auditText).not.toContain(OWNER_PASSWORD);

        const vsWithRetry = await callViewSession(retryCookieHeader);
        expect(vsWithRetry.status).toBe(401);
        await expect(
          requireActor({ headers: new Headers({ cookie: retryCookieHeader }) })
        ).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });

        const grantDuringFault = await prisma.rememberedBrowser.findUniqueOrThrow({
          where: { id: grantBefore.id },
        });
        expect(grantDuringFault.revokedAt).toBeNull();
      } finally {
        await db.pool.query(
          `DROP TRIGGER IF EXISTS trg_test_fail_rb_update ON public.remembered_browser`
        );
        await db.pool.query(`DROP FUNCTION IF EXISTS public.test_fail_rb_update()`);
      }

      const retryOut = await postAuth('/api/auth/sign-out', { retryRevocation: true }, retryCookieHeader);
      expect(retryOut.status).toBe(200);
      const retryBody = (await retryOut.json()) as Record<string, unknown>;
      expect(retryBody).toMatchObject({
        success: true,
        serverRevocationConfirmed: true,
        revocationTargetFound: true,
      });
      expect(isCookieCleared(retryOut, SIGNOUT_RETRY_COOKIE_NAME)).toBe(true);

      const grantAfter = await prisma.rememberedBrowser.findUniqueOrThrow({
        where: { id: grantBefore.id },
      });
      expect(grantAfter.revokedAt).not.toBeNull();
      expect(await prisma.session.count({ where: { userId: ownerId } })).toBe(0);

      // Retrying a 2nd time without the cleared retry cookie must return 409 SIGN_OUT_RETRY_TARGET_MISSING
      const secondRetryOut = await postAuth('/api/auth/sign-out', { retryRevocation: true });
      expect(secondRetryOut.status).toBe(409);
      const secondRetryBody = (await secondRetryOut.json()) as Record<string, unknown>;
      expect(secondRetryBody).toMatchObject({
        success: false,
        code: 'SIGN_OUT_RETRY_TARGET_MISSING',
        serverRevocationConfirmed: false,
        revocationTargetFound: false,
        localCookiesCleared: true,
      });
    });

    it('rejects targetless retryRevocation without session/RB/retry cookies as 409 SIGN_OUT_RETRY_TARGET_MISSING (P2-01)', async () => {
      const res = await postAuth('/api/auth/sign-out', { retryRevocation: true });
      expect(res.status).toBe(409);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toMatchObject({
        success: false,
        code: 'SIGN_OUT_RETRY_TARGET_MISSING',
        serverRevocationConfirmed: false,
        revocationTargetFound: false,
        localCookiesCleared: true,
      });
    });

    it('returns 503 SIGN_OUT_REVOCATION_INCOMPLETE with rememberedBrowserRevocation: conflict on duplicate/mixed-scheme RB cookies (P2-02)', async () => {
      const tokA = 'A'.repeat(43);
      const tokB = 'B'.repeat(43);

      // Duplicate HTTP remembered_browser cookies
      const dupRes = await postAuth(
        '/api/auth/sign-out',
        {},
        `${REMEMBERED_BROWSER_COOKIE_HTTP}=${tokA}; ${REMEMBERED_BROWSER_COOKIE_HTTP}=${tokB}`
      );
      expect(dupRes.status).toBe(503);
      const dupBody = (await dupRes.json()) as Record<string, unknown>;
      expect(dupBody).toMatchObject({
        success: false,
        code: 'SIGN_OUT_REVOCATION_INCOMPLETE',
        serverRevocationConfirmed: false,
        localCookiesCleared: true,
        rememberedBrowserRevocation: 'conflict',
      });
      expect(isCookieCleared(dupRes, 'better-auth.session_token')).toBe(true);
      expect(isCookieCleared(dupRes, REMEMBERED_BROWSER_COOKIE_HTTP)).toBe(true);
      expect(isCookieCleared(dupRes, REMEMBERED_BROWSER_COOKIE_HTTPS)).toBe(true);

      // Mixed HTTP + HTTPS remembered_browser cookies
      const mixedRes = await postAuth(
        '/api/auth/sign-out',
        {},
        `${REMEMBERED_BROWSER_COOKIE_HTTP}=${tokA}; ${REMEMBERED_BROWSER_COOKIE_HTTPS}=${tokB}`
      );
      expect(mixedRes.status).toBe(503);
      const mixedBody = (await mixedRes.json()) as Record<string, unknown>;
      expect(mixedBody).toMatchObject({
        success: false,
        code: 'SIGN_OUT_REVOCATION_INCOMPLETE',
        serverRevocationConfirmed: false,
        localCookiesCleared: true,
        rememberedBrowserRevocation: 'conflict',
      });
      expect(isCookieCleared(mixedRes, 'better-auth.session_token')).toBe(true);
      expect(isCookieCleared(mixedRes, REMEMBERED_BROWSER_COOKIE_HTTP)).toBe(true);
      expect(isCookieCleared(mixedRes, REMEMBERED_BROWSER_COOKIE_HTTPS)).toBe(true);
    });
  });
});
