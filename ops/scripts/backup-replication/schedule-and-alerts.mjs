#!/usr/bin/env node
import {
  createCodedError,
  evaluateTargetFreshness,
  parseStrictIsoTimestamp,
  redactReplicationSecrets,
  resolveEffectiveRestoreMode,
} from './common.mjs';

export const CAIRO_TIMEZONE = 'Africa/Cairo';

const SCHEDULE_DEFINITIONS = Object.freeze({
  local_6h: { hours: [0, 6, 12, 18], windowWidth: 6 },
  windows_lan_6h: { hours: [0, 6, 12, 18], windowWidth: 6 },
  oci_daily: { hours: [2], windowWidth: 24 },
  drive_worker_daily: { hours: [3], windowEndHour: 5, windowWidth: 24 },
});

function getCairoParts(utcInstant) {
  const date = parseStrictIsoTimestamp(utcInstant, 'utcInstant');
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone: CAIRO_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const map = {};
  for (const part of fmt.formatToParts(date)) {
    if (part.type !== 'literal') map[part.type] = part.value;
  }
  const hour = Number(map.hour === '24' ? '0' : map.hour);
  return {
    utcIso: date.toISOString(),
    cairoDate: `${map.year}-${map.month}-${map.day}`,
    hour,
    minute: Number(map.minute),
    second: Number(map.second),
  };
}

export function getCairoScheduleSlot(utcInstant, scheduleKind = 'local_6h') {
  const def = SCHEDULE_DEFINITIONS[scheduleKind];
  if (!def) {
    throw createCodedError(
      'INVALID_SCHEDULE_KIND',
      `unknown scheduleKind "${String(scheduleKind)}"; allowed: ${Object.keys(SCHEDULE_DEFINITIONS).join(', ')}`
    );
  }
  const parts = getCairoParts(utcInstant);
  let matchedHour = def.hours[0];
  for (const h of def.hours) {
    if (parts.hour >= h) matchedHour = h;
  }
  const slotHourLabel = String(matchedHour).padStart(2, '0');
  const slotId = `${parts.cairoDate}#${scheduleKind}#slot-${slotHourLabel}`;
  const inPreferredWindow = def.windowEndHour !== undefined
    ? (parts.hour >= def.hours[0] && parts.hour <= def.windowEndHour)
    : (parts.hour === matchedHour);

  return {
    scheduleKind,
    timezone: CAIRO_TIMEZONE,
    utcIso: parts.utcIso,
    cairoDate: parts.cairoDate,
    cairoHour: parts.hour,
    cairoMinute: parts.minute,
    slotHour: matchedHour,
    slotId,
    inPreferredWindow,
  };
}

export function evaluateScheduleDue({
  utcNow = new Date().toISOString(),
  scheduleKind = 'local_6h',
  completedSlotIds = [],
  inProgressSlotId = null,
} = {}) {
  const slot = getCairoScheduleSlot(utcNow, scheduleKind);
  const doneSet = new Set(Array.isArray(completedSlotIds) ? completedSlotIds : []);
  if (doneSet.has(slot.slotId)) {
    return { due: false, reason: 'SLOT_ALREADY_COMPLETED', slot };
  }
  if (inProgressSlotId && inProgressSlotId === slot.slotId) {
    return { due: false, reason: 'SLOT_IN_PROGRESS', slot };
  }
  return { due: true, reason: 'SLOT_DUE', slot };
}

export function evaluateReplicationAlerts({
  ledger = null,
  budgetResult = null,
  driveAuthStatus = null,
  now = new Date().toISOString(),
  maxAgeHours = 24,
  cooldownSeconds = 1800,
  alertState = {},
} = {}) {
  const nowDate = parseStrictIsoTimestamp(now, 'now');
  const nowMs = nowDate.getTime();
  const activeBefore = new Set(Array.isArray(alertState.activeCodes) ? alertState.activeCodes : []);
  const lastSent = { ...(alertState.lastSentByCode ?? {}) };

  const rawAlerts = [];
  if (ledger?.targets) {
    const localFresh = evaluateTargetFreshness(ledger, 'local', { now: nowDate, maxAgeHours });
    if (localFresh.stale) {
      rawAlerts.push({
        code: 'BACKUP_AGE_OVER_24H',
        target: 'local',
        generationId: ledger.targets.local.lastGenerationId ?? null,
        timestampUtc: nowDate.toISOString(),
      });
    }
    for (const target of ['windows_lan', 'oci_object_storage', 'google_drive']) {
      const rec = ledger.targets[target];
      if (!rec) continue;
      if (rec.lastStatus === 'FAILED') {
        rawAlerts.push({
          code: 'REPLICA_DELIVERY_FAILED',
          target,
          generationId: rec.lastGenerationId ?? null,
          errorCode: rec.errorCode ?? null,
          timestampUtc: nowDate.toISOString(),
        });
      }
      if (rec.lastStatus === 'INTEGRITY_BLOCKED' || rec.currentHealth === 'INTEGRITY_BLOCKED') {
        rawAlerts.push({
          code: 'REPLICA_INTEGRITY_BLOCKED',
          target,
          generationId: rec.lastGenerationId ?? null,
          errorCode: rec.errorCode ?? 'INTEGRITY_BLOCKED',
          timestampUtc: nowDate.toISOString(),
        });
      } else if (rec.currentHealth === 'DEGRADED') {
        rawAlerts.push({
          code: 'REPLICA_DEGRADED',
          target,
          generationId: rec.lastGenerationId ?? null,
          errorCode: rec.errorCode ?? 'DEGRADED',
          timestampUtc: nowDate.toISOString(),
        });
      }
      const fresh = evaluateTargetFreshness(ledger, target, { now: nowDate, maxAgeHours });
      if (fresh.stale && rec.lastDeliveredAt !== null) {
        rawAlerts.push({
          code: 'REPLICA_STALE',
          target,
          generationId: rec.lastGenerationId ?? null,
          timestampUtc: nowDate.toISOString(),
        });
      }
    }
  }

  if (budgetResult && budgetResult.allowed === false && String(budgetResult.errorCode || '').startsWith('BUDGET_')) {
    rawAlerts.push({
      code: 'CAPACITY_CEILING_EXCEEDED',
      target: 'oci_object_storage',
      errorCode: budgetResult.errorCode,
      generationId: null,
      timestampUtc: nowDate.toISOString(),
    });
  }

  if (driveAuthStatus === 'AUTH_REVOKED') {
    rawAlerts.push({
      code: 'DRIVE_AUTH_REVOKED',
      target: 'google_drive',
      errorCode: 'AUTH_REVOKED',
      generationId: null,
      timestampUtc: nowDate.toISOString(),
    });
  }

  const activeNow = new Set(rawAlerts.map((a) => `${a.code}:${a.target}`));
  const toSend = [];
  for (const alert of rawAlerts) {
    const key = `${alert.code}:${alert.target}`;
    const prevMs = lastSent[key] ? Date.parse(lastSent[key]) : 0;
    if (!activeBefore.has(key) || (nowMs - prevMs) >= cooldownSeconds * 1000) {
      toSend.push(alert);
      lastSent[key] = nowDate.toISOString();
    }
  }

  // Recovery notification when all previously active alerts clear
  if (activeBefore.size > 0 && activeNow.size === 0) {
    toSend.push({
      code: 'REPLICATION_RECOVERED',
      target: 'all',
      generationId: null,
      timestampUtc: nowDate.toISOString(),
    });
  }

  return {
    alerts: rawAlerts,
    toSend,
    nextAlertState: {
      activeCodes: Array.from(activeNow).sort(),
      lastSentByCode: lastSent,
    },
  };
}

function formatSanitizedTelegramText(alert) {
  const parts = [
    `LawOffice Backup Alert: ${String(alert.code || 'UNKNOWN').replace(/[^A-Z0-9_.-]/g, '')}`,
    `target=${String(alert.target || 'unknown').replace(/[^a-z0-9_-]/gi, '')}`,
  ];
  if (alert.generationId && /^gen-\d{8}T\d{6}Z-[0-9a-f]{8}$/.test(alert.generationId)) {
    parts.push(`gen=${alert.generationId}`);
  }
  if (alert.errorCode && /^[A-Z0-9_.-]{1,64}$/.test(alert.errorCode)) {
    parts.push(`reason=${alert.errorCode}`);
  }
  parts.push(`at=${alert.timestampUtc || new Date().toISOString()}`);
  return parts.join(' | ');
}

export async function sendTelegramAlert({
  alert,
  env = process.env,
  fetchImpl = globalThis.fetch,
  telegramApiBaseUrl = 'https://api.telegram.org',
} = {}) {
  const restore = resolveEffectiveRestoreMode({ env });
  if (restore.effective) {
    throw createCodedError('RESTORE_MODE_ACTIVE', 'Telegram alerts are blocked while RESTORE_MODE=true');
  }
  if (String(env?.TELEGRAM_ALERTS_ENABLED || '').trim().toLowerCase() !== 'true') {
    return { sent: false, reason: 'TELEGRAM_ALERTS_DISABLED' };
  }
  const botToken = String(env?.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = String(env?.TELEGRAM_CHAT_ID || '').trim();
  if (!botToken || !chatId) {
    throw createCodedError('TELEGRAM_CONFIG_MISSING', 'TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are required when enabled');
  }
  const text = formatSanitizedTelegramText(alert ?? {});
  const url = `${String(telegramApiBaseUrl).replace(/\/+$/, '')}/bot${botToken}/sendMessage`;
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
    });
  } catch (err) {
    throw createCodedError(
      'TELEGRAM_SEND_FAILED',
      redactReplicationSecrets(err instanceof Error ? err.message : String(err), [botToken, chatId])
    );
  }
  if (!res.ok) {
    throw createCodedError('TELEGRAM_SEND_FAILED', `Telegram API returned HTTP ${res.status}`);
  }
  return { sent: true, status: res.status, code: alert?.code ?? null, target: alert?.target ?? null };
}

export function parseCronField(field, min, max) {
  if (typeof field !== 'string' || !field.trim()) {
    throw createCodedError('INVALID_CRON_EXPRESSION', `empty cron field`);
  }
  const values = new Set();
  for (const part of field.trim().split(',')) {
    const [rangePart, stepRaw] = part.trim().split('/');
    const step = stepRaw !== undefined ? Number(stepRaw) : 1;
    if (!Number.isInteger(step) || step < 1) {
      throw createCodedError('INVALID_CRON_EXPRESSION', `invalid cron step "${part}"`);
    }
    let start = min;
    let end = max;
    if (rangePart !== '*') {
      if (rangePart.includes('-')) {
        const [a, b] = rangePart.split('-').map(Number);
        if (!Number.isInteger(a) || !Number.isInteger(b) || a < min || b > max || a > b) {
          throw createCodedError('INVALID_CRON_EXPRESSION', `invalid cron range "${part}"`);
        }
        start = a;
        end = b;
      } else {
        const n = Number(rangePart);
        if (!Number.isInteger(n) || n < min || n > max) {
          throw createCodedError('INVALID_CRON_EXPRESSION', `invalid cron value "${part}"`);
        }
        start = n;
        end = stepRaw !== undefined ? max : n;
      }
    }
    for (let v = start; v <= end; v += step) values.add(v);
  }
  return values;
}

export function matchesCronExpression(cronExpr, utcDate) {
  if (typeof cronExpr !== 'string') {
    throw createCodedError('INVALID_CRON_EXPRESSION', 'cronExpr must be a string');
  }
  const fields = cronExpr.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw createCodedError('INVALID_CRON_EXPRESSION', `expected 5-field cron expression, got "${cronExpr}"`);
  }
  const d = parseStrictIsoTimestamp(utcDate, 'utcDate');
  const mins = parseCronField(fields[0], 0, 59);
  const hours = parseCronField(fields[1], 0, 23);
  const dom = parseCronField(fields[2], 1, 31);
  const months = parseCronField(fields[3], 1, 12);
  const dow = parseCronField(fields[4], 0, 6);
  return (
    mins.has(d.getUTCMinutes()) &&
    hours.has(d.getUTCHours()) &&
    dom.has(d.getUTCDate()) &&
    months.has(d.getUTCMonth() + 1) &&
    dow.has(d.getUTCDay())
  );
}

export function evaluateDriveContinuationWindow({
  utcDate = new Date().toISOString(),
  primaryCron = '*/5 0-3 * * *',
  catchUpCron = '15 4-23 * * *',
} = {}) {
  const d = parseStrictIsoTimestamp(utcDate, 'utcDate');
  const cairo = getCairoParts(d);
  const primaryMatch = matchesCronExpression(primaryCron, d);
  const catchUpMatch = matchesCronExpression(catchUpCron, d);
  return {
    utcIso: d.toISOString(),
    cairoDate: cairo.cairoDate,
    cairoHour: cairo.hour,
    cairoMinute: cairo.minute,
    inCairoPreferredWindow: cairo.hour >= 3 && cairo.hour <= 5,
    primaryMatch,
    catchUpMatch,
    triggered: primaryMatch || catchUpMatch,
    triggerKind: primaryMatch ? 'PRIMARY' : catchUpMatch ? 'CATCH_UP' : 'NONE',
  };
}
