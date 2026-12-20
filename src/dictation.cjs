'use strict';
// Local dictation with Whisper: the renderer records 16 kHz mono 16-bit PCM while the user speaks; on Stop it hands the
// audio here, and a worker process (src/whisper-worker.cjs) transcribes it on the GPU when there is one, else the CPU.
// Nothing leaves the device but the one-time model download from Hugging Face, checked against pinned SHA-256 sums.
// A live recording (voice mode, ui/voice.js) stays open instead and hands over one utterance after another. A phone's voice
// mode has no recording here at all: its utterances arrive through browser access (hear).
const path = require('node:path');
const { LocalEngine } = require('./local-engine.cjs');

const SAMPLE_RATE = 16000;
const MAX_SECONDS = 5 * 60;
const MAX_BYTES = SAMPLE_RATE * 2 * MAX_SECONDS;
// base runs everywhere; small is clearly better (Greek included) and only fast on a GPU, so only GPUs download it.
const MODEL_URL = file => `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${file}`;
const MODELS = {
  base: { file: 'ggml-base-q5_1.bin', url: MODEL_URL('ggml-base-q5_1.bin'), bytes: 59707625, sha256: '422f1ae452ade6f30a004d7e5c6a43195e4433bc370bf23fac9cc591f01a8898' },
  small: { file: 'ggml-small-q5_1.bin', url: MODEL_URL('ggml-small-q5_1.bin'), bytes: 190085487, sha256: 'ae85e4a935d7a567bd102fe55afc16bb595bdb618e11b2fc7591bc08120411bb' },
};
const LANGUAGES = ['auto', 'en', 'el'];
// The chat's own terms, as a hint for spelling them (Whisper keeps the last 224 tokens of a prompt).
const MAX_WORDS = 400;

// Speech, not silence or room noise: at least half a second, with a fifth of a second of 20 ms frames above about
// -36 dBFS. Whisper turns near-silence into "[BLANK_AUDIO]" or invented words, and noise can take a minute on the CPU.
// shortcut: fixed thresholds from a TTS clip and generated noise, tune them if quiet speakers lose words.
function voiced(pcm) {
  if (pcm.length < SAMPLE_RATE / 2)
    return false;

  let frames = 0;
  for (let start = 0; start + 320 <= pcm.length; start += 320) {
    let sum = 0;
    for (let index = start; index < start + 320; index++)
      sum += pcm[index] * pcm[index];
    if (Math.sqrt(sum / 320) > 500)
      frames++;
  }
  return frames >= 10;
}

// Whisper's tags ("[BLANK_AUDIO]", "(music)") go, and a result with no Latin or Greek letters is noise.
function cleanText(text) {
  const stripped = String(text || '').replace(/\[[^\]]*\]|\([^()]{0,40}\)|\*[^*]{0,40}\*/g, ' ').replace(/\s+/g, ' ').trim();
  return /[A-Za-zÀ-ɏͰ-Ͽἀ-῿]/.test(stripped) ? stripped : '';
}

// Electron's microphone: only the app's own page, audio only, while a dictation it started is recording.
function microphoneAllowed({ permission, mediaTypes = [], url, rendererURL, fromWindow, recording }) {
  return permission === 'media' && !!fromWindow && url === rendererURL && !!recording &&
    mediaTypes.length > 0 && mediaTypes.every(type => type === 'audio');
}

class Dictation extends LocalEngine {
  constructor({ platform = process.platform, arch = process.arch, stopMs = 5000, maxMs = MAX_SECONDS * 1000, language = 'auto', ...engine } = {}) {
    super({ name: 'Dictation', models: MODELS, workerFile: path.join(__dirname, 'whisper-worker.cjs'), ...engine });
    Object.assign(this, { platform, arch, stopMs, maxMs, language });
    this.record = null;
    this.progress = null;
  }

  get busy() { return !!this.record || this.downloads.size > 0; }
  get recording() { return this.record?.state === 'listening'; }
  get live() { return !!this.record?.live; }
  get inUse() { return !!this.record; }

  snapshot() {
    const record = this.record;
    const progress = this.progress ? { progress: this.progress } : {};
    return record ? { id: record.id, sessionId: record.sessionId, state: record.state, error: record.error || null, ...progress } : { state: 'idle', ...progress };
  }

  event(type, value = {}) { this.emit('event', { ...this.snapshot(), type, ...value }); }

  engine() {
    for (const name of [`@fugood/node-whisper-${this.platform}-${this.arch}-vulkan`, `@fugood/node-whisper-${this.platform}-${this.arch}`]) {
      try {
        return this.resolve(name);
      } catch { /* the next build */ }
    }
    return null;
  }

  checkAvailable() {
    if (this.closed)
      throw new Error('Dictation is closed.');
    if (!this.modelDirectory || !this.engine())
      throw new Error('Local dictation is not available on this system.');
  }

  async info() {
    if (!this.modelDirectory || !this.engine())
      return { supported: false, reason: 'Local dictation is not available on this system.' };
    if (this.closed)
      return { supported: false, reason: 'Dictation is closed.' };

    const firstUse = !this.modelPresent('base') && !this.modelPresent('small');
    return { supported: true, language: 'Greek and English, detected each time', firstUse,
      ...(firstUse ? { download: `${Math.round(this.models.base.bytes / 1e6)} MB` } : {}) };
  }

  // Opens a recording for the renderer and warms the model meanwhile, so the GPU warm-up overlaps the speaking. A live one
  // has no time limit: it listens until it is stopped.
  start({ id, sessionId, live = false }) {
    this.checkAvailable();
    if (this.record)
      throw new Error('Finish the current dictation before starting another.');
    if (!/^[a-f0-9-]{36}$/.test(id) || typeof sessionId !== 'string' || !sessionId)
      throw new Error('Choose a valid dictation and chat identity.');

    const record = { id, sessionId, live: live === true, state: 'listening', sequence: 0, error: null };
    this.record = record;
    if (!record.live) {
      record.limit = setTimeout(() => this.stop(id), this.maxMs + this.stopMs);
      record.limit.unref?.();
    }
    this.prepare().catch(error => {
      if (this.record === record && !record.error) {
        record.error = error.message;
        this.event('state');
      }
    });
    this.event('state');
    return this.snapshot();
  }

  // Audio from a page, checked here before anything reaches native code. `words` are terms to expect.
  utterance(data, { words = '', language = this.language } = {}) {
    const bytes = ArrayBuffer.isView(data) ? data : data instanceof ArrayBuffer ? new Uint8Array(data) : null;
    if (!bytes || bytes.byteLength % 2 || bytes.byteLength > MAX_BYTES)
      throw new Error('The recording is not valid audio or is longer than five minutes.');
    if (typeof words !== 'string' || words.length > MAX_WORDS || /[\x00-\x1f]/.test(words))
      throw new Error('The expected words are not valid text.');
    if (!LANGUAGES.includes(language))
      throw new Error('Choose English, Greek or both.');

    return { pcm: new Int16Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)), language, words };
  }

  // One utterance of a phone's voice mode. It opens no recording, so a phone that loses its connection leaves nothing
  // behind, and dictation on this computer stays free.
  async hear(data, options) {
    this.checkAvailable();
    try {
      return { text: await this.words(this.utterance(data, options)) };
    } finally {
      this.idleSoon();
    }
  }

  // Loads the model while the user of a phone starts talking.
  async warm() {
    this.checkAvailable();
    await this.prepare();
    this.idleSoon();
  }

  // The renderer's audio for the open recording. A live recording returns the words of this utterance and stays open.
  async transcribe(id, data, options) {
    const record = this.record;
    if (!record || record.id !== id || !['listening', 'stopping'].includes(record.state))
      throw new Error('Choose the current dictation.');

    const utterance = this.utterance(data, options);
    if (record.live)
      return { id, sessionId: record.sessionId, state: record.state, text: await this.words(utterance) };

    record.state = 'transcribing';
    clearTimeout(record.stopTimer);
    this.event('state');
    try {
      const text = await this.words(utterance);
      if (text && this.record === record)
        this.event('text', { text, sequence: ++record.sequence });
    } catch (error) {
      record.error = error.message;
      this.event('state');
    } finally {
      this.finish(record);
      this.idleSoon();
    }
    return { id, sessionId: record.sessionId, state: 'idle', error: record.error };
  }

  // The terms go in as an English sentence: a bare list costs the punctuation, and with Greek speech it bends the words
  // towards English (measured 2026-12-20), so only English gets it.
  async words({ pcm, language, words }) {
    if (!voiced(pcm))
      return '';

    await this.prepare();
    const result = await this.request({ type: 'transcribe', pcm, language,
      ...(words && language === 'en' ? { prompt: `We are talking about ${words}.` } : {}) });
    return cleanText(result.text);
  }

  // Asks the renderer to send what it recorded ("stopping"); with no audio in time, or with `discard`, the recording
  // ends without words.
  stop(id, { discard = false } = {}) {
    const record = this.record;
    if (!record || (id && id !== record.id) || record.state === 'transcribing')
      return Promise.resolve(this.snapshot());

    if (discard) {
      this.finish(record);
      return Promise.resolve(this.snapshot());
    }

    if (record.state === 'listening') {
      record.state = 'stopping';
      record.stopTimer = setTimeout(() => this.finish(record), this.stopMs);
      record.stopTimer.unref?.();
      this.event('state');
    }
    return Promise.resolve(this.snapshot());
  }

  finish(record) {
    clearTimeout(record.limit);
    clearTimeout(record.stopTimer);
    if (this.record !== record)
      return;

    record.state = 'idle';
    this.event('state');
    this.record = null;
    if (record.live)
      this.idleSoon();
  }

  // The worker with the best model this machine can run fast: small on a GPU, else base. A machine with a GPU starts on
  // base the first time and switches to small once it is downloaded.
  prepare() {
    if (this.ready)
      return this.ready;

    this.ready = (async () => {
      const small = this.modelPresent('small');
      const first = await this.load(small ? this.modelPath('small') : await this.ensureModel('base'));
      if (first.gpu && !small)
        this.ensureModel('small').then(file => this.load(file)).catch(() => { /* base keeps working */ });
      if (!first.gpu && small)
        await this.load(await this.ensureModel('base'));
    })();
    this.ready.catch(() => {
      this.ready = null;
      this.stopWorker();
    });
    return this.ready;
  }

  load(filePath) { return this.request({ type: 'load', filePath }); }

  downloading(name, received) {
    if (name !== 'base' || (received === null && !this.progress))
      return;

    const percent = received === null ? null : Math.floor(received / this.models.base.bytes * 100);
    if (percent === this.progress?.percent)
      return;

    this.progress = percent === null ? null : { model: name, percent };
    this.event('state');
  }

  async close() {
    if (this.record)
      this.finish(this.record);
    await super.close();
  }
}

module.exports = { Dictation, MODELS, voiced, cleanText, microphoneAllowed };
