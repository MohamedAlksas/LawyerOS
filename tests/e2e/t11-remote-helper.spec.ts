import crypto, { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import {
  UNSCANNED_POLICY_NOTICE_AR,
  createLocalDocumentStorage,
} from '@/modules/documents';
import {
  REMOTE_HELPER_PROTOCOL_HEADER,
  REMOTE_HELPER_PROTOCOL_VERSION,
  inspectAssembledPdfStructure,
  renderSyntheticSheetPng,
  type RemoteHelperClaimedBatchDTO as ClaimedBatch,
  type RemoteHelperProgressEvent,
} from '@/modules/scanner';
import { seedT04Owner, deleteT04Owner, signInWithTotp, type T04Owner } from '../helpers/t04-auth';
import { deleteAuditEventsForTest } from '../helpers/test-db';
import { setupTestEncryptionKeys, cleanupPartyFixtures } from '../helpers/party-test-helper';
import { cleanupMatterFixtures, cleanupReferenceFixtures } from '../helpers/matter-test-helper';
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
const REMOTE_MODE_ACTIVE =
  process.env.SCANNER_ADAPTER_MODE === 'remote_windows_helper' &&
  process.env.SCANNER_REMOTE_HELPER_ENABLED === 'true';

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

interface PairedHelperSession {
  deviceId: string;
  deviceToken: string;
  origin: string;
  pairingCode: string;
  confirmationCode: string;
}

function helperHeaders(origin: string, deviceToken?: string, extra?: Record<string, string>): Record<string, string> {
  return {
    Origin: origin,
    [REMOTE_HELPER_PROTOCOL_HEADER]: String(REMOTE_HELPER_PROTOCOL_VERSION),
    ...(deviceToken ? { Authorization: `Bearer ${deviceToken}` } : {}),
    ...extra,
  };
}

async function helperClaimPairing(
  origin: string,
  pairingCode: string,
  deviceLabel: string
): Promise<{ challengeId: string; claimSecret: string; confirmationCode: string }> {
  const res = await fetch(`${origin}/api/documents/scanner/helper/pair/claim`, {
    method: 'POST',
    headers: helperHeaders(origin, undefined, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      protocolVersion: REMOTE_HELPER_PROTOCOL_VERSION,
      pairingCode,
      deviceLabel,
      helperVersion: '1.0.0-e2e',
    }),
  });
  const body = (await res.json()) as {
    ok: boolean;
    data?: { challengeId: string; claimSecret: string; confirmationCode: string };
    code?: string;
    error?: string;
  };
  expect(res.status, `pair/claim failed: ${body.code ?? ''} ${body.error ?? ''}`).toBe(200);
  expect(body.ok).toBe(true);
  return body.data!;
}

async function helperCompletePairing(
  origin: string,
  challengeId: string,
  claimSecret: string
): Promise<{ status: number; deviceId?: string; deviceToken?: string }> {
  const res = await fetch(`${origin}/api/documents/scanner/helper/pair/complete`, {
    method: 'POST',
    headers: helperHeaders(origin, undefined, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ challengeId, claimSecret }),
  });
  const body = (await res.json().catch(() => null)) as {
    ok?: boolean;
    data?: { deviceId?: string; deviceToken?: string };
  } | null;
  return {
    status: res.status,
    deviceId: body?.data?.deviceId,
    deviceToken: body?.data?.deviceToken,
  };
}

async function helperHeartbeat(
  origin: string,
  deviceToken: string,
  scannerOnline: boolean,
  driverAvailable: boolean
): Promise<Response> {
  return fetch(`${origin}/api/documents/scanner/helper/heartbeat`, {
    method: 'POST',
    headers: helperHeaders(origin, deviceToken, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      protocolVersion: REMOTE_HELPER_PROTOCOL_VERSION,
      helperVersion: '1.0.0-e2e',
      scannerOnline,
      driverAvailable,
    }),
  });
}

async function helperClaimBatch(origin: string, deviceToken: string): Promise<ClaimedBatch | null> {
  const res = await fetch(`${origin}/api/documents/scanner/helper/jobs/claim`, {
    method: 'POST',
    headers: helperHeaders(origin, deviceToken, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ protocolVersion: REMOTE_HELPER_PROTOCOL_VERSION }),
  });
  if (res.status === 204) return null;
  expect(res.status).toBe(200);
  const body = (await res.json()) as { ok: boolean; data: ClaimedBatch };
  expect(body.ok).toBe(true);
  return body.data;
}

async function helperReportProgress(
  origin: string,
  deviceToken: string,
  jobId: string,
  payload: Record<string, unknown>
): Promise<Response> {
  return fetch(`${origin}/api/documents/scanner/helper/jobs/${encodeURIComponent(jobId)}/progress`, {
    method: 'POST',
    headers: helperHeaders(origin, deviceToken, { 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
  });
}

async function helperUploadPage(
  origin: string,
  deviceToken: string,
  batch: ClaimedBatch,
  pageSeq: number,
  pngBytes: Buffer,
  idemKey: string
): Promise<Response> {
  return fetch(
    `${origin}/api/documents/scanner/helper/jobs/${encodeURIComponent(batch.jobId)}/pages`,
    {
      method: 'POST',
      headers: helperHeaders(origin, deviceToken, {
        'Content-Type': 'image/png',
        'X-Diwan-Lease-Id': batch.leaseId,
        'X-Diwan-Batch-Id': batch.batchId,
        'X-Diwan-Page-Seq': String(pageSeq),
        'X-Diwan-Idempotency-Key': idemKey,
        'X-Diwan-Page-Sha256': sha256Hex(pngBytes),
      }),
      body: new Uint8Array(pngBytes),
    }
  );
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
  await expect(page.getByTestId('scanner-device-model')).toContainText('Ricoh Aficio SP 3500SF');
  await expect(page.getByTestId('scanner-remote-pc-required-note')).toContainText(
    'يجب أن يكون كمبيوتر المكتب المقترن مفتوحاً'
  );
}

async function unpairIfActive(page: Page): Promise<void> {
  const unpairBtn = page.getByTestId('scanner-unpair-button');
  if (await unpairBtn.isVisible().catch(() => false)) {
    const hasPages = (await page.getByTestId('scanner-pages-workspace').count()) > 0;
    if (hasPages) {
      page.once('dialog', (d) => void d.accept());
    }
    await unpairBtn.click();
    await expect(page.getByTestId('scanner-remote-create-challenge-button')).toBeVisible();
  }
}

async function pairRemoteHelperViaUi(
  page: Page,
  origin: string,
  deviceLabel: string
): Promise<PairedHelperSession> {
  await unpairIfActive(page);
  await page.getByTestId('scanner-remote-create-challenge-button').click();
  const codeEl = page.getByTestId('scanner-remote-pairing-code');
  await expect(codeEl).toBeVisible();
  const pairingCode = (await codeEl.innerText()).trim();
  expect(pairingCode).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);

  const claimed = await helperClaimPairing(origin, pairingCode, deviceLabel);

  // Unconfirmed helper must not be able to complete or heartbeat
  const prematureComplete = await helperCompletePairing(origin, claimed.challengeId, claimed.claimSecret);
  expect(prematureComplete.status).toBe(202);

  // Panel polls /status every 2s and renders confirmationCode automatically
  const confirmCodeEl = page.getByTestId('scanner-remote-confirmation-code');
  await expect(confirmCodeEl).toBeVisible();
  await expect(confirmCodeEl).toContainText(claimed.confirmationCode);

  await page.getByTestId('scanner-remote-confirm-button').click();
  await expect(page.getByTestId('scanner-unpair-button')).toBeVisible();

  // Immediately after confirmation (before first heartbeat), offline status copy must be explicit
  await expect(page.getByTestId('scanner-remote-helper-status')).toContainText(
    'برنامج المسح على الكمبيوتر غير متصل'
  );

  const completed = await helperCompletePairing(origin, claimed.challengeId, claimed.claimSecret);
  expect(completed.status).toBe(200);
  expect(completed.deviceId).toBeTruthy();
  expect(completed.deviceToken).toBeTruthy();

  return {
    deviceId: completed.deviceId!,
    deviceToken: completed.deviceToken!,
    origin,
    pairingCode,
    confirmationCode: claimed.confirmationCode,
  };
}

async function assertRemoteModeFromApi(request: APIRequestContext): Promise<void> {
  const res = await request.get('/api/documents/scanner/status');
  expect(res.status()).toBe(200);
  const body = (await res.json()) as {
    success: boolean;
    data?: {
      policy?: { mode?: string; enabled?: boolean; isSyntheticSimulator?: boolean };
    };
  };
  expect(body.success).toBe(true);
  expect(
    body.data?.policy?.mode,
    'Server must run with SCANNER_ADAPTER_MODE=remote_windows_helper and SCANNER_REMOTE_HELPER_ENABLED=true'
  ).toBe('remote_windows_helper');
  expect(body.data?.policy?.enabled).toBe(true);
  expect(body.data?.policy?.isSyntheticSimulator).toBe(false);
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
test.describe('T20 E2E: Remote Windows helper bridge (two-step pairing, progress, RTL & privacy)', () => {
  test.skip(
    !REMOTE_MODE_ACTIVE,
    'Requires SCANNER_ADAPTER_MODE=remote_windows_helper and SCANNER_REMOTE_HELPER_ENABLED=true'
  );

  const runId = randomUUID().slice(0, 6);
  let owner: T04Owner;
  let testCourtId: string;
  let testPartyId: string;
  let matterA: { id: string; fileCode: string; title: string };
  let matterB: { id: string; fileCode: string; title: string };

  test.beforeAll(async () => {
    const prisma = getPrismaClient();
    setupTestEncryptionKeys();
    fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });

    owner = await seedT04Owner({ label: `t20r-${runId}`, name: `طارق مكتب ويندوز ${runId}` });

    const court = await prisma.court.create({
      data: {
        name: `محكمة استئناف القاهرة اختبار جسر ${runId}`,
        code: `T20H-${runId}`,
        isActive: true,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    testCourtId = court.id;

    const party = await prisma.party.create({
      data: {
        kind: 'PERSON',
        name: `موكل الجسر البعيد ${runId}`,
        nameNormalized: `موكل الجسر البعيد ${runId}`,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    testPartyId = party.id;

    matterA = await prisma.matter.create({
      data: {
        fileCode: `LO-2027-RH-${runId}-A`,
        title: `ملف قضية الجسر أ ${runId}`,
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
        numberText: `801-${runId}`,
        yearLabel: '2027',
        registerType: 'مدني كلي',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });

    matterB = await prisma.matter.create({
      data: {
        fileCode: `LO-2027-RH-${runId}-B`,
        title: `ملف قضية الجسر المعزول ب ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
      },
      select: { id: true, fileCode: true, title: true },
    });
  });

  test.afterAll(async () => {
    await cleanupScopedData({
      ownerIds: owner?.id ? [owner.id] : [],
      matterIds: [matterA?.id, matterB?.id].filter((id): id is string => Boolean(id)),
      partyIds: testPartyId ? [testPartyId] : [],
      courtIds: testCourtId ? [testCourtId] : [],
    });
    if (owner?.id) {
      await deleteT04Owner(owner.id);
    }
    await closeDbPool();
  });

  test('pairs a helper, starts on owner request, retries, reviews a short ADF append and cancels @t20 @remote-helper', async ({
    page,
    baseURL,
  }) => {
    const prisma = getPrismaClient();
    const origin = new URL(baseURL ?? 'http://127.0.0.1:3334').origin;

    await signInWithTotp(page, owner);
    await assertRemoteModeFromApi(page.request);
    await openMatterScanner(page, matterA.id);

    // 1) Initial unpaired UI state + simplex notice
    await expect(page.getByTestId('scanner-remote-helper-status')).toContainText(
      'لا يوجد كمبيوتر مقترن'
    );
    await expect(page.getByTestId('scanner-duplex-checkbox')).toHaveCount(0);
    await expect(page.getByTestId('scanner-duplex-note')).toContainText('مسح وجه واحد فقط');

    // 2) Reject flow wipes pending challenge cleanly
    await page.getByTestId('scanner-remote-create-challenge-button').click();
    const rejectCode = (await page.getByTestId('scanner-remote-pairing-code').innerText()).trim();
    const rejectClaim = await helperClaimPairing(origin, rejectCode, `Unwanted PC ${runId}`);
    await expect(page.getByTestId('scanner-remote-confirmation-code')).toContainText(
      rejectClaim.confirmationCode
    );
    await page.getByTestId('scanner-remote-reject-button').click();
    await expect(page.getByTestId('scanner-remote-create-challenge-button')).toBeVisible();
    const rejectedComplete = await helperCompletePairing(
      origin,
      rejectClaim.challengeId,
      rejectClaim.claimSecret
    );
    expect(rejectedComplete.status).toBe(403);

    // 3) Full two-step pairing -> offline state before heartbeat -> online after heartbeat
    const helper = await pairRemoteHelperViaUi(page, origin, `Office PC ${runId}`);
    await expect(page.getByTestId('scanner-start-capture-button')).toBeDisabled();

    // Helper online but scanner offline -> distinct scanner-unavailable copy
    const scannerOffHb = await helperHeartbeat(origin, helper.deviceToken, false, true);
    expect(scannerOffHb.status).toBe(200);
    await page.getByTestId('scanner-refresh-status-button').click();
    await expect(page.getByTestId('scanner-remote-helper-status')).toContainText('الماسح غير متاح');
    await expect(page.getByTestId('scanner-start-capture-button')).toBeDisabled();

    // Both helper and scanner ready
    const readyHb = await helperHeartbeat(origin, helper.deviceToken, true, true);
    expect(readyHb.status).toBe(200);
    await page.getByTestId('scanner-refresh-status-button').click();
    await expect(page.getByTestId('scanner-remote-helper-status')).toContainText('جاهز للمسح');
    await expect(page.getByTestId('scanner-start-capture-button')).toBeEnabled();

    // 4) The paired computer starts the owner's requested scan without a second prompt.
    const panel = page.getByTestId('scanner-capture-panel');
    await expect(panel).toContainText('دون تأكيد إضافي');
    await page.getByTestId('scanner-source-select').selectOption('FLATBED');
    await page.getByTestId('scanner-start-capture-button').click();
    await expect(page.getByTestId('scanner-capturing-status')).toContainText(
      'بانتظار استلام كمبيوتر المكتب'
    );

    const fbBatch = await helperClaimBatch(origin, helper.deviceToken);
    expect(fbBatch).toMatchObject({ source: 'FLATBED', maxPages: 1, startMode: 'OWNER_REQUEST' });
    await expect(page.getByTestId('scanner-capturing-status')).toContainText(
      'جارٍ تجهيز الماسح على كمبيوتر المكتب'
    );
    await expect(panel).not.toContainText(/بانتظار موافقتك|السماح بالمسح/);

    const startingRes = await helperReportProgress(origin, helper.deviceToken, fbBatch!.jobId, {
      batchId: fbBatch!.batchId,
      leaseId: fbBatch!.leaseId,
      event: 'CAPTURE_STARTING',
    });
    expect(startingRes.status).toBe(200);

    const fbSheet = renderSyntheticSheetPng({
      pageNumber: 1,
      totalPages: 1,
      source: 'FLATBED',
      paperSize: 'A4',
      dpi: 300,
      colorMode: 'GRAYSCALE',
      batchLabel: `FB-${runId}`,
    });
    const fbUpload = await helperUploadPage(
      origin,
      helper.deviceToken,
      fbBatch!,
      1,
      fbSheet,
      `e2e-fb-${runId}-p1`
    );
    expect(fbUpload.status).toBe(200);

    const fbProg = await helperReportProgress(origin, helper.deviceToken, fbBatch!.jobId, {
      batchId: fbBatch!.batchId,
      leaseId: fbBatch!.leaseId,
      event: 'PROGRESS',
      capturedCount: 1,
      expectedCount: 1,
    });
    expect(fbProg.status).toBe(200);
    await expect(page.getByTestId('scanner-capturing-status')).toContainText('جارٍ نقل الصفحات');

    const fbDone = await helperReportProgress(origin, helper.deviceToken, fbBatch!.jobId, {
      batchId: fbBatch!.batchId,
      leaseId: fbBatch!.leaseId,
      event: 'COMPLETED',
    });
    expect(fbDone.status).toBe(200);

    await expect(page.getByTestId('scanner-pages-workspace')).toBeVisible();
    await expect(page.getByTestId('scanner-page-count-counter')).toContainText('١');
    await page.getByTestId('scanner-doc-title-input').fill(`مسح مسطح بعيد remote-fb-${runId}`);
    await page.getByTestId('scanner-confirm-checkbox').check();
    await page.getByTestId('scanner-finalize-button').click();
    await expect(page.getByTestId('scanner-success-panel')).toBeVisible();

    const fbHref = await page.getByTestId('scanner-open-saved-document').getAttribute('href');
    const fbDocId = fbHref!.split('/').pop()!;
    const fbDoc = await prisma.document.findUnique({
      where: { id: fbDocId },
      include: { currentVersion: true },
    });
    expect(fbDoc?.matterId).toBe(matterA.id);
    expect(fbDoc?.currentVersion?.scanStatus).toBe('NOT_SCANNED_POLICY');
    const fbDl = await page.request.get(`/api/documents/${fbDocId}/content?disposition=attachment`);
    expect(fbDl.status()).toBe(200);
    const fbBuf = Buffer.from(await fbDl.body());
    expect(sha256Hex(fbBuf)).toBe(fbDoc?.currentVersion?.sha256);
    expect(inspectAssembledPdfStructure(fbBuf)).toMatchObject({ pageCount: 1, pageMarkers: [1] });

    // 5) The feeder can run out before its 35-sheet limit. Only a manual count implies a shortfall.
    await page.getByTestId('scanner-new-scan-button').click();
    await page.getByTestId('scanner-source-select').selectOption('ADF');
    await expect(page.getByRole('radio', { name: 'مسح كل الأوراق المتاحة' })).toBeChecked();
    await page.getByTestId('scanner-start-capture-button').click();
    await expect(page.getByTestId('scanner-capturing-status')).toContainText(
      'بانتظار استلام كمبيوتر المكتب'
    );

    const interrupted = await helperClaimBatch(origin, helper.deviceToken);
    expect(interrupted).toMatchObject({ source: 'ADF', maxPages: 35, startMode: 'OWNER_REQUEST' });
    const failure = await helperReportProgress(origin, helper.deviceToken, interrupted!.jobId, {
      batchId: interrupted!.batchId,
      leaseId: interrupted!.leaseId,
      event: 'FAILED',
      faultCode: 'CANCELLED',
      messageAr: 'تم إلغاء المسح',
    });
    expect(failure.status).toBe(200);
    await expect(page.getByTestId('scanner-error-banner')).toContainText('تم إلغاء المسح');
    await expect(page.getByTestId('scanner-retry-button')).toBeVisible();

    async function transferBatch(batch: ClaimedBatch, pageNumbers: number[], progressText: string) {
      const report = async (event: RemoteHelperProgressEvent, capturedCount?: number) => {
        const result = await helperReportProgress(origin, helper.deviceToken, batch.jobId, {
          batchId: batch.batchId,
          leaseId: batch.leaseId,
          event,
          capturedCount,
          expectedCount: batch.maxPages,
        });
        expect(result.status, event).toBe(200);
      };
      await report('CAPTURE_STARTING');
      for (const [index, pageNumber] of pageNumbers.entries()) {
        const seq = index + 1;
        const sheet = renderSyntheticSheetPng({
          pageNumber,
          totalPages: 5,
          source: 'ADF',
          paperSize: 'A4',
          dpi: 300,
          colorMode: 'GRAYSCALE',
          batchLabel: `ADF-${runId}`,
        });
        const upload = await helperUploadPage(
          origin, helper.deviceToken, batch, seq, sheet, `e2e-adf-${runId}-p${pageNumber}`
        );
        expect(upload.status).toBe(200);
        await report('PROGRESS', seq);
      }
      await expect(page.getByTestId('scanner-capturing-status')).toContainText(progressText);
      await report('COMPLETED');
    }

    await page.getByTestId('scanner-retry-button').click();
    await expect(page.getByTestId('scanner-capturing-status')).toContainText(
      'بانتظار استلام كمبيوتر المكتب'
    );
    const adfBatch = await helperClaimBatch(origin, helper.deviceToken);
    expect(adfBatch).toMatchObject({ source: 'ADF', maxPages: 35 });
    await transferBatch(adfBatch!, [1, 2, 3], 'تم استلام ٣');
    const cards = page.getByTestId(/^scanner-page-card-/);
    const shortfall = page.getByTestId('scanner-shortfall-alert');
    await expect(cards).toHaveCount(3);
    await expect(shortfall).toHaveCount(0);
    const review = page.getByTestId('scanner-confirm-checkbox');
    const save = page.getByTestId('scanner-finalize-button');
    const adfTitle = `حافظة بعيدة remote-adf-${runId}`;
    await page.getByTestId('scanner-doc-title-input').fill(adfTitle);
    await review.check();
    await expect(save).toBeEnabled();

    // Two more sheets arrive for a request of five. The total is five, but this batch is short.
    expect((await helperHeartbeat(origin, helper.deviceToken, true, true)).status).toBe(200);
    await page.getByRole('radio', { name: 'تحديد عدد الأوراق' }).check();
    await page.getByRole('textbox', { name: 'عدد الأوراق في الدفعة' }).fill('٥');
    await page.getByRole('button', { name: 'إضافة صفحات أخرى' }).click();
    await expect(page.getByTestId('scanner-capturing-status')).toContainText(
      'بانتظار استلام كمبيوتر المكتب'
    );
    const appended = await helperClaimBatch(origin, helper.deviceToken);
    expect(appended).toMatchObject({ jobId: adfBatch!.jobId, source: 'ADF', maxPages: 5 });
    await transferBatch(appended!, [4, 5], '٢ من ٥');
    await expect(cards).toHaveCount(5);
    await expect(shortfall).toBeVisible();
    await expect(shortfall).toContainText('استلمنا ٢ من ٥');
    await expect(review).toHaveAccessibleDescription(/استلمنا ٢ من ٥/);
    await expect(review).not.toBeChecked();
    await expect(save).toBeDisabled();

    const firstCard = cards.first();
    const firstPageId = (await firstCard.getAttribute('data-testid'))!.replace('scanner-page-card-', '');
    await page.getByTestId(`scanner-page-rotate-${firstPageId}`).click();
    await expect(firstCard).toContainText('90°');

    await page.getByRole('button', { name: 'نقل الورقة رقم 4 للأمام' }).click();
    await expect(cards.nth(2)).toHaveAttribute('data-page-number', '4');
    await expect(shortfall).toBeVisible();
    await review.check();
    await save.click();
    await expect(page.getByTestId('scanner-success-panel')).toBeVisible();

    const adfHref = await page.getByTestId('scanner-open-saved-document').getAttribute('href');
    const adfDocId = adfHref!.split('/').pop()!;
    const adfDoc = await prisma.document.findUnique({
      where: { id: adfDocId },
      include: { currentVersion: true },
    });
    expect(adfDoc?.matterId).toBe(matterA.id);
    expect(await prisma.document.count({ where: { matterId: matterA.id, title: adfTitle } })).toBe(1);
    const adfDl = await page.request.get(`/api/documents/${adfDocId}/content?disposition=attachment`);
    expect(adfDl.status()).toBe(200);
    const adfBuf = Buffer.from(await adfDl.body());
    expect(sha256Hex(adfBuf)).toBe(adfDoc?.currentVersion?.sha256);
    const adfStruct = inspectAssembledPdfStructure(adfBuf);
    expect(adfStruct.pageCount).toBe(5);
    expect(adfStruct.pageMarkers).toEqual([1, 2, 4, 3, 5]);
    expect(adfStruct.rotations[0]).toBe(90);

    // 6) Cancel mid-flight stops subsequent upload from helper cleanly
    await page.getByTestId('scanner-new-scan-button').click();
    await expect(shortfall).toHaveCount(0);
    await page.getByTestId('scanner-source-select').selectOption('FLATBED');
    await page.getByTestId('scanner-start-capture-button').click();
    await expect(page.getByTestId('scanner-capturing-status')).toContainText(
      'بانتظار استلام كمبيوتر المكتب'
    );
    const cancelBatch = await helperClaimBatch(origin, helper.deviceToken);
    expect(cancelBatch).not.toBeNull();
    const cancelStart = await helperReportProgress(origin, helper.deviceToken, cancelBatch!.jobId, {
      batchId: cancelBatch!.batchId,
      leaseId: cancelBatch!.leaseId,
      event: 'CAPTURE_STARTING',
    });
    expect(cancelStart.status).toBe(200);
    await page.getByTestId('scanner-cancel-job-button').click();
    await expect(page.getByTestId('scanner-capturing-status')).toContainText('تم إلغاء جلسة المسح');
    const lateUpload = await helperUploadPage(
      origin,
      helper.deviceToken,
      cancelBatch!,
      1,
      fbSheet,
      `e2e-late-${runId}`
    );
    expect([404, 409]).toContain(lateUpload.status);

    await expect(page.getByTestId('scanner-open-saved-document')).toHaveCount(0);
    expect(await prisma.document.count({ where: { matterId: matterB.id } })).toBe(0);

    // Cleanly unpair
    await unpairIfActive(page);
    await expect(page.getByTestId('scanner-remote-helper-status')).toContainText(
      'لا يوجد كمبيوتر مقترن'
    );

    // Reopen saved document UI and confirm explicit unscanned-by-policy Arabic badge
    await page.goto(`/documents/${fbDocId}`);
    await expectShellReady(page);
    await expect(page.getByTestId('detail-scan-status-badge')).toContainText(
      UNSCANNED_POLICY_NOTICE_AR
    );
  });

  test('renders remote helper pairing and offline states cleanly across 320/390/768/1440px and 200% zoom with zero storage leaks @responsive @a11y @remote-helper', async ({
    page,
    baseURL,
  }, testInfo) => {
    const origin = new URL(baseURL ?? 'http://127.0.0.1:3334').origin;
    await signInWithTotp(page, owner);
    await assertRemoteModeFromApi(page.request);
    await openMatterScanner(page, matterA.id);

    const helper = await pairRemoteHelperViaUi(page, origin, `Office Laptop ${runId}`);
    const panel = page.getByTestId('scanner-capture-panel');
    await nextPaint(page);

    await expectNoPageOverflow(page);
    await expectNoElementOverflow(panel);

    await expectTouchTarget(page.getByTestId('scanner-refresh-status-button'));
    await expectTouchTarget(page.getByTestId('scanner-unpair-button'));
    await expectTouchTarget(page.getByTestId('scanner-start-capture-button'));

    await expect(page.getByTestId('scanner-device-model').locator('bdi[dir="ltr"]')).toBeVisible();
    await expect(panel.locator('bdi[dir="ltr"]', { hasText: matterA.fileCode }).first()).toBeVisible();

    await page.getByTestId('scanner-refresh-status-button').focus();
    await page.keyboard.press('Tab');
    await expectVisibleFocus(page, page.locator(':focus'));

    const projectShotMap: Record<string, string> = {
      'desktop-1440': 'remote-helper-desktop-1440.png',
      'tablet-768': 'remote-helper-tablet-768.png',
      'mobile-390': 'remote-helper-mobile-390.png',
    };
    const shotName = projectShotMap[testInfo.project.name];
    if (shotName) {
      await page.screenshot({ path: path.join(SCREENSHOT_DIR, shotName), fullPage: true });
    }

    if (testInfo.project.name === 'desktop-1440') {
      await page.setViewportSize({ width: 320, height: 568 });
      await nextPaint(page);
      await expectNoPageOverflow(page);
      await expectNoElementOverflow(panel);
      await page.screenshot({
        path: path.join(SCREENSHOT_DIR, 'remote-helper-narrow-320.png'),
        fullPage: true,
      });

      await page.setViewportSize({ width: 1440, height: 900 });
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '200%';
      });
      await nextPaint(page);
      await expectNoPageOverflow(page);
      await expectNoElementOverflow(panel);
      await page.screenshot({
        path: path.join(SCREENSHOT_DIR, 'remote-helper-zoom-200.png'),
        fullPage: true,
      });
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '';
      });
      await nextPaint(page);
    }

    const cookies = await page.context().cookies();
    const sessionCookies = expectSessionCookiesHardened(await snapshotCookies(page));
    const snapshot = await snapshotStorage(page);
    const needles = [
      ...sensitiveNeedles(
        owner,
        cookies.filter((c) => sessionCookies.some((sc) => sc.name === c.name))
      ),
      { label: 'remote pairing code', value: helper.pairingCode },
      { label: 'remote confirmation code', value: helper.confirmationCode },
      { label: 'remote device token', value: helper.deviceToken },
      { label: 'matter A fileCode', value: matterA.fileCode },
      { label: 'matter A title', value: matterA.title },
      { label: 'matter B fileCode', value: matterB.fileCode },
    ];
    expectNoSensitiveValues(snapshot, needles);

    await unpairIfActive(page);
  });
});
