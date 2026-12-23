import { TARGETS, SOURCES, getSettings } from './config.js';

const $ = (id) => document.getElementById(id);
const sw = (msg) => chrome.runtime.sendMessage({ to: 'sw', ...msg });
const fill = (select, options) =>
  select.replaceChildren(...Object.entries(options).map(([value, name]) => new Option(name, value)));
let state = {};
let tab;

function renderState() {
  const here = state.active && state.tabId === tab?.id;
  $('toggle').textContent = here ? 'Stop' : 'Start translating';
  $('toggle').classList.toggle('on', !!here);
  $('status').textContent = here
    ? state.status
    : (state.error ?? (state.active ? 'Meddi studio is running in another tab.' : 'Open a video in any language, then press start.'));
  $('status').classList.toggle('err', !!(state.error || (here && state.isError)));
}

async function renderSettings() {
  const s = await getSettings();
  fill($('voice'), TARGETS[s.target].voices);
  for (const id of ['target', 'voice', 'source', 'mode', 'duck']) $(id).value = s[id];
  $('subtitles').checked = s.subtitles;
}

async function save(change) {
  await chrome.storage.local.set(change);
  await renderSettings();
  sw({ type: 'settings' });
}

fill($('target'), Object.fromEntries(Object.entries(TARGETS).map(([code, t]) => [code, t.name])));
fill($('source'), SOURCES);
for (const id of ['target', 'source', 'mode']) $(id).onchange = () => save({ [id]: $(id).value });
$('duck').onchange = () => save({ duck: Number($('duck').value) });
$('subtitles').onchange = () => save({ subtitles: $('subtitles').checked });
$('voice').onchange = async () => {
  const s = await getSettings();
  save({ voices: { ...s.voices, [s.target]: $('voice').value } });
};
chrome.storage.session.onChanged.addListener((c) => {
  if (!c.state) return;
  state = c.state.newValue ?? {};
  renderState();
});

await renderSettings();
[tab] = await chrome.tabs.query({ active: true, currentWindow: true });
state = (await chrome.storage.session.get('state')).state ?? {};
renderState();
$('toggle').onclick = () =>
  state.active && state.tabId === tab.id ? sw({ type: 'stop' }) : sw({ type: 'start', tabId: tab.id });
