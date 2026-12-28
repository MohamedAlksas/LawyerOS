import { randomUUID } from 'node:crypto';
import { expect, test, type CDPSession, type Locator, type Page } from '@playwright/test';
import { base32 } from '@better-auth/utils/base32';
import { createOTP } from '@better-auth/utils/otp';
import { hashPassword, symmetricEncrypt } from 'better-auth/crypto';
import { cleanupTrackedFixtures, createValidatedTestPool } from '../helpers/test-db';

/**
 * NOTE: These browser journeys use Chrome DevTools Protocol (CDP) virtual WebAuthn
 * authenticators for deterministic automated CI testing. Virtual authenticators do NOT
 * substitute for manual verification on physical biometric/platform hardware (e.g., Windows
 * Hello, Touch ID, Face ID, Android biometrics, or roaming FIDO2 security keys).
 *
 * Security hygiene: Never log passwords, TOTP secrets/codes, session cookies, or tokens.
 */

const TEST_PASSWORD = 'SyntheticPasskeyE2e2026!';
const TEST_TOTP_SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const trackedUserIds: string[] = [];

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
  const email = `e2e.passkey.${label}.${ownerId.slice(0, 8)}@example.test`;
  const hashedPassword = await hashPassword(TEST_PASSWORD);
  const encryptedSecret = await symmetricEncrypt({
    key: env.BETTER_AUTH_SECRET,
    data: `base32:${TEST_TOTP_SECRET}`,
  });
  const encryptedBackupCodes = await symmetricEncrypt({
    key: env.BETTER_AUTH_SECRET,
    data: JSON.stringify(['E2EPK-00001']),
  });

  try {
    await pool.query(
      `INSERT INTO "user" (id, name, email, "emailVerified", role, "twoFactorEnabled", "createdAt", "updatedAt")
       VALUES ($1, 'أحمد المحامي', $2, true, 'OWNER', true, NOW(), NOW())`,
      [ownerId, email]
    );
    await pool.query(
      `INSERT INTO "account" (id, "userId", "accountId", "providerId", password, "createdAt", "updatedAt")
       VALUES ($1, $2, $2, 'credential', $3, NOW() - interval '2 hours', NOW() - interval '2 hours')`,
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
    await pool.query('DELETE FROM "passkey" WHERE "userId" = $1', [ownerId]);
    await cleanupTrackedFixtures(pool, { userIds: [ownerId] });
  } finally {
    await pool.end();
  }
}

async function enableVirtualAuthenticator(
  page: Page,
  options: { isUserVerified?: boolean; automaticPresenceSimulation?: boolean } = {}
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
      automaticPresenceSimulation: options.automaticPresenceSimulation ?? true,
    },
  });
  return { cdp, authenticatorId };
}

async function signInWithPasswordAndTotp(page: Page, email: string): Promise<void> {
  await page.goto('/login');
  await expect(page.locator('#email')).toBeEnabled({ timeout: 10_000 });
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

async function signOutFromBrowser(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await fetch('/api/auth/sign-out', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
  });
}

async function makeUserSessionsStale(ownerId: string): Promise<void> {
  const { pool } = createValidatedTestPool();
  try {
    await pool.query(
      `UPDATE "session" SET "createdAt" = NOW() - interval '15 minutes' WHERE "userId" = $1`,
      [ownerId]
    );
  } finally {
    await pool.end();
  }
}

async function assertNoHorizontalOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth
  );
  expect(overflow).toBeLessThanOrEqual(1);
}

async function assertInsideViewport(page: Page, locator: Locator): Promise<void> {
  const viewport = page.viewportSize();
  expect(viewport).not.toBeNull();
  await expect(locator).toBeVisible();
  await expect
    .poll(async () => {
      const box = await locator.boundingBox();
      if (!box || !viewport) return false;
      return (
        box.width > 0 &&
        box.height > 0 &&
        box.x >= -1 &&
        box.y >= -1 &&
        box.x + box.width <= viewport.width + 1 &&
        box.y + box.height <= viewport.height + 1
      );
    })
    .toBe(true);
}

async function tabToLocator(page: Page, target: Locator, maxTabs = 12): Promise<void> {
  for (let i = 0; i < maxTabs; i += 1) {
    await page.keyboard.press('Tab');
    const isTargetFocused = await target.evaluate((el) => el === document.activeElement);
    if (isTargetFocused) {
      return;
    }
  }
  await expect(target).toBeFocused();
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
      await pool.query('DELETE FROM "passkey" WHERE "userId" = ANY($1::text[])', [trackedUserIds]);
      await cleanupTrackedFixtures(pool, { userIds: trackedUserIds });
    } finally {
      await pool.end();
    }
  }
});

test.describe('Diwan Passkey (WebAuthn) Browser Journeys', () => {
  test('enrolls, renames, signs in with mandatory TOTP, enforces step-up reauth, and handles failure/cancel recovery', async ({
    page,
  }) => {
    const owner = await seedSyntheticOwner('lifecycle');
    const { cdp, authenticatorId } = await enableVirtualAuthenticator(page);

    try {
      // 1. Arabic RTL login check and keyboard reachability for Passkey button
      await page.goto('/login');
      await expect(page.locator('main')).toHaveAttribute('dir', 'rtl');
      await expect(page.locator('main')).toHaveAttribute('lang', 'ar-EG');
      const passkeySignInBtn = page.getByTestId('passkey-signin-btn');
      await expect(page.getByTestId('diwan-auth-stage')).toHaveAttribute(
        'data-diwan-launch-state',
        'complete',
        { timeout: 10_000 }
      );
      await expect(page.locator('#password')).toBeEnabled({ timeout: 10_000 });
      await expect(passkeySignInBtn).toBeEnabled({ timeout: 10_000 });
      await expect(passkeySignInBtn).toBeVisible();
      await expect(passkeySignInBtn).toContainText('الدخول بمفتاح مرور');
      await assertNoHorizontalOverflow(page);

      await page.locator('#password').focus();
      await tabToLocator(page, passkeySignInBtn, 6);
      await expect(passkeySignInBtn).toBeFocused();
      await assertVisibleFocusIndicator(passkeySignInBtn);

      // 2. Password + TOTP login still works and shows empty passkey state
      await signInWithPasswordAndTotp(page, owner.email);
      await page.goto('/settings/security');
      await expect(page.locator('div[dir="rtl"][lang="ar-EG"]').first()).toBeVisible();
      await expect(page.getByTestId('passkeys-empty-state')).toBeVisible();
      await assertNoHorizontalOverflow(page);

      // 3. Enroll first passkey
      await page.fill('#passkey-name', 'هاتف المكتب');
      await page.getByTestId('add-passkey-btn').click();
      await expect(page.getByTestId('passkey-success-alert')).toBeVisible();
      await expect(page.getByTestId('passkeys-list')).toContainText('هاتف المكتب');

      // Open rename dialog, verify visibility/non-clipping & keyboard operation, save new name
      await page.getByRole('button', { name: 'تعديل الاسم' }).first().click();
      const renameModal = page.getByTestId('rename-passkey-modal');
      await assertInsideViewport(page, renameModal);
      const editInput = page.locator('#edit-passkey-name');
      await expect(editInput).toBeFocused();
      await editInput.fill('جهاز المالك الأساسي');
      await page.keyboard.press('Enter');
      await expect(renameModal).toBeHidden();
      await expect(page.getByTestId('passkeys-list')).toContainText('جهاز المالك الأساسي');

      // Enroll a second passkey on a second virtual authenticator (cross-platform multi-device)
      const secondAuth = await cdp.send('WebAuthn.addVirtualAuthenticator', {
        options: {
          protocol: 'ctap2',
          transport: 'usb',
          hasResidentKey: true,
          hasUserVerification: true,
          isUserVerified: true,
          automaticPresenceSimulation: true,
        },
      });
      await page.fill('#passkey-name', 'جهاز احتياطي');
      await page.getByTestId('add-passkey-btn').click();
      await expect(page.getByTestId('passkeys-list')).toContainText('جهاز احتياطي');
      await expect(page.getByTestId('passkeys-list')).toContainText('جهاز المالك الأساسي');
      await cdp.send('WebAuthn.removeVirtualAuthenticator', {
        authenticatorId: secondAuth.authenticatorId,
      });

      // 4. Sign out and verify deterministic loading state + passkey sign-in with mandatory TOTP
      await signOutFromBrowser(page);
      await page.goto('/login');
      await expect(passkeySignInBtn).toBeEnabled({ timeout: 10_000 });

      let releaseAuthOptions!: () => void;
      const authOptionsGate = new Promise<void>((resolve) => {
        releaseAuthOptions = resolve;
      });
      let intercepted = false;
      let markAuthOptionsIntercepted!: () => void;
      const authOptionsIntercepted = new Promise<void>((resolve) => {
        markAuthOptionsIntercepted = resolve;
      });
      let markRouteSettled!: () => void;
      const routeSettled = new Promise<void>((resolve) => {
        markRouteSettled = resolve;
      });
      const authOptionsPattern = (url: URL) =>
        url.pathname === '/api/auth/passkey/generate-authenticate-options';
      await page.route(
        authOptionsPattern,
        async (route) => {
          intercepted = true;
          markAuthOptionsIntercepted();
          await authOptionsGate;
          try {
            await route.continue();
          } finally {
            markRouteSettled();
          }
        },
        { times: 1 }
      );
      try {
        await passkeySignInBtn.click();
        await authOptionsIntercepted;
        await expect(passkeySignInBtn).toBeDisabled();
        await expect(passkeySignInBtn).toContainText('جارٍ التحقق بمفتاح المرور...');
      } finally {
        releaseAuthOptions();
        if (intercepted) {
          await routeSettled;
        } else {
          await page.unroute(authOptionsPattern).catch(() => {});
        }
      }

      await page.waitForURL('**/verify*');
      await expect(page.locator('h1')).toContainText('التحقق الثنائي');

      // Direct access to protected page BEFORE completing TOTP must redirect back to /login
      await page.goto('/settings/security');
      await page.waitForURL('**/login*');
      await expect(passkeySignInBtn).toBeEnabled({ timeout: 10_000 });

      // Sign in again with passkey, then complete TOTP
      await passkeySignInBtn.click();
      await page.waitForURL('**/verify*');
      await page.fill('#totpCode', await generateTotpCode());
      await page.click('button[type="submit"]');
      await page.waitForURL(
        (url) => !url.pathname.includes('/verify') && !url.pathname.includes('/login')
      );

      // 5. Stale session (>10 min) triggers step-up reauth modal on delete
      await makeUserSessionsStale(owner.id);
      await page.goto('/settings/security');
      const primaryRow = page.locator('[data-testid^="passkey-row-"]', {
        hasText: 'جهاز المالك الأساسي',
      });
      await primaryRow.getByRole('button', { name: 'حذف' }).click();
      await page.getByTestId('confirm-modal-confirm').click();
      const reauthModal = page.getByTestId('passkey-reauth-modal');
      await assertInsideViewport(page, reauthModal);
      await page.fill('#reauth-password', TEST_PASSWORD);
      await page.fill('#reauth-totp', await generateTotpCode());
      await page.getByTestId('passkey-reauth-submit').click();
      await expect(page.getByTestId('passkeys-list')).not.toContainText('جهاز المالك الأساسي');
      await expect(page.getByTestId('passkeys-list')).toContainText('جهاز احتياطي');

      // 6. Removed credential rejected with focused Arabic error alert
      await signOutFromBrowser(page);
      await page.goto('/login');
      await expect(passkeySignInBtn).toBeEnabled({ timeout: 10_000 });
      await passkeySignInBtn.click();
      const loginError = page.locator('#login-error-alert');
      await expect(loginError).toBeVisible();
      await expect(loginError).toContainText('تعذر تسجيل الدخول بمفتاح المرور');
      await expect(loginError).toBeFocused();

      // Failed user verification (isUserVerified: false) rejected with Arabic error & password fallback visible
      await cdp.send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified: false });
      await passkeySignInBtn.click();
      await expect(loginError).toBeVisible();
      await expect(loginError).toContainText(/تعذر|إلغاء|خطأ|المحاولة/);
      await expect(page.locator('#email')).toBeVisible();
      await expect(page.locator('#password')).toBeVisible();

      // Simulated browser cancellation (NotAllowedError) shows Arabic cancellation message
      await page.evaluate(() => {
        Object.defineProperty(navigator.credentials, 'get', {
          configurable: true,
          value: async () => {
            throw new DOMException('Cancelled', 'NotAllowedError');
          },
        });
      });
      await passkeySignInBtn.click();
      await expect(loginError).toContainText('تم إلغاء التحقق بمفتاح المرور');

      // Recover via Password + TOTP sign-in
      await signInWithPasswordAndTotp(page, owner.email);
      await page.goto('/settings/security');
      await expect(page.getByTestId('passkeys-list')).toContainText('جهاز احتياطي');
    } finally {
      await cdp.detach().catch(() => {});
      await cleanupOwnerById(owner.id);
    }
  });

  test('falls back cleanly to password and TOTP when WebAuthn is unsupported', async ({ page }) => {
    const owner = await seedSyntheticOwner('unsupported');
    await page.addInitScript(() => {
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

    try {
      await page.goto('/login');
      await expect(page.getByTestId('diwan-auth-stage')).toHaveAttribute(
        'data-diwan-launch-state',
        'complete',
        { timeout: 10_000 }
      );
      await expect(page.locator('#email')).toBeEnabled({ timeout: 10_000 });
      const loginNotice = page.getByTestId('passkey-unsupported-notice');
      await expect(loginNotice).toBeVisible();
      await expect(loginNotice).toContainText('متصفحك الحالي لا يدعم مفاتيح المرور');
      await expect(page.getByTestId('passkey-signin-btn')).toHaveCount(0);

      await signInWithPasswordAndTotp(page, owner.email);
      await page.goto('/settings/security');
      const settingsNotice = page.getByTestId('passkey-settings-unsupported');
      await expect(settingsNotice).toBeVisible();
      await expect(settingsNotice).toContainText(
        'متصفحك الحالي أو اتصال الصفحة لا يدعم تسجيل مفاتيح المرور'
      );
      await expect(page.getByTestId('add-passkey-btn')).toHaveCount(0);
    } finally {
      await cleanupOwnerById(owner.id);
    }
  });

  test('renders RTL login, settings, rename dialog, and step-up modal without overflow or clipping @responsive @tablet @mobile', async ({
    page,
  }) => {
    const owner = await seedSyntheticOwner('responsive');
    const { cdp } = await enableVirtualAuthenticator(page);

    try {
      // Login page responsive RTL, non-clipping, and keyboard focus checks
      await page.goto('/login');
      await expect(page.locator('main')).toHaveAttribute('dir', 'rtl');
      await expect(page.locator('main')).toHaveAttribute('lang', 'ar-EG');
      await expect(page.getByTestId('diwan-auth-stage')).toHaveAttribute(
        'data-diwan-launch-state',
        'complete',
        { timeout: 10_000 }
      );
      await expect(page.locator('#password')).toBeEnabled({ timeout: 10_000 });
      await assertNoHorizontalOverflow(page);

      const passkeySignInBtn = page.getByTestId('passkey-signin-btn');
      await expect(passkeySignInBtn).toBeEnabled({ timeout: 10_000 });
      await assertInsideViewport(page, passkeySignInBtn);
      await page.locator('#password').focus();
      await tabToLocator(page, passkeySignInBtn, 6);
      await expect(passkeySignInBtn).toBeFocused();
      await assertVisibleFocusIndicator(passkeySignInBtn);

      // Security settings page responsive RTL checks
      await signInWithPasswordAndTotp(page, owner.email);
      await page.goto('/settings/security');
      await expect(page.locator('div[dir="rtl"][lang="ar-EG"]').first()).toBeVisible();
      await assertNoHorizontalOverflow(page);

      const addPasskeyBtn = page.getByTestId('add-passkey-btn');
      await addPasskeyBtn.scrollIntoViewIfNeeded();
      await assertInsideViewport(page, addPasskeyBtn);
      await page.locator('#passkey-name').focus();
      await tabToLocator(page, addPasskeyBtn, 4);
      await expect(addPasskeyBtn).toBeFocused();
      await assertVisibleFocusIndicator(addPasskeyBtn);

      // Enroll a synthetic passkey so both rename and step-up dialogs can be inspected
      await page.fill('#passkey-name', 'جهاز التحقق التجاوبي');
      await addPasskeyBtn.click();
      await expect(page.getByTestId('passkeys-list')).toContainText('جهاز التحقق التجاوبي');
      await assertNoHorizontalOverflow(page);

      // Open rename dialog and verify bounds + keyboard Escape dismissal
      await page.getByRole('button', { name: 'تعديل الاسم' }).first().click();
      const renameModal = page.getByTestId('rename-passkey-modal');
      await assertInsideViewport(page, renameModal);
      await assertInsideViewport(page, renameModal.getByRole('button', { name: 'حفظ الاسم' }));
      await assertNoHorizontalOverflow(page);
      await expect(page.locator('#edit-passkey-name')).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(renameModal).toBeHidden();

      // Make session stale and inspect delete confirmation + step-up reauth modal bounds
      await makeUserSessionsStale(owner.id);
      await page.goto('/settings/security');
      await page
        .locator('[data-testid^="passkey-row-"]', { hasText: 'جهاز التحقق التجاوبي' })
        .getByRole('button', { name: 'حذف' })
        .click();
      const confirmModal = page.getByTestId('confirm-modal');
      await assertInsideViewport(page, confirmModal);
      await page.getByTestId('confirm-modal-confirm').click();

      const reauthModal = page.getByTestId('passkey-reauth-modal');
      await assertInsideViewport(page, reauthModal);
      await assertInsideViewport(page, page.getByTestId('passkey-reauth-submit'));
      await assertNoHorizontalOverflow(page);
      await expect(page.locator('#reauth-password')).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(reauthModal).toBeHidden();
    } finally {
      await cdp.detach().catch(() => {});
      await cleanupOwnerById(owner.id);
    }
  });
  test('preserves returnTo through passkey + mandatory /verify MFA without replaying Diwan launch intro or replaying on logout', async ({
    page,
  }) => {
    const owner = await seedSyntheticOwner('returnto-no-replay');
    const { cdp } = await enableVirtualAuthenticator(page);

    try {
      // Initial login completes the 3.6s intro once in this tab
      await signInWithPasswordAndTotp(page, owner.email);
      await page.goto('/settings/security');
      await page.fill('#passkey-name', 'مفتاح اختبار العودة');
      await page.getByTestId('add-passkey-btn').click();
      await expect(page.getByTestId('passkey-success-alert')).toBeVisible();
      await expect(page.getByTestId('passkeys-list')).toContainText('مفتاح اختبار العودة');

      // Sign out in the same tab and navigate to /login?returnTo=%2Fmatters
      await signOutFromBrowser(page);
      await page.goto('/login?returnTo=%2Fmatters');
      await expect(page.getByTestId('diwan-auth-stage')).toHaveAttribute(
        'data-diwan-launch-state',
        'complete'
      );
      const passkeySignInBtn = page.getByTestId('passkey-signin-btn');
      await expect(passkeySignInBtn).toBeEnabled({ timeout: 10_000 });

      // Passkey sign-in routes to /verify?returnTo=%2Fmatters without replaying intro
      await passkeySignInBtn.click();
      await page.waitForURL((url) => url.pathname === '/verify' && url.searchParams.get('returnTo') === '/matters');
      await expect(page.getByTestId('diwan-auth-stage')).toHaveAttribute(
        'data-diwan-launch-state',
        'complete'
      );
      await expect(page.getByTestId('diwan-brand-logo')).toHaveCount(1);

      // Completing TOTP lands on /matters with zero overlay replay
      await page.fill('#totpCode', await generateTotpCode());
      await page.click('button[type="submit"]');
      await expect(page).toHaveURL(/\/matters(?:[/?]|$)/);
      await expect(page.getByTestId('diwan-launch-overlay')).toHaveCount(0);

      // UI logout returns to /login in the same tab without replaying intro
      await page.getByTestId('desktop-sidebar').getByTestId('nav-button-logout').click();
      await page.getByTestId('confirm-modal-confirm').click();
      await expect(page).toHaveURL(/\/login/);
      await expect(page.getByTestId('diwan-auth-stage')).toHaveAttribute(
        'data-diwan-launch-state',
        'complete'
      );
      await expect(page.locator('#email')).toBeEnabled();
      await expect(page.getByTestId('passkey-signin-btn')).toBeEnabled();
    } finally {
      await cdp.detach().catch(() => {});
      await cleanupOwnerById(owner.id);
    }
  });
});

const SW_STATIC_ALLOWLIST = [
  '/offline.html',
  '/manifest.webmanifest',
  '/icons/icon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable.png',
  '/icons/apple-touch-icon.png',
  '/icons/favicon-32.png',
  '/icons/favicon-16.png',
  '/icons/favicon.ico',
  '/fonts/noto-sans-arabic-400.woff2',
  '/fonts/noto-sans-arabic-latin.woff2',
] as const;

test.describe('Diwan Passkey with Active Service Worker', () => {
  test.use({ serviceWorkers: 'allow' });

  test('executes full passkey + mandatory MFA auth journey under active SW control without caching auth/private data', async ({
    page,
  }) => {
    const owner = await seedSyntheticOwner('sw-enabled');
    const { cdp } = await enableVirtualAuthenticator(page);
    const observedSensitiveValues = new Set<string>([
      owner.email,
      TEST_PASSWORD,
      TEST_TOTP_SECRET,
    ]);

    const collectSessionCookieValues = async () => {
      const cookies = await page.context().cookies();
      for (const c of cookies) {
        if (c.value && c.value.length >= 8) {
          observedSensitiveValues.add(c.value);
          try {
            const decoded = decodeURIComponent(c.value);
            if (decoded.length >= 8) observedSensitiveValues.add(decoded);
            const rawToken = decoded.split('.')[0];
            if (rawToken && rawToken.length >= 8) observedSensitiveValues.add(rawToken);
          } catch {
            // ignore malformed encoding
          }
        }
      }
    };

    try {
      // 1. Register and activate Service Worker on /login
      await page.goto('/login');
      const swRegisteredScriptUrl = await page.evaluate(async () => {
        const reg = await navigator.serviceWorker.ready;
        return reg.active?.scriptURL ?? reg.installing?.scriptURL ?? reg.waiting?.scriptURL ?? '';
      });
      expect(swRegisteredScriptUrl.endsWith('/sw.js')).toBe(true);

      await page.reload();
      await expect
        .poll(async () => {
          return page.evaluate(() => ({
            controlled: Boolean(navigator.serviceWorker.controller),
            scriptUrl: navigator.serviceWorker.controller?.scriptURL ?? '',
          }));
        })
        .toEqual({
          controlled: true,
          scriptUrl: expect.stringMatching(/\/sw\.js$/),
        });

      // 2. Password + TOTP login -> enroll passkey -> reload -> still authenticated under active SW
      await signInWithPasswordAndTotp(page, owner.email);
      await collectSessionCookieValues();
      await page.goto('/settings/security');
      await expect(page.getByTestId('passkeys-empty-state')).toBeVisible();

      await page.fill('#passkey-name', 'مفتاح عامل الخدمة');
      await page.getByTestId('add-passkey-btn').click();
      await expect(page.getByTestId('passkey-success-alert')).toBeVisible();
      await expect(page.getByTestId('passkeys-list')).toContainText('مفتاح عامل الخدمة');

      await page.reload();
      await expect(page.getByTestId('passkeys-list')).toContainText('مفتاح عامل الخدمة');
      const enrolledSessionCheck = await page.evaluate(async () => {
        const res = await fetch('/api/auth/view-session', { cache: 'no-store' });
        return {
          status: res.status,
          swControlled: Boolean(navigator.serviceWorker.controller),
        };
      });
      expect(enrolledSessionCheck.status).toBe(200);
      expect(enrolledSessionCheck.swControlled).toBe(true);

      // 3. Sign out -> protected route redirects to /login and view-session returns 401
      await signOutFromBrowser(page);
      await page.goto('/settings/security');
      await page.waitForURL('**/login*');
      const signedOutStatus = await page.evaluate(async () => {
        const res = await fetch('/api/auth/view-session', { cache: 'no-store' });
        return res.status;
      });
      expect(signedOutStatus).toBe(401);

      // 4. Passkey sign-in under active SW -> mandatory MFA gate enforced
      const passkeySignInBtn = page.getByTestId('passkey-signin-btn');
      await expect(passkeySignInBtn).toBeEnabled({ timeout: 10_000 });
      await expect(passkeySignInBtn).toBeVisible();
      const swBeforePk = await page.evaluate(() => Boolean(navigator.serviceWorker.controller));
      expect(swBeforePk).toBe(true);

      await passkeySignInBtn.click();
      await page.waitForURL('**/verify*');
      await expect(page.locator('h1')).toContainText('التحقق الثنائي');
      await collectSessionCookieValues();

      const preMfaOpsStatusOnVerify = await page.evaluate(async () => {
        const res = await fetch('/api/operations/status', { cache: 'no-store' });
        return res.status;
      });
      expect(preMfaOpsStatusOnVerify).toBe(401);

      // Attempt protected page before completing MFA -> redirects to /login & /api/operations/status is 401
      await page.goto('/settings/security');
      await page.waitForURL('**/login*');
      await expect(passkeySignInBtn).toBeEnabled({ timeout: 10_000 });
      const preMfaOpsStatusAfterRedirect = await page.evaluate(async () => {
        const res = await fetch('/api/operations/status', { cache: 'no-store' });
        return res.status;
      });
      expect(preMfaOpsStatusAfterRedirect).toBe(401);

      // Passkey sign-in again -> complete TOTP -> lands on authenticated app -> reload stays authenticated
      await passkeySignInBtn.click();
      await page.waitForURL('**/verify*');
      await page.fill('#totpCode', await generateTotpCode());
      await page.click('button[type="submit"]');
      await page.waitForURL(
        (url) => !url.pathname.includes('/verify') && !url.pathname.includes('/login')
      );
      await collectSessionCookieValues();

      await page.reload();
      const postMfaReloadCheck = await page.evaluate(async () => {
        const res = await fetch('/api/auth/view-session', { cache: 'no-store' });
        return {
          status: res.status,
          swControlled: Boolean(navigator.serviceWorker.controller),
        };
      });
      expect(postMfaReloadCheck.status).toBe(200);
      expect(postMfaReloadCheck.swControlled).toBe(true);

      // 5. Sign out -> revoked session returns 401
      await signOutFromBrowser(page);
      const revokedStatus = await page.evaluate(async () => {
        const res = await fetch('/api/auth/view-session', { cache: 'no-store' });
        return res.status;
      });
      expect(revokedStatus).toBe(401);

      // 6. Inspect window.caches thoroughly: only STATIC_ALLOWLIST, zero auth/private/secret leakage
      const secretsList = Array.from(observedSensitiveValues);
      const cacheAudit = await page.evaluate(
        async ({ allowlist, secrets }) => {
          const authRe = /^\/(?:api\/auth|login|verify)(?:\/|$)/;
          const privateRe = /^\/(?:api|settings|reports|imports)(?:\/|$)/;
          const cacheNames = await caches.keys();
          const cachedPathnames: string[] = [];
          let totalEntries = 0;
          let authCacheEntryCount = 0;
          let privateCacheEntryCount = 0;
          let nonAllowlistedCount = 0;
          let sensitiveBodyMatchCount = 0;

          for (const cacheName of cacheNames) {
            const cache = await caches.open(cacheName);
            const requests = await cache.keys();
            for (const req of requests) {
              totalEntries += 1;
              const pathname = new URL(req.url).pathname;
              cachedPathnames.push(pathname);
              if (authRe.test(pathname)) authCacheEntryCount += 1;
              if (pathname === '/' || privateRe.test(pathname)) privateCacheEntryCount += 1;
              if (!allowlist.includes(pathname)) nonAllowlistedCount += 1;

              const match = await cache.match(req);
              if (match) {
                const bodyText = await match.text();
                for (const secret of secrets) {
                  if (secret && bodyText.includes(secret)) {
                    sensitiveBodyMatchCount += 1;
                    break;
                  }
                }
              }
            }
          }

          return {
            cacheCount: cacheNames.length,
            totalEntries,
            cachedPathnames: Array.from(new Set(cachedPathnames)).sort(),
            authCacheEntryCount,
            privateCacheEntryCount,
            nonAllowlistedCount,
            sensitiveBodyMatchCount,
          };
        },
        { allowlist: [...SW_STATIC_ALLOWLIST] as string[], secrets: secretsList }
      );

      expect(cacheAudit.totalEntries).toBeGreaterThan(0);
      expect(cacheAudit.authCacheEntryCount).toBe(0);
      expect(cacheAudit.privateCacheEntryCount).toBe(0);
      expect(cacheAudit.nonAllowlistedCount).toBe(0);
      expect(cacheAudit.sensitiveBodyMatchCount).toBe(0);
      for (const pathname of cacheAudit.cachedPathnames) {
        expect(SW_STATIC_ALLOWLIST as readonly string[]).toContain(pathname);
      }

      const swProof = {
        swRegistered: true,
        swControlledAuthJourney: true,
        passkeyEnrolledAndPersistedAcrossReload: true,
        mfaRequiredBeforeProtectedAccess: true,
        authenticatedAfterTotpAndReload: true,
        revokedSessionRejectedAfterSignOut: true,
        cacheCount: cacheAudit.cacheCount,
        totalCacheEntries: cacheAudit.totalEntries,
        cachedPathnamesCount: cacheAudit.cachedPathnames.length,
        authCacheEntryCount: cacheAudit.authCacheEntryCount,
        privateCacheEntryCount: cacheAudit.privateCacheEntryCount,
        nonAllowlistedCount: cacheAudit.nonAllowlistedCount,
        sensitiveBodyMatchCount: cacheAudit.sensitiveBodyMatchCount,
      };
      console.log(`PASSKEY_R3_SW_ENABLED_PROOF ${JSON.stringify(swProof)}`);
    } finally {
      await cdp.detach().catch(() => {});
      await cleanupOwnerById(owner.id);
    }
  });
});
