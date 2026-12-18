import { test } from 'node:test';
import assert from 'node:assert/strict';
import { diagnose, toJsonl, diagnosisText, quality } from '../lib/diagnose.js';

const T = 1_700_000_000_000;
const ev = (dt, type, extra) => ({ ts: T + dt, type, pc: 1, ...extra });
const create = (servers = ['stun:stun.example.net:3478', 'turn:turn.example.net:3478']) =>
  ev(0, 'pc-create', { config: { iceServers: [{ urls: servers }] } });
const cand = (dt, typ) => ev(dt, 'pc-event', { event: 'icecandidate', candidate: `candidate:1 1 udp 1 10.0.0.1 5000 typ ${typ}` });
const conn = (dt, state) => ev(dt, 'pc-event', { event: 'connectionstatechange', state });
const sample = (dt, { rx = 0, lost = 0, tx = 0, jitter = 0.01, rtt = 0.05, frac = 0, dtls = 'connected', typ = 'srflx' } = {}) => ({
  ts: T + dt, pc: 1, stats: [
    { type: 'inbound-rtp', kind: 'audio', packetsReceived: rx, packetsLost: lost, jitter },
    { type: 'outbound-rtp', kind: 'audio', packetsSent: tx },
    { type: 'remote-inbound-rtp', kind: 'audio', fractionLost: frac, roundTripTime: rtt },
    { type: 'transport', dtlsState: dtls, selectedCandidatePairId: 'P' },
    { type: 'candidate-pair', id: 'P', nominated: true, state: 'succeeded', localCandidateId: 'L', remoteCandidateId: 'R' },
    { type: 'local-candidate', id: 'L', candidateType: typ, protocol: 'udp', relayProtocol: typ === 'relay' ? 'tls' : undefined }
  ]
});

test('healthy call passes', () => {
  const events = [create(), cand(10, 'host'), cand(20, 'srflx'), cand(30, 'relay'), conn(500, 'connected'), ev(30000, 'pc-call', { method: 'close' })];
  const stats = [sample(5000, { rx: 200, tx: 200 }), sample(10000, { rx: 450, tx: 450 })];
  const [d] = diagnose(events, stats, []);
  assert.equal(d.verdict, 'PASS');
  assert.equal(d.likelyCause, 'No problem found');
  assert.equal(d.metrics.setupMs, 500);
  assert.equal(d.metrics.path, 'srflx/udp');
});

test('ICE failure with only host candidates blames the firewall', () => {
  const events = [create(), cand(10, 'host'),
    ev(3000, 'pc-event', { event: 'icecandidateerror', url: 'stun:stun.example.net:3478', errorCode: 701, errorText: 'STUN host lookup received error.' }),
    ev(3100, 'pc-event', { event: 'icecandidateerror', url: 'turn:turn.example.net:3478', errorCode: 701, errorText: 'TURN timeout' }),
    ev(15000, 'pc-event', { event: 'iceconnectionstatechange', state: 'failed' }), conn(15000, 'failed')];
  const [d] = diagnose(events, [], []);
  assert.equal(d.verdict, 'FAIL');
  assert.match(d.likelyCause, /firewall likely blocks UDP/);
  const codes = d.causes.map((c) => c.code);
  assert.ok(codes.includes('stun-unreachable'));
  assert.ok(codes.includes('turn-unreachable'));
});

test('TURN 401 is reported as an auth failure', () => {
  const events = [create(['turn:turn.example.net:3478']), cand(10, 'host'),
    ev(500, 'pc-event', { event: 'icecandidateerror', url: 'turn:turn.example.net:3478', errorCode: 401, errorText: 'Unauthorized' })];
  const [d] = diagnose(events, [], []);
  assert.equal(d.verdict, 'FAIL');
  assert.equal(d.causes[0].code, 'turn-auth');
});

test('one-way audio and high loss', () => {
  const events = [create(), cand(10, 'srflx'), conn(100, 'connected')];
  const stats = [sample(5000, { rx: 0, tx: 250, frac: 0.05 }), sample(10000, { rx: 0, tx: 500, frac: 0.06 })];
  const [d] = diagnose(events, stats, []);
  assert.equal(d.verdict, 'FAIL');
  const codes = d.causes.map((c) => c.code);
  assert.ok(codes.includes('no-audio-in'));
  assert.ok(codes.includes('loss'));
  assert.equal(d.metrics.lossPct, 6);
});

test('DTLS failure and relayed path', () => {
  const events = [create(), cand(10, 'relay'), conn(100, 'connected')];
  const stats = [sample(5000, { rx: 100, tx: 100, dtls: 'failed', typ: 'relay' })];
  const [d] = diagnose(events, stats, []);
  assert.equal(d.verdict, 'FAIL');
  assert.ok(d.causes.some((c) => c.code === 'dtls-failed'));
  assert.ok(d.causes.some((c) => c.code === 'relayed' && c.level === 'INFO'));
});

test('drop with signaling socket close points at session expiry', () => {
  const events = [create(), cand(10, 'srflx'), conn(100, 'connected'), conn(60000, 'disconnected'), conn(70000, 'failed')];
  const stats = [sample(5000, { rx: 200, tx: 200 }), sample(55000, { rx: 2700, tx: 2700 })];
  const ws = [{ ts: T + 66000, dir: 'close', url: 'wss://signal.example.net/ws' }];
  const [d] = diagnose(events, stats, ws);
  assert.equal(d.verdict, 'FAIL');
  const codes = d.causes.map((c) => c.code);
  assert.ok(codes.includes('signaling-closed'));
  assert.ok(codes.includes('disconnected'));
});

test('mic permission denied with no call', () => {
  const d = diagnose([{ ts: T, type: 'gum-error', name: 'NotAllowedError', message: 'Permission denied' }], [], []);
  assert.equal(d[0].verdict, 'FAIL');
  assert.match(d[0].likelyCause, /NotAllowedError/);
});

test('jsonl is one valid object per line, sorted, SDP reduced to a line count', () => {
  const events = [conn(100, 'connected'), ev(50, 'pc-call', { method: 'setLocalDescription', args: { type: 'offer', sdp: 'v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\ns=-' } }),
    ev(60, 'pc-event', { event: 'icecandidateerror', url: 'turn:x:3478', errorCode: 701 })];
  const lines = toJsonl(events, [sample(200, { rx: 1, tx: 1 })], [{ ts: T + 10, dir: 'open', url: 'wss://s/ws' }]).split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.layer), ['signaling', 'session', 'turn', 'session', 'quality']);
  assert.deepEqual(lines[1].detail.args, { type: 'offer', sdpLines: 3 });
  for (const l of lines) assert.deepEqual(Object.keys(l), ['t', 'call', 'layer', 'event', 'detail']);
});

test('quality and text helpers', () => {
  const q = quality(sample(0, { rx: 10, tx: 9, jitter: 0.0123, rtt: 0.0456 }).stats);
  assert.deepEqual([q.jitterMs, q.rttMs, q.packetsSent, q.dtlsState], [12.3, 45.6, 9, 'connected']);
  assert.match(diagnosisText([]), /No WebRTC call/);
});
