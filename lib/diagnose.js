// WebRTC call diagnosis: turns captured events + getStats samples into a
// per-call verdict (PASS / WARN / FAIL) with the likely cause, and a standard
// one-JSON-line-per-event log. Pure functions: no browser APIs, easy to test.

export const LIMITS = {
  lossWarn: 1, lossFail: 3,          // % packets lost
  jitterWarn: 30, jitterFail: 60,    // ms
  rttWarn: 300, rttFail: 500,        // ms
  disconnectedWarnMs: 5000,          // connection 'disconnected' longer than this
  dtlsStuckMs: 10000,                // DTLS still 'connecting' after this
  noAudioAfterMs: 5000,              // connected but no packets after this
  wsCloseNearMs: 10000               // signaling socket closed this close to a call drop
};

const RANK = { PASS: 0, INFO: 0, WARN: 1, FAIL: 2 };

// ------------------------------------------------------------ event log

const LAYER = {
  'pc-create': 'session', 'pc-snapshot': 'session', 'pc-call': 'session', 'pc-call-result': 'session',
  'pc-call-error': 'session', 'gum-call': 'device', 'gum-result': 'device', 'gum-error': 'device',
  'track-event': 'device', devices: 'device', 'pc-stats': 'quality'
};

function layerOf(e) {
  if (e.type !== 'pc-event') return LAYER[e.type] || 'session';
  if (e.event === 'icecandidate' || e.event === 'icegatheringstatechange' || e.event === 'iceconnectionstatechange') return 'ice';
  if (e.event === 'icecandidateerror') return /^turns?:/i.test(e.url || '') ? 'turn' : /^stuns?:/i.test(e.url || '') ? 'stun' : 'ice';
  if (e.event === 'track') return 'media';
  return 'session';
}

function eventName(e) {
  if (e.type === 'pc-event') return e.event + (e.state ? ':' + e.state : '');
  if (e.type === 'pc-call' || e.type === 'pc-call-result' || e.type === 'pc-call-error') return `${e.method}${e.type === 'pc-call-error' ? ':failed' : e.type === 'pc-call-result' ? ':ok' : ''}`;
  if (e.type === 'track-event') return `${e.origin}-${e.media}-${e.event}`;
  return e.type;
}

const DROP = new Set(['type', 'ts', 't', 'kind', 'tabId', 'frame', 'pc', 'event', 'state', 'method', 'preCapture']);

/** One JSON object per line: {t, call, layer, event, detail}. Sorted by time. */
export function toJsonl(events = [], stats = [], ws = []) {
  const rows = [];
  for (const e of events) {
    const detail = {};
    for (const [k, v] of Object.entries(e)) if (!DROP.has(k) && v !== undefined) detail[k] = v;
    if (detail.args && detail.args.sdp) detail.args = { type: detail.args.type, sdpLines: detail.args.sdp.split(/\r?\n/).length };
    if (detail.result && detail.result.sdp) detail.result = { type: detail.result.type, sdpLines: detail.result.sdp.split(/\r?\n/).length };
    if (e.preCapture) detail.beforeStart = true;
    rows.push({ t: iso(e.ts), call: e.pc ?? null, layer: layerOf(e), event: eventName(e), detail });
  }
  for (const s of stats) {
    rows.push({ t: iso(s.ts), call: s.pc ?? null, layer: 'quality', event: 'sample', detail: quality(s.stats || []) });
  }
  for (const w of ws) {
    if (w.dir === 'open' || w.dir === 'close' || w.dir === 'error') {
      rows.push({ t: iso(w.ts), call: null, layer: 'signaling', event: `websocket-${w.dir}`, detail: { url: w.url, ...(w.data ? { error: w.data } : {}) } });
    }
  }
  rows.sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
  return rows.map((r) => JSON.stringify(r)).join('\n');
}

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);

/** Key audio numbers from one getStats sample. */
export function quality(st) {
  const inb = st.find((r) => r.type === 'inbound-rtp' && r.kind === 'audio');
  const outb = st.find((r) => r.type === 'outbound-rtp' && r.kind === 'audio');
  const rin = st.find((r) => r.type === 'remote-inbound-rtp' && (r.kind === 'audio' || !r.kind));
  const tr = st.find((r) => r.type === 'transport');
  const pair = st.find((r) => r.type === 'candidate-pair' && (tr ? r.id === tr.selectedCandidatePairId : r.nominated && r.state === 'succeeded'))
    || st.find((r) => r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded');
  const lc = pair && st.find((r) => r.id === pair.localCandidateId);
  const q = {};
  if (inb) {
    q.packetsReceived = inb.packetsReceived;
    q.packetsLost = inb.packetsLost;
    if (inb.jitter != null) q.jitterMs = round(inb.jitter * 1000);
    if (inb.concealedSamples != null) q.concealedSamples = inb.concealedSamples;
  }
  if (outb) q.packetsSent = outb.packetsSent;
  if (rin) {
    if (rin.fractionLost != null) q.remoteLossPct = round(rin.fractionLost * 100);
    if (rin.roundTripTime != null) q.rttMs = round(rin.roundTripTime * 1000);
  }
  if (pair && pair.currentRoundTripTime != null && q.rttMs == null) q.rttMs = round(pair.currentRoundTripTime * 1000);
  if (tr && tr.dtlsState) q.dtlsState = tr.dtlsState;
  if (lc) q.path = `${lc.candidateType}/${lc.protocol || ''}${lc.relayProtocol ? '/' + lc.relayProtocol : ''}`;
  return q;
}

const round = (n) => Math.round(n * 10) / 10;

// ------------------------------------------------------------ diagnosis

/**
 * @returns {Array<{call, verdict, causes:[{level, layer, code, text}], metrics}>}
 *          plus a pseudo-call `null` entry for device problems seen outside any call.
 */
export function diagnose(events = [], stats = [], ws = [], limits = LIMITS) {
  const L = { ...LIMITS, ...limits };
  const calls = new Map();
  const call = (id) => {
    if (!calls.has(id)) {
      calls.set(id, {
        id, created: null, connectedAt: null, closedAt: null, closedByApp: false, failedAt: null,
        iceState: null, connState: null, iceServers: [], cand: { host: 0, srflx: 0, relay: 0, prflx: 0 },
        candErrors: [], callErrors: [], iceRestarts: 0, disconnects: [], discStart: null, samples: []
      });
    }
    return calls.get(id);
  };
  const device = [];

  for (const e of [...events].sort((a, b) => a.ts - b.ts)) {
    if (e.type === 'gum-error') device.push(e);
    if (e.pc == null) continue;
    const c = call(e.pc);
    switch (e.type) {
      case 'pc-create':
        c.created = e.ts;
        c.iceServers = ((e.config && e.config.iceServers) || []).flatMap((s) => [].concat(s.urls || []));
        break;
      case 'pc-call':
        if (e.method === 'restartIce') c.iceRestarts++;
        if (e.method === 'close') { c.closedByApp = true; c.closedAt = c.closedAt || e.ts; }
        if ((e.method === 'createOffer') && e.args && e.args.iceRestart) c.iceRestarts++;
        break;
      case 'pc-call-error':
        c.callErrors.push(e);
        break;
      case 'pc-event':
        if (e.event === 'icecandidate' && e.candidate) {
          const m = / typ (\w+)/.exec(e.candidate);
          if (m) c.cand[m[1]] = (c.cand[m[1]] || 0) + 1;
        }
        if (e.event === 'icecandidateerror') c.candErrors.push(e);
        if (e.event === 'iceconnectionstatechange') c.iceState = e.state;
        if (e.event === 'connectionstatechange') {
          c.connState = e.state;
          if (e.state === 'connected' && !c.connectedAt) c.connectedAt = e.ts;
          if (e.state === 'disconnected') c.discStart = e.ts;
          if (e.state !== 'disconnected' && c.discStart != null) { c.disconnects.push(e.ts - c.discStart); c.discStart = null; }
          if (e.state === 'failed') c.failedAt = c.failedAt || e.ts;
          if (e.state === 'closed') c.closedAt = c.closedAt || e.ts;
        }
        break;
      default:
    }
  }
  for (const s of [...stats].sort((a, b) => a.ts - b.ts)) {
    if (s.pc == null) continue;
    call(s.pc).samples.push({ ts: s.ts, q: quality(s.stats || []), conn: s.connectionState });
  }
  const wsDrops = ws.filter((w) => w.dir === 'close' || w.dir === 'error');

  const out = [];
  for (const c of calls.values()) {
    const causes = [];
    const add = (level, layer, code, text) => causes.push({ level, layer, code, text });
    const endTs = c.closedAt || c.failedAt || (c.samples.length ? c.samples[c.samples.length - 1].ts : c.created);
    if (c.discStart != null && endTs) c.disconnects.push(endTs - c.discStart);

    // --- devices
    for (const g of device) {
      if (!c.created || Math.abs(g.ts - c.created) < 60000) {
        const why = { NotAllowedError: 'Microphone permission denied', NotFoundError: 'No microphone found',
          NotReadableError: 'Microphone in use by another app or blocked by the OS', OverconstrainedError: 'Requested microphone not available' }[g.name] || `Microphone error ${g.name || ''}`.trim();
        add('FAIL', 'device', 'mic-' + (g.name || 'error'), why);
      }
    }

    // --- SDP / session setup
    for (const err of c.callErrors) {
      if (/setRemoteDescription|setLocalDescription/.test(err.method)) add('FAIL', 'session', 'sdp-rejected', `${err.method} failed: ${err.error} (codec or SDP mismatch)`);
      else if (err.method === 'addIceCandidate') add('WARN', 'ice', 'bad-candidate', `addIceCandidate failed: ${err.error}`);
      else add('WARN', 'session', 'call-error', `${err.method} failed: ${err.error}`);
    }

    // --- STUN / TURN
    const stunServers = c.iceServers.filter((u) => /^stuns?:/i.test(u));
    const turnServers = c.iceServers.filter((u) => /^turns?:/i.test(u));
    const turnAuth = c.candErrors.filter((e) => /^turns?:/i.test(e.url || '') && (e.errorCode === 401 || e.errorCode === 403 || e.errorCode === 431));
    const turnDown = c.candErrors.filter((e) => /^turns?:/i.test(e.url || '') && !turnAuth.includes(e));
    const stunDown = c.candErrors.filter((e) => /^stuns?:/i.test(e.url || ''));
    if (turnAuth.length) add('FAIL', 'turn', 'turn-auth', `TURN rejected the credentials (${turnAuth[0].errorCode} ${turnAuth[0].errorText || ''}) on ${turnAuth[0].url}`.trim());
    if (turnServers.length && !c.cand.relay) {
      add(turnAuth.length ? 'INFO' : 'WARN', 'turn', 'turn-unreachable',
        `No relay candidate from ${turnServers.length} TURN server(s)${turnDown.length ? `: ${turnDown[0].errorCode} ${turnDown[0].errorText || ''}` : ''}`.trim());
    }
    if (stunServers.length && !c.cand.srflx) {
      add('WARN', 'stun', 'stun-unreachable', `No reply from STUN (${stunServers[0]}${stunDown.length ? `, ${stunDown[0].errorCode} ${stunDown[0].errorText || ''}` : ''}) — UDP may be blocked`.trim());
    }

    // --- ICE
    if (c.iceState === 'failed' || c.connState === 'failed') {
      const onlyHost = c.cand.host && !c.cand.srflx && !c.cand.relay;
      add('FAIL', 'ice', 'ice-failed', onlyHost
        ? 'No network path: only local addresses gathered, firewall likely blocks UDP and no TURN relay worked'
        : 'No network path: every candidate pair failed its connectivity checks');
    }
    if (c.iceRestarts) add('WARN', 'ice', 'ice-restart', `ICE restarted ${c.iceRestarts} time(s) (network change or path loss)`);

    // --- DTLS
    const dtlsStates = c.samples.map((s) => s.q.dtlsState).filter(Boolean);
    if (dtlsStates.includes('failed')) add('FAIL', 'dtls', 'dtls-failed', 'DTLS handshake failed: call encryption could not be set up (certificate/fingerprint mismatch or middlebox)');
    else {
      const firstConnecting = c.samples.find((s) => s.q.dtlsState === 'connecting');
      const everConnected = dtlsStates.includes('connected');
      if (firstConnecting && !everConnected && endTs - firstConnecting.ts > L.dtlsStuckMs) add('FAIL', 'dtls', 'dtls-stuck', `DTLS stuck connecting for ${Math.round((endTs - firstConnecting.ts) / 1000)} s`);
    }

    // --- connection drops and session end
    const longDrops = c.disconnects.filter((ms) => ms > L.disconnectedWarnMs);
    if (longDrops.length) add('WARN', 'session', 'disconnected', `Network dropped ${longDrops.length} time(s), longest ${Math.round(Math.max(...longDrops) / 1000)} s`);
    const dropTs = c.failedAt || (!c.closedByApp && c.closedAt) || null;
    const nearWs = wsDrops.find((w) => Math.abs(w.ts - (dropTs || c.closedAt || 0)) < L.wsCloseNearMs);
    if (nearWs && (dropTs || c.closedAt)) {
      add(dropTs ? 'WARN' : 'INFO', 'session', 'signaling-closed',
        `Signaling WebSocket ${nearWs.dir === 'error' ? 'errored' : 'closed'} near call end (${nearWs.url || 'unknown'}) — session expired, token timed out, or network drop`);
    }

    // --- media flow
    const last = c.samples[c.samples.length - 1];
    if (c.connectedAt && last && last.ts - c.connectedAt > L.noAudioAfterMs) {
      if (!last.q.packetsReceived) add('FAIL', 'media', 'no-audio-in', 'Connected but no audio received (one-way audio: far end not sending, or inbound blocked)');
      if (last.q.packetsSent === 0) add('FAIL', 'media', 'no-audio-out', 'Connected but no audio sent (mic muted, no track, or outbound blocked)');
    }

    // --- quality
    const worst = { lossPct: 0, jitterMs: 0, rttMs: 0 };
    let prev = null;
    for (const s of c.samples) {
      const q = s.q;
      if (q.remoteLossPct != null) worst.lossPct = Math.max(worst.lossPct, q.remoteLossPct);
      if (prev && q.packetsReceived != null && prev.packetsReceived != null) {
        const got = q.packetsReceived - prev.packetsReceived;
        const lost = (q.packetsLost || 0) - (prev.packetsLost || 0);
        if (got + lost > 0 && lost > 0) worst.lossPct = Math.max(worst.lossPct, round((lost / (got + lost)) * 100));
      }
      if (q.jitterMs != null) worst.jitterMs = Math.max(worst.jitterMs, q.jitterMs);
      if (q.rttMs != null) worst.rttMs = Math.max(worst.rttMs, q.rttMs);
      prev = q;
    }
    const grade = (v, w, f, label, unit, code) => {
      if (v > f) add('FAIL', 'quality', code, `${label} ${v}${unit} (limit ${f}${unit})`);
      else if (v > w) add('WARN', 'quality', code, `${label} ${v}${unit} (warn above ${w}${unit})`);
    };
    grade(worst.lossPct, L.lossWarn, L.lossFail, 'Packet loss up to', '%', 'loss');
    grade(worst.jitterMs, L.jitterWarn, L.jitterFail, 'Jitter up to', ' ms', 'jitter');
    grade(worst.rttMs, L.rttWarn, L.rttFail, 'Round trip up to', ' ms', 'rtt');

    const path = [...c.samples].reverse().find((s) => s.q.path);
    if (path && /^relay/.test(path.q.path)) add('INFO', 'turn', 'relayed', `Media relayed through TURN (${path.q.path}) — works, adds latency`);

    const verdict = causes.reduce((v, x) => (RANK[x.level] > RANK[v] ? x.level : v), 'PASS');
    causes.sort((a, b) => RANK[b.level] - RANK[a.level]);
    out.push({
      call: c.id,
      verdict: verdict === 'INFO' ? 'PASS' : verdict,
      likelyCause: causes.find((x) => x.level !== 'INFO')?.text || 'No problem found',
      causes,
      metrics: {
        connected: !!c.connectedAt,
        setupMs: c.connectedAt && c.created ? c.connectedAt - c.created : null,
        durationS: c.connectedAt && endTs ? Math.round((endTs - c.connectedAt) / 1000) : null,
        candidates: c.cand, iceRestarts: c.iceRestarts, path: path ? path.q.path : null, ...worst
      }
    });
  }
  if (!out.length && device.length) {
    const g = device[0];
    out.push({ call: null, verdict: 'FAIL', likelyCause: `Microphone error ${g.name}: ${g.message || ''}`.trim(),
      causes: [{ level: 'FAIL', layer: 'device', code: 'mic-' + g.name, text: `Microphone error ${g.name}` }], metrics: {} });
  }
  return out;
}

export function diagnosisText(list) {
  if (!list.length) return 'No WebRTC call seen.';
  return list.map((d) => [
    `Call ${d.call ?? '-'}: ${d.verdict} — ${d.likelyCause}`,
    d.metrics.path ? `  path ${d.metrics.path}, setup ${d.metrics.setupMs ?? '-'} ms, ${d.metrics.durationS ?? '-'} s connected` : '',
    d.metrics.candidates ? `  ICE candidates host=${d.metrics.candidates.host} srflx=${d.metrics.candidates.srflx} relay=${d.metrics.candidates.relay}, restarts=${d.metrics.iceRestarts}` : '',
    d.metrics.lossPct != null ? `  worst loss ${d.metrics.lossPct}%  jitter ${d.metrics.jitterMs} ms  rtt ${d.metrics.rttMs} ms` : '',
    ...d.causes.map((x) => `  [${x.level}] ${x.layer}: ${x.text}`)
  ].filter(Boolean).join('\n')).join('\n\n');
}
