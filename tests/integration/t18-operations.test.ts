import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import { getEnv } from '@/lib/env';
import { GET as healthReadyGET } from '@/app/api/health/ready/route';
import { GET as opsStatusGET } from '@/app/api/operations/status/route';
import { GET as documentsGET } from '@/app/api/documents/route';
import { GET as financeGET } from '@/app/api/finance/route';
import { GET as exportsGET } from '@/app/api/exports/route';
import { AuthorizationError } from '@/modules/identity/types';
import { searchMatters } from '@/modules/matters/matter-service';
import { saveParty } from '@/modules/parties/service';
import { runReminderWorkerTick } from '@/worker/reminder-worker';
import { renderHtmlToPdfBuffer } from '@/modules/operations/pdf-renderer';
import { renderPrintHtmlDocument } from '@/modules/operations/print-templates';
import { createSyntheticActor, setupTestEncryptionKeys } from '../helpers/party-test-helper';
import { createDedicatedTestDatabase } from '../helpers/test-db';
import { runHealthCheck } from '../../ops/cloudflare/health-monitor-worker/src/index.mjs';
import { extractPdfText, verifyPdfContent } from '../../ops/scripts/pdf-verify.mjs';
import { parseRunbookBackupMarkerExamples } from '../../ops/scripts/t18-verify-helpers.mjs';

async function clearGlobalSingletons(): Promise<void> {
  const g = globalThis as Record<string, unknown> & {
    __lawoffice_prisma?: { $disconnect?: () => Promise<void> };
  };
  await g.__lawoffice_prisma?.$disconnect?.().catch(() => {});
  await closeDbPool().catch(() => {});
  delete g.__lawoffice_pg_pool;
  delete g.__lawoffice_prisma;
  delete g.__lawoffice_auth;
}

function runPrismaCli(args: string[], dbUrl: string, cwd = process.cwd()) {
  const prismaJs = path.resolve(process.cwd(), 'node_modules/prisma/build/index.js');
  return spawnSync(process.execPath, [prismaJs, ...args], {
    cwd,
    env: {
      ...process.env,
      DATABASE_URL: dbUrl,
      NODE_ENV: 'test',
      NODE_PATH: path.resolve(process.cwd(), 'node_modules'),
    },
    encoding: 'utf-8',
  });
}

function signSessionCookie(token: string, secret: string): string {
  const signature = crypto.createHmac('sha256', secret).update(token).digest('base64');
  return `better-auth.session_token=${encodeURIComponent(`${token}.${signature}`)}`;
}

async function insertVerifiedSession(userId: string): Promise<{ sessionId: string; cookie: string }> {
  const prisma = getPrismaClient();
  const env = getEnv();
  const sessionId = crypto.randomUUID();
  const token = crypto.randomBytes(32).toString('hex');
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 6 * 3_600_000);

  await prisma.session.create({
    data: {
      id: sessionId,
      userId,
      token,
      expiresAt,
      createdAt: now,
      updatedAt: now,
    },
  });

  return {
    sessionId,
    cookie: signSessionCookie(token, env.BETTER_AUTH_SECRET),
  };
}

function buildApiRequest(urlPath: string, headers: Record<string, string> = {}): Request {
  const baseUrl = getEnv().BETTER_AUTH_URL ?? 'http://127.0.0.1:3100';
  const parsed = new URL(baseUrl);
  return new Request(`${parsed.origin}${urlPath}`, {
    method: 'GET',
    headers: {
      host: parsed.host,
      origin: parsed.origin,
      ...headers,
    },
  });
}

describe('T18 Integration: Restricted Deployment Readiness, Auth Boundaries, Heartbeat & Upgrade Rehearsal', () => {
  let db: Awaited<ReturnType<typeof createDedicatedTestDatabase>>;
  let previousTestDbUrl: string | undefined;
  let previousBackupMarkerPath: string | undefined;
  let previousRestoreMode: string | undefined;
  let previousStorageRoot: string | undefined;
  let tmpDir: string;
  let backupMarkerPath: string;

  let ownerId: string;
  let maintainerId: string;
  let ownerCookie: string;
  let maintainerCookie: string;
  let revokedCookie: string;
  let canaryMatterTitle: string;

  beforeAll(async () => {
    setupTestEncryptionKeys();
    previousTestDbUrl = process.env.TEST_DATABASE_URL;
    previousBackupMarkerPath = process.env.BACKUP_STATUS_MARKER_PATH;
    previousRestoreMode = process.env.RESTORE_MODE;
    previousStorageRoot = process.env.DOCUMENTS_STORAGE_ROOT;

    db = await createDedicatedTestDatabase();
    process.env.TEST_DATABASE_URL = db.url;
    await clearGlobalSingletons();

    const deployRes = runPrismaCli(['migrate', 'deploy'], db.url);
    if (deployRes.status !== 0) {
      throw new Error(`prisma migrate deploy failed: ${deployRes.stderr || deployRes.stdout}`);
    }

    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lawoffice-t18-int-'));
    const storageRoot = path.join(tmpDir, 'storage');
    fs.mkdirSync(storageRoot, { recursive: true });
    backupMarkerPath = path.join(tmpDir, 'backup-status.json');
    process.env.DOCUMENTS_STORAGE_ROOT = storageRoot;
    process.env.BACKUP_STATUS_MARKER_PATH = backupMarkerPath;
    process.env.RESTORE_MODE = 'false';

    const prisma = getPrismaClient();
    ownerId = crypto.randomUUID();
    maintainerId = crypto.randomUUID();

    await prisma.user.createMany({
      data: [
        {
          id: ownerId,
          name: 'الأستاذ محمد المالك',
          email: `t18.owner.${ownerId}@office.test`,
          emailVerified: true,
          role: 'OWNER',
          twoFactorEnabled: true,
        },
        {
          id: maintainerId,
          name: 'مهندس التشغيل',
          email: `t18.maint.${maintainerId}@office.test`,
          emailVerified: true,
          role: 'MAINTAINER',
          twoFactorEnabled: false,
        },
      ],
    });

    await prisma.account.createMany({
      data: [
        {
          id: crypto.randomUUID(),
          userId: ownerId,
          accountId: ownerId,
          providerId: 'credential',
          password: 'hashed-synthetic-password',
        },
        {
          id: crypto.randomUUID(),
          userId: maintainerId,
          accountId: maintainerId,
          providerId: 'credential',
          password: 'hashed-synthetic-password',
        },
      ],
    });

    await prisma.twoFactor.create({
      data: {
        id: crypto.randomUUID(),
        userId: ownerId,
        secret: 'synthetic-encrypted-secret',
        backupCodes: 'synthetic-encrypted-codes',
        verified: true,
      },
    });

    // Seed synthetic canary client & matter record to verify non-leakage in operational endpoints
    canaryMatterTitle = `CANARY_MATTER_${crypto.randomUUID()}`;
    const party = await prisma.party.create({
      data: {
        kind: 'PERSON',
        name: `CANARY_CLIENT_${crypto.randomUUID()}`,
        nameNormalized: 'canary_client',
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    await prisma.matter.create({
      data: {
        fileCode: `MAT-${crypto.randomUUID().slice(0, 8)}`,
        title: canaryMatterTitle,
        titleNormalized: canaryMatterTitle.toLowerCase(),
        kind: 'LITIGATION',
        createdById: ownerId,
        updatedById: ownerId,
        parties: {
          create: {
            partyId: party.id,
            role: 'CLIENT',
            createdById: ownerId,
            updatedById: ownerId,
          },
        },
      },
    });

    ownerCookie = (await insertVerifiedSession(ownerId)).cookie;
    maintainerCookie = (await insertVerifiedSession(maintainerId)).cookie;
    const revoked = await insertVerifiedSession(ownerId);
    revokedCookie = revoked.cookie;
    await prisma.session.delete({ where: { id: revoked.sessionId } });
  }, 60_000);

  afterAll(async () => {
    await clearGlobalSingletons();
    if (previousTestDbUrl === undefined) delete process.env.TEST_DATABASE_URL;
    else process.env.TEST_DATABASE_URL = previousTestDbUrl;
    if (previousBackupMarkerPath === undefined) delete process.env.BACKUP_STATUS_MARKER_PATH;
    else process.env.BACKUP_STATUS_MARKER_PATH = previousBackupMarkerPath;
    if (previousRestoreMode === undefined) delete process.env.RESTORE_MODE;
    else process.env.RESTORE_MODE = previousRestoreMode;
    if (previousStorageRoot === undefined) delete process.env.DOCUMENTS_STORAGE_ROOT;
    else process.env.DOCUMENTS_STORAGE_ROOT = previousStorageRoot;

    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
    if (db) {
      await db.drop();
    }
  });

  it('enforces auth boundaries across /api/operations/status, /api/documents, /api/finance, /api/exports, and service token headers', async () => {
    // 1. OWNER & MAINTAINER allowed on /api/operations/status
    const ownerRes = await opsStatusGET(buildApiRequest('/api/operations/status', { cookie: ownerCookie }));
    expect(ownerRes.status).toBe(200);
    expect(ownerRes.headers.get('cache-control')).toContain('no-store');
    const ownerBody = await ownerRes.json();
    expect(ownerBody.database.status).toBe('connected');
    expect(JSON.stringify(ownerBody)).not.toContain(canaryMatterTitle);

    const maintRes = await opsStatusGET(buildApiRequest('/api/operations/status', { cookie: maintainerCookie }));
    expect(maintRes.status).toBe(200);

    // 2. Unauthenticated & revoked session -> 401
    const unauthRes = await opsStatusGET(buildApiRequest('/api/operations/status'));
    expect(unauthRes.status).toBe(401);

    const revokedRes = await opsStatusGET(buildApiRequest('/api/operations/status', { cookie: revokedCookie }));
    expect(revokedRes.status).toBe(401);

    // 3. Cloudflare Access Service Token headers alone CANNOT authenticate app endpoints
    const serviceTokenHeaders = {
      'CF-Access-Client-Id': 'synthetic-service-token-id',
      'CF-Access-Client-Secret': 'synthetic-service-token-secret',
    };
    expect((await opsStatusGET(buildApiRequest('/api/operations/status', serviceTokenHeaders))).status).toBe(401);
    expect((await documentsGET(buildApiRequest('/api/documents', serviceTokenHeaders))).status).toBe(401);
    expect((await financeGET(buildApiRequest('/api/finance', serviceTokenHeaders))).status).toBe(401);
    expect((await exportsGET(buildApiRequest('/api/exports', serviceTokenHeaders))).status).toBe(401);

    // 4. MAINTAINER denied (403) on client matters/parties, documents, finance, exports
    expect((await documentsGET(buildApiRequest('/api/documents', { cookie: maintainerCookie }))).status).toBe(403);
    expect((await financeGET(buildApiRequest('/api/finance', { cookie: maintainerCookie }))).status).toBe(403);
    expect((await exportsGET(buildApiRequest('/api/exports', { cookie: maintainerCookie }))).status).toBe(403);

    const maintainerActor = createSyntheticActor({ id: maintainerId, role: 'MAINTAINER' });
    await expect(searchMatters({}, maintainerActor)).rejects.toThrow(AuthorizationError);
    await expect(
      saveParty(maintainerActor, {
        kind: 'PERSON',
        name: 'محاولة غير مصرح بها',
        idempotencyKey: crypto.randomUUID(),
      })
    ).rejects.toThrow(AuthorizationError);
  });

  it('updates real worker_heartbeat in idle and RESTORE_MODE, detects stale expiration, reads backup marker, and never leaks canaries', async () => {
    const prevDiskWarn = process.env.DISK_WARN_PERCENT;
    const prevDiskUrgent = process.env.DISK_URGENT_PERCENT;
    process.env.DISK_WARN_PERCENT = '98';
    process.env.DISK_URGENT_PERCENT = '99';
    getEnv(true);

    try {
      const prisma = getPrismaClient();
      const now = new Date();
      fs.writeFileSync(
        backupMarkerPath,
        JSON.stringify({
          schemaVersion: 1,
          lastAttemptStatus: 'SUCCESS',
          lastAttemptAt: now.toISOString(),
          lastHealthyBackupAt: now.toISOString(),
          backupId: 't18-int-bkp-001',
          repository: 'r2',
        }),
        'utf8'
      );

      // Seed a scheduled reminder job to verify RESTORE_MODE does not dispatch it
      const dueJob = await prisma.jobRun.create({
        data: {
          jobType: 'REMINDER_DELIVERY',
          sourceType: 'Task',
          sourceId: crypto.randomUUID(),
          sourceVersion: 1,
          payloadVersion: 1,
          scheduledAt: new Date(now.getTime() - 60_000),
          availableAt: new Date(now.getTime() - 60_000),
          status: 'PENDING',
          deduplicationKey: `t18-restore-${crypto.randomUUID()}`,
          payload: { title: canaryMatterTitle },
        },
      });

      // 1. Idle tick in normal mode (with restoreMode=false; let's test restoreMode=true first so job is untouched!)
      const restoreTick = await runReminderWorkerTick({
        workerId: 't18-int-worker',
        restoreMode: true,
        prismaClient: prisma,
      });
      expect(restoreTick.restoreMode).toBe(true);
      expect(restoreTick.claimedCount).toBe(0);

      const jobAfterRestore = await prisma.jobRun.findUniqueOrThrow({ where: { id: dueJob.id } });
      expect(jobAfterRestore.status).toBe('PENDING');

      const readyRestore = await healthReadyGET();
      expect(readyRestore.status).toBe(200);
      const readyRestoreBody = await readyRestore.json();
      expect(readyRestoreBody.checks.worker.status).toBe('restore_mode');
      expect(readyRestoreBody.checks.worker.restoreMode).toBe(true);
      expect(readyRestoreBody.checks.backup).toMatchObject({ status: 'healthy', reasonCode: 'OK' });
      expect(JSON.stringify(readyRestoreBody)).not.toContain(canaryMatterTitle);

      // Clean up pending job before idle normal tick
      await prisma.jobRun.delete({ where: { id: dueJob.id } });

      // 2. Idle tick in normal mode
      const idleTick = await runReminderWorkerTick({
        workerId: 't18-int-worker',
        restoreMode: false,
        prismaClient: prisma,
      });
      expect(idleTick.restoreMode).toBe(false);

      const readyHealthy = await (await healthReadyGET()).json();
      expect(readyHealthy.operationalStatus).toBe('ok');
      expect(readyHealthy.checks.worker.status).toBe('healthy');

      // 3. Stale heartbeat expiration
      await prisma.workerHeartbeat.update({
        where: { id: 'reminder-worker' },
        data: { lastPollAt: new Date(Date.now() - 10 * 60_000) },
      });
      const readyStale = await (await healthReadyGET()).json();
      expect(readyStale.operationalStatus).toBe('degraded');
      expect(readyStale.checks.worker.status).toBe('stale');
    } finally {
      if (prevDiskWarn === undefined) delete process.env.DISK_WARN_PERCENT;
      else process.env.DISK_WARN_PERCENT = prevDiskWarn;
      if (prevDiskUrgent === undefined) delete process.env.DISK_URGENT_PERCENT;
      else process.env.DISK_URGENT_PERCENT = prevDiskUrgent;
      getEnv(true);
    }
  });

  it('T18-R03: redacts worker_heartbeat.last_error canaries in /api/health/ready and /api/operations/status (OWNER & MAINTAINER)', async () => {
    const prisma = getPrismaClient();
    const now = new Date();
    const caseCanary = 'CASE-CANARY-18';
    const arabicClientCanary = 'أحمد محمود القصاص التجريبي';
    const pathCanary = '/var/lib/lawoffice/storage/client folder/confidential brief name.pdf';
    const bearerCanary = 'Bearer sk_canary_int_token_98765';
    const urlCanary = 'https://user:intsecret@internal.office.local/case?token=abc';
    const rawCanaryError = `ECONNREFUSED ${urlCanary} ${caseCanary} ${arabicClientCanary} ${pathCanary} ${bearerCanary}`;

    await prisma.workerHeartbeat.upsert({
      where: { id: 'reminder-worker' },
      create: {
        id: 'reminder-worker',
        workerId: 't18-r03-worker',
        lastPollAt: now,
        lastSuccessAt: new Date(now.getTime() - 30_000),
        lastErrorAt: now,
        lastError: rawCanaryError,
        restoreMode: false,
      },
      update: {
        workerId: 't18-r03-worker',
        lastPollAt: now,
        lastSuccessAt: new Date(now.getTime() - 30_000),
        lastErrorAt: now,
        lastError: rawCanaryError,
        restoreMode: false,
      },
    });

    const readyRes = await healthReadyGET();
    expect(readyRes.status).toBe(200);
    const readyBody = await readyRes.json();
    expect(readyBody.checks.worker.status).toBe('degraded');
    expect(readyBody.checks.worker.lastErrorCode).toBe('DATABASE_UNAVAILABLE');

    const ownerBody = await (await opsStatusGET(buildApiRequest('/api/operations/status', { cookie: ownerCookie }))).json();
    const maintBody = await (await opsStatusGET(buildApiRequest('/api/operations/status', { cookie: maintainerCookie }))).json();

    expect(ownerBody.worker.lastErrorCode).toBe('DATABASE_UNAVAILABLE');
    expect(maintBody.worker.lastErrorCode).toBe('DATABASE_UNAVAILABLE');

    for (const payload of [readyBody, ownerBody, maintBody]) {
      const serialized = JSON.stringify(payload);
      expect(serialized).not.toContain(caseCanary);
      expect(serialized).not.toContain(arabicClientCanary);
      expect(serialized).not.toContain(pathCanary);
      expect(serialized).not.toContain(bearerCanary);
      expect(serialized).not.toContain(urlCanary);
      expect(serialized).not.toContain('intsecret');
      expect(serialized).not.toContain('sanitizedLastError');
    }
  });

  it('T18-R04: verifies prod.env.example backup marker derivation, disk marker transitions across /api/health/ready & /api/operations/status, and feeds real JSON into runHealthCheck', async () => {
    const prisma = getPrismaClient();
    const prevOpsDir = process.env.LAWOFFICE_OPS_DIR;
    const prevMarkerPath = process.env.BACKUP_STATUS_MARKER_PATH;
    const prevDiskWarn = process.env.DISK_WARN_PERCENT;
    const prevDiskUrgent = process.env.DISK_URGENT_PERCENT;

    const opsTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lawoffice-r04-ops-'));
    const derivedMarkerPath = path.join(opsTmpDir, 'backup-status.json');
    const explicitMarkerPath = path.join(opsTmpDir, 'explicit-marker.json');

    try {
      // Parse ops/env/prod.env.example directly
      const envExampleRaw = fs.readFileSync(path.resolve(process.cwd(), 'ops/env/prod.env.example'), 'utf8');
      expect(envExampleRaw).toContain('LAWOFFICE_OPS_DIR=/var/lib/lawoffice/ops');
      expect(envExampleRaw).toContain('BACKUP_STATUS_MARKER_PATH=/var/lib/lawoffice/ops/backup-status.json');

      process.env.DISK_WARN_PERCENT = '98';
      process.env.DISK_URGENT_PERCENT = '99';

      // Keep worker healthy
      await prisma.workerHeartbeat.upsert({
        where: { id: 'reminder-worker' },
        create: {
          id: 'reminder-worker',
          workerId: 't18-r04-worker',
          lastPollAt: new Date(),
          lastSuccessAt: new Date(),
          lastErrorAt: null,
          lastError: null,
          restoreMode: false,
        },
        update: {
          workerId: 't18-r04-worker',
          lastPollAt: new Date(),
          lastSuccessAt: new Date(),
          lastErrorAt: null,
          lastError: null,
          restoreMode: false,
        },
      });

      const runbookExamples = parseRunbookBackupMarkerExamples(
        fs.readFileSync(path.resolve(process.cwd(), 'ops/runbooks/operations-upgrade-rollback.md'), 'utf8')
      );

      // 0. Unconfigured (neither LAWOFFICE_OPS_DIR nor BACKUP_STATUS_MARKER_PATH) -> NOT_CONFIGURED + degraded
      delete process.env.BACKUP_STATUS_MARKER_PATH;
      delete process.env.LAWOFFICE_OPS_DIR;
      getEnv(true);
      const unconfiguredRes = await (await healthReadyGET()).json();
      expect(unconfiguredRes.operationalStatus).toBe('degraded');
      expect(unconfiguredRes.checks.backup).toMatchObject({ status: 'unknown', reasonCode: 'NOT_CONFIGURED' });
      expect(unconfiguredRes.checks.disk).toMatchObject({ warnPercent: 98, urgentPercent: 99 });
      expect(typeof unconfiguredRes.checks.worker.staleThresholdSeconds).toBe('number');

      // 1. Test LAWOFFICE_OPS_DIR-only derivation (WITHOUT BACKUP_STATUS_MARKER_PATH)
      process.env.LAWOFFICE_OPS_DIR = opsTmpDir;
      getEnv(true);

      const kvStore = new Map<string, string>();
      const kv = {
        get: async (k: string) => kvStore.get(k) ?? null,
        put: async (k: string, v: string) => {
          kvStore.set(k, v);
        },
      };
      const capturedWebhooks: Array<Record<string, unknown>> = [];

      const probeWithRealReady = async () => {
        const res = await healthReadyGET();
        const bodyText = await res.text();
        const readyJson = JSON.parse(bodyText);
        const nowMs =
          typeof readyJson?.timestamp === 'string' && Number.isFinite(Date.parse(readyJson.timestamp))
            ? Date.parse(readyJson.timestamp)
            : Date.now();
        const fakeFetch: typeof fetch = async (input, init) => {
          const url = String(input);
          if (url.endsWith('/api/health/ready')) {
            return new Response(bodyText, {
              status: res.status,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          if (url.endsWith('/webhook') && init?.body) {
            capturedWebhooks.push(JSON.parse(String(init.body)));
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          }
          return new Response('not found', { status: 404 });
        };

        return {
          readyJson,
          monitorResult: await runHealthCheck(
            {
              READINESS_URL: 'https://office.example.com/api/health/ready',
              ACCESS_CLIENT_ID: 'synthetic-id',
              ACCESS_CLIENT_SECRET: 'synthetic-secret',
              ALERT_WEBHOOK_URL: 'https://hooks.example.com/webhook',
              STATE_KV: kv,
            },
            fakeFetch,
            () => nowMs
          ),
        };
      };

      // Missing marker
      const missingRes = await probeWithRealReady();
      expect(missingRes.readyJson.checks.backup).toMatchObject({ status: 'unknown', reasonCode: 'MARKER_MISSING' });
      expect(missingRes.monitorResult).toMatchObject({ ok: false, components: ['backup:unknown'], alertSent: true });

      // Recent success (from runbook example)
      const now = new Date();
      fs.writeFileSync(
        derivedMarkerPath,
        JSON.stringify({
          ...runbookExamples.success,
          lastAttemptAt: now.toISOString(),
          lastHealthyBackupAt: now.toISOString(),
        }),
        'utf8'
      );
      const okRes = await probeWithRealReady();
      expect(okRes.readyJson.checks.backup).toMatchObject({ status: 'healthy', reasonCode: 'OK' });
      expect(okRes.readyJson.checks.disk).toMatchObject({ warnPercent: 98, urgentPercent: 99 });
      expect(okRes.monitorResult).toMatchObject({ ok: true, event: 'RECOVERY', alertSent: true });

      // Lowercase negative control on documented example -> MARKER_INVALID
      fs.writeFileSync(
        derivedMarkerPath,
        JSON.stringify({
          ...runbookExamples.failedWithHealthy,
          lastAttemptStatus: 'failed',
          lastAttemptAt: now.toISOString(),
          lastHealthyBackupAt: now.toISOString(),
        }),
        'utf8'
      );
      const lowercaseRes = await probeWithRealReady();
      expect(lowercaseRes.readyJson.checks.backup).toMatchObject({ status: 'invalid', reasonCode: 'MARKER_INVALID' });
      expect(lowercaseRes.monitorResult).toMatchObject({ ok: false, severity: 'critical', components: ['backup:invalid'] });

      // Malformed JSON
      fs.writeFileSync(derivedMarkerPath, '{corrupt', 'utf8');
      const invalidRes = await probeWithRealReady();
      expect(invalidRes.readyJson.checks.backup).toMatchObject({ status: 'invalid', reasonCode: 'MARKER_INVALID' });
      expect(invalidRes.monitorResult).toMatchObject({ ok: false, severity: 'critical', components: ['backup:invalid'] });

      // Future timestamp
      fs.writeFileSync(
        derivedMarkerPath,
        JSON.stringify({
          schemaVersion: 1,
          lastAttemptStatus: 'SUCCESS',
          lastAttemptAt: new Date(Date.now() + 600_000).toISOString(),
          lastHealthyBackupAt: now.toISOString(),
        }),
        'utf8'
      );
      const futureRes = await probeWithRealReady();
      expect(futureRes.readyJson.checks.backup).toMatchObject({ status: 'invalid', reasonCode: 'FUTURE_TIMESTAMP' });

      // Failed latest despite earlier healthy (from runbook example)
      fs.writeFileSync(
        derivedMarkerPath,
        JSON.stringify({
          ...runbookExamples.failedWithHealthy,
          lastAttemptAt: now.toISOString(),
          lastHealthyBackupAt: now.toISOString(),
        }),
        'utf8'
      );
      const failedRes = await probeWithRealReady();
      expect(failedRes.readyJson.checks.backup).toMatchObject({ status: 'failed', reasonCode: 'LAST_ATTEMPT_FAILED' });
      expect(failedRes.monitorResult).toMatchObject({ ok: false, severity: 'critical', components: ['backup:failed'] });

      // Exact 24h (within 24h boundary -> OK; use 23h59m50s so test execution ms doesn't cross 24h+1ms)
      const within24h = new Date(Date.now() - (24 * 3_600_000 - 10_000)).toISOString();
      fs.writeFileSync(
        derivedMarkerPath,
        JSON.stringify({
          schemaVersion: 1,
          lastAttemptStatus: 'SUCCESS',
          lastAttemptAt: now.toISOString(),
          lastHealthyBackupAt: within24h,
        }),
        'utf8'
      );
      const exact24Res = await probeWithRealReady();
      expect(exact24Res.readyJson.checks.backup).toMatchObject({ status: 'healthy', reasonCode: 'OK' });

      // > 24h -> BACKUP_OVERDUE_24H
      const over24h = new Date(Date.now() - (24 * 3_600_000 + 5_000)).toISOString();
      fs.writeFileSync(
        derivedMarkerPath,
        JSON.stringify({
          schemaVersion: 1,
          lastAttemptStatus: 'SUCCESS',
          lastAttemptAt: now.toISOString(),
          lastHealthyBackupAt: over24h,
        }),
        'utf8'
      );
      const overdueRes = await probeWithRealReady();
      expect(overdueRes.readyJson.checks.backup).toMatchObject({ status: 'stale', reasonCode: 'BACKUP_OVERDUE_24H' });
      expect(overdueRes.monitorResult).toMatchObject({ ok: false, components: ['backup:stale'] });

      // Recovery & verify /api/operations/status matches
      fs.writeFileSync(
        derivedMarkerPath,
        JSON.stringify({
          schemaVersion: 1,
          lastAttemptStatus: 'SUCCESS',
          lastAttemptAt: new Date().toISOString(),
          lastHealthyBackupAt: new Date().toISOString(),
        }),
        'utf8'
      );
      const recoveredRes = await probeWithRealReady();
      expect(recoveredRes.readyJson.checks.backup).toMatchObject({ status: 'healthy', reasonCode: 'OK' });
      expect(recoveredRes.monitorResult).toMatchObject({ ok: true, event: 'RECOVERY', alertSent: true });

      const opsBody = await (await opsStatusGET(buildApiRequest('/api/operations/status', { cookie: ownerCookie }))).json();
      expect(opsBody.backup).toMatchObject({ status: 'healthy', reasonCode: 'OK' });

      // 2. Test explicit BACKUP_STATUS_MARKER_PATH precedence over LAWOFFICE_OPS_DIR
      process.env.BACKUP_STATUS_MARKER_PATH = explicitMarkerPath;
      getEnv(true);
      fs.writeFileSync(
        explicitMarkerPath,
        JSON.stringify({
          schemaVersion: 1,
          lastAttemptStatus: 'FAILED',
          lastAttemptAt: new Date().toISOString(),
          lastHealthyBackupAt: new Date().toISOString(),
        }),
        'utf8'
      );
      const explicitRes = await (await healthReadyGET()).json();
      expect(explicitRes.checks.backup).toMatchObject({ status: 'failed', reasonCode: 'LAST_ATTEMPT_FAILED' });
      expect(capturedWebhooks.length).toBeGreaterThanOrEqual(3);
    } finally {
      if (prevOpsDir === undefined) delete process.env.LAWOFFICE_OPS_DIR;
      else process.env.LAWOFFICE_OPS_DIR = prevOpsDir;
      if (prevMarkerPath === undefined) delete process.env.BACKUP_STATUS_MARKER_PATH;
      else process.env.BACKUP_STATUS_MARKER_PATH = prevMarkerPath;
      if (prevDiskWarn === undefined) delete process.env.DISK_WARN_PERCENT;
      else process.env.DISK_WARN_PERCENT = prevDiskWarn;
      if (prevDiskUrgent === undefined) delete process.env.DISK_URGENT_PERCENT;
      else process.env.DISK_URGENT_PERCENT = prevDiskUrgent;
      getEnv(true);
      fs.rmSync(opsTmpDir, { recursive: true, force: true });
    }
  });

  it('T18-TC-05: upgrades cleanly from T16 schema to latest with synthetic data and private file checksum intact', async () => {
    const upgradeDb = await createDedicatedTestDatabase();
    const upgradeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lawoffice-t18-upgrade-'));

    try {
      const migrationsSrc = path.resolve(process.cwd(), 'prisma/migrations');
      const allMigrations = fs
        .readdirSync(migrationsSrc)
        .filter((name) => fs.existsSync(path.join(migrationsSrc, name, 'migration.sql')))
        .sort();
      const t16Cutoff = '20261208000000_t16_export_jobs';
      const t16Migrations = allMigrations.filter((name) => name <= t16Cutoff);
      expect(t16Migrations).toContain(t16Cutoff);
      expect(t16Migrations.length).toBeLessThan(allMigrations.length);

      const tempPrismaDir = path.join(upgradeDir, 'prisma');
      const tempMigrationsDir = path.join(tempPrismaDir, 'migrations');
      fs.mkdirSync(tempMigrationsDir, { recursive: true });
      fs.copyFileSync(path.resolve(process.cwd(), 'prisma/schema.prisma'), path.join(tempPrismaDir, 'schema.prisma'));
      for (const mig of t16Migrations) {
        fs.cpSync(path.join(migrationsSrc, mig), path.join(tempMigrationsDir, mig), { recursive: true });
      }
      const prismaConfigHref = pathToFileURL(
        path.resolve(process.cwd(), 'node_modules/prisma/config.js')
      ).href;
      fs.writeFileSync(
        path.join(upgradeDir, 'prisma.config.ts'),
        `import { defineConfig } from ${JSON.stringify(prismaConfigHref)};\nexport default defineConfig({ datasource: { url: process.env.DATABASE_URL } });\n`,
        'utf8'
      );

      // 1. Deploy up to T16
      const t16Deploy = runPrismaCli(['migrate', 'deploy'], upgradeDb.url, upgradeDir);
      expect(t16Deploy.status, t16Deploy.stderr || t16Deploy.stdout).toBe(0);

      // 2. Seed synthetic user, party, matter, document + private file on disk
      const syntheticUserId = crypto.randomUUID();
      const syntheticPartyId = crypto.randomUUID();
      const syntheticMatterId = crypto.randomUUID();
      const syntheticDocId = crypto.randomUUID();
      const syntheticVersionId = crypto.randomUUID();
      const syntheticPdfBytes = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n', 'utf8');
      const expectedSha256 = crypto.createHash('sha256').update(syntheticPdfBytes).digest('hex');
      const privateFilePath = path.join(upgradeDir, `${syntheticVersionId}.pdf`);
      fs.writeFileSync(privateFilePath, syntheticPdfBytes);

      await upgradeDb.pool.query(
        `INSERT INTO "user" (id, name, email, "emailVerified", role, "twoFactorEnabled", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, true, 'OWNER', true, NOW(), NOW())`,
        [syntheticUserId, 'مستخدم الترقية', `upgrade.${syntheticUserId}@office.test`]
      );
      await upgradeDb.pool.query(
        `INSERT INTO "party" (id, kind, name, "nameNormalized", "createdById", "updatedById", "createdAt", "updatedAt")
         VALUES ($1, 'PERSON', $2, $3, $4, $4, NOW(), NOW())`,
        [syntheticPartyId, 'موكل الترقية', 'موكل الترقية', syntheticUserId]
      );
      await upgradeDb.pool.query(
        `INSERT INTO "matter" (id, "fileCode", title, "titleNormalized", kind, "createdById", "updatedById", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, $4, 'LITIGATION', $5, $5, NOW(), NOW())`,
        [syntheticMatterId, `UPG-${syntheticMatterId.slice(0, 6)}`, 'ملف ترقية من T16', 'ملف ترقية من t16', syntheticUserId]
      );
      await upgradeDb.pool.query(
        `INSERT INTO "matter_party" (id, "matterId", "partyId", role, "createdById", "updatedById", "createdAt", "updatedAt")
         VALUES ($1, $2, $3, 'CLIENT', $4, $4, NOW(), NOW())`,
        [crypto.randomUUID(), syntheticMatterId, syntheticPartyId, syntheticUserId]
      );
      await upgradeDb.pool.query(
        `INSERT INTO "document" (id, title, title_normalized, document_type, matter_id, created_by_id, updated_by_id, created_at, updated_at)
         VALUES ($1, $2, $3, 'OTHER', $4, $5, $5, NOW(), NOW())`,
        [syntheticDocId, 'مستند ترقية', 'مستند ترقية', syntheticMatterId, syntheticUserId]
      );
      await upgradeDb.pool.query(
        `INSERT INTO "document_version" (id, document_id, version_number, object_key, original_filename, declared_mime, size_bytes, sha256, upload_status, scan_status, created_by_id, created_at)
         VALUES ($1, $2, 1, $3, 'upgrade.pdf', 'application/pdf', $4, $5, 'READY', 'NOT_SCANNED_POLICY', $6, NOW())`,
        [syntheticVersionId, syntheticDocId, `${syntheticVersionId}.pdf`, syntheticPdfBytes.length, expectedSha256, syntheticUserId]
      );

      // 3. Upgrade to latest migrations (T17+)
      const latestDeploy = runPrismaCli(['migrate', 'deploy'], upgradeDb.url, process.cwd());
      expect(latestDeploy.status, latestDeploy.stderr || latestDeploy.stdout).toBe(0);

      // 4. Verify prisma migrate status & second no-op deploy
      const statusRes = runPrismaCli(['migrate', 'status'], upgradeDb.url, process.cwd());
      expect(statusRes.status, statusRes.stderr || statusRes.stdout).toBe(0);

      const secondDeploy = runPrismaCli(['migrate', 'deploy'], upgradeDb.url, process.cwd());
      expect(secondDeploy.status, secondDeploy.stderr || secondDeploy.stdout).toBe(0);

      // 5. Confirm synthetic rows and private file checksum survive intact
      const docRow = await upgradeDb.pool.query<{ sha256: string; object_key: string }>(
        'SELECT sha256, object_key FROM "document_version" WHERE id = $1',
        [syntheticVersionId]
      );
      expect(docRow.rows).toHaveLength(1);
      expect(docRow.rows[0].sha256).toBe(expectedSha256);

      const diskSha256 = crypto
        .createHash('sha256')
        .update(fs.readFileSync(privateFilePath))
        .digest('hex');
      expect(diskSha256).toBe(expectedSha256);
    } finally {
      try {
        fs.rmSync(upgradeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        // Ignore transient Windows file lock on temp dir cleanup
      }
      await upgradeDb.drop();
    }
  }, 90_000);

  it('T18-R08: verifies real Chromium-rendered Arabic PDF content (HEARING_LIST R08-2026-01 pass + wrong-content fail) and saves evidence', async () => {
    const htmlValid = renderPrintHtmlDocument({
      kind: 'HEARING_LIST',
      meta: {
        reportType: 'HEARING_LIST',
        titleAr: 'كشف الجلسات — R08-2026-01',
        office: { officeName: 'مكتب المحاماة التجريبي', contactLine: null, address: null },
        generatedById: 'u-1',
        generatedByName: 'الأستاذ أحمد المالك التجريبي',
        generatedAtIso: '2026-12-18T12:00:00.000Z',
        generatedAtArabic: '2026-12-18 12:00',
        filterSummary: 'ملف R08-2026-01',
      },
      dateFrom: '2026-12-18',
      dateTo: '2026-12-18',
      courtName: 'محكمة القاهرة الابتدائية',
      matterFileCode: 'R08-2026-01',
      rows: [
        {
          hearingId: 'h-1',
          hearingDate: '2026-12-18',
          hearingDateArabic: '2026-12-18',
          hearingTime: '09:30',
          hearingTimeDisplay: '09:30 ص',
          status: 'SCHEDULED',
          matterId: 'm-1',
          matterFileCode: 'R08-2026-01',
          matterTitle: 'دعوى تعويض تجريبية R08',
          clientNames: 'أحمد محمود التجريبي',
          courtName: 'محكمة القاهرة الابتدائية',
          circuitName: null,
          caseNumberLabel: '1234 / 2026',
          paperLocationName: null,
          purpose: 'مرافعة',
          resultSummary: null,
        },
      ],
      truncated: false,
      totalRowCount: 1,
    });

    const pdfValid = await renderHtmlToPdfBuffer(htmlValid);
    const extractedValid = verifyPdfContent(pdfValid, {
      expectedIdentifiers: ['R08-2026-01'],
      expectedArabicTokens: ['كشف الجلسات', 'القاهرة', 'تعويض', 'أحمد'],
    });
    expect(extractedValid.normalizedText).toContain('R08-2026-01');

    // Wrong-content valid PDF with same NotoSansArabic font must THROW for R08-2026-01
    const htmlOther = renderPrintHtmlDocument({
      kind: 'HEARING_LIST',
      meta: {
        reportType: 'HEARING_LIST',
        titleAr: 'كشف الجلسات — R08-OTHER-99',
        office: { officeName: 'مكتب المحاماة التجريبي', contactLine: null, address: null },
        generatedById: 'u-1',
        generatedByName: 'الأستاذ محمود التجريبي',
        generatedAtIso: '2026-12-18T12:00:00.000Z',
        generatedAtArabic: '2026-12-18 12:00',
        filterSummary: 'ملف R08-OTHER-99',
      },
      dateFrom: '2026-12-18',
      dateTo: '2026-12-18',
      courtName: 'محكمة الإسكندرية الابتدائية',
      matterFileCode: 'R08-OTHER-99',
      rows: [
        {
          hearingId: 'h-2',
          hearingDate: '2026-12-18',
          hearingDateArabic: '2026-12-18',
          hearingTime: '11:00',
          hearingTimeDisplay: '11:00 ص',
          status: 'SCHEDULED',
          matterId: 'm-2',
          matterFileCode: 'R08-OTHER-99',
          matterTitle: 'دعوى إيجار مغايرة',
          clientNames: 'سعيد محمود التجريبي',
          courtName: 'محكمة الإسكندرية الابتدائية',
          circuitName: null,
          caseNumberLabel: '9999 / 2026',
          paperLocationName: null,
          purpose: 'تقديم مستندات',
          resultSummary: null,
        },
      ],
      truncated: false,
      totalRowCount: 1,
    });
    const pdfOther = await renderHtmlToPdfBuffer(htmlOther);
    expect(() =>
      verifyPdfContent(pdfOther, {
        expectedIdentifiers: ['R08-2026-01'],
        expectedArabicTokens: ['دعوى تعويض تجريبية', 'القاهرة'],
      })
    ).toThrow();

    // Save sanitized rendered sample PDF & extracted text summary under test-results/t18/evidence/
    const evidenceDir = path.resolve(process.cwd(), 'test-results/t18/evidence');
    fs.mkdirSync(evidenceDir, { recursive: true });
    fs.writeFileSync(path.join(evidenceDir, 'r08-sample-hearing-list.pdf'), pdfValid);
    fs.writeFileSync(
      path.join(evidenceDir, 'r08-sample-hearing-list.extracted.txt'),
      `fonts=${extractPdfText(pdfValid).fontNames.join(',')}\nnormalizedText=${extractedValid.normalizedText}\n`,
      'utf8'
    );
  }, 60_000);
});