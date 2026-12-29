#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  buildCleanComposeEnv,
  validateComposeConfig,
} from './first-boot-helpers.mjs';
import {
  DEFAULT_BASELINE_MANIFEST,
  REVIEWED_FORWARD_SAFE_MIGRATIONS,
  resolveAndMaterializeBaseline,
  verifyMigrationCompatibility,
} from './release-baseline.mjs';
import { verificationImage, PINNED_POSTGRES_IMAGE } from './backup-lib.mjs';
import { verifyPdfContent } from './pdf-verify.mjs';
import {
  assertDistinctReleaseArtifacts,
  parseRunbookBackupMarkerExamples,
  verifySingleExportCompletion,
} from './t18-verify-helpers.mjs';
import {
  runHealthCheck,
  validateReadinessPayload,
} from '../cloudflare/health-monitor-worker/src/index.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const PROD_COMPOSE = path.join(REPO_ROOT, 'ops/docker-compose.prod.yml');
const TEST_COMPOSE = path.join(REPO_ROOT, 'ops/docker-compose.prod.local-test.yml');
const ENV_EXAMPLE = path.join(REPO_ROOT, 'ops/env/prod.env.example');
const RUNBOOK_PATH = path.join(REPO_ROOT, 'ops/runbooks/operations-upgrade-rollback.md');
const PROJECT_NAME = `lawoffice-t18-verify-${process.pid}-${Date.now()}`;

function parseCliArgs(argv) {
  if (argv.includes('--skip-arm64')) {
    throw new Error('--skip-arm64 is no longer supported; pass --platform=linux/amd64 or --platform=linux/arm64 explicitly.');
  }
  if (argv.some((a) => a === '--prior-ref' || a.startsWith('--prior-ref='))) {
    throw new Error('--prior-ref is no longer supported; pass --prior-baseline=<manifest.json> or PRIOR_RELEASE_BASELINE instead.');
  }
  const flag = argv.find((a) => a.startsWith('--platform='));
  let platform;
  if (!flag) {
    platform = process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64';
  } else {
    const value = flag.slice('--platform='.length).trim();
    if (value !== 'linux/amd64' && value !== 'linux/arm64') {
      throw new Error(`Unsupported --platform=${value}. Expected linux/amd64 or linux/arm64.`);
    }
    platform = value;
  }

  const baselineFlag = argv.find((a) => a.startsWith('--prior-baseline='));
  const priorBaseline =
    (baselineFlag ? baselineFlag.slice('--prior-baseline='.length).trim() : '') ||
    process.env.PRIOR_RELEASE_BASELINE?.trim() ||
    DEFAULT_BASELINE_MANIFEST;

  return { platform, priorBaseline };
}

const { platform: TARGET_PLATFORM, priorBaseline: PRIOR_RELEASE_BASELINE } = parseCliArgs(process.argv.slice(2));
const EXPECTED_UNAME_M = TARGET_PLATFORM === 'linux/arm64' ? 'aarch64' : 'x86_64';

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

function base32Decode(str) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = str.toUpperCase().replace(/=+$/, '').replace(/\s+/g, '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = alphabet.indexOf(ch);
    if (idx === -1) throw new Error(`Invalid base32 character: ${ch}`);
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

function computeTotp(secretBase32, nowMs = Date.now()) {
  const key = base32Decode(secretBase32);
  const counter = Math.floor(nowMs / 1000 / 30);
  const buf = Buffer.alloc(8);
  buf.writeUInt32BE(Math.floor(counter / 0x100000000), 0);
  buf.writeUInt32BE(counter >>> 0, 4);
  const hmac = crypto.createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const code =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(code % 1_000_000).padStart(6, '0');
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
  fs.writeFileSync(p, value, { encoding: 'utf8', mode: 0o400 });
  return p;
}

function setLinuxOwnership(filePath, uid, gid) {
  if (process.platform !== 'linux') return;
  fs.chmodSync(filePath, 0o400);
  const res = runCmd('chown', [`${uid}:${gid}`, filePath], { allowFailure: true });
  if (res.status !== 0) {
    runCmd('sudo', ['-n', 'chown', `${uid}:${gid}`, filePath]);
  }
}

function buildAndLoadTarget(target, tag, tmpRoot, platform, contextDir = REPO_ROOT, buildArgsExtra = {}) {
  const buildArgs = [
    'buildx',
    'build',
    '--platform',
    platform,
    '--provenance=false',
    '--sbom=false',
    '--target',
    target,
    '-t',
    tag,
  ];
  for (const [k, v] of Object.entries(buildArgsExtra)) {
    buildArgs.push('--build-arg', `${k}=${v}`);
  }
  // Keep the candidate and verified prior archive intact. Substitute only the
  // registry of an already digest-pinned Node FROM in a temporary build file.
  let dockerfile = path.join(contextDir, 'Dockerfile');
  if (process.env.GITHUB_ACTIONS === 'true' && process.env.DIWAN_CI_NODE_SOURCE) {
    const original = fs.readFileSync(dockerfile, 'utf8');
    const resolved = original.replace(/^FROM (\S+) AS base$/m, (_, ref) => `FROM ${verificationImage(ref)} AS base`);
    if (resolved !== original) {
      dockerfile = path.join(tmpRoot, 'Dockerfile.ci');
      fs.writeFileSync(dockerfile, resolved);
    }
  }
  buildArgs.push('--load', '-f', dockerfile, contextDir);
  runCmd('docker', buildArgs, { cwd: contextDir, timeoutMs: 1_800_000 });
}

function inspectImageMetadata(tag) {
  const raw = runCmd('docker', ['image', 'inspect', '--format', '{{json .}}', tag]).stdout.trim();
  const parsed = JSON.parse(raw);
  const labels = parsed.Config?.Labels ?? {};
  return {
    imageId: parsed.Id,
    labels,
    version: labels['org.opencontainers.image.version'] ?? '',
    revision: labels['org.opencontainers.image.revision'] ?? '',
  };
}

function parseSetCookies(res, jar) {
  const rawCookies =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : res.headers.get('set-cookie')
        ? [res.headers.get('set-cookie')]
        : [];
  for (const header of rawCookies) {
    if (!header) continue;
    const firstPart = header.split(';')[0];
    const eq = firstPart.indexOf('=');
    if (eq > 0) {
      jar.set(firstPart.slice(0, eq).trim(), firstPart.slice(eq + 1).trim());
    }
  }
}

function cookieHeader(jar) {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

async function runHealthProbeAgainstApp(baseUrl, kvState) {
  const kv = {
    get: async (k) => (k === 'lawoffice:health:last_state' ? kvState.value : null),
    put: async (k, v) => {
      if (k === 'lawoffice:health:last_state') kvState.value = v;
    },
  };
  const capturedWebhooks = [];
  const res = await fetch(`${baseUrl}/api/health/ready`, { redirect: 'manual' });
  const bodyText = await res.text();
  const fakeFetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith('/api/health/ready')) {
      return new Response(bodyText, {
        status: res.status,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    if (url.endsWith('/webhook') && init?.body) {
      capturedWebhooks.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };

  const monitorResult = await runHealthCheck(
    {
      READINESS_URL: `${baseUrl}/api/health/ready`,
      ACCESS_CLIENT_ID: 'synthetic-compose-id',
      ACCESS_CLIENT_SECRET: 'synthetic-compose-secret',
      ALERT_WEBHOOK_URL: `${baseUrl}/webhook`,
      ALLOW_INSECURE_LOCAL_TEST_URL: 'true',
      STATE_KV: kv,
    },
    fakeFetch,
    () => Date.now()
  );

  return {
    httpStatus: res.status,
    readyJson: JSON.parse(bodyText),
    monitorResult,
    capturedWebhooks,
  };
}

async function provisionOwnerInteractive({ composeArgs, env, name, email, password }) {
  return new Promise((resolve, reject) => {
    const pyScript = [
      'import os, pty, select, subprocess, sys',
      'master, slave = pty.openpty()',
      'cmd = sys.argv[1:]',
      'proc = subprocess.Popen(cmd, stdin=slave, stdout=slave, stderr=slave, close_fds=True)',
      'os.close(slave)',
      'while True:',
      '    r, _, _ = select.select([master, 0], [], [], 0.1)',
      '    if master in r:',
      '        try:',
      '            data = os.read(master, 4096)',
      '        except OSError:',
      '            break',
      '        if not data:',
      '            break',
      '        os.write(1, data)',
      '    if 0 in r:',
      '        inp = os.read(0, 1024)',
      '        if inp:',
      '            os.write(master, inp)',
      '    if proc.poll() is not None:',
      '        break',
      'os.close(master)',
      'sys.exit(proc.wait())',
    ].join('\n');

    const child = spawn(
      'python3',
      [
        '-c',
        pyScript,
        'docker',
        ...composeArgs,
        'exec',
        '-e',
        `OWNER_NAME=${name}`,
        '-e',
        `OWNER_EMAIL=${email}`,
        '-e',
        `OWNER_PASSWORD=${password}`,
        'app',
        '/app/ops/docker/entrypoint.sh',
        'node',
        'dist/provision-owner.cjs',
      ],
      {
        cwd: REPO_ROOT,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      }
    );

    let fullOut = '';
    let totpSecret = '';
    let codeSent = false;

    const onData = (chunk) => {
      const text = chunk.toString('utf8');
      fullOut += text;
      if (!totpSecret) {
        const m = fullOut.match(/TOTP Secret\):\s*\r?\n\s*([A-Z2-7]{16,})/i);
        if (m) {
          totpSecret = m[1].trim().toUpperCase();
        }
      }
      if (!codeSent && totpSecret && fullOut.includes('أدخل رمز التحقق')) {
        codeSent = true;
        const code = computeTotp(totpSecret);
        child.stdin.write(`${code}\n`);
      }
    };

    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0 || !totpSecret) {
        reject(new Error(`provision-owner.cjs failed (exit ${code}):\n${fullOut}`));
        return;
      }
      resolve({ totpSecret, output: fullOut });
    });
  });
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

  const secretFiles = {
    postgres_password: writeSecret(secretsDir, 'postgres_password.txt', pgOwnerPass),
    postgres_app_password: writeSecret(secretsDir, 'postgres_app_password.txt', pgAppPass),
    migrate_database_url: writeSecret(
      secretsDir,
      'migrate_database_url.txt',
      `postgresql://lawoffice_owner:${pgOwnerPass}@postgres:5432/lawoffice_prod?schema=public`
    ),
    app_database_url: writeSecret(
      secretsDir,
      'app_database_url.txt',
      `postgresql://lawoffice_app:${pgAppPass}@postgres:5432/lawoffice_prod?schema=public`
    ),
    better_auth_secret: writeSecret(secretsDir, 'better_auth_secret.txt', authSecret),
    party_identity_encryption_key: writeSecret(secretsDir, 'party_identity_encryption_key.txt', encKey),
    party_identity_previous_keys: writeSecret(secretsDir, 'party_identity_previous_keys.txt', ''),
    party_idempotency_secret: writeSecret(secretsDir, 'party_idempotency_secret.txt', idempSecret),
    tunnel_token: writeSecret(secretsDir, 'tunnel_token.txt', 'synthetic-local-test-tunnel-token'),
  };

  setLinuxOwnership(secretFiles.postgres_password, 70, 70);
  setLinuxOwnership(secretFiles.postgres_app_password, 70, 70);
  setLinuxOwnership(secretFiles.migrate_database_url, 10001, 10001);
  setLinuxOwnership(secretFiles.app_database_url, 10001, 10001);
  setLinuxOwnership(secretFiles.better_auth_secret, 10001, 10001);
  setLinuxOwnership(secretFiles.party_identity_encryption_key, 10001, 10001);
  setLinuxOwnership(secretFiles.party_identity_previous_keys, 10001, 10001);
  setLinuxOwnership(secretFiles.party_idempotency_secret, 10001, 10001);
  setLinuxOwnership(secretFiles.tunnel_token, 65532, 65532);

  // R04: Base env from ops/env/prod.env.example
  const baseEnvLines = fs
    .readFileSync(ENV_EXAMPLE, 'utf8')
    .split(/\r?\n/)
    .filter((l) => l.trim() && !l.trim().startsWith('#'))
    .map((line) => {
      if (line.startsWith('BETTER_AUTH_URL=')) return `BETTER_AUTH_URL=${baseUrl}`;
      if (line.startsWith('WORKER_POLL_INTERVAL_MS=')) return 'WORKER_POLL_INTERVAL_MS=1500';
      return line;
    });
  baseEnvLines.push('WORKER_HEARTBEAT_STALE_MS=8000');

  const envFile = path.join(tmpRoot, 'local-test.env');
  fs.writeFileSync(envFile, baseEnvLines.join('\n') + '\n', 'utf8');

  const candSha = runCmd('git', ['rev-parse', 'HEAD']).stdout.trim();
  const candShort = candSha.slice(0, 7);

  const releaseASrcDir = path.join(tmpRoot, 'release-a-src');
  const baselineInfo = resolveAndMaterializeBaseline({
    repoRoot: REPO_ROOT,
    manifestPath: PRIOR_RELEASE_BASELINE,
    targetDir: releaseASrcDir,
    candidateSha: candSha,
  });
  if (
    baselineInfo.pinVerified !== true ||
    baselineInfo.gitRevision !== baselineInfo.extractedFromCommit ||
    !/^[0-9a-f]{40}$/.test(baselineInfo.gitRevision) ||
    !/^[0-9a-f]{40}$/.test(baselineInfo.commitTreeHash) ||
    !/^[0-9a-f]{64}$/.test(baselineInfo.sourceTreeHash)
  ) {
    throw new Error(
      `BASELINE_PIN_VALIDATION_FAILED: pinVerified=${String(baselineInfo.pinVerified)}, gitRevision=${String(baselineInfo.gitRevision)}, extractedFromCommit=${String(baselineInfo.extractedFromCommit)}, commitTreeHash=${String(baselineInfo.commitTreeHash)}, sourceTreeHash=${String(baselineInfo.sourceTreeHash)}`
    );
  }
  const priorSha = baselineInfo.gitRevision;
  const priorShort = priorSha.slice(0, 7);

  const releaseA = {
    tag: `${PROJECT_NAME}-runtime:${baselineInfo.versionLabel}`,
    versionLabel: baselineInfo.versionLabel,
    gitRevision: priorSha,
    sourceTreeHash: baselineInfo.sourceTreeHash,
    imageId: '',
  };
  const releaseB = {
    tag: `${PROJECT_NAME}-runtime:rel-b-${candShort}`,
    versionLabel: `rel-b-${candShort}`,
    gitRevision: candSha,
    sourceTreeHash: baselineInfo.candidateTreeHash,
    imageId: '',
  };
  const migrateImageTag = `${PROJECT_NAME}-migrator:rel-b-${candShort}`;
  const r02ImageTag = `${PROJECT_NAME}-r02-canary:latest`;
  const createdImageTags = [];

  const composeEnv = buildCleanComposeEnv({
    runtimeImage: releaseB.tag,
    migratorImage: migrateImageTag,
    envFile,
    secretsDir,
    extraEnv: {
      COMPOSE_BAKE: 'false',
      LOCAL_TEST_SECRETS_DIR: secretsDir,
      LOCAL_TEST_ENV_FILE: envFile,
      LOCAL_TEST_APP_PORT: String(port),
      APP_RELEASE_VERSION: releaseB.versionLabel,
      GIT_REVISION: releaseB.gitRevision,
    },
  });

  const composeBaseArgs = ['compose', '-p', PROJECT_NAME, '-f', PROD_COMPOSE, '-f', TEST_COMPOSE];
  if (process.env.GITHUB_ACTIONS === 'true' && process.env.DIWAN_CI_POSTGRES_SOURCE) {
    const overlay = path.join(tmpRoot, 'ci-images.json');
    const pg = { image: PINNED_POSTGRES_IMAGE, pull_policy: 'never' };
    fs.writeFileSync(overlay, JSON.stringify({ services: { postgres: pg, 'init-volumes': pg } }));
    composeBaseArgs.push('-f', overlay);
  }
  const dc = (args, opts = {}) =>
    runCmd('docker', [...composeBaseArgs, ...args], { env: opts.env ?? composeEnv, ...opts });

  try {
    // T18-TC-01: Static compose invariants
    const prodRaw = fs.readFileSync(PROD_COMPOSE, 'utf8');
    if (/^\s*ports\s*:/m.test(prodRaw)) {
      throw new Error('ops/docker-compose.prod.yml must not expose host ports:');
    }
    if (/clamav|freshclam/i.test(prodRaw)) {
      throw new Error('ops/docker-compose.prod.yml must not include ClamAV/freshclam in V1');
    }

    logStep(`Building Release A (${releaseA.versionLabel} @ ${priorShort}) and Release B (${releaseB.versionLabel} @ ${candShort}) for ${TARGET_PLATFORM}...`);
    buildAndLoadTarget('runtime', releaseA.tag, tmpRoot, TARGET_PLATFORM, releaseASrcDir, {
      APP_RELEASE_VERSION: releaseA.versionLabel,
      GIT_REVISION: releaseA.gitRevision,
    });
    createdImageTags.push(releaseA.tag);

    buildAndLoadTarget('runtime', releaseB.tag, tmpRoot, TARGET_PLATFORM, REPO_ROOT, {
      APP_RELEASE_VERSION: releaseB.versionLabel,
      GIT_REVISION: releaseB.gitRevision,
    });
    createdImageTags.push(releaseB.tag);

    buildAndLoadTarget('migrator', migrateImageTag, tmpRoot, TARGET_PLATFORM, REPO_ROOT, {
      APP_RELEASE_VERSION: releaseB.versionLabel,
      GIT_REVISION: releaseB.gitRevision,
    });
    createdImageTags.push(migrateImageTag);

    const metaA = inspectImageMetadata(releaseA.tag);
    const metaB = inspectImageMetadata(releaseB.tag);
    if (metaA.version !== releaseA.versionLabel || metaA.revision !== releaseA.gitRevision) {
      throw new Error(
        `Release A OCI label mismatch: version=${metaA.version} (expected ${releaseA.versionLabel}), revision=${metaA.revision} (expected ${releaseA.gitRevision})`
      );
    }
    if (metaB.version !== releaseB.versionLabel || metaB.revision !== releaseB.gitRevision) {
      throw new Error(
        `Release B OCI label mismatch: version=${metaB.version} (expected ${releaseB.versionLabel}), revision=${metaB.revision} (expected ${releaseB.gitRevision})`
      );
    }
    releaseA.imageId = metaA.imageId;
    releaseB.imageId = metaB.imageId;
    assertDistinctReleaseArtifacts(releaseA, releaseB);

    for (const rel of [releaseA, releaseB]) {
      const unameM = runCmd('docker', ['run', '--rm', '--platform', TARGET_PLATFORM, '--entrypoint', 'uname', rel.tag, '-m']).stdout.trim();
      if (unameM !== EXPECTED_UNAME_M) {
        throw new Error(`Expected runtime uname -m=${EXPECTED_UNAME_M} for ${rel.versionLabel}, got ${unameM}`);
      }
    }

    // R02: Disposable repo copy with canary secrets -> buildx -> zero canaries in history/layers
    logStep('R02: Verifying .dockerignore prevents secret/env leakage into image layers & history...');
    const r02Repo = path.join(tmpRoot, 'r02-repo');
    fs.mkdirSync(r02Repo, { recursive: true });
    for (const item of ['package.json', 'package-lock.json', 'next.config.ts', 'tsconfig.json', 'postcss.config.mjs', 'prisma.config.ts', 'next-env.d.ts', 'Dockerfile', '.dockerignore', 'prisma', 'public', 'src', 'ops']) {
      fs.cpSync(path.join(REPO_ROOT, item), path.join(r02Repo, item), { recursive: true });
    }
    const r02Canary = `R02_CANARY_SECRET_${crypto.randomUUID()}`;
    fs.mkdirSync(path.join(r02Repo, 'ops/secrets'), { recursive: true });
    fs.mkdirSync(path.join(r02Repo, 'ops/env'), { recursive: true });
    fs.writeFileSync(path.join(r02Repo, 'ops/secrets/app_database_url.txt'), r02Canary, 'utf8');
    fs.writeFileSync(path.join(r02Repo, 'ops/env/prod.env'), `BETTER_AUTH_SECRET=${r02Canary}\n`, 'utf8');
    buildAndLoadTarget('runtime', r02ImageTag, tmpRoot, TARGET_PLATFORM, r02Repo, {
      APP_RELEASE_VERSION: `r02-${candShort}`,
      GIT_REVISION: candSha,
    });
    createdImageTags.push(r02ImageTag);

    const historyOut = runCmd('docker', ['history', '--no-trunc', r02ImageTag]).stdout;
    if (historyOut.includes(r02Canary)) {
      throw new Error('R02 FAILED: Canary secret found in docker history');
    }
    const layerScan = runCmd('docker', [
      'run',
      '--rm',
      '--platform',
      TARGET_PLATFORM,
      '--entrypoint',
      'node',
      r02ImageTag,
      '-e',
      `const fs=require('fs'),path=require('path'); const c=${JSON.stringify(r02Canary)}; function scan(d){ for(const e of fs.readdirSync(d,{withFileTypes:true})){ if(e.name==='node_modules'||e.name==='.next') continue; const p=path.join(d,e.name); if(e.isDirectory()) scan(p); else if(e.isFile()&&fs.readFileSync(p,'utf8').includes(c)) { console.error('LEAK:'+p); process.exit(1); } } } scan('/app'); console.log('clean');`,
    ]);
    if (layerScan.stdout.trim() !== 'clean') {
      throw new Error(`R02 FAILED: ${layerScan.stdout}`);
    }

    // R10: Clean-env Compose config negative & positive controls
    logStep('R10: Verifying clean-env Compose config fails closed without image vars and passes with explicit exports...');
    for (const [label, partialEnv] of [
      ['both image vars omitted', buildCleanComposeEnv({ envFile, secretsDir })],
      ['only LAWOFFICE_RUNTIME_IMAGE set', buildCleanComposeEnv({ runtimeImage: releaseB.tag, envFile, secretsDir })],
      ['only LAWOFFICE_MIGRATOR_IMAGE set', buildCleanComposeEnv({ migratorImage: migrateImageTag, envFile, secretsDir })],
    ]) {
      const negRes = validateComposeConfig({
        composeFiles: [PROD_COMPOSE],
        env: partialEnv,
        cwd: REPO_ROOT,
      });
      if (negRes.status === 0) {
        throw new Error(`R10 FAILED: prod compose config succeeded when ${label}`);
      }
    }

    const posProdRes = validateComposeConfig({
      composeFiles: [PROD_COMPOSE],
      env: buildCleanComposeEnv({
        runtimeImage: releaseB.tag,
        migratorImage: migrateImageTag,
        envFile,
        secretsDir,
      }),
      cwd: REPO_ROOT,
    });
    if (posProdRes.status !== 0) {
      throw new Error(`R10 FAILED: clean-env prod compose config failed (${posProdRes.status}): ${posProdRes.stderr}`);
    }

    const posLocalRes = validateComposeConfig({
      composeFiles: [PROD_COMPOSE, TEST_COMPOSE],
      env: composeEnv,
      cwd: REPO_ROOT,
    });
    if (posLocalRes.status !== 0) {
      throw new Error(`R10 FAILED: clean-env local-test compose config failed (${posLocalRes.status}): ${posLocalRes.stderr}`);
    }

    logStep('Starting postgres (--wait) and running Prisma migrate deploy...');
    dc(['up', '-d', '--no-build', '--wait', 'postgres']);
    dc(['--profile', 'ops', 'run', '--rm', 'migrate']);

    const CLOUDFLARED_IMAGE =
      'docker.io/cloudflare/cloudflared:2026.11.0@sha256:b94b96edf2c9c4360f8879c8580cfaa99077f19c849ec595ca2f711b27d4f344';

    // R01: Negative tests (root-owned 0400 unreadable by 10001/65532, empty required secret, offline cloudflared token probe)
    logStep('R01: Running secret ownership, empty-secret fail-fast, cross-service isolation & offline cloudflared probes...');
    if (process.platform === 'linux') {
      const rootSecret = writeSecret(tmpRoot, 'root-only.txt', 'root-secret');
      setLinuxOwnership(rootSecret, 0, 0);
      for (const uid of ['10001:10001', '65532:65532']) {
        const denyRes = runCmd(
          'docker',
          ['run', '--rm', '--user', uid, '--entrypoint', 'cat', '-v', `${rootSecret}:/run/secrets/test_secret:ro`, releaseB.tag, '/run/secrets/test_secret'],
          { allowFailure: true }
        );
        if (denyRes.status === 0) {
          throw new Error(`R01 FAILED: UID ${uid} was able to read root-owned 0400 secret`);
        }
      }

      const cfNegRes = runCmd(
        'docker',
        [
          'run',
          '--rm',
          '--network',
          'none',
          '--user',
          '65532:65532',
          '-v',
          `${rootSecret}:/run/secrets/tunnel_token:ro`,
          CLOUDFLARED_IMAGE,
          'tunnel',
          '--no-autoupdate',
          'run',
          '--token-file',
          '/run/secrets/tunnel_token',
        ],
        { allowFailure: true }
      );
      const cfNegOut = `${cfNegRes.stdout}\n${cfNegRes.stderr}`;
      if (cfNegRes.status === 0 || !/permission denied/i.test(cfNegOut)) {
        throw new Error(`R01 FAILED: Expected cloudflared UID 65532 permission denied on root-owned secret, got: ${cfNegOut}`);
      }
    }

    const emptySecretRes = runCmd(
      'docker',
      [
        'run',
        '--rm',
        '--user',
        '10001:10001',
        '-e',
        'LAWOFFICE_SERVICE_ROLE=app',
        '-v',
        `${secretFiles.app_database_url}:/run/secrets/database_url:ro`,
        '-v',
        `${secretFiles.party_identity_previous_keys}:/run/secrets/better_auth_secret:ro`,
        '-v',
        `${secretFiles.party_identity_encryption_key}:/run/secrets/party_identity_encryption_key:ro`,
        '-v',
        `${secretFiles.party_idempotency_secret}:/run/secrets/party_idempotency_secret:ro`,
        releaseB.tag,
        'node',
        '-e',
        'process.exit(0)',
      ],
      { allowFailure: true }
    );
    if (emptySecretRes.status === 0 || !/better_auth_secret.*empty/i.test(emptySecretRes.stderr)) {
      throw new Error(`R01 FAILED: Expected entrypoint fail-fast on empty better_auth_secret, got status=${emptySecretRes.status} stderr=${emptySecretRes.stderr}`);
    }

    const cfOfflineProbe = runCmd(
      'docker',
      [
        'run',
        '--rm',
        '--network',
        'none',
        '--user',
        '65532:65532',
        '-v',
        `${secretFiles.tunnel_token}:/run/secrets/tunnel_token:ro`,
        CLOUDFLARED_IMAGE,
        'tunnel',
        '--no-autoupdate',
        'run',
        '--token-file',
        '/run/secrets/tunnel_token',
      ],
      { allowFailure: true }
    );
    const cfOfflineOut = `${cfOfflineProbe.stdout}\n${cfOfflineProbe.stderr}`;
    if (/permission denied|no such file/i.test(cfOfflineOut) || !/not valid|base64|decode|token/i.test(cfOfflineOut)) {
      throw new Error(`R01 FAILED: cloudflared offline token readability probe unexpected output: ${cfOfflineOut}`);
    }

    logStep('Starting Release B app, worker, and offline cloudflared --version check...');
    dc(['up', '-d', '--no-build', 'app', 'worker']);
    const cfRes = dc(['run', '--rm', 'cloudflared', '--version']);
    logStep(`cloudflared --version: ${cfRes.stdout.trim()}`);

    await waitForHttp(`${baseUrl}/api/health/live`, 200);
    await waitForHttp(`${baseUrl}/api/health/ready`, 200);

    const containersB1 = {};
    for (const svc of ['app', 'worker']) {
      const runningImage = runCmd('docker', ['inspect', '-f', '{{.Image}}', `${PROJECT_NAME}-${svc}-1`]).stdout.trim();
      if (runningImage !== releaseB.imageId) {
        throw new Error(`Expected ${svc} container image ${releaseB.imageId}, got ${runningImage}`);
      }
      containersB1[svc] = runningImage;
    }

    // Cross-service isolation on app: cannot see tunnel_token; lawoffice_ops mounted :ro
    const appRoCheck = dc(
      ['exec', '-T', 'app', 'sh', '-c', 'test ! -e /run/secrets/tunnel_token && ! touch /var/lib/lawoffice/ops/.ro-check 2>/dev/null'],
      { allowFailure: true }
    );
    if (appRoCheck.status !== 0) {
      throw new Error('R01/R04 FAILED: app saw tunnel_token or /var/lib/lawoffice/ops was not read-only');
    }

    // Least-privilege lawoffice_app DDL rejection check (exact permission denied for schema public)
    const ddlRes = dc(
      ['exec', '-T', 'postgres', 'psql', '-U', 'lawoffice_app', '-d', 'lawoffice_prod', '-c', 'CREATE TABLE public.t18_forbidden_ddl(id int);'],
      { allowFailure: true }
    );
    if (ddlRes.status === 0 || !/permission denied for schema public/i.test(`${ddlRes.stdout}\n${ddlRes.stderr}`)) {
      throw new Error(`R01 FAILED: Expected 'permission denied for schema public', got: ${ddlRes.stderr}`);
    }

    // R08: Provision OWNER via interactive TTY, sign in with TOTP
    logStep('R08: Provisioning OWNER via dist/provision-owner.cjs with real PTY...');
    const ownerEmail = `owner.r08.${Date.now()}@office.test`;
    const ownerPass = `R08OwnerPass!${crypto.randomBytes(6).toString('hex')}`;
    const { totpSecret } = await provisionOwnerInteractive({
      composeArgs: composeBaseArgs,
      env: composeEnv,
      name: 'الأستاذ أحمد المالك التجريبي',
      email: ownerEmail,
      password: ownerPass,
    });

    const jar = new Map();
    const signInRes = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl },
      body: JSON.stringify({ email: ownerEmail, password: ownerPass }),
    });
    if (!signInRes.ok) throw new Error(`Sign-in failed (${signInRes.status}): ${await signInRes.text()}`);
    parseSetCookies(signInRes, jar);

    const totpRes = await fetch(`${baseUrl}/api/auth/two-factor/verify-totp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: cookieHeader(jar) },
      body: JSON.stringify({ code: computeTotp(totpSecret) }),
    });
    if (!totpRes.ok) throw new Error(`TOTP verify failed (${totpRes.status}): ${await totpRes.text()}`);
    parseSetCookies(totpRes, jar);

    const opsStatusB = await (
      await fetch(`${baseUrl}/api/operations/status`, {
        headers: { Origin: baseUrl, Cookie: cookieHeader(jar) },
      })
    ).json();
    if (opsStatusB.releaseVersion !== releaseB.versionLabel) {
      throw new Error(`Expected Release B releaseVersion=${releaseB.versionLabel}, got ${opsStatusB.releaseVersion}`);
    }
    const readyPolicyB = await (await fetch(`${baseUrl}/api/health/ready`)).json();
    if (typeof readyPolicyB?.checks?.disk?.warnPercent !== 'number') {
      throw new Error(`Expected Release B /api/health/ready to emit checks.disk.warnPercent, got ${JSON.stringify(readyPolicyB)}`);
    }

    // R04: Parse documented JSON examples directly from ops/runbooks/operations-upgrade-rollback.md
    logStep('R04: Testing runbook backup marker examples on read-only ops mount across /api/health/ready, /api/operations/status, SSR & runHealthCheck...');
    const runbookExamples = parseRunbookBackupMarkerExamples(fs.readFileSync(RUNBOOK_PATH, 'utf8'));
    const writeMarkerInVolume = (payloadObj) => {
      const jsonStr = JSON.stringify(payloadObj);
      runCmd('docker', [
        'run',
        '--rm',
        '--user',
        '10001:10001',
        '--entrypoint',
        'node',
        '-v',
        `${PROJECT_NAME}_lawoffice_ops:/var/lib/lawoffice/ops`,
        releaseB.tag,
        '-e',
        `require('fs').writeFileSync('/var/lib/lawoffice/ops/backup-status.json', ${JSON.stringify(jsonStr)}, 'utf8')`,
      ]);
    };

    const kvState = { value: null };
    const r04Missing = await runHealthProbeAgainstApp(baseUrl, kvState);
    if (r04Missing.readyJson?.checks?.backup?.reasonCode !== 'MARKER_MISSING') {
      throw new Error(`R04 expected MARKER_MISSING, got ${JSON.stringify(r04Missing.readyJson)}`);
    }
    if (!r04Missing.monitorResult.components.includes('backup:unknown')) {
      throw new Error(`R04 expected backup:unknown from runHealthCheck, got ${JSON.stringify(r04Missing.monitorResult)}`);
    }

    const nowIso = new Date().toISOString();
    const successDoc = {
      ...runbookExamples.success,
      lastAttemptAt: nowIso,
      lastHealthyBackupAt: nowIso,
    };
    writeMarkerInVolume(successDoc);
    const r04Ok = await runHealthProbeAgainstApp(baseUrl, kvState);
    if (r04Ok.readyJson?.checks?.backup?.reasonCode !== 'OK' || !r04Ok.monitorResult.ok) {
      throw new Error(`R04 expected OK/healthy, got ${JSON.stringify(r04Ok)}`);
    }
    const ssrOkRes = await fetch(`${baseUrl}/settings/operations`, {
      headers: { Origin: baseUrl, Cookie: cookieHeader(jar) },
    });
    if (ssrOkRes.status !== 200) throw new Error(`R04 SSR /settings/operations returned ${ssrOkRes.status}`);

    const failedWithHealthyDoc = {
      ...runbookExamples.failedWithHealthy,
      lastAttemptAt: nowIso,
      lastHealthyBackupAt: nowIso,
    };
    writeMarkerInVolume(failedWithHealthyDoc);
    const r04Failed = await runHealthProbeAgainstApp(baseUrl, kvState);
    if (
      r04Failed.readyJson?.checks?.backup?.reasonCode !== 'LAST_ATTEMPT_FAILED' ||
      !r04Failed.monitorResult.components.includes('backup:failed')
    ) {
      throw new Error(`R04 expected LAST_ATTEMPT_FAILED, got ${JSON.stringify(r04Failed)}`);
    }
    const opsFailed = await (
      await fetch(`${baseUrl}/api/operations/status`, {
        headers: { Origin: baseUrl, Cookie: cookieHeader(jar) },
      })
    ).json();
    if (opsFailed.backup?.reasonCode !== 'LAST_ATTEMPT_FAILED') {
      throw new Error(`R04 /api/operations/status expected LAST_ATTEMPT_FAILED, got ${JSON.stringify(opsFailed.backup)}`);
    }

    const failedNoHealthyDoc = {
      ...runbookExamples.failedNoHealthy,
      lastAttemptStatus: 'SUCCESS',
      lastAttemptAt: nowIso,
    };
    writeMarkerInVolume(failedNoHealthyDoc);
    const r04NoHealthy = await runHealthProbeAgainstApp(baseUrl, kvState);
    if (r04NoHealthy.readyJson?.checks?.backup?.reasonCode !== 'NO_HEALTHY_BACKUP') {
      throw new Error(`R04 expected NO_HEALTHY_BACKUP, got ${JSON.stringify(r04NoHealthy.readyJson)}`);
    }

    writeMarkerInVolume({ ...failedWithHealthyDoc, lastAttemptStatus: 'failed' });
    const r04Lowercase = await runHealthProbeAgainstApp(baseUrl, kvState);
    if (
      r04Lowercase.readyJson?.checks?.backup?.reasonCode !== 'MARKER_INVALID' ||
      !r04Lowercase.monitorResult.components.includes('backup:invalid')
    ) {
      throw new Error(`R04 lowercase negative control expected MARKER_INVALID, got ${JSON.stringify(r04Lowercase)}`);
    }

    writeMarkerInVolume(successDoc);
    const r04Recovered = await runHealthProbeAgainstApp(baseUrl, kvState);
    if (r04Recovered.readyJson?.checks?.backup?.reasonCode !== 'OK' || !r04Recovered.monitorResult.ok) {
      throw new Error(`R04 expected recovery OK, got ${JSON.stringify(r04Recovered)}`);
    }

    // Seed synthetic Arabic party + matter + court + proceeding + hearing
    const partyId = crypto.randomUUID();
    const matterId = crypto.randomUUID();
    const courtId = crypto.randomUUID();
    const proceedingId = crypto.randomUUID();
    const hearingId = crypto.randomUUID();
    const todayIso = new Date().toISOString().slice(0, 10);
    const seedSql = `
      INSERT INTO "party" (id, kind, name, "nameNormalized", "createdById", "updatedById", "createdAt", "updatedAt")
      SELECT '${partyId}', 'PERSON', 'أحمد محمود التجريبي', 'احمد محمود التجريبي', id, id, NOW(), NOW() FROM "user" WHERE email='${ownerEmail}';
      INSERT INTO "matter" (id, "fileCode", title, "titleNormalized", kind, "createdById", "updatedById", "createdAt", "updatedAt")
      SELECT '${matterId}', 'R08-2026-01', 'دعوى تعويض تجريبية R08', 'دعوى تعويض تجريبية r08', 'LITIGATION', id, id, NOW(), NOW() FROM "user" WHERE email='${ownerEmail}';
      INSERT INTO "matter_party" (id, "matterId", "partyId", role, "createdById", "updatedById", "createdAt", "updatedAt")
      SELECT '${crypto.randomUUID()}', '${matterId}', '${partyId}', 'CLIENT', id, id, NOW(), NOW() FROM "user" WHERE email='${ownerEmail}';
      INSERT INTO "court" (id, name, "nameNormalized", "createdById", "updatedById", "createdAt", "updatedAt")
      SELECT '${courtId}', 'محكمة القاهرة الابتدائية', 'محكمة القاهرة الابتدائية', id, id, NOW(), NOW() FROM "user" WHERE email='${ownerEmail}';
      INSERT INTO "proceeding" (id, "matterId", "courtId", instance, "numberText", "yearLabel", status, "createdById", "updatedById", "createdAt", "updatedAt")
      SELECT '${proceedingId}', '${matterId}', '${courtId}', 'FIRST_INSTANCE', '1234', '2026', 'ACTIVE', id, id, NOW(), NOW() FROM "user" WHERE email='${ownerEmail}';
      INSERT INTO "hearing" (id, proceeding_id, hearing_date, hearing_time, status, created_by_id, updated_by_id, created_at, updated_at)
      SELECT '${hearingId}', '${proceedingId}', '${todayIso}', '09:30', 'SCHEDULED', id, id, NOW(), NOW() FROM "user" WHERE email='${ownerEmail}';
    `;
    dc(['exec', '-T', 'postgres', 'psql', '-U', 'lawoffice_owner', '-d', 'lawoffice_prod', '-c', seedSql]);

    const eligibleRows = dc([
      'exec',
      '-T',
      'postgres',
      'psql',
      '-U',
      'lawoffice_owner',
      '-d',
      'lawoffice_prod',
      '-At',
      '-c',
      `SELECT COUNT(*) || '|' || MIN(m."fileCode") FROM "hearing" h JOIN "proceeding" p ON p.id = h.proceeding_id JOIN "matter" m ON m.id = p."matterId" WHERE m.id = '${matterId}' AND h.hearing_date >= '${todayIso}' AND h.hearing_date <= '${todayIso}';`,
    ]).stdout.trim();
    if (eligibleRows !== '1|R08-2026-01') {
      throw new Error(`HEARING_LIST fixture eligibility check failed: got "${eligibleRows}"`);
    }

    // Upload private PDF via HTTP (T18-TC-03 on release stack)
    const uploadPdfBytes = Buffer.from(
      '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Marker (R08 synthetic legal brief) >>\nendobj\n\ntrailer\n<< /Root 1 0 R >>\nstartxref\n9\n%%EOF\n',
      'ascii'
    );
    const uploadSha256 = crypto.createHash('sha256').update(uploadPdfBytes).digest('hex');
    const beginUpRes = await fetch(`${baseUrl}/api/documents/uploads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: cookieHeader(jar) },
      body: JSON.stringify({
        title: 'مذكرة R08 التجريبية',
        documentType: 'MEMORANDUM',
        matterId,
        originalFilename: 'r08-brief.pdf',
        declaredMime: 'application/pdf',
        expectedSizeBytes: uploadPdfBytes.length,
        idempotencyKey: crypto.randomUUID(),
      }),
    });
    if (beginUpRes.status !== 201) throw new Error(`Upload begin failed: ${beginUpRes.status} ${await beginUpRes.text()}`);
    const attemptId = (await beginUpRes.json()).data.id;
    const putUpRes = await fetch(`${baseUrl}/api/documents/uploads/${attemptId}/content`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/pdf', Origin: baseUrl, Cookie: cookieHeader(jar) },
      body: uploadPdfBytes,
    });
    if (putUpRes.status !== 200) throw new Error(`Upload PUT failed: ${putUpRes.status}`);
    const finUpRes = await fetch(`${baseUrl}/api/documents/uploads/${attemptId}/finalize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: cookieHeader(jar) },
      body: JSON.stringify({}),
    });
    if (finUpRes.status !== 200) throw new Error(`Upload finalize failed: ${finUpRes.status} ${await finUpRes.text()}`);
    const uploadedDocId = (await finUpRes.json()).data.id;

    // Enqueue HEARING_LIST PDF export and wait for worker container to complete it
    const enqueueExport = async (targetMatterId = matterId) => {
      const idempotencyKey = crypto.randomUUID();
      const res = await fetch(`${baseUrl}/api/exports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: cookieHeader(jar) },
        body: JSON.stringify({
          reportType: 'HEARING_LIST',
          format: 'PDF',
          dateFrom: todayIso,
          dateTo: todayIso,
          matterId: targetMatterId,
          idempotencyKey,
        }),
      });
      if (res.status !== 202) throw new Error(`Export enqueue failed (${res.status}): ${await res.text()}`);
      return (await res.json()).job.id;
    };

    const inspectExportCompletion = (exportJobId, downloadedBuf) => {
      const jobSql = `SELECT json_build_object('id', id, 'status', status, 'storageKey', storage_key, 'sha256', sha256) FROM "export_job" WHERE id='${exportJobId}';`;
      const runSql = `SELECT json_build_object('id', id, 'status', status, 'attemptCount', attempt_count) FROM "job_run" WHERE source_type='ExportJob' AND source_id='${exportJobId}' ORDER BY created_at DESC LIMIT 1;`;
      const auditSql = `SELECT COALESCE(json_agg(json_build_object('id', id, 'action', action)), '[]'::json) FROM "audit_event" WHERE "entityType"='ExportJob' AND "entityId"='${exportJobId}' AND action='COMPLETE_EXPORT';`;

      const jobRow = JSON.parse(dc(['exec', '-T', 'postgres', 'psql', '-U', 'lawoffice_owner', '-d', 'lawoffice_prod', '-At', '-c', jobSql]).stdout.trim());
      const jobRunRow = JSON.parse(dc(['exec', '-T', 'postgres', 'psql', '-U', 'lawoffice_owner', '-d', 'lawoffice_prod', '-At', '-c', runSql]).stdout.trim());
      const completeAuditEvents = JSON.parse(dc(['exec', '-T', 'postgres', 'psql', '-U', 'lawoffice_owner', '-d', 'lawoffice_prod', '-At', '-c', auditSql]).stdout.trim());

      const storageScan = runCmd('docker', [
        'run',
        '--rm',
        '--user',
        '10001:10001',
        '--entrypoint',
        'node',
        '-v',
        `${PROJECT_NAME}_lawoffice_storage:/var/lib/lawoffice/storage:ro`,
        releaseB.tag,
        '-e',
        `const fs=require('fs'),path=require('path'),crypto=require('crypto'); const root='/var/lib/lawoffice/storage/exports/ready'; const files=[]; function walk(d){ if(!fs.existsSync(d)) return; for(const e of fs.readdirSync(d,{withFileTypes:true})){ const p=path.join(d,e.name); if(e.isDirectory()) walk(p); else if(e.isFile()&&e.name.startsWith('${exportJobId}-')) files.push({relativePath:path.relative(root,p).replace(/\\\\/g,'/'),sha256:crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex')}); } } walk(root); console.log(JSON.stringify(files));`,
      ]);
      const matchingStorageFiles = JSON.parse(storageScan.stdout.trim());
      const downloadedSha256 = crypto.createHash('sha256').update(downloadedBuf).digest('hex');

      return {
        jobRow,
        jobRunRow,
        completeAuditEvents,
        matchingStorageFiles,
        downloadedSha256,
        verified: verifySingleExportCompletion({
          exportJobId,
          jobRow,
          jobRunRow,
          completeAuditEvents,
          matchingStorageFiles,
          downloadedSha256,
        }),
      };
    };

    const waitForExport = async (jobId) => {
      const deadline = Date.now() + 90_000;
      while (Date.now() < deadline) {
        const res = await fetch(`${baseUrl}/api/exports/${jobId}`, {
          headers: { Origin: baseUrl, Cookie: cookieHeader(jar) },
        });
        if (res.ok) {
          const data = await res.json();
          if (data.job?.status === 'READY') return data.job;
          if (data.job?.status === 'FAILED') throw new Error(`Export job ${jobId} failed: ${JSON.stringify(data.job)}`);
        }
        await new Promise((r) => setTimeout(r, 1500));
      }
      throw new Error(`Timed out waiting for export job ${jobId}`);
    };

    const exportId1 = await enqueueExport();
    const statsDuringExport = runCmd('docker', ['stats', '--no-stream', '--format', '{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}']);
    logStep(`Docker stats during PDF export workload:\n${statsDuringExport.stdout.trim()}`);

    await waitForExport(exportId1);
    const dlExport1 = await fetch(`${baseUrl}/api/exports/${exportId1}/download`, {
      headers: { Origin: baseUrl, Cookie: cookieHeader(jar) },
    });
    if (dlExport1.status !== 200) throw new Error(`Export download failed: ${dlExport1.status}`);
    const pdfBuf1 = Buffer.from(await dlExport1.arrayBuffer());
    verifyPdfContent(pdfBuf1, {
      expectedIdentifiers: ['R08-2026-01'],
      expectedArabicTokens: ['كشف الجلسات', 'القاهرة', 'تعويض', 'أحمد'],
    });
    logStep(`Verified real worker PDF export (${pdfBuf1.length} bytes, NotoSansArabic + ToUnicode + Arabic/LTR content).`);

    // Wrong-content negative control: seed second matter R08-OTHER-99 and verify cross-mismatch throws
    const otherMatterId = crypto.randomUUID();
    const otherCourtId = crypto.randomUUID();
    const otherProcId = crypto.randomUUID();
    const otherHearingId = crypto.randomUUID();
    const otherSeedSql = `
      INSERT INTO "matter" (id, "fileCode", title, "titleNormalized", kind, "createdById", "updatedById", "createdAt", "updatedAt")
      SELECT '${otherMatterId}', 'R08-OTHER-99', 'دعوى إيجار مغايرة', 'دعوى ايجار مغايرة', 'LITIGATION', id, id, NOW(), NOW() FROM "user" WHERE email='${ownerEmail}';
      INSERT INTO "matter_party" (id, "matterId", "partyId", role, "createdById", "updatedById", "createdAt", "updatedAt")
      SELECT '${crypto.randomUUID()}', '${otherMatterId}', '${partyId}', 'CLIENT', id, id, NOW(), NOW() FROM "user" WHERE email='${ownerEmail}';
      INSERT INTO "court" (id, name, "nameNormalized", "createdById", "updatedById", "createdAt", "updatedAt")
      SELECT '${otherCourtId}', 'محكمة الإسكندرية الابتدائية', 'محكمة الاسكندرية الابتدائية', id, id, NOW(), NOW() FROM "user" WHERE email='${ownerEmail}';
      INSERT INTO "proceeding" (id, "matterId", "courtId", instance, "numberText", "yearLabel", status, "createdById", "updatedById", "createdAt", "updatedAt")
      SELECT '${otherProcId}', '${otherMatterId}', '${otherCourtId}', 'FIRST_INSTANCE', '9999', '2026', 'ACTIVE', id, id, NOW(), NOW() FROM "user" WHERE email='${ownerEmail}';
      INSERT INTO "hearing" (id, proceeding_id, hearing_date, hearing_time, status, created_by_id, updated_by_id, created_at, updated_at)
      SELECT '${otherHearingId}', '${otherProcId}', '${todayIso}', '11:00', 'SCHEDULED', id, id, NOW(), NOW() FROM "user" WHERE email='${ownerEmail}';
    `;
    dc(['exec', '-T', 'postgres', 'psql', '-U', 'lawoffice_owner', '-d', 'lawoffice_prod', '-c', otherSeedSql]);
    const otherExportId = await enqueueExport(otherMatterId);
    await waitForExport(otherExportId);
    const otherPdfBuf = Buffer.from(
      await (
        await fetch(`${baseUrl}/api/exports/${otherExportId}/download`, {
          headers: { Origin: baseUrl, Cookie: cookieHeader(jar) },
        })
      ).arrayBuffer()
    );
    verifyPdfContent(otherPdfBuf, {
      expectedIdentifiers: ['R08-OTHER-99'],
      expectedArabicTokens: ['إيجار', 'الإسكندرية'],
    });
    let wrongContentThrew = false;
    try {
      verifyPdfContent(otherPdfBuf, {
        expectedIdentifiers: ['R08-2026-01'],
        expectedArabicTokens: ['دعوى تعويض تجريبية', 'القاهرة'],
      });
    } catch {
      wrongContentThrew = true;
    }
    if (!wrongContentThrew) {
      throw new Error('Wrong-content PDF negative control FAILED: verifyPdfContent did not throw for R08-OTHER-99 checked against R08-2026-01');
    }

    // Fault 1: stop postgres -> 503 ready / 200 live / RestartCount == 0 -> start postgres -> 200 ready
    logStep('Fault 1: stopping postgres...');
    dc(['stop', 'postgres']);
    await waitForHttp(`${baseUrl}/api/health/ready`, 503, 30_000);
    const liveDuringOutage = await fetch(`${baseUrl}/api/health/live`);
    if (liveDuringOutage.status !== 200) throw new Error(`Expected 200 live during outage, got ${liveDuringOutage.status}`);
    const restartCount = runCmd('docker', ['inspect', '-f', '{{.RestartCount}}', `${PROJECT_NAME}-app-1`]).stdout.trim();
    if (restartCount !== '0') throw new Error(`Expected app RestartCount=0, got ${restartCount}`);
    dc(['start', 'postgres']);
    await waitForHttp(`${baseUrl}/api/health/ready`, 200, 60_000);

    // Fault 2: Natural stale heartbeat (NO SQL backdate!) + negative control + queued export during outage
    logStep('Fault 2: recording T0 lastPollAt, stopping worker, waiting naturally (>8s) for stale heartbeat...');
    const t0Str = dc(['exec', '-T', 'postgres', 'psql', '-U', 'lawoffice_owner', '-d', 'lawoffice_prod', '-At', '-c', "SELECT last_poll_at FROM worker_heartbeat WHERE id='reminder-worker';"]).stdout.trim();
    const t0Ms = Date.parse(t0Str);
    dc(['stop', 'worker']);

    let staleObserved = false;
    const staleDeadline = Date.now() + 25_000;
    while (Date.now() < staleDeadline) {
      const r = await (await fetch(`${baseUrl}/api/health/ready`)).json();
      if (r?.checks?.worker?.status === 'stale') {
        staleObserved = true;
        break;
      }
      await new Promise((res) => setTimeout(res, 1500));
    }
    if (!staleObserved) throw new Error('Fault 2 FAILED: worker did not naturally transition to stale');

    const negRes = await fetch(`${baseUrl}/api/health/ready`);
    const negBody = await negRes.json();
    if (validateReadinessPayload(negRes.status, negBody).ok !== false) {
      throw new Error('Negative control FAILED: validateReadinessPayload accepted stale worker as ok');
    }

    // Queue a second PDF export while worker is stopped; wait 500ms and assert it stays QUEUED
    const exportId2 = await enqueueExport();
    await new Promise((r) => setTimeout(r, 500));
    const queuedCheckRes = await fetch(`${baseUrl}/api/exports/${exportId2}`, {
      headers: { Origin: baseUrl, Cookie: cookieHeader(jar) },
    });
    const queuedCheckBody = await queuedCheckRes.json();
    if (queuedCheckBody?.job?.status !== 'QUEUED') {
      throw new Error(`Fault 2 FAILED: expected queued exportId2 to stay QUEUED while worker stopped, got ${JSON.stringify(queuedCheckBody)}`);
    }

    dc(['start', 'worker']);

    const completedJob2 = await waitForExport(exportId2);
    if (completedJob2.status !== 'READY') {
      throw new Error(`Fault 2 FAILED: expected READY status for exportId2, got ${completedJob2.status}`);
    }
    const t1Str = dc(['exec', '-T', 'postgres', 'psql', '-U', 'lawoffice_owner', '-d', 'lawoffice_prod', '-At', '-c', "SELECT last_poll_at FROM worker_heartbeat WHERE id='reminder-worker';"]).stdout.trim();
    const t1Ms = Date.parse(t1Str);
    if (!(t1Ms > t0Ms)) {
      throw new Error(`Fault 2 FAILED: expected strictly newer lastPollAt (${t1Str} > ${t0Str})`);
    }
    const postRecovery = await (await fetch(`${baseUrl}/api/health/ready`)).json();
    if (postRecovery?.checks?.worker?.status !== 'healthy') {
      throw new Error(`Fault 2 FAILED: worker not healthy after restart: ${JSON.stringify(postRecovery)}`);
    }
    const dlExport2 = await fetch(`${baseUrl}/api/exports/${exportId2}/download`, {
      headers: { Origin: baseUrl, Cookie: cookieHeader(jar) },
    });
    const pdfBuf2 = Buffer.from(await dlExport2.arrayBuffer());
    verifyPdfContent(pdfBuf2, {
      expectedIdentifiers: ['R08-2026-01'],
      expectedArabicTokens: ['كشف الجلسات', 'القاهرة', 'تعويض', 'أحمد'],
    });
    const snap1 = inspectExportCompletion(exportId2, pdfBuf2);

    // Wait for subsequent natural poll (t2 > t1) and re-verify single completion
    let t2Ms = t1Ms;
    const t2Deadline = Date.now() + 15_000;
    while (Date.now() < t2Deadline) {
      const s = dc(['exec', '-T', 'postgres', 'psql', '-U', 'lawoffice_owner', '-d', 'lawoffice_prod', '-At', '-c', "SELECT last_poll_at FROM worker_heartbeat WHERE id='reminder-worker';"]).stdout.trim();
      if (Date.parse(s) > t1Ms) {
        t2Ms = Date.parse(s);
        break;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (!(t2Ms > t1Ms)) throw new Error('Fault 2 FAILED: worker did not advance to t2 > t1');
    inspectExportCompletion(exportId2, pdfBuf2);

    // Restart worker and verify t3 > t2 + single completion
    dc(['restart', 'worker']);
    let t3Ms = t2Ms;
    const t3Deadline = Date.now() + 20_000;
    while (Date.now() < t3Deadline) {
      const s = dc(['exec', '-T', 'postgres', 'psql', '-U', 'lawoffice_owner', '-d', 'lawoffice_prod', '-At', '-c', "SELECT last_poll_at FROM worker_heartbeat WHERE id='reminder-worker';"]).stdout.trim();
      if (Date.parse(s) > t2Ms) {
        t3Ms = Date.parse(s);
        break;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (!(t3Ms > t2Ms)) throw new Error('Fault 2 FAILED: worker did not advance to t3 > t2 after restart');
    inspectExportCompletion(exportId2, pdfBuf2);

    // Duplicate-detector negative controls
    let dupEventThrew = false;
    try {
      verifySingleExportCompletion({
        exportJobId: exportId2,
        jobRow: snap1.jobRow,
        jobRunRow: snap1.jobRunRow,
        completeAuditEvents: [{ id: 'a1' }, { id: 'a2' }],
        matchingStorageFiles: snap1.matchingStorageFiles,
        downloadedSha256: snap1.downloadedSha256,
      });
    } catch (e) {
      if (String(e).includes('DUPLICATE_COMPLETION_EVENT')) dupEventThrew = true;
    }
    if (!dupEventThrew) throw new Error('Duplicate completion event negative control failed to throw');

    let dupFileThrew = false;
    try {
      verifySingleExportCompletion({
        exportJobId: exportId2,
        jobRow: snap1.jobRow,
        jobRunRow: snap1.jobRunRow,
        completeAuditEvents: snap1.completeAuditEvents,
        matchingStorageFiles: [snap1.matchingStorageFiles[0], { ...snap1.matchingStorageFiles[0], relativePath: 'e/2026/12/dup.pdf' }],
        downloadedSha256: snap1.downloadedSha256,
      });
    } catch (e) {
      if (String(e).includes('DUPLICATE_EXPORT_ARTIFACT')) dupFileThrew = true;
    }
    if (!dupFileThrew) throw new Error('Duplicate export artifact negative control failed to throw');

    // Fault 3: Recreate app + worker -> verify DB matter row, uploaded document SHA-256 on storage, and HTTP download match
    logStep('Fault 3: recreating app and worker against existing volumes...');
    dc(['up', '-d', '--no-build', '--force-recreate', '--no-deps', 'app', 'worker']);
    await waitForHttp(`${baseUrl}/api/health/ready`, 200, 60_000);

    const matterCount = dc(['exec', '-T', 'postgres', 'psql', '-U', 'lawoffice_owner', '-d', 'lawoffice_prod', '-At', '-c', `SELECT COUNT(*) FROM "matter" WHERE id='${matterId}';`]).stdout.trim();
    if (matterCount !== '1') throw new Error(`Fault 3 FAILED: expected persisted matter row, got ${matterCount}`);

    const dlDocRes = await fetch(`${baseUrl}/api/documents/${uploadedDocId}/content`, {
      headers: { Origin: baseUrl, Cookie: cookieHeader(jar) },
    });
    if (dlDocRes.status !== 200) throw new Error(`Fault 3 FAILED: document download returned ${dlDocRes.status}`);
    const dlDocSha256 = crypto.createHash('sha256').update(Buffer.from(await dlDocRes.arrayBuffer())).digest('hex');
    if (dlDocSha256 !== uploadSha256) {
      throw new Error(`Fault 3 FAILED: document SHA-256 mismatch (${dlDocSha256} vs ${uploadSha256})`);
    }

    // R08 B -> A -> B compatibility check & real rollback/forward transition
    logStep('R08: Checking schema compatibility with Release A and executing B -> A -> B transition...');
    const appliedMigrationRows = dc([
      'exec',
      '-T',
      'postgres',
      'psql',
      '-U',
      'lawoffice_owner',
      '-d',
      'lawoffice_prod',
      '-At',
      '-c',
      'SELECT migration_name || \'|\' || checksum FROM "_prisma_migrations" WHERE finished_at IS NOT NULL ORDER BY migration_name;',
    ])
      .stdout.trim()
      .split(/\r?\n/)
      .filter(Boolean);
    const appliedMigrations = appliedMigrationRows.map((row) => {
      const [name, checksum] = row.split('|');
      if (!name || !checksum) {
        throw new Error(`R08 compatibility check FAILED: malformed _prisma_migrations row "${row}"`);
      }
      return { name, checksum };
    });

    const migrationCompatibility = verifyMigrationCompatibility({
      baselineInfo,
      appliedMigrations,
      allowedForwardSafeMigrations: REVIEWED_FORWARD_SAFE_MIGRATIONS,
      repoRoot: REPO_ROOT,
    });

    let absentMigThrew = false;
    try {
      verifyMigrationCompatibility({
        baselineInfo,
        appliedMigrations: [
          ...appliedMigrations,
          { name: '20990101000100_candidate_only', checksum: '0'.repeat(64) },
        ],
      });
    } catch (err) {
      if (String(err).includes('INCOMPATIBLE_MIGRATION_ABSENT')) {
        absentMigThrew = true;
      }
    }
    if (!absentMigThrew) {
      throw new Error('R08 negative control FAILED: verifyMigrationCompatibility did not throw INCOMPATIBLE_MIGRATION_ABSENT');
    }

    let checksumMigThrew = false;
    try {
      const tamperedFirst = {
        ...appliedMigrations[0],
        checksum: appliedMigrations[0].checksum === 'a'.repeat(64) ? 'b'.repeat(64) : 'a'.repeat(64),
      };
      verifyMigrationCompatibility({
        baselineInfo,
        appliedMigrations: [tamperedFirst, ...appliedMigrations.slice(1)],
      });
    } catch (err) {
      if (String(err).includes('INCOMPATIBLE_MIGRATION_CHECKSUM')) {
        checksumMigThrew = true;
      }
    }
    if (!checksumMigThrew) {
      throw new Error('R08 negative control FAILED: verifyMigrationCompatibility did not throw INCOMPATIBLE_MIGRATION_CHECKSUM');
    }

    let aliasMigThrew = false;
    try {
      verifyMigrationCompatibility({
        baselineInfo: {
          ...baselineInfo,
          migrations: [
            ...baselineInfo.migrations,
            { ...baselineInfo.migrations[0], name: '20990101000100_candidate_only' },
          ],
        },
        appliedMigrations: [
          ...appliedMigrations,
          { name: '20990101000100_candidate_only', checksum: appliedMigrations[0].checksum },
        ],
      });
    } catch (err) {
      if (
        /DUPLICATE_BASELINE_MIGRATION_PATH|BASELINE_MIGRATION_NAME_PATH_MISMATCH|INCOMPATIBLE_MIGRATION_ABSENT/.test(
          String(err)
        )
      ) {
        aliasMigThrew = true;
      }
    }
    if (!aliasMigThrew) {
      throw new Error('R08 negative control FAILED: verifyMigrationCompatibility did not reject aliased candidate-only migration');
    }

    // B -> A
    const envA = {
      ...composeEnv,
      LAWOFFICE_RUNTIME_IMAGE: releaseA.tag,
      APP_RELEASE_VERSION: releaseA.versionLabel,
      GIT_REVISION: releaseA.gitRevision,
    };
    const tBeforeA = Date.parse(
      dc(['exec', '-T', 'postgres', 'psql', '-U', 'lawoffice_owner', '-d', 'lawoffice_prod', '-At', '-c', "SELECT last_poll_at FROM worker_heartbeat WHERE id='reminder-worker';"]).stdout.trim()
    );
    dc(['up', '-d', '--no-build', '--force-recreate', '--no-deps', 'app', 'worker'], { env: envA });
    await waitForHttp(`${baseUrl}/api/health/ready`, 200, 60_000);

    const containersA = {};
    for (const svc of ['app', 'worker']) {
      const img = runCmd('docker', ['inspect', '-f', '{{.Image}}', `${PROJECT_NAME}-${svc}-1`]).stdout.trim();
      if (img !== releaseA.imageId) throw new Error(`B->A FAILED: ${svc} image=${img}, expected ${releaseA.imageId}`);
      containersA[svc] = img;
    }
    const opsStatusA = await (
      await fetch(`${baseUrl}/api/operations/status`, {
        headers: { Origin: baseUrl, Cookie: cookieHeader(jar) },
      })
    ).json();
    if (opsStatusA.releaseVersion !== releaseA.versionLabel) {
      throw new Error(`B->A FAILED: expected releaseVersion=${releaseA.versionLabel}, got ${opsStatusA.releaseVersion}`);
    }
    const readyA = await (await fetch(`${baseUrl}/api/health/ready`)).json();
    if (readyA?.checks?.disk?.warnPercent !== undefined) {
      throw new Error(`B->A FAILED: Release A unexpectedly emitted B-only warnPercent: ${JSON.stringify(readyA)}`);
    }
    let hbAdvancedA = false;
    for (let i = 0; i < 10; i++) {
      const cur = Date.parse(
        dc(['exec', '-T', 'postgres', 'psql', '-U', 'lawoffice_owner', '-d', 'lawoffice_prod', '-At', '-c', "SELECT last_poll_at FROM worker_heartbeat WHERE id='reminder-worker';"]).stdout.trim()
      );
      if (cur > tBeforeA) {
        hbAdvancedA = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (!hbAdvancedA) throw new Error('B->A FAILED: worker heartbeat did not advance on Release A');
    const docShaA = crypto.createHash('sha256').update(
      Buffer.from(
        await (
          await fetch(`${baseUrl}/api/documents/${uploadedDocId}/content`, {
            headers: { Origin: baseUrl, Cookie: cookieHeader(jar) },
          })
        ).arrayBuffer()
      )
    ).digest('hex');
    if (docShaA !== uploadSha256) throw new Error('B->A FAILED: document SHA-256 mismatch');

    // A -> B
    const tBeforeB = Date.parse(
      dc(['exec', '-T', 'postgres', 'psql', '-U', 'lawoffice_owner', '-d', 'lawoffice_prod', '-At', '-c', "SELECT last_poll_at FROM worker_heartbeat WHERE id='reminder-worker';"]).stdout.trim()
    );
    dc(['up', '-d', '--no-build', '--force-recreate', '--no-deps', 'app', 'worker'], { env: composeEnv });
    await waitForHttp(`${baseUrl}/api/health/ready`, 200, 60_000);

    const containersB2 = {};
    for (const svc of ['app', 'worker']) {
      const img = runCmd('docker', ['inspect', '-f', '{{.Image}}', `${PROJECT_NAME}-${svc}-1`]).stdout.trim();
      if (img !== releaseB.imageId) throw new Error(`A->B FAILED: ${svc} image=${img}, expected ${releaseB.imageId}`);
      containersB2[svc] = img;
    }
    const opsStatusB2 = await (
      await fetch(`${baseUrl}/api/operations/status`, {
        headers: { Origin: baseUrl, Cookie: cookieHeader(jar) },
      })
    ).json();
    if (opsStatusB2.releaseVersion !== releaseB.versionLabel) {
      throw new Error(`A->B FAILED: expected releaseVersion=${releaseB.versionLabel}, got ${opsStatusB2.releaseVersion}`);
    }
    const readyB2 = await (await fetch(`${baseUrl}/api/health/ready`)).json();
    if (typeof readyB2?.checks?.disk?.warnPercent !== 'number') {
      throw new Error(`A->B FAILED: expected warnPercent on Release B, got ${JSON.stringify(readyB2)}`);
    }
    let hbAdvancedB = false;
    for (let i = 0; i < 10; i++) {
      const cur = Date.parse(
        dc(['exec', '-T', 'postgres', 'psql', '-U', 'lawoffice_owner', '-d', 'lawoffice_prod', '-At', '-c', "SELECT last_poll_at FROM worker_heartbeat WHERE id='reminder-worker';"]).stdout.trim()
      );
      if (cur > tBeforeB) {
        hbAdvancedB = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    if (!hbAdvancedB) throw new Error('A->B FAILED: worker heartbeat did not advance on Release B');
    const docShaB = crypto.createHash('sha256').update(
      Buffer.from(
        await (
          await fetch(`${baseUrl}/api/documents/${uploadedDocId}/content`, {
            headers: { Origin: baseUrl, Cookie: cookieHeader(jar) },
          })
        ).arrayBuffer()
      )
    ).digest('hex');
    if (docShaB !== uploadSha256) throw new Error('A->B FAILED: document SHA-256 mismatch');

    const transitionSummary = {
      platform: TARGET_PLATFORM,
      baselineProvenance: {
        baselineId: baselineInfo.baselineId,
        sourceKind: baselineInfo.sourceKind,
        manifestPath: path.relative(REPO_ROOT, baselineInfo.manifestPath).split(path.sep).join('/'),
        archiveSha256: baselineInfo.archiveSha256,
        fileCount: baselineInfo.fileCount,
        extractedFromCommit: baselineInfo.extractedFromCommit,
        commitTreeHash: baselineInfo.commitTreeHash,
        pinVerified: baselineInfo.pinVerified,
      },
      migrationCompatibility,
      releaseA,
      releaseB,
      containersB1,
      containersA,
      containersB2,
      transitions: ['initial:B', 'rollback:B->A', 'forward:A->B'],
      singleCompletionExportId: exportId2,
      uploadSha256Verified: true,
    };
    logStep(`RELEASE_TRANSITION_SUMMARY ${JSON.stringify(transitionSummary)}`);
    logStep('ALL T18 COMPOSE CHECKS (R01, R02, R04, R08) PASSED.');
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
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  process.stderr.write(`[verify-t18-compose] FAILED: ${err instanceof Error ? err.stack || err.message : String(err)}\n`);
  process.exit(1);
});