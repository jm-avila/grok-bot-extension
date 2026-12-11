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

function load({ session = {}, connectThrows = false, preAttached = [], tabGroups = false, overlayResult = {}, overlayThrows = false } = {}) {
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
  const scripts = []; // { name, args } of every chrome.scripting.executeScript call
  const groups = new Map(); // fake tab groups: id -> { id, windowId, title, color, collapsed }
  let nextGroup = 500;
  const chrome = {
    runtime: {
      id: 'fakeextid', lastError: null,
      getManifest: () => ({ version: '0.4.0' }),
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
        const t = { id: nextTab++, windowId: 1, active: false, title: 'T', url, status: 'complete', groupId: -1 };
        tabs.set(t.id, t);
        return Object.assign({}, t, { status: 'loading' }); // finished loading before anyone listened
      },
      async get(id) { const t = tabs.get(id); if (!t) throw new Error('No tab with id: ' + id + '.'); return Object.assign({}, t); },
      async update(id, p) { const t = tabs.get(id); if (!t) throw new Error('No tab with id: ' + id + '.'); Object.assign(t, p.url ? { url: p.url, status: 'loading' } : p); return Object.assign({}, t); },
      async remove(id) { tabs.delete(id); chrome.tabs.onRemoved.fire(id); },
      async query() { return [...tabs.values()].map((t) => Object.assign({}, t)); },
      onUpdated: event(), onRemoved: event(),
    },
    tabGroups: tabGroups ? {
      TAB_GROUP_ID_NONE: -1,
      async query({ windowId, title }) {
        return [...groups.values()].filter((x) => (windowId == null || x.windowId === windowId) && (title == null || x.title === title)).map((x) => Object.assign({}, x));
      },
      async update(id, p) { const x = groups.get(id); if (!x) throw new Error('No group with id: ' + id); Object.assign(x, p); return Object.assign({}, x); },
    } : undefined,
    scripting: {
      async executeScript({ func, args }) {
        scripts.push({ name: func.name, args: JSON.parse(JSON.stringify(args || [])) });
        if (func.name === 'pageOverlay') {
          if (overlayThrows) throw new Error('Cannot access contents of the page.');
          return [{ result: overlayResult[args[0].kind] }];
        }
        const r = { pageCenter: { x: 10, y: 20, ok: true, tag: 'button' }, pageText: { text: 'hi', title: 'T', url: 'u' }, pageFocus: true, pageClear: true, pageDomClick: true }[func.name];
        return [{ result: r }];
      },
    },
    windows: { async update() {} },
  };
  if (tabGroups) {
    // Like Chrome: grouping is async, and a new group starts untitled and grey.
    chrome.tabs.group = async ({ groupId, tabIds, createProperties }) => {
      await sleep(2);
      let id = groupId;
      if (id == null) { id = nextGroup++; groups.set(id, { id, windowId: (createProperties && createProperties.windowId) || 1, title: '', color: 'grey', collapsed: false }); }
      else if (!groups.has(id)) throw new Error('No group with id: ' + id);
      for (const t of tabIds) tabs.get(t).groupId = id;
      return id;
    };
  } else {
    delete chrome.tabGroups;
  }
  const quiet = { log() {}, warn() {}, error() {}, info() {} };
  const ctx = vm.createContext({
    chrome, navigator: { userAgent: 'FakeChrome/1.0' }, console: quiet,
    // Short timers (the overlay's glide wait) really run, right away; long ones are only recorded.
    setTimeout: (fn, ms) => {
      const t = { fn, ms };
      timers.push(t);
      if (ms <= 1000) setTimeout(() => { if (!t.cleared) fn(); }, 0);
      return timers.length;
    },
    clearTimeout: (id) => { if (id && timers[id - 1]) timers[id - 1].cleared = true; },
  });
  vm.runInContext(SRC, ctx, { filename: 'background.js' });
  let n = 0;
  const h = {
    chrome, ctx, posted, ports, tabs, dbg, badge, timers, scripts, groups,
    overlayOps: () => scripts.filter((s) => s.name === 'pageOverlay').map((s) => s.args[0]),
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
      const t = { id: nextTab++, windowId: 1, active: true, title: 'User', url, status: 'complete', groupId: -1 };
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
  assert.equal(hello.version, '0.4.0');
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

// ---------- 0.4.0: "Grok Bot" tab group ----------

test('open puts the tab into a new cyan "Grok Bot" group, and later tabs join it', async () => {
  const h = load({ tabGroups: true });
  const a = (await h.send('open', { url: 'https://example.com/' })).result.id;
  const b = (await h.send('open', { url: 'https://example.org/' })).result.id;
  assert.equal(h.groups.size, 1);
  const [g] = [...h.groups.values()];
  assert.deepEqual([g.title, g.color, g.collapsed], ['Grok Bot', 'cyan', false]);
  assert.equal(h.tabs.get(a).groupId, g.id);
  assert.equal(h.tabs.get(b).groupId, g.id);
});

test('concurrent opens in one window still make a single group', async () => {
  const h = load({ tabGroups: true });
  const rs = await Promise.all([1, 2, 3].map((i) => h.send('open', { url: 'https://example.com/' + i })));
  assert.deepEqual(rs.map((r) => r.ok), [true, true, true]);
  assert.equal(h.groups.size, 1);
  assert.equal(new Set(rs.map((r) => h.tabs.get(r.result.id).groupId)).size, 1);
});

test('an existing "Grok Bot" group (e.g. after a service-worker restart) is reused', async () => {
  const h = load({ tabGroups: true });
  h.groups.set(42, { id: 42, windowId: 1, title: 'Grok Bot', color: 'cyan', collapsed: false });
  h.groups.set(43, { id: 43, windowId: 1, title: 'Work', color: 'red', collapsed: false });
  const tab = (await h.send('open', { url: 'https://example.com/' })).result.id;
  assert.equal(h.tabs.get(tab).groupId, 42);
  assert.equal(h.groups.size, 2);
});

test('acting on an ungrouped agent tab groups it; user tabs and user-chosen groups are left alone', async () => {
  const h = load({ tabGroups: true });
  const tab = (await h.send('open', { url: 'https://example.com/' })).result.id;
  const gid = h.tabs.get(tab).groupId;
  h.tabs.get(tab).groupId = -1; // the user dragged it out of the group
  assert.equal((await h.send('eval', { tabId: tab, js: '1' })).ok, true);
  await sleep(20);
  assert.equal(h.tabs.get(tab).groupId, gid);
  h.groups.set(77, { id: 77, windowId: 1, title: 'Mine', color: 'red', collapsed: false });
  h.tabs.get(tab).groupId = 77; // the user moved it into their own group
  await h.send('eval', { tabId: tab, js: '1' });
  await sleep(20);
  assert.equal(h.tabs.get(tab).groupId, 77);
  const user = h.addUserTab();
  assert.equal((await h.send('eval', { tabId: user, js: '1', force: true })).ok, true);
  await sleep(20);
  assert.equal(h.tabs.get(user).groupId, -1, 'a forced user tab is never regrouped');
});

test('without chrome.tabGroups (or when grouping fails) every command still works', async () => {
  const h = load();
  assert.equal(h.chrome.tabGroups, undefined);
  const r = await h.send('open', { url: 'https://example.com/' });
  assert.equal(r.ok, true, r.error);
  assert.equal((await h.send('click', { tabId: r.result.id, selector: 'button' })).ok, true);

  const h2 = load({ tabGroups: true });
  h2.chrome.tabs.group = async () => { throw new Error('Tabs cannot be edited right now (user may be dragging a tab).'); };
  const r2 = await h2.send('open', { url: 'https://example.com/' });
  assert.equal(r2.ok, true, r2.error);
  assert.equal(h2.groups.size, 0);
});

// ---------- 0.4.0: on-page overlay ----------

test('click glides the bolt cursor to the target, waits for it, ripples, then clicks', async () => {
  const h = load({ overlayResult: { point: 300 } });
  const tab = (await h.send('open', { url: 'https://example.com/' })).result.id;
  const before = h.scripts.length;
  const r = await h.send('click', { tabId: tab, selector: 'button' });
  assert.equal(r.ok, true, r.error);
  const ops = h.scripts.slice(before).filter((s) => s.name === 'pageOverlay').map((s) => s.args[0]);
  assert.deepEqual(ops.map((o) => o.kind), ['point', 'click']);
  assert.deepEqual([ops[0].x, ops[0].y], [10, 20]);
  assert.ok(h.timers.some((t) => t.ms === 330), 'waited for the glide (300 ms + 30)');
  assert.ok(h.dbg.commands.some((c) => c.params && c.params.type === 'mousePressed'));
});

test('type points at the field and highlights it before inserting text', async () => {
  const h = load();
  const tab = (await h.send('open', { url: 'https://example.com/' })).result.id;
  const before = h.scripts.length;
  assert.equal((await h.send('type', { tabId: tab, selector: '#q', text: 'hola' })).ok, true);
  const names = h.scripts.slice(before).map((s) => s.name + (s.name === 'pageOverlay' ? ':' + s.args[0].kind : ''));
  assert.deepEqual(names.slice(0, 3), ['pageOverlay:point', 'pageOverlay:type', 'pageFocus']);
});

test('open shows the overlay badge; read commands label it', async () => {
  const h = load();
  const tab = (await h.send('open', { url: 'https://example.com/' })).result.id;
  await h.send('text', { tabId: tab });
  await h.send('snapshot', { tabId: tab });
  assert.deepEqual(h.overlayOps().map((o) => o.kind + ':' + o.label), ['show:Ready', 'show:Reading page', 'show:Scanning page']);
});

test('overlay: false (GROK_CHROME_NO_OVERLAY) injects nothing', async () => {
  const h = load();
  const tab = (await h.send('open', { url: 'https://example.com/', overlay: false })).result.id;
  for (const [cmd, a] of [['click', { selector: 'button' }], ['type', { selector: '#q', text: 'x' }], ['text', {}], ['screenshot', {}]]) {
    assert.equal((await h.send(cmd, Object.assign({ tabId: tab, overlay: false }, a))).ok, true, cmd);
  }
  assert.deepEqual(h.overlayOps(), []);
});

test('a page that refuses the overlay never breaks a command', async () => {
  const h = load({ overlayThrows: true });
  const tab = (await h.send('open', { url: 'https://example.com/' })).result.id;
  assert.equal((await h.send('click', { tabId: tab, selector: 'button' })).ok, true);
  assert.equal((await h.send('type', { tabId: tab, selector: '#q', text: 'x' })).ok, true);
  assert.equal((await h.send('text', { tabId: tab })).ok, true);
});

test('screenshots hide the overlay while capturing', async () => {
  const h = load();
  const tab = (await h.send('open', { url: 'https://example.com/' })).result.id;
  const before = h.scripts.length;
  const r = await h.send('screenshot', { tabId: tab });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual(h.scripts.slice(before).map((s) => s.args[0].kind), ['conceal', 'reveal']);
});

test('pausing removes the overlay and it fades out on its own when idle', async () => {
  const h = load();
  await h.send('open', { url: 'https://example.com/' });
  const idle = h.timers.filter((t) => t.ms === 45000 && !t.cleared);
  assert.equal(idle.length, 1);
  await Promise.all(h.chrome.action.onClicked.fire());
  await sleep(5);
  assert.equal(h.overlayOps().pop().kind, 'remove');
  assert.equal(idle[0].cleared, true);
});

test('overlay page script: isolated, hidden from assistive tech and never clickable', () => {
  const h = load();
  const src = h.get('pageOverlay').toString();
  for (const s of ["'__grok_chrome_overlay__'", "'aria-hidden', 'true'", "'data-grok-chrome-overlay', '1'", "'pointer-events': 'none'", "'z-index': '2147483647'",
    "attachShadow({ mode: 'closed' })", 'cubic-bezier(0.22, 1, 0.36, 1)', 'rgba(56,189,248,.45)', "'Grok Bot'", 'prefers-reduced-motion']) {
    assert.ok(src.includes(s), 'pageOverlay has ' + s);
  }
  assert.ok(!/innerHTML/.test(src), 'no innerHTML (Trusted Types pages)');
});

test('snapshot skips the overlay; text reads body only', () => {
  const h = load();
  const mk = (tag, name, inOverlay) => ({
    tagName: tag.toUpperCase(), type: '', id: '', href: '', innerText: name, nodeType: 1, parentElement: null,
    getAttribute: () => null, getBoundingClientRect: () => ({ width: 10, height: 10, top: 0, left: 0, bottom: 10, right: 10 }),
    closest: (s) => (inOverlay && s === '[data-grok-chrome-overlay]' ? {} : null),
  });
  const els = [mk('button', 'Pay', false), mk('div', 'Grok Bot', true), mk('a', 'Home', false)];
  Object.assign(h.ctx, {
    document: { querySelectorAll: () => els, documentElement: {}, title: 'T', body: { innerText: 'page text' } },
    location: { href: 'https://x/' }, innerHeight: 800, innerWidth: 1200,
    getComputedStyle: () => ({ visibility: 'visible', display: 'block', opacity: '1' }), CSS: { escape: (s) => s },
  });
  const snap = h.get('pageSnapshot(100)');
  assert.deepEqual(JSON.parse(JSON.stringify(snap.elements.map((e) => e.name))), ['Pay', 'Home']);
  assert.equal(h.get('pageText(100)').text, 'page text');
});
