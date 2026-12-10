import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { extensionId, withKey, hostManifest, HOST_NAME } from '../tools/setup.mjs';
import { ROOT, tmpDir, mode } from './helpers.mjs';

// Public key only. There is no private key for it anywhere in the repo.
const FIXTURE = JSON.parse(fs.readFileSync(path.join(ROOT, 'test/fixtures/test-public-key.json'), 'utf8'));

test('extensionId: 32 chars in [a-p], deterministic, matches the fixed vector', () => {
  const der = Buffer.from(FIXTURE.spki, 'base64');
  const id = extensionId(der);
  assert.match(id, /^[a-p]{32}$/);
  assert.equal(id, extensionId(der));
  assert.equal(id, FIXTURE.id);
});

test('withKey puts the key after minimum_chrome_version and replaces an old one', () => {
  const der = Buffer.from(FIXTURE.spki, 'base64');
  const m = withKey({ name: 'x', minimum_chrome_version: '120', key: 'old', version: '1' }, der);
  assert.deepEqual(Object.keys(m), ['name', 'minimum_chrome_version', 'key', 'version']);
  assert.equal(m.key, FIXTURE.spki);
});

test('hostManifest allows only the given extension ID', () => {
  const m = hostManifest(FIXTURE.id, '/x/host.sh');
  assert.equal(m.name, HOST_NAME);
  assert.deepEqual(m.allowed_origins, ['chrome-extension://' + FIXTURE.id + '/']);
});

test('setup.mjs in a tmpdir: same ID twice, key 600, host manifest scoped, tracked manifest untouched', (t) => {
  const d = tmpDir(t);
  const home = path.join(d, 'home'), ext = path.join(d, 'ext'), nm = path.join(d, 'nm');
  fs.mkdirSync(home); fs.mkdirSync(ext);
  const tracked = fs.readFileSync(path.join(ROOT, 'extension/manifest.json'), 'utf8');
  fs.writeFileSync(path.join(ext, 'manifest.json'), tracked);
  const run = () => {
    const r = spawnSync(process.execPath, [path.join(ROOT, 'tools/setup.mjs'), '--home', home, '--ext-dir', ext, '--host-path', '/x/host.sh', '--nm-dir', nm], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const a = run();
  const b = run();
  assert.match(a.id, /^[a-p]{32}$/);
  assert.equal(a.id, b.id);
  assert.equal(a.keyCreated, true);
  assert.equal(b.keyCreated, false);
  assert.equal(mode(path.join(home, 'key.pem')), 0o600); // stat only; the key is never read here
  const hm = JSON.parse(fs.readFileSync(path.join(nm, HOST_NAME + '.json'), 'utf8'));
  assert.deepEqual(hm.allowed_origins, ['chrome-extension://' + a.id + '/']);
  assert.equal(hm.path, '/x/host.sh');
  const copied = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8'));
  assert.equal(extensionId(Buffer.from(copied.key, 'base64')), a.id);
  assert.equal(fs.readFileSync(path.join(home, 'extension-id.txt'), 'utf8').trim(), a.id);
  assert.equal(fs.readFileSync(path.join(ROOT, 'extension/manifest.json'), 'utf8'), tracked);
  assert.equal(JSON.parse(tracked).key, undefined);
});

test('setup.mjs rejects missing or unknown args', () => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'tools/setup.mjs'), '--bogus', 'x'], { encoding: 'utf8' });
  assert.notEqual(r.status, 0);
});
