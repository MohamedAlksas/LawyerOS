import { test, expect } from '../helpers/t04-fixtures';
import { T04_ROUTES, T04_TEST_IDS } from '../helpers/t04-constants';
import { currentTotp } from '../helpers/t04-auth';
import { expectNoPageOverflow, expectShellReady } from '../helpers/t04-layout';

/**
 * T04-11 — Official Diwan Brand Identity & 3.6s Cinematic Launch Animation regression suite.
 *
 * Tagged @once so it executes automatically in `npm run test:e2e:t04` and CI E2E (t03-t05).
 */

const FORBIDDEN_PROTOTYPE_LABELS = [
  'تخطّي المقدمة',
  'إعادة العرض',
  'إيقاف مؤقت',
  'demo@diwan.test',
  'Demo-only!',
  'الدخول بمفتاح مرور',
];

test.describe('Diwan official branding & 3.6s launch animation @once', () => {
  test('fresh browser opening on /login plays 3.6s intro once, stays non-skippable, blocks accidental submission, then unlocks single-logo login form @once', async ({
    browser,
  }, testInfo) => {
    const baseURL = testInfo.project.use.baseURL;
    const context = await browser.newContext({ baseURL });
    const page = await context.newPage();
    const authRequests: string[] = [];
    page.on('request', (req) => {
      if (req.method() === 'POST' && req.url().includes('/api/auth/')) {
        authRequests.push(req.url());
      }
    });

    try {
      await page.goto(T04_ROUTES.login, { waitUntil: 'domcontentloaded' });

      const stage = page.getByTestId('diwan-auth-stage');
      const card = page.getByTestId('diwan-auth-card');
      await expect(stage).toHaveAttribute('data-diwan-launch-state', 'playing');
      await expect(page.getByTestId('diwan-brand-logo')).toHaveCount(1);

      // Zero prototype / skip / demo UI controls exist at any point
      const bodyText = await page.locator('body').innerText();
      for (const forbidden of FORBIDDEN_PROTOTYPE_LABELS) {
        expect(bodyText).not.toContain(forbidden);
      }
      await expect(page.locator('input[type="range"]')).toHaveCount(0);

      // Verify accidental-input lock during active intro
      await expect(card).toHaveAttribute('inert', '');
      await expect(page.locator('#email')).toBeDisabled();
      await expect(page.locator('#password')).toBeDisabled();

      // Click, tap, Escape, Space, Enter during active intro must NOT skip or submit
      await page.mouse.click(200, 200);
      await page.keyboard.press('Escape');
      await page.keyboard.press('Space');
      await page.keyboard.press('Enter');
      await page.waitForTimeout(300);

      await expect(stage).toHaveAttribute('data-diwan-launch-state', 'playing');
      expect(authRequests).toEqual([]);

      // Wait for natural 3.6s settlement
      await expect(stage).toHaveAttribute('data-diwan-launch-state', 'complete', {
        timeout: 6_500,
      });
      await expect(card).not.toHaveAttribute('inert', /.*/);
      await expect(page.locator('#email')).toBeEnabled();
      await expect(page.locator('#password')).toBeEnabled();
      await expect(page.getByTestId('diwan-brand-logo')).toHaveCount(1);
      await expect(page.getByRole('button', { name: 'دخول' })).toBeEnabled();

      // Storage contract: only non-sensitive diwan_launch_seen='1' in sessionStorage, zero localStorage
      const storageState = await page.evaluate(() => ({
        ssSeen: window.sessionStorage.getItem('diwan_launch_seen'),
        ssKeys: Object.keys(window.sessionStorage),
        lsKeys: Object.keys(window.localStorage),
        htmlLaunchAttr: document.documentElement.getAttribute('data-diwan-launch'),
      }));
      expect(storageState.ssSeen).toBe('1');
      expect(storageState.ssKeys).toEqual(['diwan_launch_seen']);
      expect(storageState.lsKeys).toEqual([]);
      expect(storageState.htmlLaunchAttr).toBeNull();

      // Password visibility toggle toggles input type & aria-pressed cleanly
      const pwdInput = page.locator('#password');
      const pwdToggle = page.getByTestId('password-visibility-toggle');
      await expect(pwdInput).toHaveAttribute('type', 'password');
      await expect(pwdToggle).toHaveAttribute('aria-pressed', 'false');
      await pwdToggle.click();
      await expect(pwdInput).toHaveAttribute('type', 'text');
      await expect(pwdToggle).toHaveAttribute('aria-pressed', 'true');
      await pwdToggle.click();
      await expect(pwdInput).toHaveAttribute('type', 'password');
      await expect(pwdToggle).toHaveAttribute('aria-pressed', 'false');

      // Login validation error & invalid credentials do NOT replay intro
      await page.getByRole('button', { name: 'دخول' }).click();
      await expect(page.locator('#login-email-error')).toBeVisible();
      await expect(stage).toHaveAttribute('data-diwan-launch-state', 'complete');

      await page.locator('#email').fill('nonexistent.diwan@office.test');
      await page.locator('#password').fill('WrongPassword2026!');
      await page.getByRole('button', { name: 'دخول' }).click();
      await expect(page.locator('#login-error-alert')).toBeVisible();
      await expect(stage).toHaveAttribute('data-diwan-launch-state', 'complete');

      // Ordinary refresh does NOT replay intro
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.getByTestId('diwan-auth-stage')).toHaveAttribute(
        'data-diwan-launch-state',
        'complete'
      );
      await expect(page.locator('#email')).toBeEnabled();
      await expectNoPageOverflow(page);
    } finally {
      await context.close();
    }
  });

  test('fresh standalone PWA launch plays intro once, and a fresh new BrowserContext plays intro again @once', async ({
    browser,
  }, testInfo) => {
    const baseURL = testInfo.project.use.baseURL;
    const contextA = await browser.newContext({ baseURL });
    await contextA.addInitScript(() => {
      const origMatchMedia = window.matchMedia.bind(window);
      window.matchMedia = ((query: string) => {
        if (query === '(display-mode: standalone)') {
          return {
            matches: true,
            media: query,
            onchange: null,
            addListener: () => {},
            removeListener: () => {},
            addEventListener: () => {},
            removeEventListener: () => {},
            dispatchEvent: () => false,
          } as MediaQueryList;
        }
        return origMatchMedia(query);
      }) as typeof window.matchMedia;
    });

    const contextB = await browser.newContext({ baseURL });
    try {
      const pageA = await contextA.newPage();
      await pageA.goto(T04_ROUTES.login, { waitUntil: 'domcontentloaded' });
      await expect(pageA.getByTestId('diwan-auth-stage')).toHaveAttribute(
        'data-diwan-launch-state',
        'playing'
      );
      await expect(pageA.getByTestId('diwan-auth-stage')).toHaveAttribute(
        'data-diwan-launch-state',
        'complete',
        { timeout: 6_500 }
      );

      // Fresh subsequent launch in a brand-new context plays intro again
      const pageB = await contextB.newPage();
      await pageB.goto(T04_ROUTES.login, { waitUntil: 'domcontentloaded' });
      await expect(pageB.getByTestId('diwan-auth-stage')).toHaveAttribute(
        'data-diwan-launch-state',
        'playing'
      );
      await expect(pageB.getByTestId('diwan-auth-stage')).toHaveAttribute(
        'data-diwan-launch-state',
        'complete',
        { timeout: 6_500 }
      );
    } finally {
      await contextA.close();
      await contextB.close();
    }
  });

  test('same-tab MFA, internal navigation, back/forward, visibility resume, and logout never replay intro @once', async ({
    browser,
    t04Owner,
  }, testInfo) => {
    const baseURL = testInfo.project.use.baseURL;
    const context = await browser.newContext({ baseURL });
    const page = await context.newPage();
    try {
      await page.goto(T04_ROUTES.login, { waitUntil: 'domcontentloaded' });
      await expect(page.getByTestId('diwan-auth-stage')).toHaveAttribute(
        'data-diwan-launch-state',
        'complete',
        { timeout: 6_500 }
      );

      // Sign in -> /verify must NOT replay intro
      await page.locator('#email').fill(t04Owner.email);
      await page.locator('#password').fill(t04Owner.password);
      await page.getByRole('button', { name: 'دخول' }).click();

      await expect(page).toHaveURL(/\/verify/);
      await expect(page.getByTestId('diwan-auth-stage')).toHaveAttribute(
        'data-diwan-launch-state',
        'complete'
      );
      await expect(page.getByTestId('diwan-brand-logo')).toHaveCount(1);

      const code = await currentTotp(t04Owner.totpSecret);
      await page.locator('#totpCode').fill(code);
      await page.locator('button[type="submit"]').click();
      await expect(page).not.toHaveURL(/\/(?:login|verify)(?:[/?]|$)/);
      await expectShellReady(page);
      await expect(page.getByTestId('diwan-launch-overlay')).toHaveCount(0);

      // Internal navigation across core screens never replays overlay
      for (const route of [
        T04_ROUTES.matters,
        T04_ROUTES.agenda,
        T04_ROUTES.documents,
        T04_ROUTES.settings,
      ]) {
        await page.goto(route);
        await expectShellReady(page);
        await expect(page.getByTestId('diwan-launch-overlay')).toHaveCount(0);
      }

      // Back & forward navigation never replays overlay
      await page.goBack();
      await expectShellReady(page);
      await expect(page.getByTestId('diwan-launch-overlay')).toHaveCount(0);
      await page.goForward();
      await expectShellReady(page);
      await expect(page.getByTestId('diwan-launch-overlay')).toHaveCount(0);

      // Background/foreground visibility resume never replays overlay
      await page.evaluate(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await expectShellReady(page);
      await expect(page.getByTestId('diwan-launch-overlay')).toHaveCount(0);

      // Logout back to /login within same tab never replays intro
      await page.getByTestId(T04_TEST_IDS.desktopSidebar).getByTestId(T04_TEST_IDS.navLogout).click();
      await page.getByTestId('confirm-modal-confirm').click();
      await expect(page).toHaveURL(/\/login/);
      await expect(page.getByTestId('diwan-auth-stage')).toHaveAttribute(
        'data-diwan-launch-state',
        'complete'
      );
      await expect(page.locator('#email')).toBeEnabled();
    } finally {
      await context.close();
    }
  });

  test('prefers-reduced-motion: reduce shows immediate settled interactive login form @once', async ({
    browser,
  }, testInfo) => {
    const baseURL = testInfo.project.use.baseURL;
    const context = await browser.newContext({ baseURL, reducedMotion: 'reduce' });
    const page = await context.newPage();
    try {
      await page.goto(T04_ROUTES.login, { waitUntil: 'domcontentloaded' });
      const stage = page.getByTestId('diwan-auth-stage');
      const card = page.getByTestId('diwan-auth-card');

      await expect(stage).toHaveAttribute('data-diwan-launch-state', 'complete');
      await expect(card).not.toHaveAttribute('inert', /.*/);
      await expect(page.locator('#email')).toBeEnabled();
      await expect(page.getByRole('button', { name: 'دخول' })).toBeEnabled();
    } finally {
      await context.close();
    }
  });

  test('simulated Canvas getContext failure recovers automatically to interactive login form @once', async ({
    browser,
  }, testInfo) => {
    const baseURL = testInfo.project.use.baseURL;
    const context = await browser.newContext({ baseURL });
    await context.addInitScript(() => {
      HTMLCanvasElement.prototype.getContext = (() => {
        throw new Error('Simulated canvas failure');
      }) as typeof HTMLCanvasElement.prototype.getContext;
    });
    const page = await context.newPage();
    try {
      await page.goto(T04_ROUTES.login, { waitUntil: 'domcontentloaded' });
      await expect(page.getByTestId('diwan-auth-stage')).toHaveAttribute(
        'data-diwan-launch-state',
        'complete',
        { timeout: 6_500 }
      );
      await expect(page.locator('#email')).toBeEnabled();
      await expect(page.getByRole('button', { name: 'دخول' })).toBeEnabled();
    } finally {
      await context.close();
    }
  });

  test('paused requestAnimationFrame recovers automatically via bounded fallback timeout @once', async ({
    browser,
  }, testInfo) => {
    const baseURL = testInfo.project.use.baseURL;
    const context = await browser.newContext({ baseURL });
    await context.addInitScript(() => {
      let nextId = 1;
      window.requestAnimationFrame = () => nextId++;
      window.cancelAnimationFrame = () => {};
    });
    const page = await context.newPage();
    try {
      await page.goto(T04_ROUTES.login, { waitUntil: 'domcontentloaded' });
      await expect(page.getByTestId('diwan-auth-stage')).toHaveAttribute(
        'data-diwan-launch-state',
        'playing'
      );
      // Must unlock via bounded 4.3s fallback timeout even when rAF never ticks
      await expect(page.getByTestId('diwan-auth-stage')).toHaveAttribute(
        'data-diwan-launch-state',
        'complete',
        { timeout: 6_000 }
      );
      await expect(page.getByTestId('diwan-auth-card')).not.toHaveAttribute('inert', /.*/);
      await expect(page.locator('#email')).toBeEnabled();
    } finally {
      await context.close();
    }
  });

  test('fresh launch on already-authenticated /matters deep link plays DiwanAppLaunchOverlay once without showing login or leaking main-content early @once', async ({
    browser,
    t04WorkerSession,
  }, testInfo) => {
    const baseURL = testInfo.project.use.baseURL;
    const context = await browser.newContext({ baseURL });
    if (t04WorkerSession.storageState.cookies.length > 0) {
      await context.addCookies(t04WorkerSession.storageState.cookies);
    }
    const page = await context.newPage();
    try {
      await page.goto(T04_ROUTES.matters, { waitUntil: 'domcontentloaded' });

      const overlay = page.getByTestId('diwan-launch-overlay');
      await expect(overlay).toBeVisible();
      await expect(overlay).toHaveAttribute('data-diwan-launch-state', 'playing');
      await expect(page.locator('#email')).toHaveCount(0);
      await expect(page.getByTestId(T04_TEST_IDS.mainContent)).toBeHidden();

      // Overlay dissolves cleanly and reveals the intended /matters screen
      await expect(overlay).toHaveCount(0, { timeout: 6_500 });
      await expect(page).toHaveURL(/\/matters/);
      await expectShellReady(page);

      // Reloading or navigating does not replay overlay
      await page.reload();
      await expectShellReady(page);
      await expect(page.getByTestId('diwan-launch-overlay')).toHaveCount(0);
    } finally {
      await context.close();
    }
  });
});

