const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_COOLDOWN_SECONDS = 1800;
const STATE_KEY = 'lawoffice:health:last_state';

function isNonEmptyString(val) {
  return typeof val === 'string' && val.trim().length > 0;
}

function classifyPayload(httpStatus, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return {
      ok: false,
      severity: 'critical',
      reason: 'INVALID_JSON_SHAPE',
      operationalStatus: 'unknown',
    };
  }

  const status = typeof body.status === 'string' ? body.status : 'unknown';
  const operationalStatus =
    typeof body.operationalStatus === 'string' ? body.operationalStatus : 'unknown';
  const checks = body.checks && typeof body.checks === 'object' ? body.checks : null;

  if (!checks) {
    return {
      ok: false,
      severity: 'critical',
      reason: 'MISSING_CHECKS_OBJECT',
      operationalStatus,
    };
  }

  if (httpStatus === 200 && (status === 'pass' || status === 'ok') && operationalStatus === 'ok') {
    return {
      ok: true,
      severity: 'info',
      reason: 'OK',
      operationalStatus,
    };
  }

  if (httpStatus === 200 && operationalStatus === 'degraded') {
    return {
      ok: false,
      severity: 'warning',
      reason: 'OPERATIONAL_DEGRADED',
      operationalStatus,
    };
  }

  return {
    ok: false,
    severity: 'critical',
    reason: httpStatus === 503 ? 'READINESS_UNAVAILABLE' : 'READINESS_FAILED',
    operationalStatus,
  };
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
      return {
        ok: false,
        retryable: false,
        severity: 'critical',
        httpStatus: response.status,
        reason: 'ACCESS_LOGIN_REDIRECT',
        operationalStatus: 'unknown',
      };
    }

    if (response.status === 401 || response.status === 403) {
      return {
        ok: false,
        retryable: false,
        severity: 'critical',
        httpStatus: response.status,
        reason: 'ACCESS_DENIED',
        operationalStatus: 'unknown',
      };
    }

    const contentType = (response.headers?.get?.('content-type') || '').toLowerCase();
    const rawText = await response.text();
    if (contentType.includes('text/html') || rawText.trimStart().startsWith('<')) {
      return {
        ok: false,
        retryable: false,
        severity: 'critical',
        httpStatus: response.status,
        reason: 'UNEXPECTED_HTML_RESPONSE',
        operationalStatus: 'unknown',
      };
    }

    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return {
        ok: false,
        retryable: false,
        severity: 'critical',
        httpStatus: response.status,
        reason: 'INVALID_JSON_RESPONSE',
        operationalStatus: 'unknown',
      };
    }

    const classified = classifyPayload(response.status, parsed);
    return {
      ...classified,
      retryable: response.status >= 500,
      httpStatus: response.status,
    };
  } catch (err) {
    const isAbort = err && typeof err === 'object' && err.name === 'AbortError';
    return {
      ok: false,
      retryable: true,
      severity: 'critical',
      httpStatus: 0,
      reason: isAbort ? 'TIMEOUT' : 'NETWORK_ERROR',
      operationalStatus: 'unknown',
    };
  } finally {
    clearTimeout(timer);
  }
}

async function readState(env) {
  if (!env?.STATE_KV?.get) return null;
  try {
    const raw = await env.STATE_KV.get(STATE_KEY);
    return raw ? JSON.parse(raw) : null;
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

async function sendSanitizedAlert(webhookUrl, payload, fetchImpl) {
  if (!isNonEmptyString(webhookUrl)) return false;
  try {
    const res = await fetchImpl(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return Boolean(res && res.ok);
  } catch {
    return false;
  }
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

  const timeoutMs = Number(env.REQUEST_TIMEOUT_MS) > 0 ? Number(env.REQUEST_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;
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
  const incidentKey = `${result.reason}:${result.operationalStatus}:${result.httpStatus}`;
  let alertSent = false;
  let eventType = result.ok ? 'OK' : 'INCIDENT';

  if (!result.ok) {
    const sameIncident = prevState && !prevState.ok && prevState.incidentKey === incidentKey;
    const withinCooldown = sameIncident && timestampMs - (prevState.lastAlertAtMs || 0) < cooldownMs;

    if (!withinCooldown) {
      alertSent = await sendSanitizedAlert(
        env.ALERT_WEBHOOK_URL,
        {
          service: 'lawoffice-os',
          event: 'HEALTH_ALERT',
          severity: result.severity,
          reason: result.reason,
          operationalStatus: result.operationalStatus,
          httpStatus: result.httpStatus,
          timestamp: timestampIso,
        },
        fetchImpl
      );
      await writeState(env, {
        ok: false,
        incidentKey,
        lastAlertAtMs: timestampMs,
      });
    } else {
      eventType = 'DEDUPLICATED';
    }
  } else if (prevState && !prevState.ok) {
    eventType = 'RECOVERY';
    alertSent = await sendSanitizedAlert(
      env.ALERT_WEBHOOK_URL,
      {
        service: 'lawoffice-os',
        event: 'HEALTH_RECOVERY',
        severity: 'info',
        reason: 'RECOVERED',
        operationalStatus: result.operationalStatus,
        httpStatus: result.httpStatus,
        timestamp: timestampIso,
      },
      fetchImpl
    );
    await writeState(env, {
      ok: true,
      incidentKey: null,
      lastAlertAtMs: timestampMs,
    });
  } else {
    await writeState(env, {
      ok: true,
      incidentKey: null,
      lastAlertAtMs: prevState?.lastAlertAtMs || 0,
    });
  }

  return {
    ok: result.ok,
    event: eventType,
    severity: result.severity,
    reason: result.reason,
    operationalStatus: result.operationalStatus,
    httpStatus: result.httpStatus,
    alertSent,
    timestamp: timestampIso,
  };
}

const healthMonitorWorker = {
  async scheduled(_controller, env) {
    await runHealthCheck(env);
  },
};

export default healthMonitorWorker;