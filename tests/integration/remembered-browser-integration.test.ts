import crypto, { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { base32 } from '@better-auth/utils/base32';
import { createOTP } from '@better-auth/utils/otp';
import { hashPassword, symmetricEncrypt } from 'better-auth/crypto';
import { GET as authRouteGET, POST as authRoutePOST } from '@/app/api/auth/[...all]/route';
import { GET as viewSessionGET } from '@/app/api/auth/view-session/route';
import { getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import { getEnv } from '@/lib/env';
import { getSessionFreshnessInfo, reauthenticateForFreshSession } from '@/modules/identity/passkeys';
import { regenerateRecoveryCodes } from '@/modules/identity/recovery-codes';
import {
  REMEMBERED_BROWSER_COOKIE_HTTP,
  listRememberedBrowsers,
  revokeAllRememberedBrowsers,
  revokeRememberedBrowser,
} from '@/modules/identity/remembered-browsers';
import { requireActor } from '@/modules/identity/require-actor';
import {
  INACTIVITY_TIMEOUT_MS,
  MAX_SESSION_LIFETIME_MS,
  REMEMBERED_BROWSER_LIFETIME_MS,
} from '@/modules/identity/session-limits';
import { revokeOtherSessions, revokeSession } from '@/modules/identity/sessions';
import { AuthorizationError } from '@/modules/identity/types';
import { createDedicatedTestDatabase } from '../helpers/test-db';

const TEST_ORIGIN = 'http://localhost:3190';
const TEST_RP_ID = 'localhost';
const OWNER_EMAIL = 'rb.owner@example.test';
const OWNER_PASSWORD = 'SyntheticRbOwner2026!';
const OWNER_TOTP_SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const OWNER_BACKUP_CODE = 'RBREC-10001';
const OTHER_EMAIL = 'rb.other@example.test';
const OTHER_PASSWORD = 'SyntheticRbOther2026!';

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
      const authData = Buffer.concat([rpIdHash, Buffer.from([flags]), sc, aaguid, cidLen, credentialId, cosePublicKey]);
      const attestationObject = cborEncode(
        new Map<unknown, unknown>([
          ['fmt', 'none'],
          ['attStmt', new Map()],
          ['authData', authData],
        ])
      );
      const clientDataJSON = Buffer.from(
        JSON.stringify({ type: 'webauthn.create', challenge, origin: TEST_ORIGIN, crossOrigin: false }),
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
        JSON.stringify({ type: 'webauthn.get', challenge, origin: TEST_ORIGIN, crossOrigin: false }),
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

function makeSessionCookie(token: string): string {
  const sig = crypto
    .createHmac('sha256', getEnv().BETTER_AUTH_SECRET)
    .update(token)
    .digest('base64');
  return `better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`;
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

describe('Remembered browser & 60m ordinary session lifecycle (PostgreSQL integration)', () => {
  let db: Awaited<ReturnType<typeof createDedicatedTestDatabase>>;
  let ownerId: string;
  let otherId: string;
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
    otherId = randomUUID();
    const ownerHash = await hashPassword(OWNER_PASSWORD);
    const otherHash = await hashPassword(OTHER_PASSWORD);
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
       VALUES ($1, 'مالك التذكّر', $2, true, 'OWNER', true, NOW(), NOW()),
              ($3, 'مستخدم ثانٍ', $4, true, 'MAINTAINER', false, NOW(), NOW())`,
      [ownerId, OWNER_EMAIL, otherId, OTHER_EMAIL]
    );
    await db.pool.query(
      `INSERT INTO "account" (id, "userId", "accountId", "providerId", password, "createdAt", "updatedAt")
       VALUES ($1, $2, $2, 'credential', $3, NOW() - interval '24 hours', NOW() - interval '24 hours'),
              ($4, $5, $5, 'credential', $6, NOW() - interval '24 hours', NOW() - interval '24 hours')`,
      [randomUUID(), ownerId, ownerHash, randomUUID(), otherId, otherHash]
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
    await db.pool.query(`DELETE FROM "remembered_browser_session"`);
    await db.pool.query(`DELETE FROM "remembered_browser"`);
    await db.pool.query(`DELETE FROM "verification"`);
    await db.pool.query(`DELETE FROM "session"`);
    await db.pool.query(`DELETE FROM "passkey"`);
    await db.pool.query(`UPDATE "twoFactor" SET "failedVerificationCount" = 0, "lockedUntil" = NULL`);
    await db.pool.query(`UPDATE "user" SET "credentialVersion" = 1 WHERE id IN ($1, $2)`, [ownerId, otherId]);
    const ownerHash = await hashPassword(OWNER_PASSWORD);
    await db.pool.query(
      `UPDATE "account" SET password = $1, "updatedAt" = NOW() - interval '24 hours' WHERE "userId" = $2 AND "providerId" = 'credential'`,
      [ownerHash, ownerId]
    );
  });

  afterAll(async () => {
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
    rememberBrowserExpiresAt: string | null;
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
    const body = (await totpRes.json()) as { rememberBrowserExpiresAt?: string | null };
    const cookie = mergeCookies(tfCookie, totpRes);
    return {
      cookie,
      rememberedCookie: pickCookie(cookie, REMEMBERED_BROWSER_COOKIE_HTTP),
      rememberBrowserExpiresAt: body.rememberBrowserExpiresAt ?? null,
    };
  }

  async function enrollPasskey(cookie: string, authnr: ReturnType<typeof createSoftwareAuthenticator>) {
    const optRes = await getAuthEndpoint('/api/auth/passkey/generate-register-options?name=RBKey', cookie);
    expect(optRes.status).toBe(200);
    const opt = (await optRes.json()) as { challenge: string };
    const regCookie = mergeCookies(cookie, optRes);
    const verifyRes = await postAuth(
      '/api/auth/passkey/verify-registration',
      { response: authnr.buildRegistrationResponse(opt.challenge), name: 'RBKey' },
      regCookie
    );
    expect(verifyRes.status).toBe(200);
    return String(((await verifyRes.json()) as { id: string }).id);
  }

  async function loginPasskeyUv(
    authnr: ReturnType<typeof createSoftwareAuthenticator>,
    rememberBrowser: boolean,
    hint?: 'hybrid'
  ) {
    const optPath =
      hint === 'hybrid'
        ? '/api/auth/passkey/generate-authenticate-options?hint=hybrid'
        : '/api/auth/passkey/generate-authenticate-options';
    const optRes = await getAuthEndpoint(optPath);
    expect(optRes.status).toBe(200);
    const opt = (await optRes.json()) as { challenge: string; hints?: string[] };
    if (hint === 'hybrid') {
      expect(opt.hints).toEqual(['hybrid']);
    }
    const challCookie = mergeCookies('', optRes);
    const verifyRes = await postAuth(
      '/api/auth/passkey/verify-authentication',
      { response: authnr.buildAuthenticationResponse(opt.challenge, true), rememberBrowser },
      challCookie
    );
    expect(verifyRes.status).toBe(200);
    const body = (await verifyRes.json()) as { authMethod: string; rememberBrowserExpiresAt: string | null };
    const cookie = mergeCookies('', verifyRes);
    return {
      cookie,
      rememberedCookie: pickCookie(cookie, REMEMBERED_BROWSER_COOKIE_HTTP),
      body,
    };
  }

  it('enforces ordinary 60m idle and 12h absolute cap boundaries and prevents view-session from sliding idle', async () => {
    const prisma = getPrismaClient();
    const now = Date.now();

    // 59m50s idle -> active; view-session with touchSession:false must NOT advance updatedAt
    const nearIdleToken = `rb-near-idle-${randomUUID()}`;
    const nearIdleUpdated = new Date(now - (INACTIVITY_TIMEOUT_MS - 10_000));
    const nearIdle = await prisma.session.create({
      data: {
        id: `sess-near-idle-${randomUUID()}`,
        userId: ownerId,
        token: nearIdleToken,
        credentialVersion: 1,
        createdAt: new Date(now - 65 * 60_000),
        updatedAt: nearIdleUpdated,
        expiresAt: new Date(now + 10 * 3_600_000),
      },
    });
    const vsNear = await callViewSession(makeSessionCookie(nearIdleToken));
    expect(vsNear.status).toBe(200);
    const afterCheck = await prisma.session.findUnique({ where: { id: nearIdle.id } });
    expect(afterCheck?.updatedAt.getTime()).toBe(nearIdleUpdated.getTime());

    // 60m05s idle -> evicted with SESSION_INACTIVE
    const pastIdleToken = `rb-past-idle-${randomUUID()}`;
    const pastIdle = await prisma.session.create({
      data: {
        id: `sess-past-idle-${randomUUID()}`,
        userId: ownerId,
        token: pastIdleToken,
        credentialVersion: 1,
        createdAt: new Date(now - 70 * 60_000),
        updatedAt: new Date(now - (INACTIVITY_TIMEOUT_MS + 5_000)),
        expiresAt: new Date(now + 10 * 3_600_000),
      },
    });
    await expect(requireActor({ headers: new Headers({ cookie: makeSessionCookie(pastIdleToken) }) })).rejects.toMatchObject({
      code: 'SESSION_INACTIVE',
    });
    expect(await prisma.session.findUnique({ where: { id: pastIdle.id } })).toBeNull();

    // 11h59m50s age -> active
    const nearCapToken = `rb-near-cap-${randomUUID()}`;
    await prisma.session.create({
      data: {
        id: `sess-near-cap-${randomUUID()}`,
        userId: ownerId,
        token: nearCapToken,
        credentialVersion: 1,
        createdAt: new Date(now - (MAX_SESSION_LIFETIME_MS - 10_000)),
        updatedAt: new Date(now - 60_000),
        expiresAt: new Date(now + 3_600_000),
      },
    });
    expect((await callViewSession(makeSessionCookie(nearCapToken))).status).toBe(200);

    // 12h00m05s age -> evicted with SESSION_EXPIRED
    const pastCapToken = `rb-past-cap-${randomUUID()}`;
    const pastCap = await prisma.session.create({
      data: {
        id: `sess-past-cap-${randomUUID()}`,
        userId: ownerId,
        token: pastCapToken,
        credentialVersion: 1,
        createdAt: new Date(now - (MAX_SESSION_LIFETIME_MS + 5_000)),
        updatedAt: new Date(now - 60_000),
        expiresAt: new Date(now + 3_600_000),
      },
    });
    await expect(requireActor({ headers: new Headers({ cookie: makeSessionCookie(pastCapToken) }) })).rejects.toMatchObject({
      code: 'SESSION_EXPIRED',
    });
    expect(await prisma.session.findUnique({ where: { id: pastCap.id } })).toBeNull();
  });

  it('grants nothing by default or on failed/abandoned login, and issues opt-in grants for password+TOTP and passkey UV (with hybrid hint)', async () => {
    // 1. Default unchecked password+TOTP -> zero grants
    const unchecked = await loginPasswordTotp(false);
    expect(unchecked.rememberedCookie).toBe('');
    expect(unchecked.rememberBrowserExpiresAt).toBeNull();
    expect(await listRememberedBrowsers(ownerId)).toHaveLength(0);

    // 2. Failed login with rememberBrowser=true -> zero grants
    const badPwd = await postAuth('/api/auth/sign-in/email', {
      email: OWNER_EMAIL,
      password: 'WrongPassword!',
      rememberBrowser: true,
    });
    expect(badPwd.status).toBe(401);
    expect(await listRememberedBrowsers(ownerId)).toHaveLength(0);

    // 3. Abandoned MFA challenge with rememberBrowser=true -> zero grants
    const abandoned = await postAuth('/api/auth/sign-in/email', {
      email: OWNER_EMAIL,
      password: OWNER_PASSWORD,
      rememberBrowser: true,
    });
    expect(abandoned.status).toBe(200);
    expect(await listRememberedBrowsers(ownerId)).toHaveLength(0);

    // 4. Opt-in Password+TOTP -> password_totp grant with freshUntil window
    const checkedPwd = await loginPasswordTotp(true);
    expect(checkedPwd.rememberedCookie).toContain(`${REMEMBERED_BROWSER_COOKIE_HTTP}=`);
    expect(checkedPwd.rememberBrowserExpiresAt).toBeTruthy();

    // 5. Opt-in Passkey UV with ?hint=hybrid -> passkey_uv grant
    const authnr = createSoftwareAuthenticator();
    await enrollPasskey(checkedPwd.cookie, authnr);
    const checkedPk = await loginPasskeyUv(authnr, true, 'hybrid');
    expect(checkedPk.body.authMethod).toBe('passkey_uv');
    expect(checkedPk.rememberedCookie).toContain(`${REMEMBERED_BROWSER_COOKIE_HTTP}=`);
    const grants = await listRememberedBrowsers(ownerId);
    expect(grants).toHaveLength(2);
    expect(new Set(grants.map((g) => g.authMethod))).toEqual(new Set(['password_totp', 'passkey_uv']));
  });

  it('silently resumes across 61m idle, 13h overnight, Day 6, and deleted session without extending 168h cap, and rejects at exact 168h', async () => {
    const prisma = getPrismaClient();
    const { cookie, rememberedCookie } = await loginPasswordTotp(true);
    const grantBefore = (await prisma.rememberedBrowser.findFirstOrThrow({ where: { userId: ownerId } }));
    const originalExpiresAt = grantBefore.expiresAt.getTime();

    // 1. 61m idle -> SSR requireActor falls back to rb:grantId, view-session resumes with resumed:true
    await db.pool.query(
      `UPDATE "session" SET "updatedAt" = NOW() - interval '61 minutes' WHERE "userId" = $1`,
      [ownerId]
    );
    const rbActor = await requireActor({ headers: new Headers({ cookie }) });
    expect(rbActor.sessionId).toBe(`rb:${grantBefore.id}`);
    const vsResumed1 = await callViewSession(cookie);
    expect(vsResumed1.status).toBe(200);
    const body1 = (await vsResumed1.json()) as {
      resumed: boolean;
      sessionId: string;
      rememberedBrowserExpiresAt: string;
    };
    expect(body1.resumed).toBe(true);
    expect(new Date(body1.rememberedBrowserExpiresAt).getTime()).toBe(originalExpiresAt);

    // 2. 13h overnight + deleted session -> still resumes from remembered cookie alone, expiresAt unchanged
    await db.pool.query(`DELETE FROM "session" WHERE "userId" = $1`, [ownerId]);
    await db.pool.query(
      `UPDATE "remembered_browser" SET "createdAt" = NOW() - interval '13 hours', "expiresAt" = NOW() + interval '155 hours' WHERE id = $1`,
      [grantBefore.id]
    );
    const day1Grant = await prisma.rememberedBrowser.findUniqueOrThrow({ where: { id: grantBefore.id } });
    const vsDay1 = await callViewSession(rememberedCookie);
    expect(vsDay1.status).toBe(200);
    const bodyDay1 = (await vsDay1.json()) as { resumed: boolean; rememberedBrowserExpiresAt: string };
    expect(bodyDay1.resumed).toBe(true);
    expect(new Date(bodyDay1.rememberedBrowserExpiresAt).getTime()).toBe(day1Grant.expiresAt.getTime());

    // 3. Day 6 (144h elapsed, 24h left) -> still resumes, expiresAt NOT extended
    await db.pool.query(`DELETE FROM "session" WHERE "userId" = $1`, [ownerId]);
    await db.pool.query(
      `UPDATE "remembered_browser" SET "createdAt" = NOW() - interval '144 hours', "expiresAt" = NOW() + interval '24 hours' WHERE id = $1`,
      [grantBefore.id]
    );
    const day6Grant = await prisma.rememberedBrowser.findUniqueOrThrow({ where: { id: grantBefore.id } });
    const vsDay6 = await callViewSession(rememberedCookie);
    expect(vsDay6.status).toBe(200);
    const bodyDay6 = (await vsDay6.json()) as {
      resumed: boolean;
      sessionId: string;
      rememberedBrowserExpiresAt: string;
    };
    expect(bodyDay6.resumed).toBe(true);
    expect(new Date(bodyDay6.rememberedBrowserExpiresAt).getTime()).toBe(day6Grant.expiresAt.getTime());

    // Verify resumed session is bounded and NOT fresh (freshUntil: null)
    const freshness = await getSessionFreshnessInfo(bodyDay6.sessionId, ownerId);
    expect(freshness?.isFresh).toBe(false);
    expect(freshness?.freshUntil).toBeNull();

    // 4. Step-up reauthentication rotates session, re-links to grant, and NEVER extends grant.expiresAt
    const resumedCookie = mergeCookies(rememberedCookie, vsDay6);
    const resumedActor = await requireActor({ headers: new Headers({ cookie: resumedCookie }) });
    const stepUp = await reauthenticateForFreshSession(resumedActor, {
      currentPassword: OWNER_PASSWORD,
      totpCode: await generateTotpCode(OWNER_TOTP_SECRET),
    });
    const afterStepUpGrant = await prisma.rememberedBrowser.findUniqueOrThrow({ where: { id: grantBefore.id } });
    expect(afterStepUpGrant.expiresAt.getTime()).toBe(day6Grant.expiresAt.getTime());
    const stepUpLink = await prisma.rememberedBrowserSession.findUnique({
      where: { sessionId: stepUp.sessionId },
    });
    expect(stepUpLink?.rememberedBrowserId).toBe(grantBefore.id);
    expect(stepUpLink?.freshUntil).not.toBeNull();

    // 5. Cookie loss rule: silently resumed session without remembered cookie fails closed immediately!
    const resumedSessionOnly = pickCookie(resumedCookie, 'better-auth.session_token');
    expect((await callViewSession(resumedSessionOnly)).status).toBe(401);

    // 6. Fixed 168h cap: even with session.expiresAt in the future, elapsed >= 168h rejects immediately!
    await db.pool.query(
      `UPDATE "remembered_browser" SET "createdAt" = NOW() - interval '168 hours', "expiresAt" = NOW() + interval '1 hour' WHERE id = $1`,
      [grantBefore.id]
    );
    await db.pool.query(
      `UPDATE "session" SET "expiresAt" = NOW() + interval '1 hour' WHERE id = $1`,
      [stepUp.sessionId]
    );
    const expiredCapCookie = `${makeSessionCookie(stepUp.sessionToken)}; ${rememberedCookie}`;
    expect((await callViewSession(expiredCapCookie)).status).toBe(401);
  });

  it('enforces complete revocation across sign-out, single/all revoke, password change, recovery codes, passkey delete, session cascade, and cross-account isolation', async () => {
    const prisma = getPrismaClient();

    // 1. Explicit sign-out revokes grant even if ordinary session was already deleted/expired
    const g1 = await loginPasswordTotp(true);
    const outRes = await postAuth('/api/auth/sign-out', {}, g1.rememberedCookie);
    expect(outRes.status).toBe(200);
    expect((await callViewSession(g1.rememberedCookie)).status).toBe(401);
    expect(await listRememberedBrowsers(ownerId)).toHaveLength(0);

    // 2. Single revoke + cross-account isolation
    const g2a = await loginPasswordTotp(true);
    const g2b = await loginPasswordTotp(true);
    const list2 = await listRememberedBrowsers(ownerId);
    expect(list2).toHaveLength(2);
    const otherActor = {
      id: otherId,
      name: 'مستخدم ثانٍ',
      email: OTHER_EMAIL,
      role: 'MAINTAINER' as const,
      sessionId: 'other-sess',
      twoFactorVerified: false,
    };
    await expect(revokeRememberedBrowser(list2[0].id, otherActor)).rejects.toBeInstanceOf(
      AuthorizationError
    );
    expect(await listRememberedBrowsers(otherId)).toHaveLength(0);

    const ownerActor = await requireActor({ headers: new Headers({ cookie: g2a.cookie }) });
    const revOne = await revokeRememberedBrowser(list2[0].id, ownerActor);
    expect(revOne.revoked).toBe(true);
    expect(await listRememberedBrowsers(ownerId)).toHaveLength(1);

    // 3. revokeAllRememberedBrowsers revokes remaining and deletes dependent sessions
    const revAll = await revokeAllRememberedBrowsers(ownerActor);
    expect(revAll.count).toBe(1);
    expect((await callViewSession(g2a.cookie)).status).toBe(401);
    expect((await callViewSession(g2b.cookie)).status).toBe(401);

    // 4. change-password revokes all grants
    const g3 = await loginPasswordTotp(true);
    const cpRes = await postAuth(
      '/api/auth/change-password',
      { currentPassword: OWNER_PASSWORD, newPassword: 'SyntheticRbOwnerRotated2026!' },
      g3.cookie
    );
    expect(cpRes.status).toBe(200);
    expect((await callViewSession(g3.rememberedCookie)).status).toBe(401);
    expect(await listRememberedBrowsers(ownerId)).toHaveLength(0);

    // Reset password/version for subsequent assertions
    const origHash = await hashPassword(OWNER_PASSWORD);
    await db.pool.query(
      `UPDATE "account" SET password = $1, "updatedAt" = NOW() - interval '24 hours' WHERE "userId" = $2 AND "providerId" = 'credential'`,
      [origHash, ownerId]
    );
    await db.pool.query(`UPDATE "user" SET "credentialVersion" = 1 WHERE id = $1`, [ownerId]);

    // 5. regenerateRecoveryCodes revokes all grants while keeping current session unlinked
    const g4 = await loginPasswordTotp(true);
    const actor4 = await requireActor({ headers: new Headers({ cookie: g4.cookie }) });
    const newCodes = await regenerateRecoveryCodes(actor4, OWNER_PASSWORD);
    expect(newCodes).toHaveLength(10);
    expect(await listRememberedBrowsers(ownerId)).toHaveLength(0);
    expect((await callViewSession(g4.rememberedCookie)).status).toBe(401);
    // Current session survives as an ordinary session
    expect((await callViewSession(pickCookie(g4.cookie, 'better-auth.session_token'))).status).toBe(200);

    // 6. delete-passkey revokes all grants while keeping current fresh session
    const authnr = createSoftwareAuthenticator();
    const pkId = await enrollPasskey(g4.cookie, authnr);
    const g5 = await loginPasswordTotp(true);
    const delRes = await postAuth('/api/auth/passkey/delete-passkey', { id: pkId }, g5.cookie);
    expect(delRes.status).toBe(200);
    expect(await listRememberedBrowsers(ownerId)).toHaveLength(0);
    expect((await callViewSession(g5.rememberedCookie)).status).toBe(401);
    expect((await callViewSession(pickCookie(g5.cookie, 'better-auth.session_token'))).status).toBe(200);

    // 7. revokeSession cascades to linked grant; revokeOtherSessions revokes other grants but keeps current
    const g6a = await loginPasswordTotp(true);
    const g6b = await loginPasswordTotp(true);
    const actor6a = await requireActor({ headers: new Headers({ cookie: g6a.cookie }) });
    const actor6b = await requireActor({ headers: new Headers({ cookie: g6b.cookie }) });
    await revokeSession(actor6b.sessionId, actor6a);
    expect((await callViewSession(g6b.rememberedCookie)).status).toBe(401);
    expect((await callViewSession(g6a.rememberedCookie)).status).toBe(200);

    const g6c = await loginPasswordTotp(true);
    await revokeOtherSessions(actor6a);
    expect((await callViewSession(g6c.rememberedCookie)).status).toBe(401);
    expect((await callViewSession(g6a.rememberedCookie)).status).toBe(200);

    // Ensure remembered-browser expiry is never mutated past createdAt + REMEMBERED_BROWSER_LIFETIME_MS
    const remaining = await prisma.rememberedBrowser.findMany({ where: { userId: ownerId, revokedAt: null } });
    expect(remaining).toHaveLength(1);
    expect(remaining[0].expiresAt.getTime() - remaining[0].createdAt.getTime()).toBe(REMEMBERED_BROWSER_LIFETIME_MS);
  });
});