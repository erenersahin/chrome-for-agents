// Service worker: keeps a WebSocket open to the local bridge and runs the tools it asks for.
import { TOOLS, detachAll } from './tools.js';

const DEFAULT_PORT = 9223;
const RETRY_MS = 2000;
const VERSION = chrome.runtime.getManifest().version;

let enabled = true;
let port = DEFAULT_PORT;
let ws = null;
let retryTimer = null;

const ready = chrome.storage.local.get({ enabled: true, port: DEFAULT_PORT }).then((s) => {
  enabled = s.enabled;
  port = s.port;
  connect();
  updateBadge();
});

const isOpen = () => ws?.readyState === WebSocket.OPEN;

function updateBadge() {
  const [text, color] = !enabled ? ['OFF', '#b3261e'] : isOpen() ? ['ON', '#1a7f37'] : ['', '#777777'];
  chrome.action.setBadgeText({ text });
  chrome.action.setBadgeBackgroundColor({ color });
}

function scheduleRetry() {
  clearTimeout(retryTimer);
  if (enabled) retryTimer = setTimeout(connect, RETRY_MS);
}

function connect() {
  clearTimeout(retryTimer);
  if (!enabled) return;
  if (ws && ws.readyState <= WebSocket.OPEN) return; // already connecting or open
  let sock;
  try {
    sock = new WebSocket(`ws://127.0.0.1:${port}/extension`);
  } catch {
    scheduleRetry();
    return;
  }
  ws = sock;
  sock.onopen = () => {
    sock.send(JSON.stringify({ type: 'hello', version: VERSION }));
    updateBadge();
  };
  sock.onmessage = (ev) => onCommand(sock, ev.data);
  sock.onclose = () => {
    if (ws === sock) ws = null;
    updateBadge();
    scheduleRetry();
  };
}

function disconnect() {
  const sock = ws;
  ws = null;
  sock?.close();
}

async function onCommand(sock, raw) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch {
    return;
  }
  if (msg.id == null) return; // pong and other notices
  let reply;
  try {
    if (!enabled) throw new Error('Agent access is switched off in the Chrome for Agents popup.');
    const tool = TOOLS[msg.tool];
    if (!tool) throw new Error(`Unknown tool: ${msg.tool}`);
    reply = { id: msg.id, ok: true, result: await tool(msg.args || {}) };
  } catch (e) {
    reply = { id: msg.id, ok: false, error: String(e?.message || e) };
  }
  if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify(reply));
}

// Keep the worker alive while agent access is on, so reconnects take seconds, not minutes.
setInterval(() => {
  if (!enabled) return;
  if (isOpen()) ws.send('{"type":"ping"}');
  chrome.runtime.getPlatformInfo(() => {}); // any extension API call resets the idle timer
}, 20000);

// Backstop: if Chrome does stop the worker, this wakes it and reconnects.
chrome.alarms.create('wake', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => ready.then(connect));
chrome.runtime.onStartup.addListener(() => ready.then(connect));
chrome.runtime.onInstalled.addListener(() => ready.then(connect));

// Popup <-> worker.
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    await ready;
    if (msg.type === 'setEnabled') {
      enabled = !!msg.enabled;
      await chrome.storage.local.set({ enabled });
      if (enabled) {
        connect();
      } else {
        disconnect();
        await detachAll();
      }
      updateBadge();
    } else if (msg.type === 'setPort') {
      const next = Number(msg.port);
      if (Number.isInteger(next) && next >= 1024 && next <= 65535 && next !== port) {
        port = next;
        await chrome.storage.local.set({ port });
        disconnect();
        connect();
      }
    }
    sendResponse({ enabled, port, connected: isOpen() });
  })();
  return true; // async response
});
