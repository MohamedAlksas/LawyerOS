import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  runHealthCheck,
} from '../../ops/cloudflare/health-monitor-worker/src/index.mjs';
import {
  BUILD_INPUT_SCOPE,
  DEFAULT_BASELINE_MANIFEST,
  resolveAndMaterializeBaseline,
  verifyMigrationCompatibility,
} from '../../ops/scripts/release-baseline.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const GENERATOR_SCRIPT = path.join(REPO_ROOT, 'ops/scripts/generate-release-baseline.mjs');
const STATE_KEY = 'lawoffice:health:last_state';
const FIXED_NOW_MS = Date.parse('2026-12-18T12:00:00.000Z');
const CANARY_SECRET_MARKER = 'SYNTHETIC_R5_CANARY_DO_NOT_LEAK_554433';

const EXPECTED_BASELINE_COMMIT = '6aa090e6234fcf4ac8cb7775e8546c27591418ff';
const EXPECTED_COMMIT_TREE_HASH = 'f0ea4fb4d60f8224a1e07d3e7085dba56be0a86f';

function isoAt(offsetMs = 0): string {
  return new Date(FIXED_NOW_MS + offsetMs).toISOString();
}

type MigrationEntry = {
  name: string;
  path: string;
  sha256: string;
  gitBlobSha: string;
};

type BaselineInfo = {
  baselineId: string;
  sourceKind: string;
  versionLabel: string;
  gitRevision: string;
  extractedFromCommit?: string;
  commitTreeHash?: string;
  pinVerified?: boolean;
  sourceTreeHash: string;
  candidateTreeHash: string;
  manifestPath: string;
  archiveSha256: string;
  fileCount: number;
  migrations: MigrationEntry[];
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

function readRealManifest() {
  const manifestPath = path.join(REPO_ROOT, DEFAULT_BASELINE_MANIFEST);
  return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
}

function writeTamperedManifest(candDir: string, mutator: (manifest: Record<string, unknown>) => void) {
  const manifestPath = path.join(candDir, DEFAULT_BASELINE_MANIFEST);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
  mutator(manifest);
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  return manifestPath;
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

function computeGitBlobSha1(bytes: Buffer): string {
  const header = Buffer.from(`blob ${bytes.length}\0`, 'utf8');
  return crypto.createHash('sha1').update(header).update(bytes).digest('hex');
}

function computeCanonicalTreeHash(entries: Array<{ path: string; bytes: Buffer }>): string {
  const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const hash = crypto.createHash('sha256');
  for (const entry of sorted) {
    hash.update(entry.path, 'utf8');
    hash.update('\0', 'utf8');
    hash.update(entry.bytes);
    hash.update('\0', 'utf8');
  }
  return hash.digest('hex');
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
  diskPercent = 91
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

describe('T18 Round 5 Permanent Regressions (R11a Migration Inventory & Identity Pin, R06a Malformed Legacy Recovery)', () => {
  describe('R11a: Migration Inventory Binding', () => {
    it('rejects aliased candidate-only migration in manifest and in verifyMigrationCompatibility', () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lawoffice-r5-mig-alias-'));
      try {
        const candDir = path.join(tmpRoot, 'cand');
        copyCandidateWithoutGit(candDir);

        const realManifest = readRealManifest();
        const ms = realManifest.schemaCompatibility.migrations as MigrationEntry[];
        expect(ms.length).toBe(50);

        const manifestPath = writeTamperedManifest(candDir, (m) => {
          const sc = m.schemaCompatibility as { migrations: MigrationEntry[] };
          sc.migrations = [...ms, { ...ms[0], name: '20990101000100_candidate_only' }];
        });

        expect(() =>
          resolveBaselineTyped({
            repoRoot: candDir,
            manifestPath,
            targetDir: path.join(tmpRoot, 'out-alias'),
          })
        ).toThrow();

        // Direct verifyMigrationCompatibility check with aliased migration
        const cleanCand = path.join(tmpRoot, 'cand-clean');
        copyCandidateWithoutGit(cleanCand);
        const baselineInfo = resolveBaselineTyped({
          repoRoot: cleanCand,
          manifestPath: DEFAULT_BASELINE_MANIFEST,
          targetDir: path.join(tmpRoot, 'out-clean'),
        });

        const aliasedBaseline: BaselineInfo = {
          ...baselineInfo,
          migrations: [...baselineInfo.migrations, { ...ms[0], name: '20990101000100_candidate_only' }],
        };
        const appliedWithAlias = [
          ...ms.map((m) => ({ name: m.name, checksum: m.sha256 })),
          { name: '20990101000100_candidate_only', checksum: ms[0].sha256 },
        ];

        expect(() =>
          verifyMigrationCompatibilityTyped({
            baselineInfo: aliasedBaseline,
            appliedMigrations: appliedWithAlias,
          })
        ).toThrow();
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    }, 30_000);

    it('rejects same-count substitution, duplicate names/paths, swapped paths, omitted/extra rows, non-migration reference, wrong disk file type, modified SQL, and mismatched gitBlobSha', () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lawoffice-r5-mig-matrix-'));
      try {
        const realManifest = readRealManifest();
        const ms = realManifest.schemaCompatibility.migrations as MigrationEntry[];

        // 1. Same-count substitution (replace ms[49] with fictitious name + ms[0] path/hashes)
        {
          const candDir = path.join(tmpRoot, 'cand-subst');
          copyCandidateWithoutGit(candDir);
          const manifestPath = writeTamperedManifest(candDir, (m) => {
            const sc = m.schemaCompatibility as { migrations: MigrationEntry[] };
            sc.migrations = [...ms.slice(0, 49), { ...ms[0], name: '20990101000200_fictitious' }];
          });
          expect(() =>
            resolveBaselineTyped({ repoRoot: candDir, manifestPath, targetDir: path.join(tmpRoot, 'out-subst') })
          ).toThrow();
        }

        // 2. Duplicate migration names (same name, different path and same path)
        {
          const candDir = path.join(tmpRoot, 'cand-dupname-diffpath');
          copyCandidateWithoutGit(candDir);
          const manifestPath = writeTamperedManifest(candDir, (m) => {
            const sc = m.schemaCompatibility as { migrations: MigrationEntry[] };
            sc.migrations = [...ms, { ...ms[1], name: ms[0].name }];
          });
          expect(() =>
            resolveBaselineTyped({ repoRoot: candDir, manifestPath, targetDir: path.join(tmpRoot, 'out-dupname-diffpath') })
          ).toThrow();
        }
        {
          const candDir = path.join(tmpRoot, 'cand-dupname-samepath');
          copyCandidateWithoutGit(candDir);
          const manifestPath = writeTamperedManifest(candDir, (m) => {
            const sc = m.schemaCompatibility as { migrations: MigrationEntry[] };
            sc.migrations = [...ms, { ...ms[0] }];
          });
          expect(() =>
            resolveBaselineTyped({ repoRoot: candDir, manifestPath, targetDir: path.join(tmpRoot, 'out-dupname-samepath') })
          ).toThrow();
        }

        // 3. Swapped paths (migA with pathB and migB with pathA)
        {
          const candDir = path.join(tmpRoot, 'cand-swap');
          copyCandidateWithoutGit(candDir);
          const manifestPath = writeTamperedManifest(candDir, (m) => {
            const sc = m.schemaCompatibility as { migrations: MigrationEntry[] };
            sc.migrations = [
              { ...ms[1], name: ms[0].name },
              { ...ms[0], name: ms[1].name },
              ...ms.slice(2),
            ];
          });
          expect(() =>
            resolveBaselineTyped({ repoRoot: candDir, manifestPath, targetDir: path.join(tmpRoot, 'out-swap') })
          ).toThrow();
        }

        // 4. Omitted declared migration row (49 instead of 50)
        {
          const candDir = path.join(tmpRoot, 'cand-omit');
          copyCandidateWithoutGit(candDir);
          const manifestPath = writeTamperedManifest(candDir, (m) => {
            const sc = m.schemaCompatibility as { migrations: MigrationEntry[] };
            sc.migrations = ms.slice(0, 49);
          });
          expect(() =>
            resolveBaselineTyped({ repoRoot: candDir, manifestPath, targetDir: path.join(tmpRoot, 'out-omit') })
          ).toThrow();
        }

        // 5. Extra declared migration row (51)
        {
          const candDir = path.join(tmpRoot, 'cand-extra');
          copyCandidateWithoutGit(candDir);
          const manifestPath = writeTamperedManifest(candDir, (m) => {
            const sc = m.schemaCompatibility as { migrations: MigrationEntry[] };
            sc.migrations = [...ms, { ...ms[0], name: '20990101000300_extra' }];
          });
          expect(() =>
            resolveBaselineTyped({ repoRoot: candDir, manifestPath, targetDir: path.join(tmpRoot, 'out-extra') })
          ).toThrow();
        }

        // 6. Non-migration reference (Dockerfile)
        {
          const candDir = path.join(tmpRoot, 'cand-nonmig');
          copyCandidateWithoutGit(candDir);
          const dockerfileMeta = (realManifest.files as Array<{ path: string; sha256: string; gitBlobSha: string }>).find(
            (f) => f.path === 'Dockerfile'
          )!;
          const manifestPath = writeTamperedManifest(candDir, (m) => {
            const sc = m.schemaCompatibility as { migrations: MigrationEntry[] };
            sc.migrations = [
              ...ms.slice(0, 49),
              {
                name: '20990101000400_dockerfile_ref',
                path: dockerfileMeta.path,
                sha256: dockerfileMeta.sha256,
                gitBlobSha: dockerfileMeta.gitBlobSha,
              },
            ];
          });
          expect(() =>
            resolveBaselineTyped({ repoRoot: candDir, manifestPath, targetDir: path.join(tmpRoot, 'out-nonmig') })
          ).toThrow();
        }

        // 7. Mismatched gitBlobSha in manifest.schemaCompatibility.migrations
        {
          const candDir = path.join(tmpRoot, 'cand-blob');
          copyCandidateWithoutGit(candDir);
          const manifestPath = writeTamperedManifest(candDir, (m) => {
            const sc = m.schemaCompatibility as { migrations: MigrationEntry[] };
            sc.migrations = [
              { ...ms[0], gitBlobSha: ms[0].gitBlobSha === 'a'.repeat(40) ? 'b'.repeat(40) : 'a'.repeat(40) },
              ...ms.slice(1),
            ];
          });
          expect(() =>
            resolveBaselineTyped({ repoRoot: candDir, manifestPath, targetDir: path.join(tmpRoot, 'out-blob') })
          ).toThrow();
        }

        // 8. Materialized checks: positive controls (50/50 and 10/50), absent, checksum mismatch,
        //    direct verifyMigrationCompatibility duplicate/swapped/non-migration, modified SQL, wrong file type on disk
        {
          const candDir = path.join(tmpRoot, 'cand-disk');
          copyCandidateWithoutGit(candDir);
          const targetDir = path.join(tmpRoot, 'out-disk');
          const baselineInfo = resolveBaselineTyped({
            repoRoot: candDir,
            manifestPath: DEFAULT_BASELINE_MANIFEST,
            targetDir,
          });

          const allApplied = baselineInfo.migrations.map((m) => ({ name: m.name, checksum: m.sha256 }));

          // Positive control: 50/50
          expect(
            verifyMigrationCompatibilityTyped({ baselineInfo, appliedMigrations: allApplied })
          ).toEqual({
            ok: true,
            checkedCount: 50,
            baselineMigrationCount: 50,
            allMatched: true,
          });

          // Positive control: legitimate applied subset (first 10 of 50)
          expect(
            verifyMigrationCompatibilityTyped({ baselineInfo, appliedMigrations: allApplied.slice(0, 10) })
          ).toEqual({
            ok: true,
            checkedCount: 10,
            baselineMigrationCount: 50,
            allMatched: true,
          });

          // Absent applied migration
          expect(() =>
            verifyMigrationCompatibilityTyped({
              baselineInfo,
              appliedMigrations: [...allApplied, { name: '20990101000500_absent', checksum: 'a'.repeat(64) }],
            })
          ).toThrow(/INCOMPATIBLE_MIGRATION_ABSENT/);

          // Wrong applied checksum
          expect(() =>
            verifyMigrationCompatibilityTyped({
              baselineInfo,
              appliedMigrations: [
                { name: allApplied[0].name, checksum: allApplied[0].checksum === 'b'.repeat(64) ? 'c'.repeat(64) : 'b'.repeat(64) },
                ...allApplied.slice(1),
              ],
            })
          ).toThrow(/INCOMPATIBLE_MIGRATION_CHECKSUM/);

          // Direct verifyMigrationCompatibility with duplicate names
          expect(() =>
            verifyMigrationCompatibilityTyped({
              baselineInfo: {
                ...baselineInfo,
                migrations: [...baselineInfo.migrations, { ...baselineInfo.migrations[0] }],
              },
              appliedMigrations: allApplied,
            })
          ).toThrow();

          // Direct verifyMigrationCompatibility with swapped paths
          expect(() =>
            verifyMigrationCompatibilityTyped({
              baselineInfo: {
                ...baselineInfo,
                migrations: [
                  { ...baselineInfo.migrations[1], name: baselineInfo.migrations[0].name },
                  { ...baselineInfo.migrations[0], name: baselineInfo.migrations[1].name },
                  ...baselineInfo.migrations.slice(2),
                ],
              },
              appliedMigrations: allApplied,
            })
          ).toThrow();

          // Modified SQL on disk after materialization
          const firstMigPath = path.join(targetDir, baselineInfo.migrations[0].path);
          const originalSql = fs.readFileSync(firstMigPath);
          fs.writeFileSync(firstMigPath, Buffer.concat([originalSql, Buffer.from('\n-- tampered\n')]));
          expect(() =>
            verifyMigrationCompatibilityTyped({ baselineInfo, appliedMigrations: allApplied })
          ).toThrow(/BASELINE_MIGRATION_TAMPERED/);

          // Wrong file type on disk (replace migration.sql with a directory)
          fs.rmSync(firstMigPath, { force: true });
          fs.mkdirSync(firstMigPath, { recursive: true });
          expect(() =>
            verifyMigrationCompatibilityTyped({ baselineInfo, appliedMigrations: allApplied })
          ).toThrow();
        }
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    }, 60_000);
  });

  describe('R11a: Release Identity Pin & Generator CLI', () => {
    it('rejects single-field, missing/malformed provenance, coordinated revision/archive swaps, untrusted baselineId, and version/tree mismatches', () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lawoffice-r5-pin-'));
      try {
        const cases: Array<{ label: string; pattern: RegExp; mutate: (m: Record<string, unknown>, candDir: string) => void }> = [
          {
            label: 'single-field gitRevision edit',
            pattern: /BASELINE_REVISION_MISMATCH/,
            mutate: (m) => {
              m.gitRevision = '1'.repeat(40);
            },
          },
          {
            label: 'changed provenance.extractedFromCommit alone',
            pattern: /BASELINE_REVISION_MISMATCH/,
            mutate: (m) => {
              const p = m.provenance as Record<string, unknown>;
              p.extractedFromCommit = '1'.repeat(40);
            },
          },
          {
            label: 'missing provenance object',
            pattern: /PROVENANCE|MISSING/,
            mutate: (m) => {
              delete m.provenance;
            },
          },
          {
            label: 'non-40-hex provenance.extractedFromCommit',
            pattern: /PROVENANCE|REVISION|HEX/i,
            mutate: (m) => {
              const p = m.provenance as Record<string, unknown>;
              p.extractedFromCommit = 'not-a-sha';
            },
          },
          {
            label: 'non-40-hex provenance.commitTreeHash',
            pattern: /PROVENANCE|TREE|HEX/i,
            mutate: (m) => {
              const p = m.provenance as Record<string, unknown>;
              p.commitTreeHash = 'bad-tree-hash';
            },
          },
          {
            label: '64-hex in provenance.commitTreeHash',
            pattern: /PROVENANCE|TREE|HEX/i,
            mutate: (m) => {
              const p = m.provenance as Record<string, unknown>;
              p.commitTreeHash = 'a'.repeat(64);
            },
          },
          {
            label: '40-hex in canonicalTreeHash',
            pattern: /CANONICAL|TREE|HEX/i,
            mutate: (m) => {
              m.canonicalTreeHash = 'a'.repeat(40);
            },
          },
          {
            label: 'coordinated revision edit',
            pattern: /BASELINE_PIN_REVISION_MISMATCH/,
            mutate: (m) => {
              m.gitRevision = '1'.repeat(40);
              const p = m.provenance as Record<string, unknown>;
              p.extractedFromCommit = '1'.repeat(40);
            },
          },
          {
            label: 'untrusted baselineId',
            pattern: /UNTRUSTED_BASELINE_ID/,
            mutate: (m) => {
              m.baselineId = 't18-r5-untrusted';
            },
          },
          {
            label: 'mismatched versionLabel',
            pattern: /BASELINE_PIN_VERSION_MISMATCH/,
            mutate: (m) => {
              m.versionLabel = 'rel-forged';
            },
          },
          {
            label: 'mismatched commitTreeHash',
            pattern: /BASELINE_PIN_COMMIT_TREE_MISMATCH/,
            mutate: (m) => {
              const p = m.provenance as Record<string, unknown>;
              p.commitTreeHash = '2'.repeat(40);
            },
          },
          {
            label: 'mismatched canonicalTreeHash',
            pattern: /BASELINE_PIN_CANONICAL_TREE_MISMATCH/,
            mutate: (m) => {
              m.canonicalTreeHash = '3'.repeat(64);
            },
          },
        ];

        for (let i = 0; i < cases.length; i += 1) {
          const tc = cases[i];
          const candDir = path.join(tmpRoot, `cand-${i}`);
          copyCandidateWithoutGit(candDir);
          const manifestPath = writeTamperedManifest(candDir, (m) => tc.mutate(m, candDir));
          const targetDir = path.join(tmpRoot, `out-${i}`);
          expect(
            () => resolveBaselineTyped({ repoRoot: candDir, manifestPath, targetDir }),
            tc.label
          ).toThrow(tc.pattern);
        }

        // Coordinated archive swap: valid synthetic archive + matching manifest.archive + matching manifest.files
        // Must be rejected BEFORE extraction with BASELINE_PIN_ARCHIVE_SHA256_MISMATCH
        {
          const candDir = path.join(tmpRoot, 'cand-archive-swap');
          copyCandidateWithoutGit(candDir);
          const migBytes = Buffer.from('-- synthetic migration\nSELECT 1;\n', 'utf8');
          const migPath = 'prisma/migrations/20260101000000_init/migration.sql';
          const pkgBytes = Buffer.from('{"name":"forged"}\n', 'utf8');
          const entryList = [
            { path: 'package.json', mode: '0644', bytes: pkgBytes },
            { path: migPath, mode: '0644', bytes: migBytes },
          ];
          const forgedArchive = buildSyntheticUstarTarGz(entryList);
          const forgedArchiveSha = crypto.createHash('sha256').update(forgedArchive).digest('hex');
          const forgedCanonicalTree = computeCanonicalTreeHash(entryList);

          const archiveOutPath = path.join(candDir, 'ops/release-baselines/t18-r1-6aa090e/source.tar.gz');
          fs.writeFileSync(archiveOutPath, forgedArchive);

          const manifestPath = writeTamperedManifest(candDir, (m) => {
            m.archive = {
              file: 'source.tar.gz',
              sha256: forgedArchiveSha,
              sizeBytes: forgedArchive.length,
            };
            m.canonicalTreeHash = forgedCanonicalTree;
            m.files = entryList.map((e) => ({
              path: e.path,
              mode: e.mode,
              sizeBytes: e.bytes.length,
              sha256: crypto.createHash('sha256').update(e.bytes).digest('hex'),
              gitBlobSha: computeGitBlobSha1(e.bytes),
            }));
            m.schemaCompatibility = {
              migrations: [
                {
                  name: '20260101000000_init',
                  path: migPath,
                  sha256: crypto.createHash('sha256').update(migBytes).digest('hex'),
                  gitBlobSha: computeGitBlobSha1(migBytes),
                },
              ],
            };
          });

          const preExtractTarget = path.join(tmpRoot, 'out-archive-swap');
          expect(() =>
            resolveBaselineTyped({ repoRoot: candDir, manifestPath, targetDir: preExtractTarget })
          ).toThrow(/BASELINE_PIN_ARCHIVE_SHA256_MISMATCH/);
          expect(fs.existsSync(preExtractTarget)).toBe(false);
        }
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    }, 60_000);

    it('succeeds offline without .git and in a fresh single-branch squash clone where 6aa090e is absent, returning pinVerified metadata', () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lawoffice-r5-pin-ok-'));
      try {
        // 1. Offline without .git
        const candNoGit = path.join(tmpRoot, 'cand-nogit');
        copyCandidateWithoutGit(candNoGit);
        expect(fs.existsSync(path.join(candNoGit, '.git'))).toBe(false);

        const resNoGit = resolveBaselineTyped({
          repoRoot: candNoGit,
          manifestPath: DEFAULT_BASELINE_MANIFEST,
          targetDir: path.join(tmpRoot, 'out-nogit'),
        });
        expect(resNoGit.pinVerified).toBe(true);
        expect(resNoGit.extractedFromCommit).toBe(EXPECTED_BASELINE_COMMIT);
        expect(resNoGit.commitTreeHash).toBe(EXPECTED_COMMIT_TREE_HASH);

        // 2. Fresh single-branch squash clone where 6aa090e is absent
        const squashRepo = path.join(tmpRoot, 'squash-clone');
        copyCandidateWithoutGit(squashRepo);
        execFileSync('git', ['init'], { cwd: squashRepo, stdio: 'ignore' });
        execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: squashRepo, stdio: 'ignore' });
        execFileSync('git', ['config', 'user.name', 'Test'], { cwd: squashRepo, stdio: 'ignore' });
        execFileSync('git', ['add', '.'], { cwd: squashRepo, stdio: 'ignore' });
        execFileSync('git', ['commit', '-m', 'squash'], { cwd: squashRepo, stdio: 'ignore' });

        const has6aa = spawnSync('git', ['cat-file', '-e', `${EXPECTED_BASELINE_COMMIT}^{commit}`], {
          cwd: squashRepo,
        });
        expect(has6aa.status).not.toBe(0);

        const resSquash = resolveBaselineTyped({
          repoRoot: squashRepo,
          manifestPath: DEFAULT_BASELINE_MANIFEST,
          targetDir: path.join(tmpRoot, 'out-squash'),
        });
        expect(resSquash.pinVerified).toBe(true);
        expect(resSquash.extractedFromCommit).toBe(EXPECTED_BASELINE_COMMIT);
        expect(resSquash.commitTreeHash).toBe(EXPECTED_COMMIT_TREE_HASH);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    }, 30_000);

    it('generator CLI writes manifest.json, source.tar.gz, and JSON summary to disposable --out-dir and fails closed on invalid CLI flags', () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lawoffice-r5-gen-cli-'));
      try {
        // Isolated disposable git repo so ops/release-baselines/t18-r1-6aa090e/ in REPO_ROOT is never touched
        const cloneDir = path.join(tmpRoot, 'repo-clone');
        copyCandidateWithoutGit(cloneDir);
        execFileSync('git', ['init'], { cwd: cloneDir, stdio: 'ignore' });
        execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: cloneDir, stdio: 'ignore' });
        execFileSync('git', ['config', 'user.name', 'Test'], { cwd: cloneDir, stdio: 'ignore' });
        execFileSync('git', ['add', '.'], { cwd: cloneDir, stdio: 'ignore' });
        execFileSync('git', ['commit', '-m', 'disposable-head'], { cwd: cloneDir, stdio: 'ignore' });

        const outDir = path.join(tmpRoot, 'disposable-out');
        const okRun = spawnSync(
          process.execPath,
          [
            GENERATOR_SCRIPT,
            '--commit=HEAD',
            '--baseline-id=t18-r5-test-baseline',
            '--version-label=rel-test-r5',
            `--out-dir=${outDir}`,
          ],
          { cwd: cloneDir, encoding: 'utf8' }
        );
        expect(okRun.status, okRun.stderr).toBe(0);
        expect(fs.existsSync(path.join(outDir, 'manifest.json'))).toBe(true);
        expect(fs.existsSync(path.join(outDir, 'source.tar.gz'))).toBe(true);

        const summary = JSON.parse(okRun.stdout) as Record<string, unknown>;
        expect(summary).toMatchObject({
          baselineId: 't18-r5-test-baseline',
          versionLabel: 'rel-test-r5',
        });
        expect(typeof summary.gitRevision).toBe('string');
        expect((summary.gitRevision as string)).toMatch(/^[0-9a-f]{40}$/);
        expect(typeof summary.commitTreeHash).toBe('string');
        expect((summary.commitTreeHash as string)).toMatch(/^[0-9a-f]{40}$/);
        expect(typeof summary.archiveSha256).toBe('string');
        expect((summary.archiveSha256 as string)).toMatch(/^[0-9a-f]{64}$/);
        expect(typeof summary.canonicalTreeHash).toBe('string');
        expect((summary.canonicalTreeHash as string)).toMatch(/^[0-9a-f]{64}$/);
        expect(typeof summary.fileCount).toBe('number');
        expect((summary.fileCount as number)).toBeGreaterThan(0);
        expect(typeof summary.migrationCount).toBe('number');
        expect((summary.migrationCount as number)).toBeGreaterThanOrEqual(50);

        // Fail-closed invalid CLI flags
        const invalidRuns = [
          ['--commit=bad', `--out-dir=${path.join(tmpRoot, 'bad1')}`],
          ['--out-dir='],
          ['--unknown-flag=1', `--out-dir=${path.join(tmpRoot, 'bad2')}`],
        ];
        for (const args of invalidRuns) {
          const badRun = spawnSync(process.execPath, [GENERATOR_SCRIPT, ...args], {
            cwd: cloneDir,
            encoding: 'utf8',
          });
          expect(badRun.status, `expected non-zero exit for ${args.join(' ')}`).not.toBe(0);
        }
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    }, 60_000);
  });

  describe('R06a: Malformed Legacy Recovery & Valid Controls', () => {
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

    it('rejects exact malformed legacy RECOVERY records on repeated healthy polls and delivers disk:urgent without KV overwrite or secret leak', async () => {
      const exactMalformedSeeds = [
        { schemaVersion: 1, ok: true, pendingNotification: { kind: 'RECOVERY' } },
        { ok: true, pendingNotification: { kind: 'RECOVERY' } },
      ];

      for (const seedObj of exactMalformedSeeds) {
        const seed = JSON.stringify(seedObj);

        // Repeated healthy polls -> STATE_CORRUPT, 0 HEALTH_RECOVERY, 0 KV.put
        resetHarness();
        const trackedHealthy = createTrackedKv(seed);
        for (let i = 0; i < 3; i += 1) {
          nextReady = { httpStatus: 200, body: buildHealthyReady(isoAt(i * 10_000)) };
          const res = await runHealthCheck(makeEnv(trackedHealthy.kv), fetch, () => FIXED_NOW_MS + i * 10_000);
          expect(res).toMatchObject({
            ok: false,
            event: 'STATE_CORRUPT',
            stateError: 'STATE_CORRUPT',
            statePersisted: false,
          });
        }
        expect(acceptedEvents()).not.toContain('HEALTH_RECOVERY');
        expect(trackedHealthy.getStats().putCount).toBe(0);
        expect(trackedHealthy.store.get(STATE_KEY)).toBe(seed);
        assertNoCredentialOrCanaryLeak();

        // Urgent poll (disk:urgent at 91%) -> critical HEALTH_ALERT delivered, STATE_CORRUPT, statePersisted: false, 0 KV.put
        resetHarness();
        const trackedUrgent = createTrackedKv(seed);
        nextReady = buildFaultReady('urgent', isoAt(0), 91);
        const urgentRes = await runHealthCheck(makeEnv(trackedUrgent.kv), fetch, () => FIXED_NOW_MS);
        expect(urgentRes).toMatchObject({
          ok: false,
          stateError: 'STATE_CORRUPT',
          statePersisted: false,
        });
        expect(acceptedEvents()).toContain('HEALTH_ALERT');
        expect(acceptedEvents()).not.toContain('HEALTH_RECOVERY');
        const alertPayload = webhookAttempts.find((a) => a.accepted && a.parsed?.event === 'HEALTH_ALERT')?.parsed;
        expect(alertPayload?.severity).toBe('critical');
        expect(alertPayload?.components).toContain('disk:urgent');
        expect(trackedUrgent.getStats().putCount).toBe(0);
        expect(trackedUrgent.store.get(STATE_KEY)).toBe(seed);
        assertNoCredentialOrCanaryLeak();
      }
    });

    it('fails closed (STATE_CORRUPT, 0 HEALTH_RECOVERY, 0 KV.put) for full matrix of malformed legacy RECOVERY metadata in v1 and unversioned forms', async () => {
      const validBasePn = {
        kind: 'RECOVERY',
        signature: 'OK|info||200',
        httpStatus: 200,
        attempts: 1,
      };

      const badPendingVariants: Array<{ label: string; pn: Record<string, unknown> }> = [
        { label: 'missing signature', pn: { kind: 'RECOVERY', httpStatus: 200, attempts: 1 } },
        { label: 'missing httpStatus', pn: { kind: 'RECOVERY', signature: 'OK|info||200', attempts: 1 } },
        { label: 'missing attempts', pn: { kind: 'RECOVERY', signature: 'OK|info||200', httpStatus: 200 } },
        { label: 'invalid signature INVALID', pn: { ...validBasePn, signature: 'INVALID' } },
        { label: 'invalid signature OPERATIONAL_CRITICAL', pn: { ...validBasePn, signature: 'OPERATIONAL_CRITICAL|critical|disk:urgent|200' } },
        { label: 'invalid signature number 123', pn: { ...validBasePn, signature: 123 } },
        { label: 'invalid httpStatus 503', pn: { ...validBasePn, httpStatus: 503 } },
        { label: 'invalid httpStatus 204', pn: { ...validBasePn, httpStatus: 204 } },
        { label: 'invalid httpStatus 0', pn: { ...validBasePn, httpStatus: 0 } },
        { label: 'invalid httpStatus "200"', pn: { ...validBasePn, httpStatus: '200' } },
        { label: 'invalid attempts 0', pn: { ...validBasePn, attempts: 0 } },
        { label: 'invalid attempts -1', pn: { ...validBasePn, attempts: -1 } },
        { label: 'invalid attempts 1.5', pn: { ...validBasePn, attempts: 1.5 } },
        { label: 'invalid attempts "1"', pn: { ...validBasePn, attempts: '1' } },
        { label: 'invalid attempts true', pn: { ...validBasePn, attempts: true } },
        { label: 'contradictory severity critical', pn: { ...validBasePn, severity: 'critical' } },
        { label: 'contradictory reason OPERATIONAL_CRITICAL', pn: { ...validBasePn, reason: 'OPERATIONAL_CRITICAL' } },
        { label: 'contradictory components [disk:urgent]', pn: { ...validBasePn, components: ['disk:urgent'] } },
        { label: 'contradictory operationalStatus critical', pn: { ...validBasePn, operationalStatus: 'critical' } },
        { label: 'contradictory observedAt bad', pn: { ...validBasePn, observedAt: 'bad' } },
      ];

      const parentVariants: Array<{ label: string; record: Record<string, unknown> }> = [
        { label: 'parent ok:false with RECOVERY', record: { schemaVersion: 1, ok: false, pendingNotification: validBasePn } },
        { label: 'parent ok:"true" with RECOVERY', record: { schemaVersion: 1, ok: 'true', pendingNotification: validBasePn } },
        { label: 'parent ok omitted with RECOVERY', record: { schemaVersion: 1, pendingNotification: validBasePn } },
        {
          label: 'parent contradictory lastObservedSignature with RECOVERY',
          record: {
            schemaVersion: 1,
            ok: true,
            lastObservedSignature: 'OPERATIONAL_CRITICAL|critical|disk:urgent|200',
            pendingNotification: validBasePn,
          },
        },
        {
          label: 'parent oversized lastObservedAtMs 1e20 with RECOVERY',
          record: {
            schemaVersion: 1,
            ok: true,
            lastObservedAtMs: 1e20,
            pendingNotification: validBasePn,
          },
        },
      ];

      const allCases: Array<{ label: string; rawObj: Record<string, unknown> }> = [];
      for (const v of badPendingVariants) {
        allCases.push({ label: `v1 ${v.label}`, rawObj: { schemaVersion: 1, ok: true, pendingNotification: v.pn } });
        allCases.push({ label: `unversioned ${v.label}`, rawObj: { ok: true, pendingNotification: v.pn } });
      }
      for (const p of parentVariants) {
        allCases.push({ label: p.label, rawObj: p.record });
      }

      for (const tc of allCases) {
        resetHarness();
        const seed = JSON.stringify(tc.rawObj);
        const tracked = createTrackedKv(seed);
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
        expect(tracked.store.get(STATE_KEY), tc.label).toBe(seed);
      }
    });

    it('preserves valid legacy RECOVERY controls (v1, unversioned, 6aa090e shape, omitted timestamp fallback), 503->200 retry, urgent incident preemption, valid INCIDENT, and R06c 1e20', async () => {
      const exactTsMs = 1797768000000;
      const exactTsIso = new Date(exactTsMs).toISOString();

      // 1. Exact valid control (v1), unversioned equivalent, 6aa090e shape, and omitted lastObservedAtMs fallback
      const validControls: Array<{ label: string; raw: Record<string, unknown>; expectedObservedAt: string }> = [
        {
          label: 'v1 exact valid control',
          raw: {
            schemaVersion: 1,
            ok: true,
            lastObservedAtMs: exactTsMs,
            pendingNotification: {
              kind: 'RECOVERY',
              signature: 'OK|info||200',
              httpStatus: 200,
              attempts: 1,
            },
          },
          expectedObservedAt: exactTsIso,
        },
        {
          label: 'unversioned exact valid control',
          raw: {
            ok: true,
            lastObservedAtMs: exactTsMs,
            pendingNotification: {
              kind: 'RECOVERY',
              signature: 'OK|info||200',
              httpStatus: 200,
              attempts: 1,
            },
          },
          expectedObservedAt: exactTsIso,
        },
        {
          label: '6aa090e historical shape',
          raw: {
            schemaVersion: 1,
            ok: true,
            lastObservedAtMs: exactTsMs,
            pendingNotification: {
              kind: 'RECOVERY',
              signature: 'OK|info||200',
              severity: 'info',
              reason: 'RECOVERED',
              components: [],
              httpStatus: 200,
              attempts: 1,
            },
          },
          expectedObservedAt: exactTsIso,
        },
        {
          label: 'omitted lastObservedAtMs fallback',
          raw: {
            schemaVersion: 1,
            ok: true,
            pendingNotification: {
              kind: 'RECOVERY',
              signature: 'OK|info||200',
              httpStatus: 200,
              attempts: 1,
            },
          },
          expectedObservedAt: isoAt(0),
        },
      ];

      for (const vc of validControls) {
        resetHarness();
        const tracked = createTrackedKv(JSON.stringify(vc.raw));
        nextReady = { httpStatus: 200, body: buildHealthyReady(isoAt(0)) };
        const res1 = await runHealthCheck(makeEnv(tracked.kv), fetch, () => FIXED_NOW_MS);
        expect(res1, vc.label).toMatchObject({ ok: true, event: 'RECOVERY', alertSent: true, statePersisted: true });
        expect(acceptedEvents(), vc.label).toEqual(['HEALTH_RECOVERY']);
        expect(webhookAttempts[0].parsed?.observedAt, vc.label).toBe(vc.expectedObservedAt);
        expect(tracked.readParsed()?.schemaVersion, vc.label).toBe(2);
        expect(tracked.readParsed()?.pendingRecovery, vc.label).toBeNull();

        // Subsequent healthy poll stays quiet
        nextReady = { httpStatus: 200, body: buildHealthyReady(isoAt(10_000)) };
        const res2 = await runHealthCheck(makeEnv(tracked.kv), fetch, () => FIXED_NOW_MS + 10_000);
        expect(res2, vc.label).toMatchObject({ ok: true, event: 'OK', alertSent: false });
        expect(acceptedEvents(), vc.label).toEqual(['HEALTH_RECOVERY']);
      }

      // 2. 503 then 200 on valid legacy recovery retry
      {
        resetHarness();
        const tracked = createTrackedKv(
          JSON.stringify({
            schemaVersion: 1,
            ok: true,
            lastObservedAtMs: exactTsMs,
            pendingNotification: {
              kind: 'RECOVERY',
              signature: 'OK|info||200',
              httpStatus: 200,
              attempts: 1,
            },
          })
        );
        defaultWebhookStatus = 503;
        nextReady = { httpStatus: 200, body: buildHealthyReady(isoAt(0)) };
        const failRes = await runHealthCheck(makeEnv(tracked.kv), fetch, () => FIXED_NOW_MS);
        expect(failRes).toMatchObject({ ok: true, event: 'RECOVERY_DELIVERY_FAILED', alertSent: false, statePersisted: true });
        expect(tracked.readParsed()?.pendingRecovery).toMatchObject({
          observedAt: exactTsIso,
          attempts: 2,
        });

        defaultWebhookStatus = 200;
        nextReady = { httpStatus: 200, body: buildHealthyReady(isoAt(10_000)) };
        const okRes = await runHealthCheck(makeEnv(tracked.kv), fetch, () => FIXED_NOW_MS + 10_000);
        expect(okRes).toMatchObject({ ok: true, event: 'RECOVERY', alertSent: true, statePersisted: true });
        expect(tracked.readParsed()?.pendingRecovery).toBeNull();

        nextReady = { httpStatus: 200, body: buildHealthyReady(isoAt(20_000)) };
        const quietRes = await runHealthCheck(makeEnv(tracked.kv), fetch, () => FIXED_NOW_MS + 20_000);
        expect(quietRes).toMatchObject({ ok: true, event: 'OK', alertSent: false });
        expect(acceptedEvents()).toEqual(['HEALTH_RECOVERY']);
      }

      // 3. New urgent incident (disk:urgent at 91%) arriving during pending valid legacy recovery retry
      {
        resetHarness();
        const tracked = createTrackedKv(
          JSON.stringify({
            schemaVersion: 1,
            ok: true,
            lastObservedAtMs: exactTsMs,
            pendingNotification: {
              kind: 'RECOVERY',
              signature: 'OK|info||200',
              httpStatus: 200,
              attempts: 1,
            },
          })
        );
        nextReady = buildFaultReady('urgent', isoAt(0), 91);
        const incRes = await runHealthCheck(makeEnv(tracked.kv), fetch, () => FIXED_NOW_MS);
        expect(incRes).toMatchObject({ ok: false, event: 'INCIDENT', alertSent: true, statePersisted: true });
        expect(acceptedEvents()).toEqual(['HEALTH_ALERT']);
        expect(webhookAttempts[0].parsed?.components).toContain('disk:urgent');
        expect(tracked.readParsed()?.pendingRecovery).toBeNull();
      }

      // 4. Valid legacy INCIDENT migration remains green
      {
        resetHarness();
        const tracked = createTrackedKv(
          JSON.stringify({
            ok: false,
            lastObservedAtMs: exactTsMs,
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
        const res = await runHealthCheck(makeEnv(tracked.kv), fetch, () => FIXED_NOW_MS);
        expect(res).toMatchObject({ ok: true, event: 'RECOVERY', alertSent: true, statePersisted: true });
        expect(acceptedEvents()).toEqual(['HEALTH_ALERT', 'HEALTH_RECOVERY']);
      }

      // 5. R06c oversized lastObservedAtMs: 1e20 (no pendingNotification) + urgent 91% disk delivery remains green
      {
        resetHarness();
        const tracked = createTrackedKv(JSON.stringify({ schemaVersion: 1, ok: true, lastObservedAtMs: 1e20 }));
        nextReady = buildFaultReady('urgent', isoAt(0), 91);
        const res = await runHealthCheck(makeEnv(tracked.kv), fetch, () => FIXED_NOW_MS);
        expect(res).toMatchObject({ ok: false, event: 'INCIDENT', alertSent: true, statePersisted: true });
        expect(res.components).toContain('disk:urgent');
        expect(acceptedEvents()).toEqual(['HEALTH_ALERT']);
      }
    });
  });
});

