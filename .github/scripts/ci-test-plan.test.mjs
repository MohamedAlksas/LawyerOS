import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  DEFAULT_REPO_ROOT,
  INTEGRATION_BASELINE_WEIGHTS,
  INTEGRATION_DEFAULT_WEIGHT,
  buildPlaywrightListEnv,
  compareCanonicalIdSets,
  discoverIntegrationFiles,
  extractCanonicalEntriesFromPlaywrightReport,
  formatCanonicalTestId,
  loadE2ePlanInputs,
  parsePlaywrightConfigProjects,
  planIntegrationShards,
  verifyE2eExecutionReport,
  verifyE2ePlanStatic,
  verifyIntegrationEquivalence,
  verifyIntegrationRunReport,
} from './ci-test-plan.mjs';

const SCRIPT_PATH = path.join(DEFAULT_REPO_ROOT, '.github', 'scripts', 'ci-test-plan.mjs');

function runCli(args, env = process.env) {
  return spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
    cwd: DEFAULT_REPO_ROOT,
    env,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSampleCiYaml({
  shards,
} = {}) {
  const entries = shards ?? [
    { shard: 't03-t05', suites: 't03 t04 t05' },
    { shard: 't06-t08', suites: 't06 t07 t08' },
    { shard: 't09-a', suites: 't09', t09_projects: 'desktop-1440' },
    { shard: 't09-b', suites: 't09', t09_projects: 'tablet-768 mobile-390 cairo-profile newyork-profile' },
    { shard: 't10-t11', suites: 't10 t11', run_remote_helper: true },
    { shard: 't17', suites: 't17', upload_t17_evidence: 'true' },
  ];
  const lines = [
    'name: CI',
    'jobs:',
    '  e2e:',
    '    strategy:',
    '      matrix:',
    '        include:',
  ];
  for (const entry of entries) {
    lines.push(`          - shard: ${entry.shard}`);
    if (entry.label !== undefined) lines.push(`            label: ${entry.label}`);
    if (entry.suites !== undefined) lines.push(`            suites: ${entry.suites}`);
    if (entry.t09_projects !== undefined) lines.push(`            t09_projects: ${entry.t09_projects}`);
    if (entry.run_remote_helper !== undefined) lines.push(`            run_remote_helper: ${entry.run_remote_helper}`);
    if (entry.upload_t17_evidence !== undefined) lines.push(`            upload_t17_evidence: ${entry.upload_t17_evidence}`);
  }
  return `${lines.join('\n')}\n`;
}

function makeSamplePkgJson(suites = ['t03', 't04', 't05', 't06', 't07', 't08', 't09', 't10', 't11', 't17']) {
  const scripts = {};
  for (const suite of suites) {
    scripts[`test:e2e:${suite}`] =
      suite === 't03' ? 'playwright test' : `playwright test --config=playwright.${suite}.config.ts`;
  }
  return { name: 'synthetic', scripts };
}

const SAMPLE_CONFIG_PROJECTS = {
  t03: ['desktop-1440', 'tablet-768', 'mobile-390'],
  t04: ['desktop-1440', 'tablet-768', 'mobile-390'],
  t05: ['desktop-1440', 'tablet-768', 'mobile-390'],
  t06: ['desktop-1440', 'tablet-768', 'mobile-390'],
  t07: ['desktop-1440', 'tablet-768', 'mobile-390'],
  t08: ['desktop-1440', 'tablet-768', 'mobile-390', 'cairo-profile', 'newyork-profile'],
  t09: ['desktop-1440', 'tablet-768', 'mobile-390', 'cairo-profile', 'newyork-profile'],
  t10: ['desktop-1440', 'tablet-768', 'mobile-390'],
  t11: ['desktop-1440', 'tablet-768', 'mobile-390'],
  t17: ['desktop-1440', 'tablet-768', 'mobile-390'],
};

function makePwReport({ rootDir = '/repo/tests/e2e', specs, errors = [], stats = undefined }) {
  const suites = specs.map((s) => ({
    title: path.posix.basename(s.file),
    file: s.file,
    specs: [
      {
        title: s.title,
        file: s.file,
        tests: [
          {
            projectName: s.projectName ?? 'desktop-1440',
            status: s.status ?? 'expected',
            expectedStatus: s.expectedStatus ?? 'passed',
            results:
              s.results ??
              [
                {
                  status:
                    (s.status ?? 'expected') === 'skipped'
                      ? 'skipped'
                      : (s.status ?? 'expected') === 'unexpected'
                        ? 'failed'
                        : 'passed',
                  duration: s.duration ?? 1000,
                },
              ],
          },
        ],
      },
    ],
  }));
  return { config: { rootDir }, suites, errors, ...(stats ? { stats } : {}) };
}

// ---------------------------------------------------------------------------
// 1. Integration discovery, partitioning & run verification tests
// ---------------------------------------------------------------------------

test('real repo integration discovery partitions into two balanced disjoint shards', () => {
  const discovered = discoverIntegrationFiles(DEFAULT_REPO_ROOT);
  // Keep the pinned inventory intact. Parallel workstreams can add their own
  // suites without competing to edit this file or skipping the CLI checks.
  const pinned = Object.keys(INTEGRATION_BASELINE_WEIGHTS).sort();
  assert.equal(pinned.length, 64);
  assert.ok(pinned.includes('tests/integration/team/a/lifecycle.test.ts'));
  const additional = discovered.filter((file) => !pinned.includes(file));
  for (const file of additional) assert.match(file, /^tests\/integration\/team\/[b-g]\//);
  assert.deepEqual(discovered, [...pinned, ...additional].sort());
  const baseline = verifyIntegrationEquivalence({ files: pinned, totalShards: 2 });
  assert.equal(baseline.ok, true);
  assert.equal(baseline.totalEstimatedSeconds, 1032);
  assert.equal(baseline.balanceRatio, 1);
  assert.deepEqual(baseline.shards, [
    { shard: 1, fileCount: 30, estimatedSeconds: 516 },
    { shard: 2, fileCount: 34, estimatedSeconds: 516 },
  ]);
  const eq = verifyIntegrationEquivalence({ repoRoot: DEFAULT_REPO_ROOT, totalShards: 2 });
  assert.equal(eq.ok, true);
  assert.equal(eq.discoveredCount, discovered.length);
  assert.deepEqual(eq.unknownWeightFiles, additional);
  assert.equal(eq.totalEstimatedSeconds, 1032 + additional.length * INTEGRATION_DEFAULT_WEIGHT);
  assert.ok(eq.balanceRatio <= 1.02);

  const cliEq = runCli(['verify-integration-equivalence', '--total=2']);
  assert.equal(cliEq.status, 0, cliEq.stderr);
  assert.deepEqual(JSON.parse(cliEq.stdout), eq);

  const s1 = runCli(['integration-files', '--shard=1', '--total=2']);
  const s2 = runCli(['integration-files', '--shard=2', '--total=2']);
  assert.equal(s1.status, 0, s1.stderr);
  assert.equal(s2.status, 0, s2.stderr);

  const s1Files = s1.stdout.trim().split('\n');
  const s2Files = s2.stdout.trim().split('\n');
  assert.equal(s1Files.length, eq.shards[0].fileCount);
  assert.equal(s2Files.length, eq.shards[1].fileCount);
  const union = [...new Set([...s1Files, ...s2Files])].sort();
  assert.deepEqual(union, discovered);
  assert.equal(s1Files.length + s2Files.length, discovered.length);
});

test('synthetic integration discovery assigns new unknown file to lighter shard with fallback weight 10', () => {
  const tempRoot = makeTempDir('ci-plan-integ-');
  try {
    const integDir = path.join(tempRoot, 'tests', 'integration');
    const subDir = path.join(integDir, 'nested');
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(integDir, 'heavy.test.ts'), '');
    fs.writeFileSync(path.join(integDir, 'medium.test.ts'), '');
    fs.writeFileSync(path.join(subDir, 'brand-new.spec.ts'), '');
    // Non-test file must be ignored.
    fs.writeFileSync(path.join(integDir, 'helper.ts'), '');

    const discovered = discoverIntegrationFiles(tempRoot);
    assert.deepEqual(discovered, [
      'tests/integration/heavy.test.ts',
      'tests/integration/medium.test.ts',
      'tests/integration/nested/brand-new.spec.ts',
    ]);

    const plan = planIntegrationShards({
      files: discovered,
      totalShards: 2,
      weights: {
        'tests/integration/heavy.test.ts': 40,
        'tests/integration/medium.test.ts': 15,
      },
    });
    assert.equal(plan.defaultWeight, INTEGRATION_DEFAULT_WEIGHT);
    assert.deepEqual(plan.unknownWeightFiles, ['tests/integration/nested/brand-new.spec.ts']);
    // heavy (40) -> shard 1; medium (15) -> shard 2; brand-new (10) -> lighter shard 2 (total 25).
    assert.deepEqual(plan.shards[0].files, ['tests/integration/heavy.test.ts']);
    assert.equal(plan.shards[0].estimatedSeconds, 40);
    assert.deepEqual(plan.shards[1].files, [
      'tests/integration/medium.test.ts',
      'tests/integration/nested/brand-new.spec.ts',
    ]);
    assert.equal(plan.shards[1].estimatedSeconds, 25);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('verifyIntegrationEquivalence rejects duplicates, missing files, extra files, and empty shards', () => {
  const files = ['tests/integration/a.test.ts', 'tests/integration/b.test.ts'];

  assert.throws(
    () =>
      verifyIntegrationEquivalence({
        files,
        totalShards: 2,
        shards: [
          { shard: 1, files: ['tests/integration/a.test.ts', 'tests/integration/b.test.ts'] },
          { shard: 2, files: ['tests/integration/b.test.ts'] },
        ],
      }),
    /Duplicate integration file/
  );

  assert.throws(
    () =>
      verifyIntegrationEquivalence({
        files,
        totalShards: 2,
        shards: [
          { shard: 1, files: ['tests/integration/a.test.ts'] },
          { shard: 2, files: [] },
        ],
      }),
    /Empty integration shard|Missing integration file/
  );

  assert.throws(
    () =>
      verifyIntegrationEquivalence({
        files: ['tests/integration/a.test.ts', 'tests/integration/b.test.ts', 'tests/integration/c.test.ts'],
        totalShards: 2,
        shards: [
          { shard: 1, files: ['tests/integration/a.test.ts'] },
          { shard: 2, files: ['tests/integration/b.test.ts'] },
        ],
      }),
    /Missing integration file/
  );

  assert.throws(
    () =>
      verifyIntegrationEquivalence({
        files,
        totalShards: 2,
        shards: [
          { shard: 1, files: ['tests/integration/a.test.ts'] },
          { shard: 2, files: ['tests/integration/b.test.ts', 'tests/integration/extra.test.ts'] },
        ],
      }),
    /Unexpected integration file/
  );
});

test('verifyIntegrationRunReport validates allowlisted summary and rejects missing, failed, skipped, and flaky tests', () => {
  const root = path.join(os.tmpdir(), 'synthetic-repo-root');
  const planned = [
    'tests/integration/a.test.ts',
    'tests/integration/b.test.ts',
    'tests/integration/c.test.ts',
    'tests/integration/d.test.ts',
    'tests/integration/e.test.ts',
    'tests/integration/f.test.ts',
  ];

  const passingReport = {
    success: true,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    testResults: planned.map((file, idx) => ({
      name: path.join(root, file),
      status: 'passed',
      startTime: 1000 + idx * 100,
      endTime: 1000 + idx * 100 + (idx + 1) * 500,
      assertionResults: [
        { status: 'passed', title: `ok-${idx}`, failureMessages: ['DO_NOT_LEAK_SECRET'] },
      ],
    })),
  };

  const pass = verifyIntegrationRunReport({
    repoRoot: root,
    report: passingReport,
    plannedFiles: planned,
    shard: 1,
    totalShards: 2,
    attempt: 2,
  });
  assert.equal(pass.ok, true, pass.errors.join('; '));
  assert.deepEqual(Object.keys(pass.summary).sort(), [
    'attempt',
    'durationMs',
    'executedFiles',
    'failedTests',
    'failureCategory',
    'flakyTests',
    'kind',
    'passedTests',
    'plannedFiles',
    'shard',
    'skippedTests',
    'slowestFiles',
    'total',
  ]);
  assert.equal(pass.summary.kind, 'integration');
  assert.equal(pass.summary.shard, 1);
  assert.equal(pass.summary.total, 2);
  assert.equal(pass.summary.plannedFiles, 6);
  assert.equal(pass.summary.executedFiles, 6);
  assert.equal(pass.summary.passedTests, 6);
  assert.equal(pass.summary.failedTests, 0);
  assert.equal(pass.summary.skippedTests, 0);
  assert.equal(pass.summary.flakyTests, 0);
  assert.equal(pass.summary.failureCategory, 'none');
  assert.equal(pass.summary.attempt, 2);
  assert.equal(pass.summary.slowestFiles.length, 5);
  assert.equal(pass.summary.slowestFiles[0].file, 'tests/integration/f.test.ts');
  assert.equal(pass.summary.slowestFiles[0].durationMs, 3000);
  assert.ok(!JSON.stringify(pass.summary).includes('DO_NOT_LEAK_SECRET'));

  // Missing planned file
  const missingReport = { ...passingReport, testResults: passingReport.testResults.slice(0, 5) };
  const missingRes = verifyIntegrationRunReport({
    repoRoot: root,
    report: missingReport,
    plannedFiles: planned,
    shard: 1,
    totalShards: 2,
  });
  assert.equal(missingRes.ok, false);
  assert.equal(missingRes.summary.failureCategory, 'missing_planned_files');

  // Failed test
  const failedReport = structuredClone(passingReport);
  failedReport.success = false;
  failedReport.numFailedTests = 1;
  failedReport.testResults[0].status = 'failed';
  failedReport.testResults[0].assertionResults[0].status = 'failed';
  const failedRes = verifyIntegrationRunReport({
    repoRoot: root,
    report: failedReport,
    plannedFiles: planned,
    shard: 1,
    totalShards: 2,
  });
  assert.equal(failedRes.ok, false);
  assert.equal(failedRes.summary.failureCategory, 'test_failure');
  assert.equal(failedRes.summary.failedTests, 1);

  // Unexplained skip
  const skippedReport = structuredClone(passingReport);
  skippedReport.numPendingTests = 1;
  skippedReport.testResults[1].assertionResults[0].status = 'skipped';
  const skippedRes = verifyIntegrationRunReport({
    repoRoot: root,
    report: skippedReport,
    plannedFiles: planned,
    shard: 1,
    totalShards: 2,
  });
  assert.equal(skippedRes.ok, false);
  assert.equal(skippedRes.summary.failureCategory, 'skipped_tests');
  assert.equal(skippedRes.summary.skippedTests, 1);

  // Flaky/retried test
  const flakyReport = structuredClone(passingReport);
  flakyReport.testResults[0].assertionResults[0].retryCount = 1;
  const flakyRes = verifyIntegrationRunReport({
    repoRoot: root,
    report: flakyReport,
    plannedFiles: planned,
    shard: 1,
    totalShards: 2,
  });
  assert.equal(flakyRes.ok, false);
  assert.equal(flakyRes.summary.failureCategory, 'flaky_tests');
  assert.equal(flakyRes.summary.flakyTests, 1);
});

test('CLI verify-integration-run writes allowlisted summary even on failure', () => {
  const tempDir = makeTempDir('ci-plan-integ-cli-');
  try {
    const reportPath = path.join(tempDir, 'vitest.json');
    const summaryPath = path.join(tempDir, 'summary.json');
    fs.writeFileSync(reportPath, JSON.stringify({ success: true, testResults: [] }));

    const proc = runCli([
      'verify-integration-run',
      '--shard=1',
      '--total=2',
      `--report=${reportPath}`,
      `--summary-out=${summaryPath}`,
      '--attempt=1',
    ]);
    assert.equal(proc.status, 1);
    const written = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
    assert.equal(written.kind, 'integration');
    assert.equal(written.plannedFiles, 30);
    assert.equal(written.executedFiles, 0);
    assert.equal(written.failureCategory, 'missing_planned_files');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
// ---------------------------------------------------------------------------
// 2. E2E static matrix validation & Playwright config parsing tests
// ---------------------------------------------------------------------------

test('parses all 19 real playwright config project lists accurately', () => {
  const inputs = loadE2ePlanInputs({ repoRoot: DEFAULT_REPO_ROOT });
  const suites = Object.keys(inputs.pkgSuites).sort();
  assert.equal(suites.length, 19);
  assert.deepEqual(inputs.configProjectsBySuite.t09, [
    'desktop-1440',
    'tablet-768',
    'mobile-390',
    'cairo-profile',
    'newyork-profile',
  ]);
  assert.deepEqual(inputs.configProjectsBySuite.t08, [
    'desktop-1440',
    'tablet-768',
    'mobile-390',
    'cairo-profile',
    'newyork-profile',
  ]);
  for (const suite of suites) {
    if (suite === 't08' || suite === 't09') continue;
    assert.deepEqual(inputs.configProjectsBySuite[suite], ['desktop-1440', 'tablet-768', 'mobile-390'], suite);
  }
});

test('parsePlaywrightConfigProjects ignores comments, regexes, and nested decoy names', () => {
  const source = `
    import { defineConfig, devices } from '@playwright/test';
    // projects: [{ name: 'commented-out' }]
    export default defineConfig({
      testDir: './tests/e2e',
      outputDir: 'test-results/demo',
      projects: [
        {
          name: 'alpha-1',
          use: { ...devices['Desktop Chrome'], name: 'nested-decoy' },
          grep: /[@/](?:[a-z]+\\}|foo\\/bar)\\b/,
        },
        /* { name: 'block-commented' } */
        {
          use: { viewport: { width: 390, height: 844 } },
          name: "beta-2",
        },
        {
          name: \`gamma-3\`,
        },
      ],
    });
  `;
  assert.deepEqual(parsePlaywrightConfigProjects(source, 'demo.config.ts'), ['alpha-1', 'beta-2', 'gamma-3']);

  assert.throws(
    () =>
      parsePlaywrightConfigProjects(
        `export default defineConfig({ projects: [{ name: 'dup' }, { name: 'dup' }] });`,
        'dup.config.ts'
      ),
    /Duplicate project name/
  );
  assert.throws(
    () =>
      parsePlaywrightConfigProjects(
        `const n = 'x'; export default defineConfig({ projects: [{ name: n }] });`,
        'dyn.config.ts'
      ),
    /static string literal/
  );
});

test('verifyE2ePlanStatic passes valid matrix and rejects all coverage/uniqueness gaps', () => {
  const pkgJson = makeSamplePkgJson();
  const validCi = makeSampleCiYaml();
  const valid = verifyE2ePlanStatic({
    ciYaml: validCi,
    pkgJson,
    configProjectsBySuite: SAMPLE_CONFIG_PROJECTS,
  });
  assert.equal(valid.ok, true, valid.errors.join('; '));
  assert.equal(valid.summary.remoteHelperShard, 't10-t11');
  assert.equal(valid.summary.t17EvidenceShard, 't17');

  // Unassigned future t09 project
  const futureProjects = {
    ...SAMPLE_CONFIG_PROJECTS,
    t09: [...SAMPLE_CONFIG_PROJECTS.t09, 'arabic-zoom-200'],
  };
  const unassigned = verifyE2ePlanStatic({
    ciYaml: validCi,
    pkgJson,
    configProjectsBySuite: futureProjects,
  });
  assert.equal(unassigned.ok, false);
  assert.match(unassigned.errors.join('\n'), /Unassigned t09 project "arabic-zoom-200"/);

  // Duplicate t09 project across shards
  const dupT09 = verifyE2ePlanStatic({
    ciYaml: makeSampleCiYaml({
      shards: [
        { shard: 't03-t05', suites: 't03 t04 t05' },
        { shard: 't06-t08', suites: 't06 t07 t08' },
        { shard: 't09-a', suites: 't09', t09_projects: 'desktop-1440 tablet-768' },
        { shard: 't09-b', suites: 't09', t09_projects: 'tablet-768 mobile-390 cairo-profile newyork-profile' },
        { shard: 't10-t11', suites: 't10 t11', run_remote_helper: true },
        { shard: 't17', suites: 't17', upload_t17_evidence: true },
      ],
    }),
    pkgJson,
    configProjectsBySuite: SAMPLE_CONFIG_PROJECTS,
  });
  assert.equal(dupT09.ok, false);
  assert.match(dupT09.errors.join('\n'), /Duplicate t09 project "tablet-768"/);

  // Missing package.json suite
  const missingSuite = verifyE2ePlanStatic({
    ciYaml: makeSampleCiYaml({
      shards: [
        { shard: 't03-t05', suites: 't03 t04' },
        { shard: 't06-t08', suites: 't06 t07 t08' },
        { shard: 't09-a', suites: 't09', t09_projects: 'desktop-1440' },
        { shard: 't09-b', suites: 't09', t09_projects: 'tablet-768 mobile-390 cairo-profile newyork-profile' },
        { shard: 't10-t11', suites: 't10 t11', run_remote_helper: true },
        { shard: 't17', suites: 't17', upload_t17_evidence: true },
      ],
    }),
    pkgJson,
    configProjectsBySuite: SAMPLE_CONFIG_PROJECTS,
  });
  assert.equal(missingSuite.ok, false);
  assert.match(missingSuite.errors.join('\n'), /Suite "t05" from package\.json is not assigned/);

  // Duplicate run_remote_helper
  const dupRemote = verifyE2ePlanStatic({
    ciYaml: makeSampleCiYaml({
      shards: [
        { shard: 't03-t05', suites: 't03 t04 t05' },
        { shard: 't06-t08', suites: 't06 t07 t08' },
        { shard: 't09-a', suites: 't09', t09_projects: 'desktop-1440' },
        { shard: 't09-b', suites: 't09', t09_projects: 'tablet-768 mobile-390 cairo-profile newyork-profile' },
        { shard: 't10-t11', suites: 't10 t11', run_remote_helper: true },
        { shard: 't17', suites: 't17', run_remote_helper: true, upload_t17_evidence: true },
      ],
    }),
    pkgJson,
    configProjectsBySuite: SAMPLE_CONFIG_PROJECTS,
  });
  assert.equal(dupRemote.ok, false);
  assert.match(dupRemote.errors.join('\n'), /run_remote_helper must be true on exactly one shard/);
  assert.match(dupRemote.errors.join('\n'), /does not include suite "t11"/);

  // Missing run_remote_helper and upload_t17_evidence
  const missingFlags = verifyE2ePlanStatic({
    ciYaml: makeSampleCiYaml({
      shards: [
        { shard: 't03-t05', suites: 't03 t04 t05' },
        { shard: 't06-t08', suites: 't06 t07 t08' },
        { shard: 't09-a', suites: 't09', t09_projects: 'desktop-1440' },
        { shard: 't09-b', suites: 't09', t09_projects: 'tablet-768 mobile-390 cairo-profile newyork-profile' },
        { shard: 't10-t11', suites: 't10 t11' },
        { shard: 't17', suites: 't17' },
      ],
    }),
    pkgJson,
    configProjectsBySuite: SAMPLE_CONFIG_PROJECTS,
  });
  assert.equal(missingFlags.ok, false);
  assert.match(missingFlags.errors.join('\n'), /run_remote_helper must be true on exactly one shard, found 0/);
  assert.match(missingFlags.errors.join('\n'), /upload_t17_evidence must be true on exactly one shard, found 0/);

  // run_remote_helper without t11
  const remoteWithoutT11 = verifyE2ePlanStatic({
    ciYaml: makeSampleCiYaml({
      shards: [
        { shard: 't03-t05', suites: 't03 t04 t05', run_remote_helper: true },
        { shard: 't06-t08', suites: 't06 t07 t08' },
        { shard: 't09-a', suites: 't09', t09_projects: 'desktop-1440' },
        { shard: 't09-b', suites: 't09', t09_projects: 'tablet-768 mobile-390 cairo-profile newyork-profile' },
        { shard: 't10-t11', suites: 't10 t11' },
        { shard: 't17', suites: 't17', upload_t17_evidence: true },
      ],
    }),
    pkgJson,
    configProjectsBySuite: SAMPLE_CONFIG_PROJECTS,
  });
  assert.equal(remoteWithoutT11.ok, false);
  assert.match(remoteWithoutT11.errors.join('\n'), /run_remote_helper=true but does not include suite "t11"/);

  // Duplicate upload_t17_evidence
  const dupT17 = verifyE2ePlanStatic({
    ciYaml: makeSampleCiYaml({
      shards: [
        { shard: 't03-t05', suites: 't03 t04 t05', upload_t17_evidence: true },
        { shard: 't06-t08', suites: 't06 t07 t08' },
        { shard: 't09-a', suites: 't09', t09_projects: 'desktop-1440' },
        { shard: 't09-b', suites: 't09', t09_projects: 'tablet-768 mobile-390 cairo-profile newyork-profile' },
        { shard: 't10-t11', suites: 't10 t11', run_remote_helper: true },
        { shard: 't17', suites: 't17', upload_t17_evidence: true },
      ],
    }),
    pkgJson,
    configProjectsBySuite: SAMPLE_CONFIG_PROJECTS,
  });
  assert.equal(dupT17.ok, false);
  assert.match(dupT17.errors.join('\n'), /upload_t17_evidence must be true on exactly one shard/);

  // Invalid boolean string rejected
  const badBool = verifyE2ePlanStatic({
    ciYaml: makeSampleCiYaml({
      shards: [
        { shard: 't10-t11', suites: 't10 t11', run_remote_helper: 'yes' },
      ],
    }),
    pkgJson,
    configProjectsBySuite: SAMPLE_CONFIG_PROJECTS,
  });
  assert.equal(badBool.ok, false);
  assert.match(badBool.errors.join('\n'), /Invalid boolean value/);
});

// ---------------------------------------------------------------------------
// 3. Canonical test ID set equality & runtime execution verifier tests
// ---------------------------------------------------------------------------

test('compareCanonicalIdSets enforces exact equality, uniqueness, and mode isolation', () => {
  const idA = formatCanonicalTestId({
    mode: 'default',
    suite: 't09',
    projectName: 'desktop-1440',
    relFile: 'tests/e2e/t09-deadlines.spec.ts',
    titlePath: ['Agenda', 'renders'],
  });
  const idB = formatCanonicalTestId({
    mode: 'remote_windows_helper',
    suite: 't11',
    projectName: 'desktop-1440',
    relFile: 'tests/e2e/t11-remote-helper.spec.ts',
    titlePath: ['Remote', 'pairs'],
  });

  assert.equal(compareCanonicalIdSets({ baselineEntries: [idA, idB], partitionedEntries: [idB, idA] }).ok, true);
  assert.equal(compareCanonicalIdSets({ baselineEntries: [idA, idB], partitionedEntries: [idA] }).ok, false);
  assert.equal(compareCanonicalIdSets({ baselineEntries: [idA], partitionedEntries: [idA, idB] }).ok, false);
  assert.equal(compareCanonicalIdSets({ baselineEntries: [idA, idB], partitionedEntries: [idA, idA, idB] }).ok, false);
  assert.equal(
    compareCanonicalIdSets({
      baselineEntries: [idB],
      partitionedEntries: [idB.replace('remote_windows_helper::', 'default::')],
    }).ok,
    false
  );
  assert.equal(compareCanonicalIdSets({ baselineEntries: [], partitionedEntries: [] }).ok, false);
});

test('buildPlaywrightListEnv isolates modes cleanly without mutating baseEnv', () => {
  const base = {
    DATABASE_URL: 'postgresql://dev:dev@127.0.0.1:5432/lawoffice_dev',
    SCANNER_ADAPTER_MODE: 'remote_windows_helper',
    SCANNER_REMOTE_HELPER_ENABLED: 'true',
  };
  const defEnv = buildPlaywrightListEnv({ baseEnv: base, mode: 'default' });
  assert.equal(defEnv.SCANNER_ADAPTER_MODE, 'simulator');
  assert.equal(defEnv.SCANNER_REMOTE_HELPER_ENABLED, undefined);
  assert.equal(defEnv.DATABASE_URL, undefined);
  assert.match(defEnv.TEST_DATABASE_URL, /127\.0\.0\.1:5432\/lawoffice_list_only/);
  assert.equal(base.SCANNER_REMOTE_HELPER_ENABLED, 'true');

  const remEnv = buildPlaywrightListEnv({ baseEnv: { SCANNER_ADAPTER_MODE: 'simulator' }, mode: 'remote_windows_helper' });
  assert.equal(remEnv.SCANNER_ADAPTER_MODE, 'remote_windows_helper');
  assert.equal(remEnv.SCANNER_REMOTE_HELPER_ENABLED, 'true');
});

test('buildPlaywrightListEnv strips Playwright JSON output overrides without mutating baseEnv', () => {
  const base = {
    PLAYWRIGHT_JSON_OUTPUT_NAME: '/tmp/remote-helper.json',
    PLAYWRIGHT_JSON_OUTPUT_FILE: '/tmp/report.json',
    PLAYWRIGHT_JSON_OUTPUT_DIR: '/tmp/reports',
    UNRELATED_KEEP_ME: 'preserved',
  };
  for (const mode of ['default', 'remote_windows_helper']) {
    const childEnv = buildPlaywrightListEnv({ baseEnv: base, mode });
    assert.equal('PLAYWRIGHT_JSON_OUTPUT_NAME' in childEnv, false);
    assert.equal('PLAYWRIGHT_JSON_OUTPUT_FILE' in childEnv, false);
    assert.equal('PLAYWRIGHT_JSON_OUTPUT_DIR' in childEnv, false);
    assert.equal(childEnv.UNRELATED_KEEP_ME, 'preserved');
  }
  assert.equal(base.PLAYWRIGHT_JSON_OUTPUT_NAME, '/tmp/remote-helper.json');
  assert.equal(base.PLAYWRIGHT_JSON_OUTPUT_FILE, '/tmp/report.json');
  assert.equal(base.PLAYWRIGHT_JSON_OUTPUT_DIR, '/tmp/reports');
  assert.equal(base.UNRELATED_KEEP_ME, 'preserved');
});

test('verifyE2eExecutionReport allows ONLY t11-remote-helper.spec.ts skips in default t11 mode', () => {
  const root = path.join(os.tmpdir(), 'e2e-verify-repo');
  const rootDir = path.join(root, 'tests', 'e2e');

  const t11DefaultReport = makePwReport({
    rootDir,
    stats: { duration: 4200, expected: 1, unexpected: 0, flaky: 0, skipped: 4 },
    specs: [
      { file: 't11-documents.spec.ts', title: 'uploads pdf', projectName: 'desktop-1440', status: 'expected', duration: 2000 },
      { file: 't11-remote-helper.spec.ts', title: 'journey 1', projectName: 'desktop-1440', status: 'skipped', duration: 0 },
      { file: 't11-remote-helper.spec.ts', title: 'journey 2', projectName: 'desktop-1440', status: 'skipped', duration: 0 },
      { file: 't11-remote-helper.spec.ts', title: 'journey 3', projectName: 'tablet-768', status: 'skipped', duration: 0 },
      { file: 't11-remote-helper.spec.ts', title: 'journey 4', projectName: 'mobile-390', status: 'skipped', duration: 0 },
    ],
  });
  const expectedDefault = extractCanonicalEntriesFromPlaywrightReport({
    report: t11DefaultReport,
    suite: 't11',
    mode: 'default',
    repoRoot: root,
  });
  const defPass = verifyE2eExecutionReport({
    suite: 't11',
    mode: 'default',
    expectedIds: expectedDefault,
    report: t11DefaultReport,
    repoRoot: root,
    shardLabel: 't10-t11',
  });
  assert.equal(defPass.ok, true, defPass.errors.join('; '));
  assert.equal(defPass.summary.passedTests, 1);
  assert.equal(defPass.summary.intentionalSkippedTests, 4);
  assert.equal(defPass.summary.unexplainedSkippedTests, 0);
  assert.equal(defPass.summary.failureCategory, 'none');

  // Unexplained skip in t11-documents.spec.ts must fail
  const badDocSkip = structuredClone(t11DefaultReport);
  badDocSkip.suites[0].specs[0].tests[0].status = 'skipped';
  badDocSkip.suites[0].specs[0].tests[0].results[0].status = 'skipped';
  badDocSkip.stats.skipped = 5;
  badDocSkip.stats.expected = 0;
  const docSkipRes = verifyE2eExecutionReport({
    suite: 't11',
    mode: 'default',
    expectedIds: expectedDefault,
    report: badDocSkip,
    repoRoot: root,
  });
  assert.equal(docSkipRes.ok, false);
  assert.equal(docSkipRes.summary.unexplainedSkippedTests, 1);
  assert.equal(docSkipRes.summary.failureCategory, 'unexplained_skips');

  // Tampered stats.skipped > per-test skips must fail
  const tamperedStats = structuredClone(t11DefaultReport);
  tamperedStats.stats.skipped = 5;
  const tamperedRes = verifyE2eExecutionReport({
    suite: 't11',
    mode: 'default',
    expectedIds: expectedDefault,
    report: tamperedStats,
    repoRoot: root,
  });
  assert.equal(tamperedRes.ok, false);
  assert.equal(tamperedRes.summary.failureCategory, 'unexplained_skips');

  // Missing executed test must fail
  const missingExec = structuredClone(t11DefaultReport);
  missingExec.suites = missingExec.suites.slice(1);
  const missingExecRes = verifyE2eExecutionReport({
    suite: 't11',
    mode: 'default',
    expectedIds: expectedDefault,
    report: missingExec,
    repoRoot: root,
  });
  assert.equal(missingExecRes.ok, false);
  assert.equal(missingExecRes.summary.failureCategory, 'missing_tests');

  // Flaky / retried test must fail
  const flakyReport = structuredClone(t11DefaultReport);
  flakyReport.suites[0].specs[0].tests[0].results.push({ status: 'passed', duration: 1500 });
  const flakyRes = verifyE2eExecutionReport({
    suite: 't11',
    mode: 'default',
    expectedIds: expectedDefault,
    report: flakyReport,
    repoRoot: root,
  });
  assert.equal(flakyRes.ok, false);
  assert.equal(flakyRes.summary.failureCategory, 'flaky_tests');

  // Runner error must fail
  const errReport = structuredClone(t11DefaultReport);
  errReport.errors = [{ message: 'globalSetup boom' }];
  const errRes = verifyE2eExecutionReport({
    suite: 't11',
    mode: 'default',
    expectedIds: expectedDefault,
    report: errReport,
    repoRoot: root,
  });
  assert.equal(errRes.ok, false);
  assert.equal(errRes.summary.failureCategory, 'runner_errors');
});

test('verifyE2eExecutionReport remote_windows_helper requires >=4 passed and zero skips/retries/failures', () => {
  const root = path.join(os.tmpdir(), 'e2e-remote-repo');
  const rootDir = path.join(root, 'tests', 'e2e');

  const fourPass = makePwReport({
    rootDir,
    stats: { duration: 9000, expected: 4, unexpected: 0, flaky: 0, skipped: 0 },
    specs: [
      { file: 't11-remote-helper.spec.ts', title: 'pairs and scans', projectName: 'desktop-1440', duration: 4000 },
      { file: 't11-remote-helper.spec.ts', title: 'responsive', projectName: 'desktop-1440', duration: 2000 },
      { file: 't11-remote-helper.spec.ts', title: 'responsive', projectName: 'tablet-768', duration: 1500 },
      { file: 't11-remote-helper.spec.ts', title: 'responsive', projectName: 'mobile-390', duration: 1500 },
    ],
  });
  const fourExpected = extractCanonicalEntriesFromPlaywrightReport({
    report: fourPass,
    suite: 't11',
    mode: 'remote_windows_helper',
    repoRoot: root,
  });
  const okRes = verifyE2eExecutionReport({
    suite: 't11',
    mode: 'remote_windows_helper',
    expectedIds: fourExpected,
    report: fourPass,
    repoRoot: root,
  });
  assert.equal(okRes.ok, true, okRes.errors.join('; '));
  assert.equal(okRes.summary.passedTests, 4);
  assert.equal(okRes.summary.intentionalSkippedTests, 0);

  // Fewer than 4 passes fails
  const threePass = makePwReport({
    rootDir,
    stats: { duration: 6000, expected: 3, unexpected: 0, flaky: 0, skipped: 0 },
    specs: fourPass.suites.slice(0, 3).map((s) => ({
      file: s.file,
      title: s.specs[0].title,
      projectName: s.specs[0].tests[0].projectName,
      duration: 2000,
    })),
  });
  const threeExpected = extractCanonicalEntriesFromPlaywrightReport({
    report: threePass,
    suite: 't11',
    mode: 'remote_windows_helper',
    repoRoot: root,
  });
  const underMin = verifyE2eExecutionReport({
    suite: 't11',
    mode: 'remote_windows_helper',
    expectedIds: threeExpected,
    report: threePass,
    repoRoot: root,
  });
  assert.equal(underMin.ok, false);
  assert.equal(underMin.summary.failureCategory, 'remote_helper_threshold');

  // Any skip in remote mode fails (no intentional skip allowlist in remote mode)
  const oneSkip = structuredClone(fourPass);
  oneSkip.suites[3].specs[0].tests[0].status = 'skipped';
  oneSkip.suites[3].specs[0].tests[0].results[0].status = 'skipped';
  oneSkip.stats.expected = 3;
  oneSkip.stats.skipped = 1;
  const skipInRemote = verifyE2eExecutionReport({
    suite: 't11',
    mode: 'remote_windows_helper',
    expectedIds: fourExpected,
    report: oneSkip,
    repoRoot: root,
  });
  assert.equal(skipInRemote.ok, false);
  assert.equal(skipInRemote.summary.unexplainedSkippedTests, 1);
  assert.equal(skipInRemote.summary.intentionalSkippedTests, 0);

  // Flaky in remote mode fails
  const flakyRemote = structuredClone(fourPass);
  flakyRemote.suites[0].specs[0].tests[0].status = 'flaky';
  flakyRemote.stats.flaky = 1;
  const flakyRemoteRes = verifyE2eExecutionReport({
    suite: 't11',
    mode: 'remote_windows_helper',
    expectedIds: fourExpected,
    report: flakyRemote,
    repoRoot: root,
  });
  assert.equal(flakyRemoteRes.ok, false);
  assert.equal(flakyRemoteRes.summary.failureCategory, 'flaky_tests');
});

test('CLI verify-e2e-run works end-to-end with a mock Playwright CLI and writes summary JSON', () => {
  const tempDir = makeTempDir('ci-plan-e2e-cli-');
  try {
    const rootDir = path.join(tempDir, 'tests', 'e2e');
    fs.mkdirSync(rootDir, { recursive: true });
    const mockCli = path.join(tempDir, 'mock-pw.mjs');
    const remoteReport = makePwReport({
      rootDir,
      stats: { duration: 4000, expected: 4, unexpected: 0, flaky: 0, skipped: 0 },
      specs: [
        { file: 't11-remote-helper.spec.ts', title: 'pairs', projectName: 'desktop-1440', duration: 1000 },
        { file: 't11-remote-helper.spec.ts', title: 'responsive', projectName: 'desktop-1440', duration: 1000 },
        { file: 't11-remote-helper.spec.ts', title: 'responsive', projectName: 'tablet-768', duration: 1000 },
        { file: 't11-remote-helper.spec.ts', title: 'responsive', projectName: 'mobile-390', duration: 1000 },
      ],
    });
    fs.writeFileSync(
      mockCli,
      `const args = process.argv.slice(2);\n` +
        `if (!args.includes('t11-remote-helper.spec.ts')) { process.stderr.write('missing filter'); process.exit(2); }\n` +
        `if (process.env.SCANNER_ADAPTER_MODE !== 'remote_windows_helper' || process.env.SCANNER_REMOTE_HELPER_ENABLED !== 'true') { process.stderr.write('bad env'); process.exit(3); }\n` +
        `process.stdout.write(${JSON.stringify(JSON.stringify(remoteReport))});\n`
    );

    const reportPath = path.join(tempDir, 'pw.json');
    const summaryPath = path.join(tempDir, 'summary.json');
    fs.writeFileSync(reportPath, JSON.stringify(remoteReport));

    const proc = runCli([
      'verify-e2e-run',
      '--suite=t11',
      '--mode=remote_windows_helper',
      `--repo-root=${tempDir}`,
      '--config=playwright.t11.config.ts',
      `--playwright-cli=${mockCli}`,
      `--report=${reportPath}`,
      `--summary-out=${summaryPath}`,
      '--shard-label=t10-t11-remote',
      '--attempt=1',
    ]);
    assert.equal(proc.status, 0, proc.stderr);
    const written = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
    assert.equal(written.kind, 'e2e');
    assert.equal(written.shard, 't10-t11-remote');
    assert.equal(written.passedTests, 4);
    assert.equal(written.unexplainedSkippedTests, 0);
    assert.equal(written.failureCategory, 'none');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});
