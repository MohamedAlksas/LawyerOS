import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import {
  assertSafeT20Target,
  loadEnvFile,
  PROTECTED_PREVIEW_BOUNDARIES,
  type T20PilotMode,
} from './env-guard';

export const T20_LIFECYCLE_SCHEMA_VERSION = 1;
export const T20_APP_IDENTITY = 'lawoffice-os-next';
const PID_START_TIME_TOLERANCE_MS = 2_500;

export interface T20PilotLifecycleRecord {
  schemaVersion: 1;
  launchId: string;
  startedAtIso: string;
  appIdentity: string;
  mode: T20PilotMode;
  workingDirectory: string;
  host: '127.0.0.1';
  port: number;
  wrapperPid: number;
  wrapperStartTimeIso: string | null;
  listenerPid: number;
  listenerStartTimeIso: string;
  listenerProcessName: string;
  readinessUrl: string;
  databaseContainerName: string | null;
}

export interface ObservedProcessInfo {
  pid: number;
  parentPid: number | null;
  name: string;
  startTimeIso: string | null;
}

export interface ObservedTcpListener {
  localAddress: string;
  localPort: number;
  owningPid: number;
}

export interface SpawnedServerInfo {
  wrapperPid: number;
  wrapperStartTimeIso: string | null;
}

export interface LifecycleAdapter {
  now: () => Date;
  probeTcpListeners: (port: number) => Promise<ObservedTcpListener[]>;
  inspectProcess: (pid: number) => Promise<ObservedProcessInfo | null>;
  spawnServer: (params: {
    workingDirectory: string;
    host: '127.0.0.1';
    port: number;
    env: Record<string, string | undefined>;
  }) => Promise<SpawnedServerInfo>;
  checkHealthReady: (readinessUrl: string) => Promise<{ ok: boolean; status: number; bodyText: string }>;
  terminateProcess: (pid: number, graceful: boolean) => Promise<{ signaled: boolean; error?: string }>;
  stopDatabaseContainer: (containerName: string) => Promise<{ stopped: boolean; error?: string }>;
  readStateFile: (stateFilePath: string) => string | null;
  writeStateFile: (stateFilePath: string, content: string) => void;
  removeStateFile: (stateFilePath: string) => void;
  sleep: (ms: number) => Promise<void>;
}

export class T20LifecycleError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`[T20-LIFECYCLE:${code}] ${message}`);
    this.name = 'T20LifecycleError';
    this.code = code;
  }
}

function normalizePath(raw: string): string {
  return path.resolve(raw).replace(/\\/g, '/').toLowerCase();
}

function assertNotProtectedTarget(port: number, workingDirectory: string, dbContainerName: string | null): void {
  if ((PROTECTED_PREVIEW_BOUNDARIES.appPorts as readonly number[]).includes(port)) {
    throw new T20LifecycleError(
      'PROTECTED_TARGET_REFUSED',
      `Refusing protected owner preview app port ${port}.`
    );
  }
  if ((PROTECTED_PREVIEW_BOUNDARIES.dbPorts as readonly number[]).includes(port)) {
    throw new T20LifecycleError(
      'PROTECTED_TARGET_REFUSED',
      `Refusing protected owner preview database port ${port}.`
    );
  }
  const normDir = normalizePath(workingDirectory);
  for (const forbidden of PROTECTED_PREVIEW_BOUNDARIES.pathSubstrings) {
    if (normDir.includes(forbidden.toLowerCase())) {
      throw new T20LifecycleError(
        'PROTECTED_TARGET_REFUSED',
        `Refusing protected owner preview directory (${forbidden}).`
      );
    }
  }
  if (dbContainerName) {
    const lower = dbContainerName.toLowerCase();
    for (const forbidden of PROTECTED_PREVIEW_BOUNDARIES.containerSubstrings) {
      if (lower.includes(forbidden.toLowerCase())) {
        throw new T20LifecycleError(
          'PROTECTED_TARGET_REFUSED',
          `Refusing protected owner preview database container "${dbContainerName}".`
        );
      }
    }
  }
}

function isNodeProcessName(name: string): boolean {
  const lower = name.trim().toLowerCase();
  return lower === 'node.exe' || lower === 'node' || lower === 'nodejs';
}

function parseStartTimeMs(iso: string | null | undefined): number | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function startTimesMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const msA = parseStartTimeMs(a);
  const msB = parseStartTimeMs(b);
  if (msA === null || msB === null) return false;
  return Math.abs(msA - msB) <= PID_START_TIME_TOLERANCE_MS;
}

function isLoopbackAddress(addr: string): boolean {
  const clean = addr.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return clean === '127.0.0.1' || clean === '::1';
}

async function isDescendantOf(
  candidatePid: number,
  ancestorPid: number,
  adapter: LifecycleAdapter,
  maxDepth = 8
): Promise<boolean> {
  if (candidatePid === ancestorPid) return true;
  let currentPid: number | null = candidatePid;
  const visited = new Set<number>();
  for (let depth = 0; depth < maxDepth && currentPid !== null; depth++) {
    if (visited.has(currentPid)) return false;
    visited.add(currentPid);
    const info = await adapter.inspectProcess(currentPid);
    if (!info) return false;
    if (info.parentPid === ancestorPid) return true;
    currentPid = info.parentPid;
  }
  return false;
}

export function parseLifecycleRecord(rawJson: string): T20PilotLifecycleRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new T20LifecycleError('MALFORMED_STATE_FILE', 'Lifecycle state file is not valid JSON.');
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new T20LifecycleError('MALFORMED_STATE_FILE', 'Lifecycle state file must be a JSON object.');
  }

  const r = parsed as Record<string, unknown>;
  if (r.schemaVersion !== T20_LIFECYCLE_SCHEMA_VERSION) {
    throw new T20LifecycleError(
      'MALFORMED_STATE_FILE',
      `Unsupported lifecycle schemaVersion: ${String(r.schemaVersion)}.`
    );
  }
  if (typeof r.launchId !== 'string' || r.launchId.trim().length < 8) {
    throw new T20LifecycleError('MALFORMED_STATE_FILE', 'Lifecycle record is missing a valid launchId.');
  }
  if (r.appIdentity !== T20_APP_IDENTITY) {
    throw new T20LifecycleError(
      'MALFORMED_STATE_FILE',
      `Unexpected appIdentity "${String(r.appIdentity)}".`
    );
  }
  if (r.mode !== 'PILOT_PERSISTENT' && r.mode !== 'PILOT_DISPOSABLE_VERIFY') {
    throw new T20LifecycleError('MALFORMED_STATE_FILE', `Invalid lifecycle mode "${String(r.mode)}".`);
  }
  if (typeof r.workingDirectory !== 'string' || !r.workingDirectory.trim()) {
    throw new T20LifecycleError('MALFORMED_STATE_FILE', 'Lifecycle record is missing workingDirectory.');
  }
  if (r.host !== '127.0.0.1') {
    throw new T20LifecycleError('MALFORMED_STATE_FILE', `Lifecycle host must be 127.0.0.1 (got "${String(r.host)}").`);
  }
  if (typeof r.port !== 'number' || !Number.isInteger(r.port) || r.port < 1 || r.port > 65535) {
    throw new T20LifecycleError('MALFORMED_STATE_FILE', `Invalid lifecycle port: ${String(r.port)}.`);
  }
  if (typeof r.wrapperPid !== 'number' || !Number.isInteger(r.wrapperPid) || r.wrapperPid <= 0) {
    throw new T20LifecycleError('MALFORMED_STATE_FILE', 'Invalid wrapperPid in lifecycle record.');
  }
  if (typeof r.listenerPid !== 'number' || !Number.isInteger(r.listenerPid) || r.listenerPid <= 0) {
    throw new T20LifecycleError('MALFORMED_STATE_FILE', 'Invalid listenerPid in lifecycle record.');
  }
  if (typeof r.listenerStartTimeIso !== 'string' || parseStartTimeMs(r.listenerStartTimeIso) === null) {
    throw new T20LifecycleError('MALFORMED_STATE_FILE', 'Lifecycle record is missing a valid listenerStartTimeIso.');
  }
  if (typeof r.listenerProcessName !== 'string' || !r.listenerProcessName.trim()) {
    throw new T20LifecycleError('MALFORMED_STATE_FILE', 'Lifecycle record is missing listenerProcessName.');
  }
  if (typeof r.readinessUrl !== 'string' || !r.readinessUrl.startsWith('http://127.0.0.1:')) {
    throw new T20LifecycleError('MALFORMED_STATE_FILE', 'Lifecycle record readinessUrl must be loopback HTTP.');
  }
  if (r.databaseContainerName !== null && r.databaseContainerName !== undefined && typeof r.databaseContainerName !== 'string') {
    throw new T20LifecycleError('MALFORMED_STATE_FILE', 'Invalid databaseContainerName in lifecycle record.');
  }

  return {
    schemaVersion: 1,
    launchId: r.launchId,
    startedAtIso: typeof r.startedAtIso === 'string' ? r.startedAtIso : '',
    appIdentity: r.appIdentity,
    mode: r.mode,
    workingDirectory: r.workingDirectory,
    host: '127.0.0.1',
    port: r.port,
    wrapperPid: r.wrapperPid,
    wrapperStartTimeIso: typeof r.wrapperStartTimeIso === 'string' ? r.wrapperStartTimeIso : null,
    listenerPid: r.listenerPid,
    listenerStartTimeIso: r.listenerStartTimeIso,
    listenerProcessName: r.listenerProcessName,
    readinessUrl: r.readinessUrl,
    databaseContainerName: typeof r.databaseContainerName === 'string' ? r.databaseContainerName : null,
  };
}

export interface StartPilotServerOptions {
  mode: T20PilotMode;
  workingDirectory: string;
  port: number;
  stateFilePath: string;
  env: Record<string, string | undefined>;
  databaseContainerName?: string | null;
  readinessTimeoutMs?: number;
  pollIntervalMs?: number;
}

export async function startPilotServer(
  options: StartPilotServerOptions,
  adapter: LifecycleAdapter = createDefaultLifecycleAdapter()
): Promise<T20PilotLifecycleRecord> {
  const {
    mode,
    workingDirectory,
    port,
    stateFilePath,
    env,
    databaseContainerName = null,
    readinessTimeoutMs = 45_000,
    pollIntervalMs = 400,
  } = options;

  assertNotProtectedTarget(port, workingDirectory, databaseContainerName);
  assertSafeT20Target(
    {
      ...env,
      LAWOFFICE_T20_PILOT_MODE: mode,
      BETTER_AUTH_URL: env.BETTER_AUTH_URL ?? `http://127.0.0.1:${port}`,
    },
    { expectedMode: mode, allowDestructive: mode === 'PILOT_DISPOSABLE_VERIFY', repoRoot: workingDirectory }
  );

  // Refuse overwriting an existing state file without explicit reconciliation
  const existingState = adapter.readStateFile(stateFilePath);
  if (existingState !== null) {
    throw new T20LifecycleError(
      'EXISTING_STATE_FILE',
      `State file already exists at ${stateFilePath}. Reconcile or stop the existing instance before starting.`
    );
  }

  // Refuse if port is already occupied by any listener
  const existingListeners = await adapter.probeTcpListeners(port);
  if (existingListeners.length > 0) {
    throw new T20LifecycleError(
      'PORT_ALREADY_OCCUPIED',
      `Port 127.0.0.1:${port} is already occupied (observed PIDs: ${existingListeners.map((l) => l.owningPid).join(', ')}).`
    );
  }

  const readinessUrl = `http://127.0.0.1:${port}/api/health/ready`;
  const launchedAtMs = adapter.now().getTime();
  const spawned = await adapter.spawnServer({
    workingDirectory,
    host: '127.0.0.1',
    port,
    env: {
      ...env,
      PORT: String(port),
      HOST: '127.0.0.1',
      BETTER_AUTH_URL: `http://127.0.0.1:${port}`,
    },
  });

  try {
    const deadline = adapter.now().getTime() + readinessTimeoutMs;
    let ready = false;
    let lastStatus = '';
    while (adapter.now().getTime() < deadline) {
      const check = await adapter.checkHealthReady(readinessUrl);
      if (check.ok && check.status === 200) {
        ready = true;
        break;
      }
      lastStatus = `HTTP ${check.status}`;
      await adapter.sleep(pollIntervalMs);
    }

    if (!ready) {
      throw new T20LifecycleError(
        'READINESS_TIMEOUT',
        `Launched server did not become ready at ${readinessUrl} (${lastStatus || 'no response'}).`
      );
    }

    const listeners = (await adapter.probeTcpListeners(port)).filter((l) =>
      isLoopbackAddress(l.localAddress)
    );
    if (listeners.length === 0) {
      throw new T20LifecycleError(
        'LISTENER_NOT_FOUND',
        `Server responded ready but no loopback listener was observed on port ${port}.`
      );
    }
    const uniquePids = Array.from(new Set(listeners.map((l) => l.owningPid)));
    if (uniquePids.length !== 1) {
      throw new T20LifecycleError(
        'AMBIGUOUS_LISTENER',
        `Expected exactly 1 listener PID on port ${port}, observed ${uniquePids.join(', ')}.`
      );
    }
    const listenerPid = uniquePids[0];
    const listenerInfo = await adapter.inspectProcess(listenerPid);
    if (!listenerInfo) {
      throw new T20LifecycleError(
        'PROCESS_NOT_FOUND',
        `Unable to inspect observed listener PID ${listenerPid}.`
      );
    }
    if (!isNodeProcessName(listenerInfo.name)) {
      throw new T20LifecycleError(
        'UNRELATED_PROCESS',
        `Observed listener PID ${listenerPid} is "${listenerInfo.name}", not a Node.js server.`
      );
    }
    const belongsToLaunch = await isDescendantOf(listenerPid, spawned.wrapperPid, adapter);
    if (!belongsToLaunch) {
      throw new T20LifecycleError(
        'LISTENER_OWNERSHIP_MISMATCH',
        `Observed listener PID ${listenerPid} is not spawned PID ${spawned.wrapperPid} or its verified descendant.`
      );
    }
    if (!listenerInfo.startTimeIso) {
      throw new T20LifecycleError(
        'MISSING_START_TIME',
        `Could not read start time for listener PID ${listenerPid}.`
      );
    }
    const startMs = parseStartTimeMs(listenerInfo.startTimeIso);
    if (startMs === null || startMs < launchedAtMs - 10_000) {
      throw new T20LifecycleError(
        'LISTENER_OWNERSHIP_MISMATCH',
        `Observed listener PID ${listenerPid} started before this launch.`
      );
    }

    const record: T20PilotLifecycleRecord = {
      schemaVersion: 1,
      launchId: crypto.randomUUID(),
      startedAtIso: adapter.now().toISOString(),
      appIdentity: T20_APP_IDENTITY,
      mode,
      workingDirectory: path.resolve(workingDirectory),
      host: '127.0.0.1',
      port,
      wrapperPid: spawned.wrapperPid,
      wrapperStartTimeIso: spawned.wrapperStartTimeIso,
      listenerPid,
      listenerStartTimeIso: listenerInfo.startTimeIso,
      listenerProcessName: listenerInfo.name,
      readinessUrl,
      databaseContainerName,
    };

    // Publish state file ONLY after readiness AND ownership succeed.
    adapter.writeStateFile(stateFilePath, JSON.stringify(record, null, 2));
    return record;
  } catch (err) {
    // Clean up ONLY the spawned wrapper we launched; never publish state.
    await adapter.terminateProcess(spawned.wrapperPid, true).catch(() => undefined);
    throw err;
  }
}

export interface StopPilotServerOptions {
  stateFilePath: string;
  expectedPort?: number;
  expectedWorkingDirectory?: string;
  stopDatabaseContainer?: boolean;
  shutdownTimeoutMs?: number;
  pollIntervalMs?: number;
}

export interface StopPilotServerResult {
  stoppedLaunchId: string;
  stoppedListenerPid: number;
  graceful: boolean;
  databaseContainerStopped: string | null;
}

export async function stopPilotServer(
  options: StopPilotServerOptions,
  adapter: LifecycleAdapter = createDefaultLifecycleAdapter()
): Promise<StopPilotServerResult> {
  const {
    stateFilePath,
    expectedPort,
    expectedWorkingDirectory,
    stopDatabaseContainer = false,
    shutdownTimeoutMs = 15_000,
    pollIntervalMs = 250,
  } = options;

  const raw = adapter.readStateFile(stateFilePath);
  if (raw === null) {
    throw new T20LifecycleError(
      'MISSING_STATE_FILE',
      `No lifecycle state file found at ${stateFilePath}. Refusing to guess or kill by port/name.`
    );
  }

  const record = parseLifecycleRecord(raw);

  // Refuse protected targets before any OS mutation
  assertNotProtectedTarget(record.port, record.workingDirectory, record.databaseContainerName);

  if (expectedPort !== undefined && record.port !== expectedPort) {
    throw new T20LifecycleError(
      'PORT_MISMATCH',
      `State file records port ${record.port}, which does not match expected port ${expectedPort}.`
    );
  }

  if (
    expectedWorkingDirectory !== undefined &&
    normalizePath(record.workingDirectory) !== normalizePath(expectedWorkingDirectory)
  ) {
    throw new T20LifecycleError(
      'WORKING_DIR_MISMATCH',
      `State file workingDirectory "${record.workingDirectory}" does not match expected "${expectedWorkingDirectory}".`
    );
  }

  // Verify live listener matches exact recorded listener PID
  const listeners = (await adapter.probeTcpListeners(record.port)).filter((l) =>
    isLoopbackAddress(l.localAddress)
  );
  if (listeners.length === 0) {
    throw new T20LifecycleError(
      'STALE_STATE_NO_LISTENER',
      `No live listener found on 127.0.0.1:${record.port}. State file is stale; refusing to kill PID ${record.listenerPid}.`
    );
  }
  const uniquePids = Array.from(new Set(listeners.map((l) => l.owningPid)));
  if (uniquePids.length > 1) {
    throw new T20LifecycleError(
      'AMBIGUOUS_LISTENER',
      `Multiple listener PIDs (${uniquePids.join(', ')}) found on 127.0.0.1:${record.port}. Refusing shutdown.`
    );
  }
  if (uniquePids[0] !== record.listenerPid) {
    throw new T20LifecycleError(
      'LISTENER_PID_MISMATCH',
      `Live listener on port ${record.port} is PID ${uniquePids[0]}, not recorded listener PID ${record.listenerPid}.`
    );
  }

  // Re-verify process identity and creation time to guard against PID reuse
  const procInfo = await adapter.inspectProcess(record.listenerPid);
  if (!procInfo) {
    throw new T20LifecycleError(
      'PROCESS_NOT_FOUND',
      `Recorded listener PID ${record.listenerPid} no longer exists.`
    );
  }
  if (!isNodeProcessName(procInfo.name)) {
    throw new T20LifecycleError(
      'UNRELATED_PROCESS',
      `PID ${record.listenerPid} is "${procInfo.name}", not a Node.js process. Refusing shutdown.`
    );
  }
  if (procInfo.name.toLowerCase() !== record.listenerProcessName.toLowerCase()) {
    throw new T20LifecycleError(
      'UNRELATED_PROCESS',
      `PID ${record.listenerPid} process name "${procInfo.name}" differs from recorded "${record.listenerProcessName}".`
    );
  }
  if (!startTimesMatch(procInfo.startTimeIso, record.listenerStartTimeIso)) {
    throw new T20LifecycleError(
      'PID_REUSED',
      `PID ${record.listenerPid} start time (${procInfo.startTimeIso ?? 'unknown'}) does not match recorded (${record.listenerStartTimeIso}). Refusing shutdown.`
    );
  }

  // Request graceful shutdown of ONLY the verified listener PID
  const term = await adapter.terminateProcess(record.listenerPid, true);
  if (!term.signaled) {
    throw new T20LifecycleError(
      'SHUTDOWN_SIGNAL_FAILED',
      `Failed to send shutdown signal to verified listener PID ${record.listenerPid}: ${term.error ?? 'unknown error'}`
    );
  }

  const deadline = adapter.now().getTime() + shutdownTimeoutMs;
  let closed = false;
  while (adapter.now().getTime() < deadline) {
    const remaining = (await adapter.probeTcpListeners(record.port)).filter((l) =>
      isLoopbackAddress(l.localAddress)
    );
    if (remaining.length === 0) {
      closed = true;
      break;
    }
    await adapter.sleep(pollIntervalMs);
  }

  if (!closed) {
    // Do NOT stop DB container when app shutdown failed!
    throw new T20LifecycleError(
      'SHUTDOWN_TIMEOUT',
      `Verified listener PID ${record.listenerPid} did not close port ${record.port} within ${shutdownTimeoutMs}ms.`
    );
  }

  adapter.removeStateFile(stateFilePath);

  let stoppedContainer: string | null = null;
  if (stopDatabaseContainer && record.databaseContainerName) {
    assertNotProtectedTarget(record.port, record.workingDirectory, record.databaseContainerName);
    const dbRes = await adapter.stopDatabaseContainer(record.databaseContainerName);
    if (!dbRes.stopped) {
      throw new T20LifecycleError(
        'DB_STOP_FAILED',
        `Application stopped cleanly, but stopping container "${record.databaseContainerName}" failed: ${dbRes.error ?? 'unknown error'}`
      );
    }
    stoppedContainer = record.databaseContainerName;
  }

  return {
    stoppedLaunchId: record.launchId,
    stoppedListenerPid: record.listenerPid,
    graceful: true,
    databaseContainerStopped: stoppedContainer,
  };
}

export async function restartPilotServer(
  startOptions: StartPilotServerOptions,
  adapter: LifecycleAdapter = createDefaultLifecycleAdapter()
): Promise<{ stopped: StopPilotServerResult; started: T20PilotLifecycleRecord }> {
  const stopped = await stopPilotServer(
    {
      stateFilePath: startOptions.stateFilePath,
      expectedPort: startOptions.port,
      expectedWorkingDirectory: startOptions.workingDirectory,
      stopDatabaseContainer: false,
    },
    adapter
  );
  const started = await startPilotServer(startOptions, adapter);
  return { stopped, started };
}

function queryWindowsTcpListeners(port: number): ObservedTcpListener[] {
  const ps = `$r = @(Get-NetTCPConnection -State Listen -LocalPort ${port} -ErrorAction SilentlyContinue | Select-Object LocalAddress,LocalPort,OwningProcess); if ($r.Count -gt 0) { $r | ConvertTo-Json -Compress }; exit 0`;
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    windowsHide: true,
    encoding: 'utf8',
  }).trim();
  if (!out) return [];
  const parsed = JSON.parse(out) as
    | { LocalAddress: string; LocalPort: number; OwningProcess: number }
    | Array<{ LocalAddress: string; LocalPort: number; OwningProcess: number }>;
  const list = Array.isArray(parsed) ? parsed : [parsed];
  return list.map((item) => ({
    localAddress: item.LocalAddress,
    localPort: Number(item.LocalPort),
    owningPid: Number(item.OwningProcess),
  }));
}

function queryWindowsProcess(pid: number): ObservedProcessInfo | null {
  const ps = `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction SilentlyContinue; if ($p) { [PSCustomObject]@{ ProcessId=$p.ProcessId; ParentProcessId=$p.ParentProcessId; Name=$p.Name; CreationDate=$p.CreationDate.ToUniversalTime().ToString('o') } | ConvertTo-Json -Compress }; exit 0`;
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    windowsHide: true,
    encoding: 'utf8',
  }).trim();
  if (!out) return null;
  const p = JSON.parse(out) as {
    ProcessId: number;
    ParentProcessId: number | null;
    Name: string;
    CreationDate: string | null;
  };
  return {
    pid: Number(p.ProcessId),
    parentPid: p.ParentProcessId === null ? null : Number(p.ParentProcessId),
    name: p.Name,
    startTimeIso: p.CreationDate,
  };
}

function queryPosixTcpListeners(port: number): ObservedTcpListener[] {
  try {
    const out = execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], {
      encoding: 'utf8',
    }).trim();
    if (!out) return [];
    return out
      .split(/\r?\n/)
      .map((s) => Number.parseInt(s.trim(), 10))
      .filter((n) => Number.isInteger(n) && n > 0)
      .map((pid) => ({ localAddress: '127.0.0.1', localPort: port, owningPid: pid }));
  } catch {
    return [];
  }
}

function queryPosixProcess(pid: number): ObservedProcessInfo | null {
  try {
    const out = execFileSync('ps', ['-p', String(pid), '-o', 'pid=,ppid=,comm=,lstart='], {
      encoding: 'utf8',
    }).trim();
    if (!out) return null;
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(out);
    if (!match) return null;
    const dt = new Date(match[4].trim());
    return {
      pid: Number.parseInt(match[1], 10),
      parentPid: Number.parseInt(match[2], 10),
      name: path.basename(match[3]),
      startTimeIso: Number.isNaN(dt.getTime()) ? null : dt.toISOString(),
    };
  } catch {
    return null;
  }
}

export function createDefaultLifecycleAdapter(): LifecycleAdapter {
  const isWin = process.platform === 'win32';
  return {
    now: () => new Date(),
    probeTcpListeners: async (port) =>
      isWin ? queryWindowsTcpListeners(port) : queryPosixTcpListeners(port),
    inspectProcess: async (pid) =>
      isWin ? queryWindowsProcess(pid) : queryPosixProcess(pid),
    spawnServer: async ({ workingDirectory, host, port, env }) => {
      const nextBin = path.resolve(workingDirectory, 'node_modules/next/dist/bin/next');
      if (!fs.existsSync(nextBin)) {
        throw new T20LifecycleError(
          'NEXT_BIN_MISSING',
          `Next.js CLI binary not found at ${nextBin}. Run npm ci first.`
        );
      }
      const child = spawn(process.execPath, [nextBin, 'start', '-H', host, '-p', String(port)], {
        cwd: workingDirectory,
        env: { ...env, NODE_ENV: 'production' },
        windowsHide: true,
        detached: !isWin,
        stdio: 'ignore',
      });
      if (!child.pid) {
        throw new T20LifecycleError('SPAWN_FAILED', 'Failed to launch Next.js process.');
      }
      child.unref();
      const wrapperInfo = isWin ? queryWindowsProcess(child.pid) : queryPosixProcess(child.pid);
      return {
        wrapperPid: child.pid,
        wrapperStartTimeIso: wrapperInfo?.startTimeIso ?? new Date().toISOString(),
      };
    },
    checkHealthReady: async (readinessUrl) => {
      try {
        const res = await fetch(readinessUrl, { redirect: 'manual' });
        const bodyText = await res.text().catch(() => '');
        return { ok: res.ok, status: res.status, bodyText };
      } catch {
        return { ok: false, status: 0, bodyText: '' };
      }
    },
    terminateProcess: async (pid, graceful) => {
      try {
        if (isWin && graceful) {
          // On Windows, console-less Node HTTP servers ignore WM_CLOSE; stop strictly the single verified PID (never /T wrapper tree).
          process.kill(pid);
        } else {
          process.kill(pid, graceful ? 'SIGTERM' : 'SIGKILL');
        }
        return { signaled: true };
      } catch (err) {
        return { signaled: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    stopDatabaseContainer: async (containerName) => {
      try {
        execFileSync('docker', ['stop', containerName], { windowsHide: true, stdio: 'pipe' });
        return { stopped: true };
      } catch (err) {
        return { stopped: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    readStateFile: (stateFilePath) =>
      fs.existsSync(stateFilePath) ? fs.readFileSync(stateFilePath, 'utf8') : null,
    writeStateFile: (stateFilePath, content) => {
      fs.mkdirSync(path.dirname(stateFilePath), { recursive: true });
      const tmp = `${stateFilePath}.${crypto.randomUUID()}.tmp`;
      fs.writeFileSync(tmp, content, 'utf8');
      fs.renameSync(tmp, stateFilePath);
    },
    removeStateFile: (stateFilePath) => {
      if (fs.existsSync(stateFilePath)) fs.unlinkSync(stateFilePath);
    },
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}

async function runCli() {
  const args = process.argv.slice(2);
  const command = args[0];
  const getArg = (flag: string): string | undefined => {
    const idx = args.indexOf(flag);
    return idx >= 0 ? args[idx + 1] : undefined;
  };

  const envFile = getArg('--env-file');
  const stateFilePath = getArg('--state-file');
  const portRaw = getArg('--port');
  const workingDirectory = getArg('--working-dir') ?? process.cwd();
  const dbContainerName = getArg('--db-container') ?? null;
  const stopDb = args.includes('--stop-db');

  if (!command || !stateFilePath) {
    throw new T20LifecycleError(
      'INVALID_ARGS',
      'Usage: pilot-lifecycle.ts <start|stop|restart|status> --state-file <path> [--env-file <path>] [--port <n>] [--working-dir <path>] [--db-container <name>] [--stop-db]'
    );
  }

  if (envFile) {
    loadEnvFile(envFile, { override: true });
  }

  const adapter = createDefaultLifecycleAdapter();
  const mode: T20PilotMode =
    process.env.LAWOFFICE_T20_PILOT_MODE === 'PILOT_DISPOSABLE_VERIFY'
      ? 'PILOT_DISPOSABLE_VERIFY'
      : 'PILOT_PERSISTENT';
  const port = portRaw ? Number.parseInt(portRaw, 10) : mode === 'PILOT_DISPOSABLE_VERIFY' ? 3210 : 3200;

  if (command === 'start') {
    const record = await startPilotServer(
      { mode, workingDirectory, port, stateFilePath, env: process.env, databaseContainerName: dbContainerName },
      adapter
    );
    console.log(JSON.stringify({ ok: true, action: 'start', record }, null, 2));
    return;
  }

  if (command === 'stop') {
    const result = await stopPilotServer(
      {
        stateFilePath,
        expectedPort: portRaw ? port : undefined,
        expectedWorkingDirectory: getArg('--working-dir'),
        stopDatabaseContainer: stopDb,
      },
      adapter
    );
    console.log(JSON.stringify({ ok: true, action: 'stop', result }, null, 2));
    return;
  }

  if (command === 'restart') {
    const result = await restartPilotServer(
      { mode, workingDirectory, port, stateFilePath, env: process.env, databaseContainerName: dbContainerName },
      adapter
    );
    console.log(JSON.stringify({ ok: true, action: 'restart', result }, null, 2));
    return;
  }

  if (command === 'status') {
    const raw = adapter.readStateFile(stateFilePath);
    if (!raw) {
      console.log(JSON.stringify({ ok: true, action: 'status', state: 'NO_STATE_FILE', stateFilePath }, null, 2));
      return;
    }
    const record = parseLifecycleRecord(raw);
    const listeners = await adapter.probeTcpListeners(record.port);
    const procInfo = await adapter.inspectProcess(record.listenerPid);
    const health = await adapter.checkHealthReady(record.readinessUrl);
    console.log(
      JSON.stringify(
        {
          ok: true,
          action: 'status',
          record,
          liveListeners: listeners,
          liveProcess: procInfo,
          listenerMatches: listeners.length === 1 && listeners[0].owningPid === record.listenerPid,
          startTimeMatches: startTimesMatch(procInfo?.startTimeIso, record.listenerStartTimeIso),
          healthStatus: health.status,
        },
        null,
        2
      )
    );
    return;
  }

  throw new T20LifecycleError('UNKNOWN_COMMAND', `Unknown command "${command}". Expected start|stop|restart|status.`);
}

const isDirectEntry =
  process.argv[1] &&
  path.resolve(process.argv[1]).toLowerCase() === path.resolve(__filename).toLowerCase();

if (isDirectEntry) {
  runCli()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('[T20-LIFECYCLE-ERROR]', err instanceof Error ? err.message : String(err));
      process.exit(1);
    });
}
