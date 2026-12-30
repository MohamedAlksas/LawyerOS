import { describe, expect, it } from 'vitest';
import {
  clearDraftIfMatch,
  composeDraftKey,
  createDraftGuard,
  isDraftGuardCurrent,
} from '@/components/draft-guard';
import {
  hearingActionDraftScope,
  hearingDraftOwner,
  hearingScheduleDraftScope,
  reconcileHearingsWithMutations,
  type LocalHearingMutation,
  type VersionedHearingLike,
} from '@/components/hearings/hearing-recovery';
import {
  inlinePartyDraftScope,
  isValidPartyPhoneNumber,
  validatePartyFormFields,
} from '@/components/parties/party-form-validation';

describe('T20 UX-A draft scopes and lifecycle guard', () => {
  it('generates collision-free hearing schedule scopes across proceedings and host contexts', () => {
    const matterId = '11111111-1111-4111-8111-111111111111';
    const procA = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const procB = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

    const scopeMatterA = hearingScheduleDraftScope(matterId, procA, 'matter');
    const scopeMatterB = hearingScheduleDraftScope(matterId, procB, 'matter');
    const scopeProcA = hearingScheduleDraftScope(matterId, procA, 'proceeding');

    expect(scopeMatterA).toBe(`hearing-schedule:${matterId}:${procA}:matter`);
    expect(scopeMatterB).toBe(`hearing-schedule:${matterId}:${procB}:matter`);
    expect(scopeProcA).toBe(`hearing-schedule:${matterId}:${procA}:proceeding`);
    expect(new Set([scopeMatterA, scopeMatterB, scopeProcA]).size).toBe(3);
  });

  it('generates collision-free hearing cancel/reschedule scopes and preserves legacy helper', () => {
    const matterId = '11111111-1111-4111-8111-111111111111';
    const procId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const hearingId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

    const cancelMatter = hearingActionDraftScope('cancel', matterId, procId, hearingId, 'matter');
    const cancelProc = hearingActionDraftScope('cancel', matterId, procId, hearingId);
    const rescheduleProc = hearingActionDraftScope('reschedule', matterId, procId, hearingId, 'proceeding');

    expect(cancelMatter).toBe(`hearing-cancel:${matterId}:${procId}:${hearingId}:matter`);
    expect(cancelProc).toBe(`hearing-cancel:${matterId}:${procId}:${hearingId}:proceeding`);
    expect(rescheduleProc).toBe(`hearing-reschedule:${matterId}:${procId}:${hearingId}:proceeding`);
    expect(new Set([cancelMatter, cancelProc, rescheduleProc]).size).toBe(3);
    expect(hearingDraftOwner('actor-1', 'cancel', hearingId)).toBe(`actor-1:cancel-hearing${hearingId}`);
  });

  it('accepts a draft guard only when mount, pathname, key, and instanceToken all match', () => {
    const key = composeDraftKey('owner-1', 'hearing-schedule:m1:p1:matter');
    const guard = createDraftGuard({
      key,
      expectedPathname: '/matters/m1',
      mountId: 2,
      instanceToken: 7,
    });

    expect(
      isDraftGuardCurrent(guard, {
        mounted: true,
        mountId: 2,
        currentPathname: '/matters/m1',
        currentKey: key,
        currentInstanceToken: 7,
      })
    ).toBe(true);

    expect(
      isDraftGuardCurrent(guard, {
        mounted: false,
        mountId: 2,
        currentPathname: '/matters/m1',
        currentKey: key,
        currentInstanceToken: 7,
      })
    ).toBe(false);

    expect(
      isDraftGuardCurrent(guard, {
        mounted: true,
        mountId: 3,
        currentPathname: '/matters/m1',
        currentKey: key,
        currentInstanceToken: 7,
      })
    ).toBe(false);

    expect(
      isDraftGuardCurrent(guard, {
        mounted: true,
        mountId: 2,
        currentPathname: '/matters/m1/proceedings/p1',
        currentKey: key,
        currentInstanceToken: 7,
      })
    ).toBe(false);

    expect(
      isDraftGuardCurrent(guard, {
        mounted: true,
        mountId: 2,
        currentPathname: '/matters/m1',
        currentKey: composeDraftKey('owner-1', 'hearing-schedule:m1:p2:matter'),
        currentInstanceToken: 7,
      })
    ).toBe(false);

    expect(
      isDraftGuardCurrent(guard, {
        mounted: true,
        mountId: 2,
        currentPathname: '/matters/m1',
        currentKey: key,
        currentInstanceToken: 8,
      })
    ).toBe(false);

    expect(
      isDraftGuardCurrent(guard, {
        mounted: true,
        mountId: 2,
        currentPathname: null,
        currentKey: key,
        currentInstanceToken: 7,
      })
    ).toBe(false);
  });

  it('clears a stored draft only when the predicate matches the current entry', () => {
    const map = new Map<string, unknown>();
    const key = 'owner-1:inline-party:matter-new:CLIENT';
    map.set(key, { idempotencyKey: 'newer-key', name: 'طرف أحدث' });

    const deletedStale = clearDraftIfMatch<{ idempotencyKey: string }>(
      map,
      key,
      (current) => current?.idempotencyKey === 'old-key'
    );
    expect(deletedStale).toBe(false);
    expect(map.has(key)).toBe(true);

    const deletedMatch = clearDraftIfMatch<{ idempotencyKey: string }>(
      map,
      key,
      (current) => current?.idempotencyKey === 'newer-key'
    );
    expect(deletedMatch).toBe(true);
    expect(map.has(key)).toBe(false);
  });

  it('generates distinct inline party draft scopes across matters, roles, and contexts', () => {
    const matterA = '11111111-1111-4111-8111-111111111111';
    const matterB = '22222222-2222-4222-8222-222222222222';

    const newClient = inlinePartyDraftScope('matter-new', 'CLIENT');
    const detailAOpp = inlinePartyDraftScope('matter-detail', 'OPPONENT', matterA);
    const detailBOpp = inlinePartyDraftScope('matter-detail', 'OPPONENT', matterB);
    const detailAClient = inlinePartyDraftScope('matter-detail', 'CLIENT', matterA);

    expect(newClient).toBe('inline-party:matter-new:new:CLIENT');
    expect(detailAOpp).toBe(`inline-party:matter-detail:${matterA}:OPPONENT`);
    expect(detailBOpp).toBe(`inline-party:matter-detail:${matterB}:OPPONENT`);
    expect(detailAClient).toBe(`inline-party:matter-detail:${matterA}:CLIENT`);
    expect(new Set([newClient, detailAOpp, detailBOpp, detailAClient]).size).toBe(4);
  });

  it('preserves fresher local hearing mutations against stale RSC props and prunes once authoritative GET catches up', () => {
    const sortByDateId = (a: VersionedHearingLike, b: VersionedHearingLike) =>
      a.hearingDate.localeCompare(b.hearingDate) || a.id.localeCompare(b.id);
    const h1: VersionedHearingLike = { id: 'h1', hearingDate: '2027-01-10', status: 'SCHEDULED', version: 1 };
    const h2: VersionedHearingLike = { id: 'h2', hearingDate: '2027-01-20', status: 'SCHEDULED', version: 1 };
    const h1Rescheduled: VersionedHearingLike = { ...h1, status: 'RESCHEDULED' };

    const mutations = new Map<string, LocalHearingMutation<VersionedHearingLike>>([
      ['h1', { row: h1Rescheduled, seq: 1 }],
      ['h2', { row: h2, seq: 2 }],
    ]);

    // Stale RSC prop from after H1 (missing H2, still showing h1 as SCHEDULED v1)
    const afterStaleRsc = reconcileHearingsWithMutations([h1], mutations, sortByDateId);
    expect(afterStaleRsc.map((h) => [h.id, h.status, h.version])).toEqual([
      ['h1', 'RESCHEDULED', 1],
      ['h2', 'SCHEDULED', 1],
    ]);
    expect(mutations.size).toBe(2);

    // Authoritative GET started after H2 confirms h1 RESCHEDULED v2 and includes h2 v1
    const h1ServerV2: VersionedHearingLike = { ...h1, status: 'RESCHEDULED', version: 2 };
    const afterAuthoritativeGet = reconcileHearingsWithMutations(
      [h1ServerV2, h2],
      mutations,
      sortByDateId,
      2
    );
    expect(afterAuthoritativeGet.map((h) => [h.id, h.status, h.version])).toEqual([
      ['h1', 'RESCHEDULED', 2],
      ['h2', 'SCHEDULED', 1],
    ]);
    expect(mutations.size).toBe(0);
  });
});

describe('T20 UX-A inline party client validation', () => {
  const baseInput = {
    name: 'محمد أحمد إبراهيم السيد',
    primaryPhone: '',
    additionalPhonesText: '',
    email: '',
    address: '',
    notes: '',
    hasIdentity: false,
    identificationType: 'NATIONAL_ID' as const,
    identityNumber: '',
  };

  it('accepts Western, Arabic-Indic, and Persian phone digits with standard separators', () => {
    expect(isValidPartyPhoneNumber('01012345678')).toBe(true);
    expect(isValidPartyPhoneNumber('٠١٠١٢٣٤٥٦٧٨')).toBe(true);
    expect(isValidPartyPhoneNumber('۰۱۰۱۲۳۴۵۶۷۸')).toBe(true);
    expect(isValidPartyPhoneNumber('+20 (10) 1234-5678')).toBe(true);

    expect(isValidPartyPhoneNumber('12345')).toBe(false);
    expect(isValidPartyPhoneNumber('01012abc678')).toBe(false);
    expect(isValidPartyPhoneNumber('001234567890123456789')).toBe(false);
  });

  it('validates required name, long Arabic names, additional phones, email, and limits', () => {
    expect(validatePartyFormFields({ ...baseInput, name: '   ' }).fieldErrors.name).toBeTruthy();

    const exactMaxName = 'أ'.repeat(200);
    expect(validatePartyFormFields({ ...baseInput, name: exactMaxName }).fieldErrors.name).toBeUndefined();
    expect(validatePartyFormFields({ ...baseInput, name: 'أ'.repeat(201) }).fieldErrors.name).toBeTruthy();

    const withPhones = validatePartyFormFields({
      ...baseInput,
      primaryPhone: '٠١٠٠١٢٣٤٥٦٧',
      additionalPhonesText: '01234567890، ۰۱۱۱۲۳۴۵۶۷۸',
    });
    expect(withPhones.fieldErrors).toEqual({});
    expect(withPhones.normalizedAdditionalPhones).toEqual(['01234567890', '۰۱۱۱۲۳۴۵۶۷۸']);

    const tooManyPhones = Array.from({ length: 21 }, (_, idx) => `01000000${String(idx).padStart(3, '0')}`).join(', ');
    expect(
      validatePartyFormFields({ ...baseInput, additionalPhonesText: tooManyPhones }).fieldErrors.additionalPhones
    ).toBeTruthy();

    expect(
      validatePartyFormFields({ ...baseInput, email: 'bad-email' }).fieldErrors.email
    ).toBeTruthy();
    expect(
      validatePartyFormFields({ ...baseInput, email: 'client@office.test' }).fieldErrors.email
    ).toBeUndefined();
    expect(
      validatePartyFormFields({ ...baseInput, address: 'س'.repeat(501) }).fieldErrors.address
    ).toBeTruthy();
    expect(
      validatePartyFormFields({ ...baseInput, notes: 'م'.repeat(2001) }).fieldErrors.notes
    ).toBeTruthy();
  });

  it('validates 14-digit Egyptian National ID with Arabic-Indic or Western digits', () => {
    expect(
      validatePartyFormFields({
        ...baseInput,
        hasIdentity: true,
        identificationType: 'NATIONAL_ID',
        identityNumber: '٢٩٠٠١٠١١٢٣٤٥٦٧',
      }).fieldErrors.identityNumber
    ).toBeUndefined();

    expect(
      validatePartyFormFields({
        ...baseInput,
        hasIdentity: true,
        identificationType: 'NATIONAL_ID',
        identityNumber: '2900101-1234567',
      }).fieldErrors.identityNumber
    ).toBeUndefined();

    expect(
      validatePartyFormFields({
        ...baseInput,
        hasIdentity: true,
        identificationType: 'NATIONAL_ID',
        identityNumber: '2900101123456',
      }).fieldErrors.identityNumber
    ).toBeTruthy();

    expect(
      validatePartyFormFields({
        ...baseInput,
        hasIdentity: true,
        identificationType: 'PASSPORT',
        identityNumber: 'A12345678',
      }).fieldErrors.identityNumber
    ).toBeUndefined();
  });
});