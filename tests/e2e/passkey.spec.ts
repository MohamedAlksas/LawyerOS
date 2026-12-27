import { randomUUID } from 'node:crypto';
import { expect, test, type CDPSession, type Page } from '@playwright/test';
import { base32 } from '@better-auth/utils/base32';
import { createOTP } from '@better-auth/utils/otp';
import { hashPassword, symmetricEncrypt } from 'better-auth/crypto';
import { cleanupTrackedFixtures, createValidatedTestPool } from '../helpers/test-db';

const TEST_EMAIL = 'e2e.passkey.owner@example.test';
const TEST_PASSWORD = 'SyntheticPasskeyE2e2026!';
const TEST_TOTP_SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP';
const trackedUserIds: string[] = [];
let ownerId: string;

async function generateTotpCode(): Promise<string> {
  return createOTP(base32.decode(TEST_TOTP_SECRET), { period: 30, digits: 6 }).totp();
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

async function signInWithPasswordAndTotp(page: Page) {
  await page.goto('/login');
  await page.fill('#email', TEST_EMAIL);
  await page.fill('#password', TEST_PASSWORD);
  await page.click('button[type="submit"]');
  await page.waitForURL('**/verify*');
  await page.fill('#totpCode', await generateTotpCode());
  await page.click('button[type="submit"]');
  await page.waitForURL((url) => !url.pathname.includes('/verify') && !url.pathname.includes('/login'));
}

test.beforeAll(async () => {
  const { pool, env } = createValidatedTestPool();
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
    const existing = await pool.query('SELECT id FROM "user" WHERE email = $1', [TEST_EMAIL]);
    if (existing.rows[0]) {
      ownerId = existing.rows[0].id;
      await pool.query('UPDATE "account" SET password = $1, "createdAt" = NOW() - interval \'2 hours\', "updatedAt" = NOW() - interval \'2 hours\' WHERE "userId" = $2', [hashedPassword, ownerId]);
      await pool.query(
        'UPDATE "twoFactor" SET secret = $1, "backupCodes" = $2, verified = true, "failedVerificationCount" = 0, "lockedUntil" = NULL WHERE "userId" = $3',
        [encryptedSecret, encryptedBackupCodes, ownerId]
      );
      await pool.query('DELETE FROM "passkey" WHERE "userId" = $1', [ownerId]);
    } else {
      ownerId = randomUUID();
      trackedUserIds.push(ownerId);
      await pool.query(
        `INSERT INTO "user" (id, name, email, "emailVerified", role, "twoFactorEnabled", "createdAt", "updatedAt")
         VALUES ($1, 'أحمد المحامي', $2, true, 'OWNER', true, NOW(), NOW())`,
        [ownerId, TEST_EMAIL]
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
    }
  } finally {
    await pool.end();
  }
});

test.afterAll(async () => {
  if (trackedUserIds.length > 0) {
    const { pool } = createValidatedTestPool();
    await cleanupTrackedFixtures(pool, { userIds: trackedUserIds });
    await pool.end();
  }
});

test.describe('Diwan Passkey (WebAuthn) Browser Journeys', () => {
  test('enrolls, renames, signs in with mandatory TOTP, enforces step-up reauth, handles failure/cancel, and checks RTL layout', async ({
    page,
  }) => {
    const { cdp, authenticatorId } = await enableVirtualAuthenticator(page);

    // 1. Arabic RTL login screen check on desktop & mobile (no overflow)
    await page.goto('/login');
    await expect(page.locator('main')).toHaveAttribute('dir', 'rtl');
    await expect(page.locator('main')).toHaveAttribute('lang', 'ar-EG');
    await expect(page.getByTestId('passkey-signin-btn')).toBeVisible();
    await expect(page.getByTestId('passkey-signin-btn')).toContainText('الدخول بمفتاح مرور');

    for (const vp of [
      { width: 1440, height: 900 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(vp);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth
      );
      expect(overflow).toBeLessThanOrEqual(1);
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    // 2. Password + TOTP login still works
    await signInWithPasswordAndTotp(page);
    await page.goto('/settings/security');
    await expect(page.getByTestId('passkeys-empty-state')).toBeVisible();

    // Check RTL & responsive layout on /settings/security
    await expect(page.locator('div[dir="rtl"][lang="ar-EG"]').first()).toBeVisible();
    for (const vp of [
      { width: 1440, height: 900 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(vp);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth
      );
      expect(overflow).toBeLessThanOrEqual(1);
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    // 3. Enroll first passkey
    await page.fill('#passkey-name', 'هاتف المكتب');
    await page.getByTestId('add-passkey-btn').click();
    await expect(page.getByTestId('passkey-success-alert')).toBeVisible();
    await expect(page.getByTestId('passkeys-list')).toContainText('هاتف المكتب');

    // Rename passkey
    await page.getByRole('button', { name: 'تعديل الاسم' }).first().click();
    await page.fill('#edit-passkey-name', 'جهاز المالك الأساسي');
    await page.getByRole('button', { name: 'حفظ الاسم' }).click();
    await expect(page.getByTestId('passkeys-list')).toContainText('جهاز المالك الأساسي');

    // Enroll a second passkey on a second virtual authenticator (cross-platform multi-device support)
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

    // 4. Sign out and test passkey sign-in with mandatory TOTP
    await page.evaluate(async () => {
      await fetch('/api/auth/sign-out', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
    });
    await page.goto('/login');
    await page.getByTestId('passkey-signin-btn').click();
    await page.waitForURL('**/verify*');
    await expect(page.locator('h1')).toContainText('التحقق الثنائي');

    // Direct access to protected page BEFORE completing TOTP must redirect back to /login
    await page.goto('/settings/security');
    await page.waitForURL('**/login*');

    // Sign in again with passkey, then complete TOTP
    await page.getByTestId('passkey-signin-btn').click();
    await page.waitForURL('**/verify*');
    await page.fill('#totpCode', await generateTotpCode());
    await page.click('button[type="submit"]');
    await page.waitForURL((url) => !url.pathname.includes('/verify') && !url.pathname.includes('/login'));

    // 5. Stale session step-up reauth before deleting passkey
    const { pool } = createValidatedTestPool();
    try {
      await pool.query(
        `UPDATE "session" SET "createdAt" = NOW() - interval '15 minutes' WHERE "userId" = $1`,
        [ownerId]
      );
    } finally {
      await pool.end();
    }
    await page.goto('/settings/security');
    // Delete the primary passkey (stale session triggers step-up modal)
    const primaryRow = page.locator('[data-testid^="passkey-row-"]', {
      hasText: 'جهاز المالك الأساسي',
    });
    await primaryRow.getByRole('button', { name: 'حذف' }).click();
    await page.getByRole('button', { name: 'حذف المفتاح' }).click();
    await expect(page.getByTestId('passkey-reauth-modal')).toBeVisible();
    await page.fill('#reauth-password', TEST_PASSWORD);
    await page.fill('#reauth-totp', await generateTotpCode());
    await page.getByTestId('passkey-reauth-submit').click();
    await expect(page.getByTestId('passkeys-list')).not.toContainText('جهاز المالك الأساسي');
    await expect(page.getByTestId('passkeys-list')).toContainText('جهاز احتياطي');

    // 6. Removed credential rejected on sign-in, failed UV rejected, cancelled prompt fallback, then password+TOTP recovery
    await page.evaluate(async () => {
      await fetch('/api/auth/sign-out', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
    });
    await page.goto('/login');
    await page.getByTestId('passkey-signin-btn').click();
    await expect(page.locator('#login-error-alert')).toBeVisible();
    await expect(page.locator('#login-error-alert')).toContainText('تعذر تسجيل الدخول بمفتاح المرور');

    // Failed user verification
    await cdp.send('WebAuthn.setUserVerified', { authenticatorId, isUserVerified: false });
    await page.getByTestId('passkey-signin-btn').click();
    await expect(page.locator('#login-error-alert')).toBeVisible();
    await expect(page.locator('#email')).toBeVisible();
    await expect(page.locator('#password')).toBeVisible();

    // Simulated browser cancellation
    await page.evaluate(() => {
      Object.defineProperty(navigator.credentials, 'get', {
        configurable: true,
        value: async () => {
          throw new DOMException('Cancelled', 'NotAllowedError');
        },
      });
    });
    await page.getByTestId('passkey-signin-btn').click();
    await expect(page.locator('#login-error-alert')).toContainText('تم إلغاء التحقق بمفتاح المرور');

    // Recover through existing password + TOTP sign-in flow
    await signInWithPasswordAndTotp(page);
    await page.goto('/settings/security');
    await expect(page.getByTestId('passkeys-list')).toContainText('جهاز احتياطي');
  });
});
