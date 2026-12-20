import { randomUUID } from 'node:crypto';
import { hashPassword } from 'better-auth/crypto';
import { test, expect } from '../helpers/t04-fixtures';
import { T04_COPY, T04_ROUTES, T04_TEST_IDS } from '../helpers/t04-constants';
import { cleanupTrackedFixtures, createValidatedTestPool } from '../helpers/test-db';

/**
 * T04-05 — loading and recoverable-error presentation states.
 *
 * OWNER `/` renders DiwanHomeView immediately via SSR and still exposes recoverable
 * error + retry when `/api/health/ready` fails. MAINTAINER `/` renders DashboardStatus
 * with loading indicator semantics during `/api/health/ready` retrieval and recovery on retry.
 */

async function createMaintainer(browser: import('@playwright/test').Browser) {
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

  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(T04_ROUTES.login);
  await page.locator('#email').fill(email);
  await page.locator('#password').fill(password);
  await page.getByRole('button', { name: 'تسجيل الدخول' }).click();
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

test.describe('presentation states during async retrieval and recovery @once', () => {
  test(
    'MAINTAINER loading indicator exposes status semantics during async retrieval @once',
    async ({ browser }) => {
      const m = await createMaintainer(browser);
      try {
        let resolveRoute: () => void = () => {};
        const holdPromise = new Promise<void>((resolve) => {
          resolveRoute = resolve;
        });

        await m.page.route('**/api/health/ready', async (route) => {
          await holdPromise;
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ status: 'ready', timestamp: new Date().toISOString() }),
          });
        });

        await m.page.goto(T04_ROUTES.home);

        const loading = m.page.getByTestId(T04_TEST_IDS.loadingIndicator);
        await expect(loading).toBeVisible();
        await expect(loading).toHaveAttribute('role', 'status');
        await expect(loading).toHaveAttribute('aria-busy', 'true');
        await expect(loading).toHaveAttribute('aria-label', T04_COPY.loadingLabel);

        resolveRoute();

        await expect(loading).toBeHidden();
        await expect(m.page.getByTestId(T04_TEST_IDS.emptyState)).toBeVisible();
      } finally {
        await m.cleanup();
      }
    }
  );

  test(
    'OWNER home renders SSR immediately and recovers from /api/health/ready error on retry @once',
    async ({ t04Page: page }) => {
      let shouldFail = true;

      await page.route('**/api/health/ready', async (route) => {
        if (shouldFail) {
          await route.fulfill({
            status: 500,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Internal Server Error' }),
          });
        } else {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ status: 'ready', timestamp: new Date().toISOString() }),
          });
        }
      });

      await page.goto(T04_ROUTES.home);

      const error = page.getByTestId(T04_TEST_IDS.errorContainer);
      await expect(error).toBeVisible();
      await expect(error).toHaveAttribute('role', 'alert');

      const retry = page.getByTestId(T04_TEST_IDS.errorRetryButton);
      await expect(retry).toBeVisible();
      await expect(retry).toHaveText(T04_COPY.errorRetry);

      shouldFail = false;
      await retry.click();

      await expect(error).toBeHidden();
      await expect(page.getByTestId(T04_TEST_IDS.dashboardHome)).toBeVisible();
    }
  );

  test(
    'MAINTAINER recoverable error renders Arabic copy, retry, and recovers on click @once',
    async ({ browser }) => {
      const m = await createMaintainer(browser);
      try {
        let shouldFail = true;

        await m.page.route('**/api/health/ready', async (route) => {
          if (shouldFail) {
            await route.fulfill({
              status: 500,
              contentType: 'application/json',
              body: JSON.stringify({ error: 'Internal Server Error' }),
            });
          } else {
            await route.fulfill({
              status: 200,
              contentType: 'application/json',
              body: JSON.stringify({ status: 'ready', timestamp: new Date().toISOString() }),
            });
          }
        });

        await m.page.goto(T04_ROUTES.home);

        const error = m.page.getByTestId(T04_TEST_IDS.errorContainer);
        await expect(error).toBeVisible();
        await expect(error).toHaveAttribute('role', 'alert');

        const retry = m.page.getByTestId(T04_TEST_IDS.errorRetryButton);
        await expect(retry).toBeVisible();
        await expect(retry).toHaveText(T04_COPY.errorRetry);

        shouldFail = false;
        await retry.click();

        await expect(error).toBeHidden();
        await expect(m.page.getByTestId(T04_TEST_IDS.emptyState)).toBeVisible();
      } finally {
        await m.cleanup();
      }
    }
  );
});
