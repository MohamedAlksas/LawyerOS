import { describe, it, expect } from 'vitest';
import { spawn, execFile, spawnSync, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createDedicatedTestDatabase } from '../helpers/test-db';

function runPrismaMigrateDeploy(dbUrl: string) {
  const prismaJs = path.resolve(process.cwd(), 'node_modules/prisma/build/index.js');
  const res = spawnSync(process.execPath, [prismaJs, 'migrate', 'deploy'], {
    env: {
      ...process.env,
      DATABASE_URL: dbUrl,
      NODE_ENV: 'test',
    },
    encoding: 'utf-8',
  });
  if (res.status !== 0) {
    throw new Error(`Prisma migrate deploy failed (${res.status}):\n${res.stdout}\n${res.stderr}`);
  }
}

function waitForExit(
  child: ChildProcess,
  timeoutMs = 15_000
): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child.exitCode, signal: child.signalCode });
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.off('exit', onExit);
      reject(new Error(`Worker child PID ${child.pid ?? 'unknown'} did not exit within ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref();
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      clearTimeout(timer);
      resolve({ code, signal });
    };
    child.once('exit', onExit);
  });
}

async function killOwnedWorker(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    await new Promise<void>((resolve) => {
      execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {
        resolve();
      });
    });
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }
  await waitForExit(child, 5_000).catch(() => {});
}

async function stopOwnedWorkerGracefully(child: ChildProcess): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  if (!child.pid) {
    return waitForExit(child, 15_000);
  }
  if (process.platform === 'win32') {
    child.kill('SIGTERM');
  } else {
    try {
      process.kill(-child.pid, 'SIGTERM');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }
  return waitForExit(child, 15_000);
}

async function waitForCondition(
  check: () => Promise<boolean>,
  timeoutMs = 20_000,
  intervalMs = 150
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for worker condition`);
}

function spawnWorkerChild(dbUrl: string, restoreMode: boolean) {
  const tsxLoaderUrl = pathToFileURL(
    path.resolve(process.cwd(), 'node_modules/tsx/dist/loader.mjs')
  ).href;
  const workerEntry = path.resolve(process.cwd(), 'src/worker/index.ts');
  const childEnv: Record<string, string | undefined> = { ...process.env };
  delete childEnv.VITEST;
  delete childEnv.VITEST_POOL_ID;
  delete childEnv.VITEST_WORKER_ID;

  const fallbackDevUrl = 'postgresql://postgres:postgres@127.0.0.1:5432/lawoffice_dev_placeholder';
  const operationalUrl =
    process.env.DATABASE_URL && process.env.DATABASE_URL !== dbUrl
      ? process.env.DATABASE_URL
      : fallbackDevUrl;

  const child = spawn(process.execPath, ['--import', tsxLoaderUrl, workerEntry], {
    cwd: process.cwd(),
    detached: process.platform !== 'win32',
    windowsHide: true,
    env: {
      ...childEnv,
      NODE_ENV: 'test',
      DATABASE_URL: operationalUrl,
      TEST_DATABASE_URL: dbUrl,
      BETTER_AUTH_URL: process.env.BETTER_AUTH_URL || 'http://127.0.0.1:3000',
      BETTER_AUTH_SECRET:
        process.env.BETTER_AUTH_SECRET ||
        'synthetic_worker_test_secret_32_bytes_minimum_length_required',
      WORKER_POLL_INTERVAL_MS: '1000',
      RESTORE_MODE: restoreMode ? 'true' : 'false',
      REMINDER_DISPATCH_DISABLED: 'false',
    } as NodeJS.ProcessEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString('utf8');
  });

  return {
    child,
    getOutput: () => ({ stdout, stderr }),
  };
}

describe('T10 Worker Process Smoke Verification (PG)', () => {
  it('starts src/worker/index.ts against dedicated test DB, writes heartbeat, respects RESTORE_MODE=true, and terminates cleanly on SIGTERM', async () => {
    const db = await createDedicatedTestDatabase();
    const spawnedChildren: ChildProcess[] = [];

    try {
      runPrismaMigrateDeploy(db.url);

      // 1. Normal mode: worker starts, writes heartbeat (restore_mode = false), and handles SIGTERM
      const normalRun = spawnWorkerChild(db.url, false);
      spawnedChildren.push(normalRun.child);
      expect(normalRun.child.pid).toBeDefined();

      await waitForCondition(async () => {
        if (normalRun.child.exitCode !== null || normalRun.child.signalCode !== null) {
          const out = normalRun.getOutput();
          throw new Error(
            `Worker exited prematurely (code=${normalRun.child.exitCode}, signal=${normalRun.child.signalCode}):\nSTDOUT: ${out.stdout}\nSTDERR: ${out.stderr}`
          );
        }
        const res = await db.pool.query<{
          worker_id: string;
          restore_mode: boolean;
          last_success_at: Date | null;
        }>(
          `SELECT "worker_id", "restore_mode", "last_success_at"
           FROM "worker_heartbeat"
           WHERE "id" = 'reminder-worker'`
        );
        return res.rows.length === 1 && res.rows[0]!.last_success_at !== null;
      });

      const normalHeartbeat = await db.pool.query<{
        worker_id: string;
        restore_mode: boolean;
        last_success_at: Date | null;
      }>(
        `SELECT "worker_id", "restore_mode", "last_success_at"
         FROM "worker_heartbeat"
         WHERE "id" = 'reminder-worker'`
      );
      expect(normalHeartbeat.rows).toHaveLength(1);
      expect(normalHeartbeat.rows[0]!.restore_mode).toBe(false);
      // Direct `node --import tsx/dist/loader.mjs` spawns the worker process directly, so match pattern across platforms
      expect(normalHeartbeat.rows[0]!.worker_id).toMatch(/^worker-\d+-[\da-f]{6,}$/);

      const normalExit = await stopOwnedWorkerGracefully(normalRun.child);
      if (process.platform === 'win32') {
        expect(normalExit.code === 0 || normalExit.signal === 'SIGTERM').toBe(true);
      } else {
        expect(normalExit.code).toBe(0);
        expect(normalExit.signal).toBeNull();
      }
      await killOwnedWorker(normalRun.child);

      // 2. RESTORE_MODE=true: worker writes restore_mode = true heartbeat and does not claim/dispatch pending job
      const dueJobId = crypto.randomUUID();
      await db.pool.query(
        `INSERT INTO "job_run" ("id", "job_type", "source_type", "source_id", "scheduled_at", "available_at", "status", "deduplication_key", "payload", "updated_at")
         VALUES ($1, 'REMINDER_DELIVERY', 'Task', $2, NOW() - interval '5 minutes', NOW() - interval '5 minutes', 'PENDING', $3, '{"taskId":"restore-smoke"}'::jsonb, NOW())`,
        [dueJobId, crypto.randomUUID(), `restore-smoke-${dueJobId}`]
      );
      await db.pool.query(`DELETE FROM "worker_heartbeat" WHERE "id" = 'reminder-worker'`);

      const restoreRun = spawnWorkerChild(db.url, true);
      spawnedChildren.push(restoreRun.child);
      expect(restoreRun.child.pid).toBeDefined();

      await waitForCondition(async () => {
        if (restoreRun.child.exitCode !== null || restoreRun.child.signalCode !== null) {
          const out = restoreRun.getOutput();
          throw new Error(
            `Restore-mode worker exited prematurely (code=${restoreRun.child.exitCode}, signal=${restoreRun.child.signalCode}):\nSTDOUT: ${out.stdout}\nSTDERR: ${out.stderr}`
          );
        }
        const res = await db.pool.query<{ restore_mode: boolean }>(
          `SELECT "restore_mode" FROM "worker_heartbeat" WHERE "id" = 'reminder-worker'`
        );
        return res.rows.length === 1 && res.rows[0]!.restore_mode === true;
      });

      const jobAfterRestore = await db.pool.query<{ status: string; attempt_count: number }>(
        `SELECT "status"::text AS status, "attempt_count" FROM "job_run" WHERE "id" = $1`,
        [dueJobId]
      );
      expect(jobAfterRestore.rows[0]).toEqual({ status: 'PENDING', attempt_count: 0 });
      const deliveryCount = await db.pool.query<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM "reminder_delivery"`
      );
      expect(deliveryCount.rows[0]!.count).toBe(0);

      const restoreExit = await stopOwnedWorkerGracefully(restoreRun.child);
      if (process.platform === 'win32') {
        expect(restoreExit.code === 0 || restoreExit.signal === 'SIGTERM').toBe(true);
      } else {
        expect(restoreExit.code).toBe(0);
        expect(restoreExit.signal).toBeNull();
      }
      await killOwnedWorker(restoreRun.child);
    } finally {
      for (const child of spawnedChildren) {
        await killOwnedWorker(child).catch(() => {});
      }
      await db.drop().catch((err) => {
        console.warn('[worker-process.test] Failed to drop dedicated test database:', err);
      });
    }
  }, 60_000);
});
