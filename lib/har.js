// Converts stored network records (CDP-based) into a HAR 1.2 document that
// opens in Chrome/Edge DevTools, Fiddler, Charles, the Google HAR analyzer, etc.

function headerList(obj) {
  const out = [];
  for (const [name, value] of Object.entries(obj || {})) {
    for (const v of String(value).split('\n')) out.push({ name, value: v });
  }
  return out;
}

function headerValue(obj, name) {
  const k = Object.keys(obj || {}).find((h) => h.toLowerCase() === name);
  return k ? obj[k] : '';
}

function queryString(url) {
  try {
    return [...new URL(url).searchParams].map(([name, value]) => ({ name, value }));
  } catch {
    return [];
  }
}

function timings(e) {
  const total = e.endTs && e.startTs ? Math.max(0, (e.endTs - e.startTs) * 1000) : 0;
  const t = e.response && e.response.timing;
  if (!t) return { total, t: { blocked: -1, dns: -1, connect: -1, ssl: -1, send: 0, wait: total, receive: 0 } };
  const span = (a, b) => (a >= 0 && b >= 0 ? Math.max(0, b - a) : -1);
  const queued = Math.max(0, (t.requestTime - e.startTs) * 1000);
  const firstActive = [t.dnsStart, t.connectStart, t.sendStart].find((x) => x >= 0) ?? 0;
  const out = {
    blocked: queued + firstActive,
    dns: span(t.dnsStart, t.dnsEnd),
    connect: span(t.connectStart, t.connectEnd),
    ssl: span(t.sslStart, t.sslEnd),
    send: Math.max(0, t.sendEnd - t.sendStart),
    wait: Math.max(0, t.receiveHeadersEnd - t.sendEnd),
    receive: Math.max(0, total - (queued + t.receiveHeadersEnd))
  };
  return { total, t: out };
}

export function toHar(network, wsFrames, meta) {
  const framesByKey = new Map();
  for (const f of wsFrames) {
    if (f.dir !== 'send' && f.dir !== 'receive') continue;
    if (!framesByKey.has(f.key)) framesByKey.set(f.key, []);
    framesByKey.get(f.key).push({ type: f.dir, time: f.ts / 1000, opcode: f.opcode, data: f.data });
  }

  const entries = network
    .filter((e) => e.wallStart)
    .sort((a, b) => a.wallStart - b.wallStart)
    .map((e) => {
      const req = e.request || {};
      const res = e.response || {};
      const { total, t } = timings(e);
      const entry = {
        startedDateTime: new Date(e.wallStart).toISOString(),
        time: total,
        request: {
          method: req.method || 'GET',
          url: req.url,
          httpVersion: res.protocol || '',
          headers: headerList(req.headers),
          queryString: queryString(req.url),
          cookies: [],
          headersSize: -1,
          bodySize: req.postData ? req.postData.length : 0
        },
        response: {
          status: res.status || 0,
          statusText: res.statusText || (e.error ? e.error : ''),
          httpVersion: res.protocol || '',
          headers: headerList(res.headers || e.extraResponseHeaders),
          cookies: [],
          content: { size: e.encodedDataLength || 0, mimeType: res.mimeType || 'x-unknown' },
          redirectURL: headerValue(res.headers, 'location') || '',
          headersSize: -1,
          bodySize: e.encodedDataLength ?? -1
        },
        cache: {},
        timings: t,
        serverIPAddress: res.remoteIPAddress ? res.remoteIPAddress.replace(/^\[|\]$/g, '') : undefined,
        connection: res.remotePort ? String(res.remotePort) : undefined,
        _resourceType: (e.type || 'other').toLowerCase(),
        _initiator: e.initiator ? { type: e.initiator } : undefined,
        _error: e.error,
        _incomplete: e.incomplete
      };
      if (req.postData) {
        entry.request.postData = { mimeType: headerValue(req.headers, 'content-type') || '', text: req.postData };
      }
      if (e.body) {
        entry.response.content.text = e.body.text;
        if (e.body.base64) entry.response.content.encoding = 'base64';
      }
      if (e.isWebSocket) entry._webSocketMessages = framesByKey.get(e.key) || [];
      return entry;
    });

  return {
    log: {
      version: '1.2',
      creator: { name: 'Browser Capture', version: meta.version },
      browser: { name: meta.browser, version: meta.browserVersion },
      pages: [],
      entries
    }
  };
}
