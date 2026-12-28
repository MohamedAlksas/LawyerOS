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
      if (req.url().includes('/api/auth/')) {
        authRequests.push(`${req.method()} ${new URL(req.url()).pathname}`);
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

      // Verify accidental-input lock during active intro (including passkey button)
      const passkeyBtn = page.getByTestId('passkey-signin-btn');
      await expect(card).toHaveAttribute('inert', '');
      await expect(page.locator('#email')).toBeDisabled();
      await expect(page.locator('#password')).toBeDisabled();
      await expect(passkeyBtn).toBeDisabled();

      // Click, tap, passkey click, Escape, Space, Enter during active intro must NOT skip or trigger WebAuthn/auth
      await page.mouse.click(200, 200);
      await passkeyBtn.click({ force: true });
      await page.keyboard.press('Escape');
      await page.keyboard.press('Space');
      await page.keyboard.press('Enter');

      await expect(stage).toHaveAttribute('data-diwan-launch-state', 'playing');
      expect(authRequests).toEqual([]);

      // Wait for natural 3.6s settlement
      await expect(stage).toHaveAttribute('data-diwan-launch-state', 'complete', {
        timeout: 6_500,
      });
      await expect(card).not.toHaveAttribute('inert', /.*/);
      await expect(page.locator('#email')).toBeEnabled();
      await expect(page.locator('#password')).toBeEnabled();
      await expect(passkeyBtn).toBeEnabled();
      await expect(page.getByTestId('diwan-brand-logo')).toHaveCount(1);
      await expect(page.getByRole('button', { name: 'دخول', exact: true })).toBeEnabled();
      expect(authRequests).toEqual([]);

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
      await page.getByRole('button', { name: 'دخول', exact: true }).click();
      await expect(page.locator('#login-email-error')).toBeVisible();
      await expect(stage).toHaveAttribute('data-diwan-launch-state', 'complete');

      await page.locator('#email').fill('nonexistent.diwan@office.test');
      await page.locator('#password').fill('WrongPassword2026!');
      await page.getByRole('button', { name: 'دخول', exact: true }).click();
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
      await page.getByRole('button', { name: 'دخول', exact: true }).click();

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
      await expect(page.getByRole('button', { name: 'دخول', exact: true })).toBeEnabled();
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
      await expect(page.getByRole('button', { name: 'دخول', exact: true })).toBeEnabled();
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

  test('keyboard Tab navigation renders visible >=2px solid focus outline on every /login control @once', async ({
    browser,
  }, testInfo) => {
    const baseURL = testInfo.project.use.baseURL;
    const context = await browser.newContext({ baseURL, reducedMotion: 'reduce' });
    const page = await context.newPage();
    try {
      await page.goto(T04_ROUTES.login, { waitUntil: 'domcontentloaded' });
      await expect(page.getByTestId('diwan-auth-stage')).toHaveAttribute(
        'data-diwan-launch-state',
        'complete'
      );
      await expect(page.locator('#email')).toBeEnabled();
      await expect(page.getByTestId('passkey-signin-btn')).toBeEnabled();

      await page.evaluate(() => {
        if (document.activeElement instanceof HTMLElement) {
          document.activeElement.blur();
        }
      });

      const controls = [
        { name: '#email', locator: page.locator('#email') },
        { name: '#password', locator: page.locator('#password') },
        { name: 'password-visibility-toggle', locator: page.getByTestId('password-visibility-toggle') },
        { name: 'submit (دخول)', locator: page.getByRole('button', { name: 'دخول', exact: true }) },
        { name: 'passkey-signin-btn', locator: page.getByTestId('passkey-signin-btn') },
      ];

      for (const control of controls) {
        await page.keyboard.press('Tab');
        await expect(control.locator, `Expected ${control.name} to receive Tab focus`).toBeFocused();
        const outline = await control.locator.evaluate((el) => {
          const cs = window.getComputedStyle(el);
          return {
            outlineStyle: cs.outlineStyle,
            outlineWidth: Number.parseFloat(cs.outlineWidth),
            focusVisible: el.matches(':focus-visible'),
          };
        });
        expect(outline.focusVisible, `${control.name} must match :focus-visible`).toBe(true);
        expect(outline.outlineStyle, `${control.name} outlineStyle`).toBe('solid');
        expect(outline.outlineWidth, `${control.name} outlineWidth`).toBeGreaterThanOrEqual(2);
      }
    } finally {
      await context.close();
    }
  });

  test('320px + 200% text scaling keeps /login inputs >=120px usable width without overflow and mobile AppHeader brand link resolves strictly to "ديوان" @once', async ({
    browser,
    t04WorkerSession,
  }, testInfo) => {
    const baseURL = testInfo.project.use.baseURL;

    // 1. Narrow 320px + 200% font scaling check on /login
    const loginContext = await browser.newContext({
      baseURL,
      reducedMotion: 'reduce',
      viewport: { width: 320, height: 640 },
    });
    const loginPage = await loginContext.newPage();
    try {
      await loginPage.goto(T04_ROUTES.login, { waitUntil: 'domcontentloaded' });
      await expect(loginPage.getByTestId('diwan-auth-stage')).toHaveAttribute(
        'data-diwan-launch-state',
        'complete'
      );
      await loginPage.evaluate(async () => {
        document.documentElement.style.fontSize = '32px';
        await document.fonts.ready;
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        );
      });

      const metrics = await loginPage.evaluate(() => {
        const innerWidthOf = (selector: string) => {
          const el = document.querySelector(selector);
          if (!el) return -1;
          const rect = el.getBoundingClientRect();
          const cs = window.getComputedStyle(el);
          return (
            rect.width -
            Number.parseFloat(cs.paddingLeft) -
            Number.parseFloat(cs.paddingRight) -
            Number.parseFloat(cs.borderLeftWidth) -
            Number.parseFloat(cs.borderRightWidth)
          );
        };
        return {
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
          emailInnerWidth: innerWidthOf('#email'),
          passwordInnerWidth: innerWidthOf('#password'),
        };
      });

      expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth + 1);
      expect(metrics.emailInnerWidth, '#email inner content width at 320px/200%').toBeGreaterThanOrEqual(120);
      expect(metrics.passwordInnerWidth, '#password inner content width at 320px/200%').toBeGreaterThanOrEqual(120);

      const toggleBox = await loginPage.getByTestId('password-visibility-toggle').boundingBox();
      expect(toggleBox).not.toBeNull();
      expect(toggleBox!.width).toBeGreaterThanOrEqual(43.5);
      expect(toggleBox!.height).toBeGreaterThanOrEqual(43.5);
    } finally {
      await loginContext.close();
    }

    // 2. Mobile 390x844 AppHeader home link accessible name resolves strictly to "ديوان"
    const mobileContext = await browser.newContext({
      baseURL,
      reducedMotion: 'reduce',
      viewport: { width: 390, height: 844 },
    });
    if (t04WorkerSession.storageState.cookies.length > 0) {
      await mobileContext.addCookies(t04WorkerSession.storageState.cookies);
    }
    const mobilePage = await mobileContext.newPage();
    try {
      await mobilePage.goto(T04_ROUTES.home);
      await expectShellReady(mobilePage);

      const header = mobilePage.getByTestId(T04_TEST_IDS.appHeader);
      await expect(header.getByRole('link', { name: 'ديوان', exact: true })).toHaveCount(1);

      const unhiddenLinkText = await header.locator('a[href="/"]').evaluate((anchor) => {
        const parts: string[] = [];
        const walk = (node: Node) => {
          if (node.nodeType === Node.ELEMENT_NODE) {
            const el = node as HTMLElement;
            if (el.getAttribute('aria-hidden') === 'true') return;
            const cs = window.getComputedStyle(el);
            if (cs.display === 'none' || cs.visibility === 'hidden') return;
            el.childNodes.forEach(walk);
          } else if (node.nodeType === Node.TEXT_NODE) {
            const txt = (node.textContent ?? '').trim();
            if (txt) parts.push(txt);
          }
        };
        walk(anchor);
        return parts.join(' ').trim();
      });
      expect(unhiddenLinkText).toBe('ديوان');
    } finally {
      await mobileContext.close();
    }
  });

  test('fail-closed 401 on /api/auth/view-session during fresh authenticated launch dismisses overlay immediately and reveals protected-view-lock @once', async ({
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
      await page.route('**/api/auth/view-session', async (route) => {
        await route.fulfill({
          status: 401,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'expired' }),
        });
      });

      await page.goto(T04_ROUTES.home, { waitUntil: 'domcontentloaded' });

      // Overlay must dismiss promptly on 401 (well before the 3.6s duration)
      await expect(page.getByTestId('diwan-launch-overlay')).toHaveCount(0, {
        timeout: 2_500,
      });
      await expect(page.getByTestId('protected-view-lock')).toBeVisible();
      await expect(page.getByTestId(T04_TEST_IDS.mainContent)).toBeHidden();
    } finally {
      await context.close();
    }
  });

  test('unsupported WebAuthn shows warm-ivory fallback notice without intro replay and keeps password + TOTP login working @once', async ({
    browser,
    t04Owner,
  }, testInfo) => {
    const baseURL = testInfo.project.use.baseURL;
    const context = await browser.newContext({ baseURL, reducedMotion: 'reduce' });
    await context.addInitScript(() => {
      Object.defineProperty(window, 'PublicKeyCredential', {
        configurable: true,
        value: undefined,
      });
      try {
        delete (window as { PublicKeyCredential?: unknown }).PublicKeyCredential;
      } catch {
        // Ignore non-configurable property
      }
    });
    const page = await context.newPage();
    try {
      await page.goto(T04_ROUTES.login, { waitUntil: 'domcontentloaded' });
      const stage = page.getByTestId('diwan-auth-stage');
      const card = page.getByTestId('diwan-auth-card');
      await expect(stage).toHaveAttribute('data-diwan-launch-state', 'complete');

      const notice = card.getByTestId('passkey-unsupported-notice');
      await expect(notice).toBeVisible();
      await expect(notice).toContainText('متصفحك الحالي لا يدعم مفاتيح المرور');
      await expect(page.getByTestId('passkey-signin-btn')).toHaveCount(0);

      // Validation error stays settled without replaying intro
      await page.getByRole('button', { name: 'دخول', exact: true }).click();
      await expect(page.locator('#login-email-error')).toBeVisible();
      await expect(stage).toHaveAttribute('data-diwan-launch-state', 'complete');

      // Password + TOTP login succeeds cleanly
      await page.locator('#email').fill(t04Owner.email);
      await page.locator('#password').fill(t04Owner.password);
      await page.getByRole('button', { name: 'دخول', exact: true }).click();
      await expect(page).toHaveURL(/\/verify/);
      await page.locator('#totpCode').fill(await currentTotp(t04Owner.totpSecret));
      await page.locator('button[type="submit"]').click();
      await expect(page).not.toHaveURL(/\/(?:login|verify)(?:[/?]|$)/);
      await expectShellReady(page);
    } finally {
      await context.close();
    }
  });

  test('passkey error/cancellation Arabic alerts never replay intro and passkey button fits 320px @ 200% without overflow @once', async ({
    browser,
  }, testInfo) => {
    const baseURL = testInfo.project.use.baseURL;

    // 1. Branded error + cancellation alerts (unmocked origin error + simulated NotAllowedError).
    // Note: playwright.t04.config.ts runs on http://127.0.0.1:3204 where verifyPasskeyRequestOrigin
    // rejects non-localhost RP origins with 403; the full unmocked CDP virtual authenticator
    // passkey -> /verify?returnTo=/matters -> TOTP -> logout suite runs in tests/e2e/passkey.spec.ts
    // against http://localhost:3190 (playwright.passkey.config.ts).
    const context = await browser.newContext({ baseURL, reducedMotion: 'reduce' });
    const page = await context.newPage();
    try {
      await page.goto(T04_ROUTES.login, { waitUntil: 'domcontentloaded' });
      const stage = page.getByTestId('diwan-auth-stage');
      const passkeyBtn = page.getByTestId('passkey-signin-btn');
      await expect(stage).toHaveAttribute('data-diwan-launch-state', 'complete');
      await expect(passkeyBtn).toBeEnabled();

      // Unmocked 403/error path renders Arabic error alert without replaying intro
      await passkeyBtn.click();
      const loginError = page.locator('#login-error-alert');
      await expect(loginError).toBeVisible();
      await expect(loginError).toContainText('تعذر تسجيل الدخول بمفتاح المرور');
      await expect(loginError).toBeFocused();
      for (const field of ['#email', '#password']) {
        await expect(page.locator(field)).toHaveAttribute('aria-invalid', 'false');
        await expect(page.locator(field)).not.toHaveAttribute('aria-describedby', 'login-error-alert');
      }
      await expect(stage).toHaveAttribute('data-diwan-launch-state', 'complete');

      // Simulated WebAuthn user cancellation (NotAllowedError) shows Arabic cancellation banner
      await page.route(
        (url) => url.pathname === '/api/auth/passkey/generate-authenticate-options',
        async (route) => {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              challenge: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
              rpId: 'localhost',
              allowCredentials: [],
              userVerification: 'required',
              timeout: 60000,
            }),
          });
        },
        { times: 1 }
      );
      await page.evaluate(() => {
        Object.defineProperty(navigator.credentials, 'get', {
          configurable: true,
          value: async () => {
            throw new DOMException('Cancelled', 'NotAllowedError');
          },
        });
      });

      await passkeyBtn.click();
      await expect(loginError).toBeVisible();
      await expect(loginError).toContainText('تم إلغاء التحقق بمفتاح المرور');
      await expect(stage).toHaveAttribute('data-diwan-launch-state', 'complete');
    } finally {
      await context.close();
    }

    // 2. Narrow 320px @ 200% font scaling keeps passkey-signin-btn inside card & viewport
    const narrowContext = await browser.newContext({
      baseURL,
      reducedMotion: 'reduce',
      viewport: { width: 320, height: 640 },
    });
    const narrowPage = await narrowContext.newPage();
    try {
      await narrowPage.goto(T04_ROUTES.login, { waitUntil: 'domcontentloaded' });
      await expect(narrowPage.getByTestId('diwan-auth-stage')).toHaveAttribute(
        'data-diwan-launch-state',
        'complete'
      );
      const narrowPasskeyBtn = narrowPage.getByTestId('passkey-signin-btn');
      await expect(narrowPasskeyBtn).toBeEnabled();

      await narrowPage.evaluate(async () => {
        document.documentElement.style.fontSize = '32px';
        await document.fonts.ready;
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        );
      });

      const metrics = await narrowPage.evaluate(() => {
        const cardEl = document.querySelector('[data-testid="diwan-auth-card"]');
        const btnEl = document.querySelector('[data-testid="passkey-signin-btn"]');
        const cardRect = cardEl?.getBoundingClientRect() ?? null;
        const btnRect = btnEl?.getBoundingClientRect() ?? null;
        return {
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth,
          cardRect: cardRect
            ? { left: cardRect.left, right: cardRect.right }
            : null,
          btnRect: btnRect
            ? { left: btnRect.left, right: btnRect.right, height: btnRect.height }
            : null,
        };
      });

      expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth + 1);
      expect(metrics.btnRect).not.toBeNull();
      expect(metrics.cardRect).not.toBeNull();
      expect(metrics.btnRect!.height).toBeGreaterThanOrEqual(43.5);
      expect(metrics.btnRect!.left).toBeGreaterThanOrEqual(-1);
      expect(metrics.btnRect!.right).toBeLessThanOrEqual(metrics.clientWidth + 1);
      expect(metrics.btnRect!.left).toBeGreaterThanOrEqual(metrics.cardRect!.left - 1);
      expect(metrics.btnRect!.right).toBeLessThanOrEqual(metrics.cardRect!.right + 1);
    } finally {
      await narrowContext.close();
    }
  });
});
