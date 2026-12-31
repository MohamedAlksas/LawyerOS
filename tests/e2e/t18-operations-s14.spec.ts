import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { hashPassword } from 'better-auth/crypto';
import { getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import { createLocalDocumentStorage } from '@/modules/documents';
import {
  deleteT04Owner,
  revokeAllSessionsForUser,
  seedT04Owner,
  signInWithTotp,
  type T04Owner,
} from '../helpers/t04-auth';
import { expectNoPageOverflow, expectTouchTarget, expectVisibleFocus } from '../helpers/t04-layout';
import { snapshotStorage } from '../helpers/t04-storage';
import { buildSyntheticPdf } from '../helpers/synthetic-files';
import { cleanupTrackedFixtures, createValidatedTestPool } from '../helpers/test-db';
import { pathToFileURL } from 'node:url';
import { parseRunbookBackupMarkerExamples } from '../../ops/scripts/t18-verify-helpers.mjs';

type PostDrillReportFn = (opts: {
  reportUrl: string;
  reportToken: string;
  payload: Record<string, unknown>;
  timeoutMs?: number;
  maxResponseBytes?: number;
  fetchImpl?: typeof fetch;
}) => Promise<{
  attempted: boolean;
  ok: boolean;
  status: number | null;
  idempotentReplay: boolean;
  displacedLatest: boolean;
  drillId?: string;
  eventTimestamp?: string;
  error?: string;
}>;

let cachedPostDrillReport: PostDrillReportFn | null = null;
async function loadPostDrillReport(): Promise<PostDrillReportFn> {
  if (!cachedPostDrillReport) {
    const modUrl = pathToFileURL(path.resolve(process.cwd(), 'ops/scripts/drill-t19-backup-restore.mjs')).href;
    const dynamicImport = new Function('u', 'return import(u)') as (u: string) => Promise<{ postDrillReport: PostDrillReportFn }>;
    const mod = await dynamicImport(modUrl);
    cachedPostDrillReport = mod.postDrillReport;
  }
  return cachedPostDrillReport;
}

const EVIDENCE_DIR = path.resolve(process.cwd(), 'test-results/t18/evidence');

interface MaintainerFixture {
  id: string;
  email: string;
  password: string;
}

async function seedMaintainer(label: string): Promise<MaintainerFixture> {
  const suffix = crypto.randomUUID().slice(0, 10);
  const id = crypto.randomUUID();
  const email = `t18.maint.${label}.${suffix}@office.test`;
  const password = `T18Maint!${suffix}`;
  const hashed = await hashPassword(password);

  const { pool } = createValidatedTestPool();
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      'INSERT INTO "user" (id, name, email, "emailVerified", role, "twoFactorEnabled", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, $4, false, NOW(), NOW())',
      [id, 'مهندس التشغيل', email, 'MAINTAINER']
    );
    await client.query(
      'INSERT INTO "account" (id, "userId", "providerId", "accountId", password, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, NOW(), NOW())',
      [crypto.randomUUID(), id, 'credential', id, hashed]
    );
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
    await pool.end();
  }

  return { id, email, password };
}

async function deleteMaintainer(id: string): Promise<void> {
  const { pool } = createValidatedTestPool();
  try {
    await cleanupTrackedFixtures(pool, { userIds: [id] });
  } finally {
    await pool.end();
  }
}

test.describe('T18 E2E: Operations Status (S14), Auth Boundaries & ADR 0003 Upload', () => {
  let owner: T04Owner;
  let maintainer: MaintainerFixture;
  let canaryMatterTitle: string;
  let createdDocumentId: string | null = null;
  let createdMatterId: string | null = null;
  let createdPartyId: string | null = null;

  test.beforeEach(async () => {
    fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
    const suffix = crypto.randomUUID().slice(0, 8);
    owner = await seedT04Owner({ label: `t18-${suffix}` });
    maintainer = await seedMaintainer(suffix);
    canaryMatterTitle = `CANARY_E2E_MATTER_${suffix}`;
  });

  test.afterEach(async () => {
    const prisma = getPrismaClient();
    const storageRoot =
      process.env.T18_E2E_STORAGE_ROOT ||
      process.env.DOCUMENTS_STORAGE_ROOT ||
      path.join(os.tmpdir(), 'lawoffice-t18-e2e');
    const storage = createLocalDocumentStorage(storageRoot);

    if (createdDocumentId) {
      const versions = await prisma.documentVersion.findMany({
        where: { documentId: createdDocumentId },
        select: { objectKey: true },
      });
      for (const v of versions) {
        await storage.deleteReady(v.objectKey).catch(() => {});
      }
      await prisma.uploadAttempt.deleteMany({ where: { documentId: createdDocumentId } }).catch(() => {});
      await prisma.documentVersion.deleteMany({ where: { documentId: createdDocumentId } }).catch(() => {});
      await prisma.document.deleteMany({ where: { id: createdDocumentId } }).catch(() => {});
      createdDocumentId = null;
    }
    if (createdMatterId) {
      await prisma.matter.deleteMany({ where: { id: createdMatterId } }).catch(() => {});
      createdMatterId = null;
    }
    if (createdPartyId) {
      await prisma.party.deleteMany({ where: { id: createdPartyId } }).catch(() => {});
      createdPartyId = null;
    }

    await deleteMaintainer(maintainer.id);
    await deleteT04Owner(owner.id);
    await closeDbPool().catch(() => {});
  });

  test('T18 S14 @responsive @a11y: OWNER views /settings/operations RTL, refreshes status, keyboard focus, 200% zoom, zero client leakage', async ({
    page,
  }, testInfo) => {
    await signInWithTotp(page, owner);
    await page.goto('/settings/operations');

    await expect(page.getByRole('heading', { level: 1, name: /حالة التشغيل والنظام/ })).toBeVisible();
    await expect(page.locator('[dir="rtl"][lang="ar-EG"]').first()).toBeVisible();
    expect(await page.locator('bdi[dir="ltr"]').count()).toBeGreaterThan(0);

    // Status badges contain explicit Arabic text beyond color
    await expect(page.getByTestId('ops-overall-badge')).toBeVisible();
    await expect(page.getByTestId('ops-db-badge')).toContainText('سليم');
    await expect(page.getByTestId('ops-scan-badge')).toContainText('لم يُفحص ضد الفيروسات');

    // Keyboard focus & touch target on «تحديث الحالة»
    const refreshBtn = page.getByTestId('ops-refresh-button');
    await expectTouchTarget(refreshBtn);
    await refreshBtn.focus();
    await expectVisibleFocus(page, refreshBtn);

    const statusResponsePromise = page.waitForResponse(
      (res) => res.url().includes('/api/operations/status') && res.request().method() === 'GET'
    );
    await refreshBtn.click();
    const statusRes = await statusResponsePromise;
    expect(statusRes.status()).toBe(200);
    expect(statusRes.headers()['cache-control']).toContain('no-store');

    // Responsive overflow check at current viewport (1440 / 768 / 390) + 200% text zoom
    await expectNoPageOverflow(page);
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '200%';
    });
    await expectNoPageOverflow(page);
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '';
    });

    // Zero client data in browser storage; Cache Storage may only contain static allowlist assets
    const storage = await snapshotStorage(page);
    expect(JSON.stringify(storage.localStorage)).not.toContain(canaryMatterTitle);
    expect(JSON.stringify(storage.sessionStorage)).not.toContain(canaryMatterTitle);
    const staticAllowlist = new Set([
      '/offline.html',
      '/manifest.webmanifest',
      '/icons/icon.svg',
      '/icons/icon-192.png',
      '/icons/icon-512.png',
      '/icons/icon-maskable.png',
      '/icons/apple-touch-icon.png',
      '/icons/favicon-32.png',
      '/icons/favicon-16.png',
      '/icons/favicon.ico',
      '/fonts/noto-sans-arabic-400.woff2',
      '/fonts/noto-sans-arabic-latin.woff2',
    ]);
    const cachedPaths = await page.evaluate(async () => {
      if (!('caches' in window)) return [];
      const names = await caches.keys();
      const paths: string[] = [];
      for (const name of names) {
        const cache = await caches.open(name);
        const reqs = await cache.keys();
        for (const r of reqs) {
          paths.push(new URL(r.url).pathname);
        }
      }
      return paths;
    });
    for (const p of cachedPaths) {
      expect(staticAllowlist.has(p), `Unexpected cached route: ${p}`).toBe(true);
      expect(p).not.toBe('/settings/operations');
      expect(p.startsWith('/api/')).toBe(false);
    }

    const width = page.viewportSize()?.width ?? 1440;
    await page.screenshot({
      path: path.join(EVIDENCE_DIR, `s14-operations-${testInfo.project.name}-${width}.png`),
      fullPage: true,
    });
  });

  test('T18 auth boundaries: MAINTAINER accesses /settings/operations only, denied on client/finance/exports, unauth & revoked blocked', async ({
    page,
  }) => {
    // 1. Unauthenticated redirect on /settings/operations
    await page.goto('/settings/operations');
    await expect(page).toHaveURL(/\/login/);

    // 2. MAINTAINER sign-in (no TOTP required)
    await page.locator('#email').fill(maintainer.email);
    await page.locator('#password').fill(maintainer.password);
    await page.locator('button[type="submit"]').click();
    await expect(page).not.toHaveURL(/\/login/);

    await page.goto('/settings/operations');
    await expect(page.getByRole('heading', { level: 1, name: /حالة التشغيل والنظام/ })).toBeVisible();

    // MAINTAINER does not see client nav items
    await expect(page.locator('nav a[href="/matters"]')).toHaveCount(0);
    await expect(page.locator('nav a[href="/documents"]')).toHaveCount(0);
    await expect(page.locator('nav a[href="/finance"]')).toHaveCount(0);

    // MAINTAINER denied on client/document/finance/export APIs (authenticated via page.request)
    expect((await page.request.get('/api/documents')).status()).toBe(403);
    expect((await page.request.get('/api/finance')).status()).toBe(403);
    expect((await page.request.get('/api/exports')).status()).toBe(403);

    // Revoked session is rejected on /api/operations/status and /settings/operations
    await revokeAllSessionsForUser(maintainer.id);
    expect((await page.request.get('/api/operations/status')).status()).toBe(401);
    await page.goto('/settings/operations');
    await expect(page).toHaveURL(/\/login/);
  });

  test('T18-TC-03: ADR 0003 PDF upload READY + NOT_SCANNED_POLICY, invalid file rejection, and strict download denial', async ({
    page,
    request,
  }) => {
    const prisma = getPrismaClient();
    const party = await prisma.party.create({
      data: {
        kind: 'PERSON',
        name: `موكل مستند ${crypto.randomUUID().slice(0, 6)}`,
        nameNormalized: 'موكل مستند',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    createdPartyId = party.id;

    const matter = await prisma.matter.create({
      data: {
        fileCode: `E2E-${crypto.randomUUID().slice(0, 8)}`,
        title: canaryMatterTitle,
        titleNormalized: canaryMatterTitle.toLowerCase(),
        kind: 'LITIGATION',
        createdById: owner.id,
        updatedById: owner.id,
        parties: {
          create: {
            partyId: party.id,
            role: 'CLIENT',
            createdById: owner.id,
            updatedById: owner.id,
          },
        },
      },
    });
    createdMatterId = matter.id;

    // Sign in as OWNER
    await signInWithTotp(page, owner);

    const pdfBytes = buildSyntheticPdf('T18 synthetic legal brief');
    const originHeader = new URL(page.url()).origin;

    // Begin upload
    const beginRes = await page.request.post('/api/documents/uploads', {
      headers: { Origin: originHeader },
      data: {
        title: 'مذكرة دفاع تجريبية T18',
        documentType: 'MEMORANDUM',
        matterId: matter.id,
        originalFilename: 't18-brief.pdf',
        declaredMime: 'application/pdf',
        expectedSizeBytes: pdfBytes.length,
        idempotencyKey: crypto.randomUUID(),
      },
    });
    expect(beginRes.status()).toBe(201);
    const beginJson = await beginRes.json();
    const attemptId: string = beginJson.data.id;

    // Invalid file bytes rejected (uses its own upload attempt)
    const invalidBeginRes = await page.request.post('/api/documents/uploads', {
      headers: { Origin: originHeader },
      data: {
        title: 'ملف غير صالح T18',
        documentType: 'MEMORANDUM',
        matterId: matter.id,
        originalFilename: 'invalid-t18.pdf',
        declaredMime: 'application/pdf',
        expectedSizeBytes: 24,
        idempotencyKey: crypto.randomUUID(),
      },
    });
    expect(invalidBeginRes.status()).toBe(201);
    const invalidAttemptId: string = (await invalidBeginRes.json()).data.id;
    const invalidPutRes = await page.request.put(`/api/documents/uploads/${invalidAttemptId}/content`, {
      headers: { 'Content-Type': 'application/pdf', Origin: originHeader },
      data: Buffer.from('MZ-NOT-A-PDF-EXECUTABLE', 'utf8'),
    });
    expect(invalidPutRes.ok()).toBe(false);

    // Valid PDF upload & finalize
    const putRes = await page.request.put(`/api/documents/uploads/${attemptId}/content`, {
      headers: { 'Content-Type': 'application/pdf', Origin: originHeader },
      data: pdfBytes,
    });
    expect(putRes.status()).toBe(200);

    const finRes = await page.request.post(`/api/documents/uploads/${attemptId}/finalize`, {
      headers: { Origin: originHeader },
      data: {},
    });
    expect(finRes.status()).toBe(200);
    const finJson = await finRes.json();
    createdDocumentId = finJson.data.id;
    expect(finJson.data.currentVersion.uploadStatus).toBe('READY');
    expect(finJson.data.currentVersion.scanStatus).toBe('NOT_SCANNED_POLICY');

    // Everyday /documents list hides routine unscanned badge and points to document detail
    await page.goto(`/documents?matterId=${matter.id}`);
    await expect(page.getByText('مذكرة دفاع تجريبية T18')).toBeVisible();
    await expect(page.getByTestId(`document-scan-badge-${createdDocumentId}`)).toHaveCount(0);
    await expect(page.getByTestId('documents-safety-note')).toBeVisible();
    // Document detail still displays truthful unscanned status
    await page.goto(`/documents/${createdDocumentId}`);
    await expect(page.getByTestId('detail-scan-status-badge')).toContainText('لم يُفحص ضد الفيروسات');

    // Unauthenticated & monitoring-header-only requests cannot retrieve document bytes or metadata
    expect(
      (
        await request.get(`/api/documents/${createdDocumentId}/content`, {
          headers: {
            'CF-Access-Client-Id': 'synthetic-monitor-id',
            'CF-Access-Client-Secret': 'synthetic-monitor-secret',
          },
        })
      ).status()
    ).toBe(401);
    expect((await request.get(`/api/documents/${createdDocumentId}`)).status()).toBe(401);

    // Revoked OWNER session cannot retrieve bytes
    await revokeAllSessionsForUser(owner.id);
    expect((await page.request.get(`/api/documents/${createdDocumentId}/content`)).status()).toBe(401);
  });

  test('T18-R03: /settings/operations SSR HTML & post-refresh DOM render localized Arabic error + closed lastErrorCode for OWNER & MAINTAINER with zero canaries', async ({
    page,
  }) => {
    const prisma = getPrismaClient();
    const now = new Date();
    const caseCanary = 'CASE-CANARY-18';
    const arabicClientCanary = 'أحمد محمود القصاص التجريبي';
    const pathCanary = '/var/lib/lawoffice/storage/client folder/confidential brief name.pdf';
    const bearerCanary = 'Bearer sk_e2e_canary_secret_4455';
    const urlCanary = 'https://user:e2epass@internal.office.local/doc?token=xyz';
    const rawError = `ECONNREFUSED ${urlCanary} ${caseCanary} ${arabicClientCanary} ${pathCanary} ${bearerCanary}`;

    const previousHeartbeat = await prisma.workerHeartbeat.findUnique({ where: { id: 'reminder-worker' } });
    await prisma.workerHeartbeat.upsert({
      where: { id: 'reminder-worker' },
      create: {
        id: 'reminder-worker',
        workerId: 't18-e2e-r03-worker',
        lastPollAt: now,
        lastSuccessAt: new Date(now.getTime() - 20_000),
        lastErrorAt: now,
        lastError: rawError,
        restoreMode: false,
      },
      update: {
        workerId: 't18-e2e-r03-worker',
        lastPollAt: now,
        lastSuccessAt: new Date(now.getTime() - 20_000),
        lastErrorAt: now,
        lastError: rawError,
        restoreMode: false,
      },
    });

    try {
      const assertNoCanaries = (text: string) => {
        expect(text).not.toContain(caseCanary);
        expect(text).not.toContain(arabicClientCanary);
        expect(text).not.toContain(pathCanary);
        expect(text).not.toContain(bearerCanary);
        expect(text).not.toContain(urlCanary);
        expect(text).not.toContain('e2epass');
      };

      // 1. OWNER: SSR HTML + post-refresh DOM
      await signInWithTotp(page, owner);
      const ownerSsrRes = await page.request.get('/settings/operations');
      expect(ownerSsrRes.status()).toBe(200);
      expect(ownerSsrRes.headers()['cache-control'] ?? '').toContain('no-store');
      const ownerSsrHtml = await ownerSsrRes.text();
      expect(ownerSsrHtml).toContain('DATABASE_UNAVAILABLE');
      expect(ownerSsrHtml).toContain('تعذر الاتصال بقاعدة البيانات أثناء تنفيذ دورة عامل الخلفية.');
      assertNoCanaries(ownerSsrHtml);

      await page.goto('/settings/operations');
      const refreshBtn = page.getByTestId('ops-refresh-button');
      const statusRespPromise = page.waitForResponse(
        (res) => res.url().includes('/api/operations/status') && res.request().method() === 'GET'
      );
      await refreshBtn.click();
      const statusResp = await statusRespPromise;
      const statusText = await statusResp.text();
      assertNoCanaries(statusText);

      await expect(page.getByTestId('ops-worker-error-code')).toHaveText('DATABASE_UNAVAILABLE');
      await expect(page.getByTestId('ops-worker-error-box')).toContainText(
        'تعذر الاتصال بقاعدة البيانات أثناء تنفيذ دورة عامل الخلفية.'
      );
      assertNoCanaries(await page.content());
      const ownerStorage = await snapshotStorage(page);
      assertNoCanaries(JSON.stringify(ownerStorage));

      // Sign out OWNER and verify MAINTAINER sees the same sanitized error
      await page.context().clearCookies();
      await page.goto('/login');
      await page.locator('#email').fill(maintainer.email);
      await page.locator('#password').fill(maintainer.password);
      await page.locator('button[type="submit"]').click();
      await expect(page).not.toHaveURL(/\/login/);

      const maintSsrRes = await page.request.get('/settings/operations');
      expect(maintSsrRes.status()).toBe(200);
      const maintSsrHtml = await maintSsrRes.text();
      expect(maintSsrHtml).toContain('DATABASE_UNAVAILABLE');
      assertNoCanaries(maintSsrHtml);

      await page.goto('/settings/operations');
      await expect(page.getByTestId('ops-worker-error-code')).toHaveText('DATABASE_UNAVAILABLE');
      await expect(page.getByTestId('ops-worker-error-box')).toContainText(
        'تعذر الاتصال بقاعدة البيانات أثناء تنفيذ دورة عامل الخلفية.'
      );
      assertNoCanaries(await page.content());
    } finally {
      if (previousHeartbeat) {
        await prisma.workerHeartbeat.update({
          where: { id: 'reminder-worker' },
          data: {
            workerId: previousHeartbeat.workerId,
            lastPollAt: previousHeartbeat.lastPollAt,
            lastSuccessAt: previousHeartbeat.lastSuccessAt,
            lastErrorAt: previousHeartbeat.lastErrorAt,
            lastError: previousHeartbeat.lastError,
            restoreMode: previousHeartbeat.restoreMode,
          },
        });
      } else {
        await prisma.workerHeartbeat.deleteMany({ where: { id: 'reminder-worker' } });
      }
    }
  });

  test('T18-R07: authenticated navigation across /imports, /settings/operations, document download, and logout enforces private no-store and zero confidential cache', async ({
    page,
  }) => {
    const prisma = getPrismaClient();
    const suffix = crypto.randomUUID().slice(0, 6);
    const party = await prisma.party.create({
      data: {
        kind: 'PERSON',
        name: `موكل كاش ${suffix}`,
        nameNormalized: `موكل كاش ${suffix}`,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    createdPartyId = party.id;

    const matter = await prisma.matter.create({
      data: {
        fileCode: `R07-${suffix}`,
        title: `قضية سرية ${suffix}`,
        titleNormalized: `قضية سرية ${suffix}`,
        kind: 'LITIGATION',
        createdById: owner.id,
        updatedById: owner.id,
        parties: {
          create: {
            partyId: party.id,
            role: 'CLIENT',
            createdById: owner.id,
            updatedById: owner.id,
          },
        },
      },
    });
    createdMatterId = matter.id;

    await signInWithTotp(page, owner);
    const originHeader = new URL(page.url()).origin;
    const pdfBytes = buildSyntheticPdf(`T18-R07 confidential ${suffix}`);

    const beginRes = await page.request.post('/api/documents/uploads', {
      headers: { Origin: originHeader },
      data: {
        title: `مستند سري ${suffix}`,
        documentType: 'MEMORANDUM',
        matterId: matter.id,
        originalFilename: `r07-${suffix}.pdf`,
        declaredMime: 'application/pdf',
        expectedSizeBytes: pdfBytes.length,
        idempotencyKey: crypto.randomUUID(),
      },
    });
    expect(beginRes.status()).toBe(201);
    const attemptId = (await beginRes.json()).data.id as string;

    expect(
      (
        await page.request.put(`/api/documents/uploads/${attemptId}/content`, {
          headers: { 'Content-Type': 'application/pdf', Origin: originHeader },
          data: pdfBytes,
        })
      ).status()
    ).toBe(200);

    const finRes = await page.request.post(`/api/documents/uploads/${attemptId}/finalize`, {
      headers: { Origin: originHeader },
      data: {},
    });
    expect(finRes.status()).toBe(200);
    createdDocumentId = (await finRes.json()).data.id as string;

    // 1. /imports & /settings/operations Cache-Control: private, no-store
    for (const route of ['/imports', '/settings/operations']) {
      const resp = await page.goto(route);
      expect(resp?.status()).toBe(200);
      const cc = (resp?.headers()['cache-control'] ?? '').toLowerCase();
      expect(cc).toContain('no-store');
      expect(cc).toContain('private');
    }

    // 2. Document content download Cache-Control: private, no-store
    const dlRes = await page.request.get(`/api/documents/${createdDocumentId}/content`);
    expect(dlRes.status()).toBe(200);
    const dlCc = (dlRes.headers()['cache-control'] ?? '').toLowerCase();
    expect(dlCc).toContain('no-store');
    expect(dlCc).toContain('private');

    // 3. Logout & verify Cache Storage / localStorage / sessionStorage contain zero confidential data
    await page.request.post('/api/auth/sign-out', { headers: { Origin: originHeader }, data: {} });
    await page.goto('/login');

    const storage = await snapshotStorage(page);
    expect(JSON.stringify(storage.localStorage)).not.toContain(`مستند سري ${suffix}`);
    expect(JSON.stringify(storage.sessionStorage)).not.toContain(`مستند سري ${suffix}`);

    const cachedPaths = await page.evaluate(async () => {
      if (!('caches' in window)) return [];
      const names = await caches.keys();
      const paths: string[] = [];
      for (const name of names) {
        const cache = await caches.open(name);
        const reqs = await cache.keys();
        for (const r of reqs) {
          paths.push(new URL(r.url).pathname);
        }
      }
      return paths;
    });

    for (const p of cachedPaths) {
      expect(p).not.toBe('/imports');
      expect(p).not.toBe('/settings/operations');
      expect(p.startsWith('/api/')).toBe(false);
    }
  });

  test('T18-R04 S14: renders runbook backup marker transitions on SSR & refresh (MARKER_MISSING -> SUCCESS -> FAILED -> recovered SUCCESS)', async ({
    page,
  }) => {
    const opsDir = process.env.T18_E2E_OPS_DIR || process.env.LAWOFFICE_OPS_DIR;
    expect(opsDir, 'Expected isolated T18_E2E_OPS_DIR / LAWOFFICE_OPS_DIR').toBeTruthy();
    const markerPath = path.join(opsDir!, 'backup-status.json');
    const runbookExamples = parseRunbookBackupMarkerExamples(
      fs.readFileSync(path.resolve(process.cwd(), 'ops/runbooks/operations-upgrade-rollback.md'), 'utf8')
    );

    const writeMarker = (obj: Record<string, unknown>) => {
      fs.mkdirSync(opsDir!, { recursive: true });
      fs.writeFileSync(markerPath, JSON.stringify(obj), 'utf8');
    };

    try {
      await signInWithTotp(page, owner);

      // 1. MARKER_MISSING on initial SSR
      fs.rmSync(markerPath, { force: true });
      await page.goto('/settings/operations');
      await expect(page.getByTestId('ops-backup-badge')).toContainText('بانتظار أول نسخة');

      // 2. Documented SUCCESS example -> refresh button
      const nowIso = new Date().toISOString();
      writeMarker({ ...runbookExamples.success, lastAttemptAt: nowIso, lastHealthyBackupAt: nowIso });
      const okRespPromise = page.waitForResponse(
        (res) => res.url().includes('/api/operations/status') && res.request().method() === 'GET'
      );
      await page.getByTestId('ops-refresh-button').click();
      await okRespPromise;
      await expect(page.getByTestId('ops-backup-badge')).toContainText('سليم');

      // 3. Documented FAILED example -> SSR reload & refresh
      writeMarker({ ...runbookExamples.failedWithHealthy, lastAttemptAt: nowIso, lastHealthyBackupAt: nowIso });
      await page.goto('/settings/operations');
      await expect(page.getByTestId('ops-backup-badge')).toContainText('حرج');

      // 4. Recovered SUCCESS example -> refresh
      const recIso = new Date().toISOString();
      writeMarker({ ...runbookExamples.success, lastAttemptAt: recIso, lastHealthyBackupAt: recIso });
      const recRespPromise = page.waitForResponse(
        (res) => res.url().includes('/api/operations/status') && res.request().method() === 'GET'
      );
      await page.getByTestId('ops-refresh-button').click();
      await recRespPromise;
      await expect(page.getByTestId('ops-backup-badge')).toContainText('سليم');
    } finally {
      fs.rmSync(markerPath, { force: true });
    }
  });

  test('T19 S14 @responsive @a11y: renders real POST-reported drill evidence, distinct RPO/RTO targets, stale non-displacement, long FAILED error wrapping, reduced motion, and zero PII', async ({
    page,
  }, testInfo) => {
    const t19EvidenceDir = path.resolve(process.cwd(), 'test-results/t19/evidence');
    fs.mkdirSync(t19EvidenceDir, { recursive: true });
    const opsDir = process.env.T18_E2E_OPS_DIR || process.env.LAWOFFICE_OPS_DIR;
    expect(opsDir, 'Expected isolated T18_E2E_OPS_DIR / LAWOFFICE_OPS_DIR').toBeTruthy();
    const markerPath = path.join(opsDir!, 'backup-status.json');
    const prisma = getPrismaClient();
    const suffix = crypto.randomUUID().slice(0, 8);
    const backupId = `bkp-e2e-${suffix}`;
    const verifiedDrillId = `drill-e2e-v-${suffix}`;
    const staleDrillId = `drill-e2e-s-${suffix}`;
    const failedDrillId = `drill-e2e-f-${suffix}`;
    const allDrillIds = [verifiedDrillId, staleDrillId, failedDrillId];
    const now = new Date();
    const healthyIso = new Date(now.getTime() - 60 * 60_000).toISOString();
    const longErrorCode = 'ERR_T19_VERY_LONG_BACKUP_COPY_TIMEOUT_ON_OFFSITE_REPO_RETRY_MAX1';
    const longDrillErrorCode = `ERR_T19_DRILL_FAILURE_CODE_${'X'.repeat(37)}`;
    expect(longDrillErrorCode.length).toBe(64);

    try {
      await prisma.backupRun.create({
        data: {
          backupId,
          status: 'SUCCEEDED',
          ownerToken: crypto.randomBytes(16).toString('hex'),
          startedAt: new Date(now.getTime() - 65 * 60_000),
          snapshotConsistentAt: new Date(healthyIso),
          verifiedAt: new Date(now.getTime() - 55 * 60_000),
          completedAt: new Date(now.getTime() - 55 * 60_000),
          measuredDowntimeMs: 420,
          repositoryTarget: 'R2',
          documentVersionCount: 4,
          pinnedFileCount: 4,
          pinnedTotalBytes: 24576n,
          resticSnapshotId: 'snap12345678',
          requiredKeyIds: ['k-old', 'k-cur'],
          verifiedReadData: true,
        },
      });
      await prisma.systemMaintenanceGate.upsert({
        where: { id: 'backup-write-gate' },
        create: {
          id: 'backup-write-gate',
          active: true,
          reasonCode: 'BACKUP_WINDOW',
          ownerBackupId: backupId,
          ownerToken: crypto.randomBytes(16).toString('hex'),
          lockedAt: now,
          expiresAt: new Date(now.getTime() + 10 * 60_000),
        },
        update: {
          active: true,
          reasonCode: 'BACKUP_WINDOW',
          ownerBackupId: backupId,
          ownerToken: crypto.randomBytes(16).toString('hex'),
          lockedAt: now,
          expiresAt: new Date(now.getTime() + 10 * 60_000),
        },
      });

      // Marker records FAILED attempt while preserving prior healthy timestamp
      fs.mkdirSync(opsDir!, { recursive: true });
      const markerBytesBefore = Buffer.from(
        JSON.stringify({
          schemaVersion: 1,
          lastAttemptStatus: 'FAILED',
          lastAttemptAt: now.toISOString(),
          lastHealthyBackupAt: healthyIso,
          backupId,
          repository: 'r2',
          errorCode: longErrorCode,
        }),
        'utf8'
      );
      fs.writeFileSync(markerPath, markerBytesBefore);

      await page.emulateMedia({ reducedMotion: 'reduce' });
      await signInWithTotp(page, owner);
      const origin = new URL(page.url()).origin;

      // Unauthenticated POST to /api/operations/restore-drills is rejected (401)
      const unauthCtx = await page.context().browser()!.newContext();
      try {
        const unauthPost = await unauthCtx.request.post(`${origin}/api/operations/restore-drills`, {
          data: { drillId: verifiedDrillId },
        });
        expect(unauthPost.status()).toBe(401);
        const unauthGet = await unauthCtx.request.get(`${origin}/api/operations/status`);
        expect(unauthGet.status()).toBe(401);
      } finally {
        await unauthCtx.close();
      }

      // 1. Report real VERIFIED drill via postDrillReport sender (rpoTargetMet=true, rtoTargetMet=false, Stage 1 scriptDurationMs=17491 -> 18s)
      const postDrillReport = await loadPostDrillReport();
      const recDone = new Date(now.getTime() - 2 * 60_000);
      const hostReady = new Date(recDone.getTime() - (14_405 * 1000));
      const restoreStart = new Date(recDone.getTime() - 60_000);
      const incident = new Date(hostReady.getTime() - 10_000);
      const snapConsistent = new Date(incident.getTime() - 45_000);

      const configuredBearer = process.env.OPS_DRILL_REPORT_TOKEN?.trim() ?? '';
      const senderToken =
        configuredBearer.length >= 32 ? configuredBearer : 'e2e-session-bridged-token-0123456789abcdef';
      const cookies = await page.context().cookies(origin);
      const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
      const senderFetchImpl: typeof fetch | undefined =
        configuredBearer.length >= 32
          ? undefined
          : (input, init) => {
              const headers = new Headers(init?.headers);
              headers.delete('authorization');
              headers.set('Origin', origin);
              headers.set('Cookie', cookieHeader);
              return fetch(input, { ...init, headers });
            };

      const verifiedPayload = {
        drillId: verifiedDrillId,
        backupId,
        resticSnapshotId: 'snap12345678',
        status: 'VERIFIED',
        snapshotConsistentAt: snapConsistent.toISOString(),
        incidentAt: incident.toISOString(),
        hostReadyAt: hostReady.toISOString(),
        restoreStartedAt: restoreStart.toISOString(),
        recoveryCompletedAt: recDone.toISOString(),
        verifiedAt: recDone.toISOString(),
        rpoGapSeconds: 45,
        rtoDurationSeconds: 14_405,
        scriptDurationMs: 17_491,
        scriptDurationSeconds: 18,
        totalRecoveryElapsedMs: 60_000,
        rpoTargetMet: true,
        rtoTargetMet: false,
        manifestFileCount: 4,
        verifiedFileCount: 4,
        identitiesVerifiedCount: 2,
        oldSessionsRevoked: true,
        jobsBlockedVerified: true,
        appLoginVerified: true,
        recoveryCodeVerified: true,
        oldSessionRejectedVerified: true,
        pdfAndFinanceVerified: true,
        sourceEnvironment: 'DISPOSABLE_RESTORE_DRILL',
        errorCode: null,
      };
      // X-7edf24db41: verify POST /api/operations/restore-drills returns 503 while backup write gate is active
      const blockedDuringGate = await postDrillReport({
        reportUrl: origin,
        reportToken: senderToken,
        payload: verifiedPayload,
        fetchImpl: senderFetchImpl,
      });
      expect(blockedDuringGate.ok).toBe(false);
      expect(blockedDuringGate.status).toBe(503);
      expect(blockedDuringGate.error ?? '').toContain('BACKUP_MAINTENANCE_ACTIVE');

      // Temporarily deactivate write gate to report VERIFIED, replay, and stale drills
      await prisma.systemMaintenanceGate.update({
        where: { id: 'backup-write-gate' },
        data: { active: false },
      });

      const postVerified = await postDrillReport({
        reportUrl: origin,
        reportToken: senderToken,
        payload: verifiedPayload,
        fetchImpl: senderFetchImpl,
      });
      expect(postVerified.ok, `postDrillReport VERIFIED failed: ${postVerified.error}`).toBe(true);
      expect(postVerified.status).toBe(201);
      expect(postVerified.idempotentReplay).toBe(false);

      // 2. Idempotent replay via postDrillReport returns 200
      const replayVerified = await postDrillReport({
        reportUrl: origin,
        reportToken: senderToken,
        payload: verifiedPayload,
        fetchImpl: senderFetchImpl,
      });
      expect(replayVerified.ok).toBe(true);
      expect(replayVerified.status).toBe(200);
      expect(replayVerified.idempotentReplay).toBe(true);

      // 3. Stale older drill reported later via postDrillReport MUST NOT displace the newer drill on GET /api/operations/status
      const staleDone = new Date(now.getTime() - 2 * 3600_000);
      const postStale = await postDrillReport({
        reportUrl: origin,
        reportToken: senderToken,
        fetchImpl: senderFetchImpl,
        payload: {
          ...verifiedPayload,
          drillId: staleDrillId,
          snapshotConsistentAt: new Date(staleDone.getTime() - 120_000).toISOString(),
          incidentAt: new Date(staleDone.getTime() - 90_000).toISOString(),
          hostReadyAt: new Date(staleDone.getTime() - 60_000).toISOString(),
          restoreStartedAt: new Date(staleDone.getTime() - 30_000).toISOString(),
          recoveryCompletedAt: staleDone.toISOString(),
          verifiedAt: staleDone.toISOString(),
          rpoGapSeconds: 30,
          rtoDurationSeconds: 60,
          scriptDurationMs: 11_200,
          scriptDurationSeconds: 12,
          totalRecoveryElapsedMs: 30_000,
          rpoTargetMet: true,
          rtoTargetMet: true,
        },
      });
      expect(postStale.ok).toBe(true);
      expect(postStale.status).toBe(201);
      expect(postStale.displacedLatest).toBe(false);

      const statusAfterStale = await page.request.get('/api/operations/status');
      expect(statusAfterStale.status()).toBe(200);
      const statusTextAfterStale = await statusAfterStale.text();
      const statusJsonAfterStale = JSON.parse(statusTextAfterStale);
      expect(statusJsonAfterStale.lastRestoreDrill?.drillId).toBe(verifiedDrillId);
      expect(statusJsonAfterStale.lastRestoreDrill?.scriptDurationMs).toBe(17_491);
      expect(statusJsonAfterStale.lastRestoreDrill?.scriptDurationSeconds).toBe(Math.ceil(17_491 / 1000));
      expect(statusTextAfterStale).not.toContain('ownerToken');
      expect(statusTextAfterStale).not.toContain(canaryMatterTitle);
      expect(statusTextAfterStale).not.toContain(opsDir!);

      // Re-activate write gate before loading S14 so maintenance banner renders alongside drill evidence
      await prisma.systemMaintenanceGate.update({
        where: { id: 'backup-write-gate' },
        data: { active: true },
      });

      // 4. Reload S14 and verify separate integrity vs RPO/RTO target rendering + read-only card
      await page.goto('/settings/operations');
      await expect(page.getByTestId('ops-maintenance-gate-banner')).toBeVisible();
      await expect(page.getByTestId('ops-verified-backup-section')).toBeVisible();
      await expect(page.getByTestId('ops-verified-backup-id')).toContainText(backupId);
      const drillSection = page.getByTestId('ops-restore-drill-section');
      await expect(drillSection).toBeVisible();
      await expect(drillSection.locator('button')).toHaveCount(0);
      await expect(page.getByTestId('ops-restore-drill-badge')).toContainText('موثقة');
      await expect(page.getByTestId('ops-restore-drill-badge')).toContainText('VERIFIED');
      await expect(page.getByTestId('ops-restore-drill-id')).toContainText(verifiedDrillId);
      await expect(page.getByTestId('ops-restore-drill-rpo')).toContainText('45');
      await expect(page.getByTestId('ops-restore-drill-rpo-target')).toContainText('ضمن الهدف');
      await expect(page.getByTestId('ops-restore-drill-rto')).toContainText('4.00');
      await expect(page.getByTestId('ops-restore-drill-rto-target')).toContainText('تجاوز الهدف');
      await expect(page.getByTestId('ops-restore-drill-target-missed')).toBeVisible();
      await expect(page.getByTestId('ops-restore-drill-script-duration')).toContainText('18');
      await expect(page.getByTestId('ops-restore-drill-checks').locator('li')).toHaveCount(6);
      await expect(page.getByTestId('ops-backup-badge')).toContainText('حرج');
      await expect(page.getByTestId('ops-backup-section')).toContainText(longErrorCode);

      // Zero horizontal overflow at current viewport + 200% text scaling
      await expectNoPageOverflow(page);
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '200%';
      });
      await expectNoPageOverflow(page);
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '';
      });

      // Keyboard focus on refresh
      const refreshBtn = page.getByTestId('ops-refresh-button');
      await refreshBtn.focus();
      await expectVisibleFocus(page, refreshBtn);

      const width = page.viewportSize()?.width ?? 1440;
      await page.screenshot({
        path: path.join(t19EvidenceDir, `s14-t19-${testInfo.project.name}-${width}.png`),
        fullPage: true,
      });

      // 5. Post newer FAILED drill via postDrillReport with 64-char errorCode and verify wrapping at normal + 200% zoom
      await prisma.systemMaintenanceGate.update({
        where: { id: 'backup-write-gate' },
        data: { active: false },
      });
      const failStartedAt = new Date(now.getTime() - 30_000);
      const postFailed = await postDrillReport({
        reportUrl: origin,
        reportToken: senderToken,
        fetchImpl: senderFetchImpl,
        payload: {
          drillId: failedDrillId,
          backupId,
          resticSnapshotId: 'snap12345678',
          status: 'FAILED',
          restoreStartedAt: failStartedAt.toISOString(),
          verifiedAt: null,
          manifestFileCount: 4,
          verifiedFileCount: 3,
          identitiesVerifiedCount: 0,
          oldSessionsRevoked: false,
          jobsBlockedVerified: false,
          appLoginVerified: false,
          recoveryCodeVerified: false,
          oldSessionRejectedVerified: false,
          pdfAndFinanceVerified: false,
          sourceEnvironment: 'DISPOSABLE_RESTORE_DRILL',
          errorCode: longDrillErrorCode,
        },
      });
      expect(postFailed.ok, `postDrillReport FAILED failed: ${postFailed.error}`).toBe(true);
      expect(postFailed.status).toBe(201);

      await page.goto('/settings/operations');
      await expect(page.getByTestId('ops-restore-drill-badge')).toContainText('فاشلة');
      await expect(page.getByTestId('ops-restore-drill-badge')).toContainText('FAILED');
      await expect(page.getByTestId('ops-restore-drill-id')).toContainText(failedDrillId);
      await expect(page.getByTestId('ops-restore-drill-error-code')).toHaveText(longDrillErrorCode);

      await expectNoPageOverflow(page);
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '200%';
      });
      await expectNoPageOverflow(page);
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '';
      });

      await page.screenshot({
        path: path.join(t19EvidenceDir, `s14-t19-failed-${testInfo.project.name}-${width}.png`),
        fullPage: true,
      });

      // Backup marker MUST remain byte-for-byte unchanged by drill reporting
      const markerBytesAfter = fs.readFileSync(markerPath);
      expect(markerBytesAfter.equals(markerBytesBefore)).toBe(true);
    } finally {
      fs.rmSync(markerPath, { force: true });
      await prisma.systemMaintenanceGate.deleteMany({ where: { id: 'backup-write-gate' } }).catch(() => {});
      await prisma.auditEvent.deleteMany({
        where: { action: 'REPORT_RESTORE_DRILL', entityId: { in: allDrillIds } },
      }).catch(() => {});
      await prisma.restoreDrillStageTiming.deleteMany({ where: { drillId: { in: allDrillIds } } }).catch(() => {});
      await prisma.restoreDrillEvidence.deleteMany({ where: { drillId: { in: allDrillIds } } }).catch(() => {});
      await prisma.restoreVerificationRecord.deleteMany({ where: { drillId: { in: allDrillIds } } }).catch(() => {});
      await prisma.backupRun.deleteMany({ where: { backupId } }).catch(() => {});
    }
  });
});