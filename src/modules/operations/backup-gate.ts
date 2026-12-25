import { Prisma, type PrismaClient } from '@prisma/client';
import { getPrismaClient } from '@/lib/auth';
import { isWorkerDispatchDisabled } from '@/lib/env';

export const BACKUP_WRITE_GATE_ID = 'backup-write-gate';
export const BACKUP_GATE_LOCK_NS = 919001;
export const BACKUP_GATE_LOCK_KEY = 1;
export const DEFAULT_WRITE_GATE_TTL_MS = 10 * 60_000;
export const DEFAULT_GATE_LOCK_WAIT_MS = 1_500;
export const DEFAULT_ACQUIRE_LOCK_WAIT_MS = 5_000;
export const DEFAULT_DRAIN_TIMEOUT_MS = 30_000;
export const DEFAULT_DRAIN_POLL_INTERVAL_MS = 100;

function boundLockWaitMs(value: number | undefined, fallback: number): number {
  const raw = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  return Math.min(10_000, Math.max(100, Math.floor(raw)));
}

function isLockTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as {
    code?: unknown;
    meta?: { code?: unknown };
    message?: unknown;
  };
  if (err.code === '55P03' || err.meta?.code === '55P03') return true;
  return typeof err.message === 'string' && /55P03|lock timeout/i.test(err.message);
}

export type GateQueryable = Pick<PrismaClient, 'systemMaintenanceGate'> &
  Partial<Pick<PrismaClient, '$queryRaw' | '$executeRaw'>>;

export class MaintenanceWriteBlockedError extends Error {
  readonly statusCode = 503;
  readonly code: string;
  readonly reasonCode: string | null;
  readonly ownerBackupId: string | null;
  readonly expiresAt: string | null;

  constructor(
    message = 'النظام في نافذة صيانة قصيرة لأخذ نسخة احتياطية متسقة؛ يرجى إعادة المحاولة بعد لحظات.',
    details?: {
      code?: string;
      reasonCode?: string | null;
      ownerBackupId?: string | null;
      expiresAt?: Date | string | null;
    }
  ) {
    super(message);
    this.name = 'MaintenanceWriteBlockedError';
    this.code = details?.code ?? 'BACKUP_MAINTENANCE_ACTIVE';
    this.reasonCode = details?.reasonCode ?? 'BACKUP_WINDOW';
    this.ownerBackupId = details?.ownerBackupId ?? null;
    this.expiresAt =
      details?.expiresAt instanceof Date
        ? details.expiresAt.toISOString()
        : (details?.expiresAt ?? null);
  }
}

export class DrainTimeoutError extends Error {
  readonly code = 'DRAIN_TIMEOUT';
  readonly elapsedMs: number;
  readonly activeWriteTransactions: number;
  readonly validatingUploads: number;
  readonly runningJobs: number;

  constructor(details: {
    elapsedMs: number;
    activeWriteTransactions: number;
    validatingUploads: number;
    runningJobs: number;
  }) {
    super(
      `انتهت مهلة انتظار انتهاء العمليات الجارية (${details.elapsedMs}ms): معاملات=${details.activeWriteTransactions}، رفع=${details.validatingUploads}، مهام=${details.runningJobs}.`
    );
    this.name = 'DrainTimeoutError';
    this.elapsedMs = details.elapsedMs;
    this.activeWriteTransactions = details.activeWriteTransactions;
    this.validatingUploads = details.validatingUploads;
    this.runningJobs = details.runningJobs;
  }
}

export interface BackupWriteGateStatus {
  active: boolean;
  rawActive: boolean;
  expired: boolean;
  reasonCode: string | null;
  ownerBackupId: string | null;
  lockedAt: string | null;
  expiresAt: string | null;
}

export interface AcquireGateResult {
  acquired: boolean;
  status: BackupWriteGateStatus;
}

export interface ReleaseGateResult {
  released: boolean;
}

export interface DrainInFlightResult {
  drainedAt: string;
  elapsedMs: number;
  polls: number;
  activeWriteTransactions: number;
  validatingUploads: number;
  runningJobs: number;
}

export function isRestoreModeActive(): boolean {
  return isWorkerDispatchDisabled({ RESTORE_MODE: process.env.RESTORE_MODE });
}

export function isMaintenanceWriteBlockedError(
  error: unknown
): error is MaintenanceWriteBlockedError {
  return (
    error instanceof MaintenanceWriteBlockedError ||
    (error instanceof Error &&
      error.name === 'MaintenanceWriteBlockedError' &&
      ((error as { code?: unknown }).code === 'BACKUP_MAINTENANCE_ACTIVE' ||
        (error as { code?: unknown }).code === 'RESTORE_MODE_ACTIVE'))
  );
}

function getDb(prismaOverride?: PrismaClient): PrismaClient {
  return prismaOverride ?? getPrismaClient();
}

function mapGateRow(
  row: {
    active: boolean;
    reasonCode: string | null;
    ownerBackupId: string | null;
    lockedAt: Date | null;
    expiresAt: Date | null;
  } | null,
  now: Date
): BackupWriteGateStatus {
  if (!row) {
    return {
      active: false,
      rawActive: false,
      expired: false,
      reasonCode: null,
      ownerBackupId: null,
      lockedAt: null,
      expiresAt: null,
    };
  }
  const expired = Boolean(row.active && row.expiresAt && row.expiresAt.getTime() <= now.getTime());
  return {
    active: row.active && !expired,
    rawActive: row.active,
    expired,
    reasonCode: row.reasonCode,
    ownerBackupId: row.ownerBackupId,
    lockedAt: row.lockedAt ? row.lockedAt.toISOString() : null,
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
  };
}

export async function getBackupWriteGateStatus(options?: {
  prisma?: PrismaClient;
  now?: Date;
}): Promise<BackupWriteGateStatus> {
  const db = getDb(options?.prisma);
  const now = options?.now ?? new Date();
  const row = await db.systemMaintenanceGate.findUnique({
    where: { id: BACKUP_WRITE_GATE_ID },
    select: {
      active: true,
      reasonCode: true,
      ownerBackupId: true,
      lockedAt: true,
      expiresAt: true,
    },
  });
  return mapGateRow(row, now);
}

export async function isBackupWriteGateActive(
  prismaOverride?: PrismaClient,
  now?: Date
): Promise<boolean> {
  const status = await getBackupWriteGateStatus({ prisma: prismaOverride, now });
  return status.active;
}

async function readGateStatusInTx(
  tx: GateQueryable,
  nowOverride?: Date,
  options?: { lockWaitMs?: number }
): Promise<BackupWriteGateStatus> {
  if (typeof tx.$queryRaw === 'function' && typeof tx.$executeRaw === 'function') {
    const lockWaitMs = boundLockWaitMs(options?.lockWaitMs, DEFAULT_GATE_LOCK_WAIT_MS);
    try {
      await tx.$executeRaw`
        DO $$
        DECLARE
          prev_timeout text := current_setting('lock_timeout');
        BEGIN
          PERFORM set_config('lock_timeout', '${Prisma.raw(String(lockWaitMs))}ms', true);
          PERFORM pg_advisory_xact_lock_shared(${Prisma.raw(String(BACKUP_GATE_LOCK_NS))}, ${Prisma.raw(String(BACKUP_GATE_LOCK_KEY))});
          PERFORM set_config('lock_timeout', prev_timeout, true);
        END
        $$;
      `;
    } catch (error) {
      if (isLockTimeoutError(error)) {
        throw new MaintenanceWriteBlockedError(undefined, {
          code: 'BACKUP_MAINTENANCE_ACTIVE',
          reasonCode: 'BACKUP_WINDOW',
        });
      }
      throw error;
    }
    const rows = await tx.$queryRaw<
      Array<{
        active: boolean;
        reason_code: string | null;
        owner_backup_id: string | null;
        locked_at: Date | null;
        expires_at: Date | null;
        db_now: Date;
      }>
    >`
      SELECT
        "active",
        "reason_code",
        "owner_backup_id",
        "locked_at",
        "expires_at",
        clock_timestamp() AS "db_now"
      FROM "system_maintenance_gate"
      WHERE "id" = ${BACKUP_WRITE_GATE_ID}
    `;
    if (rows.length === 0) {
      return mapGateRow(null, nowOverride ?? new Date());
    }
    const row = rows[0]!;
    const compareNow = nowOverride ?? (row.db_now instanceof Date ? row.db_now : new Date(row.db_now));
    return mapGateRow(
      {
        active: row.active,
        reasonCode: row.reason_code,
        ownerBackupId: row.owner_backup_id,
        lockedAt: row.locked_at,
        expiresAt: row.expires_at,
      },
      compareNow
    );
  }

  return getBackupWriteGateStatus({
    prisma: tx as PrismaClient,
    now: nowOverride,
  });
}

export async function isBackupWriteGateActiveInTx(
  tx: GateQueryable,
  options?: { now?: Date; lockWaitMs?: number }
): Promise<boolean> {
  const status = await readGateStatusInTx(tx, options?.now, { lockWaitMs: options?.lockWaitMs });
  return status.active;
}

export async function assertWritesAllowedInTx(
  tx: GateQueryable,
  options?: { now?: Date; blockInRestoreMode?: boolean; lockWaitMs?: number }
): Promise<void> {
  if (options?.blockInRestoreMode && isRestoreModeActive()) {
    throw new MaintenanceWriteBlockedError(
      'العملية موقوفة مؤقتاً أثناء تفعيل وضع الاستعادة (RESTORE_MODE).',
      { code: 'RESTORE_MODE_ACTIVE', reasonCode: 'RESTORE_MODE' }
    );
  }
  const status = await readGateStatusInTx(tx, options?.now, { lockWaitMs: options?.lockWaitMs });
  if (status.active) {
    throw new MaintenanceWriteBlockedError(undefined, {
      code: 'BACKUP_MAINTENANCE_ACTIVE',
      reasonCode: status.reasonCode ?? 'BACKUP_WINDOW',
      ownerBackupId: status.ownerBackupId,
      expiresAt: status.expiresAt,
    });
  }
}

export async function assertWritesAllowed(
  prismaOverride?: PrismaClient,
  options?: { now?: Date; blockInRestoreMode?: boolean }
): Promise<void> {
  if (options?.blockInRestoreMode && isRestoreModeActive()) {
    throw new MaintenanceWriteBlockedError(
      'العملية موقوفة مؤقتاً أثناء تفعيل وضع الاستعادة (RESTORE_MODE).',
      { code: 'RESTORE_MODE_ACTIVE', reasonCode: 'RESTORE_MODE' }
    );
  }
  const status = await getBackupWriteGateStatus({
    prisma: prismaOverride,
    now: options?.now,
  });
  if (status.active) {
    throw new MaintenanceWriteBlockedError(undefined, {
      code: 'BACKUP_MAINTENANCE_ACTIVE',
      reasonCode: status.reasonCode ?? 'BACKUP_WINDOW',
      ownerBackupId: status.ownerBackupId,
      expiresAt: status.expiresAt,
    });
  }
}

export async function acquireBackupWriteGate(params: {
  prisma?: PrismaClient;
  ownerBackupId: string;
  ownerToken: string;
  reasonCode?: string;
  ttlMs?: number;
  now?: Date;
  lockWaitMs?: number;
}): Promise<AcquireGateResult> {
  const ownerBackupId = params.ownerBackupId.trim();
  const ownerToken = params.ownerToken.trim();
  if (!ownerBackupId || !ownerToken) {
    throw new Error('INVALID_GATE_OWNER: ownerBackupId and ownerToken are required');
  }
  const db = getDb(params.prisma);
  const ttlMs = Math.max(1, params.ttlMs ?? DEFAULT_WRITE_GATE_TTL_MS);
  const hasExplicitNow = params.now !== undefined;
  const nowExpr = hasExplicitNow ? Prisma.sql`${params.now!}` : Prisma.sql`clock_timestamp()`;
  const expiresExpr = hasExplicitNow
    ? Prisma.sql`${new Date(params.now!.getTime() + ttlMs)}`
    : Prisma.sql`clock_timestamp() + (${ttlMs}::double precision * interval '1 millisecond')`;
  const lockWaitMs = boundLockWaitMs(params.lockWaitMs, DEFAULT_ACQUIRE_LOCK_WAIT_MS);
  const reasonCode = (params.reasonCode ?? 'BACKUP_WINDOW').trim().slice(0, 64) || 'BACKUP_WINDOW';

  const executeAcquire = async (tx: GateQueryable): Promise<AcquireGateResult> => {
    if (typeof tx.$queryRaw !== 'function' || typeof tx.$executeRaw !== 'function') {
      throw new Error('BACKUP_GATE_REQUIRES_RAW_QUERY');
    }
    await tx.$executeRaw`
      DO $$
      DECLARE
        prev_timeout text := current_setting('lock_timeout');
      BEGIN
        PERFORM set_config('lock_timeout', '${Prisma.raw(String(lockWaitMs))}ms', true);
        PERFORM pg_advisory_xact_lock(${Prisma.raw(String(BACKUP_GATE_LOCK_NS))}, ${Prisma.raw(String(BACKUP_GATE_LOCK_KEY))});
        PERFORM set_config('lock_timeout', prev_timeout, true);
      END
      $$;
    `;
    const rows = await tx.$queryRaw<
      Array<{
        active: boolean;
        reason_code: string | null;
        owner_backup_id: string | null;
        owner_token: string | null;
        locked_at: Date | null;
        expires_at: Date | null;
        db_now: Date;
      }>
    >`
      INSERT INTO "system_maintenance_gate" (
        "id", "active", "reason_code", "owner_backup_id", "owner_token", "locked_at", "expires_at", "updated_at"
      )
      VALUES (
        ${BACKUP_WRITE_GATE_ID},
        true,
        ${reasonCode},
        ${ownerBackupId},
        ${ownerToken},
        ${nowExpr},
        ${expiresExpr},
        ${nowExpr}
      )
      ON CONFLICT ("id") DO UPDATE SET
        "active" = true,
        "reason_code" = EXCLUDED."reason_code",
        "owner_backup_id" = EXCLUDED."owner_backup_id",
        "owner_token" = EXCLUDED."owner_token",
        "locked_at" = EXCLUDED."locked_at",
        "expires_at" = EXCLUDED."expires_at",
        "updated_at" = EXCLUDED."updated_at"
      WHERE
        "system_maintenance_gate"."active" = false
        OR ("system_maintenance_gate"."expires_at" IS NOT NULL AND "system_maintenance_gate"."expires_at" <= ${nowExpr})
        OR (
          "system_maintenance_gate"."owner_backup_id" = ${ownerBackupId}
          AND "system_maintenance_gate"."owner_token" = ${ownerToken}
        )
      RETURNING
        "active",
        "reason_code",
        "owner_backup_id",
        "owner_token",
        "locked_at",
        "expires_at",
        clock_timestamp() AS "db_now"
    `;

    if (rows.length === 1) {
      const row = rows[0]!;
      const compareNow = hasExplicitNow
        ? params.now!
        : (row.db_now instanceof Date ? row.db_now : new Date(row.db_now));
      return {
        acquired: true,
        status: mapGateRow(
          {
            active: row.active,
            reasonCode: row.reason_code,
            ownerBackupId: row.owner_backup_id,
            lockedAt: row.locked_at,
            expiresAt: row.expires_at,
          },
          compareNow
        ),
      };
    }

    const current = await getBackupWriteGateStatus({ prisma: tx as PrismaClient, now: params.now });
    return {
      acquired: false,
      status: current,
    };
  };

  if (typeof db.$transaction === 'function') {
    return db.$transaction((tx) => executeAcquire(tx));
  }
  return executeAcquire(db);
}

export async function renewBackupWriteGate(params: {
  prisma?: PrismaClient;
  ownerBackupId: string;
  ownerToken: string;
  ttlMs?: number;
  now?: Date;
}): Promise<boolean> {
  const db = getDb(params.prisma);
  const ttlMs = Math.max(5_000, params.ttlMs ?? DEFAULT_WRITE_GATE_TTL_MS);
  const hasExplicitNow = params.now !== undefined;
  const nowExpr = hasExplicitNow ? Prisma.sql`${params.now!}` : Prisma.sql`clock_timestamp()`;
  const expiresExpr = hasExplicitNow
    ? Prisma.sql`${new Date(params.now!.getTime() + ttlMs)}`
    : Prisma.sql`clock_timestamp() + (${ttlMs}::double precision * interval '1 millisecond')`;

  const updated = await db.$queryRaw<Array<{ id: string }>>`
    UPDATE "system_maintenance_gate"
    SET "expires_at" = ${expiresExpr}, "updated_at" = ${nowExpr}
    WHERE "id" = ${BACKUP_WRITE_GATE_ID}
      AND "active" = true
      AND "owner_backup_id" = ${params.ownerBackupId}
      AND "owner_token" = ${params.ownerToken}
      AND "expires_at" IS NOT NULL
      AND "expires_at" > ${nowExpr}
    RETURNING "id"
  `;
  return updated.length === 1;
}

export async function releaseBackupWriteGate(params: {
  prisma?: PrismaClient;
  ownerBackupId: string;
  ownerToken: string;
  now?: Date;
  requireUnexpired?: boolean;
}): Promise<ReleaseGateResult> {
  const db = getDb(params.prisma);
  const nowExpr = params.now !== undefined ? Prisma.sql`${params.now}` : Prisma.sql`clock_timestamp()`;
  const unexpiredClause = params.requireUnexpired
    ? Prisma.sql`AND "expires_at" IS NOT NULL AND "expires_at" > clock_timestamp()`
    : Prisma.empty;

  const updated = await db.$queryRaw<Array<{ id: string }>>`
    UPDATE "system_maintenance_gate"
    SET
      "active" = false,
      "reason_code" = NULL,
      "owner_backup_id" = NULL,
      "owner_token" = NULL,
      "locked_at" = NULL,
      "expires_at" = NULL,
      "updated_at" = ${nowExpr}
    WHERE "id" = ${BACKUP_WRITE_GATE_ID}
      AND "owner_backup_id" = ${params.ownerBackupId}
      AND "owner_token" = ${params.ownerToken}
      ${unexpiredClause}
    RETURNING "id"
  `;

  return { released: updated.length === 1 };
}

export async function drainInFlightTransactions(params?: {
  prisma?: PrismaClient;
  drainTimeoutMs?: number;
  pollIntervalMs?: number;
  excludePid?: number;
}): Promise<DrainInFlightResult> {
  const db = getDb(params?.prisma);
  const drainTimeoutMs = Math.max(100, params?.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS);
  const pollIntervalMs = Math.max(25, params?.pollIntervalMs ?? DEFAULT_DRAIN_POLL_INTERVAL_MS);
  const excludePid = typeof params?.excludePid === 'number' ? params.excludePid : -1;

  const startMs = Date.now();
  let polls = 0;
  let lastWriteTxCount = 0;
  let lastValidatingUploads = 0;
  let lastRunningJobs = 0;

  while (true) {
    polls += 1;
    const now = new Date();
    const [txRows, validatingUploads, runningJobs] = await Promise.all([
      db.$queryRaw<Array<{ cnt: bigint | number }>>`
        SELECT COUNT(*)::bigint AS cnt
        FROM pg_stat_activity
        WHERE datname = current_database()
          AND pid <> pg_backend_pid()
          AND pid <> ${excludePid}
          AND backend_xid IS NOT NULL
          AND state <> 'idle'
      `,
      db.uploadAttempt.count({
        where: { status: 'VALIDATING' },
      }),
      db.jobRun.count({
        where: {
          status: 'RUNNING',
          leaseUntil: { gt: now },
        },
      }),
    ]);

    lastWriteTxCount = Number(txRows[0]?.cnt ?? 0);
    lastValidatingUploads = validatingUploads;
    lastRunningJobs = runningJobs;

    const elapsedMs = Date.now() - startMs;
    if (lastWriteTxCount === 0 && lastValidatingUploads === 0 && lastRunningJobs === 0) {
      return {
        drainedAt: now.toISOString(),
        elapsedMs,
        polls,
        activeWriteTransactions: 0,
        validatingUploads: 0,
        runningJobs: 0,
      };
    }

    if (elapsedMs >= drainTimeoutMs) {
      throw new DrainTimeoutError({
        elapsedMs,
        activeWriteTransactions: lastWriteTxCount,
        validatingUploads: lastValidatingUploads,
        runningJobs: lastRunningJobs,
      });
    }

    await new Promise((resolve) =>
      setTimeout(resolve, Math.min(pollIntervalMs, Math.max(10, drainTimeoutMs - elapsedMs)))
    );
  }
}
