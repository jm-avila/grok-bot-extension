// Ed Bridge native messaging host: Chrome stdio <-> Unix socket ($ED_CHROME_HOME/bridge.sock, default ~/.ed-chrome)
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const DIR = process.env.ED_CHROME_HOME || path.join(os.homedir(), '.ed-chrome');
const SOCK = path.join(DIR, 'bridge.sock');
const LOG = path.join(DIR, 'host.log');
const REQ_TIMEOUT_MS = 90000;
const startedAt = new Date().toISOString();

function log(...a) {
  try { fs.appendFileSync(LOG, new Date().toISOString() + ' [' + process.pid + '] ' + a.join(' ') + '\n'); } catch (e) {}
}

// ---- Chrome native messaging (4-byte little-endian length + UTF-8 JSON) ----
let inbuf = Buffer.alloc(0);
let extHello = null;
function sendExt(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  process.stdout.write(Buffer.concat([head, body]));
}
process.stdin.on('data', (chunk) => {
  inbuf = Buffer.concat([inbuf, chunk]);
  while (inbuf.length >= 4) {
    const len = inbuf.readUInt32LE(0);
    if (inbuf.length < 4 + len) break;
    const body = inbuf.subarray(4, 4 + len).toString('utf8');
    inbuf = inbuf.subarray(4 + len);
    let msg;
    try { msg = JSON.parse(body); } catch (e) { log('bad json from extension'); continue; }
    onExt(msg);
  }
});
process.stdin.on('end', () => { log('stdin closed (extension disconnected); exiting'); shutdown(0); });
process.stdout.on('error', (e) => { log('stdout error', e.message); shutdown(1); });

const pending = new Map(); // hostId -> { sock, clientId, timer }
let nextId = 1;

function onExt(msg) {
  if (msg.type === 'hello') { extHello = msg; log('extension hello v' + msg.version); return; }
  if (msg.type === 'ping') return;
  if (msg.id == null) return;
  const p = pending.get(msg.id);
  if (!p) return;
  pending.delete(msg.id);
  clearTimeout(p.timer);
  if (p.local) { p.local(msg); return; }
  const out = { id: p.clientId, ok: msg.ok };
  if (msg.ok) out.result = msg.result; else out.error = msg.error;
  writeClient(p.sock, out);
}

function forward(cmd, args, onReply, timeoutMs) {
  const hostId = nextId++;
  const entry = { timer: setTimeout(() => {
    pending.delete(hostId);
    onReply({ ok: false, error: cmd + ' timed out after ' + (timeoutMs || REQ_TIMEOUT_MS) + 'ms' });
  }, timeoutMs || REQ_TIMEOUT_MS), local: onReply };
  pending.set(hostId, entry);
  sendExt({ id: hostId, cmd, args: args || {} });
}

function writeClient(sock, obj) {
  if (!sock.destroyed) sock.write(JSON.stringify(obj) + '\n');
}

function onClient(sock, line) {
  let req;
  try { req = JSON.parse(line); } catch (e) { writeClient(sock, { id: null, ok: false, error: 'bad json' }); return; }
  const id = req.id;
  log('client cmd=' + req.cmd + (req.args && req.args.tabId != null ? ' tab=' + req.args.tabId : ''));
  if (req.cmd === 'status') {
    forward('ping', {}, (r) => {
      writeClient(sock, { id, ok: true, result: {
        host: { pid: process.pid, startedAt, socket: SOCK },
        extension: r.ok ? Object.assign({ connected: true }, r.result) : { connected: false, error: r.error },
      } });
    }, 3000);
    return;
  }
  forward(req.cmd, req.args, (r) => {
    const out = { id, ok: r.ok };
    if (r.ok) out.result = r.result; else out.error = r.error;
    writeClient(sock, out);
  });
}

// ---- Unix socket server ----
process.umask(0o077);
try { fs.mkdirSync(DIR, { recursive: true, mode: 0o700 }); } catch (e) {}
try { fs.unlinkSync(SOCK); log('removed stale socket'); } catch (e) {}
let sockIno = null;
const server = net.createServer((sock) => {
  let buf = '';
  sock.setEncoding('utf8');
  sock.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.trim()) onClient(sock, line);
    }
  });
  sock.on('error', () => {});
});
server.on('error', (e) => { log('server error', e.message); shutdown(1); });
server.listen(SOCK, () => {
  try { fs.chmodSync(SOCK, 0o600); sockIno = fs.statSync(SOCK).ino; } catch (e) {}
  log('listening on ' + SOCK + ' (origin ' + (process.argv[2] || '?') + ')');
});

// keep the extension's service worker busy while the host is alive
setInterval(() => { try { sendExt({ type: 'ping' }); } catch (e) {} }, 20000);

let shuttingDown = false;
function shutdown(code) {
  if (shuttingDown) return;
  shuttingDown = true;
  try { if (sockIno != null && fs.statSync(SOCK).ino === sockIno) fs.unlinkSync(SOCK); } catch (e) {}
  try { server.close(); } catch (e) {}
  setTimeout(() => process.exit(code), 50);
}
process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));
process.on('uncaughtException', (e) => { log('uncaught', e.stack || e.message); });
