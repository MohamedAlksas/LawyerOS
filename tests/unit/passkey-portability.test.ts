import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import playwrightStorageTeardown from '../helpers/playwright-storage-teardown';

const CONFIG_PATH = path.resolve(process.cwd(), 'playwright.passkey.config.ts');
const originalEnvStorageRoot = process.env.LAWOFFICE_E2E_STORAGE_ROOT;
const disposableDirs: string[] = [];

function createDisposableDir(parent: string, prefix: string): string {
  fs.mkdirSync(parent, { recursive: true });
  const dir = fs.mkdtempSync(path.join(parent, prefix));
  disposableDirs.push(dir);
  return dir;
}

afterEach(() => {
  if (originalEnvStorageRoot === undefined) {
    delete process.env.LAWOFFICE_E2E_STORAGE_ROOT;
  } else {
    process.env.LAWOFFICE_E2E_STORAGE_ROOT = originalEnvStorageRoot;
  }
  while (disposableDirs.length > 0) {
    const dir = disposableDirs.pop()!;
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('playwright.passkey.config.ts cross-platform portability', () => {
  const configSource = fs.readFileSync(CONFIG_PATH, 'utf8');

  it('contains no Windows-only shell commands or hardcoded backslash path joins', () => {
    expect(configSource).not.toMatch(/\bnpx\.cmd\b/i);
    expect(configSource).not.toMatch(/\bnpm\.cmd\b/i);
    expect(configSource).not.toMatch(/\.cmd\b/i);
    expect(configSource).not.toMatch(/\.bat\b/i);
    expect(configSource).not.toMatch(/\bpowershell\b/i);
    expect(configSource).not.toContain('\\\\');
    expect(configSource).toContain('command: `npx next start -H ${HOST} -p ${PORT}`');
  });

  it('loads .env.test conditionally and isolates storage under os.tmpdir() with globalTeardown', () => {
    expect(configSource).toMatch(/import\s+fs\s+from\s+['"]node:fs['"]/);
    expect(configSource).toMatch(/import\s+os\s+from\s+['"]node:os['"]/);
    expect(configSource).toMatch(/import\s+path\s+from\s+['"]node:path['"]/);
    expect(configSource).toContain("path.resolve(process.cwd(), '.env.test')");
    expect(configSource).toContain("typeof process.loadEnvFile === 'function'");
    expect(configSource).toContain('os.tmpdir()');
    expect(configSource).toContain('lawoffice-passkey-e2e-');
    expect(configSource).toContain("globalTeardown: './tests/helpers/playwright-storage-teardown.ts'");
    expect(configSource).toContain('DOCUMENTS_STORAGE_ROOT: PASSKEY_E2E_STORAGE_ROOT');
    expect(configSource).not.toMatch(/process\.env\.DOCUMENTS_STORAGE_ROOT/);
    expect(configSource).not.toContain('process.cwd()}\\');
  });

  it('keeps localhost WebAuthn RP ID, allowed origins, and responsive projects aligned', () => {
    expect(configSource).toContain("const HOST = 'localhost';");
    expect(configSource).toContain('const BASE_URL = `http://${HOST}:${PORT}`;');
    expect(configSource).toContain("PASSKEY_RP_ID: 'localhost'");
    expect(configSource).toContain('PASSKEY_ALLOWED_ORIGINS: BASE_URL');
    expect(configSource).toContain('BETTER_AUTH_URL: BASE_URL');
    expect(configSource).toContain('url: `${BASE_URL}/login`');
    expect(configSource).toContain("name: 'desktop-1440'");
    expect(configSource).toContain("name: 'tablet-768'");
    expect(configSource).toContain("name: 'mobile-390'");
    expect(configSource).toContain('forbidOnly: true');
    expect(configSource).toContain('retries: 0');
    expect(configSource).toContain('workers: 1');
    expect(configSource).toContain("trace: 'retain-on-failure'");
    expect(configSource).toContain("screenshot: 'only-on-failure'");
    expect(configSource).toContain("serviceWorkers: 'block'");
    expect(configSource).toContain("outputDir: 'test-results/passkey'");
  });
});

describe('playwrightStorageTeardown safety and passkey prefix support', () => {
  it('removes a disposable lawoffice-passkey-e2e-* directory inside os.tmpdir()', async () => {
    const target = createDisposableDir(os.tmpdir(), 'lawoffice-passkey-e2e-unit-');
    fs.writeFileSync(path.join(target, 'probe.txt'), 'synthetic');
    process.env.LAWOFFICE_E2E_STORAGE_ROOT = target;

    await playwrightStorageTeardown();

    expect(fs.existsSync(target)).toBe(false);
  });

  it('continues removing disposable lawoffice-t18-e2e-* directories inside os.tmpdir()', async () => {
    const target = createDisposableDir(os.tmpdir(), 'lawoffice-t18-e2e-unit-');
    process.env.LAWOFFICE_E2E_STORAGE_ROOT = target;

    await playwrightStorageTeardown();

    expect(fs.existsSync(target)).toBe(false);
  });

  it('refuses to delete a directory inside os.tmpdir() with a disallowed prefix', async () => {
    const target = createDisposableDir(os.tmpdir(), 'unrelated-e2e-unit-');
    fs.writeFileSync(path.join(target, 'keep.txt'), 'synthetic');
    process.env.LAWOFFICE_E2E_STORAGE_ROOT = target;

    await playwrightStorageTeardown();

    expect(fs.existsSync(target)).toBe(true);
    expect(fs.existsSync(path.join(target, 'keep.txt'))).toBe(true);
  });

  it('refuses to delete a matching-prefix directory located outside os.tmpdir()', async () => {
    const outsideBase = path.resolve(process.cwd(), '.tmp-portability-guard-test');
    const target = createDisposableDir(outsideBase, 'lawoffice-passkey-e2e-outside-');
    disposableDirs.push(outsideBase);
    fs.writeFileSync(path.join(target, 'keep.txt'), 'synthetic');
    process.env.LAWOFFICE_E2E_STORAGE_ROOT = target;

    await playwrightStorageTeardown();

    expect(fs.existsSync(target)).toBe(true);
    expect(fs.existsSync(path.join(target, 'keep.txt'))).toBe(true);
  });

  it('refuses to delete os.tmpdir() itself', async () => {
    process.env.LAWOFFICE_E2E_STORAGE_ROOT = os.tmpdir();

    await playwrightStorageTeardown();

    expect(fs.existsSync(os.tmpdir())).toBe(true);
  });
});
