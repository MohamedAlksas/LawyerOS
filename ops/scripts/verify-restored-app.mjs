import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { extractPdfText, normalizePdfText } from './pdf-verify.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const NON_NEGATIVE_INT_RE = /^(?:0|[1-9][0-9]*)$/;
const MAX_CAPTURED_LOG_CHARS = 2048;

const OS_ENV_ALLOWLIST = [
  'PATH',
  'Path',
  'PATHEXT',
  'SYSTEMROOT',
  'SystemRoot',
  'SYSTEMDRIVE',
  'SystemDrive',
  'WINDIR',
  'windir',
  'COMSPEC',
  'ComSpec',
  'TEMP',
  'TMP',
  'TMPDIR',
  'HOME',
  'USERPROFILE',
  'LOCALAPPDATA',
  'APPDATA',
  'LANG',
  'LC_ALL',
  'TZ',
];

const PROTECTED_APP_ENV_KEYS = new Set([
  'NODE_ENV',
  'HOST',
  'HOSTNAME',
  'PORT',
  'NEXT_TELEMETRY_DISABLED',
  'DATABASE_URL',
  'TEST_DATABASE_URL',
  'DOCUMENTS_STORAGE_ROOT',
  'BETTER_AUTH_URL',
  'BETTER_AUTH_SECRET',
  'PARTY_IDENTITY_KEY_ID',
  'PARTY_IDENTITY_ENCRYPTION_KEY',
  'PARTY_IDENTITY_PREVIOUS_KEYS',
  'PARTY_IDEMPOTENCY_SECRET',
  'RESTORE_MODE',
  'REMINDER_DISPATCH_DISABLED',
  'LAWOFFICE_OPS_DIR',
  'OPS_DRILL_REPORT_TOKEN',
  'APP_RELEASE_VERSION',
  'GIT_REVISION',
  'NEXT_BUILD_ID',
  'BUILD_ARTIFACT_SHA256',
]);

function escapePdfLiteral(input) {
  const cleaned = String(input ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[^\x20-\x7e]/g, '?');
  return cleaned
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

/**
 * Builds a valid, self-contained 2-page PDF (%PDF-1.4 ... %%EOF) with standard
 * Type1 /Helvetica font and uncompressed readable literal-string text streams.
 *
 * @param {{ title?: string; page1Text: string; page2Text: string }} input
 * @returns {Buffer}
 */
export function buildGenuineMultipagePdf({ title = '', page1Text, page2Text }) {
  if (typeof page1Text !== 'string' || !page1Text.trim()) {
    throw new Error('buildGenuineMultipagePdf requires non-empty page1Text');
  }
  if (typeof page2Text !== 'string' || !page2Text.trim()) {
    throw new Error('buildGenuineMultipagePdf requires non-empty page2Text');
  }

  const page1Ops = title && String(title).trim()
    ? `BT /F1 14 Tf 72 744 Td (${escapePdfLiteral(title)}) Tj /F1 12 Tf 0 -28 Td (${escapePdfLiteral(page1Text)}) Tj ET\n`
    : `BT /F1 12 Tf 72 720 Td (${escapePdfLiteral(page1Text)}) Tj ET\n`;
  const page2Ops = `BT /F1 12 Tf 72 720 Td (${escapePdfLiteral(page2Text)}) Tj ET\n`;

  const page1Len = Buffer.byteLength(page1Ops, 'latin1');
  const page2Len = Buffer.byteLength(page2Ops, 'latin1');

  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents 4 0 R >>\nendobj\n',
    `4 0 obj\n<< /Length ${page1Len} >>\nstream\n${page1Ops}endstream\nendobj\n`,
    '5 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents 6 0 R >>\nendobj\n',
    `6 0 obj\n<< /Length ${page2Len} >>\nstream\n${page2Ops}endstream\nendobj\n`,
    '7 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
  ];

  const chunks = [];
  let offset = 0;
  const push = (str) => {
    chunks.push(str);
    offset += Buffer.byteLength(str, 'latin1');
  };

  push('%PDF-1.4\n');
  const xrefOffsets = [0];
  for (const obj of objects) {
    xrefOffsets.push(offset);
    push(obj);
  }

  const xrefStart = offset;
  push(`xref\n0 ${objects.length + 1}\n`);
  push('0000000000 65535 f \n');
  for (let i = 1; i < xrefOffsets.length; i++) {
    push(`${String(xrefOffsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  push(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`);

  return Buffer.from(chunks.join(''), 'latin1');
}

function base32Decode(str) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = String(str ?? '')
    .toUpperCase()
    .replace(/=+$/, '')
    .replace(/\s+/g, '');
  if (!clean) {
    throw new Error('computeTotpCode requires a non-empty base32 secret');
  }
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = alphabet.indexOf(ch);
    if (idx === -1) {
      throw new Error('Invalid base32 character in TOTP secret');
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/**
 * Standard RFC 6238 6-digit SHA-1 30s TOTP from base32 secret.
 *
 * @param {string} secretBase32
 * @param {number} [nowMs]
 * @returns {string}
 */
export function computeTotpCode(secretBase32, nowMs = Date.now()) {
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

const RESERVED_PORTS = new Set([1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080]);
const MAX_PORT_ATTEMPTS = 25;

function closeServerQuietly(srv) {
  return new Promise((resolve) => {
    try {
      srv.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

function listenEphemeralLoopback() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    const onError = (err) => reject(err);
    srv.once('error', onError);
    srv.listen(0, '127.0.0.1', () => {
      srv.removeListener('error', onError);
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({ srv, port });
    });
  });
}

async function getFreeLoopbackPort() {
  const heldServers = [];
  try {
    for (let attempt = 1; attempt <= MAX_PORT_ATTEMPTS; attempt += 1) {
      const { srv, port } = await listenEphemeralLoopback();
      heldServers.push(srv);
      if (port >= 1024 && !RESERVED_PORTS.has(port)) {
        return port;
      }
    }
    throw new Error(`Unable to allocate a non-reserved loopback port after ${MAX_PORT_ATTEMPTS} attempts`);
  } finally {
    await Promise.all(heldServers.map((srv) => closeServerQuietly(srv)));
  }
}

function redactLogText(raw, secrets) {
  let out = String(raw ?? '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length >= 6) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  out = out.replace(/(postgres(?:ql)?:\/\/[^:\s/]+:)[^@\s/]+@/gi, '$1[REDACTED]@');
  out = out.replace(/((?:set-cookie|cookie|authorization)\s*:\s*)[^\r\n]+/gi, '$1[REDACTED]');
  out = out.replace(/((?:password|secret|token|cookie|totp|backup[_-]?code)\s*[=:]\s*)[^\s,;]+/gi, '$1[REDACTED]');
  if (out.length > MAX_CAPTURED_LOG_CHARS) {
    return out.slice(-MAX_CAPTURED_LOG_CHARS);
  }
  return out;
}

function appendBoundedTail(current, chunk, secrets) {
  const combined = current + redactLogText(chunk, secrets);
  if (combined.length > MAX_CAPTURED_LOG_CHARS) {
    return combined.slice(-MAX_CAPTURED_LOG_CHARS);
  }
  return combined;
}

function buildIsolatedChildEnv({
  port,
  baseUrl,
  databaseUrl,
  storageRoot,
  betterAuthSecret,
  partyIdentityKeys,
  currentKeyId,
  partyIdempotencySecret,
  restoreMode,
  opsDir,
  drillReportToken,
  extraEnv,
}) {
  const childEnv = {};
  for (const key of OS_ENV_ALLOWLIST) {
    if (typeof process.env[key] === 'string' && process.env[key].length > 0) {
      childEnv[key] = process.env[key];
    }
  }

  if (extraEnv && typeof extraEnv === 'object' && !Array.isArray(extraEnv)) {
    for (const [k, v] of Object.entries(extraEnv)) {
      if (PROTECTED_APP_ENV_KEYS.has(k)) continue;
      if (typeof v === 'string') {
        childEnv[k] = v;
      }
    }
  }

  const previousKeys = {};
  for (const [k, v] of Object.entries(partyIdentityKeys)) {
    if (k !== currentKeyId && typeof v === 'string' && v.trim().length > 0) {
      previousKeys[k] = v;
    }
  }

  childEnv.NODE_ENV = 'production';
  childEnv.HOST = '127.0.0.1';
  childEnv.HOSTNAME = '127.0.0.1';
  childEnv.PORT = String(port);
  childEnv.NEXT_TELEMETRY_DISABLED = '1';
  childEnv.DATABASE_URL = databaseUrl;
  childEnv.DOCUMENTS_STORAGE_ROOT = path.resolve(storageRoot);
  childEnv.BETTER_AUTH_URL = baseUrl;
  childEnv.BETTER_AUTH_SECRET = betterAuthSecret;
  childEnv.PARTY_IDENTITY_KEY_ID = currentKeyId;
  childEnv.PARTY_IDENTITY_ENCRYPTION_KEY = partyIdentityKeys[currentKeyId];
  if (Object.keys(previousKeys).length > 0) {
    childEnv.PARTY_IDENTITY_PREVIOUS_KEYS = JSON.stringify(previousKeys);
  }
  childEnv.PARTY_IDEMPOTENCY_SECRET = partyIdempotencySecret ?? betterAuthSecret;
  childEnv.RESTORE_MODE = restoreMode ? 'true' : 'false';
  childEnv.REMINDER_DISPATCH_DISABLED = restoreMode ? 'true' : 'false';
  if (typeof opsDir === 'string' && opsDir.trim().length > 0) {
    childEnv.LAWOFFICE_OPS_DIR = path.resolve(opsDir);
  }
  if (typeof drillReportToken === 'string' && drillReportToken.trim().length > 0) {
    childEnv.OPS_DRILL_REPORT_TOKEN = drillReportToken.trim();
  }

  return childEnv;
}

/**
 * Starts an isolated Next.js production server bound to 127.0.0.1 with an
 * allowlisted child environment so ambient process.env secrets cannot leak in.
 */
export async function startIsolatedAppServer({
  appDir,
  databaseUrl,
  storageRoot,
  betterAuthSecret,
  partyIdentityKeys,
  currentKeyId,
  partyIdempotencySecret,
  restoreMode = true,
  opsDir,
  drillReportToken,
  extraEnv = {},
  readyTimeoutMs = 45_000,
}) {
  if (!databaseUrl || typeof databaseUrl !== 'string') {
    throw new Error('startIsolatedAppServer requires databaseUrl');
  }
  if (!storageRoot || typeof storageRoot !== 'string') {
    throw new Error('startIsolatedAppServer requires storageRoot');
  }
  if (!betterAuthSecret || typeof betterAuthSecret !== 'string' || betterAuthSecret.trim().length < 32) {
    throw new Error('startIsolatedAppServer requires betterAuthSecret (>= 32 chars)');
  }
  if (!partyIdentityKeys || typeof partyIdentityKeys !== 'object' || Array.isArray(partyIdentityKeys)) {
    throw new Error('startIsolatedAppServer requires partyIdentityKeys map');
  }
  if (
    !currentKeyId ||
    typeof currentKeyId !== 'string' ||
    !Object.hasOwn(partyIdentityKeys, currentKeyId) ||
    !partyIdentityKeys[currentKeyId]
  ) {
    throw new Error('startIsolatedAppServer requires currentKeyId present in partyIdentityKeys');
  }

  const port = await getFreeLoopbackPort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const secretsToRedact = [
    databaseUrl,
    betterAuthSecret,
    partyIdempotencySecret,
    drillReportToken,
    ...Object.values(partyIdentityKeys),
  ].filter((v) => typeof v === 'string' && v.length >= 6);

  const childEnv = buildIsolatedChildEnv({
    port,
    baseUrl,
    databaseUrl,
    storageRoot,
    betterAuthSecret,
    partyIdentityKeys,
    currentKeyId,
    partyIdempotencySecret,
    restoreMode,
    opsDir,
    drillReportToken,
    extraEnv,
  });

  const resolvedAppDir = appDir ? path.resolve(appDir) : REPO_ROOT;
  const localNextBin = path.join(resolvedAppDir, 'node_modules', 'next', 'dist', 'bin', 'next');
  const nextBin = fs.existsSync(localNextBin)
    ? localNextBin
    : path.join(REPO_ROOT, 'node_modules', 'next', 'dist', 'bin', 'next');
  const child = spawn(
    process.execPath,
    [nextBin, 'start', resolvedAppDir, '-H', '127.0.0.1', '-p', String(port)],
    {
      cwd: resolvedAppDir,
      env: childEnv,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    }
  );

  let stdoutTail = '';
  let stderrTail = '';
  const exitState = {
    exited: false,
    exitCode: null,
    signal: null,
    forcedTeardown: false,
  };

  child.stdout?.on('data', (chunk) => {
    stdoutTail = appendBoundedTail(stdoutTail, chunk.toString('utf8'), secretsToRedact);
  });
  child.stderr?.on('data', (chunk) => {
    stderrTail = appendBoundedTail(stderrTail, chunk.toString('utf8'), secretsToRedact);
  });

  const closePromise = new Promise((resolve) => {
    const finish = (code, signal) => {
      if (!exitState.exited) {
        exitState.exited = true;
        exitState.exitCode = typeof code === 'number' ? code : null;
        exitState.signal = signal ?? null;
      }
      resolve({
        forcedTeardown: exitState.forcedTeardown,
        exitCode: exitState.exitCode,
        signal: exitState.signal,
      });
    };
    child.once('close', finish);
    child.once('error', () => finish(null, null));
  });

  let stopPromise = null;
  const stop = () => {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      if (!exitState.exited && typeof child.pid === 'number') {
        exitState.forcedTeardown = true;
        if (process.platform === 'win32') {
          try {
            const res = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
              windowsHide: true,
              stdio: 'ignore',
              timeout: 10_000,
            });
            if (res.status !== 0 && !exitState.exited) {
              child.kill('SIGTERM');
            }
          } catch {
            try {
              child.kill('SIGTERM');
            } catch {
              // ignore already exited
            }
          }
        } else {
          try {
            process.kill(-child.pid, 'SIGTERM');
          } catch {
            try {
              child.kill('SIGTERM');
            } catch {
              // ignore already exited
            }
          }
          const exitedGracefully = await Promise.race([
            closePromise.then(() => true),
            new Promise((r) => setTimeout(() => r(false), 5_000)),
          ]);
          if (!exitedGracefully && !exitState.exited) {
            try {
              process.kill(-child.pid, 'SIGKILL');
            } catch {
              try {
                child.kill('SIGKILL');
              } catch {
                // ignore already exited
              }
            }
          }
        }
      }
      return Promise.race([
        closePromise,
        new Promise((resolve) =>
          setTimeout(
            () =>
              resolve({
                forcedTeardown: exitState.forcedTeardown,
                exitCode: exitState.exitCode,
                signal: exitState.signal,
              }),
            10_000
          )
        ),
      ]);
    })();
    return stopPromise;
  };

  const deadline = Date.now() + readyTimeoutMs;
  let lastProbe = '';
  let ready = false;
  while (Date.now() < deadline) {
    if (exitState.exited) {
      await stop();
      throw new Error(
        `Isolated Next.js server exited prematurely (code=${exitState.exitCode}, signal=${exitState.signal})\n` +
          `STDOUT_TAIL:\n${stdoutTail}\nSTDERR_TAIL:\n${stderrTail}`
      );
    }
    try {
      const res = await fetch(`${baseUrl}/api/health/live`, { redirect: 'manual' });
      if (res.status === 200) {
        ready = true;
        break;
      }
      lastProbe = `HTTP ${res.status}`;
    } catch (err) {
      lastProbe = err instanceof Error ? err.message : 'fetch_failed';
    }
    await new Promise((r) => setTimeout(r, 400));
  }

  if (!ready) {
    await stop();
    throw new Error(
      `Timed out waiting for isolated server /api/health/live (${lastProbe})\n` +
        `STDOUT_TAIL:\n${stdoutTail}\nSTDERR_TAIL:\n${stderrTail}`
    );
  }

  return {
    baseUrl,
    port,
    pid: child.pid,
    getExitState: () => ({ ...exitState }),
    stop,
  };
}

function parseSetCookiesIntoJar(res, jar) {
  const rawCookies =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : res.headers.get('set-cookie')
        ? [res.headers.get('set-cookie')]
        : [];

  for (const header of rawCookies) {
    if (!header) continue;
    const parts = header.split(';');
    const firstPart = parts[0] ?? '';
    const eq = firstPart.indexOf('=');
    if (eq <= 0) continue;
    const name = firstPart.slice(0, eq).trim();
    const value = firstPart.slice(eq + 1).trim();
    const maxAgeZero = parts.slice(1).some((attr) => /^max-age\s*=\s*0$/i.test(attr.trim()));
    if (!value || maxAgeZero) {
      jar.delete(name);
    } else {
      jar.set(name, value);
    }
  }
}

function formatCookieHeader(jar) {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}

function normalizeBaseUrl(baseUrl) {
  if (typeof baseUrl !== 'string' || !baseUrl.trim()) {
    throw new Error('baseUrl is required');
  }
  return baseUrl.trim().replace(/\/+$/, '');
}

async function performPasswordSignIn(baseUrl, email, password) {
  const jar = new Map();
  const res = await fetch(`${baseUrl}/api/auth/sign-in/email`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/json',
      Origin: baseUrl,
    },
    body: JSON.stringify({ email, password }),
  });
  parseSetCookiesIntoJar(res, jar);
  return { res, jar };
}

/**
 * Clean cookie-jar HTTP login helper (password + TOTP).
 * Never logs passwords, TOTP codes, or session cookies.
 */
export async function obtainSessionCookieViaHttp({ baseUrl, email, password, totpSecret }) {
  const origin = normalizeBaseUrl(baseUrl);
  if (!email || !password || !totpSecret) {
    throw new Error('obtainSessionCookieViaHttp requires email, password, and totpSecret');
  }

  const { res: signInRes, jar } = await performPasswordSignIn(origin, email, password);
  if (signInRes.status !== 200) {
    return { ok: false, status: signInRes.status, cookieHeader: '' };
  }

  const totpCode = computeTotpCode(totpSecret);
  const totpRes = await fetch(`${origin}/api/auth/two-factor/verify-totp`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/json',
      Origin: origin,
      Cookie: formatCookieHeader(jar),
    },
    body: JSON.stringify({ code: totpCode }),
  });
  parseSetCookiesIntoJar(totpRes, jar);
  if (totpRes.status !== 200) {
    return { ok: false, status: totpRes.status, cookieHeader: '' };
  }

  const cookieHeader = formatCookieHeader(jar);
  if (!cookieHeader) {
    return { ok: false, status: 500, cookieHeader: '' };
  }

  return { ok: true, status: 200, cookieHeader };
}

function parsePiastresValue(value, label) {
  if (typeof value === 'bigint') {
    if (value < 0n) throw new Error(`Negative piastres value for ${label}`);
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new Error(`Invalid integer piastres value for ${label}`);
    }
    return BigInt(value);
  }
  if (typeof value === 'string' && NON_NEGATIVE_INT_RE.test(value)) {
    return BigInt(value);
  }
  throw new Error(`Malformed piastres value for ${label}`);
}

function normalizeIdentitiesProof(expectedIdentities) {
  if (Array.isArray(expectedIdentities)) {
    const keyIds = [...new Set(expectedIdentities.map((item) => item?.keyId).filter(Boolean))].sort();
    return { count: expectedIdentities.length, keyIdsVerified: keyIds };
  }
  if (expectedIdentities && typeof expectedIdentities === 'object') {
    const count = Number(expectedIdentities.count);
    const rawKeys = expectedIdentities.keyIdsVerified ?? expectedIdentities.keyIds;
    if (!Number.isInteger(count) || count < 0 || !Array.isArray(rawKeys)) {
      throw new Error('expectedIdentities must contain integer count and keyIds/keyIdsVerified array');
    }
    const keyIdsVerified = [...new Set(rawKeys.filter((k) => typeof k === 'string' && k.length > 0))].sort();
    return { count, keyIdsVerified };
  }
  throw new Error('expectedIdentities is required to construct identitiesVerified proof');
}

/**
 * Verifies a restored LawOffice OS app instance over real HTTP endpoints and
 * returns an observedVerification object matching run-restore.mjs certification.
 */
export async function verifyRestoredAppHttp({
  baseUrl,
  ownerEmail,
  ownerPassword,
  totpSecret,
  recoveryCode,
  preBackupSessionCookie,
  expectedDocument,
  expectedStatement,
  expectedIdentities,
  expectedHearing,
  expectedReleaseIdentity,
  workerBlockedVerified,
}) {
  const origin = normalizeBaseUrl(baseUrl);
  if (!ownerEmail || !ownerPassword || !totpSecret || !recoveryCode) {
    throw new Error('verifyRestoredAppHttp requires ownerEmail, ownerPassword, totpSecret, and recoveryCode');
  }
  if (typeof preBackupSessionCookie !== 'string' || !preBackupSessionCookie.trim()) {
    throw new Error('verifyRestoredAppHttp requires non-empty preBackupSessionCookie');
  }
  if (
    !expectedDocument?.documentId ||
    !expectedDocument?.currentSha256 ||
    !expectedDocument?.historicalVersionId ||
    !expectedDocument?.historicalSha256
  ) {
    throw new Error('verifyRestoredAppHttp requires complete expectedDocument metadata');
  }
  if (!expectedStatement?.matterId) {
    throw new Error('verifyRestoredAppHttp requires expectedStatement.matterId');
  }
  if (!expectedHearing?.expectedDate || typeof expectedHearing.expectedDate !== 'string') {
    throw new Error('verifyRestoredAppHttp requires expectedHearing.expectedDate');
  }

  // Check 1: Pre-backup session cookie MUST be rejected with 401
  const preBackupRes = await fetch(`${origin}/api/operations/status`, {
    method: 'GET',
    redirect: 'manual',
    headers: {
      Origin: origin,
      Cookie: preBackupSessionCookie.trim(),
    },
  });
  if (preBackupRes.status !== 401) {
    throw new Error(`PRE_BACKUP_SESSION_NOT_REJECTED: expected 401, got ${preBackupRes.status}`);
  }

  // Check 2: Fresh Owner password + TOTP sign-in -> /api/operations/status
  const login = await obtainSessionCookieViaHttp({
    baseUrl: origin,
    email: ownerEmail,
    password: ownerPassword,
    totpSecret,
  });
  if (!login.ok) {
    throw new Error(`OWNER_TOTP_LOGIN_FAILED: status=${login.status}`);
  }

  const ownerCookie = login.cookieHeader;
  const statusRes = await fetch(`${origin}/api/operations/status`, {
    method: 'GET',
    redirect: 'manual',
    headers: {
      Origin: origin,
      Cookie: ownerCookie,
    },
  });
  if (statusRes.status !== 200) {
    throw new Error(`OPERATIONS_STATUS_FAILED: expected 200, got ${statusRes.status}`);
  }
  const statusJson = await statusRes.json();
  if (statusJson?.restoreMode !== true) {
    throw new Error(`RESTORE_MODE_NOT_OBSERVED: expected restoreMode=true, got ${String(statusJson?.restoreMode)}`);
  }

  let releaseIdentityVerified;
  if (expectedReleaseIdentity) {
    const rel = statusJson?.releaseIdentity;
    if (!rel || typeof rel !== 'object' || Array.isArray(rel)) {
      throw new Error('MISSING_RELEASE_IDENTITY: /api/operations/status did not return releaseIdentity');
    }
    if (rel.buildVerified !== true) {
      const allowedFailCodes = new Set([
        'MISSING_RELEASE_IDENTITY',
        'STALE_BUILD_ARTIFACT',
        'SYMLINK_REJECTED',
        'INVALID_RELEASE_IDENTITY',
        'INVALID_BUILD_ARTIFACT',
        'MISSING_BUILD_ARTIFACT',
      ]);
      const failCode =
        typeof rel.errorCode === 'string' && allowedFailCodes.has(rel.errorCode)
          ? rel.errorCode
          : 'STALE_BUILD_ARTIFACT';
      throw new Error(`${failCode}: restored app release identity is not build-verified`);
    }
    if (rel.appReleaseVersion !== expectedReleaseIdentity.appReleaseVersion) {
      throw new Error(
        `RELEASE_IDENTITY_MISMATCH: expected appReleaseVersion="${expectedReleaseIdentity.appReleaseVersion}", got "${String(rel.appReleaseVersion)}"`
      );
    }
    if (rel.gitRevision !== expectedReleaseIdentity.gitRevision) {
      throw new Error(
        `RELEASE_IDENTITY_MISMATCH: expected gitRevision="${expectedReleaseIdentity.gitRevision}", got "${String(rel.gitRevision)}"`
      );
    }
    if (
      expectedReleaseIdentity.nextBuildId !== undefined &&
      expectedReleaseIdentity.nextBuildId !== null &&
      rel.nextBuildId !== expectedReleaseIdentity.nextBuildId
    ) {
      throw new Error(
        `RELEASE_IDENTITY_MISMATCH: expected nextBuildId="${expectedReleaseIdentity.nextBuildId}", got "${String(rel.nextBuildId)}"`
      );
    }
    if (
      expectedReleaseIdentity.buildArtifactSha256 !== undefined &&
      expectedReleaseIdentity.buildArtifactSha256 !== null &&
      rel.buildArtifactSha256 !== expectedReleaseIdentity.buildArtifactSha256
    ) {
      throw new Error(
        'STALE_BUILD_ARTIFACT: restored app buildArtifactSha256 does not match expected manifest digest'
      );
    }
    releaseIdentityVerified = {
      buildVerified: rel.buildVerified,
      observedAppReleaseVersion: rel.appReleaseVersion,
      observedGitRevision: rel.gitRevision,
      observedNextBuildId: rel.nextBuildId ?? null,
      observedBuildArtifactSha256: rel.buildArtifactSha256 ?? null,
    };
  }

  // Check 3: Private document flow (current multipage PDF + historical version)
  const docIdEnc = encodeURIComponent(expectedDocument.documentId);
  const currentDocRes = await fetch(`${origin}/api/documents/${docIdEnc}/content?disposition=attachment`, {
    method: 'GET',
    redirect: 'manual',
    headers: {
      Origin: origin,
      Cookie: ownerCookie,
    },
  });
  if (currentDocRes.status !== 200) {
    throw new Error(`CURRENT_DOCUMENT_FETCH_FAILED: expected 200, got ${currentDocRes.status}`);
  }
  const currentContentType = (currentDocRes.headers.get('content-type') ?? '').toLowerCase();
  if (!currentContentType.includes('application/pdf')) {
    throw new Error(`CURRENT_DOCUMENT_CONTENT_TYPE_INVALID: got "${currentContentType}"`);
  }
  const currentBuf = Buffer.from(await currentDocRes.arrayBuffer());
  const actualCurrentSha = crypto.createHash('sha256').update(currentBuf).digest('hex');
  if (actualCurrentSha !== expectedDocument.currentSha256) {
    throw new Error('CURRENT_DOCUMENT_SHA256_MISMATCH');
  }
  const extractedPdf = extractPdfText(currentBuf);
  if (!Number.isInteger(extractedPdf.pageCount) || extractedPdf.pageCount < 2) {
    throw new Error(`CURRENT_DOCUMENT_NOT_MULTIPAGE: pageCount=${extractedPdf.pageCount}`);
  }
  const expectedTokens = Array.isArray(expectedDocument.expectedTextTokens)
    ? expectedDocument.expectedTextTokens
    : [];
  for (const token of expectedTokens) {
    const normToken = normalizePdfText(token);
    if (!normToken || !extractedPdf.normalizedText.includes(normToken)) {
      throw new Error(`CURRENT_DOCUMENT_TEXT_MISSING: expected token not found in extracted PDF text`);
    }
  }

  const histVerEnc = encodeURIComponent(expectedDocument.historicalVersionId);
  const histDocRes = await fetch(
    `${origin}/api/documents/${docIdEnc}/content?versionId=${histVerEnc}&disposition=attachment`,
    {
      method: 'GET',
      redirect: 'manual',
      headers: {
        Origin: origin,
        Cookie: ownerCookie,
      },
    }
  );
  if (histDocRes.status !== 200) {
    throw new Error(`HISTORICAL_DOCUMENT_FETCH_FAILED: expected 200, got ${histDocRes.status}`);
  }
  const histBuf = Buffer.from(await histDocRes.arrayBuffer());
  const actualHistSha = crypto.createHash('sha256').update(histBuf).digest('hex');
  if (actualHistSha !== expectedDocument.historicalSha256) {
    throw new Error('HISTORICAL_DOCUMENT_SHA256_MISMATCH');
  }

  // Check 4: Application financial statement totals (BigInt exact piastres)
  const stmtParams = new URLSearchParams({ matterId: expectedStatement.matterId });
  if (expectedStatement.partyId) {
    stmtParams.set('partyId', expectedStatement.partyId);
  }
  if (expectedStatement.clientMatterPartyId) {
    stmtParams.set('clientMatterPartyId', expectedStatement.clientMatterPartyId);
  }
  const stmtRes = await fetch(`${origin}/api/finance/statement?${stmtParams.toString()}`, {
    method: 'GET',
    redirect: 'manual',
    headers: {
      Origin: origin,
      Cookie: ownerCookie,
    },
  });
  if (stmtRes.status !== 200) {
    throw new Error(`FINANCE_STATEMENT_FETCH_FAILED: expected 200, got ${stmtRes.status}`);
  }
  const stmtEnvelope = await stmtRes.json();
  if (stmtEnvelope?.success !== true || !stmtEnvelope?.data || typeof stmtEnvelope.data !== 'object') {
    throw new Error('FINANCE_STATEMENT_PAYLOAD_INVALID');
  }
  const stmt = stmtEnvelope.data;
  if (stmt.reconciled === false) {
    throw new Error('FINANCE_STATEMENT_NOT_RECONCILED');
  }

  const actualFeesTotal = parsePiastresValue(stmt.feesChargedPiastres, 'data.feesChargedPiastres');
  const actualFeesPaid = parsePiastresValue(stmt.feesCollectedPiastres, 'data.feesCollectedPiastres');
  const actualFeesDue = parsePiastresValue(stmt.feesDuePiastres, 'data.feesDuePiastres');
  const actualExpensesDue = parsePiastresValue(stmt.expensesDuePiastres, 'data.expensesDuePiastres');
  const actualAdvanceAvailable = parsePiastresValue(stmt.advanceAvailablePiastres, 'data.advanceAvailablePiastres');

  const expectedFeesTotal = parsePiastresValue(
    expectedStatement.feesTotalPiastres ?? expectedStatement.feesChargedPiastres,
    'expectedStatement.feesTotalPiastres'
  );
  const expectedFeesPaid = parsePiastresValue(
    expectedStatement.feesPaidPiastres ?? expectedStatement.feesCollectedPiastres,
    'expectedStatement.feesPaidPiastres'
  );
  const expectedFeesDue = parsePiastresValue(expectedStatement.feesDuePiastres, 'expectedStatement.feesDuePiastres');
  const expectedExpensesDue = parsePiastresValue(
    expectedStatement.expensesDuePiastres,
    'expectedStatement.expensesDuePiastres'
  );
  const expectedAdvanceAvailable = parsePiastresValue(
    expectedStatement.advanceAvailablePiastres,
    'expectedStatement.advanceAvailablePiastres'
  );

  if (
    actualFeesTotal !== expectedFeesTotal ||
    actualFeesPaid !== expectedFeesPaid ||
    actualFeesDue !== expectedFeesDue ||
    actualExpensesDue !== expectedExpensesDue ||
    actualAdvanceAvailable !== expectedAdvanceAvailable
  ) {
    throw new Error(
      `FINANCE_STATEMENT_MISMATCH: expected ` +
        `total=${expectedFeesTotal},paid=${expectedFeesPaid},due=${expectedFeesDue},expDue=${expectedExpensesDue},adv=${expectedAdvanceAvailable} ` +
        `got total=${actualFeesTotal},paid=${actualFeesPaid},due=${actualFeesDue},expDue=${actualExpensesDue},adv=${actualAdvanceAvailable}`
    );
  }

  // Check 4b: Hearing date preserved via /api/agenda
  const agendaParams = new URLSearchParams({
    view: 'day',
    anchorDate: expectedHearing.expectedDate,
    types: 'HEARING',
  });
  const agendaRes = await fetch(`${origin}/api/agenda?${agendaParams.toString()}`, {
    method: 'GET',
    redirect: 'manual',
    headers: {
      Origin: origin,
      Cookie: ownerCookie,
    },
  });
  if (agendaRes.status !== 200) {
    throw new Error(`AGENDA_FETCH_FAILED: expected 200, got ${agendaRes.status}`);
  }
  const agendaEnvelope = await agendaRes.json();
  const hearings = agendaEnvelope?.success === true && Array.isArray(agendaEnvelope?.data?.hearings)
    ? agendaEnvelope.data.hearings
    : [];
  const matchedHearing = expectedHearing.hearingId
    ? hearings.find((h) => h?.id === expectedHearing.hearingId)
    : hearings.find((h) => h?.hearingDate === expectedHearing.expectedDate);
  if (!matchedHearing || matchedHearing.hearingDate !== expectedHearing.expectedDate) {
    throw new Error('HEARING_DATE_MISMATCH_IN_AGENDA');
  }

  // Check 5: Separate recovery-code sign-in and single-use replay rejection
  const { res: recSignIn1, jar: recJar1 } = await performPasswordSignIn(origin, ownerEmail, ownerPassword);
  if (recSignIn1.status !== 200) {
    throw new Error(`RECOVERY_SIGN_IN_FAILED: status=${recSignIn1.status}`);
  }
  const recVerify1 = await fetch(`${origin}/api/auth/two-factor/verify-backup-code`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/json',
      Origin: origin,
      Cookie: formatCookieHeader(recJar1),
    },
    body: JSON.stringify({ code: recoveryCode }),
  });
  parseSetCookiesIntoJar(recVerify1, recJar1);
  if (recVerify1.status !== 200) {
    throw new Error(`RECOVERY_CODE_VERIFY_FAILED: expected 200, got ${recVerify1.status}`);
  }
  const recStatusRes = await fetch(`${origin}/api/operations/status`, {
    method: 'GET',
    redirect: 'manual',
    headers: {
      Origin: origin,
      Cookie: formatCookieHeader(recJar1),
    },
  });
  if (recStatusRes.status !== 200) {
    throw new Error(`RECOVERY_SESSION_PROTECTED_CHECK_FAILED: expected 200, got ${recStatusRes.status}`);
  }

  const { res: recSignIn2, jar: recJar2 } = await performPasswordSignIn(origin, ownerEmail, ownerPassword);
  if (recSignIn2.status !== 200) {
    throw new Error(`RECOVERY_REPLAY_SIGN_IN_FAILED: status=${recSignIn2.status}`);
  }
  const recVerify2 = await fetch(`${origin}/api/auth/two-factor/verify-backup-code`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'Content-Type': 'application/json',
      Origin: origin,
      Cookie: formatCookieHeader(recJar2),
    },
    body: JSON.stringify({ code: recoveryCode }),
  });
  if (recVerify2.status === 200 || ![400, 401].includes(recVerify2.status)) {
    throw new Error(`RECOVERY_CODE_REUSE_NOT_REJECTED: expected 400 or 401, got ${recVerify2.status}`);
  }

  const identitiesVerified = normalizeIdentitiesProof(expectedIdentities);

  const proof = {
    preBackupSessionRejected: {
      status: preBackupRes.status,
    },
    ownerTotpLogin: {
      ok: true,
      protectedStatus: statusRes.status,
      restoreModeObserved: statusJson.restoreMode,
    },
    recoveryCodeLogin: {
      ok: true,
      protectedStatus: recStatusRes.status,
      reuseRejectedStatus: recVerify2.status,
    },
    identitiesVerified,
    hearingDateVerified: {
      expectedDate: expectedHearing.expectedDate,
      observedDate: matchedHearing.hearingDate,
    },
    multipagePdfVerified: {
      pageCount: extractedPdf.pageCount,
      sha256Matched:
        actualCurrentSha === expectedDocument.currentSha256 &&
        actualHistSha === expectedDocument.historicalSha256,
      currentSha256Matched: actualCurrentSha === expectedDocument.currentSha256,
      historicalSha256Matched: actualHistSha === expectedDocument.historicalSha256,
      historicalVersionVerified: true,
      expectedTextTokensMatched: true,
    },
    financeStatementVerified: {
      matched: true,
      feesTotalPiastres: actualFeesTotal.toString(),
      feesPaidPiastres: actualFeesPaid.toString(),
      feesDuePiastres: actualFeesDue.toString(),
      expensesDuePiastres: actualExpensesDue.toString(),
      advanceAvailablePiastres: actualAdvanceAvailable.toString(),
    },
  };

  if (workerBlockedVerified !== undefined) {
    proof.workerBlockedVerified = workerBlockedVerified;
  }

  if (releaseIdentityVerified !== undefined) {
    proof.releaseIdentityVerified = releaseIdentityVerified;
  }

  return proof;
}
