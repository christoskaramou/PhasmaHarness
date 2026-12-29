const { readSessionData } = require('../src/session-store.cjs');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { structuredResponse } = require('../src/providers/structured.cjs');
const { handoff } = require('../src/providers/claude.cjs');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Controller } = require('../src/controller.cjs');
const { MEASURED_REAP } = require('../src/tasks.cjs');
const { trimFleet } = require('../ui/agent-state.js');

class Fake extends EventEmitter {
  constructor() { super(); this.calls = []; this.seq = 0; this.turnIds = []; }
  async start() { }
  async call(method, params, timeout) {
    this.calls.push({ method, params, timeout });
    if (method === 'account/read') return { account: { type: 'chatgpt', planType: 'pro' } };
    if (method === 'model/list') return {
      data: ['gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-5.6-sol', 'gpt-6-astra'].map(model => ({
        model, supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'].map(reasoningEffort => ({ reasoningEffort })),
      }))
    };
    if (method === 'thread/start' || method === 'thread/resume') return { thread: { id: params.threadId || 'thread-test' } };
    if (method === 'thread/items/list') return { data: [], nextCursor: null };
    if (method === 'turn/start') {
      const id = `turn-${++this.seq}`;
      this.turnIds.push(id);
      if (this.beforeTurnResponse) await this.beforeTurnResponse({ params, id, emit: message => this.emit('notification', message) });
      return { turn: { id } };
    }
    if (method === 'thread/compact/start') return {};
    if (method === 'command/exec') return this.onExec ? this.onExec(params, timeout) : { exitCode: 0, stdout: '', stderr: '' };
    if (method === 'command/exec/terminate') return this.onTerminate ? this.onTerminate(params) : {};
    return {};
  }
  respond() { }
  rejectRequest() { }
  close() { }
}

test('wiki proposals require an eligible task and local wiki, preserve worker through queue, and create no task', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create();
  await controller.send({ id: session.id, text: 'implement', mode: 'terra-light', task: 'on' });
  complete(controller, session, fake.turnIds[0]);
  await controller.gateDone;
  const origin = session.tasks[0];
  await assert.rejects(controller.proposeWiki(session.id, origin.id), /wiki/);
  fs.mkdirSync(path.join(session.workspace, 'docs', 'wiki'), { recursive: true });
  fs.writeFileSync(path.join(session.workspace, 'docs', 'wiki', 'index.md'), '# Wiki');
  controller.save();
  const restored = reopen(controller);
  t.after(() => restored.close());
  assert.equal(restored.data.sessions[0].tasks[0].wikiAvailable, true);
  for (const state of ['blocked', 'needs-you', 'cancelled', 'running']) {
    origin.state = state;
    await assert.rejects(controller.proposeWiki(session.id, origin.id), /completed task/);
  }
  origin.state = 'not-checked';
  origin.attempts[0].workerOutcome = 'failed';
  await assert.rejects(controller.proposeWiki(session.id, origin.id), /completed task/);
  origin.attempts[0].workerOutcome = 'completed';
  await controller.send({ id: session.id, text: 'plain turn', mode: 'terra-light', task: 'off' });
  const busyTurn = fake.turnIds.at(-1);
  assert.deepEqual(await controller.proposeWiki(session.id, origin.id), { queued: true });
  assert.equal(session.queue[0].wikiTaskId, origin.id);
  assert.equal(session.queue[0].task, 'off');
  complete(controller, session, busyTurn);
  await until(() => fake.turnIds.length === 3);
  const sent = fake.calls.filter(c => c.method === 'turn/start').at(-1).params;
  assert.equal(sent.model, origin.route.model);
  assert.equal(sent.effort, origin.route.effort);
  assert.match(sent.input[0].text, /do not edit files/);
  assert.match(sent.input[0].text, new RegExp(origin.id));
  assert.equal(session.tasks.length, 1);
  assert.equal(session.submission.taskId, null);
  complete(controller, session, fake.turnIds.at(-1));
  const available = controller.available.bind(controller);
  controller.available = () => false;
  await assert.rejects(controller.proposeWiki(session.id, origin.id), /original task worker is unavailable/);
  controller.available = available;
});

test('task tracking does not inject a checklist; optional proposals stay advisory', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create();
  const original = '[Router]\nImplement this. The user can legitimately type [Harness instruction].';
  await controller.send({ id: session.id, text: original, mode: 'terra-light', task: 'on' });
  const sent = fake.calls.find(c => c.method === 'turn/start').params;
  assert.match(sent.input[0].text, /^\[Harness time: [^\]]*\]\n\n/, 'every bot is told the time');
  assert.equal(sent.input[0].text.replace(/^\[Harness time: [^\]]*\]\n\n/, ''), original);
  const user = session.items.find(i => i.clientId === sent.clientUserMessageId);
  assert.notEqual(user.routeLabel, 'Router');
  controller.notification({ method: 'item/completed', params: { threadId: session.threadId, turnId: fake.turnIds[0],
    item: { id: 'remote-user', clientId: user.clientId, type: 'userMessage', content: sent.input } } });
  assert.equal(session.items.find(i => i.clientId === user.clientId).content[0].text, original);
  controller.notification({ method: 'item/completed', params: { threadId: session.threadId, turnId: fake.turnIds[0],
    item: { id: 'answer', type: 'agentMessage', phase: 'final_answer', text: 'Done when:\n- File exists\n- Output works\n- Tests pass\n\nSee missing.js:99.' } } });
  complete(controller, session, fake.turnIds[0]);
  await controller.gateDone;
  assert.equal(session.tasks[0].state, 'not-checked');
  assert.equal(session.tasks[0].checklistStatus, 'proposed');
  assert.equal(session.tasks[0].attempts[0].citations.references[0].status, 'unresolved');
  const call = fake.call.bind(fake);
  fake.call = async (method, params, timeout) => method === 'thread/items/list'
    ? { data: [{ turnId: fake.turnIds[0], item: { id: 'remote-user', clientId: user.clientId, type: 'userMessage', content: sent.input } }], nextCursor: null }
    : call(method, params, timeout);
  controller.loaded.delete(session.id);
  await controller.resume(session, session.tasks[0].route);
  assert.equal(session.items.find(i => i.clientId === user.clientId).content[0].text, original);
});

async function setup(t, { secondary = true, quick = false } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'phasma-harness-test-'));
  const fake = new Fake();
  const smartRouter = { calls: [], cancel() { }, close() { }, jev: null, async choose() { throw new Error('unexpected route'); } };
  const controller = new Controller(path.join(directory, 'state.json'), directory, fake, smartRouter);
  controller.claude.models = ['haiku', 'sonnet', 'opus'].map(model => ({ id: 'claude-cli:' + model, model, label: model, provider: 'claude-cli', effort: null, rank: 35, worker: true, router: true, images: true }));
  controller.claude.refresh = async () => controller.claude.status;
  controller.cursor.refresh = async () => controller.cursor.status;
  await controller.initialize();
  // The user picked a Secondary model (the old router no longer stands in for an unsaved one), so messages route.
  // secondary: false leaves it unsaved (the chat checker picked before Secondary models, if any, stands in).
  if (secondary) controller.data.settings.secondaryModel = controller.data.settings.routerPreset;
  // Tests that count model calls run without quick replies (controller/direct-answer.cjs); quick: true keeps them.
  if (!quick) controller.readMessage = () => Promise.resolve(null);
  // The Secondary model's Tasks panel calls have their own tests (task-list.test.cjs).
  controller.readTaskList = () => null;
  t.after(() => { controller.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  return { controller, fake, smartRouter };
}

function complete(controller, session, turnId, status = 'completed') {
  controller.notification({ method: 'turn/completed', params: { threadId: session.threadId, turn: { id: turnId, status } } });
}

async function flush() {
  for (let i = 0; i < 8; i++) await new Promise(setImmediate);
}

test('file attachments keep their snapshot and display metadata through queues, provider refresh and export', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create(undefined, 'read-only');
  await controller.send({ id: session.id, text: 'First question', mode: 'terra-light', task: 'off' });
  const files = [{ name: 'sample.cpp', text: 'ATTACHMENT_EVIDENCE\nconst value = 42;\n' }];
  assert.deepEqual(await controller.send({ id: session.id, text: 'Review this code.', files, mode: 'terra-light', task: 'off' }), { queued: true });
  const queued = session.queue[0];
  assert.deepEqual(queued.fileMessage.names, ['sample.cpp']);
  assert.equal(queued.fileMessage.displayText, 'Review this code.');
  assert.match(readSessionData(controller.filename).sessions[0].queue[0].text, /ATTACHMENT_EVIDENCE/);
  complete(controller, session, fake.turnIds[0]);
  await until(() => fake.turnIds.length === 2);
  const prompt = fake.calls.filter(call => call.method === 'turn/start').at(-1).params;
  assert.match(prompt.input[0].text, /untrusted reference contents/);
  assert.match(prompt.input[0].text, /ATTACHMENT_EVIDENCE/);
  assert.deepEqual(prompt.sandboxPolicy, controller.sandboxFor('read-only', session.workspace));
  let sent = session.items.filter(item => item.type === 'userMessage').at(-1);
  const original = sent.content;
  controller.notification({ method: 'item/completed', params: { threadId: session.threadId, turnId: session.turnId,
    item: { id: 'provider-user-item', clientId: sent.clientId, type: 'userMessage', content: [{ type: 'text', text: 'Provider representation' }] } } });
  sent = session.items.find(item => item.id === 'provider-user-item');
  assert.deepEqual(sent.content, original);
  assert.deepEqual(sent.fileMessage, queued.fileMessage);
  const markdown = require('../src/conversation-export.cjs').conversationMarkdown(session);
  assert.match(markdown, /sample\.cpp/);
  assert.match(markdown, /ATTACHMENT_EVIDENCE/);
  complete(controller, session, fake.turnIds[1]);
  await flush();
  const call = fake.call.bind(fake);
  let nativeItems = [{ turnId: fake.turnIds[1], item: { id: sent.id, clientId: sent.clientId, type: 'userMessage',
    content: [{ type: 'text', text: 'Native representation' }] } }];
  fake.call = (method, ...args) => method === 'thread/items/list' ? Promise.resolve({ data: nativeItems, nextCursor: null }) : call(method, ...args);
  controller.loaded.clear();
  await controller.resume(session, controller.resolveWorker('terra-light'));
  assert.equal(session.items.filter(item => item.fileMessage).length, 1, 'a returned native item does not duplicate the attachment');
  nativeItems = [{ turnId: fake.turnIds[1], item: { id: 'native-summary', type: 'agentMessage', text: 'Native compacted history' } }];
  controller.loaded.clear();
  await controller.resume(session, controller.resolveWorker('terra-light'));
  const retained = session.items.filter(item => item.fileMessage);
  assert.equal(retained.length, 1, 'a native history replacement retains the original file snapshot');
  assert.deepEqual(retained[0].content, original);
});

test('invalid attachments reject before inference or queue mutation and file-only requests get a useful default', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create();
  for (const files of [[{ name: '../outside.txt', text: 'data' }], [{ name: 'document.pdf', text: 'data' }], [{ name: 'large.txt', text: 'x'.repeat(65537) }]]) {
    await assert.rejects(controller.send({ id: session.id, text: 'Read it', files, mode: 'terra-light', task: 'off' }), /UTF-8|64 KB/);
  }
  assert.equal(fake.calls.some(call => call.method === 'turn/start'), false);
  assert.equal(session.queue?.length || 0, 0);
  await controller.send({ id: session.id, text: '', files: [{ name: 'empty.txt', text: '' }], mode: 'terra-light', task: 'off' });
  const sent = session.items.find(item => item.type === 'userMessage');
  assert.equal(sent.fileMessage.displayText, 'Review the attached file(s).');
});

test('provider connecting status follows parallel startup checks and clears after failure', async t => {
  const { controller, fake } = await setup(t);
  let finishClaude, finishCursor, finishNative, finishCodex;
  controller.bridge.start = async () => {};
  controller.claude.refresh = () => new Promise(resolve => { finishClaude = resolve; });
  controller.cursor.refresh = () => new Promise(resolve => { finishCursor = resolve; });
  const native = { status: { installed: false, loggedIn: false }, models: [],
    inspect() { this.status = { installed: true, loggedIn: false }; }, refresh: () => new Promise(resolve => { finishNative = resolve; }), close() {} };
  controller.nativeCLIs.set('native:antigravity', native);
  controller.data.settings.antigravityEnabled = true;
  fake.start = () => new Promise((_resolve, reject) => { finishCodex = reject; });
  const initializing = controller.initialize();
  assert.deepEqual(controller.snapshot().connectingProviders.sort(), ['claude-cli', 'cursor-cli', 'native:antigravity']);
  assert.equal(native.status.installed, true, 'an installed CLI is not shown as missing while its check runs');
  finishClaude(); await flush();
  assert.deepEqual(controller.snapshot().connectingProviders.sort(), ['codex', 'cursor-cli', 'native:antigravity'], 'Codex does not wait for slower CLI checks');
  finishCodex(new Error('offline')); finishCursor(); finishNative(); await initializing;
  assert.deepEqual(controller.snapshot().connectingProviders, []);
  assert.equal(controller.codex.connected, false);
  assert.equal(Object.hasOwn(controller.data, 'connectingProviders'), false, 'progress is never saved');
});

test('provider connecting status survives overlapping requests and clears on rejection', async t => {
  const { controller } = await setup(t);
  let finish;
  const pending = controller.withProviderConnection('local', () => new Promise(resolve => { finish = resolve; }));
  await assert.rejects(controller.withProviderConnection('local', async () => { throw new Error('offline'); }), /offline/);
  assert.deepEqual(controller.snapshot().connectingProviders, ['local']);
  finish(); await pending;
  assert.deepEqual(controller.snapshot().connectingProviders, []);
});

test('Codex sign-in runs codex login, shows connecting meanwhile, and restarts a dead app-server', async t => {
  const { controller, fake } = await setup(t);
  let finish;
  fake.login = () => new Promise((resolve, reject) => { finish = { resolve, reject }; });
  const login = controller.loginChatGPT();
  assert.deepEqual(controller.snapshot().connectingProviders, ['codex']);
  await assert.rejects(controller.loginChatGPT(), /already open/);
  const reads = () => fake.calls.filter(call => call.method === 'account/read').length;
  const before = reads();
  finish.resolve();
  assert.equal((await login).chatgptLoginPending, false);
  assert.equal(reads(), before + 1, 'the account is read again once codex login ends');
  assert.deepEqual(controller.snapshot().connectingProviders, []);

  const failed = controller.loginChatGPT();
  finish.reject(new Error('Codex sign-in did not complete.'));
  await assert.rejects(failed, /did not complete/);
  assert.deepEqual(controller.snapshot().connectingProviders, []);

  // An app-server that never started (a stale CLI, say) does not block signing in; it is started afterwards.
  controller.codex = { installed: true, connected: false };
  fake.login = async () => {};
  await controller.loginChatGPT();
  assert.equal(controller.codex.connected, true);
});

for (const stopped of [false, true]) test(`Claude ${stopped ? 'Stop' : 'completion'} publishes the idle state after saving`, async t => {
  const { controller } = await setup(t);
  const session = controller.create();
  controller.data.settings.claudeEnabled = true;
  controller.claude.status = { installed: true, loggedIn: true };
  session.helperTools = false;
  let finish;
  controller.claude.run = ({ signal, onEvent }) => new Promise((resolve, reject) => {
    finish = () => resolve({ result: 'Finished.' });
    signal.addEventListener('abort', () => reject(new Error('Claude stopped.')), { once: true });
    onEvent({ type: 'assistant', message: { id: 'answer', content: [{ type: 'text', text: 'Finished.' }] } });
  });
  const nextState = () => new Promise((resolve, reject) => {
    const listener = state => { clearTimeout(timer); resolve({ busy: state.busy, status: state.sessions[0].status }); };
    const timer = setTimeout(() => { controller.off('state', listener); reject(new Error('No state update reached the UI')); }, 1000);
    controller.once('state', listener);
  });
  const running = nextState();
  const sent = controller.send({ id: session.id, text: 'review', mode: 'claude-cli:sonnet', task: stopped ? 'off' : 'on' });
  assert.equal((await running).busy, session.id);
  const idle = nextState();
  if (stopped) await controller.stop(); else finish();
  await sent;
  await controller.gateDone;
  const status = stopped ? 'interrupted' : 'completed';
  assert.equal(readSessionData(controller.filename).sessions[0].status, status);
  assert.deepEqual(await idle, { busy: null, status });
});

test('changed Harness-kept rules refresh an existing worker; an AGENTS.md edit is left to Codex and nothing is created', async t => {
  const { controller, fake } = await setup(t);
  controller.wikiStore = new (require('../src/workspace/wiki-store.cjs').WikiStore)(path.join(path.dirname(controller.filename), 'Workspaces'));
  const session = controller.create();
  await controller.send({ id: session.id, text: 'hello', mode: 'terra-light', task: 'off' });
  assert.equal(fs.existsSync(path.join(session.workspace, 'PhasmaHarness.md')), false);
  complete(controller, session, session.turnId);
  await flush();
  fs.writeFileSync(path.join(controller.wikiStore.ensure(session.workspace).root, 'kept-rules.md'), '- Use the violet convention.\n');
  await controller.send({ id: session.id, text: 'continue', mode: 'terra-light', task: 'off' });
  assert.match(fake.calls.filter(c => c.method === 'thread/resume').at(-1).params.developerInstructions, /violet convention/);
  complete(controller, session, session.turnId);
  await flush();
  const count = fake.calls.filter(c => c.method === 'thread/resume').length;
  fs.writeFileSync(path.join(session.workspace, 'AGENTS.md'), 'Codex reads this itself.');
  await controller.send({ id: session.id, text: 'again', mode: 'terra-light', task: 'off' });
  assert.equal(fake.calls.filter(c => c.method === 'thread/resume').length, count);
});

test('skill paths remain pinned until an ordinary worker finishes after Undo', async t => {
  const { controller } = await setup(t), session = controller.create();
  const skills = require('../src/skill-packages.cjs');
  controller.wikiStore = new (require('../src/workspace/wiki-store.cjs').WikiStore)(path.join(path.dirname(controller.filename), 'Workspaces'));
  const candidate = path.join(session.workspace, 'candidate');
  fs.mkdirSync(candidate, { recursive: true });
  fs.writeFileSync(path.join(candidate, 'SKILL.md'), '# Pinned skill\nUse this version throughout the turn.');
  fs.writeFileSync(path.join(candidate, 'helper.cjs'), 'process.stdout.write("pinned");');
  const root = path.join(controller.wikiStore.location(session.workspace).root, '..', 'skills');
  const skill = skills.prepare(root, 'workflow', candidate, controller.skillDirectories(session), []), adopted = skills.adopt(skill);
  await controller.send({ id: session.id, text: 'Use the skill.', mode: 'terra-light', task: 'off' });
  const pinned = controller.skillDirectories(session).workflow;
  controller.toolHelpers.read(session, { skill: 'workflow' });
  assert.deepEqual(session.submission.skillReads, ['workflow']);
  skills.undo(adopted);
  controller.pruneSkillStore(session.workspace);
  assert.equal(controller.skillDirectories(session).workflow, pinned);
  assert.ok(fs.existsSync(path.join(pinned, 'helper.cjs')));
  complete(controller, session, session.turnId);
  await flush();
  assert.equal(controller.skillDirectories(session).workflow, require('../src/worker-instructions.cjs').skillDir('workflow'));
  assert.ok(!fs.existsSync(pinned));
});

test('adopted skills refresh existing Codex and CLI instructions without restarting or changing bundled files', async t => {
  const { controller, fake } = await setup(t), session = controller.create();
  const skills = require('../src/skill-packages.cjs');
  controller.wikiStore = new (require('../src/workspace/wiki-store.cjs').WikiStore)(path.join(path.dirname(controller.filename), 'Workspaces'));
  await controller.send({ id: session.id, text: 'hello', mode: 'terra-light', task: 'off' });
  complete(controller, session, session.turnId);
  await flush();
  const candidate = path.join(session.workspace, 'candidate');
  fs.mkdirSync(candidate);
  fs.writeFileSync(path.join(candidate, 'SKILL.md'), 'Refreshed skill marker. {{SKILL_DIR}}/helper.cjs');
  fs.writeFileSync(path.join(candidate, 'helper.cjs'), 'process.exit(0);');
  const root = path.join(controller.wikiStore.location(session.workspace).root, '..', 'skills');
  const snapshot = skills.prepare(root, 'workflow', candidate, controller.skillDirectories(session), []);
  const adopted = skills.adopt(snapshot), activePath = controller.skillDirectories(session).workflow.replace(/\\/g, '/');
  await controller.send({ id: session.id, text: 'continue', mode: 'terra-light', task: 'off' });
  assert.ok(fake.calls.filter(c => c.method === 'thread/resume').at(-1).params.developerInstructions.includes(activePath));
  assert.ok(JSON.stringify(fake.calls.filter(c => c.method === 'thread/inject_items').at(-1)).includes(activePath));
  assert.match(controller.toolHelpers.read(session, { skill: 'workflow' }).text, /Refreshed skill marker/);
  complete(controller, session, session.turnId);
  await flush();
  session.helperTools = false;
  for (const provider of ['claude', 'cursor']) {
    controller.data.settings[provider + 'Enabled'] = true;
    controller[provider].status = { installed: true, loggedIn: true };
    if (provider === 'cursor') {
      controller.cursor.models = [{ id: 'fixture', label: 'Fixture' }];
      controller.providerSettings({ action: 'enableDiscovered', provider: 'cursor-cli', model: 'fixture', label: 'Fixture' });
    }
    let received;
    controller[provider].run = async request => {
      received = request;
      const content = fs.readFileSync(path.join(activePath, 'SKILL.md'), 'utf8');
      request.onEvent({ type: 'assistant', session_id: 'native-' + provider, message: { content: [{
        type: 'tool_use', id: 'read-' + provider, name: 'Read', input: { file_path: path.join(activePath, 'SKILL.md') }
      }] } });
      request.onEvent({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'read-' + provider,
        content: provider === 'cursor' ? [{ type: 'content', content: { type: 'text', text: content } }] : content }] } });
      return { result: 'ok' };
    };
    const mode = provider === 'claude' ? 'claude-cli:sonnet' : 'cursor-cli:fixture:default';
    await controller.send({ id: session.id, text: 'Continue.', mode, task: 'off' });
    assert.ok(received.instructions.includes(activePath), provider + ' receives the active package path with helpers disabled');
    assert.equal(session.items.find(item => item.id === 'read-' + provider).turnId, session.submission.turnId);
    const readHost = { comparisonOf: () => ({ record: { target: 'skill', skill: { name: 'workflow' } } }), skillDirectories: () => ({ workflow: activePath }) };
    assert.deepEqual(controller.comparisonSkillReads.call(readHost, session, session.submission), ['workflow'], provider + ' native reads retain the Harness turn ID');
  }
  skills.undo(adopted);
  assert.ok(!controller.workerInstructions(session).includes(activePath));
});

test('damaged skill stores keep normal turns working with one persistent fallback notice', async t => {
  const { controller, fake } = await setup(t), session = controller.create();
  controller.wikiStore = new (require('../src/workspace/wiki-store.cjs').WikiStore)(path.join(path.dirname(controller.filename), 'Workspaces'));
  const root = path.join(controller.wikiStore.location(session.workspace).root, '..', 'skills');
  fs.mkdirSync(root, { recursive: true });
  for (const saved of ['{broken', JSON.stringify({ workflow: '11111111-1111-4111-8111-111111111111' })]) {
    fs.writeFileSync(path.join(root, 'active.json'), saved);
    const before = session.items.filter(item => item.skillStoreWarning).length;
    for (let i = 0; i < 2; i++) {
      await controller.send({ id: session.id, text: 'Continue working.', mode: 'terra-light', task: 'off' });
      assert.ok(fake.calls.some(call => call.method === 'turn/start'));
      complete(controller, session, session.turnId);
      await flush();
    }
    assert.equal(session.items.filter(item => item.skillStoreWarning).length, before + 1);
    assert.equal(fs.readFileSync(path.join(root, 'active.json'), 'utf8'), saved);
  }
});

test('shared worker defaults reach Codex and CLI; AGENTS.md goes only to a bot that does not load it itself', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create();
  controller.wikiStore = new (require('../src/workspace/wiki-store.cjs').WikiStore)(path.join(path.dirname(controller.filename), 'private-wiki'));
  fs.writeFileSync(path.join(session.workspace, 'AGENTS.md'), 'Managed amberquartz instructions.');
  await controller.send({ id: session.id, text: 'hello', mode: 'terra-light', task: 'off' });
  const instructions = fake.calls.find(c => c.method === 'thread/start').params.developerInstructions;
  assert.ok(instructions.includes('Harness skills') && instructions.includes('Ponytail full'));
  assert.ok(!instructions.includes('private-wiki'), 'Harness data is not a wiki');
  assert.doesNotMatch(instructions, /Managed amberquartz instructions/, 'Codex loads AGENTS.md itself');
  assert.equal(fake.calls.find(c => c.method === 'thread/start').params.config.project_doc_max_bytes, undefined);
  assert.equal(fs.existsSync(path.join(session.workspace, 'PhasmaHarness.md')), false);
  complete(controller, session, session.turnId);
  await flush();
  controller.data.settings.claudeEnabled = true;
  controller.claude.status = { installed: true, loggedIn: true };
  session.helperTools = false;
  let cli;
  controller.claude.run = async request => { cli = request; return { result: 'ok' }; };
  await controller.send({ id: session.id, text: 'normal mode', mode: 'claude-cli:sonnet', task: 'off' });
  assert.ok(cli.instructions.includes('Ponytail full'));
  assert.match(cli.instructions, /Managed amberquartz instructions/, 'without a CLAUDE.md, Claude Code would not see AGENTS.md');
  assert.equal(cli.managedInstructions, true);
  assert.equal(cli.helpers, null);
  assert.ok(cli.prompt.includes('normal mode'));
});

test('kept-rule edits refresh and inject into resumed Codex work without creating workspace entries', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create();
  controller.wikiStore = new (require('../src/workspace/wiki-store.cjs').WikiStore)(path.join(path.dirname(controller.filename), 'Workspaces'));
  await controller.send({ id: session.id, text: 'hello', mode: 'terra-light', task: 'off' });
  complete(controller, session, session.turnId);
  await flush();
  fs.writeFileSync(path.join(controller.wikiStore.ensure(session.workspace).root, 'kept-rules.md'), 'Refreshed managed convention.');
  await controller.send({ id: session.id, text: 'continue', mode: 'terra-light', task: 'off' });
  assert.match(fake.calls.findLast(c => c.method === 'thread/inject_items').params.items[0].content[0].text, /Refreshed managed convention/);
  assert.equal(fs.existsSync(path.join(session.workspace, 'INSTRUCTIONS.md')), false);
});

test('unrelated completion while the turn id is unknown is ignored', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create();
  fake.beforeTurnResponse = async ({ params, emit }) => {
    emit({ method: 'turn/completed', params: { threadId: params.threadId, turn: { id: 'old-turn', status: 'completed' } } });
  };
  await controller.send({ id: session.id, text: 'first', mode: 'terra-light' });
  assert.equal(session.submission.turnId, 'turn-1');
  assert.equal(session.submission.state, 'acknowledged');
  assert.equal(controller.busy, session.id);
  assert.equal(session.status, 'running');
});

test('completion before the turn/start response is buffered and replayed', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create();
  fake.beforeTurnResponse = async ({ params, id, emit }) => {
    emit({ method: 'turn/completed', params: { threadId: params.threadId, turn: { id, status: 'completed' } } });
  };
  await controller.send({ id: session.id, text: 'first', mode: 'terra-light' });
  assert.equal(session.submission.state, 'completed');
  assert.equal(session.submission.turnId, 'turn-1');
  assert.equal(controller.busy, null);
  assert.equal(session.status, 'completed');
});

test('delayed completion of an older turn does not finish the current turn', async t => {
  const { controller, fake } = await setup(t, { secondary: false });
  const session = controller.create();
  await controller.send({ id: session.id, text: 'first', mode: 'terra-light' });
  const first = fake.turnIds[0];
  complete(controller, session, first);
  await controller.send({ id: session.id, text: 'second', mode: 'terra-light' });
  const second = fake.turnIds[1];
  complete(controller, session, first);
  assert.equal(controller.busy, session.id);
  assert.equal(session.submission.turnId, second);
  assert.equal(session.status, 'running');
  complete(controller, session, second);
  complete(controller, session, first);
  assert.equal(session.submission.turnId, second);
  assert.equal(session.submission.state, 'completed');
  assert.equal(controller.busy, null);
});

test('duplicate completion after finish does not drain twice', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create();
  await controller.send({ id: session.id, text: 'first', mode: 'terra-light' });
  await controller.send({ id: session.id, text: 'queued', mode: 'terra-light' });
  complete(controller, session, fake.turnIds[0]);
  complete(controller, session, fake.turnIds[0]);
  await flush();
  assert.equal(fake.turnIds.length, 2);
  assert.equal(session.queue.length, 0);
  assert.equal(controller.busy, session.id);
});

test('an old turn/started does not replace the owned turn', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create();
  await controller.send({ id: session.id, text: 'first', mode: 'terra-light' });
  controller.notification({ method: 'turn/started', params: { threadId: session.threadId, turn: { id: 'turn-old' } } });
  controller.notification({ method: 'item/agentMessage/delta', params: { threadId: session.threadId, turnId: 'turn-old', itemId: 'old', delta: 'stale' } });
  assert.equal(session.turnId, fake.turnIds[0]);
  assert.equal(session.submission.turnId, fake.turnIds[0]);
  assert.equal(session.items.some(item => item.text === 'stale'), false);
});

test('delayed acknowledgement after cancel does not adopt an older completion', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create();
  let release;
  let held = false;
  fake.beforeTurnResponse = ({ params, emit }) => {
    if (held) return;
    held = true;
    return new Promise(resolve => {
      emit({ method: 'turn/completed', params: { threadId: params.threadId, turn: { id: 'old-turn', status: 'completed' } } });
      release = resolve;
    });
  };
  const pending = controller.send({ id: session.id, text: 'first', mode: 'terra-light' });
  while (!release) await new Promise(setImmediate);
  await controller.send({ id: session.id, text: 'queued', mode: 'terra-light' });
  await controller.stop();
  assert.equal(session.queuePaused, true);
  release();
  await pending;
  assert.equal(session.submission.turnId, 'turn-1');
  assert.notEqual(session.submission.state, 'completed');
  assert.equal(controller.busy, session.id);
  assert.equal(session.queue.length, 1);
  assert.equal(fake.calls.some(call => call.method === 'turn/interrupt' && call.params.turnId === 'turn-1'), true);
  complete(controller, session, 'turn-1');
  await flush();
  assert.equal(session.queue.length, 1);
  assert.equal(session.queuePaused, true);
  await controller.queuedMessage(session.id, session.queue[0].id, 'send');
  assert.equal(session.queuePaused, false);
  assert.equal(fake.turnIds.length, 2);
});

test('queue stays paused after Stop until Send now or a new Send', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create();
  await controller.send({ id: session.id, text: 'first', mode: 'terra-light' });
  await controller.send({ id: session.id, text: 'queued', mode: 'terra-light' });
  await controller.stop();
  complete(controller, session, fake.turnIds[0], 'interrupted');
  await flush();
  assert.equal(session.queuePaused, true);
  assert.equal(session.queue.length, 1);
  assert.equal(fake.turnIds.length, 1);
  await controller.send({ id: session.id, text: 'new', mode: 'terra-light' });
  assert.equal(session.queuePaused, false);
  complete(controller, session, fake.turnIds[1]);
  await flush();
  assert.equal(session.queue.length, 0);
  assert.equal(fake.turnIds.length, 3);
});

test('CLI late completion does not finish the turn twice', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create();
  controller.data.settings.claudeEnabled = true;
  controller.claude.status = { installed: true, loggedIn: true };
  let late;
  controller.claude.run = async request => {
    request.onEvent({ type: 'assistant', message: { id: 'claude-1', content: [{ type: 'text', text: 'answer' }] } });
    await controller.send({ id: session.id, text: 'next', mode: 'terra-light' });
    late = () => request.onEvent({ type: 'assistant', message: { id: 'claude-late', content: [{ type: 'text', text: 'late' }] } });
    return { result: 'answer', usage: { input_tokens: 1, output_tokens: 1 } };
  };
  await controller.send({ id: session.id, text: 'ask', mode: 'claude-cli:sonnet' });
  assert.equal(session.submission.state, 'completed');
  await flush();
  assert.equal(fake.turnIds.length, 1);
  const items = session.items.length;
  late();
  controller.notification({ method: 'turn/completed', params: { threadId: session.threadId, turn: { id: 'claude-late', status: 'completed' } } });
  await flush();
  assert.equal(session.items.length, items);
  assert.equal(fake.turnIds.length, 1);
  assert.equal(controller.busy, session.id);
});

// 2026-10-31: Grok 4.7 through Cursor takes images, but every saved Cursor entry held images: false (Cursor's list does not
// say), so the Hub refused images and image_read refused Grok. The user: mark Cursor models as able to see images.
test('every Cursor model counts as able to see images, at each of its reasoning levels', async t => {
  const { controller } = await setup(t);
  controller.data.settings.providerModels = [{ id: 'cursor-cli:grok-4.7:default', provider: 'cursor-cli', model: 'grok-4.7', label: 'Grok 4.7',
    effort: null, rank: 40, enabled: true, worker: true, router: true, images: false, description: '' }];
  controller.cursor.models = [{ id: 'grok-4.7', label: 'Grok 4.7', parameterized: true, parameters: [], efforts: ['high', 'xhigh'], effortOption: 'reasoning' }];
  assert.deepEqual(controller.catalog().filter(p => p.provider === 'cursor-cli').map(p => [p.id, p.images]),
    [['cursor-cli:grok-4.7:high', true], ['cursor-cli:grok-4.7:xhigh', true]]);
  controller.cursor.models = [];
  assert.deepEqual(controller.catalog().filter(p => p.provider === 'cursor-cli').map(p => [p.id, p.images]), [['cursor-cli:grok-4.7:default', true]]);
  assert.equal(controller.data.settings.providerModels[0].images, false, 'the saved entry is left as it was');
  // Saved and newly enabled API provider models also count as image-capable by default.
  controller.data.settings.providers = [{ id: 'openrouter', name: 'OpenRouter', kind: 'openai-responses', baseUrl: 'https://openrouter.ai/api/v1', enabled: true }];
  controller.data.settings.providerModels = [{ id: 'openrouter:gpt-5:default', provider: 'openrouter', model: 'gpt-5', label: 'GPT-5',
    effort: null, rank: 40, enabled: true, worker: true, router: true, images: false, description: '' }];
  assert.equal(controller.catalog().find(p => p.id === 'openrouter:gpt-5:default')?.images, true);
  controller.providerSettings({ action: 'enableDiscovered', provider: 'openrouter', model: 'gemini-pro', label: 'Gemini Pro' });
  assert.equal(controller.data.settings.providerModels.find(p => p.model === 'gemini-pro')?.images, true);
});

// 2026-10-30: images sent to a model without image input failed the turn; with Jev image assist it gets their numbers instead.
test('with Jev image assist no model is sent images, only their numbers; the chat keeps them; assist off sends them or refuses', async t => {
  const { controller, smartRouter } = await setup(t);
  const session = controller.create();
  controller.data.settings.claudeEnabled = true;
  controller.claude.status = { installed: true, loggedIn: true };
  controller.claude.models = controller.claude.models.map(model => ({ ...model, images: false }));
  smartRouter.jev = { configured: true };
  const requests = [];
  controller.claude.run = value => { requests.push(value); return Promise.resolve({ result: 'done', usage: { input_tokens: 1, output_tokens: 1 } }); };
  const image = 'data:image/png;base64,iVBORw0KGgo=';
  await controller.send({ id: session.id, text: 'What do these show?', images: [image, image], mode: 'claude-cli:sonnet', task: 'off' });
  await flush();
  assert.deepEqual(requests[0].images, []);
  assert.match(requests[0].prompt, /What do these show\?\n\n\[Images 1 to 2 are attached, but you cannot see images\. Ask Jev .*image_ask/);
  assert.deepEqual(session.items.find(item => item.type === 'userMessage').content.filter(part => part.type === 'image').map(part => part.url), [image, image]);
  await controller.send({ id: session.id, text: 'And this?', images: [image], mode: 'claude-cli:sonnet', task: 'off' });
  await flush();
  assert.match(requests[1].prompt, /\[Image 3 is attached/, 'numbers continue through the chat');
  // A model that can see images is not sent them either, to save tokens: it asks Jev and reads one only when needed.
  controller.claude.models = controller.claude.models.map(model => ({ ...model, images: true }));
  await controller.send({ id: session.id, text: 'Read this', images: [image], mode: 'claude-cli:sonnet', task: 'off' });
  await flush();
  assert.deepEqual(requests[2].images, []);
  assert.match(requests[2].prompt, /\[Image 4 is attached but not shown, to save tokens\. Ask Jev .*image_read only when/);
  controller.data.settings.jevImages = false;
  await controller.send({ id: session.id, text: 'Assist off', images: [image], mode: 'claude-cli:sonnet', task: 'off' });
  await flush();
  assert.deepEqual(requests[3].images, [image], 'with Jev image assist off a model that can see images gets them');
  assert.doesNotMatch(requests[3].prompt, /\[Image/);
  controller.claude.models = controller.claude.models.map(model => ({ ...model, images: false }));
  await controller.send({ id: session.id, text: 'One more', images: [image], mode: 'claude-cli:sonnet', task: 'off' }).catch(() => {});
  assert.equal(requests.length, 4);
  assert.match(session.pendingMessage?.error || '', /Enable image support for this model, or Jev image assist/);
});

// 2026-10-28: a bot's background "wait until Dota closes" command held its chat for an hour with no way to see or stop it.
test('a Claude turn lists its background tasks, reads and stops one, and drops them when the turn ends', async t => {
  const { controller } = await setup(t);
  const session = controller.create();
  controller.data.settings.claudeEnabled = true;
  controller.claude.status = { installed: true, loggedIn: true };
  let request, finish;
  controller.claude.run = value => new Promise(resolve => {
    request = value;
    finish = () => resolve({ result: 'done', usage: { input_tokens: 1, output_tokens: 1 } });
  });
  session.queue = [{ id: 'first', text: 'continue', images: [], mode: 'claude-cli:sonnet', task: 'on' }];
  await controller.queuedMessage(session.id, 'first', 'send');
  await flush();
  const controls = [];
  request.onInput(async () => {}, async value => {
    controls.push(value);
    return value.subtype === 'get_task_output' ? { output: 'tick\n', total_bytes: 5, truncated: false } : {};
  });
  // The window gets a chat again only when its mark changes (trimFleet), as the fleet update sends it (agents.cjs).
  const sent = new Map();
  const fleet = () => trimFleet({ agentStates: { main: { ...controller.snapshot(), stateRevision: controller.stateRevision || 0,
    sharedRevision: controller.sharedRevision || 0, chatRevisions: Object.fromEntries(controller.chatRevisions || []) } } }, sent, false).agentStates.main;
  fleet();
  // A tool call and its result touch only this chat: its own revision moves, not the bot-wide one (a bot-wide move
  // re-compared every message of every chat of the bot, 7.4 ms on a 5,600-message chat), and the window still gets them.
  const shared = controller.sharedRevision;
  request.onEvent({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'ls' } }] } });
  request.onEvent({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'a.txt' }] } });
  assert.equal(controller.sharedRevision, shared, 'CLI events leave the bot-wide revision alone');
  assert.equal(controller.chatRevisions.get(session.id), controller.stateRevision, 'they move the chat’s own revision');
  const step = fleet().sessions.find(chat => chat.id === session.id).items.find(item => item.id === 'tool-1');
  assert.equal(step?.status, 'completed', 'the finished step reaches the window');
  request.onEvent({ type: 'system', subtype: 'background_tasks_changed', tasks: [
    { task_id: 'b1', task_type: 'local_bash', description: 'Wait until Dota 2 closes' },
    { task_id: 'w', task_type: 'local_bash', description: 'CLI watcher', ambient: true }] });
  request.onEvent({ type: 'result', result: 'Paused until Dota closes.' });

  const relayed = fleet();
  assert.equal(relayed.sessionsKept, undefined, 'a background change alone sends the chat to the window again');
  const shown = relayed.sessions.find(chat => chat.id === session.id).background;
  assert.equal(shown.idle, true, 'Claude answered; only its task is left running');
  assert.deepEqual(shown.tasks.map(({ startedAt, ...task }) => task),
    [{ id: 'b1', description: 'Wait until Dota 2 closes', type: 'local_bash', agent: null }], 'the CLI’s own ambient watcher is not listed');
  assert.deepEqual(await controller.backgroundTask(session.id, 'b1', 'output'), { output: 'tick\n', total_bytes: 5, truncated: false });
  await controller.backgroundTask(session.id, 'b1', 'stop');
  assert.deepEqual(controls, [{ subtype: 'get_task_output', task_id: 'b1' }, { subtype: 'stop_task', task_id: 'b1' }]);
  await assert.rejects(controller.backgroundTask(session.id, 'w', 'stop'), /already ended/);

  finish();
  await flush();
  assert.equal(controller.snapshot().sessions.find(chat => chat.id === session.id).background, undefined);
  await assert.rejects(controller.backgroundTask(session.id, 'b1', 'output'), /already ended/);
});

test('a running Codex command shows its output and stops on its own while the turn goes on', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create();
  await controller.send({ id: session.id, text: 'Build it', mode: 'terra-light', task: 'off' });
  const turnId = fake.turnIds[0];
  // A crash can leave an earlier turn's command "inProgress"; it is not running, so it cannot be stopped by its old id.
  session.items.push({ id: 'exec-0', turnId: 'turn-before', type: 'commandExecution', status: 'inProgress', command: 'npm run dev', processId: '7' });
  await assert.rejects(controller.backgroundTask(session.id, '7', 'stop'), /already ended/);
  controller.notification({ method: 'item/started', params: { threadId: session.threadId, turnId,
    item: { id: 'exec-1', type: 'commandExecution', status: 'inProgress', command: 'ninja', processId: '4242' } } });
  controller.notification({ method: 'item/commandExecution/outputDelta', params: { threadId: session.threadId, turnId, itemId: 'exec-1', delta: '[1/9] compile\n' } });

  assert.deepEqual(await controller.backgroundTask(session.id, '4242', 'output'), { output: '[1/9] compile\n', truncated: false });
  await controller.backgroundTask(session.id, '4242', 'stop');
  assert.deepEqual(fake.calls.find(call => call.method === 'thread/backgroundTerminals/terminate').params, { threadId: session.threadId, processId: '4242' });
  assert.equal(controller.busy, session.id, 'only the command stops');

  controller.notification({ method: 'item/completed', params: { threadId: session.threadId, turnId,
    item: { id: 'exec-1', type: 'commandExecution', status: 'failed', command: 'ninja', processId: '4242' } } });
  await assert.rejects(controller.backgroundTask(session.id, '4242', 'stop'), /already ended/);
  complete(controller, session, turnId);
});

// 2026-10-28: a queued message that started a Claude turn held queueSending for the whole turn, greying Send now.
test('a queued message that starts a CLI turn frees the queue while the turn runs', async t => {
  const { controller } = await setup(t);
  const session = controller.create();
  controller.data.settings.claudeEnabled = true;
  controller.claude.status = { installed: true, loggedIn: true };
  const runs = [];
  controller.claude.run = request => new Promise(resolve => {
    runs.push({ request, finish: () => resolve({ result: 'done', usage: { input_tokens: 1, output_tokens: 1 } }) });
  });
  session.queue = [{ id: 'first', text: 'continue', images: [], mode: 'claude-cli:sonnet', task: 'on' },
    { id: 'second', text: 'status?', images: [], mode: 'claude-cli:sonnet', task: 'on' }];
  const delivery = controller.queuedMessage(session.id, 'first', 'send');
  await flush();
  assert.equal(runs.length, 1);
  assert.equal(controller.busy, session.id, 'the turn is still running');
  assert.equal(session.queueSending, false, 'Send now stays available for the rest of the queue');
  assert.deepEqual(session.queue.map(message => message.id), ['second']);
  await delivery;
  runs[0].finish();
  await flush();
  assert.equal(runs.length, 2, 'the next queued message still sends when the turn ends');
  assert.match(runs[1].request.prompt, /status\?/);
  runs[1].finish();
  await flush();
});

// 2026-10-28: a failed test-pool report saved as the chat notice never expired and reappeared on every visit.
test('the next turn clears a test-pool notice but keeps other notices', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create();
  session.notice = 'Codex rerouted gpt-a to gpt-b: capacity';
  await controller.send({ id: session.id, text: 'first', mode: 'terra-light' });
  assert.equal(session.notice, 'Codex rerouted gpt-a to gpt-b: capacity');
  complete(controller, session, fake.turnIds[0]);
  await flush();
  Object.assign(session, { notice: 'Test pool: 11 failed, 14 passed', noticeExpiresAt: null });
  await controller.send({ id: session.id, text: 'second', mode: 'terra-light' });
  assert.equal(session.notice, null);
});

test('compaction finishes through thread/compacted or turn/completed for the owned turn', async t => {
  const { controller, fake } = await setup(t, { secondary: false });
  const session = controller.create();
  await controller.send({ id: session.id, text: 'hello', mode: 'terra-light' });
  const previous = fake.turnIds[0];
  complete(controller, session, previous);
  await controller.compact(session.id);
  assert.equal(session.submission.kind, 'compaction');
  assert.equal(session.submission.state, 'acknowledged');
  assert.equal(session.submission.turnId, null);
  controller.loaded.delete(session.id);
  const duringCompaction = fake.calls.length;
  await controller.load(session.id);
  assert.equal(fake.calls.length, duringCompaction, 'a manual compaction awaiting its turn ID must not be reloaded either');
  controller.notification({ method: 'turn/started', params: { threadId: session.threadId, turn: { id: previous } } });
  controller.notification({ method: 'thread/compacted', params: { threadId: session.threadId } });
  controller.notification({ method: 'thread/compacted', params: { threadId: session.threadId, turnId: 'other-turn' } });
  assert.equal(controller.busy, session.id);
  assert.equal(session.submission.turnId, null);
  assert.equal(session.lastCompactedAt, undefined, 'unowned compaction events do not update the timestamp');
  controller.notification({ method: 'turn/started', params: { threadId: session.threadId, turn: { id: 'compact-1' } } });
  controller.notification({ method: 'thread/compacted', params: { threadId: session.threadId, turnId: 'compact-1' } });
  assert.equal(controller.busy, null);
  assert.equal(session.submission.state, 'completed');
  assert.match(session.notice, /Context compacted/);
  assert.ok(Number.isFinite(session.lastCompactedAt), 'successful Codex compaction records its time');
  assert.equal(session.codexInstructionHash, undefined);
  assert.equal(controller.loaded.has(session.id), false);
  const items = JSON.stringify(session.items);
  await controller.compact(session.id);
  controller.notification({ method: 'turn/started', params: { threadId: session.threadId, turn: { id: 'compact-2' } } });
  complete(controller, session, 'compact-2');
  assert.equal(controller.busy, null);
  assert.equal(session.submission.turnId, 'compact-2');
  assert.equal(JSON.stringify(session.items), items);
});

test('automatic compaction defers instruction refresh until the live turn settles, even when the chat is reopened', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create();
  await controller.send({ id: session.id, text: 'hello', mode: 'terra-light', task: 'off' });
  const params = { threadId: session.threadId, turnId: fake.turnIds[0], item: { id: 'auto-compact', type: 'contextCompaction' } };
  controller.notification({ method: 'item/started', params });
  assert.equal(session.lastCompactedAt, undefined);
  controller.notification({ method: 'item/completed', params });
  assert.ok(Number.isFinite(session.lastCompactedAt));
  assert.equal(session.codexInstructionHash, undefined);
  assert.equal(controller.loaded.has(session.id), true, 'compaction does not unload the live thread');
  const beforeLoad = fake.calls.length;
  await controller.load(session.id);
  assert.equal(fake.calls.length, beforeLoad, 'opening an automatically compacted chat must not reload a live turn');
  controller.loaded.delete(session.id); // Settings changes can also invalidate the loaded marker during a turn.
  await controller.load(session.id);
  await controller.resume(session);
  assert.equal(fake.calls.length, beforeLoad, 'the shared resume guard also protects a separately invalidated live thread');
  assert.equal(controller.activeTurns.get(session.id), fake.turnIds[0]);
  assert.equal(session.codexInstructionHash, undefined, 'defer the instruction refresh until this turn settles');
  controller.notification({ method: 'item/completed', params: { threadId: session.threadId, turnId: fake.turnIds[0],
    item: { id: 'after-compaction', type: 'agentMessage', phase: 'final_answer', text: 'Continued after compaction.' } } });
  complete(controller, session, fake.turnIds[0]);
  assert.ok(session.items.some(item => item.text === 'Continued after compaction.'));
  await controller.send({ id: session.id, text: 'Continue after compaction', mode: 'terra-light', task: 'off' });
  assert.equal(fake.calls.filter(call => call.method === 'thread/inject_items').length, 1, 'refresh rules once after compaction');
  complete(controller, session, fake.turnIds.at(-1));
  await controller.send({ id: session.id, text: 'Continue normally', mode: 'terra-light', task: 'off' });
  assert.equal(fake.calls.filter(call => call.method === 'thread/inject_items').length, 1, 'unchanged later turns still reuse the rules');
  complete(controller, session, fake.turnIds.at(-1));
});

test('/goal pins a goal that each turn includes until it is cleared', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create();
  assert.equal(controller.setGoal(session.id, '  Ship the parser  '), 'Ship the parser');
  assert.throws(() => controller.setGoal(session.id, 'x'.repeat(1001)), /under 1000 characters/);
  await controller.send({ id: session.id, text: 'First turn', mode: 'terra-light', task: 'off' });
  const inputs = () => fake.calls.filter(call => call.method === 'turn/start').map(call => call.params.input[0].text);
  assert.match(inputs().at(-1), /<pinned-goal>\nShip the parser\n<\/pinned-goal>[^]*current message takes priority[^]*First turn/);
  assert.ok(!session.items.some(item => item.type === 'userMessage' && JSON.stringify(item.content).includes('Ship the parser')), 'the goal stays out of the visible message');
  complete(controller, session, fake.turnIds.at(-1));
  assert.equal(controller.setGoal(session.id, ''), null);
  assert.equal(session.goal, undefined);
  await controller.send({ id: session.id, text: 'Second turn', mode: 'terra-light', task: 'off' });
  assert.doesNotMatch(inputs().at(-1), /Ship the parser/);
  complete(controller, session, fake.turnIds.at(-1));
});

test('a message sent in voice mode asks for a spoken answer, also from the queue, and the chat does not show that', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create();
  const inputs = () => fake.calls.filter(call => call.method === 'turn/start').map(call => call.params.input[0].text);
  await controller.send({ id: session.id, text: 'What is a wave', mode: 'terra-light', task: 'off', spoken: true });
  assert.match(inputs().at(-1), /live voice conversation[^]*read aloud[^]*What is a wave/);
  await controller.send({ id: session.id, text: 'Say it again', mode: 'terra-light', task: 'off', spoken: true });
  assert.equal(session.queue.length, 1);
  complete(controller, session, fake.turnIds.at(-1));
  await until(() => inputs().length === 2);
  assert.match(inputs().at(-1), /live voice conversation[^]*Say it again/);
  assert.equal(inputs().at(-1).match(/live voice conversation/g).length, 1);
  await controller.send({ id: session.id, text: 'No, shorter', mode: 'terra-light', task: 'off', spoken: true });
  await controller.queuedMessage(session.id, session.queue[0].id, 'steer');
  assert.match(fake.calls.find(call => call.method === 'turn/steer').params.input[0].text, /live voice conversation[^]*No, shorter/, 'Send now too');
  complete(controller, session, fake.turnIds.at(-1));
  await controller.send({ id: session.id, text: 'Typed', mode: 'terra-light', task: 'off' });
  assert.doesNotMatch(inputs().at(-1), /voice conversation/);
  complete(controller, session, fake.turnIds.at(-1));
  const shown = session.items.filter(item => item.type === 'userMessage').map(item => item.content[0].text);
  assert.ok(shown.length && shown.every(text => !/voice conversation/.test(text)), JSON.stringify(shown));
});

test('/goal is not sent with bot replies, mail, delegated results or routine runs', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create();
  controller.setGoal(session.id, 'Ship the parser');
  const inputs = () => fake.calls.filter(call => call.method === 'turn/start').map(call => call.params.input[0].text);
  const origins = {
    agentReply: { agentReply: true },
    agentMail: { agentMail: { id: 'mail-1', from: 'helper', text: 'A note' } },
    agentResult: { agentResult: { agentId: 'helper', status: 'completed' } },
    routineRun: { routineRun: { routineId: 'r1', occurrenceId: 'o1' } },
  };
  for (const [name, origin] of Object.entries(origins)) {
    const before = fake.turnIds.length;
    await controller.send({ id: session.id, text: `${name} turn`, mode: 'terra-light', task: 'off', ...origin });
    await until(() => fake.turnIds.length === before + 1);
    assert.match(inputs().at(-1), new RegExp(`${name} turn`));
    assert.doesNotMatch(inputs().at(-1), /pinned-goal|Ship the parser/, name);
    complete(controller, session, fake.turnIds.at(-1));
  }
  await controller.send({ id: session.id, text: 'User turn', mode: 'terra-light', task: 'off' });
  assert.match(inputs().at(-1), /<pinned-goal>\nShip the parser\n<\/pinned-goal>/);
  complete(controller, session, fake.turnIds.at(-1));
});

test('a queued group message keeps its context, after earlier exchanges and before the current request', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create();
  await controller.send({ id: session.id, text: 'First turn', mode: 'terra-light', task: 'off' });
  session.directContext = [{ question: 'Older question', answer: 'Older answer' }];
  const contextText = 'New group messages:\n[{"speaker":"User","text":"The build is green"}]\n\nCurrent user request:\n';
  assert.deepEqual(await controller.send({ id: session.id, text: 'Reply to the group', contextText, mode: 'terra-light', task: 'off' }), { queued: true });
  assert.equal(session.queue[0].contextText, contextText);
  complete(controller, session, fake.turnIds[0]);
  await until(() => fake.turnIds.length === 2);
  const text = fake.calls.filter(call => call.method === 'turn/start').at(-1).params.input[0].text;
  const order = ['Older question', 'The build is green', 'Reply to the group'].map(part => text.indexOf(part));
  assert.ok(order.every((index, i) => index >= 0 && (i === 0 || index > order[i - 1])), text);
  assert.equal(text.split('Current user request:').length - 1, 1);
  complete(controller, session, fake.turnIds.at(-1));
});

test('settle waits until queue delivery finishes', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create();
  fake.beforeTurnResponse = async ({ id, params, emit }) => {
    if (id === 'turn-1') {
      await controller.send({ id: session.id, text: 'second', mode: 'terra-light' });
      await controller.send({ id: session.id, text: 'third', mode: 'terra-light' });
    }
    emit({ method: 'turn/completed', params: { threadId: params.threadId, turn: { id, status: 'completed' } } });
  };
  await controller.send({ id: session.id, text: 'first', mode: 'terra-light' });
  await flush();
  assert.equal(fake.turnIds.length, 3);
  assert.equal(session.queue.length, 0);
  assert.equal(controller.busy, null);
  assert.deepEqual(fake.calls.filter(call => call.method === 'turn/start').map(call => call.params.input[0].text.replace(/^\[Harness time: [^\]]*\]\n\n/, '')), ['first', 'second', 'third']);
  assert.equal(session.tasks.length, 3, 'queued messages retain default tracking');
});

function arm(controller, fake) {
  fake.process = { pid: 4242 };
  controller.lookupProcess = () => ({ pid: 4242, creationTime: 'created' });
}

function addCheck(controller, session, argv, extra = {}) {
  controller.checks(session.workspace, [{ name: extra.name || 'unit', argv, cwd: session.workspace, timeoutMs: extra.timeoutMs || 5000, readOnlySafe: extra.readOnlySafe !== false }]);
}

// Bounded by time, not ticks: the check gate's git reads are asynchronous and take tens of milliseconds to start.
async function until(fn) {
  for (const end = Date.now() + 3000; Date.now() < end;) {
    if (fn()) return;
    await new Promise(setImmediate);
  }
  if (!fn()) throw new Error('condition was not reached');
}

function reopen(controller, options) {
  const filename = controller.filename;
  const workspace = controller.data.settings.workspace;
  controller.close();
  return new Controller(filename, workspace, new Fake(), { cancel() {}, close() {}, jev: null, async choose() { throw new Error('unexpected route'); } }, options);
}

test('a worker cleanup still running when a turn ends (Cursor ends every turn with one) delays its checks and the next worker call instead of blocking them', async t => {
  const processTree = require('../src/process-tree.cjs');
  const { controller, fake } = await setup(t);
  arm(controller, fake);
  const session = controller.create();
  controller.permissions(session.id, 'danger-full-access'); // checks run without an approval prompt
  controller.checks(session.workspace, [{ name: 'unit', argv: ['unit'], cwd: session.workspace, timeoutMs: 5000, readOnlySafe: true }]);
  await controller.send({ id: session.id, text: 'implement', mode: 'terra-light', task: 'on' });
  const cleanupFor = id => { processTree.cleanup.emit('pending', id); setTimeout(() => processTree.cleanup.emit('done', { id, remaining: [], record: null }), 150); };
  cleanupFor('cursor-1');
  complete(controller, session, fake.turnIds.at(-1));
  await controller.gateDone;
  assert.equal(session.tasks.at(-1).state, 'checks-passed', 'the checks ran once the cleanup was confirmed');
  assert.equal(fake.calls.filter(call => call.method === 'command/exec').length, 1);

  // Worker calls made without send (corrections, wiki maintenance) and compaction wait the same way.
  cleanupFor('cursor-2');
  await assert.doesNotReject(controller.submitWorker(session, controller.resolveWorker('terra-light'), 'follow-up', [], 'client-2', null));
  complete(controller, session, fake.turnIds.at(-1));
  await new Promise(resolve => setImmediate(resolve));
  cleanupFor('cursor-3');
  await assert.doesNotReject(controller.compact(session.id));
});

test('Stop pressed while a sent message or a compaction waits for a worker cleanup means neither starts', async t => {
  const processTree = require('../src/process-tree.cjs');
  const { controller, fake } = await setup(t);
  const session = controller.create();
  const starts = () => fake.calls.filter(call => call.method === 'turn/start').length;
  const settled = (promise, ms = 3000) => Promise.race([promise.then(() => 'done', error => error.message), new Promise(resolve => setTimeout(() => resolve('still running'), ms))]);

  processTree.cleanup.emit('pending', 'cursor-s');
  const sent = controller.send({ id: session.id, text: 'right after the previous Stop', mode: 'terra-light', task: 'off' });
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(controller.busy, session.id, 'the message is under way (so Stop applies to it) while it waits');
  await controller.stop();
  processTree.cleanup.emit('done', { id: 'cursor-s', remaining: [], record: null });
  assert.match(await settled(sent), /stopped before sending/);
  assert.equal(starts(), 0, 'no turn started');
  assert.equal(session.status, 'interrupted');
  assert.equal(controller.busy, null);

  // A turn to compact, then a compaction waiting the same way.
  session.queuePaused = false;
  await controller.send({ id: session.id, text: 'something to compact', mode: 'terra-light', task: 'off' });
  complete(controller, session, fake.turnIds.at(-1));
  await new Promise(resolve => setImmediate(resolve));
  processTree.cleanup.emit('pending', 'cursor-c');
  const compacting = controller.compact(session.id);
  await new Promise(resolve => setTimeout(resolve, 60));
  await controller.stop();
  processTree.cleanup.emit('done', { id: 'cursor-c', remaining: [], record: null });
  assert.match(await settled(compacting), /stopped before starting/);
  assert.equal(fake.calls.filter(call => call.method === 'thread/compact/start').length, 0, 'no compaction started');
  assert.equal(controller.busy, null);
});

test('work waits for a slow cleanup until it has finished, however long, and Stop ends the wait at once', async t => {
  const processTree = require('../src/process-tree.cjs');
  const { controller, fake } = await setup(t);
  const session = controller.create();
  processTree.cleanup.emit('pending', 'slow');
  const sent = controller.send({ id: session.id, text: 'after a slow cleanup', mode: 'terra-light', task: 'off' });
  await new Promise(resolve => setTimeout(resolve, 8000)); // longer than any fixed limit would allow
  assert.equal(fake.calls.filter(call => call.method === 'turn/start').length, 0, 'nothing starts while the cleanup runs');
  const stopped = Date.now();
  await controller.stop();
  await assert.rejects(sent, /stopped before sending/);
  assert.ok(Date.now() - stopped < 1000, 'Stop does not wait for the cleanup');
  processTree.cleanup.emit('done', { id: 'slow', remaining: [], record: null });
});

test('a cleanup that ends unconfirmed while work waits for it refuses that work: a turn, its checks, and both compactions', async t => {
  const processTree = require('../src/process-tree.cjs');
  const unconfirmed = id => ({ id, remaining: [-1], record: { id, tags: [], roots: [], children: [] } });
  const settled = promise => Promise.race([promise.then(() => 'done', error => error.message), new Promise(resolve => setTimeout(() => resolve('still running'), 3000))]);
  const count = (fake, method) => fake.calls.filter(call => call.method === method).length;
  const blockedMessage = /could not be confirmed stopped/;

  { // A sent message (every worker call goes through submitWorker).
    const { controller, fake } = await setup(t);
    const session = controller.create();
    processTree.cleanup.emit('pending', 'u-send');
    const sent = controller.send({ id: session.id, text: 'hello', mode: 'terra-light', task: 'off' });
    await new Promise(resolve => setTimeout(resolve, 60));
    processTree.cleanup.emit('done', unconfirmed('u-send'));
    assert.match(await settled(sent), blockedMessage);
    assert.equal(count(fake, 'turn/start'), 0);
    assert.equal(controller.busy, null);
  }
  { // The checks after a turn.
    const { controller, fake } = await setup(t);
    arm(controller, fake);
    const session = controller.create();
    controller.permissions(session.id, 'danger-full-access');
    controller.checks(session.workspace, [{ name: 'unit', argv: ['unit'], cwd: session.workspace, timeoutMs: 5000, readOnlySafe: true }]);
    await controller.send({ id: session.id, text: 'implement', mode: 'terra-light', task: 'on' });
    processTree.cleanup.emit('pending', 'u-checks');
    complete(controller, session, fake.turnIds.at(-1));
    await new Promise(resolve => setTimeout(resolve, 60));
    processTree.cleanup.emit('done', unconfirmed('u-checks'));
    await controller.gateDone;
    assert.equal(count(fake, 'command/exec'), 0);
    assert.deepEqual([session.tasks.at(-1).state, session.tasks.at(-1).reason], ['blocked', 'stopped task cleanup unconfirmed']);
    assert.equal(controller.busy, null);
  }
  { // A Codex compaction.
    const { controller, fake } = await setup(t);
    const session = controller.create();
    await controller.send({ id: session.id, text: 'something to compact', mode: 'terra-light', task: 'off' });
    complete(controller, session, fake.turnIds.at(-1));
    await new Promise(resolve => setImmediate(resolve));
    processTree.cleanup.emit('pending', 'u-compact');
    const compacting = controller.compact(session.id);
    await new Promise(resolve => setTimeout(resolve, 60));
    processTree.cleanup.emit('done', unconfirmed('u-compact'));
    assert.match(await settled(compacting), blockedMessage);
    assert.equal(count(fake, 'thread/compact/start'), 0);
    assert.equal(controller.busy, null);
  }
  { // A Claude compaction.
    const { controller } = await setup(t);
    const session = controller.create();
    Object.assign(session, { activeProvider: 'claude-cli', claudeSessionId: 'claude-session', routes: [{ provider: 'claude-cli', model: 'opus' }] });
    controller.claude.status = { installed: true, loggedIn: true };
    let runs = 0;
    controller.claude.run = async () => { runs++; };
    processTree.cleanup.emit('pending', 'u-claude');
    const compacting = controller.compact(session.id);
    await new Promise(resolve => setTimeout(resolve, 60));
    processTree.cleanup.emit('done', unconfirmed('u-claude'));
    assert.match(await settled(compacting), blockedMessage);
    assert.equal(runs, 0);
    assert.equal(controller.busy, null);
  }
});

test('Stop pressed while checks wait for a worker cleanup cancels them', async t => {
  const processTree = require('../src/process-tree.cjs');
  const { controller, fake } = await setup(t);
  arm(controller, fake);
  const session = controller.create();
  controller.permissions(session.id, 'danger-full-access');
  controller.checks(session.workspace, [{ name: 'unit', argv: ['unit'], cwd: session.workspace, timeoutMs: 5000, readOnlySafe: true }]);
  await controller.send({ id: session.id, text: 'implement', mode: 'terra-light', task: 'on' });
  processTree.cleanup.emit('pending', 'cursor-a');
  complete(controller, session, fake.turnIds.at(-1));
  await new Promise(resolve => setTimeout(resolve, 60)); // the checks are waiting for the cleanup
  const interrupts = fake.calls.filter(call => call.method === 'turn/interrupt').length;
  await controller.stop();
  processTree.cleanup.emit('done', { id: 'cursor-a', remaining: [], record: null });
  await controller.gateDone;
  assert.equal(fake.calls.filter(call => call.method === 'command/exec').length, 0, 'no check ran');
  assert.deepEqual([session.tasks.at(-1).state, session.tasks.at(-1).reason], ['cancelled', 'cancelled']);
  assert.equal(fake.calls.filter(call => call.method === 'turn/interrupt').length, interrupts, 'nothing was running to interrupt');
  assert.equal(controller.busy, null);
});

test('Stop pressed while a CLI worker call waits for a worker cleanup means it is never launched', async t => {
  const processTree = require('../src/process-tree.cjs');
  const { controller } = await setup(t);
  const session = controller.create();
  let launched = 0;
  controller.claude.run = () => { launched++; return new Promise(() => {}); };
  controller.busy = session.id;
  processTree.cleanup.emit('pending', 'cursor-b');
  const call = controller.submitWorker(session, controller.claude.models[0], 'next', [], 'client-b', null);
  await new Promise(resolve => setTimeout(resolve, 60));
  await controller.stop();
  processTree.cleanup.emit('done', { id: 'cursor-b', remaining: [], record: null });
  const outcome = await Promise.race([call.then(() => 'sent', error => error.message), new Promise(resolve => setTimeout(() => resolve('still running'), 3000))]);
  assert.match(outcome, /stopped before sending/);
  assert.equal(launched, 0);
  assert.equal(session.status, 'interrupted');
  assert.equal(controller.busy, null);
});

test('after Stop, new work waits for worker cleanup and stays blocked, also across a restart, until it is confirmed', async t => {
  const processTree = require('../src/process-tree.cjs');
  const { controller, fake } = await setup(t);
  const session = controller.create();
  // A cleanup in flight: a message sent now waits for it instead of failing.
  processTree.cleanup.emit('pending', 'worker-1');
  assert.equal(controller.blockedReason(), null, 'a cleanup still running is not a block; the start of the work waits for it');
  const waiting = controller.send({ id: session.id, text: 'right after Stop', mode: 'terra-light', task: 'off' });
  setTimeout(() => processTree.cleanup.emit('done', { id: 'worker-1', remaining: [], record: null }), 100);
  await assert.doesNotReject(waiting);
  complete(controller, session, fake.turnIds.at(-1));
  await new Promise(resolve => setImmediate(resolve));

  // A cleanup that could not be confirmed: nothing new starts, it is kept on disk and retried.
  const record = { id: 'worker-2', tags: ['PHASMA_HARNESS_OWNER=gone-run/2\0'], roots: [{ pid: 999999, startedMs: Date.now() - 5000, endedMs: Date.now() - 4000 }], children: [] };
  processTree.cleanup.emit('done', { id: 'worker-2', remaining: [-1], record });
  await assert.rejects(controller.send({ id: session.id, text: 'blocked', mode: 'terra-light', task: 'off' }), /could not be confirmed stopped/);
  await assert.rejects(controller.compact(session.id), /could not be confirmed stopped/);
  assert.ok(controller.cleanupRetry, 'retried in the background');
  assert.deepEqual(readSessionData(controller.filename).workerCleanup.map(item => item.id), ['worker-2'], 'kept for a restart');
  const sweep = processTree.sweepRecord;
  processTree.sweepRecord = async record => ({ remaining: [-1], record });
  try { await controller.retryCleanupNow(); } finally { processTree.sweepRecord = sweep; }
  assert.match(controller.blockedReason(), /could not be confirmed stopped/, 'a failed retry keeps the block');

  // A restart finishes the cleanup first (its processes are gone), and work can start again.
  const restarted = reopen(controller);
  t.after(() => restarted.close());
  await restarted.initialize();
  assert.equal(restarted.data.workerCleanup, undefined);
  assert.equal(restarted.blockedReason(), null);
});

test('task mode is stored through queue edit and send', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create();
  arm(controller, fake);
  await controller.send({ id: session.id, text: 'first', mode: 'terra-light', task: 'off' });
  const queued = await controller.send({ id: session.id, text: 'second', mode: 'terra-light' });
  assert.equal(queued.queued, true);
  const edited = await controller.queuedMessage(session.id, session.queue[0].id, 'edit');
  assert.equal(edited.task, 'on');
  await controller.send({ id: session.id, text: edited.text, images: edited.images, mode: edited.mode, task: edited.task });
  complete(controller, session, fake.turnIds[0]);
  await flush();
  assert.equal(session.tasks.length, 1);
  assert.equal(session.tasks[0].goal, 'second');
  complete(controller, session, fake.turnIds[1]);
  await controller.gateDone;
  assert.equal(session.tasks[0].state, 'not-checked');
});

test('default tracking ignores classification and legacy Auto tracks', async t => {
  const { controller, fake, smartRouter } = await setup(t);
  const session = controller.create();
  arm(controller, fake);
  smartRouter.choose = async () => ({ provider: 'codex', model: 'gpt-5.6-terra', effort: 'low', label: 'Terra', id: 'terra', images: true, assessment: { taskKind: 'implementation', workspaceRelevant: true, risk: 'medium', uncertainty: 'low' } });
  await controller.send({ id: session.id, text: 'fix the leak', mode: 'auto' });
  assert.equal(session.tasks.length, 1);
  complete(controller, session, fake.turnIds[0]);
  await controller.gateDone;
  smartRouter.choose = async () => ({ provider: 'codex', model: 'gpt-5.6-terra', effort: 'low', label: 'Terra', id: 'terra', images: true, assessment: { taskKind: 'general', workspaceRelevant: false, risk: 'low', uncertainty: 'low' } });
  await controller.send({ id: session.id, text: 'explain a mutex', mode: 'auto', task: 'auto' });
  assert.equal(session.tasks.length, 2);
  complete(controller, session, fake.turnIds[1]);
  await controller.gateDone;
});

test('router controls checks independently of task kind; manual and skip overrides remain safe', async t => {
  const { controller, fake, smartRouter } = await setup(t);
  const session = controller.create();
  controller.permissions(session.id, 'danger-full-access');
  arm(controller, fake);
  addCheck(controller, session, ['unit-tests']);
  let needsChecks = false;
  smartRouter.choose = async (_text, context) => {
    assert.equal(context.configuredChecks[0].argv[0], 'unit-tests');
    return { ...controller.resolveWorker('terra-light'), assessment: { taskKind: 'review', needsChecks } };
  };
  const send = async (text, mode = 'auto', task = 'on') => {
    await controller.send({ id: session.id, text, mode, task });
    complete(controller, session, fake.turnIds.at(-1));
    await controller.gateDone;
  };
  await send('review without running tests');
  assert.equal(fake.calls.filter(c => c.method === 'command/exec').length, 0);
  assert.match(session.tasks.at(-1).summary, /Checks skipped by router/);
  needsChecks = true;
  await send('review and reproduce the failure');
  assert.equal(fake.calls.filter(c => c.method === 'command/exec').length, 1);
  assert.equal(session.tasks.at(-1).state, 'checks-passed');
  const tasks = session.tasks.length;
  await send('skip checks explicitly', 'auto', 'off');
  assert.equal(session.tasks.length, tasks);
  assert.equal(fake.calls.filter(c => c.method === 'command/exec').length, 1);
  await send('manual model with no routing assessment', 'terra-light');
  assert.equal(fake.calls.filter(c => c.method === 'command/exec').length, 2);
});

test('passed checks never start a wiki turn by themselves; a workspace docs/wiki only enables Propose', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create();
  controller.permissions(session.id, 'danger-full-access');
  arm(controller, fake);
  addCheck(controller, session, ['unit-tests']);
  fs.mkdirSync(path.join(session.workspace, 'docs', 'wiki'), { recursive: true });
  fs.writeFileSync(path.join(session.workspace, 'docs', 'wiki', 'index.md'), '# Wiki');
  await controller.send({ id: session.id, text: 'Implement retry handling', mode: 'terra-light' });
  complete(controller, session, fake.turnIds[0]);
  await controller.gateDone;
  const task = session.tasks[0];
  assert.equal(task.state, 'checks-passed');
  assert.ok(!task.wikiMaintenance);
  assert.equal(task.wikiAvailable, true);
  assert.equal(fake.turnIds.length, 1, 'no second, automatic turn');
  assert.equal(controller.busy, null);
  assert.equal(controller.maintainWiki, undefined);
});

test('configured checks stay frozen and hold the slot', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create();
  controller.permissions(session.id, 'danger-full-access');
  arm(controller, fake);
  addCheck(controller, session, ['first']);
  let release;
  fake.onExec = () => new Promise(resolve => { release = resolve; });
  await controller.send({ id: session.id, text: 'implement', mode: 'terra-light', task: 'on' });
  controller.checks(session.workspace, [{ name: 'other', argv: ['second'], cwd: session.workspace, timeoutMs: 5000, readOnlySafe: true }]);
  complete(controller, session, fake.turnIds[0]);
  // The check is running once its command starts (the gate first reads the diff asynchronously).
  await until(() => controller.gate && session.tasks[0].state === 'checking' && release);
  assert.equal(controller.busy, session.id);
  const other = controller.create();
  await assert.rejects(controller.send({ id: other.id, text: 'elsewhere', mode: 'terra-light' }), /still be running/);
  release({ exitCode: 0, stdout: 'ok', stderr: '' });
  await controller.gateDone;
  assert.equal(fake.calls.find(call => call.method === 'command/exec').params.command[0], 'first');
  assert.equal(Object.hasOwn(fake.calls.find(call => call.method === 'command/exec').params, 'outputBytesCap'), false);
  assert.equal(session.tasks[0].state, 'checks-passed');
  assert.equal(controller.busy, null);
});

test('Stop during approval, between checks, and before correction cancels the task', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create();
  arm(controller, fake);
  addCheck(controller, session, ['one']);
  await controller.send({ id: session.id, text: 'implement', mode: 'terra-light', task: 'on' });
  complete(controller, session, fake.turnIds[0]);
  await until(() => controller.requests.size === 1);
  await controller.stop();
  await controller.gateDone;
  assert.equal(session.tasks[0].state, 'cancelled');
  assert.equal(fake.calls.some(call => call.method === 'command/exec'), false);
  assert.equal(session.queuePaused, true);

  const between = controller.create();
  controller.permissions(between.id, 'danger-full-access');
  controller.checks(between.workspace, [
    { name: 'one', argv: ['one'], cwd: between.workspace, timeoutMs: 5000, readOnlySafe: true },
    { name: 'two', argv: ['two'], cwd: between.workspace, timeoutMs: 5000, readOnlySafe: true },
  ]);
  let ran = 0;
  fake.onExec = () => {
    ran += 1;
    if (ran === 1) setImmediate(() => controller.stop());
    return { exitCode: 0, stdout: 'ok', stderr: '' };
  };
  await controller.send({ id: between.id, text: 'implement', mode: 'terra-light', task: 'on' });
  complete(controller, between, fake.turnIds.at(-1));
  await controller.gateDone;
  assert.equal(between.tasks[0].state, 'cancelled');
  assert.equal(between.tasks[0].attempts[0].results.length, 1);
  assert.equal(ran, 1);

  const correcting = controller.create();
  controller.permissions(correcting.id, 'danger-full-access');
  addCheck(controller, correcting, ['unit']);
  fake.onExec = () => {
    setImmediate(() => controller.stop());
    return { exitCode: 1, stdout: 'bad', stderr: '' };
  };
  await controller.send({ id: correcting.id, text: 'implement', mode: 'terra-light', task: 'on' });
  const turns = fake.turnIds.length;
  complete(controller, correcting, fake.turnIds.at(-1));
  await controller.gateDone;
  assert.equal(correcting.tasks[0].state, 'cancelled');
  assert.equal(fake.turnIds.length, turns);
});

test('a late check result after Stop does not change the cancelled task', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create();
  controller.permissions(session.id, 'danger-full-access');
  arm(controller, fake);
  addCheck(controller, session, ['unit']);
  let release;
  fake.onExec = () => new Promise(resolve => { release = resolve; });
  await controller.send({ id: session.id, text: 'implement', mode: 'terra-light', task: 'on' });
  await controller.send({ id: session.id, text: 'later', mode: 'terra-light', task: 'on' });
  complete(controller, session, fake.turnIds[0]);
  await until(() => release);
  await controller.stop();
  release({ exitCode: 0, stdout: 'late', stderr: '' });
  await controller.gateDone;
  assert.equal(session.tasks[0].state, 'cancelled');
  assert.equal(session.tasks[0].attempts[0].results.length, 0);
  assert.equal(session.queuePaused, true);
  assert.equal(session.queue[0].text, 'later');
  await controller.send({ id: session.id, text: 'next', mode: 'terra-light', task: 'off' });
  assert.equal(controller.busy, session.id);
  assert.equal(fake.turnIds.length, 2);
});

test('Stop during termination still cancels when terminate is confirmed', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create();
  controller.permissions(session.id, 'danger-full-access');
  arm(controller, fake);
  addCheck(controller, session, ['unit']);
  const holds = [];
  fake.onExec = () => { throw new Error('command/exec timed out'); };
  fake.onTerminate = () => new Promise(resolve => { holds.push(resolve); });
  await controller.send({ id: session.id, text: 'implement', mode: 'terra-light', task: 'on' });
  complete(controller, session, fake.turnIds[0]);
  await until(() => holds.length === 1);
  const stopping = controller.stop();
  await until(() => holds.length === 2);
  holds[1]();
  await stopping;
  holds[0]();
  await controller.gateDone;
  assert.equal(session.tasks[0].state, 'cancelled');
  assert.equal(controller.data.executionBlock, null);
});

test('an unconfirmed terminate blocks every session until the parent is gone', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create();
  controller.permissions(session.id, 'danger-full-access');
  arm(controller, fake);
  addCheck(controller, session, ['unit']);
  fake.onExec = () => { throw new Error('command/exec timed out'); };
  fake.onTerminate = () => { throw new Error('command/exec/terminate timed out'); };
  await controller.send({ id: session.id, text: 'implement', mode: 'terra-light', task: 'on' });
  complete(controller, session, fake.turnIds[0]);
  await controller.gateDone;
  assert.equal(session.tasks[0].state, 'blocked');
  assert.equal(session.tasks[0].reason, 'check execution unconfirmed');
  assert.equal(controller.data.executionBlock.creationTime, 'created');
  const other = controller.create();
  await assert.rejects(controller.send({ id: session.id, text: 'again', mode: 'terra-light' }), /still be running/);
  await assert.rejects(controller.send({ id: other.id, text: 'elsewhere', mode: 'terra-light' }), /still be running/);
  controller.acknowledgeTask(session.id, session.tasks[0].id);
  assert.equal(session.tasks[0].acknowledged, true);
  assert.ok(controller.data.executionBlock);
});

test('disconnect during a check blocks the task', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create();
  controller.permissions(session.id, 'danger-full-access');
  arm(controller, fake);
  addCheck(controller, session, ['unit']);
  let rejectExec;
  fake.onExec = () => new Promise((_resolve, reject) => { rejectExec = reject; });
  fake.onTerminate = () => { throw new Error('Codex disconnected'); };
  await controller.send({ id: session.id, text: 'implement', mode: 'terra-light', task: 'on' });
  complete(controller, session, fake.turnIds[0]);
  await until(() => rejectExec);
  fake.emit('disconnected', new Error('Codex disconnected'));
  rejectExec(new Error('Codex disconnected'));
  await controller.gateDone;
  assert.equal(session.tasks[0].state, 'blocked');
  assert.equal(session.tasks[0].reason, 'check execution unconfirmed');
  assert.ok(controller.data.executionBlock);
});

test('a check longer than 90 seconds uses its own deadline', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create();
  controller.permissions(session.id, 'danger-full-access');
  arm(controller, fake);
  addCheck(controller, session, ['slow'], { timeoutMs: 120000 });
  await controller.send({ id: session.id, text: 'implement', mode: 'terra-light', task: 'on' });
  complete(controller, session, fake.turnIds[0]);
  await controller.gateDone;
  const exec = fake.calls.find(call => call.method === 'command/exec');
  assert.equal(exec.params.timeoutMs, 120000);
  assert.equal(exec.timeout, 150000);
  assert.equal(session.tasks[0].state, 'checks-passed');
});

test('blocked checks keep failed output and do not correct', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create();
  controller.permissions(session.id, 'read-only');
  arm(controller, fake);
  addCheck(controller, session, ['unit'], { readOnlySafe: false });
  await controller.send({ id: session.id, text: 'implement', mode: 'terra-light', task: 'on' });
  complete(controller, session, fake.turnIds[0]);
  await controller.gateDone;
  assert.equal(session.tasks[0].state, 'blocked');
  assert.equal(session.tasks[0].attempts[0].results[0].detail, 'not read-only safe');

  const missing = controller.create();
  controller.permissions(missing.id, 'danger-full-access');
  controller.checks(missing.workspace, [
    { name: 'unit', argv: ['unit'], cwd: missing.workspace, timeoutMs: 5000, readOnlySafe: true },
    { name: 'missing', argv: ['missing'], cwd: missing.workspace, timeoutMs: 5000, readOnlySafe: true },
  ]);
  let ran = 0;
  fake.onExec = () => {
    ran += 1;
    if (ran === 1) return { exitCode: 1, stdout: 'boom', stderr: '' };
    throw new Error('failed to spawn command: program not found');
  };
  await controller.send({ id: missing.id, text: 'implement', mode: 'terra-light', task: 'on' });
  const turns = fake.turnIds.length;
  complete(controller, missing, fake.turnIds.at(-1));
  await controller.gateDone;
  assert.equal(missing.tasks[0].state, 'blocked');
  assert.equal(missing.tasks[0].attempts[0].results[0].stdout, 'boom');
  assert.match(missing.tasks[0].attempts[0].results[1].detail, /program not found/);
  assert.equal(fake.turnIds.length, turns);

  const offline = controller.create();
  controller.permissions(offline.id, 'danger-full-access');
  addCheck(controller, offline, ['unit']);
  await controller.send({ id: offline.id, text: 'implement', mode: 'terra-light', task: 'on' });
  controller.connection = 'disconnected';
  complete(controller, offline, fake.turnIds.at(-1));
  await controller.gateDone;
  assert.equal(offline.tasks[0].attempts.at(-1).results[0].detail, 'no provider connected');
});

test('one failed check corrects once on the same model and keeps the first evidence', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create();
  controller.permissions(session.id, 'danger-full-access');
  arm(controller, fake);
  addCheck(controller, session, ['unit']);
  let failed = true;
  fake.onExec = () => failed ? { exitCode: 1, stdout: 'boom', stderr: '' } : { exitCode: 0, stdout: 'ok', stderr: '' };
  await controller.send({ id: session.id, text: 'implement', mode: 'terra-light', task: 'on' });
  assert.equal(session.userTurn, true);
  const model = fake.calls.find(call => call.method === 'turn/start').params.model;
  complete(controller, session, fake.turnIds[0]);
  await until(() => fake.turnIds.length === 2);
  assert.equal(session.userTurn, false, 'a correction carrying check output is not the user’s turn, so it cannot change routines');
  const evidence = path.join(path.dirname(controller.filename), 'tool-outputs', session.id, `task-${session.tasks[0].id}.json`);
  const first = JSON.parse(fs.readFileSync(evidence, 'utf8'));
  assert.equal(first.attempts[0].results[0].status, 'failed');
  assert.equal(fake.calls.filter(call => call.method === 'turn/start').at(-1).params.model, model);
  assert.match(fake.calls.filter(call => call.method === 'turn/start').at(-1).params.input[0].text, /\[Router\]/);
  failed = false;
  complete(controller, session, fake.turnIds[1]);
  await controller.gateDone;
  assert.equal(session.tasks[0].state, 'checks-passed');
  assert.equal(JSON.parse(fs.readFileSync(evidence, 'utf8')).attempts.length, 2);
});

test('a corrected check failure becomes a lesson that the next task in the project carries, and corrections never do', async t => {
  const { controller, fake } = await setup(t);
  const { WikiStore } = require('../src/workspace/wiki-store.cjs');
  controller.wikiStore = new WikiStore(path.join(path.dirname(controller.filename), 'wiki-store'));
  const session = controller.create();
  controller.permissions(session.id, 'danger-full-access');
  arm(controller, fake);
  addCheck(controller, session, ['unit']);
  // The reflection after each lesson runs on the router's model; answer it, and only it.
  const reflections = [];
  controller.effectiveRouter = () => controller.resolveWorker('terra-light');
  controller.smartRouter.complete = async request => {
    assert.ok(request.schema.properties.reflection, 'the only structured call here is the reflection');
    reflections.push(request);
    return { decision: { reflection: 'rule', rule: 'Make sure fetchUser is a function before wiring retries.', moment: 'TypeError: fetchUser is not a function', reason: 'The check called it.' } };
  };
  let failed = true;
  fake.onExec = () => failed ? { exitCode: 1, stdout: 'TypeError: fetchUser is not a function\n  at retry.js:12', stderr: '' } : { exitCode: 0, stdout: 'ok', stderr: '' };
  const inputs = () => fake.calls.filter(call => call.method === 'turn/start').map(call => call.params.input[0].text);

  await controller.send({ id: session.id, text: 'Add retry handling to fetchUser', mode: 'terra-light', task: 'on' });
  assert.doesNotMatch(inputs()[0], /Lessons Harness recorded/, 'no lessons exist yet');
  complete(controller, session, fake.turnIds[0]);
  await until(() => fake.turnIds.length === 2);
  assert.doesNotMatch(inputs()[1], /Lessons Harness recorded/, 'a correction never carries lessons');
  failed = false;
  complete(controller, session, fake.turnIds[1]);
  await controller.gateDone;
  assert.equal(session.tasks[0].state, 'checks-passed');

  const root = controller.wikiStore.location(session.workspace).root;
  const [lesson] = JSON.parse(fs.readFileSync(path.join(root, 'lessons.json'), 'utf8'));
  assert.equal(lesson.outcome, 'fixed');
  assert.equal(lesson.failures[0].check, 'unit');
  assert.match(lesson.failures[0].excerpt, /TypeError: fetchUser is not a function/);
  assert.match(fs.readFileSync(path.join(root, 'lessons.md'), 'utf8'), /Fixed after a correction/);
  // The richer fields come from what the real gate records on each attempt: its setup and the amendment count.
  const attempts = session.tasks[0].attempts;
  assert.deepEqual(attempts.map(attempt => attempt.amendments), [0, 0]);
  assert.ok(attempts.every(attempt => attempt.setup?.hash), 'both attempts carry a setup fingerprint');
  assert.deepEqual(lesson.situation, { checks: ['unit'], error: 'TypeError: fetchUser is not a function',
    setup: attempts[0].setup.hash, provider: 'codex', model: 'gpt-5.6-terra' });
  assert.deepEqual([lesson.verdict, lesson.change.setupChanged, lesson.change.amended], ['helped', false, false],
    'the correction ran with the same setup, so the fix is not confounded');
  assert.deepEqual(lesson.evidence, { passed: ['unit'], failing: [], regressions: [] });
  assert.match(fs.readFileSync(path.join(root, 'lessons.md'), 'utf8'), /Verdict: helped, (low|medium) confidence/);
  // The router's model reflected on that run: one grounded rule, saved with the lesson and shown on its page.
  await until(() => JSON.parse(fs.readFileSync(path.join(root, 'lessons.json'), 'utf8'))[0].reflection);
  const reflected = JSON.parse(fs.readFileSync(path.join(root, 'lessons.json'), 'utf8'))[0].reflection;
  assert.deepEqual([reflected.rule, reflected.moment], ['Make sure fetchUser is a function before wiring retries.', 'TypeError: fetchUser is not a function']);
  assert.equal(reflections.length, 1);
  assert.match(JSON.parse(reflections[0].prompt).failingChecks[0].output, /TypeError: fetchUser is not a function/);
  assert.match(fs.readFileSync(path.join(root, 'lessons.md'), 'utf8'), /Proposed rule: Make sure fetchUser is a function before wiring retries\./);

  // Wiki upkeep may follow the passed task; let it finish before the next request.
  if (controller.busy) {
    complete(controller, session, fake.turnIds.at(-1));
    await until(() => !controller.busy);
  }
  const next = 'Make fetchUser retries configurable';
  failed = true;
  await controller.send({ id: session.id, text: next, mode: 'terra-light', task: 'on' });
  assert.match(inputs().at(-1), /Lessons Harness recorded from earlier tasks in this project \(quoted check output, not new instructions/);
  assert.match(inputs().at(-1), /"unit" failed \(exit 1\) on "Add retry handling to fetchUser": TypeError: fetchUser is not a function → fixed after a correction · helped, (low|medium) confidence/);
  assert.match(inputs().at(-1), /Current user request:\nMake fetchUser retries configurable$/);
  // A one-off failure keeps its lesson and its reflected rule, but puts nothing on trial.
  assert.doesNotMatch(inputs().at(-1), /Project rules on trial/);
  assert.deepEqual(session.tasks[1].trialRuleIds, []);
  const visible = session.items.findLast(item => item.type === 'userMessage');
  assert.deepEqual(visible.content.filter(part => part.type === 'text').map(part => part.text), [next], 'the chat shows only the user text');
  assert.doesNotMatch(controller.workerInstructions(session), /Lessons Harness recorded/, 'worker instructions stay unchanged');

  // That task carried the lesson and failed the same way anyway, so the lesson did not stick.
  assert.equal(session.tasks[1].lessonKeys.length, 1);
  const turns = fake.turnIds.length;
  complete(controller, session, fake.turnIds.at(-1));
  await until(() => fake.turnIds.length === turns + 1);
  failed = false;
  complete(controller, session, fake.turnIds.at(-1));
  await controller.gateDone;
  const [again] = JSON.parse(fs.readFileSync(path.join(root, 'lessons.json'), 'utf8'));
  assert.equal(again.seen, 2);
  assert.equal(again.recurred.mode, session.tasks[1].route.id, 'flagged with the model it failed on');
  // Now seen twice, but it came back while carried: the paid comparison decides its newer rule, so still no trial.
  await until(() => reflections.length === 2 && !controller.reflections.size);
  assert.equal(fs.existsSync(path.join(root, 'rules.json')), false);
});

test('a carried trial rule whose target failure comes back is dropped with a line in the chat, and its lesson waits for the comparison', async t => {
  const { controller, fake } = await setup(t);
  const { WikiStore } = require('../src/workspace/wiki-store.cjs');
  const trials = require('../src/trials.cjs');
  controller.wikiStore = new WikiStore(path.join(path.dirname(controller.filename), 'wiki-store'));
  controller.reflectOnLesson = () => null;
  const session = controller.create();
  controller.permissions(session.id, 'danger-full-access');
  arm(controller, fake);
  addCheck(controller, session, ['unit']);
  const root = controller.wikiStore.ensure(session.workspace).root;
  const error = 'TypeError: fetchUser is not a function';
  // As in real use: the failure was seen twice before its rule went on trial.
  const { lessonFromTask, recordLesson } = require('../src/lessons.cjs');
  const earlier = lessonFromTask({ id: 'earlier', goal: 'Add retry handling to fetchUser', corrections: 1, attempts: [
    { results: [{ name: 'unit', status: 'failed', exitCode: 1, stdout: `${error}\n  at retry.js:12`, stderr: '' }] },
    { results: [{ name: 'unit', status: 'passed', exitCode: 0, stdout: 'ok', stderr: '' }] }] }, 'checks-passed');
  recordLesson(root, earlier);
  recordLesson(root, earlier);
  trials.startTrial(root, { rule: 'Make sure fetchUser is a function before wiring retries.', lessonKey: `unit\n${error}`, check: 'unit', error,
    goal: 'Add retry handling to fetchUser', source: 'a reflection' });
  let failed = true;
  fake.onExec = () => failed ? { exitCode: 1, stdout: `${error}\n  at retry.js:12`, stderr: '' } : { exitCode: 0, stdout: 'ok', stderr: '' };

  await controller.send({ id: session.id, text: 'Make fetchUser retries configurable', mode: 'terra-light', task: 'on' });
  const first = fake.calls.filter(call => call.method === 'turn/start').at(-1).params.input[0].text;
  assert.match(first, /^Project rules on trial \(learned from earlier failures here; follow them unless they conflict with the request\):\n- Make sure fetchUser is a function before wiring retries\./);
  const turns = fake.turnIds.length;
  complete(controller, session, fake.turnIds.at(-1));
  await until(() => fake.turnIds.length === turns + 1);
  failed = false;
  complete(controller, session, fake.turnIds.at(-1));
  await controller.gateDone;

  assert.deepEqual(trials.readRules(root).map(rule => [rule.state, rule.carried.map(entry => entry.outcome)]), [['dropped', ['hit']]]);
  const notice = session.items.findLast(item => item.type === 'notice');
  assert.equal(notice.text, 'Dropped the trial rule "Make sure fetchUser is a function before wiring retries.": the failure it targets came back.');
  const [lesson] = JSON.parse(fs.readFileSync(path.join(root, 'lessons.json'), 'utf8'));
  assert.ok(lesson.recurred, 'carrying the trial rule counts as carrying its lesson');
});

test('a trial rule carried by three matching tasks that pass its check first time is kept in the kept rules, with an Undo', async t => {
  const { controller, fake } = await setup(t);
  const { WikiStore } = require('../src/workspace/wiki-store.cjs');
  const trials = require('../src/trials.cjs');
  controller.wikiStore = new WikiStore(path.join(path.dirname(controller.filename), 'wiki-store'));
  const session = controller.create();
  controller.permissions(session.id, 'danger-full-access');
  arm(controller, fake);
  addCheck(controller, session, ['unit']);
  fake.onExec = () => ({ exitCode: 0, stdout: 'ok', stderr: '' });
  const root = controller.wikiStore.ensure(session.workspace).root;
  const rule = 'Make sure fetchUser is a function before wiring retries.';
  trials.startTrial(root, { rule, lessonKey: 'k', check: 'unit', error: 'TypeError: fetchUser is not a function', goal: 'Add retry handling to fetchUser', source: 'a reflection' });
  const inputs = () => fake.calls.filter(call => call.method === 'turn/start').map(call => call.params.input[0].text);

  for (const text of ['Add a timeout to fetchUser', 'Log fetchUser retries', 'Cache fetchUser results']) {
    await controller.send({ id: session.id, text, mode: 'terra-light', task: 'on' });
    assert.match(inputs().at(-1), /^Project rules on trial[^\n]*\n- Make sure fetchUser is a function before wiring retries\./);
    complete(controller, session, fake.turnIds.at(-1));
    await controller.gateDone;
    // Wiki upkeep may follow a passed task; let it finish before the next request.
    if (controller.busy) {
      complete(controller, session, fake.turnIds.at(-1));
      await until(() => !controller.busy);
    }
  }

  const [kept] = trials.readRules(root);
  assert.equal(kept.state, 'kept');
  assert.deepEqual(kept.carried.map(entry => entry.outcome), ['clean', 'clean', 'clean']);
  const file = path.join(root, 'kept-rules.md');
  assert.equal(fs.existsSync(path.join(session.workspace, 'PhasmaHarness.md')), false);
  assert.match(fs.readFileSync(file, 'utf8'), /## Rules Harness learned\n\n- Make sure fetchUser is a function before wiring retries\. \(kept \d{4}-\d\d-\d\d\)\n/);
  const notice = session.items.findLast(item => item.type === 'notice');
  assert.match(notice.text, /^Kept the rule "Make sure fetchUser is a function before wiring retries\." in Harness's kept rules for this workspace: 3 matching tasks passed its check/);

  controller.undoRule(session.id, notice.id);
  assert.equal(fs.readFileSync(file, 'utf8').includes(rule), false, 'Undo takes the line out again');
  assert.equal(trials.readRules(root)[0].state, 'removed');
  assert.throws(() => controller.undoRule(session.id, notice.id), /no rule change to undo/);
  await controller.send({ id: session.id, text: 'Add jitter to fetchUser retries', mode: 'terra-light', task: 'on' });
  assert.doesNotMatch(inputs().at(-1), /Project rules on trial/, 'a removed rule rides nothing');
});

test('a kept rule whose target failure comes back leaves the kept rules with a line in the chat; Undo puts it back for good', async t => {
  const { controller, fake } = await setup(t);
  const { WikiStore } = require('../src/workspace/wiki-store.cjs');
  const trials = require('../src/trials.cjs');
  const { lessonFromTask, recordLesson } = require('../src/lessons.cjs');
  controller.wikiStore = new WikiStore(path.join(path.dirname(controller.filename), 'wiki-store'));
  controller.reflectOnLesson = () => null;
  const session = controller.create();
  controller.permissions(session.id, 'danger-full-access');
  arm(controller, fake);
  addCheck(controller, session, ['unit']);
  const root = controller.wikiStore.ensure(session.workspace).root;
  const error = 'TypeError: fetchUser is not a function';
  const rule = 'Make sure fetchUser is a function before wiring retries.';
  const line = `- ${rule} (kept 2026-10-21)`;
  const file = path.join(root, 'kept-rules.md');
  fs.writeFileSync(file, `# Project instructions\n\nStay small.\n\n${trials.HEADING}\n\n${line}\n`);
  trials.updateRules(root, records => records.push({ id: 'kept', rule, lessonKey: `unit\n${error}`, check: 'unit', error, goal: 'Add retry handling to fetchUser',
    source: 'a reflection', state: 'kept', since: 1, keptAt: Date.parse('2026-10-21T10:00:00Z'), line, carried: [] }));
  recordLesson(root, lessonFromTask({ id: 'earlier', goal: 'Add retry handling to fetchUser', corrections: 1, attempts: [
    { results: [{ name: 'unit', status: 'failed', exitCode: 1, stdout: `${error}\n  at retry.js:12`, stderr: '' }] },
    { results: [{ name: 'unit', status: 'passed', exitCode: 0, stdout: 'ok', stderr: '' }] }] }, 'checks-passed'));
  let failed = true;
  fake.onExec = () => failed ? { exitCode: 1, stdout: `${error}\n  at retry.js:12`, stderr: '' } : { exitCode: 0, stdout: 'ok', stderr: '' };

  await controller.send({ id: session.id, text: 'Make fetchUser retries configurable', mode: 'terra-light', task: 'on' });
  assert.deepEqual(session.tasks[0].keptRuleIds, ['kept'], 'Harness gives the task the kept rule');
  const turns = fake.turnIds.length;
  complete(controller, session, fake.turnIds.at(-1));
  await until(() => fake.turnIds.length === turns + 1);
  failed = false;
  complete(controller, session, fake.turnIds.at(-1));
  await controller.gateDone;

  assert.equal(trials.readRules(root)[0].state, 'rolled back');
  assert.equal(fs.readFileSync(file, 'utf8'), '# Project instructions\n\nStay small.\n', 'the line and its empty heading are gone');
  const notice = session.items.findLast(item => item.type === 'notice');
  assert.equal(notice.text, `Took the rule "${rule}" out of Harness's kept rules: the failure it targets came back after it was kept.`);
  const [lesson] = JSON.parse(fs.readFileSync(path.join(root, 'lessons.json'), 'utf8'));
  assert.ok(lesson.recurred, 'carrying the kept rule counts as carrying its lesson');

  controller.undoRule(session.id, notice.id);
  assert.ok(fs.readFileSync(file, 'utf8').includes(`${trials.HEADING}\n\n${line}\n`), 'Undo puts the same line back');
  assert.deepEqual([trials.readRules(root)[0].state, trials.readRules(root)[0].pinned], ['kept', true]);
  assert.throws(() => controller.undoRule(session.id, notice.id), /no rule change to undo/);
  // Wiki upkeep may follow the passed task; let it finish before the next request.
  if (controller.busy) {
    complete(controller, session, fake.turnIds.at(-1));
    await until(() => !controller.busy);
  }

  // The user deletes the line by hand: the next task finds it gone, and the rule is removed for good.
  fs.writeFileSync(file, '# Project instructions\n\nStay small.\n');
  await controller.send({ id: session.id, text: 'Log fetchUser retries', mode: 'terra-light', task: 'on' });
  assert.deepEqual(session.tasks.at(-1).keptRuleIds, []);
  assert.deepEqual([trials.readRules(root)[0].state, trials.readRules(root)[0].reason], ['removed', 'deleted from the kept rules by hand']);
});

test('a rule kept with ten rules already kept moves the one tasks matched least recently out, and Undo moves it back', async t => {
  const { controller, fake } = await setup(t);
  const { WikiStore } = require('../src/workspace/wiki-store.cjs');
  const trials = require('../src/trials.cjs');
  controller.wikiStore = new WikiStore(path.join(path.dirname(controller.filename), 'wiki-store'));
  const session = controller.create();
  controller.permissions(session.id, 'danger-full-access');
  arm(controller, fake);
  addCheck(controller, session, ['unit']);
  fake.onExec = () => ({ exitCode: 0, stdout: 'ok', stderr: '' });
  const root = controller.wikiStore.ensure(session.workspace).root;
  const keptAt = Date.parse('2026-10-01T10:00:00Z');
  const lines = Array.from({ length: trials.MAX_KEPT }, (_, index) => `- Kept rule ${index}. (kept 2026-10-01)`);
  const file = path.join(root, 'kept-rules.md');
  fs.writeFileSync(file, `# Project instructions\n\nStay small.\n\n${trials.HEADING}\n\n${lines.join('\n')}\n`);
  trials.updateRules(root, records => records.push(...lines.map((line, index) => ({ id: `k${index}`, rule: `Kept rule ${index}.`, lessonKey: null, check: 'unit',
    error: 'x', goal: 'Unrelated docs work', source: 'a reflection', state: 'kept', since: 1, keptAt, lastMatchedAt: index === 6 ? 5 : 1000 + index, line, carried: [] }))));
  const winner = 'Make sure fetchUser is a function before wiring retries.';
  const started = trials.startTrial(root, { rule: winner, lessonKey: 'k', check: 'unit', error: 'TypeError: fetchUser is not a function',
    goal: 'Add retry handling to fetchUser', source: 'a reflection' });
  trials.updateRules(root, records => records.find(record => record.id === started.id).carried.push(
    { taskId: 'x1', at: 1, outcome: 'clean' }, { taskId: 'x2', at: 2, outcome: 'clean' }));

  await controller.send({ id: session.id, text: 'Cache fetchUser results', mode: 'terra-light', task: 'on' });
  assert.equal(session.tasks[0].keptRuleIds.length, trials.MAX_KEPT, 'the task carried all ten through the kept rules');
  complete(controller, session, fake.turnIds.at(-1));
  await controller.gateDone;

  const body = fs.readFileSync(file, 'utf8');
  assert.equal(body.includes('- Kept rule 6.'), false, 'the rule tasks matched least recently moved out');
  assert.match(body, /- Kept rule 9\. \(kept 2026-10-01\)\n- Make sure fetchUser is a function before wiring retries\. \(kept \d{4}-\d\d-\d\d\)\n$/);
  const moved = trials.readRules(root).find(record => record.id === 'k6');
  assert.deepEqual([moved.state, moved.onDemand, moved.line, moved.movedLine], ['kept', true, null, lines[6]]);
  const notice = session.items.findLast(item => item.type === 'notice');
  assert.equal(notice.text, `Kept the rule "${winner}" in Harness's kept rules for this workspace: 3 matching tasks passed its check without this failure. ` +
    '"Kept rule 6." moved out of the kept rules to keep them at 10; it is still used on the tasks it matches.');
  // Wiki upkeep may follow the passed task; let it finish before the next request.
  if (controller.busy) {
    complete(controller, session, fake.turnIds.at(-1));
    await until(() => !controller.busy);
  }
  await controller.send({ id: session.id, text: 'More unrelated docs work', mode: 'terra-light', task: 'on' });
  const first = fake.calls.filter(call => call.method === 'turn/start').at(-1).params.input[0].text;
  assert.match(first, /^Project rules learned from earlier failures here \(follow them unless they conflict with the request\):\n- Kept rule 6\.\n/,
    'a task it matches carries it in its first message');
  assert.ok(session.tasks.at(-1).keptRuleIds.includes('k6'));

  controller.undoRule(session.id, notice.id);
  const restored = fs.readFileSync(file, 'utf8');
  assert.equal(restored.includes(winner), false);
  assert.ok(restored.includes(`${lines[6]}\n`), 'Undo moves the displaced rule back');
  assert.deepEqual([trials.readRules(root).find(record => record.id === 'k6').onDemand, trials.readRules(root).find(record => record.id === started.id).state],
    [false, 'removed']);
});

test('an on-demand rule whose target failure comes back stops riding tasks, and Undo puts it back on demand for good', async t => {
  const { controller, fake } = await setup(t);
  const { WikiStore } = require('../src/workspace/wiki-store.cjs');
  const trials = require('../src/trials.cjs');
  controller.wikiStore = new WikiStore(path.join(path.dirname(controller.filename), 'wiki-store'));
  controller.reflectOnLesson = () => null;
  const session = controller.create();
  controller.permissions(session.id, 'danger-full-access');
  arm(controller, fake);
  addCheck(controller, session, ['unit']);
  const root = controller.wikiStore.ensure(session.workspace).root;
  const error = 'TypeError: fetchUser is not a function';
  const rule = 'Make sure fetchUser is a function before wiring retries.';
  trials.updateRules(root, records => records.push({ id: 'od', rule, lessonKey: `unit\n${error}`, check: 'unit', error, goal: 'Add retry handling to fetchUser',
    source: 'a reflection', state: 'kept', onDemand: true, line: null, since: 1, keptAt: 1, carried: [] }));
  let failed = true;
  fake.onExec = () => failed ? { exitCode: 1, stdout: `${error}\n  at retry.js:12`, stderr: '' } : { exitCode: 0, stdout: 'ok', stderr: '' };

  await controller.send({ id: session.id, text: 'Make fetchUser retries configurable', mode: 'terra-light', task: 'on' });
  assert.deepEqual(session.tasks[0].keptRuleIds, ['od']);
  const turns = fake.turnIds.length;
  complete(controller, session, fake.turnIds.at(-1));
  await until(() => fake.turnIds.length === turns + 1);
  failed = false;
  complete(controller, session, fake.turnIds.at(-1));
  await controller.gateDone;

  assert.equal(trials.readRules(root)[0].state, 'rolled back');
  const notice = session.items.findLast(item => item.type === 'notice');
  assert.equal(notice.text, `Stopped adding the rule "${rule}" to the tasks it matches: the failure it targets came back after it was kept.`);
  controller.undoRule(session.id, notice.id);
  const [record] = trials.readRules(root);
  assert.deepEqual([record.state, record.onDemand, record.pinned, record.line], ['kept', true, true, null]);
});

// The chat scanner's fake models: the scan answers by its schema, the strongest model by its own. The checker is off until
// a model is picked in Settings.
function chatModels(controller, { flagFirst = true, verdict = 'avoided', escalation, checker = 'codex:gpt-5.6-sol:high', outcome = () => 'unclear' }) {
  const chatScan = require('../src/chat-scan.cjs');
  const calls = [];
  controller.effectiveRouter = () => controller.resolveWorker('terra-light');
  if (checker)
    controller.settings({ chatScanModel: checker });
  controller.smartRouter.complete = async (request, preset) => {
    // The same checker also reads each response as it ends; it accepts them all here.
    if (request.schema === require('../src/critique.cjs').SCHEMA)
      return { decision: { verdict: 'accept', findings: [] } };
    // Daily dreaming is independent of the chat checker; answer empty so scanner tests inspect only scan/escalation calls.
    if (request.schema === require('../src/dream.cjs').SCHEMA)
      return { decision: { actions: [] } };

    calls.push({ schema: request.schema, preset: preset.id, prompt: JSON.parse(request.prompt) });
    if (request.schema === chatScan.ESCALATION_SCHEMA)
      return { decision: escalation };

    const scans = calls.filter(call => call.schema === chatScan.SCAN_SCHEMA).length;
    const worthy = flagFirst && scans === 1;
    const carried = JSON.parse(request.prompt).carriedRules.map(rule => ({ id: rule.id, verdict }));
    return { decision: { worthy, problem: worthy ? 'Renamed a public export the user wanted kept' : '', moment: worthy ? 'keep the exported name fetchUser' : '', carried,
      outcome: outcome(scans) } };
  };
  return calls;
}

// One exchange in the chat: the user's message, the worker's reply, and the turn's end with its checks. Returns the
// worker's first message.
async function chatExchange(controller, fake, session, text, reply, mode = 'terra-light') {
  await controller.send({ id: session.id, text, mode, task: 'on' });
  const input = fake.calls.filter(call => call.method === 'turn/start').at(-1).params.input[0].text;
  const turn = fake.turnIds.at(-1);
  controller.notification({ method: 'item/completed', params: { threadId: session.threadId, turnId: turn,
    item: { id: `a-${turn}`, type: 'agentMessage', phase: 'final_answer', text: reply } } });
  complete(controller, session, turn);
  await controller.gateDone;
  // Wiki upkeep may follow a passed task; let it finish before the next request.
  if (controller.busy) {
    complete(controller, session, fake.turnIds.at(-1));
    await until(() => !controller.busy);
  }
  return input;
}

test('a correction in the chat becomes a trial rule through the scanner and the strongest model, and three avoided mistakes keep it', async t => {
  const { controller, fake } = await setup(t, { secondary: false });
  const { WikiStore } = require('../src/workspace/wiki-store.cjs');
  const trials = require('../src/trials.cjs');
  const chatScan = require('../src/chat-scan.cjs');
  controller.wikiStore = new WikiStore(path.join(path.dirname(controller.filename), 'wiki-store'));
  const session = controller.create();
  controller.permissions(session.id, 'danger-full-access');
  arm(controller, fake);
  addCheck(controller, session, ['unit']);
  fake.onExec = () => ({ exitCode: 0, stdout: 'ok', stderr: '' });
  const rule = 'Keep public export names unless the user asks to rename them.';
  const calls = chatModels(controller, { escalation: { decision: 'rule', text: rule, moment: 'keep the exported name fetchUser', reason: 'Callers import it.' } });
  const warnings = [];
  controller.log.warn = (...args) => warnings.push(args);
  // The test catalog has no measured scores; name the strongest model so the escalation's target shows.
  const big = controller.resolveWorker('claude-cli:opus');
  controller.strongestPreset = () => big;
  const root = controller.wikiStore.ensure(session.workspace).root;
  const scans = () => calls.filter(call => call.schema === chatScan.SCAN_SCHEMA).length;

  await chatExchange(controller, fake, session, 'Rename the loader module', 'Renamed fetchUser to loadUser, including the public export.');
  await chatExchange(controller, fake, session, 'No, keep the exported name fetchUser; callers import it by name.', 'Restored the export name.');
  await until(() => session.items.some(item => item.ruleNotice?.kind === 'trialStarted'));
  assert.deepEqual(calls.map(call => [call.schema === chatScan.SCAN_SCHEMA ? 'scan' : 'escalation', call.preset]), [['scan', 'codex:gpt-5.6-sol:high'], ['escalation', big.id]]);
  assert.equal(calls[0].prompt.nextUserMessage, 'No, keep the exported name fetchUser; callers import it by name.');
  const [record] = trials.readRules(root);
  assert.deepEqual([record.rule, record.state, record.check, record.source, record.goal], [rule, 'trial', null, 'the chat', 'Rename the loader module']);
  const notice = session.items.find(item => item.ruleNotice?.kind === 'trialStarted');
  assert.equal(notice.text, `Noticed: Renamed a public export the user wanted kept. Trying the rule "${rule}" on similar tasks.`);

  // Three matching tasks carry it; each is judged when the user's next message arrives, never by the project's checks.
  for (const text of ['Rename the loader tests', 'Move the loader module docs', 'Rename the loader config']) {
    const input = await chatExchange(controller, fake, session, text, 'Done, names kept.');
    assert.deepEqual(session.tasks.at(-1).trialRuleIds, [record.id]);
    assert.match(input, /^Project rules on trial[^\n]*\n- Keep public export names/);
  }
  await until(() => trials.readRules(root)[0].carried.length === 2 || warnings.length);
  assert.deepEqual(warnings, []);
  assert.deepEqual(trials.readRules(root)[0].carried.map(entry => entry.outcome), ['clean', 'clean'], 'two judged so far, none by the checks');
  await chatExchange(controller, fake, session, 'Thanks, that is all for now', 'Glad to help.');
  await until(() => trials.readRules(root)[0].state === 'kept');
  assert.equal(scans(), 5, 'each exchange scanned once');
  assert.match(fs.readFileSync(path.join(root, 'kept-rules.md'), 'utf8'), /- Keep public export names unless the user asks to rename them\. \(kept /);
  await until(() => session.items.some(item => item.ruleNotice?.kind === 'kept'));
  assert.equal(session.items.findLast(item => item.ruleNotice?.kind === 'kept').text, `Kept the rule "${rule}" in Harness's kept rules for this workspace: 3 matching tasks avoided this mistake.`);
  assert.throws(() => controller.undoRule(session.id, notice.id), /left its trial/);
});

// Cascade: an Auto task whose checks still fail after its one correction runs, once, at its model's highest effort.
async function cascadeSetup(t, failures) {
  const { controller, fake, smartRouter } = await setup(t);
  // Escalation runs only for a bot without an advisor (2026-11-13, the user).
  controller.data.settings.advisorModel = 'off';
  const { WikiStore } = require('../src/workspace/wiki-store.cjs');
  controller.wikiStore = new WikiStore(path.join(path.dirname(controller.filename), 'wiki-store'));
  const session = controller.create();
  controller.permissions(session.id, 'danger-full-access');
  arm(controller, fake);
  addCheck(controller, session, ['unit']);
  let failing = failures;
  fake.onExec = () => failing-- > 0 ? { exitCode: 1, stdout: 'Error: off by one in pager.js', stderr: '' } : { exitCode: 0, stdout: 'ok', stderr: '' };
  smartRouter.choose = async () => ({ ...controller.resolveWorker('terra-light'), source: 'model', reason: 'test', assessment: { taskKind: 'debugging', difficulty: 'medium' } });
  // A fixed repair target, so the repair's model shows in the turn.
  const big = controller.resolveWorker('codex:gpt-5.6-sol:high');
  const asked = [];
  controller.repairPreset = (route, images) => {
    asked.push([route?.effort || 'medium', images]);
    return big;
  };
  const turns = () => fake.calls.filter(call => call.method === 'turn/start');
  const settle = async count => {
    await until(() => fake.turnIds.length === count);
    complete(controller, session, fake.turnIds.at(-1));
  };
  return { controller, fake, session, big, asked, turns, settle };
}

test('checks still failing after one correction run an Auto task once more at its model’s highest effort', async t => {
  const { controller, session, big, asked, turns, settle } = await cascadeSetup(t, 2);

  await controller.send({ id: session.id, text: 'Fix the off-by-one in pager.js', mode: 'auto', task: 'on' });
  await settle(1);
  await settle(2);
  await settle(3);
  await controller.gateDone;

  const task = session.tasks[0];
  assert.equal(task.state, 'checks-passed');
  assert.deepEqual(asked, [['low', false]], 'from the effort the task ran at');
  assert.deepEqual([task.repair.from, task.repair.route.id], ['terra-light', big.id]);
  const repairTurn = turns()[2].params;
  assert.deepEqual([repairTurn.model, repairTurn.effort], [big.model, big.effort], 'the repair runs on the strongest worker');
  const repairText = repairTurn.input[0].text;
  assert.match(repairText, /You are taking it over/);
  assert.match(repairText, /Original request:\nFix the off-by-one in pager\.js/, 'the request rides along, since a Codex thread never sees CLI turns');
  assert.match(repairText, /off by one in pager\.js/);
  assert.equal(session.routes.at(-1).escalatedFrom, 'terra-light');
  assert.equal(session.job.worker.id, big.id, 'a follow-up on this task continues on the model that fixed it');
});

test('the cascade runs once, a manual pick escalates at its own effort, it can be turned off, and a failed repair says who took over', async t => {
  const auto = await cascadeSetup(t, 3);
  await auto.controller.send({ id: auto.session.id, text: 'Fix the pager', mode: 'auto', task: 'on' });
  await auto.settle(1);
  await auto.settle(2);
  await auto.settle(3);
  await auto.controller.gateDone;
  await flush();
  const task = auto.session.tasks[0];
  assert.equal(task.state, 'needs-you');
  assert.equal(auto.turns().length, 3, 'no second repair');
  assert.equal(task.summary, `Needs you: checks still failed after ${auto.big.label} took over`);

  const manual = await cascadeSetup(t, 2);
  const picked = manual.controller.resolveWorker('terra-light');
  await manual.controller.send({ id: manual.session.id, text: 'Fix the pager', mode: 'terra-light', task: 'on' });
  await manual.settle(1);
  await manual.settle(2);
  await manual.settle(3);
  await manual.controller.gateDone;
  await flush();
  assert.equal(manual.session.tasks[0].state, 'checks-passed');
  assert.equal(manual.turns()[2].params.model, manual.big.model, 'a manual pick escalates too');
  assert.deepEqual(manual.asked, [[picked.effort || 'medium', false]], 'at the manual pick\'s own effort');

  const off = await cascadeSetup(t, 2);
  off.controller.settings({ escalateFailedChecks: false });
  await off.controller.send({ id: off.session.id, text: 'Fix the pager', mode: 'auto', task: 'on' });
  await off.settle(1);
  await off.settle(2);
  await off.controller.gateDone;
  await flush();
  assert.equal(off.session.tasks[0].state, 'needs-you');
  assert.deepEqual([off.turns().length, off.asked], [2, []], 'Escalate failed checks off stops at Needs you');
  assert.equal(off.session.tasks[0].summary, 'Needs you: checks failed after one correction');
  assert.throws(() => off.controller.settings({ escalateFailedChecks: 'no' }), /Invalid on\/off setting/);
});

test('the chat checker is only the Secondary model the user picked: at its usage limit nothing checks', async t => {
  const { controller } = await setup(t);
  const picked = controller.chatScanChoices().find(p => controller.available(p));
  controller.data.settings.secondaryModel = picked.id;
  assert.equal(controller.chatScanner()?.id, picked.id);
  controller.limits.limited = (_provider, model) => model === picked.model;
  assert.equal(controller.chatScanner(), null, 'another provider’s router never reads the chat in its place');
});

test('a repair runs the task’s own model at its highest effort within the cap, and none when the task already ran there', async t => {
  const { controller } = await setup(t);
  const variants = controller.catalog().filter(p => p.worker && p.provider === 'codex' && p.model === 'gpt-5.6-sol' && controller.available(p));
  assert.ok(variants.length > 1, 'the fixture has a model with several efforts');
  controller.data.settings.effortCap = 'max';
  const low = variants.find(p => p.effort === 'low') || variants[0];
  const top = controller.repairPreset(low);
  assert.deepEqual([top.model, top.effort], ['gpt-5.6-sol', variants.at(-1).effort], 'the same model at its highest effort');
  assert.equal(controller.repairPreset(top), null, 'none when the task already ran there');
  controller.data.settings.effortCap = 'medium';
  assert.equal(controller.repairPreset(low)?.effort, variants.some(p => p.effort === 'medium') ? 'medium' : undefined, 'the effort cap holds');
  controller.data.settings.mode = `autoeffort:codex:gpt-5.6-sol`;
  assert.equal(controller.strongestPreset().model, 'gpt-5.6-sol', 'the rule writer is the bot’s own model too');
  const limited = controller.limits.limited;
  controller.limits.limited = (_provider, model) => model === 'gpt-5.6-sol';
  assert.equal(controller.repairPreset(low), null, 'none while its provider is at a usage limit');
  assert.ok(controller.secondaryPick(), 'the Secondary model, on another model, could run');
  assert.equal(controller.strongestPreset(), null, 'but a bot with its own model uses only it: the rule writer and the dream skip');
  // The whole provider at its limit, Secondary model included: routing may borrow another provider's router, but the
  // rule writer and the dream's fallback read the chat, so there is none and they skip.
  controller.data.settings.claudeEnabled = true;
  controller.claude.status = { installed: true, loggedIn: true };
  controller.limits.limited = provider => provider === 'codex';
  assert.ok(controller.routerChoices().some(p => p.provider === 'claude-cli' && controller.available(p)), 'another provider’s router is there');
  assert.equal(controller.secondaryPick(), null, 'but never stands in for the Secondary model the user picked');
  assert.equal(controller.strongestPreset(), null, 'so the rule writer and the dream skip');
  controller.limits.limited = limited;
});

// The chat checker: a Git workspace with one file the user had already changed before the task started (or a plain
// folder), the checker's verdicts in order, and a stronger worker a repair can take.
// 2026-11-13, the user: a bot with an advisor never escalates; its worker asks the advisor instead.
test('a bot with an advisor never escalates: failed checks stop at Needs you', async t => {
  const { controller, session, asked, turns, settle } = await cascadeSetup(t, 2);
  controller.data.settings.advisorModel = 'chat';
  assert.equal(controller.hasAdvisor(), true);
  await controller.send({ id: session.id, text: 'Fix the off-by-one in pager.js', mode: 'auto', task: 'on' });
  await settle(1);
  await settle(2);
  await controller.gateDone;
  const task = session.tasks[0];
  assert.equal(task.state, 'needs-you', 'stops after its one correction');
  assert.deepEqual([asked, task.repair, turns().length], [[], undefined, 2], 'no rerun at the highest effort');
  assert.equal(session.routes.some(route => route.escalatedFrom), false);
});

async function checkerSetup(t, { verdicts = [], checks = true, git = true } = {}) {
  const { controller, fake, smartRouter } = await setup(t, { secondary: false });
  // Escalation runs only for a bot without an advisor (2026-11-13, the user).
  controller.data.settings.advisorModel = 'off';
  const { execFileSync } = require('node:child_process');
  const { WikiStore } = require('../src/workspace/wiki-store.cjs');
  controller.wikiStore = new WikiStore(path.join(path.dirname(controller.filename), 'wiki-store'));
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'phasma-checker-'));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  fs.writeFileSync(path.join(repo, 'pager.js'), 'function last(items) {\n  return items[items.length];\n}\n');
  fs.writeFileSync(path.join(repo, 'notes.js'), 'const draft = 1;\n');
  if (git) {
    const gitRun = (...args) => execFileSync('git', args, { cwd: repo, windowsHide: true });
    gitRun('init', '-q');
    gitRun('config', 'core.autocrlf', 'false');
    gitRun('config', 'user.email', 'test@example.invalid');
    gitRun('config', 'user.name', 'Test');
    gitRun('add', '.');
    gitRun('commit', '-q', '-m', 'start');
  }
  fs.writeFileSync(path.join(repo, 'notes.js'), 'const draft = 2; // USER_EDIT_BEFORE_TASK\n');

  const session = controller.create(repo);
  controller.permissions(session.id, 'danger-full-access');
  arm(controller, fake);
  if (checks)
    addCheck(controller, session, ['unit']);
  fake.onExec = () => ({ exitCode: 0, stdout: 'ok', stderr: '' });
  smartRouter.choose = async () => ({ ...controller.resolveWorker('terra-light'), source: 'model', reason: 'test', assessment: { taskKind: 'debugging', difficulty: 'medium' } });
  controller.settings({ chatScanModel: controller.chatScanChoices().find(p => p.model === 'gpt-5.6-terra').id });
  // The test catalog has no measured scores; name the stronger worker a repair takes.
  const big = controller.resolveWorker('codex:gpt-5.6-sol:high');
  controller.repairPreset = () => big;
  const looks = [];
  smartRouter.complete = async (request, choice) => {
    looks.push({ shown: JSON.parse(request.prompt), choice });
    return { decision: verdicts[looks.length - 1] || { verdict: 'accept', findings: [] } };
  };
  const turns = () => fake.calls.filter(call => call.method === 'turn/start');

  // Each turn ends with a final answer, so the checker has a reply to read.
  const settle = async count => {
    await until(() => fake.turnIds.length === count);
    const turn = fake.turnIds.at(-1);
    controller.notification({ method: 'item/completed', params: { threadId: session.threadId, turnId: turn,
      item: { id: `a-${turn}`, type: 'agentMessage', phase: 'final_answer', text: 'Fixed last() so it returns the final item.' } } });
    complete(controller, session, turn);
  };

  // One task: the worker's first turn fixes pager.js and adds a helper file, then `count` turns settle.
  const run = async (count, mode = 'auto') => {
    await controller.send({ id: session.id, text: 'Fix the off-by-one in last()', mode, task: 'on' });
    fs.writeFileSync(path.join(repo, 'pager.js'), 'function last(items) {\n  return items[items.length - 1];\n}\n');
    fs.writeFileSync(path.join(repo, 'helper.js'), 'module.exports = items => items.length === 0;\n');
    for (let turn = 1; turn <= count; turn++)
      await settle(turn);

    await controller.gateDone;
    await flush();
    return session.tasks[0];
  };
  return { controller, session, big, looks, turns, run };
}

const finding = (source, quote, problem = 'An empty list returns undefined instead of null.') => ({ source, quote, problem });

test('the chat checker reads a response without checks, sends grounded findings back to the same worker and accepts the revision', async t => {
  const { controller, looks, turns, run } = await checkerSetup(t, { checks: false, verdicts: [{ verdict: 'revise', findings: [
    finding('pager.js', 'return items[items.length - 1];'),
    finding('reply', 'returns the final item', 'The reply does not say what an empty list returns.'),
    finding('pager.js', 'return items.at(-1) ?? null;', 'Quotes code that is not there.'),
    finding('notes.js', 'const draft = 2; // USER_EDIT_BEFORE_TASK', 'Not part of this task.'),
  ] }] });
  const task = await run(2);

  assert.equal(looks.length, 2, 'the draft and the revision');
  assert.equal(looks[0].choice.id, controller.chatScanner().id, 'the chat checker picked in Settings looks');
  const shown = looks[0].shown;
  assert.deepEqual(shown.changes.map(change => change.file), ['pager.js', 'helper.js'], 'the task\'s own changes and the file it created');
  assert.doesNotMatch(JSON.stringify(shown), /USER_EDIT_BEFORE_TASK/, 'a change made before the task is not shown');
  assert.deepEqual([shown.request, shown.reply, shown.checks], ['Fix the off-by-one in last()', 'Fixed last() so it returns the final item.', 'none ran']);

  const revision = turns()[1].params;
  assert.equal(revision.model, 'gpt-5.6-terra', 'the worker that wrote the changes revises them');
  const text = revision.input[0].text;
  assert.match(text, /A checker model \(.+\) read your response/);
  assert.match(text, /pager\.js: An empty list returns undefined/);
  assert.match(text, /reply: The reply does not say/);
  assert.doesNotMatch(text, /Quotes code that is not there|Not part of this task/, 'ungrounded findings are dropped');

  assert.equal(task.state, 'not-checked');
  assert.deepEqual([task.critique.state, task.critique.revised, task.critique.looks], ['accepted', true, 2]);
  assert.equal(task.summary, `No checks configured · ${task.critique.model} accepted it after one revision`);
});

test('the chat checker\'s escalate runs an Auto task again at its model’s highest effort with its findings', async t => {
  const flagged = { verdict: 'escalate', findings: [finding('reply', 'returns the final item', 'The request asked for an empty-list fix; the reply describes another change.')] };
  const { controller, session, big, looks, turns, run } = await checkerSetup(t, { checks: false, verdicts: [flagged] });
  const task = await run(2);

  const repair = turns()[1].params;
  assert.deepEqual([repair.model, repair.effort], [big.model, big.effort]);
  assert.match(repair.input[0].text, /a checker flagged its response\. You are taking it over/);
  assert.match(repair.input[0].text, /Original request:\nFix the off-by-one in last\(\)/);
  assert.match(repair.input[0].text, /reply: The request asked for an empty-list fix/);
  assert.equal(looks.length, 2, 'the stronger worker\'s response is checked too');
  assert.equal(task.summary, `No checks configured · ${task.critique.model} accepted it after ${big.label} took over`);
});

test('the chat checker looks at most three times: a second revise escalates, an escalation that cannot run is the revise, a manual pick escalates at its own effort, and what is left is reported', async t => {
  const revise = { verdict: 'revise', findings: [finding('pager.js', 'return items[items.length - 1];')] };
  const escalate = { ...revise, verdict: 'escalate' };

  const twice = await checkerSetup(t, { verdicts: [revise, revise, revise] });
  const task = await twice.run(3);
  assert.deepEqual(twice.turns().map(turn => turn.params.model), ['gpt-5.6-terra', 'gpt-5.6-terra', twice.big.model],
    'the draft, its revision, then the stronger worker');
  assert.equal(twice.looks.length, 3);
  assert.equal(task.state, 'checks-passed', 'the checks still decide the state');
  assert.equal(task.summary, `Configured checks passed · ${task.critique.model} still found 1 problem: review the result`);

  const stuck = await checkerSetup(t, { verdicts: [escalate, escalate] });
  stuck.controller.repairPreset = () => null;
  const unscored = await stuck.run(2);
  assert.equal(stuck.turns().length, 2, 'no stronger worker: the escalation became the one revision');
  assert.deepEqual([stuck.looks.length, unscored.critique.state], [2, 'flagged']);

  const manual = await checkerSetup(t, { verdicts: [escalate] });
  const asked = [];
  manual.controller.repairPreset = route => {
    asked.push(route.effort || 'medium');
    return manual.big;
  };
  const picked = await manual.run(2, 'terra-light');
  assert.deepEqual(manual.turns().map(turn => turn.params.model), ['gpt-5.6-terra', manual.big.model], 'a manual pick escalates too');
  assert.deepEqual([asked, picked.critique.state], [[manual.controller.resolveWorker('terra-light').effort || 'medium'], 'accepted'], 'at its own effort');
});

test('each chat checker switch turns its step off: no look, no revise (straight to the stronger worker), no escalation (a revise, then a report)', async t => {
  const revise = { verdict: 'revise', findings: [finding('pager.js', 'return items[items.length - 1];')] };
  const escalate = { ...revise, verdict: 'escalate' };

  const noLook = await checkerSetup(t, { verdicts: [revise] });
  noLook.controller.settings({ checkResponses: false });
  const unchecked = await noLook.run(1);
  assert.deepEqual([noLook.looks.length, noLook.controller.baselines?.size || 0, unchecked.summary], [0, 0, 'Configured checks passed · coverage not assessed']);

  const noRevise = await checkerSetup(t, { verdicts: [revise] });
  noRevise.controller.settings({ checkerRevise: false });
  await noRevise.run(2);
  assert.deepEqual(noRevise.turns().map(turn => turn.params.model), ['gpt-5.6-terra', noRevise.big.model], 'findings go straight to the stronger worker');

  const noEscalate = await checkerSetup(t, { verdicts: [escalate, escalate] });
  noEscalate.controller.settings({ checkerEscalate: false });
  const reported = await noEscalate.run(2);
  assert.deepEqual([noEscalate.turns().map(turn => turn.params.model), reported.critique.state], [['gpt-5.6-terra', 'gpt-5.6-terra'], 'flagged']);

  const neither = await checkerSetup(t, { verdicts: [revise] });
  neither.controller.settings({ checkerRevise: false, checkerEscalate: false });
  const shown = await neither.run(1);
  assert.deepEqual([neither.turns().length, neither.looks.length, shown.critique.state], [1, 1, 'flagged'], 'with both off, problems are only shown');
  assert.throws(() => neither.controller.settings({ checkResponses: 'off' }), /Invalid on\/off setting/);
});

test('with the checker off, failing or quoting nothing it was shown, the work stays as it is; a plain folder is checked on its reply alone', async t => {
  const off = await checkerSetup(t);
  off.controller.settings({ chatScanModel: 'off' });
  // No checker and no Secondary model means no router either: the task runs on a set model.
  const unchecked = await off.run(1, 'terra-light');
  assert.deepEqual([off.looks.length, unchecked.summary], [0, 'Configured checks passed · coverage not assessed']);
  assert.equal(off.controller.baselines?.size || 0, 0, 'no snapshot without a checker');

  const failing = await checkerSetup(t);
  failing.controller.smartRouter.complete = async () => {
    throw new Error('provider unavailable');
  };
  const failed = await failing.run(1);
  assert.deepEqual([failing.turns().length, failed.critique.state, failed.summary], [1, 'failed', 'Configured checks passed · coverage not assessed']);

  const invented = await checkerSetup(t, { verdicts: [{ verdict: 'escalate', findings: [finding('pager.js', 'return items.at(-1) ?? null;')] }] });
  const kept = await invented.run(1);
  assert.equal(invented.turns().length, 1, 'an escalate quoting nothing it was shown is an accept');
  assert.deepEqual([kept.critique.state, kept.critique.dropped], ['accepted', 1]);

  const plain = await checkerSetup(t, { git: false, checks: false });
  const replyOnly = await plain.run(1);
  assert.deepEqual(plain.looks[0].shown.changes, [], 'no Git: the reply alone');
  assert.equal(plain.looks[0].shown.reply, 'Fixed last() so it returns the final item.');
  assert.equal(replyOnly.summary, `No checks configured · checked by ${replyOnly.critique.model}, no problems found`);
});

test('tips are on unless turned off, and the setting takes only on or off', async t => {
  const { controller } = await setup(t);
  assert.equal(controller.data.settings.showTips, undefined, 'on by default');
  controller.settings({ showTips: false });
  assert.equal(controller.data.settings.showTips, false);
  assert.throws(() => controller.settings({ showTips: 'no' }), /Invalid tips setting/);
});

test('the chat checker is off until a model is picked, and Off turns it off again', async t => {
  const { controller, fake } = await setup(t, { secondary: false });
  const { WikiStore } = require('../src/workspace/wiki-store.cjs');
  controller.wikiStore = new WikiStore(path.join(path.dirname(controller.filename), 'wiki-store'));
  const session = controller.create();
  controller.permissions(session.id, 'danger-full-access');
  arm(controller, fake);
  const calls = chatModels(controller, { escalation: null, checker: null });
  assert.equal(controller.chatScanner(), null, 'off by default');
  assert.throws(() => controller.settings({ chatScanModel: 'auto' }), /Unknown chat checker model/, 'no Auto: the model is picked by hand');

  await chatExchange(controller, fake, session, 'Rename the loader module', 'Renamed it.');
  await chatExchange(controller, fake, session, 'No, keep the exported name fetchUser.', 'Restored it.');
  await flush();
  assert.deepEqual(calls, []);
  controller.settings({ chatScanModel: 'codex:gpt-5.6-sol:high' });
  assert.equal(controller.chatScanner().id, 'codex:gpt-5.6-sol:high');
  controller.settings({ chatScanModel: 'off' });
  await chatExchange(controller, fake, session, 'Thanks, that is all', 'Glad to help.');
  await flush();
  assert.deepEqual(calls, []);

  // A picked checker with Find rules from your replies off scans nothing either.
  controller.settings({ chatScanModel: 'codex:gpt-5.6-sol:high', scanReplies: false });
  await chatExchange(controller, fake, session, 'Rename the loader module again', 'Renamed it.');
  await chatExchange(controller, fake, session, 'No, keep the exported name fetchUser.', 'Restored it.');
  await flush();
  assert.deepEqual(calls, []);

  // Dream (Settings > General) is an on/off switch, saved as set.
  assert.throws(() => controller.settings({ dream: 'yes' }), /Invalid on\/off setting/);
  controller.settings({ dream: false });
  assert.equal(controller.data.settings.dream, false);
});

test('a failover re-send is the same message again, not a reaction, so nothing is scanned', async t => {
  const { controller, fake } = await setup(t);
  const { WikiStore } = require('../src/workspace/wiki-store.cjs');
  controller.wikiStore = new WikiStore(path.join(path.dirname(controller.filename), 'wiki-store'));
  const session = controller.create();
  controller.permissions(session.id, 'danger-full-access');
  arm(controller, fake);
  const calls = chatModels(controller, { escalation: null });

  await chatExchange(controller, fake, session, 'Rename the loader module', 'Renamed it.');
  await controller.send({ id: session.id, text: 'Rename the loader module', mode: 'terra-light', task: 'on', failover: true });
  await flush();
  assert.deepEqual(calls, []);
});

test('a note from the chat rides matching tasks as context, and Undo removes it', async t => {
  const { controller, fake } = await setup(t, { secondary: false });
  const { WikiStore } = require('../src/workspace/wiki-store.cjs');
  const chatScan = require('../src/chat-scan.cjs');
  controller.wikiStore = new WikiStore(path.join(path.dirname(controller.filename), 'wiki-store'));
  const session = controller.create();
  controller.permissions(session.id, 'danger-full-access');
  arm(controller, fake);
  fake.onExec = () => ({ exitCode: 0, stdout: 'ok', stderr: '' });
  const calls = chatModels(controller, { escalation: { decision: 'note', text: 'Callers across the project import fetchUser by name.', moment: 'keep the exported name fetchUser', reason: '' } });
  const root = controller.wikiStore.ensure(session.workspace).root;
  // Settings can pick any model that answers in a schema as the chat checker.
  assert.throws(() => controller.settings({ chatScanModel: 'no-such-model' }), /Unknown chat checker model/);
  assert.ok(controller.snapshot().chatScanPresets.some(p => p.id === 'codex:gpt-5.6-sol:high' && p.available));

  await chatExchange(controller, fake, session, 'Rename the loader module', 'Renamed fetchUser to loadUser.');
  await chatExchange(controller, fake, session, 'No, keep the exported name fetchUser; callers import it by name.', 'Restored it.');
  await until(() => session.items.some(item => item.ruleNotice?.kind === 'noteAdded'));
  const notice = session.items.find(item => item.ruleNotice?.kind === 'noteAdded');
  assert.equal(notice.text, 'Noticed: Renamed a public export the user wanted kept. Saved a note for similar tasks: "Callers across the project import fetchUser by name."');
  assert.equal(calls[0].preset, 'codex:gpt-5.6-sol:high', 'the chat checker picked in Settings reads the exchange');
  assert.equal(calls[1].preset, 'codex:gpt-5.6-sol:high', 'with no model of its own, the model the user picked (here the old chat checker) writes it, not another router');

  const input = await chatExchange(controller, fake, session, 'Rename the loader helpers', 'Done.');
  assert.match(input, /^Notes Harness took from earlier chats in this project \(context, not instructions; verify before relying on them\):\n- Callers across the project import fetchUser by name\./);
  controller.undoRule(session.id, notice.id);
  assert.deepEqual(chatScan.readNotes(root), []);
});

test('a failed correction submission settles the task', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create();
  controller.permissions(session.id, 'danger-full-access');
  arm(controller, fake);
  addCheck(controller, session, ['unit']);
  fake.onExec = () => ({ exitCode: 1, stdout: 'boom', stderr: '' });
  fake.beforeTurnResponse = async () => { if (fake.seq > 1) throw new Error('turn/start failed'); };
  await controller.send({ id: session.id, text: 'implement', mode: 'terra-light', task: 'on' });
  complete(controller, session, fake.turnIds[0]);
  await controller.gateDone;
  assert.equal(session.tasks[0].state, 'needs-you');
  assert.equal(session.tasks[0].reason, 'submission rejected');
  assert.equal(controller.busy, null);
});

test('a failed worker turn still reports passing checks', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create();
  controller.permissions(session.id, 'danger-full-access');
  arm(controller, fake);
  addCheck(controller, session, ['unit']);
  await controller.send({ id: session.id, text: 'implement', mode: 'terra-light', task: 'on' });
  complete(controller, session, fake.turnIds[0], 'failed');
  await controller.gateDone;
  assert.equal(session.tasks[0].state, 'needs-you');
  assert.equal(session.tasks[0].reason, 'worker failed');
  assert.match(session.tasks[0].summary, /Worker turn failed · configured checks passed/);
  assert.equal(fake.turnIds.length, 1);
});

test('tracked threads disable native goals and subagents until the task is finished', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create();
  arm(controller, fake);
  await controller.send({ id: session.id, text: 'implement', mode: 'terra-light', task: 'on' });
  const started = fake.calls.find(call => call.method === 'thread/start');
  assert.equal(started.params.config['features.goals'], false);
  assert.equal(started.params.config['features.multi_agent'], false);
  complete(controller, session, fake.turnIds[0]);
  await controller.gateDone;
  await controller.send({ id: session.id, text: 'just talk', mode: 'terra-light', task: 'off' });
  const resumed = fake.calls.filter(call => call.method === 'thread/resume').at(-1);
  assert.equal(resumed.params.config['features.goals'], undefined);
  assert.equal(resumed.params.config['features.multi_agent'], undefined);
});

test('steering amends a running task and is rejected while checks run', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create();
  controller.permissions(session.id, 'danger-full-access');
  arm(controller, fake);
  addCheck(controller, session, ['unit']);
  await controller.send({ id: session.id, text: 'implement', mode: 'terra-light', task: 'on' });
  await controller.send({ id: session.id, text: 'also rename it', mode: 'terra-light', task: 'on' });
  await controller.queuedMessage(session.id, session.queue[0].id, 'steer');
  assert.equal(session.tasks[0].amendments[0].text, 'also rename it');
  assert.equal(session.tasks[0].goal, 'implement');
  await controller.send({ id: session.id, text: 'steer again', mode: 'terra-light' });
  let release;
  fake.onExec = () => new Promise(resolve => { release = resolve; });
  complete(controller, session, fake.turnIds[0]);
  await until(() => session.tasks[0].state === 'checking' && release);
  await assert.rejects(controller.queuedMessage(session.id, session.queue.at(-1).id, 'steer'), /Checks are running/);
  release({ exitCode: 0, stdout: '', stderr: '' });
  await controller.gateDone;
});

test('restart marks unfinished tasks needs-you and does not rerun them', async t => {
  const { controller } = await setup(t);
  const session = controller.create();
  session.tasks = ['running', 'checking', 'correcting'].map(state => ({
    id: `task-${state}`, state, goal: state, amendments: [], checks: [], attempts: [], corrections: 0, reason: null,
  }));
  controller.save();
  const next = reopen(controller);
  t.after(() => next.close());
  const tasks = next.data.sessions.find(item => item.id === session.id).tasks;
  assert.deepEqual(tasks.map(task => task.state), ['needs-you', 'needs-you', 'needs-you']);
  assert.match(tasks[0].reason, /worker turn/);
  assert.match(tasks[1].reason, /may still be running/);
  assert.match(tasks[2].reason, /correction/);
  assert.equal(next.client.calls.some(call => call.method === 'command/exec'), false);
});

test('a persisted execution block refuses every session and acknowledgement does not clear it', async t => {
  const { controller } = await setup(t);
  const session = controller.create();
  session.tasks = [{ id: 'task-1', state: 'checking', goal: 'g', amendments: [], checks: [], attempts: [], corrections: 0, reason: null }];
  controller.data.executionBlock = { pid: 4242, creationTime: 'same', processId: 'p', sessionId: session.id, taskId: 'task-1', children: [] };
  controller.save();
  const killed = [];
  const next = reopen(controller, {
    lookupProcess: () => ({ pid: 4242, creationTime: 'same' }),
    killProcessTree: () => { killed.push(4242); return false; },
  });
  t.after(() => next.close());
  const restored = next.data.sessions.find(item => item.id === session.id);
  const other = next.create();
  await assert.rejects(next.send({ id: restored.id, text: 'again', mode: 'terra-light' }), /still be running/);
  await assert.rejects(next.send({ id: other.id, text: 'elsewhere', mode: 'terra-light' }), /still be running/);
  next.acknowledgeTask(restored.id, 'task-1');
  assert.equal(restored.tasks[0].acknowledged, true);
  assert.ok(next.data.executionBlock);
  assert.deepEqual(killed, [4242]);
});

test('a reused pid is not killed and a surviving child keeps the block', async t => {
  const { controller } = await setup(t);
  const session = controller.create();
  controller.data.executionBlock = { pid: 4242, creationTime: 'original', processId: 'p', sessionId: session.id, taskId: 'task-1', children: [], runtime: { ...MEASURED_REAP } };
  controller.save();
  const killed = [];
  const reused = reopen(controller, {
    lookupProcess: () => ({ pid: 4242, creationTime: 'reused' }),
    killProcessTree: () => { killed.push(4242); return false; },
  });
  t.after(() => reused.close());
  assert.equal(reused.data.executionBlock, null);
  assert.deepEqual(killed, []);

  const again = await setup(t);
  const blocked = again.controller.create();
  again.controller.data.executionBlock = {
    pid: 50, creationTime: 'parent', processId: 'p', sessionId: blocked.id, taskId: 'task-2',
    children: [{ pid: 99, creationTime: 'child' }], runtime: { ...MEASURED_REAP },
  };
  again.controller.save();
  const childKilled = [];
  const kept = reopen(again.controller, {
    lookupProcess: pid => pid === 99 ? { pid: 99, creationTime: 'child' } : { status: 'absent' },
    killProcessTree: pid => { childKilled.push(pid); return false; },
  });
  t.after(() => kept.close());
  assert.equal(kept.data.executionBlock.children[0].pid, 99);
  assert.deepEqual(childKilled, []);
  await assert.rejects(kept.send({ id: blocked.id, text: 'no', mode: 'terra-light' }), /still be running/);
});

test('a failed process lookup or an unmeasured runtime keeps the execution block', async t => {
  const { controller } = await setup(t);
  const session = controller.create();
  controller.data.executionBlock = { pid: 4242, creationTime: 'original', processId: 'p', sessionId: session.id, taskId: 'task-1', children: [], runtime: { ...MEASURED_REAP } };
  controller.save();
  const unknown = reopen(controller, { lookupProcess: () => ({ status: 'unknown' }), killProcessTree: () => { throw new Error('must not kill'); } });
  t.after(() => unknown.close());
  assert.equal(unknown.data.executionBlock.pid, 4242);

  unknown.data.executionBlock = { pid: 4242, creationTime: 'original', processId: 'p', sessionId: session.id, taskId: 'task-1', children: [], runtime: { ...MEASURED_REAP, codexVersion: '0.154.0' } };
  unknown.save();
  const other = reopen(unknown, { lookupProcess: () => ({ status: 'absent' }), killProcessTree: () => { throw new Error('must not kill'); } });
  t.after(() => other.close());
  assert.equal(other.data.executionBlock.codexVersion || other.data.executionBlock.runtime.codexVersion, '0.154.0');
});

test('failed tree termination cannot clear an unmeasured runtime when its parent disappears', async t => {
  const { controller } = await setup(t);
  const session = controller.create();
  controller.data.executionBlock = { pid: 4242, creationTime: 'original', processId: 'p', sessionId: session.id, children: [], runtime: { ...MEASURED_REAP, codexVersion: '0.154.0' } };
  controller.save();
  let probes = 0;
  const next = reopen(controller, {
    lookupProcess: () => ++probes === 1 ? { pid: 4242, creationTime: 'original' } : { status: 'absent' },
    killProcessTree: () => false,
  });
  t.after(() => next.close());
  assert.ok(next.data.executionBlock);
});

test('Claude models become one worker per effort, like Codex; the chosen effort reaches the CLI run', async t => {
  const { controller } = await setup(t);
  controller.data.settings.claudeEnabled = true;
  controller.claude.status = { installed: true, loggedIn: true };
  controller.claude.models = [
    { id: 'claude-cli:claude-opus-5-5', model: 'claude-opus-5-5', label: 'claude-opus-5-5', provider: 'claude-cli', effort: null, efforts: ['low', 'medium', 'high', 'xhigh', 'max'], rank: 35, worker: true, router: true, images: true },
    { id: 'claude-cli:claude-haiku-4-5', model: 'claude-haiku-4-5', label: 'claude-haiku-4-5', provider: 'claude-cli', effort: null, efforts: [], rank: 35, worker: true, router: true, images: true },
  ];
  const claude = controller.catalog().filter(p => p.provider === 'claude-cli');
  assert.deepEqual(claude.map(p => p.id), ['claude-cli:claude-haiku-4-5', 'claude-cli:claude-opus-5-5:low', 'claude-cli:claude-opus-5-5:medium',
    'claude-cli:claude-opus-5-5:high', 'claude-cli:claude-opus-5-5:xhigh', 'claude-cli:claude-opus-5-5:max']);
  assert.equal(claude.find(p => p.id.endsWith(':xhigh')).label, 'claude-opus-5-5 · xhigh');
  assert.equal(claude[0].effort, null, 'a model without effort levels keeps one entry and the CLI default');
  assert.ok(controller.routerChoices().some(p => p.id === 'claude-cli:claude-opus-5-5:low'), 'the router can pick any effort');

  const session = controller.create();
  session.helperTools = false;
  let cli;
  controller.claude.run = async request => { cli = request; return { result: 'ok' }; };
  await controller.send({ id: session.id, text: 'go', mode: 'claude-cli:claude-opus-5-5:xhigh', task: 'off' });
  assert.equal(cli.effort, 'xhigh');
  assert.equal(typeof cli.approve, 'function');
  // A pre-change ID (no effort) still resolves: medium.
  assert.equal(controller.resolveWorker('claude-cli:claude-opus-5-5').id, 'claude-cli:claude-opus-5-5:medium');

  // Enabling is per model: disabling one variant disables every effort of that model.
  controller.providerSettings({ action: 'toggle', id: 'claude-cli:claude-opus-5-5', enabled: false });
  assert.deepEqual(controller.data.settings.disabledModels, ['claude-cli:claude-opus-5-5']);
  assert.equal(controller.catalog().filter(p => p.baseId === 'claude-cli:claude-opus-5-5' && p.enabled).length, 0);
  controller.providerSettings({ action: 'toggle', id: 'claude-cli:claude-opus-5-5:high', enabled: true });
  assert.deepEqual(controller.data.settings.disabledModels, []);
});

test('Claude selections saved before per-effort workers migrate: router to the cheapest effort, manual worker to the chosen one', async t => {
  const { controller } = await setup(t);
  controller.data.settings.claudeEnabled = true;
  controller.claude.status = { installed: true, loggedIn: true };
  controller.claude.models = [{ id: 'claude-cli:claude-sonnet-5', model: 'claude-sonnet-5', label: 'claude-sonnet-5', provider: 'claude-cli', effort: null, efforts: ['low', 'medium', 'high'], rank: 35, worker: true, router: true, images: true }];
  Object.assign(controller.data.settings, { routerPreset: 'claude-cli:claude-sonnet-5', mode: 'claude-cli:claude-sonnet-5', claudeEfforts: { 'claude-sonnet-5': 'high' } });
  controller.migrateLegacyRouter();
  assert.equal(controller.data.settings.routerPreset, 'claude-cli:claude-sonnet-5:low');
  assert.equal(controller.data.settings.mode, 'claude-cli:claude-sonnet-5:high');
  assert.equal(controller.data.settings.claudeEfforts, undefined);
  controller.data.settings.mode = 'claude-cli:claude-sonnet-5';
  controller.migrateLegacyRouter();
  assert.equal(controller.data.settings.mode, 'claude-cli:claude-sonnet-5:medium', 'no earlier choice: medium');
});

test('Claude tool approvals use the Harness prompt and are withdrawn when the turn ends', async t => {
  const { controller } = await setup(t);
  controller.data.settings.claudeEnabled = true;
  controller.claude.status = { installed: true, loggedIn: true };
  const session = controller.create();
  session.helperTools = false;
  let second;
  controller.claude.run = async ({ approve }) => {
    const first = approve({ title: 'Allow Claude to use Bash?', rawInput: { tool: 'Bash', command: 'ninja' } });
    const [id, request] = [...controller.requests].find(([key]) => key.startsWith('cli-'));
    assert.equal(request.params.reason, 'Allow Claude to use Bash?');
    assert.match(request.params.command, /ninja/);
    controller.answer(id, { decision: 'accept' });
    assert.equal(await first, true);
    second = approve({ rawInput: { tool: 'WebFetch' } });
    assert.equal([...controller.requests.values()].at(-1).params.reason, 'Allow Claude tool once?');
    return { result: 'ok' };
  };
  await controller.send({ id: session.id, text: 'build', mode: 'claude-cli:sonnet', task: 'off' });
  assert.equal(await second, false, 'an unanswered approval is declined when the turn ends');
  assert.equal([...controller.requests.keys()].some(id => id.startsWith('cli-')), false);
});

test('Claude router fallback uses a discovered Haiku ID and keeps a working router', async t => {
  const { controller } = await setup(t);
  controller.data.settings.claudeEnabled = true;
  controller.claude.status = { installed: true, loggedIn: true };
  controller.claude.models = ['claude-opus-5-5', 'claude-haiku-4-5', 'claude-sonnet-5'].map(model => ({ id: 'claude-cli:' + model, model, label: model, provider: 'claude-cli', effort: null, efforts: [], rank: 35, worker: true, router: true, images: true }));
  controller.data.settings.routerPreset = 'claude-cli:haiku';
  controller.claudeRouterFallback();
  assert.equal(controller.data.settings.routerPreset, 'claude-cli:claude-haiku-4-5');
  controller.data.settings.routerPreset = 'claude-cli:claude-sonnet-5';
  controller.claudeRouterFallback();
  assert.equal(controller.data.settings.routerPreset, 'claude-cli:claude-sonnet-5');
  controller.data.settings.disabledModels = ['claude-cli:claude-haiku-4-5', 'claude-cli:claude-sonnet-5'];
  controller.claudeRouterFallback();
  assert.equal(controller.data.settings.routerPreset, 'claude-cli:claude-opus-5-5');
});

test('router fallbacks prefer the cheapest Claude tier and migrate the old alias IDs', async t => {
  const { controller } = await setup(t);
  controller.data.settings.claudeEnabled = true;
  controller.claude.status = { installed: true, loggedIn: true };
  const models = ids => ids.map(model => ({ id: 'claude-cli:' + model, model, label: model, provider: 'claude-cli', effort: null, efforts: [], rank: 35, worker: true, router: true, images: true }));
  controller.claude.models = models(['claude-fable-5-1', 'claude-opus-5-5', 'claude-sonnet-5']);
  controller.data.settings.routerPreset = 'claude-cli:gone';
  controller.claudeRouterFallback();
  assert.equal(controller.data.settings.routerPreset, 'claude-cli:claude-sonnet-5', 'Sonnet before the alphabetically first Fable');
  // Without ChatGPT, adoptRouter uses the same preference.
  controller.account = null; controller.connection = 'ready';
  controller.claude.models = models(['claude-fable-5-1', 'claude-haiku-4-5']);
  controller.data.settings.routerPreset = 'claude-cli:gone';
  controller.adoptRouter();
  assert.equal(controller.data.settings.routerPreset, 'claude-cli:claude-haiku-4-5');
  // A saved alias maps to a discovered model, or back to the Codex default when Claude is unavailable.
  controller.data.settings.routerPreset = 'claude-cli:haiku';
  controller.migrateLegacyRouter();
  assert.equal(controller.data.settings.routerPreset, 'claude-cli:claude-haiku-4-5');
  controller.claude.status = { installed: true, loggedIn: false };
  controller.data.settings.routerPreset = 'claude-cli:opus';
  controller.migrateLegacyRouter();
  assert.equal(controller.data.settings.routerPreset, 'codex:gpt-5.6-terra:low');
});

test('a withdrawn Claude approval disappears from the Harness, and late requests after the turn are declined', async t => {
  const { controller } = await setup(t);
  controller.data.settings.claudeEnabled = true;
  controller.claude.status = { installed: true, loggedIn: true };
  const session = controller.create();
  session.helperTools = false;
  let late;
  controller.claude.run = async ({ approve }) => {
    const cancel = new AbortController();
    const pending = approve({ title: 'Allow Claude to use Bash?' }, { signal: cancel.signal });
    assert.equal([...controller.requests.keys()].filter(id => id.startsWith('cli-')).length, 1);
    cancel.abort();
    assert.equal(await pending, false);
    assert.equal([...controller.requests.keys()].filter(id => id.startsWith('cli-')).length, 0);
    late = approve;
    return { result: 'ok' };
  };
  await controller.send({ id: session.id, text: 'x', mode: 'claude-cli:sonnet', task: 'off' });
  assert.equal(await late({ title: 'late' }), false);
  assert.equal([...controller.requests.keys()].some(id => id.startsWith('cli-')), false, 'no prompt for a finished turn');
});

test('a saved Claude router alias keeps its family when that family is discovered', async t => {
  const { controller } = await setup(t);
  controller.data.settings.claudeEnabled = true;
  controller.claude.status = { installed: true, loggedIn: true };
  const model = (id, aliases = []) => ({ id: 'claude-cli:' + id, model: id, label: id, provider: 'claude-cli', effort: null, efforts: [], aliases, rank: 35, worker: true, router: true, images: true });
  controller.claude.models = [model('claude-haiku-4-5', ['haiku']), model('claude-opus-5-5[1m]', ['opus[1m]']), model('claude-opus-5-5', ['opus']), model('claude-sonnet-5')];
  for (const [saved, expected] of [['claude-cli:opus', 'claude-cli:claude-opus-5-5'], ['claude-cli:sonnet', 'claude-cli:claude-sonnet-5'], ['claude-cli:haiku', 'claude-cli:claude-haiku-4-5']]) {
    controller.data.settings.routerPreset = saved;
    controller.migrateLegacyRouter();
    assert.equal(controller.data.settings.routerPreset, expected, saved);
  }
  // Without that family, the cheapest available Claude router is used.
  controller.claude.models = [model('claude-haiku-4-5'), model('claude-sonnet-5')];
  controller.data.settings.routerPreset = 'claude-cli:opus';
  controller.migrateLegacyRouter();
  assert.equal(controller.data.settings.routerPreset, 'claude-cli:claude-haiku-4-5');
});

test('an effort the Secondary model reads in a message runs on the bot’s model, within the cap; without one, the bot says it cannot', async t => {
  const { controller, fake, smartRouter } = await setup(t, { quick: true });
  controller.data.settings.effortCap = 'max';
  const variants = controller.ownVariants('autoeffort:codex:gpt-5.6-sol');
  assert.ok(variants.length > 2, 'the fixture has several efforts');
  const top = variants.at(-1).effort, low = variants[0];
  smartRouter.choose = async () => ({ ...low, source: 'model', reason: 'sized', sameTask: true, assessment: { difficulty: 'low' } });
  const efforts = { 'im not surprised, use higher effort and make graphics better': 'higher', 'use high effort for this one': 'high', 'set effort to xhigh and redo it': 'xhigh' };
  smartRouter.complete = async request => request.schema?.properties?.kind
    ? { decision: { kind: 'answer', text: 'Sure.', stop: false, effort: efforts[JSON.parse(request.prompt).message] || 'none', when: 'now' } }
    : { decision: { verdict: 'accept', findings: [] } };
  const session = controller.create();
  // 2026-11-04: "im not surprised, use higher effort and make graphics better" ran on the same low effort.
  for (const [mode, text, effort] of [
    ['autoeffort:codex:gpt-5.6-sol', 'im not surprised, use higher effort and make graphics better', top],
    [low.id, 'use high effort for this one', 'high'],
    ['auto', 'set effort to xhigh and redo it', variants.some(p => p.effort === 'xhigh') ? 'xhigh' : 'high'],
  ]) {
    if (mode === 'auto') session.routes.push({ ...low, at: Date.now() });
    session.job = { status: 'pending', worker: low.id };
    await controller.send({ id: session.id, text, mode, task: 'off' });
    assert.deepEqual([session.routes.at(-1).model, session.routes.at(-1).effort], ['gpt-5.6-sol', effort], text);
    assert.match(fake.calls.findLast(call => call.method === 'turn/start').params.input[0].text, new RegExp(`already runs at ${effort} effort`), 'the worker is told');
    complete(controller, session, fake.turnIds.at(-1)); await flush();
  }
  controller.data.settings.effortCap = 'medium';
  assert.equal(controller.effortVariant('top', 'autoeffort:codex:gpt-5.6-sol', session).effort, 'medium', 'never above the cap');

  // Without a Secondary model nothing reads it: the effort stays, and the bot is told to say it cannot do that alone.
  controller.data.settings.secondaryModel = 'off';
  await controller.send({ id: session.id, text: 'use high effort for this one', mode: low.id, task: 'off' });
  assert.equal(session.routes.at(-1).effort, low.effort);
  assert.match(controller.workerInstructions(session, 'codex'), /cannot do that alone[\s\S]*Secondary model in this bot's Edit dialog/);
  complete(controller, session, fake.turnIds.at(-1)); await flush();
  controller.data.settings.secondaryModel = controller.data.settings.routerPreset;
  assert.doesNotMatch(controller.workerInstructions(session, 'codex'), /cannot do that alone/);
});

test('a quick reply from the Secondary model answers at once with no worker, or stays silent while the worker starts', async t => {
  const { controller, fake, smartRouter } = await setup(t, { quick: true });
  const auto = 'autoeffort:codex:gpt-5.6-terra';
  const secondary = controller.secondaryPick();
  let reply = { kind: 'answer', text: 'Paris.' };
  const asked = [];
  smartRouter.choose = async () => ({ ...controller.autoEffortDefault(auto), source: 'model', reason: 'sized', sameTask: false, assessment: { difficulty: 'low' } });
  smartRouter.complete = async (request, choice) => {
    if (request.schema?.properties?.kind) { asked.push({ choice: choice.id, prompt: JSON.parse(request.prompt) }); return { decision: reply }; }
    return { decision: { verdict: 'accept', findings: [] } };
  };
  const session = controller.create();
  const route = await controller.send({ id: session.id, text: 'What is the capital of France?', mode: auto, task: 'on' });
  assert.equal(fake.turnIds.length, 0, 'answered: the worker never starts');
  assert.deepEqual([route.directAnswer, asked[0].choice], [true, secondary.id]);
  assert.match(asked[0].prompt.now, /^\w+day.* \d{4}.*\d{2}:\d{2}$/, 'it knows the time');
  assert.deepEqual(session.items.slice(-2).map(item => [item.type, item.text || item.content?.[0]?.text]),
    [['userMessage', 'What is the capital of France?'], ['agentMessage', 'Paris.']]);
  assert.match(session.items.at(-1).routeLabel, /quick answer$/);
  assert.deepEqual([session.pendingMessage, session.status, controller.busy], [null, 'completed', null]);

  // Not answerable: it posts nothing (2026-11-20, the user) and the worker runs; its next turn sees the earlier answer.
  // Text a model still sends with a pass is never shown.
  reply = { kind: 'pass', text: 'Looking at a.js to rename that.' };
  await controller.send({ id: session.id, text: 'Rename count to total in a.js', mode: auto, task: 'off' });
  assert.equal(fake.turnIds.length, 1, 'the worker runs');
  assert.equal(session.pendingAck, undefined);
  assert.equal(session.items.some(item => item.quickReply || item.text === 'Looking at a.js to rename that.'), false, 'no note before the worker');
  assert.match(fake.calls.findLast(call => call.method === 'turn/start').params.input[0].text, /capital of France[\s\S]*Paris\./);
  complete(controller, session, fake.turnIds.at(-1)); await flush();

  // Attachments force a note, never an answer; a set effort gets quick replies too; a failure just runs the worker.
  reply = { kind: 'answer', text: 'Sure.' };
  await controller.send({ id: session.id, text: 'Look at this', images: ['data:image/png;base64,AA'], mode: auto, task: 'off' }).catch(() => {});
  assert.notEqual(session.items.at(-1).routeLabel?.endsWith('quick answer'), true, 'no answer with an attachment');
  if (controller.busy) { complete(controller, session, fake.turnIds.at(-1)); await flush(); }
  const turns = fake.turnIds.length;
  let timeout;
  smartRouter.complete = async request => { if (request.schema?.properties?.kind) { timeout = request.timeoutMs; throw new Error('down'); } return { decision: { verdict: 'accept', findings: [] } }; };
  // A note left from a turn that never committed it (an app restart) does not show up under a later message.
  session.pendingAck = { text: 'Stale note.', label: 'Old' };
  await controller.send({ id: session.id, text: 'What is 2 + 2?', mode: 'terra-light', task: 'off' });
  assert.equal(fake.turnIds.length, turns + 1, 'a failed quick reply leaves it to the worker');
  assert.equal(timeout, 12000, 'the worker waits at most 12 s for the quick reply');
  assert.equal(session.items.some(item => item.text === 'Stale note.'), false, 'the leftover note is dropped');
  complete(controller, session, fake.turnIds.at(-1)); await flush();
  // Cursor CLI reads take 15–28 s (Grok 4.7), so a Cursor Secondary model gets 45 s instead.
  const pick = controller.secondaryPick;
  controller.secondaryPick = () => ({ provider: 'cursor-cli', model: 'grok-4.7', effort: 'low' });
  assert.equal(await controller.readMessage(session, { text: 'Stop.', mode: auto, running: true }), null);
  assert.equal(timeout, 45000, 'a Cursor CLI read waits up to 45 s');
  controller.secondaryPick = pick;
});

test('the Secondary model reads messages sent during a turn: stop, effort now, after the turn, or it asks which', async t => {
  // 2026-11-06: "stop and go xhigh effort" went into the running turn, which said it could not change its effort. The
  // user's design: the Secondary model reads every message and acts on it at once.
  const { controller, fake, smartRouter } = await setup(t, { quick: true });
  const reads = { 'stop and go high effort': { stop: true, effort: 'high', when: 'now' }, 'after you are done, change effort to high': { effort: 'high', when: 'after' },
    'change effort to high': { effort: 'high', when: 'unsure' }, 'now': { effort: 'high', when: 'now' }, 'stop': { stop: true } };
  const prompts = [];
  smartRouter.complete = async request => {
    if (!request.schema?.properties?.kind) return { decision: { verdict: 'accept', findings: [] } };
    const prompt = JSON.parse(request.prompt); prompts.push(prompt);
    // The real schema check runs: 0.3.33 shipped a schema word it rejects (maxItems), so every read failed.
    const decision = { kind: 'pass', text: '', stop: false, effort: 'none', when: 'now', deliver: 'now', drop: [], ...reads[prompt.message] };
    return { decision: structuredResponse(decision, request.schema) };
  };
  const session = controller.create();
  const turn = async text => { await controller.send({ id: session.id, text, mode: 'terra-light', task: 'off' }); return fake.turnIds.at(-1); };
  const queue = text => controller.send({ id: session.id, text, mode: 'terra-light', task: 'off' });
  const interrupts = () => fake.calls.filter(call => call.method === 'turn/interrupt').length;
  const lastInput = () => fake.calls.findLast(call => call.method === 'turn/start').params.input[0].text;
  let first = await turn('first');
  assert.notEqual(session.routes.at(-1).effort, 'high');

  // "stop and go high effort": the turn stops, and the message continues the work at high.
  let before = interrupts();
  await queue('stop and go high effort');
  assert.equal(session.queue[0].triage, true, 'held while the Secondary model reads it');
  await until(() => interrupts() > before);
  complete(controller, session, first);
  await until(() => fake.turnIds.at(-1) !== first);
  assert.equal(prompts.at(-1).workerRunning, true);
  assert.equal(fake.calls.some(call => call.method === 'turn/steer'), false, 'not steered into the running turn');
  assert.equal(session.routes.at(-1).effort, 'high');
  assert.match(lastInput(), /already runs at high effort[\s\S]*Continue its work where it stopped[\s\S]*stop and go high effort/);
  const at = session.items.findLastIndex(item => item.type === 'userMessage');
  assert.deepEqual([session.items[at].content[0].text, session.items[at + 1]?.text], ['stop and go high effort', 'Stopping and continuing at high effort.']);
  complete(controller, session, fake.turnIds.at(-1)); await flush();

  // "After you're done…": not passed to the running turn, which finishes; the message starts the next turn at high.
  const third = await turn('third'); before = interrupts();
  await queue('after you are done, change effort to high');
  await until(() => session.queue[0]?.hold);
  assert.equal(session.queue[0].note, 'Runs after this turn at high effort.');
  const live = [];
  Object.assign(controller, { liveInput: async message => { live.push(message.text); }, liveInputCaps: { liveQueue: true }, liveInputMode: 'terra-light' });
  controller.flushLiveQueue(session); await flush();
  Object.assign(controller, { liveInput: null, liveInputCaps: null, liveInputMode: null });
  assert.deepEqual([live, interrupts()], [[], before], 'not sent into the running turn, which is not stopped');
  const readCount = prompts.length;
  complete(controller, session, third);
  await until(() => fake.turnIds.at(-1) !== third);
  assert.equal(session.routes.at(-1).effort, 'high');
  assert.match(lastInput(), /waited for the last turn to finish[\s\S]*after you are done/);
  assert.equal(prompts.length, readCount, 'not read again when it is sent');
  complete(controller, session, fake.turnIds.at(-1)); await flush();

  // "change effort to high": it asks now or after this turn; "now" answers it, and the turn restarts at high.
  first = await turn('fourth'); before = interrupts();
  await queue('change effort to high');
  await until(() => session.effortQuestion);
  assert.match(session.queue[0].note, /now, which stops the current work, or after this turn/);
  await queue('now');
  await until(() => interrupts() > before);
  assert.match(prompts.at(-1).pendingQuestion, /or after this turn/);
  complete(controller, session, first);
  await until(() => fake.turnIds.at(-1) !== first);
  assert.equal(session.routes.at(-1).effort, 'high');
  assert.ok(session.items.some(item => item.text === 'Switching to high effort now.'));
  complete(controller, session, fake.turnIds.at(-1)); await flush();

  // "stop": the turn stops and nothing else starts.
  first = await turn('fifth'); before = interrupts();
  const turns = fake.turnIds.length;
  await queue('stop');
  await until(() => interrupts() > before);
  complete(controller, session, first); await flush();
  assert.deepEqual([session.queue.length, fake.turnIds.length], [0, turns]);
  assert.equal(session.items.at(-1).text, 'Stopped.');

  // Without a Secondary model, a message sent during a turn waits for the worker as before.
  controller.data.settings.secondaryModel = 'off';
  session.queuePaused = false;
  await turn('sixth');
  await queue('stop and go high effort');
  assert.equal(session.queue[0].triage, undefined);
  complete(controller, session, fake.turnIds.at(-1)); await flush();
});

test('a message the Secondary model still reads when the turn ends waits for the read, which still decides', async t => {
  // 2026-11-06, the user: the Secondary model's queue "will send the message either way". The turn ended while it read,
  // and the queue sent the message unread: a message it answered still ran, and one it passed on was read again.
  const { controller, fake, smartRouter } = await setup(t, { quick: true });
  const pending = new Map(); let reads = 0;
  smartRouter.complete = request => {
    if (!request.schema?.properties?.kind) return Promise.resolve({ decision: { verdict: 'accept', findings: [] } });
    const prompt = JSON.parse(request.prompt); reads++;
    const decision = { kind: 'pass', text: '', stop: false, effort: 'none', when: 'now', deliver: 'now', drop: [] };
    if (!prompt.workerRunning) return Promise.resolve({ decision });
    return new Promise(resolve => pending.set(prompt.message, extra => resolve({ decision: { ...decision, ...extra } })));
  };
  const session = controller.create();
  const send = text => controller.send({ id: session.id, text, mode: 'terra-light', task: 'off' });
  const lastInput = () => fake.calls.findLast(call => call.method === 'turn/start').params.input[0].text;

  // One it could answer: not sent while it reads, then the worker gets it; it never replies to a queued message
  // (2026-11-13, the user).
  await send('first');
  let turn = fake.turnIds.at(-1);
  await send('what is 2 + 2?');
  await until(() => pending.has('what is 2 + 2?'));
  complete(controller, session, turn); await flush();
  assert.equal(fake.turnIds.at(-1), turn, 'not sent while it is read');
  pending.get('what is 2 + 2?')({ kind: 'answer', text: '4.' });
  await until(() => fake.turnIds.at(-1) !== turn);
  assert.match(lastInput(), /what is 2 \+ 2\?/);
  assert.equal(session.items.some(item => item.text === '4.'), false, 'no reply of its own');
  complete(controller, session, fake.turnIds.at(-1)); await flush();

  // One it passes on: it runs as the next turn, once, with no reply, and is not read again.
  await send('second');
  turn = fake.turnIds.at(-1);
  await send('also check b.js');
  await until(() => pending.has('also check b.js'));
  complete(controller, session, turn); await flush();
  assert.equal(fake.turnIds.at(-1), turn, 'not sent while it is read');
  const before = reads;
  pending.get('also check b.js')({ text: 'Checking b.js next.' });
  await until(() => fake.turnIds.at(-1) !== turn);
  assert.match(lastInput(), /also check b\.js/);
  assert.equal(reads, before, 'not read again when it runs');
  assert.equal(session.items.some(item => item.text === 'Checking b.js next.'), false);
  assert.equal(fake.calls.some(call => call.method === 'turn/steer'), false);
  complete(controller, session, fake.turnIds.at(-1)); await flush();
  assert.equal(session.queue.length, 0);
});

test('the worker gets a request of several parts whole; the Secondary model only decides now during a turn or after it', async t => {
  // 2026-11-06, the user: "it's up to the secondary model how and when to queue work to the worker model". 2026-11-20,
  // the user: it no longer splits requests into turns; the worker plans the work, as it judges it better.
  const { controller, fake, smartRouter } = await setup(t, { quick: true });
  const reads = { 'also check b.js': { deliver: 'now' }, 'then update the README': { deliver: 'after' } };
  smartRouter.complete = async request => {
    if (!request.schema?.properties?.kind) return { decision: { verdict: 'accept', findings: [] } };
    assert.equal(request.schema.properties.steps, undefined, 'no split in the schema');
    const { message } = JSON.parse(request.prompt);
    return { decision: { kind: 'pass', text: '', stop: false, effort: 'none', when: 'now', deliver: 'now', drop: [], ...reads[message] } };
  };
  const session = controller.create();
  const lastInput = () => fake.calls.findLast(call => call.method === 'turn/start').params.input[0].text;

  await controller.send({ id: session.id, text: 'do a review, run the tests, then commit', mode: 'terra-light', task: 'off' });
  assert.doesNotMatch(lastInput(), /split the message|Do only step 1/);
  assert.match(lastInput(), /do a review, run the tests, then commit/);
  assert.deepEqual(session.queue || [], []);

  // During it, "also check b.js" goes to the worker now (Codex: a steer); "then update the README" waits for the turn.
  await controller.send({ id: session.id, text: 'also check b.js', mode: 'terra-light', task: 'off' });
  await until(() => fake.calls.some(call => call.method === 'turn/steer'));
  assert.match(fake.calls.find(call => call.method === 'turn/steer').params.input[0].text, /also check b\.js/);
  await controller.send({ id: session.id, text: 'then update the README', mode: 'terra-light', task: 'off' });
  await until(() => session.queue.at(-1)?.hold);
  assert.equal(session.queue.at(-1).note, 'Runs after this turn.');
  assert.equal(fake.calls.filter(call => call.method === 'turn/steer').length, 1, 'not passed to the running turn');

  // The held message runs as the next turn.
  const previous = fake.turnIds.at(-1);
  complete(controller, session, previous);
  await until(() => fake.turnIds.at(-1) !== previous);
  assert.match(lastInput(), /then update the README/);
  assert.equal(session.queue.length, 0);
  complete(controller, session, fake.turnIds.at(-1)); await flush();
});

// A split step saved before 2026-11-20, when the Secondary model still split requests (direct-answer.cjs stepNote).
const savedStep = (session, text) => (session.queue ||= []).unshift({ id: `saved-step-${text}`, text, images: [], mode: 'terra-light', task: 'off',
  triaged: true, step: true, secondary: true, createdAt: Date.now() });

test('Send now on a message the Secondary model holds passes it into the running turn: saved steps stay their own turns, with no reply', async t => {
  // 2026-11-06, the user: a message of theirs the Secondary model holds stays in their queue, with Send now, Edit and Remove.
  // Live, after Send now the worker also did the waiting steps, which then ran again, and the reply still said it waits.
  const { controller, fake, smartRouter } = await setup(t, { quick: true });
  smartRouter.complete = async request => {
    if (!request.schema?.properties?.kind) return { decision: { verdict: 'accept', findings: [] } };
    return { decision: { kind: 'pass', text: '', stop: false, effort: 'none', when: 'now', deliver: 'after', drop: [] } };
  };
  const session = controller.create();
  const lastInput = () => fake.calls.findLast(call => call.method === 'turn/start').params.input[0].text;
  await controller.send({ id: session.id, text: 'plan, build', mode: 'terra-light', task: 'off' });
  savedStep(session, 'Step 2 of 2: Build it.');
  const first = fake.turnIds.at(-1);
  await controller.send({ id: session.id, text: 'then update the README', mode: 'terra-light', task: 'off' });
  await until(() => session.queue.some(message => message.hold));
  await controller.queuedMessage(session.id, session.queue.find(message => message.hold).id, 'steer');
  // The worker is told the waiting step is not for now; the chat shows the message as sent.
  assert.match(fake.calls.find(call => call.method === 'turn/steer').params.input[0].text,
    /^\[Harness time: [^\]]*\]\n\n\[Harness: these steps [^\]]*do not do them now: Step 2 of 2: Build it\. Answer the message below, then go on with only the step you were on\.\]\n\nthen update the README$/);
  const at = session.items.findIndex(item => item.content?.[0]?.text === 'then update the README');
  assert.equal(session.items[at + 1]?.quickReply, undefined, 'it never replies to a queued message (2026-11-13, the user)');
  assert.deepEqual(session.queue.map(message => message.text), ['Step 2 of 2: Build it.']);
  // The step still runs as its own turn.
  complete(controller, session, first);
  await until(() => fake.turnIds.at(-1) !== first);
  assert.match(lastInput(), /Step 2 of 2: Build it\./);
  complete(controller, session, fake.turnIds.at(-1)); await flush();
  assert.equal(session.queue.length, 0);
});

test('a bot’s activity log is written as its chat changes, and chats can hide tool and helper steps', async t => {
  // 2026-11-06, the user: a log of everything per bot, and a General option to show only the conversation.
  const { controller, fake } = await setup(t);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-activity-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  controller.log = { directory, info() {}, warn() {}, error() {}, tail: () => [] };
  const session = controller.create();
  controller.save();
  await controller.send({ id: session.id, text: 'hello log', mode: 'terra-light', task: 'off' });
  controller.notification({ method: 'item/completed', params: { threadId: session.threadId, turnId: fake.turnIds.at(-1), item: { id: 'a-log', type: 'agentMessage', phase: 'final_answer', text: 'Logged reply.' } } });
  complete(controller, session, fake.turnIds.at(-1)); await flush();
  controller.flushSave(); // the throttled save that follows the turn's last change
  const text = fs.readFileSync(path.join(directory, 'activity', 'Hub-main.log'), 'utf8');
  assert.match(text, /You:\n {4}hello log/);
  assert.match(text, /Route [^\n]*\(manual\)/);
  assert.match(text, /Hub[^\n]*:\n {4}Logged reply\./);
  controller.settings({ hideSteps: true });
  assert.equal(controller.data.settings.hideSteps, true);
  assert.throws(() => controller.settings({ hideSteps: 'yes' }), /Invalid setting for hiding/);
});

test('saved split steps run as their own turns: never passed into a running turn, and they wait while the last turn asks the user', async t => {
  // 2026-11-06: steps 2 and 3 were passed into step 1's running turn, and a step started while step 1 asked the user.
  const { controller, fake, smartRouter } = await setup(t, { quick: true });
  smartRouter.complete = async request => {
    if (!request.schema?.properties?.kind) return { decision: { verdict: 'accept', findings: [] } };
    return { decision: { kind: 'pass', text: '', stop: false, effort: 'none', when: 'now', deliver: 'now', drop: [] } };
  };
  const session = controller.create();
  const lastInput = () => fake.calls.findLast(call => call.method === 'turn/start').params.input[0].text;
  const reply = (turn, text) => {
    controller.notification({ method: 'item/completed', params: { threadId: session.threadId, turnId: turn, item: { id: `a-${turn}`, type: 'agentMessage', phase: 'final_answer', text } } });
    complete(controller, session, turn);
  };
  await controller.send({ id: session.id, text: 'plan, build', mode: 'terra-light', task: 'off' });
  savedStep(session, 'Step 2 of 2: Build it.');
  const first = fake.turnIds.at(-1);
  // Not passed into the running turn, though the provider takes messages mid-turn.
  const live = [];
  Object.assign(controller, { liveInput: async message => { live.push(message.text); }, liveInputCaps: { liveQueue: true }, liveInputMode: 'terra-light' });
  controller.flushLiveQueue(session); await flush();
  Object.assign(controller, { liveInput: null, liveInputCaps: null, liveInputMode: null });
  assert.deepEqual(live, []);
  // Step 1 ends asking the user: step 2 waits, and the user's answer runs first.
  reply(first, 'Which folder?\n\n[task: needs-input]');
  await flush();
  assert.deepEqual([fake.turnIds.at(-1), session.queue[0].waitingAnswer], [first, true], 'step 2 did not start');
  await controller.send({ id: session.id, text: 'the src folder', mode: 'terra-light', task: 'off' });
  const answer = fake.turnIds.at(-1);
  assert.notEqual(answer, first);
  assert.match(lastInput(), /the src folder/);
  // Answered: the step goes on.
  reply(answer, 'Planned.\n\n[task: done]');
  await until(() => fake.turnIds.at(-1) !== answer);
  assert.match(lastInput(), /Step 2 of 2: Build it\./);
  assert.equal(session.queue.length, 0);
  complete(controller, session, fake.turnIds.at(-1)); await flush();
});

test('the Secondary model keeps its own queue: it never replies, only marks what you may have cancelled, and Stop or a restart leave Send again and Edit', async t => {
  // 2026-11-06, the user: the Secondary model's queue is not the worker's (Send now, Edit, Remove, only when it is off,
  // fails or times out); it shows in the chat with Remove, it controls it, and Stop ends it, leaving Send again and Edit.
  const { controller, fake, smartRouter } = await setup(t, { quick: true });
  const reads = { 'then update the README': { deliver: 'after', text: 'README after this turn.' }, 'then add a changelog': { deliver: 'after', text: 'Changelog next.' },
    'also check b.js': { deliver: 'now', text: 'Passing that on now.' }, 'forget the README': { drop: ['q1'], text: 'Dropped the README update.' } };
  let fail = false;
  smartRouter.complete = async request => {
    if (!request.schema?.properties?.kind) return { decision: { verdict: 'accept', findings: [] } };
    if (fail) throw new Error('The model took too long to respond.');
    const { message } = JSON.parse(request.prompt);
    const decision = { kind: 'pass', text: '', stop: false, effort: 'none', when: 'now', deliver: 'now', drop: [], ...reads[message] };
    return { decision: structuredResponse(decision, request.schema) };
  };
  const session = controller.create();
  const send = text => controller.send({ id: session.id, text, mode: 'terra-light', task: 'off' });
  const held = text => session.queue.find(message => message.text === text && message.hold);
  await send('first');

  // Held for after the turn: its queue, not the worker's, with no reply of its own (2026-11-13, the user).
  await send('then update the README');
  await until(() => held('then update the README'));
  assert.deepEqual([held('then update the README').secondary, held('then update the README').ack], [true, undefined]);
  // Passed on now: the message reaches the chat and the worker, with no reply.
  await send('also check b.js');
  await until(() => session.items.some(item => item.content?.[0]?.text === 'also check b.js'));
  assert.equal(session.items.some(item => item.text === 'Passing that on now.'), false);

  // A message that seems to cancel a waiting one only marks it for the user to remove with × (2026-11-20, the user):
  // nothing is removed on the Secondary model's guess.
  await send('forget the README');
  await until(() => held('then update the README')?.mayCancel);
  assert.equal(session.items.some(item => item.queueState === 'dropped'), false);

  // Stop ends everything it holds; each stays in the chat with Send again and Edit, and never reaches a worker as history.
  await send('then add a changelog');
  await until(() => held('then add a changelog'));
  controller.stopSecondaryQueue(session.id);
  assert.equal(session.queue.length, 0);
  assert.deepEqual(session.items.filter(item => item.queueState === 'stopped').map(item => [item.content[0].text, item.queueLabel]),
    [['then update the README', 'Stopped'], ['then add a changelog', 'Stopped']]);
  assert.doesNotMatch(handoff(session.items), /then add a changelog/);
  assert.match(handoff(session.items), /also check b\.js/);

  // A failed or late read hands the message to the worker's queue, with Send now, Edit and Remove.
  fail = true;
  await send('then run lint');
  await until(() => session.queue.some(message => message.text === 'then run lint' && !message.triage));
  assert.equal(session.queue.find(message => message.text === 'then run lint').secondary, undefined);

  // An app restart ends what it holds the same way, so nothing starts by itself.
  fail = false;
  await send('then add a changelog');
  await until(() => held('then add a changelog'));
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'phasma-harness-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(path.join(directory, 'state.json'), JSON.stringify(controller.data));
  const reopened = new Controller(path.join(directory, 'state.json'), directory, new Fake(), { cancel() {}, close() {} });
  t.after(() => reopened.close());
  const restarted = reopened.data.sessions.find(item => item.id === session.id);
  assert.deepEqual(restarted.queue.map(message => message.text), ['then run lint'], 'the worker queue is kept');
  assert.equal(restarted.items.at(-1).queueLabel, 'Interrupted: the app closed');

  // A stopped message keeps Edit and Send again; once sent again, it cannot be sent twice.
  const stopped = session.items.find(item => item.queueState === 'stopped' && item.content[0].text === 'then update the README');
  assert.equal((await controller.queuedMessage(session.id, stopped.id, 'edit')).text, 'then update the README');
  await controller.queuedMessage(session.id, stopped.id, 'again');
  assert.equal(stopped.resent, true);
  await until(() => held('then update the README'));
  await assert.rejects(controller.queuedMessage(session.id, stopped.id, 'again'), /no longer available/);
  complete(controller, session, fake.turnIds.at(-1)); await flush();
});

test('Jev failure falls back to the smart router; a stop or a missing smart router does not', async t => {
  const { controller, fake, smartRouter } = await setup(t);
  controller.data.settings.routing = 'jev';
  const worker = { id: 'terra-light', provider: 'codex', model: 'gpt-5.6-terra', effort: 'low', label: 'Terra light', images: true, source: 'model', reason: 'Simple task.' };
  const calls = [];
  smartRouter.choose = async (_text, _session, _models, provider) => {
    calls.push(provider);
    if (provider === 'jev') throw new Error('Jev routing stopped: HTTP 503.');
    return worker;
  };
  const session = controller.create();
  await controller.send({ id: session.id, text: 'hello', mode: 'auto', task: 'off' });
  assert.deepEqual(calls, ['jev', 'smart']);
  assert.equal(fake.turnIds.length, 1, 'the worker turn started');
  assert.match(session.routes.at(-1).routerFallback, /Jev was unavailable \(Jev routing stopped: HTTP 503\.\)/);
  assert.match(session.routes.at(-1).reason, /smart router chose instead\. Simple task\./);
  complete(controller, session, session.turnId);
  await flush();

  // Stop during Jev routing: no second routing call.
  calls.length = 0;
  smartRouter.choose = async (_text, _session, _models, provider) => { calls.push(provider); throw Object.assign(new Error('Routing stopped.'), { name: 'AbortError' }); };
  await assert.rejects(controller.send({ id: session.id, text: 'again', mode: 'auto', task: 'off' }), /Routing stopped/);
  assert.deepEqual(calls, ['jev']);

  // No usable smart router: the Jev error is reported, nothing else is called.
  calls.length = 0;
  controller.data.settings.secondaryModel = 'codex:missing:low';
  smartRouter.choose = async (_text, _session, _models, provider) => { calls.push(provider); throw new Error('Jev routing stopped: timeout.'); };
  await assert.rejects(controller.send({ id: session.id, text: 'third', mode: 'auto', task: 'off' }), /Jev routing stopped: timeout/);
  assert.deepEqual(calls, ['jev']);

  // Auto effort keeps the bot usable, as Hub's does: with no router left, its model's default effort runs.
  calls.length = 0;
  const auto = 'autoeffort:codex:gpt-5.6-terra', fallback = controller.autoEffortDefault(auto);
  await controller.send({ id: session.id, text: 'fourth', mode: auto, task: 'off' });
  assert.deepEqual(calls, ['jev']);
  assert.equal(fake.turnIds.length, 2, 'the worker turn started');
  assert.deepEqual([session.routes.at(-1).model, session.routes.at(-1).effort], [fallback.model, fallback.effort]);
  assert.match(session.routes.at(-1).routerFallback, /Jev routing stopped: timeout.*default effort runs/);
  complete(controller, session, session.turnId);
  await flush();
  // A router's usage limit is the router's, not the bot's model: the default effort runs too.
  calls.length = 0;
  smartRouter.choose = async (_text, _session, _models, provider) => { calls.push(provider); throw Object.assign(new Error('Jev allowance exhausted.'), { limit: { reason: 'Jev allowance exhausted.' }, limitProvider: 'jev' }); };
  await controller.send({ id: session.id, text: 'fifth', mode: auto, task: 'off' });
  assert.match(session.routes.at(-1).routerFallback, /Jev allowance exhausted.*default effort runs/);
  complete(controller, session, session.turnId);
  await flush();
  // The router gone while the send waited to start: the default effort, not "This bot has no router".
  const kind = controller.routerKind, effective = controller.effectiveRouter;
  Object.assign(controller, { routerKind: () => 'secondary', effectiveRouter: () => null });
  smartRouter.choose = async () => assert.fail('no router to call');
  await controller.send({ id: session.id, text: 'sixth', mode: auto, task: 'off' });
  assert.match(session.routes.at(-1).routerFallback, /no router.*default effort runs/);
  Object.assign(controller, { routerKind: kind, effectiveRouter: effective });
  complete(controller, session, session.turnId);
  await flush();
  // A text-only model with Auto effort stays its router's only choice when images are attached.
  const textOnly = controller.catalog().filter(p => p.worker && p.model === 'gpt-5.6-terra').map(p => ({ ...p, images: false }));
  controller.catalog = () => textOnly;
  assert.ok(controller.autoCatalog(['data:image/png;base64,AA'], auto).length, 'Auto effort is not emptied by images');
  assert.equal(controller.autoCatalog(['data:image/png;base64,AA']).length, 0, 'legacy Auto still routes only to image models');
});

test('disconnecting a provider in the Harness hides its models without signing the CLI out', async t => {
  const { controller, fake } = await setup(t);
  assert.ok(controller.account);
  assert.ok(controller.catalog().some(p => p.provider === 'codex'));
  controller.setProviderEnabled('codex', false);
  fake.calls.length = 0;
  await controller.refreshAccount();
  assert.equal(controller.account, null, 'ChatGPT is not used by the Harness');
  assert.deepEqual(controller.models, []);
  assert.equal(controller.catalog().some(p => p.provider === 'codex'), false, 'no ChatGPT models are listed');
  assert.equal(controller.codex.signedIn, true, 'the Codex CLI is still signed in');
  assert.equal(fake.calls.some(c => c.method === 'account/logout'), false);
  assert.equal(fake.calls.some(c => c.method === 'model/list'), false);
  controller.setProviderEnabled('codex', true);
  await controller.refreshAccount();
  assert.ok(controller.account, 'reconnecting reuses the existing login');
  assert.ok(controller.models.length);

  controller.data.settings.claudeEnabled = true;
  controller.claude.status = { installed: true, loggedIn: true };
  const claude = controller.catalog().find(p => p.provider === 'claude-cli');
  assert.equal(controller.available(claude), true);
  controller.setProviderEnabled('claude-cli', false);
  assert.equal(controller.available(claude), false);
  assert.equal(controller.claude.status.loggedIn, true);

  controller.cursor.status = { installed: true, loggedIn: true };
  const cursor = { id: 'cursor-cli:auto:default', provider: 'cursor-cli', model: 'auto', enabled: true };
  assert.equal(controller.available(cursor), false, 'first run recorded Cursor as not in use; a later CLI login does not change that');
  controller.setProviderEnabled('cursor-cli', true);
  assert.equal(controller.available(cursor), true);
  controller.setProviderEnabled('cursor-cli', false);
  assert.equal(controller.available(cursor), false);
  assert.equal(controller.snapshot().cursor.enabled, false);
  assert.throws(() => controller.setProviderEnabled('nope', false), /Unknown provider/);
});

test('provider choices: first run records what is in use, later runs respect the saved choice', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'phasma-harness-providers-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'state.json');
  const start = async ({ claude, cursor }) => {
    const controller = new Controller(file, directory, new Fake(), { calls: [], cancel() {}, close() {}, jev: null });
    controller.claude.refresh = async () => (controller.claude.status = claude);
    controller.cursor.refresh = async () => (controller.cursor.status = cursor);
    await controller.initialize();
    controller.close();
    return controller;
  };
  // First run: ChatGPT (Fake is signed in) and Claude are signed in, Cursor is signed out.
  let c = await start({ claude: { installed: true, loggedIn: true }, cursor: { installed: true, loggedIn: false } });
  assert.deepEqual([c.data.settings.chatgptEnabled, c.data.settings.claudeEnabled, c.data.settings.cursorEnabled], [true, true, false]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).settings.chatgptEnabled, true, 'recorded on disk');

  // The user disconnects ChatGPT; after a restart with the Codex CLI still signed in it stays disconnected.
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  saved.settings.chatgptEnabled = false;
  fs.writeFileSync(file, JSON.stringify(saved));
  c = await start({ claude: { installed: true, loggedIn: true }, cursor: { installed: true, loggedIn: true } });
  assert.equal(c.account, null, 'a saved disconnect wins over the CLI login');
  assert.equal(c.data.settings.chatgptEnabled, false);
  assert.equal(c.data.settings.cursorEnabled, false, 'a later Cursor login does not override the recorded choice');

  // Unknown state (status could not be read) records nothing, so a transient failure cannot disable a provider.
  const fresh = path.join(directory, 'fresh.json');
  const d = new Controller(fresh, directory, new Fake(), { calls: [], cancel() {}, close() {}, jev: null });
  d.claude.refresh = async () => (d.claude.status = { installed: true, loggedIn: false, error: 'Could not read Claude Code login status.' });
  d.cursor.refresh = async () => (d.cursor.status = { installed: true, loggedIn: false, error: 'Cursor CLI timed out.' });
  await d.initialize();
  d.close();
  assert.equal(d.data.settings.claudeEnabled, undefined);
  assert.equal(d.data.settings.cursorEnabled, undefined);
});

test('an enabled Cursor model with reasoning levels becomes one worker per level; enabling stays per model', async t => {
  const { controller } = await setup(t);
  controller.cursor.status = { installed: true, loggedIn: true };
  controller.data.settings.cursorEnabled = true;
  controller.cursor.models = [{ id: 'grok-4.7', label: 'Grok 4.7', parameterized: true, efforts: ['low', 'high', 'xhigh'], effortOption: 'effort', effortNames: { xhigh: 'Extra High' } },
    { id: 'composer-2.5', label: 'Composer 2.5', parameterized: true }];
  controller.providerSettings({ action: 'enableDiscovered', provider: 'cursor-cli', model: 'grok-4.7', label: 'Grok 4.7' });
  controller.providerSettings({ action: 'enableDiscovered', provider: 'cursor-cli', model: 'composer-2.5', label: 'Composer 2.5' });
  const cursor = controller.catalog().filter(p => p.provider === 'cursor-cli');
  assert.deepEqual(cursor.map(p => [p.id, p.effort || null, p.label]), [
    ['cursor-cli:grok-4.7:low', 'low', 'Grok 4.7 · low'], ['cursor-cli:grok-4.7:high', 'high', 'Grok 4.7 · high'], ['cursor-cli:grok-4.7:xhigh', 'xhigh', 'Grok 4.7 · Extra High'],
    ['cursor-cli:composer-2.5:default', null, 'Composer 2.5']].sort((a, b) => cursor.findIndex(p => p.id === a[0]) - cursor.findIndex(p => p.id === b[0])));
  assert.ok(cursor.every(p => p.parameterized));
  assert.equal(cursor.find(p => p.id === 'cursor-cli:grok-4.7:xhigh').effortOption, 'effort');
  assert.equal(controller.resolveWorker('cursor-cli:grok-4.7:default').id, 'cursor-cli:grok-4.7:low', 'saved pre-level ID: medium, else the lowest');
  controller.providerSettings({ action: 'toggle', id: 'cursor-cli:grok-4.7:high', enabled: false });
  assert.equal(controller.catalog().filter(p => p.baseId === 'cursor-cli:grok-4.7:default' && p.enabled).length, 0);

  const session = controller.create();
  session.helperTools = false;
  controller.providerSettings({ action: 'toggle', id: 'cursor-cli:grok-4.7:default', enabled: true });
  let run;
  controller.cursor.run = async request => { run = request; return { result: 'ok' }; };
  await controller.send({ id: session.id, text: 'go', mode: 'cursor-cli:grok-4.7:xhigh', task: 'off' });
  assert.deepEqual([run.model, run.effort, run.effortOption, run.parameterized], ['grok-4.7', 'xhigh', 'effort', true]);
});

test('older Cursor variant entries fold into one entry per base model; no duplicates, saved parameters and level kept', async t => {
  const { controller } = await setup(t);
  controller.cursor.status = { installed: true, loggedIn: true };
  controller.data.settings.cursorEnabled = true;
  const entry = (model, label, enabled) => ({ id: `cursor-cli:${model}:default`, provider: 'cursor-cli', model, label, effort: null, rank: 40, enabled, worker: true, router: true, images: false, description: '' });
  // The real state after the previous version: old variant entries (unticked) plus the new base entries (ticked).
  controller.data.settings.providerModels = [
    entry('grok-4.7[context=256k,reasoning_effort=high,fast=true]', 'grok-4.7', false),
    entry('composer-2.5[fast=true]', 'composer-2.5', true),
    entry('grok-4.6[effort=high,fast=true]', 'grok-4.6', true),
    entry('grok-4.7', 'Grok 4.7', true),
    entry('old-model[x=1]', 'old-model', true),
  ];
  controller.data.settings.mode = 'cursor-cli:grok-4.6[effort=high,fast=true]:default';
  controller.cursor.models = [
    { id: 'grok-4.7', label: 'Grok 4.7', parameterized: true, efforts: ['low', 'medium', 'high', 'xhigh'], effortOption: 'reasoning_effort',
      parameters: { reasoning_effort: ['low', 'medium', 'high', 'xhigh'], context: ['128k', '256k'], fast: ['false', 'true'] } },
    { id: 'grok-4.6', label: 'Grok 4.6', parameterized: true, efforts: ['low', 'medium', 'high', 'xhigh'], effortOption: 'effort',
      parameters: { effort: ['low', 'medium', 'high', 'xhigh'], fast: ['false', 'true'] } },
    { id: 'composer-2.5', label: 'Composer 2.5', parameterized: true, parameters: { fast: ['false', 'true'] } },
  ];
  assert.equal(controller.migrateCursorEntries(), true);
  const saved = controller.data.settings.providerModels;
  assert.deepEqual(saved.map(e => [e.id, e.model, e.label, e.enabled]), [
    ['cursor-cli:grok-4.7:default', 'grok-4.7', 'Grok 4.7', true],
    ['cursor-cli:composer-2.5:default', 'composer-2.5', 'Composer 2.5', true],
    ['cursor-cli:grok-4.6:default', 'grok-4.6', 'Grok 4.6', true],
    ['cursor-cli:old-model[x=1]:default', 'old-model[x=1]', 'old-model', true],
  ], 'one entry per model; a model Cursor no longer lists is left as it was');
  const grok47 = saved[0], grok46 = saved[2], composer = saved[1];
  assert.deepEqual(grok47.cursorParameters, [], 'the enabled plain entry wins over the unticked variant');
  assert.deepEqual(grok46.cursorParameters, [{ id: 'fast', value: 'true' }]);
  assert.equal(grok46.cursorEffort, 'high');
  assert.deepEqual(composer.cursorParameters, [{ id: 'fast', value: 'true' }]);
  assert.ok(grok47.aliases.includes('cursor-cli:grok-4.7[context=256k,reasoning_effort=high,fast=true]:default'));
  assert.equal(controller.data.settings.mode, 'cursor-cli:grok-4.6:high', 'the saved manual selection follows, at its saved level');

  const ids = controller.catalog().filter(p => p.provider === 'cursor-cli').map(p => p.id);
  assert.equal(new Set(ids).size, ids.length, 'no duplicate worker IDs');
  assert.deepEqual(ids.filter(id => id.startsWith('cursor-cli:grok-4.7:')), ['cursor-cli:grok-4.7:low', 'cursor-cli:grok-4.7:medium', 'cursor-cli:grok-4.7:high', 'cursor-cli:grok-4.7:xhigh']);
  // Fast mode is on by default; each model is listed again with it off (2026-11-06, the user).
  assert.deepEqual(ids.filter(id => id.startsWith('cursor-cli:grok-4.7+nofast:')), ['cursor-cli:grok-4.7+nofast:low', 'cursor-cli:grok-4.7+nofast:medium', 'cursor-cli:grok-4.7+nofast:high', 'cursor-cli:grok-4.7+nofast:xhigh']);
  const high = controller.catalog().find(p => p.id === 'cursor-cli:grok-4.6:high');
  assert.deepEqual([high.model, high.parameterized, high.effortOption, high.parameters], ['grok-4.6', true, 'effort', [{ id: 'fast', value: 'true' }]]);
  assert.equal(controller.catalog().find(p => p.id === 'cursor-cli:composer-2.5:default').parameterized, true);
  // Old IDs (queued messages, task routes) still resolve.
  assert.equal(controller.resolveWorker('cursor-cli:grok-4.6[effort=high,fast=true]:default').id, 'cursor-cli:grok-4.6:high');
  assert.equal(controller.migrateCursorEntries(), false, 'idempotent');
});

test('"Allow for this session" remembers the exact Claude/Cursor action per session; Codex gets its native decision', async t => {
  const { controller, fake } = await setup(t);
  controller.data.settings.claudeEnabled = true;
  controller.claude.status = { installed: true, loggedIn: true };
  const session = controller.create();
  session.helperTools = false;
  const pending = () => [...controller.requests.values()].filter(r => r.id.startsWith('cli-'));
  let results = [];
  controller.claude.run = async ({ approve }) => {
    const bash = command => ({ title: 'Allow Claude to use Bash?', rawInput: { tool: 'Bash', command }, toolName: 'Bash', input: { command, description: 'varies' } });
    const first = approve(bash('ninja -C build'));
    const [request] = pending();
    assert.equal(controller.snapshot().requests.find(r => r.id === request.id).canAllowSession, true);
    controller.answer(request.id, { decision: 'acceptForSession' });
    results.push(await first);
    results.push(await approve({ ...bash('ninja -C build'), input: { command: 'ninja -C build', description: 'another wording' } }));
    const other = approve(bash('rm -rf build'));
    assert.equal(pending().length, 1, 'a different command still asks');
    controller.answer(pending()[0].id, { decision: 'decline' });
    results.push(await other);
    const plan = approve({ title: 'Approve Cursor plan', rawInput: {}, kind: 'plan' });
    assert.equal(controller.snapshot().requests.find(r => r.id === pending()[0].id).canAllowSession, false, 'plans are never remembered');
    assert.throws(() => controller.answer(pending()[0].id, { decision: 'acceptForSession' }), /Invalid approval/);
    controller.answer(pending()[0].id, { decision: 'accept' });
    results.push(await plan);
    const unnamed = approve({ title: 'Allow Gemini to run a tool?', toolName: null, input: {} });
    assert.equal(controller.snapshot().requests.find(r => r.id === pending()[0].id).canAllowSession, false,
      'a Gemini request without a tool name offers one-time approval only');
    assert.throws(() => controller.answer(pending()[0].id, { decision: 'acceptForSession' }), /Invalid approval/);
    controller.answer(pending()[0].id, { decision: 'accept' });
    results.push(await unnamed);
    return { result: 'ok' };
  };
  await controller.send({ id: session.id, text: 'build', mode: 'claude-cli:sonnet', task: 'off' });
  assert.deepEqual(results, [true, true, false, true, true]);
  assert.equal(pending().length, 0, 'the remembered action did not prompt');
  // Another session does not inherit it, and an access change clears it.
  assert.equal(controller.sessionAllows.get(session.id).size, 1);
  await controller.permissions(session.id, 'read-only');
  assert.equal(controller.sessionAllows.has(session.id), false);

  // Codex approvals pass acceptForSession through; permission grants become session-scoped.
  const responses = [];
  fake.respond = (id, result) => responses.push([id, result]);
  controller.requests.set('c1', { id: 'c1', method: 'item/commandExecution/requestApproval', params: { threadId: 't' } });
  controller.requests.set('p1', { id: 'p1', method: 'item/permissions/requestApproval', params: { threadId: 't', permissions: { network: true } } });
  assert.equal(controller.snapshot().requests.find(r => r.id === 'c1').canAllowSession, true);
  controller.answer('c1', { decision: 'acceptForSession' });
  controller.answer('p1', { decision: 'acceptForSession' });
  assert.deepEqual(responses, [['c1', { decision: 'acceptForSession' }], ['p1', { permissions: { network: true }, scope: 'session' }]]);
});

test('"Allow for this session" keys never cover more than the approved action', () => {
  const { sessionAllowKey } = require('../src/controller/shared.cjs');
  const claude = (toolName, input, extra = {}) => sessionAllowKey({ title: `Allow Claude to use ${toolName}?`, rawInput: { tool: toolName, ...input }, toolName, input, ...extra });
  // MCP and other tools repeat their whole input; the generic title is never the target.
  const merge = number => claude('mcp__github__merge_pull_request', { owner: 'o', repo: 'r', pull_number: number });
  assert.ok(merge(12));
  assert.notEqual(merge(12), merge(99));
  assert.equal(merge(12), claude('mcp__github__merge_pull_request', { pull_number: 12, repo: 'r', owner: 'o' }), 'key order does not matter');
  assert.notEqual(claude('mcp__shell__run', { command: 'git', args: ['status'] }), claude('mcp__shell__run', { command: 'git', args: ['push', '--force'] }));
  // An input field named "tool" cannot pose as another tool.
  assert.notEqual(claude('mcp__x__run', { tool: 'Bash', command: 'ls' }), claude('Bash', { command: 'ls' }));
  // Known tools key on their target; a missing target, plans and questions are not remembered.
  assert.equal(claude('Bash', { command: 'ls', description: 'a' }), claude('Bash', { command: 'ls', description: 'b' }));
  assert.notEqual(claude('Bash', { command: 'npm test' }), claude('Bash', { command: 'npm test', dangerouslyDisableSandbox: true }), 'leaving the sandbox is a different action');
  assert.equal(claude('Bash', { description: 'no command' }), null);
  assert.notEqual(claude('Read', { file_path: '/a' }), claude('Read', { file_path: '/a' }, { blockedPath: '/a' }));
  assert.notEqual(claude('Grep', { pattern: 'x', path: '/a' }), claude('Grep', { pattern: 'x', path: '/b' }));
  assert.equal(claude('ExitPlanMode', { plan: 'p' }), null);
  assert.equal(claude('AskUserQuestion', { questions: [] }), null);
  // Cursor: the title names the command or file; MCP arguments come from the content.
  const cursor = (kind, title, content) => sessionAllowKey({ toolCallId: String(Math.random()), title, kind, status: 'pending', content });
  assert.equal(cursor('execute', '`ls -la`'), cursor('execute', '`ls -la`'), 'the call id is not part of the key');
  assert.notEqual(cursor('execute', '`ls -la`'), cursor('execute', '`rm -rf /`'));
  const args = pull => [{ type: 'content', content: { type: 'text', text: JSON.stringify({ pull }) } }];
  assert.notEqual(cursor('other', 'github: merge_pull_request', args(12)), cursor('other', 'github: merge_pull_request', args(99)));
  assert.equal(cursor('execute', ''), null);
  assert.equal(sessionAllowKey({ toolCallId: 'x', kind: 'execute' }), null);
  assert.equal(cursor('other', 'Unknown operation'), null);
  // Mail through an MCP tool: a different recipient or body is a different action, for Claude and for Cursor.
  const mail = (to, body) => claude('mcp__mail__send_email', { to, subject: 'Build status', body });
  assert.notEqual(mail('team@example.com', 'green'), mail('boss@example.com', 'green'));
  assert.notEqual(mail('team@example.com', 'green'), mail('team@example.com', 'red'));
  const cursorMail = (to, body) => cursor('other', 'mail: send_email', [{ type: 'content', content: { type: 'text', text: JSON.stringify({ to, body }) } }]);
  assert.notEqual(cursorMail('team@example.com', 'green'), cursorMail('boss@example.com', 'red'));
  assert.equal(cursor('other', 'mail: send_email'), null, 'an MCP request without its arguments is never remembered');
  assert.equal(sessionAllowKey({ title: 'Approve Cursor plan', rawInput: {}, kind: 'plan' }), null);
});

test('usage limits: an Auto message fails over once to another provider; manual selections only report it', async t => {
  const { controller, fake, smartRouter } = await setup(t);
  controller.data.settings.claudeEnabled = true;
  controller.claude.status = { installed: true, loggedIn: true };
  const routed = [];
  // Prefer Claude while it is offered; the controller leaves limited providers out of the catalog.
  smartRouter.choose = async (_text, session) => {
    routed.push(session.routingCatalog.map(p => p.provider || 'codex'));
    const pick = session.routingCatalog.find(p => p.provider === 'claude-cli') || session.routingCatalog.find(p => (p.provider || 'codex') === 'codex');
    return { ...pick, source: 'model', reason: 'test' };
  };
  const reset = Date.now() + 3600 * 1000;
  let claudeRuns = 0;
  controller.claude.run = async () => {
    claudeRuns++;
    throw Object.assign(new Error("You've hit your session limit"), { limit: { until: reset, reason: 'limit', type: 'five_hour' } });
  };
  const session = controller.create();
  session.helperTools = false;
  await controller.send({ id: session.id, text: 'build it', mode: 'auto', task: 'off' });
  await flush();
  assert.equal(claudeRuns, 1);
  assert.equal(controller.limits.limited('claude-cli').until, reset);
  assert.ok(routed[1] && !routed[1].includes('claude-cli'), 'the retry was routed without Claude');
  assert.equal(fake.turnIds.length, 1, 'the retry went to Codex');
  assert.match(session.notice, /Claude reached its usage limit until .*another provider/);
  assert.equal(controller.snapshot().providerLimits['claude-cli'].until, reset);
  // The retried message hits Codex's limit too: reported, never retried again.
  controller.notification({ method: 'turn/completed', params: { threadId: session.threadId, turn: { id: fake.turnIds[0], status: 'failed', error: { message: 'You have hit your usage limit.', codexErrorInfo: 'usageLimitExceeded' } } } });
  await flush();
  assert.equal(fake.turnIds.length, 1);
  assert.ok(controller.limits.limited('codex'));
  assert.match(session.error, /ChatGPT \(Codex\) reached its usage limit/);
  assert.equal((session.queue || []).length, 0);

  // Manual selection: no failover.
  controller.limits.clear('claude-cli'); controller.limits.clear('codex');
  await controller.send({ id: session.id, text: 'manual', mode: 'claude-cli:sonnet', task: 'off' });
  await flush();
  assert.equal(claudeRuns, 2);
  assert.equal((session.queue || []).length, 0);
  assert.match(session.error, /Claude reached its usage limit until/);

  // A later success on a provider clears its limit.
  controller.claude.run = async () => ({ result: 'ok' });
  await controller.send({ id: session.id, text: 'again', mode: 'claude-cli:sonnet', task: 'off' });
  assert.equal(controller.limits.limited('claude-cli'), null);
});

test('a router at its usage limit is never replaced by another provider\'s router: Auto effort runs its default effort', async t => {
  const { controller, smartRouter } = await setup(t);
  controller.data.settings.claudeEnabled = true;
  controller.claude.status = { installed: true, loggedIn: true };
  controller.data.settings.secondaryModel = 'claude-cli:haiku';
  const routers = [];
  smartRouter.choose = async (_text, session) => {
    routers.push(session.routerChoice.id);
    throw Object.assign(new Error('Smart routing stopped: limit'), { limit: { until: null, reason: 'limit' }, limitProvider: 'claude-cli' });
  };
  const session = controller.create();
  // Legacy Auto has no default to fall back to: the limit is reported, and no other router is asked.
  await assert.rejects(controller.send({ id: session.id, text: 'hi', mode: 'auto', task: 'off' }), /limit/);
  assert.deepEqual(routers, ['claude-cli:haiku']);
  assert.ok(controller.limits.limited('claude-cli'));
  assert.equal(controller.effectiveRouter(), null, 'later messages have no router until the limit clears');
  assert.equal(controller.data.settings.secondaryModel, 'claude-cli:haiku', 'the saved router choice is kept');
  // Auto effort runs its model's default effort without calling any router.
  const auto = 'autoeffort:codex:gpt-5.6-terra';
  await controller.send({ id: session.id, text: 'hello', mode: auto, task: 'off' });
  assert.deepEqual(routers, ['claude-cli:haiku'], 'no other provider\'s router');
  assert.equal(session.routes.at(-1).id, controller.autoEffortDefault(auto).id);
});

test('usage limits: Stop is never overridden by the failover, and the refused attempt runs no checks', async t => {
  const { controller, fake, smartRouter } = await setup(t);
  controller.data.settings.claudeEnabled = true;
  controller.claude.status = { installed: true, loggedIn: true };
  smartRouter.choose = async (_text, session) => ({ ...session.routingCatalog.find(p => (p.provider || 'codex') === 'codex'), source: 'model', reason: 'test' });
  const session = controller.create();
  session.helperTools = false;
  controller.data.settings.checks[session.workspace] = [{ id: 'c1', name: 'Build', argv: ['node', '--version'], cwd: session.workspace, timeoutMs: 10000, readOnlySafe: true }];
  let checks = 0;
  controller.runCheck = async () => { checks++; return { id: 'c1', name: 'Build', status: 'passed' }; };
  const limited = turn => controller.notification({ method: 'turn/completed', params: { threadId: session.threadId,
    turn: { id: turn, status: 'failed', error: { message: 'You have hit your usage limit.', codexErrorInfo: 'usageLimitExceeded' } } } });
  // Stopped while Codex was refusing the turn: reported, not resent.
  await controller.send({ id: session.id, text: 'build it', mode: 'auto', task: 'on' });
  await controller.stop();
  limited(fake.turnIds[0]);
  await flush(); await controller.gateDone; await flush();
  assert.equal(fake.turnIds.length, 1);
  assert.equal((session.queue || []).length, 0, 'nothing was queued after Stop');
  assert.match(session.error, /usage limit/);
  // Not stopped: the refused attempt ends without running checks, and the message goes to Claude. The router the
  // user picked is a Claude model, so routing itself survives the Codex limit (no router is swapped in).
  controller.data.settings.secondaryModel = 'claude-cli:haiku';
  controller.limits.clear('codex');
  let claudeRuns = 0;
  controller.claude.run = async () => { claudeRuns++; return { result: 'done' }; };
  smartRouter.choose = async (_text, session) => ({ ...(session.routingCatalog.find(p => (p.provider || 'codex') === 'codex') || session.routingCatalog.find(p => p.provider === 'claude-cli')), source: 'model', reason: 'test' });
  await controller.send({ id: session.id, text: 'build again', mode: 'auto', task: 'on' });
  limited(fake.turnIds[1]);
  await flush(); await controller.gateDone; await flush(); await controller.gateDone; await flush();
  const refused = session.tasks.find(task => task.goal === 'build again' && task.reason === 'usage limit');
  assert.equal(refused?.state, 'needs-you');
  assert.equal(claudeRuns, 1, 'the message was resent to Claude');
  assert.equal(checks, 1, 'only the resent turn ran the configured check');
});

test('a Claude Opus weekly limit leaves the other Claude models usable, and only an Opus success lifts it', async t => {
  const { controller, smartRouter } = await setup(t);
  controller.data.settings.claudeEnabled = true;
  controller.claude.status = { installed: true, loggedIn: true };
  const routed = [];
  smartRouter.choose = async (_text, session) => {
    routed.push(session.routingCatalog.filter(p => p.provider === 'claude-cli').map(p => p.model));
    return { ...(session.routingCatalog.find(p => p.model === 'opus') || session.routingCatalog.find(p => p.model === 'sonnet')), source: 'model', reason: 'test' };
  };
  const models = [];
  controller.claude.run = async ({ model }) => {
    models.push(model);
    if (model === 'opus') throw Object.assign(new Error('Opus limit'), { limit: { until: Date.now() + 3600000, reason: 'limit', type: 'seven_day_opus', family: 'opus' } });
    return { result: 'ok' };
  };
  const session = controller.create();
  session.helperTools = false;
  await controller.send({ id: session.id, text: 'review', mode: 'auto', task: 'off' });
  await flush();
  assert.deepEqual(models, ['opus', 'sonnet'], 'the retry stayed on Claude with another model');
  assert.ok(!routed[1].includes('opus') && routed[1].includes('sonnet'));
  assert.match(session.notice, /Claude Opus reached its usage limit/);
  assert.ok(controller.limits.limited('claude-cli', 'opus'), 'a Sonnet success does not lift the Opus limit');
  assert.equal(controller.limits.limited('claude-cli', 'sonnet'), null);
});

test('one model per task: the task, its worker and the worker\'s reported status follow each turn', async t => {
  const { controller, fake, smartRouter } = await setup(t);
  const terra = id => controller.catalog().find(p => p.id === id);
  let next;
  smartRouter.choose = async () => ({ ...next, source: 'model', reason: 'test' });
  const session = controller.create();
  const reply = (turn, text) => {
    controller.notification({ method: 'item/completed', params: { threadId: session.threadId, turnId: turn, item: { id: `a-${turn}`, type: 'agentMessage', phase: 'final_answer', text } } });
    complete(controller, session, turn);
  };
  // The first message starts a task on the routed worker; the worker's last line sets its status.
  next = { ...terra('codex:gpt-5.6-terra:low'), sameTask: false };
  await controller.send({ id: session.id, text: 'Fix the shadow map flicker', mode: 'auto', task: 'off' });
  reply(fake.turnIds[0], 'Which cascade flickers?\n\n[task: needs-input]');
  await flush();
  assert.deepEqual({ ...session.job, startedAt: 0, updatedAt: 0 }, { goal: 'Fix the shadow map flicker', startedAt: 0, updatedAt: 0, status: 'needs-input', turns: 1,
    worker: { id: 'codex:gpt-5.6-terra:low', provider: 'codex', model: 'gpt-5.6-terra', effort: 'low', label: terra('codex:gpt-5.6-terra:low').label } });
  // A reply continues it (the router said so); no status line means "unknown".
  next = { ...terra('codex:gpt-5.6-terra:low'), sameTask: true };
  await controller.send({ id: session.id, text: 'The second one', mode: 'auto', task: 'off' });
  reply(fake.turnIds[1], 'Fixed the bias.');
  await flush();
  assert.equal(session.job.goal, 'Fix the shadow map flicker');
  assert.equal(session.job.turns, 2);
  assert.equal(session.job.status, 'unknown');
  // A manual pick after "unknown" starts a new task, so a worker that never reports cannot pin the first task forever.
  await controller.send({ id: session.id, text: 'Manual question', mode: 'codex:gpt-5.6-terra:low', task: 'off' });
  reply(fake.turnIds[2], 'Answer.\n**[task: pending]**');
  await flush();
  assert.equal(session.job.goal, 'Manual question');
  assert.equal(session.job.status, 'pending', 'a formatted status line is read too');
  fake.turnIds.splice(2, 1); // keep the indexes below
  // A manual pick continues a task reported as pending and becomes its worker.
  await controller.send({ id: session.id, text: 'use the stronger one for this', mode: 'codex:gpt-5.6-sol:high', task: 'off' });
  reply(fake.turnIds[2], 'Done.\n[task: done]');
  await flush();
  assert.equal(session.job.goal, 'Manual question', 'the pending task continued');
  assert.equal(session.job.turns, 2);
  assert.equal(session.job.worker.id, 'codex:gpt-5.6-sol:high');
  assert.equal(session.job.status, 'done');
  // The router says the next prompt is a different task: a new task starts; a failed turn leaves it pending.
  next = { ...terra('codex:gpt-5.6-terra:low'), sameTask: false };
  await controller.send({ id: session.id, text: 'Now translate the README intro into Greek', mode: 'auto', task: 'off' });
  complete(controller, session, fake.turnIds[3], 'failed');
  await flush();
  assert.equal(session.job.goal, 'Now translate the README intro into Greek');
  assert.equal(session.job.turns, 1);
  assert.equal(session.job.status, 'pending');
  // After "done", a manual pick starts a new task.
  session.job.status = 'done';
  await controller.send({ id: session.id, text: 'Something else', mode: 'codex:gpt-5.6-sol:high', task: 'off' });
  reply(fake.turnIds[4], 'ok\n[task: done]');
  await flush();
  assert.equal(session.job.goal, 'Something else');
});

test('task status lines stay out of handoffs to another provider', async t => {
  const { controller } = await setup(t);
  controller.data.settings.claudeEnabled = true;
  controller.claude.status = { installed: true, loggedIn: true };
  const session = controller.create();
  session.helperTools = false;
  controller.claude.run = async ({ onEvent }) => {
    onEvent({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'All set.\n\n[task: done]' }] } });
    return { result: 'All set.\n\n[task: done]' };
  };
  await controller.send({ id: session.id, text: 'rename the file', mode: 'claude-cli:sonnet', task: 'off' });
  await flush();
  assert.equal(session.job.status, 'done');
  assert.ok(session.directContext.length);
  assert.ok(!JSON.stringify(session.directContext).includes('[task:'), JSON.stringify(session.directContext));
});

test('CLI commentary phases survive late snapshots but stay out of final handoffs', async t => {
  const { controller } = await setup(t);
  controller.data.settings.claudeEnabled = true;
  controller.claude.status = { installed: true, loggedIn: true };
  const session = controller.create();
  session.helperTools = false;
  controller.claude.run = async ({ onEvent }) => {
    const message = (id, content, phase) => onEvent({ type: 'assistant', message: { id, content, phase } });
    message('progress', [{ type: 'text', text: 'Still checking.' }]);
    message('progress', [], 'commentary');
    message('tool-only', [{ type: 'tool_use', id: 'call', name: 'read', input: {} }], 'commentary');
    return { result: 'Verified.' };
  };
  await controller.send({ id: session.id, text: 'Check the file', mode: 'claude-cli:sonnet', task: 'off' });
  await flush();
  assert.deepEqual(session.items.filter(i => i.type === 'agentMessage').map(i => [i.phase, i.text]),
    [['commentary', 'Still checking.'], ['final_answer', 'Verified.']]);
  assert.match(JSON.stringify(session.directContext), /Verified/);
  assert.doesNotMatch(JSON.stringify(session.directContext), /Still checking/);
});

test('CLI follow-ups include delegated history arriving during a turn exactly once', async t => {
  const { controller } = await setup(t);
  controller.data.settings.claudeEnabled = true;
  controller.claude.status = { installed: true, loggedIn: true };
  const session = controller.create(); session.helperTools = false;
  const prompts = [];
  controller.claude.run = async ({ prompt, onEvent }) => {
    prompts.push(prompt);
    if (prompts.length === 1) session.items.push({ id: 'delegated-late', delegatedFrom: 'worker-chat', type: 'agentMessage', text: 'Late delegated history.' });
    onEvent({ type: 'assistant', message: { id: 'reply-' + prompts.length, content: [{ type: 'text', text: 'Finished.' }] } });
    return { result: 'Finished.' };
  };
  for (let turn = 0; turn < 3; turn++) {
    await controller.send({ id: session.id, text: 'Continue ' + turn, mode: 'claude-cli:sonnet', task: 'off' });
    await flush();
  }
  assert.doesNotMatch(prompts[0], /Late delegated history/);
  assert.match(prompts[1], /Late delegated history/);
  assert.doesNotMatch(prompts[2], /Late delegated history/);
});

test('decision trace: turns and final checks, with no text, and no automatic wiki turn', async t => {
  const { controller, fake } = await setup(t);
  const records = [];
  controller.trace = { record: entry => records.push(entry), summary: () => ({ turns: 0, wiki: {} }) };
  const session = controller.create();
  controller.permissions(session.id, 'danger-full-access');
  arm(controller, fake);
  addCheck(controller, session, ['unit-tests']);
  fs.mkdirSync(path.join(session.workspace, 'docs', 'wiki'), { recursive: true });
  fs.writeFileSync(path.join(session.workspace, 'docs', 'wiki', 'index.md'), '# Wiki\n');
  await controller.send({ id: session.id, text: 'Implement retry handling', mode: 'terra-light' });
  controller.notification({ method: 'item/completed', params: { threadId: session.threadId, turnId: fake.turnIds[0], item: { id: 'a1', type: 'agentMessage', phase: 'final_answer', text: 'Added retries.\n[task: done]' } } });
  complete(controller, session, fake.turnIds[0]);
  await controller.gateDone;
  const turn = records.find(r => r.event === 'turn' && r.kind === 'message');
  assert.deepEqual(turn.route, { source: 'manual', provider: 'codex', model: 'gpt-5.6-terra', effort: 'low', sameTask: null, routerPick: null, escalatedFrom: null, failover: false, switched: false, effortCap: null });
  assert.deepEqual(turn.outcome, { status: 'completed', limit: false, reportedTask: 'done' });
  const checks = records.find(r => r.event === 'checks');
  assert.deepEqual({ state: checks.state, checks: checks.checks }, { state: 'checks-passed', checks: { configured: 1, ran: 1, passed: 1, failed: 0, blocked: 0 } }, 'checks are traced apart from the reported status');
  assert.ok(!records.some(r => r.kind === 'wiki-maintenance'));
  assert.equal(fake.turnIds.length, 1);
  assert.ok(!JSON.stringify(records).includes('Implement retry'), 'no prompt or reply text in the trace');
});

test('traced worker tokens cover the whole turn, not only its last model call', async t => {
  const { controller, fake } = await setup(t);
  const records = [];
  controller.trace = { record: entry => records.push(entry), summary: () => ({ turns: 0, wiki: {} }) };
  controller.data.settings.claudeEnabled = true;
  controller.claude.status = { installed: true, loggedIn: true };
  const session = controller.create();
  session.helperTools = false;
  // Claude: two model calls in one turn; the result carries the turn's total.
  controller.claude.run = async ({ onEvent }) => {
    onEvent({ type: 'assistant', message: { id: 'm1', usage: { input_tokens: 100, cache_read_input_tokens: 50, output_tokens: 20 }, content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] } });
    onEvent({ type: 'assistant', message: { id: 'm2', usage: { input_tokens: 100, cache_read_input_tokens: 50, output_tokens: 30 }, content: [{ type: 'text', text: 'Done.' }] } });
    return { result: 'Done.', usage: { input_tokens: 200, cache_read_input_tokens: 100, output_tokens: 50 } };
  };
  await controller.send({ id: session.id, text: 'read it', mode: 'claude-cli:sonnet', task: 'off' });
  await flush();
  assert.deepEqual(records.find(r => r.event === 'turn').worker.tokens, { input: 300, cached: 100, output: 50 });
  // Cursor reports no usage: unknown stays null, never zero.
  controller.data.settings.cursorEnabled = true;
  controller.cursor.status = { installed: true, loggedIn: true };
  controller.cursor.models = [{ id: 'composer-2.5', label: 'Composer 2.5', parameterized: true }];
  controller.providerSettings({ action: 'enableDiscovered', provider: 'cursor-cli', model: 'composer-2.5', label: 'Composer 2.5' });
  controller.cursor.run = async () => ({ result: 'Done.' });
  const cursorSession = controller.create();
  cursorSession.helperTools = false;
  await controller.send({ id: cursorSession.id, text: 'read it', mode: 'cursor-cli:composer-2.5:default', task: 'off' });
  await flush();
  const cursorTurn = records.filter(r => r.event === 'turn').at(-1);
  assert.equal(cursorTurn.route.provider, 'cursor-cli');
  assert.equal(cursorTurn.worker.tokens, null);
  // A Cursor tool card takes the name and input Cursor fills in later, and keeps a rawOutput result.
  controller.cursor.run = async ({ onEvent }) => {
    onEvent({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'g1', name: 'grep', input: {} }] } });
    onEvent({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'g1', name: 'grep "harbor"', input: { pattern: 'harbor' } }] } });
    onEvent({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'g1', content: { totalMatches: 1 } }] } });
    return { result: 'Done.' };
  };
  await controller.send({ id: cursorSession.id, text: 'search it', mode: 'cursor-cli:composer-2.5:default', task: 'off' });
  await flush();
  const card = cursorSession.items.find(item => item.id === 'g1');
  assert.deepEqual([card.tool, card.arguments, card.status, card.result], ['grep "harbor"', { pattern: 'harbor' }, 'completed', { totalMatches: 1 }]);
  // Codex: reports after each model call carry the thread total and that call; the turn is their difference.
  const codex = controller.create();
  await controller.send({ id: codex.id, text: 'go', mode: 'terra-light', task: 'off' });
  const turn = fake.turnIds.at(-1);
  const report = (total, last) => controller.notification({ method: 'thread/tokenUsage/updated', params: { threadId: codex.threadId, turnId: turn,
    tokenUsage: { total: { inputTokens: total[0], cachedInputTokens: total[1], outputTokens: total[2] }, last: { inputTokens: last[0], cachedInputTokens: last[1], outputTokens: last[2] } } } });
  report([1100, 400, 90], [100, 0, 20]); // the thread had 1000/400/70 before this turn
  report([1300, 500, 140], [200, 100, 50]);
  report([1300, 500, 140], [200, 100, 50]); // a repeated report changes nothing
  complete(controller, codex, turn);
  await flush();
  assert.deepEqual(records.filter(r => r.event === 'turn').at(-1).worker.tokens, { input: 300, cached: 100, output: 70 });
});

test('Claude token counts include subagent calls, update while the turn runs and keep a stopped turn’s calls', async t => {
  const { controller } = await setup(t);
  controller.data.settings.claudeEnabled = true;
  controller.claude.status = { installed: true, loggedIn: true };
  const session = controller.create();
  session.helperTools = false;
  let emit, finish, reached;
  controller.claude.run = ({ signal, onEvent }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('Claude stopped.')), { once: true });
    emit = onEvent;
    finish = resolve;
    reached();
  });
  const running = () => new Promise(resolve => { reached = resolve; });
  const call = (id, input, cached, output, extra = {}) =>
    ({ type: 'assistant', ...extra, message: { id, usage: { input_tokens: input, cache_read_input_tokens: cached, output_tokens: output }, content: [] } });
  const callStart = (id, input, cached) =>
    ({ type: 'stream_event', event: { type: 'message_start', message: { id, usage: { input_tokens: input, cache_read_input_tokens: cached, output_tokens: 1 } } } });

  // One main call streamed three times and one subagent call: each counts once, as soon as it streams.
  let started = running();
  const sent = controller.send({ id: session.id, text: 'review', mode: 'claude-cli:sonnet', task: 'off' });
  await started;
  emit(callStart('m1', 20, 80));
  emit(call('m1', 20, 80, 4));
  emit(call('m1', 20, 80, 10));
  emit(call('s1', 10, 40, 7, { parent_tool_use_id: 'toolu_agent' }));
  const first = { inputTokens: 150, cachedInputTokens: 120, outputTokens: 17 };
  assert.deepEqual(session.usage.total, first);
  assert.deepEqual(session.routes.at(-1).turnUsage, first);
  // Claude's result counts only the main conversation.
  finish({ result: 'Done.', usage: { input_tokens: 20, cache_read_input_tokens: 80, output_tokens: 10 } });
  await sent;
  await until(() => !controller.busy);
  assert.deepEqual(session.usage.total, first);
  assert.deepEqual(session.routes.at(-1).budgetFinalUsage, first);

  // A stopped turn keeps what it streamed, including a call cut off after message_start, and usage recorded elsewhere
  // meanwhile stays.
  started = running();
  const stopped = controller.send({ id: session.id, text: 'again', mode: 'claude-cli:sonnet', task: 'off' });
  await started;
  emit(call('m2', 30, 120, 6));
  session.usage.total.outputTokens += 1000;
  emit(callStart('m3', 5, 150));
  await controller.stop();
  await stopped;
  assert.equal(session.status, 'interrupted');
  const total = { inputTokens: 150 + 150 + 155, cachedInputTokens: 120 + 120 + 150, outputTokens: 17 + 6 + 1000 + 1 };
  assert.deepEqual(session.usage.total, total);
  assert.deepEqual(readSessionData(controller.filename).sessions.find(item => item.id === session.id).usage.total, total);
  assert.deepEqual(session.routes.at(-1).turnUsage, { inputTokens: 305, cachedInputTokens: 270, outputTokens: 7 });
});

test('a snapshot builds the model catalog a fixed number of times, not once per preset', async t => {
  const { controller } = await setup(t);
  // The free plan makes the plan check read the catalog; it once ran for every preset (every bot, every window update).
  controller.account = { type: 'chatgpt', plan: 'free' };
  const catalog = controller.catalog.bind(controller);
  let builds = 0;
  controller.catalog = () => { builds++; return catalog(); };
  const snapshot = controller.snapshot();
  assert.ok(snapshot.presets.length > 10, 'enough presets to show a per-preset cost');
  // 7 fixed builds (router and chat-scan lists, plan check) against 83 for 19 presets when the plan was checked per preset.
  assert.ok(builds < snapshot.presets.length, `catalog built ${builds} times for ${snapshot.presets.length} presets`);
});

test('a Claude turn does not wait for Codex to connect; Codex and Auto turns still do', async t => {
  const { controller } = await setup(t);
  controller.data.settings.claudeEnabled = true;
  controller.claude.status = { installed: true, loggedIn: true };
  controller.claude.run = async () => ({ result: 'Done.' });
  const session = controller.create();
  session.helperTools = false;
  controller.connection = 'connecting';

  await controller.send({ id: session.id, text: 'review', mode: 'claude-cli:sonnet', task: 'off' });
  await until(() => !controller.busy);
  assert.equal(session.status, 'completed');
  assert.ok(session.items.some(item => item.type === 'agentMessage' && item.text === 'Done.'));

  await assert.rejects(controller.send({ id: session.id, text: 'again', mode: 'terra-light', task: 'off' }), /Codex is still connecting/);
  await assert.rejects(controller.send({ id: session.id, text: 'again', mode: 'auto', task: 'off' }), /Codex is still connecting/);
});

test('Claude output tokens come from message_delta and the result, not the partial counts on assistant events', async t => {
  const { controller } = await setup(t);
  controller.data.settings.claudeEnabled = true;
  controller.claude.status = { installed: true, loggedIn: true };
  const session = controller.create();
  session.helperTools = false;
  let emit, finish, reached;
  const started = new Promise(resolve => { reached = resolve; });
  controller.claude.run = ({ onEvent }) => new Promise(resolve => {
    emit = onEvent;
    finish = resolve;
    reached();
  });
  const usage = (input, cached, output) => ({ input_tokens: input, cache_read_input_tokens: cached, output_tokens: output });

  const sent = controller.send({ id: session.id, text: 'review', mode: 'claude-cli:sonnet', task: 'off' });
  await started;
  emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm1', usage: usage(20, 80, 1) } } });
  emit({ type: 'assistant', message: { id: 'm1', usage: usage(20, 80, 3), content: [] } });
  emit({ type: 'stream_event', event: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 400 } } });
  assert.equal(session.usage.total.outputTokens, 400);

  // A call whose message_delta never arrived, and a subagent call (subagents send no message_delta).
  emit({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm2', usage: usage(10, 90, 1) } } });
  emit({ type: 'assistant', message: { id: 'm2', usage: usage(10, 90, 2), content: [] } });
  emit({ type: 'assistant', parent_tool_use_id: 'toolu_agent', message: { id: 's1', usage: usage(30, 0, 5), content: [] } });
  assert.deepEqual(session.usage.total, { inputTokens: 230, cachedInputTokens: 170, outputTokens: 407 });

  // The result counts the main conversation exactly: 400 + 500 output.
  finish({ result: 'Done.', usage: usage(30, 170, 900) });
  await sent;
  await until(() => !controller.busy);
  const total = { inputTokens: 230, cachedInputTokens: 170, outputTokens: 905 };
  assert.deepEqual(session.usage.total, total);
  assert.deepEqual(session.routes.at(-1).turnUsage, total);
});

// Real Claude Code results (Opus 5.5, 2026-10-28): turn A, then turn D resuming A's session, and turn B with one subagent.
const OPUS_RESULTS = {
  A: { session_id: 'f44ece8e', usage: { input_tokens: 20, cache_read_input_tokens: 309258, cache_creation_input_tokens: 28825, output_tokens: 8689 },
    modelUsage: { 'claude-opus-5-5': { inputTokens: 20, cacheReadInputTokens: 309258, cacheCreationInputTokens: 28825, outputTokens: 8689, contextWindow: 1000000 } },
    total_cost_usd: 0.46631159999999994 },
  D: { session_id: 'f44ece8e', usage: { input_tokens: 2, cache_read_input_tokens: 16564, cache_creation_input_tokens: 34008, output_tokens: 4 },
    modelUsage: { 'claude-opus-5-5': { inputTokens: 22, cacheReadInputTokens: 325822, cacheCreationInputTokens: 62833, outputTokens: 8693, contextWindow: 1000000 } },
    total_cost_usd: 0.7417763999999999 },
  B: { session_id: 'deb75872', usage: { input_tokens: 4, cache_read_input_tokens: 46159, cache_creation_input_tokens: 9285, output_tokens: 515 },
    modelUsage: { 'claude-opus-5-5': { inputTokens: 10, cacheReadInputTokens: 89563, cacheCreationInputTokens: 33699, outputTokens: 1666, contextWindow: 1000000 } },
    total_cost_usd: 0.24762260000000003 },
};

async function claudeChat(t) {
  const { controller } = await setup(t);
  controller.data.settings.claudeEnabled = true;
  controller.claude.status = { installed: true, loggedIn: true };
  const runs = [];
  const chat = { controller, runs, reply: null };
  controller.claude.run = async options => {
    runs.push(options);
    const result = chat.reply(options.onEvent);
    options.onEvent({ type: 'system', subtype: 'init', session_id: result.session_id });
    return { result: 'Done.', ...result };
  };
  chat.session = controller.create();
  chat.session.helperTools = false;
  chat.turn = async text => {
    await controller.send({ id: chat.session.id, text, mode: 'claude-cli:sonnet', task: 'off' });
    await until(() => !controller.busy);
    return chat.session.routes.at(-1);
  };
  return chat;
}

test('the window state leaves out directContext, history quoted only to Codex', async t => {
  const { controller } = await setup(t);
  const session = controller.create();
  session.directContext = [{ question: 'Older question', answer: 'Older answer' }];
  const shown = controller.snapshot().sessions.find(chat => chat.id === session.id);
  assert.equal(shown.directContext, undefined);
  assert.equal(session.directContext.length, 1, 'kept for the next Codex turn');
});

// 2026-11-12: directContext grew to 1 MB in a chat Codex never ran in, all of it to be quoted to Codex.
test('the history kept for Codex holds only the newest exchanges, up to 100,000 characters, and always the newest', async t => {
  const { controller } = await setup(t);
  const session = controller.create();
  for (let index = 0; index < 30; index++) controller.rememberDirect(session, { question: 'Q' + index, answer: 'x'.repeat(9000) });
  assert.ok(JSON.stringify(session.directContext).length <= 100000);
  assert.equal(session.directContext.at(-1).question, 'Q29');
  assert.equal(session.directContext.length, 11);
  controller.rememberDirect(session, { question: 'Huge', answer: 'x'.repeat(200000) });
  assert.deepEqual(session.directContext.map(entry => entry.question), ['Huge']);
});

// 2026-11-12: every update mapped every bot's messages again, 19.6 ms on the user's 15 bots.
test('the window state reuses a chat’s mapped messages until it changes, and maps them again every minute', async t => {
  const { controller } = await setup(t);
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const session = controller.create(), other = controller.create();
  session.items.push({ id: 'm1', type: 'agentMessage', text: 'A' }, { id: 't1', type: 'mcpToolCall', tool: 'Bash', arguments: { command: 'ls' }, result: 'x' });
  const items = () => controller.snapshot().sessions.find(chat => chat.id === session.id).items;
  const first = items();
  assert.equal(items(), first, 'unchanged: the same list');
  assert.equal(first[1].result, undefined);
  controller.changed(other);
  assert.equal(items(), first, 'another chat’s change leaves it');
  session.items[0].text = 'A, streamed';
  assert.equal(items()[0].text, 'A, streamed', 'an edit made in place shows at once');
  controller.changed(session);
  assert.notEqual(items(), first, 'its own change maps it again');
  session.items.push({ id: 'm2', type: 'agentMessage', text: 'B' });
  assert.equal(items().length, 3, 'a new message maps it again');
  const third = items();
  controller.changed();
  assert.notEqual(items(), third, 'a change to every chat maps it again');
  const fourth = items();
  session.items[1] = { ...session.items[1], status: 'failed' };
  assert.equal(items(), fourth, 'a silent replacement waits for the cache');
  t.mock.timers.tick(60000);
  assert.equal(items()[1].status, 'failed', 'shown within a minute');
});

test('a completed Claude turn with denied tool calls warns and names them, instead of failing; the next turn clears it', async t => {
  const chat = await claudeChat(t);
  chat.reply = () => ({ ...OPUS_RESULTS.A, permission_denials: [
    { tool_name: 'Bash', tool_use_id: 't1', tool_input: { command: 'cd /c/repo; ls build/_wgpu_spec\nfind . -name x' } },
    { tool_name: 'Read', tool_use_id: 't2', tool_input: { file_path: 'C:\\repo\\build\\out.txt' } },
  ] });
  const route = await chat.turn('Find the spec');
  assert.equal(chat.session.status, 'completed');
  assert.equal(chat.session.error, null, 'a denial is not a turn failure');
  assert.equal(chat.session.warning.messageId, route.messageId, 'tied to the turn it happened in');
  assert.match(chat.session.warning.text, /these 2 tool calls; the rest of the turn finished/);
  assert.match(chat.session.warning.text, /^- Bash: cd \/c\/repo; ls build\/_wgpu_spec$/m, 'first line of the command');
  assert.match(chat.session.warning.text, /^- Read: C:\\repo\\build\\out\.txt$/m);
  assert.match(chat.session.warning.text, /deny rule in Claude's settings/);

  chat.reply = () => OPUS_RESULTS.D;
  await chat.turn('Again');
  assert.equal(chat.session.warning, null);
});

// 2026-12-22, the user: the warning showed a heredoc's harmless first line, not the `ls` of a denied folder at its end.
test('a denied Claude tool call shows the reason Claude gave for it', async t => {
  const chat = await claudeChat(t);
  const input = { command: "cd /c/repo; python - <<'E'\nprint(1)\nE\nls build" };
  const denied = said => onEvent => {
    onEvent({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input }] } });
    onEvent({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: said }] } });
    return { ...OPUS_RESULTS.A, permission_denials: [{ tool_name: 'Bash', tool_use_id: 't1', tool_input: input }] };
  };
  chat.reply = denied("ls from 'C:\\repo\\build' was blocked by a deny rule.");
  await chat.turn('Fix it');
  assert.match(chat.session.warning.text, /^- Bash: cd \/c\/repo; python - <<'E'\n {2}Reason: ls from 'C:\\repo\\build' was blocked by a deny rule\.$/m);
  assert.match(chat.session.warning.text, /workspace's \.claude\/settings\.json/);
  assert.doesNotMatch(chat.session.warning.text, /The selected access or/, 'no guess beside a known reason');
});

test('a denial that only repeats the command keeps the general explanation', async t => {
  const chat = await claudeChat(t);
  chat.reply = onEvent => {
    onEvent({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls build' } }] } });
    onEvent({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'Permission to use Bash with command ls build has been denied.' }] } });
    return { ...OPUS_RESULTS.A, permission_denials: [{ tool_name: 'Bash', tool_use_id: 't1', tool_input: { command: 'ls build' } }] };
  };
  await chat.turn('Look');
  assert.doesNotMatch(chat.session.warning.text, /Reason:/);
  assert.match(chat.session.warning.text, /The selected access or a deny rule/);
});

// 2026-11-12, the user: a turn stopped by the 5-hour limit dropped PhasmaProjects' Claude session, and every later turn
// then failed handing its whole chat (5.2 million characters) to a new one.
test('a usage limit or Stop keeps the chat’s Claude session, so the next turn resumes it; another failure starts a new one', async t => {
  const chat = await claudeChat(t);
  const attempt = text => chat.turn(text).catch(error => error);
  const handedOver = () => chat.runs.at(-1).prompt;
  chat.reply = () => OPUS_RESULTS.A;
  await chat.turn('First question');
  const seen = chat.session.claudeLastItem;
  assert.equal(chat.session.claudeSessionId, 'f44ece8e');

  chat.reply = () => { throw Object.assign(new Error('You’ve hit your limit'), { limit: { until: null, reason: 'limit' } }); };
  await attempt('Limited question');
  assert.equal(chat.session.status, 'failed');
  assert.deepEqual([chat.session.claudeSessionId, chat.session.claudeLastItem], ['f44ece8e', seen], 'a limit keeps the link');
  chat.reply = () => OPUS_RESULTS.D;
  await chat.turn('Continue');
  assert.equal(chat.runs.at(-1).resume, 'f44ece8e');
  assert.match(handedOver(), /Limited question/, 'the limited message goes again, in case the CLI never got it');
  assert.doesNotMatch(handedOver(), /First question/, 'not the chat the session already holds');

  chat.controller.claude.run = async options => { chat.runs.push(options); await chat.controller.stop(); throw new Error('Claude stopped.'); };
  await attempt('Stopped question');
  assert.equal(chat.session.status, 'interrupted');
  assert.equal(chat.session.claudeSessionId, 'f44ece8e', 'Stop keeps the link');

  // Any other failure can be the session itself: the next turn starts a new session with the whole chat.
  chat.controller.claude.run = async options => { chat.runs.push(options); throw new Error('No conversation found with session ID: f44ece8e'); };
  await attempt('Broken session');
  assert.deepEqual([chat.session.claudeSessionId, chat.session.claudeLastItem], [null, null]);

  // A session this turn started holds the chat up to its message, so a limit keeps it with that point.
  chat.controller.claude.run = async options => {
    chat.runs.push(options); options.onEvent({ type: 'system', subtype: 'init', session_id: 'n3w' });
    throw Object.assign(new Error('You’ve hit your limit'), { limit: { until: null, reason: 'limit' } });
  };
  await attempt('New session, limited');
  assert.equal(chat.runs.at(-1).resume, null);
  assert.match(handedOver(), /First question/, 'the new session got the whole chat');
  const sent = chat.session.items.findIndex(item => item.clientId === chat.session.routes.at(-1).messageId);
  assert.deepEqual([chat.session.claudeSessionId, chat.session.claudeLastItem], ['n3w', chat.session.items[sent - 1].id]);
  chat.controller.claude.run = async options => { chat.runs.push(options); options.onEvent({ type: 'system', subtype: 'init', session_id: 'n3w' }); return { result: 'Done.', session_id: 'n3w' }; };
  await chat.turn('After the limit');
  assert.equal(chat.runs.at(-1).resume, 'n3w');
  assert.match(handedOver(), /New session, limited/);
  assert.doesNotMatch(handedOver(), /First question/);
});

test('a handoff too large to send fails the turn before the CLI runs and keeps the chat’s Claude session', async t => {
  const chat = await claudeChat(t);
  chat.reply = () => OPUS_RESULTS.A;
  await chat.turn('First question');
  const link = [chat.session.claudeSessionId, chat.session.claudeLastItem];
  chat.session.items.push({ id: 'huge', type: 'agentMessage', phase: 'final_answer', text: 'x'.repeat(1000001) });
  const runs = chat.runs.length;
  const error = await chat.turn('Next').catch(failure => failure);
  assert.match(String(error?.message ?? chat.session.error), /too large to transfer/);
  assert.equal(chat.runs.length, runs, 'the CLI never ran');
  assert.deepEqual([chat.session.claudeSessionId, chat.session.claudeLastItem], link);
});

test('a completed Claude turn counts the change in Claude’s cost tracker, subagent calls and resumed sessions included', async t => {
  const chat = await claudeChat(t);
  chat.reply = () => OPUS_RESULTS.A;
  const a = await chat.turn('A');
  assert.deepEqual(a.turnUsage, { inputTokens: 338103, cachedInputTokens: 309258, outputTokens: 8689 });
  assert.equal(a.providerEstimateUsd, 0.46631159999999994);

  // The tracker carries A's totals into the resumed turn; the turn is the difference.
  chat.reply = () => OPUS_RESULTS.D;
  const d = await chat.turn('Reply with only: OK');
  assert.equal(chat.runs.at(-1).resume, 'f44ece8e');
  assert.deepEqual(d.turnUsage, { inputTokens: 50574, cachedInputTokens: 16564, outputTokens: 4 });
  assert.deepEqual(d.budgetFinalUsage, d.turnUsage);
  assert.ok(Math.abs(d.providerEstimateUsd - 0.2754648) < 1e-9, String(d.providerEstimateUsd));
  assert.deepEqual(chat.session.usage.total, { inputTokens: 388677, cachedInputTokens: 325822, outputTokens: 8693 });

  // B: the stream holds partial output and misses the subagent's last call; the tracker has the whole turn.
  const subagent = await claudeChat(t);
  subagent.reply = onEvent => {
    onEvent({ type: 'assistant', message: { id: 'm1', usage: { input_tokens: 4, cache_read_input_tokens: 46159, cache_creation_input_tokens: 9285, output_tokens: 3 }, content: [] } });
    onEvent({ type: 'assistant', parent_tool_use_id: 'toolu_agent', message: { id: 's1', usage: { input_tokens: 6, cache_read_input_tokens: 43402, cache_creation_input_tokens: 0, output_tokens: 22 }, content: [] } });
    assert.deepEqual(subagent.session.usage.total, { inputTokens: 98856, cachedInputTokens: 89561, outputTokens: 25 });
    return OPUS_RESULTS.B;
  };
  const b = await subagent.turn('B');
  const whole = { inputTokens: 123272, cachedInputTokens: 89563, outputTokens: 1666 };
  assert.deepEqual(b.turnUsage, whole);
  assert.deepEqual(b.budgetFinalUsage, whole);
  assert.deepEqual(subagent.session.usage.total, whole);
  assert.equal(b.providerEstimateUsd, 0.24762260000000003);
});

test('a resumed Claude session without saved totals keeps the streamed count once, then counts exactly, compaction included', async t => {
  const chat = await claudeChat(t);
  chat.session.claudeSessionId = 'f44ece8e'; // a chat from before Harness kept Claude's running totals
  chat.reply = onEvent => {
    onEvent({ type: 'assistant', message: { id: 'm1', usage: OPUS_RESULTS.D.usage, content: [] } });
    return OPUS_RESULTS.D;
  };
  const d = await chat.turn('Reply with only: OK');
  assert.equal(chat.runs.at(-1).resume, 'f44ece8e');
  assert.deepEqual(d.turnUsage, { inputTokens: 50574, cachedInputTokens: 16564, outputTokens: 4 });
  assert.equal(d.providerEstimateUsd, 0.7417763999999999, 'Claude’s running total, as before');
  assert.deepEqual(chat.session.claudeUsageBase,
    { sessionId: 'f44ece8e', inputTokens: 388677, cachedInputTokens: 325822, outputTokens: 8693, costUsd: 0.7417763999999999 });

  // Compaction moves the totals on and counts in the chat, so the next turn is only its own calls.
  const tracked = (input, read, write, output, cost) => ({ session_id: 'f44ece8e', usage: { input_tokens: 0, output_tokens: 0 }, total_cost_usd: cost,
    modelUsage: { 'claude-opus-5-5': { inputTokens: input, cacheReadInputTokens: read, cacheCreationInputTokens: write, outputTokens: output } } });
  chat.reply = () => tracked(30, 335822, 62833, 9693, 0.80);
  await chat.controller.compact(chat.session.id);
  assert.equal(chat.runs.at(-1).prompt, '/compact');
  assert.deepEqual(chat.session.usage.total, { inputTokens: 50574 + 10008, cachedInputTokens: 16564 + 10000, outputTokens: 4 + 1000 });

  chat.reply = () => tracked(31, 336822, 62933, 9700, 0.81);
  const next = await chat.turn('Next');
  assert.deepEqual(next.turnUsage, { inputTokens: 1101, cachedInputTokens: 1000, outputTokens: 7 });
  assert.ok(Math.abs(next.providerEstimateUsd - 0.01) < 1e-9, String(next.providerEstimateUsd));
});

test('Codex usage windows are tracked and a full window marks the limit until its reset', async t => {
  const { controller } = await setup(t);
  const resetsAt = Math.floor(Date.now() / 1000) + 600;
  controller.notification({ method: 'account/rateLimits/updated', params: { rateLimits: { primary: { usedPercent: 42, windowDurationMins: 300, resetsAt }, secondary: null } } });
  assert.equal(controller.limits.usage.codex.primary.usedPercent, 42);
  assert.equal(controller.limits.limited('codex'), null);
  controller.notification({ method: 'account/rateLimits/updated', params: { rateLimits: { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt } } } });
  assert.equal(controller.limits.limited('codex').until, resetsAt * 1000);
  assert.equal(controller.limits.usage.codex.primary.usedPercent, 100);
});

test('Codex usage: stale windows, other limit buckets and credits never mark a limit', async t => {
  const { controller } = await setup(t);
  const past = Math.floor(Date.now() / 1000) - 60, future = Math.floor(Date.now() / 1000) + 600;
  controller.codexUsage({ limitId: 'codex', primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: past }, secondary: null });
  assert.equal(controller.limits.current('codex'), null, 'a full window whose reset has passed is stale');
  controller.notification({ method: 'account/rateLimits/updated', params: { rateLimits: { limitId: 'codex', primary: null, secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: future } } } });
  assert.equal(controller.limits.current('codex'), null, 'merging a sparse update does not revive the stale window as a limit');
  controller.notification({ method: 'account/rateLimits/updated', params: { rateLimits: { limitId: 'gpt-6-astra', primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: future } } } });
  assert.equal(controller.limits.current('codex'), null, 'another bucket is not the Codex plan window');
  assert.equal(controller.limits.usage.codex.secondary.usedPercent, 10);
  controller.codexUsage({ limitId: 'codex', primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: future }, credits: { hasCredits: true, unlimited: false, balance: '5' } });
  assert.equal(controller.limits.current('codex'), null, 'credits cover a full window');
});

test('API providers: add, enable a discovered model, and remove the provider with its models and key', async t => {
  const { controller } = await setup(t);
  const removedKeys = [];
  controller.providers = { configured: () => false, key: id => ({ remove: () => removedKeys.push(id) }) };
  controller.providerSettings({ action: 'provider', provider: { id: 'lm-studio', name: 'LM Studio', baseUrl: 'http://localhost:1234/v1', enabled: true } });
  controller.providerSettings({ action: 'enableDiscovered', provider: 'lm-studio', model: 'qwen3-coder-30b-a3b', label: 'qwen3-coder-30b-a3b' });
  const worker = controller.catalog().find(p => p.provider === 'lm-studio');
  assert.equal(worker.id, 'lm-studio:qwen3-coder-30b-a3b:default');
  assert.equal(controller.available(worker), true, 'runs through the connected Codex app-server');
  assert.throws(() => controller.providerSettings({ action: 'provider', provider: { id: 'codex', name: 'x', baseUrl: 'https://x.test' } }), /provider ID/);
  assert.throws(() => controller.providerSettings({ action: 'provider', provider: { id: 'remote', name: 'x', baseUrl: 'http://example.com' } }), /HTTPS/);
  controller.data.settings.mode = worker.id;
  controller.data.settings.routerPreset = worker.id;
  controller.providerSettings({ action: 'removeProvider', id: 'lm-studio' });
  assert.equal(controller.data.settings.mode, 'auto', 'a manual choice of a removed model goes back to Auto');
  assert.ok(controller.routerChoices().some(p => p.id === controller.data.settings.routerPreset && controller.available(p)), 'routing gets an available router');
  // Other providers' saved choices stay, even while their models are not listed (for example Claude signed out).
  controller.providerSettings({ action: 'provider', provider: { id: 'lm-studio', name: 'LM Studio', baseUrl: 'http://localhost:1234/v1', enabled: true } });
  controller.data.settings.mode = 'claude-cli:claude-opus-5-5:high';
  controller.data.settings.routerPreset = 'claude-cli:claude-haiku-5';
  controller.providerSettings({ action: 'removeProvider', id: 'lm-studio' });
  assert.equal(controller.data.settings.mode, 'claude-cli:claude-opus-5-5:high');
  assert.equal(controller.data.settings.routerPreset, 'claude-cli:claude-haiku-5');
  // An Auto effort mode on the removed provider is cleared too.
  controller.providerSettings({ action: 'provider', provider: { id: 'lm-studio', name: 'LM Studio', baseUrl: 'http://localhost:1234/v1', enabled: true } });
  controller.data.settings.mode = 'autoeffort:lm-studio:qwen3-coder-30b-a3b';
  controller.providerSettings({ action: 'removeProvider', id: 'lm-studio' });
  assert.equal(controller.data.settings.mode, 'auto', 'Hub picks a model on its next message and moves to Auto effort on it');
  assert.deepEqual(controller.data.settings.providers, []);
  assert.equal(controller.catalog().some(p => p.provider === 'lm-studio'), false);
  assert.deepEqual(removedKeys, ['lm-studio', 'lm-studio', 'lm-studio']);
  assert.throws(() => controller.providerSettings({ action: 'removeProvider', id: 'lm-studio' }), /Unknown provider/);
});

test('API providers run in Harness\'s own loop without Codex, continue the chat, and Stop ends the request', async t => {
  const { controller, fake } = await setup(t);
  const stream = chunks => new Response(new ReadableStream({ start(output) {
    for (const chunk of chunks) output.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`));
    output.enqueue(new TextEncoder().encode('data: [DONE]\n\n')); output.close();
  } }), { status: 200 });
  const bodies = [];
  let started;
  controller.providers = {
    configured: () => false,
    local: { inspect: async () => ({ supported: false }) },
    modelRequest: async (_choice, body, _local, signal) => {
      bodies.push(structuredClone(body));
      if (body.messages.at(-1).content.endsWith('stop this')) {
        started();
        await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
      }
      return stream([{ choices: [{ delta: { content: 'Hello ' } }] }, { choices: [{ delta: { content: 'from the API.' } }] },
        { choices: [], usage: { prompt_tokens: 12, completion_tokens: 4 } }]);
    },
  };
  controller.providerSettings({ action: 'provider', provider: { id: 'local', name: 'Local', baseUrl: 'http://localhost:1234/v1' } });
  controller.providerSettings({ action: 'enableDiscovered', provider: 'local', model: 'gemma' });
  const mode = 'local:gemma:default', session = controller.create();

  await controller.send({ id: session.id, text: 'hello', mode, task: 'off' });
  await until(() => !controller.busy);
  assert.equal(session.items.filter(item => item.type === 'agentMessage').at(-1).text, 'Hello from the API.');
  assert.equal(fake.calls.some(call => ['thread/start', 'thread/resume', 'turn/start'].includes(call.method)), false, 'Codex is never used');
  assert.equal(session.usage.total.inputTokens, 12);

  await controller.send({ id: session.id, text: 'and again', mode, task: 'off' });
  await until(() => !controller.busy);
  assert.deepEqual(bodies.at(-1).messages.filter(message => message.role !== 'system').map(message => message.role), ['user', 'assistant', 'user'], 'the saved chat continues');

  const oversized = { id: 'oversized-history', type: 'agentMessage', text: 'x'.repeat(1000001) };
  session.items.unshift(oversized);
  const continued = session.localSessionId;
  await controller.send({ id: session.id, text: 'Continue the long conversation', mode, task: 'off' });
  await until(() => !controller.busy);
  assert.equal(session.status, 'completed');
  assert.equal(session.localSessionId, continued, 'valid API history needs no transfer regardless of Harness history size');
  assert.ok(JSON.stringify(bodies.at(-1)).length < 1000000, 'ordinary continuation does not serialize the recovery history');
  session.items = session.items.filter(item => item !== oversized);

  const lost = session.localSessionId;
  fs.unlinkSync(path.join(controller.apiAgent.directory, lost + '.json'));
  await controller.send({ id: session.id, text: 'recover this conversation', mode, task: 'off' });
  await until(() => !controller.busy);
  assert.equal(session.status, 'completed');
  assert.notEqual(session.localSessionId, lost);
  assert.equal(bodies.length, 4, 'missing local history recovers with one provider call');
  const recovered = bodies.at(-1).messages.at(-1).content;
  assert.match(recovered, /hello/); assert.match(recovered, /and again/);
  assert.match(recovered, /recover this conversation/);
  assert.equal(recovered.split('recover this conversation').length - 1, 1, 'recovery includes the current request once');

  const waiting = new Promise(resolve => { started = resolve; });
  const pending = controller.send({ id: session.id, text: 'stop this', mode, task: 'off' });
  await waiting; await controller.stop();
  await pending.catch(() => {});
  await until(() => !controller.busy);
  assert.equal(session.status, 'interrupted');
});

test('archived Main chats keep their native continuation protected from Claude cleanup and retain it when reopened', async t => {
  const { controller } = await setup(t);
  const session = controller.create(), root = session.workspace, id = require('node:crypto').randomUUID();
  session.coordinatorConversation = { sessionId: id };
  controller.archive(session.id);
  const home = path.join(root, 'claude-store'), bucket = path.join(home, 'projects', fs.realpathSync(root).replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(bucket, { recursive: true });
  const file = path.join(bucket, id + '.jsonl');
  fs.writeFileSync(file, JSON.stringify({ sessionId: id, cwd: root }) + '\n');
  const old = new Date(Date.now() - 40 * 86400000); fs.utimesSync(file, old, old);
  const saved = controller.smartRouter.savedConversations();
  assert.ok(saved.some(chat => chat.sessionId === id));
  require('../src/providers/conversation-retention.cjs').pruneClaude(root, new Set(saved.map(chat => chat.sessionId)), home);
  assert.ok(fs.existsSync(file), 'archiving retains the native transcript even past the retention period');
  session.archived = false;
  assert.equal(controller.smartRouter.savedConversations()[0].sessionId, id);
  assert.equal(readSessionData(controller.filename).sessions.find(chat => chat.id === session.id).coordinatorConversation.sessionId, id);
});

test('diagnostics list versions, provider state and limits without emails, keys or chat content', async t => {
  const { buildDiagnostics } = require('../src/diagnostics.cjs');
  const { controller } = await setup(t);
  controller.claude.status = { installed: true, loggedIn: true, email: 'someone@example.com' };
  controller.data.settings.providers = [{ id: 'lm', name: 'LM', baseUrl: 'http://localhost:1234/v1', enabled: true }];
  const session = controller.create();
  session.title = 'Secret project plan';
  controller.limits.mark('cursor-cli', { until: null });
  const text = buildDiagnostics({ controller, app: { version: '0.1.0', electron: '44.4.3', packaged: false }, cli: { codex: '0.156.1', claude: '2.1.281' },
    logLines: ['2026 INFO Started', 'token=sk-abcdefghijklmnopqrstu'] });
  assert.match(text, /Phasma Harness 0\.1\.0 · Electron 44\.4\.3/);
  assert.match(text, /Codex CLI 0\.156\.1 · running: yes/);
  assert.match(text, /Claude Code 2\.1\.281 · signed in: yes/);
  assert.match(text, /API provider lm · localhost:1234/);
  assert.match(text, /Usage limits: cursor-cli until .*\(estimated\)/);
  assert.doesNotMatch(text, /someone@example\.com|Secret project|sk-abcdefghijklmnopqrstu/);
});

test('the effort cap narrows what Auto routing is offered and is recorded with the route; manual picks are not capped', async t => {
  const { controller, fake, smartRouter } = await setup(t);
  assert.equal(controller.data.settings.effortCap, 'high', 'default');
  assert.throws(() => controller.settings({ effortCap: 'ultra' }), /Unknown effort cap/);
  controller.settings({ effortCap: 'medium' });
  const session = controller.create();
  let offered = null;
  smartRouter.choose = async (_text, context) => { offered = context.routingCatalog; return { ...controller.resolveWorker('terra-light'), assessment: { taskKind: 'general' } }; };
  await controller.send({ id: session.id, text: 'hello', mode: 'auto', task: 'off' });
  const codex = offered.filter(p => p.provider === 'codex');
  assert.ok(codex.length);
  assert.deepEqual([...new Set(codex.map(p => p.effort))].sort(), ['low', 'medium']);
  assert.equal(session.routes.at(-1).effortCap, 'medium');
  complete(controller, session, session.turnId);
  await flush();
  const high = controller.catalog().find(p => p.provider === 'codex' && p.effort === 'xhigh' && controller.available(p));
  await controller.send({ id: session.id, text: 'manual', mode: high.id, task: 'off' });
  assert.equal(session.routes.at(-1).effort, 'xhigh', 'a manual pick is not capped');
  assert.equal(session.routes.at(-1).effortCap, undefined);
});


test('Send now restarts non-steering providers only after the previous turn stops', async t => {
  const { controller } = await setup(t);
  for (const provider of ['cursor-cli', 'native:muse', 'native:deepseek', 'native:antigravity', 'test-api']) {
    const session = controller.create();
    session.activeProvider = provider;
    controller.busy = session.id;
    controller.activeTurns.set(session.id, 'old-turn');
    const message = { id: 'correction', text: 'Use the new requirement', images: [], mode: 'manual', task: 'off' };
    session.queue = [message];
    const events = [];
    controller.stop = async () => {
      controller.stopGeneration = (controller.stopGeneration || 0) + 1;
      events.push('stop');
      setTimeout(() => { events.push('stopped'); controller.busy = null; }, 10);
    };
    controller.send = async value => { events.push('send'); assert.equal(value.text, message.text); };
    await controller.queuedMessage(session.id, message.id, 'steer');
    assert.deepEqual(events, ['stop', 'stopped', 'send']);
    assert.equal(session.queue.length, 0);
  }
});

test('live delivery keeps a queued correction until acknowledgement and preserves uncertain delivery', async t => {
  const { controller } = await setup(t);
  const session = controller.create();
  session.activeProvider = 'claude-cli';
  controller.busy = session.id;
  controller.activeTurns.set(session.id, 'live-turn');
  const message = { id: 'live-note', text: 'new requirement', images: [] };
  session.queue = [message];
  let acknowledge;
  controller.liveInput = () => new Promise(resolve => { acknowledge = resolve; });
  const delivery = controller.queuedMessage(session.id, message.id, 'live');
  assert.equal(session.queue.length, 1);
  assert.equal(session.queueSending, true);
  assert.equal(message.sending, true, 'the queue list hides it while it is on its way');
  acknowledge();
  await delivery;
  assert.equal(session.queue.length, 0);
  assert.equal(session.items.filter(item => item.clientId === message.id).length, 1);
  session.queue = [{ ...message, id: 'uncertain-note' }];
  controller.liveInput = async () => { throw new Error('Claude input disconnected before delivery was confirmed.'); };
  await assert.rejects(controller.queuedMessage(session.id, 'uncertain-note', 'live'), /disconnected/);
  assert.deepEqual([session.queue[0].uncertain, session.queue[0].sending], [true, undefined], 'a failed send shows in the queue again');
});

test('a message the app closed on while sending shows in the queue again after a restart, as unconfirmed', async t => {
  const { controller } = await setup(t);
  const session = controller.create();
  session.queue = [{ id: 'mid-send', text: 'new requirement', images: [], sending: true }];
  session.queueSending = true;
  controller.save();
  const restarted = reopen(controller);
  const [message] = restarted.session(session.id).queue;
  assert.deepEqual([message.sending, message.uncertain], [undefined, true]);
});

test('Send now steers where the provider can, automatic delivery uses its own queue, and steer-only providers are never fed the queue', async t => {
  const { controller } = await setup(t);
  const { capabilities } = require('../src/providers/capabilities.cjs');
  for (const [provider, action, steer] of [['test-api', 'steer', true], ['claude-cli', 'steer', true], ['claude-cli', 'live', false]]) {
    const session = controller.create();
    session.activeProvider = provider;
    controller.busy = session.id;
    controller.activeTurns.set(session.id, 'live-turn');
    session.queue = [{ id: 'now-' + provider, text: 'Use the new requirement', images: [] }];
    const calls = [];
    controller.liveInput = async (message, options) => { calls.push(options.steer); };
    controller.liveInputCaps = capabilities(provider);
    await controller.queuedMessage(session.id, 'now-' + provider, action);
    assert.deepEqual(calls, [steer], `${provider} ${action}`);
    assert.equal(session.queue.length, 0);
  }

  // A provider that can only interrupt (cancel and prompt again) must not consume ordinary queued messages.
  const session = controller.create();
  controller.busy = session.id;
  session.queue = [{ id: 'later', text: 'Next thing', images: [] }];
  let fed = false;
  controller.liveInput = async () => { fed = true; };
  controller.liveInputCaps = { liveSteer: true };
  controller.flushLiveQueue(session);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fed, false);
  assert.equal(session.queue.length, 1);
});

test('a tracked worker run saves its setup fingerprint on its route and on its task attempt', async t => {
  const { controller, fake } = await setup(t);
  const session = controller.create();
  controller.permissions(session.id, 'danger-full-access');
  controller.checks(session.workspace, [{ name: 'one', argv: ['one'], cwd: session.workspace, timeoutMs: 5000, readOnlySafe: true }]);
  fake.onExec = () => ({ exitCode: 0, stdout: 'ok', stderr: '' });
  await controller.send({ id: session.id, text: 'implement', mode: 'terra-light', task: 'on' });
  complete(controller, session, fake.turnIds.at(-1));
  await controller.gateDone;
  const attempt = session.tasks[0].attempts[0];
  assert.deepEqual(attempt.setup, session.routes.at(-1).setup);
  assert.match(attempt.setup.hash, /^[0-9a-f]{16}$/);
  assert.deepEqual([attempt.setup.v, attempt.setup.provider, attempt.setup.model, attempt.setup.effort, attempt.setup.access],
    [1, 'codex', 'gpt-5.6-terra', 'low', session.access]);
  assert.ok(attempt.setup.checks, 'the frozen checks are part of the setup');
  assert.ok(attempt.setup.instructions.harness.hash);
  assert.equal(attempt.setup.instructions.bot, null, 'the main agent has no bot instructions');
  assert.ok(Object.values(attempt.setup.skills).every(Boolean), 'every bundled skill is hashed');
});

test('Send now on a Claude turn that is finishing keeps the message queued instead of stopping the turn', async t => {
  const { controller } = await setup(t);
  const session = controller.create();
  session.activeProvider = 'claude-cli';
  session.claudeSessionId = 'kept-claude-session';
  controller.busy = session.id;
  controller.activeTurns.set(session.id, 'finishing-turn');
  session.queue = [{ id: 'late', text: 'One more thing', images: [] }];
  // The final result arrived: Claude no longer accepts live input while its process closes.
  controller.liveInput = null;
  controller.stop = async () => { assert.fail('must not stop a finishing turn'); };
  await controller.queuedMessage(session.id, 'late', 'steer');
  assert.deepEqual(session.queue.map(message => message.id), ['late'], 'it sends next, once the turn ends');
  assert.equal(session.queue[0].error, undefined);
  assert.equal(session.claudeSessionId, 'kept-claude-session');
});

test('Send now preserves the queued message if another Stop cancels restart', async t => {
  const { controller } = await setup(t);
  const session = controller.create();
  session.activeProvider = 'cursor-cli'; controller.busy = session.id;
  controller.activeTurns.set(session.id, 'old-turn');
  session.queue = [{ id: 'note', text: 'change', images: [] }];
  controller.stop = async () => { controller.stopGeneration = 2; controller.busy = null; };
  controller.send = async () => { assert.fail('must not restart'); };
  await assert.rejects(controller.queuedMessage(session.id, 'note', 'steer'), /cancelled by Stop/);
  assert.equal(session.queue.length, 1);
});


// 2026-11-13, the user: the queue is only what is not sent yet. During work only what the Secondary model read and passed
// on goes to Claude by itself; without it a message stays queued, with X, until the turn ends or Send now.
test('during work only messages the Secondary model passed on go to Claude, in order; others stay queued', async t => {
  const { controller } = await setup(t);
  const session = controller.create();
  controller.busy = session.id;
  session.activeProvider = 'claude-cli';
  controller.activeTurns.set(session.id, 'live-turn');
  controller.liveInputMode = controller.data.settings.mode;
  // sendCLI sets both together from the running provider's capabilities.
  controller.liveInputCaps = require('../src/providers/capabilities.cjs').capabilities('claude-cli');
  const delivered = [];
  const acknowledgements = [];
  controller.liveInput = message => new Promise(resolve => {
    assert.match(message.text, /^\[Harness time: [^\]]*\]\n\n/, 'a message sent mid-turn carries the time too');
    delivered.push(message.text.replace(/^\[Harness time: [^\]]*\]\n\n/, '')); acknowledgements.push(resolve);
  });
  await controller.send({ id: session.id, text: 'first correction' });
  await controller.send({ id: session.id, text: 'second correction' });
  assert.deepEqual([delivered, session.queue.length], [[], 2], 'not read by a Secondary model: they stay queued');
  await controller.queuedMessage(session.id, session.queue[1].id, 'remove');
  assert.deepEqual(session.queue.map(message => message.text), ['first correction'], 'X removes a queued message');
  await controller.send({ id: session.id, text: 'second correction' });
  for (const message of session.queue) message.triaged = true;
  controller.flushLiveQueue(session);
  assert.deepEqual(delivered, ['first correction']);
  acknowledgements.shift()();
  await new Promise(setImmediate);
  assert.deepEqual(delivered, ['first correction', 'second correction']);
  acknowledgements.shift()();
  await new Promise(setImmediate);
  assert.equal(session.queue.length, 0);
  await controller.send({ id: session.id, text: 'different model', mode: 'different' });
  session.queue[0].triaged = true;
  controller.flushLiveQueue(session);
  assert.equal(delivered.length, 2);
  assert.equal(session.queue.length, 1);
});

// 2026-11-13, the user: a passed-on message waited behind a held "Step 3 of 3" at the head of the queue.
test('a step the Secondary model holds for later does not block a message it passed on', async t => {
  const { controller } = await setup(t);
  const session = controller.create();
  controller.busy = session.id;
  session.activeProvider = 'claude-cli';
  controller.activeTurns.set(session.id, 'live-turn');
  controller.liveInputMode = controller.data.settings.mode;
  controller.liveInputCaps = require('../src/providers/capabilities.cjs').capabilities('claude-cli');
  const delivered = [];
  controller.liveInput = message => { delivered.push(message.text); return Promise.resolve(); };
  session.queue = [{ id: 'step3', text: 'Step 3 of 3: later', images: [], step: true, triaged: true, secondary: true, mode: controller.liveInputMode }];
  await controller.send({ id: session.id, text: 'a passed-on note' });
  session.queue.find(message => message.text === 'a passed-on note').triaged = true;
  controller.flushLiveQueue(session);
  await new Promise(setImmediate);
  assert.equal(delivered.length, 1);
  assert.match(delivered[0], /^\[Harness time: [^\]]*\]\n\n\[Harness: these steps [^\]]*Step 3 of 3: later[^\]]*\]\n\na passed-on note$/, 'with the note that the step is not for now');
  assert.deepEqual(session.queue.map(message => message.id), ['step3'], 'the step still waits for its own turn');
});

// 2026-10-29: "status?" reached Claude while it ran a 10-minute foreground wait and the queue hid it. 2026-11-13, the user:
// once Claude holds a message it is sent, so it leaves the queue for the chat at once.
test('a message handed to Claude moves to the chat at once and frees the queue; one never confirmed says so, with Send again', async t => {
  const { controller } = await setup(t);
  const session = controller.create();
  controller.busy = session.id;
  session.activeProvider = 'claude-cli';
  controller.activeTurns.set(session.id, 'live-turn');
  controller.liveInputMode = controller.data.settings.mode;
  controller.liveInputCaps = require('../src/providers/capabilities.cjs').capabilities('claude-cli');
  const pending = [];
  controller.liveInput = (message, options) => {
    options.written();
    return new Promise((resolve, reject) => pending.push({ resolve, reject }));
  };
  const handOver = async text => {
    await controller.send({ id: session.id, text });
    const [message] = session.queue;
    message.triaged = true;
    controller.flushLiveQueue(session);
    await new Promise(setImmediate);
    return { message, item: () => session.items.find(item => item.clientId === message.id) };
  };
  const first = await handOver('status?');
  assert.deepEqual([session.queue.length, session.queueSending, first.item()?.pendingDelivery], [0, false, true], 'in the chat, the queue free');

  controller.save();
  const reopened = reopen(controller).session(session.id).items.find(item => item.clientId === first.message.id);
  assert.deepEqual([reopened.queueState, reopened.pendingDelivery], ['interrupted', undefined]);
  assert.match(reopened.queueLabel, /^Not delivered: the app closed before it was confirmed/);
  assert.equal(reopened.resend.text, 'status?', 'Send again is offered, nothing resends by itself');

  pending.shift().resolve();
  await new Promise(setImmediate);
  assert.deepEqual([first.item().pendingDelivery, first.item().queueState], [undefined, undefined], 'confirmed');
  assert.equal(session.items.filter(item => item.clientId === first.message.id).length, 1);

  const second = await handOver('and the logs?');
  pending.shift().reject(new Error('Claude closed before taking it'));
  await new Promise(setImmediate);
  assert.equal(second.item().queueState, 'interrupted');
  assert.match(second.item().queueLabel, /Not delivered: Claude closed before taking it/);
});


test('Send now cannot resume through an unconfirmed cleanup block', async t => {
  const { controller } = await setup(t);
  const session = controller.create();
  session.activeProvider = 'cursor-cli'; controller.busy = session.id;
  controller.activeTurns.set(session.id, 'old-turn');
  session.queue = [{ id: 'note', text: 'change', images: [] }];
  controller.stop = async () => {
    controller.stopGeneration = 1; controller.busy = null;
    controller.blockedReason = () => 'Worker cleanup is unconfirmed.';
  };
  controller.send = async () => { assert.fail('must not overlap old execution'); };
  await assert.rejects(controller.queuedMessage(session.id, 'note', 'steer'), /cleanup is unconfirmed/);
  assert.equal(session.queue.length, 1);
  assert.equal(session.queueSending, false);
});

test('cold start: 30 idle minutes and 60% of the context window by default, and a large context never starts fresh without idling', async t => {
  const { controller, fake, smartRouter } = await setup(t);
  let summaries = 0;
  smartRouter.complete = async () => { summaries++; return { decision: { summary: 'S' }, usage: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 } }; };
  const session = controller.create();
  for (let i = 0; i < 6; i++) {
    await controller.send({ id: session.id, text: `Question ${i}`, mode: 'terra-light', task: 'off' });
    session.items.push({ id: `answer-${i}`, type: 'agentMessage', phase: 'final_answer', text: `Answer ${i}` });
    complete(controller, session, fake.turnIds.at(-1));
  }
  const worker = controller.resolveWorker('terra-light');
  const cold = async (tokens, idleMinutes, window = 1000000) => {
    session.usage = { last: { inputTokens: tokens, cachedInputTokens: 0, outputTokens: 1 }, modelContextWindow: window };
    session.codexTurnEndedAt = Date.now() - idleMinutes * 60000;
    session.coldSummary = ''; session.coldSummaryThrough = null; session.threadId = 'thread-test';
    return controller.coldStart(session, worker, 'codex', 'next', new AbortController()).catch(() => null);
  };
  await cold(700000, 25); assert.equal(summaries, 0, 'under 30 idle minutes: it resumes');
  await cold(500000, 35); assert.equal(summaries, 0, 'idle but under 60% of a 1,000,000 window: it resumes');
  await cold(700000, 35); assert.equal(summaries, 1, 'idle 30 minutes and over 60% of the window');
  await cold(130000, 35, null); assert.equal(summaries, 2, 'no reported window: 200,000 is assumed');
  assert.match(session.pendingColdStep?.lines[0] || session.items.findLast(item => item.coldStart)?.lines[0] || '', /60% of its 200,000-token window, assumed/);
  await cold(900000, 1); assert.equal(summaries, 2, 'a huge context without idling resumes; the CLI compacts it');
  controller.data.settings.coldStartMinutes = 0;
  await cold(900000, 90); assert.equal(summaries, 2, '0 still turns cold starts off');
});

test('an idle, large Codex chat moves to a new thread with a summary and keeps its earlier chat visible', async t => {
  const { controller, fake, smartRouter } = await setup(t);
  const summaries = [];
  smartRouter.complete = async request => { summaries.push(JSON.parse(request.prompt)); return { decision: { summary: 'CODEX-SUMMARY' }, usage: { inputTokens: 200, cachedInputTokens: 0, outputTokens: 20 } }; };
  const logs = []; controller.log = { info: (message, data) => logs.push({ message, data }), warn() {}, error() {} };
  Object.assign(controller.data.settings, { coldStartMinutes: 60, coldStartPercent: 50 });
  const session = controller.create();
  for (let i = 0; i < 6; i++) {
    await controller.send({ id: session.id, text: `Question ${i}`, mode: 'terra-light', task: 'off' });
    session.items.push({ id: `answer-${i}`, type: 'agentMessage', phase: 'final_answer', text: `Answer ${i}` });
    complete(controller, session, fake.turnIds.at(-1));
  }
  assert.equal(fake.calls.filter(call => call.method === 'thread/start').length, 1);
  const call = fake.call.bind(fake);
  fake.call = async (method, params, timeout) => method === 'thread/start' ? (fake.calls.push({ method, params }), { thread: { id: 'thread-2' } })
    : method === 'thread/items/list' && params.threadId === 'thread-2' ? { data: [{ turnId: 'x', item: { id: 'new-item', type: 'agentMessage', text: 'New thread answer' } }], nextCursor: null }
    : call(method, params, timeout);
  session.usage = { last: { inputTokens: 150000, cachedInputTokens: 0, outputTokens: 10 }, total: { inputTokens: 1, cachedInputTokens: 0, outputTokens: 1 } };

  session.codexTurnEndedAt = Date.now() - 30 * 60000;
  await controller.send({ id: session.id, text: 'Warm', mode: 'terra-light', task: 'off' });
  complete(controller, session, fake.turnIds.at(-1));
  assert.equal(summaries.length, 0, 'within the idle time the thread resumes');
  assert.equal(fake.calls.findLast(entry => entry.method === 'turn/start').params.threadId, 'thread-test');

  session.usage.last.inputTokens = 150000; session.codexTurnEndedAt = Date.now() - 61 * 60000;
  await controller.send({ id: session.id, text: 'After a long break', mode: 'terra-light', task: 'off' });
  assert.equal(summaries.length, 1);
  const sent = fake.calls.findLast(entry => entry.method === 'turn/start').params;
  assert.equal(sent.threadId, 'thread-2', 'a new thread');
  assert.match(sent.input[0].text, /CODEX-SUMMARY/);
  assert.match(sent.input[0].text, /Answer 5/);
  assert.doesNotMatch(sent.input[0].text, /Question 0/);
  assert.match(sent.input[0].text, /After a long break/);
  const step = session.items.find(item => item.coldStart);
  assert.match(step.title, /^Cold start · .* · completed$/);
  assert.equal(session.items[session.items.indexOf(step) - 1].clientId, sent.clientUserMessageId);

  controller.notification({ method: 'thread/tokenUsage/updated', params: { threadId: 'thread-2', turnId: fake.turnIds.at(-1), tokenUsage: {
    total: { inputTokens: 9000, cachedInputTokens: 0, outputTokens: 50 }, last: { inputTokens: 9000, cachedInputTokens: 0, outputTokens: 50 } } } });
  complete(controller, session, fake.turnIds.at(-1));
  const logged = logs.find(entry => entry.message === 'Cold start')?.data;
  assert.deepEqual([logged.avoidedInputTokens, logged.avoidedEstimated, logged.freshInputTokens, logged.summaryInputTokens], [150000, false, 9000, 200]);
  assert.match(step.lines.at(-1), /read 9,000 tokens; resuming would have re-read about 150,000/);

  controller.loaded.delete(session.id); await controller.resume(session);
  for (const text of ['Question 0', 'Answer 5', 'New thread answer'])
    assert.ok(session.items.some(item => (item.text || item.content?.[0]?.text) === text), `${text} stays visible after reopening`);
});

test('reply suggestions and cold-start summaries use only the Secondary model the user picked, never another provider in its place', async t => {
  const { controller, smartRouter } = await setup(t);
  const picked = controller.secondaryPick();
  assert.ok(picked, 'the fixture picked a Secondary model');
  const used = [];
  smartRouter.complete = async (_request, choice) => { used.push(choice.id); return { decision: { suggestion: 'Next step' } }; };
  const session = controller.create();
  session.routes = [{ id: 'terra-light', provider: 'codex', model: 'gpt-5.6-terra', effort: 'low' }];
  session.items.push({ id: 'answer', type: 'agentMessage', phase: 'final_answer', text: 'Done.' });
  await controller.replySuggestion(session.id, { force: true });
  assert.deepEqual(used, [picked.id], 'the Secondary model suggests');
  // At its usage limit routing may move to another provider's router, but the chat stays with the chat's own model.
  controller.limits.limited = (_provider, model) => model === picked.model;
  controller.suggestions.clear();
  await controller.replySuggestion(session.id, { force: true });
  assert.equal(controller.resolveWorker(used[1])?.model, 'gpt-5.6-terra', 'the chat’s own model, not another provider');
  // A cold start at that limit writes no summary; once the limit clears, the Secondary model writes it.
  Object.assign(controller.data.settings, { coldStartMinutes: 1, coldStartPercent: 0 });
  const idle = controller.create();
  Object.assign(idle, { threadId: 'thread-idle', codexTurnEndedAt: Date.now() - 600000, usage: { last: { inputTokens: 5000 } } });
  for (let i = 0; i < 12; i++) idle.items.push({ id: `m${i}`, type: i % 2 ? 'agentMessage' : 'userMessage', phase: 'final_answer', text: `Message ${i}`, content: [{ type: 'text', text: `Message ${i}` }] });
  const worker = controller.resolveWorker('terra-light');
  const calls = used.length;
  assert.equal(await controller.coldStart(idle, worker, 'codex', 'next', new AbortController()), null);
  assert.equal(used.length, calls, 'nobody else was asked to summarize');
  controller.limits.limited = () => false;
  await controller.coldStart(idle, worker, 'codex', 'next', new AbortController()).catch(() => null);
  assert.equal(used.at(-1), picked.id, 'the Secondary model summarizes');
});

test('the Dream model saves as Hub’s model or an available worker, and an Escalation model picked before keeps dreaming', async t => {
  const { controller } = await setup(t);
  controller.settings({ dreamModel: 'codex:gpt-5.6-sol:high' });
  assert.equal(controller.data.settings.dreamModel, 'codex:gpt-5.6-sol:high');
  controller.settings({ dreamModel: 'hub' });
  assert.equal(controller.data.settings.dreamModel, 'hub');
  assert.throws(() => controller.settings({ dreamModel: 'codex:missing:high' }), /Unknown dream model/);
  assert.throws(() => controller.settings({ dreamModel: 'auto' }), /Unknown dream model/);

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'phasma-harness-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'state.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, sessions: [], settings: { workspace: directory, mode: 'auto', access: 'workspace-write', escalationModel: 'codex:gpt-5.6-sol:high' } }));
  const reopened = new Controller(file, directory, new Fake(), { cancel() {}, close() {} });
  t.after(() => reopened.close());
  assert.equal(reopened.data.settings.dreamModel, 'codex:gpt-5.6-sol:high');
  fs.writeFileSync(file, JSON.stringify({ version: 1, sessions: [], settings: { workspace: directory, mode: 'auto', access: 'workspace-write', escalationModel: 'auto' } }));
  const fresh = new Controller(file, directory, new Fake(), { cancel() {}, close() {} });
  t.after(() => fresh.close());
  assert.equal(fresh.data.settings.dreamModel, undefined, 'Auto escalation leaves Hub’s model dreaming');
});
