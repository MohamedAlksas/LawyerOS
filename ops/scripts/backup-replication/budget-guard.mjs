#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createCodedError, parseStrictIsoTimestamp } from './common.mjs';

export const DEFAULT_BUDGET_CONFIG = Object.freeze({
  cloudReplicationEnabled: false,
  tenancyTier: 'UNVERIFIED',
  paygUpgraded: true,
  guardThresholdRatio: 0.80,
  ociStorageAllowanceBytes: 20_000_000_000,
  ociApiAllowancePerMonth: 50_000,
  ociEgressAllowanceBytesPerMonth: 10_000_000_000_000,
  ociStorageCeilingRatio: 0.80,
  ociApiCeilingRatio: 0.80,
  ociEgressCeilingRatio: 0.80,
  driveCeilingRatio: 0.80,
  driveReserveBytes: 2_000_000_000,
  retryMultiplier: 1.25,
  objectRoundingBytes: 1024 * 1024,
  minReservedApiRequests: 10,
  plannedDiscoveryApiRequests: 10,
  maxUsageAgeHours: 24,
});

const BUDGET_LEDGER_SCHEMA_VERSION = 1;

function isNonNegativeFinite(val) {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0;
}

function roundUpBytes(bytes, unit) {
  if (bytes <= 0) return 0;
  if (!unit || unit <= 1) return Math.ceil(bytes);
  return Math.ceil(bytes / unit) * unit;
}

function currentMonthKey(dateInput) {
  return parseStrictIsoTimestamp(dateInput, 'now').toISOString().slice(0, 7);
}

function createEmptyBudgetLedger(nowIso) {
  return {
    schemaVersion: BUDGET_LEDGER_SCHEMA_VERSION,
    updatedAtUtc: nowIso,
    reservations: [],
    actuals: [],
  };
}

export function readBudgetLedger(ledgerPath) {
  if (!ledgerPath) return createEmptyBudgetLedger(new Date().toISOString());
  const resolved = path.resolve(ledgerPath);
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch (err) {
    if (err && typeof err === 'object' && err.code === 'ENOENT') {
      return createEmptyBudgetLedger(new Date().toISOString());
    }
    throw createCodedError('BUDGET_LEDGER_UNREADABLE', `cannot stat budget ledger (${err?.code ?? 'ERR'})`, err);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw createCodedError('BUDGET_LEDGER_INVALID', 'budget ledger must be a regular non-symlink file');
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch (err) {
    throw createCodedError('BUDGET_LEDGER_INVALID', 'budget ledger contains invalid JSON', err);
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    parsed.schemaVersion !== BUDGET_LEDGER_SCHEMA_VERSION ||
    !Array.isArray(parsed.reservations) ||
    !Array.isArray(parsed.actuals)
  ) {
    throw createCodedError('BUDGET_LEDGER_INVALID', 'budget ledger has invalid schema');
  }
  return parsed;
}

function writeBudgetLedgerAtomic(ledgerPath, ledger) {
  const resolved = path.resolve(ledgerPath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.budget-ledger.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  const json = JSON.stringify(ledger, null, 2) + '\n';
  const fd = fs.openSync(tmpPath, 'w', 0o600);
  try {
    fs.writeFileSync(fd, json, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, resolved);
  return resolved;
}

function sumPendingReservations(ledger, monthKey, ignoreReservationId = null) {
  let pendingStorageBytes = 0;
  let pendingApiRequests = 0;
  let pendingEgressBytes = 0;
  let pendingDriveBytes = 0;
  for (const r of ledger.reservations ?? []) {
    if (!r || r.status !== 'PENDING') continue;
    if (ignoreReservationId && r.reservationId === ignoreReservationId) continue;
    pendingStorageBytes += isNonNegativeFinite(r.storageBytes) ? r.storageBytes : 0;
    pendingDriveBytes += isNonNegativeFinite(r.driveBytes) ? r.driveBytes : 0;
    if (!monthKey || !r.monthKey || r.monthKey === monthKey) {
      pendingApiRequests += isNonNegativeFinite(r.apiRequests) ? r.apiRequests : 0;
      pendingEgressBytes += isNonNegativeFinite(r.egressBytes) ? r.egressBytes : 0;
    }
  }
  return { pendingStorageBytes, pendingApiRequests, pendingEgressBytes, pendingDriveBytes };
}

export function updateBudgetReservation(ledgerPath, reservationId, patch = {}) {
  if (!ledgerPath || typeof ledgerPath !== 'string') {
    throw createCodedError('BUDGET_LEDGER_INVALID', 'ledgerPath is required');
  }
  if (!reservationId || typeof reservationId !== 'string') {
    throw createCodedError('BUDGET_LEDGER_INVALID', 'reservationId is required');
  }
  const nowIso = parseStrictIsoTimestamp(patch.updatedAtUtc ?? new Date().toISOString(), 'updatedAtUtc').toISOString();
  const ledger = readBudgetLedger(ledgerPath);
  const match = ledger.reservations.find((r) => r.reservationId === reservationId);
  if (!match) {
    throw createCodedError('BUDGET_RESERVATION_NOT_FOUND', `reservation "${reservationId}" not found`);
  }
  if (match.status !== 'PENDING') {
    throw createCodedError('BUDGET_RESERVATION_NOT_PENDING', `reservation "${reservationId}" is already ${match.status}`);
  }
  for (const field of ['storageBytes', 'apiRequests', 'egressBytes', 'driveBytes']) {
    if (Object.hasOwn(patch, field)) {
      const val = Number(patch[field]);
      if (!isNonNegativeFinite(val)) {
        throw createCodedError('BUDGET_USAGE_INVALID', `patch.${field} must be a non-negative finite number`);
      }
      match[field] = Math.ceil(val);
    }
  }
  if (patch.phase) match.phase = String(patch.phase);
  match.updatedAtUtc = nowIso;
  ledger.updatedAtUtc = nowIso;
  writeBudgetLedgerAtomic(ledgerPath, ledger);
  return { ...match };
}

export function reserveBudget(ledgerPath, reservation = {}) {
  if (!ledgerPath || typeof ledgerPath !== 'string') {
    throw createCodedError('BUDGET_LEDGER_INVALID', 'ledgerPath is required');
  }
  const nowIso = parseStrictIsoTimestamp(reservation.createdAtUtc ?? new Date().toISOString(), 'createdAtUtc').toISOString();
  const reservationId = reservation.reservationId
    ? String(reservation.reservationId)
    : `res-${nowIso.replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')}-${crypto.randomBytes(4).toString('hex')}`;

  const storageBytes = Number(reservation.storageBytes ?? 0);
  const apiRequests = Number(reservation.apiRequests ?? 0);
  const egressBytes = Number(reservation.egressBytes ?? 0);
  const driveBytes = Number(reservation.driveBytes ?? storageBytes);
  if (
    !isNonNegativeFinite(storageBytes) ||
    !isNonNegativeFinite(apiRequests) ||
    !isNonNegativeFinite(egressBytes) ||
    !isNonNegativeFinite(driveBytes)
  ) {
    throw createCodedError('BUDGET_USAGE_INVALID', 'reservation values must be non-negative finite numbers');
  }

  const ledger = readBudgetLedger(ledgerPath);
  if (ledger.reservations.some((r) => r.reservationId === reservationId)) {
    throw createCodedError('BUDGET_RESERVATION_DUPLICATE', `reservation "${reservationId}" already exists`);
  }

  const entry = {
    reservationId,
    operation: String(reservation.operation ?? 'oci_export'),
    generationId: reservation.generationId ? String(reservation.generationId) : null,
    monthKey: currentMonthKey(nowIso),
    status: 'PENDING',
    storageBytes: Math.ceil(storageBytes),
    apiRequests: Math.ceil(apiRequests),
    egressBytes: Math.ceil(egressBytes),
    driveBytes: Math.ceil(driveBytes),
    createdAtUtc: nowIso,
    settledAtUtc: null,
  };
  ledger.reservations.push(entry);
  ledger.updatedAtUtc = nowIso;
  writeBudgetLedgerAtomic(ledgerPath, ledger);
  return entry;
}

export function recordActualUsage(ledgerPath, entry = {}) {
  if (!ledgerPath || typeof ledgerPath !== 'string') {
    throw createCodedError('BUDGET_LEDGER_INVALID', 'ledgerPath is required');
  }
  const nowIso = parseStrictIsoTimestamp(entry.settledAtUtc ?? new Date().toISOString(), 'settledAtUtc').toISOString();
  const actualStorageBytes = Number(entry.actualStorageBytes ?? entry.uploadBytes ?? 0);
  const actualApiRequests = Number(entry.actualApiRequests ?? entry.apiRequests ?? 0);
  const actualEgressBytes = Number(entry.actualEgressBytes ?? entry.downloadBytes ?? 0);
  const actualDriveBytes = Number(entry.actualDriveBytes ?? 0);
  if (
    !isNonNegativeFinite(actualStorageBytes) ||
    !isNonNegativeFinite(actualApiRequests) ||
    !isNonNegativeFinite(actualEgressBytes) ||
    !isNonNegativeFinite(actualDriveBytes)
  ) {
    throw createCodedError('BUDGET_USAGE_INVALID', 'actual usage values must be non-negative finite numbers');
  }

  const ledger = readBudgetLedger(ledgerPath);
  if (entry.reservationId) {
    const match = ledger.reservations.find((r) => r.reservationId === entry.reservationId);
    if (match) {
      match.status = entry.outcome === 'FAILED' ? 'RELEASED' : 'SETTLED';
      match.settledAtUtc = nowIso;
    }
  }
  const record = {
    reservationId: entry.reservationId ?? null,
    operation: String(entry.operation ?? 'oci_export'),
    generationId: entry.generationId ? String(entry.generationId) : null,
    outcome: entry.outcome === 'FAILED' ? 'FAILED' : 'COMPLETED',
    monthKey: currentMonthKey(nowIso),
    actualStorageBytes: Math.ceil(actualStorageBytes),
    actualApiRequests: Math.ceil(actualApiRequests),
    actualEgressBytes: Math.ceil(actualEgressBytes),
    actualDriveBytes: Math.ceil(actualDriveBytes),
    ...(entry.breakdown && typeof entry.breakdown === 'object' ? { breakdown: { ...entry.breakdown } } : {}),
    recordedAtUtc: nowIso,
  };
  ledger.actuals.push(record);
  ledger.updatedAtUtc = nowIso;
  writeBudgetLedgerAtomic(ledgerPath, ledger);
  return record;
}

export function evaluateCloudPreflightGuard(params = {}) {
  const cfg = { ...DEFAULT_BUDGET_CONFIG, ...(params.config ?? {}) };
  const nowDate = parseStrictIsoTimestamp(params.now ?? new Date().toISOString(), 'now');
  const monthKey = currentMonthKey(nowDate);
  const warnings = [];
  const deny = (errorCode, reason) => ({
    allowed: false,
    status: 'BLOCKED',
    errorCode,
    reason,
    warnings,
  });

  if (params.cloudReplicationEnabled !== true && cfg.cloudReplicationEnabled !== true) {
    return deny(
      'CLOUD_REPLICATION_DISABLED',
      'Cloud replication is disabled by default. Explicit cloudReplicationEnabled=true is required.'
    );
  }
  const tenancyTier = params.tenancyTier ?? cfg.tenancyTier;
  if (tenancyTier !== 'ALWAYS_FREE_ONLY') {
    return deny(
      'OCI_TENANCY_STATUS_UNVERIFIED',
      `OCI tenancyTier must be explicitly verified as "ALWAYS_FREE_ONLY" (received "${String(tenancyTier)}").`
    );
  }
  const paygUpgraded = params.paygUpgraded ?? cfg.paygUpgraded;
  if (paygUpgraded !== false) {
    return deny(
      'OCI_PAYG_NOT_AUTHORIZED',
      'Pay-As-You-Go (PAYG) OCI tenancy is not authorized for the zero-cost pilot backup architecture.'
    );
  }

  const usage = params.usageSnapshot;
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) {
    return deny('BUDGET_USAGE_UNKNOWN', 'Observed cloud usage snapshot is missing; failing closed.');
  }
  let capturedAt;
  try {
    capturedAt = parseStrictIsoTimestamp(usage.capturedAtUtc, 'usageSnapshot.capturedAtUtc');
  } catch {
    return deny('BUDGET_USAGE_INVALID', 'usageSnapshot.capturedAtUtc is missing or invalid.');
  }
  const maxUsageAgeHours = Number(params.maxUsageAgeHours ?? cfg.maxUsageAgeHours);
  if (!Number.isFinite(maxUsageAgeHours) || maxUsageAgeHours <= 0) {
    return deny('BUDGET_USAGE_INVALID', 'maxUsageAgeHours must be a positive finite number.');
  }
  const ageMs = nowDate.getTime() - capturedAt.getTime();
  if (ageMs < -5 * 60 * 1000) {
    return deny('BUDGET_USAGE_STALE', 'usageSnapshot timestamp is abnormally in the future.');
  }
  if (ageMs > maxUsageAgeHours * 3_600_000) {
    return deny(
      'BUDGET_USAGE_STALE',
      `usageSnapshot is stale (${(ageMs / 3_600_000).toFixed(2)}h old > ${maxUsageAgeHours}h max).`
    );
  }

  const ociStorageUsedBytes = usage.ociStorageUsedBytes;
  const ociApiRequestsUsed = usage.ociApiRequestsUsed;
  const ociEgressBytesUsed = usage.ociEgressBytesUsed;
  const otherStorage = usage.otherOciWorkloadsStorageBytes ?? params.otherOciWorkloadsStorageBytes ?? 0;
  const otherApi = usage.otherOciWorkloadsApiRequests ?? params.otherOciWorkloadsApiRequests ?? 0;
  const otherEgress = usage.otherOciWorkloadsEgressBytes ?? params.otherOciWorkloadsEgressBytes ?? 0;
  if (
    !isNonNegativeFinite(ociStorageUsedBytes) ||
    !isNonNegativeFinite(ociApiRequestsUsed) ||
    !isNonNegativeFinite(ociEgressBytesUsed) ||
    !isNonNegativeFinite(otherStorage) ||
    !isNonNegativeFinite(otherApi) ||
    !isNonNegativeFinite(otherEgress)
  ) {
    return deny('BUDGET_USAGE_INVALID', 'OCI usage snapshot contains negative, NaN, or non-numeric fields.');
  }

  const checkDrive = params.checkDrive !== false;
  if (checkDrive) {
    if (usage.driveTotalBytes === undefined || usage.driveTotalBytes === null || usage.driveUsedBytes === undefined || usage.driveUsedBytes === null) {
      return deny('BUDGET_DRIVE_USAGE_UNKNOWN', 'Google Drive quota usage is unknown; failing closed.');
    }
    if (!isNonNegativeFinite(usage.driveTotalBytes) || usage.driveTotalBytes <= 0 || !isNonNegativeFinite(usage.driveUsedBytes)) {
      return deny('BUDGET_USAGE_INVALID', 'Google Drive quota fields are invalid.');
    }
  }

  let pending = { pendingStorageBytes: 0, pendingApiRequests: 0, pendingEgressBytes: 0, pendingDriveBytes: 0 };
  if (params.ledgerPath) {
    try {
      pending = sumPendingReservations(readBudgetLedger(params.ledgerPath), monthKey);
    } catch (err) {
      return deny(err?.code || 'BUDGET_LEDGER_INVALID', err instanceof Error ? err.message : String(err));
    }
  }

  const discoveryApi = Number(params.plannedDiscoveryApiRequests ?? cfg.plannedDiscoveryApiRequests);
  if (!isNonNegativeFinite(discoveryApi)) {
    return deny('BUDGET_USAGE_INVALID', 'plannedDiscoveryApiRequests must be a non-negative finite number.');
  }
  const retryMultiplier = Number(params.retryMultiplier ?? cfg.retryMultiplier);
  if (!Number.isFinite(retryMultiplier) || retryMultiplier < 1) {
    return deny('BUDGET_USAGE_INVALID', 'retryMultiplier must be >= 1.');
  }
  const reservedDiscoveryApiRequests = Math.ceil(Math.max(1, discoveryApi) * retryMultiplier);
  const apiCeiling = Math.floor(cfg.ociApiAllowancePerMonth * cfg.ociApiCeilingRatio);
  const projectedApiRequests = ociApiRequestsUsed + otherApi + pending.pendingApiRequests + reservedDiscoveryApiRequests;
  if (projectedApiRequests > apiCeiling) {
    return deny(
      'BUDGET_OCI_API_EXCEEDED',
      `Projected discovery OCI API requests (${projectedApiRequests}) exceed Always Free ceiling (${apiCeiling}).`
    );
  }
  const storageCeiling = Math.floor(cfg.ociStorageAllowanceBytes * cfg.ociStorageCeilingRatio);
  if (ociStorageUsedBytes + otherStorage + pending.pendingStorageBytes > storageCeiling) {
    return deny(
      'BUDGET_OCI_STORAGE_EXCEEDED',
      `Current OCI storage plus pending reservations exceeds Always Free ceiling (${storageCeiling} B).`
    );
  }
  const egressCeiling = Math.floor(cfg.ociEgressAllowanceBytesPerMonth * cfg.ociEgressCeilingRatio);
  if (ociEgressBytesUsed + otherEgress + pending.pendingEgressBytes > egressCeiling) {
    return deny(
      'BUDGET_OCI_EGRESS_EXCEEDED',
      `Current OCI egress plus pending reservations exceeds Always Free ceiling (${egressCeiling} B).`
    );
  }

  return {
    allowed: true,
    status: 'OK',
    errorCode: null,
    reason: 'Zero-I/O preflight passed; discovery allowance within OCI Always Free ceiling.',
    reservedDiscoveryApiRequests,
    pending,
    ceilings: { storageCeiling, apiCeiling, egressCeiling },
    warnings,
  };
}

export function evaluateCloudBudgetGuard(params = {}) {
  const cfg = { ...DEFAULT_BUDGET_CONFIG, ...(params.config ?? {}) };
  const nowDate = parseStrictIsoTimestamp(params.now ?? new Date().toISOString(), 'now');
  const monthKey = currentMonthKey(nowDate);
  const warnings = [];

  const deny = (errorCode, reason, extra = {}) => ({
    allowed: false,
    status: 'BLOCKED',
    errorCode,
    reason,
    warnings,
    ...extra,
  });

  if (params.cloudReplicationEnabled !== true && cfg.cloudReplicationEnabled !== true) {
    return deny(
      'CLOUD_REPLICATION_DISABLED',
      'Cloud replication is disabled by default. Explicit cloudReplicationEnabled=true is required.'
    );
  }

  const tenancyTier = params.tenancyTier ?? cfg.tenancyTier;
  if (tenancyTier !== 'ALWAYS_FREE_ONLY') {
    return deny(
      'OCI_TENANCY_STATUS_UNVERIFIED',
      `OCI tenancyTier must be explicitly verified as "ALWAYS_FREE_ONLY" (received "${String(tenancyTier)}").`
    );
  }
  const paygUpgraded = params.paygUpgraded ?? cfg.paygUpgraded;
  if (paygUpgraded !== false) {
    return deny(
      'OCI_PAYG_NOT_AUTHORIZED',
      'Pay-As-You-Go (PAYG) OCI tenancy is not authorized for the zero-cost pilot backup architecture.'
    );
  }

  const usage = params.usageSnapshot;
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) {
    return deny('BUDGET_USAGE_UNKNOWN', 'Observed cloud usage snapshot is missing; failing closed.');
  }

  let capturedAt;
  try {
    capturedAt = parseStrictIsoTimestamp(usage.capturedAtUtc, 'usageSnapshot.capturedAtUtc');
  } catch {
    return deny('BUDGET_USAGE_INVALID', 'usageSnapshot.capturedAtUtc is missing or invalid.');
  }

  const maxUsageAgeHours = Number(params.maxUsageAgeHours ?? cfg.maxUsageAgeHours);
  if (!Number.isFinite(maxUsageAgeHours) || maxUsageAgeHours <= 0) {
    return deny('BUDGET_USAGE_INVALID', 'maxUsageAgeHours must be a positive finite number.');
  }
  const ageMs = nowDate.getTime() - capturedAt.getTime();
  if (ageMs < -5 * 60 * 1000) {
    return deny('BUDGET_USAGE_STALE', 'usageSnapshot timestamp is abnormally in the future.');
  }
  if (ageMs > maxUsageAgeHours * 3_600_000) {
    return deny(
      'BUDGET_USAGE_STALE',
      `usageSnapshot is stale (${(ageMs / 3_600_000).toFixed(2)}h old > ${maxUsageAgeHours}h max).`
    );
  }

  const ociStorageUsedBytes = usage.ociStorageUsedBytes;
  const ociApiRequestsUsed = usage.ociApiRequestsUsed;
  const ociEgressBytesUsed = usage.ociEgressBytesUsed;
  const otherStorage = usage.otherOciWorkloadsStorageBytes ?? params.otherOciWorkloadsStorageBytes ?? 0;
  const otherApi = usage.otherOciWorkloadsApiRequests ?? params.otherOciWorkloadsApiRequests ?? 0;
  const otherEgress = usage.otherOciWorkloadsEgressBytes ?? params.otherOciWorkloadsEgressBytes ?? 0;

  if (
    !isNonNegativeFinite(ociStorageUsedBytes) ||
    !isNonNegativeFinite(ociApiRequestsUsed) ||
    !isNonNegativeFinite(ociEgressBytesUsed) ||
    !isNonNegativeFinite(otherStorage) ||
    !isNonNegativeFinite(otherApi) ||
    !isNonNegativeFinite(otherEgress)
  ) {
    return deny('BUDGET_USAGE_INVALID', 'OCI usage snapshot contains negative, NaN, or non-numeric fields.');
  }

  const plannedUploadBytes = Number(params.plannedUploadBytes ?? 0);
  const plannedApiRequests = Number(params.plannedApiRequests ?? cfg.minReservedApiRequests);
  const plannedEgressBytes = Number(params.plannedEgressBytes ?? 0);
  const plannedDriveBytes = Number(params.plannedDriveBytes ?? plannedUploadBytes);
  const retryMultiplier = Number(params.retryMultiplier ?? cfg.retryMultiplier);
  const objectRoundingBytes = Number(params.objectRoundingBytes ?? cfg.objectRoundingBytes);

  if (
    !isNonNegativeFinite(plannedUploadBytes) ||
    !isNonNegativeFinite(plannedApiRequests) ||
    !isNonNegativeFinite(plannedEgressBytes) ||
    !isNonNegativeFinite(plannedDriveBytes) ||
    !Number.isFinite(retryMultiplier) ||
    retryMultiplier < 1 ||
    !isNonNegativeFinite(objectRoundingBytes)
  ) {
    return deny('BUDGET_USAGE_INVALID', 'planned reservation inputs are invalid.');
  }

  let pending = { pendingStorageBytes: 0, pendingApiRequests: 0, pendingEgressBytes: 0, pendingDriveBytes: 0 };
  if (params.ledgerPath) {
    try {
      pending = sumPendingReservations(readBudgetLedger(params.ledgerPath), monthKey, params.ignoreReservationId ?? null);
    } catch (err) {
      return deny(err?.code || 'BUDGET_LEDGER_INVALID', err instanceof Error ? err.message : String(err));
    }
  }

  const alreadyUsedApiRequests = Number(params.alreadyUsedApiRequests ?? 0);
  if (!isNonNegativeFinite(alreadyUsedApiRequests)) {
    return deny('BUDGET_USAGE_INVALID', 'alreadyUsedApiRequests must be a non-negative finite number.');
  }
  const reservedStorageBytes = roundUpBytes(plannedUploadBytes, objectRoundingBytes);
  const reservedApiRequests = Math.ceil(Math.max(cfg.minReservedApiRequests, plannedApiRequests) * retryMultiplier);
  const reservedEgressBytes = roundUpBytes(plannedEgressBytes * retryMultiplier, objectRoundingBytes);
  const reservedDriveBytes = roundUpBytes(plannedDriveBytes, objectRoundingBytes);

  const storageCeiling = Math.floor(cfg.ociStorageAllowanceBytes * cfg.ociStorageCeilingRatio);
  const apiCeiling = Math.floor(cfg.ociApiAllowancePerMonth * cfg.ociApiCeilingRatio);
  const egressCeiling = Math.floor(cfg.ociEgressAllowanceBytesPerMonth * cfg.ociEgressCeilingRatio);

  const projectedStorageBytes = ociStorageUsedBytes + otherStorage + pending.pendingStorageBytes + reservedStorageBytes;
  const projectedApiRequests = ociApiRequestsUsed + otherApi + pending.pendingApiRequests + alreadyUsedApiRequests + reservedApiRequests;
  const projectedEgressBytes = ociEgressBytesUsed + otherEgress + pending.pendingEgressBytes + reservedEgressBytes;

  const checkDrive = params.checkDrive !== false;
  let driveComputed = null;
  if (checkDrive) {
    const driveTotalBytes = usage.driveTotalBytes;
    const driveUsedBytes = usage.driveUsedBytes;
    if (driveTotalBytes === undefined || driveTotalBytes === null || driveUsedBytes === undefined || driveUsedBytes === null) {
      return deny('BUDGET_DRIVE_USAGE_UNKNOWN', 'Google Drive quota usage is unknown; failing closed.');
    }
    if (!isNonNegativeFinite(driveTotalBytes) || driveTotalBytes <= 0 || !isNonNegativeFinite(driveUsedBytes)) {
      return deny('BUDGET_USAGE_INVALID', 'Google Drive quota fields are invalid.');
    }
    const driveRatioCeiling = Math.floor(driveTotalBytes * cfg.driveCeilingRatio);
    const driveBufferCeiling = Math.max(0, Math.floor(driveTotalBytes - cfg.driveReserveBytes));
    const driveEffectiveCeiling = Math.min(driveRatioCeiling, driveBufferCeiling);
    const projectedDriveBytes = driveUsedBytes + pending.pendingDriveBytes + reservedDriveBytes;
    driveComputed = {
      driveTotalBytes,
      driveUsedBytes,
      pendingDriveBytes: pending.pendingDriveBytes,
      reservedDriveBytes,
      projectedDriveBytes,
      driveEffectiveCeiling,
      driveReserveBytes: cfg.driveReserveBytes,
    };
    if (projectedDriveBytes > driveEffectiveCeiling) {
      return deny(
        'BUDGET_DRIVE_QUOTA_EXCEEDED',
        `Projected Google Drive usage (${projectedDriveBytes} B) exceeds safe ceiling (${driveEffectiveCeiling} B of ${driveTotalBytes} B shared quota).`,
        { computed: { projectedStorageBytes, projectedApiRequests, projectedEgressBytes, drive: driveComputed } }
      );
    }
  }

  const computed = {
    projectedStorageBytes,
    projectedApiRequests,
    projectedEgressBytes,
    reservedStorageBytes,
    reservedApiRequests,
    reservedEgressBytes,
    reservedDriveBytes,
    pending,
    drive: driveComputed,
  };
  const ceilings = {
    storageCeiling,
    apiCeiling,
    egressCeiling,
    driveEffectiveCeiling: driveComputed?.driveEffectiveCeiling ?? null,
  };

  if (projectedStorageBytes > storageCeiling) {
    return deny('BUDGET_OCI_STORAGE_EXCEEDED', `Projected OCI storage (${projectedStorageBytes} B) exceeds ceiling (${storageCeiling} B).`, { computed, ceilings });
  }
  if (projectedApiRequests > apiCeiling) {
    return deny('BUDGET_OCI_API_EXCEEDED', `Projected OCI monthly API requests (${projectedApiRequests}) exceed ceiling (${apiCeiling}).`, { computed, ceilings });
  }
  if (projectedEgressBytes > egressCeiling) {
    return deny('BUDGET_OCI_EGRESS_EXCEEDED', `Projected OCI monthly egress (${projectedEgressBytes} B) exceeds ceiling (${egressCeiling} B).`, { computed, ceilings });
  }

  if (projectedStorageBytes > storageCeiling * 0.85 || projectedApiRequests > apiCeiling * 0.85) {
    warnings.push('Projected OCI Always Free usage is above 85% of the configured guard ceiling.');
  }

  return {
    allowed: true,
    status: warnings.length > 0 ? 'WARNING' : 'OK',
    errorCode: null,
    reason: 'Within OCI Always Free and Google Drive conservative budget ceilings.',
    computed,
    ceilings,
    warnings,
  };
}
