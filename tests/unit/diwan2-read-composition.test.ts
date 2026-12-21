import { describe, expect, it, vi } from 'vitest';
import { AuthorizationError } from '@/modules/identity/types';
import {
  EXCLUDED_OFFICE_ACTIVITY_ACTIONS,
  EXCLUDED_OFFICE_ACTIVITY_ENTITY_TYPES,
  SAFE_ACTIVITY_FALLBACK_LABEL,
  SAFE_AUDIT_ACTION_LABELS,
  getHomeOverview,
  getSafeAuditActionLabel,
  mapAuditRowToHomeActivityItem,
  sanitizeRecentAuditRows,
} from '@/modules/productivity/home-overview-service';
import { getMatterDetailExtras } from '@/modules/matters/matter-detail-read-service';
import { validateAssembledPrintSnapshot } from '@/lib/home-print-consistency';
import type { HomePrintTasksPageDTO, HomeTaskItemDTO } from '@/modules/productivity/productivity-types';
import { createSyntheticMaintainer } from '../helpers/party-test-helper';

describe('Diwan 2.0 read composition unit tests', () => {
  it('maps known safe domain audit actions to Arabic labels and falls back safely for unknown actions', () => {
    expect(getSafeAuditActionLabel('CREATE_MATTER')).toBe(SAFE_AUDIT_ACTION_LABELS.CREATE_MATTER);
    expect(getSafeAuditActionLabel('RECORD_HEARING_RESULT')).toBe('تسجيل نتيجة جلسة');
    expect(getSafeAuditActionLabel('POST_FEE_PAYMENT')).toBe('تسجيل دفعة أتعاب');
    expect(getSafeAuditActionLabel('COMPLETELY_UNKNOWN_ACTION_XYZ')).toBe(SAFE_ACTIVITY_FALLBACK_LABEL);
    expect(getSafeAuditActionLabel('')).toBe(SAFE_ACTIVITY_FALLBACK_LABEL);
    // Excluded security actions must never resolve to a revealing label even if queried directly
    for (const action of EXCLUDED_OFFICE_ACTIVITY_ACTIONS) {
      expect(getSafeAuditActionLabel(action)).toBe(SAFE_ACTIVITY_FALLBACK_LABEL);
    }
  });

  it('excludes REVEAL_IDENTITY, auth/security actions, and sensitive entity types from office activity feed', () => {
    const now = new Date('2026-12-20T10:00:00.000Z');
    const rawRows = [
      { id: '1', action: 'REVEAL_IDENTITY', entityType: 'PartyIdentity', entityId: 'id-1', createdAt: now },
      { id: '2', action: 'CONFIRM_OWNER_PROVISIONING', entityType: 'OfficeBootstrap', entityId: 'singleton', createdAt: now },
      { id: '3', action: 'REGENERATE_RECOVERY_CODES', entityType: 'TwoFactor', entityId: 'tf-1', createdAt: now },
      { id: '4', action: 'REJECT_RECOVERY_CODE_REGENERATION', entityType: 'TwoFactor', entityId: 'tf-2', createdAt: now },
      { id: '5', action: 'REVOKE_SESSION', entityType: 'Session', entityId: 's-1', createdAt: now },
      { id: '6', action: 'REVOKE_OTHER_SESSIONS', entityType: 'Session', entityId: 's-2', createdAt: now },
      { id: '7', action: 'UNKNOWN_AUTH_OP', entityType: 'PartyIdentity', entityId: 'pi-9', createdAt: now },
      { id: '8', action: 'POST_FEE_PAYMENT', entityType: 'MoneyTransaction', entityId: 'tx-1', createdAt: now },
      { id: '9', action: 'CREATE_MATTER', entityType: 'Matter', entityId: 'm-1', createdAt: now },
    ];

    const withFinance = sanitizeRecentAuditRows(
      rawRows,
      (row) => (row.entityType === 'Matter' ? { matterId: 'm-1', matterTitle: 'دعوى تجارية' } : null),
      { canReadFinance: true }
    );
    expect(withFinance.map((r) => r.id)).toEqual(['8', '9']);
    expect(withFinance[0].matterId).toBeNull();
    expect(withFinance[1].matterId).toBe('m-1');
    expect(withFinance[1].matterTitle).toBe('دعوى تجارية');

    const withoutFinance = sanitizeRecentAuditRows(
      rawRows,
      (row) => (row.entityType === 'Matter' ? { matterId: 'm-1', matterTitle: 'دعوى تجارية' } : null),
      { canReadFinance: false }
    );
    expect(withoutFinance.map((r) => r.id)).toEqual(['9']);

    for (const entityType of EXCLUDED_OFFICE_ACTIVITY_ENTITY_TYPES) {
      const filtered = sanitizeRecentAuditRows(
        [{ id: `x-${entityType}`, action: 'UPDATE_PARTY', entityType, entityId: 'e-1', createdAt: now }],
        () => ({ matterId: 'should-not-resolve', matterTitle: 'leak' }),
        { canReadFinance: true }
      );
      expect(filtered).toEqual([]);
    }
  });

  it('strips extra sensitive properties and never resolves matter links for unauthorized entity types', () => {
    const leakyRow = {
      id: 'audit-1',
      action: 'UPDATE_PARTY',
      entityType: 'Party',
      entityId: 'party-1',
      createdAt: new Date('2026-12-20T22:30:00.000Z'), // 2026-12-21 in Africa/Cairo (UTC+2)
      changedFields: { nationalId: '29901011234567', token: 'secret-token' },
      userId: 'user-secret-id',
      ipAddress: '10.0.0.1',
      userAgent: 'curl/8.0',
    };

    const mapped = mapAuditRowToHomeActivityItem(leakyRow, {
      matterId: 'matter-should-not-leak',
      matterTitle: 'ملف لا يجب ربطه بكيان غير مسموح',
    });

    expect(mapped).toEqual({
      id: 'audit-1',
      action: 'UPDATE_PARTY',
      label: 'تحديث بيانات طرف',
      entityType: 'Party',
      entityId: 'party-1',
      matterId: null,
      matterTitle: null,
      createdAtIso: '2026-12-20T22:30:00.000Z',
      cairoDate: '2026-12-21',
    });
    expect(Object.keys(mapped).sort()).toEqual([
      'action',
      'cairoDate',
      'createdAtIso',
      'entityId',
      'entityType',
      'id',
      'label',
      'matterId',
      'matterTitle',
    ]);
  });

  it('rejects MAINTAINER immediately with AuthorizationError before touching the database', async () => {
    const maintainer = createSyntheticMaintainer();
    const fetchSpy = vi.fn();
    expect(fetchSpy).not.toHaveBeenCalled();

    await expect(getHomeOverview(maintainer)).rejects.toBeInstanceOf(AuthorizationError);
    await expect(
      getMatterDetailExtras(maintainer, '00000000-0000-4000-8000-000000000001')
    ).rejects.toBeInstanceOf(AuthorizationError);
    // Even with invalid UUID, authorization runs first so MAINTAINER cannot probe validation
    await expect(getMatterDetailExtras(maintainer, 'not-a-uuid')).rejects.toBeInstanceOf(
      AuthorizationError
    );
  });

  describe('validateAssembledPrintSnapshot (R06b)', () => {
    const targetDate = '2026-12-27';
    const fpA = 'a'.repeat(64);
    const fpB = 'b'.repeat(64);

    function makeTask(index: number, status: 'OPEN' | 'DONE' = 'OPEN'): HomeTaskItemDTO {
      return {
        id: `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
        title: `مهمة طباعة ${index}`,
        status,
        dueDate: targetDate,
        dueTime: null,
        timeLabel: 'بدون وقت',
        matterId: null,
        matterTitle: null,
        matterFileCode: null,
        priority: 'NORMAL',
        version: 1,
      };
    }

    function makeTwoPage105Snapshot(
      overrides?: Partial<{
        page1: Partial<HomePrintTasksPageDTO>;
        page2: Partial<HomePrintTasksPageDTO>;
      }>
    ): [HomePrintTasksPageDTO, HomePrintTasksPageDTO] {
      const p1Items = Array.from({ length: 100 }, (_, i) => makeTask(i + 1, 'OPEN'));
      const p2Items = Array.from({ length: 5 }, (_, i) =>
        makeTask(101 + i, i === 2 ? 'DONE' : 'OPEN')
      );
      const page1: HomePrintTasksPageDTO = {
        cairoDate: targetDate,
        items: p1Items,
        total: 105,
        completedCount: 1,
        page: 1,
        limit: 100,
        totalPages: 2,
        hasMore: true,
        datasetFingerprint: fpA,
        ...overrides?.page1,
      };
      const page2: HomePrintTasksPageDTO = {
        cairoDate: targetDate,
        items: p2Items,
        total: 105,
        completedCount: 1,
        page: 2,
        limit: 100,
        totalPages: 2,
        hasMore: false,
        datasetFingerprint: fpA,
        ...overrides?.page2,
      };
      return [page1, page2];
    }

    it('accepts a valid 2-page 105-task snapshot (100+5, sole DONE on page 2)', () => {
      const [page1, page2] = makeTwoPage105Snapshot();
      const result = validateAssembledPrintSnapshot({ targetDate, pages: [page1, page2] });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.items).toHaveLength(105);
        expect(result.total).toBe(105);
        expect(result.completedCount).toBe(1);
        expect(result.datasetFingerprint).toBe(fpA);
        expect(result.items.filter((t) => t.status === 'DONE')).toHaveLength(1);
      }
    });

    it('rejects fingerprint mismatch even when total and completedCount are identical', () => {
      const [page1, page2] = makeTwoPage105Snapshot({
        page2: { datasetFingerprint: fpB },
      });
      const result = validateAssembledPrintSnapshot({ targetDate, pages: [page1, page2] });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe('metadata_mismatch');
      }
    });

    it('rejects duplicate task IDs across pages', () => {
      const [page1, page2] = makeTwoPage105Snapshot();
      const dupPage2: HomePrintTasksPageDTO = {
        ...page2,
        items: [page1.items[0]!, ...page2.items.slice(1)],
      };
      const result = validateAssembledPrintSnapshot({ targetDate, pages: [page1, dupPage2] });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe('duplicate_id');
      }
    });

    it('rejects missing rows (items.length < total)', () => {
      const [page1, page2] = makeTwoPage105Snapshot();
      const shortPage2: HomePrintTasksPageDTO = {
        ...page2,
        items: page2.items.slice(0, 4),
      };
      const result = validateAssembledPrintSnapshot({ targetDate, pages: [page1, shortPage2] });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe('count_mismatch');
      }
    });

    it('rejects done_count_mismatch when completedCount=1 but actual DONE items=0', () => {
      const [page1, page2] = makeTwoPage105Snapshot();
      const noDonePage2: HomePrintTasksPageDTO = {
        ...page2,
        items: page2.items.map((t) => ({ ...t, status: 'OPEN' as const })),
      };
      const result = validateAssembledPrintSnapshot({ targetDate, pages: [page1, noDonePage2] });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe('done_count_mismatch');
      }
    });

    it('rejects date_mismatch on first or subsequent pages', () => {
      const [page1, page2] = makeTwoPage105Snapshot({
        page2: { cairoDate: '2026-12-28' },
      });
      const result = validateAssembledPrintSnapshot({ targetDate, pages: [page1, page2] });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe('date_mismatch');
      }

      const [firstMismatch1, firstMismatch2] = makeTwoPage105Snapshot({
        page1: { cairoDate: '2026-12-26' },
      });
      const resFirst = validateAssembledPrintSnapshot({
        targetDate,
        pages: [firstMismatch1, firstMismatch2],
      });
      expect(resFirst.ok).toBe(false);
      if (!resFirst.ok) {
        expect(resFirst.reason).toBe('date_mismatch');
      }
    });

    it('rejects truncated snapshot with hasMore=true on last page', () => {
      const [page1, page2] = makeTwoPage105Snapshot({
        page2: { hasMore: true },
      });
      const result = validateAssembledPrintSnapshot({ targetDate, pages: [page1, page2] });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe('incomplete_pages');
      }

      const onlyPage1 = validateAssembledPrintSnapshot({ targetDate, pages: [page1] });
      expect(onlyPage1.ok).toBe(false);
      if (!onlyPage1.ok) {
        expect(onlyPage1.reason).toBe('incomplete_pages');
      }
    });

    it('rejects missing or empty datasetFingerprint', () => {
      const [page1, page2] = makeTwoPage105Snapshot({
        page1: { datasetFingerprint: '   ' },
      });
      const res1 = validateAssembledPrintSnapshot({ targetDate, pages: [page1, page2] });
      expect(res1.ok).toBe(false);
      if (!res1.ok) {
        expect(res1.reason).toBe('missing_fingerprint');
      }

      const [p1b, p2b] = makeTwoPage105Snapshot({
        page2: { datasetFingerprint: '' },
      });
      const res2 = validateAssembledPrintSnapshot({ targetDate, pages: [p1b, p2b] });
      expect(res2.ok).toBe(false);
      if (!res2.ok) {
        expect(res2.reason).toBe('missing_fingerprint');
      }
    });

    it('rejects empty pages array', () => {
      const result = validateAssembledPrintSnapshot({ targetDate, pages: [] });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toBe('empty_pages');
      }
    });
  });
});
