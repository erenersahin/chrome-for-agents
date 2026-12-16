// Tool handlers. Each takes the tool's arguments and returns { text?, data?, image? }.
// To add a tool: add a handler to TOOLS here and its schema in server/tools.js.

const GROUP_TITLE = 'Agents';
const MAX_CONSOLE = 300;

const attached = new Set(); // tabIds with our debugger session
const consoleLogs = new Map(); // tabId -> [{ level, text }]
const cursors = new Map(); // tabId -> where our mouse pointer was last, in CSS pixels
let currentTabId = null; // tab the agents used last

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const truncate = (s, n) => (s.length > n ? `${s.slice(0, n)}\n… [truncated, ${s.length - n} more characters]` : s);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const rand = (lo, hi) => lo + Math.random() * (hi - lo);
function gauss() {
  let u = 0;
  while (!u) u = Math.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * Math.random());
}
// A random duration or distance: usually near `mean`, never outside lo..hi.
const between = (mean, sd, lo, hi) => clamp(mean + gauss() * sd, lo, hi);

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

// A tab in the background is "hidden": Chrome stops drawing it and drops input sent to it.
// Focus emulation makes the tab behave as visible and focused, so agents work in background
// tabs and the tab the user is looking at never changes.
async function attach(tabId) {
  if (!attached.has(tabId)) {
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
    await muteIfBackground(tabId);
  }
  // Cheap and harmless to repeat; sent on every call so it holds across navigations.
  await cdp(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true }, 5000).catch(() => {});
}

// A background tab that behaves as visible may start playing sound. Agent tabs stay muted
// until the user switches to them. Tabs the user muted are left alone.
const mutedByUs = new Set();
const mutedReady = chrome.storage.session
  .get({ mutedByUs: [] })
  .then((s) => s.mutedByUs.forEach((id) => mutedByUs.add(id)))
  .catch(() => {});
const saveMuted = () => chrome.storage.session.set({ mutedByUs: [...mutedByUs] }).catch(() => {});

async function muteIfBackground(tabId) {
  await mutedReady;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || tab.active || tab.mutedInfo?.muted) return;
  await chrome.tabs.update(tabId, { muted: true }).catch(() => {});
  mutedByUs.add(tabId);
  saveMuted();
}

async function unmute(tabId) {
  await mutedReady;
  if (!mutedByUs.delete(tabId)) return;
  saveMuted();
  await chrome.tabs.update(tabId, { muted: false }).catch(() => {});
}

chrome.tabs.onActivated.addListener(({ tabId }) => unmute(tabId));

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
  await mutedReady;
  for (const tabId of [...mutedByUs]) await unmute(tabId);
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
  cursors.delete(tabId);
  if (mutedByUs.delete(tabId)) saveMuted();
  if (currentTabId === tabId) currentTabId = null;
});

// ---------------------------------------------------------------- tabs

const tabInfo = (t) => ({
  id: t.id,
  windowId: t.windowId,
  active: t.active,
  muted: !!t.mutedInfo?.muted,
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

// Where the element is on screen, and whether it can be clicked where it is. With jump,
// scrolls it straight to the middle first.
function pageLocate(ref, jump) {
  const el = window.__cfa?.map.get(ref)?.deref();
  if (!el || !el.isConnected) return { error: `Element ${ref} is gone (the page changed). Call read_page again for fresh refs.` };
  if (jump) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const rects = el.getClientRects();
  const r = rects.length ? rects[0] : el.getBoundingClientRect();
  const x = r.left + r.width / 2;
  const y = r.top + r.height / 2;
  const vw = innerWidth;
  const vh = innerHeight;
  const onScreen = x >= 2 && y >= 2 && x <= vw - 2 && y <= vh - 2;
  // Covered by something else, such as a sticky header? Then it needs scrolling too.
  const root = el.getRootNode();
  const hit = onScreen ? (root.elementFromPoint ? root : document).elementFromPoint(x, y) : null;
  const clear = !!hit && (hit === el || el.contains(hit));
  return { x, y, w: r.width, h: r.height, vw, vh, inView: onScreen && clear };
}

// After clicking into a field, put the caret at the end so typed text is added, not inserted mid-way.
function pageCaretToEnd(ref) {
  const el = window.__cfa?.map.get(ref)?.deref();
  if (!el) return;
  if ((el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') && el.getRootNode().activeElement === el) {
    try {
      el.setSelectionRange(el.value.length, el.value.length);
    } catch {
      // email, number and some other inputs have no caret API
    }
  } else if (el.isContentEditable && el.contains(getSelection().anchorNode)) {
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    getSelection().removeAllRanges();
    getSelection().addRange(range);
  }
}

// Counts the real (trusted) input this frame has received. Lives in the extension's isolated
// world, so the page cannot see it.
function pageInputCounter() {
  const c = (window.__cfaInput ||= (() => {
    const s = { down: 0, keys: 0, doc: Math.random() };
    const on = (types, key) =>
      types.forEach((t) => addEventListener(t, (e) => e.isTrusted && s[key]++, { capture: true, passive: true }));
    on(['pointerdown', 'mousedown'], 'down');
    on(['keydown', 'beforeinput'], 'keys');
    return s;
  })());
  const a = document.activeElement;
  return { down: c.down, keys: c.keys, doc: c.doc, inFrame: !!a && (a.tagName === 'IFRAME' || a.tagName === 'FRAME') };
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

// Input is paced and shaped like a person's: the mouse travels along a curve and slows down as it
// arrives, buttons and keys are held for a moment, text is typed key by key, and the wheel turns
// in small steps. Every action is checked against what the page actually received.

const mouse = (tabId, params) => cdp(tabId, 'Input.dispatchMouseEvent', params, 5000);
const keyEvent = (tabId, params) => cdp(tabId, 'Input.dispatchKeyEvent', params, 5000);
const viewportOf = (tabId) => pageValue(tabId, '({ vw: innerWidth, vh: innerHeight })');

function bezier(a, b, c, d, t) {
  const u = 1 - t;
  const f = (k) => u * u * u * a[k] + 3 * u * u * t * b[k] + 3 * u * t * t * c[k] + t * t * t * d[k];
  return { x: f('x'), y: f('y') };
}

// The first move in a tab starts a short way off, as if the hand was already on the mouse.
async function startPoint(tabId, to, view) {
  const known = cursors.get(tabId);
  if (known) return known;
  const v = view ?? (await viewportOf(tabId));
  const angle = Math.random() * 2 * Math.PI;
  const d = rand(120, 420);
  return {
    x: clamp(to.x + Math.cos(angle) * d, 1, Math.max(1, v.vw - 1)),
    y: clamp(to.y + Math.sin(angle) * d, 1, Math.max(1, v.vh - 1)),
  };
}

async function moveMouse(tabId, to, { size = 20, view } = {}) {
  const from = await startPoint(tabId, to, view);
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy);
  if (dist >= 1) {
    // Fitts's law: far and small targets take longer to reach.
    const duration = clamp((80 + 120 * Math.log2(dist / Math.max(size, 8) + 1)) * between(1, 0.15, 0.75, 1.3), 100, 1200);
    const steps = Math.max(4, Math.round(duration / rand(14, 18)));
    // A hand moves in a slight arc, not a ruler-straight line.
    const bow = between(0, 0.1, -0.22, 0.22) * dist;
    const k = rand(0.4, 1.1);
    const nx = -dy / dist;
    const ny = dx / dist;
    const c1 = { x: from.x + dx * 0.3 + nx * bow, y: from.y + dy * 0.3 + ny * bow };
    const c2 = { x: from.x + dx * 0.7 + nx * bow * k, y: from.y + dy * 0.7 + ny * bow * k };
    const t0 = performance.now();
    let last = from;
    for (let i = 1; i <= steps; i++) {
      const t = i / steps;
      const s = t * t * t * (10 - 15 * t + 6 * t * t); // minimum-jerk: slow start, quick middle, slow finish
      const p = i === steps ? to : bezier(from, c1, c2, to, s);
      const q = i === steps ? p : { x: p.x + gauss() * 0.35, y: p.y + gauss() * 0.35 }; // tremor
      if (i === steps || Math.hypot(q.x - last.x, q.y - last.y) >= 0.5) {
        await mouse(tabId, { type: 'mouseMoved', x: q.x, y: q.y, button: 'none', buttons: 0 });
        last = q;
      }
      const wait = t0 + t * duration - performance.now();
      if (wait > 0) await sleep(wait);
    }
  }
  cursors.set(tabId, { x: to.x, y: to.y });
}

const BUTTONS = { left: 1, right: 2, middle: 4 };

async function humanClick(tabId, to, { button = 'left', count = 1, size, view } = {}) {
  if (!BUTTONS[button]) throw new Error('button must be "left", "right" or "middle".');
  await moveMouse(tabId, to, { size, view });
  await sleep(between(80, 30, 30, 200)); // settle on the target, then press
  for (let i = 1; i <= count; i++) {
    const at = { x: to.x, y: to.y, button, clickCount: i };
    await mouse(tabId, { type: 'mousePressed', ...at, buttons: BUTTONS[button] });
    await sleep(between(i === 1 ? 85 : 65, 18, 40, 150));
    await mouse(tabId, { type: 'mouseReleased', ...at, buttons: 0 });
    if (i < count) await sleep(between(100, 25, 55, 170));
  }
}

// Somewhere near the middle of the element, rather than its exact centre pixel every time.
function aimAt(r) {
  const off = (size) => {
    const limit = Math.min(size * 0.3, 10);
    return clamp(gauss() * Math.min(size * 0.15, 5), -limit, limit);
  };
  return { x: r.x + off(r.w), y: r.y + off(r.h) };
}

// The pointer's spot if it is over the page; otherwise the mouse first moves to a spot near the middle.
async function pointerOnPage(tabId, view) {
  const v = view ?? (await viewportOf(tabId));
  const c = cursors.get(tabId);
  if (c && c.x >= 0 && c.y >= 0 && c.x <= v.vw && c.y <= v.vh) return c;
  const spot = { x: v.vw * rand(0.35, 0.65), y: v.vh * rand(0.35, 0.65) };
  await moveMouse(tabId, spot, { size: 100, view: v });
  return spot;
}

// Turns the wheel the way a hand does: bursts of small steps that fade out, not one big jump.
async function wheelScroll(tabId, at, dx, dy) {
  let leftX = Math.round(dx);
  let leftY = Math.round(dy);
  try {
    while (Math.abs(leftX) >= 1 || Math.abs(leftY) >= 1) {
      const total = Math.hypot(leftX, leftY);
      const flick = Math.min(total, between(450, 120, 250, 700));
      const fx = (leftX * flick) / total;
      const fy = (leftY * flick) / total;
      const steps = clamp(Math.round(flick / rand(18, 30)), 3, 30);
      const weights = Array.from({ length: steps }, (_, i) => (1 - i / steps) ** 1.7 + 0.05);
      const sum = weights.reduce((a, b) => a + b, 0);
      let share = 0;
      let sentX = 0;
      let sentY = 0;
      for (const w of weights) {
        share += w / sum;
        const stepX = Math.round(fx * share) - sentX;
        const stepY = Math.round(fy * share) - sentY;
        if (stepX || stepY) {
          await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x: at.x, y: at.y, deltaX: stepX, deltaY: stepY }, 3000);
          sentX += stepX;
          sentY += stepY;
          leftX -= stepX;
          leftY -= stepY;
        }
        await sleep(rand(12, 20));
      }
      if (Math.abs(leftX) >= 1 || Math.abs(leftY) >= 1) await sleep(between(180, 60, 90, 350));
    }
  } catch {
    // Wheel input stalls if Chrome is not drawing the tab; finish with a plain scroll.
    if (leftX || leftY) await pageEval(tabId, `window.scrollBy(${leftX}, ${leftY})`);
  }
}

const MAX_WHEEL_TRAVEL = 3000;

// Finds an element and brings it on screen the way a person would, with the wheel. Content the wheel
// cannot reach (inner scroll areas, very long distances) is jumped to directly instead.
async function locate(tab, ref) {
  const find = async (jump) => {
    const r = await inject(tab, pageLocate, [String(ref), jump]);
    if (!r) throw new Error(`Could not locate ${ref}.`);
    if (r.error) throw new Error(r.error);
    return r;
  };
  let r = await find(false);
  if (r.inView) return r;
  const dy = r.y - r.vh / 2;
  const dx = r.x < 0 || r.x > r.vw ? r.x - r.vw / 2 : 0;
  if (Math.abs(dx) <= MAX_WHEEL_TRAVEL && Math.abs(dy) <= MAX_WHEEL_TRAVEL) {
    await attach(tab.id);
    await wheelScroll(tab.id, await pointerOnPage(tab.id, r), dx, dy);
    await sleep(150);
    r = await find(false);
    if (r.inView) return r;
  }
  return find(true);
}

async function target(tab, { ref, x, y }) {
  if (ref) {
    const r = await locate(tab, ref);
    return { point: aimAt(r), size: Math.max(1, Math.min(r.w, r.h)), view: r };
  }
  if (typeof x === 'number' && typeof y === 'number') return { point: { x, y }, size: 20 };
  throw new Error('Provide either ref (from read_page) or x and y (from a screenshot).');
}

async function inputCounts(tabId) {
  try {
    const frames = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: pageInputCounter,
      injectImmediately: true, // do not wait for slow frames (ads) to finish loading
    });
    const sum = { down: 0, keys: 0, doc: null, inFrame: false };
    for (const f of frames) {
      if (!f?.result) continue;
      sum.down += f.result.down;
      sum.keys += f.result.keys;
      if (f.frameId === 0) Object.assign(sum, { doc: f.result.doc, inFrame: f.result.inFrame });
    }
    return sum;
  } catch {
    return null; // a page extensions may not script (chrome://, the Web Store): no check possible
  }
}

// Runs an input action, then confirms the page received it. Chrome can drop input without an error
// (for example when the tab's window is minimized); that must not be reported as done.
async function checkInput(tabId, what, kinds, action) {
  const before = await inputCounts(tabId);
  await action();
  if (!before) return;
  for (let i = 0; i < 3; i++) {
    await sleep(40);
    const after = await inputCounts(tabId);
    // No answer, or a new document: the action navigated, so it landed.
    if (!after || after.doc !== before.doc || after.inFrame) return;
    if (kinds.every((k) => after[k] > before[k])) return;
  }
  throw new Error(
    `${what} was sent, but the page did not receive it. The element may be disabled, or Chrome is not delivering input to this tab (for example, its window is minimized). Restore the window or call tab_activate, then try again.`,
  );
}

let modKeyName;
const modKey = async () => (modKeyName ??= (await chrome.runtime.getPlatformInfo()).os === 'mac' ? 'cmd' : 'ctrl');

// US keyboard layout: character -> [code, virtual key code, needs shift].
const US_KEYS = (() => {
  const m = { ' ': ['Space', 32, false] };
  for (let i = 0; i < 26; i++) {
    const lower = String.fromCharCode(97 + i);
    const upper = lower.toUpperCase();
    m[lower] = [`Key${upper}`, 65 + i, false];
    m[upper] = [`Key${upper}`, 65 + i, true];
  }
  [...'0123456789'].forEach((d, i) => (m[d] = [`Digit${i}`, 48 + i, false]));
  [...')!@#$%^&*('].forEach((s, i) => (m[s] = [`Digit${i}`, 48 + i, true]));
  const pairs = [
    ['-', '_', 'Minus', 189], ['=', '+', 'Equal', 187], ['[', '{', 'BracketLeft', 219], [']', '}', 'BracketRight', 221],
    ['\\', '|', 'Backslash', 220], [';', ':', 'Semicolon', 186], ["'", '"', 'Quote', 222], [',', '<', 'Comma', 188],
    ['.', '>', 'Period', 190], ['/', '?', 'Slash', 191], ['`', '~', 'Backquote', 192],
  ];
  for (const [plain, shifted, code, vk] of pairs) {
    m[plain] = [code, vk, false];
    m[shifted] = [code, vk, true];
  }
  return m;
})();
const SHIFT = { key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16 };

// Types key by key with a person's rhythm, about ten characters a second. Characters with no key
// on a US keyboard (accents, emoji, other scripts) and line breaks arrive as text input instead.
async function typeText(tabId, text) {
  let shift = false;
  const setShift = async (on) => {
    if (on === shift) return;
    shift = on;
    await keyEvent(tabId, { ...SHIFT, type: on ? 'rawKeyDown' : 'keyUp', modifiers: on ? 8 : 0 });
    await sleep(between(40, 12, 15, 80));
  };
  for (const ch of text.replace(/\r\n?/g, '\n')) {
    const k = US_KEYS[ch];
    if (k) {
      const [code, vk, shifted] = k;
      await setShift(shifted);
      const base = { key: ch, code, windowsVirtualKeyCode: vk, modifiers: shifted ? 8 : 0 };
      await keyEvent(tabId, { ...base, type: 'keyDown', text: ch });
      await sleep(between(55, 15, 28, 110));
      await keyEvent(tabId, { ...base, type: 'keyUp' });
    } else {
      await setShift(false);
      await cdp(tabId, 'Input.insertText', { text: ch }, 5000);
    }
    let gap = between(45, 22, 12, 140);
    if (/[\s.,;:!?]/.test(ch) && Math.random() < 0.25) gap += rand(80, 260); // a beat between words
    await sleep(gap);
  }
  await setShift(false);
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
const MODIFIER_KEYS = {
  1: { key: 'Alt', code: 'AltLeft', windowsVirtualKeyCode: 18 },
  2: { key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17 },
  4: { key: 'Meta', code: 'MetaLeft', windowsVirtualKeyCode: 91 },
  8: SHIFT,
};
// macOS resolves editing shortcuts outside the page, so they have to be sent as commands.
const MAC_COMMANDS = { a: 'selectAll', c: 'copy', v: 'paste', x: 'cut', z: 'undo' };

async function pressKey(tabId, combo) {
  const parts = String(combo).split('+').map((s) => s.trim()).filter(Boolean);
  const name = parts.pop();
  if (!name) throw new Error('key is empty. Examples: "Enter", "Tab", "ArrowDown", "cmd+a".');
  let modifiers = 0;
  const order = []; // modifiers in the order they are pressed
  for (const m of parts) {
    const bit = MODIFIERS[m.toLowerCase()];
    if (!bit) throw new Error(`Unknown modifier "${m}". Use alt, ctrl, cmd/meta or shift.`);
    if (!(modifiers & bit)) order.push(bit);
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
  // Like fingers: modifiers go down one by one, the key is held briefly, then everything is released.
  let held = 0;
  for (const bit of order) {
    held |= bit;
    await keyEvent(tabId, { ...MODIFIER_KEYS[bit], type: 'rawKeyDown', modifiers: held });
    await sleep(between(55, 18, 20, 110));
  }
  await keyEvent(tabId, down);
  await sleep(between(75, 20, 35, 140));
  await keyEvent(tabId, { ...base, type: 'keyUp' });
  for (const bit of order.reverse()) {
    await sleep(between(35, 12, 10, 80));
    held &= ~bit;
    await keyEvent(tabId, { ...MODIFIER_KEYS[bit], type: 'keyUp', modifiers: held });
  }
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
    const tab = await chrome.tabs.create({ url: 'about:blank', active: !!active });
    await groupTab(tab);
    currentTabId = tab.id;
    // Take a background tab over before the site loads, so the site loads as a visible page.
    if (!active) await attach(tab.id).catch(() => {});
    const go = () => chrome.tabs.update(tab.id, { url: normalizeUrl(url) });
    const state = url ? await loadAfter(tab.id, go) : 'complete';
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
      shot = await capture(5000).catch(() => capture(8000));
    } catch {
      throw new Error(
        `Chrome did not draw tab ${tab.id}, so there is nothing to capture. If its window is minimized, restore it, or call tab_activate, then try again.`,
      );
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
    const t = await target(tab, { ref, x, y });
    await checkInput(tab.id, double ? 'The double-click' : 'The click', ['down'], () =>
      humanClick(tab.id, t.point, { button, count: double ? 2 : 1, size: t.size, view: t.view }),
    );
    const at = `(${Math.round(t.point.x)}, ${Math.round(t.point.y)})`;
    return { text: `${double ? 'Double-clicked' : 'Clicked'} ${ref ? `${ref} ` : ''}at ${at}` };
  },

  async hover({ tabId, ref, x, y }) {
    const tab = await resolveTab(tabId);
    await attach(tab.id);
    const t = await target(tab, { ref, x, y });
    await moveMouse(tab.id, t.point, { size: t.size, view: t.view });
    return { text: `Hovering at (${Math.round(t.point.x)}, ${Math.round(t.point.y)})` };
  },

  async type({ tabId, text, ref, clear = false, submit = false, paste = false }) {
    if (typeof text !== 'string') throw new Error('text is required.');
    const tab = await resolveTab(tabId);
    await attach(tab.id);
    if (ref) {
      const t = await target(tab, { ref });
      await checkInput(tab.id, 'The click on the field', ['down'], () =>
        humanClick(tab.id, t.point, { size: t.size, view: t.view }),
      );
      if (!clear) await inject(tab, pageCaretToEnd, [String(ref)]);
      await sleep(between(150, 50, 60, 300));
    }
    if (clear || text || submit) {
      await checkInput(tab.id, 'The typing', ['keys'], async () => {
        if (clear) {
          await pressKey(tab.id, `${await modKey()}+a`);
          await sleep(between(110, 35, 50, 220));
          await pressKey(tab.id, 'Backspace');
          await sleep(between(150, 50, 60, 300));
        }
        if (text) await (paste ? cdp(tab.id, 'Input.insertText', { text }) : typeText(tab.id, text));
        if (submit) {
          await sleep(between(250, 80, 100, 500));
          await pressKey(tab.id, 'Enter');
        }
      });
    }
    return { text: `Typed ${text.length} character${text.length === 1 ? '' : 's'}${submit ? ' and pressed Enter' : ''}` };
  },

  async press_key({ tabId, key, repeat = 1 }) {
    const tab = await resolveTab(tabId);
    await attach(tab.id);
    const times = Math.min(Math.max(Number(repeat) || 1, 1), 50);
    await checkInput(tab.id, 'The key press', ['keys'], async () => {
      for (let i = 0; i < times; i++) {
        if (i) await sleep(between(120, 40, 50, 260));
        await pressKey(tab.id, key);
      }
    });
    return { text: `Pressed ${key}${times > 1 ? ` x${times}` : ''}` };
  },

  async scroll({ tabId, direction, amount = 600, ref, x, y }) {
    const tab = await resolveTab(tabId);
    await attach(tab.id);
    if (ref && !direction) {
      await locate(tab, ref);
      return { text: `Scrolled ${ref} into view` };
    }
    const dir = direction || 'down';
    const px = Math.abs(Number(amount) || 600);
    const delta = { up: [0, -px], down: [0, px], left: [-px, 0], right: [px, 0] }[dir];
    if (!delta) throw new Error('direction must be "up", "down", "left" or "right".');
    let at;
    if (ref || typeof x === 'number') {
      const t = await target(tab, { ref, x, y });
      await moveMouse(tab.id, t.point, { size: t.size, view: t.view });
      at = t.point;
    } else {
      at = await pointerOnPage(tab.id);
    }
    await wheelScroll(tab.id, at, delta[0], delta[1]);
    const read = () =>
      pageValue(tab.id, '({ y: Math.round(scrollY), maxY: Math.max(0, Math.round(document.documentElement.scrollHeight - innerHeight)) })');
    let pos = await read();
    for (let i = 0; i < 8; i++) {
      // let smooth scrolling come to rest
      await sleep(100);
      const next = await read();
      if (next.y === pos.y) break;
      pos = next;
    }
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
