import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Prisma } from '@prisma/client';
import nextConfig from '../../next.config';

const {
  requireActorMock,
  listAgendaMock,
  listDeadlinesMock,
  listTasksMock,
  listDocumentsMock,
  authorizeDownloadMock,
} = vi.hoisted(() => ({
  requireActorMock: vi.fn(),
  listAgendaMock: vi.fn(),
  listDeadlinesMock: vi.fn(),
  listTasksMock: vi.fn(),
  listDocumentsMock: vi.fn(),
  authorizeDownloadMock: vi.fn(),
}));

vi.mock('@/modules/identity/require-actor', () => ({ requireActor: requireActorMock }));
vi.mock('@/modules/productivity/productivity-service', () => ({
  listAgenda: listAgendaMock,
  listTasks: listTasksMock,
  createTask: vi.fn(),
}));
vi.mock('@/modules/scheduling/deadline-service', () => ({
  listDeadlines: listDeadlinesMock,
  createDeadline: vi.fn(),
}));
vi.mock('@/modules/documents/document-service', () => ({
  listDocuments: listDocumentsMock,
  authorizeDownload: authorizeDownloadMock,
}));

import { GET as agendaGet } from '@/app/api/agenda/route';
import { GET as deadlinesGet } from '@/app/api/deadlines/route';
import { GET as tasksGet } from '@/app/api/tasks/route';
import { GET as documentsGet } from '@/app/api/documents/route';
import { GET as documentContentGet } from '@/app/api/documents/[id]/content/route';
import { extractRawTokens, getUserCredentialVersionByEmail } from '@/modules/identity/credential-version';
import { sanitizeAuditPayload } from '@/lib/audit';
import {
  canonicalizeJson,
  computePayloadHash,
  runWithIdempotencyRetry,
  IdempotencyConcurrentConflictError,
  isIdempotencyUniqueConflict,
} from '@/lib/idempotency';
import { parseTargetUrl } from '@/cli/baseline-identity';
import { MAX_SEARCH_PAGE } from '@/lib/search-params';
import {
  searchMattersParamsSchema,
  searchProceedingsParamsSchema,
  getPartyMatterAssociationsSchema,
} from '@/modules/matters/matter-types';
import {
  isCrossSiteRequest,
  parseBoundedJsonBody,
  parseQueryBooleanParam,
  parseQueryIntegerParam,
  PayloadTooLargeError,
  statusFromErrorCode,
} from '@/modules/scheduling/deadline-http';
import { hearingError, isSerializationOrDeadlockError } from '@/modules/scheduling/hearing-errors';
import { reminderError } from '@/modules/reminders/reminder-errors';
import { productivityError } from '@/modules/productivity/productivity-errors';
import { documentError } from '@/modules/documents/document-errors';
import { addCairoDays, CalendarValidationError } from '@/lib/cairo-date';
import { SchedulingValidationError } from '@/modules/scheduling/hearing-types';
import { financeError } from '@/modules/finance/finance-errors';
import { statusFromFinanceErrorCode } from '@/modules/finance/finance-http';

describe('Audit fixes unit regressions', () => {
  describe('extractRawTokens', () => {
    it('strips cookie attributes before extracting token and candidate identifiers', () => {
      const encoded = encodeURIComponent('2fa-ident123.sigValue');
      const parsed = extractRawTokens(`better-auth.session_token=${encoded}; Domain=localhost; Path=/; HttpOnly`);
      expect(parsed.rawToken).toBe('ident123');
      expect(parsed.candidateIdentifiers).toContain('2fa-ident123');
      expect(parsed.candidateIdentifiers).toContain('ident123');
      expect(parsed.candidateIdentifiers).toContain('two-factor-ident123');
      expect(parsed.candidateIdentifiers.join(' ')).not.toContain('Domain');
    });

    it('handles bare tokens with cookie attributes cleanly', () => {
      const parsed = extractRawTokens('better-auth.session_token=plainTokenValue; Path=/; SameSite=Lax');
      expect(parsed.rawToken).toBe('plainTokenValue');
      expect(parsed.candidateIdentifiers).toContain('plainTokenValue');
    });

    it('returns empty result instead of throwing URIError on malformed percent-encoding', () => {
      const parsed = extractRawTokens('better-auth.session_token=%E0%A4%A; Path=/');
      expect(parsed).toEqual({ rawToken: '', candidateIdentifiers: [] });
    });
  });

  describe('sanitizeAuditPayload', () => {
    it('redacts token-bearing keys at top level and recursively inside arrays', () => {
      const sanitized = sanitizeAuditPayload({
        sessionToken: 'secret-session',
        nested: {
          refresh_token: 'secret-refresh',
          tokenHash: 'secret-hash',
          safeLabel: 'visible',
        },
        items: [
          { token: 'secret-item-token', title: 'ok' },
          [{ password: 'secret-password', note: 'keep' }],
        ],
      }) as Record<string, unknown>;

      expect(sanitized.sessionToken).toBe('[REDACTED_SECRET]');
      expect(sanitized.nested).toEqual({
        refresh_token: '[REDACTED_SECRET]',
        tokenHash: '[REDACTED_SECRET]',
        safeLabel: 'visible',
      });
      expect(sanitized.items).toEqual([
        { token: '[REDACTED_SECRET]', title: 'ok' },
        [{ password: '[REDACTED_SECRET]', note: 'keep' }],
      ]);
    });
  });

  describe('runWithIdempotencyRetry', () => {
    function makeIdempotencyP2002() {
      return new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '6.0.0',
        meta: { modelName: 'IdempotencyRecord', target: ['idempotency_key'] },
      });
    }

    it('resolves conflict replay on P2002 without waiting for further retries', async () => {
      let runs = 0;
      const result = await runWithIdempotencyRetry<{ id: string }>(
        async () => {
          runs += 1;
          throw makeIdempotencyP2002();
        },
        async () => ({ resolved: true, value: { id: 'replayed-1' } })
      );

      expect(runs).toBe(1);
      expect(result).toEqual({ id: 'replayed-1' });
    });

    it('retries up to maxAttempts when conflict is transient, then succeeds', async () => {
      let runs = 0;
      let resolutions = 0;
      const result = await runWithIdempotencyRetry(
        async () => {
          runs += 1;
          if (runs < 3) {
            throw makeIdempotencyP2002();
          }
          return 'ok-attempt-3';
        },
        async () => {
          resolutions += 1;
          return { resolved: false };
        },
        3
      );

      expect(runs).toBe(3);
      expect(resolutions).toBe(2);
      expect(result).toBe('ok-attempt-3');
    });

    it('throws IdempotencyConcurrentConflictError when maxAttempts is exhausted', async () => {
      let runs = 0;
      await expect(
        runWithIdempotencyRetry(
          async () => {
            runs += 1;
            throw makeIdempotencyP2002();
          },
          async () => ({ resolved: false }),
          3
        )
      ).rejects.toBeInstanceOf(IdempotencyConcurrentConflictError);
      expect(runs).toBe(3);
    });

    it('rethrows non-idempotency errors immediately without calling resolveConflict', async () => {
      let resolvedCalls = 0;
      const boom = new Error('unexpected domain failure');
      await expect(
        runWithIdempotencyRetry(
          async () => {
            throw boom;
          },
          async () => {
            resolvedCalls += 1;
            return { resolved: false };
          }
        )
      ).rejects.toBe(boom);
      expect(resolvedCalls).toBe(0);
    });
  });

  describe('Pagination upper bounds on matter search schemas', () => {
    const validUuid = '3fa85f64-5717-4562-b3fc-2c963f66afa6';

    it('enforces MAX_SEARCH_PAGE on searchMattersParamsSchema and searchProceedingsParamsSchema', () => {
      expect(searchMattersParamsSchema.safeParse({ page: MAX_SEARCH_PAGE }).success).toBe(true);
      expect(searchMattersParamsSchema.safeParse({ page: MAX_SEARCH_PAGE + 1 }).success).toBe(false);

      expect(searchProceedingsParamsSchema.safeParse({ page: MAX_SEARCH_PAGE }).success).toBe(true);
      expect(searchProceedingsParamsSchema.safeParse({ page: MAX_SEARCH_PAGE + 1 }).success).toBe(false);
    });

    it('enforces MAX_SEARCH_OFFSET on getPartyMatterAssociationsSchema', () => {
      const maxOffset = MAX_SEARCH_PAGE * 100;
      expect(
        getPartyMatterAssociationsSchema.safeParse({ partyId: validUuid, offset: maxOffset }).success
      ).toBe(true);
      expect(
        getPartyMatterAssociationsSchema.safeParse({ partyId: validUuid, offset: maxOffset + 1 }).success
      ).toBe(false);
    });
  });

  describe('Phase 1 hardening helpers', () => {
    it('canonicalizes Date and bigint deterministically inside canonicalizeJson and computePayloadHash', () => {
      const sampleDate = new Date('2026-11-24T12:34:56.789Z');
      const a = canonicalizeJson({ count: BigInt(42), at: sampleDate, nested: { b: 2, a: 1 } });
      const b = canonicalizeJson({
        nested: { a: 1, b: 2 },
        at: new Date('2026-11-24T12:34:56.789Z'),
        count: BigInt(42),
      });

      expect(a).toBe(b);
      expect(a).toContain('"2026-11-24T12:34:56.789Z"');
      expect(a).toContain('{"$bigint":"42"}');
      expect(computePayloadHash({ at: sampleDate, amount: BigInt(100) })).toBe(
        computePayloadHash({ amount: BigInt(100), at: sampleDate })
      );
    });

    it('redacts snake_case and hyphenated MFA, auth, crypto, and PII keys in sanitizeAuditPayload', () => {
      const sanitized = sanitizeAuditPayload({
        backup_code: '123456',
        recovery_code: 'rec-999',
        totp_secret: 'JBSWY3DPEHPK3PXP',
        national_id: '29901011234567',
        'passport-number': 'A12345678',
        auth_tag: 'tag-val',
        cipher_text: 'enc-val',
        encryption_key: 'key-val',
        initialization_vector: 'iv-val',
        cookie: 'session=abc',
        authorization: 'Bearer xyz',
        safeField: 'visible',
      });

      expect(sanitized).toEqual({
        backup_code: '[REDACTED_SECRET]',
        recovery_code: '[REDACTED_SECRET]',
        totp_secret: '[REDACTED_SECRET]',
        national_id: '[REDACTED_SECRET]',
        'passport-number': '[REDACTED_SECRET]',
        auth_tag: '[REDACTED_SECRET]',
        cipher_text: '[REDACTED_SECRET]',
        encryption_key: '[REDACTED_SECRET]',
        initialization_vector: '[REDACTED_SECRET]',
        cookie: '[REDACTED_SECRET]',
        authorization: '[REDACTED_SECRET]',
        safeField: 'visible',
      });
    });

    it('validates scheduling query integer and boolean parameters fail-closed', () => {
      const validSp = new URLSearchParams({ page: '3', archived: 'false' });
      expect(parseQueryIntegerParam(validSp, 'page')).toBe(3);
      expect(parseQueryIntegerParam(validSp, 'missing')).toBeUndefined();
      expect(parseQueryBooleanParam(validSp, 'archived')).toBe(false);
      expect(parseQueryBooleanParam(validSp, 'missing')).toBeUndefined();

      expect(() => parseQueryIntegerParam(new URLSearchParams({ page: '12abc' }), 'page')).toThrow(
        SchedulingValidationError
      );
      expect(() => parseQueryIntegerParam(new URLSearchParams({ page: '-1' }), 'page')).toThrow(
        SchedulingValidationError
      );
      expect(() => parseQueryIntegerParam(new URLSearchParams({ page: '1000000000' }), 'page')).toThrow(
        SchedulingValidationError
      );
      expect(() => parseQueryBooleanParam(new URLSearchParams({ archived: '1' }), 'archived')).toThrow(
        SchedulingValidationError
      );
    });

    it('returns null from getUserCredentialVersionByEmail without querying when email is blank', async () => {
      expect(await getUserCredentialVersionByEmail('')).toBeNull();
      expect(await getUserCredentialVersionByEmail('   ')).toBeNull();
    });

    it('returns false from isIdempotencyUniqueConflict on non-IdempotencyRecord P2002', () => {
      const nonModelP2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '6.0.0',
        meta: { modelName: 'DocumentVersion', target: ['objectKey'] },
      });
      expect(isIdempotencyUniqueConflict(nonModelP2002)).toBe(false);

      const missingCompositeP2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '6.0.0',
        meta: { target: ['objectKey'] },
      });
      expect(isIdempotencyUniqueConflict(missingCompositeP2002)).toBe(false);

      const partialCompositeP2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '6.0.0',
        meta: { target: ['actorId', 'key'] },
      });
      expect(isIdempotencyUniqueConflict(partialCompositeP2002)).toBe(false);

      const validCompositeP2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '6.0.0',
        meta: { target: ['actorId', 'commandType', 'key'] },
      });
      expect(isIdempotencyUniqueConflict(validCompositeP2002)).toBe(true);
    });

    it('omits undefined properties while preserving null in canonicalizeJson, and throws on invalid Date', () => {
      expect(canonicalizeJson({ a: undefined, b: 1 })).toBe('{"b":1}');
      expect(canonicalizeJson({ a: null, b: 1 })).toBe('{"a":null,"b":1}');
      expect(() => canonicalizeJson(new Date('invalid'))).toThrow(TypeError);
    });

    it('redacts storage keys, normalizes valid/invalid Dates, and handles circular references in sanitizeAuditPayload', () => {
      const sanitizedKeys = sanitizeAuditPayload({
        objectKey: 'doc/1/secret.pdf',
        quarantineKey: 'quarantine/secret.pdf',
        storageKey: 'storage/secret.pdf',
        nested: { object_key: 'nested-key' },
      }) as Record<string, unknown>;
      expect(sanitizedKeys.objectKey).toBe('[REDACTED_SECRET]');
      expect(sanitizedKeys.quarantineKey).toBe('[REDACTED_SECRET]');
      expect(sanitizedKeys.storageKey).toBe('[REDACTED_SECRET]');
      expect((sanitizedKeys.nested as Record<string, unknown>).object_key).toBe('[REDACTED_SECRET]');

      const validDate = new Date('2026-11-26T12:00:00.000Z');
      const invalidDate = new Date('invalid');
      const sanitizedDates = sanitizeAuditPayload({
        valid: validDate,
        invalid: invalidDate,
      }) as Record<string, unknown>;
      expect(sanitizedDates.valid).toBe('2026-11-26T12:00:00.000Z');
      expect(sanitizedDates.invalid).toBeNull();

      const circularObj: Record<string, unknown> = { name: 'root' };
      circularObj.self = circularObj;
      const sanitizedCircular = sanitizeAuditPayload(circularObj) as Record<string, unknown>;
      expect(sanitizedCircular.name).toBe('root');
      expect(sanitizedCircular.self).toEqual({ circular: '[CIRCULAR]' });

      const circularArrObj: Record<string, unknown> = { items: [1, 2] };
      (circularArrObj.items as unknown[]).push(circularArrObj);
      const sanitizedArr = sanitizeAuditPayload(circularArrObj) as Record<string, unknown>;
      const items = sanitizedArr.items as unknown[];
      expect(items[0]).toBe(1);
      expect(items[1]).toBe(2);
      expect(items[2]).toEqual({ circular: '[CIRCULAR]' });
    });

    it('strips IPv6 brackets in host while preserving them in canonicalUrl in parseTargetUrl', () => {
      const parsed = parseTargetUrl(
        'postgresql://lawoffice_user:secret@[::1]:5432/lawoffice_test?sslmode=disable'
      );
      expect(parsed.host).toBe('::1');
      expect(parsed.canonicalUrl).toContain('@[::1]:5432/');
    });

    it('escapes $-prefixed keys in canonicalizeJson/computePayloadHash so { $bigint } cannot collide with BigInt', () => {
      expect(canonicalizeJson({ $bigint: '42' })).toBe('{"$$bigint":"42"}');
      expect(canonicalizeJson(BigInt(42))).toBe('{"$bigint":"42"}');
      expect(canonicalizeJson({ $bigint: '42' })).not.toBe(canonicalizeJson(BigInt(42)));
      expect(canonicalizeJson({ value: { $bigint: '42' } })).not.toBe(
        canonicalizeJson({ value: BigInt(42) })
      );

      expect(computePayloadHash({ $bigint: '42' })).not.toBe(computePayloadHash(BigInt(42)));
      expect(computePayloadHash({ value: { $bigint: '42' } })).not.toBe(
        computePayloadHash({ value: BigInt(42) })
      );
    });

    it('masks short <= 4-char number strings completely in sanitizeAuditPayload', () => {
      const sanitized = sanitizeAuditPayload({
        number: '123',
        nested: { number: '1234', longer: { number: '123456' } },
      }) as {
        number: string;
        nested: { number: string; longer: { number: string } };
      };

      expect(sanitized.number).toBe('****');
      expect(sanitized.nested.number).toBe('****');
      expect(sanitized.nested.longer.number).toBe('****3456');
    });

    it('configures page CSP (excluding /api/documents/:id/content) and CORP same-origin in next.config.ts headers()', async () => {
      const rules = await nextConfig.headers!();
      const globalRule = rules.find((r) => r.source === '/(.*)');
      expect(globalRule?.headers).toContainEqual({
        key: 'Cross-Origin-Resource-Policy',
        value: 'same-origin',
      });

      const pageCspRule = rules.find((r) =>
        r.headers.some((h) => h.key === 'Content-Security-Policy')
      );
      expect(pageCspRule).toBeDefined();
      expect(pageCspRule!.source).toContain('!api/documents/[^/]+/content');
      expect(pageCspRule!.source).not.toBe('/(.*)');

      const frameDenyRule = rules.find((r) =>
        r.headers.some((h) => h.key === 'X-Frame-Options' && h.value === 'DENY')
      );
      expect(frameDenyRule).toBeDefined();
      expect(frameDenyRule!.source).toContain('!api/documents/[^/]+/content');
      expect(rules.some((r) => r.source === '/api/documents/:id/content')).toBe(false);

      for (const financeSource of ['/finance', '/finance/:path*']) {
        const financeRule = rules.find((r) => r.source === financeSource);
        expect(financeRule?.headers).toContainEqual({
          key: 'Cache-Control',
          value: 'private, no-store',
        });
      }
    });

    it('maps TransactionWriteConflict to CONCURRENCY_CONFLICT (409)', () => {
      const err = financeError({ kind: 'TransactionWriteConflict' });
      expect(err).toMatchObject({ success: false, code: 'CONCURRENCY_CONFLICT' });
      expect(statusFromFinanceErrorCode(err.success ? undefined : err.code)).toBe(409);
    });

    it('enforces Sec-Fetch-Site allowlist and bounded 128 KiB JSON limits in deadline-http', async () => {
      expect(
        isCrossSiteRequest(
          new Request('http://127.0.0.1:3000/api/deadlines', {
            headers: { 'sec-fetch-site': 'same-site' },
          })
        )
      ).toBe(true);
      expect(
        isCrossSiteRequest(
          new Request('http://127.0.0.1:3000/api/deadlines', {
            headers: { 'sec-fetch-site': '   ' },
          })
        )
      ).toBe(true);
      expect(
        isCrossSiteRequest(
          new Request('http://127.0.0.1:3000/api/deadlines', {
            headers: { 'sec-fetch-site': 'same-origin' },
          })
        )
      ).toBe(false);

      const largeJson = JSON.stringify({ title: 'أ'.repeat(70 * 1024) });
      const reqWithoutLength = new Request('http://127.0.0.1:3000/api/deadlines', {
        method: 'POST',
        body: largeJson,
      });
      await expect(parseBoundedJsonBody(reqWithoutLength)).rejects.toThrowError(PayloadTooLargeError);

      // Duplicate query parameters must fail closed
      expect(() => parseQueryIntegerParam(new URLSearchParams('page=1&page=2'), 'page')).toThrow(
        SchedulingValidationError
      );
      expect(() =>
        parseQueryBooleanParam(new URLSearchParams('includeArchived=true&includeArchived=false'), 'includeArchived')
      ).toThrow(SchedulingValidationError);

      // Calendar bounds and SQLSTATE/Prisma concurrency mapping
      expect(() => addCairoDays('1000-01-01', -1)).toThrow(CalendarValidationError);
      const p2034Err = new Prisma.PrismaClientKnownRequestError('Write conflict', {
        code: 'P2034',
        clientVersion: '6.0.0',
      });
      const pg40p01Err = { code: '40P01' };
      const writeConflictErr = { kind: 'TransactionWriteConflict' };
      const lockNotAvailableErr = { code: '55P03' };
      const nestedCauseErr = { cause: { cause: { originalCode: '40001' } } };
      const nestedLockCauseErr = { cause: { cause: { code: '55P03' } } };

      for (const err of [
        p2034Err,
        pg40p01Err,
        writeConflictErr,
        lockNotAvailableErr,
        nestedCauseErr,
        nestedLockCauseErr,
      ]) {
        expect(isSerializationOrDeadlockError(err)).toBe(true);
      }

      for (const mapper of [hearingError, reminderError, productivityError, documentError]) {
        for (const err of [
          p2034Err,
          pg40p01Err,
          writeConflictErr,
          lockNotAvailableErr,
          nestedCauseErr,
        ]) {
          const mapped = mapper(err);
          expect(mapped.success).toBe(false);
          if (!mapped.success) {
            expect(mapped.code).toBe('CONCURRENCY_CONFLICT');
            expect(statusFromErrorCode(mapped.code)).toBe(409);
          }
        }
      }
    });
  });

  describe('Duplicate query param rejection across GET routes (getSingleQueryParam -> 400)', () => {
    beforeEach(() => {
      requireActorMock.mockReset().mockResolvedValue({
        id: 'owner-fixture',
        name: 'Test Owner',
        email: 'owner@office.eg',
        role: 'OWNER',
        sessionId: 'session-fixture',
        twoFactorVerified: true,
      });
      listAgendaMock.mockReset();
      listDeadlinesMock.mockReset();
      listTasksMock.mockReset();
      listDocumentsMock.mockReset();
      authorizeDownloadMock.mockReset();
    });

    it('returns HTTP 400 when duplicate query params are passed to agenda, deadlines, tasks, documents, and document content GET routes', async () => {
      const agendaRes = await agendaGet(
        new Request('http://127.0.0.1:3000/api/agenda?view=day&view=week')
      );
      expect(agendaRes.status).toBe(400);
      expect(listAgendaMock).not.toHaveBeenCalled();

      const deadlinesRes = await deadlinesGet(
        new Request('http://127.0.0.1:3000/api/deadlines?status=OPEN&status=COMPLETED')
      );
      expect(deadlinesRes.status).toBe(400);
      expect(listDeadlinesMock).not.toHaveBeenCalled();

      const tasksRes = await tasksGet(
        new Request('http://127.0.0.1:3000/api/tasks?priority=HIGH&priority=LOW')
      );
      expect(tasksRes.status).toBe(400);
      expect(listTasksMock).not.toHaveBeenCalled();

      const documentsRes = await documentsGet(
        new Request('http://127.0.0.1:3000/api/documents?q=first&q=second')
      );
      expect(documentsRes.status).toBe(400);
      expect(listDocumentsMock).not.toHaveBeenCalled();

      const contentDispositionRes = await documentContentGet(
        new Request('http://127.0.0.1:3000/api/documents/doc-1/content?disposition=inline&disposition=attachment'),
        { params: Promise.resolve({ id: 'doc-1' }) }
      );
      expect(contentDispositionRes.status).toBe(400);

      const contentVersionRes = await documentContentGet(
        new Request('http://127.0.0.1:3000/api/documents/doc-1/content?versionId=v1&versionId=v2'),
        { params: Promise.resolve({ id: 'doc-1' }) }
      );
      expect(contentVersionRes.status).toBe(400);
      expect(authorizeDownloadMock).not.toHaveBeenCalled();
    });
  });
});
