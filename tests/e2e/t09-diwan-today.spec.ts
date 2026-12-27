import { randomUUID } from 'node:crypto';
import { test, expect, type Route } from '@playwright/test';
import { getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import { addCairoDays, getCairoTodayDateString } from '@/lib/cairo-date';
import { getTodayOverview } from '@/modules/productivity';
import type { HomeOverviewDTO } from '@/modules/productivity/productivity-types';
import { seedT04Owner, deleteT04Owner, signInWithTotp, type T04Owner } from '../helpers/t04-auth';
import {
  cleanupTrackedFixtures,
  createDedicatedTestDatabase,
  createValidatedTestPool,
  deleteAuditEventsForTest,
} from '../helpers/test-db';
import {
  createIsolatedPrismaClient,
  deployMigrationsToDatabase,
  seedOwnerInPool,
  startIsolatedNextServer,
  type IsolatedNextServerHandle,
} from '../helpers/isolated-next-server';
import { setupTestEncryptionKeys, cleanupPartyFixtures } from '../helpers/party-test-helper';
import { cleanupMatterFixtures, cleanupReferenceFixtures } from '../helpers/matter-test-helper';
import { cairoLocalToUtcMsStrict, formatCairoOffsetYmd } from '../helpers/cairo-test-date';
import {
  cleanupControlledSeedWithFreshPool,
  installSettledTodayObserver,
  loadControlledTodayPage,
} from '../helpers/today-controlled-harness';
import { expectNoPageOverflow, expectShellReady, expectTouchTarget, nextPaint } from '../helpers/t04-layout';
import { extractPdfText, normalizePdfText } from '../helpers/pdf-text';
import { getCairoNowParts } from '@/components/productivity/diwan-today-helpers';
import { shiftCairoMonth } from '@/components/productivity/productivity-ui-types';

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

async function seedSingleScheduledHearing(
  seed: ScopedSeed,
  timeStr: string | null = '11:30',
  dateStr: string = getCairoTodayDateString(),
) {
  const prisma = getPrismaClient();
  const runId = randomUUID().slice(0, 6);
  const cairoToday = dateStr;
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

function isExactSameOriginTodayGet(urlStr: string, method: string, baseUrl: string): boolean {
  if (method !== 'GET') return false;
  try {
    const parsed = new URL(urlStr);
    const expected = new URL(baseUrl);
    return parsed.origin === expected.origin && parsed.pathname === '/api/today';
  } catch {
    return false;
  }
}

function emptyTodayPayload(body: Record<string, unknown>): void {
  const data = body.data as Record<string, unknown> | undefined;
  if (!data) return;
  const agenda = data.agenda as Record<string, unknown> | undefined;
  if (agenda) {
    agenda.hearings = [];
    agenda.timedHearings = [];
    agenda.untimedHearings = [];
    agenda.draftDeadlines = [];
    agenda.confirmedDeadlines = [];
    agenda.overdueDeadlines = [];
    agenda.overdueTasks = [];
    agenda.datedTasks = [];
    agenda.undatedTasks = [];
    agenda.sameDayCourtConflicts = [];
  }
  const alerts = data.operatingAlerts as Record<string, unknown> | undefined;
  if (alerts) {
    alerts.draftDeadlinesCount = 0;
    alerts.overdueDeadlinesCount = 0;
    alerts.overdueTasksCount = 0;
    alerts.sameDayCourtConflictsCount = 0;
    alerts.failedRemindersCount = 0;
    alerts.unreadRemindersCount = 0;
    alerts.notes = [];
    alerts.alertItems = [];
  }
  const weekly = data.weeklySummary as Record<string, unknown> | undefined;
  if (weekly) {
    weekly.hearingsCount = 0;
    weekly.confirmedDeadlinesCount = 0;
    weekly.tasksCount = 0;
  }
}

test('Today renders zero hearings truthfully without false upcoming label @responsive', async ({ page }, testInfo) => {
  const seed = await createSeedOwner(`t09-diwan-zero-${randomUUID().slice(0, 6)}`);
  const { hearing } = await seedSingleScheduledHearing(seed, '11:30');
  const baseUrl = testInfo.project.use.baseURL!;
  const matcher = (url: URL) => url.origin === new URL(baseUrl).origin && url.pathname === '/api/today';
  let handlerCalls = 0;
  let handlerError: unknown = null;

  const handler = async (route: Route) => {
    if (route.request().method() !== 'GET') {
      await route.fallback();
      return;
    }
    handlerCalls += 1;
    try {
      const response = await route.fetch();
      const body = (await response.json()) as Record<string, unknown>;
      emptyTodayPayload(body);
      await route.fulfill({ response, json: body });
    } catch (err) {
      handlerError = err;
      await route.abort('failed').catch(() => undefined);
    }
  };

  try {
    await signInWithTotp(page, seed.owner);
    await page.goto('/today');
    await expectShellReady(page);

    // Precondition: populated hearing renders and empty-state is absent BEFORE refresh
    await expect(page.getByTestId(`agenda-item-hearing-${hearing.id}`)).toBeVisible();
    await expect(page.getByTestId('agenda-empty-state')).toHaveCount(0);

    await page.route(matcher, handler);

    const responseWait = page.waitForResponse((res) =>
      isExactSameOriginTodayGet(res.url(), res.request().method(), baseUrl),
    );
    await page.getByTestId('today-refresh-button').click();

    const response = await responseWait;
    await response.finished();
    expect(response.status()).toBe(200);
    expect(handlerCalls).toBe(1);
    if (handlerError) throw handlerError;

    await expect(page.getByTestId(`agenda-item-hearing-${hearing.id}`)).toHaveCount(0);
    await expect(page.getByTestId('agenda-empty-state')).toBeVisible();
    await expect(page.getByText('الجلسة القادمة')).toHaveCount(0);
    await expect(page.getByTestId('today-refresh-button')).toBeEnabled();
    await expectNoPageOverflow(page);
  } finally {
    await page.unroute(matcher, handler).catch(() => undefined);
    await cleanupSeed(seed);
  }
});

test('Genuinely empty Today loads and refreshes cleanly without interception', async ({ browser }) => {
  const dbName = `r04a_empty_${randomUUID().slice(0, 8)}_test`;
  const dedicated = await createDedicatedTestDatabase(dbName);
  let isolatedPrisma: ReturnType<typeof createIsolatedPrismaClient> | null = null;
  let server: IsolatedNextServerHandle | null = null;
  let context: Awaited<ReturnType<typeof browser.newContext>> | null = null;

  try {
    deployMigrationsToDatabase(dedicated.url);
    isolatedPrisma = createIsolatedPrismaClient(dedicated.pool);
    const startedServer = await startIsolatedNextServer(dedicated.url);
    server = startedServer;
    context = await browser.newContext({
      baseURL: startedServer.baseUrl,
      locale: 'ar-EG',
      timezoneId: 'Africa/Cairo',
    });
    const page = await context.newPage();
    // Verify SQL target is the dedicated isolated DB and counts are genuinely 0
    const dbNameRow = await dedicated.pool.query<{ db: string }>('SELECT current_database() AS db');
    expect(dbNameRow.rows[0]?.db).toBe(dbName);

    const preCounts = await dedicated.pool.query<{ h: number; d: number; t: number }>(
      `SELECT
        (SELECT COUNT(*)::int FROM "hearing") AS h,
        (SELECT COUNT(*)::int FROM "deadline") AS d,
        (SELECT COUNT(*)::int FROM "task") AS t`,
    );
    expect(preCounts.rows[0]).toEqual({ h: 0, d: 0, t: 0 });

    const owner = await seedOwnerInPool(dedicated.pool, 'r04a');
    await signInWithTotp(page, owner);
    await page.goto('/today');
    await expectShellReady(page);
    await expect(page.getByTestId('today-view')).toBeVisible();

    // Unconditionally assert empty state with ZERO interception
    await expect(page.getByTestId('agenda-empty-state')).toBeVisible();
    await expect(page.getByText('الجلسة القادمة')).toHaveCount(0);
    await expect(page.locator('[data-testid^="agenda-item-hearing-"]')).toHaveCount(0);
    await expect(page.locator('[data-testid^="agenda-item-task-"]')).toHaveCount(0);
    await expect(page.locator('[data-testid^="agenda-item-deadline-"]')).toHaveCount(0);

    const expectedCairoToday = getCairoTodayDateString();
    const emptyRefreshWait = page.waitForResponse((res) =>
      isExactSameOriginTodayGet(res.url(), res.request().method(), startedServer.baseUrl),
    );
    await page.getByTestId('today-refresh-button').click();
    const emptyRes = await emptyRefreshWait;
    await emptyRes.finished();
    expect(emptyRes.status()).toBe(200);
    const emptyBody = await emptyRes.json();
    expect(emptyBody.success).toBe(true);
    expect(emptyBody.data.cairoToday).toBe(expectedCairoToday);
    for (const key of [
      'hearings',
      'timedHearings',
      'untimedHearings',
      'draftDeadlines',
      'confirmedDeadlines',
      'overdueDeadlines',
      'overdueTasks',
      'datedTasks',
      'undatedTasks',
      'sameDayCourtConflicts',
    ]) {
      expect(emptyBody.data.agenda[key]).toEqual([]);
    }
    expect(emptyBody.data.weeklySummary).toMatchObject({
      hearingsCount: 0,
      confirmedDeadlinesCount: 0,
      tasksCount: 0,
    });
    await expect(page.getByTestId('today-refresh-button')).toBeEnabled();
    await expect(page.getByTestId('agenda-empty-state')).toBeVisible();

    // Genuine nonempty counterpart in the same isolated DB: seed 3 hearings (00:01, 23:59, untimed)
    const runId = randomUUID().slice(0, 6);
    const court = await isolatedPrisma.court.create({
      data: { name: `محكمة معزولة ${runId}`, createdById: owner.id, updatedById: owner.id },
    });
    const matter = await isolatedPrisma.matter.create({
      data: {
        fileCode: `LO-2026-${runId}-R04`,
        title: `ملف ر04أ ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    const proc = await isolatedPrisma.proceeding.create({
      data: {
        matterId: matter.id,
        courtId: court.id,
        instance: 'FIRST_INSTANCE',
        numberText: '0011',
        yearLabel: '2026',
        registerType: 'مدني',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    const hearingDate = new Date(`${expectedCairoToday}T00:00:00.000Z`);
    const hPast = await isolatedPrisma.hearing.create({
      data: {
        proceedingId: proc.id,
        hearingDate,
        hearingTime: '00:01',
        status: 'SCHEDULED',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    const hFuture = await isolatedPrisma.hearing.create({
      data: {
        proceedingId: proc.id,
        hearingDate,
        hearingTime: '23:59',
        status: 'SCHEDULED',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    const hUntimed = await isolatedPrisma.hearing.create({
      data: {
        proceedingId: proc.id,
        hearingDate,
        hearingTime: null,
        status: 'SCHEDULED',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });

    const populatedCount = await dedicated.pool.query<{ c: number }>('SELECT COUNT(*)::int AS c FROM "hearing"');
    expect(populatedCount.rows[0]?.c).toBe(3);

    const populatedWait = page.waitForResponse((res) =>
      isExactSameOriginTodayGet(res.url(), res.request().method(), startedServer.baseUrl),
    );
    await page.getByTestId('today-refresh-button').click();
    const popRes = await populatedWait;
    await popRes.finished();
    expect(popRes.status()).toBe(200);
    const popBody = await popRes.json();
    const returnedIds = (popBody.data.agenda.hearings as Array<{ id: string }>).map((h) => h.id);
    expect(returnedIds).toEqual(expect.arrayContaining([hPast.id, hFuture.id, hUntimed.id]));
    expect(returnedIds).toHaveLength(3);

    await expect(page.getByTestId('agenda-empty-state')).toHaveCount(0);
    await expect(page.getByTestId(`agenda-item-hearing-${hPast.id}`)).toHaveCount(1);
    await expect(page.getByTestId(`agenda-item-hearing-${hFuture.id}`)).toHaveCount(1);
    await expect(page.getByTestId(`agenda-item-hearing-${hUntimed.id}`)).toHaveCount(1);

    // Clean up those 3 hearings and verify return to empty
    await cleanupMatterFixtures(isolatedPrisma, [matter.id]);
    await cleanupReferenceFixtures(isolatedPrisma, { courtIds: [court.id] });
    const postCleanupCount = await dedicated.pool.query<{ c: number }>('SELECT COUNT(*)::int AS c FROM "hearing"');
    expect(postCleanupCount.rows[0]?.c).toBe(0);

    const returnEmptyWait = page.waitForResponse((res) =>
      isExactSameOriginTodayGet(res.url(), res.request().method(), startedServer.baseUrl),
    );
    await page.getByTestId('today-refresh-button').click();
    const retRes = await returnEmptyWait;
    await retRes.finished();
    expect(retRes.status()).toBe(200);
    await expect(page.getByTestId('agenda-empty-state')).toBeVisible();
    await expect(page.getByText('الجلسة القادمة')).toHaveCount(0);
  } finally {
    await context?.close().catch(() => undefined);
    await server?.stop();
    await isolatedPrisma?.$disconnect().catch(() => undefined);
    await dedicated.drop();
  }
});

test('Controlled delayed /api/today refresh holds loading state until released and recovers after failure', async ({
  page,
}, testInfo) => {
  const seed = await createSeedOwner(`t09-diwan-barrier-${randomUUID().slice(0, 6)}`);
  const { hearing } = await seedSingleScheduledHearing(seed, '11:30');
  const baseUrl = testInfo.project.use.baseURL!;
  const matcher = (url: URL) => url.origin === new URL(baseUrl).origin && url.pathname === '/api/today';

  let releaseBarrier!: () => void;
  const barrier = new Promise<void>((resolve) => {
    releaseBarrier = resolve;
  });
  let barrierCalls = 0;
  let barrierError: unknown = null;

  const barrierHandler = async (route: Route) => {
    if (route.request().method() !== 'GET') {
      await route.fallback();
      return;
    }
    barrierCalls += 1;
    try {
      const response = await route.fetch();
      const body = (await response.json()) as Record<string, unknown>;
      emptyTodayPayload(body);
      await barrier;
      await route.fulfill({ response, json: body });
    } catch (err) {
      barrierError = err;
      await route.abort('failed').catch(() => undefined);
    }
  };

  const abortHandler = async (route: Route) => {
    if (route.request().method() !== 'GET') {
      await route.fallback();
      return;
    }
    await route.abort('failed');
  };

  try {
    await signInWithTotp(page, seed.owner);
    await page.goto('/today');
    await expectShellReady(page);
    await expect(page.getByTestId(`agenda-item-hearing-${hearing.id}`)).toBeVisible();

    await page.route(matcher, barrierHandler);

    const responseWait = page.waitForResponse((res) =>
      isExactSameOriginTodayGet(res.url(), res.request().method(), baseUrl),
    );
    await page.getByTestId('today-refresh-button').click();

    await expect(page.getByTestId('today-refresh-button')).toBeDisabled();
    await expect(page.getByTestId(`agenda-item-hearing-${hearing.id}`)).toBeVisible();
    await expect(page.getByTestId('agenda-empty-state')).toHaveCount(0);

    releaseBarrier();
    const res = await responseWait;
    await res.finished();
    expect(res.status()).toBe(200);
    expect(barrierCalls).toBe(1);
    if (barrierError) throw barrierError;

    await expect(page.getByTestId('agenda-empty-state')).toBeVisible();
    await expect(page.getByTestId('today-refresh-button')).toBeEnabled();

    await page.unroute(matcher, barrierHandler);
    await page.route(matcher, abortHandler);
    await page.getByTestId('today-refresh-button').click();
    const errorAlert = page.locator('[role="alert"]:not(#__next-route-announcer__)');
    await expect(errorAlert).toBeVisible();

    await page.unroute(matcher, abortHandler);
    const recoveryWait = page.waitForResponse(
      (r) => isExactSameOriginTodayGet(r.url(), r.request().method(), baseUrl) && r.status() === 200,
    );
    await page.getByTestId('today-refresh-button').click();
    const recRes = await recoveryWait;
    await recRes.finished();
    await expect(errorAlert).toHaveCount(0);
  } finally {
    releaseBarrier();
    await page.unroute(matcher, barrierHandler).catch(() => undefined);
    await page.unroute(matcher, abortHandler).catch(() => undefined);
    await cleanupSeed(seed);
  }
});

function expectedFeaturedIdForMinutes(
  minutes: number,
  ids: { h0105: string; h1130: string; h2359: string },
): string | null {
  if (minutes <= 65) return ids.h0105;
  if (minutes <= 11 * 60 + 30) return ids.h1130;
  if (minutes <= 23 * 60 + 59) return ids.h2359;
  return null;
}

test('R01: SSR before hydration and hydration parity never label expired 01:05 hearing as next @timezone @dst', async ({
  browser,
  page,
}, testInfo) => {
  const seed = await createSeedOwner(`t09-diwan-r01-ssr-${randomUUID().slice(0, 6)}`);
  const prisma = getPrismaClient();
  const runId = randomUUID().slice(0, 6);
  const timezoneId = testInfo.project.use.timezoneId ?? 'Africa/Cairo';
  const expectedBrowserTz = timezoneId;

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

    const seedHearingsForDate = async (dateStr: string) => {
      const hearingDate = new Date(`${dateStr}T00:00:00.000Z`);
      const h0105 = await prisma.hearing.create({
        data: {
          proceedingId: proc.id,
          hearingDate,
          hearingTime: '01:05',
          status: 'SCHEDULED',
          createdById: seed.owner.id,
          updatedById: seed.owner.id,
        },
      });
      const h1130 = await prisma.hearing.create({
        data: {
          proceedingId: proc.id,
          hearingDate,
          hearingTime: '11:30',
          status: 'SCHEDULED',
          createdById: seed.owner.id,
          updatedById: seed.owner.id,
        },
      });
      const h2359 = await prisma.hearing.create({
        data: {
          proceedingId: proc.id,
          hearingDate,
          hearingTime: '23:59',
          status: 'SCHEDULED',
          createdById: seed.owner.id,
          updatedById: seed.owner.id,
        },
      });
      const hUntimed = await prisma.hearing.create({
        data: {
          proceedingId: proc.id,
          hearingDate,
          hearingTime: null,
          status: 'SCHEDULED',
          createdById: seed.owner.id,
          updatedById: seed.owner.id,
        },
      });
      const hCompleted = await prisma.hearing.create({
        data: {
          proceedingId: proc.id,
          hearingDate,
          hearingTime: '23:58',
          status: 'COMPLETED',
          createdById: seed.owner.id,
          updatedById: seed.owner.id,
        },
      });
      return { h0105, h1130, h2359, hUntimed, hCompleted };
    };

    const initialDate = getCairoTodayDateString();
    let seeded = await seedHearingsForDate(initialDate);

    await signInWithTotp(page, seed.owner);
    const browserTz = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
    expect(browserTz).toBe(expectedBrowserTz);

    // Handle midnight crossover during setup by re-seeding once if GET /api/today returns a newer cairoToday
    const apiRes = await page.request.get('/api/today');
    expect(apiRes.status()).toBe(200);
    const apiJson = (await apiRes.json()) as { data: { cairoToday: string } };
    if (apiJson.data.cairoToday !== initialDate) {
      seeded = await seedHearingsForDate(apiJson.data.cairoToday);
    }
    const activeCairoToday = apiJson.data.cairoToday;

    const scheduledIds = [seeded.h0105.id, seeded.h1130.id, seeded.h2359.id, seeded.hUntimed.id];
    const idTriple = { h0105: seeded.h0105.id, h1130: seeded.h1130.id, h2359: seeded.h2359.id };
    const storageState = await page.context().storageState();

    // 1. Real SSR without JS (zero interception, zero clock override)
    const ssrContext = await browser.newContext({
      javaScriptEnabled: false,
      storageState,
      timezoneId,
      locale: 'ar-EG',
    });
    const ssrPage = await ssrContext.newPage();
    try {
      await ssrPage.goto('/today');
      const todayRoot = ssrPage.getByTestId('today-view');
      await expect(todayRoot).toHaveCount(1);
      await expect(todayRoot).toHaveAttribute('data-snapshot-date', activeCairoToday);
      const ssrGeneratedAt = await todayRoot.getAttribute('data-snapshot-generated-at');
      expect(ssrGeneratedAt).toBeTruthy();

      const ssrCairoParts = getCairoNowParts(new Date(ssrGeneratedAt!));
      const expectedSsrFeaturedId = expectedFeaturedIdForMinutes(ssrCairoParts.minutes, idTriple);

      for (const id of scheduledIds) {
        await expect(ssrPage.getByTestId(`agenda-item-hearing-${id}`)).toHaveCount(1);
        await expect(ssrPage.locator(`a[href="/hearings/${id}/result"]`).first()).toHaveCount(1);
      }
      await expect(ssrPage.getByTestId(`agenda-item-hearing-${seeded.hCompleted.id}`)).toHaveCount(0);
      await expect(ssrPage.locator(`a[href="/matters/${matter.id}"]`).first()).toHaveCount(1);
      await expect(
        ssrPage.getByTestId('agenda-unknown-time-group').getByTestId(`agenda-item-hearing-${seeded.hUntimed.id}`),
      ).toHaveCount(1);

      if (expectedSsrFeaturedId) {
        await expect(ssrPage.getByText('الجلسة القادمة', { exact: true })).toHaveCount(1);
        await expect(
          ssrPage.getByTestId(`agenda-item-hearing-${expectedSsrFeaturedId}`).getByText('الجلسة القادمة', { exact: true }),
        ).toHaveCount(1);
      } else {
        await expect(ssrPage.getByText('الجلسة القادمة', { exact: true })).toHaveCount(0);
      }
    } finally {
      await ssrContext.close();
    }

    // 2. Hydrated /today parity + real refresh button + zero console/page/hydration errors
    const runtimeErrors: string[] = [];
    page.on('pageerror', (err) => runtimeErrors.push(`pageerror: ${err.message}`));
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        runtimeErrors.push(`console.error: ${msg.text()}`);
      } else if (/hydration|did not match/i.test(msg.text())) {
        runtimeErrors.push(`hydration-warning: ${msg.text()}`);
      }
    });

    await page.goto('/today');
    await expectShellReady(page);
    await expect(page.getByTestId('today-view')).toHaveAttribute('data-snapshot-date', activeCairoToday);
    const hydratedGenAt = await page.getByTestId('today-view').getAttribute('data-snapshot-generated-at');
    expect(hydratedGenAt).toBeTruthy();
    const hydratedFeaturedId = expectedFeaturedIdForMinutes(
      getCairoNowParts(new Date(hydratedGenAt!)).minutes,
      idTriple,
    );
    if (hydratedFeaturedId) {
      await expect(
        page.getByTestId(`agenda-item-hearing-${hydratedFeaturedId}`).getByText('الجلسة القادمة', { exact: true }),
      ).toHaveCount(1);
    }

    const refreshResPromise = page.waitForResponse(
      (r) => r.url().includes('/api/today') && r.request().method() === 'GET' && r.status() === 200,
    );
    await page.getByTestId('today-refresh-button').click();
    await refreshResPromise;
    await expect(page.getByTestId('today-view')).toHaveAttribute('data-snapshot-date', activeCairoToday);
    expect(runtimeErrors, `Runtime/hydration errors detected: ${runtimeErrors.join('; ')}`).toEqual([]);
  } finally {
    await cleanupSeed(seed);
  }
});

test('R01: Cairo midnight rollover suppresses stale next-hearing claim, handles failed refresh, and recovers on retry @timezone', async ({
  page,
}, testInfo) => {
  const seed = await createSeedOwner(`t09-diwan-r01-mid-${randomUUID().slice(0, 6)}`);
  const fixedDate = '2026-12-19';
  const { hearing, matter, proc } = await seedSingleScheduledHearing(seed, '00:01', fixedDate);
  const baseUrl = testInfo.project.use.baseURL!;
  const timezoneId = testInfo.project.use.timezoneId ?? 'Africa/Cairo';
  const actor = {
    id: seed.owner.id,
    role: 'OWNER' as const,
    name: seed.owner.name,
    email: seed.owner.email,
    sessionId: `sess-${seed.owner.id}`,
    twoFactorVerified: true,
  };

  let activeHandler: ((route: Route) => Promise<void>) | null = null;
  const clearRoute = async () => {
    if (activeHandler) {
      await page.unroute((url) => url.origin === new URL(baseUrl).origin && url.pathname === '/api/today', activeHandler).catch(() => undefined);
      activeHandler = null;
    }
  };
  const matcher = (url: URL) => url.origin === new URL(baseUrl).origin && url.pathname === '/api/today';

  try {
    await signInWithTotp(page, seed.owner);
    await loadControlledTodayPage(page, {
      baseUrl,
      actor,
      beforeUtcMs: Date.parse('2026-12-19T21:59:20.000Z'),
      expectedBeforeDate: fixedDate,
      expectedTimezoneId: timezoneId,
    });

    await expect(page.getByTestId(`agenda-item-hearing-${hearing.id}`)).toHaveCount(1);
    await expect(page.getByText('الجلسة القادمة')).toHaveCount(0);

    // 1. Delayed refresh across Cairo midnight (23:59:20 + 66s -> 2026-12-20 00:00:26): stale UI appears immediately while refresh is held
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    let delayedCalls = 0;
    activeHandler = async (route: Route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      delayedCalls += 1;
      await barrier;
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'unavailable' }) });
    };
    await page.route(matcher, activeHandler);

    const fail503Wait = page.waitForResponse((r) => isExactSameOriginTodayGet(r.url(), r.request().method(), baseUrl));
    await page.clock.setFixedTime(Date.parse('2026-12-19T22:00:26.000Z'));
    await page.evaluate(() => {
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
    });

    const staleBanner = page.getByTestId('today-stale-date-banner');
    await expect(staleBanner).toBeVisible();
    await expect(page.getByText('الجلسة القادمة')).toHaveCount(0);

    // 2. Release 503 and verify settled stale state + headings + links
    releaseBarrier();
    const res503 = await fail503Wait;
    await res503.finished().catch(() => undefined);
    expect(res503.status()).toBe(503);
    expect(delayedCalls).toBe(1);
    await clearRoute();

    const hearingsSection = page.getByTestId('today-hearings-section');
    await hearingsSection.scrollIntoViewIfNeeded();
    await expect(page.getByTestId('today-hearings-stale-badge')).toBeVisible();
    await expect(hearingsSection.locator('h2')).not.toContainText('جلسات اليوم');
    await expect(hearingsSection.locator(`a[href="/hearings/${hearing.id}/result"]`).first()).toBeVisible();
    await expect(hearingsSection.locator(`a[href="/matters/${matter.id}"]`).first()).toBeVisible();
    await expect(page.getByText('الجلسة القادمة')).toHaveCount(0);

    // 3. Stale HTTP 200 (still returning 2026-12-19 payload): stays stale, zero الجلسة القادمة, no request loop
    let stale200Calls = 0;
    const stalePayload = await getTodayOverview(actor, {
      now: new Date('2026-12-19T21:59:20.000Z'),
    });
    activeHandler = async (route: Route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      stale200Calls += 1;
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: stalePayload }) });
    };
    await page.route(matcher, activeHandler);
    const stale200Wait = page.waitForResponse((r) => isExactSameOriginTodayGet(r.url(), r.request().method(), baseUrl));
    await staleBanner.getByRole('button', { name: 'تحديث لليوم الحالي' }).click();
    const stale200Res = await stale200Wait;
    await stale200Res.finished();
    expect(stale200Res.status()).toBe(200);
    await expect(staleBanner).toBeVisible();
    await expect(page.getByText('الجلسة القادمة')).toHaveCount(0);
    expect(stale200Calls).toBe(1);
    await clearRoute();

    // 4. Stale empty state: yesterday's empty snapshot does NOT say today is clear
    const staleEmptyBody = { success: true, data: JSON.parse(JSON.stringify(stalePayload)) };
    emptyTodayPayload(staleEmptyBody);
    activeHandler = async (route: Route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(staleEmptyBody) });
    };
    await page.route(matcher, activeHandler);
    const staleEmptyWait = page.waitForResponse((r) => isExactSameOriginTodayGet(r.url(), r.request().method(), baseUrl));
    await staleBanner.getByRole('button', { name: 'تحديث لليوم الحالي' }).click();
    await (await staleEmptyWait).finished();
    await expect(page.getByTestId('agenda-empty-state')).toBeVisible();
    await expect(page.getByTestId('agenda-empty-state')).not.toContainText('لا توجد جلسات أو مواعيد أو مهام مستحقة اليوم');
    await expect(staleBanner).toBeVisible();
    await clearRoute();

    // 5. Resumed tab across month/year boundary (-> 2027-01-01) with concurrent focus/visibility/pageshow
    const nextYearJan1 = '2027-01-01';
    let boundaryCalls = 0;
    activeHandler = async (route: Route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      boundaryCalls += 1;
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'offline' }) });
    };
    await page.route(matcher, activeHandler);

    const boundaryWait = page.waitForResponse((r) => isExactSameOriginTodayGet(r.url(), r.request().method(), baseUrl));
    await page.clock.setFixedTime(cairoLocalToUtcMsStrict(nextYearJan1, '09:00:00'));
    await page.evaluate(() => {
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    });
    await (await boundaryWait).finished().catch(() => undefined);
    expect(boundaryCalls).toBe(1);
    await clearRoute();

    const cal = page.getByTestId('diwan-month-navigator');
    await expect(cal.locator(`a[href="/agenda?view=day&anchorDate=${fixedDate}"][aria-current="date"]`)).toHaveCount(0);
    await cal.getByRole('button', { name: 'النهارده' }).click();
    const janLink = cal.locator(`a[href="/agenda?view=day&anchorDate=${nextYearJan1}"]`);
    await expect(janLink).toHaveAttribute('aria-current', 'date');
    await expect(cal.locator('h2')).toContainText('يناير');

    // 6. Late out-of-order old response vs atomic retry with distinct new-day hearing ID
    const nextYearJan2 = '2027-01-02';
    const newDayHearingId = randomUUID();
    let releaseLateOld!: () => void;
    const lateOldBarrier = new Promise<void>((resolve) => {
      releaseLateOld = resolve;
    });
    let firstReqStarted!: () => void;
    const firstReqSeen = new Promise<void>((resolve) => {
      firstReqStarted = resolve;
    });
    let lateOldOutcome: 'fulfilled' | 'aborted-or-closed' | null = null;
    let lateOldSettlePromise: Promise<void> | null = null;
    let callIdx = 0;
    activeHandler = async (route: Route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      callIdx += 1;
      const myIdx = callIdx;
      const body = { success: true, data: JSON.parse(JSON.stringify(stalePayload)) };

      if (myIdx === 1) {
        firstReqStarted();
        await lateOldBarrier;
        lateOldSettlePromise = route
          .fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) })
          .then(() => {
            lateOldOutcome = 'fulfilled';
          })
          .catch((err: unknown) => {
            const msg = err instanceof Error ? err.message : String(err);
            if (/Route is already handled|Target page, context or browser has been closed|Request was aborted/i.test(msg)) {
              lateOldOutcome = 'aborted-or-closed';
              return;
            }
            throw err;
          });
        await lateOldSettlePromise;
        return;
      }

      body.data.cairoToday = nextYearJan2;
      body.data.cairoTodayFormatted = nextYearJan2;
      body.data.agenda.cairoToday = nextYearJan2;
      body.data.agenda.anchorDate = nextYearJan2;
      const newHearingItem = {
        itemType: 'HEARING',
        id: newDayHearingId,
        matterId: matter.id,
        matterFileCode: matter.fileCode,
        matterTitle: matter.title,
        clientNames: [],
        paperLocationName: null,
        proceedingId: proc.id,
        proceedingLabel: '2027/1',
        courtId: proc.courtId,
        courtName: 'محكمة العام الجديد',
        circuit: null,
        hearingDate: nextYearJan2,
        hearingTime: '11:30',
        timeLabel: '11:30',
        courtHall: null,
        purpose: 'جلسة العام الجديد',
        rollNumber: null,
        status: 'SCHEDULED',
        isOverdue: false,
        version: 1,
      };
      body.data.agenda.hearings = [newHearingItem];
      body.data.agenda.timedHearings = [newHearingItem];
      body.data.agenda.untimedHearings = [];
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    };
    await page.route(matcher, activeHandler);

    await staleBanner.getByRole('button', { name: 'تحديث لليوم الحالي' }).click();
    await firstReqSeen;

    const fastRetryWait = page.waitForResponse(
      (r) => isExactSameOriginTodayGet(r.url(), r.request().method(), baseUrl) && r.status() === 200,
    );
    await page.clock.setFixedTime(cairoLocalToUtcMsStrict(nextYearJan2, '09:00:00'));
    await page.evaluate(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await (await fastRetryWait).finished();

    await expect(staleBanner).toHaveCount(0);
    await expect(page.getByTestId(`agenda-item-hearing-${newDayHearingId}`)).toHaveCount(1);
    await expect(page.getByTestId(`agenda-item-hearing-${hearing.id}`)).toHaveCount(0);
    await expect(page.locator('h1')).toContainText('أجندة اليوم');

    releaseLateOld();
    await expect.poll(() => lateOldOutcome).not.toBeNull();
    if (lateOldSettlePromise) {
      await lateOldSettlePromise;
    }
    await nextPaint(page);
    await expect(staleBanner).toHaveCount(0);
    await expect(page.getByTestId(`agenda-item-hearing-${newDayHearingId}`)).toHaveCount(1);
    await expect(page.getByTestId(`agenda-item-hearing-${hearing.id}`)).toHaveCount(0);
    await clearRoute();
  } finally {
    await clearRoute();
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
    await page.clock.install({ time: cairoLocalToUtcMsStrict(cairoToday, '09:00:00') });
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
    const firstWeekday = nav.locator('.grid > div').first();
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
    await page.clock.install({ time: cairoLocalToUtcMsStrict(cairoToday, '09:00:00') });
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

test('R03/V05: Narrow 320px, 390px, 768px, and 1440px at 100% and 200% text keep badges, actions, weekday headers, and calendar reachable @responsive', async ({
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
    await page.clock.install({ time: cairoLocalToUtcMsStrict(cairoToday, '09:00:00') });

    const viewports = [
      { width: 390, height: 844 },
      { width: 320, height: 800 },
      { width: 768, height: 1024 },
      { width: 1440, height: 1040 },
    ];

    for (const vp of viewports) {
      await page.setViewportSize(vp);
      await page.goto('/today');
      await expectShellReady(page);

      for (const scale of ['100%', '200%'] as const) {
        await page.addStyleTag({
          content: `html { font-size: ${scale === '200%' ? '32px' : '16px'} !important; }`,
        });
        await page.evaluate(() => document.fonts.ready);
        await nextPaint(page);

        const reviewSection = page.getByTestId('today-deadlines-review-section');
        await reviewSection.scrollIntoViewIfNeeded();
        const badgeBounds = await reviewSection.evaluate((sec) => {
          const secRect = sec.getBoundingClientRect();
          const badge = Array.from(sec.querySelectorAll('span')).find(
            (el) => el.textContent?.trim() === 'يحتاج مراجعة',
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
          expect(ab.left, `${ab.text} clipped left at ${vp.width}/${scale}`).toBeGreaterThanOrEqual(ab.cLeft - 2);
          expect(ab.right, `${ab.text} clipped right at ${vp.width}/${scale}`).toBeLessThanOrEqual(ab.cRight + 2);
        }

        const cal = page.getByTestId('diwan-month-navigator');
        await cal.scrollIntoViewIfNeeded();
        const calAudit = await cal.evaluate((el, rootScale) => {
          const region = el.querySelector('[role="region"][aria-label="أيام الشهر"]') as HTMLElement | null;
          const headers = Array.from(el.querySelectorAll('.grid > div')).slice(0, 7) as HTMLElement[];
          const errors: string[] = [];
          const minFont = rootScale === '200%' ? 28 : 14;

          if (headers.length !== 7) {
            errors.push(`Expected 7 weekday headers, got ${headers.length}`);
          }

          const headerRects: Array<{ label: string; left: number; right: number }> = [];
          for (const h of headers) {
            const label = (h.textContent ?? '').trim();
            const fontSize = Number.parseFloat(getComputedStyle(h).fontSize);
            if (fontSize < minFont - 0.5) {
              errors.push(`Weekday "${label}" fontSize=${fontSize}px < ${minFont}px`);
            }
            if (h.scrollWidth > h.clientWidth + 1) {
              errors.push(`Weekday "${label}" truncated scrollWidth=${h.scrollWidth} > clientWidth=${h.clientWidth}`);
            }
            const range = document.createRange();
            range.selectNodeContents(h);
            const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
            if (rects.length > 0) {
              headerRects.push({
                label,
                left: Math.min(...rects.map((r) => r.left)),
                right: Math.max(...rects.map((r) => r.right)),
              });
            }
          }

          // RTL: index 0 (سبت) is rightmost, index 6 (جمعة) is leftmost
          for (let i = 0; i < headerRects.length - 1; i += 1) {
            const prev = headerRects[i];
            const next = headerRects[i + 1];
            if (prev.left < next.right - 1) {
              errors.push(
                `Weekday overlap "${prev.label}" (left=${prev.left.toFixed(1)}) vs "${next.label}" (right=${next.right.toFixed(1)})`,
              );
            }
          }

          return {
            errors,
            hasTabIndex: region?.getAttribute('tabindex') === '0',
            dayCount: el.querySelectorAll('a[href^="/agenda?view=day&anchorDate="]').length,
          };
        }, scale);

        expect(calAudit.errors, `Calendar audit failed at ${vp.width}px/${scale}: ${calAudit.errors.join('; ')}`).toEqual([]);
        expect(calAudit.hasTabIndex).toBe(true);
        expect(calAudit.dayCount).toBeGreaterThanOrEqual(28);

        // Verify >=44x44 day link target and keyboard/scroll reachability of last day
        const region = cal.locator('[role="region"][aria-label="أيام الشهر"]');
        await region.focus();
        await page.keyboard.press('ArrowLeft');
        await page.keyboard.press('ArrowLeft');
        const lastDayLink = cal.locator('a[href^="/agenda?view=day&anchorDate="]').last();
        await lastDayLink.scrollIntoViewIfNeeded();
        await expectTouchTarget(lastDayLink);
      }
    }

    // Verify last day link actually navigates to /agenda?view=day&anchorDate=...
    const lastDayLink = page.getByTestId('diwan-month-navigator').locator('a[href^="/agenda?view=day&anchorDate="]').last();
    const expectedHref = await lastDayLink.getAttribute('href');
    expect(expectedHref).toMatch(/^\/agenda\?view=day&anchorDate=\d{4}-\d{2}-\d{2}$/);
    await lastDayLink.click();
    await expect(page).toHaveURL(new RegExp(expectedHref!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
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
    await page.clock.install({ time: cairoLocalToUtcMsStrict(cairoToday, '09:00:00') });
    await page.goto('/today');
    await expectShellReady(page);

    const card = page.getByTestId(`agenda-item-hearing-${hearing.id}`);
    await expect(card).toBeVisible();
    await card.getByRole('link', { name: 'فتح الملف' }).click();
    await expect(page).toHaveURL(new RegExp(`/matters/${matter.id}`));
    await expect(page.getByTestId('paper-location-card').getByText(paperLoc.name)).toBeVisible();
    await expect(page.getByTestId('matter-overview-panel').getByText(paperLoc.name)).toBeVisible();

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

test('R01a-1: Stale date context stays visible beside every stale hearing action when scrolled offscreen and settles late out-of-order responses @responsive @timezone', async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  const seed = await createSeedOwner(`t09-r01a1-${randomUUID().slice(0, 6)}`);
  const prisma = getPrismaClient();
  const runId = randomUUID().slice(0, 6);
  const fixedDate = '2026-12-19';
  const fixedDateObj = new Date(`${fixedDate}T00:00:00.000Z`);
  const baseUrl = testInfo.project.use.baseURL!;
  const timezoneId = testInfo.project.use.timezoneId ?? 'Africa/Cairo';
  const actor = {
    id: seed.owner.id,
    role: 'OWNER' as const,
    name: seed.owner.name,
    email: seed.owner.email,
    sessionId: `sess-${seed.owner.id}`,
    twoFactorVerified: true,
  };
  const matcher = (url: URL) => url.origin === new URL(baseUrl).origin && url.pathname === '/api/today';

  let activeHandler: ((route: Route) => Promise<void>) | null = null;
  const clearRoute = async () => {
    if (activeHandler) {
      await page.unroute(matcher, activeHandler).catch(() => undefined);
      activeHandler = null;
    }
  };

  try {
    const court = await prisma.court.create({
      data: { name: `محكمة R01a1 ${runId}`, createdById: seed.owner.id, updatedById: seed.owner.id },
    });
    seed.courtIds.push(court.id);

    const matter = await prisma.matter.create({
      data: {
        fileCode: `LO-2026-${runId}-R1A-MIXED`,
        title: `ملف دعوى التعويض المدني الممتد ${runId} — REF-2026/EGY-9041 طعن مستعجل`,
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
        numberText: '0219',
        yearLabel: '2026',
        registerType: 'مدني كلي',
        status: 'ACTIVE',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    const h0001 = await prisma.hearing.create({
      data: {
        proceedingId: proc.id,
        hearingDate: fixedDateObj,
        hearingTime: '00:01',
        status: 'SCHEDULED',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    const h1130 = await prisma.hearing.create({
      data: {
        proceedingId: proc.id,
        hearingDate: fixedDateObj,
        hearingTime: '11:30',
        status: 'SCHEDULED',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    const hUntimed = await prisma.hearing.create({
      data: {
        proceedingId: proc.id,
        hearingDate: fixedDateObj,
        hearingTime: null,
        purpose: `جلسة مرافعة مطولة لمتابعة المستندات REF-${runId}/2026-CAIRO بدون ميعاد محدد`,
        status: 'SCHEDULED',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    const task = await prisma.task.create({
      data: {
        matterId: matter.id,
        title: `مهمة قديمة ${runId}`,
        dueDate: fixedDateObj,
        priority: 'HIGH',
        status: 'OPEN',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    const deadline = await prisma.deadline.create({
      data: {
        matterId: matter.id,
        title: `ميعاد قديم ${runId}`,
        dueDate: fixedDateObj,
        status: 'CONFIRMED',
        source: `إعلان قديم ${runId}`,
        basisNotes: `سند قديم ${runId}`,
        confirmedById: seed.owner.id,
        confirmedByName: seed.owner.name,
        confirmedAt: new Date(),
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    await signInWithTotp(page, seed.owner);

    const viewports = [
      { width: 320, height: 800 },
      { width: 375, height: 667 },
      { width: 390, height: 844 },
      { width: 568, height: 320 },
      { width: 768, height: 1024 },
      { width: 1440, height: 1040 },
    ];

    const measureActionAndStaleContext = async (
      cardSelector: string,
      actionSelector: string,
      actionText: string,
      requireBannerOffscreenIfScrollable: boolean,
    ) => {
      const result = await page.evaluate(
        ({ cardSel, actSel, actText, checkBanner }) => {
          const cardEl = document.querySelector(cardSel) as HTMLElement | null;
          if (!cardEl) return { ok: false, reason: `missing card ${cardSel}` };
          const action = (Array.from(cardEl.querySelectorAll(actSel)) as HTMLElement[]).find((el) =>
            (el.textContent ?? '').includes(actText),
          ) ?? null;
          if (!action) return { ok: false, reason: `missing action ${actSel} (${actText})` };

          const header = document.querySelector('[data-testid="app-header"]');
          const nav = document.querySelector('[data-testid="mobile-bottom-nav"]');
          const headerPos = header?.parentElement ? getComputedStyle(header.parentElement).position : 'static';
          const headerBottom =
            header && (headerPos === 'fixed' || headerPos === 'sticky') ? header.getBoundingClientRect().bottom : 0;
          const navStyle = nav ? getComputedStyle(nav) : null;
          const footTop =
            nav && navStyle && navStyle.display !== 'none' && navStyle.position === 'fixed'
              ? nav.getBoundingClientRect().top
              : window.innerHeight;

          if (checkBanner) {
            const banner = document.querySelector('[data-testid="today-stale-date-banner"]');
            if (banner) {
              const br = banner.getBoundingClientRect();
              const canScrollOffscreen =
                document.documentElement.scrollHeight - window.innerHeight >= br.bottom + window.scrollY - headerBottom;
              if (window.innerHeight <= 900 && canScrollOffscreen && br.bottom > headerBottom + 2) {
                return {
                  ok: false,
                  reason: `top banner stayed onscreen when scrollable (br.bottom=${br.bottom.toFixed(1)}, headerBottom=${headerBottom.toFixed(1)})`,
                };
              }
            }
          }

          const describedBy = action.getAttribute('aria-describedby');
          if (!describedBy) {
            return { ok: false, reason: `action missing aria-describedby (${actSel})` };
          }
          const staleEl = document.getElementById(describedBy);
          if (!staleEl) {
            return { ok: false, reason: `missing aria-describedby target #${describedBy}` };
          }

          const staleText = (staleEl.textContent ?? '').replace(/\s+/g, ' ').trim();
          if (!staleText.includes('١٩ ديسمبر ٢٠٢٦') || !staleText.includes('ليست أجندة اليوم')) {
            return { ok: false, reason: `stale text missing date/warning: "${staleText}"` };
          }

          const walker = document.createTreeWalker(staleEl, NodeFilter.SHOW_TEXT);
          const warningRects: DOMRect[] = [];
          let n: Node | null;
          while ((n = walker.nextNode())) {
            if ((n.textContent ?? '').trim().length > 0) {
              const range = document.createRange();
              range.selectNodeContents(n);
              warningRects.push(...Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0));
            }
          }
          if (warningRects.length === 0) {
            return { ok: false, reason: 'no non-empty text rects in staleEl' };
          }

          const wTop = Math.min(...warningRects.map((r) => r.top));
          const wBottom = Math.max(...warningRects.map((r) => r.bottom));
          const wLeft = Math.min(...warningRects.map((r) => r.left));
          const wRight = Math.max(...warningRects.map((r) => r.right));

          // Check clipping ancestors
          let cur: HTMLElement | null = staleEl.parentElement;
          while (cur && cur !== document.body) {
            const cs = getComputedStyle(cur);
            if (cs.overflow !== 'visible' || cs.overflowY !== 'visible' || cs.overflowX !== 'visible') {
              const cr = cur.getBoundingClientRect();
              if (wTop < cr.top - 1 || wBottom > cr.bottom + 1 || wLeft < cr.left - 1 || wRight > cr.right + 1) {
                return {
                  ok: false,
                  reason: `clipped by ancestor ${cur.tagName}.${cur.className} (w=[${wTop.toFixed(1)},${wBottom.toFixed(1)}] c=[${cr.top.toFixed(1)},${cr.bottom.toFixed(1)}])`,
                };
              }
            }
            cur = cur.parentElement;
          }

          const aRect = action.getBoundingClientRect();
          const cx = aRect.left + aRect.width / 2;
          const cy = aRect.top + aRect.height / 2;
          const hit = document.elementFromPoint(cx, cy);
          const hitOk = hit === action || (hit !== null && action.contains(hit));

          const warningVisible =
            wTop >= headerBottom - 1 &&
            wBottom <= footTop + 1 &&
            wLeft >= -1 &&
            wRight <= window.innerWidth + 1;
          const actionVisible =
            aRect.top >= headerBottom - 1 &&
            aRect.bottom <= footTop + 1 &&
            aRect.left >= -1 &&
            aRect.right <= window.innerWidth + 1;

          return {
            ok: warningVisible && actionVisible && hitOk,
            reason: `warningVisible=${warningVisible} (w=[${wTop.toFixed(1)},${wBottom.toFixed(1)}] hdr=${headerBottom.toFixed(1)} foot=${footTop.toFixed(1)}) actionVisible=${actionVisible} (a=[${aRect.top.toFixed(1)},${aRect.bottom.toFixed(1)}]) hitOk=${hitOk}`,
          };
        },
        { cardSel: cardSelector, actSel: actionSelector, actText: actionText, checkBanner: requireBannerOffscreenIfScrollable },
      );
      return result;
    };

    for (const vp of viewports) {
      await page.setViewportSize(vp);
      await loadControlledTodayPage(page, {
        baseUrl,
        actor,
        beforeUtcMs: cairoLocalToUtcMsStrict(fixedDate, '09:00:00'),
        expectedBeforeDate: fixedDate,
        expectedTimezoneId: timezoneId,
      });

      for (const scale of ['100%', '200%'] as const) {
        await page.addStyleTag({
          content: `html { font-size: ${scale === '200%' ? '32px' : '16px'} !important; }`,
        });
        await page.evaluate(() => document.fonts.ready);
        await nextPaint(page);

        // Start already scrolled down to the untimed row BEFORE Cairo day advances
        const untimedCard = page.getByTestId(`agenda-item-hearing-${hUntimed.id}`);
        await untimedCard.evaluate((el) => el.scrollIntoView({ block: 'center' }));
        await nextPaint(page);

        // Hold refresh and return 503 when advancing Cairo day to 2027-01-01
        let releaseHold!: () => void;
        const holdBarrier = new Promise<void>((resolve) => {
          releaseHold = resolve;
        });
        activeHandler = async (route: Route) => {
          if (route.request().method() !== 'GET') return route.fallback();
          await holdBarrier;
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'unavailable' }),
          });
        };
        await page.route(matcher, activeHandler);

        const failWait = page.waitForResponse((r) =>
          isExactSameOriginTodayGet(r.url(), r.request().method(), baseUrl),
        );
        await page.clock.setFixedTime(cairoLocalToUtcMsStrict('2027-01-01', '09:00:00'));
        await page.evaluate(() => {
          window.dispatchEvent(new Event('focus'));
          document.dispatchEvent(new Event('visibilitychange'));
        });
        await expect(page.getByTestId('today-stale-date-banner')).toBeVisible();
        releaseHold();
        await (await failWait).finished().catch(() => undefined);
        await clearRoute();

        // Check BOTH timed (h1130) and untimed (hUntimed) rows and BOTH actions (result & matter)
        // with ZERO pre-positioning of warning and ZERO corrective window.scrollBy
        for (const targetHearingId of [h1130.id, hUntimed.id]) {
          const cardSel = `[data-testid="agenda-item-hearing-${targetHearingId}"]`;
          const actionSpecs = [
            { sel: `a[href="/hearings/${targetHearingId}/result"]`, text: 'تسجيل النتيجة' },
            { sel: `a[href="/matters/${matter.id}"]`, text: 'فتح الملف' },
          ];

          for (const spec of actionSpecs) {
            const actionLoc = page.locator(cardSel).locator(spec.sel, { hasText: spec.text }).first();

            // 1. Centered action (scrollIntoView({ block: 'center' }))
            await actionLoc.evaluate((el) => el.scrollIntoView({ block: 'center' }));
            await nextPaint(page);
            const centeredAudit = await measureActionAndStaleContext(
              cardSel,
              spec.sel,
              spec.text,
              targetHearingId === hUntimed.id,
            );
            expect(
              centeredAudit.ok,
              `Centered failed at ${vp.width}x${vp.height} (${scale}) ${cardSel} ${spec.text}: ${centeredAudit.reason}`,
            ).toBe(true);

            // 2. Independent keyboard Tab path (and Shift+Tab back)
            await actionLoc.focus();
            await page.keyboard.press('Tab');
            await page.keyboard.press('Shift+Tab');
            await nextPaint(page);
            const isFocused = await actionLoc.evaluate((el) => document.activeElement === el);
            expect(isFocused, `Shift+Tab focus return failed for ${spec.text}`).toBe(true);
            const tabAudit = await measureActionAndStaleContext(cardSel, spec.sel, spec.text, false);
            expect(
              tabAudit.ok,
              `Keyboard Tab failed at ${vp.width}x${vp.height} (${scale}) ${cardSel} ${spec.text}: ${tabAudit.reason}`,
            ).toBe(true);

            // 3. Independent scroll/touch positioning
            await actionLoc.evaluate((el) => el.scrollIntoView({ block: 'nearest' }));
            await nextPaint(page);
            const scrollAudit = await measureActionAndStaleContext(cardSel, spec.sel, spec.text, false);
            expect(
              scrollAudit.ok,
              `Scroll/nearest failed at ${vp.width}x${vp.height} (${scale}) ${cardSel} ${spec.text}: ${scrollAudit.reason}`,
            ).toBe(true);
          }
        }

        // Verify task and deadline cards also show stale context
        const taskCard = page.getByTestId(`agenda-item-task-${task.id}`);
        await expect(taskCard).toContainText('١٩ ديسمبر ٢٠٢٦');
        const deadlineCard = page.getByTestId(`agenda-item-deadline-${deadline.id}`);
        await expect(deadlineCard).toContainText('١٩ ديسمبر ٢٠٢٦');

        if (scale === '100%') {
          await loadControlledTodayPage(page, {
            baseUrl,
            actor,
            beforeUtcMs: cairoLocalToUtcMsStrict(fixedDate, '09:00:00'),
            expectedBeforeDate: fixedDate,
            expectedTimezoneId: timezoneId,
          });
        }
      }
    }

    // Verify stale 200, delayed/superseded (2027-01-01 vs 2027-01-02), recovery clearing stale labels, and real navigation
    await page.setViewportSize({ width: 1440, height: 1040 });
    await loadControlledTodayPage(page, {
      baseUrl,
      actor,
      beforeUtcMs: cairoLocalToUtcMsStrict(fixedDate, '09:00:00'),
      expectedBeforeDate: fixedDate,
      expectedTimezoneId: timezoneId,
    });

    // Advance to 2027-01-01 with stale 200
    const stale20261219 = await getTodayOverview(actor, { now: new Date(cairoLocalToUtcMsStrict(fixedDate, '09:00:00')) });
    activeHandler = async (route: Route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: stale20261219 }) });
    };
    await page.route(matcher, activeHandler);
    const staleWait = page.waitForResponse((r) => isExactSameOriginTodayGet(r.url(), r.request().method(), baseUrl));
    await page.clock.setFixedTime(cairoLocalToUtcMsStrict('2027-01-01', '09:00:00'));
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await (await staleWait).finished();
    await expect(page.getByTestId('today-stale-date-banner')).toBeVisible();
    await clearRoute();

    // Actual navigation AFTER measurement to /hearings/<id>/result and /matters/<id>
    await page.getByTestId(`agenda-item-hearing-${h0001.id}`).locator(`a[href="/hearings/${h0001.id}/result"]`).click();
    await expect(page).toHaveURL(new RegExp(`/hearings/${h0001.id}/result`));
    await page.goBack();
    await expect(page).toHaveURL(/\/today$/);
    await loadControlledTodayPage(page, {
      baseUrl,
      actor,
      beforeUtcMs: cairoLocalToUtcMsStrict(fixedDate, '09:00:00'),
      expectedBeforeDate: fixedDate,
      expectedTimezoneId: timezoneId,
    });
    await page
      .getByTestId(`agenda-item-hearing-${h0001.id}`)
      .locator(`a[href="/matters/${matter.id}"]`, { hasText: 'فتح الملف' })
      .click();
    await expect(page).toHaveURL(new RegExp(`/matters/${matter.id}`));

    // Superseded response (2027-01-01 held vs 2027-01-02) & recovery clears stale labels
    await loadControlledTodayPage(page, {
      baseUrl,
      actor,
      beforeUtcMs: cairoLocalToUtcMsStrict(fixedDate, '09:00:00'),
      expectedBeforeDate: fixedDate,
      expectedTimezoneId: timezoneId,
    });
    const jan1Data = await getTodayOverview(actor, { now: new Date(cairoLocalToUtcMsStrict('2027-01-01', '09:00:00')) });
    const jan2Data = await getTodayOverview(actor, { now: new Date(cairoLocalToUtcMsStrict('2027-01-02', '09:00:00')) });
    let releaseJan1!: () => void;
    const jan1Barrier = new Promise<void>((resolve) => {
      releaseJan1 = resolve;
    });
    let jan1Started!: () => void;
    const jan1Seen = new Promise<void>((resolve) => {
      jan1Started = resolve;
    });
    let reqIdx = 0;
    activeHandler = async (route: Route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      reqIdx += 1;
      if (reqIdx === 1) {
        jan1Started();
        await jan1Barrier;
        await route
          .fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: jan1Data }) })
          .catch(() => undefined);
        return;
      }
      await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: jan2Data }) });
    };
    await page.route(matcher, activeHandler);
    await page.clock.setFixedTime(cairoLocalToUtcMsStrict('2027-01-01', '09:00:00'));
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await jan1Seen;

    const jan2Wait = page.waitForResponse((r) => isExactSameOriginTodayGet(r.url(), r.request().method(), baseUrl));
    await page.clock.setFixedTime(cairoLocalToUtcMsStrict('2027-01-02', '09:00:00'));
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await (await jan2Wait).finished();
    releaseJan1();
    await nextPaint(page);

    await expect(page.getByTestId('today-stale-date-banner')).toHaveCount(0);
    await expect(page.getByTestId('today-view')).toHaveAttribute('data-snapshot-date', '2027-01-02');
    await expect(page.getByTestId('today-hearings-stale-badge')).toHaveCount(0);
    await clearRoute();
  } finally {
    await clearRoute();
    await cleanupControlledSeedWithFreshPool({
      ownerId: seed.owner.id,
      matterIds: seed.matterIds,
      partyIds: seed.partyIds,
      courtIds: seed.courtIds,
      paperLocationIds: seed.paperLocationIds,
    });
    await deleteT04Owner(seed.owner.id).catch(() => undefined);
  }
});


test('R03a-1: Calendar Today button reveals Friday 2027-01-01 from both scroll extremes and wraps footer actions cleanly at 320px/200% @responsive', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const seed = await createSeedOwner(`t09-r03a1-${randomUUID().slice(0, 6)}`);

  try {
    await signInWithTotp(page, seed.owner);
    const viewports = [
      { width: 320, height: 800 },
      { width: 375, height: 667 },
      { width: 390, height: 844 },
      { width: 768, height: 1024 },
      { width: 1440, height: 1040 },
    ];

    for (const vp of viewports) {
      await page.setViewportSize(vp);
      await page.clock.install({ time: Date.parse('2027-01-01T07:00:00.000Z') });
      await page.goto('/today');
      await expectShellReady(page);

      for (const scale of ['100%', '200%'] as const) {
        await page.addStyleTag({
          content: `html { font-size: ${scale === '200%' ? '32px' : '16px'} !important; }`,
        });
        await page.evaluate(() => document.fonts.ready);
        await nextPaint(page);

        const cal = page.getByTestId('diwan-month-navigator');
        const region = cal.locator('[role="region"][aria-label="أيام الشهر"]');

        // Switch to another month, scroll horizontally to left extreme, then click النهارده
        await cal.getByRole('button', { name: /الشهر السابق/ }).click();
        await region.evaluate((el) => {
          el.scrollLeft = -el.scrollWidth;
        });
        await cal.getByRole('button', { name: 'النهارده' }).click();
        await nextPaint(page);

        // Repeat while already in January scrolled to either extreme
        for (const extreme of ['left', 'right'] as const) {
          await region.evaluate((el, dir) => {
            el.scrollLeft = dir === 'left' ? -el.scrollWidth : el.scrollWidth;
          }, extreme);
          await cal.getByRole('button', { name: 'النهارده' }).click();
          await nextPaint(page);

          // BEFORE any vertical scroll or auto-scrolling Playwright action, measure [aria-current="date"] cell & <bdi> text rect vs region edges
          const horizontalAudit = await cal.evaluate((calEl) => {
            const reg = calEl.querySelector('[role="region"][aria-label="أيام الشهر"]') as HTMLElement | null;
            const currentLinks = Array.from(calEl.querySelectorAll('a[aria-current="date"]')) as HTMLAnchorElement[];
            if (!reg || currentLinks.length !== 1) {
              return { ok: false, reason: `expected 1 aria-current="date" link, found ${currentLinks.length}` };
            }
            const link = currentLinks[0];
            const href = link.getAttribute('href') ?? '';
            const regRect = reg.getBoundingClientRect();
            const cellRect = link.getBoundingClientRect();

            const bdi = link.querySelector('bdi') ?? link;
            const range = document.createRange();
            range.selectNodeContents(bdi);
            const bdiRects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
            if (bdiRects.length === 0) {
              return { ok: false, reason: 'missing bdi text rect' };
            }
            const textLeft = Math.min(...bdiRects.map((r) => r.left));
            const textRight = Math.max(...bdiRects.map((r) => r.right));

            const cellContained = cellRect.left >= regRect.left - 1 && cellRect.right <= regRect.right + 1;
            const textContained = textLeft >= regRect.left - 1 && textRight <= regRect.right + 1;

            return {
              ok: href === '/agenda?view=day&anchorDate=2027-01-01' && cellContained && textContained,
              reason: `href=${href} cellContained=${cellContained} textContained=${textContained}`,
            };
          });

          expect(
            horizontalAudit.ok,
            `Friday 2027-01-01 horizontal reveal failed at ${vp.width}x${vp.height} (${scale}, extreme=${extreme}): ${horizontalAudit.reason}`,
          ).toBe(true);

          // Adjust ONLY vertical window scroll (leaving horizontal region.scrollLeft untouched) so hit-testing works on tall 200% layouts
          await cal.evaluate((calEl) => {
            const link = calEl.querySelector('a[aria-current="date"]') as HTMLElement | null;
            if (!link) return;
            const cellRect = link.getBoundingClientRect();
            if (cellRect.top < 80 || cellRect.bottom > window.innerHeight - 80) {
              window.scrollBy(0, cellRect.top - window.innerHeight / 2);
            }
          });
          await nextPaint(page);

          const hitAudit = await cal.evaluate((calEl) => {
            const link = calEl.querySelector('a[aria-current="date"]') as HTMLElement | null;
            if (!link) return { hitOk: false, reason: 'missing aria-current="date"' };
            const cellRect = link.getBoundingClientRect();
            const cx = cellRect.left + cellRect.width / 2;
            const cy = cellRect.top + cellRect.height / 2;
            const hit = document.elementFromPoint(cx, cy);
            const hitOk = hit === link || (hit !== null && link.contains(hit));
            return { hitOk, reason: `hitOk=${hitOk}` };
          });

          expect(
            hitAudit.hitOk,
            `Friday 2027-01-01 hit test failed at ${vp.width}x${vp.height} (${scale}, extreme=${extreme}): ${hitAudit.reason}`,
          ).toBe(true);
        }

        if (vp.width === 320 && scale === '200%') {
          const footerAudit = await cal.evaluate((calEl) => {
            const todayBtn = Array.from(calEl.querySelectorAll('button')).find((b) =>
              (b.textContent ?? '').includes('النهارده'),
            );
            const agendaLink = calEl.querySelector('a[href="/agenda"]') as HTMLAnchorElement | null;
            if (!todayBtn || !agendaLink) {
              return { ok: false, reason: 'missing footer controls' };
            }

            const checkContained = (el: HTMLElement) => {
              const bRect = el.getBoundingClientRect();
              const range = document.createRange();
              range.selectNodeContents(el);
              const tRects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
              if (tRects.length === 0) return false;
              const tLeft = Math.min(...tRects.map((r) => r.left));
              const tRight = Math.max(...tRects.map((r) => r.right));
              const tTop = Math.min(...tRects.map((r) => r.top));
              const tBottom = Math.max(...tRects.map((r) => r.bottom));
              return (
                tLeft >= bRect.left - 1 &&
                tRight <= bRect.right + 1 &&
                tTop >= bRect.top - 1 &&
                tBottom <= bRect.bottom + 1 &&
                el.scrollWidth <= el.clientWidth + 1
              );
            };

            const r1 = todayBtn.getBoundingClientRect();
            const r2 = agendaLink.getBoundingClientRect();
            const overlap =
              r1.left < r2.right - 1 &&
              r2.left < r1.right - 1 &&
              r1.top < r2.bottom - 1 &&
              r2.top < r1.bottom - 1;

            return {
              ok: checkContained(todayBtn) && checkContained(agendaLink) && !overlap,
              reason: `todayOk=${checkContained(todayBtn)} agendaOk=${checkContained(agendaLink)} overlap=${overlap}`,
            };
          });
          expect(footerAudit.ok, `Footer wrapping audit failed at 320x800 @ 200%: ${footerAudit.reason}`).toBe(true);
        }
      }
    }

    // Activate Friday 2027-01-01 day link and الأجندة الكاملة independently
    await page.setViewportSize({ width: 320, height: 800 });
    await page.getByTestId('diwan-month-navigator').locator('a[aria-current="date"]').click();
    await expect(page).toHaveURL(/\/agenda\?view=day&anchorDate=2027-01-01/);
  } finally {
    await cleanupSeed(seed);
  }
});

test('R01b-1: Fixed-day eligibility and explicit-UTC DST and year-end rollovers @timezone @dst', async ({
  browser,
}, testInfo) => {
  test.setTimeout(240_000);
  const seed = await createSeedOwner(`t09-r01b1-${randomUUID().slice(0, 6)}`);
  const prisma = getPrismaClient();
  const runId = randomUUID().slice(0, 6);
  const fixedDate = '2026-12-19';
  const fixedDateObj = new Date(`${fixedDate}T00:00:00.000Z`);
  const baseUrl = testInfo.project.use.baseURL!;
  const timezoneId = testInfo.project.use.timezoneId ?? 'Africa/Cairo';
  const actor = {
    id: seed.owner.id,
    role: 'OWNER' as const,
    name: seed.owner.name,
    email: seed.owner.email,
    sessionId: `sess-${seed.owner.id}`,
    twoFactorVerified: true,
  };

  try {
    const court = await prisma.court.create({
      data: { name: `محكمة R01b1 ${runId}`, createdById: seed.owner.id, updatedById: seed.owner.id },
    });
    seed.courtIds.push(court.id);

    const matter = await prisma.matter.create({
      data: {
        fileCode: `LO-2026-${runId}-R1B`,
        title: `ملف التوقيت الثابت ${runId}`,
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
        numberText: '0319',
        yearLabel: '2026',
        registerType: 'مدني',
        status: 'ACTIVE',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    const hA = await prisma.hearing.create({
      data: {
        proceedingId: proc.id,
        hearingDate: fixedDateObj,
        hearingTime: '00:01',
        status: 'SCHEDULED',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    const hB = await prisma.hearing.create({
      data: {
        proceedingId: proc.id,
        hearingDate: fixedDateObj,
        hearingTime: '11:30',
        status: 'SCHEDULED',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    await prisma.hearing.create({
      data: {
        proceedingId: proc.id,
        hearingDate: fixedDateObj,
        hearingTime: null,
        status: 'SCHEDULED',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    await prisma.hearing.create({
      data: {
        proceedingId: proc.id,
        hearingDate: fixedDateObj,
        hearingTime: '10:00',
        status: 'COMPLETED',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    const authCtx = await browser.newContext({ locale: 'ar-EG', timezoneId });
    const authPage = await authCtx.newPage();
    await signInWithTotp(authPage, seed.owner);
    const storageState = await authCtx.storageState();
    await authCtx.close();

    // Exercise both SSR paths even when the real server date equals a historical fixture.
    const hostDay = getCairoTodayDateString();
    for (const date of [hostDay, formatCairoOffsetYmd(1, new Date(hostDay + 'T12:00:00Z'))]) {
      const context = await browser.newContext({ storageState, locale: 'ar-EG', timezoneId });
      try {
        const probe = await context.newPage();
        const beforeUtcMs = cairoLocalToUtcMsStrict(date, '10:30:12') + 345;
        await loadControlledTodayPage(probe, {
          baseUrl, actor, beforeUtcMs, expectedBeforeDate: date, expectedTimezoneId: timezoneId,
        });
        await expect(probe.getByTestId('today-view')).toHaveAttribute(
          'data-snapshot-generated-at', new Date(beforeUtcMs).toISOString(),
        );
      } finally {
        await context.close();
      }
    }

    // 1. Fixed day 2026-12-19 eligibility matrix (A=00:01, B=11:30, C=untimed, COMPLETED=10:00)
    const eligibilitySteps: Array<{ hhmmss: string; expectedId: string | null }> = [
      { hhmmss: '00:00:00', expectedId: hA.id },
      { hhmmss: '00:01:00', expectedId: hA.id },
      { hhmmss: '00:02:00', expectedId: hB.id },
      { hhmmss: '09:00:00', expectedId: hB.id },
      { hhmmss: '11:30:00', expectedId: hB.id },
      { hhmmss: '11:31:00', expectedId: null },
    ];

    for (const step of eligibilitySteps) {
      const ctx = await browser.newContext({ storageState, locale: 'ar-EG', timezoneId });
      const cPage = await ctx.newPage();
      const runtimeErrors: string[] = [];
      cPage.on('pageerror', (err) => runtimeErrors.push(err.message));
      cPage.on('console', (msg) => {
        if (msg.type() === 'error') runtimeErrors.push(msg.text());
      });

      try {
        await loadControlledTodayPage(cPage, {
          baseUrl,
          actor,
          beforeUtcMs: cairoLocalToUtcMsStrict(fixedDate, step.hhmmss),
          expectedBeforeDate: fixedDate,
          expectedTimezoneId: timezoneId,
        });

        if (step.expectedId) {
          await expect(cPage.getByText('الجلسة القادمة', { exact: true })).toHaveCount(1);
          await expect(
            cPage.getByTestId(`agenda-item-hearing-${step.expectedId}`).getByText('الجلسة القادمة', { exact: true }),
          ).toHaveCount(1);
        } else {
          await expect(cPage.getByText('الجلسة القادمة', { exact: true })).toHaveCount(0);
        }
        expect(runtimeErrors).toEqual([]);
      } finally {
        await ctx.close();
      }
    }

    // Separate 23:59 case: featured at 23:59:00 while SCHEDULED, null once COMPLETED
    const hLate = await prisma.hearing.create({
      data: {
        proceedingId: proc.id,
        hearingDate: fixedDateObj,
        hearingTime: '23:59',
        status: 'SCHEDULED',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    for (const lateCase of [
      { status: 'SCHEDULED' as const, expectFeatured: true },
      { status: 'COMPLETED' as const, expectFeatured: false },
    ]) {
      if (lateCase.status === 'COMPLETED') {
        await prisma.hearing.update({
          where: { id: hLate.id },
          data: { status: 'COMPLETED', updatedById: seed.owner.id },
        });
      }
      const ctx = await browser.newContext({ storageState, locale: 'ar-EG', timezoneId });
      const cPage = await ctx.newPage();
      try {
        await loadControlledTodayPage(cPage, {
          baseUrl,
          actor,
          beforeUtcMs: cairoLocalToUtcMsStrict(fixedDate, '23:59:00'),
          expectedBeforeDate: fixedDate,
          expectedTimezoneId: timezoneId,
        });
        if (lateCase.expectFeatured) {
          await expect(
            cPage.getByTestId(`agenda-item-hearing-${hLate.id}`).getByText('الجلسة القادمة', { exact: true }),
          ).toHaveCount(1);
        } else {
          await expect(cPage.getByText('الجلسة القادمة', { exact: true })).toHaveCount(0);
        }
      } finally {
        await ctx.close();
      }
    }

    // 2. Explicit-UTC DST and year-end transitions (including 1500ms delayed spring gap + settled observer)
    const transitions: Array<{
      label: string;
      beforeIso: string;
      afterIso: string;
      expectedBeforeDate: string;
      expectedAfterDate: string;
      expectedCalls: number;
      navigateDelayMs?: number;
    }> = [
      {
        label: 'normal-midnight-2026-12-19',
        beforeIso: '2026-12-19T21:59:20.000Z',
        afterIso: '2026-12-19T22:00:26.000Z',
        expectedBeforeDate: '2026-12-19',
        expectedAfterDate: '2026-12-20',
        expectedCalls: 1,
      },
      {
        label: 'spring-dst',
        beforeIso: '2027-04-29T21:59:59.000Z',
        afterIso: '2027-04-29T22:00:00.000Z',
        expectedBeforeDate: '2027-04-29',
        expectedAfterDate: '2027-04-30',
        expectedCalls: 1,
        navigateDelayMs: 1500,
      },
      {
        label: 'autumn-dst-repeated-hour',
        beforeIso: '2027-10-28T20:59:20.000Z',
        afterIso: '2027-10-28T21:00:26.000Z',
        expectedBeforeDate: '2027-10-28',
        expectedAfterDate: '2027-10-28',
        expectedCalls: 0,
      },
      {
        label: 'autumn-dst-real-midnight',
        beforeIso: '2027-10-28T21:59:20.000Z',
        afterIso: '2027-10-28T22:00:26.000Z',
        expectedBeforeDate: '2027-10-28',
        expectedAfterDate: '2027-10-29',
        expectedCalls: 1,
      },
      {
        label: 'year-end-2026-2027',
        beforeIso: '2026-12-31T21:59:20.000Z',
        afterIso: '2026-12-31T22:00:26.000Z',
        expectedBeforeDate: '2026-12-31',
        expectedAfterDate: '2027-01-01',
        expectedCalls: 1,
      },
    ];

    for (const tr of transitions) {
      const ctx = await browser.newContext({ storageState, locale: 'ar-EG', timezoneId });
      const tPage = await ctx.newPage();
      let observer: Awaited<ReturnType<typeof installSettledTodayObserver>> | null = null;
      try {
        await loadControlledTodayPage(tPage, {
          baseUrl,
          actor,
          beforeUtcMs: Date.parse(tr.beforeIso),
          expectedBeforeDate: tr.expectedBeforeDate,
          expectedTimezoneId: timezoneId,
          navigateDelayMs: tr.navigateDelayMs,
        });

        observer = await installSettledTodayObserver(tPage, baseUrl, async (route) => {
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'simulated' }),
          });
        });

        await tPage.clock.setFixedTime(Date.parse(tr.afterIso));
        await tPage.evaluate(() => {
          window.dispatchEvent(new Event('focus'));
          document.dispatchEvent(new Event('visibilitychange'));
        });

        await observer.waitForSettledCycle(tr.expectedCalls);

        const cal = tPage.getByTestId('diwan-month-navigator');
        await expect(
          cal.locator(`a[href="/agenda?view=day&anchorDate=${tr.expectedAfterDate}"][aria-current="date"]`),
        ).toHaveCount(1);
        if (tr.expectedAfterDate === '2027-01-01') {
          await expect(cal.locator('h2')).toContainText('يناير ٢٠٢٧');
        }
      } finally {
        await observer?.dispose();
        await ctx.close();
      }
    }

    // 3. Timer path (install + pauseAt + fastForward 66_000 on 2026-12-19 23:59:20)
    const timerCtx = await browser.newContext({ storageState, locale: 'ar-EG', timezoneId });
    const timerPage = await timerCtx.newPage();
    let timerObserver: Awaited<ReturnType<typeof installSettledTodayObserver>> | null = null;
    try {
      const preMidnightMs = Date.parse('2026-12-19T21:59:20.000Z');
      await loadControlledTodayPage(timerPage, {
        baseUrl,
        actor,
        beforeUtcMs: preMidnightMs,
        expectedBeforeDate: '2026-12-19',
        expectedTimezoneId: timezoneId,
        clockMode: 'installed',
        navigateDelayMs: 150,
      });

      timerObserver = await installSettledTodayObserver(timerPage, baseUrl, async (route) => {
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'timer-simulated' }),
        });
      });

      const nowMs = await timerPage.evaluate(() => Date.now());
      expect(nowMs).toBe(preMidnightMs);
      await timerPage.clock.fastForward(66_000);
      await timerPage.clock.resume();
      await timerObserver.waitForSettledCycle(1);
      await expect(
        timerPage
          .getByTestId('diwan-month-navigator')
          .locator('a[href="/agenda?view=day&anchorDate=2026-12-20"][aria-current="date"]'),
      ).toHaveCount(1);
    } finally {
      await timerObserver?.dispose();
      await timerCtx.close();
    }
  } finally {
    await cleanupControlledSeedWithFreshPool({
      ownerId: seed.owner.id,
      matterIds: seed.matterIds,
      partyIds: seed.partyIds,
      courtIds: seed.courtIds,
      paperLocationIds: seed.paperLocationIds,
    });
    await deleteT04Owner(seed.owner.id).catch(() => undefined);
  }
});

// =========================================================================
// Diwan 2.0 durable Home & Agenda/Calendar/Court Mode E2E checks (D2-04, D2-05)
// =========================================================================

// Home chooses the next hearing from the server snapshot, not the browser clock.
// Keep the real authenticated response and control only its timestamp for these layout tests.
async function refreshHomeBeforeHearings(
  page: import('@playwright/test').Page,
  seededDate: string,
  matterId: string,
  proceedingId: string,
) {
  const fetchHome = async () => {
    const response = await page.request.get('/api/home');
    expect(response.ok()).toBe(true);
    const body = (await response.json()) as { success: boolean; data: HomeOverviewDTO };
    expect(body.success).toBe(true);
    return body;
  };

  let snapshot = await fetchHome();
  if (snapshot.data.cairoToday !== seededDate) {
    // Login or fixture setup crossed Cairo midnight. Move only today's test records.
    const nextDay = addCairoDays(seededDate, 1);
    expect(snapshot.data.cairoToday).toBe(nextDay);
    const from = new Date(seededDate);
    const to = new Date(nextDay);
    const db = getPrismaClient();
    await db.$transaction([
      db.hearing.updateMany({ where: { proceedingId, hearingDate: from }, data: { hearingDate: to } }),
      db.task.updateMany({ where: { matterId, dueDate: from }, data: { dueDate: to } }),
      db.deadline.updateMany({ where: { matterId, dueDate: from }, data: { dueDate: to } }),
    ]);
    snapshot = await fetchHome();
    expect(snapshot.data.cairoToday).toBe(nextDay);
  }

  const morning = new Date(cairoLocalToUtcMsStrict(snapshot.data.cairoToday, '09:00:00')).toISOString();
  snapshot.data.generatedAtIso = morning;
  await page.route('**/api/home', (route) => route.fulfill({ json: snapshot }), { times: 1 });
  await page.getByTestId('home-refresh-button').click();
  const home = page.getByTestId('dashboard-home');
  await expect(home).toHaveAttribute('data-snapshot-generated-at', morning);
  await expect(home).toHaveAttribute('data-snapshot-date', snapshot.data.cairoToday);
}

test('D2-04: Diwan 2.0 / daily overview renders hero, urgent, untimed, task progress (no deadline close), pins, masked finance & sanitized activity @once', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const runId = `d2-04-${randomUUID().slice(0, 6)}`;
  const seed = await createSeedOwner(runId);
  const prisma = getPrismaClient();

  try {
    const cairoToday = getCairoTodayDateString();
    const todayDate = new Date(`${cairoToday}T00:00:00.000Z`);

    const court = await prisma.court.create({
      data: { name: `محكمة D2 الرئيسية ${runId}`, createdById: seed.owner.id, updatedById: seed.owner.id },
    });
    seed.courtIds.push(court.id);

    const client = await prisma.party.create({
      data: {
        kind: 'PERSON',
        name: `موكل D2 ${runId}`,
        nameNormalized: `موكل D2 ${runId}`,
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    seed.partyIds.push(client.id);

    const matter = await prisma.matter.create({
      data: {
        fileCode: `D2-${runId.toUpperCase()}`,
        title: `قضية ديوان الثانية ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    seed.matterIds.push(matter.id);

    await prisma.matterParty.create({
      data: {
        matterId: matter.id,
        partyId: client.id,
        role: 'CLIENT',
        isPrimaryContact: true,
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    const proc = await prisma.proceeding.create({
      data: {
        matterId: matter.id,
        courtId: court.id,
        instance: 'FIRST_INSTANCE',
        numberText: `4201-${runId}`,
        yearLabel: '2026',
        registerType: 'مدني كلي',
        status: 'ACTIVE',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    const timedHearing1 = await prisma.hearing.create({
      data: {
        proceedingId: proc.id,
        hearingDate: todayDate,
        hearingTime: '23:30',
        status: 'SCHEDULED',
        purpose: `جلسة مرافعة ${runId}`,
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    const timedHearing2 = await prisma.hearing.create({
      data: {
        proceedingId: proc.id,
        hearingDate: todayDate,
        hearingTime: '23:50',
        status: 'SCHEDULED',
        purpose: `جلسة متابعة ${runId}`,
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    const untimedHearing = await prisma.hearing.create({
      data: {
        proceedingId: proc.id,
        hearingDate: todayDate,
        hearingTime: null,
        status: 'SCHEDULED',
        purpose: `جلسة بدون ساعة ${runId}`,
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    const task = await prisma.task.create({
      data: {
        matterId: matter.id,
        title: `مراجعة حافظة مستندات ${runId}`,
        dueDate: todayDate,
        priority: 'HIGH',
        status: 'OPEN',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    const deadline = await prisma.deadline.create({
      data: {
        matterId: matter.id,
        title: `موعد استئناف إلزامي ${runId}`,
        dueDate: todayDate,
        source: 'قرار المحكمة بالجلسة',
        basisNotes: 'موعد يدوي تجريبي',
        status: 'CONFIRMED',
        confirmedById: seed.owner.id,
        confirmedAt: new Date(),
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    await prisma.auditEvent.create({
      data: {
        userId: seed.owner.id,
        action: 'UPDATE_MATTER',
        entityType: 'Matter',
        entityId: matter.id,
        changedFields: ['title', 'notes'],
      },
    });

    await signInWithTotp(page, seed.owner);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    await expectShellReady(page);
    await refreshHomeBeforeHearings(page, cairoToday, matter.id, proc.id);

    const home = page.getByTestId('dashboard-home');
    await expect(home).toBeVisible();

    // 1. Hero featured hearing renders once truthfully; remaining timed & untimed hearings appear below
    await expect(page.getByTestId('home-featured-result-link')).toHaveAttribute(
      'href',
      `/hearings/${timedHearing1.id}/result?returnTo=/`,
    );
    await expect(page.getByTestId(`home-hearing-row-${timedHearing1.id}`)).toHaveCount(0);
    await expect(page.getByTestId(`home-hearing-row-${timedHearing2.id}`)).toBeVisible();
    await expect(page.getByTestId(`home-hearing-row-${untimedHearing.id}`)).toBeVisible();
    const identity = page.getByTestId(`home-hearing-row-${timedHearing2.id}`).getByTestId('home-hearing-identity');
    await expect(identity).toContainText('أول درجة');
    await expect(identity).toContainText(`4201-${runId}`);
    await expect(identity).toContainText('2026');

    // 2. Urgent panel & sanitized activity (must never leak raw changedFields JSON key)
    await expect(page.getByTestId('home-urgent-panel')).toBeVisible();
    expect(await home.innerText()).not.toContain('changedFields');

    // 3. Task completion updates progress bar and does NOT close legal deadline
    const taskRow = page.getByTestId(`home-task-row-${task.id}`);
    await expect(taskRow).toBeVisible();
    await taskRow.locator('button[aria-pressed="false"]').click();
    await expect(taskRow.locator('button[aria-pressed="true"]')).toBeVisible();
    const progress = page.getByTestId('home-tasks-panel').getByRole('progressbar');
    await expect(progress).toHaveAttribute('aria-valuenow', '1');

    const dbDeadline = await prisma.deadline.findUniqueOrThrow({ where: { id: deadline.id } });
    expect(dbDeadline.status).toBe('CONFIRMED');

    // 4. Pinning matter reflects in pinned tab
    await page.getByTestId('home-matters-tab-recent').click();
    await home.getByRole('button', { name: `تثبيت ${matter.title}` }).click();
    await page.getByTestId('home-matters-tab-pinned').click();
    await expect(page.getByTestId('home-matters-tab-pinned')).toContainText('(1)');

    // 5. 5-line finance summary respects privacy toggle masking
    const finance = page.getByTestId('home-finance-summary');
    await expect(finance.locator('a[href="/finance"]')).toHaveCount(6); // "فتح الحسابات" + 5 lines
    await page.getByTestId('privacy-toggle-button').click();
    await expect(finance).toContainText('•••• ج.م');
  } finally {
    await cleanupSeed(seed);
  }
});

test('D2-05: /agenda 5-tab bar, mobile <select>, Saturday-first calendar dots, and ?court=1 Court Mode with Escape exit @once', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const runId = `d2-05-${randomUUID().slice(0, 6)}`;
  const seed = await createSeedOwner(runId);
  const prisma = getPrismaClient();

  try {
    const cairoToday = getCairoTodayDateString();
    const todayDate = new Date(`${cairoToday}T00:00:00.000Z`);

    const court = await prisma.court.create({
      data: { name: `محكمة الأجندة ${runId}`, createdById: seed.owner.id, updatedById: seed.owner.id },
    });
    seed.courtIds.push(court.id);

    const matter = await prisma.matter.create({
      data: {
        fileCode: `AG-${runId.toUpperCase()}`,
        title: `قضية أجندة ديوان ${runId}`,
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
        numberText: `910-${runId}`,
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
        hearingDate: todayDate,
        hearingTime: '10:00',
        status: 'SCHEDULED',
        purpose: `مناقشة خبير ${runId}`,
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    await signInWithTotp(page, seed.owner);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/agenda?view=month&anchorDate=${cairoToday}`);
    await expectShellReady(page);

    // 1. 5-tab bar visible on desktop
    const navTabs = page.getByTestId('agenda-nav-tabs');
    await expect(navTabs.getByTestId('agenda-tab-today')).toBeVisible();
    await expect(navTabs.getByTestId('agenda-tab-hearings')).toBeVisible();
    await expect(navTabs.getByTestId('agenda-tab-deadlines')).toBeVisible();
    await expect(navTabs.getByTestId('agenda-tab-tasks')).toBeVisible();
    await expect(navTabs.getByTestId('agenda-tab-calendar')).toBeVisible();

    // 2. Interactive calendar: click seeded day and verify selected-day panel displays hearing
    const dayCell = page.getByTestId(`agenda-month-day-${cairoToday}`);
    await expect(dayCell).toBeVisible();
    await dayCell.click();
    const panel = page.getByTestId('agenda-selected-day-panel');
    await expect(panel).toBeVisible();
    await expect(panel.getByTestId(`agenda-item-hearing-${hearing.id}`)).toBeVisible();

    // Verify truthful dot count on another empty day (0 hearing items when clicked)
    const nextEmptyDay = formatCairoOffsetYmd(2);
    const otherCell = page.getByTestId(`agenda-month-day-${nextEmptyDay}`);
    if ((await otherCell.count()) > 0) {
      await otherCell.click();
      await expect(panel.getByTestId(`agenda-item-hearing-${hearing.id}`)).toHaveCount(0);
    }

    // 3. Mobile <740px swaps 5-tab bar for <select>
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByTestId('agenda-nav-select')).toBeVisible();

    // 4. Court Mode (?court=1): focus cards, record-result return context, and Escape exit
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/agenda?court=1&anchorDate=${cairoToday}`);
    await expectShellReady(page);
    const courtView = page.getByTestId('court-mode-view');
    await expect(courtView).toBeVisible();
    const courtCard = courtView.getByTestId(`court-hearing-card-${hearing.id}`);
    await expect(courtCard).toBeVisible();
    await expect(courtCard.locator('a[href*="/result"]')).toHaveAttribute('href', /returnTo=/);

    await page.keyboard.press('Escape');
    await expect(courtView).toBeHidden();
  } finally {
    await cleanupSeed(seed);
  }
});

// =========================================================================
// Diwan 2.0 Correction Round 1 — Durable Red/Green Regressions
// =========================================================================

test('D2-R1-R01: Court Mode from /agenda?view=day&types=TASK clears TASK filter and shows scheduled hearings @once', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const runId = `d2r1-r01-${randomUUID().slice(0, 6)}`;
  const seed = await createSeedOwner(runId);
  const prisma = getPrismaClient();

  try {
    const cairoToday = getCairoTodayDateString();
    const todayDate = new Date(`${cairoToday}T00:00:00.000Z`);

    const court = await prisma.court.create({
      data: { name: `محكمة وضع الجلسة ${runId}`, createdById: seed.owner.id, updatedById: seed.owner.id },
    });
    seed.courtIds.push(court.id);

    const matter = await prisma.matter.create({
      data: {
        fileCode: `R01-${runId.toUpperCase()}`,
        title: `قضية وضع المحكمة ${runId}`,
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
        numberText: `101-${runId}`,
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
        hearingDate: todayDate,
        hearingTime: '11:00',
        status: 'SCHEDULED',
        purpose: `مرافعة ${runId}`,
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    await prisma.task.create({
      data: {
        matterId: matter.id,
        title: `مهمة أجندة ${runId}`,
        dueDate: todayDate,
        priority: 'NORMAL',
        status: 'OPEN',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    await signInWithTotp(page, seed.owner);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/agenda?view=day&types=TASK&anchorDate=${cairoToday}`);
    await expectShellReady(page);

    const courtModeBtn = page.getByTestId('agenda-court-mode-button');
    await expect(courtModeBtn).toBeVisible();
    await courtModeBtn.click();

    const courtView = page.getByTestId('court-mode-view');
    await expect(courtView).toBeVisible();
    await expect(courtView.getByTestId(`court-hearing-card-${hearing.id}`)).toBeVisible();
  } finally {
    await cleanupSeed(seed);
  }
});

test('D2-R1-R03: Matter quick-add preselects task-matter-select and deadline-matter-select @once', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const runId = `d2r1-r03-${randomUUID().slice(0, 6)}`;
  const seed = await createSeedOwner(runId);
  const prisma = getPrismaClient();

  try {
    const matter = await prisma.matter.create({
      data: {
        fileCode: `R03-${runId.toUpperCase()}`,
        title: `قضية إضافة سريعة ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    seed.matterIds.push(matter.id);

    await signInWithTotp(page, seed.owner);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/matters/${matter.id}`);
    await expectShellReady(page);

    // Quick-add Task -> /tasks?create=1&matterId=<id>
    await page.getByTestId('header-quick-add-button').click();
    const sheet1 = page.getByTestId('quick-add-sheet');
    await expect(sheet1).toBeVisible();
    await sheet1.getByRole('link', { name: 'مهمة' }).click();
    await expect(page).toHaveURL(new RegExp(`/tasks\\?create=1&matterId=${matter.id}`));
    await expect(page.getByTestId('task-matter-select')).toHaveValue(matter.id);

    // Quick-add Deadline -> /deadlines?create=1&matterId=<id>
    await page.goto(`/matters/${matter.id}`);
    await expectShellReady(page);
    await page.getByTestId('header-quick-add-button').click();
    const sheet2 = page.getByTestId('quick-add-sheet');
    await expect(sheet2).toBeVisible();
    await sheet2.getByRole('link', { name: 'موعد قانوني جديد' }).click();
    await expect(page).toHaveURL(new RegExp(`/deadlines\\?create=1&matterId=${matter.id}`));
    await expect(page.getByTestId('deadline-matter-select')).toHaveValue(matter.id);
  } finally {
    await cleanupSeed(seed);
  }
});

test('D2-R1-R05: Home / refreshes cairoToday after simulated Cairo midnight rollover, shows stale-day banner on error, and updates greeting @once', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const runId = `d2r1-r05-${randomUUID().slice(0, 6)}`;
  const seed = await createSeedOwner(runId);

  const authCtx = await browser.newContext({ locale: 'ar-EG', timezoneId: 'Africa/Cairo' });
  const authPage = await authCtx.newPage();
  let testCtx: Awaited<ReturnType<typeof browser.newContext>> | null = null;
  let staleCtx: Awaited<ReturnType<typeof browser.newContext>> | null = null;

  try {
    await signInWithTotp(authPage, seed.owner);
    const storageState = await authCtx.storageState();
    await authCtx.close();

    const baseCairoDate = getCairoTodayDateString();
    const nextCairoDate = addCairoDays(baseCairoDate, 1);
    const nextTomorrowDate = addCairoDays(baseCairoDate, 2);
    const preMidnightMs = cairoLocalToUtcMsStrict(baseCairoDate, '23:59:30');
    const preMidnightIso = new Date(preMidnightMs).toISOString();
    const postMidnightMs = preMidnightMs + 65_000;
    const postMidnightIso = new Date(postMidnightMs).toISOString();
    const nextMorningMs = cairoLocalToUtcMsStrict(nextCairoDate, '06:00:30');
    const nextMorningIso = new Date(nextMorningMs).toISOString();

    // --- Sub-flow A: Skew-safe anchor + automatic rollover on Cairo midnight ---
    testCtx = await browser.newContext({
      storageState,
      locale: 'ar-EG',
      timezoneId: 'Africa/Cairo',
      viewport: { width: 1440, height: 900 },
    });
    const page = await testCtx.newPage();

    let mode: 'pre' | 'rollover' = 'pre';
    let rolloverCalls = 0;
    await page.route('**/api/home**', async (route) => {
      if (mode === 'rollover') {
        rolloverCalls += 1;
      }
      const upstream = await route.fetch();
      const json = (await upstream.json()) as {
        success: boolean;
        data?: Record<string, unknown>;
      };
      if (json.success && json.data) {
        if (mode === 'pre') {
          json.data.cairoToday = baseCairoDate;
          json.data.cairoTodayFormatted = `اليوم الحالي (${baseCairoDate})`;
          json.data.generatedAtIso = preMidnightIso;
        } else {
          json.data.cairoToday = nextCairoDate;
          json.data.cairoTodayFormatted = `اليوم التالي (${nextCairoDate})`;
          json.data.tomorrowDate = nextTomorrowDate;
          json.data.generatedAtIso = postMidnightIso;
        }
      }
      await route.fulfill({
        status: upstream.status(),
        contentType: 'application/json',
        body: JSON.stringify(json),
      });
    });

    await page.clock.install({ time: new Date(preMidnightMs) });
    await page.goto('/');
    await expectShellReady(page);
    const home = page.getByTestId('dashboard-home');
    await expect(home).toBeVisible();

    // Anchor client clock to controlled pre-midnight server snapshot
    await page.getByTestId('home-refresh-button').click();
    await expect(home).toHaveAttribute('data-snapshot-generated-at', preMidnightIso);
    await expect(page.locator(`time[datetime="${baseCairoDate}"]`)).toBeVisible();
    await expect(page.getByRole('heading', { level: 1 })).toContainText('مساء الخير');

    // Roll across Cairo midnight: rollover GET fires automatically and updates date
    mode = 'rollover';
    await page.clock.fastForward(65_000);
    await expect.poll(() => rolloverCalls, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
    await expect(page.locator(`time[datetime="${nextCairoDate}"]`)).toBeVisible();
    await expect(page.getByTestId('home-stale-date-banner')).toBeHidden();
    await testCtx.close();
    testCtx = null;

    // --- Sub-flow B: Failed rollover shows stale-day banner; recovery updates morning greeting ---
    staleCtx = await browser.newContext({
      storageState,
      locale: 'ar-EG',
      timezoneId: 'Africa/Cairo',
      viewport: { width: 1440, height: 900 },
    });
    const stalePage = await staleCtx.newPage();

    let staleMode: 'pre' | 'fail' | 'morning' = 'pre';
    await stalePage.route('**/api/home**', async (route) => {
      if (staleMode === 'fail') {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ success: false, error: 'تعذر تحديث يوم العمل' }),
        });
        return;
      }
      const upstream = await route.fetch();
      const json = (await upstream.json()) as {
        success: boolean;
        data?: Record<string, unknown>;
      };
      if (json.success && json.data) {
        if (staleMode === 'pre') {
          json.data.cairoToday = baseCairoDate;
          json.data.cairoTodayFormatted = `اليوم الحالي (${baseCairoDate})`;
          json.data.generatedAtIso = preMidnightIso;
        } else {
          json.data.cairoToday = nextCairoDate;
          json.data.cairoTodayFormatted = `اليوم التالي (${nextCairoDate})`;
          json.data.tomorrowDate = nextTomorrowDate;
          json.data.generatedAtIso = nextMorningIso;
        }
      }
      await route.fulfill({
        status: upstream.status(),
        contentType: 'application/json',
        body: JSON.stringify(json),
      });
    });

    await stalePage.clock.install({ time: new Date(preMidnightMs) });
    await stalePage.goto('/');
    await expectShellReady(stalePage);
    const staleHome = stalePage.getByTestId('dashboard-home');
    await stalePage.getByTestId('home-refresh-button').click();
    await expect(staleHome).toHaveAttribute('data-snapshot-generated-at', preMidnightIso);

    staleMode = 'fail';
    await stalePage.clock.fastForward(65_000);
    const staleBanner = stalePage.getByTestId('home-stale-date-banner');
    await expect(staleBanner).toBeVisible();
    await expect(stalePage.locator(`time[datetime="${baseCairoDate}"]`)).toBeVisible();

    staleMode = 'morning';
    await staleBanner.getByRole('button', { name: 'تحديث الآن' }).click();
    await expect(staleBanner).toBeHidden();
    await expect(stalePage.locator(`time[datetime="${nextCairoDate}"]`)).toBeVisible();
    await expect(stalePage.getByRole('heading', { level: 1 })).toContainText('صباح الخير');
  } finally {
    await testCtx?.close();
    await staleCtx?.close();
    await authCtx.close().catch(() => undefined);
    await cleanupSeed(seed);
  }
});

test('D2-R1-R06: Print view #printDay warns when truncated, retries failed page, prints all 54 unique tasks once, excludes tomorrow, and produces PDF @once', async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  const runId = `d2r1-r06-${randomUUID().slice(0, 6)}`;
  const seed = await createSeedOwner(runId);
  const prisma = getPrismaClient();

  try {
    const cairoToday = getCairoTodayDateString();
    const todayDate = new Date(`${cairoToday}T00:00:00.000Z`);
    const tomorrowDate = new Date(`${addCairoDays(cairoToday, 1)}T00:00:00.000Z`);

    const matter = await prisma.matter.create({
      data: {
        fileCode: `R06-${runId.toUpperCase()}`,
        title: `قضية طباعة 54 مهمة ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    seed.matterIds.push(matter.id);

    const totalTasks = 54;
    const tokens = Array.from({ length: totalTasks }, (_, i) => `D2R1R06-T${String(i + 1).padStart(2, '0')}`);
    const excludedToken = 'D2R1R06-EXCLUDED';

    await prisma.task.createMany({
      data: [
        ...tokens.map((tok, i) => ({
          matterId: matter.id,
          title: `${tok} — مراجعة حافظة المستندات والمذكرات الختامية للدعوى رقم ${i + 1}`,
          dueDate: todayDate,
          priority: 'NORMAL' as const,
          status: i === 0 ? ('DONE' as const) : ('OPEN' as const),
          completedAt: i === 0 ? new Date() : null,
          completedById: i === 0 ? seed.owner.id : null,
          createdById: seed.owner.id,
          updatedById: seed.owner.id,
        })),
        {
          matterId: matter.id,
          title: `${excludedToken} — مهمة مستحقة غداً يجب استبعادها من طباعة اليوم`,
          dueDate: tomorrowDate,
          priority: 'NORMAL' as const,
          status: 'OPEN' as const,
          createdById: seed.owner.id,
          updatedById: seed.owner.id,
        },
      ],
    });

    await page.addInitScript(() => {
      const w = window as unknown as { __printed?: number };
      w.__printed = 0;
      window.print = () => {
        w.__printed = (w.__printed ?? 0) + 1;
      };
    });

    await signInWithTotp(page, seed.owner);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    await expectShellReady(page);
    await expect(page.getByTestId('dashboard-home')).toBeVisible();

    // 1. Before clicking "طباعة اليوم", direct print media must show incomplete warning (never silently claim 50 is complete)
    await page.emulateMedia({ media: 'print' });
    try {
      const printDay = page.locator('#printDay');
      await expect(printDay).toHaveAttribute('data-print-ready', 'incomplete');
      await expect(page.getByTestId('home-print-incomplete-warning')).toBeVisible();
    } finally {
      await page.emulateMedia({ media: 'screen' });
    }

    // 2. Intercept page=1 once with HTTP 500 -> error banner visible and window.print not called
    let failedOnce = false;
    await page.route('**/api/home/print-tasks**', async (route) => {
      if (!failedOnce && route.request().url().includes('page=1')) {
        failedOnce = true;
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ success: false, error: 'تعذر تحميل مهام الطباعة مؤقتاً' }),
        });
        return;
      }
      await route.continue();
    });

    await page.getByTestId('home-print-day-button').click();
    const printError = page.getByTestId('home-print-error');
    await expect(printError).toBeVisible();
    expect(await page.evaluate(() => (window as unknown as { __printed?: number }).__printed ?? 0)).toBe(0);

    // 3. Unroute and retry -> fetches all 54 tasks, sets data-print-ready="complete", calls window.print() once
    await page.unroute('**/api/home/print-tasks**');
    await printError.getByRole('button', { name: 'إعادة المحاولة' }).click();

    const printDay = page.locator('#printDay');
    await expect(printDay).toHaveAttribute('data-print-ready', 'complete');
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __printed?: number }).__printed ?? 0))
      .toBe(1);

    await page.emulateMedia({ media: 'print' });
    try {
      await expect(printDay.locator('ul > li')).toHaveCount(totalTasks);
      await expect(printDay).toContainText(`1 / ${totalTasks}`);
      await expect(page.getByTestId('home-print-incomplete-warning')).toHaveCount(0);

      const printText = await printDay.innerText();
      for (const tok of tokens) {
        const matches = printText.split(tok).length - 1;
        expect(matches, `Expected token ${tok} to appear exactly once in #printDay`).toBe(1);
      }
      expect(printText).not.toContain(excludedToken);

      const pdfPath = testInfo.outputPath('r06-print.pdf');
      const pdfBytes = await page.pdf({ path: pdfPath, format: 'A4', printBackground: true });
      expect(pdfBytes.byteLength).toBeGreaterThan(1000);
    } finally {
      await page.emulateMedia({ media: 'screen' });
    }
  } finally {
    await cleanupSeed(seed);
  }
});

test('D2-R1-R09: Home task progress bar settles at ~0.5 width ratio for 1/2 tasks with normal motion @once', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const runId = `d2r1-r09-${randomUUID().slice(0, 6)}`;
  const seed = await createSeedOwner(runId);
  const prisma = getPrismaClient();

  try {
    const cairoToday = getCairoTodayDateString();
    const todayDate = new Date(`${cairoToday}T00:00:00.000Z`);

    const matter = await prisma.matter.create({
      data: {
        fileCode: `R09-${runId.toUpperCase()}`,
        title: `قضية شريط التقدم ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    seed.matterIds.push(matter.id);

    await prisma.task.createMany({
      data: [
        {
          matterId: matter.id,
          title: `مهمة منجزة ${runId}`,
          dueDate: todayDate,
          priority: 'NORMAL',
          status: 'DONE',
          completedAt: new Date(),
          completedById: seed.owner.id,
          createdById: seed.owner.id,
          updatedById: seed.owner.id,
        },
        {
          matterId: matter.id,
          title: `مهمة مفتوحة ${runId}`,
          dueDate: todayDate,
          priority: 'NORMAL',
          status: 'OPEN',
          createdById: seed.owner.id,
          updatedById: seed.owner.id,
        },
      ],
    });

    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await signInWithTotp(page, seed.owner);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    await expectShellReady(page);

    const progress = page.getByTestId('home-tasks-panel').getByRole('progressbar');
    await expect(progress).toHaveAttribute('aria-valuenow', '1');
    await expect(progress).toHaveAttribute('aria-valuemax', '2');

    const fill = progress.locator('.diwan-progress-fill');
    await expect(fill).toBeVisible();

    await expect
      .poll(async () =>
        fill.evaluate((el) =>
          el.getAnimations().every((anim) => anim.playState !== 'running')
        ),
      )
      .toBe(true);

    const trackBox = await progress.boundingBox();
    const fillBox = await fill.boundingBox();
    expect(trackBox).not.toBeNull();
    expect(fillBox).not.toBeNull();
    const ratio = fillBox!.width / trackBox!.width;
    expect(ratio).toBeGreaterThanOrEqual(0.42);
    expect(ratio).toBeLessThanOrEqual(0.58);
  } finally {
    await cleanupSeed(seed);
  }
});

test('D2-R1-R10: Mobile Home places urgent panel above remaining hearings and desktop hero courthouse SVG sits on the left @once', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const runId = `d2r1-r10-${randomUUID().slice(0, 6)}`;
  const seed = await createSeedOwner(runId);
  const prisma = getPrismaClient();

  try {
    const cairoToday = getCairoTodayDateString();
    const yesterdayDate = new Date(`${addCairoDays(cairoToday, -1)}T00:00:00.000Z`);
    const todayDate = new Date(`${cairoToday}T00:00:00.000Z`);

    const court = await prisma.court.create({
      data: { name: `محكمة التخطيط ${runId}`, createdById: seed.owner.id, updatedById: seed.owner.id },
    });
    seed.courtIds.push(court.id);

    const matter = await prisma.matter.create({
      data: {
        fileCode: `R10-${runId.toUpperCase()}`,
        title: `قضية ترتيب الرئيسية ${runId}`,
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
        numberText: `510-${runId}`,
        yearLabel: '2026',
        registerType: 'مدني كلي',
        status: 'ACTIVE',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    const featuredHearing = await prisma.hearing.create({
      data: {
        proceedingId: proc.id,
        hearingDate: todayDate,
        hearingTime: '23:30',
        status: 'SCHEDULED',
        purpose: `جلسة رئيسية ${runId}`,
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    const remainingHearing = await prisma.hearing.create({
      data: {
        proceedingId: proc.id,
        hearingDate: todayDate,
        hearingTime: '23:50',
        status: 'SCHEDULED',
        purpose: `جلسة متبقية ${runId}`,
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    await prisma.deadline.create({
      data: {
        matterId: matter.id,
        title: `موعد متأخر ${runId}`,
        dueDate: yesterdayDate,
        source: 'قرار المحكمة',
        basisNotes: 'موعد تجريبي',
        status: 'CONFIRMED',
        confirmedById: seed.owner.id,
        confirmedAt: new Date(),
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    await signInWithTotp(page, seed.owner);

    // 1. Desktop: courthouse SVG sits on the LEFT half of the RTL hero
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    await expectShellReady(page);
    await refreshHomeBeforeHearings(page, cairoToday, matter.id, proc.id);
    await expect(page.getByTestId('home-featured-result-link')).toHaveAttribute(
      'href',
      `/hearings/${featuredHearing.id}/result?returnTo=/`,
    );
    const hero = page.locator('.diwan-hero');
    const arch = page.locator('.diwan-hero-arch');
    await expect(hero).toBeVisible();
    await expect(arch).toBeVisible();
    const heroBox = await hero.boundingBox();
    const archBox = await arch.boundingBox();
    expect(heroBox).not.toBeNull();
    expect(archBox).not.toBeNull();
    const heroCenterX = heroBox!.x + heroBox!.width / 2;
    const archCenterX = archBox!.x + archBox!.width / 2;
    expect.soft(
      archCenterX,
      `Expected courthouse SVG center (${archCenterX}) to be left of hero center (${heroCenterX})`,
    ).toBeLessThan(heroCenterX);

    // 2. Mobile 390px: urgent panel renders vertically ABOVE remaining hearings panel
    await page.setViewportSize({ width: 390, height: 844 });
    const urgentPanel = page.getByTestId('home-urgent-panel');
    const remainingRow = page.getByTestId(`home-hearing-row-${remainingHearing.id}`);
    await expect(urgentPanel).toBeVisible();
    await expect(remainingRow).toBeVisible();
    const urgentBox = await urgentPanel.boundingBox();
    const remainingBox = await remainingRow.boundingBox();
    expect(urgentBox).not.toBeNull();
    expect(remainingBox).not.toBeNull();
    expect.soft(
      urgentBox!.y,
      `Expected home-urgent-panel y (${urgentBox!.y}) above remaining hearing row y (${remainingBox!.y})`,
    ).toBeLessThan(remainingBox!.y);
  } finally {
    await cleanupSeed(seed);
  }
});

// =========================================================================
// Diwan 2.0 Correction Round 2 — Durable Red/Green Regressions
// =========================================================================

test('D2-R2-R06a: Direct browser print invalidates stale snapshots across completion, additions, edits, >50 rows, and delayed pages @once', async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  const runId = `d2r2-r06a-${randomUUID().slice(0, 6)}`;
  const seed = await createSeedOwner(runId);
  const prisma = getPrismaClient();

  try {
    const cairoToday = getCairoTodayDateString();
    const todayDate = new Date(`${cairoToday}T00:00:00.000Z`);

    const matter = await prisma.matter.create({
      data: {
        fileCode: `R06A-${runId.toUpperCase()}`,
        title: `قضية تزامن الطباعة ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    seed.matterIds.push(matter.id);

    await prisma.task.create({
      data: {
        matterId: matter.id,
        title: `D2R2R06-T01 — مهمة منجزة مبدئياً ${runId}`,
        dueDate: todayDate,
        priority: 'NORMAL',
        status: 'DONE',
        completedAt: new Date(),
        completedById: seed.owner.id,
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    const t2 = await prisma.task.create({
      data: {
        matterId: matter.id,
        title: `D2R2R06-T02 — مهمة قيد المتابعة ${runId}`,
        dueDate: todayDate,
        priority: 'NORMAL',
        status: 'OPEN',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    await page.addInitScript(() => {
      const w = window as unknown as { __printed?: number };
      w.__printed = 0;
      window.print = () => {
        w.__printed = (w.__printed ?? 0) + 1;
      };
    });

    await signInWithTotp(page, seed.owner);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    await expectShellReady(page);

    const progress = page.getByTestId('home-tasks-panel').getByRole('progressbar');
    const printDay = page.locator('#printDay');
    const captureNormalizedPdf = async (fileName: string) => {
      await page.emulateMedia({ media: 'print' });
      try {
        const bytes = await page.pdf({ path: testInfo.outputPath(fileName), format: 'A4', printBackground: true });
        return normalizePdfText(extractPdfText(bytes));
      } finally {
        await page.emulateMedia({ media: 'screen' });
      }
    };
    const refreshHome = async () => {
      const resPromise = page.waitForResponse(
        (res) => res.url().includes('/api/home') && !res.url().includes('print-tasks') && res.request().method() === 'GET' && res.status() === 200,
      );
      await page.getByTestId('home-refresh-button').click();
      await resPromise;
    };

    // 1. Click "طباعة اليوم" once => snapshot captures 1 / 2 with both tokens
    await page.getByTestId('home-print-day-button').click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { __printed?: number }).__printed ?? 0)).toBe(1);
    const pdf1 = await captureNormalizedPdf('r06a-1.pdf');
    expect(pdf1).toContain('1 / 2');
    expect(pdf1).toContain('D2R2R06-T01');
    expect(pdf1).toContain('D2R2R06-T02');

    // 2. Complete T02 via Home UI => WITHOUT clicking print button again, PDF shows 2 / 2 and NOT 1 / 2
    const afterCompleteRefresh = page.waitForResponse(
      (res) => res.url().includes('/api/home') && !res.url().includes('print-tasks') && res.request().method() === 'GET' && res.status() === 200,
    );
    await page.getByTestId(`home-task-row-${t2.id}`).getByRole('button').click();
    await afterCompleteRefresh;
    await expect(progress).toHaveAttribute('aria-valuenow', '2');

    const pdf2 = await captureNormalizedPdf('r06a-2.pdf');
    expect(pdf2).toContain('2 / 2');
    expect(pdf2).not.toContain('1 / 2');
    await page.emulateMedia({ media: 'print' });
    try {
      const t2PrintItem = printDay.locator('ul > li', { hasText: 'D2R2R06-T02' });
      await expect(t2PrintItem).toContainText('منجزة');
      await expect(t2PrintItem).not.toContainText('مفتوحة');
    } finally {
      await page.emulateMedia({ media: 'screen' });
    }

    // 3. Create 3rd task NEW-TASK-03 => refresh (no reload, no print click) => PDF shows 2 / 3 and NEW-TASK-03 once
    const t3 = await prisma.task.create({
      data: {
        matterId: matter.id,
        title: `NEW-TASK-03 — مهمة جديدة ${runId}`,
        dueDate: todayDate,
        priority: 'NORMAL',
        status: 'OPEN',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    await refreshHome();
    await expect(progress).toHaveAttribute('aria-valuemax', '3');

    const pdf3 = await captureNormalizedPdf('r06a-3.pdf');
    expect(pdf3).toContain('2 / 3');
    expect(pdf3).not.toContain('1 / 2');
    expect(pdf3.split('NEW-TASK-03').length - 1).toBe(1);

    // 4. Edit t3 title (totals remain 2 / 3) => refresh => PDF & #printDay show NEW-TASK-03-EDITED, not old unedited token
    await prisma.task.update({
      where: { id: t3.id },
      data: { title: `NEW-TASK-03-EDITED — مهمة محدثة ${runId}`, version: { increment: 1 } },
    });
    await refreshHome();
    await expect(page.getByTestId('home-tasks-panel')).toContainText('NEW-TASK-03-EDITED');

    await page.emulateMedia({ media: 'print' });
    try {
      const printText = await printDay.innerText();
      expect(printText).toContain('NEW-TASK-03-EDITED');
      expect(printText).not.toMatch(/NEW-TASK-03(?!-EDITED)/);
    } finally {
      await page.emulateMedia({ media: 'screen' });
    }
    const pdf4 = await captureNormalizedPdf('r06a-4.pdf');
    expect(pdf4).toContain('NEW-TASK-03-EDITED');
    expect(pdf4).not.toMatch(/NEW-TASK-03(?!-EDITED)/);

    // 5. Seed 52 extra open tasks (total 55) => incomplete warning (50 / 55) -> full print (55) -> add 56th => invalidates back to incomplete (50 / 56)
    await prisma.task.createMany({
      data: Array.from({ length: 52 }, (_, i) => ({
        matterId: matter.id,
        title: `D2R2R06-EXTRA-${String(i + 1).padStart(2, '0')} — مهمة إضافية`,
        dueDate: todayDate,
        priority: 'NORMAL' as const,
        status: 'OPEN' as const,
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      })),
    });
    await refreshHome();
    await expect(progress).toHaveAttribute('aria-valuemax', '55');
    await page.emulateMedia({ media: 'print' });
    try {
      await expect(printDay).toHaveAttribute('data-print-ready', 'incomplete');
      const warn55 = page.getByTestId('home-print-incomplete-warning');
      await expect(warn55).toBeVisible();
      await expect(warn55).toContainText('50');
      await expect(warn55).toContainText('55');
    } finally {
      await page.emulateMedia({ media: 'screen' });
    }

    await page.getByTestId('home-print-day-button').click();
    await expect(printDay).toHaveAttribute('data-print-ready', 'complete');
    await expect.poll(() => page.evaluate(() => (window as unknown as { __printed?: number }).__printed ?? 0)).toBe(2);
    await page.emulateMedia({ media: 'print' });
    try {
      await expect(printDay.locator('ul > li')).toHaveCount(55);
    } finally {
      await page.emulateMedia({ media: 'screen' });
    }

    await prisma.task.create({
      data: {
        matterId: matter.id,
        title: `D2R2R06-EXTRA-56 — مهمة سادسة وخمسون`,
        dueDate: todayDate,
        priority: 'NORMAL',
        status: 'OPEN',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    await refreshHome();
    await expect(progress).toHaveAttribute('aria-valuemax', '56');
    await page.emulateMedia({ media: 'print' });
    try {
      await expect(printDay).toHaveAttribute('data-print-ready', 'incomplete');
      const warn56 = page.getByTestId('home-print-incomplete-warning');
      await expect(warn56).toBeVisible();
      await expect(warn56).toContainText('50');
      await expect(warn56).toContainText('56');
    } finally {
      await page.emulateMedia({ media: 'screen' });
    }

    // 6. Delayed-page race: hold /api/home/print-tasks while refreshing after task 57 => stale response must NOT mark complete or print
    let resolveDelayedStarted!: () => void;
    const delayedStarted = new Promise<void>((resolve) => {
      resolveDelayedStarted = resolve;
    });
    let releaseDelayed!: () => void;
    const delayedGate = new Promise<void>((resolve) => {
      releaseDelayed = resolve;
    });
    await page.route('**/api/home/print-tasks**', async (route) => {
      resolveDelayedStarted();
      await delayedGate;
      await route.continue().catch(() => undefined);
    });
    try {
      await page.getByTestId('home-print-day-button').click();
      await delayedStarted;

      await prisma.task.create({
        data: {
          matterId: matter.id,
          title: `D2R2R06-EXTRA-57 — مهمة سابعة وخمسون`,
          dueDate: todayDate,
          priority: 'NORMAL',
          status: 'OPEN',
          createdById: seed.owner.id,
          updatedById: seed.owner.id,
        },
      });
      const printedBeforeRelease = await page.evaluate(
        () => (window as unknown as { __printed?: number }).__printed ?? 0,
      );
      await refreshHome();
      await expect(progress).toHaveAttribute('aria-valuemax', '57');

      releaseDelayed();
      await page.evaluate(
        () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
      );

      await expect(printDay).toHaveAttribute('data-print-ready', 'incomplete');
      const printedAfterRelease = await page.evaluate(
        () => (window as unknown as { __printed?: number }).__printed ?? 0,
      );
      expect(printedAfterRelease).toBe(printedBeforeRelease);
    } finally {
      releaseDelayed();
      await page.unroute('**/api/home/print-tasks**').catch(() => undefined);
    }
  } finally {
    await cleanupSeed(seed);
  }
});

test('D2-R2-R01a: Month view preserves selected day through Court mode, hearing result cancel, save, Escape, and reload @once', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const runId = `d2r2-r01a-${randomUUID().slice(0, 6)}`;
  const seed = await createSeedOwner(runId);
  const prisma = getPrismaClient();

  try {
    const cairoToday = getCairoTodayDateString();
    const ym = cairoToday.slice(0, 7);
    const dayNum = Number(cairoToday.slice(8, 10));
    const anchorDate = dayNum === 1 ? `${ym}-02` : `${ym}-01`;
    const selectedDay = dayNum === 17 ? `${ym}-16` : `${ym}-17`;
    const prevMonthDate = `${shiftCairoMonth(anchorDate, -1).slice(0, 7)}-17`;

    const court = await prisma.court.create({
      data: { name: `محكمة استعادة اليوم ${runId}`, createdById: seed.owner.id, updatedById: seed.owner.id },
    });
    seed.courtIds.push(court.id);

    const matter = await prisma.matter.create({
      data: {
        fileCode: `R01A-${runId.toUpperCase()}`,
        title: `قضية استعادة اليوم المحدد ${runId}`,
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
        numberText: `170-${runId}`,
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
        hearingTime: '11:00',
        status: 'SCHEDULED',
        purpose: `مرافعة ${runId}`,
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    const selectedDayTask = await prisma.task.create({
      data: {
        matterId: matter.id,
        title: `مهمة اليوم المحدد ${runId}`,
        dueDate: new Date(`${selectedDay}T00:00:00.000Z`),
        priority: 'NORMAL',
        status: 'OPEN',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    await signInWithTotp(page, seed.owner);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/agenda?view=month&anchorDate=${anchorDate}`);
    await expectShellReady(page);

    const assertNoNestedReturnTo = (urlStr: string) => {
      const sp = new URL(urlStr).searchParams;
      const rt = sp.get('returnTo') ?? '';
      expect(rt, `returnTo must not nest another returnTo: ${urlStr}`).not.toContain('returnTo=');
    };

    // Select day 17 (distinct from anchorDate & cairoToday)
    const dayCell = page.getByTestId(`agenda-month-day-${selectedDay}`);
    await expect(dayCell).toBeVisible();
    await dayCell.click();
    await expect(dayCell).toHaveAttribute('aria-pressed', 'true');
    const panel = page.getByTestId('agenda-selected-day-panel');
    await expect(panel.getByTestId(`agenda-item-task-${selectedDayTask.id}`)).toBeVisible();

    // Enter Court mode -> open /result -> cancel -> exit Court mode
    await page.getByTestId('agenda-court-mode-button').click();
    const courtView = page.getByTestId('court-mode-view');
    await expect(courtView).toBeVisible();
    assertNoNestedReturnTo(page.url());
    const courtCard = courtView.getByTestId(`court-hearing-card-${hearing.id}`);
    await expect(courtCard).toBeVisible();
    await courtCard.locator('a[href*="/result"]').click();
    await expect(page).toHaveURL(new RegExp(`/hearings/${hearing.id}/result`));
    await page.getByTestId('hearing-result-cancel-link').click();
    await expect(courtView).toBeVisible();
    assertNoNestedReturnTo(page.url());

    await page.getByTestId('court-mode-exit-button').click();
    await expect(courtView).toBeHidden();
    await expect(page.getByTestId(`agenda-month-day-${selectedDay}`)).toHaveAttribute('aria-pressed', 'true');
    await expect(panel.getByTestId(`agenda-item-task-${selectedDayTask.id}`)).toBeVisible();
    const exitUrl = new URL(page.url());
    expect(exitUrl.searchParams.get('anchorDate')).toBe(anchorDate);
    expect(exitUrl.searchParams.get('selectedDate')).toBe(selectedDay);

    // Enter Court mode again -> open /result -> reload -> save real result -> return -> reload Court mode -> Escape
    await page.getByTestId('agenda-court-mode-button').click();
    await expect(courtView).toBeVisible();
    await courtView.getByTestId(`court-hearing-card-${hearing.id}`).locator('a[href*="/result"]').click();
    await expect(page).toHaveURL(new RegExp(`/hearings/${hearing.id}/result`));
    await page.reload();
    await expectShellReady(page);
    await page.getByTestId('hearing-decision-textarea').fill(`قرار جلسة استعادة اليوم ${runId}`);
    await page.getByTestId('save-hearing-result-btn').click();
    await expect(page.getByTestId('save-success-banner')).toBeVisible();
    await page.getByTestId('hearing-result-return-link').click();
    await expect(courtView).toBeVisible();
    assertNoNestedReturnTo(page.url());

    await page.reload();
    await expectShellReady(page);
    await expect(courtView).toBeVisible();
    assertNoNestedReturnTo(page.url());
    await page.keyboard.press('Escape');
    await expect(courtView).toBeHidden();
    await expect(page.getByTestId(`agenda-month-day-${selectedDay}`)).toHaveAttribute('aria-pressed', 'true');
    await expect(panel.getByTestId(`agenda-item-task-${selectedDayTask.id}`)).toBeVisible();

    expect(await prisma.hearingResult.count({ where: { hearingId: hearing.id } })).toBe(1);

    // Invalid and wrong-month selectedDate safely fall back to anchorDate
    for (const badDate of [`${ym}-99`, prevMonthDate]) {
      await page.goto(`/agenda?view=month&anchorDate=${anchorDate}&selectedDate=${badDate}`);
      await expectShellReady(page);
      await expect(page.getByTestId(`agenda-month-day-${anchorDate}`)).toHaveAttribute('aria-pressed', 'true');
    }
  } finally {
    await cleanupSeed(seed);
  }
});

test('D2-R2-R03a: Contextual task and deadline creation restores originating matter and exact tab on save, clean cancel, and discard @once', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const runId = `d2r2-r03a-${randomUUID().slice(0, 6)}`;
  const seed = await createSeedOwner(runId);
  const prisma = getPrismaClient();

  try {
    const cairoToday = getCairoTodayDateString();
    const party = await prisma.party.create({
      data: {
        kind: 'PERSON',
        name: `موكل سياق الإضافة ${runId}`,
        nameNormalized: `موكل سياق الاضافة ${runId}`,
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
        version: 1,
      },
    });
    seed.partyIds.push(party.id);

    const matter = await prisma.matter.create({
      data: {
        fileCode: `R03A-${runId.toUpperCase()}`,
        title: `قضية سياق الإضافة ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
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
    seed.matterIds.push(matter.id);

    await signInWithTotp(page, seed.owner);
    await page.setViewportSize({ width: 1440, height: 900 });

    // 1. Overview flow (Task): save returns to /matters/[id] Overview; Back does not reopen create modal
    await page.goto(`/matters/${matter.id}`);
    await expectShellReady(page);
    await expect(page.getByTestId('matter-overview-panel')).toBeVisible();

    await page.getByTestId('header-quick-add-button').click();
    await page.getByTestId('quick-add-sheet').getByRole('link', { name: 'مهمة' }).click();
    await expect(page).toHaveURL(new RegExp(`/tasks\\?.*matterId=${matter.id}`));
    expect(new URL(page.url()).searchParams.get('returnTo')).toContain(`/matters/${matter.id}`);

    const overviewTaskTitle = `مهمة سياقية من نظرة عامة ${runId}`;
    await page.getByTestId('task-title-input').fill(overviewTaskTitle);
    await page.getByTestId('task-submit-button').click();
    await expect(page).toHaveURL(new RegExp(`/matters/${matter.id}$`));
    await expect(page.getByTestId('matter-overview-panel')).toBeVisible();
    expect(await prisma.task.count({ where: { matterId: matter.id, title: overviewTaskTitle } })).toBe(1);

    await page.goBack();
    await expect(page).not.toHaveURL(/\/tasks\?.*create=1/);
    expect(await prisma.task.count({ where: { matterId: matter.id, title: overviewTaskTitle } })).toBe(1);

    // 2. Non-default tab flow (Deadline on parties tab): saves DRAFT and returns to ?tab=parties
    await page.goto(`/matters/${matter.id}`);
    await expectShellReady(page);
    await page.getByTestId('tab-parties').click();
    await expect(page.locator('#matter-tabpanel-parties')).toBeVisible();

    await page.getByTestId('header-quick-add-button').click();
    await page.getByTestId('quick-add-sheet').getByRole('link', { name: 'موعد قانوني جديد' }).click();
    await expect(page).toHaveURL(new RegExp(`/deadlines\\?.*matterId=${matter.id}`));
    expect(new URL(page.url()).searchParams.get('returnTo')).toContain(`tab=parties`);

    const draftTitle = `موعد سياقي مسودة ${runId}`;
    await page.getByTestId('deadline-title-input').fill(draftTitle);
    await page.getByTestId('deadline-date-input').fill(cairoToday);
    await page.getByTestId('deadline-source-input').fill('قرار محكمة تجريبي');
    await page.getByTestId('save-deadline-draft-button').click();
    await expect(page).toHaveURL(new RegExp(`/matters/${matter.id}\\?tab=parties`));
    await expect(page.locator('#matter-tabpanel-parties')).toBeVisible();
    expect(
      await prisma.deadline.count({ where: { matterId: matter.id, title: draftTitle, status: 'DRAFT' } }),
    ).toBe(1);

    // 3. Mobile selector flow (390x844): clean cancel returns to exact originating matter & tab
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/matters/${matter.id}`);
    await expectShellReady(page);
    await page.getByTestId('matter-tab-select').selectOption('tasksDeadlines');
    await expect(page.getByTestId('matter-tasks-deadlines-panel')).toBeVisible();

    await page.getByTestId('mobile-quick-add-button').click();
    await page.getByTestId('quick-add-sheet').getByRole('link', { name: 'مهمة' }).click();
    await expect(page).toHaveURL(new RegExp(`/tasks\\?.*matterId=${matter.id}`));
    expect(new URL(page.url()).searchParams.get('returnTo')).toContain('tab=tasksDeadlines');

    const countBeforeCancel = await prisma.task.count({ where: { matterId: matter.id } });
    await page.getByRole('button', { name: 'إلغاء' }).click();
    await expect(page).toHaveURL(new RegExp(`/matters/${matter.id}\\?tab=tasksDeadlines`));
    await expect(page.getByTestId('matter-tasks-deadlines-panel')).toBeVisible();
    expect(await prisma.task.count({ where: { matterId: matter.id } })).toBe(countBeforeCancel);

    // 4. Validation failure & dirty cancel (dismiss keeps modal, accept discards back to originating tab)
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/matters/${matter.id}?tab=parties`);
    await expectShellReady(page);
    await page.getByTestId('header-quick-add-button').click();
    await page.getByTestId('quick-add-sheet').getByRole('link', { name: 'مهمة' }).click();
    await expect(page.getByTestId('task-title-input')).toBeVisible();

    await page.getByTestId('task-submit-button').click();
    await expect(page.locator('#task-title-error')).toBeVisible();
    await expect(page).toHaveURL(/\/tasks\?/);

    const discardedTitle = `مسودة ملغاة ${runId}`;
    await page.getByTestId('task-title-input').fill(discardedTitle);

    const dismissPromise = page.waitForEvent('dialog').then(async (dialog) => {
      await dialog.dismiss();
    });
    await page.getByRole('button', { name: 'إلغاء' }).click();
    await dismissPromise;
    await expect(page.getByTestId('task-title-input')).toHaveValue(discardedTitle);

    const acceptPromise = page.waitForEvent('dialog').then(async (dialog) => {
      await dialog.accept();
    });
    await page.getByRole('button', { name: 'إلغاء' }).click();
    await acceptPromise;
    await expect(page).toHaveURL(new RegExp(`/matters/${matter.id}\\?tab=parties`));
    expect(await prisma.task.count({ where: { matterId: matter.id, title: discardedTitle } })).toBe(0);

    // 5. Standalone control: /tasks?create=1 and /deadlines?create=1 stay on their pages
    await page.goto('/tasks?create=1');
    await expectShellReady(page);
    const generalTaskTitle = `مهمة عامة مستقلة ${runId}`;
    await page.getByTestId('task-title-input').fill(generalTaskTitle);
    await page.getByTestId('task-submit-button').click();
    await expect(page).toHaveURL(/\/tasks$/);
    const savedGeneral = await prisma.task.findFirst({ where: { title: generalTaskTitle, createdById: seed.owner.id } });
    expect(savedGeneral?.matterId).toBeNull();
    if (savedGeneral) {
      await prisma.task.delete({ where: { id: savedGeneral.id } });
    }

    await page.goto('/deadlines?create=1');
    await expectShellReady(page);
    await page.getByRole('button', { name: 'إلغاء' }).click();
    await expect(page).toHaveURL(/\/deadlines$/);
  } finally {
    await cleanupSeed(seed);
  }
});

test('D2-R3-R06b: Multi-page 105-task print rejects equal-count swap and title-edit races without printing and succeeds on retry @once', async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  const runId = `d2r3-r06b-${randomUUID().slice(0, 6)}`;
  const seed = await createSeedOwner(runId);
  const prisma = getPrismaClient();

  interface PrintDomSnapshot {
    ready: string | null;
    headerText: string;
    items: Array<{ text: string; isDone: boolean; isOpen: boolean }>;
  }

  try {
    const cairoToday = getCairoTodayDateString();
    const todayDate = new Date(`${cairoToday}T00:00:00.000Z`);

    const matter = await prisma.matter.create({
      data: {
        fileCode: `R06B-${runId.toUpperCase()}`,
        title: `قضية طباعة متعددة الصفحات ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    seed.matterIds.push(matter.id);

    // HOME_TODAY_TASKS_ORDER_BY: dueTime asc, createdAt desc, id asc.
    // All dueTime=null; strictly staggered createdAt so D2R3R06-001..100 are page 1 and 101..105 are page 2.
    const totalTasks = 105;
    const baseMs = Date.now() - 10_000;
    const allMarkers = Array.from({ length: totalTasks }, (_, i) => `D2R3R06-${String(i + 1).padStart(3, '0')}`);

    await prisma.task.createMany({
      data: allMarkers.map((marker, idx) => ({
        matterId: matter.id,
        title: `${marker} — مهمة يومية متعددة الصفحات ${runId}`,
        dueDate: todayDate,
        dueTime: null,
        priority: 'NORMAL' as const,
        status: idx === totalTasks - 1 ? ('DONE' as const) : ('OPEN' as const),
        completedAt: idx === totalTasks - 1 ? new Date() : null,
        completedById: idx === totalTasks - 1 ? seed.owner.id : null,
        createdAt: new Date(baseMs - idx * 1000),
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      })),
    });

    const task001 = await prisma.task.findFirstOrThrow({
      where: { matterId: matter.id, title: { startsWith: 'D2R3R06-001 ' } },
      select: { id: true, title: true },
    });
    const task002 = await prisma.task.findFirstOrThrow({
      where: { matterId: matter.id, title: { startsWith: 'D2R3R06-002 ' } },
      select: { id: true, title: true },
    });
    const task105 = await prisma.task.findFirstOrThrow({
      where: { matterId: matter.id, title: { startsWith: 'D2R3R06-105 ' } },
      select: { id: true, title: true },
    });

    await page.addInitScript(() => {
      const w = window as unknown as {
        __printSnapshots?: Array<{
          ready: string | null;
          headerText: string;
          items: Array<{ text: string; isDone: boolean; isOpen: boolean }>;
        }>;
      };
      w.__printSnapshots = [];
      window.print = () => {
        const root = document.getElementById('printDay');
        const items = root
          ? Array.from(root.querySelectorAll('ul > li')).map((li) => {
              const text = (li.textContent ?? '').trim();
              return {
                text,
                isDone: text.includes('منجزة'),
                isOpen: text.includes('مفتوحة'),
              };
            })
          : [];
        w.__printSnapshots!.push({
          ready: root?.getAttribute('data-print-ready') ?? null,
          headerText: (root?.firstElementChild?.textContent ?? '').replace(/\s+/g, ' ').trim(),
          items,
        });
      };
    });

    const getPrintSnapshots = () =>
      page.evaluate(
        () =>
          ((window as unknown as { __printSnapshots?: PrintDomSnapshot[] }).__printSnapshots ?? []),
      );

    const printRequestUrls: string[] = [];
    page.on('request', (req) => {
      if (req.method() === 'GET' && req.url().includes('/api/home/print-tasks')) {
        printRequestUrls.push(req.url());
      }
    });

    const captureNormalizedPdf = async (fileName: string) => {
      await page.emulateMedia({ media: 'print' });
      try {
        const bytes = await page.pdf({ path: testInfo.outputPath(fileName), format: 'A4', printBackground: true });
        return normalizePdfText(extractPdfText(bytes));
      } finally {
        await page.emulateMedia({ media: 'screen' });
      }
    };

    const waitTwoFrames = () =>
      page.evaluate(
        () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
      );

    const assertAllMarkersOnce = (text: string, markers: string[]) => {
      for (const marker of markers) {
        const occurrences = text.split(marker).length - 1;
        expect(occurrences, `Expected marker ${marker} exactly once`).toBe(1);
      }
    };

    const refreshHome = async () => {
      const resPromise = page.waitForResponse(
        (res) =>
          res.url().includes('/api/home') &&
          !res.url().includes('print-tasks') &&
          res.request().method() === 'GET' &&
          res.status() === 200,
      );
      await page.getByTestId('home-refresh-button').click();
      await resPromise;
    };

    const printDay = page.locator('#printDay');
    const printError = page.getByTestId('home-print-error');
    const retryPrintButton = printError.getByRole('button', { name: /إعادة المحاولة/ });
    const progress = page.getByTestId('home-tasks-panel').getByRole('progressbar');

    await signInWithTotp(page, seed.owner);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    await expectShellReady(page);
    await expect(progress).toHaveAttribute('aria-valuemax', '105');
    await expect(progress).toHaveAttribute('aria-valuenow', '1');
    await expect(page.locator('[data-testid^="home-task-row-"]')).toHaveCount(50);

    // 1. Control print: 2 real GET requests (page=1&limit=100, page=2&limit=100), 105 items, sole DONE=D2R3R06-105
    await page.getByTestId('home-print-day-button').click();
    await expect.poll(async () => (await getPrintSnapshots()).length).toBe(1);
    expect(printRequestUrls.some((u) => u.includes('page=1') && u.includes('limit=100'))).toBe(true);
    expect(printRequestUrls.some((u) => u.includes('page=2') && u.includes('limit=100'))).toBe(true);
    await expect(page.locator('[data-testid^="home-task-row-"]')).toHaveCount(50);

    const snapsAfterControl = await getPrintSnapshots();
    const controlSnap = snapsAfterControl[0];
    expect(controlSnap.ready).toBe('complete');
    expect(controlSnap.headerText).toContain('1 / 105');
    expect(controlSnap.items).toHaveLength(105);
    expect(controlSnap.items.filter((i) => i.isDone)).toHaveLength(1);
    expect(controlSnap.items.filter((i) => i.isOpen)).toHaveLength(104);
    const controlJoined = controlSnap.items.map((i) => i.text).join('\n');
    assertAllMarkersOnce(controlJoined, allMarkers);
    expect(controlSnap.items.find((i) => i.text.includes('D2R3R06-105'))?.isDone).toBe(true);
    expect(controlSnap.items.find((i) => i.text.includes('D2R3R06-001'))?.isOpen).toBe(true);

    const controlPdf = await captureNormalizedPdf('r06b-control-105.pdf');
    expect(controlPdf).toContain('1 / 105');
    assertAllMarkersOnce(controlPdf, allMarkers);

    // 2. Race 1: Equal-count status swap (page-1 open -> DONE, page-2 DONE -> OPEN) while page=2 is held
    let page1Finished = false;
    let resolvePage2Held!: () => void;
    let page2Held = new Promise<void>((resolve) => {
      resolvePage2Held = resolve;
    });
    let releasePage2!: () => void;
    let page2Gate = new Promise<void>((resolve) => {
      releasePage2 = resolve;
    });
    let holdNextPage2 = true;

    const onPrintResponse = (res: { url: () => string; request: () => { method: () => string }; status: () => number }) => {
      if (
        res.request().method() === 'GET' &&
        res.url().includes('/api/home/print-tasks') &&
        res.url().includes('page=1') &&
        res.status() === 200
      ) {
        page1Finished = true;
      }
    };
    page.on('response', onPrintResponse);

    await page.route('**/api/home/print-tasks**', async (route) => {
      const url = route.request().url();
      if (holdNextPage2 && url.includes('page=2')) {
        holdNextPage2 = false;
        resolvePage2Held();
        await page2Gate;
      }
      await route.continue().catch(() => undefined);
    });

    try {
      const page2ResPromise = page.waitForResponse(
        (res) => res.url().includes('/api/home/print-tasks') && res.url().includes('page=2'),
      );
      await page.getByTestId('home-print-day-button').click();
      await page2Held;
      expect(page1Finished).toBe(true);

      await prisma.$transaction([
        prisma.task.update({
          where: { id: task001.id },
          data: {
            status: 'DONE',
            completedAt: new Date(),
            completedById: seed.owner.id,
            version: { increment: 1 },
          },
        }),
        prisma.task.update({
          where: { id: task105.id },
          data: {
            status: 'OPEN',
            completedAt: null,
            completedById: null,
            version: { increment: 1 },
          },
        }),
      ]);

      releasePage2();
      await page2ResPromise;
      await waitTwoFrames();

      await expect(printError).toBeVisible();
      await expect(printDay).toHaveAttribute('data-print-ready', 'incomplete');
      expect((await getPrintSnapshots()).length).toBe(1);

      // Retry after Race 1: succeeds once with D2R3R06-001 DONE and D2R3R06-105 OPEN
      await retryPrintButton.click();
      await expect.poll(async () => (await getPrintSnapshots()).length).toBe(2);

      const retrySnap = (await getPrintSnapshots())[1];
      expect(retrySnap.ready).toBe('complete');
      expect(retrySnap.headerText).toContain('1 / 105');
      expect(retrySnap.items).toHaveLength(105);
      expect(retrySnap.items.filter((i) => i.isDone)).toHaveLength(1);
      expect(retrySnap.items.filter((i) => i.isOpen)).toHaveLength(104);
      assertAllMarkersOnce(retrySnap.items.map((i) => i.text).join('\n'), allMarkers);
      expect(retrySnap.items.find((i) => i.text.includes('D2R3R06-001'))?.isDone).toBe(true);
      expect(retrySnap.items.find((i) => i.text.includes('D2R3R06-105'))?.isOpen).toBe(true);

      const retryPdf = await captureNormalizedPdf('r06b-retry-105.pdf');
      expect(retryPdf).toContain('1 / 105');
      assertAllMarkersOnce(retryPdf, allMarkers);

      // 3. Race 2: Equal-count title edit on page-1 task while page=2 is held
      page2Held = new Promise<void>((resolve) => {
        resolvePage2Held = resolve;
      });
      page2Gate = new Promise<void>((resolve) => {
        releasePage2 = resolve;
      });
      holdNextPage2 = true;
      page1Finished = false;

      const race2Page2Res = page.waitForResponse(
        (res) => res.url().includes('/api/home/print-tasks') && res.url().includes('page=2'),
      );
      await page.getByTestId('home-print-day-button').click();
      await page2Held;
      expect(page1Finished).toBe(true);

      await prisma.task.update({
        where: { id: task002.id },
        data: {
          title: `D2R3R06-002-EDITED — مهمة محدثة ${runId}`,
          version: { increment: 1 },
        },
      });

      releasePage2();
      await race2Page2Res;
      await waitTwoFrames();

      await expect(printError).toBeVisible();
      await expect(printDay).toHaveAttribute('data-print-ready', 'incomplete');
      expect((await getPrintSnapshots()).length).toBe(2);

      await retryPrintButton.click();
      await expect.poll(async () => (await getPrintSnapshots()).length).toBe(3);

      const race2Snap = (await getPrintSnapshots())[2];
      expect(race2Snap.ready).toBe('complete');
      const race2Joined = race2Snap.items.map((i) => i.text).join('\n');
      expect(race2Joined).toContain('D2R3R06-002-EDITED');
      expect(race2Joined).not.toMatch(/D2R3R06-002(?!-EDITED)/);
    } finally {
      page.off('response', onPrintResponse);
      releasePage2();
      await page.unroute('**/api/home/print-tasks**').catch(() => undefined);
    }

    // 4. Edge case (a): Network failure on page=2 (abort, no synthetic fulfillment) -> error, no print, retry succeeds
    let abortOnce = true;
    await page.route('**/api/home/print-tasks**', async (route) => {
      if (abortOnce && route.request().url().includes('page=2')) {
        abortOnce = false;
        await route.abort('failed');
        return;
      }
      await route.continue().catch(() => undefined);
    });
    try {
      await page.getByTestId('home-print-day-button').click();
      await expect(printError).toBeVisible();
      expect((await getPrintSnapshots()).length).toBe(3);
      await page.unroute('**/api/home/print-tasks**');
      await retryPrintButton.click();
      await expect.poll(async () => (await getPrintSnapshots()).length).toBe(4);
    } finally {
      await page.unroute('**/api/home/print-tasks**').catch(() => undefined);
    }

    // 5. Edge case (b): Hold page=2 while adding task 106 and refreshing Home -> stale callback must NOT print
    let resolveStaleHeld!: () => void;
    const staleHeld = new Promise<void>((resolve) => {
      resolveStaleHeld = resolve;
    });
    let releaseStale!: () => void;
    const staleGate = new Promise<void>((resolve) => {
      releaseStale = resolve;
    });
    let holdStalePage2 = true;
    await page.route('**/api/home/print-tasks**', async (route) => {
      if (holdStalePage2 && route.request().url().includes('page=2')) {
        holdStalePage2 = false;
        resolveStaleHeld();
        await staleGate;
      }
      await route.continue().catch(() => undefined);
    });
    try {
      await page.getByTestId('home-print-day-button').click();
      await staleHeld;

      await prisma.task.create({
        data: {
          matterId: matter.id,
          title: `D2R3R06-106 — مهمة مضافة أثناء الطباعة ${runId}`,
          dueDate: todayDate,
          dueTime: null,
          priority: 'NORMAL',
          status: 'OPEN',
          createdAt: new Date(baseMs - 105_000),
          createdById: seed.owner.id,
          updatedById: seed.owner.id,
        },
      });
      await refreshHome();
      await expect(progress).toHaveAttribute('aria-valuemax', '106');

      releaseStale();
      await waitTwoFrames();

      expect((await getPrintSnapshots()).length).toBe(4);
      await expect(printDay).toHaveAttribute('data-print-ready', 'incomplete');
      await page.emulateMedia({ media: 'print' });
      try {
        const warn = page.getByTestId('home-print-incomplete-warning');
        await expect(warn).toBeVisible();
        await expect(warn).toContainText('50');
        await expect(warn).toContainText('106');
      } finally {
        await page.emulateMedia({ media: 'screen' });
      }
    } finally {
      releaseStale();
      await page.unroute('**/api/home/print-tasks**').catch(() => undefined);
    }

    // 6. Edge case (c): Reduced-motion print succeeds cleanly with all 106 tasks
    await page.emulateMedia({ reducedMotion: 'reduce' });
    try {
      await page.getByTestId('home-print-day-button').click();
      await expect.poll(async () => (await getPrintSnapshots()).length).toBe(5);
      const reducedSnap = (await getPrintSnapshots())[4];
      expect(reducedSnap.ready).toBe('complete');
      expect(reducedSnap.headerText).toContain('1 / 106');
      expect(reducedSnap.items).toHaveLength(106);
      expect(reducedSnap.items.some((i) => i.text.includes('D2R3R06-106'))).toBe(true);
    } finally {
      await page.emulateMedia({ reducedMotion: 'no-preference' });
    }
  } finally {
    await cleanupSeed(seed);
  }
});

test('D2-R3-R01b: Nested Court mode history restores Court view, filters, selected day, scroll, and focus on real Back and Forward @mobile', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const runId = `d2r3-r01b-${randomUUID().slice(0, 6)}`;
  const seed = await createSeedOwner(runId);
  const prisma = getPrismaClient();

  try {
    const cairoToday = getCairoTodayDateString();
    const ym = cairoToday.slice(0, 7);
    const dayNum = Number(cairoToday.slice(8, 10));
    const anchorDate = dayNum === 1 ? `${ym}-02` : `${ym}-01`;
    const selectedDay = dayNum === 17 ? `${ym}-16` : `${ym}-17`;

    const court1 = await prisma.court.create({
      data: { name: `محكمة أولى تاريخ ${runId}`, createdById: seed.owner.id, updatedById: seed.owner.id },
    });
    const court2 = await prisma.court.create({
      data: { name: `محكمة ثانية تاريخ ${runId}`, createdById: seed.owner.id, updatedById: seed.owner.id },
    });
    seed.courtIds.push(court1.id, court2.id);

    const matter = await prisma.matter.create({
      data: {
        fileCode: `R01B-${runId.toUpperCase()}`,
        title: `قضية تنقل وضع المحكمة ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    seed.matterIds.push(matter.id);

    const proc1 = await prisma.proceeding.create({
      data: {
        matterId: matter.id,
        courtId: court1.id,
        instance: 'FIRST_INSTANCE',
        numberText: `181-${runId}`,
        yearLabel: '2026',
        registerType: 'مدني كلي',
        status: 'ACTIVE',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    const hearing = await prisma.hearing.create({
      data: {
        proceedingId: proc1.id,
        hearingDate: new Date(`${cairoToday}T00:00:00.000Z`),
        hearingTime: '10:30',
        status: 'SCHEDULED',
        purpose: `مرافعة متداخلة ${runId}`,
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    const openTask = await prisma.task.create({
      data: {
        matterId: matter.id,
        proceedingId: proc1.id,
        title: `مهمة مفتوحة لليوم المحدد ${runId}`,
        dueDate: new Date(`${selectedDay}T00:00:00.000Z`),
        priority: 'NORMAL',
        status: 'OPEN',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    const doneTask = await prisma.task.create({
      data: {
        matterId: matter.id,
        proceedingId: proc1.id,
        title: `مهمة منجزة لليوم المحدد ${runId}`,
        dueDate: new Date(`${selectedDay}T00:00:00.000Z`),
        priority: 'NORMAL',
        status: 'DONE',
        completedAt: new Date(),
        completedById: seed.owner.id,
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    const assertNoNestedReturnTo = (urlStr: string) => {
      const rt = new URL(urlStr).searchParams.get('returnTo') ?? '';
      expect(rt, `returnTo must not nest another returnTo: ${urlStr}`).not.toContain('returnTo=');
    };

    const assertFocusInContainer = async (containerSelector: string) => {
      const state = await page.evaluate((sel) => {
        const active = document.activeElement;
        const container = document.querySelector(sel);
        return {
          tag: active?.tagName ?? 'NONE',
          inside: Boolean(active && container && container.contains(active)),
        };
      }, containerSelector);
      expect(state.tag, 'Focus must not fall back to BODY').not.toBe('BODY');
      expect(state.inside, `Focus should be inside ${containerSelector}`).toBe(true);
    };

    await signInWithTotp(page, seed.owner);

    // Cycle 1: Select day -> scroll -> Court mode -> /result -> real Back/Forward/Back -> reload -> Exit
    await page.goto(`/agenda?view=month&anchorDate=${anchorDate}`);
    await expectShellReady(page);

    const dayCell = page.getByTestId(`agenda-month-day-${selectedDay}`);
    const panel = page.getByTestId('agenda-selected-day-panel');
    await expect(dayCell).toBeVisible();
    await dayCell.click();
    await expect(dayCell).toHaveAttribute('aria-pressed', 'true');
    await expect(panel.getByTestId(`agenda-item-task-${openTask.id}`)).toBeVisible();

    const savedScrollY = await page.evaluate(() => {
      const btn = document.querySelector<HTMLElement>('[data-testid="agenda-court-mode-button"]');
      const header = document.querySelector<HTMLElement>('[data-testid="app-header"]');
      const headerBottom = header ? header.getBoundingClientRect().height : 0;
      const btnDocTop = btn ? btn.getBoundingClientRect().top + window.scrollY : 0;
      const maxScroll = Math.max(0, document.documentElement.scrollHeight - window.innerHeight);
      const maxClickableScroll = btn ? Math.max(0, btnDocTop - headerBottom - 16) : maxScroll;
      const target = Math.floor(Math.min(260, maxScroll, maxClickableScroll));
      window.scrollTo({ top: target, behavior: 'instant' as ScrollBehavior });
      (window as unknown as { __r01bClickScrollY?: number }).__r01bClickScrollY = undefined;
      btn?.addEventListener(
        'click',
        () => {
          (window as unknown as { __r01bClickScrollY?: number }).__r01bClickScrollY = window.scrollY;
        },
        { capture: true, once: true },
      );
      return window.scrollY;
    });
    expect(savedScrollY).toBeGreaterThan(0);

    await page.getByTestId('agenda-court-mode-button').click();
    const clickScrollY = await page.evaluate(
      () => (window as unknown as { __r01bClickScrollY?: number }).__r01bClickScrollY ?? -1,
    );
    expect(clickScrollY).toBe(savedScrollY);
    const courtView = page.getByTestId('court-mode-view');
    const courtCard = courtView.getByTestId(`court-hearing-card-${hearing.id}`);
    await expect(courtView).toBeVisible();
    await expect(courtCard).toBeVisible();
    assertNoNestedReturnTo(page.url());

    await courtCard.locator('a[href*="/result"]').click();
    await expect(page).toHaveURL(new RegExp(`/hearings/${hearing.id}/result`));
    await expect(page.getByTestId('hearing-result-cancel-link')).toBeVisible();

    // Real Back (assert BEFORE any reload)
    await page.goBack();
    await expect(page).toHaveURL(/court=1/);
    const backUrl = new URL(page.url());
    expect(backUrl.searchParams.get('court')).toBe('1');
    expect(backUrl.searchParams.get('returnTo') ?? '').toContain(`selectedDate=${selectedDay}`);
    expect(backUrl.searchParams.get('anchorDate')).toBe(cairoToday);
    assertNoNestedReturnTo(page.url());
    await expect(courtView).toBeVisible();
    await expect(courtCard).toBeVisible();
    await expect(page.getByTestId(`agenda-month-day-${selectedDay}`)).toBeHidden();
    await assertFocusInContainer('[data-testid="court-mode-view"]');

    // Real Forward -> back to /result
    await page.goForward();
    await expect(page).toHaveURL(new RegExp(`/hearings/${hearing.id}/result`));
    await expect(page.getByTestId('hearing-result-cancel-link')).toBeVisible();

    // Real Back again -> Court mode visible BEFORE reload
    await page.goBack();
    await expect(courtView).toBeVisible();
    await expect(courtCard).toBeVisible();

    // Exit Court mode (no reload) -> original month URL, selected day, in-memory scroll, and useful focus restored
    await page.getByTestId('court-mode-exit-button').click();
    await expect(courtView).toBeHidden();
    const exitUrl = new URL(page.url());
    expect(exitUrl.searchParams.get('anchorDate')).toBe(anchorDate);
    expect(exitUrl.searchParams.get('selectedDate')).toBe(selectedDay);
    await expect(page.getByTestId(`agenda-month-day-${selectedDay}`)).toHaveAttribute('aria-pressed', 'true');
    await expect(panel.getByTestId(`agenda-item-task-${openTask.id}`)).toBeVisible();
    await expect
      .poll(() => page.evaluate((expected) => Math.abs(window.scrollY - expected), savedScrollY))
      .toBeLessThanOrEqual(80);
    const exitActiveTag = await page.evaluate(() => document.activeElement?.tagName ?? 'NONE');
    expect(exitActiveTag, 'Focus after exiting Court mode must not fall back to BODY').not.toBe('BODY');

    // Separate reload control: re-enter Court mode -> /result -> Back -> reload -> Court mode survives -> exit keeps selectedDay
    await page.getByTestId('agenda-court-mode-button').click();
    await expect(courtView).toBeVisible();
    await courtCard.locator('a[href*="/result"]').click();
    await expect(page).toHaveURL(new RegExp(`/hearings/${hearing.id}/result`));
    await page.goBack();
    await expect(courtView).toBeVisible();
    await page.reload();
    await expectShellReady(page);
    await expect(courtView).toBeVisible();
    await expect(courtCard).toBeVisible();
    assertNoNestedReturnTo(page.url());
    await page.getByTestId('court-mode-exit-button').click();
    await expect(courtView).toBeHidden();
    await expect(page.getByTestId(`agenda-month-day-${selectedDay}`)).toHaveAttribute('aria-pressed', 'true');

    // Cycle 2: Month with types=TASK, includeCompleted=true, courtId=court1 -> Court mode -> /result -> Back/Forward/Back -> Escape
    await page.goto(
      `/agenda?view=month&anchorDate=${anchorDate}&types=TASK&includeCompleted=true&courtId=${court1.id}`,
    );
    await expectShellReady(page);
    await page.getByTestId(`agenda-month-day-${selectedDay}`).click();
    await expect(page.getByTestId(`agenda-month-day-${selectedDay}`)).toHaveAttribute('aria-pressed', 'true');
    await expect(panel.getByTestId(`agenda-item-task-${doneTask.id}`)).toBeVisible();

    await page.getByTestId('agenda-court-mode-button').click();
    await expect(courtView).toBeVisible();
    await expect(courtCard).toBeVisible(); // Eligible hearing still shown despite types=TASK

    await courtCard.locator('a[href*="/result"]').click();
    await expect(page).toHaveURL(new RegExp(`/hearings/${hearing.id}/result`));
    await page.goBack();
    await expect(courtView).toBeVisible();
    await expect(courtCard).toBeVisible();
    await page.goForward();
    await expect(page).toHaveURL(new RegExp(`/hearings/${hearing.id}/result`));
    await page.goBack();
    await expect(courtView).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(courtView).toBeHidden();
    await expect(page.getByTestId(`agenda-month-day-${selectedDay}`)).toHaveAttribute('aria-pressed', 'true');
    const escActiveTag = await page.evaluate(() => document.activeElement?.tagName ?? 'NONE');
    expect(escActiveTag, 'Focus after Escape from Court mode must not fall back to BODY').not.toBe('BODY');
    const tools = page.getByTestId('agenda-tools-toggle');
    if (await tools.isVisible() && await tools.getAttribute('aria-expanded') === 'false') {
      await expect(page.getByTestId('agenda-active-filters')).toContainText('شامل المنتهي');
      await tools.click();
    }
    await expect(page.getByTestId('agenda-filter-type')).toHaveValue('TASK');
    await expect(page.getByRole('checkbox', { name: 'إظهار العناصر المنتهية' })).toBeChecked();
    await expect(page.getByTestId('agenda-filter-court')).toHaveValue(court1.id);

    // Fallback checks
    await page.goto('/agenda?court=1&anchorDate=invalid-date');
    await expectShellReady(page);
    await expect(courtView).toBeVisible();

    await page.goto('/agenda?court=1');
    await expectShellReady(page);
    await expect(courtView).toBeVisible();
    await page.getByTestId('court-mode-exit-button').click();
    await expect(courtView).toBeHidden();
    await expect(page.getByTestId('agenda-view')).toBeVisible();
  } finally {
    await cleanupSeed(seed);
  }
});

test('D2-R3-R03b: Contextual task and deadline return restores visible unobstructed focus and keyboard order on mobile, tablet, and desktop @once', async ({
  page,
}) => {
  test.setTimeout(150_000);
  const runId = `d2r3-r03b-${randomUUID().slice(0, 6)}`;
  const seed = await createSeedOwner(runId);
  const prisma = getPrismaClient();

  try {
    const cairoToday = getCairoTodayDateString();
    const court = await prisma.court.create({
      data: { name: `محكمة التركيز السياقي ${runId}`, createdById: seed.owner.id, updatedById: seed.owner.id },
    });
    seed.courtIds.push(court.id);

    const party = await prisma.party.create({
      data: {
        kind: 'PERSON',
        name: `موكل التركيز السياقي ${runId}`,
        nameNormalized: `موكل التركيز السياقي ${runId}`,
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
        version: 1,
      },
    });
    seed.partyIds.push(party.id);

    const matter = await prisma.matter.create({
      data: {
        fileCode: `R03B-${runId.toUpperCase()}`,
        title: `قضية التركيز السياقي ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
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
    seed.matterIds.push(matter.id);

    await prisma.proceeding.create({
      data: {
        matterId: matter.id,
        courtId: court.id,
        instance: 'FIRST_INSTANCE',
        numberText: `303-${runId}`,
        yearLabel: '2026',
        registerType: 'مدني كلي',
        status: 'ACTIVE',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    const assertFocusedAndUnobstructed = async (locator: ReturnType<typeof page.locator>) => {
      await expect(locator).toBeFocused();
      const metrics = await page.evaluate(() => {
        const active = document.activeElement as HTMLElement | null;
        if (!active || active.tagName === 'BODY') {
          return { ok: false, reason: 'activeElement is BODY or null' };
        }
        const rect = active.getBoundingClientRect();
        const vh = window.innerHeight;
        let headerBottom = 0;
        const header = document.querySelector<HTMLElement>('[data-testid="app-header"]');
        if (header) {
          let node: HTMLElement | null = header;
          let isStickyOrFixed = false;
          while (node) {
            const pos = window.getComputedStyle(node).position;
            if (pos === 'fixed' || pos === 'sticky') {
              isStickyOrFixed = true;
              break;
            }
            node = node.parentElement;
          }
          if (isStickyOrFixed) {
            const hr = header.getBoundingClientRect();
            if (hr.bottom > 0 && hr.top < vh) headerBottom = Math.max(0, hr.bottom);
          }
        }
        let bottomNavTop = vh;
        const bottomNav = document.querySelector<HTMLElement>('[data-testid="mobile-bottom-nav"]');
        if (bottomNav) {
          const style = window.getComputedStyle(bottomNav);
          const nr = bottomNav.getBoundingClientRect();
          if (
            style.display !== 'none' &&
            style.visibility !== 'hidden' &&
            nr.height > 0 &&
            (style.position === 'fixed' || style.position === 'sticky')
          ) {
            bottomNavTop = Math.min(vh, nr.top);
          }
        }
        return {
          ok: true,
          tag: active.tagName,
          top: rect.top,
          bottom: rect.bottom,
          height: rect.height,
          vh,
          headerBottom,
          bottomNavTop,
        };
      });
      expect(metrics.ok, metrics.reason).toBe(true);
      expect(metrics.height!).toBeGreaterThan(0);
      expect(metrics.top!).toBeGreaterThanOrEqual(Math.max(0, metrics.headerBottom! - 1));
      expect(metrics.bottom!).toBeLessThanOrEqual(Math.min(metrics.vh!, metrics.bottomNavTop! + 1));
    };

    const assertTabMovesIntoOrAfter = async (containerLocator: ReturnType<typeof page.locator>) => {
      const containerId = await containerLocator.getAttribute('data-testid');
      await page.keyboard.press('Tab');
      const tabResult = await page.evaluate((tid) => {
        const active = document.activeElement as HTMLElement | null;
        const container = tid ? document.querySelector(`[data-testid="${tid}"]`) : null;
        const inside = Boolean(active && container && container.contains(active));
        const follows = Boolean(
          active && container && (container.compareDocumentPosition(active) & Node.DOCUMENT_POSITION_FOLLOWING),
        );
        return {
          tag: active?.tagName ?? 'NONE',
          insideOrFollows: inside || follows,
        };
      }, containerId);
      expect(tabResult.tag).not.toBe('BODY');
      expect(tabResult.insideOrFollows).toBe(true);
    };

    await signInWithTotp(page, seed.owner);

    // 1. Mobile 390x844 — Task save from tasksDeadlines tab
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`/matters/${matter.id}`);
    await expectShellReady(page);
    await page.getByTestId('matter-tab-select').selectOption('tasksDeadlines');
    await expect(page.getByTestId('matter-tasks-deadlines-panel')).toBeVisible();

    await page.getByTestId('mobile-quick-add-button').click();
    await page.getByTestId('quick-add-sheet').getByRole('link', { name: 'مهمة' }).click();
    await expect(page).toHaveURL(new RegExp(`/tasks\\?.*matterId=${matter.id}`));

    const mobileTaskTitle = `مهمة جوال بتركيز سياقي ${runId}`;
    await page.getByTestId('task-title-input').fill(mobileTaskTitle);
    await page.getByTestId('task-submit-button').click();
    await expect(page).toHaveURL(new RegExp(`/matters/${matter.id}\\?tab=tasksDeadlines`));
    const createdTask = await prisma.task.findFirstOrThrow({
      where: { matterId: matter.id, title: mobileTaskTitle },
      select: { id: true },
    });
    expect(await prisma.task.count({ where: { matterId: matter.id, title: mobileTaskTitle } })).toBe(1);

    const taskCard = page.getByTestId(`task-card-${createdTask.id}`);
    await expect(taskCard).toBeVisible();
    await assertFocusedAndUnobstructed(taskCard);
    await assertTabMovesIntoOrAfter(taskCard);

    await page.goBack();
    await expect(page).not.toHaveURL(/\/tasks\?.*create=1/);

    // 2. Mobile 390x844 — Deadline DRAFT save from tasksDeadlines tab
    await page.goto(`/matters/${matter.id}?tab=tasksDeadlines`);
    await expectShellReady(page);
    await expect(page.getByTestId('matter-tasks-deadlines-panel')).toBeVisible();

    await page.getByTestId('mobile-quick-add-button').click();
    await page.getByTestId('quick-add-sheet').getByRole('link', { name: 'موعد قانوني جديد' }).click();
    await expect(page).toHaveURL(new RegExp(`/deadlines\\?.*matterId=${matter.id}`));

    const mobileDraftTitle = `موعد جوال بتركيز سياقي ${runId}`;
    await page.getByTestId('deadline-title-input').fill(mobileDraftTitle);
    await page.getByTestId('deadline-date-input').fill(cairoToday);
    await page.getByTestId('deadline-source-input').fill('قرار محكمة تجريبي');
    await page.getByTestId('save-deadline-draft-button').click();
    await expect(page).toHaveURL(new RegExp(`/matters/${matter.id}\\?tab=tasksDeadlines`));

    const createdDeadline = await prisma.deadline.findFirstOrThrow({
      where: { matterId: matter.id, title: mobileDraftTitle, status: 'DRAFT' },
      select: { id: true },
    });
    const deadlineCard = page.getByTestId(`deadline-card-${createdDeadline.id}`);
    await expect(deadlineCard).toBeVisible();
    await assertFocusedAndUnobstructed(deadlineCard);
    await assertTabMovesIntoOrAfter(deadlineCard);

    // 3. Mobile 390x844 — Clean cancel & validation retry & dirty cancel
    await page.getByTestId('mobile-quick-add-button').click();
    await page.getByTestId('quick-add-sheet').getByRole('link', { name: 'مهمة' }).click();
    await expect(page).toHaveURL(new RegExp(`/tasks\\?.*matterId=${matter.id}`));
    const taskCountBeforeCancels = await prisma.task.count({ where: { matterId: matter.id } });
    await page.getByRole('button', { name: 'إلغاء' }).click();
    await expect(page).toHaveURL(new RegExp(`/matters/${matter.id}\\?tab=tasksDeadlines`));
    await assertFocusedAndUnobstructed(page.getByTestId('matter-tab-select'));
    expect(await prisma.task.count({ where: { matterId: matter.id } })).toBe(taskCountBeforeCancels);

    await page.getByTestId('mobile-quick-add-button').click();
    await page.getByTestId('quick-add-sheet').getByRole('link', { name: 'مهمة' }).click();
    await expect(page.getByTestId('task-title-input')).toBeVisible();
    await page.getByTestId('task-submit-button').click();
    await expect(page.locator('#task-title-error')).toBeVisible();
    await expect(page).toHaveURL(/\/tasks\?/);

    const discardedTitle = `مسودة جوال ملغاة ${runId}`;
    await page.getByTestId('task-title-input').fill(discardedTitle);
    const dismissDlg = page.waitForEvent('dialog').then(async (d) => {
      await d.dismiss();
    });
    await page.getByRole('button', { name: 'إلغاء' }).click();
    await dismissDlg;
    await expect(page.getByTestId('task-title-input')).toHaveValue(discardedTitle);

    const acceptDlg = page.waitForEvent('dialog').then(async (d) => {
      await d.accept();
    });
    await page.getByRole('button', { name: 'إلغاء' }).click();
    await acceptDlg;
    await expect(page).toHaveURL(new RegExp(`/matters/${matter.id}\\?tab=tasksDeadlines`));
    await assertFocusedAndUnobstructed(page.getByTestId('matter-tab-select'));
    expect(await prisma.task.count({ where: { matterId: matter.id } })).toBe(taskCountBeforeCancels);

    // 4. Tablet 768x1024 — Non-default parties tab preserved
    await page.setViewportSize({ width: 768, height: 1024 });
    await page.goto(`/matters/${matter.id}`);
    await expectShellReady(page);
    await page.getByTestId('tab-parties').click();
    await expect(page.locator('#matter-tabpanel-parties')).toBeVisible();

    await page.getByTestId('mobile-quick-add-button').click();
    await page.getByTestId('quick-add-sheet').getByRole('link', { name: 'مهمة' }).click();
    await expect(page).toHaveURL(new RegExp(`/tasks\\?.*matterId=${matter.id}`));

    const tabletTaskTitle = `مهمة لوحي تبويب الأطراف ${runId}`;
    await page.getByTestId('task-title-input').fill(tabletTaskTitle);
    await page.getByTestId('task-submit-button').click();
    await expect(page).toHaveURL(new RegExp(`/matters/${matter.id}\\?tab=parties`));
    await expect(page.locator('#matter-tabpanel-parties')).toBeVisible();
    const tabletConfirm = page.getByTestId('matter-contextual-return-status');
    await assertFocusedAndUnobstructed(tabletConfirm);
    await assertTabMovesIntoOrAfter(tabletConfirm);

    // 5. Desktop 1440x900 — overview tab preserved + reduced-motion clean cancel
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`/matters/${matter.id}`);
    await expectShellReady(page);
    await expect(page.getByTestId('matter-overview-panel')).toBeVisible();

    await page.getByTestId('header-quick-add-button').click();
    await page.getByTestId('quick-add-sheet').getByRole('link', { name: 'مهمة' }).click();
    await expect(page).toHaveURL(new RegExp(`/tasks\\?.*matterId=${matter.id}`));

    const desktopTaskTitle = `مهمة مكتب نظرة عامة ${runId}`;
    await page.getByTestId('task-title-input').fill(desktopTaskTitle);
    await page.getByTestId('task-submit-button').click();
    await expect(page).toHaveURL(new RegExp(`/matters/${matter.id}$`));
    await expect(page.getByTestId('matter-overview-panel')).toBeVisible();
    await assertFocusedAndUnobstructed(page.getByTestId('matter-contextual-return-status'));

    await page.emulateMedia({ reducedMotion: 'reduce' });
    try {
      await page.getByTestId('header-quick-add-button').click();
      await page.getByTestId('quick-add-sheet').getByRole('link', { name: 'مهمة' }).click();
      await expect(page).toHaveURL(new RegExp(`/tasks\\?.*matterId=${matter.id}`));
      await page.getByRole('button', { name: 'إلغاء' }).click();
      await expect(page).toHaveURL(new RegExp(`/matters/${matter.id}$`));
      await assertFocusedAndUnobstructed(page.getByTestId('tab-overview'));
    } finally {
      await page.emulateMedia({ reducedMotion: 'no-preference' });
    }

    // 6. Standalone controls
    await page.goto('/tasks?create=1');
    await expectShellReady(page);
    const standaloneTaskTitle = `مهمة مستقلة تركيز ${runId}`;
    await page.getByTestId('task-title-input').fill(standaloneTaskTitle);
    await page.getByTestId('task-submit-button').click();
    await expect(page).toHaveURL(/\/tasks$/);
    const standalone = await prisma.task.findFirst({ where: { title: standaloneTaskTitle, createdById: seed.owner.id } });
    expect(standalone?.matterId).toBeNull();
    if (standalone) {
      await prisma.task.delete({ where: { id: standalone.id } });
    }

    await page.goto('/deadlines?create=1');
    await expectShellReady(page);
    await page.getByRole('button', { name: 'إلغاء' }).click();
    await expect(page).toHaveURL(/\/deadlines$/);
  } finally {
    await cleanupSeed(seed);
  }
});

// ============================================================================
// Round 4 (R03c): Truthful contextual return linkage & focus regressions
// ============================================================================

async function assertR03cFocusedAndUnobstructed(
  page: import('@playwright/test').Page,
  locator: import('@playwright/test').Locator,
) {
  await expect(locator).toBeFocused();
  const metrics = await page.evaluate(() => {
    const active = document.activeElement as HTMLElement | null;
    if (!active || active.tagName === 'BODY') {
      return { ok: false, reason: 'activeElement is BODY or null' };
    }
    const rect = active.getBoundingClientRect();
    const vh = window.innerHeight;
    let headerBottom = 0;
    const header = document.querySelector<HTMLElement>('[data-testid="app-header"]');
    if (header) {
      let node: HTMLElement | null = header;
      let isStickyOrFixed = false;
      while (node) {
        const pos = window.getComputedStyle(node).position;
        if (pos === 'fixed' || pos === 'sticky') {
          isStickyOrFixed = true;
          break;
        }
        node = node.parentElement;
      }
      if (isStickyOrFixed) {
        const hr = header.getBoundingClientRect();
        if (hr.bottom > 0 && hr.top < vh) headerBottom = Math.max(0, hr.bottom);
      }
    }
    let bottomNavTop = vh;
    const bottomNav = document.querySelector<HTMLElement>('[data-testid="mobile-bottom-nav"]');
    if (bottomNav) {
      const style = window.getComputedStyle(bottomNav);
      const nr = bottomNav.getBoundingClientRect();
      if (
        style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        nr.height > 0 &&
        (style.position === 'fixed' || style.position === 'sticky')
      ) {
        bottomNavTop = Math.min(vh, nr.top);
      }
    }
    return {
      ok: true,
      top: rect.top,
      bottom: rect.bottom,
      height: rect.height,
      vh,
      headerBottom,
      bottomNavTop,
    };
  });
  expect(metrics.ok, metrics.reason).toBe(true);
  expect(metrics.height!).toBeGreaterThan(0);
  expect(metrics.top!).toBeGreaterThanOrEqual(Math.max(0, metrics.headerBottom! - 1));
  expect(metrics.bottom!).toBeLessThanOrEqual(Math.min(metrics.vh!, metrics.bottomNavTop! + 1));
}

async function assertR03cTabMovesIntoOrAfter(
  page: import('@playwright/test').Page,
  containerLocator: import('@playwright/test').Locator,
) {
  const containerTestId = await containerLocator.getAttribute('data-testid');
  await page.keyboard.press('Tab');
  const tabResult = await page.evaluate((tid) => {
    const active = document.activeElement as HTMLElement | null;
    const container = tid ? document.querySelector(`[data-testid="${tid}"]`) : null;
    const inside = Boolean(active && container && container.contains(active));
    const follows = Boolean(
      active && container && (container.compareDocumentPosition(active) & Node.DOCUMENT_POSITION_FOLLOWING),
    );
    return {
      tag: active?.tagName ?? 'NONE',
      insideOrFollows: inside || follows,
    };
  }, containerTestId);
  expect(tabResult.tag).not.toBe('BODY');
  expect(tabResult.insideOrFollows).toBe(true);
}

async function seedR03cMatters(seed: ScopedSeed, tag: string) {
  const prisma = getPrismaClient();
  const party = await prisma.party.create({
    data: {
      kind: 'PERSON',
      name: `موكل سياق الربط ${tag}`,
      nameNormalized: `موكل سياق الربط ${tag}`,
      createdById: seed.owner.id,
      updatedById: seed.owner.id,
      version: 1,
    },
  });
  seed.partyIds.push(party.id);

  const matterA = await prisma.matter.create({
    data: {
      fileCode: `2026-041-${tag}`,
      title: `قضية الأصل أ ${tag}`,
      kind: 'LITIGATION',
      status: 'ACTIVE',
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
  const matterB = await prisma.matter.create({
    data: {
      fileCode: `PX-0002-${tag}`,
      title: `قضية بديلة ب ${tag}`,
      kind: 'LITIGATION',
      status: 'ACTIVE',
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
  seed.matterIds.push(matterA.id, matterB.id);
  return { party, matterA, matterB };
}

function getR03cViewportSpec(projectName: string) {
  if (projectName === 'mobile-390') {
    return {
      isMobile: true,
      tab: 'tasksDeadlines' as const,
      quickAddTestId: 'mobile-quick-add-button',
      returnTabRegex: (matterId: string) => new RegExp(`/matters/${matterId}\\?tab=tasksDeadlines$`),
    };
  }
  if (projectName === 'tablet-768') {
    return {
      isMobile: false,
      tab: 'overview' as const,
      quickAddTestId: 'mobile-quick-add-button',
      returnTabRegex: (matterId: string) => new RegExp(`/matters/${matterId}$`),
    };
  }
  return {
    isMobile: false,
    tab: 'overview' as const,
    quickAddTestId: 'header-quick-add-button',
    returnTabRegex: (matterId: string) => new RegExp(`/matters/${matterId}$`),
  };
}

async function runR03cParameterizedScenario(
  page: import('@playwright/test').Page,
  testInfo: import('@playwright/test').TestInfo,
  scenario: 'same-a-task' | 'general-task' | 'other-b-task' | 'other-b-deadline',
) {
  const tag = `r03c-${scenario.replace(/[^a-z0-9]/gi, '').slice(0, 6)}-${randomUUID().slice(0, 6)}`;
  const seed = await createSeedOwner(tag);
  const prisma = getPrismaClient();
  const vp = getR03cViewportSpec(testInfo.project.name);

  try {
    const cairoToday = getCairoTodayDateString();
    const { matterA, matterB } = await seedR03cMatters(seed, tag);
    const titleMarker = `R03C-${scenario.toUpperCase()}-${tag}`;
    const itemTitle = `${titleMarker} — سجل اختبار سياقي`;

    await signInWithTotp(page, seed.owner);
    await page.goto(`/matters/${matterA.id}`);
    await expectShellReady(page);

    if (vp.isMobile) {
      await page.getByTestId('matter-tab-select').selectOption('tasksDeadlines');
      await expect(page.getByTestId('matter-tasks-deadlines-panel')).toBeVisible();
    } else {
      await expect(page.getByTestId('matter-overview-panel')).toBeVisible();
    }

    const isDeadline = scenario === 'other-b-deadline';
    await page.getByTestId(vp.quickAddTestId).click();
    await page
      .getByTestId('quick-add-sheet')
      .getByRole('link', { name: isDeadline ? 'موعد قانوني جديد' : 'مهمة' })
      .click();

    await expect(page).toHaveURL(new RegExp(`/${isDeadline ? 'deadlines' : 'tasks'}\\?.*matterId=${matterA.id}`));

    if (isDeadline) {
      await expect(page.getByTestId('deadline-matter-select')).toHaveValue(matterA.id);
      await page.getByTestId('deadline-matter-select').selectOption(matterB.id);
      await page.getByTestId('deadline-title-input').fill(itemTitle);
      await page.getByTestId('deadline-date-input').fill(cairoToday);
      await page.getByTestId('deadline-source-input').fill(`مصدر قانوني اختباري ${tag}`);
      await page.getByTestId('save-deadline-draft-button').click();
    } else {
      await expect(page.getByTestId('task-matter-select')).toHaveValue(matterA.id);
      if (scenario === 'general-task') {
        await page.getByTestId('task-matter-select').selectOption('');
        await expect(page.getByTestId('task-matter-unlinked-warning')).toBeVisible();
      } else if (scenario === 'other-b-task') {
        await page.getByTestId('task-matter-select').selectOption(matterB.id);
      }
      await page.getByTestId('task-title-input').fill(itemTitle);
      await page.getByTestId('task-submit-button').click();
    }

    await expect(page).toHaveURL(vp.returnTabRegex(matterA.id));
    if (vp.isMobile) {
      await expect(page.getByTestId('matter-tasks-deadlines-panel')).toBeVisible();
    } else {
      await expect(page.getByTestId('matter-overview-panel')).toBeVisible();
    }

    // Independent DB readback across ALL matters (including matterId: null)
    let savedId = '';
    if (isDeadline) {
      const rows = await prisma.deadline.findMany({
        where: { title: itemTitle, createdById: seed.owner.id },
        select: { id: true, matterId: true, status: true, confirmedAt: true },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]!.matterId).toBe(matterB.id);
      expect(rows[0]!.status).toBe('DRAFT');
      expect(rows[0]!.confirmedAt).toBeNull();
      expect(await prisma.deadline.count({ where: { matterId: matterA.id, title: itemTitle } })).toBe(0);
      savedId = rows[0]!.id;
    } else {
      const rows = await prisma.task.findMany({
        where: { title: itemTitle, createdById: seed.owner.id },
        select: { id: true, matterId: true, status: true },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0]!.status).toBe('OPEN');
      if (scenario === 'same-a-task') {
        expect(rows[0]!.matterId).toBe(matterA.id);
      } else if (scenario === 'general-task') {
        expect(rows[0]!.matterId).toBeNull();
        expect(await prisma.task.count({ where: { matterId: matterA.id, title: itemTitle } })).toBe(0);
      } else {
        expect(rows[0]!.matterId).toBe(matterB.id);
        expect(await prisma.task.count({ where: { matterId: matterA.id, title: itemTitle } })).toBe(0);
      }
      savedId = rows[0]!.id;
    }

    // Verify unobstructed focus + confirmation text + Tab order BEFORE any scroll/focus
    const statusBanner = page.getByTestId('matter-contextual-return-status');
    const assertNoLeakAndNoMisleading = (text: string) => {
      expect(text).not.toContain('ربطها بهذا الملف');
      expect(text).not.toContain('هذا الملف');
      expect(text).not.toContain(matterB.fileCode);
      expect(text).not.toContain(matterB.title);
      expect(text).not.toContain(matterB.id);
    };

    if (scenario === 'same-a-task' && vp.isMobile) {
      const card = page.getByTestId(`task-card-${savedId}`);
      await expect(card).toBeVisible();
      await assertR03cFocusedAndUnobstructed(page, card);
      await expect(statusBanner).toHaveCount(0);
      await assertR03cTabMovesIntoOrAfter(page, card);
    } else {
      await assertR03cFocusedAndUnobstructed(page, statusBanner);
      const bannerText = (await statusBanner.innerText()).replace(/\s+/g, ' ').trim();
      if (scenario === 'same-a-task') {
        expect(bannerText).toContain('تم حفظ المهمة الجديدة وربطها بهذا الملف.');
      } else if (scenario === 'general-task') {
        expect(bannerText).toContain('تم حفظ المهمة كمهمة عامة للمكتب.');
        assertNoLeakAndNoMisleading(bannerText);
      } else if (scenario === 'other-b-task') {
        expect(bannerText).toContain('تم حفظ المهمة وربطها بملف آخر.');
        assertNoLeakAndNoMisleading(bannerText);
      } else {
        expect(bannerText).toContain('تم حفظ مسودة الموعد القانوني في ملف آخر، وتحتاج إلى المراجعة والاعتماد.');
        assertNoLeakAndNoMisleading(bannerText);
      }
      await assertR03cTabMovesIntoOrAfter(page, statusBanner);
    }

    // Back control creates no duplicate DB row and does not reopen a consumed create intent
    await page.goBack();
    await expect(page).not.toHaveURL(/\/(tasks|deadlines)\?.*create=1/);
    if (isDeadline) {
      expect(await prisma.deadline.count({ where: { title: itemTitle, createdById: seed.owner.id } })).toBe(1);
    } else {
      expect(await prisma.task.count({ where: { title: itemTitle, createdById: seed.owner.id } })).toBe(1);
    }
  } finally {
    await prisma.task.deleteMany({ where: { createdById: seed.owner.id, matterId: null } });
    await cleanupSeed(seed);
  }
}

test('D2-R4-R03c: Contextual task save keeping matter A confirms linkage accurately @responsive', async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  await runR03cParameterizedScenario(page, testInfo, 'same-a-task');
});

test('D2-R4-R03c: Contextual task save choosing general office task confirms unlinked general task @responsive', async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  await runR03cParameterizedScenario(page, testInfo, 'general-task');
});

test('D2-R4-R03c: Contextual task save reassigned to matter B confirms other-file linkage without leaking B @responsive', async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  await runR03cParameterizedScenario(page, testInfo, 'other-b-task');
});

test('D2-R4-R03c: Contextual legal deadline draft reassigned to matter B confirms other-file draft review notice @responsive', async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  await runR03cParameterizedScenario(page, testInfo, 'other-b-deadline');
});

test('D2-R4-R03c: Contextual return controls cover same-A deadline, A->B->A switch, validation retry, cancel/discard, repeated mixed outcomes, session clear, and standalone @once', async ({
  page,
}) => {
  test.setTimeout(180_000);
  const tag = `r03c-ctrl-${randomUUID().slice(0, 6)}`;
  const seed = await createSeedOwner(tag);
  const prisma = getPrismaClient();

  try {
    const cairoToday = getCairoTodayDateString();
    const { matterA, matterB } = await seedR03cMatters(seed, tag);
    const statusBanner = page.getByTestId('matter-contextual-return-status');

    await signInWithTotp(page, seed.owner);
    await page.setViewportSize({ width: 1440, height: 900 });

    // 1. Same-A legal deadline DRAFT from overview -> exact same-file draft notice
    await page.goto(`/matters/${matterA.id}`);
    await expectShellReady(page);
    await page.getByTestId('header-quick-add-button').click();
    await page.getByTestId('quick-add-sheet').getByRole('link', { name: 'موعد قانوني جديد' }).click();
    await expect(page.getByTestId('deadline-matter-select')).toHaveValue(matterA.id);
    const sameADeadlineOverview = `R03C-DEADLINE-OV-${tag}`;
    await page.getByTestId('deadline-title-input').fill(sameADeadlineOverview);
    await page.getByTestId('deadline-date-input').fill(cairoToday);
    await page.getByTestId('deadline-source-input').fill(`مصدر محكمة أ ${tag}`);
    await page.getByTestId('save-deadline-draft-button').click();
    await expect(page).toHaveURL(new RegExp(`/matters/${matterA.id}$`));
    await assertR03cFocusedAndUnobstructed(page, statusBanner);
    await expect(statusBanner).toContainText(
      'تم حفظ مسودة الموعد القانوني في هذا الملف، وتحتاج إلى المراجعة والاعتماد.',
    );

    // Same-A legal deadline DRAFT from tasksDeadlines -> focuses visible deadline-card-*
    await page.getByTestId('tab-tasks-deadlines').click();
    await expect(page.getByTestId('matter-tasks-deadlines-panel')).toBeVisible();
    await page.getByTestId('header-quick-add-button').click();
    await page.getByTestId('quick-add-sheet').getByRole('link', { name: 'موعد قانوني جديد' }).click();
    await expect(page.getByTestId('deadline-matter-select')).toHaveValue(matterA.id);
    const sameADeadlineTab = `R03C-DEADLINE-TAB-${tag}`;
    await page.getByTestId('deadline-title-input').fill(sameADeadlineTab);
    await page.getByTestId('deadline-date-input').fill(cairoToday);
    await page.getByTestId('deadline-source-input').fill(`مصدر تبويب المهام ${tag}`);
    await page.getByTestId('save-deadline-draft-button').click();
    await expect(page).toHaveURL(new RegExp(`/matters/${matterA.id}\\?tab=tasksDeadlines$`));
    const savedTabDeadline = await prisma.deadline.findFirstOrThrow({
      where: { matterId: matterA.id, title: sameADeadlineTab, status: 'DRAFT' },
      select: { id: true },
    });
    const deadlineCard = page.getByTestId(`deadline-card-${savedTabDeadline.id}`);
    await expect(deadlineCard).toBeVisible();
    await assertR03cFocusedAndUnobstructed(page, deadlineCard);

    // 2. Switch A -> B -> A before saving task -> matterId === A + same-matter notice
    await page.goto(`/matters/${matterA.id}`);
    await expectShellReady(page);
    await page.getByTestId('header-quick-add-button').click();
    await page.getByTestId('quick-add-sheet').getByRole('link', { name: 'مهمة' }).click();
    await expect(page.getByTestId('task-matter-select')).toHaveValue(matterA.id);
    await page.getByTestId('task-matter-select').selectOption(matterB.id);
    await expect(page.getByTestId('task-matter-select')).toHaveValue(matterB.id);
    await page.getByTestId('task-matter-select').selectOption(matterA.id);
    await expect(page.getByTestId('task-matter-select')).toHaveValue(matterA.id);
    const switchTaskTitle = `R03C-SWITCH-ABA-${tag}`;
    await page.getByTestId('task-title-input').fill(switchTaskTitle);
    await page.getByTestId('task-submit-button').click();
    await expect(page).toHaveURL(new RegExp(`/matters/${matterA.id}$`));
    const switchTask = await prisma.task.findFirstOrThrow({
      where: { title: switchTaskTitle, createdById: seed.owner.id },
      select: { matterId: true },
    });
    expect(switchTask.matterId).toBe(matterA.id);
    await assertR03cFocusedAndUnobstructed(page, statusBanner);
    await expect(statusBanner).toContainText('تم حفظ المهمة الجديدة وربطها بهذا الملف.');

    // 3. Validation failure (empty title) then valid save to B -> stays open on error, succeeds with other-file notice
    await page.getByTestId('header-quick-add-button').click();
    await page.getByTestId('quick-add-sheet').getByRole('link', { name: 'مهمة' }).click();
    await page.getByTestId('task-matter-select').selectOption(matterB.id);
    await page.getByTestId('task-submit-button').click();
    await expect(page.locator('#task-title-error')).toBeVisible();
    await expect(page).toHaveURL(/\/tasks\?/);
    const retryOtherTitle = `R03C-RETRY-B-${tag}`;
    await page.getByTestId('task-title-input').fill(retryOtherTitle);
    await page.getByTestId('task-submit-button').click();
    await expect(page).toHaveURL(new RegExp(`/matters/${matterA.id}$`));
    await assertR03cFocusedAndUnobstructed(page, statusBanner);
    await expect(statusBanner).toContainText('تم حفظ المهمة وربطها بملف آخر.');
    expect(await prisma.task.count({ where: { matterId: matterB.id, title: retryOtherTitle } })).toBe(1);

    // 4. Clean cancel & dirty cancel (dismiss keeps draft, accept returns with 0 new rows and NO success banner)
    const countBeforeCancels = await prisma.task.count({ where: { createdById: seed.owner.id } });
    await page.getByTestId('header-quick-add-button').click();
    await page.getByTestId('quick-add-sheet').getByRole('link', { name: 'مهمة' }).click();
    await page.getByRole('button', { name: 'إلغاء' }).click();
    await expect(page).toHaveURL(new RegExp(`/matters/${matterA.id}$`));
    await expect(statusBanner).toHaveCount(0);
    await assertR03cFocusedAndUnobstructed(page, page.getByTestId('tab-overview'));

    await page.getByTestId('header-quick-add-button').click();
    await page.getByTestId('quick-add-sheet').getByRole('link', { name: 'مهمة' }).click();
    const discardedTitle = `R03C-DISCARD-${tag}`;
    await page.getByTestId('task-title-input').fill(discardedTitle);
    const dismissDlg = page.waitForEvent('dialog').then(async (d) => {
      await d.dismiss();
    });
    await page.getByRole('button', { name: 'إلغاء' }).click();
    await dismissDlg;
    await expect(page.getByTestId('task-title-input')).toHaveValue(discardedTitle);
    const acceptDlg = page.waitForEvent('dialog').then(async (d) => {
      await d.accept();
    });
    await page.getByRole('button', { name: 'إلغاء' }).click();
    await acceptDlg;
    await expect(page).toHaveURL(new RegExp(`/matters/${matterA.id}$`));
    await expect(statusBanner).toHaveCount(0);
    expect(await prisma.task.count({ where: { createdById: seed.owner.id } })).toBe(countBeforeCancels);

    // 5. Repeated mixed outcomes in one session (general -> other B -> same A) with MutationObserver
    const startStaleObserver = () =>
      page.evaluate(() => {
        const w = window as unknown as { __r03cBadNotices?: string[]; __r03cObs?: MutationObserver };
        w.__r03cBadNotices = [];
        w.__r03cObs?.disconnect();
        const root = document.querySelector('main') ?? document.body;
        const check = () => {
          const banner = document.querySelector('[data-testid="matter-contextual-return-status"]');
          const txt = (banner?.textContent ?? '').replace(/\s+/g, ' ').trim();
          if (txt.includes('ربطها بهذا الملف')) w.__r03cBadNotices!.push(txt);
        };
        const obs = new MutationObserver(check);
        obs.observe(root, { childList: true, subtree: true, characterData: true });
        w.__r03cObs = obs;
      });
    const stopStaleObserver = () =>
      page.evaluate(() => {
        const w = window as unknown as { __r03cBadNotices?: string[]; __r03cObs?: MutationObserver };
        w.__r03cObs?.disconnect();
        return w.__r03cBadNotices ?? [];
      });

    // General save
    await page.getByTestId('header-quick-add-button').click();
    await page.getByTestId('quick-add-sheet').getByRole('link', { name: 'مهمة' }).click();
    await startStaleObserver();
    await page.getByTestId('task-matter-select').selectOption('');
    await page.getByTestId('task-title-input').fill(`R03C-SEQ-GEN-${tag}`);
    await page.getByTestId('task-submit-button').click();
    await expect(page).toHaveURL(new RegExp(`/matters/${matterA.id}$`));
    await expect(statusBanner).toContainText('تم حفظ المهمة كمهمة عامة للمكتب.');
    expect(await stopStaleObserver()).toEqual([]);

    // Other-matter B save
    await page.getByTestId('header-quick-add-button').click();
    await page.getByTestId('quick-add-sheet').getByRole('link', { name: 'مهمة' }).click();
    await startStaleObserver();
    await page.getByTestId('task-matter-select').selectOption(matterB.id);
    await page.getByTestId('task-title-input').fill(`R03C-SEQ-B-${tag}`);
    await page.getByTestId('task-submit-button').click();
    await expect(page).toHaveURL(new RegExp(`/matters/${matterA.id}$`));
    await expect(statusBanner).toContainText('تم حفظ المهمة وربطها بملف آخر.');
    expect(await stopStaleObserver()).toEqual([]);

    // Same-matter A save
    await page.getByTestId('header-quick-add-button').click();
    await page.getByTestId('quick-add-sheet').getByRole('link', { name: 'مهمة' }).click();
    await page.getByTestId('task-title-input').fill(`R03C-SEQ-A-${tag}`);
    await page.getByTestId('task-submit-button').click();
    await expect(page).toHaveURL(new RegExp(`/matters/${matterA.id}$`));
    await expect(statusBanner).toContainText('تم حفظ المهمة الجديدة وربطها بهذا الملف.');

    // 6. Session-end clears active contextual return banner
    await page.evaluate(() => {
      window.dispatchEvent(new Event('lawoffice:session-ended'));
    });
    await expect(statusBanner).toHaveCount(0);

    // 7. Standalone controls unchanged
    await page.goto('/tasks?create=1');
    await expectShellReady(page);
    const standaloneTitle = `R03C-STANDALONE-${tag}`;
    await page.getByTestId('task-title-input').fill(standaloneTitle);
    await page.getByTestId('task-submit-button').click();
    await expect(page).toHaveURL(/\/tasks$/);
    const standalone = await prisma.task.findFirst({ where: { title: standaloneTitle, createdById: seed.owner.id } });
    expect(standalone?.matterId).toBeNull();

    await page.goto('/deadlines?create=1');
    await expectShellReady(page);
    await page.getByRole('button', { name: 'إلغاء' }).click();
    await expect(page).toHaveURL(/\/deadlines$/);
  } finally {
    await prisma.task.deleteMany({ where: { createdById: seed.owner.id, matterId: null } });
    await cleanupSeed(seed);
  }
});

test('T20-DR-01 & T20-DR-02: Home renders natural Arabic singular alerts and avoids crushed alert text at 200% text scaling', async ({
  page,
}) => {
  const seed = await createSeedOwner('t20-dr-alerts');
  const prisma = getPrismaClient();
  const tag = randomUUID().slice(0, 6);
  try {
    const matter = await prisma.matter.create({
      data: {
        fileCode: `LO-2026-DR-${tag}`,
        title: `ملف تنبيهات عربية ${tag}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });
    seed.matterIds.push(matter.id);

    await prisma.deadline.create({
      data: {
        matterId: matter.id,
        title: `ميعاد قانوني مسودة واحد ${tag}`,
        dueDate: new Date(`${formatCairoOffsetYmd(7)}T00:00:00.000Z`),
        source: 'إدخال يدوي للاختبار',
        status: 'DRAFT',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    await prisma.task.create({
      data: {
        matterId: matter.id,
        title: `مهمة متأخرة واحدة ${tag}`,
        dueDate: new Date(`${formatCairoOffsetYmd(-2)}T00:00:00.000Z`),
        priority: 'HIGH',
        status: 'OPEN',
        createdById: seed.owner.id,
        updatedById: seed.owner.id,
      },
    });

    await signInWithTotp(page, seed.owner);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/');
    await expectShellReady(page);

    const urgentPanel = page.getByTestId('home-urgent-panel');
    await expect(urgentPanel).toContainText('يوجد موعد قانوني واحد في حالة مسودة يحتاج إلى مراجعة واعتماد يدوي.');
    await expect(urgentPanel).toContainText('توجد مهمة واحدة متأخرة عن موعدها.');
    await expect(urgentPanel).not.toContainText('يوجد 1 موعداً قانونياً');
    await expect(urgentPanel).not.toContainText('يوجد 1 مهمة متأخرة');

    await page.addStyleTag({ content: 'html { font-size: 32px !important; }' });
    await page.evaluate(async () => {
      await document.fonts.ready;
    });
    await nextPaint(page);

    const alertWidths = await page.evaluate(() =>
      Array.from(document.querySelectorAll('[data-testid="home-urgent-alert-message"]')).map((el) =>
        Math.round(el.getBoundingClientRect().width)
      )
    );
    expect(alertWidths.length).toBeGreaterThanOrEqual(2);
    for (const w of alertWidths) {
      expect(w, 'Alert message must not collapse to a narrow 1-word-per-line column at 200%').toBeGreaterThanOrEqual(400);
    }
  } finally {
    await cleanupSeed(seed);
  }
});
