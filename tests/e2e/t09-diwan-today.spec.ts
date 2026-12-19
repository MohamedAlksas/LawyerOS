import { randomUUID } from 'node:crypto';
import { test, expect } from '@playwright/test';
import { getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import { getCairoTodayDateString } from '@/lib/cairo-date';
import { seedT04Owner, deleteT04Owner, signInWithTotp, type T04Owner } from '../helpers/t04-auth';
import { cleanupTrackedFixtures, createValidatedTestPool, deleteAuditEventsForTest } from '../helpers/test-db';
import { setupTestEncryptionKeys, cleanupPartyFixtures } from '../helpers/party-test-helper';
import { cleanupMatterFixtures, cleanupReferenceFixtures } from '../helpers/matter-test-helper';
import { formatCairoOffsetYmd } from '../helpers/cairo-test-date';
import { expectNoPageOverflow, expectShellReady, nextPaint } from '../helpers/t04-layout';

/**
 * T09 Diwan Today & Daily Journey Regression Suite.
 *
 * Uses T09 project tags (@responsive, plus untagged desktop tests) so
 * playwright.t09.config.ts discovers and executes every test cleanly.
 */

setupTestEncryptionKeys();

interface ScopedSeed {
  owner: T04Owner;
  matterIds: string[];
  partyIds: string[];
  courtIds: string[];
  paperLocationIds: string[];
}

async function createSeedOwner(label: string): Promise<ScopedSeed> {
  const owner = await seedT04Owner({ label });
  return {
    owner,
    matterIds: [],
    partyIds: [],
    courtIds: [],
    paperLocationIds: [],
  };
}

async function cleanupSeed(seed: ScopedSeed): Promise<void> {
  const prisma = getPrismaClient();
  const { pool } = createValidatedTestPool();
  try {
    if (seed.matterIds.length > 0) {
      await cleanupMatterFixtures(prisma, seed.matterIds);
    }
    if (seed.partyIds.length > 0) {
      await cleanupPartyFixtures(prisma, seed.partyIds);
    }
    if (seed.courtIds.length > 0 || seed.paperLocationIds.length > 0) {
      await cleanupReferenceFixtures(prisma, {
        courtIds: seed.courtIds,
        storageLocationIds: seed.paperLocationIds,
      });
    }
    await deleteAuditEventsForTest(prisma, { userId: seed.owner.id });
    await prisma.idempotencyRecord.deleteMany({ where: { actorId: seed.owner.id } });
    await cleanupTrackedFixtures(pool, { userIds: [seed.owner.id] });
    await deleteT04Owner(seed.owner.id);
  } finally {
    await pool.end();
  }
}

function cairoLocalToUtcMs(ymd: string, hhmmss: string): number {
  const [y, m, d] = ymd.split('-').map(Number);
  const [hh, mm, ss] = hhmmss.split(':').map(Number);
  const probe = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
  const cairoParts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Africa/Cairo',
    hour12: false,
    hour: '2-digit',
  }).formatToParts(probe);
  const cairoHourAtUtc12 = Number(cairoParts.find((p) => p.type === 'hour')?.value ?? '14');
  const offsetHours = cairoHourAtUtc12 - 12;
  return Date.UTC(y, m - 1, d, hh - offsetHours, mm, ss);
}

async function seedSingleScheduledHearing(seed: ScopedSeed, timeStr: string | null = '11:30') {
  const prisma = getPrismaClient();
  const runId = randomUUID().slice(0, 6);
  const cairoToday = getCairoTodayDateString();
  const court = await prisma.court.create({
    data: { name: `محكمة اليوم ${runId}`, createdById: seed.owner.id, updatedById: seed.owner.id },
  });
  seed.courtIds.push(court.id);
  const matter = await prisma.matter.create({
    data: {
      fileCode: `LO-2026-${runId}-01`,
      title: `دعوى جلسة ${runId}`,
      kind: 'LITIGATION',
      status: 'ACTIVE',
      createdById: seed.owner.id,
      updatedById: seed.owner.id,
    },
  });
  seed.matterIds.push(matter.id);
  const proc = await prisma.proceeding.create({
    data: {
      matterId: matter.id,
      courtId: court.id,
      instance: 'FIRST_INSTANCE',
      numberText: '0045',
      yearLabel: '2026',
      registerType: 'مدني كلي',
      status: 'ACTIVE',
      createdById: seed.owner.id,
      updatedById: seed.owner.id,
    },
  });
  const hearing = await prisma.hearing.create({
    data: {
      proceedingId: proc.id,
      hearingDate: new Date(`${cairoToday}T00:00:00.000Z`),
      hearingTime: timeStr,
      status: 'SCHEDULED',
      createdById: seed.owner.id,
      updatedById: seed.owner.id,
    },
  });
  return { court, matter, proc, hearing, cairoToday };
}

test.afterAll(async () => {
  await closeDbPool();
});

test('Today renders zero hearings truthfully without false upcoming label @responsive', async ({ page }) => {
  const seed = await createSeedOwner(`t09-diwan-zero-${randomUUID().slice(0, 6)}`);
  const { hearing } = await seedSingleScheduledHearing(seed, '11:30');
  let resolveRouteDone!: () => void;
  const routeDone = new Promise<void>((resolve) => {
    resolveRouteDone = resolve;
  });

  try {
    await signInWithTotp(page, seed.owner);
    await page.goto('/today');
    await expectShellReady(page);

    // Precondition: populated hearing renders and empty-state is absent BEFORE refresh
    await expect(page.getByTestId(`agenda-item-hearing-${hearing.id}`)).toBeVisible();
    await expect(page.getByTestId('agenda-empty-state')).toHaveCount(0);

    await page.route('**/api/today*', async (route) => {
      if (route.request().method() !== 'GET') {
        await route.fallback();
        return;
      }
      try {
        const response = await route.fetch();
        const body = await response.json();
        if (body?.data?.agenda) {
          body.data.agenda.hearings = [];
          body.data.agenda.timedHearings = [];
          body.data.agenda.untimedHearings = [];
          body.data.agenda.draftDeadlines = [];
          body.data.agenda.confirmedDeadlines = [];
          body.data.agenda.overdueDeadlines = [];
          body.data.agenda.overdueTasks = [];
          body.data.agenda.datedTasks = [];
          body.data.agenda.undatedTasks = [];
          body.data.agenda.sameDayCourtConflicts = [];
        }
        if (body?.data?.operatingAlerts) {
          body.data.operatingAlerts.notes = [];
          body.data.operatingAlerts.alertItems = [];
        }
        await route.fulfill({ response, json: body });
      } finally {
        resolveRouteDone();
      }
    });

    const responseWait = page.waitForResponse(
      (res) => res.url().includes('/api/today') && res.request().method() === 'GET'
    );
    await page.getByTestId('today-refresh-button').click();

    const response = await responseWait;
    expect(response.status()).toBe(200);
    await routeDone;

    await expect(page.getByTestId(`agenda-item-hearing-${hearing.id}`)).toHaveCount(0);
    await expect(page.getByTestId('agenda-empty-state')).toBeVisible();
    await expect(page.getByText('الجلسة القادمة')).toHaveCount(0);
    await expect(page.getByTestId('today-refresh-button')).toBeEnabled();
    await expectNoPageOverflow(page);
  } finally {
    resolveRouteDone();
    await page.unroute('**/api/today*').catch(() => undefined);
    await cleanupSeed(seed);
  }
});

test('Genuinely empty Today loads and refreshes cleanly without interception', async ({ page }) => {
  const seed = await createSeedOwner(`t09-diwan-unmocked-${randomUUID().slice(0, 6)}`);
  try {
    await signInWithTotp(page, seed.owner);
    await page.goto('/today');
    await expectShellReady(page);
    await expect(page.getByTestId('today-view')).toBeVisible();

    const hasPreexistingDemoRows = (await page.getByTestId('agenda-empty-state').count()) === 0;
    const responseWait = page.waitForResponse(
      (res) => res.url().includes('/api/today') && res.request().method() === 'GET'
    );
    await page.getByTestId('today-refresh-button').click();
    const res = await responseWait;
    expect(res.status()).toBe(200);
    await expect(page.getByTestId('today-refresh-button')).toBeEnabled();

    if (!hasPreexistingDemoRows) {
      await expect(page.getByTestId('agenda-empty-state')).toBeVisible();
      await expect(page.getByText('الجلسة القادمة')).toHaveCount(0);
    }
  } finally {
    await cleanupSeed(seed);
  }
});

test('Controlled delayed /api/today refresh holds loading state until released and recovers after failure', async ({
  page,
}) => {
  const seed = await createSeedOwner(`t09-diwan-barrier-${randomUUID().slice(0, 6)}`);
  const { hearing } = await seedSingleScheduledHearing(seed, '11:30');

  let releaseBarrier!: () => void;
  const barrier = new Promise<void>((resolve) => {
    releaseBarrier = resolve;
  });
  let resolveRouteDone!: () => void;
  const routeDone = new Promise<void>((resolve) => {
    resolveRouteDone = resolve;
  });

  try {
    await signInWithTotp(page, seed.owner);
    await page.goto('/today');
    await expectShellReady(page);
    await expect(page.getByTestId(`agenda-item-hearing-${hearing.id}`)).toBeVisible();

    await page.route('**/api/today*', async (route) => {
      if (route.request().method() !== 'GET') {
        await route.fallback();
        return;
      }
      try {
        const response = await route.fetch();
        const body = await response.json();
        if (body?.data?.agenda) {
          body.data.agenda.hearings = [];
          body.data.agenda.timedHearings = [];
          body.data.agenda.untimedHearings = [];
          body.data.agenda.draftDeadlines = [];
          body.data.agenda.confirmedDeadlines = [];
          body.data.agenda.overdueDeadlines = [];
          body.data.agenda.overdueTasks = [];
          body.data.agenda.datedTasks = [];
          body.data.agenda.undatedTasks = [];
          body.data.agenda.sameDayCourtConflicts = [];
        }
        await barrier;
        await route.fulfill({ response, json: body });
      } finally {
        resolveRouteDone();
      }
    });

    const responseWait = page.waitForResponse(
      (res) => res.url().includes('/api/today') && res.request().method() === 'GET'
    );
    await page.getByTestId('today-refresh-button').click();

    await expect(page.getByTestId('today-refresh-button')).toBeDisabled();
    await expect(page.getByTestId(`agenda-item-hearing-${hearing.id}`)).toBeVisible();
    await expect(page.getByTestId('agenda-empty-state')).toHaveCount(0);

    releaseBarrier();
    const res = await responseWait;
    expect(res.status()).toBe(200);
    await routeDone;
    await expect(page.getByTestId('agenda-empty-state')).toBeVisible();
    await expect(page.getByTestId('today-refresh-button')).toBeEnabled();

    await page.unroute('**/api/today*');
    await page.route('**/api/today*', async (route) => {
      await route.abort('failed');
    });
    await page.getByTestId('today-refresh-button').click();
    const errorAlert = page.locator('[role="alert"]:not(#__next-route-announcer__)');
    await expect(errorAlert).toBeVisible();

    await page.unroute('**/api/today*');
    const recoveryWait = page.waitForResponse(
      (r) => r.url().includes('/api/today') && r.status() === 200
    );
    await page.getByTestId('today-refresh-button').click();
    await recoveryWait;
    await expect(errorAlert).toHaveCount(0);
  } finally {
    releaseBarrier();
    resolveRouteDone();
    await page.unroute('**/api/today*').catch(() => undefined);
    await cleanupSeed(seed);
  }
});

test('R01: SSR before hydration and hydration parity never label expired 00:01 hearing as next', async ({
  browser,
  page,
}) => {
  const seed = await createSeedOwner(`t09-diwan-r01-ssr-${randomUUID().slice(0, 6)}`);
  const prisma = getPrismaClient();
  const runId = randomUUID().slice(0, 6);
  const cairoToday = getCairoTodayDateString();

  try {
    const court = await prisma.court.create({
      data: { name: `محكمة R01 ${runId}`, createdById: seed.owner.id, updatedById: seed.owner.id },
    });
    seed.courtIds.push(court.id);

    const matter = await prisma.matter.create({
      data: {
        fileCode: `LO-2026-${runId}-R01`,
        title: `قضية التحقق من ترتيب الجلسات ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    seed.matterIds.push(matter.id);

    const proc = await prisma.proceeding.create({
      data: {
        matterId: matter.id,
        courtId: court.id,
        instance: 'FIRST_INSTANCE',
        numberText: '0045',
        yearLabel: '2026',
        registerType: 'مدني',
        status: 'ACTIVE',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    const hPast = await prisma.hearing.create({
      data: {
        proceedingId: proc.id,
        hearingDate: new Date(`${cairoToday}T00:00:00.000Z`),
        hearingTime: '00:01',
        status: 'SCHEDULED',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    const hUpcoming = await prisma.hearing.create({
      data: {
        proceedingId: proc.id,
        hearingDate: new Date(`${cairoToday}T00:00:00.000Z`),
        hearingTime: '11:30',
        status: 'SCHEDULED',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    await signInWithTotp(page, seed.owner);
    const storageState = await page.context().storageState();

    const ssrContext = await browser.newContext({ javaScriptEnabled: false, storageState });
    const ssrPage = await ssrContext.newPage();
    try {
      await ssrPage.goto('/today');
      await expect(ssrPage.getByTestId(`agenda-item-hearing-${hPast.id}`)).toHaveCount(1);
      await expect(ssrPage.getByTestId(`agenda-item-hearing-${hUpcoming.id}`)).toHaveCount(1);
      await expect(
        ssrPage.getByTestId(`agenda-item-hearing-${hPast.id}`).getByText('الجلسة القادمة', { exact: true })
      ).toHaveCount(0);
    } finally {
      await ssrContext.close();
    }

    await page.clock.install({ time: cairoLocalToUtcMs(cairoToday, '09:00:00') });
    await page.goto('/today');
    await expectShellReady(page);
    const featuredCard = page.getByTestId(`agenda-item-hearing-${hUpcoming.id}`);
    await expect(featuredCard).toBeVisible();
    await expect(featuredCard.getByText('الجلسة القادمة')).toBeVisible();
    await expect(page.getByTestId(`agenda-item-hearing-${hPast.id}`)).toHaveCount(1);
  } finally {
    await cleanupSeed(seed);
  }
});

test('R01: Cairo midnight rollover suppresses stale next-hearing claim, handles failed refresh, and recovers on retry', async ({
  page,
}) => {
  const seed = await createSeedOwner(`t09-diwan-r01-mid-${randomUUID().slice(0, 6)}`);
  const { hearing, cairoToday } = await seedSingleScheduledHearing(seed, '00:01');

  try {
    await signInWithTotp(page, seed.owner);
    await page.clock.install({ time: cairoLocalToUtcMs(cairoToday, '23:59:20') });
    await page.goto('/today');
    await expectShellReady(page);

    await expect(page.getByTestId(`agenda-item-hearing-${hearing.id}`)).toHaveCount(1);
    await expect(page.getByText('الجلسة القادمة')).toHaveCount(0);

    await page.route('**/api/today*', async (route) => {
      await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'boom' }) });
    });

    await page.clock.fastForward(66_000);
    await page.evaluate(() => {
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
    });

    const staleBanner = page.getByTestId('today-stale-date-banner');
    await expect(staleBanner).toBeVisible();
    await expect(staleBanner).toContainText(cairoToday);
    await expect(page.getByText('الجلسة القادمة')).toHaveCount(0);

    await page.unroute('**/api/today*');
    const nextDay = formatCairoOffsetYmd(1);
    await page.route('**/api/today*', async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      if (body?.data) {
        body.data.cairoToday = nextDay;
        body.data.cairoTodayFormatted = nextDay;
        if (body.data.agenda) {
          body.data.agenda.hearings = [];
          body.data.agenda.timedHearings = [];
          body.data.agenda.untimedHearings = [];
        }
      }
      await route.fulfill({ response, json: body });
    });

    const retryWait = page.waitForResponse((r) => r.url().includes('/api/today') && r.status() === 200);
    await staleBanner.getByRole('button', { name: 'تحديث لليوم الحالي' }).click();
    await retryWait;
    await expect(staleBanner).toHaveCount(0);
    await page.unroute('**/api/today*');
  } finally {
    await cleanupSeed(seed);
  }
});

test('Today renders timed, untimed, and conflict hearings with single IDs, BDI, and paper location', async ({
  page,
}) => {
  const seed = await createSeedOwner(`t09-diwan-multi-${randomUUID().slice(0, 6)}`);
  const prisma = getPrismaClient();
  const runId = randomUUID().slice(0, 6);
  const cairoToday = getCairoTodayDateString();
  const todayDateObj = new Date(`${cairoToday}T00:00:00.000Z`);
  const upcomingTime = '11:30';
  const pastTime = '00:01';

  try {
    const court1 = await prisma.court.create({
      data: {
        name: `محكمة شمال القاهرة ${runId}`,
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    const court2 = await prisma.court.create({
      data: {
        name: `محكمة جنوب الجيزة ${runId}`,
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    seed.courtIds.push(court1.id, court2.id);

    const paperLoc = await prisma.storageLocation.create({
      data: {
        code: `SH-${runId}`,
        name: `دولاب القضايا المدنية رف ${runId}`,
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    seed.paperLocationIds.push(paperLoc.id);

    const longPartyName =
      `شركة النيل الذهبية للتجارة والمقاولات العامة والاستثمار العقاري المتحدة ${runId}`;
    const party = await prisma.party.create({
      data: {
        kind: 'ORGANIZATION',
        name: longPartyName,
        nameNormalized: longPartyName,
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    seed.partyIds.push(party.id);

    const matter1 = await prisma.matter.create({
      data: {
        fileCode: `LO-2026-${runId}-01`,
        title: `دعوى تعويض عقدي ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        paperLocationId: paperLoc.id,
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
        parties: {
          create: {
            partyId: party.id,
            role: 'CLIENT',
            isPrimaryContact: true,
            createdById: seed.owner.id,
            updatedById: seed.owner.id,
          },
        },
      },
    });
    const matter2 = await prisma.matter.create({
      data: {
        fileCode: `LO-2026-${runId}-02`,
        title: `دعوى إخلاء مستعجلة ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    seed.matterIds.push(matter1.id, matter2.id);

    const proc1 = await prisma.proceeding.create({
      data: {
        matterId: matter1.id,
        courtId: court1.id,
        instance: 'FIRST_INSTANCE',
        numberText: '0045',
        yearLabel: '2026',
        registerType: 'مدني كلي',
        status: 'ACTIVE',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    const proc2 = await prisma.proceeding.create({
      data: {
        matterId: matter2.id,
        courtId: court2.id,
        instance: 'FIRST_INSTANCE',
        numberText: '0112',
        yearLabel: '2026',
        registerType: 'مستعجل',
        status: 'ACTIVE',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    const hUpcoming = await prisma.hearing.create({
      data: {
        proceedingId: proc1.id,
        hearingDate: todayDateObj,
        hearingTime: upcomingTime,
        status: 'SCHEDULED',
        purpose: 'تقديم حافظة المستندات',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    const hPast = await prisma.hearing.create({
      data: {
        proceedingId: proc2.id,
        hearingDate: todayDateObj,
        hearingTime: pastTime,
        status: 'SCHEDULED',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    const hUntimed = await prisma.hearing.create({
      data: {
        proceedingId: proc1.id,
        hearingDate: todayDateObj,
        hearingTime: null,
        status: 'SCHEDULED',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    await signInWithTotp(page, seed.owner);
    await page.clock.install({ time: cairoLocalToUtcMs(cairoToday, '09:00:00') });
    await page.goto('/today');
    await expectShellReady(page);
    await expectNoPageOverflow(page);

    // Every hearing renders EXACTLY ONCE across featured card + remaining list
    await expect(page.getByTestId(`agenda-item-hearing-${hUpcoming.id}`)).toHaveCount(1);
    await expect(page.getByTestId(`agenda-item-hearing-${hPast.id}`)).toHaveCount(1);
    await expect(page.getByTestId(`agenda-item-hearing-${hUntimed.id}`)).toHaveCount(1);
    await expect(page.getByText('الجلسة القادمة')).toBeVisible();

    // Untimed group
    await expect(page.getByTestId('agenda-unknown-time-group')).toBeVisible();

    // Long Arabic party name + paper location + LTR BDI leading-zero case number
    await expect(page.getByText(longPartyName).first()).toBeVisible();
    await expect(page.getByText(paperLoc.name).first()).toBeVisible();
    const caseBdi = page.locator('bdi[dir="ltr"]', { hasText: /0045\s*\/\s*2026/ }).first();
    await expect(caseBdi).toBeVisible();

    // V01: Consolidated court conflict alert renders once without duplicate generic summary
    const alertsRegion = page.getByRole('region', { name: 'تنبيهات التشغيل' });
    await expect(alertsRegion.getByRole('alert')).toHaveCount(1);
    await expect(alertsRegion.getByRole('alert')).toContainText(court1.name);
    await expect(alertsRegion.getByRole('alert')).toContainText(court2.name);
    await expect(alertsRegion.getByText('تنبيه: يوجد تعارض جلسات في نفس اليوم أمام محاكم متعددة.')).toHaveCount(0);
  } finally {
    await cleanupSeed(seed);
  }
});

test('Today with only untimed hearings omits false upcoming label', async ({ page }) => {
  const seed = await createSeedOwner(`t09-diwan-untimed-${randomUUID().slice(0, 6)}`);
  const prisma = getPrismaClient();
  const runId = randomUUID().slice(0, 6);
  const cairoToday = getCairoTodayDateString();

  try {
    const court = await prisma.court.create({
      data: {
        name: `محكمة القاهرة ${runId}`,
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    seed.courtIds.push(court.id);

    const matter = await prisma.matter.create({
      data: {
        fileCode: `LO-2026-${runId}-03`,
        title: `ملف بدون وقت محدد ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    seed.matterIds.push(matter.id);

    const proc = await prisma.proceeding.create({
      data: {
        matterId: matter.id,
        courtId: court.id,
        instance: 'FIRST_INSTANCE',
        numberText: '0077',
        yearLabel: '2026',
        registerType: 'مدني',
        status: 'ACTIVE',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    const hUntimed = await prisma.hearing.create({
      data: {
        proceedingId: proc.id,
        hearingDate: new Date(`${cairoToday}T00:00:00.000Z`),
        hearingTime: null,
        status: 'SCHEDULED',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    await signInWithTotp(page, seed.owner);
    await page.goto('/today');
    await expectShellReady(page);

    await expect(page.getByTestId(`agenda-item-hearing-${hUntimed.id}`)).toHaveCount(1);
    await expect(page.getByText('الجلسة القادمة')).toHaveCount(0);
  } finally {
    await cleanupSeed(seed);
  }
});

test('Saturday-first calendar navigator navigates to /agenda without fabricated event dots @responsive', async ({
  page,
}) => {
  const seed = await createSeedOwner(`t09-diwan-cal-${randomUUID().slice(0, 6)}`);
  try {
    await signInWithTotp(page, seed.owner);
    await page.goto('/today');
    await expectShellReady(page);

    const nav = page.getByTestId('diwan-month-navigator');
    await expect(nav).toBeVisible();

    // First column header must be Saturday (سبت)
    const firstWeekday = nav.locator('.grid.grid-cols-7 > div').first();
    await expect(firstWeekday).toHaveText('سبت');

    // No fabricated dot indicators inside day links
    await expect(nav.locator('a .rounded-full')).toHaveCount(0);

    // Click today link and verify anchorDate navigation
    const todayLink = nav.locator('a[aria-current="date"]');
    const href = await todayLink.getAttribute('href');
    expect(href).toMatch(/^\/agenda\?view=day&anchorDate=\d{4}-\d{2}-\d{2}$/);
    await todayLink.click();
    await expect(page).toHaveURL(/\/agenda\?view=day&anchorDate=\d{4}-\d{2}-\d{2}/);
  } finally {
    await cleanupSeed(seed);
  }
});

test('V02: Featured hearing card and primary actions are visible and hit-testable above bottom bar @responsive', async ({
  page,
}) => {
  const seed = await createSeedOwner(`t09-diwan-v02-${randomUUID().slice(0, 6)}`);
  const prisma = getPrismaClient();
  const runId = randomUUID().slice(0, 6);
  const cairoToday = getCairoTodayDateString();
  const todayDateObj = new Date(`${cairoToday}T00:00:00.000Z`);

  try {
    const c1 = await prisma.court.create({
      data: { name: `محكمة أ ${runId}`, createdById: seed.owner.id, updatedById: seed.owner.id },
    });
    const c2 = await prisma.court.create({
      data: { name: `محكمة ب ${runId}`, createdById: seed.owner.id, updatedById: seed.owner.id },
    });
    seed.courtIds.push(c1.id, c2.id);

    const matter = await prisma.matter.create({
      data: {
        fileCode: `LO-2026-${runId}-V02`,
        title: `ملف الإجراء التالي ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    seed.matterIds.push(matter.id);

    const p1 = await prisma.proceeding.create({
      data: {
        matterId: matter.id,
        courtId: c1.id,
        instance: 'FIRST_INSTANCE',
        numberText: '0045',
        yearLabel: '2026',
        registerType: 'مدني',
        status: 'ACTIVE',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    const p2 = await prisma.proceeding.create({
      data: {
        matterId: matter.id,
        courtId: c2.id,
        instance: 'FIRST_INSTANCE',
        numberText: '0046',
        yearLabel: '2026',
        registerType: 'تجاري',
        status: 'ACTIVE',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    await prisma.hearing.create({
      data: {
        proceedingId: p2.id,
        hearingDate: todayDateObj,
        hearingTime: '00:01',
        status: 'SCHEDULED',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    const hFeatured = await prisma.hearing.create({
      data: {
        proceedingId: p1.id,
        hearingDate: todayDateObj,
        hearingTime: '11:30',
        status: 'SCHEDULED',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    await prisma.hearing.create({
      data: {
        proceedingId: p1.id,
        hearingDate: todayDateObj,
        hearingTime: null,
        status: 'SCHEDULED',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    await prisma.deadline.create({
      data: {
        matterId: matter.id,
        title: `مسودة ${runId}`,
        status: 'DRAFT',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    await prisma.task.create({
      data: {
        matterId: matter.id,
        title: `مهمة متأخرة ${runId}`,
        dueDate: new Date(`${formatCairoOffsetYmd(-1)}T00:00:00.000Z`),
        priority: 'HIGH',
        status: 'OPEN',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    await signInWithTotp(page, seed.owner);
    await page.clock.install({ time: cairoLocalToUtcMs(cairoToday, '09:00:00') });
    await page.goto('/today');
    await expectShellReady(page);

    const card = page.getByTestId(`agenda-item-hearing-${hFeatured.id}`);
    const recordBtn = card.getByRole('link', { name: 'تسجيل النتيجة' });
    const openBtn = card.getByRole('link', { name: 'فتح الملف' });
    await expect(card).toBeVisible();
    await expect(recordBtn).toBeVisible();
    await expect(openBtn).toBeVisible();

    const geometry = await page.evaluate(
      ({ hearingId }) => {
        const vpH = window.innerHeight;
        const bottomNav = document.querySelector('[data-testid="mobile-bottom-nav"]');
        const bottomNavRect = bottomNav ? bottomNav.getBoundingClientRect() : null;
        const maxVisibleY =
          bottomNavRect && bottomNavRect.height > 0 && bottomNavRect.top > 0
            ? Math.min(vpH, bottomNavRect.top)
            : vpH;

        const cardEl = document.querySelector(`[data-testid="agenda-item-hearing-${hearingId}"]`)!;
        const links = Array.from(cardEl.querySelectorAll('a'));
        const recEl = links.find((a) => a.textContent?.includes('تسجيل النتيجة'))!;
        const openEl = links.find((a) => a.textContent?.includes('فتح الملف'))!;

        const hitTest = (el: Element) => {
          const r = el.getBoundingClientRect();
          const cx = r.left + r.width / 2;
          const cy = r.top + r.height / 2;
          const hit = document.elementFromPoint(cx, cy);
          return {
            top: r.top,
            bottom: r.bottom,
            hittable: Boolean(hit && (el === hit || el.contains(hit))),
          };
        };

        return {
          scrollY: window.scrollY,
          maxVisibleY,
          rec: hitTest(recEl),
          open: hitTest(openEl),
        };
      },
      { hearingId: hFeatured.id }
    );

    expect(geometry.scrollY).toBe(0);
    expect(geometry.rec.bottom, `تسجيل النتيجة bottom=${geometry.rec.bottom} > maxVisibleY=${geometry.maxVisibleY}`).toBeLessThanOrEqual(geometry.maxVisibleY);
    expect(geometry.open.bottom, `فتح الملف bottom=${geometry.open.bottom} > maxVisibleY=${geometry.maxVisibleY}`).toBeLessThanOrEqual(geometry.maxVisibleY);
    expect(geometry.rec.hittable).toBe(true);
    expect(geometry.open.hittable).toBe(true);

    await recordBtn.click();
    await expect(page).toHaveURL(new RegExp(`/hearings/${hFeatured.id}/result`));
  } finally {
    await cleanupSeed(seed);
  }
});

test('R03/V05: Narrow 320px and 390px at 100% and 200% text keep badges, actions, and calendar reachable @responsive', async ({
  page,
}) => {
  const seed = await createSeedOwner(`t09-diwan-r03-${randomUUID().slice(0, 6)}`);
  const prisma = getPrismaClient();
  const runId = randomUUID().slice(0, 6);
  const { matter, hearing, cairoToday } = await seedSingleScheduledHearing(seed, '11:30');

  try {
    await prisma.deadline.create({
      data: {
        matterId: matter.id,
        title: `ميعاد قانوني طويل يحتاج مراجعة يدوية دقيقة ${runId}`,
        status: 'DRAFT',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    await signInWithTotp(page, seed.owner);
    await page.clock.install({ time: cairoLocalToUtcMs(cairoToday, '09:00:00') });

    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await page.goto('/today');
      await expectShellReady(page);

      for (const scale of ['100%', '200%'] as const) {
        if (scale === '200%') {
          await page.addStyleTag({ content: 'html { font-size: 32px !important; }' });
          await nextPaint(page);
        }

        const reviewSection = page.getByTestId('today-deadlines-review-section');
        await reviewSection.scrollIntoViewIfNeeded();
        const badgeBounds = await reviewSection.evaluate((sec) => {
          const secRect = sec.getBoundingClientRect();
          const badge = Array.from(sec.querySelectorAll('span')).find(
            (el) => el.textContent?.trim() === 'يحتاج مراجعة'
          )!;
          const bRect = badge.getBoundingClientRect();
          return {
            secLeft: secRect.left,
            secRight: secRect.right,
            badgeLeft: bRect.left,
            badgeRight: bRect.right,
          };
        });
        expect(badgeBounds.badgeLeft).toBeGreaterThanOrEqual(badgeBounds.secLeft - 2);
        expect(badgeBounds.badgeRight).toBeLessThanOrEqual(badgeBounds.secRight + 2);

        const card = page.getByTestId(`agenda-item-hearing-${hearing.id}`);
        await card.scrollIntoViewIfNeeded();
        const actionBounds = await card.evaluate((c) => {
          const cRect = c.getBoundingClientRect();
          return Array.from(c.querySelectorAll('a')).map((a) => {
            const r = a.getBoundingClientRect();
            return { text: a.textContent?.trim(), left: r.left, right: r.right, cLeft: cRect.left, cRight: cRect.right };
          });
        });
        for (const ab of actionBounds) {
          expect(ab.left, `${ab.text} clipped left at ${width}/${scale}`).toBeGreaterThanOrEqual(ab.cLeft - 2);
          expect(ab.right, `${ab.text} clipped right at ${width}/${scale}`).toBeLessThanOrEqual(ab.cRight + 2);
        }

        const cal = page.getByTestId('diwan-month-navigator');
        await cal.scrollIntoViewIfNeeded();
        const calMetrics = await cal.evaluate((el) => {
          const header = el.querySelector('.grid.grid-cols-7 > div');
          const fontSize = header ? Number.parseFloat(getComputedStyle(header).fontSize) : 0;
          const region = el.querySelector('[role="region"][aria-label="أيام الشهر"]');
          return {
            fontSize,
            hasTabIndex: region?.getAttribute('tabindex') === '0',
          };
        });
        if (scale === '100%') {
          expect(calMetrics.fontSize).toBeGreaterThanOrEqual(14);
        }
        expect(calMetrics.hasTabIndex).toBe(true);
      }
    }
  } finally {
    await cleanupSeed(seed);
  }
});

test('End-to-end journey: Today -> Matter paper location -> Hearing result with successor -> Reload', async ({
  page,
}) => {
  const seed = await createSeedOwner(`t09-diwan-e2e-${randomUUID().slice(0, 6)}`);
  const prisma = getPrismaClient();
  const runId = randomUUID().slice(0, 6);
  const cairoToday = getCairoTodayDateString();
  const nextDate = formatCairoOffsetYmd(14);

  try {
    const court = await prisma.court.create({
      data: {
        name: `محكمة استئناف القاهرة ${runId}`,
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    seed.courtIds.push(court.id);

    const paperLoc = await prisma.storageLocation.create({
      data: {
        code: `LOC-${runId}`,
        name: `خزانة الاستئناف رف ${runId}`,
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    seed.paperLocationIds.push(paperLoc.id);

    const matter = await prisma.matter.create({
      data: {
        fileCode: `LO-2026-${runId}-04`,
        title: `قضية مسار اليوم الكامل ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        paperLocationId: paperLoc.id,
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    seed.matterIds.push(matter.id);

    const proc = await prisma.proceeding.create({
      data: {
        matterId: matter.id,
        courtId: court.id,
        instance: 'APPEAL',
        numberText: '0099',
        yearLabel: '2026',
        registerType: 'استئناف مدني',
        status: 'ACTIVE',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    const hearing = await prisma.hearing.create({
      data: {
        proceedingId: proc.id,
        hearingDate: new Date(`${cairoToday}T00:00:00.000Z`),
        hearingTime: '11:30',
        status: 'SCHEDULED',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    await signInWithTotp(page, seed.owner);
    await page.clock.install({ time: cairoLocalToUtcMs(cairoToday, '09:00:00') });
    await page.goto('/today');
    await expectShellReady(page);

    const card = page.getByTestId(`agenda-item-hearing-${hearing.id}`);
    await expect(card).toBeVisible();
    await card.getByRole('link', { name: 'فتح الملف' }).click();
    await expect(page).toHaveURL(new RegExp(`/matters/${matter.id}`));
    await expect(page.getByText(paperLoc.name)).toBeVisible();

    await page.goto(`/hearings/${hearing.id}/result`);
    await page.getByLabel(/منطوق القرار|قرار المحكمة/i).fill('تأجيل للمذكرات الختامية');
    await page.getByRole('radio', { name: /يوجد موعد قادم/ }).locator('..').click();
    await page.getByTestId('next-hearing-date-input').fill(nextDate);
    await page.getByTestId('save-hearing-result-btn').click();
    await expect(page.getByTestId('save-success-banner')).toBeVisible();

    await page.reload();
    await expect(page.getByText('تأجيل للمذكرات الختامية')).toBeVisible();

    expect(await prisma.hearingResult.count({ where: { hearingId: hearing.id } })).toBe(1);
    expect(await prisma.hearingLink.count({ where: { fromHearingId: hearing.id } })).toBe(1);
  } finally {
    await cleanupSeed(seed);
  }
});

test('Task completion & draft deadline stays unconfirmed until explicit review', async ({ page }) => {
  const seed = await createSeedOwner(`t09-diwan-task-dl-${randomUUID().slice(0, 6)}`);
  const prisma = getPrismaClient();
  const runId = randomUUID().slice(0, 6);
  const cairoToday = getCairoTodayDateString();
  const targetDueDate = formatCairoOffsetYmd(20);

  try {
    const matter = await prisma.matter.create({
      data: {
        fileCode: `LO-2026-${runId}-05`,
        title: `قضية المهام والمواعيد ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    seed.matterIds.push(matter.id);

    const task = await prisma.task.create({
      data: {
        matterId: matter.id,
        title: `مهمة مراجعة حافظة ${runId}`,
        dueDate: new Date(`${cairoToday}T00:00:00.000Z`),
        priority: 'HIGH',
        status: 'OPEN',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    const draftDeadline = await prisma.deadline.create({
      data: {
        matterId: matter.id,
        title: `ميعاد استئناف حكم ${runId}`,
        status: 'DRAFT',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    await signInWithTotp(page, seed.owner);
    await page.goto('/today');
    await expectShellReady(page);

    const taskCard = page.getByTestId(`agenda-item-task-${task.id}`);
    await expect(taskCard).toBeVisible();
    await taskCard.getByRole('button', { name: 'تمت' }).click();

    await expect
      .poll(async () => (await prisma.task.findUnique({ where: { id: task.id } }))?.status)
      .toBe('DONE');

    // Draft deadline remains DRAFT after task completion
    expect((await prisma.deadline.findUnique({ where: { id: draftDeadline.id } }))?.status).toBe(
      'DRAFT'
    );

    const deadlineCard = page.getByTestId(`agenda-item-deadline-${draftDeadline.id}`);
    await expect(deadlineCard).toBeVisible();
    await deadlineCard.getByRole('link', { name: 'يحتاج مراجعة' }).click();
    await expect(page).toHaveURL(new RegExp(`/deadlines\\?review=${draftDeadline.id}`));

    await expect(page.getByTestId(`deadline-status-badge-${draftDeadline.id}`)).toHaveText(
      'مسودة تحتاج مراجعة'
    );

    await page.getByTestId('deadline-date-input').fill(targetDueDate);
    await page.getByTestId('deadline-source-input').fill('إعلان الحكم الحضوري');
    await page.getByTestId('deadline-basis-input').fill('المادة 227 مرافعات');
    await page.getByTestId('deadline-review-checkbox').check();
    await page.getByTestId('confirm-deadline-button').click();

    await expect
      .poll(async () => (await prisma.deadline.findUnique({ where: { id: draftDeadline.id } }))?.status)
      .toBe('CONFIRMED');
  } finally {
    await cleanupSeed(seed);
  }
});
