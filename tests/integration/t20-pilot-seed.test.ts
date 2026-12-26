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
import type { Actor } from '@/modules/identity/types';
import { authorizeDownload } from '@/modules/documents/document-service';
import { getMatterFinanceSummary, getClientStatement } from '@/modules/finance/finance-service';
import { openMatter } from '@/modules/matters/matter-service';
import { createDedicatedTestDatabase } from '../helpers/test-db';
import { deployMigrationsToDatabase } from '../helpers/isolated-next-server';
import { seedT20PilotData, type SeedT20Manifest } from '../../scripts/pilot/t20/seed-pilot';
import {
  T20_EXPECTED_FINANCE_M1,
  T20_PILOT_OWNER_EMAIL,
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
    };

    manifest1 = await seedT20PilotData({
      expectedMode: 'PILOT_DISPOSABLE_VERIFY',
      actor,
      referenceDateCairo: '2026-12-27',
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

    // Unknown hearing times remain strictly null in PostgreSQL
    const h2 = await prisma.hearing.findUniqueOrThrow({ where: { id: manifest1.entities.hearings.H2 } });
    const h6 = await prisma.hearing.findUniqueOrThrow({ where: { id: manifest1.entities.hearings.H6 } });
    expect(h2.hearingTime).toBeNull();
    expect(h6.hearingTime).toBeNull();

    // Deadlines: DL1 remains DRAFT; DL2 is CONFIRMED
    const dl1 = await prisma.deadline.findUniqueOrThrow({ where: { id: manifest1.entities.deadlines.DL1 } });
    const dl2 = await prisma.deadline.findUniqueOrThrow({ where: { id: manifest1.entities.deadlines.DL2 } });
    expect(dl1.status).toBe('DRAFT');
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

  it('reruns idempotently with zero duplicates and preserves lawyer-created records intact', async () => {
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
    };

    const manifest2 = await seedT20PilotData({
      expectedMode: 'PILOT_DISPOSABLE_VERIFY',
      actor,
      referenceDateCairo: '2026-12-27',
      prismaOverride: prisma,
      documentsStorageRoot: storageRoot,
      useChromiumForPdfs: false,
      env: envForGuard,
    });

    expect(manifest2.counts.createdInThisRun).toBe(0);
    expect(manifest2.entities.matters.M1).toBe(manifest1.entities.matters.M1);
    expect(manifest2.entities.documents.D1).toBe(manifest1.entities.documents.D1);
    expect(manifest2.entities.finance.m1FeePaymentTxId).toBe(
      manifest1.entities.finance.m1FeePaymentTxId
    );

    // Extra lawyer-created matter is completely preserved!
    const preserved = await prisma.matter.findUnique({ where: { id: extraMatter.matter.id } });
    expect(preserved).not.toBeNull();
    expect(preserved?.title).toBe(lawyerCreatedMatterTitle);

    // Exact count check: 5 seeded + 1 lawyer-created = 6 matters
    const matterCount = await prisma.matter.count({ where: { createdById: ownerId } });
    expect(matterCount).toBe(6);
  }, 60_000);
});
