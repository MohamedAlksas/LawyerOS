import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getAuth, getPrismaClient } from '@/lib/auth';
import { getEnv } from '@/lib/env';
import { addProceeding, openMatter } from '@/modules/matters/matter-service';
import {
  REMOTE_HELPER_PROTOCOL_HEADER,
  REMOTE_HELPER_PROTOCOL_VERSION,
  estimatePdfAssemblyOverheadBytes,
  inspectAssembledPdfStructure,
  padValidPngToSize,
  renderSyntheticSheetPng,
} from '@/modules/scanner';
import { MAX_DOCUMENT_BYTES } from '@/modules/documents/document-types';
import {
  readRemoteChallengeRecord,
  readScannerJobRecord,
  writeScannerJobRecord,
} from '@/modules/documents/scanner-storage';
import { assertRemoteHelperRequest } from '@/modules/documents/scanner-http';
import {
  cancelScanJob,
  captureScanBatch,
  createScanJob,
  finalizeScanJob,
  getScanJob,
  getScannerStatus,
  mutateScanJobPages,
} from '@/modules/documents/scanner-service';
import {
  ScannerRemoteHttpError,
  claimRemotePairingChallenge,
  claimRemoteScanBatch,
  reportRemoteBatchProgress,
  reconcileRemoteHelperJobs,
  revokeRemoteDevice,
} from '@/modules/documents/scanner-remote-service';
import type { FinalizeScanJobResultDTO, ScannerStatusDTO } from '@/modules/documents/scanner-types';
import { GET as getStatusRoute } from '@/app/api/documents/scanner/status/route';
import { POST as postChallengeRoute } from '@/app/api/documents/scanner/remote/pairing/challenge/route';
import { POST as postConfirmRoute } from '@/app/api/documents/scanner/remote/pairing/confirm/route';
import { POST as postPairClaimRoute } from '@/app/api/documents/scanner/helper/pair/claim/route';
import { POST as postPairCompleteRoute } from '@/app/api/documents/scanner/helper/pair/complete/route';
import { POST as postHeartbeatRoute } from '@/app/api/documents/scanner/helper/heartbeat/route';
import { POST as postJobClaimRoute } from '@/app/api/documents/scanner/helper/jobs/claim/route';
import { POST as postJobProgressRoute } from '@/app/api/documents/scanner/helper/jobs/[jobId]/progress/route';
import { POST as postJobPagesRoute } from '@/app/api/documents/scanner/helper/jobs/[jobId]/pages/route';
import { GET as getJobRoute } from '@/app/api/documents/scanner/jobs/[jobId]/route';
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
import { buildSyntheticJpeg, makePngChunk } from '../helpers/synthetic-files';

function signSessionTokenCookie(token: string, secret: string): string {
  const sig = crypto.createHmac('sha256', secret).update(token).digest('base64');
  return `better-auth.session_token=${encodeURIComponent(`${token}.${sig}`)}`;
}

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function buildOversizedHeaderPng(): Buffer {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(5000, 0);
  ihdr.writeUInt32BE(5000, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const idat = Buffer.from([0x78, 0x9c, 0x63, 0x00, 0x00, 0x00, 0x01, 0x00, 0x01]);
  return Buffer.concat([sig, makePngChunk('IHDR', ihdr), makePngChunk('IDAT', idat), makePngChunk('IEND', Buffer.alloc(0))]);
}

describe('T20 Integration: Remote Windows Helper Bridge (real PG, routes, leasing, direct start & restore epoch)', () => {
  const prisma = getPrismaClient();
  const runSuffix = crypto.randomUUID().slice(0, 8);

  const owner = createSyntheticActor({
    id: `t20r-owner-${runSuffix}`,
    name: 'الأستاذ كريم المحامي اختبار عن بعد',
    email: `t20r.owner.${runSuffix}@lawoffice.test`,
    sessionId: `t20r-sess-owner-${runSuffix}`,
  });
  const ownerRefreshed = {
    ...owner,
    sessionId: `t20r-sess-owner-new-${runSuffix}`,
  };
  const owner2 = createSyntheticActor({
    id: `t20r-owner2-${runSuffix}`,
    name: 'محامٍ آخر اختبار عن بعد',
    email: `t20r.owner2.${runSuffix}@lawoffice.test`,
    sessionId: `t20r-sess-owner2-${runSuffix}`,
  });
  const maintainer = createSyntheticMaintainer({
    id: `t20r-maint-${runSuffix}`,
    email: `t20r.maint.${runSuffix}@lawoffice.test`,
    sessionId: `t20r-sess-maint-${runSuffix}`,
  });

  let storageRoot: string;
  let prevStorageRootEnv: string | undefined;
  let prevScannerModeEnv: string | undefined;
  let prevRemoteEnabledEnv: string | undefined;
  let prevScanPolicyEnv: string | undefined;
  let prevRestoreModeEnv: string | undefined;
  let trustedOrigin: string;
  let trustedHost: string;

  let ownerCookie: string;
  let owner2Cookie: string;
  let maintainerCookie: string;

  let courtId: string;
  let partyId: string;
  let matterAId: string;
  let proceedingA1Id: string;

  const createdUserIds: string[] = [];
  const createdCourtIds: string[] = [];
  const createdPartyIds: string[] = [];
  const createdMatterIds: string[] = [];
  const createdDocumentIds: string[] = [];
  const createdRestoreIds: string[] = [];

  function makeBrowserReq(
    urlPath: string,
    init: {
      method?: string;
      cookie?: string | null;
      origin?: string | null;
      host?: string | null;
      body?: unknown;
    } = {}
  ): NextRequest {
    const method = init.method ?? 'GET';
    const headers = new Headers();
    headers.set('host', init.host === undefined ? trustedHost : (init.host ?? ''));
    if (init.cookie) headers.set('cookie', init.cookie);
    if (init.origin === undefined && method !== 'GET') headers.set('origin', trustedOrigin);
    else if (init.origin) headers.set('origin', init.origin);
    let bodyStr: string | undefined;
    if (init.body !== undefined) {
      headers.set('content-type', 'application/json');
      bodyStr = JSON.stringify(init.body);
    }
    return new NextRequest(`${trustedOrigin}${urlPath}`, { method, headers, body: bodyStr });
  }

  function makeHelperReq(
    urlPath: string,
    init: {
      token?: string | null;
      cookie?: string | null;
      protocolVersion?: string | null;
      origin?: string | null;
      host?: string | null;
      clientIp?: string;
      jsonBody?: unknown;
      binaryBody?: Buffer;
      contentType?: string;
      extraHeaders?: Record<string, string>;
    } = {}
  ): NextRequest {
    const headers = new Headers();
    headers.set('host', init.host === undefined ? trustedHost : (init.host ?? ''));
    if (init.origin) headers.set('origin', init.origin);
    if (init.protocolVersion !== null) {
      headers.set(
        REMOTE_HELPER_PROTOCOL_HEADER,
        init.protocolVersion ?? String(REMOTE_HELPER_PROTOCOL_VERSION)
      );
    }
    if (init.token) headers.set('authorization', `Bearer ${init.token}`);
    if (init.cookie) headers.set('cookie', init.cookie);
    if (init.clientIp) headers.set('x-real-ip', init.clientIp);
    if (init.extraHeaders) {
      for (const [k, v] of Object.entries(init.extraHeaders)) {
        headers.set(k, v);
      }
    }

    if (init.binaryBody !== undefined) {
      headers.set('content-type', init.contentType ?? 'image/png');
      return new NextRequest(`${trustedOrigin}${urlPath}`, {
        method: 'POST',
        headers,
        body: new Uint8Array(init.binaryBody),
      });
    }
    headers.set('content-type', init.contentType ?? 'application/json');
    return new NextRequest(`${trustedOrigin}${urlPath}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(init.jsonBody ?? {}),
    });
  }

  async function pairRemoteDeviceViaRoutes(actorObj = owner, cookieStr = ownerCookie, clientIp = `10.0.0.${Math.floor(Math.random() * 200) + 1}`) {
    const chRes = await postChallengeRoute(
      makeBrowserReq('/api/documents/scanner/remote/pairing/challenge', {
        method: 'POST',
        cookie: cookieStr,
        body: { displayName: `كمبيوتر مكتب ${runSuffix}` },
      })
    );
    expect(chRes.status).toBe(201);
    const chData = ((await chRes.json()) as {
      success: true;
      data: { challengeId: string; pairingCode: string; expiresAt: string };
    }).data;

    const clRes = await postPairClaimRoute(
      makeHelperReq('/api/documents/scanner/helper/pair/claim', {
        clientIp,
        jsonBody: {
          pairingCode: chData.pairingCode,
          deviceLabel: `Office Win11 ${runSuffix}`,
          helperVersion: '1.0.0',
          protocolVersion: REMOTE_HELPER_PROTOCOL_VERSION,
        },
      })
    );
    expect(clRes.status).toBe(200);
    const clData = ((await clRes.json()) as {
      ok: true;
      data: { challengeId: string; claimSecret: string; confirmationCode: string };
    }).data;

    // Pending confirmation returns 202 and cannot access helper routes yet
    const pendingComp = await postPairCompleteRoute(
      makeHelperReq('/api/documents/scanner/helper/pair/complete', {
        clientIp,
        jsonBody: { challengeId: clData.challengeId, claimSecret: clData.claimSecret },
      })
    );
    expect(pendingComp.status).toBe(202);

    const confRes = await postConfirmRoute(
      makeBrowserReq('/api/documents/scanner/remote/pairing/confirm', {
        method: 'POST',
        cookie: cookieStr,
        body: {
          challengeId: clData.challengeId,
          action: 'CONFIRM',
          displayName: `كمبيوتر مكتب مؤكد ${runSuffix}`,
        },
      })
    );
    expect(confRes.status).toBe(200);
    const confData = ((await confRes.json()) as {
      success: true;
      data: { status: 'CONFIRMED'; device: { deviceId: string } };
    }).data;
    expect(confData.status).toBe('CONFIRMED');

    const compRes = await postPairCompleteRoute(
      makeHelperReq('/api/documents/scanner/helper/pair/complete', {
        clientIp,
        jsonBody: { challengeId: clData.challengeId, claimSecret: clData.claimSecret },
      })
    );
    expect(compRes.status).toBe(200);
    const compData = ((await compRes.json()) as {
      ok: true;
      data: { deviceId: string; deviceToken: string; origin: string; deviceLabel: string };
    }).data;

    // One-time retrieval: replay MUST fail with 409
    const replayRes = await postPairCompleteRoute(
      makeHelperReq('/api/documents/scanner/helper/pair/complete', {
        clientIp,
        jsonBody: { challengeId: clData.challengeId, claimSecret: clData.claimSecret },
      })
    );
    expect(replayRes.status).toBe(409);
    expect(actorObj.id).toBeTruthy();

    return {
      pairingCode: chData.pairingCode,
      claimSecret: clData.claimSecret,
      confirmationCode: clData.confirmationCode,
      challengeId: clData.challengeId,
      deviceId: compData.deviceId,
      deviceToken: compData.deviceToken,
    };
  }

  async function resetRateLimitFiles(): Promise<void> {
    const rlDir = path.join(storageRoot, 'scanner-staging', 'remote-rate-limits');
    if (fs.existsSync(rlDir)) {
      fs.rmSync(rlDir, { recursive: true, force: true });
    }
  }

  beforeAll(async () => {
    setupTestEncryptionKeys();
    storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), `lawoffice-t20-remote-${runSuffix}-`));
    prevStorageRootEnv = process.env.DOCUMENTS_STORAGE_ROOT;
    prevScannerModeEnv = process.env.SCANNER_ADAPTER_MODE;
    prevRemoteEnabledEnv = process.env.SCANNER_REMOTE_HELPER_ENABLED;
    prevScanPolicyEnv = process.env.DOCUMENT_SCAN_POLICY_MODE;
    prevRestoreModeEnv = process.env.RESTORE_MODE;

    process.env.DOCUMENTS_STORAGE_ROOT = storageRoot;
    process.env.SCANNER_ADAPTER_MODE = 'remote_windows_helper';
    process.env.SCANNER_REMOTE_HELPER_ENABLED = 'true';
    process.env.DOCUMENT_SCAN_POLICY_MODE = 'INITIAL_DEFERRED';
    delete process.env.RESTORE_MODE;

    getAuth();
    const env = getEnv();
    trustedOrigin = new URL(env.BETTER_AUTH_URL).origin;
    trustedHost = new URL(trustedOrigin).host;

    await prisma.user.createMany({
      data: [
        { id: owner.id, name: owner.name, email: owner.email, emailVerified: true, role: 'OWNER', twoFactorEnabled: true, credentialVersion: 1 },
        { id: owner2.id, name: owner2.name, email: owner2.email, emailVerified: true, role: 'OWNER', twoFactorEnabled: true, credentialVersion: 1 },
        { id: maintainer.id, name: maintainer.name, email: maintainer.email, emailVerified: true, role: 'MAINTAINER', twoFactorEnabled: false, credentialVersion: 1 },
      ],
    });
    createdUserIds.push(owner.id, owner2.id, maintainer.id);

    await prisma.twoFactor.createMany({
      data: [
        { id: crypto.randomUUID(), userId: owner.id, secret: 'SYNTH_T20R_TOTP_1', backupCodes: '[]', verified: true },
        { id: crypto.randomUUID(), userId: owner2.id, secret: 'SYNTH_T20R_TOTP_2', backupCodes: '[]', verified: true },
      ],
    });

    const ownerToken = crypto.randomBytes(24).toString('hex');
    const ownerRefreshedToken = crypto.randomBytes(24).toString('hex');
    const owner2Token = crypto.randomBytes(24).toString('hex');
    const maintToken = crypto.randomBytes(24).toString('hex');
    const futureExp = new Date(Date.now() + 6 * 60 * 60 * 1000);

    await prisma.session.createMany({
      data: [
        { id: owner.sessionId, userId: owner.id, token: ownerToken, expiresAt: futureExp, credentialVersion: 1 },
        { id: ownerRefreshed.sessionId, userId: owner.id, token: ownerRefreshedToken, expiresAt: futureExp, credentialVersion: 1 },
        { id: owner2.sessionId, userId: owner2.id, token: owner2Token, expiresAt: futureExp, credentialVersion: 1 },
        { id: maintainer.sessionId, userId: maintainer.id, token: maintToken, expiresAt: futureExp, credentialVersion: 1 },
      ],
    });
    ownerCookie = signSessionTokenCookie(ownerToken, env.BETTER_AUTH_SECRET);
    owner2Cookie = signSessionTokenCookie(owner2Token, env.BETTER_AUTH_SECRET);
    maintainerCookie = signSessionTokenCookie(maintToken, env.BETTER_AUTH_SECRET);

    const ts = Date.now();
    const court = await prisma.court.create({
      data: {
        name: `محكمة اختبار الربط البعيد T20 ${ts}`,
        code: `T20H-${ts.toString().slice(-4)}`,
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
        name: `موكل سري للغاية لا يجب تسريبه ${ts}`,
        nameNormalized: `موكل سري للغايه لا يجب تسريبه ${ts}`,
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    partyId = party.id;
    createdPartyIds.push(partyId);

    const mA = await openMatter(owner, {
      title: `ملف سري لا يجب ظهوره للمساعد ${ts}`,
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
      numberText: '7777',
      yearLabel: '2026',
      registerType: 'مدني كلي',
      idempotencyKey: crypto.randomUUID(),
    });
    proceedingA1Id = pA1.id;
  });

  afterAll(async () => {
    if (prevStorageRootEnv === undefined) delete process.env.DOCUMENTS_STORAGE_ROOT;
    else process.env.DOCUMENTS_STORAGE_ROOT = prevStorageRootEnv;
    if (prevScannerModeEnv === undefined) delete process.env.SCANNER_ADAPTER_MODE;
    else process.env.SCANNER_ADAPTER_MODE = prevScannerModeEnv;
    if (prevRemoteEnabledEnv === undefined) delete process.env.SCANNER_REMOTE_HELPER_ENABLED;
    else process.env.SCANNER_REMOTE_HELPER_ENABLED = prevRemoteEnabledEnv;
    if (prevScanPolicyEnv === undefined) delete process.env.DOCUMENT_SCAN_POLICY_MODE;
    else process.env.DOCUMENT_SCAN_POLICY_MODE = prevScanPolicyEnv;
    if (prevRestoreModeEnv === undefined) delete process.env.RESTORE_MODE;
    else process.env.RESTORE_MODE = prevRestoreModeEnv;

    if (createdRestoreIds.length > 0) {
      await prisma.restoreVerificationRecord.deleteMany({ where: { id: { in: createdRestoreIds } } });
    }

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
      await prisma.backupFilePin.deleteMany({ where: { documentVersion: { documentId: { in: allDocIds } } } });
    }
    await prisma.uploadAttempt.deleteMany({
      where: {
        OR: [
          ...(allDocIds.length > 0 ? [{ documentId: { in: allDocIds } }] : []),
          { actorId: { in: actorIds } },
        ],
      },
    });
    if (allDocIds.length > 0) {
      await prisma.document.updateMany({ where: { id: { in: allDocIds } }, data: { currentVersionId: null } });
      await prisma.documentVersion.deleteMany({ where: { documentId: { in: allDocIds } } });
      await prisma.document.deleteMany({ where: { id: { in: allDocIds } } });
    }
    await deleteAuditEventsForTest(prisma, { userId: { in: actorIds } });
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
  it('enforces two-step pairing, rate limit, 5-attempt lockout, hijack rejection, REJECT wipe, and auth/protocol boundaries', async () => {
    await resetRateLimitFiles();

    // 403 MAINTAINER & 401 cookie-only / 426 missing protocol / 403 wrong origin/host
    expect(
      (await postChallengeRoute(makeBrowserReq('/api/documents/scanner/remote/pairing/challenge', { method: 'POST', cookie: maintainerCookie, body: {} }))).status
    ).toBe(403);
    expect(
      (await postHeartbeatRoute(makeHelperReq('/api/documents/scanner/helper/heartbeat', { protocolVersion: null, cookie: ownerCookie }))).status
    ).toBe(426);
    expect(
      (await postHeartbeatRoute(makeHelperReq('/api/documents/scanner/helper/heartbeat', { protocolVersion: '99', cookie: ownerCookie }))).status
    ).toBe(426);
    expect(
      (await postHeartbeatRoute(makeHelperReq('/api/documents/scanner/helper/heartbeat', { cookie: ownerCookie }))).status
    ).toBe(401);
    expect(
      (await postHeartbeatRoute(makeHelperReq('/api/documents/scanner/helper/heartbeat', { origin: 'https://evil.example', cookie: ownerCookie }))).status
    ).toBe(403);
    const badHostReq = makeHelperReq('/api/documents/scanner/helper/heartbeat', { host: 'evil.example' });
    expect(badHostReq.headers.get('host')).toBe('evil.example');
    expect((await postHeartbeatRoute(badHostReq)).status).toBe(403);

    // Rate limit challenge creation (5 per 10 minutes -> 6th returns 429)
    let lastChallengeId = '';
    let lastCode = '';
    for (let i = 0; i < 5; i++) {
      const r = await postChallengeRoute(
        makeBrowserReq('/api/documents/scanner/remote/pairing/challenge', {
          method: 'POST',
          cookie: ownerCookie,
          body: { displayName: `PC-${i}` },
        })
      );
      expect(r.status).toBe(201);
      const created = ((await r.json()) as {
        success: true;
        data: { challengeId: string; pairingCode: string };
      }).data;
      lastChallengeId = created.challengeId;
      lastCode = created.pairingCode;
    }
    const r6 = await postChallengeRoute(
      makeBrowserReq('/api/documents/scanner/remote/pairing/challenge', {
        method: 'POST',
        cookie: ownerCookie,
        body: { displayName: 'PC-6' },
      })
    );
    expect(r6.status).toBe(429);

    // 5-attempt lockout on a specific challengeId (distinct clientKeys avoid tripping 5/10m client limit)
    for (let i = 0; i < 5; i++) {
      await expect(
        claimRemotePairingChallenge(
          {
            challengeId: lastChallengeId,
            pairingCode: 'AAAA-BBBB-CCCC',
            deviceLabel: 'Attacker PC',
            helperVersion: '1.0.0',
            protocolVersion: REMOTE_HELPER_PROTOCOL_VERSION,
          },
          { origin: trustedOrigin, storageRoot, clientKey: `${trustedOrigin}:lockout-${runSuffix}-${i}` }
        )
      ).rejects.toMatchObject({ statusCode: 403 });
    }
    const lockedRecord = await readRemoteChallengeRecord(lastChallengeId, { storageRoot });
    expect(lockedRecord?.attempts).toBe(5);

    // Locked challenge now fails even with the real code
    await expect(
      claimRemotePairingChallenge(
        {
          challengeId: lastChallengeId,
          pairingCode: lastCode,
          deviceLabel: 'Late PC',
          helperVersion: '1.0.0',
          protocolVersion: REMOTE_HELPER_PROTOCOL_VERSION,
        },
        { origin: trustedOrigin, storageRoot, clientKey: `${trustedOrigin}:lockout-${runSuffix}-real` }
      )
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof ScannerRemoteHttpError && err.statusCode === 403
    );

    // Reset rate limit to verify REJECT wipe & wrong-owner confirm 403
    await resetRateLimitFiles();
    const rejCh = ((await (await postChallengeRoute(
      makeBrowserReq('/api/documents/scanner/remote/pairing/challenge', {
        method: 'POST',
        cookie: ownerCookie,
        body: { displayName: 'Reject PC' },
      })
    )).json()) as { success: true; data: { challengeId: string; pairingCode: string } }).data;
    const rejClaim = ((await (await postPairClaimRoute(
      makeHelperReq('/api/documents/scanner/helper/pair/claim', {
        clientIp: '203.0.113.10',
        jsonBody: {
          pairingCode: rejCh.pairingCode,
          deviceLabel: 'Reject PC',
          helperVersion: '1.0.0',
          protocolVersion: REMOTE_HELPER_PROTOCOL_VERSION,
        },
      })
    )).json()) as { ok: true; data: { challengeId: string; claimSecret: string } }).data;

    // Wrong owner cannot confirm/reject
    expect(
      (await postConfirmRoute(
        makeBrowserReq('/api/documents/scanner/remote/pairing/confirm', {
          method: 'POST',
          cookie: owner2Cookie,
          body: { challengeId: rejClaim.challengeId, action: 'CONFIRM' },
        })
      )).status
    ).toBe(403);

    // Owner REJECT wipes claim
    const rejRes = await postConfirmRoute(
      makeBrowserReq('/api/documents/scanner/remote/pairing/confirm', {
        method: 'POST',
        cookie: ownerCookie,
        body: { challengeId: rejClaim.challengeId, action: 'REJECT' },
      })
    );
    expect(rejRes.status).toBe(200);
    const afterRejComp = await postPairCompleteRoute(
      makeHelperReq('/api/documents/scanner/helper/pair/complete', {
        clientIp: '203.0.113.10',
        jsonBody: { challengeId: rejClaim.challengeId, claimSecret: rejClaim.claimSecret },
      })
    );
    expect(afterRejComp.status).toBe(403);

    // Full confirmed pairing + one-time token delivery + replay 409
    await resetRateLimitFiles();
    const paired = await pairRemoteDeviceViaRoutes(owner, ownerCookie, '203.0.113.50');

    // Before heartbeat: helperOnline false
    const stBefore = ((await (await getStatusRoute(
      makeBrowserReq('/api/documents/scanner/status', { cookie: ownerCookie })
    )).json()) as { success: true; data: ScannerStatusDTO }).data;
    expect(stBefore.remoteDevice?.helperOnline).toBe(false);
    expect(stBefore.remoteDevice?.requiresWindowsPcOnline).toBe(true);

    // Heartbeat with scanner offline distinguishes helperOnline vs scannerOnline
    const hbOff = await postHeartbeatRoute(
      makeHelperReq('/api/documents/scanner/helper/heartbeat', {
        token: paired.deviceToken,
        jsonBody: { helperVersion: '1.0.0', protocolVersion: REMOTE_HELPER_PROTOCOL_VERSION, scannerOnline: false, driverAvailable: true },
      })
    );
    expect(hbOff.status).toBe(200);
    const stOff = await getScannerStatus(owner, { storageRoot, origin: trustedOrigin });
    expect(stOff.remoteDevice?.helperOnline).toBe(true);
    expect(stOff.remoteDevice?.scannerOnline).toBe(false);
    expect(stOff.remoteDevice?.driverAvailable).toBe(true);

    // Heartbeat with scanner online
    await postHeartbeatRoute(
      makeHelperReq('/api/documents/scanner/helper/heartbeat', {
        token: paired.deviceToken,
        jsonBody: { helperVersion: '1.0.0', protocolVersion: REMOTE_HELPER_PROTOCOL_VERSION, scannerOnline: true, driverAvailable: true },
      })
    );
    const stOn = await getScannerStatus(owner, { storageRoot, origin: trustedOrigin });
    expect(stOn.remoteDevice?.helperOnline).toBe(true);
    expect(stOn.remoteDevice?.scannerOnline).toBe(true);

    // Revoked device gets 401
    await revokeRemoteDevice(owner, paired.deviceId, { storageRoot, origin: trustedOrigin });
    const revHb = await postHeartbeatRoute(
      makeHelperReq('/api/documents/scanner/helper/heartbeat', {
        token: paired.deviceToken,
        jsonBody: { helperVersion: '1.0.0', protocolVersion: REMOTE_HELPER_PROTOCOL_VERSION, scannerOnline: true, driverAvailable: true },
      })
    );
    expect(revHb.status).toBe(401);
  });

  it('runs atomic single-device claim (zero PII), pre-start failure/retry, out-of-order idempotent upload, session refresh, finalize, and audit redaction', async () => {
    await resetRateLimitFiles();
    const paired = await pairRemoteDeviceViaRoutes(owner, ownerCookie, '203.0.113.60');
    const svcOpts = { storageRoot, origin: trustedOrigin };

    const jobA = await createScanJob(
      owner,
      { pairingId: paired.deviceId, matterId: matterAId, proceedingId: proceedingA1Id, source: 'ADF', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', duplex: false },
      svcOpts
    );
    const jobB = await createScanJob(
      owner,
      { pairingId: paired.deviceId, matterId: matterAId, proceedingId: proceedingA1Id, source: 'FLATBED', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', duplex: false },
      svcOpts
    );
    const qA = await captureScanBatch(owner, jobA.jobId, { expectedJobVersion: jobA.version, expectedMatterId: matterAId, expectedProceedingId: proceedingA1Id, pageCount: 2 }, svcOpts);
    await captureScanBatch(owner, jobB.jobId, { expectedJobVersion: jobB.version, expectedMatterId: matterAId, expectedProceedingId: proceedingA1Id, pageCount: 1 }, svcOpts);
    expect(qA.state).toBe('QUEUED_FOR_HELPER');

    // Concurrent single-device claims -> exactly 1 wins
    const devRec = { deviceId: paired.deviceId } as Parameters<typeof claimRemoteScanBatch>[0];
    const [c1, c2] = await Promise.all([
      claimRemoteScanBatch(devRec, { helperVersion: '1.0.0', protocolVersion: REMOTE_HELPER_PROTOCOL_VERSION, scannerOnline: true, driverAvailable: true }, svcOpts),
      claimRemoteScanBatch(devRec, { helperVersion: '1.0.0', protocolVersion: REMOTE_HELPER_PROTOCOL_VERSION, scannerOnline: true, driverAvailable: true }, svcOpts),
    ]);
    const won = [c1, c2].filter((x): x is NonNullable<typeof x> => x !== null);
    expect(won).toHaveLength(1);
    const claimed = won[0]!;
    expect(claimed.jobId).toBe(jobA.jobId);

    // HTTP claim while lease active returns 204
    const secondHttpClaim = await postJobClaimRoute(
      makeHelperReq('/api/documents/scanner/helper/jobs/claim', {
        token: paired.deviceToken,
        jsonBody: { helperVersion: '1.0.0', protocolVersion: REMOTE_HELPER_PROTOCOL_VERSION, scannerOnline: true, driverAvailable: true },
      })
    );
    expect(secondHttpClaim.status).toBe(204);

    // Zero PII / matter / path leak in claimed batch DTO
    const claimedJson = JSON.stringify(claimed);
    expect(claimedJson).not.toContain(matterAId);
    expect(claimedJson).not.toContain(proceedingA1Id);
    expect(claimedJson).not.toContain('ملف سري');
    expect(claimedJson).not.toContain('موكل سري');
    expect(claimedJson).not.toContain(storageRoot);
    expect(claimedJson).not.toContain('matterId');
    expect(claimedJson).not.toContain('proceedingId');
    expect(claimedJson).not.toContain('title');

    // FAILED before start -> INTERRUPTED (retryable)
    const denyRes = await postJobProgressRoute(
      makeHelperReq(`/api/documents/scanner/helper/jobs/${claimed.jobId}/progress`, {
        token: paired.deviceToken,
        jsonBody: { batchId: claimed.batchId, leaseId: claimed.leaseId, event: 'FAILED', faultCode: 'CANCELLED', capturedCount: 0, expectedCount: 2 },
      }),
      { params: Promise.resolve({ jobId: claimed.jobId }) }
    );
    expect(denyRes.status).toBe(200);
    const afterDeny = await getScanJob(owner, jobA.jobId, svcOpts);
    expect(afterDeny.state).toBe('INTERRUPTED');
    expect(afterDeny.lastError?.retryable).toBe(true);

    // Re-queue jobA and cancel jobB so only jobA is claimed next
    await cancelScanJob(owner, jobB.jobId, { expectedMatterId: matterAId }, svcOpts);
    await captureScanBatch(owner, jobA.jobId, { expectedJobVersion: afterDeny.version, expectedMatterId: matterAId, expectedProceedingId: proceedingA1Id, pageCount: 2 }, svcOpts);

    const claim2Res = await postJobClaimRoute(
      makeHelperReq('/api/documents/scanner/helper/jobs/claim', {
        token: paired.deviceToken,
        jsonBody: { helperVersion: '1.0.0', protocolVersion: REMOTE_HELPER_PROTOCOL_VERSION, scannerOnline: true, driverAvailable: true },
      })
    );
    expect(claim2Res.status).toBe(200);
    const cl2 = ((await claim2Res.json()) as { ok: true; data: typeof claimed }).data;

    expect(cl2).toMatchObject({ startMode: 'OWNER_REQUEST' });
    expect(cl2).not.toHaveProperty('requestedBySessionId');
    // CAPTURE_STARTING -> CAPTURING
    expect(
      (await postJobProgressRoute(
        makeHelperReq(`/api/documents/scanner/helper/jobs/${cl2.jobId}/progress`, {
          token: paired.deviceToken,
          jsonBody: { batchId: cl2.batchId, leaseId: cl2.leaseId, event: 'CAPTURE_STARTING', capturedCount: 0, expectedCount: 2 },
        }),
        { params: Promise.resolve({ jobId: cl2.jobId }) }
      )).status
    ).toBe(200);

    const png1 = renderSyntheticSheetPng({ pageNumber: 1, totalPages: 2, colorMode: 'GRAYSCALE', source: 'ADF', dpi: 300, paperSize: 'A4' });
    const png2 = renderSyntheticSheetPng({ pageNumber: 2, totalPages: 2, colorMode: 'GRAYSCALE', source: 'ADF', dpi: 300, paperSize: 'A4' });
    const sha1 = sha256Hex(png1);
    const sha2 = sha256Hex(png2);

    // Reject corrupt/fake MIME & pixel-budget-exceeded PNG
    const badMimeRes = await postJobPagesRoute(
      makeHelperReq(`/api/documents/scanner/helper/jobs/${cl2.jobId}/pages`, {
        token: paired.deviceToken,
        binaryBody: Buffer.from('not-an-image'),
        contentType: 'text/plain',
      }),
      { params: Promise.resolve({ jobId: cl2.jobId }) }
    );
    expect(badMimeRes.status).toBe(400);

    const badPixPng = buildOversizedHeaderPng();
    const badPixRes = await postJobPagesRoute(
      makeHelperReq(`/api/documents/scanner/helper/jobs/${cl2.jobId}/pages`, {
        token: paired.deviceToken,
        binaryBody: badPixPng,
        contentType: 'image/png',
        extraHeaders: {
          'x-diwan-lease-id': cl2.leaseId,
          'x-diwan-batch-id': cl2.batchId,
          'x-diwan-page-seq': '1',
          'x-diwan-idempotency-key': `badpix-${runSuffix}`,
          'x-diwan-page-sha256': sha256Hex(badPixPng),
        },
      }),
      { params: Promise.resolve({ jobId: cl2.jobId }) }
    );
    expect([400, 413]).toContain(badPixRes.status);

    // P3-1 regression: real PNG bytes declared as Content-Type: image/jpeg MUST be rejected with 400 CORRUPT_PAGE_BYTES
    const mimeMismatchRes = await postJobPagesRoute(
      makeHelperReq(`/api/documents/scanner/helper/jobs/${cl2.jobId}/pages`, {
        token: paired.deviceToken,
        binaryBody: png1,
        contentType: 'image/jpeg',
        extraHeaders: {
          'x-diwan-lease-id': cl2.leaseId,
          'x-diwan-batch-id': cl2.batchId,
          'x-diwan-page-seq': '1',
          'x-diwan-idempotency-key': `mismatch-${runSuffix}`,
          'x-diwan-page-sha256': sha1,
        },
      }),
      { params: Promise.resolve({ jobId: cl2.jobId }) }
    );
    expect(mimeMismatchRes.status).toBe(400);
    const mimeMismatchBody = (await mimeMismatchRes.json()) as { ok: boolean; code: string };
    expect(mimeMismatchBody.ok).toBe(false);
    expect(mimeMismatchBody.code).toBe('CORRUPT_PAGE_BYTES');

    // Upload pageSeq 2 first, then pageSeq 1 (out of order)
    const up2 = await postJobPagesRoute(
      makeHelperReq(`/api/documents/scanner/helper/jobs/${cl2.jobId}/pages`, {
        token: paired.deviceToken,
        binaryBody: png2,
        contentType: 'image/png',
        extraHeaders: {
          'x-diwan-lease-id': cl2.leaseId,
          'x-diwan-batch-id': cl2.batchId,
          'x-diwan-page-seq': '2',
          'x-diwan-idempotency-key': `page-2-${runSuffix}`,
          'x-diwan-page-sha256': sha2,
        },
      }),
      { params: Promise.resolve({ jobId: cl2.jobId }) }
    );
    expect(up2.status).toBe(200);

    const up1 = await postJobPagesRoute(
      makeHelperReq(`/api/documents/scanner/helper/jobs/${cl2.jobId}/pages`, {
        token: paired.deviceToken,
        binaryBody: png1,
        contentType: 'image/png',
        extraHeaders: {
          'x-diwan-lease-id': cl2.leaseId,
          'x-diwan-batch-id': cl2.batchId,
          'x-diwan-page-seq': '1',
          'x-diwan-idempotency-key': `page-1-${runSuffix}`,
          'x-diwan-page-sha256': sha1,
        },
      }),
      { params: Promise.resolve({ jobId: cl2.jobId }) }
    );
    expect(up1.status).toBe(200);
    const up1Data = ((await up1.json()) as { ok: true; data: { pageId: string; duplicate: boolean } }).data;
    expect(up1Data.duplicate).toBe(false);

    // Idempotent retry -> duplicate: true with same pageId
    const up1Retry = await postJobPagesRoute(
      makeHelperReq(`/api/documents/scanner/helper/jobs/${cl2.jobId}/pages`, {
        token: paired.deviceToken,
        binaryBody: png1,
        contentType: 'image/png',
        extraHeaders: {
          'x-diwan-lease-id': cl2.leaseId,
          'x-diwan-batch-id': cl2.batchId,
          'x-diwan-page-seq': '1',
          'x-diwan-idempotency-key': `page-1-${runSuffix}`,
          'x-diwan-page-sha256': sha1,
        },
      }),
      { params: Promise.resolve({ jobId: cl2.jobId }) }
    );
    expect(up1Retry.status).toBe(200);
    expect(((await up1Retry.json()) as { ok: true; data: { pageId: string; duplicate: boolean } }).data).toEqual({
      pageId: up1Data.pageId,
      duplicate: true,
    });

    // Conflicting same idempotencyKey with different SHA -> 409
    const conflictRes = await postJobPagesRoute(
      makeHelperReq(`/api/documents/scanner/helper/jobs/${cl2.jobId}/pages`, {
        token: paired.deviceToken,
        binaryBody: png2,
        contentType: 'image/png',
        extraHeaders: {
          'x-diwan-lease-id': cl2.leaseId,
          'x-diwan-batch-id': cl2.batchId,
          'x-diwan-page-seq': '1',
          'x-diwan-idempotency-key': `page-1-${runSuffix}`,
          'x-diwan-page-sha256': sha2,
        },
      }),
      { params: Promise.resolve({ jobId: cl2.jobId }) }
    );
    expect(conflictRes.status).toBe(409);

    // COMPLETED sorts pages [1, 2] cleanly into READY_FOR_REVIEW
    expect(
      (await postJobProgressRoute(
        makeHelperReq(`/api/documents/scanner/helper/jobs/${cl2.jobId}/progress`, {
          token: paired.deviceToken,
          jsonBody: { batchId: cl2.batchId, leaseId: cl2.leaseId, event: 'COMPLETED', capturedCount: 2, expectedCount: 2 },
        }),
        { params: Promise.resolve({ jobId: cl2.jobId }) }
      )).status
    ).toBe(200);

    // Session refresh continuity: SAME owner with NEW sessionId can view, rotate, and finalize; other owner gets 403
    const refreshedView = await getScanJob(ownerRefreshed, jobA.jobId, svcOpts);
    expect(refreshedView.state).toBe('READY_FOR_REVIEW');
    expect(refreshedView.pages.map((p) => p.pageNumber)).toEqual([1, 2]);
    expect(refreshedView.pages.map((p) => p.sha256)).toEqual([sha1, sha2]);
    await expect(getScanJob(owner2, jobA.jobId, svcOpts)).rejects.toMatchObject({ statusCode: 403 });

    const rotated = await mutateScanJobPages(
      ownerRefreshed,
      jobA.jobId,
      { action: 'ROTATE', expectedJobVersion: refreshedView.version, expectedPageCount: 2, expectedMatterId: matterAId, expectedProceedingId: proceedingA1Id, pageId: refreshedView.pages[0]!.id, deltaDegrees: 90 },
      svcOpts
    );

    const finalized: FinalizeScanJobResultDTO = await finalizeScanJob(
      ownerRefreshed,
      jobA.jobId,
      {
        expectedJobVersion: rotated.version,
        expectedPageCount: 2,
        expectedMatterId: matterAId,
        expectedProceedingId: proceedingA1Id,
        title: `مستند بعيد مؤكد remote-${runSuffix}`,
        documentType: 'EVIDENCE',
        tags: [],
        originalPresent: 'UNKNOWN',
        sensitivity: 'CONFIDENTIAL',
        confirmed: true,
        confirmDuplicate: false,
        idempotencyKey: `remote-fin-${runSuffix}`,
      },
      svcOpts
    );
    createdDocumentIds.push(finalized.document.id);
    expect(finalized.document.matterId).toBe(matterAId);
    expect(finalized.document.proceedingId).toBe(proceedingA1Id);
    expect(finalized.document.currentVersion?.uploadStatus).toBe('READY');
    expect(finalized.document.currentVersion?.scanStatus).toBe('NOT_SCANNED_POLICY');

    const dlRes = await getDocumentContentRoute(
      makeBrowserReq(`/api/documents/${finalized.document.id}/content?disposition=attachment`, { cookie: ownerCookie }),
      { params: Promise.resolve({ id: finalized.document.id }) }
    );
    expect(dlRes.status).toBe(200);
    const pdfBuf = Buffer.from(await dlRes.arrayBuffer());
    expect(sha256Hex(pdfBuf)).toBe(finalized.document.currentVersion?.sha256);
    expect(inspectAssembledPdfStructure(pdfBuf)).toMatchObject({
      pageCount: 2,
      pageMarkers: [1, 2],
      rotations: [90, 0],
    });

    // Redacted audit payload check
    const audits = await prisma.auditEvent.findMany({
      where: { userId: owner.id, action: { in: ['SCANNER_DEVICE_PAIRED', 'SCANNER_DEVICE_UNPAIRED', 'SCAN_JOB_FINALIZED'] } },
    });
    for (const ev of audits) {
      const s = JSON.stringify(ev.changedFields ?? {});
      expect(s).not.toContain(paired.pairingCode);
      expect(s).not.toContain(paired.claimSecret);
      expect(s).not.toContain(paired.deviceToken);
      expect(s).not.toContain('tokenVerifierHex');
      expect(s).not.toContain('%PDF-');
    }
  });

  it('renews an active ADF capture past 90s without inventing pages or extending the 180s cap', async () => {
    await resetRateLimitFiles();
    const paired = await pairRemoteDeviceViaRoutes(owner, ownerCookie, '203.0.113.69');
    const opts = { storageRoot, origin: trustedOrigin };
    const device = { deviceId: paired.deviceId } as Parameters<typeof claimRemoteScanBatch>[0];
    const job = await createScanJob(owner, {
      pairingId: paired.deviceId, matterId: matterAId, proceedingId: null,
      source: 'ADF', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', duplex: false,
    }, opts);
    await captureScanBatch(owner, job.jobId, {
      expectedJobVersion: job.version, expectedMatterId: matterAId,
      expectedProceedingId: null, pageCount: 10,
    }, opts);
    const start = Date.now();
    const at = (seconds: number) => ({ ...opts, now: new Date(start + 1000 * seconds) });
    const batch = (await claimRemoteScanBatch(device, {
      helperVersion: '1.0.1', protocolVersion: REMOTE_HELPER_PROTOCOL_VERSION,
      scannerOnline: true, driverAvailable: true,
    }, at(0)))!;
    const progress = (event: string, seconds: number) => reportRemoteBatchProgress(device, job.jobId, {
      batchId: batch.batchId, leaseId: batch.leaseId, event, capturedCount: 0, expectedCount: 10,
    }, at(seconds));
    await progress('CAPTURE_STARTING', 1);
    for (const seconds of [21, 41, 61, 81, 101, 121, 141, 161]) {
      const ack = await progress('PROGRESS', seconds);
      expect(ack.state).toBe('CAPTURING');
      expect(ack.leaseExpiresAt).toBe(at(Math.min(seconds + 90, 180)).now.toISOString());
    }
    const pending = await readScannerJobRecord(job.jobId, { storageRoot });
    expect(pending?.remoteBatch?.capturedCount).toBe(0);
    expect(pending?.pages).toHaveLength(0);
    await expect(progress('PROGRESS', 180)).rejects.toMatchObject({ code: 'LEASE_EXPIRED' });
    expect((await readScannerJobRecord(job.jobId, { storageRoot }))?.state).toBe('INTERRUPTED');
  });

  it('scales active ADF capture hard cap to 360s for 20 pages while still enforcing the 90s active-lease TTL', async () => {
    await resetRateLimitFiles();
    const paired = await pairRemoteDeviceViaRoutes(owner, ownerCookie, '203.0.113.85');
    const opts = { storageRoot, origin: trustedOrigin };
    const device = { deviceId: paired.deviceId } as Parameters<typeof claimRemoteScanBatch>[0];

    const job = await createScanJob(owner, {
      pairingId: paired.deviceId, matterId: matterAId, proceedingId: null,
      source: 'ADF', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', duplex: false,
    }, opts);
    await captureScanBatch(owner, job.jobId, {
      expectedJobVersion: job.version, expectedMatterId: matterAId,
      expectedProceedingId: null, pageCount: 20,
    }, opts);
    const start = Date.now();
    const at = (seconds: number) => ({ ...opts, now: new Date(start + 1000 * seconds) });
    const batch = (await claimRemoteScanBatch(device, {
      helperVersion: '1.1.0', protocolVersion: REMOTE_HELPER_PROTOCOL_VERSION,
      scannerOnline: true, driverAvailable: true,
    }, at(0)))!;
    const progress = (event: string, seconds: number) => reportRemoteBatchProgress(device, job.jobId, {
      batchId: batch.batchId, leaseId: batch.leaseId, event, capturedCount: 0, expectedCount: 20,
    }, at(seconds));
    await progress('CAPTURE_STARTING', 1);
    for (const seconds of [21, 41, 61, 81, 101, 121, 141, 161, 181, 201, 221, 241, 261, 281, 301, 321, 341]) {
      const ack = await progress('PROGRESS', seconds);
      expect(ack.state).toBe('CAPTURING');
      expect(ack.leaseExpiresAt).toBe(at(Math.min(seconds + 90, 360)).now.toISOString());
    }
    const pending = await readScannerJobRecord(job.jobId, { storageRoot });
    expect(pending?.remoteBatch?.capturedCount).toBe(0);
    expect(pending?.pages).toHaveLength(0);
    await expect(progress('PROGRESS', 360)).rejects.toMatchObject({ code: 'LEASE_EXPIRED' });
    expect((await readScannerJobRecord(job.jobId, { storageRoot }))?.state).toBe('INTERRUPTED');

    // Separate 20-page batch where renewals stop MUST still expire at the 90s active-lease TTL
    const idleJob = await createScanJob(owner, {
      pairingId: paired.deviceId, matterId: matterAId, proceedingId: null,
      source: 'ADF', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', duplex: false,
    }, opts);
    await captureScanBatch(owner, idleJob.jobId, {
      expectedJobVersion: idleJob.version, expectedMatterId: matterAId,
      expectedProceedingId: null, pageCount: 20,
    }, opts);
    const idleStart = Date.now();
    const idleAt = (seconds: number) => ({ ...opts, now: new Date(idleStart + 1000 * seconds) });
    const idleBatch = (await claimRemoteScanBatch(device, {
      helperVersion: '1.1.0', protocolVersion: REMOTE_HELPER_PROTOCOL_VERSION,
      scannerOnline: true, driverAvailable: true,
    }, idleAt(0)))!;
    const idleProgress = (event: string, seconds: number) => reportRemoteBatchProgress(device, idleJob.jobId, {
      batchId: idleBatch.batchId, leaseId: idleBatch.leaseId, event, capturedCount: 0, expectedCount: 20,
    }, idleAt(seconds));
    const granted = await idleProgress('CAPTURE_STARTING', 1);
    expect(granted.leaseExpiresAt).toBe(idleAt(91).now.toISOString());
    await expect(idleProgress('PROGRESS', 91)).rejects.toMatchObject({ code: 'LEASE_EXPIRED' });
    expect((await readScannerJobRecord(idleJob.jobId, { storageRoot }))?.state).toBe('INTERRUPTED');
  });

  it('rejects oversized >25MiB batch with split guidance, handles lease timeout & late upload, RESTORE_MODE=true 503, and restore-epoch invalidation', async () => {
    await resetRateLimitFiles();
    const paired = await pairRemoteDeviceViaRoutes(owner, ownerCookie, '203.0.113.70');
    const svcOpts = { storageRoot, origin: trustedOrigin };

    const job = await createScanJob(
      owner,
      { pairingId: paired.deviceId, matterId: matterAId, proceedingId: null, source: 'ADF', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', duplex: false },
      svcOpts
    );
    await captureScanBatch(owner, job.jobId, { expectedJobVersion: job.version, expectedMatterId: matterAId, expectedProceedingId: null, pageCount: 2 }, svcOpts);
    const claimed = (await claimRemoteScanBatch(
      { deviceId: paired.deviceId } as Parameters<typeof claimRemoteScanBatch>[0],
      { helperVersion: '1.0.0', protocolVersion: REMOTE_HELPER_PROTOCOL_VERSION, scannerOnline: true, driverAvailable: true },
      svcOpts
    ))!;
    await postJobProgressRoute(
      makeHelperReq(`/api/documents/scanner/helper/jobs/${claimed.jobId}/progress`, {
        token: paired.deviceToken,
        jsonBody: { batchId: claimed.batchId, leaseId: claimed.leaseId, event: 'CAPTURE_STARTING', capturedCount: 0, expectedCount: 2 },
      }),
      { params: Promise.resolve({ jobId: claimed.jobId }) }
    );

    // Oversized > MAX_DOCUMENT_BYTES returns 413 with Arabic split-batch guidance (تقسيم)
    const basePng = renderSyntheticSheetPng({ pageNumber: 1, totalPages: 2, colorMode: 'GRAYSCALE', source: 'ADF', dpi: 300, paperSize: 'A4' });
    const hugePng = padValidPngToSize(basePng, MAX_DOCUMENT_BYTES + 1024);
    const oversizedRes = await postJobPagesRoute(
      makeHelperReq(`/api/documents/scanner/helper/jobs/${claimed.jobId}/pages`, {
        token: paired.deviceToken,
        binaryBody: hugePng,
        contentType: 'image/png',
        extraHeaders: {
          'x-diwan-lease-id': claimed.leaseId,
          'x-diwan-batch-id': claimed.batchId,
          'x-diwan-page-seq': '1',
          'x-diwan-idempotency-key': `huge-1-${runSuffix}`,
          'x-diwan-page-sha256': sha256Hex(hugePng),
        },
      }),
      { params: Promise.resolve({ jobId: claimed.jobId }) }
    );
    expect(oversizedRes.status).toBe(413);
    const oversizedBody = (await oversizedRes.json()) as { code: string; error: string };
    expect(oversizedBody.code).toBe('PAYLOAD_TOO_LARGE');
    expect(oversizedBody.error).toContain('تقسيم');

    // Lease timeout moves job to INTERRUPTED without auto-requeue; late upload rejected with 409
    const stored = (await readScannerJobRecord(job.jobId, { storageRoot }))!;
    await writeScannerJobRecord(
      {
        ...stored,
        remoteBatch: {
          ...stored.remoteBatch!,
          leaseExpiresAt: new Date(Date.now() - 10_000).toISOString(),
        },
      },
      { storageRoot }
    );
    const rec = await reconcileRemoteHelperJobs({ storageRoot, db: prisma, onlyJobId: job.jobId });
    expect(rec.interruptedCount).toBe(1);
    const afterTimeout = await readScannerJobRecord(job.jobId, { storageRoot });
    expect(afterTimeout?.state).toBe('INTERRUPTED');
    expect(afterTimeout?.remoteBatch).toBeNull();

    const lateUp = await postJobPagesRoute(
      makeHelperReq(`/api/documents/scanner/helper/jobs/${claimed.jobId}/pages`, {
        token: paired.deviceToken,
        binaryBody: basePng,
        contentType: 'image/png',
        extraHeaders: {
          'x-diwan-lease-id': claimed.leaseId,
          'x-diwan-batch-id': claimed.batchId,
          'x-diwan-page-seq': '1',
          'x-diwan-idempotency-key': `late-1-${runSuffix}`,
          'x-diwan-page-sha256': sha256Hex(basePng),
        },
      }),
      { params: Promise.resolve({ jobId: claimed.jobId }) }
    );
    expect(lateUp.status).toBe(409);

    // Re-queue a fresh batch so restore epoch test also verifies queued job reconciliation
    await captureScanBatch(owner, job.jobId, { expectedJobVersion: afterTimeout!.version, expectedMatterId: matterAId, expectedProceedingId: null, pageCount: 1 }, svcOpts);

    // RESTORE_MODE=true -> 503 RESTORE_MODE_ACTIVE
    process.env.RESTORE_MODE = 'true';
    try {
      const rmHb = await postHeartbeatRoute(
        makeHelperReq('/api/documents/scanner/helper/heartbeat', {
          token: paired.deviceToken,
          jsonBody: { helperVersion: '1.0.0', protocolVersion: REMOTE_HELPER_PROTOCOL_VERSION, scannerOnline: true, driverAvailable: true },
        })
      );
      expect(rmHb.status).toBe(503);
      expect(((await rmHb.json()) as { code: string }).code).toBe('RESTORE_MODE_ACTIVE');
    } finally {
      delete process.env.RESTORE_MODE;
    }

    // Changing dbRestoreEpoch via a new restore_verification_record invalidates device token (401 DEVICE_INVALIDATED_BY_RESTORE)
    const restoreId = crypto.randomUUID();
    createdRestoreIds.push(restoreId);
    await prisma.restoreVerificationRecord.create({
      data: {
        id: restoreId,
        drillId: `t20r-epoch-${runSuffix}`,
        backupId: `t20r-bkp-${runSuffix}`,
      },
    });

    const postRestoreHb = await postHeartbeatRoute(
      makeHelperReq('/api/documents/scanner/helper/heartbeat', {
        token: paired.deviceToken,
        jsonBody: { helperVersion: '1.0.0', protocolVersion: REMOTE_HELPER_PROTOCOL_VERSION, scannerOnline: true, driverAvailable: true },
      })
    );
    expect(postRestoreHb.status).toBe(401);
    expect(((await postRestoreHb.json()) as { code: string }).code).toBe('DEVICE_INVALIDATED_BY_RESTORE');

    const postRestoreRec = await reconcileRemoteHelperJobs({ storageRoot, db: prisma, onlyJobId: job.jobId });
    expect(postRestoreRec.interruptedCount).toBe(1);
    expect((await readScannerJobRecord(job.jobId, { storageRoot }))?.state).toBe('INTERRUPTED');
  });

  it('P2 regression: bogus pairing codes without challengeId never lock innocent OPEN challenges and spoofed proxy headers collapse to direct', async () => {
    await resetRateLimitFiles();

    const prevTrustProxy = process.env.SCANNER_TRUST_PROXY_HEADERS;
    delete process.env.SCANNER_TRUST_PROXY_HEADERS;
    try {
      const spoofedReq1 = makeHelperReq('/api/documents/scanner/helper/pair/claim', {
        clientIp: '198.51.100.10',
        extraHeaders: { 'x-forwarded-for': '203.0.113.10' },
      });
      const spoofedReq2 = makeHelperReq('/api/documents/scanner/helper/pair/claim', {
        clientIp: '198.51.100.20',
        extraHeaders: { 'x-forwarded-for': '203.0.113.20' },
      });
      const meta1 = assertRemoteHelperRequest(spoofedReq1);
      const meta2 = assertRemoteHelperRequest(spoofedReq2);
      expect(meta1.clientKey).toBe(`${trustedOrigin}:direct`);
      expect(meta2.clientKey).toBe(`${trustedOrigin}:direct`);
    } finally {
      if (prevTrustProxy === undefined) delete process.env.SCANNER_TRUST_PROXY_HEADERS;
      else process.env.SCANNER_TRUST_PROXY_HEADERS = prevTrustProxy;
    }

    // Create innocent OPEN challenge
    const innocentRes = await postChallengeRoute(
      makeBrowserReq('/api/documents/scanner/remote/pairing/challenge', {
        method: 'POST',
        cookie: ownerCookie,
        body: { displayName: `Innocent PC ${runSuffix}` },
      })
    );
    expect(innocentRes.status).toBe(201);
    const innocent = ((await innocentRes.json()) as {
      success: true;
      data: { challengeId: string; pairingCode: string };
    }).data;

    // 6 bogus pairing codes WITHOUT challengeId using distinct clientKeys (6 + 1 valid = 7 <= 10 origin cap)
    for (let i = 0; i < 6; i++) {
      await expect(
        claimRemotePairingChallenge(
          {
            pairingCode: `ZZZZ-YYYY-XXX${'234567'[i]}`,
            deviceLabel: `Scanner Probe ${i}`,
            helperVersion: '1.0.0',
            protocolVersion: REMOTE_HELPER_PROTOCOL_VERSION,
          },
          { origin: trustedOrigin, storageRoot, clientKey: `${trustedOrigin}:p2-bogus-${runSuffix}-${i}` }
        )
      ).rejects.toMatchObject({ statusCode: 403 });
    }

    // Innocent OPEN challenge must remain untouched at attempts === 0
    const innocentAfter = await readRemoteChallengeRecord(innocent.challengeId, { storageRoot });
    expect(innocentAfter?.status).toBe('OPEN');
    expect(innocentAfter?.attempts).toBe(0);

    // Innocent challenge is still claimable with its valid pairingCode (7th origin call <= 10)
    const validClaim = await claimRemotePairingChallenge(
      {
        pairingCode: innocent.pairingCode,
        deviceLabel: `Legitimate PC ${runSuffix}`,
        helperVersion: '1.0.0',
        protocolVersion: REMOTE_HELPER_PROTOCOL_VERSION,
      },
      { origin: trustedOrigin, storageRoot, clientKey: `${trustedOrigin}:p2-valid-${runSuffix}` }
    );
    expect(validClaim.challengeId).toBe(innocent.challengeId);
    expect(validClaim.confirmationCode).toMatch(/^[A-Z2-9]{3}-[A-Z2-9]{3}$/);

    // Reject so no open/pending challenge lingers
    const rejectInnocent = await postConfirmRoute(
      makeBrowserReq('/api/documents/scanner/remote/pairing/confirm', {
        method: 'POST',
        cookie: ownerCookie,
        body: { challengeId: innocent.challengeId, action: 'REJECT' },
      })
    );
    expect(rejectInnocent.status).toBe(200);
  });

  it('rejects a direct start when the staging job expires between claim and worker launch', async () => {
    await resetRateLimitFiles();
    const paired = await pairRemoteDeviceViaRoutes(owner, ownerCookie, '203.0.113.84');
    const opts = { storageRoot, origin: trustedOrigin };
    const device = { deviceId: paired.deviceId } as Parameters<typeof claimRemoteScanBatch>[0];
    const job = await createScanJob(owner, {
      pairingId: paired.deviceId, matterId: matterAId, proceedingId: null,
      source: 'ADF', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', duplex: false,
    }, opts);
    await captureScanBatch(owner, job.jobId, {
      expectedJobVersion: job.version, expectedMatterId: matterAId, expectedProceedingId: null, pageCount: 35,
    }, opts);
    const queued = (await readScannerJobRecord(job.jobId, { storageRoot }))!;
    const expiry = new Date(Date.now() + 30_000);
    await writeScannerJobRecord({ ...queued, expiresAt: expiry.toISOString() }, { storageRoot });
    const batch = (await claimRemoteScanBatch(device, {
      helperVersion: '1.2.0', protocolVersion: REMOTE_HELPER_PROTOCOL_VERSION, scannerOnline: true, driverAvailable: true,
    }, opts))!;
    expect(Date.parse(batch.leaseExpiresAt)).toBeGreaterThan(expiry.getTime());
    await expect(reportRemoteBatchProgress(device, job.jobId, {
      batchId: batch.batchId, leaseId: batch.leaseId, event: 'CAPTURE_STARTING',
    }, { ...opts, now: expiry })).rejects.toMatchObject({ code: 'LEASE_EXPIRED' });
    expect((await readScannerJobRecord(job.jobId, { storageRoot }))?.state).toBe('INTERRUPTED');
    await cancelScanJob(owner, job.jobId, { expectedMatterId: matterAId }, opts);
  });

  it('does not start a claimed batch after owner session expiry or a stale request', async () => {
    await resetRateLimitFiles();
    const paired = await pairRemoteDeviceViaRoutes(owner, ownerCookie, '203.0.113.83');
    const opts = { storageRoot, origin: trustedOrigin };
    const device = { deviceId: paired.deviceId } as Parameters<typeof claimRemoteScanBatch>[0];
    const claim = { helperVersion: '1.2.0', protocolVersion: REMOTE_HELPER_PROTOCOL_VERSION, scannerOnline: true, driverAvailable: true };
    const job = await createScanJob(owner, {
      pairingId: paired.deviceId, matterId: matterAId, proceedingId: null,
      source: 'ADF', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', duplex: false,
    }, opts);
    const queue = (version: number) => captureScanBatch(owner, job.jobId, {
      expectedJobVersion: version, expectedMatterId: matterAId, expectedProceedingId: null, pageCount: 35,
    }, opts);
    await queue(job.version);
    await expect(claimRemoteScanBatch(device, { ...claim, protocolVersion: 1 }, opts)).rejects.toMatchObject({ code: 'INCOMPATIBLE_PROTOCOL' });
    const batch = (await claimRemoteScanBatch(device, claim, opts))!;
    const session = await prisma.session.findUniqueOrThrow({ where: { id: owner.sessionId } });
    try {
      await prisma.session.update({ where: { id: owner.sessionId }, data: { expiresAt: new Date(0) } });
      await expect(reportRemoteBatchProgress(device, job.jobId, {
        batchId: batch.batchId, leaseId: batch.leaseId, event: 'CAPTURE_STARTING',
      }, opts)).rejects.toMatchObject({ code: 'LEASE_EXPIRED' });
    } finally {
      await prisma.session.update({ where: { id: owner.sessionId }, data: { expiresAt: session.expiresAt } });
    }
    const interrupted = await getScanJob(owner, job.jobId, opts);
    expect(interrupted.state).toBe('INTERRUPTED');
    await queue(interrupted.version);
    const later = { ...opts, now: new Date(Date.now() + 91_000) };
    expect(await claimRemoteScanBatch(device, claim, later)).toBeNull();
    expect((await getScanJob(owner, job.jobId, opts)).pages).toHaveLength(0);
    await cancelScanJob(owner, job.jobId, { expectedMatterId: matterAId }, opts);
  });

  it.each([[20], [35, 15]].map(batches => ({ batches, total: batches.reduce((a, b) => a + b, 0) })))('finalizes $total JPEG pages from $batches in one ordered PDF without recompression and enforces cross-actor 403', async ({ batches, total }) => {
    await resetRateLimitFiles();
    const paired = await pairRemoteDeviceViaRoutes(owner, ownerCookie, '203.0.113.80');
    const svcOpts = { storageRoot, origin: trustedOrigin };

    const makeDistinctRgbJpeg = (seq: number): Buffer => {
      const base = buildSyntheticJpeg(0x1100 + seq);
      const comment = Buffer.from(`BATCH-${total}-RGB-${seq}`, 'ascii');
      const comHeader = Buffer.alloc(4);
      comHeader[0] = 0xff;
      comHeader[1] = 0xfe;
      comHeader.writeUInt16BE(comment.byteLength + 2, 2);
      return Buffer.concat([base.subarray(0, 2), comHeader, comment, base.subarray(2)]);
    };

    const job = await createScanJob(
      owner,
      { pairingId: paired.deviceId, matterId: matterAId, proceedingId: proceedingA1Id, source: 'ADF', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', duplex: false },
      svcOpts
    );
    const expectedShas: string[] = [];
    const expectedColorSpaces: string[] = [];
    let ready = job;
    for (const count of batches) {
      await captureScanBatch(
        owner,
        job.jobId,
        { expectedJobVersion: ready.version, expectedMatterId: matterAId, expectedProceedingId: proceedingA1Id, pageCount: count },
        svcOpts
      );

      const claimed = (await claimRemoteScanBatch(
        { deviceId: paired.deviceId } as Parameters<typeof claimRemoteScanBatch>[0],
        { helperVersion: '1.1.0', protocolVersion: REMOTE_HELPER_PROTOCOL_VERSION, scannerOnline: true, driverAvailable: true },
        svcOpts
      ))!;
      expect(claimed.remainingByteBudget).toBeDefined();
      expect(claimed.remainingByteBudget!).toBeGreaterThan(0);
      expect(claimed.remainingByteBudget!).toBeLessThan(MAX_DOCUMENT_BYTES);

      expect(
        (await postJobProgressRoute(
          makeHelperReq(`/api/documents/scanner/helper/jobs/${claimed.jobId}/progress`, {
            token: paired.deviceToken,
            jsonBody: { batchId: claimed.batchId, leaseId: claimed.leaseId, event: 'CAPTURE_STARTING', capturedCount: 0, expectedCount: count },
          }),
          { params: Promise.resolve({ jobId: claimed.jobId }) }
        )).status
      ).toBe(200);

      for (let slot = 1; slot <= count; slot++) {
        const seq = expectedShas.length + 1;
        const isGray = seq % 2 === 1;
        const jpegBytes = isGray
          ? buildSyntheticJpeg(`BATCH-${total}-GRAY-${seq}`)
          : makeDistinctRgbJpeg(seq);
        const sha = sha256Hex(jpegBytes);
        expectedShas.push(sha);
        expectedColorSpaces.push(isGray ? '/DeviceGray' : '/DeviceRGB');

        const upRes = await postJobPagesRoute(
          makeHelperReq(`/api/documents/scanner/helper/jobs/${claimed.jobId}/pages`, {
            token: paired.deviceToken,
            binaryBody: jpegBytes,
            contentType: 'image/jpeg',
            extraHeaders: {
              'x-diwan-lease-id': claimed.leaseId,
              'x-diwan-batch-id': claimed.batchId,
              'x-diwan-page-seq': String(slot),
              'x-diwan-idempotency-key': `jpeg${total}-${runSuffix}-${seq}`,
              'x-diwan-page-sha256': sha,
            },
          }),
          { params: Promise.resolve({ jobId: claimed.jobId }) }
        );
        expect(upRes.status).toBe(200);
      }

      expect(
        (await postJobProgressRoute(
          makeHelperReq(`/api/documents/scanner/helper/jobs/${claimed.jobId}/progress`, {
            token: paired.deviceToken,
            jsonBody: { batchId: claimed.batchId, leaseId: claimed.leaseId, event: 'COMPLETED', capturedCount: count, expectedCount: count },
          }),
          { params: Promise.resolve({ jobId: claimed.jobId }) }
        )).status
      ).toBe(200);

      ready = await getScanJob(owner, job.jobId, svcOpts);
      expect(ready.pages).toHaveLength(expectedShas.length);
    }
    expect(ready.state).toBe('READY_FOR_REVIEW');
    expect(ready.pages.map((p) => p.pageNumber)).toEqual(Array.from({ length: total }, (_, i) => i + 1));
    await expect(getScanJob(owner2, job.jobId, svcOpts)).rejects.toMatchObject({ statusCode: 403 });

    const finalized = await finalizeScanJob(
      owner,
      job.jobId,
      {
        expectedJobVersion: ready.version,
        expectedPageCount: total,
        expectedMatterId: matterAId,
        expectedProceedingId: proceedingA1Id,
        title: `دفعة ${total} صفحة JPEG ${runSuffix}`,
        documentType: 'EVIDENCE',
        tags: [],
        originalPresent: 'UNKNOWN',
        sensitivity: 'CONFIDENTIAL',
        confirmed: true,
        confirmDuplicate: false,
        idempotencyKey: `jpeg${total}-fin-${runSuffix}`,
      },
      svcOpts
    );
    createdDocumentIds.push(finalized.document.id);

    const dlRes = await getDocumentContentRoute(
      makeBrowserReq(`/api/documents/${finalized.document.id}/content?disposition=attachment`, { cookie: ownerCookie }),
      { params: Promise.resolve({ id: finalized.document.id }) }
    );
    expect(dlRes.status).toBe(200);
    const pdfBuf = Buffer.from(await dlRes.arrayBuffer());
    expect(sha256Hex(pdfBuf)).toBe(finalized.document.currentVersion?.sha256);
    expect(inspectAssembledPdfStructure(pdfBuf)).toMatchObject({
      pageCount: total,
      pageMarkers: Array.from({ length: total }, (_, i) => i + 1),
      filters: Array.from({ length: total }, () => '/DCTDecode'),
      colorSpaces: expectedColorSpaces,
      imageStreamSha256s: expectedShas,
    });

    const otherDl = await getDocumentContentRoute(
      makeBrowserReq(`/api/documents/${finalized.document.id}/content?disposition=attachment`, { cookie: maintainerCookie }),
      { params: Promise.resolve({ id: finalized.document.id }) }
    );
    expect(otherDl.status).toBe(403);
  });

  it('uploads and finalizes a monochrome 1-bpp remote PNG as /BitsPerComponent 1 /DeviceGray with cross-actor 403', async () => {
    await resetRateLimitFiles();
    const paired = await pairRemoteDeviceViaRoutes(owner, ownerCookie, '203.0.113.81');
    const svcOpts = { storageRoot, origin: trustedOrigin };
    const { deflateSync } = await import('node:zlib');

    const w = 133;
    const h = 80;
    const rowBytes = Math.ceil(w / 8);
    const raw = Buffer.alloc(h * (1 + rowBytes));
    for (let y = 0; y < h; y++) {
      raw[y * (1 + rowBytes)] = 0;
      for (let x = 0; x < w; x++) {
        if (!(x % 16 === 0 || y % 12 === 0)) {
          raw[y * (1 + rowBytes) + 1 + (x >> 3)]! |= 1 << (7 - (x & 7));
        }
      }
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 1; // 1-bpp
    ihdr[9] = 0; // grayscale
    const monoPng = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      makePngChunk('IHDR', ihdr),
      makePngChunk('IDAT', deflateSync(raw)),
      makePngChunk('IEND', Buffer.alloc(0)),
    ]);

    const job = await createScanJob(
      owner,
      { pairingId: paired.deviceId, matterId: matterAId, proceedingId: null, source: 'FLATBED', colorMode: 'MONOCHROME', dpi: 300, paperSize: 'A4', duplex: false },
      svcOpts
    );
    await captureScanBatch(
      owner,
      job.jobId,
      { expectedJobVersion: job.version, expectedMatterId: matterAId, expectedProceedingId: null, pageCount: 1 },
      svcOpts
    );
    const claimed = (await claimRemoteScanBatch(
      { deviceId: paired.deviceId } as Parameters<typeof claimRemoteScanBatch>[0],
      { helperVersion: '1.1.0', protocolVersion: REMOTE_HELPER_PROTOCOL_VERSION, scannerOnline: true, driverAvailable: true },
      svcOpts
    ))!;

    expect(
      (await postJobProgressRoute(
        makeHelperReq(`/api/documents/scanner/helper/jobs/${claimed.jobId}/progress`, {
          token: paired.deviceToken,
          jsonBody: { batchId: claimed.batchId, leaseId: claimed.leaseId, event: 'CAPTURE_STARTING', capturedCount: 0, expectedCount: 1 },
        }),
        { params: Promise.resolve({ jobId: claimed.jobId }) }
      )).status
    ).toBe(200);

    const upMono = await postJobPagesRoute(
      makeHelperReq(`/api/documents/scanner/helper/jobs/${claimed.jobId}/pages`, {
        token: paired.deviceToken,
        binaryBody: monoPng,
        contentType: 'image/png',
        extraHeaders: {
          'x-diwan-lease-id': claimed.leaseId,
          'x-diwan-batch-id': claimed.batchId,
          'x-diwan-page-seq': '1',
          'x-diwan-idempotency-key': `mono1bpp-${runSuffix}`,
          'x-diwan-page-sha256': sha256Hex(monoPng),
        },
      }),
      { params: Promise.resolve({ jobId: claimed.jobId }) }
    );
    expect(upMono.status).toBe(200);

    expect(
      (await postJobProgressRoute(
        makeHelperReq(`/api/documents/scanner/helper/jobs/${claimed.jobId}/progress`, {
          token: paired.deviceToken,
          jsonBody: { batchId: claimed.batchId, leaseId: claimed.leaseId, event: 'COMPLETED', capturedCount: 1, expectedCount: 1 },
        }),
        { params: Promise.resolve({ jobId: claimed.jobId }) }
      )).status
    ).toBe(200);

    const ready = await getScanJob(owner, job.jobId, svcOpts);
    const finalized = await finalizeScanJob(
      owner,
      job.jobId,
      {
        expectedJobVersion: ready.version,
        expectedPageCount: 1,
        expectedMatterId: matterAId,
        expectedProceedingId: null,
        title: `صفحة أحادية اللون 1bpp ${runSuffix}`,
        documentType: 'EVIDENCE',
        tags: [],
        originalPresent: 'UNKNOWN',
        sensitivity: 'CONFIDENTIAL',
        confirmed: true,
        confirmDuplicate: false,
        idempotencyKey: `mono1bpp-fin-${runSuffix}`,
      },
      svcOpts
    );
    createdDocumentIds.push(finalized.document.id);

    const dlRes = await getDocumentContentRoute(
      makeBrowserReq(`/api/documents/${finalized.document.id}/content?disposition=attachment`, { cookie: ownerCookie }),
      { params: Promise.resolve({ id: finalized.document.id }) }
    );
    expect(dlRes.status).toBe(200);
    const pdfBuf = Buffer.from(await dlRes.arrayBuffer());
    expect(pdfBuf.subarray(0, 8).toString('ascii')).toBe('%PDF-1.4');
    expect(inspectAssembledPdfStructure(pdfBuf)).toMatchObject({
      pageCount: 1,
      bitsPerComponents: [1],
      colorSpaces: ['/DeviceGray'],
    });

    await expect(getScanJob(owner2, job.jobId, svcOpts)).rejects.toMatchObject({ statusCode: 403 });

    const otherDl = await getDocumentContentRoute(
      makeBrowserReq(`/api/documents/${finalized.document.id}/content?disposition=attachment`, { cookie: maintainerCookie }),
      { params: Promise.resolve({ id: finalized.document.id }) }
    );
    expect(otherDl.status).toBe(403);
  });

  it('enforces aggregate PDF-overhead boundary with 413 OVERSIZED_PAGE and keeps prior pages intact in READY_FOR_REVIEW to finalize after deleting one page', async () => {
    await resetRateLimitFiles();
    const paired = await pairRemoteDeviceViaRoutes(owner, ownerCookie, '203.0.113.82');
    const svcOpts = { storageRoot, origin: trustedOrigin };

    const job = await createScanJob(
      owner,
      { pairingId: paired.deviceId, matterId: matterAId, proceedingId: null, source: 'ADF', colorMode: 'GRAYSCALE', dpi: 300, paperSize: 'A4', duplex: false },
      svcOpts
    );
    await captureScanBatch(
      owner,
      job.jobId,
      { expectedJobVersion: job.version, expectedMatterId: matterAId, expectedProceedingId: null, pageCount: 2 },
      svcOpts
    );
    const c1 = (await claimRemoteScanBatch(
      { deviceId: paired.deviceId } as Parameters<typeof claimRemoteScanBatch>[0],
      { helperVersion: '1.1.0', protocolVersion: REMOTE_HELPER_PROTOCOL_VERSION, scannerOnline: true, driverAvailable: true },
      svcOpts
    ))!;
    expect(
      (await postJobProgressRoute(
        makeHelperReq(`/api/documents/scanner/helper/jobs/${c1.jobId}/progress`, {
          token: paired.deviceToken,
          jsonBody: { batchId: c1.batchId, leaseId: c1.leaseId, event: 'CAPTURE_STARTING', capturedCount: 0, expectedCount: 2 },
        }),
        { params: Promise.resolve({ jobId: c1.jobId }) }
      )).status
    ).toBe(200);

    // Seed two accepted pages leaving 4,000 bytes raw slack (fits overhead for 2 pages = 2,560 B).
    const base1 = renderSyntheticSheetPng({ pageNumber: 1, totalPages: 3, colorMode: 'GRAYSCALE', source: 'ADF', dpi: 300, paperSize: 'A4' });
    const base2 = renderSyntheticSheetPng({ pageNumber: 2, totalPages: 3, colorMode: 'GRAYSCALE', source: 'ADF', dpi: 300, paperSize: 'A4' });
    const halfTarget = Math.floor(MAX_DOCUMENT_BYTES / 2) - 2000;
    const p1 = padValidPngToSize(base1, halfTarget);
    const p2 = padValidPngToSize(base2, halfTarget);
    expect(p1.byteLength + p2.byteLength + estimatePdfAssemblyOverheadBytes(2)).toBeLessThanOrEqual(MAX_DOCUMENT_BYTES);

    for (const [seq, buf] of [[1, p1], [2, p2]] as const) {
      const r = await postJobPagesRoute(
        makeHelperReq(`/api/documents/scanner/helper/jobs/${c1.jobId}/pages`, {
          token: paired.deviceToken,
          binaryBody: buf,
          contentType: 'image/png',
          extraHeaders: {
            'x-diwan-lease-id': c1.leaseId,
            'x-diwan-batch-id': c1.batchId,
            'x-diwan-page-seq': String(seq),
            'x-diwan-idempotency-key': `ovh-b1-${runSuffix}-${seq}`,
            'x-diwan-page-sha256': sha256Hex(buf),
          },
        }),
        { params: Promise.resolve({ jobId: c1.jobId }) }
      );
      expect(r.status).toBe(200);
    }

    expect(
      (await postJobProgressRoute(
        makeHelperReq(`/api/documents/scanner/helper/jobs/${c1.jobId}/progress`, {
          token: paired.deviceToken,
          jsonBody: { batchId: c1.batchId, leaseId: c1.leaseId, event: 'COMPLETED', capturedCount: 2, expectedCount: 2 },
        }),
        { params: Promise.resolve({ jobId: c1.jobId }) }
      )).status
    ).toBe(200);

    const afterB1 = await getScanJob(owner, job.jobId, svcOpts);
    expect(afterB1.state).toBe('READY_FOR_REVIEW');
    expect(afterB1.pages).toHaveLength(2);

    // Queue batch 2 for page 3: raw p1+p2+p3 < MAX_DOCUMENT_BYTES, yet adding estimatePdfAssemblyOverheadBytes(3) exceeds MAX_DOCUMENT_BYTES.
    const rawSlack = MAX_DOCUMENT_BYTES - afterB1.totalPageBytes;
    const overhead3 = estimatePdfAssemblyOverheadBytes(3);
    const p3Base = renderSyntheticSheetPng({ pageNumber: 3, totalPages: 3, colorMode: 'GRAYSCALE', source: 'ADF', dpi: 300, paperSize: 'A4' });
    const p3Target = rawSlack - 1000;
    const p3 = padValidPngToSize(p3Base, p3Target);
    expect(p3.byteLength).toBeLessThan(rawSlack);
    expect(afterB1.totalPageBytes + p3.byteLength + overhead3).toBeGreaterThan(MAX_DOCUMENT_BYTES);

    await captureScanBatch(
      owner,
      job.jobId,
      { expectedJobVersion: afterB1.version, expectedMatterId: matterAId, expectedProceedingId: null, pageCount: 1 },
      svcOpts
    );
    const c2 = (await claimRemoteScanBatch(
      { deviceId: paired.deviceId } as Parameters<typeof claimRemoteScanBatch>[0],
      { helperVersion: '1.1.0', protocolVersion: REMOTE_HELPER_PROTOCOL_VERSION, scannerOnline: true, driverAvailable: true },
      svcOpts
    ))!;
    expect(c2.remainingByteBudget).toBe(Math.max(0, rawSlack - overhead3));

    expect(
      (await postJobProgressRoute(
        makeHelperReq(`/api/documents/scanner/helper/jobs/${c2.jobId}/progress`, {
          token: paired.deviceToken,
          jsonBody: { batchId: c2.batchId, leaseId: c2.leaseId, event: 'CAPTURE_STARTING', capturedCount: 0, expectedCount: 1 },
        }),
        { params: Promise.resolve({ jobId: c2.jobId }) }
      )).status
    ).toBe(200);

    const ovhRes = await postJobPagesRoute(
      makeHelperReq(`/api/documents/scanner/helper/jobs/${c2.jobId}/pages`, {
        token: paired.deviceToken,
        binaryBody: p3,
        contentType: 'image/png',
        extraHeaders: {
          'x-diwan-lease-id': c2.leaseId,
          'x-diwan-batch-id': c2.batchId,
          'x-diwan-page-seq': '1',
          'x-diwan-idempotency-key': `ovh-b2-${runSuffix}-1`,
          'x-diwan-page-sha256': sha256Hex(p3),
        },
      }),
      { params: Promise.resolve({ jobId: c2.jobId }) }
    );
    expect(ovhRes.status).toBe(413);
    const ovhBody = (await ovhRes.json()) as { code: string; faultCode?: string; error: string };
    expect(ovhBody.code).toBe('PAYLOAD_TOO_LARGE');
    expect(ovhBody.faultCode).toBe('OVERSIZED_PAGE');
    expect(ovhBody.error).toContain('تقسيم');

    // Helper reports FAILED with OVERSIZED_PAGE; previously accepted pages MUST remain intact in READY_FOR_REVIEW.
    expect(
      (await postJobProgressRoute(
        makeHelperReq(`/api/documents/scanner/helper/jobs/${c2.jobId}/progress`, {
          token: paired.deviceToken,
          jsonBody: { batchId: c2.batchId, leaseId: c2.leaseId, event: 'FAILED', capturedCount: 0, expectedCount: 1, faultCode: 'OVERSIZED_PAGE', messageAr: ovhBody.error },
        }),
        { params: Promise.resolve({ jobId: c2.jobId }) }
      )).status
    ).toBe(200);

    const afterOvh = await getScanJob(owner, job.jobId, svcOpts);
    expect(afterOvh.state).toBe('READY_FOR_REVIEW');
    expect(afterOvh.pages.map((p) => p.sha256)).toEqual([sha256Hex(p1), sha256Hex(p2)]);

    const afterDelete = await mutateScanJobPages(
      owner,
      job.jobId,
      {
        action: 'DELETE',
        expectedJobVersion: afterOvh.version,
        expectedPageCount: 2,
        expectedMatterId: matterAId,
        expectedProceedingId: null,
        pageId: afterOvh.pages[1]!.id,
      },
      svcOpts
    );
    expect(afterDelete.pages).toHaveLength(1);
    expect(afterDelete.state).toBe('READY_FOR_REVIEW');

    const finalized = await finalizeScanJob(
      owner,
      job.jobId,
      {
        expectedJobVersion: afterDelete.version,
        expectedPageCount: 1,
        expectedMatterId: matterAId,
        expectedProceedingId: null,
        title: `استرداد بعد تجاوز حد PDF ${runSuffix}`,
        documentType: 'EVIDENCE',
        tags: [],
        originalPresent: 'UNKNOWN',
        sensitivity: 'CONFIDENTIAL',
        confirmed: true,
        confirmDuplicate: false,
        idempotencyKey: `ovh-fin-${runSuffix}`,
      },
      svcOpts
    );
    createdDocumentIds.push(finalized.document.id);
    expect(finalized.document.currentVersion?.uploadStatus).toBe('READY');
  });

  it('handles >=120 concurrent HTTP polls across helper state transitions with zero false 404s, enforces 403/404 boundaries, and blocks late ops after cancel', async () => {
    await resetRateLimitFiles();
    const paired = await pairRemoteDeviceViaRoutes(owner, ownerCookie, '203.0.113.83');
    const svcOpts = { storageRoot, origin: trustedOrigin };

    const job = await createScanJob(
      owner,
      {
        pairingId: paired.deviceId,
        matterId: matterAId,
        proceedingId: proceedingA1Id,
        source: 'ADF',
        colorMode: 'GRAYSCALE',
        dpi: 300,
        paperSize: 'A4',
        duplex: false,
      },
      svcOpts
    );
    const queued = await captureScanBatch(
      owner,
      job.jobId,
      {
        expectedJobVersion: job.version,
        expectedMatterId: matterAId,
        expectedProceedingId: proceedingA1Id,
        pageCount: 5,
      },
      svcOpts
    );
    expect(queued.state).toBe('QUEUED_FOR_HELPER');
    const initialVersion = queued.version;

    const ownerStatuses: number[] = [];
    const ownerBusyCodes: string[] = [];
    const ownerVersions: number[] = [];
    const ownerPageCounts: number[] = [];
    const ownerStates: string[] = [];
    const owner2Statuses: number[] = [];
    const maintStatuses: number[] = [];
    const allowedStates = new Set([
      'QUEUED_FOR_HELPER',
      'AWAITING_CAPTURE_START',
      'CAPTURING',
      'READY_FOR_REVIEW',
    ]);

    const runPollWave = async (ownerCount: number, unauthCount: number): Promise<void> => {
      const ownerPolls = Array.from({ length: ownerCount }, async () => {
        const res = await getJobRoute(
          makeBrowserReq(`/api/documents/scanner/jobs/${job.jobId}`, { cookie: ownerCookie }),
          { params: Promise.resolve({ jobId: job.jobId }) }
        );
        ownerStatuses.push(res.status);
        if (res.status === 200) {
          const body = (await res.json()) as {
            success: true;
            data: { state: string; version: number; pages: unknown[] };
          };
          expect(allowedStates.has(body.data.state)).toBe(true);
          expect(Number.isInteger(body.data.version)).toBe(true);
          expect(body.data.version).toBeGreaterThanOrEqual(initialVersion);
          expect(body.data.pages.length).toBeGreaterThanOrEqual(0);
          expect(body.data.pages.length).toBeLessThanOrEqual(5);
          ownerVersions.push(body.data.version);
          ownerPageCounts.push(body.data.pages.length);
          ownerStates.push(body.data.state);
        } else if (res.status === 503) {
          const errBody = (await res.json()) as { code?: string };
          ownerBusyCodes.push(errBody.code ?? '');
        }
      });

      const owner2Polls = Array.from({ length: unauthCount }, async () => {
        const res = await getJobRoute(
          makeBrowserReq(`/api/documents/scanner/jobs/${job.jobId}`, { cookie: owner2Cookie }),
          { params: Promise.resolve({ jobId: job.jobId }) }
        );
        owner2Statuses.push(res.status);
      });

      const maintPolls = Array.from({ length: unauthCount }, async () => {
        const res = await getJobRoute(
          makeBrowserReq(`/api/documents/scanner/jobs/${job.jobId}`, { cookie: maintainerCookie }),
          { params: Promise.resolve({ jobId: job.jobId }) }
        );
        maintStatuses.push(res.status);
      });

      await Promise.all([...ownerPolls, ...owner2Polls, ...maintPolls]);
    };

    // Wave 1: concurrent polls while helper claims batch (QUEUED_FOR_HELPER -> AWAITING_CAPTURE_START)
    let claimedBatch!: { jobId: string; batchId: string; leaseId: string };
    await Promise.all([
      runPollWave(20, 2),
      (async () => {
        const claimRes = await postJobClaimRoute(
          makeHelperReq('/api/documents/scanner/helper/jobs/claim', {
            token: paired.deviceToken,
            jsonBody: {
              helperVersion: '1.1.0',
              protocolVersion: REMOTE_HELPER_PROTOCOL_VERSION,
              scannerOnline: true,
              driverAvailable: true,
            },
          })
        );
        expect(claimRes.status).toBe(200);
        claimedBatch = ((await claimRes.json()) as {
          ok: true;
          data: { jobId: string; batchId: string; leaseId: string };
        }).data;
      })(),
    ]);

    // Wave 2: concurrent polls while helper acknowledges start (AWAITING_CAPTURE_START -> CAPTURING)
    await Promise.all([
      runPollWave(20, 2),
      (async () => {
        const progRes = await postJobProgressRoute(
          makeHelperReq(`/api/documents/scanner/helper/jobs/${claimedBatch.jobId}/progress`, {
            token: paired.deviceToken,
            jsonBody: {
              batchId: claimedBatch.batchId,
              leaseId: claimedBatch.leaseId,
              event: 'CAPTURE_STARTING',
              capturedCount: 0,
              expectedCount: 5,
            },
          }),
          { params: Promise.resolve({ jobId: claimedBatch.jobId }) }
        );
        expect(progRes.status).toBe(200);
      })(),
    ]);

    // Waves 3..7: concurrent polls overlapping 5 distinct grayscale JPEG page uploads
    for (let seq = 1; seq <= 5; seq++) {
      const jpegBytes = buildSyntheticJpeg(`POLL-STRESS-${runSuffix}-P${seq}`);
      await Promise.all([
        runPollWave(20, 2),
        (async () => {
          const upRes = await postJobPagesRoute(
            makeHelperReq(`/api/documents/scanner/helper/jobs/${claimedBatch.jobId}/pages`, {
              token: paired.deviceToken,
              binaryBody: jpegBytes,
              contentType: 'image/jpeg',
              extraHeaders: {
                'x-diwan-lease-id': claimedBatch.leaseId,
                'x-diwan-batch-id': claimedBatch.batchId,
                'x-diwan-page-seq': String(seq),
                'x-diwan-idempotency-key': `poll-stress-${runSuffix}-${seq}`,
                'x-diwan-page-sha256': sha256Hex(jpegBytes),
              },
            }),
            { params: Promise.resolve({ jobId: claimedBatch.jobId }) }
          );
          expect(upRes.status).toBe(200);
        })(),
      ]);
    }

    // Wave 8: concurrent polls while helper reports COMPLETED (-> READY_FOR_REVIEW)
    await Promise.all([
      runPollWave(20, 2),
      (async () => {
        const doneRes = await postJobProgressRoute(
          makeHelperReq(`/api/documents/scanner/helper/jobs/${claimedBatch.jobId}/progress`, {
            token: paired.deviceToken,
            jsonBody: {
              batchId: claimedBatch.batchId,
              leaseId: claimedBatch.leaseId,
              event: 'COMPLETED',
              capturedCount: 5,
              expectedCount: 5,
            },
          }),
          { params: Promise.resolve({ jobId: claimedBatch.jobId }) }
        );
        expect(doneRes.status).toBe(200);
      })(),
    ]);

    expect(ownerStatuses.length).toBe(160);
    expect(ownerStatuses.filter((s) => s === 404)).toEqual([]);
    expect(ownerStatuses.every((s) => s === 200 || s === 503)).toBe(true);
    expect(ownerBusyCodes.every((code) => code === 'SCANNER_STORAGE_BUSY')).toBe(true);
    expect(ownerStatuses.filter((s) => s === 200).length).toBeGreaterThanOrEqual(120);
    expect(owner2Statuses.length).toBe(16);
    expect(owner2Statuses.every((s) => s === 403)).toBe(true);
    expect(maintStatuses.length).toBe(16);
    expect(maintStatuses.every((s) => s === 403)).toBe(true);

    // Wave 8 may finish all reads before COMPLETED commits. Check visibility
    // after the commit barrier as well as the original 160 racing requests.
    const beforeCommitBarrier = ownerPageCounts.length;
    await runPollWave(20, 0);
    expect(ownerStatuses.slice(160)).toEqual(Array(20).fill(200));
    expect(ownerStates.slice(beforeCommitBarrier)).toEqual(Array(20).fill('READY_FOR_REVIEW'));
    expect(ownerPageCounts.slice(beforeCommitBarrier)).toEqual(Array(20).fill(5));
    expect(new Set(ownerVersions.slice(beforeCommitBarrier)).size).toBe(1);
    const maxObservedVersion = Math.max(...ownerVersions);
    const maxObservedPages = Math.max(...ownerPageCounts);
    expect(maxObservedPages).toBe(5);

    const finalRes = await getJobRoute(
      makeBrowserReq(`/api/documents/scanner/jobs/${job.jobId}`, { cookie: ownerCookie }),
      { params: Promise.resolve({ jobId: job.jobId }) }
    );
    expect(finalRes.status).toBe(200);
    const finalBody = (await finalRes.json()) as {
      success: true;
      data: { state: string; version: number; pages: unknown[] };
    };
    expect(finalBody.data.state).toBe('READY_FOR_REVIEW');
    expect(finalBody.data.pages).toHaveLength(5);
    expect(finalBody.data.version).toBeGreaterThanOrEqual(maxObservedVersion);

    // Genuine nonexistent random job UUID MUST return 404
    const missingId = crypto.randomUUID();
    const missingRes = await getJobRoute(
      makeBrowserReq(`/api/documents/scanner/jobs/${missingId}`, { cookie: ownerCookie }),
      { params: Promise.resolve({ jobId: missingId }) }
    );
    expect(missingRes.status).toBe(404);

    // Cancelled active job rejects late page uploads and finalization cleanly
    const docCountBeforeCancel = await prisma.document.count({ where: { createdById: owner.id } });
    const attemptCountBeforeCancel = await prisma.uploadAttempt.count({ where: { actorId: owner.id } });

    const cancelJob = await createScanJob(
      owner,
      {
        pairingId: paired.deviceId,
        matterId: matterAId,
        proceedingId: proceedingA1Id,
        source: 'ADF',
        colorMode: 'GRAYSCALE',
        dpi: 300,
        paperSize: 'A4',
        duplex: false,
      },
      svcOpts
    );
    await captureScanBatch(
      owner,
      cancelJob.jobId,
      {
        expectedJobVersion: cancelJob.version,
        expectedMatterId: matterAId,
        expectedProceedingId: proceedingA1Id,
        pageCount: 2,
      },
      svcOpts
    );
    const cancelClaim = (await claimRemoteScanBatch(
      { deviceId: paired.deviceId } as Parameters<typeof claimRemoteScanBatch>[0],
      {
        helperVersion: '1.1.0',
        protocolVersion: REMOTE_HELPER_PROTOCOL_VERSION,
        scannerOnline: true,
        driverAvailable: true,
      },
      svcOpts
    ))!;
    expect(
      (
        await postJobProgressRoute(
          makeHelperReq(`/api/documents/scanner/helper/jobs/${cancelClaim.jobId}/progress`, {
            token: paired.deviceToken,
            jsonBody: {
              batchId: cancelClaim.batchId,
              leaseId: cancelClaim.leaseId,
              event: 'CAPTURE_STARTING',
              capturedCount: 0,
              expectedCount: 2,
            },
          }),
          { params: Promise.resolve({ jobId: cancelClaim.jobId }) }
        )
      ).status
    ).toBe(200);

    const cancelled = await cancelScanJob(
      owner,
      cancelJob.jobId,
      { expectedMatterId: matterAId },
      svcOpts
    );
    expect(cancelled.cancelled).toBe(true);

    const cancelledView = await getJobRoute(
      makeBrowserReq(`/api/documents/scanner/jobs/${cancelJob.jobId}`, { cookie: ownerCookie }),
      { params: Promise.resolve({ jobId: cancelJob.jobId }) }
    );
    expect(cancelledView.status).toBe(200);
    const cancelledData = ((await cancelledView.json()) as {
      success: true;
      data: { state: string; version: number };
    }).data;
    expect(cancelledData.state).toBe('CANCELLED');

    const lateJpeg = buildSyntheticJpeg(`LATE-CANCEL-${runSuffix}`);
    const lateUpRes = await postJobPagesRoute(
      makeHelperReq(`/api/documents/scanner/helper/jobs/${cancelClaim.jobId}/pages`, {
        token: paired.deviceToken,
        binaryBody: lateJpeg,
        contentType: 'image/jpeg',
        extraHeaders: {
          'x-diwan-lease-id': cancelClaim.leaseId,
          'x-diwan-batch-id': cancelClaim.batchId,
          'x-diwan-page-seq': '1',
          'x-diwan-idempotency-key': `late-cancel-${runSuffix}`,
          'x-diwan-page-sha256': sha256Hex(lateJpeg),
        },
      }),
      { params: Promise.resolve({ jobId: cancelClaim.jobId }) }
    );
    expect(lateUpRes.status).toBe(409);

    const lateFinalizeRes = await postFinalizeRoute(
      makeBrowserReq(`/api/documents/scanner/jobs/${cancelJob.jobId}/finalize`, {
        method: 'POST',
        cookie: ownerCookie,
        body: {
          expectedJobVersion: cancelledData.version,
          expectedPageCount: 1,
          expectedMatterId: matterAId,
          expectedProceedingId: proceedingA1Id,
          title: `محاولة اعتماد ملغى ${runSuffix}`,
          documentType: 'EVIDENCE',
          tags: [],
          originalPresent: 'UNKNOWN',
          sensitivity: 'CONFIDENTIAL',
          confirmed: true,
          confirmDuplicate: false,
          idempotencyKey: `late-cancel-fin-${runSuffix}`,
        },
      }),
      { params: Promise.resolve({ jobId: cancelJob.jobId }) }
    );
    expect(lateFinalizeRes.status).toBe(409);

    expect(await prisma.document.count({ where: { createdById: owner.id } })).toBe(
      docCountBeforeCancel
    );
    expect(await prisma.uploadAttempt.count({ where: { actorId: owner.id } })).toBe(
      attemptCountBeforeCancel
    );
  });

  it('rejects premature finalization while CAPTURING and mismatched expectedPageCount without creating Document or UploadAttempt rows', async () => {
    await resetRateLimitFiles();
    const paired = await pairRemoteDeviceViaRoutes(owner, ownerCookie, '203.0.113.84');
    const svcOpts = { storageRoot, origin: trustedOrigin };

    const docCountBefore = await prisma.document.count({ where: { createdById: owner.id } });
    const attemptCountBefore = await prisma.uploadAttempt.count({ where: { actorId: owner.id } });

    const job = await createScanJob(
      owner,
      {
        pairingId: paired.deviceId,
        matterId: matterAId,
        proceedingId: proceedingA1Id,
        source: 'ADF',
        colorMode: 'GRAYSCALE',
        dpi: 300,
        paperSize: 'A4',
        duplex: false,
      },
      svcOpts
    );
    await captureScanBatch(
      owner,
      job.jobId,
      {
        expectedJobVersion: job.version,
        expectedMatterId: matterAId,
        expectedProceedingId: proceedingA1Id,
        pageCount: 2,
      },
      svcOpts
    );
    const claimed = (await claimRemoteScanBatch(
      { deviceId: paired.deviceId } as Parameters<typeof claimRemoteScanBatch>[0],
      {
        helperVersion: '1.1.0',
        protocolVersion: REMOTE_HELPER_PROTOCOL_VERSION,
        scannerOnline: true,
        driverAvailable: true,
      },
      svcOpts
    ))!;

    expect(
      (
        await postJobProgressRoute(
          makeHelperReq(`/api/documents/scanner/helper/jobs/${claimed.jobId}/progress`, {
            token: paired.deviceToken,
            jsonBody: {
              batchId: claimed.batchId,
              leaseId: claimed.leaseId,
              event: 'CAPTURE_STARTING',
              capturedCount: 0,
              expectedCount: 2,
            },
          }),
          { params: Promise.resolve({ jobId: claimed.jobId }) }
        )
      ).status
    ).toBe(200);

    // Upload only 1 of 2 expected pages; job remains in CAPTURING
    const page1 = buildSyntheticJpeg(`INCOMPLETE-${runSuffix}-P1`);
    const upRes = await postJobPagesRoute(
      makeHelperReq(`/api/documents/scanner/helper/jobs/${claimed.jobId}/pages`, {
        token: paired.deviceToken,
        binaryBody: page1,
        contentType: 'image/jpeg',
        extraHeaders: {
          'x-diwan-lease-id': claimed.leaseId,
          'x-diwan-batch-id': claimed.batchId,
          'x-diwan-page-seq': '1',
          'x-diwan-idempotency-key': `incomplete-${runSuffix}-1`,
          'x-diwan-page-sha256': sha256Hex(page1),
        },
      }),
      { params: Promise.resolve({ jobId: claimed.jobId }) }
    );
    expect(upRes.status).toBe(200);

    const capturingView = await getScanJob(owner, job.jobId, svcOpts);
    expect(capturingView.state).toBe('CAPTURING');

    for (const expectedPageCount of [1, 2]) {
      const prematureRes = await postFinalizeRoute(
        makeBrowserReq(`/api/documents/scanner/jobs/${job.jobId}/finalize`, {
          method: 'POST',
          cookie: ownerCookie,
          body: {
            expectedJobVersion: capturingView.version,
            expectedPageCount,
            expectedMatterId: matterAId,
            expectedProceedingId: proceedingA1Id,
            title: `اعتماد مبكر ${runSuffix}`,
            documentType: 'EVIDENCE',
            tags: [],
            originalPresent: 'UNKNOWN',
            sensitivity: 'CONFIDENTIAL',
            confirmed: true,
            confirmDuplicate: false,
            idempotencyKey: `premature-${runSuffix}-${expectedPageCount}`,
          },
        }),
        { params: Promise.resolve({ jobId: job.jobId }) }
      );
      expect(prematureRes.status).toBe(409);
    }

    expect(await prisma.document.count({ where: { createdById: owner.id } })).toBe(docCountBefore);
    expect(await prisma.uploadAttempt.count({ where: { actorId: owner.id } })).toBe(
      attemptCountBefore
    );

    // Move to READY_FOR_REVIEW with 1 submitted page, then verify mismatched expectedPageCount (2 !== 1) rejects with 409
    expect(
      (
        await postJobProgressRoute(
          makeHelperReq(`/api/documents/scanner/helper/jobs/${claimed.jobId}/progress`, {
            token: paired.deviceToken,
            jsonBody: {
              batchId: claimed.batchId,
              leaseId: claimed.leaseId,
              event: 'COMPLETED',
              capturedCount: 1,
              expectedCount: 1,
            },
          }),
          { params: Promise.resolve({ jobId: claimed.jobId }) }
        )
      ).status
    ).toBe(200);

    const readyView = await getScanJob(owner, job.jobId, svcOpts);
    expect(readyView.state).toBe('READY_FOR_REVIEW');
    expect(readyView.pages).toHaveLength(1);

    const mismatchRes = await postFinalizeRoute(
      makeBrowserReq(`/api/documents/scanner/jobs/${job.jobId}/finalize`, {
        method: 'POST',
        cookie: ownerCookie,
        body: {
          expectedJobVersion: readyView.version,
          expectedPageCount: 2,
          expectedMatterId: matterAId,
          expectedProceedingId: proceedingA1Id,
          title: `عدد صفحات غير مطابق ${runSuffix}`,
          documentType: 'EVIDENCE',
          tags: [],
          originalPresent: 'UNKNOWN',
          sensitivity: 'CONFIDENTIAL',
          confirmed: true,
          confirmDuplicate: false,
          idempotencyKey: `mismatch-cnt-${runSuffix}`,
        },
      }),
      { params: Promise.resolve({ jobId: job.jobId }) }
    );
    expect(mismatchRes.status).toBe(409);

    expect(await prisma.document.count({ where: { createdById: owner.id } })).toBe(docCountBefore);
    expect(await prisma.uploadAttempt.count({ where: { actorId: owner.id } })).toBe(
      attemptCountBefore
    );
  });
});
