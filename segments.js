// Turns timed words into sentence-sized pieces that are good to translate and speak.
globalThis.MeddiSegments = (() => {
  const clean = (s) =>
    s.replace(/<[^>]*>/g, ' ').replace(/\[[^\]]*\]|\([^)]*\)|♪[^♪]*♪?|>>+/g, ' ').replace(/\s+/g, ' ').trim();

  // Cues only have a time for the whole line, so spread the words evenly over it.
  function wordsFromCues(cues) {
    const words = [];
    // (Chinese, Japanese and Thai lines have no spaces and stay whole.)
    for (const { start, end, text } of cues) {
      const parts = clean(text).split(' ').filter(Boolean);
      const total = parts.reduce((n, p) => n + p.length + 1, 0);
      let t = start;
      for (const p of parts) {
        const d = ((end - start) * (p.length + 1)) / total;
        words.push({ text: p, start: t, end: t + d });
        t += d;
      }
    }
    return words;
  }

  function wordsFromJson3(data) {
    const events = (data.events ?? []).filter((e) => e.segs && !e.aAppend);
    if (!events.some((e) => e.segs.some((s) => s.tOffsetMs))) {
      return wordsFromCues(
        events.map((e) => ({
          start: e.tStartMs / 1000,
          end: (e.tStartMs + (e.dDurationMs ?? 2000)) / 1000,
          text: e.segs.map((s) => s.utf8 ?? '').join(''),
        })),
      );
    }
    const words = [];
    for (const e of events) {
      for (const s of e.segs) {
        const text = clean(s.utf8 ?? '');
        if (text) words.push({ text, start: (e.tStartMs + (s.tOffsetMs ?? 0)) / 1000 });
      }
    }
    // Automatic captions give no word end: assume a normal word length, up to the next word.
    words.forEach((w, i) => {
      const next = words[i + 1]?.start ?? Infinity;
      w.end = Math.min(next, w.start + 0.25 + w.text.length * 0.07);
    });
    return words;
  }

  const SENTENCE_END = /[.?!…。？！؟۔।]["'”’»)」』]*$/;
  const UNSPACED = /[\u0e00-\u0e7f\u3040-\u30ff\u3400-\u9fff]/;
  const join = (parts) =>
    parts.reduce((a, b) => a + (UNSPACED.test(a.slice(-1)) && UNSPACED.test(b[0]) ? '' : ' ') + b);

  function build(words) {
    const ends = words.filter((w) => SENTENCE_END.test(w.text)).length;
    const punctuated = ends > words.length / 60;
    const segments = [];
    let cur = [];
    const flush = () => {
      if (!cur.length) return;
      const text = join(cur.map((w) => w.text));
      if (/[\p{L}\p{N}]/u.test(text)) segments.push({ start: cur[0].start, end: cur.at(-1).end, text });
      cur = [];
    };
    words.forEach((w, i) => {
      cur.push(w);
      const next = words[i + 1];
      if (!next) return flush();
      const gap = next.start - w.end;
      const dur = w.end - cur[0].start;
      const n = cur.length;
      if (
        gap > 1 ||
        (SENTENCE_END.test(w.text) && dur > 1.2) ||
        (/[,;:—،؛、，]$/.test(w.text) && dur > 6) ||
        (!punctuated && gap > 0.3 && n >= 6) ||
        n >= (punctuated || UNSPACED.test(w.text) ? 30 : 16) ||
        dur > 11
      ) {
        flush();
      }
    });
    return segments;
  }

  return { wordsFromCues, wordsFromJson3, build };
})();
