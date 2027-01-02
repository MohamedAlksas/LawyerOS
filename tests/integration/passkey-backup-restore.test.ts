import crypto, { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { NextRequest } from 'next/server';
import { PrismaClient } from '@prisma/client';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hashPassword, symmetricEncrypt } from 'better-auth/crypto';
import { base32 } from '@better-auth/utils/base32';
import { createOTP } from '@better-auth/utils/otp';
import { GET as authRouteGET, POST as authRoutePOST } from '@/app/api/auth/[...all]/route';
import { GET as viewSessionGET } from '@/app/api/auth/view-session/route';
import { createPrismaPgAdapter } from '@/lib/prisma-pg-adapter';
import { closeDbPool } from '@/lib/db';
import { getEnv } from '@/lib/env';
import { decryptPartyIdentity, encryptPartyIdentity } from '@/lib/crypto/party-identity';
import { requireActor } from '@/modules/identity/require-actor';
import { AuthenticationError } from '@/modules/identity/types';
import { createDedicatedTestDatabase } from '../helpers/test-db';
import { buildSyntheticPdf } from '../helpers/synthetic-files';
import {
  assertActiveDockerContextIsLocal,
  assertDisposableLocalResticRepo,
  buildIsolatedTestEnv,
} from '../helpers/t19-test-isolation';
import { runCoordinatedBackup } from '../../ops/scripts/run-backup.mjs';
import { runCleanRestore } from '../../ops/scripts/run-restore.mjs';
import {
  encryptKeyEscrowBundle,
  writeEscrowBundleFile,
} from '../../ops/scripts/key-escrow.mjs';
import {
  ensureLocalResticRepoInitialized,
  sha256Buffer,
} from '../../ops/scripts/backup-lib.mjs';

const REPO_ROOT = process.cwd();
const PRISMA_CLI = path.resolve(REPO_ROOT, 'node_modules/prisma/build/index.js');
const TEST_ORIGIN = 'http://localhost:3192';
const TEST_RP_ID = 'localhost';
const OWNER_EMAIL = 'passkey.backup.owner@example.test';
const OWNER_PASSWORD = 'SyntheticPasskeyBkpOwner2026!';
const OWNER_TOTP_SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const OWNER_BACKUP_CODE = 'REC01-PKBKP';
const TEST_APP_RELEASE_VERSION = 'rel-passkey-bkp-001';
const TEST_GIT_REVISION = '20e6f1d9dc88b37965ef99362a7d06aa9c331de6';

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
      const flags = 0x01 | 0x04 | 0x08 | 0x10 | 0x40; // UP | UV | BE | BS | AT
      const signCountBuf = Buffer.alloc(4);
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
    buildAuthenticationResponse(challenge: string) {
      signCount += 1;
      const rpIdHash = createHash('sha256').update(TEST_RP_ID).digest();
      const flags = 0x01 | 0x04; // UP | UV
      const signCountBuf = Buffer.alloc(4);
      signCountBuf.writeUInt32BE(signCount, 0);
      const authData = Buffer.concat([rpIdHash, Buffer.from([flags]), signCountBuf]);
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

function makeCookieHeader(name: string, value: string, secret: string): string {
  const sig = crypto.createHmac('sha256', secret).update(value).digest('base64');
  return `${name}=${encodeURIComponent(`${value}.${sig}`)}`;
}

async function generateTotpCode(secret: string): Promise<string> {
  const secretBytes = base32.decode(secret.toUpperCase());
  return createOTP(secretBytes, { period: 30, digits: 6 }).totp();
}

async function clearGlobalSingletons() {
  await globalThis.__lawoffice_prisma?.$disconnect().catch(() => {});
  await closeDbPool().catch(() => {});
  const g = globalThis as Record<string, unknown>;
  delete g.__lawoffice_pg_pool;
  delete g.__lawoffice_prisma;
  delete g.__lawoffice_auth;
}

function runPrismaMigrateDeploy(dbUrl: string) {
  const res = spawnSync(process.execPath, [PRISMA_CLI, 'migrate', 'deploy'], {
    cwd: REPO_ROOT,
    env: buildIsolatedTestEnv({ extra: { DATABASE_URL: dbUrl, NODE_ENV: 'test' } }),
    encoding: 'utf8',
    timeout: 120_000,
    windowsHide: true,
  });
  if (res.status !== 0) {
    throw new Error(`prisma migrate deploy failed (${res.status}):\n${res.stdout}\n${res.stderr}`);
  }
}

function makeSiblingDbUrl(baseUrl: string, dbName: string): string {
  const u = new URL(baseUrl);
  u.pathname = `/${dbName}`;
  return u.toString();
}

async function createEmptySiblingDb(adminUrl: string, dbName: string): Promise<string> {
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    await admin.query(`CREATE DATABASE "${dbName}"`);
  } finally {
    await admin.end();
  }
  return makeSiblingDbUrl(adminUrl, dbName);
}

async function dropSiblingDb(adminUrl: string, dbName: string): Promise<void> {
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
  } catch {
    // best-effort cleanup
  } finally {
    await admin.end().catch(() => {});
  }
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
  const headers: Record<string, string> = {
    host: new URL(TEST_ORIGIN).host,
  };
  if (cookie) headers.cookie = cookie;
  return authRouteGET(
    new NextRequest(`${TEST_ORIGIN}${pathname}`, {
      method: 'GET',
      headers,
    })
  );
}

describe('Passkey backup & clean restore compatibility (57 migrations)', () => {
  const savedEnv: Record<string, string | undefined> = {};
  const ownedEnvKeys = [
    'TEST_DATABASE_URL',
    'DATABASE_URL',
    'BETTER_AUTH_URL',
    'PASSKEY_RP_ID',
    'PASSKEY_ALLOWED_ORIGINS',
    'RESTORE_MODE',
  ];

  let workRoot = '';
  let srcDb: Awaited<ReturnType<typeof createDedicatedTestDatabase>> | null = null;
  let restoreDbName = '';
  let restoreDbUrl = '';

  beforeAll(() => {
    for (const key of ownedEnvKeys) {
      savedEnv[key] = process.env[key];
    }
    assertActiveDockerContextIsLocal();
    workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lawoffice-passkey-bkp-'));
  });

  afterAll(async () => {
    await clearGlobalSingletons();
    if (srcDb && restoreDbName) {
      await dropSiblingDb(srcDb.url, restoreDbName);
    }
    await srcDb?.drop().catch(() => {});
    for (const key of ownedEnvKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    getEnv(true);
    if (workRoot) {
      fs.rmSync(workRoot, { recursive: true, force: true });
    }
  }, 60_000);

  it('backs up and restores enrolled passkey + documents + encrypted identity, revokes pre-restore session and remembered browser, and allows direct UV=1 passkey sign-in', async () => {
    const suffix = `${process.pid}-${Date.now()}`;
    const resticRepo = path.join(workRoot, 'restic-repo');
    const srcStorageRoot = path.join(workRoot, 'src-storage');
    const dstStorageRoot = path.join(workRoot, 'dst-storage');
    const markerPath = path.join(workRoot, 'backup-status.json');
    const escrowPath = path.join(workRoot, 'key-escrow.enc.json');
    const resticPassword = `synthetic-pk-restic-${randomBytes(12).toString('hex')}`;
    const escrowPassphrase = `synthetic-pk-escrow-${randomBytes(12).toString('hex')}`;
    const keyId = 'pk-test-key-v1';
    const keyHex = randomBytes(32).toString('hex');
    const identityPlaintext = '29001011234567';

    fs.mkdirSync(path.join(srcStorageRoot, 'ready'), { recursive: true });
    const verifiedRepo = assertDisposableLocalResticRepo(resticRepo, workRoot);
    ensureLocalResticRepoInitialized({ repo: verifiedRepo, password: resticPassword });

    const betterAuthSecret = getEnv().BETTER_AUTH_SECRET;
    writeEscrowBundleFile(
      escrowPath,
      encryptKeyEscrowBundle({
        passphrase: escrowPassphrase,
        payload: {
          partyIdentityKeys: { [keyId]: keyHex },
          betterAuthSecret,
          partyIdempotencySecret: betterAuthSecret,
        },
      })
    );

    srcDb = await createDedicatedTestDatabase();
    runPrismaMigrateDeploy(srcDb.url);

    // Confirm all 57 migrations applied cleanly via prisma migrate deploy
    const migCountRes = await srcDb.pool.query(
      `SELECT COUNT(*)::int AS cnt FROM "_prisma_migrations" WHERE "finished_at" IS NOT NULL AND "rolled_back_at" IS NULL`
    );
    expect(migCountRes.rows[0]?.cnt).toBe(57);

    const srcPrisma = new PrismaClient({ adapter: createPrismaPgAdapter(srcDb.url) });
    await srcPrisma.teamMember.create({data:{
      name:'Pending', email:'pending@example.test', policy:{}, inviteHash:randomUUID(),
      inviteUntil:new Date(Date.now()+600000), pendingFactor:'synthetic',
    }});
    const ownerId = randomUUID();
    const retainedTaskId = randomUUID();
    const partyId = randomUUID();
    const matterId = randomUUID();
    const docId = randomUUID();
    const docVersionId = randomUUID();
    const docObjectKey = `docs/passkey-bkp-${suffix}/v1.pdf`;
    const docBytes = buildSyntheticPdf(`Passkey Backup Test ${suffix}`);
    const docSha256 = sha256Buffer(docBytes);
    const authnr = createSoftwareAuthenticator();
    let preRestoreSessionToken = '';
    let preRestoreRememberedToken = '';
    let srcPasskeyRow: Record<string, unknown> | null = null;
    let srcCredentialVersion = 0;

    try {
      const ownerHash = await hashPassword(OWNER_PASSWORD);
      const encryptedSecret = await symmetricEncrypt({
        key: betterAuthSecret,
        data: `base32:${OWNER_TOTP_SECRET}`,
      });
      const encryptedBackupCodes = await symmetricEncrypt({
        key: betterAuthSecret,
        data: JSON.stringify([OWNER_BACKUP_CODE]),
      });

      await srcDb.pool.query(
        `INSERT INTO "user" (id, name, email, "emailVerified", role, "twoFactorEnabled", "createdAt", "updatedAt")
         VALUES ($1, 'مالك النسخ الاحتياطي', $2, true, 'OWNER', true, NOW(), NOW())`,
        [ownerId, OWNER_EMAIL]
      );
      await srcDb.pool.query(
        `INSERT INTO "account" (id, "userId", "accountId", "providerId", password, "createdAt", "updatedAt")
         VALUES ($1, $2, $2, 'credential', $3, NOW() - interval '2 hours', NOW() - interval '2 hours')`,
        [randomUUID(), ownerId, ownerHash]
      );
      await srcDb.pool.query(
        `INSERT INTO "twoFactor" (id, "userId", secret, "backupCodes", verified)
         VALUES ($1, $2, $3, $4, true)`,
        [randomUUID(), ownerId, encryptedSecret, encryptedBackupCodes]
      );

      // Seed party + encrypted identity + matter + document/document_version with real file
      const encId = encryptPartyIdentity({
        plaintext: identityPlaintext,
        partyId,
        identificationType: 'NATIONAL_ID',
        keyId,
        overrideKey: keyHex,
      });
      await srcPrisma.task.create({
        data: {
          id: retainedTaskId, title: 'اختبار استعادة سجل', createdById: ownerId,
          updatedById: ownerId, trashedAt: new Date(), trashedById: ownerId,
          trashReason: 'اختبار', version: 2,
        },
      });
      await srcPrisma.party.create({
        data: {
          id: partyId,
          kind: 'PERSON',
          name: 'موكل اختبار مفتاح المرور',
          nameNormalized: 'موكل اختبار مفتاح المرور',
          createdById: ownerId,
          updatedById: ownerId,
        },
      });
      await srcPrisma.partyIdentity.create({
        data: {
          id: randomUUID(),
          partyId,
          identificationType: 'NATIONAL_ID',
          ciphertext: encId.ciphertext,
          iv: encId.iv,
          authTag: encId.authTag,
          keyId: encId.keyId,
          encryptionVersion: encId.encryptionVersion,
          lastFour: encId.lastFour,
          createdById: ownerId,
        },
      });
      await srcPrisma.matter.create({
        data: {
          id: matterId,
          fileCode: `PKBKP-${suffix.slice(-6)}`,
          title: 'قضية اختبار استعادة مفتاح المرور',
          kind: 'LITIGATION',
          status: 'ACTIVE',
          createdById: ownerId,
          updatedById: ownerId,
        },
      });

      const srcDocPath = path.join(srcStorageRoot, 'ready', docObjectKey);
      fs.mkdirSync(path.dirname(srcDocPath), { recursive: true });
      fs.writeFileSync(srcDocPath, docBytes);

      await srcPrisma.document.create({
        data: {
          id: docId,
          matterId,
          title: 'مستند اختبار النسخ الاحتياطي',
          titleNormalized: 'مستند اختبار النسخ الاحتياطي',
          documentType: 'OTHER',
          createdById: ownerId,
          updatedById: ownerId,
        },
      });
      await srcPrisma.documentVersion.create({
        data: {
          id: docVersionId,
          documentId: docId,
          versionNumber: 1,
          objectKey: docObjectKey,
          originalFilename: 'passkey-bkp-v1.pdf',
          sizeBytes: docBytes.length,
          sha256: docSha256,
          uploadStatus: 'READY',
          scanStatus: 'NOT_SCANNED_POLICY',
          createdById: ownerId,
        },
      });
      await srcPrisma.document.update({
        where: { id: docId },
        data: { currentVersionId: docVersionId },
      });

      // Sign in OWNER against source DB and enroll a Passkey through the real endpoints
      process.env.TEST_DATABASE_URL = srcDb.url;
      process.env.BETTER_AUTH_URL = TEST_ORIGIN;
      process.env.PASSKEY_RP_ID = TEST_RP_ID;
      process.env.PASSKEY_ALLOWED_ORIGINS = TEST_ORIGIN;
      delete process.env.RESTORE_MODE;
      getEnv(true);
      await clearGlobalSingletons();

      const loginRes = await postAuth('/api/auth/sign-in/email', {
        email: OWNER_EMAIL,
        password: OWNER_PASSWORD,
      });
      expect(loginRes.status).toBe(200);
      const tfCookie = mergeCookies('', loginRes);
      const totpRes = await postAuth(
        '/api/auth/two-factor/verify-totp',
        { code: await generateTotpCode(OWNER_TOTP_SECRET) },
        tfCookie
      );
      expect(totpRes.status).toBe(200);
      const ownerCookie = mergeCookies(tfCookie, totpRes);

      const regOptRes = await getAuthEndpoint(
        `/api/auth/passkey/generate-register-options?name=${encodeURIComponent('مفتاح المكتب الاحتياطي')}`,
        ownerCookie
      );
      expect(regOptRes.status).toBe(200);
      const regOpt = (await regOptRes.json()) as { challenge: string };
      const regCookie = mergeCookies(ownerCookie, regOptRes);
      const regVerifyRes = await postAuth(
        '/api/auth/passkey/verify-registration',
        {
          response: authnr.buildRegistrationResponse(regOpt.challenge),
          name: 'مفتاح المكتب الاحتياطي',
        },
        regCookie
      );
      expect(regVerifyRes.status).toBe(200);

      // Capture exact source passkey row, credentialVersion, and create a pre-restore session token
      const pkRes = await srcDb.pool.query(
        `SELECT "id", "userId", "credentialID", "publicKey", "name", "counter", "deviceType", "backedUp"
         FROM "passkey" WHERE "userId" = $1`,
        [ownerId]
      );
      expect(pkRes.rows).toHaveLength(1);
      srcPasskeyRow = pkRes.rows[0] as Record<string, unknown>;

      const cvRes = await srcDb.pool.query(
        `SELECT "credentialVersion" FROM "user" WHERE "id" = $1`,
        [ownerId]
      );
      srcCredentialVersion = Number(cvRes.rows[0]?.credentialVersion);

      preRestoreSessionToken = randomBytes(32).toString('base64url');
      const preRestoreSessionId = randomUUID();
      await srcDb.pool.query(
        `INSERT INTO "session" (id, token, "userId", "createdAt", "updatedAt", "expiresAt")
         VALUES ($1, $2, $3, NOW(), NOW(), NOW() + interval '12 hours')`,
        [preRestoreSessionId, preRestoreSessionToken, ownerId]
      );

      preRestoreRememberedToken = randomBytes(32).toString('base64url');
      const preRestoreGrantId = randomUUID();
      const preRestoreTokenHash = crypto
        .createHmac('sha256', betterAuthSecret)
        .update(preRestoreRememberedToken)
        .digest('hex');
      await srcDb.pool.query(
        `INSERT INTO "remembered_browser" (id, "tokenHash", "userId", "credentialVersion", "deviceLabel", "authMethod", "createdAt", "expiresAt", "lastUsedAt")
         VALUES ($1, $2, $3, $4, 'Windows · Chrome', 'password_totp', NOW(), NOW() + interval '7 days', NOW())`,
        [preRestoreGrantId, preRestoreTokenHash, ownerId, srcCredentialVersion]
      );
      await srcDb.pool.query(
        `INSERT INTO "remembered_browser_session" ("sessionId", "rememberedBrowserId", "freshUntil", "createdAt")
         VALUES ($1, $2, NULL, NOW())`,
        [preRestoreSessionId, preRestoreGrantId]
      );
    } finally {
      await srcPrisma.$disconnect().catch(() => {});
    }

    // Backup source DB + storage into isolated disposable local restic repo
    const bkpRes = (await runCoordinatedBackup({
      databaseUrl: srcDb.url,
      storageRoot: srcStorageRoot,
      resticRepo: verifiedRepo,
      resticPassword,
      markerPath,
      repositoryTarget: 'LOCAL',
      appReleaseVersion: TEST_APP_RELEASE_VERSION,
      gitRevision: TEST_GIT_REVISION,
      verifyReadData: true,
    })) as Record<string, unknown>;
    expect(bkpRes.ok).toBe(true);
    expect(bkpRes.resticSnapshotId).toBeTruthy();

    // Clean restore into isolated sibling DB + clean temp target storage
    restoreDbName = `lawoffice_pk_restore_${process.pid}_${Date.now()}_test`;
    restoreDbUrl = await createEmptySiblingDb(srcDb.url, restoreDbName);

    const prevRestoreMode = process.env.RESTORE_MODE;
    try {
      process.env.RESTORE_MODE = 'true';
      const rstRes = (await runCleanRestore({
        targetDbUrl: restoreDbUrl,
        sourceDbUrl: srcDb.url,
        targetStorageRoot: dstStorageRoot,
        resticRepo: verifiedRepo,
        resticPassword,
        snapshotId: String(bkpRes.resticSnapshotId),
        escrowBundlePath: escrowPath,
        escrowPassphrase,
        drillId: `drill-passkey-${suffix}`,
      })) as Record<string, unknown>;
      expect(rstRes.ok).toBe(true);
      expect(rstRes.originalSchemaMigrationCount).toBe(57);
      expect(rstRes.destinationSchemaMigrationCount).toBe(57);
      expect(rstRes.destinationLatestMigrationName).toBe('20270102000000_team_identity');
      expect(rstRes.revokedRememberedBrowsersCount).toBe(1);
    } finally {
      if (prevRestoreMode === undefined) delete process.env.RESTORE_MODE;
      else process.env.RESTORE_MODE = prevRestoreMode;
    }

    // Verify restored passkey row, FK, document SHA-256, identity decryption, session revocation, credentialVersion bump
    const dstClient = new Client({ connectionString: restoreDbUrl });
    await dstClient.connect();
    try {
      const invitation = await dstClient.query(
        'SELECT status, "inviteHash", "inviteUntil", "pendingFactor" FROM team_member WHERE email=$1',
        ['pending@example.test']
      );
      expect(invitation.rows).toEqual([{status:'REVOKED',inviteHash:null,inviteUntil:null,pendingFactor:null}]);
      const privacy = await dstClient.query('SELECT team_visibility FROM document WHERE id=$1',[docId]);
      expect(privacy.rows).toEqual([{team_visibility:'OWNER_ONLY'}]);
      const retained = await dstClient.query(
        'SELECT version, trashed_at IS NOT NULL AS hidden, trashed_by_id, trash_reason FROM task WHERE id = $1',
        [retainedTaskId]
      );
      expect(retained.rows).toEqual([{version: 2, hidden: true, trashed_by_id: ownerId, trash_reason: 'اختبار'}]);

      const dstPkRes = await dstClient.query(
        `SELECT "id", "userId", "credentialID", "publicKey", "name", "counter", "deviceType", "backedUp"
         FROM "passkey" WHERE "userId" = $1`,
        [ownerId]
      );
      expect(dstPkRes.rows).toHaveLength(1);
      expect(dstPkRes.rows[0]).toEqual(srcPasskeyRow);

      const fkRes = await dstClient.query(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'passkey_userId_fkey'`
      );
      expect(fkRes.rows).toHaveLength(1);
      expect(String(fkRes.rows[0]?.def)).toContain('REFERENCES "user"(id)');
      expect(String(fkRes.rows[0]?.def)).toContain('ON DELETE CASCADE');

      const sessRes = await dstClient.query(`SELECT COUNT(*)::int AS cnt FROM "session"`);
      expect(sessRes.rows[0]?.cnt).toBe(0);

      const rbRes = await dstClient.query(`SELECT COUNT(*)::int AS cnt FROM "remembered_browser"`);
      expect(rbRes.rows[0]?.cnt).toBe(0);
      const rbsRes = await dstClient.query(
        `SELECT COUNT(*)::int AS cnt FROM "remembered_browser_session"`
      );
      expect(rbsRes.rows[0]?.cnt).toBe(0);

      const dstCvRes = await dstClient.query(
        `SELECT "credentialVersion" FROM "user" WHERE "id" = $1`,
        [ownerId]
      );
      expect(Number(dstCvRes.rows[0]?.credentialVersion)).toBe(srcCredentialVersion + 1);

      const idRes = await dstClient.query(
        `SELECT "partyId", "identificationType"::text AS "identificationType", "ciphertext", "iv", "authTag", "keyId", "encryptionVersion"
         FROM "party_identity" WHERE "partyId" = $1`,
        [partyId]
      );
      expect(idRes.rows).toHaveLength(1);
      const idRow = idRes.rows[0] as Record<string, unknown>;
      const decrypted = decryptPartyIdentity({
        ciphertext: String(idRow.ciphertext),
        iv: String(idRow.iv),
        authTag: String(idRow.authTag),
        keyId: String(idRow.keyId),
        encryptionVersion: Number(idRow.encryptionVersion),
        partyId: String(idRow.partyId),
        identificationType: String(idRow.identificationType),
        overrideKeys: { [keyId]: keyHex },
      });
      expect(decrypted).toBe(identityPlaintext);
    } finally {
      await dstClient.end().catch(() => {});
    }

    const restoredDocPath = path.join(dstStorageRoot, 'ready', docObjectKey);
    expect(sha256Buffer(fs.readFileSync(restoredDocPath))).toBe(docSha256);

    // Point Better Auth at the restored DB and verify pre-restore session rejection + mandatory TOTP on Passkey sign-in
    process.env.TEST_DATABASE_URL = restoreDbUrl;
    process.env.BETTER_AUTH_URL = TEST_ORIGIN;
    process.env.PASSKEY_RP_ID = TEST_RP_ID;
    process.env.PASSKEY_ALLOWED_ORIGINS = TEST_ORIGIN;
    delete process.env.RESTORE_MODE;
    getEnv(true);
    await clearGlobalSingletons();

    const preRestoreCookie = makeCookieHeader(
      'better-auth.session_token',
      preRestoreSessionToken,
      betterAuthSecret
    );
    await expect(
      requireActor({ headers: new Headers({ cookie: preRestoreCookie }) })
    ).rejects.toBeInstanceOf(AuthenticationError);

    // Pre-restore remembered-browser cookie must also be rejected with 401
    const oldRememberedCookie = `lawoffice.remembered_browser=${preRestoreRememberedToken}`;
    const vsOldRb = await viewSessionGET(
      new Request(`${TEST_ORIGIN}/api/auth/view-session`, {
        headers: { cookie: oldRememberedCookie, host: new URL(TEST_ORIGIN).host },
      })
    );
    expect(vsOldRb.status).toBe(401);

    const optRes = await getAuthEndpoint('/api/auth/passkey/generate-authenticate-options');
    expect(optRes.status).toBe(200);
    const opt = (await optRes.json()) as { challenge: string; userVerification: string; rpId: string };
    expect(opt.userVerification).toBe('required');
    expect(opt.rpId).toBe(TEST_RP_ID);
    const challCookie = mergeCookies('', optRes);

    const verifyRes = await postAuth(
      '/api/auth/passkey/verify-authentication',
      { response: authnr.buildAuthenticationResponse(opt.challenge) },
      challCookie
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

    const setCookies = verifyRes.headers.getSetCookie?.() || [];
    const activeSessionCookie = setCookies.find(
      (c) => c.startsWith('better-auth.session_token=') && !/max-age=0/i.test(c)
    );
    expect(activeSessionCookie).toBeDefined();

    // Confirm exactly one direct session exists in restored DB
    const verifyDstClient = new Client({ connectionString: restoreDbUrl });
    await verifyDstClient.connect();
    try {
      const premSess = await verifyDstClient.query(`SELECT COUNT(*)::int AS cnt FROM "session"`);
      expect(premSess.rows[0]?.cnt).toBe(1);
    } finally {
      await verifyDstClient.end().catch(() => {});
    }

    // Authenticated direct UV=1 session accepted by view-session
    const fullCookie = mergeCookies('', verifyRes);
    const vsRes = await viewSessionGET(
      new Request(`${TEST_ORIGIN}/api/auth/view-session`, {
        headers: { cookie: fullCookie, host: new URL(TEST_ORIGIN).host },
      })
    );
    expect(vsRes.status).toBe(200);
    const vs = (await vsRes.json()) as { actorId: string; role: string };
    expect(vs.actorId).toBe(ownerId);
    expect(vs.role).toBe('OWNER');
  }, 180_000);
});
