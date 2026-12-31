import crypto from 'node:crypto';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { GET as courtRollGET, POST as courtRollPOST } from '@/app/api/agenda/court-roll/route';
import { GET as courtRollPdfGET, POST as courtRollPdfPOST } from '@/app/api/agenda/court-roll/pdf/route';
import { getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import { getEnv } from '@/lib/env';
import { serializePgTransaction } from '@/lib/prisma-pg-adapter';
import { AuthorizationError } from '@/modules/identity/types';
import {
  buildCourtRollData,
  toArabicIndicDigits,
} from '@/modules/operations/court-roll-data';
import { COURT_ROLL_PAGE_MARGIN } from '@/modules/operations/court-roll-shared';
import { renderCourtRollPrintHtml } from '@/modules/operations/court-roll-template';
import {
  COURT_ROLL_MAX_ROWS,
  CourtRollSnapshotChangedError,
  type CourtRollRowDTO,
} from '@/modules/operations/court-roll-types';
import { ExportValidationError } from '@/modules/operations/export-types';
import { renderHtmlToPdfBuffer } from '@/modules/operations/pdf-renderer';
import {
  extractPdfText,
  verifyPdfContent,
} from '../../ops/scripts/pdf-verify.mjs';
import { cleanupMatterFixtures, cleanupReferenceFixtures } from '../helpers/matter-test-helper';
import {
  cleanupPartyFixtures,
  createSyntheticActor,
  createSyntheticMaintainer,
  setupTestEncryptionKeys,
} from '../helpers/party-test-helper';
import {
  cleanupTrackedFixtures,
  createDedicatedTestDatabase,
  deleteAuditEventsForTest,
  deleteHearingResultsForTest,
  validateTestEnvironment,
} from '../helpers/test-db';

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

function runPrismaMigrateDeploy(dbUrl: string): void {
  const prismaJs = path.resolve(process.cwd(), 'node_modules/prisma/build/index.js');
  const res = spawnSync(process.execPath, [prismaJs, 'migrate', 'deploy'], {
    env: { ...process.env, DATABASE_URL: dbUrl, NODE_ENV: 'test' },
    encoding: 'utf-8',
  });
  if (res.status !== 0) {
    throw new Error(`prisma migrate deploy failed: ${res.stderr || res.stdout}`);
  }
}

function signSessionTokenCookie(token: string, secret: string): string {
  const signature = crypto.createHmac('sha256', secret).update(token).digest('base64');
  return encodeURIComponent(`${token}.${signature}`);
}

function buildJsonPostRequest(
  urlPath: string,
  body: unknown,
  opts: { origin: string; sessionToken?: string }
): Request {
  const headers = new Headers({
    Origin: opts.origin,
    'Content-Type': 'application/json',
  });
  if (opts.sessionToken) {
    const signed = signSessionTokenCookie(opts.sessionToken, getEnv().BETTER_AUTH_SECRET);
    headers.set('cookie', `better-auth.session_token=${signed}`);
  }
  return new Request(`${opts.origin}${urlPath}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
}

function flattenRows(
  roll: Awaited<ReturnType<typeof buildCourtRollData>>
): CourtRollRowDTO[] {
  return roll.dayGroups.flatMap((dg) => dg.courtGroups.flatMap((cg) => cg.rows));
}

function createCountingPrismaClient(dbUrl: string): {
  prisma: PrismaClient;
  getQueryCount: () => number;
  getQueries: () => string[];
  resetQueryCount: () => void;
  close: () => Promise<void>;
} {
  let queryCount = 0;
  let queries: string[] = [];
  const recordQuery = (q: { sql?: string }) => {
    queryCount += 1;
    queries.push((q.sql ?? '').replace(/\s+/g, ' ').trim().slice(0, 80));
  };
  const pool = new Pool({ connectionString: dbUrl, connectionTimeoutMillis: 5000 });
  const adapter = new PrismaPg(pool);
  const originalConnect = adapter.connect.bind(adapter);

  adapter.connect = async () => {
    const conn = await originalConnect();
    const origQueryRaw = conn.queryRaw.bind(conn);
    const origExecuteRaw = conn.executeRaw.bind(conn);
    conn.queryRaw = (q) => {
      recordQuery(q);
      return origQueryRaw(q);
    };
    conn.executeRaw = (q) => {
      recordQuery(q);
      return origExecuteRaw(q);
    };

    const origStartTx = conn.startTransaction.bind(conn);
    conn.startTransaction = async (isolationLevel) => {
      const tx = await origStartTx(isolationLevel);
      const serialized = serializePgTransaction(tx);
      const txQueryRaw = serialized.queryRaw.bind(serialized);
      const txExecuteRaw = serialized.executeRaw.bind(serialized);
      serialized.queryRaw = (q) => {
        recordQuery(q);
        return txQueryRaw(q);
      };
      serialized.executeRaw = (q) => {
        recordQuery(q);
        return txExecuteRaw(q);
      };
      return serialized;
    };
    return conn;
  };

  const prisma = new PrismaClient({ adapter });
  return {
    prisma,
    getQueryCount: () => queryCount,
    getQueries: () => [...queries],
    resetQueryCount: () => {
      queryCount = 0;
      queries = [];
    },
    close: async () => {
      await prisma.$disconnect().catch(() => {});
      await pool.end().catch(() => {});
    },
  };
}

describe('Court Roll real PostgreSQL integration', () => {
  const runId = crypto.randomUUID().slice(0, 8);
  const SECRET_ROLL_TOKEN = `ROLL-SECRET-9988-${runId}`;
  const SECRET_DECISION_TOKEN = `SECRET-DECISION-7766-${runId}`;
  const SECRET_SUMMARY_TOKEN = `SECRET-SUMMARY-7766-${runId}`;
  const PRIOR_RESULT_SUMMARY = `تأجيل لتقديم حافظة المستندات ${runId}`;

  let db: Awaited<ReturnType<typeof createDedicatedTestDatabase>>;
  let previousTestDbUrl: string | undefined;
  let previousBetterAuthUrl: string | undefined;
  let origin: string;

  let ownerId: string;
  let ownerSessionId: string;
  let ownerSessionToken: string;
  let ownerActor: ReturnType<typeof createSyntheticActor>;

  let maintainerId: string;
  let maintainerSessionId: string;
  let maintainerSessionToken: string;
  let maintainerActor: ReturnType<typeof createSyntheticMaintainer>;

  const createdCourtIds: string[] = [];
  const createdPartyIds: string[] = [];
  const createdMatterIds: string[] = [];

  let courtAId: string;
  let courtBId: string;
  let courtCId: string;

  let hTodayTimedId: string;
  let hTodayUntimedId: string;
  let hTomorrowId: string;
  let hThisWeekSatId: string;
  let hNextWeekId: string;
  let hMonthEdgeId: string;
  let hTwoProcFirstId: string;
  let hTwoProcAppealId: string;
  let hRescheduledReplacementId: string;
  let hUnrecordedPriorTargetId: string;
  let hUnreviewedTargetId: string;
  let hCancelledOnlyPriorTargetId: string;
  let hAmbiguous1Id: string;
  let hAmbiguous2Id: string;
  let hSecretOutcomeTargetId: string;
  let hDualRoleMatterAId: string;
  let hDualRoleMatterBId: string;
  let hArchivedPartyTargetId: string;

  const expected115Rows: Array<{
    hearingId: string;
    refToken: string;
    clientName: string;
    opponentName: string;
    courtName: string;
    date: string;
  }> = [];

  beforeAll(async () => {
    validateTestEnvironment();
    setupTestEncryptionKeys();
    previousTestDbUrl = process.env.TEST_DATABASE_URL;
    previousBetterAuthUrl = process.env.BETTER_AUTH_URL;
    origin = 'http://127.0.0.1:3000';

    db = await createDedicatedTestDatabase(`court_roll_int_${runId}_test`);
    process.env.TEST_DATABASE_URL = db.url;
    process.env.BETTER_AUTH_URL = origin;
    await clearGlobalSingletons();
    getEnv(true);
    runPrismaMigrateDeploy(db.url);

    const prisma = getPrismaClient();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 2 * 60 * 60 * 1000);

    ownerId = crypto.randomUUID();
    ownerSessionId = crypto.randomUUID();
    ownerSessionToken = `cr-owner-tok-${runId}`;
    maintainerId = crypto.randomUUID();
    maintainerSessionId = crypto.randomUUID();
    maintainerSessionToken = `cr-maint-tok-${runId}`;

    await prisma.user.createMany({
      data: [
        {
          id: ownerId,
          name: `الأستاذ طارق سالم ${runId}`,
          email: `owner-${runId}@office.test`,
          emailVerified: true,
          role: 'OWNER',
          twoFactorEnabled: true,
          credentialVersion: 1,
        },
        {
          id: maintainerId,
          name: `مسؤول صيانة ${runId}`,
          email: `maint-${runId}@office.test`,
          emailVerified: true,
          role: 'MAINTAINER',
          twoFactorEnabled: false,
          credentialVersion: 1,
        },
      ],
    });
    await prisma.twoFactor.create({
      data: {
        id: crypto.randomUUID(),
        userId: ownerId,
        secret: 'synthetic-enc-secret',
        backupCodes: 'synthetic-enc-backup',
        verified: true,
      },
    });
    await prisma.session.createMany({
      data: [
        {
          id: ownerSessionId,
          userId: ownerId,
          token: ownerSessionToken,
          expiresAt,
          createdAt: now,
          updatedAt: now,
          credentialVersion: 1,
        },
        {
          id: maintainerSessionId,
          userId: maintainerId,
          token: maintainerSessionToken,
          expiresAt,
          createdAt: now,
          updatedAt: now,
          credentialVersion: 1,
        },
      ],
    });

    ownerActor = createSyntheticActor({
      id: ownerId,
      name: `الأستاذ طارق سالم ${runId}`,
      email: `owner-${runId}@office.test`,
      sessionId: ownerSessionId,
      twoFactorVerified: true,
    });
    maintainerActor = createSyntheticMaintainer({
      id: maintainerId,
      name: `مسؤول صيانة ${runId}`,
      email: `maint-${runId}@office.test`,
      sessionId: maintainerSessionId,
      twoFactorVerified: false,
    });

    await prisma.officeSettings.upsert({
      where: { id: 'singleton' },
      update: {
        officeName: `مكتب النور للمحاماة ${runId}`,
        lawyerName: `الأستاذ طارق سالم ${runId}`,
        phone: '01012345678',
        email: `office-${runId}@office.test`,
        address: 'القاهرة - شارع قصر النيل',
        updatedById: ownerId,
      },
      create: {
        id: 'singleton',
        officeName: `مكتب النور للمحاماة ${runId}`,
        lawyerName: `الأستاذ طارق سالم ${runId}`,
        phone: '01012345678',
        email: `office-${runId}@office.test`,
        address: 'القاهرة - شارع قصر النيل',
        updatedById: ownerId,
      },
    });

    const courtA = await prisma.court.create({
      data: { name: `محكمة أ - شمال القاهرة ${runId}`, code: `CA-${runId}`, isActive: true, createdById: ownerId, updatedById: ownerId },
    });
    const courtB = await prisma.court.create({
      data: { name: `محكمة ب - جنوب القاهرة ${runId}`, code: `CB-${runId}`, isActive: true, createdById: ownerId, updatedById: ownerId },
    });
    const courtC = await prisma.court.create({
      data: { name: `محكمة ج - استئناف القاهرة ${runId}`, code: `CC-${runId}`, isActive: true, createdById: ownerId, updatedById: ownerId },
    });
    courtAId = courtA.id;
    courtBId = courtB.id;
    courtCId = courtC.id;
    createdCourtIds.push(courtAId, courtBId, courtCId);

    const makeParty = async (name: string, archivedAt: Date | null = null) => {
      const p = await prisma.party.create({
        data: { kind: 'PERSON', name, nameNormalized: name, archivedAt, createdById: ownerId, updatedById: ownerId },
      });
      createdPartyIds.push(p.id);
      return p;
    };

    const makeMatter = async (
      fileCode: string,
      title: string,
      verificationStatus: 'VERIFIED' | 'UNREVIEWED' | 'DISPUTED' | null = 'VERIFIED'
    ) => {
      const m = await prisma.matter.create({
        data: { fileCode, title, titleNormalized: title, kind: 'LITIGATION', status: 'ACTIVE', verificationStatus, createdById: ownerId, updatedById: ownerId },
      });
      createdMatterIds.push(m.id);
      return m;
    };

    const linkParty = async (matterId: string, partyId: string, role: 'CLIENT' | 'OPPONENT', isPrimaryContact = false) =>
      prisma.matterParty.create({
        data: { matterId, partyId, role, isPrimaryContact, createdById: ownerId, updatedById: ownerId },
      });

    const pClient1 = await makeParty(`موكل أول حسن إبراهيم ${runId}`);
    const pClient2 = await makeParty(`موكل ثانٍ ليلى محمود ${runId}`);
    const pOpp1 = await makeParty(`خصم أول شركة الأهرام ${runId}`);
    const pOpp2 = await makeParty(`خصم ثانٍ سامي عبد القادر ${runId}`);
    const pDual = await makeParty(`طرف مزدوج عمر سالم ${runId}`);
    const pArchived = await makeParty(`طرف مؤرشف فؤاد نصار ${runId}`, new Date('2026-01-01T00:00:00Z'));

    const mMain = await makeMatter(`CR-M1-${runId}`, `دعوى رئيسية متعددة الأطراف ${runId}`, 'VERIFIED');
    const mpC1 = await linkParty(mMain.id, pClient1.id, 'CLIENT', true);
    const mpC2 = await linkParty(mMain.id, pClient2.id, 'CLIENT', false);
    const mpO1 = await linkParty(mMain.id, pOpp1.id, 'OPPONENT', false);
    const mpO2 = await linkParty(mMain.id, pOpp2.id, 'OPPONENT', false);

    const procMain = await prisma.proceeding.create({
      data: {
        matterId: mMain.id,
        courtId: courtAId,
        instance: 'FIRST_INSTANCE',
        registerType: 'مدني كلي',
        circuit: 'الدائرة ١٢',
        numberText: '0007',
        yearLabel: '2027',
        status: 'ACTIVE',
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    await prisma.proceedingParty.createMany({
      data: [
        { proceedingId: procMain.id, matterPartyId: mpC1.id, capacityText: 'مدعي أول أصلي', legalCapacity: 'PLAINTIFF', createdById: ownerId },
        { proceedingId: procMain.id, matterPartyId: mpC2.id, capacityText: 'مدعية ثانية متضامنة', legalCapacity: 'PLAINTIFF', createdById: ownerId },
        { proceedingId: procMain.id, matterPartyId: mpO1.id, capacityText: 'مدعى عليه أول', legalCapacity: 'DEFENDANT', createdById: ownerId },
        { proceedingId: procMain.id, matterPartyId: mpO2.id, capacityText: 'مدعى عليه ثانٍ بصفته', legalCapacity: 'DEFENDANT', createdById: ownerId },
      ],
    });

    hTodayTimedId = (
      await prisma.hearing.create({
        data: {
          proceedingId: procMain.id,
          hearingDate: new Date('2027-06-15T00:00:00.000Z'),
          hearingTime: '09:00',
          status: 'SCHEDULED',
          rollNumber: SECRET_ROLL_TOKEN,
          createdAt: new Date('2027-01-01T10:00:00.000Z'),
          createdById: ownerId,
          updatedById: ownerId,
        },
      })
    ).id;

    const mSecret = await makeMatter(`CR-SEC-${runId}`, `دعوى سرية للنتيجة ${runId}`, 'VERIFIED');
    const mpSecC = await linkParty(mSecret.id, pClient1.id, 'CLIENT', true);
    const procSecret = await prisma.proceeding.create({
      data: {
        matterId: mSecret.id,
        courtId: courtBId,
        instance: 'FIRST_INSTANCE',
        registerType: 'تجاري',
        numberText: 'MX-0042-ع',
        yearLabel: '2027',
        status: 'ACTIVE',
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    await prisma.proceedingParty.create({
      data: { proceedingId: procSecret.id, matterPartyId: mpSecC.id, capacityText: 'مدعي', legalCapacity: 'PLAINTIFF', createdById: ownerId },
    });
    const hTodayUntimed = await prisma.hearing.create({
      data: {
        proceedingId: procSecret.id,
        hearingDate: new Date('2027-06-15T00:00:00.000Z'),
        hearingTime: null,
        status: 'COMPLETED',
        rollNumber: SECRET_ROLL_TOKEN,
        createdAt: new Date('2027-01-01T11:00:00.000Z'),
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    hTodayUntimedId = hTodayUntimed.id;
    hSecretOutcomeTargetId = hTodayUntimed.id;
    await prisma.hearingResult.create({
      data: {
        hearingId: hTodayUntimed.id,
        decisionText: SECRET_DECISION_TOKEN,
        summary: SECRET_SUMMARY_TOKEN,
        nextDateDisposition: 'NONE',
        recordedAt: new Date('2027-06-15T12:00:00.000Z'),
        revision: 1,
        createdById: ownerId,
        updatedById: ownerId,
      },
    });

    await prisma.hearing.createMany({
      data: [
        { proceedingId: procSecret.id, hearingDate: new Date('2027-06-15T00:00:00.000Z'), hearingTime: '11:00', status: 'CANCELLED', cancellationReason: 'ملغاة لا تظهر', createdById: ownerId, updatedById: ownerId },
        { proceedingId: procSecret.id, hearingDate: new Date('2027-06-15T00:00:00.000Z'), hearingTime: '12:00', status: 'RESCHEDULED', rescheduleReason: 'معاد جدولتها لا تظهر', createdById: ownerId, updatedById: ownerId },
      ],
    });

    // Tomorrow (2027-06-16): prior hearing BEFORE range -> ADJOURNED_TO -> RESCHEDULED_TO -> replacement
    const mChain = await makeMatter(`CR-CH-${runId}`, `دعوى سلسلة التأجيل وإعادة الجدولة ${runId}`, 'VERIFIED');
    const mpChC = await linkParty(mChain.id, pClient2.id, 'CLIENT', true);
    const procChain = await prisma.proceeding.create({
      data: { matterId: mChain.id, courtId: courtAId, instance: 'FIRST_INSTANCE', numberText: '0099', yearLabel: '2027', status: 'ACTIVE', createdById: ownerId, updatedById: ownerId },
    });
    await prisma.proceedingParty.create({
      data: { proceedingId: procChain.id, matterPartyId: mpChC.id, capacityText: 'مدعية', legalCapacity: 'PLAINTIFF', createdById: ownerId },
    });
    const hPriorChain = await prisma.hearing.create({
      data: { proceedingId: procChain.id, hearingDate: new Date('2027-05-01T00:00:00.000Z'), status: 'COMPLETED', createdById: ownerId, updatedById: ownerId },
    });
    await prisma.hearingResult.create({
      data: { hearingId: hPriorChain.id, decisionText: 'قرار تفصيلي طويل', summary: PRIOR_RESULT_SUMMARY, nextDateDisposition: 'KNOWN', recordedAt: new Date('2027-05-01T14:00:00.000Z'), revision: 1, createdById: ownerId, updatedById: ownerId },
    });
    const hMidResched = await prisma.hearing.create({
      data: { proceedingId: procChain.id, hearingDate: new Date('2027-05-20T00:00:00.000Z'), status: 'RESCHEDULED', rescheduleReason: 'عطلة رسمية', createdById: ownerId, updatedById: ownerId },
    });
    const hTomorrow = await prisma.hearing.create({
      data: { proceedingId: procChain.id, hearingDate: new Date('2027-06-16T00:00:00.000Z'), hearingTime: '10:00', status: 'SCHEDULED', supersedesHearingId: hMidResched.id, createdById: ownerId, updatedById: ownerId },
    });
    hTomorrowId = hTomorrow.id;
    hRescheduledReplacementId = hTomorrow.id;
    await prisma.hearingLink.createMany({
      data: [
        { fromHearingId: hPriorChain.id, toHearingId: hMidResched.id, relation: 'ADJOURNED_TO', createdById: ownerId },
        { fromHearingId: hMidResched.id, toHearingId: hTomorrow.id, relation: 'RESCHEDULED_TO', createdById: ownerId },
      ],
    });

    // THIS_WEEK Sat 2027-06-12, NEXT_WEEK Tue 2027-06-22, Custom month end 2027-07-31
    const mWeek = await makeMatter(`CR-WK-${runId}`, `دعوى نطاقات الأسابيع ${runId}`, 'VERIFIED');
    const procWeek = await prisma.proceeding.create({
      data: { matterId: mWeek.id, courtId: courtAId, instance: 'FIRST_INSTANCE', numberText: '0201', yearLabel: '2027', status: 'ACTIVE', createdById: ownerId, updatedById: ownerId },
    });
    hThisWeekSatId = (await prisma.hearing.create({ data: { proceedingId: procWeek.id, hearingDate: new Date('2027-06-12T00:00:00.000Z'), status: 'SCHEDULED', createdById: ownerId, updatedById: ownerId } })).id;
    hNextWeekId = (await prisma.hearing.create({ data: { proceedingId: procWeek.id, hearingDate: new Date('2027-06-22T00:00:00.000Z'), status: 'SCHEDULED', createdById: ownerId, updatedById: ownerId } })).id;
    hMonthEdgeId = (await prisma.hearing.create({ data: { proceedingId: procWeek.id, hearingDate: new Date('2027-07-31T00:00:00.000Z'), status: 'SCHEDULED', createdById: ownerId, updatedById: ownerId } })).id;

    // One matter with TWO proceedings (FIRST_INSTANCE + APPEAL) strictly separated
    const mTwoProc = await makeMatter(`CR-2P-${runId}`, `دعوى بدرجتي تقاضي ${runId}`, 'VERIFIED');
    const mp2pC = await linkParty(mTwoProc.id, pClient1.id, 'CLIENT', true);
    const procFirst = await prisma.proceeding.create({
      data: { matterId: mTwoProc.id, courtId: courtAId, instance: 'FIRST_INSTANCE', numberText: '3001', yearLabel: '2026', status: 'ACTIVE', createdById: ownerId, updatedById: ownerId },
    });
    const procAppeal = await prisma.proceeding.create({
      data: { matterId: mTwoProc.id, courtId: courtCId, instance: 'APPEAL', parentProceedingId: procFirst.id, numberText: '7701', yearLabel: '2027', status: 'ACTIVE', createdById: ownerId, updatedById: ownerId },
    });
    await prisma.proceedingParty.createMany({
      data: [
        { proceedingId: procFirst.id, matterPartyId: mp2pC.id, capacityText: 'مدعي ابتدائي', legalCapacity: 'PLAINTIFF', createdById: ownerId },
        { proceedingId: procAppeal.id, matterPartyId: mp2pC.id, capacityText: 'مستأنف أمام الاستئناف', legalCapacity: 'APPELLANT', createdById: ownerId },
      ],
    });
    const hFirstPrior = await prisma.hearing.create({
      data: { proceedingId: procFirst.id, hearingDate: new Date('2027-08-01T00:00:00.000Z'), status: 'COMPLETED', createdById: ownerId, updatedById: ownerId },
    });
    await prisma.hearingResult.create({
      data: { hearingId: hFirstPrior.id, decisionText: 'نتيجة أول درجة فقط', summary: 'نتيجة أول درجة فقط', nextDateDisposition: 'NONE', recordedAt: new Date('2027-08-01T12:00:00.000Z'), revision: 1, createdById: ownerId, updatedById: ownerId },
    });
    hTwoProcFirstId = (await prisma.hearing.create({ data: { proceedingId: procFirst.id, hearingDate: new Date('2027-08-10T00:00:00.000Z'), status: 'SCHEDULED', createdById: ownerId, updatedById: ownerId } })).id;
    hTwoProcAppealId = (await prisma.hearing.create({ data: { proceedingId: procAppeal.id, hearingDate: new Date('2027-08-10T00:00:00.000Z'), status: 'SCHEDULED', createdById: ownerId, updatedById: ownerId } })).id;

    // Dual-role party: CLIENT in Matter A, OPPONENT in Matter B
    const mDualA = await makeMatter(`CR-DA-${runId}`, `قضية أ طرف مزدوج ${runId}`, 'VERIFIED');
    const mpDa = await linkParty(mDualA.id, pDual.id, 'CLIENT', true);
    const procDa = await prisma.proceeding.create({
      data: { matterId: mDualA.id, courtId: courtAId, instance: 'FIRST_INSTANCE', numberText: '4001', yearLabel: '2027', status: 'ACTIVE', createdById: ownerId, updatedById: ownerId },
    });
    await prisma.proceedingParty.create({ data: { proceedingId: procDa.id, matterPartyId: mpDa.id, capacityText: 'مدعي في القضية أ', legalCapacity: 'PLAINTIFF', createdById: ownerId } });
    hDualRoleMatterAId = (await prisma.hearing.create({ data: { proceedingId: procDa.id, hearingDate: new Date('2027-08-12T00:00:00.000Z'), hearingTime: '09:00', status: 'SCHEDULED', createdById: ownerId, updatedById: ownerId } })).id;

    const mDualB = await makeMatter(`CR-DB-${runId}`, `قضية ب طرف مزدوج ${runId}`, 'VERIFIED');
    const mpDb = await linkParty(mDualB.id, pDual.id, 'OPPONENT', false);
    const procDb = await prisma.proceeding.create({
      data: { matterId: mDualB.id, courtId: courtAId, instance: 'FIRST_INSTANCE', numberText: '4002', yearLabel: '2027', status: 'ACTIVE', createdById: ownerId, updatedById: ownerId },
    });
    await prisma.proceedingParty.create({ data: { proceedingId: procDb.id, matterPartyId: mpDb.id, capacityText: 'مدعى عليه في القضية ب', legalCapacity: 'DEFENDANT', createdById: ownerId } });
    hDualRoleMatterBId = (await prisma.hearing.create({ data: { proceedingId: procDb.id, hearingDate: new Date('2027-08-12T00:00:00.000Z'), hearingTime: '10:30', status: 'SCHEDULED', createdById: ownerId, updatedById: ownerId } })).id;

    // Archived party retained on active proceeding
    const mArchP = await makeMatter(`CR-AP-${runId}`, `قضية طرف مؤرشف ${runId}`, 'VERIFIED');
    const mpArch = await linkParty(mArchP.id, pArchived.id, 'CLIENT', true);
    const procArchP = await prisma.proceeding.create({
      data: { matterId: mArchP.id, courtId: courtAId, instance: 'FIRST_INSTANCE', numberText: '5001', yearLabel: '2027', status: 'ACTIVE', createdById: ownerId, updatedById: ownerId },
    });
    await prisma.proceedingParty.create({ data: { proceedingId: procArchP.id, matterPartyId: mpArch.id, capacityText: 'مدعي سابق مؤرشف', legalCapacity: 'PLAINTIFF', createdById: ownerId } });
    hArchivedPartyTargetId = (await prisma.hearing.create({ data: { proceedingId: procArchP.id, hearingDate: new Date('2027-08-13T00:00:00.000Z'), status: 'SCHEDULED', createdById: ownerId, updatedById: ownerId } })).id;

    // Incomplete history scenarios on 2027-08-15 & ambiguous same-day on 2027-08-16
    const mUnrec = await makeMatter(`CR-UR-${runId}`, `دعوى جلسة سابقة بلا نتيجة ${runId}`, 'VERIFIED');
    const procUnrec = await prisma.proceeding.create({ data: { matterId: mUnrec.id, courtId: courtAId, instance: 'FIRST_INSTANCE', numberText: '6001', yearLabel: '2027', status: 'ACTIVE', createdById: ownerId, updatedById: ownerId } });
    await prisma.hearing.create({ data: { proceedingId: procUnrec.id, hearingDate: new Date('2027-08-05T00:00:00.000Z'), status: 'SCHEDULED', createdById: ownerId, updatedById: ownerId } });
    hUnrecordedPriorTargetId = (await prisma.hearing.create({ data: { proceedingId: procUnrec.id, hearingDate: new Date('2027-08-15T00:00:00.000Z'), status: 'SCHEDULED', createdById: ownerId, updatedById: ownerId } })).id;

    const mUnrev = await makeMatter(`CR-UV-${runId}`, `دعوى ملف غير مراجع ${runId}`, 'UNREVIEWED');
    const procUnrev = await prisma.proceeding.create({ data: { matterId: mUnrev.id, courtId: courtAId, instance: 'FIRST_INSTANCE', numberText: '6002', yearLabel: '2027', status: 'ACTIVE', createdById: ownerId, updatedById: ownerId } });
    hUnreviewedTargetId = (await prisma.hearing.create({ data: { proceedingId: procUnrev.id, hearingDate: new Date('2027-08-15T00:00:00.000Z'), status: 'SCHEDULED', createdById: ownerId, updatedById: ownerId } })).id;

    const mCancOnly = await makeMatter(`CR-CO-${runId}`, `دعوى جلسة سابقة ملغاة فقط ${runId}`, 'VERIFIED');
    const procCancOnly = await prisma.proceeding.create({ data: { matterId: mCancOnly.id, courtId: courtAId, instance: 'FIRST_INSTANCE', numberText: '6003', yearLabel: '2027', status: 'ACTIVE', createdById: ownerId, updatedById: ownerId } });
    await prisma.hearing.create({ data: { proceedingId: procCancOnly.id, hearingDate: new Date('2027-08-06T00:00:00.000Z'), status: 'CANCELLED', cancellationReason: 'إلغاء إداري', createdById: ownerId, updatedById: ownerId } });
    hCancelledOnlyPriorTargetId = (await prisma.hearing.create({ data: { proceedingId: procCancOnly.id, hearingDate: new Date('2027-08-15T00:00:00.000Z'), status: 'SCHEDULED', createdById: ownerId, updatedById: ownerId } })).id;

    const mAmb = await makeMatter(`CR-AM-${runId}`, `دعوى تعارض نفس اليوم ${runId}`, 'VERIFIED');
    const procAmb = await prisma.proceeding.create({ data: { matterId: mAmb.id, courtId: courtAId, instance: 'FIRST_INSTANCE', numberText: '6004', yearLabel: '2027', status: 'ACTIVE', createdById: ownerId, updatedById: ownerId } });
    hAmbiguous1Id = (await prisma.hearing.create({ data: { proceedingId: procAmb.id, hearingDate: new Date('2027-08-16T00:00:00.000Z'), hearingTime: '09:00', status: 'SCHEDULED', createdAt: new Date('2027-02-01T09:00:00Z'), createdById: ownerId, updatedById: ownerId } })).id;
    hAmbiguous2Id = (await prisma.hearing.create({ data: { proceedingId: procAmb.id, hearingDate: new Date('2027-08-16T00:00:00.000Z'), hearingTime: '11:00', status: 'SCHEDULED', createdAt: new Date('2027-02-01T10:00:00Z'), createdById: ownerId, updatedById: ownerId } })).id;

    // 115 synthetic hearings across 4 days & 3 courts (2028-03-06..2028-03-09)
    const bulkDays = ['2028-03-06', '2028-03-07', '2028-03-08', '2028-03-09'];
    const bulkCourts = [
      { id: courtAId, name: courtA.name },
      { id: courtBId, name: courtB.name },
      { id: courtCId, name: courtC.name },
    ];
    for (let i = 0; i < 115; i++) {
      const idx = String(i + 1).padStart(3, '0');
      const day = bulkDays[i % bulkDays.length];
      const court = bulkCourts[i % bulkCourts.length];
      const refToken = `CR115-${idx}`;
      const clientName = `موكل جماعي ${idx} ${runId}`;
      const opponentName = `خصم جماعي ${idx} ${runId}`;

      const clientParty = await makeParty(clientName);
      const opponentParty = await makeParty(opponentName);
      const m = await makeMatter(`M115-${idx}-${runId}`, `قضية طباعة جماعية ${idx} ${runId}`, 'VERIFIED');
      const mpC = await linkParty(m.id, clientParty.id, 'CLIENT', true);
      const mpO = await linkParty(m.id, opponentParty.id, 'OPPONENT', false);
      const p = await prisma.proceeding.create({
        data: { matterId: m.id, courtId: court.id, instance: 'FIRST_INSTANCE', registerType: 'مدني', numberText: refToken, yearLabel: '2028', status: 'ACTIVE', createdById: ownerId, updatedById: ownerId },
      });
      await prisma.proceedingParty.createMany({
        data: [
          { proceedingId: p.id, matterPartyId: mpC.id, capacityText: 'مدعي', legalCapacity: 'PLAINTIFF', createdById: ownerId },
          { proceedingId: p.id, matterPartyId: mpO.id, capacityText: 'مدعى عليه', legalCapacity: 'DEFENDANT', createdById: ownerId },
        ],
      });
      const h = await prisma.hearing.create({
        data: {
          proceedingId: p.id,
          hearingDate: new Date(`${day}T00:00:00.000Z`),
          hearingTime: i % 4 === 0 ? null : `${String(9 + (i % 6)).padStart(2, '0')}:00`,
          status: 'SCHEDULED',
          rollNumber: i === 0 ? SECRET_ROLL_TOKEN : null,
          createdAt: new Date(Date.UTC(2028, 0, 1, 0, 0, i)),
          createdById: ownerId,
          updatedById: ownerId,
        },
      });
      expected115Rows.push({ hearingId: h.id, refToken, clientName, opponentName, courtName: court.name, date: day });
    }

    // 301 hearings on 2029-05-01..2029-05-02 to verify default COURT_ROLL_MAX_ROWS=300 over-limit HTTP 400
    const mOver = await makeMatter(`CR-OVER-${runId}`, `قضية تجاوز الحد ${runId}`, 'VERIFIED');
    const procOver = await prisma.proceeding.create({
      data: { matterId: mOver.id, courtId: courtAId, instance: 'FIRST_INSTANCE', numberText: 'OVER-01', yearLabel: '2029', status: 'ACTIVE', createdById: ownerId, updatedById: ownerId },
    });
    await prisma.hearing.createMany({
      data: Array.from({ length: COURT_ROLL_MAX_ROWS + 1 }, (_, i) => ({
        proceedingId: procOver.id,
        hearingDate: new Date(i < 160 ? '2029-05-01T00:00:00.000Z' : '2029-05-02T00:00:00.000Z'),
        status: 'SCHEDULED' as const,
        createdById: ownerId,
        updatedById: ownerId,
      })),
    });
  }, 120_000);

  afterAll(async () => {
    try {
      const prisma = getPrismaClient();
      await deleteHearingResultsForTest(prisma, { createdById: ownerId }).catch(() => {});
      await deleteAuditEventsForTest(prisma, { userId: { in: [ownerId, maintainerId] } }).catch(() => {});
      await cleanupMatterFixtures(prisma, createdMatterIds).catch(() => {});
      await cleanupPartyFixtures(prisma, createdPartyIds).catch(() => {});
      await cleanupReferenceFixtures(prisma, { courtIds: createdCourtIds }).catch(() => {});
      await cleanupTrackedFixtures(db.pool, { userIds: [ownerId, maintainerId] }).catch(() => {});
    } finally {
      await clearGlobalSingletons();
      if (previousTestDbUrl === undefined) delete process.env.TEST_DATABASE_URL;
      else process.env.TEST_DATABASE_URL = previousTestDbUrl;
      if (previousBetterAuthUrl === undefined) delete process.env.BETTER_AUTH_URL;
      else process.env.BETTER_AUTH_URL = previousBetterAuthUrl;
      await db?.drop().catch(() => {});
    }
  });

  it('enforces auth, role, origin, method, validation, snapshot mismatch, and over-limit on both route handlers', async () => {
    await expect(
      buildCourtRollData(maintainerActor, { preset: 'CUSTOM', dateFrom: '2027-06-15', dateTo: '2027-06-15' })
    ).rejects.toThrow(AuthorizationError);

    expect((await courtRollGET()).status).toBe(405);
    expect((await courtRollGET()).headers.get('allow')).toBe('POST');
    expect((await courtRollPdfGET()).status).toBe(405);
    expect((await courtRollPdfGET()).headers.get('allow')).toBe('POST');

    const badOriginRes = await courtRollPOST(
      buildJsonPostRequest(
        '/api/agenda/court-roll',
        { preset: 'CUSTOM', dateFrom: '2027-06-15', dateTo: '2027-06-15' },
        { origin: 'https://evil.example', sessionToken: ownerSessionToken }
      )
    );
    expect(badOriginRes.status).toBe(403);

    for (const [handler, pathUrl] of [
      [courtRollPOST, '/api/agenda/court-roll'],
      [courtRollPdfPOST, '/api/agenda/court-roll/pdf'],
    ] as const) {
      const unauthRes = await handler(
        buildJsonPostRequest(pathUrl, { preset: 'CUSTOM', dateFrom: '2027-06-15', dateTo: '2027-06-15' }, { origin })
      );
      expect(unauthRes.status).toBe(401);
      expect(unauthRes.headers.get('cache-control')).toBe('private, no-store');

      const maintRes = await handler(
        buildJsonPostRequest(
          pathUrl,
          { preset: 'CUSTOM', dateFrom: '2027-06-15', dateTo: '2027-06-15' },
          { origin, sessionToken: maintainerSessionToken }
        )
      );
      expect(maintRes.status).toBe(403);
    }

    const okRes = await courtRollPOST(
      buildJsonPostRequest(
        '/api/agenda/court-roll',
        { preset: 'CUSTOM', dateFrom: '2027-06-15', dateTo: '2027-06-15' },
        { origin, sessionToken: ownerSessionToken }
      )
    );
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('cache-control')).toBe('private, no-store');
    const okJson = (await okRes.json()) as { success: true; roll: Awaited<ReturnType<typeof buildCourtRollData>> };
    expect(okJson.success).toBe(true);
    expect(okJson.roll.totalRowCount).toBe(2);

    const pdfRes = await courtRollPdfPOST(
      buildJsonPostRequest(
        '/api/agenda/court-roll/pdf',
        { preset: 'CUSTOM', dateFrom: '2027-06-15', dateTo: '2027-06-15', expectedSnapshotHash: okJson.roll.snapshotHash },
        { origin, sessionToken: ownerSessionToken }
      )
    );
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.headers.get('content-type')).toBe('application/pdf');
    expect(pdfRes.headers.get('cache-control')).toBe('private, no-store');
    expect(pdfRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(pdfRes.headers.get('x-frame-options')).toBe('DENY');
    expect(pdfRes.headers.get('x-court-roll-snapshot')).toBe(okJson.roll.snapshotHash);
    const pdfBuf = Buffer.from(await pdfRes.arrayBuffer());
    expect(pdfBuf.subarray(0, 4).toString('ascii')).toBe('%PDF');

    const auditCount = await getPrismaClient().auditEvent.count({
      where: { userId: ownerId, action: 'EXPORT_COURT_ROLL_PDF', entityType: 'CourtRoll', entityId: okJson.roll.snapshotHash },
    });
    expect(auditCount).toBe(1);

    const staleRes = await courtRollPdfPOST(
      buildJsonPostRequest(
        '/api/agenda/court-roll/pdf',
        { preset: 'CUSTOM', dateFrom: '2027-06-15', dateTo: '2027-06-15', expectedSnapshotHash: '0'.repeat(64) },
        { origin, sessionToken: ownerSessionToken }
      )
    );
    expect(staleRes.status).toBe(409);
    const staleJson = (await staleRes.json()) as { code: string; currentSnapshotHash: string };
    expect(staleJson.code).toBe('SNAPSHOT_CHANGED');
    expect(staleJson.currentSnapshotHash).toBe(okJson.roll.snapshotHash);

    const invertedRes = await courtRollPdfPOST(
      buildJsonPostRequest(
        '/api/agenda/court-roll/pdf',
        { preset: 'CUSTOM', dateFrom: '2027-06-20', dateTo: '2027-06-10' },
        { origin, sessionToken: ownerSessionToken }
      )
    );
    expect(invertedRes.status).toBe(400);

    const overLimitPdfRes = await courtRollPdfPOST(
      buildJsonPostRequest(
        '/api/agenda/court-roll/pdf',
        { preset: 'CUSTOM', dateFrom: '2029-05-01', dateTo: '2029-05-02' },
        { origin, sessionToken: ownerSessionToken }
      )
    );
    expect(overLimitPdfRes.status).toBe(400);
  }, 60_000);

  it('matches independent expected records across presets, court filter, empty range, dual-role/archived parties, two proceedings, history edge cases, and zero outcome leakage', async () => {
    const fixedNow = new Date('2027-06-15T10:00:00.000Z');

    const todayRoll = await buildCourtRollData(ownerActor, { preset: 'TODAY' }, { now: fixedNow });
    const todayRows = flattenRows(todayRoll);
    expect(todayRows.map((r) => r.hearingId)).toEqual(expect.arrayContaining([hTodayTimedId, hTodayUntimedId]));
    expect(todayRows).toHaveLength(2);
    expect(todayRoll.dayGroups).toHaveLength(1);
    expect(todayRoll.dayGroups[0].courtGroups).toHaveLength(2);

    const rowMain = todayRows.find((r) => r.hearingId === hTodayTimedId)!;
    expect(rowMain.caseNumberLabel).toBe('0007 / 2027');
    expect(rowMain.hearingTime).toBe('09:00');
    expect(rowMain.clients).toHaveLength(2);
    expect(rowMain.opponents).toHaveLength(2);
    expect(rowMain.previousHearing.status).toBe('FIRST_HEARING');
    expect(rowMain.previousHearing.displayTextAr).toBe('أول جلسة');

    const rowSec = todayRows.find((r) => r.hearingId === hSecretOutcomeTargetId)!;
    expect(rowSec.caseNumberLabel).toBe('MX-0042-ع / 2027');
    expect(rowSec.hearingTime).toBeNull();
    expect(rowSec.hearingTimeDisplay).toBe('الساعة غير محددة');

    const serializedDto = JSON.stringify(todayRoll);
    const todayHtml = renderCourtRollPrintHtml(todayRoll);
    const todayPdf = await renderHtmlToPdfBuffer(todayHtml, { displayHeaderFooter: false, margin: COURT_ROLL_PAGE_MARGIN });
    const todayExtracted = extractPdfText(todayPdf);
    expect(todayRoll.officeHeading).toEqual({
      officeName: `مكتب النور للمحاماة ${runId}`,
      usedFallback: false,
      fallbackNoticeAr: null,
      settingsHref: '/settings/reference',
    });
    const officeHeadingJson = JSON.stringify(todayRoll.officeHeading);
    for (const contactSecret of [
      `الأستاذ طارق سالم ${runId}`,
      '01012345678',
      `office-${runId}@office.test`,
      'القاهرة - شارع قصر النيل',
    ]) {
      expect(officeHeadingJson).not.toContain(contactSecret);
      expect(todayHtml).not.toContain(contactSecret);
      expect(todayExtracted.text).not.toContain(contactSecret);
      expect(todayExtracted.normalizedText).not.toContain(contactSecret);
    }
    for (const nonActorContactSecret of [
      '01012345678',
      `office-${runId}@office.test`,
      'القاهرة - شارع قصر النيل',
    ]) {
      expect(serializedDto).not.toContain(nonActorContactSecret);
    }
    for (const secret of [SECRET_ROLL_TOKEN, SECRET_DECISION_TOKEN, SECRET_SUMMARY_TOKEN]) {
      expect(serializedDto).not.toContain(secret);
      expect(todayHtml).not.toContain(secret);
      expect(todayExtracted.text).not.toContain(secret);
      expect(todayExtracted.normalizedText).not.toContain(secret);
    }

    const tomorrowRoll = await buildCourtRollData(ownerActor, { preset: 'TOMORROW' }, { now: fixedNow });
    const tomorrowRows = flattenRows(tomorrowRoll);
    expect(tomorrowRows.map((r) => r.hearingId)).toEqual([hRescheduledReplacementId]);
    expect(tomorrowRows[0].previousHearing.status).toBe('RESOLVED');
    expect(tomorrowRows[0].previousHearing.resolutionSource).toBe('ADJOURNED_TO');
    expect(tomorrowRows[0].previousHearing.priorResult).toBe(PRIOR_RESULT_SUMMARY);
    expect(tomorrowRows[0].previousHearing.notesAr).toContain('أُعيدت جدولتها');

    const thisWeekRoll = await buildCourtRollData(ownerActor, { preset: 'THIS_WEEK' }, { now: fixedNow });
    expect(flattenRows(thisWeekRoll).map((r) => r.hearingId)).toEqual(
      expect.arrayContaining([hThisWeekSatId, hTodayTimedId, hTodayUntimedId, hTomorrowId])
    );
    expect(flattenRows(thisWeekRoll).map((r) => r.hearingId)).not.toContain(hNextWeekId);
    for (const dg of thisWeekRoll.dayGroups) {
      const seqs = dg.courtGroups.flatMap((cg) => cg.rows.map((r) => r.dailySequence));
      expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, i) => i + 1));
    }

    const nextWeekRoll = await buildCourtRollData(ownerActor, { preset: 'NEXT_WEEK' }, { now: fixedNow });
    expect(flattenRows(nextWeekRoll).map((r) => r.hearingId)).toEqual([hNextWeekId]);

    const julyRoll = await buildCourtRollData(ownerActor, { preset: 'CUSTOM', dateFrom: '2027-07-01', dateTo: '2027-07-31' }, { now: fixedNow });
    expect(flattenRows(julyRoll).map((r) => r.hearingId)).toEqual([hMonthEdgeId]);

    const courtAOnly = await buildCourtRollData(ownerActor, { preset: 'TODAY', courtId: courtAId }, { now: fixedNow });
    expect(flattenRows(courtAOnly).map((r) => r.hearingId)).toEqual([hTodayTimedId]);

    const emptyRoll = await buildCourtRollData(ownerActor, { preset: 'CUSTOM', dateFrom: '2027-09-01', dateTo: '2027-09-07' }, { now: fixedNow });
    expect(emptyRoll.totalRowCount).toBe(0);
    expect(emptyRoll.dayGroups).toEqual([]);
    expect(emptyRoll.exceedsLimit).toBe(false);

    const twoProcRoll = await buildCourtRollData(ownerActor, { preset: 'CUSTOM', dateFrom: '2027-08-10', dateTo: '2027-08-10' }, { now: fixedNow });
    const twoProcRows = flattenRows(twoProcRoll);
    expect(twoProcRows.find((r) => r.hearingId === hTwoProcFirstId)!.previousHearing.priorResult).toBe('نتيجة أول درجة فقط');
    const appealRow = twoProcRows.find((r) => r.hearingId === hTwoProcAppealId)!;
    expect(appealRow.previousHearing.status).toBe('FIRST_HEARING');
    expect(appealRow.previousHearing.displayTextAr).toBe('أول جلسة');
    expect(appealRow.clients[0].capacityText).toBe('مستأنف أمام الاستئناف');

    const dualRoll = await buildCourtRollData(ownerActor, { preset: 'CUSTOM', dateFrom: '2027-08-12', dateTo: '2027-08-12' }, { now: fixedNow });
    const dualRows = flattenRows(dualRoll);
    const dualA = dualRows.find((r) => r.hearingId === hDualRoleMatterAId)!;
    const dualB = dualRows.find((r) => r.hearingId === hDualRoleMatterBId)!;
    expect(dualA.clients).toHaveLength(1);
    expect(dualA.opponents).toHaveLength(0);
    expect(dualA.clients[0].capacityText).toBe('مدعي في القضية أ');
    expect(dualB.clients).toHaveLength(0);
    expect(dualB.opponents).toHaveLength(1);
    expect(dualB.opponents[0].capacityText).toBe('مدعى عليه في القضية ب');

    const archPartyRoll = await buildCourtRollData(ownerActor, { preset: 'CUSTOM', dateFrom: '2027-08-13', dateTo: '2027-08-13' }, { now: fixedNow });
    expect(flattenRows(archPartyRoll)[0].hearingId).toBe(hArchivedPartyTargetId);
    expect(flattenRows(archPartyRoll)[0].clients[0].name).toContain('طرف مؤرشف فؤاد نصار');

    const incRoll = await buildCourtRollData(ownerActor, { preset: 'CUSTOM', dateFrom: '2027-08-15', dateTo: '2027-08-16' }, { now: fixedNow });
    const incRows = flattenRows(incRoll);
    expect(incRows.find((r) => r.hearingId === hUnrecordedPriorTargetId)!.previousHearing.historyWarningCode).toBe('PRIOR_HEARING_RESULT_MISSING');
    expect(incRows.find((r) => r.hearingId === hUnreviewedTargetId)!.previousHearing.status).toBe('UNVERIFIED_HISTORY');
    expect(incRows.find((r) => r.hearingId === hCancelledOnlyPriorTargetId)!.previousHearing.status).toBe('CANCELLED_ONLY');
    const amb1 = incRows.find((r) => r.hearingId === hAmbiguous1Id)!;
    const amb2 = incRows.find((r) => r.hearingId === hAmbiguous2Id)!;
    expect(amb1.previousHearing.status).toBe('AMBIGUOUS_SAME_DAY');
    expect(amb2.previousHearing.status).toBe('AMBIGUOUS_SAME_DAY');
    expect(incRows.indexOf(amb1)).toBeLessThan(incRows.indexOf(amb2));
  }, 60_000);

  it('renders 115 hearings across 4 days & 3 courts with bounded O(1) queries and verified multi-page A4 Arabic PDF', async () => {
    const counter = createCountingPrismaClient(db.url);
    try {
      counter.resetQueryCount();
      const roll1Day = await buildCourtRollData(
        ownerActor,
        { preset: 'CUSTOM', dateFrom: '2028-03-06', dateTo: '2028-03-06' },
        { prisma: counter.prisma }
      );
      const queryCount1Day = counter.getQueryCount();
      const queries1Day = counter.getQueries();
      expect(roll1Day.totalRowCount).toBeGreaterThan(0);
      expect(roll1Day.totalRowCount).toBeLessThan(115);

      counter.resetQueryCount();
      const roll = await buildCourtRollData(
        ownerActor,
        { preset: 'CUSTOM', dateFrom: '2028-03-06', dateTo: '2028-03-09' },
        { prisma: counter.prisma }
      );
      const queryCount115 = counter.getQueryCount();
      const queries115 = counter.getQueries();

      expect(roll.exceedsLimit).toBe(false);
      expect(roll.totalRowCount).toBe(115);
      expect(roll.dayGroups).toHaveLength(4);
      expect(
        queryCount115,
        `Expected O(1) query scaling: 1-day (${roll1Day.totalRowCount} rows)=${queryCount1Day}, 4-day (115 rows)=${queryCount115}\n1-day queries:\n${queries1Day.join('\n')}\n4-day queries:\n${queries115.join('\n')}`
      ).toBe(queryCount1Day);
      expect(
        queryCount115,
        `Expected bounded O(1) query count <= 16 for 115 rows, got ${queryCount115}\nQueries:\n${queries115.join('\n')}`
      ).toBeLessThanOrEqual(16);

      for (const dg of roll.dayGroups) {
        const flat = dg.courtGroups.flatMap((cg) => cg.rows);
        expect(flat.map((r) => r.dailySequence)).toEqual(Array.from({ length: flat.length }, (_, i) => i + 1));
        expect(flat[0].dailySequenceArabic).toBe(toArabicIndicDigits(1));
      }

      const html = renderCourtRollPrintHtml(roll);
      const pdfBuf = await renderHtmlToPdfBuffer(html, { displayHeaderFooter: false, margin: COURT_ROLL_PAGE_MARGIN });

      const mediaBoxMatch = pdfBuf.toString('latin1').match(/\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)\s*\]/);
      expect(mediaBoxMatch).not.toBeNull();
      const widthPt = Number(mediaBoxMatch![1]);
      const heightPt = Number(mediaBoxMatch![2]);
      expect(widthPt).toBeGreaterThanOrEqual(593);
      expect(widthPt).toBeLessThanOrEqual(598);
      expect(heightPt).toBeGreaterThanOrEqual(839);
      expect(heightPt).toBeLessThanOrEqual(844);

      const rawPageCount = (pdfBuf.toString('latin1').match(/\/Type\s*\/Page\b(?!s)/g) ?? []).length;
      expect(rawPageCount).toBeGreaterThanOrEqual(4);

      const verified = verifyPdfContent(pdfBuf, {
        expectedIdentifiers: [runId, ...expected115Rows.map((r) => r.refToken)],
        expectedArabicTokens: [
          'محكمة أ',
          'شمال القاهرة',
          'محكمة ب',
          'جنوب القاهرة',
          'محكمة ج',
          'استئناف',
          'القاهرة',
          'موكل جماعي',
          'خصم جماعي',
        ],
      });
      // Confirm wrapped court phrase "استئناف القاهرة" stays contiguous in logical, full-reversed, or line-wrapped visual order
      const reverseChars = (s: string) => s.split('').reverse().join('');
      const compactPdfText = verified.normalizedText.replace(/\s+/g, '');
      const validAppealForms = [
        'استئنافالقاهرة',
        reverseChars('استئنافالقاهرة'),
        reverseChars('استئناف') + reverseChars('القاهرة'),
      ];
      expect(
        validAppealForms.some((form) => compactPdfText.includes(form)),
        `Expected wrapped "استئناف القاهرة" in one of ${validAppealForms.join(' | ')}`
      ).toBe(true);
      // Confirm every single one of the 115 unique row references appears exactly once (no drops/duplicates)
      for (const expectedRow of expected115Rows) {
        const occurrences = verified.normalizedText.split(expectedRow.refToken).length - 1;
        expect(occurrences, `Expected ${expectedRow.refToken} once in 115-row PDF, found ${occurrences}`).toBe(1);
      }
      expect(verified.pageCount).toBeGreaterThanOrEqual(4);
      expect(verified.text).toMatch(/[\u0660-\u0669]/);
      expect(verified.text).not.toContain(SECRET_ROLL_TOKEN);
      expect(verified.text).not.toContain(SECRET_DECISION_TOKEN);
    } finally {
      await counter.close();
    }
  }, 90_000);

  it('returns limitResolution when over maxRows, rejects expectedSnapshotHash over limit, and detects snapshot mismatch after DB mutation', async () => {
    const overRoll = await buildCourtRollData(
      ownerActor,
      { preset: 'CUSTOM', dateFrom: '2028-03-06', dateTo: '2028-03-09' },
      { maxRows: 5 }
    );
    expect(overRoll.exceedsLimit).toBe(true);
    expect(overRoll.dayGroups).toEqual([]);
    expect(overRoll.limitResolution).not.toBeNull();
    expect(overRoll.limitResolution!.courtCounts.length).toBeGreaterThanOrEqual(3);
    expect(overRoll.limitResolution!.suggestedDateSplits.length).toBeGreaterThanOrEqual(1);

    await expect(
      buildCourtRollData(
        ownerActor,
        { preset: 'CUSTOM', dateFrom: '2028-03-06', dateTo: '2028-03-09', expectedSnapshotHash: overRoll.snapshotHash },
        { maxRows: 5 }
      )
    ).rejects.toThrow(ExportValidationError);

    const before = await buildCourtRollData(ownerActor, { preset: 'CUSTOM', dateFrom: '2027-06-15', dateTo: '2027-06-15' });
    await getPrismaClient().hearing.update({
      where: { id: hTodayTimedId },
      data: { version: { increment: 1 }, courtHall: 'قاعة محدثة' },
    });

    await expect(
      buildCourtRollData(ownerActor, {
        preset: 'CUSTOM',
        dateFrom: '2027-06-15',
        dateTo: '2027-06-15',
        expectedSnapshotHash: before.snapshotHash,
      })
    ).rejects.toBeInstanceOf(CourtRollSnapshotChangedError);
  }, 30_000);
});