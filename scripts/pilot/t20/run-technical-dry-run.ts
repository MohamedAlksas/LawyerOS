import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createOTP } from '@better-auth/utils/otp';
import { base32 } from '@better-auth/utils/base32';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import type { Pool } from 'pg';
import { chromium, type Browser, type Page } from 'playwright-core';
import { closeDbPool } from '@/lib/db';
import { getEnv } from '@/lib/env';
import { addCairoDays, getCairoTodayDateString } from '@/lib/cairo-date';
import {
  provisionOwner,
  confirmOwnerProvisioning,
} from '@/modules/identity/provisioning';
import type { Actor } from '@/modules/identity/types';
import { deployMigrationsToDatabase } from '../../../tests/helpers/isolated-next-server';
import {
  createSafeDedicatedT20Database,
  loadEnvFile,
} from './env-guard';
import {
  validatePilotEndpoint,
  startPilotServer,
  stopPilotServer,
} from './pilot-lifecycle';
import {
  evaluateConcurrentConflictOutcome,
  evaluateDryRunSummary,
  evaluatePreSendFailureOutcome,
  evaluateUncertainCommitAndRetryOutcome,
  REQUIRED_T20_DRY_RUN_CHECK_IDS,
  type DryRunCheck,
  type EffectCounts,
} from './dry-run-evaluator';
import { T20_PILOT_OWNER_EMAIL, T20_PILOT_OWNER_NAME } from './dataset-spec';
import { seedT20PilotData, type SeedT20Manifest } from './seed-pilot';
import { cleanupRehearsal } from './rehearsal-cleanup';
import { countPdfPages } from './synthetic-files';

function getCliArg(args: string[], flag: string, fallback: string): string {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] ? args[idx + 1] : fallback;
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

function canonicalPayloadHash(rawBody: Record<string, unknown>): string {
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(rawBody).sort()) {
    if (key === 'idempotencyKey') continue;
    copy[key] = rawBody[key];
  }
  return sha256Hex(JSON.stringify(copy));
}

async function generateTotp(secretBase32: string): Promise<string> {
  const clean = secretBase32.replace(/^base32:/i, '').toUpperCase();
  const decoded = base32.decode(clean);
  return createOTP(decoded, { digits: 6, period: 30 }).totp();
}

async function loginWithMfa(
  page: Page,
  baseUrl: string,
  email: string,
  password: string,
  totpSecret: string
): Promise<boolean> {
  try {
    await page.goto(`${baseUrl}/login`, { waitUntil: 'domcontentloaded', timeout: 25_000 });
    await page.locator('input[type="email"], input[name="email"]').first().fill(email);
    await page.locator('input[type="password"], input[name="password"]').first().fill(password);
    await page.locator('button[type="submit"]').first().click();
    await page.waitForURL(/\/verify/, { timeout: 20_000 });
    const code = await generateTotp(totpSecret);
    const otpInput = page
      .locator('input[autocomplete="one-time-code"], input[inputmode="numeric"], input[name="code"], input[type="text"]')
      .first();
    await otpInput.fill(code);
    await page.locator('button[type="submit"]').first().click();
    await page.waitForURL((u) => !u.pathname.startsWith('/login') && !u.pathname.startsWith('/verify'), {
      timeout: 20_000,
    });
    await page.waitForSelector('[data-testid="main-content"]', { state: 'visible', timeout: 20_000 });
    return true;
  } catch {
    return false;
  }
}

async function hasHorizontalOverflow(
  page: Page
): Promise<{ scrollWidth: number; clientWidth: number; overflow: boolean }> {
  return page.evaluate(() => {
    const doc = document.documentElement;
    return {
      scrollWidth: doc.scrollWidth,
      clientWidth: doc.clientWidth,
      overflow: doc.scrollWidth > doc.clientWidth + 1,
    };
  });
}

async function getHearingEffectCounts(
  prisma: PrismaClient,
  hearingId: string,
  proceedingId: string,
  matterId: string
): Promise<EffectCounts> {
  const [hearingResults, proceedingHearings, matterTasks, auditEvents] = await Promise.all([
    prisma.hearingResult.count({ where: { hearingId } }),
    prisma.hearing.count({ where: { proceedingId } }),
    prisma.task.count({ where: { matterId } }),
    prisma.auditEvent.count({
      where: {
        entityType: 'Hearing',
        entityId: hearingId,
        action: 'RECORD_HEARING_RESULT',
      },
    }),
  ]);
  return { hearingResults, proceedingHearings, matterTasks, auditEvents };
}

async function main() {
  const args = process.argv.slice(2);
  const envFile = getCliArg(args, '--env-file', 'D:\\LawOffice-T20-R1-Runtime\\config\\test.env');
  const evidenceRoot = getCliArg(args, '--evidence-dir', 'D:\\LawOffice-T20-R1-Evidence');
  const fixturesDir = getCliArg(args, '--fixtures-dir', 'D:\\LawOffice-T20-R1-Runtime\\fixtures-dryrun');
  const testPort = Number(getCliArg(args, '--port', '3210'));
  const stateFilePath = getCliArg(
    args,
    '--state-file',
    path.join(path.dirname(envFile), '..', 'logs', `dryrun-server-${testPort}.json`)
  );
  const screenshotsDir = path.join(evidenceRoot, 'screenshots');
  const baseUrl = `http://127.0.0.1:${testPort}`;

  loadEnvFile(envFile, { override: true });
  validatePilotEndpoint({
    mode: 'PILOT_DISPOSABLE_VERIFY', workingDirectory: process.cwd(),
    port: testPort, stateFilePath, env: process.env,
  });
  fs.mkdirSync(screenshotsDir, { recursive: true });

  const dryRunDbName = `lawoffice_t20_dryrun_${Date.now()}_test`;
  const dedicated = await createSafeDedicatedT20Database(
    dryRunDbName,
    {
      DATABASE_URL: process.env.DATABASE_URL,
      TEST_DATABASE_URL: process.env.TEST_DATABASE_URL,
      BETTER_AUTH_URL: baseUrl,
      LAWOFFICE_T20_APP_URL: baseUrl,
    },
    { baseEnv: process.env, repoRoot: process.cwd() }
  );

  let client: PrismaClient | undefined;
  let serverStarted = false;
  let browser: Browser | null = null;
  const checks: DryRunCheck[] = [];
  const refDate = getCairoTodayDateString();
  const extraEvidence: Record<string, unknown> = {};

  const record = (c: DryRunCheck) => {
    checks.push({ coverageType: 'DIRECT_PILOT_EXECUTION', ...c });
    console.log(`[${c.status}] ${c.id}: ${c.actual}`);
  };

  try {
    deployMigrationsToDatabase(dedicated.url);

    await closeDbPool();
    (globalThis as Record<string, unknown>).__lawoffice_prisma = undefined;
    (process.env as Record<string, string | undefined>).NODE_ENV = 'test';
    process.env.DATABASE_URL = dedicated.validated.dummyDatabaseUrl;
    process.env.TEST_DATABASE_URL = dedicated.url;
    process.env.LAWOFFICE_T20_EXPECTED_DB = dryRunDbName;
    getEnv(true);

    const pool: Pool = dedicated.pool;
    const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
    client = prisma;
    // 1. Provision disposable synthetic pilot owner with real TOTP MFA
    const password = `T20DryRun!${Date.now()}Aa9`;
    const provisioned = await provisionOwner({
      name: T20_PILOT_OWNER_NAME,
      email: T20_PILOT_OWNER_EMAIL,
      password,
    });
    const totpSecret = provisioned.totpSecret.replace(/^base32:/i, '').toUpperCase();
    const initialCode = await generateTotp(totpSecret);
    await confirmOwnerProvisioning(provisioned.user.id, initialCode);

    const actor: Actor = {
      id: provisioned.user.id,
      email: T20_PILOT_OWNER_EMAIL,
      name: T20_PILOT_OWNER_NAME,
      role: 'OWNER',
      sessionId: 't20-dry-run-session',
      twoFactorVerified: true,
    };

    // 2. Seed T20 dataset into disposable DB
    const manifest: SeedT20Manifest = await seedT20PilotData({
      expectedMode: 'PILOT_DISPOSABLE_VERIFY',
      actor,
      referenceDateCairo: refDate,
      prismaOverride: prisma,
      documentsStorageRoot: process.env.DOCUMENTS_STORAGE_ROOT,
      fixturesOutputDir: fixturesDir,
      useChromiumForPdfs: true,
      env: {
        ...process.env,
        DATABASE_URL: dedicated.url,
        TEST_DATABASE_URL: dedicated.url,
        LAWOFFICE_T20_EXPECTED_DB: dryRunDbName,
        BETTER_AUTH_URL: baseUrl,
        LAWOFFICE_T20_APP_URL: baseUrl,
      },
    });

    record({
      id: 'DR-00-SEED',
      section: 'DRY_RUN',
      scenario: 'Seed disposable T20 dataset using real module commands with persisted date readback',
      expected: '5 matters, 10 parties, 6 proceedings, 7 hearings, 5 tasks, 2 deadlines, 4 docs (5 versions), 20-page PDF, exact M1 balances, verifiedDates.allMatched=true',
      actual: `matters=${manifest.counts.matters}, parties=${manifest.counts.parties}, proceedings=${manifest.counts.proceedings}, hearings=${manifest.counts.hearings}, tasks=${manifest.counts.tasks}, deadlines=${manifest.counts.deadlines}, docs=${manifest.counts.documents}, versions=${manifest.counts.documentVersions}, pdf20Pages=${manifest.counts.pdf20PageCount}, oracleMatch=${manifest.observedFinanceM1.matchesExpectedOracle}, datesMatched=${manifest.verifiedDates.allMatched}`,
      status:
        manifest.counts.matters === 5 &&
        manifest.counts.pdf20PageCount === 20 &&
        manifest.observedFinanceM1.matchesExpectedOracle &&
        manifest.verifiedDates.allMatched
          ? 'PASS'
          : 'FAIL',
    });

    // 3. Start disposable production Next.js server via verified lifecycle helper
    const lifecycleRecord = await startPilotServer({
      mode: 'PILOT_DISPOSABLE_VERIFY',
      workingDirectory: process.cwd(),
      port: testPort,
      stateFilePath,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        DATABASE_URL: dedicated.url,
        TEST_DATABASE_URL: dedicated.url,
        LAWOFFICE_T20_EXPECTED_DB: dryRunDbName,
        BETTER_AUTH_URL: baseUrl,
        LAWOFFICE_T20_APP_URL: baseUrl,
      },
      databaseContainerName: null,
    });
    serverStarted = true;
    extraEvidence.lifecycleStart = {
      launchId: lifecycleRecord.launchId,
      port: lifecycleRecord.port,
      wrapperPid: lifecycleRecord.wrapperPid,
      listenerPid: lifecycleRecord.listenerPid,
      listenerProcessName: lifecycleRecord.listenerProcessName,
    };

    browser = await chromium.launch({ headless: true });

    // --- Context 1: Desktop (1440x900) ---
    const desktopCtx = await browser.newContext({
      viewport: { width: 1440, height: 900 },
      locale: 'ar-EG',
      timezoneId: 'Africa/Cairo',
    });
    const page = await desktopCtx.newPage();

    const loggedInDesktop = await loginWithMfa(page, baseUrl, T20_PILOT_OWNER_EMAIL, password, totpSecret);
    if (!loggedInDesktop) {
      throw new Error('Desktop login + MFA failed.');
    }

    await page.goto(`${baseUrl}/`, { waitUntil: 'load' });
    await page.waitForSelector('[data-testid="dashboard-home"]', { state: 'visible' });
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(400);

    const htmlDir = await page.evaluate(() => document.documentElement.dir);
    const htmlLang = await page.evaluate(() => document.documentElement.lang);
    const homeShot = path.join(screenshotsDir, 'dryrun-home-1440.png');
    await page.screenshot({ path: homeShot, fullPage: true });
    record({
      id: 'DR-01-LOGIN-MFA-RTL',
      section: 'DRY_RUN',
      scenario: 'Owner login, real TOTP MFA, Home overview Arabic RTL rendering',
      expected: 'Authenticated landing on /, dir="rtl", lang="ar-EG"',
      actual: `url=${page.url()}, dir=${htmlDir}, lang=${htmlLang}`,
      status: htmlDir === 'rtl' && htmlLang.startsWith('ar') ? 'PASS' : 'FAIL',
      evidence: homeShot,
    });

    // T20-DR-02: Verify natural Arabic singular alert copy on rendered /
    const urgentText = (await page.getByTestId('home-urgent-panel').textContent()) ?? '';
    const hasNaturalDraft = urgentText.includes('يوجد موعد قانوني واحد في حالة مسودة يحتاج إلى مراجعة واعتماد يدوي.');
    const hasNaturalTask = urgentText.includes('توجد مهمة واحدة متأخرة عن موعدها.');
    const hasOldDraft = urgentText.includes('يوجد 1 موعداً قانونياً');
    const hasOldTask = urgentText.includes('يوجد 1 مهمة متأخرة');
    record({
      id: 'DR-11-ARABIC-ALERT-COUNTS',
      section: 'DRY_RUN',
      scenario: 'Natural Arabic singular alert counts rendered on / for 1 draft deadline and 1 overdue task (T20-DR-02)',
      expected: 'Exact natural singular Arabic phrases present; awkward "يوجد 1 ..." phrases absent',
      actual: `naturalDraft=${hasNaturalDraft}, naturalTask=${hasNaturalTask}, oldDraft=${hasOldDraft}, oldTask=${hasOldTask}`,
      status: hasNaturalDraft && hasNaturalTask && !hasOldDraft && !hasOldTask ? 'PASS' : 'FAIL',
      evidence: homeShot,
    });

    // Today & Tomorrow Agenda + Unknown Time
    await page.goto(`${baseUrl}/today`, { waitUntil: 'load' });
    await page.waitForSelector('[data-testid="main-content"]', { state: 'visible' });
    await page.waitForTimeout(400);
    const todayText = (await page.textContent('body')) ?? '';
    const hasUnknownTimeLabel = todayText.includes('الساعة غير محددة');
    const hasM1Today = todayText.includes('SUP-2026-410');
    const hasM2Today = todayText.includes('فسخ عقد إيجار');
    const todayShot = path.join(screenshotsDir, 'dryrun-today-1440.png');
    await page.screenshot({ path: todayShot, fullPage: true });
    record({
      id: 'DR-02-TODAY-UNKNOWN-TIME',
      section: 'DRY_RUN',
      scenario: 'Today agenda displays both P1 matters, distinct appeal/first-instance hearings, and unknown time label',
      expected: 'Visible الساعة غير محددة, SUP-2026-410, and فسخ عقد إيجار',
      actual: `unknownTime=${hasUnknownTimeLabel}, m1=${hasM1Today}, m2=${hasM2Today}`,
      status: hasUnknownTimeLabel && hasM1Today && hasM2Today ? 'PASS' : 'FAIL',
      evidence: todayShot,
    });

    // R1-04 UI date checks (current Cairo day + alternate dated view for tomorrow H4 without changing host clock)
    record({
      id: 'DATE-UI-CURRENT-CAIRO',
      section: 'DATES',
      scenario: `Today agenda reflects actual current Cairo date (${refDate}) with H1, H2 (null time), and H3`,
      expected: 'Today view displays H1 (1420), H2 (518, الساعة غير محددة), and H3 (2305)',
      actual: `refDate=${refDate}, has1420=${todayText.includes('1420')}, has518=${todayText.includes('518')}, has2305=${todayText.includes('2305')}, unknownTime=${hasUnknownTimeLabel}`,
      status:
        todayText.includes('1420') &&
        todayText.includes('518') &&
        todayText.includes('2305') &&
        hasUnknownTimeLabel
          ? 'PASS'
          : 'FAIL',
      evidence: todayShot,
    });

    const tomorrowDate = addCairoDays(refDate, 1);
    await page.goto(`${baseUrl}/agenda?view=day&anchorDate=${encodeURIComponent(tomorrowDate)}`, {
      waitUntil: 'load',
    });
    await page.waitForSelector('[data-testid="main-content"]', { state: 'visible' });
    await page.waitForTimeout(400);
    const tomorrowText = (await page.textContent('body')) ?? '';
    record({
      id: 'DATE-UI-ALTERNATE-DATED-VIEW',
      section: 'DATES',
      scenario: `Supported dated agenda view shows H4 on tomorrow (${tomorrowDate}) without altering host clock`,
      expected: 'Tomorrow dated agenda renders H4 (889 / BL-2026-8891-EG)',
      actual: `tomorrowDate=${tomorrowDate}, hasBL=${tomorrowText.includes('BL-2026-8891-EG')}, has889=${tomorrowText.includes('889')}`,
      status: tomorrowText.includes('BL-2026-8891-EG') && tomorrowText.includes('889') ? 'PASS' : 'FAIL',
    });

    // Agenda views (month + court mode)
    await page.goto(`${baseUrl}/agenda?view=month`, { waitUntil: 'load' });
    await page.waitForSelector('[data-testid="main-content"]', { state: 'visible' });
    await page.waitForTimeout(400);
    const agendaShot = path.join(screenshotsDir, 'dryrun-agenda-month-1440.png');
    await page.screenshot({ path: agendaShot, fullPage: true });
    await page.goto(`${baseUrl}/agenda?court=1`, { waitUntil: 'load' });
    await page.waitForSelector('[data-testid="main-content"]', { state: 'visible' });
    await page.waitForTimeout(400);
    const courtModeBody = (await page.textContent('body')) ?? '';
    record({
      id: 'DR-03-AGENDA-MONTH-COURT',
      section: 'DRY_RUN',
      scenario: 'Agenda month calendar and court mode focus cards',
      expected: 'Both views render cleanly with Cairo dates and today hearings',
      actual: `courtModeHasSUP=${courtModeBody.includes('SUP-2026-410')}`,
      status: courtModeBody.includes('SUP-2026-410') ? 'PASS' : 'FAIL',
      evidence: agendaShot,
    });

    // Search mixed identifier
    await page.goto(`${baseUrl}/search?q=BL-2026-8891-EG`, { waitUntil: 'load' });
    await page.waitForSelector('[data-testid="main-content"]', { state: 'visible' });
    await page.waitForTimeout(400);
    const searchText = (await page.textContent('body')) ?? '';
    record({
      id: 'DR-04-SEARCH-MIXED',
      section: 'DRY_RUN',
      scenario: 'Unified search by mixed Latin/Arabic identifier BL-2026-8891-EG',
      expected: 'Returns long-titled M3 matter',
      actual: `matchedM3=${searchText.includes('BL-2026-8891-EG') && searchText.includes('تلف بضاعة')}`,
      status: searchText.includes('BL-2026-8891-EG') && searchText.includes('تلف بضاعة') ? 'PASS' : 'FAIL',
    });

    // Matter detail: M1 shows paper location + proceedings tab shows PR1A & PR1B
    await page.goto(`${baseUrl}/matters/${manifest.entities.matters.M1}`, { waitUntil: 'load' });
    await page.waitForSelector('[data-testid="main-content"]', { state: 'visible' });
    await page.waitForTimeout(400);
    const m1Body = (await page.textContent('body')) ?? '';
    await page.getByTestId('tab-proceedings').click();
    await page.waitForTimeout(300);
    const m1ProcBody = (await page.textContent('body')) ?? '';
    const m1Shot = path.join(screenshotsDir, 'dryrun-matter-m1-1440.png');
    await page.screenshot({ path: m1Shot, fullPage: true });
    record({
      id: 'DR-05-MATTER-PROCEEDING-PAPER',
      section: 'DRY_RUN',
      scenario: 'Matter M1 shows paper location, first instance 1420/2026 and appeal 518/2026 separately',
      expected: 'Paper location T20-01 visible; proceedings tab shows both distinct numbers',
      actual: `hasPaperLoc=${m1Body.includes('T20-01')}, has1420=${m1ProcBody.includes('1420')}, has518=${m1ProcBody.includes('518')}`,
      status: m1Body.includes('T20-01') && m1ProcBody.includes('1420') && m1ProcBody.includes('518') ? 'PASS' : 'FAIL',
      evidence: m1Shot,
    });

    // Finance page
    await page.goto(`${baseUrl}/matters/${manifest.entities.matters.M1}?tab=finance`, { waitUntil: 'load' });
    await page.waitForSelector('[data-testid="main-content"]', { state: 'visible' });
    await page.waitForTimeout(500);
    const finBody = (await page.textContent('body')) ?? '';
    const finShot = path.join(screenshotsDir, 'dryrun-finance-m1-1440.png');
    await page.screenshot({ path: finShot, fullPage: true });
    const has6000 = finBody.includes('6,000') || finBody.includes('6000');
    const has750 = finBody.includes('750');
    const has1500 = finBody.includes('1,500') || finBody.includes('1500');
    record({
      id: 'DR-06-FINANCE-SEPARATION',
      section: 'DRY_RUN',
      scenario: 'Matter M1 Finance displays separate fee debt (6,000), reimbursable expense (750), and client advance (1,500)',
      expected: 'All three independent balances displayed accurately in EGP',
      actual: `feesDue6000=${has6000}, expDue750=${has750}, advance1500=${has1500}`,
      status: has6000 && has750 && has1500 ? 'PASS' : 'FAIL',
      evidence: finShot,
    });

    // Privacy masking toggle
    const privacyBtn = page.getByTestId('privacy-toggle-button');
    if ((await privacyBtn.count()) > 0) {
      await privacyBtn.click();
      await page.waitForTimeout(200);
      const maskedBody = (await page.textContent('body')) ?? '';
      const masked = maskedBody.includes('••••');
      record({
        id: 'DR-07-PRIVACY-MASKING',
        section: 'DRY_RUN',
        scenario: 'Toggle in-memory financial privacy masking',
        expected: 'Displays •••• mask in visible summaries without altering ledger',
        actual: `maskActive=${masked}`,
        status: masked ? 'PASS' : 'FAIL',
      });
      await privacyBtn.click();
    } else {
      record({
        id: 'DR-07-PRIVACY-MASKING',
        section: 'DRY_RUN',
        scenario: 'Toggle in-memory financial privacy masking',
        expected: 'Privacy toggle button accessible',
        actual: 'privacy-toggle-button not found',
        status: 'FAIL',
      });
    }

    // Documents: verify 20-page PDF download
    await page.goto(`${baseUrl}/documents/${manifest.entities.documents.D1}`, { waitUntil: 'load' });
    await page.waitForSelector('[data-testid="main-content"]', { state: 'visible' });
    await page.waitForTimeout(400);
    const d1Body = (await page.textContent('body')) ?? '';
    const unscannedNotice = d1Body.includes('لم يُفحص ضد الفيروسات');
    const dlRes = await desktopCtx.request.get(`${baseUrl}/api/documents/${manifest.entities.documents.D1}/content`);
    const dlBuf = Buffer.from(await dlRes.body());
    const dlPages = countPdfPages(dlBuf);
    record({
      id: 'DR-08-DOC-20PAGE-AUTH-DOWNLOAD',
      section: 'DRY_RUN',
      scenario: 'Authenticated download of 20-page PDF and truthful ADR-0003 unscanned status',
      expected: 'HTTP 200, 20 actual PDF pages, visible لم يُفحص ضد الفيروسات notice',
      actual: `status=${dlRes.status()}, pdfPages=${dlPages}, unscannedNotice=${unscannedNotice}`,
      status: dlRes.status() === 200 && dlPages === 20 && unscannedNotice ? 'PASS' : 'FAIL',
    });

    // Hearing result form UI check (H1)
    await page.goto(`${baseUrl}/hearings/${manifest.entities.hearings.H1}/result`, { waitUntil: 'load' });
    await page.waitForSelector('[data-testid="result-proceeding-identity"]', { state: 'visible' });
    const h1Shot = path.join(screenshotsDir, 'dryrun-hearing-h1-result-1440.png');
    await page.screenshot({ path: h1Shot, fullPage: true });
    const h1Body = (await page.textContent('body')) ?? '';
    record({
      id: 'DR-09-HEARING-RESULT-UI',
      section: 'DRY_RUN',
      scenario: 'Open Hearing H1 result recording page showing case identity clearly',
      expected: 'Displays 1420 / 2026 and submit control',
      actual: `has1420=${h1Body.includes('1420')}, hasSubmit=${h1Body.includes('تأكيد وحفظ النتيجة')}`,
      status: h1Body.includes('1420') && h1Body.includes('تأكيد وحفظ النتيجة') ? 'PASS' : 'FAIL',
      evidence: h1Shot,
    });

    // Reports page & print media check
    await page.goto(`${baseUrl}/reports`, { waitUntil: 'load' });
    await page.waitForSelector('[data-testid="main-content"]', { state: 'visible' });
    await page.waitForTimeout(400);
    const reportsOverflow = await hasHorizontalOverflow(page);
    const reportsShot = path.join(screenshotsDir, 'dryrun-reports-1440.png');
    await page.screenshot({ path: reportsShot, fullPage: true });
    await page.emulateMedia({ media: 'print' });
    const printPdfBuf = await page.pdf({ format: 'A4', printBackground: true });
    await page.emulateMedia({ media: 'screen' });
    record({
      id: 'DR-10-PRINT-MEDIA',
      section: 'DRY_RUN',
      scenario: 'Print media rendering on /reports and A4 PDF signature check (not a visual print comparison)',
      expected: 'Valid %PDF- bytes generated without horizontal overflow',
      actual: `pdfBytes=${printPdfBuf.byteLength}, header=${printPdfBuf.subarray(0, 5).toString('ascii')}, overflow=${reportsOverflow.overflow}`,
      status: printPdfBuf.subarray(0, 5).toString('ascii') === '%PDF-' && !reportsOverflow.overflow ? 'PASS' : 'FAIL',
      evidence: reportsShot,
    });

    // --- T20-DR-01 Responsive, 200% Text Scaling, Search Prompt & Urgent Panel Layout ---
    await page.goto(`${baseUrl}/`, { waitUntil: 'load' });
    await page.waitForSelector('[data-testid="dashboard-home"]', { state: 'visible' });
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(400);
    const homeOv1440 = await hasHorizontalOverflow(page);
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    const focusInfo = await page.evaluate(() => {
      const el = document.activeElement;
      if (!el) return { tag: 'none', outlineWidth: '0px' };
      const st = window.getComputedStyle(el);
      return { tag: el.tagName, outlineWidth: st.outlineWidth };
    });
    record({
      id: 'A11Y-DESKTOP-1440',
      section: 'RESPONSIVE_A11Y',
      scenario: 'Desktop 1440x900 100% overflow and keyboard focus indicator',
      expected: 'Zero overflow at 100%, visible focus outline on Tab',
      actual: `homeOverflow100=${homeOv1440.overflow}, focusTag=${focusInfo.tag} outline=${focusInfo.outlineWidth}`,
      status: !homeOv1440.overflow && Number.parseFloat(focusInfo.outlineWidth) >= 2 ? 'PASS' : 'FAIL',
      evidence: homeShot,
    });

    // 200% root text scaling check (32px root font-size)
    await page.addStyleTag({ content: 'html { font-size: 32px !important; }' });
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(300);
    const zoom200Metrics = await page.evaluate(() => {
      const doc = document.documentElement;
      const promptEl = document.querySelector('[data-testid="command-palette-prompt"]');
      const urgentEl = document.querySelector('[data-testid="home-urgent-panel"]');
      const alertEls = Array.from(document.querySelectorAll('[data-testid="home-urgent-alert-message"]'));
      const alertWidths = alertEls.map((el) => Math.round(el.getBoundingClientRect().width));
      return {
        overflow: doc.scrollWidth > doc.clientWidth + 1,
        scrollWidth: doc.scrollWidth,
        clientWidth: doc.clientWidth,
        promptClipped: promptEl ? promptEl.scrollWidth > promptEl.clientWidth + 1 : true,
        promptClientW: promptEl?.clientWidth ?? 0,
        promptScrollW: promptEl?.scrollWidth ?? 0,
        urgentWidth: urgentEl ? Math.round(urgentEl.getBoundingClientRect().width) : 0,
        minAlertWidth: alertWidths.length > 0 ? Math.min(...alertWidths) : 0,
      };
    });
    const zoom200Shot = path.join(screenshotsDir, 'a11y-home-200pct-1440.png');
    await page.screenshot({ path: zoom200Shot, fullPage: false });
    extraEvidence.zoom200Desktop1440 = zoom200Metrics;

    // Keyboard activation of search at 200%
    const searchBtn = page.getByTestId('command-palette-trigger');
    await searchBtn.focus();
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-testid="command-palette-dialog"]', { state: 'visible', timeout: 5000 });
    const paletteInputFocused = await page.evaluate(
      () => document.activeElement?.getAttribute('data-testid') === 'command-palette-input'
    );
    await page.keyboard.press('Escape');
    await page.waitForSelector('[data-testid="command-palette-dialog"]', { state: 'hidden', timeout: 5000 });
    const focusReturnedToSearch = await page
      .waitForFunction(
        () => document.activeElement?.getAttribute('data-testid') === 'command-palette-trigger',
        { timeout: 2500 }
      )
      .then(() => true)
      .catch(() => false);
    const activeAfterEscape = focusReturnedToSearch
      ? 'command-palette-trigger'
      : await page.evaluate(() => {
          const el = document.activeElement;
          return el
            ? `${el.tagName}[data-testid=${el.getAttribute('data-testid') ?? ''},id=${el.id ?? ''}]`
            : 'null';
        });

    record({
      id: 'A11Y-DESKTOP-1440-200PCT',
      section: 'RESPONSIVE_A11Y',
      scenario: 'Desktop 1440x900 at 200% root text scaling (32px): unclipped search prompt, non-crushed urgent panel, keyboard open/Escape (T20-DR-01)',
      expected: 'overflow=false, promptClipped=false, urgentWidth>=600, minAlertWidth>=400, keyboard search & focus return',
      actual: `overflow=${zoom200Metrics.overflow}, promptClipped=${zoom200Metrics.promptClipped} (${zoom200Metrics.promptClientW}/${zoom200Metrics.promptScrollW}), urgentW=${zoom200Metrics.urgentWidth}, minAlertW=${zoom200Metrics.minAlertWidth}, paletteFocused=${paletteInputFocused}, focusReturned=${focusReturnedToSearch}, activeAfterEscape=${activeAfterEscape}`,
      status:
        !zoom200Metrics.overflow &&
        !zoom200Metrics.promptClipped &&
        zoom200Metrics.urgentWidth >= 600 &&
        zoom200Metrics.minAlertWidth >= 400 &&
        paletteInputFocused &&
        focusReturnedToSearch
          ? 'PASS'
          : 'FAIL',
      evidence: zoom200Shot,
    });

    // Tablet 768x1024
    const tabletCtx = await browser.newContext({
      viewport: { width: 768, height: 1024 },
      locale: 'ar-EG',
      timezoneId: 'Africa/Cairo',
    });
    const tPage = await tabletCtx.newPage();
    if (!(await loginWithMfa(tPage, baseUrl, T20_PILOT_OWNER_EMAIL, password, totpSecret))) {
      throw new Error('Tablet login failed');
    }
    await tPage.goto(`${baseUrl}/`, { waitUntil: 'load' });
    await tPage.waitForSelector('[data-testid="dashboard-home"]', { state: 'visible' });
    await tPage.waitForTimeout(400);
    const tabOv = await hasHorizontalOverflow(tPage);
    await tPage.addStyleTag({ content: 'html { font-size: 32px !important; }' });
    await tPage.waitForTimeout(300);
    const tab200 = await tPage.evaluate(() => {
      const promptEl = document.querySelector('[data-testid="command-palette-prompt"]');
      const urgentEl = document.querySelector('[data-testid="home-urgent-panel"]');
      return {
        overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
        promptClipped: promptEl ? promptEl.scrollWidth > promptEl.clientWidth + 1 : true,
        urgentWidth: urgentEl ? Math.round(urgentEl.getBoundingClientRect().width) : 0,
      };
    });
    const tabShot = path.join(screenshotsDir, 'a11y-home-768.png');
    await tPage.screenshot({ path: tabShot, fullPage: true });
    record({
      id: 'A11Y-TABLET-768',
      section: 'RESPONSIVE_A11Y',
      scenario: 'Tablet 768x1024 at 100% and 200% root text scaling',
      expected: 'Zero overflow at 100%/200%, urgent panel stacked cleanly (>=600px) at 200%',
      actual: `overflow100=${tabOv.overflow}, overflow200=${tab200.overflow}, promptClipped200=${tab200.promptClipped}, urgentW200=${tab200.urgentWidth}`,
      status: !tabOv.overflow && !tab200.overflow && tab200.urgentWidth >= 600 ? 'PASS' : 'FAIL',
      evidence: tabShot,
    });

    // Mobile 390x844
    const mobileCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      locale: 'ar-EG',
      timezoneId: 'Africa/Cairo',
      reducedMotion: 'reduce',
    });
    const mPage = await mobileCtx.newPage();
    if (!(await loginWithMfa(mPage, baseUrl, T20_PILOT_OWNER_EMAIL, password, totpSecret))) {
      throw new Error('Mobile login failed');
    }
    await mPage.goto(`${baseUrl}/`, { waitUntil: 'load' });
    await mPage.waitForSelector('[data-testid="dashboard-home"]', { state: 'visible' });
    await mPage.waitForTimeout(400);
    const mobOv = await hasHorizontalOverflow(mPage);
    const mobReduced = await mPage.evaluate(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches);
    const mobShot = path.join(screenshotsDir, 'a11y-home-390.png');
    await mPage.screenshot({ path: mobShot, fullPage: true });
    await mPage.goto(`${baseUrl}/matters/${manifest.entities.matters.M3}`, { waitUntil: 'load' });
    await mPage.waitForSelector('[data-testid="main-content"]', { state: 'visible' });
    await mPage.waitForTimeout(400);
    const m3MobOv = await hasHorizontalOverflow(mPage);
    const m3MobShot = path.join(screenshotsDir, 'a11y-m3-long-title-390.png');
    await mPage.screenshot({ path: m3MobShot, fullPage: true });
    record({
      id: 'A11Y-MOBILE-390',
      section: 'RESPONSIVE_A11Y',
      scenario: 'Mobile 390x844 home & long Arabic title M3 with OS prefers-reduced-motion: reduce',
      expected: 'Zero horizontal overflow, OS reduced motion matched',
      actual: `homeOverflow=${mobOv.overflow}, m3LongTitleOverflow=${m3MobOv.overflow}, osReducedMotion=${mobReduced}`,
      status: !mobOv.overflow && !m3MobOv.overflow && mobReduced ? 'PASS' : 'FAIL',
      evidence: mobShot,
    });

    // --- R1-02: Failure drills on real Hearing H1 ---
    // Drill A: Browser offline emulation
    await page.goto(`${baseUrl}/hearings/${manifest.entities.hearings.H1}/result`, { waitUntil: 'load' });
    await page.waitForSelector('[data-testid="hearing-decision-textarea"]', { state: 'visible' });
    await desktopCtx.setOffline(true);
    await page.waitForTimeout(300);
    const offlineState = await page.evaluate(() => navigator.onLine);
    const offlineBannerVisible = await page
      .getByTestId('connectivity-banner')
      .isVisible()
      .catch(() => false);
    await desktopCtx.setOffline(false);
    await page.waitForTimeout(300);
    const backOnlineState = await page.evaluate(() => navigator.onLine);
    record({
      id: 'FAIL-A-OFFLINE-EMULATION',
      section: 'FAILURE_TWO_DEVICE',
      scenario: 'Browser-level offline emulation and clean reconnection (host network untouched)',
      expected: 'navigator.onLine transitions true -> false -> true inside isolated context',
      actual: `offline=${offlineState}, offlineBannerVisible=${offlineBannerVisible}, backOnline=${backOnlineState}`,
      status: !offlineState && backOnlineState ? 'PASS' : 'FAIL',
    });

    // Drill B1: Pre-send failure on H1 (aborted BEFORE reaching server -> zero DB effects)
    const h1Id = manifest.entities.hearings.H1;
    const pr1aId = manifest.entities.proceedings.PR1A;
    const m1Id = manifest.entities.matters.M1;
    const beforePreSend = await getHearingEffectCounts(prisma, h1Id, pr1aId, m1Id);
    const preSendRoutePattern = `**/api/scheduling/hearings/${h1Id}/result`;
    await page.route(preSendRoutePattern, async (route) => {
      await route.abort('failed');
    }, { times: 1 });

    await page.getByTestId('hearing-decision-textarea').fill('اختبار فشل قبل الإرسال (يجب ألا يُحفظ)');
    await page.getByTestId('save-hearing-result-btn').click();
    await page.waitForSelector('[data-testid="uncertainty-error-banner"]', { state: 'visible', timeout: 10_000 });
    await page.unroute(preSendRoutePattern);

    const afterPreSend = await getHearingEffectCounts(prisma, h1Id, pr1aId, m1Id);
    const h1AfterPreSend = await prisma.hearing.findUniqueOrThrow({ where: { id: h1Id } });
    const preSendEval = evaluatePreSendFailureOutcome({
      before: beforePreSend,
      after: afterPreSend,
      hearingStatusAfter: h1AfterPreSend.status,
      uncertainBannerVisible: await page.getByTestId('uncertainty-error-banner').isVisible(),
      successBannerVisible: await page.getByTestId('save-success-banner').isVisible().catch(() => false),
      recoveryAvailable: await page.getByTestId('record-result-start-new-btn').isVisible(),
    });
    record({
      id: 'FAIL-B1-PRESEND-FAILURE',
      section: 'FAILURE_TWO_DEVICE',
      scenario: 'Pre-send abort on H1 hearing result produces zero committed DB effects and honest Arabic feedback',
      expected: 'Zero DB changes, uncertain banner visible, no success banner, recovery available',
      actual: preSendEval.reason,
      status: preSendEval.status,
    });
    extraEvidence.preSendFailure = { before: beforePreSend, after: afterPreSend, status: h1AfterPreSend.status };

    // Recover cleanly from frozen pre-send attempt
    await page.getByTestId('record-result-start-new-btn').click();
    await page.waitForSelector('[data-testid="hearing-decision-textarea"]:enabled', { timeout: 5_000 });

    // Drill B2 & B3: Real server commit BEFORE response lost -> safe UI retry with identical key hash & zero duplicates
    const beforeCommit = await getHearingEffectCounts(prisma, h1Id, pr1aId, m1Id);
    const nextDateValue = addCairoDays(refDate, 7);
    await page.getByTestId('hearing-decision-textarea').fill('تأجيل تجريبي لتقديم حافظة المستندات (R1-02)');
    await page.getByRole('radio', { name: /يوجد موعد قادم/ }).locator('..').click();
    await page.getByTestId('next-hearing-date-input').fill(nextDateValue);
    await page.getByTestId('add-task-button').click();
    await page.getByTestId('task-title-0').fill('مهمة متابعة ناتجة عن جلسة H1 (R1-02)');

    let interceptedAttempt = 0;
    let attempt1KeyHash: string | null = null;
    let attempt2KeyHash: string | null = null;
    let attempt1PayloadHash: string | null = null;
    let attempt2PayloadHash: string | null = null;
    let serverStatusAttempt1: number | null = null;
    let serverStatusAttempt2: number | null = null;
    let committedResultId: string | null = null;
    let finalResultId: string | null = null;
    let afterCommitBeforeAbort: EffectCounts = { ...beforeCommit };

    await page.route(preSendRoutePattern, async (route) => {
      if (route.request().method() !== 'POST') {
        await route.continue();
        return;
      }
      interceptedAttempt += 1;
      const rawJson = route.request().postData() ?? '{}';
      const parsed = JSON.parse(rawJson) as Record<string, unknown>;
      const rawKey = typeof parsed.idempotencyKey === 'string' ? parsed.idempotencyKey : '';
      const keyHash = rawKey ? sha256Hex(rawKey) : null;
      const payloadHash = canonicalPayloadHash(parsed);

      if (interceptedAttempt === 1) {
        attempt1KeyHash = keyHash;
        attempt1PayloadHash = payloadHash;
        // Let the REAL server commit the transaction first!
        const realResponse = await route.fetch();
        serverStatusAttempt1 = realResponse.status();
        const bodyJson = (await realResponse.json().catch(() => null)) as
          | { success: true; data?: { resultId?: string } }
          | null;
        committedResultId = bodyJson?.data?.resultId ?? null;
        // Independently verify committed DB effects BEFORE withholding response from client!
        afterCommitBeforeAbort = await getHearingEffectCounts(prisma, h1Id, pr1aId, m1Id);
        await route.abort('failed');
      } else {
        attempt2KeyHash = keyHash;
        attempt2PayloadHash = payloadHash;
        const realResponse = await route.fetch();
        serverStatusAttempt2 = realResponse.status();
        const bodyJson = (await realResponse.json().catch(() => null)) as
          | { success: true; data?: { resultId?: string } }
          | null;
        finalResultId = bodyJson?.data?.resultId ?? null;
        await route.fulfill({ response: realResponse });
      }
    });

    await page.getByTestId('save-hearing-result-btn').click();
    await page.waitForSelector('[data-testid="uncertainty-error-banner"]', { state: 'visible', timeout: 15_000 });
    const uncertainBannerVisible = await page.getByTestId('uncertainty-error-banner').isVisible();
    const successBannerVisibleAfterAbort = await page
      .getByTestId('save-success-banner')
      .isVisible()
      .catch(() => false);
    const uncertainShot = path.join(screenshotsDir, 'dryrun-r1-02-uncertain-h1.png');
    await page.screenshot({ path: uncertainShot, fullPage: true });

    // Retry original operation through the actual UI
    await page.getByTestId('record-result-retry-btn').click();
    await page.waitForSelector('[data-testid="save-success-banner"]', { state: 'visible', timeout: 15_000 });
    await page.unroute(preSendRoutePattern);
    const afterRetry = await getHearingEffectCounts(prisma, h1Id, pr1aId, m1Id);
    const successBannerVisibleAfterRetry = await page.getByTestId('save-success-banner').isVisible();

    const retryEval = evaluateUncertainCommitAndRetryOutcome({
      before: beforeCommit,
      afterCommitBeforeAbort,
      afterRetry,
      committedResultId,
      finalResultId,
      uncertainBannerVisible,
      successBannerVisibleAfterAbort,
      successBannerVisibleAfterRetry,
      attempt1KeyHash,
      attempt2KeyHash,
      attempt1PayloadHash,
      attempt2PayloadHash,
      serverStatusAttempt1,
      serverStatusAttempt2,
    });

    record({
      id: 'FAIL-B2-COMMIT-LOST-RESPONSE',
      section: 'FAILURE_TWO_DEVICE',
      scenario: 'Real server commits H1 result + next hearing + task before response is withheld from client',
      expected: 'afterCommitBeforeAbort has +1 result, +1 hearing, +1 task, +1 audit; uncertain banner shown; no success banner',
      actual: `serverStatus1=${serverStatusAttempt1}, before=${JSON.stringify(beforeCommit)}, afterCommit=${JSON.stringify(afterCommitBeforeAbort)}, uncertain=${uncertainBannerVisible}, successAfterAbort=${successBannerVisibleAfterAbort}`,
      status:
        serverStatusAttempt1 !== null &&
        serverStatusAttempt1 < 400 &&
        afterCommitBeforeAbort.hearingResults === beforeCommit.hearingResults + 1 &&
        afterCommitBeforeAbort.proceedingHearings === beforeCommit.proceedingHearings + 1 &&
        afterCommitBeforeAbort.matterTasks === beforeCommit.matterTasks + 1 &&
        afterCommitBeforeAbort.auditEvents === beforeCommit.auditEvents + 1 &&
        uncertainBannerVisible &&
        !successBannerVisibleAfterAbort
          ? 'PASS'
          : 'FAIL',
      evidence: uncertainShot,
    });

    const keyHashPrefix = (attempt1KeyHash as string | null)?.slice(0, 12) ?? null;
    record({
      id: 'FAIL-B3-SAFE-RETRY',
      section: 'FAILURE_TWO_DEVICE',
      scenario: 'UI retry reuses identical idempotency key hash & payload, returning same entity with zero duplicates',
      expected: 'attempt1KeyHash === attempt2KeyHash, same committedResultId, afterRetry === afterCommitBeforeAbort',
      actual: `${retryEval.reason} keyHashMatch=${attempt1KeyHash === attempt2KeyHash} (prefix ${keyHashPrefix ?? 'none'})`,
      status: retryEval.status,
    });
    extraEvidence.lostResponseAndRetry = {
      before: beforeCommit,
      afterCommitBeforeAbort,
      afterRetry,
      committedResultId,
      finalResultId,
      attempt1KeyHashPrefix: keyHashPrefix,
      keyHashMatch: Boolean(attempt1KeyHash && attempt1KeyHash === attempt2KeyHash),
      payloadHashMatch: Boolean(attempt1PayloadHash && attempt1PayloadHash === attempt2PayloadHash),
    };

    // --- R1-01: Real concurrent editing of Matter M4 in two independent browser contexts via UI / Server Action ---
    const m4Id = manifest.entities.matters.M4;
    const beforeM4 = await prisma.matter.findUniqueOrThrow({ where: { id: m4Id } });
    const auditBeforeM4 = await prisma.auditEvent.count({
      where: { entityType: 'Matter', entityId: m4Id, action: 'UPDATE_MATTER' },
    });

    const devA = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'ar-EG', timezoneId: 'Africa/Cairo' });
    const devB = await browser.newContext({ viewport: { width: 390, height: 844 }, locale: 'ar-EG', timezoneId: 'Africa/Cairo' });
    const pA = await devA.newPage();
    const pB = await devB.newPage();

    const aLogged = await loginWithMfa(pA, baseUrl, T20_PILOT_OWNER_EMAIL, password, totpSecret);
    const bLogged = await loginWithMfa(pB, baseUrl, T20_PILOT_OWNER_EMAIL, password, totpSecret);

    const expectedNotesA = 'تحديث متزامن من الجلسة الأولى (A) — يجب بقاؤه محفوظاً';
    const staleNotesB = 'تعديل قديم متعارض من الجلسة الثانية (B) — يجب رفضه';
    const expectedNotesRecovered = 'تحديث معاد تطبيقه بعد إعادة التحميل الصريحة (B)';

    let conflictAlertVisible = false;
    let conflictAlertText = '';
    let firstSaveSucceeded = false;
    let recoverySucceeded = false;
    let afterAM4 = beforeM4;
    let afterStaleBM4 = beforeM4;
    let afterRecoveryM4 = beforeM4;
    let auditAfterA = auditBeforeM4;
    let auditAfterStaleB = auditBeforeM4;
    let auditAfterRecovery = auditBeforeM4;
    let conflictShot: string | undefined;
    let conflictErrMsg: string | undefined;

    try {
      // Open real M4 edit form in BOTH contexts BEFORE either saves
      await pA.goto(`${baseUrl}/matters/${m4Id}/edit`, { waitUntil: 'load' });
      await pB.goto(`${baseUrl}/matters/${m4Id}/edit`, { waitUntil: 'load' });
      await pA.waitForSelector('[data-testid="matter-notes-textarea"]', { state: 'visible' });
      await pB.waitForSelector('[data-testid="matter-notes-textarea"]', { state: 'visible' });

      // A saves distinct edit through actual UI
      await pA.getByTestId('matter-notes-textarea').fill(expectedNotesA);
      await pA.getByTestId('matter-submit-button').click();
      await pA.waitForURL(new RegExp(`/matters/${m4Id}$`), { timeout: 15_000 });
      firstSaveSucceeded = true;

      afterAM4 = await prisma.matter.findUniqueOrThrow({ where: { id: m4Id } });
      auditAfterA = await prisma.auditEvent.count({
        where: { entityType: 'Matter', entityId: m4Id, action: 'UPDATE_MATTER' },
      });

      // B submits stale edit through supported Server Action UI
      await pB.getByTestId('matter-notes-textarea').fill(staleNotesB);
      await pB.getByTestId('matter-submit-button').click();
      await pB.waitForSelector('[data-testid="concurrency-conflict-alert"]', { state: 'visible', timeout: 15_000 });
      conflictAlertVisible = await pB.getByTestId('concurrency-conflict-alert').isVisible();
      conflictAlertText = (await pB.getByTestId('concurrency-conflict-alert').textContent()) ?? '';
      conflictShot = path.join(screenshotsDir, 'dryrun-r1-01-conflict-m4.png');
      await pB.screenshot({ path: conflictShot, fullPage: true });

      afterStaleBM4 = await prisma.matter.findUniqueOrThrow({ where: { id: m4Id } });
      auditAfterStaleB = await prisma.auditEvent.count({
        where: { entityType: 'Matter', entityId: m4Id, action: 'UPDATE_MATTER' },
      });

      // Explicit recovery: reload latest version in B and save updated edit
      await pB.goto(`${baseUrl}/matters/${m4Id}/edit`, { waitUntil: 'load' });
      await pB.waitForSelector('[data-testid="matter-notes-textarea"]', { state: 'visible' });
      const loadedLatestNotes = await pB.getByTestId('matter-notes-textarea').inputValue();
      if (loadedLatestNotes !== expectedNotesA) {
        throw new Error(`Expected reloaded edit form to contain A's notes, got "${loadedLatestNotes}".`);
      }
      await pB.getByTestId('matter-notes-textarea').fill(expectedNotesRecovered);
      await pB.getByTestId('matter-submit-button').click();
      await pB.waitForURL(new RegExp(`/matters/${m4Id}$`), { timeout: 15_000 });
      recoverySucceeded = true;

      afterRecoveryM4 = await prisma.matter.findUniqueOrThrow({ where: { id: m4Id } });
      auditAfterRecovery = await prisma.auditEvent.count({
        where: { entityType: 'Matter', entityId: m4Id, action: 'UPDATE_MATTER' },
      });
    } catch (err) {
      conflictErrMsg = err instanceof Error ? err.message : String(err);
    }

    const conflictEval = evaluateConcurrentConflictOutcome({
      contextALoggedIn: aLogged,
      contextBLoggedIn: bLogged,
      contextAStartingVersion: beforeM4.version,
      contextBStartingVersion: beforeM4.version,
      firstSaveSucceeded,
      httpStatusIfUnexpected404OrError: null,
      persistedVersionAfterA: afterAM4.version,
      persistedNotesAfterA: afterAM4.notes,
      expectedNotesA,
      conflictAlertVisible,
      conflictAlertText,
      persistedVersionAfterStaleB: afterStaleBM4.version,
      persistedNotesAfterStaleB: afterStaleBM4.notes,
      staleNotesB,
      auditCountBefore: auditBeforeM4,
      auditCountAfterA: auditAfterA,
      auditCountAfterStaleB: auditAfterStaleB,
      recoverySucceeded,
      persistedVersionAfterRecovery: afterRecoveryM4.version,
      persistedNotesAfterRecovery: afterRecoveryM4.notes,
      expectedNotesRecovered,
      auditCountAfterRecovery: auditAfterRecovery,
      errorMessage: conflictErrMsg,
    });

    record({
      id: 'FAIL-DE-TWO-DEVICE-CONFLICT',
      section: 'FAILURE_TWO_DEVICE',
      scenario: 'Real concurrent editing of Matter M4 in two independent contexts via Server Action UI + explicit recovery',
      expected: `v${beforeM4.version} -> v${beforeM4.version + 1} (A saved) -> stale B rejected with Arabic conflict alert -> explicit reload & recovery v${beforeM4.version + 2}`,
      actual: conflictEval.reason,
      status: conflictEval.status,
      evidence: conflictShot,
    });
    extraEvidence.concurrentConflictM4 = {
      startingVersion: beforeM4.version,
      versionAfterA: afterAM4.version,
      versionAfterStaleB: afterStaleBM4.version,
      versionAfterRecovery: afterRecoveryM4.version,
      auditBefore: auditBeforeM4,
      auditAfterA,
      auditAfterStaleB,
      auditAfterRecovery,
    };

    // Drill H: Server-side session revocation mid-operation
    const devH = await browser.newContext({ viewport: { width: 1280, height: 800 }, locale: 'ar-EG', timezoneId: 'Africa/Cairo' });
    const pH = await devH.newPage();
    if (!(await loginWithMfa(pH, baseUrl, T20_PILOT_OWNER_EMAIL, password, totpSecret))) {
      throw new Error('Drill H login failed');
    }
    await prisma.session.deleteMany({ where: { userId: provisioned.user.id } });
    const afterRevokeRes = await devH.request.get(`${baseUrl}/api/documents/${manifest.entities.documents.D1}/content`, {
      maxRedirects: 0,
    });
    record({
      id: 'FAIL-H-SESSION-REVOKED',
      section: 'FAILURE_TWO_DEVICE',
      scenario: 'Server-side session revocation rejects subsequent document download immediately',
      expected: 'HTTP 401 or 302/303/307 redirect to /login',
      actual: `status=${afterRevokeRes.status()}`,
      status: [401, 403, 302, 303, 307].includes(afterRevokeRes.status()) ? 'PASS' : 'FAIL',
    });

    await devA.close();
    await devB.close();
    await devH.close();
    await mobileCtx.close();
    await tabletCtx.close();
    await desktopCtx.close();
  } catch (error) {
    record({
      id: 'RUN-ERROR', section: 'DRY_RUN', scenario: 'Complete all rehearsal steps',
      expected: 'No uncaught errors', actual: 'Rehearsal aborted before completion.', status: 'FAIL',
    });
    throw error;
  } finally {
    const cleanup = await cleanupRehearsal({
      browser: browser ? () => browser!.close() : undefined,
      server: serverStarted ? () => stopPilotServer({
        stateFilePath, expectedPort: testPort, expectedWorkingDirectory: process.cwd(),
        stopDatabaseContainer: false,
      }) : undefined,
      prisma: client ? () => client!.$disconnect() : undefined,
      pool: async () => {
        await closeDbPool();
        (globalThis as Record<string, unknown>).__lawoffice_prisma = undefined;
      },
      database: () => dedicated.drop(),
    });
    cleanup.forEach(record);

    const evaluation = evaluateDryRunSummary(checks, REQUIRED_T20_DRY_RUN_CHECK_IDS);
    const summary = {
      executedAtIso: new Date().toISOString(),
      environment: `DISPOSABLE_VERIFICATION_ONLY (${dryRunDbName} on 127.0.0.1:${dedicated.validated.verifiedDedicated.databasePort})`,
      actorType: 'TECHNICAL_DRY_RUN_BY_GEMINI_NOT_HUMAN_PILOT',
      referenceDateCairo: refDate,
      verdict: evaluation.verdict,
      totalChecks: evaluation.totalChecks,
      passed: evaluation.passed,
      failed: evaluation.failed,
      blocked: evaluation.blocked,
      notRun: evaluation.notRun,
      missingRequiredIds: evaluation.missingRequiredIds,
      duplicateIds: evaluation.duplicateIds,
      incompleteRequiredIds: evaluation.incompleteRequiredIds,
      evidence: extraEvidence,
      checks,
    };

    const outJson = path.join(evidenceRoot, 'dry-run-results.json');
    fs.mkdirSync(evidenceRoot, { recursive: true });
    fs.writeFileSync(outJson, JSON.stringify(summary, null, 2), 'utf8');
    console.log(
      `\nDry run verdict: ${evaluation.verdict} (${evaluation.passed} PASS, ${evaluation.failed} FAIL, ${evaluation.blocked} BLOCKED, ${evaluation.notRun} NOT_RUN, missing=${evaluation.missingRequiredIds.length}, dup=${evaluation.duplicateIds.length}) -> ${outJson}`
    );

    if (evaluation.verdict !== 'PASS') {
      process.exitCode = 1;
    }

  }
}

main().catch((err) => {
  console.error('[T20-DRYRUN-ERROR]', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
