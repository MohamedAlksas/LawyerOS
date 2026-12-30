import { describe, expect, it } from 'vitest';
import { runT20ReplicationDrill as runT20ReplicationDrillRaw } from '../../ops/scripts/drill-t20-backup-replication.mjs';

interface VerifySummary {
  hearingsVerified: number;
  documentsVerified: number;
  identitiesDecrypted: number;
  oldSessionsRemaining: number;
  totalsPiastres: {
    feeCharge: string;
    feePayment: string;
    reimbursableExpense: string;
    advanceReceipt: string;
  };
}

interface T20DrillReport {
  ok: boolean;
  rpoSeconds: number;
  rtoSeconds: number;
  rpoTargetMet: boolean;
  rtoTargetMet: boolean;
  generations: {
    gen1: {
      id: string;
      lanBytes: number;
      ociUploadBytes: number;
      ociApiRequests: number;
      driveTicks: number;
      driveBytes: number;
      homeRelayWritesDuringWorker: number;
    };
    gen2: {
      id: string;
      lanSkipped: number;
      ociHeadVerified: number;
      ociSkippedImmutable: number;
      ociUploadBytes: number;
      ociApiRequests: number;
      driveSkipped: number;
      driveTicks: number;
      driveBytes: number;
    };
    gen3: {
      id: string;
      lanBytes: number;
      ociSkippedImmutable: number;
      ociUploadBytes: number;
      ociApiRequests: number;
      driveSkipped: number;
      driveTicks: number;
      driveBytes: number;
      maxSubrequestsPerTick: number;
    };
  };
  faults: {
    competingLeaseBlocked: boolean;
    offlineCatchupRecovered: boolean;
    budgetBlockedOci: boolean;
    quotaFaultStatus: string;
    authFaultStatus: string;
    driveFilesPreservedAfterFaults: boolean;
  };
  independentRestores: {
    sourceRepoDeletedBeforeRestore: boolean;
    ociBucketWipedBeforeDriveRestore: boolean;
    ociClosedBeforeDriveRestore: boolean;
    driveAdapterType: string;
    windowsLanGen1: VerifySummary;
    windowsLanGen3: VerifySummary;
    ociGen3: VerifySummary;
    googleDriveGen1: VerifySummary;
    googleDriveGen3: VerifySummary;
  };
  scheduledRunGen2: {
    ok: boolean;
    cairoScheduleSlot: string;
    previousGenerationId: string | null;
    verifiedReadData: boolean;
  };
  workerReplay: {
    status: string;
    replayNoop: boolean;
    driveCreateRequests: number;
    driveBytesUploaded: number;
    filesAdded: number;
  };
  workerOverlap: {
    blockedCount: number;
    statuses: string[];
  };
  driveDriftRepair: {
    repairedObjects: number;
    restoredFileCount: number;
    matchesBeforeCount: boolean;
  };
  ociWriterNoObjectRead: boolean;
  disabledOciPreflightRequests: number;
  securityChecks: {
    driveSecretLeakViolations: number;
    telegramAlertsCaptured: number;
    telegramLeaksChecked: boolean;
    inboundPortsOpened: number;
  };
}

const runT20ReplicationDrill = runT20ReplicationDrillRaw as unknown as (opts?: {
  adminDatabaseUrl?: string | null;
  withAppVerify?: boolean;
}) => Promise<T20DrillReport>;

describe('T20 encrypted backup replication integration drill (real PostgreSQL + restic)', () => {
  it(
    'replicates Gen1 -> Gen2 -> Gen3 across LAN, OCI, and Drive, survives faults, and independently restores after source delete & OCI wipe',
    async () => {
      const report = await runT20ReplicationDrill({
        adminDatabaseUrl: process.env.TEST_DATABASE_URL || null,
        withAppVerify: false,
      });

      expect(report.ok).toBe(true);
      expect(report.rpoTargetMet).toBe(true);
      expect(report.rtoTargetMet).toBe(true);

      // Zero home relay writes during Cloudflare Worker OCI -> Drive copy
      expect(report.generations.gen1.homeRelayWritesDuringWorker).toBe(0);
      expect(report.generations.gen3.maxSubrequestsPerTick).toBeLessThanOrEqual(48);

      // Gen 2 identical repeat skips immutable objects on LAN & Drive, and HEAD-verifies Gen 1's PUT-only receipts on OCI (R2-E) without re-uploading them
      expect(report.generations.gen2.lanSkipped).toBeGreaterThan(0);
      expect(report.generations.gen2.ociHeadVerified).toBeGreaterThan(0);
      expect(report.generations.gen2.ociSkippedImmutable).toBe(0);
      expect(report.generations.gen2.driveSkipped).toBeGreaterThan(0);

      // Gen 3 incremental delta skips prior immutable packs on OCI & Drive
      expect(report.generations.gen3.ociSkippedImmutable).toBeGreaterThan(0);
      expect(report.generations.gen3.driveSkipped).toBeGreaterThan(0);

      // Resilience & fault assertions
      expect(report.faults.competingLeaseBlocked).toBe(true);
      expect(report.faults.offlineCatchupRecovered).toBe(true);
      expect(report.faults.budgetBlockedOci).toBe(true);
      expect(report.faults.quotaFaultStatus).toBe('QUOTA_EXCEEDED');
      expect(report.faults.authFaultStatus).toBe('AUTH_REVOKED');
      expect(report.faults.driveFilesPreservedAfterFaults).toBe(true);

      // Destructive independence proof (source deleted + OCI closed before Drive HTTP adapter restore!)
      expect(report.independentRestores.sourceRepoDeletedBeforeRestore).toBe(true);
      expect(report.independentRestores.ociBucketWipedBeforeDriveRestore).toBe(true);
      expect(report.independentRestores.ociClosedBeforeDriveRestore).toBe(true);
      expect(report.independentRestores.driveAdapterType).toBe('http_production_adapter');

      // R1-02 scheduled chain, R1-05 idempotent replay, R1-06 zero-I/O preflight
      expect(report.scheduledRunGen2.ok).toBe(true);
      expect(report.scheduledRunGen2.verifiedReadData).toBe(true);
      expect(report.scheduledRunGen2.previousGenerationId).toBe(report.generations.gen1.id);
      expect(report.scheduledRunGen2.cairoScheduleSlot).toMatch(/#local_6h#slot-/);
      expect(report.workerReplay.status).toBe('COMPLETE');
      expect(report.workerReplay.replayNoop).toBe(true);
      expect(report.workerReplay.driveCreateRequests).toBe(0);
      expect(report.workerReplay.driveBytesUploaded).toBe(0);
      expect(report.workerReplay.filesAdded).toBe(0);
      expect(report.workerOverlap.blockedCount).toBe(1);
      expect(report.driveDriftRepair.repairedObjects).toBeGreaterThanOrEqual(1);
      expect(report.driveDriftRepair.matchesBeforeCount).toBe(true);
      expect(report.ociWriterNoObjectRead).toBe(true);
      expect(report.disabledOciPreflightRequests).toBe(0);

      // Older Gen 1 vs current Gen 3 verified across LAN, OCI, and Drive (post-OCI wipe!)
      for (const older of [report.independentRestores.windowsLanGen1, report.independentRestores.googleDriveGen1]) {
        expect(older.hearingsVerified).toBe(1);
        expect(older.documentsVerified).toBe(1);
        expect(older.identitiesDecrypted).toBe(2);
        expect(older.oldSessionsRemaining).toBe(0);
        expect(older.totalsPiastres).toEqual({
          feeCharge: '1500000',
          feePayment: '500000',
          reimbursableExpense: '120000',
          advanceReceipt: '300000',
        });
      }
      for (const latest of [
        report.independentRestores.windowsLanGen3,
        report.independentRestores.ociGen3,
        report.independentRestores.googleDriveGen3,
      ]) {
        expect(latest.hearingsVerified).toBe(2);
        expect(latest.documentsVerified).toBe(2);
        expect(latest.identitiesDecrypted).toBe(2);
        expect(latest.oldSessionsRemaining).toBe(0);
        expect(latest.totalsPiastres).toEqual({
          feeCharge: '1500000',
          feePayment: '750000',
          reimbursableExpense: '120000',
          advanceReceipt: '300000',
        });
      }

      // Security checks
      expect(report.securityChecks.driveSecretLeakViolations).toBe(0);
      expect(report.securityChecks.telegramAlertsCaptured).toBeGreaterThanOrEqual(2);
      expect(report.securityChecks.telegramLeaksChecked).toBe(true);
      expect(report.securityChecks.inboundPortsOpened).toBe(0);
    },
    240_000
  );
});
