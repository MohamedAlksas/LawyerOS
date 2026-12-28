import { randomUUID } from 'node:crypto';
import type { Browser, Page } from '@playwright/test';
import { hashPassword } from 'better-auth/crypto';
import { test, expect } from '../helpers/t04-fixtures';
import { revokeAllSessionsForUser } from '../helpers/t04-auth';
import {
  T04_COPY,
  T04_ROUTES,
  T04_SW_EXACT_ALLOWED_PATHS,
  T04_TEST_IDS,
} from '../helpers/t04-constants';
import { expectShellReady } from '../helpers/t04-layout';
import { cleanupTrackedFixtures, createValidatedTestPool } from '../helpers/test-db';

/**
 * T04-05b — Permanent homepage reliability & presentation-state contract.
 *
 * `/` renders authorized SSR data directly without probing `/api/health/ready`
 * or any substitute probe in the browser. Genuine initial SSR failures are
 * exercised via the test-only `x-test-home-ssr-fault: overview_error` seam
 * (inert outside `NODE_ENV === 'test'` + `LAWOFFICE_ALLOW_HOME_SSR_FAULT_SEAM=1`).
 */

type ReadinessFaultMode = '403' | '503' | 'abort' | '302-manifest';

const READINESS_FAULT_MODES: readonly ReadinessFaultMode[] = [
  '403',
  '503',
  'abort',
  '302-manifest',
];

async function createMaintainer(browser: Browser) {
  const { pool } = createValidatedTestPool();
  const maintainerId = randomUUID();
  const email = `t04.pres.mnt.${maintainerId.slice(0, 8)}@office.test`;
  const password = `MntP04!${maintainerId.slice(0, 8)}`;
  const hashed = await hashPassword(password);

  await pool.query(
    'INSERT INTO "user" (id, name, email, "emailVerified", role, "twoFactorEnabled", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, $4, false, NOW(), NOW())',
    [maintainerId, 'مسؤول صيانة التقديم', email, 'MAINTAINER']
  );
  await pool.query(
    'INSERT INTO "account" (id, "userId", "providerId", "accountId", password, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, NOW(), NOW())',
    [randomUUID(), maintainerId, 'credential', maintainerId, hashed]
  );

  const context = await browser.newContext({ reducedMotion: 'reduce' });
  const page = await context.newPage();
  await page.goto(T04_ROUTES.login);
  await expect(page.locator('#email')).toBeEnabled();
  await page.locator('#email').fill(email);
  await page.locator('#password').fill(password);
  await page.getByRole('button', { name: 'دخول', exact: true }).click();
  await page.waitForURL((url) => url.pathname !== T04_ROUTES.login);

  return {
    page,
    cleanup: async () => {
      await context.close();
      await cleanupTrackedFixtures(pool, { userIds: [maintainerId] });
      await pool.end();
    },
  };
}

async function installReadinessFaultTracker(page: Page, mode: ReadinessFaultMode) {
  const counts = {
    healthReady: 0,
    healthLive: 0,
    fetchManifest: 0,
    homeApi: 0,
  };

  const onRequest = (req: import('@playwright/test').Request) => {
    const pathname = new URL(req.url()).pathname;
    const resourceType = req.resourceType();
    if (pathname === '/api/health/ready') counts.healthReady += 1;
    if (pathname === '/api/health/live') counts.healthLive += 1;
    if (
      pathname === '/manifest.webmanifest' &&
      (resourceType === 'fetch' || resourceType === 'xhr')
    ) {
      counts.fetchManifest += 1;
    }
    if (pathname === '/api/home') counts.homeApi += 1;
  };
  page.on('request', onRequest);

  const healthPattern = /\/api\/health\/(?:ready|live)(?:[/?]|$)/;
  await page.route(healthPattern, async (route) => {
    if (mode === '403') {
      await route.fulfill({
        status: 403,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Forbidden' }),
      });
    } else if (mode === '503') {
      await route.fulfill({
        status: 503,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'Service Unavailable' }),
      });
    } else if (mode === '302-manifest') {
      await route.fulfill({
        status: 302,
        headers: { location: '/manifest.webmanifest' },
        body: '',
      });
    } else {
      await route.abort('failed');
    }
  });

  return {
    counts,
    resetCounts: () => {
      counts.healthReady = 0;
      counts.healthLive = 0;
      counts.fetchManifest = 0;
      counts.homeApi = 0;
    },
    dispose: async () => {
      page.off('request', onRequest);
      await page.unroute(healthPattern).catch(() => {});
    },
  };
}

test.describe('permanent homepage independence & presentation states @once', () => {
  test.use({ reducedMotion: 'reduce' });

  test(
    'OWNER and MAINTAINER home never probe /api/health/ready across 403/503/abort/302 faults @once',
    async ({ browser, t04Page: ownerPage }) => {
      const ownerErrors: string[] = [];
      ownerPage.on('pageerror', (err) => ownerErrors.push(err.message));

      for (const mode of READINESS_FAULT_MODES) {
        const tracker = await installReadinessFaultTracker(ownerPage, mode);
        try {
          await ownerPage.goto(T04_ROUTES.home);
          const dashboard = ownerPage.getByTestId(T04_TEST_IDS.dashboardHome);
          await expect(dashboard).toBeVisible();
          await expect(ownerPage.getByTestId(T04_TEST_IDS.errorContainer)).toHaveCount(0);
          await expect(ownerPage.getByTestId(T04_TEST_IDS.loadingIndicator)).toHaveCount(0);
          await ownerPage.waitForLoadState('networkidle');
          await expect(dashboard).toBeVisible();
          await expect(ownerPage.getByTestId(T04_TEST_IDS.errorContainer)).toHaveCount(0);

          expect(tracker.counts, `OWNER mode=${mode}`).toEqual({
            healthReady: 0,
            healthLive: 0,
            fetchManifest: 0,
            homeApi: 0,
          });
        } finally {
          await tracker.dispose();
        }
      }
      expect(ownerErrors).toEqual([]);

      const m = await createMaintainer(browser);
      const maintainerErrors: string[] = [];
      m.page.on('pageerror', (err) => maintainerErrors.push(err.message));
      try {
        for (const mode of READINESS_FAULT_MODES) {
          const tracker = await installReadinessFaultTracker(m.page, mode);
          try {
            await m.page.goto(T04_ROUTES.home);
            const emptyState = m.page.getByTestId(T04_TEST_IDS.emptyState);
            await expect(emptyState).toBeVisible();
            await expect(m.page.getByTestId('dashboard-operations-link')).toBeVisible();
            await expect(m.page.getByTestId(T04_TEST_IDS.emptyStateSecurityAction)).toHaveCount(0);
            await expect(m.page.getByTestId('dashboard-documents-link')).toHaveCount(0);
            await expect(emptyState.locator('a[href="/matters"], a[href="/today"]')).toHaveCount(0);
            await expect(emptyState).not.toContainText('النظام متصل وجاهز');
            await expect(m.page.getByTestId(T04_TEST_IDS.errorContainer)).toHaveCount(0);
            await m.page.waitForLoadState('networkidle');

            expect(tracker.counts, `MAINTAINER mode=${mode}`).toEqual({
              healthReady: 0,
              healthLive: 0,
              fetchManifest: 0,
              homeApi: 0,
            });
          } finally {
            await tracker.dispose();
          }
        }
        expect(maintainerErrors).toEqual([]);
      } finally {
        await m.cleanup();
      }
    }
  );

  test(
    'genuine SSR overview failure via fault seam shows ErrorContainer, loading state on single retry, and recovers @once',
    async ({ t04Page: page }) => {
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      const ssrDocFaultRoute = (url: URL) => url.pathname === T04_ROUTES.home;
      await page.route(ssrDocFaultRoute, async (route) => {
        const req = route.request();
        if (req.resourceType() === 'document') {
          await route.continue({
            headers: {
              ...req.headers(),
              'x-test-home-ssr-fault': 'overview_error',
            },
          });
        } else {
          await route.continue();
        }
      });

      await page.goto(T04_ROUTES.home);
      await page.unroute(ssrDocFaultRoute).catch(() => {});

      const error = page.getByTestId(T04_TEST_IDS.errorContainer);
      await expect(error).toBeVisible();
      await expect(error).toHaveAttribute('role', 'alert');
      await expect(error).toContainText('تعذر تحميل بيانات لوحة المتابعة');

      const retry = page.getByTestId(T04_TEST_IDS.errorRetryButton);
      await expect(retry).toBeVisible();
      await expect(retry).toHaveText(T04_COPY.errorRetry);

      let homeApiCount = 0;
      let releaseHome!: () => void;
      const holdHome = new Promise<void>((resolve) => {
        releaseHome = resolve;
      });
      let markIntercepted!: () => void;
      const intercepted = new Promise<void>((resolve) => {
        markIntercepted = resolve;
      });
      let markSettled!: () => void;
      const settled = new Promise<void>((resolve) => {
        markSettled = resolve;
      });

      const homeApiPattern = (url: URL) => url.pathname === '/api/home';
      await page.route(homeApiPattern, async (route) => {
        homeApiCount += 1;
        markIntercepted();
        await holdHome;
        try {
          await route.continue();
        } finally {
          markSettled();
        }
      });

      try {
        await retry.click();
        await intercepted;

        const loading = page.getByTestId(T04_TEST_IDS.loadingIndicator);
        await expect(loading).toBeVisible();
        await expect(loading).toHaveAttribute('role', 'status');
        await expect(loading).toHaveAttribute('aria-busy', 'true');
        expect(homeApiCount).toBe(1);
      } finally {
        releaseHome();
        if (homeApiCount > 0) await settled;
        await page.unroute(homeApiPattern).catch(() => {});
      }

      await expect(error).toBeHidden();
      await expect(page.getByTestId(T04_TEST_IDS.loadingIndicator)).toBeHidden();
      const dashboard = page.getByTestId(T04_TEST_IDS.dashboardHome);
      await expect(dashboard).toBeVisible();
      const generatedAt = await dashboard.getAttribute('data-snapshot-generated-at');
      expect(generatedAt).toBeTruthy();
      expect(homeApiCount).toBe(1);
      expect(pageErrors).toEqual([]);
    }
  );

  test(
    'transient /api/home 503 preserves valid SSR overview, enforces single-flight retry guard, and updates timestamp on recovery @once',
    async ({ t04Page: page }) => {
      const pageErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      let mountHomeApiRequests = 0;
      const countMountRequests = (req: import('@playwright/test').Request) => {
        if (new URL(req.url()).pathname === '/api/home') mountHomeApiRequests += 1;
      };
      page.on('request', countMountRequests);

      await page.goto(T04_ROUTES.home);
      const dashboard = page.getByTestId(T04_TEST_IDS.dashboardHome);
      await expect(dashboard).toBeVisible();
      await page.waitForLoadState('networkidle');
      page.off('request', countMountRequests);
      expect(mountHomeApiRequests).toBe(0);

      const initialSnapshotIso = await dashboard.getAttribute('data-snapshot-generated-at');
      expect(initialSnapshotIso).toBeTruthy();
      const lastUpdatedTime = page.getByTestId('home-last-updated').locator('time');
      await expect(lastUpdatedTime).toHaveAttribute('datetime', initialSnapshotIso!);

      // Capture a genuine server-shaped ActionResult<HomeOverviewDTO> outside page routing
      const realRes = await page.request.get('/api/home');
      expect(realRes.ok()).toBe(true);
      const realPayload = await realRes.json();
      expect(realPayload?.success).toBe(true);
      const updatedIso = new Date(Date.parse(initialSnapshotIso!) + 15_000).toISOString();
      const updatedPayload = {
        ...realPayload,
        data: {
          ...realPayload.data,
          generatedAtIso: updatedIso,
        },
      };

      // 1. Fail manual refresh with HTTP 503 -> retain SSR overview + show non-blocking warning
      const homeApiPattern = (url: URL) => url.pathname === '/api/home';
      await page.route(
        homeApiPattern,
        async (route) => {
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({
              success: false,
              code: 'UNAVAILABLE',
              error: 'تعذر تحديث البيانات مؤقتاً.',
            }),
          });
        },
        { times: 1 }
      );

      await page.getByTestId('home-refresh-button').click();
      const refreshError = page.getByTestId('home-refresh-error');
      await expect(refreshError).toBeVisible();
      await expect(refreshError).toHaveAttribute('role', 'alert');
      await expect(refreshError).toContainText('آخر تحديث ناجح بتوقيت القاهرة');
      await expect(dashboard).toBeVisible();
      await expect(lastUpdatedTime).toHaveAttribute('datetime', initialSnapshotIso!);
      await expect(dashboard).toHaveAttribute('data-snapshot-generated-at', initialSnapshotIso!);

      // 2. Single-flight retry guard: rapid second click while in-flight sends exactly 1 /api/home call
      let retryRequestCount = 0;
      let releaseRetry!: () => void;
      const holdRetry = new Promise<void>((resolve) => {
        releaseRetry = resolve;
      });
      let markRetryIntercepted!: () => void;
      const retryIntercepted = new Promise<void>((resolve) => {
        markRetryIntercepted = resolve;
      });

      await page.route(homeApiPattern, async (route) => {
        retryRequestCount += 1;
        markRetryIntercepted();
        await holdRetry;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify(updatedPayload),
        });
      });

      const retryBtn = page.getByTestId('home-refresh-retry-button');
      const refreshBtn = page.getByTestId('home-refresh-button');
      try {
        await retryBtn.click();
        await retryIntercepted;
        await expect(retryBtn).toBeDisabled();
        await expect(refreshBtn).toBeDisabled();
        await retryBtn.click({ force: true });
        expect(retryRequestCount).toBe(1);
      } finally {
        releaseRetry();
      }

      await expect(refreshError).toBeHidden();
      await expect(dashboard).toBeVisible();
      await expect(dashboard).toHaveAttribute('data-snapshot-generated-at', updatedIso);
      await expect(lastUpdatedTime).toHaveAttribute('datetime', updatedIso);
      await page.unroute(homeApiPattern).catch(() => {});

      // 3. Aborting an in-flight refresh on unmount/navigation produces zero console/page errors
      let releaseUnmountReq!: () => void;
      const holdUnmountReq = new Promise<void>((resolve) => {
        releaseUnmountReq = resolve;
      });
      let markUnmountIntercepted!: () => void;
      const unmountIntercepted = new Promise<void>((resolve) => {
        markUnmountIntercepted = resolve;
      });
      await page.route(homeApiPattern, async (route) => {
        markUnmountIntercepted();
        await holdUnmountReq;
        await route.abort('aborted').catch(() => {});
      });
      try {
        await refreshBtn.click();
        await unmountIntercepted;
        await page.goto(T04_ROUTES.matters);
        await expectShellReady(page);
      } finally {
        releaseUnmountReq();
        await page.unroute(homeApiPattern).catch(() => {});
      }

      expect(pageErrors).toEqual([]);
    }
  );

  for (const status of [401, 403]) {
    test(`home denial ${status} with a valid session clears private data and offers one retry @once`,
      async ({ t04Page: page }) => {
        await page.goto(T04_ROUTES.home);
        await expectShellReady(page);
        const dashboard = page.getByTestId(T04_TEST_IDS.dashboardHome);
        await expect(dashboard).toHaveAttribute('data-snapshot-generated-at', /.+/);

        let requests = 0;
        await page.route((url) => url.pathname === '/api/home', async (route) => {
          requests += 1;
          if (requests === 1) {
            await route.fulfill({ status, contentType: 'text/plain', body: 'Denied' });
          } else {
            await route.continue();
          }
        });
        const checked = page.waitForResponse((res) =>
          new URL(res.url()).pathname === '/api/auth/view-session' && res.ok()
        );
        await page.getByTestId('home-refresh-button').click();
        await checked;
        const retry = dashboard.getByTestId(T04_TEST_IDS.errorRetryButton);
        await expect(retry).toBeVisible();
        await expect(dashboard).not.toHaveAttribute('data-snapshot-generated-at', /.+/);
        await expect(page.getByTestId('home-refresh-button')).toHaveCount(0);
        expect(requests).toBe(1);

        await retry.click();
        await expect(dashboard).toHaveAttribute('data-snapshot-generated-at', /.+/);
        await expect(page.getByTestId('home-refresh-button')).toBeVisible();
        await expect(retry).toHaveCount(0);
        expect(requests).toBe(2);
      }
    );
  }

  test(
    '401 auth failure on /api/home and /api/auth/view-session clears private overview and locks view @once',
    async ({ t04Page: page }) => {
      await page.goto(T04_ROUTES.home);
      await expectShellReady(page);
      const dashboard = page.getByTestId(T04_TEST_IDS.dashboardHome);
      await expect(dashboard).toBeVisible();

      await page.route(
        (url) => url.pathname === '/api/home',
        async (route) => {
          await route.fulfill({
            status: 401,
            contentType: 'application/json',
            body: JSON.stringify({
              success: false,
              code: 'UNAUTHENTICATED',
              error: 'انتهت الجلسة.',
            }),
          });
        }
      );
      await page.route(
        (url) => url.pathname === '/api/auth/view-session',
        async (route) => {
          await route.fulfill({
            status: 401,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'expired' }),
          });
        }
      );

      await page.getByTestId('home-refresh-button').click();
      await expect(page.getByTestId('protected-view-lock')).toBeVisible();
      await expect(dashboard).toBeHidden();
    }
  );

  test(
    'real revoked session clears private overview immediately and locks view @once',
    async ({ t04OwnerPage, t04Owner }) => {
      await t04OwnerPage.goto(T04_ROUTES.home);
      await expectShellReady(t04OwnerPage);
      const ownerDashboard = t04OwnerPage.getByTestId(T04_TEST_IDS.dashboardHome);
      await expect(ownerDashboard).toBeVisible();

      const revokedCount = await revokeAllSessionsForUser(t04Owner.id);
      expect(revokedCount).toBeGreaterThan(0);

      await t04OwnerPage.getByTestId('home-refresh-button').click();
      await expect(t04OwnerPage.getByTestId('protected-view-lock')).toBeVisible();
      await expect(ownerDashboard).toBeHidden();

      await t04OwnerPage.goto(T04_ROUTES.matters);
      await expect(t04OwnerPage).toHaveURL(/\/login/);
    }
  );

  test(
    '10 cold visits + 10 reloads + /matters deep link succeed with /api/health/ready blocked at 403 @once',
    async ({ browser, t04WorkerSession }, testInfo) => {
      test.setTimeout(120_000);
      const baseURL = testInfo.project.use.baseURL;
      let totalHealthReadyHits = 0;
      let totalMountHomeApiHits = 0;

      for (let i = 0; i < 10; i += 1) {
        const context = await browser.newContext({ baseURL, reducedMotion: 'reduce' });
        if (t04WorkerSession.storageState.cookies.length > 0) {
          await context.addCookies(t04WorkerSession.storageState.cookies);
        }
        const page = await context.newPage();
        const pageErrors: string[] = [];
        page.on('pageerror', (err) => pageErrors.push(err.message));
        const tracker = await installReadinessFaultTracker(page, '403');
        try {
          await page.goto(T04_ROUTES.home);
          await expect(page.getByTestId(T04_TEST_IDS.dashboardHome)).toBeVisible();
          await expect(page.getByTestId(T04_TEST_IDS.errorContainer)).toHaveCount(0);
          totalHealthReadyHits += tracker.counts.healthReady;
          totalMountHomeApiHits += tracker.counts.homeApi;
          expect(pageErrors, `cold visit ${i + 1}`).toEqual([]);

          if (i === 9) {
            for (let r = 0; r < 10; r += 1) {
              tracker.resetCounts();
              await page.reload();
              await expect(page.getByTestId(T04_TEST_IDS.dashboardHome)).toBeVisible();
              await expect(page.getByTestId(T04_TEST_IDS.errorContainer)).toHaveCount(0);
              totalHealthReadyHits += tracker.counts.healthReady;
              totalMountHomeApiHits += tracker.counts.homeApi;
              expect(pageErrors, `reload ${r + 1}`).toEqual([]);
            }

            await page.goto(T04_ROUTES.matters);
            await expect(page).toHaveURL(/\/matters(?:[/?]|$)/);
            await expectShellReady(page);
            totalHealthReadyHits += tracker.counts.healthReady;
            expect(pageErrors, 'deep link /matters').toEqual([]);
          }
        } finally {
          await tracker.dispose();
          await context.close();
        }
      }

      expect(totalHealthReadyHits).toBe(0);
      expect(totalMountHomeApiHits).toBe(0);
    }
  );
});

test.describe('OWNER homepage with active Service Worker @once', () => {
  test.use({ serviceWorkers: 'allow', reducedMotion: 'reduce' });

  test(
    'renders OWNER / cleanly under active /sw.js control and caches only exact v3 static allowlist @once',
    async ({ t04Page: page }) => {
      const pageErrors: string[] = [];
      const consoleErrors: string[] = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));
      page.on('console', (msg) => {
        if (msg.type() === 'error') consoleErrors.push(msg.text());
      });

      await page.goto(T04_ROUTES.home);
      const swScriptUrl = await page.evaluate(async () => {
        const reg = await navigator.serviceWorker.ready;
        return reg.active?.scriptURL ?? reg.installing?.scriptURL ?? reg.waiting?.scriptURL ?? '';
      });
      expect(swScriptUrl.endsWith('/sw.js')).toBe(true);

      await page.reload();
      await expect
        .poll(() =>
          page.evaluate(() => ({
            controlled: Boolean(navigator.serviceWorker.controller),
            scriptUrl: navigator.serviceWorker.controller?.scriptURL ?? '',
          }))
        )
        .toEqual({
          controlled: true,
          scriptUrl: expect.stringMatching(/\/sw\.js$/),
        });

      await expect(page.getByTestId(T04_TEST_IDS.dashboardHome)).toBeVisible();
      await expect(page.getByTestId(T04_TEST_IDS.errorContainer)).toHaveCount(0);

      const cacheAudit = await page.evaluate(
        async ({ allowlist }) => {
          const cacheNames = await caches.keys();
          const paths: string[] = [];
          let nonAllowlistedCount = 0;
          let privateOrApiCount = 0;

          for (const cacheName of cacheNames) {
            const cache = await caches.open(cacheName);
            const requests = await cache.keys();
            for (const req of requests) {
              const pathname = new URL(req.url).pathname;
              paths.push(pathname);
              if (!allowlist.includes(pathname)) nonAllowlistedCount += 1;
              if (
                pathname === '/' ||
                pathname.startsWith('/api/') ||
                pathname.startsWith('/login') ||
                pathname.startsWith('/verify') ||
                pathname.startsWith('/settings') ||
                pathname.startsWith('/reports') ||
                pathname.startsWith('/imports')
              ) {
                privateOrApiCount += 1;
              }
            }
          }

          return {
            cacheNames,
            paths: Array.from(new Set(paths)).sort(),
            nonAllowlistedCount,
            privateOrApiCount,
          };
        },
        { allowlist: [...T04_SW_EXACT_ALLOWED_PATHS] }
      );

      expect(cacheAudit.cacheNames).toEqual(['lawoffice-public-v3']);
      expect(cacheAudit.paths.length).toBe(T04_SW_EXACT_ALLOWED_PATHS.length);
      expect(cacheAudit.nonAllowlistedCount).toBe(0);
      expect(cacheAudit.privateOrApiCount).toBe(0);
      for (const p of cacheAudit.paths) {
        expect(T04_SW_EXACT_ALLOWED_PATHS).toContain(p);
      }

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
    }
  );
});
