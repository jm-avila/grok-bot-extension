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

// firefox: true loads it as Firefox would: no chrome.debugger, tabs.captureTab, port.error, and a permissions API
// (hostAccess: whether "<all_urls>" is granted).
// grant: what the permission prompt answers.
function load({ session = {}, connectThrows = false, preAttached = [], tabGroups = false, overlayResult = {}, overlayThrows = false, firefox = false, hostAccess = true, grant = true } = {}) {
  const posted = [];
  const waiters = [];
  const makePort = () => ({
    onMessage: event(), onDisconnect: event(),
    postMessage(m) { posted.push(m); for (const w of waiters.slice()) w(m); },
  });
  const ports = [];
  const tabs = new Map();
  let nextTab = 100;
  const dbg = { attached: new Set(preAttached), attachCalls: 0, detachCalls: 0, commands: [], gate: null, failShot: false };
  // Per-test hooks: page[name] overrides a page function's result (value, or function of its args);
  // overlayGate holds every pageOverlay injection until it resolves.
  const hooks = { page: {}, overlayGate: null };
  const badge = {};
  const timers = [];
  const scripts = []; // { name, args, world } of every chrome.scripting.executeScript call
  const captures = []; // Firefox tabs.captureTab calls
  const groups = new Map(); // fake tab groups: id -> { id, windowId, title, color, collapsed }
  let nextGroup = 500;
  const chrome = {
    runtime: {
      id: 'fakeextid', lastError: null,
      getManifest: () => ({ version: '0.4.1' }),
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
        if (method === 'Page.captureScreenshot') { if (dbg.failShot) throw new Error('Unable to capture screenshot'); return { data: 'iVBORw0' }; }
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
      async executeScript({ func, args, world }) {
        scripts.push({ name: func.name, args: JSON.parse(JSON.stringify(args || [])), world });
        if (func.name === 'pageOverlay') {
          if (hooks.overlayGate) await hooks.overlayGate;
          if (overlayThrows) throw new Error('Cannot access contents of the page.');
          return [{ result: overlayResult[args[0].kind] }];
        }
        if (func.name in hooks.page) { const v = hooks.page[func.name]; return [{ result: typeof v === 'function' ? v(...args) : v }]; }
        const r = {
          pageCenter: { x: 10, y: 20, ok: true, tag: 'button' }, pageText: { text: 'hi', title: 'T', url: 'u' }, pageFocus: true, pageClear: true, pageDomClick: true,
          pageSynthClick: true, pageInsertText: true, pagePress: { action: 'none' }, pageEval: { value: 42 }, pageSetValue: true,
        }[func.name];
        return [{ result: r }];
      },
    },
    windows: { async update() {} },
  };
  if (firefox) {
    delete chrome.debugger;
    chrome.tabs.captureTab = async (tabId, opts) => {
      captures.push({ tabId, opts });
      if (dbg.failShot) throw new Error('Unable to capture tab');
      return 'data:image/png;base64,iVBORw0';
    };
  }
  if (firefox || !hostAccess) {
    const granted = { all: hostAccess };
    chrome.permissions = {
      granted, requests: 0,
      async contains(p) { return p.origins[0] === '<all_urls>' && granted.all; },
      async request() {
        chrome.permissions.requests++;
        if (!grant) return false;
        granted.all = true;
        chrome.permissions.onAdded.fire({ origins: ['<all_urls>'] });
        return true;
      },
      onAdded: event(), onRemoved: event(),
    };
  }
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
    // Like Chrome: a group disappears with its last tab.
    chrome.tabs.ungroup = async (tabIds) => {
      for (const t of tabIds) tabs.get(t).groupId = -1;
      for (const id of [...groups.keys()]) if (![...tabs.values()].some((t) => t.groupId === id)) groups.delete(id);
    };
  } else {
    delete chrome.tabGroups;
  }
  const quiet = { log() {}, warn() {}, error() {}, info() {} };
  const ctx = vm.createContext({
    chrome, navigator: { userAgent: firefox ? 'Mozilla/5.0 Firefox/146.0' : 'FakeChrome/1.0' }, console: quiet,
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
    chrome, ctx, posted, ports, tabs, dbg, badge, timers, scripts, groups, hooks, captures,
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
  assert.equal(hello.version, '0.4.1');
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

test('click glides the dart cursor to the target, waits for it, ripples, then clicks', async () => {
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

// ---------- 0.4.0 review: tab group edge cases ----------

test('a tab dragged to another window gets that window\'s own "Grok Bot" group', async () => {
  const h = load({ tabGroups: true });
  const tab = (await h.send('open', { url: 'https://example.com/' })).result.id;
  const first = h.tabs.get(tab).groupId;
  Object.assign(h.tabs.get(tab), { windowId: 2, groupId: -1 }); // Chrome ungroups a tab that changes window
  assert.equal((await h.send('eval', { tabId: tab, js: '1' })).ok, true);
  await sleep(20);
  const g = h.groups.get(h.tabs.get(tab).groupId);
  assert.notEqual(g.id, first, 'not pulled back into the first window\'s group');
  assert.deepEqual([g.windowId, g.title, g.color], [2, 'Grok Bot', 'cyan']);
});

test('a pinned agent tab is not grouped (grouping would unpin it)', async () => {
  const h = load({ tabGroups: true });
  const tab = (await h.send('open', { url: 'https://example.com/' })).result.id;
  Object.assign(h.tabs.get(tab), { pinned: true, groupId: -1 });
  assert.equal((await h.send('eval', { tabId: tab, js: '1' })).ok, true);
  await sleep(20);
  assert.equal(h.tabs.get(tab).groupId, -1);
});

test('a grouping call that never answers neither hangs open nor blocks the next tab', async () => {
  const h = load({ tabGroups: true });
  const group = h.chrome.tabs.group;
  h.chrome.tabs.group = () => new Promise(() => {});
  const p = h.send('open', { url: 'https://example.com/' });
  await sleep(20);
  const guard = h.timers.filter((t) => t.ms === 2500 && !t.cleared);
  assert.equal(guard.length, 1, 'grouping is time-boxed');
  guard[0].fn();
  const r = await p;
  assert.equal(r.ok, true, r.error);
  h.chrome.tabs.group = group;
  const r2 = await h.send('open', { url: 'https://example.org/' });
  assert.equal(r2.ok, true, r2.error);
  assert.equal(h.groups.get(h.tabs.get(r2.result.id).groupId).title, 'Grok Bot');
});

test('if the new group cannot be titled, no untitled group is left behind', async () => {
  const h = load({ tabGroups: true });
  const update = h.chrome.tabGroups.update;
  h.chrome.tabGroups.update = async () => { throw new Error('Tabs cannot be edited right now (user may be dragging a tab).'); };
  const a = await h.send('open', { url: 'https://example.com/' });
  assert.equal(a.ok, true, a.error);
  assert.equal(h.tabs.get(a.result.id).groupId, -1);
  assert.equal(h.groups.size, 0);
  h.chrome.tabGroups.update = update;
  assert.equal((await h.send('eval', { tabId: a.result.id, js: '1' })).ok, true); // the next command tries again
  await sleep(20);
  assert.deepEqual([...h.groups.values()].map((g) => g.title), ['Grok Bot']);
  assert.notEqual(h.tabs.get(a.result.id).groupId, -1);
});

// ---------- 0.4.0 review: overlay driver ----------

test('click measures the target again after the glide and clicks where it is now', async () => {
  const h = load({ overlayResult: { point: 300 } });
  const tab = (await h.send('open', { url: 'https://example.com/' })).result.id;
  const spots = [{ x: 10, y: 20, ok: true, tag: 'button' }, { x: 10, y: 180, ok: true, tag: 'button' }]; // a banner pushed it down
  let n = 0;
  h.hooks.page.pageCenter = () => spots[Math.min(n++, 1)];
  const r = await h.send('click', { tabId: tab, selector: 'button' });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual([r.result.x, r.result.y], [10, 180]);
  const press = h.dbg.commands.find((c) => c.params && c.params.type === 'mousePressed');
  assert.deepEqual([press.params.x, press.params.y], [10, 180]);
  const ops = h.overlayOps();
  assert.deepEqual([ops.at(-2).kind, ops.at(-2).y, ops.at(-1).kind, ops.at(-1).y], ['point', 20, 'click', 180]);

  // No glide (reduced motion, background tab, overlay off): nothing to wait for, so one measurement is enough.
  const h2 = load();
  const tab2 = (await h2.send('open', { url: 'https://example.com/' })).result.id;
  await h2.send('click', { tabId: tab2, selector: 'button' });
  assert.equal(h2.scripts.filter((s) => s.name === 'pageCenter').length, 1);
});

test('a target that vanishes during the glide is still clicked where it was measured', async () => {
  const h = load({ overlayResult: { point: 300 } });
  const tab = (await h.send('open', { url: 'https://example.com/' })).result.id;
  let n = 0;
  h.hooks.page.pageCenter = () => (n++ ? null : { x: 10, y: 20, ok: true, tag: 'button' });
  const r = await h.send('click', { tabId: tab, selector: 'button' });
  assert.equal(r.ok, true, r.error);
  assert.deepEqual([r.result.method, r.result.x, r.result.y], ['cdp', 10, 20]);
});

test('screenshot always reveals the overlay again, even when the capture fails', async () => {
  const h = load();
  const tab = (await h.send('open', { url: 'https://example.com/' })).result.id;
  h.dbg.failShot = true;
  const before = h.scripts.length;
  const r = await h.send('screenshot', { tabId: tab });
  assert.equal(r.ok, false);
  assert.match(r.error, /Unable to capture/);
  assert.deepEqual(h.scripts.slice(before).map((s) => s.args[0].kind), ['conceal', 'reveal']);
});

test('screenshot conceals an overlay drawn earlier: with overlay: false, and after a service-worker restart', async () => {
  const h = load();
  const tab = (await h.send('open', { url: 'https://example.com/' })).result.id; // draws the overlay
  const before = h.scripts.length;
  assert.equal((await h.send('screenshot', { tabId: tab, overlay: false })).ok, true);
  assert.deepEqual(h.scripts.slice(before).map((s) => s.args[0].kind), ['conceal', 'reveal']);

  const h2 = load({ session: { paused: false, agentTabs: [100] } }); // restarted: no memory of having drawn one
  assert.equal(h2.addUserTab('https://example.com/'), 100);
  assert.equal((await h2.send('screenshot', { tabId: 100 })).ok, true);
  assert.deepEqual(h2.overlayOps().map((o) => o.kind), ['conceal', 'reveal']);
});

test('a page that refuses scripts can still be screenshotted', async () => {
  const h = load({ overlayThrows: true });
  const tab = (await h.send('open', { url: 'https://example.com/' })).result.id;
  const r = await h.send('screenshot', { tabId: tab });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.result.data, 'iVBORw0');
});

test('pausing while the overlay is being drawn still takes it down', async () => {
  const h = load();
  let release;
  h.hooks.overlayGate = new Promise((r) => { release = r; });
  const p = h.send('open', { url: 'https://example.com/' });
  await sleep(20); // open is now waiting for its "Ready" badge
  assert.deepEqual(h.overlayOps().map((o) => o.kind), ['show']);
  await Promise.all(h.chrome.action.onClicked.fire()); // the user pauses: nothing is known to be drawn yet
  release();
  assert.equal((await p).ok, true);
  await sleep(5);
  assert.equal(h.overlayOps().pop().kind, 'remove');
  assert.equal(h.timers.filter((t) => t.ms === 45000 && !t.cleared).length, 0, 'no idle timer for a removed overlay');
});

// ---------- 0.4.0 review: the overlay page script itself, run against a small fake DOM ----------

// Installs a fake page into the vm context. Enough DOM for pageOverlay: elements, a shadow root, style, classList,
// animate() (recorded, finished by hand), getComputedStyle and DOMMatrixReadOnly for the mid-flight position.
function fakePage(h, { reduce = false, hidden = false } = {}) {
  const animations = [];
  class Node {
    constructor(tag) {
      this.tagName = tag; this.children = []; this.parent = null; this.attrs = {}; this.className = ''; this.textContent = ''; this.id = '';
      const props = {};
      this.style = { props, setProperty(k, v, prio) { props[k] = v + (prio ? ' !' + prio : ''); } };
      const names = () => new Set(this.className.split(' ').filter(Boolean));
      this.classList = {
        add: (c) => { this.className = [...names().add(c)].join(' '); },
        remove: (c) => { const s = names(); s.delete(c); this.className = [...s].join(' '); },
        contains: (c) => names().has(c),
      };
    }
    appendChild(n) { n.remove(); n.parent = this; this.children.push(n); return n; }
    remove() { if (this.parent) { const i = this.parent.children.indexOf(this); if (i >= 0) this.parent.children.splice(i, 1); this.parent = null; } }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    get isConnected() { let n = this; while (n.parent) n = n.parent; return n === html; }
    get offsetWidth() { return 0; }
    attachShadow(o) { const r = new Node('#shadow-root'); r.mode = o.mode; r.parent = this; this.shadow = r; return r; }
    animate(frames, opts) {
      let done;
      const a = { target: this, frames, opts, playState: 'running', cancelled: false, finished: new Promise((r) => { done = r; }) };
      a.cancel = () => { a.cancelled = true; a.playState = 'idle'; };
      a.finish = () => { a.playState = 'finished'; done(); };
      animations.push(a);
      return a;
    }
    getBoundingClientRect() { return this.rect; }
    scrollIntoView(o) { this.scrolledWith = o; }
    all() { return [this].concat(...this.children.map((c) => c.all()), this.shadow ? this.shadow.all() : []); }
  }
  const html = new Node('html');
  const targets = {};
  const page = {
    html, animations, targets, Node,
    hosts: () => html.children.filter((c) => c.attrs['data-grok-chrome-overlay'] === '1'),
    part: (cls) => html.all().find((n) => n.classList.contains(cls)),
    parts: (cls) => html.all().filter((n) => n.classList.contains(cls)),
    cursorAnims: () => animations.filter((a) => a.target.classList.contains('cursor')),
    op: (o) => h.get('pageOverlay')(o),
  };
  Object.assign(h.ctx, {
    document: {
      documentElement: html, visibilityState: hidden ? 'hidden' : 'visible',
      getElementById: (id) => html.children.find((c) => c.id === id) || null,
      createElement: (t) => new Node(t), createElementNS: (ns, t) => new Node(t),
      querySelector: (s) => { if (s.includes('[')) throw new SyntaxError('not a valid selector'); return targets[s] || null; },
    },
    matchMedia: () => ({ matches: reduce }), innerWidth: 1200, innerHeight: 800,
    getComputedStyle: (el) => ({ transform: el.computedTransform || 'none' }),
    DOMMatrixReadOnly: class { constructor(s) { const m = /matrix\(([^)]+)\)/.exec(s); const v = m ? m[1].split(',').map(Number) : [1, 0, 0, 1, 0, 0]; this.m41 = v[4]; this.m42 = v[5]; } },
    CSSStyleSheet: class { replaceSync(css) { this.css = css; } },
  });
  h.ctx.window = h.ctx;
  return page;
}
const at = (x, y) => 'translate3d(' + (x - 5) + 'px,' + (y - 4) + 'px,0)';

test('overlay page: one inert host on <html>, reused; a stale host from an earlier extension context is replaced', () => {
  const h = load();
  const page = fakePage(h);
  assert.equal(page.op({ kind: 'show', label: 'Ready' }), 0);
  assert.equal(page.op({ kind: 'show', label: 'Reading page' }), 0);
  assert.equal(page.hosts().length, 1);
  const host = page.hosts()[0];
  assert.equal(host.parent, page.html, 'outside <body>, so body.innerText never sees it');
  assert.deepEqual([host.attrs['aria-hidden'], host.attrs.inert, host.shadow.mode], ['true', '', 'closed']);
  assert.deepEqual([host.style.props.all, host.style.props['pointer-events']], ['initial !important', 'none !important']);
  assert.equal(page.part('act').textContent, 'Reading page');
  assert.ok(page.part('wrap').classList.contains('on'));
  const sheet = host.shadow.adoptedStyleSheets[0].css;
  assert.match(sheet, /prefers-reduced-motion:reduce\)\{[^}]*animation:none/, 'looping animations stop under reduced motion');

  // The extension was reloaded: the old host is still in the page, but its state lived in the old isolated world.
  const h2 = load();
  const page2 = fakePage(h2);
  const stale = new page2.Node('div');
  stale.id = '__grok_chrome_overlay__';
  page2.html.appendChild(stale);
  page2.op({ kind: 'show', label: 'Ready' });
  assert.equal(stale.parent, null, 'stale host removed');
  assert.equal(page2.hosts().length, 1);
  assert.equal(page2.html.children.length, 1);
});

test('overlay page: remove, conceal and reveal never build an overlay, and clear a stale one', () => {
  const h = load();
  const page = fakePage(h);
  for (const kind of ['remove', 'conceal', 'reveal']) assert.equal(page.op({ kind }), 0);
  assert.equal(page.html.children.length, 0);
  const stale = new page.Node('div');
  stale.id = '__grok_chrome_overlay__';
  page.html.appendChild(stale);
  page.op({ kind: 'conceal' });
  assert.equal(page.html.children.length, 0);

  // A document with no root element is left alone.
  h.ctx.document.documentElement = null;
  h.ctx.document.getElementById = () => null;
  assert.equal(page.op({ kind: 'show', label: 'Ready' }), 0);
  assert.equal(page.animations.length, 0);
});

test('overlay page: the dart\'s nose tip is the hot spot and rests exactly on the target', () => {
  const h = load();
  const page = fakePage(h);
  page.op({ kind: 'point', x: 300, y: 200, label: 'Clicking' });
  const cursor = page.part('cursor');
  assert.equal(cursor.style.transform, at(300, 200));
  const svg = cursor.children[0];
  assert.equal(svg.attrs.viewBox, '0 0 64 64');
  assert.equal(svg.children.length, 3, 'two facets and the cyan core, built as DOM nodes');
  const scale = Number(svg.attrs.width) / 64;
  assert.ok(svg.children[0].attrs.d.startsWith('M10 8') && svg.children[1].attrs.d.startsWith('M10 8'), 'both facets start at the nose tip (10, 8)');
  const verts = svg.children.flatMap((p) => p.attrs.d.match(/-?\d+(\.\d+)?/g).map(Number));
  assert.ok(Math.min(...verts.filter((_, i) => i % 2 === 0)) >= 10 && Math.min(...verts.filter((_, i) => i % 2 === 1)) >= 8, 'nothing sticks out past the nose tip');
  assert.equal(10 * scale, 5, 'tip x');
  assert.equal(8 * scale, 4, 'tip y');
  assert.match(h.get('pageOverlay').toString(), /transform-origin:5px 4px/, 'the press animation scales around the tip');
});

test('overlay page: the status badge shows the Stealth Dart too', () => {
  const h = load();
  const page = fakePage(h);
  page.op({ kind: 'show', label: 'Ready' });
  const pill = page.part('pill');
  const svg = pill.children.find((c) => c.tagName === 'svg');
  assert.ok(svg, 'badge has an icon');
  assert.deepEqual(svg.children.map((c) => c.attrs.d), ['M10 8L54 27L35 34L27 54L10 8Z', 'M10 8L35 34L27 54L10 8Z', 'M15 13L34 33']);
});


test('overlay page: glide time grows with distance, eases in and out, and ends on the target', () => {
  const h = load();
  const page = fakePage(h);
  const far = page.op({ kind: 'point', x: 100, y: 100 }); // first glide: in from the bottom-right corner
  assert.equal(far, 560);
  const [a] = page.cursorAnims();
  assert.equal(a.frames[0].transform, at(1128, 736));
  assert.equal(a.frames.at(-1).transform, at(100, 100));
  assert.deepEqual([a.opts.duration, a.opts.easing, a.opts.fill], [560, 'cubic-bezier(0.4, 0, 0.2, 1)', undefined]);
  const mid = /translate3d\(([-\d.]+)px,([-\d.]+)px/.exec(a.frames[6].transform).slice(1).map(Number);
  const off = Math.hypot(mid[0] + 5 - 614, mid[1] + 4 - 418); // distance from the straight line's midpoint
  assert.ok(off > 5 && off <= 28, 'slightly bowed path, off by ' + off);
  a.finish();
  assert.equal(page.op({ kind: 'point', x: 400, y: 100 }), Math.round(220 + 300 * 0.32));
  page.cursorAnims()[1].finish();
  assert.equal(page.op({ kind: 'point', x: 410, y: 100 }), 260, 'short hops keep a minimum duration');
  page.cursorAnims()[2].finish();
  assert.equal(page.op({ kind: 'point', x: 410, y: 100 }), 0, 'already there: nothing to wait for');
  assert.equal(page.cursorAnims().length, 3);
});

test('overlay page: a glide interrupted mid-flight continues from where the cursor is', () => {
  const h = load();
  const page = fakePage(h);
  page.op({ kind: 'point', x: 100, y: 100 });
  const [first] = page.cursorAnims();
  page.part('cursor').computedTransform = 'matrix(1, 0, 0, 1, 595, 396)'; // halfway there (tip at 600, 400)
  page.op({ kind: 'point', x: 900, y: 300 });
  const second = page.cursorAnims()[1];
  assert.equal(first.cancelled, true, 'the old glide no longer fights the new one');
  assert.equal(second.frames[0].transform, at(600, 400), 'no jump back to the old target');
  assert.equal(second.frames.at(-1).transform, at(900, 300));
  assert.equal(second.opts.duration, Math.round(220 + Math.hypot(300, 100) * 0.32));

  // A click somewhere else while it is still moving snaps the cursor onto the click point.
  page.op({ kind: 'click', x: 50, y: 60 });
  assert.equal(second.cancelled, true);
  assert.equal(page.part('cursor').style.transform, at(50, 60));
  assert.equal(page.parts('ring').length, 2);
});

test('overlay page: reduced motion and background tabs get no glide and no wait', () => {
  const h = load();
  const page = fakePage(h, { reduce: true });
  assert.equal(page.op({ kind: 'point', x: 300, y: 200 }), 0);
  assert.equal(page.part('cursor').style.transform, at(300, 200));
  assert.ok(page.part('cursor').classList.contains('shown'));
  assert.equal(page.cursorAnims().length, 0);
  page.op({ kind: 'click', x: 300, y: 200, rect: { left: 250, top: 180, width: 100, height: 40 } });
  assert.deepEqual([page.parts('ring').length, page.parts('core').length, page.parts('hl').length], [0, 1, 1], 'a plain fade instead of the ripple');

  const h2 = load();
  const page2 = fakePage(h2, { hidden: true });
  assert.equal(page2.op({ kind: 'point', x: 300, y: 200 }), 0);
  page2.op({ kind: 'click', x: 300, y: 200, rect: { left: 250, top: 180, width: 100, height: 40 } });
  assert.equal(page2.animations.length, 0, 'nothing is animated where nothing is rendered');
  assert.equal(page2.part('cursor').style.transform, at(300, 200), 'but the cursor is in place when the user switches to the tab');
  page2.op({ kind: 'remove' });
  assert.equal(page2.html.children.length, 0, 'removed at once: a fade would never finish there');
});

test('overlay page: type points inside the field, scrolling exactly as the focus step will', () => {
  const h = load();
  const page = fakePage(h);
  const field = new page.Node('input');
  field.rect = { left: 200, top: 300, width: 400, height: 40, right: 600, bottom: 340 };
  page.targets['#q'] = field;
  page.op({ kind: 'point', selector: '#q', action: 'type', label: 'Typing' });
  assert.deepEqual(Object.entries(field.scrolledWith), [['block', 'center'], ['behavior', 'instant']]);
  assert.equal(page.part('cursor').style.transform, at(218, 320));
  page.op({ kind: 'type', selector: '#q', label: 'Typing' });
  const hl = page.part('hl');
  assert.deepEqual([hl.style.left, hl.style.top, hl.style.width, hl.style.height], ['196px', '296px', '408px', '48px']);
  assert.equal(page.op({ kind: 'point', selector: 'no such thing', action: 'type' }), 0);
  assert.equal(page.op({ kind: 'point', selector: 'a[', action: 'type' }), 0, 'an invalid selector is not the overlay\'s problem');
});

test('overlay page: two screenshots in flight keep it hidden until both are done', () => {
  const h = load();
  const page = fakePage(h);
  page.op({ kind: 'show', label: 'Ready' });
  const hidden = () => page.part('wrap').classList.contains('hidden');
  page.op({ kind: 'conceal' });
  page.op({ kind: 'conceal' });
  page.op({ kind: 'reveal' });
  assert.equal(hidden(), true);
  page.op({ kind: 'reveal' });
  assert.equal(hidden(), false);
  page.op({ kind: 'reveal' }); // one too many is harmless
  page.op({ kind: 'conceal' });
  assert.equal(hidden(), true);
});

test('overlay page: fades out on remove, and removes itself if the extension never comes back', async () => {
  const h = load();
  const page = fakePage(h);
  page.op({ kind: 'show', label: 'Ready' });
  const first = page.hosts()[0];
  page.op({ kind: 'remove' });
  assert.equal(first.id, '__grok_chrome_overlay__-closing');
  const fade = page.animations.at(-1);
  assert.deepEqual([fade.frames[0].opacity, fade.frames[1].opacity, fade.opts.fill], [1, 0, 'forwards']);
  page.op({ kind: 'show', label: 'Ready' }); // a new command during the fade gets a fresh overlay
  assert.equal(page.hosts().length, 2);
  fade.finish();
  await sleep(0);
  assert.deepEqual(page.hosts().map((x) => x.id), ['__grok_chrome_overlay__']);

  const live = () => h.timers.filter((t) => t.ms === 60000 && !t.cleared);
  assert.equal(live().length, 1, 'one self-removal timer, however many commands ran');
  page.op({ kind: 'show', label: 'Reading page' });
  assert.equal(live().length, 1, 'each command restarts it');
  live()[0].fn(); // the service worker was stopped, or the extension reloaded: nobody sent "remove"
  page.animations.at(-1).finish();
  await sleep(0);
  assert.equal(page.html.children.length, 0);
});

// ---------- Firefox ('dom' engine: no chrome.debugger) ----------

const plain = (v) => JSON.parse(JSON.stringify(v));

test('Firefox: loads without the debugger API, says hello and reports the dom engine', async () => {
  const h = load({ firefox: true });
  await h.ready();
  await sleep(5);
  assert.match(h.posted.find((m) => m.type === 'hello').browser, /Firefox/);
  assert.equal(h.badge.text, 'ON');
  const ping = (await h.send('ping')).result;
  assert.deepEqual([ping.engine, ping.hostAccess, plain(ping.attachedTabs)], ['dom', true, []]);
  assert.equal((await load().send('ping')).result.engine, 'cdp', 'Chrome keeps the debugger engine');
});

test('Firefox: click, type, press, eval and screenshot run through scripting and captureTab', async () => {
  const h = load({ firefox: true });
  const tab = (await h.send('open', { url: 'https://example.com/' })).result.id;
  const names = () => h.scripts.filter((s) => s.name !== 'pageOverlay');

  const c = await h.send('click', { tabId: tab, selector: '#buy' });
  assert.equal(c.ok, true, c.error);
  assert.deepEqual(plain(c.result), { method: 'dom', x: 10, y: 20, tag: 'button', covered: false });
  assert.deepEqual(names().at(-1), { name: 'pageSynthClick', args: ['#buy', 10, 20], world: undefined });

  const t = await h.send('type', { tabId: tab, selector: '#q', text: 'héllo' });
  assert.equal(t.ok, true, t.error);
  assert.deepEqual([t.result.method, t.result.chars], ['dom', 5]);
  assert.deepEqual(names().slice(-2).map((s) => s.name), ['pageFocus', 'pageInsertText']);
  // execCommand refused (e.g. a <select>): the value setter takes over.
  h.hooks.page.pageInsertText = false;
  assert.equal((await h.send('type', { tabId: tab, selector: '#q', text: 'x' })).ok, true);
  assert.deepEqual(names().slice(-2).map((s) => s.name), ['pageInsertText', 'pageSetValue']);
  h.hooks.page.pageInsertText = null;
  assert.match((await h.send('type', { tabId: tab, selector: '#gone', text: 'x' })).error, /no element matches #gone/);

  h.hooks.page.pagePress = { action: 'selectAll' };
  const p = await h.send('press', { tabId: tab, key: 'Control+a' });
  assert.deepEqual(plain(p.result), { pressed: 'Control+a', method: 'dom', action: 'selectAll' });
  assert.deepEqual(names().at(-1).args[0], { key: 'a', code: 'KeyA', vk: 65, modifiers: 2 });

  const e = await h.send('eval', { tabId: tab, js: '6 * 7' });
  assert.equal(e.result, 42);
  assert.deepEqual(names().at(-1), { name: 'pageEval', args: ['6 * 7'], world: 'MAIN' });

  const before = h.scripts.length;
  const s = await h.send('screenshot', { tabId: tab });
  assert.equal(s.ok, true, s.error);
  assert.equal(s.result.data, 'iVBORw0');
  assert.deepEqual(plain(h.captures), [{ tabId: tab, opts: { format: 'png' } }]);
  assert.deepEqual(h.scripts.slice(before).map((x) => x.args[0].kind), ['conceal', 'reveal'], 'overlay kept out of the shot');

  assert.equal(h.dbg.commands.length + h.dbg.attachCalls, 0, 'never touched a debugger');
  assert.deepEqual([(await h.send('text', { tabId: tab })).ok, (await h.send('snapshot', { tabId: tab })).ok, (await h.send('close', { tabId: tab })).ok], [true, true, true]);
});

test('Firefox: agent-only tabs and pause still apply; the pause message names only the toolbar button', async () => {
  const h = load({ firefox: true });
  const user = h.addUserTab();
  assert.match((await h.send('eval', { tabId: user, js: '1' })).error, /not opened by the agent/);
  assert.equal(h.scripts.filter((s) => s.name === 'pageEval').length, 0);
  await Promise.all(h.chrome.action.onClicked.fire());
  const r = await h.send('eval', { tabId: user, js: '1', force: true });
  assert.match(r.error, /paused by the user \(the toolbar button\)/);
  assert.doesNotMatch(r.error, /debugging bar/);
});

test('Firefox: eval reports page exceptions, and explains a CSP that forbids eval', async () => {
  const h = load({ firefox: true });
  const tab = (await h.send('open', { url: 'https://example.com/' })).result.id;
  h.hooks.page.pageEval = { error: 'ReferenceError: nope is not defined' };
  assert.equal((await h.send('eval', { tabId: tab, js: 'nope' })).error, 'ReferenceError: nope is not defined');
  h.hooks.page.pageEval = { error: 'EvalError: call to eval() blocked by CSP' };
  assert.match((await h.send('eval', { tabId: tab, js: '1' })).error, /blocked by CSP .*Content-Security-Policy forbids eval/);
  h.hooks.page.pageEval = { value: null };
  assert.equal((await h.send('eval', { tabId: tab, js: 'null' })).result, null);
});

test('Firefox: a failing capture still reveals the overlay; without captureTab only the selected tab is captured', async () => {
  const h = load({ firefox: true });
  const tab = (await h.send('open', { url: 'https://example.com/' })).result.id;
  h.dbg.failShot = true;
  const before = h.scripts.length;
  assert.match((await h.send('screenshot', { tabId: tab })).error, /Unable to capture tab/);
  assert.deepEqual(h.scripts.slice(before).map((x) => x.args[0].kind), ['conceal', 'reveal']);

  delete h.chrome.tabs.captureTab;
  const visible = [];
  h.chrome.tabs.captureVisibleTab = async (windowId, opts) => { visible.push([windowId, opts.format]); return 'data:image/png;base64,QUJD'; };
  assert.match((await h.send('screenshot', { tabId: tab })).error, /selected tab .*run activate first/);
  h.tabs.get(tab).active = true;
  assert.equal((await h.send('screenshot', { tabId: tab })).result.data, 'QUJD');
  assert.deepEqual(visible, [[1, 'png']]);
});

test('Firefox: the native host error comes from port.error', async () => {
  const h = load({ firefox: true });
  await h.ready();
  const p = h.port();
  p.error = { message: 'No such native application com.grok.chrome_bridge' };
  p.onDisconnect.fire(p);
  assert.equal(h.badge.text, '!');
  assert.match(h.badge.title, /No such native application/);
});

test('Firefox: without website access the badge says so, errors explain it, and the toolbar button asks for it', async () => {
  const h = load({ firefox: true, hostAccess: false });
  await h.ready();
  await sleep(5);
  assert.equal(h.badge.text, '!');
  assert.match(h.badge.title, /needs access to websites.*Click to allow/);
  assert.equal((await h.send('ping')).result.hostAccess, false);
  const tab = (await h.send('open', { url: 'https://example.com/' })).result.id;
  h.hooks.page.pageText = () => { throw new Error('Missing host permission for the tab'); };
  assert.match((await h.send('text', { tabId: tab })).error, /Missing host permission.*no access to websites: ask the user to click its toolbar button/);

  await Promise.all(h.chrome.action.onClicked.fire()); // asks, does not pause
  await sleep(5);
  assert.equal(h.chrome.permissions.requests, 1);
  assert.equal(h.chrome.storage.session.data.paused, false, 'not paused');
  assert.equal(h.badge.text, 'ON');
  await Promise.all(h.chrome.action.onClicked.fire()); // now it pauses as usual
  assert.equal(h.chrome.storage.session.data.paused, true);

  // Revoked later in about:addons.
  h.chrome.permissions.granted.all = false;
  await Promise.all(h.chrome.permissions.onRemoved.fire({ origins: ['<all_urls>'] }));
  assert.equal((await h.send('ping')).result.hostAccess, false);
});

test('a dismissed permission prompt never takes the pause button away; Chrome never prompts', async () => {
  const h = load({ firefox: true, hostAccess: false, grant: false });
  await h.ready();
  await sleep(5);
  await Promise.all(h.chrome.action.onClicked.fire()); // asks once; the user says no
  assert.equal(h.chrome.permissions.requests, 1);
  assert.equal(h.badge.text, '!');
  await Promise.all(h.chrome.action.onClicked.fire()); // the next click pauses
  assert.equal(h.chrome.permissions.requests, 1);
  assert.equal(h.chrome.storage.session.data.paused, true);
  assert.equal(h.badge.text, 'OFF');

  const c = load({ hostAccess: false }); // Chrome with site access set to "On click"
  await c.ready();
  await sleep(5);
  assert.equal(c.badge.text, '!', 'the badge still says it lacks access');
  await Promise.all(c.chrome.action.onClicked.fire());
  assert.equal(c.chrome.permissions.requests, 0);
  assert.equal(c.chrome.storage.session.data.paused, true, 'the button pauses as before');
});

test("Firefox: open waits for the page, not the initial about:blank that is already 'complete'", async () => {
  const h = load({ firefox: true });
  let id;
  h.chrome.tabs.create = async ({ url }) => {
    id = h.addUserTab('about:blank');
    Object.assign(h.tabs.get(id), { active: false, wanted: url });
    return h.chrome.tabs.get(id);
  };
  let done = false;
  const p = h.send('open', { url: 'https://example.com/' }).then((r) => { done = true; return r; });
  await sleep(20);
  assert.equal(done, false, 'about:blank is not the page');
  Object.assign(h.tabs.get(id), { url: 'https://example.com/', status: 'complete' });
  h.chrome.tabs.onUpdated.fire(id, { status: 'loading' });
  h.chrome.tabs.onUpdated.fire(id, { status: 'complete' });
  const r = await p;
  assert.equal(r.ok, true, r.error);
  assert.equal(r.result.url, 'https://example.com/');
  assert.equal(r.result.timedOut, undefined);
});

// ---------- Firefox page functions, against small fake DOMs ----------

// Elements record the events they get; dispatchEvent returns false for types listed in el.cancel.
function fakeDom(h) {
  const calls = { exec: [], scroll: [] };
  const doc = {
    activeElement: null, body: null, documentElement: { scrollHeight: 5000 }, sel: {}, focusables: [],
    querySelector: (s) => doc.sel[s] || null,
    querySelectorAll: () => doc.focusables,
    execCommand: (cmd, ui, v) => { calls.exec.push(v === undefined ? [cmd] : [cmd, v]); return doc.execResult !== false; },
  };
  const el = (tag, props = {}) => {
    const e = Object.assign({
      tagName: tag.toUpperCase(), attrs: {}, events: [], cancel: [], clicked: 0, focused: 0, tabIndex: 0, disabled: false, isContentEditable: false,
      getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; },
      dispatchEvent(ev) { this.events.push(ev.type); this.lastInit = ev; return !this.cancel.includes(ev.type); },
      click() { this.clicked++; }, focus() { this.focused++; doc.activeElement = this; },
      contains(n) { return n === this; }, closest() { return this.focusable ? this : null; }, getClientRects() { return [{}]; },
      select() { this.selected = true; },
    }, props);
    return e;
  };
  class Ev { constructor(type, init) { Object.assign(this, init); this.type = type; } }
  doc.body = el('body');
  Object.assign(h.ctx, {
    document: doc, window: h.ctx, innerHeight: 800, scrollX: 0,
    KeyboardEvent: Ev, MouseEvent: Ev, PointerEvent: Ev,
    scrollBy: (x, y) => calls.scroll.push(['by', x, y]), scrollTo: (x, y) => calls.scroll.push(['to', x, y]),
  });
  return { doc, el, calls, press: (spec) => plain(h.get('pagePress')(h.get('parseKey')(spec))) };
}

test('Firefox page: pagePress types characters, edits, submits, moves focus and scrolls', () => {
  const h = load({ firefox: true });
  const { doc, el, calls, press } = fakeDom(h);
  const submit = el('button', { type: 'submit' });
  // type="FOO" is still a text field: the browser normalizes el.type to 'text'.
  const input = el('input', { type: 'text', attrs: { type: 'FOO' } });
  const form = { elements: [input, submit], requestSubmit() { this.requested = true; } };
  input.form = form;
  doc.activeElement = input;

  assert.deepEqual(press('x'), { action: 'insertText' });
  assert.deepEqual(input.events, ['keydown', 'keypress', 'keyup']);
  assert.equal(input.lastInit.key, 'x');
  assert.equal(input.lastInit.keyCode, 88);
  assert.deepEqual(calls.exec.pop(), ['insertText', 'x']);
  assert.deepEqual(press('Backspace'), { action: 'delete' });
  assert.deepEqual(calls.exec.pop(), ['delete']);
  assert.deepEqual(press('Control+a'), { action: 'selectAll' });
  assert.equal(input.selected, true);
  assert.equal(input.lastInit.ctrlKey, true);
  assert.deepEqual(press('Enter'), { action: 'submit' });
  assert.equal(submit.clicked, 1, 'implicit submission clicks the default button');
  submit.disabled = true;
  assert.deepEqual(press('Enter'), { action: 'none' }, 'a disabled default button blocks submission');
  assert.equal(submit.clicked, 1);
  form.elements = [input];
  press('Enter');
  assert.equal(form.requested, true, 'no submit button: requestSubmit');
  const checkbox = el('input', { type: 'checkbox' });
  doc.activeElement = checkbox;
  const before = calls.exec.length;
  assert.deepEqual(press('x'), { action: 'none' }, 'not a text field');
  assert.equal(calls.exec.length, before);
  doc.activeElement = input;

  // The page handled keydown itself (preventDefault): no default action.
  input.cancel = ['keydown'];
  const n = calls.exec.length;
  assert.deepEqual(press('y'), { action: 'none' });
  assert.equal(calls.exec.length, n);
  input.cancel = [];

  const ta = el('textarea');
  doc.activeElement = ta;
  assert.deepEqual(press('Enter'), { action: 'newline' });
  assert.deepEqual(calls.exec.pop(), ['insertText', '\n']);

  const a = el('a'), b = el('button'), hiddenBtn = el('button', { getClientRects: () => [] });
  doc.focusables = [a, hiddenBtn, b];
  doc.activeElement = a;
  assert.deepEqual(press('Tab'), { action: 'focus' });
  assert.equal(doc.activeElement, b, 'skips invisible elements');
  assert.deepEqual(press('Shift+Tab'), { action: 'focus' });
  assert.equal(doc.activeElement, a);
  assert.deepEqual(press('Enter'), { action: 'click' });
  assert.equal(a.clicked, 1);
  doc.activeElement = b;
  assert.deepEqual(press('Space'), { action: 'click' });

  doc.activeElement = null; // nothing focused: the body gets the keys, the page scrolls
  assert.deepEqual(press('ArrowDown'), { action: 'scroll' });
  assert.deepEqual(press('End'), { action: 'scroll' });
  assert.deepEqual(calls.scroll, [['by', 0, 40], ['to', 0, 5000]]);
  assert.deepEqual(press('Escape'), { action: 'none' });
  assert.deepEqual(doc.body.events.slice(-2), ['keydown', 'keyup']);
});

test('Firefox page: pageInsertText inserts at the focused field only, and reports a refusal', () => {
  const h = load({ firefox: true });
  const { doc, el, calls } = fakeDom(h);
  const q = el('input', { type: 'text' });
  doc.sel['#q'] = q;
  const ins = (s, t) => h.get('pageInsertText')(s, t);
  assert.equal(ins('#missing', 'x'), null);
  assert.equal(ins('#q', 'x'), false, 'not focused: nothing inserted');
  doc.activeElement = q;
  assert.equal(ins('#q', 'hi'), true);
  assert.deepEqual(calls.exec, [['insertText', 'hi']]);
  doc.execResult = false;
  assert.equal(ins('#q', 'hi'), false);
});

test('Firefox page: pageSynthClick sends the pointer and mouse sequence, focuses, then clicks', () => {
  const h = load({ firefox: true });
  const { doc, el } = fakeDom(h);
  const btn = el('button', { focusable: true });
  doc.sel['#b'] = btn;
  assert.equal(h.get('pageSynthClick')('#missing', 1, 2), false);
  assert.equal(h.get('pageSynthClick')('#b', 30, 40), true);
  assert.deepEqual(btn.events, ['pointerover', 'mouseover', 'pointermove', 'mousemove', 'pointerdown', 'mousedown', 'pointerup', 'mouseup']);
  assert.deepEqual([btn.lastInit.clientX, btn.lastInit.clientY, btn.lastInit.bubbles], [30, 40, true]);
  assert.deepEqual([btn.focused, btn.clicked], [1, 1]);
  // A page that cancels mousedown keeps focus where it was, but the click still happens.
  const other = el('button', { focusable: true, cancel: ['mousedown'] });
  doc.sel['#o'] = other;
  h.get('pageSynthClick')('#o', 1, 1);
  assert.deepEqual([other.focused, other.clicked], [0, 1]);
});

test('Firefox page: pageEval returns values like Runtime.evaluate with returnByValue', async () => {
  const h = load({ firefox: true });
  const ev = async (js) => plain(await h.get('pageEval')(js));
  assert.deepEqual(await ev('6 * 7'), { value: 42 });
  assert.deepEqual(await ev('({ a: [1, "b"] })'), { value: { a: [1, 'b'] } });
  assert.deepEqual(await ev('Promise.resolve("later")'), { value: 'later' });
  assert.deepEqual(await ev('var x = 1; x + 1'), { value: 2 }, 'completion value of a script');
  assert.deepEqual(await ev('undefined'), { value: 'undefined' });
  assert.deepEqual(await ev('NaN'), { value: 'NaN' });
  assert.deepEqual(await ev('const o = {}; o.o = o; o'), { value: '[object Object]' });
  assert.deepEqual(await ev('throw new TypeError("boom")'), { error: 'TypeError: boom' });
  assert.deepEqual(await ev('Promise.reject(new Error("late"))'), { error: 'Error: late' });
  assert.deepEqual(await ev('throw "str"'), { error: 'str' });
});
