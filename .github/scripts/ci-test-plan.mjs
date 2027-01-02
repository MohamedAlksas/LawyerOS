import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, '..', '..');

export const INTEGRATION_DEFAULT_WEIGHT = 10;

/**
 * Measured integration suite baseline durations (seconds) from CI run 53072054117.
 * Keyed by normalized repo-relative path so subdirectories never collide.
 * Newly added files fall back to INTEGRATION_DEFAULT_WEIGHT (10s).
 */
export const INTEGRATION_BASELINE_WEIGHTS = Object.freeze({
  'tests/integration/t19-backup-restore.test.ts': 384,
  'tests/integration/migration-upgrade.test.ts': 179,
  'tests/integration/premerge-findings.test.ts': 90,
  'tests/integration/prev-release-53-to-54-recovery.test.ts': 55,
  'tests/integration/t20-backup-replication.test.ts': 34,
  'tests/integration/http-origin-matrix.test.ts': 31,
  'tests/integration/matter-migration-upgrade.test.ts': 24,
  'tests/integration/auth-integration.test.ts': 23,
  'tests/integration/team/a/lifecycle.test.ts': INTEGRATION_DEFAULT_WEIGHT, // Initial estimate.
  'tests/integration/party-migration-upgrade.test.ts': 10,
  'tests/integration/t10-reminders-worker.test.ts': 9,
  'tests/integration/passkey-backup-restore.test.ts': 9,
  'tests/integration/t12-document-versions.test.ts': 9,
  'tests/integration/t09-deadlines-tasks-agenda.test.ts': 8,
  'tests/integration/t18-operations.test.ts': 8,
  'tests/integration/t15b-refunds-adjustments.test.ts': 8,
  'tests/integration/t20-pilot-seed.test.ts': 7,
  'tests/integration/matter-transport-auth.test.ts': 7,
  'tests/integration/hearing-migration-upgrade.test.ts': 7,
  'tests/integration/r1-security-remediation.test.ts': 7,
  'tests/integration/matter-comprehensive-regressions.test.ts': 7,
  'tests/integration/court-roll.test.ts': 6,
  'tests/integration/passkey-integration.test.ts': 6,
  'tests/integration/t20-remote-helper-documents.test.ts': 6,
  'tests/integration/party-action-transport.test.ts': 5,
  'tests/integration/t14-expenses-advances.test.ts': 5,
  'tests/integration/t13-finance-ledger.test.ts': 5,
  'tests/integration/party-key-recovery.test.ts': 5,
  'tests/integration/t15c-distribution-statements.test.ts': 5,
  'tests/integration/t11-documents.test.ts': 4,
  'tests/integration/t20-ux-copy-print.test.ts': 4,
  'tests/integration/t20-scanner-documents.test.ts': 4,
  'tests/integration/t16-print-exports.test.ts': 4,
  'tests/integration/t20-ux-calendar-roundtrip.test.ts': 4,
  'tests/integration/worker-process.test.ts': 4,
  'tests/integration/t15a-reversals.test.ts': 3,
  'tests/integration/remembered-browser-integration.test.ts': 3,
  'tests/integration/recovery.test.ts': 3,
  'tests/integration/t17-csv-import.test.ts': 3,
  'tests/integration/search-performance.test.ts': 3,
  'tests/integration/matter-search-archiving.test.ts': 3,
  'tests/integration/startup-process.test.ts': 2,
  'tests/integration/diwan2-read-composition.test.ts': 2,
  'tests/integration/matter-parties-poa.test.ts': 1,
  'tests/integration/audit-fixes-regressions.test.ts': 1,
  'tests/integration/matter-atomicity-idempotency.test.ts': 1,
  'tests/integration/matter-concurrency-races.test.ts': 1,
  'tests/integration/matter-round2-regressions.test.ts': 1,
  'tests/integration/hearing-archive-guards.test.ts': 1,
  'tests/integration/hearing-transactions.test.ts': 1,
  'tests/integration/matter-review-corrections.test.ts': 1,
  'tests/integration/matter-proceedings.test.ts': 1,
  'tests/integration/matter-file-code.test.ts': 1,
  'tests/integration/party-authorization.test.ts': 1,
  'tests/integration/matter-references-settings.test.ts': 1,
  'tests/integration/matter-lifecycle.test.ts': 1,
  'tests/integration/party-basic.test.ts': 0.5,
  'tests/integration/party-idempotency.test.ts': 0.5,
  'tests/integration/party-identity-storage.test.ts': 0.5,
  'tests/integration/party-search.test.ts': 0.5,
  'tests/integration/party-concurrency.test.ts': 0.5,
  'tests/integration/party-communication-poa.test.ts': 0.5,
  'tests/integration/party-atomicity-audit.test.ts': 0.5,
  'tests/integration/db-readiness.test.ts': 0.5,
});

const REMOTE_HELPER_SPEC_REL = 'tests/e2e/t11-remote-helper.spec.ts';
const REMOTE_HELPER_MIN_PASSED = 4;
const INTEGRATION_TEST_FILE_RE = /\.(test|spec)\.ts$/;
const VALID_E2E_MODES = new Set(['default', 'remote_windows_helper']);

function compareLex(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function toPosixPath(value) {
  return String(value).replace(/\\/g, '/');
}

function isAbsoluteAnyPlatform(filePath) {
  return path.isAbsolute(filePath) || /^[A-Za-z]:[\\/]/.test(filePath);
}

/**
 * Normalizes a file path to a forward-slash repo-relative path.
 */
export function normalizeRepoRelPath(rawPath, repoRoot = DEFAULT_REPO_ROOT, fallbackBaseDir = null) {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    return '';
  }
  const trimmed = rawPath.trim();
  const rootAbs = path.resolve(repoRoot);

  if (isAbsoluteAnyPlatform(trimmed)) {
    const rel = path.relative(rootAbs, trimmed);
    return toPosixPath(rel).replace(/^\.\//, '');
  }

  const posixRel = toPosixPath(trimmed).replace(/^\.\//, '');
  if (fallbackBaseDir) {
    const baseAbs = path.resolve(fallbackBaseDir);
    if (baseAbs !== rootAbs && !posixRel.startsWith('tests/')) {
      const candidateFromRoot = path.resolve(rootAbs, posixRel);
      const candidateFromBase = path.resolve(baseAbs, posixRel);
      if (fs.existsSync(candidateFromBase) || !fs.existsSync(candidateFromRoot)) {
        return toPosixPath(path.relative(rootAbs, candidateFromBase)).replace(/^\.\//, '');
      }
    }
  }
  return posixRel;
}

function roundSeconds(value) {
  return Math.round(value * 100) / 100;
}

function parsePositiveInt(raw, name) {
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 1) {
    throw new Error(`Expected ${name} to be a positive integer, got: ${String(raw)}`);
  }
  return num;
}

function resolveAttempt(rawAttempt) {
  if (rawAttempt !== undefined && rawAttempt !== null && rawAttempt !== '') {
    return parsePositiveInt(rawAttempt, 'attempt');
  }
  const envAttempt = process.env.GITHUB_RUN_ATTEMPT;
  if (envAttempt && /^\d+$/.test(envAttempt) && Number(envAttempt) >= 1) {
    return Number(envAttempt);
  }
  return 1;
}

function sanitizeErrorSnippet(raw) {
  return String(raw ?? '')
    .replace(/postgres(?:ql)?:\/\/\S+/gi, '<redacted-url>')
    .replace(/Bearer\s+\S+/gi, 'Bearer <redacted>')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, 240);
}

function writeJsonFile(filePath, data) {
  const resolved = path.resolve(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
}

// ---------------------------------------------------------------------------
// 1. Integration discovery, weighted LPT partitioning & run verification
// ---------------------------------------------------------------------------

/**
 * Discovers all .test.ts and .spec.ts files under tests/integration/
 * (matching vitest.config.mjs include/exclude rules), sorted lexicographically.
 */
export function discoverIntegrationFiles(repoRoot = DEFAULT_REPO_ROOT) {
  const rootAbs = path.resolve(repoRoot);
  const integrationRoot = path.join(rootAbs, 'tests', 'integration');
  if (!fs.existsSync(integrationRoot)) {
    throw new Error('Integration test directory not found: tests/integration');
  }

  const found = [];
  function walk(dirPath) {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === 'node_modules') continue;
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        const relDir = toPosixPath(path.relative(rootAbs, fullPath));
        if (relDir === 'tests/e2e' || relDir.startsWith('tests/e2e/')) continue;
        walk(fullPath);
      } else if (entry.isFile() && INTEGRATION_TEST_FILE_RE.test(entry.name)) {
        const relFile = toPosixPath(path.relative(rootAbs, fullPath));
        if (relFile.startsWith('tests/e2e/')) continue;
        found.push(relFile);
      }
    }
  }

  walk(integrationRoot);
  return found.sort(compareLex);
}

/**
 * Deterministically partitions integration test files across totalShards using
 * Longest Processing Time (LPT) greedy scheduling with lexicographical tie-breaks.
 */
export function planIntegrationShards({
  files,
  totalShards = 2,
  weights = INTEGRATION_BASELINE_WEIGHTS,
  defaultWeight = INTEGRATION_DEFAULT_WEIGHT,
} = {}) {
  if (!Array.isArray(files)) {
    throw new Error('files must be an array of repo-relative paths');
  }
  const shardsCount = parsePositiveInt(totalShards, 'totalShards');
  if (typeof defaultWeight !== 'number' || !Number.isFinite(defaultWeight) || defaultWeight <= 0) {
    throw new Error(`defaultWeight must be a finite positive number, got: ${String(defaultWeight)}`);
  }

  const normalized = [];
  const seen = new Set();
  for (const rawFile of files) {
    const rel = toPosixPath(rawFile).replace(/^\.\//, '');
    if (!rel) {
      throw new Error('Integration file path must not be empty');
    }
    if (seen.has(rel)) {
      throw new Error(`Duplicate integration test file in input set: ${rel}`);
    }
    seen.add(rel);
    normalized.push(rel);
  }
  normalized.sort(compareLex);

  const unknownWeightFiles = [];
  const weighted = normalized.map((file) => {
    const hasMeasured = Object.prototype.hasOwnProperty.call(weights, file);
    const weight = hasMeasured ? weights[file] : defaultWeight;
    if (!hasMeasured) {
      unknownWeightFiles.push(file);
    }
    if (typeof weight !== 'number' || !Number.isFinite(weight) || weight <= 0) {
      throw new Error(`Invalid weight for ${file}: ${String(weight)}`);
    }
    return { file, weight };
  });

  // LPT order: heaviest first; lexicographical ascending tie-break.
  weighted.sort((a, b) => {
    if (b.weight !== a.weight) return b.weight - a.weight;
    return compareLex(a.file, b.file);
  });

  const buckets = Array.from({ length: shardsCount }, (_, index) => ({
    shard: index + 1,
    files: [],
    estimatedSeconds: 0,
  }));

  for (const item of weighted) {
    let target = buckets[0];
    for (let i = 1; i < buckets.length; i += 1) {
      if (buckets[i].estimatedSeconds < target.estimatedSeconds) {
        target = buckets[i];
      }
    }
    target.files.push(item.file);
    target.estimatedSeconds += item.weight;
  }

  const shards = buckets.map((bucket) => {
    const sortedFiles = [...bucket.files].sort(compareLex);
    return {
      shard: bucket.shard,
      fileCount: sortedFiles.length,
      estimatedSeconds: roundSeconds(bucket.estimatedSeconds),
      files: sortedFiles,
    };
  });

  const totals = shards.map((s) => s.estimatedSeconds);
  const totalEstimatedSeconds = roundSeconds(totals.reduce((sum, v) => sum + v, 0));
  const minEst = Math.min(...totals);
  const maxEst = Math.max(...totals);
  const balanceRatio =
    maxEst === 0 ? 1 : minEst === 0 ? Number.POSITIVE_INFINITY : Math.round((maxEst / minEst) * 10000) / 10000;

  return {
    totalShards: shardsCount,
    discoveredCount: normalized.length,
    defaultWeight,
    unknownWeightFiles: unknownWeightFiles.sort(compareLex),
    totalEstimatedSeconds,
    balanceRatio,
    shards,
  };
}

/**
 * Verifies integration shard partitioning equivalence:
 * - union === discovered set
 * - pairwise disjoint
 * - every shard non-empty
 */
export function verifyIntegrationEquivalence({
  repoRoot = DEFAULT_REPO_ROOT,
  files = null,
  shards = null,
  totalShards = 2,
  weights = INTEGRATION_BASELINE_WEIGHTS,
  defaultWeight = INTEGRATION_DEFAULT_WEIGHT,
} = {}) {
  const discoveredFiles = files
    ? files.map((f) => toPosixPath(f).replace(/^\.\//, '')).sort(compareLex)
    : discoverIntegrationFiles(repoRoot);

  const plan = shards
    ? {
        totalShards: shards.length,
        discoveredCount: discoveredFiles.length,
        defaultWeight,
        unknownWeightFiles: discoveredFiles.filter((f) => !Object.prototype.hasOwnProperty.call(weights, f)),
        totalEstimatedSeconds: roundSeconds(
          shards.reduce(
            (sum, s) =>
              sum + s.files.reduce((acc, f) => acc + (Object.prototype.hasOwnProperty.call(weights, f) ? weights[f] : defaultWeight), 0),
            0
          )
        ),
        balanceRatio: null,
        shards: shards.map((s, idx) => ({
          shard: s.shard ?? idx + 1,
          fileCount: s.files.length,
          estimatedSeconds: roundSeconds(
            s.files.reduce((acc, f) => acc + (Object.prototype.hasOwnProperty.call(weights, f) ? weights[f] : defaultWeight), 0)
          ),
          files: [...s.files].map((f) => toPosixPath(f).replace(/^\.\//, '')),
        })),
      }
    : planIntegrationShards({ files: discoveredFiles, totalShards, weights, defaultWeight });

  const errors = [];
  const discoveredSet = new Set(discoveredFiles);
  if (discoveredSet.size !== discoveredFiles.length) {
    errors.push('Discovered integration file set contains duplicate entries');
  }
  if (discoveredSet.size === 0) {
    errors.push('No integration test files discovered');
  }
  if (plan.shards.length !== parsePositiveInt(totalShards, 'totalShards')) {
    errors.push(`Expected ${totalShards} shards, got ${plan.shards.length}`);
  }

  const assignedToShard = new Map();
  const duplicateFiles = [];
  const extraFiles = [];
  const emptyShards = [];

  for (const shard of plan.shards) {
    if (!Array.isArray(shard.files) || shard.files.length === 0) {
      emptyShards.push(shard.shard);
      continue;
    }
    for (const file of shard.files) {
      if (assignedToShard.has(file)) {
        duplicateFiles.push({ file, shards: [assignedToShard.get(file), shard.shard] });
      } else {
        assignedToShard.set(file, shard.shard);
      }
      if (!discoveredSet.has(file)) {
        extraFiles.push(file);
      }
    }
  }

  const missingFiles = [...discoveredSet].filter((file) => !assignedToShard.has(file)).sort(compareLex);

  if (emptyShards.length > 0) {
    errors.push(`Empty integration shard(s): ${emptyShards.join(', ')}`);
  }
  if (duplicateFiles.length > 0) {
    errors.push(
      `Duplicate integration file assignment(s): ${duplicateFiles
        .map((d) => `${d.file} (shards ${d.shards.join(',')})`)
        .join('; ')}`
    );
  }
  if (missingFiles.length > 0) {
    errors.push(`Missing integration file(s) from shards: ${missingFiles.join(', ')}`);
  }
  if (extraFiles.length > 0) {
    errors.push(`Unexpected integration file(s) not in discovered set: ${[...new Set(extraFiles)].sort(compareLex).join(', ')}`);
  }

  if (errors.length > 0) {
    throw new Error(`Integration shard equivalence failed:\n- ${errors.join('\n- ')}`);
  }

  const ests = plan.shards.map((s) => s.estimatedSeconds);
  const minEst = Math.min(...ests);
  const maxEst = Math.max(...ests);
  const balanceRatio =
    maxEst === 0 ? 1 : minEst === 0 ? Number.POSITIVE_INFINITY : Math.round((maxEst / minEst) * 10000) / 10000;

  return {
    ok: true,
    totalShards: plan.shards.length,
    discoveredCount: discoveredSet.size,
    defaultWeight: plan.defaultWeight,
    unknownWeightFiles: plan.unknownWeightFiles,
    totalEstimatedSeconds: plan.totalEstimatedSeconds,
    balanceRatio,
    shards: plan.shards.map((s) => ({
      shard: s.shard,
      fileCount: s.fileCount,
      estimatedSeconds: s.estimatedSeconds,
    })),
  };
}

/**
 * Verifies a Vitest JSON reporter output against the planned integration shard files.
 * Always returns an allowlisted summary containing zero raw logs, env vars, or secrets.
 */
export function verifyIntegrationRunReport({
  repoRoot = DEFAULT_REPO_ROOT,
  report,
  plannedFiles,
  shard,
  totalShards,
  attempt = 1,
}) {
  const shardNum = parsePositiveInt(shard, 'shard');
  const totalNum = parsePositiveInt(totalShards, 'total');
  const attemptNum = resolveAttempt(attempt);

  const plannedNormalized = [...new Set(plannedFiles.map((f) => normalizeRepoRelPath(f, repoRoot)))].sort(compareLex);
  const plannedSet = new Set(plannedNormalized);

  const makeSummary = (overrides) => ({
    kind: 'integration',
    shard: shardNum,
    total: totalNum,
    plannedFiles: plannedNormalized.length,
    executedFiles: 0,
    passedTests: 0,
    failedTests: 0,
    skippedTests: 0,
    durationMs: 0,
    slowestFiles: [],
    flakyTests: 0,
    failureCategory: 'none',
    attempt: attemptNum,
    ...overrides,
  });

  if (!report || typeof report !== 'object' || !Array.isArray(report.testResults)) {
    return {
      ok: false,
      errors: ['Vitest JSON report is missing a valid testResults array'],
      summary: makeSummary({ failureCategory: 'invalid_report' }),
    };
  }

  const errors = [];
  const executedSet = new Set();
  const duplicateExecuted = [];
  const fileDurations = [];
  let passedTests = 0;
  let failedTests = 0;
  let skippedTests = 0;
  let flakyTests = 0;
  let failedFiles = 0;
  let minStart = Number.POSITIVE_INFINITY;
  let maxEnd = 0;
  let sumFileDurationMs = 0;

  for (const fileResult of report.testResults) {
    if (!fileResult || typeof fileResult !== 'object' || typeof fileResult.name !== 'string') {
      errors.push('Vitest report contains a malformed testResults entry');
      continue;
    }
    const relFile = normalizeRepoRelPath(fileResult.name, repoRoot);
    if (executedSet.has(relFile)) {
      duplicateExecuted.push(relFile);
    } else {
      executedSet.add(relFile);
    }

    const startTime = typeof fileResult.startTime === 'number' && Number.isFinite(fileResult.startTime) ? fileResult.startTime : null;
    const endTime = typeof fileResult.endTime === 'number' && Number.isFinite(fileResult.endTime) ? fileResult.endTime : null;
    let fileDurationMs = 0;
    if (startTime !== null && endTime !== null && endTime >= startTime) {
      fileDurationMs = Math.round(endTime - startTime);
      minStart = Math.min(minStart, startTime);
      maxEnd = Math.max(maxEnd, endTime);
    }
    sumFileDurationMs += fileDurationMs;
    fileDurations.push({ file: relFile, durationMs: fileDurationMs });

    const assertions = Array.isArray(fileResult.assertionResults) ? fileResult.assertionResults : [];
    let fileFailedCount = 0;
    for (const assertion of assertions) {
      const status = assertion?.status;
      if (status === 'passed') {
        passedTests += 1;
      } else if (status === 'failed') {
        failedTests += 1;
        fileFailedCount += 1;
      } else {
        skippedTests += 1;
      }

      if (
        (typeof assertion?.retryCount === 'number' && assertion.retryCount > 0) ||
        assertion?.flaky === true ||
        assertion?.meta?.flaky === true
      ) {
        flakyTests += 1;
      }
    }

    if (fileResult.status !== 'passed' || fileFailedCount > 0) {
      failedFiles += 1;
    }
  }

  const missingFiles = plannedNormalized.filter((f) => !executedSet.has(f));
  const extraFiles = [...executedSet].filter((f) => !plannedSet.has(f)).sort(compareLex);

  const reportedFailed = typeof report.numFailedTests === 'number' ? report.numFailedTests : 0;
  const reportedPending = typeof report.numPendingTests === 'number' ? report.numPendingTests : 0;
  const reportedTodo = typeof report.numTodoTests === 'number' ? report.numTodoTests : 0;

  let failureCategory = 'none';
  if (duplicateExecuted.length > 0) {
    errors.push(`Duplicate executed file entry in report: ${duplicateExecuted.sort(compareLex).join(', ')}`);
    failureCategory = 'invalid_report';
  }
  if (missingFiles.length > 0) {
    errors.push(`Missing planned integration file(s) from execution report: ${missingFiles.join(', ')}`);
    if (failureCategory === 'none') failureCategory = 'missing_planned_files';
  }
  if (extraFiles.length > 0) {
    errors.push(`Unexpected integration file(s) executed outside shard plan: ${extraFiles.join(', ')}`);
    if (failureCategory === 'none') failureCategory = 'unexpected_files';
  }
  if (failedFiles > 0 || failedTests > 0 || reportedFailed > 0) {
    errors.push(`Integration failures detected (failedFiles=${failedFiles}, failedTests=${Math.max(failedTests, reportedFailed)})`);
    if (failureCategory === 'none') failureCategory = 'test_failure';
  }
  if (skippedTests > 0 || reportedPending > 0 || reportedTodo > 0) {
    errors.push(
      `Unexplained skipped/pending/todo integration tests detected (skippedTests=${Math.max(
        skippedTests,
        reportedPending + reportedTodo
      )})`
    );
    if (failureCategory === 'none') failureCategory = 'skipped_tests';
  }
  if (flakyTests > 0) {
    errors.push(`Retried/flaky integration tests detected (flakyTests=${flakyTests})`);
    if (failureCategory === 'none') failureCategory = 'flaky_tests';
  }
  if (report.success === false && errors.length === 0) {
    errors.push('Vitest report indicates success=false');
    failureCategory = 'report_unsuccessful';
  }
  if (errors.length > 0 && failureCategory === 'none') {
    failureCategory = 'invalid_report';
  }

  const durationMs =
    Number.isFinite(minStart) && maxEnd >= minStart ? Math.round(maxEnd - minStart) : sumFileDurationMs;
  const slowestFiles = [...fileDurations]
    .sort((a, b) => {
      if (b.durationMs !== a.durationMs) return b.durationMs - a.durationMs;
      return compareLex(a.file, b.file);
    })
    .slice(0, 5);

  return {
    ok: errors.length === 0,
    errors,
    summary: makeSummary({
      executedFiles: executedSet.size,
      passedTests,
      failedTests: Math.max(failedTests, reportedFailed),
      skippedTests: Math.max(skippedTests, reportedPending + reportedTodo),
      durationMs,
      slowestFiles,
      flakyTests,
      failureCategory,
    }),
  };
}
// ---------------------------------------------------------------------------
// 2. E2E matrix YAML parser, package.json parser, Playwright config parser
// ---------------------------------------------------------------------------

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripYamlComment(rawLine) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < rawLine.length; i += 1) {
    const ch = rawLine[i];
    if (ch === "'" && !inDouble) {
      if (inSingle && rawLine[i + 1] === "'") {
        i += 1;
      } else {
        inSingle = !inSingle;
      }
    } else if (ch === '"' && !inSingle && rawLine[i - 1] !== '\\') {
      inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble) {
      if (i === 0 || /\s/.test(rawLine[i - 1])) {
        return rawLine.slice(0, i);
      }
    }
  }
  return rawLine;
}

function unquoteYamlScalar(value) {
  const trimmed = value.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseYamlLines(content) {
  const lines = [];
  for (const rawLine of content.split(/\r?\n/)) {
    const withoutComment = stripYamlComment(rawLine);
    if (!withoutComment.trim()) continue;
    const indent = withoutComment.length - withoutComment.trimStart().length;
    lines.push({ indent, text: withoutComment.trimStart().trimEnd() });
  }
  return lines;
}

function findBlockRange(lines, startIndex, endIndex, parentIndent, key) {
  const keyPattern = new RegExp(`^${escapeRegExp(key)}\\s*:(.*)$`);
  for (let i = startIndex; i < endIndex; i += 1) {
    const line = lines[i];
    if (parentIndent >= 0 && line.indent <= parentIndent) {
      continue;
    }
    const isDirectChild =
      parentIndent < 0
        ? line.indent === 0
        : line.indent > parentIndent &&
          !lines.slice(startIndex, i).some((prev) => prev.indent > parentIndent && prev.indent < line.indent);
    if (!isDirectChild) continue;
    const match = keyPattern.exec(line.text);
    if (!match) continue;
    let blockEnd = endIndex;
    for (let j = i + 1; j < endIndex; j += 1) {
      if (lines[j].indent <= line.indent) {
        blockEnd = j;
        break;
      }
    }
    return {
      keyIndex: i,
      blockStart: i + 1,
      blockEnd,
      inlineValue: match[1].trim(),
      keyIndent: line.indent,
    };
  }
  return null;
}

function parseSequenceMappings(lines, startIndex, endIndex, parentIndent) {
  const items = [];
  let i = startIndex;
  while (i < endIndex) {
    const line = lines[i];
    if (line.indent <= parentIndent || !line.text.startsWith('-')) {
      i += 1;
      continue;
    }
    const itemIndent = line.indent;
    const rest = line.text.slice(1).trimStart();
    let itemEnd = endIndex;
    for (let j = i + 1; j < endIndex; j += 1) {
      if (lines[j].indent <= itemIndent) {
        itemEnd = j;
        break;
      }
    }

    const kvMatch = /^([^:]+):(.*)$/.exec(rest);
    if (!kvMatch) {
      throw new Error(`Expected mapping entry in e2e.strategy.matrix.include, got: ${rest}`);
    }
    const record = {};
    const firstKey = kvMatch[1].trim();
    record[firstKey] = unquoteYamlScalar(kvMatch[2]);

    for (let j = i + 1; j < itemEnd; j += 1) {
      const subLine = lines[j];
      const subMatch = /^([^:]+):(.*)$/.exec(subLine.text);
      if (subMatch && subLine.indent > itemIndent) {
        const isTopLevelInItem = !lines
          .slice(i + 1, j)
          .some((prev) => prev.indent > itemIndent && prev.indent < subLine.indent);
        if (isTopLevelInItem) {
          const key = subMatch[1].trim();
          if (Object.prototype.hasOwnProperty.call(record, key)) {
            throw new Error(`Duplicate key "${key}" inside e2e.strategy.matrix.include entry`);
          }
          record[key] = unquoteYamlScalar(subMatch[2]);
        }
      }
    }
    items.push(record);
    i = itemEnd;
  }
  return items;
}

function parseOptionalYamlBoolean(value, fieldName, shardId) {
  if (value === undefined || value === null || value === '') return false;
  if (typeof value === 'boolean') return value;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  throw new Error(
    `Invalid boolean value for "${fieldName}" on E2E shard "${shardId}": expected true/false, got "${value}"`
  );
}

/**
 * Parses jobs.e2e.strategy.matrix.include from ci.yml (single-line scalar entries,
 * matching tests/unit/passkey-ci-guard.test.ts).
 */
export function parseCiE2eMatrix(ciYaml) {
  const lines = parseYamlLines(ciYaml);
  const jobsBlock = findBlockRange(lines, 0, lines.length, -1, 'jobs');
  if (!jobsBlock) throw new Error('ci.yml is missing top-level "jobs" block');
  const e2eBlock = findBlockRange(lines, jobsBlock.blockStart, jobsBlock.blockEnd, jobsBlock.keyIndent, 'e2e');
  if (!e2eBlock) throw new Error('ci.yml is missing "jobs.e2e" block');
  const strategyBlock = findBlockRange(lines, e2eBlock.blockStart, e2eBlock.blockEnd, e2eBlock.keyIndent, 'strategy');
  if (!strategyBlock) throw new Error('ci.yml is missing "jobs.e2e.strategy" block');
  const matrixBlock = findBlockRange(
    lines,
    strategyBlock.blockStart,
    strategyBlock.blockEnd,
    strategyBlock.keyIndent,
    'matrix'
  );
  if (!matrixBlock) throw new Error('ci.yml is missing "jobs.e2e.strategy.matrix" block');
  const includeBlock = findBlockRange(
    lines,
    matrixBlock.blockStart,
    matrixBlock.blockEnd,
    matrixBlock.keyIndent,
    'include'
  );
  if (!includeBlock) throw new Error('ci.yml is missing "jobs.e2e.strategy.matrix.include" block');

  const rawEntries = parseSequenceMappings(lines, includeBlock.blockStart, includeBlock.blockEnd, includeBlock.keyIndent);
  return rawEntries.map((entry) => {
    const shard = (entry.shard ?? '').trim();
    const label = (entry.label ?? '').trim();
    const suites = (entry.suites ?? '').split(/\s+/).filter(Boolean);
    const t09ProjectsRaw = (entry.t09_projects ?? '').trim();
    const t09Projects = t09ProjectsRaw ? t09ProjectsRaw.split(/\s+/).filter(Boolean) : [];
    const runRemoteHelper = parseOptionalYamlBoolean(entry.run_remote_helper, 'run_remote_helper', shard || '<unnamed>');
    const uploadT17Evidence = parseOptionalYamlBoolean(
      entry.upload_t17_evidence,
      'upload_t17_evidence',
      shard || '<unnamed>'
    );
    return {
      shard,
      label,
      suites,
      t09Projects,
      runRemoteHelper,
      uploadT17Evidence,
    };
  });
}

/**
 * Extracts all test:e2e:<suite> scripts from package.json and maps each suite
 * to its Playwright config file path.
 */
export function parsePackageE2eSuites(pkgJson) {
  const scripts = pkgJson?.scripts;
  if (!scripts || typeof scripts !== 'object') {
    throw new Error('package.json is missing a "scripts" object');
  }
  const suiteMap = {};
  const keys = Object.keys(scripts).sort(compareLex);
  for (const key of keys) {
    const match = /^test:e2e:(.+)$/.exec(key);
    if (!match) continue;
    const suite = match[1].trim();
    const command = String(scripts[key] ?? '').trim();
    if (!suite || !command) continue;
    const cfgMatch = /(?:^|\s)--config(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(command);
    if (cfgMatch) {
      suiteMap[suite] = toPosixPath(cfgMatch[1] ?? cfgMatch[2] ?? cfgMatch[3]).replace(/^\.\//, '');
    } else if (/^playwright\s+test(?:\s|$)/.test(command)) {
      suiteMap[suite] = 'playwright.config.ts';
    } else {
      throw new Error(`Unable to determine Playwright config file for script "${key}": ${command}`);
    }
  }
  return suiteMap;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return', 'throw', 'case', 'in', 'of', 'typeof', 'void', 'delete', 'yield', 'await', 'new', 'else', 'do',
]);

function readQuotedString(source, startIndex) {
  const quote = source[startIndex];
  let value = '';
  let i = startIndex + 1;
  while (i < source.length) {
    const ch = source[i];
    if (ch === '\\') {
      if (i + 1 < source.length) {
        value += source[i + 1];
        i += 2;
        continue;
      }
      throw new Error('Unterminated escape sequence in Playwright config string literal');
    }
    if (ch === quote) {
      return { value, nextIndex: i + 1 };
    }
    value += ch;
    i += 1;
  }
  throw new Error('Unterminated string literal in Playwright config');
}

/**
 * Tokenizes JS/TS source while skipping whitespace, comments, and regex literals.
 * Tracks template literal expressions so braces/brackets stay balanced.
 */
function tokenizeJsSource(source) {
  const tokens = [];
  const templateBraceDepths = [];
  let braceDepth = 0;
  let i = 0;
  let canStartRegex = true;

  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];

    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      if (i >= source.length) throw new Error('Unterminated block comment in Playwright config');
      i += 2;
      continue;
    }

    if (ch === '/' && canStartRegex) {
      i += 1;
      let inCharClass = false;
      while (i < source.length) {
        const rc = source[i];
        if (rc === '\\') {
          i += 2;
          continue;
        }
        if (rc === '[') inCharClass = true;
        else if (rc === ']') inCharClass = false;
        else if (rc === '/' && !inCharClass) {
          i += 1;
          while (i < source.length && /[A-Za-z]/.test(source[i])) i += 1;
          break;
        }
        i += 1;
      }
      tokens.push({ type: 'regex', value: '<regex>' });
      canStartRegex = false;
      continue;
    }

    if (ch === "'" || ch === '"') {
      const { value, nextIndex } = readQuotedString(source, i);
      tokens.push({ type: 'string', value });
      i = nextIndex;
      canStartRegex = false;
      continue;
    }

    if (ch === '`') {
      let value = '';
      let hasExpr = false;
      i += 1;
      while (i < source.length) {
        const tc = source[i];
        if (tc === '\\') {
          value += source[i + 1] ?? '';
          i += 2;
          continue;
        }
        if (tc === '`') {
          i += 1;
          break;
        }
        if (tc === '$' && source[i + 1] === '{') {
          hasExpr = true;
          i += 2;
          templateBraceDepths.push(braceDepth);
          braceDepth += 1;
          tokens.push({ type: 'template-expr', value });
          canStartRegex = true;
          break;
        }
        value += tc;
        i += 1;
      }
      if (!hasExpr) {
        tokens.push({ type: 'string', value });
        canStartRegex = false;
      }
      continue;
    }

    if (
      ch === '}' &&
      templateBraceDepths.length > 0 &&
      braceDepth - 1 === templateBraceDepths[templateBraceDepths.length - 1]
    ) {
      braceDepth -= 1;
      templateBraceDepths.pop();
      i += 1;
      let resuming = true;
      while (i < source.length && resuming) {
        const tc = source[i];
        if (tc === '\\') {
          i += 2;
          continue;
        }
        if (tc === '`') {
          i += 1;
          resuming = false;
          canStartRegex = false;
          tokens.push({ type: 'template-end', value: '' });
          break;
        }
        if (tc === '$' && source[i + 1] === '{') {
          i += 2;
          templateBraceDepths.push(braceDepth);
          braceDepth += 1;
          canStartRegex = true;
          resuming = false;
          tokens.push({ type: 'template-expr', value: '' });
          break;
        }
        i += 1;
      }
      continue;
    }

    if (/[A-Za-z_$]/.test(ch)) {
      let end = i + 1;
      while (end < source.length && /[A-Za-z0-9_$]/.test(source[end])) end += 1;
      const word = source.slice(i, end);
      tokens.push({ type: 'ident', value: word });
      canStartRegex = REGEX_PRECEDING_KEYWORDS.has(word);
      i = end;
      continue;
    }

    if (/[0-9]/.test(ch)) {
      let end = i + 1;
      while (end < source.length && /[0-9_a-fAxXoObB.]/.test(source[end])) end += 1;
      tokens.push({ type: 'number', value: source.slice(i, end) });
      canStartRegex = false;
      i = end;
      continue;
    }

    if (ch === '{') braceDepth += 1;
    if (ch === '}') braceDepth -= 1;
    tokens.push({ type: 'punct', value: ch });
    canStartRegex = '=(:,[{;?!&|~^+-*%<>'.includes(ch);
    i += 1;
  }

  return tokens;
}

function findMatchingDelim(tokens, openIndex, openChar, closeChar) {
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.type === 'punct' && t.value === openChar) depth += 1;
    else if (t.type === 'punct' && t.value === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  throw new Error(`Unmatched "${openChar}" in Playwright config`);
}

function findDirectObjectPropertyValueIndex(tokens, objOpenIndex, objCloseIndex, propName) {
  let braceDepth = 0;
  let bracketDepth = 0;
  let parenDepth = 0;
  for (let i = objOpenIndex + 1; i < objCloseIndex; i += 1) {
    const t = tokens[i];
    if (t.type === 'punct') {
      if (t.value === '{') braceDepth += 1;
      else if (t.value === '}') braceDepth -= 1;
      else if (t.value === '[') bracketDepth += 1;
      else if (t.value === ']') bracketDepth -= 1;
      else if (t.value === '(') parenDepth += 1;
      else if (t.value === ')') parenDepth -= 1;
      continue;
    }
    if (braceDepth === 0 && bracketDepth === 0 && parenDepth === 0) {
      const isMatchingKey =
        (t.type === 'ident' || t.type === 'string') &&
        t.value === propName &&
        tokens[i + 1]?.type === 'punct' &&
        tokens[i + 1].value === ':';
      const prev = tokens[i - 1];
      const atPropStart =
        i === objOpenIndex + 1 || (prev?.type === 'punct' && prev.value === ',');
      if (isMatchingKey && atPropStart) {
        return i + 2;
      }
    }
  }
  return -1;
}

/**
 * Parses the exact configured project names from a Playwright config TS/JS file.
 * Ignores comments, regex literals, nested `use` objects, `testDir`, and `outputDir`.
 */
export function parsePlaywrightConfigProjects(source, configPath = '<playwright.config>') {
  const tokens = tokenizeJsSource(source);

  let configObjOpen = -1;
  for (let i = 0; i < tokens.length; i += 1) {
    if (
      tokens[i].type === 'ident' &&
      tokens[i].value === 'defineConfig' &&
      tokens[i + 1]?.type === 'punct' &&
      tokens[i + 1].value === '(' &&
      tokens[i + 2]?.type === 'punct' &&
      tokens[i + 2].value === '{'
    ) {
      configObjOpen = i + 2;
      break;
    }
  }
  if (configObjOpen === -1) {
    for (let i = 0; i < tokens.length; i += 1) {
      if (
        tokens[i].type === 'ident' &&
        tokens[i].value === 'export' &&
        tokens[i + 1]?.type === 'ident' &&
        tokens[i + 1].value === 'default' &&
        tokens[i + 2]?.type === 'punct' &&
        tokens[i + 2].value === '{'
      ) {
        configObjOpen = i + 2;
        break;
      }
    }
  }
  if (configObjOpen === -1) {
    throw new Error(`Could not locate root config object in ${configPath}`);
  }

  const configObjClose = findMatchingDelim(tokens, configObjOpen, '{', '}');
  const projectsValueIndex = findDirectObjectPropertyValueIndex(tokens, configObjOpen, configObjClose, 'projects');
  if (projectsValueIndex === -1) {
    throw new Error(`Could not locate top-level "projects" property in ${configPath}`);
  }
  if (tokens[projectsValueIndex]?.type !== 'punct' || tokens[projectsValueIndex].value !== '[') {
    throw new Error(`Top-level "projects" property in ${configPath} must be an array literal`);
  }

  const projectsClose = findMatchingDelim(tokens, projectsValueIndex, '[', ']');
  const projectNames = [];
  const seen = new Set();

  let cursor = projectsValueIndex + 1;
  while (cursor < projectsClose) {
    const t = tokens[cursor];
    if (t.type === 'punct' && t.value === ',') {
      cursor += 1;
      continue;
    }
    if (t.type !== 'punct' || t.value !== '{') {
      throw new Error(`Unsupported non-object entry inside "projects" array of ${configPath}`);
    }
    const itemClose = findMatchingDelim(tokens, cursor, '{', '}');
    const nameValueIndex = findDirectObjectPropertyValueIndex(tokens, cursor, itemClose, 'name');
    if (nameValueIndex === -1) {
      throw new Error(`Project entry in ${configPath} is missing a static "name" property`);
    }
    const nameToken = tokens[nameValueIndex];
    if (!nameToken || nameToken.type !== 'string' || !nameToken.value.trim()) {
      throw new Error(`Project "name" in ${configPath} must be a non-empty static string literal`);
    }
    const afterName = tokens[nameValueIndex + 1];
    if (afterName && afterName.type !== 'punct') {
      throw new Error(`Project "name" in ${configPath} must not be a computed expression`);
    }
    if (afterName && afterName.value !== ',' && afterName.value !== '}') {
      throw new Error(`Project "name" in ${configPath} must be a standalone string literal`);
    }
    const projectName = nameToken.value.trim();
    if (seen.has(projectName)) {
      throw new Error(`Duplicate project name "${projectName}" in ${configPath}`);
    }
    seen.add(projectName);
    projectNames.push(projectName);
    cursor = itemClose + 1;
  }

  if (projectNames.length === 0) {
    throw new Error(`No projects found in ${configPath}`);
  }
  return projectNames;
}

/**
 * Statically validates E2E CI matrix completeness against package.json scripts
 * and parsed Playwright config projects.
 */
export function verifyE2ePlanStatic({ ciYaml, pkgJson, configProjectsBySuite }) {
  const errors = [];
  let matrix;
  let pkgSuites;
  try {
    matrix = parseCiE2eMatrix(ciYaml);
  } catch (err) {
    return { ok: false, errors: [err.message], summary: null };
  }
  try {
    pkgSuites = parsePackageE2eSuites(pkgJson);
  } catch (err) {
    return { ok: false, errors: [err.message], summary: null };
  }

  const pkgSuiteNames = Object.keys(pkgSuites).sort(compareLex);
  const pkgSuiteSet = new Set(pkgSuiteNames);

  if (matrix.length === 0) {
    errors.push('ci.yml e2e.strategy.matrix.include must contain at least one shard');
  }

  const shardIds = new Set();
  const suiteAssignments = new Map();
  const t09Assignments = [];
  const t09ProjectToShards = new Map();
  const remoteHelperShards = [];
  const t17EvidenceShards = [];

  for (const entry of matrix) {
    if (!entry.shard) {
      errors.push('Every E2E matrix entry must have a non-empty "shard" identifier');
      continue;
    }
    if (shardIds.has(entry.shard)) {
      errors.push(`Duplicate E2E shard identifier: "${entry.shard}"`);
    }
    shardIds.add(entry.shard);

    if (entry.suites.length === 0) {
      errors.push(`E2E shard "${entry.shard}" must assign at least one suite`);
    }

    const seenInShard = new Set();
    for (const suite of entry.suites) {
      if (seenInShard.has(suite)) {
        errors.push(`Duplicate suite "${suite}" within E2E shard "${entry.shard}"`);
      }
      seenInShard.add(suite);
      if (!pkgSuiteSet.has(suite)) {
        errors.push(`E2E shard "${entry.shard}" references unknown suite "${suite}" missing from package.json`);
      }
      const list = suiteAssignments.get(suite) ?? [];
      list.push(entry.shard);
      suiteAssignments.set(suite, list);
    }

    const hasT09 = seenInShard.has('t09');
    if (hasT09) {
      if (entry.t09Projects.length === 0) {
        errors.push(`E2E shard "${entry.shard}" includes "t09" but is missing non-empty "t09_projects"`);
      }
      const seenProjectsInShard = new Set();
      for (const project of entry.t09Projects) {
        if (seenProjectsInShard.has(project)) {
          errors.push(`Duplicate t09 project "${project}" inside E2E shard "${entry.shard}"`);
        }
        seenProjectsInShard.add(project);
        const list = t09ProjectToShards.get(project) ?? [];
        list.push(entry.shard);
        t09ProjectToShards.set(project, list);
      }
      t09Assignments.push({ shard: entry.shard, projects: [...entry.t09Projects] });
    } else if (entry.t09Projects.length > 0) {
      errors.push(`E2E shard "${entry.shard}" sets "t09_projects" without including suite "t09"`);
    }

    if (entry.runRemoteHelper) {
      remoteHelperShards.push(entry);
      if (!seenInShard.has('t11')) {
        errors.push(`E2E shard "${entry.shard}" sets run_remote_helper=true but does not include suite "t11"`);
      }
    }

    if (entry.uploadT17Evidence) {
      t17EvidenceShards.push(entry);
      if (!seenInShard.has('t17')) {
        errors.push(`E2E shard "${entry.shard}" sets upload_t17_evidence=true but does not include suite "t17"`);
      }
    }
  }

  for (const suite of pkgSuiteNames) {
    const assigned = suiteAssignments.get(suite) ?? [];
    if (assigned.length === 0) {
      errors.push(`Suite "${suite}" from package.json is not assigned to any E2E shard in ci.yml`);
    } else if (suite !== 't09' && assigned.length > 1) {
      errors.push(`Non-t09 suite "${suite}" must appear in exactly one shard, found in: ${assigned.join(', ')}`);
    }
  }

  const configuredT09Projects = Array.isArray(configProjectsBySuite?.t09) ? configProjectsBySuite.t09 : [];
  if (pkgSuiteSet.has('t09')) {
    if (configuredT09Projects.length === 0) {
      errors.push('playwright.t09.config.ts projects list is missing or empty');
    } else {
      const configuredSet = new Set(configuredT09Projects);
      for (const project of configuredT09Projects) {
        const assigned = t09ProjectToShards.get(project) ?? [];
        if (assigned.length === 0) {
          errors.push(`Unassigned t09 project "${project}" from playwright.t09.config.ts`);
        } else if (assigned.length > 1) {
          errors.push(`Duplicate t09 project "${project}" assigned across shards: ${assigned.join(', ')}`);
        }
      }
      for (const [project, assigned] of t09ProjectToShards.entries()) {
        if (!configuredSet.has(project)) {
          errors.push(
            `Unknown t09 project "${project}" in shard(s) ${assigned.join(', ')} (not in playwright.t09.config.ts)`
          );
        }
      }
    }
  }

  if (remoteHelperShards.length !== 1) {
    errors.push(
      `run_remote_helper must be true on exactly one shard, found ${remoteHelperShards.length}` +
        (remoteHelperShards.length > 0 ? ` (${remoteHelperShards.map((s) => s.shard).join(', ')})` : '')
    );
  }

  if (t17EvidenceShards.length !== 1) {
    errors.push(
      `upload_t17_evidence must be true on exactly one shard, found ${t17EvidenceShards.length}` +
        (t17EvidenceShards.length > 0 ? ` (${t17EvidenceShards.map((s) => s.shard).join(', ')})` : '')
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    summary: {
      shardCount: matrix.length,
      suiteCount: pkgSuiteNames.length,
      suites: pkgSuiteNames,
      t09Projects: [...configuredT09Projects],
      t09Assignments,
      remoteHelperShard: remoteHelperShards[0]?.shard ?? null,
      t17EvidenceShard: t17EvidenceShards[0]?.shard ?? null,
    },
  };
}

export function loadE2ePlanInputs({
  repoRoot = DEFAULT_REPO_ROOT,
  ciFile = '.github/workflows/ci.yml',
  packageFile = 'package.json',
} = {}) {
  const rootAbs = path.resolve(repoRoot);
  const ciPath = isAbsoluteAnyPlatform(ciFile) ? ciFile : path.join(rootAbs, ciFile);
  const pkgPath = isAbsoluteAnyPlatform(packageFile) ? packageFile : path.join(rootAbs, packageFile);

  const ciYaml = fs.readFileSync(ciPath, 'utf8');
  const pkgJson = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const pkgSuites = parsePackageE2eSuites(pkgJson);
  const configProjectsBySuite = {};

  for (const [suite, configRel] of Object.entries(pkgSuites)) {
    const cfgPath = path.join(rootAbs, configRel);
    if (!fs.existsSync(cfgPath)) {
      throw new Error(`Playwright config file "${configRel}" for suite "${suite}" does not exist`);
    }
    configProjectsBySuite[suite] = parsePlaywrightConfigProjects(fs.readFileSync(cfgPath, 'utf8'), configRel);
  }

  return { ciYaml, pkgJson, pkgSuites, configProjectsBySuite };
}

export function loadAndVerifyE2ePlanStatic(options = {}) {
  const inputs = loadE2ePlanInputs(options);
  return {
    ...verifyE2ePlanStatic(inputs),
    inputs,
  };
}
// ---------------------------------------------------------------------------
// 3. Canonical Playwright test IDs, set-equality & execution verification
// ---------------------------------------------------------------------------

export function formatCanonicalTestId({ mode, suite, projectName, relFile, titlePath }) {
  return `${mode}::${suite}::${projectName}::${relFile}::${titlePath.join(' > ')}`;
}

/**
 * Extracts canonical test entries from a Playwright JSON reporter document.
 */
export function extractCanonicalEntriesFromPlaywrightReport({
  report,
  suite,
  mode = 'default',
  repoRoot = DEFAULT_REPO_ROOT,
}) {
  if (!VALID_E2E_MODES.has(mode)) {
    throw new Error(`Unsupported E2E mode: ${mode}`);
  }
  if (!report || typeof report !== 'object' || !Array.isArray(report.suites)) {
    throw new Error('Playwright JSON report is missing a valid suites array');
  }
  const configRootDir = typeof report.config?.rootDir === 'string' ? report.config.rootDir : null;
  const entries = [];

  function walkSuite(node, ancestors, currentFile, depth) {
    if (!node || typeof node !== 'object') return;
    const suiteFile = typeof node.file === 'string' && node.file ? node.file : currentFile;
    const title = typeof node.title === 'string' ? node.title : '';
    const isFileTitleAtRoot =
      depth === 0 &&
      (!title || title === suiteFile || (suiteFile && title === path.posix.basename(toPosixPath(suiteFile))));
    const nextAncestors = isFileTitleAtRoot || !title ? ancestors : [...ancestors, title];

    if (Array.isArray(node.specs)) {
      for (const spec of node.specs) {
        if (!spec || typeof spec !== 'object') continue;
        const rawFile = typeof spec.file === 'string' && spec.file ? spec.file : suiteFile;
        const relFile = normalizeRepoRelPath(rawFile, repoRoot, configRootDir);
        const specTitle = typeof spec.title === 'string' ? spec.title : '';
        const titlePath = [...nextAncestors, specTitle];
        const tests = Array.isArray(spec.tests) ? spec.tests : [];
        for (const testObj of tests) {
          const projectName = typeof testObj?.projectName === 'string' ? testObj.projectName : '';
          const canonicalId = formatCanonicalTestId({ mode, suite, projectName, relFile, titlePath });
          entries.push({
            canonicalId,
            mode,
            suite,
            projectName,
            relFile,
            titlePath,
            status: testObj?.status,
            expectedStatus: testObj?.expectedStatus,
            results: Array.isArray(testObj?.results) ? testObj.results : [],
          });
        }
      }
    }

    if (Array.isArray(node.suites)) {
      for (const child of node.suites) {
        walkSuite(child, nextAncestors, suiteFile, depth + 1);
      }
    }
  }

  for (const rootSuite of report.suites) {
    walkSuite(rootSuite, [], '', 0);
  }
  return entries;
}

function toIdArray(entries) {
  return entries.map((item) => (typeof item === 'string' ? item : item.canonicalId));
}

function findDuplicates(ids) {
  const counts = new Map();
  for (const id of ids) {
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([id]) => id)
    .sort(compareLex);
}

/**
 * Compares baseline vs partitioned canonical test ID sets strictly:
 * exact equality, zero duplicates, non-empty baseline.
 */
export function compareCanonicalIdSets({ baselineEntries, partitionedEntries }) {
  const baselineIds = toIdArray(baselineEntries);
  const partitionedIds = toIdArray(partitionedEntries);

  const duplicateBaselineIds = findDuplicates(baselineIds);
  const duplicatePartitionedIds = findDuplicates(partitionedIds);

  const baselineSet = new Set(baselineIds);
  const partitionedSet = new Set(partitionedIds);

  const missingFromPartitioned = [...baselineSet].filter((id) => !partitionedSet.has(id)).sort(compareLex);
  const extraInPartitioned = [...partitionedSet].filter((id) => !baselineSet.has(id)).sort(compareLex);

  const errors = [];
  if (baselineSet.size === 0) {
    errors.push('Baseline canonical test ID set is empty');
  }
  if (duplicateBaselineIds.length > 0) {
    errors.push(`Duplicate canonical ID(s) in baseline: ${duplicateBaselineIds.join('; ')}`);
  }
  if (duplicatePartitionedIds.length > 0) {
    errors.push(`Duplicate canonical ID(s) in partitioned plan: ${duplicatePartitionedIds.join('; ')}`);
  }
  if (missingFromPartitioned.length > 0) {
    errors.push(`Missing canonical ID(s) from partitioned plan: ${missingFromPartitioned.join('; ')}`);
  }
  if (extraInPartitioned.length > 0) {
    errors.push(`Extra canonical ID(s) in partitioned plan: ${extraInPartitioned.join('; ')}`);
  }

  return {
    ok: errors.length === 0,
    baselineCount: baselineIds.length,
    partitionedCount: partitionedIds.length,
    duplicateBaselineIds,
    duplicatePartitionedIds,
    missingFromPartitioned,
    extraInPartitioned,
    errors,
  };
}

/**
 * Builds an isolated synthetic environment strictly for read-only Playwright --list discovery.
 * Never mutates process.env.
 */
export function buildPlaywrightListEnv({ baseEnv = process.env, mode = 'default', tempStorageRoot = null } = {}) {
  if (!VALID_E2E_MODES.has(mode)) {
    throw new Error(`Unsupported E2E mode: ${mode}`);
  }
  const env = { ...baseEnv, NODE_ENV: 'test' };
  delete env.PLAYWRIGHT_JSON_OUTPUT_NAME;
  delete env.PLAYWRIGHT_JSON_OUTPUT_FILE;
  delete env.PLAYWRIGHT_JSON_OUTPUT_DIR;

  if (!env.TEST_DATABASE_URL || !String(env.TEST_DATABASE_URL).trim()) {
    env.TEST_DATABASE_URL = 'postgresql://list_only:list_only@127.0.0.1:5432/lawoffice_list_only';
    delete env.DATABASE_URL;
  }
  if (!env.BETTER_AUTH_SECRET || !String(env.BETTER_AUTH_SECRET).trim()) {
    env.BETTER_AUTH_SECRET = 'synthetic_list_only_secret_32_bytes_minimum_length';
  }
  if (!env.BETTER_AUTH_URL || !String(env.BETTER_AUTH_URL).trim()) {
    env.BETTER_AUTH_URL = 'http://127.0.0.1:3100';
  }
  if (!env.PARTY_IDENTITY_ENCRYPTION_KEY || !String(env.PARTY_IDENTITY_ENCRYPTION_KEY).trim()) {
    env.PARTY_IDENTITY_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  }
  if (!env.PARTY_IDENTITY_KEY_ID || !String(env.PARTY_IDENTITY_KEY_ID).trim()) {
    env.PARTY_IDENTITY_KEY_ID = 'k2026_01';
  }

  if (tempStorageRoot) {
    env.T11_E2E_STORAGE_ROOT = tempStorageRoot;
    env.T17_E2E_STORAGE_ROOT = tempStorageRoot;
    env.T18_E2E_STORAGE_ROOT = tempStorageRoot;
    env.T18_E2E_OPS_DIR = path.join(tempStorageRoot, 'ops');
    env.PASSKEY_E2E_STORAGE_ROOT = tempStorageRoot;
    env.LAWOFFICE_E2E_STORAGE_ROOT = tempStorageRoot;
    env.DOCUMENTS_STORAGE_ROOT = tempStorageRoot;
  }

  if (mode === 'default') {
    env.SCANNER_ADAPTER_MODE = 'simulator';
    delete env.SCANNER_REMOTE_HELPER_ENABLED;
  } else {
    env.SCANNER_ADAPTER_MODE = 'remote_windows_helper';
    env.SCANNER_REMOTE_HELPER_ENABLED = 'true';
  }

  return env;
}

/**
 * Runs Playwright `--list --reporter=json` using process.execPath and the installed
 * @playwright/test CLI entrypoint (no npx shell shim).
 */
export function runPlaywrightList({
  repoRoot = DEFAULT_REPO_ROOT,
  configPath,
  projects = [],
  fileFilters = [],
  mode = 'default',
  playwrightCliPath = null,
  baseEnv = process.env,
}) {
  const rootAbs = path.resolve(repoRoot);
  const cliPath = playwrightCliPath
    ? path.resolve(playwrightCliPath)
    : path.join(rootAbs, 'node_modules', '@playwright', 'test', 'cli.js');
  if (!fs.existsSync(cliPath)) {
    throw new Error(`Playwright CLI entrypoint not found at ${toPosixPath(path.relative(rootAbs, cliPath))}`);
  }
  const configArg = toPosixPath(configPath);
  const args = [cliPath, 'test', `--config=${configArg}`];
  for (const project of projects) {
    args.push(`--project=${project}`);
  }
  for (const filter of fileFilters) {
    args.push(filter);
  }
  args.push('--list', '--reporter=json');

  const tempStorageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lawoffice-pw-list-'));
  try {
    const childEnv = buildPlaywrightListEnv({ baseEnv, mode, tempStorageRoot });
    const result = spawnSync(process.execPath, args, {
      cwd: rootAbs,
      env: childEnv,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      shell: false,
      windowsHide: true,
    });
    if (result.error) {
      throw new Error(`Failed to invoke Playwright CLI for ${configArg}: ${sanitizeErrorSnippet(result.error.message)}`);
    }
    if (result.status !== 0) {
      const detail = sanitizeErrorSnippet(result.stderr || result.stdout);
      throw new Error(
        `Playwright --list failed for ${configArg} (mode=${mode}, exit=${result.status})${detail ? `: ${detail}` : ''}`
      );
    }
    try {
      return JSON.parse(result.stdout);
    } catch (err) {
      throw new Error(
        `Playwright --list returned invalid JSON for ${configArg} (mode=${mode}): ${sanitizeErrorSnippet(err.message)}`
      );
    }
  } finally {
    fs.rmSync(tempStorageRoot, { recursive: true, force: true });
  }
}

/**
 * Verifies canonical Playwright test ID equivalence between unpartitioned baseline
 * discovery and the partitioned ci.yml matrix.
 */
export function verifyE2eEquivalence({
  repoRoot = DEFAULT_REPO_ROOT,
  ciFile = '.github/workflows/ci.yml',
  packageFile = 'package.json',
  playwrightCliPath = null,
  baseEnv = process.env,
} = {}) {
  const staticCheck = loadAndVerifyE2ePlanStatic({ repoRoot, ciFile, packageFile });
  if (!staticCheck.ok) {
    throw new Error(`E2E static plan validation failed:\n- ${staticCheck.errors.join('\n- ')}`);
  }

  const { ciYaml, pkgSuites } = staticCheck.inputs;
  const matrix = parseCiE2eMatrix(ciYaml);
  const suiteNames = Object.keys(pkgSuites).sort(compareLex);

  const baselineEntries = [];
  const baselineCountsBySuite = {};
  for (const suite of suiteNames) {
    const report = runPlaywrightList({
      repoRoot,
      configPath: pkgSuites[suite],
      mode: 'default',
      playwrightCliPath,
      baseEnv,
    });
    const entries = extractCanonicalEntriesFromPlaywrightReport({ report, suite, mode: 'default', repoRoot });
    if (entries.length === 0) {
      throw new Error(`Baseline discovery returned 0 tests for suite "${suite}" (mode=default)`);
    }
    baselineCountsBySuite[suite] = entries.length;
    baselineEntries.push(...entries);
  }

  let baselineRemoteCount = 0;
  if (Object.prototype.hasOwnProperty.call(pkgSuites, 't11')) {
    const remoteReport = runPlaywrightList({
      repoRoot,
      configPath: pkgSuites.t11,
      fileFilters: ['t11-remote-helper.spec.ts'],
      mode: 'remote_windows_helper',
      playwrightCliPath,
      baseEnv,
    });
    const remoteEntries = extractCanonicalEntriesFromPlaywrightReport({
      report: remoteReport,
      suite: 't11',
      mode: 'remote_windows_helper',
      repoRoot,
    });
    if (remoteEntries.length < REMOTE_HELPER_MIN_PASSED) {
      throw new Error(
        `Baseline remote_windows_helper discovery expected at least ${REMOTE_HELPER_MIN_PASSED} tests, got ${remoteEntries.length}`
      );
    }
    baselineRemoteCount = remoteEntries.length;
    baselineEntries.push(...remoteEntries);
  }

  const partitionedEntries = [];
  const shardCounts = {};
  for (const shard of matrix) {
    let shardTotal = 0;
    for (const suite of shard.suites) {
      const projects = suite === 't09' ? shard.t09Projects : [];
      const report = runPlaywrightList({
        repoRoot,
        configPath: pkgSuites[suite],
        projects,
        mode: 'default',
        playwrightCliPath,
        baseEnv,
      });
      const entries = extractCanonicalEntriesFromPlaywrightReport({ report, suite, mode: 'default', repoRoot });
      if (entries.length === 0) {
        throw new Error(`Partitioned discovery returned 0 tests for shard "${shard.shard}" suite "${suite}"`);
      }
      if (suite === 't09') {
        const discoveredProjects = new Set(entries.map((e) => e.projectName));
        for (const project of projects) {
          if (!discoveredProjects.has(project)) {
            throw new Error(`t09 project "${project}" on shard "${shard.shard}" discovered 0 tests`);
          }
        }
      }
      shardTotal += entries.length;
      partitionedEntries.push(...entries);
    }

    if (shard.runRemoteHelper) {
      const remoteReport = runPlaywrightList({
        repoRoot,
        configPath: pkgSuites.t11,
        fileFilters: ['t11-remote-helper.spec.ts'],
        mode: 'remote_windows_helper',
        playwrightCliPath,
        baseEnv,
      });
      const remoteEntries = extractCanonicalEntriesFromPlaywrightReport({
        report: remoteReport,
        suite: 't11',
        mode: 'remote_windows_helper',
        repoRoot,
      });
      if (remoteEntries.length < REMOTE_HELPER_MIN_PASSED) {
        throw new Error(
          `Partitioned remote_windows_helper discovery on shard "${shard.shard}" expected at least ${REMOTE_HELPER_MIN_PASSED} tests, got ${remoteEntries.length}`
        );
      }
      shardTotal += remoteEntries.length;
      partitionedEntries.push(...remoteEntries);
    }
    shardCounts[shard.shard] = shardTotal;
  }

  const comparison = compareCanonicalIdSets({ baselineEntries, partitionedEntries });
  if (!comparison.ok) {
    throw new Error(`E2E canonical equivalence failed:\n- ${comparison.errors.join('\n- ')}`);
  }

  return {
    ok: true,
    baselineCount: comparison.baselineCount,
    partitionedCount: comparison.partitionedCount,
    remoteHelperCount: baselineRemoteCount,
    baselineCountsBySuite,
    shardCounts,
    staticSummary: staticCheck.summary,
  };
}

function isIntentionalSkip({ mode, suite, relFile }) {
  return (
    mode === 'default' &&
    suite === 't11' &&
    (relFile === REMOTE_HELPER_SPEC_REL || relFile.endsWith(`/${REMOTE_HELPER_SPEC_REL}`))
  );
}

function classifyPlaywrightTestEntry(entry) {
  const results = Array.isArray(entry.results) ? entry.results : [];
  if (entry.status === 'flaky' || results.length > 1) {
    return 'flaky';
  }
  if (entry.status === 'unexpected') {
    return 'unexpected';
  }
  if (results.some((r) => r && ['failed', 'timedOut', 'interrupted'].includes(r.status))) {
    return 'unexpected';
  }
  if (entry.status === 'skipped') {
    return 'skipped';
  }
  if (results.length > 0 && results.every((r) => r && r.status === 'skipped')) {
    return 'skipped';
  }
  if (entry.status === 'expected' && results.length === 1 && results[0]?.status === 'passed') {
    return 'passed';
  }
  return 'unexpected';
}

/**
 * Verifies a Playwright execution JSON report against discovered canonical IDs.
 * Allows skips ONLY for tests/e2e/t11-remote-helper.spec.ts in default t11 mode.
 */
export function verifyE2eExecutionReport({
  suite,
  projects = [],
  mode = 'default',
  expectedIds,
  report,
  repoRoot = DEFAULT_REPO_ROOT,
  shardLabel = '',
  attempt = 1,
}) {
  if (!VALID_E2E_MODES.has(mode)) {
    throw new Error(`Unsupported E2E mode: ${mode}`);
  }
  const attemptNum = resolveAttempt(attempt);
  const expectedArray = Array.isArray(expectedIds) ? toIdArray(expectedIds) : [];
  const normalizedProjects = [...projects].filter(Boolean);

  const makeSummary = (overrides) => ({
    kind: 'e2e',
    shard: shardLabel || suite,
    suite,
    projects: normalizedProjects,
    mode,
    expectedTests: new Set(expectedArray).size,
    executedTests: 0,
    passedTests: 0,
    intentionalSkippedTests: 0,
    unexplainedSkippedTests: 0,
    failedTests: 0,
    flakyTests: 0,
    durationMs: 0,
    slowestFiles: [],
    failureCategory: 'none',
    attempt: attemptNum,
    ...overrides,
  });

  if (!report || typeof report !== 'object' || !Array.isArray(report.suites)) {
    return {
      ok: false,
      errors: ['Playwright JSON report is missing a valid suites array'],
      summary: makeSummary({ failureCategory: 'invalid_report' }),
    };
  }

  let executedEntries;
  try {
    executedEntries = extractCanonicalEntriesFromPlaywrightReport({ report, suite, mode, repoRoot });
  } catch (err) {
    return {
      ok: false,
      errors: [err.message],
      summary: makeSummary({ failureCategory: 'invalid_report' }),
    };
  }

  const errors = [];
  let failureCategory = 'none';

  const duplicateExpected = findDuplicates(expectedArray);
  const executedIds = executedEntries.map((e) => e.canonicalId);
  const duplicateExecuted = findDuplicates(executedIds);
  const expectedSet = new Set(expectedArray);
  const executedSet = new Set(executedIds);

  const missingIds = [...expectedSet].filter((id) => !executedSet.has(id)).sort(compareLex);
  const extraIds = [...executedSet].filter((id) => !expectedSet.has(id)).sort(compareLex);

  let passedTests = 0;
  let intentionalSkippedTests = 0;
  let unexplainedSkippedTests = 0;
  let failedTests = 0;
  let flakyTests = 0;
  let totalDurationMs = 0;
  const durationByFile = new Map();

  for (const entry of executedEntries) {
    const outcome = classifyPlaywrightTestEntry(entry);
    if (outcome === 'passed') {
      passedTests += 1;
    } else if (outcome === 'flaky') {
      flakyTests += 1;
    } else if (outcome === 'unexpected') {
      failedTests += 1;
    } else if (outcome === 'skipped') {
      if (isIntentionalSkip({ mode, suite, relFile: entry.relFile })) {
        intentionalSkippedTests += 1;
      } else {
        unexplainedSkippedTests += 1;
      }
    }

    const entryDuration = entry.results.reduce(
      (sum, r) => sum + (typeof r?.duration === 'number' && Number.isFinite(r.duration) && r.duration > 0 ? r.duration : 0),
      0
    );
    totalDurationMs += entryDuration;
    if (entry.relFile) {
      durationByFile.set(entry.relFile, (durationByFile.get(entry.relFile) ?? 0) + entryDuration);
    }
  }

  const statsUnexpected = typeof report.stats?.unexpected === 'number' ? report.stats.unexpected : 0;
  const statsFlaky = typeof report.stats?.flaky === 'number' ? report.stats.flaky : 0;
  const statsSkipped = typeof report.stats?.skipped === 'number' ? report.stats.skipped : null;
  const runnerErrorsCount = Array.isArray(report.errors) ? report.errors.length : 0;

  if (expectedSet.size === 0) {
    errors.push(`Expected canonical test set is empty for suite "${suite}" (mode=${mode})`);
    failureCategory = 'missing_tests';
  }
  if (runnerErrorsCount > 0) {
    errors.push(`Playwright report contains ${runnerErrorsCount} top-level runner error(s)`);
    if (failureCategory === 'none') failureCategory = 'runner_errors';
  }
  if (duplicateExpected.length > 0 || duplicateExecuted.length > 0) {
    errors.push(
      `Duplicate canonical IDs detected (expectedDupes=${duplicateExpected.length}, executedDupes=${duplicateExecuted.length})`
    );
    if (failureCategory === 'none') failureCategory = 'duplicate_tests';
  }
  if (missingIds.length > 0) {
    errors.push(`Executed report is missing ${missingIds.length} discovered test(s): ${missingIds.join('; ')}`);
    if (failureCategory === 'none') failureCategory = 'missing_tests';
  }
  if (extraIds.length > 0) {
    errors.push(`Executed report contains ${extraIds.length} unexpected test(s): ${extraIds.join('; ')}`);
    if (failureCategory === 'none') failureCategory = 'extra_tests';
  }
  if (failedTests > 0 || statsUnexpected > 0) {
    errors.push(`Unexpected Playwright failures detected (failed=${Math.max(failedTests, statsUnexpected)})`);
    if (failureCategory === 'none') failureCategory = 'unexpected_failures';
  }
  if (flakyTests > 0 || statsFlaky > 0) {
    errors.push(`Flaky/retried Playwright tests detected (flaky=${Math.max(flakyTests, statsFlaky)})`);
    if (failureCategory === 'none') failureCategory = 'flaky_tests';
  }
  if (unexplainedSkippedTests > 0) {
    errors.push(`Unexplained skipped Playwright tests detected (unexplainedSkipped=${unexplainedSkippedTests})`);
    if (failureCategory === 'none') failureCategory = 'unexplained_skips';
  }
  if (statsSkipped !== null && statsSkipped > intentionalSkippedTests + unexplainedSkippedTests) {
    errors.push(
      `Playwright stats.skipped (${statsSkipped}) exceeds per-test skipped count (${intentionalSkippedTests + unexplainedSkippedTests})`
    );
    if (failureCategory === 'none') failureCategory = 'unexplained_skips';
  }
  if (mode === 'remote_windows_helper' && suite === 't11') {
    if (
      passedTests < REMOTE_HELPER_MIN_PASSED ||
      intentionalSkippedTests > 0 ||
      unexplainedSkippedTests > 0 ||
      failedTests > 0 ||
      flakyTests > 0
    ) {
      errors.push(
        `Remote helper verification requires >=${REMOTE_HELPER_MIN_PASSED} passed and zero skips/retries/failures ` +
          `(passed=${passedTests}, skipped=${intentionalSkippedTests + unexplainedSkippedTests}, failed=${failedTests}, flaky=${flakyTests})`
      );
      if (failureCategory === 'none') failureCategory = 'remote_helper_threshold';
    }
  }

  const durationMs =
    typeof report.stats?.duration === 'number' && Number.isFinite(report.stats.duration) && report.stats.duration >= 0
      ? Math.round(report.stats.duration)
      : Math.round(totalDurationMs);

  const slowestFiles = [...durationByFile.entries()]
    .map(([file, ms]) => ({ file, durationMs: Math.round(ms) }))
    .sort((a, b) => {
      if (b.durationMs !== a.durationMs) return b.durationMs - a.durationMs;
      return compareLex(a.file, b.file);
    })
    .slice(0, 5);

  return {
    ok: errors.length === 0,
    errors,
    summary: makeSummary({
      executedTests: executedSet.size,
      passedTests,
      intentionalSkippedTests,
      unexplainedSkippedTests,
      failedTests: Math.max(failedTests, statsUnexpected),
      flakyTests: Math.max(flakyTests, statsFlaky),
      durationMs,
      slowestFiles,
      failureCategory,
    }),
  };
}

// ---------------------------------------------------------------------------
// 4. CLI entrypoint
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const command = argv[0];
  const flags = {};
  const repeatable = new Set(['file']);
  for (let i = 1; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      throw new Error(`Unexpected positional argument: ${token}`);
    }
    const eqIndex = token.indexOf('=');
    let key;
    let value;
    if (eqIndex !== -1) {
      key = token.slice(2, eqIndex);
      value = token.slice(eqIndex + 1);
    } else {
      key = token.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        value = next;
        i += 1;
      } else {
        value = 'true';
      }
    }
    if (repeatable.has(key)) {
      if (!Array.isArray(flags[key])) flags[key] = [];
      flags[key].push(value);
    } else {
      flags[key] = value;
    }
  }
  return { command, flags };
}

function splitListArg(raw) {
  if (!raw || typeof raw !== 'string') return [];
  return raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function main(argv = process.argv.slice(2)) {
  const { command, flags } = parseArgs(argv);
  const repoRoot = flags['repo-root'] ? path.resolve(flags['repo-root']) : DEFAULT_REPO_ROOT;

  if (command === 'integration-files') {
    const total = parsePositiveInt(flags.total ?? 2, 'total');
    const shard = parsePositiveInt(flags.shard, 'shard');
    if (shard > total) {
      throw new Error(`shard (${shard}) must be <= total (${total})`);
    }
    const files = discoverIntegrationFiles(repoRoot);
    const plan = planIntegrationShards({ files, totalShards: total });
    const target = plan.shards.find((s) => s.shard === shard);
    if (!target || target.files.length === 0) {
      throw new Error(`Integration shard ${shard}/${total} resolved to zero files`);
    }
    process.stdout.write(`${target.files.join('\n')}\n`);
    return 0;
  }

  if (command === 'verify-integration-equivalence') {
    const total = parsePositiveInt(flags.total ?? 2, 'total');
    const result = verifyIntegrationEquivalence({ repoRoot, totalShards: total });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  }

  if (command === 'verify-integration-run') {
    const total = parsePositiveInt(flags.total, 'total');
    const shard = parsePositiveInt(flags.shard, 'shard');
    if (shard > total) {
      throw new Error(`shard (${shard}) must be <= total (${total})`);
    }
    if (!flags.report) {
      throw new Error('Missing required --report=<vitest-json-path>');
    }
    const files = discoverIntegrationFiles(repoRoot);
    const plan = planIntegrationShards({ files, totalShards: total });
    const target = plan.shards.find((s) => s.shard === shard);
    const plannedFiles = target?.files ?? [];

    let report;
    try {
      report = JSON.parse(fs.readFileSync(path.resolve(flags.report), 'utf8'));
    } catch (err) {
      const summary = {
        kind: 'integration',
        shard,
        total,
        plannedFiles: plannedFiles.length,
        executedFiles: 0,
        passedTests: 0,
        failedTests: 0,
        skippedTests: 0,
        durationMs: 0,
        slowestFiles: [],
        flakyTests: 0,
        failureCategory: 'invalid_report',
        attempt: resolveAttempt(flags.attempt),
      };
      if (flags['summary-out']) {
        writeJsonFile(flags['summary-out'], summary);
      }
      process.stderr.write(`Failed to read/parse Vitest report JSON: ${sanitizeErrorSnippet(err.message)}\n`);
      return 1;
    }

    const result = verifyIntegrationRunReport({
      repoRoot,
      report,
      plannedFiles,
      shard,
      totalShards: total,
      attempt: flags.attempt,
    });
    if (flags['summary-out']) {
      writeJsonFile(flags['summary-out'], result.summary);
    }
    process.stdout.write(`${JSON.stringify(result.summary, null, 2)}\n`);
    if (!result.ok) {
      process.stderr.write(`Integration run verification failed:\n- ${result.errors.join('\n- ')}\n`);
      return 1;
    }
    return 0;
  }

  if (command === 'verify-e2e-static') {
    const result = loadAndVerifyE2ePlanStatic({
      repoRoot,
      ciFile: flags['ci-file'] ?? '.github/workflows/ci.yml',
      packageFile: flags['package-file'] ?? 'package.json',
    });
    const output = { ok: result.ok, errors: result.errors, summary: result.summary };
    process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
    if (!result.ok) {
      process.stderr.write(`E2E static verification failed:\n- ${result.errors.join('\n- ')}\n`);
      return 1;
    }
    return 0;
  }

  if (command === 'verify-e2e-equivalence') {
    const result = verifyE2eEquivalence({
      repoRoot,
      ciFile: flags['ci-file'] ?? '.github/workflows/ci.yml',
      packageFile: flags['package-file'] ?? 'package.json',
      playwrightCliPath: flags['playwright-cli'] ?? null,
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return 0;
  }

  if (command === 'verify-e2e-run') {
    const suite = (flags.suite ?? '').trim();
    if (!suite) {
      throw new Error('Missing required --suite=<suite>');
    }
    const mode = (flags.mode ?? 'default').trim();
    if (!VALID_E2E_MODES.has(mode)) {
      throw new Error(`Invalid --mode="${mode}": expected default or remote_windows_helper`);
    }
    if (!flags.report) {
      throw new Error('Missing required --report=<playwright-json-path>');
    }
    const projects = splitListArg(flags.projects);
    const shardLabel = (flags['shard-label'] ?? '').trim();
    const attempt = resolveAttempt(flags.attempt);

    const fileFilters = Array.isArray(flags.file) && flags.file.length > 0
      ? flags.file
      : mode === 'remote_windows_helper' && suite === 't11'
        ? ['t11-remote-helper.spec.ts']
        : [];

    let configPath = flags.config;
    if (!configPath) {
      const pkgPath = isAbsoluteAnyPlatform(flags['package-file'] ?? 'package.json')
        ? flags['package-file']
        : path.join(repoRoot, flags['package-file'] ?? 'package.json');
      const pkgSuites = parsePackageE2eSuites(JSON.parse(fs.readFileSync(pkgPath, 'utf8')));
      configPath = pkgSuites[suite];
      if (!configPath) {
        throw new Error(`Suite "${suite}" is not defined in package.json scripts`);
      }
    }

    let report;
    try {
      report = JSON.parse(fs.readFileSync(path.resolve(flags.report), 'utf8'));
    } catch (err) {
      const summary = {
        kind: 'e2e',
        shard: shardLabel || suite,
        suite,
        projects,
        mode,
        expectedTests: 0,
        executedTests: 0,
        passedTests: 0,
        intentionalSkippedTests: 0,
        unexplainedSkippedTests: 0,
        failedTests: 0,
        flakyTests: 0,
        durationMs: 0,
        slowestFiles: [],
        failureCategory: 'invalid_report',
        attempt,
      };
      if (flags['summary-out']) {
        writeJsonFile(flags['summary-out'], summary);
      }
      process.stderr.write(`Failed to read/parse Playwright report JSON: ${sanitizeErrorSnippet(err.message)}\n`);
      return 1;
    }

    const listReport = runPlaywrightList({
      repoRoot,
      configPath,
      projects,
      fileFilters,
      mode,
      playwrightCliPath: flags['playwright-cli'] ?? null,
    });
    const expectedEntries = extractCanonicalEntriesFromPlaywrightReport({
      report: listReport,
      suite,
      mode,
      repoRoot,
    });
    const result = verifyE2eExecutionReport({
      suite,
      projects,
      mode,
      expectedIds: expectedEntries,
      report,
      repoRoot,
      shardLabel,
      attempt,
    });
    if (flags['summary-out']) {
      writeJsonFile(flags['summary-out'], result.summary);
    }
    process.stdout.write(`${JSON.stringify(result.summary, null, 2)}\n`);
    if (!result.ok) {
      process.stderr.write(`E2E run verification failed:\n- ${result.errors.join('\n- ')}\n`);
      return 1;
    }
    return 0;
  }

  throw new Error(
    `Unknown command: ${String(command ?? '<missing>')}. Expected one of: ` +
      'integration-files, verify-integration-equivalence, verify-integration-run, ' +
      'verify-e2e-static, verify-e2e-equivalence, verify-e2e-run'
  );
}

const isEntryPoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isEntryPoint) {
  try {
    process.exitCode = main();
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  }
}
