import { describe, expect, it } from 'vitest';
import {
  CalendarValidationError,
  computeCairoReminderInstant,
  CAIRO_TIMEZONE,
} from '@/lib/cairo-date';
import { isWorkerDispatchDisabled, redactErrorMessage } from '@/lib/env';
import {
  computeWorkerHealth,
  selectRescheduledRuleForPendingJob,
  selectRetryScheduleForFailedJob,
} from '@/modules/reminders/reminder-service';
import { selectNextScheduledReminderRule } from '@/modules/reminders/reminder-outbox';
import { reminderError } from '@/modules/reminders/reminder-errors';
import {
  parseQueryBooleanParam,
  parseQueryIntegerParam,
} from '@/modules/scheduling/deadline-http';
import { SchedulingValidationError } from '@/modules/scheduling/hearing-types';
import { computeRetryBackoffMs } from '@/worker/reminder-worker';

function formatCairoWall(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: CAIRO_TIMEZONE,
    calendar: 'gregory',
    numberingSystem: 'latn',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}`;
}

describe('T10 Unit Tests: Cairo Reminder Policy, Redaction, Restore Mode & Backoff', () => {
  it('computes exact Africa/Cairo wall-clock instants across winter, spring DST, autumn DST, and leap years (T10-TC-04)', () => {
    // Winter standard time (UTC+2)
    const winter = computeCairoReminderInstant('2027-02-15', 7, '09:00');
    expect(winter.toISOString()).toBe('2027-02-08T07:00:00.000Z');
    expect(formatCairoWall(winter)).toBe('2027-02-08 09:00');

    // Day before spring DST transition (2027-04-29 is UTC+2)
    const beforeSpringDst = computeCairoReminderInstant('2027-05-06', 7, '09:00');
    expect(beforeSpringDst.toISOString()).toBe('2027-04-29T07:00:00.000Z');
    expect(formatCairoWall(beforeSpringDst)).toBe('2027-04-29 09:00');

    // Spring DST day (2027-04-30 is UTC+3)
    const onSpringDst = computeCairoReminderInstant('2027-05-07', 7, '09:00');
    expect(onSpringDst.toISOString()).toBe('2027-04-30T06:00:00.000Z');
    expect(formatCairoWall(onSpringDst)).toBe('2027-04-30 09:00');

    // Autumn DST transition (2027-10-28 still UTC+3 at 09:00; 2027-10-29 back to UTC+2)
    const onAutumnDstDay = computeCairoReminderInstant('2027-10-29', 1, '09:00');
    expect(onAutumnDstDay.toISOString()).toBe('2027-10-28T06:00:00.000Z');
    expect(formatCairoWall(onAutumnDstDay)).toBe('2027-10-28 09:00');

    const afterAutumnDst = computeCairoReminderInstant('2027-10-29', 0, '09:00');
    expect(afterAutumnDst.toISOString()).toBe('2027-10-29T07:00:00.000Z');
    expect(formatCairoWall(afterAutumnDst)).toBe('2027-10-29 09:00');

    // Leap year boundary
    const leap = computeCairoReminderInstant('2028-03-01', 1, '10:30');
    expect(formatCairoWall(leap)).toBe('2028-02-29 10:30');
  });

  it('rejects invalid day offsets, dates, and reminder times fail-closed', () => {
    expect(() => computeCairoReminderInstant('2027-05-01', -1, '09:00')).toThrow(
      CalendarValidationError
    );
    expect(() => computeCairoReminderInstant('2027-05-01', 366, '09:00')).toThrow(
      CalendarValidationError
    );
    expect(() => computeCairoReminderInstant('2027-05-01', 1.5, '09:00')).toThrow(
      CalendarValidationError
    );
    expect(() => computeCairoReminderInstant('2027-02-29', 1, '09:00')).toThrow(
      CalendarValidationError
    );
    expect(() => computeCairoReminderInstant('2027-05-01', 1, '24:00')).toThrow(
      CalendarValidationError
    );
    expect(() => computeCairoReminderInstant('2027-05-01', 1, 'invalid')).toThrow(
      CalendarValidationError
    );
  });

  it('redacts connection strings, bearer tokens, JWTs, secrets, and raw blobs while bounding length', () => {
    const raw = new Error(
      'DB failed at postgresql://lawuser:TopSecret99@10.0.0.5:5432/lawoffice_prod ' +
        'with Authorization: Bearer sk_live_abcdef1234567890abcdef token=my_secret_value ' +
        'jwt=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456 ' +
        'blob=' +
        'A'.repeat(120)
    );
    const redacted = redactErrorMessage(raw, 220);
    expect(redacted).not.toContain('TopSecret99');
    expect(redacted).not.toContain('sk_live_abcdef');
    expect(redacted).not.toContain('my_secret_value');
    expect(redacted).not.toContain('eyJhbGciOi');
    expect(redacted).not.toContain('A'.repeat(50));
    expect(redacted.length).toBeLessThanOrEqual(220);
  });

  it('evaluates RESTORE_MODE and REMINDER_DISPATCH_DISABLED flags accurately', () => {
    expect(isWorkerDispatchDisabled({})).toBe(false);
    expect(isWorkerDispatchDisabled({ RESTORE_MODE: 'false', REMINDER_DISPATCH_DISABLED: '0' })).toBe(false);
    expect(isWorkerDispatchDisabled({ RESTORE_MODE: 'true' })).toBe(true);
    expect(isWorkerDispatchDisabled({ RESTORE_MODE: '1' })).toBe(true);
    expect(isWorkerDispatchDisabled({ REMINDER_DISPATCH_DISABLED: 'true' })).toBe(true);
    expect(isWorkerDispatchDisabled({ REMINDER_DISPATCH_DISABLED: '1' })).toBe(true);
  });

  it('computes bounded exponential retry backoff delays', () => {
    expect(computeRetryBackoffMs(1, 30_000, 900_000)).toBe(30_000);
    expect(computeRetryBackoffMs(2, 30_000, 900_000)).toBe(60_000);
    expect(computeRetryBackoffMs(3, 30_000, 900_000)).toBe(120_000);
    expect(computeRetryBackoffMs(10, 30_000, 900_000)).toBe(900_000);
  });

  it('redacts Basic credentials, JSON-quoted secrets, and 44-char base64 keys', () => {
    const key256Base64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijk123456=';
    const raw = `Header Authorization: Basic dXNlcjpwYXNz Payload {"password":"My Json Pass","secret":"TopSecretVal"} Key=${key256Base64}`;
    const redacted = redactErrorMessage(raw, 400);
    expect(redacted).not.toContain('dXNlcjpwYXNz');
    expect(redacted).not.toContain('My Json Pass');
    expect(redacted).not.toContain('TopSecretVal');
    expect(redacted).not.toContain(key256Base64);
    expect(redacted).toContain('Basic [REDACTED_TOKEN]');
    expect(redacted).toContain('[REDACTED_KEY]');
  });

  it('computes WorkerHealth states cleanly for NOT_STARTED, STALE, HEALTHY, FAILED, and RESTORE_MODE', () => {
    const now = new Date('2027-06-01T10:00:00.000Z');
    expect(computeWorkerHealth(null, 0, now).status).toBe('NOT_STARTED');

    const healthyHeartbeat = {
      workerId: 'worker-1',
      lastPollAt: new Date(now.getTime() - 60_000),
      lastSuccessAt: new Date(now.getTime() - 60_000),
      lastErrorAt: null,
      lastError: null,
      restoreMode: false,
    };
    expect(computeWorkerHealth(healthyHeartbeat, 0, now).status).toBe('HEALTHY');

    const staleHeartbeat = {
      ...healthyHeartbeat,
      lastPollAt: new Date(now.getTime() - 10 * 60_000),
    };
    expect(computeWorkerHealth(staleHeartbeat, 0, now).status).toBe('STALE');
    expect(computeWorkerHealth(healthyHeartbeat, 1, now).status).toBe('FAILED');
    expect(computeWorkerHealth({ ...healthyHeartbeat, restoreMode: true }, 1, now).status).toBe(
      'RESTORE_MODE'
    );
  });

  it('maps SchedulingValidationError cleanly via reminderError without collapsing to internal error', () => {
    const result = reminderError(
      new SchedulingValidationError('معرف غير صالح.', { limit: 'يجب أن يكون رقماً صحيحاً.' })
    );
    expect(result).toEqual({
      success: false,
      error: 'معرف غير صالح.',
      code: 'VALIDATION_ERROR',
      fieldErrors: { limit: 'يجب أن يكون رقماً صحيحاً.' },
    });
  });

  it('treats empty and whitespace-only values uniformly as undefined in parseQueryIntegerParam and parseQueryBooleanParam', () => {
    const blankParams = new URLSearchParams({
      limit: '',
      page: '   \t ',
      unreadOnly: '',
      archived: '   ',
    });
    expect(parseQueryIntegerParam(blankParams, 'limit')).toBeUndefined();
    expect(parseQueryIntegerParam(blankParams, 'page')).toBeUndefined();
    expect(parseQueryBooleanParam(blankParams, 'unreadOnly')).toBeUndefined();
    expect(parseQueryBooleanParam(blankParams, 'archived')).toBeUndefined();

    const validPaddedParams = new URLSearchParams({
      limit: ' 25 ',
      unreadOnly: ' true ',
      archived: ' false ',
    });
    expect(parseQueryIntegerParam(validPaddedParams, 'limit')).toBe(25);
    expect(parseQueryBooleanParam(validPaddedParams, 'unreadOnly')).toBe(true);
    expect(parseQueryBooleanParam(validPaddedParams, 'archived')).toBe(false);

    expect(() =>
      parseQueryIntegerParam(new URLSearchParams({ limit: 'abc' }), 'limit')
    ).toThrow(SchedulingValidationError);
    expect(() =>
      parseQueryBooleanParam(new URLSearchParams({ unreadOnly: 'yes' }), 'unreadOnly')
    ).toThrow(SchedulingValidationError);
  });

  it('respects allowElapsedFallback in selectNextScheduledReminderRule when all rules have elapsed', () => {
    const rules = [
      { id: 'r7', dayOffset: 7, reminderTime: '09:00' },
      { id: 'r1', dayOffset: 1, reminderTime: '09:00' },
    ];
    const pastRef = new Date('2027-06-15T12:00:00.000Z');
    const eventDate = '2027-06-15';

    expect(
      selectNextScheduledReminderRule(eventDate, rules, pastRef, { allowElapsedFallback: false })
    ).toBeNull();
    const withFallback = selectNextScheduledReminderRule(eventDate, rules, pastRef);
    expect(withFallback?.rule.id).toBe('r1');
  });

  it('preserves short-notice pending reminder jobs when another rule is edited', () => {
    const rules = [
      { id: 'r7', dayOffset: 7, reminderTime: '09:00' },
      { id: 'r1', dayOffset: 1, reminderTime: '09:00' },
    ];
    const eventDate = '2027-06-15';
    const jobCreatedAt = new Date('2027-06-15T12:00:00.000Z');
    const jobScheduledAt = computeCairoReminderInstant(eventDate, 1, '09:00');

    const kept = selectRescheduledRuleForPendingJob(eventDate, rules, {
      jobCreatedAt,
      jobScheduledAt,
      hasSentDeliveries: false,
    });
    expect(kept?.rule.id).toBe('r1');
    expect(
      selectRescheduledRuleForPendingJob(eventDate, rules, {
        jobCreatedAt,
        jobScheduledAt,
        hasSentDeliveries: true,
      })
    ).toBeNull();
  });

  it('schedules retried failed jobs immediately when an elapsed rule is due, and defers availableAt when only future rules remain', () => {
    const eventDate = '2027-06-15';
    const rules = [
      { id: 'r7', dayOffset: 7, reminderTime: '09:00' },
      { id: 'r1', dayOffset: 1, reminderTime: '09:00' },
    ];
    const r7Instant = computeCairoReminderInstant(eventDate, 7, '09:00');
    const r1Instant = computeCairoReminderInstant(eventDate, 1, '09:00');

    // Elapsed r7 due at retry time -> availableAt = now
    const nowBetween = new Date('2027-06-08T10:00:00.000Z');
    const elapsedRetry = selectRetryScheduleForFailedJob(eventDate, rules, {
      now: nowBetween,
      jobScheduledAt: r7Instant,
      jobCreatedAt: new Date('2027-06-01T08:00:00.000Z'),
      hasSentDeliveries: false,
    });
    expect(elapsedRetry.scheduledAt.getTime()).toBe(r7Instant.getTime());
    expect(elapsedRetry.availableAt.getTime()).toBe(nowBetween.getTime());

    // Only future r1 remains -> availableAt = r1Instant (not now)
    const futureOnlyRetry = selectRetryScheduleForFailedJob(eventDate, [rules[1]!], {
      now: nowBetween,
      jobScheduledAt: r7Instant,
      jobCreatedAt: new Date('2027-06-01T08:00:00.000Z'),
      hasSentDeliveries: true,
    });
    expect(futureOnlyRetry.scheduledAt.getTime()).toBe(r1Instant.getTime());
    expect(futureOnlyRetry.availableAt.getTime()).toBe(r1Instant.getTime());
  });
});