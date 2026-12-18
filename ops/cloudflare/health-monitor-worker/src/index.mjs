const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_WEBHOOK_TIMEOUT_MS = 5_000;
const DEFAULT_COOLDOWN_SECONDS = 1800;
const STATE_KEY = 'lawoffice:health:last_state';
const MAX_PENDING_INCIDENTS = 5;

export const MAX_OBSERVATION_AGE_MS = 180_000;
export const MAX_OBSERVATION_FUTURE_SKEW_MS = 60_000;
export const MAX_VALID_ISO_EPOCH_MS = Date.UTC(9999, 11, 31, 23, 59, 59, 999);

export function isValidRepresentableEpochMs(val) {
  return (
    typeof val === 'number' &&
    Number.isFinite(val) &&
    val >= 0 &&
    val <= MAX_VALID_ISO_EPOCH_MS
  );
}

export function safeEpochMsToIso(val, fallbackIso) {
  if (!isValidRepresentableEpochMs(val) || val === 0) {
    return fallbackIso;
  }
  try {
    const iso = new Date(val).toISOString();
    return isValidIsoTimestamp(iso) ? iso : fallbackIso;
  } catch {
    return fallbackIso;
  }
}

const ISO_WITH_TZ_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

const VALID_OP_STATUS = new Set(['ok', 'degraded', 'critical']);
const VALID_ALERT_SEVERITIES = new Set(['warning', 'critical']);
const VALID_ALERT_REASONS = new Set([
  'INVALID_JSON_SHAPE',
  'INVALID_TIMESTAMP',
  'STALE_OBSERVATION_TIMESTAMP',
  'FUTURE_OBSERVATION_TIMESTAMP',
  'INVALID_STATUS_ENUM',
  'INVALID_COMPONENT_STATUS',
  'INVALID_DATABASE_CHECK',
  'MISSING_CHECKS_OBJECT',
  'MISSING_REQUIRED_CHECKS',
  'INVALID_POLICY_METADATA',
  'INVALID_METRIC_VALUE',
  'CONTRADICTORY_PAYLOAD',
  'READINESS_UNAVAILABLE',
  'READINESS_FAILED',
  'OPERATIONAL_CRITICAL',
  'OPERATIONAL_DEGRADED',
  'ACCESS_LOGIN_REDIRECT',
  'ACCESS_DENIED',
  'UNEXPECTED_HTML_RESPONSE',
  'INVALID_JSON_RESPONSE',
  'TIMEOUT',
  'NETWORK_ERROR',
  'ALERT_QUEUE_OVERFLOW',
  'STATE_CORRUPT',
  'STATE_INVALID_ENTRY',
]);
const VALID_ALERT_OP_STATUSES = new Set(['degraded', 'critical', 'unavailable', 'unknown']);
const VALID_COMPONENTS = new Set([
  'database:unavailable',
  'worker:stale',
  'worker:degraded',
  'worker:unknown',
  'worker:restore_mode',
  'disk:warning',
  'disk:urgent',
  'disk:unknown',
  'backup:stale',
  'backup:failed',
  'backup:invalid',
  'backup:unknown',
  'access:redirect',
  'access:denied',
  'readiness:html',
  'readiness:invalid',
  'readiness:failed',
  'readiness:timeout',
  'readiness:network',
  'readiness:critical',
  'readiness:degraded',
  'monitor:queue_overflow',
  'monitor:state_corrupt',
  'monitor:state_unavailable',
]);
const HIGH_PRIORITY_CRITICAL_COMPONENTS = new Set([
  'disk:urgent',
  'backup:failed',
  'database:unavailable',
  'backup:invalid',
]);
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
  if (typeof val !== 'string' || val.length > 40 || !ISO_WITH_TZ_RE.test(val)) {
    return false;
  }
  const year = Number(val.slice(0, 4));
  const month = Number(val.slice(5, 7));
  const day = Number(val.slice(8, 10));
  const hour = Number(val.slice(11, 13));
  const minute = Number(val.slice(14, 16));
  const second = Number(val.slice(17, 19));

  const utcCheck = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    utcCheck.getUTCFullYear() !== year ||
    utcCheck.getUTCMonth() !== month - 1 ||
    utcCheck.getUTCDate() !== day ||
    utcCheck.getUTCHours() !== hour ||
    utcCheck.getUTCMinutes() !== minute ||
    utcCheck.getUTCSeconds() !== second
  ) {
    return false;
  }

  if (!val.endsWith('Z')) {
    const tzSignIdx = Math.max(val.lastIndexOf('+'), val.lastIndexOf('-'));
    const tzHour = Number(val.slice(tzSignIdx + 1, tzSignIdx + 3));
    const tzMin = Number(val.slice(tzSignIdx + 4, tzSignIdx + 6));
    if (tzHour > 23 || tzMin > 59) {
      return false;
    }
  }

  return Number.isFinite(Date.parse(val));
}

function isValidHttpStatus(val) {
  return typeof val === 'number' && Number.isInteger(val) && (val === 0 || (val >= 100 && val <= 599));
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

export function validateReadinessPayload(httpStatus, body, nowMs = Date.now()) {
  if (!isPlainObject(body) || body.check !== 'readiness') {
    return buildFailureResult({
      reason: 'INVALID_JSON_SHAPE',
      operationalStatus: 'unknown',
      components: ['readiness:invalid'],
      httpStatus,
    });
  }

  if (!Number.isFinite(nowMs) || !isValidIsoTimestamp(body.timestamp)) {
    return buildFailureResult({
      reason: 'INVALID_TIMESTAMP',
      operationalStatus: 'unknown',
      components: ['readiness:invalid'],
      httpStatus,
    });
  }

  const obsMs = Date.parse(body.timestamp);
  const ageMs = nowMs - obsMs;
  if (ageMs > MAX_OBSERVATION_AGE_MS) {
    return buildFailureResult({
      severity: 'critical',
      reason: 'STALE_OBSERVATION_TIMESTAMP',
      operationalStatus: 'unknown',
      components: ['readiness:invalid'],
      httpStatus,
    });
  }
  if (ageMs < -MAX_OBSERVATION_FUTURE_SKEW_MS) {
    return buildFailureResult({
      severity: 'critical',
      reason: 'FUTURE_OBSERVATION_TIMESTAMP',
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

async function probeOnce(readinessUrl, clientId, clientSecret, timeoutMs, nowMs, fetchImpl) {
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

    return validateReadinessPayload(response.status, parsed, nowMs);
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

function sanitizeCanonicalSignature(sig) {
  if (typeof sig !== 'string' || sig.length === 0 || sig.length > 512) return null;
  if (sig === 'OK|info||200') return 'OK|info||200';
  const parts = sig.split('|');
  if (parts.length !== 4) return null;
  const [reason, severity, componentsStr, httpStatusStr] = parts;
  if (!VALID_ALERT_REASONS.has(reason) || !VALID_ALERT_SEVERITIES.has(severity)) {
    return null;
  }
  if (componentsStr.length === 0) return null;
  const rawComponents = componentsStr.split(',');
  if (rawComponents.some((c) => !VALID_COMPONENTS.has(c))) {
    return null;
  }
  if (!/^(?:0|[1-5]\d{2})$/.test(httpStatusStr)) {
    return null;
  }
  const httpStatus = Number(httpStatusStr);
  if (!isValidHttpStatus(httpStatus)) {
    return null;
  }
  const canonicalComponents = [...new Set(rawComponents)].sort().join(',');
  return `${reason}|${severity}|${canonicalComponents}|${httpStatus}`;
}

function normalizePendingIncident(item, fallbackIso) {
  if (!isPlainObject(item)) {
    const fixed = {
      severity: 'warning',
      reason: 'STATE_INVALID_ENTRY',
      operationalStatus: 'unknown',
      components: ['monitor:state_corrupt'],
      httpStatus: 0,
      observedAt: fallbackIso,
      lastSeenAt: fallbackIso,
      attempts: 0,
    };
    return { ...fixed, signature: buildSignature(fixed) };
  }

  const reason =
    typeof item.reason === 'string' && VALID_ALERT_REASONS.has(item.reason)
      ? item.reason
      : 'STATE_INVALID_ENTRY';
  const severity =
    typeof item.severity === 'string' && VALID_ALERT_SEVERITIES.has(item.severity)
      ? item.severity
      : 'critical';
  const operationalStatus =
    typeof item.operationalStatus === 'string' && VALID_ALERT_OP_STATUSES.has(item.operationalStatus)
      ? item.operationalStatus
      : 'unknown';
  const rawComponents = Array.isArray(item.components)
    ? [...new Set(item.components.filter((c) => typeof c === 'string' && VALID_COMPONENTS.has(c)))].sort()
    : [];
  const components = rawComponents.length > 0 ? rawComponents : ['monitor:state_corrupt'];
  const httpStatus = isValidHttpStatus(item.httpStatus) ? item.httpStatus : 0;
  const observedAt = isValidIsoTimestamp(item.observedAt) ? item.observedAt : fallbackIso;
  const lastSeenAt = isValidIsoTimestamp(item.lastSeenAt) ? item.lastSeenAt : fallbackIso;
  const attempts = isIntInRange(item.attempts, 0, 1_000_000) ? item.attempts : 0;

  return {
    signature: buildSignature({ reason, severity, components, httpStatus }),
    severity,
    reason,
    operationalStatus,
    components,
    httpStatus,
    observedAt,
    lastSeenAt,
    attempts,
  };
}

function normalizePendingRecovery(item, fallbackIso) {
  if (!isPlainObject(item)) return null;
  return {
    signature: 'OK|info||200',
    operationalStatus: 'ok',
    httpStatus: 200,
    observedAt: isValidIsoTimestamp(item.observedAt) ? item.observedAt : fallbackIso,
    attempts: isIntInRange(item.attempts, 0, 1_000_000) ? item.attempts : 0,
  };
}

function validateAndNormalizeLegacyPendingRecovery(raw, pn, fallbackIso) {
  if (raw.ok !== true) return null;
  if (
    raw.lastObservedSignature !== undefined &&
    raw.lastObservedSignature !== null &&
    raw.lastObservedSignature !== 'OK|info||200'
  ) {
    return null;
  }
  if (raw.lastObservedAtMs !== undefined && !isValidRepresentableEpochMs(raw.lastObservedAtMs)) {
    return null;
  }
  if (pn.signature !== 'OK|info||200') return null;
  if (pn.httpStatus !== 200) return null;
  if (!isIntInRange(pn.attempts, 1, 1_000_000)) return null;
  if (pn.severity !== undefined && pn.severity !== 'info') return null;
  if (pn.reason !== undefined && pn.reason !== 'RECOVERED') return null;
  if (pn.operationalStatus !== undefined && pn.operationalStatus !== 'ok') return null;
  if (pn.components !== undefined && (!Array.isArray(pn.components) || pn.components.length !== 0)) {
    return null;
  }
  if (pn.observedAt !== undefined && !isValidIsoTimestamp(pn.observedAt)) return null;

  return {
    signature: 'OK|info||200',
    operationalStatus: 'ok',
    httpStatus: 200,
    observedAt: pn.observedAt ?? fallbackIso,
    attempts: pn.attempts,
  };
}

function normalizePendingOverflow(item, fallbackIso) {
  if (item === null || item === undefined) return null;
  if (!isPlainObject(item)) {
    return {
      droppedCount: 1,
      firstDroppedAt: fallbackIso,
      lastDroppedAt: fallbackIso,
      highestSeverity: 'warning',
      reasons: ['STATE_INVALID_ENTRY'],
      components: ['monitor:state_corrupt'],
      attempts: 0,
    };
  }
  const droppedCount = isIntInRange(item.droppedCount, 1, 1_000_000) ? item.droppedCount : 1;
  const firstDroppedAt = isValidIsoTimestamp(item.firstDroppedAt) ? item.firstDroppedAt : fallbackIso;
  const lastDroppedAt = isValidIsoTimestamp(item.lastDroppedAt) ? item.lastDroppedAt : fallbackIso;
  const highestSeverity =
    typeof item.highestSeverity === 'string' && VALID_ALERT_SEVERITIES.has(item.highestSeverity)
      ? item.highestSeverity
      : 'warning';
  const rawReasons = Array.isArray(item.reasons)
    ? [...new Set(item.reasons.filter((r) => typeof r === 'string' && VALID_ALERT_REASONS.has(r)))].sort()
    : [];
  const reasons = rawReasons.length > 0 ? rawReasons : ['STATE_INVALID_ENTRY'];
  const rawComponents = Array.isArray(item.components)
    ? [...new Set(item.components.filter((c) => typeof c === 'string' && VALID_COMPONENTS.has(c)))].sort()
    : [];
  const components = rawComponents.length > 0 ? rawComponents : ['monitor:state_corrupt'];
  const attempts = isIntInRange(item.attempts, 0, 1_000_000) ? item.attempts : 0;

  return {
    droppedCount,
    firstDroppedAt,
    lastDroppedAt,
    highestSeverity,
    reasons,
    components,
    attempts,
  };
}

function foldIntoOverflow(overflow, droppedItem) {
  const droppedObserved = isValidIsoTimestamp(droppedItem.observedAt)
    ? droppedItem.observedAt
    : droppedItem.lastSeenAt;
  const droppedLastSeen = isValidIsoTimestamp(droppedItem.lastSeenAt)
    ? droppedItem.lastSeenAt
    : droppedObserved;

  if (!overflow) {
    return {
      droppedCount: 1,
      firstDroppedAt: droppedObserved,
      lastDroppedAt: droppedLastSeen,
      highestSeverity: droppedItem.severity === 'critical' ? 'critical' : 'warning',
      reasons: [droppedItem.reason],
      components: [...droppedItem.components],
      attempts: 0,
    };
  }

  const firstDroppedAt =
    Date.parse(overflow.firstDroppedAt) <= Date.parse(droppedObserved)
      ? overflow.firstDroppedAt
      : droppedObserved;
  const lastDroppedAt =
    Date.parse(overflow.lastDroppedAt) >= Date.parse(droppedLastSeen)
      ? overflow.lastDroppedAt
      : droppedLastSeen;

  return {
    droppedCount: Math.min(1_000_000, overflow.droppedCount + 1),
    firstDroppedAt,
    lastDroppedAt,
    highestSeverity:
      overflow.highestSeverity === 'critical' || droppedItem.severity === 'critical'
        ? 'critical'
        : 'warning',
    reasons: [...new Set([...overflow.reasons, droppedItem.reason])].sort(),
    components: [...new Set([...overflow.components, ...droppedItem.components])].sort(),
    attempts: overflow.attempts,
  };
}

function enqueuePendingIncident(queue, pendingOverflow, item) {
  const next = queue.map((entry) => ({
    ...entry,
    components: [...entry.components],
  }));
  let nextOverflow = pendingOverflow
    ? {
        ...pendingOverflow,
        reasons: [...pendingOverflow.reasons],
        components: [...pendingOverflow.components],
      }
    : null;

  const existingIdx = next.findIndex((entry) => entry.signature === item.signature);
  if (existingIdx !== -1) {
    if (Date.parse(item.lastSeenAt) >= Date.parse(next[existingIdx].lastSeenAt)) {
      next[existingIdx].lastSeenAt = item.lastSeenAt;
    }
    return { queue: next, pendingOverflow: nextOverflow };
  }

  if (next.length < MAX_PENDING_INCIDENTS) {
    next.push({ ...item, components: [...item.components] });
    return { queue: next, pendingOverflow: nextOverflow };
  }

  // Never evict index 0 (earliest preserved incident). Search indices 1..end.
  let evictIdx = -1;
  for (let i = 1; i < next.length; i += 1) {
    if (next[i].severity !== 'critical') {
      evictIdx = i;
      break;
    }
  }

  if (evictIdx === -1) {
    if (item.severity !== 'critical') {
      nextOverflow = foldIntoOverflow(nextOverflow, item);
      return { queue: next, pendingOverflow: nextOverflow };
    }
    for (let i = 1; i < next.length; i += 1) {
      if (!next[i].components.some((c) => HIGH_PRIORITY_CRITICAL_COMPONENTS.has(c))) {
        evictIdx = i;
        break;
      }
    }
    if (evictIdx === -1) {
      evictIdx = 1;
    }
  }

  const [evicted] = next.splice(evictIdx, 1);
  nextOverflow = foldIntoOverflow(nextOverflow, evicted);
  next.push({ ...item, components: [...item.components] });
  return { queue: next, pendingOverflow: nextOverflow };
}

function normalizeState(raw, fallbackIso) {
  if (!isPlainObject(raw)) return null;

  if (raw.schemaVersion === 2) {
    if (typeof raw.ok !== 'boolean') return null;
    if (!Array.isArray(raw.pendingIncidents)) return null;
    if (
      raw.activeIncidentDelivered !== undefined &&
      typeof raw.activeIncidentDelivered !== 'boolean'
    ) {
      return null;
    }
    if (
      raw.pendingOverflow !== undefined &&
      raw.pendingOverflow !== null &&
      !isPlainObject(raw.pendingOverflow)
    ) {
      return null;
    }
    if (
      raw.pendingRecovery !== undefined &&
      raw.pendingRecovery !== null &&
      !isPlainObject(raw.pendingRecovery)
    ) {
      return null;
    }

    const activeIncidentDelivered =
      raw.activeIncidentDelivered !== undefined ? raw.activeIncidentDelivered : false;

    let queue = [];
    let pendingOverflow = normalizePendingOverflow(raw.pendingOverflow, fallbackIso);
    for (const entry of raw.pendingIncidents) {
      const normalized = normalizePendingIncident(entry, fallbackIso);
      const enqueued = enqueuePendingIncident(queue, pendingOverflow, normalized);
      queue = enqueued.queue;
      pendingOverflow = enqueued.pendingOverflow;
    }

    let pendingRecovery = null;
    if (raw.pendingRecovery !== undefined && raw.pendingRecovery !== null) {
      const hasCredibleJustification =
        activeIncidentDelivered || queue.length > 0 || pendingOverflow !== null;
      if (!hasCredibleJustification) {
        return null;
      }
      pendingRecovery = normalizePendingRecovery(raw.pendingRecovery, fallbackIso);
      if (!pendingRecovery) {
        return null;
      }
    }

    return {
      schemaVersion: 2,
      ok: raw.ok && queue.length === 0 && pendingOverflow === null,
      activeIncidentDelivered,
      lastObservedSignature: sanitizeCanonicalSignature(raw.lastObservedSignature),
      lastObservedAtMs: isValidRepresentableEpochMs(raw.lastObservedAtMs) ? raw.lastObservedAtMs : 0,
      lastDeliveredSignature: sanitizeCanonicalSignature(raw.lastDeliveredSignature),
      lastDeliveredAtMs: isValidRepresentableEpochMs(raw.lastDeliveredAtMs) ? raw.lastDeliveredAtMs : 0,
      pendingIncidents: queue,
      pendingOverflow,
      pendingRecovery,
    };
  }

  if (raw.schemaVersion === undefined || raw.schemaVersion === 1) {
    const hasKnownV1Key =
      'ok' in raw ||
      'pendingNotification' in raw ||
      'lastObservedAtMs' in raw ||
      'lastObservedSignature' in raw ||
      'lastDeliveredSignature' in raw;
    if (!hasKnownV1Key) return null;
    if ('ok' in raw && typeof raw.ok !== 'boolean') return null;

    if (raw.pendingNotification !== undefined && raw.pendingNotification !== null) {
      if (
        !isPlainObject(raw.pendingNotification) ||
        (raw.pendingNotification.kind !== 'INCIDENT' &&
          raw.pendingNotification.kind !== 'RECOVERY')
      ) {
        return null;
      }
    }

    const v1FallbackIso = safeEpochMsToIso(raw.lastObservedAtMs, fallbackIso);

    const pendingIncidents = [];
    let pendingRecovery = null;

    if (isPlainObject(raw.pendingNotification)) {
      const pn = raw.pendingNotification;
      if (pn.kind === 'INCIDENT') {
        pendingIncidents.push(
          normalizePendingIncident(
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
          )
        );
      } else if (pn.kind === 'RECOVERY') {
        pendingRecovery = validateAndNormalizeLegacyPendingRecovery(raw, pn, v1FallbackIso);
        if (!pendingRecovery) {
          return null;
        }
      }
    }

    const lastDeliveredSignature = sanitizeCanonicalSignature(raw.lastDeliveredSignature);
    const activeIncidentDelivered =
      Boolean(pendingRecovery) ||
      (raw.ok === false &&
        Boolean(lastDeliveredSignature) &&
        lastDeliveredSignature !== 'OK|info||200');
    return {
      schemaVersion: 2,
      ok: Boolean(raw.ok) && pendingIncidents.length === 0,
      activeIncidentDelivered,
      lastObservedSignature: sanitizeCanonicalSignature(raw.lastObservedSignature),
      lastObservedAtMs: isValidRepresentableEpochMs(raw.lastObservedAtMs) ? raw.lastObservedAtMs : 0,
      lastDeliveredSignature,
      lastDeliveredAtMs: isValidRepresentableEpochMs(raw.lastDeliveredAtMs) ? raw.lastDeliveredAtMs : 0,
      pendingIncidents,
      pendingOverflow: null,
      pendingRecovery,
    };
  }

  return null;
}

function hasKvBinding(env) {
  return Boolean(env?.STATE_KV?.get && env?.STATE_KV?.put);
}

async function readState(env, fallbackIso) {
  if (!env?.STATE_KV?.get) {
    return { status: 'missing', state: null, errorCode: null };
  }
  let raw;
  try {
    raw = await env.STATE_KV.get(STATE_KEY);
  } catch {
    return { status: 'read_error', state: null, errorCode: 'STATE_READ_FAILED' };
  }
  if (raw === null || raw === undefined) {
    return { status: 'missing', state: null, errorCode: null };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 'corrupt', state: null, errorCode: 'STATE_CORRUPT' };
  }
  if (
    isPlainObject(parsed) &&
    parsed.schemaVersion !== undefined &&
    parsed.schemaVersion !== 1 &&
    parsed.schemaVersion !== 2
  ) {
    return { status: 'corrupt', state: null, errorCode: 'UNKNOWN_STATE_SCHEMA' };
  }
  let state;
  try {
    state = normalizeState(parsed, fallbackIso);
  } catch {
    return { status: 'corrupt', state: null, errorCode: 'STATE_CORRUPT' };
  }
  if (!state) {
    return { status: 'corrupt', state: null, errorCode: 'STATE_CORRUPT' };
  }
  return { status: 'ok', state, errorCode: null };
}

async function writeState(env, state) {
  if (!env?.STATE_KV?.put) {
    return { ok: false, errorCode: 'STATE_WRITE_FAILED' };
  }
  try {
    await env.STATE_KV.put(STATE_KEY, JSON.stringify(state));
    return { ok: true, errorCode: null };
  } catch {
    return { ok: false, errorCode: 'STATE_WRITE_FAILED' };
  }
}

function buildOutboundAlertPayload(item, timestampIso) {
  const severity = VALID_ALERT_SEVERITIES.has(item?.severity) ? item.severity : 'warning';
  const reason = VALID_ALERT_REASONS.has(item?.reason) ? item.reason : 'STATE_INVALID_ENTRY';
  const operationalStatus = VALID_ALERT_OP_STATUSES.has(item?.operationalStatus)
    ? item.operationalStatus
    : 'unknown';
  const validComponents = Array.isArray(item?.components)
    ? [...new Set(item.components.filter((c) => typeof c === 'string' && VALID_COMPONENTS.has(c)))].sort()
    : [];
  const components = validComponents.length > 0 ? validComponents : ['monitor:state_corrupt'];
  const httpStatus = isValidHttpStatus(item?.httpStatus) ? item.httpStatus : 0;
  const observedAt = isValidIsoTimestamp(item?.observedAt) ? item.observedAt : timestampIso;

  return {
    service: 'lawoffice-os',
    event: 'HEALTH_ALERT',
    severity,
    reason,
    operationalStatus,
    components,
    httpStatus,
    observedAt,
    timestamp: timestampIso,
  };
}

function buildOutboundOverflowPayload(overflow, timestampIso) {
  const severity = VALID_ALERT_SEVERITIES.has(overflow?.highestSeverity)
    ? overflow.highestSeverity
    : 'warning';
  const operationalStatus = severity === 'critical' ? 'critical' : 'degraded';
  const validComponents = Array.isArray(overflow?.components)
    ? overflow.components.filter((c) => typeof c === 'string' && VALID_COMPONENTS.has(c))
    : [];
  const components = [...new Set([...validComponents, 'monitor:queue_overflow'])].sort();
  const validReasons = Array.isArray(overflow?.reasons)
    ? [...new Set(overflow.reasons.filter((r) => typeof r === 'string' && VALID_ALERT_REASONS.has(r)))].sort()
    : [];
  const reasons = validReasons.length > 0 ? validReasons : ['STATE_INVALID_ENTRY'];
  const droppedCount = isIntInRange(overflow?.droppedCount, 1, 1_000_000) ? overflow.droppedCount : 1;
  const firstDroppedAt = isValidIsoTimestamp(overflow?.firstDroppedAt)
    ? overflow.firstDroppedAt
    : timestampIso;
  const lastDroppedAt = isValidIsoTimestamp(overflow?.lastDroppedAt)
    ? overflow.lastDroppedAt
    : firstDroppedAt;

  return {
    service: 'lawoffice-os',
    event: 'HEALTH_ALERT',
    severity,
    reason: 'ALERT_QUEUE_OVERFLOW',
    operationalStatus,
    components,
    httpStatus: 0,
    overflow: {
      droppedCount,
      reasons,
      firstDroppedAt,
      lastDroppedAt,
    },
    observedAt: firstDroppedAt,
    timestamp: timestampIso,
  };
}

function buildOutboundRecoveryPayload(operationalStatus, httpStatus, observedAt, timestampIso) {
  return {
    service: 'lawoffice-os',
    event: 'HEALTH_RECOVERY',
    severity: 'info',
    reason: 'RECOVERED',
    operationalStatus: VALID_OP_STATUS.has(operationalStatus) ? operationalStatus : 'ok',
    components: [],
    httpStatus: isValidHttpStatus(httpStatus) ? httpStatus : 200,
    observedAt: isValidIsoTimestamp(observedAt) ? observedAt : timestampIso,
    timestamp: timestampIso,
  };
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

async function drainPendingQueue({
  env,
  pendingIncidents,
  pendingOverflow,
  activeIncidentDelivered,
  lastDeliveredSignature,
  lastDeliveredAtMs,
  timestampIso,
  timestampMs,
  webhookTimeoutMs,
  fetchImpl,
}) {
  let deliveredAny = false;
  let flushFailed = false;
  let nextOverflow = pendingOverflow;
  let nextDelivered = activeIncidentDelivered;
  let nextDeliveredSig = lastDeliveredSignature;
  let nextDeliveredAtMs = lastDeliveredAtMs;

  while (pendingIncidents.length > 0) {
    const item = pendingIncidents[0];
    const sent = await sendSanitizedAlert(
      env.ALERT_WEBHOOK_URL,
      buildOutboundAlertPayload(item, timestampIso),
      webhookTimeoutMs,
      fetchImpl
    );
    if (sent) {
      pendingIncidents.shift();
      deliveredAny = true;
      nextDelivered = true;
      nextDeliveredSig = item.signature;
      nextDeliveredAtMs = timestampMs;
    } else {
      item.attempts += 1;
      flushFailed = true;
      break;
    }
  }

  if (!flushFailed && pendingIncidents.length === 0 && nextOverflow !== null) {
    const sent = await sendSanitizedAlert(
      env.ALERT_WEBHOOK_URL,
      buildOutboundOverflowPayload(nextOverflow, timestampIso),
      webhookTimeoutMs,
      fetchImpl
    );
    if (sent) {
      nextOverflow = null;
      deliveredAny = true;
      nextDelivered = true;
      nextDeliveredAtMs = timestampMs;
    } else {
      nextOverflow.attempts += 1;
      flushFailed = true;
    }
  }

  return {
    pendingOverflow: nextOverflow,
    deliveredAny,
    flushFailed,
    activeIncidentDelivered: nextDelivered,
    lastDeliveredSignature: nextDeliveredSig,
    lastDeliveredAtMs: nextDeliveredAtMs,
  };
}

export async function runHealthCheck(env, fetchImpl = fetch, now = () => Date.now()) {
  const timestampMs = now();
  const timestampIso = Number.isFinite(timestampMs)
    ? new Date(timestampMs).toISOString()
    : new Date(0).toISOString();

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
    timestampMs,
    fetchImpl
  );

  if (!result.ok && result.retryable) {
    result = await probeOnce(
      env.READINESS_URL,
      env.ACCESS_CLIENT_ID,
      env.ACCESS_CLIENT_SECRET,
      timeoutMs,
      timestampMs,
      fetchImpl
    );
  }

  const kvEnabled = hasKvBinding(env);
  const signature = buildSignature(result);
  let alertSent = false;
  let eventType = result.ok ? 'OK' : 'INCIDENT';

  if (!kvEnabled) {
    if (!result.ok) {
      alertSent = await sendSanitizedAlert(
        env.ALERT_WEBHOOK_URL,
        buildOutboundAlertPayload(result, timestampIso),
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

  const readResult = await readState(env, timestampIso);

  if (readResult.status === 'read_error') {
    if (!result.ok) {
      alertSent = await sendSanitizedAlert(
        env.ALERT_WEBHOOK_URL,
        buildOutboundAlertPayload(result, timestampIso),
        webhookTimeoutMs,
        fetchImpl
      );
      return {
        ok: false,
        event: alertSent ? 'INCIDENT' : 'ALERT_DELIVERY_FAILED',
        severity: result.severity,
        reason: result.reason,
        operationalStatus: result.operationalStatus,
        components: result.components,
        httpStatus: result.httpStatus,
        alertSent,
        stateError: 'STATE_READ_FAILED',
        statePersisted: false,
        timestamp: timestampIso,
      };
    }

    return {
      ok: false,
      event: 'STATE_READ_FAILED',
      severity: 'warning',
      reason: 'STATE_READ_FAILED',
      operationalStatus: 'unknown',
      components: ['monitor:state_unavailable'],
      httpStatus: result.httpStatus,
      alertSent: false,
      stateError: 'STATE_READ_FAILED',
      statePersisted: false,
      timestamp: timestampIso,
    };
  }

  if (readResult.status === 'corrupt') {
    if (!result.ok) {
      alertSent = await sendSanitizedAlert(
        env.ALERT_WEBHOOK_URL,
        buildOutboundAlertPayload(result, timestampIso),
        webhookTimeoutMs,
        fetchImpl
      );
      return {
        ok: false,
        event: alertSent ? 'INCIDENT' : 'ALERT_DELIVERY_FAILED',
        severity: result.severity,
        reason: result.reason,
        operationalStatus: result.operationalStatus,
        components: result.components,
        httpStatus: result.httpStatus,
        alertSent,
        stateError: readResult.errorCode,
        statePersisted: false,
        timestamp: timestampIso,
      };
    }

    alertSent = await sendSanitizedAlert(
      env.ALERT_WEBHOOK_URL,
      buildOutboundAlertPayload(
        {
          severity: 'warning',
          reason: 'STATE_CORRUPT',
          operationalStatus: 'unknown',
          components: ['monitor:state_corrupt'],
          httpStatus: 0,
          observedAt: timestampIso,
        },
        timestampIso
      ),
      webhookTimeoutMs,
      fetchImpl
    );
    return {
      ok: false,
      event: 'STATE_CORRUPT',
      severity: 'warning',
      reason: 'STATE_CORRUPT',
      operationalStatus: 'unknown',
      components: ['monitor:state_corrupt'],
      httpStatus: result.httpStatus,
      alertSent,
      stateError: readResult.errorCode,
      statePersisted: false,
      timestamp: timestampIso,
    };
  }

  const prevState = readResult.state;
  let pendingIncidents = prevState
    ? prevState.pendingIncidents.map((item) => ({ ...item, components: [...item.components] }))
    : [];
  let pendingOverflow = prevState?.pendingOverflow
    ? {
        ...prevState.pendingOverflow,
        reasons: [...prevState.pendingOverflow.reasons],
        components: [...prevState.pendingOverflow.components],
      }
    : null;
  let activeIncidentDelivered = prevState ? prevState.activeIncidentDelivered : false;
  let lastDeliveredSignature = prevState?.lastDeliveredSignature || null;
  let lastDeliveredAtMs = prevState?.lastDeliveredAtMs || 0;
  let writeResult = { ok: true, errorCode: null };

  if (!result.ok) {
    const existingIdx = pendingIncidents.findIndex((item) => item.signature === signature);
    const withinCooldown =
      existingIdx === -1 &&
      pendingIncidents.length === 0 &&
      pendingOverflow === null &&
      prevState &&
      !prevState.ok &&
      activeIncidentDelivered &&
      lastDeliveredSignature === signature &&
      timestampMs >= lastDeliveredAtMs &&
      timestampMs - lastDeliveredAtMs < cooldownMs;

    if (withinCooldown) {
      eventType = 'DEDUPLICATED';
      writeResult = await writeState(env, {
        schemaVersion: 2,
        ok: false,
        activeIncidentDelivered,
        lastObservedSignature: signature,
        lastObservedAtMs: timestampMs,
        lastDeliveredSignature,
        lastDeliveredAtMs,
        pendingIncidents,
        pendingOverflow: null,
        pendingRecovery: null,
      });
    } else {
      const enqueued = enqueuePendingIncident(pendingIncidents, pendingOverflow, {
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
      pendingIncidents = enqueued.queue;
      pendingOverflow = enqueued.pendingOverflow;

      const drained = await drainPendingQueue({
        env,
        pendingIncidents,
        pendingOverflow,
        activeIncidentDelivered,
        lastDeliveredSignature,
        lastDeliveredAtMs,
        timestampIso,
        timestampMs,
        webhookTimeoutMs,
        fetchImpl,
      });
      pendingOverflow = drained.pendingOverflow;
      activeIncidentDelivered = drained.activeIncidentDelivered;
      lastDeliveredSignature = drained.lastDeliveredSignature;
      lastDeliveredAtMs = drained.lastDeliveredAtMs;

      if (drained.flushFailed) {
        eventType = 'ALERT_DELIVERY_FAILED';
        alertSent = false;
      } else {
        eventType = 'INCIDENT';
        alertSent = drained.deliveredAny;
      }

      writeResult = await writeState(env, {
        schemaVersion: 2,
        ok: false,
        activeIncidentDelivered,
        lastObservedSignature: signature,
        lastObservedAtMs: timestampMs,
        lastDeliveredSignature,
        lastDeliveredAtMs,
        pendingIncidents,
        pendingOverflow,
        pendingRecovery: null,
      });
    }
  } else {
    const drained = await drainPendingQueue({
      env,
      pendingIncidents,
      pendingOverflow,
      activeIncidentDelivered,
      lastDeliveredSignature,
      lastDeliveredAtMs,
      timestampIso,
      timestampMs,
      webhookTimeoutMs,
      fetchImpl,
    });
    pendingOverflow = drained.pendingOverflow;
    activeIncidentDelivered = drained.activeIncidentDelivered;
    lastDeliveredSignature = drained.lastDeliveredSignature;
    lastDeliveredAtMs = drained.lastDeliveredAtMs;

    if (drained.flushFailed) {
      eventType = 'ALERT_DELIVERY_FAILED';
      alertSent = false;
      const pendingRecovery = {
        signature: 'OK|info||200',
        operationalStatus: 'ok',
        httpStatus: 200,
        observedAt: prevState?.pendingRecovery?.observedAt ?? timestampIso,
        attempts: prevState?.pendingRecovery?.attempts ?? 0,
      };
      writeResult = await writeState(env, {
        schemaVersion: 2,
        ok: false,
        activeIncidentDelivered,
        lastObservedSignature: signature,
        lastObservedAtMs: timestampMs,
        lastDeliveredSignature,
        lastDeliveredAtMs,
        pendingIncidents,
        pendingOverflow,
        pendingRecovery,
      });
    } else if (
      pendingIncidents.length === 0 &&
      pendingOverflow === null &&
      activeIncidentDelivered
    ) {
      const recoveryObservedAt = prevState?.pendingRecovery?.observedAt ?? timestampIso;
      eventType = 'RECOVERY';
      alertSent = await sendSanitizedAlert(
        env.ALERT_WEBHOOK_URL,
        buildOutboundRecoveryPayload(result.operationalStatus, result.httpStatus, recoveryObservedAt, timestampIso),
        webhookTimeoutMs,
        fetchImpl
      );

      if (alertSent) {
        writeResult = await writeState(env, {
          schemaVersion: 2,
          ok: true,
          activeIncidentDelivered: false,
          lastObservedSignature: signature,
          lastObservedAtMs: timestampMs,
          lastDeliveredSignature: signature,
          lastDeliveredAtMs: timestampMs,
          pendingIncidents: [],
          pendingOverflow: null,
          pendingRecovery: null,
        });
      } else {
        eventType = 'RECOVERY_DELIVERY_FAILED';
        writeResult = await writeState(env, {
          schemaVersion: 2,
          ok: true,
          activeIncidentDelivered: true,
          lastObservedSignature: signature,
          lastObservedAtMs: timestampMs,
          lastDeliveredSignature,
          lastDeliveredAtMs,
          pendingIncidents: [],
          pendingOverflow: null,
          pendingRecovery: {
            signature: 'OK|info||200',
            operationalStatus: 'ok',
            httpStatus: 200,
            observedAt: recoveryObservedAt,
            attempts: (prevState?.pendingRecovery?.attempts ?? 0) + 1,
          },
        });
      }
    } else {
      writeResult = await writeState(env, {
        schemaVersion: 2,
        ok: true,
        activeIncidentDelivered: false,
        lastObservedSignature: signature,
        lastObservedAtMs: timestampMs,
        lastDeliveredSignature,
        lastDeliveredAtMs,
        pendingIncidents: [],
        pendingOverflow: null,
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
    statePersisted: writeResult.ok,
    ...(writeResult.errorCode ? { stateError: writeResult.errorCode } : {}),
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