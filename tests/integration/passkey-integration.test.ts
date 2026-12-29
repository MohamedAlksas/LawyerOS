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
import { requireActor } from '@/modules/identity/require-actor';
import { revokeSession } from '@/modules/identity/sessions';
import { createDedicatedTestDatabase } from '../helpers/test-db';

const TEST_ORIGIN = 'http://localhost:3190';
const TEST_RP_ID = 'localhost';
const OWNER_EMAIL = 'passkey.owner@example.test';
const OWNER_PASSWORD = 'SyntheticPasskeyOwner2026!';
const OWNER_TOTP_SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const OWNER_BACKUP_CODE = 'REC01-PK001';
const OTHER_EMAIL = 'passkey.other@example.test';
const OTHER_PASSWORD = 'SyntheticPasskeyOther2026!';

// Minimal deterministic CBOR encoder supporting unsigned/negative ints, bytes, text, and maps.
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
    if (val >= 0) return cborHead(0, val);
    return cborHead(1, -1 - val);
  }
  if (Buffer.isBuffer(val)) {
    return Buffer.concat([cborHead(2, val.length), val]);
  }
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

interface SoftwareAuthenticator {
  credentialId: Buffer;
  credentialIdB64Url: string;
  privateKey: crypto.KeyObject;
  cosePublicKey: Buffer;
  signCount: number;
  buildRegistrationResponse(opts: {
    challenge: string;
    origin?: string;
    rpId?: string;
    userVerified?: boolean;
    backedUp?: boolean;
  }): Record<string, unknown>;
  buildAuthenticationResponse(opts: {
    challenge: string;
    origin?: string;
    rpId?: string;
    userVerified?: boolean;
    incrementCounter?: boolean;
  }): Record<string, unknown>;
}

function createSoftwareAuthenticator(): SoftwareAuthenticator {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' }) as { x: string; y: string };
  const xBytes = Buffer.from(jwk.x, 'base64url');
  const yBytes = Buffer.from(jwk.y, 'base64url');
  const coseMap = new Map<unknown, unknown>([
    [1, 2], // kty: EC2
    [3, -7], // alg: ES256
    [-1, 1], // crv: P-256
    [-2, xBytes],
    [-3, yBytes],
  ]);
  const cosePublicKey = cborEncode(coseMap);
  const credentialId = randomBytes(32);
  const credentialIdB64Url = credentialId.toString('base64url');
  const aaguid = Buffer.alloc(16, 0);

  const auth: SoftwareAuthenticator = {
    credentialId,
    credentialIdB64Url,
    privateKey,
    cosePublicKey,
    signCount: 0,
    buildRegistrationResponse({
      challenge,
      origin = TEST_ORIGIN,
      rpId = TEST_RP_ID,
      userVerified = true,
      backedUp = true,
    }) {
      const rpIdHash = createHash('sha256').update(rpId).digest();
      let flags = 0x01 | 0x40; // UP | AT
      if (userVerified) flags |= 0x04; // UV
      if (backedUp) flags |= 0x08 | 0x10; // BE | BS
      const signCountBuf = Buffer.alloc(4);
      signCountBuf.writeUInt32BE(0, 0);
      const credIdLenBuf = Buffer.alloc(2);
      credIdLenBuf.writeUInt16BE(credentialId.length, 0);
      const authData = Buffer.concat([
        rpIdHash,
        Buffer.from([flags]),
        signCountBuf,
        aaguid,
        credIdLenBuf,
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
          origin,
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
    buildAuthenticationResponse({
      challenge,
      origin = TEST_ORIGIN,
      rpId = TEST_RP_ID,
      userVerified = true,
      incrementCounter = true,
    }) {
      if (incrementCounter) auth.signCount += 1;
      const rpIdHash = createHash('sha256').update(rpId).digest();
      let flags = 0x01; // UP
      if (userVerified) flags |= 0x04; // UV
      const signCountBuf = Buffer.alloc(4);
      signCountBuf.writeUInt32BE(auth.signCount, 0);
      const authData = Buffer.concat([rpIdHash, Buffer.from([flags]), signCountBuf]);
      const clientDataJSON = Buffer.from(
        JSON.stringify({
          type: 'webauthn.get',
          challenge,
          origin,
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
  return auth;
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

function makeCookieHeader(name: string, value: string): string {
  const sig = crypto
    .createHmac('sha256', getEnv().BETTER_AUTH_SECRET)
    .update(value)
    .digest('base64');
  return `${name}=${encodeURIComponent(`${value}.${sig}`)}`;
}

async function generateTotpCode(secret: string): Promise<string> {
  const secretBytes = base32.decode(secret.toUpperCase());
  return createOTP(secretBytes, { period: 30, digits: 6 }).totp();
}

async function applyMigrationsThrough(pool: import('pg').Pool, maxMigrationName?: string) {
  const migrationsDir = path.resolve(process.cwd(), 'prisma/migrations');
  const names = fs
    .readdirSync(migrationsDir)
    .filter((n) => fs.existsSync(path.join(migrationsDir, n, 'migration.sql')))
    .sort();
  const client = await pool.connect();
  try {
    for (const name of names) {
      if (maxMigrationName && name > maxMigrationName) continue;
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

async function postAuth(
  pathname: string,
  body: unknown,
  opts: { cookie?: string; origin?: string; host?: string; xForwardedFor?: string } = {}
) {
  const origin = opts.origin ?? TEST_ORIGIN;
  const host = opts.host ?? new URL(TEST_ORIGIN).host;
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    origin,
    host,
  };
  if (opts.cookie) headers.cookie = opts.cookie;
  if (opts.xForwardedFor) headers['x-forwarded-for'] = opts.xForwardedFor;
  return authRoutePOST(
    new NextRequest(`${TEST_ORIGIN}${pathname}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    })
  );
}

async function getAuthEndpoint(
  pathname: string,
  opts: { cookie?: string; origin?: string; host?: string } = {}
) {
  const headers: Record<string, string> = {
    host: opts.host ?? new URL(TEST_ORIGIN).host,
  };
  if (opts.origin) headers.origin = opts.origin;
  if (opts.cookie) headers.cookie = opts.cookie;
  return authRouteGET(
    new NextRequest(`${TEST_ORIGIN}${pathname}`, {
      method: 'GET',
      headers,
    })
  );
}

describe('Passkey (WebAuthn) integration & mandatory MFA preservation', () => {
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
    // Apply all baseline migrations (through 20261222000000_t19_restore_stage_metrics)
    await applyMigrationsThrough(db.pool, '20261222000000_t19_restore_stage_metrics');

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
       VALUES ($1, 'مالك اختبار', $2, true, 'OWNER', true, NOW(), NOW()),
              ($3, 'مستخدم آخر', $4, true, 'MAINTAINER', false, NOW(), NOW())`,
      [ownerId, OWNER_EMAIL, otherId, OTHER_EMAIL]
    );
    await db.pool.query(
      `INSERT INTO "account" (id, "userId", "accountId", "providerId", password, "createdAt", "updatedAt")
       VALUES ($1, $2, $2, 'credential', $3, NOW() - interval '2 hours', NOW() - interval '2 hours'),
              ($4, $5, $5, 'credential', $6, NOW() - interval '2 hours', NOW() - interval '2 hours')`,
      [randomUUID(), ownerId, ownerHash, randomUUID(), otherId, otherHash]
    );
    await db.pool.query(
      `INSERT INTO "twoFactor" (id, "userId", secret, "backupCodes", verified)
       VALUES ($1, $2, $3, $4, true)`,
      [randomUUID(), ownerId, encryptedSecret, encryptedBackupCodes]
    );

    // Upgrade baseline DB containing synthetic existing accounts using our additive Passkey & Remembered Browser migrations
    const passkeySql = fs.readFileSync(
      path.resolve(process.cwd(), 'prisma/migrations/20261227000000_add_passkey/migration.sql'),
      'utf8'
    );
    await db.pool.query(passkeySql);
    const rememberedBrowserSql = fs.readFileSync(
      path.resolve(process.cwd(), 'prisma/migrations/20261229000000_add_remembered_browser/migration.sql'),
      'utf8'
    );
    await db.pool.query(rememberedBrowserSql);

    // Confirm existing accounts remain intact after additive migration
    const countRes = await db.pool.query(`SELECT count(*)::int AS n FROM "user"`);
    expect(countRes.rows[0].n).toBe(2);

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

  async function signInOwnerWithPasswordAndTotp(): Promise<string> {
    const loginRes = await postAuth('/api/auth/sign-in/email', {
      email: OWNER_EMAIL,
      password: OWNER_PASSWORD,
    });
    expect(loginRes.status).toBe(200);
    const loginData = (await loginRes.json()) as { twoFactorRedirect?: boolean };
    expect(loginData.twoFactorRedirect).toBe(true);
    let cookie = mergeCookies('', loginRes);
    const totpCode = await generateTotpCode(OWNER_TOTP_SECRET);
    const verifyRes = await postAuth(
      '/api/auth/two-factor/verify-totp',
      { code: totpCode },
      { cookie }
    );
    expect(verifyRes.status).toBe(200);
    cookie = mergeCookies(cookie, verifyRes);
    return cookie;
  }

  async function createFreshSessionCookieForUser(userId: string, ageMinutes = 0): Promise<{ cookie: string; sessionId: string }> {
    const token = randomBytes(32).toString('base64url');
    const sessionId = randomUUID();
    await db.pool.query(
      `INSERT INTO "session" (id, token, "userId", "createdAt", "updatedAt", "expiresAt")
       VALUES ($1, $2, $3, NOW() - ($4 * interval '1 minute'), NOW(), NOW() + interval '12 hours')`,
      [sessionId, token, userId, ageMinutes]
    );
    return { cookie: makeCookieHeader('better-auth.session_token', token), sessionId };
  }

  async function enrollPasskey(cookie: string, authenticator: SoftwareAuthenticator, name: string) {
    const optRes = await getAuthEndpoint(
      `/api/auth/passkey/generate-register-options?name=${encodeURIComponent(name)}`,
      { cookie }
    );
    expect(optRes.status).toBe(200);
    const optData = (await optRes.json()) as { challenge: string; rp: { id: string } };
    expect(optData.rp.id).toBe(TEST_RP_ID);
    const regCookie = mergeCookies(cookie, optRes);
    const attestation = authenticator.buildRegistrationResponse({ challenge: optData.challenge });
    const verifyRes = await postAuth(
      '/api/auth/passkey/verify-registration',
      { response: attestation, name },
      { cookie: regCookie }
    );
    expect(verifyRes.status).toBe(200);
    const body = (await verifyRes.json()) as Record<string, unknown>;
    expect(body.publicKey).toBeUndefined();
    expect(body.credentialID).toBeUndefined();
    return { id: String(body.id), regCookie, challenge: optData.challenge, attestation };
  }

  it('migrates baseline database cleanly and preserves password + TOTP & backup-code sign-in', async () => {
    const ownerCookie = await signInOwnerWithPasswordAndTotp();
    const vsRes = await viewSessionGET(
      new Request(`${TEST_ORIGIN}/api/auth/view-session`, {
        headers: { cookie: ownerCookie, host: 'localhost:3190' },
      })
    );
    expect(vsRes.status).toBe(200);
    const vs = (await vsRes.json()) as { actorId: string; role: string };
    expect(vs.actorId).toBe(ownerId);
    expect(vs.role).toBe('OWNER');

    // Backup recovery code flow also remains intact
    const loginRes = await postAuth('/api/auth/sign-in/email', {
      email: OWNER_EMAIL,
      password: OWNER_PASSWORD,
    });
    expect(loginRes.status).toBe(200);
    const tfCookie = mergeCookies('', loginRes);
    const backupRes = await postAuth(
      '/api/auth/two-factor/verify-backup-code',
      { code: OWNER_BACKUP_CODE },
      { cookie: tfCookie }
    );
    expect(backupRes.status).toBe(200);
  });

  it('enforces fresh session before enrollment/removal and validates password+TOTP step-up', async () => {
    const { cookie: staleCookie, sessionId } = await createFreshSessionCookieForUser(ownerId, 15);

    const optRes = await getAuthEndpoint('/api/auth/passkey/generate-register-options', {
      cookie: staleCookie,
    });
    expect(optRes.status).toBe(403);
    expect(((await optRes.json()) as { code: string }).code).toBe('SESSION_NOT_FRESH');

    // Reject missing/wrong TOTP and wrong password on step-up
    const badPwd = await postAuth(
      '/api/auth/passkey/reauthenticate',
      { currentPassword: 'WrongPassword!', totpCode: await generateTotpCode(OWNER_TOTP_SECRET) },
      { cookie: staleCookie }
    );
    expect(badPwd.status).toBe(400);

    const missingTotp = await postAuth(
      '/api/auth/passkey/reauthenticate',
      { currentPassword: OWNER_PASSWORD },
      { cookie: staleCookie }
    );
    expect(missingTotp.status).toBe(400);

    // Valid password + TOTP refreshes session and rotates old session row
    const okReauth = await postAuth(
      '/api/auth/passkey/reauthenticate',
      { currentPassword: OWNER_PASSWORD, totpCode: await generateTotpCode(OWNER_TOTP_SECRET) },
      { cookie: staleCookie }
    );
    expect(okReauth.status).toBe(200);
    const freshCookie = mergeCookies(staleCookie, okReauth);
    const oldSessionGone = await getPrismaClient().session.findUnique({ where: { id: sessionId } });
    expect(oldSessionGone).toBeNull();

    const authnr = createSoftwareAuthenticator();
    const enrolled = await enrollPasskey(freshCookie, authnr, 'هاتف المكتب');
    expect(enrolled.id).toBeTruthy();

    // Verify list hides publicKey / credentialID
    const listRes = await getAuthEndpoint('/api/auth/passkey/list-user-passkeys', {
      cookie: freshCookie,
    });
    expect(listRes.status).toBe(200);
    const list = (await listRes.json()) as Array<Record<string, unknown>>;
    expect(list).toHaveLength(1);
    expect(list[0].name).toBe('هاتف المكتب');
    expect(list[0].publicKey).toBeUndefined();
    expect(list[0].credentialID).toBeUndefined();

    // Verify audit event contains no credential material
    const audit = await db.pool.query(
      `SELECT "changedFields" FROM audit_event WHERE action = 'REGISTER_PASSKEY' ORDER BY "createdAt" DESC LIMIT 1`
    );
    const auditText = JSON.stringify(audit.rows[0]?.changedFields ?? {});
    expect(auditText).not.toContain(authnr.credentialIdB64Url);
    expect(auditText).not.toContain(enrolled.challenge);
  });

  it('rejects registration with createSession=true, UV=0, wrong origin, wrong rpId, or replayed/expired challenge', async () => {
    const ownerCookie = await signInOwnerWithPasswordAndTotp();
    const authnr = createSoftwareAuthenticator();

    const optRes = await getAuthEndpoint('/api/auth/passkey/generate-register-options', {
      cookie: ownerCookie,
    });
    const opt = (await optRes.json()) as { challenge: string };
    const regCookie = mergeCookies(ownerCookie, optRes);

    // createSession=true forbidden
    const csRes = await postAuth(
      '/api/auth/passkey/verify-registration',
      { response: authnr.buildRegistrationResponse({ challenge: opt.challenge }), createSession: true },
      { cookie: regCookie }
    );
    expect(csRes.status).toBe(400);

    // UV=0 rejected
    const uv0Res = await postAuth(
      '/api/auth/passkey/verify-registration',
      { response: authnr.buildRegistrationResponse({ challenge: opt.challenge, userVerified: false }) },
      { cookie: regCookie }
    );
    expect(uv0Res.status).toBe(400);

    // Challenge was consumed by UV=0 attempt -> replay fails
    const replayRes = await postAuth(
      '/api/auth/passkey/verify-registration',
      { response: authnr.buildRegistrationResponse({ challenge: opt.challenge }) },
      { cookie: regCookie }
    );
    expect(replayRes.status).toBe(400);

    // Wrong Origin header rejected 403
    const badOriginRes = await postAuth(
      '/api/auth/passkey/verify-registration',
      { response: authnr.buildRegistrationResponse({ challenge: 'unused' }) },
      { cookie: regCookie, origin: 'https://evil.example.com' }
    );
    expect(badOriginRes.status).toBe(403);

    // Wrong clientDataJSON origin rejected
    const optRes2 = await getAuthEndpoint('/api/auth/passkey/generate-register-options', {
      cookie: ownerCookie,
    });
    const opt2 = (await optRes2.json()) as { challenge: string };
    const regCookie2 = mergeCookies(ownerCookie, optRes2);
    const badClientOriginRes = await postAuth(
      '/api/auth/passkey/verify-registration',
      { response: authnr.buildRegistrationResponse({ challenge: opt2.challenge, origin: 'https://evil.example.com' }) },
      { cookie: regCookie2 }
    );
    expect(badClientOriginRes.status).toBe(400);

    // Wrong rpIdHash rejected
    const optRes3 = await getAuthEndpoint('/api/auth/passkey/generate-register-options', {
      cookie: ownerCookie,
    });
    const opt3 = (await optRes3.json()) as { challenge: string };
    const regCookie3 = mergeCookies(ownerCookie, optRes3);
    const badRpRes = await postAuth(
      '/api/auth/passkey/verify-registration',
      { response: authnr.buildRegistrationResponse({ challenge: opt3.challenge, rpId: 'evil.example.com' }) },
      { cookie: regCookie3 }
    );
    expect(badRpRes.status).toBe(400);

    // Expired challenge rejected
    const optRes4 = await getAuthEndpoint('/api/auth/passkey/generate-register-options', {
      cookie: ownerCookie,
    });
    const opt4 = (await optRes4.json()) as { challenge: string };
    const regCookie4 = mergeCookies(ownerCookie, optRes4);
    await db.pool.query(
      `UPDATE "verification" SET "expiresAt" = NOW() - interval '1 minute' WHERE "identifier" NOT LIKE 'strong-auth-proof:%'`
    );
    const expRes = await postAuth(
      '/api/auth/passkey/verify-registration',
      { response: authnr.buildRegistrationResponse({ challenge: opt4.challenge }) },
      { cookie: regCookie4 }
    );
    expect(expRes.status).toBe(400);
  });

  it('issues a direct non-fresh session on OWNER UV=1 passkey sign-in without a second TOTP prompt', async () => {
    const ownerCookie = await signInOwnerWithPasswordAndTotp();
    const authnr = createSoftwareAuthenticator();
    await enrollPasskey(ownerCookie, authnr, 'جهاز المالك');
    // Delete all existing sessions so we can assert exactly one direct session is issued
    await db.pool.query(`DELETE FROM "session"`);

    const optRes = await getAuthEndpoint('/api/auth/passkey/generate-authenticate-options');
    expect(optRes.status).toBe(200);
    const opt = (await optRes.json()) as { challenge: string; userVerification: string; rpId: string };
    expect(opt.userVerification).toBe('required');
    expect(opt.rpId).toBe(TEST_RP_ID);
    const challCookie = mergeCookies('', optRes);

    const assertion = authnr.buildAuthenticationResponse({ challenge: opt.challenge, userVerified: true });
    const verifyRes = await postAuth(
      '/api/auth/passkey/verify-authentication',
      { response: assertion },
      { cookie: challCookie }
    );
    expect(verifyRes.status).toBe(200);
    const verifyBody = (await verifyRes.json()) as {
      twoFactorRedirect?: boolean;
      authMethod?: string;
      rememberBrowserExpiresAt?: string | null;
    };
    expect(verifyBody.twoFactorRedirect).not.toBe(true);
    expect(verifyBody.authMethod).toBe('passkey_uv');
    expect(verifyBody.rememberBrowserExpiresAt).toBeNull();

    // Assert active session_token Set-Cookie and exactly one session in PostgreSQL
    const setCookies = verifyRes.headers.getSetCookie?.() || [];
    const activeSessionCookie = setCookies.find(
      (c) => c.startsWith('better-auth.session_token=') && !/max-age=0/i.test(c)
    );
    expect(activeSessionCookie).toBeDefined();
    const dbSessionCount = (await db.pool.query(`SELECT count(*)::int AS n FROM "session"`)).rows[0].n;
    expect(dbSessionCount).toBe(1);

    // Direct requests with UV=1 passkey session succeed
    const fullCookie = mergeCookies('', verifyRes);
    const vsOk = await viewSessionGET(
      new Request(`${TEST_ORIGIN}/api/auth/view-session`, {
        headers: { cookie: fullCookie, host: 'localhost:3190' },
      })
    );
    expect(vsOk.status).toBe(200);
    expect(((await vsOk.json()) as { actorId: string }).actorId).toBe(ownerId);

    const actor = await requireActor({ headers: new Headers({ cookie: fullCookie }) });
    expect(actor.id).toBe(ownerId);

    // Passkey-only session is NOT fresh for enrollment/deletion until Password+TOTP step-up
    const staleRegOpt = await getAuthEndpoint('/api/auth/passkey/generate-register-options', {
      cookie: fullCookie,
    });
    expect(staleRegOpt.status).toBe(403);
    expect(((await staleRegOpt.json()) as { code: string }).code).toBe('SESSION_NOT_FRESH');

    const pkRow = (await db.pool.query(`SELECT id FROM "passkey" WHERE "userId" = $1 LIMIT 1`, [ownerId]))
      .rows[0] as { id: string };
    const staleDel = await postAuth(
      '/api/auth/passkey/delete-passkey',
      { id: pkRow.id },
      { cookie: fullCookie }
    );
    expect(staleDel.status).toBe(403);
    expect(((await staleDel.json()) as { code: string }).code).toBe('SESSION_NOT_FRESH');

    // Step-up reauth with Password + TOTP makes the session fresh
    const stepUpRes = await postAuth(
      '/api/auth/passkey/reauthenticate',
      { currentPassword: OWNER_PASSWORD, totpCode: await generateTotpCode(OWNER_TOTP_SECRET) },
      { cookie: fullCookie }
    );
    expect(stepUpRes.status).toBe(200);
    const freshCookie = mergeCookies(fullCookie, stepUpRes);
    const freshRegOpt = await getAuthEndpoint('/api/auth/passkey/generate-register-options', {
      cookie: freshCookie,
    });
    expect(freshRegOpt.status).toBe(200);
  });

  it('rejects bad origin, bad rpIdHash, UV=0, replayed/expired challenge, and unknown credential on authentication', async () => {
    const ownerCookie = await signInOwnerWithPasswordAndTotp();
    const authnr = createSoftwareAuthenticator();
    await enrollPasskey(ownerCookie, authnr, 'هاتف رئيسي');

    // Unknown credential (account with no registered passkey)
    const unknownAuthnr = createSoftwareAuthenticator();
    const uOpt = await getAuthEndpoint('/api/auth/passkey/generate-authenticate-options');
    const uData = (await uOpt.json()) as { challenge: string };
    const uRes = await postAuth(
      '/api/auth/passkey/verify-authentication',
      { response: unknownAuthnr.buildAuthenticationResponse({ challenge: uData.challenge }) },
      { cookie: mergeCookies('', uOpt) }
    );
    expect(uRes.status).toBe(401);

    // Wrong Origin header
    const badHeaderRes = await postAuth(
      '/api/auth/passkey/verify-authentication',
      { response: authnr.buildAuthenticationResponse({ challenge: 'x' }) },
      { origin: 'https://evil.example.com' }
    );
    expect(badHeaderRes.status).toBe(403);

    // Wrong clientDataJSON origin (rejected 403 by server-side assertion check)
    const o1 = await getAuthEndpoint('/api/auth/passkey/generate-authenticate-options');
    const d1 = (await o1.json()) as { challenge: string };
    const r1 = await postAuth(
      '/api/auth/passkey/verify-authentication',
      { response: authnr.buildAuthenticationResponse({ challenge: d1.challenge, origin: 'https://evil.example.com' }) },
      { cookie: mergeCookies('', o1) }
    );
    expect(r1.status).toBe(403);

    // Wrong rpIdHash
    const o2 = await getAuthEndpoint('/api/auth/passkey/generate-authenticate-options');
    const d2 = (await o2.json()) as { challenge: string };
    const r2 = await postAuth(
      '/api/auth/passkey/verify-authentication',
      { response: authnr.buildAuthenticationResponse({ challenge: d2.challenge, rpId: 'evil.example.com' }) },
      { cookie: mergeCookies('', o2) }
    );
    expect([400, 401]).toContain(r2.status);

    // UV=0 rejected with 401 PASSKEY_UV_REQUIRED and zero sessions
    const o3 = await getAuthEndpoint('/api/auth/passkey/generate-authenticate-options');
    const d3 = (await o3.json()) as { challenge: string };
    const r3 = await postAuth(
      '/api/auth/passkey/verify-authentication',
      { response: authnr.buildAuthenticationResponse({ challenge: d3.challenge, userVerified: false }) },
      { cookie: mergeCookies('', o3) }
    );
    expect(r3.status).toBe(401);
    expect(((await r3.json()) as { code?: string }).code).toBe('PASSKEY_UV_REQUIRED');

    // Replayed challenge rejected (or fails UV check before consuming; consume fresh challenge for replay check)
    const replayR3 = await postAuth(
      '/api/auth/passkey/verify-authentication',
      { response: authnr.buildAuthenticationResponse({ challenge: d3.challenge }) },
      { cookie: mergeCookies('', o3) }
    );
    expect([200, 400]).toContain(replayR3.status);
    if (replayR3.status === 200) {
      // If UV=0 returned early before consuming challenge, replaying the valid assertion a second time MUST fail
      const replayAgain = await postAuth(
        '/api/auth/passkey/verify-authentication',
        { response: authnr.buildAuthenticationResponse({ challenge: d3.challenge }) },
        { cookie: mergeCookies('', o3) }
      );
      expect(replayAgain.status).toBe(400);
    }

    // Expired challenge rejected
    const o4 = await getAuthEndpoint('/api/auth/passkey/generate-authenticate-options');
    const d4 = (await o4.json()) as { challenge: string };
    await db.pool.query(
      `UPDATE "verification" SET "expiresAt" = NOW() - interval '1 minute' WHERE "identifier" NOT LIKE 'strong-auth-proof:%'`
    );
    const r4 = await postAuth(
      '/api/auth/passkey/verify-authentication',
      { response: authnr.buildAuthenticationResponse({ challenge: d4.challenge }) },
      { cookie: mergeCookies('', o4) }
    );
    expect(r4.status).toBe(400);
  });

  it('prevents cross-account rename/delete, requires fresh session to delete, rejects deleted passkey, and recovers via password+TOTP', async () => {
    const ownerCookie = await signInOwnerWithPasswordAndTotp();
    const authnr = createSoftwareAuthenticator();
    const enrolled = await enrollPasskey(ownerCookie, authnr, 'جهاز المالك');

    const { cookie: otherCookie } = await createFreshSessionCookieForUser(otherId, 0);

    // Cross-account rename & delete denied
    const crossRename = await postAuth(
      '/api/auth/passkey/update-passkey',
      { id: enrolled.id, name: 'تم التعديل' },
      { cookie: otherCookie }
    );
    expect(crossRename.status).toBe(403);

    const crossDelete = await postAuth(
      '/api/auth/passkey/delete-passkey',
      { id: enrolled.id },
      { cookie: otherCookie }
    );
    expect(crossDelete.status).toBe(403);

    // Stale owner session cannot delete
    const { cookie: staleOwnerCookie } = await createFreshSessionCookieForUser(ownerId, 15);
    const staleDel = await postAuth(
      '/api/auth/passkey/delete-passkey',
      { id: enrolled.id },
      { cookie: staleOwnerCookie }
    );
    expect(staleDel.status).toBe(403);
    expect(((await staleDel.json()) as { code: string }).code).toBe('SESSION_NOT_FRESH');

    // Fresh owner session renames then deletes
    const renameOk = await postAuth(
      '/api/auth/passkey/update-passkey',
      { id: enrolled.id, name: 'هاتف المكتب الجديد' },
      { cookie: ownerCookie }
    );
    expect(renameOk.status).toBe(200);
    expect(((await renameOk.json()) as { passkey?: { publicKey?: unknown } }).passkey?.publicKey).toBeUndefined();

    const delOk = await postAuth(
      '/api/auth/passkey/delete-passkey',
      { id: enrolled.id },
      { cookie: ownerCookie }
    );
    expect(delOk.status).toBe(200);

    // Deleted credential rejected on subsequent sign-in
    const o = await getAuthEndpoint('/api/auth/passkey/generate-authenticate-options');
    const d = (await o.json()) as { challenge: string };
    const afterDel = await postAuth(
      '/api/auth/passkey/verify-authentication',
      { response: authnr.buildAuthenticationResponse({ challenge: d.challenge }) },
      { cookie: mergeCookies('', o) }
    );
    expect(afterDel.status).toBe(401);

    // Recovery through existing password + TOTP succeeds
    const recoveredCookie = await signInOwnerWithPasswordAndTotp();
    const vs = await viewSessionGET(
      new Request(`${TEST_ORIGIN}/api/auth/view-session`, {
        headers: { cookie: recoveredCookie, host: 'localhost:3190' },
      })
    );
    expect(vs.status).toBe(200);
  });

  it('completes password MFA recovery with single-use backup code, revokes remembered browsers, and rejects reuse', async () => {
    const ownerCookie = await signInOwnerWithPasswordAndTotp();
    const authnr = createSoftwareAuthenticator();
    await enrollPasskey(ownerCookie, authnr, 'مفتاح استرداد');

    // Issue a remembered browser grant via UV=1 passkey login
    const pkOpt = await getAuthEndpoint('/api/auth/passkey/generate-authenticate-options');
    const pkData = (await pkOpt.json()) as { challenge: string };
    const pkVerify = await postAuth(
      '/api/auth/passkey/verify-authentication',
      {
        response: authnr.buildAuthenticationResponse({ challenge: pkData.challenge, userVerified: true }),
        rememberBrowser: true,
      },
      { cookie: mergeCookies('', pkOpt) }
    );
    expect(pkVerify.status).toBe(200);
    const rbCookie = mergeCookies('', pkVerify);
    expect(
      (await db.pool.query(`SELECT count(*)::int AS n FROM "remembered_browser" WHERE "userId" = $1 AND "revokedAt" IS NULL`, [ownerId])).rows[0].n
    ).toBe(1);

    await db.pool.query(`DELETE FROM "session"`);

    const envSecret = getEnv().BETTER_AUTH_SECRET;
    const singleUseCode = 'PKREC-12345';
    const backupCodesBackup = (
      await db.pool.query(`SELECT "backupCodes" FROM "twoFactor" WHERE "userId" = $1`, [ownerId])
    ).rows[0].backupCodes as string;
    const encryptedCodes = await symmetricEncrypt({
      key: envSecret,
      data: JSON.stringify([singleUseCode]),
    });
    await db.pool.query(`UPDATE "twoFactor" SET "backupCodes" = $1 WHERE "userId" = $2`, [
      encryptedCodes,
      ownerId,
    ]);

    try {
      // Password sign-in -> mandatory MFA -> redeem single-use recovery code (revokes remembered browsers!)
      const l1 = await postAuth('/api/auth/sign-in/email', {
        email: OWNER_EMAIL,
        password: OWNER_PASSWORD,
        rememberBrowser: true,
      });
      expect(l1.status).toBe(200);
      expect(((await l1.json()) as { twoFactorRedirect?: boolean }).twoFactorRedirect).toBe(true);
      expect((await db.pool.query(`SELECT count(*)::int AS n FROM "session"`)).rows[0].n).toBe(0);

      const mfaCookie1 = mergeCookies('', l1);
      const bcRes1 = await postAuth(
        '/api/auth/two-factor/verify-backup-code',
        { code: singleUseCode },
        { cookie: mfaCookie1 }
      );
      expect(bcRes1.status).toBe(200);
      const bcBody1 = (await bcRes1.json()) as { rememberBrowserExpiresAt?: string | null };
      expect(bcBody1.rememberBrowserExpiresAt).toBeNull();
      const fullCookie1 = mergeCookies(mfaCookie1, bcRes1);
      const vs1 = await viewSessionGET(
        new Request(`${TEST_ORIGIN}/api/auth/view-session`, {
          headers: { cookie: fullCookie1, host: 'localhost:3190' },
        })
      );
      expect(vs1.status).toBe(200);
      expect(((await vs1.json()) as { actorId: string }).actorId).toBe(ownerId);

      // Prior remembered browser grant must be revoked and cookie rejected
      expect(
        (await db.pool.query(`SELECT count(*)::int AS n FROM "remembered_browser" WHERE "userId" = $1 AND "revokedAt" IS NULL`, [ownerId])).rows[0].n
      ).toBe(0);
      const oldRbOnly = rbCookie
        .split(';')
        .map((p) => p.trim())
        .filter((p) => p.startsWith('lawoffice.remembered_browser='))
        .join('; ');
      const vsOldRb = await viewSessionGET(
        new Request(`${TEST_ORIGIN}/api/auth/view-session`, {
          headers: { cookie: oldRbOnly, host: 'localhost:3190' },
        })
      );
      expect(vsOldRb.status).toBe(401);

      // Second password auth -> attempting to reuse the same recovery code fails with 0 new sessions
      await db.pool.query(`DELETE FROM "session"`);
      const l2 = await postAuth('/api/auth/sign-in/email', {
        email: OWNER_EMAIL,
        password: OWNER_PASSWORD,
      });
      expect(l2.status).toBe(200);
      const mfaCookie2 = mergeCookies('', l2);
      const bcReuse = await postAuth(
        '/api/auth/two-factor/verify-backup-code',
        { code: singleUseCode },
        { cookie: mfaCookie2 }
      );
      expect([400, 401]).toContain(bcReuse.status);
      expect((await db.pool.query(`SELECT count(*)::int AS n FROM "session"`)).rows[0].n).toBe(0);
    } finally {
      await db.pool.query(`UPDATE "twoFactor" SET "backupCodes" = $1 WHERE "userId" = $2`, [
        backupCodesBackup,
        ownerId,
      ]);
    }
  });

  it('strips trusted-device cookies so they cannot grant remembered-browser privilege or bypass MFA on password login', async () => {
    const ownerCookie = await signInOwnerWithPasswordAndTotp();
    const authnr = createSoftwareAuthenticator();
    await enrollPasskey(ownerCookie, authnr, 'جهاز اختبار الثقة');
    await db.pool.query(`DELETE FROM "session"`);

    // 1. Password login with forged trust_device cookies still requires MFA
    const forgedPwdTrustCookie = [
      makeCookieHeader('better-auth.trust_device', `forged-trust-token.${ownerId}`),
      makeCookieHeader('__Secure-better-auth.trust_device', `forged-trust-token.${ownerId}`),
    ].join('; ');
    const pwdRes = await postAuth(
      '/api/auth/sign-in/email',
      { email: OWNER_EMAIL, password: OWNER_PASSWORD },
      { cookie: forgedPwdTrustCookie }
    );
    expect(pwdRes.status).toBe(200);
    expect(((await pwdRes.json()) as { twoFactorRedirect?: boolean }).twoFactorRedirect).toBe(true);
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM "session"`)).rows[0].n).toBe(0);

    // 2. Passkey UV=1 login with forged trust_device cookies does not issue a remembered browser grant
    const optRes = await getAuthEndpoint('/api/auth/passkey/generate-authenticate-options');
    expect(optRes.status).toBe(200);
    const opt = (await optRes.json()) as { challenge: string };
    const forgedTrustCookie = [
      mergeCookies('', optRes),
      makeCookieHeader('better-auth.trust_device', `forged-trust-token.${ownerId}`),
      makeCookieHeader('__Secure-better-auth.trust_device', `forged-trust-token.${ownerId}`),
    ].join('; ');

    const verifyRes = await postAuth(
      '/api/auth/passkey/verify-authentication',
      { response: authnr.buildAuthenticationResponse({ challenge: opt.challenge, userVerified: true }) },
      { cookie: forgedTrustCookie }
    );
    expect(verifyRes.status).toBe(200);
    const body = (await verifyRes.json()) as { authMethod?: string; rememberBrowserExpiresAt?: string | null };
    expect(body.authMethod).toBe('passkey_uv');
    expect(body.rememberBrowserExpiresAt).toBeNull();
    expect((await db.pool.query(`SELECT count(*)::int AS n FROM "remembered_browser"`)).rows[0].n).toBe(0);
  });

  it('denies Passkey sign-in with 403 and zero sessions if OWNER twoFactorEnabled=false or twoFactor.verified=false', async () => {
    const ownerCookie = await signInOwnerWithPasswordAndTotp();
    const authnr = createSoftwareAuthenticator();
    await enrollPasskey(ownerCookie, authnr, 'مفتاح فحص MFA');
    await db.pool.query(`DELETE FROM "session"`);

    try {
      // Case 1: OWNER with twoFactorEnabled = false
      await db.pool.query(`UPDATE "user" SET "twoFactorEnabled" = false WHERE id = $1`, [ownerId]);
      const o1 = await getAuthEndpoint('/api/auth/passkey/generate-authenticate-options');
      const d1 = (await o1.json()) as { challenge: string };
      const r1 = await postAuth(
        '/api/auth/passkey/verify-authentication',
        { response: authnr.buildAuthenticationResponse({ challenge: d1.challenge, userVerified: true }) },
        { cookie: mergeCookies('', o1) }
      );
      expect(r1.status).toBe(403);
      expect(((await r1.json()) as { code?: string }).code).toBe('MFA_REQUIRED');
      expect((await db.pool.query(`SELECT count(*)::int AS n FROM "session"`)).rows[0].n).toBe(0);

      // Case 2: OWNER with twoFactorEnabled = true, but twoFactor.verified = false
      await db.pool.query(`UPDATE "user" SET "twoFactorEnabled" = true WHERE id = $1`, [ownerId]);
      await db.pool.query(`UPDATE "twoFactor" SET verified = false WHERE "userId" = $1`, [ownerId]);
      const o2 = await getAuthEndpoint('/api/auth/passkey/generate-authenticate-options');
      const d2 = (await o2.json()) as { challenge: string };
      const r2 = await postAuth(
        '/api/auth/passkey/verify-authentication',
        { response: authnr.buildAuthenticationResponse({ challenge: d2.challenge, userVerified: true }) },
        { cookie: mergeCookies('', o2) }
      );
      expect(r2.status).toBe(403);
      expect(((await r2.json()) as { code?: string }).code).toBe('MFA_REQUIRED');
      expect((await db.pool.query(`SELECT count(*)::int AS n FROM "session"`)).rows[0].n).toBe(0);
    } finally {
      await db.pool.query(`UPDATE "user" SET "twoFactorEnabled" = true WHERE id = $1`, [ownerId]);
      await db.pool.query(`UPDATE "twoFactor" SET verified = true WHERE "userId" = $1`, [ownerId]);
    }
  });

  it('enforces per-(userId, ip) lockout on failed Passkey sign-in attempts without locking other IPs', async () => {
    const ownerCookie = await signInOwnerWithPasswordAndTotp();
    const authnr = createSoftwareAuthenticator();
    await enrollPasskey(ownerCookie, authnr, 'مفتاح فحص القفل');
    await db.pool.query(`DELETE FROM "session"`);

    const attackerIp = '203.0.113.50';
    const ownerIp = '198.51.100.10';
    const attackerXff = `${attackerIp}, 127.0.0.1`;
    const ownerXff = `${ownerIp}, 127.0.0.1`;

    // 4 failures from attackerIp -> rejected (400/401), not yet locked
    for (let i = 0; i < 4; i++) {
      const o = await getAuthEndpoint('/api/auth/passkey/generate-authenticate-options');
      const d = (await o.json()) as { challenge: string };
      const res = await postAuth(
        '/api/auth/passkey/verify-authentication',
        { response: authnr.buildAuthenticationResponse({ challenge: d.challenge, userVerified: false }) },
        { cookie: mergeCookies('', o), xForwardedFor: attackerXff }
      );
      expect([400, 401]).toContain(res.status);
    }

    // 5th failure from attackerIp triggers 429 lockout
    const o5 = await getAuthEndpoint('/api/auth/passkey/generate-authenticate-options');
    const d5 = (await o5.json()) as { challenge: string };
    const r5 = await postAuth(
      '/api/auth/passkey/verify-authentication',
      { response: authnr.buildAuthenticationResponse({ challenge: d5.challenge, userVerified: false }) },
      { cookie: mergeCookies('', o5), xForwardedFor: attackerXff }
    );
    expect(r5.status).toBe(429);
    expect(((await r5.json()) as { code?: string }).code).toBe('RATE_LIMITED');

    // 6th attempt from attackerIp stays locked (429) even with a valid assertion
    const o6 = await getAuthEndpoint('/api/auth/passkey/generate-authenticate-options');
    const d6 = (await o6.json()) as { challenge: string };
    const r6 = await postAuth(
      '/api/auth/passkey/verify-authentication',
      { response: authnr.buildAuthenticationResponse({ challenge: d6.challenge, userVerified: true }) },
      { cookie: mergeCookies('', o6), xForwardedFor: attackerXff }
    );
    expect(r6.status).toBe(429);

    // Legitimate ownerIp remains unaffected and succeeds directly via UV=1
    const oOk = await getAuthEndpoint('/api/auth/passkey/generate-authenticate-options');
    const dOk = (await oOk.json()) as { challenge: string };
    const rOk = await postAuth(
      '/api/auth/passkey/verify-authentication',
      { response: authnr.buildAuthenticationResponse({ challenge: dOk.challenge, userVerified: true }) },
      { cookie: mergeCookies('', oOk), xForwardedFor: ownerXff }
    );
    expect(rOk.status).toBe(200);
    expect(((await rOk.json()) as { authMethod?: string }).authMethod).toBe('passkey_uv');
  });

  it('invalidates unfinished password-initiated MFA challenge when password changes', async () => {
    const ownerCookie = await signInOwnerWithPasswordAndTotp();
    const authnr = createSoftwareAuthenticator();
    await enrollPasskey(ownerCookie, authnr, 'مفتاح تدوير كلمة المرور');

    // Start Password sign-in to obtain unfinished 2FA challenge cookie + 2fa-cred-ver-* row
    const v = await postAuth('/api/auth/sign-in/email', {
      email: OWNER_EMAIL,
      password: OWNER_PASSWORD,
      rememberBrowser: true,
    });
    expect(v.status).toBe(200);
    const staleMfaCookie = mergeCookies('', v);

    const newPassword = 'SyntheticPasskeyOwnerRotated2026!';
    const changeRes = await postAuth(
      '/api/auth/change-password',
      { currentPassword: OWNER_PASSWORD, newPassword },
      { cookie: ownerCookie }
    );
    expect(changeRes.status).toBe(200);

    try {
      // Stale Passkey-initiated MFA challenge must fail with 401 and issue zero sessions
      await db.pool.query(`DELETE FROM "session"`);
      const totpRes = await postAuth(
        '/api/auth/two-factor/verify-totp',
        { code: await generateTotpCode(OWNER_TOTP_SECRET) },
        { cookie: staleMfaCookie }
      );
      expect(totpRes.status).toBe(401);
      expect((await db.pool.query(`SELECT count(*)::int AS n FROM "session"`)).rows[0].n).toBe(0);
    } finally {
      // Restore original synthetic password and account timestamp for clean isolation
      const origHash = await hashPassword(OWNER_PASSWORD);
      await db.pool.query(
        `UPDATE "account" SET password = $1, "updatedAt" = NOW() - interval '2 hours' WHERE "userId" = $2 AND "providerId" = 'credential'`,
        [origHash, ownerId]
      );
      await db.pool.query(`UPDATE "user" SET "credentialVersion" = 1 WHERE id = $1`, [ownerId]);
    }
  });

  it('invalidates Passkey UV sessions immediately on sign-out and session revocation', async () => {
    const setupCookie = await signInOwnerWithPasswordAndTotp();
    const authnr = createSoftwareAuthenticator();
    await enrollPasskey(setupCookie, authnr, 'مفتاح إدارة الجلسات');
    await db.pool.query(`DELETE FROM "session"`);

    const completePasskeyUvLogin = async () => {
      const o = await getAuthEndpoint('/api/auth/passkey/generate-authenticate-options');
      const d = (await o.json()) as { challenge: string };
      const v = await postAuth(
        '/api/auth/passkey/verify-authentication',
        { response: authnr.buildAuthenticationResponse({ challenge: d.challenge, userVerified: true }) },
        { cookie: mergeCookies('', o) }
      );
      expect(v.status).toBe(200);
      return mergeCookies('', v);
    };

    // 1. Logout immediately invalidates Passkey UV session
    const cookieA = await completePasskeyUvLogin();
    const outRes = await postAuth('/api/auth/sign-out', {}, { cookie: cookieA });
    expect(outRes.status).toBe(200);
    const vsAfterLogout = await viewSessionGET(
      new Request(`${TEST_ORIGIN}/api/auth/view-session`, {
        headers: { cookie: cookieA, host: 'localhost:3190' },
      })
    );
    expect(vsAfterLogout.status).toBe(401);

    // 2. Administrative revokeSession immediately invalidates another Passkey UV session
    const cookieB = await completePasskeyUvLogin();
    const cookieC = await completePasskeyUvLogin();
    const actorB = await requireActor({ headers: new Headers({ cookie: cookieB }) });
    const actorC = await requireActor({ headers: new Headers({ cookie: cookieC }) });
    await revokeSession(actorB.sessionId, actorC);

    const vsAfterRevoke = await viewSessionGET(
      new Request(`${TEST_ORIGIN}/api/auth/view-session`, {
        headers: { cookie: cookieB, host: 'localhost:3190' },
      })
    );
    expect(vsAfterRevoke.status).toBe(401);
    const vsActiveC = await viewSessionGET(
      new Request(`${TEST_ORIGIN}/api/auth/view-session`, {
        headers: { cookie: cookieC, host: 'localhost:3190' },
      })
    );
    expect(vsActiveC.status).toBe(200);
  });

  it('audits all Passkey lifecycle actions without leaking raw credential material', async () => {
    const { cookie: staleCookie } = await createFreshSessionCookieForUser(ownerId, 15);
    const reauthRes = await postAuth(
      '/api/auth/passkey/reauthenticate',
      { currentPassword: OWNER_PASSWORD, totpCode: await generateTotpCode(OWNER_TOTP_SECRET) },
      { cookie: staleCookie }
    );
    expect(reauthRes.status).toBe(200);
    const freshCookie = mergeCookies(staleCookie, reauthRes);

    const authnr = createSoftwareAuthenticator();
    const enrolled = await enrollPasskey(freshCookie, authnr, 'مفتاح التدقيق');

    const updRes = await postAuth(
      '/api/auth/passkey/update-passkey',
      { id: enrolled.id, name: 'مفتاح التدقيق المحدث' },
      { cookie: freshCookie }
    );
    expect(updRes.status).toBe(200);

    // Trigger SIGN_IN_PASSKEY_MFA_CHALLENGE_ISSUED
    const o1 = await getAuthEndpoint('/api/auth/passkey/generate-authenticate-options');
    const d1 = (await o1.json()) as { challenge: string };
    const v1 = await postAuth(
      '/api/auth/passkey/verify-authentication',
      { response: authnr.buildAuthenticationResponse({ challenge: d1.challenge, userVerified: true }) },
      { cookie: mergeCookies('', o1) }
    );
    expect(v1.status).toBe(200);

    // Trigger SIGN_IN_PASSKEY_FAILED
    const o2 = await getAuthEndpoint('/api/auth/passkey/generate-authenticate-options');
    const d2 = (await o2.json()) as { challenge: string };
    const v2 = await postAuth(
      '/api/auth/passkey/verify-authentication',
      { response: authnr.buildAuthenticationResponse({ challenge: d2.challenge, userVerified: false }) },
      { cookie: mergeCookies('', o2), xForwardedFor: '192.0.2.77, 127.0.0.1' }
    );
    expect([400, 401]).toContain(v2.status);

    // Trigger DELETE_PASSKEY
    const delRes = await postAuth(
      '/api/auth/passkey/delete-passkey',
      { id: enrolled.id },
      { cookie: freshCookie }
    );
    expect(delRes.status).toBe(200);

    const expectedActions = [
      'REGISTER_PASSKEY',
      'UPDATE_PASSKEY',
      'DELETE_PASSKEY',
      'SIGN_IN_PASSKEY_UV',
      'STEP_UP_REAUTHENTICATE',
      'SIGN_IN_PASSKEY_FAILED',
    ];
    const rows = (
      await db.pool.query(
        `SELECT action, "changedFields" FROM audit_event WHERE "userId" = $1 AND action = ANY($2::text[])`,
        [ownerId, expectedActions]
      )
    ).rows as Array<{ action: string; changedFields: Record<string, unknown> | null }>;

    const foundActions = new Set(rows.map((r) => r.action));
    for (const action of expectedActions) {
      expect(foundActions.has(action)).toBe(true);
    }

    const forbiddenKeys = [
      'publicKey',
      'credentialID',
      'challenge',
      'attestation',
      'clientDataJSON',
      'authenticatorData',
      'signature',
      'rawId',
      'token',
    ];
    const cosePubB64 = authnr.cosePublicKey.toString('base64');
    for (const row of rows) {
      const serialized = JSON.stringify(row.changedFields ?? {});
      for (const fk of forbiddenKeys) {
        expect(serialized).not.toContain(`"${fk}"`);
      }
      expect(serialized).not.toContain(authnr.credentialIdB64Url);
      expect(serialized).not.toContain(cosePubB64);
      expect(serialized).not.toContain(OWNER_PASSWORD);
    }
  });
});
