const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_WEBHOOK_TIMEOUT_MS = 5_000;
const DEFAULT_COOLDOWN_SECONDS = 1800;
const STATE_KEY = 'lawoffice:health:last_state';

const VALID_TOP_STATUS = new Set(['pass', 'ok', 'fail', 'degraded', 'error']);
const VALID_OP_STATUS = new Set(['ok', 'degraded', 'critical', 'unavailable']);
const VALID_DB_STATUS = new Set(['connected', 'disconnected', 'unavailable', 'error', 'unknown']);
const VALID_WORKER_STATUS = new Set(['ok', 'healthy', 'stale', 'degraded', 'restore_mode', 'unknown']);
const VALID_DISK_STATUS = new Set(['ok', 'healthy', 'warning', 'urgent', 'unknown']);
const VALID_BACKUP_STATUS = new Set(['ok', 'healthy', 'missing', 'stale', 'failed', 'invalid', 'unknown']);

function isNonEmptyString(val) {
  return typeof val === 'string' && val.trim().length > 0;
}

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function hasInvalidNumbers(obj, percentKeys = new Set()) {
  if (!isPlainObject(obj)) return false;
  for (const [key, value] of Object.entries(obj)) {
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) return true;
      if (percentKeys.has(key) && (value < 0 || value > 100)) return true;
    }
  }
  return false;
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
  if (!isPlainObject(body)) {
    return buildFailureResult({
      reason: 'INVALID_JSON_SHAPE',
      operationalStatus: 'unknown',
      components: ['readiness:invalid'],
      httpStatus,
    });
  }

  const topStatus = typeof body.status === 'string' ? body.status : null;
  if (!topStatus || !VALID_TOP_STATUS.has(topStatus)) {
    return buildFailureResult({
      reason: 'INVALID_STATUS_ENUM',
      operationalStatus: 'unknown',
      components: ['readiness:invalid'],
      httpStatus,
    });
  }

  const checks = isPlainObject(body.checks) ? body.checks : null;
  const dbCheck = isPlainObject(checks?.database)
    ? checks.database
    : isPlainObject(body.database)
      ? body.database
      : null;

  if (httpStatus === 503 && topStatus === 'fail' && dbCheck && !checks) {
    const dbStatus503 = typeof dbCheck.status === 'string' ? dbCheck.status : null;
    if (!dbStatus503 || !VALID_DB_STATUS.has(dbStatus503) || hasInvalidNumbers(dbCheck)) {
      return buildFailureResult({
        reason: 'INVALID_COMPONENT_STATUS',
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

  const opStatus = typeof body.operationalStatus === 'string' ? body.operationalStatus : null;
  if (!opStatus || !VALID_OP_STATUS.has(opStatus)) {
    return buildFailureResult({
      reason: 'INVALID_STATUS_ENUM',
      operationalStatus: 'unknown',
      components: ['readiness:invalid'],
      httpStatus,
    });
  }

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

  if (!worker || !disk || !backup || !dbCheck) {
    return buildFailureResult({
      reason: 'MISSING_REQUIRED_CHECKS',
      operationalStatus: 'unknown',
      components: ['readiness:invalid'],
      httpStatus,
    });
  }

  const workerStatus = typeof worker.status === 'string' ? worker.status : null;
  const diskStatus = typeof disk.status === 'string' ? disk.status : null;
  const backupStatus = typeof backup.status === 'string' ? backup.status : null;
  const dbStatus = typeof dbCheck.status === 'string' ? dbCheck.status : null;

  if (
    !workerStatus ||
    !VALID_WORKER_STATUS.has(workerStatus) ||
    !diskStatus ||
    !VALID_DISK_STATUS.has(diskStatus) ||
    !backupStatus ||
    !VALID_BACKUP_STATUS.has(backupStatus) ||
    !dbStatus ||
    !VALID_DB_STATUS.has(dbStatus)
  ) {
    return buildFailureResult({
      reason: 'INVALID_COMPONENT_STATUS',
      operationalStatus: 'unknown',
      components: ['readiness:invalid'],
      httpStatus,
    });
  }

  if (
    hasInvalidNumbers(worker) ||
    hasInvalidNumbers(disk, new Set(['usedPercent', 'percentUsed', 'usedPct', 'maxUsedPercent'])) ||
    hasInvalidNumbers(backup) ||
    hasInvalidNumbers(dbCheck)
  ) {
    return buildFailureResult({
      reason: 'INVALID_METRIC_VALUE',
      operationalStatus: 'unknown',
      components: ['readiness:invalid'],
      httpStatus,
    });
  }

  if (
    httpStatus === 200 &&
    (dbStatus !== 'connected' ||
      typeof dbCheck.latencyMs !== 'number' ||
      !Number.isFinite(dbCheck.latencyMs) ||
      dbCheck.latencyMs < 0)
  ) {
    return buildFailureResult({
      reason: 'INVALID_DATABASE_CHECK',
      operationalStatus: 'unknown',
      components: ['readiness:invalid'],
      httpStatus,
    });
  }

  const badWorker = workerStatus === 'stale' || workerStatus === 'degraded' || workerStatus === 'unknown';
  const badDisk = diskStatus === 'warning' || diskStatus === 'urgent' || diskStatus === 'unknown';
  const badBackup = backupStatus === 'stale' || backupStatus === 'failed' || backupStatus === 'invalid';
  const badDb = dbStatus !== 'connected';

  if (opStatus === 'ok' && (badWorker || badDisk || badBackup || badDb)) {
    return buildFailureResult({
      reason: 'CONTRADICTORY_PAYLOAD',
      operationalStatus: 'unknown',
      components: ['readiness:invalid'],
      httpStatus,
    });
  }

  const components = [];
  if (badDb) {
    components.push('database:unavailable');
  }
  if (badWorker) {
    components.push(`worker:${workerStatus}`);
  } else if (workerStatus === 'restore_mode') {
    components.push('worker:restore_mode');
  }
  if (badDisk) {
    components.push(`disk:${diskStatus}`);
  }
  if (badBackup || backupStatus === 'missing' || backupStatus === 'unknown') {
    components.push(`backup:${backupStatus}`);
  }

  if (httpStatus === 200 && (topStatus === 'pass' || topStatus === 'ok') && opStatus === 'ok') {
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

  const hasCriticalComponent =
    badDb ||
    diskStatus === 'urgent' ||
    workerStatus === 'stale' ||
    backupStatus === 'failed' ||
    backupStatus === 'invalid' ||
    httpStatus !== 200 ||
    opStatus === 'critical' ||
    opStatus === 'unavailable';

  if (httpStatus === 200 && opStatus === 'degraded') {
    return buildFailureResult({
      severity: hasCriticalComponent ? 'critical' : 'warning',
      reason: 'OPERATIONAL_DEGRADED',
      operationalStatus: 'degraded',
      components: components.length > 0 ? components : ['readiness:degraded'],
      httpStatus,
      retryable: false,
    });
  }

  if (httpStatus === 200 && opStatus === 'critical') {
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
    severity: 'critical',
    reason: httpStatus === 503 ? 'READINESS_UNAVAILABLE' : 'READINESS_FAILED',
    operationalStatus: opStatus,
    components: components.length > 0 ? components : ['readiness:failed'],
    httpStatus,
    retryable: httpStatus >= 500,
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

async function readState(env) {
  if (!env?.STATE_KV?.get) return null;
  try {
    const raw = await env.STATE_KV.get(STATE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : null;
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

  const prevState = await readState(env);
  const signature = buildSignature(result);
  let alertSent = false;
  let eventType = result.ok ? 'OK' : 'INCIDENT';

  if (!result.ok) {
    const hasPendingIncident = prevState?.pendingNotification?.kind === 'INCIDENT';
    const sameDeliveredSignature = prevState?.lastDeliveredSignature === signature;
    const withinCooldown =
      !hasPendingIncident &&
      prevState &&
      !prevState.ok &&
      sameDeliveredSignature &&
      timestampMs - (prevState.lastDeliveredAtMs || 0) < cooldownMs;

    if (!withinCooldown) {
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
          timestamp: timestampIso,
        },
        webhookTimeoutMs,
        fetchImpl
      );

      if (alertSent) {
        await writeState(env, {
          ok: false,
          lastObservedSignature: signature,
          lastObservedAtMs: timestampMs,
          lastDeliveredSignature: signature,
          lastDeliveredAtMs: timestampMs,
          pendingNotification: null,
        });
      } else {
        eventType = 'ALERT_DELIVERY_FAILED';
        const prevAttempts =
          prevState?.pendingNotification?.signature === signature
            ? Number(prevState.pendingNotification.attempts || 0)
            : 0;
        await writeState(env, {
          ok: false,
          lastObservedSignature: signature,
          lastObservedAtMs: timestampMs,
          lastDeliveredSignature: prevState?.lastDeliveredSignature || null,
          lastDeliveredAtMs: prevState?.lastDeliveredAtMs || 0,
          pendingNotification: {
            kind: 'INCIDENT',
            signature,
            severity: result.severity,
            reason: result.reason,
            components: result.components,
            httpStatus: result.httpStatus,
            attempts: prevAttempts + 1,
          },
        });
      }
    } else {
      eventType = 'DEDUPLICATED';
      await writeState(env, {
        ...prevState,
        ok: false,
        lastObservedSignature: signature,
        lastObservedAtMs: timestampMs,
      });
    }
  } else if ((prevState && !prevState.ok) || prevState?.pendingNotification?.kind === 'RECOVERY') {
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
        timestamp: timestampIso,
      },
      webhookTimeoutMs,
      fetchImpl
    );

    if (alertSent) {
      await writeState(env, {
        ok: true,
        lastObservedSignature: signature,
        lastObservedAtMs: timestampMs,
        lastDeliveredSignature: signature,
        lastDeliveredAtMs: timestampMs,
        pendingNotification: null,
      });
    } else {
      eventType = 'RECOVERY_DELIVERY_FAILED';
      const prevAttempts =
        prevState?.pendingNotification?.kind === 'RECOVERY'
          ? Number(prevState.pendingNotification.attempts || 0)
          : 0;
      await writeState(env, {
        ok: true,
        lastObservedSignature: signature,
        lastObservedAtMs: timestampMs,
        lastDeliveredSignature: prevState?.lastDeliveredSignature || null,
        lastDeliveredAtMs: prevState?.lastDeliveredAtMs || 0,
        pendingNotification: {
          kind: 'RECOVERY',
          signature,
          severity: 'info',
          reason: 'RECOVERED',
          components: [],
          httpStatus: result.httpStatus,
          attempts: prevAttempts + 1,
        },
      });
    }
  } else {
    await writeState(env, {
      ok: true,
      lastObservedSignature: signature,
      lastObservedAtMs: timestampMs,
      lastDeliveredSignature: prevState?.lastDeliveredSignature || null,
      lastDeliveredAtMs: prevState?.lastDeliveredAtMs || 0,
      pendingNotification: null,
    });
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