// Hidden document: translation, speech, playback, and listening to the tab.
let settings = {};
const send = (msg) => chrome.runtime.sendMessage({ to: 'sw', ...msg }).catch(() => {});
const status = (text, extra) => send({ type: 'status', text, ...extra });

// ---------- workers ----------
function worker(file) {
  const w = new Worker(file, { type: 'module' });
  const waiting = new Map();
  let n = 0;
  let shown = -1;
  w.onmessage = ({ data }) => {
    if (data.type === 'progress') {
      const pct = Math.floor(data.p * 10) * 10;
      if (pct === shown) return;
      shown = pct;
      const what = data.what === 'voice' ? `the ${settings.targetName} voice` : 'speech recognition';
      status(`Downloading ${what} (first time only): ${pct}%`, { notice: true });
      return;
    }
    const p = waiting.get(data.id);
    waiting.delete(data.id);
    if (data.type === 'done') p?.resolve(data);
    else if (data.type === 'error') p?.reject(new Error(data.error));
  };
  w.onerror = (e) => {
    for (const p of waiting.values()) p.reject(new Error(e.message || 'worker failed'));
    waiting.clear();
  };
  return (msg) =>
    new Promise((resolve, reject) => {
      waiting.set(++n, { resolve, reject });
      w.postMessage({ ...msg, id: n });
    });
}
let ttsWorker, asrWorker;
const tts = (m) => (ttsWorker ??= worker('workers/tts.js'))({ voice: settings.voice, ...m });
const asr = (m) => (asrWorker ??= worker('workers/asr.js'))(m);

// ---------- translation ----------
const WHISPER_TO_GOOGLE = { jw: 'jv', nn: 'no', yue: 'zh-TW', haw: 'haw' };
async function requestTranslation(text, from) {
  const query = new URLSearchParams({ client: 'gtx', sl: from, tl: settings.target, dt: 't' });
  const ask = () =>
    fetch(`https://translate.googleapis.com/translate_a/single?${query}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ q: text }),
      credentials: 'omit',
    });
  let res = await ask();
  // Brief server hiccups are common; one more try saves the sentence.
  if (res.status >= 500) {
    await new Promise((r) => setTimeout(r, 400));
    res = await ask();
  }
  if (!res.ok) throw new Error(`translation HTTP ${res.status}`);
  const data = await res.json();
  return { text: data[0].map((p) => p[0] ?? '').join(''), language: data[2] };
}
// Joins Persian prefixes and plural endings with a half-space, as they are written and read.
const tidy = (s) =>
  settings.target !== 'fa'
    ? s.trim()
    : s
        .trim()
        .replace(/(^|\s)(ن?می) (?=[آ-ی])/g, '$1$2\u200c')
        .replace(/([آ-ی]) (ها|های|هایی)(?=$|[\s.,،؛:!؟?])/g, '$1\u200c$2');
async function translate(lines, from = settings.source) {
  const all = await requestTranslation(lines.join('\n'), from);
  let out = all.text.split('\n').map(tidy);
  if (out.length !== lines.length) {
    out = [];
    for (const l of lines) out.push(tidy((await requestTranslation(l, from)).text));
  }
  return { lines: out, sameLanguage: all.language?.split('-')[0] === settings.target };
}

// ---------- playback ----------
const ctx = new AudioContext();
const voices = ctx.createGain();
voices.connect(ctx.destination);
const buffers = new Map();
let playing = [];

function toBuffer({ pcm, rate }) {
  const b = ctx.createBuffer(1, Math.max(1, pcm.length), rate);
  b.copyToChannel(pcm, 0);
  return b;
}
function playBuffer(buffer, when = 0) {
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  src.connect(voices);
  src.start(when);
  playing.push(src);
  src.onended = () => (playing = playing.filter((s) => s !== src));
}
function silence() {
  for (const s of playing) s.stop();
  playing = [];
}

// ---------- live mode: no captions, listen to the tab ----------
const LIVE_STATUS = 'Translating from sound (a few seconds behind)';
let live = null;
async function startLive(streamId) {
  stopLive();
  const me = (live = { chunks: [], floor: 0.01, endsAt: 0, pending: 0, busy: Promise.resolve() });
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
  });
  me.stream = stream;
  if (live !== me) return stream.getTracks().forEach((t) => t.stop());
  // Capturing silences the tab, so play the original sound here, with adjustable volume.
  me.gain = ctx.createGain();
  me.source = ctx.createMediaStreamSource(stream);
  me.source.connect(me.gain).connect(ctx.destination);
  await ctx.resume();

  status('Preparing speech recognition…', { notice: true });
  await Promise.all([asr({ type: 'reset' }), tts({ type: 'load' })]);
  if (live !== me) return;
  me.listen = new AudioContext({ sampleRate: 16000 });
  await me.listen.audioWorklet.addModule('capture-worklet.js');
  const node = new AudioWorkletNode(me.listen, 'capture');
  node.port.onmessage = ({ data }) => live === me && hear(me, data);
  me.listen.createMediaStreamSource(stream).connect(node);
  status(LIVE_STATUS, { notice: true });
}
function stopLive() {
  if (!live) return;
  live.stream?.getTracks().forEach((t) => t.stop());
  live.source?.disconnect();
  live.listen?.close();
  live = null;
}

// Cuts the sound into sentences at pauses.
function hear(me, block) {
  let sum = 0;
  for (const x of block) sum += x * x;
  const rms = Math.sqrt(sum / block.length);
  me.floor = rms < me.floor ? me.floor * 0.6 + rms * 0.4 : Math.min(0.03, me.floor * 1.01 + 1e-6);
  const speech = rms > Math.max(0.006, me.floor * 2.2);
  if (!speech && !me.chunks.some((c) => c.speech)) {
    me.chunks = [...me.chunks.slice(-2), { block, rms, speech }]; // keep a short lead-in
    return;
  }
  me.chunks.push({ block, rms, speech });
  const n = me.chunks.length;
  const quietEnd = me.chunks.slice(-4).every((c) => !c.speech);
  if (n >= 15 && quietEnd) return cut(me, n);
  if (n >= 80) {
    // No pause for 8 s: cut at the quietest moment of the last 3 s.
    let at = n - 30;
    for (let i = at; i < n - 2; i++) if (me.chunks[i].rms < me.chunks[at].rms) at = i;
    cut(me, at + 1);
  }
}
function cut(me, n) {
  const part = me.chunks.slice(0, n);
  me.chunks = me.chunks.slice(n);
  const voiced = part.filter((c) => c.speech).length;
  if (voiced < 4) return;
  const pcm = new Float32Array(part.length * 1600);
  part.forEach((c, i) => pcm.set(c.block, i * 1600));
  // If the computer cannot keep up, skip rather than fall further and further behind.
  if (me.pending >= 3) return;
  me.pending++;
  me.busy = me.busy
    .then(() => live === me && dub(me, pcm, voiced / 10))
    .then(() => (me.failures = 0))
    .catch((e) => {
      console.warn('[meddi]', e);
      if ((me.failures = (me.failures ?? 0) + 1) >= 2) {
        status('Translation is unavailable right now. Check your internet connection.', { notice: true, isError: true });
      }
    })
    .finally(() => me.pending--);
}
const NOISE =
  /^(you|thank you|thanks for watching|bye|okay|so)?[.!\s]*$|^(subtitles? (by|made)|untertitel (von|im|der)|sous-titr\S* (par|réal|fait)|undertext\S* (av|från)|subtítulos|sottotitoli|legendas|altyazı|ترجمة|字幕|ご視聴)/i;
async function dub(me, pcm, voicedSeconds) {
  const heard = await asr({ pcm, language: settings.source === 'auto' ? undefined : settings.source });
  const said = heard.text.replace(/\[[^\]]*\]|\([^)]*\)|♪[^♪]*♪?|\*[^*]*\*/g, ' ').replace(/\s+/g, ' ').trim();
  // Whisper invents these phrases when it only hears music.
  if (!/[\p{L}\p{N}]/u.test(said) || (NOISE.test(said) && voicedSeconds > 1.5)) return;
  // Nothing to do while people already speak the wanted language.
  const same = heard.language === settings.target;
  if (same !== !!me.same) {
    me.same = same;
    status(same ? `The speech is already in ${settings.targetName}` : LIVE_STATUS, { notice: true });
  }
  if (same) return;
  const { lines } = await translate([said], WHISPER_TO_GOOGLE[heard.language] ?? heard.language);
  const text = lines[0];
  const backlog = Math.max(0, me.endsAt - ctx.currentTime);
  const length = pcm.length / 16000;
  const speech = await tts({ text, fit: Math.max(1, length - backlog * 0.5) });
  if (live !== me) return;
  const buffer = toBuffer(speech);
  const at = Math.max(ctx.currentTime + 0.05, me.endsAt);
  me.endsAt = at + buffer.duration + 0.1;
  playBuffer(buffer, at);
  me.gain.gain.setTargetAtTime(settings.duck / 100, at - 0.05, 0.08);
  clearTimeout(me.restore);
  setTimeout(() => live === me && send({ type: 'subtitle', text }), (at - ctx.currentTime) * 1000);
  me.restore = setTimeout(
    () => {
      if (live !== me) return;
      me.gain.gain.setTargetAtTime(1, ctx.currentTime, 0.3);
      send({ type: 'subtitle', text: '' });
    },
    (me.endsAt - ctx.currentTime + 0.8) * 1000,
  );
}

// ---------- messages ----------
const handlers = {
  async init(m) {
    settings = m.settings;
  },
  async settings(m) {
    settings = m.settings;
  },
  translate: (m) => translate(m.lines),
  async prepare(m) {
    const buffer = toBuffer(await tts({ text: m.text, fit: m.fit }));
    buffers.set(m.id, buffer);
    return { duration: buffer.duration };
  },
  async play(m) {
    const b = buffers.get(m.id);
    buffers.delete(m.id);
    if (!b) return;
    if (ctx.state !== 'running') await ctx.resume();
    playBuffer(b);
  },
  async drop(m) {
    buffers.delete(m.id);
  },
  async silence() {
    silence();
  },
  async pause() {
    if (!live) await ctx.suspend();
  },
  async resume() {
    await ctx.resume();
  },
  async 'live-start'(m) {
    await startLive(m.streamId);
  },
};
chrome.runtime.onMessage.addListener((m, _sender, reply) => {
  if (m.to !== 'offscreen' || !handlers[m.type]) return;
  handlers[m.type](m).then(
    (r) => reply(r ?? {}),
    (e) => reply({ error: String(e?.message ?? e) }),
  );
  return true;
});
