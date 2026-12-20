const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Speech, MODELS, VOICES } = require('../src/speech.cjs');

const model = content => ({ file: `${content}.bin`, url: `https://models.test/${content}.bin`, bytes: Buffer.byteLength(content), sha256: crypto.createHash('sha256').update(content).digest('hex') });
const FILES = { encoder: model('encoder-model'), vocoder: model('the-vocoder-model') };

function fixture(t, options = {}) {
  const directory = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'harness-speech-')), 'voice');
  t.after(() => fs.rmSync(path.dirname(directory), { recursive: true, force: true }));
  const children = [], events = [], fetches = [];
  const speech = new Speech({ modelDirectory: directory, models: FILES, resolve: name => { if (options.engine === false) throw new Error('missing'); return name; },
    fetch: async url => {
      fetches.push(url);
      const body = Buffer.from(options.wrong ? 'tampered' : path.basename(url, '.bin'));
      return new Response(body);
    },
    launch: () => {
      const child = new EventEmitter();
      Object.assign(child, { messages: [], kill: () => child.emit('exit', null) });
      child.send = message => {
        child.messages.push(message);
        setImmediate(() => child.emit('message', message.type === 'load' ? { type: 'ready', id: message.id }
          : message.text.includes('fail') ? { type: 'error', id: message.id, message: 'no sound' }
            : { type: 'sound', id: message.id, pcm: new Int16Array(4), sampleRate: 44100 }));
      };
      children.push(child);
      return child;
    }, ...options.engineOptions });
  speech.on('event', event => events.push(event));
  t.after(() => speech.close());
  return { speech, directory, children, events, fetches };
}

test('the voice downloads once with one percentage, then speaks a sentence in its language', async t => {
  const { speech, children, events, fetches } = fixture(t);
  assert.equal(speech.info().supported, true);
  assert.equal(speech.info().download, '1 MB', 'what the first use still downloads');
  await Promise.all([speech.prepare(), speech.say({ text: 'Look at line 12.', voice: 'M1' })]);
  assert.equal(fetches.length, 2);
  assert.equal(speech.busy, false);
  assert.equal(speech.info().download, undefined);
  const percents = events.map(event => event.percent);
  assert.equal(percents.at(-1), null, 'the percentage ends');
  assert.deepEqual(percents.slice(0, -1), percents.slice(0, -1).toSorted((a, b) => a - b), 'and only grows');
  assert.equal(percents.at(-2), 100);

  const sound = await speech.say({ text: 'Κατάλαβες τι κάνει το wave;', voice: 'F1' });
  assert.deepEqual([sound.pcm.length, sound.sampleRate], [4, 44100]);
  assert.equal(children.length, 1, 'one process holds the model');
  assert.deepEqual(children[0].messages.map(message => [message.type, message.lang]), [['load', undefined], ['say', 'en'], ['say', 'el']]);
});

test('only short text in a known voice reaches the engine, and a failed sentence does not end it', async t => {
  const { speech, children } = fixture(t);
  for (const value of [undefined, { text: '', voice: 'M1' }, { text: 'x'.repeat(601), voice: 'M1' }, { text: 5, voice: 'M1' }])
    await assert.rejects(speech.say(value), /characters at a time/);
  await assert.rejects(speech.say({ text: 'Hello', voice: '../M1' }), /available voice/);
  assert.equal(children.length, 0);
  await assert.rejects(speech.say({ text: 'fail here', voice: 'M1' }), /Speech failed: no sound/);
  assert.equal((await speech.say({ text: 'Hello', voice: 'M1' })).pcm.length, 4);
});

test('a voice file that does not match its checksum is deleted, and the next try downloads it again', async t => {
  const options = { wrong: true };
  const { speech, directory, children } = fixture(t, options);
  await assert.rejects(speech.say({ text: 'Hello', voice: 'M1' }), /checksum|larger than expected/);
  await Promise.allSettled([...speech.downloads.values()]);
  assert.deepEqual(fs.readdirSync(directory), []);
  assert.equal(children.length, 0);
  options.wrong = false;
  assert.equal((await speech.say({ text: 'Hello', voice: 'M1' })).pcm.length, 4);
});

test('the loaded voice is freed after a while without use, and without its library voice mode says so', async t => {
  const { speech, children } = fixture(t, { engineOptions: { idleMs: 20 } });
  await speech.say({ text: 'Hello', voice: 'M1' });
  for (let index = 0; index < 100 && speech.worker; index++)
    await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(speech.worker, null);
  await speech.say({ text: 'Hello again', voice: 'M1' });
  assert.equal(children.length, 2);
  assert.deepEqual(fixture(t, { engine: false }).speech.info(), { supported: false, reason: 'Spoken replies are not available on this system.' });
});

test('packages carry only this platform\'s speech library, and nothing beside the app', () => {
  const { build } = require('../package.json');
  assert.ok(build.files.includes('!node_modules/onnxruntime-node/bin/**'));
  assert.ok(build.files.some(pattern => pattern.startsWith('node_modules/onnxruntime-node/bin/napi-v6/${platform}/${arch}/')));
  // electron-builder turns a platform's own list of exclusions into "everything else", private folders included.
  for (const platform of ['win', 'linux'])
    assert.equal(build[platform].files, undefined, platform);
});

test('every model file is pinned to one revision by size and checksum', () => {
  for (const [name, file] of Object.entries(MODELS)) {
    assert.match(file.url, /^https:\/\/huggingface\.co\/Supertone\/supertonic-3\/resolve\/[a-f0-9]{40}\//, name);
    assert.match(file.sha256, /^[a-f0-9]{64}$/, name);
    assert.ok(file.bytes > 0, name);
  }
  assert.deepEqual(VOICES, ['M1', 'M2', 'M3', 'M4', 'M5', 'F1', 'F2', 'F3']);
});
