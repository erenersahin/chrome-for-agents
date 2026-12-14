// End-to-end test: a throwaway Chromium + the extension + the bridge, driven over MCP stdio.
// Run with: npm test   (needs a Chromium that still allows --load-extension, e.g. `npx playwright install chromium`;
// pass its binary as the first argument or in CFA_TEST_CHROME to use a specific one). Stop any running bridge first.
import { spawn, execFileSync } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const PAGE_PORT = 9333;
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'cfa-test-profile-'));

function findChrome() {
  const cache = path.join(os.homedir(), 'Library/Caches/ms-playwright');
  const dirs = fs.existsSync(cache) ? fs.readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse() : [];
  for (const d of dirs) {
    for (const arch of ['chrome-mac-arm64', 'chrome-mac', 'chrome-mac-x64']) {
      const bin = path.join(cache, d, arch, 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing');
      if (fs.existsSync(bin)) return bin;
    }
  }
  return null;
}
const CHROME = process.argv[2] || process.env.CFA_TEST_CHROME || findChrome();
if (!CHROME) {
  console.error('No test browser found. Run `npx playwright install chromium`, or pass a Chromium binary as the first argument.');
  process.exit(2);
}

// A bridge that is already running is connected to a real browser; this test must never drive that one.
await new Promise((resolve) => {
  const probe = net.connect(9223, '127.0.0.1');
  probe.on('error', resolve);
  probe.on('connect', () => {
    console.error('A bridge is already running on port 9223, so this test would act on your real browser. Close the agent sessions using it (or stop "serve") and run the test again.');
    process.exit(2);
  });
});

const html = fs.readFileSync(path.join(HERE, 'page.html'));
const pageServer = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html' });
  res.end(req.url === '/second' ? '<title>Second</title><h1>Second page</h1><a href="/">home</a>' : html);
}).listen(PAGE_PORT, '127.0.0.1');

// --- MCP client over stdio
const mcp = spawn('node', [path.join(ROOT, 'server/index.js')], { stdio: ['pipe', 'pipe', 'pipe'] });
let buf = '';
const waiting = new Map();
let nextId = 1;
mcp.stdout.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line); // stdout must be pure JSON-RPC
    waiting.get(m.id)?.(m);
    waiting.delete(m.id);
  }
});
let stderr = '';
mcp.stderr.on('data', (d) => (stderr += d));
const rpc = (method, params) =>
  new Promise((resolve) => {
    const id = nextId++;
    waiting.set(id, resolve);
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
const call = async (name, args = {}) => {
  const r = (await rpc('tools/call', { name, arguments: args })).result;
  const text = r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  const image = r.content.find((c) => c.type === 'image');
  return { text, image, isError: !!r.isError };
};

let failures = 0;
const check = (label, cond, detail = '') => {
  if (!cond) failures++;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${detail ? `  -> ${String(detail).replace(/\s+/g, ' ').slice(0, 220)}` : ''}`);
};

function jpegSize(b64) {
  const b = Buffer.from(b64, 'base64');
  let i = 2;
  while (i < b.length) {
    if (b[i] !== 0xff) { i++; continue; }
    const marker = b[i + 1];
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { h: b.readUInt16BE(i + 5), w: b.readUInt16BE(i + 7) };
    i += 2 + b.readUInt16BE(i + 2);
  }
  return null;
}

let chrome;
try {
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'e2e', version: '0' } });
  check('initialize', init.result?.serverInfo?.name === 'chrome-for-agents', JSON.stringify(init.result?.serverInfo));
  const list = await rpc('tools/list', {});
  check('tools/list', list.result.tools.length === 17, `${list.result.tools.length} tools`);
  const unknown = await rpc('resources/list', {});
  check('unknown method -> JSON-RPC error', unknown.error?.code === -32601);

  // Before the browser exists: a clear error, not a hang.
  const t0 = Date.now();
  const early = await call('tabs_list');
  check('no extension -> clear error', early.isError && /not connected/.test(early.text), `${Date.now() - t0}ms: ${early.text}`);

  // Security: a web page (wrong Origin) must not be able to pose as the extension, and HTTP needs the token.
  const badWs = await new Promise((resolve) => {
    const ws = new WebSocket('ws://127.0.0.1:9223/extension', { headers: { origin: 'https://evil.example' } });
    ws.onopen = () => resolve('opened');
    ws.onerror = () => resolve('rejected');
  });
  check('WebSocket from a non-extension origin rejected', badWs === 'rejected', badWs);
  const noTok = await fetch('http://127.0.0.1:9223/call', { method: 'POST', body: '{"tool":"tabs_list"}' });
  check('HTTP without token -> 401', noTok.status === 401, noTok.status);
  const webReq = await fetch('http://127.0.0.1:9223/status', { headers: { origin: 'https://evil.example' } });
  check('HTTP with a web Origin -> 403', webReq.status === 403, webReq.status);

  chrome = spawn(CHROME, [
    '--headless=new', `--user-data-dir=${PROFILE}`, `--load-extension=${ROOT}/extension`,
    `--disable-extensions-except=${ROOT}/extension`, '--no-first-run', '--no-default-browser-check',
    '--force-device-scale-factor=2', '--remote-debugging-port=9334', '--window-size=1200,800', 'about:blank',
  ], { stdio: 'ignore' });

  // Extension should dial in by itself.
  let tabs;
  for (let i = 0; i < 20; i++) {
    tabs = await call('tabs_list');
    if (!tabs.isError) break;
  }
  check('extension connects on its own; tabs_list', !tabs.isError && /"tabs"/.test(tabs.text), tabs.text);

  const created = await call('tab_create', { url: `http://127.0.0.1:${PAGE_PORT}/` });
  check('tab_create + load', /"loaded": true/.test(created.text) && /CFA Test Page/.test(created.text), created.text);
  const tabId = JSON.parse(created.text).id;

  const page = await call('read_page');
  console.log('\n' + page.text + '\n');
  const ref = (re) => page.text.match(re)?.[1];
  const refs = {
    name: ref(/textbox "Name[^\n]*\[ref=(e\d+)\]/),
    notes: ref(/textbox "Notes"[^\n]*\[ref=(e\d+)\]/),
    pick: ref(/select "Pick one"[^\n]*\[ref=(e\d+)\]/),
    agree: ref(/checkbox [^\n]*\[ref=(e\d+)\]/),
    go: ref(/button "Submit"[^\n]*\[ref=(e\d+)\]/),
    card: ref(/clickable "Clickable card"[^\n]*\[ref=(e\d+)\]/),
    link: ref(/link "Go to second page"[^\n]*\[ref=(e\d+)\]/),
  };
  check('read_page finds all controls', Object.values(refs).every(Boolean), JSON.stringify(refs));
  check('read_page lists heading + select options', /heading1 "Test form"/.test(page.text) && /options=\["One","Two","Three"\]/.test(page.text));

  const all = await call('read_page', { filter: 'all' });
  check('read_page filter=all includes text', /text "nothing yet"/.test(all.text) && /text "bottom"/.test(all.text));

  check('fill input', !(await call('fill', { ref: refs.name, value: 'Ada' })).isError);
  const typed = await call('type', { ref: refs.notes, text: 'new notes', clear: true });
  check('type with clear', !typed.isError, typed.text);
  const sel = await call('fill', { ref: refs.pick, value: 'Two' });
  check('fill select', /selected "Two"/.test(sel.text), sel.text);
  const badSel = await call('fill', { ref: refs.pick, value: 'Nine' });
  check('fill select bad option -> lists options', badSel.isError && /One \| Two \| Three/.test(badSel.text), badSel.text);
  const chk = await call('fill', { ref: refs.agree, value: true });
  check('fill checkbox', /checked/.test(chk.text), chk.text);
  const clicked = await call('click', { ref: refs.go });
  check('click by ref', !clicked.isError, clicked.text);
  const out = await call('evaluate', { code: 'document.getElementById("out").textContent' });
  check('form state after real click', out.text === 'Ada|new notes|Two|true', out.text);

  // Keyboard: append, select all, delete.
  await call('type', { ref: refs.name, text: ' Lovelace' });
  const v1 = await call('evaluate', { code: 'document.getElementById("name").value' });
  check('type appends at click position / into focused field', /Lovelace/.test(v1.text), v1.text);
  await call('press_key', { key: 'cmd+a' });
  await call('press_key', { key: 'Backspace' });
  const v2 = await call('evaluate', { code: 'document.getElementById("name").value' });
  check('press_key cmd+a then Backspace empties field', v2.text === '', JSON.stringify(v2.text));
  await call('type', { text: 'x' });
  await call('press_key', { key: 'shift+a' });
  await call('press_key', { key: 'b' });
  const v3 = await call('evaluate', { code: 'document.getElementById("name").value' });
  check('press_key types characters', v3.text === 'xAb', JSON.stringify(v3.text));

  const shot = await call('screenshot');
  const size = shot.image ? jpegSize(shot.image.data) : null;
  const vp = JSON.parse((await call('evaluate', { code: '({w: innerWidth, h: innerHeight, dpr: devicePixelRatio})' })).text);
  check('screenshot is CSS-pixel sized on a 2x display', size && size.w === vp.w && size.h === vp.h, `image ${JSON.stringify(size)} viewport ${JSON.stringify(vp)}`);

  // Coordinate click on the card, using where it really is.
  const box = JSON.parse((await call('evaluate', { code: '(() => { const r = document.getElementById("card").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()' })).text);
  await call('click', { x: box.x, y: box.y });
  await call('click', { ref: refs.card, double: true });
  const hits = await call('evaluate', { code: 'document.getElementById("card").dataset.hit' });
  check('click by x/y + double-click by ref', hits.text === '3', hits.text);
  check('hover', !(await call('hover', { ref: refs.card })).isError);

  const sc = await call('scroll', { direction: 'down', amount: 500 });
  check('scroll down', /y=5\d\d of/.test(sc.text) || /y=[1-9]\d* of/.test(sc.text), sc.text);
  const sv = await call('scroll', { ref: refs.go });
  check('scroll ref into view', /into view/.test(sv.text), sv.text);

  const logs = await call('console_messages');
  check('console_messages captured page log', /\[log\] submitted Ada/.test(logs.text), logs.text);
  const err = await call('evaluate', { code: 'nope.nope' });
  check('evaluate error is reported', err.isError && /ReferenceError/.test(err.text), err.text);
  const aw = await call('evaluate', { code: 'await new Promise(r => setTimeout(() => r(6 * 7), 50))' });
  check('evaluate supports top-level await', aw.text === '42', aw.text);

  const text = await call('get_page_text');
  check('get_page_text', /Test form/.test(text.text) && /bottom/.test(text.text));

  await call('click', { ref: refs.link });
  await call('wait', { seconds: 1 });
  const second = await call('get_page_text');
  check('link click navigates', /Second page/.test(second.text), second.text);
  const stale = await call('click', { ref: refs.go });
  check('stale ref -> helpful error', stale.isError && /read_page again/.test(stale.text), stale.text);
  const back = await call('navigate', { url: 'back' });
  check('navigate back', /CFA Test Page/.test(back.text) && /"loaded": true/.test(back.text), back.text);
  const nav = await call('navigate', { url: `127.0.0.1:${PAGE_PORT}/second` });
  check('navigate to URL', /"title": "Second"/.test(nav.text) && /"loaded": true/.test(nav.text), nav.text);
  const hash = await call('navigate', { url: `http://127.0.0.1:${PAGE_PORT}/second#x` });
  check('same-page navigation does not hang', /"loaded": true/.test(hash.text), hash.text);

  // A second process relays through the hub (the multi-agent path) via the CLI.
  const cli = execFileSync('node', [path.join(ROOT, 'server/index.js'), 'call', 'evaluate', `{"tabId":${tabId},"code":"document.title"}`]).toString().trim();
  check('second process relays through the hub (CLI call)', cli === 'Second', cli);
  const status = execFileSync('node', [path.join(ROOT, 'server/index.js'), 'status']).toString();
  check('status command', /Extension: connected/.test(status), status);

  const restricted = await call('tab_create', { url: 'chrome://version' });
  const rid = JSON.parse(restricted.text).id;
  const rr = await call('read_page', { tabId: rid });
  check('restricted page -> clear error', rr.isError && /Cannot access/.test(rr.text), rr.text);
  await call('tab_close', { tabId: rid });

  // Kill switch: drive the real popup page over the test browser's own debugging port.
  const EXT = 'ejccheojbaniihgnncmmmhfeeahgjemc';
  const target = await (await fetch(`http://127.0.0.1:9334/json/new?${encodeURIComponent(`chrome-extension://${EXT}/popup.html`)}`, { method: 'PUT' })).json();
  const dbg = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => (dbg.onopen = r));
  let dbgId = 0;
  const popupEval = (expression) => new Promise((resolve) => {
    const id = ++dbgId;
    const on = (ev) => { const m = JSON.parse(ev.data); if (m.id === id) { dbg.removeEventListener('message', on); resolve(m.result?.result?.value); } };
    dbg.addEventListener('message', on);
    dbg.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true } }));
  });
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  await wait(1500);
  const onText = await popupEval('document.getElementById("status").textContent');
  check('popup shows connected', /Connected to the bridge on port 9223/.test(onText), onText);
  await call('screenshot', { tabId }); // make sure a debugger session exists to be torn down
  await popupEval('document.getElementById("enabled").click()');
  await wait(1500);
  const offText = await popupEval('document.getElementById("status").textContent');
  check('popup switch off -> popup says off', /^Off/.test(offText), offText);
  const blocked = await call('tabs_list');
  check('popup switch off -> agents are cut off', blocked.isError && /not connected/.test(blocked.text), blocked.text);
  await popupEval('document.getElementById("enabled").click()');
  let again;
  for (let i = 0; i < 5; i++) { again = await call('evaluate', { tabId, code: 'document.title' }); if (!again.isError) break; }
  check('popup switch on -> agents work again', again.text === 'Second', again.text);
  dbg.close();

  const closed = await call('tab_close', { tabId });
  check('tab_close', /Closed/.test(closed.text), closed.text);
  const gone = await call('screenshot', { tabId });
  check('closed tab -> clear error', gone.isError && /No tab with id/.test(gone.text), gone.text);

  // Takeover: the process that owns the port exits; the next caller becomes the bridge and the extension follows.
  mcp.kill();
  await new Promise((r) => mcp.on('exit', r));
  const t1 = Date.now();
  let took;
  try { took = execFileSync('node', [path.join(ROOT, 'server/index.js'), 'call', 'tabs_list'], { stdio: ['ignore', 'pipe', 'pipe'] }).toString(); }
  catch (e) { took = `ERR ${e.stderr}`; }
  check('bridge owner exits -> next caller takes over, extension reconnects', /"tabs"/.test(took), `${Date.now() - t1}ms ${took}`);
} catch (e) {
  failures++;
  console.log('TEST CRASHED:', e);
} finally {
  chrome?.kill();
  mcp.kill();
  pageServer.close();
  fs.rmSync(PROFILE, { recursive: true, force: true });
  console.log(`\nbridge log:\n${stderr.trim()}`);
  console.log(`\n${failures ? `${failures} FAILED` : 'ALL PASSED'}`);
  process.exit(failures ? 1 : 0);
}
