'use strict';
// Spoken replies (voice mode, ui/voice.js): Supertonic 3 turns one sentence at a time into sound in a worker process
// (src/speech-worker.cjs). Nothing leaves the device but the one-time model download from Hugging Face.
const path = require('node:path');
const { LocalEngine } = require('./local-engine.cjs');

const REVISION = '3cadd1ee6394adea1bd021217a0e650ede09a323';
const file = (source, bytes, sha256) => ({ file: path.basename(source), bytes, sha256,
  url: `https://huggingface.co/Supertone/supertonic-3/resolve/${REVISION}/${source}` });
const MODELS = {
  duration_predictor: file('onnx/duration_predictor.onnx', 3700147, 'c3eb91414d5ff8a7a239b7fe9e34e7e2bf8a8140d8375ffb14718b1c639325db'),
  text_encoder: file('onnx/text_encoder.onnx', 36416150, 'c7befd5ea8c3119769e8a6c1486c4edc6a3bc8365c67621c881bbb774b9902ff'),
  vector_estimator: file('onnx/vector_estimator.onnx', 256534781, '883ac868ea0275ef0e991524dc64f16b3c0376efd7c320af6b53f5b780d7c61c'),
  vocoder: file('onnx/vocoder.onnx', 101424195, '085de76dd8e8d5836d6ca66826601f615939218f90e519f70ee8a36ed2a4c4ba'),
  unicode_indexer: file('onnx/unicode_indexer.json', 277676, '9bf7346e43883a81f8645c81224f786d43c5b57f3641f6e7671a7d6c493cb24f'),
  M1: file('voice_styles/M1.json', 291748, 'e35604687f5d23694b8e91593a93eec0e4eca6c0b02bb8ed69139ab2ea6b0a5b'),
  M2: file('voice_styles/M2.json', 292055, 'b76cbf62bac707c710cf0ae5aba5e31eea1a6339a9734bfae33ab98499534a50'),
  M3: file('voice_styles/M3.json', 290198, 'ea1ac35ccb91b0d7ecad533a2fbd0eec10c91513d8951e3b25fbba99954e159b'),
  M4: file('voice_styles/M4.json', 291522, 'ca8eefad4fcd989c9379032ff3e50738adc547eeb5e221b82593a6d7b3bac303'),
  M5: file('voice_styles/M5.json', 291469, 'dd22b92740314321f8ae11c5e87f8dd60d060f15dd3a632b5adf77f471f77af2'),
  F1: file('voice_styles/F1.json', 292046, 'bbdec6ee00231c2c742ad05483df5334cab3b52fda3ba38e6a07059c4563dbc2'),
  F2: file('voice_styles/F2.json', 292423, '7c722c6a72707b1a77f035d67f0d1351ba187738e06f7683e8c72b1df3477fc6'),
  F3: file('voice_styles/F3.json', 290794, '12f6ef2573baa2defa1128069cb59f203e3ab67c92af77b42df8a0e3a2f7c6ab'),
};
const VOICES = Object.keys(MODELS).filter(name => /^[MF]\d$/.test(name));
const MAX_TEXT = 600;
// Goes to the bot, unseen in the chat, with each message sent while voice mode is on (`spoken`, controller.send).
const SPOKEN_NOTE = '[Harness: the user is in a live voice conversation with you. They may have spoken this message, so it can contain ' +
  'misheard words: go by the likely meaning, and ask when a doubt matters. Your reply is read aloud. Answer the way a person talks, in the ' +
  'language they use: a few short, plain sentences, the point first. Read aloud, tables, code blocks, links and long lists are skipped or ' +
  'make no sense, so use them only for something they should look at on screen, and say what to look at.' +
  ' If the user asks to turn off voice mode, stop listening, hang up, or end the voice call, put [voice: off] on its own line at the very end of your reply (Harness hides this line and turns voice mode off after reading your reply).]\n\n';

class Speech extends LocalEngine {
  constructor(engine = {}) {
    super({ name: 'Speech', models: MODELS, workerFile: path.join(__dirname, 'speech-worker.cjs'), ...engine });
    this.received = new Map();
    this.percent = null;
  }

  get busy() { return this.downloads.size > 0; }
  get missing() { return Object.keys(this.models).filter(name => !this.modelPresent(name)); }

  info() {
    let reason = null;
    try {
      this.resolve('onnxruntime-node');
    } catch {
      reason = 'Spoken replies are not available on this system.';
    }
    if (!this.modelDirectory || this.closed)
      reason = 'Spoken replies are not available.';
    if (reason)
      return { supported: false, reason };

    const bytes = this.missing.reduce((sum, name) => sum + this.models[name].bytes, 0);
    return { supported: true, voices: VOICES, ...(bytes ? { download: `${Math.ceil(bytes / 1e6)} MB` } : {}) };
  }

  // One percentage for all the files this download started with.
  downloading(name, received) {
    if (received !== null)
      this.received.set(name, received);

    let percent = null;
    if (received !== null || this.downloads.size > 1) {
      const names = [...this.received.keys(), ...[...this.downloads.keys()].filter(other => !this.received.has(other))];
      const total = names.reduce((sum, other) => sum + this.models[other].bytes, 0);
      percent = Math.floor([...this.received.values()].reduce((sum, bytes) => sum + bytes, 0) / total * 100);
    } else {
      this.received.clear();
    }
    if (percent === this.percent)
      return;

    this.percent = percent;
    this.emit('event', { type: 'speech', percent });
  }

  // Downloads what is missing and loads the model, so the first sentence does not wait for it.
  prepare() {
    if (this.ready)
      return this.ready;

    this.ready = (async () => {
      const files = await Promise.all(Object.keys(this.models).map(async name => [name, await this.ensureModel(name)]));
      await this.request({ type: 'load', files: Object.fromEntries(files), voices: VOICES });
    })();
    this.ready.catch(() => {
      this.ready = null;
      this.stopWorker();
    });
    this.idleSoon();
    return this.ready;
  }

  // One sentence as 16-bit mono PCM.
  async say({ text, voice } = {}) {
    if (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT)
      throw new Error(`Speak up to ${MAX_TEXT} characters at a time.`);
    if (!VOICES.includes(voice))
      throw new Error('Choose an available voice.');

    await this.prepare();
    const lang = /[\u0370-\u03ff\u1f00-\u1fff]/.test(text) ? 'el' : 'en';
    const { pcm, sampleRate } = await this.request({ type: 'say', text, lang, voice });
    this.idleSoon();
    return { pcm, sampleRate };
  }
}

module.exports = { Speech, MODELS, VOICES, SPOKEN_NOTE };
