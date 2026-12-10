// Grok Bot Extension service worker:
// native messaging <-> chrome.debugger (CDP) / tabs / scripting.
//
// Safety model (see README "Safety model"):
// - Clicking "Cancel" on Chrome's debugging bar, or the toolbar button, PAUSES the bridge. Every command
//   except status is refused until the user clicks the toolbar button again.
// - Commands that read or act on a tab only work on tabs the agent opened with `open`, unless the
//   request carries force: true (CLI --force / GROK_CHROME_FORCE=1).
const HOST = 'com.grok.chrome_bridge';
const PROTOCOL = 2;
const IDLE_DETACH_MS = 60000;
const TEXT_LIMIT = 15000;
const COMMAND_BUDGET_MS = 85000; // the host gives up at 90 s
const CDP_STEP_MS = 30000;
const SCRIPT_STEP_MS = 20000;
const LOAD_TIMEOUT_MS = 30000;
const RECONNECT_MIN_MS = 3000;
const RECONNECT_MAX_MS = 60000;
const NAME = 'Grok Bot Extension';
// Commands limited to agent-opened tabs unless forced. tabs, status (ping) and open always work.
const OWNED_ONLY = new Set(['goto', 'close', 'activate', 'text', 'snapshot', 'click', 'type', 'press', 'eval', 'screenshot']);

let port = null;
let reconnectTimer = null;
let reconnectDelay = RECONNECT_MIN_MS;
let lastError = '';
let standby = false;

// ---------- persisted state (chrome.storage.session survives service-worker restarts) ----------
const state = { paused: false, agentTabs: new Set() };
const removedEarly = new Set(); // tabs closed before the stored state was loaded
const ready = (async () => {
  try {
    const s = await chrome.storage.session.get(['paused', 'agentTabs']);
    // Merge: an onDetach/onRemoved event may have changed state before storage answered.
    state.paused = state.paused || !!s.paused;
    for (const id of Array.isArray(s.agentTabs) ? s.agentTabs : []) if (!removedEarly.has(id)) state.agentTabs.add(id);
  } catch (e) { console.warn('storage.session unavailable', e); }
  updateBadge();
})();
function saveState() {
  return chrome.storage.session.set({ paused: state.paused, agentTabs: Array.from(state.agentTabs) }).catch((e) => console.warn('save failed', e));
}
async function setPaused(p) {
  state.paused = p;
  if (p) for (const tabId of Array.from(attached.keys())) await detach(tabId);
  await saveState();
  updateBadge();
}

// ---------- toolbar badge: ON / OFF (paused) / ! (no host) / IDLE (another browser serves the socket) ----------
function updateBadge() {
  let text, color, title;
  if (state.paused) { text = 'OFF'; color = '#888888'; title = NAME + ': paused by you. Click to let the agent work again.'; }
  else if (!port) { text = '!'; color = '#d93025'; title = NAME + ': native host not connected' + (lastError ? ' (' + lastError + ')' : '') + '. Re-run install.sh, then reload the extension.'; }
  else if (standby) { text = 'IDLE'; color = '#888888'; title = NAME + ': another browser or profile is serving the agent socket.'; }
  else { text = 'ON'; color = '#188038'; title = NAME + ': the agent can drive tabs it opened. Click to pause.'; }
  try {
    chrome.action.setBadgeText({ text });
    chrome.action.setBadgeBackgroundColor({ color });
    chrome.action.setTitle({ title });
  } catch (e) { /* action API missing in very old builds */ }
}
chrome.action.onClicked.addListener(async () => {
  await ready;
  await setPaused(!state.paused);
});

// ---------- native host connection, with exponential backoff ----------
function scheduleReconnect() {
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(() => { reconnectTimer = null; connect(); }, reconnectDelay);
  reconnectDelay = Math.min(reconnectDelay * 2, RECONNECT_MAX_MS);
}
function connect() {
  if (port) return;
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  let p;
  try {
    p = chrome.runtime.connectNative(HOST);
  } catch (e) {
    lastError = String((e && e.message) || e);
    console.warn('connectNative failed', lastError);
    updateBadge();
    scheduleReconnect();
    return;
  }
  port = p;
  p.onMessage.addListener(onMessage);
  p.onDisconnect.addListener(() => {
    lastError = (chrome.runtime.lastError && chrome.runtime.lastError.message) || 'disconnected';
    console.warn('native host disconnected:', lastError);
    if (port === p) port = null;
    standby = false;
    updateBadge();
    scheduleReconnect();
  });
  p.postMessage({
    type: 'hello', version: chrome.runtime.getManifest().version, protocol: PROTOCOL,
    browser: (typeof navigator !== 'undefined' && navigator.userAgent) || '', extensionId: chrome.runtime.id,
  });
  updateBadge();
}

chrome.alarms.create('grok-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name !== 'grok-keepalive') return;
  if (!port) { if (!reconnectTimer) connect(); }
  else { try { port.postMessage({ type: 'ping' }); } catch (e) { port = null; connect(); } }
});
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);

// ---------- debugger management ----------
const attached = new Map(); // tabId -> idle timer
const attaching = new Map(); // tabId -> Promise (one attach at a time per tab)

function bump(tabId) {
  clearTimeout(attached.get(tabId));
  attached.set(tabId, setTimeout(() => detach(tabId), IDLE_DETACH_MS));
}
async function detach(tabId) {
  clearTimeout(attached.get(tabId));
  attached.delete(tabId);
  try { await chrome.debugger.detach({ tabId }); } catch (e) {}
}
async function doAttach(tabId) {
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
  } catch (e) {
    const m = String((e && e.message) || e);
    if (!/already attached/i.test(m)) throw e;
    // Probably ours from before a service-worker restart: reattach.
    try { await chrome.debugger.detach({ tabId }); } catch (e2) {}
    await chrome.debugger.attach({ tabId }, '1.3');
  }
  attached.set(tabId, null);
  bump(tabId);
  try { await chrome.debugger.sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: true }); } catch (e) {}
}
async function ensureAttached(tabId) {
  if (attached.has(tabId)) { bump(tabId); return; }
  if (state.paused) throw new Error(pausedMessage());
  let p = attaching.get(tabId);
  if (!p) {
    p = doAttach(tabId).finally(() => attaching.delete(tabId));
    attaching.set(tabId, p);
  }
  await p;
  if (state.paused) { await detach(tabId); throw new Error(pausedMessage()); }
}
chrome.debugger.onDetach.addListener((src, reason) => {
  if (src.tabId != null) { clearTimeout(attached.get(src.tabId)); attached.delete(src.tabId); }
  if (reason === 'canceled_by_user') {
    console.warn('debugging canceled by the user: pausing');
    state.paused = true; // effective immediately, persisted once the stored state is loaded
    ready.then(() => setPaused(true));
  }
});
chrome.tabs.onRemoved.addListener((tabId) => {
  clearTimeout(attached.get(tabId));
  attached.delete(tabId);
  removedEarly.add(tabId);
  state.agentTabs.delete(tabId);
  ready.then(() => { removedEarly.delete(tabId); saveState(); });
});

// After a service-worker restart the in-memory map is empty: drop debugger sessions left behind.
async function cleanupOrphans() {
  try {
    const targets = await chrome.debugger.getTargets();
    for (const t of targets) {
      if (t.attached && t.tabId != null && !attached.has(t.tabId) && !attaching.has(t.tabId)) {
        try { await chrome.debugger.detach({ tabId: t.tabId }); } catch (e) { /* not ours */ }
      }
    }
  } catch (e) {}
}

// ---------- per-command context: one time budget, cancellable by the host ----------
const inflight = new Map(); // host message id -> ctx
function newCtx(id, budget) { return { id, deadline: Date.now() + (budget || COMMAND_BUDGET_MS), cancelled: false }; }
function remaining(ctx, cap) {
  if (ctx.cancelled) throw new Error('cancelled (the host timed out)');
  const left = ctx.deadline - Date.now();
  if (left <= 0) throw new Error('command time budget exhausted');
  return Math.min(left, cap);
}
function withTimeout(p, ms, what) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(what + ' timed out after ' + ms + 'ms')), ms); })]).finally(() => clearTimeout(t));
}
async function cdp(ctx, tabId, method, params) {
  // Check the budget/cancel flag before each CDP call starts, not after.
  const send = () => {
    if (state.paused) throw new Error(pausedMessage());
    const ms = remaining(ctx, CDP_STEP_MS);
    return withTimeout(chrome.debugger.sendCommand({ tabId }, method, params || {}), ms, method);
  };
  await ensureAttached(tabId);
  try {
    return await send();
  } catch (e) {
    if (/not attached/i.test(String(e && e.message)) && !state.paused) {
      clearTimeout(attached.get(tabId));
      attached.delete(tabId);
      await ensureAttached(tabId);
      return await send();
    }
    throw e;
  }
}
async function run(ctx, tabId, func, args) {
  if (state.paused) throw new Error(pausedMessage());
  const ms = remaining(ctx, SCRIPT_STEP_MS);
  const res = await withTimeout(chrome.scripting.executeScript({ target: { tabId }, func, args: args || [] }), ms, 'page script');
  return res && res[0] ? res[0].result : undefined;
}

// ---------- helpers ----------
function pausedMessage() {
  return 'paused by the user (Cancel on the debugging bar, or the toolbar button). Ask the user to click the ' + NAME + ' toolbar button to resume.';
}
function tid(args) {
  const t = Number(args.tabId);
  if (!Number.isInteger(t)) throw new Error('tabId (integer) required');
  return t;
}
// Resolves with { timedOut } once the tab finishes loading; rejects if the tab is closed.
// requireLoading: ignore a 'complete' until a 'loading' was seen (goto: skip the previous navigation's events).
function waitLoad(tabId, { timeout = LOAD_TIMEOUT_MS, requireLoading = false } = {}) {
  let cancel;
  const promise = new Promise((resolve, reject) => {
    let done = false, sawLoading = !requireLoading;
    const fin = (err, v) => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(onUpd);
      chrome.tabs.onRemoved.removeListener(onRem);
      clearTimeout(t);
      if (err) reject(err); else resolve(v);
    };
    const onUpd = (id, info) => {
      if (id !== tabId) return;
      if (info.status === 'loading') sawLoading = true;
      if (info.status === 'complete' && sawLoading) fin(null, { timedOut: false });
    };
    const onRem = (id) => { if (id === tabId) fin(new Error('tab ' + tabId + ' was closed while loading')); };
    chrome.tabs.onUpdated.addListener(onUpd);
    chrome.tabs.onRemoved.addListener(onRem);
    const t = setTimeout(() => fin(null, { timedOut: true }), timeout);
    cancel = fin;
  });
  return { promise, done: (v) => cancel(null, v) };
}
function tabInfo(t) {
  return { id: t.id, windowId: t.windowId, active: t.active, title: t.title, url: t.url, status: t.status, agent: state.agentTabs.has(t.id) };
}

// ---------- page functions (serialized into the page) ----------
function pageText(limit) {
  const t = document.body ? document.body.innerText : '';
  return { url: location.href, title: document.title, length: t.length, truncated: t.length > limit, text: t.slice(0, limit) };
}
function pageSnapshot(limit) {
  const q = 'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=tab],[role=menuitem],[role=option],[role=checkbox],[role=radio],[role=switch],[role=combobox],[role=textbox],[role=searchbox],[contenteditable=""],[contenteditable="true"],[onclick],[tabindex]:not([tabindex="-1"])';
  const esc = (s) => CSS.escape(s);
  const uniqId = (n) => n.id && document.querySelectorAll('#' + esc(n.id)).length === 1;
  function sel(el) {
    if (uniqId(el)) return '#' + esc(el.id);
    const parts = [];
    let n = el;
    while (n && n.nodeType === 1 && n !== document.documentElement) {
      if (uniqId(n)) { parts.unshift('#' + esc(n.id)); break; }
      let s = n.tagName.toLowerCase();
      const p = n.parentElement;
      if (p) {
        const same = Array.from(p.children).filter((c) => c.tagName === n.tagName);
        if (same.length > 1) s += ':nth-of-type(' + (same.indexOf(n) + 1) + ')';
      }
      parts.unshift(s);
      n = p;
    }
    return parts.join(' > ');
  }
  // Only button-like inputs may use their value as a name: never leak typed values (cards, OTPs, tokens).
  const BUTTONISH = /^(button|submit|reset)$/;
  const out = [];
  for (const el of document.querySelectorAll(q)) {
    if (out.length >= limit) break;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) continue;
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'input' ? 'input:' + (el.type || 'text') : tag);
    const val = (tag === 'input' && BUTTONISH.test(el.type)) ? (el.value || '') : '';
    const inner = (tag === 'textarea' || tag === 'input' || tag === 'select') ? '' : (el.innerText || '');
    const name = (el.getAttribute('aria-label') || el.getAttribute('alt') || el.getAttribute('title') || el.getAttribute('placeholder') || inner || val || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const inView = r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
    out.push({ i: out.length, role, name, selector: sel(el), href: el.href ? String(el.href).slice(0, 200) : undefined, inView });
  }
  return { url: location.href, title: document.title, count: out.length, elements: out };
}
function pageCenter(selector) {
  const el = document.querySelector(selector);
  if (!el) return null;
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const r = el.getBoundingClientRect();
  const x = r.left + r.width / 2, y = r.top + r.height / 2;
  const hit = document.elementFromPoint(x, y);
  const ok = !!hit && (hit === el || el.contains(hit));
  return { x, y, ok, tag: el.tagName.toLowerCase() };
}
function pageDomClick(selector) {
  const el = document.querySelector(selector);
  if (!el) return false;
  el.click();
  return true;
}
// Empties a field in a way frameworks notice (native value setter + input event; contenteditable via delete).
function pageClear(selector) {
  const el = document.querySelector(selector);
  if (!el) return false;
  if (el.isContentEditable) {
    el.focus();
    const range = document.createRange();
    range.selectNodeContents(el);
    const s = getSelection();
    s.removeAllRanges();
    s.addRange(range);
    if (!document.execCommand('delete')) el.textContent = '';
  } else {
    const proto = [HTMLInputElement, HTMLTextAreaElement, HTMLSelectElement].map((C) => C.prototype).find((p) => p.isPrototypeOf(el));
    const d = proto && Object.getOwnPropertyDescriptor(proto, 'value');
    if (d && d.set) d.set.call(el, ''); else if ('value' in el) el.value = ''; else return false;
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}
function pageFocus(selector) {
  const el = document.querySelector(selector);
  if (!el) return null;
  el.scrollIntoView({ block: 'center', behavior: 'instant' });
  el.focus();
  if (typeof el.setSelectionRange === 'function') { try { const n = el.value.length; el.setSelectionRange(n, n); } catch (e) {} }
  return document.activeElement === el || el.contains(document.activeElement);
}
function pageSetValue(selector, text) {
  const el = document.querySelector(selector);
  if (!el) return false;
  if (el.isContentEditable) { el.textContent += text; }
  else {
    // Use the setter of the element's own class (calling HTMLInputElement's on a <select> throws).
    const proto = [HTMLInputElement, HTMLTextAreaElement, HTMLSelectElement].map((C) => C.prototype).find((p) => p.isPrototypeOf(el));
    const d = proto && Object.getOwnPropertyDescriptor(proto, 'value');
    if (d && d.set) d.set.call(el, (el.value || '') + text);
    else if ('value' in el) el.value = (el.value || '') + text;
    else return false;
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}

// ---------- keys ----------
const KEYS = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', vk: 9 },
  Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  Delete: { key: 'Delete', code: 'Delete', vk: 46 },
  Space: { key: ' ', code: 'Space', vk: 32, text: ' ' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  Home: { key: 'Home', code: 'Home', vk: 36 },
  End: { key: 'End', code: 'End', vk: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', vk: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', vk: 34 },
};
const KEY_ALIASES = { esc: 'Escape', return: 'Enter', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight', del: 'Delete', space: 'Space' };
// US layout: punctuation -> [code, windows virtual key code]; shifted chars map to their base key.
const PUNCT = {
  '-': ['Minus', 189], '=': ['Equal', 187], '[': ['BracketLeft', 219], ']': ['BracketRight', 221], '\\': ['Backslash', 220],
  ';': ['Semicolon', 186], "'": ['Quote', 222], ',': ['Comma', 188], '.': ['Period', 190], '/': ['Slash', 191], '`': ['Backquote', 192],
};
const SHIFTED = {
  '!': '1', '@': '2', '#': '3', '$': '4', '%': '5', '^': '6', '&': '7', '*': '8', '(': '9', ')': '0',
  '_': '-', '+': '=', '{': '[', '}': ']', '|': '\\', ':': ';', '"': "'", '<': ',', '>': '.', '?': '/', '~': '`',
};
const MODIFIERS = { alt: 1, option: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, command: 4, shift: 8 };

function charKey(ch) {
  const base = SHIFTED[ch] || ch;
  const up = base.toUpperCase();
  if (/^[A-Z]$/.test(up)) return { key: ch, code: 'Key' + up, vk: up.charCodeAt(0), text: ch };
  if (/^[0-9]$/.test(base)) return { key: ch, code: 'Digit' + base, vk: base.charCodeAt(0), text: ch };
  if (PUNCT[base]) return { key: ch, code: PUNCT[base][0], vk: PUNCT[base][1], text: ch };
  return { key: ch, code: '', vk: 0, text: ch }; // other characters: text only
}
// 'Enter', 'a', 'Control+a', 'Shift+Tab', 'Control++' -> { key, code, vk, text?, modifiers }
function parseKey(spec) {
  const s = String(spec || '');
  if (!s) throw new Error('key required');
  // "Control++" and "+" name the plus key itself.
  const parts = s.endsWith('+') ? s.slice(0, -1).split('+').filter(Boolean).concat('+') : s.split('+');
  const name0 = parts.pop();
  let modifiers = 0;
  for (const m of parts) {
    const bit = MODIFIERS[m.toLowerCase()];
    if (!bit) throw new Error('unknown modifier ' + m + ' (use Alt, Control, Meta or Shift)');
    modifiers |= bit;
  }
  const name = KEY_ALIASES[name0.toLowerCase()] || name0;
  let k = KEYS[name] || KEYS[Object.keys(KEYS).find((x) => x.toLowerCase() === name.toLowerCase())];
  if (!k && name.length === 1) k = charKey(name);
  if (!k) throw new Error('unsupported key ' + name0);
  k = Object.assign({}, k, { modifiers });
  if (modifiers & ~8) delete k.text; // Control/Alt/Meta chords are shortcuts, not text input
  return k;
}

// ---------- commands ----------
const handlers = {
  async ping() {
    return {
      pong: true, version: chrome.runtime.getManifest().version, protocol: PROTOCOL, paused: state.paused,
      attachedTabs: Array.from(attached.keys()), agentTabs: Array.from(state.agentTabs),
      browser: (typeof navigator !== 'undefined' && navigator.userAgent) || '', extensionId: chrome.runtime.id,
    };
  },
  async tabs() { return (await chrome.tabs.query({})).map(tabInfo); },
  async open(a) {
    if (!a.url) throw new Error('url required');
    const t = await chrome.tabs.create({ url: a.url, active: false });
    state.agentTabs.add(t.id);
    await saveState();
    const w = waitLoad(t.id);
    // The load may have finished before the listener was registered.
    const now = await chrome.tabs.get(t.id).catch(() => null);
    if (now && now.status === 'complete') w.done({ timedOut: false });
    const r = await w.promise;
    const info = tabInfo(await chrome.tabs.get(t.id));
    if (r.timedOut) info.timedOut = true;
    return info;
  },
  async goto(a) {
    const tabId = tid(a);
    if (!a.url) throw new Error('url required');
    const w = waitLoad(tabId, { requireLoading: true });
    try { await chrome.tabs.update(tabId, { url: a.url }); } catch (e) { w.done({}); throw e; }
    const r = await w.promise;
    const info = tabInfo(await chrome.tabs.get(tabId));
    if (r.timedOut) info.timedOut = true;
    return info;
  },
  async activate(a) {
    const tabId = tid(a);
    const t = await chrome.tabs.update(tabId, { active: true });
    await chrome.windows.update(t.windowId, { focused: true });
    return tabInfo(t);
  },
  async close(a) {
    const tabId = tid(a);
    if (attached.has(tabId)) await detach(tabId);
    await chrome.tabs.remove(tabId);
    if (state.agentTabs.delete(tabId)) await saveState();
    return { closed: tabId };
  },
  async text(a, ctx) { return await run(ctx, tid(a), pageText, [TEXT_LIMIT]); },
  async snapshot(a, ctx) { return await run(ctx, tid(a), pageSnapshot, [Number(a.limit) || 400]); },
  async click(a, ctx) {
    const tabId = tid(a);
    if (!a.selector) throw new Error('selector required');
    const c = await run(ctx, tabId, pageCenter, [a.selector]);
    if (!c) throw new Error('no element matches ' + a.selector);
    if (c.ok) {
      try {
        const base = { x: c.x, y: c.y, button: 'left', clickCount: 1 };
        await cdp(ctx, tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: c.x, y: c.y });
        await cdp(ctx, tabId, 'Input.dispatchMouseEvent', Object.assign({ type: 'mousePressed', buttons: 1 }, base));
        await cdp(ctx, tabId, 'Input.dispatchMouseEvent', Object.assign({ type: 'mouseReleased', buttons: 0 }, base));
        return { method: 'cdp', x: c.x, y: c.y, tag: c.tag };
      } catch (e) {
        if (ctx.cancelled || state.paused) throw e;
        console.warn('cdp click failed, falling back', e);
      }
    }
    const ok = await run(ctx, tabId, pageDomClick, [a.selector]);
    if (!ok) throw new Error('no element matches ' + a.selector);
    return { method: 'dom', tag: c.tag, covered: !c.ok };
  },
  async type(a, ctx) {
    const tabId = tid(a);
    if (!a.selector) throw new Error('selector required');
    const text = String(a.text == null ? '' : a.text);
    if (a.clear) {
      const cleared = await run(ctx, tabId, pageClear, [a.selector]);
      if (!cleared) throw new Error('no element matches ' + a.selector);
    }
    const f = await run(ctx, tabId, pageFocus, [a.selector]);
    if (f === null) throw new Error('no element matches ' + a.selector);
    if (!text) return { method: 'none', focused: f, chars: 0, cleared: !!a.clear };
    try {
      await cdp(ctx, tabId, 'Input.insertText', { text });
      return { method: 'cdp', focused: f, chars: text.length, cleared: !!a.clear };
    } catch (e) {
      if (ctx.cancelled || state.paused) throw e;
      const ok = await run(ctx, tabId, pageSetValue, [a.selector, text]);
      if (!ok) throw e;
      return { method: 'dom', focused: f, chars: text.length, cleared: !!a.clear };
    }
  },
  async press(a, ctx) {
    const tabId = tid(a);
    const k = parseKey(a.key);
    const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk, modifiers: k.modifiers };
    await cdp(ctx, tabId, 'Input.dispatchKeyEvent', Object.assign({ type: k.text ? 'keyDown' : 'rawKeyDown' }, base, k.text ? { text: k.text, unmodifiedText: k.text } : {}));
    await cdp(ctx, tabId, 'Input.dispatchKeyEvent', Object.assign({ type: 'keyUp' }, base));
    return { pressed: a.key };
  },
  async eval(a, ctx) {
    const tabId = tid(a);
    if (!a.js) throw new Error('js required');
    const r = await cdp(ctx, tabId, 'Runtime.evaluate', { expression: String(a.js), returnByValue: true, awaitPromise: true, userGesture: true });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error((d.exception && (d.exception.description || d.exception.value)) || d.text || 'evaluation failed');
    }
    return r.result ? (r.result.value !== undefined ? r.result.value : (r.result.description || r.result.type)) : null;
  },
  async screenshot(a, ctx) {
    const tabId = tid(a);
    const r = await cdp(ctx, tabId, 'Page.captureScreenshot', { format: 'png', fromSurface: true });
    return { format: 'png', data: r.data };
  },
};

function checkAllowed(cmd, args) {
  if (cmd === 'ping') return;
  if (state.paused) throw new Error(pausedMessage());
  if (OWNED_ONLY.has(cmd)) {
    const tabId = tid(args);
    if (!state.agentTabs.has(tabId) && args.force !== true) {
      throw new Error('tab ' + tabId + ' was not opened by the agent. Use a tab from `open`, or pass --force (GROK_CHROME_FORCE=1) ' +
        'only if the user asked you to use this tab.');
    }
  }
}

async function onMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'hello') { reconnectDelay = RECONNECT_MIN_MS; lastError = ''; updateBadge(); return; }
  if (msg.type === 'standby') { standby = true; updateBadge(); return; }
  if (msg.type === 'serving') { standby = false; updateBadge(); return; }
  if (msg.type === 'cancel') { const c = inflight.get(msg.id); if (c) c.cancelled = true; return; }
  if (msg.id == null || msg.type === 'ping') return;
  await ready;
  const { id, cmd } = msg;
  const args = msg.args || {};
  const ctx = newCtx(id);
  inflight.set(id, ctx);
  let reply;
  try {
    const h = Object.prototype.hasOwnProperty.call(handlers, cmd) ? handlers[cmd] : null;
    if (!h) throw new Error('unknown cmd ' + cmd);
    checkAllowed(cmd, args);
    reply = { id, ok: true, result: await h(args, ctx) };
  } catch (e) {
    reply = { id, ok: false, error: String((e && e.message) || e) };
  } finally {
    inflight.delete(id);
  }
  try { if (port) port.postMessage(reply); } catch (e) { console.error('reply failed', e); }
}

connect();
ready.then(cleanupOrphans);
