import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  addCairoDays,
  computeCairoReminderInstant,
  getCairoTodayDateString,
} from '@/lib/cairo-date';
import {
  evaluateBackupStatus,
  evaluateDiskUsage,
  evaluateWorkerHeartbeat,
  measureDiskVolumes,
  readAndEvaluateBackupMarker,
} from '@/modules/operations/ops-health';
import { runHealthCheck } from '../../ops/cloudflare/health-monitor-worker/src/index.mjs';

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
        sanitizedLastError: expect.not.stringContaining('supersecret'),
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

    it('handles NOT_CONFIGURED, MARKER_MISSING, corrupt JSON, oversized (>16KB), and symlink rejection', async () => {
      expect(await readAndEvaluateBackupMarker(undefined, { now })).toMatchObject({
        status: 'unknown',
        reasonCode: 'NOT_CONFIGURED',
      });
      expect(await readAndEvaluateBackupMarker(path.join(tmpDir, 'nonexistent.json'), { now })).toMatchObject({
        status: 'unknown',
        reasonCode: 'MARKER_MISSING',
      });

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

  describe('Cloudflare Health Monitor Worker against real local HTTP server', () => {
    let server: http.Server;
    let baseUrl: string;
    let readinessScenario: 'ok' | 'degraded' | '503' | '401' | '403' | 'redirect' | 'html' | 'timeout' | 'retry-recover' = 'ok';
    let probeCount = 0;
    let redirectTargetHit = false;
    let capturedProbeHeaders: http.IncomingHttpHeaders[] = [];
    let capturedAlerts: unknown[] = [];

    const canaryClientSecret = `CANARY_CLIENT_NAME_${crypto.randomUUID()}`;
    const canaryTokenSecret = `CANARY_SECRET_${crypto.randomUUID()}`;

    beforeAll(async () => {
      server = http.createServer((req, res) => {
        if (req.url === '/api/health/ready') {
          probeCount += 1;
          capturedProbeHeaders.push(req.headers);

          if (readinessScenario === 'redirect') {
            res.writeHead(302, { Location: `${baseUrl}/access-login-redirect-target` });
            res.end();
            return;
          }
          if (readinessScenario === '401' || readinessScenario === '403') {
            res.writeHead(Number(readinessScenario), { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'denied' }));
            return;
          }
          if (readinessScenario === 'html') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end('<html><body>Cloudflare Access Login</body></html>');
            return;
          }
          if (readinessScenario === 'timeout') {
            setTimeout(() => {
              if (!res.writableEnded) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ status: 'pass', operationalStatus: 'ok', checks: {} }));
              }
            }, 300);
            return;
          }
          if (readinessScenario === 'retry-recover' && probeCount === 1) {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'fail', operationalStatus: 'critical', checks: {} }));
            return;
          }
          if (readinessScenario === '503') {
            res.writeHead(503, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'fail', operationalStatus: 'critical', checks: {} }));
            return;
          }
          if (readinessScenario === 'degraded') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'pass', operationalStatus: 'degraded', checks: { worker: { status: 'stale' } } }));
            return;
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'pass', operationalStatus: 'ok', checks: { worker: { status: 'healthy' } } }));
          return;
        }

        if (req.url === '/access-login-redirect-target') {
          redirectTargetHit = true;
          res.writeHead(200);
          res.end('should not follow redirect');
          return;
        }

        if (req.url === '/alert-sink' && req.method === 'POST') {
          const chunks: Buffer[] = [];
          req.on('data', (c) => chunks.push(c));
          req.on('end', () => {
            try {
              capturedAlerts.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
            } catch {
              capturedAlerts.push(Buffer.concat(chunks).toString('utf8'));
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

    function createMemoryKv() {
      const store = new Map<string, string>();
      return {
        get: async (k: string) => store.get(k) ?? null,
        put: async (k: string, v: string) => {
          store.set(k, v);
        },
      };
    }

    it('sends Service Token headers, refuses 302 redirects without token forwarding, handles all status/error modes, deduplicates, recovers, and never leaks canaries', async () => {
      const kv = createMemoryKv();
      const baseEnv = {
        READINESS_URL: `${baseUrl}/api/health/ready`,
        ACCESS_CLIENT_ID: 'cf-client-id-synthetic',
        ACCESS_CLIENT_SECRET: canaryTokenSecret,
        ALERT_WEBHOOK_URL: `${baseUrl}/alert-sink`,
        REQUEST_TIMEOUT_MS: '80',
        ALERT_COOLDOWN_SECONDS: '1800',
        STATE_KV: kv,
      };

      // Missing credentials
      expect(await runHealthCheck({ READINESS_URL: baseEnv.READINESS_URL })).toMatchObject({
        ok: false,
        status: 'CONFIG_ERROR',
        reason: 'MISSING_CREDENTIALS',
        alertSent: false,
      });

      // Normal 200
      probeCount = 0;
      capturedProbeHeaders = [];
      capturedAlerts = [];
      readinessScenario = 'ok';
      const okRes = await runHealthCheck(baseEnv, fetch, () => 1_700_000_000_000);
      expect(okRes).toMatchObject({ ok: true, event: 'OK', reason: 'OK', httpStatus: 200, alertSent: false });
      expect(capturedProbeHeaders[0]['cf-access-client-id']).toBe('cf-client-id-synthetic');
      expect(capturedProbeHeaders[0]['cf-access-client-secret']).toBe(canaryTokenSecret);

      // 302 redirect -> manual redirect, no token forwarding
      redirectTargetHit = false;
      readinessScenario = 'redirect';
      const redirRes = await runHealthCheck(baseEnv, fetch, () => 1_700_000_005_000);
      expect(redirRes).toMatchObject({
        ok: false,
        event: 'INCIDENT',
        reason: 'ACCESS_LOGIN_REDIRECT',
        httpStatus: 302,
        alertSent: true,
      });
      expect(redirectTargetHit).toBe(false);

      // Deduplication within cooldown on same incident
      const dedupRes = await runHealthCheck(baseEnv, fetch, () => 1_700_000_010_000);
      expect(dedupRes).toMatchObject({
        ok: false,
        event: 'DEDUPLICATED',
        reason: 'ACCESS_LOGIN_REDIRECT',
        alertSent: false,
      });

      // Recovery alert
      readinessScenario = 'ok';
      const recRes = await runHealthCheck(baseEnv, fetch, () => 1_700_000_020_000);
      expect(recRes).toMatchObject({ ok: true, event: 'RECOVERY', reason: 'OK', alertSent: true });

      // Transient 503 followed by retry recovery -> single OK without incident alert
      probeCount = 0;
      readinessScenario = 'retry-recover';
      const retryOk = await runHealthCheck(baseEnv, fetch, () => 1_700_000_030_000);
      expect(retryOk).toMatchObject({ ok: true, event: 'OK', httpStatus: 200, alertSent: false });
      expect(probeCount).toBe(2);

      // Persistent 503, degraded 200, 401, 403, HTML, timeout
      for (const [scenario, expectedReason, expectedStatus] of [
        ['503', 'READINESS_UNAVAILABLE', 503],
        ['degraded', 'OPERATIONAL_DEGRADED', 200],
        ['401', 'ACCESS_DENIED', 401],
        ['403', 'ACCESS_DENIED', 403],
        ['html', 'UNEXPECTED_HTML_RESPONSE', 200],
        ['timeout', 'TIMEOUT', 0],
      ] as const) {
        readinessScenario = scenario;
        const res = await runHealthCheck(
          { ...baseEnv, STATE_KV: createMemoryKv() },
          fetch,
          () => 1_700_000_040_000
        );
        expect(res).toMatchObject({
          ok: false,
          reason: expectedReason,
          httpStatus: expectedStatus,
          alertSent: true,
        });
      }

      // Canary non-leakage check across all alerts
      const serializedAlerts = JSON.stringify(capturedAlerts);
      expect(serializedAlerts).not.toContain(canaryTokenSecret);
      expect(serializedAlerts).not.toContain(canaryClientSecret);
      expect(serializedAlerts).not.toContain('cf-client-id-synthetic');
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
      // Pinned @sha256: digests for all external images
      const imageLines = raw.match(/^\s*image:\s*.+$/gm) ?? [];
      expect(imageLines.length).toBeGreaterThanOrEqual(2);
      for (const line of imageLines) {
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
});