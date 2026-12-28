import { describe, expect, it } from 'vitest';
import {
  HOME_SSR_FAULT_HEADER,
  HOME_SSR_OVERVIEW_ERROR_VALUE,
  isHomeOverviewSsrFaultSeamEnabled,
  shouldSimulateHomeOverviewSsrFailure,
} from '@/lib/home-ssr-fault-seam';

const VALID_TEST_ENV = {
  NODE_ENV: 'test',
  LAWOFFICE_ALLOW_HOME_SSR_FAULT_SEAM: '1',
  HOST: '127.0.0.1',
  BETTER_AUTH_URL: 'http://127.0.0.1:3204',
  TEST_DATABASE_URL: 'postgresql://postgres:postgres@127.0.0.1:5432/lawoffice_test',
};

const VALID_PLAYWRIGHT_NEXT_START_ENV = {
  ...VALID_TEST_ENV,
  NODE_ENV: 'production',
  LAWOFFICE_E2E_RUNTIME: 'playwright-t04',
};

describe('home-ssr-fault-seam', () => {
  it('exports the expected test fault header name and value', () => {
    expect(HOME_SSR_FAULT_HEADER).toBe('x-test-home-ssr-fault');
    expect(HOME_SSR_OVERVIEW_ERROR_VALUE).toBe('overview_error');
  });

  it('enables and triggers when all 5 guards pass with NODE_ENV=test', () => {
    expect(isHomeOverviewSsrFaultSeamEnabled(VALID_TEST_ENV)).toBe(true);
    expect(shouldSimulateHomeOverviewSsrFailure(VALID_TEST_ENV, 'overview_error')).toBe(true);
  });

  it('enables and triggers when next start forces NODE_ENV=production alongside LAWOFFICE_E2E_RUNTIME=playwright-t04 and all loopback guards', () => {
    expect(isHomeOverviewSsrFaultSeamEnabled(VALID_PLAYWRIGHT_NEXT_START_ENV)).toBe(true);
    expect(
      shouldSimulateHomeOverviewSsrFailure(VALID_PLAYWRIGHT_NEXT_START_ENV, 'overview_error')
    ).toBe(true);
  });

  it('accepts localhost HOST and IPv6/postgres loopback URLs when all other guards pass', () => {
    const env = {
      ...VALID_TEST_ENV,
      HOST: 'localhost',
      BETTER_AUTH_URL: 'http://[::1]:3204',
      TEST_DATABASE_URL: 'postgres://postgres:postgres@[::1]:5432/lawoffice_test',
    };
    expect(isHomeOverviewSsrFaultSeamEnabled(env)).toBe(true);
    expect(shouldSimulateHomeOverviewSsrFailure(env, 'overview_error')).toBe(true);
  });

  it('fails closed in production with only LAWOFFICE_ALLOW_HOME_SSR_FAULT_SEAM=1', () => {
    const minimalProd = {
      NODE_ENV: 'production',
      LAWOFFICE_ALLOW_HOME_SSR_FAULT_SEAM: '1',
    };
    expect(isHomeOverviewSsrFaultSeamEnabled(minimalProd)).toBe(false);
    expect(shouldSimulateHomeOverviewSsrFailure(minimalProd, 'overview_error')).toBe(false);

    const prodWithoutE2eRuntime = {
      ...VALID_TEST_ENV,
      NODE_ENV: 'production',
    };
    expect(isHomeOverviewSsrFaultSeamEnabled(prodWithoutE2eRuntime)).toBe(false);
    expect(shouldSimulateHomeOverviewSsrFailure(prodWithoutE2eRuntime, 'overview_error')).toBe(
      false
    );
  });

  it('fails closed in development or when runtime marker is missing/wrong', () => {
    for (const nodeEnv of ['development', undefined, '', 'staging', 'TEST']) {
      const env = { ...VALID_TEST_ENV, NODE_ENV: nodeEnv };
      expect(isHomeOverviewSsrFaultSeamEnabled(env)).toBe(false);
      expect(shouldSimulateHomeOverviewSsrFailure(env, 'overview_error')).toBe(false);
    }

    for (const runtime of [undefined, '', 'playwright', 'playwright-prod', 'e2e']) {
      const env = {
        ...VALID_PLAYWRIGHT_NEXT_START_ENV,
        LAWOFFICE_E2E_RUNTIME: runtime,
      };
      expect(isHomeOverviewSsrFaultSeamEnabled(env)).toBe(false);
      expect(shouldSimulateHomeOverviewSsrFailure(env, 'overview_error')).toBe(false);
    }
  });

  it('fails closed when HOST is missing or not loopback (e.g. 0.0.0.0)', () => {
    for (const host of [undefined, '', '0.0.0.0', '::', '::1', 'diwan.pp.ua']) {
      const env = { ...VALID_TEST_ENV, HOST: host };
      expect(isHomeOverviewSsrFaultSeamEnabled(env)).toBe(false);
      expect(shouldSimulateHomeOverviewSsrFailure(env, 'overview_error')).toBe(false);
    }
  });

  it('fails closed when BETTER_AUTH_URL is missing, malformed, https, or non-loopback', () => {
    for (const authUrl of [
      undefined,
      '',
      'not-a-url',
      'https://diwan.pp.ua',
      'https://127.0.0.1:3204',
      'http://diwan.pp.ua:3204',
      'http://10.0.0.2:3204',
    ]) {
      const env = { ...VALID_TEST_ENV, BETTER_AUTH_URL: authUrl };
      expect(isHomeOverviewSsrFaultSeamEnabled(env)).toBe(false);
      expect(shouldSimulateHomeOverviewSsrFailure(env, 'overview_error')).toBe(false);
    }
  });

  it('fails closed when TEST_DATABASE_URL is missing, malformed, wrong protocol, or non-loopback', () => {
    for (const dbUrl of [
      undefined,
      '',
      'not-a-url',
      'http://127.0.0.1:5432/lawoffice_test',
      'postgresql://postgres:postgres@db.example.com:5432/lawoffice_prod',
      'postgres://postgres:postgres@10.0.0.5:5432/lawoffice_test',
    ]) {
      const env = { ...VALID_TEST_ENV, TEST_DATABASE_URL: dbUrl };
      expect(isHomeOverviewSsrFaultSeamEnabled(env)).toBe(false);
      expect(shouldSimulateHomeOverviewSsrFailure(env, 'overview_error')).toBe(false);
    }
  });

  it('fails closed when LAWOFFICE_ALLOW_HOME_SSR_FAULT_SEAM is missing or not exactly "1"', () => {
    for (const flag of [undefined, '', '0', 'true', 'yes', '2', ' 1 ']) {
      const env = { ...VALID_TEST_ENV, LAWOFFICE_ALLOW_HOME_SSR_FAULT_SEAM: flag };
      expect(isHomeOverviewSsrFaultSeamEnabled(env)).toBe(false);
      expect(shouldSimulateHomeOverviewSsrFailure(env, 'overview_error')).toBe(false);
    }
  });

  it('fails closed when the fault header is missing, empty, or any other value', () => {
    for (const header of [null, undefined, '', 'overview_error ', 'OVERVIEW_ERROR', 'other']) {
      expect(shouldSimulateHomeOverviewSsrFailure(VALID_TEST_ENV, header)).toBe(false);
      expect(shouldSimulateHomeOverviewSsrFailure(VALID_PLAYWRIGHT_NEXT_START_ENV, header)).toBe(
        false
      );
    }
  });
});
