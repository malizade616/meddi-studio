// Speech in any language -> text, fully on-device (multilingual Whisper).
import { pipeline, env, Tensor } from '../lib/transformers.mjs';

const lib = (f) => new URL('../lib/' + f, import.meta.url).href;
env.allowLocalModels = false;
env.useWasmCache = false; // extensions may not run code from blob: addresses
env.backends.onnx.wasm.wasmPaths = {
  mjs: lib('ort-wasm-simd-threaded.asyncify.mjs'),
  wasm: lib('ort-wasm-simd-threaded.asyncify.wasm'),
};

let asr = null;
async function load() {
  if (asr) return asr;
  const gpu = await navigator.gpu?.requestAdapter().catch(() => null);
  const strong = gpu?.features.has('shader-f16');
  // The bigger model is much better outside English, but needs a capable graphics chip.
  asr = await pipeline('automatic-speech-recognition', `onnx-community/whisper-${strong ? 'small' : 'base'}`, {
    device: gpu ? 'webgpu' : 'wasm',
    dtype: strong
      ? { encoder_model: 'fp16', decoder_model_merged: 'q4' }
      : gpu
        ? { encoder_model: 'fp32', decoder_model_merged: 'q4' }
        : 'q8',
    progress_callback: (p) => {
      if (p.status === 'progress_total') postMessage({ type: 'progress', what: 'asr', p: p.progress / 100 });
    },
  });
  return asr;
}

// Whisper names the language in its first output token. Scores are carried over from
// earlier pieces so one unclear sentence does not switch the language.
let scores = {};
async function detectLanguage(model, pcm) {
  const { input_features } = await model.processor(pcm);
  const start = model.model.generation_config.decoder_start_token_id;
  const { logits } = await model.model({
    input_features,
    decoder_input_ids: new Tensor('int64', BigInt64Array.of(BigInt(start)), [1, 1]),
  });
  const data = logits.to('float32').data;
  const entries = Object.entries(model.model.generation_config.lang_to_id);
  const max = Math.max(...entries.map(([, id]) => data[id]));
  const sum = entries.reduce((n, [, id]) => n + Math.exp(data[id] - max), 0);
  for (const [token, id] of entries) {
    const lang = token.slice(2, -2);
    const logProb = Math.max(-8, data[id] - max - Math.log(sum));
    scores[lang] = (scores[lang] ?? 0) * 0.7 + logProb;
  }
  return Object.keys(scores).reduce((a, b) => (scores[b] > scores[a] ? b : a));
}

let queue = Promise.resolve();
onmessage = ({ data }) => {
  queue = queue.then(async () => {
    try {
      const model = await load();
      let result = {};
      if (data.type === 'reset') scores = {};
      else if (data.pcm) {
        const language = data.language ?? (await detectLanguage(model, data.pcm));
        const { text } = await model(data.pcm, { language, task: 'transcribe', max_new_tokens: 160 });
        result = { text, language };
      }
      postMessage({ type: 'done', id: data.id, ...result });
    } catch (e) {
      postMessage({ type: 'error', id: data.id, error: String(e?.message ?? e) });
    }
  });
};
