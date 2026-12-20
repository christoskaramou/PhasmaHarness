const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Speech, MODELS, VOICES, SPOKEN_NOTE } = require('../src/speech.cjs');
const directAnswer = require('../src/controller/direct-answer.cjs');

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

test('SPOKEN_NOTE instructs bots to emit [voice: off] when asked to turn off voice mode', () => {
  assert.match(SPOKEN_NOTE, /\[voice: off\]/);
  assert.match(SPOKEN_NOTE, /turn off voice mode/i);
});

test('direct-answer quickReply passes voiceModeActive when spoken and stamps endVoice on the saved reply only when spoken', async () => {
  const requests = [];
  const createController = decision => {
    const controller = {
      ...directAnswer,
      busy: 's1',
      stopping: new Set(),
      log: { warn() {} },
      isCoordinator: () => false,
      secondaryPick: () => ({ id: 'sec-1', provider: 'openai', model: 'gpt-4o-mini', label: 'Mini' }),
      resolveWorker: () => ({ label: 'Main Bot', model: 'gpt-5' }),
      liveStatusSummary: () => null,
      rememberDirect: () => {},
      save: () => {},
      changed: () => {},
      settle: () => {},
      smartRouter: {
        complete: async request => {
          requests.push(request);
          return { decision };
        },
      },
    };
    return controller;
  };

  // 1. spoken: true -> prompt includes voiceModeActive: true, endVoice: true stamped on saved agentMessage
  const spokenController = createController({
    kind: 'answer',
    text: 'Turning voice mode off.',
    stop: false,
    effort: 'none',
    when: 'now',
    deliver: 'now',
    drop: [],
    endVoice: true,
  });
  const spokenSession = {
    id: 's1',
    items: [],
    routes: [],
    queue: [],
    tasks: [],
    pendingMessage: { id: 'm1', clientId: 'm1', type: 'userMessage', pending: true, content: [{ type: 'text', text: 'Turn off voice mode.' }] },
  };
  const spokenQuick = await spokenController.quickReply(spokenSession, {
    text: 'Turn off voice mode.',
    images: [],
    fileMessage: null,
    mode: 'auto',
    spoken: true,
    eligible: true,
  });
  assert.equal(spokenQuick.kind, 'answer');
  assert.equal(spokenQuick.endVoice, true);
  assert.equal(requests[0].schema.properties.endVoice.type, 'boolean');
  assert.ok(requests[0].schema.required.includes('endVoice'));
  assert.equal(JSON.parse(requests[0].prompt).voiceModeActive, true);

  spokenController.finishQuickAnswer(spokenSession, { text: 'Turn off voice mode.', clientId: 'm1', quick: spokenQuick, selected: null });
  const spokenReply = spokenSession.items.find(item => item.type === 'agentMessage');
  assert.ok(spokenReply);
  assert.equal(spokenReply.text, 'Turning voice mode off.');
  assert.equal(spokenReply.endVoice, true);

  // 2. spoken: false -> voiceModeActive omitted and endVoice ignored even if model returns endVoice: true
  const typedController = createController({
    kind: 'answer',
    text: 'Okay.',
    stop: false,
    effort: 'none',
    when: 'now',
    deliver: 'now',
    drop: [],
    endVoice: true,
  });
  const typedSession = {
    id: 's2',
    items: [],
    routes: [],
    queue: [],
    tasks: [],
    pendingMessage: { id: 'm2', clientId: 'm2', type: 'userMessage', pending: true, content: [{ type: 'text', text: 'Turn off voice mode.' }] },
  };
  const typedQuick = await typedController.quickReply(typedSession, {
    text: 'Turn off voice mode.',
    images: [],
    fileMessage: null,
    mode: 'auto',
    spoken: false,
    eligible: true,
  });
  assert.equal(typedQuick.kind, 'answer');
  assert.equal(typedQuick.endVoice, false);
  assert.equal(JSON.parse(requests[1].prompt).voiceModeActive, undefined);

  typedController.finishQuickAnswer(typedSession, { text: 'Turn off voice mode.', clientId: 'm2', quick: typedQuick, selected: null });
  const typedReply = typedSession.items.find(item => item.type === 'agentMessage');
  assert.ok(typedReply);
  assert.equal(typedReply.endVoice, undefined);
});
