import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  MAX_OBSERVATION_AGE_MS,
  MAX_OBSERVATION_FUTURE_SKEW_MS,
  runHealthCheck,
  validateReadinessPayload,
} from '../../ops/cloudflare/health-monitor-worker/src/index.mjs';
import {
  buildCleanComposeEnv,
  extractOrderedFirstBootCommands,
  validateComposeConfig,
} from '../../ops/scripts/first-boot-helpers.mjs';
import {
  BUILD_INPUT_SCOPE,
  DEFAULT_BASELINE_MANIFEST,
  resolveAndMaterializeBaseline,
} from '../../ops/scripts/release-baseline.mjs';
import { assertDistinctReleaseArtifacts } from '../../ops/scripts/t18-verify-helpers.mjs';

const REPO_ROOT = path.resolve(import.meta.dirname, '../..');
const STATE_KEY = 'lawoffice:health:last_state';
const FIXED_NOW_MS = Date.parse('2026-12-18T12:00:00.000Z');

function isoAt(offsetMs = 0): string {
  return new Date(FIXED_NOW_MS + offsetMs).toISOString();
}

const buildCleanEnvTyped = buildCleanComposeEnv as unknown as (opts: {
  runtimeImage?: string;
  migratorImage?: string;
  envFile?: string;
  secretsDir?: string;
  extraEnv?: Record<string, string>;
  baseEnv?: NodeJS.ProcessEnv;
}) => NodeJS.ProcessEnv;

const resolveBaselineTyped = resolveAndMaterializeBaseline as unknown as (opts: {
  repoRoot?: string;
  manifestPath?: string;
  targetDir: string;
  candidateSha?: string;
}) => {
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
  kind: 'urgent' | 'failed' | 'warning' | 'stale' | 'missing' | 'invalid' | 'db_unavail' | 'backup_invalid',
  timestamp = isoAt(0)
) {
  if (kind === 'db_unavail') {
    return {
      httpStatus: 503,
      body: {
        status: 'fail',
        check: 'readiness',
        timestamp,
        database: { status: 'disconnected', latencyMs: 0 },
      },
    };
  }
  const base = buildHealthyReady(timestamp);
  if (kind === 'urgent') {
    base.operationalStatus = 'critical';
    base.checks.disk = { status: 'urgent', maxUsedPercent: 92, warnPercent: 75, urgentPercent: 85 };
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
  } else if (kind === 'invalid' || kind === 'backup_invalid') {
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
      if (failGet) throw new Error('SYNTHETIC_KV_READ_ERROR');
      return store.get(k) ?? null;
    },
    put: async (k: string, v: string) => {
      putCount += 1;
      if (failPut) throw new Error('SYNTHETIC_KV_WRITE_ERROR');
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

describe('T18 Round 3 Permanent Regressions (R05, R06a/b/c, R10, R11)', () => {
  let server: http.Server;
  let baseUrl: string;
  let nextReady: { httpStatus: number; body: unknown; rawText?: string } = {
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
        res.end(nextReady.rawText ?? JSON.stringify(nextReady.body));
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
          webhookAttempts.push({
            headers: req.headers,
            rawBody,
            parsed,
            accepted,
          });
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
      ACCESS_CLIENT_ID: 'synthetic-r3-cf-id',
      ACCESS_CLIENT_SECRET: 'synthetic-r3-cf-secret-do-not-forward',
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

  describe('Positive Controls Preserved', () => {
    it('(a) contradictory 96% disk + 45h backup never clears an active incident', async () => {
      resetHarness();
      const tracked = createTrackedKv();
      const env = makeEnv(tracked.kv);

      nextReady = buildFaultReady('urgent', isoAt(0));
      const r1 = await runHealthCheck(env, fetch, () => FIXED_NOW_MS);
      expect(r1).toMatchObject({ ok: false, event: 'INCIDENT', alertSent: true });

      nextReady = {
        httpStatus: 200,
        body: {
          status: 'pass',
          check: 'readiness',
          timestamp: isoAt(10_000),
          database: { status: 'connected', latencyMs: 3 },
          operationalStatus: 'ok',
          checks: {
            worker: { status: 'healthy', restoreMode: false, ageSeconds: 5, lastErrorCode: null },
            disk: { status: 'ok', maxUsedPercent: 96 },
            backup: { status: 'healthy', reasonCode: 'OK', ageHours: 45 },
          },
        },
      };
      const r2 = await runHealthCheck(env, fetch, () => FIXED_NOW_MS + 10_000);
      expect(r2).toMatchObject({
        ok: false,
        event: 'INCIDENT',
        reason: 'CONTRADICTORY_PAYLOAD',
        components: ['readiness:invalid'],
        alertSent: true,
      });
      expect(acceptedEvents()).not.toContain('HEALTH_RECOVERY');
      expect(tracked.readParsed()?.ok).toBe(false);
    });

    it('(b) urgent incident failing with 503 followed by valid fresh healthy poll + 200 produces exact [HEALTH_ALERT, HEALTH_RECOVERY] and subsequent healthy polls stay quiet', async () => {
      resetHarness();
      const tracked = createTrackedKv();
      const env = makeEnv(tracked.kv);

      defaultWebhookStatus = 503;
      nextReady = buildFaultReady('urgent', isoAt(0));
      const r1 = await runHealthCheck(env, fetch, () => FIXED_NOW_MS);
      expect(r1).toMatchObject({ ok: false, event: 'ALERT_DELIVERY_FAILED', alertSent: false });
      expect(acceptedEvents()).toEqual([]);

      defaultWebhookStatus = 200;
      nextReady = { httpStatus: 200, body: buildHealthyReady(isoAt(10_000)) };
      const r2 = await runHealthCheck(env, fetch, () => FIXED_NOW_MS + 10_000);
      expect(r2).toMatchObject({ ok: true, event: 'RECOVERY', alertSent: true });
      expect(acceptedEvents()).toEqual(['HEALTH_ALERT', 'HEALTH_RECOVERY']);

      nextReady = { httpStatus: 200, body: buildHealthyReady(isoAt(20_000)) };
      const r3 = await runHealthCheck(env, fetch, () => FIXED_NOW_MS + 20_000);
      expect(r3).toMatchObject({ ok: true, event: 'OK', alertSent: false });
      expect(acceptedEvents()).toEqual(['HEALTH_ALERT', 'HEALTH_RECOVERY']);
    });
  });

  describe('R05: Observation Timestamp Freshness Boundaries', () => {
    it('enforces exact inclusive 180s age and 60s future skew bounds, rejects invalid/extreme timestamps, and preserves pending incidents across stale responses', async () => {
      expect(MAX_OBSERVATION_AGE_MS).toBe(180_000);
      expect(MAX_OBSERVATION_FUTURE_SKEW_MS).toBe(60_000);

      // Fresh (age = 0)
      expect(validateReadinessPayload(200, buildHealthyReady(isoAt(0)), FIXED_NOW_MS)).toMatchObject({
        ok: true,
        reason: 'OK',
      });

      // Exact inclusive max age (180_000 ms)
      expect(validateReadinessPayload(200, buildHealthyReady(isoAt(-180_000)), FIXED_NOW_MS)).toMatchObject({
        ok: true,
        reason: 'OK',
      });

      // 1 ms past max age (180_001 ms -> rejected)
      expect(validateReadinessPayload(200, buildHealthyReady(isoAt(-180_001)), FIXED_NOW_MS)).toMatchObject({
        ok: false,
        reason: 'STALE_OBSERVATION_TIMESTAMP',
        components: ['readiness:invalid'],
      });

      // Exact inclusive future skew (-60_000 ms age => obs = now + 60_000)
      expect(validateReadinessPayload(200, buildHealthyReady(isoAt(60_000)), FIXED_NOW_MS)).toMatchObject({
        ok: true,
        reason: 'OK',
      });

      // 1 ms past future skew (-60_001 ms age => obs = now + 60_001 -> rejected)
      expect(validateReadinessPayload(200, buildHealthyReady(isoAt(60_001)), FIXED_NOW_MS)).toMatchObject({
        ok: false,
        reason: 'FUTURE_OBSERVATION_TIMESTAMP',
        components: ['readiness:invalid'],
      });

      // Extreme historical & far-future timestamps
      expect(validateReadinessPayload(200, buildHealthyReady('2021-01-01T00:00:00Z'), FIXED_NOW_MS)).toMatchObject({
        ok: false,
        reason: 'STALE_OBSERVATION_TIMESTAMP',
      });
      expect(validateReadinessPayload(200, buildHealthyReady('2099-01-01T00:00:00Z'), FIXED_NOW_MS)).toMatchObject({
        ok: false,
        reason: 'FUTURE_OBSERVATION_TIMESTAMP',
      });

      // Missing & malformed timestamps
      const missingTs = buildHealthyReady() as Record<string, unknown>;
      delete missingTs.timestamp;
      expect(validateReadinessPayload(200, missingTs, FIXED_NOW_MS)).toMatchObject({
        ok: false,
        reason: 'INVALID_TIMESTAMP',
      });
      expect(validateReadinessPayload(200, buildHealthyReady('not-iso'), FIXED_NOW_MS)).toMatchObject({
        ok: false,
        reason: 'INVALID_TIMESTAMP',
      });
      expect(validateReadinessPayload(200, buildHealthyReady('2026-02-31T00:00:00Z'), FIXED_NOW_MS)).toMatchObject({
        ok: false,
        reason: 'INVALID_TIMESTAMP',
      });

      // End-to-end: pending undelivered incident + repeated stale healthy -> pending preserved & zero recovery -> genuine fresh healthy -> alert then single recovery
      resetHarness();
      const tracked = createTrackedKv();
      const env = makeEnv(tracked.kv);

      defaultWebhookStatus = 503;
      nextReady = buildFaultReady('urgent', isoAt(0));
      await runHealthCheck(env, fetch, () => FIXED_NOW_MS);
      expect(tracked.readParsed()?.pendingIncidents).toHaveLength(1);

      nextReady = { httpStatus: 200, body: buildHealthyReady(isoAt(-200_000)) }; // stale at +10s
      const stale1 = await runHealthCheck(env, fetch, () => FIXED_NOW_MS + 10_000);
      expect(stale1).toMatchObject({ ok: false, reason: 'STALE_OBSERVATION_TIMESTAMP' });
      expect(acceptedEvents()).not.toContain('HEALTH_RECOVERY');
      expect(tracked.readParsed()?.pendingIncidents.some((p: { components: string[] }) => p.components.includes('disk:urgent'))).toBe(true);

      const stale2 = await runHealthCheck(env, fetch, () => FIXED_NOW_MS + 20_000);
      expect(stale2).toMatchObject({ ok: false, reason: 'STALE_OBSERVATION_TIMESTAMP' });
      expect(acceptedEvents()).not.toContain('HEALTH_RECOVERY');
      expect(tracked.readParsed()?.pendingIncidents.some((p: { components: string[] }) => p.components.includes('disk:urgent'))).toBe(true);

      defaultWebhookStatus = 200;
      nextReady = { httpStatus: 200, body: buildHealthyReady(isoAt(30_000)) };
      const recovered = await runHealthCheck(env, fetch, () => FIXED_NOW_MS + 30_000);
      expect(recovered).toMatchObject({ ok: true, event: 'RECOVERY', alertSent: true });
      const events = acceptedEvents();
      expect(events[0]).toBe('HEALTH_ALERT');
      expect(events.filter((e) => e === 'HEALTH_RECOVERY')).toHaveLength(1);
      expect(events[events.length - 1]).toBe('HEALTH_RECOVERY');
    });
  });

  describe('R06a: KV State Preservation Under Read/Write Failures & Corrupt State', () => {
    it('executes exact probe-5 sequence: pending incident survives KV.get throw when KV.put succeeds, then drains in order before recovery', async () => {
      resetHarness();
      const tracked = createTrackedKv();
      const env = makeEnv(tracked.kv);

      // 1. Urgent incident with webhook 503 -> 1 durable pending incident
      defaultWebhookStatus = 503;
      nextReady = buildFaultReady('urgent', isoAt(0));
      const r1 = await runHealthCheck(env, fetch, () => FIXED_NOW_MS);
      expect(r1).toMatchObject({ ok: false, event: 'ALERT_DELIVERY_FAILED', statePersisted: true });
      expect(tracked.readParsed()?.pendingIncidents).toHaveLength(1);
      const putsBeforeFailure = tracked.getStats().putCount;

      // 2. Fresh healthy poll with KV.get throwing while KV.put succeeds -> 0 writes, stored pending intact
      defaultWebhookStatus = 200;
      tracked.setFailGet(true);
      nextReady = { httpStatus: 200, body: buildHealthyReady(isoAt(10_000)) };
      const r2 = await runHealthCheck(env, fetch, () => FIXED_NOW_MS + 10_000);
      expect(r2).toMatchObject({
        ok: false,
        event: 'STATE_READ_FAILED',
        stateError: 'STATE_READ_FAILED',
        statePersisted: false,
        alertSent: false,
      });
      expect(tracked.getStats().putCount).toBe(putsBeforeFailure);
      expect(tracked.readParsed()?.pendingIncidents).toHaveLength(1);
      expect(tracked.readParsed()?.pendingIncidents[0].components).toEqual(['disk:urgent']);
      expect(acceptedEvents()).toEqual([]);

      // 3. Restore KV + healthy -> exact ordered delivery disk:urgent before HEALTH_RECOVERY, queue drained
      tracked.setFailGet(false);
      nextReady = { httpStatus: 200, body: buildHealthyReady(isoAt(20_000)) };
      const r3 = await runHealthCheck(env, fetch, () => FIXED_NOW_MS + 20_000);
      expect(r3).toMatchObject({ ok: true, event: 'RECOVERY', alertSent: true, statePersisted: true });
      const accepted = webhookAttempts.filter((a) => a.accepted).map((a) => a.parsed);
      expect(accepted).toHaveLength(2);
      expect(accepted[0]).toMatchObject({ event: 'HEALTH_ALERT', components: ['disk:urgent'] });
      expect(accepted[1]).toMatchObject({ event: 'HEALTH_RECOVERY' });
      expect(tracked.readParsed()?.pendingIncidents).toEqual([]);
      expect(tracked.readParsed()?.ok).toBe(true);

      // 4. Next healthy poll quiet
      nextReady = { httpStatus: 200, body: buildHealthyReady(isoAt(30_000)) };
      const r4 = await runHealthCheck(env, fetch, () => FIXED_NOW_MS + 30_000);
      expect(r4).toMatchObject({ ok: true, event: 'OK', alertSent: false });
      expect(webhookAttempts.filter((a) => a.accepted)).toHaveLength(2);
    });

    it('handles genuine first run, repeated read failures, malformed JSON, write failures, failed recovery retry, and new fault during pending recovery', async () => {
      // Genuine first run (missing key) -> quiet OK
      resetHarness();
      const fresh = createTrackedKv(null);
      const rFirst = await runHealthCheck(makeEnv(fresh.kv), fetch, () => FIXED_NOW_MS);
      expect(rFirst).toMatchObject({ ok: true, event: 'OK', alertSent: false, statePersisted: true });
      expect(acceptedEvents()).toEqual([]);

      // Repeated read failures during incident -> alert sent directly, 0 KV writes
      const readFail = createTrackedKv(JSON.stringify({ schemaVersion: 2, ok: true }));
      readFail.setFailGet(true);
      nextReady = buildFaultReady('warning', isoAt(0));
      const rReadFailInc = await runHealthCheck(makeEnv(readFail.kv), fetch, () => FIXED_NOW_MS);
      expect(rReadFailInc).toMatchObject({
        ok: false,
        event: 'INCIDENT',
        stateError: 'STATE_READ_FAILED',
        statePersisted: false,
        alertSent: true,
      });
      expect(readFail.getStats().putCount).toBe(0);

      // Malformed JSON in KV -> STATE_CORRUPT, 0 writes (existing raw key preserved)
      resetHarness();
      const corrupt = createTrackedKv('{bad-json');
      const rCorrupt = await runHealthCheck(makeEnv(corrupt.kv), fetch, () => FIXED_NOW_MS);
      expect(rCorrupt).toMatchObject({
        ok: false,
        event: 'STATE_CORRUPT',
        stateError: 'STATE_CORRUPT',
        statePersisted: false,
        alertSent: true,
      });
      expect(corrupt.getStats().putCount).toBe(0);
      expect(corrupt.store.get(STATE_KEY)).toBe('{bad-json');

      // Write failure (KV.put throws) -> statePersisted: false, stateError: STATE_WRITE_FAILED, next poll redelivers safely
      resetHarness();
      const writeFail = createTrackedKv();
      writeFail.setFailPut(true);
      nextReady = buildFaultReady('urgent', isoAt(0));
      const rWriteFail = await runHealthCheck(makeEnv(writeFail.kv), fetch, () => FIXED_NOW_MS);
      expect(rWriteFail).toMatchObject({
        ok: false,
        event: 'INCIDENT',
        alertSent: true,
        statePersisted: false,
        stateError: 'STATE_WRITE_FAILED',
      });
      // Next poll with KV restored -> safely redelivers (at-least-once) because prior state wasn't persisted
      writeFail.setFailPut(false);
      nextReady = buildFaultReady('urgent', isoAt(10_000));
      const rWriteRecover = await runHealthCheck(makeEnv(writeFail.kv), fetch, () => FIXED_NOW_MS + 10_000);
      expect(rWriteRecover).toMatchObject({ ok: false, event: 'INCIDENT', alertSent: true, statePersisted: true });

      // Failed recovery delivery -> retry -> new fault during pending recovery
      resetHarness();
      const recKv = createTrackedKv();
      const env = makeEnv(recKv.kv);
      nextReady = buildFaultReady('warning', isoAt(0));
      await runHealthCheck(env, fetch, () => FIXED_NOW_MS);

      defaultWebhookStatus = 503;
      nextReady = { httpStatus: 200, body: buildHealthyReady(isoAt(10_000)) };
      const rRecFail = await runHealthCheck(env, fetch, () => FIXED_NOW_MS + 10_000);
      expect(rRecFail).toMatchObject({ ok: true, event: 'RECOVERY_DELIVERY_FAILED', alertSent: false });
      expect(recKv.readParsed()?.pendingRecovery).not.toBeNull();

      // New fault while pendingRecovery is set -> delivers new incident, clears pendingRecovery
      defaultWebhookStatus = 200;
      nextReady = buildFaultReady('stale', isoAt(20_000));
      const rNewFault = await runHealthCheck(env, fetch, () => FIXED_NOW_MS + 20_000);
      expect(rNewFault).toMatchObject({ ok: false, event: 'INCIDENT', components: ['worker:stale'], alertSent: true });
      expect(recKv.readParsed()?.pendingRecovery).toBeNull();
    });
  });

  describe('R06b: Queue Overflow, Critical Evidence Preservation & Partial Drain', () => {
    it('executes exact probe-7 6-fault sequence: preserves disk:urgent earliest, backup:failed, ALERT_QUEUE_OVERFLOW before HEALTH_RECOVERY', async () => {
      resetHarness();
      const tracked = createTrackedKv();
      const env = makeEnv(tracked.kv);

      defaultWebhookStatus = 503;
      const seq: Array<'urgent' | 'failed' | 'warning' | 'stale' | 'missing' | 'invalid'> = [
        'urgent',
        'failed',
        'warning',
        'stale',
        'missing',
        'invalid',
      ];
      for (let i = 0; i < seq.length; i += 1) {
        const tsMs = FIXED_NOW_MS + i * 10_000;
        nextReady = buildFaultReady(seq[i], new Date(tsMs).toISOString());
        const res = await runHealthCheck(env, fetch, () => tsMs);
        expect(res).toMatchObject({ ok: false, event: 'ALERT_DELIVERY_FAILED', alertSent: false });
      }

      const persisted = tracked.readParsed();
      expect(persisted.pendingIncidents).toHaveLength(5);
      expect(persisted.pendingOverflow).not.toBeNull();

      defaultWebhookStatus = 200;
      const recTs = FIXED_NOW_MS + seq.length * 10_000;
      nextReady = { httpStatus: 200, body: buildHealthyReady(new Date(recTs).toISOString()) };
      const recRes = await runHealthCheck(env, fetch, () => recTs);
      expect(recRes).toMatchObject({ ok: true, event: 'RECOVERY', alertSent: true });

      const accepted = webhookAttempts.filter((a) => a.accepted).map((a) => a.parsed!);
      expect(accepted[0].components).toEqual(['disk:urgent']);
      expect(accepted.some((a) => Array.isArray(a.components) && a.components.includes('backup:failed'))).toBe(true);
      expect(accepted.some((a) => a.reason === 'ALERT_QUEUE_OVERFLOW')).toBe(true);
      expect(accepted[accepted.length - 1].event).toBe('HEALTH_RECOVERY');
      expect(accepted.slice(0, -1).every((a) => a.event === 'HEALTH_ALERT')).toBe(true);
    });

    it('handles duplicate coalescing, capacity boundaries (4, 5, 6), sustained pressure (15+ faults), and partial drain recovery', async () => {
      // Duplicate coalescing (10x same fault -> 1 item, no overflow)
      resetHarness();
      const dupKv = createTrackedKv();
      defaultWebhookStatus = 503;
      for (let i = 0; i < 10; i += 1) {
        const tsMs = FIXED_NOW_MS + i * 5_000;
        nextReady = buildFaultReady('warning', new Date(tsMs).toISOString());
        await runHealthCheck(makeEnv(dupKv.kv), fetch, () => tsMs);
      }
      expect(dupKv.readParsed().pendingIncidents).toHaveLength(1);
      expect(dupKv.readParsed().pendingOverflow).toBeNull();

      // Capacity boundaries: 4 (no overflow), 5 (no overflow), 6 (overflow)
      const capKv = createTrackedKv();
      const distinctFaults: Array<() => { httpStatus: number; body: unknown }> = [
        () => buildFaultReady('urgent', isoAt(0)),
        () => buildFaultReady('failed', isoAt(1_000)),
        () => buildFaultReady('warning', isoAt(2_000)),
        () => buildFaultReady('stale', isoAt(3_000)),
        () => buildFaultReady('missing', isoAt(4_000)),
        () => buildFaultReady('db_unavail', isoAt(5_000)),
      ];
      for (let i = 0; i < 4; i += 1) {
        nextReady = distinctFaults[i]();
        await runHealthCheck(makeEnv(capKv.kv), fetch, () => FIXED_NOW_MS + i * 1_000);
      }
      expect(capKv.readParsed().pendingIncidents).toHaveLength(4);
      expect(capKv.readParsed().pendingOverflow).toBeNull();

      nextReady = distinctFaults[4]();
      await runHealthCheck(makeEnv(capKv.kv), fetch, () => FIXED_NOW_MS + 4_000);
      expect(capKv.readParsed().pendingIncidents).toHaveLength(5);
      expect(capKv.readParsed().pendingOverflow).toBeNull();

      nextReady = distinctFaults[5]();
      await runHealthCheck(makeEnv(capKv.kv), fetch, () => FIXED_NOW_MS + 5_000);
      expect(capKv.readParsed().pendingIncidents).toHaveLength(5);
      expect(capKv.readParsed().pendingOverflow).not.toBeNull();

      // Sustained pressure (16 distinct fault combinations) -> bounded KV size, earliest & criticals preserved
      resetHarness();
      const pressKv = createTrackedKv();
      defaultWebhookStatus = 503;
      const workerModes = ['healthy', 'stale', 'degraded', 'unknown'] as const;
      const diskModes = ['urgent', 'warning', 'ok', 'unknown'] as const;
      let idx = 0;
      for (const w of workerModes) {
        for (const d of diskModes) {
          if (w === 'healthy' && d === 'ok') continue;
          const tsMs = FIXED_NOW_MS + idx * 1_000;
          const body = buildHealthyReady(new Date(tsMs).toISOString());
          body.checks.worker =
            w === 'healthy'
              ? { status: 'healthy', restoreMode: false, ageSeconds: 5, lastErrorCode: null, staleThresholdSeconds: 180 }
              : w === 'stale'
                ? { status: 'stale', restoreMode: false, ageSeconds: 300, lastErrorCode: null, staleThresholdSeconds: 180 }
                : w === 'degraded'
                  ? { status: 'degraded', restoreMode: false, ageSeconds: 10, lastErrorCode: 'WORKER_TICK_FAILED', staleThresholdSeconds: 180 }
                  : { status: 'unknown', restoreMode: false, ageSeconds: null, lastErrorCode: null, staleThresholdSeconds: 180 };
          body.checks.disk =
            d === 'urgent'
              ? { status: 'urgent', maxUsedPercent: 95, warnPercent: 75, urgentPercent: 85 }
              : d === 'warning'
                ? { status: 'warning', maxUsedPercent: 80, warnPercent: 75, urgentPercent: 85 }
                : d === 'ok'
                  ? { status: 'ok', maxUsedPercent: 25, warnPercent: 75, urgentPercent: 85 }
                  : { status: 'unknown', maxUsedPercent: null, warnPercent: 75, urgentPercent: 85 };
          if (idx === 1) {
            body.checks.backup = { status: 'failed', reasonCode: 'LAST_ATTEMPT_FAILED', ageHours: 25, maxAgeHours: 24 };
          } else if (idx === 2) {
            body.checks.backup = { status: 'invalid', reasonCode: 'MARKER_INVALID', ageHours: null, maxAgeHours: 24 };
          }
          body.operationalStatus =
            d === 'urgent' || idx === 1 || idx === 2 ? 'critical' : 'degraded';
          nextReady = { httpStatus: 200, body };
          await runHealthCheck(makeEnv(pressKv.kv), fetch, () => tsMs);
          idx += 1;
        }
      }
      const pressRaw = pressKv.store.get(STATE_KEY)!;
      expect(pressRaw.length).toBeLessThan(8192);
      const pressState = JSON.parse(pressRaw);
      expect(pressState.pendingIncidents.length).toBeLessThanOrEqual(5);
      expect(pressState.pendingOverflow.droppedCount).toBeGreaterThanOrEqual(9);

      // Partial drain: first 2 succeed, 3rd returns 503 (sendSanitizedAlert retries once -> 2x 503) -> restart from persisted KV -> complete drain
      resetHarness();
      const partialKv = createTrackedKv(pressRaw);
      defaultWebhookStatus = 200;
      webhookStatusQueue = [200, 200, 503, 503];
      nextReady = { httpStatus: 200, body: buildHealthyReady(isoAt(50_000)) };
      const rPartial = await runHealthCheck(makeEnv(partialKv.kv), fetch, () => FIXED_NOW_MS + 50_000);
      expect(rPartial).toMatchObject({ ok: true, event: 'ALERT_DELIVERY_FAILED', alertSent: false });
      expect(partialKv.readParsed().pendingIncidents.length).toBeLessThan(5);

      webhookStatusQueue = [];
      defaultWebhookStatus = 200;
      nextReady = { httpStatus: 200, body: buildHealthyReady(isoAt(60_000)) };
      const rComplete = await runHealthCheck(makeEnv(partialKv.kv), fetch, () => FIXED_NOW_MS + 60_000);
      expect(rComplete).toMatchObject({ ok: true, event: 'RECOVERY', alertSent: true });
      expect(partialKv.readParsed().pendingIncidents).toEqual([]);
      expect(partialKv.readParsed().pendingOverflow).toBeNull();

      nextReady = { httpStatus: 200, body: buildHealthyReady(isoAt(70_000)) };
      const rQuiet = await runHealthCheck(makeEnv(partialKv.kv), fetch, () => FIXED_NOW_MS + 70_000);
      expect(rQuiet).toMatchObject({ ok: true, event: 'OK', alertSent: false });
    });
  });

  describe('R06c: Stored-State Outbound Validation, Canary Exclusion & Header Isolation', () => {
    it('strips CASE_CANARY from malformed v2, mixed v2 (preserving valid neighbor), v1 migration, unknown schemaVersion, oversized/corrupted fields, and isolates CF-Access headers', async () => {
      const CANARY = 'CASE_CANARY_CLIENT_SECRET_XYZ';
      const HUGE_CANARY = `${CANARY}_${'X'.repeat(10_240)}`;

      // 1. Mixed valid + invalid v2 records: valid neighbor disk:urgent STILL reaches webhook, ZERO CASE_CANARY outbound!
      resetHarness();
      const mixedV2 = createTrackedKv(
        JSON.stringify({
          schemaVersion: 2,
          ok: false,
          activeIncidentDelivered: false,
          lastObservedSignature: `CUSTOM_${CANARY}`,
          lastObservedAtMs: FIXED_NOW_MS,
          pendingIncidents: [
            {
              signature: 'OPERATIONAL_CRITICAL|critical|disk:urgent|200',
              severity: 'critical',
              reason: 'OPERATIONAL_CRITICAL',
              operationalStatus: 'critical',
              components: ['disk:urgent'],
              httpStatus: 200,
              observedAt: isoAt(-10_000),
              lastSeenAt: isoAt(-10_000),
              attempts: 1,
            },
            {
              signature: `BAD_${CANARY}`,
              severity: CANARY,
              reason: `REASON_${CANARY}`,
              operationalStatus: HUGE_CANARY,
              components: [`comp:${CANARY}`],
              httpStatus: 9999,
              observedAt: 'not-iso',
              lastSeenAt: '2026-02-31T00:00:00Z',
              attempts: -5,
            },
          ],
          pendingOverflow: {
            droppedCount: 2,
            firstDroppedAt: isoAt(-20_000),
            lastDroppedAt: isoAt(-5_000),
            highestSeverity: CANARY,
            reasons: [`DROP_${CANARY}`],
            components: [`bad:${CANARY}`],
            attempts: 0,
          },
          pendingRecovery: {
            signature: CANARY,
            observedAt: 'bad',
            attempts: 0,
          },
        })
      );

      nextReady = { httpStatus: 200, body: buildHealthyReady(isoAt(0)) };
      const rMixed = await runHealthCheck(makeEnv(mixedV2.kv), fetch, () => FIXED_NOW_MS);
      expect(rMixed).toMatchObject({ ok: true, event: 'RECOVERY', alertSent: true });

      const allBodies = webhookAttempts.map((a) => a.rawBody).join('\n');
      const allWebhookHeaders = JSON.stringify(webhookAttempts.map((a) => a.headers));
      expect(allBodies).not.toContain(CANARY);
      expect(allBodies).not.toContain('XXXX');
      expect(allWebhookHeaders).not.toContain('cf-access-client-id');
      expect(allWebhookHeaders).not.toContain('cf-access-client-secret');
      expect(allWebhookHeaders).not.toContain('synthetic-r3-cf-secret');

      // Valid neighbor disk:urgent reached receiver
      expect(
        webhookAttempts.some((a) => a.accepted && a.parsed?.event === 'HEALTH_ALERT' && Array.isArray(a.parsed?.components) && a.parsed.components.includes('disk:urgent'))
      ).toBe(true);

      // CF-Access headers went ONLY to /api/health/ready
      expect(readyRequests.length).toBeGreaterThan(0);
      expect(readyRequests[0].headers['cf-access-client-id']).toBe('synthetic-r3-cf-id');
      expect(readyRequests[0].headers['cf-access-client-secret']).toBe('synthetic-r3-cf-secret-do-not-forward');

      // 2. Malformed v1 migration record with canary
      resetHarness();
      const v1Canary = createTrackedKv(
        JSON.stringify({
          ok: false,
          lastObservedAtMs: FIXED_NOW_MS - 5000,
          lastDeliveredSignature: CANARY,
          pendingNotification: {
            kind: 'INCIDENT',
            signature: CANARY,
            severity: CANARY,
            reason: CANARY,
            components: [CANARY],
            httpStatus: 500,
            attempts: 1,
          },
        })
      );
      nextReady = { httpStatus: 200, body: buildHealthyReady(isoAt(0)) };
      await runHealthCheck(makeEnv(v1Canary.kv), fetch, () => FIXED_NOW_MS);
      expect(webhookAttempts.map((a) => a.rawBody).join('\n')).not.toContain(CANARY);

      // 3. Unknown schemaVersion: 99 with canary
      resetHarness();
      const v99 = createTrackedKv(
        JSON.stringify({
          schemaVersion: 99,
          pendingIncidents: [{ reason: CANARY, components: [CANARY] }],
        })
      );
      nextReady = { httpStatus: 200, body: buildHealthyReady(isoAt(0)) };
      const rV99 = await runHealthCheck(makeEnv(v99.kv), fetch, () => FIXED_NOW_MS);
      expect(rV99).toMatchObject({ ok: false, event: 'STATE_CORRUPT', stateError: 'UNKNOWN_STATE_SCHEMA' });
      expect(webhookAttempts.map((a) => a.rawBody).join('\n')).not.toContain(CANARY);
    });
  });

  describe('R10: Clean-Environment First-Boot Compose & Runbook Ordering', () => {
    it('verifies runbook exports & config --quiet precede up -d postgres/migrate/app, and real docker compose config fails closed without image vars', () => {
      const runbookMd = fs.readFileSync(path.join(REPO_ROOT, 'ops/runbooks/deployment-and-access.md'), 'utf8');
      const cmds = extractOrderedFirstBootCommands(runbookMd);

      const idxRuntimeExport = cmds.findIndex((c) => c.startsWith('export LAWOFFICE_RUNTIME_IMAGE='));
      const idxMigratorExport = cmds.findIndex((c) => c.startsWith('export LAWOFFICE_MIGRATOR_IMAGE='));
      const idxConfigQuiet = cmds.findIndex((c) => c.includes('docker compose -f ops/docker-compose.prod.yml config --quiet'));
      const idxUpPostgres = cmds.findIndex((c) => c.includes('up -d --wait postgres'));
      const idxMigrate = cmds.findIndex((c) => c.includes('--profile ops run --rm migrate'));
      const idxUpApp = cmds.findIndex((c) => c.includes('up -d --no-build app worker cloudflared'));

      expect(idxRuntimeExport).toBeGreaterThan(-1);
      expect(idxMigratorExport).toBeGreaterThan(-1);
      expect(idxConfigQuiet).toBeGreaterThan(idxRuntimeExport);
      expect(idxConfigQuiet).toBeGreaterThan(idxMigratorExport);
      expect(idxUpPostgres).toBeGreaterThan(idxConfigQuiet);
      expect(idxMigrate).toBeGreaterThan(idxUpPostgres);
      expect(idxUpApp).toBeGreaterThan(idxMigrate);

      // Stripped environment Compose config matrix
      const tmpR10 = fs.mkdtempSync(path.join(os.tmpdir(), 'lawoffice-r10-'));
      try {
        const envFile = path.join(tmpR10, 'prod.env');
        const secretsDir = path.join(tmpR10, 'secrets');
        fs.copyFileSync(path.join(REPO_ROOT, 'ops/env/prod.env.example'), envFile);
        fs.mkdirSync(secretsDir, { recursive: true });
        const r10SecretCanary = 'CANARY_R10_SECRET_VALUE_DO_NOT_LEAK';
        fs.writeFileSync(path.join(secretsDir, 'better_auth_secret.txt'), r10SecretCanary, 'utf8');

        const envMissingBoth = buildCleanEnvTyped({ envFile, secretsDir });
        expect(validateComposeConfig({ env: envMissingBoth, cwd: REPO_ROOT }).status).not.toBe(0);

        const envOnlyRuntime = buildCleanEnvTyped({
          runtimeImage: 'lawoffice-os/runtime:rel-test',
          envFile,
          secretsDir,
        });
        expect(validateComposeConfig({ env: envOnlyRuntime, cwd: REPO_ROOT }).status).not.toBe(0);

        const envOnlyMigrator = buildCleanEnvTyped({
          migratorImage: 'lawoffice-os/migrator:rel-test',
          envFile,
          secretsDir,
        });
        expect(validateComposeConfig({ env: envOnlyMigrator, cwd: REPO_ROOT }).status).not.toBe(0);

        const envBoth = buildCleanEnvTyped({
          runtimeImage: 'lawoffice-os/runtime:rel-test',
          migratorImage: 'lawoffice-os/migrator:rel-test',
          envFile,
          secretsDir,
        });
        const validRes = validateComposeConfig({ env: envBoth, cwd: REPO_ROOT });
        expect(validRes.status, validRes.stderr).toBe(0);
        expect(validRes.config?.services?.app?.image).toBe('lawoffice-os/runtime:rel-test');
        expect(validRes.config?.services?.worker?.image).toBe('lawoffice-os/runtime:rel-test');
        expect(validRes.stdout).not.toContain(r10SecretCanary);
        expect(validRes.config?.services?.app?.environment?.BETTER_AUTH_SECRET).toBeUndefined();

        // Also verify profile-gated migrate service image with --profile ops
        const opsConfigRes = spawnSync(
          'docker',
          ['compose', '--profile', 'ops', '-f', 'ops/docker-compose.prod.yml', 'config', '--format', 'json'],
          { cwd: REPO_ROOT, env: envBoth, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 }
        );
        expect(opsConfigRes.status, opsConfigRes.stderr).toBe(0);
        const opsConfig = JSON.parse(opsConfigRes.stdout);
        expect(opsConfig?.services?.migrate?.image).toBe('lawoffice-os/migrator:rel-test');
      } finally {
        fs.rmSync(tmpR10, { recursive: true, force: true });
      }
    });
  });

  describe('R11: Post-Squash Clean-Clone Baseline Materialization & Negative Controls', () => {
    it('proves divergent squash vs two-parent merge topology and self-contained baseline materialization with fail-closed negative controls', () => {
      const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lawoffice-r11-'));
      try {
        const cleanGitEnv: NodeJS.ProcessEnv = { ...process.env };
        delete cleanGitEnv.GIT_OBJECT_DIRECTORY;
        delete cleanGitEnv.GIT_ALTERNATE_OBJECT_DIRECTORIES;

        const runGit = (args: string[], cwd: string, allowFailure = false) => {
          const res = spawnSync('git', ['-c', 'core.autocrlf=false', ...args], {
            cwd,
            env: cleanGitEnv,
            encoding: 'utf8',
            maxBuffer: 50 * 1024 * 1024,
          });
          if (!allowFailure && res.status !== 0) {
            throw new Error(`git ${args.join(' ')} failed (${res.status}): ${res.stderr}`);
          }
          return res;
        };

        // Common base commit containing complete BUILD_INPUT_SCOPE + ops/release-baselines/t18-r1-6aa090e + release-baseline.mjs
        const seedRepo = path.join(tmpRoot, 'seed-repo');
        fs.mkdirSync(seedRepo, { recursive: true });
        runGit(['init', '-b', 'main'], seedRepo);
        runGit(['config', 'user.email', 'r11@office.test'], seedRepo);
        runGit(['config', 'user.name', 'R11 Test'], seedRepo);

        for (const item of BUILD_INPUT_SCOPE) {
          const srcPath = path.join(REPO_ROOT, item);
          if (fs.existsSync(srcPath)) {
            const destPath = path.join(seedRepo, item);
            fs.mkdirSync(path.dirname(destPath), { recursive: true });
            fs.cpSync(srcPath, destPath, { recursive: true });
          }
        }
        fs.mkdirSync(path.join(seedRepo, 'ops/release-baselines'), { recursive: true });
        fs.cpSync(
          path.join(REPO_ROOT, 'ops/release-baselines/t18-r1-6aa090e'),
          path.join(seedRepo, 'ops/release-baselines/t18-r1-6aa090e'),
          { recursive: true }
        );
        fs.mkdirSync(path.join(seedRepo, 'ops/scripts'), { recursive: true });
        fs.copyFileSync(
          path.join(REPO_ROOT, 'ops/scripts/release-baseline.mjs'),
          path.join(seedRepo, 'ops/scripts/release-baseline.mjs')
        );

        runGit(['add', '-A'], seedRepo);
        runGit(['commit', '-m', 'base commit with complete build scope and baseline'], seedRepo);
        const baseSha = runGit(['rev-parse', 'HEAD'], seedRepo).stdout.trim();

        // Divergent feature/t18-sim branch: featureOnlySha -> featureTipSha
        runGit(['checkout', '-b', 'feature/t18-sim', baseSha], seedRepo);
        fs.writeFileSync(path.join(seedRepo, 'README.r11-feature.txt'), 'feature step 1\n', 'utf8');
        runGit(['add', 'README.r11-feature.txt'], seedRepo);
        runGit(['commit', '-m', 'feature-only intermediate commit'], seedRepo);
        const featureOnlySha = runGit(['rev-parse', 'HEAD'], seedRepo).stdout.trim();

        fs.writeFileSync(path.join(seedRepo, 'README.r11-feature.txt'), 'feature step 2\n', 'utf8');
        runGit(['add', 'README.r11-feature.txt'], seedRepo);
        runGit(['commit', '-m', 'feature tip commit'], seedRepo);
        const featureTipSha = runGit(['rev-parse', 'HEAD'], seedRepo).stdout.trim();

        // Divergent main branch: mainTipSha touching a different file
        runGit(['checkout', 'main'], seedRepo);
        fs.writeFileSync(path.join(seedRepo, 'README.r11-main.txt'), 'main divergent commit\n', 'utf8');
        runGit(['add', 'README.r11-main.txt'], seedRepo);
        runGit(['commit', '-m', 'main divergent commit'], seedRepo);
        const mainTipSha = runGit(['rev-parse', 'HEAD'], seedRepo).stdout.trim();

        // 1. Real two-parent merge (--no-ff) on merge-main
        runGit(['checkout', '-b', 'merge-main', mainTipSha], seedRepo);
        runGit(['merge', '--no-ff', 'feature/t18-sim', '-m', 'merge feature/t18-sim'], seedRepo);
        const mergeHeadSha = runGit(['rev-parse', 'HEAD'], seedRepo).stdout.trim();
        const mergeParentsLine = runGit(['rev-list', '--parents', '-n', '1', mergeHeadSha], seedRepo).stdout.trim();
        const mergeParts = mergeParentsLine.split(/\s+/);
        expect(mergeParts).toEqual([mergeHeadSha, mainTipSha, featureTipSha]);

        const mergeBare = path.join(tmpRoot, 'merge-remote.git');
        runGit(['init', '--bare', '-b', 'main', mergeBare], tmpRoot);
        runGit(['remote', 'add', 'merge-origin', mergeBare], seedRepo);
        runGit(['push', '--no-verify', 'merge-origin', 'merge-main:refs/heads/main'], seedRepo);

        const mergeClone = path.join(tmpRoot, 'merge-clone');
        runGit(['clone', '--single-branch', '--branch', 'main', '--no-local', mergeBare, mergeClone], tmpRoot);
        expect(runGit(['rev-parse', '--verify', `${featureOnlySha}^{commit}`], mergeClone, true).status).toBe(0);
        expect(runGit(['archive', '--format=tar', featureOnlySha], mergeClone, true).status).toBe(0);

        // 2. Real one-parent squash (--squash + commit) on squash-main from exact same base history
        runGit(['checkout', '-b', 'squash-main', mainTipSha], seedRepo);
        runGit(['merge', '--squash', 'feature/t18-sim'], seedRepo);
        runGit(['commit', '-m', 'squash feature/t18-sim'], seedRepo);
        const squashHeadInSeed = runGit(['rev-parse', 'HEAD'], seedRepo).stdout.trim();
        const squashParentsLine = runGit(['rev-list', '--parents', '-n', '1', squashHeadInSeed], seedRepo).stdout.trim();
        const squashParts = squashParentsLine.split(/\s+/);
        expect(squashParts).toEqual([squashHeadInSeed, mainTipSha]);

        const mergeTreeHash = runGit(['rev-parse', `${mergeHeadSha}^{tree}`], seedRepo).stdout.trim();
        const squashTreeHash = runGit(['rev-parse', `${squashHeadInSeed}^{tree}`], seedRepo).stdout.trim();
        expect(squashTreeHash).toBe(mergeTreeHash);

        const squashBare = path.join(tmpRoot, 'squash-remote.git');
        runGit(['init', '--bare', '-b', 'main', squashBare], tmpRoot);
        runGit(['remote', 'add', 'squash-origin', squashBare], seedRepo);
        runGit(['push', '--no-verify', 'squash-origin', 'squash-main:refs/heads/main'], seedRepo);

        const squashClone = path.join(tmpRoot, 'squash-clone');
        runGit(['clone', '--single-branch', '--branch', 'main', '--no-local', squashBare, squashClone], tmpRoot);
        const squashHeadSha = runGit(['rev-parse', 'HEAD'], squashClone).stdout.trim();

        // Prove featureOnlySha AND old historical SHA fail rev-parse & git archive (exit 128) in squashClone
        const oldSha = '6aa090e6234fcf4ac8cb7775e8546c27591418ff';
        for (const missingSha of [featureOnlySha, oldSha]) {
          expect(runGit(['rev-parse', '--verify', `${missingSha}^{commit}`], squashClone, true).status).toBe(128);
          expect(runGit(['archive', '--format=tar', missingSha], squashClone, true).status).toBe(128);
        }

        // Real resolveAndMaterializeBaseline inside the fresh post-squash clone
        const manifestJson = JSON.parse(
          fs.readFileSync(path.join(squashClone, DEFAULT_BASELINE_MANIFEST), 'utf8')
        );
        const materializedDir = path.join(tmpRoot, 'materialized-rel-a');
        const resolved = resolveBaselineTyped({
          repoRoot: squashClone,
          manifestPath: DEFAULT_BASELINE_MANIFEST,
          targetDir: materializedDir,
          candidateSha: squashHeadSha,
        });

        expect(resolved.baselineId).toBe('t18-r1-6aa090e');
        expect(resolved.sourceKind).toBe('self-contained-archive');
        expect(resolved.fileCount).toBe(324);
        expect(resolved.sourceTreeHash).toBe(manifestJson.canonicalTreeHash);
        expect(resolved.sourceTreeHash).not.toBe(resolved.candidateTreeHash);
        const materializedReady = fs.readFileSync(
          path.join(materializedDir, 'src/app/api/health/ready/route.ts'),
          'utf8'
        );
        expect(materializedReady).not.toContain('warnPercent');
        expect(() =>
          assertDistinctReleaseArtifacts(
            {
              gitRevision: resolved.gitRevision,
              sourceTreeHash: resolved.sourceTreeHash,
              versionLabel: resolved.versionLabel,
              imageId: 'sha256:rel-a-test',
            },
            {
              gitRevision: squashHeadSha,
              sourceTreeHash: resolved.candidateTreeHash,
              versionLabel: `rel-b-${squashHeadSha.slice(0, 7)}`,
              imageId: 'sha256:rel-b-test',
            }
          )
        ).not.toThrow();

        // Negative controls:
        // 1. Missing manifest
        expect(() =>
          resolveBaselineTyped({
            repoRoot: squashClone,
            manifestPath: 'ops/release-baselines/does-not-exist/manifest.json',
            targetDir: path.join(tmpRoot, 'neg-missing'),
            candidateSha: squashHeadSha,
          })
        ).toThrow(/MISSING_BASELINE_MANIFEST/);

        // 2. 1-byte in-place tampered source.tar.gz -> BASELINE_ARCHIVE_SHA256_MISMATCH
        const tamperedClone = path.join(tmpRoot, 'tampered-clone');
        fs.cpSync(squashClone, tamperedClone, { recursive: true });
        const archivePath = path.join(
          tamperedClone,
          'ops/release-baselines/t18-r1-6aa090e/source.tar.gz'
        );
        const archiveBytes = fs.readFileSync(archivePath);
        archiveBytes[archiveBytes.length - 1] ^= 0xff;
        fs.writeFileSync(archivePath, archiveBytes);
        expect(() =>
          resolveBaselineTyped({
            repoRoot: tamperedClone,
            manifestPath: DEFAULT_BASELINE_MANIFEST,
            targetDir: path.join(tmpRoot, 'neg-tampered'),
            candidateSha: squashHeadSha,
          })
        ).toThrow(/BASELINE_ARCHIVE_SHA256_MISMATCH/);

        // 3. Identical-to-candidate tree -> IDENTICAL_BASELINE_TREE
        const identicalClone = path.join(tmpRoot, 'identical-clone');
        fs.mkdirSync(identicalClone, { recursive: true });
        for (const item of BUILD_INPUT_SCOPE) {
          const matItem = path.join(materializedDir, item);
          if (fs.existsSync(matItem)) {
            const destItem = path.join(identicalClone, item);
            fs.mkdirSync(path.dirname(destItem), { recursive: true });
            fs.cpSync(matItem, destItem, { recursive: true });
          }
        }
        fs.mkdirSync(path.join(identicalClone, 'ops/release-baselines'), { recursive: true });
        fs.cpSync(
          path.join(squashClone, 'ops/release-baselines/t18-r1-6aa090e'),
          path.join(identicalClone, 'ops/release-baselines/t18-r1-6aa090e'),
          { recursive: true }
        );
        expect(() =>
          resolveBaselineTyped({
            repoRoot: identicalClone,
            manifestPath: DEFAULT_BASELINE_MANIFEST,
            targetDir: path.join(tmpRoot, 'neg-identical'),
            candidateSha: squashHeadSha,
          })
        ).toThrow(/IDENTICAL_BASELINE_TREE/);

        // 4. gitRevision === candidateSha
        expect(() =>
          resolveBaselineTyped({
            repoRoot: squashClone,
            manifestPath: DEFAULT_BASELINE_MANIFEST,
            targetDir: path.join(tmpRoot, 'neg-same-sha'),
            candidateSha: resolved.gitRevision,
          })
        ).toThrow(/IDENTICAL_CANDIDATE_SHA/);
      } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
      }
    }, 60_000);
  });
});