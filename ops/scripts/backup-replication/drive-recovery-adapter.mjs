#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  assertNoSecretCliFlags,
  parseCliFlags,
  readSecretEnvOrFile,
  resolveEffectiveRestoreMode,
} from '../backup-lib.mjs';
import {
  createCodedError,
  GENERATION_ID_RE,
  HEX_64_RE,
  redactReplicationSecrets,
  validateGenerationId,
} from './common.mjs';
import { decryptOAuthTokenBundle, DRIVE_FILE_SCOPE } from './google-oauth-bootstrap.mjs';
import { restoreFromReplicatedTarget } from './reconstruct-and-restore.mjs';

const DEFAULT_DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const DEFAULT_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const DRIVE_FOLDER_MIME = 'application/vnd.google-apps.folder';
const DRIVE_FOLDER_ID_RE = /^[A-Za-z0-9_-]{4,128}$/;
const COMPLETE_REL_RE = /^generations\/(gen-\d{8}T\d{6}Z-[0-9a-f]{8})\/COMPLETE\.json$/;

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[(.+)\]$/, '$1');
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

function validateEndpointUrl(rawUrl, allowLoopbackEndpoints, label) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    throw createCodedError('DRIVE_INVALID_ENDPOINT', `${label} is not a valid URL`);
  }
  if (u.protocol === 'https:') return u;
  if (allowLoopbackEndpoints && u.protocol === 'http:' && isLoopbackHost(u.hostname)) return u;
  throw createCodedError('DRIVE_INSECURE_ENDPOINT', `${label} must use https:// (loopback http allowed only with allowLoopbackEndpoints=true)`);
}

function validateSafeRepoPath(relPath) {
  if (typeof relPath !== 'string' || relPath.length === 0) {
    throw createCodedError('DRIVE_INVALID_OBJECT_PATH', 'diwanRepoPath must be a non-empty string');
  }
  if (relPath.includes('\0') || relPath.includes('\\')) {
    throw createCodedError('DRIVE_INVALID_OBJECT_PATH', `unsafe characters in diwanRepoPath "${relPath}"`);
  }
  if (relPath.startsWith('/') || /^[A-Za-z]:/.test(relPath)) {
    throw createCodedError('DRIVE_INVALID_OBJECT_PATH', `absolute diwanRepoPath rejected "${relPath}"`);
  }
  const parts = relPath.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') {
      throw createCodedError('DRIVE_INVALID_OBJECT_PATH', `path traversal rejected in diwanRepoPath "${relPath}"`);
    }
  }
  return relPath;
}

function isTrustedRedirectTarget(locationUrl, driveApiOrigin, allowLoopbackEndpoints) {
  let u;
  try {
    u = new URL(locationUrl, driveApiOrigin);
  } catch {
    return null;
  }
  if (u.protocol === 'https:') {
    if (u.origin === driveApiOrigin) return { url: u, sameOrigin: true };
    const host = u.hostname.toLowerCase();
    if (host === 'googleusercontent.com' || host.endsWith('.googleusercontent.com')) {
      return { url: u, sameOrigin: false };
    }
    return null;
  }
  if (allowLoopbackEndpoints && u.protocol === 'http:' && isLoopbackHost(u.hostname)) {
    return { url: u, sameOrigin: u.origin === driveApiOrigin };
  }
  return null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function validateDriveRootFolderId(raw) {
  const id = typeof raw === 'string' ? raw.trim() : '';
  if (!DRIVE_FOLDER_ID_RE.test(id)) {
    throw createCodedError('INVALID_DRIVE_ROOT_FOLDER_ID', 'driveRootFolderId must match /^[A-Za-z0-9_-]{4,128}$/');
  }
  return id;
}

function loadCredentials(opts) {
  if (opts.tokenBundlePath) {
    const resolved = path.resolve(opts.tokenBundlePath);
    const stat = fs.lstatSync(resolved);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw createCodedError('INVALID_OAUTH_BUNDLE', 'tokenBundlePath must be a regular non-symlink file');
    }
    const bundle = JSON.parse(fs.readFileSync(resolved, 'utf8'));
    const passphrase = opts.tokenBundlePassphrase;
    if (!passphrase || typeof passphrase !== 'string') {
      throw createCodedError('INVALID_OAUTH_PASSPHRASE', 'tokenBundlePassphrase is required to decrypt tokenBundlePath');
    }
    const payload = decryptOAuthTokenBundle({ bundle, passphrase });
    return {
      clientId: payload.clientId,
      clientSecret: payload.clientSecret,
      refreshToken: payload.refreshToken,
      driveRootFolderId: validateDriveRootFolderId(opts.driveRootFolderId ?? payload.driveRootFolderId),
    };
  }
  for (const k of ['clientId', 'clientSecret', 'refreshToken', 'driveRootFolderId']) {
    if (!opts[k] || typeof opts[k] !== 'string' || !opts[k].trim()) {
      throw createCodedError('DRIVE_MISSING_CREDENTIAL', `missing required Google Drive credential "${k}"`);
    }
  }
  return {
    clientId: opts.clientId.trim(),
    clientSecret: opts.clientSecret.trim(),
    refreshToken: opts.refreshToken.trim(),
    driveRootFolderId: validateDriveRootFolderId(opts.driveRootFolderId),
  };
}

function normalizeSha256(val) {
  if (typeof val !== 'string') return null;
  const norm = val.trim().toLowerCase();
  return HEX_64_RE.test(norm) ? norm : null;
}

function resolveDuplicateEntries(diwanRepoPath, entries, strictNoDuplicates) {
  if (entries.length === 1) return entries[0];
  if (strictNoDuplicates) {
    throw createCodedError(
      'DRIVE_DUPLICATE_AMBIGUOUS',
      `duplicate Drive entries found for "${diwanRepoPath}" (${entries.length}) while strictNoDuplicates=true`
    );
  }
  const ref = entries[0];
  const refSize = ref.size !== undefined ? String(ref.size) : null;
  const refSha = normalizeSha256(ref.sha256Checksum);
  const refAppSha = normalizeSha256(ref.appProperties?.diwanSha256);
  if (!refSha && !refAppSha) {
    throw createCodedError(
      'DRIVE_DUPLICATE_AMBIGUOUS',
      `duplicate Drive entries for "${diwanRepoPath}" lack checksum metadata to prove equivalence`
    );
  }
  for (let i = 1; i < entries.length; i += 1) {
    const cur = entries[i];
    const curSize = cur.size !== undefined ? String(cur.size) : null;
    const curSha = normalizeSha256(cur.sha256Checksum);
    const curAppSha = normalizeSha256(cur.appProperties?.diwanSha256);
    if (!curSha && !curAppSha) {
      throw createCodedError(
        'DRIVE_DUPLICATE_AMBIGUOUS',
        `duplicate Drive entry for "${diwanRepoPath}" lacks checksum metadata`
      );
    }
    if (refSize !== curSize || (refSha && curSha && refSha !== curSha) || (refAppSha && curAppSha && refAppSha !== curAppSha)) {
      throw createCodedError(
        'DRIVE_DUPLICATE_CONFLICT',
        `conflicting duplicate Drive entries found for "${diwanRepoPath}"`
      );
    }
    if ((refSha ?? refAppSha) !== (curSha ?? curAppSha)) {
      throw createCodedError(
        'DRIVE_DUPLICATE_CONFLICT',
        `conflicting checksum metadata across duplicate Drive entries for "${diwanRepoPath}"`
      );
    }
  }
  return ref;
}

export function createGoogleDriveRecoveryAdapter(opts = {}) {
  const creds = loadCredentials(opts);
  const allowLoopbackEndpoints = opts.allowLoopbackEndpoints === true;
  const driveApiBaseUrl = validateEndpointUrl(
    String(opts.driveApiBaseUrl ?? DEFAULT_DRIVE_API_BASE).replace(/\/+$/, ''),
    allowLoopbackEndpoints,
    'driveApiBaseUrl'
  );
  const driveApiBase = driveApiBaseUrl.toString().replace(/\/+$/, '');
  const driveApiOrigin = driveApiBaseUrl.origin;
  const tokenEndpoint = validateEndpointUrl(
    String(opts.tokenEndpoint ?? DEFAULT_TOKEN_ENDPOINT),
    allowLoopbackEndpoints,
    'tokenEndpoint'
  ).toString();

  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw createCodedError('DRIVE_FETCH_UNAVAILABLE', 'fetch implementation is required');
  }

  const pageSize = Math.min(1000, Math.max(1, Number(opts.pageSize ?? 200)));
  const maxPages = Math.max(1, Number(opts.maxPages ?? 200));
  const maxRetries = Math.max(0, Number(opts.maxRetries ?? 3));
  const retryBaseMs = Math.max(1, Number(opts.retryBaseMs ?? 50));
  const strictNoDuplicates = opts.strictNoDuplicates === true;
  const secrets = [creds.clientSecret, creds.refreshToken];

  let accessToken = null;
  let rootVerified = false;
  let cachedIndex = null;

  const metrics = {
    tokenRefreshes: 0,
    listPages: 0,
    metadataGets: 0,
    mediaDownloads: 0,
    bytesDownloaded: 0,
    retryCount: 0,
  };
  async function refreshAccessToken() {
    let lastErr = null;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        const res = await fetchImpl(tokenEndpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            client_id: creds.clientId,
            client_secret: creds.clientSecret,
            refresh_token: creds.refreshToken,
            grant_type: 'refresh_token',
          }).toString(),
          redirect: 'manual',
        });
        if (res.status === 429 || res.status >= 500) {
          if (attempt < maxRetries) {
            metrics.retryCount += 1;
            const jitter = Math.floor(Math.random() * retryBaseMs);
            await sleep(retryBaseMs * (2 ** attempt) + jitter);
            continue;
          }
          throw createCodedError('DRIVE_TOKEN_REFRESH_FAILED', `OAuth token endpoint returned HTTP ${res.status}`);
        }
        const text = await res.text();
        let data = {};
        try { data = JSON.parse(text); } catch { /* handled below */ }
        if (!res.ok) {
          if (res.status === 400 || res.status === 401 || data?.error === 'invalid_grant') {
            throw createCodedError(
              'DRIVE_AUTH_REVOKED',
              redactReplicationSecrets(`Google OAuth refresh rejected (${data?.error ?? `HTTP ${res.status}`}); reauthorize ${DRIVE_FILE_SCOPE}`, secrets)
            );
          }
          throw createCodedError('DRIVE_TOKEN_REFRESH_FAILED', `OAuth token endpoint returned HTTP ${res.status}`);
        }
        if (!data || typeof data.access_token !== 'string' || !data.access_token.trim()) {
          throw createCodedError('DRIVE_TOKEN_REFRESH_FAILED', 'OAuth token response missing access_token');
        }
        accessToken = data.access_token.trim();
        secrets.push(accessToken);
        metrics.tokenRefreshes += 1;
        return accessToken;
      } catch (err) {
        if (err?.code === 'DRIVE_AUTH_REVOKED' || err?.code === 'DRIVE_TOKEN_REFRESH_FAILED') throw err;
        lastErr = err;
        if (attempt < maxRetries) {
          metrics.retryCount += 1;
          await sleep(retryBaseMs * (2 ** attempt));
          continue;
        }
      }
    }
    throw createCodedError(
      'DRIVE_TOKEN_REFRESH_FAILED',
      redactReplicationSecrets(lastErr instanceof Error ? lastErr.message : String(lastErr), secrets),
      lastErr
    );
  }

  async function requestWithAuth(url, { metricKey, expectBinary = false, allowSafeMediaRedirect = false } = {}) {
    if (!accessToken) {
      await refreshAccessToken();
    }
    let refreshedAfter401 = false;
    let lastErr = null;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        const res = await fetchImpl(url, {
          method: 'GET',
          headers: { Authorization: `Bearer ${accessToken}` },
          redirect: 'manual',
        });

        if (res.status === 401) {
          if (!refreshedAfter401) {
            refreshedAfter401 = true;
            await refreshAccessToken();
            continue;
          }
          throw createCodedError('DRIVE_AUTH_REVOKED', 'Google Drive API rejected refreshed access token with HTTP 401');
        }

        if (res.status >= 300 && res.status < 400) {
          const loc = res.headers?.get?.('location');
          if (!allowSafeMediaRedirect || !loc) {
            throw createCodedError('DRIVE_UNSAFE_REDIRECT', `unexpected HTTP ${res.status} redirect from Drive API`);
          }
          const target = isTrustedRedirectTarget(loc, driveApiOrigin, allowLoopbackEndpoints);
          if (!target) {
            throw createCodedError('DRIVE_UNSAFE_REDIRECT', 'Drive media redirect pointed to an untrusted origin or scheme');
          }
          // NEVER forward Authorization: Bearer across origins.
          const redirHeaders = target.sameOrigin ? { Authorization: `Bearer ${accessToken}` } : {};
          const redirRes = await fetchImpl(target.url.toString(), {
            method: 'GET',
            headers: redirHeaders,
            redirect: 'manual',
          });
          if (redirRes.status >= 300 && redirRes.status < 400) {
            throw createCodedError('DRIVE_UNSAFE_REDIRECT', 'chained redirect rejected during Drive media download');
          }
          if (redirRes.status === 429 || redirRes.status >= 500) {
            if (attempt < maxRetries) {
              metrics.retryCount += 1;
              await sleep(retryBaseMs * (2 ** attempt));
              continue;
            }
          }
          if (!redirRes.ok) {
            throw createCodedError('DRIVE_HTTP_ERROR', `Drive media redirect target returned HTTP ${redirRes.status}`);
          }
          if (metricKey) metrics[metricKey] += 1;
          const ab = await redirRes.arrayBuffer();
          return Buffer.from(ab);
        }

        if (res.status === 429 || res.status >= 500) {
          if (attempt < maxRetries) {
            metrics.retryCount += 1;
            const jitter = Math.floor(Math.random() * retryBaseMs);
            await sleep(retryBaseMs * (2 ** attempt) + jitter);
            continue;
          }
          throw createCodedError('DRIVE_HTTP_ERROR', `Drive API returned HTTP ${res.status}`);
        }

        if (!res.ok) {
          throw createCodedError('DRIVE_HTTP_ERROR', `Drive API returned HTTP ${res.status}`);
        }

        if (metricKey) metrics[metricKey] += 1;
        if (expectBinary) {
          const ab = await res.arrayBuffer();
          return Buffer.from(ab);
        }
        return await res.json();
      } catch (err) {
        if (err?.code && String(err.code).startsWith('DRIVE_')) throw err;
        lastErr = err;
        if (attempt < maxRetries) {
          metrics.retryCount += 1;
          await sleep(retryBaseMs * (2 ** attempt));
          continue;
        }
      }
    }
    throw createCodedError(
      'DRIVE_NETWORK_ERROR',
      redactReplicationSecrets(lastErr instanceof Error ? lastErr.message : String(lastErr), secrets),
      lastErr
    );
  }

  async function verifyRootFolder() {
    if (rootVerified) return;
    const url = `${driveApiBase}/files/${encodeURIComponent(creds.driveRootFolderId)}?fields=id,name,mimeType,trashed,ownedByMe,parents`;
    const meta = await requestWithAuth(url, { metricKey: 'metadataGets' });
    if (!meta || meta.id !== creds.driveRootFolderId) {
      throw createCodedError('DRIVE_ROOT_FOLDER_UNAUTHORIZED', 'Drive root folder metadata did not match configured ID');
    }
    if (meta.trashed === true) {
      throw createCodedError('DRIVE_ROOT_FOLDER_UNAUTHORIZED', 'Drive root folder is trashed');
    }
    if (meta.mimeType !== DRIVE_FOLDER_MIME) {
      throw createCodedError('DRIVE_ROOT_FOLDER_UNAUTHORIZED', 'configured driveRootFolderId is not a folder');
    }
    if (meta.ownedByMe === false) {
      throw createCodedError('DRIVE_ROOT_FOLDER_UNAUTHORIZED', 'Drive root folder is not owned by the recovery account');
    }
    rootVerified = true;
  }

  async function listFolderFiles() {
    await verifyRootFolder();
    const seenTokens = new Set();
    let pageToken = null;
    let pages = 0;
    const allFiles = [];

    do {
      pages += 1;
      if (pages > maxPages) {
        throw createCodedError('DRIVE_LIST_PAGINATION_ERROR', `exceeded maxPages (${maxPages}) while listing Drive folder`);
      }
      const q = `'${creds.driveRootFolderId}' in parents and trashed = false`;
      const u = new URL(`${driveApiBase}/files`);
      u.searchParams.set('q', q);
      u.searchParams.set('pageSize', String(pageSize));
      u.searchParams.set('fields', 'nextPageToken,files(id,name,size,sha256Checksum,md5Checksum,parents,trashed,appProperties)');
      if (pageToken) u.searchParams.set('pageToken', pageToken);

      const page = await requestWithAuth(u.toString(), { metricKey: 'listPages' });
      const files = Array.isArray(page?.files) ? page.files : [];
      for (const file of files) {
        if (!file || typeof file.id !== 'string' || !file.id.trim()) {
          throw createCodedError('DRIVE_INVALID_METADATA', 'Drive listing entry missing file id');
        }
        if (file.trashed === true) {
          throw createCodedError('DRIVE_INVALID_METADATA', `trashed file "${file.id}" returned in listing`);
        }
        if (!Array.isArray(file.parents) || !file.parents.includes(creds.driveRootFolderId)) {
          throw createCodedError('DRIVE_UNAUTHORIZED_PARENT', `file "${file.id}" does not belong to configured root folder`);
        }
        const repoPath = file.appProperties?.diwanRepoPath;
        if (repoPath !== undefined) {
          validateSafeRepoPath(String(repoPath));
        }
        allFiles.push(file);
      }

      const nextToken = typeof page?.nextPageToken === 'string' && page.nextPageToken.trim()
        ? page.nextPageToken.trim()
        : null;
      if (nextToken) {
        if (seenTokens.has(nextToken)) {
          throw createCodedError('DRIVE_LIST_PAGINATION_ERROR', 'nextPageToken cycle detected while listing Drive folder');
        }
        seenTokens.add(nextToken);
      }
      pageToken = nextToken;
    } while (pageToken);

    const grouped = new Map();
    for (const file of allFiles) {
      const repoPath = file.appProperties?.diwanRepoPath;
      if (!repoPath) continue;
      const list = grouped.get(repoPath) ?? [];
      list.push(file);
      grouped.set(repoPath, list);
    }

    const index = new Map();
    for (const [repoPath, entries] of grouped.entries()) {
      index.set(repoPath, resolveDuplicateEntries(repoPath, entries, strictNoDuplicates));
    }
    cachedIndex = index;
    return index;
  }

  async function ensureIndex() {
    if (!cachedIndex) {
      await listFolderFiles();
    }
    return cachedIndex;
  }

  return {
    targetHint: 'google_drive',
    scope: DRIVE_FILE_SCOPE,
    verifyRootFolder,
    async listCompletedGenerations() {
      const index = await listFolderFiles();
      const ids = [];
      for (const relPath of index.keys()) {
        const m = COMPLETE_REL_RE.exec(relPath);
        if (m && GENERATION_ID_RE.test(m[1])) ids.push(m[1]);
      }
      ids.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      return Array.from(new Set(ids));
    },
    async listGenerationEntries(generationId) {
      validateGenerationId(generationId);
      const index = await ensureIndex();
      const prefix = `generations/${generationId}/`;
      const names = [];
      for (const relPath of index.keys()) {
        if (!relPath.startsWith(prefix)) continue;
        const rest = relPath.slice(prefix.length);
        if (rest && !rest.includes('/')) names.push(rest);
      }
      names.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      return names;
    },
    async fetchObject(relPath) {
      validateSafeRepoPath(relPath);
      const index = await ensureIndex();
      const file = index.get(relPath);
      if (!file) {
        throw createCodedError('REPLICA_OBJECT_MISSING', `object "${relPath}" not found in Google Drive folder`);
      }
      const mediaUrl = `${driveApiBase}/files/${encodeURIComponent(file.id)}?alt=media`;
      const buf = await requestWithAuth(mediaUrl, {
        metricKey: 'mediaDownloads',
        expectBinary: true,
        allowSafeMediaRedirect: true,
      });
      metrics.bytesDownloaded += buf.length;

      if (file.size !== undefined && file.size !== null) {
        const expectedSize = Number(file.size);
        if (Number.isFinite(expectedSize) && expectedSize >= 0 && buf.length !== expectedSize) {
          throw createCodedError(
            'DRIVE_DOWNLOAD_TRUNCATED',
            `downloaded byte length (${buf.length}) !== Drive metadata size (${expectedSize}) for "${relPath}"`
          );
        }
      }

      const actualSha = crypto.createHash('sha256').update(buf).digest('hex');
      const driveSha = normalizeSha256(file.sha256Checksum);
      if (driveSha && actualSha !== driveSha) {
        throw createCodedError(
          'DRIVE_DOWNLOAD_CHECKSUM_MISMATCH',
          `downloaded SHA-256 mismatch against Drive sha256Checksum for "${relPath}"`
        );
      }
      const appSha = normalizeSha256(file.appProperties?.diwanSha256);
      if (appSha && actualSha !== appSha) {
        throw createCodedError(
          'DRIVE_DOWNLOAD_CHECKSUM_MISMATCH',
          `downloaded SHA-256 mismatch against appProperties.diwanSha256 for "${relPath}"`
        );
      }
      return buf;
    },
    getMetrics() {
      return { ...metrics };
    },
  };
}

export function parseDriveRecoveryCliArgs(argv) {
  const flags = parseCliFlags(argv);
  assertNoSecretCliFlags(flags, [
    'client-secret',
    'refresh-token',
    'token-bundle-passphrase',
    'restic-password',
    'escrow-passphrase',
    'target-database-url',
    'source-database-url',
    'hmac-key',
  ]);
  return {
    generationId: flags['generation-id'] ?? null,
    requireHmac: flags['require-hmac'] === true || flags['require-hmac'] === 'true',
    targetStorageRoot: flags['target-storage-root'] ?? process.env.RESTORE_STORAGE_ROOT,
    sourceStorageRoot: flags['source-storage-root'] ?? undefined,
    escrowBundlePath: flags['escrow-bundle'] ?? process.env.KEY_ESCROW_BUNDLE_PATH,
    tokenBundlePath: flags['token-bundle'] ?? process.env.GOOGLE_OAUTH_BUNDLE_PATH ?? null,
    driveRootFolderId: flags['drive-folder-id'] ?? process.env.GOOGLE_DRIVE_ROOT_FOLDER_ID ?? null,
    statusLedgerPath: flags['status-ledger'] ?? process.env.REPLICATION_STATUS_LEDGER_PATH ?? null,
    drillId: flags['drill-id'] ?? undefined,
    incidentAt: flags['incident-at'] ?? undefined,
    hostReadyAt: flags['host-ready-at'] ?? undefined,
    strictNoDuplicates: flags['strict-no-duplicates'] === true || flags['strict-no-duplicates'] === 'true',
  };
}

async function main() {
  if (!resolveEffectiveRestoreMode().effective) {
    throw createCodedError(
      'RESTORE_MODE_REQUIRED',
      'RESTORE_MODE=true must be explicitly set before running independent Google Drive recovery'
    );
  }
  const cli = parseDriveRecoveryCliArgs(process.argv.slice(2));
  const targetDbUrl = readSecretEnvOrFile('RESTORE_DATABASE_URL', 'RESTORE_DATABASE_URL_FILE');
  const sourceDbUrl = readSecretEnvOrFile('SOURCE_DATABASE_URL', 'SOURCE_DATABASE_URL_FILE');
  const resticPassword = readSecretEnvOrFile('RESTIC_PASSWORD', 'RESTIC_PASSWORD_FILE');
  const escrowPassphrase = readSecretEnvOrFile('KEY_ESCROW_PASSPHRASE', 'KEY_ESCROW_PASSPHRASE_FILE');
  const hmacKey = readSecretEnvOrFile('REPLICATION_MANIFEST_HMAC_KEY', 'REPLICATION_MANIFEST_HMAC_KEY_FILE') ?? null;

  const tokenBundlePassphrase = readSecretEnvOrFile('GOOGLE_OAUTH_BUNDLE_PASSPHRASE', 'GOOGLE_OAUTH_BUNDLE_PASSPHRASE_FILE')
    ?? readSecretEnvOrFile('KEY_ESCROW_PASSPHRASE', 'KEY_ESCROW_PASSPHRASE_FILE');
  const clientId = readSecretEnvOrFile('GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_ID_FILE');
  const clientSecret = readSecretEnvOrFile('GOOGLE_CLIENT_SECRET', 'GOOGLE_CLIENT_SECRET_FILE');
  const refreshToken = readSecretEnvOrFile('GOOGLE_REFRESH_TOKEN', 'GOOGLE_REFRESH_TOKEN_FILE');

  const adapter = createGoogleDriveRecoveryAdapter({
    tokenBundlePath: cli.tokenBundlePath,
    tokenBundlePassphrase,
    clientId,
    clientSecret,
    refreshToken,
    driveRootFolderId: cli.driveRootFolderId,
    strictNoDuplicates: cli.strictNoDuplicates,
  });

  const result = await restoreFromReplicatedTarget({
    target: 'google_drive',
    adapter,
    generationId: cli.generationId,
    hmacKey,
    requireHmac: cli.requireHmac,
    resticPassword,
    targetDbUrl,
    sourceDbUrl,
    targetStorageRoot: cli.targetStorageRoot,
    sourceStorageRoot: cli.sourceStorageRoot,
    escrowBundlePath: cli.escrowBundlePath,
    escrowPassphrase,
    drillId: cli.drillId,
    incidentAt: cli.incidentAt,
    hostReadyAt: cli.hostReadyAt,
    statusLedgerPath: cli.statusLedgerPath,
  });

  process.stdout.write(JSON.stringify({
    ok: result.ok,
    target: result.target,
    generationId: result.generationId,
    hmacVerified: result.hmacVerified,
    bytesDownloaded: result.bytesDownloaded,
    resticCheckPassed: result.resticCheckPassed,
    driveMetrics: adapter.getMetrics(),
    restoreStatus: result.restoreResult.status,
    drillId: result.restoreResult.drillId,
    backupId: result.restoreResult.backupId,
  }, null, 2) + '\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const cliSecrets = [
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_REFRESH_TOKEN,
    process.env.RESTIC_PASSWORD,
    process.env.KEY_ESCROW_PASSPHRASE,
    process.env.RESTORE_DATABASE_URL,
    process.env.SOURCE_DATABASE_URL,
    process.env.REPLICATION_MANIFEST_HMAC_KEY,
  ].filter(Boolean);
  main().catch((err) => {
    process.stderr.write(`${redactReplicationSecrets(err instanceof Error ? err.message : String(err), cliSecrets)}\n`);
    process.exitCode = 1;
  });
}
