import { randomUUID } from 'node:crypto';
import { hashPassword } from 'better-auth/crypto';
import { test, expect } from '../helpers/t04-fixtures';
import { T04_ROUTES, T04_TEST_IDS } from '../helpers/t04-constants';
import { expectNoPageOverflow, expectShellReady, expectTouchTarget, nextPaint } from '../helpers/t04-layout';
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

test('V04: quick-add sheet opens on desktop with grouped actions, keyboard containment, Escape, outside dismissal, and destinations @desktop', async ({
  t04Page: page,
}) => {
  await page.goto(T04_ROUTES.home);
  await expectShellReady(page);

  const trigger = page.getByTestId('header-quick-add-button');
  await expect(trigger).toBeVisible();
  await trigger.click();

  const sheet = page.getByTestId('quick-add-sheet');
  await expect(sheet).toBeVisible();
  await expect(sheet).toHaveAttribute('role', 'dialog');
  await expect(sheet).toHaveAttribute('aria-modal', 'true');
  await expect(sheet.getByText('إنشاء مباشر')).toBeVisible();
  await expect(sheet.getByText('اختر ملفاً أو جلسة أولاً')).toBeVisible();

  // Tab containment stays inside quick-add-sheet
  for (let i = 0; i < 8; i += 1) {
    await page.keyboard.press('Tab');
    const inside = await page.evaluate(() => {
      const s = document.querySelector('[data-testid="quick-add-sheet"]');
      return Boolean(s && document.activeElement && s.contains(document.activeElement));
    });
    expect(inside, `Tab step ${i} escaped quick-add-sheet`).toBe(true);
  }

  // Escape closes and returns focus to trigger
  await page.keyboard.press('Escape');
  await expect(sheet).toBeHidden();
  await expect(trigger).toBeFocused();

  // Outside backdrop click closes
  await trigger.click();
  await expect(sheet).toBeVisible();
  await page.mouse.click(10, 10);
  await expect(sheet).toBeHidden();

  // Destination /tasks?create=1 opens task create modal via client-side navigation and closing clears create=1
  await trigger.click();
  await sheet.locator('a[href="/tasks?create=1"]').click();
  await expect(page).toHaveURL(/\/tasks\?create=1/);
  const taskModal = page.getByRole('dialog', { name: 'إضافة مهمة متابعة جديدة' });
  await expect(taskModal).toBeVisible();
  await taskModal.getByRole('button', { name: 'إغلاق النافذة' }).click();
  await expect(taskModal).toBeHidden();
  await expect(page).toHaveURL(/\/tasks$/);

  // Destination /matters/new opens the new matter form
  await trigger.click();
  await sheet.locator('a[href="/matters/new"]').click();
  await expect(page).toHaveURL(/\/matters\/new/);
  await expect(page.getByTestId('matter-title-input')).toBeVisible();
});

test('V04: quick-add mobile bottom sheet preserves scroll lock, safe-area clearance, dirty-form guard, and resize @mobile', async ({
  t04Page: page,
}) => {
  await page.goto('/parties/new');
  await expectShellReady(page);

  const trigger = page.getByTestId('header-quick-add-button');
  await trigger.click();

  const sheet = page.getByTestId('quick-add-sheet');
  await expect(sheet).toBeVisible();

  // Scroll lock & viewport bounds on 390x844
  const sheetBounds = await sheet.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return {
      bottom: r.bottom,
      vpH: window.innerHeight,
      bodyOverflow: getComputedStyle(document.body).overflow,
    };
  });
  expect(sheetBounds.bottom).toBeLessThanOrEqual(sheetBounds.vpH + 1);
  expect(sheetBounds.bodyOverflow).toBe('hidden');

  // Resize remains inside viewport
  await page.setViewportSize({ width: 320, height: 640 });
  const resizedBox = await sheet.boundingBox();
  expect(resizedBox).not.toBeNull();
  expect(resizedBox!.y + resizedBox!.height).toBeLessThanOrEqual(641);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.keyboard.press('Escape');
  await expect(sheet).toBeHidden();

  // Dirty-form guard when leaving /parties/new via quick-add
  await page.getByLabel(/الاسم الكامل|اسم الطرف/).fill('طرف تجريبي للحفظ');
  let sawConfirm = false;
  page.once('dialog', async (d) => {
    sawConfirm = d.type() === 'confirm';
    await d.dismiss();
  });
  await trigger.click();
  await sheet.locator('a[href="/matters/new"]').click();
  await expect.poll(() => sawConfirm).toBe(true);
  await expect(page).toHaveURL(/\/parties\/new/);
});

test('V04: MAINTAINER does not see quick-add-sheet and is denied /matters/new and /tasks?create=1 @once', async ({
  browser,
}) => {
  const { pool } = createValidatedTestPool();
  const maintainerId = randomUUID();
  const maintainerEmail = `t04.v04.mnt.${maintainerId.slice(0, 8)}@office.test`;
  const maintainerPass = `MntV04!${maintainerId.slice(0, 8)}`;
  const hashed = await hashPassword(maintainerPass);

  await pool.query(
    'INSERT INTO "user" (id, name, email, "emailVerified", role, "twoFactorEnabled", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, $4, false, NOW(), NOW())',
    [maintainerId, 'مسؤول صيانة V04', maintainerEmail, 'MAINTAINER']
  );
  await pool.query(
    'INSERT INTO "account" (id, "userId", "providerId", "accountId", password, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, NOW(), NOW())',
    [randomUUID(), maintainerId, 'credential', maintainerId, hashed]
  );

  const ctx = await browser.newContext();
  const mPage = await ctx.newPage();
  try {
    await mPage.goto(T04_ROUTES.login);
    await mPage.locator('#email').fill(maintainerEmail);
    await mPage.locator('#password').fill(maintainerPass);
    await mPage.getByRole('button', { name: 'تسجيل الدخول' }).click();
    await mPage.waitForURL((u) => u.pathname !== T04_ROUTES.login);

    await mPage.goto(T04_ROUTES.operations);
    await expectShellReady(mPage);
    await expect(mPage.getByTestId('header-quick-add-button')).toHaveCount(0);

    for (const forbidden of ['/matters/new', '/tasks?create=1']) {
      await mPage.goto(forbidden);
      await expect(mPage.getByTestId('matter-title-input')).toHaveCount(0);
      await expect(mPage.getByTestId('tasks-view')).toHaveCount(0);
      await expect(mPage.getByLabel(/عنوان المهمة/)).toHaveCount(0);
    }
    const tasksApi = await mPage.request.get('/api/tasks');
    expect(tasksApi.status()).toBe(403);
  } finally {
    await ctx.close();
    await cleanupTrackedFixtures(pool, { userIds: [maintainerId] });
    await pool.end();
  }
});

test('V05: Mobile bottom navigation and More menu meet >=14px label size and >=44px targets at 320px and 390px @mobile', async ({
  t04Page: page,
}) => {
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await page.goto(T04_ROUTES.home);
    await expectShellReady(page);
    await expectNoPageOverflow(page);

    const bottomNav = page.getByTestId(T04_TEST_IDS.mobileBottomNav);
    await expect(bottomNav).toBeVisible();

    const items = bottomNav.locator('a, button');
    const count = await items.count();
    expect(count).toBeGreaterThanOrEqual(4);

    for (let i = 0; i < count; i += 1) {
      await expectTouchTarget(items.nth(i));
      const fontSize = await items.nth(i).evaluate((el) => {
        const span = el.querySelector('span');
        return Number.parseFloat(getComputedStyle(span ?? el).fontSize);
      });
      expect(fontSize, `Mobile nav item ${i} font-size=${fontSize}px < 14px at ${width}px`).toBeGreaterThanOrEqual(14);
    }

    // 200% root text check
    await page.addStyleTag({ content: 'html { font-size: 32px !important; }' });
    await nextPaint(page);
    await expectNoPageOverflow(page);

    // Open More menu at 320px/390px and verify drawer opens and closes on Escape
    const moreBtn = bottomNav.getByTestId('mobile-nav-menu');
    await moreBtn.click();
    const moreDrawer = page.getByTestId(T04_TEST_IDS.tabletDrawer);
    await expect(moreDrawer).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(moreDrawer).toBeHidden();
  }
});
