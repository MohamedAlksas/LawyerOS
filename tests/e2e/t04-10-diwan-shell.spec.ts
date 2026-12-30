import { randomUUID } from 'node:crypto';
import { hashPassword } from 'better-auth/crypto';
import { getPrismaClient } from '@/lib/auth';
import { test, expect } from '../helpers/t04-fixtures';
import { T04_ROUTES, T04_TEST_IDS } from '../helpers/t04-constants';
import { seedT04Owner, deleteT04Owner, signInWithTotp } from '../helpers/t04-auth';
import {
  expectNoPageOverflow,
  expectNotCovered,
  expectShellReady,
  expectTouchTarget,
  nextPaint,
} from '../helpers/t04-layout';
import { cleanupTrackedFixtures, createValidatedTestPool, deleteAuditEventsForTest } from '../helpers/test-db';
import { cleanupMatterFixtures, cleanupReferenceFixtures } from '../helpers/matter-test-helper';
import { formatCairoOffsetYmd } from '../helpers/cairo-test-date';
import { formatIsoToArabicDmy } from '@/lib/arabic-date-input';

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
    canvas: '#f5f6f2',
    nav: '#102f2b',
    action: '#15594b',
    feature: '#154d43',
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

test('desktop 228px fixed pine rail renders with #102F2B background @desktop', async ({ t04Page: page }) => {
  await page.goto(T04_ROUTES.home);
  await expectShellReady(page);

  const sidebar = page.getByTestId(T04_TEST_IDS.desktopSidebar);
  await expect(sidebar).toBeVisible();

  const box = await sidebar.boundingBox();
  expect(box, 'Desktop sidebar must have a bounding box').not.toBeNull();
  expect(Math.abs(box!.width - 228), `Expected 228px rail, got ${box!.width}px`).toBeLessThanOrEqual(2);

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

  // Resize across 1030 -> 1031 desktop breakpoint while drawer is open
  await page.setViewportSize({ width: 1031, height: 900 });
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
  await page.getByTestId(T04_TEST_IDS.desktopSidebar).getByTestId(T04_TEST_IDS.navAgenda).click();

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
    await maintPage.getByRole('button', { name: 'دخول', exact: true }).click();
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
  // Wait for the diwan-dialog-in entry animation to settle before measuring final resting bounds
  await sheet.evaluate(async (el) => {
    const anims = typeof el.getAnimations === 'function' ? el.getAnimations() : [];
    await Promise.allSettled(anims.map((a) => a.finished));
  });
  await expect(sheet).toHaveAttribute('role', 'dialog');
  await expect(sheet).toHaveAttribute('aria-modal', 'true');
  await expect(sheet.getByRole('heading', { name: 'إضافة جديدة' })).toBeVisible();
  await expect(sheet.locator('a[href="/matters/new"]')).toBeVisible();
  await expect(sheet.locator('a[href="/tasks?create=1"]')).toBeVisible();
  await expect(sheet.locator('a[href="/deadlines?create=1"]')).toBeVisible();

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

  const trigger = page.getByTestId(T04_TEST_IDS.mobileQuickAdd);
  await trigger.click();

  const sheet = page.getByTestId('quick-add-sheet');
  await expect(sheet).toBeVisible();
  // Wait for the diwan-dialog-in entry animation to settle before measuring final resting bounds
  await sheet.evaluate(async (el) => {
    const anims = typeof el.getAnimations === 'function' ? el.getAnimations() : [];
    await Promise.allSettled(anims.map((a) => a.finished));
  });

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
    await mPage.getByRole('button', { name: 'دخول', exact: true }).click();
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

async function assertMobileBottomNavCaptionsAndWordmark(
  page: import('@playwright/test').Page,
  width: number,
  scale: '100%' | '200%',
  expectedMoreRoutes: string[],
  minItems = 4,
) {
  await page.evaluate(() => document.fonts.ready);
  await nextPaint(page);
  await expectNoPageOverflow(page);

  const bottomNav = page.getByTestId(T04_TEST_IDS.mobileBottomNav);
  await expect(bottomNav).toBeVisible();

  const items = bottomNav.locator('a, button');
  const count = await items.count();
  expect(count).toBeGreaterThanOrEqual(minItems);
  for (let i = 0; i < count; i += 1) {
    await expectTouchTarget(items.nth(i));
  }

  const navAudit = await bottomNav.evaluate((nav, rootScale) => {
    const controls = Array.from(nav.querySelectorAll('a, button'));
    const minFont = rootScale === '200%' ? 28 : 14;
    const captionRects: Array<{ label: string; left: number; right: number; top: number; bottom: number }> = [];
    const errors: string[] = [];

    for (const ctrl of controls) {
      const span = ctrl.querySelector('span');
      const target = span ?? ctrl;
      const cs = getComputedStyle(target);
      const fontSize = Number.parseFloat(cs.fontSize);
      const label = (target.textContent ?? '').trim();

      if (fontSize < minFont - 0.5) {
        errors.push(`"${label}" fontSize=${fontSize}px < ${minFont}px`);
      }
      if (target.scrollWidth > target.clientWidth + 1) {
        errors.push(`"${label}" truncated scrollWidth=${target.scrollWidth} > clientWidth=${target.clientWidth}`);
      }
      if (cs.textOverflow === 'ellipsis' && target.scrollWidth > target.clientWidth) {
        errors.push(`"${label}" clipped with ellipsis`);
      }

      const range = document.createRange();
      range.selectNodeContents(target);
      const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
      if (rects.length > 1) {
        errors.push(`"${label}" wrapped to ${rects.length} lines`);
      }
      if (rects.length > 0) {
        captionRects.push({
          label,
          left: Math.min(...rects.map((r) => r.left)),
          right: Math.max(...rects.map((r) => r.right)),
          top: Math.min(...rects.map((r) => r.top)),
          bottom: Math.max(...rects.map((r) => r.bottom)),
        });
      }
    }

    for (let i = 0; i < captionRects.length; i += 1) {
      for (let j = i + 1; j < captionRects.length; j += 1) {
        const a = captionRects[i];
        const b = captionRects[j];
        const horizOverlap = a.left < b.right - 1 && b.left < a.right - 1;
        const vertOverlap = a.top < b.bottom - 1 && b.top < a.bottom - 1;
        if (horizOverlap && vertOverlap) {
          errors.push(
            `Caption overlap between "${a.label}" (${a.left.toFixed(1)}..${a.right.toFixed(1)}) and "${b.label}" (${b.left.toFixed(1)}..${b.right.toFixed(1)})`,
          );
        }
      }
    }

    return errors;
  }, scale);

  expect(navAudit, `Bottom nav audit failed at ${width}px (${scale}): ${navAudit.join('; ')}`).toEqual([]);

  if (width === 320) {
    const wordmarkAudit = await page.getByTestId('office-wordmark').evaluate((el) => {
      const span = el.querySelector('span:not(.sr-only)') ?? el;
      const range = document.createRange();
      range.selectNodeContents(span);
      const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
      return {
        text: (span.textContent ?? '').trim(),
        lineCount: rects.length,
        scrollWidth: span.scrollWidth,
        clientWidth: span.clientWidth,
      };
    });
    expect(wordmarkAudit.text).toBe('ديوان');
    expect(wordmarkAudit.lineCount).toBe(1);
    expect(wordmarkAudit.scrollWidth).toBeLessThanOrEqual(wordmarkAudit.clientWidth + 1);
  }

  // Verify More menu opens TabletDrawer with full authorized route names
  await bottomNav.getByTestId('mobile-nav-menu').click();
  const drawer = page.getByTestId(T04_TEST_IDS.tabletDrawer);
  await expect(drawer).toBeVisible();
  for (const routeName of expectedMoreRoutes) {
    await expect(drawer.getByText(routeName, { exact: false }).first()).toBeVisible();
  }
  await page.keyboard.press('Escape');
  await expect(drawer).toBeHidden();
}

test('R03a/V05: OWNER and MAINTAINER shell breakpoints (320..1440, 100% & 200% text) keep captions, wordmark, and last focusable control clear @once', async ({
  t04OwnerPage: ownerPage,
  browser,
}) => {
  test.setTimeout(120_000);
  const viewports = [
    { width: 320, height: 800 },
    { width: 390, height: 844 },
    { width: 639, height: 844 },
    { width: 640, height: 900 },
    { width: 768, height: 1024 },
    { width: 1023, height: 900 },
    { width: 1024, height: 900 },
    { width: 1280, height: 900 },
    { width: 1440, height: 1040 },
  ];

  for (const vp of viewports) {
    await ownerPage.setViewportSize(vp);
    await ownerPage.goto(T04_ROUTES.today);
    await expectShellReady(ownerPage);

    for (const scale of ['100%', '200%'] as const) {
      await ownerPage.addStyleTag({
        content: `html { font-size: ${scale === '200%' ? '32px' : '16px'} !important; }`,
      });
      await ownerPage.evaluate(() => document.fonts.ready);
      await nextPaint(ownerPage);
      await expectNoPageOverflow(ownerPage);

      if (vp.width < 640) {
        await assertMobileBottomNavCaptionsAndWordmark(ownerPage, vp.width, scale, [
          'التقارير',
          'حالة التشغيل',
          'الأجندة',
        ]);
      }

      const lastFocusable = ownerPage
        .locator('#main-content a[href], #main-content button:not([disabled])')
        .last();
      if ((await lastFocusable.count()) > 0) {
        await expectNotCovered(ownerPage, lastFocusable);
      }
    }
  }

  // MAINTAINER shell breakpoints
  const { pool } = createValidatedTestPool();
  const maintainerId = randomUUID();
  const maintainerEmail = `t04.r03a.mnt.${maintainerId.slice(0, 8)}@office.test`;
  const maintainerPass = `MntR03!${maintainerId.slice(0, 8)}`;
  const hashed = await hashPassword(maintainerPass);

  await pool.query(
    'INSERT INTO "user" (id, name, email, "emailVerified", role, "twoFactorEnabled", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, $4, false, NOW(), NOW())',
    [maintainerId, 'مسؤول صيانة R03a', maintainerEmail, 'MAINTAINER'],
  );
  await pool.query(
    'INSERT INTO "account" (id, "userId", "providerId", "accountId", password, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, NOW(), NOW())',
    [randomUUID(), maintainerId, 'credential', maintainerId, hashed],
  );

  const mCtx = await browser.newContext();
  const mPage = await mCtx.newPage();
  try {
    await mPage.goto(T04_ROUTES.login);
    await mPage.locator('#email').fill(maintainerEmail);
    await mPage.locator('#password').fill(maintainerPass);
    await mPage.getByRole('button', { name: 'دخول', exact: true }).click();
    await mPage.waitForURL((u) => u.pathname !== T04_ROUTES.login);

    for (const vp of viewports) {
      await mPage.setViewportSize(vp);
      await mPage.goto(T04_ROUTES.operations);
      await expectShellReady(mPage);

      for (const scale of ['100%', '200%'] as const) {
        await mPage.addStyleTag({
          content: `html { font-size: ${scale === '200%' ? '32px' : '16px'} !important; }`,
        });
        await mPage.evaluate(() => document.fonts.ready);
        await nextPaint(mPage);
        await expectNoPageOverflow(mPage);

        if (vp.width < 640) {
          await assertMobileBottomNavCaptionsAndWordmark(mPage, vp.width, scale, ['حالة التشغيل'], 3);
        }
      }
    }
  } finally {
    await mCtx.close();
    await cleanupTrackedFixtures(pool, { userIds: [maintainerId] });
    await pool.end();
  }
});

test('V04a: Direct deadline shortcut works across /matters and /deadlines, enforces a11y/guards/DB persistence, and denies MAINTAINER/anon @once', async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
  const owner = await seedT04Owner({ label: `v04a-${randomUUID().slice(0, 6)}` });
  const prisma = getPrismaClient();
  const runId = randomUUID().slice(0, 6);
  const matterIds: string[] = [];
  const courtIds: string[] = [];
  const maintainerId = randomUUID();

  try {
    const court = await prisma.court.create({
      data: { name: `محكمة V04a ${runId}`, createdById: owner.id, updatedById: owner.id },
    });
    courtIds.push(court.id);

    const matter = await prisma.matter.create({
      data: {
        fileCode: `LO-2026-${runId}-V04`,
        title: `ملف موعد مباشر ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    matterIds.push(matter.id);

    await prisma.proceeding.create({
      data: {
        matterId: matter.id,
        courtId: court.id,
        instance: 'FIRST_INSTANCE',
        numberText: '0099',
        yearLabel: '2026',
        registerType: 'مدني',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });

    const existingDraft = await prisma.deadline.create({
      data: {
        matterId: matter.id,
        title: `مسودة مراجعة حالية ${runId}`,
        status: 'DRAFT',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });

    // Logged-out visitor is redirected to /login with zero form/data
    await page.goto('/deadlines?create=1');
    await expect(page).toHaveURL(/\/login/);
    await expect(page.getByTestId('deadline-title-input')).toHaveCount(0);

    await signInWithTotp(page, owner);

    // 1. From /matters across mobile (390x844), tablet (768x1024), desktop (1440x900)
    for (const vp of [
      { width: 390, height: 844 },
      { width: 768, height: 1024 },
      { width: 1440, height: 900 },
    ]) {
      await page.setViewportSize(vp);
      await page.goto('/matters');
      await expectShellReady(page);

      const trigger = page.getByTestId(
        vp.width >= 1031 ? 'header-quick-add-button' : T04_TEST_IDS.mobileQuickAdd,
      );
      await trigger.click();
      const sheet = page.getByTestId('quick-add-sheet');
      await expect(sheet).toBeVisible();
      await sheet.locator('a[href="/deadlines?create=1"]').click();

      await expect(sheet).toBeHidden();
      await expect(page).toHaveURL(/\/deadlines\?create=1/);
      const dialog = page.getByRole('dialog', { name: 'تسجيل موعد قانوني جديد' });
      await expect(dialog).toHaveCount(1);
      await expect(dialog).toBeVisible();
      await expect(page.getByRole('dialog')).toHaveCount(1);

      // Keyboard Tab containment inside deadline dialog
      for (let i = 0; i < 6; i += 1) {
        await page.keyboard.press('Tab');
        const inside = await page.evaluate(() => {
          const dlg = document.querySelector('[role="dialog"]');
          return Boolean(dlg && document.activeElement && dlg.contains(document.activeElement));
        });
        expect(inside, `Tab ${i} escaped deadline dialog at ${vp.width}px`).toBe(true);
      }

      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      const overflowAfterClose = await page.evaluate(() => getComputedStyle(document.body).overflow);
      expect(overflowAfterClose).not.toBe('hidden');
    }

    // 2. From /deadlines & /deadlines?tab=CONFIRMED, repeat activation, dirty guard, validation, cancel = 0 DB writes
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto('/deadlines?tab=CONFIRMED');
    await expectShellReady(page);

    await page.getByTestId('header-quick-add-button').click();
    await page.getByTestId('quick-add-sheet').getByRole('link', { name: /موعد قانوني جديد/ }).click();
    await expect(page).toHaveURL(/\/deadlines\?tab=CONFIRMED&create=1/);
    const createDialog = page.getByRole('dialog', { name: 'تسجيل موعد قانوني جديد' });
    await expect(createDialog).toBeVisible();

    // Validation error keeps dialog open
    await page.getByTestId('save-deadline-draft-button').click();
    await expect(createDialog).toBeVisible();
    await expect(page.getByTestId('deadline-form-error')).toBeVisible();

    // Dirty-form guard: navigating away while dirty triggers beforeunload confirm; dismissing keeps dialog & title
    const tempTitle = `عنوان مؤقت للإلغاء ${runId}`;
    await page.getByTestId('deadline-title-input').fill(tempTitle);
    let sawDirtyConfirm = false;
    page.once('dialog', async (d) => {
      sawDirtyConfirm = d.type() === 'beforeunload' || d.type() === 'confirm';
      await d.dismiss();
    });
    await page.goto('/matters').catch(() => undefined);
    await expect.poll(() => sawDirtyConfirm).toBe(true);
    await expect(createDialog).toBeVisible();
    await expect(page.getByTestId('deadline-title-input')).toHaveValue(tempTitle);

    // Close dialog via Escape and verify ZERO new DB writes
    await page.keyboard.press('Escape');
    await expect(createDialog).toBeHidden();

    const countAfterCancel = await prisma.deadline.count({ where: { matterId: matter.id } });
    expect(countAfterCancel).toBe(1);

    // Repeat activation works on /deadlines
    await page.getByTestId('header-quick-add-button').click();
    await page.getByTestId('quick-add-sheet').getByRole('link', { name: /موعد قانوني جديد/ }).click();
    await expect(createDialog).toBeVisible();

    // Back/Forward with ?create=1
    await page.goBack();
    await expect(createDialog).toBeHidden();
    await page.goForward();
    await expect(page).toHaveURL(/create=1/);
    await expect(createDialog).toBeVisible();

    // Submit valid synthetic draft via direct shortcut
    const createdTitle = `موعد اختصار مباشر ${runId}`;
    await page.getByTestId('deadline-title-input').fill(createdTitle);
    await page.getByTestId('deadline-matter-select').selectOption(matter.id);
    await page.getByTestId('save-deadline-draft-button').click();
    await expect(createDialog).toBeHidden();

    // Verify via separate Prisma read AND page reload: exactly 1 new DRAFT deadline exists
    const drafts = await prisma.deadline.findMany({
      where: { matterId: matter.id, title: createdTitle },
    });
    expect(drafts).toHaveLength(1);
    expect(drafts[0].status).toBe('DRAFT');

    await page.goto('/deadlines?tab=DRAFT');
    await expectShellReady(page);
    await expect(page.getByTestId(`deadline-card-${drafts[0].id}`)).toBeVisible();

    // Conflicting ?review=<draftId>&create=1 opens ONLY the single review dialog
    await page.goto(`/deadlines?review=${existingDraft.id}&create=1`);
    await expectShellReady(page);
    const reviewDialog = page.getByRole('dialog', { name: 'مراجعة واعتماد الموعد القانوني' });
    await expect(reviewDialog).toHaveCount(1);
    await expect(reviewDialog).toBeVisible();
    await expect(page.getByRole('dialog', { name: 'تسجيل موعد قانوني جديد' })).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(reviewDialog).toBeHidden();

    // Regular new-deadline-button, /tasks?create=1, and /matters/new continue working
    await page.getByTestId('new-deadline-button').click();
    await expect(page.getByRole('dialog', { name: 'تسجيل موعد قانوني جديد' })).toBeVisible();
    await page.keyboard.press('Escape');

    await page.goto('/tasks?create=1');
    await expect(page.getByRole('dialog', { name: 'إضافة مهمة متابعة جديدة' })).toBeVisible();

    await page.goto('/matters/new');
    await expect(page.getByTestId('matter-title-input')).toBeVisible();

    // MAINTAINER cannot see header-quick-add-button and is denied /deadlines?create=1
    const { pool } = createValidatedTestPool();
    const maintainerEmail = `t04.v04a.mnt.${maintainerId.slice(0, 8)}@office.test`;
    const maintainerPass = `MntV04a!${maintainerId.slice(0, 8)}`;
    const hashed = await hashPassword(maintainerPass);
    await pool.query(
      'INSERT INTO "user" (id, name, email, "emailVerified", role, "twoFactorEnabled", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, $4, false, NOW(), NOW())',
      [maintainerId, 'مسؤول صيانة V04a', maintainerEmail, 'MAINTAINER'],
    );
    await pool.query(
      'INSERT INTO "account" (id, "userId", "providerId", "accountId", password, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, NOW(), NOW())',
      [randomUUID(), maintainerId, 'credential', maintainerId, hashed],
    );

    const mCtx = await browser.newContext();
    const mPage = await mCtx.newPage();
    try {
      await mPage.goto(T04_ROUTES.login);
      await mPage.locator('#email').fill(maintainerEmail);
      await mPage.locator('#password').fill(maintainerPass);
      await mPage.getByRole('button', { name: 'دخول', exact: true }).click();
      await mPage.waitForURL((u) => u.pathname !== T04_ROUTES.login);

      await mPage.goto(T04_ROUTES.operations);
      await expectShellReady(mPage);
      await expect(mPage.getByTestId('header-quick-add-button')).toHaveCount(0);

      await mPage.goto('/deadlines?create=1');
      await expect(mPage.getByTestId('deadline-title-input')).toHaveCount(0);
      await expect(mPage.getByTestId('deadlines-view')).toHaveCount(0);
    } finally {
      await mCtx.close();
      await cleanupTrackedFixtures(pool, { userIds: [maintainerId] });
      await pool.end();
    }
  } finally {
    const { pool } = createValidatedTestPool();
    try {
      if (matterIds.length > 0) await cleanupMatterFixtures(prisma, matterIds);
      if (courtIds.length > 0) await cleanupReferenceFixtures(prisma, { courtIds });
      await deleteAuditEventsForTest(prisma, { userId: owner.id });
      await prisma.idempotencyRecord.deleteMany({ where: { actorId: owner.id } });
      await cleanupTrackedFixtures(pool, { userIds: [owner.id] });
      await deleteT04Owner(owner.id);
    } finally {
      await pool.end();
    }
  }
});


test('V04a-1: Preserves unsaved deadline work across cross-route and same-route Back/Forward, matter-only edits, and clears on discard/save @once', async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
  const owner = await seedT04Owner({ label: `v04a1-${randomUUID().slice(0, 6)}` });
  const ownerB = await seedT04Owner({ label: `v04a1b-${randomUUID().slice(0, 6)}` });
  const prisma = getPrismaClient();
  const runId = randomUUID().slice(0, 6);
  const matterIds: string[] = [];
  const courtIds: string[] = [];
  const maintainerId = randomUUID();

  try {
    const court = await prisma.court.create({
      data: { name: `محكمة V04a1 ${runId}`, createdById: owner.id, updatedById: owner.id },
    });
    courtIds.push(court.id);

    const matter = await prisma.matter.create({
      data: {
        fileCode: `LO-2026-${runId}-V41`,
        title: `ملف مسودة الارتداد ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    matterIds.push(matter.id);

    const proc = await prisma.proceeding.create({
      data: {
        matterId: matter.id,
        courtId: court.id,
        instance: 'FIRST_INSTANCE',
        numberText: '0141',
        yearLabel: '2026',
        registerType: 'مدني',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });

    const existingDraft = await prisma.deadline.create({
      data: {
        matterId: matter.id,
        title: `مسودة مراجعة منفصلة ${runId}`,
        status: 'DRAFT',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });

    // Signed-out denial
    await page.goto('/deadlines?create=1');
    await expect(page).toHaveURL(/\/login/);
    await expect(page.getByTestId('deadline-title-input')).toHaveCount(0);

    await signInWithTotp(page, owner);

    const draftTitle = `مسودة غير محفوظة ${runId}`;
    const draftDate = '2027-02-15';
    const draftTime = '10:30';
    const draftSource = `إعلان رسمي ${runId}`;
    const draftBasis = `المادة 227 مرافعات ${runId}`;

    // 1. Cross-route dirty Back/Forward: /matters -> quick-add -> /deadlines?create=1 -> fill -> goBack -> goForward
    await page.goto('/matters');
    await expectShellReady(page);
    await page.getByTestId('header-quick-add-button').click();
    await page.getByTestId('quick-add-sheet').getByRole('link', { name: /موعد قانوني جديد/ }).click();
    await expect(page).toHaveURL(/\/deadlines\?create=1/);
    const createDialog = page.getByRole('dialog', { name: 'تسجيل موعد قانوني جديد' });
    await expect(createDialog).toHaveCount(1);
    await expect(createDialog).toBeVisible();

    await page.getByTestId('deadline-title-input').fill(draftTitle);
    await page.getByTestId('deadline-matter-select').selectOption(matter.id);
    await expect(page.getByTestId('deadline-proceeding-select')).toBeEnabled();
    await page.getByTestId('deadline-proceeding-select').selectOption(proc.id);
    await page.getByTestId('deadline-date-input').fill(draftDate);
    await page.getByTestId('deadline-time-input').fill(draftTime);
    await page.getByTestId('deadline-source-input').fill(draftSource);
    await page.getByTestId('deadline-basis-input').fill(draftBasis);

    // Verify no draft leaked into localStorage, sessionStorage, URL, or history.state
    const storageLeak = await page.evaluate((needle) => {
      const checkStorage = (s: Storage) => {
        for (let i = 0; i < s.length; i += 1) {
          const k = s.key(i);
          if (k && (s.getItem(k) ?? '').includes(needle)) return k;
        }
        return null;
      };
      const ls = checkStorage(window.localStorage);
      const ss = checkStorage(window.sessionStorage);
      const urlHas = window.location.href.includes(encodeURIComponent(needle)) || window.location.href.includes(needle);
      const hsHas = JSON.stringify(window.history.state ?? null).includes(needle);
      return { ls, ss, urlHas, hsHas };
    }, draftTitle);
    expect(storageLeak).toEqual({ ls: null, ss: null, urlHas: false, hsHas: false });

    // Back to /matters, then Forward back to /deadlines?create=1
    await page.goBack();
    await expect(page).toHaveURL(/\/matters$/);
    await expect(createDialog).toHaveCount(0);

    await page.goForward();
    await expect(page).toHaveURL(/\/deadlines\?create=1/);
    await expect(createDialog).toHaveCount(1);
    await expect(createDialog).toBeVisible();

    await expect(page.getByTestId('deadline-title-input')).toHaveValue(draftTitle);
    await expect(page.getByTestId('deadline-matter-select')).toHaveValue(matter.id);
    await expect(page.getByTestId('deadline-proceeding-select')).toHaveValue(proc.id);
    await expect(page.getByTestId('deadline-date-input')).toHaveValue(formatIsoToArabicDmy(draftDate));
    await expect(page.getByTestId('deadline-date-input')).toHaveAttribute('data-iso-value', draftDate);
    await expect(page.getByTestId('deadline-time-input')).toHaveValue(draftTime);
    await expect(page.getByTestId('deadline-source-input')).toHaveValue(draftSource);
    await expect(page.getByTestId('deadline-basis-input')).toHaveValue(draftBasis);
    await expect(page.getByTestId('deadline-review-checkbox')).not.toBeChecked();
    expect(await prisma.deadline.count({ where: { matterId: matter.id } })).toBe(1);

    // Review isolation: navigating to ?review=<existingDraft.id> does NOT show unsaved create draft
    await page.goto(`/deadlines?review=${existingDraft.id}`);
    await expectShellReady(page);
    const reviewDialog = page.getByRole('dialog', { name: 'مراجعة واعتماد الموعد القانوني' });
    await expect(reviewDialog).toBeVisible();
    await expect(page.getByTestId('deadline-title-input')).toHaveValue(existingDraft.title);
    await page.keyboard.press('Escape');
    await expect(reviewDialog).toBeHidden();

    // 2. Same-route dirty Back/Forward: /deadlines?tab=CONFIRMED -> quick-add -> ?tab=CONFIRMED&create=1 -> fill -> goBack -> goForward
    await page.goto('/deadlines?tab=CONFIRMED');
    await expectShellReady(page);
    await page.getByTestId('header-quick-add-button').click();
    await page.getByTestId('quick-add-sheet').getByRole('link', { name: /موعد قانوني جديد/ }).click();
    await expect(page).toHaveURL(/\/deadlines\?tab=CONFIRMED&create=1/);
    await expect(createDialog).toBeVisible();

    const sameRouteTitle = `مسودة نفس المسار ${runId}`;
    await page.getByTestId('deadline-title-input').fill(sameRouteTitle);
    await page.getByTestId('deadline-matter-select').selectOption(matter.id);

    await page.goBack();
    await expect(page).toHaveURL(/\/deadlines\?tab=CONFIRMED$/);
    await expect(createDialog).toBeHidden();

    await page.goForward();
    await expect(page).toHaveURL(/\/deadlines\?tab=CONFIRMED&create=1/);
    await expect(createDialog).toBeVisible();
    await expect(page.getByTestId('deadline-title-input')).toHaveValue(sameRouteTitle);
    await expect(page.getByTestId('deadline-matter-select')).toHaveValue(matter.id);

    // Explicit discard via Cancel clears draft, unlocks body scroll, and next open is blank
    await createDialog.getByRole('button', { name: 'إلغاء' }).click();
    await expect(createDialog).toBeHidden();
    expect(await page.evaluate(() => getComputedStyle(document.body).overflow)).not.toBe('hidden');
    expect(await prisma.deadline.count({ where: { matterId: matter.id } })).toBe(1);

    await page.getByTestId('new-deadline-button').click();
    await expect(createDialog).toBeVisible();
    await expect(page.getByTestId('deadline-title-input')).toHaveValue('');
    await expect(page.getByTestId('deadline-matter-select')).toHaveValue('');

    // Escape focus restore to new-deadline-button
    await page.keyboard.press('Escape');
    await expect(createDialog).toBeHidden();
    await expect(page.getByTestId('new-deadline-button')).toBeFocused();

    // 3. Matter-only dirty edit: leave guard triggers + survives cross-route Back/Forward
    await page.goto('/matters');
    await expectShellReady(page);
    await page.getByTestId('header-quick-add-button').click();
    await page.getByTestId('quick-add-sheet').getByRole('link', { name: /موعد قانوني جديد/ }).click();
    await expect(createDialog).toBeVisible();
    await page.getByTestId('deadline-matter-select').selectOption(matter.id);

    let sawMatterOnlyLeaveGuard = false;
    page.once('dialog', async (d) => {
      sawMatterOnlyLeaveGuard = d.type() === 'beforeunload' || d.type() === 'confirm';
      await d.dismiss();
    });
    await page.goto('/matters').catch(() => undefined);
    await expect.poll(() => sawMatterOnlyLeaveGuard).toBe(true);
    await expect(createDialog).toBeVisible();
    await expect(page.getByTestId('deadline-matter-select')).toHaveValue(matter.id);

    await page.goBack();
    await expect(page).toHaveURL(/\/matters$/);
    await page.goForward();
    await expect(page).toHaveURL(/\/deadlines\?create=1/);
    await expect(createDialog).toBeVisible();
    await expect(page.getByTestId('deadline-matter-select')).toHaveValue(matter.id);

    // 4. Controlled delayed real save + double activation -> exactly 1 DRAFT, not auto-confirmed, clears draft
    const finalTitle = `مسودة حفظ مؤجل ${runId}`;
    await page.getByTestId('deadline-title-input').fill(finalTitle);

    let releaseSave!: () => void;
    const saveBarrier = new Promise<void>((resolve) => {
      releaseSave = resolve;
    });
    let postSeen!: () => void;
    const postSeenPromise = new Promise<void>((resolve) => {
      postSeen = resolve;
    });
    let postCalls = 0;

    const saveHandler = async (route: import('@playwright/test').Route) => {
      if (route.request().method() !== 'POST' || !route.request().headers()['next-action']) {
        await route.fallback();
        return;
      }
      postCalls += 1;
      postSeen();
      await saveBarrier;
      const res = await route.fetch();
      await route.fulfill({ response: res });
    };
    await page.route('**/deadlines*', saveHandler);

    const saveBtn = page.getByTestId('save-deadline-draft-button');
    try {
      await saveBtn.click();
      await postSeenPromise;
      await saveBtn.click({ force: true }).catch(() => undefined);
      releaseSave();

      await expect(createDialog).toBeHidden();
    } finally {
      await page.unroute('**/deadlines*', saveHandler).catch(() => undefined);
    }
    expect(postCalls).toBe(1);

    const savedRows = await prisma.deadline.findMany({
      where: { matterId: matter.id, title: finalTitle },
    });
    expect(savedRows).toHaveLength(1);
    expect(savedRows[0].status).toBe('DRAFT');

    // Reopening create dialog yields blank form (no resurrected draft)
    await expect(page).not.toHaveURL(/create=1/);
    await page.getByTestId('new-deadline-button').click();
    await expect(createDialog).toBeVisible();
    await expect(page.getByTestId('deadline-title-input')).toHaveValue('');
    await expect(page.getByTestId('deadline-matter-select')).toHaveValue('');
    await page.keyboard.press('Escape');

    // 5. User-switch isolation: dirty draft on owner does NOT leak to ownerB
    await page.getByTestId('new-deadline-button').click();
    await page.getByTestId('deadline-title-input').fill(`مسودة مستخدم أول ${runId}`);
    const ctxB = await browser.newContext();
    const pageB = await ctxB.newPage();
    try {
      await signInWithTotp(pageB, ownerB);
      await pageB.goto('/deadlines?create=1');
      await expectShellReady(pageB);
      await expect(pageB.getByTestId('deadline-title-input')).toHaveValue('');
    } finally {
      await ctxB.close();
    }

    // 6. MAINTAINER denial on /deadlines?create=1
    const { pool } = createValidatedTestPool();
    const maintainerEmail = `t04.v04a1.mnt.${maintainerId.slice(0, 8)}@office.test`;
    const maintainerPass = `MntV04a1!${maintainerId.slice(0, 8)}`;
    const hashed = await hashPassword(maintainerPass);
    await pool.query(
      'INSERT INTO "user" (id, name, email, "emailVerified", role, "twoFactorEnabled", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, $4, false, NOW(), NOW())',
      [maintainerId, 'مسؤول صيانة V04a1', maintainerEmail, 'MAINTAINER'],
    );
    await pool.query(
      'INSERT INTO "account" (id, "userId", "providerId", "accountId", password, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, NOW(), NOW())',
      [randomUUID(), maintainerId, 'credential', maintainerId, hashed],
    );
    const mCtx = await browser.newContext();
    const mPage = await mCtx.newPage();
    try {
      await mPage.goto(T04_ROUTES.login);
      await mPage.locator('#email').fill(maintainerEmail);
      await mPage.locator('#password').fill(maintainerPass);
      await mPage.getByRole('button', { name: 'دخول', exact: true }).click();
      await mPage.waitForURL((u) => u.pathname !== T04_ROUTES.login);
      await mPage.goto('/deadlines?create=1');
      await expect(mPage.getByTestId('deadline-title-input')).toHaveCount(0);
      await expect(mPage.getByTestId('deadlines-view')).toHaveCount(0);
    } finally {
      await mCtx.close();
      await cleanupTrackedFixtures(pool, { userIds: [maintainerId] });
      await pool.end();
    }
  } finally {
    const { pool } = createValidatedTestPool();
    try {
      if (matterIds.length > 0) await cleanupMatterFixtures(prisma, matterIds);
      if (courtIds.length > 0) await cleanupReferenceFixtures(prisma, { courtIds });
      for (const u of [owner, ownerB]) {
        await deleteAuditEventsForTest(prisma, { userId: u.id });
        await prisma.idempotencyRecord.deleteMany({ where: { actorId: u.id } });
        await cleanupTrackedFixtures(pool, { userIds: [u.id] });
        await deleteT04Owner(u.id);
      }
    } finally {
      await pool.end();
    }
  }
});

test('V04a-2: Direct dialog URLs load without production hydration errors or console/page errors @once', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  const owner = await seedT04Owner({ label: `v04a2-${randomUUID().slice(0, 6)}` });
  const prisma = getPrismaClient();
  const runId = randomUUID().slice(0, 6);
  const matterIds: string[] = [];

  try {
    const matter = await prisma.matter.create({
      data: {
        fileCode: `LO-2026-${runId}-V42`,
        title: `ملف فحص التميؤ ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    matterIds.push(matter.id);

    const draft = await prisma.deadline.create({
      data: {
        matterId: matter.id,
        title: `مسودة فحص التميؤ ${runId}`,
        status: 'DRAFT',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });

    // Sign in once to capture storageState, then open cold browser contexts per URL
    const authCtx = await browser.newContext({ locale: 'ar-EG', timezoneId: 'Africa/Cairo' });
    const authPage = await authCtx.newPage();
    await signInWithTotp(authPage, owner);
    const storageState = await authCtx.storageState();
    await authCtx.close();

    const urlsToVerify: Array<{
      url: string;
      expectedDialogName: string | null;
      expectedDraftTitle?: string;
    }> = [
      { url: '/deadlines', expectedDialogName: null },
      { url: '/deadlines?create=1', expectedDialogName: 'تسجيل موعد قانوني جديد' },
      {
        url: `/deadlines?review=${draft.id}`,
        expectedDialogName: 'مراجعة واعتماد الموعد القانوني',
        expectedDraftTitle: draft.title,
      },
      {
        url: `/deadlines?create=1&review=${draft.id}`,
        expectedDialogName: 'مراجعة واعتماد الموعد القانوني',
        expectedDraftTitle: draft.title,
      },
      {
        url: `/deadlines?review=${draft.id}&create=1`,
        expectedDialogName: 'مراجعة واعتماد الموعد القانوني',
        expectedDraftTitle: draft.title,
      },
      {
        url: '/deadlines?create=1&review=00000000-0000-0000-0000-000000000000',
        expectedDialogName: null,
      },
      { url: '/tasks?create=1', expectedDialogName: 'إضافة مهمة متابعة جديدة' },
    ];

    for (const tc of urlsToVerify) {
      const coldCtx = await browser.newContext({
        storageState,
        locale: 'ar-EG',
        timezoneId: 'Africa/Cairo',
      });
      const coldPage = await coldCtx.newPage();
      const errors: string[] = [];
      coldPage.on('pageerror', (err) => errors.push(`pageerror(${tc.url}): ${err.message}`));
      coldPage.on('console', (msg) => {
        const text = msg.text();
        if (
          msg.type() === 'error' ||
          /#418|hydrat/i.test(text)
        ) {
          errors.push(`console.${msg.type()}(${tc.url}): ${text}`);
        }
      });

      try {
        await coldPage.goto(tc.url);
        await expectShellReady(coldPage);
        await coldPage.reload();
        await expectShellReady(coldPage);

        if (tc.expectedDialogName) {
          const dlg = coldPage.getByRole('dialog', { name: tc.expectedDialogName });
          await expect(dlg).toHaveCount(1);
          await expect(dlg).toBeVisible();
          await expect(coldPage.getByRole('dialog')).toHaveCount(1);
          if (tc.expectedDraftTitle) {
            await expect(coldPage.getByTestId('deadline-title-input')).toHaveValue(tc.expectedDraftTitle);
          }
          await coldPage.keyboard.press('Escape');
          await expect(dlg).toBeHidden();
          expect(await coldPage.evaluate(() => getComputedStyle(document.body).overflow)).not.toBe('hidden');
        } else {
          await expect(coldPage.getByRole('dialog')).toHaveCount(0);
        }

        expect(errors, `Hydration/console errors on ${tc.url}: ${errors.join('; ')}`).toEqual([]);
      } finally {
        await coldCtx.close();
      }
    }

    // Soft links, repeated activation, Back/Forward, and ordinary new-deadline-button remain error-free
    const navCtx = await browser.newContext({
      storageState,
      locale: 'ar-EG',
      timezoneId: 'Africa/Cairo',
    });
    const navPage = await navCtx.newPage();
    const navErrors: string[] = [];
    navPage.on('pageerror', (err) => navErrors.push(`pageerror: ${err.message}`));
    navPage.on('console', (msg) => {
      if (msg.type() === 'error' || /#418|hydrat/i.test(msg.text())) {
        navErrors.push(`console.${msg.type()}: ${msg.text()}`);
      }
    });
    try {
      await navPage.goto('/matters');
      await expectShellReady(navPage);
      await navPage.getByTestId('header-quick-add-button').click();
      await navPage.getByTestId('quick-add-sheet').getByRole('link', { name: /موعد قانوني جديد/ }).click();
      await expect(navPage.getByRole('dialog', { name: 'تسجيل موعد قانوني جديد' })).toBeVisible();
      await navPage.goBack();
      await expect(navPage).toHaveURL(/\/matters$/);
      await navPage.goForward();
      await expect(navPage.getByRole('dialog', { name: 'تسجيل موعد قانوني جديد' })).toBeVisible();
      await navPage.keyboard.press('Escape');
      await expect(navPage.getByRole('dialog')).toHaveCount(0);
      await navPage.getByTestId('new-deadline-button').click();
      await expect(navPage.getByRole('dialog', { name: 'تسجيل موعد قانوني جديد' })).toBeVisible();
      await navPage.keyboard.press('Escape');
      expect(await navPage.evaluate(() => getComputedStyle(document.body).overflow)).not.toBe('hidden');
      expect(navErrors).toEqual([]);
    } finally {
      await navCtx.close();
    }
  } finally {
    const { pool } = createValidatedTestPool();
    try {
      if (matterIds.length > 0) await cleanupMatterFixtures(prisma, matterIds);
      await deleteAuditEventsForTest(prisma, { userId: owner.id });
      await prisma.idempotencyRecord.deleteMany({ where: { actorId: owner.id } });
      await cleanupTrackedFixtures(pool, { userIds: [owner.id] });
      await deleteT04Owner(owner.id);
    } finally {
      await pool.end();
    }
  }
});


test('R03a-1: Responsive matrix including 375x667 and 568x320 landscape at 100% and 200% keeps usable height, targets, drawer, modal, and role nav @once', async ({
  t04OwnerPage: ownerPage,
  browser,
}) => {
  test.setTimeout(120_000);

  const viewports = [
    { width: 375, height: 667 },
    { width: 568, height: 320 },
  ];

  for (const vp of viewports) {
    await ownerPage.setViewportSize(vp);
    await ownerPage.goto(T04_ROUTES.today);
    await expectShellReady(ownerPage);

    for (const scale of ['100%', '200%'] as const) {
      await ownerPage.addStyleTag({
        content: `html { font-size: ${scale === '200%' ? '32px' : '16px'} !important; }`,
      });
      await ownerPage.evaluate(() => document.fonts.ready);
      await nextPaint(ownerPage);
      await expectNoPageOverflow(ownerPage);
      await assertMobileBottomNavCaptionsAndWordmark(ownerPage, vp.width, scale, [
        'التقارير',
        'حالة التشغيل',
        'الأجندة',
      ]);
    }
  }

  // Deep check at 568x320 landscape @ 200% text
  await ownerPage.setViewportSize({ width: 568, height: 320 });
  await ownerPage.goto(T04_ROUTES.today);
  await expectShellReady(ownerPage);
  await ownerPage.addStyleTag({ content: 'html { font-size: 32px !important; }' });
  await ownerPage.evaluate(() => document.fonts.ready);
  await nextPaint(ownerPage);
  await expectNoPageOverflow(ownerPage);

  const landscapeMetrics = await ownerPage.evaluate(() => {
    const header = document.querySelector('[data-testid="app-header"]');
    const nav = document.querySelector('[data-testid="mobile-bottom-nav"]');
    const headerPos = header ? getComputedStyle(header).position : 'static';
    const navPos = nav ? getComputedStyle(nav).position : 'static';
    const headerBottom = header && (headerPos === 'fixed' || headerPos === 'sticky')
      ? header.getBoundingClientRect().bottom
      : 0;
    const footTop = nav && (navPos === 'fixed' || navPos === 'sticky')
      ? nav.getBoundingClientRect().top
      : window.innerHeight;
    return {
      usableHeight: footTop - headerBottom,
      headerPos,
      navPos,
      innerHeight: window.innerHeight,
    };
  });
  expect(
    landscapeMetrics.usableHeight,
    `Usable height at 568x320 @ 200% (${landscapeMetrics.usableHeight}px) must be >= 150px`,
  ).toBeGreaterThanOrEqual(150);

  // At least one complete 44x44 interactive target + context is visible and hit-testable
  const quickAdd = ownerPage.getByTestId(T04_TEST_IDS.mobileQuickAdd);
  await expectTouchTarget(quickAdd, 44);
  await expectNotCovered(ownerPage, quickAdd);

  const lastFocusable = ownerPage
    .locator('#main-content a[href], #main-content button:not([disabled])')
    .last();
  if ((await lastFocusable.count()) > 0) {
    await expectNotCovered(ownerPage, lastFocusable);
  }

  // More drawer & modal work cleanly at 568x320 @ 200%
  await ownerPage.getByTestId('mobile-nav-menu').click();
  const drawer = ownerPage.getByTestId(T04_TEST_IDS.tabletDrawer);
  await expect(drawer).toBeVisible();
  await ownerPage.keyboard.press('Escape');
  await expect(drawer).toBeHidden();

  await ownerPage.getByTestId(T04_TEST_IDS.mobileQuickAdd).click();
  const sheet = ownerPage.getByTestId('quick-add-sheet');
  await expect(sheet).toBeVisible();
  await ownerPage.keyboard.press('Escape');
  await expect(sheet).toBeHidden();

  // Rotating back to 390x844 portrait restores fixed header & bottom nav cleanly
  await ownerPage.setViewportSize({ width: 390, height: 844 });
  await nextPaint(ownerPage);
  await expectNoPageOverflow(ownerPage);
  const portraitPositions = await ownerPage.evaluate(() => {
    const header = document.querySelector('[data-testid="app-header"]');
    const nav = document.querySelector('[data-testid="mobile-bottom-nav"]');
    return {
      headerPos: header?.parentElement ? getComputedStyle(header.parentElement).position : null,
      navPos: nav ? getComputedStyle(nav).position : null,
    };
  });
  expect(portraitPositions.headerPos === 'fixed' || portraitPositions.headerPos === 'sticky').toBe(true);
  expect(portraitPositions.navPos).toBe('fixed');

  // MAINTAINER at 568x320 @ 200%
  const { pool } = createValidatedTestPool();
  const maintainerId = randomUUID();
  const maintainerEmail = `t04.r03a1.mnt.${maintainerId.slice(0, 8)}@office.test`;
  const maintainerPass = `MntR03a1!${maintainerId.slice(0, 8)}`;
  const hashed = await hashPassword(maintainerPass);
  await pool.query(
    'INSERT INTO "user" (id, name, email, "emailVerified", role, "twoFactorEnabled", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, $4, false, NOW(), NOW())',
    [maintainerId, 'مسؤول صيانة R03a1', maintainerEmail, 'MAINTAINER'],
  );
  await pool.query(
    'INSERT INTO "account" (id, "userId", "providerId", "accountId", password, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, NOW(), NOW())',
    [randomUUID(), maintainerId, 'credential', maintainerId, hashed],
  );

  const mCtx = await browser.newContext();
  const mPage = await mCtx.newPage();
  try {
    await mPage.goto(T04_ROUTES.login);
    await mPage.locator('#email').fill(maintainerEmail);
    await mPage.locator('#password').fill(maintainerPass);
    await mPage.getByRole('button', { name: 'دخول', exact: true }).click();
    await mPage.waitForURL((u) => u.pathname !== T04_ROUTES.login);

    await mPage.setViewportSize({ width: 568, height: 320 });
    await mPage.goto(T04_ROUTES.operations);
    await expectShellReady(mPage);
    await mPage.addStyleTag({ content: 'html { font-size: 32px !important; }' });
    await mPage.evaluate(() => document.fonts.ready);
    await nextPaint(mPage);
    await expectNoPageOverflow(mPage);
    await assertMobileBottomNavCaptionsAndWordmark(mPage, 568, '200%', ['حالة التشغيل'], 3);
  } finally {
    await mCtx.close();
    await cleanupTrackedFixtures(pool, { userIds: [maintainerId] });
    await pool.end();
  }
});

test('V04a-1: Back keeps saved deadline drafts independent when another record is viewed, changed, saved or discarded @once', async ({ page }) => {
  const owner = await seedT04Owner({ label: 'v04-switch-' + randomUUID().slice(0, 6) });
  const prisma = getPrismaClient();
  const runId = randomUUID().slice(0, 6);
  const matterIds: string[] = [];
  try {
    const matter = await prisma.matter.create({
      data: {
        fileCode: 'LO-2026-' + runId + '-SW',
        title: 'ملف اختبار الاستعادة ' + runId,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    matterIds.push(matter.id);
    const create = (title: string) => prisma.deadline.create({
      data: {
        matterId: matter.id,
        title,
        dueDate: new Date(formatCairoOffsetYmd(1) + 'T00:00:00Z'),
        status: 'DRAFT',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    const a = await create('المسودة الأولى');
    const b = await create('المسودة الثانية');
    await signInWithTotp(page, owner);
    await page.goto('/today');
    const notes = page.getByTestId('deadline-basis-input');
    const source = page.getByTestId('deadline-source-input');
    const time = page.getByTestId('deadline-time-input');
    const open = async (record: typeof a) => {
      await page.locator('a[href="/deadlines?review=' + record.id + '"]').click();
      await expect(page.getByTestId('deadline-title-input')).toHaveValue(record.title);
    };
    const back = async () => {
      await page.goBack();
      await expect(page).toHaveURL(/\/today$/);
    };
    const checkA = async () => {
      await open(a);
      await expect(notes).toHaveValue('ملاحظة أولى');
      await expect(source).toHaveValue('المصدر الأول');
      await expect(time).toHaveValue('15:22');
    };
    await open(a);
    await notes.fill('ملاحظة أولى');
    await source.fill('المصدر الأول');
    await time.fill('15:22');
    await back();
    await open(b);
    await expect(notes).toHaveValue('');
    await back();
    await checkA();
    await back();
    await open(b);
    await notes.fill('ملاحظة ثانية');
    await back();
    await checkA();
    await back();
    await open(b);
    await expect(notes).toHaveValue('ملاحظة ثانية');
    await page.getByTestId('save-deadline-draft-button').click();
    await expect(notes).toBeHidden();
    await back();
    await checkA();
    expect((await prisma.deadline.findUniqueOrThrow({ where: { id: b.id } })).basisNotes).toBe('ملاحظة ثانية');
    expect((await prisma.deadline.findUniqueOrThrow({ where: { id: a.id } })).basisNotes).toBeNull();
    await page.keyboard.press('Escape');
    await expect(notes).toBeHidden();
    await back();
    await open(a);
    await expect(notes).toHaveValue('');
    await expect(time).toHaveValue('');
    await expect(source).toHaveValue('');
  } finally {
    const { pool } = createValidatedTestPool();
    try {
      if (matterIds.length > 0) await cleanupMatterFixtures(prisma, matterIds);
      await deleteAuditEventsForTest(prisma, { userId: owner.id });
      await prisma.idempotencyRecord.deleteMany({ where: { actorId: owner.id } });
      await cleanupTrackedFixtures(pool, { userIds: [owner.id] });
      await deleteT04Owner(owner.id);
    } finally {
      await pool.end();
    }
  }
});


test('V04a-1: Two-window concurrency, conflict recovery, Forward, mid-edit Save/Confirm, and non-editable draft protection @once', async ({
  browser,
}) => {
  test.setTimeout(150_000);
  const owner = await seedT04Owner({ label: `v04a1-conc-${randomUUID().slice(0, 6)}` });
  const prisma = getPrismaClient();
  const runId = randomUUID().slice(0, 6);
  const matterIds: string[] = [];
  const courtIds: string[] = [];

  try {
    const court = await prisma.court.create({
      data: { name: `محكمة V04a1C ${runId}`, createdById: owner.id, updatedById: owner.id },
    });
    courtIds.push(court.id);

    const matter = await prisma.matter.create({
      data: {
        fileCode: `LO-2026-${runId}-V4C`,
        title: `ملف تزامن المسودات ${runId}`,
        kind: 'LITIGATION',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });
    matterIds.push(matter.id);

    const proceeding = await prisma.proceeding.create({
      data: {
        matterId: matter.id,
        courtId: court.id,
        instance: 'FIRST_INSTANCE',
        numberText: '0142',
        yearLabel: '2026',
        registerType: 'مدني',
        status: 'ACTIVE',
        createdById: owner.id,
        updatedById: owner.id,
      },
    });

    const tomorrowYmd = formatCairoOffsetYmd(1);
    const tomorrowObj = new Date(`${tomorrowYmd}T00:00:00.000Z`);

    const makeDraftRow = (tag: string) =>
      prisma.deadline.create({
        data: {
          matterId: matter.id,
          title: `مسودة ${tag} ${runId}`,
          dueDate: tomorrowObj,
          status: 'DRAFT',
          source: `إعلان ${tag} ${runId}`,
          basisNotes: `سند أولي ${tag} ${runId}`,
          createdById: owner.id,
          updatedById: owner.id,
        },
      });

    const draftToday = await makeDraftRow('اليوم');
    const draftFwd = await makeDraftRow('تقدم');
    const draftMidSave = await makeDraftRow('حفظ');
    const draftMidConfirm = await makeDraftRow('اعتماد');
    const draftNonEdit = await makeDraftRow('غير_قابل');

    const ctx = await browser.newContext({ locale: 'ar-EG', timezoneId: 'Africa/Cairo' });
    const pageA = await ctx.newPage();
    const pageB = await ctx.newPage();

    try {
      await signInWithTotp(pageA, owner);

      // (a) Today review link click after B saved (Save Draft)
      await pageA.goto('/today');
      await expectShellReady(pageA);
      await pageA.locator(`a[href="/deadlines?review=${draftToday.id}"]`).click();
      await expect(pageA).toHaveURL(new RegExp(`/deadlines\\?review=${draftToday.id}`));
      const dialogA = pageA.getByRole('dialog', { name: 'مراجعة واعتماد الموعد القانوني' });
      await expect(dialogA).toBeVisible();

      const noteTodayA = `مذكرة نافذة أ ${runId}`;
      const sourceA = 'إعلان من المحضر';
      await pageA.getByTestId('deadline-basis-input').fill(noteTodayA);
      await pageA.getByTestId('deadline-time-input').fill('10:18');
      await pageA.getByTestId('deadline-source-input').fill(sourceA);
      await pageA.getByTestId('deadline-proceeding-select').selectOption(proceeding.id);
      await pageA.goBack();
      await expect(pageA).toHaveURL(/\/today$/);

      await pageB.goto(`/deadlines?review=${draftToday.id}`);
      await expectShellReady(pageB);
      const dialogB = pageB.getByRole('dialog', { name: 'مراجعة واعتماد الموعد القانوني' });
      await expect(dialogB).toBeVisible();
      const titleTodayB = `عنوان نافذة ب ${runId}`;
      const dateTodayB = formatCairoOffsetYmd(3);
      await pageB.getByTestId('deadline-title-input').fill(titleTodayB);
      await pageB.getByTestId('deadline-date-input').fill(dateTodayB);
      await pageB.getByTestId('save-deadline-draft-button').click();
      await expect(dialogB).toBeHidden();

      const afterTodayB = await prisma.deadline.findUniqueOrThrow({ where: { id: draftToday.id } });
      expect(afterTodayB.version).toBe(2);
      expect(afterTodayB.status).toBe('DRAFT');
      expect(afterTodayB.title).toBe(titleTodayB);
      expect(afterTodayB.dueDate?.toISOString().slice(0, 10)).toBe(dateTodayB);
      const auditAfterTodayB = await prisma.auditEvent.count({ where: { entityId: draftToday.id } });

      const todayGetPromise = pageA.waitForResponse(
        (res) => res.url().includes(`/deadlines?review=${draftToday.id}`) && res.request().method() === 'GET' && res.status() === 200,
      );
      await pageA.locator(`a[href="/deadlines?review=${draftToday.id}"]`).click();
      await todayGetPromise;
      await expect(dialogA).toBeVisible();
      await expect(pageA.getByTestId('deadline-conflict-banner')).toBeVisible();
      await expect(pageA.getByTestId('deadline-conflict-comparison')).toBeVisible();
      await expect(pageA.getByTestId('deadline-review-checkbox')).not.toBeChecked();
      await expect(pageA.getByTestId('save-deadline-draft-button')).toBeDisabled();
      expect(await prisma.auditEvent.count({ where: { entityId: draftToday.id } })).toBe(auditAfterTodayB);

      // Explicit recovery: Load latest -> preserved note stays -> Copy local notes -> Save Draft
      await pageA.getByTestId('deadline-conflict-load-latest-button').click();
      await expect(pageA.getByTestId('deadline-title-input')).toHaveValue(titleTodayB);
      await expect(pageA.getByTestId('deadline-date-input')).toHaveValue(formatIsoToArabicDmy(dateTodayB));
      await expect(pageA.getByTestId('deadline-date-input')).toHaveAttribute('data-iso-value', dateTodayB);
      const reference = pageA.getByTestId('deadline-preserved-local-draft');
      await expect(reference).toContainText(noteTodayA);
      await expect(reference).toContainText(sourceA);
      await expect(reference).toContainText('10:18');
      await expect(reference).toContainText('0142');

      // Recovery actions must stay within the dialog even with enlarged Arabic text.
      const originalViewport = pageA.viewportSize()!;
      const originalFontSize = await pageA.evaluate(() => document.documentElement.style.fontSize);
      await pageA.setViewportSize({ width: 320, height: 800 });
      await pageA.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
      await nextPaint(pageA);
      const overflow = await reference.evaluate((card) => {
        const dialog = card.closest('[role="dialog"]')!;
        return [document.documentElement, dialog, card].map((el) => el.scrollWidth - el.clientWidth);
      });
      expect(overflow).toEqual([0, 0, 0]);
      await pageA.evaluate((size) => { document.documentElement.style.fontSize = size; }, originalFontSize);
      await pageA.setViewportSize(originalViewport);
      await nextPaint(pageA);
      await expect(pageA.getByTestId('deadline-time-input')).toHaveValue('');
      await expect(pageA.getByTestId('deadline-source-input')).toHaveValue(draftToday.source!);
      await expect(pageA.getByTestId('deadline-proceeding-select')).toHaveValue('');
      // The reference must remain available even before a field has been reapplied.
      await pageA.goBack();
      await expect(pageA).toHaveURL(/\/today$/);
      await pageA.locator(`a[href="/deadlines?review=${draftToday.id}"]`).click();
      await expect(reference).toContainText(sourceA);
      await expect(reference).toContainText('10:18');
      await pageA.getByTestId('deadline-review-checkbox').check();
      await reference.getByTestId('deadline-copy-local-time-button').click();
      await expect(pageA.getByTestId('deadline-time-input')).toBeFocused();
      await expect(pageA.getByTestId('deadline-review-checkbox')).not.toBeChecked();
      await reference.getByTestId('deadline-copy-local-source-button').click();
      await expect(pageA.getByTestId('deadline-source-input')).toBeFocused();
      await reference.getByTestId('deadline-copy-local-proceeding-button').click();
      await expect(pageA.getByTestId('deadline-proceeding-select')).toBeFocused();
      await expect(pageA.getByTestId('deadline-review-checkbox')).not.toBeChecked();
      await pageA.getByTestId('deadline-copy-local-notes-button').click();
      await expect(pageA.getByTestId('deadline-basis-input')).toHaveValue(noteTodayA);
      await pageA.getByTestId('save-deadline-draft-button').click();
      await expect(dialogA).toBeHidden();

      const afterTodayA = await prisma.deadline.findUniqueOrThrow({ where: { id: draftToday.id } });
      expect(afterTodayA.version).toBe(3);
      expect(afterTodayA.status).toBe('DRAFT');
      expect(afterTodayA.title).toBe(titleTodayB);
      expect(afterTodayA.dueDate?.toISOString().slice(0, 10)).toBe(dateTodayB);
      expect(afterTodayA.basisNotes).toBe(noteTodayA);
      expect(afterTodayA.source).toBe(sourceA);
      expect(afterTodayA.dueTime).toBe('10:18');
      expect(afterTodayA.proceedingId).toBe(proceeding.id);

      // Save closes the dialog before the router finishes removing ?review.
      // Check both reload paths without racing the URL replacement.
      await expect(pageA).toHaveURL(/\/deadlines$/);
      await pageA.reload();
      await expectShellReady(pageA);
      await expect(dialogA).toBeHidden();
      await pageA.goto(`/deadlines?review=${draftToday.id}`);
      await expectShellReady(pageA);
      await expect(dialogA).toBeVisible();
      await pageA.reload();
      await expectShellReady(pageA);
      await expect(dialogA).toBeVisible();
      await expect(pageA.getByTestId('deadline-conflict-banner')).toHaveCount(0);
      await expect(pageA.getByTestId('deadline-title-input')).toHaveValue(titleTodayB);
      await expect(pageA.getByTestId('deadline-basis-input')).toHaveValue(noteTodayA);
      await pageA.keyboard.press('Escape');
      await expect(dialogA).toBeHidden();
      await pageA.goto('/deadlines?tab=DRAFT');
      await expectShellReady(pageA);
      await pageA.getByTestId(`open-deadline-button-${draftToday.id}`).click();
      await expect(dialogA).toBeVisible();
      await expect(pageA.getByTestId('deadline-conflict-banner')).toHaveCount(0);
      await expect(pageA.getByTestId('deadline-title-input')).toHaveValue(titleTodayB);
      await expect(pageA.getByTestId('deadline-basis-input')).toHaveValue(noteTodayA);
      await pageA.keyboard.press('Escape');
      await expect(dialogA).toBeHidden();

      // (b) Browser Forward path (including cached route)
      await pageA.goto('/today');
      await expectShellReady(pageA);
      await pageA.locator(`a[href="/deadlines?review=${draftFwd.id}"]`).click();
      await expect(pageA).toHaveURL(new RegExp(`/deadlines\\?review=${draftFwd.id}`));
      await expectShellReady(pageA);
      await expect(dialogA).toBeVisible();
      const noteFwdA = `مذكرة تقدم أ ${runId}`;
      await pageA.getByTestId('deadline-basis-input').fill(noteFwdA);
      await pageA.goBack();
      await expect(pageA).toHaveURL(/\/today$/);

      await pageB.goto(`/deadlines?review=${draftFwd.id}`);
      await expectShellReady(pageB);
      const titleFwdB = `عنوان تقدم ب ${runId}`;
      const dateFwdB = '2027-01-21';
      await pageB.getByTestId('deadline-title-input').fill(titleFwdB);
      await pageB.getByTestId('deadline-date-input').fill(dateFwdB);
      await pageB.getByTestId('save-deadline-draft-button').click();
      await expect(dialogB).toBeHidden();
      const auditAfterFwdB = await prisma.auditEvent.count({ where: { entityId: draftFwd.id } });

      await pageA.goForward();
      await expect(pageA).toHaveURL(new RegExp(`/deadlines\\?review=${draftFwd.id}`));
      await expect(dialogA).toBeVisible();
      // If browser Forward served a cached v1 route, clicking Save Draft triggers server CONCURRENCY_CONFLICT;
      // if it revalidated v2 on mount, Save Draft is already disabled with the conflict banner visible.
      if (await pageA.getByTestId('save-deadline-draft-button').isEnabled()) {
        await pageA.getByTestId('save-deadline-draft-button').click();
      }
      await expect(pageA.getByTestId('deadline-conflict-banner')).toBeVisible();
      await expect(pageA.getByTestId('save-deadline-draft-button')).toBeDisabled();
      const checkFwdV2 = await prisma.deadline.findUniqueOrThrow({ where: { id: draftFwd.id } });
      expect(checkFwdV2.version).toBe(2);
      expect(checkFwdV2.title).toBe(titleFwdB);
      expect(await prisma.auditEvent.count({ where: { entityId: draftFwd.id } })).toBe(auditAfterFwdB);

      await pageA.getByTestId('deadline-conflict-load-latest-button').click();
      await pageA.getByTestId('deadline-copy-local-notes-button').click();
      await pageA.getByTestId('save-deadline-draft-button').click();
      await expect(dialogA).toBeHidden();
      const afterFwdA = await prisma.deadline.findUniqueOrThrow({ where: { id: draftFwd.id } });
      expect(afterFwdA.version).toBe(3);
      expect(afterFwdA.title).toBe(titleFwdB);
      expect(afterFwdA.dueDate?.toISOString().slice(0, 10)).toBe(dateFwdB);
      expect(afterFwdA.basisNotes).toBe(noteFwdA);

      // (c1) Mid-edit concurrency conflict: Save Draft (B saves v2 after A restores matching v1)
      await pageA.goto('/today');
      await expectShellReady(pageA);
      await pageA.locator(`a[href="/deadlines?review=${draftMidSave.id}"]`).click();
      await expect(dialogA).toBeVisible();
      const noteMidSaveA = `مذكرة منتصف الحفظ أ ${runId}`;
      await pageA.getByTestId('deadline-basis-input').fill(noteMidSaveA);
      await pageA.goBack();
      await expect(pageA).toHaveURL(/\/today$/);
      await pageA.locator(`a[href="/deadlines?review=${draftMidSave.id}"]`).click();
      await expect(dialogA).toBeVisible();
      await expect(pageA.getByTestId('deadline-basis-input')).toHaveValue(noteMidSaveA);
      await expect(pageA.getByTestId('deadline-conflict-banner')).toHaveCount(0);

      await pageB.goto(`/deadlines?review=${draftMidSave.id}`);
      await expectShellReady(pageB);
      const titleMidSaveB = `عنوان منتصف الحفظ ب ${runId}`;
      await pageB.getByTestId('deadline-title-input').fill(titleMidSaveB);
      await pageB.getByTestId('save-deadline-draft-button').click();
      await expect(dialogB).toBeHidden();
      const auditMidSaveB = await prisma.auditEvent.count({ where: { entityId: draftMidSave.id } });

      await pageA.getByTestId('save-deadline-draft-button').click();
      await expect(pageA.getByTestId('deadline-conflict-banner')).toBeVisible();
      await expect(pageA.getByTestId('deadline-basis-input')).toHaveValue(noteMidSaveA);
      const checkMidSaveV2 = await prisma.deadline.findUniqueOrThrow({ where: { id: draftMidSave.id } });
      expect(checkMidSaveV2.version).toBe(2);
      expect(checkMidSaveV2.title).toBe(titleMidSaveB);
      expect(await prisma.auditEvent.count({ where: { entityId: draftMidSave.id } })).toBe(auditMidSaveB);

      await pageA.getByTestId('deadline-conflict-load-latest-button').click();
      await expect(pageA.getByTestId('deadline-preserved-local-draft')).toContainText(noteMidSaveA);
      await pageA.getByTestId('deadline-copy-local-notes-button').click();
      await pageA.getByTestId('save-deadline-draft-button').click();
      await expect(dialogA).toBeHidden();
      const afterMidSaveA = await prisma.deadline.findUniqueOrThrow({ where: { id: draftMidSave.id } });
      expect(afterMidSaveA.version).toBe(3);
      expect(afterMidSaveA.title).toBe(titleMidSaveB);
      expect(afterMidSaveA.basisNotes).toBe(noteMidSaveA);

      // (c2) Mid-edit concurrency conflict: Update-and-Confirm (B saves v2 before A confirms)
      await pageA.goto(`/deadlines?review=${draftMidConfirm.id}`);
      await expectShellReady(pageA);
      await expect(dialogA).toBeVisible();
      const noteMidConfirmA = `مذكرة منتصف الاعتماد أ ${runId}`;
      await pageA.getByTestId('deadline-basis-input').fill(noteMidConfirmA);
      await pageA.getByTestId('deadline-review-checkbox').check();

      await pageB.goto(`/deadlines?review=${draftMidConfirm.id}`);
      await expectShellReady(pageB);
      const titleMidConfirmB = `عنوان منتصف الاعتماد ب ${runId}`;
      const dateMidConfirmB = '2027-01-22';
      await pageB.getByTestId('deadline-title-input').fill(titleMidConfirmB);
      await pageB.getByTestId('deadline-date-input').fill(dateMidConfirmB);
      await pageB.getByTestId('save-deadline-draft-button').click();
      await expect(dialogB).toBeHidden();

      await pageA.getByTestId('confirm-deadline-button').click();
      await expect(pageA.getByTestId('deadline-conflict-banner')).toBeVisible();
      await expect(pageA.getByTestId('deadline-review-checkbox')).not.toBeChecked();
      const afterMidConfirmConflict = await prisma.deadline.findUniqueOrThrow({ where: { id: draftMidConfirm.id } });
      expect(afterMidConfirmConflict.status).toBe('DRAFT');
      expect(afterMidConfirmConflict.version).toBe(2);

      await pageA.getByTestId('deadline-conflict-load-latest-button').click();
      await pageA.getByTestId('deadline-copy-local-notes-button').click();
      await expect(pageA.getByTestId('deadline-review-checkbox')).not.toBeChecked();
      await pageA.getByTestId('deadline-review-checkbox').check();
      await pageA.getByTestId('confirm-deadline-button').click();
      await expect(dialogA).toBeHidden();

      const afterMidConfirmA = await prisma.deadline.findUniqueOrThrow({ where: { id: draftMidConfirm.id } });
      expect(afterMidConfirmA.status).toBe('CONFIRMED');
      expect(afterMidConfirmA.title).toBe(titleMidConfirmB);
      expect(afterMidConfirmA.dueDate?.toISOString().slice(0, 10)).toBe(dateMidConfirmB);
      expect(afterMidConfirmA.basisNotes).toBe(noteMidConfirmA);

      // (d) Non-editable draft conflict (B confirms draft while A has local edits)
      await pageA.goto('/today');
      await expectShellReady(pageA);
      await pageA.locator(`a[href="/deadlines?review=${draftNonEdit.id}"]`).click();
      await expect(pageA).toHaveURL(new RegExp(`/deadlines\\?review=${draftNonEdit.id}`));
      await expectShellReady(pageA);
      await expect(dialogA).toBeVisible();
      const noteNonEditA = `مذكرة غير قابل للتعديل ${runId}`;
      await pageA.getByTestId('deadline-basis-input').fill(noteNonEditA);
      await pageA.goBack();
      await expect(pageA).toHaveURL(/\/today$/);

      await pageB.goto(`/deadlines?review=${draftNonEdit.id}`);
      await expectShellReady(pageB);
      await pageB.getByTestId('deadline-review-checkbox').check();
      await pageB.getByTestId('confirm-deadline-button').click();
      await expect(dialogB).toBeHidden();
      const auditNonEditConfirmed = await prisma.auditEvent.count({ where: { entityId: draftNonEdit.id } });

      await pageA.goForward();
      await expect(pageA).toHaveURL(new RegExp(`/deadlines\\?review=${draftNonEdit.id}`));
      await expect(dialogA).toBeVisible();
      if (await pageA.getByTestId('save-deadline-draft-button').isEnabled()) {
        await pageA.getByTestId('save-deadline-draft-button').click();
      }
      await expect(pageA.getByTestId('deadline-conflict-banner')).toBeVisible();
      await expect(pageA.getByTestId('deadline-basis-input')).toHaveValue(noteNonEditA);
      await expect(pageA.getByTestId('save-deadline-draft-button')).toBeDisabled();
      await expect(pageA.getByTestId('confirm-deadline-button')).toBeDisabled();
      expect(await prisma.auditEvent.count({ where: { entityId: draftNonEdit.id } })).toBe(auditNonEditConfirmed);
    } finally {
      await ctx.close();
    }
  } finally {
    const { pool } = createValidatedTestPool();
    try {
      if (matterIds.length > 0) await cleanupMatterFixtures(prisma, matterIds);
      if (courtIds.length > 0) await cleanupReferenceFixtures(prisma, { courtIds });
      await deleteAuditEventsForTest(prisma, { userId: owner.id });
      await prisma.idempotencyRecord.deleteMany({ where: { actorId: owner.id } });
      await cleanupTrackedFixtures(pool, { userIds: [owner.id] });
      await deleteT04Owner(owner.id);
    } finally {
      await pool.end();
    }
  }
});

// =========================================================================
// Diwan 2.0 durable shell, security, settings & motion E2E checks (D2-01..03, D2-07)
// =========================================================================

const D2_DEMO_PHRASES = [
  'تجريبي',
  'نسخة تجريبية',
  'معاينة ٨:٤٥ ص',
  'إعادة ضبط التجربة',
  'تجربة الموبايل',
];

test('D2-01: OWNER navigates all 8 destinations across 1440/768/390/320, Back/Forward, Ctrl+K, 5-control bar, zero demo strings @once', async ({
  t04Page: page,
}) => {
  test.setTimeout(120_000);

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(err.message));

  const destinations = [
    { testId: T04_TEST_IDS.navHome, path: '/' },
    { testId: T04_TEST_IDS.navAgenda, path: '/agenda' },
    { testId: T04_TEST_IDS.navMatters, path: '/matters' },
    { testId: T04_TEST_IDS.navParties, path: '/parties' },
    { testId: T04_TEST_IDS.navDocuments, path: '/documents' },
    { testId: T04_TEST_IDS.navFinance, path: '/finance' },
    { testId: T04_TEST_IDS.navReports, path: '/reports' },
    { testId: T04_TEST_IDS.navSettings, path: '/settings' },
  ];

  // Desktop 1440x900: all 8 destinations, active state, Back/Forward, Ctrl+K
  await page.setViewportSize({ width: 1440, height: 900 });
  for (const dest of destinations) {
    await page.goto(dest.path);
    await expectShellReady(page);
    await expectNoPageOverflow(page);
    const activeLink = page.getByTestId(T04_TEST_IDS.desktopSidebar).getByTestId(dest.testId);
    await expect(activeLink).toBeVisible();
    await expect(activeLink).toHaveAttribute('aria-current', 'page');
    const bodyText = await page.locator('body').innerText();
    for (const phrase of D2_DEMO_PHRASES) {
      expect(bodyText, `Forbidden demo string "${phrase}" on ${dest.path}`).not.toContain(phrase);
    }
  }

  // Back/Forward history navigation check
  await page.goBack();
  await expect(page).toHaveURL(/\/reports$/);
  await page.goForward();
  await expect(page).toHaveURL(/\/settings$/);

  // Ctrl+K command palette opens and closes with focus restored
  const trigger = page.getByTestId('command-palette-trigger');
  await trigger.focus();
  await page.keyboard.press('Control+k');
  const dialog = page.getByTestId('command-palette-dialog');
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();

  // Tablet 768x900: drawer exposes all 8 destinations
  await page.setViewportSize({ width: 768, height: 900 });
  await page.goto('/');
  await expectShellReady(page);
  await expectNoPageOverflow(page);
  await page.getByTestId(T04_TEST_IDS.drawerToggle).click();
  const drawer = page.getByTestId(T04_TEST_IDS.tabletDrawer);
  await expect(drawer).toBeVisible();
  for (const dest of destinations) {
    await expect(drawer.getByTestId(dest.testId)).toBeVisible();
  }
  await page.keyboard.press('Escape');
  await expect(drawer).toBeHidden();

  // Mobile 390x844 and 320x800: 5-control bottom bar, zero horizontal overflow
  for (const vp of [
    { width: 390, height: 844 },
    { width: 320, height: 800 },
  ]) {
    await page.setViewportSize(vp);
    await page.goto('/');
    await expectShellReady(page);
    await expectNoPageOverflow(page);
    const bottomNav = page.getByTestId(T04_TEST_IDS.mobileBottomNav);
    await expect(bottomNav).toBeVisible();
    await expect(bottomNav.locator('a, button')).toHaveCount(5);
    await expect(bottomNav.getByTestId(T04_TEST_IDS.navHome)).toBeVisible();
    await expect(bottomNav.getByTestId(T04_TEST_IDS.navAgenda)).toBeVisible();
    await expect(bottomNav.getByTestId(T04_TEST_IDS.mobileQuickAdd)).toBeVisible();
    await expect(bottomNav.getByTestId(T04_TEST_IDS.navMatters)).toBeVisible();
    await expect(bottomNav.getByTestId(T04_TEST_IDS.mobileNavMenu)).toBeVisible();
  }

  expect(pageErrors, `Unexpected pageerrors: ${pageErrors.join(' | ')}`).toEqual([]);
  expect(
    consoleErrors.filter((e) => /hydration|mismatch|uncaught/i.test(e)),
    `Unexpected console hydration errors: ${consoleErrors.join(' | ')}`,
  ).toEqual([]);
});

test('D2-02: MAINTAINER is strictly restricted on /, /settings, /api/home, drawer, and HTML output @once', async ({
  browser,
}) => {
  const { pool } = createValidatedTestPool();
  const maintainerId = randomUUID();
  const email = `d2.mnt.${maintainerId.slice(0, 8)}@office.test`;
  const password = `MntD2!${maintainerId.slice(0, 8)}`;
  const hashed = await hashPassword(password);

  await pool.query(
    'INSERT INTO "user" (id, name, email, "emailVerified", role, "twoFactorEnabled", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, $4, false, NOW(), NOW())',
    [maintainerId, 'مسؤول تشغيل D2', email, 'MAINTAINER'],
  );
  await pool.query(
    'INSERT INTO "account" (id, "userId", "providerId", "accountId", password, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, NOW(), NOW())',
    [randomUUID(), maintainerId, 'credential', maintainerId, hashed],
  );

  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  try {
    await page.goto(T04_ROUTES.login);
    await page.locator('#email').fill(email);
    await page.locator('#password').fill(password);
    await page.getByRole('button', { name: 'دخول', exact: true }).click();
    await page.waitForURL((url) => url.pathname !== T04_ROUTES.login);

    // 1. /api/home strictly returns 403 without client data
    const homeApiRes = await page.request.get('/api/home');
    expect(homeApiRes.status()).toBe(403);
    const homeApiText = await homeApiRes.text();
    expect(homeApiText).not.toContain('feesChargedPiastres');
    expect(homeApiText).not.toContain('tomorrowHearings');

    // 2. / renders DashboardStatus (not DiwanHomeView) and omits owner controls/data
    const homeRes = await page.goto('/');
    expect(homeRes?.status()).toBe(200);
    await expectShellReady(page);
    await expect(page.getByTestId(T04_TEST_IDS.dashboardHome)).toHaveCount(0);
    await expect(page.getByTestId('home-finance-summary')).toHaveCount(0);
    await expect(page.getByTestId('privacy-toggle-button')).toHaveCount(0);
    await expect(page.getByTestId('header-quick-add-button')).toHaveCount(0);
    const homeHtml = (await homeRes?.text()) ?? '';
    expect(homeHtml).not.toContain('feesChargedPiastres');
    expect(homeHtml).not.toContain('home-finance-summary');

    // 3. /settings exposes only motion + operations links, never privacy/security/courts/imports
    await page.goto('/settings');
    await expectShellReady(page);
    await expect(page.getByTestId('settings-hub')).toBeVisible();
    await expect(page.getByTestId('toggle-reduced-motion')).toBeVisible();
    await expect(page.getByTestId('settings-link-operations')).toBeVisible();
    await expect(page.getByTestId('toggle-privacy-mode')).toHaveCount(0);
    await expect(page.getByTestId('settings-link-office')).toHaveCount(0);
    await expect(page.getByTestId('settings-link-security')).toHaveCount(0);
    await expect(page.getByTestId('settings-link-courts')).toHaveCount(0);
    await expect(page.getByTestId('settings-link-imports')).toHaveCount(0);

    // 4. Mobile drawer exposes only 3 MAINTAINER bottom controls and no owner routes
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/');
    await expectShellReady(page);
    const bottomNav = page.getByTestId(T04_TEST_IDS.mobileBottomNav);
    await expect(bottomNav.locator('a, button')).toHaveCount(3);
    await expect(bottomNav.getByTestId(T04_TEST_IDS.mobileQuickAdd)).toHaveCount(0);
    await bottomNav.getByTestId(T04_TEST_IDS.mobileNavMenu).click();
    const drawer = page.getByTestId(T04_TEST_IDS.tabletDrawer);
    await expect(drawer).toBeVisible();
    await expect(drawer.getByTestId(T04_TEST_IDS.navMatters)).toHaveCount(0);
    await expect(drawer.getByTestId(T04_TEST_IDS.navFinance)).toHaveCount(0);
    await expect(drawer.getByTestId(T04_TEST_IDS.navParties)).toHaveCount(0);
    await expect(drawer.getByTestId('drawer-privacy-toggle')).toHaveCount(0);
    await page.keyboard.press('Escape');
  } finally {
    await ctx.close();
    await cleanupTrackedFixtures(pool, { userIds: [maintainerId] });
    await pool.end();
  }
});

test('D2-03: /settings live motion & privacy toggles work, clear on logout, and store zero secrets in web storage @once', async ({
  t04OwnerPage: page,
  t04Owner,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/settings');
  await expectShellReady(page);

  const motionToggle = page.getByTestId('toggle-reduced-motion');
  const privacyToggle = page.getByTestId('toggle-privacy-mode');
  const largeText = page.getByTestId('settings-large-text');
  const root = page.locator('html');
  await expect(largeText).toHaveAttribute('aria-pressed', 'false');
  await largeText.click();
  await expect(largeText).toHaveAttribute('aria-pressed', 'true');
  await expect(root).toHaveCSS('font-size', '18px');
  await largeText.click();
  await expect(root).toHaveCSS('font-size', '16px');


  await expect(motionToggle).toHaveAttribute('aria-pressed', 'false');
  await expect(privacyToggle).toHaveAttribute('aria-pressed', 'false');

  // Enable reduced motion live
  await motionToggle.click();
  await expect(motionToggle).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('[data-diwan-reduced-motion="true"]').first()).toBeAttached();

  // Enable privacy masking live and confirm masking on /
  await privacyToggle.click();
  await expect(privacyToggle).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId(T04_TEST_IDS.desktopSidebar).getByTestId(T04_TEST_IDS.navHome).click();
  await expect(page).toHaveURL(/\/$/);
  const financeCard = page.getByTestId('home-finance-summary');
  await expect(financeCard).toBeVisible();
  await expect(financeCard).toContainText('•••• ج.م');

  // Confirm zero confidential or preference leakage in localStorage/sessionStorage/IndexedDB
  const storageSnapshot = await page.evaluate(async () => {
    const ls = JSON.stringify(window.localStorage);
    const ss = JSON.stringify(window.sessionStorage);
    const idbDbs =
      typeof indexedDB !== 'undefined' && typeof indexedDB.databases === 'function'
        ? await indexedDB.databases()
        : [];
    return { ls, ss, idbNames: idbDbs.map((d) => d.name ?? '') };
  });
  expect(storageSnapshot.ls).not.toContain(t04Owner.email);
  expect(storageSnapshot.ss).not.toContain(t04Owner.email);
  expect(storageSnapshot.ls).not.toContain('privacyMode');
  expect(storageSnapshot.ss).not.toContain('privacyMode');
  expect(storageSnapshot.idbNames).toEqual([]);

  // Sign out and sign back in: actor-scoped in-memory preferences must reset
  await page.getByTestId(T04_TEST_IDS.desktopSidebar).getByTestId(T04_TEST_IDS.navLogout).click();
  await page.getByTestId('confirm-modal-confirm').click();
  await expect(page).toHaveURL(/\/login/);

  await signInWithTotp(page, t04Owner);
  await page.goto('/settings');
  await expectShellReady(page);
  await expect(page.getByTestId('toggle-reduced-motion')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.getByTestId('toggle-privacy-mode')).toHaveAttribute('aria-pressed', 'false');
  await expect(page.locator('[data-diwan-reduced-motion="true"]')).toHaveCount(0);
});

test('D2-07: Diwan 2.0 motion runs normally, stops under OS & Settings reduced motion, and handles rapid nav + dialog exit cleanly @desktop', async ({
  t04Page: page,
}) => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (err) => pageErrors.push(err.message));

  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/');
  await expectShellReady(page);

  // 1. Under normal motion, opening quick-add dialog triggers diwan-dialog-in animation class
  const quickAddTrigger = page.getByTestId('header-quick-add-button');
  await quickAddTrigger.click();
  const sheet = page.getByTestId('quick-add-sheet');
  await expect(sheet).toBeVisible();
  // Wait for the diwan-dialog-in entry animation to settle before measuring final resting bounds
  await sheet.evaluate(async (el) => {
    const anims = typeof el.getAnimations === 'function' ? el.getAnimations() : [];
    await Promise.allSettled(anims.map((a) => a.finished));
  });
  const dialogMotion = await sheet.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      hasClass: el.classList.contains('diwan-dialog-in'),
      animationName: cs.animationName,
      bodyOverflow: getComputedStyle(document.body).overflow,
    };
  });
  expect(dialogMotion.hasClass).toBe(true);
  expect(dialogMotion.animationName).not.toBe('none');

  // Escape closes dialog, restores focus to trigger, and clears scroll lock
  await page.keyboard.press('Escape');
  await expect(sheet).toBeHidden();
  await expect(quickAddTrigger).toBeFocused();
  expect(await page.evaluate(() => getComputedStyle(document.body).overflow)).not.toBe('hidden');

  // 2. Rapid navigation triggers diwan-arrive without throwing or leaving stuck state
  const sidebar = page.getByTestId(T04_TEST_IDS.desktopSidebar);
  await sidebar.getByTestId(T04_TEST_IDS.navAgenda).click();
  await sidebar.getByTestId(T04_TEST_IDS.navMatters).click();
  await sidebar.getByTestId(T04_TEST_IDS.navSettings).click();
  await expect(page).toHaveURL(/\/settings$/);
  await expect(page.locator('.diwan-arrive').first()).toBeAttached();

  // 3. Settings reduced motion toggle disables animations (animation-duration ~ 0s)
  await page.getByTestId('toggle-reduced-motion').click();
  await expect(page.locator('[data-diwan-reduced-motion="true"]').first()).toBeAttached();
  await page.getByTestId('header-quick-add-button').click();
  await expect(sheet).toBeVisible();
  const settingsReducedDuration = await sheet.evaluate((el) => getComputedStyle(el).animationDuration);
  expect(Number.parseFloat(settingsReducedDuration) || 0).toBeLessThanOrEqual(0.01);
  await page.keyboard.press('Escape');
  await expect(sheet).toBeHidden();

  // 4. OS prefers-reduced-motion: reduce also disables animations and disables toggle
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/settings');
  await expectShellReady(page);
  await expect(page.getByTestId('toggle-reduced-motion')).toBeDisabled();
  await page.getByTestId('header-quick-add-button').click();
  await expect(sheet).toBeVisible();
  const osReducedAnim = await sheet.evaluate((el) => ({
    animationName: getComputedStyle(el).animationName,
    animationDuration: Number.parseFloat(getComputedStyle(el).animationDuration) || 0,
  }));
  expect(osReducedAnim.animationName === 'none' || osReducedAnim.animationDuration <= 0.01).toBe(true);
  await page.keyboard.press('Escape');
  await expect(sheet).toBeHidden();

  expect(pageErrors, `Unexpected pageerrors: ${pageErrors.join(' | ')}`).toEqual([]);
  expect(
    consoleErrors.filter((e) => /hydration|mismatch|uncaught/i.test(e)),
    `Unexpected console errors: ${consoleErrors.join(' | ')}`,
  ).toEqual([]);
});
