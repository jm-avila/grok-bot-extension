// Grok Bot Extension native messaging host:
// browser stdio (Chrome or Firefox, length-prefixed JSON) <-> Unix socket ($GROK_CHROME_HOME, default ~/.grok-chrome).
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PROTOCOL, VERSION, encodeFrame, FrameDecoder, LineDecoder, validateRequest, resolveHome, secureDir, rotateLog, callerOf,
} from './protocol.mjs';

const REQ_TIMEOUT_MS = 90000;
const STATUS_TIMEOUT_MS = 3000;

export function main() {
  const DIR = resolveHome(process.env);
  const SOCK = path.join(DIR, 'bridge.sock');
  const LOG = path.join(DIR, 'host.log');
  const STANDBY_MS = Number(process.env.GROK_CHROME_STANDBY_RETRY_MS) || 5000;
  const startedAt = new Date().toISOString();
  const origin = callerOf(process.argv.slice(2));

  let shuttingDown = false;
  let logLines = 0;
  function log(...a) {
    try {
      if (logLines++ % 200 === 0) rotateLog(LOG);
      fs.appendFileSync(LOG, new Date().toISOString() + ' [' + process.pid + '] ' + a.join(' ') + '\n');
    } catch (e) { /* logging must never crash the host */ }
  }

  process.umask(0o077);
  try { secureDir(DIR); } catch (e) { log('fatal:', e.message); process.stderr.write(e.message + '\n'); process.exit(1); }

  // ---- Chrome side ----
  let extHello = null;
  function sendExt(obj) { process.stdout.write(encodeFrame(obj)); }
  const decoder = new FrameDecoder({ onBadJson: () => log('bad json from extension') });
  process.stdin.on('data', (chunk) => {
    let msgs;
    try { msgs = decoder.push(chunk); } catch (e) { log('fatal:', e.message); shutdown(1); return; }
    for (const m of msgs) onExt(m);
  });
  process.stdin.on('end', () => { log('stdin closed (extension disconnected); exiting'); shutdown(0); });
  process.stdout.on('error', (e) => { log('stdout error', e.message); shutdown(1); });

  const pending = new Map(); // hostId -> { timer, onReply }
  let nextId = 1;

  function onExt(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'hello') {
      extHello = msg;
      log('extension hello v' + JSON.stringify(msg.version) + ' protocol ' + JSON.stringify(msg.protocol));
      try {
        sendExt({ type: 'hello', protocol: PROTOCOL, version: VERSION, pid: process.pid, serving });
        if (!serving && standbyLogged) sendExt({ type: 'standby', socket: SOCK });
      } catch (e) {}
      return;
    }
    if (msg.type === 'ping') return;
    if (msg.id == null) return;
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    clearTimeout(p.timer);
    p.onReply(msg);
  }

  // Sends one command to the extension. Throws (ETOOBIG) if it can't be sent.
  function forward(cmd, args, onReply, timeoutMs) {
    const hostId = nextId++;
    const ms = timeoutMs || REQ_TIMEOUT_MS;
    const timer = setTimeout(() => {
      pending.delete(hostId);
      try { sendExt({ type: 'cancel', id: hostId }); } catch (e) {}
      onReply({ ok: false, error: cmd + ' timed out after ' + ms + 'ms' });
    }, ms);
    pending.set(hostId, { timer, onReply });
    try { sendExt({ id: hostId, cmd, args: args || {} }); } catch (e) {
      clearTimeout(timer);
      pending.delete(hostId);
      throw e;
    }
  }

  // ---- client side (Unix socket) ----
  function writeClient(sock, obj) {
    if (!sock.destroyed) sock.write(JSON.stringify(obj) + '\n');
  }

  function onClient(sock, line) {
    let req;
    try { req = JSON.parse(line); } catch (e) { writeClient(sock, { id: null, ok: false, error: 'bad json' }); return; }
    const id = req && req.id;
    const bad = validateRequest(req);
    const args = (req && req.args) || {};
    log('client cmd=' + JSON.stringify(req && req.cmd) + (Number.isInteger(args.tabId) ? ' tab=' + args.tabId : '') + (args.force === true ? ' force' : '') + (bad ? ' rejected' : ''));
    if (bad) { writeClient(sock, { id, ok: false, error: bad }); return; }
    if (req.cmd === 'status') {
      const host = { pid: process.pid, startedAt, socket: SOCK, version: VERSION, protocol: PROTOCOL, origin };
      forward('ping', {}, (r) => {
        writeClient(sock, { id, ok: true, result: {
          host,
          extension: r.ok ? Object.assign({ connected: true }, r.result) : { connected: false, error: r.error, hello: extHello },
        } });
      }, STATUS_TIMEOUT_MS);
      return;
    }
    const extProtocol = extHello ? Number(extHello.protocol) || 1 : 0;
    if (extProtocol < PROTOCOL) {
      writeClient(sock, { id, ok: false, error: extHello
        ? 'the loaded extension is outdated (protocol ' + extProtocol + ', host needs ' + PROTOCOL + '): re-run install.sh and reload the extension (chrome://extensions, or about:debugging in Firefox)'
        : 'the extension has not connected yet; try again, or reload it (chrome://extensions, or about:debugging in Firefox)' });
      return;
    }
    try {
      forward(req.cmd, args, (r) => {
        const out = { id, ok: r.ok };
        if (r.ok) out.result = r.result; else out.error = r.error;
        writeClient(sock, out);
      });
    } catch (e) {
      writeClient(sock, { id, ok: false, error: e.code === 'ETOOBIG' ? 'request too large (max 1 MB to the extension): ' + e.message : String(e.message || e) });
    }
  }

  function onConnection(sock) {
    const lines = new LineDecoder();
    sock.setEncoding('utf8');
    sock.on('data', (d) => {
      let ls;
      try { ls = lines.push(d); } catch (e) {
        log('client error:', e.message);
        writeClient(sock, { id: null, ok: false, error: e.message });
        sock.end();
        sock.destroy();
        return;
      }
      for (const l of ls) if (l.trim()) onClient(sock, l);
    });
    sock.on('error', () => {});
  }

  // Don't steal a live socket: another browser or profile may own it. Stand by and retry.
  // Closing a listening Unix-socket server unlinks its path (libuv), so a server is only closed
  // while we still own the path. A server that lost its path is abandoned, never closed.
  let server = null;
  let serving = false;
  let sockIno = null;
  let standbyTimer = null;
  let ownTimer = null;
  let standbyLogged = false;
  function probe() {
    return new Promise((resolve) => {
      const c = net.createConnection(SOCK);
      const t = setTimeout(() => { c.destroy(); resolve('live'); }, 1000);
      c.once('connect', () => { clearTimeout(t); c.destroy(); resolve('live'); });
      c.once('error', (e) => { clearTimeout(t); resolve(e.code === 'ENOENT' ? 'absent' : 'stale'); });
    });
  }
  function standBy() {
    if (!standbyLogged) {
      log('another host is serving ' + SOCK + ' (another browser or profile?); standing by');
      standbyLogged = true;
      try { sendExt({ type: 'standby', socket: SOCK }); } catch (e) {}
    }
    clearTimeout(standbyTimer);
    standbyTimer = setTimeout(acquire, STANDBY_MS);
  }
  function ownsPath() {
    try { return sockIno != null && fs.statSync(SOCK).ino === sockIno; } catch (e) { return false; }
  }
  async function acquire() {
    if (shuttingDown) return;
    const st = await probe();
    if (shuttingDown) return;
    if (st === 'live') { standBy(); return; }
    if (st === 'stale') { try { fs.unlinkSync(SOCK); log('removed stale socket'); } catch (e) {} }
    const srv = net.createServer(onConnection);
    srv.on('listening', () => {
      server = srv;
      try { fs.chmodSync(SOCK, 0o600); sockIno = fs.statSync(SOCK).ino; } catch (e) {}
      serving = true;
      standbyLogged = false;
      clearInterval(ownTimer);
      ownTimer = setInterval(checkOwnership, STANDBY_MS);
      log('listening on ' + SOCK + ' (origin ' + origin + ', protocol ' + PROTOCOL + ')');
      try { sendExt({ type: 'serving', socket: SOCK }); } catch (e) {}
    });
    srv.on('error', (e) => {
      if (e.code === 'EADDRINUSE') { standBy(); return; }
      log('server error', e.message);
      shutdown(1);
    });
    srv.listen(SOCK);
  }
  // Two hosts can both see a stale socket and both listen; the later one wins the path. The loser notices here.
  function checkOwnership() {
    if (ownsPath()) return;
    clearInterval(ownTimer);
    log('socket ' + SOCK + ' was replaced or removed; standing by');
    serving = false;
    sockIno = null;
    server = null; // abandoned on purpose: closing it would unlink the other host's socket
    standBy();
  }
  acquire();

  // Keep the extension's service worker busy while the host is alive.
  const pingTimer = setInterval(() => { try { sendExt({ type: 'ping' }); } catch (e) {} }, 20000);

  function shutdown(code) {
    if (shuttingDown) return;
    shuttingDown = true;
    clearInterval(pingTimer);
    clearTimeout(standbyTimer);
    clearInterval(ownTimer);
    // close() unlinks the socket path, so only close a server that still owns it.
    if (server && ownsPath()) { try { server.close(); } catch (e) {} }
    setTimeout(() => process.exit(code), 50);
  }
  process.on('SIGTERM', () => shutdown(0));
  process.on('SIGINT', () => shutdown(0));
  // Framing state may be corrupt after an unknown error: exit; the extension starts a fresh host.
  process.on('uncaughtException', (e) => { log('uncaught', e.stack || e.message); shutdown(1); });
}

// Run main() only when executed directly (realpath: macOS /var -> /private/var, symlinked prefixes).
const self = fs.realpathSync(fileURLToPath(import.meta.url));
if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === self) main();
