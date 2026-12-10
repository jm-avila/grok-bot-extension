// Shared test helpers. Everything runs in throwaway dirs under os.tmpdir(); nothing touches ~/.ed-chrome
// or a real browser's native-messaging directory.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Short prefix: Unix socket paths are limited to ~104 bytes on macOS.
export function tmpDir(t, prefix = 'gbe-') {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(fn, { timeout = 5000, interval = 20, what = 'condition' } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('timed out waiting for ' + what);
    await sleep(interval);
  }
}

export function canConnect(sock) {
  return new Promise((resolve) => {
    const c = net.createConnection(sock);
    c.once('connect', () => { c.destroy(); resolve(true); });
    c.once('error', () => resolve(false));
  });
}

// Sends one JSON line, resolves with the first reply line parsed (or { closed: true }).
export function rpc(sock, obj, { raw } = {}) {
  return new Promise((resolve, reject) => {
    const c = net.createConnection(sock);
    let buf = '';
    c.setEncoding('utf8');
    c.on('connect', () => c.write(raw != null ? raw : JSON.stringify(obj) + '\n'));
    c.on('data', (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i >= 0) { c.destroy(); resolve(JSON.parse(buf.slice(0, i))); }
    });
    c.on('close', () => resolve({ closed: true }));
    c.on('error', reject);
  });
}

export function mode(p) { return fs.statSync(p).mode & 0o777; }
