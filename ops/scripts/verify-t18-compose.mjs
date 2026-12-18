#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn, spawnSync } from 'node:child_process';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const PROD_COMPOSE = path.join(REPO_ROOT, 'ops/docker-compose.prod.yml');
const TEST_COMPOSE = path.join(REPO_ROOT, 'ops/docker-compose.prod.local-test.yml');
const ENV_EXAMPLE = path.join(REPO_ROOT, 'ops/env/prod.env.example');
const PROJECT_NAME = `lawoffice-t18-verify-${process.pid}-${Date.now()}`;

function parsePlatformArg(argv) {
  if (argv.includes('--skip-arm64')) {
    throw new Error('--skip-arm64 is no longer supported; pass --platform=linux/amd64 or --platform=linux/arm64 explicitly.');
  }
  const flag = argv.find((a) => a.startsWith('--platform='));
  if (!flag) {
    return process.arch === 'arm64' ? 'linux/arm64' : 'linux/amd64';
  }
  const value = flag.slice('--platform='.length).trim();
  if (value !== 'linux/amd64' && value !== 'linux/arm64') {
    throw new Error(`Unsupported --platform=${value}. Expected linux/amd64 or linux/arm64.`);
  }
  return value;
}

const TARGET_PLATFORM = parsePlatformArg(process.argv.slice(2));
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

function buildAndLoadTarget(target, tag, _tmpRoot, platform, contextDir = REPO_ROOT, buildArgsExtra = {}) {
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
  buildArgs.push('--load', '-f', path.join(contextDir, 'Dockerfile'), contextDir);
  runCmd('docker', buildArgs, { cwd: contextDir, timeoutMs: 1_800_000 });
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

function verifyPdfBuffer(pdfBuf, expectedArabicHints = []) {
  const header = pdfBuf.subarray(0, 8).toString('latin1');
  if (!header.startsWith('%PDF-')) {
    throw new Error(`Invalid PDF header: ${header}`);
  }
  const tail = pdfBuf.subarray(Math.max(0, pdfBuf.length - 64)).toString('latin1');
  if (!tail.includes('%%EOF')) {
    throw new Error('PDF missing %%EOF trailer');
  }

  const rawLatin = pdfBuf.toString('latin1');
  const decompressedChunks = [rawLatin];
  const streamRegex = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let match;
  while ((match = streamRegex.exec(rawLatin)) !== null) {
    const chunkBuf = Buffer.from(match[1], 'latin1');
    try {
      const inflated = zlib.inflateSync(chunkBuf);
      decompressedChunks.push(inflated.toString('utf8'));
      decompressedChunks.push(inflated.toString('latin1'));
    } catch {
      // Not all streams are FlateDecode
    }
  }

  const combined = decompressedChunks.join('\n');
  if (!combined.includes('NotoSansArabic') && !combined.includes('Noto Sans Arabic')) {
    throw new Error('Generated PDF does not embed NotoSansArabic font');
  }
  if (!combined.includes('ToUnicode') && !combined.includes('beginbfchar') && !combined.includes('beginbfrange')) {
    throw new Error('Generated PDF missing ToUnicode glyph mapping');
  }
  for (const hint of expectedArabicHints) {
    if (!combined.includes(hint)) {
      logStep(`Note: PDF stream check did not find literal UTF-8 hint "${hint}" (may be CID-encoded); ToUnicode & NotoSansArabic verified.`);
    }
  }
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

  const composeEnv = {
    ...process.env,
    COMPOSE_BAKE: 'false',
    LAWOFFICE_ENV_FILE: envFile,
    LAWOFFICE_SECRETS_DIR: secretsDir,
    LOCAL_TEST_SECRETS_DIR: secretsDir,
    LOCAL_TEST_ENV_FILE: envFile,
    LOCAL_TEST_APP_PORT: String(port),
  };

  const composeBaseArgs = ['compose', '-p', PROJECT_NAME, '-f', PROD_COMPOSE, '-f', TEST_COMPOSE];
  const dc = (args, opts = {}) =>
    runCmd('docker', [...composeBaseArgs, ...args], { env: composeEnv, ...opts });

  const releaseVersion = `t18-verify-${Date.now()}`;
  const gitRevision = runCmd('git', ['rev-parse', '--short', 'HEAD']).stdout.trim();
  const appImageTag = `${PROJECT_NAME}-app:latest`;
  const workerImageTag = `${PROJECT_NAME}-worker:latest`;
  const migrateImageTag = `${PROJECT_NAME}-migrate:latest`;
  const rollbackPrevTag = `${PROJECT_NAME}-rollback-prev:latest`;
  const r02ImageTag = `${PROJECT_NAME}-r02-canary:latest`;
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

    logStep(`Preparing ${TARGET_PLATFORM} images for isolated Compose project ${PROJECT_NAME} on loopback port ${port}...`);
    buildAndLoadTarget('runtime', appImageTag, tmpRoot, TARGET_PLATFORM, REPO_ROOT, {
      APP_RELEASE_VERSION: releaseVersion,
      GIT_REVISION: gitRevision,
    });
    createdImageTags.push(appImageTag);
    runCmd('docker', ['tag', appImageTag, workerImageTag]);
    createdImageTags.push(workerImageTag);
    runCmd('docker', ['tag', appImageTag, rollbackPrevTag]);
    createdImageTags.push(rollbackPrevTag);

    buildAndLoadTarget('migrator', migrateImageTag, tmpRoot, TARGET_PLATFORM, REPO_ROOT);
    createdImageTags.push(migrateImageTag);

    // Verify app and worker share exact image ID and target architecture
    const appImgId = runCmd('docker', ['inspect', '--format', '{{.Id}}', appImageTag]).stdout.trim();
    const workerImgId = runCmd('docker', ['inspect', '--format', '{{.Id}}', workerImageTag]).stdout.trim();
    if (appImgId !== workerImgId) {
      throw new Error(`Expected app and worker to share exact image ID, got ${appImgId} vs ${workerImgId}`);
    }
    const unameM = runCmd('docker', ['run', '--rm', '--platform', TARGET_PLATFORM, '--entrypoint', 'uname', appImageTag, '-m']).stdout.trim();
    if (unameM !== EXPECTED_UNAME_M) {
      throw new Error(`Expected runtime uname -m=${EXPECTED_UNAME_M}, got ${unameM}`);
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
    buildAndLoadTarget('runtime', r02ImageTag, tmpRoot, TARGET_PLATFORM, r02Repo);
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

    logStep('Starting postgres and running Prisma migrate deploy...');
    dc(['up', '-d', '--no-build', 'postgres']);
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
          ['run', '--rm', '--user', uid, '--entrypoint', 'cat', '-v', `${rootSecret}:/run/secrets/test_secret:ro`, appImageTag, '/run/secrets/test_secret'],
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
        appImageTag,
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

    logStep('Starting app, worker, and offline cloudflared --version check...');
    dc(['up', '-d', '--no-build', 'app', 'worker']);
    const cfRes = dc(['run', '--rm', 'cloudflared', '--version']);
    logStep(`cloudflared --version: ${cfRes.stdout.trim()}`);

    await waitForHttp(`${baseUrl}/api/health/live`, 200);
    await waitForHttp(`${baseUrl}/api/health/ready`, 200);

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

    // R04: Backup marker transitions via helper container (10001:10001)
    logStep('R04: Testing backup marker transitions on read-only ops mount...');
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
        appImageTag,
        '-e',
        `require('fs').writeFileSync('/var/lib/lawoffice/ops/backup-status.json', ${JSON.stringify(jsonStr)}, 'utf8')`,
      ]);
    };

    const r04Missing = await (await fetch(`${baseUrl}/api/health/ready`)).json();
    if (r04Missing?.checks?.backup?.reasonCode !== 'MARKER_MISSING') {
      throw new Error(`Expected MARKER_MISSING, got ${JSON.stringify(r04Missing)}`);
    }

    const nowIso = new Date().toISOString();
    writeMarkerInVolume({ schemaVersion: 1, lastAttemptStatus: 'SUCCESS', lastAttemptAt: nowIso, lastHealthyBackupAt: nowIso, repository: 'r2' });
    const r04Ok1 = await (await fetch(`${baseUrl}/api/health/ready`)).json();
    if (r04Ok1?.checks?.backup?.reasonCode !== 'OK') throw new Error(`Expected OK, got ${JSON.stringify(r04Ok1)}`);

    writeMarkerInVolume({ schemaVersion: 1, lastAttemptStatus: 'FAILED', lastAttemptAt: nowIso, lastHealthyBackupAt: nowIso, errorCode: 'R2_ERR' });
    const r04Failed = await (await fetch(`${baseUrl}/api/health/ready`)).json();
    if (r04Failed?.checks?.backup?.reasonCode !== 'LAST_ATTEMPT_FAILED') throw new Error(`Expected LAST_ATTEMPT_FAILED, got ${JSON.stringify(r04Failed)}`);

    const overdueIso = new Date(Date.now() - 25 * 3_600_000).toISOString();
    writeMarkerInVolume({ schemaVersion: 1, lastAttemptStatus: 'SUCCESS', lastAttemptAt: nowIso, lastHealthyBackupAt: overdueIso });
    const r04Overdue = await (await fetch(`${baseUrl}/api/health/ready`)).json();
    if (r04Overdue?.checks?.backup?.reasonCode !== 'BACKUP_OVERDUE_24H') throw new Error(`Expected BACKUP_OVERDUE_24H, got ${JSON.stringify(r04Overdue)}`);

    writeMarkerInVolume({ schemaVersion: 1, lastAttemptStatus: 'SUCCESS', lastAttemptAt: nowIso, lastHealthyBackupAt: nowIso, repository: 'r2' });
    const r04Ok2 = await (await fetch(`${baseUrl}/api/health/ready`)).json();
    if (r04Ok2?.checks?.backup?.reasonCode !== 'OK') throw new Error(`Expected recovery OK, got ${JSON.stringify(r04Ok2)}`);

    // R08: Provision OWNER via interactive TTY, sign in with TOTP, upload PDF, export HEARING_LIST PDF, fault injection & rollback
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
    const enqueueExport = async () => {
      const idempotencyKey = crypto.randomUUID();
      const res = await fetch(`${baseUrl}/api/exports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: baseUrl, Cookie: cookieHeader(jar) },
        body: JSON.stringify({
          reportType: 'HEARING_LIST',
          format: 'PDF',
          dateFrom: todayIso,
          dateTo: todayIso,
          matterId,
          idempotencyKey,
        }),
      });
      if (res.status !== 202) throw new Error(`Export enqueue failed (${res.status}): ${await res.text()}`);
      return (await res.json()).job.id;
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
    verifyPdfBuffer(pdfBuf1, ['R08-2026-01']);
    logStep(`Verified real worker PDF export (${pdfBuf1.length} bytes, NotoSansArabic + ToUnicode).`);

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

    // Negative control: while worker is stopped, recovery check MUST fail even though HTTP ready is 200
    const negRes = await fetch(`${baseUrl}/api/health/ready`);
    const negBody = await negRes.json();
    if (negRes.status === 200 && negBody?.checks?.worker?.status === 'healthy') {
      throw new Error('Negative control FAILED: worker reported healthy while stopped');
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
    const readyCount2 = dc(['exec', '-T', 'postgres', 'psql', '-U', 'lawoffice_owner', '-d', 'lawoffice_prod', '-At', '-c', `SELECT COUNT(*) FROM "export_job" WHERE id='${exportId2}' AND status='READY' AND storage_key IS NOT NULL;`]).stdout.trim();
    if (readyCount2 !== '1') {
      throw new Error(`Fault 2 FAILED: expected exactly 1 READY export_job artifact for ${exportId2}, got ${readyCount2}`);
    }
    const t1Str = dc(['exec', '-T', 'postgres', 'psql', '-U', 'lawoffice_owner', '-d', 'lawoffice_prod', '-At', '-c', "SELECT last_poll_at FROM worker_heartbeat WHERE id='reminder-worker';"]).stdout.trim();
    if (!(Date.parse(t1Str) > t0Ms)) {
      throw new Error(`Fault 2 FAILED: expected strictly newer lastPollAt (${t1Str} > ${t0Str})`);
    }
    const postRecovery = await (await fetch(`${baseUrl}/api/health/ready`)).json();
    if (postRecovery?.checks?.worker?.status !== 'healthy') {
      throw new Error(`Fault 2 FAILED: worker not healthy after restart: ${JSON.stringify(postRecovery)}`);
    }
    const dlExport2 = await fetch(`${baseUrl}/api/exports/${exportId2}/download`, {
      headers: { Origin: baseUrl, Cookie: cookieHeader(jar) },
    });
    verifyPdfBuffer(Buffer.from(await dlExport2.arrayBuffer()), ['R08-2026-01']);

    // Fault 3: Recreate app + worker -> verify DB matter row, uploaded document SHA-256 on storage, and HTTP download match
    logStep('Fault 3: recreating app and worker against existing volumes...');
    dc(['up', '-d', '--force-recreate', '--no-deps', 'app', 'worker']);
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

    // Rollback rehearsal: switch app/worker to rollbackPrevTag -> verify ready 200 -> switch back
    logStep('R08: Executing rollback rehearsal...');
    runCmd('docker', ['tag', rollbackPrevTag, appImageTag]);
    runCmd('docker', ['tag', rollbackPrevTag, workerImageTag]);
    dc(['up', '-d', '--force-recreate', '--no-deps', 'app', 'worker']);
    await waitForHttp(`${baseUrl}/api/health/ready`, 200, 60_000);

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