import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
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
import {
  GET as documentContentGet,
  HEAD as documentContentHead,
  POST as documentContentPost,
  PUT as documentContentPut,
  PATCH as documentContentPatch,
  DELETE as documentContentDelete,
} from '@/app/api/documents/[id]/content/route';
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
import { inspectFileContent } from '@/modules/documents/content-validator';
import { classifyUploadFailure, validateClientFile } from '@/components/documents/document-ui-helpers';
import { isValidPhoneNumber } from '@/modules/parties/validation';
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
import {
  addCairoDays,
  CalendarValidationError,
  formatUtcDateToIsoDate,
  isCairoDateOverdue,
  validateOptionalCalendarTime,
} from '@/lib/cairo-date';
import { normalizeArabicText } from '@/lib/normalization';
import {
  EnvironmentValidationError,
  isWorkerDispatchDisabled,
  validateEnv,
} from '@/lib/env';
import { createLocalDocumentStorage } from '@/modules/documents/document-storage';
import { DocumentValidationError, MAX_DOCUMENT_BYTES } from '@/modules/documents/document-types';
import { selectNextScheduledReminderRule } from '@/modules/reminders/reminder-outbox';
import { bindSearchSession, clearSearchSessionStore, writeSearchHistory } from '@/lib/search-session-store';
import { SchedulingValidationError } from '@/modules/scheduling/hearing-types';
import { financeError } from '@/modules/finance/finance-errors';
import { applyLineToBucket, emptyBucket } from '@/modules/finance/finance-service';
import { statusFromFinanceErrorCode, verifyFinanceReadOrigin, verifyFinanceMutationOrigin } from '@/modules/finance/finance-http';
import { verifyDocumentReadOrigin, verifyDocumentMutationOrigin } from '@/modules/documents/document-http';
import { readSchedulingFromRequest, writeSchedulingFromRequest } from '@/modules/scheduling/deadline-http';
import { writeHearingFromRequest } from '@/modules/scheduling/hearing-http';
import { stripCookiesByName, hasNonEmptyCookie } from '@/modules/identity/cookie-header';
import { decryptPartyIdentity, getIdentityMaskSuffix, CryptoDecryptionError } from '@/lib/crypto/party-identity';
import { parseEgpToPiastres, parsePositivePiastres } from '@/lib/egp-money';
import { confirmDeadlineSchema } from '@/modules/scheduling/deadline-types';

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

    it('masks short < 8-char number strings completely in sanitizeAuditPayload', () => {
      const sanitized = sanitizeAuditPayload({
        number: '123',
        nested: { number: '123456', longer: { number: '12345678' } },
      }) as {
        number: string;
        nested: { number: string; longer: { number: string } };
      };

      expect(sanitized.number).toBe('****');
      expect(sanitized.nested.number).toBe('****');
      expect(sanitized.nested.longer.number).toBe('****5678');
    });

    it('redacts non-object identity strings and structured { from, to } number diffs', () => {
      const sanitized = sanitizeAuditPayload({
        identity: 'raw-secret-string',
        number: { from: '12345678', to: '87654321' },
      }) as {
        identity: string;
        number: { from: string; to: string };
      };

      expect(sanitized.identity).toBe('[REDACTED_SECRET]');
      expect(sanitized.number).toEqual({ from: '****5678', to: '****4321' });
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

  describe('Remediation regression unit checks', () => {
    it('redacts idNumber, Buffer/Uint8Array, non-finite numbers, and drops undefined entries in sanitizeAuditPayload', () => {
      const sanitized = sanitizeAuditPayload({
        idNumber: '29901011234567',
        rawBytes: Buffer.from('secret-pdf'),
        typedBytes: new Uint8Array([1, 2, 3]),
        badFloat: Number.NaN,
        infFloat: Number.POSITIVE_INFINITY,
        omitted: undefined,
        kept: 'ok',
      }) as Record<string, unknown>;

      expect(sanitized.idNumber).toBe('[REDACTED_SECRET]');
      expect(sanitized.rawBytes).toBe('[REDACTED_BINARY]');
      expect(sanitized.typedBytes).toBe('[REDACTED_BINARY]');
      expect(sanitized.badFloat).toBeNull();
      expect(sanitized.infFloat).toBeNull();
      expect('omitted' in sanitized).toBe(false);
      expect(sanitized.kept).toBe('ok');
    });

    it('rejects non-finite numbers and binary buffers in canonicalizeJson and normalizes -0 to 0', () => {
      expect(() => canonicalizeJson({ amount: Number.NaN })).toThrow(/finite/);
      expect(() => canonicalizeJson({ amount: Number.POSITIVE_INFINITY })).toThrow(/finite/);
      expect(() => canonicalizeJson({ bytes: Buffer.from('abc') })).toThrow(/Binary buffer/);
      expect(canonicalizeJson({ zero: -0 })).toBe('{"zero":0}');
    });

    it('handles invalid Date and trims input in Cairo date helpers', () => {
      expect(formatUtcDateToIsoDate(new Date('invalid'))).toBeNull();
      expect(isCairoDateOverdue(' 2020-01-01 ', ' 2026-06-01 ')).toBe(true);
    });

    it('strips directional formatting and zero-width marks in normalizeArabicText', () => {
      const dirty = 'أحمد\u200F \u061Cمحمد\u202A علي\uFEFF';
      expect(normalizeArabicText(dirty)).toBe('احمد محمد علي');
    });

    it('validates RESTORE_MODE strings strictly in validateEnv and fails closed in isWorkerDispatchDisabled', () => {
      expect(isWorkerDispatchDisabled({ RESTORE_MODE: 'invalid-yes' })).toBe(true);
      expect(isWorkerDispatchDisabled({ RESTORE_MODE: 'false', REMINDER_DISPATCH_DISABLED: '0' })).toBe(false);
      expect(() =>
        validateEnv({
          NODE_ENV: 'development',
          DATABASE_URL: 'postgresql://user:pass@127.0.0.1:5432/law_dev',
          BETTER_AUTH_SECRET: 'synthetic_development_secret_32_bytes_minimum_length_required',
          RESTORE_MODE: 'yes',
        })
      ).toThrowError(EnvironmentValidationError);
    });

    it('maps Prisma P2025 to CONCURRENCY_CONFLICT in hearingError and financeError', () => {
      const p2025 = new Prisma.PrismaClientKnownRequestError('Record not found', {
        code: 'P2025',
        clientVersion: 'test',
      });
      for (const mapper of [hearingError, financeError]) {
        const mapped = mapper(p2025);
        expect(mapped.success).toBe(false);
        if (!mapped.success) {
          expect(mapped.code).toBe('CONCURRENCY_CONFLICT');
        }
      }
    });

    it('writeSearchHistory safely no-ops when window is undefined', () => {
      bindSearchSession('ssr-session');
      try {
        expect(() =>
          writeSearchHistory('ssr-session', { query: 'test' }, new URLSearchParams())
        ).not.toThrow();
      } finally {
        clearSearchSessionStore();
      }
    });

    it('selects next future reminder rule for short-notice events without backfilling expired offsets', () => {
      const rules = [
        { id: 'r7', dayOffset: 7, reminderTime: '09:00' },
        { id: 'r3', dayOffset: 3, reminderTime: '09:00' },
        { id: 'r1', dayOffset: 1, reminderTime: '09:00' },
      ];
      // Hearing on 2027-06-15 created on 2027-06-13 12:00Z (after offset_7 and offset_3, before offset_1)
      const selected = selectNextScheduledReminderRule(
        '2027-06-15',
        rules,
        new Date('2027-06-13T12:00:00.000Z')
      );
      expect(selected?.rule.dayOffset).toBe(1);

      // Urgent same-day hearing created after all offsets fall back cleanly to closest offset (r1), not r7
      const urgent = selectNextScheduledReminderRule(
        '2027-06-15',
        rules,
        new Date('2027-06-15T12:00:00.000Z')
      );
      expect(urgent?.rule.dayOffset).toBe(1);
    });

    it('classifies quarantine streams > MAX_DOCUMENT_BYTES as PAYLOAD_TOO_LARGE even when expectedSizeBytes is smaller', async () => {
      const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lawoffice-storage-remed-'));
      try {
        const storage = createLocalDocumentStorage(tempRoot);
        const key = storage.generateQuarantineKey('attempt-1', '.pdf');
        const oversizedChunk = Buffer.alloc(MAX_DOCUMENT_BYTES + 1024, 0x25);
        await expect(
          storage.writeQuarantineStream(key, Readable.from([oversizedChunk]), 1024)
        ).rejects.toMatchObject({
          name: DocumentValidationError.name,
          reasonCode: 'PAYLOAD_TOO_LARGE',
        });
      } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
      }
    });

    it('rejects contradictory lawyerReviewed/confirmationAccepted booleans in confirmDeadlineSchema', () => {
      const base = {
        deadlineId: '00000000-0000-4000-8000-000000000001',
        expectedVersion: 1,
        dueDate: '2026-12-20',
        source: 'قانون المرافعات',
        basisNotes: 'تمت المراجعة اليدوية',
        idempotencyKey: 'k1',
      };
      expect(
        confirmDeadlineSchema.safeParse({ ...base, lawyerReviewed: false, confirmationAccepted: true }).success
      ).toBe(false);
      expect(
        confirmDeadlineSchema.safeParse({ ...base, lawyerReviewed: true, confirmationAccepted: false }).success
      ).toBe(false);
      expect(
        confirmDeadlineSchema.safeParse({ ...base, lawyerReviewed: true, confirmationAccepted: true }).success
      ).toBe(true);
    });

    it('masks surrogate-pair strings safely in sanitizeAuditPayload without splitting code points', () => {
      const sanitized = sanitizeAuditPayload({
        number: 'ABCD😀EFGH',
      }) as Record<string, unknown>;
      expect(sanitized.number).toBe('****EFGH');
      expect(Number.isNaN((sanitized.number as string).codePointAt(4))).toBe(false);

      const surrogateTail = sanitizeAuditPayload({
        number: '12345AB😀',
      }) as Record<string, unknown>;
      expect(surrogateTail.number).toBe('****5AB😀');
    });

    it('uses hearingDate error key in validateOptionalCalendarTime when fieldName is hearingTime', () => {
      expect(() => validateOptionalCalendarTime('2026-02-30', '10:00', 'hearingTime')).toThrowError(
        expect.objectContaining({
          fieldErrors: { hearingDate: expect.any(String) },
        })
      );
    });

    it('applies private no-store and frame headers to /settings and nested /api/documents/*/content/* paths', async () => {
      const rules = await nextConfig.headers!();
      const hasSettingsNoStore = rules.some(
        (r) => r.source === '/settings' && r.headers.some((h) => h.key === 'Cache-Control' && h.value === 'private, no-store')
      );
      expect(hasSettingsNoStore).toBe(true);

      const pageSecRule = rules.find((r) =>
        r.headers.some((h) => h.key === 'X-Frame-Options' && h.value === 'DENY')
      );
      expect(pageSecRule?.source).toBe(
        '/:path((?!api/documents/[^/]+/content$|api/exports/[^/]+/download$).*)'
      );

      const apiNoStoreRule = rules.find((r) => r.source.startsWith('/api/:path'));
      expect(apiNoStoreRule?.source).toBe(
        '/api/:path((?!documents/[^/]+/content$|exports/[^/]+/download$).*)'
      );
    });

    it('returns 405 with no-store, DENY, and Allow: GET for HEAD and mutating methods on document content route', () => {
      for (const handler of [
        documentContentHead,
        documentContentPost,
        documentContentPut,
        documentContentPatch,
        documentContentDelete,
      ]) {
        const res = handler();
        expect(res.status).toBe(405);
        expect(res.headers.get('Allow')).toBe('GET');
        expect(res.headers.get('Cache-Control')).toBe('private, no-store');
        expect(res.headers.get('X-Frame-Options')).toBe('DENY');
      }
    });

    it('keeps feesChargedPiastres and feesCollectedPiastres accurate on REVERSAL and FEE_ADJUSTMENT', () => {
      const b = emptyBucket();
      applyLineToBucket(b, 'FEE_RECEIVABLE', 'DEBIT', 10000n, 'FEE_CHARGE');
      applyLineToBucket(b, 'FEE_RECEIVABLE', 'CREDIT', 4000n, 'FEE_PAYMENT');
      applyLineToBucket(b, 'FEE_RECEIVABLE', 'CREDIT', 2000n, 'FEE_ADJUSTMENT');
      applyLineToBucket(b, 'FEE_RECEIVABLE', 'DEBIT', 1000n, 'REVERSAL');
      expect(b.feeReceivableDebit).toBe(8000n);
      expect(b.feeReceivableCredit).toBe(3000n);
      expect(b.feeReceivableDebit - b.feeReceivableCredit).toBe(5000n);
    });

    it('preserves identity.deleted boolean, sanitizes Map entries, and sets no-cache on /sw.js', async () => {
      const auditMap = new Map<string, unknown>([
        ['password', 'plain-secret'],
        ['number', '29001011234567'],
        ['note', 'safe'],
      ]);
      const sanitized = sanitizeAuditPayload({
        identity: {
          identificationType: 'NATIONAL_ID',
          deleted: true,
          number: '29001011234567',
        },
        auditMap,
      }) as Record<string, unknown>;

      expect(sanitized.identity).toEqual({
        identificationType: 'NATIONAL_ID',
        deleted: true,
      });
      expect(sanitized.auditMap).toEqual([
        ['password', '[REDACTED_SECRET]'],
        ['number', '****4567'],
        ['note', 'safe'],
      ]);

      const rules = await nextConfig.headers!();
      const swRule = rules.find((r) => r.source === '/sw.js');
      expect(swRule?.headers).toContainEqual({ key: 'Cache-Control', value: 'no-cache' });
    });

    it('strips cookies with whitespace before = and detects trimmed session cookies', () => {
      const stripSet = new Set(['better-auth.session_token', '__Secure-better-auth.session_token']);
      const cleaned = stripCookiesByName(
        'better-auth.two_factor=tf123; better-auth.session_token =sess456; __Secure-better-auth.session_token =sess789',
        stripSet
      );
      expect(cleaned).toBe('better-auth.two_factor=tf123');
      expect(hasNonEmptyCookie('better-auth.session_token =abc', stripSet)).toBe(true);
      expect(hasNonEmptyCookie('better-auth.session_token =""', stripSet)).toBe(false);
    });

    it('rejects untrusted Host headers across finance, document, and scheduling HTTP helpers', async () => {
      const trustedOrigin = 'http://127.0.0.1:3100';
      const untrustedHostHeaders = { host: 'evil.example', origin: trustedOrigin };

      expect(
        verifyFinanceReadOrigin(new Request(`${trustedOrigin}/api/finance`, { headers: untrustedHostHeaders }))?.status
      ).toBe(403);
      expect(
        verifyFinanceMutationOrigin(
          new Request(`${trustedOrigin}/api/finance/transactions`, { method: 'POST', headers: untrustedHostHeaders })
        )?.status
      ).toBe(403);
      expect(
        verifyDocumentReadOrigin(new Request(`${trustedOrigin}/api/documents`, { headers: untrustedHostHeaders }))?.status
      ).toBe(403);
      expect(
        verifyDocumentMutationOrigin(
          new Request(`${trustedOrigin}/api/documents/uploads`, { method: 'POST', headers: untrustedHostHeaders })
        )?.status
      ).toBe(403);
      expect(
        (
          await readSchedulingFromRequest(
            new Request(`${trustedOrigin}/api/deadlines`, { headers: untrustedHostHeaders }),
            async () => ({})
          )
        ).status
      ).toBe(403);
      expect(
        (
          await writeSchedulingFromRequest(
            new Request(`${trustedOrigin}/api/deadlines`, { method: 'POST', headers: untrustedHostHeaders }),
            async () => ({})
          )
        ).status
      ).toBe(403);
      expect(
        (
          await writeHearingFromRequest(
            new Request(`${trustedOrigin}/api/scheduling/hearings/h1/result`, {
              method: 'POST',
              headers: untrustedHostHeaders,
            }),
            'h1',
            async () => ({})
          )
        ).status
      ).toBe(403);
    });

    it('redacts Map identity, otp, identitynumber, and fails closed on empty keyId or short multibyte mask', () => {
      const mapPayload = sanitizeAuditPayload({
        auditMap: new Map<string, unknown>([
          ['identity', { identificationType: 'NATIONAL_ID', number: '29901011234567' }],
          ['otp', '123456'],
          ['otpCode', '654321'],
          ['identityNumber', '29901011234567'],
        ]),
      }) as { auditMap: Array<[string, unknown]> };
      expect(mapPayload.auditMap).toEqual([
        ['identity', { identificationType: 'NATIONAL_ID' }],
        ['otp', '[REDACTED_SECRET]'],
        ['otpCode', '[REDACTED_SECRET]'],
        ['identityNumber', '[REDACTED_SECRET]'],
      ]);

      expect(() =>
        decryptPartyIdentity({
          ciphertext: Buffer.from('12345678', 'utf8').toString('base64'),
          iv: Buffer.alloc(12).toString('base64'),
          authTag: Buffer.alloc(16).toString('base64'),
          partyId: '11111111-1111-4111-8111-111111111111',
          identificationType: 'NATIONAL_ID',
          keyId: '   ',
        })
      ).toThrowError(CryptoDecryptionError);

      expect(
        getIdentityMaskSuffix({
          ciphertext: Buffer.from('أبجدهو', 'utf8').toString('base64'),
          lastFour: 'جدهو',
        })
      ).toBe('');
      expect(
        getIdentityMaskSuffix({
          ciphertext: Buffer.from('أبجدهوزح', 'utf8').toString('base64'),
          lastFour: 'هوزح',
        })
      ).toBe('هوزح');
    });

    it('keeps advancesReceived and openingAdvanceRefunded order-independent on REVERSAL of REFUND', () => {
      const b1 = emptyBucket();
      applyLineToBucket(b1, 'CLIENT_ADVANCE', 'CREDIT', 5000n, 'ADVANCE_RECEIPT');
      applyLineToBucket(b1, 'CLIENT_ADVANCE', 'DEBIT', 2000n, 'REFUND', 'OPENING_BALANCE');
      applyLineToBucket(b1, 'CLIENT_ADVANCE', 'CREDIT', 2000n, 'REVERSAL', 'REFUND', 'OPENING_BALANCE');
      expect(b1.advancesReceived).toBe(5000n);
      expect(b1.openingAdvanceRefunded).toBe(0n);

      // Reversed iteration order: REVERSAL before REFUND
      const b2 = emptyBucket();
      applyLineToBucket(b2, 'CLIENT_ADVANCE', 'CREDIT', 2000n, 'REVERSAL', 'REFUND', 'OPENING_BALANCE');
      applyLineToBucket(b2, 'CLIENT_ADVANCE', 'DEBIT', 2000n, 'REFUND', 'OPENING_BALANCE');
      applyLineToBucket(b2, 'CLIENT_ADVANCE', 'CREDIT', 5000n, 'ADVANCE_RECEIPT');
      expect(b2.advancesReceived).toBe(5000n);
      expect(b2.openingAdvanceRefunded).toBe(0n);
    });

    it('strips invisible BiDi marks in parseEgpToPiastres and parsePositivePiastres', () => {
      expect(parseEgpToPiastres('\u200F1,500.25\u200E')).toBe(150025n);
      expect(parsePositivePiastres('\u202A5000\u202C')).toBe(5000n);
    });

    it('rejects oversized JPEG SOF dimensions (> 16384 px) in inspectFileContent', () => {
      // SOI (FF D8) + SOF0 (FF C0, len=11, P=8, H=20000, W=100, Nf=1, 3 bytes) + SOS (FF DA, len=8) + EOI (FF D9)
      const buf = Buffer.from([
        0xff, 0xd8,
        0xff, 0xc0, 0x00, 0x0b, 0x08, 0x4e, 0x20, 0x00, 0x64, 0x01, 0x01, 0x11, 0x00,
        0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
        0xff, 0xd9,
      ]);
      expect(() =>
        inspectFileContent(buf, {
          originalFilename: 'huge.jpg',
          declaredMime: 'image/jpeg',
        })
      ).toThrow();
    });

    it('strips BiDi marks in isValidPhoneNumber and distinguishes CONCURRENCY_CONFLICT from IDEMPOTENCY_CONCURRENT_CONFLICT', () => {
      expect(isValidPhoneNumber('\u200F01012345678\u200E')).toBe(true);
      expect(isValidPhoneNumber('abc')).toBe(false);

      const conc = classifyUploadFailure(
        409,
        { success: false, code: 'CONCURRENCY_CONFLICT', error: 'conflict' },
        'fallback'
      );
      expect(conc.status).toBe('INCOMPLETE');
      expect(conc.isConcurrencyConflict).toBe(true);

      const idemConc = classifyUploadFailure(
        409,
        { success: false, code: 'IDEMPOTENCY_CONCURRENT_CONFLICT', error: 'busy' },
        'fallback'
      );
      expect(idemConc.status).toBe('INCOMPLETE');
      expect(idemConc.isConcurrencyConflict).toBe(false);

      // Bare dot-extension or mismatched extension/MIME fails client validation
      const barePdf = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], '.pdf', {
        type: 'application/pdf',
      });
      expect(validateClientFile(barePdf)).not.toBeNull();
    });
  });
});
