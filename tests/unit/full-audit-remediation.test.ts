import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Prisma } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { hasActivePdfFeatures } from '@/modules/documents/content-validator';
import { createLocalDocumentStorage } from '@/modules/documents/document-storage';
import { OPTIONS as contentOptions } from '@/app/api/documents/[id]/content/route';
import { financeError } from '@/modules/finance/finance-errors';
import { withUserAuthSerialization } from '@/modules/identity/lockout';
import { hasCompleteProceedingRegistration } from '@/modules/matters/matter-types';
import { computeCairoReminderInstant } from '@/lib/cairo-date';
import { selectRescheduledRuleForPendingJob } from '@/modules/reminders/reminder-service';

describe('Full Codebase Audit Remediation Regressions', () => {
  it('hasActivePdfFeatures detects /JavaScript spanning a 256 KiB chunk boundary, plus /FFilter and /FDecodeParms', () => {
    const chunkSize = 256 * 1024;
    const buf = Buffer.alloc(chunkSize + 1024, 0x20);
    // Place '/JavaScript' straddling the 256 KiB boundary
    Buffer.from('/JavaScript ', 'latin1').copy(buf, chunkSize - 5);
    expect(hasActivePdfFeatures(buf)).toBe(true);

    expect(hasActivePdfFeatures(Buffer.from('%PDF-1.4\n1 0 obj << /FFilter /FlateDecode >>', 'latin1'))).toBe(true);
    expect(hasActivePdfFeatures(Buffer.from('%PDF-1.4\n1 0 obj << /FDecodeParms <<>> >>', 'latin1'))).toBe(true);
  });

  it('selectRescheduledRuleForPendingJob preserves pending reminder when rule moves earlier for upcoming event', () => {
    const eventDateYmd = '2026-06-15';
    const jobCreatedAt = computeCairoReminderInstant(eventDateYmd, 1, '08:30');
    const jobScheduledAt = computeCairoReminderInstant(eventDateYmd, 1, '09:00');
    const movedEarlierRules = [{ id: 'r1', dayOffset: 1, reminderTime: '08:00' }];

    const res = selectRescheduledRuleForPendingJob(eventDateYmd, movedEarlierRules, {
      jobCreatedAt,
      jobScheduledAt,
      hasSentDeliveries: false,
      cairoToday: '2026-06-14',
    });

    expect(res).not.toBeNull();
    expect(res?.rule.id).toBe('r1');
  });

  it('hasCompleteProceedingRegistration rejects BiDi, Tatweel, and Tashkeel-only strings', () => {
    expect(
      hasCompleteProceedingRegistration({
        courtId: 'court-1',
        numberText: '\u200F\u200E',
        yearLabel: '2026',
        registerType: 'مدني',
      })
    ).toBe(false);

    expect(
      hasCompleteProceedingRegistration({
        courtId: 'court-1',
        numberText: '123',
        yearLabel: 'ـَ',
        registerType: 'مدني',
      })
    ).toBe(false);

    expect(
      hasCompleteProceedingRegistration({
        courtId: 'court-1',
        numberText: '123',
        yearLabel: '2026',
        registerType: 'مدني',
      })
    ).toBe(true);
  });

  it('OPTIONS /api/documents/[id]/content returns 405 with no-store and strict security headers', () => {
    const res = contentOptions();
    expect(res.status).toBe(405);
    expect(res.headers.get('Allow')).toBe('GET');
    expect(res.headers.get('Cache-Control')).toBe('private, no-store');
    expect(res.headers.get('Content-Security-Policy')).toContain("default-src 'none'");
    expect(res.headers.get('X-Frame-Options')).toBe('DENY');
  });

  it('financeError maps P2028 to CONCURRENCY_CONFLICT and non-idempotency P2002 appropriately', () => {
    const p2028 = new Prisma.PrismaClientKnownRequestError('Transaction timeout', {
      code: 'P2028',
      clientVersion: '7.10.1',
    });
    expect(financeError(p2028)).toMatchObject({ success: false, code: 'CONCURRENCY_CONFLICT' });

    const p2002Reversal = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
      code: 'P2002',
      clientVersion: '7.10.1',
      meta: { target: ['reversal_of_id'] },
    });
    expect(financeError(p2002Reversal)).toMatchObject({ success: false, code: 'ALREADY_REVERSED' });

    const p2002Other = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
      code: 'P2002',
      clientVersion: '7.10.1',
      meta: { target: ['receipt_number'] },
    });
    expect(financeError(p2002Other)).toMatchObject({ success: false, code: 'CONCURRENCY_CONFLICT' });
  });

  it('document-storage stat rethrows unexpected OS errors instead of returning null', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lo-stat-err-'));
    try {
      const storage = createLocalDocumentStorage(tmpRoot);
      const lstatSpy = vi
        .spyOn(fs.promises, 'lstat')
        .mockRejectedValueOnce(Object.assign(new Error('I/O failure'), { code: 'EIO' }));

      await expect(storage.stat('quarantine', 'q/2026/12/sample.pdf')).rejects.toThrow('I/O failure');
      lstatSpy.mockRestore();
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('withUserAuthSerialization strictly serializes concurrent operations for the same userId', async () => {
    const events: string[] = [];
    await Promise.all([
      withUserAuthSerialization('user-1', async () => {
        events.push('start-1');
        await new Promise((r) => setTimeout(r, 25));
        events.push('end-1');
      }),
      withUserAuthSerialization('user-1', async () => {
        events.push('start-2');
        events.push('end-2');
      }),
    ]);

    expect(events).toEqual(['start-1', 'end-1', 'start-2', 'end-2']);
  });
});
