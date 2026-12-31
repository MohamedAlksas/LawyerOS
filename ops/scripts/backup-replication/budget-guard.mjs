#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCodedError, parseStrictIsoTimestamp } from './common.mjs';

const BUDGET_LEDGER_LOCK_STALE_MS = 10 * 60 * 1000;
const BUDGET_LEDGER_LOCK_WAIT_MS = 2_000;
const DEFAULT_RESERVATION_TTL_MS = 2 * 60 * 60 * 1000;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms) {
  Atomics.wait(SLEEP_BUF, 0, 0, Math.max(1, ms));
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && typeof err === 'object' && err.code === 'EPERM');
  }
}

export function withBudgetLedgerLock(ledgerPath, fn, { waitMs = BUDGET_LEDGER_LOCK_WAIT_MS, staleMs = BUDGET_LEDGER_LOCK_STALE_MS } = {}) {
  const resolved = path.resolve(ledgerPath);
  const lockPath = `${resolved}.lock`;
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const ownerId = `bgl-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const deadline = Date.now() + waitMs;
  let acquired = false;

  while (!acquired) {
    const acquiredAtUtc = new Date().toISOString();
    const payload = JSON.stringify({ ownerId, pid: process.pid, host: os.hostname(), acquiredAtUtc }) + '\n';
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, payload, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      acquired = true;
    } catch (err) {
      if (!err || typeof err !== 'object' || err.code !== 'EEXIST') {
        throw createCodedError('BUDGET_LEDGER_LOCK_FAILED', `cannot acquire budget ledger lock (${err?.code ?? 'ERR'})`, err);
      }
      let recoveredStale = false;
      try {
        const stat = fs.lstatSync(lockPath);
        if (stat.isSymbolicLink() || !stat.isFile()) {
          throw createCodedError('BUDGET_LEDGER_LOCK_FAILED', 'budget ledger lock path must be a regular non-symlink file');
        }
        let ageMs = Date.now() - stat.mtimeMs;
        let sameHost = true;
        let holderPid = 0;
        try {
          const existing = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
          const parsedMs = Date.parse(existing?.acquiredAtUtc ?? '');
          if (!Number.isNaN(parsedMs)) ageMs = Date.now() - parsedMs;
          sameHost = !existing?.host || existing.host === os.hostname();
          holderPid = Number(existing?.pid ?? 0);
        } catch {
          // treat unreadable old lock as stale only when ageMs > staleMs
        }
        if (ageMs > staleMs && (!sameHost || !isPidAlive(holderPid))) {
          fs.unlinkSync(lockPath);
          recoveredStale = true;
        }
      } catch (innerErr) {
        if (innerErr?.code === 'BUDGET_LEDGER_LOCK_FAILED') throw innerErr;
      }
      if (recoveredStale) continue;
      if (Date.now() >= deadline) {
        throw createCodedError('BUDGET_LEDGER_LOCK_TIMEOUT', 'timed out waiting for budget ledger lock');
      }
      sleepSyncMs(15);
    }
  }

  try {
    return fn();
  } finally {
    try {
      const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      if (cur?.ownerId === ownerId) fs.unlinkSync(lockPath);
    } catch {
      // best effort cleanup
    }
  }
}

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

function isReservationCounted(r, usageCapturedAtMs) {
  if (!r || r.status !== 'PENDING') return false;
  if (r.expiresAtUtc && usageCapturedAtMs !== null) {
    const expMs = Date.parse(r.expiresAtUtc);
    // Keep stale PENDING reservations counted until usageSnapshot is strictly newer than expiresAtUtc
    if (!Number.isNaN(expMs) && usageCapturedAtMs > expMs) {
      return false;
    }
  }
  return true;
}

function sumPendingReservations(ledger, monthKey, ignoreReservationId = null, usageCapturedAtMs = null) {
  let pendingStorageBytes = 0;
  let pendingApiRequests = 0;
  let pendingEgressBytes = 0;
  let pendingDriveBytes = 0;
  for (const r of ledger.reservations ?? []) {
    if (!isReservationCounted(r, usageCapturedAtMs)) continue;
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

function parseUsageCapturedAtMs(usageSnapshot) {
  if (!usageSnapshot?.capturedAtUtc) return null;
  const ms = Date.parse(usageSnapshot.capturedAtUtc);
  return Number.isNaN(ms) ? null : ms;
}

export function updateBudgetReservation(ledgerPath, reservationId, patch = {}) {
  if (!ledgerPath || typeof ledgerPath !== 'string') {
    throw createCodedError('BUDGET_LEDGER_INVALID', 'ledgerPath is required');
  }
  if (!reservationId || typeof reservationId !== 'string') {
    throw createCodedError('BUDGET_LEDGER_INVALID', 'reservationId is required');
  }
  return withBudgetLedgerLock(ledgerPath, () => {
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
  });
}

export function consumeBudgetIncrement(ledgerPath, reservationId, {
  usageSnapshot,
  config = {},
  now = new Date().toISOString(),
  addApiRequests = 1,
  addStorageBytes = 0,
  addEgressBytes = 0,
  addDriveBytes = 0,
  checkDrive = true,
} = {}) {
  if (!ledgerPath || typeof ledgerPath !== 'string') {
    throw createCodedError('BUDGET_LEDGER_INVALID', 'ledgerPath is required');
  }
  if (!reservationId || typeof reservationId !== 'string') {
    throw createCodedError('BUDGET_LEDGER_INVALID', 'reservationId is required');
  }
  const cfg = { ...DEFAULT_BUDGET_CONFIG, ...config };
  const nowDate = parseStrictIsoTimestamp(now, 'now');
  const nowIso = nowDate.toISOString();
  const monthKey = currentMonthKey(nowDate);
  const incApi = Number(addApiRequests);
  const incStorage = Number(addStorageBytes);
  const incEgress = Number(addEgressBytes);
  const incDrive = Number(addDriveBytes);
  if (!isNonNegativeFinite(incApi) || !isNonNegativeFinite(incStorage) || !isNonNegativeFinite(incEgress) || !isNonNegativeFinite(incDrive)) {
    throw createCodedError('BUDGET_USAGE_INVALID', 'budget increment values must be non-negative finite numbers');
  }

  return withBudgetLedgerLock(ledgerPath, () => {
    const ledger = readBudgetLedger(ledgerPath);
    const match = ledger.reservations.find((r) => r.reservationId === reservationId);
    if (!match) {
      throw createCodedError('BUDGET_RESERVATION_NOT_FOUND', `reservation "${reservationId}" not found`);
    }
    if (match.status !== 'PENDING') {
      throw createCodedError('BUDGET_RESERVATION_NOT_PENDING', `reservation "${reservationId}" is already ${match.status}`);
    }

    const usageCapturedAtMs = parseUsageCapturedAtMs(usageSnapshot);
    const otherPending = sumPendingReservations(ledger, monthKey, reservationId, usageCapturedAtMs);

    const ociStorageUsedBytes = Number(usageSnapshot?.ociStorageUsedBytes ?? 0);
    const ociApiRequestsUsed = Number(usageSnapshot?.ociApiRequestsUsed ?? 0);
    const ociEgressBytesUsed = Number(usageSnapshot?.ociEgressBytesUsed ?? 0);
    const otherStorage = Number(usageSnapshot?.otherOciWorkloadsStorageBytes ?? 0);
    const otherApi = Number(usageSnapshot?.otherOciWorkloadsApiRequests ?? 0);
    const otherEgress = Number(usageSnapshot?.otherOciWorkloadsEgressBytes ?? 0);

    const apiCeiling = Math.floor(cfg.ociApiAllowancePerMonth * cfg.ociApiCeilingRatio);
    const storageCeiling = Math.floor(cfg.ociStorageAllowanceBytes * cfg.ociStorageCeilingRatio);
    const egressCeiling = Math.floor(cfg.ociEgressAllowanceBytesPerMonth * cfg.ociEgressCeilingRatio);

    const nextConsumedApi = (isNonNegativeFinite(match.consumedApiRequests) ? match.consumedApiRequests : 0) + Math.ceil(incApi);
    const nextConsumedStorage = (isNonNegativeFinite(match.consumedStorageBytes) ? match.consumedStorageBytes : 0) + Math.ceil(incStorage);
    const nextConsumedEgress = (isNonNegativeFinite(match.consumedEgressBytes) ? match.consumedEgressBytes : 0) + Math.ceil(incEgress);
    const nextConsumedDrive = (isNonNegativeFinite(match.consumedDriveBytes) ? match.consumedDriveBytes : 0) + Math.ceil(incDrive);

    const projectedApi = ociApiRequestsUsed + otherApi + otherPending.pendingApiRequests + nextConsumedApi;
    if (projectedApi > apiCeiling) {
      throw createCodedError(
        'BUDGET_OCI_API_EXCEEDED',
        `Pre-dispatch OCI API request budget exceeded (${projectedApi} > ${apiCeiling}); request blocked before dispatch.`
      );
    }
    if (incStorage > 0) {
      const projectedStorage = ociStorageUsedBytes + otherStorage + otherPending.pendingStorageBytes + nextConsumedStorage;
      if (projectedStorage > storageCeiling) {
        throw createCodedError(
          'BUDGET_OCI_STORAGE_EXCEEDED',
          `Pre-dispatch OCI storage budget exceeded (${projectedStorage} B > ${storageCeiling} B); upload blocked before dispatch.`
        );
      }
    }
    if (incEgress > 0) {
      const projectedEgress = ociEgressBytesUsed + otherEgress + otherPending.pendingEgressBytes + nextConsumedEgress;
      if (projectedEgress > egressCeiling) {
        throw createCodedError(
          'BUDGET_OCI_EGRESS_EXCEEDED',
          `Pre-dispatch OCI egress budget exceeded (${projectedEgress} B > ${egressCeiling} B); request blocked before dispatch.`
        );
      }
    }
    if (checkDrive && incDrive > 0 && usageSnapshot?.driveTotalBytes && usageSnapshot?.driveUsedBytes !== undefined) {
      const driveRatioCeiling = Math.floor(usageSnapshot.driveTotalBytes * cfg.driveCeilingRatio);
      const driveBufferCeiling = Math.max(0, Math.floor(usageSnapshot.driveTotalBytes - cfg.driveReserveBytes));
      const driveEffectiveCeiling = Math.min(driveRatioCeiling, driveBufferCeiling);
      const projectedDrive = usageSnapshot.driveUsedBytes + otherPending.pendingDriveBytes + nextConsumedDrive;
      if (projectedDrive > driveEffectiveCeiling) {
        throw createCodedError(
          'BUDGET_DRIVE_QUOTA_EXCEEDED',
          `Pre-dispatch Google Drive budget exceeded (${projectedDrive} B > ${driveEffectiveCeiling} B); upload blocked before dispatch.`
        );
      }
    }

    match.consumedApiRequests = nextConsumedApi;
    match.consumedStorageBytes = nextConsumedStorage;
    match.consumedEgressBytes = nextConsumedEgress;
    match.consumedDriveBytes = nextConsumedDrive;
    match.apiRequests = Math.max(match.apiRequests ?? 0, nextConsumedApi);
    match.storageBytes = Math.max(match.storageBytes ?? 0, nextConsumedStorage);
    match.egressBytes = Math.max(match.egressBytes ?? 0, nextConsumedEgress);
    match.driveBytes = Math.max(match.driveBytes ?? 0, nextConsumedDrive);
    match.updatedAtUtc = nowIso;
    ledger.updatedAtUtc = nowIso;
    writeBudgetLedgerAtomic(ledgerPath, ledger);
    return {
      consumedApiRequests: nextConsumedApi,
      consumedStorageBytes: nextConsumedStorage,
      consumedEgressBytes: nextConsumedEgress,
      consumedDriveBytes: nextConsumedDrive,
      projectedApi,
      apiCeiling,
    };
  });
}

export function createInMemoryRunBudgetGuard({
  usageSnapshot,
  config = {},
  checkDrive = true,
} = {}) {
  const cfg = { ...DEFAULT_BUDGET_CONFIG, ...config };
  const apiCeiling = Math.floor(cfg.ociApiAllowancePerMonth * cfg.ociApiCeilingRatio);
  const storageCeiling = Math.floor(cfg.ociStorageAllowanceBytes * cfg.ociStorageCeilingRatio);
  const egressCeiling = Math.floor(cfg.ociEgressAllowanceBytesPerMonth * cfg.ociEgressCeilingRatio);
  const ociApiUsed = Number(usageSnapshot?.ociApiRequestsUsed ?? 0) + Number(usageSnapshot?.otherOciWorkloadsApiRequests ?? 0);
  const ociStorageUsed = Number(usageSnapshot?.ociStorageUsedBytes ?? 0) + Number(usageSnapshot?.otherOciWorkloadsStorageBytes ?? 0);
  const ociEgressUsed = Number(usageSnapshot?.ociEgressBytesUsed ?? 0) + Number(usageSnapshot?.otherOciWorkloadsEgressBytes ?? 0);
  let consumedApiRequests = 0;
  let consumedStorageBytes = 0;
  let consumedEgressBytes = 0;
  let consumedDriveBytes = 0;

  return {
    consume({ addApiRequests = 1, addStorageBytes = 0, addEgressBytes = 0, addDriveBytes = 0 } = {}) {
      const nextApi = consumedApiRequests + Math.ceil(Number(addApiRequests));
      const nextStorage = consumedStorageBytes + Math.ceil(Number(addStorageBytes));
      const nextEgress = consumedEgressBytes + Math.ceil(Number(addEgressBytes));
      const nextDrive = consumedDriveBytes + Math.ceil(Number(addDriveBytes));
      if (ociApiUsed + nextApi > apiCeiling) {
        throw createCodedError(
          'BUDGET_OCI_API_EXCEEDED',
          `Pre-dispatch OCI API request budget exceeded (${ociApiUsed + nextApi} > ${apiCeiling}); request blocked before dispatch.`
        );
      }
      if (addStorageBytes > 0 && ociStorageUsed + nextStorage > storageCeiling) {
        throw createCodedError(
          'BUDGET_OCI_STORAGE_EXCEEDED',
          `Pre-dispatch OCI storage budget exceeded (${ociStorageUsed + nextStorage} B > ${storageCeiling} B); upload blocked before dispatch.`
        );
      }
      if (addEgressBytes > 0 && ociEgressUsed + nextEgress > egressCeiling) {
        throw createCodedError(
          'BUDGET_OCI_EGRESS_EXCEEDED',
          `Pre-dispatch OCI egress budget exceeded (${ociEgressUsed + nextEgress} B > ${egressCeiling} B); request blocked before dispatch.`
        );
      }
      if (checkDrive && addDriveBytes > 0 && usageSnapshot?.driveTotalBytes && usageSnapshot?.driveUsedBytes !== undefined) {
        const driveRatioCeiling = Math.floor(usageSnapshot.driveTotalBytes * cfg.driveCeilingRatio);
        const driveBufferCeiling = Math.max(0, Math.floor(usageSnapshot.driveTotalBytes - cfg.driveReserveBytes));
        const driveEffectiveCeiling = Math.min(driveRatioCeiling, driveBufferCeiling);
        if (usageSnapshot.driveUsedBytes + nextDrive > driveEffectiveCeiling) {
          throw createCodedError(
            'BUDGET_DRIVE_QUOTA_EXCEEDED',
            `Pre-dispatch Google Drive budget exceeded (${usageSnapshot.driveUsedBytes + nextDrive} B > ${driveEffectiveCeiling} B); upload blocked before dispatch.`
          );
        }
      }
      consumedApiRequests = nextApi;
      consumedStorageBytes = nextStorage;
      consumedEgressBytes = nextEgress;
      consumedDriveBytes = nextDrive;
      return { consumedApiRequests, consumedStorageBytes, consumedEgressBytes, consumedDriveBytes };
    },
    getConsumed() {
      return { consumedApiRequests, consumedStorageBytes, consumedEgressBytes, consumedDriveBytes };
    },
  };
}

export function reserveBudget(ledgerPath, reservation = {}) {
  if (!ledgerPath || typeof ledgerPath !== 'string') {
    throw createCodedError('BUDGET_LEDGER_INVALID', 'ledgerPath is required');
  }
  return withBudgetLedgerLock(ledgerPath, () => {
    const nowDate = parseStrictIsoTimestamp(reservation.createdAtUtc ?? new Date().toISOString(), 'createdAtUtc');
    const nowIso = nowDate.toISOString();
    const reservationId = reservation.reservationId
      ? String(reservation.reservationId)
      : `res-${nowIso.replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')}-${crypto.randomBytes(4).toString('hex')}`;
    const ttlMs = Number.isFinite(Number(reservation.ttlMs)) && Number(reservation.ttlMs) > 0
      ? Number(reservation.ttlMs)
      : DEFAULT_RESERVATION_TTL_MS;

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
      phase: reservation.phase ? String(reservation.phase) : 'reserved',
      monthKey: currentMonthKey(nowIso),
      status: 'PENDING',
      storageBytes: Math.ceil(storageBytes),
      apiRequests: Math.ceil(apiRequests),
      egressBytes: Math.ceil(egressBytes),
      driveBytes: Math.ceil(driveBytes),
      consumedApiRequests: 0,
      consumedStorageBytes: 0,
      consumedEgressBytes: 0,
      consumedDriveBytes: 0,
      createdAtUtc: nowIso,
      expiresAtUtc: reservation.expiresAtUtc
        ? parseStrictIsoTimestamp(reservation.expiresAtUtc, 'expiresAtUtc').toISOString()
        : new Date(nowDate.getTime() + ttlMs).toISOString(),
      settledAtUtc: null,
    };
    ledger.reservations.push(entry);
    ledger.updatedAtUtc = nowIso;
    writeBudgetLedgerAtomic(ledgerPath, ledger);
    return entry;
  });
}

export function recordActualUsage(ledgerPath, entry = {}) {
  if (!ledgerPath || typeof ledgerPath !== 'string') {
    throw createCodedError('BUDGET_LEDGER_INVALID', 'ledgerPath is required');
  }
  return withBudgetLedgerLock(ledgerPath, () => {
    const nowIso = parseStrictIsoTimestamp(entry.settledAtUtc ?? new Date().toISOString(), 'settledAtUtc').toISOString();
    let actualStorageBytes = Number(entry.actualStorageBytes ?? entry.uploadBytes ?? 0);
    let actualApiRequests = Number(entry.actualApiRequests ?? entry.apiRequests ?? 0);
    let actualEgressBytes = Number(entry.actualEgressBytes ?? entry.downloadBytes ?? 0);
    let actualDriveBytes = Number(entry.actualDriveBytes ?? 0);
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
        if (entry.outcome === 'FAILED' && entry.uncertainOutcome === true) {
          actualApiRequests = Math.max(actualApiRequests, Number(match.consumedApiRequests ?? 0));
          actualStorageBytes = Math.max(actualStorageBytes, Number(match.consumedStorageBytes ?? 0));
          actualEgressBytes = Math.max(actualEgressBytes, Number(match.consumedEgressBytes ?? 0));
        }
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
  });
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
      pending = sumPendingReservations(readBudgetLedger(params.ledgerPath), monthKey, null, parseUsageCapturedAtMs(usage));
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
  const rawReservedDiscovery = Math.ceil(Math.max(1, discoveryApi) * retryMultiplier);
  const apiCeiling = Math.floor(cfg.ociApiAllowancePerMonth * cfg.ociApiCeilingRatio);
  const remainingApiRequests = apiCeiling - (ociApiRequestsUsed + otherApi + pending.pendingApiRequests);
  if (remainingApiRequests < 1) {
    return deny(
      'BUDGET_OCI_API_EXCEEDED',
      `No remaining OCI API request budget before discovery (used=${ociApiRequestsUsed + otherApi + pending.pendingApiRequests}, ceiling=${apiCeiling}).`
    );
  }
  const reservedDiscoveryApiRequests = Math.min(rawReservedDiscovery, remainingApiRequests);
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
    remainingApiRequests,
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
      pending = sumPendingReservations(readBudgetLedger(params.ledgerPath), monthKey, params.ignoreReservationId ?? null, parseUsageCapturedAtMs(usage));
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
