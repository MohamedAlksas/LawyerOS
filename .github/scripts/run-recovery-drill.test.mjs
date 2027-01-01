import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  PINNED_POSTGRES_IMAGE,
  PINNED_RESTIC_IMAGE,
  computeBuildArtifactDigest,
} from '../../ops/scripts/backup-lib.mjs';
import {
  RPO_TARGET_SECONDS,
  RTO_TARGET_SECONDS,
  assertNoSensitiveOutput,
  assertNoUnsafeTargetEnv,
  cleanupNewScopedContainers,
  parseWrapperCliArgs,
  runRecoveryDrill,
  sanitizeDrillEnvironment,
  snapshotDockerContainerIds,
  validateT19Report,
  validateT20Report,
  verifyBuildArtifactIdentity,
  verifyRecoveryDependencies,
} from './run-recovery-drill.mjs';

const SCRIPT_PATH = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'run-recovery-drill.mjs');
const FAKE_HEAD_SHA = '1111111111111111111111111111111111111111';
const FAKE_BASE_SHA = '2222222222222222222222222222222222222222';
const FAKE_MERGE_SHA = '3333333333333333333333333333333333333333';
const FAKE_OTHER_SHA = '4444444444444444444444444444444444444444';
const GEN1_ID = 'gen-20261224T010000Z-aaaa1111';
const GEN2_ID = 'gen-20261224T020000Z-bbbb2222';
const GEN3_ID = 'gen-20261224T030000Z-cccc3333';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diwan-drill-test-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function withTempDirAsync(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'diwan-drill-test-'));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function createFakeBuildApp(appDir, gitRevision = FAKE_HEAD_SHA) {
  fs.mkdirSync(path.join(appDir, '.next', 'server'), { recursive: true });
  fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify({ name: 'synthetic-app', version: '1.0.0' }), 'utf8');
  fs.writeFileSync(path.join(appDir, '.next', 'BUILD_ID'), 'build-synth-0001\n', 'utf8');
  fs.writeFileSync(path.join(appDir, '.next', 'server', 'server-reference-manifest.json'), '{"node":{}}\n', 'utf8');
  const digest = computeBuildArtifactDigest(appDir);
  const identity = {
    schemaVersion: 1,
    appReleaseVersion: '1.0.0-synth',
    gitRevision,
    nextBuildId: digest.nextBuildId,
    buildArtifactSha256: digest.buildArtifactSha256,
    hashedFiles: digest.hashedFiles,
    builtAtUtc: '2026-12-24T00:00:00.000Z',
  };
  fs.writeFileSync(path.join(appDir, '.next', 'release-identity.json'), JSON.stringify(identity, null, 2), 'utf8');
  return identity;
}

function makeGitStub({ head = FAKE_HEAD_SHA, parents = FAKE_BASE_SHA } = {}) {
  return (args) => {
    if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
      return { status: 0, stdout: `${head}\n`, stderr: '' };
    }
    if (args[0] === 'show' && args[1] === '-s' && args[2] === '--format=%P') {
      return { status: 0, stdout: `${parents}\n`, stderr: '' };
    }
    return { status: 1, stdout: '', stderr: 'unexpected git command' };
  };
}

function makeDockerStub({ infoStatus = 0, inspectStatus = 0, psBefore = '', psAfter = '' } = {}) {
  let psCalls = 0;
  const removed = [];
  const fn = (args) => {
    if (args[0] === 'info') return { status: infoStatus, stdout: '', stderr: '' };
    if (args[0] === 'image' && args[1] === 'inspect') return { status: inspectStatus, stdout: '[]', stderr: '' };
    if (args[0] === 'ps') {
      psCalls += 1;
      return { status: 0, stdout: psCalls === 1 ? psBefore : psAfter, stderr: '' };
    }
    if (args[0] === 'rm') {
      removed.push(args[args.length - 1]);
      return { status: 0, stdout: '', stderr: '' };
    }
    return { status: 1, stdout: '', stderr: 'unexpected docker command' };
  };
  return { fn, removed };
}

function makeValidT19Report(identity) {
  return {
    ok: true,
    drillIntegrityOk: true,
    firstMissingConfirmedAbsent: true,
    backupMarkerUnchangedAfterRestore: true,
    reportDelivery: { attempted: false },
    releaseIdentity: {
      appReleaseVersion: identity.appReleaseVersion,
      gitRevision: identity.gitRevision,
      nextBuildId: identity.nextBuildId,
      buildArtifactSha256: identity.buildArtifactSha256,
    },
    rpoGapSeconds: 12,
    rpoTargetSeconds: RPO_TARGET_SECONDS,
    rpoTargetMet: true,
    rtoDurationSeconds: 45,
    rtoTargetSeconds: RTO_TARGET_SECONDS,
    rtoTargetMet: true,
    scriptDurationSeconds: 18,
    restoreStage1: {
      status: 'STARTED',
      restoreModeEnforced: true,
      manifestFileCount: 2,
      verifiedFileCount: 2,
      identitiesVerifiedCount: 2,
      revokedSessionsCount: 1,
    },
    restoreCertified: {
      ok: true,
      status: 'VERIFIED',
      legacyReleaseMetadataWaived: false,
      appReleaseVersion: identity.appReleaseVersion,
      gitRevision: identity.gitRevision,
      nextBuildId: identity.nextBuildId,
      buildArtifactSha256: identity.buildArtifactSha256,
      appLoginVerified: true,
      recoveryCodeVerified: true,
      oldSessionRejectedVerified: true,
      pdfAndFinanceVerified: true,
      jobsBlockedVerified: true,
      rpoGapSeconds: 12,
      rpoTargetSeconds: RPO_TARGET_SECONDS,
      rpoTargetMet: true,
      rtoDurationSeconds: 45,
      rtoTargetSeconds: RTO_TARGET_SECONDS,
      rtoTargetMet: true,
      scriptDurationSeconds: 18,
    },
  };
}

function makeOldVerify() {
  return {
    hearingsVerified: 1,
    documentsVerified: 1,
    identitiesDecrypted: 2,
    oldSessionsRemaining: 0,
    totalsPiastres: {
      feeCharge: '1500000',
      feePayment: '500000',
      reimbursableExpense: '120000',
      advanceReceipt: '300000',
    },
  };
}

function makeLatestVerify() {
  return {
    hearingsVerified: 2,
    documentsVerified: 2,
    identitiesDecrypted: 2,
    oldSessionsRemaining: 0,
    totalsPiastres: {
      feeCharge: '1500000',
      feePayment: '750000',
      reimbursableExpense: '120000',
      advanceReceipt: '300000',
    },
  };
}

function makeValidT20Report() {
  return {
    ok: true,
    rpoSeconds: 15,
    rtoSeconds: 60,
    rpoTargetMet: true,
    rtoTargetMet: true,
    stage2AppVerify: {
      executed: true,
      ok: true,
      certifiedStatus: 'VERIFIED',
      preBackupSessionRejected: { status: 401 },
      workerBlockedVerified: {
        reminderClaimed: 0,
        reminderDelivered: 0,
        exportClaimed: 0,
        cleanupDeleted: 0,
        backupBlockedRestoreMode: true,
        retentionBlockedRestoreMode: true,
      },
      rpoGapSeconds: 15,
      rtoDurationSeconds: 58,
    },
    generations: {
      gen1: { id: GEN1_ID, homeRelayWritesDuringWorker: 0 },
      gen2: { id: GEN2_ID, lanSkipped: 5, ociHeadVerified: 4, ociSkippedImmutable: 0, driveSkipped: 4 },
      gen3: { id: GEN3_ID, ociSkippedImmutable: 3, driveSkipped: 3, maxSubrequestsPerTick: 32 },
    },
    faults: {
      competingLeaseBlocked: true,
      offlineCatchupRecovered: true,
      budgetBlockedOci: true,
      quotaFaultStatus: 'QUOTA_EXCEEDED',
      authFaultStatus: 'AUTH_REVOKED',
      driveFilesPreservedAfterFaults: true,
    },
    independentRestores: {
      sourceRepoDeletedBeforeRestore: true,
      ociBucketWipedBeforeDriveRestore: true,
      ociClosedBeforeDriveRestore: true,
      driveAdapterType: 'http_production_adapter',
      windowsLanGen1: makeOldVerify(),
      googleDriveGen1: makeOldVerify(),
      windowsLanGen3: makeLatestVerify(),
      ociGen3: makeLatestVerify(),
      googleDriveGen3: makeLatestVerify(),
    },
    scheduledRunGen2: {
      ok: true,
      cairoScheduleSlot: '2026-12-24#local_6h#slot-01',
      previousGenerationId: GEN1_ID,
      verifiedReadData: true,
    },
    workerReplay: {
      status: 'COMPLETE',
      replayNoop: true,
      driveCreateRequests: 0,
      driveBytesUploaded: 0,
      filesAdded: 0,
    },
    workerOverlap: { blockedCount: 1 },
    driveDriftRepair: { repairedObjects: 1, matchesBeforeCount: true },
    ociWriterNoObjectRead: true,
    disabledOciPreflightRequests: 0,
    securityChecks: {
      driveSecretLeakViolations: 0,
      telegramAlertsCaptured: 2,
      telegramLeaksChecked: true,
      inboundPortsOpened: 0,
    },
  };
}

function getErrorCode(err) {
  return err?.errorCode ?? String(err?.message ?? '').split(':')[0];
}

test('positive T19 run produces allowlisted summary, scrubs env, and cleans scoped containers', async () => {
  await withTempDirAsync(async (root) => {
    const appDir = path.join(root, 'app');
    const summaryPath = path.join(root, 'summary.json');
    const identity = createFakeBuildApp(appDir, FAKE_HEAD_SHA);
    const fakeEnv = {
      GITHUB_ACTIONS: 'true',
      DIWAN_CI_POSTGRES_SOURCE: 'ghcr',
      GITHUB_RUN_ATTEMPT: '2',
      EXPECTED_EVENT_SHA: FAKE_HEAD_SHA,
      GITHUB_EVENT_NAME: 'pull_request',
      PR_HEAD_SHA: FAKE_HEAD_SHA,
      DATABASE_URL: 'postgresql://user:supersecret@localhost:5432/db',
      TEST_DATABASE_URL: 'postgresql://user:supersecret@localhost:5432/testdb',
      OPS_DRILL_REPORT_URL: 'https://evil.example',
      OPS_DRILL_REPORT_TOKEN: 'tok_secret_12345678901234567890123456',
      AWS_SECRET_ACCESS_KEY: 'aws_secret_xyz',
      OCI_SECRET_KEY: 'oci_secret_xyz',
      GOOGLE_REFRESH_TOKEN: 'google_secret_xyz',
      TELEGRAM_BOT_TOKEN: '123456:telegram_secret',
    };
    let observedCall = null;
    const docker = makeDockerStub({
      psBefore: 'aaa111\tpreexisting-app\n',
      psAfter: 'aaa111\tpreexisting-app\nbbb222\tt19-drill-99-src\nccc333\tunrelated-container\n',
    });

    const result = await runRecoveryDrill({
      drill: 't19',
      appDir,
      summaryOut: summaryPath,
      workRoot: path.join(root, 'work'),
      env: fakeEnv,
      gitExecFn: makeGitStub({ head: FAKE_HEAD_SHA, parents: FAKE_BASE_SHA }),
      dockerExecFn: docker.fn,
      hasHostResticFn: () => true,
      pinnedPostgresImage: PINNED_POSTGRES_IMAGE,
      pinnedResticImage: PINNED_RESTIC_IMAGE,
      drillFn: async (opts) => {
        observedCall = opts;
        assert.equal(fakeEnv.DATABASE_URL, undefined);
        assert.equal(fakeEnv.TEST_DATABASE_URL, undefined);
        assert.equal(fakeEnv.OPS_DRILL_REPORT_URL, undefined);
        assert.equal(fakeEnv.OPS_DRILL_REPORT_TOKEN, undefined);
        assert.equal(fakeEnv.AWS_SECRET_ACCESS_KEY, undefined);
        assert.equal(fakeEnv.OCI_SECRET_KEY, undefined);
        assert.equal(fakeEnv.GOOGLE_REFRESH_TOKEN, undefined);
        assert.equal(fakeEnv.TELEGRAM_BOT_TOKEN, undefined);
        assert.equal(fakeEnv.GITHUB_ACTIONS, 'true');
        assert.equal(fakeEnv.DIWAN_CI_POSTGRES_SOURCE, 'ghcr');
        return makeValidT19Report(identity);
      },
    });

    assert.equal(result.ok, true);
    assert.equal(result.exitCode, 0);
    assert.deepEqual(observedCall, {
      appDir: path.resolve(appDir),
      reportUrl: null,
      reportToken: undefined,
      suppressStdout: true,
    });
    assert.deepEqual(docker.removed, ['bbb222']);
    assert.equal(result.summary.cleanupRemovedContainers, 1);
    assert.equal(result.summary.scrubbedEnvCount, 8);
    assert.equal(result.summary.postgresImageSource, 'ghcr');
    assert.equal(result.summary.resticSource, 'host');
    assert.equal(result.summary.attempt, 2);
    assert.equal(result.summary.testedCheckoutSha, FAKE_HEAD_SHA);
    assert.equal(result.summary.prHeadSha, FAKE_HEAD_SHA);
    assert.equal(result.summary.nextBuildId, identity.nextBuildId);
    assert.equal(result.summary.buildArtifactSha256, identity.buildArtifactSha256);
    assert.equal(result.summary.measurementScope, 'SYNTHETIC_GITHUB_RUNNER_ONLY');
    assert.equal(fakeEnv.DATABASE_URL, 'postgresql://user:supersecret@localhost:5432/db');
    assert.equal(assertNoSensitiveOutput(result.summaryJson), true);
    assert.equal(fs.readFileSync(summaryPath, 'utf8').trim(), result.summaryJson);
  });
});

test('positive T20 run forces withAppVerify=true, adminDatabaseUrl=null, and requires structured object proofs', async () => {
  await withTempDirAsync(async (root) => {
    const appDir = path.join(root, 'app');
    createFakeBuildApp(appDir, FAKE_MERGE_SHA);
    const fakeEnv = {
      GITHUB_ACTIONS: 'true',
      DIWAN_CI_POSTGRES_SOURCE: 'ecr',
      EXPECTED_EVENT_SHA: FAKE_MERGE_SHA,
      GITHUB_EVENT_NAME: 'pull_request',
      PR_HEAD_SHA: FAKE_HEAD_SHA,
      TEST_DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
    };
    let observedOpts = null;
    const result = await runRecoveryDrill({
      drill: 't20',
      appDir,
      workRoot: path.join(root, 'work'),
      env: fakeEnv,
      gitExecFn: makeGitStub({ head: FAKE_MERGE_SHA, parents: `${FAKE_BASE_SHA} ${FAKE_HEAD_SHA}` }),
      dockerExecFn: makeDockerStub().fn,
      hasHostResticFn: () => false,
      drillFn: async (opts) => {
        observedOpts = opts;
        return makeValidT20Report();
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.exitCode, 0);
    assert.deepEqual(observedOpts, {
      appDir: path.resolve(appDir),
      adminDatabaseUrl: null,
      withAppVerify: true,
    });
    assert.equal(result.summary.testedCheckoutSha, FAKE_MERGE_SHA);
    assert.equal(result.summary.prHeadSha, FAKE_HEAD_SHA);
    assert.equal(result.summary.resticSource, 'pinned_image');
    assert.equal(result.summary.postgresImageSource, 'ecr');
    assert.equal(result.summary.counts.generationsVerified, 3);
    assert.equal(result.summary.counts.independentRestoreTargetsVerified, 5);
    assert.equal(assertNoSensitiveOutput(result.summaryJson), true);
  });
});

test('build identity failures reject missing, empty, stale, tampered, and mismatched SHAs', () => {
  withTempDir((root) => {
    const missingDir = path.join(root, 'missing');
    fs.mkdirSync(missingDir);
    assert.throws(() => verifyBuildArtifactIdentity(missingDir, { gitExecFn: makeGitStub() }), (err) => {
      assert.equal(getErrorCode(err), 'MISSING_NEXT_BUILD');
      return true;
    });

    const emptyBuildDir = path.join(root, 'empty-build');
    createFakeBuildApp(emptyBuildDir);
    fs.writeFileSync(path.join(emptyBuildDir, '.next', 'BUILD_ID'), '', 'utf8');
    assert.throws(() => verifyBuildArtifactIdentity(emptyBuildDir, { gitExecFn: makeGitStub() }), (err) => {
      assert.equal(getErrorCode(err), 'MISSING_NEXT_BUILD');
      return true;
    });

    const missingManifestDir = path.join(root, 'missing-manifest');
    createFakeBuildApp(missingManifestDir);
    fs.unlinkSync(path.join(missingManifestDir, '.next', 'server', 'server-reference-manifest.json'));
    assert.throws(() => verifyBuildArtifactIdentity(missingManifestDir, { gitExecFn: makeGitStub() }), (err) => {
      assert.equal(getErrorCode(err), 'MISSING_NEXT_BUILD');
      return true;
    });

    const missingIdentityDir = path.join(root, 'missing-identity');
    createFakeBuildApp(missingIdentityDir);
    fs.unlinkSync(path.join(missingIdentityDir, '.next', 'release-identity.json'));
    assert.throws(() => verifyBuildArtifactIdentity(missingIdentityDir, { gitExecFn: makeGitStub() }), (err) => {
      assert.equal(getErrorCode(err), 'MISSING_NEXT_BUILD');
      return true;
    });

    const tamperedDir = path.join(root, 'tampered');
    createFakeBuildApp(tamperedDir);
    fs.writeFileSync(path.join(tamperedDir, '.next', 'server', 'server-reference-manifest.json'), '{"node":{"tampered":true}}\n', 'utf8');
    assert.throws(() => verifyBuildArtifactIdentity(tamperedDir, { gitExecFn: makeGitStub() }), (err) => {
      assert.equal(getErrorCode(err), 'STALE_BUILD_ARTIFACT');
      return true;
    });

    const badJsonDir = path.join(root, 'bad-json');
    createFakeBuildApp(badJsonDir);
    fs.writeFileSync(path.join(badJsonDir, '.next', 'release-identity.json'), '{not-json', 'utf8');
    assert.throws(() => verifyBuildArtifactIdentity(badJsonDir, { gitExecFn: makeGitStub() }), (err) => {
      assert.equal(getErrorCode(err), 'INVALID_RELEASE_IDENTITY');
      return true;
    });

    const shaMismatchDir = path.join(root, 'sha-mismatch');
    createFakeBuildApp(shaMismatchDir, FAKE_OTHER_SHA);
    assert.throws(() => verifyBuildArtifactIdentity(shaMismatchDir, { gitExecFn: makeGitStub({ head: FAKE_HEAD_SHA }) }), (err) => {
      assert.equal(getErrorCode(err), 'BUILD_SHA_MISMATCH');
      return true;
    });

    const eventMismatchDir = path.join(root, 'event-mismatch');
    createFakeBuildApp(eventMismatchDir, FAKE_HEAD_SHA);
    assert.throws(
      () => verifyBuildArtifactIdentity(eventMismatchDir, {
        gitExecFn: makeGitStub({ head: FAKE_HEAD_SHA }),
        expectedEventSha: FAKE_OTHER_SHA,
      }),
      (err) => {
        assert.equal(getErrorCode(err), 'BUILD_EVENT_SHA_MISMATCH');
        return true;
      }
    );

    assert.throws(
      () => verifyBuildArtifactIdentity(eventMismatchDir, {
        gitExecFn: makeGitStub({ head: FAKE_MERGE_SHA, parents: `${FAKE_BASE_SHA} ${FAKE_OTHER_SHA}` }),
        readBuildIdentityFn: () => ({
          appReleaseVersion: '1.0.0-synth',
          gitRevision: FAKE_MERGE_SHA,
          nextBuildId: 'build-synth-0001',
          buildArtifactSha256: 'a'.repeat(64),
        }),
        expectedEventSha: FAKE_MERGE_SHA,
        eventName: 'pull_request',
        prHeadSha: FAKE_HEAD_SHA,
      }),
      (err) => {
        assert.equal(getErrorCode(err), 'PR_HEAD_MISMATCH');
        return true;
      }
    );

    assert.throws(
      () => verifyBuildArtifactIdentity(eventMismatchDir, {
        gitExecFn: makeGitStub({ head: FAKE_HEAD_SHA, parents: FAKE_BASE_SHA }),
        expectedEventSha: FAKE_HEAD_SHA,
        eventName: 'pull_request',
        prHeadSha: FAKE_OTHER_SHA,
      }),
      (err) => {
        assert.equal(getErrorCode(err), 'PR_HEAD_MISMATCH');
        return true;
      }
    );
  });
});

test('build identity rejects symlinked .next/BUILD_ID', (t) => {
  withTempDir((root) => {
    const symDir = path.join(root, 'sym');
    createFakeBuildApp(symDir);
    const buildIdPath = path.join(symDir, '.next', 'BUILD_ID');
    const targetFile = path.join(root, 'real-build-id');
    fs.writeFileSync(targetFile, 'build-synth-0001\n', 'utf8');
    fs.unlinkSync(buildIdPath);
    try {
      fs.symlinkSync(targetFile, buildIdPath, 'file');
    } catch (err) {
      if (err && (err.code === 'EPERM' || err.code === 'EACCES')) {
        t.skip('OS disallows unprivileged symlink creation');
        return;
      }
      throw err;
    }
    assert.throws(() => verifyBuildArtifactIdentity(symDir, { gitExecFn: makeGitStub() }), (err) => {
      assert.equal(getErrorCode(err), 'MISSING_NEXT_BUILD');
      return true;
    });
  });
});

test('runRecoveryDrill fails closed when EXPECTED_EVENT_SHA or PR_HEAD_SHA in env mismatches checkout', async () => {
  await withTempDirAsync(async (root) => {
    const appDir = path.join(root, 'app');
    createFakeBuildApp(appDir, FAKE_HEAD_SHA);
    const res = await runRecoveryDrill({
      drill: 't19',
      appDir,
      workRoot: path.join(root, 'work'),
      skipPreflight: true,
      env: { EXPECTED_EVENT_SHA: FAKE_OTHER_SHA },
      gitExecFn: makeGitStub({ head: FAKE_HEAD_SHA }),
      drillFn: async () => {
        throw new Error('SHOULD_NOT_RUN');
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.exitCode, 1);
    assert.equal(res.summary.errorCode, 'BUILD_EVENT_SHA_MISMATCH');
  });
});

test('T19 proof validator rejects missing or false certification and evidence fields', () => {
  const id = {
    appReleaseVersion: '1.0.0-synth',
    gitRevision: FAKE_HEAD_SHA,
    nextBuildId: 'build-synth-0001',
    buildArtifactSha256: 'b'.repeat(64),
  };
  assert.doesNotThrow(() => validateT19Report(makeValidT19Report(id), id));

  const mutations = [
    ['status STARTED', (r) => { r.restoreCertified.status = 'STARTED'; }],
    ['status FAILED', (r) => { r.restoreCertified.status = 'FAILED'; }],
    ['legacy waived', (r) => { r.restoreCertified.legacyReleaseMetadataWaived = true; }],
    ['firstMissing false', (r) => { r.firstMissingConfirmedAbsent = false; }],
    ['marker changed', (r) => { r.backupMarkerUnchangedAfterRestore = false; }],
    ['report attempted', (r) => { r.reportDelivery.attempted = true; }],
    ['appLogin false', (r) => { r.restoreCertified.appLoginVerified = false; }],
    ['recoveryCode false', (r) => { r.restoreCertified.recoveryCodeVerified = false; }],
    ['oldSessionRejected false', (r) => { r.restoreCertified.oldSessionRejectedVerified = false; }],
    ['pdfAndFinance false', (r) => { r.restoreCertified.pdfAndFinanceVerified = false; }],
    ['jobsBlocked false', (r) => { r.restoreCertified.jobsBlockedVerified = false; }],
    ['rpoTargetMet false', (r) => { r.rpoTargetMet = false; }],
    ['rtoTargetMet false', (r) => { r.restoreCertified.rtoTargetMet = false; }],
    ['rpo exceeds limit', (r) => { r.rpoGapSeconds = 86401; r.restoreCertified.rpoGapSeconds = 86401; }],
    ['rto exceeds limit', (r) => { r.rtoDurationSeconds = 14401; r.restoreCertified.rtoDurationSeconds = 14401; }],
    ['build sha mismatch', (r) => { r.restoreCertified.buildArtifactSha256 = 'c'.repeat(64); }],
    ['manifest count < 2', (r) => { r.restoreStage1.manifestFileCount = 1; r.restoreStage1.verifiedFileCount = 1; }],
    ['revoked sessions 0', (r) => { r.restoreStage1.revokedSessionsCount = 0; }],
  ];
  for (const [label, mutate] of mutations) {
    const report = makeValidT19Report(id);
    mutate(report);
    assert.throws(() => validateT19Report(report, id), (err) => {
      assert.equal(getErrorCode(err), 'INVALID_DRILL_PROOF', `expected INVALID_DRILL_PROOF for ${label}`);
      return true;
    });
  }
});

test('T20 proof validator rejects skipped stage2, bad status, missing restores, bad totals, and security failures', () => {
  const id = {
    appReleaseVersion: '1.0.0-synth',
    gitRevision: FAKE_HEAD_SHA,
    nextBuildId: 'build-synth-0001',
    buildArtifactSha256: 'd'.repeat(64),
  };
  assert.doesNotThrow(() => validateT20Report(makeValidT20Report(), id));

  const mutations = [
    ['stage2 not executed', (r) => { r.stage2AppVerify.executed = false; }],
    ['stage2 SKIPPED', (r) => { r.stage2AppVerify.executed = false; r.stage2AppVerify.reason = 'SKIPPED'; }],
    ['stage2 NEXT_BUILD_MISSING', (r) => { r.stage2AppVerify.executed = false; r.stage2AppVerify.reason = 'NEXT_BUILD_MISSING'; }],
    ['stage2 ok false', (r) => { r.stage2AppVerify.ok = false; }],
    ['stage2 certifiedStatus STARTED', (r) => { r.stage2AppVerify.certifiedStatus = 'STARTED'; }],
    ['preBackupSession 200', (r) => { r.stage2AppVerify.preBackupSessionRejected = { status: 200 }; }],
    ['preBackupSession bare true', (r) => { r.stage2AppVerify.preBackupSessionRejected = true; }],
    ['workerBlocked bare true', (r) => { r.stage2AppVerify.workerBlockedVerified = true; }],
    ['workerBlocked reminderClaimed 1', (r) => { r.stage2AppVerify.workerBlockedVerified.reminderClaimed = 1; }],
    ['workerBlocked backup not blocked', (r) => { r.stage2AppVerify.workerBlockedVerified.backupBlockedRestoreMode = false; }],
    ['rpoTargetMet false', (r) => { r.rpoTargetMet = false; }],
    ['rtoTargetMet false', (r) => { r.rtoTargetMet = false; }],
    ['missing googleDriveGen3', (r) => { delete r.independentRestores.googleDriveGen3; }],
    ['wrong piastres total', (r) => { r.independentRestores.googleDriveGen3.totalsPiastres.feePayment = '500000'; }],
    ['ociClosed false', (r) => { r.independentRestores.ociClosedBeforeDriveRestore = false; }],
    ['driveSecretLeakViolations 1', (r) => { r.securityChecks.driveSecretLeakViolations = 1; }],
    ['homeRelayWrites 1', (r) => { r.generations.gen1.homeRelayWritesDuringWorker = 1; }],
    ['duplicate generation IDs', (r) => { r.generations.gen2.id = r.generations.gen1.id; }],
    ['gen3 subrequests > 48', (r) => { r.generations.gen3.maxSubrequestsPerTick = 49; }],
    ['scheduledRunGen2 wrong prev', (r) => { r.scheduledRunGen2.previousGenerationId = GEN3_ID; }],
    ['workerReplay filesAdded 1', (r) => { r.workerReplay.filesAdded = 1; }],
    ['workerOverlap 0', (r) => { r.workerOverlap.blockedCount = 0; }],
    ['driveDriftRepair 0', (r) => { r.driveDriftRepair.repairedObjects = 0; }],
    ['ociWriterNoObjectRead false', (r) => { r.ociWriterNoObjectRead = false; }],
    ['disabledOciPreflightRequests 1', (r) => { r.disabledOciPreflightRequests = 1; }],
  ];
  for (const [label, mutate] of mutations) {
    const report = makeValidT20Report();
    mutate(report);
    assert.throws(() => validateT20Report(report, id), (err) => {
      assert.equal(getErrorCode(err), 'INVALID_DRILL_PROOF', `expected INVALID_DRILL_PROOF for ${label}`);
      return true;
    });
  }
});

test('thrown drill error containing fake credentials returns redacted stable error code without leaking secrets', async () => {
  await withTempDirAsync(async (root) => {
    const appDir = path.join(root, 'app');
    createFakeBuildApp(appDir, FAKE_HEAD_SHA);
    const fakeSecret = 'FAKESECRET_9876543210';
    const result = await runRecoveryDrill({
      drill: 't19',
      appDir,
      workRoot: path.join(root, 'work'),
      skipPreflight: true,
      env: { DATABASE_URL: `postgresql://u:${fakeSecret}@localhost:5432/db` },
      gitExecFn: makeGitStub({ head: FAKE_HEAD_SHA }),
      drillFn: async () => {
        throw new Error(`CONNECTION_FAILED: postgresql://u:${fakeSecret}@127.0.0.1:5432/db bearer ${fakeSecret}`);
      },
    });
    assert.equal(result.ok, false);
    assert.equal(result.exitCode, 1);
    assert.equal(result.summary.errorCode, 'CONNECTION_FAILED');
    assert.equal(result.summaryJson.includes(fakeSecret), false);
    assert.equal(assertNoSensitiveOutput(result.summaryJson), true);

    const weird = await runRecoveryDrill({
      drill: 't19',
      appDir,
      workRoot: path.join(root, 'work'),
      skipPreflight: true,
      env: {},
      gitExecFn: makeGitStub({ head: FAKE_HEAD_SHA }),
      drillFn: async () => {
        throw new Error(`postgresql://u:${fakeSecret}@127.0.0.1:5432/db exploded`);
      },
    });
    assert.equal(weird.ok, false);
    assert.equal(weird.summary.errorCode, 'DRILL_EXECUTION_FAILED');
    assert.equal(weird.summaryJson.includes(fakeSecret), false);
  });
});

test('CLI rejects unsafe target flags and unknown flags with non-zero exit and safe JSON', () => {
  const unsafeCases = [
    ['--drill=t19', '--report-url=https://evil.example'],
    ['--drill=t19', '--report-token=tok_secret_value'],
    ['--drill=t19', '--database-url=postgresql://u:p@host/db'],
    ['--drill=t20', '--admin-database-url=postgresql://u:p@host/db'],
    ['--drill=t20', '--no-app-verify'],
    ['--drill=t20', '--with-app-verify=false'],
  ];
  for (const args of unsafeCases) {
    assert.throws(() => parseWrapperCliArgs(args), (err) => {
      assert.equal(getErrorCode(err), 'UNSAFE_DRILL_TARGET');
      return true;
    });
  }

  assert.throws(() => parseWrapperCliArgs(['--drill=t19', '--unknown-flag=1']), (err) => {
    assert.equal(getErrorCode(err), 'INVALID_CLI_FLAG');
    return true;
  });
  assert.throws(() => parseWrapperCliArgs(['--drill=t99']), (err) => {
    assert.equal(getErrorCode(err), 'INVALID_CLI_FLAG');
    return true;
  });

  const proc = spawnSync(process.execPath, [SCRIPT_PATH, '--drill=t20', '--with-app-verify=false'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(proc.status, 1);
  const parsed = JSON.parse(proc.stdout);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.errorCode, 'UNSAFE_DRILL_TARGET');
  assert.equal(assertNoSensitiveOutput(proc.stdout), true);
  assert.match(proc.stderr, /DRILL_ERROR: UNSAFE_DRILL_TARGET/);
});

test('environment sanitizer scrubs target/cloud vars and preserves CI image selection vars', () => {
  const env = {
    GITHUB_ACTIONS: 'true',
    DIWAN_CI_POSTGRES_SOURCE: 'hub',
    DATABASE_URL: 'postgresql://u:p@host/db',
    TEST_DATABASE_URL: 'postgresql://u:p@host/tdb',
    OPS_DRILL_REPORT_URL: 'https://x.example',
    OPS_DRILL_REPORT_TOKEN: 'secret',
    RESTIC_PASSWORD: 'rp',
    KEY_ESCROW_PASSPHRASE: 'ep',
    AWS_ACCESS_KEY_ID: 'ak',
    OCI_REGION: 'me-jeddah-1',
    GOOGLE_CLIENT_SECRET: 'gs',
    DRIVE_ROOT_FOLDER_ID: 'df',
    TELEGRAM_BOT_TOKEN: 'tg',
    CLOUDFLARE_API_TOKEN: 'cf',
    R2_BUCKET: 'rb',
    ADMIN_DATABASE_URL: 'postgresql://u:p@host/admin',
    LAWOFFICE_OPS_DIR: '/etc/lawoffice/ops',
    BACKUP_OFFICE_ID: 'office-1',
    BACKUP_ENV: 'prod',
    BACKUP_SET_NAME: 'primary',
    BACKUP_SET_ID: 'office-1:prod:primary',
    BACKUP_HOST_ID: 'lawoffice-prod',
    REMINDER_DISPATCH_DISABLED: 'true',
    PGHOST: 'db.internal',
    PGPORT: '5432',
    PGUSER: 'app',
    PGPASSWORD: 'pg_secret_value',
    PGPASSFILE: '/etc/pgpass',
    PGSERVICE: 'prod_service',
    PGSERVICEFILE: '/etc/pg_service.conf',
    PGDATABASE: 'lawoffice_prod',
    PGSSLMODE: 'require',
    PGSSLCERT: '/etc/client.crt',
    PGSSLKEY: '/etc/client.key',
    PGSSLROOTCERT: '/etc/root.crt',
    PGSSLCOMPRESSION: '0',
    PGCONNECT_TIMEOUT: '10',
    PATH: '/usr/bin',
  };
  const guard = sanitizeDrillEnvironment(env);
  assert.equal(guard.scrubbedCount, 35);
  assert.doesNotThrow(() => assertNoUnsafeTargetEnv(env));
  assert.equal(env.GITHUB_ACTIONS, 'true');
  assert.equal(env.DIWAN_CI_POSTGRES_SOURCE, 'hub');
  assert.equal(env.PATH, '/usr/bin');

  env.CLOUDFLARE_ACCOUNT_ID = 'leak';
  assert.throws(() => assertNoUnsafeTargetEnv(env), (err) => {
    assert.equal(getErrorCode(err), 'UNSAFE_DRILL_TARGET');
    return true;
  });
  delete env.CLOUDFLARE_ACCOUNT_ID;
  guard.restore();
  assert.equal(env.DATABASE_URL, 'postgresql://u:p@host/db');
});

test('dependency preflight enforces digest pins and local postgres image presence', () => {
  assert.throws(
    () => verifyRecoveryDependencies({ pinnedPostgresImage: 'postgres:16.8-alpine', skipPreflight: true }),
    (err) => getErrorCode(err) === 'UNPINNED_CONTAINER_IMAGE'
  );
  assert.throws(
    () => verifyRecoveryDependencies({ pinnedResticImage: 'restic/restic:0.17.3', skipPreflight: true }),
    (err) => getErrorCode(err) === 'UNPINNED_CONTAINER_IMAGE'
  );
  assert.throws(
    () => verifyRecoveryDependencies({ dockerExecFn: makeDockerStub({ infoStatus: 1 }).fn }),
    (err) => getErrorCode(err) === 'DOCKER_UNAVAILABLE'
  );
  assert.throws(
    () => verifyRecoveryDependencies({ dockerExecFn: makeDockerStub({ inspectStatus: 1 }).fn }),
    (err) => getErrorCode(err) === 'PINNED_POSTGRES_IMAGE_MISSING'
  );
  const docker = makeDockerStub({
    psBefore: '111\tkeep-me\n222\tt20-drill-1-src\n333\tlawoffice-restic-abcd\n444\tother-app\n',
  });
  assert.equal(cleanupNewScopedContainers(new Set(['111']), docker.fn), 2);
  assert.deepEqual(docker.removed, ['222', '333']);

  const seenPsArgs = [];
  const failingPsDocker = (args) => {
    seenPsArgs.push(args);
    return { status: 1, stdout: '', stderr: 'daemon unavailable' };
  };
  assert.throws(
    () => snapshotDockerContainerIds(failingPsDocker),
    (err) => getErrorCode(err) === 'DOCKER_UNAVAILABLE'
  );
  assert.deepEqual(seenPsArgs, [['ps', '-a', '--no-trunc', '--format', '{{.ID}}\t{{.Names}}']]);
});

test('assertNoSensitiveOutput rejects URLs, paths, cookies, recovery codes, and secret field names', () => {
  const badSamples = [
    '{"x":"/tmp/secret"}',
    '{"x":"/home/runner/work"}',
    '{"x":"/var/log/app"}',
    '{"x":"C:\\\\Users\\\\dev"}',
    '{"x":"postgresql://u:p@localhost/db"}',
    '{"x":"postgres://u:p@localhost/db"}',
    '{"x":"Bearer abcdef"}',
    '{"Set-Cookie":"sid=123"}',
    '{"cookie":"sid=123"}',
    '{"code":"drillrc0-abcdef"}',
    '{"code":"t20rc0-abcdef"}',
    '{"resticPassword":"abc"}',
    '{"escrowPassphrase":"abc"}',
    '{"betterAuthSecret":"abc"}',
    '{"totpSecret":"abc"}',
    '{"partyIdentity":"abc"}',
    '{"storageRoot":"abc"}',
  ];
  for (const sample of badSamples) {
    assert.throws(() => assertNoSensitiveOutput(sample), (err) => {
      assert.equal(getErrorCode(err), 'SENSITIVE_OUTPUT_BLOCKED', `failed to reject ${sample}`);
      return true;
    });
  }
});
