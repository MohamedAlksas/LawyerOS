import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { verificationImage } from '../../ops/scripts/backup-lib.mjs';

const read = (file) => readFileSync(file, 'utf8');
const ci = read('.github/workflows/ci.yml');
const mirror = read('.github/workflows/mirror-ci-images.yml');
const prepare = read('.github/scripts/prepare-ci-images.sh');
const ecr = 'public.ecr.aws/docker/library/';

for (const [name, files] of Object.entries({
  postgres: ['ops/docker-compose.prod.yml', 'ops/docker-compose.backup.yml', 'ops/scripts/backup-lib.mjs'],
  node: ['Dockerfile', 'tests/integration/t19-backup-restore.test.ts'],
})) {
  test(`${name}: identical immutable versions for publish, pull, verification and production`, () => {
    const pattern = new RegExp(`${name}:[a-zA-Z0-9_.-]+@sha256:[0-9a-f]{64}`, 'g');
    const [pin] = read(files[0]).match(pattern);
    for (const file of files) assert.deepEqual([...new Set(read(file).match(pattern))], [pin]);
    assert.ok(mirror.includes(`mirror '${pin}'`));
    assert.ok(prepare.includes(`pull '${pin}'`));
    const key = `DIWAN_CI_${name.toUpperCase()}_SOURCE`;
    const resolve = (source, actions = 'true') =>
      verificationImage(ecr + pin, { GITHUB_ACTIONS: actions, [key]: source });
    assert.equal(resolve('ghcr', 'false'), ecr + pin);
    assert.equal(resolve(undefined), ecr + pin);
    assert.equal(resolve('ecr'), ecr + pin);
    assert.equal(resolve('ghcr'), 'ghcr.io/mohamedalksas/lawyeros-ci-' + pin);
    assert.equal(resolve('hub'), 'docker.io/library/' + pin);
    assert.throws(() => resolve('untrusted'), /Unknown CI/);
  });
}

test('publishing is manual, owner-only on main, independent of read-only PR jobs', () => {
  assert.match(mirror, /on:\s+workflow_dispatch:\s+permissions: \{\}/);
  assert.ok(mirror.includes("github.ref == 'refs/heads/main' && github.actor == github.repository_owner"));
  assert.doesNotMatch(mirror, /pull_request|checkout@|^  push:/m);
  assert.doesNotMatch(ci, /packages: write|write-all|pull_request_target/);
  assert.equal(ci.match(/packages: read/g)?.length, 6);
  assert.equal(ci.match(/prepare-ci-images\.sh /g)?.length, 6);
  assert.equal(ci.match(/prepare-ci-images\.sh recovery\b/g)?.length, 2);
});
