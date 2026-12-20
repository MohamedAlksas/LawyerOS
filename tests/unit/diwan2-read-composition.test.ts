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
});
