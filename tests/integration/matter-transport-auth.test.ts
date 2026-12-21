import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, execFile, type ChildProcess } from 'child_process';
import path from 'path';
import fs from 'fs';
import net from 'net';
import http from 'http';
import crypto from 'crypto';
import { Pool } from 'pg';
import { createOTP } from '@better-auth/utils/otp';
import { base32 } from '@better-auth/utils/base32';
import { createDedicatedTestDatabase, validateTestEnvironment } from '../helpers/test-db';
import { runIdentityBaseline } from '@/cli/baseline-identity';
import { provisionOwner, confirmOwnerProvisioning } from '@/modules/identity';
import { closeDbPool } from '@/lib/db';
import { getEnv } from '@/lib/env';

async function clearGlobalSingletons(): Promise<void> {
  await globalThis.__lawoffice_prisma?.$disconnect();
  await closeDbPool().catch(() => {});
  const g = globalThis as Record<string, unknown>;
  delete g.__lawoffice_pg_pool;
  delete g.__lawoffice_prisma;
  delete g.__lawoffice_auth;
}

const RESERVED_NEXT_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109,
  110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530,
  531, 532, 540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045,
  5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080,
]);

function getFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close((err) => {
        if (err) return reject(err);
        if (port < 1024 || RESERVED_NEXT_PORTS.has(port)) resolve(getFreeLoopbackPort());
        else resolve(port);
      });
    });
  });
}

function isPortClosed(port: number, host = '127.0.0.1'): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ port, host });
    socket.on('connect', () => {
      socket.end();
      resolve(false);
    });
    socket.on('error', () => {
      resolve(true);
    });
  });
}

async function waitForPortClosed(port: number, timeoutMs = 5000, host = '127.0.0.1'): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const closed = await isPortClosed(port, host);
    if (closed) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return false;
}

async function waitForExit(child: ChildProcess, timeoutMs = 5000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      child.off('exit', onExit);
      child.off('close', onExit);
      resolve();
    }, timeoutMs);
    timer.unref();
    const onExit = () => {
      clearTimeout(timer);
      child.off('exit', onExit);
      child.off('close', onExit);
      resolve();
    };
    child.once('exit', onExit);
    child.once('close', onExit);
  });
}

async function killOwnedProcess(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    await new Promise<void>((resolve, reject) => {
      execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, (error) => {
        if (error && child.exitCode === null && child.signalCode === null) reject(error);
        else resolve();
      });
    });
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }
  await waitForExit(child);
}

async function generateTotpCode(secret: string): Promise<string> {
  const secretBytes = base32.decode(secret.toUpperCase());
  const otpHelper = createOTP(secretBytes, { period: 30, digits: 6 });
  return otpHelper.totp();
}

interface HttpRequestOptions {
  method?: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}

interface HttpResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  setCookies: string[];
  body: string;
}

function makeRequest(port: number, options: HttpRequestOptions): Promise<HttpResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: options.path,
        method: options.method || 'GET',
        headers: options.headers || {},
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => {
          raw += chunk;
        });
        res.on('end', () => {
          const setCookies: string[] = [];
          const sc = res.headers['set-cookie'];
          if (Array.isArray(sc)) {
            setCookies.push(...sc);
          } else if (typeof sc === 'string') {
            setCookies.push(sc);
          }
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            setCookies,
            body: raw,
          });
        });
      }
    );
    req.on('error', reject);
    if (options.body) {
      req.write(options.body);
    }
    req.end();
  });
}

function extractCookieValue(setCookies: string[], cookieName: string): string | null {
  for (const c of setCookies) {
    const trimmed = c.trim();
    if (trimmed.startsWith(`${cookieName}=`)) {
      const parts = trimmed.split(';')[0];
      return parts.slice(`${cookieName}=`.length);
    }
  }
  return null;
}

function signSessionTokenCookie(token: string, secret: string): string {
  const signature = crypto.createHmac('sha256', secret).update(token).digest('base64');
  return encodeURIComponent(`${token}.${signature}`);
}

describe('T06-13: Real Server Action HTTP Transport Authorization & Wire Verification', () => {
  const OWNER_EMAIL = 'owner-matter-transport@example.test';
  const OWNER_INITIAL_PASSWORD = 'TemporaryInitialPassword123!';
  const nextBin = path.resolve(process.cwd(), 'node_modules/next/dist/bin/next');

  let dedicatedDb: { url: string; drop: () => Promise<void> };
  let dedicatedPool: Pool;
  let serverChild: ChildProcess;
  let serverPort: number;
  let trustedOrigin: string;

  let ownerUserId: string;
  let ownerTotpSecret: string;

  let existingPartyId: string;
  let existingPoaId: string;
  let unlinkedPoaId: string;
  let existingCourtId: string;
  let existingMatterId: string;
  let existingProcId: string;
  let existingMatterPartyId: string;
  let otherMatterPartyId: string;
  let serverOutput = '';
  let existingAuthId: string;
  let existingProcPartyId: string;

  let verifiedSessionCookie: string;
  let unverifiedMfaSessionCookie: string;
  let expiredSessionCookie: string;
  let maintainerSessionCookie: string;
  let revokedSessionCookie: string;

  const actionIds: Record<string, string> = {};

  beforeAll(async () => {
    validateTestEnvironment();

    // 1. Create dedicated isolated test database
    dedicatedDb = await createDedicatedTestDatabase();
    dedicatedPool = new Pool({ connectionString: dedicatedDb.url });

    // 2. Baseline identity schema and deploy all migrations
    const baselineResult = await runIdentityBaseline({
      targetUrl: dedicatedDb.url,
      silent: true,
    });
    expect(baselineResult.success).toBe(true);

    const prismaJs = path.resolve(process.cwd(), 'node_modules/prisma/build/index.js');
    const { spawnSync } = await import('child_process');
    const migRes = spawnSync(process.execPath, [prismaJs, 'migrate', 'deploy'], {
      env: { ...process.env, DATABASE_URL: dedicatedDb.url, NODE_ENV: 'test' },
      encoding: 'utf-8',
    });
    expect(migRes.status).toBe(0);

    // 3. Switch in-memory environment to dedicated test database for Prisma and Better Auth singletons
    const originalTestDatabaseUrl = process.env.TEST_DATABASE_URL;
    process.env.TEST_DATABASE_URL = dedicatedDb.url;
    getEnv(true);
    await clearGlobalSingletons();

    const testSecret = process.env.BETTER_AUTH_SECRET || 'synthetic_development_secret_32_bytes_minimum_length_required';

    try {
      const owner = await provisionOwner({
        name: 'أستاذ نقل القضايا',
        email: OWNER_EMAIL,
        password: OWNER_INITIAL_PASSWORD,
      });
      ownerUserId = owner.user.id;
      ownerTotpSecret = owner.totpSecret;
      const initialTotp = await generateTotpCode(ownerTotpSecret);
      await confirmOwnerProvisioning(ownerUserId, initialTotp);

      // Create base fixtures in dedicated database
      const client = await dedicatedPool.connect();
      try {
        existingPartyId = crypto.randomUUID();
        await client.query(`
          INSERT INTO "party" ("id", "kind", "name", "nameNormalized", "primaryPhone", "primaryPhoneNormalized", "version", "createdById", "updatedById", "createdAt", "updatedAt")
          VALUES ($1, 'PERSON', 'موكل نقل القضايا', 'موكل نقل القضايا', '01099998888', '01099998888', 1, $2, $2, now(), now())
        `, [existingPartyId, ownerUserId]);

        existingPoaId = crypto.randomUUID();
        await client.query(`
          INSERT INTO "power_of_attorney" ("id", "partyId", "poaNumberText", "poaYearLabel", "notarizationOffice", "poaType", "humanReviewStatus", "createdById", "updatedById", "createdAt", "updatedAt")
          VALUES ($1, $2, '5544/ق', '2026', 'مكتب توثيق النزهة', 'GENERAL', 'VALID', $3, $3, now(), now())
        `, [existingPoaId, existingPartyId, ownerUserId]);
        unlinkedPoaId = crypto.randomUUID();
        await client.query(`
          INSERT INTO "power_of_attorney" ("id", "partyId", "poaNumberText", "poaYearLabel", "notarizationOffice", "poaType", "humanReviewStatus", "createdById", "updatedById", "createdAt", "updatedAt")
          VALUES ($1, $2, '5567/ق', '2026', 'مكتب توثيق النزهة', 'GENERAL', 'VALID', $3, $3, now(), now())
        `, [unlinkedPoaId, existingPartyId, ownerUserId]);

        existingCourtId = crypto.randomUUID();
        await client.query(`
          INSERT INTO "court" ("id", "name", "code", "isActive", "version", "createdById", "updatedById", "createdAt", "updatedAt")
          VALUES ($1, 'محكمة القاهرة الاقتصادية', 'ECON-01', true, 1, $2, $2, now(), now())
        `, [existingCourtId, ownerUserId]);

        existingMatterId = crypto.randomUUID();
        await client.query(`
          INSERT INTO "matter" ("id", "fileCode", "title", "kind", "status", "version", "createdById", "updatedById", "createdAt", "updatedAt")
          VALUES ($1, '2026/0888', 'ملف فحص النقل الشبكي للقضايا', 'LITIGATION', 'ACTIVE', 1, $2, $2, now(), now())
        `, [existingMatterId, ownerUserId]);

        existingMatterPartyId = crypto.randomUUID();
        await client.query(`
          INSERT INTO "matter_party" ("id", "matterId", "partyId", "role", "isPrimaryContact", "version", "createdById", "updatedById", "createdAt", "updatedAt")
          VALUES ($1, $2, $3, 'CLIENT', true, 1, $4, $4, now(), now())
        `, [existingMatterPartyId, existingMatterId, existingPartyId, ownerUserId]);
        otherMatterPartyId = crypto.randomUUID();
        await client.query(`
          INSERT INTO "matter_party" ("id", "matterId", "partyId", "role", "isPrimaryContact", "version", "createdById", "updatedById", "createdAt", "updatedAt")
          VALUES ($1, $2, $3, 'OTHER', false, 1, $4, $4, now(), now())
        `, [otherMatterPartyId, existingMatterId, existingPartyId, ownerUserId]);

        existingProcId = crypto.randomUUID();
        await client.query(`
          INSERT INTO "proceeding" ("id", "matterId", "courtId", "instance", "numberText", "yearLabel", "registerType", "status", "version", "createdById", "updatedById", "createdAt", "updatedAt")
          VALUES ($1, $2, $3, 'FIRST_INSTANCE', '777', '2026', 'تجاري كلي', 'ACTIVE', 1, $4, $4, now(), now())
        `, [existingProcId, existingMatterId, existingCourtId, ownerUserId]);

        existingAuthId = crypto.randomUUID();
        await client.query(`
          INSERT INTO "matter_authorization" ("id", "matterId", "powerOfAttorneyId", "createdById", "createdAt")
          VALUES ($1, $2, $3, $4, now())
        `, [existingAuthId, existingMatterId, existingPoaId, ownerUserId]);

        existingProcPartyId = crypto.randomUUID();
        await client.query(`
          INSERT INTO "proceeding_party" ("id", "proceedingId", "matterPartyId", "capacityText", "legalCapacity", "createdById", "createdAt")
          VALUES ($1, $2, $3, 'مدعي بالحق المدني', 'PLAINTIFF', $4, now())
        `, [existingProcPartyId, existingProcId, existingMatterPartyId, ownerUserId]);

        // Setup real unverified MFA OWNER session
        const nomfaUserId = 'user-owner-nomfa-matter';
        const nomfaToken = crypto.randomBytes(32).toString('hex');
        await client.query(`
          INSERT INTO "user" ("id", "name", "email", "role", "twoFactorEnabled", "emailVerified", "credentialVersion", "createdAt", "updatedAt")
          VALUES ($1, 'مالك بدون MFA قضايا', 'nomfa-matters@transport.local', 'OWNER', true, true, 1, now(), now())
        `, [nomfaUserId]);
        await client.query(`
          INSERT INTO "session" ("id", "userId", "token", "credentialVersion", "expiresAt", "createdAt", "updatedAt")
          VALUES ($1, $2, $3, 1, now() + interval '12 hours', now(), now())
        `, [crypto.randomUUID(), nomfaUserId, nomfaToken]);
        await client.query(`
          INSERT INTO "twoFactor" ("id", "userId", "secret", "backupCodes", "verified")
          VALUES ($1, $2, 'TESTSECRET2FAUNVERIFIED', '[]', false)
        `, [crypto.randomUUID(), nomfaUserId]);

        const signedNomfaToken = signSessionTokenCookie(nomfaToken, testSecret);
        unverifiedMfaSessionCookie = `better-auth.session_token=${signedNomfaToken}`;

        // Setup MAINTAINER session
        const maintainerUserId = 'user-maintainer-matter';
        const maintainerToken = crypto.randomBytes(32).toString('hex');
        await client.query(`
          INSERT INTO "user" ("id", "name", "email", "role", "twoFactorEnabled", "emailVerified", "credentialVersion", "createdAt", "updatedAt")
          VALUES ($1, 'مسؤول صيانة قضايا', 'maintainer-matters@transport.local', 'MAINTAINER', true, true, 1, now(), now())
        `, [maintainerUserId]);
        await client.query(`
          INSERT INTO "session" ("id", "userId", "token", "credentialVersion", "expiresAt", "createdAt", "updatedAt")
          VALUES ($1, $2, $3, 1, now() + interval '12 hours', now(), now())
        `, [crypto.randomUUID(), maintainerUserId, maintainerToken]);
        await client.query(`
          INSERT INTO "twoFactor" ("id", "userId", "secret", "backupCodes", "verified")
          VALUES ($1, $2, 'TESTSECRET2FAMAINTAINER', '[]', true)
        `, [crypto.randomUUID(), maintainerUserId]);

        const signedMaintainerToken = signSessionTokenCookie(maintainerToken, testSecret);
        maintainerSessionCookie = `better-auth.session_token=${signedMaintainerToken}`;

        // Setup EXPIRED session
        const expiredUserId = 'user-expired-matter';
        const expiredToken = crypto.randomBytes(32).toString('hex');
        await client.query(`
          INSERT INTO "user" ("id", "name", "email", "role", "twoFactorEnabled", "emailVerified", "credentialVersion", "createdAt", "updatedAt")
          VALUES ($1, 'مالك منتهي الجلسة', 'expired-matters@transport.local', 'OWNER', true, true, 1, now(), now())
        `, [expiredUserId]);
        await client.query(`
          INSERT INTO "session" ("id", "userId", "token", "credentialVersion", "expiresAt", "createdAt", "updatedAt")
          VALUES ($1, $2, $3, 1, now() - interval '2 hours', now(), now())
        `, [crypto.randomUUID(), expiredUserId, expiredToken]);
        await client.query(`
          INSERT INTO "twoFactor" ("id", "userId", "secret", "backupCodes", "verified")
          VALUES ($1, $2, 'TESTSECRET2FAEXPIRED', '[]', true)
        `, [crypto.randomUUID(), expiredUserId]);

        const signedExpiredToken = signSessionTokenCookie(expiredToken, testSecret);
        expiredSessionCookie = `better-auth.session_token=${signedExpiredToken}`;
      } finally {
        client.release();
      }
    } finally {
      if (originalTestDatabaseUrl === undefined) delete process.env.TEST_DATABASE_URL;
      else process.env.TEST_DATABASE_URL = originalTestDatabaseUrl;
      getEnv(true);
      await clearGlobalSingletons();
    }

    // 4. Ensure production build exists and read action manifest
    const manifestPath = path.resolve(process.cwd(), '.next/server/server-reference-manifest.json');
    expect(fs.existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const nodeEntries = manifest.node || {};
    const exposedT06Actions = new Set<string>();
    for (const [id, meta] of Object.entries(nodeEntries)) {
      const entry = meta as { exportedName?: string; filename?: string };
      if (entry.exportedName) {
        actionIds[entry.exportedName] = id;
        const filename = entry.filename?.replaceAll('\\', '/');
        if (filename?.endsWith('/matter-actions.ts') || filename?.endsWith('/reference-actions.ts')) {
          exposedT06Actions.add(entry.exportedName);
        }
      }
    }

    const requiredActionNames = [
      'searchMattersAction',
      'openMatterAction',
      'updateMatterAction',
      'linkMatterPartyAction',
      'updateMatterPartyAction',
      'unlinkMatterPartyAction',
      'addProceedingAction',
      'updateProceedingAction',
      'linkMatterAuthorizationAction',
      'listMatterAuthorizationOptionsAction',
      'unlinkMatterAuthorizationAction',
      'createReferenceItemAction',
      'updateReferenceItemAction',
      'updateOfficeSettingsAction',
      'getOfficeSettingsAction',
      'getPartyMatterAssociationsAction',
      'findSimilarProceedingsAction',
      'archiveMatterAction',
      'reopenMatterAction',
      'archiveProceedingAction',
      'reopenProceedingAction',
      'unifiedSearchAction',
      'searchMatterClientsAction',
      'getPinnedMattersAction',
    ];
    const optionalBundlerExports = [
      'getMatterAction', 'searchProceedingsAction', 'listReferenceItemsAction',
      'linkProceedingPartyAction', 'unlinkProceedingPartyAction',
    ];
    const expectedExports = [...requiredActionNames, ...optionalBundlerExports.filter((name) => actionIds[name])];
    expect([...exposedT06Actions].sort()).toEqual(expectedExports.sort());
    for (const name of requiredActionNames) {
      expect(actionIds[name], `Missing actionId for ${name}`).toBeDefined();
    }

    // 5. Allocate port and start production Next.js server
    serverPort = await getFreeLoopbackPort();
    trustedOrigin = `http://127.0.0.1:${serverPort}`;

    const childEnv: Record<string, string | undefined> = { ...process.env };
    delete childEnv.VITEST;
    delete childEnv.VITEST_POOL_ID;
    delete childEnv.VITEST_WORKER_ID;

    serverChild = spawn(process.execPath, [nextBin, 'start', '-p', String(serverPort), '-H', '127.0.0.1'], {
      cwd: process.cwd(),
      detached: process.platform !== 'win32',
      windowsHide: true,
      env: {
        ...childEnv,
        NODE_ENV: 'production',
        PORT: String(serverPort),
        DATABASE_URL: dedicatedDb.url,
        BETTER_AUTH_URL: trustedOrigin,
        BETTER_AUTH_SECRET: testSecret,
      } as NodeJS.ProcessEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    serverOutput = '';
    let serverExitCode: number | null = null;
    serverChild.stdout?.on('data', (d) => { serverOutput += d.toString(); });
    serverChild.stderr?.on('data', (d) => { serverOutput += d.toString(); });
    serverChild.on('exit', (code) => { serverExitCode = code; });

    // 6. Poll readiness probe
    const startTime = Date.now();
    let isReady = false;
    while (Date.now() - startTime < 30000) {
      if (serverExitCode !== null) {
        throw new Error(`Production Next.js server exited prematurely with code ${serverExitCode}. Output:\n${serverOutput}`);
      }
      try {
        const res = await makeRequest(serverPort, { path: '/api/health/ready' });
        if (res.status === 200) {
          isReady = true;
          break;
        }
      } catch {
        // waiting for server
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    expect(isReady).toBe(true);

    // 7. Establish verified session cookie via HTTP sign-in flows
    const loginRes = await makeRequest(serverPort, {
      method: 'POST',
      path: '/api/auth/sign-in/email',
      headers: {
        'Host': `127.0.0.1:${serverPort}`,
        'Origin': trustedOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        email: OWNER_EMAIL,
        password: OWNER_INITIAL_PASSWORD,
      }),
    });
    expect(loginRes.status).toBe(200);

    const tfToken = extractCookieValue(loginRes.setCookies, 'better-auth.two_factor');
    expect(tfToken).not.toBeNull();
    const totpCode = await generateTotpCode(ownerTotpSecret);

    const mfaRes = await makeRequest(serverPort, {
      method: 'POST',
      path: '/api/auth/two-factor/verify-totp',
      headers: {
        'Host': `127.0.0.1:${serverPort}`,
        'Origin': trustedOrigin,
        'Content-Type': 'application/json',
        'Cookie': `better-auth.two_factor=${tfToken}`,
      },
      body: JSON.stringify({
        code: totpCode,
      }),
    });
    expect(mfaRes.status).toBe(200);
    const verifiedSessionToken = extractCookieValue(mfaRes.setCookies, 'better-auth.session_token');
    expect(verifiedSessionToken).not.toBeNull();
    verifiedSessionCookie = `better-auth.session_token=${verifiedSessionToken}`;

    // Establish second session to test genuine DB revocation
    const loginRevoked = await makeRequest(serverPort, {
      method: 'POST',
      path: '/api/auth/sign-in/email',
      headers: {
        'Host': `127.0.0.1:${serverPort}`,
        'Origin': trustedOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        email: OWNER_EMAIL,
        password: OWNER_INITIAL_PASSWORD,
      }),
    });
    expect(loginRevoked.status).toBe(200);
    const tfToken2 = extractCookieValue(loginRevoked.setCookies, 'better-auth.two_factor');
    const totpCode2 = await generateTotpCode(ownerTotpSecret);

    const mfaRes2 = await makeRequest(serverPort, {
      method: 'POST',
      path: '/api/auth/two-factor/verify-totp',
      headers: {
        'Host': `127.0.0.1:${serverPort}`,
        'Origin': trustedOrigin,
        'Content-Type': 'application/json',
        'Cookie': `better-auth.two_factor=${tfToken2}`,
      },
      body: JSON.stringify({
        code: totpCode2,
      }),
    });
    expect(mfaRes2.status).toBe(200);
    const revokedCookieToken = extractCookieValue(mfaRes2.setCookies, 'better-auth.session_token');
    expect(revokedCookieToken).toBeTruthy();
    revokedSessionCookie = `better-auth.session_token=${revokedCookieToken}`;

    // Verify it works before revocation
    const preCheck = await postServerAction('searchMattersAction', [{ query: 'فحص' }], {
      cookie: revokedSessionCookie,
    });
    expect(preCheck.status).toBe(200);
    expect(preCheck.body).toContain('"success":true');

    // Genuinely revoke exactly one session row in DB (deletion, not expiration) and verify rowCount === 1
    const rawToken = decodeURIComponent(revokedCookieToken!).split('.')[0];
    const deleteResult = await dedicatedPool.query(
      'DELETE FROM "session" WHERE token = $1',
      [rawToken]
    );
    expect(deleteResult.rowCount).toBe(1);
  }, 90000);

  afterAll(async () => {
    if (serverChild) {
      await killOwnedProcess(serverChild);
      await waitForPortClosed(serverPort);
    }
    if (dedicatedPool) {
      await dedicatedPool.end().catch(() => {});
    }
    if (dedicatedDb) {
      await dedicatedDb.drop().catch(() => {});
    }
  }, 15000);

  async function postServerAction(
    actionName: string,
    args: unknown[],
    options: {
      cookie?: string;
      origin?: string;
      path?: string;
    } = {}
  ): Promise<HttpResponse> {
    const actionId = actionIds[actionName];
    if (!actionId) {
      throw new Error(`Action ${actionName} not found in server-reference-manifest.json`);
    }

    const headers: Record<string, string> = {
      'Host': `127.0.0.1:${serverPort}`,
      'Origin': options.origin ?? trustedOrigin,
      'Next-Action': actionId,
      'Accept': 'text/x-component',
      'Content-Type': 'text/plain;charset=UTF-8',
    };

    if (options.cookie) {
      headers.Cookie = options.cookie;
    }

    return makeRequest(serverPort, {
      method: 'POST',
      path: options.path || '/matters',
      headers,
      body: JSON.stringify(
        /^(?:archive|reopen)(?:Matter|Proceeding)Action$/.test(actionName) && args.length === 1
          ? [...args, ownerUserId]
          : args
      ),
    });
  }

  interface RowSnapshot {
    id: string;
    version: number;
    updatedAt: string;
    fields: string;
  }

  interface DbSnapshot {
    matters: number;
    proceedings: number;
    matterParties: number;
    matterAuthorizations: number;
    proceedingParties: number;
    officeSettings: number;
    courts: number;
    idempotencyRecords: number;
    auditEvents: number;
    matterRow?: RowSnapshot | null;
    proceedingRow?: RowSnapshot | null;
    matterPartyRow?: RowSnapshot | null;
    matterAuthRow?: RowSnapshot | null;
    officeSettingsRow?: RowSnapshot | null;
    courtRow?: RowSnapshot | null;
  }

  async function takeDbSnapshot(): Promise<DbSnapshot> {
    const [m, pr, mp, ma, pp, os, c, ir, ae] = await Promise.all([
      dedicatedPool.query('SELECT count(*)::int FROM "matter"'),
      dedicatedPool.query('SELECT count(*)::int FROM "proceeding"'),
      dedicatedPool.query('SELECT count(*)::int FROM "matter_party"'),
      dedicatedPool.query('SELECT count(*)::int FROM "matter_authorization"'),
      dedicatedPool.query('SELECT count(*)::int FROM "proceeding_party"'),
      dedicatedPool.query('SELECT count(*)::int FROM "office_settings"'),
      dedicatedPool.query('SELECT count(*)::int FROM "court"'),
      dedicatedPool.query('SELECT count(*)::int FROM "idempotency_record"'),
      dedicatedPool.query('SELECT count(*)::int FROM "audit_event"'),
    ]);

    let matterRow: RowSnapshot | null = null;
    let proceedingRow: RowSnapshot | null = null;
    let matterPartyRow: RowSnapshot | null = null;
    let matterAuthRow: RowSnapshot | null = null;
    let officeSettingsRow: RowSnapshot | null = null;
    let courtRow: RowSnapshot | null = null;

    if (existingMatterId) {
      const r = await dedicatedPool.query('SELECT id, version, "updatedAt", title, status FROM "matter" WHERE id = $1', [existingMatterId]);
      if (r.rows[0]) {
        matterRow = {
          id: r.rows[0].id,
          version: r.rows[0].version,
          updatedAt: r.rows[0].updatedAt?.toISOString?.() ?? String(r.rows[0].updatedAt),
          fields: JSON.stringify({ title: r.rows[0].title, status: r.rows[0].status }),
        };
      }
    }

    if (existingProcId) {
      const r = await dedicatedPool.query('SELECT id, version, "updatedAt", status FROM "proceeding" WHERE id = $1', [existingProcId]);
      if (r.rows[0]) {
        proceedingRow = {
          id: r.rows[0].id,
          version: r.rows[0].version,
          updatedAt: r.rows[0].updatedAt?.toISOString?.() ?? String(r.rows[0].updatedAt),
          fields: JSON.stringify({ status: r.rows[0].status }),
        };
      }
    }

    if (existingMatterPartyId) {
      const r = await dedicatedPool.query('SELECT id, version, "updatedAt", role FROM "matter_party" WHERE id = $1', [existingMatterPartyId]);
      if (r.rows[0]) {
        matterPartyRow = {
          id: r.rows[0].id,
          version: r.rows[0].version,
          updatedAt: r.rows[0].updatedAt?.toISOString?.() ?? String(r.rows[0].updatedAt),
          fields: JSON.stringify({ role: r.rows[0].role }),
        };
      }
    }

    if (existingAuthId) {
      const r = await dedicatedPool.query('SELECT id, "createdAt" FROM "matter_authorization" WHERE id = $1', [existingAuthId]);
      if (r.rows[0]) {
        matterAuthRow = {
          id: r.rows[0].id,
          version: 1,
          updatedAt: r.rows[0].createdAt?.toISOString?.() ?? String(r.rows[0].createdAt),
          fields: '',
        };
      }
    }

    const osRes = await dedicatedPool.query('SELECT id, version, "updatedAt", "officeName" FROM "office_settings" LIMIT 1');
    if (osRes.rows[0]) {
      officeSettingsRow = {
        id: osRes.rows[0].id,
        version: osRes.rows[0].version,
        updatedAt: osRes.rows[0].updatedAt?.toISOString?.() ?? String(osRes.rows[0].updatedAt),
        fields: JSON.stringify({ officeName: osRes.rows[0].officeName }),
      };
    }

    if (existingCourtId) {
      const r = await dedicatedPool.query('SELECT id, version, "updatedAt", name, "isActive" FROM "court" WHERE id = $1', [existingCourtId]);
      if (r.rows[0]) {
        courtRow = {
          id: r.rows[0].id,
          version: r.rows[0].version,
          updatedAt: r.rows[0].updatedAt?.toISOString?.() ?? String(r.rows[0].updatedAt),
          fields: JSON.stringify({ name: r.rows[0].name, isActive: r.rows[0].isActive }),
        };
      }
    }

    return {
      matters: m.rows[0].count,
      proceedings: pr.rows[0].count,
      matterParties: mp.rows[0].count,
      matterAuthorizations: ma.rows[0].count,
      proceedingParties: pp.rows[0].count,
      officeSettings: os.rows[0].count,
      courts: c.rows[0].count,
      idempotencyRecords: ir.rows[0].count,
      auditEvents: ae.rows[0].count,
      matterRow,
      proceedingRow,
      matterPartyRow,
      matterAuthRow,
      officeSettingsRow,
      courtRow,
    };
  }

  function assertUnchangedDbState(before: DbSnapshot, after: DbSnapshot) {
    expect(after.matters).toBe(before.matters);
    expect(after.proceedings).toBe(before.proceedings);
    expect(after.matterParties).toBe(before.matterParties);
    expect(after.matterAuthorizations).toBe(before.matterAuthorizations);
    expect(after.proceedingParties).toBe(before.proceedingParties);
    expect(after.officeSettings).toBe(before.officeSettings);
    expect(after.courts).toBe(before.courts);
    expect(after.idempotencyRecords).toBe(before.idempotencyRecords);
    expect(after.auditEvents).toBe(before.auditEvents);

    expect(after.matterRow).toEqual(before.matterRow);
    expect(after.proceedingRow).toEqual(before.proceedingRow);
    expect(after.matterPartyRow).toEqual(before.matterPartyRow);
    expect(after.matterAuthRow).toEqual(before.matterAuthRow);
    expect(after.officeSettingsRow).toEqual(before.officeSettingsRow);
    expect(after.courtRow).toEqual(before.courtRow);
  }

  function assertNoPrivateDataInResponse(body: string) {
    expect(body).not.toContain('01099998888');
    expect(body).not.toContain('موكل نقل القضايا');
    expect(body).not.toContain('ملف فحص النقل الشبكي للقضايا');
    expect(body).not.toContain('123/توثيق');
  }

  function getTargetActions(): Array<{ name: string; args: unknown[] }> {
    const candidates: Array<{ name: string; args: unknown[] }> = [
      // 1. Reads
      {
        name: 'searchMattersAction',
        args: [{
          query: 'نزاع تجاري',
          limit: 10,
        }],
      },
      // 2. Matter Lifecycle
      {
        name: 'openMatterAction',
        args: [{
          title: 'محاولة فتح ملف غير مصرحة',
          kind: 'LITIGATION',
          idempotencyKey: `unauth-open-${crypto.randomUUID()}`,
        }],
      },
      {
        name: 'updateMatterAction',
        args: [{
          id: existingMatterId,
          expectedVersion: 1,
          title: 'تعديل غير مصرح',
          kind: 'LITIGATION',
          status: 'ACTIVE',
          idempotencyKey: `unauth-upd-${crypto.randomUUID()}`,
        }],
      },
      // 3. Matter-Party Relationships
      {
        name: 'linkMatterPartyAction',
        args: [{
          matterId: existingMatterId,
          partyId: existingPartyId,
          role: 'OPPONENT',
          idempotencyKey: `unauth-lmp-${crypto.randomUUID()}`,
        }],
      },
      {
        name: 'updateMatterPartyAction',
        args: [{
          id: existingMatterPartyId,
          matterId: existingMatterId,
          expectedVersion: 1,
          role: 'CLIENT',
          idempotencyKey: `unauth-ump-${crypto.randomUUID()}`,
        }],
      },
      {
        name: 'unlinkMatterPartyAction',
        args: [{
          id: otherMatterPartyId,
          matterId: existingMatterId,
          expectedVersion: 1,
          idempotencyKey: `unauth-unmp-${crypto.randomUUID()}`,
        }],
      },
      // 4. Proceedings Lifecycle
      {
        name: 'addProceedingAction',
        args: [{
          matterId: existingMatterId,
          courtId: existingCourtId,
          instance: 'FIRST_INSTANCE',
          idempotencyKey: `unauth-addproc-${crypto.randomUUID()}`,
        }],
      },
      {
        name: 'updateProceedingAction',
        args: [{
          id: existingProcId,
          matterId: existingMatterId,
          expectedVersion: 1,
          courtId: existingCourtId,
          instance: 'FIRST_INSTANCE',
          status: 'DRAFT',
          idempotencyKey: `unauth-updproc-${crypto.randomUUID()}`,
        }],
      },
      // 5. Matter Authorizations (POA)
      {
        name: 'listMatterAuthorizationOptionsAction',
        args: [existingMatterId],
      },
      {
        name: 'linkMatterAuthorizationAction',
        args: [{
          matterId: existingMatterId,
          powerOfAttorneyId: unlinkedPoaId,
          idempotencyKey: `unauth-lma-${crypto.randomUUID()}`,
        }],
      },
      {
        name: 'unlinkMatterAuthorizationAction',
        args: [{
          id: existingAuthId,
          matterId: existingMatterId,
          idempotencyKey: `unauth-unma-${crypto.randomUUID()}`,
        }],
      },
      // 6. Reference Settings & Office Profile
      {
        name: 'createReferenceItemAction',
        args: [{
          type: 'COURT',
          name: 'محكمة غير مصرحة',
          idempotencyKey: `unauth-ref-${crypto.randomUUID()}`,
        }],
      },
      {
        name: 'updateReferenceItemAction',
        args: [{
          type: 'COURT',
          id: existingCourtId,
          name: 'محكمة معدلة غير مصرحة',
          expectedVersion: 1,
          isActive: true,
          idempotencyKey: `unauth-uref-${crypto.randomUUID()}`,
        }],
      },
      {
        name: 'updateOfficeSettingsAction',
        args: [{
          officeName: 'تحديث إعدادات غير مصرح',
          expectedVersion: 1,
          idempotencyKey: `unauth-set-${crypto.randomUUID()}`,
        }],
      },
      // 7. Direct Reads & Queries
      { name: 'getOfficeSettingsAction', args: [] },
      {
        name: 'getPartyMatterAssociationsAction',
        args: [{
          partyId: existingPartyId,
          limit: 10,
        }],
      },
      {
        name: 'findSimilarProceedingsAction',
        args: [{
          courtId: existingCourtId,
          numberText: '777',
        }],
      },
      // 8. T07 Archive & Reopen Lifecycle and Unified Search
      {
        name: 'archiveMatterAction',
        args: [{
          matterId: existingMatterId,
          reason: 'أرشفة تجريبية غير مصرحة للملف',
          expectedVersion: 1,
          idempotencyKey: `unauth-archm-${crypto.randomUUID()}`,
        }],
      },
      {
        name: 'reopenMatterAction',
        args: [{
          matterId: existingMatterId,
          reason: 'إعادة فتح تجريبية غير مصرحة للملف',
          expectedVersion: 1,
          idempotencyKey: `unauth-reopm-${crypto.randomUUID()}`,
        }],
      },
      {
        name: 'archiveProceedingAction',
        args: [{
          proceedingId: existingProcId,
          matterId: existingMatterId,
          reason: 'أرشفة تجريبية غير مصرحة للقيد',
          expectedVersion: 1,
          idempotencyKey: `unauth-archp-${crypto.randomUUID()}`,
        }],
      },
      {
        name: 'reopenProceedingAction',
        args: [{
          proceedingId: existingProcId,
          matterId: existingMatterId,
          reason: 'إعادة فتح تجريبية غير مصرحة للقيد',
          expectedVersion: 1,
          idempotencyKey: `unauth-reopp-${crypto.randomUUID()}`,
        }],
      },
      {
        name: 'unifiedSearchAction',
        args: [{
          query: 'بحث تجريبي غير مصرح',
          type: 'ALL',
          limit: 10,
        }],
      },
      {
        name: 'searchMatterClientsAction',
        args: [{
          query: 'موكل تجريبي',
          limit: 10,
        }],
      },
      {
        name: 'getPinnedMattersAction',
        args: [[existingMatterId]],
      },
    ];

    // Filter strictly to exposed Server Actions in the built client manifest
    for (const item of candidates) {
      expect(actionIds[item.name]).toBeDefined();
    }
    const exposed = candidates.filter((item) => Boolean(actionIds[item.name]));
    expect(exposed.length).toBe(candidates.length);
    const extraExports = [
      { name: 'getMatterAction', args: [existingMatterId] },
      { name: 'searchProceedingsAction', args: [{ query: 'فحص' }] },
      { name: 'listReferenceItemsAction', args: ['COURT'] },
      { name: 'linkProceedingPartyAction', args: [{ proceedingId: existingProcId, matterPartyId: existingMatterPartyId }] },
      { name: 'unlinkProceedingPartyAction', args: [{ proceedingId: existingProcId, matterPartyId: existingMatterPartyId }] },
    ].filter(({ name }) => actionIds[name]);
    return [...exposed, ...extraExports];
  }

  describe('1. Unauthenticated Transport (Missing Session Cookie)', () => {
    it('rejects unauthenticated HTTP requests across all target server actions', async () => {
      const actions = getTargetActions();
      const before = await takeDbSnapshot();

      for (const item of actions) {
        const res = await postServerAction(item.name, item.args, { cookie: undefined });
        assertNoPrivateDataInResponse(res.body);
        if (res.status === 200) {
          expect(res.body).toContain('"success":false');
          expect(res.body).toContain('UNAUTHENTICATED');
        } else {
          expect([401, 403]).toContain(res.status);
        }
      }

      const after = await takeDbSnapshot();
      assertUnchangedDbState(before, after);

      // Verify privacy sentinels and protected page reads
      const protectedPages = ['/matters', '/settings/reference', `/matters/${existingMatterId}`];
      for (const p of protectedPages) {
        const pageRes = await makeRequest(serverPort, { path: p });
        expect([302, 303, 307, 308, 401, 403]).toContain(pageRes.status);
        assertNoPrivateDataInResponse(pageRes.body);
      }
    });
  });

  describe('2. Expired Session Transport', () => {
    it('rejects expired session HTTP requests across all target server actions', async () => {
      const actions = getTargetActions();
      const before = await takeDbSnapshot();

      for (const item of actions) {
        const res = await postServerAction(item.name, item.args, { cookie: expiredSessionCookie });
        assertNoPrivateDataInResponse(res.body);
        if (res.status === 200) {
          expect(res.body).toContain('"success":false');
          expect(res.body).toContain('UNAUTHENTICATED');
        } else {
          expect([401, 403]).toContain(res.status);
        }
      }

      const after = await takeDbSnapshot();
      assertUnchangedDbState(before, after);
    });
  });

  describe('3. Genuinely Revoked Session Transport', () => {
    it('rejects revoked session across all target actions after rowCount === 1 deletion', async () => {
      const actions = getTargetActions();
      const before = await takeDbSnapshot();

      for (const item of actions) {
        const res = await postServerAction(item.name, item.args, { cookie: revokedSessionCookie });
        assertNoPrivateDataInResponse(res.body);
        if (res.status === 200) {
          expect(res.body).toContain('"success":false');
          expect(res.body).toContain('UNAUTHENTICATED');
        } else {
          expect([401, 403]).toContain(res.status);
        }
      }

      const after = await takeDbSnapshot();
      assertUnchangedDbState(before, after);
    });
  });

  describe('4. Unverified MFA Transport', () => {
    it('rejects unverified MFA sessions across all target actions', async () => {
      const actions = getTargetActions();
      const before = await takeDbSnapshot();

      for (const item of actions) {
        const res = await postServerAction(item.name, item.args, { cookie: unverifiedMfaSessionCookie });
        assertNoPrivateDataInResponse(res.body);
        if (res.status === 200) {
          expect(res.body).toContain('"success":false');
          expect(res.body).toContain('MFA_REQUIRED');
        } else {
          expect([401, 403]).toContain(res.status);
        }
      }

      const after = await takeDbSnapshot();
      assertUnchangedDbState(before, after);
    });
  });

  describe('5. MAINTAINER Role Denial (Least Privilege)', () => {
    it('strictly denies MAINTAINER access to matter, proceeding, POA, and reference settings actions', async () => {
      const confidentialActions = getTargetActions();
      const before = await takeDbSnapshot();

      for (const item of confidentialActions) {
        const res = await postServerAction(item.name, item.args, { cookie: maintainerSessionCookie });
        assertNoPrivateDataInResponse(res.body);
        if (res.status === 200) {
          expect(res.body).toContain('"success":false');
          expect(res.body).toContain('FORBIDDEN');
        } else {
          expect([403]).toContain(res.status);
        }
      }

      const after = await takeDbSnapshot();
      assertUnchangedDbState(before, after);

      // Verify protected page reads for MAINTAINER
      const maintPageRes = await makeRequest(serverPort, {
        path: '/matters',
        headers: { Cookie: maintainerSessionCookie },
      });
      // Page either renders access-denied/empty state or redirects/forbids
      expect([200, 302, 303, 307, 308, 403]).toContain(maintPageRes.status);
      assertNoPrivateDataInResponse(maintPageRes.body);
    });
  });

  describe('6. Untrusted Origin Transport', () => {
    it('rejects action requests with untrusted Origin header', async () => {
      const untrustedOrigins = [
        'http://evil.attacker.local',
        'http://127.0.0.1:9999',
      ];
      const before = await takeDbSnapshot();

      for (const badOrigin of untrustedOrigins) {
        const outputStart = serverOutput.length;
        const res = await postServerAction(
          'openMatterAction',
          [{
            title: 'محاولة من أصل غير موثوق',
            kind: 'LITIGATION',
            idempotencyKey: `bad-origin-${crypto.randomUUID()}`,
          }],
          {
            cookie: verifiedSessionCookie,
            origin: badOrigin,
          }
        );
        assertNoPrivateDataInResponse(res.body);

        if (res.status === 403) {
          expect(res.status).toBe(403);
        } else if (res.status === 200) {
          expect(res.body).toContain('"success":false');
          expect(res.body).toContain('FORBIDDEN');
        } else {
          expect([400, 500]).toContain(res.status);
          await expect.poll(() => serverOutput.slice(outputStart))
            .toMatch(/does not match `origin` header[^\n]+Aborting the action/);
        }
      }

      const after = await takeDbSnapshot();
      assertUnchangedDbState(before, after);
    });
  });

  describe('7. Forged Body Parameters & Actor Injection', () => {
    it('ignores caller-injected options and strictly derives actor from session', async () => {
      const forgedPayload = [
        {
          title: 'ملف بخيارات محقونة',
          kind: 'LITIGATION',
          idempotencyKey: `forged-matter-${crypto.randomUUID()}`,
        },
        {
          allowIncompleteMfa: true,
          bypassMfa: true,
          actorOverride: { id: 'forged-attacker', role: 'ADMIN' },
          role: 'ADMIN',
        },
      ];

      // A. With unverified session: fails closed with MFA_REQUIRED
      const nomfaRes = await postServerAction('openMatterAction', forgedPayload, {
        cookie: unverifiedMfaSessionCookie,
      });
      if (nomfaRes.status === 200) {
        expect(nomfaRes.body).toContain('"success":false');
        expect(nomfaRes.body).toContain('MFA_REQUIRED');
      } else {
        expect([401, 403]).toContain(nomfaRes.status);
      }

      // B. With verified session: succeeds using only argument 0
      const verifiedRes = await postServerAction('openMatterAction', forgedPayload, {
        cookie: verifiedSessionCookie,
      });
      expect(verifiedRes.status).toBe(200);
      expect(verifiedRes.body).toContain('"success":true');
      expect(verifiedRes.body).toContain('ملف بخيارات محقونة');

      // Verify createdById in DB is genuine ownerUserId, NOT forged-attacker
      const dbCheck = await dedicatedPool.query('SELECT "createdById" FROM matter WHERE title = $1', ['ملف بخيارات محقونة']);
      expect(dbCheck.rows).toHaveLength(1);
      expect(dbCheck.rows[0].createdById).toBe(ownerUserId);
    });
  });

  describe('8. Verified Owner Success Transport', () => {
    it('executes genuine target Server Actions successfully over HTTP with verified owner session across all 22 actions', async () => {
      // 1. Create Reference Item (Court)
      const courtKey = `owner-http-court-${crypto.randomUUID()}`;
      const courtRes = await postServerAction('createReferenceItemAction', [{
        type: 'COURT',
        name: 'محكمة النقل الموثق',
        code: 'TRANS-01',
        idempotencyKey: courtKey,
      }], { cookie: verifiedSessionCookie });
      expect(courtRes.status).toBe(200);
      expect(courtRes.body).toContain('"success":true');
      expect(courtRes.body).toContain('محكمة النقل الموثق');

      const courtDb = await dedicatedPool.query('SELECT id, version FROM "court" WHERE name = $1', ['محكمة النقل الموثق']);
      const createdCourtId = courtDb.rows[0].id;
      const courtVersion = courtDb.rows[0].version;

      // 2. Update Reference Item (Court)
      const updateCourtKey = `owner-http-upd-court-${crypto.randomUUID()}`;
      const updCourtRes = await postServerAction('updateReferenceItemAction', [{
        type: 'COURT',
        id: createdCourtId,
        expectedVersion: courtVersion,
        name: 'محكمة النقل الموثق المعدلة',
        isActive: true,
        idempotencyKey: updateCourtKey,
      }], { cookie: verifiedSessionCookie });
      expect(updCourtRes.status).toBe(200);
      expect(updCourtRes.body).toContain('"success":true');
      expect(updCourtRes.body).toContain('محكمة النقل الموثق المعدلة');

      // 3. Open Matter
      const matterKey = `owner-http-open-${crypto.randomUUID()}`;
      const openRes = await postServerAction('openMatterAction', [{
        title: 'قضية النقل الشبكي الناجحة',
        kind: 'LITIGATION',
        idempotencyKey: matterKey,
      }], { cookie: verifiedSessionCookie });
      expect(openRes.status).toBe(200);
      expect(openRes.body).toContain('"success":true');
      expect(openRes.body).toContain('قضية النقل الشبكي الناجحة');

      const matterDb = await dedicatedPool.query('SELECT id, version FROM "matter" WHERE title = $1', ['قضية النقل الشبكي الناجحة']);
      const createdMatterId = matterDb.rows[0].id;

      // 4. Update Matter
      const updateMatterKey = `owner-http-upd-m-${crypto.randomUUID()}`;
      const updMatterRes = await postServerAction('updateMatterAction', [{
        id: createdMatterId,
        expectedVersion: 1,
        title: 'قضية النقل الشبكي المعدلة',
        kind: 'LITIGATION',
        status: 'DRAFT',
        idempotencyKey: updateMatterKey,
      }], { cookie: verifiedSessionCookie });
      expect(updMatterRes.status).toBe(200);
      expect(updMatterRes.body).toContain('"success":true');
      expect(updMatterRes.body).toContain('قضية النقل الشبكي المعدلة');

      // 5. Update Office Settings
      const setKey = `owner-http-set-${crypto.randomUUID()}`;
      const setRes = await postServerAction('updateOfficeSettingsAction', [{
        officeName: 'مكتب المحاماة الرئيسي المتكامل',
        lawyerName: 'الأستاذ المحامي المؤسس',
        phone: '01011112222',
        expectedVersion: 1,
        idempotencyKey: setKey,
      }], { cookie: verifiedSessionCookie });
      expect(setRes.status).toBe(200);
      expect(setRes.body).toContain('"success":true');
      expect(setRes.body).toContain('مكتب المحاماة الرئيسي المتكامل');

      const settingsRead = await postServerAction('getOfficeSettingsAction', [], { cookie: verifiedSessionCookie });
      expect(settingsRead.status).toBe(200);
      expect(settingsRead.body).toContain('"success":true');
      expect(settingsRead.body).toContain('مكتب المحاماة الرئيسي المتكامل');

      // 6. Add Proceeding
      const procKey = `owner-http-proc-${crypto.randomUUID()}`;
      const procRes = await postServerAction('addProceedingAction', [{
        matterId: createdMatterId,
        courtId: createdCourtId,
        instance: 'FIRST_INSTANCE',
        numberText: '888',
        yearLabel: '2026',
        registerType: 'مدني كلي',
        status: 'ACTIVE',
        idempotencyKey: procKey,
      }], { cookie: verifiedSessionCookie });
      expect(procRes.status).toBe(200);
      expect(procRes.body).toContain('"success":true');
      expect(procRes.body).toContain('888');

      const procDb = await dedicatedPool.query('SELECT id, version FROM "proceeding" WHERE "matterId" = $1 AND "numberText" = $2', [createdMatterId, '888']);
      const createdProcId = procDb.rows[0].id;

      // 7. Update Proceeding
      const updProcKey = `owner-http-upd-proc-${crypto.randomUUID()}`;
      const updProcRes = await postServerAction('updateProceedingAction', [{
        id: createdProcId,
        matterId: createdMatterId,
        expectedVersion: 1,
        courtId: createdCourtId,
        instance: 'FIRST_INSTANCE',
        numberText: '888-معدل',
        yearLabel: '2026',
        registerType: 'مدني كلي',
        status: 'ACTIVE',
        idempotencyKey: updProcKey,
      }], { cookie: verifiedSessionCookie });
      expect(updProcRes.status).toBe(200);
      expect(updProcRes.body).toContain('"success":true');
      expect(updProcRes.body).toContain('888-معدل');

      // 8. Query similarity action
      const simRes = await postServerAction('findSimilarProceedingsAction', [{
        courtId: createdCourtId,
        numberText: '888-معدل',
        yearLabel: '2026',
      }], { cookie: verifiedSessionCookie });
      expect(simRes.status).toBe(200);
      expect(simRes.body).toContain('"success":true');

      // 9. Link Matter Party
      const linkPartyKey = `owner-http-link-p-${crypto.randomUUID()}`;
      const linkPartyRes = await postServerAction('linkMatterPartyAction', [{
        matterId: createdMatterId,
        partyId: existingPartyId,
        role: 'CLIENT',
        idempotencyKey: linkPartyKey,
      }], { cookie: verifiedSessionCookie });
      expect(linkPartyRes.status).toBe(200);
      expect(linkPartyRes.body).toContain('"success":true');

      const mpDb = await dedicatedPool.query('SELECT id, version FROM "matter_party" WHERE "matterId" = $1 AND "partyId" = $2', [createdMatterId, existingPartyId]);
      const createdMpId = mpDb.rows[0].id;

      // 10. Link Matter Authorization (POA - owner must be linked as CLIENT)
      const linkPoaKey = `owner-http-link-poa-${crypto.randomUUID()}`;
      const linkPoaRes = await postServerAction('linkMatterAuthorizationAction', [{
        matterId: createdMatterId,
        powerOfAttorneyId: existingPoaId,
        idempotencyKey: linkPoaKey,
      }], { cookie: verifiedSessionCookie });
      expect(linkPoaRes.status).toBe(200);
      expect(linkPoaRes.body).toContain('"success":true');

      const authDb = await dedicatedPool.query('SELECT id FROM "matter_authorization" WHERE "matterId" = $1 AND "powerOfAttorneyId" = $2', [createdMatterId, existingPoaId]);
      const createdAuthId = authDb.rows[0].id;

      const poaOptions = await postServerAction('listMatterAuthorizationOptionsAction', [createdMatterId], { cookie: verifiedSessionCookie });
      expect(poaOptions.status).toBe(200);
      expect(poaOptions.body).toContain('"success":true');
      expect(poaOptions.body).toContain(unlinkedPoaId);
      expect(poaOptions.body).toContain('5567/ق');
      expect(poaOptions.body).not.toContain(existingPoaId);
      expect(poaOptions.body).not.toContain('01099998888');
      expect(poaOptions.body).not.toMatch(/"primaryPhone"|"additionalPhones"|"communicationNotes"|"identityMask"|"notes"/);

      // 11. Unlink Matter Authorization (POA)
      const unlinkPoaKey = `owner-http-unlink-poa-${crypto.randomUUID()}`;
      const unlinkPoaRes = await postServerAction('unlinkMatterAuthorizationAction', [{
        id: createdAuthId,
        matterId: createdMatterId,
        idempotencyKey: unlinkPoaKey,
      }], { cookie: verifiedSessionCookie });
      expect(unlinkPoaRes.status).toBe(200);
      expect(unlinkPoaRes.body).toContain('"success":true');

      // 12. Update Matter Party
      const updPartyKey = `owner-http-upd-p-${crypto.randomUUID()}`;
      const updPartyRes = await postServerAction('updateMatterPartyAction', [{
        id: createdMpId,
        matterId: createdMatterId,
        expectedVersion: 1,
        role: 'CLIENT',
        notes: 'ملاحظة محدثة للموكل عبر النقل الشبكي',
        idempotencyKey: updPartyKey,
      }], { cookie: verifiedSessionCookie });
      expect(updPartyRes.status).toBe(200);
      expect(updPartyRes.body).toContain('"success":true');

      // 13. Unlink Matter Party
      const unlinkPartyKey = `owner-http-unlink-p-${crypto.randomUUID()}`;
      const unlinkPartyRes = await postServerAction('unlinkMatterPartyAction', [{
        id: createdMpId,
        matterId: createdMatterId,
        expectedVersion: 2,
        idempotencyKey: unlinkPartyKey,
      }], { cookie: verifiedSessionCookie });
      expect(unlinkPartyRes.status).toBe(200);
      expect(unlinkPartyRes.body).toContain('"success":true');

      // 14. Query party-matter associations action
      const assocRes = await postServerAction('getPartyMatterAssociationsAction', [{
        partyId: existingPartyId,
      }], { cookie: verifiedSessionCookie });
      expect(assocRes.status).toBe(200);
      expect(assocRes.body).toContain('"success":true');

      // 15. Search matters action
      const searchRes = await postServerAction('searchMattersAction', [{
        query: 'قضية النقل',
        limit: 10,
      }], { cookie: verifiedSessionCookie });
      expect(searchRes.status).toBe(200);
      expect(searchRes.body).toContain('"success":true');
      expect(searchRes.body).toContain('قضية النقل الشبكي');

      // 16. Read protected page with verified owner session
      const ownerPageRes = await makeRequest(serverPort, {
        path: '/matters',
        headers: { Cookie: verifiedSessionCookie },
      });
      expect(ownerPageRes.status).toBe(200);
      expect(ownerPageRes.body).toContain('قضية النقل الشبكي');

      // 17. Archive Proceeding Action
      const archProcKey = `owner-http-arch-proc-${crypto.randomUUID()}`;
      const archProcRes = await postServerAction('archiveProceedingAction', [{
        proceedingId: createdProcId,
        matterId: createdMatterId,
        expectedVersion: 2,
        reason: 'أرشفة القيد للنقل الشبكي بعد الحكم',
        idempotencyKey: archProcKey,
      }], { cookie: verifiedSessionCookie });
      expect(archProcRes.status).toBe(200);
      expect(archProcRes.body).toContain('"success":true');

      const procArchDb = await dedicatedPool.query('SELECT version, "archivedAt", "archiveReason" FROM "proceeding" WHERE id = $1', [createdProcId]);
      expect(procArchDb.rows[0].archivedAt).not.toBeNull();
      expect(procArchDb.rows[0].archiveReason).toBe('أرشفة القيد للنقل الشبكي بعد الحكم');
      const procArchVersion = procArchDb.rows[0].version;

      // 18. Reopen Proceeding Action
      const reopenProcKey = `owner-http-reop-proc-${crypto.randomUUID()}`;
      const reopenProcRes = await postServerAction('reopenProceedingAction', [{
        proceedingId: createdProcId,
        matterId: createdMatterId,
        expectedVersion: procArchVersion,
        reason: 'إعادة فتح القيد للنقل الشبكي للاستئناف',
        idempotencyKey: reopenProcKey,
      }], { cookie: verifiedSessionCookie });
      expect(reopenProcRes.status).toBe(200);
      expect(reopenProcRes.body).toContain('"success":true');

      const procReopDb = await dedicatedPool.query('SELECT version, "archivedAt" FROM "proceeding" WHERE id = $1', [createdProcId]);
      expect(procReopDb.rows[0].archivedAt).toBeNull();
      const procReopVersion = procReopDb.rows[0].version;

      // Archive proceeding again before matter archiving
      const archProcPrepKey = `owner-http-arch-p-prep-${crypto.randomUUID()}`;
      await postServerAction('archiveProceedingAction', [{
        proceedingId: createdProcId,
        matterId: createdMatterId,
        expectedVersion: procReopVersion,
        reason: 'أرشفة القيد تمهيداً لأرشفة القضية',
        idempotencyKey: archProcPrepKey,
      }], { cookie: verifiedSessionCookie });

      // 19. Archive Matter Action
      const mDbBeforeArch = await dedicatedPool.query('SELECT version FROM "matter" WHERE id = $1', [createdMatterId]);
      const matterPreArchVersion = mDbBeforeArch.rows[0].version;

      const archMatterKey = `owner-http-arch-m-${crypto.randomUUID()}`;
      const archMatterRes = await postServerAction('archiveMatterAction', [{
        matterId: createdMatterId,
        expectedVersion: matterPreArchVersion,
        reason: 'أرشفة ملف القضية للنقل الشبكي بالكامل',
        idempotencyKey: archMatterKey,
      }], { cookie: verifiedSessionCookie });
      expect(archMatterRes.status).toBe(200);
      expect(archMatterRes.body).toContain('"success":true');

      const mArchDb = await dedicatedPool.query('SELECT status, version, "archivedAt", "archiveReason" FROM "matter" WHERE id = $1', [createdMatterId]);
      expect(mArchDb.rows[0].status).toBe('ARCHIVED');
      expect(mArchDb.rows[0].archivedAt).not.toBeNull();
      expect(mArchDb.rows[0].archiveReason).toBe('أرشفة ملف القضية للنقل الشبكي بالكامل');
      const mArchVersion = mArchDb.rows[0].version;

      // 20. Reopen Matter Action
      const reopenMatterKey = `owner-http-reop-m-${crypto.randomUUID()}`;
      const reopenMatterRes = await postServerAction('reopenMatterAction', [{
        matterId: createdMatterId,
        expectedVersion: mArchVersion,
        reason: 'إعادة فتح ملف القضية للنقل الشبكي',
        idempotencyKey: reopenMatterKey,
      }], { cookie: verifiedSessionCookie });
      expect(reopenMatterRes.status).toBe(200);
      expect(reopenMatterRes.body).toContain('"success":true');

      const mReopDb = await dedicatedPool.query('SELECT status, version, "archivedAt" FROM "matter" WHERE id = $1', [createdMatterId]);
      expect(['ACTIVE', 'DRAFT']).toContain(mReopDb.rows[0].status);
      expect(mReopDb.rows[0].archivedAt).toBeNull();

      // 21. Unified Search Action
      const unifiedRes = await postServerAction('unifiedSearchAction', [{
        query: 'النقل الشبكي',
        type: 'ALL',
        limit: 10,
      }], { cookie: verifiedSessionCookie });
      expect(unifiedRes.status).toBe(200);
      expect(unifiedRes.body).toContain('"success":true');
      expect(unifiedRes.body).toContain('قضية النقل الشبكي');

      // 22. Search Matter Clients Action
      const clientsRes = await postServerAction('searchMatterClientsAction', [{
        query: 'موكل',
        limit: 10,
      }], { cookie: verifiedSessionCookie });
      expect(clientsRes.status).toBe(200);
      expect(clientsRes.body).toContain('"success":true');
      expect(clientsRes.body).toContain('موكل نقل القضايا');
    });

    it('validates and scopes the authorized Matter client picker response', async () => {
      const partyId = crypto.randomUUID();
      const matterId = crypto.randomUUID();
      const name = 'موكل مرتبط بالملف المؤرشف فقط';
      const phone = '01087659876';
      await dedicatedPool.query(`
        INSERT INTO "party" ("id", "kind", "name", "nameNormalized", "primaryPhone", "primaryPhoneNormalized", "createdById", "updatedById", "createdAt", "updatedAt")
        VALUES ($1, 'PERSON', $2, $2, $3, $3, $4, $4, now(), now())
      `, [partyId, name, phone, ownerUserId]);
      await dedicatedPool.query(`
        INSERT INTO "matter" ("id", "fileCode", "title", "kind", "status", "archivedAt", "createdById", "updatedById", "createdAt", "updatedAt")
        VALUES ($1, $2, 'ملف مؤرشف للاختبار', 'LITIGATION', 'ARCHIVED', now(), $3, $3, now(), now())
      `, [matterId, `AUDIT-${matterId}`, ownerUserId]);
      await dedicatedPool.query(`
        INSERT INTO "matter_party" ("id", "matterId", "partyId", "role", "createdById", "updatedById", "createdAt", "updatedAt")
        VALUES ($1, $2, $3, 'CLIENT', $4, $4, now(), now())
      `, [crypto.randomUUID(), matterId, partyId, ownerUserId]);
      const options = { cookie: verifiedSessionCookie };
      const invalid = await postServerAction('searchMatterClientsAction', [{ page: 1001 }], options);
      expect(invalid.body).toContain('VALIDATION_ERROR');
      const active = await postServerAction('searchMatterClientsAction', [{ query: phone }], options);
      expect(active.body).not.toContain(partyId);
      const archived = await postServerAction('searchMatterClientsAction', [{ query: phone, includeArchived: true }], options);
      expect(archived.body).toContain('"success":true');
      expect(archived.body).toContain(partyId);
      expect(archived.body).toContain(name);
      expect(archived.body).not.toContain(phone);
    });
  });

  describe('9. T07 Lifecycle Rollback and Competing-Transition Regressions', () => {
    it('rolls back cleanly on optimistic concurrency conflict and leaves DB state unchanged', async () => {
      const client = await dedicatedPool.connect();
      let beforeMatter: { status: string; version: number; archivedAt: Date | null };
      try {
        const res = await client.query('SELECT status, version, "archivedAt" FROM "matter" WHERE id = $1', [existingMatterId]);
        beforeMatter = res.rows[0];
      } finally {
        client.release();
      }

      // Stale expectedVersion
      const staleRes = await postServerAction('archiveMatterAction', [{
        matterId: existingMatterId,
        expectedVersion: beforeMatter.version + 999,
        reason: 'أرشفة بنسخة غير متزامنة',
        idempotencyKey: `conflict-arch-${crypto.randomUUID()}`,
      }], { cookie: verifiedSessionCookie });

      expect(staleRes.status).toBe(200);
      expect(staleRes.body).toContain('"success":false');
      expect(staleRes.body).toMatch(/CONFLICT|تعارض/);

      // Verify no changes to DB
      const afterRes = await dedicatedPool.query('SELECT status, version, "archivedAt" FROM "matter" WHERE id = $1', [existingMatterId]);
      expect(afterRes.rows[0].status).toBe(beforeMatter.status);
      expect(afterRes.rows[0].version).toBe(beforeMatter.version);
      expect(afterRes.rows[0].archivedAt).toBe(beforeMatter.archivedAt);
    });

    it('rolls back cleanly on invalid state transition (attempting to archive already archived matter)', async () => {
      const client = await dedicatedPool.connect();
      const testMid = crypto.randomUUID();
      try {
        await client.query(`
          INSERT INTO "matter" ("id", "fileCode", "title", "kind", "status", "archivedAt", "version", "createdById", "updatedById", "createdAt", "updatedAt")
          VALUES ($1, '2026/ROLL-01', 'ملف مؤرشف مسبقا لفحص التراجع', 'LITIGATION', 'ARCHIVED', now(), 1, $2, $2, now(), now())
        `, [testMid, ownerUserId]);
      } finally {
        client.release();
      }

      // Attempt to archive matter that is ALREADY archived
      const res = await postServerAction('archiveMatterAction', [{
        matterId: testMid,
        expectedVersion: 1,
        reason: 'محاولة إعادة أرشفة غير صالحة',
        idempotencyKey: `fail-arch-${crypto.randomUUID()}`,
      }], { cookie: verifiedSessionCookie });

      expect(res.status).toBe(200);
      expect(res.body).toContain('"success":false');
      expect(res.body).toContain('مؤرشف بالفعل');

      // Assert rollback in DB: matter remains ARCHIVED, version is 1
      const checkRes = await dedicatedPool.query('SELECT status, version FROM "matter" WHERE id = $1', [testMid]);
      expect(checkRes.rows[0].status).toBe('ARCHIVED');
      expect(checkRes.rows[0].version).toBe(1);
    });

    it('handles competing concurrent lifecycle transitions safely (only one succeeds, version strictly increments by 1)', async () => {
      const client = await dedicatedPool.connect();
      const raceMid = crypto.randomUUID();
      const key1 = `race-arch-1-${crypto.randomUUID()}`;
      const key2 = `race-arch-2-${crypto.randomUUID()}`;
      try {
        await client.query(`
          INSERT INTO "matter" ("id", "fileCode", "title", "kind", "status", "version", "createdById", "updatedById", "createdAt", "updatedAt")
          VALUES ($1, '2026/RACE-01', 'ملف فحص تنافس التحولات', 'LITIGATION', 'ACTIVE', 1, $2, $2, now(), now())
        `, [raceMid, ownerUserId]);
      } finally {
        client.release();
      }

      // Launch 2 concurrent archive actions targeting the exact same expectedVersion: 1
      const req1 = postServerAction('archiveMatterAction', [{
        matterId: raceMid,
        expectedVersion: 1,
        reason: 'أرشفة متزامنة أ',
        idempotencyKey: key1,
      }], { cookie: verifiedSessionCookie });

      const req2 = postServerAction('archiveMatterAction', [{
        matterId: raceMid,
        expectedVersion: 1,
        reason: 'أرشفة متزامنة ب',
        idempotencyKey: key2,
      }], { cookie: verifiedSessionCookie });

      const [res1, res2] = await Promise.all([req1, req2]);

      const successCount = (res1.body.includes('"success":true') ? 1 : 0) + (res2.body.includes('"success":true') ? 1 : 0);
      const failureCount = (res1.body.includes('"success":false') ? 1 : 0) + (res2.body.includes('"success":false') ? 1 : 0);

      expect(successCount).toBe(1);
      expect(failureCount).toBe(1);

      // Verify DB final state is consistent and exactly version 2
      const finalDb = await dedicatedPool.query('SELECT status, version, "archivedAt" FROM "matter" WHERE id = $1', [raceMid]);
      expect(finalDb.rows[0].status).toBe('ARCHIVED');
      expect(finalDb.rows[0].version).toBe(2);
      expect(finalDb.rows[0].archivedAt).not.toBeNull();

      // Verify winning audit event and claim
      const isReq1Winner = res1.body.includes('"success":true');
      const winningKey = isReq1Winner ? key1 : key2;
      const losingKey = isReq1Winner ? key2 : key1;

      const auditRes = await dedicatedPool.query(
        'SELECT * FROM "audit_event" WHERE "entityId" = $1 AND "action" = \'ARCHIVE_MATTER\'',
        [raceMid]
      );
      expect(auditRes.rows.length).toBe(1);
      expect(auditRes.rows[0].entityType).toBe('Matter');

      const claimRes = await dedicatedPool.query(
        'SELECT * FROM "idempotency_record" WHERE "resultId" = $1 AND "commandType" = \'archiveMatter\'',
        [raceMid]
      );
      expect(claimRes.rows.length).toBe(1);
      expect(claimRes.rows[0].key).toBe(winningKey);
      expect(claimRes.rows[0].status).toBe('COMPLETED');

      // Verify losing idempotency record rolled back cleanly
      const losingClaim = await dedicatedPool.query(
        'SELECT * FROM "idempotency_record" WHERE "key" = $1 AND "commandType" = \'archiveMatter\'',
        [losingKey]
      );
      expect(losingClaim.rows.length).toBe(0);
    });

    it('rolls back cleanly when audit insertion fails after domain update in archiveMatter, then retries successfully', async () => {
      const client = await dedicatedPool.connect();
      const testMid = crypto.randomUUID();
      const failKey = `fail-audit-${crypto.randomUUID()}`;
      try {
        await client.query(`
          INSERT INTO "matter" ("id", "fileCode", "title", "kind", "status", "version", "createdById", "updatedById", "createdAt", "updatedAt")
          VALUES ($1, '2026/AUDIT-ROLL-01', 'ملف فحص تراجع التدقيق', 'LITIGATION', 'ACTIVE', 1, $2, $2, now(), now())
        `, [testMid, ownerUserId]);

        // Install PostgreSQL trigger on "audit_event" to force failure after domain update begins
        await client.query(`
          CREATE OR REPLACE FUNCTION fail_audit_event_on_mid() RETURNS trigger AS $$
          BEGIN
            IF NEW."action" = 'ARCHIVE_MATTER' AND NEW."entityId" = '${testMid}' THEN
              RAISE EXCEPTION 'SIMULATED_POSTGRESQL_AUDIT_FAILURE';
            END IF;
            RETURN NEW;
          END;
          $$ LANGUAGE plpgsql;

          DROP TRIGGER IF EXISTS trg_fail_audit_event_on_mid ON "audit_event";
          CREATE TRIGGER trg_fail_audit_event_on_mid
          BEFORE INSERT ON "audit_event"
          FOR EACH ROW EXECUTE FUNCTION fail_audit_event_on_mid();
        `);
      } finally {
        client.release();
      }

      try {
        // Attempt archive action — domain update succeeds, but audit write fails inside the same transaction
        const failRes = await postServerAction('archiveMatterAction', [{
          matterId: testMid,
          expectedVersion: 1,
          reason: 'أرشفة يجب أن تتراجع بسبب التدقيق',
          idempotencyKey: failKey,
        }], { cookie: verifiedSessionCookie });

        expect(failRes.status).toBe(200);
        expect(failRes.body).toContain('"success":false');

        // Verify domain row rolled back cleanly: status ACTIVE, version 1, archivedAt null
        const matterCheck = await dedicatedPool.query(
          'SELECT status, version, "archivedAt" FROM "matter" WHERE id = $1',
          [testMid]
        );
        expect(matterCheck.rows[0].status).toBe('ACTIVE');
        expect(matterCheck.rows[0].version).toBe(1);
        expect(matterCheck.rows[0].archivedAt).toBeNull();

        // Verify zero audit event records were committed
        const auditCheck = await dedicatedPool.query(
          'SELECT count(*)::int AS cnt FROM "audit_event" WHERE "entityId" = $1',
          [testMid]
        );
        expect(auditCheck.rows[0].cnt).toBe(0);

        // Verify zero idempotency records were left behind
        const claimCheck = await dedicatedPool.query(
          'SELECT count(*)::int AS cnt FROM "idempotency_record" WHERE "key" = $1',
          [failKey]
        );
        expect(claimCheck.rows[0].cnt).toBe(0);
      } finally {
        // Remove trigger
        await dedicatedPool.query(`
          DROP TRIGGER IF EXISTS trg_fail_audit_event_on_mid ON "audit_event";
          DROP FUNCTION IF EXISTS fail_audit_event_on_mid();
        `);
      }

      // Retry the exact same command with the same key and payload
      const retryRes = await postServerAction('archiveMatterAction', [{
        matterId: testMid,
        expectedVersion: 1,
        reason: 'أرشفة يجب أن تتراجع بسبب التدقيق',
        idempotencyKey: failKey,
      }], { cookie: verifiedSessionCookie });

      expect(retryRes.status).toBe(200);
      expect(retryRes.body).toContain('"success":true');

      // Verify exactly one change committed
      const finalMatter = await dedicatedPool.query(
        'SELECT status, version, "archivedAt" FROM "matter" WHERE id = $1',
        [testMid]
      );
      expect(finalMatter.rows[0].status).toBe('ARCHIVED');
      expect(finalMatter.rows[0].version).toBe(2);
      expect(finalMatter.rows[0].archivedAt).not.toBeNull();

      const finalAudit = await dedicatedPool.query(
        'SELECT count(*)::int AS cnt FROM "audit_event" WHERE "entityId" = $1 AND "action" = \'ARCHIVE_MATTER\'',
        [testMid]
      );
      expect(finalAudit.rows[0].cnt).toBe(1);

      const finalClaim = await dedicatedPool.query(
        'SELECT "status", "resultId" FROM "idempotency_record" WHERE "key" = $1',
        [failKey]
      );
      expect(finalClaim.rows.length).toBe(1);
      expect(finalClaim.rows[0].status).toBe('COMPLETED');
      expect(finalClaim.rows[0].resultId).toBe(testMid);
    }, 90_000);

    it('rejects same-key request with changed payload/intent (IDEMPOTENCY_PAYLOAD_MISMATCH)', async () => {
      const client = await dedicatedPool.connect();
      const testMid = crypto.randomUUID();
      const sharedKey = `shared-intent-${crypto.randomUUID()}`;
      try {
        await client.query(`
          INSERT INTO "matter" ("id", "fileCode", "title", "kind", "status", "version", "createdById", "updatedById", "createdAt", "updatedAt")
          VALUES ($1, '2026/INTENT-01', 'ملف فحص تغيير النية', 'LITIGATION', 'ACTIVE', 1, $2, $2, now(), now())
        `, [testMid, ownerUserId]);
      } finally {
        client.release();
      }

      // 1. Initial valid command
      const res1 = await postServerAction('archiveMatterAction', [{
        matterId: testMid,
        expectedVersion: 1,
        reason: 'السبب الأصلي للأرشفة',
        idempotencyKey: sharedKey,
      }], { cookie: verifiedSessionCookie });

      expect(res1.status).toBe(200);
      expect(res1.body).toContain('"success":true');

      const otherActor = await postServerAction('archiveMatterAction', [{
        matterId: testMid,
        expectedVersion: 1,
        reason: 'السبب الأصلي للأرشفة',
        idempotencyKey: sharedKey,
      }, crypto.randomUUID()], { cookie: verifiedSessionCookie });
      expect(otherActor.body).toContain('FORBIDDEN');

      // 2. Replay with SAME key but CHANGED intent (different reason)
      const res2 = await postServerAction('archiveMatterAction', [{
        matterId: testMid,
        expectedVersion: 1,
        reason: 'سبب مختلف تماما مع نفس المفتاح',
        idempotencyKey: sharedKey,
      }], { cookie: verifiedSessionCookie });

      expect(res2.status).toBe(200);
      expect(res2.body).toContain('"success":false');
      expect(res2.body).toContain('IDEMPOTENCY_PAYLOAD_MISMATCH');

      // 3. Verify DB state is intact and reflects only the first intent
      const checkRes = await dedicatedPool.query(
        'SELECT "status", "version", "archiveReason" FROM "matter" WHERE id = $1',
        [testMid]
      );
      expect(checkRes.rows[0].status).toBe('ARCHIVED');
      expect(checkRes.rows[0].version).toBe(2);
      expect(checkRes.rows[0].archiveReason).toBe('السبب الأصلي للأرشفة');

      // 4. Verify exactly one audit event exists
      const auditRes = await dedicatedPool.query(
        'SELECT count(*)::int AS cnt FROM "audit_event" WHERE "entityId" = $1',
        [testMid]
      );
      expect(auditRes.rows[0].cnt).toBe(1);
    });
  });
});
