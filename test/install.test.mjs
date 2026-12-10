// install.sh / uninstall.sh in throwaway dirs. HOME is a temp dir too, and every run passes --nm-dir,
// so no real browser directory or ~/.ed-chrome is ever read or written.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { ROOT, tmpDir, mode, waitFor, canConnect } from './helpers.mjs';

function sh(script, args, env) {
  const r = spawnSync('bash', [path.join(ROOT, script), ...args], {
    encoding: 'utf8',
    env: Object.assign({}, process.env, { ED_CHROME_HOME: '', GROK_BRIDGE_HOME: '', NODE: '' }, env),
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function sandbox(t) {
  const d = tmpDir(t);
  const home = path.join(d, 'home');
  fs.mkdirSync(home);
  const s = { d, home, prefix: path.join(home, '.ed-chrome'), nm: path.join(d, 'nm'), bin: path.join(d, 'bin'), env: { HOME: home } };
  s.install = (...extra) => sh('install.sh', ['--prefix', s.prefix, '--nm-dir', s.nm, '--node', process.execPath, ...extra], s.env);
  s.uninstall = (...extra) => sh('uninstall.sh', ['--prefix', s.prefix, '--nm-dir', s.nm, ...extra], s.env);
  return s;
}
// A key.pem holding only the test fixture's PUBLIC key: setup.mjs derives the same ID from it.
const FIXTURE = JSON.parse(fs.readFileSync(path.join(ROOT, 'test/fixtures/test-public-key.json'), 'utf8'));
const PUBLIC_PEM = '-----BEGIN PUBLIC KEY-----\n' + FIXTURE.spki.match(/.{1,64}/g).join('\n') + '\n-----END PUBLIC KEY-----\n';
const idOf = (out) => (out.match(/^EXTENSION_ID=([a-p]{32})$/m) || [])[1];
const treeSnapshot = (dir) => fs.readdirSync(dir, { recursive: true }).sort();

test('installs, is idempotent (same ID), and lays out the runtime safely', (t) => {
  const s = sandbox(t);
  const a = s.install('--link', s.bin);
  assert.equal(a.code, 0, a.err);
  const id = idOf(a.out);
  assert.ok(id, a.out);
  const b = s.install();
  assert.equal(b.code, 0, b.err);
  assert.equal(idOf(b.out), id, 're-run keeps the extension ID');

  assert.equal(mode(s.prefix), 0o700);
  assert.equal(mode(path.join(s.prefix, 'key.pem')), 0o600);
  assert.ok(fs.existsSync(path.join(s.prefix, '.ed-bridge-install')));
  assert.match(fs.readFileSync(path.join(s.prefix, '.ed-bridge-install'), 'utf8'), new RegExp('link_dir=' + s.bin));
  const ext = path.join(s.prefix, 'extension');
  assert.equal(mode(ext), 0o755);
  const m = JSON.parse(fs.readFileSync(path.join(ext, 'manifest.json'), 'utf8'));
  assert.ok(m.key);
  assert.equal(m.name, 'Grok Bot Extension');
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, 'extension/manifest.json'), 'utf8')).key, undefined, 'repo manifest untouched');
  const hm = JSON.parse(fs.readFileSync(path.join(s.nm, 'com.ed.chrome_bridge.json'), 'utf8'));
  assert.deepEqual(hm.allowed_origins, ['chrome-extension://' + id + '/']);
  assert.equal(hm.path, path.join(s.prefix, 'host/host.sh'));
  for (const n of ['ed-chrome', 'grok-bridge']) assert.equal(fs.realpathSync(path.join(s.bin, n)), fs.realpathSync(path.join(s.prefix, 'bin/ed-chrome')));

  // The installed CLI works and reports "not connected" (exit 2) with no host running.
  const st = spawnSync(path.join(s.bin, 'grok-bridge'), ['status'], { encoding: 'utf8' });
  assert.equal(st.status, 2, st.stderr);
});

test('the installed host runs from the prefix layout and serves the socket', async (t) => {
  const s = sandbox(t);
  assert.equal(s.install().code, 0);
  const host = spawn(path.join(s.prefix, 'host/host.sh'), ['chrome-extension://x/'], { stdio: ['pipe', 'ignore', 'ignore'] });
  t.after(() => host.kill('SIGKILL'));
  await waitFor(() => canConnect(path.join(s.prefix, 'bridge.sock')), { what: 'installed host socket' });
  host.stdin.end();
  await new Promise((r) => host.on('exit', r));
});

test('refuses dangerous prefixes and leaves them untouched (P0-1, P0-2)', (t) => {
  const s = sandbox(t);
  fs.chmodSync(s.home, 0o755);
  for (const bad of [s.home, '/', '/tmp']) {
    const r = sh('install.sh', ['--prefix', bad, '--nm-dir', s.nm, '--node', process.execPath], s.env);
    assert.notEqual(r.code, 0, bad);
    assert.match(r.err, /home directory|too shallow|not owned/); // macOS: /tmp -> /private/tmp (root-owned)
  }
  assert.equal(mode(s.home), 0o755, 'home not chmodded');

  const foreign = path.join(s.d, 'Downloads');
  fs.mkdirSync(foreign, { mode: 0o755 });
  fs.chmodSync(foreign, 0o755);
  fs.writeFileSync(path.join(foreign, 'taxes.pdf'), 'x');
  const r = sh('install.sh', ['--prefix', foreign, '--nm-dir', s.nm, '--node', process.execPath], s.env);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /not empty/);
  const e = s.install('--extension-dir', foreign);
  assert.notEqual(e.code, 0);
  assert.deepEqual(treeSnapshot(foreign), ['taxes.pdf']);
  assert.equal(mode(foreign), 0o755);
  assert.equal(fs.existsSync(s.prefix), false, 'nothing written when validation fails');
});

test('refuses the repo extension folder and a prefix inside the checkout (P0-5)', (t) => {
  const s = sandbox(t);
  const r = s.install('--extension-dir', path.join(ROOT, 'extension'));
  assert.notEqual(r.code, 0);
  assert.match(r.err, /source checkout|repo's own extension/);
  const p = sh('install.sh', ['--prefix', path.join(ROOT, 'build-prefix'), '--nm-dir', s.nm, '--node', process.execPath], s.env);
  assert.notEqual(p.code, 0);
  assert.equal(fs.existsSync(path.join(ROOT, 'build-prefix')), false);
});

test('refuses to overwrite an unrelated file in the --link dir', (t) => {
  const s = sandbox(t);
  fs.mkdirSync(s.bin);
  fs.writeFileSync(path.join(s.bin, 'ed-chrome'), '#!/bin/sh\necho mine\n');
  const r = s.install('--link', s.bin);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /not a link to this install/);
  assert.equal(fs.readFileSync(path.join(s.bin, 'ed-chrome'), 'utf8'), '#!/bin/sh\necho mine\n');
});

test('a custom --extension-dir: empty dir accepted, mode kept; uninstall removes only listed files', (t) => {
  const s = sandbox(t);
  const ext = path.join(s.d, 'my-ext');
  fs.mkdirSync(ext, { mode: 0o750 });
  fs.chmodSync(ext, 0o750);
  const r = s.install('--extension-dir', ext);
  assert.equal(r.code, 0, r.err);
  assert.equal(mode(ext), 0o750, 'existing dir mode untouched');
  assert.ok(fs.existsSync(path.join(ext, 'background.js')));
  fs.writeFileSync(path.join(ext, 'notes.txt'), 'user file');
  const u = s.uninstall();
  assert.equal(u.code, 0, u.err);
  assert.deepEqual(treeSnapshot(ext), ['notes.txt']);
});

test('upgrades an Ed Bridge 0.1 install in place', (t) => {
  const s = sandbox(t);
  fs.mkdirSync(path.join(s.prefix, 'host'), { recursive: true });
  fs.mkdirSync(path.join(s.prefix, 'extension'));
  fs.writeFileSync(path.join(s.prefix, 'host/host.sh'), '#!/bin/bash\n# Generated by Ed Bridge install.sh. Chrome starts native hosts with a minimal PATH, so node is absolute.\n');
  fs.writeFileSync(path.join(s.prefix, 'cli.mjs'), '// old');
  fs.writeFileSync(path.join(s.prefix, 'extension/manifest.json'), JSON.stringify({ name: 'Ed Bridge', version: '0.1.0', key: FIXTURE.spki }, null, 2));
  fs.writeFileSync(path.join(s.prefix, 'extension/background.js'), '// old');
  const r = s.install();
  assert.equal(r.code, 0, r.err);
  assert.equal(fs.existsSync(path.join(s.prefix, 'cli.mjs')), false, 'old layout file removed');
  assert.ok(fs.existsSync(path.join(s.prefix, 'cli/cli.mjs')));
});

test('uninstall removes only its own host manifest and keeps the key; --purge removes the rest', (t) => {
  const s = sandbox(t);
  assert.equal(s.install('--link', s.bin).code, 0);
  const foreign = path.join(s.d, 'nm2');
  fs.mkdirSync(foreign);
  fs.writeFileSync(path.join(foreign, 'com.ed.chrome_bridge.json'), JSON.stringify({ path: '/someone/else/host/host.sh' }));
  fs.writeFileSync(path.join(s.prefix, 'shots', 'a.png'), 'x');

  const u = sh('uninstall.sh', ['--prefix', s.prefix, '--nm-dir', s.nm, '--nm-dir', foreign], s.env);
  assert.equal(u.code, 0, u.err);
  assert.equal(fs.existsSync(path.join(s.nm, 'com.ed.chrome_bridge.json')), false);
  assert.ok(fs.existsSync(path.join(foreign, 'com.ed.chrome_bridge.json')), 'foreign manifest kept');
  assert.ok(fs.existsSync(path.join(s.prefix, 'key.pem')));
  assert.ok(fs.existsSync(path.join(s.prefix, 'shots', 'a.png')));
  assert.equal(fs.existsSync(path.join(s.prefix, 'extension')), false);
  assert.equal(fs.existsSync(path.join(s.bin, 'ed-chrome')), false, 'link removed via the marker');

  const p = s.uninstall('--purge');
  assert.equal(p.code, 0, p.err);
  assert.equal(fs.existsSync(s.prefix), false);
});

test('uninstall --purge refuses $HOME, shallow paths and dirs without the marker (P0-1)', (t) => {
  const s = sandbox(t);
  fs.writeFileSync(path.join(s.home, 'precious.txt'), 'keep me');
  for (const bad of [s.home, '/', '/tmp']) {
    const r = sh('uninstall.sh', ['--purge', '--prefix', bad, '--nm-dir', s.nm], s.env);
    assert.notEqual(r.code, 0, bad);
  }
  const r = sh('uninstall.sh', ['--purge', '--nm-dir', s.nm], Object.assign({}, s.env, { ED_CHROME_HOME: s.home }));
  assert.notEqual(r.code, 0);
  const other = path.join(s.d, 'project');
  fs.mkdirSync(path.join(other, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(other, 'bin', 'tool'), 'x');
  const o = sh('uninstall.sh', ['--purge', '--prefix', other, '--nm-dir', s.nm], s.env);
  assert.notEqual(o.code, 0);
  assert.match(o.err, /no install marker/);
  assert.ok(fs.existsSync(path.join(other, 'bin', 'tool')));
  assert.equal(fs.readFileSync(path.join(s.home, 'precious.txt'), 'utf8'), 'keep me');
});

test('uninstall stops a host started from this install', async (t) => {
  const s = sandbox(t);
  assert.equal(s.install().code, 0);
  const host = spawn(path.join(s.prefix, 'host/host.sh'), ['chrome-extension://x/'], { stdio: ['pipe', 'ignore', 'ignore'] });
  t.after(() => host.kill('SIGKILL'));
  await waitFor(() => canConnect(path.join(s.prefix, 'bridge.sock')), { what: 'socket' });
  const exited = new Promise((r) => host.on('exit', r));
  const u = s.uninstall();
  assert.equal(u.code, 0, u.err);
  assert.match(u.out, /stopped host pid/);
  await exited;
});


test('an Ed Bridge 0.1 install survives uninstall (non-purge) and reinstall with the same key', (t) => {
  const s = sandbox(t);
  fs.mkdirSync(path.join(s.prefix, 'host'), { recursive: true });
  fs.writeFileSync(path.join(s.prefix, 'host/host.sh'), '#!/bin/bash\n# Generated by Ed Bridge install.sh.\n');
  fs.writeFileSync(path.join(s.prefix, 'key.pem'), PUBLIC_PEM, { mode: 0o600 });
  const u = s.uninstall();
  assert.equal(u.code, 0, u.err);
  const r = s.install();
  assert.equal(r.code, 0, r.err);
  assert.equal(idOf(r.out), FIXTURE.id, 'same extension ID: key kept');
});

test('leftovers of an old 0.1 uninstall (key.pem + shots/) are recognised', (t) => {
  const s = sandbox(t);
  fs.mkdirSync(path.join(s.prefix, 'shots'), { recursive: true });
  fs.writeFileSync(path.join(s.prefix, 'key.pem'), PUBLIC_PEM, { mode: 0o600 });
  const r = s.install();
  assert.equal(r.code, 0, r.err);
  assert.equal(idOf(r.out), FIXTURE.id);
  const p = s.uninstall('--purge');
  assert.equal(p.code, 0, p.err);
  assert.equal(fs.existsSync(s.prefix), false);
});

test("an old clone's extension/ folder (no key) is not mistaken for an install", (t) => {
  const s = sandbox(t);
  const clone = path.join(s.d, 'ed-bridge', 'extension');
  fs.mkdirSync(clone, { recursive: true });
  const m = JSON.stringify({ name: 'Ed Bridge', version: '0.1.0' }, null, 2);
  fs.writeFileSync(path.join(clone, 'manifest.json'), m);
  fs.writeFileSync(path.join(clone, 'background.js'), '// tracked');
  const r = s.install('--extension-dir', clone);
  assert.notEqual(r.code, 0);
  assert.equal(fs.readFileSync(path.join(clone, 'manifest.json'), 'utf8'), m);
});

test('a re-run never overwrites a user file in the link dir remembered by the marker', (t) => {
  const s = sandbox(t);
  assert.equal(s.install('--link', s.bin).code, 0);
  fs.unlinkSync(path.join(s.bin, 'ed-chrome'));
  fs.writeFileSync(path.join(s.bin, 'ed-chrome'), 'mine');
  const r = s.install(); // no --link: link_dir comes from the marker
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /left .*ed-chrome alone/);
  assert.equal(fs.readFileSync(path.join(s.bin, 'ed-chrome'), 'utf8'), 'mine');
  assert.ok(fs.lstatSync(path.join(s.bin, 'grok-bridge')).isSymbolicLink());
});
