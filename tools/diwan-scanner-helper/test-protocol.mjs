// Exercise the compiled Windows helper against disposable loopback replies.
// No physical driver, server login, or existing pairing is used.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const exe = path.resolve(process.env.DIWAN_HELPER_EXE_PATH || 'work/t20-scanner/bin/DiwanScannerHelper.exe');
const future = () => new Date(Date.now() + 90_000).toISOString();

test('native Windows scanner acknowledgements', { timeout: 120_000 }, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'diwan-protocol-'));
  const state = path.join(dir, 'state');
  const pages = path.join(dir, 'pages');
  await fs.mkdir(pages);
  await fs.writeFile(path.join(pages, '1.png'), Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
  let scenario = {};
  let uploaded = 0;
  const jobId = randomUUID();
  const batchId = randomUUID();
  const service = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const reply = (data, code = 200) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: code === 200, data }));
    };
    if (req.url.endsWith('/pair/claim')) {
      return reply({ challengeId: randomUUID(), claimSecret: randomUUID(), confirmationCode: '123456' });
    }
    if (req.url.endsWith('/pair/complete')) {
      return reply({ origin, deviceId: randomUUID(), deviceToken: randomUUID() });
    }
    if (req.url.endsWith('/heartbeat')) return reply({});
    if (req.url.endsWith('/jobs/claim')) {
      return reply({ startMode: scenario.unmarked ? undefined : 'OWNER_REQUEST', jobId, batchId, leaseId: randomUUID(), leaseExpiresAt: future(), source: 'FLATBED', maxPages: 1 });
    }
    if (req.url.endsWith('/pages')) {
      uploaded++;
      return reply({ pageId: randomUUID(), duplicate: false });
    }
    if (!req.url.endsWith('/progress')) return reply({}, 404);
    const { event } = JSON.parse(Buffer.concat(chunks).toString());
    const done = event === 'COMPLETED';
    const data = { jobId, batchId, state: done ? 'READY_FOR_REVIEW' : 'CAPTURING',
      leaseExpiresAt: done ? null : future() };
    if (event !== scenario.event) return reply(data);
    if (scenario.drop) return req.socket.destroy();
    return reply({ ...data, ...scenario.override }, scenario.status);
  });
  t.after(async () => {
    service.close();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  const origin = 'http://127.0.0.1:' + service.address().port;
  async function run(args) {
    const child = spawn(exe, [...args, '--origin', origin, '--state-dir', state, '--allow-loopback-http'],
      { windowsHide: true, timeout: 30_000, stdio: ['ignore', 'pipe', 'ignore'] });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    const [code] = await once(child, 'close');
    const events = output.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line).event);
    return { code, completed: events.includes('JOB_COMPLETED'), started: events.includes('CAPTURE_STARTING') };
  }
  assert.equal((await run(['--mode', 'pair', '--code', 'ABCD-EFGH-JKLM'])).code, 0);
  for (const spec of [
    { name: 'unmarked legacy job never starts', unmarked: true, event: 'CAPTURE_STARTING' },
    { name: 'expired start', event: 'CAPTURE_STARTING', status: 409 },
    { name: 'lost start reply', event: 'CAPTURE_STARTING', drop: true },
    { name: 'wrong start batch', event: 'CAPTURE_STARTING', override: { batchId: randomUUID() } },
    { name: 'expired renewal', event: 'CAPTURE_STARTING', override: { leaseExpiresAt: new Date(0).toISOString() } },
    { name: 'revoked device', event: 'CAPTURE_STARTING', status: 401 },
    { name: 'progress rejected', event: 'PROGRESS', status: 409 },
    { name: 'completion rejected', event: 'COMPLETED', status: 503 },
    { name: 'completion uncertain', event: 'COMPLETED', drop: true },
    { name: 'wrong final job', event: 'COMPLETED', override: { jobId: randomUUID() } },
    { name: 'wrong final state', event: 'COMPLETED', override: { state: 'CAPTURING' } },
    { name: 'confirmed', success: true },
  ]) {
    await t.test(spec.name, async () => {
      scenario = spec;
      uploaded = 0;
      const result = await run(['--mode', 'run', '--once', '--test-synthetic-dir', pages]);
      const started = spec.event !== 'CAPTURE_STARTING';
      assert.equal(uploaded, started ? 1 : 0);
      assert.deepEqual(result, { started, completed: !!spec.success, code: spec.success ? 0 : spec.status === 401 ? 4 : 2 });
    });
  }
});

test('native Windows scanner helper 1.2.0 streaming upload and remainingByteBudget', { timeout: 120_000 }, async (t) => {
  const { createHash } = await import('node:crypto');
  const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'diwan-protocol-110-'));
  const state = path.join(dir, 'state');
  const pages1 = path.join(dir, 'pages1');
  const pages3 = path.join(dir, 'pages3');
  await fs.mkdir(pages1);
  await fs.mkdir(pages3);

  const png1 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const png2 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const jpg3 = Buffer.from(
    '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==', 'base64');

  await fs.writeFile(path.join(pages1, '1.png'), png1);
  await fs.writeFile(path.join(pages3, '1.png'), png1);
  await fs.writeFile(path.join(pages3, '2.png'), png2);
  await fs.writeFile(path.join(pages3, '3.jpg'), jpg3);

  const expectedBySeq = new Map([
    [1, { bytes: png1, sha: sha256(png1), mime: 'image/png' }],
    [2, { bytes: png2, sha: sha256(png2), mime: 'image/png' }],
    [3, { bytes: jpg3, sha: sha256(jpg3), mime: 'image/jpeg' }],
  ]);

  let mode = 'budget';
  let maxPagesReply = 1;
  let remainingByteBudgetReply = 12_345_678;
  let receivedUploads = [];
  let progressEvents = [];
  let completedReplySent = false;
  const jobId = randomUUID();
  const batchId = randomUUID();

  const service = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyBuf = Buffer.concat(chunks);
    const reply = (data, code = 200) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: code >= 200 && code < 300, data }));
    };

    if (req.url.endsWith('/pair/claim')) {
      return reply({ challengeId: randomUUID(), claimSecret: randomUUID(), confirmationCode: '654321' });
    }
    if (req.url.endsWith('/pair/complete')) {
      return reply({ origin, deviceId: randomUUID(), deviceToken: randomUUID() });
    }
    if (req.url.endsWith('/heartbeat')) return reply({});
    if (req.url.endsWith('/jobs/claim')) {
      return reply({
        jobId,
        batchId,
        startMode: 'OWNER_REQUEST',
        leaseId: randomUUID(),
        leaseExpiresAt: future(),
        source: maxPagesReply === 1 ? 'FLATBED' : 'ADF',
        maxPages: maxPagesReply,
        remainingByteBudget: remainingByteBudgetReply,
      });
    }
    if (req.url.endsWith('/pages')) {
      const seq = Number.parseInt(String(req.headers['x-diwan-page-seq'] ?? ''), 10);
      const declaredSha = String(req.headers['x-diwan-page-sha256'] ?? '').toLowerCase();
      const contentType = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
      const actualSha = sha256(bodyBuf);
      receivedUploads.push({ seq, declaredSha, actualSha, contentType, size: bodyBuf.byteLength });
      if (mode === 'upload413' && seq === 2) {
        return reply({ error: 'payload too large' }, 413);
      }
      return reply({ pageId: randomUUID(), duplicate: false });
    }
    if (!req.url.endsWith('/progress')) return reply({}, 404);
    const payload = JSON.parse(bodyBuf.toString());
    progressEvents.push(payload);
    if (mode === 'lostProgress2' && payload.event === 'PROGRESS' && payload.capturedCount === 2) {
      return req.socket.destroy();
    }
    const done = payload.event === 'COMPLETED';
    if (done) completedReplySent = true;
    const data = {
      jobId,
      batchId,
      state: done ? 'READY_FOR_REVIEW' : payload.event === 'FAILED' ? 'INTERRUPTED' : 'CAPTURING',
      leaseExpiresAt: done || payload.event === 'FAILED' ? null : future(),
    };
    return reply(data);
  });

  t.after(async () => {
    service.close();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  const origin = 'http://127.0.0.1:' + service.address().port;

  async function run(args) {
    const child = spawn(exe, [...args, '--origin', origin, '--state-dir', state, '--allow-loopback-http'],
      { windowsHide: true, timeout: 30_000, stdio: ['ignore', 'pipe', 'ignore'] });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    const [code] = await once(child, 'close');
    const parsed = output.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
    return { code, events: parsed };
  }

  assert.equal((await run(['--mode', 'pair', '--code', 'ABCD-EFGH-JKLM'])).code, 0);

  await t.test('remainingByteBudget accepted and completes normally', async () => {
    mode = 'budget';
    maxPagesReply = 1;
    remainingByteBudgetReply = 4_194_304;
    receivedUploads = [];
    progressEvents = [];
    completedReplySent = false;

    const result = await run(['--mode', 'run', '--once', '--test-synthetic-dir', pages1]);
    assert.equal(result.code, 0);
    assert.equal(completedReplySent, true);
    assert.ok(result.events.some(e => e.event === 'JOB_COMPLETED'));
    assert.equal(receivedUploads.length, 1);
    assert.equal(receivedUploads[0].actualSha, expectedBySeq.get(1).sha);
  });

  await t.test('streaming multi-page upload verifies order, uniqueness, SHA-256, and READY_FOR_REVIEW ordering', async () => {
    mode = 'stream3';
    maxPagesReply = 3;
    remainingByteBudgetReply = 25_600_000;
    receivedUploads = [];
    progressEvents = [];
    completedReplySent = false;

    const result = await run(['--mode', 'run', '--once', '--test-synthetic-dir', pages3]);
    assert.equal(result.code, 0);
    assert.equal(completedReplySent, true);
    assert.deepEqual(receivedUploads.map(u => u.seq), [1, 2, 3]);
    assert.equal(new Set(receivedUploads.map(u => u.seq)).size, 3);
    for (const u of receivedUploads) {
      const exp = expectedBySeq.get(u.seq);
      assert.equal(u.declaredSha, exp.sha);
      assert.equal(u.actualSha, exp.sha);
      assert.equal(u.contentType, exp.mime);
      assert.equal(u.size, exp.bytes.byteLength);
    }
    const completedIdx = result.events.findIndex(e => e.event === 'JOB_COMPLETED');
    assert.ok(completedIdx >= 0);
    assert.equal(progressEvents.at(-1).event, 'COMPLETED');
  });

  await t.test('HTTP 413 emits UPLOAD_FAILED OVERSIZED_PAGE, reports FAILED, and exits 2', async () => {
    mode = 'upload413';
    maxPagesReply = 3;
    remainingByteBudgetReply = 25_600_000;
    receivedUploads = [];
    progressEvents = [];
    completedReplySent = false;

    const result = await run(['--mode', 'run', '--once', '--test-synthetic-dir', pages3]);
    assert.equal(result.code, 2);
    assert.equal(completedReplySent, false);
    assert.equal(result.events.some(e => e.event === 'JOB_COMPLETED'), false);
    const failedEv = result.events.find(e => e.event === 'UPLOAD_FAILED');
    assert.ok(failedEv, 'expected UPLOAD_FAILED event');
    assert.equal(failedEv.faultCode, 'OVERSIZED_PAGE');
    assert.equal(failedEv.status, 413);
    assert.equal(failedEv.seq, 2);
    const failedProgress = progressEvents.find(p => p.event === 'FAILED');
    assert.ok(failedProgress, 'expected FAILED progress report');
    assert.equal(failedProgress.faultCode, 'OVERSIZED_PAGE');
    assert.equal(failedProgress.capturedCount, 1);
    assert.deepEqual(receivedUploads.map(u => u.seq), [1, 2]);
  });

  await t.test('lost PROGRESS ack after page 2 stops uploading page 3 and exits 2', async () => {
    mode = 'lostProgress2';
    maxPagesReply = 3;
    remainingByteBudgetReply = 25_600_000;
    receivedUploads = [];
    progressEvents = [];
    completedReplySent = false;

    const result = await run(['--mode', 'run', '--once', '--test-synthetic-dir', pages3]);
    assert.equal(result.code, 2);
    assert.equal(completedReplySent, false);
    assert.equal(result.events.some(e => e.event === 'JOB_COMPLETED'), false);
    assert.deepEqual(receivedUploads.map(u => u.seq), [1, 2]);
    assert.ok(result.events.some(e => e.event === 'PROGRESS_UNCONFIRMED' && e.action === 'PROGRESS'));
  });
});

async function compileCSharpX86(sources, outExe, mainType = null, refs = []) {
  const csc = 'C:\\Windows\\Microsoft.NET\\Framework\\v4.0.30319\\csc.exe';
  const args = ['/nologo', '/platform:x86', '/target:exe', '/optimize+'];
  for (const r of refs) args.push('/r:' + r);
  if (mainType) args.push('/main:' + mainType);
  args.push('/out:' + outExe);
  args.push(...sources);
  const child = spawn(csc, args, { windowsHide: true, timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  let stdout = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const [code] = await once(child, 'close');
  assert.equal(code, 0, `csc.exe failed (${code}): ${stdout} ${stderr}`);
  const { createHash } = await import('node:crypto');
  const bytes = await fs.readFile(outExe);
  return createHash('sha256').update(bytes).digest('hex');
}

function csStringLiteral(value) {
  return '"' + String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

test('R2-03 worker env allowlist excludes secrets and uses temp working directory', { timeout: 60_000 }, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'diwan-env-test-'));
  const state = path.join(dir, 'state');
  const reportPath = path.join(dir, 'env-report.json');
  const mockCs = path.join(dir, 'MockEnvWorker.cs');
  const mockExe = path.join(dir, 'MockEnvWorker.exe');
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  await fs.writeFile(mockCs, `
using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.Text;

class MockEnvWorker {
  static string JsonStr(string s) {
    return "\\"" + s.Replace("\\\\", "\\\\\\\\").Replace("\\"", "\\\\\\"") + "\\"";
  }
  static int Main(string[] args) {
    List<string> keys = new List<string>();
    foreach (DictionaryEntry e in Environment.GetEnvironmentVariables()) {
      string k = e.Key as string;
      if (!string.IsNullOrEmpty(k)) keys.Add(k);
    }
    keys.Sort(StringComparer.OrdinalIgnoreCase);
    StringBuilder sb = new StringBuilder();
    sb.Append("{\\"cwd\\":").Append(JsonStr(Environment.CurrentDirectory)).Append(",\\"envKeys\\":[");
    for (int i = 0; i < keys.Count; i++) {
      if (i > 0) sb.Append(",");
      sb.Append(JsonStr(keys[i]));
    }
    sb.Append("]}");
    File.WriteAllText(${csStringLiteral(reportPath)}, sb.ToString(), new UTF8Encoding(false));
    Console.WriteLine("{\\"ok\\":true,\\"driverAvailable\\":true,\\"online\\":true}");
    return 0;
  }
}
`, 'utf8');

  const workerSha = await compileCSharpX86([mockCs], mockExe);
  const injectedSecrets = {
    DATABASE_URL: 'fake-db-url-never-leak',
    BETTER_AUTH_SECRET: 'fake-auth-secret-never-leak',
    PARTY_IDENTITY_ENCRYPTION_KEY: 'fake-enc-key-never-leak',
    GH_TOKEN: 'fake-gh-token-never-leak',
    CLOUDFLARE_API_TOKEN: 'fake-cf-token-never-leak',
    DIWAN_DEVICE_TOKEN: 'fake-device-token-never-leak',
  };

  const child = spawn(
    exe,
    ['--mode', 'diagnostics', '--state-dir', state, '--worker-path', mockExe, '--worker-sha256', workerSha],
    {
      windowsHide: true,
      timeout: 30_000,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...injectedSecrets },
    }
  );
  let output = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { output += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const [code] = await once(child, 'close');
  assert.equal(code, 0, `diagnostics exited ${code}: ${output} ${stderr}`);
  const diag = JSON.parse(output.trim().split(/\r?\n/).at(-1));
  assert.equal(diag.event, 'DIAGNOSTICS');
  assert.equal(diag.driverAvailable, true);
  assert.equal(diag.scannerOnline, true);

  const report = JSON.parse(await fs.readFile(reportPath, 'utf8'));
  const observedKeys = new Set(report.envKeys.map((k) => k.toUpperCase()));
  const parentKeysUpper = new Set(Object.keys(process.env).map((k) => k.toUpperCase()));
  for (const requiredKey of ['SYSTEMDRIVE', 'PROGRAMDATA', 'ALLUSERSPROFILE', 'OS', 'COMSPEC']) {
    if (parentKeysUpper.has(requiredKey)) {
      assert.ok(observedKeys.has(requiredKey), `expected allowlisted OS env key ${requiredKey}`);
    }
  }
  for (const secretKey of Object.keys(injectedSecrets)) {
    assert.equal(observedKeys.has(secretKey.toUpperCase()), false, `secret env key leaked: ${secretKey}`);
  }

  const expectedTemp = path.resolve(os.tmpdir()).replace(/[\\/]+$/, '').toLowerCase();
  const actualCwd = path.resolve(report.cwd).replace(/[\\/]+$/, '').toLowerCase();
  assert.equal(actualCwd, expectedTemp, `worker CWD must equal temp dir, got ${report.cwd}`);
  assert.notEqual(actualCwd, path.resolve('.').replace(/[\\/]+$/, '').toLowerCase());
  await assert.rejects(() => fs.access(path.join(os.tmpdir(), '%SystemDrive%')));
});

test('R2-02 hardware probe cache reuse via real helper binary', { timeout: 60_000 }, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'diwan-probe-cache-'));
  const state = path.join(dir, 'state');
  const probeLog = path.join(dir, 'probe.log');
  const mockCs = path.join(dir, 'MockFastProbeWorker.cs');
  const mockExe = path.join(dir, 'MockFastProbeWorker.exe');

  await fs.writeFile(mockCs, `
using System;
using System.IO;
class MockFastProbeWorker {
  static int Main(string[] args) {
    File.AppendAllText(${csStringLiteral(probeLog)}, "probe\\n");
    Console.WriteLine("{\\"ok\\":true,\\"driverAvailable\\":true,\\"online\\":true}");
    return 0;
  }
}
`, 'utf8');
  const workerSha = await compileCSharpX86([mockCs], mockExe);

  const heartbeats = [];
  let claimCount = 0;
  const service = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const bodyText = Buffer.concat(chunks).toString();
    const reply = (data, code = 200) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: code >= 200 && code < 300, data }));
    };
    if (req.url.endsWith('/pair/claim')) {
      return reply({ challengeId: randomUUID(), claimSecret: randomUUID(), confirmationCode: '112233' });
    }
    if (req.url.endsWith('/pair/complete')) {
      return reply({ origin, deviceId: randomUUID(), deviceToken: randomUUID() });
    }
    if (req.url.endsWith('/heartbeat')) {
      heartbeats.push(JSON.parse(bodyText));
      return reply({});
    }
    if (req.url.endsWith('/jobs/claim')) {
      claimCount++;
      res.writeHead(204);
      return res.end();
    }
    return reply({}, 404);
  });

  t.after(async () => {
    service.close();
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  const origin = 'http://127.0.0.1:' + service.address().port;

  async function run(args) {
    const child = spawn(exe, [...args, '--origin', origin, '--state-dir', state, '--allow-loopback-http'],
      { windowsHide: true, timeout: 30_000, stdio: ['ignore', 'pipe', 'ignore'] });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    const [code] = await once(child, 'close');
    const events = output.trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
    return { code, events };
  }

  assert.equal((await run(['--mode', 'pair', '--code', 'ABCD-EFGH-JKLM'])).code, 0);
  const res = await run([
    '--mode', 'run',
    '--worker-path', mockExe,
    '--worker-sha256', workerSha,
    '--max-idle-polls', '6',
    '--poll-interval-ms', '500',
  ]);
  assert.equal(res.code, 0);
  assert.ok(res.events.some((e) => e.event === 'MAX_IDLE_EXIT'));
  assert.equal(claimCount, 6);
  const probeLines = (await fs.readFile(probeLog, 'utf8')).trim().split(/\r?\n/).filter(Boolean);
  assert.equal(probeLines.length, 1);
  assert.equal(heartbeats[0].scannerOnline, true);
  assert.equal(heartbeats[0].driverAvailable, true);
});

test('R2-02 slow probe pre-probe/keepalive, fault invalidation, and 401 revocation', { timeout: 120_000 }, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'diwan-probe-r202-'));
  const helperSrc = path.resolve('tools/diwan-scanner-helper/DiwanScannerHelper.cs');
  const harnessCs = path.join(dir, 'TestProbeHarness.cs');
  const harnessExe = path.join(dir, 'TestProbeHarness.exe');
  const mockCs = path.join(dir, 'MockProbeWorker.cs');
  const mockExe = path.join(dir, 'MockProbeWorker.exe');

  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  await fs.writeFile(mockCs, `
using System;
using System.IO;
using System.Threading;
class MockProbeWorker {
  static long NowMs() {
    return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;
  }
  static int Main(string[] args) {
    string mode = "";
    for (int i = 0; i < args.Length - 1; i++) {
      if (args[i] == "--mode") mode = args[i + 1];
    }
    string logPath = Path.Combine(Path.GetDirectoryName(typeof(MockProbeWorker).Assembly.Location), "probe.log");
    string dir = Path.GetDirectoryName(typeof(MockProbeWorker).Assembly.Location);
    string delayFlag = Path.Combine(dir, "delay-25s.flag");
    string doneFlag = Path.Combine(dir, "slow-probe-finished.flag");
    string faultFile = Path.Combine(dir, "capture-fault.txt");
    if (mode == "probe") {
      File.AppendAllText(logPath, "START " + NowMs() + "\\n");
      if (File.Exists(delayFlag)) {
        Thread.Sleep(25000);
        File.WriteAllText(doneFlag, NowMs().ToString());
      }
      File.AppendAllText(logPath, "END " + NowMs() + "\\n");
      Console.WriteLine("{\\"ok\\":true,\\"driverAvailable\\":true,\\"online\\":true}");
      return 0;
    }
    string fault = File.Exists(faultFile) ? File.ReadAllText(faultFile).Trim() : "DEVICE_OFFLINE";
    Console.WriteLine("{\\"ok\\":false,\\"errorCode\\":\\"" + fault + "\\"}");
    return fault == "MISSING_DRIVER" ? 3 : 2;
  }
}
`, 'utf8');

  await fs.writeFile(harnessCs, `
using System;
using System.Net;
namespace DiwanScannerHelper {
  static class TestProbeHarness {
    [STAThread]
    static int Main(string[] args) {
      ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072;
      Program.HelperConfig cfg = new Program.HelperConfig();
      cfg.AllowLoopbackHttp = true;
      for (int i = 0; i < args.Length; i++) {
        string a = args[i];
        if (i + 1 >= args.Length) return 64;
        string v = args[++i];
        if (a == "--origin") cfg.Origin = v;
        else if (a == "--state-dir") cfg.StateDir = v;
        else if (a == "--worker-path") cfg.WorkerPath = v;
        else if (a == "--worker-sha256") cfg.WorkerSha256 = v;
        else if (a == "--max-idle-polls") cfg.MaxIdlePolls = int.Parse(v);
        else if (a == "--poll-interval-ms") cfg.PollIntervalMs = int.Parse(v);
        else return 64;
      }
      return Program.RunDaemonModeCore(cfg, 120);
    }
  }
}
`, 'utf8');

  const refs = ['System.dll', 'System.Drawing.dll', 'System.Security.dll', 'System.Windows.Forms.dll'];
  await compileCSharpX86([helperSrc, harnessCs], harnessExe, 'DiwanScannerHelper.TestProbeHarness', refs);
  const workerSha = await compileCSharpX86([mockCs], mockExe);

  async function createScenario(name, handlerFactory) {
    const runDir = path.join(dir, name);
    const state = path.join(runDir, 'state');
    const workerCopy = path.join(runDir, 'MockProbeWorker.exe');
    await fs.mkdir(runDir, { recursive: true });
    await fs.copyFile(mockExe, workerCopy);

    const ctx = {
      runDir,
      workerCopy,
      probeLog: path.join(runDir, 'probe.log'),
      delayFlag: path.join(runDir, 'delay-25s.flag'),
      doneFlag: path.join(runDir, 'slow-probe-finished.flag'),
      faultFile: path.join(runDir, 'capture-fault.txt'),
      heartbeats: [],
      jobsServed: 0,
    };

    const handler = handlerFactory(ctx);
    const service = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const bodyText = Buffer.concat(chunks).toString();
      const body = bodyText ? JSON.parse(bodyText) : {};
      const reply = (data, code = 200) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: code >= 200 && code < 300, data }));
      };
      if (req.url.endsWith('/pair/claim')) {
        return reply({ challengeId: randomUUID(), claimSecret: randomUUID(), confirmationCode: '445566' });
      }
      if (req.url.endsWith('/pair/complete')) {
        return reply({ origin, deviceId: randomUUID(), deviceToken: randomUUID() });
      }
      return handler(req, res, body, reply);
    });
    service.listen(0, '127.0.0.1');
    await once(service, 'listening');
    const origin = 'http://127.0.0.1:' + service.address().port;

    try {
      const pairChild = spawn(
        exe,
        ['--mode', 'pair', '--code', 'ABCD-EFGH-JKLM', '--origin', origin, '--state-dir', state, '--allow-loopback-http'],
        { windowsHide: true, timeout: 20_000, stdio: ['ignore', 'ignore', 'ignore'] }
      );
      const [pairCode] = await once(pairChild, 'close');
      assert.equal(pairCode, 0);

      const child = spawn(
        harnessExe,
        [
          '--origin', origin,
          '--state-dir', state,
          '--worker-path', workerCopy,
          '--worker-sha256', workerSha,
          '--max-idle-polls', '4',
          '--poll-interval-ms', '500',
        ],
        { windowsHide: true, timeout: 70_000, stdio: ['ignore', 'pipe', 'pipe'] }
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      const [code] = await once(child, 'close');
      const events = stdout.trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
      const logRaw = await fs.readFile(ctx.probeLog, 'utf8').catch(() => '');
      const probeEvents = logRaw.trim().split(/\r?\n/).filter(Boolean).map((line) => {
        const [kind, ts] = line.split(' ');
        return { kind, at: Number(ts) };
      });
      return { code, events, stderr, ctx, probeEvents };
    } finally {
      service.close();
    }
  }

  const jobReply = (id = randomUUID(), batch = randomUUID()) => ({
    jobId: id,
    batchId: batch,
    startMode: 'OWNER_REQUEST',
    leaseId: randomUUID(),
    leaseExpiresAt: future(),
    source: 'FLATBED',
    maxPages: 1,
  });

  const [slowOk, faultInvalidation, preProbe401, keepAlive401] = await Promise.all([
    // A: DEVICE_OFFLINE triggers a slow 25s re-probe; verify pre-probe HB, 20s keepAlive (<35s TTL), post-probe HB, and cache reuse.
    createScenario('slow-ok', (ctx) => {
      const jobId = randomUUID();
      const batchId = randomUUID();
      return (req, res, body, reply) => {
        if (req.url.endsWith('/heartbeat')) {
          ctx.heartbeats.push({ at: Date.now(), body });
          return reply({});
        }
        if (req.url.endsWith('/jobs/claim')) {
          if (ctx.jobsServed === 0) {
            ctx.jobsServed = 1;
            return Promise.all([
              fs.writeFile(ctx.faultFile, 'DEVICE_OFFLINE'),
              fs.writeFile(ctx.delayFlag, '1'),
            ]).then(() => reply(jobReply(jobId, batchId)));
          }
          res.writeHead(204);
          return res.end();
        }
        if (req.url.endsWith('/progress')) {
          return reply({
            jobId,
            batchId,
            state: body.event === 'FAILED' ? 'INTERRUPTED' : 'CAPTURING',
            leaseExpiresAt: body.event === 'FAILED' ? null : future(),
          });
        }
        return reply({}, 404);
      };
    }),

    // B: DEVICE_OFFLINE and MISSING_DRIVER clear cached flags and force immediate re-probes.
    createScenario('fault-invalidation', (ctx) => {
      let currentJob = null;
      return (req, res, body, reply) => {
        if (req.url.endsWith('/heartbeat')) {
          ctx.heartbeats.push({ at: Date.now(), body });
          return reply({});
        }
        if (req.url.endsWith('/jobs/claim')) {
          if (ctx.jobsServed === 0) {
            ctx.jobsServed = 1;
            currentJob = { jobId: randomUUID(), batchId: randomUUID() };
            return fs.writeFile(ctx.faultFile, 'DEVICE_OFFLINE').then(() => reply(jobReply(currentJob.jobId, currentJob.batchId)));
          }
          if (ctx.jobsServed === 1) {
            ctx.jobsServed = 2;
            currentJob = { jobId: randomUUID(), batchId: randomUUID() };
            return fs.writeFile(ctx.faultFile, 'MISSING_DRIVER').then(() => reply(jobReply(currentJob.jobId, currentJob.batchId)));
          }
          res.writeHead(204);
          return res.end();
        }
        if (req.url.endsWith('/progress')) {
          return reply({
            jobId: currentJob.jobId,
            batchId: currentJob.batchId,
            state: body.event === 'FAILED' ? 'INTERRUPTED' : 'CAPTURING',
            leaseExpiresAt: body.event === 'FAILED' ? null : future(),
          });
        }
        return reply({}, 404);
      };
    }),

    // C1: 401 on pre-probe heartbeat stops immediately with exit 4 without starting probe #2.
    createScenario('pre-probe-401', (ctx) => {
      const jobId = randomUUID();
      const batchId = randomUUID();
      return (req, res, body, reply) => {
        if (req.url.endsWith('/heartbeat')) {
          ctx.heartbeats.push({ at: Date.now(), body });
          if (ctx.heartbeats.length === 2) return reply({ error: 'revoked' }, 401);
          return reply({});
        }
        if (req.url.endsWith('/jobs/claim')) {
          if (ctx.jobsServed === 0) {
            ctx.jobsServed = 1;
            return fs.writeFile(ctx.faultFile, 'DEVICE_OFFLINE').then(() => reply(jobReply(jobId, batchId)));
          }
          res.writeHead(204);
          return res.end();
        }
        if (req.url.endsWith('/progress')) {
          return reply({
            jobId,
            batchId,
            state: body.event === 'FAILED' ? 'INTERRUPTED' : 'CAPTURING',
            leaseExpiresAt: body.event === 'FAILED' ? null : future(),
          });
        }
        return reply({}, 404);
      };
    }),

    // C2: 401 on 20s keepalive heartbeat during slow 25s probe kills worker and exits 4.
    createScenario('keepalive-401', (ctx) => {
      const jobId = randomUUID();
      const batchId = randomUUID();
      return (req, res, body, reply) => {
        if (req.url.endsWith('/heartbeat')) {
          ctx.heartbeats.push({ at: Date.now(), body });
          if (ctx.heartbeats.length === 3) return reply({ error: 'revoked' }, 401);
          return reply({});
        }
        if (req.url.endsWith('/jobs/claim')) {
          if (ctx.jobsServed === 0) {
            ctx.jobsServed = 1;
            return Promise.all([
              fs.writeFile(ctx.faultFile, 'DEVICE_OFFLINE'),
              fs.writeFile(ctx.delayFlag, '1'),
            ]).then(() => reply(jobReply(jobId, batchId)));
          }
          res.writeHead(204);
          return res.end();
        }
        if (req.url.endsWith('/progress')) {
          return reply({
            jobId,
            batchId,
            state: body.event === 'FAILED' ? 'INTERRUPTED' : 'CAPTURING',
            leaseExpiresAt: body.event === 'FAILED' ? null : future(),
          });
        }
        return reply({}, 404);
      };
    }),
  ]);

  // Verify A
  assert.equal(slowOk.code, 0, `slowOk failed: ${slowOk.stderr}`);
  assert.ok(slowOk.events.some((e) => e.event === 'MAX_IDLE_EXIT'));
  const slowStarts = slowOk.probeEvents.filter((e) => e.kind === 'START');
  const slowEnds = slowOk.probeEvents.filter((e) => e.kind === 'END');
  assert.equal(slowStarts.length, 2, 'expected initial probe + 1 re-probe reused across idle polls');
  assert.equal(slowEnds.length, 2);
  assert.ok(slowOk.ctx.heartbeats.length >= 4, `expected initial + pre-probe + keepAlive + post-probe heartbeats, got ${slowOk.ctx.heartbeats.length}`);
  const preHb = slowOk.ctx.heartbeats[1];
  const keepAliveHb = slowOk.ctx.heartbeats[2];
  const postHb = slowOk.ctx.heartbeats[3];
  assert.equal(preHb.body.scannerOnline, false, 'pre-probe heartbeat after DEVICE_OFFLINE should report scannerOnline=false');
  assert.ok(keepAliveHb.at > slowStarts[1].at, 'keepAlive must arrive while probe #2 is running');
  assert.ok(keepAliveHb.at < slowEnds[1].at + 2000, 'keepAlive must arrive during slow probe #2');
  const preToKeepAliveMs = keepAliveHb.at - preHb.at;
  assert.ok(preToKeepAliveMs >= 18_500 && preToKeepAliveMs < 30_000, `unexpected pre-probe->keepAlive gap: ${preToKeepAliveMs}ms`);
  assert.equal(postHb.body.scannerOnline, true, 'post-probe heartbeat should restore scannerOnline=true');

  // Verify B
  assert.equal(faultInvalidation.code, 0, `faultInvalidation failed: ${faultInvalidation.stderr}`);
  assert.equal(faultInvalidation.probeEvents.filter((e) => e.kind === 'START').length, 3);
  assert.equal(faultInvalidation.ctx.heartbeats[1].body.scannerOnline, false);
  assert.equal(faultInvalidation.ctx.heartbeats[1].body.driverAvailable, true);
  assert.equal(faultInvalidation.ctx.heartbeats[3].body.scannerOnline, false);
  assert.equal(faultInvalidation.ctx.heartbeats[3].body.driverAvailable, false);
  assert.equal(faultInvalidation.ctx.heartbeats.at(-1).body.scannerOnline, true);

  // Verify C1
  assert.equal(preProbe401.code, 4, `preProbe401 failed: ${preProbe401.stderr}`);
  assert.ok(preProbe401.events.some((e) => e.event === 'UNAUTHORIZED_STOP'));
  assert.equal(preProbe401.probeEvents.filter((e) => e.kind === 'START').length, 1, '401 on pre-probe must stop before starting probe #2');

  // Verify C2
  assert.equal(keepAlive401.code, 4, `keepAlive401 failed: ${keepAlive401.stderr}`);
  assert.ok(keepAlive401.events.some((e) => e.event === 'UNAUTHORIZED_STOP'));
  await assert.rejects(() => fs.access(keepAlive401.ctx.doneFlag), 'worker must be killed on keepAlive 401 before completing 25s sleep');
});

test('CLI --timeout-sec bounds accept 300 and reject 421 with exit 64 INVALID_ARGS', { timeout: 30_000 }, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'diwan-timeout-bounds-'));
  const state = path.join(dir, 'state');
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  async function runStatus(timeoutSec) {
    const child = spawn(
      exe,
      ['--mode', 'status', '--state-dir', state, '--timeout-sec', String(timeoutSec)],
      { windowsHide: true, timeout: 15_000, stdio: ['ignore', 'pipe', 'ignore'] }
    );
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk; });
    const [code] = await once(child, 'close');
    const events = output.trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
    return { code, events };
  }

  const ok300 = await runStatus(300);
  assert.notEqual(ok300.code, 64, '--timeout-sec 300 must not exit 64');
  assert.equal(ok300.events.some((e) => e.errorCode === 'INVALID_ARGS'), false, '--timeout-sec 300 must not emit INVALID_ARGS');

  const bad421 = await runStatus(421);
  assert.equal(bad421.code, 64, '--timeout-sec 421 must exit 64');
  assert.ok(bad421.events.some((e) => e.event === 'ERROR' && e.errorCode === 'INVALID_ARGS'), '--timeout-sec 421 must emit ERROR INVALID_ARGS');
});
