// Coordinates the popup, the page and the hidden (offscreen) audio document.
import { getSettings } from './config.js';

const getState = async () => (await chrome.storage.session.get('state')).state ?? { active: false };
const setState = (state) => chrome.storage.session.set({ state });
const toTab = (tabId, msg) => chrome.tabs.sendMessage(tabId, msg).catch(() => null);
const toOffscreen = (msg) => chrome.runtime.sendMessage({ to: 'offscreen', ...msg }).catch(() => null);

let creating = null;
async function ensureOffscreen() {
  if (await chrome.offscreen.hasDocument()) return;
  creating ??= chrome.offscreen
    .createDocument({
      url: 'offscreen.html',
      reasons: ['WORKERS', 'USER_MEDIA', 'AUDIO_PLAYBACK'],
      justification: 'Generates and plays the translated speech and listens to the tab audio.',
    })
    .finally(() => (creating = null));
  await creating;
}

async function stop() {
  const { active, tabId } = await getState();
  await setState({ active: false });
  if (!active) return;
  await toTab(tabId, { type: 'stop' });
  // Closing the document frees the models from memory; they stay cached on disk.
  await chrome.offscreen.closeDocument().catch(() => {});
}

async function start(tabId) {
  await stop();
  await setState({ active: true, tabId, status: 'Getting ready…' });
  try {
    const tab = await chrome.tabs.get(tabId);
    const isYouTube = /^https:\/\/(www|m)\.youtube\.com\//.test(tab.url ?? '');
    if (isYouTube) {
      await chrome.scripting.executeScript({ target: { tabId }, files: ['youtube-page.js'], world: 'MAIN' });
    }
    await chrome.scripting.executeScript({ target: { tabId }, files: ['segments.js', 'content.js'] });
  } catch {
    return setState({ active: false, error: 'Chrome does not allow extensions on this page.' });
  }
  await ensureOffscreen();
  const settings = await getSettings();
  await toOffscreen({ type: 'init', tabId, settings });
  await toTab(tabId, { type: 'start', settings });
}

async function startLive(tabId) {
  try {
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
    const r = await toOffscreen({ type: 'live-start', streamId });
    if (r?.error) throw new Error(r.error);
  } catch (e) {
    console.warn('live mode failed', e);
    await stop();
    await setState({ active: false, error: 'Could not listen to this tab. Reload the page and start again.' });
  }
}

const handlers = {
  start: (m) => start(m.tabId),
  stop: () => stop(),
  // Ends the session with an explanation, for example when no translation is needed.
  async finish(m) {
    await stop();
    await setState({ active: false, error: m.text });
  },
  'need-live': (m, sender) => startLive(sender.tab.id),
  async gone(m, sender) {
    const s = await getState();
    if (s.active && s.tabId === sender.tab.id) await stop();
  },
  async status(m) {
    const s = await getState();
    if (!s.active) return;
    await setState({ ...s, status: m.text, isError: !!m.isError });
    if (m.notice) await toTab(s.tabId, { type: 'notice', text: m.text });
  },
  async subtitle(m) {
    const s = await getState();
    if (s.active) await toTab(s.tabId, m);
  },
  async settings() {
    const settings = await getSettings();
    const s = await getState();
    if (!s.active) return;
    await toOffscreen({ type: 'settings', settings });
    await toTab(s.tabId, { type: 'settings', settings });
  },
};

chrome.runtime.onMessage.addListener((m, sender, reply) => {
  if (m.to !== 'sw' || !handlers[m.type]) return;
  handlers[m.type](m, sender).then(() => reply({}), (e) => reply({ error: String(e) }));
  return true;
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const s = await getState();
  if (s.active && s.tabId === tabId) await stop();
});
