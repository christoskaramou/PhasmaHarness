const test = require('node:test');
const assert = require('node:assert/strict');
const { usageMeterNote } = require('../src/controller/usage-meter.cjs');

test('meter reports context, last turn tokens, time and cost', () => {
  const note = usageMeterNote({
    usage: { last: { inputTokens: 80000, outputTokens: 2400, totalTokens: 82400 }, modelContextWindow: 200000 },
    routes: [{ at: 1000, endedAt: 193000, turnUsage: { inputTokens: 1200000, cachedInputTokens: 1100000, outputTokens: 8300 }, providerEstimateUsd: 0.4234 }],
  });
  assert.equal(note, '[Harness meter: context 82,400 of 200,000 tokens (41%); last turn 1,200,000 input (1,100,000 cached), 8,300 output, 3m 12s, ~$0.42 provider estimate.]\n\n');
});

test('meter leaves out unknown numbers and is empty before any turn', () => {
  assert.equal(usageMeterNote({ usage: {}, routes: [] }), '');
  assert.equal(usageMeterNote({ routes: [{ at: 0 }] }), '');
  // Cursor reports no usage: only the time is known.
  assert.equal(usageMeterNote({ usage: { incomplete: true }, routes: [{ at: 0, endedAt: 4000 }] }), '[Harness meter: last turn 4s.]\n\n');
  assert.equal(usageMeterNote({ usage: { last: { inputTokens: 10, outputTokens: 5 } }, routes: [{ at: 0, endedAt: 1000, turnUsage: { inputTokens: 10, cachedInputTokens: null, outputTokens: 5 } }] }),
    '[Harness meter: last turn 10 input, 5 output, 1s.]\n\n');
});
