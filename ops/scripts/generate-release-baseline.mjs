import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const BASELINE_ID = 't18-r1-6aa090e';
export const BASELINE_COMMIT = '6aa090e6234fcf4ac8cb7775e8546c27591418ff';
export const BASELINE_VERSION_LABEL = 'rel-a-6aa090e';
export const BUILD_INPUT_SCOPE = [
  'Dockerfile',
  '.dockerignore',
  'package.json',
  'package-lock.json',
  'next.config.ts',
  'tsconfig.json',
  'postcss.config.mjs',
  'prisma.config.ts',
  'next-env.d.ts',
  'prisma',
  'public',
  'src',
  'ops/docker/entrypoint.sh',
];

function computeGitBlobSha1(buf) {
  const header = Buffer.from(`blob ${buf.length}\0`, 'utf8');
  return crypto.createHash('sha1').update(header).update(buf).digest('hex');
}

function computeCanonicalTreeHash(entries) {
  const sorted = [...entries].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0
  );
  const hash = crypto.createHash('sha256');
  for (const entry of sorted) {
    hash.update(entry.path, 'utf8');
    hash.update('\0', 'utf8');
    hash.update(entry.bytes);
    hash.update('\0', 'utf8');
  }
  return hash.digest('hex');
}

function splitTarPath(relPath) {
  const pathBuf = Buffer.from(relPath, 'utf8');
  if (pathBuf.length <= 100) {
    return { name: relPath, prefix: '' };
  }
  let idx = relPath.lastIndexOf('/');
  while (idx > 0) {
    const prefix = relPath.slice(0, idx);
    const name = relPath.slice(idx + 1);
    if (
      Buffer.byteLength(prefix, 'utf8') <= 155 &&
      Buffer.byteLength(name, 'utf8') <= 100 &&
      Buffer.byteLength(name, 'utf8') > 0
    ) {
      return { name, prefix };
    }
    idx = relPath.lastIndexOf('/', idx - 1);
  }
  throw new Error(`TAR_PATH_TOO_LONG: cannot split ${relPath} into USTAR name/prefix`);
}

function writeOctal(buf, offset, length, value) {
  const oct = value.toString(8).padStart(length - 1, '0');
  if (oct.length > length - 1) {
    throw new Error(`OCTAL_OVERFLOW: value ${value} exceeds ${length - 1} octal digits`);
  }
  buf.write(oct, offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

function createUstarHeader(relPath, modeInt, sizeBytes) {
  const header = Buffer.alloc(512, 0);
  const { name, prefix } = splitTarPath(relPath);

  header.write(name, 0, 100, 'utf8');
  writeOctal(header, 100, 8, modeInt);
  writeOctal(header, 108, 8, 0); // uid = 0
  writeOctal(header, 116, 8, 0); // gid = 0
  writeOctal(header, 124, 12, sizeBytes);
  writeOctal(header, 136, 12, 0); // mtime = 0

  // Checksum placeholder: 8 spaces
  header.fill(0x20, 148, 156);
  header.write('0', 156, 1, 'ascii'); // typeflag = '0' (regular file)
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  if (prefix) {
    header.write(prefix, 345, 155, 'utf8');
  }

  let checksum = 0;
  for (let i = 0; i < 512; i += 1) {
    checksum += header[i];
  }
  const chkStr = checksum.toString(8).padStart(6, '0');
  header.write(chkStr, 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;

  return header;
}

function createDeterministicTarGz(entries) {
  const sorted = [...entries].sort((a, b) =>
    a.path < b.path ? -1 : a.path > b.path ? 1 : 0
  );
  const chunks = [];
  for (const entry of sorted) {
    const modeInt = Number.parseInt(entry.mode, 8);
    chunks.push(createUstarHeader(entry.path, modeInt, entry.bytes.length));
    chunks.push(entry.bytes);
    const remainder = entry.bytes.length % 512;
    if (remainder !== 0) {
      chunks.push(Buffer.alloc(512 - remainder, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));

  const tarBuffer = Buffer.concat(chunks);
  const gzBuffer = zlib.gzipSync(tarBuffer, { level: 9 });
  // Normalize deterministic gzip header: mtime = 0 (bytes 4..7), OS = 3 Unix (byte 9)
  gzBuffer[4] = 0;
  gzBuffer[5] = 0;
  gzBuffer[6] = 0;
  gzBuffer[7] = 0;
  gzBuffer[9] = 3;
  return gzBuffer;
}

const SAFE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SAFE_VERSION_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const CLI_COMMIT_RE = /^(HEAD|[0-9a-fA-F]{7,40})$/;

export function parseGeneratorCliArgs(argv = []) {
  const opts = {};
  for (const rawArg of argv) {
    if (typeof rawArg !== 'string' || !rawArg.startsWith('--')) {
      throw new Error(`INVALID_GENERATOR_ARG: unexpected argument (${String(rawArg)})`);
    }
    const eqIdx = rawArg.indexOf('=');
    if (eqIdx === -1) {
      throw new Error(`INVALID_GENERATOR_ARG: flag must use --key=value syntax (${rawArg})`);
    }
    const key = rawArg.slice(2, eqIdx);
    const value = rawArg.slice(eqIdx + 1);
    if (!value || value.includes('\0')) {
      throw new Error(`INVALID_GENERATOR_ARG: empty or invalid value for --${key}`);
    }

    switch (key) {
      case 'commit':
        if (!CLI_COMMIT_RE.test(value)) {
          throw new Error(`INVALID_GENERATOR_ARG: invalid --commit (${value})`);
        }
        opts.commit = value;
        break;
      case 'baseline-id':
        if (!SAFE_ID_RE.test(value)) {
          throw new Error(`INVALID_GENERATOR_ARG: invalid --baseline-id (${value})`);
        }
        opts.baselineId = value;
        break;
      case 'version-label':
        if (!SAFE_VERSION_LABEL_RE.test(value)) {
          throw new Error(`INVALID_GENERATOR_ARG: invalid --version-label (${value})`);
        }
        opts.versionLabel = value;
        break;
      case 'out-dir':
        opts.outDir = value;
        break;
      case 'pr-number': {
        if (!/^[1-9]\d*$/.test(value)) {
          throw new Error(`INVALID_GENERATOR_ARG: invalid --pr-number (${value})`);
        }
        const parsed = Number.parseInt(value, 10);
        if (!Number.isSafeInteger(parsed) || parsed <= 0) {
          throw new Error(`INVALID_GENERATOR_ARG: invalid --pr-number (${value})`);
        }
        opts.prNumber = parsed;
        break;
      }
      default:
        throw new Error(`INVALID_GENERATOR_ARG: unknown flag --${key}`);
    }
  }
  return opts;
}

export function generateBaseline({
  repoRoot = process.cwd(),
  commit = BASELINE_COMMIT,
  baselineId = BASELINE_ID,
  versionLabel = BASELINE_VERSION_LABEL,
  outDir,
  prNumber = 37,
} = {}) {
  if (typeof commit !== 'string' || !commit.trim() || !CLI_COMMIT_RE.test(commit.trim())) {
    throw new Error(`INVALID_GENERATOR_ARG: invalid commit (${String(commit)})`);
  }
  if (typeof baselineId !== 'string' || !SAFE_ID_RE.test(baselineId)) {
    throw new Error(`INVALID_GENERATOR_ARG: invalid baselineId (${String(baselineId)})`);
  }
  if (typeof versionLabel !== 'string' || !SAFE_VERSION_LABEL_RE.test(versionLabel)) {
    throw new Error(`INVALID_GENERATOR_ARG: invalid versionLabel (${String(versionLabel)})`);
  }
  if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
    throw new Error(`INVALID_GENERATOR_ARG: invalid prNumber (${String(prNumber)})`);
  }

  const resolvedRoot = path.resolve(repoRoot);
  const resolvedCommit = execFileSync(
    'git',
    ['rev-parse', '--verify', `${commit.trim()}^{commit}`],
    { cwd: resolvedRoot, encoding: 'utf8' }
  ).trim();
  if (!/^[0-9a-f]{40}$/.test(resolvedCommit)) {
    throw new Error(`INVALID_GENERATOR_ARG: resolved commit is not 40-hex (${resolvedCommit})`);
  }

  const baselineDir = outDir
    ? path.resolve(resolvedRoot, outDir)
    : path.join(resolvedRoot, 'ops', 'release-baselines', baselineId);
  fs.mkdirSync(baselineDir, { recursive: true });

  const commitTreeHash = execFileSync(
    'git',
    ['rev-parse', `${resolvedCommit}^{tree}`],
    { cwd: resolvedRoot, encoding: 'utf8' }
  ).trim();

  const lsTreeOutput = execFileSync(
    'git',
    ['ls-tree', '-r', resolvedCommit, '--', ...BUILD_INPUT_SCOPE],
    { cwd: resolvedRoot, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }
  );

  const rawLines = lsTreeOutput
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const entries = [];
  for (const line of rawLines) {
    const tabIdx = line.indexOf('\t');
    if (tabIdx === -1) {
      throw new Error(`INVALID_LS_TREE_LINE: ${line}`);
    }
    const meta = line.slice(0, tabIdx).split(/\s+/);
    const relPath = line.slice(tabIdx + 1);
    const gitMode = meta[0];
    const type = meta[1];
    const gitBlobSha = meta[2];
    if (type !== 'blob') {
      throw new Error(`UNSUPPORTED_GIT_OBJECT_TYPE: ${type} for ${relPath}`);
    }

    const bytes = execFileSync('git', ['cat-file', 'blob', gitBlobSha], {
      cwd: resolvedRoot,
      maxBuffer: 32 * 1024 * 1024,
    });

    const actualBlobSha = computeGitBlobSha1(bytes);
    if (actualBlobSha !== gitBlobSha) {
      throw new Error(`GIT_BLOB_MISMATCH: ${relPath} expected ${gitBlobSha}, got ${actualBlobSha}`);
    }

    const mode =
      relPath === 'ops/docker/entrypoint.sh' || gitMode === '100755' ? '0755' : '0644';
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');

    entries.push({
      path: relPath,
      mode,
      sizeBytes: bytes.length,
      sha256,
      gitBlobSha,
      bytes,
    });
  }

  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const archiveBuffer = createDeterministicTarGz(entries);
  const archiveFile = 'source.tar.gz';
  const archivePath = path.join(baselineDir, archiveFile);
  fs.writeFileSync(archivePath, archiveBuffer);

  const archiveSha256 = crypto.createHash('sha256').update(archiveBuffer).digest('hex');
  const canonicalTreeHash = computeCanonicalTreeHash(entries);

  const migrations = entries
    .filter((entry) => /^prisma\/migrations\/[^/]+\/migration\.sql$/.test(entry.path))
    .map((entry) => ({
      name: entry.path.split('/')[2],
      path: entry.path,
      sha256: entry.sha256,
      gitBlobSha: entry.gitBlobSha,
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const manifest = {
    schemaVersion: 2,
    baselineId,
    sourceKind: 'self-contained-archive',
    provenance: {
      extractedFromCommit: resolvedCommit,
      commitTreeHash,
      prNumber,
      generatorScript: 'ops/scripts/generate-release-baseline.mjs',
      description:
        'Immutable self-contained T18 Round 1 baseline archive (Release A) for reproducible rollback verification without candidate source contamination',
    },
    versionLabel,
    gitRevision: resolvedCommit,
    archive: {
      file: archiveFile,
      sha256: archiveSha256,
      sizeBytes: archiveBuffer.length,
    },
    buildInputScope: [...BUILD_INPUT_SCOPE],
    canonicalTreeHash,
    files: entries.map(({ bytes: _bytes, ...meta }) => meta),
    schemaCompatibility: {
      migrations,
      rotationPolicy:
        'Rotate after a major release or schema-breaking migration once verified on main; retain at least the active prior baseline archive under ops/release-baselines/ and update PRIOR_RELEASE_BASELINE in .github/workflows/ci.yml.',
    },
  };

  const manifestPath = path.join(baselineDir, 'manifest.json');
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

  return {
    baselineId,
    versionLabel,
    gitRevision: resolvedCommit,
    commitTreeHash,
    manifestPath,
    archivePath,
    archiveSha256,
    archiveSizeBytes: archiveBuffer.length,
    fileCount: entries.length,
    canonicalTreeHash,
    migrationCount: migrations.length,
  };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

if (isDirectRun) {
  const cliArgs = parseGeneratorCliArgs(process.argv.slice(2));
  const result = generateBaseline(cliArgs);
  console.log(JSON.stringify(result, null, 2));
}