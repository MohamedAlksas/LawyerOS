import net from 'node:net';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '@prisma/client';
import { hashPassword, symmetricEncrypt } from 'better-auth/crypto';
import { base32 } from '@better-auth/utils/base32';
import { validateTestEnvironment } from './test-db';
import type { T04Owner } from './t04-auth';

export interface IsolatedNextServerHandle {
  port: number;
  baseUrl: string;
  pid: number;
  stop: () => Promise<void>;
}

export async function getFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Failed to resolve free loopback port')));
        return;
      }
      const { port } = address;
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

export function deployMigrationsToDatabase(databaseUrl: string): void {
  const isWin = process.platform === 'win32';
  const command = isWin ? 'npx.cmd' : 'npx';
  const result = spawnSync(command, ['prisma', 'migrate', 'deploy'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
      TEST_DATABASE_URL: databaseUrl,
    },
    encoding: 'utf8',
    windowsHide: true,
    shell: isWin,
  });

  if (result.status !== 0) {
    throw new Error(
      `prisma migrate deploy failed (exit=${result.status}): ${result.stdout ?? ''}\n${result.stderr ?? ''}`,
    );
  }
}

export function createIsolatedPrismaClient(pool: Pool): PrismaClient {
  const adapter = new PrismaPg(pool);
  return new PrismaClient({ adapter });
}

export async function seedOwnerInPool(pool: Pool, label: string): Promise<T04Owner> {
  const env = validateTestEnvironment();
  const suffix = randomUUID().slice(0, 12);
  const totpSecret = base32.encode(randomBytes(20)).replace(/=+$/, '');
  const owner: T04Owner = {
    id: randomUUID(),
    email: `r04a.owner.${label}.${suffix}@office.test`,
    password: `R04aAa9!${randomUUID().slice(0, 12)}`,
    name: `محامٍ معزول ${suffix}`,
    totpSecret,
    backupCodes: Array.from({ length: 5 }, (_, index) => `r04b${index}-${suffix.slice(0, 5)}`),
  };

  const hashedPassword = await hashPassword(owner.password);
  const encryptedSecret = await symmetricEncrypt({
    key: env.BETTER_AUTH_SECRET,
    data: 'base32:' + owner.totpSecret,
  });
  const encryptedBackupCodes = await symmetricEncrypt({
    key: env.BETTER_AUTH_SECRET,
    data: JSON.stringify(owner.backupCodes),
  });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    try {
      await client.query(
        'INSERT INTO "user" (id, name, email, "emailVerified", role, "twoFactorEnabled", "createdAt", "updatedAt") VALUES ($1, $2, $3, true, $4, true, NOW(), NOW())',
        [owner.id, owner.name, owner.email, 'OWNER'],
      );
      await client.query(
        'INSERT INTO "account" (id, "userId", "providerId", "accountId", password, "createdAt", "updatedAt") VALUES ($1, $2, $3, $4, $5, NOW(), NOW())',
        [randomUUID(), owner.id, 'credential', owner.id, hashedPassword],
      );
      await client.query(
        'INSERT INTO "twoFactor" (id, "userId", secret, "backupCodes", verified) VALUES ($1, $2, $3, $4, true)',
        [randomUUID(), owner.id, encryptedSecret, encryptedBackupCodes],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
  } finally {
    client.release();
  }

  return owner;
}

async function killProcessTree(pid: number, child: ChildProcess): Promise<void> {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      windowsHide: true,
      encoding: 'utf8',
    });
  } else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // already exited
      }
    }
  }
}

export async function startIsolatedNextServer(databaseUrl: string): Promise<IsolatedNextServerHandle> {
  const env = validateTestEnvironment({ TEST_DATABASE_URL: databaseUrl });
  const port = await getFreeLoopbackPort();
  const host = '127.0.0.1';
  const baseUrl = `http://${host}:${port}`;
  const isWin = process.platform === 'win32';
  const command = isWin ? 'npx.cmd' : 'npx';

  let outputTail = '';
  const child = spawn(command, ['next', 'start', '-H', host, '-p', String(port)], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      HOST: host,
      NODE_ENV: 'test',
      TEST_DATABASE_URL: databaseUrl,
      BETTER_AUTH_SECRET: env.BETTER_AUTH_SECRET,
      BETTER_AUTH_URL: baseUrl,
      PARTY_IDENTITY_ENCRYPTION_KEY:
        process.env.PARTY_IDENTITY_ENCRYPTION_KEY ||
        '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      PARTY_IDENTITY_KEY_ID: process.env.PARTY_IDENTITY_KEY_ID || 'k2026_01',
    },
    windowsHide: true,
    shell: isWin,
    detached: !isWin,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  if (!child.pid) {
    throw new Error('Failed to spawn isolated Next.js server (missing PID)');
  }
  const pid = child.pid;
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await killProcessTree(pid, child);
  };

  try {
    const appendOut = (chunk: Buffer) => {
      outputTail = (outputTail + chunk.toString('utf8')).slice(-4000);
    };
    child.stdout?.on('data', appendOut);
    child.stderr?.on('data', appendOut);

    let exitedEarly: string | null = null;
    child.once('exit', (code, signal) => {
      exitedEarly = `code=${code}, signal=${signal}`;
    });

    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      if (exitedEarly) {
        throw new Error(`Isolated Next.js server exited early (${exitedEarly}):\n${outputTail}`);
      }
      try {
        const res = await fetch(`${baseUrl}/login`, { redirect: 'manual' });
        if (res.status === 200) {
          return { port, baseUrl, pid, stop };
        }
      } catch {
        // retry until ready
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    throw new Error(`Timed out waiting for isolated Next.js server at ${baseUrl}/login:\n${outputTail}`);
  } catch (err) {
    await stop();
    throw err;
  }
}
