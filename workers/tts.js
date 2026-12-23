// Text -> speech, fully on-device (Piper voice + espeak-ng phonemes).
import * as ort from '../lib/ort.webgpu.min.mjs';
import { pipeline, env } from '../lib/transformers.mjs';
import createPiperPhonemize from '../lib/piper_phonemize.mjs';

const lib = (f) => new URL('../lib/' + f, import.meta.url).href;
ort.env.wasm.wasmPaths = {
  mjs: lib('ort-wasm-simd-threaded.asyncify.mjs'),
  wasm: lib('ort-wasm-simd-threaded.asyncify.wasm'),
};
ort.env.wasm.numThreads = self.crossOriginIsolated ? 4 : 1;

env.allowLocalModels = false;
env.useWasmCache = false; // extensions may not run code from blob: addresses
env.backends.onnx.wasm.wasmPaths = ort.env.wasm.wasmPaths;

const VOICE_BASE = 'https://huggingface.co/rhasspy/piper-voices/resolve/main/';
// 'sv_SE-nst' -> .../sv/sv_SE/nst/medium/sv_SE-nst-medium.onnx
const voiceUrl = (v) => {
  const [locale, name] = v.split('-');
  return `${VOICE_BASE}${locale.slice(0, 2)}/${locale}/${name}/medium/${v}-medium.onnx`;
};

let current = null; // { voice, session, config }
let espeakData = null;

async function cached(url, onProgress) {
  const cache = await caches.open('meddi-voices');
  const hit = await cache.match(url);
  if (hit) return hit.arrayBuffer();
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Voice download failed (HTTP ${res.status})`);
  const total = Number(res.headers.get('content-length')) || 0;
  const chunks = [];
  let got = 0;
  for (const reader = res.body.getReader(); ;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    if (total) onProgress?.(got / total);
  }
  const blob = new Blob(chunks);
  await cache.put(url, new Response(blob));
  return blob.arrayBuffer();
}

async function load(voice) {
  if (current?.voice === voice) return current;
  const url = voiceUrl(voice);
  const config = JSON.parse(new TextDecoder().decode(await cached(url + '.json')));
  const model = await cached(url, (p) => postMessage({ type: 'progress', what: 'voice', p }));
  const session = await ort.InferenceSession.create(model, { executionProviders: ['wasm'] });
  await current?.session.release();
  current = { voice, session, config };
  if (config.espeak.voice === 'ar') await loadVowels();
  return current;
}

// Arabic is written without most vowels; a small model adds them so the voice can say them.
let vowels = null;
const loadVowels = () =>
  (vowels ??= pipeline('text2text-generation', 'onnx-community/arabic-tashkeel-flan-t5-small-ONNX', {
    dtype: 'q8',
    device: 'wasm',
  }).catch((e) => {
    vowels = null; // try again next time
    throw e;
  }));
async function addVowels(text) {
  const [{ generated_text }] = await (await loadVowels())(text, { max_new_tokens: 400 });
  // If the model lost part of the sentence, the plain text is the safer choice.
  const letters = (s) => s.replace(/[^\u0621-\u064a]/g, '').length;
  return letters(generated_text) > letters(text) * 0.8 ? generated_text : text;
}

async function phonemize(text, language) {
  espeakData ??= await (await fetch(lib('piper_phonemize.data'))).arrayBuffer();
  const out = [];
  const errors = [];
  // The espeak program is written to run once per instance, so make a new one each time.
  const mod = await createPiperPhonemize({
    print: (l) => out.push(l),
    printErr: (l) => errors.push(l),
    locateFile: lib,
    getPreloadedPackage: () => espeakData,
  });
  mod.callMain(['-l', language, '--input', JSON.stringify([{ text }]), '--espeak_data', '/espeak-ng-data']);
  if (!out.length) throw new Error('phonemizer: ' + errors.join(' '));
  return out.flatMap((l) => JSON.parse(l).phonemes);
}

// espeak marks a switch of language inside the text like "(en)"; drop the marks.
const cleanPhonemes = (list) => Array.from(list.join('').replace(/\([a-z-]+\)/g, ''));

function toIds(phonemes, map) {
  const ids = [...map['^'], ...map['_']];
  for (const p of phonemes) if (map[p]) ids.push(...map[p], ...map['_']);
  ids.push(...map['$']);
  return ids;
}

async function run({ session, config }, ids, lengthScale) {
  const { noise_scale, length_scale, noise_w } = config.inference;
  const out = await session.run({
    input: new ort.Tensor('int64', BigInt64Array.from(ids, BigInt), [1, ids.length]),
    input_lengths: new ort.Tensor('int64', BigInt64Array.of(BigInt(ids.length)), [1]),
    scales: new ort.Tensor('float32', Float32Array.of(noise_scale, length_scale * lengthScale, noise_w), [3]),
  });
  return Float32Array.from(out.output.data);
}

function trimSilence(pcm) {
  let a = 0;
  let b = pcm.length;
  while (a < b && Math.abs(pcm[a]) < 0.008) a++;
  while (b > a && Math.abs(pcm[b - 1]) < 0.008) b--;
  return pcm.slice(Math.max(0, a - 400), Math.min(pcm.length, b + 800));
}

// fit = seconds available. Speech is regenerated faster (same pitch) when too long.
async function speak({ text, voice, fit }) {
  const v = await load(voice);
  const language = v.config.espeak.voice;
  if (language === 'ar') text = await addVowels(text);
  const maxSpeed = language === 'ar' ? 1.8 : 1.5; // the Arabic voice is a slow speaker
  const phonemes = cleanPhonemes(await phonemize(text, language));
  const ids = toIds(phonemes, v.config.phoneme_id_map);
  const rate = v.config.audio.sample_rate;
  let pcm = trimSilence(await run(v, ids, 1));
  const natural = pcm.length / rate;
  if (fit && natural > fit * 1.05) {
    pcm = trimSilence(await run(v, ids, Math.max(1 / maxSpeed, fit / natural)));
  }
  return { pcm, rate, natural, phonemes: phonemes.join('') };
}

let queue = Promise.resolve();
onmessage = ({ data }) => {
  queue = queue.then(async () => {
    try {
      const result = data.type === 'load' ? (await load(data.voice), {}) : await speak(data);
      postMessage({ type: 'done', id: data.id, ...result }, result.pcm ? [result.pcm.buffer] : []);
    } catch (e) {
      postMessage({ type: 'error', id: data.id, error: String(e?.message ?? e) });
    }
  });
};
