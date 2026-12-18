// Runs in the page's own JavaScript world at document_start, in every frame.
// Wraps RTCPeerConnection and getUserMedia so the WebRTC softphone activity of
// Genesys Cloud, Finesse/Webex and similar apps can be recorded. Nothing leaves
// the page unless a capture is running on this tab.
(() => {
  if (window.__browserCaptureHooked) return;
  try { Object.defineProperty(window, '__browserCaptureHooked', { value: true }); } catch { return; }

  const EVT = '__bc_evt';
  const CFG = '__bc_cfg';
  const MAX_BACKLOG = 300;

  let capturing = false;
  let debug = false;
  let statsIntervalMs = 5000;
  let statsTimer = null;
  const backlog = [];

  const pcs = new Map();       // id -> RTCPeerConnection (open ones)
  const pcIds = new WeakMap(); // RTCPeerConnection -> id
  let nextId = 1;
  const frame = window === window.top ? 'top' : 'iframe';

  function post(msg) {
    try { window.dispatchEvent(new CustomEvent(EVT, { detail: JSON.stringify(msg) })); } catch { /* cyclic etc. */ }
  }

  function emit(type, data) {
    const msg = { type, t: Date.now(), frame, ...data };
    if (capturing) post(msg);
    else {
      backlog.push(msg);
      if (backlog.length > MAX_BACKLOG) backlog.shift();
    }
  }

  // ---------------------------------------------------------------- config
  window.addEventListener(CFG, (e) => {
    let cfg;
    try { cfg = JSON.parse(e.detail); } catch { return; }
    const wasCapturing = capturing;
    capturing = !!cfg.capturing;
    debug = !!cfg.debug;
    statsIntervalMs = cfg.statsIntervalMs || 5000;
    if (capturing && !wasCapturing) {
      // Ship what happened before Start was pressed (e.g. the call was already up).
      backlog.splice(0).forEach((m) => post({ ...m, preCapture: true }));
      snapshot();
    }
    restartStats();
  });

  function snapshot() {
    for (const [id, pc] of pcs) {
      emit('pc-snapshot', {
        pc: id,
        signalingState: pc.signalingState,
        iceConnectionState: pc.iceConnectionState,
        connectionState: pc.connectionState,
        iceGatheringState: pc.iceGatheringState,
        localDescription: desc(pc.localDescription),
        remoteDescription: desc(pc.remoteDescription)
      });
    }
  }

  // --------------------------------------------------------------- helpers
  const desc = (d) => (d ? { type: d.type, sdp: d.sdp } : null);

  function safe(fn) { try { return fn(); } catch { return undefined; } }

  function sanitizeConfig(cfg) {
    if (!cfg) return cfg;
    const c = { ...cfg };
    if (Array.isArray(c.iceServers)) {
      c.iceServers = c.iceServers.map((s) => ({
        urls: s.urls, username: s.username ? '[set]' : undefined, credential: s.credential ? '[REDACTED]' : undefined
      }));
    }
    delete c.certificates;
    return c;
  }

  function describeArgs(method, args) {
    const a = args[0];
    switch (method) {
      case 'setLocalDescription':
      case 'setRemoteDescription':
        return a ? { type: a.type, sdp: a.sdp } : null;
      case 'addIceCandidate':
        return a ? { candidate: a.candidate, sdpMid: a.sdpMid, sdpMLineIndex: a.sdpMLineIndex } : null;
      case 'addTrack':
        return a ? { kind: a.kind, id: a.id, label: a.label } : null;
      case 'createOffer':
      case 'createAnswer':
      case 'setConfiguration':
        return a && typeof a === 'object' && typeof a !== 'function' ? sanitizeConfig(a) : null;
      default:
        return null;
    }
  }

  // -------------------------------------------------- RTCPeerConnection hook
  function track(pc, config) {
    const id = nextId++;
    pcIds.set(pc, id);
    pcs.set(id, pc);
    emit('pc-create', { pc: id, config: sanitizeConfig(config), url: location.href });

    const stateEvents = {
      signalingstatechange: 'signalingState',
      iceconnectionstatechange: 'iceConnectionState',
      connectionstatechange: 'connectionState',
      icegatheringstatechange: 'iceGatheringState'
    };
    for (const [ev, prop] of Object.entries(stateEvents)) {
      pc.addEventListener(ev, () => {
        emit('pc-event', { pc: id, event: ev, state: pc[prop] });
        if (pc.connectionState === 'closed' || pc.signalingState === 'closed') pcs.delete(id);
      });
    }
    pc.addEventListener('negotiationneeded', () => emit('pc-event', { pc: id, event: 'negotiationneeded' }));
    pc.addEventListener('icecandidate', (e) =>
      emit('pc-event', { pc: id, event: 'icecandidate', candidate: e.candidate ? e.candidate.candidate : '(end of candidates)' }));
    pc.addEventListener('icecandidateerror', (e) =>
      emit('pc-event', { pc: id, event: 'icecandidateerror', errorCode: e.errorCode, errorText: e.errorText, url: e.url, address: e.address, port: e.port }));
    pc.addEventListener('track', (e) => {
      emit('pc-event', { pc: id, event: 'track', media: e.track.kind, trackId: e.track.id, streams: e.streams.map((s) => s.id) });
      hookTrack(e.track, 'remote', id);
    });
    pc.addEventListener('datachannel', (e) => emit('pc-event', { pc: id, event: 'datachannel', label: e.channel.label }));
  }

  const OrigPC = window.RTCPeerConnection;
  if (typeof OrigPC === 'function') {
    const methods = ['createOffer', 'createAnswer', 'setLocalDescription', 'setRemoteDescription',
      'addIceCandidate', 'addTrack', 'removeTrack', 'restartIce', 'setConfiguration', 'close'];
    const proto = OrigPC.prototype;
    for (const name of methods) {
      const orig = proto[name];
      if (typeof orig !== 'function') continue;
      const wrapped = {
        [name](...args) {
          const id = pcIds.get(this);
          if (id) emit('pc-call', { pc: id, method: name, args: safe(() => describeArgs(name, args)) });
          let result;
          try {
            result = orig.apply(this, args);
          } catch (err) {
            if (id) emit('pc-call-error', { pc: id, method: name, error: String(err && err.message || err) });
            throw err;
          }
          if (id && result && typeof result.then === 'function') {
            result.then(
              (v) => emit('pc-call-result', { pc: id, method: name, result: v && v.sdp ? desc(v) : undefined }),
              (err) => emit('pc-call-error', { pc: id, method: name, error: String(err && err.message || err) })
            );
          }
          if (name === 'close' && id) pcs.delete(id);
          return result;
        }
      }[name];
      try { Object.defineProperty(proto, name, { value: wrapped, writable: true, configurable: true }); } catch { /* frozen */ }
    }

    const Hooked = new Proxy(OrigPC, {
      construct(target, args, newTarget) {
        const pc = Reflect.construct(target, args, newTarget);
        try { track(pc, args[0]); } catch { /* never break the app */ }
        return pc;
      }
    });
    window.RTCPeerConnection = Hooked;
    if (window.webkitRTCPeerConnection) window.webkitRTCPeerConnection = Hooked;
  }

  // ----------------------------------------------- microphone / devices hook
  function hookTrack(t, origin, pcId) {
    const info = { origin, pc: pcId, media: t.kind, trackId: t.id, label: t.label };
    t.addEventListener('ended', () => emit('track-event', { ...info, event: 'ended' }));
    t.addEventListener('mute', () => emit('track-event', { ...info, event: 'mute' }));
    t.addEventListener('unmute', () => emit('track-event', { ...info, event: 'unmute' }));
  }

  const MD = window.MediaDevices && window.MediaDevices.prototype;
  if (MD && typeof MD.getUserMedia === 'function') {
    const origGum = MD.getUserMedia;
    MD.getUserMedia = function getUserMedia(constraints) {
      emit('gum-call', { constraints });
      return origGum.call(this, constraints).then(
        (stream) => {
          emit('gum-result', {
            tracks: stream.getTracks().map((t) => ({
              kind: t.kind, label: t.label, id: t.id, enabled: t.enabled, muted: t.muted,
              readyState: t.readyState, settings: safe(() => t.getSettings())
            }))
          });
          stream.getTracks().forEach((t) => hookTrack(t, 'local'));
          return stream;
        },
        (err) => {
          emit('gum-error', { name: err && err.name, message: err && err.message, constraints });
          throw err;
        }
      );
    };
  }

  if (navigator.mediaDevices && navigator.mediaDevices.addEventListener && window === window.top) {
    const listDevices = (why) =>
      navigator.mediaDevices.enumerateDevices()
        .then((list) => emit('devices', { why, devices: list.map((d) => ({ kind: d.kind, label: d.label, id: d.deviceId.slice(0, 8), group: d.groupId.slice(0, 8) })) }))
        .catch(() => {});
    navigator.mediaDevices.addEventListener('devicechange', () => listDevices('devicechange'));
    window.addEventListener(CFG, () => { if (capturing) listDevices('capture-start'); });
  }

  // ----------------------------------------------------------- getStats loop
  const KEEP = new Set(['inbound-rtp', 'outbound-rtp', 'remote-inbound-rtp', 'remote-outbound-rtp',
    'transport', 'codec', 'media-source', 'media-playout']);

  function restartStats() {
    clearInterval(statsTimer);
    statsTimer = null;
    if (capturing) statsTimer = setInterval(pollStats, statsIntervalMs);
  }

  async function pollStats() {
    for (const [id, pc] of pcs) {
      if (pc.connectionState === 'closed' || pc.signalingState === 'closed') { pcs.delete(id); continue; }
      let report;
      try { report = await pc.getStats(); } catch { continue; }
      const all = [];
      report.forEach((s) => all.push(s));
      let out;
      if (debug) {
        out = all;
      } else {
        const pair = all.find((s) => s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded');
        out = all.filter((s) => KEEP.has(s.type));
        if (pair) {
          out.push(pair);
          for (const s of all) if (s.id === pair.localCandidateId || s.id === pair.remoteCandidateId) out.push(s);
        }
        // While ICE has no working path, keep every pair and candidate so failed
        // STUN/TURN checks can be diagnosed (requestsSent vs responsesReceived).
        if (!pair || !/^(connected|completed)$/.test(pc.iceConnectionState)) {
          for (const s of all) {
            if ((s.type === 'candidate-pair' && s !== pair) || ((s.type === 'local-candidate' || s.type === 'remote-candidate') && !out.includes(s))) out.push(s);
          }
        }
      }
      emit('pc-stats', { pc: id, connectionState: pc.connectionState, stats: out.map((s) => ({ ...s })) });
    }
  }
})();
