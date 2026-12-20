'use strict';
// A speech engine on this computer (src/dictation.cjs listens, src/speech.cjs speaks): its model files, downloaded once
// and checked against pinned SHA-256 sums, and one worker process that holds the loaded model while it is in use.
const { EventEmitter } = require('node:events');
const { fork } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { gameEnvironment } = require('./artifacts.cjs');

class LocalEngine extends EventEmitter {
  // name: what its errors call it. models: name -> { file, bytes, sha256, url }.
  constructor({ name, models, workerFile, modelDirectory = null, fetch = globalThis.fetch, launch = fork,
    resolve = require.resolve, idleMs = 10 * 60000 }) {
    super();
    Object.assign(this, { name, models, workerFile, modelDirectory, fetch, launch, resolve, idleMs });
    this.closed = false;
    this.worker = null;
    this.ready = null;
    this.queue = Promise.resolve();
    this.downloads = new Map();
    this.abort = new AbortController();
  }

  // For the subclass: whether the loaded model is still needed, and what to show while a model file downloads (received
  // is null once that download ended).
  get inUse() { return false; }
  downloading(_name, _received) {}

  modelPath(name) { return path.join(this.modelDirectory, this.models[name].file); }

  modelPresent(name) {
    try {
      return fs.statSync(this.modelPath(name)).size === this.models[name].bytes;
    } catch {
      return false;
    }
  }

  // One request at a time, so a model switch never releases a context that is working.
  request(message) {
    const run = this.queue.then(() => this.send(message));
    this.queue = run.catch(() => {});
    return run;
  }

  send(message) {
    if (this.closed)
      return Promise.reject(new Error(`${this.name} is closed.`));

    const worker = this.startWorker();
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      worker.pending.set(id, { resolve, reject });
      worker.child.send({ ...message, id });
    });
  }

  startWorker() {
    if (this.worker)
      return this.worker;

    clearTimeout(this.idleTimer);
    const child = this.launch(this.workerFile, [], { windowsHide: true, env: { ...gameEnvironment(), ELECTRON_RUN_AS_NODE: '1' },
      serialization: 'advanced', stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    const worker = { child, pending: new Map(), stderr: '' };
    child.stderr?.on('data', chunk => { worker.stderr = (worker.stderr + chunk).slice(-2000); });
    child.on('message', message => {
      const entry = worker.pending.get(message?.id);
      if (!entry)
        return;

      worker.pending.delete(message.id);
      if (message.type === 'error')
        entry.reject(new Error(`${this.name} failed: ${message.message}`));
      else
        entry.resolve(message);
    });
    child.once('exit', () => {
      if (this.worker === worker) {
        this.worker = null;
        this.ready = null;
      }
      for (const entry of worker.pending.values())
        entry.reject(new Error(`The ${this.name.toLowerCase()} engine stopped unexpectedly.` + (worker.stderr ? ` ${worker.stderr.trim().slice(-300)}` : '')));
    });
    this.worker = worker;
    return worker;
  }

  stopWorker() {
    clearTimeout(this.idleTimer);
    this.worker?.child.kill();
    this.worker = null;
    this.ready = null;
  }

  // The model stays loaded for a while after use, then frees its memory.
  idleSoon() {
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (!this.inUse)
        this.stopWorker();
    }, this.idleMs);
    this.idleTimer.unref?.();
  }

  ensureModel(name) {
    if (this.modelPresent(name))
      return Promise.resolve(this.modelPath(name));
    if (!this.downloads.has(name)) {
      const download = this.download(name).finally(() => this.downloads.delete(name));
      this.downloads.set(name, download);
    }
    return this.downloads.get(name);
  }

  // Streams to a .part file while hashing, then renames only when size and SHA-256 match the pinned model.
  async download(name) {
    const model = this.models[name];
    const target = this.modelPath(name);
    const partial = target + '.part';
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const response = await this.fetch(model.url, { signal: this.abort.signal });
    if (!response.ok || !response.body)
      throw new Error(`The speech model could not be downloaded (HTTP ${response.status}).`);

    const hash = crypto.createHash('sha256');
    const output = fs.createWriteStream(partial);
    let received = 0;
    try {
      for await (const chunk of Readable.fromWeb(response.body)) {
        hash.update(chunk);
        received += chunk.length;
        if (received > model.bytes)
          throw new Error('The speech model download is larger than expected.');
        if (!output.write(chunk))
          await new Promise(resolve => output.once('drain', resolve));
        this.downloading(name, received);
      }
      await new Promise((resolve, reject) => output.end(error => (error ? reject(error) : resolve())));
      if (received !== model.bytes || hash.digest('hex') !== model.sha256)
        throw new Error('The speech model download did not match its checksum, so it was deleted.');
      fs.renameSync(partial, target);
      return target;
    } catch (error) {
      output.destroy();
      fs.rmSync(partial, { force: true });
      throw error;
    } finally {
      this.downloading(name, null);
    }
  }

  async close() {
    this.closed = true;
    this.abort.abort();
    this.stopWorker();
    await Promise.allSettled([...this.downloads.values()]);
  }
}

module.exports = { LocalEngine };
