import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import { normalizeArabicText } from '@/lib/normalization';
import {
  ADR_0003_POLICY_CODE,
  ADR_0003_POLICY_VERSION,
  createLocalDocumentStorage,
} from '@/modules/documents';
import { seedT04Owner, deleteT04Owner, signInWithTotp, type T04Owner } from '../helpers/t04-auth';
import { cleanupTrackedFixtures, createValidatedTestPool, deleteAuditEventsForTest } from '../helpers/test-db';
import { setupTestEncryptionKeys } from '../helpers/party-test-helper';
import { cleanupMatterFixtures, cleanupReferenceFixtures } from '../helpers/matter-test-helper';
import { buildSyntheticPdf } from '../helpers/synthetic-files';
import { expectShellReady } from '../helpers/t04-layout';

/**
 * R1-02 regression suite for document-version upload timeout,
 * explicit user cancellation, retry recovery, and preserving version 1.
 * Discovered automatically by playwright.t12.config.ts and CI E2E (t12-t14).
 */

function resolveE2EStorageRoot(): string {
  return (
    process.env.T12_E2E_STORAGE_ROOT ||
    process.env.DOCUMENTS_STORAGE_ROOT ||
    path.join(os.tmpdir(), 'lawoffice-t12-e2e')
  );
}

test.describe('R1-02 Document Version Upload Timeout & Abort Regression', () => {
  const runId = randomUUID().slice(0, 6);
  let owner: T04Owner;
  let documentId = '';
  const matterIds: string[] = [];
  const courtIds: string[] = [];

  test.beforeAll(async () => {
    const prisma = getPrismaClient();
    const storage = createLocalDocumentStorage(resolveE2EStorageRoot());
    setupTestEncryptionKeys();
    owner = await seedT04Owner({ label: `r102-t12-${runId}`, name: `محامي R102 T12 ${runId}` });

    const court = await prisma.court.create({
      data: {
        name: `محكمة R102 T12 ${runId}`,
        code: `R102V-${runId}`,
        isActive: true,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    courtIds.push(court.id);

    const matter = await prisma.matter.create({
      data: {
        fileCode: `LO-2027-R102V-${runId}`,
        title: `ملف إصدارات R102 ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    matterIds.push(matter.id);

    documentId = randomUUID();
    const verId = randomUUID();
    const v1Bytes = buildSyntheticPdf(`R102-V1-${runId}`);
    const readyKey = storage.generateReadyKey(documentId, 1, '.pdf');
    await storage.writeReadyBytes(readyKey, v1Bytes);

    await prisma.document.create({
      data: {
        id: documentId,
        matterId: matter.id,
        title: `عقد أصلي ${runId}`,
        titleNormalized: normalizeArabicText(`عقد أصلي ${runId}`),
        documentType: 'CONTRACT',
        originalPresent: 'YES',
        sensitivity: 'CONFIDENTIAL',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });

    await prisma.documentVersion.create({
      data: {
        id: verId,
        documentId,
        versionNumber: 1,
        objectKey: readyKey,
        originalFilename: `v1-${runId}.pdf`,
        declaredMime: 'application/pdf',
        detectedMime: 'application/pdf',
        sizeBytes: v1Bytes.byteLength,
        sha256: crypto.createHash('sha256').update(v1Bytes).digest('hex'),
        uploadStatus: 'READY',
        scanStatus: 'NOT_SCANNED_POLICY',
        scanPolicyCode: ADR_0003_POLICY_CODE,
        scanPolicyVersion: ADR_0003_POLICY_VERSION,
        scanCheckedAt: new Date(),
        createdById: owner.id,
      },
    });

    await prisma.document.update({
      where: { id: documentId },
      data: { currentVersionId: verId, version: 1 },
    });
  });

  test.afterAll(async () => {
    const prisma = getPrismaClient();
    const storage = createLocalDocumentStorage(resolveE2EStorageRoot());
    const { pool } = createValidatedTestPool();
    try {
      const attempts = await prisma.uploadAttempt.findMany({
        where: { actorId: owner.id },
        select: { quarantineKey: true },
      });
      for (const a of attempts) {
        await storage.deleteQuarantine(a.quarantineKey).catch(() => false);
      }
      await prisma.uploadAttempt.deleteMany({ where: { actorId: owner.id } });
      if (documentId) {
        const versions = await prisma.documentVersion.findMany({
          where: { documentId },
          select: { objectKey: true },
        });
        for (const v of versions) {
          await storage.deleteReady(v.objectKey).catch(() => false);
        }
        await prisma.document.update({
          where: { id: documentId },
          data: { currentVersionId: null },
        });
        await prisma.documentVersion.deleteMany({ where: { documentId } });
        await prisma.document.delete({ where: { id: documentId } });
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

  test('R1-02-L/N/O/P: genuine version PUT timeout shows Arabic timeout message, preserves version 1, and retries to version 2', async ({
    page,
  }) => {
    await signInWithTotp(page, owner);

    await page.clock.install();
    await page.goto(`/documents/${documentId}`);
    await expectShellReady(page);
    await expect(page.getByTestId('version-row-1')).toBeVisible();

    let blockPut = true;
    let putSeenResolve: (() => void) | null = null;
    const putSeen = new Promise<void>((resolve) => {
      putSeenResolve = resolve;
    });

    await page.route('**/api/documents/uploads/*/content', async (route) => {
      if (route.request().method() === 'PUT' && blockPut) {
        putSeenResolve?.();
        return;
      }
      await route.continue();
    });

    await page.getByTestId('version-file-input').setInputFiles({
      name: `v2-timeout-${runId}.pdf`,
      mimeType: 'application/pdf',
      buffer: buildSyntheticPdf(`R102-V2-TIMEOUT-${runId}`),
    });
    await page.getByTestId('version-upload-submit').click();
    await putSeen;

    // R1-02-P: No false success while PUT is unconfirmed
    await expect(page.getByTestId('version-candidate-progress')).toBeVisible();
    await expect(page.getByTestId('version-upload-success')).toHaveCount(0);

    await page.clock.fastForward(121_000);

    // R1-02-L: Exact Arabic timeout message (NOT network error, NOT user cancellation)
    const errBox = page.getByTestId('version-candidate-error');
    await expect(errBox).toBeVisible();
    await expect(errBox).toContainText('انتهت مهلة الرفع. يرجى إعادة المحاولة.');
    await expect(errBox).not.toContainText('الاتصال انقطع');
    await expect(errBox).not.toContainText('تم إلغاء الرفع');

    // R1-02-O: Version 1 remains current and accessible
    await expect(page.getByTestId('version-current-badge-1')).toBeVisible();
    await expect(page.getByTestId('document-download-link')).toBeVisible();

    // R1-02-N: Retry after unrouting succeeds and promotes Version 2
    blockPut = false;
    await page.unroute('**/api/documents/uploads/*/content');
    await page.getByTestId('version-upload-retry').click();

    await expect(page.getByTestId('version-upload-success')).toBeVisible();
    await expect(page.getByTestId('version-row-2')).toBeVisible();
    await expect(page.getByTestId('version-current-badge-2')).toBeVisible();
  });

  test('R1-02-M: explicit user cancellation during version upload shows Arabic cancellation message and keeps current version intact', async ({
    page,
  }) => {
    await signInWithTotp(page, owner);
    await page.goto(`/documents/${documentId}`);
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

    await page.getByTestId('version-file-input').setInputFiles({
      name: `v3-cancel-${runId}.pdf`,
      mimeType: 'application/pdf',
      buffer: buildSyntheticPdf(`R102-V3-CANCEL-${runId}`),
    });
    await page.getByTestId('version-upload-submit').click();
    await putSeen;

    await page.getByTestId('version-upload-abort').click();
    const errBox = page.getByTestId('version-candidate-error');
    await expect(errBox).toBeVisible();
    await expect(errBox).toContainText('تم إلغاء الرفع بواسطة المستخدم.');
    await expect(errBox).not.toContainText('انتهت مهلة');
    await expect(errBox).not.toContainText('الاتصال انقطع');
    await expect(page.getByTestId('version-upload-success')).toHaveCount(0);

    await page.unroute('**/api/documents/uploads/*/content');
  });
});
