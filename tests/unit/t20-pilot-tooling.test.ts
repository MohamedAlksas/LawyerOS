import { describe, it, expect } from 'vitest';
import {
  assertSafeT20Target,
  T20TargetSafetyError,
} from '../../scripts/pilot/t20/env-guard';
import {
  buildT20DatasetPlan,
  T20_EXPECTED_FINANCE_M1,
  T20_EXPECTED_FINANCE_M2,
} from '../../scripts/pilot/t20/dataset-spec';
import {
  buildSynthetic20PagePdfPure,
  buildSyntheticCameraPhotoJpeg,
  buildSyntheticRejectedExe,
  countPdfPages,
  SYNTHETIC_ARABIC_BANNER,
} from '../../scripts/pilot/t20/synthetic-files';

const VALID_PERSISTENT_ENV: Record<string, string> = {
  LAWOFFICE_T20_PILOT_MODE: 'PILOT_PERSISTENT',
  LAWOFFICE_T20_EXPECTED_DB: 'lawoffice_t20_pilot',
  LAWOFFICE_T20_EXPECTED_PORT: '55440',
  LAWOFFICE_T20_EXPECTED_ROLE: 'lawoffice_t20_pilot_user',
  DATABASE_URL: 'postgresql://lawoffice_t20_pilot_user:synthetic@127.0.0.1:55440/lawoffice_t20_pilot?schema=public',
  BETTER_AUTH_URL: 'http://127.0.0.1:3200',
  DOCUMENTS_STORAGE_ROOT: 'D:\\LawOffice-T20-Runtime\\storage\\documents',
  LAWOFFICE_OPS_DIR: 'D:\\LawOffice-T20-Runtime\\ops',
};

const VALID_DISPOSABLE_ENV: Record<string, string> = {
  LAWOFFICE_T20_PILOT_MODE: 'PILOT_DISPOSABLE_VERIFY',
  LAWOFFICE_T20_EXPECTED_DB: 'lawoffice_t20_test',
  LAWOFFICE_T20_EXPECTED_PORT: '55441',
  LAWOFFICE_T20_EXPECTED_ROLE: 'lawoffice_t20_test_user',
  DATABASE_URL: 'postgresql://lawoffice_t20_test_user:synthetic@127.0.0.1:55441/lawoffice_t20_test?schema=public',
  BETTER_AUTH_URL: 'http://127.0.0.1:3210',
  DOCUMENTS_STORAGE_ROOT: 'D:\\LawOffice-T20-Runtime\\test-storage\\documents',
  LAWOFFICE_OPS_DIR: 'D:\\LawOffice-T20-Runtime\\test-ops',
};

function expectGuardError(fn: () => unknown, expectedCode: string): void {
  try {
    fn();
    throw new Error(`Expected T20TargetSafetyError(${expectedCode}), but call succeeded.`);
  } catch (err) {
    expect(err).toBeInstanceOf(T20TargetSafetyError);
    expect((err as T20TargetSafetyError).code).toBe(expectedCode);
  }
}

describe('T20 Pilot Environment Guard (synthetic configs only)', () => {
  it('accepts valid isolated persistent pilot target', () => {
    const result = assertSafeT20Target(VALID_PERSISTENT_ENV, {
      expectedMode: 'PILOT_PERSISTENT',
      allowDestructive: false,
      repoRoot: 'D:\\Lawyer-T20-Pilot',
    });
    expect(result.mode).toBe('PILOT_PERSISTENT');
    expect(result.databaseName).toBe('lawoffice_t20_pilot');
    expect(result.databasePort).toBe(55440);
    expect(result.databaseRole).toBe('lawoffice_t20_pilot_user');
  });

  it('accepts valid disposable verification target', () => {
    const result = assertSafeT20Target(VALID_DISPOSABLE_ENV, {
      expectedMode: 'PILOT_DISPOSABLE_VERIFY',
      allowDestructive: true,
      repoRoot: 'D:\\Lawyer-T20-Pilot',
    });
    expect(result.mode).toBe('PILOT_DISPOSABLE_VERIFY');
    expect(result.databaseName).toBe('lawoffice_t20_test');
  });

  it('rejects missing or mismatched pilot mode marker', () => {
    expectGuardError(
      () => assertSafeT20Target({ ...VALID_PERSISTENT_ENV, LAWOFFICE_T20_PILOT_MODE: undefined }, { expectedMode: 'PILOT_PERSISTENT' }),
      'MISSING_PILOT_MODE'
    );
    expectGuardError(
      () => assertSafeT20Target({ ...VALID_PERSISTENT_ENV, LAWOFFICE_T20_PILOT_MODE: 'PILOT_DISPOSABLE_VERIFY' }, { expectedMode: 'PILOT_PERSISTENT' }),
      'PILOT_MODE_MISMATCH'
    );
  });

  it('rejects missing, malformed, or non-loopback DATABASE_URL', () => {
    expectGuardError(
      () => assertSafeT20Target({ ...VALID_PERSISTENT_ENV, DATABASE_URL: undefined }, { expectedMode: 'PILOT_PERSISTENT' }),
      'MISSING_DATABASE_URL'
    );
    expectGuardError(
      () => assertSafeT20Target({ ...VALID_PERSISTENT_ENV, DATABASE_URL: 'not-a-valid-url' }, { expectedMode: 'PILOT_PERSISTENT' }),
      'MALFORMED_DATABASE_URL'
    );
    expectGuardError(
      () =>
        assertSafeT20Target(
          { ...VALID_PERSISTENT_ENV, DATABASE_URL: 'postgresql://lawoffice_t20_pilot_user:pw@db.example.com:55440/lawoffice_t20_pilot' },
          { expectedMode: 'PILOT_PERSISTENT' }
        ),
      'NON_LOOPBACK_DB_HOST'
    );
  });

  it('rejects protected owner preview port 12015, DB diwan_preview_41, app port 3001, and preview paths', () => {
    expectGuardError(
      () =>
        assertSafeT20Target(
          {
            ...VALID_DISPOSABLE_ENV,
            LAWOFFICE_T20_EXPECTED_PORT: undefined,
            DATABASE_URL: 'postgresql://someone:synthetic@127.0.0.1:12015/lawoffice_t20_test',
          },
          { expectedMode: 'PILOT_DISPOSABLE_VERIFY' }
        ),
      'PROTECTED_PREVIEW_DB_PORT'
    );

    expectGuardError(
      () =>
        assertSafeT20Target(
          {
            ...VALID_DISPOSABLE_ENV,
            LAWOFFICE_T20_EXPECTED_DB: undefined,
            DATABASE_URL: 'postgresql://someone:synthetic@127.0.0.1:55441/diwan_preview_41',
          },
          { expectedMode: 'PILOT_DISPOSABLE_VERIFY' }
        ),
      'PROTECTED_PREVIEW_DB_NAME'
    );

    expectGuardError(
      () =>
        assertSafeT20Target(
          { ...VALID_DISPOSABLE_ENV, BETTER_AUTH_URL: 'http://127.0.0.1:3001' },
          { expectedMode: 'PILOT_DISPOSABLE_VERIFY' }
        ),
      'PROTECTED_PREVIEW_APP_PORT'
    );

    expectGuardError(
      () =>
        assertSafeT20Target(
          { ...VALID_DISPOSABLE_ENV, DOCUMENTS_STORAGE_ROOT: 'D:\\Diwan-Preview-41-1226\\data\\documents' },
          { expectedMode: 'PILOT_DISPOSABLE_VERIFY' }
        ),
      'PROTECTED_PREVIEW_PATH'
    );

    expectGuardError(
      () =>
        assertSafeT20Target(
          { ...VALID_DISPOSABLE_ENV, LAWOFFICE_OPS_DIR: 'C:\\Users\\Alksas\\AppData\\Local\\DiwanPreview41-1226' },
          { expectedMode: 'PILOT_DISPOSABLE_VERIFY' }
        ),
      'PROTECTED_PREVIEW_PATH'
    );
  });

  it('rejects destructive operations on PILOT_PERSISTENT and blocks disposable mode from targeting persistent pilot DB', () => {
    expectGuardError(
      () => assertSafeT20Target(VALID_PERSISTENT_ENV, { expectedMode: 'PILOT_PERSISTENT', allowDestructive: true }),
      'DESTRUCTIVE_ON_PERSISTENT_FORBIDDEN'
    );
    expectGuardError(
      () =>
        assertSafeT20Target(
          {
            ...VALID_DISPOSABLE_ENV,
            LAWOFFICE_T20_EXPECTED_DB: undefined,
            LAWOFFICE_T20_EXPECTED_PORT: undefined,
            DATABASE_URL: 'postgresql://lawoffice_t20_test_user:synthetic@127.0.0.1:55441/lawoffice_t20_pilot',
          },
          { expectedMode: 'PILOT_DISPOSABLE_VERIFY' }
        ),
      'DISPOSABLE_TARGETS_PERSISTENT_DB'
    );
    expectGuardError(
      () =>
        assertSafeT20Target(
          {
            ...VALID_DISPOSABLE_ENV,
            LAWOFFICE_T20_EXPECTED_PORT: undefined,
            DATABASE_URL: 'postgresql://lawoffice_t20_test_user:synthetic@127.0.0.1:55440/lawoffice_t20_test',
          },
          { expectedMode: 'PILOT_DISPOSABLE_VERIFY' }
        ),
      'DISPOSABLE_TARGETS_PERSISTENT_PORT'
    );
  });

  it('rejects storage root inside repo public/ or .next/', () => {
    expectGuardError(
      () =>
        assertSafeT20Target(
          { ...VALID_PERSISTENT_ENV, DOCUMENTS_STORAGE_ROOT: 'D:\\Lawyer-T20-Pilot\\public\\docs' },
          { expectedMode: 'PILOT_PERSISTENT', repoRoot: 'D:\\Lawyer-T20-Pilot' }
        ),
      'STORAGE_INSIDE_PUBLIC'
    );
    expectGuardError(
      () =>
        assertSafeT20Target(
          { ...VALID_PERSISTENT_ENV, DOCUMENTS_STORAGE_ROOT: 'D:\\Lawyer-T20-Pilot\\.next\\docs' },
          { expectedMode: 'PILOT_PERSISTENT', repoRoot: 'D:\\Lawyer-T20-Pilot' }
        ),
      'STORAGE_INSIDE_BUILD'
    );
  });
});

describe('T20 Synthetic Dataset Invariants', () => {
  const plan = buildT20DatasetPlan('2026-12-27');

  it('defines five core active matters with required scoped party relationships and separate Matter/Proceeding identities', () => {
    expect(plan.matters).toHaveLength(5);
    expect(plan.parties).toHaveLength(10);
    expect(plan.proceedings).toHaveLength(6);

    // One client (P1) in two independent matters (M1, M2)
    const p1Matters = plan.matters.filter((m) =>
      m.parties.some((mp) => mp.partyKey === 'P1' && mp.role === 'CLIENT')
    );
    expect(p1Matters.map((m) => m.key)).toEqual(['M1', 'M2']);

    // One matter (M3) with two clients (P4, P5) and long mixed Arabic/Latin title
    const m3 = plan.matters.find((m) => m.key === 'M3')!;
    const m3Clients = m3.parties.filter((mp) => mp.role === 'CLIENT');
    expect(m3Clients.map((c) => c.partyKey)).toEqual(['P4', 'P5']);
    expect(m3.title.length).toBeGreaterThan(100);
    expect(m3.title).toContain('BL-2026-8891-EG');

    // First-instance (PR1A) and linked appeal (PR1B) in M1
    const pr1a = plan.proceedings.find((p) => p.key === 'PR1A')!;
    const pr1b = plan.proceedings.find((p) => p.key === 'PR1B')!;
    expect(pr1a.matterKey).toBe('M1');
    expect(pr1a.instance).toBe('FIRST_INSTANCE');
    expect(pr1b.matterKey).toBe('M1');
    expect(pr1b.instance).toBe('APPEAL');
    expect(pr1b.parentKey).toBe('PR1A');
    expect(pr1b.courtKey).not.toBe(pr1a.courtKey);
  });

  it('uses reserved .test emails and keeps unknown hearing times strictly null', () => {
    for (const p of plan.parties) {
      expect(p.email.endsWith('@diwan.test')).toBe(true);
    }
    const h2 = plan.hearings.find((h) => h.key === 'H2')!;
    const h6 = plan.hearings.find((h) => h.key === 'H6')!;
    expect(h2.hearingTime).toBeNull();
    expect(h6.hearingTime).toBeNull();

    const dl1 = plan.deadlines.find((d) => d.key === 'DL1')!;
    const dl2 = plan.deadlines.find((d) => d.key === 'DL2')!;
    expect(dl1.confirmInSetup).toBe(false);
    expect(dl2.confirmInSetup).toBe(true);
  });

  it('maintains independent expected financial category balances in exact bigint piastres', () => {
    expect(T20_EXPECTED_FINANCE_M1.agreedFeesPiastres - T20_EXPECTED_FINANCE_M1.feePaymentPiastres).toBe(
      T20_EXPECTED_FINANCE_M1.outstandingFeesPiastres
    );
    expect(T20_EXPECTED_FINANCE_M1.outstandingFeesPiastres).toBe(600_000n);
    expect(T20_EXPECTED_FINANCE_M1.outstandingExpensesPiastres).toBe(75_000n);
    expect(
      T20_EXPECTED_FINANCE_M1.clientAdvanceReceivedPiastres -
        T20_EXPECTED_FINANCE_M1.clientAdvanceSpentPiastres
    ).toBe(T20_EXPECTED_FINANCE_M1.remainingAdvancePiastres);
    expect(T20_EXPECTED_FINANCE_M1.remainingAdvancePiastres).toBe(150_000n);

    // M2 reversal drill stays independent
    expect(T20_EXPECTED_FINANCE_M2.agreedFeesPiastres - T20_EXPECTED_FINANCE_M2.feePaymentPiastres).toBe(
      T20_EXPECTED_FINANCE_M2.outstandingFeesPiastres
    );
    expect(T20_EXPECTED_FINANCE_M2.outstandingFeesPiastres).toBe(400_000n);
  });

  it('generates valid synthetic document fixtures with exact 20-page PDF count', () => {
    const pdf20 = buildSynthetic20PagePdfPure('T20 Unit Check', 20);
    expect(pdf20.subarray(0, 8).toString('ascii')).toBe('%PDF-1.4');
    expect(countPdfPages(pdf20)).toBe(20);
    expect(SYNTHETIC_ARABIC_BANNER).toContain('مستند تجريبي');

    const jpeg = buildSyntheticCameraPhotoJpeg();
    expect(jpeg[0]).toBe(0xff);
    expect(jpeg[1]).toBe(0xd8);
    expect(jpeg[jpeg.byteLength - 2]).toBe(0xff);
    expect(jpeg[jpeg.byteLength - 1]).toBe(0xd9);

    const exe = buildSyntheticRejectedExe();
    expect(exe.subarray(0, 2).toString('ascii')).toBe('MZ');
  });
});
