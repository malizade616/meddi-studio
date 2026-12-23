// Runs in the page: subtitles on screen, and keeps the translated speech in time with the video.
(() => {
  if (globalThis.__meddi) return;
  globalThis.__meddi = true;

  const Seg = globalThis.MeddiSegments;
  const isYouTube = /(^|\.)youtube\.com$/.test(location.hostname);
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const send = (msg) => chrome.runtime.sendMessage(msg).catch((e) => ({ error: String(e) }));
  const offscreen = (msg) => send({ to: 'offscreen', ...msg });
  const status = (text, extra) => send({ to: 'sw', type: 'status', text, ...extra });

  let settings = {};
  let session = null; // the running caption session
  let running = false;
  let runId = 0;

  // ---------- on-screen text ----------
  let host, line, note, noteTimer;
  function overlay() {
    if (!host) {
      host = document.createElement('div');
      host.style.cssText = 'all:initial;position:fixed;inset:auto 0 11% 0;z-index:2147483647;pointer-events:none';
      const root = host.attachShadow({ mode: 'closed' });
      const style = document.createElement('style');
      style.textContent = `
        div { text-align: center; margin: 6px auto; max-width: 80%; }
        span { display: inline-block; padding: 6px 14px; border-radius: 8px; color: #fff;
          background: rgba(0,0,0,.78); font: 500 clamp(16px, 2vw, 30px)/1.6 Vazirmatn, Tahoma, "Geeza Pro", sans-serif; }
        .note span { font-size: 15px; background: rgba(20,90,80,.92); }
        :empty { display: none; }`;
      note = document.createElement('div');
      note.className = 'note';
      line = document.createElement('div');
      root.append(style, note, line);
    }
    const parent = document.fullscreenElement && document.fullscreenElement.tagName !== 'VIDEO'
      ? document.fullscreenElement
      : document.body;
    if (host.parentNode !== parent) parent.append(host);
  }
  const put = (box, text) => {
    overlay();
    box.replaceChildren();
    if (!text) return;
    const s = document.createElement('span');
    s.textContent = text;
    box.append(s);
  };
  function subtitle(text) {
    overlay();
    line.dir = /^(fa|ar)$/.test(settings.target) ? 'rtl' : 'ltr';
    put(line, settings.subtitles ? text : '');
  }
  function notice(text, ms = 5000) {
    clearTimeout(noteTimer);
    put((overlay(), note), text);
    noteTimer = setTimeout(() => put(note, ''), ms);
  }
  document.addEventListener('fullscreenchange', () => running && overlay());

  // ---------- finding the video and its captions ----------
  function findVideo() {
    if (isYouTube) return document.querySelector('#movie_player video') ?? document.querySelector('video');
    const size = (v) => v.clientWidth * v.clientHeight;
    return [...document.querySelectorAll('video')].sort((a, b) => size(b) - size(a))[0];
  }
  const videoId = () => new URLSearchParams(location.search).get('v') ?? location.pathname.match(/\/shorts\/([\w-]+)/)?.[1];

  function youTubeCaptions() {
    return new Promise((resolve) => {
      const id = Math.random().toString(36);
      const done = (captions) => {
        clearTimeout(timer);
        window.removeEventListener('meddi-captions', onReply);
        resolve(captions);
      };
      const onReply = (e) => {
        const m = JSON.parse(e.detail);
        if (m.id === id) done(m.data ? { words: Seg.wordsFromJson3(m.data), direct: m.direct } : null);
      };
      const timer = setTimeout(() => done(null), 110000);
      window.addEventListener('meddi-captions', onReply);
      window.dispatchEvent(new CustomEvent('meddi-get', { detail: JSON.stringify({ id, videoId: videoId(), target: settings.target }) }));
    });
  }

  const cueList = (track, after = -1) =>
    [...(track.cues ?? [])]
      .filter((c) => c.text && c.startTime >= after)
      .map((c) => ({ start: c.startTime, end: c.endTime, text: c.text }));

  async function findTextTrack(video) {
    const tracks = [...video.textTracks].filter((t) => /^(subtitles|captions)$/.test(t.kind));
    const inLanguage = (code) => tracks.find((t) => t.language.toLowerCase().split('-')[0] === code);
    // With several tracks, one in the wanted language is a ready-made translation.
    const ready = tracks.length > 1 ? inLanguage(settings.target) : null;
    const track = ready ?? inLanguage(settings.source) ?? tracks.find((t) => t.mode === 'showing') ?? inLanguage('en') ?? tracks[0];
    if (!track) return null;
    if (track.mode === 'disabled') track.mode = 'hidden';
    for (let i = 0; i < 16 && !track.cues?.length; i++) await sleep(250);
    return track.cues?.length ? { track, direct: track === ready } : null;
  }

  // ---------- caption session ----------
  class Session {
    constructor(video, segments, { track, direct }) {
      Object.assign(this, { video, segments, track, direct });
      this.dead = false;
      this.wasAd = this.ad;
      this.speaking = null; // { until } while translated audio is playing
      this.last = -1; // last segment handled
      this.holding = false;
      this.base = video.volume;
      this.applied = video.volume;
      this.abort = new AbortController();
      const on = (type, fn) => video.addEventListener(type, fn, { signal: this.abort.signal });
      on('seeking', () => this.reset());
      on('ratechange', () => {
        for (const s of this.segments) if (s.ready) this.forget(s);
      });
      on('pause', () => !this.holding && offscreen({ type: 'pause' }));
      on('play', () => {
        this.holding = false;
        offscreen({ type: 'resume' });
      });
      on('volumechange', () => {
        if (Math.abs(video.volume - this.applied) > 0.01) this.base = this.applied = video.volume;
      });
      this.reset();
      this.timer = setInterval(() => this.tick(), 100);
      this.prepareLoop();
    }

    forget(s) {
      s.ready = s.failed = false;
      offscreen({ type: 'drop', id: s.id });
    }

    get ad() {
      return isYouTube && !!document.querySelector('#movie_player.ad-showing');
    }

    reset() {
      const t = this.video.currentTime;
      offscreen({ type: 'silence' });
      this.speaking = null;
      subtitle('');
      // Start with the sentence at this point, unless it is already well under way.
      const next = this.segments.findIndex((s) => s.start > t - 1.5);
      this.last = (next < 0 ? this.segments.length : next) - 1;
      const first = this.segments[this.last + 1];
      if (first && !first.ready && first.start - t < 4 && !this.video.paused && !this.ad) {
        this.holding = true;
        this.holdUntil = performance.now() + 60000;
        this.video.pause();
        notice('Preparing the translated voice…', 60000);
      }
    }

    release() {
      if (!this.holding) return;
      this.holding = false;
      notice('Translation started', 2000);
      this.video.play().catch(() => {});
    }

    // Translates and records ahead of the current position.
    async prepareLoop() {
      let failures = 0;
      while (!this.dead) {
        this.addNewCues();
        const from = Math.max(0, this.last + 1);
        const window_ = this.segments.slice(from, from + 6);
        try {
          if (this.direct) for (const s of window_) s.out = s.text;
          if (window_.some((s) => s.out === undefined)) {
            const batch = this.segments.slice(from, from + 25).filter((s) => s.out === undefined);
            const r = await offscreen({ type: 'translate', lines: batch.map((s) => s.text) });
            if (!r?.lines) throw new Error(r?.error ?? 'translate');
            if (this.dead) return;
            // Judge the language on a real sample, not on a single short line.
            if (r.sameLanguage && !this.checked && batch.length > 3) {
              return send({ to: 'sw', type: 'finish', text: `This video is already in ${settings.targetName}.` });
            }
            this.checked = true;
            batch.forEach((s, i) => (s.out = r.lines[i]));
          }
          const s = window_.find((x) => !x.ready && !x.failed);
          if (!s) {
            await sleep(200);
            continue;
          }
          const i = this.segments.indexOf(s);
          const rate = this.video.playbackRate;
          const until = Math.min(this.segments[i + 1]?.start ?? Infinity, s.end + 1.5);
          s.id ??= `${runId}-${s.start}`;
          const r = await offscreen({ type: 'prepare', id: s.id, text: s.out, fit: Math.max(0.6, (until - s.start) / rate) });
          if (this.dead) return;
          if (r?.error || !r) {
            s.failed = true;
            throw new Error(r?.error ?? 'speech');
          }
          if (rate === this.video.playbackRate) Object.assign(s, { ready: true, duration: r.duration });
          if (failures || !this.announced) status('Translating from captions');
          this.announced = true;
          failures = 0;
        } catch (e) {
          if (this.dead) return;
          console.warn('[meddi]', e);
          if (++failures >= 2) {
            const text = 'Translation is unavailable right now. Check your internet connection; trying again.';
            status(text, { isError: true });
            notice(text);
            this.release();
          }
          await sleep(Math.min(30000, 1000 * 2 ** failures));
        }
      }
    }

    // Some sites load captions bit by bit while playing.
    addNewCues() {
      if (!this.track) return;
      const end = this.segments.at(-1)?.end ?? -1;
      const count = this.track.cues?.length ?? 0;
      if (count === this.cueCount) return;
      this.cueCount = count;
      const fresh = cueList(this.track, end - 0.05);
      if (fresh.length) this.segments.push(...Seg.build(Seg.wordsFromCues(fresh)));
    }

    tick() {
      const v = this.video;
      if (!v.isConnected) return restart();
      if (this.wasAd !== this.ad) {
        this.wasAd = this.ad;
        if (!this.wasAd) this.reset(); // back from an advertisement: find our place again
      }
      const now = performance.now();
      if (this.speaking && now > this.speaking.until && !v.paused) {
        this.speaking = null;
        const next = this.segments[this.last + 1];
        if (!next || next.start - v.currentTime > 0.6) subtitle('');
      }
      const next = this.segments[this.last + 1];
      if (this.holding && (!next || next.ready || next.failed || now > this.holdUntil)) this.release();
      const speechSoon = this.speaking || (next?.ready && next.start - v.currentTime < 0.3 && next.start - v.currentTime > -1);
      this.fade(speechSoon && !this.ad ? (this.base * settings.duck) / 100 : this.base);
      if (v.paused) {
        if (this.speaking) this.speaking.until += 100; // speech is paused too
        return;
      }
      if (this.ad || !next || v.currentTime < next.start || this.speaking) return;
      const after = this.segments[this.last + 2];
      // Too late to be useful: move on so speech never drifts far behind the picture.
      if (v.currentTime > Math.max(next.end, after?.start ?? 0) + 2) {
        this.last++;
        if (next.ready) offscreen({ type: 'drop', id: next.id });
        next.ready = false;
        return;
      }
      if (!next.ready) return;
      this.last++;
      this.speaking = { until: now + next.duration * 1000 + 60 };
      subtitle(next.out);
      offscreen({ type: 'play', id: next.id });
      next.ready = false; // the audio is released after playing; seeking back makes it again
    }

    fade(target) {
      const v = this.video;
      const step = Math.max(-0.2, Math.min(0.1, target - v.volume));
      if (Math.abs(step) < 0.005) return;
      this.applied = Math.max(0, Math.min(1, v.volume + step));
      v.volume = this.applied;
    }

    end() {
      this.dead = true;
      clearInterval(this.timer);
      this.abort.abort();
      this.video.volume = this.base;
      if (this.holding) this.video.play().catch(() => {});
      offscreen({ type: 'silence' });
    }
  }

  // ---------- start / stop ----------
  let hideStyle;
  async function start() {
    const id = ++runId;
    running = true;
    session?.end();
    session = null;
    notice('Meddi studio: getting ready…', 20000);
    let video = findVideo();
    if (isYouTube && document.querySelector('#movie_player.ad-showing')) notice('Translation starts after the ad', 90000);
    if (settings.mode === 'auto' && video) {
      let captions = null;
      if (isYouTube) captions = await youTubeCaptions();
      else if ((captions = await findTextTrack(video))) captions.words = Seg.wordsFromCues(cueList(captions.track));
      if (id !== runId) return;
      const segments = Seg.build(captions?.words ?? []);
      if (segments.length) {
        status('Translating from captions');
        if (isYouTube) {
          hideStyle ??= document.createElement('style');
          hideStyle.textContent = '.ytp-caption-window-container{display:none!important}';
          document.head.append(hideStyle);
        }
        video = findVideo() ?? video;
        session = new Session(video, segments, captions);
        return;
      }
    }
    liveMode = true;
    send({ to: 'sw', type: 'need-live' });
  }

  let liveMode = false;
  function stop() {
    runId++;
    running = liveMode = false;
    session?.end();
    session = null;
    hideStyle?.remove();
    clearTimeout(noteTimer);
    host?.remove();
  }
  function restart() {
    if (running && !liveMode) start();
  }

  // YouTube opens the next video without reloading the page.
  let lastId = videoId();
  document.addEventListener('yt-navigate-finish', () => {
    const now = videoId();
    if (now === lastId) return;
    lastId = now;
    if (now) restart();
    else {
      session?.end();
      session = null;
    }
  });
  window.addEventListener('pagehide', () => {
    if (!running) return;
    stop();
    send({ to: 'sw', type: 'gone' });
  });

  chrome.runtime.onMessage.addListener((m) => {
    if (m.type === 'start') {
      settings = m.settings;
      lastId = videoId();
      liveMode = false;
      start();
    } else if (m.type === 'stop') stop();
    else if (m.type === 'settings') {
      const old = settings;
      settings = m.settings;
      if (old.target !== settings.target || old.source !== settings.source) return restart();
      const voiceChanged = old.voice !== settings.voice;
      if (!settings.subtitles) subtitle('');
      if (voiceChanged && session) for (const s of session.segments) if (s.ready) session.forget(s);
    } else if (!running) return;
    else if (m.type === 'notice') notice(m.text);
    else if (m.type === 'subtitle') subtitle(m.text);
  });
})();
