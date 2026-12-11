// CLI against a fake host socket in a tmpdir.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { parseArgs, UsageError } from '../cli/cli.mjs';
import { PROTOCOL } from '../host/protocol.mjs';
import { ROOT, tmpDir, mode, cleanEnv } from './helpers.mjs';

// handler(req, sock) -> reply object, or undefined to close without replying.
async function fakeHost(t, handler) {
  const home = tmpDir(t);
  const sock = path.join(home, 'bridge.sock');
  const seen = [];
  const conns = new Set();
  const server = net.createServer((c) => {
    conns.add(c);
    c.on('close', () => conns.delete(c));
    c.on('error', () => {});
    let buf = '';
    c.setEncoding('utf8');
    c.on('data', (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i < 0) return;
      const req = JSON.parse(buf.slice(0, i));
      seen.push(req);
      const r = handler(req);
      if (r === undefined) c.destroy(); else c.end(JSON.stringify(Object.assign({ id: req.id }, r)) + '\n');
    });
  });
  await new Promise((r) => server.listen(sock, r));
  t.after(() => { for (const c of conns) c.destroy(); server.close(); });
  return { home, sock, seen };
}

function cli(home, args, { env = {}, input } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'cli/cli.mjs'), ...args], {
      env: cleanEnv(Object.assign({ GROK_CHROME_HOME: home }, env)),
    });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    if (input != null) child.stdin.end(input); else child.stdin.end();
    const t0 = Date.now();
    child.on('exit', (code) => resolve({ code, out, err, ms: Date.now() - t0 }));
  });
}

test('host closing without a reply fails fast (P1-1 regression)', async (t) => {
  const h = await fakeHost(t, () => undefined);
  const r = await cli(h.home, ['tabs']);
  assert.equal(r.code, 1);
  assert.match(r.err, /closed the connection without replying/);
  assert.ok(r.ms < 5000, 'took ' + r.ms + 'ms');
});

test('a garbage reply is an error, not a crash', async (t) => {
  const home = tmpDir(t);
  const sock = path.join(home, 'bridge.sock');
  const server = net.createServer((c) => { c.on('error', () => {}); c.end('not json\n'); });
  await new Promise((r) => server.listen(sock, r));
  t.after(() => server.close());
  const r = await cli(home, ['tabs']);
  assert.equal(r.code, 1);
  assert.match(r.err, /bad reply/);
});

test('no socket: exit 2 for status, 1 otherwise, with a hint', async (t) => {
  const home = tmpDir(t);
  const s = await cli(home, ['status']);
  assert.equal(s.code, 2);
  assert.match(s.err, /not connected/);
  assert.equal((await cli(home, ['tabs'])).code, 1);
});

test('parseArgs: validation, flags, stdin', () => {
  assert.throws(() => parseArgs(['close', '']), UsageError);
  assert.throws(() => parseArgs(['close', '1.5']), UsageError);
  assert.throws(() => parseArgs(['close', '-1']), UsageError);
  assert.throws(() => parseArgs(['goto', '3']), UsageError);
  assert.throws(() => parseArgs(['nope']), /unknown command/);
  assert.throws(() => parseArgs(['eval', '3', '--clear', 'x']), /--clear only applies to type/);
  assert.deepEqual(parseArgs(['close', '12']).args, { tabId: 12 });
  assert.deepEqual(parseArgs(['click', '3', 'a', 'b']).args, { tabId: 3, selector: 'a b' });
  assert.deepEqual(parseArgs(['type', '--clear', '3', '#q', 'two  spaces']).args, { tabId: 3, selector: '#q', text: 'two  spaces', clear: true });
  assert.deepEqual(parseArgs(['eval', '3', '-'], { readStdin: () => 'a\n"b"' }).args, { tabId: 3, js: 'a\n"b"' });
  assert.deepEqual(parseArgs(['eval', '--force', '3', '1+1']).args, { tabId: 3, js: '1+1', force: true });
  assert.deepEqual(parseArgs(['eval', '3', '1+1'], { env: { GROK_CHROME_FORCE: '1' } }).args.force, true);
  assert.equal(parseArgs(['eval', '3', '1+1'], { env: { GROK_CHROME_FORCE: '0' } }).args.force, undefined);
  assert.deepEqual(parseArgs(['type', '3', '#q', '--', '--force']).args, { tabId: 3, selector: '#q', text: '--force' });
  assert.equal(parseArgs(['open', '--id', 'https://x']).opts.idOnly, true);
  assert.equal(parseArgs(['open', 'https://x'], { env: { GROK_CHROME_FORCE: '1' } }).args.force, undefined);
});

test('GROK_CHROME_JSON=1 prints JSON; GROK_CHROME_JSON=0 does not', async (t) => {
  const h = await fakeHost(t, () => ({ ok: true, result: [{ id: 5, windowId: 1, active: true, agent: true, title: 'T', url: 'https://x/' }] }));
  const j = await cli(h.home, ['tabs'], { env: { GROK_CHROME_JSON: '1' } });
  assert.equal(JSON.parse(j.out)[0].id, 5);
  const p = await cli(h.home, ['tabs'], { env: { GROK_CHROME_JSON: '0' } });
  assert.equal(p.out, '5\tw1\t*A\tT\thttps://x/\n');
  const yes = await cli(h.home, ['tabs'], { env: { GROK_CHROME_JSON: 'yes' } });
  assert.equal(JSON.parse(yes.out)[0].id, 5);
});

test('open --id prints only the id; timeouts warn on stderr', async (t) => {
  const h = await fakeHost(t, () => ({ ok: true, result: { id: 42, url: 'https://x/', status: 'loading', timedOut: true } }));
  const r = await cli(h.home, ['open', '--id', 'https://x/']);
  assert.equal(r.code, 0);
  assert.equal(r.out, '42\n');
  assert.match(r.err, /still loading/);
  assert.deepEqual(h.seen[0], { id: 1, cmd: 'open', args: { url: 'https://x/' } });
});

test('eval - reads the script from stdin and --force is sent', async (t) => {
  const h = await fakeHost(t, () => ({ ok: true, result: 3 }));
  const r = await cli(h.home, ['eval', '--force', '7', '-'], { input: 'const a = "q\'s";\n1 + 2' });
  assert.equal(r.out, '3\n');
  assert.deepEqual(h.seen[0].args, { tabId: 7, js: 'const a = "q\'s";\n1 + 2', force: true });
});

test('screenshot files are mode 600, even when overwriting', async (t) => {
  const png = Buffer.from('fakepng').toString('base64');
  const h = await fakeHost(t, () => ({ ok: true, result: { format: 'png', data: png } }));
  const out = path.join(h.home, 'shot.png');
  fs.writeFileSync(out, 'old', { mode: 0o644 });
  fs.chmodSync(out, 0o644);
  const r = await cli(h.home, ['screenshot', '3', out]);
  assert.equal(r.code, 0, r.err);
  assert.equal(mode(out), 0o600);
  assert.equal(fs.readFileSync(out, 'utf8'), 'fakepng');
  const d = await cli(h.home, ['screenshot', '3']);
  const saved = d.out.match(/saved (\S+)/)[1];
  assert.equal(mode(saved), 0o600);
  assert.equal(mode(path.join(h.home, 'shots')), 0o700);
});

test('status: paused exits 3; protocol mismatch warns on stderr', async (t) => {
  let ext = { connected: true, version: '0.4.1', protocol: PROTOCOL, paused: true, attachedTabs: [], agentTabs: [1], browser: 'FakeChrome/1' };
  const h = await fakeHost(t, () => ({ ok: true, result: { host: { pid: 1, startedAt: 'now', protocol: PROTOCOL }, extension: ext } }));
  const p = await cli(h.home, ['status']);
  assert.equal(p.code, 3);
  assert.match(p.out, /PAUSED/);
  assert.match(p.out, /browser: FakeChrome/);
  ext = { connected: true, version: '0.1.0', attachedTabs: [] }; // a 0.1 extension not reloaded
  const old = await cli(h.home, ['status']);
  assert.equal(old.code, 0);
  assert.match(old.err, /protocol 1 != host protocol 2/);
});

test('GROK_CHROME_HOME selects the install dir', async (t) => {
  const h = await fakeHost(t, () => ({ ok: true, result: [] }));
  const ok = await cli(h.home, ['tabs']);
  assert.equal(ok.code, 0, ok.err);
  const bad = await cli(path.join(h.home, 'nope'), ['tabs']);
  assert.notEqual(bad.code, 0);
});

test('GROK_CHROME_NO_OVERLAY=1 sends overlay: false', async () => {
  const { parseArgs } = await import('../cli/cli.mjs');
  assert.equal(parseArgs(['click', '3', 'button'], { env: { GROK_CHROME_NO_OVERLAY: '1' } }).args.overlay, false);
  assert.equal(parseArgs(['open', 'https://x'], { env: { GROK_CHROME_NO_OVERLAY: 'yes' } }).args.overlay, false);
  assert.equal(parseArgs(['click', '3', 'button'], { env: { GROK_CHROME_NO_OVERLAY: '0' } }).args.overlay, undefined);
  assert.equal(parseArgs(['click', '3', 'button']).args.overlay, undefined);
});
