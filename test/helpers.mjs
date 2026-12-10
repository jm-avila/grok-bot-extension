// Shared test helpers. Everything runs in throwaway dirs under os.tmpdir(); nothing touches a real
// install folder or a real browser's native-messaging directory.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

import { LEGACY_ENV } from '../host/protocol.mjs';

// process.env with every GROK_CHROME_* variable (and its legacy name) cleared, plus `extra`.
export function cleanEnv(extra = {}) {
  const env = Object.assign({}, process.env, { NODE: '', XDG_CONFIG_HOME: '' });
  for (const k of Object.keys(env)) if (k.startsWith('GROK_CHROME_')) env[k] = '';
  for (const k of Object.values(LEGACY_ENV)) env[k] = '';
  return Object.assign(env, extra);
}

export const ROOT =path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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

// ---- install.sh / uninstall.sh in a sandbox: temp HOME, temp prefix, temp --nm-dir ----
export function sh(script, args, env) {
  const r = spawnSync('bash', [path.join(ROOT, script), ...args], {
    encoding: 'utf8',
    env: cleanEnv(env),
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

export function sandbox(t) {
  const d = tmpDir(t);
  const home = path.join(d, 'home');
  fs.mkdirSync(home);
  const s = { d, home, prefix: path.join(home, '.grok-chrome'), nm: path.join(d, 'nm'), bin: path.join(d, 'bin'), env: { HOME: home } };
  s.install = (...extra) => sh('install.sh', ['--prefix', s.prefix, '--nm-dir', s.nm, '--node', process.execPath, ...extra], s.env);
  s.uninstall = (...extra) => sh('uninstall.sh', ['--prefix', s.prefix, '--nm-dir', s.nm, ...extra], s.env);
  return s;
}

// A key.pem holding only the test fixture's PUBLIC key: setup.mjs derives the same ID from it.
export const FIXTURE = JSON.parse(fs.readFileSync(path.join(ROOT, 'test/fixtures/test-public-key.json'), 'utf8'));
export const PUBLIC_PEM = '-----BEGIN PUBLIC KEY-----\n' + FIXTURE.spki.match(/.{1,64}/g).join('\n') + '\n-----END PUBLIC KEY-----\n';
export const idOf = (out) => (out.match(/^EXTENSION_ID=([a-p]{32})$/m) || [])[1];
export const treeSnapshot = (dir) => fs.readdirSync(dir, { recursive: true }).sort();
