import { describe, expect, it } from 'vitest';
import { cleanupRehearsal } from '../../scripts/pilot/t20/rehearsal-cleanup';
import {
  evaluateDryRunSummary, REQUIRED_T20_DRY_RUN_CHECK_IDS, type DryRunCheck,
} from '../../scripts/pilot/t20/dry-run-evaluator';

const before: DryRunCheck[] = REQUIRED_T20_DRY_RUN_CHECK_IDS
  .filter(id => !id.startsWith('CLEANUP-'))
  .map(id => ({ id, section: 'DRY_RUN', scenario: id, expected: 'ok', actual: 'ok', status: 'PASS' }));

async function exercise(failure?: string) {
  const calls: string[] = [];
  const release = (name: string) => async () => {
    calls.push(name);
    if (failure === name) throw new Error('sensitive details');
  };
  const checks = await cleanupRehearsal({
    browser: release('browser'), server: release('server'),
    prisma: release('prisma'), pool: release('pool'), database: release('database'),
  });
  return { calls, checks, result: evaluateDryRunSummary([...before, ...checks]) };
}

describe('R2-05 — mandatory cleanup evidence', () => {
  it('requires complete teardown before passing', async () => {
    expect(evaluateDryRunSummary(before).verdict).toBe('FAIL');
    const run = await exercise();
    expect(run.calls).toEqual(['browser', 'server', 'prisma', 'pool', 'database']);
    expect(run.result.verdict).toBe('PASS');
  });
  it.each(['browser', 'server', 'prisma', 'pool', 'database'])('prevents PASS if %s release fails', async step => {
    const run = await exercise(step);
    expect(run.result.verdict).toBe('FAIL');
    expect(run.result.failed).toBe(1);
    expect(run.result.blocked).toBe(step === 'server' ? 1 : 0);
    expect(run.calls.includes('database')).toBe(step !== 'server');
    expect(run.calls).toContain('pool');
    expect(JSON.stringify(run.checks)).not.toContain('sensitive details');
  });
});
