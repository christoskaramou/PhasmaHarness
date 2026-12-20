const { test } = require('node:test');
const assert = require('node:assert/strict');
const { registerRunnerCommands, assertRunnerOpen } = require('../src/runner-commands.cjs');
const { REMOTE_METHODS } = require('../src/remote.cjs');
const image = 'data:image/png;base64,YQ==';

function fixture(normalizeImage = async value => value) {
  const commands = new Map(), sent = [], stopped = [];
  const worker = { send: value => { sent.push(value); return { saved: true }; } };
  const agents = { closing: false, owner: () => worker, profile: () => null, isSubBot: () => false,
    sync() {}, stop: id => { stopped.push(id); }, snapshot: () => ({ kept: true }) };
  const runner = { agents, controller: {}, updater: { state: { status: 'idle' } } };
  registerRunnerCommands((name, handler) => {
    assert.equal(commands.has(name), false, name); commands.set(name, handler);
  }, { runner, normalizeImage });
  const call = (name, ...args) => { assertRunnerOpen(agents, name); return commands.get(name)(...args); };
  return { commands, sent, stopped, runner, agents, call };
}

test('shared runner commands cover browser operations without importing desktop dependencies', () => {
  const { commands } = fixture();
  const transport = new Set(['artifactDownload', 'answerConfirmation', 'appInfo', 'runnerInfo']);
  for (const method of REMOTE_METHODS) assert.ok(commands.has(method) || transport.has(method), method);
  assert.ok(!commands.has('providerKey'));
  assert.ok(!commands.has('remoteInfo'));
});

test('image and attachment validation precedes submission and keeps message metadata under Harness control', async () => {
  let inspected = 0;
  const f = fixture(async () => { inspected++; throw new Error('Invalid image.'); });
  for (const message of [null, [], { id: 'chat', fileMessage: 'forged' }, { id: 'chat', images: Array(5).fill(image) },
    { id: 'chat', images: ['file:///private'] }, { id: 'chat', images: ['x'.repeat(12 * 1024 * 1024 + 1)] }])
    await assert.rejects(f.call('send', message));
  assert.equal(inspected, 0);
  await assert.rejects(f.call('send', { id: 'chat', text: 'image', images: [image] }), /Invalid image/);
  assert.equal(inspected, 1);
  assert.deepEqual(f.sent, []);
});

test('shared model discovery exposes native metadata and rejects unknown provider IDs', async () => {
  const f = fixture(), c = f.runner.controller;
  c.nativeCLIs = new Map([['native:muse', { models: [{ model: 'muse-fixture', label: 'Fixture Muse' }] }]]);
  c.models = [{ model: 'codex-fixture' }]; c.cursor = { models: [{ id: 'cursor-fixture' }] }; c.claude = { models: [{ id: 'claude-cli:claude-fixture', model: 'claude-fixture', label: 'claude-fixture' }] };
  c.data = { settings: { providers: [{ id: 'configured-api' }] } };
  c.providers = { models: async id => { assert.equal(id, 'configured-api'); return ['api-fixture']; } };
  for (const [id, model] of [['native:muse', 'muse-fixture'], ['codex', 'codex-fixture'], ['cursor-cli', 'cursor-fixture'], ['claude-cli', 'claude-fixture'], ['configured-api', 'api-fixture']])
    assert.equal((await f.call('providerModels', id))[0].id, model);
  for (const id of ['__proto__', 'unknown', {}, null]) await assert.rejects(f.call('providerModels', id), /Unknown provider/);
});

test('Stop cancels only matching image preparation and cannot admit it after validation completes', async () => {
  const pending = [];
  const f = fixture((value, signal) => new Promise(resolve => pending.push({ resolve, signal })));
  const a = f.call('send', { id: 'first', text: 'cancel me', images: [image] });
  const b = f.call('send', { id: 'second', text: 'keep me', images: [image] });
  f.call('stop', 'first');
  assert.equal(pending[0].signal.aborted, true);
  assert.equal(pending[1].signal.aborted, false);
  pending[0].resolve(image); pending[1].resolve(image);
  await assert.rejects(a, /cancelled before submission/);
  assert.deepEqual(await b, { saved: true });
  assert.deepEqual(f.sent.map(message => message.id), ['second']);
  assert.deepEqual(f.stopped, ['first']);
  const late = f.call('send', { id: 'third', text: 'closing', images: [image] });
  f.agents.closing = true; pending[2].resolve(image);
  await assert.rejects(late, /runner is stopping/);
  assert.deepEqual(f.sent.map(message => message.id), ['second']);
  assert.deepEqual(f.call('bootstrap'), { kept: true });
});

test('a transfer cleanup failure still attempts snapshot cleanup', async () => {
  let cancelled = false;
  const commands = new Map(), runner = { controller: {}, agents: { downloads: { cancel: async () => { cancelled = true; } } } };
  registerRunnerCommands((name, handler) => commands.set(name, handler), {
    runner, stopDownloads: async () => { throw new Error('Transfer cleanup failed.'); },
  });
  await assert.rejects(commands.get('stopDownloads')(), /Transfer cleanup failed/);
  assert.equal(cancelled, true);
});

test('removing or replacing a chat owner during image validation cannot resurrect its old controller', async () => {
  let finish;
  const f = fixture(() => new Promise(resolve => { finish = resolve; }));
  const pending = f.call('send', { id: 'removed', images: [image] });
  f.agents.owner = () => ({ send() { throw new Error('Unexpected replacement submission.'); } });
  finish(image);
  await assert.rejects(pending, /chat changed before submission/);
  assert.deepEqual(f.sent, []);
});

test('normalized images cannot exceed the message bound even when small sources expand during decoding', async () => {
  const f = fixture(async () => 'data:image/png;base64,' + 'a'.repeat(7 * 1024 * 1024));
  await assert.rejects(f.call('send', { id: 'chat', images: [image, image] }), /decoded images are too large/);
  assert.deepEqual(f.sent, []);
});

test('Apply shows the files and its safety notes before writing, and writes nothing on a conflict or Cancel', async () => {
  const commands = new Map(), asked = [], applied = [];
  let answer = false;
  let preview = { workspace: 'C:/jobs/1', source: 'C:/project', snapshot: 'C:/jobs/input', conflicts: [], changes: [] };
  const workspaces = {
    changes: async () => preview,
    apply: async (workspace, seen) => {
      applied.push(seen);
      return { source: preview.source, applied: seen.changes.map(change => change.path) };
    },
  };
  const runner = { agents: { closing: false, workspaces }, controller: {}, updater: { state: { status: 'idle' } } };
  registerRunnerCommands((name, handler) => commands.set(name, handler), { runner, ask: async options => {
    asked.push(options);
    return answer;
  } });
  const apply = () => commands.get('applyCopy')('C:/jobs/1');

  assert.match((await apply()).message, /Nothing to apply/);
  preview = { ...preview, conflicts: ['a.txt', 'b.txt'] };
  await assert.rejects(apply(), /You changed a\.txt, b\.txt in C:\/project since this copy was made\. Nothing was applied\./);
  assert.equal(asked.length, 0, 'no dialog for nothing or a conflict');

  preview = { ...preview, conflicts: [], changes: Array.from({ length: 32 }, (_, index) => ({ path: `f${index}.txt`, kind: index ? 'modified' : 'added' })) };
  assert.equal((await apply()).cancelled, true);
  assert.equal(applied.length, 0);
  const dialog = asked.at(-1);
  assert.equal(dialog.title, 'Apply 32 files to your project?');
  assert.deepEqual(dialog.details[0], { label: 'Add', text: 'f0.txt' });
  assert.equal(dialog.details.length, 31);
  assert.deepEqual(dialog.details.at(-1), { label: 'More', text: 'and 2 more files' });
  assert.match(dialog.note, /uncommitted changes; nothing is staged or committed[\s\S]*Ignored files[\s\S]*C:\/jobs\/input/);

  answer = true;
  assert.equal((await apply()).applied.length, 32);
  assert.equal(applied[0], preview, 'exactly the previewed changes go to apply');
});

test('Undo from a comparison card goes to the owner of its chat', async () => {
  const commands = new Map(), calls = [];
  const owner = { undoComparison: (...args) => { calls.push(args); return { undone: true }; } };
  const runner = { agents: { closing: false, owner: () => owner }, controller: {}, updater: { state: { status: 'idle' } } };
  registerRunnerCommands((name, handler) => commands.set(name, handler), { runner, ask: async () => false });
  assert.deepEqual(await commands.get('undoComparison')('chat', 'comparison', 'rule'), { undone: true });
  assert.deepEqual(calls, [['chat', 'comparison', 'rule']]);
});

test('a sub-bot’s chat is watched: sending, the queue, access and new chats are refused, approval answers still go through', async () => {
  const commands = new Map(), answered = [];
  const owner = { agentId: 'sub', send() { throw new Error('sent'); }, queuedMessage() { throw new Error('queued'); }, permissions() { throw new Error('access'); },
    answer: (...args) => { answered.push(args); return { answered: true }; } };
  const agents = { closing: false, owner: () => owner, controller: () => owner, profile: id => (id === 'sub' ? { id, createdBy: 'lead' } : null),
    isSubBot: profile => profile?.createdBy === 'lead', sync() {}, snapshot: () => ({}), conversation() { throw new Error('created'); } };
  const runner = { agents, controller: {}, updater: { state: { status: 'idle' } } };
  registerRunnerCommands((name, handler) => commands.set(name, handler), { runner, ask: async () => false });
  const watchOnly = /only that bot gives it work/;
  await assert.rejects(commands.get('send')({ id: 'chat', text: 'Do this instead.' }), watchOnly);
  assert.throws(() => commands.get('queuedMessage')('chat', 'message', 'steer'), watchOnly);
  assert.throws(() => commands.get('permissions')('chat', 'danger-full-access'), watchOnly);
  assert.throws(() => commands.get('create')('C:/project', 'danger-full-access', 'sub'), watchOnly);
  for (const name of ['compact', 'rename', 'archive', 'deleteSession', 'clearConversation', 'undoTurn', 'trustWorkspace'])
    assert.throws(() => commands.get(name)(name === 'clearConversation' ? 'sub' : 'chat'), watchOnly, name);
  await commands.get('answer')('chat', { id: 'request', decision: 'accept' }, 'sub');
  assert.equal(answered.length, 1, 'approval answers reach the sub-bot');
});

test('routineList shows Hub every routine and a bot only its own', () => {
  const { Routines } = require('../src/routines.cjs');
  const routine = (id, agentId) => ({ schemaVersion: 2, id, name: id, text: 'do ' + id, agentId, ownerId: 'chat', enabled: true,
    schedule: { type: 'calendar', days: [0, 1, 2, 3, 4, 5, 6], time: '21:00', timeZone: 'UTC' } });
  const primary = { agentId: 'main', data: { routines: { a: routine('a', 'main'), b: routine('b', 'bot'), c: routine('c', 'other') } } };
  const bot = { agentId: 'bot' };
  const f = fixture();
  Object.assign(f.agents, { primary, controller: id => ({ main: primary, bot })[id], agentName: id => id });
  f.agents.routines = new Routines(f.agents);
  assert.deepEqual(f.call('routineList', 'main').map(r => r.id).sort(), ['a', 'b', 'c']);
  assert.deepEqual(f.call('routineList', 'bot').map(r => [r.id, r.trigger]), [['b', 'daily at 21:00 (UTC)']]);
});

test('voiceLiveStart, voiceLiveAudio, and voiceLiveStop pass server-side voiceOwner and ignore forged client owner fields', () => {
  const started = [], audioSent = [], stopped = [];
  let currentOwner = 'sess-1/client-a';
  const session = { id: 'chat-1', archived: false };
  const worker = { agentId: 'main', session: id => { assert.equal(id, 'chat-1'); return session; } };
  const agents = { closing: false, owner: () => worker, profile: () => null, isSubBot: () => false };
  const liveVoice = {
    start: options => { started.push(options); return { fallback: false, id: options.id }; },
    sendAudio: (id, audio, options) => { audioSent.push([id, audio, options]); return { sent: true }; },
    stop: (id, options) => { stopped.push([id, options]); return { stopped: true }; },
  };
  const commands = new Map();
  registerRunnerCommands((name, handler) => commands.set(name, handler), {
    runner: { agents, controller: {}, updater: { state: { status: 'idle' } }, liveVoice },
    voiceOwner: () => currentOwner,
  });

  commands.get('voiceLiveStart')({
    id: 'call-1', agentId: 'main', sessionId: 'chat-1', mode: 'auto', language: 'en', voice: 'Puck',
    owner: 'desktop', // forged by remote client; must be ignored
  });
  assert.equal(started.length, 1);
  assert.equal(started[0].owner, 'sess-1/client-a');
  assert.equal(started[0].sessionId, 'chat-1');

  const chunk = new Uint8Array([1, 2, 3, 4]);
  commands.get('voiceLiveAudio')('call-1', chunk);
  assert.deepEqual(audioSent, [['call-1', chunk, { owner: 'sess-1/client-a' }]]);

  commands.get('voiceLiveStop')('call-1');
  assert.deepEqual(stopped, [['call-1', { owner: 'sess-1/client-a' }]]);

  // Default voiceOwner falls back to 'desktop' when omitted.
  const desktopCommands = new Map();
  registerRunnerCommands((name, handler) => desktopCommands.set(name, handler), {
    runner: { agents, controller: {}, updater: { state: { status: 'idle' } }, liveVoice },
  });
  desktopCommands.get('voiceLiveStart')({ id: 'call-2', sessionId: 'chat-1', owner: 'forged/remote' });
  desktopCommands.get('voiceLiveAudio')('call-2', chunk);
  desktopCommands.get('voiceLiveStop')('call-2');
  assert.equal(started[1].owner, 'desktop');
  assert.deepEqual(audioSent[1], ['call-2', chunk, { owner: 'desktop' }]);
  assert.deepEqual(stopped[1], ['call-2', { owner: 'desktop' }]);
});
