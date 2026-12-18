import * as DB from '../lib/db.js';
import { toHar } from '../lib/har.js';
import { makeZip } from '../lib/zip.js';
import { diagnose, diagnosisText, toJsonl } from '../lib/diagnose.js';
import { portalConfig, portalPermission, buildPayloads, sendCalls } from '../lib/portal.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const iso = (ms) => (ms ? new Date(ms).toISOString() : '');
const fmtBytes = (n) => (n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : n > 1024 ? (n / 1024).toFixed(1) + ' KB' : n + ' B');

async function browserInfo() {
  const ua = navigator.userAgent;
  const edge = /Edg\//.test(ua);
  const name = edge ? 'Microsoft Edge' : 'Google Chrome';
  try {
    // The user-agent string is frozen to x.0.0.0; ask for the real build number.
    const { fullVersionList } = await navigator.userAgentData.getHighEntropyValues(['fullVersionList']);
    const hit = fullVersionList.find((b) => (edge ? /Edge/ : /Chrom/).test(b.brand));
    if (hit) return { name, version: hit.version };
  } catch { /* older browser */ }
  const m = ua.match(edge ? /Edg\/([\d.]+)/ : /Chrome\/([\d.]+)/);
  return { name, version: m ? m[1] : '' };
}

// -------------------------------------------------------------- formatters

function consoleText(rows) {
  return rows
    .sort((a, b) => (a.time || a.ts) - (b.time || b.ts))
    .map((r) => {
      const where = r.url ? `  (${r.url}${r.line ? ':' + r.line : ''})` : '';
      return `${iso(r.time || r.ts)} [${(r.level || 'log').toUpperCase().padEnd(7)}] [${r.source}]${r.session ? ' [iframe/worker]' : ''} ${r.text}${where}`;
    })
    .join('\n');
}

function wsText(rows) {
  return rows
    .map((r) => {
      const arrow = { send: '>>', receive: '<<', open: 'OPEN', close: 'CLOSE', error: 'ERROR' }[r.dir] || r.dir;
      return `${iso(r.ts)} ${arrow.padEnd(5)} ${r.url || ''}${r.data ? '\n    ' + r.data : ''}`;
    })
    .join('\n');
}

function webrtcText(rows) {
  return rows
    .map((r) => {
      const pre = `${iso(r.ts)} ${r.preCapture ? '(before start) ' : ''}[pc ${r.pc ?? '-'}] ${r.type}`;
      switch (r.type) {
        case 'pc-create': return `${pre} url=${r.url} config=${JSON.stringify(r.config)}`;
        case 'pc-event': {
          const { type, ts, t, tabId, frameUrl, frame, pc, kind, preCapture, ...rest } = r;
          return `${pre} ${JSON.stringify(rest)}`;
        }
        case 'pc-call': return `${pre} ${r.method}${r.args && r.args.sdp ? ' (' + r.args.type + ')\n' + indent(r.args.sdp) : r.args ? ' ' + JSON.stringify(r.args) : ''}`;
        case 'pc-call-result': return `${pre} ${r.method} OK${r.result && r.result.sdp ? ' (' + r.result.type + ')\n' + indent(r.result.sdp) : ''}`;
        case 'pc-call-error': return `${pre} ${r.method} FAILED: ${r.error}`;
        case 'pc-snapshot': return `${pre} signaling=${r.signalingState} ice=${r.iceConnectionState} conn=${r.connectionState}`;
        case 'gum-call': return `${pre} getUserMedia ${JSON.stringify(r.constraints)}`;
        case 'gum-result': return `${pre} getUserMedia OK ${r.tracks.map((t) => `${t.kind}:"${t.label}"`).join(', ')}`;
        case 'gum-error': return `${pre} getUserMedia FAILED ${r.name}: ${r.message}`;
        case 'track-event': return `${pre} ${r.origin} ${r.media} track "${r.label || r.trackId}" ${r.event}`;
        case 'devices': return `${pre} (${r.why})\n${r.devices.map((d) => `    ${d.kind}: ${d.label || '(no label)'}`).join('\n')}`;
        default: return `${pre} ${JSON.stringify(r)}`;
      }
    })
    .join('\n');
}
const indent = (s) => s.trim().split(/\r?\n/).map((l) => '    ' + l).join('\n');

// --------------------------------------------------------- WebRTC summary

function summarizeWebrtc(events, stats) {
  const pcs = new Map();
  const get = (id) => {
    if (!pcs.has(id)) pcs.set(id, { id, states: [], candidates: { host: 0, srflx: 0, relay: 0, prflx: 0 }, errors: [], last: null });
    return pcs.get(id);
  };
  for (const e of events) {
    if (e.pc == null) continue;
    const p = get(e.pc);
    if (e.type === 'pc-create') p.created = e.ts;
    if (e.type === 'pc-event' && /connectionstatechange/.test(e.event)) p.states.push(`${e.event === 'connectionstatechange' ? 'conn' : 'ice'}:${e.state}`);
    if (e.type === 'pc-event' && e.event === 'icecandidate' && e.candidate) {
      const m = / typ (\w+)/.exec(e.candidate);
      if (m) p.candidates[m[1]] = (p.candidates[m[1]] || 0) + 1;
    }
    if (e.type === 'pc-event' && e.event === 'icecandidateerror') p.errors.push(`ICE ${e.errorCode} ${e.errorText} ${e.url || ''}`);
    if (e.type === 'pc-call-error') p.errors.push(`${e.method}: ${e.error}`);
  }
  const worst = new Map();
  for (const s of stats) {
    const p = get(s.pc);
    p.last = s;
    for (const r of s.stats || []) {
      if (r.type === 'remote-inbound-rtp' && r.fractionLost != null) {
        const w = worst.get(s.pc) || { loss: 0, rtt: 0, jitter: 0 };
        w.loss = Math.max(w.loss, r.fractionLost * 100);
        w.rtt = Math.max(w.rtt, (r.roundTripTime || 0) * 1000);
        worst.set(s.pc, w);
      }
      if (r.type === 'inbound-rtp' && r.kind === 'audio') {
        const w = worst.get(s.pc) || { loss: 0, rtt: 0, jitter: 0 };
        w.jitter = Math.max(w.jitter, (r.jitter || 0) * 1000);
        worst.set(s.pc, w);
      }
    }
  }
  return [...pcs.values()].map((p) => {
    const st = (p.last && p.last.stats) || [];
    const pair = st.find((r) => r.type === 'candidate-pair' && r.nominated);
    const lc = pair && st.find((r) => r.id === pair.localCandidateId);
    const rc = pair && st.find((r) => r.id === pair.remoteCandidateId);
    const inb = st.find((r) => r.type === 'inbound-rtp' && r.kind === 'audio');
    const outb = st.find((r) => r.type === 'outbound-rtp' && r.kind === 'audio');
    const codec = st.find((r) => r.id === (inb || outb || {}).codecId);
    return {
      ...p,
      worst: worst.get(p.id),
      path: lc && rc ? `${lc.candidateType}/${lc.protocol} ${lc.address || lc.ip || ''}  →  ${rc.candidateType} ${rc.address || rc.ip || ''}:${rc.port}` : '',
      codec: codec ? codec.mimeType : '',
      packetsLost: inb ? inb.packetsLost : undefined,
      packetsReceived: inb ? inb.packetsReceived : undefined
    };
  });
}

function webrtcSummaryText(sum) {
  if (!sum.length) return 'No RTCPeerConnection seen in the captured tab(s).';
  return sum.map((p) => [
    `PeerConnection ${p.id}`,
    `  state changes : ${p.states.join(' → ') || '-'}`,
    `  ICE gathered  : host=${p.candidates.host} srflx=${p.candidates.srflx} relay=${p.candidates.relay}`,
    `  media path    : ${p.path || '-'}`,
    `  audio codec   : ${p.codec || '-'}`,
    `  audio in      : received=${p.packetsReceived ?? '-'} lost=${p.packetsLost ?? '-'}`,
    p.worst ? `  worst seen    : loss=${p.worst.loss.toFixed(1)}%  rtt=${p.worst.rtt.toFixed(0)} ms  jitter=${p.worst.jitter.toFixed(0)} ms` : '',
    p.errors.length ? `  errors        : \n    ${p.errors.join('\n    ')}` : ''
  ].filter(Boolean).join('\n')).join('\n\n');
}

// ------------------------------------------------------------------ main

async function main() {
  await chrome.runtime.sendMessage({ type: 'flush' }).catch(() => {});
  const { state, settings, version } = await chrome.runtime.sendMessage({ type: 'status' });
  const [meta, consoleRows, network, ws, webrtc, stats] = await Promise.all(
    ['meta', 'console', 'network', 'ws', 'webrtc', 'webrtc-stats'].map((k) => DB.getByKind(k))
  );
  const browser = await browserInfo();
  const start = meta.find((m) => m.event === 'capture-start') || {};
  const host = (() => { try { return new URL(start.url).hostname; } catch { return 'capture'; } })();

  const errors = consoleRows.filter((r) => r.level === 'error' || r.level === 'assert');
  const warnings = consoleRows.filter((r) => r.level === 'warn' || r.level === 'warning');
  const failed = network.filter((n) => n.error || (n.response && n.response.status >= 400));
  const sum = summarizeWebrtc(webrtc, stats);
  const diag = diagnose(webrtc, stats, ws);
  const verdictOf = new Map(diag.map((d) => [d.call, d]));
  const end = state.stoppedAt || Date.now();

  const summary = [
    'BROWSER CAPTURE — SUMMARY',
    '=========================',
    `Captured       : ${iso(state.startedAt)}  →  ${state.capturing ? '(still running)' : iso(end)}`,
    `Duration       : ${state.startedAt ? Math.round((end - state.startedAt) / 1000) + ' s' : '-'}`,
    `Time zone      : ${start.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone} (all timestamps below are UTC)`,
    `Browser        : ${browser.name} ${browser.version}`,
    `User agent     : ${start.userAgent || navigator.userAgent}`,
    `Extension      : Browser Capture v${version}`,
    `Debug mode     : ${state.debug ? 'ON' : 'OFF'}`,
    `Redaction      : ${settings.redact ? 'ON (tokens, cookies, passwords removed)' : 'OFF — bundle may contain secrets!'}`,
    '',
    'Tabs captured:',
    ...meta.filter((m) => m.event === 'capture-start' || m.event === 'tab-added').map((m) => `  - ${m.title || ''}  ${m.url}`),
    '',
    `Console entries: ${consoleRows.length}   errors: ${errors.length}   warnings: ${warnings.length}`,
    `Network        : ${network.length} requests, ${failed.length} failed/4xx/5xx`,
    `WebSocket      : ${ws.filter((w) => w.dir === 'send' || w.dir === 'receive').length} frames, ${ws.filter((w) => w.dir === 'open').length} sockets`,
    `WebRTC         : ${webrtc.length} events, ${stats.length} stats samples`,
    '',
    'Session events:',
    ...meta.map((m) => `  ${iso(m.ts)} ${m.event}${m.reason ? ' (' + m.reason + ')' : ''}${m.type ? ' ' + m.type : ''}${m.event === 'target-attached' ? ' ' + m.url : ''}`),
    '',
    'WEBRTC DIAGNOSIS',
    '----------------',
    diagnosisText(diag),
    '',
    'WEBRTC',
    '------',
    webrtcSummaryText(sum),
    '',
    'FAILED REQUESTS',
    '---------------',
    ...failed.slice(0, 200).map((n) => `  ${iso(n.wallStart)} ${n.response ? n.response.status : 'ERR'} ${n.request.method} ${n.request.url}${n.error ? '  — ' + n.error : ''}`)
  ].join('\n');

  const jsonl = toJsonl(webrtc, stats, ws);
  const files = [
    { name: 'summary.txt', data: summary },
    { name: 'console.log', data: consoleText(consoleRows) },
    { name: 'network.har', data: JSON.stringify(toHar(network, ws, { version, browser: browser.name, browserVersion: browser.version }), null, 1) },
    { name: 'websocket.log', data: wsText(ws) },
    { name: 'webrtc-events.log', data: webrtcText(webrtc) },
    { name: 'webrtc-diagnosis.json', data: JSON.stringify(diag, null, 1) },
    { name: 'webrtc-events.jsonl', data: jsonl },
    { name: 'webrtc-stats.json', data: JSON.stringify(stats.map(({ kind, ...s }) => s)) },
    { name: 'raw-events.json', data: JSON.stringify({ meta, webrtc }) }
  ];
  const desc = {
    'summary.txt': 'Overview, environment, WebRTC call summary, failed requests',
    'console.log': 'Console output + uncaught exceptions + browser messages (all frames)',
    'network.har': 'All HTTP requests incl. WebSocket frames — open in DevTools ▸ Network ▸ Import HAR',
    'websocket.log': 'WebSocket frames as readable text (notifications, CTI events)',
    'webrtc-events.log': 'PeerConnection timeline: SDP, ICE, state changes, mic/device events',
    'webrtc-diagnosis.json': 'Per-call verdict (PASS / WARN / FAIL), likely cause, all findings',
    'webrtc-events.jsonl': 'Standard log, one JSON line per event: time, call, layer (ice/stun/turn/dtls/session/media/quality/signaling), event, detail',
    'webrtc-stats.json': 'Periodic getStats() samples (loss, jitter, RTT, bitrate)',
    'raw-events.json': 'Raw session + WebRTC events for tooling'
  };

  // ---- render
  $('sub').textContent = `${start.title || host} · ${iso(state.startedAt)} · ${browser.name} ${browser.version}`;
  const card = (n, label, bad) => `<div class="card${bad && n ? ' bad' : ''}"><b>${n}</b><span>${label}</span></div>`;
  $('cards').innerHTML = [
    card(consoleRows.length, 'console entries'), card(errors.length, 'errors', true),
    card(network.length, 'requests'), card(failed.length, 'failed requests', true),
    card(ws.filter((w) => w.dir === 'send' || w.dir === 'receive').length, 'WebSocket frames'),
    card(sum.length, 'peer connections'), card(stats.length, 'stats samples')
  ].join('');
  $('files').innerHTML = files.map((f) =>
    `<tr><td><code>${f.name}</code></td><td class="muted">${fmtBytes(new Blob([f.data]).size)}</td><td>${desc[f.name]}</td></tr>`).join('');

  $('errCount').textContent = `(${errors.length})`;
  $('errors').innerHTML = errors.slice(-200).reverse().map((r) =>
    `<div><span class="t">${iso(r.time || r.ts).slice(11, 23)}</span> ${esc(r.text).slice(0, 400)}</div>`).join('') || '<div class="muted">None 🎉</div>';
  $('failCount').textContent = `(${failed.length})`;
  $('failed').innerHTML = failed.slice(-200).reverse().map((n) =>
    `<div><span class="bad">${n.response ? n.response.status : 'ERR'}</span> ${esc(n.request.method)} ${esc(n.request.url).slice(0, 300)}${n.error ? ' <span class="t">— ' + esc(n.error) + '</span>' : ''}</div>`).join('') || '<div class="muted">None 🎉</div>';

  $('webrtc').innerHTML = sum.length ? `<table><thead><tr><th>PC</th><th>Verdict</th><th>State changes</th><th>ICE gathered</th><th>Media path</th><th>Codec</th><th>Worst loss / RTT / jitter</th></tr></thead><tbody>${
    sum.map((p) => {
      const lastState = p.states.filter((s) => s.startsWith('conn:')).pop() || '';
      const cls = /failed|disconnected/.test(p.states.join()) ? 'bad' : /connected/.test(lastState) ? 'ok' : 'warn';
      const w = p.worst;
      const d = verdictOf.get(p.id);
      const vcls = d ? { PASS: 'ok', WARN: 'warn', FAIL: 'bad' }[d.verdict] : '';
      return `<tr><td>${p.id}</td><td class="${vcls}" title="${esc(d ? d.causes.map((x) => x.text).join('\n') : '')}"><b>${d ? d.verdict : '-'}</b><br>${esc(d ? d.likelyCause : '')}</td><td class="${cls}">${esc(p.states.join(' → ') || '-')}</td>
        <td>host ${p.candidates.host} · srflx ${p.candidates.srflx} · relay ${p.candidates.relay}</td>
        <td><code>${esc(p.path || '-')}</code></td><td>${esc(p.codec || '-')}</td>
        <td>${w ? `${w.loss.toFixed(1)}% / ${w.rtt.toFixed(0)} ms / ${w.jitter.toFixed(0)} ms` : '-'}</td></tr>`;
    }).join('')}</tbody></table>` : '<p class="muted">No WebRTC peer connections were seen in the captured tab(s).</p>';

  const stamp = new Date(state.startedAt || Date.now()).toISOString().replace(/[:T]/g, '-').slice(0, 19);
  const btn = $('download');
  btn.disabled = false;
  btn.onclick = async () => {
    btn.disabled = true;
    btn.textContent = 'Building…';
    const blob = await makeZip(files);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `browser-capture_${host}_${stamp}.zip`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    btn.textContent = '⬇ Download ZIP';
    btn.disabled = false;
  };

  // ---- Send to Redcell Ops: only shown when a portal address and an upload key are saved in Settings.
  const { portal } = await chrome.storage.local.get('portal');
  const config = portalConfig(portal);
  const send = $('send');
  if (config && diag.length) {
    send.hidden = false;
    send.disabled = false;
    send.onclick = async () => {
      const box = $('sendResult');
      const say = (html) => { box.hidden = false; box.innerHTML = html; };
      // Access to the portal's address only; asked here (a click) if Settings did not already get it.
      const perm = portalPermission(config.url);
      const allowed = (await chrome.permissions.contains(perm)) || (await chrome.permissions.request(perm).catch(() => false));
      if (!allowed) return say('<div class="bad">Access to ' + esc(config.url) + ' was not granted. Nothing was sent.</div>');
      send.disabled = true;
      send.textContent = 'Sending…';
      const payloads = buildPayloads({ diagnosis: diag, jsonl, capture: { startedAt: state.startedAt, url: start.url, browser: `${browser.name} ${browser.version}`, version } });
      const results = await sendCalls(payloads, config);
      say(results.map((r) => r.ok
        ? `<div><span class="ok">Sent</span> call ${esc(r.call)}${r.link ? ` — <a href="${esc(r.link)}" target="_blank" rel="noopener">open in Redcell Ops</a>` : ''}</div>`
        : `<div><span class="bad">Not sent</span> call ${esc(r.call)}: ${esc(r.error)}</div>`).join('')
        + (results.length < payloads.length ? `<div class="muted">${payloads.length - results.length} more call(s) not tried.</div>` : ''));
      send.textContent = results.every((r) => r.ok) && results.length === payloads.length ? 'Sent ✓ (send again)' : 'Send to Redcell Ops';
      send.disabled = false;
    };
  }
}

main().catch((e) => { $('sub').textContent = 'Export failed: ' + e.message; console.error(e); });
