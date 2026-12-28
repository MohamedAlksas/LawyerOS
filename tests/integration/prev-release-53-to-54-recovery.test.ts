import crypto, { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { NextRequest } from 'next/server';
import { PrismaClient } from '@prisma/client';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { base32 } from '@better-auth/utils/base32';
import { createOTP } from '@better-auth/utils/otp';
import { hashPassword, symmetricEncrypt } from 'better-auth/crypto';
import { GET as authRouteGET, POST as authRoutePOST } from '@/app/api/auth/[...all]/route';
import { GET as viewSessionGET } from '@/app/api/auth/view-session/route';
import { createPrismaPgAdapter } from '@/lib/prisma-pg-adapter';
import { closeDbPool } from '@/lib/db';
import { getEnv } from '@/lib/env';
import { decryptPartyIdentity, encryptPartyIdentity } from '@/lib/crypto/party-identity';
import { requireActor } from '@/modules/identity/require-actor';
import { revokeSession } from '@/modules/identity/sessions';
import { AuthenticationError } from '@/modules/identity/types';
import {
  cleanupExpiredUploadAttempts,
  createLocalDocumentStorage,
  reconcileAndCleanupDocumentStorage,
} from '@/modules/documents';
import {
  cleanupExpiredExports,
  runExportWorkerTick,
} from '@/modules/operations/export-service';
import { cleanupExpiredImportStaging } from '@/modules/operations/import-service';
import { runReminderWorkerTick } from '@/worker/reminder-worker';
import { createDedicatedTestDatabase } from '../helpers/test-db';
import { buildSyntheticPdf } from '../helpers/synthetic-files';
import {
  EXCLUDED_POST_6C7730E_MIGRATIONS,
  materializePrevRelease6c7730eProducer,
  PREV_RELEASE_6C7730E_COMMIT,
  PREV_RELEASE_6C7730E_LATEST_MIGRATION,
  PREV_RELEASE_6C7730E_MIGRATION_COUNT,
  PREV_RELEASE_6C7730E_PINS,
} from '../helpers/prev-release-6c7730e-producer';
import {
  assertActiveDockerContextIsLocal,
  assertDisposableLocalResticRepo,
  buildIsolatedTestEnv,
} from '../helpers/t19-test-isolation';
import { runCoordinatedBackup } from '../../ops/scripts/run-backup.mjs';
import {
  certifyRestoredEnvironment as certifyRestoredEnvironmentRaw,
  runCleanRestore,
  runControlledDestinationUpgrade as runControlledDestinationUpgradeRaw,
  verifyReviewedPendingMigrations,
} from '../../ops/scripts/run-restore.mjs';
import { runRetentionPolicy as runRetentionPolicyRaw } from '../../ops/scripts/run-retention.mjs';
import { buildGenuineMultipagePdf } from '../../ops/scripts/verify-restored-app.mjs';
import {
  encryptKeyEscrowBundle,
  writeEscrowBundleFile,
} from '../../ops/scripts/key-escrow.mjs';
import {
  ensureLocalResticRepoInitialized,
  runPgTool as runPgToolRaw,
  runRestic as runResticRaw,
  sha256Buffer,
} from '../../ops/scripts/backup-lib.mjs';

const REPO_ROOT = process.cwd();
const PRISMA_CLI = path.resolve(REPO_ROOT, 'node_modules/prisma/build/index.js');
const TEST_ORIGIN = 'http://localhost:3194';
const TEST_RP_ID = 'localhost';
const PREV_APP_RELEASE_VERSION = 'rel-0.1.0-6c7730efc91d';
const PREV_GIT_REVISION = PREV_RELEASE_6C7730E_COMMIT;
const PREV_NEXT_BUILD_ID = 'build-6c7730e-r201';
const PREV_BUILD_ARTIFACT_SHA256 = crypto
  .createHash('sha256')
  .update('synthetic-r201-6c7730e-build-artifact')
  .digest('hex');
const PASSKEY_MIGRATION = '20261227000000_add_passkey';
const MISMATCHED_GIT_REVISION = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const WRONG_BUILD_ARTIFACT_SHA256 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

const runRestic = runResticRaw as unknown as (opts: Record<string, unknown>) => {
  status: number | null;
  stdout: string;
  stderr: string;
};
const runPgTool = runPgToolRaw as unknown as (opts: Record<string, unknown>) => {
  status: number | null;
  stdout: string;
  stderr: string;
};
const runRetentionPolicy = runRetentionPolicyRaw as unknown as (opts: Record<string, unknown>) => Record<string, unknown>;
const certifyRestoredEnvironment = certifyRestoredEnvironmentRaw as unknown as (
  opts: Record<string, unknown>
) => Promise<{
  ok: boolean;
  status: string;
  drillId: string;
  legacyReleaseMetadataWaived: boolean;
  appReleaseVersion: string | null;
  gitRevision: string | null;
  nextBuildId: string | null;
  buildArtifactSha256: string | null;
  rpoTargetMet: boolean;
  rtoTargetMet: boolean;
}>;
const runControlledDestinationUpgrade = runControlledDestinationUpgradeRaw as unknown as (
  opts: Record<string, unknown>
) => Promise<{
  ok: boolean;
  originalSchemaMigrationCount: number;
  originalLatestMigrationName: string;
  destinationSchemaMigrationCount: number;
  destinationLatestMigrationName: string;
  appliedMigrations: string[];
  destinationSchemaUpgraded: boolean;
}>;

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

function makePrisma(dbUrl: string): PrismaClient {
  return new PrismaClient({ adapter: createPrismaPgAdapter(dbUrl) });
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
    await admin.end().catch(() => {});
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

async function countPublicTables(dbUrl: string): Promise<number> {
  const c = new Client({ connectionString: dbUrl });
  await c.connect();
  try {
    const res = await c.query(`SELECT COUNT(*)::int AS cnt FROM pg_tables WHERE schemaname = 'public'`);
    return Number(res.rows[0]?.cnt ?? 0);
  } finally {
    await c.end().catch(() => {});
  }
}

async function queryMigrationSummary(dbUrl: string): Promise<{
  names: string[];
  incompleteCount: number;
  hasPasskeyTable: boolean;
  hasStageTimingTable: boolean;
}> {
  const c = new Client({ connectionString: dbUrl });
  await c.connect();
  try {
    const mRes = await c.query(
      `SELECT "migration_name"
       FROM "_prisma_migrations"
       WHERE "finished_at" IS NOT NULL AND "rolled_back_at" IS NULL
       ORDER BY "migration_name" ASC`
    );
    const incRes = await c.query(
      `SELECT COUNT(*)::int AS cnt
       FROM "_prisma_migrations"
       WHERE "finished_at" IS NULL AND "rolled_back_at" IS NULL`
    );
    const tblRes = await c.query(
      `SELECT
         (to_regclass('public.passkey') IS NOT NULL) AS has_passkey,
         (to_regclass('public.restore_drill_stage_timing') IS NOT NULL) AS has_timing`
    );
    return {
      names: mRes.rows.map((r) => String(r.migration_name)),
      incompleteCount: Number(incRes.rows[0]?.cnt ?? 0),
      hasPasskeyTable: tblRes.rows[0]?.has_passkey === true,
      hasStageTimingTable: tblRes.rows[0]?.has_timing === true,
    };
  } finally {
    await c.end().catch(() => {});
  }
}

function readOrderedRepoMigrations(migrationsDir: string): string[] {
  return fs
    .readdirSync(migrationsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(migrationsDir, d.name, 'migration.sql')))
    .map((d) => d.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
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

function findBundleDir(dir: string): string {
  if (fs.existsSync(path.join(dir, 'manifest.json'))) return dir;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      const hit = findBundleDir(path.join(dir, e.name));
      if (hit) return hit;
    }
  }
  return '';
}

function deriveErrorCode(err: unknown): string {
  if (err && typeof err === 'object' && 'errorCode' in err && typeof err.errorCode === 'string') {
    return err.errorCode;
  }
  const msg = err instanceof Error ? err.message : String(err);
  const idx = msg.indexOf(':');
  return idx > 0 ? msg.slice(0, idx).trim() : msg;
}

describe('R2-01: Previous-release (6c7730e, 53 migrations) recovery -> certify -> controlled upgrade -> 54 migrations', () => {
  const ownedEnvKeys = [
    'TEST_DATABASE_URL',
    'DATABASE_URL',
    'BETTER_AUTH_URL',
    'PASSKEY_RP_ID',
    'PASSKEY_ALLOWED_ORIGINS',
    'RESTORE_MODE',
    'LAWOFFICE_SHELL_RESTORE_MODE',
    'LAWOFFICE_RESTORE_MODE_FILE',
    'LAWOFFICE_RESTORE_MODE_SECONDARY_FILE',
    'LAWOFFICE_RESTORE_MODE_HOST_FILE',
    'LAWOFFICE_ENV_FILE',
  ];
  const savedEnv: Record<string, string | undefined> = {};

  let workRoot = '';
  let adminDb: Awaited<ReturnType<typeof createDedicatedTestDatabase>> | null = null;
  let producer: ReturnType<typeof materializePrevRelease6c7730eProducer> | null = null;
  const extraDbNames: string[] = [];

  beforeAll(() => {
    for (const key of ownedEnvKeys) {
      savedEnv[key] = Object.hasOwn(process.env, key) ? process.env[key] : undefined;
    }
    assertActiveDockerContextIsLocal();
    workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lawoffice-r201-53to54-'));
  });

  afterAll(async () => {
    await clearGlobalSingletons();
    if (adminDb) {
      for (const dbName of extraDbNames) {
        await dropSiblingDb(adminDb.url, dbName);
      }
      await adminDb.drop().catch(() => {});
    }
    producer?.cleanup();
    for (const key of ownedEnvKeys) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
    getEnv(true);
    if (workRoot) {
      fs.rmSync(workRoot, { recursive: true, force: true });
    }
  }, 60_000);

  it('recovers authentic 53-migration 6c7730e backup intact, rejects bad cert/bundles, upgrades destination-only to 54, and completes passkey lifecycle', async () => {
    const tag = `${process.pid % 100000}_${Date.now().toString(36)}`;
    const src53DbName = `lo_r201_src53_${tag}_test`;
    const dst53DbName = `lo_r201_dst53_${tag}_test`;
    const mkNoTimingDbName = `lo_r201_mktm_${tag}_test`;
    const negNoTimingDbName = `lo_r201_notm_${tag}_test`;
    const negNoMetaDbName = `lo_r201_nomet_${tag}_test`;
    const negCorruptDbName = `lo_r201_corr_${tag}_test`;
    const negNoKeyDbName = `lo_r201_nokey_${tag}_test`;
    extraDbNames.push(
      src53DbName,
      dst53DbName,
      mkNoTimingDbName,
      negNoTimingDbName,
      negNoMetaDbName,
      negCorruptDbName,
      negNoKeyDbName
    );
    for (const name of extraDbNames) {
      expect(name.length).toBeLessThanOrEqual(63);
      expect(name.endsWith('_test')).toBe(true);
    }

    const srcStorageRoot = path.join(workRoot, 'src-storage');
    const srcReadyRoot = path.join(srcStorageRoot, 'ready');
    const dstStorageRoot = path.join(workRoot, 'dst-storage');
    const resticRepo = path.join(workRoot, 'restic-repo');
    const markerPath = path.join(workRoot, 'ops', 'backup-status.json');
    const escrowFullPath = path.join(workRoot, 'escrow', 'full.enc.json');
    const escrowNoOldPath = path.join(workRoot, 'escrow', 'no-old.enc.json');
    fs.mkdirSync(srcReadyRoot, { recursive: true });
    fs.mkdirSync(path.dirname(markerPath), { recursive: true });

    const resticPassword = `synthetic-r201-restic-${randomBytes(12).toString('hex')}`;
    const escrowPassphrase = `synthetic-r201-escrow-${randomBytes(12).toString('hex')}`;
    const verifiedRepo = assertDisposableLocalResticRepo(resticRepo, workRoot);
    ensureLocalResticRepoInitialized({ repo: verifiedRepo, password: resticPassword });

    const kOldId = 'k-r201-old';
    const kCurId = 'k-r201-cur';
    const kOldHex = randomBytes(32).toString('hex');
    const kCurHex = randomBytes(32).toString('hex');
    const idOldPlain = '28701010101011';
    const idCurPlain = '29602020202022';
    const betterAuthSecret = getEnv().BETTER_AUTH_SECRET;

    writeEscrowBundleFile(
      escrowFullPath,
      encryptKeyEscrowBundle({
        passphrase: escrowPassphrase,
        payload: {
          partyIdentityKeys: { [kOldId]: kOldHex, [kCurId]: kCurHex },
          betterAuthSecret,
          partyIdempotencySecret: betterAuthSecret,
        },
      })
    );
    writeEscrowBundleFile(
      escrowNoOldPath,
      encryptKeyEscrowBundle({
        passphrase: escrowPassphrase,
        payload: {
          partyIdentityKeys: { [kCurId]: kCurHex },
          betterAuthSecret,
          partyIdempotencySecret: betterAuthSecret,
        },
      })
    );

    adminDb = await createDedicatedTestDatabase();
    const src53DbUrl = await createEmptySiblingDb(adminDb.url, src53DbName);
    const dst53DbUrl = await createEmptySiblingDb(adminDb.url, dst53DbName);
    const mkNoTimingDbUrl = await createEmptySiblingDb(adminDb.url, mkNoTimingDbName);
    const negNoTimingDbUrl = await createEmptySiblingDb(adminDb.url, negNoTimingDbName);
    const negNoMetaDbUrl = await createEmptySiblingDb(adminDb.url, negNoMetaDbName);
    const negCorruptDbUrl = await createEmptySiblingDb(adminDb.url, negCorruptDbName);
    const negNoKeyDbUrl = await createEmptySiblingDb(adminDb.url, negNoKeyDbName);

    // -------------------------------------------------------------------------
    // Phase 0: Materialize authentic 6c7730e producer & deploy ONLY 53 migrations
    // -------------------------------------------------------------------------
    producer = materializePrevRelease6c7730eProducer({ repoRoot: REPO_ROOT });
    expect(producer.verifiedObjectIds).toEqual(PREV_RELEASE_6C7730E_PINS);

    const mig53Res = spawnSync(
      process.execPath,
      [PRISMA_CLI, 'migrate', 'deploy', '--config', producer.prismaConfigPath],
      {
        cwd: producer.rootDir,
        env: buildIsolatedTestEnv({ extra: { DATABASE_URL: src53DbUrl, NODE_ENV: 'test' } }),
        encoding: 'utf8',
        timeout: 120_000,
        windowsHide: true,
      }
    );
    expect(mig53Res.status, `53-mig deploy failed: ${mig53Res.stdout}\n${mig53Res.stderr}`).toBe(0);

    const src53Before = await queryMigrationSummary(src53DbUrl);
    expect(src53Before.names).toHaveLength(PREV_RELEASE_6C7730E_MIGRATION_COUNT);
    expect(src53Before.incompleteCount).toBe(0);
    expect(src53Before.names[src53Before.names.length - 1]).toBe(PREV_RELEASE_6C7730E_LATEST_MIGRATION);
    expect(src53Before.hasStageTimingTable).toBe(true);
    expect(src53Before.hasPasskeyTable).toBe(false);

    const ownerId = randomUUID();
    const ownerEmail = `owner.r201.${tag}@example.test`;
    const ownerPassword = `SyntheticR201Owner!${tag}`;
    const ownerTotpSecret = base32.encode(randomBytes(20)).replace(/=+$/, '');
    const ownerBackupCodes = [`R201A-${tag.slice(-5).toUpperCase()}`, `R201B-${tag.slice(-5).toUpperCase()}`];
    const party1Id = randomUUID();
    const party2Id = randomUUID();
    const matterId = randomUUID();
    const mpId = randomUUID();
    const courtId = randomUUID();
    const procId = randomUUID();
    const hearingId = randomUUID();
    const docId = randomUUID();
    const ver1Id = randomUUID();
    const ver2Id = randomUUID();
    const ver1Key = `docs/${docId}/v1.pdf`;
    const ver2Key = `docs/${docId}/v2.pdf`;
    const ver1Bytes = buildSyntheticPdf(`R2-01 v1 ${tag}`, 4096);
    const ver2Bytes = buildGenuineMultipagePdf({
      title: 'LawOffice R2-01 Previous Release',
      page1Text: 'R2-01 Page One',
      page2Text: 'R2-01 Page Two',
    });
    const ver1Sha = sha256Buffer(ver1Bytes);
    const ver2Sha = sha256Buffer(ver2Bytes);
    const preBackupSessionToken = randomBytes(32).toString('base64url');
    const overdueJobId = randomUUID();
    const overdueDeliveryId = randomUUID();
    const overdueExportJobId = randomUUID();

    const srcPrisma = makePrisma(src53DbUrl);
    try {
      const hashed = await hashPassword(ownerPassword);
      const encTotpSecret = await symmetricEncrypt({
        key: betterAuthSecret,
        data: `base32:${ownerTotpSecret}`,
      });
      const encBackupCodes = await symmetricEncrypt({
        key: betterAuthSecret,
        data: JSON.stringify(ownerBackupCodes),
      });

      await srcPrisma.user.create({
        data: {
          id: ownerId,
          name: 'مالك تجربة الترقية 53 إلى 54',
          email: ownerEmail,
          emailVerified: true,
          role: 'OWNER',
          twoFactorEnabled: true,
          credentialVersion: 1,
        },
      });
      await srcPrisma.account.create({
        data: {
          id: randomUUID(),
          userId: ownerId,
          providerId: 'credential',
          accountId: ownerId,
          password: hashed,
        },
      });
      await srcPrisma.twoFactor.create({
        data: {
          id: randomUUID(),
          userId: ownerId,
          secret: encTotpSecret,
          backupCodes: encBackupCodes,
          verified: true,
        },
      });
      await srcPrisma.officeBootstrap.upsert({
        where: { id: 'singleton' },
        create: { id: 'singleton', isClosed: true, closedAt: new Date(), ownerId },
        update: { isClosed: true, closedAt: new Date(), ownerId },
      });
      await srcPrisma.session.create({
        data: {
          id: randomUUID(),
          userId: ownerId,
          token: preBackupSessionToken,
          expiresAt: new Date(Date.now() + 12 * 3600_000),
        },
      });
      await srcPrisma.verification.create({
        data: {
          id: randomUUID(),
          identifier: `stale-r201-${tag}`,
          value: 'stale-token-value',
          expiresAt: new Date(Date.now() + 3600_000),
        },
      });

      await srcPrisma.party.createMany({
        data: [
          {
            id: party1Id,
            kind: 'PERSON',
            name: 'موكل أول R201',
            nameNormalized: 'موكل اول r201',
            createdById: ownerId,
            updatedById: ownerId,
          },
          {
            id: party2Id,
            kind: 'PERSON',
            name: 'موكل ثان R201',
            nameNormalized: 'موكل ثان r201',
            createdById: ownerId,
            updatedById: ownerId,
          },
        ],
      });

      const encOld = encryptPartyIdentity({
        plaintext: idOldPlain,
        partyId: party1Id,
        identificationType: 'NATIONAL_ID',
        keyId: kOldId,
        overrideKey: kOldHex,
      });
      const encCur = encryptPartyIdentity({
        plaintext: idCurPlain,
        partyId: party2Id,
        identificationType: 'NATIONAL_ID',
        keyId: kCurId,
        overrideKey: kCurHex,
      });
      await srcPrisma.partyIdentity.createMany({
        data: [
          {
            id: randomUUID(),
            partyId: party1Id,
            identificationType: 'NATIONAL_ID',
            ciphertext: encOld.ciphertext,
            iv: encOld.iv,
            authTag: encOld.authTag,
            keyId: encOld.keyId,
            encryptionVersion: encOld.encryptionVersion,
            lastFour: encOld.lastFour,
            createdById: ownerId,
          },
          {
            id: randomUUID(),
            partyId: party2Id,
            identificationType: 'NATIONAL_ID',
            ciphertext: encCur.ciphertext,
            iv: encCur.iv,
            authTag: encCur.authTag,
            keyId: encCur.keyId,
            encryptionVersion: encCur.encryptionVersion,
            lastFour: encCur.lastFour,
            createdById: ownerId,
          },
        ],
      });

      await srcPrisma.matter.create({
        data: {
          id: matterId,
          fileCode: `R201-${tag.slice(-6)}`,
          title: 'قضية استعادة الإصدار السابق 53 إلى 54',
          kind: 'LITIGATION',
          status: 'ACTIVE',
          createdById: ownerId,
          updatedById: ownerId,
        },
      });
      await srcPrisma.matterParty.create({
        data: {
          id: mpId,
          matterId,
          partyId: party1Id,
          role: 'CLIENT',
          billingEnabled: true,
          isPrimaryContact: true,
          createdById: ownerId,
          updatedById: ownerId,
        },
      });
      await srcPrisma.court.create({
        data: {
          id: courtId,
          name: 'محكمة القاهرة الابتدائية',
          nameNormalized: 'محكمه القاهره الابتدائيه',
          createdById: ownerId,
          updatedById: ownerId,
        },
      });
      await srcPrisma.proceeding.create({
        data: {
          id: procId,
          matterId,
          courtId,
          instance: 'FIRST_INSTANCE',
          status: 'ACTIVE',
          createdById: ownerId,
          updatedById: ownerId,
        },
      });
      await srcPrisma.hearing.create({
        data: {
          id: hearingId,
          proceedingId: procId,
          hearingDate: new Date('2026-10-30T00:00:00.000Z'),
          status: 'SCHEDULED',
          createdById: ownerId,
          updatedById: ownerId,
        },
      });

      const feeRecAccId = randomUUID();
      const feeBasisAccId = randomUUID();
      const cashAccId = randomUUID();
      const expRecAccId = randomUUID();
      const advAccId = randomUUID();
      await srcPrisma.moneyAccount.createMany({
        data: [
          { id: feeRecAccId, type: 'FEE_RECEIVABLE', matterId, clientMatterPartyId: mpId },
          { id: feeBasisAccId, type: 'FEE_BASIS', matterId, clientMatterPartyId: mpId },
          { id: cashAccId, type: 'CASH_CLEARING', cashMethod: 'CASH' },
          { id: expRecAccId, type: 'EXPENSE_RECEIVABLE', matterId, clientMatterPartyId: mpId },
          { id: advAccId, type: 'CLIENT_ADVANCE', matterId, clientMatterPartyId: mpId },
        ],
      });
      const txFeeId = randomUUID();
      const txPayId = randomUUID();
      const txExpId = randomUUID();
      const txAdvId = randomUUID();
      const feeDebitLineId = randomUUID();
      const payCreditLineId = randomUUID();
      const expDebitLineId = randomUUID();
      const feeAgreementId = randomUUID();
      await srcPrisma.$transaction(async (tx) => {
        await tx.moneyTransaction.createMany({
          data: [
            {
              id: txFeeId,
              kind: 'FEE_CHARGE',
              status: 'DRAFT',
              transactionDate: new Date('2026-10-01T00:00:00.000Z'),
              totalAmountPiastres: 1_500_000n,
              description: 'أتعاب محاماة متفق عليها R201',
              matterId,
              createdById: ownerId,
            },
            {
              id: txPayId,
              kind: 'FEE_PAYMENT',
              status: 'DRAFT',
              transactionDate: new Date('2026-10-02T00:00:00.000Z'),
              totalAmountPiastres: 500_000n,
              paymentMethod: 'CASH',
              description: 'دفعة من الأتعاب R201',
              matterId,
              payerPartyId: party1Id,
              createdById: ownerId,
            },
            {
              id: txExpId,
              kind: 'REIMBURSABLE_EXPENSE',
              status: 'DRAFT',
              transactionDate: new Date('2026-10-03T00:00:00.000Z'),
              totalAmountPiastres: 120_000n,
              paymentMethod: 'CASH',
              description: 'رسوم قضائية مستردة R201',
              matterId,
              createdById: ownerId,
            },
            {
              id: txAdvId,
              kind: 'ADVANCE_RECEIPT',
              status: 'DRAFT',
              transactionDate: new Date('2026-10-04T00:00:00.000Z'),
              totalAmountPiastres: 200_000n,
              paymentMethod: 'CASH',
              description: 'أمانة مصروفات مستقلة R201',
              matterId,
              payerPartyId: party1Id,
              createdById: ownerId,
            },
          ],
        });
        await tx.moneyLine.createMany({
          data: [
            { id: feeDebitLineId, transactionId: txFeeId, accountId: feeRecAccId, side: 'DEBIT', amountPiastres: 1_500_000n, matterId, clientMatterPartyId: mpId },
            { id: randomUUID(), transactionId: txFeeId, accountId: feeBasisAccId, side: 'CREDIT', amountPiastres: 1_500_000n, matterId, clientMatterPartyId: mpId },
            { id: randomUUID(), transactionId: txPayId, accountId: cashAccId, side: 'DEBIT', amountPiastres: 500_000n },
            { id: payCreditLineId, transactionId: txPayId, accountId: feeRecAccId, side: 'CREDIT', amountPiastres: 500_000n, matterId, clientMatterPartyId: mpId },
            { id: expDebitLineId, transactionId: txExpId, accountId: expRecAccId, side: 'DEBIT', amountPiastres: 120_000n, matterId, clientMatterPartyId: mpId },
            { id: randomUUID(), transactionId: txExpId, accountId: cashAccId, side: 'CREDIT', amountPiastres: 120_000n },
            { id: randomUUID(), transactionId: txAdvId, accountId: cashAccId, side: 'DEBIT', amountPiastres: 200_000n },
            { id: randomUUID(), transactionId: txAdvId, accountId: advAccId, side: 'CREDIT', amountPiastres: 200_000n, matterId, clientMatterPartyId: mpId },
          ],
        });
        await tx.moneyTransaction.updateMany({
          where: { id: { in: [txFeeId, txPayId, txExpId, txAdvId] } },
          data: { status: 'POSTED', postedById: ownerId, postedAt: new Date('2026-10-04T12:00:00.000Z') },
        });
        await tx.moneyAllocation.create({
          data: {
            id: randomUUID(),
            settlementLineId: payCreditLineId,
            receivableLineId: feeDebitLineId,
            amountPiastres: 500_000n,
            action: 'APPLY',
            createdById: ownerId,
          },
        });
        await tx.feeAgreement.create({
          data: {
            id: feeAgreementId,
            matterId,
            clientMatterPartyId: mpId,
            description: 'اتفاق أتعاب محاماة R201',
            chargingMethod: 'FIXED',
            status: 'APPROVED',
            totalAmountPiastres: 1_500_000n,
            currency: 'EGP',
            agreementDate: new Date('2026-10-01T00:00:00.000Z'),
            approvedAt: new Date('2026-10-01T12:00:00.000Z'),
            approvedById: ownerId,
            approvedTransactionId: txFeeId,
            createdById: ownerId,
            updatedById: ownerId,
          },
        });
        await tx.feeCharge.create({
          data: {
            id: randomUUID(),
            feeAgreementId,
            matterId,
            clientMatterPartyId: mpId,
            installmentNumber: 1,
            description: 'قسط أتعاب R201',
            amountPiastres: 1_500_000n,
            currency: 'EGP',
            receivableLineId: feeDebitLineId,
            createdById: ownerId,
          },
        });
        await tx.expense.create({
          data: {
            id: randomUUID(),
            expenseGroupId: randomUUID(),
            matterId,
            clientMatterPartyId: mpId,
            description: 'رسوم قضائية مستردة R201',
            category: 'COURT_FEES',
            expenseDate: new Date('2026-10-03T00:00:00.000Z'),
            amountPiastres: 120_000n,
            currency: 'EGP',
            funding: 'LAWYER',
            reimbursable: true,
            transactionId: txExpId,
            ledgerLineId: expDebitLineId,
            createdById: ownerId,
          },
        });
      });

      fs.mkdirSync(path.join(srcReadyRoot, 'docs', docId), { recursive: true });
      fs.writeFileSync(path.join(srcReadyRoot, ver1Key), ver1Bytes);
      fs.writeFileSync(path.join(srcReadyRoot, ver2Key), ver2Bytes);

      await srcPrisma.document.create({
        data: {
          id: docId,
          matterId,
          title: 'مذكرة متعددة الصفحات R201',
          titleNormalized: 'مذكره متعدده الصفحات r201',
          documentType: 'MEMORANDUM',
          createdById: ownerId,
          updatedById: ownerId,
        },
      });
      await srcPrisma.documentVersion.createMany({
        data: [
          {
            id: ver1Id,
            documentId: docId,
            versionNumber: 1,
            objectKey: ver1Key,
            originalFilename: 'r201-v1.pdf',
            declaredMime: 'application/pdf',
            detectedMime: 'application/pdf',
            sizeBytes: ver1Bytes.length,
            sha256: ver1Sha,
            uploadStatus: 'READY',
            scanStatus: 'NOT_SCANNED_POLICY',
            createdById: ownerId,
          },
          {
            id: ver2Id,
            documentId: docId,
            versionNumber: 2,
            objectKey: ver2Key,
            originalFilename: 'r201-v2.pdf',
            declaredMime: 'application/pdf',
            detectedMime: 'application/pdf',
            sizeBytes: ver2Bytes.length,
            sha256: ver2Sha,
            uploadStatus: 'READY',
            scanStatus: 'NOT_SCANNED_POLICY',
            createdById: ownerId,
          },
        ],
      });
      await srcPrisma.document.update({
        where: { id: docId },
        data: { currentVersionId: ver2Id },
      });

      await srcPrisma.jobRun.create({
        data: {
          id: overdueJobId,
          jobType: 'REMINDER_DELIVERY',
          sourceType: 'Hearing',
          sourceId: hearingId,
          scheduledAt: new Date(Date.now() - 2 * 3600_000),
          availableAt: new Date(Date.now() - 2 * 3600_000),
          status: 'PENDING',
          deduplicationKey: `r201-overdue-${hearingId}`,
          payload: { sourceVersion: 1 },
        },
      });
      await srcPrisma.reminderDelivery.create({
        data: {
          id: overdueDeliveryId,
          sourceType: 'Hearing',
          sourceId: hearingId,
          ruleKey: 'offset_1',
          scheduledAt: new Date(Date.now() - 2 * 3600_000),
          recipientUserId: ownerId,
          status: 'PENDING',
          title: 'تذكير متأخر R201',
          body: 'محتوى تجريبي',
          matterId,
          jobRunId: overdueJobId,
        },
      });
      await srcPrisma.exportJob.create({
        data: {
          id: overdueExportJobId,
          reportType: 'CLIENT_STATEMENT',
          format: 'PDF',
          status: 'QUEUED',
          requestedById: ownerId,
          requestedByName: 'مالك تجربة الترقية 53 إلى 54',
          scope: {},
          filterSummary: 'r201-queued-export',
        },
      });
    } finally {
      await srcPrisma.$disconnect().catch(() => {});
    }

    // Independent pre-backup oracle
    const oracle = {
      hearingDate: '2026-10-30',
      feesTotalPiastres: '1500000',
      feesPaidPiastres: '500000',
      feesDuePiastres: '1000000',
      expensesDuePiastres: '120000',
      advanceAvailablePiastres: '200000',
      identities: { [kOldId]: idOldPlain, [kCurId]: idCurPlain },
      pdfV1Sha256: ver1Sha,
      pdfV2Sha256: ver2Sha,
    };

    // Dynamically import materialized 6c7730e run-backup.mjs
    const prevBackupMod = (await import(pathToFileURL(producer.runBackupPath).href)) as {
      runCoordinatedBackup: (opts: Record<string, unknown>) => Promise<Record<string, unknown>>;
    };
    for (const k of ownedEnvKeys) {
      if (k.includes('RESTORE_MODE') || k === 'LAWOFFICE_ENV_FILE') delete process.env[k];
    }
    const bkpRes = await prevBackupMod.runCoordinatedBackup({
      databaseUrl: src53DbUrl,
      storageRoot: srcStorageRoot,
      resticRepo: verifiedRepo,
      resticPassword,
      markerPath,
      repositoryTarget: 'LOCAL',
      appReleaseVersion: PREV_APP_RELEASE_VERSION,
      gitRevision: PREV_GIT_REVISION,
      nextBuildId: PREV_NEXT_BUILD_ID,
      buildArtifactSha256: PREV_BUILD_ARTIFACT_SHA256,
      verifyReadData: true,
    });
    expect(bkpRes.ok).toBe(true);
    const snapshotId = String(bkpRes.resticSnapshotId);
    const backupId = String(bkpRes.backupId);
    expect(snapshotId).toMatch(/^[0-9a-f]{64}$/);
    expect(bkpRes.schemaMigrationCount).toBe(53);
    expect(bkpRes.latestMigrationName).toBe(PREV_RELEASE_6C7730E_LATEST_MIGRATION);
    expect(bkpRes.appReleaseVersion).toBe(PREV_APP_RELEASE_VERSION);
    expect(bkpRes.gitRevision).toBe(PREV_GIT_REVISION);

    // -------------------------------------------------------------------------
    // Phase 1: Standard clean restore 53 -> 53 under RESTORE_MODE=true (NO waiver)
    // -------------------------------------------------------------------------
    process.env.RESTORE_MODE = 'true';
    const drillId = `drill-r201-53-${tag}`;
    const rstRes = (await runCleanRestore({
      targetDbUrl: dst53DbUrl,
      sourceDbUrl: src53DbUrl,
      targetStorageRoot: dstStorageRoot,
      resticRepo: verifiedRepo,
      resticPassword,
      snapshotId,
      escrowBundlePath: escrowFullPath,
      escrowPassphrase,
      drillId,
    })) as Record<string, unknown>;

    expect(rstRes.ok).toBe(true);
    expect(rstRes.status).toBe('STARTED');
    expect(rstRes.recoveryMode).toBe('STANDARD_RECOVERY');
    expect(rstRes.legacyReleaseMetadataWaived).toBe(false);
    expect(rstRes.originalSchemaMigrationCount).toBe(53);
    expect(rstRes.originalLatestMigrationName).toBe(PREV_RELEASE_6C7730E_LATEST_MIGRATION);
    expect(rstRes.destinationSchemaMigrationCount).toBe(53);
    expect(rstRes.destinationLatestMigrationName).toBe(PREV_RELEASE_6C7730E_LATEST_MIGRATION);
    expect(rstRes.destinationSchemaUpgraded).toBe(false);
    expect(rstRes.destinationAppliedMigrations).toEqual([]);
    expect(rstRes.appReleaseVersion).toBe(PREV_APP_RELEASE_VERSION);
    expect(rstRes.gitRevision).toBe(PREV_GIT_REVISION);
    expect(rstRes.nextBuildId).toBe(PREV_NEXT_BUILD_ID);
    expect(rstRes.buildArtifactSha256).toBe(PREV_BUILD_ARTIFACT_SHA256);
    expect(rstRes.reconciledInheritedGate).toBe(true);
    expect(Number(rstRes.revokedSessionsCount)).toBeGreaterThanOrEqual(1);

    const dst53Check = await queryMigrationSummary(dst53DbUrl);
    expect(dst53Check.names).toHaveLength(53);
    expect(dst53Check.hasPasskeyTable).toBe(false);
    expect((await queryMigrationSummary(src53DbUrl)).hasPasskeyTable).toBe(false);

    // -------------------------------------------------------------------------
    // Phase 2: Pre-upgrade verification & negative certification probes on 53-mig DB
    // -------------------------------------------------------------------------
    process.env.TEST_DATABASE_URL = dst53DbUrl;
    process.env.BETTER_AUTH_URL = TEST_ORIGIN;
    process.env.PASSKEY_RP_ID = TEST_RP_ID;
    process.env.PASSKEY_ALLOWED_ORIGINS = TEST_ORIGIN;
    getEnv(true);
    await clearGlobalSingletons();

    const preBackupCookie = makeCookieHeader(
      'better-auth.session_token',
      preBackupSessionToken,
      betterAuthSecret
    );
    await expect(
      requireActor({ headers: new Headers({ cookie: preBackupCookie }) })
    ).rejects.toBeInstanceOf(AuthenticationError);

    const dstPrisma53 = makePrisma(dst53DbUrl);
    try {
      expect(await dstPrisma53.verification.count()).toBe(0);
      expect(await dstPrisma53.session.count()).toBe(0);

      // Password + TOTP login succeeds on 53-mig DB
      const login1 = await postAuth('/api/auth/sign-in/email', {
        email: ownerEmail,
        password: ownerPassword,
      });
      expect(login1.status).toBe(200);
      const tfCookie1 = mergeCookies('', login1);
      const totp1 = await postAuth(
        '/api/auth/two-factor/verify-totp',
        { code: await generateTotpCode(ownerTotpSecret) },
        tfCookie1
      );
      expect(totp1.status).toBe(200);
      const authedCookie1 = mergeCookies(tfCookie1, totp1);
      const vs1 = await viewSessionGET(
        new Request(`${TEST_ORIGIN}/api/auth/view-session`, {
          headers: { cookie: authedCookie1, host: new URL(TEST_ORIGIN).host },
        })
      );
      expect(vs1.status).toBe(200);

      // Single-use recovery code succeeds & reuse is rejected
      const loginRc = await postAuth('/api/auth/sign-in/email', {
        email: ownerEmail,
        password: ownerPassword,
      });
      expect(loginRc.status).toBe(200);
      const tfCookieRc = mergeCookies('', loginRc);
      const rcOk = await postAuth(
        '/api/auth/two-factor/verify-backup-code',
        { code: ownerBackupCodes[0] },
        tfCookieRc
      );
      expect(rcOk.status).toBe(200);

      const loginRcReuse = await postAuth('/api/auth/sign-in/email', {
        email: ownerEmail,
        password: ownerPassword,
      });
      expect(loginRcReuse.status).toBe(200);
      const tfCookieRcReuse = mergeCookies('', loginRcReuse);
      const rcReuse = await postAuth(
        '/api/auth/two-factor/verify-backup-code',
        { code: ownerBackupCodes[0] },
        tfCookieRcReuse
      );
      expect([400, 401]).toContain(rcReuse.status);

      // Dual-key identity decryption matches oracle
      const idRows = await dstPrisma53.partyIdentity.findMany();
      expect(idRows).toHaveLength(2);
      for (const row of idRows) {
        const plain = decryptPartyIdentity({
          ciphertext: row.ciphertext,
          iv: row.iv,
          authTag: row.authTag,
          keyId: row.keyId,
          encryptionVersion: row.encryptionVersion,
          partyId: row.partyId,
          identificationType: row.identificationType,
          overrideKeys: { [kOldId]: kOldHex, [kCurId]: kCurHex },
        });
        expect(plain).toBe(oracle.identities[row.keyId as keyof typeof oracle.identities]);
      }

      // Hearing date, PDF hashes, financial totals match oracle
      const hearing = await dstPrisma53.hearing.findUnique({ where: { id: hearingId } });
      expect(hearing?.hearingDate.toISOString().slice(0, 10)).toBe(oracle.hearingDate);

      expect(sha256Buffer(fs.readFileSync(path.join(dstStorageRoot, 'ready', ver1Key)))).toBe(oracle.pdfV1Sha256);
      expect(sha256Buffer(fs.readFileSync(path.join(dstStorageRoot, 'ready', ver2Key)))).toBe(oracle.pdfV2Sha256);

      const txns = await dstPrisma53.moneyTransaction.findMany();
      const feesTotal = txns.filter((t) => t.kind === 'FEE_CHARGE').reduce((s, t) => s + t.totalAmountPiastres, 0n);
      const feesPaid = txns.filter((t) => t.kind === 'FEE_PAYMENT').reduce((s, t) => s + t.totalAmountPiastres, 0n);
      const expensesDue = txns.filter((t) => t.kind === 'REIMBURSABLE_EXPENSE').reduce((s, t) => s + t.totalAmountPiastres, 0n);
      const advanceAvailable = txns.filter((t) => t.kind === 'ADVANCE_RECEIPT').reduce((s, t) => s + t.totalAmountPiastres, 0n);
      expect(feesTotal.toString()).toBe(oracle.feesTotalPiastres);
      expect(feesPaid.toString()).toBe(oracle.feesPaidPiastres);
      expect((feesTotal - feesPaid).toString()).toBe(oracle.feesDuePiastres);
      expect(expensesDue.toString()).toBe(oracle.expensesDuePiastres);
      expect(advanceAvailable.toString()).toBe(oracle.advanceAvailablePiastres);

      // Worker, reminder, export, cleanup ticks all 0 claimed/deleted in RESTORE_MODE=true
      const localStorage = createLocalDocumentStorage(dstStorageRoot);
      const remTick = await runReminderWorkerTick({ prismaClient: dstPrisma53, workerId: 'r201-p2' });
      expect(remTick.restoreMode).toBe(true);
      expect(remTick.claimedCount).toBe(0);
      expect(remTick.deliveredCount).toBe(0);

      const expTick = await runExportWorkerTick({ prisma: dstPrisma53, workerId: 'r201-p2' });
      expect(expTick.restoreMode).toBe(true);
      expect(expTick.claimedCount).toBe(0);

      const expClean = await cleanupExpiredExports({ prisma: dstPrisma53, storageRoot: dstStorageRoot });
      expect(expClean.restoreMode).toBe(true);
      expect(expClean.deletedFilesCount).toBe(0);

      const impClean = await cleanupExpiredImportStaging({ prismaOverride: dstPrisma53 });
      expect(impClean.restoreMode).toBe(true);
      expect(impClean.deletedFilesCount).toBe(0);

      const upClean = await cleanupExpiredUploadAttempts(localStorage, { prismaOverride: dstPrisma53 });
      expect(upClean.skipped).toBe(true);
      expect(upClean.reason).toBe('RESTORE_MODE');

      const docClean = await reconcileAndCleanupDocumentStorage(localStorage, { prismaOverride: dstPrisma53 });
      expect(docClean.skipped).toBe(true);
      expect(docClean.reason).toBe('RESTORE_MODE');

      // Backups & retention blocked with RESTORE_MODE_ACTIVE
      await expect(
        runCoordinatedBackup({
          databaseUrl: dst53DbUrl,
          storageRoot: dstStorageRoot,
          resticRepo: verifiedRepo,
          resticPassword,
          repositoryTarget: 'LOCAL',
        })
      ).rejects.toThrow(/RESTORE_MODE_ACTIVE/);
      expect(() =>
        runRetentionPolicy({
          resticRepo: verifiedRepo,
          resticPassword,
          dryRun: true,
        })
      ).toThrow(/RESTORE_MODE_ACTIVE/);

      // Certification negative probes using separate probe drill rows (main drill stays STARTED)
      const baseObservedProof = {
        preBackupSessionRejected: { status: 401 },
        ownerTotpLogin: { ok: true, protectedStatus: 200, restoreModeObserved: true },
        recoveryCodeLogin: { ok: true, reuseRejectedStatus: rcReuse.status },
        identitiesVerified: { count: 2, keyIdsVerified: [kCurId, kOldId] },
        hearingDateVerified: { expectedDate: oracle.hearingDate, observedDate: oracle.hearingDate },
        multipagePdfVerified: { pageCount: 2, sha256Matched: true, historicalVersionVerified: true },
        financeStatementVerified: {
          matched: true,
          feesTotalPiastres: oracle.feesTotalPiastres,
          feesPaidPiastres: oracle.feesPaidPiastres,
          feesDuePiastres: oracle.feesDuePiastres,
          expensesDuePiastres: oracle.expensesDuePiastres,
          advanceAvailablePiastres: oracle.advanceAvailablePiastres,
        },
        workerBlockedVerified: {
          reminderClaimed: 0,
          reminderDelivered: 0,
          exportClaimed: 0,
          cleanupDeleted: 0,
          backupBlockedRestoreMode: true,
          retentionBlockedRestoreMode: true,
        },
      };
      const validRelProof = {
        buildVerified: true,
        observedAppReleaseVersion: PREV_APP_RELEASE_VERSION,
        observedGitRevision: PREV_GIT_REVISION,
        observedNextBuildId: PREV_NEXT_BUILD_ID,
        observedBuildArtifactSha256: PREV_BUILD_ARTIFACT_SHA256,
      };

      const cloneProbeDrill = async (probeDrillId: string) => {
        const c = new Client({ connectionString: dst53DbUrl });
        await c.connect();
        try {
          await c.query(
            `INSERT INTO "restore_verification_record" (
               "id", "drill_id", "backup_id", "restic_snapshot_id", "status",
               "verified_at", "snapshot_consistent_at", "incident_at", "host_ready_at",
               "restore_started_at", "recovery_completed_at", "rpo_gap_seconds", "rto_duration_seconds",
               "manifest_file_count", "verified_file_count", "identities_verified_count",
               "old_sessions_revoked", "jobs_blocked_verified", "error_code", "created_at"
             )
             SELECT $1, $2, "backup_id", "restic_snapshot_id", 'STARTED'::"RestoreDrillStatus",
                    NULL, "snapshot_consistent_at", "incident_at", "host_ready_at",
                    "restore_started_at", NULL, NULL, NULL,
                    "manifest_file_count", "verified_file_count", "identities_verified_count",
                    false, false, NULL, CURRENT_TIMESTAMP
             FROM "restore_verification_record" WHERE "drill_id" = $3`,
            [randomUUID(), probeDrillId, drillId]
          );
          await c.query(
            `INSERT INTO "restore_drill_evidence" (
               "id", "drill_id", "script_duration_seconds",
               "rpo_target_met", "rto_target_met",
               "app_login_verified", "recovery_code_verified",
               "old_session_rejected_verified", "pdf_and_finance_verified",
               "event_timestamp", "created_at", "updated_at"
             )
             SELECT $1, $2, "script_duration_seconds", NULL, NULL,
                    false, false, false, false,
                    "event_timestamp", CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
             FROM "restore_drill_evidence" WHERE "drill_id" = $3`,
            [randomUUID(), probeDrillId, drillId]
          );
          await c.query(
            `INSERT INTO "restore_drill_stage_timing" (
               "id", "drill_id", "stage1_completed_at",
               "script_duration_ms", "script_duration_seconds",
               "manifest_app_release_version", "manifest_git_revision",
               "manifest_next_build_id", "manifest_build_artifact_sha256",
               "legacy_release_metadata_waived", "created_at"
             )
             SELECT $1, $2, "stage1_completed_at",
                    "script_duration_ms", "script_duration_seconds",
                    "manifest_app_release_version", "manifest_git_revision",
                    "manifest_next_build_id", "manifest_build_artifact_sha256",
                    "legacy_release_metadata_waived", CURRENT_TIMESTAMP
             FROM "restore_drill_stage_timing" WHERE "drill_id" = $3`,
            [randomUUID(), probeDrillId, drillId]
          );
        } finally {
          await c.end().catch(() => {});
        }
      };

      const certProbeCases: Array<{
        id: string;
        observed: Record<string, unknown>;
        expectedPattern: RegExp;
      }> = [
        {
          id: `probe-rev-${tag}`,
          observed: {
            ...baseObservedProof,
            releaseIdentityVerified: { ...validRelProof, observedGitRevision: MISMATCHED_GIT_REVISION },
          },
          expectedPattern: /RELEASE_IDENTITY_MISMATCH/,
        },
        {
          id: `probe-bvf-${tag}`,
          observed: {
            ...baseObservedProof,
            releaseIdentityVerified: { ...validRelProof, buildVerified: false },
          },
          expectedPattern: /STALE_BUILD_ARTIFACT/,
        },
        {
          id: `probe-bsha-${tag}`,
          observed: {
            ...baseObservedProof,
            releaseIdentityVerified: { ...validRelProof, observedBuildArtifactSha256: WRONG_BUILD_ARTIFACT_SHA256 },
          },
          expectedPattern: /STALE_BUILD_ARTIFACT/,
        },
        {
          id: `probe-bare-${tag}`,
          observed: { verified: true },
          expectedPattern: /CERTIFICATION_/,
        },
      ];

      const rejectedProbeCodes: string[] = [];
      for (const pc of certProbeCases) {
        await cloneProbeDrill(pc.id);
        let caughtErr: unknown = null;
        try {
          await certifyRestoredEnvironment({
            targetDbUrl: dst53DbUrl,
            drillId: pc.id,
            observedVerification: pc.observed,
          });
        } catch (err) {
          caughtErr = err;
        }
        expect(caughtErr, `expected probe ${pc.id} to throw`).toBeTruthy();
        const msg = caughtErr instanceof Error ? caughtErr.message : String(caughtErr);
        expect(msg).toMatch(pc.expectedPattern);
        rejectedProbeCodes.push(deriveErrorCode(caughtErr));

        const probeRow = await dstPrisma53.restoreVerificationRecord.findUnique({ where: { drillId: pc.id } });
        expect(probeRow?.status).toBe('FAILED');
      }

      // Main drill is still STARTED, now certify with matching 6c7730e release identity proof
      const mainBeforeCert = await dstPrisma53.restoreVerificationRecord.findUnique({ where: { drillId } });
      expect(mainBeforeCert?.status).toBe('STARTED');

      const snapshotMs = Date.parse(String(rstRes.snapshotConsistentAt));
      const restoreStartedMs = Date.parse(String(rstRes.restoreStartedAt));
      const stage1CompletedMs = Date.parse(String(rstRes.stage1CompletedAt));
      const incidentMs = Math.min(
        restoreStartedMs,
        snapshotMs + Math.floor(Math.max(0, restoreStartedMs - snapshotMs) / 2)
      );
      const incidentAt = new Date(incidentMs).toISOString();
      const hostReadyAt = new Date(restoreStartedMs).toISOString();
      const recoveryCompletedAt = new Date(Math.max(Date.now(), stage1CompletedMs)).toISOString();

      const certOk = await certifyRestoredEnvironment({
        targetDbUrl: dst53DbUrl,
        drillId,
        observedVerification: {
          ...baseObservedProof,
          releaseIdentityVerified: validRelProof,
        },
        snapshotConsistentAt: String(rstRes.snapshotConsistentAt),
        incidentAt,
        hostReadyAt,
        restoreStartedAt: String(rstRes.restoreStartedAt),
        recoveryCompletedAt,
      });
      expect(certOk.ok).toBe(true);
      expect(certOk.status).toBe('VERIFIED');
      expect(certOk.legacyReleaseMetadataWaived).toBe(false);
      expect(certOk.appReleaseVersion).toBe(PREV_APP_RELEASE_VERSION);
      expect(certOk.gitRevision).toBe(PREV_GIT_REVISION);
      expect(certOk.nextBuildId).toBe(PREV_NEXT_BUILD_ID);
      expect(certOk.buildArtifactSha256).toBe(PREV_BUILD_ARTIFACT_SHA256);

      // -----------------------------------------------------------------------
      // Phase 3: Controlled destination-only upgrade 53 -> 54
      // -----------------------------------------------------------------------
      const pendingPlan = verifyReviewedPendingMigrations({
        appliedMigrationNames: dst53Check.names,
        expectedBaseMigrationCount: 53,
        expectedBaseLatestMigration: PREV_RELEASE_6C7730E_LATEST_MIGRATION,
      });
      expect(pendingPlan.pendingMigrations).toEqual([PASSKEY_MIGRATION]);
      expect(pendingPlan.expectedUpgradedCount).toBe(54);
      expect(pendingPlan.expectedLatestMigrationName).toBe(PASSKEY_MIGRATION);

      const upgRes = await runControlledDestinationUpgrade({
        targetDbUrl: dst53DbUrl,
        sourceDbUrl: src53DbUrl,
        expectedBaseMigrationCount: 53,
        expectedBaseLatestMigration: PREV_RELEASE_6C7730E_LATEST_MIGRATION,
      });
      expect(upgRes.ok).toBe(true);
      expect(upgRes.originalSchemaMigrationCount).toBe(53);
      expect(upgRes.originalLatestMigrationName).toBe(PREV_RELEASE_6C7730E_LATEST_MIGRATION);
      expect(upgRes.destinationSchemaMigrationCount).toBe(54);
      expect(upgRes.destinationLatestMigrationName).toBe(PASSKEY_MIGRATION);
      expect(upgRes.appliedMigrations).toEqual([PASSKEY_MIGRATION]);
      expect(upgRes.destinationSchemaUpgraded).toBe(true);

      // Source 53-migration DB must remain untouched
      const src53After = await queryMigrationSummary(src53DbUrl);
      expect(src53After.names).toHaveLength(53);
      expect(src53After.hasPasskeyTable).toBe(false);

      // -----------------------------------------------------------------------
      // Phase 4: Post-upgrade verification & full Passkey lifecycle on dst54
      // -----------------------------------------------------------------------
      const dst54Check = await queryMigrationSummary(dst53DbUrl);
      const repoOrdered = readOrderedRepoMigrations(path.join(REPO_ROOT, 'prisma', 'migrations'));
      expect(dst54Check.names).toHaveLength(54);
      expect(dst54Check.incompleteCount).toBe(0);
      expect(dst54Check.names).toEqual(repoOrdered);
      expect(dst54Check.names[53]).toBe(PASSKEY_MIGRATION);
      expect(dst54Check.hasPasskeyTable).toBe(true);

      // Verify passkey FK (ON DELETE CASCADE) & indexes + 0 fabricated passkeys
      const pgCheck = new Client({ connectionString: dst53DbUrl });
      await pgCheck.connect();
      try {
        const fkRes = await pgCheck.query(
          `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'passkey_userId_fkey'`
        );
        expect(fkRes.rows).toHaveLength(1);
        expect(String(fkRes.rows[0]?.def)).toContain('REFERENCES "user"(id)');
        expect(String(fkRes.rows[0]?.def)).toContain('ON DELETE CASCADE');

        const idxRes = await pgCheck.query(
          `SELECT indexname FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'passkey' ORDER BY indexname ASC`
        );
        const idxNames = idxRes.rows.map((r) => String(r.indexname));
        expect(idxNames).toContain('passkey_credentialID_key');
        expect(idxNames).toContain('passkey_userId_idx');

        const pkCnt = await pgCheck.query(`SELECT COUNT(*)::int AS cnt FROM "passkey"`);
        expect(pkCnt.rows[0]?.cnt).toBe(0);

        // Verify original restore_verification_record & restore_drill_stage_timing preserved
        const mainRec = await pgCheck.query(
          `SELECT "status"::text AS status, "backup_id", "restic_snapshot_id"
           FROM "restore_verification_record" WHERE "drill_id" = $1`,
          [drillId]
        );
        expect(mainRec.rows[0]?.status).toBe('VERIFIED');
        expect(mainRec.rows[0]?.backup_id).toBe(backupId);
        expect(mainRec.rows[0]?.restic_snapshot_id).toBe(snapshotId);

        const mainTiming = await pgCheck.query(
          `SELECT "manifest_app_release_version", "manifest_git_revision", "manifest_next_build_id",
                  "manifest_build_artifact_sha256", "legacy_release_metadata_waived"
           FROM "restore_drill_stage_timing" WHERE "drill_id" = $1`,
          [drillId]
        );
        expect(mainTiming.rows[0]?.manifest_app_release_version).toBe(PREV_APP_RELEASE_VERSION);
        expect(mainTiming.rows[0]?.manifest_git_revision).toBe(PREV_GIT_REVISION);
        expect(mainTiming.rows[0]?.manifest_next_build_id).toBe(PREV_NEXT_BUILD_ID);
        expect(mainTiming.rows[0]?.manifest_build_artifact_sha256).toBe(PREV_BUILD_ARTIFACT_SHA256);
        expect(mainTiming.rows[0]?.legacy_release_metadata_waived).toBe(false);
      } finally {
        await pgCheck.end().catch(() => {});
      }

      // Domain, finance, identity decryption, and PDF hashes remain intact after upgrade
      expect((await dstPrisma53.hearing.findUnique({ where: { id: hearingId } }))?.hearingDate.toISOString().slice(0, 10)).toBe(oracle.hearingDate);
      expect(sha256Buffer(fs.readFileSync(path.join(dstStorageRoot, 'ready', ver1Key)))).toBe(oracle.pdfV1Sha256);
      expect(sha256Buffer(fs.readFileSync(path.join(dstStorageRoot, 'ready', ver2Key)))).toBe(oracle.pdfV2Sha256);

      const postIdRows = await dstPrisma53.partyIdentity.findMany();
      expect(postIdRows).toHaveLength(2);
      for (const row of postIdRows) {
        expect(
          decryptPartyIdentity({
            ciphertext: row.ciphertext,
            iv: row.iv,
            authTag: row.authTag,
            keyId: row.keyId,
            encryptionVersion: row.encryptionVersion,
            partyId: row.partyId,
            identificationType: row.identificationType,
            overrideKeys: { [kOldId]: kOldHex, [kCurId]: kCurHex },
          })
        ).toBe(oracle.identities[row.keyId as keyof typeof oracle.identities]);
      }

      const postTxns = await dstPrisma53.moneyTransaction.findMany();
      expect(postTxns.filter((t) => t.kind === 'FEE_CHARGE').reduce((s, t) => s + t.totalAmountPiastres, 0n).toString()).toBe(oracle.feesTotalPiastres);
      expect(postTxns.filter((t) => t.kind === 'FEE_PAYMENT').reduce((s, t) => s + t.totalAmountPiastres, 0n).toString()).toBe(oracle.feesPaidPiastres);
      expect(postTxns.filter((t) => t.kind === 'REIMBURSABLE_EXPENSE').reduce((s, t) => s + t.totalAmountPiastres, 0n).toString()).toBe(oracle.expensesDuePiastres);
      expect(postTxns.filter((t) => t.kind === 'ADVANCE_RECEIPT').reduce((s, t) => s + t.totalAmountPiastres, 0n).toString()).toBe(oracle.advanceAvailablePiastres);

      // Post-upgrade Auth & Passkey lifecycle (clear RESTORE_MODE to exercise normal runtime)
      delete process.env.RESTORE_MODE;
      getEnv(true);
      await clearGlobalSingletons();

      await expect(
        requireActor({ headers: new Headers({ cookie: preBackupCookie }) })
      ).rejects.toBeInstanceOf(AuthenticationError);

      // Password + TOTP login works post-upgrade
      const p4Login = await postAuth('/api/auth/sign-in/email', {
        email: ownerEmail,
        password: ownerPassword,
      });
      expect(p4Login.status).toBe(200);
      const p4Tf = mergeCookies('', p4Login);
      const p4Totp = await postAuth(
        '/api/auth/two-factor/verify-totp',
        { code: await generateTotpCode(ownerTotpSecret) },
        p4Tf
      );
      expect(p4Totp.status).toBe(200);
      const p4OwnerCookie = mergeCookies(p4Tf, p4Totp);

      // Enroll new Passkey
      const authnr = createSoftwareAuthenticator();
      const regOptRes = await getAuthEndpoint(
        `/api/auth/passkey/generate-register-options?name=${encodeURIComponent('مفتاح ما بعد الترقية')}`,
        p4OwnerCookie
      );
      expect(regOptRes.status).toBe(200);
      const regOpt = (await regOptRes.json()) as { challenge: string };
      const regCookie = mergeCookies(p4OwnerCookie, regOptRes);
      const regVerifyRes = await postAuth(
        '/api/auth/passkey/verify-registration',
        {
          response: authnr.buildRegistrationResponse(regOpt.challenge),
          name: 'مفتاح ما بعد الترقية',
        },
        regCookie
      );
      expect(regVerifyRes.status).toBe(200);
      const regBody = (await regVerifyRes.json()) as { id: string };
      const enrolledPasskeyId = regBody.id;

      const enrolledRow = await dstPrisma53.passkey.findUnique({ where: { id: enrolledPasskeyId } });
      expect(enrolledRow?.userId).toBe(ownerId);
      expect(enrolledRow?.name).toBe('مفتاح ما بعد الترقية');

      // Rename Passkey
      const renameRes = await postAuth(
        '/api/auth/passkey/update-passkey',
        { id: enrolledPasskeyId, name: 'مفتاح المكتب المحدث' },
        p4OwnerCookie
      );
      expect(renameRes.status).toBe(200);
      const renamedRow = await dstPrisma53.passkey.findUnique({ where: { id: enrolledPasskeyId } });
      expect(renamedRow?.name).toBe('مفتاح المكتب المحدث');

      // Sign out
      const signOutRes = await postAuth('/api/auth/sign-out', {}, p4OwnerCookie);
      expect(signOutRes.status).toBe(200);
      await dstPrisma53.session.deleteMany();

      // Passkey sign-in -> mandatory MFA gate (twoFactorRedirect: true & 0 sessions before MFA)
      const authOptRes = await getAuthEndpoint('/api/auth/passkey/generate-authenticate-options');
      expect(authOptRes.status).toBe(200);
      const authOpt = (await authOptRes.json()) as { challenge: string };
      const authVerifyRes = await postAuth(
        '/api/auth/passkey/verify-authentication',
        { response: authnr.buildAuthenticationResponse(authOpt.challenge) },
        mergeCookies('', authOptRes)
      );
      expect(authVerifyRes.status).toBe(200);
      const authVerifyBody = (await authVerifyRes.json()) as {
        twoFactorRedirect?: boolean;
        twoFactorMethods?: string[];
      };
      expect(authVerifyBody.twoFactorRedirect).toBe(true);
      expect(authVerifyBody.twoFactorMethods).toContain('totp');
      expect(await dstPrisma53.session.count()).toBe(0);

      // Complete TOTP -> authenticated access
      const mfaCookie = mergeCookies('', authVerifyRes);
      const totpAfterPk = await postAuth(
        '/api/auth/two-factor/verify-totp',
        { code: await generateTotpCode(ownerTotpSecret) },
        mfaCookie
      );
      expect(totpAfterPk.status).toBe(200);
      const pkFullCookie = mergeCookies(mfaCookie, totpAfterPk);
      const vsPk = await viewSessionGET(
        new Request(`${TEST_ORIGIN}/api/auth/view-session`, {
          headers: { cookie: pkFullCookie, host: new URL(TEST_ORIGIN).host },
        })
      );
      expect(vsPk.status).toBe(200);
      expect(((await vsPk.json()) as { actorId: string }).actorId).toBe(ownerId);

      // Revoke session & verify rejected
      const pkActor = await requireActor({ headers: new Headers({ cookie: pkFullCookie }) });
      const fallbackLogin = await postAuth('/api/auth/sign-in/email', {
        email: ownerEmail,
        password: ownerPassword,
      });
      expect(fallbackLogin.status).toBe(200);
      const fbTf = mergeCookies('', fallbackLogin);
      const fbTotp = await postAuth(
        '/api/auth/two-factor/verify-totp',
        { code: await generateTotpCode(ownerTotpSecret) },
        fbTf
      );
      expect(fbTotp.status).toBe(200);
      const fbCookie = mergeCookies(fbTf, fbTotp);
      const fbActor = await requireActor({ headers: new Headers({ cookie: fbCookie }) });

      await revokeSession(pkActor.sessionId, fbActor);
      await expect(
        requireActor({ headers: new Headers({ cookie: pkFullCookie }) })
      ).rejects.toBeInstanceOf(AuthenticationError);

      // Password + TOTP fallback session still valid
      const vsFb = await viewSessionGET(
        new Request(`${TEST_ORIGIN}/api/auth/view-session`, {
          headers: { cookie: fbCookie, host: new URL(TEST_ORIGIN).host },
        })
      );
      expect(vsFb.status).toBe(200);
      expect(((await vsFb.json()) as { role: string }).role).toBe('OWNER');

      // -----------------------------------------------------------------------
      // Additional Negative Probes (separate disposable DBs / bundles)
      // -----------------------------------------------------------------------
      process.env.RESTORE_MODE = 'true';
      const extractedRoot = path.join(workRoot, 'extracted-bundle');
      fs.mkdirSync(extractedRoot, { recursive: true });
      const extRes = runRestic({
        repo: verifiedRepo,
        password: resticPassword,
        mounts: [{ hostPath: extractedRoot, containerPath: '/dst', mode: 'rw' }],
        args: ['restore', snapshotId, '--target', '/dst'],
        hostArgs: ['restore', snapshotId, '--target', extractedRoot],
      });
      expect(extRes.status, extRes.stderr).toBe(0);
      const baseBundleDir = findBundleDir(extractedRoot);
      expect(baseBundleDir).toBeTruthy();

      const negativeProbeCodes: Record<string, string> = {};

      // Probe 1: Missing restore_drill_stage_timing on modern snapshot -> RESTORE_SCHEMA_TABLE_MISSING
      const noTimingBundle = path.join(workRoot, 'bundle-no-timing');
      fs.cpSync(baseBundleDir, noTimingBundle, { recursive: true });
      const mkRest = runPgTool({
        tool: 'pg_restore',
        dbUrl: mkNoTimingDbUrl,
        args: ['--no-owner', '--no-privileges', '--exit-on-error', '--single-transaction', '-Fc', '/dump/db.dump'],
        hostArgs: ['--no-owner', '--no-privileges', '--exit-on-error', '--single-transaction', '-Fc', path.join(noTimingBundle, 'db.dump')],
        mounts: [{ hostPath: noTimingBundle, containerPath: '/dump', mode: 'ro' }],
      });
      expect(mkRest.status, mkRest.stderr).toBe(0);
      const mkClient = new Client({ connectionString: mkNoTimingDbUrl });
      await mkClient.connect();
      try {
        await mkClient.query(`DROP TABLE "restore_drill_stage_timing"`);
      } finally {
        await mkClient.end().catch(() => {});
      }
      const mkDump = runPgTool({
        tool: 'pg_dump',
        dbUrl: mkNoTimingDbUrl,
        args: ['-Fc', '--no-owner', '--no-privileges', '-f', '/stage/db.dump'],
        hostArgs: ['-Fc', '--no-owner', '--no-privileges', '-f', path.join(noTimingBundle, 'db.dump')],
        mounts: [{ hostPath: noTimingBundle, containerPath: '/stage', mode: 'rw' }],
      });
      expect(mkDump.status, mkDump.stderr).toBe(0);
      const noTimingDumpBytes = fs.readFileSync(path.join(noTimingBundle, 'db.dump'));
      const noTimingManifest = JSON.parse(
        fs.readFileSync(path.join(noTimingBundle, 'manifest.json'), 'utf8')
      ) as { dump: { sizeBytes: number; sha256: string } };
      noTimingManifest.dump.sizeBytes = noTimingDumpBytes.length;
      noTimingManifest.dump.sha256 = sha256Buffer(noTimingDumpBytes);
      fs.writeFileSync(path.join(noTimingBundle, 'manifest.json'), JSON.stringify(noTimingManifest, null, 2));

      let errNoTiming: unknown = null;
      try {
        await runCleanRestore({
          targetDbUrl: negNoTimingDbUrl,
          sourceDbUrl: src53DbUrl,
          targetStorageRoot: path.join(workRoot, 'neg-notiming-storage'),
          bundleDir: noTimingBundle,
          escrowBundlePath: escrowFullPath,
          escrowPassphrase,
          allowLegacyMissingReleaseMetadata: false,
        });
      } catch (err) {
        errNoTiming = err;
      }
      expect(String(errNoTiming)).toMatch(/RESTORE_SCHEMA_TABLE_MISSING/);
      negativeProbeCodes.missingStageTiming = deriveErrorCode(errNoTiming);

      // Probe 2: Missing release metadata without waiver -> MISSING_RELEASE_IDENTITY
      const noMetaBundle = path.join(workRoot, 'bundle-no-meta');
      fs.cpSync(baseBundleDir, noMetaBundle, { recursive: true });
      const noMetaManifest = JSON.parse(
        fs.readFileSync(path.join(noMetaBundle, 'manifest.json'), 'utf8')
      ) as Record<string, unknown>;
      noMetaManifest.appReleaseVersion = null;
      noMetaManifest.gitRevision = null;
      fs.writeFileSync(path.join(noMetaBundle, 'manifest.json'), JSON.stringify(noMetaManifest, null, 2));
      const noMetaStorage = path.join(workRoot, 'neg-nometa-storage');
      let errNoMeta: unknown = null;
      try {
        await runCleanRestore({
          targetDbUrl: negNoMetaDbUrl,
          sourceDbUrl: src53DbUrl,
          targetStorageRoot: noMetaStorage,
          bundleDir: noMetaBundle,
          escrowBundlePath: escrowFullPath,
          escrowPassphrase,
          allowLegacyMissingReleaseMetadata: false,
        });
      } catch (err) {
        errNoMeta = err;
      }
      expect(String(errNoMeta)).toMatch(/MISSING_RELEASE_IDENTITY/);
      expect(await countPublicTables(negNoMetaDbUrl)).toBe(0);
      negativeProbeCodes.missingReleaseMetadata = deriveErrorCode(errNoMeta);

      // Probe 3: Corrupt document byte rejected BEFORE DB/storage mutation
      const corruptBundle = path.join(workRoot, 'bundle-corrupt');
      fs.cpSync(baseBundleDir, corruptBundle, { recursive: true });
      const corruptFilePath = path.join(corruptBundle, 'files', ver2Key);
      const corruptBytes = fs.readFileSync(corruptFilePath);
      corruptBytes[0] = corruptBytes[0] ^ 0xff;
      fs.writeFileSync(corruptFilePath, corruptBytes);
      const corruptStorage = path.join(workRoot, 'neg-corrupt-storage');
      let errCorrupt: unknown = null;
      try {
        await runCleanRestore({
          targetDbUrl: negCorruptDbUrl,
          sourceDbUrl: src53DbUrl,
          targetStorageRoot: corruptStorage,
          bundleDir: corruptBundle,
          escrowBundlePath: escrowFullPath,
          escrowPassphrase,
          allowLegacyMissingReleaseMetadata: false,
        });
      } catch (err) {
        errCorrupt = err;
      }
      expect(String(errCorrupt)).toMatch(/CHECKSUM|SHA256|HASH/i);
      expect(await countPublicTables(negCorruptDbUrl)).toBe(0);
      expect(fs.existsSync(corruptStorage) ? fs.readdirSync(corruptStorage) : []).toEqual([]);
      negativeProbeCodes.corruptDocumentByte = deriveErrorCode(errCorrupt);

      // Probe 4: Missing required decryption key (k-r201-old) in escrow bundle
      const noKeyStorage = path.join(workRoot, 'neg-nokey-storage');
      let errNoKey: unknown = null;
      try {
        await runCleanRestore({
          targetDbUrl: negNoKeyDbUrl,
          sourceDbUrl: src53DbUrl,
          targetStorageRoot: noKeyStorage,
          bundleDir: baseBundleDir,
          escrowBundlePath: escrowNoOldPath,
          escrowPassphrase,
          allowLegacyMissingReleaseMetadata: false,
        });
      } catch (err) {
        errNoKey = err;
      }
      expect(String(errNoKey)).toMatch(/KEY/i);
      expect(await countPublicTables(negNoKeyDbUrl)).toBe(0);
      expect(fs.existsSync(noKeyStorage) ? fs.readdirSync(noKeyStorage) : []).toEqual([]);
      negativeProbeCodes.missingEscrowKey = deriveErrorCode(errNoKey);

      // Probe 5: Same source & destination DB -> UNSAFE_RESTORE_DESTINATION
      let errSameRestore: unknown = null;
      try {
        await runCleanRestore({
          targetDbUrl: src53DbUrl,
          sourceDbUrl: src53DbUrl,
          targetStorageRoot: path.join(workRoot, 'neg-same-storage'),
          bundleDir: baseBundleDir,
          escrowBundlePath: escrowFullPath,
          escrowPassphrase,
        });
      } catch (err) {
        errSameRestore = err;
      }
      expect(String(errSameRestore)).toMatch(/UNSAFE_RESTORE_DESTINATION/);

      let errSameUpgrade: unknown = null;
      try {
        await runControlledDestinationUpgrade({
          targetDbUrl: src53DbUrl,
          sourceDbUrl: src53DbUrl,
          expectedBaseMigrationCount: 53,
          expectedBaseLatestMigration: PREV_RELEASE_6C7730E_LATEST_MIGRATION,
        });
      } catch (err) {
        errSameUpgrade = err;
      }
      expect(String(errSameUpgrade)).toMatch(/UNSAFE_RESTORE_DESTINATION/);
      negativeProbeCodes.sameSourceAndDest = deriveErrorCode(errSameUpgrade);

      // Probe 6: Missing or conflicting RESTORE_MODE
      delete process.env.RESTORE_MODE;
      delete process.env.LAWOFFICE_SHELL_RESTORE_MODE;
      let errMissingRmRestore: unknown = null;
      try {
        await runCleanRestore({
          targetDbUrl: dst53DbUrl,
          sourceDbUrl: src53DbUrl,
          targetStorageRoot: path.join(workRoot, 'neg-rm-storage'),
          bundleDir: baseBundleDir,
          escrowBundlePath: escrowFullPath,
          escrowPassphrase,
        });
      } catch (err) {
        errMissingRmRestore = err;
      }
      expect(String(errMissingRmRestore)).toMatch(/RESTORE_MODE_REQUIRED/);

      let errMissingRmUpgrade: unknown = null;
      try {
        await runControlledDestinationUpgrade({
          targetDbUrl: dst53DbUrl,
          sourceDbUrl: src53DbUrl,
          expectedBaseMigrationCount: 53,
          expectedBaseLatestMigration: PREV_RELEASE_6C7730E_LATEST_MIGRATION,
        });
      } catch (err) {
        errMissingRmUpgrade = err;
      }
      expect(String(errMissingRmUpgrade)).toMatch(/RESTORE_MODE_REQUIRED/);

      process.env.RESTORE_MODE = 'true';
      process.env.LAWOFFICE_SHELL_RESTORE_MODE = 'false';
      let errConflictRm: unknown = null;
      try {
        await runControlledDestinationUpgrade({
          targetDbUrl: dst53DbUrl,
          sourceDbUrl: src53DbUrl,
          expectedBaseMigrationCount: 53,
          expectedBaseLatestMigration: PREV_RELEASE_6C7730E_LATEST_MIGRATION,
        });
      } catch (err) {
        errConflictRm = err;
      }
      expect(String(errConflictRm)).toMatch(/RESTORE_MODE_CONFLICT/);
      delete process.env.LAWOFFICE_SHELL_RESTORE_MODE;
      process.env.RESTORE_MODE = 'true';
      negativeProbeCodes.missingRestoreMode = deriveErrorCode(errMissingRmUpgrade);
      negativeProbeCodes.conflictingRestoreMode = deriveErrorCode(errConflictRm);

      const proofPayload = {
        prevReleaseCommit: PREV_RELEASE_6C7730E_COMMIT,
        prevReleaseVersion: PREV_APP_RELEASE_VERSION,
        prevReleaseMigrationCount: 53,
        upgradedMigrationCount: 54,
        latestMigrationBefore: PREV_RELEASE_6C7730E_LATEST_MIGRATION,
        latestMigrationAfter: PASSKEY_MIGRATION,
        excludedMigrations: [...EXCLUDED_POST_6C7730E_MIGRATIONS],
        appliedMigrations: upgRes.appliedMigrations,
        gitHistoryCrossChecked: producer.gitHistoryCrossChecked,
        verifiedObjectIds: producer.verifiedObjectIds,
        resticSnapshotId: snapshotId,
        backupId,
        drillId,
        recoveryMode: rstRes.recoveryMode,
        legacyReleaseMetadataWaived: rstRes.legacyReleaseMetadataWaived,
        reconciledInheritedGate: rstRes.reconciledInheritedGate,
        revokedSessionsCount: Number(rstRes.revokedSessionsCount),
        identitiesVerifiedCount: Number(rstRes.identitiesVerifiedCount),
        verifiedKeyIds: rstRes.verifiedKeyIds,
        hearingDate: oracle.hearingDate,
        financeTotals: {
          feesTotalPiastres: oracle.feesTotalPiastres,
          feesPaidPiastres: oracle.feesPaidPiastres,
          feesDuePiastres: oracle.feesDuePiastres,
          expensesDuePiastres: oracle.expensesDuePiastres,
          advanceAvailablePiastres: oracle.advanceAvailablePiastres,
        },
        pdfV1Sha256: oracle.pdfV1Sha256,
        pdfV2Sha256: oracle.pdfV2Sha256,
        phase2CertProbesRejected: rejectedProbeCodes,
        phase4PasskeyLifecycle: {
          enrolled: true,
          renamed: true,
          mfaRequired: true,
          totpCompleted: true,
          revokedRejected: true,
          passwordFallbackOk: true,
        },
        negativeProbes: negativeProbeCodes,
        src53Untouched: {
          migrationCount: src53After.names.length,
          passkeyAbsent: !src53After.hasPasskeyTable,
        },
      };
      console.log(`R2_01_PREVIOUS_RELEASE_53_TO_54_PROOF ${JSON.stringify(proofPayload)}`);
    } finally {
      await dstPrisma53.$disconnect().catch(() => {});
    }
  }, 240_000);
});
