import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  isValidRepresentableEpochMs,
  MAX_VALID_ISO_EPOCH_MS,
  runHealthCheck,
  safeEpochMsToIso,
} from '../../ops/cloudflare/health-monitor-worker/src/index.mjs';
import {
  BUILD_INPUT_SCOPE,
  computeDirectoryBuildHash,
  DEFAULT_BASELINE_MANIFEST,
  resolveAndMaterializeBaseline,
  verifyMigrationCompatibility,
} from '../../ops/scripts/release-baseline.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const STATE_KEY = 'lawoffice:health:last_state';
const FIXED_NOW_MS = Date.parse('2026-12-18T12:00:00.000Z');
const CANARY_SECRET_MARKER = 'SYNTHETIC_R4_CANARY_DO_NOT_LEAK_998877';

function isoAt(offsetMs = 0): string {
  return new Date(FIXED_NOW_MS + offsetMs).toISOString();
}

type BaselineInfo = {
  baselineId: string;
  sourceKind: string;
  versionLabel: string;
  gitRevision: string;
  sourceTreeHash: string;
  candidateTreeHash: string;
  manifestPath: string;
  archiveSha256: string;
  fileCount: number;
  migrations: Array<{ name: string; path: string; sha256: string; gitBlobSha: string }>;
  targetDir: string;
};

const resolveBaselineTyped = resolveAndMaterializeBaseline as unknown as (opts: {
  repoRoot?: string;
  manifestPath?: string;
  targetDir: string;
  candidateSha?: string;
}) => BaselineInfo;

const verifyMigrationCompatibilityTyped = verifyMigrationCompatibility as unknown as (opts: {
  baselineInfo: BaselineInfo;
  appliedMigrations: Array<{ name?: string; migration_name?: string; sha256?: string; checksum?: string }>;
}) => { ok: boolean; checkedCount: number; baselineMigrationCount: number; allMatched: boolean };

function copyCandidateWithoutGit(destRoot: string) {
  fs.mkdirSync(destRoot, { recursive: true });
  for (const item of BUILD_INPUT_SCOPE) {
    const srcPath = path.join(REPO_ROOT, item);
    if (fs.existsSync(srcPath)) {
      const destPath = path.join(destRoot, item);
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      fs.cpSync(srcPath, destPath, { recursive: true });
    }
  }
  fs.mkdirSync(path.join(destRoot, 'ops/release-baselines'), { recursive: true });
  fs.cpSync(
    path.join(REPO_ROOT, 'ops/release-baselines/t18-r1-6aa090e'),
    path.join(destRoot, 'ops/release-baselines/t18-r1-6aa090e'),
    { recursive: true }
  );
}

function collectRelativeFileHashes(rootDir: string): Map<string, string> {
  const result = new Map<string, string>();
  function walk(dir: string) {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0
    );
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = path.relative(rootDir, full).split(path.sep).join('/');
        const sha = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        result.set(rel, sha);
      }
    }
  }
  walk(rootDir);
  return result;
}

function buildSyntheticUstarTarGz(
  entries: Array<{ path: string; bytes: Buffer; mode?: string; typeflag?: string; linkname?: string }>
): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512, 0);
    const pathBuf = Buffer.from(entry.path, 'utf8');
    if (pathBuf.length > 100) {
      throw new Error(`Synthetic test path too long: ${entry.path}`);
    }
    header.write(entry.path, 0, 100, 'utf8');
    const modeOct = (entry.mode ?? '0644').padStart(7, '0');
    header.write(modeOct, 100, 7, 'ascii');
    header.write('0000000', 108, 7, 'ascii');
    header.write('0000000', 116, 7, 'ascii');
    const sizeOct = entry.bytes.length.toString(8).padStart(11, '0');
    header.write(sizeOct, 124, 11, 'ascii');
    header.write('00000000000', 136, 11, 'ascii');
    header.fill(0x20, 148, 156);
    header.write(entry.typeflag ?? '0', 156, 1, 'ascii');
    if (entry.linkname) {
      header.write(entry.linkname, 157, 100, 'utf8');
    }
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');

    let checksum = 0;
    for (let i = 0; i < 512; i += 1) {
      checksum += header[i];
    }
    header.write(checksum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
    header[154] = 0;
    header[155] = 0x20;

    chunks.push(header);
    if (entry.bytes.length > 0) {
      chunks.push(entry.bytes);
      const rem = entry.bytes.length % 512;
      if (rem !== 0) {
        chunks.push(Buffer.alloc(512 - rem, 0));
      }
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(chunks), { level: 9 });
}

function buildHealthyReady(timestamp = isoAt(0), overrides: Record<string, unknown> = {}) {
  return {
    status: 'pass',
    check: 'readiness',
    timestamp,
    database: { status: 'connected', latencyMs: 3 },
    operationalStatus: 'ok',
    checks: {
      worker: {
        status: 'healthy',
        restoreMode: false,
        ageSeconds: 8 as number | null,
        staleThresholdSeconds: 180,
        lastErrorCode: null as string | null,
      },
      disk: {
        status: 'ok',
        maxUsedPercent: 31.2 as number | null,
        warnPercent: 75,
        urgentPercent: 85,
      },
      backup: {
        status: 'healthy',
        reasonCode: 'OK',
        ageHours: 2.0 as number | null,
        maxAgeHours: 24,
      },
    },
    ...overrides,
  };
}

function buildFaultReady(
  kind: 'urgent' | 'failed' | 'warning' | 'stale' | 'missing' | 'backup_invalid',
  timestamp = isoAt(0),
  diskPercent = 92
) {
  const base = buildHealthyReady(timestamp);
  if (kind === 'urgent') {
    base.operationalStatus = 'critical';
    base.checks.disk = { status: 'urgent', maxUsedPercent: diskPercent, warnPercent: 75, urgentPercent: 85 };
  } else if (kind === 'failed') {
    base.operationalStatus = 'critical';
    base.checks.backup = { status: 'failed', reasonCode: 'LAST_ATTEMPT_FAILED', ageHours: 25, maxAgeHours: 24 };
  } else if (kind === 'warning') {
    base.operationalStatus = 'degraded';
    base.checks.disk = { status: 'warning', maxUsedPercent: 78, warnPercent: 75, urgentPercent: 85 };
  } else if (kind === 'stale') {
    base.operationalStatus = 'degraded';
    base.checks.worker = { status: 'stale', restoreMode: false, ageSeconds: 240, staleThresholdSeconds: 180, lastErrorCode: null };
  } else if (kind === 'missing') {
    base.operationalStatus = 'degraded';
    base.checks.backup = { status: 'unknown', reasonCode: 'MARKER_MISSING', ageHours: null, maxAgeHours: 24 };
  } else if (kind === 'backup_invalid') {
    base.operationalStatus = 'critical';
    base.checks.backup = { status: 'invalid', reasonCode: 'MARKER_INVALID', ageHours: null, maxAgeHours: 24 };
  }
  return { httpStatus: 200, body: base };
}

function createTrackedKv(initialRaw: string | null = null) {
  const store = new Map<string, string>();
  if (initialRaw !== null) {
    store.set(STATE_KEY, initialRaw);
  }
  let getCount = 0;
  let putCount = 0;
  let failGet = false;
  let failPut = false;

  const kv = {
    get: async (k: string) => {
      getCount += 1;
      if (failGet) throw new Error(`SYNTHETIC_KV_READ_ERROR_${CANARY_SECRET_MARKER}`);
      return store.get(k) ?? null;
    },
    put: async (k: string, v: string) => {
      putCount += 1;
      if (failPut) throw new Error(`SYNTHETIC_KV_WRITE_ERROR_${CANARY_SECRET_MARKER}`);
      store.set(k, v);
    },
  };

  return {
    kv,
    store,
    setFailGet: (v: boolean) => { failGet = v; },
    setFailPut: (v: boolean) => { failPut = v; },
    getStats: () => ({ getCount, putCount }),
    readParsed: () => {
      const raw = store.get(STATE_KEY);
      return raw ? JSON.parse(raw) : null;
    },
  };
}

describe('T18 Round 4 Permanent Regressions (R11a, R06a, R06c)', () => {
  describe('R11a: Self-Contained Baseline Immutability & Migration Compatibility', () => {
    it('materializes identical Release A without .git before and after editing src/app/page.tsx and adding candidate-only migration in B', () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lawoffice-r11a-probe-'));
      try {
        const candidateDir = path.join(tmpRoot, 'candidate-b');
        copyCandidateWithoutGit(candidateDir);
        expect(fs.existsSync(path.join(candidateDir, '.git'))).toBe(false);

        const destA1 = path.join(tmpRoot, 'rel-a-1');
        const res1 = resolveBaselineTyped({
          repoRoot: candidateDir,
          manifestPath: DEFAULT_BASELINE_MANIFEST,
          targetDir: destA1,
        });

        // Mutate candidate B: edit src/app/page.tsx + add candidate-only migration
        const pagePath = path.join(candidateDir, 'src/app/page.tsx');
        const origPage = fs.readFileSync(pagePath, 'utf8');
        fs.writeFileSync(pagePath, origPage + '\n// synthetic candidate-only edit\n', 'utf8');

        const candOnlyMigDir = path.join(candidateDir, 'prisma/migrations/20990101000100_candidate_only');
        fs.mkdirSync(candOnlyMigDir, { recursive: true });
        fs.writeFileSync(path.join(candOnlyMigDir, 'migration.sql'), '-- candidate only\nSELECT 1;\n', 'utf8');

        const destA2 = path.join(tmpRoot, 'rel-a-2');
        const res2 = resolveBaselineTyped({
          repoRoot: candidateDir,
          manifestPath: DEFAULT_BASELINE_MANIFEST,
          targetDir: destA2,
        });

        expect(res2.gitRevision).toBe(res1.gitRevision);
        expect(res2.sourceTreeHash).toBe(res1.sourceTreeHash);
        expect(res2.candidateTreeHash).not.toBe(res1.candidateTreeHash);

        const map1 = collectRelativeFileHashes(destA1);
        const map2 = collectRelativeFileHashes(destA2);
        expect([...map1.keys()]).toEqual([...map2.keys()]);
        for (const [rel, sha] of map1.entries()) {
          expect(map2.get(rel)).toBe(sha);
        }

        expect(fs.existsSync(path.join(destA2, 'prisma/migrations/20990101000100_candidate_only/migration.sql'))).toBe(false);
        const migs1 = fs.readdirSync(path.join(destA1, 'prisma/migrations')).sort();
        const migs2 = fs.readdirSync(path.join(destA2, 'prisma/migrations')).sort();
        expect(migs1).toEqual(migs2);

        const pageSha1 = crypto.createHash('sha256').update(fs.readFileSync(path.join(destA1, 'src/app/page.tsx'))).digest('hex');
        const pageSha2 = crypto.createHash('sha256').update(fs.readFileSync(path.join(destA2, 'src/app/page.tsx'))).digest('hex');
        expect(pageSha1).toBe(pageSha2);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    }, 60_000);

    it('isolates Release A from all candidate B mutations (existing migration edit, src/public add+delete, lockfile, schema.prisma, sentinel, and distinct git revisions)', () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lawoffice-r11a-iso-'));
      try {
        const baselineManifest = JSON.parse(
          fs.readFileSync(path.join(REPO_ROOT, DEFAULT_BASELINE_MANIFEST), 'utf8')
        );
        const expectedTreeHash: string = baselineManifest.canonicalTreeHash;

        const mutations: Array<{ name: string; mutate: (dir: string) => void }> = [
          {
            name: 'edit existing migration in B',
            mutate: (dir) => {
              const migFile = path.join(dir, 'prisma/migrations/20261111000000_init_auth/migration.sql');
              fs.appendFileSync(migFile, '\n-- edited in B\n', 'utf8');
            },
          },
          {
            name: 'add and delete files in src/ and public/',
            mutate: (dir) => {
              fs.writeFileSync(path.join(dir, 'src/r11a-added.ts'), 'export const x = 1;\n', 'utf8');
              const pubFiles = fs.readdirSync(path.join(dir, 'public'));
              if (pubFiles.length > 0) {
                fs.rmSync(path.join(dir, 'public', pubFiles[0]), { recursive: true, force: true });
              }
              fs.writeFileSync(path.join(dir, 'public/r11a-public.txt'), 'pub\n', 'utf8');
            },
          },
          {
            name: 'change package-lock.json',
            mutate: (dir) => {
              const lockPath = path.join(dir, 'package-lock.json');
              const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
              lock.name = 'mutated-lock-in-b';
              fs.writeFileSync(lockPath, JSON.stringify(lock, null, 2), 'utf8');
            },
          },
          {
            name: 'edit prisma/schema.prisma',
            mutate: (dir) => {
              fs.appendFileSync(path.join(dir, 'prisma/schema.prisma'), '\n// schema comment in B\n', 'utf8');
            },
          },
          {
            name: 'drop untracked synthetic sentinel in B',
            mutate: (dir) => {
              fs.writeFileSync(path.join(dir, 'src/UNTRACKED_SENTINEL.ts'), 'export const sentinel = true;\n', 'utf8');
            },
          },
        ];

        for (let i = 0; i < mutations.length; i += 1) {
          const candDir = path.join(tmpRoot, `cand-${i}`);
          copyCandidateWithoutGit(candDir);
          mutations[i].mutate(candDir);
          const outDir = path.join(tmpRoot, `out-${i}`);
          const res = resolveBaselineTyped({
            repoRoot: candDir,
            manifestPath: DEFAULT_BASELINE_MANIFEST,
            targetDir: outDir,
          });
          expect(res.sourceTreeHash, mutations[i].name).toBe(expectedTreeHash);
          expect(computeDirectoryBuildHash(outDir), mutations[i].name).toBe(expectedTreeHash);
        }

        // Two distinct committed B revisions in a real git repo -> identical materialized A
        const gitRepo = path.join(tmpRoot, 'git-b-revs');
        copyCandidateWithoutGit(gitRepo);
        const runGit = (args: string[]) => {
          const r = spawnSync('git', ['-c', 'core.autocrlf=false', ...args], {
            cwd: gitRepo,
            encoding: 'utf8',
            maxBuffer: 50 * 1024 * 1024,
          });
          if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
          return r.stdout.trim();
        };
        runGit(['init', '-b', 'main']);
        runGit(['config', 'user.email', 'r11a@office.test']);
        runGit(['config', 'user.name', 'R11a Test']);
        runGit(['add', '-A']);
        runGit(['commit', '-m', 'B rev 1']);
        const bRev1 = runGit(['rev-parse', 'HEAD']);
        const outRev1 = path.join(tmpRoot, 'out-rev1');
        const mat1 = resolveBaselineTyped({
          repoRoot: gitRepo,
          manifestPath: DEFAULT_BASELINE_MANIFEST,
          targetDir: outRev1,
          candidateSha: bRev1,
        });

        fs.writeFileSync(path.join(gitRepo, 'src/rev2-marker.ts'), 'export const rev = 2;\n', 'utf8');
        runGit(['add', 'src/rev2-marker.ts']);
        runGit(['commit', '-m', 'B rev 2']);
        const bRev2 = runGit(['rev-parse', 'HEAD']);
        const outRev2 = path.join(tmpRoot, 'out-rev2');
        const mat2 = resolveBaselineTyped({
          repoRoot: gitRepo,
          manifestPath: DEFAULT_BASELINE_MANIFEST,
          targetDir: outRev2,
          candidateSha: bRev2,
        });

        expect(mat1.sourceTreeHash).toBe(expectedTreeHash);
        expect(mat2.sourceTreeHash).toBe(expectedTreeHash);
        expect(mat1.candidateTreeHash).not.toBe(mat2.candidateTreeHash);
        expect(collectRelativeFileHashes(outRev1)).toEqual(collectRelativeFileHashes(outRev2));
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    }, 90_000);

    it('fails closed on corrupt/incomplete manifest, tampered archive, digest mismatch, extra tar entry, symlink/traversal tar entry, non-empty target, and identical tree', () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lawoffice-r11a-neg-'));
      try {
        const candDir = path.join(tmpRoot, 'cand');
        copyCandidateWithoutGit(candDir);

        // 1. Corrupt JSON manifest
        const badJsonDir = path.join(tmpRoot, 'bad-json');
        fs.cpSync(candDir, badJsonDir, { recursive: true });
        fs.writeFileSync(path.join(badJsonDir, DEFAULT_BASELINE_MANIFEST), '{not-valid-json', 'utf8');
        expect(() =>
          resolveBaselineTyped({ repoRoot: badJsonDir, manifestPath: DEFAULT_BASELINE_MANIFEST, targetDir: path.join(tmpRoot, 'out-bad-json') })
        ).toThrow(/INVALID_BASELINE_MANIFEST/);

        // 2. Incomplete manifest (missing archive metadata)
        const incompleteDir = path.join(tmpRoot, 'incomplete-manifest');
        fs.cpSync(candDir, incompleteDir, { recursive: true });
        const mIncomplete = JSON.parse(fs.readFileSync(path.join(incompleteDir, DEFAULT_BASELINE_MANIFEST), 'utf8'));
        delete mIncomplete.archive;
        fs.writeFileSync(path.join(incompleteDir, DEFAULT_BASELINE_MANIFEST), JSON.stringify(mIncomplete), 'utf8');
        expect(() =>
          resolveBaselineTyped({ repoRoot: incompleteDir, manifestPath: DEFAULT_BASELINE_MANIFEST, targetDir: path.join(tmpRoot, 'out-incomplete') })
        ).toThrow(/INVALID_BASELINE_ARCHIVE_META/);

        // 3. 1-byte tampered source.tar.gz
        const tamperedDir = path.join(tmpRoot, 'tampered-tar');
        fs.cpSync(candDir, tamperedDir, { recursive: true });
        const tarPath = path.join(tamperedDir, 'ops/release-baselines/t18-r1-6aa090e/source.tar.gz');
        const tarBytes = fs.readFileSync(tarPath);
        tarBytes[tarBytes.length - 1] ^= 0xff;
        fs.writeFileSync(tarPath, tarBytes);
        expect(() =>
          resolveBaselineTyped({ repoRoot: tamperedDir, manifestPath: DEFAULT_BASELINE_MANIFEST, targetDir: path.join(tmpRoot, 'out-tampered') })
        ).toThrow(/BASELINE_ARCHIVE_SHA256_MISMATCH/);

        // 4. Digest mismatch in manifest.files
        const digestMismatchDir = path.join(tmpRoot, 'digest-mismatch');
        fs.cpSync(candDir, digestMismatchDir, { recursive: true });
        const mDigest = JSON.parse(fs.readFileSync(path.join(digestMismatchDir, DEFAULT_BASELINE_MANIFEST), 'utf8'));
        mDigest.files[0].sha256 = '0'.repeat(64);
        fs.writeFileSync(path.join(digestMismatchDir, DEFAULT_BASELINE_MANIFEST), JSON.stringify(mDigest), 'utf8');
        expect(() =>
          resolveBaselineTyped({ repoRoot: digestMismatchDir, manifestPath: DEFAULT_BASELINE_MANIFEST, targetDir: path.join(tmpRoot, 'out-digest') })
        ).toThrow(/BASELINE_FILE_SHA256_MISMATCH/);

        // 5. Extra unexpected tar entry (with matching archive size/sha256)
        const extraTarDir = path.join(tmpRoot, 'extra-tar');
        fs.cpSync(candDir, extraTarDir, { recursive: true });
        const extraArchiveBuf = buildSyntheticUstarTarGz([
          { path: 'Dockerfile', bytes: Buffer.from('FROM node:22\n', 'utf8') },
          { path: 'unexpected-extra.txt', bytes: Buffer.from('evil\n', 'utf8') },
        ]);
        const extraTarPath = path.join(extraTarDir, 'ops/release-baselines/t18-r1-6aa090e/source.tar.gz');
        fs.writeFileSync(extraTarPath, extraArchiveBuf);
        const mExtra = JSON.parse(fs.readFileSync(path.join(extraTarDir, DEFAULT_BASELINE_MANIFEST), 'utf8'));
        mExtra.archive.sizeBytes = extraArchiveBuf.length;
        mExtra.archive.sha256 = crypto.createHash('sha256').update(extraArchiveBuf).digest('hex');
        fs.writeFileSync(path.join(extraTarDir, DEFAULT_BASELINE_MANIFEST), JSON.stringify(mExtra), 'utf8');
        expect(() =>
          resolveBaselineTyped({ repoRoot: extraTarDir, manifestPath: DEFAULT_BASELINE_MANIFEST, targetDir: path.join(tmpRoot, 'out-extra') })
        ).toThrow(/BASELINE_INVENTORY_MISMATCH/);

        // 6a. Unsafe symlink tar entry
        const symlinkTarDir = path.join(tmpRoot, 'symlink-tar');
        fs.cpSync(candDir, symlinkTarDir, { recursive: true });
        const symArchiveBuf = buildSyntheticUstarTarGz([
          { path: 'evil-link', bytes: Buffer.alloc(0), typeflag: '2', linkname: '/etc/passwd', mode: '0777' },
        ]);
        const symTarPath = path.join(symlinkTarDir, 'ops/release-baselines/t18-r1-6aa090e/source.tar.gz');
        fs.writeFileSync(symTarPath, symArchiveBuf);
        const mSym = JSON.parse(fs.readFileSync(path.join(symlinkTarDir, DEFAULT_BASELINE_MANIFEST), 'utf8'));
        mSym.archive.sizeBytes = symArchiveBuf.length;
        mSym.archive.sha256 = crypto.createHash('sha256').update(symArchiveBuf).digest('hex');
        fs.writeFileSync(path.join(symlinkTarDir, DEFAULT_BASELINE_MANIFEST), JSON.stringify(mSym), 'utf8');
        expect(() =>
          resolveBaselineTyped({ repoRoot: symlinkTarDir, manifestPath: DEFAULT_BASELINE_MANIFEST, targetDir: path.join(tmpRoot, 'out-sym') })
        ).toThrow(/UNSUPPORTED_TAR_ENTRY/);

        // 6b. Path-traversal tar entry
        const travTarDir = path.join(tmpRoot, 'trav-tar');
        fs.cpSync(candDir, travTarDir, { recursive: true });
        const travArchiveBuf = buildSyntheticUstarTarGz([
          { path: '../escape.txt', bytes: Buffer.from('escape\n', 'utf8') },
        ]);
        const travTarPath = path.join(travTarDir, 'ops/release-baselines/t18-r1-6aa090e/source.tar.gz');
        fs.writeFileSync(travTarPath, travArchiveBuf);
        const mTrav = JSON.parse(fs.readFileSync(path.join(travTarDir, DEFAULT_BASELINE_MANIFEST), 'utf8'));
        mTrav.archive.sizeBytes = travArchiveBuf.length;
        mTrav.archive.sha256 = crypto.createHash('sha256').update(travArchiveBuf).digest('hex');
        fs.writeFileSync(path.join(travTarDir, DEFAULT_BASELINE_MANIFEST), JSON.stringify(mTrav), 'utf8');
        expect(() =>
          resolveBaselineTyped({ repoRoot: travTarDir, manifestPath: DEFAULT_BASELINE_MANIFEST, targetDir: path.join(tmpRoot, 'out-trav') })
        ).toThrow(/UNSAFE_TAR_PATH/);

        // 7. Non-empty targetDir
        const nonEmptyTarget = path.join(tmpRoot, 'non-empty-target');
        fs.mkdirSync(nonEmptyTarget, { recursive: true });
        fs.writeFileSync(path.join(nonEmptyTarget, 'stale.txt'), 'stale', 'utf8');
        expect(() =>
          resolveBaselineTyped({ repoRoot: candDir, manifestPath: DEFAULT_BASELINE_MANIFEST, targetDir: nonEmptyTarget })
        ).toThrow(/NON_EMPTY_TARGET_DIR/);

        // 8. Identical A/B tree
        const matOut = path.join(tmpRoot, 'mat-valid');
        resolveBaselineTyped({ repoRoot: candDir, manifestPath: DEFAULT_BASELINE_MANIFEST, targetDir: matOut });
        const identicalCand = path.join(tmpRoot, 'identical-cand');
        fs.mkdirSync(identicalCand, { recursive: true });
        for (const item of BUILD_INPUT_SCOPE) {
          const matItem = path.join(matOut, item);
          if (fs.existsSync(matItem)) {
            const destItem = path.join(identicalCand, item);
            fs.mkdirSync(path.dirname(destItem), { recursive: true });
            fs.cpSync(matItem, destItem, { recursive: true });
          }
        }
        fs.mkdirSync(path.join(identicalCand, 'ops/release-baselines'), { recursive: true });
        fs.cpSync(
          path.join(candDir, 'ops/release-baselines/t18-r1-6aa090e'),
          path.join(identicalCand, 'ops/release-baselines/t18-r1-6aa090e'),
          { recursive: true }
        );
        expect(() =>
          resolveBaselineTyped({ repoRoot: identicalCand, manifestPath: DEFAULT_BASELINE_MANIFEST, targetDir: path.join(tmpRoot, 'out-ident') })
        ).toThrow(/IDENTICAL_BASELINE_TREE/);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    }, 60_000);

    it('verifyMigrationCompatibility passes on matching migrations and fails closed on absent or checksum-mismatched migrations', () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lawoffice-r11a-mig-'));
      try {
        const candDir = path.join(tmpRoot, 'cand');
        copyCandidateWithoutGit(candDir);
        const destA = path.join(tmpRoot, 'rel-a');
        const baselineInfo = resolveBaselineTyped({
          repoRoot: candDir,
          manifestPath: DEFAULT_BASELINE_MANIFEST,
          targetDir: destA,
        });

        const matchingApplied = baselineInfo.migrations.map((m) => ({
          name: m.name,
          checksum: m.sha256,
        }));

        expect(
          verifyMigrationCompatibilityTyped({
            baselineInfo,
            appliedMigrations: matchingApplied,
          })
        ).toEqual({
          ok: true,
          checkedCount: matchingApplied.length,
          baselineMigrationCount: baselineInfo.migrations.length,
          allMatched: true,
        });

        expect(() =>
          verifyMigrationCompatibilityTyped({
            baselineInfo,
            appliedMigrations: [
              ...matchingApplied,
              { name: '20990101000100_candidate_only', checksum: 'a'.repeat(64) },
            ],
          })
        ).toThrow(/INCOMPATIBLE_MIGRATION_ABSENT/);

        expect(() =>
          verifyMigrationCompatibilityTyped({
            baselineInfo,
            appliedMigrations: [
              {
                name: matchingApplied[0].name,
                checksum: matchingApplied[0].checksum === 'b'.repeat(64) ? 'c'.repeat(64) : 'b'.repeat(64),
              },
              ...matchingApplied.slice(1),
            ],
          })
        ).toThrow(/INCOMPATIBLE_MIGRATION_CHECKSUM/);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    });
  });

  describe('R06a & R06c: Malformed v2 State, Credible Recovery, Invalid Legacy Timestamps & Sanitization', () => {
    let server: http.Server;
    let baseUrl: string;
    let nextReady: { httpStatus: number; body: unknown } = {
      httpStatus: 200,
      body: buildHealthyReady(),
    };
    let webhookStatusQueue: number[] = [];
    let defaultWebhookStatus = 200;
    const readyRequests: Array<{ headers: http.IncomingHttpHeaders }> = [];
    const webhookAttempts: Array<{
      headers: http.IncomingHttpHeaders;
      rawBody: string;
      parsed: Record<string, unknown> | null;
      accepted: boolean;
    }> = [];

    beforeAll(async () => {
      server = http.createServer((req, res) => {
        if (req.url === '/api/health/ready') {
          readyRequests.push({ headers: req.headers });
          res.writeHead(nextReady.httpStatus, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(nextReady.body));
          return;
        }
        if (req.url === '/webhook' && req.method === 'POST') {
          const chunks: Buffer[] = [];
          req.on('data', (c) => chunks.push(c));
          req.on('end', () => {
            const rawBody = Buffer.concat(chunks).toString('utf8');
            const status = webhookStatusQueue.length > 0 ? webhookStatusQueue.shift()! : defaultWebhookStatus;
            const accepted = status >= 200 && status < 300;
            let parsed: Record<string, unknown> | null = null;
            try {
              parsed = JSON.parse(rawBody);
            } catch {
              parsed = null;
            }
            webhookAttempts.push({ headers: req.headers, rawBody, parsed, accepted });
            res.writeHead(status, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: accepted }));
          });
          return;
        }
        res.writeHead(404);
        res.end();
      });

      await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address() as { port: number };
          baseUrl = `http://127.0.0.1:${addr.port}`;
          resolve();
        });
      });
    });

    afterAll(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    function resetHarness() {
      readyRequests.length = 0;
      webhookAttempts.length = 0;
      webhookStatusQueue = [];
      defaultWebhookStatus = 200;
      nextReady = { httpStatus: 200, body: buildHealthyReady() };
    }

    function makeEnv(kv: unknown) {
      return {
        READINESS_URL: `${baseUrl}/api/health/ready`,
        ACCESS_CLIENT_ID: `cf-id-${CANARY_SECRET_MARKER}`,
        ACCESS_CLIENT_SECRET: `cf-secret-${CANARY_SECRET_MARKER}`,
        ALERT_WEBHOOK_URL: `${baseUrl}/webhook`,
        ALLOW_INSECURE_LOCAL_TEST_URL: 'true',
        REQUEST_TIMEOUT_MS: '500',
        WEBHOOK_TIMEOUT_MS: '500',
        ALERT_COOLDOWN_SECONDS: '1800',
        STATE_KV: kv,
      };
    }

    function acceptedEvents(): string[] {
      return webhookAttempts.filter((a) => a.accepted).map((a) => String(a.parsed?.event));
    }

    function assertNoCredentialOrCanaryLeak() {
      const bodies = webhookAttempts.map((a) => a.rawBody).join('\n');
      const headersJson = JSON.stringify(webhookAttempts.map((a) => a.headers)).toLowerCase();
      expect(bodies).not.toContain(CANARY_SECRET_MARKER);
      expect(bodies).not.toContain('SYNTHETIC_KV_');
      expect(headersJson).not.toContain('cf-access-client-id');
      expect(headersJson).not.toContain('cf-access-client-secret');
      expect(headersJson).not.toContain(CANARY_SECRET_MARKER.toLowerCase());
    }

    describe('R06a: Malformed v2 State & Credible Recovery', () => {
      it('rejects exact probe seed {"schemaVersion":2,"ok":false,"activeIncidentDelivered":false,"pendingIncidents":{"malformed":true}} on repeated healthy polls with zero recovery and zero KV.put', async () => {
        resetHarness();
        const seed = JSON.stringify({
          schemaVersion: 2,
          ok: false,
          activeIncidentDelivered: false,
          pendingIncidents: { malformed: true },
        });
        const tracked = createTrackedKv(seed);
        const env = makeEnv(tracked.kv);

        for (let i = 0; i < 3; i += 1) {
          nextReady = { httpStatus: 200, body: buildHealthyReady(isoAt(i * 10_000)) };
          const res = await runHealthCheck(env, fetch, () => FIXED_NOW_MS + i * 10_000);
          expect(res).toMatchObject({
            ok: false,
            event: 'STATE_CORRUPT',
            reason: 'STATE_CORRUPT',
            components: ['monitor:state_corrupt'],
            stateError: 'STATE_CORRUPT',
            statePersisted: false,
          });
        }

        expect(acceptedEvents()).not.toContain('HEALTH_RECOVERY');
        expect(tracked.getStats().putCount).toBe(0);
        expect(tracked.store.get(STATE_KEY)).toBe(seed);
        assertNoCredentialOrCanaryLeak();
      });

      it('fails closed on all wrong v2 shapes/types and fabricated pendingRecovery without false recovery or healthy overwrite', async () => {
        const malformedPayloads: Array<{ label: string; raw: unknown }> = [
          { label: 'pendingIncidents null', raw: { schemaVersion: 2, ok: false, activeIncidentDelivered: false, pendingIncidents: null } },
          { label: 'pendingIncidents string', raw: { schemaVersion: 2, ok: false, activeIncidentDelivered: false, pendingIncidents: 'bad' } },
          { label: 'pendingIncidents number', raw: { schemaVersion: 2, ok: false, activeIncidentDelivered: false, pendingIncidents: 42 } },
          { label: 'pendingIncidents object', raw: { schemaVersion: 2, ok: false, activeIncidentDelivered: false, pendingIncidents: { a: 1 } } },
          { label: 'ok "false"', raw: { schemaVersion: 2, ok: 'false', activeIncidentDelivered: false, pendingIncidents: [] } },
          { label: 'ok "true"', raw: { schemaVersion: 2, ok: 'true', activeIncidentDelivered: false, pendingIncidents: [] } },
          { label: 'ok 1', raw: { schemaVersion: 2, ok: 1, activeIncidentDelivered: false, pendingIncidents: [] } },
          { label: 'ok null', raw: { schemaVersion: 2, ok: null, activeIncidentDelivered: false, pendingIncidents: [] } },
          { label: 'activeIncidentDelivered "true"', raw: { schemaVersion: 2, ok: false, activeIncidentDelivered: 'true', pendingIncidents: [] } },
          { label: 'activeIncidentDelivered "false"', raw: { schemaVersion: 2, ok: false, activeIncidentDelivered: 'false', pendingIncidents: [] } },
          { label: 'pendingOverflow string', raw: { schemaVersion: 2, ok: false, activeIncidentDelivered: false, pendingIncidents: [], pendingOverflow: 'bad' } },
          { label: 'pendingOverflow array', raw: { schemaVersion: 2, ok: false, activeIncidentDelivered: false, pendingIncidents: [], pendingOverflow: [] } },
          { label: 'pendingOverflow number', raw: { schemaVersion: 2, ok: false, activeIncidentDelivered: false, pendingIncidents: [], pendingOverflow: 99 } },
          { label: 'pendingRecovery string', raw: { schemaVersion: 2, ok: false, activeIncidentDelivered: true, pendingIncidents: [], pendingRecovery: 'bad' } },
          { label: 'pendingRecovery array', raw: { schemaVersion: 2, ok: false, activeIncidentDelivered: true, pendingIncidents: [], pendingRecovery: [] } },
          {
            label: 'fabricated pendingRecovery without justification',
            raw: {
              schemaVersion: 2,
              ok: false,
              activeIncidentDelivered: false,
              pendingIncidents: [],
              pendingRecovery: {
                signature: 'OK|info||200',
                operationalStatus: 'ok',
                httpStatus: 200,
                observedAt: isoAt(0),
                attempts: 0,
              },
            },
          },
        ];

        for (const tc of malformedPayloads) {
          resetHarness();
          const rawJson = JSON.stringify(tc.raw);
          const tracked = createTrackedKv(rawJson);
          nextReady = { httpStatus: 200, body: buildHealthyReady(isoAt(0)) };
          const res = await runHealthCheck(makeEnv(tracked.kv), fetch, () => FIXED_NOW_MS);
          expect(res, tc.label).toMatchObject({
            ok: false,
            event: 'STATE_CORRUPT',
            stateError: 'STATE_CORRUPT',
            statePersisted: false,
          });
          expect(acceptedEvents(), tc.label).not.toContain('HEALTH_RECOVERY');
          expect(tracked.getStats().putCount, tc.label).toBe(0);
          expect(tracked.store.get(STATE_KEY), tc.label).toBe(rawJson);
        }
      });

      it('does not emit false HEALTH_RECOVERY for valid empty {ok:false, activeIncidentDelivered:false, pendingIncidents:[]}', async () => {
        resetHarness();
        const tracked = createTrackedKv(
          JSON.stringify({
            schemaVersion: 2,
            ok: false,
            activeIncidentDelivered: false,
            pendingIncidents: [],
          })
        );
        nextReady = { httpStatus: 200, body: buildHealthyReady(isoAt(0)) };
        const res = await runHealthCheck(makeEnv(tracked.kv), fetch, () => FIXED_NOW_MS);
        expect(res).toMatchObject({ ok: true, event: 'OK', alertSent: false, statePersisted: true });
        expect(acceptedEvents()).toEqual([]);
        expect(tracked.readParsed()).toMatchObject({ ok: true, activeIncidentDelivered: false, pendingIncidents: [] });
      });

      it('preserves positive controls: urgent 503->200, failed recovery retry, new incident during failed recovery, partial drain, overflow, first run, KV read outage, and POST ok + KV.put fail', async () => {
        // 1. urgent 503 -> healthy 200 -> exact [HEALTH_ALERT, HEALTH_RECOVERY] -> quiet
        resetHarness();
        let tracked = createTrackedKv();
        defaultWebhookStatus = 503;
        nextReady = buildFaultReady('urgent', isoAt(0));
        await runHealthCheck(makeEnv(tracked.kv), fetch, () => FIXED_NOW_MS);
        defaultWebhookStatus = 200;
        nextReady = { httpStatus: 200, body: buildHealthyReady(isoAt(10_000)) };
        await runHealthCheck(makeEnv(tracked.kv), fetch, () => FIXED_NOW_MS + 10_000);
        nextReady = { httpStatus: 200, body: buildHealthyReady(isoAt(20_000)) };
        const quiet = await runHealthCheck(makeEnv(tracked.kv), fetch, () => FIXED_NOW_MS + 20_000);
        expect(quiet).toMatchObject({ ok: true, event: 'OK', alertSent: false });
        expect(acceptedEvents()).toEqual(['HEALTH_ALERT', 'HEALTH_RECOVERY']);

        // 2. Failed recovery retry + new incident arriving during failed recovery retry
        resetHarness();
        tracked = createTrackedKv();
        nextReady = buildFaultReady('urgent', isoAt(0));
        await runHealthCheck(makeEnv(tracked.kv), fetch, () => FIXED_NOW_MS);

        defaultWebhookStatus = 503;
        nextReady = { httpStatus: 200, body: buildHealthyReady(isoAt(10_000)) };
        const recFail = await runHealthCheck(makeEnv(tracked.kv), fetch, () => FIXED_NOW_MS + 10_000);
        expect(recFail).toMatchObject({ ok: true, event: 'RECOVERY_DELIVERY_FAILED', alertSent: false });
        expect(tracked.readParsed()?.pendingRecovery).toBeTruthy();

        // New incident arrives while pendingRecovery is awaiting retry -> clears pendingRecovery, delivers new alert, recovers cleanly after
        defaultWebhookStatus = 200;
        nextReady = buildFaultReady('failed', isoAt(20_000));
        const newInc = await runHealthCheck(makeEnv(tracked.kv), fetch, () => FIXED_NOW_MS + 20_000);
        expect(newInc).toMatchObject({ ok: false, event: 'INCIDENT', alertSent: true });
        expect(tracked.readParsed()?.pendingRecovery).toBeNull();

        nextReady = { httpStatus: 200, body: buildHealthyReady(isoAt(30_000)) };
        const recClean = await runHealthCheck(makeEnv(tracked.kv), fetch, () => FIXED_NOW_MS + 30_000);
        expect(recClean).toMatchObject({ ok: true, event: 'RECOVERY', alertSent: true });
        expect(acceptedEvents()).toEqual(['HEALTH_ALERT', 'HEALTH_ALERT', 'HEALTH_RECOVERY']);

        // 3. Partial drain: 2 pending incidents, first POST 200, second POST 503 -> next poll drains second + recovers
        resetHarness();
        tracked = createTrackedKv();
        defaultWebhookStatus = 503;
        nextReady = buildFaultReady('urgent', isoAt(0));
        await runHealthCheck(makeEnv(tracked.kv), fetch, () => FIXED_NOW_MS);
        nextReady = buildFaultReady('warning', isoAt(10_000));
        await runHealthCheck(makeEnv(tracked.kv), fetch, () => FIXED_NOW_MS + 10_000);

        webhookStatusQueue = [200, 503, 503]; // first incident succeeds, second fails twice (retry)
        defaultWebhookStatus = 200;
        nextReady = { httpStatus: 200, body: buildHealthyReady(isoAt(20_000)) };
        const partial = await runHealthCheck(makeEnv(tracked.kv), fetch, () => FIXED_NOW_MS + 20_000);
        expect(partial).toMatchObject({ event: 'ALERT_DELIVERY_FAILED', alertSent: false });
        expect(tracked.readParsed()?.pendingIncidents).toHaveLength(1);

        nextReady = { httpStatus: 200, body: buildHealthyReady(isoAt(30_000)) };
        const drained = await runHealthCheck(makeEnv(tracked.kv), fetch, () => FIXED_NOW_MS + 30_000);
        expect(drained).toMatchObject({ ok: true, event: 'RECOVERY', alertSent: true });
        expect(acceptedEvents()).toEqual(['HEALTH_ALERT', 'HEALTH_ALERT', 'HEALTH_RECOVERY']);

        // 4. Overflow: disk:urgent + backup:failed + ALERT_QUEUE_OVERFLOW before HEALTH_RECOVERY
        resetHarness();
        tracked = createTrackedKv();
        defaultWebhookStatus = 503;
        const faultSeq: Array<'urgent' | 'warning' | 'stale' | 'missing' | 'backup_invalid' | 'failed'> = [
          'urgent',
          'warning',
          'stale',
          'missing',
          'backup_invalid',
          'failed',
        ];
        for (let i = 0; i < faultSeq.length; i += 1) {
          nextReady = buildFaultReady(faultSeq[i], isoAt(i * 5_000));
          await runHealthCheck(makeEnv(tracked.kv), fetch, () => FIXED_NOW_MS + i * 5_000);
        }
        defaultWebhookStatus = 200;
        nextReady = { httpStatus: 200, body: buildHealthyReady(isoAt(40_000)) };
        const ovRes = await runHealthCheck(makeEnv(tracked.kv), fetch, () => FIXED_NOW_MS + 40_000);
        expect(ovRes).toMatchObject({ ok: true, event: 'RECOVERY', alertSent: true });
        const ovPayloads = webhookAttempts.filter((a) => a.accepted).map((a) => a.parsed!);
        expect(ovPayloads.some((p) => Array.isArray(p.components) && p.components.includes('disk:urgent'))).toBe(true);
        expect(ovPayloads.some((p) => Array.isArray(p.components) && p.components.includes('backup:failed'))).toBe(true);
        expect(ovPayloads.some((p) => p.reason === 'ALERT_QUEUE_OVERFLOW')).toBe(true);
        expect(ovPayloads[ovPayloads.length - 1].event).toBe('HEALTH_RECOVERY');

        // 5. Genuine first run
        resetHarness();
        tracked = createTrackedKv();
        nextReady = { httpStatus: 200, body: buildHealthyReady(isoAt(0)) };
        const firstRun = await runHealthCheck(makeEnv(tracked.kv), fetch, () => FIXED_NOW_MS);
        expect(firstRun).toMatchObject({ ok: true, event: 'OK', alertSent: false, statePersisted: true });
        expect(tracked.readParsed()?.schemaVersion).toBe(2);

        // 6. KV read outage preserves existing state without KV.put
        const putsBeforeOutage = tracked.getStats().putCount;
        tracked.setFailGet(true);
        nextReady = { httpStatus: 200, body: buildHealthyReady(isoAt(10_000)) };
        const readFail = await runHealthCheck(makeEnv(tracked.kv), fetch, () => FIXED_NOW_MS + 10_000);
        expect(readFail).toMatchObject({ ok: false, event: 'STATE_READ_FAILED', statePersisted: false });
        expect(tracked.getStats().putCount).toBe(putsBeforeOutage);

        // 7. Successful POST + failed KV.put write
        resetHarness();
        tracked = createTrackedKv();
        tracked.setFailPut(true);
        nextReady = buildFaultReady('urgent', isoAt(0));
        const writeFail = await runHealthCheck(makeEnv(tracked.kv), fetch, () => FIXED_NOW_MS);
        expect(writeFail).toMatchObject({
          ok: false,
          event: 'INCIDENT',
          alertSent: true,
          statePersisted: false,
          stateError: 'STATE_WRITE_FAILED',
        });
        expect(acceptedEvents()).toEqual(['HEALTH_ALERT']);
        assertNoCredentialOrCanaryLeak();
      });
    });

    describe('R06c: Invalid Legacy Timestamp Availability & Sanitization', () => {
      it('handles exact probe seed {"schemaVersion":1,"ok":true,"lastObservedAtMs":1e20} with 91% urgent disk without throwing and delivers disk:urgent', async () => {
        resetHarness();
        const seed = JSON.stringify({ schemaVersion: 1, ok: true, lastObservedAtMs: 1e20 });
        const tracked = createTrackedKv(seed);
        const env = makeEnv(tracked.kv);

        nextReady = buildFaultReady('urgent', isoAt(0), 91);
        const r1 = await runHealthCheck(env, fetch, () => FIXED_NOW_MS);
        expect(r1).toMatchObject({
          ok: false,
          event: 'INCIDENT',
          alertSent: true,
          statePersisted: true,
        });
        expect(r1.components).toContain('disk:urgent');
        expect(acceptedEvents()).toEqual(['HEALTH_ALERT']);
        expect(webhookAttempts[0].parsed?.components).toContain('disk:urgent');

        // Repeated poll with same damaged KV + 503 then 200 -> disk:urgent delivered before recovery
        resetHarness();
        const tracked2 = createTrackedKv(seed);
        defaultWebhookStatus = 503;
        nextReady = buildFaultReady('urgent', isoAt(0), 91);
        const rFail = await runHealthCheck(makeEnv(tracked2.kv), fetch, () => FIXED_NOW_MS);
        expect(rFail).toMatchObject({ ok: false, event: 'ALERT_DELIVERY_FAILED', alertSent: false, statePersisted: true });

        defaultWebhookStatus = 200;
        nextReady = { httpStatus: 200, body: buildHealthyReady(isoAt(10_000)) };
        const rRec = await runHealthCheck(makeEnv(tracked2.kv), fetch, () => FIXED_NOW_MS + 10_000);
        expect(rRec).toMatchObject({ ok: true, event: 'RECOVERY', alertSent: true, statePersisted: true });
        expect(acceptedEvents()).toEqual(['HEALTH_ALERT', 'HEALTH_RECOVERY']);
        expect(webhookAttempts.find((a) => a.accepted && a.parsed?.event === 'HEALTH_ALERT')?.parsed?.components).toContain('disk:urgent');
        assertNoCredentialOrCanaryLeak();
      });

      it('migrates unversioned & valid legacy INCIDENT/RECOVERY preserving original timestamps, and handles all invalid/boundary timestamps and future lastDeliveredAtMs', async () => {
        // 1. Unversioned legacy record + valid legacy INCIDENT preserving original timestamp
        const originalObsMs = FIXED_NOW_MS - 120_000;
        const originalObsIso = new Date(originalObsMs).toISOString();
        resetHarness();
        const trackedInc = createTrackedKv(
          JSON.stringify({
            ok: false,
            lastObservedAtMs: originalObsMs,
            pendingNotification: {
              kind: 'INCIDENT',
              signature: 'OPERATIONAL_CRITICAL|critical|disk:urgent|200',
              severity: 'critical',
              reason: 'OPERATIONAL_CRITICAL',
              components: ['disk:urgent'],
              httpStatus: 200,
              attempts: 1,
            },
          })
        );
        nextReady = { httpStatus: 200, body: buildHealthyReady(isoAt(0)) };
        const rInc = await runHealthCheck(makeEnv(trackedInc.kv), fetch, () => FIXED_NOW_MS);
        expect(rInc).toMatchObject({ ok: true, event: 'RECOVERY', alertSent: true });
        const alertPayload = webhookAttempts.find((a) => a.parsed?.event === 'HEALTH_ALERT')?.parsed;
        expect(alertPayload?.observedAt).toBe(originalObsIso);

        // 2. Valid legacy RECOVERY preserving original timestamp
        resetHarness();
        const trackedRec = createTrackedKv(
          JSON.stringify({
            schemaVersion: 1,
            ok: true,
            lastObservedAtMs: originalObsMs,
            pendingNotification: {
              kind: 'RECOVERY',
              signature: 'OK|info||200',
              httpStatus: 200,
              attempts: 1,
            },
          })
        );
        nextReady = { httpStatus: 200, body: buildHealthyReady(isoAt(0)) };
        const rRec = await runHealthCheck(makeEnv(trackedRec.kv), fetch, () => FIXED_NOW_MS);
        expect(rRec).toMatchObject({ ok: true, event: 'RECOVERY', alertSent: true });
        expect(webhookAttempts[0].parsed?.observedAt).toBe(originalObsIso);

        // 3. All invalid/boundary lastObservedAtMs values under urgent fault
        const tsCases: unknown[] = [
          undefined,
          -1,
          MAX_VALID_ISO_EPOCH_MS,
          MAX_VALID_ISO_EPOCH_MS + 1,
          8.64e15,
          1e20,
          'not-a-number',
          null,
        ];
        for (const tsVal of tsCases) {
          resetHarness();
          const seedObj: Record<string, unknown> = { schemaVersion: 1, ok: true };
          if (tsVal !== undefined) seedObj.lastObservedAtMs = tsVal;
          const tracked = createTrackedKv(JSON.stringify(seedObj));
          nextReady = buildFaultReady('urgent', isoAt(0), 91);
          const res = await runHealthCheck(makeEnv(tracked.kv), fetch, () => FIXED_NOW_MS);
          expect(res, String(tsVal)).toMatchObject({ ok: false, event: 'INCIDENT', alertSent: true });
          expect(res.components).toContain('disk:urgent');
        }

        // 4. Future lastDeliveredAtMs does not trigger false cooldown suppression
        resetHarness();
        const sig = 'OPERATIONAL_CRITICAL|critical|disk:urgent|200';
        const trackedFuture = createTrackedKv(
          JSON.stringify({
            schemaVersion: 2,
            ok: false,
            activeIncidentDelivered: true,
            lastObservedSignature: sig,
            lastObservedAtMs: FIXED_NOW_MS + 60_000,
            lastDeliveredSignature: sig,
            lastDeliveredAtMs: FIXED_NOW_MS + 60_000,
            pendingIncidents: [],
            pendingOverflow: null,
            pendingRecovery: null,
          })
        );
        nextReady = buildFaultReady('urgent', isoAt(0), 91);
        const rFuture = await runHealthCheck(makeEnv(trackedFuture.kv), fetch, () => FIXED_NOW_MS);
        expect(rFuture.event).not.toBe('DEDUPLICATED');
        expect(rFuture).toMatchObject({ ok: false, event: 'INCIDENT', alertSent: true });
      });

      it('directly validates isValidRepresentableEpochMs and safeEpochMsToIso boundaries including NaN, Infinity, -Infinity', () => {
        const fallbackIso = isoAt(0);
        expect(isValidRepresentableEpochMs(0)).toBe(true);
        expect(isValidRepresentableEpochMs(FIXED_NOW_MS)).toBe(true);
        expect(isValidRepresentableEpochMs(MAX_VALID_ISO_EPOCH_MS)).toBe(true);

        expect(isValidRepresentableEpochMs(-1)).toBe(false);
        expect(isValidRepresentableEpochMs(MAX_VALID_ISO_EPOCH_MS + 1)).toBe(false);
        expect(isValidRepresentableEpochMs(8.64e15)).toBe(false);
        expect(isValidRepresentableEpochMs(1e20)).toBe(false);
        expect(isValidRepresentableEpochMs(Number.NaN)).toBe(false);
        expect(isValidRepresentableEpochMs(Number.POSITIVE_INFINITY)).toBe(false);
        expect(isValidRepresentableEpochMs(Number.NEGATIVE_INFINITY)).toBe(false);
        expect(isValidRepresentableEpochMs('1700000000000' as unknown as number)).toBe(false);

        expect(safeEpochMsToIso(0, fallbackIso)).toBe(fallbackIso);
        expect(safeEpochMsToIso(-1, fallbackIso)).toBe(fallbackIso);
        expect(safeEpochMsToIso(1e20, fallbackIso)).toBe(fallbackIso);
        expect(safeEpochMsToIso(Number.NaN, fallbackIso)).toBe(fallbackIso);
        expect(safeEpochMsToIso(Number.POSITIVE_INFINITY, fallbackIso)).toBe(fallbackIso);
        expect(safeEpochMsToIso(Number.NEGATIVE_INFINITY, fallbackIso)).toBe(fallbackIso);
        expect(safeEpochMsToIso(MAX_VALID_ISO_EPOCH_MS + 1, fallbackIso)).toBe(fallbackIso);
        expect(safeEpochMsToIso(MAX_VALID_ISO_EPOCH_MS, fallbackIso)).toBe('9999-12-31T23:59:59.999Z');
        expect(safeEpochMsToIso(FIXED_NOW_MS, fallbackIso)).toBe(new Date(FIXED_NOW_MS).toISOString());
      });
    });
  });
});
