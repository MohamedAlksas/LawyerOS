import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect } from 'vitest';
import {
  createDefaultLifecycleAdapter,
  parseLifecycleRecord,
  restartPilotServer,
  startPilotServer,
  stopPilotServer,
  T20LifecycleError,
  type LifecycleAdapter,
  type ObservedProcessInfo,
  type ObservedTcpListener,
  type T20PilotLifecycleRecord,
} from '../../scripts/pilot/t20/pilot-lifecycle';

const BASE_TIME = new Date('2026-12-27T01:00:00.000Z');
const SAFE_WORKDIR = path.resolve('D:\\Lawyer-T20-R1-Work');
const SAFE_STATE_FILE = path.resolve('D:\\LawOffice-T20-R1-Runtime\\logs\\test-server.json');

const DB_ID = 'a'.repeat(64);
const SAFE_ENV: Record<string, string> = {
  BETTER_AUTH_SECRET: 'synthetic-auth-value-for-isolated-tests-only',
  PARTY_IDENTITY_ENCRYPTION_KEY: 'a'.repeat(64),
  PARTY_IDENTITY_KEY_ID: 'k2026_01',
  LAWOFFICE_T20_PILOT_MODE: 'PILOT_DISPOSABLE_VERIFY',
  LAWOFFICE_T20_EXPECTED_DB: 'lawoffice_t20_r1_test',
  LAWOFFICE_T20_EXPECTED_PORT: '55441',
  LAWOFFICE_T20_EXPECTED_ROLE: 'lawoffice_t20_r1_user',
  DATABASE_URL: 'postgresql://lawoffice_t20_r1_user:synthetic@127.0.0.1:55441/lawoffice_t20_r1_unused_dev',
  TEST_DATABASE_URL: 'postgresql://lawoffice_t20_r1_user:synthetic@127.0.0.1:55441/lawoffice_t20_r1_test',
  BETTER_AUTH_URL: 'http://127.0.0.1:3219',
  LAWOFFICE_T20_APP_URL: 'http://127.0.0.1:3219',
  DOCUMENTS_STORAGE_ROOT: 'D:\\LawOffice-T20-R1-Runtime\\storage\\documents',
};

interface MockState {
  stateContent: string | null;
  listeners: ObservedTcpListener[];
  processes: Map<number, ObservedProcessInfo>;
  terminatedPids: number[];
  stoppedContainers: string[];
  healthOk: boolean;
  stopClosesListener: boolean;
  clockMs: number;
  spawnedWrapperPid: number;
  spawnedListenerPid: number;
}

function makeMockAdapter(overrides: Partial<MockState> = {}): {
  adapter: LifecycleAdapter;
  state: MockState;
} {
  const state: MockState = {
    stateContent: null,
    listeners: [],
    processes: new Map(),
    terminatedPids: [],
    stoppedContainers: [],
    healthOk: true,
    stopClosesListener: true,
    clockMs: BASE_TIME.getTime(),
    spawnedWrapperPid: 40001,
    spawnedListenerPid: 40002,
    ...overrides,
  };

  const adapter: LifecycleAdapter = {
    verifyBuild: () => {},
    inspectDatabaseContainer: async name => ({
      id: DB_ID, name, running: true, bindings: [{ HostIp: '127.0.0.1', HostPort: '55441' }],
    }),
    now: () => new Date(state.clockMs),
    probeTcpListeners: async () => [...state.listeners],
    inspectProcess: async (pid) => state.processes.get(pid) ?? null,
    spawnServer: async ({ port }) => {
      const startedIso = new Date(state.clockMs).toISOString();
      state.processes.set(state.spawnedWrapperPid, {
        pid: state.spawnedWrapperPid,
        parentPid: 1000,
        name: 'node.exe',
        startTimeIso: startedIso,
      });
      state.processes.set(state.spawnedListenerPid, {
        pid: state.spawnedListenerPid,
        parentPid: state.spawnedWrapperPid,
        name: 'node.exe',
        startTimeIso: startedIso,
      });
      state.listeners = [{ localAddress: '127.0.0.1', localPort: port, owningPid: state.spawnedListenerPid }];
      return { wrapperPid: state.spawnedWrapperPid, wrapperStartTimeIso: startedIso };
    },
    checkHealthReady: async () =>
      state.healthOk
        ? { ok: true, status: 200, bodyText: '{"status":"ready"}' }
        : { ok: false, status: 503, bodyText: '{"status":"unavailable"}' },
    terminateProcess: async (pid) => {
      state.terminatedPids.push(pid);
      if (state.stopClosesListener) {
        state.listeners = state.listeners.filter((l) => l.owningPid !== pid);
        state.processes.delete(pid);
      }
      return { signaled: true };
    },
    stopDatabaseContainer: async (name) => {
      state.stoppedContainers.push(name);
      return { stopped: true };
    },
    readStateFile: () => state.stateContent,
    writeStateFile: (_path, content) => {
      state.stateContent = content;
    },
    removeStateFile: () => {
      state.stateContent = null;
    },
    sleep: async (ms) => {
      state.clockMs += ms;
    },
  };

  return { adapter, state };
}

function makeValidRecord(overrides: Partial<T20PilotLifecycleRecord> = {}): T20PilotLifecycleRecord {
  return {
    schemaVersion: 1,
    launchId: 'launch-0000-1111-2222',
    startedAtIso: BASE_TIME.toISOString(),
    appIdentity: 'lawoffice-os-next',
    mode: 'PILOT_DISPOSABLE_VERIFY',
    workingDirectory: SAFE_WORKDIR,
    host: '127.0.0.1',
    port: 3219,
    wrapperPid: 40001,
    wrapperStartTimeIso: BASE_TIME.toISOString(),
    listenerPid: 40002,
    listenerStartTimeIso: BASE_TIME.toISOString(),
    listenerProcessName: 'node.exe',
    readinessUrl: 'http://127.0.0.1:3219/api/health/ready',
    databaseContainerName: 'lawoffice-t20-r1-test-pg',
    databaseContainerId: DB_ID,
    databasePort: 55441,
    ...overrides,
  };
}

async function expectLifecycleError(fn: () => Promise<unknown>, expectedCode: string): Promise<void> {
  try {
    await fn();
    throw new Error(`Expected T20LifecycleError(${expectedCode}), but call succeeded.`);
  } catch (err) {
    expect(err).toBeInstanceOf(T20LifecycleError);
    expect((err as T20LifecycleError).code).toBe(expectedCode);
  }
}

describe('R1-03 — T20 Verified Pilot Lifecycle & Safe Shutdown', () => {
  it('starts, captures separate wrapper vs listener PIDs, stops gracefully, and restarts cleanly', async () => {
    const { adapter, state } = makeMockAdapter();

    const started = await startPilotServer(
      {
        mode: 'PILOT_DISPOSABLE_VERIFY',
        workingDirectory: SAFE_WORKDIR,
        port: 3219,
        stateFilePath: SAFE_STATE_FILE,
        env: SAFE_ENV,
        databaseContainerName: 'lawoffice-t20-r1-test-pg',
      },
      adapter
    );

    expect(started.wrapperPid).toBe(40001);
    expect(started.listenerPid).toBe(40002);
    expect(state.stateContent).not.toBeNull();
    // Ensure zero secrets stored in lifecycle state
    expect(state.stateContent).not.toContain('synthetic');
    expect(state.stateContent).not.toContain('DATABASE_URL');

    const restarted = await restartPilotServer(
      {
        mode: 'PILOT_DISPOSABLE_VERIFY',
        workingDirectory: SAFE_WORKDIR,
        port: 3219,
        stateFilePath: SAFE_STATE_FILE,
        env: SAFE_ENV,
        databaseContainerName: 'lawoffice-t20-r1-test-pg',
      },
      adapter
    );
    expect(restarted.stopped.stoppedListenerPid).toBe(40002);
    expect(restarted.stopped.databaseContainerStopped).toBeNull();
    expect(restarted.started.launchId).not.toBe(started.launchId);

    const stopped = await stopPilotServer(
      {
        stateFilePath: SAFE_STATE_FILE,
        expectedPort: 3219,
        expectedWorkingDirectory: SAFE_WORKDIR,
        stopDatabaseContainer: true,
      },
      adapter
    );
    expect(stopped.graceful).toBe(true);
    expect(stopped.databaseContainerStopped).toBe('lawoffice-t20-r1-test-pg');
    expect(state.terminatedPids).toEqual([40002, 40002]); // NEVER killed wrapper PID 40001!
    expect(state.stoppedContainers).toEqual([DB_ID]);
    expect(state.stateContent).toBeNull();
  });

  it('refuses port already occupied and existing state file without terminating anything', async () => {
    const occupied = makeMockAdapter({
      listeners: [{ localAddress: '127.0.0.1', localPort: 3219, owningPid: 9999 }],
    });
    await expectLifecycleError(
      () =>
        startPilotServer(
          { mode: 'PILOT_DISPOSABLE_VERIFY', workingDirectory: SAFE_WORKDIR, port: 3219, stateFilePath: SAFE_STATE_FILE, env: SAFE_ENV },
          occupied.adapter
        ),
      'PORT_ALREADY_OCCUPIED'
    );
    expect(occupied.state.terminatedPids).toEqual([]);
    expect(occupied.state.stoppedContainers).toEqual([]);

    const existing = makeMockAdapter({ stateContent: JSON.stringify(makeValidRecord()) });
    await expectLifecycleError(
      () =>
        startPilotServer(
          { mode: 'PILOT_DISPOSABLE_VERIFY', workingDirectory: SAFE_WORKDIR, port: 3219, stateFilePath: SAFE_STATE_FILE, env: SAFE_ENV },
          existing.adapter
        ),
      'EXISTING_STATE_FILE'
    );
    expect(existing.state.terminatedPids).toEqual([]);
  });

  it('refuses missing, malformed, stale, PID-reused, wrong-port, wrong-path, ambiguous, unrelated, and protected targets with zero side effects', async () => {
    // 1. Missing state file
    const missing = makeMockAdapter({ stateContent: null });
    await expectLifecycleError(() => stopPilotServer({ stateFilePath: SAFE_STATE_FILE, stopDatabaseContainer: true }, missing.adapter), 'MISSING_STATE_FILE');
    expect(missing.state.terminatedPids).toEqual([]);
    expect(missing.state.stoppedContainers).toEqual([]);

    // 2. Malformed state file
    const malformed = makeMockAdapter({ stateContent: '{not-json' });
    await expectLifecycleError(() => stopPilotServer({ stateFilePath: SAFE_STATE_FILE, stopDatabaseContainer: true }, malformed.adapter), 'MALFORMED_STATE_FILE');
    expect(malformed.state.terminatedPids).toEqual([]);
    expect(malformed.state.stoppedContainers).toEqual([]);

    // 3. Protected owner preview port 3001 & path
    const protPort = makeMockAdapter({
      stateContent: JSON.stringify(makeValidRecord({ port: 3001, readinessUrl: 'http://127.0.0.1:3001/api/health/ready' })),
    });
    await expectLifecycleError(() => stopPilotServer({ stateFilePath: SAFE_STATE_FILE, stopDatabaseContainer: true }, protPort.adapter), 'PROTECTED_TARGET_REFUSED');
    expect(protPort.state.terminatedPids).toEqual([]);
    expect(protPort.state.stoppedContainers).toEqual([]);

    const protPath = makeMockAdapter({
      stateContent: JSON.stringify(makeValidRecord({ workingDirectory: 'D:\\Diwan-Preview-41-1226' })),
    });
    await expectLifecycleError(() => stopPilotServer({ stateFilePath: SAFE_STATE_FILE, stopDatabaseContainer: true }, protPath.adapter), 'PROTECTED_TARGET_REFUSED');
    expect(protPath.state.terminatedPids).toEqual([]);
    expect(protPath.state.stoppedContainers).toEqual([]);

    // 4. Wrong port & wrong working directory
    const wrongPort = makeMockAdapter({ stateContent: JSON.stringify(makeValidRecord()) });
    await expectLifecycleError(() => stopPilotServer({ stateFilePath: SAFE_STATE_FILE, expectedPort: 3299, stopDatabaseContainer: true }, wrongPort.adapter), 'PORT_MISMATCH');
    expect(wrongPort.state.terminatedPids).toEqual([]);
    expect(wrongPort.state.stoppedContainers).toEqual([]);

    const wrongPath = makeMockAdapter({ stateContent: JSON.stringify(makeValidRecord()) });
    await expectLifecycleError(
      () => stopPilotServer({ stateFilePath: SAFE_STATE_FILE, expectedWorkingDirectory: 'D:\\OtherDir', stopDatabaseContainer: true }, wrongPath.adapter),
      'WORKING_DIR_MISMATCH'
    );
    expect(wrongPath.state.terminatedPids).toEqual([]);
    expect(wrongPath.state.stoppedContainers).toEqual([]);

    // 5. Stale metadata (no live listener)
    const stale = makeMockAdapter({ stateContent: JSON.stringify(makeValidRecord()), listeners: [] });
    await expectLifecycleError(() => stopPilotServer({ stateFilePath: SAFE_STATE_FILE, stopDatabaseContainer: true }, stale.adapter), 'STALE_STATE_NO_LISTENER');
    expect(stale.state.terminatedPids).toEqual([]);
    expect(stale.state.stoppedContainers).toEqual([]);

    // 6. Ambiguous listeners
    const ambig = makeMockAdapter({
      stateContent: JSON.stringify(makeValidRecord()),
      listeners: [
        { localAddress: '127.0.0.1', localPort: 3219, owningPid: 40002 },
        { localAddress: '127.0.0.1', localPort: 3219, owningPid: 55555 },
      ],
    });
    await expectLifecycleError(() => stopPilotServer({ stateFilePath: SAFE_STATE_FILE, stopDatabaseContainer: true }, ambig.adapter), 'AMBIGUOUS_LISTENER');
    expect(ambig.state.terminatedPids).toEqual([]);
    expect(ambig.state.stoppedContainers).toEqual([]);

    // 7. Listener PID mismatch
    const pidMismatch = makeMockAdapter({
      stateContent: JSON.stringify(makeValidRecord()),
      listeners: [{ localAddress: '127.0.0.1', localPort: 3219, owningPid: 2208 }],
    });
    await expectLifecycleError(() => stopPilotServer({ stateFilePath: SAFE_STATE_FILE, stopDatabaseContainer: true }, pidMismatch.adapter), 'LISTENER_PID_MISMATCH');
    expect(pidMismatch.state.terminatedPids).toEqual([]);
    expect(pidMismatch.state.stoppedContainers).toEqual([]);

    // 8. PID reuse (creation time shifted)
    const reused = makeMockAdapter({
      stateContent: JSON.stringify(makeValidRecord()),
      listeners: [{ localAddress: '127.0.0.1', localPort: 3219, owningPid: 40002 }],
      processes: new Map([
        [40002, { pid: 40002, parentPid: 999, name: 'node.exe', startTimeIso: new Date(BASE_TIME.getTime() + 60_000).toISOString() }],
      ]),
    });
    await expectLifecycleError(() => stopPilotServer({ stateFilePath: SAFE_STATE_FILE, stopDatabaseContainer: true }, reused.adapter), 'PID_REUSED');
    expect(reused.state.terminatedPids).toEqual([]);
    expect(reused.state.stoppedContainers).toEqual([]);

    // 9. Unrelated process name
    const unrelated = makeMockAdapter({
      stateContent: JSON.stringify(makeValidRecord()),
      listeners: [{ localAddress: '127.0.0.1', localPort: 3219, owningPid: 40002 }],
      processes: new Map([
        [40002, { pid: 40002, parentPid: 999, name: 'notepad.exe', startTimeIso: BASE_TIME.toISOString() }],
      ]),
    });
    await expectLifecycleError(() => stopPilotServer({ stateFilePath: SAFE_STATE_FILE, stopDatabaseContainer: true }, unrelated.adapter), 'UNRELATED_PROCESS');
    expect(unrelated.state.terminatedPids).toEqual([]);
    expect(unrelated.state.stoppedContainers).toEqual([]);
  });

  it('refuses to stop the database container when application shutdown fails or times out', async () => {
    const rec = makeValidRecord();
    const stuck = makeMockAdapter({
      stateContent: JSON.stringify(rec),
      listeners: [{ localAddress: '127.0.0.1', localPort: 3219, owningPid: rec.listenerPid }],
      processes: new Map([
        [rec.wrapperPid, { pid: rec.wrapperPid, parentPid: 1, name: 'node.exe', startTimeIso: rec.wrapperStartTimeIso }],
        [rec.listenerPid, { pid: rec.listenerPid, parentPid: rec.wrapperPid, name: 'node.exe', startTimeIso: rec.listenerStartTimeIso }],
      ]),
      stopClosesListener: false,
    });

    await expectLifecycleError(
      () =>
        stopPilotServer(
          { stateFilePath: SAFE_STATE_FILE, stopDatabaseContainer: true, shutdownTimeoutMs: 500, pollIntervalMs: 100 },
          stuck.adapter
        ),
      'SHUTDOWN_TIMEOUT'
    );
    expect(stuck.state.terminatedPids).toEqual([rec.listenerPid]);
    expect(stuck.state.stoppedContainers).toEqual([]);
    expect(stuck.state.stateContent).not.toBeNull();
  });

  it('validates parseLifecycleRecord strictly', () => {
    expect(() => parseLifecycleRecord('{"schemaVersion":99}')).toThrow(T20LifecycleError);
    expect(() => parseLifecycleRecord(JSON.stringify(makeValidRecord({ appIdentity: 'other-app' })))).toThrow(T20LifecycleError);
    const valid = parseLifecycleRecord(JSON.stringify(makeValidRecord()));
    expect(valid.listenerPid).toBe(40002);
  });

  it('checks live loopback ownership, occupied-port refusal and readiness with the default adapter', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lawoffice-t20-lifecycle-'));
    const stateFile = path.join(tmpDir, 'server-state.json');
    const server = http.createServer((req, res) => {
      if (req.url === '/api/health/ready') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"status":"ready"}');
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      const addr = server.address();
      if (!addr || typeof addr === 'string') throw new Error('Expected TCP address');
      const port = addr.port;
      const baseAdapter = createDefaultLifecycleAdapter();
      const info = await baseAdapter.inspectProcess(process.pid);
      expect(info).not.toBeNull();

      // Verify real probeTcpListeners sees our disposable listener on this ephemeral port
      const listeners = await baseAdapter.probeTcpListeners(port);
      expect(listeners.some((l) => l.owningPid === process.pid)).toBe(true);

      // Verify startPilotServer refuses occupied ephemeral port cleanly
      await expectLifecycleError(
        () =>
          startPilotServer(
            {
              mode: 'PILOT_DISPOSABLE_VERIFY',
              workingDirectory: SAFE_WORKDIR,
              port,
              stateFilePath: stateFile,
              env: { ...SAFE_ENV, BETTER_AUTH_URL: `http://127.0.0.1:${port}`, LAWOFFICE_T20_APP_URL: `http://127.0.0.1:${port}` },
            },
            baseAdapter
          ),
        'PORT_ALREADY_OCCUPIED'
      );

      // Verify real health readiness check hits our disposable loopback server
      const health = await baseAdapter.checkHealthReady(`http://127.0.0.1:${port}/api/health/ready`);
      expect(health.ok).toBe(true);
      expect(health.status).toBe(200);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);
});

const startOptions = {
  mode: 'PILOT_DISPOSABLE_VERIFY' as const, workingDirectory: SAFE_WORKDIR,
  port: 3219, stateFilePath: SAFE_STATE_FILE, env: SAFE_ENV, databaseContainerName: 'lawoffice-t20-r1-test-pg',
};
const stopOptions = { stateFilePath: SAFE_STATE_FILE, stopDatabaseContainer: true };

describe('T20 Round 2 — lifecycle fail-closed cases', () => {
  it.each([1, 2000, 2500])('rejects a replacement process even %i ms later', async delta => {
    const { adapter, state } = makeMockAdapter();
    const rec = await startPilotServer(startOptions, adapter);
    state.processes.get(rec.listenerPid)!.startTimeIso = new Date(BASE_TIME.getTime() + delta).toISOString();
    await expectLifecycleError(() => stopPilotServer(stopOptions, adapter), 'PID_REUSED');
    expect(state.terminatedPids).toEqual([]);
    expect(state.stoppedContainers).toEqual([]);
  });

  it.each(['name', 'id', 'binding', 'ancestor', 'unavailable'])('rejects changed %s before shutdown', async change => {
    const { adapter, state } = makeMockAdapter();
    const rec = await startPilotServer(startOptions, adapter);
    const live = (await adapter.inspectDatabaseContainer(startOptions.databaseContainerName))!;
    if (change === 'name') state.stateContent = JSON.stringify({ ...rec, databaseContainerName: 'other-service' });
    if (change === 'id') live.id = 'b'.repeat(64);
    if (change === 'binding') live.bindings[0].HostPort = '55440';
    if (change === 'ancestor') state.processes.get(rec.listenerPid)!.parentPid = 1;
    adapter.inspectDatabaseContainer = async () => change === 'unavailable' ? null : live;
    await expect(stopPilotServer(stopOptions, adapter)).rejects.toThrow(T20LifecycleError);
    expect(state.terminatedPids).toEqual([]);
    expect(state.stoppedContainers).toEqual([]);
    expect(state.stateContent).not.toBeNull();
  });

  it('rechecks the immutable Docker ID after application exit', async () => {
    const { adapter, state } = makeMockAdapter();
    await startPilotServer(startOptions, adapter);
    const inspect = adapter.inspectDatabaseContainer;
    adapter.inspectDatabaseContainer = async name => state.terminatedPids.length ? null : inspect(name);
    await expectLifecycleError(() => stopPilotServer(stopOptions, adapter), 'DB_IDENTITY_MISMATCH');
    expect(state.stoppedContainers).toEqual([]);
    expect(state.stateContent).not.toBeNull();
  });

  it.each(['missing DB', 'invalid auth', 'wrong container', 'no build', 'wrong port', 'missing mode'])('keeps the old instance on failed restart preflight: %s', async cause => {
    const { adapter, state } = makeMockAdapter();
    await startPilotServer(startOptions, adapter);
    const before = state.stateContent;
    const opts = { ...startOptions, env: { ...SAFE_ENV } };
    if (cause === 'invalid auth') delete opts.env.BETTER_AUTH_SECRET;
    if (cause === 'missing DB') delete opts.env.DATABASE_URL;
    if (cause === 'wrong container') opts.databaseContainerName = 'another-service';
    if (cause === 'no build') adapter.verifyBuild = () => { throw new Error('missing build'); };
    if (cause === 'wrong port') opts.port = 3200;
    if (cause === 'missing mode') delete opts.env.LAWOFFICE_T20_PILOT_MODE;
    await expect(restartPilotServer(opts, adapter)).rejects.toThrow();
    expect(state.terminatedPids).toEqual([]);
    expect(state.stoppedContainers).toEqual([]);
    expect(state.listeners).toHaveLength(1);
    expect(state.stateContent).toBe(before);
  });

  it.each([
    [3200, {}], [3218, {}], [3219, { PORT: '3200' }],
    [3219, { LAWOFFICE_T20_PILOT_MODE: undefined }],
    [3219, { LAWOFFICE_T20_PILOT_MODE: 'PILOT_PERSISTENT' }],
    [3219, { BETTER_AUTH_URL: undefined, LAWOFFICE_T20_APP_URL: undefined }],
    [3219, { LAWOFFICE_T20_APP_URL: 'http://127.0.0.1:3200' }],
  ] as const)('refuses inconsistent port/URL/mode on %i', async (port, overrides) => {
    const { adapter, state } = makeMockAdapter();
    await expect(startPilotServer({ ...startOptions, port, env: { ...SAFE_ENV, ...overrides } }, adapter)).rejects.toThrow();
    expect(state.listeners).toEqual([]);
    expect(state.terminatedPids).toEqual([]);
    expect(state.stateContent).toBeNull();
  });
});
