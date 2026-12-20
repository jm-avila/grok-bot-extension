// Grok Bot Extension: shared protocol pieces for the native host and the CLI.
// No side effects on import, so tests can load it directly.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

export const VERSION = '0.4.1';
// Bumped when host <-> extension messages change. `grok-chrome status` warns on a mismatch
// (usually: the extension was not reloaded after an update).
export const PROTOCOL = 2;
export const HOST_NAME = 'com.grok.chrome_bridge';

// Chrome rejects (and disconnects) host -> extension messages over 1 MB.
export const MAX_TO_EXTENSION = 1024 * 1024;
// Extension -> host messages can be up to 64 MiB; a larger length means corrupt framing.
export const MAX_FROM_EXTENSION = 64 * 1024 * 1024;
// One client request line (JSON) on the Unix socket.
export const MAX_CLIENT_LINE = 2 * 1024 * 1024;
export const LOG_MAX_BYTES = 1024 * 1024;

// Legacy (pre-0.3) env names, read only when the current name is unset or empty.
export const LEGACY_ENV = { GROK_CHROME_HOME: 'ED_CHROME_HOME', GROK_CHROME_JSON: 'ED_JSON', GROK_CHROME_FORCE: 'ED_FORCE' };
export function getEnv(env, name) {
  if (env[name]) return env[name];
  return (LEGACY_ENV[name] && env[LEGACY_ENV[name]]) || undefined;
}

// Who started the host, from its arguments. Chrome passes the caller's origin (chrome-extension://ID/);
// Firefox passes the path of the host manifest, then the add-on ID.
export function callerOf(args) {
  if (args.length >= 2 && !/^chrome-extension:\/\//.test(args[0])) return args[1];
  return args[0] || '?';
}

// Home dir: GROK_CHROME_HOME, else ~/.grok-chrome.
export function resolveHome(env = process.env) {
  return getEnv(env, 'GROK_CHROME_HOME') || path.join(os.homedir(), '.grok-chrome');
}

// ---- Chrome native messaging framing: 4-byte little-endian length + UTF-8 JSON ----
export function encodeFrame(obj, max = MAX_TO_EXTENSION) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  if (body.length > max) {
    const e = new RangeError('message too large (' + body.length + ' bytes, max ' + max + ')');
    e.code = 'ETOOBIG';
    throw e;
  }
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  return Buffer.concat([head, body]);
}

export class FrameDecoder {
  constructor({ max = MAX_FROM_EXTENSION, onBadJson = () => {} } = {}) {
    this.buf = Buffer.alloc(0);
    this.max = max;
    this.onBadJson = onBadJson;
  }
  // Returns the complete messages in this chunk. Throws (code EFRAME) on an oversize length.
  push(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk);
    const out = [];
    while (this.buf.length >= 4) {
      const len = this.buf.readUInt32LE(0);
      if (len > this.max) {
        const e = new Error('frame length ' + len + ' exceeds ' + this.max + ' (corrupt stream?)');
        e.code = 'EFRAME';
        throw e;
      }
      if (this.buf.length < 4 + len) break;
      const body = this.buf.subarray(4, 4 + len).toString('utf8');
      this.buf = this.buf.subarray(4 + len);
      try { out.push(JSON.parse(body)); } catch (e) { this.onBadJson(body); }
    }
    return out;
  }
}

// Newline-delimited lines with a size cap (the client side of the Unix socket).
export class LineDecoder {
  constructor({ max = MAX_CLIENT_LINE } = {}) {
    this.buf = '';
    this.max = max;
  }
  push(str) {
    this.buf += str;
    const out = [];
    let i;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      out.push(this.buf.slice(0, i));
      this.buf = this.buf.slice(i + 1);
    }
    if (Buffer.byteLength(this.buf) > this.max) {
      const e = new Error('request line too long (max ' + this.max + ' bytes)');
      e.code = 'ELINE';
      throw e;
    }
    return out;
  }
}

// ---- client request validation (the host forwards only these) ----
// Field types: 'tab' = non-negative integer tab id, 'str' = non-empty string, 'str?' = optional string,
// 'bool?' = optional boolean, 'int?' = optional positive integer. overlay: false turns off the on-page overlay.
const COMMON = { force: 'bool?', overlay: 'bool?' };
export const COMMANDS = {
  status: {},
  tabs: {},
  open: { url: 'str' },
  goto: { tabId: 'tab', url: 'str' },
  activate: { tabId: 'tab' },
  close: { tabId: 'tab' },
  text: { tabId: 'tab' },
  snapshot: { tabId: 'tab', limit: 'int?' },
  click: { tabId: 'tab', selector: 'str' },
  type: { tabId: 'tab', selector: 'str', text: 'str?', clear: 'bool?' },
  press: { tabId: 'tab', key: 'str' },
  eval: { tabId: 'tab', js: 'str' },
  screenshot: { tabId: 'tab' },
};

export function validateRequest(req) {
  if (!req || typeof req !== 'object' || Array.isArray(req)) return 'request must be a JSON object';
  const { cmd } = req;
  if (typeof cmd !== 'string' || !Object.prototype.hasOwnProperty.call(COMMANDS, cmd)) {
    return 'unknown command ' + JSON.stringify(cmd) + ' (allowed: ' + Object.keys(COMMANDS).join(', ') + ')';
  }
  const args = req.args == null ? {} : req.args;
  if (typeof args !== 'object' || Array.isArray(args)) return 'args must be a JSON object';
  const spec = Object.assign({}, COMMON, COMMANDS[cmd]);
  for (const [k, t] of Object.entries(spec)) {
    const v = args[k];
    const optional = t.endsWith('?');
    if (v == null) { if (optional) continue; return cmd + ': ' + k + ' is required'; }
    const base = t.replace('?', '');
    if (base === 'tab' && !(Number.isInteger(v) && v >= 0)) return cmd + ': ' + k + ' must be a non-negative integer';
    if (base === 'int' && !(Number.isInteger(v) && v > 0)) return cmd + ': ' + k + ' must be a positive integer';
    if (base === 'str' && typeof v !== 'string') return cmd + ': ' + k + ' must be a string';
    if (base === 'str' && !optional && v === '') return cmd + ': ' + k + ' must not be empty';
    if (base === 'bool' && typeof v !== 'boolean') return cmd + ': ' + k + ' must be true or false';
  }
  for (const k of Object.keys(args)) if (!(k in spec)) return cmd + ': unknown argument ' + JSON.stringify(k);
  return null;
}

// ---- filesystem helpers ----
// The home dir must be a real directory owned by us, mode 700 (it holds the socket and the key).
export function secureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(dir + ' is a symlink or not a directory; refusing to use it');
  if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new Error(dir + ' is not owned by the current user; refusing to use it');
  if ((st.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
}

// Keep one previous log: host.log -> host.log.1 once it passes `max` bytes.
export function rotateLog(file, max = LOG_MAX_BYTES) {
  try {
    if (fs.statSync(file).size > max) fs.renameSync(file, file + '.1');
  } catch (e) { /* missing log is fine */ }
}
