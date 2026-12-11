import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  encodeFrame, FrameDecoder, LineDecoder, validateRequest, resolveHome, secureDir, rotateLog, MAX_TO_EXTENSION,
} from '../host/protocol.mjs';
import { tmpDir, mode } from './helpers.mjs';

test('a frame split byte by byte decodes once', () => {
  const d = new FrameDecoder();
  const buf = encodeFrame({ id: 1, cmd: 'tabs', s: 'héllo' });
  const got = [];
  for (const b of buf) got.push(...d.push(Buffer.from([b])));
  assert.deepEqual(got, [{ id: 1, cmd: 'tabs', s: 'héllo' }]);
});

test('three frames in one chunk', () => {
  const d = new FrameDecoder();
  const chunk = Buffer.concat([encodeFrame({ a: 1 }), encodeFrame({ a: 2 }), encodeFrame({ a: 3 })]);
  assert.deepEqual(d.push(chunk), [{ a: 1 }, { a: 2 }, { a: 3 }]);
});

test('an oversize frame length is rejected', () => {
  const d = new FrameDecoder({ max: 100 });
  const head = Buffer.alloc(4);
  head.writeUInt32LE(101, 0);
  assert.throws(() => d.push(head), { code: 'EFRAME' });
});

test('a bad JSON frame is skipped and the next one still parses', () => {
  const bad = [];
  const d = new FrameDecoder({ onBadJson: (b) => bad.push(b) });
  const body = Buffer.from('{nope', 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  assert.deepEqual(d.push(Buffer.concat([head, body, encodeFrame({ ok: true })])), [{ ok: true }]);
  assert.equal(bad.length, 1);
});

test('encodeFrame refuses bodies over 1 MB (Chrome would kill the host)', () => {
  assert.throws(() => encodeFrame({ js: 'x'.repeat(MAX_TO_EXTENSION) }), { code: 'ETOOBIG' });
  assert.ok(encodeFrame({ js: 'x'.repeat(1000) }).length > 1000);
});

test('LineDecoder splits lines and caps an unterminated line', () => {
  const d = new LineDecoder({ max: 10 });
  assert.deepEqual(d.push('a\nb'), ['a']);
  assert.deepEqual(d.push('c\n'), ['bc']);
  assert.throws(() => d.push('x'.repeat(11)), { code: 'ELINE' });
});

test('validateRequest: allowlist, types and unknown args', () => {
  assert.equal(validateRequest({ cmd: 'tabs' }), null);
  assert.equal(validateRequest({ cmd: 'eval', args: { tabId: 3, js: '1', force: true } }), null);
  assert.equal(validateRequest({ cmd: 'type', args: { tabId: 3, selector: '#q', text: '', clear: true } }), null);
  assert.match(validateRequest({ cmd: 'rm -rf' }), /unknown command/);
  assert.match(validateRequest({ cmd: 'ping' }), /unknown command/);
  assert.match(validateRequest({ cmd: 'close', args: [] }), /args must be a JSON object/);
  assert.match(validateRequest({ cmd: 'close', args: { tabId: '3' } }), /non-negative integer/);
  assert.match(validateRequest({ cmd: 'close', args: { tabId: 1.5 } }), /non-negative integer/);
  assert.match(validateRequest({ cmd: 'goto', args: { tabId: 1 } }), /url is required/);
  assert.match(validateRequest({ cmd: 'eval', args: { tabId: 1, js: '' } }), /must not be empty/);
  assert.match(validateRequest({ cmd: 'eval', args: { tabId: 1, js: 'x', force: 'yes' } }), /true or false/);
  assert.match(validateRequest({ cmd: 'tabs', args: { evil: 1 } }), /unknown argument/);
  assert.equal(validateRequest({ cmd: 'click', args: { tabId: 3, selector: 'a', overlay: false } }), null);
  assert.match(validateRequest({ cmd: 'click', args: { tabId: 3, selector: 'a', overlay: 'no' } }), /true or false/);
  // GROK_CHROME_NO_OVERLAY=1 adds overlay: false to every command, including the ones without a tab.
  for (const cmd of ['status', 'tabs']) assert.equal(validateRequest({ cmd, args: { overlay: false } }), null, cmd);
  assert.equal(validateRequest({ cmd: 'open', args: { url: 'https://x/', overlay: false } }), null);
  assert.match(validateRequest(null), /JSON object/);
});

test('resolveHome: GROK_CHROME_HOME, else ~/.grok-chrome', () => {
  assert.equal(resolveHome({ GROK_CHROME_HOME: '/a' }), '/a');
  assert.match(resolveHome({}), /\/\.grok-chrome$/);
  assert.match(resolveHome({ GROK_CHROME_HOME: '' }), /\/\.grok-chrome$/);
});

test('secureDir tightens an existing 755 dir and refuses a symlink', (t) => {
  const d = tmpDir(t);
  const home = path.join(d, 'h');
  fs.mkdirSync(home, { mode: 0o755 });
  fs.chmodSync(home, 0o755);
  secureDir(home);
  assert.equal(mode(home), 0o700);
  const link = path.join(d, 'link');
  fs.symlinkSync(home, link);
  assert.throws(() => secureDir(link), /symlink/);
});

test('rotateLog keeps one old log once it passes the size cap', (t) => {
  const d = tmpDir(t);
  const f = path.join(d, 'host.log');
  fs.writeFileSync(f, 'x'.repeat(50));
  rotateLog(f, 100);
  assert.ok(fs.existsSync(f));
  fs.writeFileSync(f, 'y'.repeat(150));
  rotateLog(f, 100);
  assert.ok(!fs.existsSync(f));
  assert.equal(fs.readFileSync(f + '.1', 'utf8').length, 150);
  rotateLog(path.join(d, 'missing.log'), 100); // no throw
});

test('version and protocol agree across host, extension and package.json', async () => {
  const { ROOT } = await import('./helpers.mjs');
  const { PROTOCOL, VERSION, HOST_NAME } = await import('../host/protocol.mjs');
  const setup = await import('../tools/setup.mjs');
  const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
  const esc = (s) => s.replace(/\./g, '\\.');
  assert.equal(JSON.parse(read('extension/manifest.json')).version, VERSION);
  assert.equal(JSON.parse(read('package.json')).version, VERSION);
  assert.match(read('install.sh'), new RegExp('^VERSION=' + esc(VERSION) + '$', 'm'));
  assert.match(read('CHANGELOG.md'), new RegExp('^## ' + esc(VERSION) + '$', 'm'));
  assert.match(read('extension/background.js'), new RegExp('^const PROTOCOL = ' + PROTOCOL + ';$', 'm'));
  // One native host name everywhere.
  assert.equal(setup.HOST_NAME, HOST_NAME);
  assert.match(read('extension/background.js'), new RegExp("^const HOST = '" + esc(HOST_NAME) + "';$", 'm'));
  for (const f of ['install.sh', 'uninstall.sh']) assert.match(read(f), new RegExp('^HOST_NAME=' + esc(HOST_NAME) + '$', 'm'));
  assert.equal(JSON.parse(read('extension/manifest.json')).key, undefined);
});
