import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import * as exportDataModule from '@/modules/operations/export-data';
import * as exportStorageModule from '@/modules/operations/export-storage';
import { isRestoreModeEnvActive, isWorkerDispatchDisabled } from '@/lib/env';
import type { Actor } from '@/modules/identity/types';
import {
  isRestoreModeActive,
  MaintenanceWriteBlockedError,
} from '@/modules/operations/backup-gate';
import {
  cancelUploadAttempt,
  pinDocumentVersionsForBackup,
  rejectOversizedUpload,
  uploadAttemptBytes,
} from '@/modules/documents/document-service';
import type { DocumentStorageAdapter } from '@/modules/documents/document-storage';
import { DocumentValidationError } from '@/modules/documents/document-types';
import { runExportWorkerTick } from '@/modules/operations/export-service';
import {
  cleanupExpiredImportStaging,
  commitImport,
} from '@/modules/operations/import-service';
import { recordReportedRestoreDrill } from '@/modules/operations/restore-control-service';
import { POST as restoreDrillsPOST } from '@/app/api/operations/restore-drills/route';
import {
  markReminderRead,
  retryFailedReminderJob,
  updateReminderRule,
} from '@/modules/reminders/reminder-service';
import { reminderError } from '@/modules/reminders/reminder-errors';
import {
  createReferenceItem,
  updateOfficeSettings,
  updateReferenceItem,
} from '@/modules/settings/reference-service';
import {
  updateOfficeSettingsAction,
} from '@/modules/settings/reference-actions';
import * as authModule from '@/lib/auth';
import * as actionSecurityModule from '@/modules/identity/action-security';

const OWNER_ACTOR: Actor = {
  id: '00000000-0000-4000-8000-000000000001',
  name: 'مالك اختبار',
  email: 'owner@example.test',
  role: 'OWNER',
  sessionId: 'sess-1',
  twoFactorVerified: true,
};

const MAINTAINER_ACTOR: Actor = {
  id: '00000000-0000-4000-8000-000000000002',
  name: 'مشرف صيانة',
  email: 'maintainer@example.test',
  role: 'MAINTAINER',
  sessionId: 'sess-2',
  twoFactorVerified: true,
};

const ACTIVE_GATE_ROW = {
  active: true,
  reasonCode: 'BACKUP_WINDOW',
  ownerBackupId: 'bkp-test-active',
  lockedAt: new Date('2026-12-25T10:00:00.000Z'),
  expiresAt: new Date('2099-01-01T00:00:00.000Z'),
};

function makeMockStorage(): DocumentStorageAdapter {
  return {
    generateQuarantineKey: () => 'quarantine/new-key.pdf',
    generateReadyKey: () => 'ready/key.pdf',
    writeQuarantineStream: vi.fn(),
    readQuarantineBytes: vi.fn(),
    openQuarantineStream: vi.fn(),
    promoteQuarantineToReady: vi.fn(),
    deleteQuarantine: vi.fn().mockResolvedValue(true),
    deleteReadyIfExists: vi.fn().mockResolvedValue(false),
    openReadyStream: vi.fn(),
    statReady: vi.fn(),
    listQuarantineFiles: vi.fn().mockResolvedValue([]),
    listReadyFiles: vi.fn().mockResolvedValue([]),
  } as unknown as DocumentStorageAdapter;
}

describe('Security Audit Batch 2: Restore Mode & Backup Write Gates', () => {
  const originalRestoreMode = process.env.RESTORE_MODE;
  const originalShellRestoreMode = process.env.LAWOFFICE_SHELL_RESTORE_MODE;
  const originalReminderDisabled = process.env.REMINDER_DISPATCH_DISABLED;
  const originalDrillToken = process.env.OPS_DRILL_REPORT_TOKEN;

  beforeEach(() => {
    delete process.env.RESTORE_MODE;
    delete process.env.LAWOFFICE_SHELL_RESTORE_MODE;
    delete process.env.REMINDER_DISPATCH_DISABLED;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalRestoreMode === undefined) delete process.env.RESTORE_MODE;
    else process.env.RESTORE_MODE = originalRestoreMode;
    if (originalShellRestoreMode === undefined) delete process.env.LAWOFFICE_SHELL_RESTORE_MODE;
    else process.env.LAWOFFICE_SHELL_RESTORE_MODE = originalShellRestoreMode;
    if (originalReminderDisabled === undefined) delete process.env.REMINDER_DISPATCH_DISABLED;
    else process.env.REMINDER_DISPATCH_DISABLED = originalReminderDisabled;
    if (originalDrillToken === undefined) delete process.env.OPS_DRILL_REPORT_TOKEN;
    else process.env.OPS_DRILL_REPORT_TOKEN = originalDrillToken;
  });

  it('X-7d25813a33: honors LAWOFFICE_SHELL_RESTORE_MODE in backup-gate and document-service', async () => {
    expect(isRestoreModeEnvActive({})).toBe(false);
    expect(isRestoreModeEnvActive({ LAWOFFICE_SHELL_RESTORE_MODE: '__UNSET__' })).toBe(false);
    expect(isRestoreModeEnvActive({ LAWOFFICE_SHELL_RESTORE_MODE: 'true' })).toBe(true);
    expect(isWorkerDispatchDisabled({ LAWOFFICE_SHELL_RESTORE_MODE: 'true' })).toBe(true);

    process.env.LAWOFFICE_SHELL_RESTORE_MODE = 'true';
    expect(isRestoreModeActive()).toBe(true);
    await expect(
      pinDocumentVersionsForBackup({ backupId: 'bkp-1', actor: OWNER_ACTOR })
    ).rejects.toThrow(DocumentValidationError);

    process.env.LAWOFFICE_SHELL_RESTORE_MODE = '__UNSET__';
    expect(isRestoreModeActive()).toBe(false);
  });

  it('F-411d668fa4: blocks cancelUploadAttempt and rejectOversizedUpload when backup gate is active', async () => {
    const attemptId = '11111111-1111-4111-8111-111111111111';
    const updateMany = vi.fn();
    const update = vi.fn();
    const storage = makeMockStorage();
    const mockPrisma = {
      systemMaintenanceGate: { findUnique: vi.fn().mockResolvedValue(ACTIVE_GATE_ROW) },
      uploadAttempt: { findUnique: vi.fn(), updateMany, update },
      $transaction: vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(mockPrisma)),
    } as unknown as PrismaClient;

    await expect(
      cancelUploadAttempt(OWNER_ACTOR, attemptId, { prismaOverride: mockPrisma, storage })
    ).rejects.toBeInstanceOf(MaintenanceWriteBlockedError);
    await expect(
      rejectOversizedUpload(OWNER_ACTOR, attemptId, { prismaOverride: mockPrisma, storage })
    ).rejects.toBeInstanceOf(MaintenanceWriteBlockedError);

    expect(updateMany).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(storage.deleteQuarantine).not.toHaveBeenCalled();

    // Also verify mid-transaction gate activation (pre-check inactive, in-tx active)
    const existingAttempt = {
      id: attemptId,
      actorId: OWNER_ACTOR.id,
      status: 'UPLOADED',
      quarantineKey: 'quarantine/old-key.pdf',
      originalFilename: 'doc.pdf',
      declaredMime: 'application/pdf',
      expectedSizeBytes: 100,
      expiresAt: new Date('2099-01-01T00:00:00.000Z'),
      documentId: null,
    };
    let midTxLookups = 0;
    const midUpdateMany = vi.fn();
    const midStorage = makeMockStorage();
    const midPrisma = {
      systemMaintenanceGate: {
        findUnique: vi.fn(async () => (++midTxLookups % 2 === 1 ? null : ACTIVE_GATE_ROW)),
      },
      uploadAttempt: {
        findUnique: vi.fn().mockResolvedValue(existingAttempt),
        updateMany: midUpdateMany,
      },
      $queryRaw: vi.fn().mockResolvedValue([{ id: attemptId }]),
      $transaction: vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(midPrisma)),
    } as unknown as PrismaClient;

    await expect(
      cancelUploadAttempt(OWNER_ACTOR, attemptId, { prismaOverride: midPrisma, storage: midStorage })
    ).rejects.toBeInstanceOf(MaintenanceWriteBlockedError);
    await expect(
      rejectOversizedUpload(OWNER_ACTOR, attemptId, { prismaOverride: midPrisma, storage: midStorage })
    ).rejects.toBeInstanceOf(MaintenanceWriteBlockedError);
    expect(midUpdateMany).not.toHaveBeenCalled();
    expect(midStorage.deleteQuarantine).not.toHaveBeenCalled();
  });

  it('X-89211c0746: uploadAttemptBytes mismatch and stream-error paths respect backup gate activated mid-stream', async () => {
    const attemptId = '22222222-2222-4222-8222-222222222222';
    const now = new Date('2026-12-25T10:00:00.000Z');
    const existingAttempt = {
      id: attemptId,
      actorId: OWNER_ACTOR.id,
      status: 'INITIATED',
      quarantineKey: 'quarantine/old-key.pdf',
      originalFilename: 'doc.pdf',
      declaredMime: 'application/pdf',
      expectedSizeBytes: 100,
      expiresAt: new Date('2026-12-25T12:00:00.000Z'),
      documentId: null,
    };

    // Case 1: byte-count mismatch while gate becomes active mid-stream
    let gateLookups1 = 0;
    const updateMany1 = vi.fn();
    const storage1 = makeMockStorage();
    vi.mocked(storage1.writeQuarantineStream).mockResolvedValue({
      bytesWritten: 50,
      sha256: 'abc',
    } as never);
    const mockPrisma1 = {
      systemMaintenanceGate: {
        findUnique: vi.fn(async () => (++gateLookups1 === 1 ? null : ACTIVE_GATE_ROW)),
      },
      uploadAttempt: {
        findUnique: vi.fn().mockResolvedValue(existingAttempt),
        updateMany: updateMany1,
      },
      $transaction: vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(mockPrisma1)),
    } as unknown as PrismaClient;

    await expect(
      uploadAttemptBytes(OWNER_ACTOR, attemptId, Buffer.alloc(50), {
        prismaOverride: mockPrisma1,
        storage: storage1,
        now,
      })
    ).rejects.toBeInstanceOf(MaintenanceWriteBlockedError);
    expect(updateMany1).not.toHaveBeenCalled();
    expect(storage1.deleteQuarantine).toHaveBeenCalled();
    expect(storage1.deleteQuarantine).toHaveBeenCalledWith('quarantine/new-key.pdf');
    expect(storage1.deleteQuarantine).not.toHaveBeenCalledWith('quarantine/old-key.pdf');

    // Case 2: stream error while gate becomes active mid-stream
    let gateLookups2 = 0;
    const updateMany2 = vi.fn();
    const storage2 = makeMockStorage();
    vi.mocked(storage2.writeQuarantineStream).mockRejectedValue(
      new DocumentValidationError('oversize', undefined, 'PAYLOAD_TOO_LARGE')
    );
    const mockPrisma2 = {
      systemMaintenanceGate: {
        findUnique: vi.fn(async () => (++gateLookups2 === 1 ? null : ACTIVE_GATE_ROW)),
      },
      uploadAttempt: {
        findUnique: vi.fn().mockResolvedValue(existingAttempt),
        updateMany: updateMany2,
      },
      $transaction: vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(mockPrisma2)),
    } as unknown as PrismaClient;

    await expect(
      uploadAttemptBytes(OWNER_ACTOR, attemptId, Buffer.alloc(100), {
        prismaOverride: mockPrisma2,
        storage: storage2,
        now,
      })
    ).rejects.toBeInstanceOf(MaintenanceWriteBlockedError);
    expect(updateMany2).not.toHaveBeenCalled();
    expect(storage2.deleteQuarantine).toHaveBeenCalledTimes(1);
    expect(storage2.deleteQuarantine).toHaveBeenCalledWith('quarantine/new-key.pdf');
    expect(storage2.deleteQuarantine).not.toHaveBeenCalledWith('quarantine/old-key.pdf');
  });

  it('X-9990ae878f: export worker skips DB failure mutation when backup gate activates during processing', async () => {
    const now = new Date('2026-12-25T10:00:00.000Z');
    const claimedJob = {
      id: 'exp-1',
      reportType: 'CLIENT_STATEMENT',
      format: 'CSV',
      requestedById: OWNER_ACTOR.id,
      requestedSessionId: OWNER_ACTOR.sessionId,
      scope: {},
      jobRunId: 'job-1',
    };
    let gateActiveNow = false;
    const exportJobUpdateMany = vi.fn();
    const jobRunUpdateMany = vi.fn();
    const mockPrisma = {
      systemMaintenanceGate: {
        findUnique: vi.fn(async () => (gateActiveNow ? ACTIVE_GATE_ROW : null)),
      },
      $executeRaw: vi.fn().mockResolvedValue(1),
      $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
        const sql = strings.join(' ');
        if (sql.includes('system_maintenance_gate')) {
          return gateActiveNow
            ? [
                {
                  active: true,
                  reason_code: 'BACKUP_WINDOW',
                  owner_backup_id: 'bkp-test-active',
                  locked_at: ACTIVE_GATE_ROW.lockedAt,
                  expires_at: ACTIVE_GATE_ROW.expiresAt,
                  db_now: now,
                },
              ]
            : [];
        }
        if (sql.includes('COUNT(*)')) return [{ cnt: 0 }];
        if (sql.includes('FOR UPDATE OF ej')) return [];
        if (sql.includes("status\" = 'QUEUED'")) return [{ id: 'exp-1' }];
        return [];
      }),
      exportJob: {
        update: vi.fn().mockResolvedValue(claimedJob),
        updateMany: exportJobUpdateMany,
        findUnique: vi.fn().mockResolvedValue(null),
      },
      jobRun: {
        update: vi.fn().mockResolvedValue({}),
        updateMany: jobRunUpdateMany,
      },
      user: {
        findUnique: vi.fn().mockImplementation(async () => {
          gateActiveNow = true;
          return {
            id: OWNER_ACTOR.id,
            name: OWNER_ACTOR.name,
            email: OWNER_ACTOR.email,
            role: 'OWNER',
            credentialVersion: 1,
            twoFactorEnabled: true,
            twoFactors: [{ verified: true }],
          };
        }),
      },
      session: {
        findUnique: vi.fn().mockResolvedValue({
          id: OWNER_ACTOR.sessionId,
          userId: OWNER_ACTOR.id,
          expiresAt: new Date('2026-12-25T20:00:00.000Z'),
          createdAt: now,
          updatedAt: now,
          credentialVersion: 1,
        }),
      },
      $transaction: vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(mockPrisma)),
    } as unknown as PrismaClient;

    const res = await runExportWorkerTick({
      prisma: mockPrisma,
      now,
      maxJobs: 1,
      _faultInject: 'renderFailure',
    });
    expect(res.claimedCount).toBe(1);
    expect(exportJobUpdateMany).not.toHaveBeenCalled();
    expect(jobRunUpdateMany).not.toHaveBeenCalled();

    // Case 2: gate activates before artifact write -> artifact is never written and no failure DB mutation occurs
    gateActiveNow = false;
    vi.mocked(mockPrisma.user.findUnique).mockResolvedValue({
      id: OWNER_ACTOR.id,
      name: OWNER_ACTOR.name,
      email: OWNER_ACTOR.email,
      role: 'OWNER',
      credentialVersion: 1,
      twoFactorEnabled: true,
      twoFactors: [{ verified: true }],
    } as never);
    const writeArtifactSpy = vi.spyOn(exportStorageModule, 'writeExportArtifactAtomically');
    const deleteArtifactSpy = vi.spyOn(exportStorageModule, 'deleteExportArtifactIfExists');
    vi.spyOn(exportDataModule, 'buildAuthorizedReportData').mockImplementation(async () => {
      gateActiveNow = true;
      return { kind: 'CLIENT_STATEMENT', meta: { titleAr: 'كشف حساب' } } as never;
    });
    vi.spyOn(exportDataModule, 'buildCsvForReport').mockReturnValue(Buffer.from('col1\nval1\n'));
    const preWriteRes = await runExportWorkerTick({ prisma: mockPrisma, now, maxJobs: 1 });
    expect(preWriteRes.claimedCount).toBe(1);
    expect(writeArtifactSpy).not.toHaveBeenCalled();
    expect(exportJobUpdateMany).not.toHaveBeenCalled();
    expect(jobRunUpdateMany).not.toHaveBeenCalled();

    // Case 3: gate activates after artifact write (inside completion tx) -> artifact is preserved and DB untouched
    gateActiveNow = false;
    vi.spyOn(exportDataModule, 'buildAuthorizedReportData').mockResolvedValue({
      kind: 'CLIENT_STATEMENT',
      meta: { titleAr: 'كشف حساب' },
    } as never);
    writeArtifactSpy.mockImplementation(async () => {
      gateActiveNow = true;
      return {
        storageKey: 'exports/ready/exp-1.csv',
        sizeBytes: 10,
        sha256: 'deadbeef',
      } as never;
    });
    const postWriteRes = await runExportWorkerTick({ prisma: mockPrisma, now, maxJobs: 1 });
    expect(postWriteRes.claimedCount).toBe(1);
    expect(writeArtifactSpy).toHaveBeenCalledTimes(1);
    expect(deleteArtifactSpy).not.toHaveBeenCalled();
    expect(exportJobUpdateMany).not.toHaveBeenCalled();
    expect(jobRunUpdateMany).not.toHaveBeenCalled();

    // Case 4: normal completion enforces status='RUNNING' and leaseUntil > readyAt on jobRun.updateMany
    gateActiveNow = false;
    let completionJobRunWhere: Record<string, unknown> | null = null;
    const okPrisma = {
      ...mockPrisma,
      systemMaintenanceGate: { findUnique: vi.fn().mockResolvedValue(null) },
      user: {
        findUnique: vi.fn().mockResolvedValue({
          id: OWNER_ACTOR.id,
          name: OWNER_ACTOR.name,
          email: OWNER_ACTOR.email,
          role: 'OWNER',
          credentialVersion: 1,
          twoFactorEnabled: true,
          twoFactors: [{ verified: true }],
        }),
      },
      exportJob: {
        ...mockPrisma.exportJob,
        updateMany: vi.fn().mockResolvedValue({ count: 1 }),
      },
      jobRun: {
        ...mockPrisma.jobRun,
        updateMany: vi.fn(async (args: { where: Record<string, unknown> }) => {
          completionJobRunWhere = args.where;
          return { count: 1 };
        }),
      },
      auditEvent: { create: vi.fn().mockResolvedValue({}) },
      $transaction: vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(okPrisma)),
    } as unknown as PrismaClient;
    writeArtifactSpy.mockResolvedValue({
      storageKey: 'exports/ready/exp-1.csv',
      sizeBytes: 10,
      sha256: 'deadbeef',
    } as never);
    const okRes = await runExportWorkerTick({ prisma: okPrisma, now, maxJobs: 1 });
    expect(okRes.succeededCount).toBe(1);
    expect(completionJobRunWhere).toMatchObject({
      id: 'job-1',
      status: 'RUNNING',
      leaseUntil: { gt: now },
    });
  });

  it('F-ca85da66ca: commitImport and cleanupExpiredImportStaging respect active backup write gate', async () => {
    const batchId = '33333333-3333-4333-8333-333333333333';
    const updateMany = vi.fn();
    const mockPrisma = {
      systemMaintenanceGate: { findUnique: vi.fn().mockResolvedValue(ACTIVE_GATE_ROW) },
      importBatch: { findMany: vi.fn(), updateMany, update: vi.fn() },
      $transaction: vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(mockPrisma)),
    } as unknown as PrismaClient;

    await expect(
      commitImport(
        OWNER_ACTOR,
        {
          batchId,
          approvalMode: 'ALL_OR_NOTHING',
          idempotencyKey: 'idem-commit-1',
        },
        { prismaOverride: mockPrisma }
      )
    ).rejects.toBeInstanceOf(MaintenanceWriteBlockedError);
    expect(updateMany).not.toHaveBeenCalled();

    const cleanupRes = await cleanupExpiredImportStaging({ prismaOverride: mockPrisma });
    expect(cleanupRes).toEqual({
      expiredBatchesCount: 0,
      cleanedBatchesCount: 0,
      deletedFilesCount: 0,
      sweptTempCount: 0,
      restoreMode: false,
    });
    expect(mockPrisma.importBatch.findMany).not.toHaveBeenCalled();

    // Gate activating after initial check prevents stale temp file sweeping
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lawoffice-import-sweep-'));
    try {
      const importTmpDir = path.join(tmpRoot, 'imports', 'tmp');
      fs.mkdirSync(importTmpDir, { recursive: true });
      const stalePartFile = path.join(importTmpDir, 'abandoned-upload.part');
      fs.writeFileSync(stalePartFile, 'partial');
      const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
      fs.utimesSync(stalePartFile, oldTime, oldTime);

      let gateChecks = 0;
      const sweepPrisma = {
        systemMaintenanceGate: {
          findUnique: vi.fn(async () => (++gateChecks === 1 ? null : ACTIVE_GATE_ROW)),
        },
        importBatch: { findMany: vi.fn().mockResolvedValue([]) },
      } as unknown as PrismaClient;

      const sweepRes = await cleanupExpiredImportStaging({
        prismaOverride: sweepPrisma,
        storageRoot: tmpRoot,
      });
      expect(sweepRes.sweptTempCount).toBe(0);
      expect(fs.existsSync(stalePartFile)).toBe(true);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('X-7edf24db41: recordReportedRestoreDrill and POST /api/operations/restore-drills return 503 during backup gate', async () => {
    const createMock = vi.fn();
    const mockPrisma = {
      systemMaintenanceGate: { findUnique: vi.fn().mockResolvedValue(ACTIVE_GATE_ROW) },
      restoreVerificationRecord: { create: createMock },
      $transaction: vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(mockPrisma)),
    } as unknown as PrismaClient;

    const payload = {
      drillId: 'drill-2026-001',
      backupId: 'bkp-2026-001',
      status: 'FAILED',
      restoreStartedAt: '2026-12-25T10:00:00.000Z',
      manifestFileCount: 1,
      verifiedFileCount: 0,
      identitiesVerifiedCount: 0,
      oldSessionsRevoked: false,
      jobsBlockedVerified: false,
      appLoginVerified: false,
      recoveryCodeVerified: false,
      oldSessionRejectedVerified: false,
      pdfAndFinanceVerified: false,
      sourceEnvironment: 'DISPOSABLE_RESTORE_DRILL',
      errorCode: 'RESTORE_FAILED',
    };

    await expect(
      recordReportedRestoreDrill(MAINTAINER_ACTOR, payload, { prisma: mockPrisma })
    ).rejects.toBeInstanceOf(MaintenanceWriteBlockedError);
    expect(createMock).not.toHaveBeenCalled();

    process.env.OPS_DRILL_REPORT_TOKEN = 'x'.repeat(40);
    vi.spyOn(authModule, 'getPrismaClient').mockReturnValue(mockPrisma);

    const res = await restoreDrillsPOST(
      new Request('http://127.0.0.1:3000/api/operations/restore-drills', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${'x'.repeat(40)}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(payload),
      })
    );
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error.code).toBe('BACKUP_MAINTENANCE_ACTIVE');
  });

  it('X-bbcdf3e6fd: reminder mutations block during active backup gate and reminderError maps error code', async () => {
    const id = '44444444-4444-4444-8444-444444444444';
    const txSpy = vi.fn();
    const mockPrisma = {
      systemMaintenanceGate: { findUnique: vi.fn().mockResolvedValue(ACTIVE_GATE_ROW) },
      $transaction: txSpy,
    } as unknown as PrismaClient;
    vi.spyOn(authModule, 'getPrismaClient').mockReturnValue(mockPrisma);

    await expect(markReminderRead(OWNER_ACTOR, { deliveryId: id })).rejects.toBeInstanceOf(
      MaintenanceWriteBlockedError
    );
    await expect(
      retryFailedReminderJob(OWNER_ACTOR, { jobRunId: id, idempotencyKey: 'retry-1' })
    ).rejects.toBeInstanceOf(MaintenanceWriteBlockedError);
    await expect(
      updateReminderRule(OWNER_ACTOR, {
        ruleId: id,
        expectedVersion: 1,
        enabled: false,
        idempotencyKey: 'rule-1',
      })
    ).rejects.toBeInstanceOf(MaintenanceWriteBlockedError);
    expect(txSpy).not.toHaveBeenCalled();

    const mapped = reminderError(new MaintenanceWriteBlockedError());
    expect(mapped.success).toBe(false);
    if (!mapped.success) {
      expect(mapped.code).toBe('BACKUP_MAINTENANCE_ACTIVE');
    }
  });

  it('F-c93c50f324: settings and reference mutations block during active backup gate and action maps error code', async () => {
    const id = '55555555-5555-4555-8555-555555555555';
    const txSpy = vi.fn();
    const mockPrisma = {
      systemMaintenanceGate: { findUnique: vi.fn().mockResolvedValue(ACTIVE_GATE_ROW) },
      $transaction: txSpy,
    } as unknown as PrismaClient;
    vi.spyOn(authModule, 'getPrismaClient').mockReturnValue(mockPrisma);
    vi.spyOn(actionSecurityModule, 'verifyActionSecurity').mockResolvedValue(OWNER_ACTOR);

    await expect(
      updateOfficeSettings(
        OWNER_ACTOR,
        {
          expectedVersion: 1,
          officeName: 'مكتب اختبار',
          idempotencyKey: 'office-1',
        },
        { prisma: mockPrisma }
      )
    ).rejects.toBeInstanceOf(MaintenanceWriteBlockedError);
    await expect(
      createReferenceItem(OWNER_ACTOR, {
        type: 'COURT',
        name: 'محكمة اختبار',
        idempotencyKey: 'court-create-1',
      })
    ).rejects.toBeInstanceOf(MaintenanceWriteBlockedError);
    await expect(
      updateReferenceItem(OWNER_ACTOR, {
        type: 'COURT',
        id: id,
        expectedVersion: 1,
        name: 'محكمة اختبار معدلة',
        isActive: true,
        idempotencyKey: 'court-update-1',
      })
    ).rejects.toBeInstanceOf(MaintenanceWriteBlockedError);
    expect(txSpy).not.toHaveBeenCalled();

    const actionRes = await updateOfficeSettingsAction({
      expectedVersion: 1,
      officeName: 'مكتب اختبار',
      idempotencyKey: 'office-2',
    });
    expect(actionRes.success).toBe(false);
    if (!actionRes.success) {
      expect(actionRes.code).toBe('BACKUP_MAINTENANCE_ACTIVE');
    }
  });
});
