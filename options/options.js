import { DEFAULT_SETTINGS } from '../lib/settings.js';
import { DEFAULT_PORTAL, portalOrigin, portalPermission, portalConfig, validKey } from '../lib/portal.js';

const $ = (id) => document.getElementById(id);
const NUMS = ['statsIntervalMs', 'debugStatsIntervalMs', 'normalFrameKB', 'maxBodyKB'];
const BOOLS = ['redact', 'captureBodiesNormal'];

async function load() {
  const { settings } = await chrome.storage.local.get('settings');
  const s = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  NUMS.forEach((k) => ($(k).value = s[k]));
  BOOLS.forEach((k) => ($(k).checked = s[k]));
  $('flags').value = (s.customFlags || []).map((f) => `${f.match || ''} | ${f.key} | ${f.value}`).join('\n');
  const { portal } = await chrome.storage.local.get('portal');
  $('portalUrl').value = (portal && portal.url) || DEFAULT_PORTAL;
  $('portalKey').value = (portal && portal.key) || '';
  $('portalState').textContent = portalConfig(portal) ? `Sending is set up for ${portalConfig(portal).url}.` : 'Sending is off (no upload key).';
}

// Returns the portal settings to store, or throws with what to fix. Asks for access to the portal's address only,
// and only when a key is being saved; must run first in the click handler (the browser wants a user gesture).
async function savePortal() {
  const key = $('portalKey').value.trim(), typed = $('portalUrl').value.trim() || DEFAULT_PORTAL;
  const { portal: before } = await chrome.storage.local.get('portal');
  const drop = async (url) => { const p = portalPermission(url); if (p) await chrome.permissions.remove(p).catch(() => {}); };
  if (!key) { if (before && before.url) await drop(before.url); return { url: portalOrigin(typed) || DEFAULT_PORTAL, key: '' }; }
  const url = portalOrigin(typed);
  if (!url) throw new Error('The portal address must start with https://');
  if (!validKey(key)) throw new Error('That does not look like an upload key (rcu_ followed by 48 characters).');
  if (before && before.url && before.url !== url) await drop(before.url);
  return { url, key };
}

$('save').onclick = async () => {
  // First thing in the click: ask for the portal's address (needs the click to count as a user gesture).
  const wanted = $('portalKey').value.trim() && validKey($('portalKey').value) ? portalPermission($('portalUrl').value.trim() || DEFAULT_PORTAL) : null;
  const granted = wanted ? await chrome.permissions.request(wanted).catch(() => false) : true;
  let portal;
  try {
    portal = await savePortal();
    if (!granted) throw new Error('Access to the portal address was not granted, so sending stays off.');
  } catch (e) {
    $('saved').textContent = e.message;
    $('saved').style.color = 'var(--red, #d33)';
    return;
  }
  $('saved').style.color = '';
  const s = { ...DEFAULT_SETTINGS };
  NUMS.forEach((k) => (s[k] = Math.max(1, Number($(k).value) || DEFAULT_SETTINGS[k])));
  BOOLS.forEach((k) => (s[k] = $(k).checked));
  s.customFlags = $('flags').value
    .split('\n')
    .map((l) => l.split('|').map((x) => x.trim()))
    .filter((p) => p.length >= 2 && p[1])
    .map(([match, key, value]) => ({ match, key, value: value ?? 'true' }));
  await chrome.storage.local.set({ settings: s, portal });
  $('portalState').textContent = portalConfig(portal) ? `Sending is set up for ${portal.url}.` : 'Sending is off (no upload key).';
  $('saved').textContent = 'Saved ✓';
  setTimeout(() => ($('saved').textContent = ''), 2000);
};

load();
