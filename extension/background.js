// Ed Bridge service worker: native messaging <-> chrome.debugger (CDP) / tabs / scripting.
const HOST = 'com.ed.chrome_bridge';
const IDLE_DETACH_MS = 60000;
const TEXT_LIMIT = 15000;
let port = null;
let reconnectTimer = null;

function connect() {
  if (port) return;
  clearTimeout(reconnectTimer);
  try {
    port = chrome.runtime.connectNative(HOST);
  } catch (e) {
    console.error('connectNative failed', e);
    port = null;
    reconnectTimer = setTimeout(connect, 5000);
    return;
  }
  port.onMessage.addListener(onMessage);
  port.onDisconnect.addListener(() => {
    console.warn('native host disconnected', chrome.runtime.lastError && chrome.runtime.lastError.message);
    port = null;
    reconnectTimer = setTimeout(connect, 3000);
  });
  port.postMessage({ type: 'hello', version: chrome.runtime.getManifest().version });
}

chrome.alarms.create('ed-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name !== 'ed-keepalive') return;
  if (!port) connect();
  else { try { port.postMessage({ type: 'ping' }); } catch (e) { port = null; connect(); } }
});
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
connect();

// ---------- debugger management ----------
const attached = new Map(); // tabId -> idle timer

function bump(tabId) {
  clearTimeout(attached.get(tabId));
  attached.set(tabId, setTimeout(() => detach(tabId), IDLE_DETACH_MS));
}
async function detach(tabId) {
  clearTimeout(attached.get(tabId));
  attached.delete(tabId);
  try { await chrome.debugger.detach({ tabId }); } catch (e) {}
}
async function ensureAttached(tabId) {
  if (attached.has(tabId)) { bump(tabId); return; }
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
  } catch (e) {
    const m = String(e && e.message || e);
    if (/already attached/i.test(m)) {
      // Probably ours from before a service worker restart: reattach.
      try { await chrome.debugger.detach({ tabId }); } catch (e2) {}
      await chrome.debugger.attach({ tabId }, '1.3');
    } else throw e;
  }
  attached.set(tabId, null);
  bump(tabId);
  try { await chrome.debugger.sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: true }); } catch (e) {}
}
chrome.debugger.onDetach.addListener((src) => {
  if (src.tabId != null) { clearTimeout(attached.get(src.tabId)); attached.delete(src.tabId); }
});
chrome.tabs.onRemoved.addListener((tabId) => { clearTimeout(attached.get(tabId)); attached.delete(tabId); });

function withTimeout(p, ms, what) {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(what + ' timed out after ' + ms + 'ms')), ms); })]).finally(() => clearTimeout(t));
}
async function cdp(tabId, method, params) {
  await ensureAttached(tabId);
  try {
    return await withTimeout(chrome.debugger.sendCommand({ tabId }, method, params || {}), 30000, method);
  } catch (e) {
    if (/not attached/i.test(String(e && e.message))) {
      attached.delete(tabId);
      await ensureAttached(tabId);
      return await withTimeout(chrome.debugger.sendCommand({ tabId }, method, params || {}), 30000, method);
    }
    throw e;
  }
}

// ---------- helpers ----------
function tid(args) {
  const t = Number(args.tabId);
  if (!Number.isInteger(t)) throw new Error('tabId (integer) required');
  return t;
}
async function run(tabId, func, args) {
  const res = await chrome.scripting.executeScript({ target: { tabId }, func, args: args || [] });
  return res && res[0] ? res[0].result : undefined;
}
function waitLoad(tabId, timeout) {
  return new Promise((resolve) => {
    let done = false;
    const fin = () => { if (done) return; done = true; chrome.tabs.onUpdated.removeListener(l); clearTimeout(t); resolve(); };
    const l = (id, info) => { if (id === tabId && info.status === 'complete') fin(); };
    chrome.tabs.onUpdated.addListener(l);
    const t = setTimeout(fin, timeout || 30000);
  });
}
function tabInfo(t) { return { id: t.id, windowId: t.windowId, active: t.active, title: t.title, url: t.url }; }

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
  const out = [];
  for (const el of document.querySelectorAll(q)) {
    if (out.length >= limit) break;
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) continue;
    const cs = getComputedStyle(el);
    if (cs.visibility === 'hidden' || cs.display === 'none' || Number(cs.opacity) === 0) continue;
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute('role') || (tag === 'a' ? 'link' : tag === 'input' ? 'input:' + (el.type || 'text') : tag);
    const val = (tag === 'input' && el.type === 'password') ? '' : (el.value || '');
    const name = (el.getAttribute('aria-label') || el.getAttribute('alt') || el.getAttribute('title') || el.getAttribute('placeholder') || el.innerText || val || '').replace(/\s+/g, ' ').trim().slice(0, 80);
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
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(el, (el.value || '') + text);
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}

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

// ---------- commands ----------
const handlers = {
  async ping() { return { pong: true, version: chrome.runtime.getManifest().version, attachedTabs: Array.from(attached.keys()) }; },
  async tabs() { return (await chrome.tabs.query({})).map(tabInfo); },
  async open(a) {
    if (!a.url) throw new Error('url required');
    const t = await chrome.tabs.create({ url: a.url, active: false });
    await waitLoad(t.id, 30000);
    return tabInfo(await chrome.tabs.get(t.id));
  },
  async goto(a) {
    const tabId = tid(a);
    if (!a.url) throw new Error('url required');
    const p = waitLoad(tabId, 30000);
    await chrome.tabs.update(tabId, { url: a.url });
    await p;
    return tabInfo(await chrome.tabs.get(tabId));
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
    return { closed: tabId };
  },
  async text(a) { return await run(tid(a), pageText, [TEXT_LIMIT]); },
  async snapshot(a) { return await run(tid(a), pageSnapshot, [Number(a.limit) || 400]); },
  async click(a) {
    const tabId = tid(a);
    if (!a.selector) throw new Error('selector required');
    const c = await run(tabId, pageCenter, [a.selector]);
    if (!c) throw new Error('no element matches ' + a.selector);
    if (c.ok) {
      try {
        const base = { x: c.x, y: c.y, button: 'left', clickCount: 1 };
        await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: c.x, y: c.y });
        await cdp(tabId, 'Input.dispatchMouseEvent', Object.assign({ type: 'mousePressed', buttons: 1 }, base));
        await cdp(tabId, 'Input.dispatchMouseEvent', Object.assign({ type: 'mouseReleased', buttons: 0 }, base));
        return { method: 'cdp', x: c.x, y: c.y, tag: c.tag };
      } catch (e) { console.warn('cdp click failed, falling back', e); }
    }
    const ok = await run(tabId, pageDomClick, [a.selector]);
    if (!ok) throw new Error('no element matches ' + a.selector);
    return { method: 'dom', tag: c.tag, covered: !c.ok };
  },
  async type(a) {
    const tabId = tid(a);
    if (!a.selector) throw new Error('selector required');
    const text = String(a.text == null ? '' : a.text);
    const f = await run(tabId, pageFocus, [a.selector]);
    if (f === null) throw new Error('no element matches ' + a.selector);
    try {
      await cdp(tabId, 'Input.insertText', { text });
      return { method: 'cdp', focused: f, chars: text.length };
    } catch (e) {
      const ok = await run(tabId, pageSetValue, [a.selector, text]);
      if (!ok) throw e;
      return { method: 'dom', focused: f, chars: text.length };
    }
  },
  async press(a) {
    const tabId = tid(a);
    let name = String(a.key || '');
    if (!name) throw new Error('key required');
    name = KEY_ALIASES[name.toLowerCase()] || name;
    let k = KEYS[name] || KEYS[Object.keys(KEYS).find((x) => x.toLowerCase() === name.toLowerCase())];
    if (!k && name.length === 1) {
      const up = name.toUpperCase();
      k = { key: name, code: /[A-Z]/.test(up) ? 'Key' + up : /[0-9]/.test(name) ? 'Digit' + name : '', vk: up.charCodeAt(0), text: name };
    }
    if (!k) throw new Error('unsupported key ' + name);
    const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk };
    await cdp(tabId, 'Input.dispatchKeyEvent', Object.assign({ type: k.text ? 'keyDown' : 'rawKeyDown' }, base, k.text ? { text: k.text, unmodifiedText: k.text } : {}));
    await cdp(tabId, 'Input.dispatchKeyEvent', Object.assign({ type: 'keyUp' }, base));
    return { pressed: k.key };
  },
  async eval(a) {
    const tabId = tid(a);
    if (!a.js) throw new Error('js required');
    const r = await cdp(tabId, 'Runtime.evaluate', { expression: String(a.js), returnByValue: true, awaitPromise: true, userGesture: true });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error((d.exception && (d.exception.description || d.exception.value)) || d.text || 'evaluation failed');
    }
    return r.result ? (r.result.value !== undefined ? r.result.value : (r.result.description || r.result.type)) : null;
  },
  async screenshot(a) {
    const tabId = tid(a);
    const r = await cdp(tabId, 'Page.captureScreenshot', { format: 'png', fromSurface: true });
    return { format: 'png', data: r.data };
  },
};

async function onMessage(msg) {
  if (!msg || msg.id == null || msg.type === 'ping') return;
  const { id, cmd } = msg;
  const args = msg.args || {};
  let reply;
  try {
    const h = Object.prototype.hasOwnProperty.call(handlers, cmd) ? handlers[cmd] : null;
    if (!h) throw new Error('unknown cmd ' + cmd);
    reply = { id, ok: true, result: await h(args) };
  } catch (e) {
    reply = { id, ok: false, error: String((e && e.message) || e) };
  }
  try { if (port) port.postMessage(reply); } catch (e) { console.error('reply failed', e); }
}
