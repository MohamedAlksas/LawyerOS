import { defineConfig, devices } from '@playwright/test';
import { validateTestEnvironment } from './tests/helpers/test-db';

const PORT = Number(process.env.PLAYWRIGHT_PASSKEY_PORT || 3190);
const BASE_URL = `http://localhost:${PORT}`;

const env = validateTestEnvironment();
Object.assign(process.env, { NODE_ENV: 'test' });

export default defineConfig({
  testDir: './tests/e2e',
  testMatch: ['**/passkey.spec.ts'],
  fullyParallel: false,
  forbidOnly: true,
  retries: 0,
  workers: 1,
  timeout: 60_000,
  expect: { timeout: 15_000 },
  outputDir: 'test-results/passkey',
  reporter: 'list',
  use: {
    baseURL: BASE_URL,
    locale: 'ar-EG',
    timezoneId: 'Africa/Cairo',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'desktop-1440',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1440, height: 900 },
      },
    },
  ],
  webServer: {
    command: `npx.cmd next start -H localhost -p ${PORT}`,
    url: `${BASE_URL}/login`,
    reuseExistingServer: false,
    timeout: 120_000,
    env: {
      PORT: String(PORT),
      HOST: 'localhost',
      NODE_ENV: 'test',
      TEST_DATABASE_URL: env.TEST_DATABASE_URL!,
      BETTER_AUTH_SECRET: env.BETTER_AUTH_SECRET,
      BETTER_AUTH_URL: BASE_URL,
      PASSKEY_RP_ID: 'localhost',
      PASSKEY_ALLOWED_ORIGINS: BASE_URL,
      PARTY_IDENTITY_ENCRYPTION_KEY:
        process.env.PARTY_IDENTITY_ENCRYPTION_KEY ||
        '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      PARTY_IDENTITY_KEY_ID: process.env.PARTY_IDENTITY_KEY_ID || 'k2026_01',
      DOCUMENTS_STORAGE_ROOT:
        process.env.DOCUMENTS_STORAGE_ROOT || `${process.cwd()}\\.tmp-passkey-storage`,
    },
  },
});
