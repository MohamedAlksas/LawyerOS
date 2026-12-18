import { Client, Pool, PoolClient } from 'pg';
import { getEnv, redactErrorMessage } from './env';

declare global {
  var __lawoffice_pg_pool: Pool | undefined;
  var __lawoffice_db_close_hooks: Set<() => void> | undefined;
}

let singletonPool: Pool | undefined;
const inFlightReadinessProbes = new Map<string, Promise<ReadinessCheckResult>>();
const READINESS_CACHE_TTL_MS = 2_000;
const readinessCache = new Map<string, { expiresAt: number; result: ReadinessCheckResult }>();

function getCloseHooks(): Set<() => void> {
  if (!globalThis.__lawoffice_db_close_hooks) {
    globalThis.__lawoffice_db_close_hooks = new Set<() => void>();
  }
  return globalThis.__lawoffice_db_close_hooks;
}

/**
 * Registers a listener invoked during closeDbPool() so consumers (e.g. auth) can clear cached state without circular imports.
 */
export function registerDbPoolCloseHook(fn: () => void): () => void {
  const hooks = getCloseHooks();
  hooks.add(fn);
  return () => {
    hooks.delete(fn);
  };
}

/**
 * Returns a singleton connection pool for PostgreSQL.
 * Reused across requests in production and development (using globalThis to avoid socket leaks across HMR cycles).
 */
export function getDbPool(): Pool {
  if (typeof window !== 'undefined') {
    throw new Error('Database connections cannot be created on the client.');
  }

  const cached = global.__lawoffice_pg_pool ?? singletonPool;
  if (cached) {
    return cached;
  }

  const env = getEnv();
  const pool = new Pool({
    connectionString: env.DATABASE_URL,
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
    statement_timeout: 30_000,
  });

  // Handle background pool errors cleanly without crashing process unhandled
  pool.on('error', (err) => {
    // Redact any possible credentials from pool-level errors
    console.error('[Database Pool Error]:', redactErrorMessage(err));
  });

  pool.on('connect', (client) => {
    client.on('error', () => {
      // Guard against unhandled EventEmitter crash on closing sockets (e.g. 57P01 during teardown/restart);
      // active idle errors remain handled by pool.on('error') and in-flight query errors reject callers.
    });
  });

  singletonPool = pool;
  global.__lawoffice_pg_pool = pool;

  return pool;
}

export interface ReadinessCheckResult {
  ok: boolean;
  latencyMs?: number;
  error?: string;
}

/**
 * Executes a minimal read-only connectivity probe (SELECT 1 AS probe)
 * against PostgreSQL with bounded timeout, connection eviction on failure,
 * and sanitized error handling.
 */
export async function checkDatabaseReadiness(
  timeoutMs = 3000,
  overridePool?: Pool
): Promise<ReadinessCheckResult> {
  let pool: Pool | undefined;
  let probeConnectionString: string | undefined;
  try {
    if (overridePool) {
      pool = overridePool;
    } else {
      probeConnectionString = getEnv().DATABASE_URL;
    }
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Database configuration error';
    return {
      ok: false,
      latencyMs: 0,
      error: message.includes('Missing required') || message.includes('Environment validation')
        ? 'Database configuration missing or invalid'
        : 'Database initialization failed',
    };
  }

  // Coalesce concurrent unpooled probes on the same target URL and cache briefly (outside tests)
  // so unauthenticated /api/health/ready bursts cannot exhaust PostgreSQL max_connections.
  if (!pool && probeConnectionString) {
    const useCache = process.env.NODE_ENV !== 'test';
    if (useCache) {
      const cached = readinessCache.get(probeConnectionString);
      if (cached && cached.expiresAt > Date.now()) {
        return cached.result;
      }
    }
    const existingProbe = inFlightReadinessProbes.get(probeConnectionString);
    if (existingProbe) {
      return existingProbe;
    }
    const probeRun = runDatabaseReadinessProbe(timeoutMs, undefined, probeConnectionString)
      .then((result) => {
        if (useCache) {
          readinessCache.set(probeConnectionString!, {
            expiresAt: Date.now() + READINESS_CACHE_TTL_MS,
            result,
          });
        }
        return result;
      })
      .finally(() => {
        if (inFlightReadinessProbes.get(probeConnectionString!) === probeRun) {
          inFlightReadinessProbes.delete(probeConnectionString!);
        }
      });
    inFlightReadinessProbes.set(probeConnectionString, probeRun);
    return probeRun;
  }

  return runDatabaseReadinessProbe(timeoutMs, pool, probeConnectionString);
}

async function runDatabaseReadinessProbe(
  timeoutMs: number,
  pool: Pool | undefined,
  probeConnectionString: string | undefined
): Promise<ReadinessCheckResult> {
  const start = Date.now();
  let client: PoolClient | undefined;
  let dedicatedClient: Client | undefined;
  let dedicatedEnded = false;
  let clientAcquired = false;
  let released = false;
  let timedOut = false;
  let timeoutTimer: NodeJS.Timeout | undefined;

  const closeDedicatedClient = (forceDestroySocket = false): Promise<void> => {
    if (!dedicatedClient) {
      return Promise.resolve();
    }
    if (forceDestroySocket) {
      try {
        const stream = (dedicatedClient as unknown as { connection?: { stream?: { destroy?: () => void } } }).connection?.stream;
        stream?.destroy?.();
      } catch {}
    }
    if (dedicatedEnded) {
      return Promise.resolve();
    }
    dedicatedEnded = true;
    return dedicatedClient.end().catch(() => {});
  };

  try {
    const probePromise = (async () => {
      if (pool) {
        // 1. Acquire client from overridePool
        client = await pool.connect();
        clientAcquired = true;

        if (timedOut) {
          if (!released) {
            released = true;
            try {
              client.release(true);
            } catch {}
          }
          return false;
        }

        const res = await client.query('SELECT 1 AS probe');
        return res.rows[0]?.probe === 1;
      }

      dedicatedClient = new Client({
        connectionString: probeConnectionString,
        connectionTimeoutMillis: timeoutMs,
        statement_timeout: timeoutMs,
        query_timeout: timeoutMs,
      });
      dedicatedClient.on('error', () => {
        // Prevent unhandled EventEmitter 'error' crashes during readiness probes
      });
      await dedicatedClient.connect();
      if (timedOut) {
        void closeDedicatedClient();
        return false;
      }
      const res = await dedicatedClient.query('SELECT 1 AS probe');
      return res.rows[0]?.probe === 1;
    })();
    // Prevent unhandled rejection if client.release(true) rejects the in-flight query after timeout
    probePromise.catch(() => {});

    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        reject(new Error('DATABASE_PROBE_TIMEOUT'));
      }, timeoutMs);
    });

    const isHealthy = await Promise.race([probePromise, timeoutPromise]);
    const latencyMs = Date.now() - start;

    return {
      ok: Boolean(isHealthy),
      latencyMs,
    };
  } catch (error: unknown) {
    timedOut = true;
    const latencyMs = Date.now() - start;
    let safeMessage = 'Database connection failed';

    // On probe error or timeout, evict the client if acquired so broken connections cannot poison pool
    if (clientAcquired && client && !released) {
      released = true;
      try {
        client.release(true); // destroy client and evict from pool
      } catch {}
    }
    if (error instanceof Error && error.message === 'DATABASE_PROBE_TIMEOUT') {
      void closeDedicatedClient(true);
    } else {
      await closeDedicatedClient();
    }

    if (error instanceof Error) {
      if (error.message === 'DATABASE_PROBE_TIMEOUT' || error.message.includes('Query read timeout')) {
        safeMessage = `Database probe timed out after ${timeoutMs}ms`;
      } else if (
        error.message.includes('ECONNREFUSED') ||
        error.message.includes('ENOTFOUND')
      ) {
        safeMessage = 'Database service unreachable (connection refused)';
      } else if (
        error.message.includes('password authentication failed') ||
        error.message.includes('authentication failed')
      ) {
        safeMessage = 'Database authentication failed';
      }
    }

    return {
      ok: false,
      latencyMs,
      error: safeMessage,
    };
  } finally {
    if (timeoutTimer) {
      clearTimeout(timeoutTimer);
    }
    // Clean return to pool for healthy connection
    if (clientAcquired && client && !released) {
      released = true;
      try {
        client.release();
      } catch {}
    }
    await closeDedicatedClient();
  }
}

/**
 * Closes the active database connection pool (for teardown in tests or graceful shutdown).
 */
export async function closeDbPool(): Promise<void> {
  readinessCache.clear();
  for (const hook of getCloseHooks()) {
    try {
      hook();
    } catch {}
  }

  const g = globalThis as { __lawoffice_prisma?: { $disconnect?: () => Promise<void> } };
  const prisma = g.__lawoffice_prisma;
  g.__lawoffice_prisma = undefined;

  const pool = global.__lawoffice_pg_pool ?? singletonPool;
  global.__lawoffice_pg_pool = undefined;
  singletonPool = undefined;

  if (prisma && typeof prisma.$disconnect === 'function') {
    await prisma.$disconnect().catch(() => {});
  }

  if (pool) {
    await pool.end();
  }
}
