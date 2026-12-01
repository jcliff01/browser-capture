const $ = (id) => document.getElementById(id);
const call = (msg) => chrome.runtime.sendMessage(msg);

let activeTab = null;

function show(text, isError = false) {
  const el = $('msg');
  el.textContent = text;
  el.className = 'msg' + (isError ? ' err' : '');
}

function hms(ms) {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return (h ? h + ':' : '') + String(m).padStart(2, '0') + ':' + String(sec).padStart(2, '0');
}

async function refresh() {
  const { state, counters, version } = await call({ type: 'status' });
  $('version').textContent = 'v' + version;

  const cap = state.capturing;
  $('capDot').className = 'dot' + (cap ? ' rec' : '');
  $('capState').textContent = cap ? 'Capturing' : state.stoppedAt ? 'Stopped' : 'Idle';
  $('timer').textContent = state.startedAt ? hms((cap ? Date.now() : state.stoppedAt) - state.startedAt) : '';
  $('dbgPill').textContent = state.debug ? 'Debug ON' : 'Debug OFF';
  $('dbgPill').className = 'pill ' + (state.debug ? 'on' : 'off');

  const titles = state.tabs.map((id) => (state.tabInfo[id] || {}).title || 'tab ' + id);
  $('tabLine').textContent = cap ? 'Tab: ' + titles.join(', ') : activeTab ? 'Ready: ' + (activeTab.title || activeTab.url) : '';

  $('cConsole').textContent = counters.console;
  $('cErrors').textContent = counters.errors;
  $('cNetwork').textContent = counters.network;
  $('cFailed').textContent = counters.failed;
  $('cWs').textContent = counters.ws;
  $('cWebrtc').textContent = counters.webrtc;
  $('cErrors').classList.toggle('bad', counters.errors > 0);
  $('cFailed').classList.toggle('bad', counters.failed > 0);

  const hasData = Object.values(counters).some((n) => n > 0) || !!state.startedAt;
  $('start').disabled = cap;
  $('stop').disabled = !cap;
  $('dbgOn').disabled = state.debug;
  $('dbgOff').disabled = !state.debug;
  $('export').disabled = !hasData;
  $('clear').disabled = cap || !hasData;
  $('addTab').classList.toggle('hidden', !(cap && activeTab && !state.tabs.includes(activeTab.id)));
}

async function run(msg, okText) {
  const r = await call(msg);
  if (r && r.ok === false) show(r.error || 'Failed', true);
  else if (okText) show(typeof okText === 'function' ? okText(r) : okText);
  await refresh();
}

$('start').onclick = () => run({ type: 'start', tabId: activeTab.id },
  'Capturing. A "started debugging this browser" bar will appear — leave it open. Reproduce the issue, then Stop.');
$('stop').onclick = () => run({ type: 'stop' }, 'Stopped. Click Export logs to save the bundle.');
$('addTab').onclick = () => run({ type: 'addTab', tabId: activeTab.id }, 'This tab is now captured too.');
$('dbgOn').onclick = () => run({ type: 'debug', on: true }, (r) =>
  'Debug ON: response bodies, full WebSocket frames, 1-second WebRTC stats, verbose browser logs.' +
  (r && r.flagsApplied ? ` ${r.flagsApplied} app debug flag(s) set — reload the app page.` : ''));
$('dbgOff').onclick = () => run({ type: 'debug', on: false }, 'Debug OFF.');
$('reset').onclick = () => run({ type: 'reset' }, 'Back to default: capture stopped, debug off, app flags restored. Captured logs are kept until you clear them.');
$('clear').onclick = () => {
  if (confirm('Delete all captured logs?')) run({ type: 'clear' }, 'Logs cleared.');
};
$('export').onclick = async () => {
  await call({ type: 'flush' });
  chrome.tabs.create({ url: chrome.runtime.getURL('export/export.html') });
};
$('options').onclick = (e) => { e.preventDefault(); chrome.runtime.openOptionsPage(); };
$('webrtcInternals').onclick = (e) => {
  e.preventDefault();
  const edge = /Edg\//.test(navigator.userAgent);
  chrome.tabs.create({ url: edge ? 'edge://webrtc-internals' : 'chrome://webrtc-internals' });
};

(async () => {
  [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  await refresh();
  setInterval(refresh, 1000);
})();
