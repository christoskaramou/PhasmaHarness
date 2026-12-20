'use strict';
// Supertonic 3 text-to-speech in its own process (src/speech.cjs forks it): text and a voice in, 44.1 kHz mono 16-bit PCM
// out, on the CPU. Follows the model's reference code (https://github.com/supertone-inc/supertonic, MIT).
const fs = require('node:fs');
const os = require('node:os');
const ort = require('onnxruntime-node');

const SAMPLE_RATE = 44100;
// One latent frame covers 512 samples x 6 (tts.json: base_chunk_size, chunk_compress_factor) and has 24 x 6 values.
const FRAME = 512 * 6;
const LATENT = 144;
// More steps cost time and were no easier to understand (5 and 8 both transcribe word for word, 2026-12-20).
const STEPS = 5;
const SPEED = 1.05;
// Four threads are as fast as eight, and sixteen are slower (i9-14900KS, 2026-12-20).
const OPTIONS = { intraOpNumThreads: Math.max(1, Math.min(4, os.cpus().length - 1)), interOpNumThreads: 1 };

const tensor = (type, data, dims) => new ort.Tensor(type, data, dims);
const floats = (data, dims) => tensor('float32', Float32Array.from(data), dims);
let model = null;

async function load({ files, voices }) {
  const [duration, encoder, estimator, vocoder] = await Promise.all(['duration_predictor', 'text_encoder', 'vector_estimator', 'vocoder']
    .map(name => ort.InferenceSession.create(files[name], OPTIONS)));
  const json = name => JSON.parse(fs.readFileSync(files[name], 'utf8'));
  const styles = Object.fromEntries(voices.map(name => {
    const { style_ttl: ttl, style_dp: dp } = json(name);
    return [name, { ttl: floats(ttl.data.flat(Infinity), ttl.dims), dp: floats(dp.data.flat(Infinity), dp.dims) }];
  }));
  model = { duration, encoder, estimator, vocoder, styles, indexer: json('unicode_indexer') };
  // The first run is slower, so it happens before there is something to say.
  await say({ text: 'Ready.', lang: 'en', voice: voices[0] });
}

// The model's own clean-up: plain quotes and dashes, no symbols it cannot say, and a sentence end.
function prompt(text, lang) {
  const plain = text.replace(/[\u2010-\u2015\u2212]/g, '-').replace(/[\u201c\u201d\u00ab\u00bb]/g, '"').replace(/[\u2018\u2019\u00b4`]/g, "'")
    .normalize('NFKD').replace(/[_[\]|/#\\<>{}~^*]/g, ' ').replace(/@/g, ' at ')
    .replace(/\s+([,.!?;:])/g, '$1').replace(/\s+/g, ' ').trim();
  return `<${lang}>${/[.!?;:,'")]$/.test(plain) ? plain : plain + '.'}</${lang}>`;
}

function noise(length) {
  return Float32Array.from({ length }, () => Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random()));
}

async function say({ text, lang, voice }) {
  const style = model.styles[voice];
  // Characters the model has no id for are left out.
  const ids = Array.from(prompt(text, lang), character => model.indexer[character.codePointAt(0)]).filter(id => id >= 0);
  const text_ids = tensor('int64', BigInt64Array.from(ids, BigInt), [1, ids.length]);
  const text_mask = floats(ids.fill(1), [1, 1, ids.length]);
  const { duration } = await model.duration.run({ text_ids, style_dp: style.dp, text_mask });
  const { text_emb } = await model.encoder.run({ text_ids, style_ttl: style.ttl, text_mask });

  const samples = Math.floor(duration.data[0] / SPEED * SAMPLE_RATE);
  const frames = Math.max(1, Math.ceil(samples / FRAME));
  const latent_mask = floats(new Array(frames).fill(1), [1, 1, frames]);
  const total_step = floats([STEPS], [1]);
  let latent = noise(frames * LATENT);
  for (let step = 0; step < STEPS; step++) {
    const result = await model.estimator.run({ noisy_latent: tensor('float32', latent, [1, LATENT, frames]), text_emb,
      style_ttl: style.ttl, text_mask, latent_mask, total_step, current_step: floats([step], [1]) });
    latent = result.denoised_latent.data;
  }

  const { wav_tts: wave } = await model.vocoder.run({ latent: tensor('float32', latent, [1, LATENT, frames]) });
  return Int16Array.from(wave.data.subarray(0, samples), sample => Math.round(Math.max(-1, Math.min(1, sample)) * 0x7fff));
}

process.on('message', async message => {
  try {
    if (message.type === 'load') {
      await load(message);
      process.send({ type: 'ready', id: message.id });
      return;
    }

    if (message.type === 'say')
      process.send({ type: 'sound', id: message.id, pcm: await say(message), sampleRate: SAMPLE_RATE });
  } catch (error) {
    process.send({ type: 'error', id: message.id, message: String(error?.message || error).slice(0, 500) });
  }
});
