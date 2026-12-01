// Removes tokens, cookies and passwords before anything is written to storage.

const SECRET_HEADERS = new Set([
  'authorization', 'proxy-authorization', 'cookie', 'set-cookie',
  'x-api-key', 'x-auth-token', 'x-csrf-token', 'x-xsrf-token'
]);

const SECRET_PARAMS = /^(access_token|id_token|refresh_token|token|code|client_secret|password|passwd|pwd|secret|apikey|api_key|jsessionid)$/i;

const MASK = '[REDACTED]';

export function redactHeaders(headers) {
  if (!headers) return headers;
  const out = {};
  for (const [k, v] of Object.entries(headers)) {
    out[k] = SECRET_HEADERS.has(k.toLowerCase()) ? MASK : v;
  }
  return out;
}

export function redactUrl(url) {
  if (!url || (url.indexOf('?') < 0 && url.indexOf('#') < 0)) return url;
  try {
    const u = new URL(url);
    let changed = false;
    for (const key of [...u.searchParams.keys()]) {
      if (SECRET_PARAMS.test(key)) { u.searchParams.set(key, MASK); changed = true; }
    }
    // OAuth implicit grant puts the token in the fragment.
    if (u.hash && /access_token|id_token/i.test(u.hash)) {
      const h = new URLSearchParams(u.hash.slice(1));
      for (const key of [...h.keys()]) if (SECRET_PARAMS.test(key)) h.set(key, MASK);
      u.hash = h.toString();
      changed = true;
    }
    return changed ? u.toString() : url;
  } catch {
    return url;
  }
}

export function redactText(text) {
  if (typeof text !== 'string' || !text) return text;
  return text
    .replace(/(Bearer|Basic)\s+[A-Za-z0-9\-._~+/]+=*/gi, `$1 ${MASK}`)
    .replace(/("(?:access_token|refresh_token|id_token|token|password|client_secret|authToken|jwt)"\s*:\s*")[^"]*(")/gi, `$1${MASK}$2`)
    .replace(/\b((?:access_token|refresh_token|id_token|password|client_secret)=)[^&\s"']+/gi, `$1${MASK}`)
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+/g, '[REDACTED-JWT]');
}
