import { describe, expect, it } from 'vitest';
import { validateEnv } from '@/lib/env';
import { resolveEncryptionKey } from '@/lib/crypto/party-identity';
import { parseAndValidateOtp } from '@/modules/identity/otp-input';
import { sanitizeAuditPayload } from '@/lib/audit';
import { postOpeningBalanceSchema, MAX_PIASTRE_AMOUNT } from '@/modules/finance/finance-types';
import { hasActivePdfFeatures } from '@/modules/documents/content-validator';
import { identityInputSchema, validateInput, ValidationError } from '@/modules/parties/validation';
import { COMMAND_PALETTE_SCREENS } from '@/lib/command-palette';

describe('Codebase Review Fixes (Unit Regressions)', () => {
  it('validateEnv preserves explicit empty CI instead of defaulting to true', () => {
    const baseEnv: Record<string, string> = {
      DATABASE_URL: 'postgresql://user:pass@127.0.0.1:5432/db',
      BETTER_AUTH_SECRET: 'x'.repeat(32),
      BETTER_AUTH_URL: 'http://127.0.0.1:3000',
      PARTY_IDENTITY_ENCRYPTION_KEY: '0'.repeat(64),
      DOCUMENT_STORAGE_ROOT: 'd:/Lawyer/.tmp/docs',
      CI: '',
    };
    const parsed = validateEnv(baseEnv);
    expect(parsed.CI).toBe('');
  });

  it('resolveEncryptionKey fails closed when overrideKey is empty string', () => {
    const prevKey = process.env.PARTY_IDENTITY_ENCRYPTION_KEY;
    process.env.PARTY_IDENTITY_ENCRYPTION_KEY = '0'.repeat(64);
    try {
      expect(() => resolveEncryptionKey(undefined, '')).toThrow();
    } finally {
      if (prevKey === undefined) {
        delete process.env.PARTY_IDENTITY_ENCRYPTION_KEY;
      } else {
        process.env.PARTY_IDENTITY_ENCRYPTION_KEY = prevKey;
      }
    }
  });

  it('parseAndValidateOtp strips BiDi marks around OTP digits', () => {
    const res = parseAndValidateOtp('\u200F 123456 \u202C');
    expect(res.valid).toBe(true);
    if (res.valid) {
      expect(res.normalizedCode).toBe('123456');
    }
  });

  it('sanitizeAuditPayload redacts ArrayBuffer, DataView, and Map payloads', () => {
    const buf = new Uint8Array([1, 2, 3, 4]).buffer;
    const view = new DataView(buf);
    const map = new Map<string, unknown>([
      ['secret', 'top-secret'],
      ['identity', { number: '29001011234567' }],
    ]);
    const sanitized = sanitizeAuditPayload({
      buf,
      view,
      map,
    }) as Record<string, unknown>;
    expect(sanitized.buf).toBe('[REDACTED_BINARY]');
    expect(sanitized.view).toBe('[REDACTED_BINARY]');
    expect(sanitized.map).toEqual([
      ['secret', '[REDACTED_SECRET]'],
      ['identity', { identificationType: null }],
    ]);
  });

  it('postOpeningBalanceSchema rejects combined fees + expenses + advance exceeding MAX_PIASTRE_AMOUNT', () => {
    const halfMaxPlusOne = (MAX_PIASTRE_AMOUNT / 2n + 1n).toString();
    const res = postOpeningBalanceSchema.safeParse({
      matterId: '11111111-1111-4111-8111-111111111111',
      clientMatterPartyId: '22222222-2222-4222-8222-222222222222',
      cutoffDate: '2026-01-01',
      sourceReference: 'REF-001',
      openingFeesPiastres: halfMaxPlusOne,
      openingExpensesPiastres: halfMaxPlusOne,
      openingAdvancePiastres: '0',
      ownerReviewConfirmed: true,
      idempotencyKey: 'idem-open-1',
    });
    expect(res.success).toBe(false);
  });

  it('hasActivePdfFeatures does not false-positive on non-final chunk boundary truncation', () => {
    const chunkSize = 256 * 1024;
    const total = chunkSize + 1024;
    const buf = Buffer.alloc(total, 0x20);
    // Place '/Acro' ending right at chunkSize (next char in chunk 2 makes it '/AcroFormX', not active)
    Buffer.from('/Acro').copy(buf, chunkSize - 5);
    Buffer.from('FormX ').copy(buf, chunkSize);
    expect(hasActivePdfFeatures(buf)).toBe(false);

    // Real active token still detected
    const activeBuf = Buffer.from('%PDF-1.7\n1 0 obj\n<< /JavaScript 2 0 R >>\nendobj');
    expect(hasActivePdfFeatures(activeBuf)).toBe(true);
  });

  it('identityInputSchema enforces 14 digits for Egyptian NATIONAL_ID including Eastern Arabic digits', () => {
    const valid = validateInput(identityInputSchema, {
      identificationType: 'NATIONAL_ID',
      number: '٢٩٠٠١٠١١٢٣٤٥٦٧',
    });
    expect(valid?.identificationType).toBe('NATIONAL_ID');

    expect(() =>
      validateInput(identityInputSchema, {
        identificationType: 'NATIONAL_ID',
        number: '12345',
      })
    ).toThrow(ValidationError);
  });

  it('COMMAND_PALETTE_SCREENS includes /inbox', () => {
    expect(COMMAND_PALETTE_SCREENS.some((s) => s.href === '/inbox')).toBe(true);
  });
});
