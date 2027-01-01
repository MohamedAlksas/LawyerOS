import crypto from 'node:crypto';
import { getPrismaClient } from '@/lib/auth';
import { closeDbPool } from '@/lib/db';
import { isWorkerDispatchDisabled, redactErrorMessage, validateStartupEnv } from '@/lib/env';
import { cleanupExpiredUploadAttempts, reconcileAndCleanupDocumentStorage } from '@/modules/documents/document-service';
import { sweepExpiredScannerStaging } from '@/modules/documents/scanner-storage';
import { isBackupWriteGateActive } from '@/modules/operations/backup-gate';
import { cleanupExpiredExports, runExportWorkerTick } from '@/modules/operations/export-service';
import { cleanupExpiredImportStaging } from '@/modules/operations/import-service';
import { classifyWorkerErrorCode } from '@/modules/operations/ops-health';
import { runReminderWorkerTick } from './reminder-worker';

const DEFAULT_POLL_INTERVAL_MS = 60_000;
const MAX_TIMEOUT_MS = 2_147_483_647;
const SHUTDOWN_TIMEOUT_MS = 15_000;
const DISCONNECT_TIMEOUT_MS = 5_000;

let activeShutdown: ((signal: string, exitCode?: number) => Promise<void>) | null = null;

process.on('unhandledRejection', (reason) => {
  process.stderr.write(
    `[ReminderWorker] unhandledRejection: ${redactErrorMessage(reason)}\n`
  );
  if (activeShutdown) {
    void activeShutdown('unhandledRejection', 1);
  } else {
    process.exitCode = 1;
  }
});

process.on('uncaughtException', (error) => {
  process.stderr.write(
    `[ReminderWorker] uncaughtException: ${redactErrorMessage(error)}\n`
  );
  if (activeShutdown) {
    void activeShutdown('uncaughtException', 1);
  } else {
    process.exit(1);
  }
});

async function withTimeout(
  promise: Promise<unknown>,
  timeoutMs: number,
  onTimeout: () => void,
  unref = true
): Promise<boolean> {
  let guardTimer: NodeJS.Timeout | undefined;
  let timedOut = false;
  try {
    await Promise.race([
      promise.catch(() => {}),
      new Promise<void>((resolve) => {
        guardTimer = setTimeout(() => {
          timedOut = true;
          onTimeout();
          resolve();
        }, timeoutMs);
        if (unref) guardTimer.unref();
      }),
    ]);
  } finally {
    if (guardTimer) clearTimeout(guardTimer);
  }
  return timedOut;
}

async function main() {
  const env = validateStartupEnv();
  const intervalMs = Math.min(
    Math.max(1_000, env.WORKER_POLL_INTERVAL_MS ?? DEFAULT_POLL_INTERVAL_MS),
    MAX_TIMEOUT_MS
  );
  const workerId = `worker-${process.pid}-${crypto.randomUUID().slice(0, 6)}`;
  const restoreMode = isWorkerDispatchDisabled();

  let stopping = false;
  let forcedExitCode = 0;
  let timer: NodeJS.Timeout | undefined;
  let activeTick: Promise<void> | null = null;

  process.stdout.write(
    `[ReminderWorker] starting workerId=${workerId} intervalMs=${intervalMs} restoreMode=${restoreMode}\n`
  );

  const scannerSweep = { db: getPrismaClient(), shouldStop: () => stopping };
  let lastScannerSweepAt = 0;
  let lastDocReconcileAt = 0;
  const DOC_RECONCILE_INTERVAL_MS = 60 * 60_000;

  const isGatePaused = async () => {
    try {
      return await isBackupWriteGateActive();
    } catch {
      return false;
    }
  };

  const executeTick = async () => {
    if (await isGatePaused()) {
      process.stdout.write(
        `[ReminderWorker] paused workerId=${workerId} reason=BACKUP_MAINTENANCE_ACTIVE\n`
      );
      return;
    }

    try {
      const result = await runReminderWorkerTick({
        workerId,
        shouldStop: () => stopping,
      });
      if (result.claimedCount > 0 || result.failedCount > 0 || result.restoreMode) {
        process.stdout.write(
          `[ReminderWorker] tick workerId=${workerId} restoreMode=${result.restoreMode} claimed=${result.claimedCount} delivered=${result.deliveredCount} cancelled=${result.cancelledCount} failed=${result.failedCount}\n`
        );
      }
    } catch (error) {
      const redacted = redactErrorMessage(error);
      const errorCode = classifyWorkerErrorCode(redacted);
      process.stderr.write(`[ReminderWorker] tick error: ${redacted}\n`);
      try {
        const now = new Date();
        const currentRestoreMode = isWorkerDispatchDisabled();
        await getPrismaClient().workerHeartbeat.upsert({
          where: { id: 'reminder-worker' },
          create: {
            id: 'reminder-worker',
            workerId,
            lastPollAt: now,
            lastErrorAt: now,
            lastError: errorCode,
            restoreMode: currentRestoreMode,
          },
          update: {
            workerId,
            lastPollAt: now,
            lastErrorAt: now,
            lastError: errorCode,
            restoreMode: currentRestoreMode,
          },
        });
      } catch {
        // Best-effort heartbeat error recording
      }
    }

    if (stopping || (await isGatePaused())) return;

    try {
      const exportResult = await runExportWorkerTick({
        workerId,
        shouldStop: () => stopping,
      });
      if (exportResult.claimedCount > 0 || exportResult.failedCount > 0) {
        process.stdout.write(
          `[ExportWorker] tick claimed=${exportResult.claimedCount} succeeded=${exportResult.succeededCount} failed=${exportResult.failedCount}\n`
        );
      }
    } catch (error) {
      process.stderr.write(`[ExportWorker] tick error: ${redactErrorMessage(error)}\n`);
    }

    if (stopping || (await isGatePaused())) return;

    try {
      const cleanupResult = await cleanupExpiredExports();
      if (cleanupResult.expiredCount > 0 || cleanupResult.deletedFilesCount > 0) {
        process.stdout.write(
          `[ExportCleanup] expired=${cleanupResult.expiredCount} deletedFiles=${cleanupResult.deletedFilesCount} sweptTemp=${cleanupResult.sweptTempCount}\n`
        );
      }
    } catch (error) {
      process.stderr.write(`[ExportCleanup] tick error: ${redactErrorMessage(error)}\n`);
    }

    if (stopping || (await isGatePaused())) return;

    try {
      const importCleanup = await cleanupExpiredImportStaging();
      if (
        importCleanup.expiredBatchesCount > 0 ||
        importCleanup.cleanedBatchesCount > 0 ||
        importCleanup.deletedFilesCount > 0 ||
        importCleanup.sweptTempCount > 0
      ) {
        process.stdout.write(
          `[ImportCleanup] expiredBatches=${importCleanup.expiredBatchesCount} cleanedBatches=${importCleanup.cleanedBatchesCount} deletedFiles=${importCleanup.deletedFilesCount} sweptTemp=${importCleanup.sweptTempCount}\n`
        );
      }
    } catch (error) {
      process.stderr.write(`[ImportCleanup] tick error: ${redactErrorMessage(error)}\n`);
    }

    if (stopping || (await isGatePaused())) return;

    try {
      const uploadCleanup = await cleanupExpiredUploadAttempts();
      if (uploadCleanup.expiredAttemptCount > 0 || uploadCleanup.deletedQuarantineCount > 0) {
        process.stdout.write(
          `[DocumentUploadCleanup] expired=${uploadCleanup.expiredAttemptCount} deletedQuarantine=${uploadCleanup.deletedQuarantineCount}\n`
        );
      }
    } catch (error) {
      process.stderr.write(`[DocumentUploadCleanup] tick error: ${redactErrorMessage(error)}\n`);
    }

    if (stopping || (await isGatePaused())) return;

    const nowMs = Date.now();
    if (!isWorkerDispatchDisabled() && nowMs - lastScannerSweepAt >= 10 * 60_000) {
      lastScannerSweepAt = nowMs;
      try {
        const result = await sweepExpiredScannerStaging({
          periodic: scannerSweep,
        });
        if (result.deletedJobCount > 0) {
          process.stdout.write(`[ScannerCleanup] expiredJobs=${result.deletedJobCount}\n`);
        }
        if (result.skipped) return;
      } catch {
        process.stderr.write('[ScannerCleanup] cleanup deferred\n');
      }
      if (stopping || (await isGatePaused())) return;
    }
    if (nowMs - lastDocReconcileAt >= DOC_RECONCILE_INTERVAL_MS) {
      lastDocReconcileAt = nowMs;
      try {
        await reconcileAndCleanupDocumentStorage();
      } catch (error) {
        process.stderr.write(`[DocumentReconcile] tick error: ${redactErrorMessage(error)}\n`);
      }
    }
  };

  const scheduleNext = () => {
    if (stopping) return;
    timer = setTimeout(() => {
      activeTick = executeTick().finally(() => {
        activeTick = null;
        scheduleNext();
      });
    }, intervalMs);
  };

  const shutdown = async (signal: string, exitCode = 0) => {
    if (exitCode !== 0) {
      forcedExitCode = exitCode;
    }
    if (stopping) {
      if (signal === 'uncaughtException') {
        process.exit(1);
      }
      return;
    }
    stopping = true;
    if (timer) clearTimeout(timer);
    process.stdout.write(`[ReminderWorker] shutting down (${signal})...\n`);

    let timedOut = false;
    if (activeTick) {
      const tickTimedOut = await withTimeout(activeTick, SHUTDOWN_TIMEOUT_MS, () => {
        process.stderr.write(
          `[ReminderWorker] shutdown timed out after ${SHUTDOWN_TIMEOUT_MS}ms waiting for active tick; forcing disconnect.\n`
        );
      }, false);
      if (tickTimedOut) timedOut = true;
    }

    const disconnectTimedOut = await withTimeout(
      closeDbPool(),
      DISCONNECT_TIMEOUT_MS,
      () => {
        process.stderr.write(
          `[ReminderWorker] database disconnect timed out after ${DISCONNECT_TIMEOUT_MS}ms; exiting.\n`
        );
      },
      false
    );
    if (disconnectTimedOut) timedOut = true;

    process.exit(timedOut || forcedExitCode !== 0 ? 1 : 0);
  };

  activeShutdown = shutdown;
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  activeTick = executeTick().finally(() => {
    activeTick = null;
    scheduleNext();
  });
}

main().catch((error) => {
  process.stderr.write(
    `[ReminderWorker] fatal startup error: ${redactErrorMessage(error)}\n`
  );
  process.exitCode = 1;
});