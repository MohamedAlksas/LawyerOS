import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import type { Pool } from 'pg';
import { closeDbPool } from '@/lib/db';
import { getEnv } from '@/lib/env';
import { formatUtcDateToIsoDate } from '@/lib/cairo-date';
import type { Actor } from '@/modules/identity/types';
import { authorizeDownload } from '@/modules/documents/document-service';
import { getMatterFinanceSummary, getClientStatement } from '@/modules/finance/finance-service';
import { openMatter } from '@/modules/matters/matter-service';
import { getTodayOverview } from '@/modules/productivity/productivity-service';
import { createDedicatedTestDatabase } from '../helpers/test-db';
import { deployMigrationsToDatabase } from '../helpers/isolated-next-server';
import {
  seedT20PilotData,
  T20SeedDateConflictError,
  type SeedT20Manifest,
} from '../../scripts/pilot/t20/seed-pilot';
import {
  T20_EXPECTED_FINANCE_M1,
  T20_PILOT_OWNER_EMAIL,
  T20InvalidReferenceDateError,
} from '../../scripts/pilot/t20/dataset-spec';
import { countPdfPages } from '../../scripts/pilot/t20/synthetic-files';

function resetGlobalPrismaCache(): void {
  (globalThis as Record<string, unknown>).__lawoffice_prisma = undefined;
}

describe('T20 Integration: Idempotent non-destructive synthetic pilot seeding (real PostgreSQL)', () => {
  let dedicated: Awaited<ReturnType<typeof createDedicatedTestDatabase>>;
  let pool: Pool;
  let prisma: PrismaClient;
  let storageRoot: string;
  let actor: Actor;
  let prevDbUrl: string | undefined;
  let prevTestDbUrl: string | undefined;
  let prevDocsRoot: string | undefined;
  let manifest1: SeedT20Manifest;
  const runId = randomUUID().slice(0, 8);
  const ownerId = randomUUID();
  const ownerEmail = `t20.int.${runId}@diwan.test`;
  const lawyerCreatedMatterTitle = `ملف أنشأه المحامي يدوياً أثناء التجربة ${runId}`;

  beforeAll(async () => {
    dedicated = await createDedicatedTestDatabase(`lawoffice_t20_seed_${runId}_test`);
    deployMigrationsToDatabase(dedicated.url);

    prevDbUrl = process.env.DATABASE_URL;
    prevTestDbUrl = process.env.TEST_DATABASE_URL;
    prevDocsRoot = process.env.DOCUMENTS_STORAGE_ROOT;
    storageRoot = path.join(os.tmpdir(), `lawoffice-t20-seed-int-${runId}`);
    fs.mkdirSync(storageRoot, { recursive: true });

    const dummyDev = new URL(dedicated.url);
    dummyDev.pathname = '/lawoffice_t20_unused_dev';
    await closeDbPool();
    resetGlobalPrismaCache();
    process.env.DATABASE_URL = dummyDev.toString();
    process.env.TEST_DATABASE_URL = dedicated.url;
    process.env.DOCUMENTS_STORAGE_ROOT = storageRoot;
    getEnv(true);

    pool = dedicated.pool;
    const adapter = new PrismaPg(pool);
    prisma = new PrismaClient({ adapter });

    await prisma.user.create({
      data: {
        id: ownerId,
        name: 'محامي تكامل T20 تجريبي',
        email: ownerEmail,
        emailVerified: true,
        role: 'OWNER',
        twoFactorEnabled: true,
      },
    });
    actor = {
      id: ownerId,
      email: ownerEmail,
      name: 'محامي تكامل T20 تجريبي',
      role: 'OWNER',
      sessionId: `t20-int-${runId}`,
      twoFactorVerified: true,
    };
  }, 120_000);

  afterAll(async () => {
    try {
      await prisma.$disconnect();
      await closeDbPool();
      resetGlobalPrismaCache();
      await dedicated.drop();
    } finally {
      if (prevDbUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDbUrl;
      if (prevTestDbUrl === undefined) delete process.env.TEST_DATABASE_URL;
      else process.env.TEST_DATABASE_URL = prevTestDbUrl;
      if (prevDocsRoot === undefined) delete process.env.DOCUMENTS_STORAGE_ROOT;
      else process.env.DOCUMENTS_STORAGE_ROOT = prevDocsRoot;
      getEnv(true);
      if (fs.existsSync(storageRoot)) {
        fs.rmSync(storageRoot, { recursive: true, force: true });
      }
    }
  }, 60_000);

  it('seeds complete T20 synthetic dataset matching exact financial oracle, unknown times, and 20-page PDF', async () => {
    const envForGuard: Record<string, string | undefined> = {
      ...process.env,
      DATABASE_URL: dedicated.url,
      LAWOFFICE_T20_PILOT_MODE: 'PILOT_DISPOSABLE_VERIFY',
      LAWOFFICE_T20_EXPECTED_DB: `lawoffice_t20_seed_${runId}_test`,
      LAWOFFICE_T20_EXPECTED_PORT: undefined,
      LAWOFFICE_T20_EXPECTED_ROLE: undefined,
      DOCUMENTS_STORAGE_ROOT: storageRoot,
      BETTER_AUTH_URL: 'http://127.0.0.1:3215',
      LAWOFFICE_T20_APP_URL: 'http://127.0.0.1:3215',
    };

    manifest1 = await seedT20PilotData({
      expectedMode: 'PILOT_DISPOSABLE_VERIFY',
      actor,
      referenceDateCairo: '2026-12-31',
      prismaOverride: prisma,
      documentsStorageRoot: storageRoot,
      useChromiumForPdfs: false,
      env: envForGuard,
    });

    expect(manifest1.counts.parties).toBe(10);
    expect(manifest1.counts.matters).toBe(5);
    expect(manifest1.counts.proceedings).toBe(6);
    expect(manifest1.counts.hearings).toBe(7);
    expect(manifest1.counts.tasks).toBe(5);
    expect(manifest1.counts.deadlines).toBe(2);
    expect(manifest1.counts.documents).toBe(4);
    expect(manifest1.counts.documentVersions).toBe(5);
    expect(manifest1.counts.pdf20PageCount).toBe(20);
    expect(manifest1.observedFinanceM1.matchesExpectedOracle).toBe(true);
    expect(manifest1.verifiedDates.allMatched).toBe(true);

    // Year-rollover date readback directly from PostgreSQL (Day A = 2026-12-31)
    const h1 = await prisma.hearing.findUniqueOrThrow({ where: { id: manifest1.entities.hearings.H1 } });
    const h2 = await prisma.hearing.findUniqueOrThrow({ where: { id: manifest1.entities.hearings.H2 } });
    const h3 = await prisma.hearing.findUniqueOrThrow({ where: { id: manifest1.entities.hearings.H3 } });
    const h4 = await prisma.hearing.findUniqueOrThrow({ where: { id: manifest1.entities.hearings.H4 } });
    const h6 = await prisma.hearing.findUniqueOrThrow({ where: { id: manifest1.entities.hearings.H6 } });
    const h7 = await prisma.hearing.findUniqueOrThrow({ where: { id: manifest1.entities.hearings.H7 } });
    expect(formatUtcDateToIsoDate(h1.hearingDate)).toBe('2026-12-31');
    expect(formatUtcDateToIsoDate(h2.hearingDate)).toBe('2026-12-31');
    expect(formatUtcDateToIsoDate(h3.hearingDate)).toBe('2026-12-31');
    expect(formatUtcDateToIsoDate(h4.hearingDate)).toBe('2027-01-01');
    expect(formatUtcDateToIsoDate(h7.hearingDate)).toBe('2026-12-28');
    expect(h7.status).toBe('COMPLETED');
    expect(h2.hearingTime).toBeNull();
    expect(h6.hearingTime).toBeNull();

    const t3 = await prisma.task.findUniqueOrThrow({ where: { id: manifest1.entities.tasks.T3 } });
    const t4 = await prisma.task.findUniqueOrThrow({ where: { id: manifest1.entities.tasks.T4 } });
    expect(formatUtcDateToIsoDate(t3.dueDate)).toBe('2026-12-29');
    expect(t3.status).toBe('OPEN');
    expect(formatUtcDateToIsoDate(t4.dueDate)).toBe('2026-12-30');
    expect(t4.status).toBe('DONE');

    // Deadlines: DL1 remains DRAFT; DL2 is CONFIRMED
    const dl1 = await prisma.deadline.findUniqueOrThrow({ where: { id: manifest1.entities.deadlines.DL1 } });
    const dl2 = await prisma.deadline.findUniqueOrThrow({ where: { id: manifest1.entities.deadlines.DL2 } });
    expect(formatUtcDateToIsoDate(dl1.dueDate)).toBe('2027-01-10');
    expect(dl1.status).toBe('DRAFT');
    expect(formatUtcDateToIsoDate(dl2.dueDate)).toBe('2027-01-14');
    expect(dl2.status).toBe('CONFIRMED');

    // Authorized download of D1 yields valid 20-page PDF
    const download = await authorizeDownload(actor, manifest1.entities.documents.D1, undefined, {
      prismaOverride: prisma,
    });
    const pdfBytes = await download.readBytes();
    if (download.close) await download.close();
    expect(countPdfPages(pdfBytes)).toBe(20);

    // Independent financial verification via public module interfaces
    const m1Summary = await getMatterFinanceSummary(actor, manifest1.entities.matters.M1, {
      prismaOverride: prisma,
    });
    expect(BigInt(m1Summary.feesDuePiastres)).toBe(T20_EXPECTED_FINANCE_M1.outstandingFeesPiastres);
    expect(BigInt(m1Summary.expensesDuePiastres)).toBe(
      T20_EXPECTED_FINANCE_M1.outstandingExpensesPiastres
    );
    expect(BigInt(m1Summary.advanceAvailablePiastres)).toBe(
      T20_EXPECTED_FINANCE_M1.remainingAdvancePiastres
    );

    const p1Statement = await getClientStatement(
      actor,
      { partyId: manifest1.entities.parties.P1, matterId: manifest1.entities.matters.M1 },
      { prismaOverride: prisma }
    );
    expect(BigInt(p1Statement.feesDuePiastres)).toBe(600_000n);
    expect(BigInt(p1Statement.expensesDuePiastres)).toBe(75_000n);
    expect(BigInt(p1Statement.advanceAvailablePiastres)).toBe(150_000n);
    expect(T20_PILOT_OWNER_EMAIL).toBe('pilot.t20@diwan.test');
  }, 60_000);

  it('reruns Day A idempotently, refuses unsafe SINGLE_DATE reuse for Day B, preserves lawyer record, and supports DATE_ISOLATED Day B + repeat B', async () => {
    const extraMatter = await openMatter(
      actor,
      {
        title: lawyerCreatedMatterTitle,
        kind: 'CONSULTATION',
        status: 'ACTIVE',
        initialClientId: manifest1.entities.parties.P1,
        idempotencyKey: `t20-extra-matter-${runId}`,
      },
      { prismaOverride: prisma }
    );

    const envForGuard: Record<string, string | undefined> = {
      ...process.env,
      DATABASE_URL: dedicated.url,
      LAWOFFICE_T20_PILOT_MODE: 'PILOT_DISPOSABLE_VERIFY',
      LAWOFFICE_T20_EXPECTED_DB: `lawoffice_t20_seed_${runId}_test`,
      LAWOFFICE_T20_EXPECTED_PORT: undefined,
      LAWOFFICE_T20_EXPECTED_ROLE: undefined,
      DOCUMENTS_STORAGE_ROOT: storageRoot,
      BETTER_AUTH_URL: 'http://127.0.0.1:3215',
      LAWOFFICE_T20_APP_URL: 'http://127.0.0.1:3215',
    };

    // Repeat Day A (2026-12-31)
    const manifest2 = await seedT20PilotData({
      expectedMode: 'PILOT_DISPOSABLE_VERIFY',
      actor,
      referenceDateCairo: '2026-12-31',
      prismaOverride: prisma,
      documentsStorageRoot: storageRoot,
      useChromiumForPdfs: false,
      env: envForGuard,
    });

    expect(manifest2.counts.createdInThisRun).toBe(0);
    expect(manifest2.verifiedDates.allMatched).toBe(true);
    expect(manifest2.entities.matters.M1).toBe(manifest1.entities.matters.M1);
    expect(manifest2.entities.documents.D1).toBe(manifest1.entities.documents.D1);
    expect(manifest2.entities.finance.m1FeePaymentTxId).toBe(
      manifest1.entities.finance.m1FeePaymentTxId
    );

    // Negative control: invalid reference date rejected BEFORE any DB write
    await expect(
      seedT20PilotData({
        expectedMode: 'PILOT_DISPOSABLE_VERIFY',
        actor,
        referenceDateCairo: '2026-02-30',
        prismaOverride: prisma,
        documentsStorageRoot: storageRoot,
        useChromiumForPdfs: false,
        env: envForGuard,
      })
    ).rejects.toBeInstanceOf(T20InvalidReferenceDateError);

    // Negative control: SINGLE_DATE rerun with Day B (2027-01-15) MUST refuse without modifying Day A
    await expect(
      seedT20PilotData({
        expectedMode: 'PILOT_DISPOSABLE_VERIFY',
        actor,
        referenceDateCairo: '2027-01-15',
        datasetScope: 'SINGLE_DATE',
        prismaOverride: prisma,
        documentsStorageRoot: storageRoot,
        useChromiumForPdfs: false,
        env: envForGuard,
      })
    ).rejects.toBeInstanceOf(T20SeedDateConflictError);

    // Day A H1 must still be on 2026-12-31
    const h1Unchanged = await prisma.hearing.findUniqueOrThrow({ where: { id: manifest1.entities.hearings.H1 } });
    expect(formatUtcDateToIsoDate(h1Unchanged.hearingDate)).toBe('2026-12-31');

    // Day B (2027-01-15) with explicit DATE_ISOLATED scope
    const manifestDayB1 = await seedT20PilotData({
      expectedMode: 'PILOT_DISPOSABLE_VERIFY',
      actor,
      referenceDateCairo: '2027-01-15',
      datasetScope: 'DATE_ISOLATED',
      prismaOverride: prisma,
      documentsStorageRoot: storageRoot,
      useChromiumForPdfs: false,
      env: envForGuard,
    });
    expect(manifestDayB1.datasetScope).toBe('DATE_ISOLATED');
    expect(manifestDayB1.verifiedDates.allMatched).toBe(true);
    expect(manifestDayB1.observedFinanceM1.matchesExpectedOracle).toBe(true);
    expect(manifestDayB1.entities.matters.M1).not.toBe(manifest1.entities.matters.M1);
    expect(manifestDayB1.verifiedDates.hearings.H1.actualDate).toBe('2027-01-15');
    expect(manifestDayB1.verifiedDates.hearings.H2.actualTime).toBeNull();
    expect(manifestDayB1.verifiedDates.hearings.H4.actualDate).toBe('2027-01-16');

    const countBeforeRepeatB = {
      matters: await prisma.matter.count({ where: { createdById: ownerId } }),
      hearings: await prisma.hearing.count(),
      tasks: await prisma.task.count(),
      deadlines: await prisma.deadline.count(),
      docVersions: await prisma.documentVersion.count(),
      txs: await prisma.moneyTransaction.count(),
      allocs: await prisma.moneyAllocation.count(),
    };
    expect(countBeforeRepeatB.matters).toBe(11); // 5 Day A + 1 lawyer + 5 Day B

    // Repeat Day B
    const manifestDayB2 = await seedT20PilotData({
      expectedMode: 'PILOT_DISPOSABLE_VERIFY',
      actor,
      referenceDateCairo: '2027-01-15',
      datasetScope: 'DATE_ISOLATED',
      prismaOverride: prisma,
      documentsStorageRoot: storageRoot,
      useChromiumForPdfs: false,
      env: envForGuard,
    });
    expect(manifestDayB2.counts.createdInThisRun).toBe(0);
    expect(await prisma.matter.count({ where: { createdById: ownerId } })).toBe(countBeforeRepeatB.matters);
    expect(await prisma.hearing.count()).toBe(countBeforeRepeatB.hearings);
    expect(await prisma.task.count()).toBe(countBeforeRepeatB.tasks);
    expect(await prisma.deadline.count()).toBe(countBeforeRepeatB.deadlines);
    expect(await prisma.documentVersion.count()).toBe(countBeforeRepeatB.docVersions);
    expect(await prisma.moneyTransaction.count()).toBe(countBeforeRepeatB.txs);
    expect(await prisma.moneyAllocation.count()).toBe(countBeforeRepeatB.allocs);

    // Extra lawyer-created matter and Day A records & balances remain preserved
    const preserved = await prisma.matter.findUnique({ where: { id: extraMatter.matter.id } });
    expect(preserved?.title).toBe(lawyerCreatedMatterTitle);
    const dayAM1 = await getMatterFinanceSummary(actor, manifest1.entities.matters.M1, { prismaOverride: prisma });
    const dayBM1 = await getMatterFinanceSummary(actor, manifestDayB1.entities.matters.M1, { prismaOverride: prisma });
    expect(BigInt(dayAM1.feesDuePiastres)).toBe(600_000n);
    expect(BigInt(dayBM1.feesDuePiastres)).toBe(600_000n);
    expect(BigInt(dayBM1.expensesDuePiastres)).toBe(75_000n);
    expect(BigInt(dayBM1.advanceAvailablePiastres)).toBe(150_000n);
  }, 120_000);

  it('T20-DR-02 service check: getTodayOverview formats singular Arabic alerts naturally', async () => {
    const dedicatedAlert = await createDedicatedTestDatabase(`lawoffice_t20_alert_${runId}_test`);
    deployMigrationsToDatabase(dedicatedAlert.url);
    const prevTest = process.env.TEST_DATABASE_URL;
    const prevDev = process.env.DATABASE_URL;
    const dummyDev = new URL(dedicatedAlert.url);
    dummyDev.pathname = '/lawoffice_t20_alert_unused';
    await closeDbPool();
    resetGlobalPrismaCache();
    process.env.DATABASE_URL = dummyDev.toString();
    process.env.TEST_DATABASE_URL = dedicatedAlert.url;
    getEnv(true);
    const alertPrisma = new PrismaClient({ adapter: new PrismaPg(dedicatedAlert.pool) });
    try {
      const alertOwnerId = randomUUID();
      await alertPrisma.user.create({
        data: {
          id: alertOwnerId,
          name: 'محامي تنبيهات T20',
          email: `t20.alert.${runId}@diwan.test`,
          emailVerified: true,
          role: 'OWNER',
          twoFactorEnabled: true,
        },
      });
      const alertActor: Actor = {
        id: alertOwnerId,
        email: `t20.alert.${runId}@diwan.test`,
        name: 'محامي تنبيهات T20',
        role: 'OWNER',
        sessionId: `alert-${runId}`,
        twoFactorVerified: true,
      };
      await seedT20PilotData({
        expectedMode: 'PILOT_DISPOSABLE_VERIFY',
        actor: alertActor,
        prismaOverride: alertPrisma,
        documentsStorageRoot: storageRoot,
        useChromiumForPdfs: false,
        env: {
          ...process.env,
          DATABASE_URL: dedicatedAlert.url,
          TEST_DATABASE_URL: dedicatedAlert.url,
          LAWOFFICE_T20_PILOT_MODE: 'PILOT_DISPOSABLE_VERIFY',
          LAWOFFICE_T20_EXPECTED_DB: `lawoffice_t20_alert_${runId}_test`,
          LAWOFFICE_T20_EXPECTED_PORT: undefined,
          LAWOFFICE_T20_EXPECTED_ROLE: undefined,
          DOCUMENTS_STORAGE_ROOT: storageRoot,
          BETTER_AUTH_URL: 'http://127.0.0.1:3216',
          LAWOFFICE_T20_APP_URL: 'http://127.0.0.1:3216',
        },
      });
      const overview = await getTodayOverview(alertActor);
      const items = overview.operatingAlerts.alertItems ?? [];
      expect(items.find((i) => i.kind === 'DRAFT_DEADLINES')?.message).toBe(
        'يوجد موعد قانوني واحد في حالة مسودة يحتاج إلى مراجعة واعتماد يدوي.'
      );
      expect(items.find((i) => i.kind === 'OVERDUE_TASKS')?.message).toBe(
        'توجد مهمة واحدة متأخرة عن موعدها.'
      );
    } finally {
      await alertPrisma.$disconnect();
      await closeDbPool();
      resetGlobalPrismaCache();
      process.env.DATABASE_URL = prevDev;
      process.env.TEST_DATABASE_URL = prevTest;
      getEnv(true);
      await dedicatedAlert.drop();
    }
  }, 90_000);
});
