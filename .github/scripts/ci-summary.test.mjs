import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  MANDATORY_CI_JOBS,
  escapeMarkdown,
  evaluateAggregateGate,
  formatE2eSummary,
  formatIntegrationSummary,
  formatRecoverySummary,
} from './ci-summary.mjs';

const SCRIPT_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'ci-summary.mjs');
const SAMPLE_SHA = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SAMPLE_PR_HEAD = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

function makeAllSuccessNeeds() {
  const needs = {};
  for (const job of MANDATORY_CI_JOBS) {
    needs[job] = { result: 'success' };
  }
  return needs;
}

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ci-summary-test-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function runCli(args, env = {}) {
  return spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
    env: { ...process.env, GITHUB_STEP_SUMMARY: '', ...env },
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
}

// ---------------------------------------------------------------------------
// 1. Aggregate gate
// ---------------------------------------------------------------------------

test('aggregate passes iff all 7 mandatory jobs succeed and writes complete PR metadata', () => {
  const needs = makeAllSuccessNeeds();
  const res = evaluateAggregateGate({
    needsRaw: JSON.stringify(needs),
    githubSha: SAMPLE_SHA,
    eventName: 'pull_request',
    prHeadSha: SAMPLE_PR_HEAD,
    attempt: '2',
  });
  assert.equal(res.ok, true);
  assert.equal(res.exitCode, 0);
  assert.equal(res.failureCategory, 'none');
  assert.match(res.markdown, /CI Aggregate Gate — PASS/);
  assert.match(res.markdown, /\*\*Attempt:\*\* 2/);
  assert.match(res.markdown, new RegExp(SAMPLE_SHA));
  assert.match(res.markdown, new RegExp(SAMPLE_PR_HEAD));
  assert.match(res.markdown, /Planning package validation/);
  for (const job of MANDATORY_CI_JOBS) {
    assert.match(res.markdown, new RegExp(`\\| ${job} \\| \`success\` \\|`));
  }

  withTempDir((dir) => {
    const needsFile = path.join(dir, 'needs.json');
    const summaryFile = path.join(dir, 'summary.md');
    fs.writeFileSync(needsFile, JSON.stringify(needs), 'utf8');
    const proc = runCli(['aggregate', `--needs-json-file=${needsFile}`, `--summary-file=${summaryFile}`], {
      GITHUB_SHA: SAMPLE_SHA,
      GITHUB_EVENT_NAME: 'push',
      GITHUB_RUN_ATTEMPT: '1',
    });
    assert.equal(proc.status, 0);
    const md = fs.readFileSync(summaryFile, 'utf8');
    assert.match(md, /PASS/);
    assert.doesNotMatch(md, /PR Head SHA/);
  });
});

test('aggregate fails on any single job failure, skipped, cancelled, or non-success result', () => {
  for (const failingJob of MANDATORY_CI_JOBS) {
    const needs = makeAllSuccessNeeds();
    needs[failingJob] = { result: 'failure' };
    const res = evaluateAggregateGate({ needsRaw: JSON.stringify(needs) });
    assert.equal(res.ok, false, `expected fail for ${failingJob}=failure`);
    assert.equal(res.exitCode, 1);
    assert.match(res.markdown, new RegExp(`\\| ${failingJob} \\| \`failure\` \\| \`job_failure\` \\|`));
  }

  for (const status of ['skipped', 'cancelled', 'timed_out', '']) {
    const needs = makeAllSuccessNeeds();
    needs['recovery-t19'] = { result: status };
    const res = evaluateAggregateGate({ needsRaw: JSON.stringify(needs) });
    assert.equal(res.ok, false, `expected fail for status="${status}"`);
    assert.equal(res.exitCode, 1);
  }
});

test('aggregate fails on missing recovery-t19, missing recovery-t20, malformed JSON, non-objects, empty string, and invalid entries', () => {
  for (const missingJob of ['recovery-t19', 'recovery-t20', 'e2e', 'integration']) {
    const needs = makeAllSuccessNeeds();
    delete needs[missingJob];
    const res = evaluateAggregateGate({ needsRaw: JSON.stringify(needs) });
    assert.equal(res.ok, false);
    assert.equal(res.exitCode, 1);
    assert.match(res.markdown, new RegExp(`\\| ${missingJob} \\| \`missing\` \\| \`missing_job\` \\|`));
  }

  for (const badRaw of ['', '   ', '{not-json', '[]', 'null', '"success"', '123', 'true']) {
    const res = evaluateAggregateGate({ needsRaw: badRaw });
    assert.equal(res.ok, false, `expected fail for raw=${badRaw}`);
    assert.equal(res.exitCode, 1);
    assert.equal(res.failureCategory, 'malformed_needs_json');
  }

  const missingResultField = makeAllSuccessNeeds();
  missingResultField['recovery-t20'] = {};
  assert.equal(evaluateAggregateGate({ needsRaw: JSON.stringify(missingResultField) }).exitCode, 1);

  const nonObjectEntry = makeAllSuccessNeeds();
  nonObjectEntry['quality-and-build'] = 'success';
  assert.equal(evaluateAggregateGate({ needsRaw: JSON.stringify(nonObjectEntry) }).exitCode, 1);

  const cliFail = runCli(['aggregate'], { NEEDS_JSON: '{bad' });
  assert.equal(cliFail.status, 1);
  assert.match(cliFail.stdout, /FAIL/);
});

test('aggregate never leaks raw secrets from NEEDS_JSON and handles prototype keys safely', () => {
  const needs = makeAllSuccessNeeds();
  needs['recovery-t19'] = {
    result: 'failure',
    outputs: { leaked: 'SUPER_SECRET_VALUE_XYZ' },
  };
  needs.extraSecret = { result: 'postgresql://user:pass@host/db' };
  const res = evaluateAggregateGate({
    needsRaw: JSON.stringify(needs),
    githubSha: 'not-a-sha|`<script>alert(1)</script>',
  });
  assert.equal(res.ok, false);
  assert.equal(res.markdown.includes('SUPER_SECRET_VALUE_XYZ'), false);
  assert.equal(res.markdown.includes('postgresql://'), false);
  assert.equal(res.markdown.includes('<script>'), false);

  const protoJson = '{"__proto__":{"result":"success"}}';
  assert.equal(evaluateAggregateGate({ needsRaw: protoJson }).exitCode, 1);
});

// ---------------------------------------------------------------------------
// 2. Recovery summary (T19 / T20)
// ---------------------------------------------------------------------------

test('recovery summary labels synthetic GitHub-hosted runner measurements and allowlists fields', () => {
  withTempDir((dir) => {
    const t19Path = path.join(dir, 't19.json');
    fs.writeFileSync(
      t19Path,
      JSON.stringify({
        schemaVersion: 1,
        drill: 't19',
        ok: true,
        measurementScope: 'SYNTHETIC_GITHUB_RUNNER_ONLY',
        errorCode: null,
        durationMs: 42_500,
        attempt: 2,
        postgresImageSource: 'ghcr',
        resticSource: 'host',
        scrubbedEnvCount: 6,
        cleanupRemovedContainers: 1,
        checks: {
          buildIdentityMatched: true,
          restoreCertified: true,
          rpoTargetMet: true,
          rtoTargetMet: true,
          secretLeakCheck: true,
        },
        counts: {
          manifestFileCount: 2,
          verifiedFileCount: 2,
          secretTokenCount: 999,
        },
        timingsSeconds: {
          rpoGapSeconds: 12,
          rpoTargetSeconds: 86400,
          rtoDurationSeconds: 45,
          rtoTargetSeconds: 14400,
          scriptDurationSeconds: 18,
        },
        databaseUrl: 'postgresql://u:FAKE_SECRET@host/db',
        rawDump: '/home/runner/private/path',
      }),
      'utf8'
    );

    const res = formatRecoverySummary({ inputPath: t19Path, drillHint: 't19', attempt: 1 });
    assert.equal(res.ok, true);
    assert.match(res.markdown, /Recovery T19 — PASS/);
    assert.match(res.markdown, /Synthetic GitHub-hosted runner measurements only/);
    assert.match(res.markdown, /NOT real offsite\/Windows\/office RTO/);
    assert.match(res.markdown, /12s \/ 86400s/);
    assert.match(res.markdown, /45s \/ 14400s/);
    assert.match(res.markdown, /`buildIdentityMatched=true`/);
    assert.match(res.markdown, /`manifestFileCount=2`/);
    assert.equal(res.markdown.includes('secretLeakCheck'), false);
    assert.equal(res.markdown.includes('secretTokenCount'), false);
    assert.equal(res.markdown.includes('FAKE_SECRET'), false);
    assert.equal(res.markdown.includes('/home/runner'), false);

    // Failed recovery JSON + missing file fallback
    const missingPath = path.join(dir, 'absent.json');
    const summaryFile = path.join(dir, 'summary.md');
    const proc = runCli(['recovery', '--drill=t20', `--input=${missingPath}`, `--attempt=3`, `--summary-file=${summaryFile}`]);
    assert.equal(proc.status, 0);
    const md = fs.readFileSync(summaryFile, 'utf8');
    assert.match(md, /Recovery T20 — FAIL/);
    assert.match(md, /Synthetic GitHub-hosted runner measurements only/);
    assert.match(md, /missing_summary/);
  });
});

// ---------------------------------------------------------------------------
// 3. Integration summary
// ---------------------------------------------------------------------------

test('integration summary renders table, slowest files, handles missing file, and filters unsafe paths', () => {
  withTempDir((dir) => {
    const intPath = path.join(dir, 'int.json');
    fs.writeFileSync(
      intPath,
      JSON.stringify({
        kind: 'integration',
        shard: 1,
        total: 2,
        plannedFiles: 30,
        executedFiles: 30,
        passedTests: 140,
        failedTests: 0,
        skippedTests: 0,
        flakyTests: 0,
        durationMs: 125_400,
        slowestFiles: [
          { file: 'tests/integration/t19-backup-restore.test.ts', durationMs: 90_000 },
          { file: '/home/runner/secret.test.ts', durationMs: 5000 },
          { file: 'tests/integration/../secret.test.ts', durationMs: 1000 },
        ],
        failureCategory: 'none',
        attempt: 1,
        extraLeak: 'SHOULD_NOT_APPEAR',
      }),
      'utf8'
    );

    const res = formatIntegrationSummary({ inputPath: intPath, shardHint: '1', attempt: 1 });
    assert.equal(res.ok, true);
    assert.match(res.markdown, /Integration Shard 1\/2 — PASS/);
    assert.match(res.markdown, /\| 1\/2 \| 30 \| 30 \| 140 \| 0 \| 0 \| 0 \| 125\.40s \| `none` \| 1 \|/);
    assert.match(res.markdown, /t19-backup-restore\.test\.ts/);
    assert.equal(res.markdown.includes('/home/runner'), false);
    assert.equal(res.markdown.includes('..'), false);
    assert.equal(res.markdown.includes('SHOULD_NOT_APPEAR'), false);

    const missing = formatIntegrationSummary({ inputPath: path.join(dir, 'nope.json'), shardHint: '2', attempt: 4 });
    assert.equal(missing.ok, false);
    assert.equal(missing.fallback, true);
    assert.match(missing.markdown, /missing_summary/);
  });
});

// ---------------------------------------------------------------------------
// 4. E2E summary
// ---------------------------------------------------------------------------

test('e2e summary supports multiple files, globs, remote_windows_helper, missing files, and escaping', () => {
  withTempDir((dir) => {
    const f1 = path.join(dir, 'e2e-summary-t11.json');
    const f2 = path.join(dir, 'e2e-summary-t11-remote.json');
    fs.writeFileSync(
      f1,
      JSON.stringify({
        kind: 'e2e',
        shard: 't10-t11-t18',
        suite: 't11',
        projects: ['desktop-1440', 'tablet-768', 'mobile-390'],
        mode: 'default',
        expectedTests: 10,
        executedTests: 10,
        passedTests: 6,
        intentionalSkippedTests: 4,
        unexplainedSkippedTests: 0,
        failedTests: 0,
        flakyTests: 0,
        durationMs: 14_200,
        failureCategory: 'none',
        attempt: 1,
        secret: 'TOP_SECRET',
      }),
      'utf8'
    );
    fs.writeFileSync(
      f2,
      JSON.stringify({
        kind: 'e2e',
        shard: 't10-t11-t18',
        suite: 't11',
        projects: ['desktop-1440'],
        mode: 'remote_windows_helper',
        expectedTests: 4,
        executedTests: 4,
        passedTests: 4,
        intentionalSkippedTests: 0,
        unexplainedSkippedTests: 0,
        failedTests: 0,
        flakyTests: 0,
        durationMs: 8_100,
        failureCategory: 'none',
        attempt: 2,
      }),
      'utf8'
    );

    const globRes = formatE2eSummary({
      inputPaths: [path.join(dir, 'e2e-summary-*.json')],
      shardLabel: 't10-t11-t18',
      attempt: 1,
    });
    assert.equal(globRes.ok, true);
    assert.match(globRes.markdown, /`default`/);
    assert.match(globRes.markdown, /`remote_windows_helper`/);
    assert.equal(globRes.markdown.includes('TOP_SECRET'), false);

    const missingPath = path.join(dir, 'e2e-summary-t18.json');
    const summaryFile = path.join(dir, 'e2e.md');
    const proc = runCli([
      'e2e',
      `--inputs=${f1},${missingPath}`,
      '--shard-label=t10-t11-t18',
      '--attempt=1',
      `--summary-file=${summaryFile}`,
    ]);
    assert.equal(proc.status, 0);
    const md = fs.readFileSync(summaryFile, 'utf8');
    assert.match(md, /\| t18 \| n\/a \| unknown \|.*\| `missing_summary` \| 1 \|/);

    assert.equal(
      escapeMarkdown('a|b`c<d>e postgresql://u:p@h/db Bearer tok123\nnext'),
      "a\\|b'c&lt;d&gt;e &lt;redacted-url&gt; Bearer &lt;redacted&gt; next"
    );
  });
});
