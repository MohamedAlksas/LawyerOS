#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseCliFlags, readSecretEnvOrFile } from '../backup-lib.mjs';
import { createCodedError, redactReplicationSecrets } from './common.mjs';

export const DRIVE_FILE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const DEFAULT_DRIVE_ROOT_FOLDER_NAME = 'Diwan-Encrypted-Backups-Private';

const BUNDLE_FORMAT = 'lawoffice-google-oauth-bundle';
const BUNDLE_SCHEMA_VERSION = 1;
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_BYTES = 32;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;

function base64Url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function createPkcePair() {
  const codeVerifier = base64Url(crypto.randomBytes(32));
  const codeChallenge = base64Url(crypto.createHash('sha256').update(codeVerifier, 'ascii').digest());
  return { codeVerifier, codeChallenge, codeChallengeMethod: 'S256' };
}

export function buildGoogleOAuthAuthorizeUrl({
  clientId,
  redirectUri,
  state,
  codeChallenge,
  scope = DRIVE_FILE_SCOPE,
} = {}) {
  if (!clientId || typeof clientId !== 'string') throw createCodedError('OAUTH_INVALID_INPUT', 'clientId is required');
  if (!redirectUri || !/^http:\/\/127\.0\.0\.1:\d+\/callback$/.test(redirectUri)) {
    throw createCodedError('OAUTH_INVALID_REDIRECT', 'redirectUri must be a local loopback URL http://127.0.0.1:<port>/callback');
  }
  if (scope !== DRIVE_FILE_SCOPE) {
    throw createCodedError('OAUTH_SCOPE_VIOLATION', `only least-privilege scope "${DRIVE_FILE_SCOPE}" is permitted`);
  }
  const u = new URL('https://accounts.google.com/o/oauth2/v2/auth');
  u.searchParams.set('client_id', clientId.trim());
  u.searchParams.set('redirect_uri', redirectUri);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('scope', DRIVE_FILE_SCOPE);
  u.searchParams.set('access_type', 'offline');
  u.searchParams.set('prompt', 'consent');
  u.searchParams.set('state', String(state));
  u.searchParams.set('code_challenge', String(codeChallenge));
  u.searchParams.set('code_challenge_method', 'S256');
  return u.toString();
}

function deriveKey(passphrase, salt, params = { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P }) {
  if (typeof passphrase !== 'string' || passphrase.length < 12) {
    throw createCodedError('INVALID_OAUTH_PASSPHRASE', 'passphrase must be at least 12 characters');
  }
  const maxmem = Math.max(64 * 1024 * 1024, 128 * params.N * params.r * 2);
  return crypto.scryptSync(passphrase, salt, KEY_BYTES, { ...params, maxmem });
}

export function encryptOAuthTokenBundle({ passphrase, payload } = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw createCodedError('INVALID_OAUTH_BUNDLE', 'payload object is required');
  }
  for (const field of ['clientId', 'clientSecret', 'refreshToken', 'driveRootFolderId']) {
    if (!payload[field] || typeof payload[field] !== 'string') {
      throw createCodedError('INVALID_OAUTH_BUNDLE', `payload.${field} is required`);
    }
  }
  const salt = crypto.randomBytes(SALT_BYTES);
  const iv = crypto.randomBytes(IV_BYTES);
  const key = deriveKey(passphrase, salt);
  const aad = Buffer.from(`${BUNDLE_FORMAT}:v${BUNDLE_SCHEMA_VERSION}`, 'utf8');
  const plaintext = Buffer.from(JSON.stringify({
    clientId: payload.clientId,
    clientSecret: payload.clientSecret,
    refreshToken: payload.refreshToken,
    driveRootFolderId: payload.driveRootFolderId,
    scope: DRIVE_FILE_SCOPE,
    consentMode: payload.consentMode === 'production' ? 'production' : 'testing',
    issuedAtUtc: payload.issuedAtUtc ?? new Date().toISOString(),
  }), 'utf8');

  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();

  return {
    format: BUNDLE_FORMAT,
    schemaVersion: BUNDLE_SCHEMA_VERSION,
    kdf: { algorithm: 'scrypt', N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P, saltBase64: salt.toString('base64') },
    cipher: { algorithm: 'aes-256-gcm', ivBase64: iv.toString('base64'), authTagBase64: authTag.toString('base64') },
    ciphertextBase64: ciphertext.toString('base64'),
    consentMode: payload.consentMode === 'production' ? 'production' : 'testing',
    createdAtUtc: new Date().toISOString(),
  };
}

export function decryptOAuthTokenBundle({ bundle, passphrase } = {}) {
  if (!bundle || typeof bundle !== 'object' || bundle.format !== BUNDLE_FORMAT || bundle.schemaVersion !== BUNDLE_SCHEMA_VERSION) {
    throw createCodedError('INVALID_OAUTH_BUNDLE', 'unsupported OAuth bundle format or schemaVersion');
  }
  const salt = Buffer.from(bundle.kdf.saltBase64, 'base64');
  const iv = Buffer.from(bundle.cipher.ivBase64, 'base64');
  const authTag = Buffer.from(bundle.cipher.authTagBase64, 'base64');
  const ciphertext = Buffer.from(bundle.ciphertextBase64, 'base64');
  if (salt.length !== SALT_BYTES || iv.length !== IV_BYTES || authTag.length !== AUTH_TAG_BYTES) {
    throw createCodedError('INVALID_OAUTH_BUNDLE', 'invalid envelope field sizes');
  }
  const key = deriveKey(passphrase, salt, { N: Number(bundle.kdf.N), r: Number(bundle.kdf.r), p: Number(bundle.kdf.p) });
  const aad = Buffer.from(`${BUNDLE_FORMAT}:v${BUNDLE_SCHEMA_VERSION}`, 'utf8');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: AUTH_TAG_BYTES });
  decipher.setAAD(aad);
  decipher.setAuthTag(authTag);
  try {
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return JSON.parse(plaintext.toString('utf8'));
  } catch {
    throw createCodedError('OAUTH_BUNDLE_DECRYPTION_FAILED', 'invalid passphrase or tampered OAuth token bundle');
  }
}

export async function runGoogleOAuthLoopbackBootstrap({
  clientId,
  clientSecret,
  passphrase,
  outPath = null,
  consentMode = 'testing',
  folderName = DEFAULT_DRIVE_ROOT_FOLDER_NAME,
  tokenEndpoint = 'https://oauth2.googleapis.com/token',
  driveApiBaseUrl = 'https://www.googleapis.com/drive/v3',
  fetchImpl = globalThis.fetch,
  authorizeHandler = null,
} = {}) {
  const warnings = [];
  if (consentMode !== 'production') {
    warnings.push(
      'Google OAuth consent screen in "testing" mode issues refresh tokens that expire after 7 days. Publish to Production (or plan manual weekly reauthorization) before unattended use.'
    );
  }
  warnings.push(
    'Do not rely solely on Windows DPAPI; keep the scrypt+AES-256-GCM encrypted bundle and its passphrase in independently recoverable locations.'
  );

  const pkce = createPkcePair();
  const state = base64Url(crypto.randomBytes(16));

  let redirectUri;
  let code;
  if (typeof authorizeHandler === 'function') {
    redirectUri = 'http://127.0.0.1:43210/callback';
    const authUrl = buildGoogleOAuthAuthorizeUrl({ clientId, redirectUri, state, codeChallenge: pkce.codeChallenge });
    const res = await authorizeHandler({ authUrl, state, redirectUri });
    if (res?.state !== state || !res?.code) {
      throw createCodedError('OAUTH_STATE_MISMATCH', 'OAuth callback state mismatch or missing authorization code');
    }
    code = String(res.code);
  } else {
    const server = http.createServer();
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    redirectUri = `http://127.0.0.1:${addr.port}/callback`;
    const authUrl = buildGoogleOAuthAuthorizeUrl({ clientId, redirectUri, state, codeChallenge: pkce.codeChallenge });
    process.stdout.write(`Open this URL in your browser to authorize drive.file scope:\n${authUrl}\n`);
    try {
      code = await new Promise((resolve, reject) => {
        server.on('request', (req, res) => {
          const u = new URL(req.url || '/', redirectUri);
          if (u.pathname !== '/callback') { res.writeHead(404); res.end(); return; }
          if (u.searchParams.get('state') !== state) {
            res.writeHead(400); res.end('State mismatch'); reject(createCodedError('OAUTH_STATE_MISMATCH', 'state mismatch')); return;
          }
          const c = u.searchParams.get('code');
          if (!c) { res.writeHead(400); res.end('Missing code'); reject(createCodedError('OAUTH_MISSING_CODE', 'missing code')); return; }
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end('Authorization received. You may close this tab.');
          resolve(c);
        });
      });
    } finally {
      server.close();
    }
  }

  const secretList = [clientSecret, code];
  const tokenRes = await fetchImpl(tokenEndpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
      code_verifier: pkce.codeVerifier,
    }).toString(),
  });
  if (!tokenRes.ok) {
    throw createCodedError('OAUTH_TOKEN_EXCHANGE_FAILED', `token exchange returned HTTP ${tokenRes.status}`);
  }
  const tokenData = await tokenRes.json();
  if (!tokenData.refresh_token || !tokenData.access_token) {
    throw createCodedError('OAUTH_MISSING_REFRESH_TOKEN', 'token response missing refresh_token or access_token');
  }
  secretList.push(tokenData.refresh_token, tokenData.access_token);

  const folderRes = await fetchImpl(`${driveApiBaseUrl.replace(/\/+$/, '')}/files?fields=id,name`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${tokenData.access_token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      name: folderName,
      mimeType: 'application/vnd.google-apps.folder',
    }),
  });
  if (!folderRes.ok) {
    throw createCodedError('DRIVE_FOLDER_CREATE_FAILED', redactReplicationSecrets(`HTTP ${folderRes.status}`, secretList));
  }
  const folder = await folderRes.json();
  if (!folder.id) throw createCodedError('DRIVE_FOLDER_CREATE_FAILED', 'Drive folder creation returned no id');

  const bundle = encryptOAuthTokenBundle({
    passphrase,
    payload: {
      clientId,
      clientSecret,
      refreshToken: tokenData.refresh_token,
      driveRootFolderId: folder.id,
      consentMode,
      issuedAtUtc: new Date().toISOString(),
    },
  });

  if (outPath) {
    const resolved = path.resolve(outPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    const tmp = `${resolved}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(bundle, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, resolved);
  }

  return {
    ok: true,
    driveRootFolderId: folder.id,
    scope: DRIVE_FILE_SCOPE,
    consentMode,
    bundlePath: outPath ? path.resolve(outPath) : null,
    warnings,
  };
}

async function main() {
  const flags = parseCliFlags(process.argv.slice(2));
  const clientId = readSecretEnvOrFile('GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_ID_FILE');
  const clientSecret = readSecretEnvOrFile('GOOGLE_CLIENT_SECRET', 'GOOGLE_CLIENT_SECRET_FILE');
  const passphrase = readSecretEnvOrFile('KEY_ESCROW_PASSPHRASE', 'KEY_ESCROW_PASSPHRASE_FILE');
  const result = await runGoogleOAuthLoopbackBootstrap({
    clientId,
    clientSecret,
    passphrase,
    outPath: flags.out || null,
    consentMode: flags['consent-mode'] || 'testing',
  });
  process.stdout.write(JSON.stringify(result) + '\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((err) => {
    process.stderr.write(`${redactReplicationSecrets(err instanceof Error ? err.message : String(err))}\n`);
    process.exitCode = 1;
  });
}
