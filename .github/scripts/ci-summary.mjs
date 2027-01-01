#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MANDATORY_CI_JOBS = Object.freeze([
  'quality-and-build',
  'integration',
  'e2e',
  'release-verify-amd64',
  'release-verify-arm64',
  'recovery-t19',
  'recovery-t20',
]);

export const MAX_SUMMARY_BYTES = 1024 * 1024;
const GIT_SHA_RE = /^[0-9a-f]{40}$/;
const SAFE_ERROR_CODE_RE = /^[A-Z0-9_.-]{1,64}$/;
const SAFE_TOKEN_RE = /^[A-Za-z0-9_.:/-]{1,80}$/;
const SAFE_TEST_PATH_RE = /^tests\/[A-Za-z0-9_./-]+\.(?:test|spec)\.ts$/;
const KNOWN_RESULTS = new Set(['success', 'failure', 'cancelled', 'skipped']);
const KNOWN_FAILURE_CATEGORIES = new Set([
  'none',
  'invalid_report',
  'missing_planned_files',
  'unexpected_files',
  'test_failure',
  'skipped_tests',
  'flaky_tests',
  'report_unsuccessful',
  'missing_tests',
  'runner_errors',
  'duplicate_tests',
  'extra_tests',
  'unexpected_failures',
  'unexplained_skips',
  'remote_helper_threshold',
  'missing_summary',
  'invalid_summary',
  'malformed_needs_json',
  'missing_job',
  'invalid_job_entry',
  'job_failure',
  'job_cancelled',
  'job_skipped',
  'non_success_result',
]);
const KNOWN_IMAGE_SOURCES = new Set(['ghcr', 'ecr', 'hub', 'default']);
const KNOWN_RESTIC_SOURCES = new Set(['host', 'pinned_image', 'unknown']);
const KNOWN_E2E_MODES = new Set(['default', 'remote_windows_helper']);

const ALLOWED_RECOVERY_CHECKS = Object.freeze([
  // T19
  'buildIdentityMatched',
  'restoreCertified',
  'legacyMetadataWaivedFalse',
  'firstMissingAbsent',
  'backupMarkerUnchanged',
  'externalReportDisabled',
  'appLoginVerified',
  'recoveryCodeVerified',
  'oldSessionRejectedVerified',
  'pdfAndFinanceVerified',
  'jobsBlockedVerified',
  'restoreModeEnforced',
  // T20
  'stage2AppVerifyExecuted',
  'stage2AppVerifyCertified',
  'preBackupSessionRejected',
  'workerBlockedVerified',
  'scheduledRunChainVerified',
  'workerReplayNoopVerified',
  'workerOverlapBlocked',
  'driveDriftRepairVerified',
  'faultsRecoveredAndPreserved',
  'sourceRepoDeletedBeforeRestore',
  'ociClosedBeforeDriveRestore',
  'driveProductionHttpAdapter',
  'independentRestoresVerified',
  'ociWriterNoObjectRead',
  'disabledOciZeroRequests',
  'securityChecksPassed',
  // Shared
  'rpoTargetMet',
  'rtoTargetMet',
]);

const ALLOWED_RECOVERY_COUNTS = Object.freeze([
  // T19
  'manifestFileCount',
  'verifiedFileCount',
  'identitiesVerifiedCount',
  'revokedSessionsCount',
  // T20
  'generationsVerified',
  'independentRestoreTargetsVerified',
  'gen3MaxSubrequestsPerTick',
  'gen2LanSkipped',
  'gen2OciHeadVerified',
  'gen2DriveSkipped',
  'gen3OciSkippedImmutable',
  'gen3DriveSkipped',
  'driveDriftRepairedObjects',
  'telegramAlertsCaptured',
]);

const ALLOWED_RECOVERY_CHECKS_SET = new Set(ALLOWED_RECOVERY_CHECKS);
const ALLOWED_RECOVERY_COUNTS_SET = new Set(ALLOWED_RECOVERY_COUNTS);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isNonNegFinite(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isNonNegInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function redactInlineSecrets(text) {
  return String(text ?? '')
    .replace(/postgres(?:ql)?:\/\/\S+/gi, '<redacted-url>')
    .replace(/\bBearer\s+\S+/gi, 'Bearer <redacted>');
}

/**
 * Escapes dynamic text for safe inclusion inside GitHub Markdown tables and prose.
 */
export function escapeMarkdown(value, maxLen = 120) {
  return redactInlineSecrets(value)
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/`/g, "'")
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .trim()
    .slice(0, maxLen);
}

function formatDurationMs(value) {
  if (!isNonNegFinite(value)) return 'n/a';
  if (value < 1000) return `${Math.round(value)}ms`;
  return `${(value / 1000).toFixed(2)}s`;
}

function formatSeconds(value) {
  if (!isNonNegFinite(value)) return 'n/a';
  return `${value}s`;
}

function sanitizeAttempt(raw, env = process.env) {
  for (const candidate of [raw, env?.GITHUB_RUN_ATTEMPT]) {
    if (typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate >= 1) {
      return String(candidate);
    }
    if (typeof candidate === 'string' && /^[1-9][0-9]*$/.test(candidate.trim())) {
      return candidate.trim();
    }
  }
  return 'unknown';
}

function sanitizeSha(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return GIT_SHA_RE.test(trimmed) ? trimmed : null;
}

function sanitizeCategory(raw, fallback = 'invalid_summary') {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  return KNOWN_FAILURE_CATEGORIES.has(trimmed) ? trimmed : 'non_success_result';
}

function sanitizeSafeToken(raw, fallback = 'unknown') {
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (!trimmed || !SAFE_TOKEN_RE.test(trimmed) || trimmed.includes('..')) {
    return fallback;
  }
  return escapeMarkdown(trimmed, 80);
}

function sanitizeTestPath(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/\\/g, '/');
  if (!SAFE_TEST_PATH_RE.test(trimmed) || trimmed.includes('..')) {
    return null;
  }
  return escapeMarkdown(trimmed, 120);
}

function readJsonAllowlisted(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return { ok: false, reason: 'missing_summary' };
  }
  const resolved = path.resolve(filePath.trim());
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch {
    return { ok: false, reason: 'missing_summary' };
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size === 0 || stat.size > MAX_SUMMARY_BYTES) {
    return { ok: false, reason: 'invalid_summary' };
  }
  let raw;
  try {
    raw = fs.readFileSync(resolved, 'utf8');
  } catch {
    return { ok: false, reason: 'invalid_summary' };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, reason: 'invalid_summary' };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, reason: 'invalid_summary' };
  }
  return { ok: true, data: parsed };
}

function writeSummaryOutput(markdown, { summaryFile = null, env = process.env, writeStdout = null } = {}) {
  const target = summaryFile || (env?.GITHUB_STEP_SUMMARY ? String(env.GITHUB_STEP_SUMMARY).trim() : '');
  const payload = `${markdown.trimEnd()}\n\n`;
  if (target) {
    fs.mkdirSync(path.dirname(path.resolve(target)), { recursive: true });
    fs.appendFileSync(path.resolve(target), payload, 'utf8');
    return;
  }
  if (typeof writeStdout === 'function') {
    writeStdout(payload);
  } else {
    process.stdout.write(payload);
  }
}

// ---------------------------------------------------------------------------
// 1. Aggregate gate
// ---------------------------------------------------------------------------

/**
 * Evaluates GitHub Actions `toJSON(needs)` strictly against MANDATORY_CI_JOBS.
 * Fails closed on malformed JSON, non-objects, missing jobs, or any result !== 'success'.
 */
export function evaluateAggregateGate({
  needsRaw,
  githubSha = null,
  eventName = null,
  prHeadSha = null,
  attempt = null,
} = {}) {
  const attemptText = sanitizeAttempt(attempt, {});
  const checkoutSha = sanitizeSha(githubSha);
  const isPr = eventName === 'pull_request';
  const verifiedPrHead = isPr ? sanitizeSha(prHeadSha) : null;

  const lines = [];
  let parsed = null;
  let rootCategory = 'none';

  if (typeof needsRaw === 'string' && needsRaw.trim().length > 0) {
    try {
      const candidate = JSON.parse(needsRaw);
      if (isPlainObject(candidate)) {
        parsed = candidate;
      } else {
        rootCategory = 'malformed_needs_json';
      }
    } catch {
      rootCategory = 'malformed_needs_json';
    }
  } else {
    rootCategory = 'malformed_needs_json';
  }

  const rows = [];
  let allSuccess = parsed !== null;

  for (const job of MANDATORY_CI_JOBS) {
    if (parsed === null) {
      rows.push({ job, result: 'unavailable', failureCategory: 'malformed_needs_json' });
      allSuccess = false;
      continue;
    }
    if (!Object.hasOwn(parsed, job)) {
      rows.push({ job, result: 'missing', failureCategory: 'missing_job' });
      allSuccess = false;
      continue;
    }
    const entry = parsed[job];
    if (!isPlainObject(entry)) {
      rows.push({ job, result: 'invalid', failureCategory: 'invalid_job_entry' });
      allSuccess = false;
      continue;
    }
    const rawResult = typeof entry.result === 'string' ? entry.result.trim().toLowerCase() : '';
    if (!rawResult) {
      rows.push({ job, result: 'missing', failureCategory: 'invalid_job_entry' });
      allSuccess = false;
      continue;
    }
    if (rawResult === 'success') {
      rows.push({ job, result: 'success', failureCategory: 'none' });
      continue;
    }
    allSuccess = false;
    const displayResult = KNOWN_RESULTS.has(rawResult) ? rawResult : 'non_success';
    let failureCategory = 'non_success_result';
    if (rawResult === 'failure') failureCategory = 'job_failure';
    else if (rawResult === 'cancelled') failureCategory = 'job_cancelled';
    else if (rawResult === 'skipped') failureCategory = 'job_skipped';
    rows.push({ job, result: displayResult, failureCategory });
  }

  const ok = allSuccess && rootCategory === 'none';
  lines.push(`## CI Aggregate Gate — ${ok ? 'PASS' : 'FAIL'}`);
  lines.push('');
  lines.push(`- **Attempt:** ${escapeMarkdown(attemptText, 16)}`);
  lines.push(`- **Checkout SHA:** ${checkoutSha ? `\`${checkoutSha}\`` : 'unavailable'}`);
  if (isPr) {
    lines.push(`- **PR Head SHA:** ${verifiedPrHead ? `\`${verifiedPrHead}\`` : 'unavailable'}`);
  }
  if (rootCategory !== 'none') {
    lines.push(`- **Failure Category:** \`${rootCategory}\``);
  }
  lines.push('');
  lines.push('| Job | Result | Failure Category |');
  lines.push('| --- | --- | --- |');
  for (const row of rows) {
    lines.push(`| ${row.job} | \`${row.result}\` | \`${row.failureCategory}\` |`);
  }
  lines.push('');
  lines.push('> Note: `Planning package validation` is a separate path-filtered workflow check and is not aggregated into this gate.');

  return {
    ok,
    exitCode: ok ? 0 : 1,
    failureCategory: rootCategory !== 'none' ? rootCategory : ok ? 'none' : 'job_failure',
    rows,
    markdown: lines.join('\n'),
  };
}

// ---------------------------------------------------------------------------
// 2. Recovery drill summary (T19 / T20)
// ---------------------------------------------------------------------------

/**
 * Formats an allowlisted synthetic recovery drill summary JSON into Markdown.
 * Always labels results as synthetic GitHub-hosted runner measurements only.
 */
export function formatRecoverySummary({ inputPath, drillHint = '', attempt = null } = {}) {
  const safeDrillHint = drillHint === 't19' || drillHint === 't20' ? drillHint : 'unknown';
  const fallbackAttempt = sanitizeAttempt(attempt, {});
  const loaded = readJsonAllowlisted(inputPath);

  if (!loaded.ok) {
    const label = safeDrillHint === 'unknown' ? 'Recovery Drill' : `Recovery ${safeDrillHint.toUpperCase()}`;
    const lines = [
      `### ${label} — FAIL`,
      '',
      '> **Scope:** **Synthetic GitHub-hosted runner measurements only** (`SYNTHETIC_GITHUB_RUNNER_ONLY`) — NOT real offsite/Windows/office RTO or production-ready certification.',
      '',
      '| Drill | Status | Error Code | Duration | Attempt | RPO | RTO | Failure Category |',
      '| --- | --- | --- | --- | --- | --- | --- | --- |',
      `| ${safeDrillHint} | \`FAIL\` | \`${loaded.reason.toUpperCase()}\` | n/a | ${escapeMarkdown(fallbackAttempt, 16)} | n/a | n/a | \`${loaded.reason}\` |`,
    ];
    return { ok: false, fallback: true, markdown: lines.join('\n') };
  }

  const data = loaded.data;
  const drill = data.drill === 't19' || data.drill === 't20' ? data.drill : safeDrillHint;
  const ok = data.ok === true;
  const errorCode =
    typeof data.errorCode === 'string' && SAFE_ERROR_CODE_RE.test(data.errorCode.trim())
      ? data.errorCode.trim()
      : ok
        ? 'none'
        : 'DRILL_EXECUTION_FAILED';
  const durationText = formatDurationMs(data.durationMs);
  const attemptText = sanitizeAttempt(data.attempt ?? attempt, {});
  const pgSource =
    typeof data.postgresImageSource === 'string' && KNOWN_IMAGE_SOURCES.has(data.postgresImageSource)
      ? data.postgresImageSource
      : 'default';
  const resticSource =
    typeof data.resticSource === 'string' && KNOWN_RESTIC_SOURCES.has(data.resticSource)
      ? data.resticSource
      : 'unknown';
  const scrubbedEnvCount = isNonNegInt(data.scrubbedEnvCount) ? data.scrubbedEnvCount : 0;
  const cleanedContainers = isNonNegInt(data.cleanupRemovedContainers) ? data.cleanupRemovedContainers : 0;

  const timings = isPlainObject(data.timingsSeconds) ? data.timingsSeconds : {};
  const rpoText = isNonNegFinite(timings.rpoGapSeconds)
    ? `${formatSeconds(timings.rpoGapSeconds)} / ${formatSeconds(timings.rpoTargetSeconds)}`
    : 'n/a';
  const rtoText = isNonNegFinite(timings.rtoDurationSeconds)
    ? `${formatSeconds(timings.rtoDurationSeconds)} / ${formatSeconds(timings.rtoTargetSeconds)}`
    : 'n/a';

  const checkEntries = [];
  if (isPlainObject(data.checks)) {
    for (const key of ALLOWED_RECOVERY_CHECKS) {
      if (Object.hasOwn(data.checks, key) && typeof data.checks[key] === 'boolean') {
        checkEntries.push([key, data.checks[key]]);
      }
    }
  }
  const checksPassed = checkEntries.filter(([, val]) => val === true).length;

  const countEntries = [];
  if (isPlainObject(data.counts)) {
    for (const key of ALLOWED_RECOVERY_COUNTS) {
      if (Object.hasOwn(data.counts, key) && isNonNegFinite(data.counts[key])) {
        countEntries.push([key, data.counts[key]]);
      }
    }
  }

  const label = drill === 'unknown' ? 'Recovery Drill' : `Recovery ${drill.toUpperCase()}`;
  const lines = [
    `### ${label} — ${ok ? 'PASS' : 'FAIL'}`,
    '',
    '> **Scope:** **Synthetic GitHub-hosted runner measurements only** (`SYNTHETIC_GITHUB_RUNNER_ONLY`) — NOT real offsite/Windows/office RTO or production-ready certification.',
    '',
    '| Drill | Status | Error Code | Duration | Attempt | RPO (synthetic / target) | RTO (synthetic / target) | PG Source | Restic Source | Scrubbed Env | Cleaned Containers |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    `| ${drill} | \`${ok ? 'PASS' : 'FAIL'}\` | \`${errorCode}\` | ${durationText} | ${escapeMarkdown(attemptText, 16)} | ${rpoText} | ${rtoText} | \`${pgSource}\` | \`${resticSource}\` | ${scrubbedEnvCount} | ${cleanedContainers} |`,
  ];

  if (Object.hasOwn(timings, 'scriptDurationSeconds') && isNonNegFinite(timings.scriptDurationSeconds)) {
    lines.push('');
    lines.push(`- **Synthetic script duration:** ${formatSeconds(timings.scriptDurationSeconds)}`);
  }

  if (checkEntries.length > 0) {
    lines.push('');
    lines.push(`- **Verified checks (${checksPassed}/${checkEntries.length}):** ${checkEntries.map(([k, v]) => `\`${k}=${v}\``).join(', ')}`);
  }

  if (countEntries.length > 0) {
    lines.push(`- **Counts:** ${countEntries.map(([k, v]) => `\`${k}=${v}\``).join(', ')}`);
  }

  return { ok, fallback: false, markdown: lines.join('\n') };
}

// ---------------------------------------------------------------------------
// 3. Integration shard summary
// ---------------------------------------------------------------------------

/**
 * Formats an allowlisted integration shard summary JSON into Markdown.
 */
export function formatIntegrationSummary({ inputPath, shardHint = '', attempt = null } = {}) {
  const safeShardHint = /^[1-9][0-9]*$/.test(String(shardHint ?? '').trim())
    ? String(shardHint).trim()
    : 'unknown';
  const fallbackAttempt = sanitizeAttempt(attempt, {});
  const loaded = readJsonAllowlisted(inputPath);

  if (!loaded.ok) {
    const lines = [
      `### Integration Shard ${safeShardHint} — FAIL`,
      '',
      '| Shard | Planned Files | Executed Files | Passed | Failed | Skipped | Flaky | Duration | Failure Category | Attempt |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
      `| ${safeShardHint} | n/a | n/a | n/a | n/a | n/a | n/a | n/a | \`${loaded.reason}\` | ${escapeMarkdown(fallbackAttempt, 16)} |`,
    ];
    return { ok: false, fallback: true, markdown: lines.join('\n') };
  }

  const data = loaded.data;
  const shard = isNonNegInt(data.shard) && data.shard >= 1 ? String(data.shard) : safeShardHint;
  const total = isNonNegInt(data.total) && data.total >= 1 ? String(data.total) : null;
  const shardLabel = total ? `${shard}/${total}` : shard;
  const plannedFiles = isNonNegInt(data.plannedFiles) ? data.plannedFiles : 0;
  const executedFiles = isNonNegInt(data.executedFiles) ? data.executedFiles : 0;
  const passedTests = isNonNegInt(data.passedTests) ? data.passedTests : 0;
  const failedTests = isNonNegInt(data.failedTests) ? data.failedTests : 0;
  const skippedTests = isNonNegInt(data.skippedTests) ? data.skippedTests : 0;
  const flakyTests = isNonNegInt(data.flakyTests) ? data.flakyTests : 0;
  const durationText = formatDurationMs(data.durationMs);
  const failureCategory = sanitizeCategory(data.failureCategory, 'invalid_summary');
  const attemptText = sanitizeAttempt(data.attempt ?? attempt, {});
  const ok = failureCategory === 'none' && failedTests === 0 && skippedTests === 0 && flakyTests === 0;

  const lines = [
    `### Integration Shard ${shardLabel} — ${ok ? 'PASS' : 'FAIL'}`,
    '',
    '| Shard | Planned Files | Executed Files | Passed | Failed | Skipped | Flaky | Duration | Failure Category | Attempt |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    `| ${shardLabel} | ${plannedFiles} | ${executedFiles} | ${passedTests} | ${failedTests} | ${skippedTests} | ${flakyTests} | ${durationText} | \`${failureCategory}\` | ${escapeMarkdown(attemptText, 16)} |`,
  ];

  const slowest = [];
  if (Array.isArray(data.slowestFiles)) {
    for (const item of data.slowestFiles.slice(0, 5)) {
      if (!isPlainObject(item)) continue;
      const safeFile = sanitizeTestPath(item.file);
      if (!safeFile || !isNonNegFinite(item.durationMs)) continue;
      slowest.push(`\`${safeFile}\` (${formatDurationMs(item.durationMs)})`);
    }
  }
  if (slowest.length > 0) {
    lines.push('');
    lines.push(`- **Slowest files:** ${slowest.join(', ')}`);
  }

  return { ok, fallback: false, markdown: lines.join('\n') };
}

// ---------------------------------------------------------------------------
// 4. E2E shard summary
// ---------------------------------------------------------------------------

/**
 * Expands comma-separated paths and simple `*` filename wildcards using pure Node fs.
 */
export function expandSummaryInputs(rawInputs = []) {
  const tokens = [];
  for (const raw of rawInputs) {
    if (typeof raw !== 'string') continue;
    for (const part of raw.split(',')) {
      const trimmed = part.trim();
      if (trimmed) tokens.push(trimmed);
    }
  }

  const expanded = [];
  for (const token of tokens) {
    if (!token.includes('*')) {
      expanded.push(token);
      continue;
    }
    const dir = path.dirname(token);
    const basePattern = path.basename(token);
    const regexStr = `^${basePattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/\\\\]*')}$`;
    const re = new RegExp(regexStr);
    let entries;
    try {
      entries = fs.readdirSync(path.resolve(dir), { withFileTypes: true });
    } catch {
      expanded.push(token);
      continue;
    }
    const matched = entries
      .filter((entry) => entry.isFile() && re.test(entry.name))
      .map((entry) => path.join(dir, entry.name))
      .sort();
    if (matched.length === 0) {
      expanded.push(token);
    } else {
      expanded.push(...matched);
    }
  }
  return expanded;
}

/**
 * Formats one or more allowlisted E2E suite summary JSON files into a Markdown table.
 */
export function formatE2eSummary({ inputPaths = [], shardLabel = '', attempt = null } = {}) {
  const safeShardLabel = shardLabel ? sanitizeSafeToken(shardLabel, 'e2e') : 'e2e';
  const fallbackAttempt = sanitizeAttempt(attempt, {});
  const paths = expandSummaryInputs(inputPaths);

  const lines = [
    `### E2E Shard ${safeShardLabel}`,
    '',
    '| Suite | Projects | Mode | Expected | Executed | Passed | Intentional Skips | Unexplained Skips | Failed | Flaky | Duration | Failure Category | Attempt |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
  ];

  if (paths.length === 0) {
    lines.push(
      `| unknown | all | unknown | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | \`missing_summary\` | ${escapeMarkdown(fallbackAttempt, 16)} |`
    );
    return { ok: false, fallback: true, markdown: lines.join('\n') };
  }

  let allOk = true;
  let anyFallback = false;

  for (const inputPath of paths) {
    const loaded = readJsonAllowlisted(inputPath);
    if (!loaded.ok) {
      allOk = false;
      anyFallback = true;
      const base = path.basename(String(inputPath));
      const hintMatch = /^e2e-summary-([A-Za-z0-9_-]+)\.json$/.exec(base);
      const suiteHint = hintMatch ? sanitizeSafeToken(hintMatch[1], 'unknown') : 'unknown';
      lines.push(
        `| ${suiteHint} | n/a | unknown | n/a | n/a | n/a | n/a | n/a | n/a | n/a | n/a | \`${loaded.reason}\` | ${escapeMarkdown(fallbackAttempt, 16)} |`
      );
      continue;
    }

    const data = loaded.data;
    const suite = sanitizeSafeToken(data.suite, 'unknown');
    const projects = [];
    if (Array.isArray(data.projects)) {
      for (const proj of data.projects.slice(0, 10)) {
        if (typeof proj === 'string' && SAFE_TOKEN_RE.test(proj.trim()) && !proj.includes('..')) {
          projects.push(escapeMarkdown(proj.trim(), 40));
        }
      }
    }
    const projectsText = projects.length > 0 ? projects.join(', ') : 'all';
    const mode =
      typeof data.mode === 'string' && KNOWN_E2E_MODES.has(data.mode) ? data.mode : 'unknown';
    const expectedTests = isNonNegInt(data.expectedTests) ? data.expectedTests : 0;
    const executedTests = isNonNegInt(data.executedTests) ? data.executedTests : 0;
    const passedTests = isNonNegInt(data.passedTests) ? data.passedTests : 0;
    const intentionalSkips = isNonNegInt(data.intentionalSkippedTests) ? data.intentionalSkippedTests : 0;
    const unexplainedSkips = isNonNegInt(data.unexplainedSkippedTests) ? data.unexplainedSkippedTests : 0;
    const failedTests = isNonNegInt(data.failedTests) ? data.failedTests : 0;
    const flakyTests = isNonNegInt(data.flakyTests) ? data.flakyTests : 0;
    const durationText = formatDurationMs(data.durationMs);
    const failureCategory = sanitizeCategory(data.failureCategory, 'invalid_summary');
    const attemptText = sanitizeAttempt(data.attempt ?? attempt, {});

    if (failureCategory !== 'none' || failedTests > 0 || unexplainedSkips > 0 || flakyTests > 0) {
      allOk = false;
    }

    lines.push(
      `| ${suite} | ${projectsText} | \`${mode}\` | ${expectedTests} | ${executedTests} | ${passedTests} | ${intentionalSkips} | ${unexplainedSkips} | ${failedTests} | ${flakyTests} | ${durationText} | \`${failureCategory}\` | ${escapeMarkdown(attemptText, 16)} |`
    );
  }

  return { ok: allOk, fallback: anyFallback, markdown: lines.join('\n') };
}

// ---------------------------------------------------------------------------
// 5. CLI entrypoint
// ---------------------------------------------------------------------------

function parseCliArgs(argv) {
  const command = argv[0];
  const flags = {};
  const positionals = [];
  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    const eqIdx = token.indexOf('=');
    if (eqIdx !== -1) {
      flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
    } else {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        flags[key] = next;
        i += 1;
      } else {
        flags[key] = 'true';
      }
    }
  }
  return { command, flags, positionals };
}

export function main(argv = process.argv.slice(2), env = process.env) {
  const { command, flags, positionals } = parseCliArgs(argv);
  const summaryFile = flags['summary-file'] || null;

  if (command === 'aggregate') {
    let needsRaw = '';
    if (flags['needs-json-file']) {
      try {
        needsRaw = fs.readFileSync(path.resolve(flags['needs-json-file']), 'utf8');
      } catch {
        needsRaw = '';
      }
    } else if (Object.hasOwn(flags, 'needs-json')) {
      needsRaw = flags['needs-json'];
    } else {
      needsRaw = env?.NEEDS_JSON ?? '';
    }

    const result = evaluateAggregateGate({
      needsRaw,
      githubSha: env?.GITHUB_SHA ?? null,
      eventName: env?.GITHUB_EVENT_NAME ?? null,
      prHeadSha: env?.PR_HEAD_SHA ?? null,
      attempt: flags.attempt ?? env?.GITHUB_RUN_ATTEMPT ?? null,
    });
    writeSummaryOutput(result.markdown, { summaryFile, env });
    return result.exitCode;
  }

  if (command === 'recovery') {
    const result = formatRecoverySummary({
      inputPath: flags.input ?? '',
      drillHint: flags.drill ?? '',
      attempt: flags.attempt ?? env?.GITHUB_RUN_ATTEMPT ?? null,
    });
    writeSummaryOutput(result.markdown, { summaryFile, env });
    return 0;
  }

  if (command === 'integration') {
    const result = formatIntegrationSummary({
      inputPath: flags.input ?? '',
      shardHint: flags.shard ?? '',
      attempt: flags.attempt ?? env?.GITHUB_RUN_ATTEMPT ?? null,
    });
    writeSummaryOutput(result.markdown, { summaryFile, env });
    return 0;
  }

  if (command === 'e2e') {
    const inputList = [];
    if (flags.inputs) inputList.push(flags.inputs);
    if (positionals.length > 0) inputList.push(...positionals);
    const result = formatE2eSummary({
      inputPaths: inputList,
      shardLabel: flags['shard-label'] ?? '',
      attempt: flags.attempt ?? env?.GITHUB_RUN_ATTEMPT ?? null,
    });
    writeSummaryOutput(result.markdown, { summaryFile, env });
    return 0;
  }

  process.stderr.write(
    `Unknown command: ${String(command ?? '<missing>')}. Expected one of: aggregate, recovery, integration, e2e\n`
  );
  return 2;
}

const isEntryPoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntryPoint) {
  process.exitCode = main();
}
