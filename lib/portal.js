// Sending call diagnoses to the Redcell Ops portal (NetLens › Calls).
// Off until a portal address and an upload key are saved in Settings. Pure functions except sendCalls(), which
// takes the fetch to use, so everything here runs under `node --test`.

export const DEFAULT_PORTAL = 'https://app.redcellops.net';
export const MAX_JSONL_BYTES = 1_000_000;   // the portal keeps at most 1 MB of events per call
const KEY = /^rcu_[a-f0-9]{48}$/;
const SECRET_KEY = /^(credential|credentials|username|password|passwd|token|access_token|authorization|secret|cookie)$/i;
const enc = new TextEncoder();

/** "https://app.redcellops.net/anything" -> "https://app.redcellops.net". Empty string when it is not an https address. */
export function portalOrigin(url) {
  try {
    const u = new URL(String(url || '').trim());
    const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1';
    if (u.protocol !== 'https:' && !(local && u.protocol === 'http:')) return '';
    if (u.username || u.password) return '';
    return u.origin;
  } catch { return ''; }
}

/** The one host permission the upload needs, for chrome.permissions.request / contains. */
export const portalPermission = (url) => { const o = portalOrigin(url); return o ? { origins: [o + '/*'] } : null; };

export const validKey = (key) => KEY.test(String(key || '').trim());

/** { url, key } when sending is set up, else null. */
export function portalConfig(saved) {
  const url = portalOrigin(saved && saved.url), key = String((saved && saved.key) || '').trim();
  return url && validKey(key) ? { url, key } : null;
}

/** Scheme and host of the captured page, never the full address. */
export function pageOrigin(url) {
  try { const u = new URL(url); return u.protocol === 'https:' || u.protocol === 'http:' ? u.origin : null; } catch { return null; }
}

// Web and WebSocket addresses lose their query and fragment; STUN/TURN addresses stay.
function scrubUrl(v) {
  if (!/^(https?|wss?):/i.test(v)) return v;
  try { const u = new URL(v); return u.origin + u.pathname; } catch { return v.split(/[?#]/)[0]; }
}

/** Removes what the portal has no use for: TURN user names and credentials, SDP text, query strings. */
export function scrub(v, key = '') {
  if (typeof v === 'string') return /url$/i.test(key) || key === 'urls' ? scrubUrl(v) : v;
  if (Array.isArray(v)) return v.map((x) => scrub(x, key));
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) {
      if (SECRET_KEY.test(k)) continue;
      if (k === 'sdp') { if (typeof x === 'string') out.sdpLines = x.split(/\r?\n/).length; continue; }
      out[k] = scrub(x, k);
    }
    return out;
  }
  return v;
}

/**
 * The event lines of one call: its own events plus the ones tied to no call (signaling sockets, devices).
 * Over the limit, quality samples are thinned first (every second one), then the end is cut.
 * @returns {{ jsonl: string, truncated: boolean }}
 */
export function callJsonl(rows, callId, maxBytes = MAX_JSONL_BYTES) {
  let lines = rows.filter((r) => r.call === callId || r.call == null).map((r) => ({ quality: r.layer === 'quality', text: JSON.stringify({ ...r, detail: scrub(r.detail || {}) }) }));
  const size = (list) => list.reduce((n, l) => n + enc.encode(l.text).length + 1, 0);
  let truncated = false;
  while (size(lines) > maxBytes && lines.filter((l) => l.quality).length > 20) {
    let i = 0;
    lines = lines.filter((l) => !l.quality || i++ % 2 === 0);
    truncated = true;
  }
  if (size(lines) > maxBytes) {
    let bytes = 0;
    const keep = [];
    for (const l of lines) { bytes += enc.encode(l.text).length + 1; if (bytes > maxBytes) break; keep.push(l); }
    lines = keep;
    truncated = true;
  }
  return { jsonl: lines.map((l) => l.text).join('\n'), truncated };
}

/**
 * One upload per diagnosed call.
 * @param {object} p
 * @param {Array}  p.diagnosis  result of diagnose()
 * @param {string} p.jsonl      result of toJsonl()
 * @param {object} p.capture    { startedAt (ms), url (page address), browser, version (extension) }
 */
export function buildPayloads({ diagnosis = [], jsonl = '', capture = {} }) {
  const rows = String(jsonl).split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const head = {
    id: String(capture.startedAt || Date.now()),
    origin: pageOrigin(capture.url),
    browser: String(capture.browser || '').slice(0, 80),
    extension: String(capture.version || '').slice(0, 20)
  };
  return diagnosis.map((d) => {
    const own = rows.filter((r) => r.call === d.call && r.t);
    const log = callJsonl(rows, d.call);
    return {
      protocol: 1,
      capture: head,
      call: {
        call: d.call ?? 'device',
        started: own.length ? own[0].t : capture.startedAt ? new Date(capture.startedAt).toISOString() : null,
        verdict: d.verdict,
        likelyCause: d.likelyCause,
        causes: d.causes,
        metrics: d.metrics
      },
      jsonl: log.jsonl,
      truncated: log.truncated
    };
  });
}

/**
 * Posts each payload to <portal>/api/netlens/calls. Never throws.
 * @returns {Promise<Array<{call, ok, status, error?, link?}>>}
 */
export async function sendCalls(payloads, config, fetchFn = fetch) {
  const out = [];
  for (const p of payloads) {
    try {
      const res = await fetchFn(config.url + '/api/netlens/calls', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + config.key },
        body: JSON.stringify(p),
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error'
      });
      const data = await res.json().catch(() => ({}));
      out.push(res.ok
        ? { call: p.call.call, ok: true, status: res.status, link: data.path ? config.url + data.path : null }
        : { call: p.call.call, ok: false, status: res.status, error: data.error || `HTTP ${res.status}` });
      if (res.status === 401 || res.status === 429) break; // the key is wrong or held back: the rest would fail the same way
    } catch (e) {
      out.push({ call: p.call.call, ok: false, status: 0, error: `Could not reach ${config.url} (${e.message})` });
      break;
    }
  }
  return out;
}
