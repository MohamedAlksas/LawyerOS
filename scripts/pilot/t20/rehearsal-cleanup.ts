import type { DryRunCheck } from './dry-run-evaluator';

type Action = () => Promise<unknown>;

export interface RehearsalResources {
  browser?: Action;
  server?: Action;
  prisma?: Action;
  pool: Action;
  database: Action;
}

// Release independent resources even when an earlier release fails. Never force-drop
// the database while a server we could not stop might still be using it.
export async function cleanupRehearsal(resources: RehearsalResources): Promise<DryRunCheck[]> {
  const checks: DryRunCheck[] = [];
  async function release(name: keyof RehearsalResources, blocked = false) {
    const action = resources[name];
    if (!action) return true;
    const check: DryRunCheck = {
      id: 'CLEANUP-' + name.toUpperCase(),
      section: 'DRY_RUN', scenario: 'Release disposable ' + name,
      expected: 'Resource released before final verdict',
      actual: 'Released', status: 'PASS', coverageType: 'DIRECT_PILOT_EXECUTION',
    };
    if (blocked) {
      check.status = 'BLOCKED';
      check.actual = 'Database retained for reconciliation after server shutdown failure.';
    } else {
      try {
        await action();
      } catch {
        check.status = 'FAIL';
        check.actual = 'Release failed for ' + name + '. Inspect owned resources before retry.';
      }
    }
    checks.push(check);
    return check.status === 'PASS';
  }
  await release('browser');
  const stopped = await release('server');
  await release('prisma');
  await release('pool');
  await release('database', !stopped);
  return checks;
}
