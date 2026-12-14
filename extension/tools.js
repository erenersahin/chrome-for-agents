// Tool handlers. Each takes the tool's arguments and returns { text?, data?, image? }.
// To add a tool: add a handler to TOOLS here and its schema in server/tools.js.

const GROUP_TITLE = 'Agents';
const MAX_CONSOLE = 300;

const attached = new Set(); // tabIds with our debugger session
const consoleLogs = new Map(); // tabId -> [{ level, text }]
let currentTabId = null; // tab the agents used last

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const truncate = (s, n) => (s.length > n ? `${s.slice(0, n)}\n… [truncated, ${s.length - n} more characters]` : s);

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

// ---------------------------------------------------------------- debugger (CDP)

async function attach(tabId) {
  if (attached.has(tabId)) return;
  try {
    await chrome.debugger.attach({ tabId }, '1.3');
  } catch (e) {
    const m = String(e?.message || e);
    // "already attached" is fine when it is our own session from before a worker restart.
    if (!/already attached/i.test(m)) throw new Error(`Cannot control tab ${tabId}: ${m}`);
  }
  try {
    await chrome.debugger.sendCommand({ tabId }, 'Runtime.enable');
  } catch (e) {
    throw new Error(`Cannot control tab ${tabId}: ${e?.message || e}`);
  }
  attached.add(tabId);
}

function cdp(tabId, method, params = {}, timeoutMs = 15000) {
  return withTimeout(
    chrome.debugger.sendCommand({ tabId }, method, params),
    timeoutMs,
    `${method} timed out after ${timeoutMs / 1000}s (the page may be showing a dialog or be busy)`,
  );
}

export async function detachAll() {
  for (const tabId of [...attached]) {
    await chrome.debugger.detach({ tabId }).catch(() => {});
  }
  attached.clear();
}

function pushConsole(tabId, level, text) {
  let buf = consoleLogs.get(tabId);
  if (!buf) consoleLogs.set(tabId, (buf = []));
  buf.push({ level, text: String(text).slice(0, 2000) });
  if (buf.length > MAX_CONSOLE) buf.shift();
}

const formatArg = (a) =>
  a.value !== undefined ? (typeof a.value === 'string' ? a.value : JSON.stringify(a.value)) : a.description || a.type;

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId == null) return;
  if (method === 'Runtime.consoleAPICalled') {
    pushConsole(source.tabId, params.type, params.args.map(formatArg).join(' '));
  } else if (method === 'Runtime.exceptionThrown') {
    const d = params.exceptionDetails;
    pushConsole(source.tabId, 'exception', d.exception?.description || d.text || 'Uncaught exception');
  }
});

chrome.debugger.onDetach.addListener((source) => {
  if (source.tabId != null) attached.delete(source.tabId);
});

chrome.tabs.onRemoved.addListener((tabId) => {
  attached.delete(tabId);
  consoleLogs.delete(tabId);
  if (currentTabId === tabId) currentTabId = null;
});

// ---------------------------------------------------------------- tabs

const tabInfo = (t) => ({
  id: t.id,
  windowId: t.windowId,
  active: t.active,
  title: t.title,
  url: t.url || t.pendingUrl || '',
  status: t.status,
});

async function resolveTab(tabId) {
  if (tabId != null) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) throw new Error(`No tab with id ${tabId}. Call tabs_list to see open tabs.`);
    currentTabId = tab.id;
    return tab;
  }
  if (currentTabId != null) {
    const tab = await chrome.tabs.get(currentTabId).catch(() => null);
    if (tab) return tab;
  }
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) throw new Error('No active tab found. Use tab_create to open one.');
  currentTabId = tab.id;
  return tab;
}

// "example.com" -> https, "localhost:3000" and bare IPs -> http, anything with a scheme is kept.
function normalizeUrl(url) {
  const u = String(url).trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(u) || /^(about|data|blob|view-source|javascript):/i.test(u)) return u;
  const host = u.split(/[/:?#]/)[0].toLowerCase();
  const local = host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
  return `${local ? 'http' : 'https'}://${u}`;
}

async function groupTab(tab) {
  try {
    const [group] = await chrome.tabGroups.query({ title: GROUP_TITLE, windowId: tab.windowId });
    if (group) {
      await chrome.tabs.group({ tabIds: tab.id, groupId: group.id });
    } else {
      const groupId = await chrome.tabs.group({ tabIds: tab.id, createProperties: { windowId: tab.windowId } });
      await chrome.tabGroups.update(groupId, { title: GROUP_TITLE, color: 'orange' });
    }
  } catch {
    // grouping is cosmetic (e.g. not available in app windows)
  }
}

// Runs `action`, then resolves once the tab has gone through loading -> complete.
function loadAfter(tabId, action, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    let sawLoading = false;
    let done = false;
    const finish = (state) => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(onUpdated);
      clearTimeout(timer);
      resolve(state);
    };
    const onUpdated = (id, info) => {
      if (id !== tabId) return;
      if (info.status === 'loading') sawLoading = true;
      if (info.status === 'complete' && sawLoading) finish('complete');
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    Promise.resolve()
      .then(action)
      .then(
        () => {
          // Same-document navigations never report "loading"; settle those after a beat.
          setTimeout(async () => {
            if (sawLoading || done) return;
            const tab = await chrome.tabs.get(tabId).catch(() => null);
            if (!tab) finish('closed');
            else if (tab.status === 'loading') sawLoading = true;
            else finish('complete');
          }, 800);
        },
        (e) => {
          finish('error');
          reject(e);
        },
      );
  });
}

// ---------------------------------------------------------------- page scripts
// These functions are serialised and run inside the page, so they must be self-contained.

function pageSnapshot(mode, maxChars) {
  const st = (window.__cfa ||= { n: 0, map: new Map(), ids: new WeakMap() });
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK', 'BR', 'HR']);
  const ROLES = new Set([
    'button', 'link', 'checkbox', 'radio', 'tab', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
    'option', 'switch', 'textbox', 'combobox', 'searchbox', 'slider', 'spinbutton', 'treeitem',
  ]);
  const LEAF = new Set(['link', 'button', 'textbox', 'select', 'checkbox', 'radio', 'switch', 'option', 'menuitem', 'tab']);
  const lines = [];
  let chars = 0;
  let truncated = false;

  const clean = (s, n = 100) => {
    s = String(s || '').replace(/\s+/g, ' ').trim();
    return s.length > n ? `${s.slice(0, n)}…` : s;
  };
  const refOf = (el) => {
    let id = st.ids.get(el);
    if (!id) {
      id = `e${++st.n}`;
      st.ids.set(el, id);
      st.map.set(id, new WeakRef(el));
    }
    return id;
  };
  const emit = (depth, text) => {
    const line = `${'  '.repeat(depth)}- ${text}`;
    chars += line.length + 1;
    if (chars > maxChars) {
      truncated = true;
      return;
    }
    lines.push(line);
  };

  function kindOf(el, cs, parentPointer) {
    const tag = el.tagName;
    const role = el.getAttribute('role');
    if (tag === 'A' && el.hasAttribute('href')) return 'link';
    if (tag === 'BUTTON' || tag === 'SUMMARY') return 'button';
    if (tag === 'INPUT') {
      if (el.type === 'hidden') return null;
      if (['button', 'submit', 'reset', 'image'].includes(el.type)) return 'button';
      if (el.type === 'checkbox' || el.type === 'radio') return el.type;
      return 'textbox';
    }
    if (tag === 'TEXTAREA') return 'textbox';
    if (tag === 'SELECT') return 'select';
    if (role && ROLES.has(role)) return role;
    if (el.isContentEditable && !el.parentElement?.isContentEditable) return 'textbox';
    if (el.hasAttribute('onclick') || (el.hasAttribute('tabindex') && el.tabIndex >= 0)) return 'clickable';
    if (cs.cursor === 'pointer' && !parentPointer) return 'clickable';
    return null;
  }

  function nameOf(el) {
    const aria = el.getAttribute('aria-label');
    if (aria) return clean(aria);
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const t = labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.innerText || '').join(' ');
      if (t.trim()) return clean(t);
    }
    const tag = el.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      const isButton = tag === 'INPUT' && ['button', 'submit', 'reset'].includes(el.type);
      return clean(el.labels?.[0]?.innerText || (isButton && el.value) || el.placeholder || el.title || el.name || '');
    }
    return clean(
      el.innerText || el.getAttribute('title') || el.querySelector('img[alt]')?.alt ||
        el.querySelector('svg title')?.textContent || '',
    );
  }

  function extras(el, kind) {
    const out = [];
    const tag = el.tagName;
    if (kind === 'link') {
      const href = el.getAttribute('href') || '';
      if (href && !href.startsWith('javascript:')) out.push(`href=${JSON.stringify(clean(href, 120))}`);
    } else if (kind === 'textbox') {
      if (tag === 'INPUT' && el.type !== 'text') out.push(`type=${el.type}`);
      const value = tag === 'INPUT' || tag === 'TEXTAREA' ? (el.type === 'password' ? '•'.repeat(el.value.length) : el.value) : el.innerText;
      if (value) out.push(`value=${JSON.stringify(clean(value, 80))}`);
    } else if (kind === 'select' && tag === 'SELECT') {
      out.push(`value=${JSON.stringify(clean(el.selectedOptions[0]?.text || ''))}`);
      const options = [...el.options].slice(0, 25).map((o) => clean(o.text, 40));
      out.push(`options=${JSON.stringify(options)}${el.options.length > 25 ? '…' : ''}`);
    }
    if (el.checked === true || el.getAttribute('aria-checked') === 'true') out.push('checked');
    if (el.getAttribute('aria-selected') === 'true') out.push('selected');
    if (el.getAttribute('aria-expanded')) out.push(`expanded=${el.getAttribute('aria-expanded')}`);
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') out.push('disabled');
    return out.length ? ` ${out.join(' ')}` : '';
  }

  const directText = (el) =>
    [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(' ');

  function walk(root, depth, parentPointer) {
    for (const el of root.children) {
      if (truncated) return;
      const tag = el.tagName;
      if (SKIP.has(tag) || el.getAttribute('aria-hidden') === 'true') continue;
      const cs = getComputedStyle(el);
      if (cs.display === 'none') continue;
      const rect = el.getBoundingClientRect();
      const visible = cs.visibility === 'visible' && rect.width > 0 && rect.height > 0;
      let kind = null;
      let line = null;
      if (visible) {
        kind = kindOf(el, cs, parentPointer);
        if (kind) {
          line = `${kind} ${JSON.stringify(nameOf(el))}${extras(el, kind)} [ref=${refOf(el)}]`;
        } else if (tag === 'IFRAME') {
          line = `iframe ${JSON.stringify(clean(el.title || el.src || '', 120))} (contents not listed; use screenshot + x/y inside it)`;
        } else if (/^H[1-6]$/.test(tag)) {
          line = `heading${tag[1]} ${JSON.stringify(clean(el.innerText, 160))}`;
        } else if (mode === 'all') {
          if (tag === 'IMG') {
            if (el.alt) line = `image ${JSON.stringify(clean(el.alt))}`;
          } else {
            const t = clean(directText(el), 400);
            if (t) line = `text ${JSON.stringify(t)}`;
          }
        }
      }
      if (line) emit(depth, line);
      if (kind && LEAF.has(kind)) continue; // its text is already in the name
      const next = line ? depth + 1 : depth;
      const pointer = cs.cursor === 'pointer';
      walk(el, next, pointer);
      if (el.shadowRoot) walk(el.shadowRoot, next, pointer);
    }
  }

  walk(document.documentElement, 0, false);
  const maxY = Math.max(0, Math.round(document.documentElement.scrollHeight - innerHeight));
  const header = [
    `Page: ${document.title}`,
    `URL: ${location.href}`,
    `Viewport: ${innerWidth}x${innerHeight}, scrolled to y=${Math.round(scrollY)} of ${maxY}`,
    '',
  ];
  if (!lines.length) lines.push(mode === 'all' ? '(no visible content)' : '(no interactive elements found; try filter "all" or a screenshot)');
  if (truncated) lines.push(`… [truncated at ${maxChars} characters; raise maxChars or scroll and read again]`);
  return header.concat(lines).join('\n');
}

// Scrolls the element into view and returns the point to click.
function pageLocate(ref) {
  const el = window.__cfa?.map.get(ref)?.deref();
  if (!el || !el.isConnected) return { error: `Element ${ref} is gone (the page changed). Call read_page again for fresh refs.` };
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const rects = el.getClientRects();
  const r = rects.length ? rects[0] : el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
}

function pageFill(ref, value) {
  const el = window.__cfa?.map.get(ref)?.deref();
  if (!el || !el.isConnected) return { error: `Element ${ref} is gone (the page changed). Call read_page again for fresh refs.` };
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const tag = el.tagName;
  let note = '';
  if (tag === 'SELECT') {
    const want = String(value);
    const opt = [...el.options].find((o) => o.value === want || o.text.trim() === want);
    if (!opt) return { error: `No option "${want}". Options: ${[...el.options].map((o) => o.text.trim()).join(' | ')}` };
    el.value = opt.value;
    note = `selected "${opt.text.trim()}"`;
  } else if (tag === 'INPUT' && (el.type === 'checkbox' || el.type === 'radio')) {
    const want = value === true || ['true', 'on', 'yes', '1', 'checked'].includes(String(value).toLowerCase());
    if (el.checked !== want) el.click();
    return { note: el.checked ? 'checked' : 'unchecked' };
  } else if (tag === 'INPUT' || tag === 'TEXTAREA') {
    el.focus();
    el.value = String(value);
    note = 'value set';
  } else if (el.isContentEditable) {
    el.focus();
    el.textContent = String(value);
    note = 'text set';
  } else {
    return { error: `Element ${ref} is a <${tag.toLowerCase()}>, not a form field. Use click and type instead.` };
  }
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return { note };
}

function pageText() {
  return { title: document.title, url: location.href, text: document.body ? document.body.innerText : '' };
}

async function inject(tab, func, args = []) {
  let results;
  try {
    results = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func, args });
  } catch (e) {
    throw new Error(`Cannot access this page (${tab.url || 'unknown URL'}): ${e?.message || e}`);
  }
  return results?.[0]?.result;
}

async function pageEval(tabId, expression, timeoutMs = 15000) {
  const res = await cdp(
    tabId,
    'Runtime.evaluate',
    { expression, returnByValue: true, awaitPromise: true, userGesture: true, replMode: true },
    timeoutMs,
  );
  if (res.exceptionDetails) {
    const d = res.exceptionDetails;
    throw new Error(d.exception?.description || d.text || 'Script error');
  }
  return res.result;
}

const pageValue = async (tabId, expression) => (await pageEval(tabId, expression)).value;

// ---------------------------------------------------------------- input

async function pointFor(tab, { ref, x, y }) {
  if (ref) {
    const p = await inject(tab, pageLocate, [String(ref)]);
    if (!p) throw new Error(`Could not locate ${ref}.`);
    if (p.error) throw new Error(p.error);
    return p;
  }
  if (typeof x === 'number' && typeof y === 'number') return { x, y };
  throw new Error('Provide either ref (from read_page) or x and y (from a screenshot).');
}

async function mouseClick(tabId, p, { button = 'left', count = 1 } = {}) {
  await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
  for (let i = 1; i <= count; i++) {
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button, clickCount: i });
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button, clickCount: i });
  }
}

// [key, code, virtual key code, text]
const KEYS = {
  enter: ['Enter', 'Enter', 13, '\r'],
  return: ['Enter', 'Enter', 13, '\r'],
  tab: ['Tab', 'Tab', 9],
  escape: ['Escape', 'Escape', 27],
  esc: ['Escape', 'Escape', 27],
  backspace: ['Backspace', 'Backspace', 8],
  delete: ['Delete', 'Delete', 46],
  space: [' ', 'Space', 32, ' '],
  arrowup: ['ArrowUp', 'ArrowUp', 38],
  arrowdown: ['ArrowDown', 'ArrowDown', 40],
  arrowleft: ['ArrowLeft', 'ArrowLeft', 37],
  arrowright: ['ArrowRight', 'ArrowRight', 39],
  up: ['ArrowUp', 'ArrowUp', 38],
  down: ['ArrowDown', 'ArrowDown', 40],
  left: ['ArrowLeft', 'ArrowLeft', 37],
  right: ['ArrowRight', 'ArrowRight', 39],
  home: ['Home', 'Home', 36],
  end: ['End', 'End', 35],
  pageup: ['PageUp', 'PageUp', 33],
  pagedown: ['PageDown', 'PageDown', 34],
};
const MODIFIERS = { alt: 1, option: 1, ctrl: 2, control: 2, meta: 4, cmd: 4, command: 4, shift: 8 };
// macOS resolves editing shortcuts outside the page, so they have to be sent as commands.
const MAC_COMMANDS = { a: 'selectAll', c: 'copy', v: 'paste', x: 'cut', z: 'undo' };

async function pressKey(tabId, combo) {
  const parts = String(combo).split('+').map((s) => s.trim()).filter(Boolean);
  const name = parts.pop();
  if (!name) throw new Error('key is empty. Examples: "Enter", "Tab", "ArrowDown", "cmd+a".');
  let modifiers = 0;
  for (const m of parts) {
    const bit = MODIFIERS[m.toLowerCase()];
    if (!bit) throw new Error(`Unknown modifier "${m}". Use alt, ctrl, cmd/meta or shift.`);
    modifiers |= bit;
  }
  let key, code, vk, text;
  const named = KEYS[name.toLowerCase()];
  if (named) {
    [key, code, vk, text] = named;
  } else if (/^f([1-9]|1[0-2])$/i.test(name)) {
    const n = Number(name.slice(1));
    key = code = `F${n}`;
    vk = 111 + n;
  } else if ([...name].length === 1) {
    key = modifiers & 8 ? name.toUpperCase() : name;
    const upper = name.toUpperCase();
    code = /[A-Z]/.test(upper) ? `Key${upper}` : /\d/.test(name) ? `Digit${name}` : '';
    vk = upper.charCodeAt(0);
    text = key;
  } else {
    throw new Error(`Unknown key "${name}". Examples: "Enter", "Tab", "Escape", "ArrowDown", "a", "cmd+a".`);
  }
  const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers };
  const typed = text && !(modifiers & 7); // alt/ctrl/cmd combos do not insert text
  const down = { ...base, type: typed ? 'keyDown' : 'rawKeyDown' };
  if (typed) down.text = text;
  if (modifiers & 4 && MAC_COMMANDS[key.toLowerCase()]) down.commands = [MAC_COMMANDS[key.toLowerCase()]];
  await cdp(tabId, 'Input.dispatchKeyEvent', down);
  await cdp(tabId, 'Input.dispatchKeyEvent', { ...base, type: 'keyUp' });
}

// ---------------------------------------------------------------- screenshots

function base64ToBlob(b64, type) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type });
}

async function blobToBase64(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

// Retina captures are 2x; scale to CSS pixels so image coordinates equal click coordinates.
async function scaleTo(b64, width, height) {
  const bitmap = await createImageBitmap(base64ToBlob(b64, 'image/jpeg'), {
    resizeWidth: width,
    resizeHeight: height,
    resizeQuality: 'high',
  });
  const canvas = new OffscreenCanvas(width, height);
  canvas.getContext('2d').drawImage(bitmap, 0, 0);
  bitmap.close();
  return blobToBase64(await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.8 }));
}

// ---------------------------------------------------------------- tools

export const TOOLS = {
  async tabs_list() {
    const tabs = await chrome.tabs.query({});
    return { data: { currentTabId, tabs: tabs.map(tabInfo) } };
  },

  async tab_create({ url, active = false }) {
    const tab = await chrome.tabs.create({ url: url ? normalizeUrl(url) : 'about:blank', active: !!active });
    await groupTab(tab);
    currentTabId = tab.id;
    const state = url ? await loadAfter(tab.id, () => {}) : 'complete';
    return { data: { ...tabInfo(await chrome.tabs.get(tab.id)), loaded: state === 'complete' } };
  },

  async tab_close({ tabId }) {
    if (tabId == null) throw new Error('tabId is required for tab_close.');
    await chrome.tabs.remove(tabId).catch(() => {
      throw new Error(`No tab with id ${tabId}.`);
    });
    return { text: `Closed tab ${tabId}` };
  },

  async tab_activate({ tabId }) {
    const tab = await resolveTab(tabId);
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    return { text: `Tab ${tab.id} is now in front` };
  },

  async navigate({ tabId, url }) {
    if (!url) throw new Error('url is required (a URL, or "back", "forward", "reload").');
    const tab = await resolveTab(tabId);
    const actions = {
      back: () => chrome.tabs.goBack(tab.id),
      forward: () => chrome.tabs.goForward(tab.id),
      reload: () => chrome.tabs.reload(tab.id),
    };
    const action = actions[url] || (() => chrome.tabs.update(tab.id, { url: normalizeUrl(url) }));
    const state = await loadAfter(tab.id, action);
    return { data: { ...tabInfo(await chrome.tabs.get(tab.id)), loaded: state === 'complete' } };
  },

  async screenshot({ tabId }) {
    const tab = await resolveTab(tabId);
    await attach(tab.id);
    const capture = (ms) => cdp(tab.id, 'Page.captureScreenshot', { format: 'jpeg', quality: 80 }, ms);
    let shot;
    try {
      shot = await capture(4000);
    } catch {
      // Chrome may not paint a background tab; bring it to the front and try again.
      await chrome.tabs.update(tab.id, { active: true });
      shot = await capture(10000);
    }
    const { w, h, dpr } = await pageValue(tab.id, '({ w: innerWidth, h: innerHeight, dpr: devicePixelRatio })');
    const data = dpr === 1 ? shot.data : await scaleTo(shot.data, w, h);
    const now = await chrome.tabs.get(tab.id);
    return {
      text: `Screenshot of tab ${tab.id} (${w}x${h}). Pixel positions in this image can be used directly as x/y for click, hover and scroll. URL: ${now.url}`,
      image: { data, mimeType: 'image/jpeg' },
    };
  },

  async read_page({ tabId, filter = 'interactive', maxChars = 40000 }) {
    const tab = await resolveTab(tabId);
    const text = await inject(tab, pageSnapshot, [filter === 'all' ? 'all' : 'interactive', Number(maxChars) || 40000]);
    if (typeof text !== 'string') throw new Error('Could not read the page (it may still be loading).');
    return { text };
  },

  async get_page_text({ tabId, maxChars = 50000 }) {
    const tab = await resolveTab(tabId);
    const page = await inject(tab, pageText);
    if (!page) throw new Error('Could not read the page (it may still be loading).');
    return { text: `Page: ${page.title}\nURL: ${page.url}\n\n${truncate(page.text, Number(maxChars) || 50000)}` };
  },

  async click({ tabId, ref, x, y, button = 'left', double = false }) {
    const tab = await resolveTab(tabId);
    await attach(tab.id);
    const p = await pointFor(tab, { ref, x, y });
    await mouseClick(tab.id, p, { button, count: double ? 2 : 1 });
    return { text: `${double ? 'Double-clicked' : 'Clicked'} ${ref ? `${ref} ` : ''}at (${Math.round(p.x)}, ${Math.round(p.y)})` };
  },

  async hover({ tabId, ref, x, y }) {
    const tab = await resolveTab(tabId);
    await attach(tab.id);
    const p = await pointFor(tab, { ref, x, y });
    await cdp(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
    return { text: `Hovering at (${Math.round(p.x)}, ${Math.round(p.y)})` };
  },

  async type({ tabId, text, ref, clear = false, submit = false }) {
    if (typeof text !== 'string') throw new Error('text is required.');
    const tab = await resolveTab(tabId);
    await attach(tab.id);
    if (ref) await mouseClick(tab.id, await pointFor(tab, { ref }));
    if (clear) {
      await pageEval(tab.id, 'document.execCommand("selectAll")');
      await pressKey(tab.id, 'Backspace');
    }
    if (text) await cdp(tab.id, 'Input.insertText', { text });
    if (submit) await pressKey(tab.id, 'Enter');
    return { text: `Typed ${text.length} character${text.length === 1 ? '' : 's'}${submit ? ' and pressed Enter' : ''}` };
  },

  async press_key({ tabId, key, repeat = 1 }) {
    const tab = await resolveTab(tabId);
    await attach(tab.id);
    const times = Math.min(Math.max(Number(repeat) || 1, 1), 50);
    for (let i = 0; i < times; i++) await pressKey(tab.id, key);
    return { text: `Pressed ${key}${times > 1 ? ` x${times}` : ''}` };
  },

  async scroll({ tabId, direction, amount = 600, ref, x, y }) {
    const tab = await resolveTab(tabId);
    await attach(tab.id);
    if (ref && !direction) {
      await pointFor(tab, { ref });
      return { text: `Scrolled ${ref} into view` };
    }
    const dir = direction || 'down';
    const px = Math.abs(Number(amount) || 600);
    const delta = { up: [0, -px], down: [0, px], left: [-px, 0], right: [px, 0] }[dir];
    if (!delta) throw new Error('direction must be "up", "down", "left" or "right".');
    let p;
    if (ref || typeof x === 'number') {
      p = await pointFor(tab, { ref, x, y });
    } else {
      const v = await pageValue(tab.id, '({ w: innerWidth, h: innerHeight })');
      p = { x: v.w / 2, y: v.h / 2 };
    }
    try {
      await cdp(tab.id, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x: p.x, y: p.y, deltaX: delta[0], deltaY: delta[1] }, 3000);
    } catch {
      await pageEval(tab.id, `window.scrollBy(${delta[0]}, ${delta[1]})`); // wheel events stall in unpainted tabs
    }
    await sleep(200);
    const pos = await pageValue(
      tab.id,
      '({ y: Math.round(scrollY), maxY: Math.max(0, Math.round(document.documentElement.scrollHeight - innerHeight)) })',
    );
    return { text: `Scrolled ${dir} ${px}px. Page is at y=${pos.y} of ${pos.maxY}.` };
  },

  async fill({ tabId, ref, value }) {
    if (!ref) throw new Error('ref is required (from read_page).');
    if (value === undefined) throw new Error('value is required.');
    const tab = await resolveTab(tabId);
    const res = await inject(tab, pageFill, [String(ref), value]);
    if (!res) throw new Error(`Could not fill ${ref}.`);
    if (res.error) throw new Error(res.error);
    return { text: `${ref}: ${res.note}` };
  },

  async evaluate({ tabId, code }) {
    if (typeof code !== 'string' || !code.trim()) throw new Error('code is required.');
    const tab = await resolveTab(tabId);
    await attach(tab.id);
    const r = await pageEval(tab.id, code, 30000);
    let text;
    if (r.type === 'undefined') text = 'undefined';
    else if (r.value !== undefined) text = typeof r.value === 'string' ? r.value : JSON.stringify(r.value, null, 2);
    else text = r.description || r.type;
    return { text: truncate(text, 50000) };
  },

  async console_messages({ tabId, clear = false }) {
    const tab = await resolveTab(tabId);
    await attach(tab.id); // capture starts the first time a tab is attached
    const logs = consoleLogs.get(tab.id) || [];
    const text = logs.length
      ? logs.map((l) => `[${l.level}] ${l.text}`).join('\n')
      : '(no console messages captured yet; capture starts the first time agents control a tab, so reload the page to see startup logs)';
    if (clear) consoleLogs.delete(tab.id);
    return { text: truncate(text, 50000) };
  },

  async wait({ seconds = 1 }) {
    const s = Math.min(Math.max(Number(seconds) || 1, 0.1), 30);
    await sleep(s * 1000);
    return { text: `Waited ${s}s` };
  },
};
