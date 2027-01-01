#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { parseCliFlags, readSecretEnvOrFile } from '../backup-lib.mjs';
import {
  assertNotRestoreMode,
  classifyResticObject,
  createCodedError,
  DEFAULT_GENERATION_LAYOUT,
  GENERATION_ID_RE,
  readStatusLedger,
  redactReplicationSecrets,
  sha256File,
  updateTargetStatus,
  validateGenerationId,
  validateGenerationManifest,
  verifyCompletionMarker,
  writeStatusLedgerAtomic,
} from './common.mjs';

const SYNCED_FOLDER_PATTERNS = [
  /(?:^|[\\/])onedrive(?:\s*-\s*[^\\/]+)?(?:[\\/]|$)/i,
  /(?:^|[\\/])google\s*drive(?:[\\/]|$)/i,
  /(?:^|[\\/])my\s*drive(?:[\\/]|$)/i,
  /(?:^|[\\/])dropbox(?:[\\/]|$)/i,
  /(?:^|[\\/])icloud(?:\s*drive)?(?:[\\/]|$)/i,
];
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const DEFAULT_LOCK_STALE_MS = 2 * 60 * 60 * 1000;

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && typeof err === 'object' && err.code === 'EPERM');
  }
}

export function assertNotSyncedDestinationPath(destPath, env = process.env) {
  if (typeof destPath !== 'string' || !destPath.trim()) {
    throw createCodedError('INVALID_DESTINATION_PATH', 'destinationDir is required');
  }
  const resolved = path.resolve(destPath);
  const normLower = resolved.replace(/\\/g, '/').toLowerCase();

  for (const envKey of ['OneDrive', 'OneDriveConsumer', 'OneDriveCommercial']) {
    const raw = env?.[envKey];
    if (typeof raw === 'string' && raw.trim()) {
      const envNorm = path.resolve(raw).replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
      if (normLower === envNorm || normLower.startsWith(`${envNorm}/`)) {
        throw createCodedError(
          'SYNCED_DESTINATION_FORBIDDEN',
          `destination path "${resolved}" is inside synced folder (${envKey}); choose a local non-synced directory`
        );
      }
    }
  }
  for (const re of SYNCED_FOLDER_PATTERNS) {
    if (re.test(resolved)) {
      throw createCodedError(
        'SYNCED_DESTINATION_FORBIDDEN',
        `destination path "${resolved}" matches a cloud-synced folder (OneDrive/Google Drive/Dropbox/iCloud)`
      );
    }
  }
  return resolved;
}

export function verifyPinnedSshHostKey({ knownHostsPath, host, port = 22 } = {}) {
  if (typeof knownHostsPath !== 'string' || !knownHostsPath.trim()) {
    throw createCodedError('SSH_HOST_KEY_NOT_PINNED', 'knownHostsPath is required for SFTP pull');
  }
  if (typeof host !== 'string' || !host.trim()) {
    throw createCodedError('INVALID_SFTP_CONFIG', 'SFTP host is required');
  }
  const resolved = path.resolve(knownHostsPath);
  let stat;
  try {
    stat = fs.lstatSync(resolved);
  } catch (err) {
    throw createCodedError('SSH_HOST_KEY_NOT_PINNED', `knownHostsPath is missing or unreadable (${err?.code ?? 'ERR'})`, err);
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw createCodedError('SSH_HOST_KEY_NOT_PINNED', 'knownHostsPath must be a regular non-symlink file');
  }
  const content = fs.readFileSync(resolved, 'utf8');
  const hostLower = host.trim().toLowerCase();
  const bracketed = Number(port) === 22 ? hostLower : `[${hostLower}]:${Number(port)}`;
  let matched = false;
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const fields = line.split(/\s+/);
    if (fields.length < 3) continue;
    const hosts = fields[0].toLowerCase().split(',');
    if (hosts.includes(bracketed) || hosts.includes(hostLower)) {
      matched = true;
      break;
    }
  }
  if (!matched) {
    throw createCodedError('SSH_HOST_KEY_NOT_PINNED', `no pinned SSH host key entry found for "${bracketed}"`);
  }
  return { ok: true, knownHostsPath: resolved, host: bracketed };
}

export function buildRestrictedSftpArgs({
  knownHostsPath,
  identityFile,
  host,
  port = 22,
  user = 'lawoffice-backup-ro',
  batchFile,
} = {}) {
  verifyPinnedSshHostKey({ knownHostsPath, host, port });
  if (!identityFile || !batchFile) {
    throw createCodedError('INVALID_SFTP_CONFIG', 'identityFile and batchFile are required');
  }
  return [
    '-o', 'StrictHostKeyChecking=yes',
    '-o', `UserKnownHostsFile=${path.resolve(knownHostsPath)}`,
    '-o', 'BatchMode=yes',
    '-o', 'IdentitiesOnly=yes',
    '-o', 'PasswordAuthentication=no',
    '-o', 'KbdInteractiveAuthentication=no',
    '-o', 'ForwardAgent=no',
    '-o', 'PermitLocalCommand=no',
    '-P', String(Number(port) || 22),
    '-i', path.resolve(identityFile),
    '-b', path.resolve(batchFile),
    `${user}@${host.trim()}`,
  ];
}

function acquirePullLock(lockPath, staleMs = DEFAULT_LOCK_STALE_MS, nowMs = Date.now()) {
  const resolved = path.resolve(lockPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const ownerId = `pull-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const payload = JSON.stringify({
    ownerId,
    pid: process.pid,
    host: os.hostname(),
    acquiredAtUtc: new Date(nowMs).toISOString(),
  }, null, 2) + '\n';

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(resolved, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, payload, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      return () => {
        try {
          const cur = JSON.parse(fs.readFileSync(resolved, 'utf8'));
          if (cur?.ownerId === ownerId) fs.unlinkSync(resolved);
        } catch {
          // ignore
        }
      };
    } catch (err) {
      if (!err || err.code !== 'EEXIST') {
        throw createCodedError('LAN_PULL_LOCK_FAILED', `cannot create pull lockfile (${err?.code ?? 'ERR'})`, err);
      }
      if (attempt === 1) {
        throw createCodedError('LAN_PULL_ALREADY_RUNNING', 'another LAN backup pull is currently active');
      }
      let stale = false;
      try {
        const existing = JSON.parse(fs.readFileSync(resolved, 'utf8'));
        const acquired = Date.parse(existing?.acquiredAtUtc ?? '');
        const ageMs = Number.isNaN(acquired) ? Infinity : (nowMs - acquired);
        const sameHost = !existing?.host || existing.host === os.hostname();
        if (ageMs > staleMs && (!sameHost || !isPidAlive(Number(existing?.pid)))) {
          stale = true;
        }
      } catch {
        const stat = fs.lstatSync(resolved);
        if (nowMs - stat.mtimeMs > staleMs) stale = true;
      }
      if (!stale) {
        throw createCodedError('LAN_PULL_ALREADY_RUNNING', 'another LAN backup pull is currently active');
      }
      try { fs.unlinkSync(resolved); } catch { /* retry decides */ }
    }
  }
  throw createCodedError('LAN_PULL_ALREADY_RUNNING', 'another LAN backup pull is currently active');
}

function writeFileAtomicSync(destPath, buf) {
  const resolved = path.resolve(destPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const tmpPath = path.join(path.dirname(resolved), `.${path.basename(resolved)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  const fd = fs.openSync(tmpPath, 'w', 0o600);
  try {
    fs.writeFileSync(fd, buf);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.chmodSync(tmpPath, 0o600);
  fs.renameSync(tmpPath, resolved);
}

function createLocalDirTransport(sourceDir) {
  const root = path.resolve(sourceDir);
  return {
    async listCompletedGenerations() {
      const genRoot = path.join(root, 'generations');
      if (!fs.existsSync(genRoot)) return [];
      return fs.readdirSync(genRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory() && GENERATION_ID_RE.test(d.name))
        .map((d) => d.name)
        .filter((id) => fs.existsSync(path.join(genRoot, id, 'COMPLETE.json')))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    },
    async fetchRange(relPath, offset = 0) {
      const full = path.join(root, ...relPath.split('/'));
      const buf = fs.readFileSync(full);
      return buf.subarray(offset);
    },
  };
}

function createHttpLoopbackTransport(sourceUrl, fetchImpl = globalThis.fetch) {
  const parsed = new URL(sourceUrl);
  if (parsed.protocol !== 'http:' || !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw createCodedError('LAN_INVALID_HTTP_SOURCE', 'httpSourceUrl is only permitted for loopback testing (127.0.0.1/localhost)');
  }
  const base = parsed.toString().replace(/\/+$/, '');
  return {
    async listCompletedGenerations() {
      const res = await fetchImpl(`${base}/generations/index.json`);
      if (!res.ok) throw createCodedError('LAN_HTTP_FETCH_FAILED', `HTTP ${res.status} listing generations`);
      const data = await res.json();
      return Array.isArray(data) ? data : (data.generations ?? []);
    },
    async fetchRange(relPath, offset = 0) {
      const headers = offset > 0 ? { Range: `bytes=${offset}-` } : {};
      const res = await fetchImpl(`${base}/${relPath}`, { headers });
      if (!res.ok) throw createCodedError('LAN_HTTP_FETCH_FAILED', `HTTP ${res.status} fetching ${relPath}`);
      if (offset > 0 && res.status === 200) {
        const full = Buffer.from(await res.arrayBuffer());
        return full.subarray(offset);
      }
      return Buffer.from(await res.arrayBuffer());
    },
  };
}

function createSftpTransport(sftpConfig) {
  const tmpBatch = path.join(os.tmpdir(), `diwan-sftp-${process.pid}-${crypto.randomBytes(6).toString('hex')}.batch`);
  const runBatch = (commands, localOutDir) => {
    fs.writeFileSync(tmpBatch, commands.join('\n') + '\n', 'utf8');
    try {
      const args = buildRestrictedSftpArgs({ ...sftpConfig, batchFile: tmpBatch });
      const res = spawnSync('sftp', args, { encoding: 'utf8', cwd: localOutDir, timeout: 120_000 });
      if (res.status !== 0) {
        throw createCodedError('LAN_SFTP_FAILED', `sftp exited ${res.status}: ${redactReplicationSecrets(res.stderr || '')}`);
      }
      return res.stdout || '';
    } finally {
      try { fs.unlinkSync(tmpBatch); } catch { /* ignore */ }
    }
  };
  return {
    async listCompletedGenerations() {
      const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'diwan-sftp-list-'));
      try {
        const stdout = runBatch(['ls -1 generations'], outDir);
        const candidates = stdout.split(/\r?\n/).map((l) => l.trim()).filter((n) => GENERATION_ID_RE.test(n));
        const completed = [];
        for (const id of candidates) {
          try {
            const probe = path.join(outDir, 'COMPLETE.json');
            runBatch([`get generations/${id}/COMPLETE.json "${probe}"`], outDir);
            if (fs.existsSync(probe)) {
              completed.push(id);
              fs.unlinkSync(probe);
            }
          } catch {
            // incomplete generation ignored
          }
        }
        return completed.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      } finally {
        fs.rmSync(outDir, { recursive: true, force: true });
      }
    },
    async fetchRange(relPath, offset = 0) {
      const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'diwan-sftp-get-'));
      try {
        const localFile = path.join(outDir, 'obj');
        runBatch([`get "${relPath}" "${localFile}"`], outDir);
        const buf = fs.readFileSync(localFile);
        return offset > 0 ? buf.subarray(offset) : buf;
      } finally {
        fs.rmSync(outDir, { recursive: true, force: true });
      }
    },
  };
}

function updateLanStatusLedger(statusLedgerPath, patch, nowIso) {
  if (!statusLedgerPath) return;
  const cur = readStatusLedger(statusLedgerPath);
  const next = updateTargetStatus(cur, 'windows_lan', patch, { now: nowIso });
  writeStatusLedgerAtomic(statusLedgerPath, next);
}

export async function pullEncryptedBackupLan(opts = {}) {
  const {
    env = process.env,
    destinationDir,
    allowTestPathOutsideSyncCheck = false,
    adapter = null,
    localSourceDir = null,
    httpSourceUrl = null,
    sftpConfig = null,
    fetchImpl = globalThis.fetch,
    generationId = null,
    hmacKey = null,
    requireHmac = false,
    statusLedgerPath = null,
    staleLockMs = DEFAULT_LOCK_STALE_MS,
    now = () => new Date().toISOString(),
  } = opts;

  assertNotRestoreMode('lan_pull', { env });
  const nowIso = now();
  const destRoot = allowTestPathOutsideSyncCheck
    ? path.resolve(String(destinationDir ?? ''))
    : assertNotSyncedDestinationPath(destinationDir, env);
  if (!destRoot) throw createCodedError('INVALID_DESTINATION_PATH', 'destinationDir is required');
  fs.mkdirSync(destRoot, { recursive: true });

  const releaseLock = acquirePullLock(path.join(destRoot, 'pull.lock'), staleLockMs, Date.parse(nowIso));
  let downloadedBytes = 0;
  let downloadedObjects = 0;
  let skippedVerifiedObjects = 0;
  let resumedObjects = 0;
  let selectedGenId = generationId;
  let sourceBackupId = null;

  try {
    const transport = adapter
      ?? (localSourceDir ? createLocalDirTransport(localSourceDir)
        : httpSourceUrl ? createHttpLoopbackTransport(httpSourceUrl, fetchImpl)
          : sftpConfig ? createSftpTransport(sftpConfig)
            : null);
    if (!transport) {
      throw createCodedError('LAN_NO_TRANSPORT', 'adapter, localSourceDir, httpSourceUrl, or sftpConfig is required');
    }

    const completed = (await transport.listCompletedGenerations() ?? [])
      .filter((id) => GENERATION_ID_RE.test(id))
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

    if (selectedGenId !== null) {
      validateGenerationId(selectedGenId);
      if (!completed.includes(selectedGenId)) {
        throw createCodedError('GENERATION_NOT_COMPLETE', `generation "${selectedGenId}" is not complete on LAN source`);
      }
    } else {
      if (completed.length === 0) {
        throw createCodedError('NO_COMPLETED_GENERATION', 'no completed generation available on LAN source');
      }
      selectedGenId = completed[completed.length - 1];
    }

    const { repoPrefix, generationsPrefix } = DEFAULT_GENERATION_LAYOUT;
    const fetchAll = async (relPath, offset = 0) => {
      if (typeof transport.fetchRange === 'function') {
        const chunk = await transport.fetchRange(relPath, offset);
        return Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      }
      const full = await transport.fetchObject(relPath);
      const buf = Buffer.isBuffer(full) ? full : Buffer.from(full);
      return offset > 0 ? buf.subarray(offset) : buf;
    };

    const completeBuf = await fetchAll(`${generationsPrefix}${selectedGenId}/COMPLETE.json`, 0);
    downloadedBytes += completeBuf.length;
    const manifestBuf = await fetchAll(`${generationsPrefix}${selectedGenId}/manifest.json`, 0);
    downloadedBytes += manifestBuf.length;

    const completeMarker = JSON.parse(completeBuf.toString('utf8'));
    const manifest = validateGenerationManifest(JSON.parse(manifestBuf.toString('utf8')));
    verifyCompletionMarker({ marker: completeMarker, manifest, hmacKey, requireHmac });
    sourceBackupId = manifest.sourceBackupId;

    for (const obj of manifest.objects) {
      const classified = classifyResticObject(obj.path);
      const destPath = path.join(destRoot, 'repo', ...classified.path.split('/'));
      fs.mkdirSync(path.dirname(destPath), { recursive: true });

      if (fs.existsSync(destPath)) {
        const stat = fs.lstatSync(destPath);
        if (stat.isSymbolicLink() || !stat.isFile()) {
          throw createCodedError('IMMUTABLE_OBJECT_CONFLICT', `existing local object "${classified.path}" is not a regular file`);
        }
        const existingSha = sha256File(destPath);
        if (stat.size === obj.sizeBytes && existingSha === obj.sha256) {
          skippedVerifiedObjects += 1;
          continue;
        }
        throw createCodedError('IMMUTABLE_OBJECT_CONFLICT', `existing local object "${classified.path}" conflicts with manifest`);
      }

      const partPath = `${destPath}.part`;
      let offset = 0;
      if (fs.existsSync(partPath)) {
        const partStat = fs.lstatSync(partPath);
        if (partStat.isFile() && partStat.size > 0 && partStat.size < obj.sizeBytes) {
          offset = partStat.size;
          resumedObjects += 1;
        } else {
          fs.rmSync(partPath, { force: true });
        }
      }

      const chunk = await fetchAll(`${repoPrefix}${classified.path}`, offset);
      downloadedBytes += chunk.length;
      if (offset > 0) {
        fs.appendFileSync(partPath, chunk);
      } else {
        fs.writeFileSync(partPath, chunk, { mode: 0o600 });
      }

      const actualStat = fs.lstatSync(partPath);
      const actualSha = sha256File(partPath);
      if (actualStat.size !== obj.sizeBytes || actualSha !== obj.sha256) {
        fs.rmSync(partPath, { force: true });
        throw createCodedError(
          'LAN_OBJECT_INTEGRITY_FAILED',
          `integrity mismatch for "${classified.path}" (size ${actualStat.size} vs ${obj.sizeBytes})`
        );
      }
      fs.chmodSync(partPath, 0o600);
      fs.renameSync(partPath, destPath);
      downloadedObjects += 1;
    }

    // Write generation metadata ONLY after 100% of objects verified (COMPLETE.json strictly LAST)
    const genDir = path.join(destRoot, 'generations', selectedGenId);
    writeFileAtomicSync(path.join(genDir, 'manifest.json'), manifestBuf);
    writeFileAtomicSync(path.join(genDir, 'COMPLETE.json'), completeBuf);

    updateLanStatusLedger(statusLedgerPath, {
      lastAttemptedAt: nowIso,
      lastDeliveredAt: nowIso,
      lastDeliveredSnapshotAt: manifest.snapshotConsistentAt,
      lastGenerationId: selectedGenId,
      lastBackupId: sourceBackupId,
      lastStatus: 'HEALTHY',
      errorCode: null,
      downloadBytes: String(downloadedBytes),
      verifiedReadData: false,
    }, nowIso);

    return {
      ok: true,
      generationId: selectedGenId,
      manifestSha256: manifest.manifestSha256,
      downloadedObjects,
      skippedVerifiedObjects,
      resumedObjects,
      downloadedBytes,
      verifiedReadData: false,
    };
  } catch (err) {
    updateLanStatusLedger(statusLedgerPath, {
      lastAttemptedAt: nowIso,
      lastGenerationId: selectedGenId && GENERATION_ID_RE.test(selectedGenId) ? selectedGenId : null,
      lastBackupId: sourceBackupId,
      lastStatus: 'FAILED',
      errorCode: err?.code || 'LAN_PULL_FAILED',
      downloadBytes: String(downloadedBytes),
      verifiedReadData: false,
    }, nowIso);
    throw err;
  } finally {
    releaseLock();
  }
}

async function main() {
  const flags = parseCliFlags(process.argv.slice(2));
  const hmacKey = readSecretEnvOrFile('REPLICATION_MANIFEST_HMAC_KEY', 'REPLICATION_MANIFEST_HMAC_KEY_FILE') ?? null;
  let sftpConfig = null;
  if (flags.config) {
    const cfg = JSON.parse(fs.readFileSync(path.resolve(String(flags.config)), 'utf8'));
    sftpConfig = cfg.sftpConfig ?? null;
  }
  const result = await pullEncryptedBackupLan({
    destinationDir: flags['dest-dir'],
    localSourceDir: flags['local-source-dir'] ?? null,
    httpSourceUrl: flags['http-source-url'] ?? null,
    sftpConfig,
    generationId: flags['generation-id'] ?? null,
    hmacKey,
    requireHmac: flags['require-hmac'] === 'true',
    statusLedgerPath: flags['status-ledger'] ?? null,
  });
  process.stdout.write(JSON.stringify(result) + '\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  main().catch((err) => {
    process.stderr.write(`${redactReplicationSecrets(err instanceof Error ? err.message : String(err))}\n`);
    process.exitCode = 1;
  });
}
