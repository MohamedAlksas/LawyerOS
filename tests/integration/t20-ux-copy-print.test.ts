import crypto from 'node:crypto';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import { getEnv } from '@/lib/env';
import { buildCourtRollData } from '@/modules/operations/court-roll-data';
import { COURT_ROLL_PAGE_MARGIN } from '@/modules/operations/court-roll-shared';
import { renderCourtRollPrintHtml } from '@/modules/operations/court-roll-template';
import { buildAuthorizedReportData } from '@/modules/operations/export-data';
import { renderHtmlToPdfBuffer } from '@/modules/operations/pdf-renderer';
import { renderPrintHtmlDocument } from '@/modules/operations/print-templates';
import { extractPdfText } from '../../ops/scripts/pdf-verify.mjs';
import {
  createSyntheticActor,
  setupTestEncryptionKeys,
} from '../helpers/party-test-helper';
import {
  createDedicatedTestDatabase,
  validateTestEnvironment,
} from '../helpers/test-db';

const SENTINEL_LAWYER = 'SENTINEL-LAWYER-XYZ';
const SENTINEL_PHONE = '01999998888';
const SENTINEL_EMAIL = 'sentinel-b@example.test';
const SENTINEL_ADDR = 'SENTINEL-ADDR-99';
const CONFIGURED_OFFICE_NAME = 'مكتب ديوان الاختباري';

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

describe('T20 UX-B Integration Tests: Court roll heading-only contract & non-roll report preservation', () => {
  const runId = crypto.randomUUID().slice(0, 8);
  let db: Awaited<ReturnType<typeof createDedicatedTestDatabase>>;
  let previousTestDbUrl: string | undefined;
  let ownerActor: ReturnType<typeof createSyntheticActor>;
  let ownerId: string;

  beforeAll(async () => {
    validateTestEnvironment();
    setupTestEncryptionKeys();
    previousTestDbUrl = process.env.TEST_DATABASE_URL;

    db = await createDedicatedTestDatabase(`t20_ux_b_${runId}_test`);
    process.env.TEST_DATABASE_URL = db.url;
    await clearGlobalSingletons();
    getEnv(true);
    runPrismaMigrateDeploy(db.url);

    const prisma = getPrismaClient();
    ownerId = crypto.randomUUID();
    const sessionId = crypto.randomUUID();

    await prisma.user.create({
      data: {
        id: ownerId,
        name: `مالك اختبار ${runId}`,
        email: `owner-${runId}@office.test`,
        emailVerified: true,
        role: 'OWNER',
        twoFactorEnabled: true,
        credentialVersion: 1,
      },
    });
    await prisma.session.create({
      data: {
        id: sessionId,
        userId: ownerId,
        token: `uxb-tok-${runId}`,
        expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000),
        credentialVersion: 1,
      },
    });
    ownerActor = createSyntheticActor({
      id: ownerId,
      name: `مالك اختبار ${runId}`,
      email: `owner-${runId}@office.test`,
      sessionId,
      twoFactorVerified: true,
    });

    await prisma.officeSettings.upsert({
      where: { id: 'singleton' },
      update: {
        officeName: CONFIGURED_OFFICE_NAME,
        lawyerName: SENTINEL_LAWYER,
        phone: SENTINEL_PHONE,
        email: SENTINEL_EMAIL,
        address: SENTINEL_ADDR,
        updatedById: ownerId,
      },
      create: {
        id: 'singleton',
        officeName: CONFIGURED_OFFICE_NAME,
        lawyerName: SENTINEL_LAWYER,
        phone: SENTINEL_PHONE,
        email: SENTINEL_EMAIL,
        address: SENTINEL_ADDR,
        updatedById: ownerId,
      },
    });

    const courtA = await prisma.court.create({
      data: {
        name: `محكمة شمال القاهرة ${runId}`,
        code: `UXA-${runId.toUpperCase()}`,
        isActive: true,
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    const courtB = await prisma.court.create({
      data: {
        name: `محكمة جنوب القاهرة ${runId}`,
        code: `UXB-${runId.toUpperCase()}`,
        isActive: true,
        createdById: ownerId,
        updatedById: ownerId,
      },
    });

    const client = await prisma.party.create({
      data: {
        kind: 'PERSON',
        name: `عبد الرحمن محمود الشربيني UXB-MIX-${runId}`,
        nameNormalized: `عبد الرحمن محمود الشربيني uxb mix ${runId}`,
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    const matter = await prisma.matter.create({
      data: {
        fileCode: `UXB-${runId.toUpperCase()}`,
        title: `ملف رول متعدد الصفحات طويل جدا مع نص مختلط MIX-TITLE-${runId}`,
        titleNormalized: `ملف رول متعدد الصفحات طويل جدا مع نص مختلط mix title ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        verificationStatus: 'VERIFIED',
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    const mp = await prisma.matterParty.create({
      data: {
        matterId: matter.id,
        partyId: client.id,
        role: 'CLIENT',
        isPrimaryContact: true,
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    const procA = await prisma.proceeding.create({
      data: {
        matterId: matter.id,
        courtId: courtA.id,
        instance: 'FIRST_INSTANCE',
        numberText: '1001',
        yearLabel: '2027',
        status: 'ACTIVE',
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    const procB = await prisma.proceeding.create({
      data: {
        matterId: matter.id,
        courtId: courtB.id,
        instance: 'FIRST_INSTANCE',
        numberText: '2002',
        yearLabel: '2027',
        status: 'ACTIVE',
        createdById: ownerId,
        updatedById: ownerId,
      },
    });
    await prisma.proceedingParty.createMany({
      data: [
        { proceedingId: procA.id, matterPartyId: mp.id, capacityText: 'مدعي', legalCapacity: 'PLAINTIFF', createdById: ownerId },
        { proceedingId: procB.id, matterPartyId: mp.id, capacityText: 'مدعي', legalCapacity: 'PLAINTIFF', createdById: ownerId },
      ],
    });

    const threeDays = ['2027-11-10', '2027-11-11', '2027-11-12'];
    await prisma.hearing.createMany({
      data: Array.from({ length: 54 }, (_, idx) => ({
        proceedingId: idx % 2 === 0 ? procA.id : procB.id,
        hearingDate: new Date(`${threeDays[Math.floor(idx / 18)]}T00:00:00.000Z`),
        hearingTime: idx % 3 === 0 ? null : `${String(9 + (idx % 4)).padStart(2, '0')}:00`,
        status: 'SCHEDULED' as const,
        createdById: ownerId,
        updatedById: ownerId,
      })),
    });
  }, 120_000);

  afterAll(async () => {
    await clearGlobalSingletons();
    if (previousTestDbUrl === undefined) {
      delete process.env.TEST_DATABASE_URL;
    } else {
      process.env.TEST_DATABASE_URL = previousTestDbUrl;
    }
    if (db) {
      await db.drop().catch(() => {});
    }
  }, 60_000);

  it('excludes lawyer/contact/address from court roll JSON/HTML/PDF while keeping DB unchanged and non-roll reports intact', async () => {
    const prisma = getPrismaClient();
    const roll = await buildCourtRollData(ownerActor, {
      preset: 'CUSTOM',
      dateFrom: '2027-11-10',
      dateTo: '2027-11-12',
    });

    expect(roll.totalRowCount).toBe(54);
    expect(roll.officeHeading).toEqual({
      officeName: CONFIGURED_OFFICE_NAME,
      usedFallback: false,
      fallbackNoticeAr: null,
      settingsHref: '/settings/reference',
    });

    const json = JSON.stringify(roll);
    const html = renderCourtRollPrintHtml(roll);
    const pdfBuf = await renderHtmlToPdfBuffer(html, {
      displayHeaderFooter: false,
      margin: COURT_ROLL_PAGE_MARGIN,
    });
    const pdfText = extractPdfText(pdfBuf);

    expect(pdfText.pageCount).toBeGreaterThanOrEqual(3);
    expect(html).toContain(`<h1 class="court-roll-office">${CONFIGURED_OFFICE_NAME}</h1>`);
    for (const sentinel of [SENTINEL_LAWYER, SENTINEL_PHONE, SENTINEL_EMAIL, SENTINEL_ADDR]) {
      expect(json).not.toContain(sentinel);
      expect(html).not.toContain(sentinel);
      expect(pdfText.text).not.toContain(sentinel);
      expect(pdfText.normalizedText).not.toContain(sentinel);
    }

    // Empty date range check: configured officeName rendered once, no fallback, zero sentinels
    const emptyRoll = await buildCourtRollData(ownerActor, {
      preset: 'CUSTOM',
      dateFrom: '2027-12-20',
      dateTo: '2027-12-21',
    });
    expect(emptyRoll.totalRowCount).toBe(0);
    expect(emptyRoll.officeHeading).toEqual({
      officeName: CONFIGURED_OFFICE_NAME,
      usedFallback: false,
      fallbackNoticeAr: null,
      settingsHref: '/settings/reference',
    });
    const emptyJson = JSON.stringify(emptyRoll);
    const emptyHtml = renderCourtRollPrintHtml(emptyRoll);
    const emptyPdfBuf = await renderHtmlToPdfBuffer(emptyHtml, {
      displayHeaderFooter: false,
      margin: COURT_ROLL_PAGE_MARGIN,
    });
    const emptyPdfText = extractPdfText(emptyPdfBuf);
    expect(emptyHtml.split(CONFIGURED_OFFICE_NAME).length - 1).toBe(1);
    for (const sentinel of [SENTINEL_LAWYER, SENTINEL_PHONE, SENTINEL_EMAIL, SENTINEL_ADDR]) {
      expect(emptyJson).not.toContain(sentinel);
      expect(emptyHtml).not.toContain(sentinel);
      expect(emptyPdfText.text).not.toContain(sentinel);
      expect(emptyPdfText.normalizedText).not.toContain(sentinel);
    }

    // DB row remains unchanged
    const stored = await prisma.officeSettings.findUniqueOrThrow({
      where: { id: 'singleton' },
    });
    expect(stored.officeName).toBe(CONFIGURED_OFFICE_NAME);
    expect(stored.lawyerName).toBe(SENTINEL_LAWYER);
    expect(stored.phone).toBe(SENTINEL_PHONE);
    expect(stored.email).toBe(SENTINEL_EMAIL);
    expect(stored.address).toBe(SENTINEL_ADDR);

    // Non-roll report preserves contactLine and address
    const reportData = await buildAuthorizedReportData(ownerActor, {
      reportType: 'HEARING_LIST',
      dateFrom: '2027-11-10',
      dateTo: '2027-11-11',
      includeFinancialDetails: false,
      includeDocuments: false,
    });
    const reportHtml = renderPrintHtmlDocument(reportData);
    expect(reportData.meta.office.contactLine).toContain(SENTINEL_PHONE);
    expect(reportData.meta.office.contactLine).toContain(SENTINEL_EMAIL);
    expect(reportData.meta.office.address).toBe(SENTINEL_ADDR);
    expect(reportHtml).toContain(SENTINEL_PHONE);
    expect(reportHtml).toContain(SENTINEL_ADDR);
  }, 60_000);

  it('does not trigger fallback when only officeName is configured, and triggers fallback when officeName is default', async () => {
    const prisma = getPrismaClient();
    await prisma.officeSettings.update({
      where: { id: 'singleton' },
      data: {
        officeName: CONFIGURED_OFFICE_NAME,
        lawyerName: null,
        phone: null,
        email: null,
        address: null,
      },
    });
    const configuredOnly = await buildCourtRollData(ownerActor, {
      preset: 'CUSTOM',
      dateFrom: '2027-11-10',
      dateTo: '2027-11-10',
    });
    expect(configuredOnly.officeHeading.usedFallback).toBe(false);
    expect(configuredOnly.officeHeading.fallbackNoticeAr).toBeNull();
    expect(configuredOnly.officeHeading.officeName).toBe(CONFIGURED_OFFICE_NAME);

    await prisma.officeSettings.update({
      where: { id: 'singleton' },
      data: {
        officeName: 'مكتب المحاماة',
        lawyerName: SENTINEL_LAWYER,
      },
    });
    const fallbackRoll = await buildCourtRollData(ownerActor, {
      preset: 'CUSTOM',
      dateFrom: '2027-11-10',
      dateTo: '2027-11-10',
    });
    expect(fallbackRoll.officeHeading.usedFallback).toBe(true);
    expect(fallbackRoll.officeHeading.fallbackNoticeAr).toBe(
      'اسم المكتب في الترويسة افتراضي. يمكنك تحديث اسم المكتب من إعدادات المكتب.'
    );
    expect(fallbackRoll.officeHeading.officeName).toBe('مكتب المحاماة');
  }, 30_000);
});