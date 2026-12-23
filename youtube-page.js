// Runs inside the YouTube page itself: finds the best captions of the current video.
(() => {
  if (window.__meddiYouTube) return;
  window.__meddiYouTube = true;

  const seen = [];
  const remember = (url) => {
    if (typeof url === 'string' && url.includes('/api/timedtext')) seen.push(url);
  };
  const open = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    remember(String(url));
    return open.call(this, method, url, ...rest);
  };
  const originalFetch = window.fetch;
  window.fetch = function (input, ...rest) {
    remember(typeof input === 'string' ? input : (input?.url ?? String(input)));
    return originalFetch.call(this, input, ...rest);
  };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const player = () => document.getElementById('movie_player');

  const findUrls = (videoId, lang) =>
    [...new Set([...seen, ...performance.getEntriesByType('resource').map((e) => e.name)])]
      .filter((u) => {
        if (!u.includes('/api/timedtext')) return false;
        const q = new URL(u, location.href).searchParams;
        return q.get('v') === videoId && q.get('lang') === lang;
      })
      .reverse();

  async function download(url) {
    const u = new URL(url, location.href);
    u.searchParams.delete('tlang');
    u.searchParams.set('fmt', 'json3');
    const res = await originalFetch.call(window, u.href);
    const body = res.ok ? await res.text() : '';
    return body ? JSON.parse(body) : null; // an expired address gives an empty answer
  }

  // Best: captions a person already wrote in the wanted language. Otherwise the language being spoken.
  function chooseTrack(list, target) {
    const tracks = list?.captionTracks ?? [];
    const base = (t) => t?.languageCode?.split('-')[0];
    const audio = list?.audioTracks?.[list.defaultAudioTrackIndex ?? 0];
    const auto =
      audio?.captionTrackIndices?.map((i) => tracks[i]).find((t) => t?.kind === 'asr') ??
      tracks.find((t) => t.kind === 'asr');
    const written = tracks.filter((t) => t.kind !== 'asr');
    const ready = written.find((t) => base(t) === target);
    if (ready && (auto ? base(auto) !== target : written.length > 1)) return { track: ready, direct: true };
    const spoken = auto && (written.find((t) => base(t) === base(auto)) ?? auto);
    return { track: spoken ?? written.find((t) => base(t) === 'en') ?? written[0], direct: false };
  }

  async function getCaptions(videoId, target) {
    const p = player();
    let info;
    for (let i = 0; i < 20; i++) {
      info = p?.getPlayerResponse?.();
      if (info?.videoDetails?.videoId === videoId) break;
      await sleep(250);
    }
    if (info?.videoDetails?.videoId !== videoId) return null;
    const { track, direct } = chooseTrack(info.captions?.playerCaptionsTracklistRenderer, target);
    if (!track) return null;

    // Captions of the film are not available while an advertisement is playing.
    for (let i = 0; i < 360 && p.classList.contains('ad-showing'); i++) await sleep(250);

    // YouTube only serves captions to its own player, so let the player ask first and reuse that address.
    const tried = new Set();
    const tryAll = async () => {
      for (const url of findUrls(videoId, track.languageCode)) {
        if (tried.has(url)) continue;
        tried.add(url);
        const data = await download(url);
        if (data) return data;
      }
      return null;
    };
    let data = await tryAll();
    if (data) return { data, direct };
    const wasOn = document.querySelector('.ytp-subtitles-button')?.getAttribute('aria-pressed') === 'true';
    p.loadModule?.('captions');
    for (let i = 0; i < 40 && !data; i++) {
      if (i % 10 === 0) {
        p.setOption?.('captions', 'track', {});
        p.setOption?.('captions', 'track', { languageCode: track.languageCode, kind: track.kind });
      }
      await sleep(250);
      data = await tryAll();
    }
    if (!wasOn) p.setOption?.('captions', 'track', {});
    return data && { data, direct };
  }

  window.addEventListener('meddi-get', async (e) => {
    const { id, videoId, target } = JSON.parse(e.detail);
    let result = null;
    try {
      result = await getCaptions(videoId, target);
    } catch (err) {
      console.warn('[meddi] captions failed', err);
    }
    window.dispatchEvent(new CustomEvent('meddi-captions', { detail: JSON.stringify({ id, ...result }) }));
  });
})();
