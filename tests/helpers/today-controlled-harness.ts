import { expect, type Page, type Route } from '@playwright/test';
import { getTodayOverview } from '@/modules/productivity';
import type { Actor } from '@/modules/identity/types';
import { expectShellReady, nextPaint } from './t04-layout';
import { cleanupTrackedFixtures, createValidatedTestPool, deleteAuditEventsForTest } from './test-db';
import { createIsolatedPrismaClient } from './isolated-next-server';
import { cleanupMatterFixtures, cleanupReferenceFixtures } from './matter-test-helper';
import { cleanupPartyFixtures } from './party-test-helper';

const CAIRO_PARTS_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Africa/Cairo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
  hourCycle: 'h23',
  numberingSystem: 'latn',
});

export function formatCairoDateTimeFromUtcMs(utcMs: number): string {
  const parts = CAIRO_PARTS_FORMATTER.formatToParts(new Date(utcMs));
  const get = (type: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === type)?.value ?? '';
  const hour = get('hour') === '24' ? '00' : get('hour');
  return `${get('year')}-${get('month')}-${get('day')} ${hour}:${get('minute')}`;
}

export function isSameOriginTodayGet(urlStr: string, method: string, baseUrl: string): boolean {
  if (method !== 'GET') return false;
  try {
    const parsed = new URL(urlStr);
    return parsed.origin === new URL(baseUrl).origin && parsed.pathname === '/api/today';
  } catch {
    return false;
  }
}

export interface LoadControlledTodayOptions {
  baseUrl: string;
  actor: Actor;
  beforeUtcMs: number;
  expectedBeforeDate: string;
  expectedTimezoneId: string;
  navigateDelayMs?: number;
  clockMode?: 'fixed' | 'installed';
}

/**
 * Loads `/today` with a deterministic fixed browser clock and a real PostgreSQL-backed
 * `getTodayOverview(actor, { now: new Date(beforeUtcMs) })` initial `/api/today` snapshot.
 */
export async function loadControlledTodayPage(page: Page, opts: LoadControlledTodayOptions): Promise<void> {
  const browserTz = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  expect(browserTz).toBe(opts.expectedTimezoneId);

  // Only the timer-only rollover case uses a ticking clock. Load at 23:49:20,
  // then pause at the fixed, known pre-midnight instant after hydration.
  if (opts.clockMode === 'installed') {
    await page.clock.install({ time: opts.beforeUtcMs - 10 * 60_000 });
  } else {
    await page.clock.setFixedTime(opts.beforeUtcMs);
  }

  const origin = new URL(opts.baseUrl).origin;
  const matcher = (url: URL) => url.origin === origin && url.pathname === '/api/today';
  let servedFixture = false;
  const initialHandler = async (route: Route) => {
    if (route.request().method() !== 'GET') {
      await route.fallback();
      return;
    }
    if (opts.navigateDelayMs && opts.navigateDelayMs > 0) {
      await new Promise((r) => setTimeout(r, opts.navigateDelayMs));
    }
    const data = await getTodayOverview(opts.actor, { now: new Date(opts.beforeUtcMs) });
    servedFixture = true;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ success: true, data }),
    });
  };

  await page.route(matcher, initialHandler);
  try {
    await page.goto('/today');
    await expectShellReady(page);

    await expect(
      page.locator(`[data-testid="today-view"][data-snapshot-date="${opts.expectedBeforeDate}"]`),
    ).toHaveCount(1);
    await expect(page.getByTestId('today-stale-date-banner')).toHaveCount(0);
    const refresh = page.getByTestId('today-refresh-button');
    await expect(refresh).toBeEnabled();

    // Same-day SSR has no automatic rollover GET. Exercise the real refresh
    // button and verify the controlled snapshot actually reached the DOM.
    if (!servedFixture) await refresh.click();
    await expect(page.getByTestId('today-view')).toHaveAttribute(
      'data-snapshot-generated-at', new Date(opts.beforeUtcMs).toISOString(),
    );
    expect(servedFixture).toBe(true);
    await expect(refresh).toBeEnabled();
    if (opts.clockMode === 'installed') await page.clock.pauseAt(opts.beforeUtcMs);

    const observedCairo = await page.evaluate(() => {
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
      const hour = get('hour') === '24' ? '00' : get('hour');
      return `${get('year')}-${get('month')}-${get('day')} ${hour}:${get('minute')}`;
    });
    expect(observedCairo).toBe(formatCairoDateTimeFromUtcMs(opts.beforeUtcMs));

    const cal = page.getByTestId('diwan-month-navigator');
    await expect(
      cal.locator(`a[href="/agenda?view=day&anchorDate=${opts.expectedBeforeDate}"][aria-current="date"]`),
    ).toHaveCount(1);
  } finally {
    await page.unroute(matcher, initialHandler).catch(() => undefined);
  }
}

export interface SettledTodayObserver {
  getCalls: () => number;
  getInFlight: () => number;
  waitForSettledCycle: (expectedCount: number) => Promise<void>;
  dispose: () => Promise<void>;
}

/**
 * Installs a deterministic `/api/today` route observer that tracks in-flight requests
 * and total calls, and verifies settled state after follow-up focus/visibility events.
 */
export async function installSettledTodayObserver(
  page: Page,
  baseUrl: string,
  responder: (route: Route, callIndex: number) => Promise<void>,
): Promise<SettledTodayObserver> {
  const origin = new URL(baseUrl).origin;
  const matcher = (url: URL) => url.origin === origin && url.pathname === '/api/today';
  let calls = 0;
  let inFlight = 0;
  const pending = new Set<Promise<void>>();

  const handler = async (route: Route) => {
    if (route.request().method() !== 'GET') {
      await route.fallback();
      return;
    }
    calls += 1;
    const idx = calls;
    inFlight += 1;
    const task = (async () => {
      try {
        await responder(route, idx);
      } finally {
        inFlight -= 1;
      }
    })();
    pending.add(task);
    try {
      await task;
    } finally {
      pending.delete(task);
    }
  };

  await page.route(matcher, handler);

  return {
    getCalls: () => calls,
    getInFlight: () => inFlight,
    waitForSettledCycle: async (expectedCount: number) => {
      await expect.poll(() => calls).toBe(expectedCount);
      await Promise.all(Array.from(pending));
      await expect.poll(() => inFlight).toBe(0);
      await nextPaint(page);

      await page.evaluate(() => {
        window.dispatchEvent(new Event('focus'));
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await nextPaint(page);
      await Promise.all(Array.from(pending));
      await expect.poll(() => inFlight).toBe(0);
      expect(calls).toBe(expectedCount);
    },
    dispose: async () => {
      await page.unroute(matcher, handler).catch(() => undefined);
      await Promise.all(Array.from(pending));
    },
  };
}

export async function cleanupControlledSeedWithFreshPool(seed: {
  ownerId: string;
  matterIds: string[];
  partyIds: string[];
  courtIds: string[];
  paperLocationIds: string[];
}): Promise<void> {
  const { pool } = createValidatedTestPool();
  const prisma = createIsolatedPrismaClient(pool);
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
    await deleteAuditEventsForTest(prisma, { userId: seed.ownerId });
    await prisma.idempotencyRecord.deleteMany({ where: { actorId: seed.ownerId } });
    await cleanupTrackedFixtures(pool, { userIds: [seed.ownerId] });
  } finally {
    await prisma.$disconnect().catch(() => undefined);
    await pool.end().catch(() => undefined);
  }
}
