import crypto from 'node:crypto';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import { getEnv } from '@/lib/env';
import { getCairoTodayDateString } from '@/lib/cairo-date';
import { getCairoTodayAndTomorrow } from '@/lib/arabic-date-input';
import { recordMatterExpense } from '@/modules/finance';
import {
  buildAuthorizedReportData,
  buildCourtRollData,
  ExportValidationError,
} from '@/modules/operations';
import { createTask, getTask } from '@/modules/productivity';
import {
  confirmDeadline,
  createDeadline,
  getDeadline,
  getHearing,
  scheduleHearing,
} from '@/modules/scheduling';
import { cleanupMatterFixtures, cleanupReferenceFixtures } from '../helpers/matter-test-helper';
import {
  cleanupPartyFixtures,
  createSyntheticActor,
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

describe('T20 UX-C date persistence and inclusive range roundtrip (real PostgreSQL)', () => {
  const runId = crypto.randomUUID().slice(0, 8);
  let db: Awaited<ReturnType<typeof createDedicatedTestDatabase>>;
  let previousTestDbUrl: string | undefined;

  let ownerId: string;
  let ownerSessionId: string;
  let ownerActor: ReturnType<typeof createSyntheticActor>;

  let courtId: string;
  let boundaryCourtId: string;
  let partyId: string;
  let matterId: string;
  let clientMatterPartyId: string;
  let proceedingId: string;
  let boundaryProceedingId: string;

  const createdMatterIds: string[] = [];
  const createdPartyIds: string[] = [];
  const createdCourtIds: string[] = [];

  beforeAll(async () => {
    validateTestEnvironment();
    setupTestEncryptionKeys();
    previousTestDbUrl = process.env.TEST_DATABASE_URL;

    db = await createDedicatedTestDatabase(`t20_ux_cal_${runId}_test`);
    process.env.TEST_DATABASE_URL = db.url;
    await clearGlobalSingletons();
    getEnv(true);
    runPrismaMigrateDeploy(db.url);

    const prisma = getPrismaClient();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 2 * 60 * 60 * 1000);

    ownerId = crypto.randomUUID();
    ownerSessionId = crypto.randomUUID();

    await prisma.user.create({
      data: {
        id: ownerId,
        name: `أستاذ اختبار التقويم ${runId}`,
        email: `ux-cal-${runId}@office.test`,
        emailVerified: true,
        role: 'OWNER',
        twoFactorEnabled: true,
        credentialVersion: 1,
      },
    });
    await prisma.twoFactor.create({
      data: {
        id: crypto.randomUUID(),
        userId: ownerId,
        secret: 'synthetic-ux-cal-secret',
        backupCodes: '[]',
        verified: true,
      },
    });
    await prisma.session.create({
      data: {
        id: ownerSessionId,
        userId: ownerId,
        token: `ux-cal-tok-${runId}`,
        expiresAt,
        createdAt: now,
        updatedAt: now,
        credentialVersion: 1,
      },
    });

    ownerActor = createSyntheticActor({
      id: ownerId,
      name: `أستاذ اختبار التقويم ${runId}`,
      email: `ux-cal-${runId}@office.test`,
      sessionId: ownerSessionId,
      twoFactorVerified: true,
    });

    const court = await prisma.court.create({
      data: {
        name: `محكمة اختبار التقويم ${runId}`,
        code: `CAL-${runId.toUpperCase()}`,
        isActive: true,
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    const boundaryCourt = await prisma.court.create({
      data: {
        name: `محكمة حدود النطاق ${runId}`,
        code: `CALB-${runId.toUpperCase()}`,
        isActive: true,
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    courtId = court.id;
    boundaryCourtId = boundaryCourt.id;
    createdCourtIds.push(courtId, boundaryCourtId);

    const party = await prisma.party.create({
      data: {
        kind: 'PERSON',
        name: `موكل اختبار التقويم ${runId}`,
        nameNormalized: `موكل اختبار التقويم ${runId}`,
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    partyId = party.id;
    createdPartyIds.push(partyId);

    const matter = await prisma.matter.create({
      data: {
        fileCode: `CAL-INT-${runId}`,
        title: `دعوى اختبار استمرارية التواريخ ${runId}`,
        titleNormalized: `دعوى اختبار استمرارية التواريخ ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        verificationStatus: 'VERIFIED',
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    matterId = matter.id;
    createdMatterIds.push(matterId);

    const mp = await prisma.matterParty.create({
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
    clientMatterPartyId = mp.id;

    const proc = await prisma.proceeding.create({
      data: {
        matterId,
        courtId,
        instance: 'FIRST_INSTANCE',
        numberText: '3301',
        yearLabel: '2026',
        registerType: 'مدني كلي',
        status: 'ACTIVE',
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    proceedingId = proc.id;

    const bProc = await prisma.proceeding.create({
      data: {
        matterId,
        courtId: boundaryCourtId,
        instance: 'APPEAL',
        numberText: '4402',
        yearLabel: '2026',
        registerType: 'استئناف مدني',
        status: 'ACTIVE',
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    boundaryProceedingId = bProc.id;

    // Seed boundary hearings for inclusive HEARING_LIST and Court Roll checks.
    for (const ymd of ['2026-11-09', '2026-11-10', '2026-11-15', '2026-11-16']) {
      await scheduleHearing(ownerActor, {
        proceedingId: boundaryProceedingId,
        hearingDate: ymd,
        hearingTime: null,
        purpose: `جلسة حدية ${ymd}`,
        idempotencyKey: `cal-boundary-${runId}-${ymd}`,
      });
    }
  }, 120_000);

  afterAll(async () => {
    try {
      const prisma = getPrismaClient();
      await deleteHearingResultsForTest(prisma, { createdById: ownerId }).catch(() => {});
      await deleteAuditEventsForTest(prisma, { userId: ownerId }).catch(() => {});
      await prisma.jobRun.deleteMany({
        where: { sourceId: { in: [matterId] } },
      }).catch(() => {});
      await cleanupMatterFixtures(prisma, createdMatterIds).catch(() => {});
      await cleanupPartyFixtures(prisma, createdPartyIds).catch(() => {});
      await cleanupReferenceFixtures(prisma, { courtIds: createdCourtIds }).catch(() => {});
      await cleanupTrackedFixtures(db.pool, { userIds: [ownerId] }).catch(() => {});
    } finally {
      await clearGlobalSingletons();
      if (previousTestDbUrl === undefined) delete process.env.TEST_DATABASE_URL;
      else process.env.TEST_DATABASE_URL = previousTestDbUrl;
      await db?.drop().catch(() => {});
    }
  });

  it('roundtrips Hearing dates across Cairo winter EET midnight, summer DST EEST midnight, transitions, and leap day with null time', async () => {
    const prisma = getPrismaClient();

    // Winter EET (UTC+2): 21:59:59Z stays 2026-12-30; 22:00:00Z rolls to 2026-12-31.
    const winterBefore = getCairoTodayDateString(new Date('2026-12-30T21:59:59Z'));
    const winterAfter = getCairoTodayDateString(new Date('2026-12-30T22:00:00Z'));
    expect(winterBefore).toBe('2026-12-30');
    expect(winterAfter).toBe('2026-12-31');
    expect(getCairoTodayAndTomorrow(new Date('2026-12-30T21:59:59Z'))).toEqual({
      today: '2026-12-30',
      tomorrow: '2026-12-31',
    });

    // Summer EEST (UTC+3): 20:59:59Z stays 2026-07-15; 21:00:00Z rolls to 2026-07-16.
    const summerBefore = getCairoTodayDateString(new Date('2026-07-15T20:59:59Z'));
    const summerAfter = getCairoTodayDateString(new Date('2026-07-15T21:00:00Z'));
    expect(summerBefore).toBe('2026-07-15');
    expect(summerAfter).toBe('2026-07-16');
    expect(getCairoTodayAndTomorrow(new Date('2026-07-15T20:59:59Z'))).toEqual({
      today: '2026-07-15',
      tomorrow: '2026-07-16',
    });

    const datesToPersist = [
      winterBefore,
      winterAfter,
      summerBefore,
      summerAfter,
      '2026-04-24', // Cairo spring DST transition date
      '2026-10-29', // Cairo fall DST transition date
      '2028-02-29', // Gregorian leap day
    ];

    for (const targetDate of datesToPersist) {
      const created = await scheduleHearing(ownerActor, {
        proceedingId,
        hearingDate: targetDate,
        hearingTime: null,
        purpose: `اختبار بقاء التاريخ ${targetDate}`,
        idempotencyKey: `cal-h-${runId}-${targetDate}`,
      });

      const reloaded = await getHearing(ownerActor, created.id);
      const dbRow = await prisma.hearing.findUniqueOrThrow({
        where: { id: created.id },
        select: { hearingDate: true, hearingTime: true },
      });

      expect(reloaded.hearingDate).toBe(targetDate);
      expect(reloaded.hearingTime ?? null).toBeNull();
      expect(dbRow.hearingDate.toISOString()).toBe(`${targetDate}T00:00:00.000Z`);
      expect(dbRow.hearingTime).toBeNull();
    }
  });

  it('roundtrips Deadline draft and confirmed date-only values without shifting or inventing time', async () => {
    const prisma = getPrismaClient();
    const targetDate = '2026-12-30';

    const draft = await createDeadline(ownerActor, {
      matterId,
      proceedingId,
      title: `موعد استئناف اختبار ${runId}`,
      dueDate: targetDate,
      dueTime: null,
      source: 'مادة قانونية اختبارية',
      basisNotes: 'مراجعة يدوية لاختبار استمرارية التاريخ',
      idempotencyKey: `cal-dl-create-${runId}`,
    });

    const reloadedDraft = await getDeadline(ownerActor, draft.id);
    expect(reloadedDraft.status).toBe('DRAFT');
    expect(reloadedDraft.dueDate).toBe(targetDate);
    expect(reloadedDraft.dueTime).toBeNull();

    const confirmed = await confirmDeadline(ownerActor, {
      deadlineId: draft.id,
      expectedVersion: reloadedDraft.version,
      dueDate: targetDate,
      dueTime: null,
      source: 'مادة قانونية اختبارية',
      basisNotes: 'تأكيد يدوي لاختبار استمرارية التاريخ',
      lawyerReviewed: true,
      confirmationAccepted: true,
      idempotencyKey: `cal-dl-confirm-${runId}`,
    });

    const reloadedConfirmed = await getDeadline(ownerActor, confirmed.id);
    const dbRow = await prisma.deadline.findUniqueOrThrow({
      where: { id: draft.id },
      select: { status: true, dueDate: true, dueTime: true },
    });

    expect(reloadedConfirmed.status).toBe('CONFIRMED');
    expect(reloadedConfirmed.dueDate).toBe(targetDate);
    expect(reloadedConfirmed.dueTime).toBeNull();
    expect(dbRow.status).toBe('CONFIRMED');
    expect(dbRow.dueDate?.toISOString()).toBe(`${targetDate}T00:00:00.000Z`);
    expect(dbRow.dueTime).toBeNull();
  });

  it('roundtrips dated and undated Task dueDate values', async () => {
    const prisma = getPrismaClient();
    const targetDate = '2026-12-31';

    const datedTask = await createTask(ownerActor, {
      title: `مهمة بتاريخ محدد ${runId}`,
      matterId,
      proceedingId,
      dueDate: targetDate,
      dueTime: null,
      idempotencyKey: `cal-task-dated-${runId}`,
    });

    const undatedTask = await createTask(ownerActor, {
      title: `مهمة بدون تاريخ ${runId}`,
      matterId,
      dueDate: null,
      dueTime: null,
      idempotencyKey: `cal-task-undated-${runId}`,
    });

    const reloadedDated = await getTask(ownerActor, datedTask.id);
    const dbDated = await prisma.task.findUniqueOrThrow({
      where: { id: datedTask.id },
      select: { dueDate: true, dueTime: true },
    });
    expect(reloadedDated.dueDate).toBe(targetDate);
    expect(reloadedDated.dueTime).toBeNull();
    expect(dbDated.dueDate?.toISOString()).toBe(`${targetDate}T00:00:00.000Z`);
    expect(dbDated.dueTime).toBeNull();

    const reloadedUndated = await getTask(ownerActor, undatedTask.id);
    const dbUndated = await prisma.task.findUniqueOrThrow({
      where: { id: undatedTask.id },
      select: { dueDate: true, dueTime: true },
    });
    expect(reloadedUndated.dueDate).toBeNull();
    expect(reloadedUndated.dueTime).toBeNull();
    expect(dbUndated.dueDate).toBeNull();
    expect(dbUndated.dueTime).toBeNull();
  });

  it('roundtrips reimbursable expense MoneyTransaction transactionDate as date-only', async () => {
    const prisma = getPrismaClient();
    const expenseDate = '2026-10-29';

    const posted = await recordMatterExpense(ownerActor, {
      kind: 'REIMBURSABLE_EXPENSE',
      matterId,
      clientMatterPartyId,
      proceedingId,
      expenseDate,
      paymentMethod: 'CASH',
      category: 'COURT_FEES',
      description: `رسوم محكمة اختبار التقويم ${runId}`,
      totalAmountPiastres: '15000',
      fundingMode: 'LAWYER',
      idempotencyKey: `cal-exp-${runId}`,
    });

    const dbTx = await prisma.moneyTransaction.findUniqueOrThrow({
      where: { id: posted.transaction.id },
      select: { transactionDate: true, status: true },
    });

    expect(posted.transaction.transactionDate).toBe(expenseDate);
    expect(dbTx.status).toBe('POSTED');
    expect(dbTx.transactionDate.toISOString()).toBe(`${expenseDate}T00:00:00.000Z`);
  });

  it('treats HEARING_LIST report endpoints inclusively including same-day ranges (from === to)', async () => {
    const multiDay = await buildAuthorizedReportData(ownerActor, {
      reportType: 'HEARING_LIST',
      dateFrom: '2026-11-10',
      dateTo: '2026-11-15',
      courtId: boundaryCourtId,
      matterId,
      includeFinancialDetails: false,
      includeDocuments: false,
    });
    expect(multiDay.kind).toBe('HEARING_LIST');
    if (multiDay.kind === 'HEARING_LIST') {
      expect(multiDay.rows.map((r) => r.hearingDate)).toEqual(['2026-11-10', '2026-11-15']);
      expect(multiDay.totalRowCount).toBe(2);
    }

    const sameDayFrom = await buildAuthorizedReportData(ownerActor, {
      reportType: 'HEARING_LIST',
      dateFrom: '2026-11-10',
      dateTo: '2026-11-10',
      courtId: boundaryCourtId,
      matterId,
      includeFinancialDetails: false,
      includeDocuments: false,
    });
    expect(sameDayFrom.kind).toBe('HEARING_LIST');
    if (sameDayFrom.kind === 'HEARING_LIST') {
      expect(sameDayFrom.rows.map((r) => r.hearingDate)).toEqual(['2026-11-10']);
      expect(sameDayFrom.totalRowCount).toBe(1);
    }

    const sameDayTo = await buildAuthorizedReportData(ownerActor, {
      reportType: 'HEARING_LIST',
      dateFrom: '2026-11-15',
      dateTo: '2026-11-15',
      courtId: boundaryCourtId,
      matterId,
      includeFinancialDetails: false,
      includeDocuments: false,
    });
    expect(sameDayTo.kind).toBe('HEARING_LIST');
    if (sameDayTo.kind === 'HEARING_LIST') {
      expect(sameDayTo.rows.map((r) => r.hearingDate)).toEqual(['2026-11-15']);
      expect(sameDayTo.totalRowCount).toBe(1);
    }
  });

  it('treats Court Roll custom range endpoints inclusively, supports from === to, and rejects reversed ranges', async () => {
    const multiDay = await buildCourtRollData(ownerActor, {
      preset: 'CUSTOM',
      dateFrom: '2026-11-10',
      dateTo: '2026-11-15',
      courtId: boundaryCourtId,
    });
    const multiDates = multiDay.dayGroups.flatMap((dg) =>
      dg.courtGroups.flatMap((cg) => cg.rows.map((r) => r.hearingDate))
    );
    expect(multiDay.filters.dateFrom).toBe('2026-11-10');
    expect(multiDay.filters.dateTo).toBe('2026-11-15');
    expect(multiDay.totalRowCount).toBe(2);
    expect(multiDates).toEqual(['2026-11-10', '2026-11-15']);

    const sameDay = await buildCourtRollData(ownerActor, {
      preset: 'CUSTOM',
      dateFrom: '2026-11-10',
      dateTo: '2026-11-10',
      courtId: boundaryCourtId,
    });
    const sameDayDates = sameDay.dayGroups.flatMap((dg) =>
      dg.courtGroups.flatMap((cg) => cg.rows.map((r) => r.hearingDate))
    );
    expect(sameDay.totalRowCount).toBe(1);
    expect(sameDayDates).toEqual(['2026-11-10']);

    await expect(
      buildCourtRollData(ownerActor, {
        preset: 'CUSTOM',
        dateFrom: '2026-11-15',
        dateTo: '2026-11-10',
        courtId: boundaryCourtId,
      })
    ).rejects.toThrow(ExportValidationError);
  });
});