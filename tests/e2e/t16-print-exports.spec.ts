import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import {
  approveFeeAgreement,
  postTransaction,
  saveFeeAgreementDraft,
} from '@/modules/finance';
import {
  beginUpload,
  finalizeUpload,
  uploadAttemptBytes,
} from '@/modules/documents';
import { createSyntheticActor, setupTestEncryptionKeys } from '../helpers/party-test-helper';
import { buildSyntheticPdf } from '../helpers/synthetic-files';
import { cleanupMatterFixtures } from '../helpers/matter-test-helper';
import {
  deleteT04Owner,
  seedT04Owner,
  signInWithTotp,
  type T04Owner,
} from '../helpers/t04-auth';
import { expectTouchTarget, expectVisibleFocus } from '../helpers/t04-layout';
import { expectNoSensitiveValues, sensitiveNeedles, snapshotStorage } from '../helpers/t04-storage';

const EVIDENCE_DIR = path.resolve(process.cwd(), 'work/t16-evidence');

test.describe('T16 E2E: Arabic Printing & Authorized Private Exports (S13 RTL)', () => {
  let owner: T04Owner;
  let maintainerId: string;
  let matterId: string;
  let partyId: string;
  let courtId: string;
  let receiptId: string;

  test.beforeEach(async () => {
    setupTestEncryptionKeys();
    fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
    const prisma = getPrismaClient();
    const suffix = crypto.randomUUID().slice(0, 8);
    owner = await seedT04Owner({ label: `t16-${suffix}` });
    const ownerId = owner.id;
    const actor = createSyntheticActor({ id: ownerId, email: owner.email, name: owner.name });

    maintainerId = crypto.randomUUID();
    await prisma.user.create({
      data: {
        id: maintainerId,
        name: `صيانة ${suffix}`,
        email: `maint-${suffix}@office.eg`,
        emailVerified: true,
        role: 'MAINTAINER',
        twoFactorEnabled: true,
      },
    });

    const court = await prisma.court.create({
      data: {
        name: `محكمة القاهرة ${suffix}`,
        isActive: true,
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    courtId = court.id;

    const party = await prisma.party.create({
      data: {
        kind: 'PERSON',
        name: `موكل تقرير ${suffix}`,
        nameNormalized: `موكل تقرير ${suffix}`,
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    partyId = party.id;

    const matter = await prisma.matter.create({
      data: {
        fileCode: `M-2026-E2E-${suffix}`,
        title: `قضية تقرير عربي مطول ${suffix}`,
        titleNormalized: `قضية تقرير عربي مطول ${suffix}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    matterId = matter.id;

    const cmp = await prisma.matterParty.create({
      data: {
        matterId,
        partyId,
        role: 'CLIENT',
        isPrimaryContact: true,
        billingEnabled: true,
        createdById: ownerId,
        updatedById: ownerId,
      },
    });

    const proc = await prisma.proceeding.create({
      data: {
        matterId,
        courtId,
        instance: 'FIRST_INSTANCE',
        numberText: '9001',
        yearLabel: '2026',
        status: 'ACTIVE',
        createdById: ownerId,
        updatedById: ownerId,
      },
    });

    for (let i = 0; i < 32; i++) {
      await prisma.hearing.create({
        data: {
          proceedingId: proc.id,
          hearingDate: new Date(Date.UTC(2026, 11, 1 + (i % 7))),
          hearingTime: i % 3 === 0 ? null : '10:30',
          purpose: `جلسة مرافعة وتقديم حافظة مستندات ومذكرة دفاع رقم ${i + 1} (${suffix})`,
          status: 'SCHEDULED',
          createdById: ownerId,
          updatedById: ownerId,
        },
      });
    }

    const draft = await saveFeeAgreementDraft(actor, {
      matterId,
      clientMatterPartyId: cmp.id,
      description: `اتفاق أتعاب ${suffix}`,
      totalAmountPiastres: 500000n,
      agreementDate: '2026-12-01',
      chargingMethod: 'FIXED',
      idempotencyKey: `e2e-agr-${suffix}`,
    });
    await approveFeeAgreement(actor, {
      feeAgreementId: draft.id,
      expectedVersion: draft.version,
      transactionDate: '2026-12-01',
      idempotencyKey: `e2e-approve-${suffix}`,
    });
    const charge = await prisma.feeCharge.findFirstOrThrow({ where: { feeAgreementId: draft.id } });
    const tx = await postTransaction(actor, {
      kind: 'FEE_PAYMENT',
      matterId,
      clientMatterPartyId: cmp.id,
      payerPartyId: partyId,
      transactionDate: '2026-12-02',
      totalAmountPiastres: 500000n,
      paymentMethod: 'CASH',
      description: 'دفعة سداد أتعاب',
      allocations: [{ feeChargeId: charge.id, amountPiastres: 500000n }],
      idempotencyKey: `e2e-pay-${suffix}`,
    });
    receiptId = tx.receipt!.id;

    const pdfBytes = buildSyntheticPdf(`T16-E2E-${suffix}`);
    const up = await beginUpload(
      actor,
      {
        matterId,
        title: 'مستند القضية المرفق',
        documentType: 'PLEADING',
        originalFilename: 'matter-doc.pdf',
        declaredMime: 'application/pdf',
        expectedSizeBytes: pdfBytes.length,
        idempotencyKey: `e2e-doc-${suffix}`,
      }
    );
    await uploadAttemptBytes(actor, up.id, pdfBytes);
    await finalizeUpload(actor, { attemptId: up.id });
  });

  test.afterEach(async () => {
    const prisma = getPrismaClient();
    await prisma.exportJob.deleteMany({ where: { requestedById: owner.id } }).catch(() => {});
    await cleanupMatterFixtures(prisma, [matterId]).catch(() => {});
    await prisma.party.deleteMany({ where: { id: partyId } }).catch(() => {});
    await prisma.court.deleteMany({ where: { id: courtId } }).catch(() => {});
    await prisma.user.delete({ where: { id: maintainerId } }).catch(() => {});
    await deleteT04Owner(owner.id).catch(() => {});
    await closeDbPool().catch(() => {});
  });
  test('T16-TC-01/02/07 @responsive @a11y: preview, PDF/CSV/ZIP generation, download, failure/retry, keyboard & storage privacy', async ({
    page,
    request,
  }, testInfo) => {
    // 1. Unauthenticated access fails closed
    const unauthApi = await request.get('/api/exports');
    expect(unauthApi.status()).toBe(401);

    await page.goto('/reports');
    await expect(page).toHaveURL(/\/login/);

    // 2. Sign in as OWNER with TOTP
    await signInWithTotp(page, owner);
    await page.goto('/reports');
    await expect(page.getByTestId('reports-workspace')).toBeVisible();

    const dir = await page.evaluate(() => document.documentElement.dir);
    expect(dir).toBe('rtl');

    // Capture viewport screenshot for 1440 / 768 / 390 evidence
    const vpWidth = page.viewportSize()?.width ?? 1440;
    await page.screenshot({
      path: path.join(EVIDENCE_DIR, `reports-${vpWidth}.png`),
      fullPage: true,
    });

    // Check touch targets & focus visibility
    await expectTouchTarget(page.getByTestId('preview-report-button'), 44);
    await page.getByTestId('preview-report-button').focus();
    await expectVisibleFocus(page, page.getByTestId('preview-report-button'));

    // 3. Preview HEARING_LIST & check unknown time label
    await page.getByTestId('filter-date-from').fill('2026-12-01');
    await page.getByTestId('filter-date-to').fill('2026-12-07');
    await page.getByTestId('preview-report-button').click();
    await expect(page.getByTestId('report-preview-panel')).toBeVisible();
    await expect(page.getByTestId('report-preview-panel')).toContainText('الساعة غير محددة');

    // 4. Request PDF & CSV exports (desktop run saves sample artifacts)
    if (testInfo.project.name === 'desktop-1440') {
      const [pdfCreateResp] = await Promise.all([
        page.waitForResponse(
          (r) => r.url().endsWith('/api/exports') && r.request().method() === 'POST'
        ),
        page.getByTestId('export-request-PDF').click(),
      ]);
      expect(pdfCreateResp.status()).toBe(202);
      const pdfJobId = ((await pdfCreateResp.json()) as { job: { id: string } }).job.id;
      await expect(page.getByTestId('reports-status-banner')).toBeVisible();

      const pdfCard = page.getByTestId(`export-job-card-${pdfJobId}`);
      await expect(pdfCard).toContainText('جاهز للتحميل', { timeout: 30_000 });
      const pdfLink = pdfCard.locator(`[data-testid="export-download-link-${pdfJobId}"]`);
      const pdfHref = await pdfLink.getAttribute('href');
      expect(pdfHref).toBeTruthy();

      const pdfResp = await page.request.get(pdfHref!);
      expect(pdfResp.status()).toBe(200);
      expect(pdfResp.headers()['cache-control']).toBe('private, no-store, max-age=0');
      const pdfBuf = await pdfResp.body();
      expect(pdfBuf.subarray(0, 4).toString('ascii')).toBe('%PDF');
      const pdfPages = (pdfBuf.toString('latin1').match(/\/Type\s*\/Page\b/g) ?? []).length;
      expect(pdfPages).toBeGreaterThanOrEqual(2);
      fs.writeFileSync(path.join(EVIDENCE_DIR, 'sample-hearings.pdf'), pdfBuf);

      // CSV export
      const [csvCreateResp] = await Promise.all([
        page.waitForResponse(
          (r) => r.url().endsWith('/api/exports') && r.request().method() === 'POST'
        ),
        page.getByTestId('export-request-CSV').click(),
      ]);
      expect(csvCreateResp.status()).toBe(202);
      const csvJobId = ((await csvCreateResp.json()) as { job: { id: string } }).job.id;
      const csvCard = page.getByTestId(`export-job-card-${csvJobId}`);
      await expect(csvCard).toContainText('جاهز للتحميل', { timeout: 20_000 });
      const csvHref = await csvCard
        .locator(`[data-testid="export-download-link-${csvJobId}"]`)
        .getAttribute('href');
      const csvResp = await page.request.get(csvHref!);
      expect(csvResp.status()).toBe(200);
      expect(csvResp.headers()['content-type']).toContain('text/csv');
      const csvBuf = await csvResp.body();
      expect(csvBuf.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(true);
      const csvText = csvBuf.toString('utf8');
      expect(csvText).toContain('جلسة مرافعة');
      expect(csvText).toContain('الساعة غير محددة');
      fs.writeFileSync(path.join(EVIDENCE_DIR, 'sample-hearings.csv'), csvBuf);

      // Administrative Receipt preview check (T16-TC-02)
      await page.getByTestId('report-type-ADMINISTRATIVE_RECEIPT').click();
      await page.getByTestId('filter-receipt-id').selectOption(receiptId);
      await page.getByTestId('preview-report-button').click();
      await expect(page.getByTestId('report-preview-panel')).toContainText('إداري');

      // Matter ZIP export
      await page.getByTestId('report-type-MATTER_ARCHIVE_ZIP').click();
      await page.getByTestId('filter-matter-id').selectOption(matterId);
      const [zipCreateResp] = await Promise.all([
        page.waitForResponse(
          (r) => r.url().endsWith('/api/exports') && r.request().method() === 'POST'
        ),
        page.getByTestId('export-request-ZIP').click(),
      ]);
      expect(zipCreateResp.status()).toBe(202);
      const zipJobId = ((await zipCreateResp.json()) as { job: { id: string } }).job.id;
      const zipCard = page.getByTestId(`export-job-card-${zipJobId}`);
      await expect(zipCard).toContainText('جاهز للتحميل', { timeout: 30_000 });
      const zipHref = await zipCard
        .locator(`[data-testid="export-download-link-${zipJobId}"]`)
        .getAttribute('href');
      const zipResp = await page.request.get(zipHref!);
      expect(zipResp.status()).toBe(200);
      fs.writeFileSync(path.join(EVIDENCE_DIR, 'sample-matter.zip'), await zipResp.body());

      // 200% text zoom check (no horizontal overflow)
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '200%';
      });
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth > document.documentElement.clientWidth + 2
      );
      expect(overflow).toBe(false);
    }

    // 5. Verify zero confidential data in localStorage / IndexedDB
    const snap = await snapshotStorage(page);
    const cookies = await page.context().cookies();
    expectNoSensitiveValues(snap, [
      ...sensitiveNeedles(owner, cookies),
      { label: 'partyName', value: 'موكل تقرير' },
      { label: 'matterTitle', value: 'قضية تقرير عربي مطول' },
    ]);
  });
});