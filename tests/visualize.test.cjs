'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { Controller } = require('../src/controller.cjs');
const { capabilities } = require('../src/providers/capabilities.cjs');
const { registerRunnerCommands } = require('../src/runner-commands.cjs');
const { REMOTE_METHODS } = require('../src/remote.cjs');
const { Agents } = require('../src/agents.cjs');

const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

class FakeCodex extends EventEmitter {
  constructor({
    capabilitiesResult = { imageGeneration: true, webSearch: true },
    capabilitiesError = null,
    account = { type: 'chatgpt', planType: 'pro' },
    models = [{
      model: 'gpt-5.6-sol',
      inputModalities: ['text', 'image'],
      supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }, { reasoningEffort: 'high' }],
    }],
    features = [{ name: 'image_generation', enabled: true }],
  } = {}) {
    super();
    this.seq = 0;
    this.capabilitiesResult = capabilitiesResult;
    this.capabilitiesError = capabilitiesError;
    this.account = account;
    this.models = models;
    this.features = features;
    this.turnStarts = [];
  }
  async start() {}
  async call(method, params) {
    if (method === 'account/read') return { account: this.account };
    if (method === 'model/list') return { data: this.models };
    if (method === 'modelProvider/capabilities/read') {
      if (this.capabilitiesError) throw this.capabilitiesError;
      return this.capabilitiesResult;
    }
    if (method === 'experimentalFeature/list') {
      return { data: this.features };
    }
    if (method === 'thread/start' || method === 'thread/resume') return { thread: { id: params.threadId || 'thread-vis' } };
    if (method === 'thread/items/list') return { data: [], nextCursor: null };
    if (method === 'turn/start') {
      this.turnStarts.push(params);
      return { turn: { id: `turn-${++this.seq}` } };
    }
    return {};
  }
  respond() {}
  rejectRequest() {}
  close() {}
}

function makeNativeStub(models = []) {
  return {
    status: { installed: models.length > 0, loggedIn: models.length > 0 },
    models,
    inspect() { return this.status; },
    async refresh() { return this.status; },
    async run() { return { result: 'ok' }; },
    close() {},
  };
}

async function createController(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phasma-visualize-'));
  const workspace = path.join(dir, 'ws');
  fs.mkdirSync(workspace);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const fake = options.fake || new FakeCodex(options.codexOptions);
  const smartCalls = [];
  const smartRouter = {
    calls: smartCalls,
    cancel() {},
    close() {},
    jev: null,
    async choose() { throw new Error('unexpected smartRouter.choose'); },
    async complete(req, choice) {
      smartCalls.push({ req, choice });
      return options.smartComplete ? options.smartComplete(req, choice) : { decision: { kind: 'pass', text: '', stop: false, effort: 'none', when: 'now', deliver: 'now', drop: [] } };
    },
  };
  const nativeCLIs = options.nativeCLIs || new Map([
    ['native:muse', makeNativeStub()],
    ['native:antigravity', makeNativeStub()],
    ['native:deepseek', makeNativeStub()],
  ]);
  const controller = new Controller(path.join(dir, 'state.json'), workspace, fake, smartRouter, { nativeCLIs });
  controller.claude.refresh = async () => controller.claude.status;
  controller.cursor.refresh = async () => controller.cursor.status;
  controller.cursor.discover = async () => [];
  if (options.setup) options.setup(controller);
  t.after(() => controller.close());
  await controller.initialize();
  return { controller, fake, workspace, smartCalls, dir };
}

function emitCodexCompleted(fake, threadId, turnId, text = 'Visual explanation ready.') {
  fake.emit('notification', {
    method: 'item/completed',
    params: {
      threadId,
      turnId,
      item: { id: `msg-${turnId}`, type: 'agentMessage', phase: 'final_answer', text },
    },
  });
  fake.emit('notification', {
    method: 'turn/completed',
    params: { threadId, turn: { id: turnId, status: 'completed' } },
  });
}

test('capabilities and Codex modelProvider/capabilities/read populate imageGeneration flags and snapshot', async t => {
  assert.equal(capabilities('native:antigravity').imageGeneration, true);
  assert.equal(capabilities('cursor-cli').imageGeneration, true);
  for (const p of ['claude-cli', 'native:deepseek', 'native:muse', 'openai-custom']) {
    assert.notEqual(capabilities(p).imageGeneration, true, p);
  }

  // 1. Codex imageGeneration: true
  const on = await createController(t, {
    codexOptions: { capabilitiesResult: { imageGeneration: true, webSearch: true } },
    nativeCLIs: new Map([
      ['native:muse', makeNativeStub([{ id: 'native:muse:m1', provider: 'native:muse', model: 'm1', label: 'Muse 1', worker: true, enabled: true }])],
      ['native:antigravity', makeNativeStub([{ id: 'native:antigravity:gemini-3-pro', provider: 'native:antigravity', model: 'gemini-3-pro', label: 'Gemini 3 Pro', worker: true, router: true, images: true, effort: null }])],
      ['native:deepseek', makeNativeStub()],
    ]),
    setup(c) {
      c.data.settings.antigravityEnabled = true;
      c.data.settings.museEnabled = true;
      c.data.settings.claudeEnabled = true;
      c.claude.status = { installed: true, loggedIn: true };
      c.claude.models = [{ id: 'claude-cli:sonnet', provider: 'claude-cli', model: 'sonnet', label: 'Claude Sonnet', worker: true, efforts: ['low', 'medium'] }];
    },
  });
  let snap = on.controller.snapshot();
  assert.equal(snap.codex.imageGeneration, true);
  assert.equal(snap.presets.find(p => p.provider === 'codex')?.imageGeneration, true);
  assert.equal(snap.presets.find(p => p.provider === 'native:antigravity')?.imageGeneration, true);
  assert.equal(snap.presets.find(p => p.provider === 'claude-cli')?.imageGeneration, false);
  assert.equal(snap.presets.find(p => p.provider === 'native:muse')?.imageGeneration, false);

  const models = on.controller.imageGenerationModels();
  assert.deepEqual(models.map(m => [m.provider, m.model, m.effort, m.requiresFullAccess]), [
    ['codex', 'gpt-5.6-sol', 'medium', false],
    ['native:antigravity', 'gemini-3-pro', null, true],
  ]);

  // 2. Codex imageGeneration: false
  const off = await createController(t, { codexOptions: { capabilitiesResult: { imageGeneration: false } } });
  snap = off.controller.snapshot();
  assert.equal(snap.codex.imageGeneration, false);
  assert.equal(snap.presets.every(p => p.imageGeneration === false), true);

  // 3. Codex capabilities RPC unsupported/rejects
  const unsupported = await createController(t, { codexOptions: { capabilitiesError: new Error('Method not found') } });
  snap = unsupported.controller.snapshot();
  assert.equal(snap.codex.imageGeneration, false);
  assert.equal(unsupported.controller.codexCapabilities, null);
});

test('/visualize <topic> and bare /visualize run on image-capable Codex model with VISUALIZE_INSTRUCTIONS, task off, and no quickReply', async t => {
  const { controller, fake, smartCalls } = await createController(t, {
    setup(c) {
      c.data.settings.mode = 'codex:gpt-5.6-sol:medium';
      c.data.settings.secondaryModel = 'codex:gpt-5.6-sol:low';
    },
  });
  const session = controller.create();

  // Bare /visualize rejected on empty chat
  await assert.rejects(controller.visualize(session.id, '   '), /Type what to visualize after \/visualize/);

  const res1 = await controller.visualize(session.id, 'how this render pass works');
  assert.deepEqual(res1, {
    started: true,
    queued: false,
    model: 'codex:gpt-5.6-sol:medium',
    label: 'gpt-5.6-sol · medium',
    overrideModel: false,
  });
  assert.equal(fake.turnStarts.length, 1);
  assert.equal(smartCalls.length, 0, 'quickReply must be bypassed');
  const sentPrompt1 = fake.turnStarts[0].input[0].text;
  assert.match(sentPrompt1, /\/visualize how this render pass works$/);
  assert.match(sentPrompt1, /image generation tool/i);
  assert.equal(session.tasks?.length || 0, 0, 'task tracking must be off');
  assert.equal(session.routes.at(-1).overrideModel, undefined);

  emitCodexCompleted(fake, session.threadId, 'turn-1', 'Rendered pass explanation.');

  // Bare /visualize works now that chat has prior messages
  const res2 = await controller.visualize(session.id, '');
  assert.equal(res2.started, true);
  assert.equal(fake.turnStarts.length, 2);
  assert.match(fake.turnStarts[1].input[0].text, /\/visualize$/);
});

test('/visualize on Hub bypasses sendCoordinator and hands off prior Hub conversation items to Codex', async t => {
  const { controller, fake } = await createController(t, {
    setup(c) {
      c.isCoordinator = () => true;
      c.data.hubMode = 'codex:gpt-5.6-sol:medium';
      c.sendCoordinator = () => { throw new Error('sendCoordinator should be bypassed'); };
    },
  });
  const session = controller.create();
  session.items.push(
    { id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'Explain our render graph.' }] },
    { id: 'a1', type: 'agentMessage', phase: 'final_answer', text: 'The render graph runs GBuffer then lighting.' },
  );

  const res = await controller.visualize(session.id, 'the render graph');
  assert.equal(res.started, true);
  assert.equal(fake.turnStarts.length, 1);
  const sentPrompt = fake.turnStarts[0].input[0].text;
  assert.match(sentPrompt, /Earlier conversation, supplied as history:/);
  assert.match(sentPrompt, /GBuffer then lighting/);
  assert.match(sentPrompt, /\/visualize the render graph/);
});

test('/visualize on Antigravity mirrors generate_image tool_use and tool_result into imageGeneration items', async t => {
  let runCalls = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phasma-agy-vis-'));
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(ws);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const fakeAgy = {
    status: { installed: true, loggedIn: true },
    models: [{ id: 'native:antigravity:gemini-3-pro', provider: 'native:antigravity', model: 'gemini-3-pro', label: 'Gemini 3 Pro', worker: true, router: true, images: true, effort: null }],
    inspect() { return this.status; },
    async refresh() { return this.status; },
    async run(opts) {
      runCalls.push(opts);
      const savedImg = path.join(ws, 'diagram.png');
      // 1. Success with savedPath
      opts.onEvent({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'generate_image', input: { Prompt: 'Architecture flow diagram' } }] } });
      opts.onEvent({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', is_error: false, content: `Saved generated image to "${savedImg}".` }] } });
      // 2. Failure
      opts.onEvent({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't2', name: 'generate_image', input: { prompt: 'Second view' } }] } });
      opts.onEvent({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't2', is_error: true, content: 'Quota exceeded' }] } });
      // 3. Unknown output removes placeholder
      opts.onEvent({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't3', name: 'generate_image', input: { Prompt: 'Empty output' } }] } });
      opts.onEvent({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't3', is_error: false, content: 'Completed without file' }] } });
      // 4. Inline base64 image
      opts.onEvent({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't4', name: 'generate_image', input: { Prompt: 'Inline view' } }] } });
      opts.onEvent({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't4', is_error: false, content: [{ type: 'image', data: PNG_B64, mimeType: 'image/png' }] }] } });
      return { result: 'Created the diagrams.' };
    },
    close() {},
  };

  const fake = new FakeCodex({ capabilitiesResult: { imageGeneration: false } });
  const controller = new Controller(path.join(dir, 'state.json'), ws, fake, { cancel() {}, close() {}, jev: null }, {
    nativeCLIs: new Map([['native:muse', makeNativeStub()], ['native:antigravity', fakeAgy], ['native:deepseek', makeNativeStub()]]),
  });
  controller.claude.refresh = async () => controller.claude.status;
  controller.cursor.refresh = async () => controller.cursor.status;
  controller.cursor.discover = async () => [];
  controller.data.settings.antigravityEnabled = true;
  controller.data.settings.mode = 'native:antigravity:gemini-3-pro';
  controller.data.settings.access = 'danger-full-access';
  t.after(() => controller.close());
  await controller.initialize();

  const session = controller.create();
  const res = await controller.visualize(session.id, 'system pipeline');
  assert.equal(res.started, true);
  assert.equal(res.model, 'native:antigravity:gemini-3-pro');

  // Wait for async sendCLI turn to finish
  for (let i = 0; i < 40 && controller.busy; i++) await new Promise(r => setTimeout(r, 10));
  assert.equal(controller.busy, null);
  assert.equal(runCalls.length, 1);

  const img1 = session.items.find(i => i.id === 'img:t1');
  assert.equal(img1.type, 'imageGeneration');
  assert.equal(img1.status, 'completed');
  assert.equal(img1.revisedPrompt, 'Architecture flow diagram');
  assert.equal(img1.savedPath, path.join(ws, 'diagram.png'));

  const img2 = session.items.find(i => i.id === 'img:t2');
  assert.equal(img2.status, 'failed');
  assert.equal(img2.failure.message, 'Quota exceeded');

  assert.equal(session.items.find(i => i.id === 'img:t3'), undefined, 'placeholder removed when no image or path');

  const img4 = session.items.find(i => i.id === 'img:t4');
  assert.equal(img4.status, 'completed');
  assert.equal(img4.result, `data:image/png;base64,${PNG_B64}`);
  assert.equal(controller.image(session.id, 'img:t4', 0), `data:image/png;base64,${PNG_B64}`);

  // Sibling mcpToolCall items remain intact
  assert.ok(session.items.some(i => i.id === 't1' && i.type === 'mcpToolCall' && i.status === 'completed'));
  assert.ok(session.items.some(i => i.id === 't2' && i.type === 'mcpToolCall' && i.status === 'failed'));
});

test('/visualize on non-image-capable model returns alternatives when available and throws when none exist', async t => {
  // With Codex & Antigravity available
  const withAlt = await createController(t, {
    codexOptions: { capabilitiesResult: { imageGeneration: true } },
    nativeCLIs: new Map([
      ['native:muse', makeNativeStub()],
      ['native:antigravity', makeNativeStub([{ id: 'native:antigravity:gemini-3-pro', provider: 'native:antigravity', model: 'gemini-3-pro', label: 'Gemini 3 Pro', worker: true, router: true, images: true, effort: null }])],
      ['native:deepseek', makeNativeStub()],
    ]),
    setup(c) {
      c.data.settings.claudeEnabled = true;
      c.data.settings.antigravityEnabled = true;
      c.claude.status = { installed: true, loggedIn: true };
      c.claude.models = [{ id: 'claude-cli:sonnet', provider: 'claude-cli', model: 'sonnet', label: 'Claude Sonnet', worker: true, efforts: ['medium'] }];
      c.data.settings.mode = 'claude-cli:sonnet:medium';
    },
  });
  const s1 = withAlt.controller.create();
  const promptResult = await withAlt.controller.visualize(s1.id, 'state machine');
  assert.equal(promptResult.needsModel, true);
  assert.equal(promptResult.currentModel, 'Claude Sonnet · medium');
  assert.equal(promptResult.alternatives.length, 2);

  // Without any image-capable provider
  const noAlt = await createController(t, {
    codexOptions: { capabilitiesResult: { imageGeneration: false } },
    setup(c) {
      c.data.settings.claudeEnabled = true;
      c.claude.status = { installed: true, loggedIn: true };
      c.claude.models = [{ id: 'claude-cli:sonnet', provider: 'claude-cli', model: 'sonnet', label: 'Claude Sonnet', worker: true, efforts: ['medium'] }];
      c.data.settings.mode = 'claude-cli:sonnet:medium';
    },
  });
  const s2 = noAlt.controller.create();
  await assert.rejects(noAlt.controller.visualize(s2.id, 'state machine'), /does not support image creation, and no connected provider currently supports image creation/);
});

test('/visualize with explicit model override isolates routes, activeProvider, quickModel (/tldr), and enforces Antigravity Full access', async t => {
  let smartChoices = [];
  const { controller, fake } = await createController(t, {
    codexOptions: { capabilitiesResult: { imageGeneration: true } },
    nativeCLIs: new Map([
      ['native:muse', makeNativeStub()],
      ['native:antigravity', makeNativeStub([{ id: 'native:antigravity:gemini-3-pro', provider: 'native:antigravity', model: 'gemini-3-pro', label: 'Gemini 3 Pro', worker: true, router: true, images: true, effort: null }])],
      ['native:deepseek', makeNativeStub()],
    ]),
    smartComplete(_req, choice) {
      smartChoices.push(choice);
      return { decision: { tldr: 'Claude explained the flow.' } };
    },
    setup(c) {
      c.data.settings.claudeEnabled = true;
      c.data.settings.antigravityEnabled = true;
      c.claude.status = { installed: true, loggedIn: true };
      c.claude.models = [{ id: 'claude-cli:sonnet', provider: 'claude-cli', model: 'sonnet', label: 'Claude Sonnet', worker: true, efforts: ['low', 'medium'] }];
      c.data.settings.mode = 'claude-cli:sonnet:medium';
    },
  });
  const session = controller.create(undefined, 'workspace-write');
  session.activeProvider = 'claude-cli';
  session.claudeSessionId = 'claude-sess-1';
  session.items.push(
    { id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'How does auth work?' }] },
    { id: 'a1', type: 'agentMessage', phase: 'final_answer', text: 'Auth uses signed tokens.' },
  );
  session.routes.push({ id: 'claude-cli:sonnet:medium', provider: 'claude-cli', model: 'sonnet', effort: 'medium', label: 'Claude Sonnet · medium', at: 100 });

  // Antigravity override rejected without danger-full-access
  await assert.rejects(
    controller.visualize(session.id, 'auth flow', { model: 'native:antigravity:gemini-3-pro' }),
    /Antigravity requires Full access/,
  );

  // Override on Codex
  const res = await controller.visualize(session.id, 'auth flow', { model: 'codex:gpt-5.6-sol:medium' });
  assert.equal(res.started, true);
  assert.equal(res.overrideModel, true);
  assert.equal(controller.data.settings.mode, 'claude-cli:sonnet:medium');
  assert.equal(session.routes.at(-1).overrideModel, true);

  emitCodexCompleted(fake, session.threadId, 'turn-1', 'Auth diagram caption.');
  assert.equal(session.activeProvider, 'claude-cli', 'activeProvider must be restored to claude-cli after override turn');
  assert.equal(controller.currentRoute(session).id, 'claude-cli:sonnet:medium', 'currentRoute must skip overrideModel');

  // load() must not try to resume Codex on a Claude bot
  await controller.load(session.id);

  // /tldr (quickModel) must use Claude, not the Codex override
  await controller.summarizeLast(session.id);
  assert.equal(smartChoices.at(-1).provider, 'claude-cli');
});

test('runner-commands wiring: sub-bot blocked, noted catches default errors, and model pick errors throw directly', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phasma-vis-ipc-'));
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(ws);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const fake = new FakeCodex({ capabilitiesResult: { imageGeneration: false } });
  const primary = new Controller(path.join(dir, 'state.json'), ws, fake, { cancel() {}, close() {}, jev: null });
  primary.claude.refresh = async () => primary.claude.status;
  primary.cursor.refresh = async () => primary.cursor.status;
  t.after(() => primary.close());
  await primary.initialize();
  const session = primary.create();

  const commands = new Map();
  let subBotFlag = false;
  const agents = {
    closing: false,
    owner: () => primary,
    profile: () => ({ id: 'bot-1' }),
    isSubBot: () => subBotFlag,
  };
  registerRunnerCommands((name, handler) => commands.set(name, handler), {
    runner: { controller: primary, agents, documents: {}, updater: { state: {} } },
  });

  assert.ok(REMOTE_METHODS.has('visualize'));
  assert.ok(commands.has('visualize'));

  // Sub-bot chat blocked by chatMutations
  subBotFlag = true;
  assert.throws(() => commands.get('visualize')(session.id, 'diagram'), /only that bot gives it work/);
  subBotFlag = false;

  // Default call writes failure notice into chat via noted() and returns { failed: true }
  const failedRes = await commands.get('visualize')(session.id, 'diagram');
  assert.deepEqual(failedRes, { failed: true });
  const notice = session.items.at(-1);
  assert.equal(notice.type, 'notice');
  assert.equal(notice.commandFailure, true);
  assert.match(notice.text, /\*\*\/visualize failed:\*\*/);

  // Dialog model pick ({ model }) throws directly instead of swallowing into { failed: true }
  await assert.rejects(
    commands.get('visualize')(session.id, 'diagram', { model: 'codex:gpt-5.6-sol:medium' }),
    /unavailable or does not support image creation/,
  );
});

test('/visualize queues cleanly when busy, bypasses supervisorTurnNote and group directRecipients, and extracts file:// / JSON / POSIX paths', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phasma-vis-extra-'));
  const ws = path.join(dir, 'ws');
  fs.mkdirSync(ws);
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const fakeAgy = {
    status: { installed: true, loggedIn: true },
    models: [{ id: 'native:antigravity:gemini-3-pro', provider: 'native:antigravity', model: 'gemini-3-pro', label: 'Gemini 3 Pro', worker: true, router: true, images: true, effort: null }],
    inspect() { return this.status; },
    async refresh() { return this.status; },
    async run(opts) {
      opts.onEvent({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'j1', name: 'generate_image', input: { Prompt: 'JSON path' } }] } });
      opts.onEvent({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'j1', is_error: false, content: JSON.stringify({ savedPath: 'diagrams/json.png' }) }] } });
      opts.onEvent({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'p1', name: 'generate_image', input: { Prompt: 'POSIX path' } }] } });
      opts.onEvent({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'p1', is_error: false, content: 'Generated file at /tmp/out/flow.webp' }] } });
      return { result: 'Done.' };
    },
    close() {},
  };

  const fake = new FakeCodex({ capabilitiesResult: { imageGeneration: true } });
  const smartCalls = [];
  const controller = new Controller(path.join(dir, 'state.json'), ws, fake, {
    cancel() {}, close() {}, jev: null,
    async complete(req, choice) { smartCalls.push({ req, choice }); return { decision: { kind: 'pass', text: '', stop: false, effort: 'none', when: 'now', deliver: 'now', drop: [] } }; },
  }, {
    nativeCLIs: new Map([['native:muse', makeNativeStub()], ['native:antigravity', fakeAgy], ['native:deepseek', makeNativeStub()]]),
  });
  controller.claude.refresh = async () => controller.claude.status;
  controller.cursor.refresh = async () => controller.cursor.status;
  controller.cursor.discover = async () => [];
  controller.data.settings.antigravityEnabled = true;
  controller.data.settings.mode = 'codex:gpt-5.6-sol:medium';
  controller.data.settings.secondaryModel = 'codex:gpt-5.6-sol:low';
  controller.data.settings.workerModel = 'codex:gpt-5.6-sol:low';
  controller.data.settings.access = 'danger-full-access';
  // Minimal agents stub to exercise supervisorTurnNote bypass
  let supervisorChecks = 0;
  controller.agents = {
    primary: controller,
    groupRuns: new Set(),
    profile: () => null,
    instructions: () => '',
    botSetting: (_id, key) => {
      if (key === 'workerModel') supervisorChecks++;
      return controller.data.settings[key];
    },
    workerModel: () => ({ id: 'codex:gpt-5.6-sol:low' }),
    isCoordinator: () => false,
    acquire: async () => null,
    executionText: () => null,
    executionAccepted: () => {},
    budgets: { beginRequest: () => null, register() {}, report() {}, forMessage: () => null, forSession: () => null },
  };
  t.after(() => controller.close());
  await controller.initialize();

  const session = controller.create(ws, 'danger-full-access');
  session.group = { members: ['bot-1'] }; // group chat must bypass groupChats.directRecipients

  // Start first turn so session is busy
  await controller.send({ id: session.id, text: 'hello', mode: 'codex:gpt-5.6-sol:medium', task: 'off' });
  assert.equal(controller.busy, session.id);
  const checksBeforeVisualize = supervisorChecks;

  // Queue /visualize with Antigravity override while busy
  const queuedRes = await controller.visualize(session.id, 'queued diagram', { model: 'native:antigravity:gemini-3-pro' });
  assert.equal(queuedRes.queued, true);
  assert.equal(queuedRes.overrideModel, true);
  assert.equal(session.queue.length, 1);
  assert.equal(session.queue[0].visualize, true);
  assert.equal(session.queue[0].overrideModel, true);
  assert.equal(session.queue[0].triage, undefined, 'queued /visualize must skip Secondary triage');

  // Complete first Codex turn -> drains queue and runs queued /visualize on Antigravity
  emitCodexCompleted(fake, session.threadId, 'turn-1', 'Hello back.');
  for (let i = 0; i < 60 && (!session.items.some(it => it.id === 'img:p1') || controller.busy); i++) {
    await new Promise(r => setTimeout(r, 10));
  }
  assert.equal(controller.busy, null);
  assert.equal(session.items.find(i => i.id === 'img:j1')?.savedPath, 'diagrams/json.png');
  assert.equal(session.items.find(i => i.id === 'img:p1')?.savedPath, '/tmp/out/flow.webp');
  assert.equal(session.routes.at(-1).overrideModel, true);
  assert.equal(session.activeProvider, 'codex', 'activeProvider preserved across queued override turn');
  assert.equal(smartCalls.length, 0, 'Secondary model was never called for /visualize');
  assert.equal(supervisorChecks, checksBeforeVisualize, 'supervisorTurnNote was bypassed for /visualize');
});

test('Codex image generation enforces plan, account type, feature flag, namespaceTools, and per-model inputModalities', async t => {
  // 1. Free plan with positive provider flag -> false
  const free = await createController(t, {
    codexOptions: {
      account: { type: 'chatgpt', planType: 'free' },
      models: [{ model: 'gpt-5.6-terra', inputModalities: ['text', 'image'], supportedReasoningEfforts: [{ reasoningEffort: 'low' }] }],
      capabilitiesResult: { imageGeneration: true, namespaceTools: true },
    },
  });
  assert.equal(free.controller.snapshot().codex.imageGeneration, false);
  assert.equal(free.controller.supportsImageGeneration({ provider: 'codex', model: 'gpt-5.6-terra' }), false);

  // 2. Text-only model alongside multimodal model -> only multimodal model supports image generation
  const mixed = await createController(t, {
    codexOptions: {
      models: [
        { model: 'gpt-5.6-sol', inputModalities: ['text', 'image'], supportedReasoningEfforts: [{ reasoningEffort: 'medium' }] },
        { model: 'gpt-5.6-terra', inputModalities: ['text'], supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
      ],
    },
    setup(c) { c.data.settings.mode = 'codex:gpt-5.6-terra:low'; },
  });
  assert.equal(mixed.controller.supportsImageGeneration({ provider: 'codex', model: 'gpt-5.6-terra' }), false);
  assert.equal(mixed.controller.supportsImageGeneration({ provider: 'codex', model: 'gpt-5.6-sol' }), true);
  const s = mixed.controller.create();
  const prompt = await mixed.controller.visualize(s.id, 'render pass');
  assert.equal(prompt.needsModel, true, 'text-only Codex model prompts to pick a capable model');
  assert.deepEqual(prompt.alternatives.map(a => a.model), ['gpt-5.6-sol']);

  // 3. Feature flag image_generation disabled -> false
  const featOff = await createController(t, {
    codexOptions: { features: [{ name: 'image_generation', enabled: false }] },
  });
  assert.equal(featOff.controller.snapshot().codex.imageGeneration, false);
  assert.equal(featOff.controller.supportsImageGeneration({ provider: 'codex', model: 'gpt-5.6-sol' }), false);

  // 4. API key account or namespaceTools: false -> false
  const apiAcct = await createController(t, { codexOptions: { account: { type: 'apiKey', planType: null } } });
  assert.equal(apiAcct.controller.supportsImageGeneration({ provider: 'codex', model: 'gpt-5.6-sol' }), false);
  const noNs = await createController(t, { codexOptions: { capabilitiesResult: { imageGeneration: true, namespaceTools: false } } });
  assert.equal(noNs.controller.supportsImageGeneration({ provider: 'codex', model: 'gpt-5.6-sol' }), false);
});

test('Cursor CLI supports /visualize, enforces Workspace/Full access, and surfaces cursor/generate_image with remote-retrievable inline image', async t => {
  const { CursorCLI } = require('../src/providers/cursor.cjs');
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'phasma-outside-img-'));
  t.after(() => fs.rmSync(outsideDir, { recursive: true, force: true }));
  const outsidePng = path.join(outsideDir, 'diagram.png');
  fs.writeFileSync(outsidePng, Buffer.from(PNG_B64, 'base64'));

  // 1. CursorCLI adapter handles cursor/generate_image and generateImage tool_call_update
  const fakeRpc = {
    open: () => true,
    close() {},
    notify() {},
    async call(method) {
      if (method === 'initialize') return { agentCapabilities: { promptCapabilities: { image: true } } };
      if (method === 'session/new') return { sessionId: 'cur-sess-1' };
      if (method === 'session/prompt') {
        fakeRpc.route.onUpdate({
          sessionId: 'cur-sess-1',
          update: { sessionUpdate: 'tool_call', toolCallId: 'tc-img', title: 'Generate Image', rawInput: { _toolName: 'generateImage', description: 'Pass flow', filename: 'pass.png' } },
        });
        const extRes = await fakeRpc.route.onRequest('cursor/generate_image', {
          toolCallId: 'tc-img', description: 'Pass flow', filePath: outsidePng, referenceImagePaths: [],
        });
        assert.deepEqual(extRes, {});
        fakeRpc.route.onUpdate({
          sessionId: 'cur-sess-1',
          update: { sessionUpdate: 'tool_call_update', toolCallId: 'tc-img', status: 'completed', rawOutput: { filePath: outsidePng } },
        });
        return { stopReason: 'end_turn' };
      }
      return {};
    },
  };
  const cursor = new CursorCLI();
  cursor.connect = () => fakeRpc;
  const events = [];
  await cursor.run({
    cwd: outsideDir, model: 'auto', access: 'workspace-write', prompt: 'draw',
    onEvent: ev => events.push(ev),
  });
  const imgEvents = events.filter(e => e.type === 'imageGeneration');
  assert.ok(imgEvents.length >= 2);
  assert.equal(imgEvents.at(-1).status, 'completed');
  assert.equal(imgEvents.at(-1).savedPath, outsidePng);

  // 2. Controller integrates Cursor in imageGenerationModels, gates read-only, and hydrates outside-workspace PNG for remote Controller.image
  const { controller } = await createController(t, {
    codexOptions: { capabilitiesResult: { imageGeneration: false } },
    setup(c) {
      c.data.settings.cursorEnabled = true;
      c.cursor.status = { installed: true, loggedIn: true };
      c.data.settings.providerModels = [{
        id: 'cursor-cli:composer-1:default', provider: 'cursor-cli', model: 'composer-1',
        label: 'Composer 1', description: 'Cursor model', rank: 30, enabled: true, worker: true, router: true, images: true,
      }];
      c.data.settings.mode = 'cursor-cli:composer-1:default';
      c.cursor.run = async opts => {
        opts.onEvent({ type: 'imageGeneration', id: 'img:c1', status: 'in_progress', revisedPrompt: 'Render pass' });
        opts.onEvent({ type: 'imageGeneration', id: 'img:c1', status: 'completed', revisedPrompt: 'Render pass', savedPath: outsidePng });
        return { result: 'See diagram above.' };
      };
    },
  });
  const alts = controller.imageGenerationModels();
  assert.equal(alts.length, 1);
  assert.equal(alts[0].provider, 'cursor-cli');
  assert.equal(alts[0].requiresWorkspaceAccess, true);

  // Read-only (Ask) refuses Cursor with clear error when no other access-compatible provider exists
  const ro = controller.create(undefined, 'read-only');
  await assert.rejects(controller.visualize(ro.id, 'render pass'), /Cursor requires Workspace or Full access/);

  // Workspace access runs Cursor and hydrates outsidePng into Controller.image (remote-safe)
  const wsSess = controller.create(undefined, 'workspace-write');
  const started = await controller.visualize(wsSess.id, 'render pass');
  assert.equal(started.started, true);
  for (let i = 0; i < 60 && controller.busy; i++) await new Promise(r => setTimeout(r, 10));
  const snapItem = controller.snapshot().sessions.find(s => s.id === wsSess.id).items.find(i => i.id === 'img:c1');
  assert.equal(snapItem.status, 'completed');
  assert.equal(snapItem.hasImage, true, 'outside-workspace file is hydrated so remote clients fetch via Controller.image');
  assert.equal(snapItem.result, null, 'raw base64 stripped from snapshot');
  assert.equal(controller.image(wsSess.id, 'img:c1', 0), `data:image/png;base64,${PNG_B64}`);
});

test('manual Send now on queued /visualize with override model restarts into the stored image model instead of steering live Claude turn', async t => {
  let resolveClaude;
  const liveInputs = [];
  const { controller, fake } = await createController(t, {
    codexOptions: { capabilitiesResult: { imageGeneration: true } },
    setup(c) {
      c.data.settings.claudeEnabled = true;
      c.claude.status = { installed: true, loggedIn: true };
      c.claude.models = [{ id: 'claude-cli:sonnet', provider: 'claude-cli', model: 'sonnet', label: 'Claude Sonnet', worker: true, efforts: ['medium'] }];
      c.data.settings.mode = 'claude-cli:sonnet:medium';
      c.claude.run = opts => new Promise((resolve, reject) => {
        opts.onInput?.((msg, ctrl) => { liveInputs.push({ msg, ctrl }); });
        opts.signal?.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })), { once: true });
        resolveClaude = () => resolve({ result: 'Claude done.' });
      });
    },
  });

  const session = controller.create(undefined, 'workspace-write');
  let claudeStarted;
  const claudeReady = new Promise(r => { claudeStarted = r; });
  const firstTurn = controller.send({ id: session.id, text: 'working on pass', mode: 'claude-cli:sonnet:medium', task: 'off', started: claudeStarted });
  firstTurn.catch(() => {});
  await claudeReady;
  assert.equal(controller.busy, session.id);

  const q = await controller.visualize(session.id, 'render pass', { model: 'codex:gpt-5.6-sol:medium' });
  assert.equal(q.queued, true);
  const queuedId = session.queue[0].id;

  // Live injection must reject for queued /visualize
  await assert.rejects(controller.queuedMessage(session.id, queuedId, 'live'), /Live input is unavailable/);

  // Manual Send now ('steer') must NOT steer into Claude — it must stop Claude and start Codex with VISUALIZE_INSTRUCTIONS
  await controller.queuedMessage(session.id, queuedId, 'steer');
  assert.equal(liveInputs.length, 0, 'Send now must not inject /visualize into running Claude turn');
  assert.equal(fake.turnStarts.length, 1, 'Send now started the queued /visualize turn on Codex');
  assert.equal(fake.turnStarts[0].model, 'gpt-5.6-sol');
  assert.match(fake.turnStarts[0].input[0].text, /The user ran \/visualize/);
  emitCodexCompleted(fake, session.threadId, 'turn-1', 'Diagram ready.');
  assert.equal(session.activeProvider, 'claude-cli', 'activeProvider restored after Send now override turn');
  resolveClaude?.();
});

test('Antigravity empty generate_image output resolves brain-dir files and trailing-period sentence paths hydrate for chat and remote', async t => {
  const { antigravityFixture } = require('./fixtures/native-cli.cjs');
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'phasma-agy-home-'));
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'phasma-agy-ws-'));
  t.after(() => {
    fs.rmSync(fakeHome, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  });
  const session = 'agy-fixture-session';
  const brainDir = path.join(fakeHome, '.gemini', 'antigravity-cli', 'brain', session);
  fs.mkdirSync(brainDir, { recursive: true });
  const img1 = path.join(brainDir, 'flow_one_1796130013755.png');
  const img2 = path.join(brainDir, 'flow_two_1796130026029.png');
  const oldImg = path.join(brainDir, 'stale_1000.png');
  fs.writeFileSync(oldImg, Buffer.from(PNG_B64, 'base64'));
  fs.utimesSync(oldImg, new Date(Date.now() - 60000), new Date(Date.now() - 60000));
  fs.writeFileSync(img1, Buffer.from(PNG_B64, 'base64'));
  fs.writeFileSync(img2, Buffer.from(PNG_B64, 'base64'));

  const line = value => JSON.stringify(value) + '\n';
  const raw =
    line({ event: 'step_update', step_update: { conversation_id: session, step_index: 2, state: 'ACTIVE', step_type: 'tool', tool_name: 'generate_image', tool_info: { parameters: { ImageName: 'flow_one', Prompt: 'First flow' } } } }) +
    line({ event: 'step_update', step_update: { conversation_id: session, step_index: 3, state: 'ACTIVE', step_type: 'tool', tool_name: 'generate_image', tool_info: { parameters: { ImageName: 'flow_two', Prompt: 'Second flow' } } } }) +
    line({ event: 'step_update', step_update: { conversation_id: session, step_index: 2, state: 'DONE', step_type: 'tool', tool_name: 'generate_image', tool_info: { parameters: { ImageName: 'flow_one', Prompt: 'First flow' }, output: '' } } }) +
    line({ event: 'step_update', step_update: { conversation_id: session, step_index: 3, state: 'DONE', step_type: 'tool', tool_name: 'generate_image', tool_info: { parameters: { ImageName: 'flow_two', Prompt: 'Second flow' }, output: '' } } }) +
    line({ event: 'result', result: { conversation_id: session, status: 'SUCCESS', response: 'Done', num_turns: 1, usage: { input_tokens: 10, output_tokens: 3 } } });
  const f = await antigravityFixture(t, { raw });
  f.backend.home = fakeHome;
  const events = [];
  await f.backend.run({ cwd: ws, access: 'danger-full-access', model: 'gemini-fixture-high', instructions: 'Draw.', prompt: 'Draw', onEvent: e => events.push(e) });
  const toolResults = events.flatMap(e => e.type === 'user' ? (e.message?.content || []).filter(c => c.type === 'tool_result') : []);
  assert.deepEqual(toolResults.map(r => [r.tool_use_id, r.content]), [
    [session + ':2', img1],
    [session + ':3', img2],
  ]);

  // Also verify trailing period at end of sentence ("Generated image is saved at C:\...\img1.") extracts & hydrates in Controller
  const fakeAgy = {
    status: { installed: true, loggedIn: true },
    models: [{ id: 'native:antigravity:gemini-3-pro', provider: 'native:antigravity', model: 'gemini-3-pro', label: 'Gemini 3 Pro', worker: true, router: true, images: true, effort: null }],
    inspect() { return this.status; },
    async refresh() { return this.status; },
    async run(opts) {
      opts.onEvent({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'dot1', name: 'generate_image', input: { Prompt: 'Flow' } }] } });
      opts.onEvent({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'dot1', is_error: false, content: `Generated image is saved at ${img1}.` }] } });
      return { result: 'Done.' };
    },
    close() {},
  };
  const { controller } = await createController(t, {
    codexOptions: { capabilitiesResult: { imageGeneration: false } },
    nativeCLIs: new Map([['native:muse', makeNativeStub()], ['native:antigravity', fakeAgy], ['native:deepseek', makeNativeStub()]]),
    setup(c) {
      c.data.settings.antigravityEnabled = true;
      c.data.settings.mode = 'native:antigravity:gemini-3-pro';
    },
  });
  const chat = controller.create(undefined, 'danger-full-access');
  await controller.visualize(chat.id, 'flow diagram');
  for (let i = 0; i < 60 && controller.busy; i++) await new Promise(r => setTimeout(r, 10));
  const snapItem = controller.snapshot().sessions.find(s => s.id === chat.id).items.find(i => i.id === 'img:dot1');
  assert.equal(snapItem.status, 'completed');
  assert.equal(snapItem.savedPath, img1);
  assert.equal(snapItem.hasImage, true);
  assert.equal(controller.image(chat.id, 'img:dot1', 0), `data:image/png;base64,${PNG_B64}`);
});

// 2027-01-01, the user: /validate and /setup for every project and provider.
test('/validate and /setup carry their skill to the model, also into a running turn, and the chat shows only what was typed', async t => {
  const { controller, fake } = await createController(t);
  const session = controller.create();
  const send = text => controller.send({ id: session.id, text, mode: 'codex:gpt-5.6-sol:medium', task: 'off' });
  const shown = () => session.items.filter(item => item.type === 'userMessage').at(-1).content[0].text;

  await send('/validate quick');
  assert.match(fake.turnStarts[0].input[0].text, /<harness-skill name="validate">[\s\S]*Do not fix, commit[\s\S]*<\/harness-skill>[\s\S]*\/validate quick$/);

  const live = [];
  Object.assign(controller, { liveInput: async message => { live.push(message.text); }, liveInputCaps: { liveQueue: true, liveSteer: true } });
  await send('/validate');
  await controller.queuedMessage(session.id, session.queue[0].id, 'steer');
  assert.equal(live.length, 1);
  assert.match(live[0], /<harness-skill name="validate">[\s\S]*\/validate$/, 'a message sent into a running turn has them too');
  controller.liveInput = null;

  emitCodexCompleted(fake, session.threadId, 'turn-1', 'All checks passed.');
  assert.ok(!session.items.filter(item => item.type === 'userMessage').some(item => item.content[0].text.includes('<harness-skill')));
  await send('/setup MCP servers');
  assert.match(fake.turnStarts.at(-1).input[0].text, /<harness-skill name="setup">[\s\S]*without stopping to ask[\s\S]*\/setup MCP servers$/);
  assert.doesNotMatch(fake.turnStarts.at(-1).input[0].text, /\ndescription: /, 'the skill body only');
  emitCodexCompleted(fake, session.threadId, `turn-${fake.seq}`, 'Set up.');
  for (const text of ['/validated already?', 'run /validate later', '/setups']) {
    await send(text);
    assert.doesNotMatch(fake.turnStarts.at(-1).input[0].text, /<harness-skill/, text);
    assert.equal(shown(), text);
    emitCodexCompleted(fake, session.threadId, `turn-${fake.seq}`, 'ok');
  }
});

// 2027-01-01, the user: nothing to type. The real controller and real file snapshots; only the model is a stand-in.
test('the first turn that changes a project starts its setup by itself, once', async t => {
  const { controller, fake, workspace } = await createController(t);
  const git = (...args) => assert.equal(require('node:child_process').spawnSync('git', args, { cwd: workspace }).status, 0, args.join(' '));
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
  fs.writeFileSync(path.join(workspace, 'a.js'), '1\n');
  git('add', '.'); git('commit', '-qm', 'init');
  controller.fileSnapshots = true;
  controller.data.settings.mode = 'codex:gpt-5.6-sol:medium'; // the bot's own model; nothing is routed here
  const session = controller.create(workspace, 'danger-full-access');
  const turn = async (text, change) => {
    await controller.send({ id: session.id, text, mode: 'codex:gpt-5.6-sol:medium', task: 'off' });
    if (change) fs.writeFileSync(path.join(workspace, 'a.js'), change);
    emitCodexCompleted(fake, session.threadId, `turn-${fake.seq}`, 'Done.\n\n[task: done]');
  };
  const quiet = async () => {
    for (let i = 0; i < 40; i++) await new Promise(resolve => setTimeout(resolve, 25));
  };
  await turn('What does a.js do?');
  await quiet();
  assert.equal(fake.turnStarts.length, 1, 'a question starts nothing');

  await turn('Change a.js', '2\n');
  for (let i = 0; i < 400 && fake.turnStarts.length < 3; i++) await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(fake.turnStarts.length, 3, 'the setup started without a message from the user');
  assert.match(fake.turnStarts[2].input[0].text, /<harness-skill name="setup">\nHarness started this by itself[\s\S]*## 2\. Do now[\s\S]*Set up ws for its bots/);
  const message = session.items.filter(item => item.type === 'userMessage').at(-1) || session.pendingMessage;
  assert.equal(message.routineRun.name, 'Setup');
  assert.ok(!message.content[0].text.includes('<harness-skill'), 'the chat shows one plain line');

  fs.writeFileSync(path.join(workspace, 'a.js'), '3\n');
  emitCodexCompleted(fake, session.threadId, `turn-${fake.seq}`, 'Set up.\n\n[task: done]');
  await turn('Change it again', '4\n');
  await quiet();
  assert.equal(fake.turnStarts.length, 4, 'neither its own changes nor later ones start it again');
});
