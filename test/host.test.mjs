// Spawns host/host.mjs with ED_CHROME_HOME=<tmp>, plays the extension on stdin/stdout, and talks to the socket.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { encodeFrame, FrameDecoder, PROTOCOL } from '../host/protocol.mjs';
import { ROOT, tmpDir, waitFor, canConnect, rpc, mode, sleep } from './helpers.mjs';

// hello: the extension's hello message (null = send none, like an extension that hasn't connected yet).
function startHost(t, home, extraEnv = {}, hello = { type: 'hello', version: '0.2.0', protocol: PROTOCOL, browser: 'FakeChrome/1' }) {
  const child = spawn(process.execPath, [path.join(ROOT, 'host/host.mjs'), 'chrome-extension://test/'], {
    env: Object.assign({}, process.env, { ED_CHROME_HOME: home, GROK_BRIDGE_HOME: '' }, extraEnv),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const dec = new FrameDecoder();
  const fromHost = [];
  const waiters = [];
  child.stdout.on('data', (c) => {
    for (const m of dec.push(c)) { fromHost.push(m); for (const w of waiters.splice(0)) w(); }
  });
  const exited = new Promise((r) => child.on('exit', (code) => r(code)));
  t.after(() => { if (child.exitCode == null) child.kill('SIGKILL'); });
  if (hello) child.stdin.write(encodeFrame(hello));
  return {
    child, fromHost, exited,
    send: (m) => child.stdin.write(encodeFrame(m)),
    // Next message from the host matching pred.
    async next(pred, timeout = 5000) {
      return waitFor(() => fromHost.find(pred), { timeout, what: 'host message' });
    },
  };
}

test('relays a command with id mapping, and status reports both sides', async (t) => {
  const home = path.join(tmpDir(t), 'h');
  const sock = path.join(home, 'bridge.sock');
  const h = startHost(t, home);
  await h.next((m) => m.type === 'hello');
  await waitFor(() => canConnect(sock), { what: 'socket' });

  const reply = rpc(sock, { id: 'c1', cmd: 'tabs', args: {} });
  const req = await h.next((m) => m.cmd === 'tabs');
  assert.equal(typeof req.id, 'number');
  h.send({ id: req.id, ok: true, result: [{ id: 7 }] });
  assert.deepEqual(await reply, { id: 'c1', ok: true, result: [{ id: 7 }] });

  const st = rpc(sock, { id: 2, cmd: 'status' });
  const ping = await h.next((m) => m.cmd === 'ping');
  h.send({ id: ping.id, ok: true, result: { version: '0.2.0', protocol: PROTOCOL, paused: false } });
  const s = await st;
  assert.equal(s.ok, true);
  assert.equal(s.result.host.protocol, PROTOCOL);
  assert.equal(s.result.extension.connected, true);

  assert.equal(mode(home), 0o700);
  assert.equal(mode(sock), 0o600);
});

test('status without an extension reply gives connected:false after ~3 s', async (t) => {
  const home = path.join(tmpDir(t), 'h');
  const sock = path.join(home, 'bridge.sock');
  startHost(t, home);
  await waitFor(() => canConnect(sock), { what: 'socket' });
  const t0 = Date.now();
  const s = await rpc(sock, { id: 1, cmd: 'status' });
  assert.equal(s.result.extension.connected, false);
  assert.ok(Date.now() - t0 >= 2500);
});

test('an existing 755 home is tightened to 700', async (t) => {
  const home = path.join(tmpDir(t), 'h');
  fs.mkdirSync(home, { mode: 0o755 });
  fs.chmodSync(home, 0o755);
  startHost(t, home);
  await waitFor(() => canConnect(path.join(home, 'bridge.sock')), { what: 'socket' });
  assert.equal(mode(home), 0o700);
});

test('rejects unknown commands and bad args in the host, and >1 MB requests without dying', async (t) => {
  const home = path.join(tmpDir(t), 'h');
  const sock = path.join(home, 'bridge.sock');
  const h = startHost(t, home);
  await waitFor(() => canConnect(sock), { what: 'socket' });

  const u = await rpc(sock, { id: 1, cmd: 'rm\nforged log line', args: {} });
  assert.equal(u.ok, false);
  assert.match(u.error, /unknown command/);
  const b = await rpc(sock, { id: 2, cmd: 'close', args: { tabId: 'x' } });
  assert.match(b.error, /non-negative integer/);

  const big = await rpc(sock, { id: 3, cmd: 'eval', args: { tabId: 1, js: 'x'.repeat(1024 * 1024 + 10) } });
  assert.equal(big.ok, false);
  assert.match(big.error, /too large/);
  assert.equal(h.child.exitCode, null, 'host still running');
  assert.ok(!h.fromHost.some((m) => m.cmd === 'eval'), 'nothing oversize reached the extension');

  const log = fs.readFileSync(path.join(home, 'host.log'), 'utf8');
  assert.ok(!/^forged log line/m.test(log), 'client input cannot forge log lines');
});

test('an over-long request line closes that connection only', async (t) => {
  const home = path.join(tmpDir(t), 'h');
  const sock = path.join(home, 'bridge.sock');
  const h = startHost(t, home);
  await waitFor(() => canConnect(sock), { what: 'socket' });
  const r = await rpc(sock, null, { raw: 'x'.repeat(3 * 1024 * 1024) });
  assert.ok(r.closed || (r.ok === false && /too long/.test(r.error)));
  assert.equal(h.child.exitCode, null);
  assert.ok(await canConnect(sock));
});

test('replaces a stale socket left by a dead host', async (t) => {
  const home = path.join(tmpDir(t), 'h');
  fs.mkdirSync(home, { mode: 0o700 });
  const sock = path.join(home, 'bridge.sock');
  // A process that listens and is SIGKILLed leaves the socket file behind.
  const dead = spawn(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(sock)}, () => console.log('up'))`], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r) => dead.stdout.once('data', r));
  dead.kill('SIGKILL');
  await new Promise((r) => dead.on('exit', r));
  assert.ok(fs.existsSync(sock));
  assert.equal(await canConnect(sock), false);

  startHost(t, home);
  await waitFor(() => canConnect(sock), { what: 'socket' });
});

test('does not steal a live socket; takes over once it is free', async (t) => {
  const home = path.join(tmpDir(t), 'h');
  fs.mkdirSync(home, { mode: 0o700 });
  const sock = path.join(home, 'bridge.sock');
  const conns = new Set();
  const other = net.createServer((c) => { conns.add(c); c.on('close', () => conns.delete(c)); c.on('error', () => {}); c.end('{"other":true}\n'); });
  await new Promise((r) => other.listen(sock, r));

  const h = startHost(t, home, { ED_CHROME_STANDBY_RETRY_MS: '200' });
  await h.next((m) => m.type === 'standby');
  assert.deepEqual(await rpc(sock, { id: 1, cmd: 'tabs' }), { other: true });

  const closed = new Promise((r) => other.close(r));
  for (const c of conns) c.destroy(); // the host's probes may still be connected
  await closed;
  try { fs.unlinkSync(sock); } catch (e) {}
  await h.next((m) => m.type === 'serving');
  const reply = rpc(sock, { id: 9, cmd: 'tabs' });
  const req = await h.next((m) => m.cmd === 'tabs');
  h.send({ id: req.id, ok: true, result: [] });
  assert.deepEqual(await reply, { id: 9, ok: true, result: [] });
});

test('stdin EOF (extension gone) unlinks the socket and exits 0', async (t) => {
  const home = path.join(tmpDir(t), 'h');
  const sock = path.join(home, 'bridge.sock');
  const h = startHost(t, home);
  await waitFor(() => canConnect(sock), { what: 'socket' });
  h.child.stdin.end();
  assert.equal(await h.exited, 0);
  assert.equal(fs.existsSync(sock), false);
});

test('a corrupt frame length makes the host exit instead of buffering forever', async (t) => {
  const home = path.join(tmpDir(t), 'h');
  const sock = path.join(home, 'bridge.sock');
  const h = startHost(t, home);
  await waitFor(() => canConnect(sock), { what: 'socket' });
  const head = Buffer.alloc(4);
  head.writeUInt32LE(0xffffffff, 0);
  h.child.stdin.write(head);
  assert.equal(await h.exited, 1);
  await sleep(10);
  assert.equal(fs.existsSync(sock), false);
});

test('refuses commands for an outdated (protocol 1) or silent extension, but still answers status', async (t) => {
  const home = path.join(tmpDir(t), 'h');
  const sock = path.join(home, 'bridge.sock');
  const h = startHost(t, home, {}, { type: 'hello', version: '0.1.0' }); // Ed Bridge 0.1 extension
  await h.next((m) => m.type === 'hello');
  await waitFor(() => canConnect(sock), { what: 'socket' });
  const r = await rpc(sock, { id: 1, cmd: 'eval', args: { tabId: 1, js: '1' } });
  assert.equal(r.ok, false);
  assert.match(r.error, /outdated \(protocol 1/);
  assert.ok(!h.fromHost.some((m) => m.cmd === 'eval'));
  const st = rpc(sock, { id: 2, cmd: 'status' });
  const ping = await h.next((m) => m.cmd === 'ping');
  h.send({ id: ping.id, ok: true, result: { version: '0.1.0' } });
  assert.equal((await st).ok, true);

  const home2 = path.join(tmpDir(t), 'h');
  startHost(t, home2, {}, null);
  await waitFor(() => canConnect(path.join(home2, 'bridge.sock')), { what: 'socket' });
  assert.match((await rpc(path.join(home2, 'bridge.sock'), { id: 1, cmd: 'tabs' })).error, /not connected yet/);
});

test('a host whose socket path was taken over stands by and never deletes the new socket', async (t) => {
  const home = path.join(tmpDir(t), 'h');
  const sock = path.join(home, 'bridge.sock');
  const h = startHost(t, home, { ED_CHROME_STANDBY_RETRY_MS: '100' });
  await waitFor(() => canConnect(sock), { what: 'socket' });
  // Simulate the race: another host unlinks our path and listens on it.
  fs.unlinkSync(sock);
  const conns = new Set();
  const other = net.createServer((c) => { conns.add(c); c.on('close', () => conns.delete(c)); c.on('error', () => {}); c.end('{"other":true}\n'); });
  await new Promise((r) => other.listen(sock, r));
  t.after(() => { for (const c of conns) c.destroy(); other.close(); });
  await h.next((m) => m.type === 'standby');
  h.child.stdin.end(); // the losing host exits...
  assert.equal(await h.exited, 0);
  assert.ok(await canConnect(sock), "...without unlinking the winner's socket");
  assert.deepEqual(await rpc(sock, { id: 1, cmd: 'tabs' }), { other: true });
});
