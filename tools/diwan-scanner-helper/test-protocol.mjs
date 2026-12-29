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
