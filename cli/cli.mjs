// ed-chrome CLI: talks to the Ed Bridge native host over $ED_CHROME_HOME/bridge.sock (default ~/.ed-chrome)
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

const DIR = process.env.ED_CHROME_HOME || path.join(os.homedir(), '.ed-chrome');
const SOCK = path.join(DIR, 'bridge.sock');
const NOT_CONNECTED = 'Ed Bridge is not connected (no socket at ' + SOCK + ').\n' +
  'Load/enable the Ed Bridge extension in chrome://extensions (Developer mode -> Load unpacked -> ' + path.join(DIR, 'extension') + '), or reload it.';
const USAGE = [
  'usage: ed-chrome <command> [args]',
  '  status                         socket up? extension connected?',
  '  tabs                           list tabs (id, window, active, title, url)',
  '  open <url>                     open url in a new background tab',
  '  goto <tabId> <url>             navigate a tab and wait for load',
  '  activate <tabId>               bring a tab to front',
  '  close <tabId>                  close a tab',
  '  text <tabId>                   page innerText (~15k chars max)',
  '  snapshot <tabId>               interactive elements with selectors',
  '  click <tabId> <selector>       click (CDP mouse, falls back to el.click())',
  '  type <tabId> <selector> <text> focus + insert text',
  '  press <tabId> <key>            Enter, Tab, Escape, Backspace, Arrow*, ...',
  '  eval <tabId> <js>              Runtime.evaluate (awaits promises)',
  '  screenshot <tabId> [path]      save PNG (works on background tabs; default ' + path.join(DIR, 'shots') + ')',
  'env ED_JSON=1 prints raw JSON results.',
].join('\n');

function die(msg, code) { process.stderr.write(msg + '\n'); process.exit(code == null ? 1 : code); }

function request(cmd, args) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(SOCK)) return reject(new Error(NOT_CONNECTED));
    const sock = net.createConnection(SOCK);
    let buf = '';
    const timer = setTimeout(() => { sock.destroy(); reject(new Error('timed out waiting for Ed Bridge')); }, 120000);
    sock.setEncoding('utf8');
    sock.on('connect', () => sock.write(JSON.stringify({ id: 1, cmd, args }) + '\n'));
    sock.on('data', (d) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i >= 0) { clearTimeout(timer); sock.end(); resolve(JSON.parse(buf.slice(0, i))); }
    });
    sock.on('error', (e) => {
      clearTimeout(timer);
      if (e.code === 'ENOENT' || e.code === 'ECONNREFUSED') reject(new Error(NOT_CONNECTED + '\n(' + e.code + ': stale socket?)'));
      else reject(e);
    });
  });
}

function tabArg(v) {
  const n = Number(v);
  if (!Number.isInteger(n)) die('tabId must be an integer (see: ed-chrome tabs)');
  return n;
}

const argv = process.argv.slice(2);
const cmd = argv[0];
const a = argv.slice(1);
if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') { console.log(USAGE); process.exit(cmd ? 0 : 1); }

const need = (n) => { if (a.length < n) die(USAGE); };
let args = {};
switch (cmd) {
  case 'status': case 'tabs': break;
  case 'open': need(1); args = { url: a[0] }; break;
  case 'goto': need(2); args = { tabId: tabArg(a[0]), url: a[1] }; break;
  case 'activate': case 'close': case 'text': case 'snapshot': need(1); args = { tabId: tabArg(a[0]) }; break;
  case 'click': need(2); args = { tabId: tabArg(a[0]), selector: a.slice(1).join(' ') }; break;
  case 'type': need(3); args = { tabId: tabArg(a[0]), selector: a[1], text: a.slice(2).join(' ') }; break;
  case 'press': need(2); args = { tabId: tabArg(a[0]), key: a[1] }; break;
  case 'eval': need(2); args = { tabId: tabArg(a[0]), js: a.slice(1).join(' ') }; break;
  case 'screenshot': need(1); args = { tabId: tabArg(a[0]) }; break;
  default: die('unknown command: ' + cmd + '\n' + USAGE);
}

let res;
try { res = await request(cmd, args); } catch (e) { die(e.message, cmd === 'status' ? 2 : 1); }
if (!res.ok) die('error: ' + res.error);
const r = res.result;

if (process.env.ED_JSON && cmd !== 'screenshot') { console.log(JSON.stringify(r, null, 2)); process.exit(0); }

switch (cmd) {
  case 'status': {
    console.log('socket: up (' + SOCK + ', host pid ' + r.host.pid + ', since ' + r.host.startedAt + ')');
    if (r.extension.connected) console.log('extension: connected (Ed Bridge v' + r.extension.version + ', debugger attached to ' + r.extension.attachedTabs.length + ' tab(s))');
    else { console.log('extension: NOT responding (' + r.extension.error + ')'); process.exit(2); }
    break;
  }
  case 'tabs':
    for (const t of r) console.log([t.id, 'w' + t.windowId, t.active ? '*' : ' ', (t.title || '').slice(0, 70), t.url].join('\t'));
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
    if (a[1]) out = path.resolve(a[1]);
    else {
      const shots = path.join(DIR, 'shots');
      fs.mkdirSync(shots, { recursive: true });
      out = path.join(shots, 'tab' + args.tabId + '-' + new Date().toISOString().replace(/[:.]/g, '-') + '.png');
    }
    const bytes = Buffer.from(r.data, 'base64');
    fs.writeFileSync(out, bytes);
    console.log('saved ' + out + ' (' + bytes.length + ' bytes)');
    break;
  }
  default:
    console.log(typeof r === 'string' ? r : JSON.stringify(r, null, 2));
}
