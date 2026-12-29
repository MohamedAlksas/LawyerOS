import crypto, { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import {
  UNSCANNED_POLICY_NOTICE_AR,
  createLocalDocumentStorage,
} from '@/modules/documents';
import { inspectAssembledPdfStructure } from '@/modules/scanner';
import { seedT04Owner, deleteT04Owner, signInWithTotp, type T04Owner } from '../helpers/t04-auth';
import { validateTestEnvironment, deleteAuditEventsForTest } from '../helpers/test-db';
import { setupTestEncryptionKeys, cleanupPartyFixtures } from '../helpers/party-test-helper';
import { cleanupMatterFixtures, cleanupReferenceFixtures } from '../helpers/matter-test-helper';
import { buildSyntheticPdf } from '../helpers/synthetic-files';
import {
  expectNoElementOverflow,
  expectNoPageOverflow,
  expectShellReady,
  expectTouchTarget,
  expectVisibleFocus,
  nextPaint,
} from '../helpers/t04-layout';
import {
  expectNoSensitiveValues,
  expectSessionCookiesHardened,
  sensitiveNeedles,
  snapshotCookies,
  snapshotStorage,
} from '../helpers/t04-storage';

const SCREENSHOT_DIR = path.join(process.cwd(), 'work', 't20-scanner', 'screenshots');

function resolveE2EStorageRoot(): string {
  return (
    process.env.T11_E2E_STORAGE_ROOT ||
    process.env.DOCUMENTS_STORAGE_ROOT ||
    path.join(os.tmpdir(), 'lawoffice-t11-e2e')
  );
}

function sha256Hex(buffer: Buffer): string {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function signSessionTokenCookieValue(token: string, secret: string): string {
  const sig = crypto.createHmac('sha256', secret).update(token).digest('base64');
  return encodeURIComponent(`${token}.${sig}`);
}

async function openMatterScanner(page: Page, matterId: string): Promise<void> {
  await page.goto(`/matters/${matterId}`);
  await expectShellReady(page);
  const desktopTab = page.getByTestId('tab-authorizations');
  const mobileTabSelect = page.getByTestId('matter-tab-select');
  const visibleNav = page.locator(
    '[data-testid="tab-authorizations"]:visible, [data-testid="matter-tab-select"]:visible'
  );
  await expect(visibleNav).toBeVisible();
  if (await mobileTabSelect.isVisible()) {
    await mobileTabSelect.selectOption('authorizations');
  } else {
    await desktopTab.click();
  }
  await expect(page.getByTestId('matter-scan-document-button')).toBeVisible();
  await page.getByTestId('matter-scan-document-button').click();
  await expect(page.getByTestId('scanner-capture-panel')).toBeVisible();
  await expect(page.getByTestId('scanner-synthetic-badge')).toBeVisible();
  await expect(page.getByTestId('scanner-device-model')).toContainText('Ricoh Aficio SP 3500SF');
}

async function ensurePaired(page: Page, pairingCode?: string): Promise<void> {
  const pairBtn = page.getByTestId('scanner-pair-button');
  const unpairBtn = page.getByTestId('scanner-unpair-button');
  await expect(pairBtn.or(unpairBtn)).toBeVisible();
  if (await pairBtn.isVisible()) {
    if (pairingCode) {
      await page.getByTestId('scanner-pairing-code-input').fill(pairingCode);
    }
    await pairBtn.click();
    await expect(unpairBtn).toBeVisible();
  }
}

async function cleanupScopedData(opts: {
  ownerIds: string[];
  matterIds: string[];
  partyIds: string[];
  courtIds: string[];
}): Promise<void> {
  const prisma = getPrismaClient();
  const storage = createLocalDocumentStorage(resolveE2EStorageRoot());

  const docs = await prisma.document.findMany({
    where: {
      OR: [
        ...(opts.matterIds.length > 0 ? [{ matterId: { in: opts.matterIds } }] : []),
        ...(opts.ownerIds.length > 0 ? [{ createdById: { in: opts.ownerIds } }] : []),
      ],
    },
    select: { id: true },
  });
  const docIds = docs.map((d) => d.id);

  const attempts = await prisma.uploadAttempt.findMany({
    where: {
      OR: [
        ...(docIds.length > 0 ? [{ documentId: { in: docIds } }] : []),
        ...(opts.ownerIds.length > 0 ? [{ actorId: { in: opts.ownerIds } }] : []),
      ],
    },
    select: { id: true, quarantineKey: true },
  });
  for (const a of attempts) {
    await storage.deleteQuarantine(a.quarantineKey).catch(() => false);
  }
  if (attempts.length > 0) {
    await prisma.uploadAttempt.deleteMany({ where: { id: { in: attempts.map((a) => a.id) } } });
  }

  if (docIds.length > 0) {
    const versions = await prisma.documentVersion.findMany({
      where: { documentId: { in: docIds } },
      select: { id: true, objectKey: true },
    });
    if (versions.length > 0) {
      await prisma.backupFilePin.deleteMany({
        where: { documentVersionId: { in: versions.map((v) => v.id) } },
      });
    }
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

  if (opts.ownerIds.length > 0) {
    await prisma.idempotencyRecord.deleteMany({ where: { actorId: { in: opts.ownerIds } } });
    await deleteAuditEventsForTest(prisma, { userId: { in: opts.ownerIds } });
  }
  if (opts.matterIds.length > 0) {
    await cleanupMatterFixtures(prisma, opts.matterIds);
  }
  if (opts.partyIds.length > 0) {
    await cleanupPartyFixtures(prisma, opts.partyIds);
  }
  if (opts.courtIds.length > 0) {
    await cleanupReferenceFixtures(prisma, { courtIds: opts.courtIds });
  }
}

test.describe('T20 E2E: Ricoh SP 3500SF synthetic scanner capture, review, recovery & RTL privacy', () => {
  const runId = randomUUID().slice(0, 6);
  let owner: T04Owner;
  let testCourtId: string;
  let testPartyId: string;
  let matterA: { id: string; fileCode: string; title: string };
  let matterB: { id: string; fileCode: string; title: string };
  let maintainerUserId: string | null = null;

  test.beforeAll(async () => {
    const prisma = getPrismaClient();
    setupTestEncryptionKeys();
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

    owner = await seedT04Owner({ label: `t20s-${runId}`, name: `طارق المحامي اختبار ${runId}` });

    const court = await prisma.court.create({
      data: {
        name: `محكمة استئناف القاهرة اختبار T20 ${runId}`,
        code: `T20E-${runId}`,
        isActive: true,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    testCourtId = court.id;

    const party = await prisma.party.create({
      data: {
        kind: 'PERSON',
        name: `موكل الماسح الضوئي ${runId}`,
        nameNormalized: `موكل الماسح الضوئي ${runId}`,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    testPartyId = party.id;

    matterA = await prisma.matter.create({
      data: {
        fileCode: `LO-2027-T20-${runId}-A`,
        title: `ملف قضية المسح الضوئي أ ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
      },
      select: { id: true, fileCode: true, title: true },
    });

    await prisma.proceeding.create({
      data: {
        matterId: matterA.id,
        courtId: testCourtId,
        instance: 'FIRST_INSTANCE',
        numberText: `501-${runId}`,
        yearLabel: '2027',
        registerType: 'مدني كلي',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });

    matterB = await prisma.matter.create({
      data: {
        fileCode: `LO-2027-T20-${runId}-B`,
        title: `ملف قضية معزول ب ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
      },
      select: { id: true, fileCode: true, title: true },
    });
  });

  test.afterAll(async () => {
    const prisma = getPrismaClient();
    const ownerIds = [owner?.id, maintainerUserId].filter((id): id is string => Boolean(id));
    await cleanupScopedData({
      ownerIds,
      matterIds: [matterA?.id, matterB?.id].filter((id): id is string => Boolean(id)),
      partyIds: testPartyId ? [testPartyId] : [],
      courtIds: testCourtId ? [testCourtId] : [],
    });
    if (maintainerUserId) {
      await prisma.session.deleteMany({ where: { userId: maintainerUserId } });
      await prisma.user.deleteMany({ where: { id: maintainerUserId } });
    }
    if (owner?.id) {
      await deleteT04Owner(owner.id);
    }
    await closeDbPool();
  });

  test('1-page flatbed capture defaults to A4/300DPI simplex, saves NOT_SCANNED_POLICY PDF, and matches SHA-256 @t20 @scanner', async ({
    page,
  }) => {
    const prisma = getPrismaClient();
    await signInWithTotp(page, owner);
    await openMatterScanner(page, matterA.id);

    // Confirm Ricoh Aficio SP 3500SF simplex defaults (no duplex checkbox rendered)
    await expect(page.getByTestId('scanner-paper-size-select')).toHaveValue('A4');
    await expect(page.getByTestId('scanner-dpi-select')).toHaveValue('300');
    await expect(page.getByTestId('scanner-color-mode-select')).toHaveValue('GRAYSCALE');
    await expect(page.getByTestId('scanner-duplex-checkbox')).toHaveCount(0);
    await expect(page.getByTestId('scanner-duplex-note')).toContainText('مسح وجه واحد فقط');

    await ensurePaired(page);

    // Switch to FLATBED and verify single-sheet + no LEGAL option
    await page.getByTestId('scanner-source-select').selectOption('FLATBED');
    await expect(page.getByTestId('scanner-batch-count-input')).toBeDisabled();
    await expect(page.getByTestId('scanner-batch-count-input')).toHaveValue('1');
    await expect(page.getByTestId('scanner-paper-size-select').locator('option[value="LEGAL"]')).toHaveCount(0);

    await page.getByTestId('scanner-start-capture-button').click();
    await expect(page.getByTestId('scanner-pages-workspace')).toBeVisible();
    await expect(page.getByTestId('scanner-page-count-counter')).toContainText('١');

    const firstImg = page.locator('[data-testid^="scanner-page-preview-"]').first();
    await expect(firstImg).toBeVisible();
    await expect.poll(async () => firstImg.evaluate((el: HTMLImageElement) => el.complete && el.naturalWidth > 0)).toBe(true);

    const title = `صورة هوية مسح مسطح ${runId}`;
    await page.getByTestId('scanner-doc-title-input').fill(title);
    await page.getByTestId('scanner-confirm-checkbox').check();
    await page.getByTestId('scanner-finalize-button').click();

    await expect(page.getByTestId('scanner-success-panel')).toBeVisible();
    await page.getByTestId('scanner-open-saved-document').click();
    await expect(page).toHaveURL(/\/documents\/[0-9a-f-]+$/);
    const docId = page.url().split('/').pop()!;

    await expect(page.getByTestId('detail-scan-status-badge')).toContainText(UNSCANNED_POLICY_NOTICE_AR);
    const dbDoc = await prisma.document.findUnique({
      where: { id: docId },
      include: { currentVersion: true },
    });
    expect(dbDoc?.matterId).toBe(matterA.id);
    expect(dbDoc?.currentVersion?.scanStatus).toBe('NOT_SCANNED_POLICY');

    const dlRes = await page.request.get(`/api/documents/${docId}/content?disposition=attachment`);
    expect(dlRes.status()).toBe(200);
    expect(dlRes.headers()['cache-control']).toBe('private, no-store, max-age=0');
    expect(dlRes.headers()['x-content-type-options']).toBe('nosniff');
    const pdfBuf = Buffer.from(await dlRes.body());
    expect(sha256Hex(pdfBuf)).toBe(dbDoc?.currentVersion?.sha256);
    expect(inspectAssembledPdfStructure(pdfBuf)).toMatchObject({ pageCount: 1, pageMarkers: [1] });
    expect(await prisma.document.count({ where: { matterId: matterB.id } })).toBe(0);
  });

  test('ADF scans all by default and limits the next batch to the remaining job capacity @t20 @scanner', async ({
    page,
  }) => {
    await signInWithTotp(page, owner);
    await openMatterScanner(page, matterA.id);
    await ensurePaired(page);

    await expect(page.getByTestId('scanner-source-select')).toHaveValue('ADF');
    const scanAll = page.getByRole('radio', { name: 'مسح كل الأوراق المتاحة' });
    await expect(scanAll).toBeChecked();
    const cards = page.getByTestId(/^scanner-page-card-/);
    const captureUrl = '**/api/documents/scanner/jobs/*/capture';
    const firstBatch = page.waitForRequest(captureUrl);
    await page.getByRole('button', { name: 'ابدأ المسح الضوئي' }).click();
    expect((await firstBatch).postDataJSON()).toMatchObject({ source: 'ADF', pageCount: 35 });
    await expect(cards).toHaveCount(35);
    await expect(page.getByTestId('scanner-remaining-pages')).toContainText('١٥');

    const append = page.getByRole('button', { name: 'إضافة صفحات أخرى' });
    await page.getByRole('radio', { name: 'تحديد عدد الأوراق' }).check();
    await page.getByRole('textbox', { name: 'عدد الأوراق في الدفعة' }).fill('١٦');
    await expect(append).toBeDisabled();
    await scanAll.check();
    const lastBatch = page.waitForRequest(captureUrl);
    await append.click();
    expect((await lastBatch).postDataJSON()).toMatchObject({ source: 'ADF', pageCount: 15 });
    await expect(cards).toHaveCount(50);
    await expect(append).toBeDisabled();
    await expect(page.getByTestId('scanner-shortfall-alert')).toHaveCount(0);

    await page.getByTestId('scanner-cancel-job-button').click();
    await expect(page.getByTestId('scanner-pages-workspace')).toHaveCount(0);
  });

  test('20-page ADF multi-batch (10+10) supports preview, rotate, reorder, rescan, and delete with exact PDF order @t20 @scanner', async ({
    page,
  }) => {
    const prisma = getPrismaClient();
    await signInWithTotp(page, owner);
    await openMatterScanner(page, matterA.id);
    await ensurePaired(page);

    await page.getByTestId('scanner-source-select').selectOption('ADF');
    await page.getByRole('radio', { name: 'تحديد عدد الأوراق' }).check();
    const count = page.getByRole('textbox', { name: 'عدد الأوراق في الدفعة' });
    await count.fill('١٠');
    await page.getByTestId('scanner-start-capture-button').click();
    await expect(page.locator('[data-testid^="scanner-page-card-"]')).toHaveCount(10);

    await count.fill('10');
    await page.getByTestId('scanner-add-pages-button').click();
    await expect(page.locator('[data-testid^="scanner-page-card-"]')).toHaveCount(20);
    await expect(page.getByTestId('scanner-page-count-counter')).toContainText('٢٠');

    const cardIds = async () =>
      page.locator('[data-testid^="scanner-page-card-"]').evaluateAll((els) =>
        els.map((el) => ({
          id: (el.getAttribute('data-testid') ?? '').replace('scanner-page-card-', ''),
          pageNumber: Number(el.getAttribute('data-page-number')),
        }))
      );

    const initialCards = await cardIds();
    expect(initialCards.map((c) => c.pageNumber)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));

    const page1Id = initialCards[0]!.id;
    const page2Id = initialCards[1]!.id;
    const oldPage3Id = initialCards[2]!.id;
    const page20Id = initialCards[19]!.id;

    // Rotate page 1 by 90 degrees
    await page.getByTestId(`scanner-page-rotate-${page1Id}`).click();
    await expect(page.getByTestId(`scanner-page-card-${page1Id}`)).toContainText('90°');

    // Move page 2 before page 1
    await page.getByTestId(`scanner-page-move-prev-${page2Id}`).click();
    await expect.poll(async () => (await cardIds()).slice(0, 2).map((c) => c.pageNumber)).toEqual([2, 1]);

    // Rescan page 3 -> fresh pageId replaces oldPage3Id
    await page.getByTestId(`scanner-page-rescan-${oldPage3Id}`).click();
    await expect(page.getByTestId(`scanner-page-card-${oldPage3Id}`)).toHaveCount(0);
    await expect(page.locator('[data-testid^="scanner-page-card-"]')).toHaveCount(20);
    const afterRescan = await cardIds();
    expect(afterRescan[2]!.pageNumber).toBe(3);
    expect(afterRescan[2]!.id).not.toBe(oldPage3Id);

    // Delete page 20 -> 19 pages remain
    page.once('dialog', (dialog) => void dialog.accept());
    await page.getByTestId(`scanner-page-delete-${page20Id}`).click();
    await expect(page.locator('[data-testid^="scanner-page-card-"]')).toHaveCount(19);
    await expect(page.getByTestId('scanner-page-count-counter')).toContainText('١٩');

    await page.getByTestId('scanner-doc-title-input').fill(`حافظة 20 ورقة معدلة ${runId}`);
    await page.getByTestId('scanner-confirm-checkbox').check();
    await page.getByTestId('scanner-finalize-button').click();

    await expect(page.getByTestId('scanner-success-panel')).toBeVisible();
    const savedHref = await page.getByTestId('scanner-open-saved-document').getAttribute('href');
    const docId = savedHref!.split('/').pop()!;
    const dbDoc = await prisma.document.findUnique({ where: { id: docId }, include: { currentVersion: true } });

    const dlRes = await page.request.get(`/api/documents/${docId}/content?disposition=attachment`);
    expect(dlRes.status()).toBe(200);
    const pdfBuf = Buffer.from(await dlRes.body());
    expect(sha256Hex(pdfBuf)).toBe(dbDoc?.currentVersion?.sha256);

    const expectedMarkers = [2, 1, ...Array.from({ length: 17 }, (_, i) => i + 3)];
    const structure = inspectAssembledPdfStructure(pdfBuf);
    expect(structure.pageCount).toBe(19);
    expect(structure.pageMarkers).toEqual(expectedMarkers);
    expect(structure.rotations[1]).toBe(90);
    expect(await prisma.document.count({ where: { matterId: matterB.id } })).toBe(0);
  });
  test('handles disconnect/jam recovery, cancel, uncertain finalize replay, normal upload coexistence, matter isolation, and MAINTAINER 403 @t20 @scanner', async ({
    page,
    browser,
    baseURL,
  }) => {
    const prisma = getPrismaClient();
    await signInWithTotp(page, owner);
    await openMatterScanner(page, matterA.id);
    await ensurePaired(page);

    // 1) Inject DISCONNECT_DURING_TRANSFER once -> error banner + retry button recovers cleanly
    const capturePattern = '**/api/documents/scanner/jobs/*/capture';
    let disconnectIntercepted = false;
    await page.route(capturePattern, async (route) => {
      if (!disconnectIntercepted && route.request().method() === 'POST') {
        disconnectIntercepted = true;
        const body = JSON.parse(route.request().postData() ?? '{}') as Record<string, unknown>;
        await route.continue({
          postData: JSON.stringify({ ...body, simulatedFault: 'DISCONNECT_DURING_TRANSFER' }),
        });
        return;
      }
      await route.continue();
    });

    await page.getByTestId('scanner-source-select').selectOption('FLATBED');
    await page.getByTestId('scanner-start-capture-button').click();
    await expect(page.getByTestId('scanner-error-banner')).toBeVisible();
    await expect(page.getByTestId('scanner-retry-button')).toBeVisible();
    await page.screenshot({
      path: path.join(SCREENSHOT_DIR, 'scanner-error-recovery.png'),
      fullPage: true,
    });
    await page.unroute(capturePattern);

    await page.getByTestId('scanner-retry-button').click();
    await expect(page.getByTestId('scanner-pages-workspace')).toBeVisible();
    await expect(page.locator('[data-testid^="scanner-page-card-"]')).toHaveCount(1);

    // 2) Inject PAPER_JAM once on append -> error banner mentions انحشار -> cancel removes job without adding a doc
    let jamIntercepted = false;
    await page.route(capturePattern, async (route) => {
      if (!jamIntercepted && route.request().method() === 'POST') {
        jamIntercepted = true;
        const body = JSON.parse(route.request().postData() ?? '{}') as Record<string, unknown>;
        await route.continue({
          postData: JSON.stringify({ ...body, simulatedFault: 'PAPER_JAM' }),
        });
        return;
      }
      await route.continue();
    });

    await page.getByTestId('scanner-add-pages-button').click();
    await expect(page.getByTestId('scanner-error-banner')).toContainText('انحشار');
    await page.unroute(capturePattern);

    const jamTitle = `ملغى بعد انحشار ${runId}`;
    await page.getByTestId('scanner-cancel-job-button').click();
    await expect(page.getByTestId('scanner-pages-workspace')).toHaveCount(0);
    expect(await prisma.document.count({ where: { title: jamTitle } })).toBe(0);

    // 3) Uncertain finalize network failure after real server commit -> retry same request -> exactly 1 doc
    await page.getByTestId('scanner-source-select').selectOption('FLATBED');
    await page.getByTestId('scanner-start-capture-button').click();
    await expect(page.locator('[data-testid^="scanner-page-card-"]')).toHaveCount(1);

    const uncertainTitle = `إعادة محاولة اعتماد غير مؤكد uncertain-${runId}`;
    await page.getByTestId('scanner-doc-title-input').fill(uncertainTitle);
    await page.getByTestId('scanner-confirm-checkbox').check();

    const finalizePattern = '**/api/documents/scanner/jobs/*/finalize';
    let abortFinalizeOnce = false;
    await page.route(finalizePattern, async (route) => {
      if (!abortFinalizeOnce && route.request().method() === 'POST') {
        abortFinalizeOnce = true;
        const realRes = await route.fetch();
        expect(realRes.status()).toBe(200);
        await route.abort('failed');
        return;
      }
      await route.continue();
    });

    await page.getByTestId('scanner-finalize-button').click();
    await expect(page.getByTestId('scanner-error-banner')).toContainText('إعادة المحاولة بنفس الطلب');
    await expect(page.getByTestId('scanner-retry-button')).toBeVisible();
    await page.unroute(finalizePattern);

    await page.getByTestId('scanner-retry-button').click();
    await expect(page.getByTestId('scanner-success-panel')).toBeVisible();
    expect(await prisma.document.count({ where: { title: uncertainTitle } })).toBe(1);

    // 4) Normal upload coexistence works cleanly
    const normalPdf = buildSyntheticPdf(`T20-NORMAL-COEXIST-${runId}`);
    await page.goto(`/documents?upload=1&matterId=${encodeURIComponent(matterA.id)}`);
    await expectShellReady(page);
    await expect(page.getByTestId('document-upload-section')).toBeVisible();
    await page.getByTestId('upload-file-input').setInputFiles({
      name: `coexist_${runId}.pdf`,
      mimeType: 'application/pdf',
      buffer: normalPdf,
    });
    await page.getByTestId('upload-title-input').fill(`رفع عادي متعايش ${runId}`);
    await page.getByTestId('upload-submit-button').click();
    await expect(page.getByTestId('queue-item-status-0')).toHaveText('جاهز');

    // 5) Switching Matter A -> Matter B never carries open scan job into Matter B
    await openMatterScanner(page, matterA.id);
    await ensurePaired(page);
    await page.getByTestId('scanner-source-select').selectOption('FLATBED');
    await page.getByTestId('scanner-start-capture-button').click();
    await expect(page.locator('[data-testid^="scanner-page-card-"]')).toHaveCount(1);

    page.once('dialog', (d) => void d.accept());
    await openMatterScanner(page, matterB.id);
    await expect(page.getByTestId('scanner-capture-panel')).toContainText(matterB.fileCode);
    await expect(page.getByTestId('scanner-pages-workspace')).toHaveCount(0);
    expect(await prisma.document.count({ where: { matterId: matterB.id } })).toBe(0);

    // 6) MAINTAINER user has zero scan access in UI & direct API (403)
    const env = validateTestEnvironment();
    const maintId = `t20-e2e-maint-${runId}`;
    maintainerUserId = maintId;
    const maintToken = crypto.randomBytes(24).toString('hex');
    await prisma.user.create({
      data: {
        id: maintId,
        name: `صيانة اختبار ${runId}`,
        email: `t20.e2e.maint.${runId}@lawoffice.test`,
        emailVerified: true,
        role: 'MAINTAINER',
        twoFactorEnabled: false,
        credentialVersion: 1,
      },
    });
    await prisma.session.create({
      data: {
        id: crypto.randomUUID(),
        userId: maintId,
        token: maintToken,
        expiresAt: new Date(Date.now() + 3600_000),
        credentialVersion: 1,
      },
    });

    const origin = new URL(baseURL ?? 'http://127.0.0.1:3211').origin;
    const maintCtx = await browser.newContext({ baseURL });
    try {
      await maintCtx.addCookies([
        {
          name: 'better-auth.session_token',
          value: signSessionTokenCookieValue(maintToken, env.BETTER_AUTH_SECRET),
          url: origin,
          httpOnly: true,
          sameSite: 'Lax',
        },
      ]);
      const statusRes = await maintCtx.request.get('/api/documents/scanner/status');
      expect(statusRes.status()).toBe(403);
      const pairRes = await maintCtx.request.post('/api/documents/scanner/pairing', {
        headers: { Origin: origin },
        data: { deviceId: 'sim-ricoh-sp3500sf' },
      });
      expect(pairRes.status()).toBe(403);
      const jobsRes = await maintCtx.request.post('/api/documents/scanner/jobs', {
        headers: { Origin: origin },
        data: {
          pairingId: randomUUID(),
          matterId: matterA.id,
          source: 'FLATBED',
          colorMode: 'GRAYSCALE',
          dpi: 300,
          paperSize: 'A4',
        },
      });
      expect(jobsRes.status()).toBe(403);

      const maintPage = await maintCtx.newPage();
      await maintPage.goto('/documents');
      await expect(maintPage.getByTestId('open-scanner-panel-button')).toHaveCount(0);
    } finally {
      await maintCtx.close();
    }
  });

  test('renders cleanly at 320/390/768/1440px and 200% zoom with keyboard focus, 44px targets, and zero storage leaks @responsive @a11y', async ({
    page,
  }, testInfo) => {
    const pairCode = `SYNTHPAIR${runId}`;
    await signInWithTotp(page, owner);
    await openMatterScanner(page, matterA.id);
    await ensurePaired(page, pairCode);

    // Capture 2 pages so workspace, previews, actions, and finalize controls are all rendered
    await page.getByTestId('scanner-source-select').selectOption('ADF');
    await page.getByRole('radio', { name: 'تحديد عدد الأوراق' }).press('Space');
    await page.getByRole('textbox', { name: 'عدد الأوراق في الدفعة' }).fill('2');
    await page.getByTestId('scanner-start-capture-button').click();
    await expect(page.locator('[data-testid^="scanner-page-card-"]')).toHaveCount(2);

    const panel = page.getByTestId('scanner-capture-panel');
    await nextPaint(page);

    await expectNoPageOverflow(page);
    await expectNoElementOverflow(panel);

    // Check touch targets (>= 44px)
    await expectTouchTarget(page.getByTestId('scanner-add-pages-button'));
    await expectTouchTarget(page.getByTestId('scanner-cancel-job-button'));
    await expectTouchTarget(page.getByTestId('scanner-finalize-button'));
    await expectTouchTarget(page.locator('[data-testid^="scanner-page-rotate-"]').first());
    await expectTouchTarget(page.locator('[data-testid^="scanner-page-delete-"]').first());

    // Mixed-direction <bdi dir="ltr"> isolation on device model & matter code
    await expect(page.getByTestId('scanner-device-model').locator('bdi[dir="ltr"]')).toBeVisible();
    await expect(panel.locator('bdi[dir="ltr"]', { hasText: matterA.fileCode }).first()).toBeVisible();

    // Real keyboard focus ring check
    const refreshBtn = page.getByTestId('scanner-refresh-status-button');
    await page.getByTestId('scanner-source-select').focus();
    await page.keyboard.press('Shift+Tab');
    // Tab directly to refresh button or interactive control and verify visible focus ring
    await refreshBtn.focus();
    await page.keyboard.press('Tab');
    const focusedAfterTab = page.locator(':focus');
    await expectVisibleFocus(page, focusedAfterTab);

    // Project-specific viewport screenshots (stored strictly under gitignored work/t20-scanner/screenshots/)
    const projectShotMap: Record<string, string> = {
      'desktop-1440': 'scanner-desktop-1440.png',
      'tablet-768': 'scanner-tablet-768.png',
      'mobile-390': 'scanner-mobile-390.png',
    };
    const shotName = projectShotMap[testInfo.project.name];
    if (shotName) {
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, shotName), fullPage: true });
    }

    // On desktop-1440 project, additionally check 320px narrow reflow and 200% text zoom
    if (testInfo.project.name === 'desktop-1440') {
      await page.setViewportSize({ width: 320, height: 568 });
      await nextPaint(page);
      await expectNoPageOverflow(page);
      await expectNoElementOverflow(panel);
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'scanner-narrow-320.png'), fullPage: true });

      await page.setViewportSize({ width: 1440, height: 900 });
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '200%';
      });
      await nextPaint(page);
      await expectNoPageOverflow(page);
      await expectNoElementOverflow(panel);
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, 'scanner-zoom-200.png'), fullPage: true });
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '';
      });
      await nextPaint(page);
    }

    // Verify browser storage privacy: no creds, pairing code, session tokens, or matter data persisted client-side
    const cookies = await page.context().cookies();
    const sessionCookies = expectSessionCookiesHardened(await snapshotCookies(page));
    const snapshot = await snapshotStorage(page);
    const needles = [
      ...sensitiveNeedles(
        owner,
        cookies.filter((c) => sessionCookies.some((sc) => sc.name === c.name))
      ),
      { label: 'scanner pairing code', value: pairCode },
      { label: 'matter A fileCode', value: matterA.fileCode },
      { label: 'matter A title', value: matterA.title },
      { label: 'matter B fileCode', value: matterB.fileCode },
    ];
    expectNoSensitiveValues(snapshot, needles);

    // Clean up open scan job
    await page.getByTestId('scanner-cancel-job-button').click();
    await expect(page.getByTestId('scanner-pages-workspace')).toHaveCount(0);
  });
});
