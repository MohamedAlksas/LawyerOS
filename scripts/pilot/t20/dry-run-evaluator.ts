export type DryRunStatus = 'PASS' | 'FAIL' | 'BLOCKED' | 'NOT_RUN';

export interface DryRunCheck {
  id: string;
  section: 'DRY_RUN' | 'RESPONSIVE_A11Y' | 'FAILURE_TWO_DEVICE' | 'DATES';
  scenario: string;
  expected: string;
  actual: string;
  status: DryRunStatus;
  evidence?: string;
  coverageType?: 'DIRECT_PILOT_EXECUTION' | 'INDIRECT_CI' | 'NOT_OBSERVED_HUMAN';
}

export const REQUIRED_T20_DRY_RUN_CHECK_IDS = Object.freeze([
  'DR-00-SEED',
  'DR-01-LOGIN-MFA-RTL',
  'DR-02-TODAY-UNKNOWN-TIME',
  'DR-03-AGENDA-MONTH-COURT',
  'DR-04-SEARCH-MIXED',
  'DR-05-MATTER-PROCEEDING-PAPER',
  'DR-06-FINANCE-SEPARATION',
  'DR-07-PRIVACY-MASKING',
  'DR-08-DOC-20PAGE-AUTH-DOWNLOAD',
  'DR-09-HEARING-RESULT-UI',
  'DR-10-PRINT-MEDIA',
  'DR-11-ARABIC-ALERT-COUNTS',
  'A11Y-DESKTOP-1440',
  'A11Y-DESKTOP-1440-200PCT',
  'A11Y-TABLET-768',
  'A11Y-MOBILE-390',
  'DATE-UI-CURRENT-CAIRO',
  'DATE-UI-ALTERNATE-DATED-VIEW',
  'FAIL-A-OFFLINE-EMULATION',
  'FAIL-B1-PRESEND-FAILURE',
  'FAIL-B2-COMMIT-LOST-RESPONSE',
  'FAIL-B3-SAFE-RETRY',
  'FAIL-DE-TWO-DEVICE-CONFLICT',
  'FAIL-H-SESSION-REVOKED',
  'CLEANUP-BROWSER',
  'CLEANUP-SERVER',
  'CLEANUP-PRISMA',
  'CLEANUP-POOL',
  'CLEANUP-DATABASE',
]);

export interface ConcurrentConflictObservation {
  contextALoggedIn: boolean;
  contextBLoggedIn: boolean;
  contextAStartingVersion: number | null;
  contextBStartingVersion: number | null;
  firstSaveSucceeded: boolean;
  httpStatusIfUnexpected404OrError: number | null;
  persistedVersionAfterA: number | null;
  persistedNotesAfterA: string | null;
  expectedNotesA: string;
  conflictAlertVisible: boolean;
  conflictAlertText: string;
  persistedVersionAfterStaleB: number | null;
  persistedNotesAfterStaleB: string | null;
  staleNotesB: string;
  auditCountBefore: number;
  auditCountAfterA: number;
  auditCountAfterStaleB: number;
  recoverySucceeded: boolean;
  persistedVersionAfterRecovery: number | null;
  persistedNotesAfterRecovery: string | null;
  expectedNotesRecovered: string;
  auditCountAfterRecovery: number;
  errorMessage?: string;
}

export function evaluateConcurrentConflictOutcome(
  obs: ConcurrentConflictObservation
): { status: DryRunStatus; reason: string } {
  if (obs.errorMessage) {
    return { status: 'FAIL', reason: `Unexpected error during concurrent conflict drill: ${obs.errorMessage}` };
  }
  if (!obs.contextALoggedIn || !obs.contextBLoggedIn) {
    return { status: 'FAIL', reason: 'One or both browser contexts failed authentication.' };
  }
  if (obs.httpStatusIfUnexpected404OrError !== null && obs.httpStatusIfUnexpected404OrError >= 400) {
    return {
      status: 'FAIL',
      reason: `Unsupported or missing route returned HTTP ${obs.httpStatusIfUnexpected404OrError} (cannot fall back to PASS).`,
    };
  }
  if (obs.contextAStartingVersion === null || obs.contextBStartingVersion === null) {
    return { status: 'FAIL', reason: 'Missing starting version evidence for one or both contexts.' };
  }
  if (obs.contextAStartingVersion !== obs.contextBStartingVersion) {
    return {
      status: 'FAIL',
      reason: `Contexts did not start on the same version (A=${obs.contextAStartingVersion}, B=${obs.contextBStartingVersion}).`,
    };
  }
  if (!obs.firstSaveSucceeded) {
    return { status: 'FAIL', reason: 'First save from context A did not succeed.' };
  }
  const v0 = obs.contextAStartingVersion;
  if (obs.persistedVersionAfterA !== v0 + 1 || obs.persistedNotesAfterA !== obs.expectedNotesA) {
    return {
      status: 'FAIL',
      reason: `After A saved, expected version=${v0 + 1} with A notes, got version=${obs.persistedVersionAfterA}.`,
    };
  }
  if (!obs.conflictAlertVisible || !obs.conflictAlertText.includes('تعارض')) {
    return { status: 'FAIL', reason: 'Visible Arabic concurrency conflict message was not shown to context B.' };
  }
  if (obs.persistedNotesAfterStaleB === obs.staleNotesB) {
    return { status: 'FAIL', reason: 'Stale context B silently overwrote context A data.' };
  }
  if (
    obs.persistedVersionAfterStaleB !== v0 + 1 ||
    obs.persistedNotesAfterStaleB !== obs.expectedNotesA
  ) {
    return {
      status: 'FAIL',
      reason: `Expected A's edit to remain intact at version=${v0 + 1}, got version=${obs.persistedVersionAfterStaleB}.`,
    };
  }
  if (
    obs.auditCountAfterA !== obs.auditCountBefore + 1 ||
    obs.auditCountAfterStaleB !== obs.auditCountAfterA
  ) {
    return {
      status: 'FAIL',
      reason: `Unexpected audit mutation count (before=${obs.auditCountBefore}, afterA=${obs.auditCountAfterA}, afterStaleB=${obs.auditCountAfterStaleB}).`,
    };
  }
  if (
    !obs.recoverySucceeded ||
    obs.persistedVersionAfterRecovery !== v0 + 2 ||
    obs.persistedNotesAfterRecovery !== obs.expectedNotesRecovered ||
    obs.auditCountAfterRecovery !== obs.auditCountBefore + 2
  ) {
    return {
      status: 'FAIL',
      reason: `Explicit recovery failed (recovered=${obs.recoverySucceeded}, version=${obs.persistedVersionAfterRecovery}, audit=${obs.auditCountAfterRecovery}).`,
    };
  }
  return {
    status: 'PASS',
    reason: `Verified concurrent edit conflict: v${v0} -> v${v0 + 1} (A persisted) -> stale B rejected with Arabic conflict banner (zero overwrite, zero extra audit) -> explicit reload & save v${v0 + 2}.`,
  };
}

export interface EffectCounts {
  hearingResults: number;
  proceedingHearings: number;
  matterTasks: number;
  auditEvents: number;
}

export interface PreSendFailureObservation {
  before: EffectCounts;
  after: EffectCounts;
  hearingStatusAfter: string;
  uncertainBannerVisible: boolean;
  successBannerVisible: boolean;
  recoveryAvailable: boolean;
  errorMessage?: string;
}

export function evaluatePreSendFailureOutcome(
  obs: PreSendFailureObservation
): { status: DryRunStatus; reason: string } {
  if (obs.errorMessage) {
    return { status: 'FAIL', reason: `Unexpected error during pre-send failure drill: ${obs.errorMessage}` };
  }
  if (obs.hearingStatusAfter !== 'SCHEDULED') {
    return { status: 'FAIL', reason: `Hearing status changed after pre-send abort: ${obs.hearingStatusAfter}.` };
  }
  if (
    obs.after.hearingResults !== obs.before.hearingResults ||
    obs.after.proceedingHearings !== obs.before.proceedingHearings ||
    obs.after.matterTasks !== obs.before.matterTasks ||
    obs.after.auditEvents !== obs.before.auditEvents
  ) {
    return { status: 'FAIL', reason: 'Committed database effects were found after a pre-send abort.' };
  }
  if (obs.successBannerVisible) {
    return { status: 'FAIL', reason: 'Misleading success banner appeared after a pre-send abort.' };
  }
  if (!obs.uncertainBannerVisible || !obs.recoveryAvailable) {
    return { status: 'FAIL', reason: 'Honest Arabic uncertainty feedback or recovery control was missing.' };
  }
  return {
    status: 'PASS',
    reason: 'Pre-send abort produced zero committed DB effects, no success banner, honest Arabic uncertainty feedback, and clean recovery.',
  };
}

export interface UncertainCommitRetryObservation {
  before: EffectCounts;
  afterCommitBeforeAbort: EffectCounts;
  afterRetry: EffectCounts;
  committedResultId: string | null;
  finalResultId: string | null;
  uncertainBannerVisible: boolean;
  successBannerVisibleAfterAbort: boolean;
  successBannerVisibleAfterRetry: boolean;
  attempt1KeyHash: string | null;
  attempt2KeyHash: string | null;
  attempt1PayloadHash: string | null;
  attempt2PayloadHash: string | null;
  serverStatusAttempt1: number | null;
  serverStatusAttempt2: number | null;
  errorMessage?: string;
}

export function evaluateUncertainCommitAndRetryOutcome(
  obs: UncertainCommitRetryObservation
): { status: DryRunStatus; reason: string } {
  if (obs.errorMessage) {
    return { status: 'FAIL', reason: `Unexpected error during lost-response/retry drill: ${obs.errorMessage}` };
  }
  if (obs.serverStatusAttempt1 === null || obs.serverStatusAttempt1 >= 400 || !obs.committedResultId) {
    return { status: 'FAIL', reason: 'Initial real server commit did not succeed before response was withheld.' };
  }
  const commitDeltaOk =
    obs.afterCommitBeforeAbort.hearingResults === obs.before.hearingResults + 1 &&
    obs.afterCommitBeforeAbort.proceedingHearings === obs.before.proceedingHearings + 1 &&
    obs.afterCommitBeforeAbort.matterTasks === obs.before.matterTasks + 1 &&
    obs.afterCommitBeforeAbort.auditEvents === obs.before.auditEvents + 1;
  if (!commitDeltaOk) {
    return {
      status: 'FAIL',
      reason: `Expected exactly +1 committed result, next hearing, task, and audit before aborting response; got before=${JSON.stringify(obs.before)} afterCommit=${JSON.stringify(obs.afterCommitBeforeAbort)}.`,
    };
  }
  if (!obs.uncertainBannerVisible || obs.successBannerVisibleAfterAbort) {
    return {
      status: 'FAIL',
      reason: `Expected uncertain banner without success banner after lost response (uncertain=${obs.uncertainBannerVisible}, success=${obs.successBannerVisibleAfterAbort}).`,
    };
  }
  if (!obs.attempt1KeyHash || !obs.attempt2KeyHash || obs.attempt1KeyHash !== obs.attempt2KeyHash) {
    return { status: 'FAIL', reason: 'Retry did not reuse the exact same idempotency key hash.' };
  }
  if (!obs.attempt1PayloadHash || !obs.attempt2PayloadHash || obs.attempt1PayloadHash !== obs.attempt2PayloadHash) {
    return { status: 'FAIL', reason: 'Retry altered the canonical logical payload.' };
  }
  if (obs.serverStatusAttempt2 === null || obs.serverStatusAttempt2 >= 400 || !obs.successBannerVisibleAfterRetry) {
    return { status: 'FAIL', reason: 'Retry did not complete with confirmed UI success.' };
  }
  if (obs.finalResultId !== obs.committedResultId) {
    return { status: 'FAIL', reason: 'Retry returned a different result entity ID than the original commit.' };
  }
  const noDuplicateAfterRetry =
    obs.afterRetry.hearingResults === obs.afterCommitBeforeAbort.hearingResults &&
    obs.afterRetry.proceedingHearings === obs.afterCommitBeforeAbort.proceedingHearings &&
    obs.afterRetry.matterTasks === obs.afterCommitBeforeAbort.matterTasks &&
    obs.afterRetry.auditEvents === obs.afterCommitBeforeAbort.auditEvents;
  if (!noDuplicateAfterRetry) {
    return {
      status: 'FAIL',
      reason: `Duplicate business effects detected after retry (afterCommit=${JSON.stringify(obs.afterCommitBeforeAbort)}, afterRetry=${JSON.stringify(obs.afterRetry)}).`,
    };
  }
  return {
    status: 'PASS',
    reason: 'Verified real server commit before lost response, honest uncertain UI state, identical key/payload retry (hashes matched, raw key omitted), same committed entity ID, and zero duplicate effects.',
  };
}

export interface DryRunEvaluationVerdict {
  verdict: 'PASS' | 'FAIL';
  totalChecks: number;
  passed: number;
  failed: number;
  blocked: number;
  notRun: number;
  missingRequiredIds: string[];
  duplicateIds: string[];
  incompleteRequiredIds: string[];
}

export function evaluateDryRunSummary(
  checks: readonly DryRunCheck[],
  requiredIds: readonly string[] = REQUIRED_T20_DRY_RUN_CHECK_IDS
): DryRunEvaluationVerdict {
  const seen = new Map<string, number>();
  for (const c of checks) {
    seen.set(c.id, (seen.get(c.id) ?? 0) + 1);
  }
  const duplicateIds = Array.from(seen.entries())
    .filter(([, count]) => count > 1)
    .map(([id]) => id);
  const missingRequiredIds = requiredIds.filter((id) => !seen.has(id));
  const incompleteRequiredIds = requiredIds.filter((id) => {
    const match = checks.find((c) => c.id === id);
    return !match || match.status !== 'PASS';
  });

  const passed = checks.filter((c) => c.status === 'PASS').length;
  const failed = checks.filter((c) => c.status === 'FAIL').length;
  const blocked = checks.filter((c) => c.status === 'BLOCKED').length;
  const notRun = checks.filter((c) => c.status === 'NOT_RUN').length;

  const verdict: 'PASS' | 'FAIL' =
    failed === 0 &&
    blocked === 0 &&
    notRun === 0 &&
    missingRequiredIds.length === 0 &&
    duplicateIds.length === 0 &&
    incompleteRequiredIds.length === 0
      ? 'PASS'
      : 'FAIL';

  return {
    verdict,
    totalChecks: checks.length,
    passed,
    failed,
    blocked,
    notRun,
    missingRequiredIds,
    duplicateIds,
    incompleteRequiredIds,
  };
}
