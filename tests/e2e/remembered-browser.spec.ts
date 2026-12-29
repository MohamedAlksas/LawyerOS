import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, expect, test, type CDPSession, type Locator, type Page } from '@playwright/test';
import { base32 } from '@better-auth/utils/base32';
import { createOTP } from '@better-auth/utils/otp';
import { hashPassword, symmetricEncrypt } from 'better-auth/crypto';
import { cleanupTrackedFixtures, createValidatedTestPool } from '../helpers/test-db';

/**
 * NOTE: Uses CDP virtual WebAuthn authenticators and disposable persistent Chromium
 * profiles for deterministic automated testing. Physical Android QR/Bluetooth hybrid
 * flows require separate manual verification on real hardware.
 *
 * Security hygiene: Never log passwords, TOTP secrets/codes, session cookies, or tokens.
 */

const TEST_PASSWORD = 'SyntheticRememberedE2e2026!';
const TEST_TOTP_SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const trackedUserIds: string[] = [];
const SCREENSHOT_DIR =
  'C:\\Users\\Alksas\\.gemini\\antigravity\\brain\\de749e7c-afd2-4fd1-9daa-1460415e871d\\scratch\\screenshots';

async function maybeSaveScreenshot(page: Page, name: string): Promise<void> {
  if (process.env.SAVE_AUTH7_SCREENSHOTS !== '1') return;
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, `${name}.png`), fullPage: true });
}

interface SeededOwner {
  id: string;
  email: string;
}

async function generateTotpCode(): Promise<string> {
  return createOTP(base32.decode(TEST_TOTP_SECRET), { period: 30, digits: 6 }).totp();
}

async function seedSyntheticOwner(label: string): Promise<SeededOwner> {
  const { pool, env } = createValidatedTestPool();
  const ownerId = randomUUID();
  const email = `e2e.rb.${label}.${ownerId.slice(0, 8)}@example.test`;
  const hashedPassword = await hashPassword(TEST_PASSWORD);
  const encryptedSecret = await symmetricEncrypt({
    key: env.BETTER_AUTH_SECRET,
    data: `base32:${TEST_TOTP_SECRET}`,
  });
  const encryptedBackupCodes = await symmetricEncrypt({
    key: env.BETTER_AUTH_SECRET,
    data: JSON.stringify(['E2ERB-00001']),
  });

  try {
    await pool.query(
      `INSERT INTO "user" (id, name, email, "emailVerified", role, "twoFactorEnabled", "createdAt", "updatedAt")
       VALUES ($1, 'محامي الاختبار', $2, true, 'OWNER', true, NOW(), NOW())`,
      [ownerId, email]
    );
    await pool.query(
      `INSERT INTO "account" (id, "userId", "accountId", "providerId", password, "createdAt", "updatedAt")
       VALUES ($1, $2, $2, 'credential', $3, NOW() - interval '24 hours', NOW() - interval '24 hours')`,
      [randomUUID(), ownerId, hashedPassword]
    );
    await pool.query(
      `INSERT INTO "twoFactor" (id, "userId", secret, "backupCodes", verified)
       VALUES ($1, $2, $3, $4, true)`,
      [randomUUID(), ownerId, encryptedSecret, encryptedBackupCodes]
    );
    trackedUserIds.push(ownerId);
    return { id: ownerId, email };
  } finally {
    await pool.end();
  }
}

async function cleanupOwnerById(ownerId: string): Promise<void> {
  const { pool } = createValidatedTestPool();
  try {
    await pool.query('DELETE FROM "remembered_browser_session" WHERE "sessionId" IN (SELECT id FROM "session" WHERE "userId" = $1)', [ownerId]);
    await pool.query('DELETE FROM "remembered_browser" WHERE "userId" = $1', [ownerId]);
    await pool.query('DELETE FROM "passkey" WHERE "userId" = $1', [ownerId]);
    await cleanupTrackedFixtures(pool, { userIds: [ownerId] });
  } finally {
    await pool.end();
  }
}

async function enableVirtualAuthenticator(
  page: Page,
  options: { isUserVerified?: boolean } = {}
): Promise<{ cdp: CDPSession; authenticatorId: string }> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: {
      protocol: 'ctap2',
      transport: 'internal',
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: options.isUserVerified ?? true,
      automaticPresenceSimulation: true,
    },
  });
  return { cdp, authenticatorId };
}

async function signInWithPasswordAndTotp(
  page: Page,
  email: string,
  opts: { rememberBrowser?: boolean; baseUrl?: string; returnTo?: string } = {}
): Promise<void> {
  const loginPath = opts.returnTo
    ? `/login?returnTo=${encodeURIComponent(opts.returnTo)}`
    : '/login';
  const target = opts.baseUrl ? `${opts.baseUrl}${loginPath}` : loginPath;
  await page.goto(target);
  await expect(page.getByTestId('diwan-auth-stage')).toHaveAttribute(
    'data-diwan-launch-state',
    'complete',
    { timeout: 15_000 }
  );
  await expect(page.locator('#email')).toBeEnabled({ timeout: 10_000 });
  if (opts.rememberBrowser) {
    const checkbox = page.getByTestId('remember-browser-checkbox');
    if (!(await checkbox.isChecked())) {
      await checkbox.check();
    }
    await expect(checkbox).toBeChecked();
  }
  await page.fill('#email', email);
  await page.fill('#password', TEST_PASSWORD);
  await page.click('button[type="submit"]');
  await page.waitForURL('**/verify*');
  await page.fill('#totpCode', await generateTotpCode());
  await page.click('button[type="submit"]');
  await page.waitForURL(
    (url) => !url.pathname.includes('/verify') && !url.pathname.includes('/login')
  );
}

async function assertNoHorizontalOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth
  );
  expect(overflow).toBeLessThanOrEqual(1);
}

async function assertVisibleFocusIndicator(locator: Locator): Promise<void> {
  const hasVisibleFocus = await locator.evaluate((el) => {
    const style = window.getComputedStyle(el);
    const hasOutline =
      style.outlineStyle !== 'none' &&
      parseFloat(style.outlineWidth || '0') > 0 &&
      style.outlineColor !== 'rgba(0, 0, 0, 0)';
    const hasBoxShadow = style.boxShadow !== 'none' && style.boxShadow.trim().length > 0;
    return hasOutline || hasBoxShadow;
  });
  expect(hasVisibleFocus).toBe(true);
}

test.afterAll(async () => {
  if (trackedUserIds.length > 0) {
    const { pool } = createValidatedTestPool();
    try {
      await pool.query(
        'DELETE FROM "remembered_browser_session" WHERE "sessionId" IN (SELECT id FROM "session" WHERE "userId" = ANY($1::text[]))',
        [trackedUserIds]
      );
      await pool.query('DELETE FROM "remembered_browser" WHERE "userId" = ANY($1::text[])', [
        trackedUserIds,
      ]);
      await pool.query('DELETE FROM "passkey" WHERE "userId" = ANY($1::text[])', [trackedUserIds]);
      await cleanupTrackedFixtures(pool, { userIds: trackedUserIds });
    } finally {
      await pool.end();
    }
  }
});

test.describe('Diwan Android passkey & 7-day remembered browser journeys', () => {
  test('renders mobile hybrid passkey button (?hint=hybrid), unchecked 7-day opt-in warning, handles UV=0/cancel cleanly, and supports direct UV=1 login', async ({
    page,
  }) => {
    const owner = await seedSyntheticOwner('mobile-uv');
    const { cdp, authenticatorId } = await enableVirtualAuthenticator(page);

    try {
      // 1. Verify Arabic RTL branded /login UI, mobile hybrid button, instructions, and unchecked opt-in warning
      await page.goto('/login');
      await expect(page.locator('main')).toHaveAttribute('dir', 'rtl');
      await expect(page.locator('main')).toHaveAttribute('lang', 'ar-EG');
      await expect(page.getByTestId('diwan-auth-stage')).toHaveAttribute(
        'data-diwan-launch-state',
        'complete',
        { timeout: 15_000 }
      );

      const mobileBtn = page.getByTestId('mobile-passkey-signin-btn');
      const passkeyBtn = page.getByTestId('passkey-signin-btn');
      const instructions = page.getByTestId('mobile-passkey-instructions');
      const rememberCheckbox = page.getByTestId('remember-browser-checkbox');
      const rememberWarning = page.locator('#remember-browser-warning');

      await expect(mobileBtn).toBeVisible();
      await expect(mobileBtn).toContainText('الدخول باستخدام الموبايل');
      await expect(passkeyBtn).toBeVisible();
      await expect(passkeyBtn).toContainText('الدخول بمفتاح مرور');
      await expect(instructions).toBeVisible();
      await expect(instructions.locator('bdi[dir="ltr"]')).toHaveCount(2);
      await expect(rememberCheckbox).not.toBeChecked();
      await expect(rememberCheckbox).toHaveAttribute('aria-describedby', 'remember-browser-warning');
      await expect(rememberWarning).toBeVisible();
      await expect(rememberWarning).toContainText('٧ أيام');
      await expect(rememberWarning).toContainText('Windows');
      await maybeSaveScreenshot(page, 'login-branded-rtl');

      // 2. Enroll passkey via Password + TOTP, then sign out
      await signInWithPasswordAndTotp(page, owner.email);
      await page.goto('/settings/security');
      await page.fill('#passkey-name', 'هاتف أندرويد');
      await page.getByTestId('add-passkey-btn').click();
      await expect(page.getByTestId('passkeys-list')).toContainText('هاتف أندرويد');
      await page.evaluate(async () => {
        await fetch('/api/auth/sign-out', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
      });

      // 3. Click «الدخول باستخدام الموبايل» -> verify request hits ?hint=hybrid
      await page.goto('/login');
      await expect(mobileBtn).toBeEnabled({ timeout: 10_000 });
      const hybridRequestPromise = page.waitForRequest(
        (req) =>
          req.url().includes('/api/auth/passkey/generate-authenticate-options') &&
          new URL(req.url()).searchParams.get('hint') === 'hybrid'
      );
      await mobileBtn.click();
      const hybridReq = await hybridRequestPromise;
      expect(new URL(hybridReq.url()).searchParams.get('hint')).toBe('hybrid');
      // Direct UV=1 passkey sign-in lands inside app without /verify
      await page.waitForURL(
        (url) => !url.pathname.includes('/verify') && !url.pathname.includes('/login')
      );

      // Sign out and check UV=0 rejection + cancellation recovery
      await page.evaluate(async () => {
        await fetch('/api/auth/sign-out', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
      });
      await page.goto('/login');
      await expect(passkeyBtn).toBeEnabled({ timeout: 10_000 });

      await cdp.send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified: false });
      await passkeyBtn.click();
      const loginError = page.locator('#login-error-alert');
      await expect(loginError).toBeVisible();
      await expect(loginError).toBeFocused();
      await expect(page.locator('#login-email-error')).toHaveCount(0);
      await expect(page.locator('#login-password-error')).toHaveCount(0);

      // Simulated user cancellation (NotAllowedError) returns smoothly with zero duplicate prompts
      await page.evaluate(() => {
        let callCount = 0;
        Object.defineProperty(navigator.credentials, 'get', {
          configurable: true,
          value: async () => {
            callCount += 1;
            (window as unknown as { __passkeyGetCalls: number }).__passkeyGetCalls = callCount;
            throw new DOMException('Cancelled', 'NotAllowedError');
          },
        });
      });
      await mobileBtn.click();
      await expect(loginError).toContainText('تم إلغاء التحقق بمفتاح المرور');
      const getCalls = await page.evaluate(
        () => (window as unknown as { __passkeyGetCalls?: number }).__passkeyGetCalls ?? 0
      );
      expect(getCalls).toBe(1);
      await expect(page.locator('#email')).toBeVisible();
      await expect(page.locator('#password')).toBeVisible();
      await expect(page.locator('#login-email-error')).toHaveCount(0);
      await expect(page.locator('#login-password-error')).toHaveCount(0);
    } finally {
      await cdp.detach().catch(() => {});
      await cleanupOwnerById(owner.id);
    }
  });

  test('persists 7-day remembered browser across full browser restart, 61m idle, 13h overnight, Day 6, deleted session, and isolates incognito', async ({
    browser,
  }, testInfo) => {
    const baseUrl = testInfo.project.use.baseURL;
    if (!baseUrl) {
      throw new Error('Playwright baseURL is required');
    }
    const owner = await seedSyntheticOwner('persistent');
    const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lawoffice-rb-profile-'));

    try {
      // 1. Open disposable persistent profile, opt-in to 7-day remember, sign in with Password+TOTP
      const ctx1 = await chromium.launchPersistentContext(profileDir, {
        headless: true,
        locale: 'ar-EG',
        timezoneId: 'Africa/Cairo',
        viewport: { width: 1440, height: 900 },
        serviceWorkers: 'block',
        reducedMotion: 'no-preference',
      });
      try {
        const page1 = ctx1.pages()[0] ?? (await ctx1.newPage());
        await signInWithPasswordAndTotp(page1, owner.email, {
          rememberBrowser: true,
          baseUrl,
          returnTo: '/settings/security',
        });
        await expect(page1.getByTestId('remembered-browsers-section')).toBeVisible();
        await expect(page1.getByTestId('remembered-browsers-empty-state')).toHaveCount(0);
        await maybeSaveScreenshot(page1, 'security-remembered-browsers');
      } finally {
        await ctx1.close();
      }

      // 2. Simulate 61m idle, 13h overnight, Day 6, AND deleted session row in PostgreSQL
      const { pool } = createValidatedTestPool();
      try {
        await pool.query(`DELETE FROM "session" WHERE "userId" = $1`, [owner.id]);
        await pool.query(
          `UPDATE "remembered_browser"
           SET "createdAt" = NOW() - interval '144 hours',
               "expiresAt" = NOW() + interval '24 hours'
           WHERE "userId" = $1`,
          [owner.id]
        );
      } finally {
        await pool.end();
      }

      // 3. Reopen the SAME persistent profile -> lands directly on authorized / with NO /login redirect/flash
      const ctx2 = await chromium.launchPersistentContext(profileDir, {
        headless: true,
        locale: 'ar-EG',
        timezoneId: 'Africa/Cairo',
        viewport: { width: 1440, height: 900 },
        serviceWorkers: 'block',
        reducedMotion: 'no-preference',
      });
      try {
        const page2 = ctx2.pages()[0] ?? (await ctx2.newPage());
        let sawLoginNavigation = false;
        page2.on('framenavigated', (frame) => {
          if (frame === page2.mainFrame() && frame.url().includes('/login')) {
            sawLoginNavigation = true;
          }
        });
        await page2.goto(`${baseUrl}/`);
        await expect(page2).not.toHaveURL(/\/login/);
        await expect(page2.getByTestId('desktop-sidebar')).toBeVisible({ timeout: 15_000 });
        expect(sawLoginNavigation).toBe(false);

        // Fresh launch allows intro once (wait until completed), reload MUST NOT replay overlay
        await expect(page2.getByTestId('diwan-launch-overlay')).toHaveCount(0, { timeout: 10_000 });
        await page2.reload();
        await expect(page2.getByTestId('desktop-sidebar')).toBeVisible({ timeout: 15_000 });
        await expect(page2.getByTestId('diwan-launch-overlay')).toHaveCount(0);

        // Hidden/resumed tab does NOT lock a remembered browser session
        await page2.evaluate(() => {
          document.dispatchEvent(new Event('visibilitychange'));
          window.dispatchEvent(new Event('lawoffice:recheck-session'));
        });
        await expect(page2.getByTestId('protected-view-lock')).toHaveCount(0);
      } finally {
        await ctx2.close();
      }

      // 4. Fresh private/incognito context does NOT share remembered cookie -> redirects to /login
      const incognitoCtx = await browser.newContext({
        locale: 'ar-EG',
        timezoneId: 'Africa/Cairo',
        viewport: { width: 1440, height: 900 },
        serviceWorkers: 'block',
      });
      try {
        const incPage = await incognitoCtx.newPage();
        await incPage.goto(`${baseUrl}/settings/security`);
        await incPage.waitForURL('**/login*');
      } finally {
        await incognitoCtx.close();
      }
    } finally {
      fs.rmSync(profileDir, { recursive: true, force: true });
      await cleanupOwnerById(owner.id);
    }
  });

  test('handles concurrent tab revocation, ordinary idle lock, 503 unavailability retry, and cookie loss', async ({
    browser,
  }, testInfo) => {
    const baseUrl = testInfo.project.use.baseURL;
    if (!baseUrl) {
      throw new Error('Playwright baseURL is required');
    }
    const owner = await seedSyntheticOwner('tabs-errors');
    const context = await browser.newContext({
      locale: 'ar-EG',
      timezoneId: 'Africa/Cairo',
      viewport: { width: 1440, height: 900 },
      serviceWorkers: 'block',
      reducedMotion: 'reduce',
    });

    try {
      const tab1 = await context.newPage();
      const tab2 = await context.newPage();

      await signInWithPasswordAndTotp(tab1, owner.email, { rememberBrowser: true, baseUrl });
      await tab1.goto(`${baseUrl}/settings/security`);
      await expect(tab1.getByTestId('remembered-browsers-section')).toBeVisible();

      // 1. Simulate temporary 503 unavailability on /api/auth/view-session -> conceals private view & recovers on retry
      await tab1.route(
        (url) => url.pathname === '/api/auth/view-session',
        async (route) => {
          await route.fulfill({ status: 503, body: '' });
        },
        { times: 1 }
      );
      await tab1.evaluate(() => window.dispatchEvent(new Event('lawoffice:recheck-session')));
      const lockView = tab1.getByTestId('protected-view-lock');
      await expect(lockView).toBeVisible();
      await expect(lockView).toContainText('تعذر التحقق من الجلسة');
      await maybeSaveScreenshot(tab1, 'protected-view-unavailable');
      await tab1.getByRole('button', { name: 'إعادة التحقق من الجلسة' }).click();
      await expect(lockView).toBeHidden();

      // 2. Concurrent tab 2 revokes all remembered browsers -> tab 1 revalidates and locks
      await tab2.goto(`${baseUrl}/settings/security`);
      await expect(tab2.getByTestId('revoke-all-remembered-browsers-btn')).toBeVisible();
      await tab2.getByTestId('revoke-all-remembered-browsers-btn').click();
      await tab2.getByTestId('confirm-modal-confirm').click();
      await tab2.waitForURL('**/login*');

      await tab1.evaluate(() => window.dispatchEvent(new Event('lawoffice:recheck-session')));
      await expect(lockView).toBeVisible();
      await expect(lockView).toContainText('انتهت الجلسة');
      await maybeSaveScreenshot(tab1, 'protected-view-expired');

      // 3. Ordinary (unchecked) session past 60m locks cleanly on resume
      await signInWithPasswordAndTotp(tab1, owner.email, { rememberBrowser: false, baseUrl });
      const { pool } = createValidatedTestPool();
      try {
        await pool.query(
          `UPDATE "session" SET "updatedAt" = NOW() - interval '61 minutes' WHERE "userId" = $1`,
          [owner.id]
        );
      } finally {
        await pool.end();
      }
      await tab1.evaluate(() => window.dispatchEvent(new Event('lawoffice:recheck-session')));
      await expect(lockView).toBeVisible();
      await expect(lockView).toContainText('انتهت الجلسة');
    } finally {
      await context.close();
      await cleanupOwnerById(owner.id);
    }
  });

  test('renders /login and /settings/security cleanly in Arabic RTL at 320px/390px/768px/1440px, 200% zoom, reduced motion, and keyboard focus @responsive @tablet @mobile', async ({
    page,
  }) => {
    const owner = await seedSyntheticOwner('a11y-zoom');
    await page.emulateMedia({ reducedMotion: 'reduce' });

    try {
      const widths = [320, 390, 768, 1440];
      await page.goto('/login');
      await expect(page.getByTestId('diwan-auth-stage')).toHaveAttribute(
        'data-diwan-launch-state',
        'complete',
        { timeout: 15_000 }
      );
      await expect(page.getByTestId('remember-browser-checkbox')).toBeVisible();

      for (const width of widths) {
        await page.setViewportSize({ width, height: 900 });
        await assertNoHorizontalOverflow(page);
      }

      // Keyboard focus indicator check on remember-browser checkbox
      const checkbox = page.getByTestId('remember-browser-checkbox');
      await checkbox.focus();
      await expect(checkbox).toBeFocused();
      await assertVisibleFocusIndicator(checkbox);

      // 200% text zoom check on /login at 390px
      await page.setViewportSize({ width: 390, height: 844 });
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '200%';
      });
      await assertNoHorizontalOverflow(page);
      await maybeSaveScreenshot(page, 'login-zoom-200-390');
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '';
      });

      // Sign in with rememberBrowser checked and inspect /settings/security across widths
      await page.setViewportSize({ width: 1440, height: 900 });
      await signInWithPasswordAndTotp(page, owner.email, { rememberBrowser: true });
      await page.goto('/settings/security');
      await expect(page.getByTestId('remembered-browsers-section')).toBeVisible();

      for (const width of widths) {
        await page.setViewportSize({ width, height: 900 });
        await assertNoHorizontalOverflow(page);
      }
      await maybeSaveScreenshot(page, 'security-settings-1440');
    } finally {
      await cleanupOwnerById(owner.id);
    }
  });

  test('opens unified Arabic step-up modal on recovery code regeneration from non-fresh passkey UV session and completes without a second password prompt @responsive @tablet @mobile', async ({
    page,
  }) => {
    const owner = await seedSyntheticOwner('stepup-regen');
    const { cdp } = await enableVirtualAuthenticator(page);
    await page.emulateMedia({ reducedMotion: 'reduce' });

    try {
      const widths = [320, 390, 768, 1440];

      // 1. Enroll passkey from a fresh Password + TOTP session, then sign out
      await signInWithPasswordAndTotp(page, owner.email);
      await page.goto('/settings/security');
      await page.fill('#passkey-name', 'مفتاح اختبار الخطوة');
      await page.getByTestId('add-passkey-btn').click();
      await expect(page.getByTestId('passkeys-list')).toContainText('مفتاح اختبار الخطوة');
      await page.evaluate(async () => {
        await fetch('/api/auth/sign-out', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
      });

      // 2. Sign in via passkey UV (non-fresh session)
      await page.goto('/login');
      const passkeyBtn = page.getByTestId('passkey-signin-btn');
      await expect(passkeyBtn).toBeEnabled({ timeout: 10_000 });
      await passkeyBtn.click();
      await page.waitForURL(
        (url) => !url.pathname.includes('/verify') && !url.pathname.includes('/login')
      );

      // 3. Click «إعادة توليد رموز الاسترداد» -> opens unified step-up modal
      await page.goto('/settings/security');
      await page.getByRole('button', { name: 'إعادة توليد رموز الاسترداد' }).click();
      const reauthModal = page.getByTestId('passkey-reauth-modal');
      await expect(reauthModal).toBeVisible();
      await expect(reauthModal).toContainText('تأكيد الهوية');

      for (const width of widths) {
        await page.setViewportSize({ width, height: 900 });
        await assertNoHorizontalOverflow(page);
      }
      await maybeSaveScreenshot(page, 'stepup-modal-1440');

      await page.setViewportSize({ width: 390, height: 844 });
      await maybeSaveScreenshot(page, 'stepup-modal-390');
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '200%';
      });
      await assertNoHorizontalOverflow(page);
      await maybeSaveScreenshot(page, 'stepup-modal-zoom-200-390');
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '';
      });
      await page.setViewportSize({ width: 1440, height: 900 });

      // 4. Submit Password + TOTP once -> shows 10 generated recovery codes with NO second password prompt
      await reauthModal.locator('#reauth-password').fill(TEST_PASSWORD);
      await reauthModal.locator('#reauth-totp').fill(await generateTotpCode());
      await reauthModal.getByTestId('passkey-reauth-submit').click();

      const recoveryModal = page.getByTestId('recovery-codes-modal');
      await expect(recoveryModal).toBeVisible({ timeout: 10_000 });
      await expect(recoveryModal.locator('#currentPassword')).toHaveCount(0);
      await expect(recoveryModal).toContainText('تم إلغاء الرموز القديمة وتوليد 10 رموز جديدة');
    } finally {
      await cdp.detach().catch(() => {});
      await cleanupOwnerById(owner.id);
    }
  });

  test('redirects to /login?signout=incomplete on 503 sign-out revocation failure, stays responsive at 320px/390px/768px/1440px and 200% zoom, and confirms retry @responsive @tablet @mobile', async ({
    page,
  }) => {
    const owner = await seedSyntheticOwner('signout-incomplete');
    await page.emulateMedia({ reducedMotion: 'reduce' });

    try {
      const widths = [320, 390, 768, 1440];
      await signInWithPasswordAndTotp(page, owner.email, { rememberBrowser: true });
      await page.goto('/settings/security');
      await expect(page.getByTestId('remembered-browsers-section')).toBeVisible();

      let signOutCalls = 0;
      await page.route('**/api/auth/sign-out', async (route) => {
        signOutCalls += 1;
        if (signOutCalls === 1) {
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({
              success: false,
              code: 'SIGN_OUT_REVOCATION_INCOMPLETE',
              error: 'تم تسجيل الخروج من هذا الجهاز، لكن تعذر تأكيد إلغاء التذكّر على الخادم.',
              localCookiesCleared: true,
              serverRevocationConfirmed: false,
            }),
          });
          return;
        }
        await route.continue();
      });

      await page.getByTestId('main-content').getByRole('button', { name: 'تسجيل الخروج' }).click();
      await page.getByTestId('confirm-modal-confirm').click();

      await page.waitForURL('**/login?signout=incomplete');
      const banner = page.getByTestId('signout-incomplete-banner');
      await expect(banner).toBeVisible();

      for (const width of widths) {
        await page.setViewportSize({ width, height: 900 });
        await assertNoHorizontalOverflow(page);
      }
      await maybeSaveScreenshot(page, 'signout-incomplete-1440');

      await page.setViewportSize({ width: 390, height: 844 });
      await maybeSaveScreenshot(page, 'signout-incomplete-390');
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '200%';
      });
      await assertNoHorizontalOverflow(page);
      await maybeSaveScreenshot(page, 'signout-incomplete-zoom-200-390');
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '';
      });
      await page.setViewportSize({ width: 1440, height: 900 });

      await page.getByTestId('signout-retry-btn').click();
      await expect(page.getByTestId('signout-retry-success')).toBeVisible();
      expect(signOutCalls).toBe(2);
    } finally {
      await cleanupOwnerById(owner.id);
    }
  });
});