// Isolated-world relay between inject-main.js (page world) and the service worker.
(() => {
  let alive = true;

  const toPage = (cfg) => window.dispatchEvent(new CustomEvent('__bc_cfg', { detail: JSON.stringify(cfg) }));

  const toWorker = (msg) => {
    if (!alive) return;
    try {
      chrome.runtime.sendMessage(msg).catch(() => {});
    } catch {
      alive = false; // extension was reloaded; this page keeps the old script
    }
  };

  window.addEventListener('__bc_evt', (e) => {
    if (typeof e.detail !== 'string') return;
    let msg;
    try { msg = JSON.parse(e.detail); } catch { return; }
    toWorker({ type: 'webrtc', msg });
  });

  chrome.runtime.onMessage.addListener((m) => {
    if (m && m.type === 'bc-config') toPage(m.cfg);
  });

  try {
    chrome.runtime.sendMessage({ type: 'hello' }).then((r) => r && r.cfg && toPage(r.cfg)).catch(() => {});
  } catch { alive = false; }
})();
