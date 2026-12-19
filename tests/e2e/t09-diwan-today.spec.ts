import { randomUUID } from 'node:crypto';
import { test, expect, type Route } from '@playwright/test';
import { getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import { getCairoTodayDateString } from '@/lib/cairo-date';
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
import { expectNoPageOverflow, expectShellReady, expectTouchTarget, nextPaint } from '../helpers/t04-layout';
import { getCairoNowParts } from '@/components/productivity/diwan-today-helpers';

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
  ids: { h0001: string; h1130: string; h2359: string },
): string | null {
  if (minutes <= 1) return ids.h0001;
  if (minutes <= 11 * 60 + 30) return ids.h1130;
  if (minutes <= 23 * 60 + 59) return ids.h2359;
  return null;
}

test('R01: SSR before hydration and hydration parity never label expired 00:01 hearing as next @timezone @dst', async ({
  browser,
  page,
}, testInfo) => {
  const seed = await createSeedOwner(`t09-diwan-r01-ssr-${randomUUID().slice(0, 6)}`);
  const prisma = getPrismaClient();
  const runId = randomUUID().slice(0, 6);
  const cairoToday = getCairoTodayDateString();
  const timezoneId = testInfo.project.use.timezoneId ?? 'Africa/Cairo';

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

    const hearingDate = new Date(`${cairoToday}T00:00:00.000Z`);
    const h0001 = await prisma.hearing.create({
      data: {
        proceedingId: proc.id,
        hearingDate,
        hearingTime: '00:01',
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

    const scheduledIds = [h0001.id, h1130.id, h2359.id, hUntimed.id];
    const idTriple = { h0001: h0001.id, h1130: h1130.id, h2359: h2359.id };

    await signInWithTotp(page, seed.owner);
    const storageState = await page.context().storageState();

    // 1. Real SSR without JS: read data-snapshot-generated-at directly from SSR HTML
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
      const ssrGeneratedAt = await todayRoot.getAttribute('data-snapshot-generated-at');
      expect(ssrGeneratedAt).toBeTruthy();

      const ssrCairoParts = getCairoNowParts(new Date(ssrGeneratedAt!));
      const expectedSsrFeaturedId = expectedFeaturedIdForMinutes(ssrCairoParts.minutes, idTriple);

      for (const id of scheduledIds) {
        await expect(ssrPage.getByTestId(`agenda-item-hearing-${id}`)).toHaveCount(1);
        await expect(ssrPage.locator(`a[href="/hearings/${id}/result"]`).first()).toHaveCount(1);
      }
      await expect(ssrPage.getByTestId(`agenda-item-hearing-${hCompleted.id}`)).toHaveCount(0);
      await expect(ssrPage.locator(`a[href="/matters/${matter.id}"]`).first()).toHaveCount(1);
      await expect(
        ssrPage.getByTestId('agenda-unknown-time-group').getByTestId(`agenda-item-hearing-${hUntimed.id}`),
      ).toHaveCount(1);

      if (expectedSsrFeaturedId) {
        await expect(ssrPage.getByText('الجلسة القادمة', { exact: true })).toHaveCount(1);
        await expect(
          ssrPage.getByTestId(`agenda-item-hearing-${expectedSsrFeaturedId}`).getByText('الجلسة القادمة', { exact: true }),
        ).toHaveCount(1);
        for (const otherId of scheduledIds.filter((id) => id !== expectedSsrFeaturedId)) {
          await expect(
            ssrPage.getByTestId(`agenda-item-hearing-${otherId}`).getByText('الجلسة القادمة', { exact: true }),
          ).toHaveCount(0);
        }
      } else {
        await expect(ssrPage.getByText('الجلسة القادمة', { exact: true })).toHaveCount(0);
      }
    } finally {
      await ssrContext.close();
    }

    // 2. Hydrated /today parity + console/pageerror/hydration warning capture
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

    // 3. Verify clock transitions across 00:00, 00:01, 00:02, 09:00, 11:31, 23:59 Cairo
    const clockMatrix: Array<{ hhmmss: string; expectedId: string }> = [
      { hhmmss: '00:00:00', expectedId: h0001.id },
      { hhmmss: '00:01:00', expectedId: h0001.id },
      { hhmmss: '00:02:00', expectedId: h1130.id },
      { hhmmss: '09:00:00', expectedId: h1130.id },
      { hhmmss: '11:31:00', expectedId: h2359.id },
      { hhmmss: '23:59:00', expectedId: h2359.id },
    ];
    for (const step of clockMatrix) {
      const ctx = await browser.newContext({ storageState, timezoneId, locale: 'ar-EG' });
      const cPage = await ctx.newPage();
      try {
        await cPage.clock.install({ time: cairoLocalToUtcMsStrict(cairoToday, step.hhmmss) });
        await cPage.goto('/today');
        await expectShellReady(cPage);
        await expect(cPage.getByText('الجلسة القادمة', { exact: true })).toHaveCount(1);
        await expect(
          cPage.getByTestId(`agenda-item-hearing-${step.expectedId}`).getByText('الجلسة القادمة', { exact: true }),
        ).toHaveCount(1);
      } finally {
        await ctx.close();
      }
    }

    expect(runtimeErrors, `Runtime/hydration errors detected: ${runtimeErrors.join('; ')}`).toEqual([]);
  } finally {
    await cleanupSeed(seed);
  }
});

test('R01: Cairo midnight rollover suppresses stale next-hearing claim, handles failed refresh, and recovers on retry @timezone', async ({
  page,
}, testInfo) => {
  const seed = await createSeedOwner(`t09-diwan-r01-mid-${randomUUID().slice(0, 6)}`);
  const { hearing, matter, proc, cairoToday } = await seedSingleScheduledHearing(seed, '00:01');
  const baseUrl = testInfo.project.use.baseURL!;
  const matcher = (url: URL) => url.origin === new URL(baseUrl).origin && url.pathname === '/api/today';

  let activeHandler: ((route: Route) => Promise<void>) | null = null;
  const clearRoute = async () => {
    if (activeHandler) {
      await page.unroute(matcher, activeHandler).catch(() => undefined);
      activeHandler = null;
    }
  };

  try {
    await signInWithTotp(page, seed.owner);
    await page.clock.install({ time: cairoLocalToUtcMsStrict(cairoToday, '23:59:20') });
    await page.goto('/today');
    await expectShellReady(page);

    await expect(page.getByTestId(`agenda-item-hearing-${hearing.id}`)).toHaveCount(1);
    await expect(page.getByText('الجلسة القادمة')).toHaveCount(0);

    // 1. Delayed refresh across Cairo midnight (23:59:20 + 66s): stale UI appears immediately while refresh is held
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
    await page.clock.fastForward(66_000);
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

    // 3. Stale HTTP 200 (still returning yesterday's payload): stays stale, zero الجلسة القادمة, no request loop
    let stale200Calls = 0;
    activeHandler = async (route: Route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      stale200Calls += 1;
      const response = await route.fetch();
      await route.fulfill({ response });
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
    activeHandler = async (route: Route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      const response = await route.fetch();
      const body = (await response.json()) as Record<string, unknown>;
      emptyTodayPayload(body);
      await route.fulfill({ response, json: body });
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
    await page.clock.setSystemTime(cairoLocalToUtcMsStrict(nextYearJan1, '09:00:00'));
    await page.evaluate(() => {
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    });
    await (await boundaryWait).finished().catch(() => undefined);
    expect(boundaryCalls).toBe(1);
    await clearRoute();

    const cal = page.getByTestId('diwan-month-navigator');
    await expect(cal.locator(`a[href="/agenda?view=day&anchorDate=${cairoToday}"][aria-current="date"]`)).toHaveCount(0);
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
      const response = await route.fetch();
      const body = (await response.json()) as {
        data: {
          cairoToday: string;
          cairoTodayFormatted: string;
          agenda: {
            cairoToday: string;
            anchorDate: string;
            hearings: Array<Record<string, unknown>>;
            timedHearings: Array<Record<string, unknown>>;
            untimedHearings: Array<Record<string, unknown>>;
          };
        };
      };

      if (myIdx === 1) {
        firstReqStarted();
        // First retry: held at barrier with OLD date
        await lateOldBarrier;
        lateOldSettlePromise = route
          .fulfill({ response, json: body })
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

      // Second retry (superseding rollover): immediate NEW day with distinct hearing ID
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
      await route.fulfill({ response, json: body });
    };
    await page.route(matcher, activeHandler);

    // Trigger first (slow) manual retry, wait until it's in flight, then advance to nextYearJan2 so automatic rollover supersedes it
    await staleBanner.getByRole('button', { name: 'تحديث لليوم الحالي' }).click();
    await firstReqSeen;

    const fastRetryWait = page.waitForResponse(
      (r) => isExactSameOriginTodayGet(r.url(), r.request().method(), baseUrl) && r.status() === 200,
    );
    await page.clock.setSystemTime(cairoLocalToUtcMsStrict(nextYearJan2, '09:00:00'));
    await page.evaluate(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await (await fastRetryWait).finished();

    await expect(staleBanner).toHaveCount(0);
    await expect(page.getByTestId(`agenda-item-hearing-${newDayHearingId}`)).toHaveCount(1);
    await expect(page.getByTestId(`agenda-item-hearing-${hearing.id}`)).toHaveCount(0);
    await expect(page.locator('h1')).toContainText('أجندة اليوم');

    // Release late old response, await settlement, and prove it does NOT revert the newer day's hearing or re-introduce stale banner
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

test('R01a-1: Stale date context stays visible beside every stale hearing action when scrolled offscreen and settles late out-of-order responses @responsive @timezone', async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  const seed = await createSeedOwner(`t09-r01a1-${randomUUID().slice(0, 6)}`);
  const prisma = getPrismaClient();
  const runId = randomUUID().slice(0, 6);
  const fixedDate = '2026-12-19';
  const fixedDateObj = new Date(`${fixedDate}T00:00:00.000Z`);
  const baseUrl = testInfo.project.use.baseURL!;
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
        fileCode: `LO-2026-${runId}-R1A`,
        title: `ملف تنبيه البيانات القديمة ${runId}`,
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
      { width: 390, height: 844 },
      { width: 768, height: 1024 },
      { width: 1440, height: 1040 },
    ];

    for (const vp of viewports) {
      await page.setViewportSize(vp);
      await page.clock.install({ time: cairoLocalToUtcMsStrict(fixedDate, '09:00:00') });
      await page.goto('/today');
      await expectShellReady(page);

      for (const scale of ['100%', '200%'] as const) {
        await page.addStyleTag({
          content: `html { font-size: ${scale === '200%' ? '32px' : '16px'} !important; }`,
        });
        await page.evaluate(() => document.fonts.ready);
        await nextPaint(page);

        // Start already scrolled down to the untimed hearing BEFORE clock advances
        const untimedCard = page.getByTestId(`agenda-item-hearing-${hUntimed.id}`);
        await untimedCard.evaluate((el) => el.scrollIntoView({ block: 'center' }));
        await nextPaint(page);

        activeHandler = async (route: Route) => {
          if (route.request().method() !== 'GET') return route.fallback();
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
        await page.clock.setSystemTime(cairoLocalToUtcMsStrict('2027-01-01', '09:00:00'));
        await page.evaluate(() => {
          window.dispatchEvent(new Event('focus'));
          document.dispatchEvent(new Event('visibilitychange'));
        });
        await (await failWait).finished().catch(() => undefined);
        await clearRoute();

        // Check both 2nd timed hearing (h1130) and untimed hearing (hUntimed) scrolled so top banners are offscreen
        for (const targetHearingId of [h1130.id, hUntimed.id]) {
          const card = page.getByTestId(`agenda-item-hearing-${targetHearingId}`);
          const staleContext = card.getByTestId(`hearing-stale-context-${targetHearingId}`);
          if ((await staleContext.count()) > 0) {
            await staleContext.evaluate((el) => el.scrollIntoView({ block: 'center' }));
          } else {
            await card.evaluate((el) => el.scrollIntoView({ block: 'end' }));
          }
          await nextPaint(page);

          const resultLink = card.locator(`a[href="/hearings/${targetHearingId}/result"]`);
          await resultLink.focus();
          await card.evaluate((cardEl, hId: string) => {
            const header = document.querySelector('[data-testid="app-header"]');
            const nav = document.querySelector('[data-testid="mobile-bottom-nav"]');
            const headerPos = header?.parentElement ? getComputedStyle(header.parentElement).position : 'static';
            const headerBottom = header && (headerPos === 'fixed' || headerPos === 'sticky')
              ? header.getBoundingClientRect().bottom
              : 0;
            const navStyle = nav ? getComputedStyle(nav) : null;
            const footTop = nav && navStyle && navStyle.display !== 'none' && navStyle.position === 'fixed'
              ? nav.getBoundingClientRect().top
              : window.innerHeight;
            const staleEl = cardEl.querySelector(`[data-testid="hearing-stale-context-${hId}"]`);
            const actionEl = cardEl.querySelector(`a[href="/hearings/${hId}/result"]`);
            if (staleEl && actionEl) {
              const staleTop = staleEl.getBoundingClientRect().top;
              const actionBottom = actionEl.getBoundingClientRect().bottom;
              if (staleTop < headerBottom + 8 || actionBottom > footTop - 8) {
                window.scrollBy(0, staleTop - (headerBottom + 12));
              }
            }
          }, targetHearingId);
          await nextPaint(page);

          const bannerMetrics = await page.getByTestId('today-stale-date-banner').evaluate((el) => {
            const r = el.getBoundingClientRect();
            const header = document.querySelector('[data-testid="app-header"]');
            const headerPos = header?.parentElement ? getComputedStyle(header.parentElement).position : 'static';
            const headerBottom = header && (headerPos === 'fixed' || headerPos === 'sticky')
              ? header.getBoundingClientRect().bottom
              : 0;
            const canScrollBannerOffscreen =
              document.documentElement.scrollHeight - window.innerHeight >= r.bottom + window.scrollY - headerBottom;
            return { top: r.top, bottom: r.bottom, headerBottom, canScrollBannerOffscreen };
          });
          if (vp.height <= 900 && bannerMetrics.canScrollBannerOffscreen) {
            expect(bannerMetrics.bottom).toBeLessThanOrEqual(bannerMetrics.headerBottom + 2);
          }

          const cardVisibilityAudit = await card.evaluate(
            (cardEl, hId: string) => {
              const header = document.querySelector('[data-testid="app-header"]');
              const nav = document.querySelector('[data-testid="mobile-bottom-nav"]');
              const headerPos = header?.parentElement ? getComputedStyle(header.parentElement).position : 'static';
              const headerBottom = header && (headerPos === 'fixed' || headerPos === 'sticky')
                ? header.getBoundingClientRect().bottom
                : 0;
              const navStyle = nav ? getComputedStyle(nav) : null;
              const footTop = nav && navStyle && navStyle.display !== 'none' && navStyle.position === 'fixed'
                ? nav.getBoundingClientRect().top
                : window.innerHeight;

              const action = cardEl.querySelector(`a[href="/hearings/${hId}/result"]`) as HTMLElement | null;
              if (!action) return { ok: false, reason: 'missing action link' };

              const text = cardEl.textContent ?? '';
              const hasDate = text.includes('١٩ ديسمبر ٢٠٢٦');
              const hasStaleWarning = text.includes('ليست أجندة اليوم') || text.includes('بيانات ١٩ ديسمبر ٢٠٢٦');
              if (!hasDate || !hasStaleWarning) {
                return { ok: false, reason: `card missing inline stale date/warning context: ${text.slice(0, 120)}` };
              }

              // Measure all client rects of the stale warning context (multi-line safe)
              const staleContextEl = cardEl.querySelector(`[data-testid="hearing-stale-context-${hId}"]`);
              const searchRoot = staleContextEl ?? cardEl;
              const walker = document.createTreeWalker(searchRoot, NodeFilter.SHOW_TEXT);
              const warningRects: DOMRect[] = [];
              let node: Node | null;
              while ((node = walker.nextNode())) {
                const val = node.textContent ?? '';
                if (val.includes('ليست أجندة اليوم') || val.includes('بيانات ١٩ ديسمبر ٢٠٢٦')) {
                  const range = document.createRange();
                  range.selectNodeContents(node);
                  const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
                  warningRects.push(...rects);
                }
              }

              if (warningRects.length === 0) {
                return { ok: false, reason: 'could not measure stale warning text rects' };
              }

              const wTop = Math.min(...warningRects.map((r) => r.top));
              const wBottom = Math.max(...warningRects.map((r) => r.bottom));

              const aRect = action.getBoundingClientRect();
              const cx = aRect.left + aRect.width / 2;
              const cy = aRect.top + aRect.height / 2;
              const hit = document.elementFromPoint(cx, cy);
              const hitOk = hit === action || (hit !== null && action.contains(hit));

              const warningVisible = wTop >= headerBottom - 1 && wBottom <= footTop + 1;
              const actionVisible = aRect.bottom > headerBottom && aRect.top < footTop;

              return {
                ok: warningVisible && actionVisible && hitOk,
                reason: `warningVisible=${warningVisible} (wTop=${wTop.toFixed(1)}, wBottom=${wBottom.toFixed(1)}, headerBottom=${headerBottom.toFixed(1)}, footTop=${footTop.toFixed(1)}) actionVisible=${actionVisible} hitOk=${hitOk}`,
              };
            },
            targetHearingId,
          );
          expect(
            cardVisibilityAudit.ok,
            `Stale hearing ${targetHearingId} failed at ${vp.width}x${vp.height} (${scale}): ${cardVisibilityAudit.reason}`,
          ).toBe(true);
        }

        // Verify task and deadline cards also show stale context
        const taskCard = page.getByTestId(`agenda-item-task-${task.id}`);
        await expect(taskCard).toContainText('١٩ ديسمبر ٢٠٢٦');
        const deadlineCard = page.getByTestId(`agenda-item-deadline-${deadline.id}`);
        await expect(deadlineCard).toContainText('١٩ ديسمبر ٢٠٢٦');

        // Reset clock back to fixedDate for next scale/viewport
        await page.clock.setSystemTime(cairoLocalToUtcMsStrict(fixedDate, '09:00:00'));
        await page.goto('/today');
        await expectShellReady(page);
      }
    }

    // Verify clicking stale hearing action navigates to the exact real record ID
    await page.setViewportSize({ width: 1440, height: 1040 });
    await page.clock.setSystemTime(cairoLocalToUtcMsStrict('2027-01-01', '09:00:00'));
    activeHandler = async (route: Route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'offline' }) });
    };
    await page.route(matcher, activeHandler);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await expect(page.getByTestId('today-stale-date-banner')).toBeVisible();
    await clearRoute();

    await page
      .getByTestId(`agenda-item-hearing-${h0001.id}`)
      .locator(`a[href="/hearings/${h0001.id}/result"]`)
      .click();
    await expect(page).toHaveURL(new RegExp(`/hearings/${h0001.id}/result`));
  } finally {
    await clearRoute();
    await cleanupSeed(seed);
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
  test.setTimeout(120_000);
  const seed = await createSeedOwner(`t09-r01b1-${randomUUID().slice(0, 6)}`);
  const prisma = getPrismaClient();
  const runId = randomUUID().slice(0, 6);
  const fixedDate = '2026-12-19';
  const fixedDateObj = new Date(`${fixedDate}T00:00:00.000Z`);
  const baseUrl = testInfo.project.use.baseURL!;
  const matcher = (url: URL) => url.origin === new URL(baseUrl).origin && url.pathname === '/api/today';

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

    const authCtx = await browser.newContext({ locale: 'ar-EG', timezoneId: 'Africa/Cairo' });
    const authPage = await authCtx.newPage();
    await signInWithTotp(authPage, seed.owner);
    const storageState = await authCtx.storageState();
    await authCtx.close();

    // 1. Fixed day 2026-12-19 eligibility matrix (A=00:01, B=11:30, C=untimed)
    const eligibilitySteps: Array<{ hhmmss: string; expectedId: string | null }> = [
      { hhmmss: '00:00:00', expectedId: hA.id },
      { hhmmss: '00:01:00', expectedId: hA.id },
      { hhmmss: '00:02:00', expectedId: hB.id },
      { hhmmss: '09:00:00', expectedId: hB.id },
      { hhmmss: '11:30:00', expectedId: hB.id },
      { hhmmss: '11:31:00', expectedId: null },
    ];

    for (const step of eligibilitySteps) {
      const ctx = await browser.newContext({ storageState, locale: 'ar-EG' });
      const cPage = await ctx.newPage();
      const runtimeErrors: string[] = [];
      cPage.on('pageerror', (err) => runtimeErrors.push(err.message));
      cPage.on('console', (msg) => {
        if (msg.type() === 'error') runtimeErrors.push(msg.text());
      });

      try {
        const utcMs = cairoLocalToUtcMsStrict(fixedDate, step.hhmmss);
        await cPage.clock.install({ time: utcMs });
        await cPage.goto('/today');
        await expectShellReady(cPage);

        // Assert browser observed Cairo date/minute matches intended fixed step
        const observed = await cPage.evaluate(() => {
          const parts = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Africa/Cairo',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
            hourCycle: 'h23',
            numberingSystem: 'latn',
          }).formatToParts(new Date());
          const get = (t: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === t)?.value ?? '';
          return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
        });
        expect(observed).toBe(`${fixedDate} ${step.hhmmss.slice(0, 5)}`);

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
      const ctx = await browser.newContext({ storageState, locale: 'ar-EG' });
      const cPage = await ctx.newPage();
      try {
        await cPage.clock.install({ time: cairoLocalToUtcMsStrict(fixedDate, '23:59:00') });
        await cPage.goto('/today');
        await expectShellReady(cPage);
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

    // 2. Explicit-UTC DST and year-end transitions
    const transitions = [
      {
        label: 'spring-dst',
        beforeIso: '2027-04-29T21:59:59.000Z',
        afterIso: '2027-04-29T22:00:00.000Z',
        expectedBeforeDate: '2027-04-29',
        expectedAfterDate: '2027-04-30',
        expectRolloverRefresh: true,
      },
      {
        label: 'autumn-dst-repeated-hour',
        beforeIso: '2027-10-28T20:59:20.000Z',
        afterIso: '2027-10-28T21:00:26.000Z',
        expectedBeforeDate: '2027-10-28',
        expectedAfterDate: '2027-10-28',
        expectRolloverRefresh: false,
      },
      {
        label: 'autumn-dst-real-midnight',
        beforeIso: '2027-10-28T21:59:20.000Z',
        afterIso: '2027-10-28T22:00:26.000Z',
        expectedBeforeDate: '2027-10-28',
        expectedAfterDate: '2027-10-29',
        expectRolloverRefresh: true,
      },
      {
        label: 'year-end-2026-2027',
        beforeIso: '2026-12-31T21:59:20.000Z',
        afterIso: '2026-12-31T22:00:26.000Z',
        expectedBeforeDate: '2026-12-31',
        expectedAfterDate: '2027-01-01',
        expectRolloverRefresh: true,
      },
    ] as const;

    for (const tr of transitions) {
      const ctx = await browser.newContext({ storageState, locale: 'ar-EG' });
      const tPage = await ctx.newPage();
      let todayGetCount = 0;

      const trHandler = async (route: Route) => {
        if (route.request().method() !== 'GET') return route.fallback();
        todayGetCount += 1;
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'simulated' }),
        });
      };

      try {
        await tPage.clock.install({ time: Date.parse(tr.beforeIso) });
        await tPage.goto('/today');
        await expectShellReady(tPage);

        const cal = tPage.getByTestId('diwan-month-navigator');
        await expect(
          cal.locator(`a[href="/agenda?view=day&anchorDate=${tr.expectedBeforeDate}"][aria-current="date"]`),
        ).toHaveCount(1);

        await tPage.route(matcher, trHandler);
        await tPage.clock.setSystemTime(Date.parse(tr.afterIso));
        await tPage.evaluate(() => {
          window.dispatchEvent(new Event('focus'));
          document.dispatchEvent(new Event('visibilitychange'));
        });
        await nextPaint(tPage);

        if (tr.expectRolloverRefresh) {
          await expect.poll(() => todayGetCount).toBe(1);
          await expect(
            cal.locator(`a[href="/agenda?view=day&anchorDate=${tr.expectedAfterDate}"][aria-current="date"]`),
          ).toHaveCount(1);
          if (tr.expectedAfterDate === '2027-01-01') {
            await expect(cal.locator('h2')).toContainText('يناير ٢٠٢٧');
          }
        } else {
          // Repeated hour: same date 2027-10-28, 0 rollover requests after completed event cycle
          expect(todayGetCount).toBe(0);
          await expect(
            cal.locator(`a[href="/agenda?view=day&anchorDate=${tr.expectedAfterDate}"][aria-current="date"]`),
          ).toHaveCount(1);
        }
      } finally {
        await tPage.unroute(matcher, trHandler).catch(() => undefined);
        await ctx.close();
      }
    }
  } finally {
    await cleanupSeed(seed);
  }
});
