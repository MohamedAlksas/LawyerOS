import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getAuth, getPrismaClient } from '@/lib/auth';
import { getEnv } from '@/lib/env';
import { IdempotencyConcurrentConflictError } from '@/lib/idempotency';
import { addProceeding, openMatter } from '@/modules/matters/matter-service';
import {
  DocumentScanPolicyUnavailableError,
  beginUpload,
  finalizeUpload,
  uploadAttemptBytes,
  type DocumentDTO,
} from '@/modules/documents';
import {
  readScannerJobRecord,
  resolveScannerAssembledPdfPath,
  resolveScannerPageFilePath,
  resolveScannerStagingDirs,
  sweepExpiredScannerStaging,
  writeScannerJobRecord,
} from '@/modules/documents/scanner-storage';
import {
  captureScanBatch,
  createScanJob,
  finalizeScanJob,
  getScanJob,
  mutateScanJobPages,
  pairScannerDevice,
  recoverScannerJobsAfterRestart,
} from '@/modules/documents/scanner-service';
import {
  ScannerDisabledError,
  type FinalizeScanJobResultDTO,
  type ScannerJobDTO,
  type ScannerPairingDTO,
  type ScannerStatusDTO,
} from '@/modules/documents/scanner-types';
import { inspectAssembledPdfStructure, resolveScannerRuntimePolicy } from '@/modules/scanner';
import { GET as getStatusRoute } from '@/app/api/documents/scanner/status/route';
import { POST as postPairingRoute } from '@/app/api/documents/scanner/pairing/route';
import { DELETE as deletePairingRoute } from '@/app/api/documents/scanner/pairing/[pairingId]/route';
import { POST as postJobsRoute } from '@/app/api/documents/scanner/jobs/route';
import {
  DELETE as deleteJobRoute,
  GET as getJobRoute,
} from '@/app/api/documents/scanner/jobs/[jobId]/route';
import { POST as postCaptureRoute } from '@/app/api/documents/scanner/jobs/[jobId]/capture/route';
import { PATCH as patchPagesRoute } from '@/app/api/documents/scanner/jobs/[jobId]/pages/route';
import {
  DELETE as deletePreviewRoute,
  GET as getPreviewRoute,
  HEAD as headPreviewRoute,
  OPTIONS as optionsPreviewRoute,
  PATCH as patchPreviewRoute,
  POST as postPreviewRoute,
  PUT as putPreviewRoute,
} from '@/app/api/documents/scanner/jobs/[jobId]/pages/[pageId]/preview/route';
import { POST as postFinalizeRoute } from '@/app/api/documents/scanner/jobs/[jobId]/finalize/route';
import { GET as getDocumentContentRoute } from '@/app/api/documents/[id]/content/route';
import {
  cleanupPartyFixtures,
  createSyntheticActor,
  createSyntheticMaintainer,
  setupTestEncryptionKeys,
} from '../helpers/party-test-helper';
import { cleanupMatterFixtures, cleanupReferenceFixtures } from '../helpers/matter-test-helper';
import { deleteAuditEventsForTest } from '../helpers/test-db';
import { buildSyntheticPdf } from '../helpers/synthetic-files';

function signSessionTokenCookie(token: string, secret: string): string {
  const sig = crypto.createHmac('sha256', secret).update(token).digest('base64');
  return `better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`;
}

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

describe('T20 Integration: Scanner API routes, service lifecycle, recovery & isolation (PG)', () => {
  const prisma = getPrismaClient();
  const runSuffix = crypto.randomUUID().slice(0, 8);

  const owner = createSyntheticActor({
    id: `t20-owner-${runSuffix}`,
    name: 'الأستاذ طارق المحامي اختبار T20',
    email: `t20.owner.${runSuffix}@lawoffice.test`,
    sessionId: `t20-sess-owner-${runSuffix}`,
  });
  const owner2 = createSyntheticActor({
    id: `t20-owner2-${runSuffix}`,
    name: 'محامٍ آخر اختبار T20',
    email: `t20.owner2.${runSuffix}@lawoffice.test`,
    sessionId: `t20-sess-owner2-${runSuffix}`,
  });
  const maintainer = createSyntheticMaintainer({
    id: `t20-maint-${runSuffix}`,
    email: `t20.maint.${runSuffix}@lawoffice.test`,
    sessionId: `t20-sess-maint-${runSuffix}`,
  });

  let storageRoot: string;
  let prevStorageRootEnv: string | undefined;
  let prevScannerModeEnv: string | undefined;
  let prevScanPolicyEnv: string | undefined;
  let trustedOrigin: string;
  let trustedHost: string;

  let ownerCookie: string;
  let owner2Cookie: string;
  let revokedCookie: string;
  let maintainerCookie: string;

  let courtId: string;
  let partyId: string;
  let matterAId: string;
  let proceedingA1Id: string;
  let matterBId: string;
  let proceedingB1Id: string;

  const createdUserIds: string[] = [];
  const createdCourtIds: string[] = [];
  const createdPartyIds: string[] = [];
  const createdMatterIds: string[] = [];
  const createdDocumentIds: string[] = [];
  const createdAttemptIds: string[] = [];

  function makeReq(
    urlPath: string,
    init: {
      method?: string;
      cookie?: string | null;
      origin?: string | null;
      host?: string | null;
      secFetchSite?: string | null;
      body?: unknown;
      contentType?: string | null;
    } = {}
  ): NextRequest {
    const method = init.method ?? 'GET';
    const headers = new Headers();
    headers.set('host', init.host === undefined ? trustedHost : (init.host ?? ''));
    if (init.host === null) headers.delete('host');
    if (init.cookie !== null && init.cookie !== undefined) {
      headers.set('cookie', init.cookie);
    }
    if (init.origin === undefined) {
      if (method !== 'GET' && method !== 'HEAD') {
        headers.set('origin', trustedOrigin);
      }
    } else if (init.origin !== null) {
      headers.set('origin', init.origin);
    }
    if (init.secFetchSite !== undefined && init.secFetchSite !== null) {
      headers.set('sec-fetch-site', init.secFetchSite);
    }
    let bodyStr: string | undefined;
    if (init.body !== undefined) {
      headers.set('content-type', init.contentType ?? 'application/json');
      bodyStr = JSON.stringify(init.body);
    } else if (init.contentType) {
      headers.set('content-type', init.contentType);
    }
    return new NextRequest(`${trustedOrigin}${urlPath}`, {
      method,
      headers,
      body: bodyStr,
    });
  }

  async function pairOwnerViaRoute(pairingCode = `PAIR-${runSuffix}`): Promise<ScannerPairingDTO> {
    const statusRes = await getStatusRoute(makeReq('/api/documents/scanner/status', { cookie: ownerCookie }));
    expect(statusRes.status).toBe(200);
    const statusBody = (await statusRes.json()) as { success: true; data: ScannerStatusDTO };
    const pairRes = await postPairingRoute(
      makeReq('/api/documents/scanner/pairing', {
        method: 'POST',
        cookie: ownerCookie,
        body: { deviceId: statusBody.data.device.deviceId, pairingCode },
      })
    );
    expect(pairRes.status).toBe(201);
    const pairBody = (await pairRes.json()) as { success: true; data: ScannerPairingDTO };
    return pairBody.data;
  }

  async function createJobViaRoute(
    pairingId: string,
    opts?: {
      matterId?: string;
      proceedingId?: string | null;
      source?: 'FLATBED' | 'ADF';
      colorMode?: 'COLOR' | 'GRAYSCALE' | 'MONOCHROME';
      dpi?: number;
      paperSize?: 'A4' | 'LETTER' | 'LEGAL';
    }
  ): Promise<ScannerJobDTO> {
    const res = await postJobsRoute(
      makeReq('/api/documents/scanner/jobs', {
        method: 'POST',
        cookie: ownerCookie,
        body: {
          pairingId,
          matterId: opts?.matterId ?? matterAId,
          proceedingId: opts?.proceedingId ?? null,
          source: opts?.source ?? 'ADF',
          colorMode: opts?.colorMode ?? 'GRAYSCALE',
          dpi: opts?.dpi ?? 300,
          paperSize: opts?.paperSize ?? 'A4',
          duplex: false,
        },
      })
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as { success: true; data: ScannerJobDTO };
    return body.data;
  }

  beforeAll(async () => {
    setupTestEncryptionKeys();
    storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), `lawoffice-t20-int-${runSuffix}-`));
    prevStorageRootEnv = process.env.DOCUMENTS_STORAGE_ROOT;
    prevScannerModeEnv = process.env.SCANNER_ADAPTER_MODE;
    prevScanPolicyEnv = process.env.DOCUMENT_SCAN_POLICY_MODE;

    process.env.DOCUMENTS_STORAGE_ROOT = storageRoot;
    process.env.SCANNER_ADAPTER_MODE = 'simulator';
    process.env.DOCUMENT_SCAN_POLICY_MODE = 'INITIAL_DEFERRED';

    getAuth();
    const env = getEnv();
    trustedOrigin = new URL(env.BETTER_AUTH_URL).origin;
    trustedHost = new URL(trustedOrigin).host;

    await prisma.user.createMany({
      data: [
        {
          id: owner.id, name: owner.name, email: owner.email, emailVerified: true,
          role: 'OWNER', twoFactorEnabled: true, credentialVersion: 1,
        },
        {
          id: owner2.id, name: owner2.name, email: owner2.email, emailVerified: true,
          role: 'OWNER', twoFactorEnabled: true, credentialVersion: 1,
        },
        {
          id: maintainer.id, name: maintainer.name, email: maintainer.email, emailVerified: true,
          role: 'MAINTAINER', twoFactorEnabled: false, credentialVersion: 1,
        },
      ],
    });
    createdUserIds.push(owner.id, owner2.id, maintainer.id);

    await prisma.twoFactor.createMany({
      data: [
        { id: crypto.randomUUID(), userId: owner.id, secret: 'SYNTH_T20_TOTP_1', backupCodes: '[]', verified: true },
        { id: crypto.randomUUID(), userId: owner2.id, secret: 'SYNTH_T20_TOTP_2', backupCodes: '[]', verified: true },
      ],
    });

    const ownerToken = crypto.randomBytes(24).toString('hex');
    const owner2Token = crypto.randomBytes(24).toString('hex');
    const revokedToken = crypto.randomBytes(24).toString('hex');
    const maintToken = crypto.randomBytes(24).toString('hex');
    const revokedSessId = crypto.randomUUID();
    const futureExp = new Date(Date.now() + 6 * 60 * 60 * 1000);

    await prisma.session.createMany({
      data: [
        { id: owner.sessionId, userId: owner.id, token: ownerToken, expiresAt: futureExp, credentialVersion: 1 },
        { id: owner2.sessionId, userId: owner2.id, token: owner2Token, expiresAt: futureExp, credentialVersion: 1 },
        { id: revokedSessId, userId: owner.id, token: revokedToken, expiresAt: futureExp, credentialVersion: 1 },
        { id: maintainer.sessionId, userId: maintainer.id, token: maintToken, expiresAt: futureExp, credentialVersion: 1 },
      ],
    });
    await prisma.session.delete({ where: { id: revokedSessId } });

    ownerCookie = signSessionTokenCookie(ownerToken, env.BETTER_AUTH_SECRET);
    owner2Cookie = signSessionTokenCookie(owner2Token, env.BETTER_AUTH_SECRET);
    revokedCookie = signSessionTokenCookie(revokedToken, env.BETTER_AUTH_SECRET);
    maintainerCookie = signSessionTokenCookie(maintToken, env.BETTER_AUTH_SECRET);

    const ts = Date.now();
    const court = await prisma.court.create({
      data: {
        name: `محكمة اختبار الماسح الضوئي T20 ${ts}`,
        code: `T20-${ts.toString().slice(-4)}`,
        isActive: true,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    courtId = court.id;
    createdCourtIds.push(courtId);

    const party = await prisma.party.create({
      data: {
        kind: 'PERSON',
        name: `موكل اختبار المسح T20 ${ts}`,
        nameNormalized: `موكل اختبار المسح T20 ${ts}`,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    partyId = party.id;
    createdPartyIds.push(partyId);

    const mA = await openMatter(owner, {
      title: `ملف أ اختبار المسح الضوئي T20 ${ts}`,
      kind: 'LITIGATION',
      initialClientId: partyId,
      idempotencyKey: crypto.randomUUID(),
    });
    matterAId = mA.matter.id;
    createdMatterIds.push(matterAId);

    const pA1 = await addProceeding(owner, {
      matterId: matterAId,
      courtId,
      instance: 'FIRST_INSTANCE',
      numberText: '2001',
      yearLabel: '2026',
      registerType: 'مدني كلي',
      idempotencyKey: crypto.randomUUID(),
    });
    proceedingA1Id = pA1.id;

    const mB = await openMatter(owner, {
      title: `ملف ب اختبار المسح الضوئي T20 ${ts}`,
      kind: 'LITIGATION',
      initialClientId: partyId,
      idempotencyKey: crypto.randomUUID(),
    });
    matterBId = mB.matter.id;
    createdMatterIds.push(matterBId);

    const pB1 = await addProceeding(owner, {
      matterId: matterBId,
      courtId,
      instance: 'FIRST_INSTANCE',
      numberText: '2002',
      yearLabel: '2026',
      registerType: 'تجاري',
      idempotencyKey: crypto.randomUUID(),
    });
    proceedingB1Id = pB1.id;
  });

  afterAll(async () => {
    if (prevStorageRootEnv === undefined) delete process.env.DOCUMENTS_STORAGE_ROOT;
    else process.env.DOCUMENTS_STORAGE_ROOT = prevStorageRootEnv;
    if (prevScannerModeEnv === undefined) delete process.env.SCANNER_ADAPTER_MODE;
    else process.env.SCANNER_ADAPTER_MODE = prevScannerModeEnv;
    if (prevScanPolicyEnv === undefined) delete process.env.DOCUMENT_SCAN_POLICY_MODE;
    else process.env.DOCUMENT_SCAN_POLICY_MODE = prevScanPolicyEnv;

    const actorIds = [owner.id, owner2.id, maintainer.id];
    const ownedDocs = await prisma.document.findMany({
      where: {
        OR: [
          ...(createdDocumentIds.length > 0 ? [{ id: { in: createdDocumentIds } }] : []),
          { createdById: { in: actorIds } },
        ],
      },
      select: { id: true },
    });
    const allDocIds = ownedDocs.map((d) => d.id);
    if (allDocIds.length > 0) {
      await prisma.backupFilePin.deleteMany({
        where: { documentVersion: { documentId: { in: allDocIds } } },
      });
    }
    await prisma.uploadAttempt.deleteMany({
      where: {
        OR: [
          ...(createdAttemptIds.length > 0 ? [{ id: { in: createdAttemptIds } }] : []),
          ...(allDocIds.length > 0 ? [{ documentId: { in: allDocIds } }] : []),
          { actorId: { in: actorIds } },
        ],
      },
    });
    if (allDocIds.length > 0) {
      await prisma.document.updateMany({
        where: { id: { in: allDocIds } },
        data: { currentVersionId: null },
      });
      await prisma.documentVersion.deleteMany({ where: { documentId: { in: allDocIds } } });
      await prisma.document.deleteMany({ where: { id: { in: allDocIds } } });
    }
    await deleteAuditEventsForTest(prisma, {
      OR: [
        { userId: { in: actorIds } },
        ...(allDocIds.length > 0 ? [{ entityType: 'Document', entityId: { in: allDocIds } }] : []),
      ],
    });
    await prisma.idempotencyRecord.deleteMany({ where: { actorId: { in: actorIds } } });
    await cleanupMatterFixtures(prisma, createdMatterIds);
    await cleanupPartyFixtures(prisma, createdPartyIds);
    await cleanupReferenceFixtures(prisma, { courtIds: createdCourtIds });
    if (createdUserIds.length > 0) {
      await prisma.session.deleteMany({ where: { userId: { in: createdUserIds } } });
      await prisma.twoFactor.deleteMany({ where: { userId: { in: createdUserIds } } });
      await prisma.user.deleteMany({ where: { id: { in: createdUserIds } } });
    }
    if (storageRoot && fs.existsSync(storageRoot)) {
      fs.rmSync(storageRoot, { recursive: true, force: true });
    }
  });
  it('completes 1-page flatbed PDF via HTTP routes with private preview headers, matching SHA-256 download, and zero temp leftovers', async () => {
    const pairing = await pairOwnerViaRoute();
    const job = await createJobViaRoute(pairing.pairingId, {
      matterId: matterAId,
      source: 'FLATBED',
      colorMode: 'COLOR',
      dpi: 300,
      paperSize: 'A4',
    });

    const capRes = await postCaptureRoute(
      makeReq(`/api/documents/scanner/jobs/${job.jobId}/capture`, {
        method: 'POST',
        cookie: ownerCookie,
        body: {
          expectedJobVersion: job.version,
          expectedMatterId: matterAId,
          expectedProceedingId: null,
          pageCount: 1,
        },
      }),
      { params: Promise.resolve({ jobId: job.jobId }) }
    );
    expect(capRes.status).toBe(200);
    expect(capRes.headers.get('access-control-allow-origin')).toBeNull();
    const captured = ((await capRes.json()) as { success: true; data: ScannerJobDTO }).data;
    expect(captured.pages).toHaveLength(1);
    const page1 = captured.pages[0]!;

    // Preview route headers + bytes + method hardening
    const prevRes = await getPreviewRoute(
      makeReq(`/api/documents/scanner/jobs/${job.jobId}/pages/${page1.id}/preview`, {
        cookie: ownerCookie,
      }),
      { params: Promise.resolve({ jobId: job.jobId, pageId: page1.id }) }
    );
    expect(prevRes.status).toBe(200);
    expect(prevRes.headers.get('cache-control')).toBe('private, no-store, max-age=0');
    expect(prevRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(prevRes.headers.get('x-frame-options')).toBe('DENY');
    expect(prevRes.headers.get('access-control-allow-origin')).toBeNull();
    const previewBytes = Buffer.from(await prevRes.arrayBuffer());
    expect(sha256Hex(previewBytes)).toBe(page1.sha256);

    for (const handler of [
      headPreviewRoute,
      postPreviewRoute,
      putPreviewRoute,
      patchPreviewRoute,
      deletePreviewRoute,
      optionsPreviewRoute,
    ]) {
      const mRes = await handler();
      expect(mRes.status).toBe(405);
      expect(mRes.headers.get('allow')).toBe('GET');
    }

    const finRes = await postFinalizeRoute(
      makeReq(`/api/documents/scanner/jobs/${job.jobId}/finalize`, {
        method: 'POST',
        cookie: ownerCookie,
        body: {
          expectedJobVersion: captured.version,
          expectedPageCount: 1,
          expectedMatterId: matterAId,
          expectedProceedingId: null,
          title: `مستند مسطح صفحة واحدة ${runSuffix}`,
          documentType: 'EVIDENCE',
          originalPresent: 'YES',
          sensitivity: 'CONFIDENTIAL',
          confirmed: true,
          confirmDuplicate: false,
          idempotencyKey: `flatbed-fin-${runSuffix}`,
        },
      }),
      { params: Promise.resolve({ jobId: job.jobId }) }
    );
    expect(finRes.status).toBe(200);
    const finData = ((await finRes.json()) as { success: true; data: FinalizeScanJobResultDTO }).data;
    createdDocumentIds.push(finData.document.id);
    expect(finData.document.matterId).toBe(matterAId);
    expect(finData.document.currentVersion?.uploadStatus).toBe('READY');
    expect(finData.document.currentVersion?.scanStatus).toBe('NOT_SCANNED_POLICY');
    expect(finData.job.state).toBe('FINALIZED');

    const dlRes = await getDocumentContentRoute(
      makeReq(`/api/documents/${finData.document.id}/content?disposition=attachment`, {
        cookie: ownerCookie,
      }),
      { params: Promise.resolve({ id: finData.document.id }) }
    );
    expect(dlRes.status).toBe(200);
    const dlBuf = Buffer.from(await dlRes.arrayBuffer());
    expect(sha256Hex(dlBuf)).toBe(finData.document.currentVersion?.sha256);
    expect(inspectAssembledPdfStructure(dlBuf)).toMatchObject({
      pageCount: 1,
      pageMarkers: [1],
      rotations: [0],
    });

    // Staging payload cleaned up; Matter B untouched
    const { stagingBase } = resolveScannerStagingDirs({ storageRoot });
    expect(fs.existsSync(path.join(stagingBase, 'jobs', job.jobId, 'pages'))).toBe(false);
    expect(await prisma.document.count({ where: { matterId: matterBId } })).toBe(0);
  });

  it('assembles a 20-page multi-batch ADF PDF (10+10) into Matter A + Proceeding A1 and preserves order [1..20]', async () => {
    const pairing = await pairOwnerViaRoute();
    const job = await createJobViaRoute(pairing.pairingId, {
      matterId: matterAId,
      proceedingId: proceedingA1Id,
      source: 'ADF',
      colorMode: 'GRAYSCALE',
      dpi: 300,
      paperSize: 'A4',
    });

    const b1Res = await postCaptureRoute(
      makeReq(`/api/documents/scanner/jobs/${job.jobId}/capture`, {
        method: 'POST',
        cookie: ownerCookie,
        body: {
          expectedJobVersion: job.version,
          expectedMatterId: matterAId,
          expectedProceedingId: proceedingA1Id,
          pageCount: 10,
        },
      }),
      { params: Promise.resolve({ jobId: job.jobId }) }
    );
    expect(b1Res.status).toBe(200);
    const b1Job = ((await b1Res.json()) as { success: true; data: ScannerJobDTO }).data;
    expect(b1Job.pages).toHaveLength(10);

    const b2Res = await postCaptureRoute(
      makeReq(`/api/documents/scanner/jobs/${job.jobId}/capture`, {
        method: 'POST',
        cookie: ownerCookie,
        body: {
          expectedJobVersion: b1Job.version,
          expectedMatterId: matterAId,
          expectedProceedingId: proceedingA1Id,
          pageCount: 10,
        },
      }),
      { params: Promise.resolve({ jobId: job.jobId }) }
    );
    expect(b2Res.status).toBe(200);
    const b2Job = ((await b2Res.json()) as { success: true; data: ScannerJobDTO }).data;
    expect(b2Job.pages).toHaveLength(20);
    expect(b2Job.pages.map((p) => p.pageNumber)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));

    const finRes = await postFinalizeRoute(
      makeReq(`/api/documents/scanner/jobs/${job.jobId}/finalize`, {
        method: 'POST',
        cookie: ownerCookie,
        body: {
          expectedJobVersion: b2Job.version,
          expectedPageCount: 20,
          expectedMatterId: matterAId,
          expectedProceedingId: proceedingA1Id,
          title: `حافظة 20 ورقة ${runSuffix}`,
          documentType: 'EVIDENCE',
          confirmed: true,
          idempotencyKey: `adf20-fin-${runSuffix}`,
        },
      }),
      { params: Promise.resolve({ jobId: job.jobId }) }
    );
    expect(finRes.status).toBe(200);
    const fin = ((await finRes.json()) as { success: true; data: FinalizeScanJobResultDTO }).data;
    createdDocumentIds.push(fin.document.id);
    expect(fin.document.matterId).toBe(matterAId);
    expect(fin.document.proceedingId).toBe(proceedingA1Id);
    expect(fin.document.currentVersion?.uploadStatus).toBe('READY');
    expect(fin.document.currentVersion?.scanStatus).toBe('NOT_SCANNED_POLICY');

    const dlRes = await getDocumentContentRoute(
      makeReq(`/api/documents/${fin.document.id}/content?disposition=attachment`, {
        cookie: ownerCookie,
      }),
      { params: Promise.resolve({ id: fin.document.id }) }
    );
    expect(dlRes.status).toBe(200);
    const dlBuf = Buffer.from(await dlRes.arrayBuffer());
    expect(sha256Hex(dlBuf)).toBe(fin.document.currentVersion?.sha256);
    expect(inspectAssembledPdfStructure(dlBuf)).toMatchObject({
      pageCount: 20,
      pageMarkers: Array.from({ length: 20 }, (_, i) => i + 1),
    });
    expect(await prisma.document.count({ where: { matterId: matterBId } })).toBe(0);
  });

  it('applies rotate, reorder, delete, and rescan (removing old page file) faithfully into the final PDF', async () => {
    const pairing = await pairOwnerViaRoute();
    let job = await createJobViaRoute(pairing.pairingId, { matterId: matterAId, source: 'ADF' });

    const capRes = await postCaptureRoute(
      makeReq(`/api/documents/scanner/jobs/${job.jobId}/capture`, {
        method: 'POST',
        cookie: ownerCookie,
        body: { expectedJobVersion: job.version, expectedMatterId: matterAId, expectedProceedingId: null, pageCount: 4 },
      }),
      { params: Promise.resolve({ jobId: job.jobId }) }
    );
    job = ((await capRes.json()) as { success: true; data: ScannerJobDTO }).data;
    const [p1, p2, p3, p4] = job.pages;
    expect(p1 && p2 && p3 && p4).toBeTruthy();

    // Rotate p1 -> 90, p2 -> 180, p3 -> 270
    for (const [page, deg] of [[p1!, 90], [p2!, 180], [p3!, 270]] as const) {
      const rRes = await patchPagesRoute(
        makeReq(`/api/documents/scanner/jobs/${job.jobId}/pages`, {
          method: 'PATCH',
          cookie: ownerCookie,
          body: {
            action: 'ROTATE',
            expectedJobVersion: job.version,
            expectedPageCount: job.pages.length,
            expectedMatterId: matterAId,
            expectedProceedingId: null,
            pageId: page.id,
            deltaDegrees: deg,
          },
        }),
        { params: Promise.resolve({ jobId: job.jobId }) }
      );
      expect(rRes.status).toBe(200);
      job = ((await rRes.json()) as { success: true; data: ScannerJobDTO }).data;
    }

    // Delete p4
    const delRes = await patchPagesRoute(
      makeReq(`/api/documents/scanner/jobs/${job.jobId}/pages`, {
        method: 'PATCH',
        cookie: ownerCookie,
        body: {
          action: 'DELETE',
          expectedJobVersion: job.version,
          expectedPageCount: job.pages.length,
          expectedMatterId: matterAId,
          expectedProceedingId: null,
          pageId: p4!.id,
        },
      }),
      { params: Promise.resolve({ jobId: job.jobId }) }
    );
    expect(delRes.status).toBe(200);
    job = ((await delRes.json()) as { success: true; data: ScannerJobDTO }).data;
    expect(job.pages).toHaveLength(3);

    // Reorder -> [p3, p1, p2]
    const reRes = await patchPagesRoute(
      makeReq(`/api/documents/scanner/jobs/${job.jobId}/pages`, {
        method: 'PATCH',
        cookie: ownerCookie,
        body: {
          action: 'REORDER',
          expectedJobVersion: job.version,
          expectedPageCount: 3,
          expectedMatterId: matterAId,
          expectedProceedingId: null,
          pageIds: [p3!.id, p1!.id, p2!.id],
        },
      }),
      { params: Promise.resolve({ jobId: job.jobId }) }
    );
    expect(reRes.status).toBe(200);
    job = ((await reRes.json()) as { success: true; data: ScannerJobDTO }).data;

    // Rescan p2 -> fresh pageId, old file deleted, rotation reset to 0
    const oldP2Path = resolveScannerPageFilePath(job.jobId, p2!.id, 'png', { storageRoot });
    expect(fs.existsSync(oldP2Path)).toBe(true);
    const rescanRes = await patchPagesRoute(
      makeReq(`/api/documents/scanner/jobs/${job.jobId}/pages`, {
        method: 'PATCH',
        cookie: ownerCookie,
        body: {
          action: 'RESCAN',
          expectedJobVersion: job.version,
          expectedPageCount: 3,
          expectedMatterId: matterAId,
          expectedProceedingId: null,
          pageId: p2!.id,
        },
      }),
      { params: Promise.resolve({ jobId: job.jobId }) }
    );
    expect(rescanRes.status).toBe(200);
    job = ((await rescanRes.json()) as { success: true; data: ScannerJobDTO }).data;
    const newP2 = job.pages[2]!;
    expect(newP2.id).not.toBe(p2!.id);
    expect(newP2.pageNumber).toBe(2);
    expect(newP2.rotation).toBe(0);
    expect(fs.existsSync(oldP2Path)).toBe(false);

    const oldPrev = await getPreviewRoute(
      makeReq(`/api/documents/scanner/jobs/${job.jobId}/pages/${p2!.id}/preview`, { cookie: ownerCookie }),
      { params: Promise.resolve({ jobId: job.jobId, pageId: p2!.id }) }
    );
    expect(oldPrev.status).toBe(404);

    const finRes = await postFinalizeRoute(
      makeReq(`/api/documents/scanner/jobs/${job.jobId}/finalize`, {
        method: 'POST',
        cookie: ownerCookie,
        body: {
          expectedJobVersion: job.version,
          expectedPageCount: 3,
          expectedMatterId: matterAId,
          expectedProceedingId: null,
          title: `مستند معدّل الصفحات ${runSuffix}`,
          documentType: 'EVIDENCE',
          confirmed: true,
          idempotencyKey: `mutate-fin-${runSuffix}`,
        },
      }),
      { params: Promise.resolve({ jobId: job.jobId }) }
    );
    expect(finRes.status).toBe(200);
    const fin = ((await finRes.json()) as { success: true; data: FinalizeScanJobResultDTO }).data;
    createdDocumentIds.push(fin.document.id);

    const dlRes = await getDocumentContentRoute(
      makeReq(`/api/documents/${fin.document.id}/content?disposition=attachment`, { cookie: ownerCookie }),
      { params: Promise.resolve({ id: fin.document.id }) }
    );
    const pdfBuf = Buffer.from(await dlRes.arrayBuffer());
    expect(inspectAssembledPdfStructure(pdfBuf)).toMatchObject({
      pageCount: 3,
      pageMarkers: [3, 1, 2],
      rotations: [270, 90, 0],
    });
  });

  it('keeps normal T11 upload working cleanly alongside scanner capture', async () => {
    const pdf = buildSyntheticPdf(`T20-COEXIST-${runSuffix}`);
    const attempt = await beginUpload(owner, {
      matterId: matterAId,
      title: `رفع عادي بجانب الماسح ${runSuffix}`,
      documentType: 'PLEADING',
      originalFilename: `normal-${runSuffix}.pdf`,
      declaredMime: 'application/pdf',
      expectedSizeBytes: pdf.byteLength,
      idempotencyKey: `coexist-b-${runSuffix}`,
    });
    createdAttemptIds.push(attempt.id);
    await uploadAttemptBytes(owner, attempt.id, pdf);
    const doc = await finalizeUpload(owner, {
      attemptId: attempt.id,
      idempotencyKey: `coexist-f-${runSuffix}`,
    });
    createdDocumentIds.push(doc.id);
    expect(doc.currentVersion?.uploadStatus).toBe('READY');
    expect(doc.currentVersion?.scanStatus).toBe('NOT_SCANNED_POLICY');
  });

  it('records MISSING_PAGE_DROP warning with gap preserved and isolates cancel cleanup from sibling jobs', async () => {
    const pairing = await pairOwnerViaRoute();
    const jobA = await createJobViaRoute(pairing.pairingId, { matterId: matterAId, source: 'ADF' });
    const jobB = await createJobViaRoute(pairing.pairingId, { matterId: matterAId, source: 'ADF' });

    const dropRes = await postCaptureRoute(
      makeReq(`/api/documents/scanner/jobs/${jobA.jobId}/capture`, {
        method: 'POST',
        cookie: ownerCookie,
        body: {
          expectedJobVersion: jobA.version,
          expectedMatterId: matterAId,
          expectedProceedingId: null,
          pageCount: 3,
          simulatedFault: 'MISSING_PAGE_DROP',
        },
      }),
      { params: Promise.resolve({ jobId: jobA.jobId }) }
    );
    expect(dropRes.status).toBe(200);
    const dropJob = ((await dropRes.json()) as { success: true; data: ScannerJobDTO }).data;
    expect(dropJob.pages.map((p) => p.pageNumber)).toEqual([1, 3]);
    expect(dropJob.pages.map((p) => p.orderIndex)).toEqual([0, 1]);
    expect(dropJob.warnings[0]).toMatchObject({
      code: 'MISSING_PAGE_DROP',
      missingPageNumbers: [2],
    });

    const bCapRes = await postCaptureRoute(
      makeReq(`/api/documents/scanner/jobs/${jobB.jobId}/capture`, {
        method: 'POST',
        cookie: ownerCookie,
        body: {
          expectedJobVersion: jobB.version,
          expectedMatterId: matterAId,
          expectedProceedingId: null,
          pageCount: 1,
        },
      }),
      { params: Promise.resolve({ jobId: jobB.jobId }) }
    );
    expect(bCapRes.status).toBe(200);
    const bJob = ((await bCapRes.json()) as { success: true; data: ScannerJobDTO }).data;
    const bPagePath = resolveScannerPageFilePath(jobB.jobId, bJob.pages[0]!.id, 'png', { storageRoot });
    expect(fs.existsSync(bPagePath)).toBe(true);

    // Cancel jobA: removes ONLY jobA temp dir, leaves jobB intact, records audit
    const cancelRes = await deleteJobRoute(
      makeReq(`/api/documents/scanner/jobs/${jobA.jobId}`, {
        method: 'DELETE',
        cookie: ownerCookie,
        body: { expectedMatterId: matterAId },
      }),
      { params: Promise.resolve({ jobId: jobA.jobId }) }
    );
    expect(cancelRes.status).toBe(200);
    const { stagingBase } = resolveScannerStagingDirs({ storageRoot });
    expect(fs.existsSync(path.join(stagingBase, 'jobs', jobA.jobId))).toBe(false);
    expect(fs.existsSync(bPagePath)).toBe(true);

    const cancelAudit = await prisma.auditEvent.findFirst({
      where: { action: 'SCAN_JOB_CANCELLED', entityId: jobA.jobId },
    });
    expect(cancelAudit).not.toBeNull();

    // Clean up sibling jobB
    await deleteJobRoute(
      makeReq(`/api/documents/scanner/jobs/${jobB.jobId}`, {
        method: 'DELETE',
        cookie: ownerCookie,
        body: { expectedMatterId: matterAId },
      }),
      { params: Promise.resolve({ jobId: jobB.jobId }) }
    );
  });
  it('recovers from PAPER_JAM, DEVICE_OFFLINE, MISSING_DRIVER, and DISCONNECT_DURING_TRANSFER without creating partial docs', async () => {
    const pairing = await pairOwnerViaRoute();
    const job = await createJobViaRoute(pairing.pairingId, { matterId: matterAId, source: 'ADF' });
    const title = `استعادة أعطال ${runSuffix}`;

    const faults = ['PAPER_JAM', 'DEVICE_OFFLINE', 'MISSING_DRIVER', 'DISCONNECT_DURING_TRANSFER'] as const;
    for (const fault of faults) {
      const getBefore = await getJobRoute(
        makeReq(`/api/documents/scanner/jobs/${job.jobId}`, { cookie: ownerCookie }),
        { params: Promise.resolve({ jobId: job.jobId }) }
      );
      const before = ((await getBefore.json()) as { success: true; data: ScannerJobDTO }).data;

      const fRes = await postCaptureRoute(
        makeReq(`/api/documents/scanner/jobs/${job.jobId}/capture`, {
          method: 'POST',
          cookie: ownerCookie,
          body: {
            expectedJobVersion: before.version,
            expectedMatterId: matterAId,
            expectedProceedingId: null,
            pageCount: 2,
            simulatedFault: fault,
          },
        }),
        { params: Promise.resolve({ jobId: job.jobId }) }
      );
      expect(fRes.status).toBe(503);
      const fBody = (await fRes.json()) as { success: false; code: string; faultCode: string };
      expect(fBody.code).toBe(fault);
      expect(fBody.faultCode).toBe(fault);
      expect(await prisma.document.count({ where: { title } })).toBe(0);
    }

    const getAfter = await getJobRoute(
      makeReq(`/api/documents/scanner/jobs/${job.jobId}`, { cookie: ownerCookie }),
      { params: Promise.resolve({ jobId: job.jobId }) }
    );
    const after = ((await getAfter.json()) as { success: true; data: ScannerJobDTO }).data;
    expect(after.state).toBe('INTERRUPTED');
    expect(after.version).toBeGreaterThan(job.version);

    const retryCap = await postCaptureRoute(
      makeReq(`/api/documents/scanner/jobs/${job.jobId}/capture`, {
        method: 'POST',
        cookie: ownerCookie,
        body: {
          expectedJobVersion: after.version,
          expectedMatterId: matterAId,
          expectedProceedingId: null,
          pageCount: 2,
        },
      }),
      { params: Promise.resolve({ jobId: job.jobId }) }
    );
    expect(retryCap.status).toBe(200);
    const readyJob = ((await retryCap.json()) as { success: true; data: ScannerJobDTO }).data;

    const finRes = await postFinalizeRoute(
      makeReq(`/api/documents/scanner/jobs/${job.jobId}/finalize`, {
        method: 'POST',
        cookie: ownerCookie,
        body: {
          expectedJobVersion: readyJob.version,
          expectedPageCount: 2,
          expectedMatterId: matterAId,
          expectedProceedingId: null,
          title,
          documentType: 'EVIDENCE',
          confirmed: true,
          idempotencyKey: `fault-recover-${runSuffix}`,
        },
      }),
      { params: Promise.resolve({ jobId: job.jobId }) }
    );
    expect(finRes.status).toBe(200);
    const fin = ((await finRes.json()) as { success: true; data: FinalizeScanJobResultDTO }).data;
    createdDocumentIds.push(fin.document.id);
    expect(await prisma.document.count({ where: { title } })).toBe(1);
  });

  it('guards concurrent finalize, replays idempotently, preserves version on duplicate warning, and rejects stale versions', async () => {
    const pairing = await pairOwnerViaRoute();
    const job = await createJobViaRoute(pairing.pairingId, { matterId: matterAId, source: 'FLATBED' });

    const capRes = await postCaptureRoute(
      makeReq(`/api/documents/scanner/jobs/${job.jobId}/capture`, {
        method: 'POST',
        cookie: ownerCookie,
        body: { expectedJobVersion: job.version, expectedMatterId: matterAId, expectedProceedingId: null, pageCount: 1 },
      }),
      { params: Promise.resolve({ jobId: job.jobId }) }
    );
    const captured = ((await capRes.json()) as { success: true; data: ScannerJobDTO }).data;

    // Stale expectedJobVersion & expectedPageCount -> 409 CONCURRENCY_CONFLICT
    const staleVerRes = await patchPagesRoute(
      makeReq(`/api/documents/scanner/jobs/${job.jobId}/pages`, {
        method: 'PATCH',
        cookie: ownerCookie,
        body: {
          action: 'ROTATE',
          expectedJobVersion: Math.max(1, captured.version - 1),
          expectedPageCount: 1,
          expectedMatterId: matterAId,
          expectedProceedingId: null,
          pageId: captured.pages[0]!.id,
          deltaDegrees: 90,
        },
      }),
      { params: Promise.resolve({ jobId: job.jobId }) }
    );
    expect(staleVerRes.status).toBe(409);
    expect(((await staleVerRes.json()) as { code: string }).code).toBe('CONCURRENCY_CONFLICT');

    const staleCountRes = await patchPagesRoute(
      makeReq(`/api/documents/scanner/jobs/${job.jobId}/pages`, {
        method: 'PATCH',
        cookie: ownerCookie,
        body: {
          action: 'ROTATE',
          expectedJobVersion: captured.version,
          expectedPageCount: 5,
          expectedMatterId: matterAId,
          expectedProceedingId: null,
          pageId: captured.pages[0]!.id,
          deltaDegrees: 90,
        },
      }),
      { params: Promise.resolve({ jobId: job.jobId }) }
    );
    expect(staleCountRes.status).toBe(409);
    expect(((await staleCountRes.json()) as { code: string }).code).toBe('CONCURRENCY_CONFLICT');

    // Concurrent double-click finalize -> exactly 1 succeeds, 1 hits concurrent conflict
    const finTitle = `تزامن الاعتماد ${runSuffix}`;
    const finKey = `conc-fin-${runSuffix}`;
    const finInput = {
      expectedJobVersion: captured.version,
      expectedPageCount: 1,
      expectedMatterId: matterAId,
      expectedProceedingId: null,
      title: finTitle,
      documentType: 'EVIDENCE' as const,
      tags: [] as string[],
      originalPresent: 'UNKNOWN' as const,
      sensitivity: 'CONFIDENTIAL' as const,
      confirmed: true as const,
      confirmDuplicate: false,
      idempotencyKey: finKey,
    };
    const [r1, r2] = await Promise.allSettled([
      finalizeScanJob(owner, job.jobId, finInput, { storageRoot, origin: trustedOrigin }),
      finalizeScanJob(owner, job.jobId, finInput, { storageRoot, origin: trustedOrigin }),
    ]);
    const fulfilled = [r1, r2].filter((r): r is PromiseFulfilledResult<FinalizeScanJobResultDTO> => r.status === 'fulfilled');
    const rejected = [r1, r2].filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toBeInstanceOf(IdempotencyConcurrentConflictError);
    const firstDoc = fulfilled[0]!.value.document;
    createdDocumentIds.push(firstDoc.id);
    expect(await prisma.document.count({ where: { title: finTitle } })).toBe(1);

    // Unknown final response replay -> same single DocumentDTO
    const replayRes = await postFinalizeRoute(
      makeReq(`/api/documents/scanner/jobs/${job.jobId}/finalize`, {
        method: 'POST',
        cookie: ownerCookie,
        body: finInput,
      }),
      { params: Promise.resolve({ jobId: job.jobId }) }
    );
    expect(replayRes.status).toBe(200);
    const replayDoc = ((await replayRes.json()) as { success: true; data: FinalizeScanJobResultDTO }).data.document;
    expect(replayDoc.id).toBe(firstDoc.id);
    expect(await prisma.document.count({ where: { title: finTitle } })).toBe(1);

    // Duplicate checksum warning preserves job.version and reuses the single T11 UploadAttempt on confirmDuplicate: true
    const dupJob = await createJobViaRoute(pairing.pairingId, { matterId: matterAId, source: 'FLATBED' });
    const dupCapRes = await postCaptureRoute(
      makeReq(`/api/documents/scanner/jobs/${dupJob.jobId}/capture`, {
        method: 'POST',
        cookie: ownerCookie,
        body: { expectedJobVersion: dupJob.version, expectedMatterId: matterAId, expectedProceedingId: null, pageCount: 1 },
      }),
      { params: Promise.resolve({ jobId: dupJob.jobId }) }
    );
    const dupCap = ((await dupCapRes.json()) as { success: true; data: ScannerJobDTO }).data;
    const dupTitle = `تأكيد نسخة مكررة ${runSuffix}`;
    const dupKey = `dup-fin-${runSuffix}`;
    const dupBody = {
      expectedJobVersion: dupCap.version,
      expectedPageCount: 1,
      expectedMatterId: matterAId,
      expectedProceedingId: null,
      title: dupTitle,
      documentType: 'EVIDENCE',
      confirmed: true,
      confirmDuplicate: false,
      idempotencyKey: dupKey,
    };

    const firstDupAttempt = await postFinalizeRoute(
      makeReq(`/api/documents/scanner/jobs/${dupJob.jobId}/finalize`, {
        method: 'POST',
        cookie: ownerCookie,
        body: dupBody,
      }),
      { params: Promise.resolve({ jobId: dupJob.jobId }) }
    );
    expect(firstDupAttempt.status).toBe(409);
    expect(((await firstDupAttempt.json()) as { code: string }).code).toBe('DUPLICATE_CHECKSUM_WARNING');
    const storedAfterWarn = await readScannerJobRecord(dupJob.jobId, { storageRoot });
    expect(storedAfterWarn?.version).toBe(dupCap.version);
    expect(storedAfterWarn?.finalizeAttemptId).toBeTruthy();

    const confirmDup = await postFinalizeRoute(
      makeReq(`/api/documents/scanner/jobs/${dupJob.jobId}/finalize`, {
        method: 'POST',
        cookie: ownerCookie,
        body: { ...dupBody, confirmDuplicate: true },
      }),
      { params: Promise.resolve({ jobId: dupJob.jobId }) }
    );
    expect(confirmDup.status).toBe(200);
    const confirmed = ((await confirmDup.json()) as { success: true; data: FinalizeScanJobResultDTO }).data;
    createdDocumentIds.push(confirmed.document.id);
    expect(await prisma.uploadAttempt.count({ where: { documentId: confirmed.document.id } })).toBe(1);
  });

  it('enforces auth, RBAC, pairing revocation, CSRF/Origin/Host, cross-matter, oversized, corrupt, and scan-policy 503 guards', async () => {
    const pairing = await pairOwnerViaRoute(`SECRET-PAIR-${runSuffix}`);
    const job = await createJobViaRoute(pairing.pairingId, { matterId: matterAId, source: 'FLATBED' });

    // 401 unauthenticated & revoked session
    expect((await getStatusRoute(makeReq('/api/documents/scanner/status'))).status).toBe(401);
    expect((await getStatusRoute(makeReq('/api/documents/scanner/status', { cookie: revokedCookie }))).status).toBe(401);

    // 403 MAINTAINER across routes
    expect((await getStatusRoute(makeReq('/api/documents/scanner/status', { cookie: maintainerCookie }))).status).toBe(403);
    expect(
      (await postPairingRoute(
        makeReq('/api/documents/scanner/pairing', { method: 'POST', cookie: maintainerCookie, body: { deviceId: 'sim-ricoh-sp3500sf' } })
      )).status
    ).toBe(403);
    expect(
      (await getJobRoute(makeReq(`/api/documents/scanner/jobs/${job.jobId}`, { cookie: maintainerCookie }), {
        params: Promise.resolve({ jobId: job.jobId }),
      })).status
    ).toBe(403);

    // 403 cross-owner access
    expect(
      (await getJobRoute(makeReq(`/api/documents/scanner/jobs/${job.jobId}`, { cookie: owner2Cookie }), {
        params: Promise.resolve({ jobId: job.jobId }),
      })).status
    ).toBe(403);

    // CSRF: disallowed Origin, missing Origin, untrusted Host, Sec-Fetch-Site: cross-site, zero CORS headers
    const badOriginRes = await postJobsRoute(
      makeReq('/api/documents/scanner/jobs', {
        method: 'POST',
        cookie: ownerCookie,
        origin: 'https://evil.example',
        body: { pairingId: pairing.pairingId, matterId: matterAId, source: 'FLATBED', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4' },
      })
    );
    expect(badOriginRes.status).toBe(403);
    expect(badOriginRes.headers.get('access-control-allow-origin')).toBeNull();

    const missingOriginRes = await postJobsRoute(
      makeReq('/api/documents/scanner/jobs', {
        method: 'POST',
        cookie: ownerCookie,
        origin: null,
        body: { pairingId: pairing.pairingId, matterId: matterAId, source: 'FLATBED', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4' },
      })
    );
    expect(missingOriginRes.status).toBe(403);

    const badHostReq = makeReq('/api/documents/scanner/jobs', {
      method: 'POST',
      cookie: ownerCookie,
      host: 'evil.example',
      body: { pairingId: pairing.pairingId, matterId: matterAId, source: 'FLATBED', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4' },
    });
    expect(badHostReq.headers.get('host')).toBe('evil.example');
    expect((await postJobsRoute(badHostReq)).status).toBe(403);

    const crossSiteRes = await getStatusRoute(
      makeReq('/api/documents/scanner/status', { cookie: ownerCookie, secFetchSite: 'cross-site' })
    );
    expect(crossSiteRes.status).toBe(403);
    expect(crossSiteRes.headers.get('access-control-allow-origin')).toBeNull();

    // 403 cross-matter proceeding link
    const crossProcRes = await postJobsRoute(
      makeReq('/api/documents/scanner/jobs', {
        method: 'POST',
        cookie: ownerCookie,
        body: {
          pairingId: pairing.pairingId,
          matterId: matterAId,
          proceedingId: proceedingB1Id,
          source: 'FLATBED',
          colorMode: 'GRAYSCALE',
          dpi: 300,
          paperSize: 'A4',
        },
      })
    );
    expect(crossProcRes.status).toBe(403);
    expect(((await crossProcRes.json()) as { code: string }).code).toBe('CROSS_MATTER_LINK_FORBIDDEN');

    // 409 wrong expectedMatterId binding
    const wrongMatterRes = await postCaptureRoute(
      makeReq(`/api/documents/scanner/jobs/${job.jobId}/capture`, {
        method: 'POST',
        cookie: ownerCookie,
        body: { expectedJobVersion: job.version, expectedMatterId: matterBId, expectedProceedingId: null, pageCount: 1 },
      }),
      { params: Promise.resolve({ jobId: job.jobId }) }
    );
    expect(wrongMatterRes.status).toBe(409);
    expect(((await wrongMatterRes.json()) as { code: string }).code).toBe('SCANNER_JOB_BINDING_MISMATCH');

    // 413 oversized page & 400 corrupt bytes (never persisted)
    const oversizedRes = await postCaptureRoute(
      makeReq(`/api/documents/scanner/jobs/${job.jobId}/capture`, {
        method: 'POST',
        cookie: ownerCookie,
        body: {
          expectedJobVersion: job.version,
          expectedMatterId: matterAId,
          expectedProceedingId: null,
          pageCount: 1,
          simulatedFault: 'OVERSIZED_PAGE',
        },
      }),
      { params: Promise.resolve({ jobId: job.jobId }) }
    );
    expect(oversizedRes.status).toBe(413);
    expect(((await oversizedRes.json()) as { code: string }).code).toBe('PAYLOAD_TOO_LARGE');

    const afterOversize = ((await (await getJobRoute(
      makeReq(`/api/documents/scanner/jobs/${job.jobId}`, { cookie: ownerCookie }),
      { params: Promise.resolve({ jobId: job.jobId }) }
    )).json()) as { success: true; data: ScannerJobDTO }).data;
    expect(afterOversize.pages).toHaveLength(0);

    const corruptRes = await postCaptureRoute(
      makeReq(`/api/documents/scanner/jobs/${job.jobId}/capture`, {
        method: 'POST',
        cookie: ownerCookie,
        body: {
          expectedJobVersion: afterOversize.version,
          expectedMatterId: matterAId,
          expectedProceedingId: null,
          pageCount: 1,
          simulatedFault: 'CORRUPT_PAGE_BYTES',
        },
      }),
      { params: Promise.resolve({ jobId: job.jobId }) }
    );
    expect(corruptRes.status).toBe(400);
    expect(((await corruptRes.json()) as { code: string }).code).toBe('CORRUPT_PAGE_BYTES');

    const afterCorrupt = ((await (await getJobRoute(
      makeReq(`/api/documents/scanner/jobs/${job.jobId}`, { cookie: ownerCookie }),
      { params: Promise.resolve({ jobId: job.jobId }) }
    )).json()) as { success: true; data: ScannerJobDTO }).data;
    expect(afterCorrupt.pages).toHaveLength(0);

    // 503 SCAN_POLICY_UNAVAILABLE when REQUIRED policy has no scanner integration
    const capOk = ((await (await postCaptureRoute(
      makeReq(`/api/documents/scanner/jobs/${job.jobId}/capture`, {
        method: 'POST',
        cookie: ownerCookie,
        body: { expectedJobVersion: afterCorrupt.version, expectedMatterId: matterAId, expectedProceedingId: null, pageCount: 1 },
      }),
      { params: Promise.resolve({ jobId: job.jobId }) }
    )).json()) as { success: true; data: ScannerJobDTO }).data;

    // Wrong actor preview -> 403
    expect(
      (await getPreviewRoute(
        makeReq(`/api/documents/scanner/jobs/${job.jobId}/pages/${capOk.pages[0]!.id}/preview`, { cookie: owner2Cookie }),
        { params: Promise.resolve({ jobId: job.jobId, pageId: capOk.pages[0]!.id }) }
      )).status
    ).toBe(403);
    expect(
      (await getPreviewRoute(
        makeReq(`/api/documents/scanner/jobs/${job.jobId}/pages/${capOk.pages[0]!.id}/preview`, {
          cookie: ownerCookie,
          origin: 'https://evil.example',
        }),
        { params: Promise.resolve({ jobId: job.jobId, pageId: capOk.pages[0]!.id }) }
      )).status
    ).toBe(403);

    const policyTitle = `مرفوض بدون فاحص ${runSuffix}`;
    const prevPolicy = process.env.DOCUMENT_SCAN_POLICY_MODE;
    process.env.DOCUMENT_SCAN_POLICY_MODE = 'REQUIRED';
    try {
      const policyRes = await postFinalizeRoute(
        makeReq(`/api/documents/scanner/jobs/${job.jobId}/finalize`, {
          method: 'POST',
          cookie: ownerCookie,
          body: {
            expectedJobVersion: capOk.version,
            expectedPageCount: 1,
            expectedMatterId: matterAId,
            expectedProceedingId: null,
            title: policyTitle,
            documentType: 'EVIDENCE',
            confirmed: true,
            idempotencyKey: `policy-req-${runSuffix}`,
          },
        }),
        { params: Promise.resolve({ jobId: job.jobId }) }
      );
      expect(policyRes.status).toBe(503);
      expect(((await policyRes.json()) as { code: string }).code).toBe('SCAN_POLICY_UNAVAILABLE');
      expect(await prisma.document.count({ where: { title: policyTitle } })).toBe(0);
      expect(await prisma.documentVersion.count({ where: { scanStatus: 'CLEAN' } })).toBe(0);
      const afterPolicy = await readScannerJobRecord(job.jobId, { storageRoot });
      expect(afterPolicy?.state).toBe('READY_FOR_REVIEW');
      expect(afterPolicy?.version).toBe(capOk.version);
    } finally {
      process.env.DOCUMENT_SCAN_POLICY_MODE = prevPolicy;
    }

    // Revoking pairing blocks new jobs & captures with 409 SCANNER_PAIRING_REQUIRED
    const unpairRes = await deletePairingRoute(
      makeReq(`/api/documents/scanner/pairing/${pairing.pairingId}`, { method: 'DELETE', cookie: ownerCookie }),
      { params: Promise.resolve({ pairingId: pairing.pairingId }) }
    );
    expect(unpairRes.status).toBe(200);
    const blockedJobRes = await postJobsRoute(
      makeReq('/api/documents/scanner/jobs', {
        method: 'POST',
        cookie: ownerCookie,
        body: { pairingId: pairing.pairingId, matterId: matterAId, source: 'FLATBED', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4' },
      })
    );
    expect(blockedJobRes.status).toBe(409);
    expect(((await blockedJobRes.json()) as { code: string }).code).toBe('SCANNER_PAIRING_REQUIRED');

    // Audit redaction check: zero raw pairing code, salt/hash, or bytes in AuditEvent payloads
    const audits = await prisma.auditEvent.findMany({
      where: {
        userId: owner.id,
        action: { in: ['SCANNER_DEVICE_PAIRED', 'SCANNER_DEVICE_UNPAIRED', 'SCAN_JOB_FINALIZED', 'SCAN_JOB_CANCELLED'] },
      },
    });
    expect(audits.length).toBeGreaterThanOrEqual(2);
    for (const ev of audits) {
      const serialized = JSON.stringify(ev.changedFields ?? {});
      expect(serialized).not.toContain(`SECRET-PAIR-${runSuffix}`);
      expect(serialized).not.toContain('secretSaltHex');
      expect(serialized).not.toContain('secretHashHex');
      expect(serialized).not.toContain('ephemeralGrant');
      expect(serialized).not.toContain('%PDF-');
    }

    await deleteJobRoute(
      makeReq(`/api/documents/scanner/jobs/${job.jobId}`, {
        method: 'DELETE',
        cookie: ownerCookie,
        body: { expectedMatterId: matterAId },
      }),
      { params: Promise.resolve({ jobId: job.jobId }) }
    );
  });

  it('recovers crashed CAPTURING, pre-commit FINALIZING, and post-commit FINALIZING jobs and blocks simulatedFault in release mode', async () => {
    const pairing = await pairScannerDevice(
      owner,
      { deviceId: 'sim-ricoh-sp3500sf' },
      { storageRoot, origin: trustedOrigin }
    );

    // 1) Crash during CAPTURING
    const capJob = await createScanJob(
      owner,
      { pairingId: pairing.pairingId, matterId: matterAId, source: 'ADF', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', duplex: false },
      { storageRoot, origin: trustedOrigin }
    );
    const capStored = (await readScannerJobRecord(capJob.jobId, { storageRoot }))!;
    await writeScannerJobRecord({ ...capStored, state: 'CAPTURING' }, { storageRoot });

    const rec1 = await recoverScannerJobsAfterRestart({ storageRoot, db: prisma, staleMs: 0 });
    expect(rec1.skipped).toBe(false);
    expect(rec1.interruptedCount).toBeGreaterThanOrEqual(1);
    const recoveredCap = await readScannerJobRecord(capJob.jobId, { storageRoot });
    expect(recoveredCap?.state).toBe('INTERRUPTED');
    expect(recoveredCap?.lastError?.code).toBe('DISCONNECT_DURING_TRANSFER');

    // A new worker can reclaim this interrupted job once its TTL expires.
    const abandonedPdf = resolveScannerAssembledPdfPath(capJob.jobId, { storageRoot });
    fs.writeFileSync(abandonedPdf, 'synthetic');
    await writeScannerJobRecord({
      ...recoveredCap!, expiresAt: new Date(Date.now() - 60_000).toISOString(),
    }, { storageRoot });
    const cleanup = await sweepExpiredScannerStaging({
      storageRoot, periodic: { db: prisma, shouldStop: () => false },
    });
    expect(cleanup.deletedJobCount).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(abandonedPdf)).toBe(false);

    // 2) Crash during FINALIZING before DB commit
    const preJob = await createScanJob(
      owner,
      { pairingId: pairing.pairingId, matterId: matterAId, source: 'FLATBED', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', duplex: false },
      { storageRoot, origin: trustedOrigin }
    );
    const preCap = await captureScanBatch(
      owner,
      preJob.jobId,
      { expectedJobVersion: preJob.version, expectedMatterId: matterAId, pageCount: 1 },
      { storageRoot, origin: trustedOrigin }
    );
    const preStored = (await readScannerJobRecord(preJob.jobId, { storageRoot }))!;
    const assembledPath = resolveScannerAssembledPdfPath(preJob.jobId, { storageRoot });
    fs.writeFileSync(assembledPath, Buffer.from('%PDF-1.4\n% partial\n'));
    await writeScannerJobRecord({ ...preStored, state: 'FINALIZING', finalizeAttemptId: null }, { storageRoot });

    const rec2 = await recoverScannerJobsAfterRestart({ storageRoot, db: prisma, staleMs: 0 });
    expect(rec2.revertedFinalizingCount).toBeGreaterThanOrEqual(1);
    expect(fs.existsSync(assembledPath)).toBe(false);
    const preAfter = (await readScannerJobRecord(preJob.jobId, { storageRoot }))!;
    expect(preAfter.state).toBe('READY_FOR_REVIEW');

    const preTitle = `استعادة قبل الحفظ pre-${runSuffix}`;
    const preFin = await finalizeScanJob(
      owner,
      preJob.jobId,
      {
        expectedJobVersion: preAfter.version,
        expectedPageCount: preCap.pages.length,
        expectedMatterId: matterAId,
        title: preTitle,
        documentType: 'EVIDENCE',
        tags: [],
        originalPresent: 'UNKNOWN',
        sensitivity: 'CONFIDENTIAL',
        confirmed: true,
        confirmDuplicate: false,
        idempotencyKey: `rec-pre-${runSuffix}`,
      },
      { storageRoot, origin: trustedOrigin }
    );
    createdDocumentIds.push(preFin.document.id);
    expect(await prisma.document.count({ where: { title: preTitle } })).toBe(1);

    // 3) Crash during FINALIZING after DB commit (attempt already FINALIZED)
    const postJob = await createScanJob(
      owner,
      { pairingId: pairing.pairingId, matterId: matterAId, source: 'FLATBED', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', duplex: false },
      { storageRoot, origin: trustedOrigin }
    );
    await captureScanBatch(
      owner,
      postJob.jobId,
      { expectedJobVersion: postJob.version, expectedMatterId: matterAId, pageCount: 1 },
      { storageRoot, origin: trustedOrigin }
    );
    const committedPdf = buildSyntheticPdf(`POST-COMMIT-REC-${runSuffix}`);
    const committedTitle = `استعادة بعد الحفظ ${runSuffix}`;
    const attempt = await beginUpload(owner, {
      matterId: matterAId,
      title: committedTitle,
      documentType: 'EVIDENCE',
      originalFilename: `post-rec-${runSuffix}.pdf`,
      declaredMime: 'application/pdf',
      expectedSizeBytes: committedPdf.byteLength,
      idempotencyKey: `post-rec-b-${runSuffix}`,
    });
    createdAttemptIds.push(attempt.id);
    await uploadAttemptBytes(owner, attempt.id, committedPdf);
    const committedDoc: DocumentDTO = await finalizeUpload(owner, {
      attemptId: attempt.id,
      idempotencyKey: `post-rec-f-${runSuffix}`,
    });
    createdDocumentIds.push(committedDoc.id);

    const postStored = (await readScannerJobRecord(postJob.jobId, { storageRoot }))!;
    await writeScannerJobRecord(
      {
        ...postStored,
        state: 'FINALIZING',
        finalizeAttemptId: attempt.id,
        finalizeIdempotencyKey: `rec-post-${runSuffix}`,
      },
      { storageRoot }
    );

    const rec3 = await recoverScannerJobsAfterRestart({ storageRoot, db: prisma, staleMs: 0 });
    expect(rec3.finalizedRecoveredCount).toBeGreaterThanOrEqual(1);
    const postAfter = (await readScannerJobRecord(postJob.jobId, { storageRoot }))!;
    expect(postAfter.state).toBe('FINALIZED');
    expect(postAfter.finalizedDocumentId).toBe(committedDoc.id);
    expect(await prisma.document.count({ where: { title: committedTitle } })).toBe(1);

    // 4) Release guard cannot be overridden by simulatedFault
    expect(
      resolveScannerRuntimePolicy({ nodeEnvOverride: 'production', adapterModeOverride: 'simulator' })
    ).toMatchObject({
      enabled: false,
      mode: 'disabled',
      isSyntheticSimulator: false,
      simulatorForbidden: true,
      reasonCode: 'SIMULATOR_FORBIDDEN_IN_RELEASE',
    });

    await expect(
      captureScanBatch(
        owner,
        capJob.jobId,
        {
          expectedJobVersion: recoveredCap!.version,
          expectedMatterId: matterAId,
          pageCount: 1,
          simulatedFault: 'PAPER_JAM',
        },
        {
          storageRoot,
          origin: trustedOrigin,
          nodeEnvOverride: 'production',
          adapterModeOverride: 'simulator',
        }
      )
    ).rejects.toBeInstanceOf(ScannerDisabledError);
  });

  it('P1-1 regression: clears stale finalizeAttemptId/finalizeIdempotencyKey on DELETE, ROTATE, REORDER, RESCAN, and captureScanBatch', async () => {
    const pairing = await pairOwnerViaRoute();
    const svcOpts = { storageRoot, origin: trustedOrigin };

    const triggerRevertedFinalize = async (
      jobId: string,
      expectedJobVersion: number,
      expectedPageCount: number,
      title: string,
      idempotencyKey: string
    ) => {
      await expect(
        finalizeScanJob(
          owner,
          jobId,
          {
            expectedJobVersion,
            expectedPageCount,
            expectedMatterId: matterAId,
            expectedProceedingId: null,
            title,
            documentType: 'EVIDENCE',
            tags: [],
            originalPresent: 'UNKNOWN',
            sensitivity: 'CONFIDENTIAL',
            confirmed: true,
            confirmDuplicate: false,
            idempotencyKey,
          },
          { ...svcOpts, scanPolicyMode: 'REQUIRED' }
        )
      ).rejects.toBeInstanceOf(DocumentScanPolicyUnavailableError);

      const stored = await readScannerJobRecord(jobId, { storageRoot });
      expect(stored?.state).toBe('READY_FOR_REVIEW');
      expect(stored?.version).toBe(expectedJobVersion);
      expect(stored?.finalizeAttemptId).toBeTruthy();
      expect(stored?.finalizeIdempotencyKey).toBe(idempotencyKey);
    };

    const assertFinalizeCleared = async (jobId: string) => {
      const stored = await readScannerJobRecord(jobId, { storageRoot });
      expect(stored?.finalizeAttemptId).toBeNull();
      expect(stored?.finalizeIdempotencyKey).toBeNull();
      const dto = await getScanJob(owner, jobId, svcOpts);
      expect(dto.finalizeIdempotencyKey).toBeNull();
    };

    // 1) Primary P1-1 proof: DELETE page 2 after reverted finalize, then retry with the SAME idempotencyKey K1
    const delJob = await createJobViaRoute(pairing.pairingId, {
      matterId: matterAId,
      source: 'ADF',
      colorMode: 'GRAYSCALE',
      dpi: 300,
      paperSize: 'A4',
    });
    const delCaptured = await captureScanBatch(
      owner,
      delJob.jobId,
      { expectedJobVersion: delJob.version, expectedMatterId: matterAId, expectedProceedingId: null, pageCount: 2 },
      svcOpts
    );
    expect(delCaptured.pages.map((p) => p.pageNumber)).toEqual([1, 2]);
    const page2Id = delCaptured.pages[1]!.id;

    const k1 = `p1-1-delete-k1-${runSuffix}`;
    const delTitle = `اختبار حذف صفحة قبل الاعتماد ${runSuffix}`;
    await triggerRevertedFinalize(delJob.jobId, delCaptured.version, 2, delTitle, k1);

    const afterDelete = await mutateScanJobPages(
      owner,
      delJob.jobId,
      {
        action: 'DELETE',
        expectedJobVersion: delCaptured.version,
        expectedPageCount: 2,
        expectedMatterId: matterAId,
        expectedProceedingId: null,
        pageId: page2Id,
      },
      svcOpts
    );
    expect(afterDelete.pages.map((p) => p.pageNumber)).toEqual([1]);
    await assertFinalizeCleared(delJob.jobId);

    const finalizedAfterDelete = await finalizeScanJob(
      owner,
      delJob.jobId,
      {
        expectedJobVersion: afterDelete.version,
        expectedPageCount: 1,
        expectedMatterId: matterAId,
        expectedProceedingId: null,
        title: delTitle,
        documentType: 'EVIDENCE',
        tags: [],
        originalPresent: 'UNKNOWN',
        sensitivity: 'CONFIDENTIAL',
        confirmed: true,
        confirmDuplicate: false,
        idempotencyKey: k1,
      },
      { ...svcOpts, scanPolicyMode: 'INITIAL_DEFERRED' }
    );
    createdDocumentIds.push(finalizedAfterDelete.document.id);
    const dlRes = await getDocumentContentRoute(
      makeReq(`/api/documents/${finalizedAfterDelete.document.id}/content?disposition=attachment`, {
        cookie: ownerCookie,
      }),
      { params: Promise.resolve({ id: finalizedAfterDelete.document.id }) }
    );
    expect(dlRes.status).toBe(200);
    const dlBuf = Buffer.from(await dlRes.arrayBuffer());
    expect(inspectAssembledPdfStructure(dlBuf)).toMatchObject({
      pageCount: 1,
      pageMarkers: [1],
    });

    // 2) ROTATE, REORDER, RESCAN, and captureScanBatch each clear reverted finalize state
    const mJob = await createJobViaRoute(pairing.pairingId, {
      matterId: matterAId,
      source: 'ADF',
      colorMode: 'GRAYSCALE',
      dpi: 300,
      paperSize: 'A4',
    });
    let cur = await captureScanBatch(
      owner,
      mJob.jobId,
      { expectedJobVersion: mJob.version, expectedMatterId: matterAId, expectedProceedingId: null, pageCount: 2 },
      svcOpts
    );
    const mTitle = `اختبار مسح محاولة الاعتماد ${runSuffix}`;

    await triggerRevertedFinalize(mJob.jobId, cur.version, cur.pages.length, mTitle, `p1-1-rot-${runSuffix}`);
    cur = await mutateScanJobPages(
      owner,
      mJob.jobId,
      {
        action: 'ROTATE',
        expectedJobVersion: cur.version,
        expectedPageCount: cur.pages.length,
        expectedMatterId: matterAId,
        expectedProceedingId: null,
        pageId: cur.pages[0]!.id,
        deltaDegrees: 90,
      },
      svcOpts
    );
    await assertFinalizeCleared(mJob.jobId);

    await triggerRevertedFinalize(mJob.jobId, cur.version, cur.pages.length, mTitle, `p1-1-reord-${runSuffix}`);
    cur = await mutateScanJobPages(
      owner,
      mJob.jobId,
      {
        action: 'REORDER',
        expectedJobVersion: cur.version,
        expectedPageCount: cur.pages.length,
        expectedMatterId: matterAId,
        expectedProceedingId: null,
        pageIds: [cur.pages[1]!.id, cur.pages[0]!.id],
      },
      svcOpts
    );
    await assertFinalizeCleared(mJob.jobId);

    await triggerRevertedFinalize(mJob.jobId, cur.version, cur.pages.length, mTitle, `p1-1-rescan-${runSuffix}`);
    cur = await mutateScanJobPages(
      owner,
      mJob.jobId,
      {
        action: 'RESCAN',
        expectedJobVersion: cur.version,
        expectedPageCount: cur.pages.length,
        expectedMatterId: matterAId,
        expectedProceedingId: null,
        pageId: cur.pages[0]!.id,
      },
      svcOpts
    );
    await assertFinalizeCleared(mJob.jobId);

    await triggerRevertedFinalize(mJob.jobId, cur.version, cur.pages.length, mTitle, `p1-1-cap-${runSuffix}`);
    cur = await captureScanBatch(
      owner,
      mJob.jobId,
      { expectedJobVersion: cur.version, expectedMatterId: matterAId, expectedProceedingId: null, pageCount: 1 },
      svcOpts
    );
    await assertFinalizeCleared(mJob.jobId);

    await deleteJobRoute(
      makeReq(`/api/documents/scanner/jobs/${mJob.jobId}`, {
        method: 'DELETE',
        cookie: ownerCookie,
        body: { expectedMatterId: matterAId },
      }),
      { params: Promise.resolve({ jobId: mJob.jobId }) }
    );
  });
});
