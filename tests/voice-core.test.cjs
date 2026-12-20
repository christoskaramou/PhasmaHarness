const test = require('node:test');
const assert = require('node:assert/strict');
const { Detector, sentences, vocabulary, unfinished, echo, resamplePcm16, downsampleHalf, wantsVoiceOff } = require('../ui/voice-core.js');

const RATE = 16000;
const tone = (seconds, level) => Int16Array.from({ length: Math.round(RATE * seconds) }, (_, index) => Math.round(Math.sin(index / 8) * level * Math.SQRT2));
const join = (...parts) => Int16Array.from(parts.flatMap(part => [...part]));

// Feeds audio in the worklet's small blocks and collects what the detector reports.
function listen(audio, careful = false) {
  const events = [];
  const detector = new Detector({ onStart: () => events.push('start'), onEnd: pcm => events.push(pcm) });
  for (let at = 0; at < audio.length; at += 43)
    detector.push(audio.subarray(at, at + 43), careful);
  return events;
}

test('an utterance starts when the user talks, keeps the moment before it, and ends after a pause', () => {
  const events = listen(join(tone(1, 40), tone(1, 4000), tone(0.6, 40), tone(1, 4000), tone(1.5, 40)));
  assert.equal(events.filter(event => event === 'start').length, 1, 'a pause under 0.7 s does not cut the utterance');
  assert.equal(events.length, 2);
  const seconds = events[1].length / RATE;
  assert.ok(seconds > 2.6 + 0.3 + 0.2 && seconds < 2.6 + 0.3 + 0.5, `speech with a little quiet on both sides (${seconds} s)`);
});

test('quiet, a click and steady noise are not talking, and a reply being played asks for louder, longer talking', () => {
  assert.deepEqual(listen(tone(3, 40)), []);
  assert.deepEqual(listen(join(tone(1, 40), tone(0.06, 9000), tone(1, 40))), []);
  assert.deepEqual(listen(join(tone(1, 40), tone(1, 650), tone(1, 40)), true), [], 'what is left of the reply in the microphone');
  assert.equal(listen(join(tone(1, 40), tone(1, 4000), tone(2, 40)), true)[0], 'start', 'the user talking over the reply');
  const fan = listen(tone(70, 900));
  assert.ok(fan.length <= 2, 'a fan starts at most one utterance, then counts as the room');
});

const REPLY = `## The idea

Look at [main](src/main.cjs:114) and \`src/Scene/Culling.cpp:142-150\`. It calls \`InterlockedAdd()\` once, e.g. for a wave. Then **stop**!

\`\`\`hlsl
skipped. code
\`\`\`
| a | b |
|---|---|
- First point. Second 🙂 one
1. Do it
See https://x.y/z.html. Κατάλαβες; Ναι.`;

test('a reply is read as a person would say it, without code blocks, tables and Markdown marks', () => {
  assert.deepEqual(sentences(REPLY, true), ['The idea', 'Look at main and Culling.cpp, lines 142 to 150.',
    'It calls Interlocked Add once, e.g. for a wave.', 'Then stop!', 'First point.', 'Second one', '1, Do it', 'See a link.', 'Κατάλαβες; Ναι.']);
  const long = sentences(`${'several words, '.repeat(60)}end.`, true);
  assert.ok(long.length > 1 && long.every(part => part.length <= 300), 'a long sentence is cut into pieces');
  assert.equal(long.join(' ').split('several').length, 61, 'and keeps all of its words');
});

test('while a reply is written, finished sentences come out and never change later', () => {
  const all = sentences(REPLY, true);
  let most = 0;
  for (let length = 0; length <= REPLY.length; length++) {
    const part = sentences(REPLY.slice(0, length), false);
    assert.deepEqual(part, all.slice(0, part.length), REPLY.slice(0, length));
    assert.ok(part.length >= most, 'a sentence is never taken back');
    most = part.length;
  }
  assert.equal(most, all.length - 1, 'only the last sentence waits for the end of the reply');
});

test('the chat\'s own terms are collected, most used first', () => {
  assert.equal(vocabulary(['GTAO calls WaveActiveSum on draw_count.', 'GTAO, then the TLAS']), 'GTAO, WaveActiveSum, draw_count, TLAS');
  assert.ok(vocabulary([Array.from({ length: 200 }, (_, index) => `TermABC${index}`).join(' ')]).length <= 400, 'within what Dictation accepts');
});

test('a sentence that stops halfway waits for more, and a reply heard back is told from the user', () => {
  for (const text of ['Because the', 'It runs on the GPU and.', 'So…', 'Επειδή το'])
    assert.equal(unfinished(text), true, text);
  for (const text of ['I think so.', 'Yes', 'What is it for?', 'Γιατί;'])
    assert.equal(unfinished(text), false, text);
  const said = 'That add runs once for the whole wave, not once for every thread.';
  assert.equal(echo('for the whole wave, not once', said), true);
  assert.equal(echo('Is that for the whole frame or one wave?', said), false);
  assert.equal(echo('whole wave', said), false, 'two words are the user\'s');
});

test('detector ends an utterance after 0.85 s of silence by default without splitting a 0.6 s pause', () => {
  const events = listen(join(tone(1, 40), tone(1, 4000), tone(0.6, 40), tone(1, 4000), tone(0.85, 40)));
  assert.equal(events.filter(event => event === 'start').length, 1, '0.6 s mid-utterance pause stays in one utterance');
  assert.equal(events.length, 2, '0.85 s trailing silence ends the utterance faster than old 1.2 s');
});

test('earlyClause emits a long opening clause early and keeps a strict monotonic prefix invariant', () => {
  const cases = [
    'This opening explanation covers the whole audio pipeline, and then it walks through the second part. Next sentence here.',
    'Here is a longer opening clause ending in a semicolon; the rest of the sentence finishes normally. Final thought!',
    'Sure, I will look through the whole audio pipeline first, and then check the tests. Done.',
    'There are roughly 3,000 samples in that buffer right now, which fits in one frame. Next.',
    'Short opener. Then a much longer second sentence with a comma, which should not split early.',
    'Look at e.g. the streaming voice pipeline right here, and see how fast it responds. Nice.'
  ];

  // Long opening with `, ` or `; ` after >= 35 chars emits early while streaming (`done: false`),
  // whereas default `sentences` without `earlyClause` waits for the full sentence.
  const commaStream = 'This opening explanation covers the whole audio pipeline, and then';
  assert.deepEqual(sentences(commaStream, false, { earlyClause: true }),
    ['This opening explanation covers the whole audio pipeline,']);
  assert.deepEqual(sentences(commaStream, false), []);

  const semiStream = 'Here is a longer opening clause ending in a semicolon; the rest';
  assert.deepEqual(sentences(semiStream, false, { earlyClause: true }),
    ['Here is a longer opening clause ending in a semicolon;']);
  assert.deepEqual(sentences(semiStream, false), []);

  // Does not split formatted numbers like 3,000 or short openers (< 35 chars).
  assert.deepEqual(sentences('There are roughly 3,000 samples in that buffer', false, { earlyClause: true }), []);
  assert.deepEqual(sentences('Sure, I can check that quickly', false, { earlyClause: true }), []);

  // Still splits at `.!?` when a short first sentence finishes before any long comma.
  const shortFirst = 'Short opener. Then a much longer second sentence with a comma, still going';
  assert.deepEqual(sentences(shortFirst, false, { earlyClause: true }), ['Short opener.']);

  // Full character-by-character monotonic prefix invariant check across every case.
  for (const text of cases) {
    const all = sentences(text, true, { earlyClause: true });
    let most = 0;
    for (let k = 0; k <= text.length; k++) {
      const part = sentences(text.slice(0, k), false, { earlyClause: true });
      assert.deepEqual(part, all.slice(0, part.length), text.slice(0, k));
      assert.ok(part.length >= most, 'earlyClause never retracts an emitted chunk');
      most = part.length;
    }
  }
});

test('resamplePcm16 resamples 16 kHz to 24 kHz smoothly and handles edge cases', () => {
  // Linear ramp from 0 to 15900 at 16 kHz -> 24 kHz (160 -> 240 samples)
  const ramp = Int16Array.from({ length: 160 }, (_, i) => i * 100);
  const up = resamplePcm16(ramp, 16000, 24000);
  assert.ok(up instanceof Int16Array);
  assert.equal(up.length, 240);
  assert.equal(up[0], 0);
  assert.equal(up[3], 200); // pos = 3 * 16000 / 24000 = 2 -> ramp[2] = 200
  assert.equal(up[1], Math.round(200 / 3)); // pos = 2/3 -> 67
  for (let i = 1; i < up.length; i++)
    assert.ok(up[i] >= up[i - 1] && up[i] - up[i - 1] <= 100, `smooth ramp at ${i}`);

  // Equal rates returns an Int16Array copy.
  const same = resamplePcm16(ramp, 16000, 16000);
  assert.ok(same instanceof Int16Array && same !== ramp);
  assert.deepEqual(same, ramp);

  // Empty / missing input returns empty Int16Array.
  assert.deepEqual(resamplePcm16(new Int16Array(0), 16000, 24000), new Int16Array(0));
  assert.deepEqual(resamplePcm16(null, 16000, 24000), new Int16Array(0));

  // Clamping out-of-range array-like values to [-32768, 32767].
  const clamped = resamplePcm16([50000, 50000, -50000, -50000], 16000, 24000);
  assert.equal(clamped.length, 6);
  assert.equal(clamped[0], 32767);
  assert.equal(clamped[1], 32767);
  assert.equal(clamped[4], -32768);
  assert.equal(clamped[5], -32768);
});

test('downsampleHalf averages pairs of samples and drops a trailing odd sample', () => {
  const even = downsampleHalf(new Int16Array([100, 200, -100, -300, 32767, 32767]));
  assert.ok(even instanceof Int16Array);
  assert.deepEqual(even, new Int16Array([150, -200, 32767]));

  const odd = downsampleHalf(new Int16Array([10, 20, 30, 41, 9999]));
  assert.equal(odd.length, 2);
  assert.deepEqual(odd, new Int16Array([15, 36]));

  assert.deepEqual(downsampleHalf(new Int16Array([42])), new Int16Array(0));
  assert.deepEqual(downsampleHalf(new Int16Array(0)), new Int16Array(0));
});

test('wantsVoiceOff matches clear standalone voice-off commands and rejects coding or compound prompts', () => {
  const matches = [
    'Okay, can you can you stop the call now?',
    'Turn off voice mode',
    'Turn voice mode off',
    'Stop voice mode',
    'End the call please',
    'Hang up',
    'Stop listening',
    'Κλείσε τη φωνή',
    'Σταμάτα την κλήση',
  ];
  for (const phrase of matches)
    assert.equal(wantsVoiceOff(phrase), true, `expected match: ${phrase}`);

  const rejects = [
    "Fix the bug where turn off voice mode doesn't work",
    'Stop the API call in line 42',
    'Review the last two commits and then turn off voice mode',
    'How does hang up work?',
    '',
    '   ',
    `Please turn off voice mode ${'now '.repeat(25)}`,
    null,
    undefined,
  ];
  for (const phrase of rejects)
    assert.equal(wantsVoiceOff(phrase), false, `expected reject: ${String(phrase)}`);
});

test('pcm-player worklet resamples 24 kHz to 48 kHz smoothly across chunks, drains cleanly, and outputs silence on underrun/flush', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const vm = require('node:vm');
  let PlayerClass = null;
  const posted = [];
  class FakeAudioWorkletProcessor {
    constructor() {
      this.port = {
        onmessage: null,
        postMessage: msg => posted.push({ ...msg }),
      };
    }
  }
  const source = fs.readFileSync(path.join(__dirname, '..', 'ui', 'pcm-player.js'), 'utf8');
  vm.runInNewContext(source, {
    AudioWorkletProcessor: FakeAudioWorkletProcessor,
    registerProcessor: (name, cls) => {
      assert.equal(name, 'pcm-player');
      PlayerClass = cls;
    },
    sampleRate: 48000,
    Float32Array,
    Int16Array,
    Math,
    Number,
  });
  assert.ok(PlayerClass, 'registers pcm-player processor');

  const player = new PlayerClass();
  // Push two chunks of a continuous 24 kHz sine wave (total 4800 samples = 200 ms > 80 ms prebuffer).
  const chunkA = new Int16Array(2400);
  const chunkB = new Int16Array(2400);
  for (let i = 0; i < 4800; i++) {
    const val = Math.round(Math.sin(2 * Math.PI * 440 * i / 24000) * 16000);
    if (i < 2400) chunkA[i] = val;
    else chunkB[i - 2400] = val;
  }
  player.port.onmessage({ data: { type: 'push', pcm: chunkA, sampleRate: 24000 } });
  player.port.onmessage({ data: { type: 'push', pcm: chunkB, sampleRate: 24000 } });
  assert.deepEqual(posted, [{ type: 'state', playing: true }]);

  // Render 100 quanta (12800 frames @ 48 kHz = 266 ms) — should play 200 ms smoothly, then fade cleanly to exact silence.
  const rendered = [];
  for (let q = 0; q < 100; q++) {
    const out = new Float32Array(128);
    player.process([], [[out]]);
    rendered.push(...out);
  }
  // Check continuity across the chunk seam around frame 4800 (zero sudden jump).
  let maxDelta = 0;
  for (let i = 4500; i < 5100; i++) {
    maxDelta = Math.max(maxDelta, Math.abs(rendered[i] - rendered[i - 1]));
  }
  assert.ok(maxDelta < 0.05, `smooth continuity across chunk seam (maxDelta=${maxDelta})`);
  // After draining (~9600 frames + 96-frame fade), remaining frames must be pure silence (never repeating/buzzing).
  for (let i = 10200; i < rendered.length; i++) {
    assert.equal(rendered[i], 0, `pure silence after underrun at frame ${i}`);
  }
  assert.deepEqual(posted.at(-1), { type: 'state', playing: false });

  // Flush mid-playback clears queue and emits playing: false without leaving non-zero buzz.
  posted.length = 0;
  player.port.onmessage({ data: { type: 'push', pcm: chunkA.slice(), sampleRate: 24000 } });
  const mid = new Float32Array(128);
  player.process([], [[mid]]);
  player.port.onmessage({ data: { type: 'flush' } });
  assert.deepEqual(posted.at(-1), { type: 'state', playing: false });
  for (let q = 0; q < 4; q++) {
    const out = new Float32Array(128);
    player.process([], [[out]]);
    if (q === 3) {
      for (const s of out) assert.equal(s, 0, 'silence after flush fade-out');
    }
  }

  // Short clip (< 80 ms prebuffer) starts immediately on drain and finishes cleanly to playing: false.
  posted.length = 0;
  const shortClip = new Int16Array(400);
  for (let i = 0; i < shortClip.length; i++) shortClip[i] = Math.round(Math.sin(2 * Math.PI * 440 * i / 24000) * 16000);
  player.port.onmessage({ data: { type: 'push', pcm: shortClip, sampleRate: 24000 } });
  player.port.onmessage({ data: { type: 'drain' } });
  let sawAudio = false;
  for (let q = 0; q < 20; q++) {
    const out = new Float32Array(128);
    player.process([], [[out]]);
    if (out.some(s => Math.abs(s) > 0.01)) sawAudio = true;
  }
  assert.ok(sawAudio, 'short clip plays on drain without waiting for full 80 ms prebuffer');
  assert.deepEqual(posted.at(-1), { type: 'state', playing: false });
});
