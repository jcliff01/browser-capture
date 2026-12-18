import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { diagnose, toJsonl } from '../lib/diagnose.js';
import { DEFAULT_PORTAL, MAX_JSONL_BYTES, portalOrigin, portalPermission, portalConfig, validKey, pageOrigin, scrub, callJsonl, buildPayloads, sendCalls } from '../lib/portal.js';

const T = 1_700_000_000_000;
const KEY = 'rcu_' + 'ab'.repeat(24);
const ev = (dt, type, extra, pc = 1) => ({ ts: T + dt, type, pc, ...extra });
const sample = (dt, pc = 1, { rx = 100, lost = 0, jitter = 0.01, rtt = 0.05 } = {}) => ({
  ts: T + dt, pc, stats: [
    { type: 'inbound-rtp', kind: 'audio', packetsReceived: rx, packetsLost: lost, jitter },
    { type: 'outbound-rtp', kind: 'audio', packetsSent: rx },
    { type: 'remote-inbound-rtp', kind: 'audio', fractionLost: 0, roundTripTime: rtt },
    { type: 'transport', dtlsState: 'connected', selectedCandidatePairId: 'P' },
    { type: 'candidate-pair', id: 'P', nominated: true, state: 'succeeded', localCandidateId: 'L' },
    { type: 'local-candidate', id: 'L', candidateType: 'srflx', protocol: 'udp' }
  ]
});
function capture() {
  const events = [
    ev(0, 'pc-create', { url: 'https://apps.example.com/agent/desk?token=abc', config: { iceServers: [{ urls: ['stun:stun.example.net:3478', 'turn:turn.example.net:3478'], username: 'turnuser', credential: 'turnpass' }] } }),
    ev(5, 'pc-call', { method: 'setLocalDescription', args: { type: 'offer', sdp: 'v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\ns=-' } }),
    ev(10, 'pc-event', { event: 'icecandidate', candidate: 'candidate:1 1 udp 1 10.0.0.1 5000 typ host' }),
    ev(20, 'pc-event', { event: 'icecandidate', candidate: 'candidate:2 1 udp 1 203.0.113.7 5000 typ srflx' }),
    ev(30, 'pc-event', { event: 'icecandidate', candidate: 'candidate:3 1 udp 1 198.51.100.9 5000 typ relay' }),
    ev(500, 'pc-event', { event: 'connectionstatechange', state: 'connected' }),
    ev(30000, 'pc-call', { method: 'close' }),
    // a second call that never connects
    ev(40000, 'pc-create', { url: 'https://apps.example.com/agent/desk', config: { iceServers: [] } }, 2),
    ev(40010, 'pc-event', { event: 'icecandidate', candidate: 'candidate:1 1 udp 1 10.0.0.1 5001 typ host' }, 2),
    ev(45000, 'pc-event', { event: 'connectionstatechange', state: 'failed' }, 2)
  ];
  const stats = [sample(5000), sample(10000, 1, { rx: 300 })];
  const ws = [{ ts: T + 100, dir: 'open', url: 'wss://ws.example.com/socket?access_token=eyJhbGciOi.payload.sig' }];
  return { events, stats, ws, diagnosis: diagnose(events, stats, ws), jsonl: toJsonl(events, stats, ws) };
}
const info = { startedAt: T - 1000, url: 'https://apps.example.com/agent/desk?token=abc#x', browser: 'Google Chrome 143.0.1', version: '1.2.0' };

test('portal address: https origin only, default is the Redcell Ops portal', () => {
  assert.equal(DEFAULT_PORTAL, 'https://app.redcellops.net');
  assert.equal(portalOrigin(' https://app.redcellops.net/netlens/?org=2 '), 'https://app.redcellops.net');
  assert.equal(portalOrigin('http://app.redcellops.net'), '');
  assert.equal(portalOrigin('http://localhost:8787/x'), 'http://localhost:8787');
  assert.equal(portalOrigin('https://user:pw@app.redcellops.net'), '');
  assert.equal(portalOrigin('app.redcellops.net'), '');
  assert.deepEqual(portalPermission('https://app.redcellops.net/x'), { origins: ['https://app.redcellops.net/*'] });
  assert.equal(portalPermission('nope'), null);
});

test('sending is off until both an address and a well-formed key are saved', () => {
  assert.equal(portalConfig(undefined), null);
  assert.equal(portalConfig({ url: DEFAULT_PORTAL, key: '' }), null);
  assert.equal(portalConfig({ url: DEFAULT_PORTAL, key: 'rcu_short' }), null);
  assert.equal(portalConfig({ url: 'ftp://x', key: KEY }), null);
  assert.deepEqual(portalConfig({ url: DEFAULT_PORTAL + '/', key: ` ${KEY} ` }), { url: DEFAULT_PORTAL, key: KEY });
  assert.ok(validKey(KEY));
  assert.ok(!validKey('nlk_' + 'ab'.repeat(24)));
});

test('one payload per call, with the diagnosis and only that call\'s events', () => {
  const c = capture();
  const payloads = buildPayloads({ diagnosis: c.diagnosis, jsonl: c.jsonl, capture: info });
  assert.equal(payloads.length, 2);
  const [a, b] = payloads;
  assert.equal(a.protocol, 1);
  assert.deepEqual(a.capture, { id: String(T - 1000), origin: 'https://apps.example.com', browser: 'Google Chrome 143.0.1', extension: '1.2.0' });
  assert.deepEqual(a.capture, b.capture);
  assert.equal(a.call.call, 1);
  assert.equal(a.call.verdict, 'PASS');
  assert.equal(a.call.started, new Date(T).toISOString());
  assert.equal(a.call.metrics.path, 'srflx/udp');
  assert.equal(b.call.call, 2);
  assert.equal(b.call.verdict, 'FAIL');
  assert.match(b.call.likelyCause, /No network path/);
  assert.equal(b.call.started, new Date(T + 40000).toISOString());
  const rowsA = a.jsonl.split('\n').map((l) => JSON.parse(l)), rowsB = b.jsonl.split('\n').map((l) => JSON.parse(l));
  assert.ok(rowsA.every((r) => r.call === 1 || r.call === null));
  assert.ok(rowsB.every((r) => r.call === 2 || r.call === null));
  assert.equal(rowsA.filter((r) => r.layer === 'quality').length, 2);
  assert.equal(rowsB.filter((r) => r.layer === 'quality').length, 0);
  // Events tied to no call (the signaling socket) go with every call.
  assert.equal(rowsA.filter((r) => r.layer === 'signaling').length, 1);
  assert.equal(rowsB.filter((r) => r.layer === 'signaling').length, 1);
  assert.deepEqual(Object.keys(rowsA[0]), ['t', 'call', 'layer', 'event', 'detail']);
  assert.equal(a.truncated, false);
});

test('nothing secret leaves: page origin only, no SDP, no TURN credentials, no query strings', () => {
  const c = capture();
  const text = JSON.stringify(buildPayloads({ diagnosis: c.diagnosis, jsonl: c.jsonl, capture: info }));
  for (const secret of ['turnuser', 'turnpass', 'token=abc', 'access_token', 'eyJhbGciOi', 'o=- 1 1', '#x']) assert.ok(!text.includes(secret), secret);
  assert.ok(text.includes('sdpLines'));
  assert.ok(text.includes('turn:turn.example.net:3478'), 'server addresses stay: the diagnosis names them');
  assert.ok(text.includes('typ relay'), 'so do candidates');
  assert.equal(pageOrigin('chrome://extensions'), null);
  assert.deepEqual(scrub({ frameUrl: 'https://a.example/p?q=1', config: { iceServers: [{ urls: 'turn:t.example:3478?transport=tcp', credential: 'x' }] }, args: { sdp: 'a\nb' } }),
    { frameUrl: 'https://a.example/p', config: { iceServers: [{ urls: 'turn:t.example:3478?transport=tcp' }] }, args: { sdpLines: 2 } });
});

test('a device-only failure (no call) is still sent', () => {
  const events = [{ ts: T, type: 'gum-error', name: 'NotAllowedError', message: 'Permission denied' }];
  const [p] = buildPayloads({ diagnosis: diagnose(events, [], []), jsonl: toJsonl(events, [], []), capture: info });
  assert.equal(p.call.call, 'device');
  assert.equal(p.call.verdict, 'FAIL');
  assert.equal(p.call.started, new Date(T).toISOString());
  assert.equal(p.jsonl.split('\n').length, 1);
  assert.deepEqual(buildPayloads({ diagnosis: [], jsonl: '', capture: info }), []);
});

test('a long call stays under 1 MB: quality samples are thinned first, events kept', () => {
  const rows = [{ t: new Date(T).toISOString(), call: 1, layer: 'session', event: 'pc-create', detail: {} }];
  for (let i = 0; i < 20000; i++) rows.push({ t: new Date(T + i * 1000).toISOString(), call: 1, layer: 'quality', event: 'sample', detail: { packetsReceived: i * 50, packetsLost: 0, jitterMs: 12.5, rttMs: 48.2, dtlsState: 'connected', path: 'srflx/udp' } });
  rows.push({ t: new Date(T + 20001000).toISOString(), call: 1, layer: 'session', event: 'connectionstatechange:failed', detail: {} });
  const out = callJsonl(rows, 1);
  const bytes = new TextEncoder().encode(out.jsonl).length;
  assert.ok(bytes <= MAX_JSONL_BYTES, String(bytes));
  assert.equal(out.truncated, true);
  const kept = out.jsonl.split('\n').map((l) => JSON.parse(l));
  assert.equal(kept.at(-1).event, 'connectionstatechange:failed', 'the end of the call survives');
  assert.ok(kept.filter((r) => r.layer === 'quality').length >= 2500);
  // Nothing to thin: cut at a line.
  const noisy = Array.from({ length: 300 }, (_, i) => ({ t: new Date(T + i).toISOString(), call: 1, layer: 'ice', event: 'icecandidate', detail: { candidate: 'x'.repeat(200) } }));
  const cut = callJsonl(noisy, 1, 10_000);
  assert.equal(cut.truncated, true);
  assert.ok(new TextEncoder().encode(cut.jsonl).length <= 10_000);
  assert.doesNotThrow(() => cut.jsonl.split('\n').forEach((l) => JSON.parse(l)));
});

test('sendCalls posts to the portal with the key as a bearer token and no cookies', async () => {
  const c = capture();
  const payloads = buildPayloads({ diagnosis: c.diagnosis, jsonl: c.jsonl, capture: info });
  const seen = [];
  const ok = async (url, init) => { seen.push({ url, init }); return { ok: true, status: 200, json: async () => ({ ok: true, id: seen.length, path: `/netlens/?org=2#/call/${seen.length}` }) }; };
  const res = await sendCalls(payloads, { url: DEFAULT_PORTAL, key: KEY }, ok);
  assert.deepEqual(res.map((r) => [r.call, r.ok, r.link]), [[1, true, 'https://app.redcellops.net/netlens/?org=2#/call/1'], [2, true, 'https://app.redcellops.net/netlens/?org=2#/call/2']]);
  assert.equal(seen[0].url, 'https://app.redcellops.net/api/netlens/calls');
  assert.equal(seen[0].init.method, 'POST');
  assert.equal(seen[0].init.headers.Authorization, 'Bearer ' + KEY);
  assert.equal(seen[0].init.credentials, 'omit');
  assert.equal(seen[0].init.redirect, 'error');
  assert.equal(JSON.parse(seen[1].init.body).call.call, 2);
  assert.ok(!seen[0].init.body.includes(KEY), 'the key is never in the body');
});

test('sendCalls reports failures and stops on a bad key or no network', async () => {
  const c = capture();
  const payloads = buildPayloads({ diagnosis: c.diagnosis, jsonl: c.jsonl, capture: info });
  let n = 0;
  const denied = async () => { n++; return { ok: false, status: 401, json: async () => ({ error: 'Unknown or revoked upload key.' }) }; };
  const r1 = await sendCalls(payloads, { url: DEFAULT_PORTAL, key: KEY }, denied);
  assert.deepEqual(r1, [{ call: 1, ok: false, status: 401, error: 'Unknown or revoked upload key.' }]);
  assert.equal(n, 1);
  const r2 = await sendCalls(payloads, { url: DEFAULT_PORTAL, key: KEY }, async () => { throw new TypeError('Failed to fetch'); });
  assert.equal(r2.length, 1);
  assert.match(r2[0].error, /Could not reach https:\/\/app\.redcellops\.net/);
  let m = 0;
  const flaky = async () => (++m === 1 ? { ok: false, status: 500, json: async () => { throw new Error('html'); } } : { ok: true, status: 200, json: async () => ({}) });
  const r3 = await sendCalls(payloads, { url: DEFAULT_PORTAL, key: KEY }, flaky);
  assert.deepEqual(r3.map((r) => [r.ok, r.error ?? null]), [[false, 'HTTP 500'], [true, null]]);
});

test('manifest: 1.2.0, the portal host is an optional permission, nothing new is required', () => {
  const m = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8'));
  assert.equal(m.version, '1.2.0');
  assert.deepEqual(m.optional_host_permissions, ['https://*/*']);
  assert.deepEqual(m.host_permissions, ['<all_urls>']);
  assert.deepEqual(m.permissions, ['debugger', 'storage', 'unlimitedStorage', 'tabs', 'scripting']);
  // No portal address or key is built into the code beyond the default address.
  for (const f of ['../lib/portal.js', '../export/export.js', '../options/options.js']) assert.doesNotMatch(readFileSync(new URL(f, import.meta.url), 'utf8'), /rcu_[a-f0-9]{48}/);
});
