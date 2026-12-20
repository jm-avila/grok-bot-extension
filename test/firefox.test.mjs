// Firefox: the derived manifest, the add-on build and .xpi, the Firefox native host manifest, and install.sh --firefox.
// Like the other install tests, everything runs with a temp HOME and temp dirs.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { ROOT, tmpDir, sandbox, idOf, treeSnapshot } from './helpers.mjs';
import { firefoxManifest, readChromeManifest, build, zip, crc32, writeXpi, GECKO_ID, MIN_FIREFOX, parseArgs } from '../tools/build-firefox.mjs';
import { firefoxHostManifest, HOST_NAME } from '../tools/setup.mjs';
import { callerOf, VERSION } from '../host/protocol.mjs';

const chrome = readChromeManifest();
const fx = firefoxManifest(chrome);
const FX_ID_LINE = /^FIREFOX_EXTENSION_ID=(.+)$/m;
const FX_DIR_LINE = /^FIREFOX_EXTENSION_DIR=(.+)$/m;

// Reads a ZIP's central directory and inflates every entry (checks sizes and CRCs).
function unzip(buf) {
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  assert.ok(end >= 0, 'end of central directory');
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  const out = {};
  for (let i = 0; i < count; i++) {
    assert.equal(buf.readUInt32LE(p), 0x02014b50);
    const method = buf.readUInt16LE(p + 10), crc = buf.readUInt32LE(p + 16), csize = buf.readUInt32LE(p + 20), size = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32), local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString('utf8');
    assert.equal(buf.readUInt32LE(local), 0x04034b50);
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + csize);
    const data = method === 8 ? zlib.inflateRawSync(raw) : Buffer.from(raw);
    assert.equal(data.length, size, name + ' size');
    assert.equal(crc32(data), crc, name + ' crc');
    out[name] = data;
    p += 46 + nlen + xlen + clen;
  }
  return out;
}

test('Firefox manifest: MV3 event page, explicit gecko ID, no Chrome-only keys or permissions', () => {
  assert.equal(fx.manifest_version, 3);
  assert.deepEqual(fx.background, { scripts: ['background.js'] }, 'Firefox has no extension service workers');
  assert.equal(fx.key, undefined);
  assert.equal(fx.minimum_chrome_version, undefined);
  assert.equal(fx.browser_specific_settings.gecko.id, GECKO_ID);
  assert.match(GECKO_ID, /^[a-zA-Z0-9._-]*@[a-zA-Z0-9._-]+$/, 'email-style add-on ID');
  assert.ok(Number(MIN_FIREFOX.split('.')[0]) >= 128, 'scripting world: MAIN needs Firefox 128+');
  assert.equal(fx.browser_specific_settings.gecko.strict_min_version, MIN_FIREFOX);
  assert.deepEqual(fx.browser_specific_settings.gecko.data_collection_permissions, { required: ['none'] });
  assert.ok(!fx.permissions.includes('debugger'), 'Firefox has no debugger permission');
  assert.deepEqual(fx.permissions, chrome.permissions.filter((p) => p !== 'debugger'));
  for (const p of ['nativeMessaging', 'scripting', 'tabs', 'storage', 'alarms']) assert.ok(fx.permissions.includes(p), p);
  assert.deepEqual(fx.host_permissions, ['<all_urls>']);
});

test('Firefox manifest: name, version, description, icons and action come from the Chrome manifest', () => {
  for (const k of ['name', 'version', 'description', 'icons', 'action']) assert.deepEqual(fx[k], chrome[k], k);
  assert.equal(fx.version, VERSION);
  for (const f of Object.values(fx.icons)) assert.ok(fs.existsSync(path.join(ROOT, 'extension', f)), f);
  // A later change to the Chrome manifest flows through.
  const next = firefoxManifest(Object.assign({}, chrome, { version: '9.9.9', permissions: [...chrome.permissions, 'debugger', 'cookies'] }));
  assert.equal(next.version, '9.9.9');
  assert.deepEqual(next.permissions.slice(-1), ['cookies']);
  assert.ok(!next.permissions.includes('debugger'));
  const bare = Object.assign({}, chrome);
  delete bare.description;
  assert.equal(firefoxManifest(bare).browser_specific_settings.gecko.id, GECKO_ID, 'the ID never depends on other keys');
});

test('build: same background.js and icons as Chrome, Firefox manifest, other files in the folder kept', (t) => {
  const d = tmpDir(t);
  const out = path.join(d, 'fx');
  fs.mkdirSync(out);
  fs.writeFileSync(path.join(out, 'notes.txt'), 'mine');
  const r = build(out);
  assert.deepEqual(r.files, ['background.js', 'icons/icon128.png', 'icons/icon16.png', 'icons/icon32.png', 'icons/icon48.png', 'manifest.json']);
  for (const f of r.files.filter((x) => x !== 'manifest.json')) {
    assert.ok(fs.readFileSync(path.join(out, f)).equals(fs.readFileSync(path.join(ROOT, 'extension', f))), f);
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(out, 'manifest.json'), 'utf8')), fx);
  assert.equal(fs.readFileSync(path.join(out, 'notes.txt'), 'utf8'), 'mine');
  assert.equal(JSON.parse(fs.readFileSync(path.join(ROOT, 'extension/manifest.json'), 'utf8')).background.service_worker, 'background.js', 'repo manifest untouched');
});

test('xpi: a valid ZIP with manifest.json first, identical to the built folder, reproducible', (t) => {
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  const d = tmpDir(t);
  const r = build(path.join(d, 'fx'));
  const a = writeXpi(r.dir, r.files, path.join(d, 'a.xpi'));
  const b = writeXpi(r.dir, r.files, path.join(d, 'b.xpi'));
  const bytes = fs.readFileSync(a);
  assert.ok(bytes.equals(fs.readFileSync(b)), 'same input, same bytes');
  const entries = unzip(bytes);
  assert.deepEqual(Object.keys(entries), ['manifest.json', ...r.files.filter((f) => f !== 'manifest.json')]);
  for (const f of r.files) assert.ok(entries[f].equals(fs.readFileSync(path.join(r.dir, f))), f);
  assert.deepEqual(unzip(zip([{ name: 'empty', data: Buffer.alloc(0) }])).empty.length, 0);
  const u = spawnSync('unzip', ['-t', a], { encoding: 'utf8' });
  if (!u.error) assert.equal(u.status, 0, u.stdout + u.stderr);
});

test('build-firefox CLI: --out/--xpi, --print-id, --print-manifest; bad args fail', (t) => {
  const d = tmpDir(t);
  const cli = (...a) => spawnSync(process.execPath, [path.join(ROOT, 'tools/build-firefox.mjs'), ...a], { encoding: 'utf8' });
  const r = cli('--out', path.join(d, 'fx'), '--xpi', path.join(d, 'out', 'g.xpi'));
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.deepEqual([j.id, j.version], [GECKO_ID, VERSION]);
  assert.ok(fs.existsSync(path.join(d, 'out', 'g.xpi')));
  assert.equal(cli('--print-id').stdout.trim(), GECKO_ID);
  assert.deepEqual(JSON.parse(cli('--print-manifest').stdout), fx);
  assert.notEqual(cli().status, 0);
  assert.notEqual(cli('--out').status, 0);
  assert.throws(() => parseArgs(['--bogus']), /unknown arg/);
});

test('Firefox host manifest: allowed_extensions with the add-on ID, never allowed_origins', () => {
  const m = firefoxHostManifest(GECKO_ID, '/x/host.sh');
  assert.deepEqual(m, { name: HOST_NAME, description: 'Grok Bot Extension native host', path: '/x/host.sh', type: 'stdio', allowed_extensions: [GECKO_ID] });
  assert.match(m.name, /^\w+(\.\w+)*$/, 'a name Firefox accepts');
});

test('setup.mjs writes Chrome and Firefox host manifests to their own dirs; checks the add-on ID', (t) => {
  const d = tmpDir(t);
  const home = path.join(d, 'home'), ext = path.join(d, 'ext');
  fs.mkdirSync(home); fs.mkdirSync(ext);
  fs.copyFileSync(path.join(ROOT, 'extension/manifest.json'), path.join(ext, 'manifest.json'));
  const run = (...a) => spawnSync(process.execPath, [path.join(ROOT, 'tools/setup.mjs'), '--home', home, '--ext-dir', ext, '--host-path', '/x/host.sh', ...a], { encoding: 'utf8' });
  const r = run('--nm-dir', path.join(d, 'nm'), '--firefox-id', GECKO_ID, '--firefox-nm-dir', path.join(d, 'fx1'), '--firefox-nm-dir', path.join(d, 'fx2'));
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.firefoxId, GECKO_ID);
  assert.equal(j.firefoxNativeHostManifests.length, 2);
  for (const dir of ['fx1', 'fx2']) {
    const m = JSON.parse(fs.readFileSync(path.join(d, dir, HOST_NAME + '.json'), 'utf8'));
    assert.deepEqual([m.allowed_extensions, m.allowed_origins, m.path], [[GECKO_ID], undefined, '/x/host.sh']);
  }
  const c = JSON.parse(fs.readFileSync(path.join(d, 'nm', HOST_NAME + '.json'), 'utf8'));
  assert.deepEqual([c.allowed_origins, c.allowed_extensions], [['chrome-extension://' + j.id + '/'], undefined]);
  assert.notEqual(run('--firefox-nm-dir', path.join(d, 'fx3')).status, 0, '--firefox-nm-dir without --firefox-id');
  assert.notEqual(run('--firefox-id', 'not an id', '--firefox-nm-dir', path.join(d, 'fx3')).status, 0);
  assert.equal(fs.existsSync(path.join(d, 'fx3')), false);
  assert.equal(run('--firefox-id', '{12345678-abcd-ef01-2345-6789abcdef01}').status, 0, 'GUID IDs are valid too');
});

test('the host names its caller: Chrome origin, or the Firefox add-on ID', () => {
  assert.equal(callerOf(['chrome-extension://abc/']), 'chrome-extension://abc/');
  assert.equal(callerOf(['/Users/u/Library/Application Support/Mozilla/NativeMessagingHosts/com.grok.chrome_bridge.json', GECKO_ID]), GECKO_ID);
  assert.equal(callerOf(['chrome-extension://abc/', '--parent-window=0']), 'chrome-extension://abc/');
  assert.equal(callerOf([]), '?');
});

test('install.sh --firefox: add-on folder, Firefox host manifest, marker; re-runs keep it; Chrome setup unchanged', (t) => {
  const s = sandbox(t);
  const fxnm = path.join(s.d, 'fxnm');
  const a = s.install('--firefox-nm-dir', fxnm);
  assert.equal(a.code, 0, a.err);
  const id = idOf(a.out);
  const fxDir = path.join(s.prefix, 'firefox-extension');
  assert.equal(a.out.match(FX_DIR_LINE)[1], fxDir);
  assert.equal(a.out.match(FX_ID_LINE)[1], GECKO_ID);
  assert.match(a.out, /about:debugging/);
  assert.deepEqual(a.out.trim().split('\n').slice(-2).map((l) => l.split('=')[0]), ['EXTENSION_DIR', 'EXTENSION_ID'], 'last two lines unchanged for agents');

  const m = JSON.parse(fs.readFileSync(path.join(fxDir, 'manifest.json'), 'utf8'));
  assert.deepEqual(m, fx, 'no key injected into the Firefox manifest');
  assert.ok(fs.readFileSync(path.join(fxDir, 'background.js')).equals(fs.readFileSync(path.join(ROOT, 'extension/background.js'))));
  assert.match(fs.readFileSync(path.join(fxDir, '.grok-chrome-extension'), 'utf8'), /^manifest\.json$/m);
  const hm = JSON.parse(fs.readFileSync(path.join(fxnm, 'com.grok.chrome_bridge.json'), 'utf8'));
  assert.deepEqual([hm.allowed_extensions, hm.path], [[GECKO_ID], path.join(s.prefix, 'host/host.sh')]);
  const chromeHm = JSON.parse(fs.readFileSync(path.join(s.nm, 'com.grok.chrome_bridge.json'), 'utf8'));
  assert.deepEqual(chromeHm.allowed_origins, ['chrome-extension://' + id + '/']);
  assert.ok(JSON.parse(fs.readFileSync(path.join(s.prefix, 'extension/manifest.json'), 'utf8')).key, 'Chrome copy still gets its key');
  assert.match(fs.readFileSync(path.join(s.prefix, '.grok-chrome-install'), 'utf8'), new RegExp('^firefox_extension_dir=' + fxDir + '$', 'm'));

  // A re-run rewrites what went missing; same Chrome ID.
  fs.rmSync(fxnm, { recursive: true });
  fs.rmSync(fxDir, { recursive: true });
  const b = s.install('--firefox-nm-dir', fxnm);
  assert.equal(b.code, 0, b.err);
  assert.equal(idOf(b.out), id);
  assert.ok(fs.existsSync(path.join(fxnm, 'com.grok.chrome_bridge.json')));
  assert.ok(fs.existsSync(path.join(fxDir, 'manifest.json')));

  // Re-run without any Firefox flag: still set up from the marker, host manifest in Firefox's default folder.
  fs.rmSync(path.join(fxDir, 'background.js'));
  const c = s.install();
  assert.equal(c.code, 0, c.err);
  assert.equal(c.out.match(FX_ID_LINE)[1], GECKO_ID, 'Firefox stays enabled');
  assert.ok(fs.existsSync(path.join(fxDir, 'background.js')), 'add-on rebuilt');
  const def = os.platform() === 'darwin' ? 'Library/Application Support/Mozilla/NativeMessagingHosts' : '.mozilla/native-messaging-hosts';
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.home, def, 'com.grok.chrome_bridge.json'), 'utf8')).allowed_extensions, [GECKO_ID]);
});

test('install.sh: plain installs stay Chrome-only', (t) => {
  const s = sandbox(t);
  const r = s.install();
  assert.equal(r.code, 0, r.err);
  assert.doesNotMatch(r.out, /FIREFOX_/);
  assert.equal(fs.existsSync(path.join(s.prefix, 'firefox-extension')), false);
  assert.match(fs.readFileSync(path.join(s.prefix, '.grok-chrome-install'), 'utf8'), /^firefox_extension_dir=$/m);
  for (const p of ['Library/Application Support/Mozilla', '.mozilla']) assert.equal(fs.existsSync(path.join(s.home, p)), false, p);
});

test("install.sh --firefox without --firefox-nm-dir writes Firefox's own per-user directory", (t) => {
  const s = sandbox(t);
  const r = s.install('--firefox');
  assert.equal(r.code, 0, r.err);
  const dir = os.platform() === 'darwin'
    ? path.join(s.home, 'Library/Application Support/Mozilla/NativeMessagingHosts')
    : path.join(s.home, '.mozilla/native-messaging-hosts');
  const hm = JSON.parse(fs.readFileSync(path.join(dir, 'com.grok.chrome_bridge.json'), 'utf8'));
  assert.deepEqual(hm.allowed_extensions, [GECKO_ID]);
  // uninstall finds it there by default (no --nm-dir).
  const u = spawnSync('bash', [path.join(ROOT, 'uninstall.sh'), '--prefix', s.prefix], { encoding: 'utf8', env: Object.assign({}, process.env, { HOME: s.home, GROK_CHROME_HOME: '' }) });
  assert.equal(u.status, 0, u.stderr);
  assert.equal(fs.existsSync(path.join(dir, 'com.grok.chrome_bridge.json')), false);
});

test('install.sh: custom --firefox-extension-dir; refuses unsafe or clashing folders', (t) => {
  const s = sandbox(t);
  const fxnm = path.join(s.d, 'fxnm');
  const mine = path.join(s.d, 'my-fx');
  fs.mkdirSync(mine, { mode: 0o750 });
  fs.chmodSync(mine, 0o750);
  const r = s.install('--firefox-extension-dir', mine, '--firefox-nm-dir', fxnm);
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out.match(FX_DIR_LINE)[1], mine);
  assert.equal(fs.statSync(mine).mode & 0o777, 0o750, 'existing dir mode untouched');

  const t2 = sandbox(t);
  const foreign = path.join(t2.d, 'Downloads');
  fs.mkdirSync(foreign);
  fs.writeFileSync(path.join(foreign, 'taxes.pdf'), 'x');
  const bad = [
    [['--firefox-extension-dir', foreign], /not empty/],
    [['--firefox-extension-dir', path.join(ROOT, 'extension')], /source checkout|repo's own extension/],
    [['--firefox-extension-dir', path.join(t2.prefix, 'extension')], /must differ from the Chrome extension folder/],
    [['--firefox-extension-dir', t2.prefix], /must differ from --prefix/],
  ];
  for (const [args, re] of bad) {
    const x = t2.install(...args, '--firefox-nm-dir', path.join(t2.d, 'fxnm'));
    assert.notEqual(x.code, 0, args.join(' '));
    assert.match(x.err, re, args.join(' '));
  }
  assert.deepEqual(treeSnapshot(foreign), ['taxes.pdf']);
  assert.equal(fs.existsSync(path.join(t2.d, 'fxnm')), false, 'nothing written when validation fails');
});

test('uninstall.sh removes the Firefox add-on files and only our Firefox host manifest', (t) => {
  const s = sandbox(t);
  const fxnm = path.join(s.d, 'fxnm');
  const mine = path.join(s.d, 'my-fx');
  assert.equal(s.install('--firefox-extension-dir', mine, '--firefox-nm-dir', fxnm).code, 0);
  fs.writeFileSync(path.join(mine, 'notes.txt'), 'user file');
  const foreign = path.join(s.d, 'fxnm2');
  fs.mkdirSync(foreign);
  fs.writeFileSync(path.join(foreign, 'com.grok.chrome_bridge.json'), JSON.stringify({ path: '/someone/else/host/host.sh', allowed_extensions: ['x@y'] }));
  const u = s.uninstall('--nm-dir', fxnm, '--nm-dir', foreign);
  assert.equal(u.code, 0, u.err);
  assert.equal(fs.existsSync(path.join(fxnm, 'com.grok.chrome_bridge.json')), false);
  assert.ok(fs.existsSync(path.join(foreign, 'com.grok.chrome_bridge.json')), 'foreign manifest kept');
  assert.deepEqual(treeSnapshot(mine), ['notes.txt']);
  assert.match(u.out, /about:addons/);
});
