#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { createCodedError } from './common.mjs';

export const DEFAULT_ESTIMATOR_INPUTS = Object.freeze({
  initialDbDumpBytes: 25_000_000,         // 25 MB decimal compressed pg_dump
  initialScannedPdfCount: 150,            // starter archive of scanned multipage PDFs
  avgPdfPages: 8,
  bytesPerScannedPage: 350_000,           // 350 KB/page average
  dailyDbDumpBytes: 25_000_000,
  dailyNewPdfCount: 5,
  dbDumpDedupRatio: 0.25,                 // ~25% net new bytes per daily compressed dump
  avgPackFileBytes: 16_000_000,           // restic ~16 MB pack target
  metadataOverheadRatio: 0.03,            // restic index/snapshot/manifest overhead
  retryOverheadFactor: 0.15,              // 15% retry / transient re-upload headroom
  days: 30,
  otherOciStorageBytes: 0,
  otherOciApiRequests: 0,
  otherOciEgressBytes: 0,
  ociStorageAllowanceBytes: 20_000_000_000,         // 20 decimal GB Always Free combined
  ociApiRequestsAllowancePerMonth: 50_000,          // 50,000 req/month Always Free
  ociEgressAllowanceBytesPerMonth: 10_000_000_000_000, // 10 decimal TB/month Always Free
  guardThresholdRatio: 0.80,                        // 80% warning/guard ceiling
  driveTotalBytes: 15_000_000_000,                  // 15 decimal GB personal shared quota
  driveOtherUsedBytes: 0,
  workerDailyRequestLimit: 100_000,
  workerMaxSubrequestsPerInvocation: 50,
  workerMaxCpuMsPerInvocation: 10,
  workerMaxMemoryBytes: 128 * 1024 * 1024,
  workerKvDailyWriteLimit: 1_000,
  workerMaxCronTriggersPerAccount: 5,
  workerChunkBytes: 4_000_000,                      // 4 MB chunked transfer ceiling
  homeUploadMbps: 5,
  homeDownloadMbps: 20,
  retentionDaily: 14,
  retentionWeekly: 8,
  retentionMonthly: 12,
  monthlyFullRestoreDrills: 1,
});

function assertNonNegativeFinite(val, name) {
  if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) {
    throw createCodedError('INVALID_ESTIMATOR_INPUT', `${name} must be a non-negative finite number`);
  }
  return val;
}

function assertPositiveFinite(val, name) {
  if (typeof val !== 'number' || !Number.isFinite(val) || val <= 0) {
    throw createCodedError('INVALID_ESTIMATOR_INPUT', `${name} must be a positive finite number`);
  }
  return val;
}

function bytesToDecimalGb(bytes) {
  return Number((bytes / 1_000_000_000).toFixed(4));
}

function bytesToDecimalMb(bytes) {
  return Number((bytes / 1_000_000).toFixed(2));
}

function bytesToDurationSeconds(bytes, mbps) {
  if (bytes <= 0) return 0;
  const bytesPerSec = (mbps * 1_000_000) / 8;
  return Number((bytes / bytesPerSec).toFixed(1));
}

function durationLabel(seconds) {
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  if (seconds < 3600) return `${(seconds / 60).toFixed(1)}m`;
  return `${(seconds / 3600).toFixed(2)}h`;
}

function utilizationInfo(used, allowance, guardRatio) {
  const ratio = allowance > 0 ? used / allowance : Infinity;
  const pct = Number((ratio * 100).toFixed(2));
  const guardCeiling = Math.floor(allowance * guardRatio);
  const status = used > allowance ? 'BLOCKED' : used > guardCeiling ? 'WARNING' : 'OK';
  return { used, allowance, guardCeiling, utilizationPct: pct, status };
}

export function estimateBackupReplicationUsage(overrides = {}) {
  const input = { ...DEFAULT_ESTIMATOR_INPUTS, ...overrides };

  assertNonNegativeFinite(input.initialDbDumpBytes, 'initialDbDumpBytes');
  assertNonNegativeFinite(input.initialScannedPdfCount, 'initialScannedPdfCount');
  assertNonNegativeFinite(input.avgPdfPages, 'avgPdfPages');
  assertNonNegativeFinite(input.bytesPerScannedPage, 'bytesPerScannedPage');
  assertNonNegativeFinite(input.dailyDbDumpBytes, 'dailyDbDumpBytes');
  assertNonNegativeFinite(input.dailyNewPdfCount, 'dailyNewPdfCount');
  assertNonNegativeFinite(input.dbDumpDedupRatio, 'dbDumpDedupRatio');
  assertPositiveFinite(input.avgPackFileBytes, 'avgPackFileBytes');
  assertNonNegativeFinite(input.metadataOverheadRatio, 'metadataOverheadRatio');
  assertNonNegativeFinite(input.retryOverheadFactor, 'retryOverheadFactor');
  assertPositiveFinite(input.days, 'days');
  assertNonNegativeFinite(input.otherOciStorageBytes, 'otherOciStorageBytes');
  assertNonNegativeFinite(input.otherOciApiRequests, 'otherOciApiRequests');
  assertNonNegativeFinite(input.otherOciEgressBytes, 'otherOciEgressBytes');
  assertPositiveFinite(input.ociStorageAllowanceBytes, 'ociStorageAllowanceBytes');
  assertPositiveFinite(input.ociApiRequestsAllowancePerMonth, 'ociApiRequestsAllowancePerMonth');
  assertPositiveFinite(input.ociEgressAllowanceBytesPerMonth, 'ociEgressAllowanceBytesPerMonth');
  assertPositiveFinite(input.guardThresholdRatio, 'guardThresholdRatio');
  assertPositiveFinite(input.driveTotalBytes, 'driveTotalBytes');
  assertNonNegativeFinite(input.driveOtherUsedBytes, 'driveOtherUsedBytes');
  assertPositiveFinite(input.workerChunkBytes, 'workerChunkBytes');
  assertPositiveFinite(input.homeUploadMbps, 'homeUploadMbps');
  assertPositiveFinite(input.homeDownloadMbps, 'homeDownloadMbps');
  assertNonNegativeFinite(input.monthlyFullRestoreDrills, 'monthlyFullRestoreDrills');

  const avgPdfBytes = input.avgPdfPages * input.bytesPerScannedPage;
  const initialDocsBytes = input.initialScannedPdfCount * avgPdfBytes;
  const initialRawBytes = input.initialDbDumpBytes + initialDocsBytes;
  const initialRepoBytes = Math.round(initialRawBytes * (1 + input.metadataOverheadRatio));
  const initialPackCount = Math.max(1, Math.ceil(initialRepoBytes / input.avgPackFileBytes));

  const dailyNewDocsBytes = input.dailyNewPdfCount * avgPdfBytes;
  const dailyIncrementalDbBytes = input.dailyDbDumpBytes * input.dbDumpDedupRatio;
  const dailyIncrementalRawBytes = dailyIncrementalDbBytes + dailyNewDocsBytes;
  const dailyIncrementalRepoBytes = Math.round(dailyIncrementalRawBytes * (1 + input.metadataOverheadRatio));
  const dailyNewPackCount = Math.max(1, Math.ceil(dailyIncrementalRepoBytes / input.avgPackFileBytes));

  const cumulativeGrowth30dBytes = Math.round(dailyIncrementalRepoBytes * input.days);
  const projectedRepoBytesAt30d = initialRepoBytes + cumulativeGrowth30dBytes;
  const projectedPackCountAt30d = Math.max(1, Math.ceil(projectedRepoBytesAt30d / input.avgPackFileBytes));
  const steadyStateDailyFullBytes = initialRepoBytes + Math.round(dailyIncrementalRepoBytes * (input.days / 2));

  // Retry-adjusted transfer volumes
  const seedUploadBytesWithRetry = Math.round(initialRepoBytes * (1 + input.retryOverheadFactor));
  const dailyUploadBytesWithRetry = Math.round(dailyIncrementalRepoBytes * (1 + input.retryOverheadFactor));
  const monthlyIncrementalUploadBytes = Math.round(dailyUploadBytesWithRetry * input.days);

  // OCI Object Storage Always Free (me-jeddah-1)
  const ociStorageUsedAt30d = projectedRepoBytesAt30d + input.otherOciStorageBytes;
  const ociStorage = utilizationInfo(ociStorageUsedAt30d, input.ociStorageAllowanceBytes, input.guardThresholdRatio);

  // Cached-inventory API calls:
  // - Publisher uploads only new packs + index + snapshot + key/config check + manifest + COMPLETE (~6 meta ops/day)
  // - Worker lists COMPLETE.json once/day + reads manifest + fetches ONLY new packs/meta (cached inventory skips existing packs)
  const publisherDailyApiCalls = dailyNewPackCount + 6;
  const workerDailyApiCallsCached = dailyNewPackCount + 5;
  const cachedMonthlyApiRaw =
    (initialPackCount + 6) + // initial seed PUTs
    (input.days * (publisherDailyApiCalls + workerDailyApiCallsCached));
  const monthlyDrillApiCalls = Math.round(input.monthlyFullRestoreDrills * (projectedPackCountAt30d + 10));
  const cachedMonthlyApiWithRetry = Math.round((cachedMonthlyApiRaw + monthlyDrillApiCalls) * (1 + input.retryOverheadFactor));
  const ociApiCached = utilizationInfo(
    cachedMonthlyApiWithRetry + input.otherOciApiRequests,
    input.ociApiRequestsAllowancePerMonth,
    input.guardThresholdRatio
  );

  // Naive HEAD-all-packs API calls (for comparison — why immutable generations + cached inventory matter)
  const naiveDailyHeadAllCalls = projectedPackCountAt30d * 2; // publisher + worker HEADing every existing pack
  const naiveMonthlyApiWithRetry = Math.round(
    (cachedMonthlyApiRaw + input.days * naiveDailyHeadAllCalls + monthlyDrillApiCalls) * (1 + input.retryOverheadFactor)
  );
  const ociApiNaive = utilizationInfo(
    naiveMonthlyApiWithRetry + input.otherOciApiRequests,
    input.ociApiRequestsAllowancePerMonth,
    input.guardThresholdRatio
  );

  // OCI Egress (Worker cloud-to-cloud copy + optional monthly full restore drill)
  const workerMonthlyCopyBytes = seedUploadBytesWithRetry + monthlyIncrementalUploadBytes;
  const drillMonthlyDownloadBytes = Math.round(input.monthlyFullRestoreDrills * projectedRepoBytesAt30d);
  const totalOciEgressBytes = workerMonthlyCopyBytes + drillMonthlyDownloadBytes + input.otherOciEgressBytes;
  const ociEgress = utilizationInfo(totalOciEgressBytes, input.ociEgressAllowanceBytesPerMonth, input.guardThresholdRatio);

  // Google Drive personal quota (15 GB shared — typically tighter than OCI's 20 GB!)
  const driveAvailableBytes = Math.max(0, input.driveTotalBytes - input.driveOtherUsedBytes);
  const ociAvailableBytes = Math.max(0, input.ociStorageAllowanceBytes - input.otherOciStorageBytes);
  const driveUsedAt30d = projectedRepoBytesAt30d + input.driveOtherUsedBytes;
  const driveQuota = utilizationInfo(driveUsedAt30d, input.driveTotalBytes, input.guardThresholdRatio);
  const driveIsTighterBottleneck =
    input.driveTotalBytes < input.ociStorageAllowanceBytes || driveAvailableBytes < ociAvailableBytes;

  // Cloudflare Workers Free feasibility model (cursor-paginated, chunked transfer)
  const seedChunks = Math.ceil(seedUploadBytesWithRetry / input.workerChunkBytes);
  const dailyChunks = Math.ceil(dailyUploadBytesWithRetry / input.workerChunkBytes);
  const maxSubrequestsPerChunkJob = 6; // e.g., 1 OCI Range GET + 1 Drive PUT chunk + 1-2 KV reads/writes + buffer
  const chunksPerInvocation = Math.max(
    1,
    Math.floor(input.workerMaxSubrequestsPerInvocation / maxSubrequestsPerChunkJob)
  );
  const seedInvocations = Math.ceil(seedChunks / chunksPerInvocation) + 2; // + listing/finalization
  const steadyDailyInvocations = Math.ceil(dailyChunks / chunksPerInvocation) + 2;
  const estimatedKvWritesSeed = seedChunks + 4;
  const estimatedKvWritesSteadyDaily = dailyChunks + 4;
  const cronTriggersUsed = 2; // 1 OCI->Drive copier + 1 optional health/alert check

  // Home WAN bandwidth & savings vs daily full check/restore
  const seedUploadSec = bytesToDurationSeconds(seedUploadBytesWithRetry, input.homeUploadMbps);
  const dailyIncrementalUploadSec = bytesToDurationSeconds(dailyUploadBytesWithRetry, input.homeUploadMbps);
  const naiveDailyFullUploadSec = bytesToDurationSeconds(steadyStateDailyFullBytes, input.homeUploadMbps);
  const naiveDailyReadDataBytes = steadyStateDailyFullBytes * 2; // daily full restic check --read-data + daily restore
  const naiveDailyReadDataSec = bytesToDurationSeconds(naiveDailyReadDataBytes, input.homeDownloadMbps);
  const monthlyDrillDownloadSec = bytesToDurationSeconds(projectedRepoBytesAt30d, input.homeDownloadMbps);

  const warnings = [];
  if (driveIsTighterBottleneck) {
    warnings.push(
      `Google Drive personal quota (${bytesToDecimalGb(input.driveTotalBytes)} GB total, ${bytesToDecimalGb(driveAvailableBytes)} GB available) is a tighter storage bottleneck than OCI Object Storage Always Free (${bytesToDecimalGb(input.ociStorageAllowanceBytes)} GB total, ${bytesToDecimalGb(ociAvailableBytes)} GB available).`
    );
  }
  if (ociStorage.status !== 'OK') {
    warnings.push(`OCI Object Storage 30-day projection is ${ociStorage.status} (${ociStorage.utilizationPct}% of ${bytesToDecimalGb(input.ociStorageAllowanceBytes)} GB).`);
  }
  if (driveQuota.status !== 'OK') {
    warnings.push(`Google Drive 30-day projection is ${driveQuota.status} (${driveQuota.utilizationPct}% of ${bytesToDecimalGb(input.driveTotalBytes)} GB).`);
  }
  if (ociApiCached.status !== 'OK') {
    warnings.push(`OCI API requests (cached inventory) is ${ociApiCached.status} (${ociApiCached.utilizationPct}% of ${input.ociApiRequestsAllowancePerMonth}/mo).`);
  }
  if (ociEgress.status !== 'OK') {
    warnings.push(`OCI egress is ${ociEgress.status} (${ociEgress.utilizationPct}% of ${bytesToDecimalGb(input.ociEgressAllowanceBytesPerMonth)} GB/mo).`);
  }
  if (estimatedKvWritesSeed > input.workerKvDailyWriteLimit) {
    warnings.push(
      `Initial seed KV writes (${estimatedKvWritesSeed}) exceed Cloudflare Workers KV Free daily write limit (${input.workerKvDailyWriteLimit}/day); batch/throttle seed cursor persistence or spread initial seed across multiple days.`
    );
  }
  warnings.push(
    'Cloudflare Workers Free enforces a 10 ms CPU budget per invocation; streaming SHA-256 verification and large pack copying must be benchmarked on real Workers runtime before enabling any live schedule.'
  );

  const withinAllLimits =
    ociStorage.status !== 'BLOCKED' &&
    driveQuota.status !== 'BLOCKED' &&
    ociApiCached.status !== 'BLOCKED' &&
    ociEgress.status !== 'BLOCKED' &&
    steadyDailyInvocations <= input.workerDailyRequestLimit &&
    estimatedKvWritesSteadyDaily <= input.workerKvDailyWriteLimit &&
    cronTriggersUsed <= input.workerMaxCronTriggersPerAccount;

  return {
    inputs: input,
    retentionPolicy: {
      daily: input.retentionDaily,
      weekly: input.retentionWeekly,
      monthly: input.retentionMonthly,
    },
    volumeModel: {
      avgPdfBytes,
      initialDocsBytes,
      initialRawBytes,
      initialRepoBytes,
      initialRepoGb: bytesToDecimalGb(initialRepoBytes),
      initialPackCount,
      dailyIncrementalRawBytes,
      dailyIncrementalRepoBytes,
      dailyIncrementalRepoMb: bytesToDecimalMb(dailyIncrementalRepoBytes),
      dailyNewPackCount,
      cumulativeGrowth30dBytes,
      projectedRepoBytesAt30d,
      projectedRepoGbAt30d: bytesToDecimalGb(projectedRepoBytesAt30d),
      projectedPackCountAt30d,
    },
    ociObjectStorage: {
      region: 'me-jeddah-1',
      tier: 'Always Free Standard (no PAYG upgrade)',
      storage: { ...ociStorage, usedGb: bytesToDecimalGb(ociStorage.used), allowanceGb: bytesToDecimalGb(ociStorage.allowance) },
      apiRequestsCachedInventory: ociApiCached,
      apiRequestsNaiveHeadAll: ociApiNaive,
      egress: { ...ociEgress, usedGb: bytesToDecimalGb(ociEgress.used), allowanceGb: bytesToDecimalGb(ociEgress.allowance) },
    },
    googleDrive: {
      driveIsTighterBottleneck,
      availableBytes: driveAvailableBytes,
      availableGb: bytesToDecimalGb(driveAvailableBytes),
      quota: { ...driveQuota, usedGb: bytesToDecimalGb(driveQuota.used), allowanceGb: bytesToDecimalGb(driveQuota.allowance) },
    },
    cloudflareWorkersFree: {
      chunkBytes: input.workerChunkBytes,
      maxSubrequestsPerInvocation: input.workerMaxSubrequestsPerInvocation,
      maxSubrequestsPerChunkJob,
      chunksPerInvocation,
      maxCpuMsPerInvocation: input.workerMaxCpuMsPerInvocation,
      maxMemoryBytes: input.workerMaxMemoryBytes,
      seedChunks,
      seedInvocations,
      dailyChunks,
      steadyDailyInvocations,
      dailyRequestLimit: input.workerDailyRequestLimit,
      kvWritesSeed: estimatedKvWritesSeed,
      kvWritesSteadyDaily: estimatedKvWritesSteadyDaily,
      kvDailyWriteLimit: input.workerKvDailyWriteLimit,
      cronTriggersUsed,
      cronTriggersLimit: input.workerMaxCronTriggersPerAccount,
      cpuFeasibilityNote: '10 ms CPU/invocation requires streaming pass-through without heavy in-Worker re-encryption or full-repo hashing.',
    },
    homeBandwidth: {
      homeUploadMbps: input.homeUploadMbps,
      homeDownloadMbps: input.homeDownloadMbps,
      seedUploadBytesWithRetry,
      seedUploadDurationSeconds: seedUploadSec,
      seedUploadDuration: durationLabel(seedUploadSec),
      dailyIncrementalUploadBytesWithRetry: dailyUploadBytesWithRetry,
      dailyIncrementalUploadDurationSeconds: dailyIncrementalUploadSec,
      dailyIncrementalUploadDuration: durationLabel(dailyIncrementalUploadSec),
      naiveDailyFullUploadBytes: steadyStateDailyFullBytes,
      naiveDailyFullUploadDuration: durationLabel(naiveDailyFullUploadSec),
      savingsVsNaiveDailyFullCheckAndRestoreBytes: naiveDailyReadDataBytes,
      savingsVsNaiveDailyFullCheckAndRestoreDuration: durationLabel(naiveDailyReadDataSec),
    },
    periodicFullRestoreDrill: {
      drillsPerMonth: input.monthlyFullRestoreDrills,
      ociEgressCostUsd: ociEgress.used <= input.ociEgressAllowanceBytesPerMonth ? 0 : null,
      ociEgressBytesPerDrill: projectedRepoBytesAt30d,
      ociApiRequestsPerDrill: projectedPackCountAt30d + 10,
      homeDownloadBytesPerDrill: projectedRepoBytesAt30d,
      estimatedDownloadDurationSeconds: monthlyDrillDownloadSec,
      estimatedDownloadDuration: durationLabel(monthlyDrillDownloadSec),
      computeNote: 'Runs on disposable local host/container (zero cloud VM cost).',
    },
    withinAllLimits,
    warnings,
  };
}

function parseEstimatorCliArgs(argv) {
  let json = false;
  const overrides = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--input' && i + 1 < argv.length) {
      const pair = argv[++i];
      const eq = pair.indexOf('=');
      if (eq <= 0) throw createCodedError('INVALID_ESTIMATOR_INPUT', `expected key=number for --input, got "${pair}"`);
      const k = pair.slice(0, eq).trim();
      const v = Number(pair.slice(eq + 1).trim());
      if (!Object.hasOwn(DEFAULT_ESTIMATOR_INPUTS, k) || !Number.isFinite(v)) {
        throw createCodedError('INVALID_ESTIMATOR_INPUT', `unknown or non-numeric input "${k}"`);
      }
      overrides[k] = v;
      continue;
    }
    throw createCodedError('INVALID_ESTIMATOR_INPUT', `unknown CLI argument "${arg}"`);
  }
  return { json, overrides };
}

function formatSummaryText(r) {
  return [
    'LawOffice OS T20 Pilot Backup Usage Estimate (OCI Always Free me-jeddah-1 + Worker + Drive)',
    `  Initial repo: ${r.volumeModel.initialRepoGb} GB (${r.volumeModel.initialPackCount} packs)`,
    `  Daily incremental: ${r.volumeModel.dailyIncrementalRepoMb} MB/day (${r.volumeModel.dailyNewPackCount} new pack/day)`,
    `  30-day repo size: ${r.volumeModel.projectedRepoGbAt30d} GB (${r.volumeModel.projectedPackCountAt30d} packs)`,
    `  OCI storage (20 GB): ${r.ociObjectStorage.storage.usedGb} GB (${r.ociObjectStorage.storage.utilizationPct}%, ${r.ociObjectStorage.storage.status})`,
    `  OCI API cached (50k/mo): ${r.ociObjectStorage.apiRequestsCachedInventory.used} (${r.ociObjectStorage.apiRequestsCachedInventory.utilizationPct}%, ${r.ociObjectStorage.apiRequestsCachedInventory.status})`,
    `  OCI API naive HEAD-all: ${r.ociObjectStorage.apiRequestsNaiveHeadAll.used} (${r.ociObjectStorage.apiRequestsNaiveHeadAll.utilizationPct}%, ${r.ociObjectStorage.apiRequestsNaiveHeadAll.status})`,
    `  OCI egress (10 TB/mo): ${r.ociObjectStorage.egress.usedGb} GB (${r.ociObjectStorage.egress.utilizationPct}%, ${r.ociObjectStorage.egress.status})`,
    `  Google Drive (15 GB): ${r.googleDrive.quota.usedGb} GB (${r.googleDrive.quota.utilizationPct}%, ${r.googleDrive.quota.status}) tighterBottleneck=${r.googleDrive.driveIsTighterBottleneck}`,
    `  Workers Free: seed=${r.cloudflareWorkersFree.seedInvocations} inv, steady=${r.cloudflareWorkersFree.steadyDailyInvocations} inv/day, kv=${r.cloudflareWorkersFree.kvWritesSteadyDaily}/day, cron=${r.cloudflareWorkersFree.cronTriggersUsed}/${r.cloudflareWorkersFree.cronTriggersLimit}`,
    `  Home WAN: seed upload=${r.homeBandwidth.seedUploadDuration}, daily incr=${r.homeBandwidth.dailyIncrementalUploadDuration}, drill download=${r.periodicFullRestoreDrill.estimatedDownloadDuration}`,
    `  Within all hard limits: ${r.withinAllLimits}`,
    ...r.warnings.map((w) => `  WARNING: ${w}`),
  ].join('\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  try {
    const { json, overrides } = parseEstimatorCliArgs(process.argv.slice(2));
    const report = estimateBackupReplicationUsage(overrides);
    process.stdout.write((json ? JSON.stringify(report, null, 2) : formatSummaryText(report)) + '\n');
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
