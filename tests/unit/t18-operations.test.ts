import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  addCairoDays,
  computeCairoReminderInstant,
  getCairoTodayDateString,
} from '@/lib/cairo-date';
import { resolveBackupMarkerPath } from '@/lib/env';
import {
  classifyWorkerErrorCode,
  evaluateBackupStatus,
  evaluateDiskUsage,
  evaluateWorkerHeartbeat,
  measureDiskVolumes,
  readAndEvaluateBackupMarker,
} from '@/modules/operations/ops-health';
import { shouldUseInProcessExportDispatch } from '@/modules/operations/export-service';
import healthMonitorWorker, {
  runHealthCheck,
  validateReadinessPayload,
} from '../../ops/cloudflare/health-monitor-worker/src/index.mjs';
import { evaluateOciStorageBudget } from '../../ops/scripts/check-oci-storage-budget.mjs';
import { normalizePdfText, verifyPdfContent } from '../../ops/scripts/pdf-verify.mjs';
import {
  assertDistinctReleaseArtifacts,
  parseRunbookBackupMarkerExamples,
  verifySingleExportCompletion,
} from '../../ops/scripts/t18-verify-helpers.mjs';

function parseEnvFile(filePath: string): Record<string, string> {
  const out: Record<string, string> = {};
  const raw = fs.readFileSync(filePath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    out[key] = val;
  }
  return out;
}

function buildReadyPayload(overrides: {
  status?: unknown;
  operationalStatus?: unknown;
  database?: unknown;
  checks?: Record<string, unknown>;
} = {}) {
  return {
    status: overrides.status ?? 'pass',
    check: 'readiness',
    timestamp: '2026-12-17T12:00:00.000Z',
    database:
      'database' in overrides
        ? overrides.database
        : { status: 'connected', latencyMs: 4 },
    operationalStatus: overrides.operationalStatus ?? 'ok',
    checks:
      overrides.checks ?? {
        worker: {
          status: 'healthy',
          restoreMode: false,
          ageSeconds: 12,
          lastErrorCode: null,
        },
        disk: {
          status: 'ok',
          maxUsedPercent: 32.5,
        },
        backup: {
          status: 'healthy',
          reasonCode: 'OK',
          ageHours: 2.5,
        },
      },
  };
}

/**
 * Minimal Cloudflare Free-tier Cache Rules expression evaluator.
 * Rejects regex operators (`matches`, `~`) so only Free-compatible expressions pass.
 */
function evaluateCloudflareFreeRule(
  expression: string,
  ctx: { host: string; path: string }
): boolean {
  if (/\bmatches\b|~/.test(expression)) {
    throw new Error(`Unsupported regex operator in Cloudflare Free expression: ${expression}`);
  }

  let expr = expression.trim();
  while (expr.startsWith('(') && expr.endsWith(')')) {
    // Strip outer balanced parens
    let depth = 0;
    let balanced = true;
    for (let i = 0; i < expr.length - 1; i++) {
      if (expr[i] === '(') depth++;
      else if (expr[i] === ')') depth--;
      if (depth === 0) {
        balanced = false;
        break;
      }
    }
    if (!balanced) break;
    expr = expr.slice(1, -1).trim();
  }

  // Split on top-level ` or `
  const orParts: string[] = [];
  let depth = 0;
  let inQuote = false;
  let start = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === '"' && expr[i - 1] !== '\\') {
      inQuote = !inQuote;
    } else if (!inQuote) {
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      else if (depth === 0 && expr.slice(i, i + 4) === ' or ') {
        orParts.push(expr.slice(start, i).trim());
        start = i + 4;
        i += 3;
      }
    }
  }
  orParts.push(expr.slice(start).trim());

  if (orParts.length > 1) {
    return orParts.some((part) => evaluateCloudflareFreeRule(part, ctx));
  }

  const hostEq = expr.match(/^http\.host\s+eq\s+"([^"]+)"$/);
  if (hostEq) {
    return ctx.host === hostEq[1];
  }

  const pathEq = expr.match(/^http\.request\.uri\.path\s+eq\s+"([^"]+)"$/);
  if (pathEq) {
    return ctx.path === pathEq[1];
  }

  const startsWithMatch = expr.match(/^starts_with\(http\.request\.uri\.path,\s*"([^"]+)"\)$/);
  if (startsWithMatch) {
    return ctx.path.startsWith(startsWithMatch[1]);
  }

  throw new Error(`Unrecognized Cloudflare expression term: ${expr}`);
}

function walkAppRoutes(appRoot: string): string[] {
  const urls: string[] = [];

  function walk(dir: string, segments: string[]) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        walk(path.join(dir, entry.name), [...segments, entry.name]);
      } else if (entry.name === 'page.tsx' || entry.name === 'route.ts') {
        const mapped = segments
          .filter((s) => !(s.startsWith('(') && s.endsWith(')')))
          .map((s) => {
            if (s.startsWith('[...') && s.endsWith(']')) return 'sign-in/email';
            if (s.startsWith('[') && s.endsWith(']')) return '1';
            return s;
          });
        const urlPath = '/' + mapped.join('/');
        urls.push(urlPath === '/' ? '/' : urlPath.replace(/\/+$/, ''));
      }
    }
  }

  walk(appRoot, []);
  return [...new Set(urls)].sort();
}

describe('T18 Unit: Operational Health, Worker Monitor, Cairo DST & Production Contracts', () => {
  describe('Disk usage thresholds and logical labels', () => {
    it('classifies <75% as ok, 75%..84.99% as warning, >=85% as urgent, and invalid/zero as unknown', () => {
      const total = 1000;
      expect(
        evaluateDiskUsage({ label: 'private-storage', usedBytes: 749, availableBytes: 251, totalBytes: total })
      ).toMatchObject({ label: 'private-storage', status: 'ok', usedPercent: 74.9 });

      expect(
        evaluateDiskUsage({ label: 'private-storage', usedBytes: 750, availableBytes: 250, totalBytes: total })
      ).toMatchObject({ status: 'warning', usedPercent: 75 });

      expect(
        evaluateDiskUsage({ label: 'private-storage', usedBytes: 800, availableBytes: 200, totalBytes: total })
      ).toMatchObject({ status: 'warning', usedPercent: 80 });

      expect(
        evaluateDiskUsage({ label: 'private-storage', usedBytes: 850, availableBytes: 150, totalBytes: total })
      ).toMatchObject({ status: 'urgent', usedPercent: 85 });

      expect(
        evaluateDiskUsage({ label: 'private-storage', usedBytes: 920, availableBytes: 80, totalBytes: total })
      ).toMatchObject({ status: 'urgent', usedPercent: 92 });

      expect(evaluateDiskUsage(null)).toMatchObject({ label: 'unknown', status: 'unknown', usedPercent: null });
      expect(
        evaluateDiskUsage({ label: 'backup-state', usedBytes: 0, availableBytes: 0, totalBytes: 0 })
      ).toMatchObject({ label: 'backup-state', status: 'unknown', usedPercent: null });
    });

    it('measureDiskVolumes exposes logical labels only (never raw host paths) and handles unreadable targets', async () => {
      const secretHostPath = '/var/lib/lawoffice/secret-host-path/storage';
      const summary = await measureDiskVolumes(
        [
          { label: 'private-storage', path: secretHostPath },
          { label: 'backup-state', path: '/var/lib/lawoffice/secret-backup-path' },
        ],
        {
          statfsImpl: (async (targetPath: string) => {
            if (targetPath === secretHostPath) {
              return { bsize: 1024, blocks: 1000, bfree: 200, bavail: 200 } as fs.StatsFs;
            }
            throw new Error('ENOENT');
          }) as unknown as typeof fs.promises.statfs,
        }
      );

      expect(summary.volumes).toHaveLength(2);
      expect(summary.volumes.map((v) => v.label)).toEqual(['private-storage', 'backup-state']);
      expect(summary.volumes[0]).toMatchObject({ label: 'private-storage', status: 'warning', usedPercent: 80 });
      expect(summary.volumes[1]).toMatchObject({ label: 'backup-state', status: 'unknown', usedPercent: null });
      expect(JSON.stringify(summary)).not.toContain('secret-host-path');
      expect(JSON.stringify(summary)).not.toContain('secret-backup-path');
    });
  });

  describe('Worker heartbeat evaluation', () => {
    const now = new Date('2026-12-17T12:00:00.000Z');

    it('evaluates healthy, degraded, stale, restore_mode, future-dated skew, and missing states', () => {
      expect(evaluateWorkerHeartbeat(null, { now })).toMatchObject({
        status: 'unknown',
        restoreMode: false,
        lastPollAt: null,
      });

      expect(
        evaluateWorkerHeartbeat(
          {
            workerId: 'w-1',
            lastPollAt: new Date(now.getTime() - 10_000),
            lastSuccessAt: new Date(now.getTime() - 10_000),
            restoreMode: false,
          },
          { now }
        )
      ).toMatchObject({ status: 'healthy', restoreMode: false, ageSeconds: 10 });

      expect(
        evaluateWorkerHeartbeat(
          {
            workerId: 'w-1',
            lastPollAt: new Date(now.getTime() - 5_000),
            lastSuccessAt: new Date(now.getTime() - 20_000),
            lastErrorAt: new Date(now.getTime() - 5_000),
            lastError: 'postgres://user:supersecret@db:5432/prod failed',
            restoreMode: false,
          },
          { now }
        )
      ).toMatchObject({
        status: 'degraded',
        lastErrorCode: 'WORKER_TICK_FAILED',
      });

      expect(
        evaluateWorkerHeartbeat(
          {
            workerId: 'w-1',
            lastPollAt: new Date(now.getTime() - 181_000),
            restoreMode: false,
          },
          { now, staleThresholdMs: 180_000 }
        )
      ).toMatchObject({ status: 'stale', ageSeconds: 181 });

      expect(
        evaluateWorkerHeartbeat(
          {
            workerId: 'w-1',
            lastPollAt: new Date(now.getTime() - 10_000),
            restoreMode: true,
          },
          { now }
        )
      ).toMatchObject({ status: 'restore_mode', restoreMode: true });

      // Future-dated clock skew (> 60s ahead) is treated as stale
      expect(
        evaluateWorkerHeartbeat(
          {
            workerId: 'w-1',
            lastPollAt: new Date(now.getTime() + 120_000),
            restoreMode: false,
          },
          { now }
        )
      ).toMatchObject({ status: 'stale' });
    });

    it('T18-R03: classifies recognized and unrecognized errors into closed codes without leaking canaries or raw messages', () => {
      const caseCanary = 'CASE-CANARY-18';
      const arabicNameCanary = 'أحمد محمود القصاص التجريبي';
      const unrecognizedPathCanary = '/var/lib/lawoffice/files/client folder/confidential brief name.bin';
      const pathCanary = '/var/lib/lawoffice/storage/client folder/confidential brief name.pdf';
      const bearerCanary = 'Bearer sk_canary_secret_token_12345';
      const urlCanary = 'https://user:secretpass@internal.office.local/doc?token=xyz';

      const unrecognizedRaw = `${caseCanary} | ${arabicNameCanary} | ${unrecognizedPathCanary} | ${bearerCanary} | ${urlCanary}`;
      expect(classifyWorkerErrorCode(unrecognizedRaw)).toBe('WORKER_TICK_FAILED');

      const recognizedRaw = `ECONNREFUSED connecting to ${urlCanary} for ${caseCanary} (${arabicNameCanary}) file ${pathCanary} ${bearerCanary}`;
      expect(classifyWorkerErrorCode(recognizedRaw)).toBe('DATABASE_UNAVAILABLE');

      for (const [rawError, expectedCode] of [
        [unrecognizedRaw, 'WORKER_TICK_FAILED'],
        [recognizedRaw, 'DATABASE_UNAVAILABLE'],
      ] as const) {
        const evaluated = evaluateWorkerHeartbeat(
          {
            workerId: 'w-canary',
            lastPollAt: new Date(now.getTime() - 5_000),
            lastSuccessAt: new Date(now.getTime() - 20_000),
            lastErrorAt: new Date(now.getTime() - 5_000),
            lastError: rawError,
            restoreMode: false,
          },
          { now }
        );

        expect(evaluated.status).toBe('degraded');
        expect(evaluated.lastErrorCode).toBe(expectedCode);
        expect((evaluated as unknown as Record<string, unknown>).sanitizedLastError).toBeUndefined();

        const serialized = JSON.stringify(evaluated);
        expect(serialized).not.toContain(caseCanary);
        expect(serialized).not.toContain(arabicNameCanary);
        expect(serialized).not.toContain(pathCanary);
        expect(serialized).not.toContain(bearerCanary);
        expect(serialized).not.toContain(urlCanary);
        expect(serialized).not.toContain('secretpass');
      }
    });
  });

  describe('Backup marker evaluation and filesystem hardening', () => {
    const now = new Date('2026-12-17T12:00:00.000Z');
    let tmpDir: string;

    beforeAll(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lawoffice-t18-marker-'));
    });

    afterAll(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('evaluates exact 24h healthy, 24h+1s stale, FAILED despite recent healthy copy, invalid schema, future timestamp, and recovery', () => {
      const exact24h = new Date(now.getTime() - 24 * 3_600_000).toISOString();
      expect(
        evaluateBackupStatus(
          {
            schemaVersion: 1,
            lastAttemptStatus: 'SUCCESS',
            lastAttemptAt: now.toISOString(),
            lastHealthyBackupAt: exact24h,
            backupId: 'bkp-001',
            repository: 'r2',
          },
          { now }
        )
      ).toMatchObject({ status: 'healthy', reasonCode: 'OK', ageHours: 24 });

      const over24h = new Date(now.getTime() - (24 * 3_600_000 + 1_000)).toISOString();
      expect(
        evaluateBackupStatus(
          {
            schemaVersion: 1,
            lastAttemptStatus: 'SUCCESS',
            lastAttemptAt: now.toISOString(),
            lastHealthyBackupAt: over24h,
          },
          { now }
        )
      ).toMatchObject({ status: 'stale', reasonCode: 'BACKUP_OVERDUE_24H' });

      expect(
        evaluateBackupStatus(
          {
            schemaVersion: 1,
            lastAttemptStatus: 'FAILED',
            lastAttemptAt: now.toISOString(),
            lastHealthyBackupAt: now.toISOString(),
            errorCode: 'R2_UPLOAD_ERR',
          },
          { now }
        )
      ).toMatchObject({ status: 'failed', reasonCode: 'LAST_ATTEMPT_FAILED', errorCode: 'R2_UPLOAD_ERR' });

      expect(evaluateBackupStatus({ schemaVersion: 2 }, { now })).toMatchObject({
        status: 'invalid',
        reasonCode: 'MARKER_INVALID',
      });

      expect(
        evaluateBackupStatus(
          {
            schemaVersion: 1,
            lastAttemptStatus: 'SUCCESS',
            lastAttemptAt: new Date(now.getTime() + 600_000).toISOString(),
            lastHealthyBackupAt: now.toISOString(),
          },
          { now }
        )
      ).toMatchObject({ status: 'invalid', reasonCode: 'FUTURE_TIMESTAMP' });

      // Recovery after failure
      expect(
        evaluateBackupStatus(
          {
            schemaVersion: 1,
            lastAttemptStatus: 'SUCCESS',
            lastAttemptAt: new Date(now.getTime() + 60_000).toISOString(),
            lastHealthyBackupAt: new Date(now.getTime() + 60_000).toISOString(),
            backupId: 'bkp-002',
            repository: 'usb',
          },
          { now: new Date(now.getTime() + 60_000) }
        )
      ).toMatchObject({ status: 'healthy', reasonCode: 'OK', repository: 'usb' });
    });

    it('T18-R04: parses ops/env/prod.env.example directly and verifies resolveBackupMarkerPath precedence', () => {
      const envExample = parseEnvFile(path.resolve(process.cwd(), 'ops/env/prod.env.example'));
      expect(envExample.LAWOFFICE_OPS_DIR).toBe('/var/lib/lawoffice/ops');
      expect(envExample.BACKUP_STATUS_MARKER_PATH).toBe('/var/lib/lawoffice/ops/backup-status.json');
      expect(resolveBackupMarkerPath(envExample)).toBe(path.resolve('/var/lib/lawoffice/ops/backup-status.json'));

      expect(
        resolveBackupMarkerPath({
          BACKUP_STATUS_MARKER_PATH: '/custom/explicit/marker.json',
          LAWOFFICE_OPS_DIR: '/var/lib/lawoffice/ops',
        })
      ).toBe(path.resolve('/custom/explicit/marker.json'));

      expect(
        resolveBackupMarkerPath({
          LAWOFFICE_OPS_DIR: '/var/lib/lawoffice/ops',
        })
      ).toBe(path.resolve('/var/lib/lawoffice/ops/backup-status.json'));

      expect(resolveBackupMarkerPath({})).toBeUndefined();
    });

    it('handles NOT_CONFIGURED, MARKER_MISSING, MARKER_UNREADABLE (EACCES), corrupt JSON, oversized (>16KB), and symlink rejection', async () => {
      expect(await readAndEvaluateBackupMarker(undefined, { now })).toMatchObject({
        status: 'unknown',
        reasonCode: 'NOT_CONFIGURED',
      });
      expect(await readAndEvaluateBackupMarker(path.join(tmpDir, 'nonexistent.json'), { now })).toMatchObject({
        status: 'unknown',
        reasonCode: 'MARKER_MISSING',
      });

      const eaccesPath = path.join(tmpDir, 'unreadable.json');
      fs.writeFileSync(eaccesPath, '{}', 'utf8');
      if (process.platform !== 'win32' && typeof process.geteuid === 'function' && process.geteuid() !== 0) {
        fs.chmodSync(eaccesPath, 0o000);
        try {
          expect(await readAndEvaluateBackupMarker(eaccesPath, { now })).toMatchObject({
            status: 'invalid',
            reasonCode: 'MARKER_UNREADABLE',
          });
        } finally {
          fs.chmodSync(eaccesPath, 0o600);
        }
      } else {
        const openSpy = vi
          .spyOn(fs.promises, 'open')
          .mockRejectedValueOnce(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }));
        try {
          expect(await readAndEvaluateBackupMarker(eaccesPath, { now })).toMatchObject({
            status: 'invalid',
            reasonCode: 'MARKER_UNREADABLE',
          });
        } finally {
          openSpy.mockRestore();
        }
      }

      const corruptPath = path.join(tmpDir, 'corrupt.json');
      fs.writeFileSync(corruptPath, '{not-json', 'utf8');
      expect(await readAndEvaluateBackupMarker(corruptPath, { now })).toMatchObject({
        status: 'invalid',
        reasonCode: 'MARKER_INVALID',
      });

      const oversizedPath = path.join(tmpDir, 'oversized.json');
      fs.writeFileSync(oversizedPath, JSON.stringify({ pad: 'a'.repeat(17_000) }), 'utf8');
      expect(await readAndEvaluateBackupMarker(oversizedPath, { now })).toMatchObject({
        status: 'invalid',
        reasonCode: 'MARKER_INVALID',
      });

      const targetPath = path.join(tmpDir, 'valid-target.json');
      fs.writeFileSync(
        targetPath,
        JSON.stringify({
          schemaVersion: 1,
          lastAttemptStatus: 'SUCCESS',
          lastAttemptAt: now.toISOString(),
          lastHealthyBackupAt: now.toISOString(),
        }),
        'utf8'
      );
      expect(await readAndEvaluateBackupMarker(targetPath, { now })).toMatchObject({
        status: 'healthy',
        reasonCode: 'OK',
      });

      const symlinkPath = path.join(tmpDir, 'marker-link.json');
      let symlinkCreated = false;
      try {
        fs.symlinkSync(targetPath, symlinkPath);
        symlinkCreated = true;
      } catch {
        // Windows without Developer Mode / admin privilege may disallow symlinks
      }
      if (symlinkCreated) {
        expect(await readAndEvaluateBackupMarker(symlinkPath, { now })).toMatchObject({
          status: 'invalid',
          reasonCode: 'MARKER_INVALID',
        });
      }
    });
  });

  describe('T18-R05 & T18-R06: Cloudflare Health Monitor Worker against real local HTTP server', () => {
    let server: http.Server;
    let baseUrl: string;
    let readinessMode:
      | 'custom'
      | 'redirect'
      | '401'
      | '403'
      | 'html'
      | 'invalid-json'
      | 'timeout'
      | 'retry-recover' = 'custom';
    let customStatus = 200;
    let customPayload: unknown = buildReadyPayload();
    let serverClockMs: number | null = null;
    let probeCount = 0;
    let redirectTargetHit = false;
    let capturedProbeHeaders: http.IncomingHttpHeaders[] = [];
    let webhookMode: '200' | '503' | 'timeout' = '200';
    let capturedAlerts: Array<Record<string, unknown>> = [];

    const canaryClientSecret = `CANARY_CLIENT_NAME_${crypto.randomUUID()}`;
    const canaryTokenSecret = `CANARY_SECRET_${crypto.randomUUID()}`;

    beforeAll(async () => {
      server = http.createServer((req, res) => {
        if (req.url === '/api/health/ready') {
          probeCount += 1;
          capturedProbeHeaders.push(req.headers);

          if (readinessMode === 'redirect') {
            res.writeHead(302, { Location: `${baseUrl}/access-login-redirect-target` });
            res.end();
            return;
          }
          if (readinessMode === '401' || readinessMode === '403') {
            res.writeHead(Number(readinessMode), { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'denied' }));
            return;
          }
          if (readinessMode === 'html') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<html><body>Cloudflare Access Login</body></html>');
            return;
          }
          if (readinessMode === 'invalid-json') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('{not-valid-json');
            return;
          }
          if (readinessMode === 'timeout') {
            setTimeout(() => {
              if (!res.writableEnded) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(
                  JSON.stringify({
                    ...buildReadyPayload(),
                    timestamp: new Date(serverClockMs ?? Date.now()).toISOString(),
                  })
                );
              }
            }, 250);
            return;
          }
          if (readinessMode === 'retry-recover' && probeCount === 1) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(
              JSON.stringify({
                status: 'fail',
                check: 'readiness',
                timestamp: new Date(serverClockMs ?? Date.now()).toISOString(),
                database: { status: 'disconnected', latencyMs: 0 },
              })
            );
            return;
          }

          const statusToSend = readinessMode === 'retry-recover' ? 200 : customStatus;
          const rawPayload =
            readinessMode === 'retry-recover' ? buildReadyPayload() : customPayload;
          const payloadToSend =
            rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload) && 'timestamp' in rawPayload
              ? {
                  ...(rawPayload as Record<string, unknown>),
                  timestamp: new Date(serverClockMs ?? Date.now()).toISOString(),
                }
              : rawPayload;
          res.writeHead(statusToSend, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(payloadToSend));
          return;
        }

        if (req.url === '/access-login-redirect-target') {
          redirectTargetHit = true;
          res.writeHead(200);
          res.end('should not follow redirect');
          return;
        }

        if (req.url === '/alert-sink' && req.method === 'POST') {
          if (webhookMode === 'timeout') {
            setTimeout(() => {
              if (!res.writableEnded) {
                res.writeHead(200);
                res.end('late');
              }
            }, 250);
            return;
          }
          const chunks: Buffer[] = [];
          req.on('data', (c) => chunks.push(c));
          req.on('end', () => {
            if (webhookMode === '503') {
              res.writeHead(503, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: false }));
              return;
            }
            try {
              capturedAlerts.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            } catch {
              capturedAlerts.push({ raw: Buffer.concat(chunks).toString('utf8') });
            }
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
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

    function createMemoryKv(initial?: Record<string, string>) {
      const store = new Map<string, string>(Object.entries(initial ?? {}));
      return {
        store,
        get: async (k: string) => store.get(k) ?? null,
        put: async (k: string, v: string) => {
          store.set(k, v);
        },
      };
    }

    function makeEnv(kv = createMemoryKv()) {
      return {
        READINESS_URL: `${baseUrl}/api/health/ready`,
        ACCESS_CLIENT_ID: 'cf-client-id-synthetic',
        ACCESS_CLIENT_SECRET: canaryTokenSecret,
        ALERT_WEBHOOK_URL: `${baseUrl}/alert-sink`,
        ALLOW_INSECURE_LOCAL_TEST_URL: 'true',
        REQUEST_TIMEOUT_MS: '80',
        WEBHOOK_TIMEOUT_MS: '80',
        ALERT_COOLDOWN_SECONDS: '1800',
        STATE_KV: kv,
      };
    }

    it('enforces config/HTTPS validation, handles all real /api/health/ready shapes & fault modes, and rejects CANARY_PRIVATE_TEST without leakage', async () => {
      const kv = createMemoryKv();
      const baseEnv = makeEnv(kv);

      // Missing credentials
      expect(await runHealthCheck({ READINESS_URL: baseEnv.READINESS_URL })).toMatchObject({
        ok: false,
        status: 'CONFIG_ERROR',
        reason: 'MISSING_CREDENTIALS',
        alertSent: false,
      });

      // Non-HTTPS URL rejection when ALLOW_INSECURE_LOCAL_TEST_URL is off vs on
      expect(
        await runHealthCheck({ ...baseEnv, ALLOW_INSECURE_LOCAL_TEST_URL: 'false' })
      ).toMatchObject({
        ok: false,
        status: 'CONFIG_ERROR',
        reason: 'INVALID_CONFIG_URL',
        alertSent: false,
      });

      const BASE_NOW_MS = Date.parse('2026-12-17T12:00:00.000Z');
      const runAt = (envArg: Record<string, unknown>, offsetMs: number) => {
        const ts = BASE_NOW_MS + offsetMs;
        serverClockMs = ts;
        return runHealthCheck(envArg, fetch, () => ts);
      };

      // Valid healthy 200 (real /api/health/ready contract)
      probeCount = 0;
      capturedProbeHeaders = [];
      capturedAlerts = [];
      webhookMode = '200';
      readinessMode = 'custom';
      customStatus = 200;
      customPayload = buildReadyPayload();

      const okRes = await runAt(baseEnv, 0);
      expect(okRes).toMatchObject({ ok: true, event: 'OK', reason: 'OK', httpStatus: 200, alertSent: false });
      expect(capturedProbeHeaders[0]['cf-access-client-id']).toBe('cf-client-id-synthetic');
      expect(capturedProbeHeaders[0]['cf-access-client-secret']).toBe(canaryTokenSecret);

      // Valid restore_mode (200 ok) & NOT_CONFIGURED backup (degraded -> warning alert)
      customPayload = buildReadyPayload({
        operationalStatus: 'ok',
        checks: {
          worker: { status: 'restore_mode', restoreMode: true, ageSeconds: 5, lastErrorCode: null },
          disk: { status: 'ok', maxUsedPercent: 30 },
          backup: { status: 'healthy', reasonCode: 'OK', ageHours: 1 },
        },
      });
      expect(await runAt(makeEnv(), 1_000)).toMatchObject({
        ok: true,
        event: 'OK',
        httpStatus: 200,
      });

      customPayload = buildReadyPayload({
        operationalStatus: 'degraded',
        checks: {
          worker: { status: 'healthy', restoreMode: false, ageSeconds: 5, lastErrorCode: null },
          disk: { status: 'ok', maxUsedPercent: 30 },
          backup: { status: 'unknown', reasonCode: 'NOT_CONFIGURED', ageHours: null },
        },
      });
      expect(await runAt(makeEnv(), 2_000)).toMatchObject({
        ok: false,
        event: 'INCIDENT',
        reason: 'OPERATIONAL_DEGRADED',
        components: ['backup:unknown'],
        alertSent: true,
      });

      // Valid critical 200 (e.g. LAST_ATTEMPT_FAILED)
      customPayload = buildReadyPayload({
        operationalStatus: 'critical',
        checks: {
          worker: { status: 'healthy', restoreMode: false, ageSeconds: 5, lastErrorCode: null },
          disk: { status: 'ok', maxUsedPercent: 30 },
          backup: { status: 'failed', reasonCode: 'LAST_ATTEMPT_FAILED', ageHours: 25 },
        },
      });
      expect(await runAt(makeEnv(), 3_000)).toMatchObject({
        ok: false,
        event: 'INCIDENT',
        severity: 'critical',
        components: ['backup:failed'],
        alertSent: true,
      });

      // 302 redirect -> manual redirect, no token forwarding
      redirectTargetHit = false;
      readinessMode = 'redirect';
      expect(await runAt(makeEnv(), 5_000)).toMatchObject({
        ok: false,
        event: 'INCIDENT',
        reason: 'ACCESS_LOGIN_REDIRECT',
        httpStatus: 302,
        alertSent: true,
      });
      expect(redirectTargetHit).toBe(false);

      // Transient 503 followed by retry recovery -> single OK without incident alert
      probeCount = 0;
      readinessMode = 'retry-recover';
      expect(await runAt(makeEnv(), 10_000)).toMatchObject({
        ok: true,
        event: 'OK',
        httpStatus: 200,
        alertSent: false,
      });
      expect(probeCount).toBe(2);

      // Invalid payload shapes & error responses
      const invalidCases: Array<[() => void, string, number]> = [
        [() => { readinessMode = 'custom'; customStatus = 200; customPayload = { status: 'pass', check: 'readiness', timestamp: '2026-12-17T12:00:00.000Z', database: { status: 'connected', latencyMs: 1 }, operationalStatus: 'ok', checks: {} }; }, 'MISSING_CHECKS_OBJECT', 200],
        [() => { readinessMode = 'custom'; customStatus = 200; customPayload = buildReadyPayload({ checks: { worker: { status: 'healthy' } } }); }, 'MISSING_REQUIRED_CHECKS', 200],
        [() => { readinessMode = 'custom'; customStatus = 200; customPayload = ['not', 'object']; }, 'INVALID_JSON_SHAPE', 200],
        [() => { readinessMode = 'invalid-json'; }, 'INVALID_JSON_RESPONSE', 200],
        [() => { readinessMode = 'html'; }, 'UNEXPECTED_HTML_RESPONSE', 200],
        [() => { readinessMode = '401'; }, 'ACCESS_DENIED', 401],
        [() => { readinessMode = '403'; }, 'ACCESS_DENIED', 403],
        [() => { readinessMode = 'custom'; customStatus = 503; customPayload = { status: 'fail', check: 'readiness', timestamp: '2026-12-17T12:00:00.000Z', database: { status: 'disconnected', latencyMs: 0 } }; }, 'READINESS_UNAVAILABLE', 503],
        [() => { readinessMode = 'timeout'; }, 'TIMEOUT', 0],
      ];

      for (const [setup, expectedReason, expectedStatus] of invalidCases) {
        setup();
        const res = await runAt(makeEnv(), 20_000);
        expect(res).toMatchObject({
          ok: false,
          reason: expectedReason,
          httpStatus: expectedStatus,
          alertSent: true,
        });
      }

      // Synthetic unknown status CANARY_PRIVATE_TEST -> rejected as INVALID_COMPONENT_STATUS and ZERO propagation to webhook/KV!
      const canaryKv = createMemoryKv();
      const alertsBeforeCanary = capturedAlerts.length;
      readinessMode = 'custom';
      customStatus = 200;
      customPayload = buildReadyPayload({
        operationalStatus: 'degraded',
        checks: {
          worker: { status: 'CANARY_PRIVATE_TEST' },
          disk: { status: 'ok', maxUsedPercent: 20 },
          backup: { status: 'healthy', reasonCode: 'OK', ageHours: 1 },
        },
      });
      const canaryRes = await runAt(makeEnv(canaryKv), 30_000);
      expect(canaryRes).toMatchObject({
        ok: false,
        reason: 'INVALID_COMPONENT_STATUS',
        components: ['readiness:invalid'],
        alertSent: true,
      });
      const newAlerts = capturedAlerts.slice(alertsBeforeCanary);
      expect(JSON.stringify(newAlerts)).not.toContain('CANARY_PRIVATE_TEST');
      expect(JSON.stringify([...canaryKv.store.entries()])).not.toContain('CANARY_PRIVATE_TEST');

      // Canary non-leakage check across all alerts
      const serializedAlerts = JSON.stringify(capturedAlerts);
      expect(serializedAlerts).not.toContain(canaryTokenSecret);
      expect(serializedAlerts).not.toContain(canaryClientSecret);
      expect(serializedAlerts).not.toContain('cf-client-id-synthetic');
    });

    it('handles webhook 503 retry within cooldown, recovery retry, timeout, escalation, partial recovery, new incident, and KV edge cases', async () => {
      const BASE_NOW_MS = Date.parse('2026-12-17T12:00:00.000Z');
      const runAt = (envArg: Record<string, unknown>, offsetMs: number) => {
        const ts = BASE_NOW_MS + offsetMs;
        serverClockMs = ts;
        return runHealthCheck(envArg, fetch, () => ts);
      };

      const kv = createMemoryKv();
      const env = makeEnv(kv);
      readinessMode = 'custom';
      customStatus = 200;

      // 1. Webhook 503 -> ALERT_DELIVERY_FAILED; 5m later webhook 200 -> immediate retry succeeds within 30m cooldown!
      capturedAlerts = [];
      webhookMode = '503';
      customPayload = buildReadyPayload({
        operationalStatus: 'degraded',
        checks: {
          worker: { status: 'healthy', restoreMode: false, ageSeconds: 5, lastErrorCode: null },
          disk: { status: 'warning', maxUsedPercent: 78 },
          backup: { status: 'healthy', reasonCode: 'OK', ageHours: 1 },
        },
      });
      const failedWebhookRes = await runAt(env, 0);
      expect(failedWebhookRes).toMatchObject({ ok: false, event: 'ALERT_DELIVERY_FAILED', alertSent: false });

      webhookMode = '200';
      const retriedWebhookRes = await runAt(env, 300_000); // +5m (<30m cooldown)
      expect(retriedWebhookRes).toMatchObject({ ok: false, event: 'INCIDENT', alertSent: true });
      expect(capturedAlerts).toHaveLength(1);

      // 2. Repeated identical alert deduplicated after confirmed delivery
      const dedupRes = await runAt(env, 600_000); // +10m
      expect(dedupRes).toMatchObject({ ok: false, event: 'DEDUPLICATED', alertSent: false });

      // 3. Concurrent disk warning + worker stale -> NOT suppressed!
      customPayload = buildReadyPayload({
        operationalStatus: 'degraded',
        checks: {
          worker: { status: 'stale', restoreMode: false, ageSeconds: 300, lastErrorCode: null },
          disk: { status: 'warning', maxUsedPercent: 78 },
          backup: { status: 'healthy', reasonCode: 'OK', ageHours: 1 },
        },
      });
      const concurrentRes = await runAt(env, 660_000);
      expect(concurrentRes).toMatchObject({
        ok: false,
        event: 'INCIDENT',
        components: ['disk:warning', 'worker:stale'],
        alertSent: true,
      });

      // 4. Escalation disk:warning -> disk:urgent -> NOT suppressed!
      customPayload = buildReadyPayload({
        operationalStatus: 'critical',
        checks: {
          worker: { status: 'stale', restoreMode: false, ageSeconds: 360, lastErrorCode: null },
          disk: { status: 'urgent', maxUsedPercent: 91 },
          backup: { status: 'healthy', reasonCode: 'OK', ageHours: 1 },
        },
      });
      const escalatedRes = await runAt(env, 720_000);
      expect(escalatedRes).toMatchObject({
        ok: false,
        event: 'INCIDENT',
        severity: 'critical',
        components: ['disk:urgent', 'worker:stale'],
        alertSent: true,
      });

      // 5. Partial recovery (worker recovers, disk still urgent) -> new signature, not full recovery
      customPayload = buildReadyPayload({
        operationalStatus: 'critical',
        checks: {
          worker: { status: 'healthy', restoreMode: false, ageSeconds: 5, lastErrorCode: null },
          disk: { status: 'urgent', maxUsedPercent: 91 },
          backup: { status: 'healthy', reasonCode: 'OK', ageHours: 1 },
        },
      });
      const partialRes = await runAt(env, 780_000);
      expect(partialRes).toMatchObject({
        ok: false,
        event: 'INCIDENT',
        components: ['disk:urgent'],
        alertSent: true,
      });

      // 6. Failed recovery retried on next poll -> RECOVERY_DELIVERY_FAILED then RECOVERY
      customPayload = buildReadyPayload();
      webhookMode = '503';
      const failedRecovery = await runAt(env, 840_000);
      expect(failedRecovery).toMatchObject({ ok: true, event: 'RECOVERY_DELIVERY_FAILED', alertSent: false });

      webhookMode = '200';
      const retriedRecovery = await runAt(env, 900_000);
      expect(retriedRecovery).toMatchObject({ ok: true, event: 'RECOVERY', alertSent: true });

      // 7. New incident after recovery -> fires immediately
      customPayload = buildReadyPayload({
        operationalStatus: 'degraded',
        checks: {
          worker: { status: 'stale', restoreMode: false, ageSeconds: 200, lastErrorCode: null },
          disk: { status: 'ok', maxUsedPercent: 30 },
          backup: { status: 'healthy', reasonCode: 'OK', ageHours: 1 },
        },
      });
      const newIncident = await runAt(env, 960_000);
      expect(newIncident).toMatchObject({ ok: false, event: 'INCIDENT', alertSent: true });

      // 8. Webhook timeout -> ALERT_DELIVERY_FAILED
      webhookMode = 'timeout';
      const timeoutWebhook = await runAt(makeEnv(), 1_000_000);
      expect(timeoutWebhook).toMatchObject({ ok: false, event: 'ALERT_DELIVERY_FAILED', alertSent: false });
      webhookMode = '200';

      // 9. Missing KV (stateless), throwing KV, and malformed KV JSON
      const noKvEnv = { ...makeEnv(), STATE_KV: undefined };
      expect(await runAt(noKvEnv, 1_020_000)).toMatchObject({
        ok: false,
        event: 'INCIDENT',
        alertSent: true,
      });

      const throwingKvEnv = {
        ...makeEnv(),
        STATE_KV: {
          get: async () => { throw new Error('KV read error'); },
          put: async () => { throw new Error('KV write error'); },
        },
      };
      expect(await runAt(throwingKvEnv, 1_030_000)).toMatchObject({
        ok: false,
        event: 'INCIDENT',
        alertSent: true,
      });

      const malformedKvEnv = makeEnv(createMemoryKv({ 'lawoffice:health:last_state': '{bad-json' }));
      expect(await runAt(malformedKvEnv, 1_040_000)).toMatchObject({
        ok: false,
        event: 'INCIDENT',
        alertSent: true,
      });

      // 10. Exercise healthMonitorWorker.scheduled with ctx.waitUntil and without ctx
      serverClockMs = null;
      customPayload = buildReadyPayload();
      const scheduledTasks: Promise<unknown>[] = [];
      await healthMonitorWorker.scheduled(
        {} as never,
        makeEnv(),
        { waitUntil: (p: Promise<unknown>) => scheduledTasks.push(p) }
      );
      expect(scheduledTasks).toHaveLength(1);
      await Promise.all(scheduledTasks);
      await healthMonitorWorker.scheduled({} as never, makeEnv(), undefined);
    });
  });

  describe('Cairo DST & UTC timestamp boundary checks', () => {
    it('handles Cairo spring-forward and fall-back transitions without skipping or duplicating calendar dates', () => {
      // Egypt DST spring-forward: last Friday of April (2026-04-24 00:00 Cairo = 2026-04-23T22:00:00Z -> jumps to 01:00 EEST)
      const beforeSpring = new Date('2026-04-23T21:59:59.000Z'); // 2026-04-23 23:59:59 EET
      const afterSpring = new Date('2026-04-23T22:00:01.000Z'); // 2026-04-24 01:00:01 EEST
      expect(getCairoTodayDateString(beforeSpring)).toBe('2026-04-23');
      expect(getCairoTodayDateString(afterSpring)).toBe('2026-04-24');
      expect(addCairoDays('2026-04-23', 1)).toBe('2026-04-24');
      expect(addCairoDays('2026-04-24', 1)).toBe('2026-04-25');

      // Egypt DST fall-back: last Thursday of October (2026-10-29 23:59:59 EEST = 2026-10-29T20:59:59Z -> 23:00:00 EET = 2026-10-29T21:00:00Z)
      const fallBefore = new Date('2026-10-29T20:30:00.000Z');
      const fallDuring = new Date('2026-10-29T21:30:00.000Z');
      expect(getCairoTodayDateString(fallBefore)).toBe('2026-10-29');
      expect(getCairoTodayDateString(fallDuring)).toBe('2026-10-29');
      expect(addCairoDays('2026-10-29', 1)).toBe('2026-10-30');

      // Reminder scheduling yields a single deterministic UTC instant across DST boundaries
      const r1 = computeCairoReminderInstant('2026-04-25', 1, '09:00');
      const r2 = computeCairoReminderInstant('2026-10-30', 1, '09:00');
      expect(r1.toISOString()).toBe('2026-04-24T06:00:00.000Z'); // EEST UTC+3
      expect(r2.toISOString()).toBe('2026-10-29T06:00:00.000Z'); // EEST UTC+3 before 24:00 fallback
    });
  });

  describe('Production Compose, Cloudflare & Env example static contract', () => {
    it('validates ops/docker-compose.prod.yml security invariants', () => {
      const composePath = path.resolve(process.cwd(), 'ops/docker-compose.prod.yml');
      const raw = fs.readFileSync(composePath, 'utf8');

      // Zero host port bindings in production compose
      expect(raw).not.toMatch(/^\s*ports\s*:/m);
      // Internal network isolation
      expect(raw).toMatch(/lawoffice_internal:\s*\n\s*driver:\s*bridge\s*\n\s*internal:\s*true/);
      // No ClamAV/freshclam in V1
      expect(raw.toLowerCase()).not.toContain('clamav');
      expect(raw.toLowerCase()).not.toContain('freshclam');
      // Pinned @sha256: digests for external images & shared ${LAWOFFICE_RUNTIME_IMAGE}
      expect(raw).toContain('${LAWOFFICE_RUNTIME_IMAGE');
      expect(raw).toContain('${LAWOFFICE_MIGRATOR_IMAGE');
      expect(raw).toContain('APP_RELEASE_VERSION:');
      expect(raw).toContain('GIT_REVISION:');
      const imageLines = raw.match(/^\s*image:\s*.+$/gm) ?? [];
      const externalImages = imageLines.filter((l) => !l.includes('${LAWOFFICE_'));
      expect(externalImages.length).toBeGreaterThanOrEqual(2);
      for (const line of externalImages) {
        expect(line).toMatch(/@sha256:[a-f0-9]{64}/);
      }
    });

    it('validates ops/cloudflare/*.json and ops/env/prod.env.example contain no real secrets', () => {
      const accessJson = JSON.parse(
        fs.readFileSync(path.resolve(process.cwd(), 'ops/cloudflare/access-policies.example.json'), 'utf8')
      );
      expect(accessJson.applications).toHaveLength(2);
      expect(accessJson.applications[1].domain).toContain('/api/health/ready');

      const cacheJson = JSON.parse(
        fs.readFileSync(path.resolve(process.cwd(), 'ops/cloudflare/cache-rules.example.json'), 'utf8')
      );
      expect(Array.isArray(cacheJson.rules)).toBe(true);
      expect(cacheJson.rules.every((r: { action_parameters?: { cache?: boolean } }) => r.action_parameters?.cache === false)).toBe(true);

      const envExample = fs.readFileSync(path.resolve(process.cwd(), 'ops/env/prod.env.example'), 'utf8');
      expect(envExample).not.toMatch(/postgresql:\/\/[^:]+:[^@]+@/);
      expect(envExample).not.toMatch(/BETTER_AUTH_SECRET=/);
      expect(envExample).not.toMatch(/PARTY_IDENTITY_ENCRYPTION_KEY=/);
      expect(envExample).toContain('DOCUMENT_SCAN_POLICY_MODE=INITIAL_DEFERRED');
    });
  });

  describe('T18-R02: Gitignore, Dockerignore, Dockerfile & PostgreSQL init-role secret hygiene', () => {
    it('enforces .gitignore against secret/env/cloudflare files while preserving examples and READMEs', () => {
      const repoTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lawoffice-r02-git-'));
      try {
        fs.copyFileSync(path.resolve(process.cwd(), '.gitignore'), path.join(repoTmp, '.gitignore'));
        const initRes = spawnSync('git', ['init'], { cwd: repoTmp, encoding: 'utf8' });
        expect(initRes.status, initRes.stderr).toBe(0);

        const ignoredFiles = [
          'ops/secrets/app_database_url.txt',
          'ops/env/prod.env',
          'ops/cloudflare/tunnel-config.yml',
          'ops/cloudflare/health-monitor-worker/wrangler.toml',
        ];
        const preservedFiles = ['ops/secrets/README.md', 'ops/env/prod.env.example'];

        for (const rel of [...ignoredFiles, ...preservedFiles]) {
          const full = path.join(repoTmp, rel);
          fs.mkdirSync(path.dirname(full), { recursive: true });
          fs.writeFileSync(full, 'synthetic-content\n', 'utf8');
        }

        for (const rel of ignoredFiles) {
          const checkRes = spawnSync('git', ['check-ignore', '-v', rel], {
            cwd: repoTmp,
            encoding: 'utf8',
          });
          expect(checkRes.status, `Expected ${rel} to be gitignored`).toBe(0);

          const addRes = spawnSync('git', ['add', rel], { cwd: repoTmp, encoding: 'utf8' });
          expect(addRes.status, `Expected git add ${rel} to refuse ignored file`).not.toBe(0);
        }

        for (const rel of preservedFiles) {
          const checkRes = spawnSync('git', ['check-ignore', '-v', rel], {
            cwd: repoTmp,
            encoding: 'utf8',
          });
          if (checkRes.status === 0) {
            expect(checkRes.stdout, `Expected ${rel} to match negated gitignore rule`).toContain('!');
          }

          const addRes = spawnSync('git', ['add', rel], { cwd: repoTmp, encoding: 'utf8' });
          expect(addRes.status, addRes.stderr).toBe(0);
        }
      } finally {
        fs.rmSync(repoTmp, { recursive: true, force: true });
      }
    });

    it('verifies .dockerignore exclusions and Dockerfile has no broad COPY . .', () => {
      const dockerignore = fs.readFileSync(path.resolve(process.cwd(), '.dockerignore'), 'utf8');
      const lines = dockerignore
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#'));

      for (const required of [
        'ops/secrets',
        'ops/env',
        'ops/postgres',
        'ops/docker-compose*.yml',
        '**/*.env*',
        '*.key',
      ]) {
        const covered =
          lines.includes(required) ||
          (required === '**/*.env*' && lines.includes('**/*.env') && lines.includes('**/*.env.*'));
        expect(covered, `Missing .dockerignore pattern for ${required}`).toBe(true);
      }

      const dockerfile = fs.readFileSync(path.resolve(process.cwd(), 'Dockerfile'), 'utf8');
      expect(dockerfile).not.toMatch(/^\s*COPY\s+(?:--[^\s]+\s+)*\.\s+(?:\.|\/)/m);
    });

    it('tests ops/postgres/init/01-init-roles.sh with stub psql: password never in argv, streamed via STDIN \\copy, non-zero on missing/empty secret', () => {
      const shBin =
        process.platform === 'win32' && fs.existsSync('C:\\Program Files\\Git\\bin\\sh.exe')
          ? 'C:\\Program Files\\Git\\bin\\sh.exe'
          : 'sh';
      const shCheck = spawnSync(shBin, ['-c', 'echo ok'], { encoding: 'utf8' });
      expect(shCheck.status, 'POSIX sh required for 01-init-roles.sh test').toBe(0);

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lawoffice-r02-psql-'));
      try {
        const binDir = path.join(tmpDir, 'bin');
        fs.mkdirSync(binDir, { recursive: true });
        const argvLog = path.join(tmpDir, 'psql-argv.log');
        const stdinLog = path.join(tmpDir, 'psql-stdin.log');
        const stubPsql = path.join(binDir, 'psql');
        fs.writeFileSync(
          stubPsql,
          [
            '#!/bin/sh',
            `printf '%s\\n' "$*" > "${argvLog.replace(/\\/g, '/')}"`,
            `cat > "${stdinLog.replace(/\\/g, '/')}"`,
            'exit 0',
          ].join('\n'),
          { encoding: 'utf8', mode: 0o755 }
        );

        const scriptPath = path.resolve(process.cwd(), 'ops/postgres/init/01-init-roles.sh');
        const secretValue = 'SyntheticAppPass_R02_99!';
        const secretFile = path.join(tmpDir, 'postgres_app_password.txt');
        fs.writeFileSync(secretFile, secretValue, 'utf8');

        const baseEnv = {
          ...process.env,
          PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
          POSTGRES_USER: 'lawoffice_owner',
          POSTGRES_DB: 'lawoffice_prod',
          POSTGRES_APP_PASSWORD_FILE: secretFile,
        };

        const okRes = spawnSync(shBin, [scriptPath], { env: baseEnv, encoding: 'utf8' });
        expect(okRes.status, okRes.stderr).toBe(0);

        const capturedArgv = fs.readFileSync(argvLog, 'utf8');
        const capturedStdin = fs.readFileSync(stdinLog, 'utf8');
        expect(capturedArgv).not.toContain(secretValue);
        expect(capturedStdin).toContain('\\copy _init_app_secret (pwd_b64) FROM STDIN');
        expect(capturedStdin).toContain(Buffer.from(secretValue, 'utf8').toString('base64'));
        expect(capturedStdin).not.toContain(secretValue);

        // Missing secret file -> non-zero exit
        const missingRes = spawnSync(shBin, [scriptPath], {
          env: { ...baseEnv, POSTGRES_APP_PASSWORD_FILE: path.join(tmpDir, 'missing.txt') },
          encoding: 'utf8',
        });
        expect(missingRes.status).not.toBe(0);

        // Empty secret file -> non-zero exit
        const emptyFile = path.join(tmpDir, 'empty.txt');
        fs.writeFileSync(emptyFile, '\n', 'utf8');
        const emptyRes = spawnSync(shBin, [scriptPath], {
          env: { ...baseEnv, POSTGRES_APP_PASSWORD_FILE: emptyFile },
          encoding: 'utf8',
        });
        expect(emptyRes.status).not.toBe(0);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('T18-R07: Cloudflare Free Cache Rules AST & dynamic src/app route coverage', () => {
    it('covers 100% of dynamic src/app pages, API routes, and /sw.js on Rule 1 & Rule 2 while excluding static assets on Rule 2', () => {
      const cacheJson = JSON.parse(
        fs.readFileSync(path.resolve(process.cwd(), 'ops/cloudflare/cache-rules.example.json'), 'utf8')
      ) as {
        rules: Array<{
          description: string;
          expression: string;
          action: string;
          action_parameters: { cache: boolean };
          enabled: boolean;
        }>;
      };

      expect(cacheJson.rules).toHaveLength(2);
      const [hostRule, pathRule] = cacheJson.rules;

      // Host scoping check
      expect(evaluateCloudflareFreeRule(hostRule.expression, { host: 'office.example.com', path: '/' })).toBe(true);
      expect(evaluateCloudflareFreeRule(hostRule.expression, { host: 'other.example.com', path: '/' })).toBe(false);

      // Walk src/app dynamically and ensure key paths are present
      const discoveredUrls = walkAppRoutes(path.resolve(process.cwd(), 'src/app'));
      for (const expected of [
        '/',
        '/imports',
        '/settings/operations',
        '/api/documents/1/content',
        '/api/exports/1/download',
        '/api/auth/sign-in/email',
      ]) {
        expect(discoveredUrls).toContain(expected);
      }

      const allDynamicPaths = [...new Set([...discoveredUrls, '/sw.js', '/matters/1?tab=hearings'])];
      for (const rawUrl of allDynamicPaths) {
        const pathname = rawUrl.split('?')[0];
        expect(
          evaluateCloudflareFreeRule(hostRule.expression, { host: 'office.example.com', path: pathname }),
          `Rule 1 should match ${pathname}`
        ).toBe(true);
        expect(
          evaluateCloudflareFreeRule(pathRule.expression, { host: 'office.example.com', path: pathname }),
          `Rule 2 should match dynamic/API route ${pathname}`
        ).toBe(true);
      }

      // Negative static-asset check on Rule 2
      for (const staticAsset of ['/icons/icon.svg', '/fonts/noto-sans-arabic-400.woff2']) {
        expect(
          evaluateCloudflareFreeRule(pathRule.expression, { host: 'office.example.com', path: staticAsset }),
          `Rule 2 should NOT bypass static asset ${staticAsset}`
        ).toBe(false);
      }
    });
  });

  describe('T18-R09: OCI Always Free 200 GB storage budget validator', () => {
    it('validates direct evaluateOciStorageBudget edge cases and subprocess CLI matrix', () => {
      const cliScript = path.resolve(process.cwd(), 'ops/scripts/check-oci-storage-budget.mjs');
      const cliMatrix: Array<{
        args: string[];
        exitCode: number;
        ok: boolean;
        reason: string;
        totalGb?: number | null;
        remainingGb?: number | null;
      }> = [
        { args: ['--boot=50', '--data=150', '--existing=0'], exitCode: 0, ok: true, reason: 'WITHIN_ALLOWANCE', totalGb: 200, remainingGb: 0 },
        { args: ['--boot=50', '--data=140', '--existing=0'], exitCode: 0, ok: true, reason: 'WITHIN_ALLOWANCE', totalGb: 190, remainingGb: 10 },
        { args: ['--boot=50', '--data=151', '--existing=0'], exitCode: 1, ok: false, reason: 'EXCEEDS_ALLOWANCE', totalGb: 201, remainingGb: -1 },
        { args: ['--boot=50', '--data=200', '--existing=0'], exitCode: 1, ok: false, reason: 'EXCEEDS_ALLOWANCE', totalGb: 250, remainingGb: -50 },
        { args: ['--boot=50', '--data=120', '--existing=30'], exitCode: 0, ok: true, reason: 'WITHIN_ALLOWANCE', totalGb: 200, remainingGb: 0 },
        { args: ['--boot=50', '--data=120', '--existing=31'], exitCode: 1, ok: false, reason: 'EXCEEDS_ALLOWANCE', totalGb: 201, remainingGb: -1 },
        { args: ['--boot=50', '--data=100', '--existing=0', '--allowance=150'], exitCode: 0, ok: true, reason: 'WITHIN_ALLOWANCE', totalGb: 150, remainingGb: 0 },
        { args: ['--boot=50', '--data=101', '--existing=0', '--allowance=150'], exitCode: 1, ok: false, reason: 'EXCEEDS_ALLOWANCE', totalGb: 151, remainingGb: -1 },
        { args: ['--boot=50', '--data=100'], exitCode: 1, ok: false, reason: 'INVALID_INPUT', totalGb: null, remainingGb: null },
        { args: ['--boot=50', '--data=-1', '--existing=0'], exitCode: 1, ok: false, reason: 'INVALID_INPUT', totalGb: null, remainingGb: null },
        { args: ['--boot=50', '--data=abc', '--existing=0'], exitCode: 1, ok: false, reason: 'INVALID_INPUT', totalGb: null, remainingGb: null },
        { args: ['--boot=50', '--data=100', '--existing=0', '--allowance=0'], exitCode: 1, ok: false, reason: 'INVALID_INPUT', totalGb: null, remainingGb: null },
      ];

      for (const tc of cliMatrix) {
        const res = spawnSync(process.execPath, [cliScript, ...tc.args], { encoding: 'utf8' });
        expect(res.status, `CLI args ${tc.args.join(' ')} stderr=${res.stderr}`).toBe(tc.exitCode);
        const parsed = JSON.parse(res.stdout.trim()) as Record<string, unknown>;
        expect(parsed.ok).toBe(tc.ok);
        expect(parsed.reason).toBe(tc.reason);
        expect(typeof parsed.message).toBe('string');
        if (tc.totalGb !== undefined) expect(parsed.totalGb).toBe(tc.totalGb);
        if (tc.remainingGb !== undefined) expect(parsed.remainingGb).toBe(tc.remainingGb);
      }

      for (const bad of [
        null,
        undefined,
        {},
        { bootGb: '50', dataGb: 100, existingUsageGb: 0 },
        { bootGb: Number.NaN, dataGb: 100, existingUsageGb: 0 },
        { bootGb: Number.POSITIVE_INFINITY, dataGb: 100, existingUsageGb: 0 },
        { bootGb: Number.NEGATIVE_INFINITY, dataGb: 100, existingUsageGb: 0 },
        { bootGb: 50, dataGb: -1, existingUsageGb: 0 },
        { bootGb: 50, dataGb: 100, existingUsageGb: -5 },
        { bootGb: 50, dataGb: 100, existingUsageGb: 0, allowanceGb: 0 },
        { bootGb: 50, dataGb: 100, existingUsageGb: 0, allowanceGb: -10 },
      ]) {
        expect(evaluateOciStorageBudget(bad as never)).toMatchObject({
          ok: false,
          reason: 'INVALID_INPUT',
        });
      }
    });
  });

  describe('T18-R04, R05, R06 & R08 Round 2 Regressions', () => {
    it('T18-R04: parses runbook marker examples directly and enforces frozen-clock + lowercase negative control', async () => {
      const runbookMd = fs.readFileSync(
        path.resolve(process.cwd(), 'ops/runbooks/operations-upgrade-rollback.md'),
        'utf8'
      );
      const examples = parseRunbookBackupMarkerExamples(runbookMd);
      const frozenNow = new Date('2026-12-18T12:00:00.000Z');

      expect(evaluateBackupStatus(examples.success, { now: frozenNow })).toMatchObject({
        status: 'healthy',
        reasonCode: 'OK',
      });
      expect(evaluateBackupStatus(examples.failedWithHealthy, { now: frozenNow })).toMatchObject({
        status: 'failed',
        reasonCode: 'LAST_ATTEMPT_FAILED',
      });
      expect(evaluateBackupStatus(examples.failedNoHealthy, { now: frozenNow })).toMatchObject({
        status: 'failed',
        reasonCode: 'LAST_ATTEMPT_FAILED',
      });
      expect(
        evaluateBackupStatus({ ...examples.failedNoHealthy, lastAttemptStatus: 'SUCCESS' }, { now: frozenNow })
      ).toMatchObject({
        status: 'failed',
        reasonCode: 'NO_HEALTHY_BACKUP',
      });

      // Lowercase status strings must fail closed as MARKER_INVALID
      for (const badStatus of ['ok', 'success', 'failed']) {
        expect(
          evaluateBackupStatus({ ...examples.success, lastAttemptStatus: badStatus }, { now: frozenNow })
        ).toMatchObject({
          status: 'invalid',
          reasonCode: 'MARKER_INVALID',
        });
      }
    });

    it('T18-R05: rejects every malformed/contradictory readiness payload via validateReadinessPayload AND scheduled() without firing HEALTH_RECOVERY', async () => {
      const baseValid = buildReadyPayload({
        checks: {
          worker: { status: 'healthy', restoreMode: false, ageSeconds: 10, staleThresholdSeconds: 180, lastErrorCode: null },
          disk: { status: 'ok', maxUsedPercent: 32.5, warnPercent: 75, urgentPercent: 85 },
          backup: { status: 'healthy', reasonCode: 'OK', ageHours: 2.5, maxAgeHours: 24 },
        },
      });
      const baseNowMs = Date.parse(baseValid.timestamp);
      expect(validateReadinessPayload(200, baseValid, baseNowMs).ok).toBe(true);

      const badMutations: Array<[string, Record<string, unknown>]> = [
        ['invalid timestamp', { ...baseValid, timestamp: 'not-iso' }],
        ['non-pass 200', { ...baseValid, status: 'fail' }],
        ['missing checks', { ...baseValid, checks: undefined }],
        ['worker healthy with restoreMode=true', { ...baseValid, checks: { ...baseValid.checks, worker: { ...(baseValid.checks.worker as Record<string, unknown>), restoreMode: true } } }],
        ['worker healthy with ageSeconds > staleThresholdSeconds', { ...baseValid, checks: { ...baseValid.checks, worker: { ...baseValid.checks, ageSeconds: 181 } } }],
        ['worker degraded without lastErrorCode', { ...baseValid, operationalStatus: 'degraded', checks: { ...baseValid.checks, worker: { status: 'degraded', restoreMode: false, ageSeconds: 10, staleThresholdSeconds: 180, lastErrorCode: null } } }],
        ['disk ok with maxUsedPercent >= warnPercent', { ...baseValid, checks: { ...baseValid.checks, disk: { status: 'ok', maxUsedPercent: 75, warnPercent: 75, urgentPercent: 85 } } }],
        ['disk warning with maxUsedPercent >= urgentPercent', { ...baseValid, operationalStatus: 'degraded', checks: { ...baseValid.checks, disk: { status: 'warning', maxUsedPercent: 85, warnPercent: 75, urgentPercent: 85 } } }],
        ['backup healthy with ageHours > maxAgeHours', { ...baseValid, checks: { ...baseValid.checks, backup: { status: 'healthy', reasonCode: 'OK', ageHours: 25, maxAgeHours: 24 } } }],
        ['contradictory operationalStatus=ok when backup=failed', { ...baseValid, operationalStatus: 'ok', checks: { ...baseValid.checks, backup: { status: 'failed', reasonCode: 'LAST_ATTEMPT_FAILED', ageHours: 1, maxAgeHours: 24 } } }],
        ['invalid policy metadata urgent<=warn', { ...baseValid, checks: { ...baseValid.checks, disk: { status: 'ok', maxUsedPercent: 20, warnPercent: 80, urgentPercent: 80 } } }],
      ];

      for (const [label, mutated] of badMutations) {
        const res = validateReadinessPayload(200, mutated, baseNowMs);
        expect(res.ok, `Expected ${label} to fail validation`).toBe(false);
      }

      // Exercise healthMonitorWorker.scheduled against real HTTP server + persistent KV:
      // Start from delivered incident, send mutated payload, assert ZERO HEALTH_RECOVERY
      const alerts: Array<Record<string, unknown>> = [];
      let currentStatus = 503;
      let currentBody: unknown = {
        status: 'fail',
        check: 'readiness',
        timestamp: new Date().toISOString(),
        database: { status: 'disconnected', latencyMs: 0 },
      };

      const srv = http.createServer((req, res) => {
        if (req.url === '/api/health/ready') {
          const bodyOut =
            currentBody && typeof currentBody === 'object' && !Array.isArray(currentBody)
              ? { ...(currentBody as Record<string, unknown>), timestamp: new Date().toISOString() }
              : currentBody;
          res.writeHead(currentStatus, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(bodyOut));
          return;
        }
        if (req.url === '/webhook' && req.method === 'POST') {
          const chunks: Buffer[] = [];
          req.on('data', (c) => chunks.push(c));
          req.on('end', () => {
            alerts.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true }));
          });
          return;
        }
        res.writeHead(404);
        res.end();
      });

      await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
      try {
        const port = (srv.address() as { port: number }).port;
        const kvMap = new Map<string, string>();
        const env = {
          READINESS_URL: `http://127.0.0.1:${port}/api/health/ready`,
          ACCESS_CLIENT_ID: 'r05-id',
          ACCESS_CLIENT_SECRET: 'r05-secret',
          ALERT_WEBHOOK_URL: `http://127.0.0.1:${port}/webhook`,
          ALLOW_INSECURE_LOCAL_TEST_URL: 'true',
          STATE_KV: {
            get: async (k: string) => kvMap.get(k) ?? null,
            put: async (k: string, v: string) => { kvMap.set(k, v); },
          },
        };

        const runScheduled = async () => {
          const tasks: Promise<unknown>[] = [];
          await healthMonitorWorker.scheduled({} as never, env, { waitUntil: (p: Promise<unknown>) => tasks.push(p) });
          await Promise.all(tasks);
        };

        // Poll 1: 503 incident delivered
        await runScheduled();
        expect(alerts.filter((a) => a.event === 'HEALTH_ALERT')).toHaveLength(1);

        // Poll 2: Contradictory 200 payload -> must NOT send HEALTH_RECOVERY
        currentStatus = 200;
        currentBody = { ...baseValid, operationalStatus: 'ok', checks: { ...baseValid.checks, disk: { status: 'ok', maxUsedPercent: 90, warnPercent: 75, urgentPercent: 85 } } };
        await runScheduled();
        expect(alerts.filter((a) => a.event === 'HEALTH_RECOVERY')).toHaveLength(0);
        expect(JSON.parse(kvMap.get('lawoffice:health:last_state')!).ok).toBe(false);

        // Poll 3: Genuine healthy 200 -> sends single HEALTH_RECOVERY
        currentBody = baseValid;
        await runScheduled();
        expect(alerts.filter((a) => a.event === 'HEALTH_RECOVERY')).toHaveLength(1);

        // Non-default policy thresholds & boundary checks
        const customPolicyOk = buildReadyPayload({
          checks: {
            worker: { status: 'healthy', restoreMode: false, ageSeconds: 60, staleThresholdSeconds: 60, lastErrorCode: null },
            disk: { status: 'warning', maxUsedPercent: 60, warnPercent: 60, urgentPercent: 80 },
            backup: { status: 'healthy', reasonCode: 'OK', ageHours: 12, maxAgeHours: 12 },
          },
          operationalStatus: 'degraded',
        });
        expect(validateReadinessPayload(200, customPolicyOk, baseNowMs)).toMatchObject({
          ok: false,
          operationalStatus: 'degraded',
          components: ['disk:warning'],
        });
        const customPolicyContradictory = {
          ...customPolicyOk,
          checks: {
            ...customPolicyOk.checks,
            worker: { ...(customPolicyOk.checks.worker as Record<string, unknown>), ageSeconds: 61 },
          },
        };
        expect(validateReadinessPayload(200, customPolicyContradictory, baseNowMs).ok).toBe(false);

        // v1 -> v2 KV state migration preserves pendingNotification
        const v1KvMap = new Map<string, string>([
          [
            'lawoffice:health:last_state',
            JSON.stringify({
              ok: false,
              lastObservedSignature: 'READINESS_UNAVAILABLE|critical|database:unavailable|503',
              lastObservedAtMs: Date.now() - 60_000,
              pendingNotification: {
                kind: 'INCIDENT',
                signature: 'READINESS_UNAVAILABLE|critical|database:unavailable|503',
                severity: 'critical',
                reason: 'READINESS_UNAVAILABLE',
                components: ['database:unavailable'],
                httpStatus: 503,
                attempts: 1,
              },
            }),
          ],
        ]);
        const v1Env = {
          ...env,
          STATE_KV: {
            get: async (k: string) => v1KvMap.get(k) ?? null,
            put: async (k: string, v: string) => { v1KvMap.set(k, v); },
          },
        };
        const alertsBeforeV1 = alerts.length;
        const v1Tasks: Promise<unknown>[] = [];
        await healthMonitorWorker.scheduled({} as never, v1Env, { waitUntil: (p: Promise<unknown>) => v1Tasks.push(p) });
        await Promise.all(v1Tasks);
        const v1NewAlerts = alerts.slice(alertsBeforeV1);
        expect(v1NewAlerts.some((a) => a.event === 'HEALTH_ALERT')).toBe(true);
        expect(v1NewAlerts.some((a) => a.event === 'HEALTH_RECOVERY')).toBe(true);
        expect(JSON.parse(v1KvMap.get('lawoffice:health:last_state')!).schemaVersion).toBe(2);
      } finally {
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    });

    it('T18-R08: validates release-distinctness, single-completion, and zero-dependency pdf-verify (ToUnicode, ActualText, RTL/LTR & normalization)', () => {
      // 1. assertDistinctReleaseArtifacts
      const relA = { gitRevision: 'aaa1111', sourceTreeHash: 'tree-a', versionLabel: 'rel-a-aaa1111', imageId: 'sha256:1111' };
      const relB = { gitRevision: 'bbb2222', sourceTreeHash: 'tree-b', versionLabel: 'rel-b-bbb2222', imageId: 'sha256:2222' };
      expect(() => assertDistinctReleaseArtifacts(relA, relB)).not.toThrow();
      expect(() => assertDistinctReleaseArtifacts(relA, { ...relB, imageId: relA.imageId })).toThrow();
      expect(() => assertDistinctReleaseArtifacts(relA, { ...relB, versionLabel: 'dev' })).toThrow();

      // 2. verifySingleExportCompletion
      const okArgs = {
        exportJobId: 'exp-1',
        jobRow: { id: 'exp-1', status: 'READY', storageKey: 'exports/ready/exp-1-out.pdf', sha256: 'abc123' },
        jobRunRow: { id: 'run-1', status: 'SUCCEEDED', attemptCount: 2 },
        completeAuditEvents: [{ id: 'aud-1', action: 'COMPLETE_EXPORT' }],
        matchingStorageFiles: [{ relativePath: 'exports/ready/exp-1-out.pdf', sha256: 'abc123' }],
        downloadedSha256: 'abc123',
      };
      expect(verifySingleExportCompletion(okArgs).ok).toBe(true);
      expect(() => verifySingleExportCompletion({ ...okArgs, completeAuditEvents: [{ id: 'a1' }, { id: 'a2' }] })).toThrow(/DUPLICATE_COMPLETION_EVENT/);
      expect(() => verifySingleExportCompletion({ ...okArgs, matchingStorageFiles: [okArgs.matchingStorageFiles[0], okArgs.matchingStorageFiles[0]] })).toThrow(/DUPLICATE_EXPORT_ARTIFACT/);

      // 3. normalizePdfText: Arabic-Indic digits, bidi marks, diacritics & tatweel
      expect(normalizePdfText('\u200fكشف\u0640 الجَلسات\u202a ٠١٢٣\u2069')).toBe('كشف الجلسات 0123');

      // 4. Synthetic FlateDecode PDF with NotoSansArabic + ToUnicode (bfchar + bfrange) + ActualText (no Chromium)
      const buildSyntheticNotoPdf = ({
        fontName = 'AAAAAA+NotoSansArabic',
        includeToUnicode = true,
        contentOp = 'BT /F1 12 Tf <000100020003000400050006000700080009000A000B000C> Tj /Span << /ActualText <FEFF0627064406420627064706310629> >> BDC <0001> Tj EMC ET',
      } = {}) => {
        const cmapStream = zlib.deflateSync(
          Buffer.from(
            [
              '/CIDInit /ProcSet findresource begin 12 dict begin begincmap',
              '1 begincodespacerange <0000> <FFFF> endcodespacerange',
              '11 beginbfchar',
              '<0001> <0052>', // R
              '<0002> <0030>', // 0
              '<0003> <0038>', // 8
              '<0004> <002D>', // -
              '<0005> <0032>', // 2
              '<0006> <0036>', // 6
              '<0007> <0031>', // 1
              '<0008> <0020>', // space
              '<0009> <064306340641>', // كشف (multi-codepoint)
              '<000A> <062A06390648064A0636>', // تعويض
              '<000B> <0623062D0645062F>', // أحمد
              'endbfchar',
              '1 beginbfrange',
              '<000C> <000C> <0020>',
              'endbfrange',
              'endcmap',
            ].join('\n'),
            'latin1'
          )
        );
        const contentStream = zlib.deflateSync(Buffer.from(contentOp, 'latin1'));
        const objs = [
          `1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj`,
          `2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj`,
          `3 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj`,
          `4 0 obj\n<< /Type /Font /Subtype /Type0 /BaseFont /${fontName}${includeToUnicode ? ' /ToUnicode 6 0 R' : ''} >>\nendobj`,
          `5 0 obj\n<< /Filter /FlateDecode /Length ${contentStream.length} >>\nstream\n__CONTENT__\nendstream\nendobj`,
          ...(includeToUnicode
            ? [`6 0 obj\n<< /Filter /FlateDecode /Length ${cmapStream.length} >>\nstream\n__CMAP__\nendstream\nendobj`]
            : []),
        ];
        const raw = '%PDF-1.4\n' + objs.join('\n') + '\n%%EOF\n';
        const buf = Buffer.from(
          raw
            .replace('__CONTENT__', contentStream.toString('latin1'))
            .replace('__CMAP__', cmapStream.toString('latin1')),
          'latin1'
        );
        return buf;
      };

      const validPdf = buildSyntheticNotoPdf();
      const extracted = verifyPdfContent(validPdf, {
        expectedIdentifiers: ['R08-261'],
        expectedArabicTokens: ['كشف', 'القاهرة', 'تعويض', 'أحمد'],
      });
      expect(extracted.normalizedText).toContain('R08-261');
      expect(extracted.normalizedText).toContain('القاهرة');

      // Reversed LTR identifier must fail
      expect(() =>
        verifyPdfContent(validPdf, { expectedIdentifiers: ['162-80R'] })
      ).toThrow();
      // Missing Arabic token must fail
      expect(() =>
        verifyPdfContent(validPdf, { expectedArabicTokens: ['الإسكندرية'] })
      ).toThrow();
      // Missing NotoSansArabic font must fail
      expect(() =>
        verifyPdfContent(buildSyntheticNotoPdf({ fontName: 'AAAAAA+ArialMT' }), { expectedIdentifiers: ['R08-261'] })
      ).toThrow(/NotoSansArabic/);
      // Missing ToUnicode must fail
      expect(() =>
        verifyPdfContent(buildSyntheticNotoPdf({ includeToUnicode: false }), { expectedIdentifiers: ['R08-261'] })
      ).toThrow(/ToUnicode/);
    });
  });

  describe('T18-R08: Export in-process dispatch role guard', () => {
    it('disables in-process export dispatch when LAWOFFICE_SERVICE_ROLE is app and enables it for worker/undefined', () => {
      expect(shouldUseInProcessExportDispatch('app')).toBe(false);
      expect(shouldUseInProcessExportDispatch(' app ')).toBe(false);
      expect(shouldUseInProcessExportDispatch(undefined)).toBe(true);
      expect(shouldUseInProcessExportDispatch('worker')).toBe(true);
    });
  });
});