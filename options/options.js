import { DEFAULT_SETTINGS } from '../lib/settings.js';

const $ = (id) => document.getElementById(id);
const NUMS = ['statsIntervalMs', 'debugStatsIntervalMs', 'normalFrameKB', 'maxBodyKB'];
const BOOLS = ['redact', 'captureBodiesNormal'];

async function load() {
  const { settings } = await chrome.storage.local.get('settings');
  const s = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  NUMS.forEach((k) => ($(k).value = s[k]));
  BOOLS.forEach((k) => ($(k).checked = s[k]));
  $('flags').value = (s.customFlags || []).map((f) => `${f.match || ''} | ${f.key} | ${f.value}`).join('\n');
}

$('save').onclick = async () => {
  const s = { ...DEFAULT_SETTINGS };
  NUMS.forEach((k) => (s[k] = Math.max(1, Number($(k).value) || DEFAULT_SETTINGS[k])));
  BOOLS.forEach((k) => (s[k] = $(k).checked));
  s.customFlags = $('flags').value
    .split('\n')
    .map((l) => l.split('|').map((x) => x.trim()))
    .filter((p) => p.length >= 2 && p[1])
    .map(([match, key, value]) => ({ match, key, value: value ?? 'true' }));
  await chrome.storage.local.set({ settings: s });
  $('saved').textContent = 'Saved ✓';
  setTimeout(() => ($('saved').textContent = ''), 2000);
};

load();
