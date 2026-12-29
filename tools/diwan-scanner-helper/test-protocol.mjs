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

const exe = path.resolve('work/t20-scanner/bin/DiwanScannerHelper.exe');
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
      return reply({ jobId, batchId, leaseId: randomUUID(), leaseExpiresAt: future(), source: 'FLATBED', maxPages: 1 });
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
    return { code, completed: events.includes('JOB_COMPLETED'), started: events.includes('CONSENT_GRANTED') };
  }
  assert.equal((await run(['--mode', 'pair', '--code', 'ABCD-EFGH-JKLM'])).code, 0);
  for (const spec of [
    { name: 'expired consent', event: 'CONSENT_GRANTED', status: 409 },
    { name: 'lost consent reply', event: 'CONSENT_GRANTED', drop: true },
    { name: 'wrong consent batch', event: 'CONSENT_GRANTED', override: { batchId: randomUUID() } },
    { name: 'expired renewal', event: 'CONSENT_GRANTED', override: { leaseExpiresAt: new Date(0).toISOString() } },
    { name: 'revoked device', event: 'CONSENT_GRANTED', status: 401 },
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
      const result = await run(['--mode', 'run', '--once', '--test-consent', 'approve', '--test-synthetic-dir', pages]);
      const started = spec.event !== 'CONSENT_GRANTED';
      assert.equal(uploaded, started ? 1 : 0);
      assert.deepEqual(result, { started, completed: !!spec.success, code: spec.success ? 0 : spec.status === 401 ? 4 : 2 });
    });
  }
});

test('native Windows scanner helper 1.1.0 streaming upload and remainingByteBudget', { timeout: 120_000 }, async (t) => {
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

    const result = await run(['--mode', 'run', '--once', '--test-consent', 'approve', '--test-synthetic-dir', pages1]);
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

    const result = await run(['--mode', 'run', '--once', '--test-consent', 'approve', '--test-synthetic-dir', pages3]);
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

    const result = await run(['--mode', 'run', '--once', '--test-consent', 'approve', '--test-synthetic-dir', pages3]);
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

    const result = await run(['--mode', 'run', '--once', '--test-consent', 'approve', '--test-synthetic-dir', pages3]);
    assert.equal(result.code, 2);
    assert.equal(completedReplySent, false);
    assert.equal(result.events.some(e => e.event === 'JOB_COMPLETED'), false);
    assert.deepEqual(receivedUploads.map(u => u.seq), [1, 2]);
    assert.ok(result.events.some(e => e.event === 'PROGRESS_UNCONFIRMED' && e.action === 'PROGRESS'));
  });
});
