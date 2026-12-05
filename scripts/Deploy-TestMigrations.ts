import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { validateTestEnvironment } from '../tests/helpers/test-db';

try {
  const repoRoot = path.resolve(import.meta.dirname, '..');
  if (typeof process.loadEnvFile === 'function') {
    for (const filename of ['.env.local', '.env.test']) {
      const envFile = path.join(repoRoot, filename);
      if (fs.existsSync(envFile)) {
        process.loadEnvFile(envFile);
      }
    }
  }

  const env = validateTestEnvironment();
  const childEnv = { ...process.env };
  for (const key of Object.keys(childEnv)) {
    if (key.startsWith('PG')) {
      delete childEnv[key];
    }
  }

  const prismaBin = path.resolve(repoRoot, 'node_modules', 'prisma', 'build', 'index.js');
  const result = spawnSync(process.execPath, [prismaBin, 'migrate', 'deploy'], {
    cwd: repoRoot,
    env: { ...childEnv, NODE_ENV: 'test', DATABASE_URL: env.DATABASE_URL },
    stdio: 'inherit',
  });
  if (result.error) {
    console.error(result.error.message);
  }
  if (result.signal) {
    console.error(`prisma migrate deploy terminated by signal: ${result.signal}`);
  }
  process.exitCode = result.status ?? 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Test database validation failed.');
  process.exitCode = 1;
}
