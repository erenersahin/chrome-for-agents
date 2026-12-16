#!/usr/bin/env node
// Chrome for Agents bridge.
//
//   node server/index.js                 MCP server over stdio (what agents launch)
//   node server/index.js serve           keep the bridge running on its own
//   node server/index.js call <tool> ['<json args>']   run one tool and print the result
//   node server/index.js status          show whether the bridge and extension are up
//
// One process owns the port (the "hub") and holds the extension's WebSocket.
// Any other process relays its calls to the hub over HTTP, and takes over as hub if it goes away.

import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { WebSocketServer } from 'ws';
import { TOOLS, INSTRUCTIONS } from './tools.js';

const VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
const HOST = '127.0.0.1';
const PORT = Number(process.env.CFA_PORT || 9223);
const EXTENSION_IDS = (process.env.CFA_EXTENSION_ID || 'ejccheojbaniihgnncmmmhfeeahgjemc').split(',').map((s) => s.trim());
const DIR = path.join(os.homedir(), '.chrome-for-agents');
const TOKEN_FILE = path.join(DIR, 'token');
const CONNECT_WAIT_MS = 8000;
const CALL_TIMEOUT_MS = 60000;
// Typing is paced like a person (about ten keys a second), so long text gets more time.
const callTimeout = (name, args) =>
  CALL_TIMEOUT_MS + (name === 'type' && !args?.paste ? String(args?.text ?? '').length * 250 : 0);
const NOT_CONNECTED =
  'The Chrome extension is not connected. Check that Chrome is open, the "Chrome for Agents" extension is loaded, and its popup switch is on.';

const log = (...a) => process.stderr.write(`[chrome-for-agents] ${a.join(' ')}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- token

function loadToken() {
  try {
    const t = fs.readFileSync(TOKEN_FILE, 'utf8').trim();
    if (t) return t;
  } catch {}
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  const t = crypto.randomBytes(24).toString('hex');
  try {
    fs.writeFileSync(TOKEN_FILE, `${t}\n`, { mode: 0o600, flag: 'wx' });
    return t;
  } catch {
    return fs.readFileSync(TOKEN_FILE, 'utf8').trim(); // another process created it first
  }
}

const TOKEN = loadToken();

function tokenMatches(header) {
  const got = Buffer.from(String(header || ''));
  const want = Buffer.from(`Bearer ${TOKEN}`);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

// ---------------------------------------------------------------- hub

let isHub = false;
let browsers = []; // extension sockets, newest last
const pending = new Map(); // call id -> { resolve, reject, timer, ws }
let seq = 0;

const activeBrowser = () => browsers.findLast((b) => b.readyState === b.OPEN) || null;

async function waitForBrowser(ms) {
  const deadline = Date.now() + ms;
  for (;;) {
    const b = activeBrowser();
    if (b || Date.now() >= deadline) return b;
    await sleep(100);
  }
}

function onExtension(ws) {
  browsers.push(ws);
  log('extension connected');
  ws.on('message', (raw) => {
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    if (m.type === 'ping') return ws.send('{"type":"pong"}');
    if (m.type === 'hello') return;
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    clearTimeout(p.timer);
    if (m.ok) p.resolve(m.result);
    else p.reject(new Error(m.error || 'Tool failed'));
  });
  ws.on('close', () => {
    browsers = browsers.filter((b) => b !== ws);
    log('extension disconnected');
    for (const [id, p] of pending) {
      if (p.ws !== ws) continue;
      pending.delete(id);
      clearTimeout(p.timer);
      p.reject(new Error('The Chrome extension disconnected before the tool finished.'));
    }
  });
  ws.on('error', () => {});
}

async function hubCall(name, args) {
  if (!TOOLS.some((t) => t.name === name)) throw new Error(`Unknown tool: ${name}`);
  const ws = await waitForBrowser(CONNECT_WAIT_MS);
  if (!ws) throw new Error(NOT_CONNECTED);
  const id = ++seq;
  const timeoutMs = callTimeout(name, args);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`${name} timed out after ${timeoutMs / 1000}s.`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer, ws });
    ws.send(JSON.stringify({ id, tool: name, args }));
  });
}

async function onHttp(req, res) {
  const send = (code, body) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  // Web pages always send Origin on cross-origin requests; nothing in a browser may use this API.
  if (req.headers.origin) return send(403, { ok: false, error: 'Requests from web pages are not allowed.' });
  if (!tokenMatches(req.headers.authorization)) {
    return send(401, { ok: false, error: `Missing or wrong token. Send "Authorization: Bearer <contents of ${TOKEN_FILE}>".` });
  }
  if (req.method === 'GET' && req.url === '/status') {
    return send(200, { ok: true, version: VERSION, pid: process.pid, extensionConnected: !!activeBrowser() });
  }
  if (req.method === 'GET' && req.url === '/tools') return send(200, { ok: true, tools: TOOLS });
  if (req.method === 'POST' && req.url === '/call') {
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 5_000_000) return send(413, { ok: false, error: 'Request too large.' });
    }
    let call;
    try {
      call = JSON.parse(body || '{}');
    } catch {
      return send(400, { ok: false, error: 'Body must be JSON: {"tool": "...", "args": {...}}' });
    }
    try {
      return send(200, { ok: true, result: await hubCall(call.tool, call.args || {}) });
    } catch (e) {
      return send(200, { ok: false, error: e.message });
    }
  }
  send(404, { ok: false, error: 'Not found. Endpoints: GET /status, GET /tools, POST /call' });
}

// Resolves true if this process now owns the port, false if another hub already does.
function startHub() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      onHttp(req, res).catch((e) => {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message }));
      });
    });
    const wss = new WebSocketServer({ noServer: true });
    server.on('upgrade', (req, socket, head) => {
      const origin = req.headers.origin || '';
      if (!EXTENSION_IDS.some((id) => origin === `chrome-extension://${id}`)) {
        socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
        return;
      }
      wss.handleUpgrade(req, socket, head, onExtension);
    });
    server.once('error', (e) => {
      if (e.code === 'EADDRINUSE') resolve(false);
      else reject(e);
    });
    server.listen(PORT, HOST, () => {
      server.on('error', (e) => log('server error:', e.message));
      log(`bridge listening on ${HOST}:${PORT}`);
      resolve(true);
    });
  });
}

// ---------------------------------------------------------------- relay to another hub

async function hubFetch(pathname, init = {}, timeoutMs = CALL_TIMEOUT_MS) {
  let res;
  try {
    res = await fetch(`http://${HOST}:${PORT}${pathname}`, {
      ...init,
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(timeoutMs + CONNECT_WAIT_MS + 5000),
    });
  } catch (e) {
    if (e?.cause?.code === 'ECONNREFUSED') {
      const err = new Error('The bridge is not running.');
      err.code = 'NO_HUB';
      throw err;
    }
    throw new Error(`Could not reach the bridge on port ${PORT}: ${e?.cause?.message || e.message}`);
  }
  let body;
  try {
    body = await res.json();
  } catch {
    throw new Error(`Port ${PORT} is used by another program. Set CFA_PORT to a free port (and the same port in the extension popup).`);
  }
  if (!body.ok) throw new Error(body.error || `Bridge error ${res.status}`);
  return body;
}

async function callTool(name, args) {
  if (isHub) return hubCall(name, args);
  try {
    return (await hubFetch('/call', { method: 'POST', body: JSON.stringify({ tool: name, args }) }, callTimeout(name, args))).result;
  } catch (e) {
    if (e.code !== 'NO_HUB') throw e;
  }
  // The process that owned the port has exited: take over, and let the extension reconnect to us.
  isHub = await startHub();
  if (isHub) return hubCall(name, args);
  return (await hubFetch('/call', { method: 'POST', body: JSON.stringify({ tool: name, args }) }, callTimeout(name, args))).result;
}

// ---------------------------------------------------------------- MCP (stdio, JSON-RPC)

function toContent(result) {
  const content = [];
  if (result?.text != null) content.push({ type: 'text', text: String(result.text) });
  if (result?.data !== undefined) content.push({ type: 'text', text: JSON.stringify(result.data, null, 2) });
  if (result?.image) content.push({ type: 'image', data: result.image.data, mimeType: result.image.mimeType });
  if (!content.length) content.push({ type: 'text', text: 'Done' });
  return content;
}

function runMcp() {
  const write = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    }
    const { id, method, params } = msg;
    if (id === undefined) return; // notifications need no reply
    const reply = (result) => write({ jsonrpc: '2.0', id, result });
    switch (method) {
      case 'initialize':
        return reply({
          protocolVersion: params?.protocolVersion || '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'chrome-for-agents', version: VERSION },
          instructions: INSTRUCTIONS,
        });
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({ tools: TOOLS });
      case 'tools/call':
        try {
          return reply({ content: toContent(await callTool(params?.name, params?.arguments || {})) });
        } catch (e) {
          return reply({ content: [{ type: 'text', text: `Error: ${e.message}` }], isError: true });
        }
      default:
        return write({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  });
  rl.on('close', () => process.exit(0));
}

// ---------------------------------------------------------------- CLI

async function main() {
  const [mode = 'mcp', ...rest] = process.argv.slice(2);

  if (mode === 'mcp') {
    isHub = await startHub();
    if (!isHub) log(`another bridge already owns port ${PORT}; relaying through it`);
    return runMcp();
  }

  if (mode === 'serve') {
    isHub = await startHub();
    if (!isHub) {
      console.log(`A bridge is already running on port ${PORT}.`);
      process.exit(0);
    }
    console.log(`Bridge running on ${HOST}:${PORT}. Waiting for the Chrome extension. Ctrl+C to stop.`);
    return;
  }

  if (mode === 'status') {
    try {
      const s = await hubFetch('/status');
      console.log(`Bridge: running on port ${PORT} (pid ${s.pid})`);
      console.log(`Extension: ${s.extensionConnected ? 'connected' : 'not connected'}`);
      process.exit(s.extensionConnected ? 0 : 1);
    } catch (e) {
      console.log(e.code === 'NO_HUB' ? `Bridge: not running (agents start it on demand, or run "serve")` : e.message);
      process.exit(1);
    }
  }

  if (mode === 'call') {
    const [name, json] = rest;
    if (!name) {
      console.error(`Usage: call <tool> ['<json args>']\nTools: ${TOOLS.map((t) => t.name).join(', ')}`);
      process.exit(2);
    }
    let args;
    try {
      args = json ? JSON.parse(json) : {};
    } catch {
      console.error(`Arguments must be JSON, e.g. '{"url":"https://example.com"}'`);
      process.exit(2);
    }
    try {
      const result = await callTool(name, args);
      if (result?.text != null) console.log(result.text);
      if (result?.data !== undefined) console.log(JSON.stringify(result.data, null, 2));
      if (result?.image) {
        const file = path.join(os.tmpdir(), `chrome-for-agents-${Date.now()}.jpg`);
        fs.writeFileSync(file, Buffer.from(result.image.data, 'base64'));
        console.log(`Image saved to ${file}`);
      }
      process.exit(0);
    } catch (e) {
      console.error(`Error: ${e.message}`);
      process.exit(1);
    }
  }

  console.error(`Unknown mode "${mode}". Use: (no argument) for MCP, serve, status, or call <tool> [json].`);
  process.exit(2);
}

main().catch((e) => {
  log(`fatal: ${e.message}`);
  process.exit(1);
});
