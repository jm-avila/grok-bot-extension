// Loads extension/background.js in node:vm with a fake `chrome`. Timers inside the vm are recorded, never run,
// so the idle-detach and reconnect timers can't keep the test process alive.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { ROOT, sleep } from './helpers.mjs';

const SRC = fs.readFileSync(path.join(ROOT, 'extension/background.js'), 'utf8');

function event() {
  const ls = new Set();
  return { addListener: (f) => ls.add(f), removeListener: (f) => ls.delete(f), fire: (...a) => [...ls].map((f) => f(...a)), get size() { return ls.size; } };
}

function load({ session = {}, connectThrows = false, preAttached = [] } = {}) {
  const posted = [];
  const waiters = [];
  const makePort = () => ({
    onMessage: event(), onDisconnect: event(),
    postMessage(m) { posted.push(m); for (const w of waiters.slice()) w(m); },
  });
  const ports = [];
  const tabs = new Map();
  let nextTab = 100;
  const dbg = { attached: new Set(preAttached), attachCalls: 0, detachCalls: 0, commands: [], gate: null };
  const badge = {};
  const timers = [];
  const chrome = {
    runtime: {
      id: 'fakeextid', lastError: null,
      getManifest: () => ({ version: '0.2.0' }),
      connectNative() { if (chrome._connectThrows) throw new Error('Specified native messaging host not found.'); const p = makePort(); ports.push(p); return p; },
      onStartup: event(), onInstalled: event(),
    },
    _connectThrows: connectThrows,
    alarms: { create() {}, onAlarm: event() },
    action: {
      setBadgeText(o) { badge.text = o.text; }, setBadgeBackgroundColor() {}, setTitle(o) { badge.title = o.title; },
      onClicked: event(),
    },
    storage: { session: {
      data: session,
      async get(keys) { const o = {}; for (const k of keys) if (k in this.data) o[k] = this.data[k]; return o; },
      async set(o) { Object.assign(this.data, JSON.parse(JSON.stringify(o))); },
    } },
    debugger: {
      async attach({ tabId }) {
        dbg.attachCalls++;
        await sleep(5);
        if (dbg.attached.has(tabId)) throw new Error('Another debugger is already attached to the tab with id: ' + tabId + '.');
        dbg.attached.add(tabId);
      },
      async detach({ tabId }) { dbg.detachCalls++; if (!dbg.attached.delete(tabId)) throw new Error('Debugger is not attached to the tab with id: ' + tabId + '.'); },
      async sendCommand({ tabId }, method, params) {
        if (dbg.gate && method === 'Input.dispatchMouseEvent') await dbg.gate;
        if (!dbg.attached.has(tabId)) throw new Error('Debugger is not attached to the tab with id: ' + tabId + '.');
        dbg.commands.push({ tabId, method, params });
        if (method === 'Runtime.evaluate') return { result: { type: 'number', value: 42 } };
        if (method === 'Page.captureScreenshot') return { data: 'iVBORw0' };
        return {};
      },
      async getTargets() { return [...dbg.attached].map((tabId) => ({ tabId, attached: true, type: 'page' })); },
      onDetach: event(),
    },
    tabs: {
      async create({ url }) {
        const t = { id: nextTab++, windowId: 1, active: false, title: 'T', url, status: 'complete' };
        tabs.set(t.id, t);
        return Object.assign({}, t, { status: 'loading' }); // finished loading before anyone listened
      },
      async get(id) { const t = tabs.get(id); if (!t) throw new Error('No tab with id: ' + id + '.'); return Object.assign({}, t); },
      async update(id, p) { const t = tabs.get(id); if (!t) throw new Error('No tab with id: ' + id + '.'); Object.assign(t, p.url ? { url: p.url, status: 'loading' } : p); return Object.assign({}, t); },
      async remove(id) { tabs.delete(id); chrome.tabs.onRemoved.fire(id); },
      async query() { return [...tabs.values()].map((t) => Object.assign({}, t)); },
      onUpdated: event(), onRemoved: event(),
    },
    scripting: {
      async executeScript({ func }) {
        const r = { pageCenter: { x: 10, y: 20, ok: true, tag: 'button' }, pageText: { text: 'hi', title: 'T', url: 'u' }, pageFocus: true, pageClear: true, pageDomClick: true }[func.name];
        return [{ result: r }];
      },
    },
    windows: { async update() {} },
  };
  const quiet = { log() {}, warn() {}, error() {}, info() {} };
  const ctx = vm.createContext({
    chrome, navigator: { userAgent: 'FakeChrome/1.0' }, console: quiet,
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: (id) => { if (id && timers[id - 1]) timers[id - 1].cleared = true; },
  });
  vm.runInContext(SRC, ctx, { filename: 'background.js' });
  let n = 0;
  const h = {
    chrome, ctx, posted, ports, tabs, dbg, badge, timers,
    port: () => ports[ports.length - 1],
    get: (expr) => vm.runInContext(expr, ctx),
    ready: () => vm.runInContext('ready', ctx),
    // Sends a command as the host would and resolves with the extension's reply.
    send(cmd, args = {}) {
      const id = ++n;
      const p = new Promise((resolve) => {
        const w = (m) => { if (m.id === id && !m.type) { waiters.splice(waiters.indexOf(w), 1); resolve(m); } };
        waiters.push(w);
      });
      h.port().onMessage.fire({ id, cmd, args });
      return Object.assign(p, { id });
    },
    addUserTab(url = 'https://bank.example/') {
      const t = { id: nextTab++, windowId: 1, active: true, title: 'User', url, status: 'complete' };
      tabs.set(t.id, t);
      return t.id;
    },
  };
  return h;
}

test('says hello with version, protocol and browser info', async () => {
  const h = load();
  await h.ready();
  const hello = h.posted.find((m) => m.type === 'hello');
  assert.equal(hello.protocol, 2);
  assert.equal(hello.version, '0.2.0');
  assert.equal(hello.browser, 'FakeChrome/1.0');
  assert.equal(hello.extensionId, 'fakeextid');
  assert.equal(h.badge.text, 'ON');
});

test('open does not wait for a load that already finished (P1-6)', async () => {
  const h = load();
  const r = await h.send('open', { url: 'https://example.com/' });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.result.agent, true);
  assert.equal(r.result.timedOut, undefined);
  assert.deepEqual(h.chrome.storage.session.data.agentTabs, [r.result.id]);
});

test('agent-only tabs by default; --force opens up user tabs (P0-4c)', async () => {
  const h = load();
  const mine = (await h.send('open', { url: 'https://example.com/' })).result.id;
  const user = h.addUserTab();
  assert.equal((await h.send('eval', { tabId: mine, js: '1' })).result, 42);
  for (const cmd of ['eval', 'click', 'type', 'press', 'goto', 'close', 'text', 'snapshot', 'screenshot', 'activate']) {
    const r = await h.send(cmd, { tabId: user, js: '1', selector: 'a', key: 'Enter', url: 'https://x/' });
    assert.equal(r.ok, false, cmd);
    assert.match(r.error, /not opened by the agent/, cmd);
  }
  assert.equal(h.dbg.attached.has(user), false, 'never attached to the user tab');
  const forced = await h.send('eval', { tabId: user, js: '1', force: true });
  assert.equal(forced.ok, true);
  const list = (await h.send('tabs')).result;
  assert.deepEqual(list.map((t) => [t.id, t.agent]), [[mine, true], [user, false]]);
});

test('concurrent commands on one tab attach once (P1-4)', async () => {
  const h = load();
  const tab = (await h.send('open', { url: 'https://example.com/' })).result.id;
  const [a, b, c] = await Promise.all([h.send('eval', { tabId: tab, js: '1' }), h.send('eval', { tabId: tab, js: '2' }), h.send('screenshot', { tabId: tab })]);
  assert.deepEqual([a.ok, b.ok, c.ok], [true, true, true], JSON.stringify([a, b, c]));
  assert.equal(h.dbg.attachCalls, 1);
});

test('Cancel on the debugging bar pauses until the toolbar button is clicked (P0-3)', async () => {
  const h = load();
  const tab = (await h.send('open', { url: 'https://example.com/' })).result.id;
  await h.send('eval', { tabId: tab, js: '1' });
  h.dbg.attached.delete(tab);
  h.chrome.debugger.onDetach.fire({ tabId: tab }, 'canceled_by_user');
  await sleep(5);
  const r = await h.send('eval', { tabId: tab, js: '1' });
  assert.equal(r.ok, false);
  assert.match(r.error, /paused by the user/);
  assert.equal(h.dbg.attached.has(tab), false, 'did not silently re-attach');
  assert.match((await h.send('tabs')).error, /paused/);
  const ping = await h.send('ping');
  assert.equal(ping.ok, true);
  assert.equal(ping.result.paused, true);
  assert.equal(h.chrome.storage.session.data.paused, true);
  assert.equal(h.badge.text, 'OFF');

  // Survives a service-worker restart.
  const h2 = load({ session: JSON.parse(JSON.stringify(h.chrome.storage.session.data)) });
  assert.match((await h2.send('eval', { tabId: tab, js: '1' })).error, /paused/);

  // Re-arm with the toolbar button.
  await Promise.all(h.chrome.action.onClicked.fire());
  assert.equal(h.badge.text, 'ON');
  assert.equal((await h.send('eval', { tabId: tab, js: '1' })).ok, true);
  // And the button pauses again.
  await Promise.all(h.chrome.action.onClicked.fire());
  assert.equal(h.chrome.storage.session.data.paused, true);
});

test('other detach reasons do not pause', async () => {
  const h = load();
  const tab = (await h.send('open', { url: 'https://example.com/' })).result.id;
  await h.send('eval', { tabId: tab, js: '1' });
  h.dbg.attached.delete(tab);
  h.chrome.debugger.onDetach.fire({ tabId: tab }, 'target_closed');
  assert.equal((await h.send('eval', { tabId: tab, js: '1' })).ok, true);
});

test('detaches orphaned sessions after a service-worker restart (P1-5)', async () => {
  const h = load({ preAttached: [55] });
  await h.ready();
  await sleep(10);
  assert.equal(h.dbg.attached.has(55), false);
});

test('host cancel stops a command between steps (P1-9)', async () => {
  const h = load();
  const tab = (await h.send('open', { url: 'https://example.com/' })).result.id;
  let release;
  h.dbg.gate = new Promise((r) => { release = r; });
  const p = h.send('click', { tabId: tab, selector: 'button' });
  await sleep(20);
  h.port().onMessage.fire({ type: 'cancel', id: p.id });
  release();
  const r = await p;
  assert.equal(r.ok, false);
  assert.match(r.error, /cancelled/);
  const presses = h.dbg.commands.filter((c) => c.params && c.params.type === 'mousePressed');
  assert.equal(presses.length, 0, 'no click after the host gave up');
});

test('goto ignores the previous navigation and fails if the tab closes (P1-6)', async () => {
  const h = load();
  const tab = (await h.send('open', { url: 'https://example.com/' })).result.id;
  let done = false;
  const p = h.send('goto', { tabId: tab, url: 'https://example.org/' }).then((r) => { done = true; return r; });
  await sleep(5);
  h.chrome.tabs.onUpdated.fire(tab, { status: 'complete' }); // stale event from the previous page
  await sleep(5);
  assert.equal(done, false);
  h.chrome.tabs.onUpdated.fire(tab, { status: 'loading' });
  h.chrome.tabs.onUpdated.fire(tab, { status: 'complete' });
  const r = await p;
  assert.equal(r.ok, true);
  assert.equal(r.result.url, 'https://example.org/');

  const q = h.send('goto', { tabId: tab, url: 'https://example.net/' });
  await sleep(5);
  h.chrome.tabs.onRemoved.fire(tab);
  assert.match((await q).error, /closed while loading/);
});

test('key mapping: punctuation codes, modifiers (P1-14)', () => {
  const h = load();
  const k = (s) => JSON.parse(JSON.stringify(h.get('parseKey')(s)));
  assert.deepEqual(k('.'), { key: '.', code: 'Period', vk: 190, text: '.', modifiers: 0 });
  assert.deepEqual(k('!'), { key: '!', code: 'Digit1', vk: 49, text: '!', modifiers: 0 });
  assert.deepEqual(k('a'), { key: 'a', code: 'KeyA', vk: 65, text: 'a', modifiers: 0 });
  assert.equal(k('Enter').code, 'Enter');
  assert.equal(k('esc').key, 'Escape');
  assert.deepEqual(k('Control+a'), { key: 'a', code: 'KeyA', vk: 65, modifiers: 2 });
  assert.equal(k('Shift+Tab').modifiers, 8);
  assert.equal(k('Shift+A').text, 'A');
  assert.equal(k('Meta+Shift+z').modifiers, 12);
  assert.equal(k('Control++').key, '+');
  assert.equal(k('+').key, '+');
  assert.throws(() => h.get('parseKey')('Hyper+a'), /unknown modifier/);
  assert.throws(() => h.get('parseKey')('F13'), /unsupported key/);
});

test('press sends modifiers to CDP', async () => {
  const h = load();
  const tab = (await h.send('open', { url: 'https://example.com/' })).result.id;
  assert.equal((await h.send('press', { tabId: tab, key: 'Control+a' })).ok, true);
  const ev = h.dbg.commands.filter((c) => c.method === 'Input.dispatchKeyEvent');
  assert.deepEqual(ev.map((e) => [e.params.type, e.params.modifiers, e.params.text]), [['rawKeyDown', 2, undefined], ['keyUp', 2, undefined]]);
});

test('missing native host: exponential backoff and a red badge (P1-8)', async () => {
  const h = load({ connectThrows: true });
  await h.ready();
  assert.equal(h.badge.text, '!');
  assert.match(h.badge.title, /native messaging host not found/);
  const delays = [];
  for (let i = 0; i < 7; i++) {
    const t = h.timers.filter((x) => !x.cleared && x.ms >= 3000).pop();
    delays.push(t.ms);
    t.cleared = true;
    t.fn();
  }
  assert.deepEqual(delays, [3000, 6000, 12000, 24000, 48000, 60000, 60000]);
  h.chrome._connectThrows = false;
  h.timers.filter((x) => !x.cleared && x.ms >= 3000).pop().fn();
  assert.equal(h.badge.text, 'ON');
  h.port().onMessage.fire({ type: 'hello', protocol: 2 });
  assert.equal(h.get('reconnectDelay'), 3000);
});

test('standby badge when another browser serves the socket', async () => {
  const h = load();
  await h.ready();
  h.port().onMessage.fire({ type: 'standby' });
  assert.equal(h.badge.text, 'IDLE');
  h.port().onMessage.fire({ type: 'serving' });
  assert.equal(h.badge.text, 'ON');
});

test('closing an agent tab forgets it', async () => {
  const h = load();
  const tab = (await h.send('open', { url: 'https://example.com/' })).result.id;
  assert.equal((await h.send('close', { tabId: tab })).ok, true);
  assert.deepEqual(h.chrome.storage.session.data.agentTabs, []);
});

test('a Cancel that arrives before stored state loads still pauses and keeps agent tabs', async () => {
  const h = load({ session: { paused: false, agentTabs: [100] } });
  h.chrome.debugger.onDetach.fire({ tabId: 7 }, 'canceled_by_user'); // before storage.session.get resolves
  await h.ready();
  await sleep(5);
  assert.equal(h.chrome.storage.session.data.paused, true);
  assert.deepEqual(h.chrome.storage.session.data.agentTabs, [100]);
  assert.match((await h.send('eval', { tabId: 100, js: '1' })).error, /paused/);
});

test('pausing while an attach is in flight stops the command and detaches', async () => {
  const h = load();
  const tab = (await h.send('open', { url: 'https://example.com/' })).result.id;
  const p = h.send('eval', { tabId: tab, js: '1' });
  await sleep(1); // attach is now waiting in the fake debugger
  await Promise.all(h.chrome.action.onClicked.fire());
  const r = await p;
  assert.equal(r.ok, false);
  assert.match(r.error, /paused/);
  assert.equal(h.dbg.attached.has(tab), false);
  assert.equal(h.dbg.commands.filter((c) => c.method === 'Runtime.evaluate').length, 0);
});

test('re-attaching after "not attached" clears the old idle timer', async () => {
  const h = load();
  const tab = (await h.send('open', { url: 'https://example.com/' })).result.id;
  await h.send('eval', { tabId: tab, js: '1' });
  const idle = () => h.timers.filter((x) => x.ms === 60000 && !x.cleared);
  assert.equal(idle().length, 1);
  h.dbg.attached.delete(tab); // Chrome dropped the session without onDetach
  assert.equal((await h.send('eval', { tabId: tab, js: '1' })).ok, true);
  assert.equal(idle().length, 1, 'only the new session has a live idle timer');
});
