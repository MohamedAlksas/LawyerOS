#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const SKIP_ARM64 = process.argv.includes('--skip-arm64');
const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const PROD_COMPOSE = path.join(REPO_ROOT, 'ops/docker-compose.prod.yml');
const TEST_COMPOSE = path.join(REPO_ROOT, 'ops/docker-compose.prod.local-test.yml');

const PROJECT_NAME = `lawoffice-t18-verify-${process.pid}-${Date.now()}`;

function logStep(msg) {
  process.stdout.write(`[verify-t18-compose] ${msg}\n`);
}

function runCmd(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    cwd: opts.cwd ?? REPO_ROOT,
    env: opts.env ?? process.env,
    encoding: 'utf8',
    timeout: opts.timeoutMs ?? 600_000,
    maxBuffer: 50 * 1024 * 1024,
  });
  if (opts.allowFailure) return res;
  if (res.status !== 0) {
    throw new Error(
      `Command failed (${res.status}): ${cmd} ${args.join(' ')}\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`
    );
  }
  return res;
}

async function getFreePort() {
  if (process.env.LOCAL_TEST_APP_PORT) {
    return Number(process.env.LOCAL_TEST_APP_PORT);
  }
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 13000;
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

async function waitForHttp(url, expectedStatus, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = '';
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { redirect: 'manual' });
      if (res.status === expectedStatus) {
        return res;
      }
      lastErr = `HTTP ${res.status}`;
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 1500));
  }
  throw new Error(`Timed out waiting for ${url} == ${expectedStatus} (last: ${lastErr})`);
}

function writeSecret(dir, name, value) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, value, { encoding: 'utf8', mode: 0o600 });
  return p;
}

function buildAndLoadTarget(target, tag, tmpRoot, platform) {
  const tarName = platform ? `${target}-${platform.replace(/\//g, '-')}.tar` : `${target}.tar`;
  const tarPath = path.join(tmpRoot, tarName);
  const buildArgs = ['buildx', 'build'];
  if (platform) {
    buildArgs.push('--platform', platform);
  }
  buildArgs.push(
    '--provenance=false',
    '--sbom=false',
    '--target',
    target,
    '-t',
    tag,
    '--output',
    `type=docker,dest=${tarPath}`,
    '-f',
    'Dockerfile',
    '.'
  );
  try {
    runCmd('docker', buildArgs, { timeoutMs: 1_800_000 });
    runCmd('docker', ['load', '-i', tarPath], { timeoutMs: 600_000 });
  } finally {
    fs.rmSync(tarPath, { force: true });
  }
}

async function main() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lawoffice-t18-compose-'));
  const secretsDir = path.join(tmpRoot, 'secrets');
  fs.mkdirSync(secretsDir, { recursive: true });

  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const pgOwnerPass = `Owner_${crypto.randomBytes(12).toString('hex')}`;
  const pgAppPass = `App_${crypto.randomBytes(12).toString('hex')}`;
  const authSecret = crypto.randomBytes(32).toString('hex');
  const encKey = crypto.randomBytes(32).toString('hex');
  const idempSecret = crypto.randomBytes(32).toString('hex');

  writeSecret(secretsDir, 'postgres_password.txt', pgOwnerPass);
  writeSecret(secretsDir, 'postgres_app_password.txt', pgAppPass);
  writeSecret(
    secretsDir,
    'migrate_database_url.txt',
    `postgresql://lawoffice_owner:${pgOwnerPass}@postgres:5432/lawoffice_prod?schema=public`
  );
  writeSecret(
    secretsDir,
    'app_database_url.txt',
    `postgresql://lawoffice_app:${pgAppPass}@postgres:5432/lawoffice_prod?schema=public`
  );
  writeSecret(secretsDir, 'better_auth_secret.txt', authSecret);
  writeSecret(secretsDir, 'party_identity_encryption_key.txt', encKey);
  writeSecret(secretsDir, 'party_identity_previous_keys.txt', '');
  writeSecret(secretsDir, 'party_idempotency_secret.txt', idempSecret);
  writeSecret(secretsDir, 'tunnel_token.txt', 'synthetic-local-test-tunnel-token');

  const envFile = path.join(tmpRoot, 'local-test.env');
  fs.writeFileSync(
    envFile,
    [
      'NODE_ENV=production',
      'PORT=3000',
      'HOSTNAME=0.0.0.0',
      'TZ=UTC',
      'POSTGRES_USER=lawoffice_owner',
      'POSTGRES_DB=lawoffice_prod',
      `BETTER_AUTH_URL=${baseUrl}`,
      'TRUSTED_PROXY_IPS=127.0.0.1,::1,172.16.0.0/12,10.0.0.0/8',
      'DOCUMENTS_STORAGE_ROOT=/var/lib/lawoffice/storage',
      'LAWOFFICE_OPS_DIR=/var/lib/lawoffice/ops',
      'DOCUMENT_SCAN_POLICY_MODE=INITIAL_DEFERRED',
      'PARTY_IDENTITY_KEY_ID=key-v1',
      'RESTORE_MODE=false',
      'REMINDER_DISPATCH_DISABLED=false',
      'WORKER_POLL_INTERVAL_MS=3000',
      'EXPORT_MAX_CONCURRENCY=2',
      'EXPORT_RETENTION_HOURS=24',
      'IMPORT_STAGING_RETENTION_DAYS=7',
    ].join('\n'),
    'utf8'
  );

  const composeEnv = {
    ...process.env,
    COMPOSE_BAKE: 'false',
    LAWOFFICE_ENV_FILE: envFile,
    LAWOFFICE_SECRETS_DIR: secretsDir,
    LOCAL_TEST_SECRETS_DIR: secretsDir,
    LOCAL_TEST_ENV_FILE: envFile,
    LOCAL_TEST_APP_PORT: String(port),
  };

  const dc = (args, opts = {}) =>
    runCmd(
      'docker',
      ['compose', '-p', PROJECT_NAME, '-f', PROD_COMPOSE, '-f', TEST_COMPOSE, ...args],
      { env: composeEnv, ...opts }
    );

  const arm64Tag = `lawoffice-t18-arm64:${process.pid}`;
  let arm64ImageCreated = false;
  const appImageTag = `${PROJECT_NAME}-app:latest`;
  const workerImageTag = `${PROJECT_NAME}-worker:latest`;
  const migrateImageTag = `${PROJECT_NAME}-migrate:latest`;
  const createdImageTags = [];

  try {
    // T18-TC-01: Static compose invariants
    const prodRaw = fs.readFileSync(PROD_COMPOSE, 'utf8');
    if (/^\s*ports\s*:/m.test(prodRaw)) {
      throw new Error('ops/docker-compose.prod.yml must not expose host ports:');
    }
    if (/clamav|freshclam/i.test(prodRaw)) {
      throw new Error('ops/docker-compose.prod.yml must not include ClamAV/freshclam in V1');
    }

    logStep(`Preparing images for isolated Compose project ${PROJECT_NAME} on loopback port ${port}...`);
    const prebuiltRuntime = process.env.PREBUILT_RUNTIME_IMAGE?.trim();
    const prebuiltMigrator = process.env.PREBUILT_MIGRATOR_IMAGE?.trim();

    if (prebuiltRuntime) {
      logStep(`Tagging prebuilt runtime image ${prebuiltRuntime}...`);
      runCmd('docker', ['tag', prebuiltRuntime, appImageTag]);
      createdImageTags.push(appImageTag);
      runCmd('docker', ['tag', prebuiltRuntime, workerImageTag]);
      createdImageTags.push(workerImageTag);
    } else {
      logStep('Building and loading runtime image via tarball (provenance/sbom disabled)...');
      buildAndLoadTarget('runtime', appImageTag, tmpRoot);
      createdImageTags.push(appImageTag);
      runCmd('docker', ['tag', appImageTag, workerImageTag]);
      createdImageTags.push(workerImageTag);
    }

    if (prebuiltMigrator) {
      logStep(`Tagging prebuilt migrator image ${prebuiltMigrator}...`);
      runCmd('docker', ['tag', prebuiltMigrator, migrateImageTag]);
      createdImageTags.push(migrateImageTag);
    } else {
      logStep('Building and loading migrator image via tarball (provenance/sbom disabled)...');
      buildAndLoadTarget('migrator', migrateImageTag, tmpRoot);
      createdImageTags.push(migrateImageTag);
    }

    logStep('Starting postgres and running Prisma migrate deploy...');
    dc(['up', '-d', '--no-build', 'postgres']);
    dc(['--profile', 'ops', 'run', '--rm', 'migrate']);

    logStep('Starting app, worker, and offline cloudflared --version check...');
    dc(['up', '-d', '--no-build', 'app', 'worker']);
    const cfRes = dc(['run', '--rm', 'cloudflared', '--version']);
    logStep(`cloudflared --version: ${cfRes.stdout.trim()}`);

    await waitForHttp(`${baseUrl}/api/health/live`, 200);
    await waitForHttp(`${baseUrl}/api/health/ready`, 200);

    // Non-root UID 10001 check
    const appUid = dc(['exec', '-T', 'app', 'id', '-u']).stdout.trim();
    const workerUid = dc(['exec', '-T', 'worker', 'id', '-u']).stdout.trim();
    if (appUid !== '10001' || workerUid !== '10001') {
      throw new Error(`Expected UID 10001 in app/worker, got app=${appUid} worker=${workerUid}`);
    }

    // Least-privilege lawoffice_app DDL rejection check
    const ddlRes = dc(
      [
        'exec',
        '-T',
        'postgres',
        'psql',
        '-U',
        'lawoffice_app',
        '-d',
        'lawoffice_prod',
        '-c',
        'CREATE TABLE public.t18_forbidden_ddl(id int);',
      ],
      { allowFailure: true }
    );
    if (ddlRes.status === 0) {
      throw new Error('Expected lawoffice_app DDL CREATE TABLE to be denied');
    }
    logStep('Verified non-root UID 10001 and least-privilege lawoffice_app DDL rejection.');

    // Verify Noto Sans Arabic fonts & /var/lib/lawoffice/storage ownership (10001:10001, 700) inside container
    const fontCheck = dc([
      'exec',
      '-T',
      'worker',
      'node',
      '-e',
      "const fs=require('fs'); const f1='/app/public/fonts/noto-sans-arabic-400.woff2', f2='/app/public/fonts/noto-sans-arabic-latin.woff2'; if(!fs.existsSync(f1)||!fs.existsSync(f2)) process.exit(1); const st=fs.statSync('/var/lib/lawoffice/storage'); const mode=(st.mode&0o777).toString(8); if(st.uid!==10001||st.gid!==10001||mode!=='700') { console.error({uid:st.uid,gid:st.gid,mode}); process.exit(1); } console.log('fonts-and-storage-ok');",
    ]);
    logStep(`Worker font & storage check: ${fontCheck.stdout.trim()}`);

    // Measure resource footprint
    const statsRes = runCmd('docker', ['stats', '--no-stream', '--format', '{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}']);
    logStep(`Docker stats snapshot:\n${statsRes.stdout.trim()}`);

    // T18-TC-02: Fault injection — stop postgres -> 503 ready / 200 live / restart count 0 -> recover
    logStep('Fault test 1: stopping postgres...');
    dc(['stop', 'postgres']);
    const readyDuringOutage = await waitForHttp(`${baseUrl}/api/health/ready`, 503, 30_000);
    if (readyDuringOutage.status !== 503) {
      throw new Error('Expected 503 on /api/health/ready during postgres outage');
    }
    const liveDuringOutage = await fetch(`${baseUrl}/api/health/live`);
    if (liveDuringOutage.status !== 200) {
      throw new Error(`Expected 200 on /api/health/live during postgres outage, got ${liveDuringOutage.status}`);
    }
    const restartCount = runCmd('docker', [
      'inspect',
      '-f',
      '{{.RestartCount}}',
      `${PROJECT_NAME}-app-1`,
    ]).stdout.trim();
    if (restartCount !== '0') {
      throw new Error(`Expected app RestartCount=0 during DB outage, got ${restartCount}`);
    }

    logStep('Recovering postgres...');
    dc(['start', 'postgres']);
    await waitForHttp(`${baseUrl}/api/health/ready`, 200, 60_000);

    // Fault test 2: stop worker -> stale heartbeat -> restart worker
    logStep('Fault test 2: stopping worker and simulating stale heartbeat...');
    dc(['stop', 'worker']);
    dc([
      'exec',
      '-T',
      'postgres',
      'psql',
      '-U',
      'lawoffice_owner',
      '-d',
      'lawoffice_prod',
      '-c',
      "UPDATE worker_heartbeat SET \"lastPollAt\" = NOW() - INTERVAL '10 minutes' WHERE id = 'reminder-worker';",
    ]);
    const staleRes = await fetch(`${baseUrl}/api/health/ready`);
    const staleBody = await staleRes.json();
    if (staleBody?.checks?.worker?.status !== 'stale') {
      throw new Error(`Expected stale worker status, got ${JSON.stringify(staleBody)}`);
    }
    dc(['start', 'worker']);

    // Fault test 3: volume persistence across app & worker recreation
    logStep('Fault test 3: recreating app and worker against existing volumes...');
    const sentinelSha = crypto.createHash('sha256').update('t18-volume-persistence').digest('hex');
    dc([
      'exec',
      '-T',
      'app',
      'node',
      '-e',
      "const fs=require('fs'); fs.writeFileSync('/var/lib/lawoffice/storage/.t18-sentinel','t18-volume-persistence',{mode:0o600});",
    ]);
    dc(['up', '-d', '--force-recreate', '--no-deps', 'app', 'worker']);
    await waitForHttp(`${baseUrl}/api/health/ready`, 200, 60_000);
    const persistedSha = dc([
      'exec',
      '-T',
      'app',
      'node',
      '-e',
      "const fs=require('fs'),c=require('crypto'); process.stdout.write(c.createHash('sha256').update(fs.readFileSync('/var/lib/lawoffice/storage/.t18-sentinel')).digest('hex'));",
    ]).stdout.trim();
    if (persistedSha !== sentinelSha) {
      throw new Error(`Volume persistence check failed: expected ${sentinelSha}, got ${persistedSha}`);
    }
    logStep('Verified volume persistence across app/worker recreation.');

    // ARM64 build & runtime test
    if (!SKIP_ARM64) {
      logStep('Running linux/arm64 buildx & runtime Chromium/PDF check...');
      buildAndLoadTarget('runtime', arm64Tag, tmpRoot, 'linux/arm64');
      arm64ImageCreated = true;

      const arm64Probe = runCmd('docker', [
        'run',
        '--rm',
        '--platform',
        'linux/arm64',
        arm64Tag,
        'node',
        '-e',
        `const os=require('os'); console.log('arch=' + os.arch()); (async()=>{ const {chromium}=require('playwright-core'); const b=await chromium.launch({headless:true,args:['--no-sandbox']}); const p=await b.newPage(); await p.setContent('<html dir=rtl lang=ar-EG><body>اختبار ARM64</body></html>'); const pdf=await p.pdf({format:'A4'}); console.log('pdfBytes=' + pdf.length); await b.close(); })().catch(e=>{console.error(e); process.exit(1);});`,
      ]);
      logStep(`ARM64 runtime check passed:\n${arm64Probe.stdout.trim()}`);
    } else {
      logStep('ARM64 check skipped via --skip-arm64.');
    }

    logStep('ALL T18 COMPOSE CHECKS PASSED.');
  } catch (err) {
    const logs = dc(['logs', '--tail=40', 'app', 'worker'], { allowFailure: true });
    if (logs.stdout) process.stderr.write(`[verify-t18-compose] container logs (stdout):\n${logs.stdout}\n`);
    if (logs.stderr) process.stderr.write(`[verify-t18-compose] container logs (stderr):\n${logs.stderr}\n`);
    throw err;
  } finally {
    logStep(`Tearing down isolated Compose project ${PROJECT_NAME} and temporary files...`);
    dc(['down', '-v', '--remove-orphans'], { allowFailure: true });
    for (const tag of createdImageTags) {
      runCmd('docker', ['rmi', '-f', tag], { allowFailure: true });
    }
    if (arm64ImageCreated) {
      runCmd('docker', ['rmi', '-f', arm64Tag], { allowFailure: true });
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  process.stderr.write(`[verify-t18-compose] FAILED: ${err instanceof Error ? err.stack || err.message : String(err)}\n`);
  process.exit(1);
});