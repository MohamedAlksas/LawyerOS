import { it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  REVIEWED_FORWARD_SAFE_MIGRATIONS,
  verifyAdditiveForwardSafeSql,
} from '../../../../ops/scripts/release-baseline.mjs';
import {
  actions,
  presets,
  policySchema,
  presetPolicy,
  permits,
  allowsLogin,
  partyFields,
  withinHours,
} from '@/modules/identity/team/policy';
import { POST } from '@/app/api/team/route';

const ordinary = { domain: 'office', matterAssigned: false } as const;

it('locks the migration to reviewed bytes including removal of the implicit role', () => {
  const spec = REVIEWED_FORWARD_SAFE_MIGRATIONS['20270102000000_team_identity'];
  const sql = readFileSync(spec.path, 'utf8');
  expect(verifyAdditiveForwardSafeSql(sql, spec).ok).toBe(true);
  expect(() =>
    verifyAdditiveForwardSafeSql(sql.replace('DROP DEFAULT', "SET DEFAULT 'OWNER'"), spec),
  ).toThrow('FORWARD_SAFE_SQL_REJECTED');
});

it('keeps all HTTP entry points for team commands dark even for an invitation', async () => {
  const response = await POST(
    new Request('https://office.test/api/team', { method: 'POST', body: '{}' }),
  );
  expect(response.status).toBe(404);
  expect(response.headers.get('Cache-Control')).toContain('no-store');
});

it('validates every preset and rejects malformed or delegated owner powers', () => {
  expect(actions).toHaveLength(55);
  for (const preset of presets) {
    const p = presetPolicy(preset);
    expect(permits(p, 'R07', ordinary)).toBe(false);
    for (const action of actions) {
      expect(permits(p, action, { ...ordinary, domain: 'financial' })).toBe(false);
      expect(permits(p, action, { ...ordinary, domain: 'private' })).toBe(false);
    }
    for (const patch of [
      { R07: 'on' },
      { M01: 'own' },
      { M08: 'all' },
      { WRITE_FINANCE: 'on' },
      { M01: undefined },
    ]) {
      expect(policySchema.safeParse({ ...p, grants: { ...p.grants, ...patch } }).success).toBe(
        false,
      );
    }
    for (const patch of [
      { S06: false },
      { S05: 999 },
      { S01: false },
      { S02: false },
      { S07: { start: '25:00', end: '08:00' } },
    ]) {
      expect(policySchema.safeParse({ ...p, access: { ...p.access, ...patch } }).success).toBe(
        false,
      );
    }
  }
  const reader = presetPolicy('reader');
  expect(actions.filter((a) => reader.grants[a] !== 'off')).toEqual([
    'M01',
    'H01',
    'P01',
    'D01',
    'T01',
    'R05',
  ]);
  expect(actions.every((a) => !permits(presetPolicy('custom'), a, ordinary))).toBe(true);
});

it('preserves office visibility and intersects parent, field, ownership and action dependencies', () => {
  const p = presetPolicy('office');
  expect(permits(p, 'M01', ordinary)).toBe(true);
  expect(permits(p, 'M07', ordinary)).toBe(false);
  expect(permits(p, 'M07', { ...ordinary, ownNote: true })).toBe(true);
  expect(permits(p, 'M08', ordinary)).toBe(false);
  expect(permits(presetPolicy('senior'), 'M08', ordinary)).toBe(true);
  expect(permits(p, 'T07', { ...ordinary, ownTask: false })).toBe(false);
  expect(permits(p, 'T07', { ...ordinary, ownTask: true })).toBe(true);
  expect(permits(p, 'D04', ordinary)).toBe(false);
  expect(permits(p, 'D04', { ...ordinary, visibility: 'SHARED' })).toBe(true);
  p.grants.D09 = 'on';
  expect(permits(p, 'D04', { ...ordinary, visibility: 'CONFIDENTIAL' })).toBe(true);
  expect(permits(p, 'D04', { ...ordinary, visibility: 'OWNER_ONLY' })).toBe(false);
  p.grants.D02 = 'off';
  expect(permits(p, 'D03', { ...ordinary, visibility: 'SHARED' })).toBe(false);
  p.grants.P04 = 'off';
  p.grants.P06 = 'on';
  expect(partyFields(p, ordinary)).toMatchObject({ phones: false, address: true, identity: false });
  expect(partyFields(p, { ...ordinary, fresh: true }).identity).toBe(true);
  p.grants.M03 = 'assigned';
  expect(permits(p, 'M03', ordinary)).toBe(false);
  expect(permits(p, 'M03', { ...ordinary, matterAssigned: true })).toBe(true);
  p.grants.M01 = 'assigned';
  expect(permits(p, 'H04', { ...ordinary, hearingAssigned: true })).toBe(false);
  expect(permits(p, 'R04', ordinary)).toBe(false);
  expect(presetPolicy('office').grants.M01).toBe('all');
});

it('checks Cairo overnight hours including DST, expiry, profile cap, passkeys and absolute trust age', () => {
  const access = presetPolicy('office').access;
  const now = new Date('2026-01-01T20:00:00Z');
  const login = { method: 'passkey_uv', registeredProfiles: 3 } as const;
  expect(allowsLogin(access, login, now)).toBe(true);
  expect(allowsLogin(access, { ...login, registeredProfiles: 4 }, now)).toBe(false);
  expect(
    allowsLogin(access, { ...login, rememberedAt: new Date(now.getTime() - 7 * 86400000) }, now),
  ).toBe(false);
  expect(allowsLogin({ ...access, S03: false }, login, now)).toBe(false);
  expect(allowsLogin({ ...access, S04: false }, { ...login, rememberedAt: now }, now)).toBe(false);
  expect(allowsLogin(access, { ...login, method: 'backup_code', rememberedAt: now }, now)).toBe(
    false,
  );
  access.S07 = { start: '22:00', end: '06:00' };
  expect(withinHours(access, now)).toBe(true);
  expect(withinHours(access, new Date('2026-01-02T04:00:00Z'))).toBe(false);
  expect(withinHours(access, new Date('2026-07-02T19:00:00Z'))).toBe(true);
  expect(withinHours({ ...access, S08: now.toISOString() }, now)).toBe(false);
});
