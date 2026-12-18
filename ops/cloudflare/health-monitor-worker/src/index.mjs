const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_WEBHOOK_TIMEOUT_MS = 5_000;
const DEFAULT_COOLDOWN_SECONDS = 1800;
const STATE_KEY = 'lawoffice:health:last_state';
const MAX_PENDING_INCIDENTS = 5;

const ISO_WITH_TZ_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

const VALID_OP_STATUS = new Set(['ok', 'degraded', 'critical']);
const VALID_WORKER_STATUS = new Set(['healthy', 'degraded', 'stale', 'restore_mode', 'unknown']);
const VALID_WORKER_ERROR_CODES = new Set([
  'DATABASE_UNAVAILABLE',
  'DATABASE_TIMEOUT',
  'STORAGE_IO_ERROR',
  'EXPORT_RENDER_ERROR',
  'PDF_ENGINE_ERROR',
  'REMINDER_TICK_ERROR',
  'CONFIGURATION_ERROR',
  'WORKER_TICK_FAILED',
]);
const VALID_DISK_STATUS = new Set(['ok', 'warning', 'urgent', 'unknown']);
const VALID_BACKUP_STATUS = new Set(['healthy', 'stale', 'failed', 'invalid', 'unknown']);
const VALID_BACKUP_REASON_CODES = new Set([
  'OK',
  'NOT_CONFIGURED',
  'MARKER_MISSING',
  'MARKER_UNREADABLE',
  'MARKER_INVALID',
  'FUTURE_TIMESTAMP',
  'LAST_ATTEMPT_FAILED',
  'NO_HEALTHY_BACKUP',
  'BACKUP_OVERDUE_24H',
]);

function isNonEmptyString(val) {
  return typeof val === 'string' && val.trim().length > 0;
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function isValidIsoTimestamp(val) {
  return typeof val === 'string' && ISO_WITH_TZ_RE.test(val) && Number.isFinite(Date.parse(val));
}

function isFiniteNonNegative(val) {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0;
}

function isIntInRange(val, min, max) {
  return typeof val === 'number' && Number.isInteger(val) && val >= min && val <= max;
}

function validateServiceUrl(rawUrl, env, { requireReadinessPath = false } = {}) {
  if (!isNonEmptyString(rawUrl)) return false;
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }

  if (parsed.username || parsed.password) {
    return false;
  }

  const allowInsecureLocal = env?.ALLOW_INSECURE_LOCAL_TEST_URL === 'true';
  const isLoopbackHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');

  if (parsed.protocol !== 'https:' && !(allowInsecureLocal && isLoopbackHttp)) {
    return false;
  }

  if (requireReadinessPath && !parsed.pathname.endsWith('/api/health/ready')) {
    return false;
  }

  return true;
}

function buildFailureResult({
  severity = 'critical',
  reason,
  operationalStatus = 'unavailable',
  components,
  httpStatus = 0,
  retryable = false,
}) {
  const closedComponents = [...new Set(components)].sort();
  return {
    ok: false,
    retryable,
    severity,
    reason,
    operationalStatus,
    components: closedComponents,
    httpStatus,
  };
}

export function validateReadinessPayload(httpStatus, body) {
  if (!isPlainObject(body) || body.check !== 'readiness') {
    return buildFailureResult({
      reason: 'INVALID_JSON_SHAPE',
      operationalStatus: 'unknown',
      components: ['readiness:invalid'],
      httpStatus,
    });
  }

  if (!isValidIsoTimestamp(body.timestamp)) {
    return buildFailureResult({
      reason: 'INVALID_TIMESTAMP',
      operationalStatus: 'unknown',
      components: ['readiness:invalid'],
      httpStatus,
    });
  }

  const topStatus = typeof body.status === 'string' ? body.status : null;
  if (topStatus !== 'pass' && topStatus !== 'fail') {
    return buildFailureResult({
      reason: 'INVALID_STATUS_ENUM',
      operationalStatus: 'unknown',
      components: ['readiness:invalid'],
      httpStatus,
    });
  }

  if (httpStatus === 503 && topStatus === 'fail' && isPlainObject(body.database) && body.checks === undefined) {
    if (body.database.status !== 'disconnected') {
      return buildFailureResult({
        reason: 'INVALID_COMPONENT_STATUS',
        operationalStatus: 'unknown',
        components: ['readiness:invalid'],
        httpStatus,
      });
    }
    if (body.database.latencyMs !== undefined && !isFiniteNonNegative(body.database.latencyMs)) {
      return buildFailureResult({
        reason: 'INVALID_DATABASE_CHECK',
        operationalStatus: 'unknown',
        components: ['readiness:invalid'],
        httpStatus,
      });
    }
    return buildFailureResult({
      severity: 'critical',
      reason: 'READINESS_UNAVAILABLE',
      operationalStatus: 'unavailable',
      components: ['database:unavailable'],
      httpStatus,
      retryable: true,
    });
  }

  if (httpStatus === 503) {
    return buildFailureResult({
      reason: topStatus !== 'fail' ? 'INVALID_STATUS_ENUM' : 'INVALID_DATABASE_CHECK',
      operationalStatus: 'unknown',
      components: ['readiness:invalid'],
      httpStatus,
    });
  }

  if (httpStatus === 200 && topStatus !== 'pass') {
    return buildFailureResult({
      reason: 'INVALID_STATUS_ENUM',
      operationalStatus: 'unknown',
      components: ['readiness:invalid'],
      httpStatus,
    });
  }

  if (httpStatus !== 200) {
    return buildFailureResult({
      severity: 'critical',
      reason: 'READINESS_FAILED',
      operationalStatus: 'unknown',
      components: ['readiness:failed'],
      httpStatus,
      retryable: httpStatus >= 500,
    });
  }

  const opStatus = typeof body.operationalStatus === 'string' ? body.operationalStatus : null;
  if (!opStatus || !VALID_OP_STATUS.has(opStatus)) {
    return buildFailureResult({
      reason: 'INVALID_STATUS_ENUM',
      operationalStatus: 'unknown',
      components: ['readiness:invalid'],
      httpStatus,
    });
  }

  const dbCheck = isPlainObject(body.database) ? body.database : null;
  if (!dbCheck || dbCheck.status !== 'connected' || !isFiniteNonNegative(dbCheck.latencyMs)) {
    return buildFailureResult({
      reason: 'INVALID_DATABASE_CHECK',
      operationalStatus: 'unknown',
      components: ['readiness:invalid'],
      httpStatus,
    });
  }

  const checks = isPlainObject(body.checks) ? body.checks : null;
  if (!checks || Object.keys(checks).length === 0) {
    return buildFailureResult({
      reason: 'MISSING_CHECKS_OBJECT',
      operationalStatus: 'unknown',
      components: ['readiness:invalid'],
      httpStatus,
    });
  }

  const worker = isPlainObject(checks.worker) ? checks.worker : null;
  const disk = isPlainObject(checks.disk) ? checks.disk : null;
  const backup = isPlainObject(checks.backup) ? checks.backup : null;

  if (!worker || !disk || !backup) {
    return buildFailureResult({
      reason: 'MISSING_REQUIRED_CHECKS',
      operationalStatus: 'unknown',
      components: ['readiness:invalid'],
      httpStatus,
    });
  }

  // Policy metadata validation (Release A backward-compatible defaults)
  let staleThresholdSeconds = 180;
  if (worker.staleThresholdSeconds !== undefined) {
    if (!isIntInRange(worker.staleThresholdSeconds, 2, 86400)) {
      return buildFailureResult({
        reason: 'INVALID_POLICY_METADATA',
        operationalStatus: 'unknown',
        components: ['readiness:invalid'],
        httpStatus,
      });
    }
    staleThresholdSeconds = worker.staleThresholdSeconds;
  }

  let warnPercent = 75;
  let urgentPercent = 85;
  if (disk.warnPercent !== undefined || disk.urgentPercent !== undefined) {
    if (
      !isIntInRange(disk.warnPercent, 1, 98) ||
      !isIntInRange(disk.urgentPercent, 2, 99) ||
      disk.urgentPercent <= disk.warnPercent
    ) {
      return buildFailureResult({
        reason: 'INVALID_POLICY_METADATA',
        operationalStatus: 'unknown',
        components: ['readiness:invalid'],
        httpStatus,
      });
    }
    warnPercent = disk.warnPercent;
    urgentPercent = disk.urgentPercent;
  }

  let maxAgeHours = 24;
  if (backup.maxAgeHours !== undefined) {
    if (!isIntInRange(backup.maxAgeHours, 1, 720)) {
      return buildFailureResult({
        reason: 'INVALID_POLICY_METADATA',
        operationalStatus: 'unknown',
        components: ['readiness:invalid'],
        httpStatus,
      });
    }
    maxAgeHours = backup.maxAgeHours;
  }

  // Component status enums
  const workerStatus = typeof worker.status === 'string' ? worker.status : null;
  const diskStatus = typeof disk.status === 'string' ? disk.status : null;
  const backupStatus = typeof backup.status === 'string' ? backup.status : null;
  const backupReasonCode = typeof backup.reasonCode === 'string' ? backup.reasonCode : null;

  if (
    !workerStatus ||
    !VALID_WORKER_STATUS.has(workerStatus) ||
    !diskStatus ||
    !VALID_DISK_STATUS.has(diskStatus) ||
    !backupStatus ||
    !VALID_BACKUP_STATUS.has(backupStatus) ||
    !backupReasonCode ||
    !VALID_BACKUP_REASON_CODES.has(backupReasonCode)
  ) {
    return buildFailureResult({
      reason: 'INVALID_COMPONENT_STATUS',
      operationalStatus: 'unknown',
      components: ['readiness:invalid'],
      httpStatus,
    });
  }

  // Strict checks.worker validation
  if (typeof worker.restoreMode !== 'boolean') {
    return buildFailureResult({
      reason: 'INVALID_COMPONENT_STATUS',
      operationalStatus: 'unknown',
      components: ['readiness:invalid'],
      httpStatus,
    });
  }
  if ((workerStatus === 'healthy' || workerStatus === 'degraded') && worker.restoreMode !== false) {
    return buildFailureResult({
      reason: 'CONTRADICTORY_PAYLOAD',
      operationalStatus: 'unknown',
      components: ['readiness:invalid'],
      httpStatus,
    });
  }
  if (workerStatus === 'restore_mode' && worker.restoreMode !== true) {
    return buildFailureResult({
      reason: 'CONTRADICTORY_PAYLOAD',
      operationalStatus: 'unknown',
      components: ['readiness:invalid'],
      httpStatus,
    });
  }

  if (workerStatus === 'unknown') {
    if (worker.ageSeconds !== null) {
      return buildFailureResult({
        reason: 'INVALID_METRIC_VALUE',
        operationalStatus: 'unknown',
        components: ['readiness:invalid'],
        httpStatus,
      });
    }
  } else {
    if (!isFiniteNonNegative(worker.ageSeconds)) {
      return buildFailureResult({
        reason: 'INVALID_METRIC_VALUE',
        operationalStatus: 'unknown',
        components: ['readiness:invalid'],
        httpStatus,
      });
    }
    if (
      (workerStatus === 'healthy' || workerStatus === 'degraded' || workerStatus === 'restore_mode') &&
      worker.ageSeconds > staleThresholdSeconds
    ) {
      return buildFailureResult({
        reason: 'CONTRADICTORY_PAYLOAD',
        operationalStatus: 'unknown',
        components: ['readiness:invalid'],
        httpStatus,
      });
    }
  }

  const workerErrorCode = worker.lastErrorCode;
  if (workerErrorCode !== null && (typeof workerErrorCode !== 'string' || !VALID_WORKER_ERROR_CODES.has(workerErrorCode))) {
    return buildFailureResult({
      reason: 'INVALID_COMPONENT_STATUS',
      operationalStatus: 'unknown',
      components: ['readiness:invalid'],
      httpStatus,
    });
  }
  if ((workerStatus === 'healthy' || workerStatus === 'unknown') && workerErrorCode !== null) {
    return buildFailureResult({
      reason: 'CONTRADICTORY_PAYLOAD',
      operationalStatus: 'unknown',
      components: ['readiness:invalid'],
      httpStatus,
    });
  }
  if (workerStatus === 'degraded' && workerErrorCode === null) {
    return buildFailureResult({
      reason: 'CONTRADICTORY_PAYLOAD',
      operationalStatus: 'unknown',
      components: ['readiness:invalid'],
      httpStatus,
    });
  }

  // Strict checks.disk validation
  const maxUsedPercent = disk.maxUsedPercent;
  if (diskStatus === 'unknown') {
    if (maxUsedPercent !== null && (!isFiniteNonNegative(maxUsedPercent) || maxUsedPercent >= warnPercent)) {
      return buildFailureResult({
        reason: 'INVALID_METRIC_VALUE',
        operationalStatus: 'unknown',
        components: ['readiness:invalid'],
        httpStatus,
      });
    }
  } else {
    if (!isFiniteNonNegative(maxUsedPercent) || maxUsedPercent > 100) {
      return buildFailureResult({
        reason: 'INVALID_METRIC_VALUE',
        operationalStatus: 'unknown',
        components: ['readiness:invalid'],
        httpStatus,
      });
    }
    const diskThresholdValid =
      (diskStatus === 'ok' && maxUsedPercent < warnPercent) ||
      (diskStatus === 'warning' && maxUsedPercent >= warnPercent && maxUsedPercent < urgentPercent) ||
      (diskStatus === 'urgent' && maxUsedPercent >= urgentPercent && maxUsedPercent <= 100);
    if (!diskThresholdValid) {
      return buildFailureResult({
        reason: 'CONTRADICTORY_PAYLOAD',
        operationalStatus: 'unknown',
        components: ['readiness:invalid'],
        httpStatus,
      });
    }
  }

  // Strict checks.backup validation
  const backupAgeHours = backup.ageHours;
  if (backupAgeHours !== null && !isFiniteNonNegative(backupAgeHours)) {
    return buildFailureResult({
      reason: 'INVALID_METRIC_VALUE',
      operationalStatus: 'unknown',
      components: ['readiness:invalid'],
      httpStatus,
    });
  }

  let backupConsistent = false;
  if (backupStatus === 'healthy') {
    backupConsistent = backupReasonCode === 'OK' && backupAgeHours !== null && backupAgeHours <= maxAgeHours;
  } else if (backupStatus === 'stale') {
    backupConsistent =
      backupReasonCode === 'BACKUP_OVERDUE_24H' && backupAgeHours !== null && backupAgeHours >= maxAgeHours;
  } else if (backupStatus === 'failed') {
    backupConsistent =
      backupReasonCode === 'LAST_ATTEMPT_FAILED' ||
      (backupReasonCode === 'NO_HEALTHY_BACKUP' && backupAgeHours === null);
  } else if (backupStatus === 'invalid') {
    backupConsistent =
      (backupReasonCode === 'MARKER_INVALID' ||
        backupReasonCode === 'MARKER_UNREADABLE' ||
        backupReasonCode === 'FUTURE_TIMESTAMP') &&
      backupAgeHours === null;
  } else if (backupStatus === 'unknown') {
    backupConsistent =
      (backupReasonCode === 'NOT_CONFIGURED' || backupReasonCode === 'MARKER_MISSING') && backupAgeHours === null;
  }

  if (!backupConsistent) {
    return buildFailureResult({
      reason: 'CONTRADICTORY_PAYLOAD',
      operationalStatus: 'unknown',
      components: ['readiness:invalid'],
      httpStatus,
    });
  }

  // Cross-field operationalStatus consistency
  const expectedOp =
    diskStatus === 'urgent' || backupStatus === 'failed' || backupStatus === 'invalid'
      ? 'critical'
      : workerStatus === 'stale' ||
          workerStatus === 'degraded' ||
          workerStatus === 'unknown' ||
          diskStatus === 'warning' ||
          diskStatus === 'unknown' ||
          backupStatus === 'stale' ||
          backupStatus === 'unknown'
        ? 'degraded'
        : 'ok';

  if (opStatus !== expectedOp) {
    return buildFailureResult({
      reason: 'CONTRADICTORY_PAYLOAD',
      operationalStatus: 'unknown',
      components: ['readiness:invalid'],
      httpStatus,
    });
  }

  if (expectedOp === 'ok') {
    return {
      ok: true,
      retryable: false,
      severity: 'info',
      reason: 'OK',
      operationalStatus: 'ok',
      components: [],
      httpStatus,
    };
  }

  const components = [];
  if (workerStatus === 'stale' || workerStatus === 'degraded' || workerStatus === 'unknown' || workerStatus === 'restore_mode') {
    components.push(`worker:${workerStatus}`);
  }
  if (diskStatus === 'warning' || diskStatus === 'urgent' || diskStatus === 'unknown') {
    components.push(`disk:${diskStatus}`);
  }
  if (backupStatus === 'stale' || backupStatus === 'failed' || backupStatus === 'invalid' || backupStatus === 'unknown') {
    components.push(`backup:${backupStatus}`);
  }

  if (expectedOp === 'critical') {
    return buildFailureResult({
      severity: 'critical',
      reason: 'OPERATIONAL_CRITICAL',
      operationalStatus: 'critical',
      components: components.length > 0 ? components : ['readiness:critical'],
      httpStatus,
      retryable: false,
    });
  }

  return buildFailureResult({
    severity: workerStatus === 'stale' ? 'critical' : 'warning',
    reason: 'OPERATIONAL_DEGRADED',
    operationalStatus: 'degraded',
    components: components.length > 0 ? components : ['readiness:degraded'],
    httpStatus,
    retryable: false,
  });
}

async function probeOnce(readinessUrl, clientId, clientSecret, timeoutMs, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetchImpl(readinessUrl, {
      method: 'GET',
      redirect: 'manual',
      headers: {
        Accept: 'application/json',
        'CF-Access-Client-Id': clientId,
        'CF-Access-Client-Secret': clientSecret,
      },
      signal: controller.signal,
    });

    if (response.status >= 300 && response.status < 400) {
      return buildFailureResult({
        reason: 'ACCESS_LOGIN_REDIRECT',
        operationalStatus: 'unknown',
        components: ['access:redirect'],
        httpStatus: response.status,
      });
    }

    if (response.status === 401 || response.status === 403) {
      return buildFailureResult({
        reason: 'ACCESS_DENIED',
        operationalStatus: 'unknown',
        components: ['access:denied'],
        httpStatus: response.status,
      });
    }

    const contentType = (response.headers?.get?.('content-type') || '').toLowerCase();
    const rawText = await response.text();
    if (contentType.includes('text/html') || rawText.trimStart().startsWith('<')) {
      return buildFailureResult({
        reason: 'UNEXPECTED_HTML_RESPONSE',
        operationalStatus: 'unknown',
        components: ['readiness:html'],
        httpStatus: response.status,
      });
    }

    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return buildFailureResult({
        reason: 'INVALID_JSON_RESPONSE',
        operationalStatus: 'unknown',
        components: ['readiness:invalid'],
        httpStatus: response.status,
      });
    }

    return validateReadinessPayload(response.status, parsed);
  } catch (err) {
    const isAbort = err && typeof err === 'object' && err.name === 'AbortError';
    return buildFailureResult({
      reason: isAbort ? 'TIMEOUT' : 'NETWORK_ERROR',
      operationalStatus: 'unknown',
      components: [isAbort ? 'readiness:timeout' : 'readiness:network'],
      httpStatus: 0,
      retryable: true,
    });
  } finally {
    clearTimeout(timer);
  }
}

function normalizePendingIncident(item, fallbackIso) {
  if (!isPlainObject(item) || !isNonEmptyString(item.signature)) return null;
  return {
    signature: item.signature,
    severity: isNonEmptyString(item.severity) ? item.severity : 'critical',
    reason: isNonEmptyString(item.reason) ? item.reason : 'READINESS_FAILED',
    operationalStatus: isNonEmptyString(item.operationalStatus) ? item.operationalStatus : 'unavailable',
    components: Array.isArray(item.components) ? item.components.filter(isNonEmptyString) : [],
    httpStatus: typeof item.httpStatus === 'number' && Number.isFinite(item.httpStatus) ? item.httpStatus : 0,
    observedAt: isValidIsoTimestamp(item.observedAt) ? item.observedAt : fallbackIso,
    lastSeenAt: isValidIsoTimestamp(item.lastSeenAt) ? item.lastSeenAt : fallbackIso,
    attempts: typeof item.attempts === 'number' && Number.isFinite(item.attempts) && item.attempts >= 0 ? item.attempts : 0,
  };
}

function normalizePendingRecovery(item, fallbackIso) {
  if (!isPlainObject(item) || !isNonEmptyString(item.signature)) return null;
  return {
    signature: item.signature,
    operationalStatus: isNonEmptyString(item.operationalStatus) ? item.operationalStatus : 'ok',
    httpStatus: typeof item.httpStatus === 'number' && Number.isFinite(item.httpStatus) ? item.httpStatus : 200,
    observedAt: isValidIsoTimestamp(item.observedAt) ? item.observedAt : fallbackIso,
    attempts: typeof item.attempts === 'number' && Number.isFinite(item.attempts) && item.attempts >= 0 ? item.attempts : 0,
  };
}

function normalizeState(raw, fallbackIso) {
  if (!isPlainObject(raw)) return null;

  if (raw.schemaVersion === 2) {
    const pendingIncidents = Array.isArray(raw.pendingIncidents)
      ? raw.pendingIncidents.map((item) => normalizePendingIncident(item, fallbackIso)).filter(Boolean).slice(0, MAX_PENDING_INCIDENTS)
      : [];
    const pendingRecovery = normalizePendingRecovery(raw.pendingRecovery, fallbackIso);
    return {
      schemaVersion: 2,
      ok: Boolean(raw.ok) && pendingIncidents.length === 0,
      activeIncidentDelivered: Boolean(raw.activeIncidentDelivered),
      lastObservedSignature: isNonEmptyString(raw.lastObservedSignature) ? raw.lastObservedSignature : null,
      lastObservedAtMs: typeof raw.lastObservedAtMs === 'number' && Number.isFinite(raw.lastObservedAtMs) ? raw.lastObservedAtMs : 0,
      lastDeliveredSignature: isNonEmptyString(raw.lastDeliveredSignature) ? raw.lastDeliveredSignature : null,
      lastDeliveredAtMs: typeof raw.lastDeliveredAtMs === 'number' && Number.isFinite(raw.lastDeliveredAtMs) ? raw.lastDeliveredAtMs : 0,
      pendingIncidents,
      pendingRecovery,
    };
  }

  // Transparent backward-compatible normalization of v1 state
  const v1FallbackIso =
    typeof raw.lastObservedAtMs === 'number' && Number.isFinite(raw.lastObservedAtMs) && raw.lastObservedAtMs > 0
      ? new Date(raw.lastObservedAtMs).toISOString()
      : fallbackIso;

  const pendingIncidents = [];
  let pendingRecovery = null;

  if (isPlainObject(raw.pendingNotification)) {
    const pn = raw.pendingNotification;
    if (pn.kind === 'INCIDENT') {
      const migrated = normalizePendingIncident(
        {
          signature: pn.signature,
          severity: pn.severity,
          reason: pn.reason,
          operationalStatus: 'unavailable',
          components: pn.components,
          httpStatus: pn.httpStatus,
          observedAt: v1FallbackIso,
          lastSeenAt: v1FallbackIso,
          attempts: pn.attempts,
        },
        v1FallbackIso
      );
      if (migrated) pendingIncidents.push(migrated);
    } else if (pn.kind === 'RECOVERY') {
      pendingRecovery = normalizePendingRecovery(
        {
          signature: pn.signature,
          operationalStatus: 'ok',
          httpStatus: pn.httpStatus,
          observedAt: v1FallbackIso,
          attempts: pn.attempts,
        },
        v1FallbackIso
      );
    }
  }

  const hasDelivered = isNonEmptyString(raw.lastDeliveredSignature);
  return {
    schemaVersion: 2,
    ok: Boolean(raw.ok) && pendingIncidents.length === 0,
    activeIncidentDelivered: Boolean(pendingRecovery) || (!raw.ok && hasDelivered),
    lastObservedSignature: isNonEmptyString(raw.lastObservedSignature) ? raw.lastObservedSignature : null,
    lastObservedAtMs: typeof raw.lastObservedAtMs === 'number' && Number.isFinite(raw.lastObservedAtMs) ? raw.lastObservedAtMs : 0,
    lastDeliveredSignature: hasDelivered ? raw.lastDeliveredSignature : null,
    lastDeliveredAtMs: typeof raw.lastDeliveredAtMs === 'number' && Number.isFinite(raw.lastDeliveredAtMs) ? raw.lastDeliveredAtMs : 0,
    pendingIncidents,
    pendingRecovery,
  };
}

function enqueuePendingIncident(queue, item) {
  const next = queue.map((entry) => ({ ...entry }));
  if (next.length >= MAX_PENDING_INCIDENTS) {
    // Drop oldest middle entry (index 1) to preserve earliest incident and newest tail
    next.splice(1, 1);
  }
  next.push(item);
  return next;
}

function hasKvBinding(env) {
  return Boolean(env?.STATE_KV?.get && env?.STATE_KV?.put);
}

async function readState(env, fallbackIso) {
  if (!env?.STATE_KV?.get) return null;
  try {
    const raw = await env.STATE_KV.get(STATE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return normalizeState(parsed, fallbackIso);
  } catch {
    return null;
  }
}

async function writeState(env, state) {
  if (!env?.STATE_KV?.put) return;
  try {
    await env.STATE_KV.put(STATE_KEY, JSON.stringify(state));
  } catch {
    // Non-fatal state persistence error
  }
}

async function sendSanitizedAlertOnce(webhookUrl, payload, timeoutMs, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(webhookUrl, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    return Boolean(res && res.status >= 200 && res.status < 300);
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function sendSanitizedAlert(webhookUrl, payload, timeoutMs, fetchImpl) {
  if (!isNonEmptyString(webhookUrl)) return false;
  const firstAttempt = await sendSanitizedAlertOnce(webhookUrl, payload, timeoutMs, fetchImpl);
  if (firstAttempt) return true;
  return sendSanitizedAlertOnce(webhookUrl, payload, timeoutMs, fetchImpl);
}

function buildSignature(result) {
  return `${result.reason}|${result.severity}|${result.components.join(',')}|${result.httpStatus}`;
}

export async function runHealthCheck(env, fetchImpl = fetch, now = () => Date.now()) {
  const timestampMs = now();
  const timestampIso = new Date(timestampMs).toISOString();

  if (
    !isNonEmptyString(env?.READINESS_URL) ||
    !isNonEmptyString(env?.ACCESS_CLIENT_ID) ||
    !isNonEmptyString(env?.ACCESS_CLIENT_SECRET) ||
    !isNonEmptyString(env?.ALERT_WEBHOOK_URL)
  ) {
    return {
      ok: false,
      status: 'CONFIG_ERROR',
      reason: 'MISSING_CREDENTIALS',
      alertSent: false,
      timestamp: timestampIso,
    };
  }

  if (
    !validateServiceUrl(env.READINESS_URL, env, { requireReadinessPath: true }) ||
    !validateServiceUrl(env.ALERT_WEBHOOK_URL, env, { requireReadinessPath: false })
  ) {
    return {
      ok: false,
      status: 'CONFIG_ERROR',
      reason: 'INVALID_CONFIG_URL',
      alertSent: false,
      timestamp: timestampIso,
    };
  }

  const timeoutMs = Number(env.REQUEST_TIMEOUT_MS) > 0 ? Number(env.REQUEST_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;
  const webhookTimeoutMs =
    Number(env.WEBHOOK_TIMEOUT_MS) > 0 ? Number(env.WEBHOOK_TIMEOUT_MS) : DEFAULT_WEBHOOK_TIMEOUT_MS;
  const cooldownMs =
    (Number(env.ALERT_COOLDOWN_SECONDS) > 0 ? Number(env.ALERT_COOLDOWN_SECONDS) : DEFAULT_COOLDOWN_SECONDS) * 1000;

  let result = await probeOnce(
    env.READINESS_URL,
    env.ACCESS_CLIENT_ID,
    env.ACCESS_CLIENT_SECRET,
    timeoutMs,
    fetchImpl
  );

  if (!result.ok && result.retryable) {
    result = await probeOnce(
      env.READINESS_URL,
      env.ACCESS_CLIENT_ID,
      env.ACCESS_CLIENT_SECRET,
      timeoutMs,
      fetchImpl
    );
  }

  const kvEnabled = hasKvBinding(env);
  const prevState = kvEnabled ? await readState(env, timestampIso) : null;
  const signature = buildSignature(result);
  let alertSent = false;
  let eventType = result.ok ? 'OK' : 'INCIDENT';

  if (!kvEnabled) {
    if (!result.ok) {
      alertSent = await sendSanitizedAlert(
        env.ALERT_WEBHOOK_URL,
        {
          service: 'lawoffice-os',
          event: 'HEALTH_ALERT',
          severity: result.severity,
          reason: result.reason,
          operationalStatus: result.operationalStatus,
          components: result.components,
          httpStatus: result.httpStatus,
          observedAt: timestampIso,
          timestamp: timestampIso,
        },
        webhookTimeoutMs,
        fetchImpl
      );
      if (!alertSent) {
        eventType = 'ALERT_DELIVERY_FAILED';
      }
    }
    return {
      ok: result.ok,
      event: eventType,
      severity: result.severity,
      reason: result.reason,
      operationalStatus: result.operationalStatus,
      components: result.components,
      httpStatus: result.httpStatus,
      alertSent,
      timestamp: timestampIso,
    };
  }

  let pendingIncidents = prevState ? prevState.pendingIncidents.map((item) => ({ ...item })) : [];
  let activeIncidentDelivered = prevState ? prevState.activeIncidentDelivered : false;
  let lastDeliveredSignature = prevState?.lastDeliveredSignature || null;
  let lastDeliveredAtMs = prevState?.lastDeliveredAtMs || 0;

  if (!result.ok) {
    const existingIdx = pendingIncidents.findIndex((item) => item.signature === signature);
    const withinCooldown =
      existingIdx === -1 &&
      pendingIncidents.length === 0 &&
      prevState &&
      !prevState.ok &&
      activeIncidentDelivered &&
      lastDeliveredSignature === signature &&
      timestampMs - lastDeliveredAtMs < cooldownMs;

    if (withinCooldown) {
      eventType = 'DEDUPLICATED';
      await writeState(env, {
        schemaVersion: 2,
        ok: false,
        activeIncidentDelivered,
        lastObservedSignature: signature,
        lastObservedAtMs: timestampMs,
        lastDeliveredSignature,
        lastDeliveredAtMs,
        pendingIncidents,
        pendingRecovery: null,
      });
    } else {
      if (existingIdx !== -1) {
        pendingIncidents[existingIdx].lastSeenAt = timestampIso;
      } else {
        pendingIncidents = enqueuePendingIncident(pendingIncidents, {
          signature,
          severity: result.severity,
          reason: result.reason,
          operationalStatus: result.operationalStatus,
          components: result.components,
          httpStatus: result.httpStatus,
          observedAt: timestampIso,
          lastSeenAt: timestampIso,
          attempts: 0,
        });
      }

      let deliveredAny = false;
      let flushFailed = false;
      while (pendingIncidents.length > 0) {
        const item = pendingIncidents[0];
        const sent = await sendSanitizedAlert(
          env.ALERT_WEBHOOK_URL,
          {
            service: 'lawoffice-os',
            event: 'HEALTH_ALERT',
            severity: item.severity,
            reason: item.reason,
            operationalStatus: item.operationalStatus,
            components: item.components,
            httpStatus: item.httpStatus,
            observedAt: item.observedAt,
            timestamp: timestampIso,
          },
          webhookTimeoutMs,
          fetchImpl
        );
        if (sent) {
          pendingIncidents.shift();
          deliveredAny = true;
          activeIncidentDelivered = true;
          lastDeliveredSignature = item.signature;
          lastDeliveredAtMs = timestampMs;
        } else {
          item.attempts += 1;
          flushFailed = true;
          break;
        }
      }

      if (flushFailed) {
        eventType = 'ALERT_DELIVERY_FAILED';
        alertSent = false;
      } else {
        eventType = 'INCIDENT';
        alertSent = deliveredAny;
      }

      await writeState(env, {
        schemaVersion: 2,
        ok: false,
        activeIncidentDelivered,
        lastObservedSignature: signature,
        lastObservedAtMs: timestampMs,
        lastDeliveredSignature,
        lastDeliveredAtMs,
        pendingIncidents,
        pendingRecovery: null,
      });
    }
  } else {
    let flushFailed = false;
    while (pendingIncidents.length > 0) {
      const item = pendingIncidents[0];
      const sent = await sendSanitizedAlert(
        env.ALERT_WEBHOOK_URL,
        {
          service: 'lawoffice-os',
          event: 'HEALTH_ALERT',
          severity: item.severity,
          reason: item.reason,
          operationalStatus: item.operationalStatus,
          components: item.components,
          httpStatus: item.httpStatus,
          observedAt: item.observedAt,
          timestamp: timestampIso,
        },
        webhookTimeoutMs,
        fetchImpl
      );
      if (sent) {
        pendingIncidents.shift();
        activeIncidentDelivered = true;
        lastDeliveredSignature = item.signature;
        lastDeliveredAtMs = timestampMs;
      } else {
        item.attempts += 1;
        flushFailed = true;
        break;
      }
    }

    if (flushFailed) {
      eventType = 'ALERT_DELIVERY_FAILED';
      alertSent = false;
      const pendingRecovery = {
        signature,
        operationalStatus: result.operationalStatus,
        httpStatus: result.httpStatus,
        observedAt: prevState?.pendingRecovery?.observedAt ?? timestampIso,
        attempts: prevState?.pendingRecovery?.attempts ?? 0,
      };
      await writeState(env, {
        schemaVersion: 2,
        ok: false,
        activeIncidentDelivered,
        lastObservedSignature: signature,
        lastObservedAtMs: timestampMs,
        lastDeliveredSignature,
        lastDeliveredAtMs,
        pendingIncidents,
        pendingRecovery,
      });
    } else if ((prevState && !prevState.ok) || activeIncidentDelivered || prevState?.pendingRecovery) {
      const recoveryObservedAt = prevState?.pendingRecovery?.observedAt ?? timestampIso;
      eventType = 'RECOVERY';
      alertSent = await sendSanitizedAlert(
        env.ALERT_WEBHOOK_URL,
        {
          service: 'lawoffice-os',
          event: 'HEALTH_RECOVERY',
          severity: 'info',
          reason: 'RECOVERED',
          operationalStatus: result.operationalStatus,
          components: [],
          httpStatus: result.httpStatus,
          observedAt: recoveryObservedAt,
          timestamp: timestampIso,
        },
        webhookTimeoutMs,
        fetchImpl
      );

      if (alertSent) {
        await writeState(env, {
          schemaVersion: 2,
          ok: true,
          activeIncidentDelivered: false,
          lastObservedSignature: signature,
          lastObservedAtMs: timestampMs,
          lastDeliveredSignature: signature,
          lastDeliveredAtMs: timestampMs,
          pendingIncidents: [],
          pendingRecovery: null,
        });
      } else {
        eventType = 'RECOVERY_DELIVERY_FAILED';
        await writeState(env, {
          schemaVersion: 2,
          ok: true,
          activeIncidentDelivered: true,
          lastObservedSignature: signature,
          lastObservedAtMs: timestampMs,
          lastDeliveredSignature,
          lastDeliveredAtMs,
          pendingIncidents: [],
          pendingRecovery: {
            signature,
            operationalStatus: result.operationalStatus,
            httpStatus: result.httpStatus,
            observedAt: recoveryObservedAt,
            attempts: (prevState?.pendingRecovery?.attempts ?? 0) + 1,
          },
        });
      }
    } else {
      await writeState(env, {
        schemaVersion: 2,
        ok: true,
        activeIncidentDelivered: false,
        lastObservedSignature: signature,
        lastObservedAtMs: timestampMs,
        lastDeliveredSignature,
        lastDeliveredAtMs,
        pendingIncidents: [],
        pendingRecovery: null,
      });
    }
  }

  return {
    ok: result.ok,
    event: eventType,
    severity: result.severity,
    reason: result.reason,
    operationalStatus: result.operationalStatus,
    components: result.components,
    httpStatus: result.httpStatus,
    alertSent,
    timestamp: timestampIso,
  };
}

const healthMonitorWorker = {
  async scheduled(_controller, env, ctx) {
    if (ctx && typeof ctx.waitUntil === 'function') {
      ctx.waitUntil(runHealthCheck(env));
      return;
    }
    await runHealthCheck(env);
  },
};

export default healthMonitorWorker;