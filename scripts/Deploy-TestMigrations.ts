import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { validateTestEnvironment } from '../tests/helpers/test-db';

try {
  const env = validateTestEnvironment();
  const childEnv = { ...process.env };
  delete childEnv.PGOPTIONS;
  delete childEnv.PGDATABASE;
  delete childEnv.PGPORT;
  delete childEnv.PGHOST;
  delete childEnv.PGUSER;
  delete childEnv.PGPASSWORD;
  delete childEnv.PGSSLMODE;
  delete childEnv.PGSERVICE;
  delete childEnv.PGPASSFILE;

  const repoRoot = path.resolve(__dirname, '..');
  const prismaBin = path.resolve(repoRoot, 'node_modules', 'prisma', 'build', 'index.js');
  const result = spawnSync(process.execPath, [prismaBin, 'migrate', 'deploy'], {
    cwd: repoRoot,
    env: { ...childEnv, NODE_ENV: 'test', DATABASE_URL: env.DATABASE_URL },
    stdio: 'inherit',
  });
  if (result.error) {
    console.error(result.error.message);
  }
  process.exitCode = result.status ?? 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Test database validation failed.');
  process.exitCode = 1;
}
