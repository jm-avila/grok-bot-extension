// Grok Bot Extension background (Chrome: MV3 service worker; Firefox: MV3 event page, same file):
// native messaging <-> chrome.debugger (CDP) / tabs / scripting.
//
// Safety model (see README "Safety model"):
// - Clicking "Cancel" on Chrome's debugging bar, or the toolbar button, PAUSES the bridge. Every command
//   except status is refused until the user clicks the toolbar button again.
// - Commands that read or act on a tab only work on tabs the agent opened with `open`, unless the
//   request carries force: true (CLI --force / GROK_CHROME_FORCE=1).
//
// Engines (see README "Firefox"):
// - 'cdp' (Chrome and other Chromium browsers): chrome.debugger gives trusted mouse/keyboard input, eval that
//   ignores the page's CSP, and screenshots of background tabs.
// - 'dom' (Firefox, which has no debugger API): the same commands run through chrome.scripting (synthetic DOM
//   events, execCommand text insertion, eval in the page's MAIN world) and tabs.captureTab for screenshots.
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
// Tabs the agent drives are collected in one tab group per window.
const GROUP_TITLE = 'Grok Bot';
const GROUP_COLOR = 'cyan';
// The on-page overlay fades out after this long without a command (and when paused).
const OVERLAY_IDLE_MS = 45000;
const OVERLAY_MAX_GLIDE_MS = 800;
const OVERLAY_STEP_MS = 3000; // one overlay injection never holds a command longer than this
const GROUP_TIMEOUT_MS = 2500; // a grouping call that never answers must not hold `open` or the window's queue
// Status shown in the overlay badge while a command runs.
const OVERLAY_LABELS = { activate: 'Focused', text: 'Reading page', snapshot: 'Scanning page', eval: 'Running script', press: 'Pressing keys' };
// Commands limited to agent-opened tabs unless forced. tabs, status (ping) and open always work.
const OWNED_ONLY = new Set(['goto', 'close', 'activate', 'text', 'snapshot', 'click', 'type', 'press', 'eval', 'screenshot']);
// The debugger API exists in Chromium browsers only.
const HAS_CDP = !!(chrome.debugger && typeof chrome.debugger.attach === 'function');
const ENGINE = HAS_CDP ? 'cdp' : 'dom';
const ALL_URLS = { origins: ['<all_urls>'] };

let port = null;
let reconnectTimer = null;
let reconnectDelay = RECONNECT_MIN_MS;
let lastError = '';
let standby = false;
// Whether "<all_urls>" is granted. Firefox lets the user withhold or revoke "Access your data for all websites", and
// Chrome's site-access setting ("On click", "On specific sites") narrows it; without it page scripts fail.
let hostAccess = true;
let askedAccess = false; // the toolbar button asks for it once per background lifetime, then pauses as usual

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
  if (p) {
    for (const tabId of Array.from(attached.keys())) await detach(tabId);
    for (const tabId of Array.from(overlayTimers.keys())) removeOverlay(tabId);
  }
  await saveState();
  updateBadge();
}

// ---------- toolbar badge: ON / OFF (paused) / ! (no host) / IDLE (another browser serves the socket) ----------
function updateBadge() {
  let text, color, title;
  if (state.paused) { text = 'OFF'; color = '#888888'; title = NAME + ': paused by you. Click to let the agent work again.'; }
  else if (!port) { text = '!'; color = '#d93025'; title = NAME + ': native host not connected' + (lastError ? ' (' + lastError + ')' : '') + '. Re-run install.sh, then reload the extension.'; }
  else if (!hostAccess) { text = '!'; color = '#e37400'; title = NAME + ': needs access to websites to read and drive tabs. Click to allow it.'; }
  else if (standby) { text = 'IDLE'; color = '#888888'; title = NAME + ': another browser or profile is serving the agent socket.'; }
  else { text = 'ON'; color = '#188038'; title = NAME + ': the agent can drive tabs it opened. Click to pause.'; }
  try {
    chrome.action.setBadgeText({ text });
    chrome.action.setBadgeBackgroundColor({ color });
    chrome.action.setTitle({ title });
  } catch (e) { /* action API missing in very old builds */ }
}
chrome.action.onClicked.addListener(() => {
  // Firefox only (Chrome users manage site access in its own menu). Asked once, so a dismissed prompt never takes the
  // pause button away. No await before this: Firefox allows permissions.request() only synchronously in the handler.
  if (!HAS_CDP && !hostAccess && !askedAccess && !state.paused && chrome.permissions && typeof chrome.permissions.request === 'function') {
    askedAccess = true;
    return Promise.resolve(chrome.permissions.request(ALL_URLS))
      .then((granted) => { hostAccess = !!granted; updateBadge(); }, (e) => console.warn('permission request failed', e));
  }
  return ready.then(() => setPaused(!state.paused));
});

// ---------- host permission ("Access your data for all websites") ----------
async function checkHostAccess() {
  if (!chrome.permissions || typeof chrome.permissions.contains !== 'function') return;
  try { hostAccess = !!(await chrome.permissions.contains(ALL_URLS)); } catch (e) { return; }
  updateBadge();
}
if (chrome.permissions && chrome.permissions.onAdded) {
  chrome.permissions.onAdded.addListener(checkHostAccess);
  chrome.permissions.onRemoved.addListener(checkHostAccess);
}
checkHostAccess();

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
  p.onDisconnect.addListener((dp) => {
    // Chrome reports why in runtime.lastError, Firefox in port.error.
    const err = (dp && dp.error) || p.error || chrome.runtime.lastError;
    lastError = (err && err.message) || 'disconnected';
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
  if (!HAS_CDP) return;
  try { await chrome.debugger.detach({ tabId }); } catch (e) {}
}
async function doAttach(tabId) {
  if (!HAS_CDP) throw new Error('this browser has no debugger API');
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
if (HAS_CDP) chrome.debugger.onDetach.addListener((src, reason) => {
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
  clearTimeout(overlayTimers.get(tabId));
  overlayTimers.delete(tabId);
  state.agentTabs.delete(tabId);
  ready.then(() => { removedEarly.delete(tabId); saveState(); });
});

// After a service-worker restart the in-memory map is empty: drop debugger sessions left behind.
async function cleanupOrphans() {
  if (!HAS_CDP) return;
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
// world: 'ISOLATED' (default, the extension's content-script world) or 'MAIN' (the page's own JavaScript world).
async function run(ctx, tabId, func, args, world) {
  if (state.paused) throw new Error(pausedMessage());
  const ms = remaining(ctx, SCRIPT_STEP_MS);
  const details = { target: { tabId }, func, args: args || [] };
  if (world) details.world = world;
  const res = await withTimeout(chrome.scripting.executeScript(details), ms, 'page script');
  const r = res && res[0];
  // Firefox reports an exception thrown by the injected function in InjectionResult.error.
  if (r && r.error) throw new Error(String((r.error && r.error.message) || r.error));
  return r ? r.result : undefined;
}
// Screenshot without the debugger (Firefox): tabs.captureTab also captures background tabs; captureVisibleTab only
// the selected tab of a window. Returns base64 PNG data.
async function captureTab(ctx, tabId) {
  if (state.paused) throw new Error(pausedMessage());
  const ms = remaining(ctx, CDP_STEP_MS);
  let url;
  if (typeof chrome.tabs.captureTab === 'function') {
    url = await withTimeout(chrome.tabs.captureTab(tabId, { format: 'png' }), ms, 'captureTab');
  } else {
    const t = await chrome.tabs.get(tabId);
    if (!t.active) throw new Error('this browser can only capture the selected tab of a window; run activate first');
    url = await withTimeout(chrome.tabs.captureVisibleTab(t.windowId, { format: 'png' }), ms, 'captureVisibleTab');
  }
  const s = String(url || '');
  const i = s.indexOf(',');
  if (!s.startsWith('data:image/png') || i < 0) throw new Error('screenshot failed: unexpected capture result');
  return s.slice(i + 1);
}

// ---------- helpers ----------
function pausedMessage() {
  return 'paused by the user (' + (HAS_CDP ? 'Cancel on the debugging bar, or the toolbar button' : 'the toolbar button') +
    '). Ask the user to click the ' + NAME + ' toolbar button to resume.';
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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- "Grok Bot" tab group ----------
// Puts an agent tab into this window's "Grok Bot" group (found by title, so it survives service-worker restarts),
// creating the group if needed. Never throws: browsers without tab groups just skip it. A tab the user moved into
// another group, or pinned, stays as it is. One grouping at a time per window, so concurrent opens can't create two
// groups; each one is time-boxed, so a Chrome call that never answers can't block the commands queued behind it.
const groupLocks = new Map(); // windowId -> Promise
async function groupTab(tabId) {
  if (typeof chrome.tabGroups === 'undefined' || !chrome.tabGroups || typeof chrome.tabs.group !== 'function') return null;
  try {
    const { windowId } = await chrome.tabs.get(tabId);
    const prev = groupLocks.get(windowId) || Promise.resolve();
    const p = prev.catch(() => {}).then(() => withTimeout(joinGroup(tabId), GROUP_TIMEOUT_MS, 'tab grouping'));
    groupLocks.set(windowId, p);
    try { return await p; } finally { if (groupLocks.get(windowId) === p) groupLocks.delete(windowId); }
  } catch (e) {
    console.warn('tab grouping skipped', e);
    return null;
  }
}
async function joinGroup(tabId) {
  const tab = await chrome.tabs.get(tabId);
  const none = chrome.tabGroups.TAB_GROUP_ID_NONE != null ? chrome.tabGroups.TAB_GROUP_ID_NONE : -1;
  if (tab.groupId != null && tab.groupId !== none) return tab.groupId;
  if (tab.pinned) return null; // grouping a pinned tab would unpin it
  const groups = await chrome.tabGroups.query({ windowId: tab.windowId, title: GROUP_TITLE });
  const mine = groups.find((x) => x.title === GROUP_TITLE);
  if (mine) {
    await chrome.tabs.group({ groupId: mine.id, tabIds: [tabId] });
    return mine.id;
  }
  const groupId = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId: tab.windowId } });
  try {
    await chrome.tabGroups.update(groupId, { title: GROUP_TITLE, color: GROUP_COLOR, collapsed: false });
  } catch (e) {
    // Don't leave an untitled group behind: the next tab couldn't find it and would make another one.
    try { await chrome.tabs.ungroup([tabId]); } catch (e2) {}
    throw e;
  }
  return groupId;
}

// ---------- overlay driver ----------
// Runs pageOverlay in the tab. Best effort: a page that refuses scripts (chrome://, Web Store) just has no overlay,
// and an overlay failure never fails the command. Returns the cursor's glide time in ms.
const overlayTimers = new Map(); // tabId -> fade-out timer
async function overlay(ctx, tabId, op) {
  if (!ctx || ctx.overlay === false || state.paused) return 0;
  try {
    const ms = remaining(ctx, OVERLAY_STEP_MS);
    const res = await withTimeout(chrome.scripting.executeScript({ target: { tabId }, func: pageOverlay, args: [op] }), ms, 'overlay');
    if (state.paused) { removeOverlay(tabId); return 0; } // paused while it was being drawn
    clearTimeout(overlayTimers.get(tabId));
    overlayTimers.set(tabId, setTimeout(() => removeOverlay(tabId), OVERLAY_IDLE_MS));
    const v = Number(res && res[0] ? res[0].result : 0);
    return Number.isFinite(v) && v > 0 ? Math.min(v, OVERLAY_MAX_GLIDE_MS) : 0;
  } catch (e) {
    if (ctx.cancelled) throw e;
    return 0;
  }
}
// Fire and forget, outside any command's budget: it must also work after a command was cancelled or the user paused.
function overlayNow(tabId, op) {
  try {
    Promise.resolve(chrome.scripting.executeScript({ target: { tabId }, func: pageOverlay, args: [op] })).catch(() => {});
  } catch (e) {}
}
function removeOverlay(tabId) {
  clearTimeout(overlayTimers.get(tabId));
  overlayTimers.delete(tabId);
  overlayNow(tabId, { kind: 'remove' });
}
// Moves the cursor to the target and waits until it has visibly arrived. Returns the time waited (0: no glide).
async function glide(ctx, tabId, op) {
  const ms = await overlay(ctx, tabId, Object.assign({ kind: 'point' }, op));
  if (ms) await sleep(ms + 30);
  return ms;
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
    if (el.closest('[data-grok-chrome-overlay]')) continue; // never index the agent's own overlay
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
  return { x, y, ok, tag: el.tagName.toLowerCase(), rect: { left: r.left, top: r.top, width: r.width, height: r.height } };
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

// ---------- page functions for the 'dom' engine (no debugger: Firefox) ----------
// The events these send are untrusted (event.isTrusted === false). Pages that check it, popup blockers and
// browser shortcuts ignore them; README "Firefox" lists the differences.

// The pointer and mouse sequence of a real left click at (x, y), then el.click() for the default action
// (follow a link, submit, toggle a checkbox). Returns false if nothing matches.
function pageSynthClick(selector, x, y) {
  const el = document.querySelector(selector);
  if (!el) return false;
  const base = { bubbles: true, cancelable: true, composed: true, view: window, clientX: x, clientY: y, screenX: x, screenY: y, button: 0, detail: 1 };
  const P = typeof PointerEvent === 'function' ? PointerEvent : MouseEvent;
  const ptr = (type, buttons) => el.dispatchEvent(new P(type, Object.assign({ pointerId: 1, pointerType: 'mouse', isPrimary: true, buttons }, base)));
  const mouse = (type, buttons) => el.dispatchEvent(new MouseEvent(type, Object.assign({ buttons }, base)));
  ptr('pointerover', 0); mouse('mouseover', 0); ptr('pointermove', 0); mouse('mousemove', 0);
  ptr('pointerdown', 1);
  if (mouse('mousedown', 1)) {
    // A real mousedown focuses the nearest focusable ancestor.
    const f = el.closest('a[href],button,input,select,textarea,summary,[tabindex],[contenteditable=""],[contenteditable="true"]');
    if (f && typeof f.focus === 'function' && document.activeElement !== f) f.focus({ preventScroll: true });
  }
  ptr('pointerup', 0); mouse('mouseup', 0);
  el.click();
  return true;
}
// Inserts text at the caret of the focused field like typing does (beforeinput/input events, undo history).
// Returns true if inserted, false if the browser refused (the caller then sets the value), null if no element.
function pageInsertText(selector, text) {
  const el = document.querySelector(selector);
  if (!el) return null;
  const a = document.activeElement;
  if (a !== el && !el.contains(a)) return false;
  try { return document.execCommand('insertText', false, text) === true; } catch (e) { return false; }
}
// One key press on the focused element: keydown, keypress (text keys), keyup, plus the browser's default action,
// which untrusted events don't trigger: insert text, delete, new line, submit the form, click, move focus, scroll.
// k comes from parseKey(). Returns { action } naming what was done besides the events.
function pagePress(k) {
  const mods = k.modifiers || 0;
  const alt = !!(mods & 1), ctrl = !!(mods & 2), meta = !!(mods & 4), shift = !!(mods & 8);
  let el = document.activeElement;
  if (!el || el === document.documentElement) el = document.body || document.documentElement;
  const init = { key: k.key, code: k.code, keyCode: k.vk, which: k.vk, bubbles: true, cancelable: true, composed: true, altKey: alt, ctrlKey: ctrl, metaKey: meta, shiftKey: shift };
  const fire = (type, extra) => el.dispatchEvent(new KeyboardEvent(type, Object.assign({}, init, extra || {})));
  const tag = (el.tagName || '').toLowerCase();
  // el.type is normalized by the browser (unknown or odd-case types read as 'text').
  const isInput = tag === 'input' && /^(text|search|email|url|tel|password|number)$/.test(el.type);
  const editable = isInput || tag === 'textarea' || !!el.isContentEditable;
  const exec = (cmd, v) => { try { return document.execCommand(cmd, false, v) === true; } catch (e) { return false; } };
  let action = 'none';
  const doDefault = () => {
    if (ctrl || meta || alt) {
      if ((ctrl || meta) && !alt && k.key.toLowerCase() === 'a') {
        if (editable && typeof el.select === 'function') el.select(); else exec('selectAll');
        return 'selectAll';
      }
      return 'none'; // other shortcuts belong to the page's own handlers, or to the browser (not reachable)
    }
    if (k.key === 'Enter') {
      if (tag === 'textarea') return exec('insertText', '\n') ? 'newline' : 'none';
      if (el.isContentEditable) return exec(shift ? 'insertLineBreak' : 'insertParagraph') ? 'newline' : 'none';
      if (isInput && el.form) {
        // Implicit submission: the form's default button (first submit button, also one outside the <form> with
        // form=...). A disabled default button means no submission, as in a browser.
        const submit = Array.from(el.form.elements).find((n) => /^(submit|image)$/.test(n.type));
        if (submit) { if (submit.disabled) return 'none'; submit.click(); return 'submit'; }
        if (typeof el.form.requestSubmit === 'function') el.form.requestSubmit(); else el.form.submit();
        return 'submit';
      }
      if (/^(a|button|summary)$/.test(tag) || el.getAttribute('role') === 'button' || el.getAttribute('role') === 'link') { el.click(); return 'click'; }
      return 'none';
    }
    if (k.key === ' ' && !editable && (/^(button|summary)$/.test(tag) || (tag === 'input' && /^(checkbox|radio|button|submit|reset)$/.test(el.type)) || el.getAttribute('role') === 'button')) {
      el.click();
      return 'click';
    }
    if (editable && k.text) return exec('insertText', k.text) ? 'insertText' : 'none';
    if (editable && (k.key === 'Backspace' || k.key === 'Delete')) return exec(k.key === 'Backspace' ? 'delete' : 'forwardDelete') ? 'delete' : 'none';
    if (k.key === 'Tab') {
      const q = 'a[href],button,input:not([type=hidden]),select,textarea,summary,iframe,[contenteditable=""],[contenteditable="true"],[tabindex]';
      const list = Array.from(document.querySelectorAll(q)).filter((n) => !n.disabled && n.tabIndex >= 0 && n.getClientRects().length > 0);
      if (!list.length) return 'none';
      const i = list.indexOf(el);
      const next = list[(i < 0 ? (shift ? list.length - 1 : 0) : (i + (shift ? -1 : 1) + list.length) % list.length)];
      next.focus();
      return 'focus';
    }
    if (!editable) {
      const page = Math.max(40, innerHeight * 0.9);
      const by = { ArrowDown: [0, 40], ArrowUp: [0, -40], ArrowRight: [40, 0], ArrowLeft: [-40, 0], PageDown: [0, page], PageUp: [0, -page], ' ': [0, shift ? -page : page] }[k.key];
      if (by) { scrollBy(by[0], by[1]); return 'scroll'; }
      if (k.key === 'Home' || k.key === 'End') { scrollTo(scrollX, k.key === 'Home' ? 0 : document.documentElement.scrollHeight); return 'scroll'; }
    }
    return 'none';
  };
  if (fire('keydown')) {
    // keypress is deprecated but still what some sites listen to for Enter and characters.
    const pressOk = !(k.text && !ctrl && !meta && !alt) || fire('keypress', { charCode: k.text.charCodeAt(0) });
    if (pressOk) action = doDefault();
  }
  fire('keyup');
  return { action };
}
// Runs in the page's MAIN world (like Runtime.evaluate): the script's completion value, promises awaited, returned
// by value (JSON-safe), or { error }. The page's Content-Security-Policy applies to eval here.
async function pageEval(js) {
  try {
    let v = (0, eval)(js);
    if (v && typeof v.then === 'function') v = await v;
    const t = typeof v;
    if (t === 'undefined' || t === 'function' || t === 'symbol' || t === 'bigint') return { value: t === 'undefined' ? 'undefined' : String(v) };
    if (t === 'number' && !Number.isFinite(v)) return { value: String(v) };
    try {
      const s = JSON.stringify(v);
      return { value: s === undefined ? String(v) : JSON.parse(s) };
    } catch (e) { return { value: String(v) }; } // circular, or a throwing toJSON
  } catch (e) {
    return { error: e && e.message !== undefined ? (e.name ? e.name + ': ' : '') + e.message : String(e) };
  }
}

// ---------- visual overlay: Stealth Dart cursor, click ripple, target highlight, viewport frame + badge ----------
// Serialized into the page's isolated world. It lives in a closed shadow root on <html>, outside <body>, so it never
// shows up in text (body.innerText) or snapshot (querySelectorAll doesn't pierce shadow roots, and snapshot also skips
// [data-grok-chrome-overlay]). pointer-events: none, so it never takes a click. Built with DOM APIs only (no innerHTML:
// Trusted Types pages) and a constructed stylesheet (CSP-friendly), animated with the Web Animations API.
// Returns how long the caller should wait for the cursor to arrive (ms).
function pageOverlay(op) {
  const ID = '__grok_chrome_overlay__';
  const SVGNS = 'http://www.w3.org/2000/svg';
  const EASE = 'cubic-bezier(0.22, 1, 0.36, 1)';
  // The cursor eases in and out, so it is still visibly moving until the moment it arrives (and the click fires).
  const GLIDE_EASE = 'cubic-bezier(0.4, 0, 0.2, 1)';
  // Backstop: the service worker removes the overlay after 45 s idle. If it can't (it was stopped, or the extension
  // was reloaded or disabled), the overlay removes itself.
  const SELF_REMOVE_MS = 60000;
  const reduce = !!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches);
  // A background tab renders nothing and its animations never finish: skip effects there, and never wait for them.
  const unseen = document.visibilityState === 'hidden';
  let host = document.getElementById(ID);
  let g = host && host.__grokChrome;
  if (!g || !g.root.isConnected) {
    // A host without state belongs to a previous extension context (reload, update): nobody else can clean it up.
    if (host) host.remove();
    if (op.kind === 'remove' || op.kind === 'conceal' || op.kind === 'reveal' || !document.documentElement) return 0;
    host = document.createElement('div');
    host.id = ID;
    host.setAttribute('aria-hidden', 'true');
    host.setAttribute('data-grok-chrome-overlay', '1');
    host.setAttribute('inert', '');
    const hs = { all: 'initial', position: 'fixed', inset: '0', 'pointer-events': 'none', 'z-index': '2147483647', display: 'block', margin: '0', padding: '0', border: '0', background: 'none', overflow: 'visible', contain: 'layout style size' };
    for (const k in hs) host.style.setProperty(k, hs[k], 'important');
    const root = host.attachShadow({ mode: 'closed' });
    const css = [
      ':host{all:initial}',
      '*{box-sizing:border-box}',
      '.wrap{position:fixed;inset:0;pointer-events:none;opacity:0;transition:opacity .35s ease;font:600 12px/16px -apple-system,BlinkMacSystemFont,"SF Pro Text","Inter","Segoe UI",Roboto,Helvetica,Arial,sans-serif;-webkit-font-smoothing:antialiased}',
      '.wrap.on{opacity:1}',
      '.wrap.hidden{visibility:hidden}',
      '.frame{position:fixed;inset:0;box-shadow:inset 0 0 0 2px rgba(56,189,248,.45),inset 0 0 24px rgba(56,189,248,.14)}',
      '.frame::after{content:"";position:absolute;inset:0;box-shadow:inset 0 0 0 2px rgba(125,211,252,.55),inset 0 0 42px rgba(56,189,248,.24);opacity:0;animation:breathe 3.2s ease-in-out infinite}',
      '@keyframes breathe{0%,100%{opacity:0}50%{opacity:1}}',
      '.busy .frame::after{animation-duration:1.2s}',
      '.pill{position:fixed;top:12px;right:12px;display:flex;align-items:center;gap:7px;height:28px;padding:0 11px 0 9px;border-radius:999px;background:rgba(10,12,16,.80);-webkit-backdrop-filter:blur(10px) saturate(150%);backdrop-filter:blur(10px) saturate(150%);border:1px solid rgba(56,189,248,.40);box-shadow:0 8px 24px rgba(0,0,0,.30),0 0 18px rgba(56,189,248,.18),inset 0 1px 0 rgba(255,255,255,.06);color:#f5f9fc;letter-spacing:.01em;white-space:nowrap;transform:translateY(-8px) scale(.96);opacity:0;transition:opacity .35s ease,transform .5s ' + EASE + '}',
      '.on .pill{opacity:1;transform:none}',
      '.pill svg{width:15px;height:15px;flex:none;filter:drop-shadow(0 0 4px rgba(56,189,248,.85))}',
      '.name{font-weight:650}',
      '.act{font-weight:500;color:rgba(186,230,253,.82);max-width:180px;overflow:hidden;text-overflow:ellipsis;transition:opacity .2s ease}',
      '.act:empty{display:none}',
      '.act::before{content:"\\00b7";margin-right:7px;color:rgba(255,255,255,.35)}',
      '.dot{width:6px;height:6px;border-radius:50%;background:#38bdf8;box-shadow:0 0 6px rgba(56,189,248,.9)}',
      '.busy .dot{animation:ping 1s cubic-bezier(0,0,.2,1) infinite}',
      '@keyframes ping{0%{box-shadow:0 0 0 0 rgba(56,189,248,.75),0 0 6px rgba(56,189,248,.9)}100%{box-shadow:0 0 0 8px rgba(56,189,248,0),0 0 6px rgba(56,189,248,.9)}}',
      '.cursor{position:fixed;left:0;top:0;width:32px;height:32px;opacity:0;transition:opacity .25s ease;will-change:transform}',
      '.cursor.shown{opacity:1}',
      '.cursor svg{display:block;overflow:visible;transform-origin:5px 4px;transition:transform .16s ' + EASE + ';filter:drop-shadow(0 2px 2.5px rgba(0,0,0,.45)) drop-shadow(0 0 7px rgba(56,189,248,.55))}',
      '.cursor.press svg{transform:scale(.8)}',
      '.ring{position:fixed;width:56px;height:56px;margin:-28px 0 0 -28px;border-radius:50%;border:2px solid rgba(125,211,252,.95);box-shadow:0 0 16px rgba(56,189,248,.6),inset 0 0 10px rgba(56,189,248,.35)}',
      '.core{position:fixed;width:12px;height:12px;margin:-6px 0 0 -6px;border-radius:50%;background:#fff;box-shadow:0 0 12px 3px rgba(56,189,248,.85)}',
      '.hl{position:fixed;border-radius:8px;box-shadow:0 0 0 2px rgba(56,189,248,.9),0 0 0 6px rgba(56,189,248,.16),0 0 26px rgba(56,189,248,.38);background:rgba(56,189,248,.07)}',
      '@media (prefers-reduced-motion:reduce){.frame::after,.busy .dot{animation:none}.pill{transform:none;transition:opacity .35s ease}.cursor svg{transition:none}}',
    ].join('\n');
    // Constructed stylesheet first (CSP-friendly). Firefox content scripts may not be able to adopt one: then a <style>.
    try {
      const s = new CSSStyleSheet(); s.replaceSync(css); root.adoptedStyleSheets = [s];
      if (!root.adoptedStyleSheets || root.adoptedStyleSheets.length !== 1) throw new Error('not adopted');
    } catch (e) { const st = document.createElement('style'); st.textContent = css; root.appendChild(st); }
    const el = (tag, cls, parent) => { const n = document.createElement(tag); if (cls) n.className = cls; (parent || root).appendChild(n); return n; };
    // Stealth Dart (the icon design): white upper facet, slate lower facet, ink outline, cyan core line.
    // Built with createElementNS only (Trusted Types / CSP safe), like the rest of the overlay.
    const dart = (size, vb, parent) => {
      const s = document.createElementNS(SVGNS, 'svg');
      s.setAttribute('width', size); s.setAttribute('height', size); s.setAttribute('viewBox', vb); s.setAttribute('fill', 'none');
      const part = (d, attrs) => { const p = document.createElementNS(SVGNS, 'path'); p.setAttribute('d', d); for (const k in attrs) p.setAttribute(k, attrs[k]); s.appendChild(p); };
      part('M10 8L54 27L35 34L27 54L10 8Z', { fill: '#FFFFFF', stroke: '#0B1220', 'stroke-width': '3.2', 'stroke-linejoin': 'round' });
      part('M10 8L35 34L27 54L10 8Z', { fill: '#CBD5E1', stroke: '#0B1220', 'stroke-width': '2.4', 'stroke-linejoin': 'round' });
      part('M15 13L34 33', { stroke: '#38BDF8', 'stroke-width': '3.2', 'stroke-linecap': 'round' });
      parent.appendChild(s);
      return s;
    };
    const wrap = el('div', 'wrap');
    el('div', 'frame', wrap);
    const fx = el('div', 'fx', wrap);
    const pill = el('div', 'pill', wrap);
    dart(15, '6 4 52 52', pill); // cropped to the dart, so it fills the badge
    el('span', 'name', pill).textContent = 'Grok Bot';
    const act = el('span', 'act', pill);
    el('span', 'dot', pill);
    const cursor = el('div', 'cursor', wrap);
    // Stealth Dart pointer, 32x32 with viewBox 0 0 64 64: its nose tip (10, 8) lands at (5, 4) CSS px (TIP_X/TIP_Y below).
    // Soft shadow + cyan glow.
    dart(32, '0 0 64 64', cursor);
    g = { root, wrap, fx, act, cursor, x: null, y: null, busyTimer: 0, idleTimer: 0, glide: null, concealed: 0 };
    host.__grokChrome = g;
    document.documentElement.appendChild(host);
    void wrap.offsetWidth; // commit the hidden state so the fade-in runs
  }
  // The dart's nose tip, in CSS px from the cursor box's corner: (10, 8) of the 64-unit viewBox drawn at 32 px = x 1/2.
  const TIP_X = 5, TIP_Y = 4;
  const at = (x, y) => 'translate3d(' + (x - TIP_X) + 'px,' + (y - TIP_Y) + 'px,0)';
  const place = (x, y) => { g.cursor.style.transform = at(x, y); g.x = x; g.y = y; };
  // Stops a glide that is still running and returns where the cursor visibly is at that moment.
  const haltGlide = () => {
    const a = g.glide;
    g.glide = null;
    if (!a || a.playState !== 'running') return null;
    let pos = null;
    try { const m = new DOMMatrixReadOnly(getComputedStyle(g.cursor).transform); pos = { x: m.m41 + TIP_X, y: m.m42 + TIP_Y }; } catch (e) {}
    a.cancel();
    return pos && Number.isFinite(pos.x) && Number.isFinite(pos.y) ? pos : null;
  };
  // Plays a one-shot animation on `on`, then removes `node`. If the animation can't run (an engine or content-script
  // quirk), removes it right away: nothing the overlay adds may stay on the page.
  const thenRemove = (on, node, frames, opts) => {
    let a = null;
    try { a = on.animate(frames, opts); } catch (e) {}
    if (!a || !a.finished) { node.remove(); return; }
    a.finished.then(() => node.remove(), () => node.remove());
  };
  const close = () => {
    clearTimeout(g.idleTimer);
    clearTimeout(g.busyTimer);
    host.id = ID + '-closing';
    host.__grokChrome = null;
    if (unseen) { host.remove(); return; }
    thenRemove(g.wrap, host, [{ opacity: 1 }, { opacity: 0 }], { duration: 260, easing: 'ease-out', fill: 'forwards' });
  };
  clearTimeout(g.idleTimer);
  if (op.kind !== 'remove') g.idleTimer = setTimeout(close, SELF_REMOVE_MS);
  const label = (text) => {
    g.wrap.classList.add('on');
    if (text != null) g.act.textContent = String(text).slice(0, 40);
    g.wrap.classList.add('busy');
    clearTimeout(g.busyTimer);
    g.busyTimer = setTimeout(() => { g.wrap.classList.remove('busy'); }, 1600);
  };
  const rectOf = (selector) => {
    if (!selector) return null;
    let n = null;
    try { n = document.querySelector(selector); } catch (e) { return null; }
    if (!n) return null;
    // Scroll exactly as pageFocus will, so the field doesn't move away from the cursor and the highlight afterwards.
    n.scrollIntoView({ block: 'center', behavior: 'instant' });
    const r = n.getBoundingClientRect();
    return { left: r.left, top: r.top, width: r.width, height: r.height };
  };
  const highlight = (r) => {
    if (unseen || !r || r.width < 1 || r.height < 1) return;
    const pad = 4;
    const b = document.createElement('div');
    b.className = 'hl';
    b.style.left = (r.left - pad) + 'px'; b.style.top = (r.top - pad) + 'px';
    b.style.width = (r.width + pad * 2) + 'px'; b.style.height = (r.height + pad * 2) + 'px';
    g.fx.appendChild(b);
    thenRemove(b, b, [
      { opacity: 0, transform: 'scale(1.06)' }, { opacity: 1, transform: 'scale(1)', offset: 0.18 },
      { opacity: 1, transform: 'scale(1)', offset: 0.7 }, { opacity: 0, transform: 'scale(1)' },
    ], { duration: reduce ? 400 : 900, easing: 'ease-out' });
  };
  const ripple = (x, y) => {
    if (unseen) return;
    const mk = (cls, frames, opts) => {
      const n = document.createElement('div');
      n.className = cls; n.style.left = x + 'px'; n.style.top = y + 'px';
      g.fx.appendChild(n);
      thenRemove(n, n, frames, opts);
    };
    if (reduce) { mk('core', [{ opacity: 1 }, { opacity: 0 }], { duration: 300 }); return; }
    mk('core', [{ transform: 'scale(.4)', opacity: 1 }, { transform: 'scale(1.2)', opacity: 0.9, offset: 0.3 }, { transform: 'scale(.6)', opacity: 0 }], { duration: 420, easing: 'ease-out' });
    mk('ring', [{ transform: 'scale(.15)', opacity: 1 }, { transform: 'scale(1)', opacity: 0 }], { duration: 620, easing: EASE });
    mk('ring', [{ transform: 'scale(.15)', opacity: 0.8 }, { transform: 'scale(1.45)', opacity: 0 }], { duration: 760, delay: 90, easing: EASE, fill: 'backwards' });
  };
  switch (op.kind) {
    case 'show': label(op.label); return 0;
    // Counted: with two screenshots in flight, the first reveal must not uncover the second capture.
    case 'conceal': g.concealed++; g.wrap.classList.add('hidden'); return 0;
    case 'reveal': g.concealed = Math.max(0, g.concealed - 1); if (!g.concealed) g.wrap.classList.remove('hidden'); return 0;
    case 'remove': close(); return 0;
    case 'point': {
      label(op.label);
      let x = op.x, y = op.y;
      const r = op.rect || rectOf(op.selector);
      if (r && (x == null || y == null)) {
        x = op.action === 'type' ? r.left + Math.min(18, r.width / 2) : r.left + r.width / 2;
        y = r.top + r.height / 2;
      }
      if (!(Number.isFinite(x) && Number.isFinite(y))) return 0;
      g.pending = r;
      // Interrupted mid-flight: carry on from where the cursor is, not from where it was heading.
      const mid = haltGlide();
      let fromX = mid ? mid.x : g.x, fromY = mid ? mid.y : g.y;
      if (fromX == null) { fromX = Math.max(40, innerWidth - 72); fromY = Math.max(40, innerHeight - 64); }
      const dx = x - fromX, dy = y - fromY, dist = Math.hypot(dx, dy);
      place(x, y);
      g.cursor.classList.add('shown');
      // No glide (and no wait) when nobody can see it: reduced motion, a background tab, or already there.
      if (reduce || unseen || dist < 2) return 0;
      const ms = Math.round(Math.min(560, Math.max(260, 220 + dist * 0.32)));
      // A slightly bowed path, like a hand moving a mouse: points on a quadratic curve, eased as one movement.
      const bow = Math.min(28, dist * 0.09) * (dx >= 0 ? -1 : 1);
      const cx = fromX + dx / 2 - (dy / dist) * bow, cy = fromY + dy / 2 + (dx / dist) * bow;
      const frames = [];
      for (let i = 0; i <= 12; i++) {
        const t = i / 12, u = 1 - t;
        frames.push({ transform: at(u * u * fromX + 2 * u * t * cx + t * t * x, u * u * fromY + 2 * u * t * cy + t * t * y) });
      }
      try { g.glide = g.cursor.animate(frames, { duration: ms, easing: GLIDE_EASE }); } catch (e) { return 0; } // already placed: no glide to wait for
      return ms;
    }
    case 'click': {
      label(op.label);
      const x = op.x != null ? op.x : g.x, y = op.y != null ? op.y : g.y;
      if (x != null) {
        // Snap to the click point if the cursor isn't on it (no glide before, or the target moved meanwhile).
        if (g.x !== x || g.y !== y) { haltGlide(); place(x, y); g.cursor.classList.add('shown'); }
        g.cursor.classList.add('press');
        setTimeout(() => g.cursor.classList.remove('press'), 170);
        ripple(x, y);
      }
      highlight(op.rect || g.pending || rectOf(op.selector));
      g.pending = null;
      return 0;
    }
    case 'type': {
      label(op.label);
      highlight(op.rect || g.pending || rectOf(op.selector));
      g.pending = null;
      return 0;
    }
    default: return 0;
  }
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
      engine: ENGINE, hostAccess,
    };
  },
  async tabs() { return (await chrome.tabs.query({})).map(tabInfo); },
  async open(a, ctx) {
    if (!a.url) throw new Error('url required');
    const t = await chrome.tabs.create({ url: a.url, active: false });
    state.agentTabs.add(t.id);
    await saveState();
    const grouping = groupTab(t.id);
    const w = waitLoad(t.id);
    // The load may have finished before the listener was registered.
    const now = await chrome.tabs.get(t.id).catch(() => null);
    // Firefox reports the initial about:blank as 'complete' before navigating: that is not the page loading.
    if (now && now.status === 'complete' && (now.url !== 'about:blank' || a.url === 'about:blank')) w.done({ timedOut: false });
    const r = await w.promise;
    await grouping;
    await overlay(ctx, t.id, { kind: 'show', label: 'Ready' });
    const info = tabInfo(await chrome.tabs.get(t.id));
    if (r.timedOut) info.timedOut = true;
    return info;
  },
  async goto(a, ctx) {
    const tabId = tid(a);
    if (!a.url) throw new Error('url required');
    const w = waitLoad(tabId, { requireLoading: true });
    try { await chrome.tabs.update(tabId, { url: a.url }); } catch (e) { w.done({}); throw e; }
    const r = await w.promise;
    await overlay(ctx, tabId, { kind: 'show', label: 'Loaded' });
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
    let c = await run(ctx, tabId, pageCenter, [a.selector]);
    if (!c) throw new Error('no element matches ' + a.selector);
    if (await glide(ctx, tabId, { x: c.x, y: c.y, rect: c.rect, label: 'Clicking' })) {
      // The page had time to move while the cursor travelled (layout shift, a banner sliding in): measure again,
      // so the click lands where the element is now, as it would without the overlay.
      c = (await run(ctx, tabId, pageCenter, [a.selector])) || c;
    }
    await overlay(ctx, tabId, { kind: 'click', x: c.x, y: c.y, rect: c.rect, label: 'Clicking' });
    if (!HAS_CDP) {
      // Firefox: synthetic pointer/mouse events on the element itself, then its default action.
      if (!(await run(ctx, tabId, pageSynthClick, [a.selector, c.x, c.y]))) throw new Error('no element matches ' + a.selector);
      return { method: 'dom', x: c.x, y: c.y, tag: c.tag, covered: !c.ok };
    }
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
    await glide(ctx, tabId, { selector: a.selector, action: 'type', label: 'Typing' });
    await overlay(ctx, tabId, { kind: 'type', selector: a.selector, label: 'Typing' });
    if (a.clear) {
      const cleared = await run(ctx, tabId, pageClear, [a.selector]);
      if (!cleared) throw new Error('no element matches ' + a.selector);
    }
    const f = await run(ctx, tabId, pageFocus, [a.selector]);
    if (f === null) throw new Error('no element matches ' + a.selector);
    if (!text) return { method: 'none', focused: f, chars: 0, cleared: !!a.clear };
    if (!HAS_CDP) {
      const inserted = await run(ctx, tabId, pageInsertText, [a.selector, text]);
      if (inserted === null) throw new Error('no element matches ' + a.selector);
      if (!inserted && !(await run(ctx, tabId, pageSetValue, [a.selector, text]))) throw new Error('cannot insert text into ' + a.selector);
      return { method: 'dom', focused: f, chars: text.length, cleared: !!a.clear };
    }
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
    if (!HAS_CDP) {
      const r = await run(ctx, tabId, pagePress, [k]);
      return { pressed: a.key, method: 'dom', action: (r && r.action) || 'none' };
    }
    const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk, modifiers: k.modifiers };
    await cdp(ctx, tabId, 'Input.dispatchKeyEvent', Object.assign({ type: k.text ? 'keyDown' : 'rawKeyDown' }, base, k.text ? { text: k.text, unmodifiedText: k.text } : {}));
    await cdp(ctx, tabId, 'Input.dispatchKeyEvent', Object.assign({ type: 'keyUp' }, base));
    return { pressed: a.key };
  },
  async eval(a, ctx) {
    const tabId = tid(a);
    if (!a.js) throw new Error('js required');
    if (!HAS_CDP) {
      const r = await run(ctx, tabId, pageEval, [String(a.js)], 'MAIN');
      if (!r) throw new Error('evaluation failed (no result from the page)');
      if (r.error !== undefined) {
        const csp = /CSP|Content.Security.Policy|unsafe-eval/i.test(r.error);
        throw new Error(r.error + (csp ? " (this page's Content-Security-Policy forbids eval; in Firefox eval runs as page script. Use text, snapshot, click or type instead)" : ''));
      }
      return r.value === undefined ? null : r.value;
    }
    const r = await cdp(ctx, tabId, 'Runtime.evaluate', { expression: String(a.js), returnByValue: true, awaitPromise: true, userGesture: true });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error((d.exception && (d.exception.description || d.exception.value)) || d.text || 'evaluation failed');
    }
    return r.result ? (r.result.value !== undefined ? r.result.value : (r.result.description || r.result.type)) : null;
  },
  async screenshot(a, ctx) {
    const tabId = tid(a);
    // Keep the overlay out of the agent's screenshots. Also when this request has overlay: false but an earlier one
    // drew it, and when the service worker restarted and no longer knows it drew one.
    const hid = overlayTimers.has(tabId) || ctx.overlay !== false;
    if (hid) {
      try {
        await withTimeout(chrome.scripting.executeScript({ target: { tabId }, func: pageOverlay, args: [{ kind: 'conceal' }] }), remaining(ctx, OVERLAY_STEP_MS), 'overlay');
      } catch (e) { if (ctx.cancelled) throw e; }
    }
    try {
      if (!HAS_CDP) return { format: 'png', data: await captureTab(ctx, tabId) };
      const r = await cdp(ctx, tabId, 'Page.captureScreenshot', { format: 'png', fromSurface: true });
      return { format: 'png', data: r.data };
    } finally {
      if (hid) overlayNow(tabId, { kind: 'reveal' }); // always, even if the capture failed or was cancelled
    }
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
    ctx.overlay = args.overlay !== false;
    if (args.tabId != null && cmd !== 'close') {
      const tabId = Number(args.tabId);
      if (state.agentTabs.has(tabId)) groupTab(tabId); // fire and forget; never fails the command
      if (OVERLAY_LABELS[cmd]) await overlay(ctx, tabId, { kind: 'show', label: OVERLAY_LABELS[cmd] });
    }
    reply = { id, ok: true, result: await h(args, ctx) };
  } catch (e) {
    let error = String((e && e.message) || e);
    if (!hostAccess && cmd !== 'ping') error += ' (' + NAME + ' has no access to websites: ask the user to click its toolbar button and allow it)';
    reply = { id, ok: false, error };
  } finally {
    inflight.delete(id);
  }
  try { if (port) port.postMessage(reply); } catch (e) { console.error('reply failed', e); }
}

connect();
ready.then(cleanupOrphans);
