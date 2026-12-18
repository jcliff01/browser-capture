// Browser Capture — service worker.
// Attaches the Chrome DevTools Protocol (chrome.debugger) to the tab(s) being
// captured and records console, network, WebSocket and WebRTC activity into
// IndexedDB until the user stops the capture and exports it.

import * as DB from './lib/db.js';
import { redactHeaders, redactUrl, redactText } from './lib/redact.js';
import { DEFAULT_SETTINGS } from './lib/settings.js';

const VERSION = chrome.runtime.getManifest().version;


const DEFAULT_STATE = {
  capturing: false,
  debug: false,
  tabs: [],
  tabInfo: {},
  startedAt: null,
  stoppedAt: null
};

const EMPTY_COUNTERS = { console: 0, errors: 0, network: 0, failed: 0, ws: 0, webrtc: 0 };

// ---------------------------------------------------------------- storage --

async function getState() {
  const { state } = await chrome.storage.local.get('state');
  return { ...DEFAULT_STATE, ...(state || {}) };
}
async function setState(patch) {
  const state = { ...(await getState()), ...patch };
  await chrome.storage.local.set({ state });
  updateBadge(state);
  return state;
}
async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return { ...DEFAULT_SETTINGS, ...(settings || {}) };
}

// Cached copies so the hot event path stays synchronous.
let cache = { state: { ...DEFAULT_STATE }, settings: { ...DEFAULT_SETTINGS } };
let counters = { ...EMPTY_COUNTERS };
const ready = (async () => {
  // The Redcell Ops upload key lives in storage.local: keep it out of reach of content scripts (they don't use storage).
  try { await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' }); } catch { /* older browser */ }
  cache.state = await getState();
  cache.settings = await getSettings();
  const { counters: c } = await chrome.storage.local.get('counters');
  counters = { ...EMPTY_COUNTERS, ...(c || {}) };
  updateBadge(cache.state);
})();

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.state) cache.state = { ...DEFAULT_STATE, ...(changes.state.newValue || {}) };
  if (changes.settings) cache.settings = { ...DEFAULT_SETTINGS, ...(changes.settings.newValue || {}) };
});

// ------------------------------------------------------------ write queue --

let queue = [];
let flushTimer = null;
let flushing = Promise.resolve();

function record(kind, data) {
  queue.push({ ts: Date.now(), ...data, kind });
  if (queue.length >= 500) flush();
  else if (!flushTimer) flushTimer = setTimeout(flush, 1000);
}

function flush() {
  clearTimeout(flushTimer);
  flushTimer = null;
  const batch = queue;
  queue = [];
  flushing = flushing
    .then(async () => {
      if (batch.length) await DB.addMany(batch);
      await chrome.storage.local.set({ counters });
    })
    .catch((e) => console.warn('[browser-capture] flush failed', e));
  return flushing;
}

// ------------------------------------------------------------------ badge --

function updateBadge(state) {
  const text = state.capturing ? 'REC' : state.debug ? 'DBG' : '';
  chrome.action.setBadgeText({ text });
  chrome.action.setBadgeBackgroundColor({ color: state.capturing ? (state.debug ? '#d97706' : '#dc2626') : '#d97706' });
}

// --------------------------------------------------------- redaction glue --

const R = {
  url: (u) => (cache.settings.redact ? redactUrl(u) : u),
  headers: (h) => (cache.settings.redact ? redactHeaders(h) : h),
  text: (t) => (cache.settings.redact ? redactText(t) : t)
};

function truncate(text, maxBytes) {
  if (typeof text !== 'string') return text;
  return text.length > maxBytes ? text.slice(0, maxBytes) + `… [truncated ${text.length - maxBytes} chars]` : text;
}

// ---------------------------------------------------------------- capture --

const send = (target, method, params = {}) => chrome.debugger.sendCommand(target, method, params);

async function enableDomains(target) {
  const steps = [
    ['Runtime.enable'],
    ['Log.enable'],
    ['Network.enable', { maxPostDataSize: 65536 }]
  ];
  for (const [m, p] of steps) {
    try { await send(target, m, p); } catch { /* not every target type has every domain */ }
  }
  try {
    await send(target, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  } catch { /* workers etc. */ }
}

async function attachTab(tabId) {
  const target = { tabId };
  await chrome.debugger.attach(target, '1.3');
  await enableDomains(target);
}

async function startCapture(tabId) {
  await ready;
  if (cache.state.capturing) return { ok: false, error: 'Already capturing. Stop first.' };
  const tab = await chrome.tabs.get(tabId);
  if (!/^(https?|file):/.test(tab.url || '')) {
    return { ok: false, error: 'This page cannot be captured (browser/system page). Open the app tab first.' };
  }

  await flush();
  await DB.clearAll();
  requests.clear();
  wsUrls.clear();
  counters = { ...EMPTY_COUNTERS };

  try {
    await attachTab(tabId);
  } catch (e) {
    return { ok: false, error: 'Could not attach: ' + e.message + ' (close DevTools on this tab and try again)' };
  }

  const state = await setState({
    capturing: true,
    tabs: [tabId],
    tabInfo: { [tabId]: { url: R.url(tab.url), title: tab.title } },
    startedAt: Date.now(),
    stoppedAt: null
  });
  cache.state = state;

  record('meta', {
    event: 'capture-start', tabId, url: R.url(tab.url), title: tab.title,
    userAgent: navigator.userAgent, extensionVersion: VERSION, debug: state.debug,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone
  });
  await broadcastConfig();
  return { ok: true };
}

async function addTab(tabId) {
  await ready;
  if (!cache.state.capturing) return { ok: false, error: 'Not capturing.' };
  if (cache.state.tabs.includes(tabId)) return { ok: true };
  const tab = await chrome.tabs.get(tabId);
  try {
    await attachTab(tabId);
  } catch (e) {
    return { ok: false, error: 'Could not attach: ' + e.message };
  }
  const state = await setState({
    tabs: [...cache.state.tabs, tabId],
    tabInfo: { ...cache.state.tabInfo, [tabId]: { url: R.url(tab.url), title: tab.title } }
  });
  cache.state = state;
  record('meta', { event: 'tab-added', tabId, url: R.url(tab.url), title: tab.title });
  await broadcastConfig();
  return { ok: true };
}

let stopping = false;
async function stopCapture(reason = 'user') {
  await ready;
  const st = cache.state;
  if (!st.capturing || stopping) return { ok: true };
  stopping = true;
  try {
    return await doStop(st, reason);
  } finally {
    stopping = false;
  }
}

async function doStop(st, reason) {
  for (const tabId of st.tabs) {
    try { await chrome.debugger.detach({ tabId }); } catch { /* already gone */ }
  }
  // Anything still in flight is saved as incomplete.
  for (const req of requests.values()) finalizeRequest(req, { incomplete: true });
  requests.clear();

  record('meta', { event: 'capture-stop', reason });
  const prevTabs = st.tabs;
  cache.state = await setState({ capturing: false, stoppedAt: Date.now() });
  await broadcastConfig(prevTabs);
  await flush();
  return { ok: true };
}

// --------------------------------------------------------- debug toggles --

async function setDebug(on) {
  await ready;
  cache.state = await setState({ debug: on });
  record('meta', { event: on ? 'debug-on' : 'debug-off' });
  await broadcastConfig();
  const applied = on ? await applyFlags() : await restoreFlags();
  return { ok: true, flagsApplied: applied };
}

// Custom localStorage flags ("Enable debug" sets them, "Disable"/"Reset" restores
// the original values). Configured on the Settings page.
async function targetTabsForFlags() {
  const tabs = await chrome.tabs.query({});
  return tabs.filter((t) => /^https?:/.test(t.url || ''));
}

async function applyFlags() {
  const flags = cache.settings.customFlags || [];
  if (!flags.length) return 0;
  const { flagBackups = {} } = await chrome.storage.local.get('flagBackups');
  let applied = 0;
  for (const tab of await targetTabsForFlags()) {
    const host = new URL(tab.url).host;
    const mine = flags.filter((f) => f.key && (!f.match || host.includes(f.match)));
    if (!mine.length) continue;
    try {
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: 'MAIN',
        args: [mine],
        func: (flags) => {
          const originals = {};
          for (const f of flags) {
            originals[f.key] = localStorage.getItem(f.key);
            localStorage.setItem(f.key, f.value ?? 'true');
          }
          return { origin: location.origin, originals };
        }
      });
      const prev = flagBackups[result.origin] || {};
      // Keep the very first original so repeated "Enable" clicks don't overwrite it.
      flagBackups[result.origin] = { ...result.originals, ...prev };
      applied += mine.length;
    } catch { /* tab not scriptable */ }
  }
  await chrome.storage.local.set({ flagBackups });
  if (applied) record('meta', { event: 'debug-flags-set', count: applied });
  return applied;
}

async function restoreFlags() {
  const { flagBackups = {} } = await chrome.storage.local.get('flagBackups');
  const origins = Object.keys(flagBackups);
  if (!origins.length) return 0;
  let restored = 0;
  for (const tab of await targetTabsForFlags()) {
    const origin = new URL(tab.url).origin;
    const originals = flagBackups[origin];
    if (!originals) continue;
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: 'MAIN',
        args: [originals],
        func: (originals) => {
          for (const [k, v] of Object.entries(originals)) {
            if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v);
          }
        }
      });
      delete flagBackups[origin];
      restored++;
    } catch { /* ignore */ }
  }
  await chrome.storage.local.set({ flagBackups });
  return restored;
}

async function resetToDefault() {
  await stopCapture('reset');
  await setDebug(false);
  await restoreFlags();
  record('meta', { event: 'reset-to-default' });
  await flush();
  return { ok: true };
}

async function clearLogs() {
  await ready;
  if (cache.state.capturing) return { ok: false, error: 'Stop the capture before clearing.' };
  queue = [];
  await flush();
  await DB.clearAll();
  counters = { ...EMPTY_COUNTERS };
  await chrome.storage.local.set({ counters });
  cache.state = await setState({ tabs: [], tabInfo: {}, startedAt: null, stoppedAt: null });
  return { ok: true };
}

// ------------------------------------------------ config to content pages --

function pageConfig(tabId) {
  const st = cache.state;
  const capturing = st.capturing && st.tabs.includes(tabId);
  return {
    capturing,
    debug: st.debug,
    statsIntervalMs: st.debug ? cache.settings.debugStatsIntervalMs : cache.settings.statsIntervalMs
  };
}

async function broadcastConfig(extraTabs = []) {
  const ids = new Set([...cache.state.tabs, ...extraTabs]);
  for (const tabId of ids) {
    chrome.tabs.sendMessage(tabId, { type: 'bc-config', cfg: pageConfig(tabId) }).catch(() => {});
  }
}

// ------------------------------------------------------ CDP event handling --

const requests = new Map(); // key -> request record
const wsUrls = new Map();   // key -> websocket url

const keyOf = (source, requestId) => `${source.sessionId || 'root'}|${requestId}`;

function formatArgs(args = []) {
  const one = (a) => {
    if (!a) return '';
    if (a.type === 'string') return a.value;
    if ('value' in a) return typeof a.value === 'object' ? JSON.stringify(a.value) : String(a.value);
    if (a.unserializableValue) return a.unserializableValue;
    if (a.preview && a.preview.properties) {
      const p = a.preview;
      const more = p.overflow ? ', …' : '';
      if (p.subtype === 'array') return `[${p.properties.map((x) => x.value).join(', ')}${more}]`;
      if (p.subtype === 'error') return a.description || 'Error';
      return `${a.className && a.className !== 'Object' ? a.className + ' ' : ''}{${p.properties.map((x) => `${x.name}: ${x.value}`).join(', ')}${more}}`;
    }
    return a.description || `[${a.subtype || a.type}]`;
  };
  if (!args.length) return '';
  // printf-style substitution for the first argument
  const rest = args.slice(1);
  let first = one(args[0]);
  if (args[0].type === 'string' && /%[sdifoOc]/.test(first)) {
    first = first.replace(/%[sdifoOc]/g, (m) => {
      if (!rest.length) return m;
      const a = rest.shift();
      return m === '%c' ? '' : one(a);
    });
  }
  return [first, ...rest.map(one)].join(' ');
}

function topFrame(stackTrace) {
  const f = stackTrace && stackTrace.callFrames && stackTrace.callFrames[0];
  return f ? { url: R.url(f.url), line: f.lineNumber + 1, col: f.columnNumber + 1 } : {};
}

function wallFor(req, ts) {
  return req && req.wallStart ? req.wallStart + (ts - req.startTs) * 1000 : Date.now();
}

function finalizeRequest(req, extra = {}) {
  Object.assign(req, extra);
  requests.delete(req.key);
  counters.network++;
  if (req.error || (req.response && req.response.status >= 400)) counters.failed++;
  record('network', req);
}

const TEXT_MIME = /json|text|xml|javascript|x-www-form-urlencoded|sdp/i;

async function onEvent(source, method, params) {
  await ready;
  const st = cache.state;
  if (!st.capturing || !st.tabs.includes(source.tabId)) return;
  const target = source.sessionId ? { tabId: source.tabId, sessionId: source.sessionId } : { tabId: source.tabId };
  const debug = st.debug;

  switch (method) {
    // ---- console / errors
    case 'Runtime.consoleAPICalled': {
      const level = params.type === 'warning' ? 'warn' : params.type;
      counters.console++;
      if (level === 'error' || level === 'assert') counters.errors++;
      record('console', {
        tabId: source.tabId, session: source.sessionId || null,
        time: params.timestamp, level, source: 'console-api',
        text: R.text(formatArgs(params.args)), ...topFrame(params.stackTrace)
      });
      break;
    }
    case 'Runtime.exceptionThrown': {
      const d = params.exceptionDetails || {};
      counters.console++;
      counters.errors++;
      const desc = (d.exception && (d.exception.description || d.exception.value)) || d.text;
      record('console', {
        tabId: source.tabId, session: source.sessionId || null,
        time: params.timestamp, level: 'error', source: 'uncaught-exception',
        text: R.text(String(desc)), url: R.url(d.url), line: (d.lineNumber ?? -1) + 1
      });
      break;
    }
    case 'Log.entryAdded': {
      const e = params.entry;
      if (e.level === 'verbose' && !debug) break;
      counters.console++;
      if (e.level === 'error') counters.errors++;
      record('console', {
        tabId: source.tabId, session: source.sessionId || null,
        time: e.timestamp, level: e.level, source: 'browser-' + e.source,
        text: R.text(e.text), url: R.url(e.url), line: e.lineNumber != null ? e.lineNumber + 1 : undefined
      });
      break;
    }

    // ---- child targets (cross-origin iframes, workers)
    case 'Target.attachedToTarget': {
      const child = { tabId: source.tabId, sessionId: params.sessionId };
      record('meta', { event: 'target-attached', type: params.targetInfo.type, url: R.url(params.targetInfo.url) });
      enableDomains(child).then(() => send(child, 'Runtime.runIfWaitingForDebugger').catch(() => {}));
      break;
    }

    // ---- network
    case 'Network.requestWillBeSent': {
      const key = keyOf(source, params.requestId);
      const prev = requests.get(key);
      if (prev && params.redirectResponse) {
        prev.response = responseOf(params.redirectResponse);
        finalizeRequest(prev, { endTs: params.timestamp });
      }
      const r = params.request;
      requests.set(key, {
        key, tabId: source.tabId, session: source.sessionId || null,
        requestId: params.requestId, type: params.type,
        startTs: params.timestamp, wallStart: params.wallTime * 1000,
        initiator: params.initiator && params.initiator.type,
        request: {
          method: r.method, url: R.url(r.url), headers: R.headers(r.headers),
          postData: r.postData ? R.text(truncate(r.postData, 65536)) : undefined
        }
      });
      break;
    }
    case 'Network.requestWillBeSentExtraInfo': {
      const req = requests.get(keyOf(source, params.requestId));
      if (req) req.request.headers = { ...req.request.headers, ...R.headers(params.headers) };
      break;
    }
    case 'Network.responseReceived': {
      const req = requests.get(keyOf(source, params.requestId));
      if (req) req.response = responseOf(params.response);
      break;
    }
    case 'Network.responseReceivedExtraInfo': {
      const req = requests.get(keyOf(source, params.requestId));
      if (req && req.response) req.response.headers = { ...req.response.headers, ...R.headers(params.headers) };
      else if (req) req.extraResponseHeaders = R.headers(params.headers);
      break;
    }
    case 'Network.loadingFinished': {
      const req = requests.get(keyOf(source, params.requestId));
      if (!req) break;
      req.endTs = params.timestamp;
      req.encodedDataLength = params.encodedDataLength;
      const wantBody = debug || cache.settings.captureBodiesNormal;
      const mime = (req.response && req.response.mimeType) || '';
      if (wantBody && TEXT_MIME.test(mime) && params.encodedDataLength <= cache.settings.maxBodyKB * 1024) {
        try {
          const body = await send(target, 'Network.getResponseBody', { requestId: params.requestId });
          req.body = body.base64Encoded ? { base64: true, text: body.body } : { text: R.text(body.body) };
        } catch { /* body evicted */ }
      }
      finalizeRequest(req);
      break;
    }
    case 'Network.loadingFailed': {
      const req = requests.get(keyOf(source, params.requestId));
      if (!req) break;
      finalizeRequest(req, {
        endTs: params.timestamp,
        error: params.errorText + (params.blockedReason ? ` (blocked: ${params.blockedReason})` : '') +
          (params.corsErrorStatus ? ` (CORS: ${params.corsErrorStatus.corsError})` : ''),
        canceled: params.canceled
      });
      break;
    }

    // ---- websockets (Genesys notifications, Finesse, softphone signalling…)
    case 'Network.webSocketCreated': {
      const key = keyOf(source, params.requestId);
      wsUrls.set(key, R.url(params.url));
      requests.set(key, {
        key, tabId: source.tabId, session: source.sessionId || null, requestId: params.requestId,
        type: 'WebSocket', isWebSocket: true, wallStart: Date.now(), startTs: null,
        request: { method: 'GET', url: R.url(params.url), headers: {} }
      });
      record('ws', { key, dir: 'open', url: R.url(params.url) });
      break;
    }
    case 'Network.webSocketWillSendHandshakeRequest': {
      const req = requests.get(keyOf(source, params.requestId));
      if (req) {
        req.startTs = params.timestamp;
        req.wallStart = params.wallTime * 1000;
        req.request.headers = R.headers(params.request.headers);
      }
      break;
    }
    case 'Network.webSocketHandshakeResponseReceived': {
      const req = requests.get(keyOf(source, params.requestId));
      if (req) {
        req.response = {
          status: params.response.status, statusText: params.response.statusText,
          headers: R.headers(params.response.headers), mimeType: 'x-unknown'
        };
        // Save the handshake now so long-lived sockets still appear in the HAR.
        finalizeRequest(req, { endTs: params.timestamp });
      }
      break;
    }
    case 'Network.webSocketFrameSent':
    case 'Network.webSocketFrameReceived': {
      const key = keyOf(source, params.requestId);
      const maxChars = (debug ? cache.settings.maxBodyKB : cache.settings.normalFrameKB) * 1024;
      const f = params.response;
      counters.ws++;
      record('ws', {
        key, url: wsUrls.get(key), dir: method.endsWith('Sent') ? 'send' : 'receive',
        opcode: f.opcode, data: f.opcode === 1 ? R.text(truncate(f.payloadData, maxChars)) : `[binary ${f.payloadData.length} b64 chars]`
      });
      break;
    }
    case 'Network.webSocketFrameError': {
      const key = keyOf(source, params.requestId);
      counters.ws++;
      counters.errors++;
      record('ws', { key, url: wsUrls.get(key), dir: 'error', data: params.errorMessage });
      break;
    }
    case 'Network.webSocketClosed': {
      const key = keyOf(source, params.requestId);
      record('ws', { key, url: wsUrls.get(key), dir: 'close' });
      const pending = requests.get(key);
      if (pending) finalizeRequest(pending, { error: 'closed before handshake completed' });
      break;
    }
  }
}

function responseOf(r) {
  return {
    url: R.url(r.url), status: r.status, statusText: r.statusText,
    headers: R.headers(r.headers), mimeType: r.mimeType, protocol: r.protocol,
    remoteIPAddress: r.remoteIPAddress, remotePort: r.remotePort,
    fromDiskCache: r.fromDiskCache, fromServiceWorker: r.fromServiceWorker,
    timing: r.timing
  };
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  onEvent(source, method, params).catch((e) => console.warn('[browser-capture]', method, e));
});

chrome.debugger.onDetach.addListener(async (source, reason) => {
  await ready;
  const st = cache.state;
  if (!st.capturing || !st.tabs.includes(source.tabId)) return;
  record('meta', { event: 'detached', tabId: source.tabId, reason });
  const tabs = st.tabs.filter((t) => t !== source.tabId);
  if (!tabs.length) {
    await stopCapture(reason === 'canceled_by_user' ? 'banner-cancelled' : reason);
  } else {
    cache.state = await setState({ tabs });
  }
});

// ------------------------------------------------- messages from the pages --

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    await ready;
    const tabId = sender.tab && sender.tab.id;
    switch (msg && msg.type) {
      // content scripts
      case 'hello':
        return { cfg: pageConfig(tabId) };
      case 'webrtc': {
        if (!cache.state.capturing || !cache.state.tabs.includes(tabId)) return {};
        const m = msg.msg || {};
        const kind = m.type === 'pc-stats' ? 'webrtc-stats' : 'webrtc';
        if (kind === 'webrtc') counters.webrtc++;
        if (m.type === 'gum-error' || m.type === 'pc-call-error') counters.errors++;
        record(kind, { tabId, frameUrl: R.url(sender.url), ...m, ts: m.t || Date.now() });
        return {};
      }
      // popup / export page
      case 'status':
        return { state: cache.state, counters: { ...counters }, settings: cache.settings, version: VERSION };
      case 'start':
        return startCapture(msg.tabId);
      case 'addTab':
        return addTab(msg.tabId);
      case 'stop':
        return stopCapture('user');
      case 'debug':
        return setDebug(!!msg.on);
      case 'reset':
        return resetToDefault();
      case 'clear':
        return clearLogs();
      case 'flush':
        await flush();
        return { ok: true };
      default:
        return {};
    }
  })().then(sendResponse, (e) => sendResponse({ ok: false, error: String(e && e.message || e) }));
  return true;
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await ready;
  if (cache.state.capturing && cache.state.tabs.includes(tabId)) {
    record('meta', { event: 'tab-closed', tabId });
  }
});

// A browser restart drops every debugger session, so a "capturing" state left
// over from last time is stale.
chrome.runtime.onStartup.addListener(async () => {
  const st = await getState();
  if (st.capturing) await setState({ capturing: false, stoppedAt: Date.now() });
});
