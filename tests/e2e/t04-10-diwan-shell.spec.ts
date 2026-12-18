import { randomUUID } from 'node:crypto';
import { hashPassword } from 'better-auth/crypto';
import { test, expect } from '../helpers/t04-fixtures';
import { T04_ROUTES, T04_TEST_IDS } from '../helpers/t04-constants';
import { expectNoPageOverflow, expectShellReady } from '../helpers/t04-layout';
import { cleanupTrackedFixtures, createValidatedTestPool } from '../helpers/test-db';

/**
 * T04-10 — Diwan shell, tokens, responsive breakpoints, keyboard & role boundaries.
 *
 * Uses T04 project tags (@desktop, @tablet, @mobile, @once) so playwright.t04.config.ts
 * runs each assertion on its intended viewport project.
 */

test('diwan CSS tokens apply at root and inside dialog portals @desktop', async ({ t04Page: page }) => {
  await page.goto(T04_ROUTES.home);
  await expectShellReady(page);

  const rootTokens = await page.evaluate(() => {
    const styles = getComputedStyle(document.documentElement);
    return {
      canvas: styles.getPropertyValue('--diwan-canvas').trim().toLowerCase(),
      nav: styles.getPropertyValue('--diwan-nav').trim().toLowerCase(),
      action: styles.getPropertyValue('--diwan-action').trim().toLowerCase(),
      feature: styles.getPropertyValue('--diwan-feature').trim().toLowerCase(),
    };
  });

  expect(rootTokens).toEqual({
    canvas: '#f7f8f5',
    nav: '#102f2b',
    action: '#15594b',
    feature: '#174c41',
  });

  // Open command palette dialog portal and verify tokens resolve inside it
  await page.keyboard.press('Control+k');
  const dialog = page.getByRole('dialog');
  await expect(dialog).toBeVisible();

  const dialogTokens = await dialog.evaluate((el) => {
    const styles = getComputedStyle(el);
    return {
      canvas: styles.getPropertyValue('--diwan-canvas').trim().toLowerCase(),
      nav: styles.getPropertyValue('--diwan-nav').trim().toLowerCase(),
      action: styles.getPropertyValue('--diwan-action').trim().toLowerCase(),
      feature: styles.getPropertyValue('--diwan-feature').trim().toLowerCase(),
    };
  });

  expect(dialogTokens).toEqual(rootTokens);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
});

test('desktop 232px fixed pine rail renders with #102F2B background @desktop', async ({ t04Page: page }) => {
  await page.goto(T04_ROUTES.home);
  await expectShellReady(page);

  const sidebar = page.getByTestId(T04_TEST_IDS.desktopSidebar);
  await expect(sidebar).toBeVisible();

  const box = await sidebar.boundingBox();
  expect(box, 'Desktop sidebar must have a bounding box').not.toBeNull();
  expect(Math.abs(box!.width - 232), `Expected 232px rail, got ${box!.width}px`).toBeLessThanOrEqual(2);

  const styles = await sidebar.evaluate((el) => {
    const cs = getComputedStyle(el);
    return { position: cs.position, backgroundColor: cs.backgroundColor };
  });

  expect(styles.position).toBe('fixed');
  expect(styles.backgroundColor).toBe('rgb(16, 47, 43)');
  await expect(page.getByTestId(T04_TEST_IDS.mobileBottomNav)).toBeHidden();
});

test('tablet modal drawer opens at 768px and breakpoint resize clears inert @tablet', async ({
  t04Page: page,
}) => {
  await page.goto(T04_ROUTES.home);
  await expectShellReady(page);

  const toggle = page.getByTestId(T04_TEST_IDS.drawerToggle);
  const drawer = page.getByTestId(T04_TEST_IDS.tabletDrawer);
  const shellContent = page.locator('#app-shell-content');

  await expect(toggle).toBeVisible();
  await toggle.click();
  await expect(drawer).toBeVisible();
  await expect(shellContent).toHaveAttribute('inert', '');

  // Resize across 1023 -> 1024 desktop breakpoint while drawer is open
  await page.setViewportSize({ width: 1024, height: 900 });
  await expect(drawer).toBeHidden();
  await expect(shellContent).not.toHaveAttribute('inert', /.*/);

  // Return to 768px, reopen drawer, resize 640 -> 639 (still < 1024px, drawer stays usable), then close and verify inert clears
  await page.setViewportSize({ width: 768, height: 1024 });
  await toggle.click();
  await expect(drawer).toBeVisible();
  await expect(shellContent).toHaveAttribute('inert', '');

  await page.setViewportSize({ width: 640, height: 844 });
  await page.setViewportSize({ width: 639, height: 844 });
  await expect(drawer).toBeVisible();
  await page.getByTestId(T04_TEST_IDS.drawerClose).click();
  await expect(drawer).toBeHidden();
  await expect(shellContent).not.toHaveAttribute('inert', /.*/);
});

test('mobile bottom navigation renders at 390px with safe bottom clearance @mobile', async ({
  t04Page: page,
}) => {
  await page.goto(T04_ROUTES.home);
  await expectShellReady(page);
  await expectNoPageOverflow(page);

  const bottomNav = page.getByTestId(T04_TEST_IDS.mobileBottomNav);
  await expect(bottomNav).toBeVisible();

  const metrics = await bottomNav.evaluate((el) => {
    const cs = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    const main = document.getElementById('main-content');
    const mainPaddingBottom = main ? Number.parseFloat(getComputedStyle(main).paddingBottom) : 0;
    return {
      position: cs.position,
      height: rect.height,
      bottomGap: document.documentElement.clientHeight - rect.bottom,
      mainPaddingBottom,
    };
  });

  expect(metrics.position).toBe('fixed');
  expect(metrics.bottomGap).toBeLessThanOrEqual(2);
  expect(metrics.mainPaddingBottom, 'Main content must reserve bottom clearance above mobile nav').toBeGreaterThanOrEqual(
    metrics.height - 4
  );
});

test('keyboard sequence covers skip link, Ctrl+K, Escape focus return, and dirty-form guard @desktop', async ({
  t04Page: page,
}) => {
  await page.goto('/parties/new');
  await expectShellReady(page);

  // 1. Skip link
  await page.keyboard.press('Tab');
  const skip = page.getByTestId(T04_TEST_IDS.skipLink);
  await expect(skip).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/#main-content$/);

  // 2. Ctrl+K command palette + Escape focus return
  const searchTrigger = page.getByRole('button', { name: /بحث سريع/ });
  await searchTrigger.focus();
  await expect(searchTrigger).toBeFocused();

  await page.keyboard.press('Control+k');
  const palette = page.getByRole('dialog');
  await expect(palette).toBeVisible();
  await expect(palette.locator('input')).toBeFocused();

  await page.keyboard.press('Escape');
  await expect(palette).toBeHidden();
  await expect(searchTrigger).toBeFocused();

  // 3. Dirty-form navigation guard (window.confirm via useLeaveGuard)
  const nameInput = page.getByLabel(/الاسم الكامل|اسم الطرف/);
  await nameInput.fill('شركة النيل التجريبية');
  let sawConfirmDialog = false;
  page.once('dialog', async (dialog) => {
    sawConfirmDialog = dialog.type() === 'confirm';
    await dialog.dismiss();
  });
  await page.getByTestId(T04_TEST_IDS.desktopSidebar).getByTestId(T04_TEST_IDS.navToday).click();

  await expect.poll(() => sawConfirmDialog).toBe(true);
  await expect(page).toHaveURL(/\/parties\/new/);
  await expect(nameInput).toHaveValue('شركة النيل التجريبية');
});

test('role boundaries: OWNER reaches operational routes and MAINTAINER is denied client data @once', async ({
  t04OwnerPage: ownerPage,
  browser,
}) => {
  // OWNER reaches all operational routes
  for (const route of [T04_ROUTES.today, T04_ROUTES.matters, T04_ROUTES.finance, T04_ROUTES.operations]) {
    await ownerPage.goto(route);
    await expectShellReady(ownerPage);
    await expect(ownerPage.getByTestId(T04_TEST_IDS.mainContent)).toBeVisible();
  }

  // MAINTAINER reaches /settings/operations and is denied client data
  const { pool } = createValidatedTestPool();
  const maintainerId = randomUUID();
  const maintainerEmail = `t04.maintainer.${maintainerId.slice(0, 8)}@office.test`;
  const maintainerPass = `MntT04!${maintainerId.slice(0, 8)}`;
  const hashed = await hashPassword(maintainerPass);

  await pool.query(
    'INSERT INTO "user" (id, name, email, "emailVerified", role, "twoFactorEnabled", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, $4, false, NOW(), NOW())',
    [maintainerId, 'مسؤول الصيانة', maintainerEmail, 'MAINTAINER']
  );
  await pool.query(
    'INSERT INTO "account" (id, "userId", "providerId", "accountId", password, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, NOW(), NOW())',
    [randomUUID(), maintainerId, 'credential', maintainerId, hashed]
  );

  const maintContext = await browser.newContext();
  const maintPage = await maintContext.newPage();
  try {
    await maintPage.goto(T04_ROUTES.login);
    await maintPage.locator('#email').fill(maintainerEmail);
    await maintPage.locator('#password').fill(maintainerPass);
    await maintPage.getByRole('button', { name: 'تسجيل الدخول' }).click();
    await maintPage.waitForURL((url) => url.pathname !== T04_ROUTES.login);

    await maintPage.goto(T04_ROUTES.operations);
    await expectShellReady(maintPage);
    await expect(maintPage.getByTestId(T04_TEST_IDS.mainContent)).toBeVisible();

    for (const deniedRoute of [T04_ROUTES.today, T04_ROUTES.matters, T04_ROUTES.finance]) {
      const res = await maintPage.goto(deniedRoute);
      // Either redirected away from client route or rendered access-denied without client data
      const finalPath = new URL(maintPage.url()).pathname;
      const redirectedAway = finalPath !== deniedRoute;
      const forbiddenStatus = res?.status() === 403;
      expect(
        redirectedAway || forbiddenStatus || (await maintPage.getByTestId('today-view').count()) === 0,
        `MAINTAINER must not view client route ${deniedRoute}`
      ).toBe(true);
      await expect(maintPage.getByTestId('today-view')).toHaveCount(0);
      await expect(maintPage.getByTestId('matter-list-view')).toHaveCount(0);
      await expect(maintPage.getByTestId('finance-workspace')).toHaveCount(0);
    }

    const todayApi = await maintPage.request.get('/api/today');
    expect(todayApi.status()).toBe(403);
    const agendaApi = await maintPage.request.get('/api/agenda');
    expect(agendaApi.status()).toBe(403);
  } finally {
    await maintContext.close();
    await cleanupTrackedFixtures(pool, { userIds: [maintainerId] });
    await pool.end();
  }
});

test('public /offline, /login, /verify render without private navigation or demo content @once', async ({
  page,
}) => {
  await page.goto(T04_ROUTES.offline);
  await expect(page.getByTestId(T04_TEST_IDS.errorContainer)).toBeVisible();
  await expect(page.getByTestId(T04_TEST_IDS.connectivityBanner)).toBeVisible();
  await expect(page.getByTestId(T04_TEST_IDS.errorRetryButton)).toBeVisible();
  await expect(page.getByTestId(T04_TEST_IDS.desktopSidebar)).toHaveCount(0);
  await expect(page.getByTestId(T04_TEST_IDS.mobileBottomNav)).toHaveCount(0);

  for (const route of [T04_ROUTES.login, T04_ROUTES.verify]) {
    await page.goto(route);
    await expect(page.getByTestId(T04_TEST_IDS.desktopSidebar)).toHaveCount(0);
    await expect(page.getByTestId(T04_TEST_IDS.mobileBottomNav)).toHaveCount(0);
    await expect(page.getByTestId(T04_TEST_IDS.navToday)).toHaveCount(0);
    const bodyText = await page.locator('body').innerText();
    expect(bodyText).not.toContain('أحمد فتحي');
    expect(bodyText).not.toContain('شركة الأمل');
  }
});
