import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import { createLocalDocumentStorage } from '@/modules/documents';
import { seedT04Owner, deleteT04Owner, signInWithTotp, type T04Owner } from '../helpers/t04-auth';
import { cleanupTrackedFixtures, createValidatedTestPool, deleteAuditEventsForTest } from '../helpers/test-db';
import { setupTestEncryptionKeys } from '../helpers/party-test-helper';
import { cleanupMatterFixtures, cleanupReferenceFixtures } from '../helpers/matter-test-helper';
import { buildSyntheticPdf } from '../helpers/synthetic-files';
import { expectShellReady } from '../helpers/t04-layout';

/**
 * R1-02 regression suite for initial private document upload timeout,
 * explicit user cancellation, retry recovery, and no false READY state.
 * Discovered automatically by playwright.t11.config.ts and CI E2E (t09-t11).
 */

function resolveE2EStorageRoot(): string {
  return (
    process.env.T11_E2E_STORAGE_ROOT ||
    process.env.DOCUMENTS_STORAGE_ROOT ||
    path.join(os.tmpdir(), 'lawoffice-t11-e2e')
  );
}

test.describe('R1-02 Initial Document Upload Timeout & Abort Regression', () => {
  const runId = randomUUID().slice(0, 6);
  let owner: T04Owner;
  const matterIds: string[] = [];
  const courtIds: string[] = [];

  test.beforeAll(async () => {
    const prisma = getPrismaClient();
    setupTestEncryptionKeys();
    owner = await seedT04Owner({ label: `r102-t11-${runId}`, name: `محامي R102 T11 ${runId}` });

    const court = await prisma.court.create({
      data: {
        name: `محكمة R102 T11 ${runId}`,
        code: `R102-${runId}`,
        isActive: true,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    courtIds.push(court.id);

    const matter = await prisma.matter.create({
      data: {
        fileCode: `LO-2027-R102-${runId}`,
        title: `ملف مهلة الرفع ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    matterIds.push(matter.id);
  });

  test.afterAll(async () => {
    const prisma = getPrismaClient();
    const storage = createLocalDocumentStorage(resolveE2EStorageRoot());
    const { pool } = createValidatedTestPool();
    try {
      const docs = await prisma.document.findMany({
        where: { createdById: owner.id },
        select: { id: true },
      });
      const docIds = docs.map((d) => d.id);
      const attempts = await prisma.uploadAttempt.findMany({
        where: { actorId: owner.id },
        select: { id: true, quarantineKey: true },
      });
      for (const a of attempts) {
        await storage.deleteQuarantine(a.quarantineKey).catch(() => false);
      }
      await prisma.uploadAttempt.deleteMany({ where: { actorId: owner.id } });
      if (docIds.length > 0) {
        const versions = await prisma.documentVersion.findMany({
          where: { documentId: { in: docIds } },
          select: { id: true, objectKey: true },
        });
        for (const v of versions) {
          await storage.deleteReady(v.objectKey).catch(() => false);
        }
        await prisma.document.updateMany({
          where: { id: { in: docIds } },
          data: { currentVersionId: null },
        });
        await prisma.documentVersion.deleteMany({ where: { documentId: { in: docIds } } });
        await prisma.document.deleteMany({ where: { id: { in: docIds } } });
      }
      await prisma.idempotencyRecord.deleteMany({ where: { actorId: owner.id } });
      await deleteAuditEventsForTest(prisma, { userId: owner.id });
      await cleanupMatterFixtures(prisma, matterIds);
      await cleanupReferenceFixtures(prisma, { courtIds });
      await cleanupTrackedFixtures(pool, { userIds: [owner.id] });
      await deleteT04Owner(owner.id);
    } finally {
      await pool.end();
      await closeDbPool();
    }
  });

  test('R1-02-K/N/P: genuine PUT timeout shows Arabic timeout message, never reports READY prematurely, and retries cleanly', async ({
    page,
  }) => {
    await signInWithTotp(page, owner);

    // Install controllable clock before loading upload page so the 120s XHR timeout can fire deterministically
    await page.clock.install();
    await page.goto('/documents?upload=1');
    await expectShellReady(page);

    let blockPut = true;
    let putSeenResolve: (() => void) | null = null;
    const putSeen = new Promise<void>((resolve) => {
      putSeenResolve = resolve;
    });
    const pendingRoutes: Array<{ abort: (errorCode?: string) => Promise<void> }> = [];

    await page.route('**/api/documents/uploads/*/content', async (route) => {
      if (route.request().method() === 'PUT' && blockPut) {
        pendingRoutes.push(route);
        putSeenResolve?.();
        // Deliberately hold pending past the 120,000ms production timeout
        return;
      }
      await route.continue();
    });

    await page.getByTestId('upload-matter-select').selectOption(matterIds[0]);
    const pdfBuffer = buildSyntheticPdf(`R102-T11-TIMEOUT-${runId}`);
    await page.getByTestId('upload-file-input').setInputFiles({
      name: `r102-timeout-${runId}.pdf`,
      mimeType: 'application/pdf',
      buffer: pdfBuffer,
    });

    await page.getByTestId('upload-submit-button').click();
    await putSeen;

    // R1-02-P: While PUT is unconfirmed, progress UI is visible and document must NOT be marked READY
    await expect(page.getByTestId('queue-item-progress-0')).toBeVisible();
    await expect(page.getByTestId('queue-ready-summary-0')).toHaveCount(0);

    // Advance clock past production 120,000ms PUT timeout
    await page.clock.fastForward(121_000);

    // R1-02-K: Exact Arabic timeout message (NOT network disconnect, NOT user abort)
    const errBox = page.getByTestId('queue-item-error-0');
    await expect(errBox).toBeVisible();
    await expect(errBox).toContainText('انتهت مهلة الاتصال بالخادم، يرجى إعادة المحاولة.');
    await expect(errBox).not.toContainText('الاتصال انقطع');
    await expect(errBox).not.toContainText('تم إيقاف الرفع');
    await expect(page.getByTestId('queue-item-status-0')).toContainText('الرفع غير مكتمل');
    await expect(page.getByTestId('queue-ready-summary-0')).toHaveCount(0);

    // Release intercepted route and retry cleanly (R1-02-N)
    blockPut = false;
    await page.unroute('**/api/documents/uploads/*/content');
    await page.getByTestId('queue-retry-0').click();

    await expect(page.getByTestId('queue-ready-summary-0')).toBeVisible();
    await expect(page.getByTestId('queue-item-status-0')).toContainText('جاهز');
    void pendingRoutes;
  });

  test('R1-02-M: explicit user cancellation during initial upload shows Arabic cancellation message', async ({
    page,
  }) => {
    await signInWithTotp(page, owner);
    await page.goto('/documents?upload=1');
    await expectShellReady(page);

    let putSeenResolve: (() => void) | null = null;
    const putSeen = new Promise<void>((resolve) => {
      putSeenResolve = resolve;
    });

    await page.route('**/api/documents/uploads/*/content', async (route) => {
      if (route.request().method() === 'PUT') {
        putSeenResolve?.();
        return;
      }
      await route.continue();
    });

    await page.getByTestId('upload-matter-select').selectOption(matterIds[0]);
    await page.getByTestId('upload-file-input').setInputFiles({
      name: `r102-cancel-${runId}.pdf`,
      mimeType: 'application/pdf',
      buffer: buildSyntheticPdf(`R102-T11-CANCEL-${runId}`),
    });

    await page.getByTestId('upload-submit-button').click();
    await putSeen;

    await page.getByTestId('upload-abort-button').click();
    const errBox = page.getByTestId('queue-item-error-0');
    await expect(errBox).toBeVisible();
    await expect(errBox).toContainText('تم إيقاف الرفع بناءً على طلبك.');
    await expect(errBox).not.toContainText('انتهت مهلة');
    await expect(errBox).not.toContainText('الاتصال انقطع');
    await expect(page.getByTestId('queue-ready-summary-0')).toHaveCount(0);

    await page.unroute('**/api/documents/uploads/*/content');
  });
});
