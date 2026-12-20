// grok-chrome CLI (Grok Bot Extension): talks to the native host over <home>/bridge.sock.
// Home: $GROK_CHROME_HOME, else ~/.grok-chrome.
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveHome, getEnv, PROTOCOL } from '../host/protocol.mjs';

export const USAGE = [
  'usage: grok-chrome <command> [flags] [args]',
  '  status                           socket up? extension connected? paused?',
  '  tabs                             list tabs: id, window, flags (* active, A opened by the agent), title, url',
  '  open [--id] <url>                open url in a new background tab (--id: print only the tab id)',
  '  goto <tabId> <url>               navigate a tab and wait for load',
  '  activate <tabId>                 bring a tab to the front',
  '  close <tabId>                    close a tab',
  '  text <tabId>                     page innerText (~15k chars max)',
  '  snapshot <tabId>                 interactive elements with selectors',
  '  click <tabId> <selector>         click (Chrome: CDP mouse, falls back to el.click(); Firefox: DOM events)',
  '  type [--clear] <tabId> <selector> <text|->   focus + insert text (- reads stdin; --clear empties the field first)',
  '  press <tabId> <key>              Enter, Tab, Escape, Backspace, Arrow*, a char; modifiers: Control+a, Shift+Tab, Meta+Enter',
  '  eval <tabId> <js|->              evaluate in the page, awaits promises (- reads the script from stdin)',
  '  screenshot <tabId> [path]        save PNG (mode 600; works on background tabs)',
  'flags: --force (or GROK_CHROME_FORCE=1) acts on a tab the agent did not open. Only with the user\'s permission.',
  '       --  ends flag parsing.',
  'env:   GROK_CHROME_JSON=1 prints raw JSON results. GROK_CHROME_HOME sets the install dir.',
  '       GROK_CHROME_NO_OVERLAY=1 hides the on-page cursor, click ripples and "Grok Bot" badge.',
].join('\n');

export class UsageError extends Error {}

const FLAGS = new Set(['--force', '--id', '--clear']);
// Any non-empty value except 0/false/no/off.
const isOn = (v) => !!v && !/^(0|false|no|off)$/i.test(v);

// argv: everything after the command name's process args. Returns { cmd, args, opts }.
export function parseArgs(argv, { env = {}, readStdin = () => fs.readFileSync(0, 'utf8') } = {}) {
  const cmd = argv[0];
  const flags = new Set();
  const a = [];
  let flagsDone = false;
  for (const x of argv.slice(1)) {
    if (!flagsDone && x === '--') { flagsDone = true; continue; }
    if (!flagsDone && FLAGS.has(x)) { flags.add(x); continue; }
    a.push(x);
  }
  const need = (n) => { if (a.length < n) throw new UsageError(USAGE); };
  const tab = (v) => {
    if (!/^\d+$/.test(String(v))) throw new UsageError('tabId must be a non-negative integer (see: grok-chrome tabs), got ' + JSON.stringify(v));
    return Number(v);
  };
  const textArg = (rest) => (rest.length === 1 && rest[0] === '-') ? readStdin() : rest.join(' ');
  let args = {};
  switch (cmd) {
    case 'status': case 'tabs': break;
    case 'open': need(1); args = { url: a[0] }; break;
    case 'goto': need(2); args = { tabId: tab(a[0]), url: a[1] }; break;
    case 'activate': case 'close': case 'text': case 'snapshot': case 'screenshot':
      need(1); args = { tabId: tab(a[0]) }; break;
    case 'click': need(2); args = { tabId: tab(a[0]), selector: a.slice(1).join(' ') }; break;
    case 'type': need(3); args = { tabId: tab(a[0]), selector: a[1], text: textArg(a.slice(2)) }; break;
    case 'press': need(2); args = { tabId: tab(a[0]), key: a[1] }; break;
    case 'eval': {
      need(2);
      args = { tabId: tab(a[0]), js: textArg(a.slice(1)) };
      if (!args.js.trim()) throw new UsageError('eval: empty script');
      break;
    }
    default: throw new UsageError('unknown command: ' + cmd + '\n' + USAGE);
  }
  if (flags.has('--clear')) {
    if (cmd !== 'type') throw new UsageError('--clear only applies to type');
    args.clear = true;
  }
  if (flags.has('--id') && cmd !== 'open') throw new UsageError('--id only applies to open');
  const force = flags.has('--force') || isOn(getEnv(env, 'GROK_CHROME_FORCE'));
  if (force && 'tabId' in args) args.force = true;
  if (isOn(getEnv(env, 'GROK_CHROME_NO_OVERLAY'))) args.overlay = false;
  return { cmd, args, opts: { idOnly: flags.has('--id'), out: cmd === 'screenshot' ? a[1] : undefined } };
}

export function notConnected(home, sock) {
  return 'Grok Bot Extension is not connected (no socket at ' + sock + ').\n' +
    'Enable or reload "Grok Bot Extension" in chrome://extensions (Developer mode -> Load unpacked -> ' +
    path.join(home, 'extension') + ' or your --extension-dir).\n' +
    'Firefox: about:debugging -> This Firefox -> Load Temporary Add-on -> ' + path.join(home, 'firefox-extension', 'manifest.json') +
    ' (or your --firefox-extension-dir).';
}

// One request over the socket. Rejects on: no socket, connection close without a reply, bad reply, timeout.
export function request(sockPath, cmd, args, { timeoutMs = 120000, home = path.dirname(sockPath) } = {}) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(sockPath)) return reject(new Error(notConnected(home, sockPath)));
    const sock = net.createConnection(sockPath);
    let buf = '';
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      if (err) reject(err); else resolve(val);
    };
    const timer = setTimeout(() => finish(new Error('timed out waiting for the Grok Bot Extension host')), timeoutMs);
    sock.setEncoding('utf8');
    sock.on('connect', () => sock.write(JSON.stringify({ id: 1, cmd, args }) + '\n'));
    sock.on('data', (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i < 0) return;
      let msg;
      try { msg = JSON.parse(buf.slice(0, i)); } catch (e) { finish(new Error('bad reply from the host: ' + buf.slice(0, 200))); return; }
      finish(null, msg);
    });
    sock.on('close', () => finish(new Error('the host closed the connection without replying (extension reloaded or host restarted?). Run: grok-chrome status')));
    sock.on('error', (e) => {
      if (e.code === 'ENOENT' || e.code === 'ECONNREFUSED') finish(new Error(notConnected(home, sockPath) + '\n(' + e.code + ': stale socket?)'));
      else finish(e);
    });
  });
}

function die(msg, code) { process.stderr.write(msg + '\n'); process.exit(code == null ? 1 : code); }

export async function main(argv = process.argv.slice(2), env = process.env) {
  const HOME = resolveHome(env);
  const SOCK = path.join(HOME, 'bridge.sock');
  if (!argv[0] || ['-h', '--help', 'help'].includes(argv[0])) { console.log(USAGE); process.exit(argv[0] ? 0 : 1); }
  let parsed;
  try { parsed = parseArgs(argv, { env }); } catch (e) { die(e.message, 1); }
  const { cmd, args, opts } = parsed;

  let res;
  try { res = await request(SOCK, cmd, args, { home: HOME }); } catch (e) { die(e.message, cmd === 'status' ? 2 : 1); }
  if (!res || !res.ok) die('error: ' + (res ? res.error : 'empty reply'));
  const r = res.result;

  if (r && r.timedOut) process.stderr.write('warning: page still ' + (r.status || 'loading') + ' after the load timeout; continuing\n');
  if (cmd === 'open' && opts.idOnly) { console.log(r.id); return; }
  if (isOn(getEnv(env, 'GROK_CHROME_JSON')) && cmd !== 'screenshot') { console.log(JSON.stringify(r, null, 2)); return; }

  switch (cmd) {
    case 'status': {
      const h = r.host, x = r.extension;
      console.log('socket: up (' + SOCK + ', host pid ' + h.pid + ', since ' + h.startedAt + ', protocol ' + (h.protocol || 1) + ')');
      if (!x.connected) { console.log('extension: NOT responding (' + x.error + ')'); process.exit(2); }
      console.log('extension: connected (Grok Bot Extension v' + x.version + ', protocol ' + (x.protocol || 1) +
        (x.engine === 'dom' ? ', engine: dom (no debugger API)' : ', debugger attached to ' + (x.attachedTabs || []).length + ' tab(s)') +
        ', agent tabs: ' + (x.agentTabs ? x.agentTabs.length : '?') + ')');
      if (x.browser) console.log('browser: ' + x.browser);
      if (x.hostAccess === false) {
        process.stderr.write('warning: the extension has no access to websites, so it cannot read or drive tabs. Ask the user to click its ' +
          'toolbar button and allow it (Firefox: about:addons -> Grok Bot Extension -> Permissions).\n');
      }
      if ((x.protocol || 1) !== (h.protocol || PROTOCOL)) {
        process.stderr.write('warning: extension protocol ' + (x.protocol || 1) + ' != host protocol ' + (h.protocol || PROTOCOL) +
          '. Reload the extension (chrome://extensions, or about:debugging in Firefox) after updating.\n');
      }
      if (x.paused) {
        console.log('state: PAUSED by the user. Ask them to click the Grok Bot Extension toolbar button to resume.');
        process.exit(3);
      }
      console.log('state: active');
      break;
    }
    case 'tabs':
      for (const t of r) console.log([t.id, 'w' + t.windowId, (t.active ? '*' : ' ') + (t.agent ? 'A' : ' '), (t.title || '').slice(0, 70), t.url].join('\t'));
      break;
    case 'text':
      console.log('# ' + r.title + '\n# ' + r.url + (r.truncated ? '\n# (truncated ' + r.length + ' -> 15000 chars)' : '') + '\n');
      console.log(r.text);
      break;
    case 'snapshot':
      console.log('# ' + r.title + '\n# ' + r.url + '\n# ' + r.count + ' elements (~ = offscreen)');
      for (const e of r.elements) console.log('[' + e.i + ']' + (e.inView ? ' ' : '~') + e.role + ' "' + e.name + '"  ' + e.selector + (e.href ? '  -> ' + e.href : ''));
      break;
    case 'screenshot': {
      let out;
      if (opts.out) out = path.resolve(opts.out);
      else {
        const shots = path.join(HOME, 'shots');
        fs.mkdirSync(shots, { recursive: true, mode: 0o700 });
        out = path.join(shots, 'tab' + args.tabId + '-' + new Date().toISOString().replace(/[:.]/g, '-') + '.png');
      }
      const bytes = Buffer.from(r.data, 'base64');
      fs.writeFileSync(out, bytes, { mode: 0o600 });
      fs.chmodSync(out, 0o600); // an existing file keeps its old mode otherwise
      console.log('saved ' + out + ' (' + bytes.length + ' bytes)');
      break;
    }
    default:
      console.log(typeof r === 'string' ? r : JSON.stringify(r, null, 2));
  }
}

const self = fs.realpathSync(fileURLToPath(import.meta.url));
if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === self) await main();
