import { describe, expect, it } from 'vitest';
import {
  courtPickerQuerySchema,
  documentPickerQuerySchema,
  matterPickerQuerySchema,
  MAX_PICKER_LIMIT,
  MAX_PICKER_PAGE,
  MAX_PICKER_QUERY_LEN,
  partyPickerQuerySchema,
  PickerNotFoundError,
  PickerValidationError,
  receiptPickerQuerySchema,
} from '@/modules/pickers/picker-types';
import {
  getSinglePickerQueryParam,
  parsePickerBooleanParam,
  parsePickerIntegerParam,
  PICKER_NO_STORE_HEADERS,
  pickerHttpErrorResponse,
} from '@/modules/pickers/picker-http';
import {
  AuthenticationError,
  AuthorizationError,
} from '@/modules/identity/types';
import {
  applyPickerError,
  applyPickerSuccess,
  createInitialPickerState,
  mergePinnedOptions,
  moveActiveOptionIndex,
  startPickerRequest,
} from '@/components/ui/searchable-record-picker-state';
import {
  revalidateCreateDraft,
  revalidateReviewDraft,
  type EditableDeadlineDraft,
} from '@/components/deadlines/deadline-draft-revalidation';
import { buildPickerResolveUrl } from '@/components/ui/searchable-record-picker';

const VALID_UUID_1 = '11111111-1111-4111-8111-111111111111';
const VALID_UUID_2 = '22222222-2222-4222-8222-222222222222';
const VALID_UUID_3 = '33333333-3333-4333-8333-333333333333';

describe('T20-C unit: picker Zod schemas', () => {
  it('defaults includeArchived=true only for reports_all and false for finance_filter / reports_active', () => {
    const reportsAll = matterPickerQuerySchema.parse({ context: 'reports_all' });
    expect(reportsAll.includeArchived).toBe(true);
    expect(reportsAll.page).toBe(1);
    expect(reportsAll.limit).toBe(25);

    const reportsAllExplicitFalse = matterPickerQuerySchema.parse({
      context: 'reports_all',
      includeArchived: false,
    });
    expect(reportsAllExplicitFalse.includeArchived).toBe(false);

    const financeFilter = matterPickerQuerySchema.parse({ context: 'finance_filter' });
    expect(financeFilter.includeArchived).toBe(false);

    const reportsActive = matterPickerQuerySchema.parse({ context: 'reports_active' });
    expect(reportsActive.includeArchived).toBe(false);

    const productivity = matterPickerQuerySchema.parse({ context: 'productivity' });
    expect(productivity.includeArchived).toBe(false);

    const partyDefault = partyPickerQuerySchema.parse({ context: 'reports_client' });
    expect(partyDefault.includeArchived).toBe(false);

    const courtDefault = courtPickerQuerySchema.parse({});
    expect(courtDefault.context).toBe('reports');
    expect(courtDefault.includeInactive).toBe(false);
  });

  it('enforces limit 1..50, page 1..1000, and q max length 120 across picker schemas', () => {
    const q120 = 'أ'.repeat(MAX_PICKER_QUERY_LEN);
    const q121 = 'أ'.repeat(MAX_PICKER_QUERY_LEN + 1);

    expect(
      matterPickerQuerySchema.parse({
        context: 'productivity',
        q: `  ${q120}  `,
        page: MAX_PICKER_PAGE,
        limit: MAX_PICKER_LIMIT,
      })
    ).toMatchObject({
      q: q120,
      page: 1000,
      limit: 50,
    });

    const schemasWithInputs: Array<{
      name: string;
      parse: (extra: Record<string, unknown>) => { success: boolean };
    }> = [
      {
        name: 'matter',
        parse: (extra) => matterPickerQuerySchema.safeParse({ context: 'productivity', ...extra }),
      },
      {
        name: 'party',
        parse: (extra) => partyPickerQuerySchema.safeParse({ context: 'finance_payer', ...extra }),
      },
      {
        name: 'court',
        parse: (extra) => courtPickerQuerySchema.safeParse({ ...extra }),
      },
      {
        name: 'receipt',
        parse: (extra) => receiptPickerQuerySchema.safeParse({ ...extra }),
      },
      {
        name: 'document',
        parse: (extra) => documentPickerQuerySchema.safeParse({ matterId: VALID_UUID_1, ...extra }),
      },
    ];

    for (const s of schemasWithInputs) {
      expect(s.parse({ limit: 0 }).success, `${s.name} limit=0`).toBe(false);
      expect(s.parse({ limit: 51 }).success, `${s.name} limit=51`).toBe(false);
      expect(s.parse({ limit: 2.5 }).success, `${s.name} limit=2.5`).toBe(false);
      expect(s.parse({ page: 0 }).success, `${s.name} page=0`).toBe(false);
      expect(s.parse({ page: 1001 }).success, `${s.name} page=1001`).toBe(false);
      expect(s.parse({ page: 1.5 }).success, `${s.name} page=1.5`).toBe(false);
      expect(s.parse({ q: q121 }).success, `${s.name} q=121`).toBe(false);
      expect(s.parse({ extraKey: 'bad' }).success, `${s.name} strict unknown`).toBe(false);
      expect(s.parse({ id: VALID_UUID_2, q: 'test' }).success, `${s.name} id+q`).toBe(false);
      expect(s.parse({ id: VALID_UUID_2, page: 1 }).success, `${s.name} id+page`).toBe(false);
      expect(s.parse({ id: 'not-a-uuid' }).success, `${s.name} invalid id`).toBe(false);
      expect(s.parse({ id: VALID_UUID_2 }).success, `${s.name} valid id`).toBe(true);
    }
  });

  it('rejects invalid contexts and malformed UUIDs on contextual schemas', () => {
    expect(matterPickerQuerySchema.safeParse({ context: 'unknown' }).success).toBe(false);
    expect(partyPickerQuerySchema.safeParse({ context: 'unknown' }).success).toBe(false);
    expect(courtPickerQuerySchema.safeParse({ context: 'unknown' }).success).toBe(false);
    expect(documentPickerQuerySchema.safeParse({ matterId: 'bad-id' }).success).toBe(false);
    expect(
      documentPickerQuerySchema.safeParse({
        matterId: VALID_UUID_1,
        proceedingId: 'bad-proc',
      }).success
    ).toBe(false);
  });
});

describe('T20-C unit: picker-http query param parsing and error mapping', () => {
  it('accepts single valid params and rejects duplicate params with PickerValidationError', () => {
    const single = new URLSearchParams('q=alpha&page=2&limit=50&includeArchived=true');
    expect(getSinglePickerQueryParam(single, 'q')).toBe('alpha');
    expect(getSinglePickerQueryParam(single, 'missing')).toBeUndefined();
    expect(parsePickerIntegerParam(single, 'page')).toBe(2);
    expect(parsePickerIntegerParam(single, 'limit')).toBe(50);
    expect(parsePickerBooleanParam(single, 'includeArchived')).toBe(true);

    const blank = new URLSearchParams('page=&includeArchived=false');
    expect(parsePickerIntegerParam(blank, 'page')).toBeUndefined();
    expect(parsePickerBooleanParam(blank, 'includeArchived')).toBe(false);

    const dup = new URLSearchParams('q=a&q=b');
    expect(() => getSinglePickerQueryParam(dup, 'q')).toThrow(PickerValidationError);

    const dupPage = new URLSearchParams('page=1&page=2');
    expect(() => parsePickerIntegerParam(dupPage, 'page')).toThrow(PickerValidationError);

    const dupBool = new URLSearchParams('includeArchived=true&includeArchived=false');
    expect(() => parsePickerBooleanParam(dupBool, 'includeArchived')).toThrow(PickerValidationError);
  });

  it('rejects non-numeric integers and invalid booleans', () => {
    for (const raw of ['abc', '-1', '1.5', '1000000000', '2x']) {
      const sp = new URLSearchParams(`page=${encodeURIComponent(raw)}`);
      expect(() => parsePickerIntegerParam(sp, 'page'), `page=${raw}`).toThrow(PickerValidationError);
    }

    for (const raw of ['yes', '1', '0', 'TRUE', 'False']) {
      const sp = new URLSearchParams(`includeArchived=${encodeURIComponent(raw)}`);
      expect(() => parsePickerBooleanParam(sp, 'includeArchived'), `bool=${raw}`).toThrow(
        PickerValidationError
      );
    }
  });

  it('maps picker errors to expected HTTP statuses with private no-store headers', async () => {
    const cases: Array<{ err: unknown; status: number; code: string }> = [
      { err: new AuthenticationError('UNAUTHENTICATED', 'يجب تسجيل الدخول.'), status: 401, code: 'UNAUTHENTICATED' },
      { err: new AuthorizationError(), status: 403, code: 'FORBIDDEN' },
      {
        err: new PickerValidationError('خطأ إدخال', { q: 'غير صالح' }),
        status: 400,
        code: 'VALIDATION_ERROR',
      },
      { err: new PickerNotFoundError(), status: 404, code: 'NOT_FOUND' },
      { err: new Error('secret database password'), status: 500, code: 'INTERNAL_ERROR' },
    ];

    for (const c of cases) {
      const res = pickerHttpErrorResponse(c.err);
      expect(res.status).toBe(c.status);
      expect(res.headers.get('Cache-Control')).toBe(PICKER_NO_STORE_HEADERS['Cache-Control']);
      expect(res.headers.get('Vary')).toBe('Cookie');
      expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
      const body = (await res.json()) as { success: boolean; code: string; error: string };
      expect(body.success).toBe(false);
      expect(body.code).toBe(c.code);
      if (c.status === 500) {
        expect(body.error).not.toContain('secret database password');
      }
    }
  });
});

describe('T20-C unit: searchable-record-picker-state', () => {
  type Item = { id: string; label: string };

  it('ignores out-of-order late success and stale failure responses', () => {
    const init = createInitialPickerState<Item>([{ id: 'a', label: 'A' }], 60, 25);
    expect(init.hasMore).toBe(true);
    expect(init.totalPages).toBe(3);

    const req1 = startPickerRequest(init, 'first', 1);
    const req2 = startPickerRequest(req1.nextState, 'second', 1);
    expect(req1.requestSeq).toBe(1);
    expect(req2.requestSeq).toBe(2);

    const afterReq2 = applyPickerSuccess(req2.nextState, req2.requestSeq, {
      items: [{ id: 'new', label: 'NEW' }],
      page: 1,
      total: 1,
      totalPages: 1,
      hasMore: false,
    });
    expect(afterReq2.items).toEqual([{ id: 'new', label: 'NEW' }]);
    expect(afterReq2.isLoading).toBe(false);

    // Late success for req1 must be completely ignored.
    const afterLateSuccess = applyPickerSuccess(afterReq2, req1.requestSeq, {
      items: [{ id: 'stale', label: 'STALE' }],
      page: 1,
      total: 99,
      totalPages: 4,
      hasMore: true,
    });
    expect(afterLateSuccess).toBe(afterReq2);

    // Late failure for req1 must be completely ignored.
    const afterLateError = applyPickerError(afterReq2, req1.requestSeq, 'stale failure');
    expect(afterLateError).toBe(afterReq2);

    // Current failure keeps previous items intact.
    const req3 = startPickerRequest(afterReq2, 'third', 2);
    const afterReq3Error = applyPickerError(req3.nextState, req3.requestSeq, 'network error');
    expect(afterReq3Error.isLoading).toBe(false);
    expect(afterReq3Error.error).toBe('network error');
    expect(afterReq3Error.items).toEqual([{ id: 'new', label: 'NEW' }]);
  });

  it('pins the selected option without duplicates across search, pagination, error, and reset', () => {
    const selected: Item = { id: 'sel', label: 'Selected #260' };
    const resolvedMap = new Map<string, Item>([['sel', selected]]);

    // Not on visible page -> pinned first.
    expect(
      mergePinnedOptions({
        visibleOptions: [
          { id: 'x', label: 'X' },
          { id: 'y', label: 'Y' },
        ],
        selectedId: 'sel',
        resolvedById: resolvedMap,
        getId: (item) => item.id,
      }).map((i) => i.id)
    ).toEqual(['sel', 'x', 'y']);

    // Already on visible page + duplicated in visible list -> pinned once.
    expect(
      mergePinnedOptions({
        visibleOptions: [
          { id: 'x', label: 'X' },
          selected,
          { id: 'sel', label: 'Selected Duplicate' },
          { id: 'x', label: 'X Dup' },
        ],
        selectedId: 'sel',
        resolvedById: { sel: selected },
        getId: (item) => item.id,
      }).map((i) => i.id)
    ).toEqual(['sel', 'x']);

    // Reset (empty selectedId) -> returns deduplicated visible options only.
    expect(
      mergePinnedOptions({
        visibleOptions: [
          { id: 'x', label: 'X' },
          { id: 'y', label: 'Y' },
        ],
        selectedId: '',
        resolvedById: resolvedMap,
        getId: (item) => item.id,
      }).map((i) => i.id)
    ).toEqual(['x', 'y']);
  });

  it('moves active option index cleanly for ArrowDown, ArrowUp, Home, End, and empty lists', () => {
    expect(moveActiveOptionIndex(0, 'ArrowDown', 0)).toBe(-1);
    expect(moveActiveOptionIndex(-1, 'ArrowUp', 0)).toBe(-1);
    expect(moveActiveOptionIndex(2, 'Home', 0)).toBe(-1);
    expect(moveActiveOptionIndex(2, 'End', 0)).toBe(-1);

    expect(moveActiveOptionIndex(-1, 'ArrowDown', 3)).toBe(0);
    expect(moveActiveOptionIndex(0, 'ArrowDown', 3)).toBe(1);
    expect(moveActiveOptionIndex(2, 'ArrowDown', 3)).toBe(0);

    expect(moveActiveOptionIndex(-1, 'ArrowUp', 3)).toBe(2);
    expect(moveActiveOptionIndex(0, 'ArrowUp', 3)).toBe(2);
    expect(moveActiveOptionIndex(2, 'ArrowUp', 3)).toBe(1);

    expect(moveActiveOptionIndex(2, 'Home', 5)).toBe(0);
    expect(moveActiveOptionIndex(0, 'End', 5)).toBe(4);
  });
});

describe('T20-C unit: deadline-draft-revalidation with out-of-page resolved active matter', () => {
  const now = 1_700_000_000_000;
  const page1Matter = {
    id: VALID_UUID_1,
    fileCode: 'M-2026-001',
    title: 'أول قضية',
    status: 'ACTIVE',
    proceedings: [],
  };
  const resolvedOutOfPageMatter = {
    id: VALID_UUID_2,
    fileCode: 'M-2026-260',
    title: 'أقدم قضية نشطة',
    status: 'ACTIVE',
    proceedings: [
      {
        id: VALID_UUID_3,
        label: 'محكمة القاهرة — 456 / 2026',
        courtId: VALID_UUID_1,
        courtName: 'محكمة القاهرة',
      },
    ],
  };

  const baseDraft: EditableDeadlineDraft = {
    deadlineId: null,
    baseVersion: null,
    tab: 'DRAFT',
    title: 'ميعاد استئناف',
    matterId: VALID_UUID_2,
    proceedingId: VALID_UUID_3,
    dueDate: '2026-12-20',
    dueTime: '',
    source: 'يدوي',
    basisNotes: 'سند الموعد',
    sourceDocumentId: '44444444-4444-4444-8444-444444444444',
    savedAt: now - 5_000,
  };

  it('keeps create links during exact lookup, while respecting document permissions and TTL', () => {
    const opts = {
      tab: 'DRAFT' as const, selectableMatters: [page1Matter],
      deferUnlistedMatter: true, canReadDocuments: true, now,
    };
    expect(revalidateCreateDraft(baseDraft, opts)).toEqual(baseDraft);
    expect(revalidateCreateDraft(baseDraft, { ...opts, canReadDocuments: false }))
      .toEqual({ ...baseDraft, sourceDocumentId: '' });
    expect(revalidateCreateDraft({ ...baseDraft, savedAt: 0 }, opts)).toBeNull();
    expect(revalidateCreateDraft(baseDraft, { ...opts, isReadOnly: true })).toBeNull();
  });

  it('retains a review proceeding only for the matching out-of-page deadline matter', () => {
    const draft = { ...baseDraft, deadlineId: VALID_UUID_1, baseVersion: 2 };
    const opts = {
      expectedDeadlineId: VALID_UUID_1, selectableMatters: [page1Matter],
      deferUnlistedMatter: true, canReadDocuments: true, now,
    };
    const target = { id: VALID_UUID_1, matterId: VALID_UUID_2, status: 'DRAFT', version: 2 } as
      NonNullable<Parameters<typeof revalidateReviewDraft>[1]['targetDeadline']>;
    expect(revalidateReviewDraft(draft, { ...opts, targetDeadline: target }))
      .toMatchObject({ draft });
    expect(revalidateReviewDraft(draft, { ...opts, targetDeadline: { ...target, matterId: VALID_UUID_1 } }))
      .toMatchObject({ draft: { matterId: VALID_UUID_1, proceedingId: '', sourceDocumentId: '' } });
  });

  it('retains matter, proceeding, and sourceDocumentId when out-of-page matter is merged into selectableMatters', () => {
    const retainedCreate = revalidateCreateDraft(baseDraft, {
      tab: 'DRAFT',
      selectableMatters: [resolvedOutOfPageMatter, page1Matter],
      canReadDocuments: true,
      now,
    });
    expect(retainedCreate).not.toBeNull();
    expect(retainedCreate?.matterId).toBe(VALID_UUID_2);
    expect(retainedCreate?.proceedingId).toBe(VALID_UUID_3);
    expect(retainedCreate?.sourceDocumentId).toBe('44444444-4444-4444-8444-444444444444');

    const droppedCreate = revalidateCreateDraft(baseDraft, {
      tab: 'DRAFT',
      selectableMatters: [page1Matter],
      canReadDocuments: true,
      now,
    });
    expect(droppedCreate?.matterId).toBe('');
    expect(droppedCreate?.proceedingId).toBe('');
    expect(droppedCreate?.sourceDocumentId).toBe('');

    const reviewDraft: EditableDeadlineDraft = {
      ...baseDraft,
      deadlineId: '55555555-5555-4555-8555-555555555555',
      baseVersion: 2,
    };
    const retainedReview = revalidateReviewDraft(reviewDraft, {
      expectedDeadlineId: '55555555-5555-4555-8555-555555555555',
      selectableMatters: [resolvedOutOfPageMatter, page1Matter],
      canReadDocuments: true,
      now,
    });
    expect(retainedReview.status).toBe('conflict');
    if (retainedReview.status === 'conflict') {
      expect(retainedReview.reason).toBe('not_editable');
      expect(retainedReview.draft.matterId).toBe(VALID_UUID_2);
      expect(retainedReview.draft.proceedingId).toBe(VALID_UUID_3);
      expect(retainedReview.draft.sourceDocumentId).toBe('44444444-4444-4444-8444-444444444444');
    }

    // Confirm compatibility without the removed resolvedMatterIds option field.
    const optsWithoutLegacyField = {
      tab: 'DRAFT' as const,
      selectableMatters: [resolvedOutOfPageMatter],
      canReadDocuments: true,
      now,
    };
    expect('resolvedMatterIds' in optsWithoutLegacyField).toBe(false);
    expect(revalidateCreateDraft(baseDraft, optsWithoutLegacyField)?.matterId).toBe(VALID_UUID_2);
  });
});

describe('T20-C unit: buildPickerResolveUrl includeArchived handling', () => {
  it('emits includeArchived=true only when explicitly requested and strips q/page/limit', () => {
    const withArchived = buildPickerResolveUrl(
      '/api/pickers/matters?context=reports_all&q=old&page=3&limit=50',
      VALID_UUID_1,
      { includeArchived: true }
    );
    const spWith = new URL(withArchived, 'http://127.0.0.1:3000').searchParams;
    expect(spWith.get('context')).toBe('reports_all');
    expect(spWith.get('id')).toBe(VALID_UUID_1);
    expect(spWith.get('includeArchived')).toBe('true');
    expect(spWith.get('q')).toBeNull();
    expect(spWith.get('page')).toBeNull();
    expect(spWith.get('limit')).toBeNull();

    const withoutArchived = buildPickerResolveUrl(
      '/api/pickers/parties?context=finance_statement&q=abc&page=2&limit=25',
      VALID_UUID_2
    );
    const spWithout = new URL(withoutArchived, 'http://127.0.0.1:3000').searchParams;
    expect(spWithout.get('context')).toBe('finance_statement');
    expect(spWithout.get('id')).toBe(VALID_UUID_2);
    expect(spWithout.get('includeArchived')).toBeNull();

    const explicitFalse = buildPickerResolveUrl(
      '/api/pickers/parties?context=reports_client',
      VALID_UUID_2,
      { includeArchived: false }
    );
    expect(new URL(explicitFalse, 'http://127.0.0.1:3000').searchParams.get('includeArchived')).toBeNull();
  });
});
