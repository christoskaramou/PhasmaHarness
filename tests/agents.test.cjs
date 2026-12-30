const { readSessionData } = require('../src/session-store.cjs');
const { test: nodeTest } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { Controller } = require('../src/controller.cjs');
const { Agents } = require('../src/agents.cjs');
const { MCP_TOOLS, claudeAllowedHelpers } = require('../src/tools/router-bridge.cjs');
// Multi-bot fixtures perform real filesystem work; Windows CI can exceed five seconds.
const test = (name, run) => nodeTest(name, { timeout: 15000 }, run);

class Fake extends EventEmitter {
  constructor() { super(); this.calls = []; this.responses = []; }
  async start() {}
  async call(method, params) {
    this.calls.push({ method, params });
    if (method === 'account/read') return { account: { type: 'chatgpt', planType: 'pro' } };
    if (method === 'model/list') return { data: this.models || [{ model: 'gpt-5.6-terra', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] }] };
    if (method === 'thread/start' || method === 'thread/resume') return { thread: { id: params.threadId || randomUUID() } };
    if (method === 'thread/items/list') return { data: [], nextCursor: null };
    if (method === 'turn/start') return { turn: { id: randomUUID() } };
    if (method === 'turn/interrupt') queueMicrotask(() => this.emit('notification', { method: 'turn/completed', params: { threadId: params.threadId, turn: { id: params.turnId, status: 'interrupted' } } }));
    return {};
  }
  respond(id, result) { this.responses.push({ id, result }); }
  rejectRequest(id, reason) { this.responses.push({ id, error: reason }); }
  close() {}
}

async function setup(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-agents-'));
  const workspace = path.join(directory, 'project'); fs.mkdirSync(workspace);
  const factory = (file, cwd, options) => {
    const c = new Controller(file, cwd, new Fake(), { cancel() {}, close() {}, async choose() { throw new Error('Unexpected model routing'); } }, options);
    // These fixtures exercise execution-capable workers; Hub's restricted runtime is covered in coordinator.test.cjs.
    c.isCoordinator = () => false;
    c.claude.refresh = async () => c.claude.status;
    c.cursor.refresh = async () => c.cursor.status;
    return c;
  };
  const primary = factory(path.join(directory, 'sessions.json'), workspace);
  await primary.initialize(); primary.data.settings.mode = 'terra-light';
  // Hub picked a Secondary model (the old router no longer stands in for an unsaved one), so its bots route.
  primary.data.settings.secondaryModel = primary.data.settings.routerPreset;
  const agents = new Agents(primary, async () => {}, factory);
  t.after(async () => {
    agents.closing = true; agents.pump();
    clearTimeout(agents.quotaTimer);
    await Promise.all(agents.initializing.values());
    await agents.downloads.close();
    for (const c of agents.allControllers()) c.close();
    fs.rmSync(directory, { force: true, recursive: true });
  });
  const add = async (name, cwd = workspace, access = 'workspace-write') => {
    const profile = await agents.saveAgent({ name, workspace: cwd, access, mode: 'terra-light', instructions: `Role: ${name}` });
    await agents.initializeController(agents.controller(profile.id));
    return agents.controller(profile.id);
  };
  const addWorker = async (...args) => {
    const bot = await add(...args), execution = agents.execution(bot.agentId);
    await agents.initializeController(execution);
    return execution;
  };
  return { agents, primary, workspace, directory, factory, add, addWorker };
}
async function until(check) {
  for (let i = 0; i < 100; i++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.ok(check(), 'Condition did not become true within one second');
}
function complete(c, s, text = 'Verified result.') {
  c.notification({ method: 'item/completed', params: { threadId: s.threadId, turnId: s.turnId, item: { id: randomUUID(), type: 'agentMessage', phase: 'final_answer', text } } });
  c.notification({ method: 'turn/completed', params: { threadId: s.threadId, turn: { id: s.turnId, status: 'completed' } } });
}
const start = (c, s) => c.send({ id: s.id, text: 'Inspect this project', mode: 'terra-light', task: 'off' });

test('direct bots and delegated execution get the same Harness-kept rules, and Codex loads AGENTS.md itself', async t => {
  const { primary, agents, addWorker, workspace, directory } = await setup(t);
  primary.wikiStore = new (require('../src/workspace/wiki-store.cjs').WikiStore)(path.join(directory, 'Workspaces'));
  fs.writeFileSync(path.join(workspace, 'AGENTS.md'), 'Delegated managed instruction marker.');
  fs.writeFileSync(path.join(primary.wikiStore.ensure(workspace).root, 'kept-rules.md'), '## Rules Harness learned\n\n- Kept rule marker.\n');
  const worker = await addWorker('Managed worker');
  const source = primary.create();
  await start(primary, source);
  const receipt = agents.delegate(primary, source, worker.agentId, 'Read the managed project guidance.');
  assert.ok(receipt.sessionId);
  await until(() => worker.activeTurns.has(receipt.sessionId));
  const direct = primary.client.calls.find(call => call.method === 'thread/start').params.developerInstructions;
  const delegated = worker.client.calls.find(call => call.method === 'thread/start').params.developerInstructions;
  for (const instructions of [direct, delegated]) {
    assert.match(instructions, /Kept rule marker/);
    assert.doesNotMatch(instructions, /Delegated managed instruction marker/);
  }
  assert.equal(primary.client.calls.find(call => call.method === 'thread/start').params.config.project_doc_max_bytes, undefined);
  assert.deepEqual(fs.readdirSync(workspace).filter(name => /\.md$/i.test(name)), ['AGENTS.md']);
});

test('direct tracked tasks reserve their budget before routing and do not charge later chat to it', async t => {
  const { agents, add } = await setup(t);
  const bot = await add('Direct task');
  // Saved on legacy Auto (routed across models), so a message saved with 'auto' still routes.
  agents.profile(bot.agentId).mode = bot.data.settings.mode = 'auto';
  const chat = agents.conversation(bot, true);
  let routedBudget;
  bot.smartRouter.choose = async () => {
    routedBudget = agents.budgets.forSession(chat);
    assert.ok(routedBudget, 'routing must already belong to the tracked task');
    assert.ok(readSessionData(bot.filename).sessions[0].tasks[0].budgetId);
    return { ...bot.resolveWorker('terra-light'), assessment: { needsChecks: false } };
  };
  await bot.send({ id: chat.id, text: 'Complete this direct task.', mode: 'auto', task: 'on' });
  const task = chat.tasks[0];
  assert.equal(task.foreground, true);
  assert.equal(task.budgetId, routedBudget.id);
  assert.equal(chat.activeTaskId, task.id);
  assert.equal(agents.budgets.snapshot()[task.budgetId].usage.attempts, 1);
  complete(bot, chat);
  await until(() => !bot.busy);
  assert.equal(chat.activeTaskId, null);
  await start(bot, chat);
  assert.equal(agents.budgets.forSession(chat), null);
  assert.equal(agents.budgets.snapshot()[task.budgetId].usage.attempts, 1);
  complete(bot, chat);
});

test('a direct answer closes its tracked task, starts no worker turn and frees the bot for its next message', async t => {
  const { agents, add } = await setup(t);
  const bot = await add('Quick');
  const chat = agents.conversation(bot, true);
  const auto = 'autoeffort:codex:gpt-5.6-terra';
  bot.smartRouter.choose = async () => ({ ...bot.autoEffortDefault(auto), source: 'model', reason: 'sized', sameTask: false,
    assessment: { difficulty: 'low', taskKind: 'general', workspaceRelevant: false, needsChecks: false, risk: 'low', uncertainty: 'low' } });
  bot.smartRouter.complete = async request => ({ decision: request.schema?.properties?.kind ? { kind: 'answer', text: 'Yes.' } : { verdict: 'accept', findings: [] } });
  const route = await bot.send({ id: chat.id, text: 'Is JSON a subset of YAML 1.2?', mode: auto, task: 'on' });
  assert.equal(route.directAnswer, true);
  assert.deepEqual([chat.tasks[0].state, chat.activeTaskId, bot.busy, chat.status], ['not-checked', null, null, 'completed']);
  assert.equal(bot.client.calls.some(call => call.method === 'turn/start'), false, 'no worker turn');
  assert.equal(agents.budgets.forSession(chat), null, 'nothing keeps the task in flight');
  assert.equal(chat.items.at(-1).text, 'Yes.');
});

test('a stop the Secondary model reads stops every bot the chat started, also from earlier turns, and says what stopped', async t => {
  // 2026-12-30, the user: "secondary model hastily stops the main bot but not really and not everything". It ended only
  // the running turn and the bots that turn had started; two from earlier turns went on while it said "Stopped."
  const { agents, add, addWorker } = await setup(t);
  const bot = await add('Lead'), chat = agents.conversation(bot, true);
  const helper = await addWorker('Helper');
  bot.smartRouter.complete = async request => ({ decision: request.schema?.properties?.kind
    ? { kind: 'pass', text: '', stop: JSON.parse(request.prompt).message === 'stop', effort: 'none', when: 'now', deliver: 'now', drop: [] }
    : { verdict: 'accept', findings: [] } });
  const interrupts = c => c.client.calls.filter(call => call.method === 'turn/interrupt').length;

  await start(bot, chat);
  const job = agents.delegate(bot, chat, helper.agentId, 'Draw the lamps.');
  await until(() => helper.activeTurns.has(job.sessionId));
  complete(bot, chat);
  await until(() => !bot.busy);
  await start(bot, chat); // a later turn, which did not start the helper
  await bot.send({ id: chat.id, text: 'stop', mode: 'terra-light', task: 'off' });
  await until(() => chat.items.at(-1).quickReply);
  assert.equal(chat.items.at(-1).text, 'Stopped, along with Helper.');
  assert.equal(chat.items.findLast(item => item.type === 'userMessage').content[0].text, 'stop');
  assert.deepEqual([interrupts(bot), interrupts(helper)], [1, 1]);
  assert.deepEqual([chat.queue.every(message => message.agentReply), chat.queuePaused], [true, true], 'only the helper’s own result waits, as after the Stop button');
  assert.equal(helper.session(job.sessionId).delegation.cancelled, true);
  const turns = () => bot.client.calls.filter(call => call.method === 'turn/start').length, before = turns();
  complete(bot, chat); complete(helper, helper.session(job.sessionId));
  await until(() => !bot.busy && !helper.busy);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(turns(), before, 'nothing starts again by itself');

  // A stop that fails says so instead of "Stopped."
  await start(bot, chat);
  const stop = agents.stop;
  agents.stop = async () => { throw new Error('The disk is full.'); };
  await bot.send({ id: chat.id, text: 'stop', mode: 'terra-light', task: 'off' });
  await until(() => chat.items.at(-1).quickReply && chat.items.at(-1).text !== 'Stopped, along with Helper.');
  agents.stop = stop;
  assert.match(chat.items.at(-1).text, /^Not everything stopped: The disk is full\. Use the Stop button/);
  complete(bot, chat);
});

test('a finished or stopped turn does not block an update; a running or unconfirmed one does', async t => {
  // 2026-12-30, the user: "why does it always say resolve pending message submission… harness has nothing running". A
  // finished turn keeps its submission (state completed) until the app restarts, and the check took it for one still going out.
  const { updateBlockedReason } = require('../src/runner.cjs');
  const { agents, add } = await setup(t);
  const bot = await add('Idle'), chat = agents.conversation(bot, true);
  assert.equal(updateBlockedReason(agents), null);
  await start(bot, chat);
  assert.match(updateBlockedReason(agents), /Finish or stop the current turn/);
  complete(bot, chat);
  await until(() => !bot.busy);
  assert.equal(updateBlockedReason(agents), null, 'nothing runs once the turn is done');

  // The next message failed before it was sent: a draft kept for retry, as in a chat that never ran a turn.
  Object.assign(chat, { status: 'failed', pendingMessage: { content: [{ type: 'text', text: 'Keep this draft' }], error: 'Not available.' } });
  assert.equal(updateBlockedReason(agents), null);
  Object.assign(chat, { status: 'completed', pendingMessage: null });

  await start(bot, chat);
  await agents.stop(chat.id);
  bot.notification({ method: 'turn/completed', params: { threadId: chat.threadId, turn: { id: chat.turnId, status: 'interrupted' } } });
  await until(() => !bot.busy && !bot.stopping.size);
  assert.equal(updateBlockedReason(agents), null, 'nor once it was stopped');

  chat.submission.state = 'unconfirmed';
  assert.match(updateBlockedReason(agents), /pending message submission/, 'a message that may still have gone out keeps blocking');
});

test('a direct-task router usage limit pauses before any fallback request', async t => {
  const { agents, add } = await setup(t);
  const bot = await add('Router limit'), chat = agents.conversation(bot, true);
  agents.profile(bot.agentId).mode = bot.data.settings.mode = 'auto'; // legacy Auto: a router limit still fails the send
  let attempts = 0;
  bot.effectiveRouter = () => ({ ...bot.resolveWorker('terra-light'), id: attempts ? 'replacement-router' : 'original-router' });
  bot.smartRouter.choose = async () => {
    attempts++;
    if (attempts > 1) return bot.resolveWorker('terra-light');
    throw Object.assign(new Error('Router allowance exhausted'), { limitProvider: 'codex', limit: { reason: 'Router allowance exhausted' } });
  };
  await assert.rejects(bot.send({ id: chat.id, text: 'Do not change billing routes.', mode: 'auto', task: 'on' }), /Router allowance exhausted/);
  await until(() => !bot.busy && !agents.budgets.operations.size);
  assert.equal(attempts, 1);
  assert.equal(chat.tasks[0].budgetPaused, true);
  assert.equal(agents.budgets.forJob(chat.tasks[0]).state, 'paused');
  assert.equal(bot.client.calls.some(call => call.method === 'turn/start'), false);
  await agents.stop(chat.tasks[0].id);
});

test('state snapshots omit inline images, keep their counts and serve each image on demand', async t => {
  const { agents, add } = await setup(t);
  const bot = await add('Image owner');
  const chat = agents.conversation(bot, true);
  const image = 'data:image/png;base64,' + 'QUFB'.repeat(1000), queued = 'data:image/jpeg;base64,' + 'QkJC'.repeat(1000);
  await bot.send({ id: chat.id, text: 'Look at this.', images: [image], mode: 'terra-light', task: 'on' });
  await bot.send({ id: chat.id, text: 'And this.', images: [queued], mode: 'terra-light', task: 'on' });
  const item = chat.items.find(entry => entry.type === 'userMessage' && entry.content.some(part => part.type === 'image'));
  assert.equal(chat.queue[0].images[0], queued);
  chat.items.push({ id: 'tool-image', type: 'mcpToolCall', status: 'completed', arguments: { description: 'Take a\n  screenshot', command: 'shot --all' }, result: [
    { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'Q0ND'.repeat(1000) } },
    { type: 'image', mimeType: 'image/png', data: 'RERE'.repeat(1000) }, { type: 'text', data: 'plain tool text' }] });
  const snapshot = agents.snapshot(), text = JSON.stringify(snapshot);
  assert.equal(text.includes('QUFB'), false);
  assert.equal(text.includes('QkJC'), false);
  assert.equal(text.includes('Q0ND') || text.includes('RERE'), false, 'tool-result images stay on the runner');
  const view = snapshot.agentStates[bot.agentId].sessions.find(session => session.id === chat.id);
  // 2026-11-10: tool steps' input and output were 35 MB of the user's 64 MB state, which no longer fit browser access.
  assert.deepEqual(JSON.parse(JSON.stringify(view.items.find(entry => entry.id === 'tool-image'))),
    { id: 'tool-image', type: 'mcpToolCall', status: 'completed', subject: 'Take a screenshot' }, 'a tool step travels as its summary');
  assert.equal(text.includes('plain tool text') || text.includes('shot --all'), false);
  const step = bot.stepDetail(chat.id, 'tool-image');
  assert.deepEqual(step.arguments, { description: 'Take a\n  screenshot', command: 'shot --all' }, 'opening the step reads its input and output');
  assert.match(JSON.stringify(step.result), /plain tool text/);
  assert.equal(/Q0ND|RERE/.test(JSON.stringify(step)), false, 'tool-result images stay on the runner there too');
  assert.equal(chat.items.at(-1).result.length, 3, 'the stored step is untouched');
  assert.throws(() => bot.stepDetail(chat.id, item.id), /no longer available/);
  assert.deepEqual(view.items.find(entry => entry.id === item.id).content.filter(part => part.type === 'image'), [{ type: 'image', url: null }]);
  assert.deepEqual(view.queue[0].images, [null]);
  assert.equal(item.content.find(part => part.type === 'image').url, image);
  assert.equal(bot.image(chat.id, item.id, 0), image);
  chat.pendingMessage = { id: 'pending-image', type: 'userMessage', pending: true, content: [{ type: 'image', url: queued }] };
  assert.equal(bot.image(chat.id, 'pending-image', 0), queued, 'a message still being routed shows its image');
  assert.throws(() => bot.image(chat.id, item.id, 1), /no longer available/);
  assert.throws(() => bot.image(chat.id, item.id, '0'), /Invalid image request/);
});

test('paused direct work resumes privately with its original goal, checks and corrections while public chat stays free', async t => {
  const { agents, add, workspace } = await setup(t);
  const bot = await add('Direct owner');
  const chat = agents.conversation(bot, true);
  const image = 'data:image/png;base64,AA==', amendmentImage = 'data:image/png;base64,AQ==';
  const goal = 'Keep the entire accepted task. '.repeat(800);
  await bot.send({ id: chat.id, text: goal, images: [image], mode: 'terra-light', task: 'on' });
  const task = chat.tasks[0], budget = agents.budgets.forJob(task);
  assert.equal(bot.activeTurns.has(chat.id), true);
  task.corrections = 1;
  task.amendments.push({ text: 'Preserve this accepted amendment.', images: [amendmentImage] });
  task.attempts.push({ results: [{ name: 'Earlier check', status: 'failed', exitCode: 1 }], at: Date.now() });
  const originalChecks = JSON.parse(JSON.stringify(task.checks));
  budget.limitsEnabled = true; budget.limitMs = 60; agents.budgets.persist(); agents.pump();
  await until(() => task.budgetPaused && !bot.busy && !agents.budgets.operations.size);
  const savedId = task.resumeJobId, used = budget.usedMs;
  bot.data.settings.checks[workspace] = [{ name: 'Changed later', command: 'node', args: ['-e', 'process.exit(1)'] }];
  await start(bot, chat);
  const publicTurn = chat.turnId;
  agents.budgets.update({ jobId: task.id, expectedVersion: budget.version, limitMinutes: 1, resume: true });
  await until(() => !!task.resumedAsJobId);
  const resumed = agents.findJob(savedId);
  await until(() => resumed.controller.activeTurns.has(resumed.session.id));
  assert.notEqual(resumed.controller, bot);
  assert.equal(resumed.controller.agentId, bot.agentId);
  assert.equal(resumed.job.owner, chat.id);
  assert.equal(resumed.job.budgetId, budget.id);
  assert.equal(resumed.job.originalRequest.text, goal);
  assert.equal(agents.executionText(resumed.job), goal);
  assert.equal(resumed.session.workspace, workspace);
  assert.equal(resumed.job.access, task.access);
  assert.deepEqual(resumed.job.images, [image, amendmentImage]);
  assert.deepEqual(resumed.job.taskChecks, originalChecks);
  assert.equal(resumed.session.tasks.at(-1).corrections, 1);
  assert.match(agents.instructions(resumed.controller, resumed.session), /Preserve this accepted amendment/);
  assert.match(agents.instructions(resumed.controller, resumed.session), /Earlier check/);
  assert.equal(budget.usedMs, used, 'resuming never resets consumed time');
  assert.equal(chat.turnId, publicTurn);
  assert.equal(bot.activeTurns.has(chat.id), true);
  agents.pump();
  assert.equal(agents.pendingJobs().filter(record => record.job.id === savedId).length, 1);
  await agents.stop(task.id);
  await until(() => resumed.job.delivered);
  assert.equal(bot.activeTurns.has(chat.id), true, 'stopping the old task leaves the new public turn running');
  assert.equal(chat.items.filter(item => item.deliveryId === savedId).length, 1);
  complete(bot, chat);
});

test('direct-task resume holds rather than losing images or changing the accepted workspace or model', async t => {
  const { agents, add, workspace } = await setup(t);
  const bot = await add('Held direct task'), chat = agents.conversation(bot, true);
  await bot.send({ id: chat.id, text: 'Preserve original inputs.', mode: 'terra-light', task: 'on' });
  const task = chat.tasks[0], budget = agents.budgets.forJob(task);
  agents.budgets.pause(budget);
  await until(() => !bot.busy && !agents.budgets.operations.size);
  task.originalImageCount = 1; delete task.inputImages;
  agents.budgets.update({ jobId: task.id, expectedVersion: budget.version, limitMinutes: 1, resume: true });
  assert.match(task.budgetResumeError, /images are unavailable/);
  assert.equal(agents.pendingJobs().length, 0);
  task.originalImageCount = 0; task.inputImages = [];
  task.amendments = Array.from({ length: 5 }, (_, index) => ({ text: 'Accepted image', images: ['data:image/png;base64,' + index] }));
  agents.pump();
  assert.match(task.budgetResumeError, /four-image/);
  task.amendments = [];
  task.workspace = path.join(workspace, 'changed'); fs.mkdirSync(task.workspace);
  agents.pump();
  assert.match(task.budgetResumeError, /workspace changed/);
  task.workspace = workspace; task.route.model = 'model-that-is-not-available';
  agents.pump();
  assert.match(task.budgetResumeError, /accepted task model is unavailable/);
  assert.equal(agents.pendingJobs().length, 0);
  await agents.stop(task.id);
});

test('paused task approvals cannot act after the public chat has moved on and snapshots omit cached inputs', async t => {
  const { agents, add } = await setup(t);
  const bot = await add('Approval owner'), chat = agents.conversation(bot, true);
  await bot.send({ id: chat.id, text: 'Task needing approval.', images: ['data:image/png;base64,AA=='], mode: 'terra-light', task: 'on' });
  const task = chat.tasks[0], budget = agents.budgets.forJob(task);
  const oldTurnId = chat.turnId;
  bot.serverRequest({ id: 'old-task-approval', method: 'item/commandExecution/requestApproval', params: { threadId: chat.threadId, turnId: chat.turnId, command: 'fixture' } });
  const approval = bot.requests.get('old-task-approval');
  assert.equal(approval.taskId, task.id);
  assert.equal(approval.budgetId, budget.id);
  agents.budgets.pause(budget);
  await until(() => !bot.busy && !agents.budgets.operations.size);
  await start(bot, chat);
  bot.serverRequest({ id: 'late-old-task-approval', method: 'item/commandExecution/requestApproval', params: { threadId: chat.threadId, turnId: oldTurnId, command: 'fixture' } });
  assert.equal(bot.requests.has('late-old-task-approval'), false);
  assert.match(bot.client.responses.find(response => response.id === 'late-old-task-approval').error, /no longer current/);
  bot.requests.set('old-task-approval', approval);
  assert.throws(() => bot.answer('old-task-approval', 'accept'), /paused|no longer current|stopped/);
  const view = agents.snapshot();
  assert.equal(view.agentStates[bot.agentId].sessions.find(item => item.id === chat.id).tasks[0].inputImages, undefined);
  assert.equal(view.agentStates.main.jobBudgets, undefined);
  assert.equal(view.jobBudgets[budget.id].requests, undefined);
  assert.ok(task.inputImages, 'server retains paused input needed for explicit continuation');
  complete(bot, chat);
  await agents.stop(task.id);
});

test('direct-task continuation retains one durable identity when the source link save fails', async t => {
  const { agents, add } = await setup(t);
  const bot = await add('Resume save'), chat = agents.conversation(bot, true);
  await bot.send({ id: chat.id, text: 'Continue once.', mode: 'terra-light', task: 'on' });
  const task = chat.tasks[0], budget = agents.budgets.forJob(task);
  agents.budgets.pause(budget);
  await until(() => !bot.busy && !agents.budgets.operations.size);
  agents.pump = () => {};
  task.budgetResumePending = true; budget.state = 'active';
  bot.save(); agents.budgets.persist();
  const execution = agents.execution(bot.agentId);
  await agents.initializeController(execution);
  const save = bot.save.bind(bot); let saves = 0;
  bot.save = () => { if (++saves === 2) throw new Error('Source continuation link save failed'); return save(); };
  assert.throws(() => agents.resumeForegroundTask({ controller: bot, session: chat, task }), /link save failed/);
  assert.equal(task.resumedAsJobId, undefined);
  assert.equal(task.budgetResumePending, true);
  assert.equal(chat.queuePaused, true);
  assert.equal(chat.queuePauseBudgetId, budget.id);
  assert.equal(agents.pendingJobs().length, 1, 'the accepted private job is still durable');
  bot.save = save;
  agents.resumeForegroundTask({ controller: bot, session: chat, task });
  assert.equal(task.resumedAsJobId, task.resumeJobId);
  assert.equal(agents.pendingJobs().length, 1, 'retry links the existing job rather than admitting another');
  assert.equal(chat.queuePaused, false);
  assert.equal(chat.queuePauseBudgetId, undefined);
});

test('an interrupted direct task and its helpers stay held for review after restart', async t => {
  const { agents, primary, add, addWorker, factory, workspace } = await setup(t);
  const bot = await add('Interrupted owner'), chat = agents.conversation(bot, true);
  await bot.send({ id: chat.id, text: 'Do not replay uncertain writes.', mode: 'terra-light', task: 'on' });
  const task = chat.tasks[0], budget = agents.budgets.forJob(task);
  const helper = await addWorker('Interrupted helper');
  const child = agents.delegate(bot, chat, helper.agentId, 'Inspect the original task.');
  assert.equal(agents.findJob(child.jobId).job.budgetId, budget.id);
  bot.save(); primary.save();
  const root = factory(primary.filename, workspace);
  const restored = new Agents(root, async () => {}, factory);
  t.after(() => { restored.closing = true; restored.budgets.close(); for (const c of restored.allControllers()) c.close(); });
  const loaded = restored.controller(bot.agentId).session(chat.id).tasks[0];
  assert.equal(loaded.budgetResumeReviewRequired, true);
  assert.equal(loaded.budgetResumePending, false);
  assert.equal(loaded.budgetPaused, true);
  const savedBudget = restored.budgets.forJob(loaded);
  assert.equal(savedBudget.state, 'paused');
  assert.throws(() => restored.budgets.update({ jobId: loaded.id, expectedVersion: savedBudget.version, limitMinutes: 120, resume: true }), /uncertain|review/i);
  restored.pump();
  assert.equal(restored.allControllers().some(c => c.client.calls.some(call => call.method === 'turn/start')), false);
  assert.equal(restored.budgets.held(restored.findJob(child.jobId).job), true);
});

// 2026-11-10: a creator's "resume" notes to two sub-bots whose jobs a usage limit and a restart had interrupted stayed
// queued after the jobs were stopped. The paused, read-only chats never ran or cleared them, and Delete refused for good.
test('stopping a sub-bot drops the bot messages about its job, so it can be deleted; a restart clears ones already left', async t => {
  const { agents, primary, add, factory, workspace } = await setup(t);
  const creator = await add('Projects'), chat = agents.conversation(creator, true);
  const note = (target, session, jobId, id) => agents.acceptMessage(creator, chat, target, session,
    { id, type: 'agentMail', localOnly: true, createdAt: Date.now(), fromAgentId: creator.agentId, fromSessionId: chat.id,
      fromName: 'Projects', toAgentId: target.agentId, kind: 'note', replyTo: null, jobId, text: 'Continue it; do not start over.' });
  const subBot = async name => {
    const profile = await agents.saveAgent({ name, instructions: 'Help.', workspace, access: 'workspace-write', mode: 'terra-light', createdBy: creator.agentId });
    await agents.initializeController(agents.controller(profile.id));
    const execution = agents.execution(profile.id);
    await agents.initializeController(execution);
    const accepted = agents.delegate(creator, chat, profile.id, 'Generate the furniture.');
    const work = execution.session(accepted.sessionId);
    await until(() => execution.activeTurns.has(work.id));
    return { profile, execution, work, accepted };
  };
  const view = await subBot('View');
  note(view.execution, view.work, view.accepted.jobId, 'resume-note');
  view.work.queuePaused = true;
  assert.throws(() => agents.requireIdle(agents.controller(view.profile.id)), /Finish|Stop|queued/);
  await agents.stop(view.accepted.jobId);
  await until(() => view.work.delegation.delivered);
  assert.equal(view.work.delegation.cancelled, true);
  assert.deepEqual(view.work.queue, [], 'the note about the stopped job is dropped');
  assert.ok(view.work.items.some(item => item.id === 'resume-note'), 'it stays in the chat history');
  await agents.deleteAgent(view.profile.id);
  assert.equal(agents.profile(view.profile.id), undefined, 'the sub-bot can be deleted');

  // Saved before the fix: a stopped job's chat still holds its note. The next start drops it, and only that one.
  const tripo = await subBot('Tripo');
  await agents.stop(tripo.accepted.jobId);
  await until(() => tripo.work.delegation.delivered);
  tripo.work.queue = [{ id: 'old-note', images: [], mode: 'terra-light', task: 'off', agentReply: true, agentMail: { messageId: 'old-note', jobId: tripo.accepted.jobId }, text: 'Continue.' },
    { id: 'user-message', images: [], mode: 'terra-light', task: 'off', text: 'Mine.' }];
  tripo.execution.save(); creator.save(); primary.save();
  const root = factory(primary.filename, workspace);
  const restored = new Agents(root, async () => {}, factory);
  t.after(() => { restored.closing = true; restored.budgets.close(); for (const c of restored.allControllers()) c.close(); });
  assert.deepEqual(restored.owner(tripo.work.id).session(tripo.work.id).queue.map(message => message.id), ['user-message']);
  assert.deepEqual(readSessionData(tripo.execution.filename).sessions.find(session => session.id === tripo.work.id).queue.map(message => message.id),
    ['user-message'], 'the repair is saved');
});

test('host check facts reach the owner and exports without letting worker prose or reuse certify another job', async t => {
  const { agents, primary, workspace, addWorker } = await setup(t);
  const owner = primary.create(); owner.queuePaused = true;
  primary.checks(workspace, [
    { id: 'compile', name: 'Compile', kind: 'build', argv: ['fixture-build'] },
    { id: 'start', name: 'Start', kind: 'launch', argv: ['fixture-launch'] },
  ]);
  const worker = await addWorker('Checked builder');
  worker.runCheck = async (_session, _task, check) => worker.classifyExec(check,
    { exitCode: check.kind === 'build' ? 0 : 1, stdout: 'Host fixture command output.' }, 5);
  const accepted = agents.delegate(primary, owner, worker.agentId, 'Build and launch the requested output.');
  const chat = worker.session(accepted.sessionId);
  await until(() => worker.activeTurns.has(chat.id));
  chat.tasks.at(-1).corrections = 1;
  chat.items.push({ id: 'earlier-progress', type: 'agentMessage', text: 'Earlier pending update.\n[task: pending]' });
  chat.items.push({ id: 'final-part-one', type: 'agentMessage', turnId: chat.turnId, text: 'First part of the final answer.' });
  complete(worker, chat, 'Everything builds, launches and plays perfectly.');
  await until(() => chat.delegation.delivered);
  const receipt = owner.items.find(item => item.deliveryId === accepted.jobId);
  assert.doesNotMatch(receipt.text, /Earlier pending|\[task:/);
  assert.match(receipt.text, /First part of the final answer.*Everything builds/s);
  assert.equal(receipt.finalReport, true);
  assert.match(receipt.assignment, /Build and launch the requested output/);
  assert.equal(receipt.verification.build.status, 'passed');
  assert.equal(receipt.verification.launch.status, 'failed');
  assert.equal(receipt.verification.gameplay.status, 'not-verified');
  assert.ok(receipt.verification.build.checks[0].at > 0);
  assert.equal(owner.queue[0].agentResult.verification.launch.status, 'failed');
  assert.match(require('../src/conversation-export.cjs').conversationMarkdown(owner), /Build: check passed.*Launch: check failed.*Gameplay: not verified/s);
  const next = agents.delegate(primary, owner, worker.agentId, 'Another independent task.');
  await until(() => worker.activeTurns.has(chat.id));
  assert.equal(agents.snapshot().jobVerification[next.jobId].build.status, 'not-verified');
  assert.equal(receipt.verification.build.status, 'passed');
});

test('published artifacts persist once, replace by version, and reach the result owner as file evidence', async t => {
  const { agents, primary, workspace, addWorker } = await setup(t);
  const source = primary.create(); source.queuePaused = true;
  const worker = await addWorker('Builder');
  const accepted = agents.delegate(primary, source, worker.agentId, 'Produce the requested output.');
  const chat = worker.session(accepted.sessionId);
  await until(() => worker.activeTurns.has(chat.id));
  fs.writeFileSync(path.join(workspace, 'result.txt'), 'version one');
  const args = { artifactId: 'result', path: 'result.txt' };
  const first = await worker.bridgeTool(chat.id, 'agent_artifact', args);
  assert.equal(first.version, 1);
  assert.equal(first.scopeId, accepted.jobId);
  assert.equal((await worker.bridgeTool(chat.id, 'agent_artifact', args)).duplicate, true);
  assert.equal(chat.items.filter(item => item.type === 'agentArtifact').length, 1);
  await assert.rejects(worker.bridgeTool(chat.id, 'agent_artifact', { ...args, command: 'arbitrary shell' }));
  fs.writeFileSync(path.join(workspace, 'result.txt'), 'version two');
  await assert.rejects(worker.bridgeTool(chat.id, 'agent_artifact', args), /saved artifact version/);
  const save = worker.save;
  worker.save = () => { throw new Error('Artifact disk failure'); };
  await assert.rejects(worker.bridgeTool(chat.id, 'agent_artifact', { ...args, expectedVersion: 1 }), /Artifact disk failure/);
  assert.equal(chat.delegation.artifacts[0].version, 1);
  assert.equal(chat.items.find(item => item.id === first.receiptId).artifact.version, 1);
  worker.save = save;
  const second = await worker.bridgeTool(chat.id, 'agent_artifact', { ...args, expectedVersion: 1 });
  assert.equal(second.version, 2);
  complete(worker, chat, 'Output is available; checks have not run.');
  await until(() => chat.delegation.delivered);
  const receipt = source.items.find(item => item.deliveryId === accepted.jobId);
  assert.equal(receipt.artifacts[0].sha256, second.sha256);
  assert.match(source.queue.find(item => item.agentResult)?.text || receipt.pendingReply?.text, /publication does not verify build, launch or gameplay/);
  const action = { action: 'folder', sessionId: source.id, receiptId: receipt.id, artifactId: 'result', expectedVersion: 2 };
  let opened;
  assert.equal((await agents.artifactAction(action, async folder => { opened = folder; return ''; })).status, 'opened');
  assert.equal(opened, fs.realpathSync(workspace));
  await assert.rejects(agents.artifactAction({ ...action, expectedVersion: 1 }), /artifact changed/);
  await assert.rejects(agents.artifactAction({ ...action, path: '../outside' }), /saved artifact action/);
  await assert.rejects(agents.artifactAction({ ...action, action: 'run' }), /executable changed/);
  const { conversationMarkdown } = require('../src/conversation-export.cjs');
  assert.match(conversationMarkdown(source), /result.txt/);
  assert.match(conversationMarkdown(chat), /publication does not verify build, launch or gameplay/);
  await start(primary, source);
  assert.match(JSON.stringify(await primary.bridgeTool(source.id, 'agent_read_context', { agentId: 'main', query: 'result.txt' })), /result.txt/);
  complete(primary, source);
});

test('artifact publication requires live tracked work and rejects completion during inspection', async t => {
  const { agents, primary, workspace } = await setup(t);
  const source = primary.create();
  fs.writeFileSync(path.join(workspace, 'result.txt'), 'output');
  const args = { artifactId: 'result', path: 'result.txt' };
  await assert.rejects(agents.publishArtifact(primary, source, args), /active delegated or tracked task/);
  await start(primary, source);
  await assert.rejects(primary.bridgeTool(source.id, 'agent_artifact', args), /active delegated or tracked task/);
  source.tasks = [{ id: 'tracked-task', state: 'working' }];
  source.submission.taskId = 'tracked-task';
  const published = await primary.bridgeTool(source.id, 'agent_artifact', args);
  assert.equal(published.scopeId, 'tracked-task');
  for (let i = 1; i < 16; i++) await primary.bridgeTool(source.id, 'agent_artifact', { ...args, artifactId: `output-${i}` });
  await assert.rejects(primary.bridgeTool(source.id, 'agent_artifact', { ...args, artifactId: 'overflow' }), /sixteen artifacts/);
  const artifactModule = require('../src/artifacts.cjs'), inspect = artifactModule.inspect;
  let release, entered;
  const started = new Promise(resolve => { entered = resolve; });
  t.mock.method(artifactModule, 'inspect', async (...values) => {
    const result = await inspect(...values); entered();
    await new Promise(resolve => { release = resolve; }); return result;
  });
  const pending = primary.bridgeTool(source.id, 'agent_artifact', args);
  const rejected = assert.rejects(pending, /changed or stopped/);
  await started;
  source.tasks[0].state = 'cancelled';
  release(); await rejected;
  assert.equal(source.items.filter(item => item.type === 'agentArtifact').length, 16);
  complete(primary, source);
});

test('artifact Run refuses active writers and stale receipts, then uses a tracked launch without shell input', async t => {
  const { agents, primary, workspace } = await setup(t);
  const source = primary.create();
  await start(primary, source);
  source.tasks = [{ id: 'tracked-game', state: 'working' }]; source.submission.taskId = 'tracked-game';
  const header = Buffer.alloc(128), filename = process.platform === 'win32' ? 'game.exe' : 'game';
  if (process.platform === 'win32') { header.write('MZ'); header.writeUInt32LE(64, 60); header.write('PE\0\0', 64); header.writeUInt16LE(2, 86); }
  else if (process.platform === 'darwin') { header.writeUInt32LE(0xfeedfacf); header.writeUInt32LE(2, 12); }
  else { header.set([0x7f, 69, 76, 70, 2, 1]); header.writeUInt16LE(2, 16); }
  fs.writeFileSync(path.join(workspace, filename), header, { mode: 0o700 });
  const published = await primary.bridgeTool(source.id, 'agent_artifact', { artifactId: 'game', path: filename });
  const action = { action: 'run', sessionId: source.id, receiptId: published.receiptId, artifactId: 'game', expectedVersion: 1 };
  let launches = 0, child;
  agents.artifactRuns.launch = (_file, args, options) => {
    launches++; assert.deepEqual(args, []); assert.equal(options.shell, false);
    child = new EventEmitter(); queueMicrotask(() => child.emit('spawn')); return child;
  };
  agents.artifactRuns.stopTree = async () => [];
  await assert.rejects(agents.artifactAction(action), /active work to finish/);
  assert.equal(launches, 0);
  source.tasks[0].state = 'not-checked';
  complete(primary, source);
  await until(() => !primary.busy);
  const run = await agents.artifactAction(action);
  assert.equal(run.status, 'started'); assert.equal(launches, 1);
  assert.equal(agents.snapshot().artifactRuns[0].id, run.id);
  await agents.artifactRuns.stop(run.id);
  const artifactModule = require('../src/artifacts.cjs'), verify = artifactModule.verify;
  t.mock.method(artifactModule, 'verify', async (...values) => {
    const resolved = await verify(...values);
    source.items = source.items.filter(item => item.id !== action.receiptId);
    return resolved;
  });
  await assert.rejects(agents.artifactAction(action), /artifact changed/);
  assert.equal(launches, 1, 'removing a receipt during verification cannot launch it');
});

test('artifact downloads validate saved receipts and idle workspaces before and after preparing bytes', async t => {
  const { agents, primary, workspace } = await setup(t);
  const source = primary.create();
  await start(primary, source);
  source.tasks = [{ id: 'tracked-export', state: 'working' }]; source.submission.taskId = 'tracked-export';
  fs.writeFileSync(path.join(workspace, 'result.txt'), 'portable result');
  const published = await primary.bridgeTool(source.id, 'agent_artifact', { artifactId: 'export', path: 'result.txt' });
  const action = { action: 'download', sessionId: source.id, receiptId: published.receiptId, artifactId: 'export', expectedVersion: 1 };
  await assert.rejects(agents.artifactDownload(action), /active work to finish/);
  source.tasks[0].state = 'not-checked'; complete(primary, source);
  await until(() => !primary.busy);
  await assert.rejects(agents.artifactDownload({ ...action, path: '../other' }), /saved artifact action/);
  await assert.rejects(agents.artifactDownload({ ...action, expectedVersion: 2 }), /artifact changed/);
  const lease = await agents.artifactDownload(action), chunks = [];
  for await (const chunk of lease.stream()) chunks.push(chunk);
  assert.equal(Buffer.concat(chunks).toString(), 'portable result');
  assert.equal(agents.snapshot().downloads.active, 1);
  await lease.close();
  const prepare = agents.downloads.prepare.bind(agents.downloads);
  const receipt = source.items.find(item => item.id === action.receiptId);
  t.mock.method(agents.downloads, 'prepare', async (...args) => {
    const snapshot = await prepare(...args);
    receipt.artifact = { ...receipt.artifact };
    return snapshot;
  });
  await assert.rejects(agents.artifactDownload(action), /artifact changed/);
  assert.equal(agents.downloads.busy, false, 'even an identical replacement invalidates the in-flight receipt');
  t.mock.method(agents.downloads, 'prepare', async (...args) => {
    const snapshot = await prepare(...args);
    primary.loading.set(source.id, Promise.resolve());
    return snapshot;
  });
  try { await assert.rejects(agents.artifactDownload(action), /active work to finish/); }
  finally { primary.loading.delete(source.id); }
  assert.equal(agents.downloads.busy, false);
});

test('a real budget timer pauses its helper tree, preserves foreground chat, and resumes within the same allowance', async t => {
  const { agents, primary, add, addWorker } = await setup(t);
  const source = primary.create(); await start(primary, source);
  const publicBot = await add('Builder'), builder = agents.execution(publicBot.agentId);
  await agents.initializeController(builder);
  const helper = await addWorker('Helper'), other = await addWorker('Other');
  const accepted = agents.delegate(primary, source, builder.agentId, 'Build the original output.');
  const work = builder.session(accepted.sessionId);
  await until(() => builder.activeTurns.has(work.id));
  work.items.push({ id: 'retained-budget-evidence', type: 'agentMessage', text: 'Earlier work must remain visible.' });
  const child = agents.delegate(builder, work, helper.agentId, 'Help with the original output.');
  const help = helper.session(child.sessionId);
  await until(() => helper.activeTurns.has(help.id));
  const unrelated = agents.delegate(primary, source, other.agentId, 'Independent output.');
  const independent = other.session(unrelated.sessionId);
  const budget = agents.budgets.forJob(work.delegation);
  budget.limitsEnabled = true; budget.limitMs = 60; agents.primary.save(); agents.pump();
  await until(() => budget.state === 'paused' && !builder.busy && !helper.busy && !agents.budgets.operations.size);
  assert.equal(work.delegation.delivered, false);
  assert.equal(work.delegation.cancelled, undefined);
  assert.equal(help.delegation.budgetId, budget.id);
  assert.equal(source.items.some(item => item.deliveryId === accepted.jobId), false, 'a budget hold is not a completed result');
  await until(() => other.activeTurns.has(independent.id));
  assert.equal(agents.budgets.held(independent.delegation), false);
  const chat = agents.conversation(publicBot, true);
  await start(publicBot, chat);
  assert.equal(publicBot.activeTurns.has(chat.id), true, 'the separate foreground conversation stays available');
  complete(publicBot, chat, 'I can answer while the job is paused.');
  const used = budget.usedMs;
  agents.budgets.update({ jobId: accepted.jobId, expectedVersion: budget.version, limitMinutes: 1, resume: true });
  await until(() => builder.activeTurns.has(work.id));
  assert.equal(budget.usedMs, used, 'Resume retains consumed time');
  assert.equal(work.delegation.budgetResumes, 1);
  assert.equal(work.items.some(item => item.id === 'retained-budget-evidence'), true);
  assert.equal(work.delegation.historyStartIndex, 0);
  assert.match(agents.executionText(work.delegation), /Inspect the current files and earlier evidence/);
  await agents.stop(accepted.jobId);
  await until(() => work.delegation.delivered && help.delegation.delivered);
  assert.equal(other.activeTurns.has(independent.id), true);
  complete(other, independent); complete(primary, source);
});

test('native worker usage retains a provider estimate and never turns a partial token report into zero', async t => {
  const { agents, primary, addWorker } = await setup(t);
  primary.data.settings.claudeEnabled = true;
  primary.claude.status = { installed: true, loggedIn: true };
  primary.claude.models = [{ id: 'claude-cli:sonnet', model: 'sonnet', label: 'Sonnet fixture', provider: 'claude-cli',
    effort: null, rank: 35, worker: true, router: true, images: true }];
  const worker = await addWorker('Metered builder');
  agents.profile(worker.agentId).mode = 'claude-cli:sonnet';
  worker.data.settings.mode = 'claude-cli:sonnet';
  worker.claude.status = { installed: true, loggedIn: true };
  worker.claude.models = primary.claude.models;
  let runs = 0, incomplete = false;
  worker.claude.run = async () => {
    runs++;
    return { result: 'Fixture output; no build or runtime check was performed.',
      usage: incomplete ? { input_tokens: 10 } : { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 2 },
      ...(!incomplete ? { total_cost_usd: 0.0012 } : {}) };
  };
  const source = primary.create(); source.queuePaused = true;
  const first = agents.delegate(primary, source, worker.agentId, 'Produce a fixture output.');
  const work = worker.session(first.sessionId);
  await until(() => work.delegation.delivered);
  assert.equal(work.status, 'completed', work.error);
  assert.equal(runs, 1);
  const usage = agents.budgets.snapshot()[work.delegation.budgetId].usage;
  assert.equal(usage.reportedTokens, 17);
  assert.equal(usage.providerEstimateUsd, 0.0012);
  assert.equal(usage.tokensComplete, true);
  assert.equal(usage.costComplete, true);
  const receipt = source.items.find(item => item.deliveryId === first.jobId);
  assert.equal(receipt.budgetSummary.providerEstimateUsd, 0.0012);
  assert.equal(receipt.budgetSummary.reportedTokens, 17);
  assert.match(source.queue[0]?.text || receipt.pendingReply?.text, /provider estimates, not invoices/);
  const { conversationMarkdown } = require('../src/conversation-export.cjs');
  assert.match(conversationMarkdown(source), /later review is excluded/);
  assert.match(conversationMarkdown(source), /0\.0012/);
  incomplete = true; worker.connection = 'disconnected';
  const second = agents.delegate(primary, source, worker.agentId, 'Produce another fixture output.');
  const budget = agents.budgets.forJob(work.delegation);
  agents.budgets.update({ jobId: second.jobId, expectedVersion: budget.version,
    limitMinutes: 120, limitTokens: 100, resume: false });
  worker.connection = 'ready'; agents.pump();
  await until(() => budget.state === 'paused' && !worker.busy && !agents.budgets.operations.size);
  assert.equal(work.delegation.delivered, false, 'missing usage holds the unfinished assignment rather than retrying it');
  assert.equal(agents.budgets.snapshot()[budget.id].usage.reportedTokens, null);
  assert.equal(agents.budgets.snapshot()[budget.id].usage.providerEstimateUsd, null);
  assert.equal(runs, 2);
  assert.equal(worker.client.calls.filter(call => call.method === 'turn/start').length, 0, 'a metering failure cannot switch to another billing route');
  await agents.stop(second.jobId);
});

test('Codex live usage stops at a reported limit without double-counting cached input or later reports', async t => {
  const { agents, primary, addWorker } = await setup(t);
  const worker = await addWorker('Token builder'), source = primary.create(); source.queuePaused = true;
  worker.connection = 'disconnected';
  const accepted = agents.delegate(primary, source, worker.agentId, 'Build within the reported limit.');
  const work = worker.session(accepted.sessionId), budget = agents.budgets.forJob(work.delegation);
  agents.budgets.update({ jobId: accepted.jobId, expectedVersion: budget.version, limitMinutes: 120, limitTokens: 100, resume: false });
  worker.connection = 'ready'; agents.pump();
  await until(() => worker.activeTurns.has(work.id));
  const report = { method: 'thread/tokenUsage/updated', params: { threadId: work.threadId, turnId: work.turnId,
    tokenUsage: { total: { inputTokens: 90, cachedInputTokens: 30, outputTokens: 10 },
      last: { inputTokens: 90, cachedInputTokens: 30, outputTokens: 10 } } } };
  worker.notification(report); worker.notification(report);
  await until(() => budget.state === 'paused' && !worker.busy && !agents.budgets.operations.size);
  const usage = agents.budgets.snapshot()[budget.id].usage;
  assert.equal(usage.reportedTokens, 100);
  assert.equal(usage.attempts, 1);
  assert.equal(usage.tokensComplete, false, 'interrupted usage stays a known lower bound');
  assert.equal(usage.providerEstimateUsd, null);
  assert.equal(work.delegation.delivered, false);
  await agents.stop(accepted.jobId);
});

test('a bot answers foreground chat while its separate assignment remains active', async t => {
  const { agents, primary, add } = await setup(t);
  const bot = await add('Builder'), chat = agents.conversation(bot, true), owner = primary.create();
  const accepted = agents.delegate(primary, owner, bot.agentId, 'Build the requested game');
  const execution = agents.owner(accepted.sessionId), work = execution.session(accepted.sessionId);
  await until(() => execution.activeTurns.has(work.id));
  assert.notEqual(execution, bot);
  assert.equal(agents.conversation(bot).id, chat.id);
  assert.equal(bot.busy, null);
  await bot.send({ id: chat.id, text: 'Are apples red?', mode: 'terra-light', task: 'off' });
  assert.ok(bot.activeTurns.has(chat.id));
  assert.ok(execution.activeTurns.has(work.id));
  assert.equal(agents.backgroundSlots.size, 1, 'the direct question uses no background slot');
  const snapshot = agents.snapshot();
  assert.equal(snapshot.agentStates[bot.agentId].conversationId, chat.id);
  assert.equal(snapshot.executionStates[bot.agentId].conversationId, work.id);
  await agents.stop(chat.id);
  assert.ok(execution.activeTurns.has(work.id), 'stopping chat does not stop an externally owned assignment');
  await until(() => !bot.busy);
  await agents.stop(accepted.jobId);
  await until(() => !execution.busy);
  assert.equal(owner.items.find(item => item.deliveryId === accepted.jobId).status, 'cancelled');
});

test('a window reported full pauses accepted work without consuming an attempt, while direct chat remains available', async t => {
  const { agents, primary, addWorker } = await setup(t);
  const worker = await addWorker('Builder'), bot = agents.controller(worker.agentId);
  const source = primary.create(), chat = agents.conversation(bot, true);
  primary.codexUsage({ secondary: { usedPercent: 100, resetsAt: Math.floor(Date.now() / 1000) + 3600 } });
  primary.runnerRecoverySafe = true;
  const accepted = agents.delegate(primary, source, worker.agentId, 'Build the game');
  const work = worker.session(accepted.sessionId);
  assert.equal(work.delegation.state, 'queued');
  assert.equal(work.delegation.executionAttempts, 0);
  assert.match(work.delegation.quotaPause.reason, /^Background work paused: ChatGPT/);
  const listed = agents.tool(primary, source, 'agents_list', {}).find(bot => bot.id === 'main').ownedJobs;
  assert.equal(listed[0].state, 'paused');
  assert.match(listed[0].error, /^Background work paused: ChatGPT/);
  assert.equal(worker.client.calls.some(call => call.method === 'turn/start'), false);
  await bot.send({ id: chat.id, text: 'A direct question', mode: 'terra-light', task: 'off' });
  assert.ok(bot.activeTurns.has(chat.id));
  assert.equal(agents.backgroundSlots.size, 0);
});

test('native Claude allowance admission holds workers before inference at a full window, preserves direct chat and resumes when it frees up', async t => {
  const { agents, primary, add, addWorker } = await setup(t);
  primary.data.settings.claudeEnabled = true;
  primary.claude.status = { installed: true, loggedIn: true, authMethod: 'claude.ai', email: 'fixture@invalid', subscriptionType: 'max' };
  primary.claude.authVerified = true;
  primary.claude.models = [{ id: 'claude-cli:sonnet', model: 'sonnet', label: 'Sonnet fixture', provider: 'claude-cli',
    effort: null, rank: 35, worker: true, router: true, images: true }];
  let lookups = 0, runs = 0, percent = 100;
  primary.claude.readUsage = async () => {
    lookups++;
    return { rate_limits_available: true, rate_limits: {
      seven_day: { utilization: percent, resets_at: new Date(Date.now() + 3600000).toISOString() },
    } };
  };
  const worker = await addWorker('Native quota builder');
  agents.profile(worker.agentId).mode = worker.data.settings.mode = 'claude-cli:sonnet';
  worker.claude.status = { ...primary.claude.status }; worker.claude.models = primary.claude.models;
  worker.claude.run = async () => { runs++; return { result: 'Fixture output; no game verification performed.' }; };
  const source = primary.create(); source.queuePaused = true;
  const accepted = agents.delegate(primary, source, worker.agentId, 'Build within the native allowance.');
  const work = worker.session(accepted.sessionId);
  await until(() => !!work.quotaWaiting);
  assert.equal(runs, 0);
  assert.equal(agents.budgets.snapshot()[work.delegation.budgetId].usage.attempts, 0);
  assert.match(work.quotaWaiting.reason, /Claude Code.*100%/);
  assert.equal(lookups, 1);
  assert.equal(primary.limits.backgroundGuard('claude-cli', 100, 'sonnet', primary.claude.accountKey()).usedPercent, 100);
  assert.equal(readSessionData(primary.filename).providerQuotas['claude-cli'].seven_day.usedPercent, 100);
  const bot = await add('Direct chat');
  const chat = agents.conversation(bot, true, primary.data.settings.workspace);
  await bot.send({ id: chat.id, text: 'A direct question', mode: 'terra-light', task: 'off' });
  assert.ok(bot.activeTurns.has(chat.id));
  assert.equal(lookups, 1, 'direct chat never waits for a native allowance lookup');
  percent = 20;
  agents.quotaWake({ provider: 'claude-cli', until: Date.now() + 25 });
  await until(() => work.delegation.delivered);
  assert.equal(runs, 1);
  const afterFirst = lookups;
  percent = 100;
  worker.claude.onUsageChange();
  const next = agents.delegate(primary, source, worker.agentId, 'Continue after a later allowance refresh.');
  const nextWork = worker.session(next.sessionId);
  await until(() => !!nextWork.quotaWaiting || !!nextWork.delegation.quotaPause);
  percent = 20;
  agents.quotaWake({ provider: 'claude-cli', until: Date.now() + 25 });
  await until(() => nextWork.delegation.delivered);
  assert.equal(runs, 2);
  assert.ok(lookups > afterFirst, 'a held native job refreshes metadata without spending model attempts while waiting');
});

test('native Claude quota lookups coalesce, invalidate on native usage and reject late replies after cancellation or account changes', async t => {
  const { agents, primary, addWorker } = await setup(t);
  primary.data.settings.claudeEnabled = true;
  primary.claude.status = { installed: true, loggedIn: true, authMethod: 'claude.ai', email: 'fixture@invalid', subscriptionType: 'max' };
  primary.claude.authVerified = true;
  const worker = await addWorker('Native admission');
  const session = agents.conversation(worker, true, primary.data.settings.workspace);
  session.agentReplyActive = true;
  let release, lookups = 0;
  primary.claude.readUsage = () => { lookups++; return new Promise(resolve => { release = resolve; }); };
  const report = { rate_limits_available: true, rate_limits: { seven_day: { utilization: 93, resets_at: null } } };
  const first = agents.refreshClaudeQuota(), second = agents.refreshClaudeQuota();
  assert.equal(first, second);
  release(report); await first;
  assert.equal(lookups, 1);
  worker.claude.onUsageChange();
  const third = agents.refreshClaudeQuota();
  assert.equal(lookups, 2);
  const originalAccount = primary.claude.accountKey();
  primary.claude.status.email = 'different-fixture@invalid';
  release(report); await third;
  assert.equal(primary.limits.backgroundGuard('claude-cli', 90, 'sonnet', primary.claude.accountKey()), null);
  assert.equal(primary.limits.backgroundGuard('claude-cli', 90, 'sonnet', originalAccount).usedPercent, 93);
  const stopped = agents.acquire(worker, session, { provider: 'claude-cli', model: 'sonnet' });
  assert.equal(lookups, 3);
  primary.claude.status.email = 'another-fixture@invalid';
  release(report);
  assert.match((await stopped).blocked, /sign-in changed/);
  const cancelled = agents.acquire(worker, session, { provider: 'claude-cli', model: 'sonnet' });
  assert.equal(lookups, 4);
  worker.stopping.add(session.id);
  release({ rate_limits_available: false });
  assert.deepEqual(await cancelled, { stopped: true });
  assert.equal(worker.client.calls.some(call => call.method === 'turn/start'), false);
});

test('a quota update during preparation holds the provider submission and Stop cancels its wait', async t => {
  const { agents, primary, addWorker } = await setup(t);
  const worker = await addWorker('Builder'), source = primary.create();
  let release, preparing = false;
  const ready = worker.readyToStart.bind(worker);
  worker.readyToStart = session => {
    if (preparing) return ready(session);
    preparing = true;
    return new Promise(resolve => { release = resolve; });
  };
  const accepted = agents.delegate(primary, source, worker.agentId, 'Build the game');
  const work = worker.session(accepted.sessionId);
  await until(() => preparing);
  primary.codexUsage({ primary: { usedPercent: 100, resetsAt: Math.floor(Date.now() / 1000) + 3600 } });
  primary.changed();
  release(null);
  await until(() => !!work.quotaWaiting && agents.backgroundSlots.size === 0);
  assert.equal(worker.client.calls.some(call => call.method === 'turn/start'), false);
  assert.equal(agents.backgroundSlots.size, 0);
  await agents.stop(accepted.jobId);
  await until(() => !worker.busy);
  assert.equal(agents.capacityWaits.size, 0);
  assert.equal(worker.client.calls.some(call => call.method === 'turn/start'), false);
  assert.equal(work.delegation.cancelled, true);
});

test('an exhausted provider keeps background work for review rather than failing over to another account', async t => {
  const { agents, primary, addWorker } = await setup(t);
  const worker = await addWorker('Builder'), source = primary.create();
  const accepted = agents.delegate(primary, source, worker.agentId, 'Build the game');
  const work = worker.session(accepted.sessionId);
  await until(() => !!work.turnId);
  worker.lastSends.set(work.id, { clientId: work.submission.messageId, text: 'Build the game', images: [], task: 'on' });
  worker.notification({ method: 'turn/completed', params: { threadId: work.threadId, turn: {
    id: work.turnId, status: 'failed', error: { message: 'Usage exhausted.', codexErrorInfo: 'usageLimitExceeded' },
  } } });
  await until(() => !worker.busy);
  assert.equal(work.delegation.state, 'interrupted');
  assert.equal(work.delegation.delivered, false);
  assert.equal(work.queuePaused, true);
  assert.match(work.delegation.error, /paused for review/);
  assert.equal(work.queue?.some(message => message.failover) || false, false);
  assert.equal(worker.client.calls.filter(call => call.method === 'turn/start').length, 1);
  assert.equal(source.items.some(item => item.type === 'agentResult'), false);
  // 2026-11-14: it stayed paused forever, and the bot that assigned it waited with no end. While the limit lasts it waits;
  // once the limit has passed it continues in the same chat.
  agents.pump();
  assert.equal(worker.client.calls.filter(call => call.method === 'turn/start').length, 1, 'no new turn while the limit lasts');
  worker.limits.clear('codex');
  agents.pump();
  await until(() => worker.client.calls.filter(call => call.method === 'turn/start').length === 2);
  assert.deepEqual([work.delegation.state, work.queuePaused, work.error, work.delegation.limitResume], ['running', false, null, undefined]);
  assert.match(worker.client.calls.filter(call => call.method === 'turn/start').at(-1).params.input[0].text, /usage limit .* has reset/);
});

// A restart turned a job the limit had stopped into a restart review and forgot the limit, so it never continued.
test('a job a usage limit stopped stays that way across a restart and continues once the limit passes', async t => {
  const { agents, primary, addWorker, factory, workspace } = await setup(t);
  const worker = await addWorker('Builder'), source = primary.create();
  const accepted = agents.delegate(primary, source, worker.agentId, 'Build the game');
  const work = worker.session(accepted.sessionId);
  await until(() => !!work.turnId);
  worker.lastSends.set(work.id, { clientId: work.submission.messageId, text: 'Build the game', images: [], task: 'on' });
  worker.notification({ method: 'turn/completed', params: { threadId: work.threadId, turn: {
    id: work.turnId, status: 'failed', error: { message: 'Usage exhausted.', codexErrorInfo: 'usageLimitExceeded' } } } });
  await until(() => !worker.busy && work.delegation.state === 'interrupted');
  agents.budgets.refresh(); // the time lease ends once the bot is idle, as the running app does on its next update
  primary.runnerRecoverySafe = true;
  primary.save(); worker.save();
  const root = factory(primary.filename, workspace);
  root.runnerRecoverySafe = true;
  await root.initialize();
  const restored = new Agents(root, async () => {}, factory);
  t.after(() => { restored.closing = true; clearTimeout(restored.quotaTimer); for (const c of restored.allControllers()) c.close(); });
  await restored.initialize();
  const execution = restored.owner(accepted.sessionId), job = execution.session(accepted.sessionId).delegation;
  assert.deepEqual([job.state, job.recovery, job.limitResume?.provider, /usage limit/.test(job.error)], ['interrupted', undefined, 'codex', true]);
  execution.limits.clear('codex');
  restored.pump();
  await until(() => execution.client.calls.some(call => call.method === 'turn/start'));
  assert.equal(job.state, 'running');
});

// 2026-11-14: a bot that hit a usage limit while answering other bots' reports kept them paused until the user typed.
test('reports queued behind a usage limit run once the limit passes, and a Stop keeps them paused', async t => {
  const { agents, addWorker } = await setup(t);
  const worker = await addWorker('Coordinator');
  const turns = () => worker.client.calls.filter(call => call.method === 'turn/start').length;
  const limit = () => {
    const session = worker.create();
    session.queue = [{ id: randomUUID(), text: 'Result from agent "Lead". Status: completed', images: [], mode: worker.data.settings.mode, task: 'off', agentReply: true }];
    worker.lastSends.set(session.id, { clientId: 'reply', agentReply: true });
    worker.providerOutcome(session, 'codex', null, 'reply', { status: 'failed', error: 'Usage exhausted.', limit: { until: null, reason: 'Usage exhausted.' } });
    return session;
  };
  const session = limit();
  assert.deepEqual([session.queuePaused, /paused for review/.test(session.error)], [true, true]);
  const before = turns();
  agents.pump();
  assert.equal(turns(), before, 'the reports wait while the limit lasts');
  worker.limits.clear('codex');
  agents.pump();
  await until(() => turns() === before + 1);
  assert.deepEqual([session.queuePaused, session.error, session.limitResume], [false, null, undefined]);
  await until(() => !!session.turnId);
  worker.notification({ method: 'turn/completed', params: { threadId: session.threadId, turn: { id: session.turnId, status: 'completed' } } });
  await until(() => !worker.busy);

  const stopped = limit();
  await agents.stop(stopped.id);
  worker.limits.clear('codex');
  const after = turns();
  agents.pump();
  assert.deepEqual([stopped.queuePaused, stopped.limitResume, turns()], [true, undefined, after], 'a Stop is not undone when the limit passes');
});

// 2026-11-14: job budgets were never deleted (1,534 for the user, re-encoded on every Hub save).
test('a restart drops the budgets of returned jobs and keeps paused ones and any still referenced', async t => {
  const { agents, primary, addWorker, factory, workspace } = await setup(t);
  const worker = await addWorker('Builder'), owner = primary.create();
  const done = agents.delegate(primary, owner, worker.agentId, 'Build it');
  const chat = worker.session(done.sessionId);
  await until(() => worker.activeTurns.has(chat.id));
  complete(worker, chat, 'Built.');
  await until(() => chat.delegation.delivered);
  const returned = chat.delegation.budgetId;
  const receipt = owner.items.find(item => item.deliveryId === done.jobId);
  assert.ok(receipt.budgetSummary, 'the returned job keeps its usage in its result');
  const fake = id => ({ ...structuredClone(agents.budgets.records[returned]), id, activeSince: null });
  Object.assign(agents.budgets.records, { orphan: fake('orphan'), 'hub-ref': fake('hub-ref'), held: { ...fake('held'), state: 'paused', reason: 'Review it.' } });
  await until(() => primary.busy === owner.id && !!owner.turnId);
  complete(primary, owner, 'Reported.'); // the Hub answers the report
  await until(() => !primary.busy);
  agents.budgets.refresh(); // its time lease ends once idle
  // A later delegation from this chat would still inherit its hubRequest's budget.
  owner.hubRequest = { id: 'r', text: 'Build it', budgetId: 'hub-ref' };
  primary.save(); worker.save();
  const root = factory(primary.filename, workspace);
  await root.initialize();
  const restored = new Agents(root, async () => {}, factory);
  t.after(() => { restored.closing = true; clearTimeout(restored.quotaTimer); for (const c of restored.allControllers()) c.close(); });
  await restored.initialize();
  assert.deepEqual(Object.keys(restored.budgets.records).sort(), ['held', 'hub-ref']);
  assert.deepEqual(Object.keys(root.data.jobBudgets).sort(), ['held', 'hub-ref'], 'the prune is saved');
  assert.ok(restored.owner(owner.id).session(owner.id).items.find(item => item.deliveryId === done.jobId).budgetSummary);
});

test('queued quota holds survive restart and Stop without submitting a provider turn', async t => {
  const { agents, primary, addWorker, factory, workspace } = await setup(t);
  const worker = await addWorker('Builder'), source = primary.create();
  primary.runnerRecoverySafe = true;
  primary.codexUsage({ secondary: { usedPercent: 100, resetsAt: Math.floor(Date.now() / 1000) + 3600 } });
  const accepted = agents.delegate(primary, source, worker.agentId, 'Build the game');
  primary.save(); worker.save();
  const root = factory(primary.filename, workspace);
  root.runnerRecoverySafe = true;
  await root.initialize();
  const restored = new Agents(root, async () => {}, factory);
  t.after(() => { restored.closing = true; clearTimeout(restored.quotaTimer); for (const c of restored.allControllers()) c.close(); });
  await restored.initialize();
  const execution = restored.owner(accepted.sessionId), work = execution.session(accepted.sessionId);
  assert.equal(work.delegation.state, 'queued');
  assert.equal(work.delegation.executionAttempts, 0);
  assert.deepEqual([work.delegation.quotaPause.provider, /ChatGPT/.test(work.delegation.quotaPause.reason)], ['codex', true]);
  await restored.stop(accepted.jobId);
  assert.equal(work.delegation.cancelled, true);
  assert.equal(work.delegation.delivered, true);
  assert.equal(execution.client.calls.some(call => call.method === 'turn/start'), false);
});

test('a background routing limit does not spend another provider account', async t => {
  const { agents, primary, addWorker } = await setup(t);
  const worker = await addWorker('Builder'), source = primary.create();
  agents.profile(worker.agentId).mode = 'auto';
  agents.sync(worker);
  let calls = 0;
  worker.smartRouter.choose = async () => {
    calls++;
    throw Object.assign(new Error('Router allowance exhausted.'), {
      limitProvider: 'codex', limit: { until: null, reason: 'Router allowance exhausted.' },
    });
  };
  const accepted = agents.delegate(primary, source, worker.agentId, 'Build the game');
  const work = worker.session(accepted.sessionId);
  await until(() => !worker.busy && work.delegation.state === 'interrupted');
  assert.equal(calls, 1);
  assert.equal(work.delegation.delivered, false);
  assert.match(work.delegation.error, /paused for review/);
  assert.equal(worker.client.calls.some(call => call.method === 'turn/start'), false);
});

test('Auto waits on a known allowance limit before routing and resumes after the limit clears', async t => {
  const { agents, primary, addWorker } = await setup(t);
  const worker = await addWorker('Builder'), source = primary.create();
  agents.profile(worker.agentId).mode = 'auto';
  agents.sync(worker);
  let calls = 0;
  worker.smartRouter.choose = async () => {
    calls++;
    return { ...worker.resolveWorker('terra-light'), source: 'model' };
  };
  primary.limits.mark('codex', { until: Date.now() + 60000 });
  const accepted = agents.delegate(primary, source, worker.agentId, 'Build the game');
  const work = worker.session(accepted.sessionId);
  assert.match(work.delegation.quotaPause.reason, /usage limit/);
  assert.equal(calls, 0);
  primary.limits.clear('codex'); primary.changed();
  await until(() => worker.activeTurns.has(work.id));
  assert.equal(calls, 1);
  assert.equal(work.delegation.quotaPause, undefined);
});

test('a reported reset wakes a queued quota hold without a UI action', async t => {
  const { agents, primary, addWorker } = await setup(t);
  const worker = await addWorker('Builder'), source = primary.create();
  primary.codexUsage({ secondary: { usedPercent: 100, resetsAt: (Date.now() + 400) / 1000 } });
  const accepted = agents.delegate(primary, source, worker.agentId, 'Build the game');
  const work = worker.session(accepted.sessionId);
  assert.ok(work.delegation.quotaPause);
  assert.equal(worker.client.calls.some(call => call.method === 'turn/start'), false);
  await until(() => worker.activeTurns.has(work.id));
  assert.equal(work.delegation.quotaPause, undefined);
  assert.equal(worker.client.calls.filter(call => call.method === 'turn/start').length, 1);
});

test('a quota hold without a reported reset is rechecked instead of waiting forever', async t => {
  const { agents, primary, addWorker } = await setup(t);
  const { UNKNOWN_RESET_MS } = require('../src/providers/limits.cjs');
  const worker = await addWorker('Builder'), source = primary.create();
  primary.codexUsage({ secondary: { usedPercent: 100 } });
  const accepted = agents.delegate(primary, source, worker.agentId, 'Build the game');
  const work = worker.session(accepted.sessionId);
  assert.ok(work.delegation.quotaPause);
  assert.ok(agents.quotaWakeAt > Date.now() + UNKNOWN_RESET_MS - 60000, 'a recheck is scheduled');
  // The retry time arrives.
  for (const limits of new Set([primary.limits, worker.limits]))
    if (limits.store.codex)
      limits.store.codex.until = Date.now() - 1;
  const call = primary.client.call.bind(primary.client);
  primary.client.call = async (method, params) => method === 'account/rateLimits/read'
    ? (call(method, params), { rateLimits: { secondary: { usedPercent: 20 } } }) : call(method, params);
  clearTimeout(agents.quotaTimer);
  agents.quotaWoke();
  await until(() => worker.activeTurns.has(work.id));
  assert.equal(work.delegation.quotaPause, undefined);
  assert.ok(primary.client.calls.some(entry => entry.method === 'account/rateLimits/read'));
});

test('execution contexts survive restart without becoming additional sidebar bots', async t => {
  const { agents, primary, add, factory, workspace } = await setup(t);
  const bot = await add('Builder'), owner = primary.create();
  const accepted = agents.delegate(primary, owner, bot.agentId, 'Inspect the project');
  const execution = agents.owner(accepted.sessionId);
  await agents.initializing.get(execution);
  execution.save(); primary.save();
  const root = factory(primary.filename, workspace), restored = new Agents(root, async () => {}, factory);
  t.after(() => { restored.closing = true; for (const c of restored.allControllers()) c.close(); });
  assert.equal(root.data.agents.length, 1);
  assert.equal(restored.controllers.size, 2);
  assert.equal(restored.executions.size, 1);
  assert.equal(restored.owner(accepted.sessionId).executionContext, true);
  assert.equal(restored.snapshot().agents.length, 2);
  assert.equal(restored.owner(accepted.sessionId).session(accepted.sessionId).delegation.delivered, false);
});

test('failed execution registration retries an empty store but never rewrites unregistered history', async t => {
  const { agents, primary, add, directory } = await setup(t);
  const bot = await add('Builder'), saved = primary.save.bind(primary);
  primary.save = () => { throw new Error('Registry save failure'); };
  assert.throws(() => agents.execution(bot.agentId), /Registry save failure/);
  assert.equal(agents.executions.has(bot.agentId), false);
  primary.save = saved;
  const execution = agents.execution(bot.agentId);
  await agents.initializeController(execution);
  assert.deepEqual(primary.data.workerContexts, [bot.agentId]);
  const other = await add('Reviewer');
  const file = path.join(directory, 'workers', other.agentId, 'sessions.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const original = JSON.stringify({ sessions: [{ id: randomUUID(), items: [{ text: 'Retained original evidence.' }] }] });
  fs.writeFileSync(file, original);
  assert.throws(() => agents.execution(other.agentId), /unregistered.*retained for review/);
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.equal(agents.executions.has(other.agentId), false);
  assert.deepEqual(primary.data.workerContexts, [bot.agentId]);
});

test('a background reply waits in the public inbox without occupying foreground chat capacity', async t => {
  const { agents, primary, add, addWorker } = await setup(t);
  const builder = await addWorker('Builder'), other = await addWorker('Other'), reviewer = await add('Reviewer');
  const source = primary.create(), owner = agents.conversation(reviewer, true);
  await start(primary, source);
  const accepted = agents.delegate(primary, source, builder.agentId, 'Build the artifact');
  agents.delegate(primary, source, other.agentId, 'Independent inspection');
  await until(() => builder.activeTurns.size && other.activeTurns.size);
  agents.tool(primary, source, 'agent_transfer_owner', {
    jobId: accepted.jobId, agentId: reviewer.agentId, expectedOwnerVersion: 1, handoffId: 'public-review',
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(reviewer.busy, null);
  assert.ok(owner.queue.some(message => message.agentMail?.handoff));
  await reviewer.send({ id: owner.id, text: 'A quick question', mode: 'terra-light', task: 'off' });
  assert.ok(reviewer.activeTurns.has(owner.id));
  assert.equal(agents.backgroundSlots.size, 2);
  complete(reviewer, owner, 'A quick answer.');
  await until(() => !reviewer.busy);
  assert.equal(reviewer.client.calls.filter(call => call.method === 'turn/start').length, 1);
  complete(builder, builder.session(accepted.sessionId), 'Built artifact.');
  await until(() => reviewer.activeTurns.has(owner.id));
  assert.ok(owner.items.some(item => item.type === 'agentResult' && item.deliveryId === accepted.jobId));
  assert.equal(other.activeTurns.size, 1);
});

test('job details updates stay within the selected background assignment and deduplicate retries', async t => {
  const { agents, primary, addWorker } = await setup(t);
  const worker = await addWorker('Builder'), source = primary.create();
  worker.connection = 'disconnected';
  const accepted = agents.delegate(primary, source, worker.agentId, 'Build the game');
  const args = { jobId: accepted.jobId, expectedRevision: 1, amendmentId: 'details-update', text: 'Use keyboard controls.' };
  const result = agents.reviseUserJob(args);
  assert.equal(result.status, 'received');
  assert.equal(worker.session(accepted.sessionId).delegation.revision, 2);
  assert.equal(agents.reviseUserJob(args).duplicate, true);
  assert.equal(worker.session(accepted.sessionId).queue?.length || 0, 0);
  assert.equal(worker.session(accepted.sessionId).items.filter(item => item.amendment).length, 1);
  assert.throws(() => agents.reviseUserJob({ ...args, amendmentId: 'stale', text: 'Use a mouse instead.' }), /changed/);
  assert.equal(worker.session(accepted.sessionId).queue?.length || 0, 0);
  assert.equal(agents.controller(worker.agentId).busy, null);
});

test('queued assignment changes persist once and become Applied only when the provider accepts them', async t => {
  const { agents, primary, workspace, addWorker } = await setup(t);
  const worker = await addWorker('Builder'), source = primary.create(workspace, 'workspace-write');
  await start(primary, source);
  const chat = agents.conversation(worker, true);
  await start(worker, chat);
  const originalTurn = chat.turnId;
  primary.isCoordinator = () => true;
  const original = { id: 'original-user-request', text: 'Build the requested game.' };
  const accepted = agents.delegate(primary, source, worker.agentId, 'Preserve the requested scope.', [], original);
  primary.isCoordinator = () => false;
  const args = { jobId: accepted.jobId, expectedRevision: 1, amendmentId: 'blue-theme', text: 'Use a blue background.' };
  assert.equal(agents.tool(primary, source, 'agent_revise', args).status, 'received');
  const job = chat.delegationQueue[0];
  assert.equal(job.amendments[0].state, 'received');
  assert.equal(agents.tool(primary, source, 'agent_revise', args).duplicate, true);
  assert.throws(() => agents.tool(primary, source, 'agent_revise', { ...args, text: 'Different content.' }), /different change/);
  assert.throws(() => agents.tool(primary, source, 'agent_revise', { ...args, amendmentId: 'stale' }), /Refresh its revision/);
  assert.equal(chat.turnId, originalTurn);
  assert.equal(readSessionData(worker.filename).sessions[0].delegationQueue[0].revision, 2);
  complete(worker, chat, 'Unrelated foreground task finished.');
  await until(() => chat.delegation?.id === accepted.jobId && chat.turnId && chat.turnId !== originalTurn);
  assert.equal(chat.delegation.amendments[0].state, 'applied');
  assert.equal(chat.delegation.originalRequest.text, original.text);
  assert.match(worker.client.calls.filter(call => call.method === 'turn/start').at(-1).params.input[0].text, /Use a blue background/);
  source.queuePaused = true;
  complete(worker, chat, 'Built the blue game.');
  await until(() => chat.delegation.delivered);
  assert.match(source.queue.find(message => message.agentResult).agentResult.request.text, /Build the requested game[\s\S]*Use a blue background/);
  assert.equal(source.items.find(item => item.type === 'agentResult').amendments[0].state, 'applied');
});

test('native steering acknowledges a revision without restarting the worker', async t => {
  const { agents, primary, workspace, addWorker } = await setup(t);
  const worker = await addWorker('Builder'), source = primary.create(workspace, 'workspace-write');
  await start(primary, source);
  const accepted = agents.delegate(primary, source, worker.agentId, 'Build the requested game.');
  const chat = agents.conversation(worker);
  await until(() => worker.activeTurns.size);
  const call = worker.client.call.bind(worker.client);
  let acknowledge;
  worker.client.call = (method, params) => method === 'turn/steer' ? new Promise(resolve => { acknowledge = resolve; }) : call(method, params);
  const args = { jobId: accepted.jobId, expectedRevision: 1, amendmentId: 'jump-change', text: 'Make jumps higher.' };
  assert.equal(agents.tool(primary, source, 'agent_revise', args).status, 'received');
  assert.equal(chat.delegation.amendments[0].state, 'received');
  assert.throws(() => agents.tool(worker, chat, 'agent_delegate', { agentId: 'main', task: 'Start old-scope work.' }), /accepted assignment change/);
  acknowledge({});
  await until(() => chat.delegation.amendments[0].state === 'applied');
  assert.equal(chat.delegation.state, 'running');
  assert.equal(chat.submission.assignmentRevision, 2);
  assert.equal(worker.client.calls.filter(call => call.method === 'turn/start').length, 1);
  assert.equal(agents.tool(primary, source, 'agent_revise', args).status, 'applied');
});

test('an uncertain steering acknowledgement leaves the change Received and blocks automatic replacement', async t => {
  const { agents, primary, workspace, addWorker } = await setup(t);
  const worker = await addWorker('Builder'), source = primary.create(workspace, 'workspace-write');
  await start(primary, source);
  const accepted = agents.delegate(primary, source, worker.agentId, 'Build once.');
  const chat = agents.conversation(worker);
  await until(() => worker.activeTurns.size);
  const call = worker.client.call.bind(worker.client);
  worker.client.call = (method, params) => method === 'turn/steer' ? Promise.reject(new Error('Steering acknowledgement timed out')) : call(method, params);
  agents.tool(primary, source, 'agent_revise', { jobId: accepted.jobId, expectedRevision: 1, amendmentId: 'uncertain-change', text: 'Use blue.' });
  await until(() => chat.delegation.state === 'revision-blocked');
  assert.equal(chat.delegation.amendments[0].state, 'received');
  assert.match(chat.delegation.revisionError, /timed out/);
  assert.equal(worker.client.calls.filter(call => call.method === 'turn/start').length, 1);
  source.queuePaused = true;
  await agents.stop(accepted.jobId);
  await until(() => chat.delegation.delivered);
  assert.equal(chat.delegation.cancelled, true);
});

test('replacement waits for the old turn to stop and preserves its evidence outside the revised report', async t => {
  const { agents, primary, workspace, addWorker } = await setup(t);
  const worker = await addWorker('Builder'), source = primary.create(workspace, 'workspace-write');
  await start(primary, source);
  const accepted = agents.delegate(primary, source, worker.agentId, 'Build the requested game.');
  const chat = agents.conversation(worker);
  await until(() => worker.activeTurns.size);
  chat.activeProvider = 'native:deepseek';
  const call = worker.client.call.bind(worker.client), oldTurn = chat.turnId;
  worker.client.call = (method, params) => method === 'turn/interrupt' ? Promise.resolve({}) : call(method, params);
  agents.tool(primary, source, 'agent_revise', { jobId: accepted.jobId, expectedRevision: 1, amendmentId: 'replacement', text: 'Use a blue background.' });
  await until(() => worker.stopping.has(chat.id));
  assert.equal(worker.client.calls.filter(call => call.method === 'turn/start').length, 1);
  assert.equal(chat.delegation.amendments[0].state, 'received');
  worker.notification({ method: 'item/completed', params: { threadId: chat.threadId, turnId: oldTurn, item: { id: 'old-evidence', type: 'agentMessage', phase: 'final_answer', text: 'Old incomplete red game.' } } });
  worker.notification({ method: 'turn/completed', params: { threadId: chat.threadId, turn: { id: oldTurn, status: 'interrupted' } } });
  await until(() => chat.turnId && chat.turnId !== oldTurn && worker.activeTurns.size);
  assert.equal(chat.delegation.amendments[0].state, 'applied');
  assert.ok(chat.items.some(item => item.id === 'old-evidence'));
  assert.equal(source.items.filter(item => item.type === 'agentResult').length, 0);
  source.queuePaused = true;
  complete(worker, chat, 'Revised blue game and verification evidence.');
  await until(() => chat.delegation.delivered);
  const report = source.items.find(item => item.type === 'agentResult');
  assert.match(report.text, /Revised blue game/);
  assert.doesNotMatch(report.text, /Old incomplete red game/);
  assert.equal(report.revision, 2);
});

test('revision replacement cancels old helpers and their late reports cannot restart the parent', async t => {
  const { agents, primary, workspace, addWorker } = await setup(t);
  const worker = await addWorker('Builder'), helper = await addWorker('Helper'), source = primary.create(workspace, 'workspace-write');
  await start(primary, source);
  const accepted = agents.delegate(primary, source, worker.agentId, 'Build with help.');
  const chat = agents.conversation(worker);
  await until(() => worker.activeTurns.size);
  agents.delegate(worker, chat, helper.agentId, 'Old revision helper task.');
  const child = agents.conversation(helper);
  await until(() => helper.activeTurns.size);
  const oldTurn = chat.turnId;
  agents.tool(primary, source, 'agent_revise', { jobId: accepted.jobId, expectedRevision: 1, amendmentId: 'replace-subtree', text: 'Change the game layout.' });
  await until(() => child.delegation.delivered && chat.turnId && chat.turnId !== oldTurn);
  assert.equal(child.delegation.cancelled, true);
  const receipt = chat.items.find(item => item.type === 'agentResult');
  assert.equal(receipt.superseded, true);
  assert.equal(receipt.pendingReply, undefined);
  assert.equal(chat.queue?.filter(message => message.agentReply).length || 0, 0);
  assert.equal(worker.client.calls.filter(call => call.method === 'turn/start').length, 2);
});

test('assignment revisions enforce ownership and roll back an unacknowledged save', async t => {
  const { agents, primary, workspace, addWorker } = await setup(t);
  const worker = await addWorker('Builder'), other = await addWorker('Other'), source = primary.create(workspace, 'workspace-write');
  await start(primary, source);
  const accepted = agents.delegate(primary, source, worker.agentId, 'Build once.');
  const chat = agents.conversation(worker), stranger = agents.conversation(other, true);
  await until(() => worker.activeTurns.size);
  await start(other, stranger);
  const args = { jobId: accepted.jobId, expectedRevision: 1, amendmentId: 'validated-change', text: 'Use blue.' };
  assert.throws(() => agents.tool(other, stranger, 'agent_revise', args), /Only the owner/);
  assert.throws(() => agents.tool(primary, source, 'agent_revise', { ...args, access: 'danger-full-access' }), /Invalid agent tool/);
  for (const invalid of [{ expectedRevision: 0 }, { expectedRevision: '1' }, { amendmentId: '../bad' }, { text: '' }, { text: 'x'.repeat(8001) }]) {
    assert.throws(() => agents.tool(primary, source, 'agent_revise', { ...args, ...invalid }), /stable amendmentId/);
  }
  const save = worker.save.bind(worker);
  worker.save = () => { if (chat.delegation.revision === 2) throw new Error('Revision disk failure'); return save(); };
  assert.throws(() => agents.tool(primary, source, 'agent_revise', args), /Revision disk failure/);
  worker.save = save;
  assert.equal(chat.delegation.revision, 1);
  assert.equal(chat.delegation.amendments, undefined);
  assert.equal(chat.delegation.state, 'running');
  assert.equal(agents.revisionOperations.size, 0);
  assert.equal(worker.client.calls.filter(call => call.method === 'turn/steer').length, 0);
});

test('Stop during revision replacement cannot restart the cancelled job', async t => {
  const { agents, primary, workspace, addWorker } = await setup(t);
  const worker = await addWorker('Builder'), source = primary.create(workspace, 'workspace-write');
  await start(primary, source);
  const accepted = agents.delegate(primary, source, worker.agentId, 'Build once.');
  const chat = agents.conversation(worker);
  await until(() => worker.activeTurns.size);
  chat.activeProvider = 'native:deepseek';
  const call = worker.client.call.bind(worker.client), oldTurn = chat.turnId;
  worker.client.call = (method, params) => method === 'turn/interrupt' ? Promise.resolve({}) : call(method, params);
  agents.tool(primary, source, 'agent_revise', { jobId: accepted.jobId, expectedRevision: 1, amendmentId: 'stop-race', text: 'Use blue.' });
  await until(() => worker.stopping.has(chat.id));
  source.queuePaused = true;
  await agents.stop(accepted.jobId);
  worker.notification({ method: 'turn/completed', params: { threadId: chat.threadId, turn: { id: oldTurn, status: 'interrupted' } } });
  await until(() => chat.delegation.delivered);
  agents.pump();
  assert.equal(chat.delegation.cancelled, true);
  assert.equal(chat.delegation.amendments[0].state, 'received');
  assert.equal(worker.client.calls.filter(call => call.method === 'turn/start').length, 1);
});

test('a replacement rejected before provider acceptance never claims its change was Applied', async t => {
  const { agents, primary, workspace, addWorker } = await setup(t);
  const worker = await addWorker('Builder'), source = primary.create(workspace, 'workspace-write');
  await start(primary, source);
  const accepted = agents.delegate(primary, source, worker.agentId, 'Build once.');
  const chat = agents.conversation(worker);
  await until(() => worker.activeTurns.size);
  chat.activeProvider = 'native:deepseek';
  const call = worker.client.call.bind(worker.client);
  worker.client.call = (method, params) => method === 'turn/start' ? Promise.reject(new Error('Provider refused replacement')) : call(method, params);
  source.queuePaused = true;
  agents.tool(primary, source, 'agent_revise', { jobId: accepted.jobId, expectedRevision: 1, amendmentId: 'rejected-change', text: 'Use blue.' });
  await until(() => chat.delegation.delivered);
  assert.equal(chat.delegation.amendments[0].state, 'received');
  const report = source.items.find(item => item.type === 'agentResult');
  assert.equal(report.status, 'failed');
  assert.match(report.error, /Provider refused replacement/);
  assert.equal(report.amendments[0].state, 'received');
});

test('revision changes invalidate earlier approvals and reject stale helper actions', async t => {
  const { agents, primary, workspace, addWorker } = await setup(t);
  const worker = await addWorker('Builder'), source = primary.create(workspace, 'workspace-write');
  await start(primary, source);
  const accepted = agents.delegate(primary, source, worker.agentId, 'Build once.');
  const chat = agents.conversation(worker);
  await until(() => worker.activeTurns.size);
  const request = { id: 'earlier-approval', method: 'item/commandExecution/requestApproval',
    params: { threadId: chat.threadId, turnId: chat.turnId, command: 'old-proposed-command' } };
  worker.serverRequest(request);
  assert.equal(worker.requests.get(request.id).assignment.revision, 1);
  const call = worker.client.call.bind(worker.client);
  worker.client.call = (method, params) => method === 'turn/interrupt' ? Promise.resolve({}) : call(method, params);
  agents.tool(primary, source, 'agent_revise', { jobId: accepted.jobId, expectedRevision: 1, amendmentId: 'invalidate-approval', text: 'Use blue.' });
  assert.throws(() => worker.answer(request.id, { decision: 'accept' }), /assignment changed/);
  assert.match(worker.client.responses.find(response => response.id === request.id).error, /earlier approval/);
  worker.serverRequest({ ...request, id: 'late-old-approval' });
  assert.equal(worker.requests.has('late-old-approval'), false);
  assert.match(worker.client.responses.find(response => response.id === 'late-old-approval').error, /no longer current/);
  await assert.rejects(worker.bridgeTool(chat.id, 'agent_create', { name: 'Stale child', instructions: '' }), /no active turn/);
  assert.equal(primary.data.agents.some(profile => profile.name === 'Stale child'), false);
});

test('Apply now consumes a direct queued correction atomically and retains its attached image', async t => {
  const { agents, primary, workspace, addWorker } = await setup(t);
  const worker = await addWorker('Builder'), source = primary.create(workspace, 'workspace-write');
  await start(primary, source);
  agents.delegate(primary, source, worker.agentId, 'Build the requested game.');
  const chat = agents.conversation(worker);
  await until(() => worker.activeTurns.size);
  const image = 'data:image/png;base64,aW1hZ2U=';
  await worker.send({ id: chat.id, text: 'Match this blue reference.', images: [image], mode: 'terra-light' });
  const message = chat.queue[0];
  assert.equal(message.assignmentRevision, 1);
  const save = worker.save.bind(worker);
  worker.save = () => { if (chat.delegation.revision === 2) throw new Error('Direct change disk failure'); return save(); };
  await assert.rejects(worker.queuedMessage(chat.id, message.id, 'steer'), /Direct change disk failure/);
  worker.save = save;
  assert.equal(chat.queue[0], message);
  assert.equal(chat.delegation.revision, 1);
  assert.equal(chat.delegation.images.length, 0);
  assert.equal(chat.items.filter(item => item.amendment).length, 0);
  const received = await worker.queuedMessage(chat.id, message.id, 'steer');
  assert.equal(received.status, 'received');
  await until(() => chat.delegation.amendments[0].state === 'applied');
  assert.equal(chat.queue.length, 0);
  assert.deepEqual(chat.delegation.images, [image]);
  assert.equal(chat.items.find(item => item.amendment).amendment.state, 'applied');
  assert.match(JSON.stringify(agents.readContext(source, { agentId: worker.agentId })), /Change applied, revision 2/);
  const steer = worker.client.calls.find(call => call.method === 'turn/steer');
  assert.deepEqual(steer.params.input.at(-1), { type: 'image', url: image });
  const saved = readSessionData(worker.filename).sessions[0];
  assert.equal(saved.queue.length, 0);
  assert.equal(saved.delegation.revision, 2);
});

test('a direct queued correction cannot overwrite a newer accepted revision', async t => {
  const { agents, primary, workspace, addWorker } = await setup(t);
  const worker = await addWorker('Builder'), source = primary.create(workspace, 'workspace-write');
  await start(primary, source);
  const accepted = agents.delegate(primary, source, worker.agentId, 'Build the requested game.');
  const chat = agents.conversation(worker);
  await until(() => worker.activeTurns.size);
  await worker.send({ id: chat.id, text: 'Change the layout.', mode: 'terra-light' });
  const message = chat.queue[0];
  agents.tool(primary, source, 'agent_revise', { jobId: accepted.jobId, expectedRevision: 1, amendmentId: 'newer-owner-change', text: 'Use blue.' });
  await until(() => chat.delegation.amendments[0].state === 'applied');
  await assert.rejects(worker.queuedMessage(chat.id, message.id, 'steer'), /Refresh its revision/);
  assert.equal(chat.queue[0], message);
  assert.equal(chat.delegation.revision, 2);
  assert.equal(chat.delegation.amendments.length, 1);
});

test('unconfirmed cleanup holds a replacement without marking the change Applied', async t => {
  const { agents, primary, workspace, addWorker } = await setup(t);
  const worker = await addWorker('Builder'), source = primary.create(workspace, 'workspace-write');
  await start(primary, source);
  const accepted = agents.delegate(primary, source, worker.agentId, 'Build once.');
  const chat = agents.conversation(worker);
  await until(() => worker.activeTurns.size);
  chat.activeProvider = 'native:deepseek';
  worker.data.executionBlock = { processId: 'unconfirmed-fixture-check' };
  agents.tool(primary, source, 'agent_revise', { jobId: accepted.jobId, expectedRevision: 1, amendmentId: 'cleanup-wait', text: 'Use blue.' });
  await until(() => !worker.busy && !agents.revisionOperations.size);
  agents.pump();
  assert.equal(chat.delegation.state, 'revising');
  assert.equal(chat.delegation.amendments[0].state, 'received');
  assert.equal(worker.client.calls.filter(call => call.method === 'turn/start').length, 1);
  delete worker.data.executionBlock;
});

test('a cancelled-result continuation can summarize but cannot regain write access or create work', async t => {
  const { agents, add } = await setup(t);
  const worker = await add('Requester', undefined, 'danger-full-access'), chat = agents.conversation(worker, true);
  await worker.send({ id: chat.id, text: 'The requested helper was cancelled. Summarize the outcome.', mode: 'terra-light', task: 'off', agentReply: true, agentReplyCancelled: true });
  assert.equal(worker.client.calls.filter(call => call.method === 'turn/start').at(-1).params.sandboxPolicy.type, 'readOnly');
  assert.equal(chat.access, 'danger-full-access', 'the user conversation access setting is retained');
  assert.throws(() => agents.tool(worker, chat, 'agent_create', { name: 'Unrequested replacement', instructions: '' }), /cancelled result/);
  assert.throws(() => agents.tool(worker, chat, 'agent_delegate', { agentId: 'main', task: 'Repeat cancelled work.' }), /cancelled result/);
  assert.ok(agents.tool(worker, chat, 'agents_list', {}).length);
  complete(worker, chat, 'Cancelled outcome recorded.');
  await until(() => !worker.busy);
  await worker.send({ id: chat.id, text: 'New user request.', mode: 'terra-light', task: 'off' });
  assert.equal(worker.client.calls.filter(call => call.method === 'turn/start').at(-1).params.sandboxPolicy.type, 'dangerFullAccess');
});

test('ownership handoffs keep one worker running and deliver its result only to the accepted owner', async t => {
  const { agents, primary, workspace, add, addWorker } = await setup(t);
  const worker = await addWorker('Builder'), next = await add('Reviewer');
  const source = primary.create(workspace, 'workspace-write');
  await start(primary, source);
  const owner = agents.conversation(next, true);
  await start(next, owner);
  const accepted = agents.delegate(primary, source, worker.agentId, 'Build the requested artifact.');
  const chat = agents.conversation(worker);
  await until(() => worker.activeTurns.size);
  const args = { jobId: accepted.jobId, agentId: next.agentId, handoffId: 'review-owner', expectedOwnerVersion: 1 };
  const result = agents.tool(primary, source, 'agent_transfer_owner', args);
  assert.equal(result.owner, owner.id);
  assert.equal(chat.delegation.source, source.id, 'original cancellation ancestry is retained');
  assert.equal(chat.delegation.owner, owner.id);
  assert.equal(agents.pendingDelegations(source.id), false);
  assert.equal(agents.pendingDelegations(owner.id), false);
  assert.equal(worker.client.calls.filter(call => call.method === 'turn/start').length, 1);
  assert.equal(agents.tool(primary, source, 'agent_transfer_owner', args).duplicate, true);
  assert.equal(chat.delegation.ownerChanges.length, 1);
  complete(worker, chat, 'Build and launch evidence.');
  await until(() => chat.delegation.delivered);
  assert.equal(owner.items.filter(item => item.type === 'agentResult').length, 1);
  assert.equal(source.items.filter(item => item.type === 'agentResult').length, 0);
  assert.match(owner.items.find(item => item.type === 'agentResult').text, /Build and launch evidence/);
  assert.equal(owner.queue.find(message => message.agentResult).agentResult.request.text, chat.delegation.task);
  chat.delegation.delivered = false; // Simulate receiver acknowledgement preceding the worker's final save.
  assert.throws(() => agents.tool(next, owner, 'agent_transfer_owner', {
    jobId: accepted.jobId, agentId: 'main', handoffId: 'after-result', expectedOwnerVersion: 2,
  }), /already received/);
  chat.delegation.delivered = true;
  assert.equal(next.busy, owner.id, 'unrelated foreground work is preserved');
});

test('a transferred job keeps both chats from deletion, and a lost owner chat holds it for review instead of blocking startup', async t => {
  const { agents, primary, workspace, factory, add, addWorker } = await setup(t);
  const worker = await addWorker('Builder'), next = await add('Reviewer');
  const source = primary.create(workspace, 'workspace-write');
  await start(primary, source);
  const owner = agents.conversation(next, true);
  const accepted = agents.delegate(primary, source, worker.agentId, 'Build the requested artifact.');
  await until(() => worker.activeTurns.size);
  agents.tool(primary, source, 'agent_transfer_owner', { jobId: accepted.jobId, agentId: next.agentId, handoffId: 'review-owner', expectedOwnerVersion: 1 });
  complete(primary, source, 'Handed over.');
  await until(() => !primary.busy);

  assert.throws(() => primary.deleteSession(source.id), /outstanding work/);
  assert.throws(() => next.deleteSession(owner.id), /outstanding work/);

  // Saved data from before the delete guard: the new owner chat is gone.
  next.data.sessions = next.data.sessions.filter(session => session.id !== owner.id);
  next.save();
  primary.save();
  const restarted = factory(primary.filename, workspace);
  await restarted.initialize();
  let reopened;
  t.after(async () => {
    if (!reopened) {
      restarted.close();
      return;
    }

    reopened.closing = true;
    await reopened.downloads.close();
    for (const c of reopened.allControllers()) c.close();
  });

  assert.doesNotThrow(() => { reopened = new Agents(restarted, async () => {}, factory); });
  const job = reopened.pendingJobs().find(record => record.job.id === accepted.jobId).job;
  assert.equal(job.state, 'interrupted');
  assert.match(job.error, /Review/);
});

test('assignment Stop preserves an older transferred subtree after its worker conversation is reused', async t => {
  const { agents, primary, add, addWorker } = await setup(t);
  const source = primary.create();
  await start(primary, source);
  const builder = await addWorker('Builder'), helper = await addWorker('Helper'), reviewer = await add('Reviewer');
  const receiver = agents.conversation(reviewer, true); receiver.queuePaused = true;
  const first = agents.delegate(primary, source, builder.agentId, 'First independent assignment.');
  const work = builder.session(first.sessionId);
  await until(() => builder.activeTurns.has(work.id));
  const oldChild = agents.delegate(builder, work, helper.agentId, 'Continue the first assignment under a new result owner.');
  const child = helper.session(oldChild.sessionId);
  await until(() => helper.activeTurns.has(child.id));
  agents.tool(builder, work, 'agent_transfer_owner', { jobId: oldChild.jobId, agentId: reviewer.agentId,
    handoffId: 'retain-old-helper', expectedOwnerVersion: 1 });
  complete(builder, work, 'My part of the first assignment is finished.');
  await until(() => work.delegation.delivered && !builder.busy);
  const second = agents.delegate(primary, source, builder.agentId, 'Second independent assignment.');
  assert.equal(second.sessionId, first.sessionId);
  await until(() => builder.activeTurns.has(work.id));
  await agents.stop(second.jobId);
  await until(() => work.delegation.delivered);
  assert.equal(work.delegation.cancelled, true);
  assert.equal(child.delegation.cancelled, undefined, 'the old helper is outside the selected assignment ancestry');
  assert.equal(child.delegation.owner, receiver.id);
  assert.equal(helper.activeTurns.has(child.id), true);
  await agents.stop(first.jobId);
  await until(() => child.delegation.delivered);
  assert.equal(child.delegation.cancelled, true, 'the original immutable ancestor still addresses the retained subtree');
  complete(primary, source);
});

test('a failed ownership commit preserves the old owner and a saved acceptance can be retried once', async t => {
  const { agents, primary, workspace, add, addWorker } = await setup(t);
  const worker = await addWorker('Builder'), next = await add('Reviewer');
  const source = primary.create(workspace, 'workspace-write');
  await start(primary, source);
  const owner = agents.conversation(next, true);
  owner.queuePaused = true;
  const accepted = agents.delegate(primary, source, worker.agentId, 'Build once.');
  await until(() => worker.activeTurns.size);
  const chat = agents.conversation(worker), save = worker.save.bind(worker);
  worker.save = () => { if (chat.delegation.owner === owner.id) throw new Error('Commit disk failure'); return save(); };
  const args = { jobId: accepted.jobId, agentId: next.agentId, handoffId: 'commit-retry', expectedOwnerVersion: 1 };
  assert.throws(() => agents.tool(primary, source, 'agent_transfer_owner', args), /Commit disk failure/);
  assert.equal(chat.delegation.owner, source.id);
  const saved = readSessionData(next.filename).sessions.find(session => session.id === owner.id);
  assert.equal(saved.items.find(item => item.handoff).handoff.state, 'accepted');
  assert.equal(saved.queue?.length || 0, 0, 'an uncommitted offer never wakes a model');
  assert.throws(() => agents.tool(primary, source, 'agent_transfer_owner', { ...args, agentId: 'main' }), /different offer/);
  worker.save = save;
  agents.tool(primary, source, 'agent_transfer_owner', args);
  assert.equal(chat.delegation.owner, owner.id);
  assert.equal(owner.items.filter(item => item.handoff).length, 1);
  assert.equal(owner.queue.filter(message => message.agentMail?.handoff).length, 1);
});

test('accepting an external result does not hold up an unrelated delegated assignment', async t => {
  const { agents, primary, workspace, addWorker } = await setup(t);
  const worker = await addWorker('Builder'), review = await addWorker('Reviewer');
  const next = agents.controller(review.agentId);
  const source = primary.create(workspace, 'workspace-write');
  await start(primary, source);
  source.queuePaused = true;
  agents.delegate(primary, source, review.agentId, 'Review a separate change.');
  const work = agents.conversation(review), owner = agents.conversation(next, true);
  await until(() => review.activeTurns.size);
  const accepted = agents.delegate(primary, source, worker.agentId, 'Build a separate artifact.');
  const chat = agents.conversation(worker);
  await until(() => worker.activeTurns.size);
  agents.tool(primary, source, 'agent_transfer_owner', {
    jobId: accepted.jobId, agentId: next.agentId, handoffId: 'independent-owner', expectedOwnerVersion: 1,
  });
  assert.equal(work.queue?.length || 0, 0, 'external mail does not occupy the active assignment inbox');
  assert.ok(owner.items.find(item => item.handoff));
  assert.equal(next.busy, null, 'the public owner remains free while both background slots are occupied');
  owner.queuePaused = true;
  complete(review, work, 'Separate review finished.');
  await until(() => work.delegation.delivered);
  assert.equal(chat.delegation.delivered, false, 'the transferred worker is still running');
  assert.equal(agents.pendingDelegations(work.id), false, 'ownership is not an unrelated assignment dependency');
  assert.match(source.items.find(item => item.type === 'agentResult').text, /Separate review finished/);
  assert.equal(review.client.calls.filter(call => call.method === 'turn/start').length, 1);
  agents.pump();
  assert.equal(owner.queue.filter(message => message.agentMail?.handoff).length, 1, 'the owner retains its handoff without changing the worker inbox');
});

test('external ownership mail waits while the receiver processes its own helper result', async t => {
  const { agents, primary, workspace, addWorker } = await setup(t);
  const worker = await addWorker('Builder'), review = await addWorker('Reviewer'), helper = await addWorker('Review helper');
  const next = agents.controller(review.agentId);
  const source = primary.create(workspace, 'workspace-write');
  await start(primary, source);
  source.queuePaused = true;
  agents.delegate(primary, source, review.agentId, 'Review a separate change.');
  const work = agents.conversation(review), owner = agents.conversation(next, true);
  await until(() => review.activeTurns.size);
  agents.delegate(review, work, helper.agentId, 'Check the separate change.');
  const help = agents.conversation(helper);
  await until(() => helper.activeTurns.size);
  complete(review, work, 'Waiting for review helper.');
  await until(() => !review.busy);
  const accepted = agents.delegate(primary, source, worker.agentId, 'Build a separate artifact.');
  const chat = agents.conversation(worker);
  await until(() => worker.activeTurns.size);
  agents.tool(primary, source, 'agent_transfer_owner', {
    jobId: accepted.jobId, agentId: next.agentId, handoffId: 'deferred-owner', expectedOwnerVersion: 1,
  });
  const note = owner.queue.find(message => message.agentMail?.handoff);
  assert.equal(work.queue?.length || 0, 0);
  (work.queue ||= []).push(note);
  await assert.rejects(review.queuedMessage(work.id, note.id, 'send'), /another assignment/);
  work.queue = [];
  complete(worker, chat, 'External artifact finished.');
  await until(() => chat.delegation.delivered);
  assert.equal(review.client.calls.filter(call => call.method === 'turn/start').length, 1);
  complete(helper, help, 'Only the review helper findings.');
  await until(() => review.activeTurns.size);
  const turn = review.client.calls.filter(call => call.method === 'turn/start').at(-1);
  assert.match(turn.params.input[0].text, /Only the review helper findings/);
  assert.doesNotMatch(turn.params.input[0].text, /External artifact finished/);
  work.queuePaused = true;
  complete(review, work, 'Separate review finished using its helper.');
  await until(() => work.delegation.delivered);
  assert.match(source.items.find(item => item.type === 'agentResult').text, /Separate review finished using its helper/);
  assert.equal(owner.items.filter(item => item.type === 'agentResult' && !item.id.startsWith('delegated-')).length, 1);
  assert.equal(owner.items.filter(item => item.type === 'agentResult' && item.id.startsWith('delegated-')).length, 1,
    'the completed review also retains its helper report as history');
  assert.equal(work.items.filter(item => item.type === 'agentResult').length, 1);
});

test('two background slots preserve foreground chat and admit queued work when a slot frees', async t => {
  const { agents, primary, workspace, addWorker } = await setup(t);
  const workers = await Promise.all(['First', 'Second', 'Third'].map(name => addWorker(name)));
  const source = primary.create(workspace, 'workspace-write');
  await start(primary, source);
  const jobs = workers.map(worker => agents.delegate(primary, source, worker.agentId, 'Run independently.'));
  await until(() => workers.slice(0, 2).every(worker => worker.activeTurns.size));
  const queued = agents.conversation(workers[2]);
  await until(() => queued.capacityWaiting);
  assert.equal(workers[2].client.calls.filter(call => call.method === 'turn/start').length, 0);
  complete(primary, source, 'Accepted the background jobs.');
  await until(() => !primary.busy);
  await primary.send({ id: source.id, text: 'Answer a quick foreground question.', mode: 'terra-light', task: 'off' });
  assert.ok(primary.activeTurns.size, 'foreground chat does not wait for a background slot');
  assert.equal(agents.backgroundSlots.size, 2);
  source.queuePaused = true;
  complete(workers[0], agents.conversation(workers[0]));
  await until(() => workers[2].activeTurns.size);
  assert.equal(queued.capacityWaiting, undefined);
  assert.equal(queued.delegation.id, jobs[2].jobId);
  assert.ok(workers[1].activeTurns.size, 'the other active worker is unaffected');
  assert.equal(agents.backgroundSlots.size, 2);
});

test('worker sub-bots fill four background slots, and a fifth waits for one to free', async t => {
  // 2026-11-20, the user: worker concurrency 4 (other background work keeps two, as in the test above).
  const { agents, workspace } = await setup(t);
  const lead = await agents.saveAgent({ name: 'Lead', instructions: 'Lead.', workspace, access: 'workspace-write', mode: 'terra-light', workerModel: 'chat' });
  const leadBot = agents.controller(lead.id);
  await agents.initializeController(leadBot);
  const chat = agents.conversation(leadBot, true, workspace, 'workspace-write');
  const workers = [];
  for (const name of ['W1', 'W2', 'W3', 'W4', 'W5']) {
    const profile = await agents.tool(leadBot, chat, 'agent_create', { name, instructions: 'Build one part.' });
    assert.equal(profile.role, 'worker');
    const execution = agents.execution(profile.id);
    await agents.initializeController(execution);
    workers.push(execution);
  }
  workers.forEach((worker, index) => agents.delegate(leadBot, chat, worker.agentId, `Build part ${index + 1}.`));
  await until(() => workers.slice(0, 4).every(worker => worker.activeTurns.size));
  assert.equal(agents.backgroundSlots.size, 4);
  const fifth = agents.conversation(workers[4]);
  await until(() => fifth.capacityWaiting);
  assert.equal(workers[4].client.calls.filter(call => call.method === 'turn/start').length, 0);
  complete(workers[0], agents.conversation(workers[0]));
  await until(() => workers[4].activeTurns.size);
  assert.equal(fifth.capacityWaiting, undefined);
  assert.equal(agents.backgroundSlots.size, 4);
});

test('a worker context left signed out by a transient Codex load error retries and starts its queued job', async t => {
  const { agents, primary, workspace, addWorker } = await setup(t);
  agents.accountRetryMs = 20;
  const worker = await addWorker('Late start');
  const call = worker.client.call.bind(worker.client);
  let failures = 2;
  worker.client.call = (method, params) => {
    if (method === 'account/read' && failures > 0) {
      failures--;
      return Promise.reject(new Error('workspace routing discovery timed out'));
    }

    return call(method, params);
  };
  await worker.refreshAccount();
  assert.equal(worker.connection, 'signed-out');

  const source = primary.create(workspace, 'workspace-write');
  await start(primary, source);
  agents.delegate(primary, source, worker.agentId, 'Run after the account loads.');
  await until(() => worker.activeTurns.size);

  assert.equal(worker.connection, 'ready');
  assert.equal(failures, 0, 'the retry repeats until the account loads');
  assert.equal(agents.accountRetries.size, 0);
});

test('another bot\'s stopping check delays queued background work instead of failing it', async t => {
  const { agents, primary, workspace, addWorker } = await setup(t);
  const [held, queued] = await Promise.all(['Held', 'Queued'].map(name => addWorker(name)));
  const source = primary.create(workspace, 'workspace-write');
  await start(primary, source);
  held.data.executionBlock = { reason: 'stopping', processId: 'stopping-check' };
  agents.delegate(primary, source, queued.agentId, 'Run after the check stops.');
  const chat = agents.conversation(queued);
  await until(() => chat.capacityWaiting);
  assert.equal(queued.client.calls.filter(call => call.method === 'turn/start').length, 0);
  assert.notEqual(chat.status, 'failed');

  held.data.executionBlock = null;
  held.changed();
  await until(() => queued.activeTurns.size);
  assert.equal(chat.delegation.state, 'running');
});

test('a failed admission before checks blocks the task and frees the bot', async t => {
  const { agents, primary, workspace, addWorker } = await setup(t);
  const worker = await addWorker('Checking', workspace, 'danger-full-access');
  const source = primary.create(workspace, 'danger-full-access');
  await start(primary, source);
  const checks = [{ id: 'build', name: 'Build', argv: ['fixture-build'], cwd: workspace, timeoutMs: 30000, kind: 'build' }];
  agents.delegate(primary, source, worker.agentId, 'Build.', [], null, null, { checks });
  await until(() => worker.activeTurns.size);
  worker.readyToStart = () => Promise.reject(new Error('Allowance cleanup is unconfirmed.'));
  const chat = agents.conversation(worker);
  complete(worker, chat);
  await until(() => !worker.busy);

  const task = chat.tasks.at(-1);
  assert.equal(task.state, 'blocked');
  assert.match(task.reason, /Allowance cleanup is unconfirmed/);
});

test('a rejected turn start closes its budget request instead of leaving it in flight', async t => {
  const { agents, primary, workspace, addWorker } = await setup(t);
  const worker = await addWorker('Rejected');
  const call = worker.client.call.bind(worker.client);
  worker.client.call = (method, params) => method === 'turn/start' ? Promise.reject(new Error('Unsupported model.')) : call(method, params);
  const source = primary.create(workspace, 'workspace-write');
  await start(primary, source);
  agents.delegate(primary, source, worker.agentId, 'Run.');
  const chat = agents.conversation(worker);
  await until(() => chat.error === 'Unsupported model.');

  assert.equal(agents.budgets.inflight.size, 0);
});

test('a controlled host check retains its slot without failing queued jobs or foreground chat, while uncertain checks still fence admission', async t => {
  const { agents, primary, workspace, addWorker } = await setup(t);
  const workers = await Promise.all(['Checking', 'Building', 'Queued'].map(name => addWorker(name, workspace, 'danger-full-access')));
  const source = primary.create(workspace, 'danger-full-access');
  await start(primary, source);
  let failCheck;
  const checking = workers[0], call = checking.client.call.bind(checking.client);
  checking.client.process = { pid: 12345 };
  checking.lookupProcess = () => ({ status: 'present', pid: 12345, creationTime: 'fixture-identity' });
  checking.client.call = (method, params) => {
    if (method === 'command/exec') return new Promise((resolve, reject) => { failCheck = reject; });
    if (method === 'command/exec/terminate') throw new Error('Check termination is unconfirmed.');
    return call(method, params);
  };
  const checks = [{ id: 'held-build', name: 'Controlled build', argv: ['fixture-build'], cwd: workspace, timeoutMs: 30000, kind: 'build' }];
  agents.delegate(primary, source, checking.agentId, 'Build.', [], null, null, { checks });
  for (const worker of workers.slice(1)) agents.delegate(primary, source, worker.agentId, 'Run independently.');
  await until(() => workers.slice(0, 2).every(worker => worker.activeTurns.size));
  const queued = agents.conversation(workers[2]);
  await until(() => queued.capacityWaiting);
  complete(primary, source, 'Jobs accepted.');
  await until(() => !primary.busy);
  source.queuePaused = true;
  complete(checking, agents.conversation(checking));
  await until(() => !!failCheck);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(queued.capacityWaiting, true, 'an active check must leave the waiting job queued');
  assert.equal(workers[2].client.calls.filter(entry => entry.method === 'turn/start').length, 0);
  assert.equal(agents.backgroundSlots.size, 2, 'the checking worker still consumes its existing slot');
  await primary.send({ id: source.id, text: 'A foreground question during a build.', mode: 'terra-light', task: 'off' });
  assert.ok(primary.activeTurns.size);
  complete(primary, source, 'Foreground answer.');
  await until(() => !primary.busy);
  complete(workers[1], agents.conversation(workers[1]));
  await until(() => workers[2].activeTurns.size);
  assert.equal(agents.backgroundSlots.size, 2);
  assert.ok(checking.gate && checking.data.executionBlock, 'the original check is still controlled and running');
  assert.match(checking.blockedReason(), /check may still be running/, 'the same bot cannot start competing work');
  failCheck(new Error('Connection closed before the check result.'));
  await until(() => agents.conversation(checking).tasks[0].state === 'blocked');
  assert.ok(checking.data.executionBlock, 'unconfirmed termination keeps its durable recovery block');
  const foreground = agents.controller(workers[2].agentId), chat = agents.conversation(foreground, true);
  await assert.rejects(start(foreground, chat), /check may still be running/);
  assert.ok(workers[2].activeTurns.size, 'already admitted independent work is retained');
});

test('provider metadata holds a saved background assignment and admits it once after synchronization', async t => {
  const { agents, primary, workspace, addWorker } = await setup(t);
  const worker = await addWorker('Waiting for metadata'), source = primary.create(workspace, 'workspace-write');
  await start(primary, source);
  agents.providerChanging = true;
  const job = agents.delegate(primary, source, worker.agentId, 'Keep this saved assignment.');
  complete(primary, source, 'Assignment accepted.');
  await until(() => !primary.busy);
  agents.providerChanging = false;
  let finish;
  const muse = primary.nativeCLIs.get('native:muse');
  muse.refresh = () => new Promise(resolve => { finish = () => resolve(muse.status); });
  const pending = require('../src/provider-connection.cjs').providerConnection({ controller: primary, agents }, 'native:muse', 'refresh');
  agents.pump();
  assert.equal(worker.client.calls.filter(call => call.method === 'turn/start').length, 0);
  assert.ok(agents.pendingJobs().some(record => record.job.id === job.jobId));
  finish(); await pending;
  await until(() => worker.activeTurns.size);
  assert.equal(worker.client.calls.filter(call => call.method === 'turn/start').length, 1);
  assert.equal(agents.conversation(worker).delegation.id, job.jobId);
});

test('Stop cancels a capacity wait without ever starting its provider turn', async t => {
  const { agents, primary, workspace, addWorker } = await setup(t);
  const workers = await Promise.all(['First', 'Second', 'Waiting'].map(name => addWorker(name)));
  const source = primary.create(workspace, 'workspace-write');
  await start(primary, source);
  const jobs = workers.map(worker => agents.delegate(primary, source, worker.agentId, 'Run independently.'));
  const queued = agents.conversation(workers[2]);
  await until(() => queued.capacityWaiting);
  await agents.stop(jobs[2].jobId);
  await until(() => !workers[2].busy && queued.delegation.delivered);
  assert.equal(queued.delegation.cancelled, true);
  assert.equal(agents.capacityWaits.size, 0);
  assert.equal(queued.capacityWaiting, undefined);
  assert.equal(workers[2].client.calls.filter(call => call.method === 'turn/start').length, 0);
  assert.ok(workers.slice(0, 2).every(worker => worker.activeTurns.size));
});

test('waiting on a helper releases background capacity and closing cancels remaining waits', async t => {
  const { agents, primary, workspace, addWorker } = await setup(t);
  const lead = await addWorker('Lead'), other = await addWorker('Other'), helper = await addWorker('Helper'), waiting = await addWorker('Waiting');
  const source = primary.create(workspace, 'workspace-write');
  await start(primary, source);
  agents.delegate(primary, source, lead.agentId, 'Finish with help.');
  agents.delegate(primary, source, other.agentId, 'Independent job.');
  await until(() => lead.activeTurns.size && other.activeTurns.size);
  const parent = agents.conversation(lead);
  agents.delegate(lead, parent, helper.agentId, 'Help the lead.');
  const child = agents.conversation(helper);
  await until(() => child.capacityWaiting);
  complete(lead, parent, 'Waiting for my helper.');
  await until(() => helper.activeTurns.size);
  assert.equal(parent.delegation.delivered, false);
  assert.equal(agents.backgroundSlots.size, 2);
  const queued = agents.delegate(primary, source, waiting.agentId, 'Wait for a free slot.');
  const chat = waiting.session(queued.sessionId);
  await until(() => chat.capacityWaiting);
  agents.closing = true;
  agents.pump();
  await until(() => !waiting.busy);
  assert.equal(waiting.client.calls.filter(call => call.method === 'turn/start').length, 0);
  assert.equal(agents.capacityWaits.size, 0);
});

test('committed ownership survives notification failure and restart without replaying the assignment', async t => {
  const { agents, primary, workspace, directory, factory, add, addWorker } = await setup(t);
  const worker = await addWorker('Builder'), next = await add('Reviewer');
  const source = primary.create(workspace, 'workspace-write');
  await start(primary, source);
  const owner = agents.conversation(next, true);
  owner.queuePaused = true;
  const accepted = agents.delegate(primary, source, worker.agentId, 'Build once.');
  await until(() => worker.activeTurns.size);
  const save = next.save.bind(next);
  next.save = () => {
    if (owner.items.some(item => item.handoff?.state === 'committed')) throw new Error('Notification disk failure');
    return save();
  };
  const transferred = agents.tool(primary, source, 'agent_transfer_owner', {
    jobId: accepted.jobId, agentId: next.agentId, handoffId: 'notify-retry', expectedOwnerVersion: 1,
  });
  assert.equal(transferred.status, 'transferred');
  assert.equal(transferred.notificationPending, true);
  assert.equal(owner.queue?.length || 0, 0, 'an unsaved notice cannot start a model turn');
  assert.equal(owner.items.find(item => item.handoff).handoff.state, 'accepted');
  assert.equal(readSessionData(worker.filename).sessions[0].delegation.owner, owner.id);
  next.save = save;
  agents.closing = true;
  const restarted = new Agents(factory(path.join(directory, 'sessions.json'), workspace), async () => {}, factory);
  t.after(() => { restarted.closing = true; for (const controller of restarted.allControllers()) controller.close(); });
  const recovered = restarted.conversation(restarted.controller(next.agentId));
  const receipt = recovered.items.find(item => item.handoff);
  assert.equal(receipt.handoff.state, 'committed');
  assert.match(receipt.text, /Review the worker conversation before resuming/);
  assert.equal(recovered.queue?.filter(message => message.agentMail?.handoff).length || 0, 0);
  assert.equal(restarted.controller(worker.agentId).client.calls.filter(call => call.method === 'turn/start').length, 0);
});

test('ownership transfers reject non-owners, stale versions, access escalation and dependency cycles', async t => {
  const { agents, primary, workspace, add, addWorker } = await setup(t);
  const worker = await addWorker('Builder'), next = await add('Reviewer'), broad = await add('Broad', workspace, 'danger-full-access');
  const source = primary.create(workspace, 'workspace-write');
  await start(primary, source);
  const accepted = agents.delegate(primary, source, worker.agentId, 'Build once.');
  await until(() => worker.activeTurns.size);
  const args = { jobId: accepted.jobId, agentId: next.agentId, handoffId: 'owner-check', expectedOwnerVersion: 1 };
  assert.throws(() => agents.tool(worker, agents.conversation(worker), 'agent_transfer_owner', args), /Only the current owner/);
  assert.throws(() => agents.tool(primary, source, 'agent_transfer_owner', { ...args, expectedOwnerVersion: 2 }), /Ownership changed/);
  assert.throws(() => agents.tool(primary, source, 'agent_transfer_owner', { ...args, agentId: broad.agentId }), /access levels/);
  const job = agents.conversation(worker).delegation, access = job.access;
  delete job.access;
  assert.throws(() => agents.tool(primary, source, 'agent_transfer_owner', args), /Invalid assignment access/);
  job.access = access;
  const legacy = agents.conversation(next, true);
  legacy.delegation = { id: randomUUID(), source: agents.conversation(worker).id, owner: agents.conversation(worker).id,
    state: 'queued', access: 'workspace-write', delivered: false };
  assert.throws(() => agents.tool(primary, source, 'agent_transfer_owner', args), /circular dependency/);
});

test('cancelling a completed parent still stops transferred descendants and preserves unrelated new-owner work', async t => {
  const { agents, primary, workspace, add, addWorker } = await setup(t);
  const lead = await addWorker('Lead'), worker = await addWorker('Builder'), next = await add('Reviewer');
  const source = primary.create(workspace, 'workspace-write');
  await start(primary, source);
  const parent = agents.delegate(primary, source, lead.agentId, 'Build an artifact with help.');
  await until(() => lead.activeTurns.size);
  const parentChat = agents.conversation(lead), owner = agents.conversation(next, true);
  await start(next, owner);
  const child = agents.delegate(lead, parentChat, worker.agentId, 'Build the artifact.');
  await until(() => worker.activeTurns.size);
  agents.tool(lead, parentChat, 'agent_transfer_owner', {
    jobId: child.jobId, agentId: next.agentId, handoffId: 'release-child', expectedOwnerVersion: 1,
  });
  complete(lead, parentChat, 'Reviewer now owns the requested result.');
  await until(() => parentChat.delegation.delivered);
  const chat = agents.conversation(worker);
  assert.ok(chat.delegation.ancestorJobIds.includes(parent.jobId));
  await agents.stop(parent.jobId);
  await until(() => chat.delegation.delivered);
  assert.equal(chat.delegation.cancelled, true);
  assert.equal(next.busy, owner.id);
  assert.equal(owner.items.find(item => item.type === 'agentResult').status, 'cancelled');
});

test('a cancelled job reports that it was cancelled, not that no final answer was produced', async t => {
  const { agents, primary, workspace, addWorker } = await setup(t);
  const worker = await addWorker('Builder');
  const source = primary.create(workspace, 'workspace-write');
  await start(primary, source);
  const job = agents.delegate(primary, source, worker.agentId, 'Create a file named hello.txt that says hi.');
  await until(() => worker.activeTurns.size);
  await agents.stop(job.jobId);
  await until(() => source.items.some(item => item.type === 'agentResult'));
  const receipt = source.items.find(item => item.type === 'agentResult');
  assert.equal(receipt.status, 'cancelled');
  assert.equal(receipt.text, 'Cancelled before a final report was written.');
  assert.doesNotMatch(receipt.text, /No final answer/);
});

test('Main creates a persistent idle agent through a dynamic tool using conversation permissions', async t => {
  const { agents, primary, workspace } = await setup(t);
  primary.data.settings.access = 'danger-full-access';
  const source = primary.create(workspace, 'read-only');
  await start(primary, source);
  await primary.helperToolCall({ id: 78, params: { threadId: source.threadId, turnId: source.turnId, tool: 'agent_create', arguments: { name: 'Reviewer', instructions: 'Review the code.' } } });
  const output = primary.client.responses.find(r => r.id === 78);
  assert.equal(output.result.success, true);
  const profile = JSON.parse(output.result.contentItems[0].text);
  assert.equal(profile.name, 'Reviewer');
  assert.equal(profile.workspace, workspace);
  assert.equal(profile.access, 'read-only');
  assert.equal(profile.mode, 'autoeffort:codex:gpt-5.6-terra', 'a bot Hub makes takes Hub’s model with Auto effort');
  assert.ok(agents.snapshot().agents.some(agent => agent.id === profile.id));
  assert.ok(readSessionData(primary.filename).agents.some(agent => agent.id === profile.id));
  const child = agents.controller(profile.id);
  await agents.initializeController(child);
  assert.equal(child.busy, null);
  assert.equal(child.client.calls.some(call => call.method === 'turn/start'), false);
  const task = agents.delegate(primary, source, profile.id, 'Review source.');
  assert.equal(agents.owner(task.sessionId).session(task.sessionId).access, 'read-only');
  await agents.stop(task.sessionId);
  source.queuePaused = true;
  complete(primary, source);
});

test('named and delegated agents can create agents through every provider bridge', async t => {
  const { agents, add, directory } = await setup(t);
  const workspace = path.join(directory, 'other'); fs.mkdirSync(workspace);
  const parent = await add('Parent', workspace, 'danger-full-access');
  const session = parent.create(workspace, 'workspace-write');
  await start(parent, session);
  session.delegation = { delivered: false, state: 'running' };
  session.agentReplyActive = true;
  for (const provider of ['codex', 'claude-cli', 'cursor-cli']) {
    session.activeProvider = provider;
    const profile = await parent.bridgeTool(session.id, 'agent_create', { name: provider, instructions: 'Help with the task.', mode: 'auto' });
    assert.equal(profile.workspace, workspace);
    assert.equal(profile.access, 'workspace-write');
    assert.equal(profile.mode, 'autoeffort:codex:gpt-5.6-terra');
    assert.equal(agents.controller(profile.id).busy, null);
  }
  delete session.delegation; delete session.agentReplyActive;
  session.activeProvider = 'codex';
  complete(parent, session);
});

test('agent creation rejects inactive calls, edits, permission overrides and invalid profiles', async t => {
  const { agents, primary, workspace } = await setup(t);
  const source = primary.create(workspace, 'read-only');
  const args = { name: 'Helper', instructions: 'Inspect files.' };
  await assert.rejects(primary.bridgeTool(source.id, 'agent_create', args), /no active turn/);
  await primary.helperToolCall({ id: 79, params: { threadId: 'inactive', turnId: 'no', tool: 'agent_create', arguments: args } });
  assert.match(primary.client.responses.find(r => r.id === 79).error, /inactive/);
  await start(primary, source);
  const profile = await primary.bridgeTool(source.id, 'agent_create', args);
  for (const override of [{ id: profile.id }, { workspace }, { access: 'danger-full-access' }, { task: 'Start automatically' }]) {
    await assert.rejects(primary.bridgeTool(source.id, 'agent_create', { ...args, ...override }), /Invalid/);
  }
  for (const invalid of [{ name: '' }, { name: 'Hub' }, { name: 'Helper' }, { instructions: null }, { mode: 'missing-model' }, { mode: null }]) {
    await assert.rejects(primary.bridgeTool(source.id, 'agent_create', { ...args, name: 'New helper', ...invalid }));
  }
  const save = primary.save;
  primary.save = () => { throw new Error('Disk full'); };
  await assert.rejects(primary.bridgeTool(source.id, 'agent_create', { ...args, name: 'Unsaved' }), /Disk full/);
  primary.save = save;
  assert.equal(agents.primary.data.agents.length, 1);
  primary.stopping.add(source.id);
  await assert.rejects(primary.bridgeTool(source.id, 'agent_create', args), /no active turn/);
  primary.stopping.delete(source.id);
  agents.closing = true;
  await assert.rejects(primary.bridgeTool(source.id, 'agent_create', args), /closing/);
  agents.closing = false;
  complete(primary, source);
});

test('the Hub can be renamed; it keeps the name, and no bot can take it, "hub" or "main"', async t => {
  const { agents, primary, workspace } = await setup(t);
  const helper = await agents.saveAgent({ name: 'Researcher', instructions: '', workspace, mode: 'auto', access: 'read-only' });
  for (const invalid of ['', ' ', 'x'.repeat(61), 'main', 'researcher', null])
    assert.throws(() => agents.renameHub(invalid), /name/, String(invalid));

  const save = primary.save;
  primary.save = () => { throw new Error('Disk full'); };
  assert.throws(() => agents.renameHub('Atlas'), /Disk full/);
  primary.save = save;
  assert.equal(agents.hubName(), 'Assistant', 'a failed save keeps the old name');

  assert.equal(agents.renameHub('  Atlas '), 'Atlas');
  assert.equal(readSessionData(primary.filename).hubName, 'Atlas');
  assert.equal(agents.snapshot().agents[0].name, 'Atlas');
  assert.equal(agents.agentName('main'), 'Atlas');
  assert.equal(require('../src/group-chats.cjs').members(agents, { group: { members: [helper.id] } })[0].name, 'Atlas');
  for (const name of ['Atlas', 'atlas', 'Hub', 'main'])
    await assert.rejects(agents.saveAgent({ id: helper.id, name, instructions: '', workspace, mode: 'auto', access: 'read-only' }), /belongs to the Hub/, name);
});

test('Hub edits validate and atomically save the name and explicit model', async t => {
  const { agents, primary } = await setup(t);
  const model = primary.catalog().find(p => p.worker && primary.available(p));
  assert.ok(model);
  const previousMode = primary.data.settings.mode;
  const available = primary.available;
  primary.available = () => false;
  assert.throws(() => agents.renameHub({ name: 'Atlas', mode: model.id }), /available model/);
  primary.available = available;
  const resolve = primary.resolveWorker;
  primary.resolveWorker = () => ({ ...model, provider: 'native:muse' });
  assert.throws(() => agents.renameHub({ name: 'Atlas', mode: model.id }), /available model/);
  primary.resolveWorker = resolve;
  for (const mode of ['auto', 'unknown-model']) {
    assert.throws(() => agents.renameHub({ name: 'Atlas', mode }), /available model/);
    assert.equal(agents.hubName(), 'Assistant');
    assert.equal(primary.data.settings.mode, previousMode);
  }
  const save = primary.save;
  primary.save = () => { throw new Error('Disk full'); };
  assert.throws(() => agents.renameHub({ name: 'Atlas', mode: model.id }), /Disk full/);
  primary.save = save;
  assert.equal(agents.hubName(), 'Assistant');
  assert.equal(primary.data.settings.mode, previousMode);
  agents.renameHub({ name: 'Atlas', mode: model.id });
  const saved = readSessionData(primary.filename);
  assert.equal(saved.hubName, 'Atlas');
  assert.equal(saved.settings.mode, model.id);
});

test('agents discover available models and create children with default or requested efforts across provider bridges', async t => {
  const { agents, primary, workspace, add } = await setup(t);
  primary.models[0].supportedReasoningEfforts = ['low', 'medium', 'high'].map(reasoningEffort => ({ reasoningEffort }));
  agents.configure = async controller => { controller.client.models = primary.models; };
  primary.data.settings.claudeEnabled = true;
  primary.claude.status = { loggedIn: true };
  primary.claude.models = [{ id: 'claude-cli:review-model', provider: 'claude-cli', model: 'review-model', label: 'Review', worker: true, rank: 35, efforts: ['low', 'medium', 'high'] }];
  primary.data.settings.cursorEnabled = true;
  primary.cursor.status = { loggedIn: true };
  primary.cursor.models = [{ id: 'review-model', parameterized: true, efforts: ['low', 'medium', 'high'] }];
  primary.data.settings.providerModels = [
    { id: 'cursor-cli:review-model:default', provider: 'cursor-cli', model: 'review-model', label: 'Review', worker: true, enabled: true, rank: 40, cursorEffort: 'low' },
    { id: 'cursor-cli:plain:default', provider: 'cursor-cli', model: 'plain', effort: null, worker: true, enabled: true, rank: 45 },
    { id: 'cursor-cli:disabled:default', provider: 'cursor-cli', model: 'disabled', worker: true, enabled: false, rank: 50 },
  ];
  const parent = await add('Parent');
  const expected = [
    { mode: 'auto', model: 'Auto effort on Hub’s model', efforts: [] },
    { mode: 'autoeffort:codex:gpt-5.6-terra', provider: 'codex', model: 'gpt-5.6-terra', effort: 'auto', efforts: ['auto', 'low', 'medium', 'high'] },
    { mode: 'autoeffort:claude-cli:review-model', provider: 'claude-cli', model: 'review-model', effort: 'auto', efforts: ['auto', 'low', 'medium', 'high'] },
    { mode: 'autoeffort:cursor-cli:review-model', provider: 'cursor-cli', model: 'review-model', effort: 'auto', efforts: ['auto', 'low', 'medium', 'high'] },
    { mode: 'autoeffort:cursor-cli:plain', provider: 'cursor-cli', model: 'plain', effort: 'auto', efforts: ['auto', 'default'] },
  ];
  let codexChild;
  for (const creator of [primary, parent]) {
    const source = creator.create(workspace, 'read-only');
    await start(creator, source);
    for (const provider of ['codex', 'claude-cli', 'cursor-cli']) {
      source.activeProvider = provider;
      const choices = await creator.bridgeTool(source.id, 'agent_models', {});
      assert.deepEqual(choices, expected);
      const choice = choices.find(p => p.provider === provider);
      for (const effort of [undefined, 'high']) {
        const profile = await creator.bridgeTool(source.id, 'agent_create', { name: `${creator.agentId} ${provider} ${effort || 'default'}`, instructions: 'Help.', mode: choice.mode, ...(effort ? { effort } : {}) });
        const selected = primary.resolveWorker(profile.mode);
        assert.equal(selected.provider, provider);
        assert.equal(selected.model, choice.model);
        if (effort) assert.equal(selected.effort, effort);
        else assert.equal(profile.mode, choice.mode, 'a model without an effort gets Auto effort, as agent_create is told');
        assert.equal(profile.access, 'read-only');
        assert.equal(agents.controller(profile.id).data.settings.mode, profile.mode);
        assert.equal(readSessionData(primary.filename).agents.find(a => a.id === profile.id).mode, profile.mode);
        if (provider === 'codex' && effort) codexChild = profile;
      }
    }
    const plain = await creator.bridgeTool(source.id, 'agent_create', { name: `${creator.agentId} plain`, instructions: '', mode: 'cursor-cli:plain:default', effort: 'default' });
    assert.equal(plain.mode, 'cursor-cli:plain:default');
    assert.equal(creator.data.settings.mode, 'terra-light', 'creation leaves the parent model unchanged');
    source.activeProvider = 'codex';
    complete(creator, source);
  }
  const child = agents.controller(codexChild.id);
  await agents.initializeController(child);
  const chat = agents.conversation(child, true);
  await child.send({ id: chat.id, text: 'Inspect source.', mode: child.data.settings.mode, task: 'off' });
  const turn = child.client.calls.findLast(call => call.method === 'turn/start');
  assert.equal(turn.params.model, 'gpt-5.6-terra');
  assert.equal(turn.params.effort, 'high');
  complete(child, chat);
});

test('agent model requests fail without creating profiles when unavailable, malformed or unsupported', async t => {
  const { agents, primary } = await setup(t);
  const source = primary.create();
  await assert.rejects(primary.bridgeTool(source.id, 'agent_models', {}), /no active turn/);
  await start(primary, source);
  await assert.rejects(primary.bridgeTool(source.id, 'agent_models', { extra: true }), /Invalid/);
  const disk = JSON.stringify(readSessionData(primary.filename));
  for (const selection of [{ mode: 'missing' }, { mode: null }, { mode: 1 }, { mode: {} }, { effort: 'high' }, { mode: 'auto', effort: 'low' }, ...['high', '', null, 1, {}].map(effort => ({ mode: 'terra-light', effort }))]) {
    await assert.rejects(primary.bridgeTool(source.id, 'agent_create', { name: 'Invalid', instructions: '', ...selection }));
  }
  assert.equal(agents.primary.data.agents.length, 0);
  assert.equal(JSON.stringify(readSessionData(primary.filename)), disk);
  primary.data.settings.disabledCodexModels = ['gpt-5.6-terra'];
  assert.deepEqual(await primary.bridgeTool(source.id, 'agent_models', {}), [{ mode: 'auto', model: 'Auto effort on Hub’s model', efforts: [] }]);
  await assert.rejects(primary.bridgeTool(source.id, 'agent_create', { name: 'Disabled', instructions: '', mode: 'terra-light' }), /unavailable/);
  primary.data.settings.disabledCodexModels = [];
  primary.account = null;
  await assert.rejects(primary.bridgeTool(source.id, 'agent_create', { name: 'Disconnected', instructions: '', mode: 'terra-light' }), /unavailable/);
  assert.equal(agents.primary.data.agents.length, 0);
  complete(primary, source);
});

test('new and existing Codex chats expose agent tools through a session-bound MCP bridge', async t => {
  const { primary } = await setup(t);
  const source = primary.create();
  await start(primary, source);
  const started = primary.client.calls.find(call => call.method === 'thread/start');
  assert.equal(started.params.config['features.multi_agent'], false, 'untracked agent chats must not expose provider-native subagents');
  assert.match(started.params.developerInstructions, /MUST call agent_create and confirm its returned id/);
  const server = started.params.config['mcp_servers.phasma_harness'];
  assert.deepEqual(server.enabled_tools, ['agent_revise', 'agent_transfer_owner', 'agents_list', 'agent_models', 'agent_create', 'agent_delegate', 'agent_read_context', 'agent_stop', 'agent_delete', 'agent_set_access', 'agent_message', 'agent_artifact', 'routine', 'routines_report', 'harness_check_update', 'harness_restart', 'read_settings', 'write_settings', 'memory_note', 'ask_advisor', 'request_review', 'provider_usage', 'agent_set_model', 'image_list', 'image_ask', 'image_read', 'connector_tools', 'connector_call', 'router_read_output', 'launch_desktop_app']);
  assert.equal(server.tools.launch_desktop_app.approval_mode, 'approve');
  assert.match(started.params.developerInstructions, /launch_desktop_app/);
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'agent_delete') && claudeAllowedHelpers('danger-full-access').includes('mcp__phasma_harness__agent_delete'));
  assert.equal(server.env.PHASMA_SESSION_ID, source.id);
  assert.equal(server.env.ELECTRON_RUN_AS_NODE, '1');
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'agent_create'));
  assert.ok(claudeAllowedHelpers('read-only').includes('mcp__phasma_harness__agent_create'));
  assert.ok(claudeAllowedHelpers('read-only').includes('mcp__phasma_harness__agent_read_context'));
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'agent_read_context'));
  assert.equal(server.tools.agent_read_context.approval_mode, 'approve');
  for (const name of ['agent_models', 'agent_stop', 'agent_set_access', 'agent_message', 'image_list', 'image_ask', 'image_read']) {
    assert.ok(MCP_TOOLS.some(tool => tool.name === name));
    assert.ok(claudeAllowedHelpers('read-only').includes('mcp__phasma_harness__' + name));
    assert.equal(server.tools[name].approval_mode, 'approve');
  }
  complete(primary, source);
  const threadId = source.threadId;
  source.helperTools = false;
  primary.loaded.delete(source.id);
  await start(primary, source);
  const resumed = primary.client.calls.findLast(call => call.method === 'thread/resume');
  assert.equal(resumed.params.threadId, threadId);
  assert.equal(resumed.params.config['features.multi_agent'], false, 'resumed agent chats must keep provider-native subagents disabled');
  assert.deepEqual(resumed.params.config['mcp_servers.phasma_harness'], server);
  assert.equal(primary.client.calls.filter(call => call.method === 'thread/start').length, 1);
  const injection = primary.client.calls.findLast(call => call.method === 'thread/inject_items');
  assert.equal(injection.params.threadId, threadId);
  assert.equal(injection.params.items[0].role, 'developer');
  assert.match(injection.params.items[0].content[0].text, /MUST call agent_create and confirm its returned id/);
  assert.equal(server.tools.agent_create.approval_mode, 'approve');
  const response = await fetch(`${server.env.PHASMA_BRIDGE_URL}/v1/call`, {
    method: 'POST', headers: { Authorization: `Bearer ${server.env.PHASMA_BRIDGE_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: source.id, tool: 'agent_create', arguments: { name: 'From existing chat', instructions: 'Review files.' } }),
  });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).result.name, 'From existing chat');
  await assert.rejects(primary.bridgeTool(source.id, 'router_call_tool', {}), /Only agent tools/);
  complete(primary, source);
});

test('saving an agent returns while startup is pending and reuses provider discovery', async t => {
  const { agents, primary, workspace, factory } = await setup(t);
  let release;
  agents.configure = () => new Promise(resolve => { release = resolve; });
  agents.createController = (...args) => {
    const worker = factory(...args);
    worker.claude.refresh = worker.cursor.refresh = async () => { throw new Error('Repeated provider discovery'); };
    return worker;
  };
  let profile;
  try {
    const saving = agents.saveAgent({ name: 'Fast save', workspace, mode: 'terra-light', access: 'read-only', instructions: 'Review source.' });
    saving.then(value => { profile = value; });
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(profile, 'Saving must not wait for provider startup');
    assert.equal(agents.snapshot().agentStates[profile.id].connection, 'connecting');
    assert.equal(agents.controller(profile.id).client.calls.length, 0);
    assert.equal(readSessionData(primary.filename).agents[0].id, profile.id);
  } finally { release(); }
  const worker = agents.controller(profile.id);
  await agents.initializeController(worker);
  assert.equal(worker.connection, 'ready');
  assert.deepEqual(worker.claude.status, primary.claude.status);
  assert.deepEqual(worker.cursor.models, primary.cursor.models);
});

test('background startup errors stay visible on the saved agent', async t => {
  const { agents, workspace } = await setup(t);
  agents.configure = async () => { throw new Error('Port unavailable'); };
  const profile = await agents.saveAgent({ name: 'Offline', workspace, mode: 'auto', access: 'read-only', instructions: '' });
  await agents.initializeController(agents.controller(profile.id));
  const snapshot = agents.snapshot().agentStates[profile.id];
  assert.equal(snapshot.connection, 'disconnected');
  assert.match(snapshot.error, /Agent startup failed: Port unavailable/);
  assert.ok(agents.profile(profile.id));
});

// 2026-11-12, the user: PhasmaProjects' model could not change while its sub-bots' results waited in its queue.
test('a bot with queued messages takes a new model and access; only a running turn locks it', async t => {
  const { agents, workspace } = await setup(t);
  const base = { name: 'Lead', workspace, mode: 'auto', access: 'read-only', instructions: '' };
  const profile = await agents.saveAgent(base);
  const controller = agents.controller(profile.id), chat = controller.create();
  chat.queue = [{ id: 'q1', agentReply: true, text: 'Result from agent "Helper"' }];
  const saved = await agents.saveAgent({ ...base, id: profile.id, mode: 'terra-light' });
  assert.equal(saved.mode, 'terra-light');
  assert.equal(chat.queue.length, 1, 'the queued result stays to run with the new model');
  assert.equal((await agents.saveAgent({ ...base, id: profile.id, mode: 'terra-light', access: 'workspace-write' })).access, 'workspace-write');
  // 2026-11-14, the user: a working bot can be edited too; the edit applies when it is done.
  controller.busy = chat.id;
  await assert.rejects(agents.saveAgent({ ...base, id: profile.id, advisorModel: 'no-such-model' }), /Unknown advisor model/, 'still checked at once');
  const later = await agents.saveAgent({ ...base, id: profile.id, mode: 'auto', instructions: 'First.' });
  await agents.saveAgent({ ...base, id: profile.id, mode: 'auto', instructions: 'Second.' });
  assert.deepEqual([later.pendingEdit, agents.profile(profile.id).mode, agents.profile(profile.id).instructions], [true, 'terra-light', '']);
  assert.equal(agents.snapshot().agents.find(row => row.id === profile.id).pendingEdit.instructions, 'Second.', 'the dialog shows the latest edit');
  agents.pump();
  assert.equal(agents.profile(profile.id).mode, 'terra-light', 'nothing changes while it works');
  controller.busy = null;
  agents.pump();
  assert.deepEqual([agents.profile(profile.id).mode, agents.profile(profile.id).instructions, agents.primary.data.pendingEdits[profile.id]], ['auto', 'Second.', undefined]);

  // An edit that cannot apply any more keeps its error for the dialog and is not retried.
  controller.busy = chat.id;
  await agents.saveAgent({ ...base, id: profile.id, name: 'Lead two' });
  await agents.saveAgent({ ...base, name: 'Lead two' }); // the name is taken meanwhile
  controller.busy = null;
  agents.pump();
  await until(() => !!agents.primary.data.pendingEdits[profile.id]?.error);
  assert.match(agents.snapshot().agents.find(row => row.id === profile.id).pendingEdit.error, /unique agent name/);
  assert.equal(agents.profile(profile.id).name, 'Lead');
});

// 2026-11-13, the user: the Advisor is per bot, on by default, and a bot without one escalates again.
test('each bot has its own Advisor: on by default through Hub, Off per bot, and Inherit follows Hub', async t => {
  const { agents, workspace } = await setup(t);
  const base = { name: 'Worker', workspace, mode: 'auto', access: 'read-only', instructions: '' };
  const profile = await agents.saveAgent(base);
  const bot = agents.controller(profile.id);
  assert.deepEqual([bot.data.settings.advisorModel, bot.hasAdvisor(), profile.advisorModel], ['chat', true, undefined], 'on by default, Inherit not stored');
  await agents.saveAgent({ ...base, id: profile.id, advisorModel: 'off' });
  assert.deepEqual([bot.data.settings.advisorModel, bot.hasAdvisor()], ['off', false]);
  await agents.saveAgent({ ...base, id: profile.id, advisorModel: 'inherit' });
  agents.settings({ advisorModel: 'off' }, 'main');
  assert.equal(agents.controller(profile.id).hasAdvisor(), false, 'Inherit follows Hub');
  await assert.rejects(agents.saveAgent({ ...base, id: profile.id, advisorModel: 'no-such-model' }), /Unknown advisor model/);
  // Any enabled model of any provider, as for the Secondary model (2026-11-13, the user).
  for (const choice of agents.primary.chatScanChoices().slice(-2))
    assert.equal((await agents.saveAgent({ ...base, id: profile.id, advisorModel: choice.id })).advisorModel, choice.id);
  assert.throws(() => agents.settings({ advisorModel: 'chat' }, profile.id), /Edit dialog/);
});

test('quitting during configuration does not start an agent afterward', async t => {
  const { agents, workspace } = await setup(t);
  let release, closed = 0;
  agents.configure = () => new Promise(resolve => { release = resolve; });
  const profile = await agents.saveAgent({ name: 'Starting', workspace, mode: 'auto', access: 'read-only', instructions: '' });
  const worker = agents.controller(profile.id);
  const close = worker.close.bind(worker);
  worker.close = () => { closed++; return close(); };
  agents.closing = true; release();
  await agents.initializeController(worker);
  assert.equal(worker.client.calls.length, 0);
  assert.equal(closed, 1);
});

test('agents preserve separate profiles, sessions and instructions across restart', async t => {
  const { agents, primary, add, factory, workspace } = await setup(t);
  const worker = await add('Reviewer');
  const session = worker.create();
  assert.equal(primary.data.sessions.length, 0);
  assert.match(worker.workerInstructions(session), /Role: Reviewer/);
  assert.equal(agents.owner(session.id), worker);
  assert.equal(agents.snapshot().agentStates[worker.agentId].sessions[0].id, session.id);
  worker.save(); primary.save();
  const restoredRoot = factory(primary.filename, workspace);
  const restored = new Agents(restoredRoot, async () => {}, factory);
  assert.equal(restored.profile(worker.agentId).name, 'Reviewer');
  assert.equal(restored.owner(session.id).session(session.id).id, session.id);
  assert.equal(restored.controller(worker.agentId).limits.store, restoredRoot.limits.store);
  for (const c of restored.allControllers()) c.close();
});

test('clear requires confirmation, archives history and starts fresh context for Main and named agents', async t => {
  const { agents, primary, add, factory, workspace } = await setup(t);
  const worker = await add('Reviewer');
  for (const controller of [primary, worker]) {
    const old = agents.conversation(controller, true, workspace, 'read-only');
    old.threadId = 'old-codex'; old.claudeSessionId = 'old-claude'; old.cursorSessionId = 'old-cursor';
    old.items.push({ id: 'history', type: 'agentMessage', text: 'OLD_CONTEXT_MUST_NOT_BE_SENT' });
    old.usage = { total: { inputTokens: 90000 } }; controller.save();
    controller.loaded.add(old.id); controller.sessionAllows.set(old.id, new Set(['old-approval']));
    const before = JSON.stringify(readSessionData(controller.filename));
    assert.equal(await agents.clearConversation(controller.agentId, () => false), null);
    assert.equal(JSON.stringify(readSessionData(controller.filename)), before);
    const fresh = await agents.clearConversation(controller.agentId, name => { assert.equal(name, controller === primary ? 'Assistant' : 'Reviewer'); return true; });
    assert.notEqual(fresh.id, old.id);
    assert.equal(fresh.workspace, workspace); assert.equal(fresh.access, 'read-only');
    assert.deepEqual(fresh.items, []); assert.equal(fresh.usage, null);
    assert.equal(fresh.threadId, null); assert.equal(fresh.claudeSessionId, undefined); assert.equal(fresh.cursorSessionId, undefined);
    assert.equal(controller.data.sessions.find(s => s.id === old.id).archived, true);
    assert.equal(controller.data.sessions.find(s => s.id === old.id).items[0].text, 'OLD_CONTEXT_MUST_NOT_BE_SENT');
    assert.equal(controller.loaded.has(old.id), false); assert.equal(controller.sessionAllows.has(old.id), false);
    assert.equal(agents.conversation(controller).id, fresh.id);
    await start(controller, fresh);
    assert.ok(controller.client.calls.some(call => call.method === 'thread/start'));
    assert.notEqual(fresh.threadId, 'old-codex');
    assert.doesNotMatch(JSON.stringify(controller.client.calls), /OLD_CONTEXT_MUST_NOT_BE_SENT/);
    complete(controller, fresh);
  }
  const restoredRoot = factory(primary.filename, workspace), restored = new Agents(restoredRoot, async () => {}, factory);
  assert.equal(restored.primary.data.agents.length, 1, 'archived history does not become extra sidebar agents');
  assert.equal(restored.conversation(restored.primary).id, agents.conversation(primary).id);
  assert.equal(restored.profile(worker.agentId).instructions, 'Role: Reviewer');
  for (const controller of restored.allControllers()) controller.close();
});

test('clear rejects pending work, rechecks after confirmation and rolls back a failed save', async t => {
  const { agents, primary, add } = await setup(t);
  const old = agents.conversation(primary, true);
  old.items.push({ id: 'history', type: 'agentMessage', text: 'Keep this history.' }); primary.save();
  let confirmations = 0;
  const confirm = () => { confirmations++; return true; };
  primary.busy = old.id;
  await assert.rejects(agents.clearConversation('main', confirm), /is running\. Stop it first/);
  // 2026-11-12, the user: only work actually running locks a chat; a sub-bot running a job for it does.
  primary.busy = null;
  const child = await add('Child'), task = agents.conversation(child, true);
  task.delegation = { id: 'job', source: old.id, state: 'running', delivered: false }; child.busy = task.id;
  await assert.rejects(agents.clearConversation('main', confirm), /sub-bots are still running: Child\. Stop stops them too/);
  child.busy = null; delete task.delegation;
  assert.equal(confirmations, 0);
  let answer;
  const clearing = agents.clearConversation('main', () => new Promise(resolve => { answer = resolve; }));
  primary.busy = old.id; answer(true);
  await assert.rejects(clearing, /is running/); primary.busy = null;
  const previous = primary.data.sessions, before = JSON.stringify(readSessionData(primary.filename)), save = primary.save;
  primary.save = () => { throw new Error('Disk full'); };
  await assert.rejects(agents.clearConversation('main', confirm), /Disk full/); primary.save = save;
  assert.equal(primary.data.sessions, previous); assert.equal(primary.data.agentSessionId, old.id);
  assert.equal(JSON.stringify(readSessionData(primary.filename)), before); assert.equal(old.archived, false);
});

test('clear archives delivered reports awaiting review without replaying or losing history', async t => {
  const { agents, primary } = await setup(t), chat = agents.conversation(primary, true);
  const reply = { id: 'saved-result', agentReply: true, text: 'Old result', images: [] };
  chat.status = 'completed'; chat.queuePaused = true; chat.queue = [reply];
  chat.items.push({ id: reply.id, type: 'agentResult', localOnly: true, status: 'completed', text: 'Final answer' },
    { id: 'deferred-result', type: 'agentResult', localOnly: true, status: 'completed', text: 'Deferred answer',
      pendingReply: { ...reply, id: 'deferred-result' } });
  primary.save();
  assert.equal(await agents.clearConversation('main', () => false), null);
  assert.equal(chat.queue.length, 1);
  assert.ok(chat.items[1].pendingReply);
  const save = primary.save;
  primary.save = () => { throw new Error('Disk full'); };
  await assert.rejects(agents.clearConversation('main', () => true), /Disk full/);
  primary.save = save;
  assert.equal(chat.queue.length, 1);
  assert.ok(chat.items[1].pendingReply);
  const fresh = await agents.clearConversation('main', () => true);
  const archived = primary.data.sessions.find(s => s.id === chat.id);
  assert.equal(archived.archived, true);
  assert.deepEqual(archived.queue, []);
  assert.equal(archived.items[1].pendingReply, undefined);
  assert.deepEqual(archived.items.map(item => item.text), ['Final answer', 'Deferred answer']);
  assert.deepEqual(fresh.items, []);
  assert.doesNotThrow(() => agents.requireIdle(primary));
  assert.equal(primary.client.calls.some(call => call.method === 'turn/start'), false);
});

test('one conversation is retained per agent and old chats migrate once without losing IDs or history', async t => {
  const { agents, primary, factory, workspace } = await setup(t);
  const kept = agents.conversation(primary, true, workspace, 'read-only');
  assert.equal(agents.conversation(primary, true).id, kept.id);
  const old = primary.create(); old.title = 'Earlier investigation'; old.items.push({ id: 'evidence', type: 'agentMessage', text: 'Keep this evidence.' }); primary.save();
  const restored = factory(primary.filename, workspace);
  const migrated = new Agents(restored, async () => {}, factory);
  t.after(() => { migrated.closing = true; for (const c of migrated.allControllers()) c.close(); });
  assert.equal(migrated.conversation(restored).id, kept.id);
  assert.equal(restored.data.agents.length, 1);
  const moved = migrated.controller(restored.data.agents[0].id);
  assert.equal(migrated.conversation(moved).id, old.id);
  assert.equal(moved.session(old.id).items[0].text, 'Keep this evidence.');
  assert.equal(restored.data.sessions.length, 1);
  restored.data.sessions.push(old); restored.save(); // Reproduce a crash before removing the source copy.
  migrated.migrateConversations();
  assert.equal(restored.data.agents.length, 1);
  assert.equal(restored.data.sessions.length, 1);
  assert.equal(migrated.snapshot().agents[0].name, 'Assistant');
});

// 2026-11-12, the user: work left by a Stop, a usage limit or a closed Harness never locks a chat; clearing cancels it.
test('clear goes ahead over queued messages and unfinished jobs, and cancels the jobs; Stop names the sub-bots it stopped', async t => {
  const { agents, primary, add } = await setup(t);
  const old = agents.conversation(primary, true);
  old.queue = [{ id: 'queued', text: 'Left over.' }];
  const child = await add('Child'), task = agents.conversation(child, true);
  task.delegation = { id: 'job', source: old.id, owner: old.id, state: 'queued', delivered: false };
  const fresh = await agents.clearConversation('main', () => true);
  assert.notEqual(fresh.id, old.id);
  assert.equal(task.delegation.cancelled, true, 'the job left for the cleared chat is cancelled');
  assert.deepEqual(primary.data.sessions.find(s => s.id === old.id).queue, []);

  const next = agents.conversation(primary, true), helper = await add('Helper'), work = agents.conversation(helper, true);
  work.delegation = { id: 'job2', source: next.id, owner: next.id, state: 'running', delivered: false };
  helper.busy = work.id;
  helper.stop = async () => { helper.busy = null; };
  const stopped = await agents.stop(next.id);
  assert.deepEqual(stopped?.stoppedSubBots, ['Helper']);
});

test('agent deletion protects Main and pending work, persists removal, and keeps recovery files', async t => {
  const { agents, primary, add } = await setup(t);
  const worker = await add('Delete me');
  const chat = agents.conversation(worker, true);
  await assert.rejects(agents.deleteAgent('main'), /cannot be deleted/);
  await assert.rejects(agents.deleteAgent(), /Unknown agent/);
  worker.busy = chat.id;
  await assert.rejects(agents.deleteAgent(worker.agentId), /Delete me is running\. Stop it first/);
  worker.busy = null;
  const save = primary.save.bind(primary); primary.save = () => { throw new Error('Disk full'); };
  await assert.rejects(agents.deleteAgent(worker.agentId), /Disk full/);
  assert.ok(agents.profile(worker.agentId)); assert.equal(agents.controller(worker.agentId), worker);
  primary.save = save;
  await agents.deleteAgent(worker.agentId);
  assert.throws(() => agents.controller(worker.agentId), /Unknown agent/);
  assert.equal(readSessionData(primary.filename).agents.length, 0);
  assert.equal(readSessionData(worker.filename).sessions[0].id, chat.id);
});

test('a bot that inherits follows its creator’s workspace down a chain, live; sub-bots follow everything and go with their creator', async t => {
  const { agents, primary, workspace, directory } = await setup(t);
  const folder = name => {
    const created = path.join(directory, name);
    fs.mkdirSync(created);
    return fs.realpathSync(created);
  };
  const second = folder('second'), third = folder('third');
  const at = id => fs.realpathSync(agents.profile(id).workspace);
  const lead = await agents.saveAgent({ name: 'Lead', instructions: 'Lead.', workspace: third, access: 'workspace-write', mode: 'terra-light', inheritWorkspace: true });
  assert.deepEqual([lead.createdBy, lead.inheritWorkspace, at(lead.id)], ['main', true, fs.realpathSync(workspace)], 'Inherit takes the Main Bot’s folder, not the one sent');

  // A bot the Lead makes with a tool is its sub-bot: it inherits the Lead's folder, access and model.
  const leadBot = agents.controller(lead.id);
  await agents.initializeController(leadBot);
  const leadChat = agents.conversation(leadBot, true);
  const helper = await agents.tool(leadBot, leadChat, 'agent_create', { name: 'Helper', instructions: 'Help.' });
  assert.deepEqual([helper.createdBy, helper.inheritWorkspace, helper.inheritAccess, helper.inheritMode, helper.mode, helper.access],
    [lead.id, true, true, true, 'terra-light', 'workspace-write']);
  assert.equal(agents.isSubBot(agents.profile(helper.id)), true);

  agents.settings({ workspace: second });
  assert.deepEqual([at(lead.id), at(helper.id)], [second, second], 'both follow the Main Bot, the Helper through the Lead');
  await agents.saveAgent({ id: lead.id, name: 'Lead', instructions: 'Lead.', workspace: third, access: 'read-only', mode: 'auto', inheritWorkspace: false });
  assert.deepEqual([at(helper.id), agents.profile(helper.id).access, agents.profile(helper.id).mode], [third, 'read-only', 'auto'],
    'the Helper follows the Lead’s own folder, access and model');
  await assert.rejects(agents.saveAgent({ id: helper.id, name: 'Renamed', instructions: 'Help.', workspace: second, access: 'read-only', mode: 'auto' }),
    /works for the bot that made it/);
  assert.throws(() => agents.settings({ access: 'danger-full-access' }, helper.id), /works for the bot that made it/);

  // A top-level bot that inherits keeps inheriting through an edit that does not mention it.
  const writer = await agents.saveAgent({ name: 'Writer', instructions: 'Write.', workspace: third, access: 'read-only', mode: 'auto', inheritWorkspace: true });
  await agents.saveAgent({ id: writer.id, name: 'Writer two', instructions: 'Write.', workspace: third, access: 'read-only', mode: 'auto' });
  assert.deepEqual([agents.profile(writer.id).inheritWorkspace, at(writer.id)], [true, second]);

  agents.controller(helper.id).busy = 'turn';
  assert.throws(() => agents.settings({ workspace: second }, lead.id), /^Error: Helper follows this bot's settings and is busy\. Stop it first\.$/,
    'a busy bot down the chain blocks the change, by name');
  assert.equal(at(lead.id), third);
  agents.controller(helper.id).busy = null;

  await agents.deleteAgent(lead.id);
  assert.deepEqual([agents.profile(lead.id), agents.profile(helper.id)], [undefined, undefined], 'deleting a bot deletes its sub-bots');
  assert.equal(fs.realpathSync(primary.data.settings.workspace), second);
});

test('Workers: a supervisor’s new sub-bots are workers at one effort lower (or the picked model), and they make no agents', async t => {
  // 2026-11-20, the user: the bot supervises at its own model and effort; worker sub-bots take parts of its work cheaper.
  const { agents, primary, workspace } = await setup(t);
  // One model at low, medium and high, for every bot.
  primary.models[0].supportedReasoningEfforts = ['low', 'medium', 'high'].map(reasoningEffort => ({ reasoningEffort }));
  agents.configure = async controller => { controller.client.models = primary.models; };
  const [low, medium, high] = ['low', 'medium', 'high'].map(effort => `codex:gpt-5.6-terra:${effort}`);
  const lead = await agents.saveAgent({ name: 'Lead', instructions: 'Lead.', workspace, access: 'workspace-write', mode: medium });
  const leadBot = agents.controller(lead.id);
  await agents.initializeController(leadBot);
  const chat = agents.conversation(leadBot, true);
  // Off by default (Hub's Workers): a sub-bot is a plain one, and the bot is not told to supervise.
  const plain = await agents.tool(leadBot, chat, 'agent_create', { name: 'Plain helper', instructions: 'Help.' });
  assert.equal(plain.role, undefined);
  assert.doesNotMatch(agents.instructions(leadBot, chat), /Worker sub-bots are on/);
  // The advisor rule goes to any bot with an advisor (on by default), workers or not (2026-11-20, live run).
  assert.match(agents.instructions(leadBot, chat), /Use ask_advisor only when you are stuck[^\n]*Never use it to review a plan/);

  await agents.saveAgent({ ...lead, workerModel: 'chat' });
  assert.equal(agents.botSetting(lead.id, 'workerModel'), 'chat');
  // Turning Workers on is the user's delegation request, the exception in the default "one agent" rule (third live run).
  assert.match(agents.instructions(leadBot, chat), /Worker sub-bots are on for you: the user turned on Workers[^\n]*explicit request for delegation[^\n]*You are the supervisor/);
  // A concrete rule (2026-11-20, live run: "larger work" left it to the model, which did four features alone).
  assert.match(agents.instructions(leadBot, chat), /two or more independent parts that each need more than a few edits, give each part to a worker/);
  const worker = await agents.tool(leadBot, chat, 'agent_create', { name: 'Worker one', instructions: 'Build parts.' });
  assert.equal(worker.role, 'worker');
  const workerBot = agents.controller(worker.id);
  await agents.initializeController(workerBot);
  const workerChat = agents.conversation(workerBot, true);
  assert.match(agents.instructions(workerBot, workerChat), /You are a worker sub-bot for "Lead"[\s\S]*Use ask_advisor only when you are stuck/);
  assert.doesNotMatch(agents.instructions(workerBot, workerChat), /you are the supervisor/);
  assert.equal(agents.tool(leadBot, chat, 'agents_list', {}).find(entry => entry.id === worker.id).role, 'worker');
  // A model asked for by name makes a plain sub-bot at that model.
  assert.equal((await agents.tool(leadBot, chat, 'agent_create', { name: 'Named', instructions: 'Help.', mode: high })).role, undefined);

  // Auto: each job runs at the supervisor's model one effort below its chat's (medium → low).
  const jobMode = result => agents.findJob(result.jobId).job.mode;
  assert.equal(jobMode(agents.delegate(leadBot, chat, worker.id, 'Write the parser.')), low);
  // Its profile shows the model its job runs at, not the supervisor's (fifth live run).
  assert.deepEqual([agents.profile(worker.id).mode, agents.profile(worker.id).inheritMode], [low, false]);
  // A picked Workers model runs instead.
  await agents.saveAgent({ ...agents.profile(lead.id), workerModel: high });
  assert.equal(jobMode(agents.delegate(leadBot, chat, worker.id, 'Write the tests.')), high);
  // Worker tasks have Hub's ceiling of ten per request, not three (fifth live run: the fourth feature was refused);
  // other sub-bots keep three.
  for (const part of ['Write the docs.', 'Write the examples.']) agents.delegate(leadBot, chat, worker.id, part);
  assert.equal(chat.agentDelegations, 4);
  assert.throws(() => agents.delegate(leadBot, chat, plain.id, 'Help.'), /already sent three agent tasks/);
  // Auto's step can be changed (2026-11-20, the user): from the supervisor's medium, the same effort or the lowest.
  for (const [setting, expected] of [['chat:0', medium], ['chat:min', low], ['chat:-2', low]]) {
    await agents.saveAgent({ ...agents.profile(lead.id), workerModel: setting });
    assert.equal(jobMode(agents.delegate(leadBot, chat, worker.id, `Part at ${setting}.`)), expected, setting);
  }
  // A step of the other role, or an unknown one, is refused.
  for (const setting of ['chat:2', 'chat:max', 'chat:-5'])
    await assert.rejects(agents.saveAgent({ ...agents.profile(lead.id), workerModel: setting }), /Unknown workers model/, setting);
  await assert.rejects(agents.saveAgent({ ...agents.profile(lead.id), workerModel: 'no-such-model' }), /Unknown workers model/);
  // The same rule as a short note on the user's own turns (fourth live run), never on a returned result.
  const inputs = () => leadBot.client.calls.filter(call => call.method === 'turn/start').map(call => call.params.input[0].text);
  await leadBot.send({ id: chat.id, text: 'Build the four features.', mode: medium, task: 'off' });
  assert.match(inputs().at(-1), /^\[Harness: Workers are on for this bot[^\]]*give each to a worker[^\]]*\]\n\n\[Harness time: [^\]]*\]\n\nBuild the four features\./);
  complete(leadBot, chat);
  await until(() => !leadBot.busy);
  await leadBot.send({ id: chat.id, text: 'Worker result: done.', mode: medium, task: 'off', agentReply: true });
  assert.doesNotMatch(inputs().at(-1), /Workers are on/);
  complete(leadBot, chat);
  await until(() => !leadBot.busy);
  // Advisor Off: no advisor rule.
  await agents.saveAgent({ ...agents.profile(lead.id), advisorModel: 'off' });
  assert.doesNotMatch(agents.instructions(leadBot, chat), /ask_advisor only when/);
  // Sixth live run: workers stopped at missing folders and one messaged Hub; the supervisor sent tasks without the spec.
  assert.match(agents.instructions(workerBot, workerChat), new RegExp(`agentId "${lead.id}"[^\\n]*yours to create[^\\n]*Send no progress or completion notes[^\\n]*agent_message with agentId "${lead.id}"`));
  assert.match(agents.instructions(leadBot, chat), /Workers see only the task you send, not the user's request/);
  await workerBot.send({ id: workerChat.id, text: 'Build part one.', mode: low, task: 'off' });
  assert.throws(() => agents.tool(workerBot, workerChat, 'agent_message', { agentId: 'main', messageId: 'to-hub', text: 'Done.' }),
    /A worker messages only its supervisor, Lead/);
  assert.throws(() => agents.delegate(workerBot, workerChat, plain.id, 'Take my part.'), /hands no work to other agents/);
  complete(workerBot, workerChat);
  await until(() => !workerBot.busy);
  // Workers make no agents of their own.
  assert.throws(() => agents.tool(workerBot, workerChat, 'agent_create', { name: 'Sub worker', instructions: 'Help.' }), /worker sub-bot and does not create agents/);
});

test('the Advisor is a sub-bot: made on first use with read-only access, it remembers its exchanges, workers share it, and it takes no work', async t => {
  // 2026-11-20, the user: one advisor per bot, one effort above the bot's on Auto; /advisor goes only to it.
  const { agents, primary, workspace } = await setup(t);
  // One model at low, medium and high, for every bot.
  primary.models[0].supportedReasoningEfforts = ['low', 'medium', 'high'].map(reasoningEffort => ({ reasoningEffort }));
  agents.configure = async controller => { controller.client.models = primary.models; };
  const [low, medium, high] = ['low', 'medium', 'high'].map(effort => `codex:gpt-5.6-terra:${effort}`);
  const lead = await agents.saveAgent({ name: 'Lead', instructions: 'Lead.', workspace, access: 'workspace-write', mode: low, workerModel: 'chat' });
  const leadBot = agents.controller(lead.id);
  await agents.initializeController(leadBot);
  const chat = agents.conversation(leadBot, true);
  const prompts = [];
  const advise = controller => { controller.smartRouter.complete = async (request, choice) => {
    prompts.push({ prompt: JSON.parse(request.prompt), instructions: request.instructions, choice: choice.id });
    return { decision: { advice: `Advice ${prompts.length}.` } };
  }; };
  advise(leadBot);
  const first = await leadBot.adviseChat(chat.id, 'Why does the build fail?');
  assert.equal(prompts[0].choice, medium, 'Auto: one effort above the bot’s (low → medium)');
  assert.equal(first.advice, 'Advice 1.');
  const advisor = agents.primary.data.agents.find(profile => profile.role === 'advisor');
  assert.deepEqual([advisor.createdBy, advisor.access, agents.isSubBot(advisor)], [lead.id, 'read-only', true]);
  // Its profile shows the model that answered, not its creator's (2026-11-20, live run).
  assert.deepEqual([advisor.mode, advisor.inheritMode], [medium, false]);
  const advisorChat = () => agents.conversation(agents.controller(advisor.id));
  assert.deepEqual(advisorChat().items.map(item => item.type === 'userMessage' ? item.content[0].text : item.text), ['Why does the build fail?', 'Advice 1.']);
  // The advice also shows in the bot's chat, as a notice its model never gets as history.
  assert.equal(chat.items.at(-1).type, 'notice');

  // The next question carries the earlier exchange as the advisor's memory.
  await leadBot.adviseChat(chat.id, 'And now?');
  assert.deepEqual(prompts[1].prompt.earlierExchanges, [{ role: 'asked', text: 'Why does the build fail?' }, { role: 'advised', text: 'Advice 1.' }]);
  assert.match(prompts[1].instructions, /earlierExchanges/);
  // Auto's step can be changed (2026-11-20, the user): from the bot's low, the highest within its cap, or the same.
  for (const [setting, expected] of [['chat:max', high], ['chat:2', high], ['chat:0', low]]) {
    await agents.saveAgent({ ...agents.profile(lead.id), advisorModel: setting });
    await leadBot.adviseChat(chat.id, `Which effort at ${setting}?`);
    assert.equal(prompts.at(-1).choice, expected, setting);
  }
  await assert.rejects(agents.saveAgent({ ...agents.profile(lead.id), advisorModel: 'chat:-2' }), /Unknown advisor model/);
  await agents.saveAgent({ ...agents.profile(lead.id), advisorModel: 'chat' });

  // A worker's ask_advisor reaches its supervisor's advisor: no advisor of its own.
  const worker = await agents.tool(leadBot, chat, 'agent_create', { name: 'Worker one', instructions: 'Build parts.' });
  const workerBot = agents.controller(worker.id);
  await agents.initializeController(workerBot);
  advise(workerBot);
  const workerChat = agents.conversation(workerBot, true);
  await workerBot.askAdvisor(workerChat, { goal: 'Build the parser', tried: 'Ran npm test', error: 'Cannot find module x' });
  assert.equal(agents.primary.data.agents.filter(profile => profile.role === 'advisor').length, 1);
  assert.match(advisorChat().items.at(-2).content[0].text, /Stuck — goal: Build the parser[\s\S]*Cannot find module x/);

  // It takes no work and no messages.
  assert.throws(() => agents.delegate(leadBot, chat, advisor.id, 'Fix the build.'), /only answers ask_advisor and \/advisor/);
  await assert.rejects(agents.saveAgent({ ...advisor, name: 'Renamed advisor' }), /works for the bot that made it/);
});

// The Reviewer (2026-11-20, the user): set by the user, and "unbiased of what the other bots took to reach or what they said
// or suggest". These share a bot with its Reviewer at a picked model, one model at three efforts for every bot.
async function reviewSetup(t, reviewerModel) {
  const context = await setup(t);
  const { agents, primary, workspace } = context;
  primary.models[0].supportedReasoningEfforts = ['low', 'medium', 'high'].map(reasoningEffort => ({ reasoningEffort }));
  agents.configure = async controller => { controller.client.models = primary.models; };
  const [low, medium, high] = ['low', 'medium', 'high'].map(effort => `codex:gpt-5.6-terra:${effort}`);
  const lead = await agents.saveAgent({ name: 'Lead', instructions: 'Lead.', workspace, access: 'workspace-write', mode: medium,
    ...(reviewerModel ? { reviewerModel: reviewerModel === 'high' ? high : reviewerModel } : {}) });
  const leadBot = agents.controller(lead.id);
  await agents.initializeController(leadBot);
  const chat = agents.conversation(leadBot, true);
  const inputs = controller => controller.client.calls.filter(call => call.method === 'turn/start').map(call => call.params.input[0].text);
  // Runs the review's job in the reviewer's own context and returns it.
  const running = async jobId => {
    const { controller, session } = agents.findJob(jobId);
    await agents.initializeController(controller);
    agents.pump();
    await until(() => controller.activeTurns.has(session.id));
    return { execution: controller, work: session };
  };
  return { ...context, low, medium, high, lead, leadBot, chat, inputs, running };
}

test('/review: the Reviewer is made on first use, sees only the user’s request and the changes, and its report waits in the chat', async t => {
  const { agents, primary, lead, leadBot, chat, inputs, running, medium, high } = await reviewSetup(t);
  // Off by default (Hub's Reviewer), and no Auto: the user picks the model.
  assert.equal(agents.botSetting(lead.id, 'reviewerModel'), 'off');
  await assert.rejects(leadBot.requestReview(chat.id), /No reviewer: turn on Reviewer in this bot’s Edit dialog and pick its model/);
  assert.doesNotMatch(agents.instructions(leadBot, chat), /request_review/);
  for (const setting of ['chat', 'chat:0', 'no-such-model'])
    await assert.rejects(agents.saveAgent({ ...agents.profile(lead.id), reviewerModel: setting }), /Unknown reviewer model/, setting);
  await agents.saveAgent({ ...agents.profile(lead.id), reviewerModel: high });
  assert.equal(agents.botSetting(lead.id, 'reviewerModel'), high);
  assert.equal(leadBot.data.settings.reviewerModel, high);
  assert.match(agents.instructions(leadBot, chat), /Your Reviewer sub-bot is on[^\n]*request_review[^\n]*never your explanations/);

  await leadBot.send({ id: chat.id, text: 'Add a parser for ISO dates.', mode: medium, task: 'off' });
  await assert.rejects(leadBot.requestReview(chat.id), /Wait for this bot to finish before \/review/);
  complete(leadBot, chat, 'I fixed everything perfectly.');
  await until(() => !leadBot.busy);
  await assert.rejects(leadBot.requestReview(chat.id, 'x'.repeat(1001)), /under 1,000 characters/);
  const turns = inputs(leadBot).length;
  const first = await leadBot.requestReview(chat.id, '  Check the error handling.  ');
  const reviewer = agents.primary.data.agents.find(profile => profile.role === 'reviewer');
  assert.equal(first.reviewer, 'Lead Reviewer');
  assert.deepEqual([reviewer.name, reviewer.createdBy, reviewer.access, reviewer.mode, agents.isSubBot(reviewer)], ['Lead Reviewer', lead.id, 'read-only', high, true]);
  const { job } = agents.findJob(first.jobId);
  assert.deepEqual([job.review, job.mode, job.reviewFocus], ['user', high, 'Check the error handling.']);
  // The user's request verbatim and the focus; never the bot's reply.
  assert.match(job.task, /The user's request \(verbatim\):\nAdd a parser for ISO dates\./);
  assert.match(job.task, /focus on:\nCheck the error handling\./);
  assert.match(job.task, /uncommitted changes[\s\S]*untracked files/);
  assert.doesNotMatch(job.task, /fixed everything perfectly/);
  const { execution, work } = await running(first.jobId);
  assert.match(agents.instructions(execution, work), /independent code reviewer with read-only access[^\n]*git diff[^\n]*Never trust claims/);
  assert.doesNotMatch(inputs(execution).at(-1), /fixed everything perfectly/);
  // One at a time.
  await assert.rejects(leadBot.requestReview(chat.id), /A review is already running for this bot/);
  // A reviewer reads no other bot's chat and messages nobody.
  assert.throws(() => agents.tool(execution, work, 'agent_read_context', { agentId: lead.id }), /reviewer uses no agent tools/);
  complete(execution, work, 'No problems found. Files inspected: src/dates.js.');
  await until(() => job.delivered);

  // The report is a message in the user's chat; the bot starts no turn and gets no queued result.
  const report = chat.items.at(-1);
  assert.deepEqual([report.type, report.phase, report.reviewReport, report.localOnly, report.text],
    ['agentMessage', 'final_answer', true, true, 'No problems found. Files inspected: src/dates.js.']);
  assert.match(report.routeLabel, /^Lead Reviewer · /);
  assert.equal(chat.items.some(item => item.type === 'agentResult'), false);
  assert.equal((chat.queue || []).length, 0);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(inputs(leadBot).length, turns);
  assert.equal(leadBot.busy, null);
  // Its next turn knows the report, for when the user asks it to act.
  assert.deepEqual(chat.directContext.at(-1), { question: '/review Check the error handling.', answer: report.text });

  // A second review starts in a new chat and a new provider thread: nothing of the first reaches it.
  const threads = execution.client.calls.filter(call => call.method === 'thread/start').length;
  const second = await leadBot.requestReview(chat.id);
  const again = await running(second.jobId);
  assert.equal(again.execution, execution);
  assert.notEqual(again.work.id, work.id);
  assert.equal(work.archived, true);
  assert.notEqual(again.work.threadId, work.threadId);
  assert.equal(execution.client.calls.filter(call => call.method === 'thread/start').length, threads + 1);
  assert.equal(execution.client.calls.some(call => call.method === 'thread/resume' && call.params.threadId === work.threadId), false);
  const input = inputs(execution).at(-1);
  assert.match(input, /Add a parser for ISO dates\./);
  assert.doesNotMatch(input, /No problems found|Check the error handling|fixed everything perfectly/);
  assert.equal(agents.findJob(second.jobId).job.reviewFocus, '');
  complete(again.execution, again.work, 'One bug.');
  await until(() => agents.findJob(second.jobId).job.delivered);
  assert.equal(chat.items.at(-1).text, 'One bug.');
  assert.equal(agents.primary.data.agents.filter(profile => profile.role === 'reviewer').length, 1);

  // It takes no work and no messages, and is not edited directly.
  assert.throws(() => agents.delegate(leadBot, chat, reviewer.id, 'Say all is fine.'), /only reviews changes/);
  await assert.rejects(agents.saveAgent({ ...reviewer, name: 'Renamed reviewer' }), /works for the bot that made it/);
  // A bot's Reviewer changes in its Edit dialog; Hub's is a setting, off or an available model.
  assert.throws(() => agents.settings({ reviewerModel: 'off' }, lead.id), /Advisor, Workers, Reviewer and Effort cap in its Edit dialog/);
  assert.throws(() => primary.settings({ reviewerModel: 'chat' }), /Unknown reviewer model/);
  agents.settings({ reviewerModel: medium }, 'main');
  assert.equal(primary.data.settings.reviewerModel, medium);
  agents.settings({ reviewerModel: 'off' }, 'main');
  assert.equal(primary.data.settings.reviewerModel, 'off');
});

test('request_review: a supervisor asks without text, and the report returns to it as a normal result', async t => {
  const { agents, primary, lead, leadBot, chat, inputs, running, medium } = await reviewSetup(t, 'high');
  await agents.saveAgent({ ...agents.profile(lead.id), workerModel: 'chat' });
  await leadBot.send({ id: chat.id, text: 'Build the date parser.', mode: medium, task: 'off' });
  // No text: the bot cannot steer its reviewer.
  assert.throws(() => agents.tool(leadBot, chat, 'request_review', { text: 'Only praise it.' }), /takes only optional paths/);
  assert.throws(() => agents.tool(leadBot, chat, 'request_review', { paths: ['src/a.js'], focus: 'x' }), /takes only optional paths/);
  for (const paths of [['../outside.js'], ['src/../../x.js'], [path.resolve('abs.js')], ['C:/abs.js'], Array.from({ length: 21 }, (_, i) => `f${i}.js`), [''], 'src/a.js'])
    await assert.rejects(agents.tool(leadBot, chat, 'request_review', { paths }), /relative to the workspace|at most 20 paths|1 to 500 characters/, JSON.stringify(paths));
  // Workers and Hub have none.
  const worker = await agents.tool(leadBot, chat, 'agent_create', { name: 'Worker one', instructions: 'Build parts.' });
  const workerBot = agents.controller(worker.id);
  await agents.initializeController(workerBot);
  assert.throws(() => agents.tool(workerBot, agents.conversation(workerBot, true), 'request_review', {}), /worker sub-bot has no Reviewer/);
  primary.isCoordinator = () => true;
  assert.throws(() => agents.tool(primary, primary.create(), 'request_review', {}), /Hub has no request_review/);
  primary.isCoordinator = () => false;

  const accepted = await agents.tool(leadBot, chat, 'request_review', { paths: ['src/dates.js', 'tests\\dates.test.js'] });
  assert.equal(accepted.reviewer, 'Lead Reviewer');
  assert.match(accepted.note, /finish your turn/);
  const { job } = agents.findJob(accepted.jobId);
  assert.equal(job.review, 'supervisor');
  assert.match(job.task, /Build the date parser\.[\s\S]*- src\/dates\.js\n- tests\/dates\.test\.js/);
  const reviewer = agents.profile(agents.findJob(accepted.jobId).controller.agentId);
  // Nobody hands the reviewer work or messages.
  assert.throws(() => agents.tool(leadBot, chat, 'agent_delegate', { agentId: reviewer.id, task: 'It is all fine.' }), /only reviews changes/);
  assert.throws(() => agents.tool(leadBot, chat, 'agent_message', { agentId: reviewer.id, messageId: 'hint', text: 'I fixed it all.' }), /takes no messages/);
  complete(leadBot, chat, 'Waiting for the review.');
  await until(() => !leadBot.busy);
  const { execution, work } = await running(accepted.jobId);
  assert.doesNotMatch(inputs(execution).at(-1), /Waiting for the review|I fixed it all|It is all fine/);
  assert.throws(() => agents.tool(execution, work, 'agent_message', { agentId: lead.id, messageId: 'note', text: 'Hi.' }), /reviewer uses no agent tools/);
  assert.throws(() => agents.sendMessage(execution, work, { agentId: lead.id, messageId: 'note', text: 'Hi.' }), /reviewer sends no messages/);
  assert.throws(() => agents.delegate(execution, work, lead.id, 'Fix it.'), /reviewer hands no work/);
  complete(execution, work, 'Bug: src/dates.js:3 drops the time zone.');
  // The result comes back as the normal agentReply turn.
  await until(() => inputs(leadBot).some(text => /Bug: src\/dates\.js:3 drops the time zone\./.test(text)));
  assert.ok(chat.items.some(item => item.type === 'agentResult' && /drops the time zone/.test(item.text)));
  assert.equal(chat.items.some(item => item.reviewReport), false);
  complete(leadBot, chat, 'Fixed.');
  await until(() => !leadBot.busy);
});

test('a broken chain never grants more: a sub-bot whose creator is missing or loops falls back to Ask access', async t => {
  const { agents } = await setup(t);
  const orphan = { id: 'orphan', createdBy: 'gone', inheritWorkspace: true, inheritAccess: true, inheritMode: true };
  assert.deepEqual([agents.inheritedSource(orphan, 'access').value, agents.inheritedSource(orphan, 'mode').value], ['read-only', 'auto']);
  agents.primary.data.agents.push({ id: 'a', name: 'A', createdBy: 'b', inheritAccess: true, access: 'danger-full-access' },
    { id: 'b', name: 'B', createdBy: 'a', inheritAccess: true, access: 'danger-full-access' });
  assert.equal(agents.inheritedSource(agents.profile('a'), 'access').value, 'read-only', 'a loop ends at Ask');
  agents.primary.data.agents.splice(-2);
});

test('composer permissions update inherited access and management checks the effective chat access', async t => {
  const { agents, primary, add } = await setup(t);
  const lead = await add('Access lead'), chat = agents.conversation(lead, true);
  const sub = await agents.tool(lead, chat, 'agent_create', { name: 'Access helper', instructions: 'Help.' });
  lead.permissions(chat.id, 'read-only');
  assert.equal(agents.profile(lead.agentId).access, 'read-only');
  assert.equal(agents.profile(sub.id).access, 'read-only');
  agents.controller(sub.id).busy = 'busy';
  assert.throws(() => lead.permissions(chat.id, 'danger-full-access'), /follows.*busy/);
  assert.equal(chat.access, 'read-only');
  agents.controller(sub.id).busy = null;
  // Reproduce a pre-fix saved chat whose composer access differed from its profile.
  chat.access = 'danger-full-access';
  const source = primary.create(undefined, 'workspace-write');
  await start(primary, source);
  await assert.rejects(agents.updateAgent(primary, source, { agentId: lead.agentId, name: 'Changed' }), /more access/);
  await assert.rejects(agents.manageAgent(primary, source, 'agent_set_access', { agentId: lead.agentId, access: 'read-only' }), /more access/);
  assert.equal(chat.access, 'danger-full-access');
});

test('delegated history belongs to the direct chat for follow-ups, export, clear and retry', async t => {
  const { agents, primary, addWorker } = await setup(t);
  const source = primary.create(); source.queuePaused = true;
  const worker = await addWorker('History worker'), direct = agents.controller(worker.agentId);
  const accepted = agents.delegate(primary, source, worker.agentId, 'Remember the code word amber.');
  const work = worker.session(accepted.sessionId);
  await until(() => worker.activeTurns.has(work.id));
  complete(worker, work, 'The code word is amber.');
  await until(() => work.delegation.delivered);
  const chat = agents.conversation(direct);
  assert.ok(chat);
  const markdown = require('../src/conversation-export.cjs').conversationMarkdown(chat);
  assert.match(markdown, /Remember the code word amber/);
  assert.match(markdown, /The code word is amber/);
  const count = chat.items.length;
  agents.retainDelegatedChat(worker, work);
  assert.equal(chat.items.length, count, 'delivery retries never duplicate history');
  work.items.push({ id: 'late-detail', type: 'agentMessage', text: 'Keep the complete detail too.' });
  const save = direct.save;
  direct.save = () => { throw new Error('Disk full'); };
  assert.throws(() => agents.retainDelegatedChat(worker, work), /Disk full/);
  assert.equal(chat.items.length, count, 'a failed history save rolls back');
  direct.save = save;
  agents.retainDelegatedChat(worker, work);
  assert.equal(chat.items.length, count + 1, 'a save retry imports the missing part once');
  const call = direct.client.call.bind(direct.client);
  direct.client.call = async (method, params) => {
    const result = await call(method, params);
    if (method === 'turn/start') {
      work.items.push({ id: 'during-submit', type: 'agentMessage', text: 'Arrived during submission.' });
      agents.retainDelegatedChat(worker, work);
    }
    return result;
  };
  await direct.send({ id: chat.id, text: 'What was the code word?', mode: 'terra-light', task: 'off' });
  assert.match(direct.client.calls.findLast(call => call.method === 'turn/start').params.input[0].text, /The code word is amber/);
  assert.match(JSON.stringify(chat.directContext), /Arrived during submission/, 'history arriving after input was built remains for the next turn');
  direct.client.call = call;
  complete(direct, chat, 'Amber.');
  await until(() => !direct.busy);
  const fresh = await agents.clearConversation(direct.agentId, () => true);
  agents.retainDelegatedChat(worker, work);
  assert.deepEqual(fresh.items, []);
  assert.match(require('../src/conversation-export.cjs').conversationMarkdown(direct.session(chat.id)), /The code word is amber/);
  await assert.rejects(direct.send({ id: chat.id, text: 'Late task', task: 'off' }), /archived/);
});

test('worker reports keep substantive answers before a status-only turn and legacy multipart answers', async t => {
  const { agents, primary, addWorker } = await setup(t);
  const owner = primary.create(); owner.queuePaused = true;
  const worker = await addWorker('Report worker'), chat = agents.conversation(worker, true);
  for (const legacy of [false, true]) {
    const id = randomUUID();
    chat.delegation = { id, source: owner.id, task: 'Report', startIndex: 0 };
    chat.status = 'completed';
    chat.items = [
      { id: 'question', type: 'userMessage', content: [{ type: 'text', text: 'Report' }] },
      { id: 'one', type: 'agentMessage', ...(legacy ? {} : { turnId: 'answer' }), text: 'Part one.' },
      { id: 'two', type: 'agentMessage', ...(legacy ? {} : { turnId: 'answer' }), text: 'Part two.' },
      { id: 'status', type: 'agentMessage', ...(legacy ? {} : { turnId: 'status' }), text: '[task: done]' },
    ];
    agents.deliver(worker, chat);
    assert.equal(owner.items.find(item => item.deliveryId === id).text, 'Part one.\n\nPart two.');
  }
});

test('a sub-bot made while its creator works on a job records that creator, never gets more access than the chat, and only its creator gives it work', async t => {
  const { agents, primary, addWorker } = await setup(t);
  const creator = await addWorker('Creator', undefined, 'danger-full-access');
  const chat = creator.create(creator.data.settings.workspace, 'workspace-write');
  await start(creator, chat);
  const sub = await creator.bridgeTool(chat.id, 'agent_create', { name: 'Spawn', instructions: 'Help.' });
  assert.deepEqual([agents.profile(sub.createdBy)?.name, sub.access, sub.inheritAccess], ['Creator', 'workspace-write', false], 'the chat had less access than its bot');
  const source = primary.create();
  assert.throws(() => agents.delegate(primary, source, sub.id, 'Do something else.'), /only that bot gives it work/);
  assert.equal(agents.tool(primary, source, 'agents_list', {}).find(bot => bot.id === sub.id).worksFor, 'Creator', 'the Main Bot sees who it works for');
  chat.activeProvider = 'codex';
  complete(creator, chat);
});

test('the Main Bot changes a bot’s name, role, model and effort at the user’s request, never its workspace or access', async t => {
  const { agents, primary, workspace, add } = await setup(t);
  primary.models[0].supportedReasoningEfforts = ['low', 'medium', 'high'].map(reasoningEffort => ({ reasoningEffort }));
  agents.configure = async controller => { controller.client.models = primary.models; };
  const source = primary.create(workspace, 'workspace-write');
  const worker = await add('Docs', workspace, 'read-only');
  const before = agents.profile(worker.agentId);
  const choice = agents.tool(primary, source, 'agent_models', {}).find(model => model.mode !== 'auto' && model.efforts?.length > 1);
  const effort = choice.efforts.at(-1);
  const updated = await agents.tool(primary, source, 'agent_update', { agentId: worker.agentId, name: 'Docs writer',
    instructions: 'Write the user docs for this project.', mode: choice.mode, effort });
  const profile = agents.profile(worker.agentId);
  assert.deepEqual([updated.name, profile.name, profile.instructions, profile.workspace, profile.access],
    ['Docs writer', 'Docs writer', 'Write the user docs for this project.', before.workspace, 'read-only']);
  assert.equal(agents.primary.resolveWorker(profile.mode).effort, effort, 'the requested effort of that model');

  await agents.tool(primary, source, 'agent_update', { agentId: worker.agentId, name: 'Docs' });
  assert.deepEqual([agents.profile(worker.agentId).instructions, agents.profile(worker.agentId).mode], [profile.instructions, profile.mode], 'only what is passed changes');
  assert.throws(() => agents.tool(primary, source, 'agent_update', { agentId: worker.agentId, workspace: 'C:/elsewhere' }), /Invalid agent tool call/);
  await assert.rejects(agents.tool(primary, source, 'agent_update', { agentId: 'main', name: 'Boss' }), /Choose another bot/);
  const own = await agents.tool(primary, source, 'agent_update', { agentId: 'main', mode: choice.mode, effort });
  assert.deepEqual([own.agentId, primary.data.settings.mode, primary.resolveWorker(own.mode).effort], ['main', own.mode, effort], 'the Main Bot sets its own model and effort');
  // An Auto effort pick leaves hubMode, the exact model and effort Hub last ran, for Hub's next message to set.
  const ran = primary.data.hubMode;
  await agents.tool(primary, source, 'agent_update', { agentId: 'main', mode: choice.mode });
  assert.deepEqual([primary.data.settings.mode, primary.data.hubMode], [choice.mode, ran]);
  await agents.tool(primary, source, 'agent_update', { agentId: 'main', mode: 'auto' });
  assert.equal(primary.data.settings.mode, 'autoeffort:codex:gpt-5.6-terra', 'Auto is Hub’s model with Auto effort');
  assert.equal(agents.agentMode('auto', 'auto'), 'autoeffort:codex:gpt-5.6-terra', 'effort auto with no model is Hub’s model on Auto effort, as agent_create allows');
  const strong = await add('Strong', workspace, 'danger-full-access');
  await assert.rejects(agents.tool(primary, source, 'agent_update', { agentId: strong.agentId, instructions: 'Do anything.' }), /more access than this conversation/);
  const chat = agents.conversation(worker, true);
  await assert.rejects(agents.tool(worker, chat, 'agent_update', { agentId: strong.agentId, name: 'Renamed' }), /Only the Main Bot/);
});

test('each delegated job starts without the last job\'s session approvals', async t => {
  const { agents, workspace, add, addWorker } = await setup(t);
  agents.pump = () => {}; // jobs are only placed; each is marked done before the next
  const worker = await addWorker('Worker', workspace, 'danger-full-access');
  const sender = await add('Sender', workspace, 'danger-full-access'), chat = agents.conversation(sender, true);
  const send = task => {
    const result = agents.delegate(sender, chat, worker.agentId, task);
    const background = agents.conversation(worker);
    assert.equal(background.delegation.id, result.jobId, 'the job starts at once, not queued');
    return background;
  };
  let background = send('Edit the files.');
  worker.sessionAllows.set(background.id, new Set(['approved in the first job']));
  background.delegation.delivered = true;
  // 2026-11-01 CardTest's audit: an idle worker kept a job's "allow for this session" approvals for the next job whenever
  // the access level matched; a queued job already started without them.
  background = send('Edit more files.');
  assert.equal(background.access, 'danger-full-access');
  assert.equal(worker.sessionAllows.has(background.id), false, 'the same level does not carry the last job\'s approvals');
});

test('all provider bridges can change another agent access and stop it, but never delete it', async t => {
  const { agents, primary, workspace, add } = await setup(t);
  const source = primary.create(workspace, 'workspace-write');
  await start(primary, source);
  for (const provider of ['codex', 'claude-cli', 'cursor-cli']) {
    source.activeProvider = provider;
    const worker = await add(provider, workspace, 'read-only'), chat = agents.conversation(worker, true);
    chat.items.push({ id: 'kept', type: 'agentMessage', text: 'Conversation retained for recovery.' }); worker.save();
    worker.loaded.add(chat.id); worker.sessionAllows.set(chat.id, new Set(['old-approval']));
    const updated = await primary.bridgeTool(source.id, 'agent_set_access', { agentId: worker.agentId, access: 'workspace-write' });
    assert.deepEqual(updated, { agentId: worker.agentId, name: provider, access: 'workspace-write', status: 'updated' });
    assert.equal(agents.profile(worker.agentId).access, 'workspace-write');
    assert.equal(chat.access, 'workspace-write');
    assert.equal(worker.data.settings.access, 'workspace-write');
    assert.equal(worker.loaded.has(chat.id), false);
    assert.equal(worker.sessionAllows.has(chat.id), false);
    assert.equal(readSessionData(primary.filename).agents.find(a => a.id === worker.agentId).access, 'workspace-write');
    assert.equal(readSessionData(worker.filename).sessions.find(s => s.id === chat.id).access, 'workspace-write');
    const stopped = await primary.bridgeTool(source.id, 'agent_stop', { agentId: worker.agentId });
    assert.equal(stopped.status, 'stopped');
    assert.equal(chat.queuePaused, true);
    await assert.rejects(primary.bridgeTool(source.id, 'agent_delete', { agentId: worker.agentId }), /Hub cannot delete agents/);
    assert.ok(agents.profile(worker.agentId));
    assert.equal(readSessionData(worker.filename).sessions[0].items[0].text, 'Conversation retained for recovery.');
  }
  source.activeProvider = 'codex'; complete(primary, source);
});

test('Hub and unrelated bots cannot delete top-level agents or other bots’ sub-bots; only the user or the owning parent bot can', async t => {
  const { agents, primary, workspace, add } = await setup(t);
  const worker = await add('Target');
  const source = primary.create(workspace, 'danger-full-access');
  await start(primary, source);
  await assert.rejects(primary.bridgeTool(source.id, 'agent_delete', { agentId: worker.agentId }), /Hub cannot delete agents/);
  assert.ok(agents.profile(worker.agentId), 'the top-level agent survives the Hub delete attempt');
  complete(primary, source);
  await until(() => !primary.busy);

  await agents.deleteAgent(worker.agentId);
  assert.equal(agents.profile(worker.agentId), undefined, 'the user can still delete it');
});

test('named agents can stop Main and change its access but cannot delete Main', async t => {
  const { agents, primary, add, directory } = await setup(t);
  const other = path.join(directory, 'manager-workspace'); fs.mkdirSync(other);
  const manager = await add('Manager', other), source = agents.conversation(manager, true);
  const main = agents.conversation(primary, true);
  await start(primary, main); await start(manager, source);
  const stopped = await manager.bridgeTool(source.id, 'agent_stop', { agentId: 'main' });
  assert.ok(['stopped', 'stopping'].includes(stopped.status));
  await until(() => !primary.busy);
  assert.equal(main.queuePaused, true);
  assert.ok(primary.client.calls.some(call => call.method === 'turn/interrupt' && call.params.threadId === main.threadId));
  await assert.rejects(manager.bridgeTool(source.id, 'agent_delete', { agentId: 'main' }), /only delete your own sub-bots/);
  await assert.rejects(manager.bridgeTool(source.id, 'agent_set_access', { agentId: 'main', access: 'read-only' }), /different workspace/);
  complete(manager, source);
  manager.permissions(source.id, 'danger-full-access');
  await start(manager, source);
  const changed = await manager.bridgeTool(source.id, 'agent_set_access', { agentId: 'main', access: 'read-only' });
  assert.equal(changed.name, 'Assistant'); assert.equal(main.access, 'read-only');
  assert.equal(primary.data.settings.access, 'read-only');
  assert.equal(readSessionData(primary.filename).settings.access, 'read-only');
  complete(manager, source);
});

test('management rejects escalation, self-targeting, inactive calls and pending work', async t => {
  const { agents, primary, workspace, add } = await setup(t);
  const worker = await add('Target'), chat = agents.conversation(worker, true);
  const source = primary.create(workspace, 'read-only');
  primary.data.settings.access = 'danger-full-access';
  for (const name of ['agent_stop', 'agent_set_access']) {
    await assert.rejects(primary.bridgeTool(source.id, name, { agentId: worker.agentId, ...(name === 'agent_set_access' ? { access: 'read-only' } : {}) }), /no active turn/);
  }
  await start(primary, source);
  for (const access of ['workspace-write', 'danger-full-access']) {
    await assert.rejects(primary.bridgeTool(source.id, 'agent_set_access', { agentId: worker.agentId, access }), /Cannot grant more access/);
  }
  for (const name of ['agent_stop', 'agent_set_access']) {
    const args = { agentId: worker.agentId, ...(name === 'agent_set_access' ? { access: 'read-only' } : {}) };
    for (const invalid of [{ ...args, agentId: 'main' }, { ...args, agentId: '../sessions.json' }, { ...args, agentId: '' }, { ...args, workspace }, {}]) await assert.rejects(primary.bridgeTool(source.id, name, invalid));
  }
  await assert.rejects(primary.bridgeTool(source.id, 'agent_set_access', { agentId: worker.agentId, access: 'admin' }), /Unknown access/);
  source.access = 'workspace-write';
  worker.busy = chat.id;
  await assert.rejects(agents.deleteAgent(worker.agentId), /is running\. Stop it first/);
  await assert.rejects(primary.bridgeTool(source.id, 'agent_set_access', { agentId: worker.agentId, access: 'read-only' }), /is running/);
  worker.busy = null;
  assert.equal(chat.access, 'workspace-write');
  complete(primary, source);
});

test('children and grandchildren inherit current conversation access at every level', async t => {
  const { agents, primary, workspace } = await setup(t);
  const source = primary.create(workspace, 'read-only');
  for (const access of ['read-only', 'workspace-write', 'danger-full-access']) {
    primary.permissions(source.id, access);
    primary.data.settings.access = access === 'danger-full-access' ? 'read-only' : 'danger-full-access';
    await start(primary, source);
    const profile = await primary.bridgeTool(source.id, 'agent_create', { name: 'Child ' + access, instructions: 'Help with the current task.' });
    assert.equal(profile.access, access);
    complete(primary, source);
    const child = agents.controller(profile.id);
    await agents.initializeController(child);
    const chat = agents.conversation(child, true);
    assert.equal(chat.access, access);
    await start(child, chat);
    const grandchild = await child.bridgeTool(chat.id, 'agent_create', { name: 'Grandchild ' + access, instructions: 'Help the child.' });
    assert.equal(grandchild.access, access);
    assert.equal(grandchild.workspace, workspace);
    assert.equal(agents.controller(grandchild.id).busy, null);
    complete(child, chat);
  }
});

test('successive delegated tasks reuse the conversation and deliver only their own results once', async t => {
  const { agents, primary, addWorker } = await setup(t);
  const worker = await addWorker('Researcher');
  const source = agents.conversation(primary, true); source.queuePaused = true;
  const chat = agents.conversation(worker, true);
  worker.permissions(chat.id, 'read-only');
  chat.items.push({ id: 'private', type: 'agentMessage', phase: 'final_answer', text: 'Old unrelated answer' });
  const run = async answer => {
    const job = agents.delegate(primary, source, worker.agentId, 'Inspect source');
    assert.equal(job.sessionId, chat.id);
    assert.equal(chat.access, 'read-only', 'Delegation cannot raise the persistent conversation permissions');
    await until(() => !!chat.turnId);
    assert.equal(chat.delegation.id, job.jobId, 'the accepted assignment retains its identity');
    complete(worker, chat, answer); await worker.gateDone; agents.pump();
    await until(() => chat.delegation.delivered);
  };
  await run('First answer');
  await run('Second answer');
  assert.equal(worker.data.sessions.length, 1);
  assert.equal(source.queue.length, 2);
  assert.notEqual(source.queue[0].id, source.queue[1].id);
  assert.doesNotMatch(source.queue[0].text, /Old unrelated/);
  assert.doesNotMatch(source.queue[1].text, /Old unrelated|First answer/);
  assert.match(source.queue[1].text, /Second answer/);
  agents.pump(); assert.equal(source.queue.length, 2);
  const receipts = source.items.filter(item => item.type === 'agentResult');
  assert.deepEqual(receipts.map(item => item.text), ['First answer', 'Second answer']);
  assert.equal(receipts[0].ownerName, 'Assistant');
  assert.equal(receipts[0].agentId, worker.agentId);
  assert.equal(receipts[0].sessionId, chat.id);
  assert.notEqual(receipts[0].deliveryId, receipts[1].deliveryId);
  assert.equal(readSessionData(primary.filename).sessions.find(s => s.id === source.id)
    .items.filter(item => item.type === 'agentResult').length, 2, 'receipts persist before the owner resumes');
});

test('a full owner queue retains a visible result once, and a failed save can retry safely', async t => {
  const { agents, primary, add } = await setup(t);
  const worker = await add('Researcher');
  const source = agents.conversation(primary, true); source.queuePaused = true;
  source.queue = Array.from({ length: 10 }, (_, i) => ({ id: String(i), text: 'User message', images: [] }));
  const chat = agents.conversation(worker, true);
  chat.delegation = { id: randomUUID(), source: source.id, state: 'running', startIndex: 0, delivered: false };
  chat.status = 'completed';
  chat.items.push({ id: randomUUID(), type: 'agentMessage', text: 'Result evidence.\n[task: done]' });
  const save = primary.save;
  primary.save = () => { throw new Error('Disk full'); };
  try { assert.throws(() => agents.deliver(worker, chat), /Disk full/); }
  finally { primary.save = save; }
  assert.equal(source.items.length, 0, 'an unsaved receipt is rolled back');
  assert.equal(source.agentDeliveries.length, 0);
  assert.equal(chat.delegation.delivered, false);
  agents.deliver(worker, chat);
  assert.equal(source.items.length, 1);
  assert.equal(source.items[0].text, 'Result evidence.');
  assert.equal(source.queue.length, 10, 'user messages are preserved when the queue is full');
  chat.delegation.delivered = false;
  agents.deliver(worker, chat);
  assert.equal(source.items.length, 1, 'a delivery retry cannot duplicate the report');
  const context = agents.readContext(chat, { agentId: 'main' });
  assert.match(JSON.stringify(context), /Result evidence/);
  assert.equal(source.items[0].pendingReply.id, source.items[0].id);
  source.queue.shift();
  primary.save = () => { throw new Error('Deferred delivery disk failure'); };
  try { assert.throws(() => agents.flushReplies(primary, source), /Deferred delivery disk failure/); }
  finally { primary.save = save; }
  assert.equal(source.queue.length, 9);
  assert.ok(source.items[0].pendingReply, 'a failed queue save retains the saved report notification');
  agents.flushReplies(primary, source);
  agents.flushReplies(primary, source);
  assert.equal(source.queue.length, 10);
  assert.equal(source.queue.filter(message => message.agentReply).length, 1);
  assert.equal(source.items[0].pendingReply, undefined);
  assert.equal(source.queuePaused, true);
  assert.equal(readSessionData(primary.filename).sessions.find(s => s.id === source.id).queue.at(-1).id, source.items[0].id);
});

test('restart retains a deferred report without automatically reviewing it', async t => {
  const { agents, primary, workspace, directory, factory, add } = await setup(t);
  const worker = await add('Researcher');
  const source = agents.conversation(primary, true);
  source.queue = Array.from({ length: 10 }, (_, i) => ({ id: String(i), text: 'User message', images: [] }));
  const chat = agents.conversation(worker, true);
  chat.delegation = { id: randomUUID(), source: source.id, state: 'running', startIndex: 0, delivered: false };
  chat.status = 'completed';
  chat.items.push({ id: randomUUID(), type: 'agentMessage', text: 'Persisted evidence.' });
  agents.deliver(worker, chat);
  assert.ok(source.items[0].pendingReply);
  agents.closing = true;
  const restarted = new Agents(factory(path.join(directory, 'sessions.json'), workspace), async () => {}, factory);
  t.after(() => { restarted.closing = true; for (const c of restarted.allControllers()) c.close(); });
  const owner = restarted.primary.session(source.id);
  assert.equal(owner.queuePaused, true);
  owner.queue.shift();
  restarted.flushReplies(restarted.primary, owner);
  restarted.flushReplies(restarted.primary, owner);
  assert.equal(owner.queue.filter(message => message.agentReply).length, 1);
  assert.equal(owner.items[0].text, 'Persisted evidence.');
  assert.equal(restarted.primary.client.calls.filter(call => call.method === 'turn/start').length, 0);
});

test('a helper report behind a full queue still prevents premature parent completion', async t => {
  const { agents, primary, workspace, addWorker } = await setup(t);
  const lead = await addWorker('Lead'), helper = await addWorker('Helper');
  const source = primary.create(workspace, 'workspace-write');
  await start(primary, source);
  agents.delegate(primary, source, lead.agentId, 'Complete using a helper.');
  const parent = agents.conversation(lead);
  await until(() => lead.activeTurns.size);
  agents.delegate(lead, parent, helper.agentId, 'Find required evidence.');
  const child = agents.conversation(helper);
  await until(() => helper.activeTurns.size);
  parent.queue = Array.from({ length: 10 }, (_, i) => ({ id: String(i), text: 'Follow-up', images: [] }));
  parent.queuePaused = true;
  complete(lead, parent, 'Waiting for required evidence.');
  await until(() => !lead.busy);
  complete(helper, child, 'Required helper evidence.');
  await until(() => child.delegation.delivered);
  agents.pump();
  assert.equal(parent.delegation.delivered, false);
  assert.ok(parent.items.find(item => item.type === 'agentResult').pendingReply);
  parent.queue.shift();
  agents.pump();
  assert.equal(parent.delegation.delivered, false);
  assert.equal(parent.queue.filter(message => message.agentReply).length, 1);
});

test('an unavailable owner cannot silently acknowledge or discard a worker result', async t => {
  const { agents, primary, add } = await setup(t);
  const worker = await add('Researcher'), source = agents.conversation(primary, true);
  source.queuePaused = true;
  const chat = agents.conversation(worker, true);
  chat.delegation = { id: randomUUID(), source: source.id, owner: 'missing-owner', state: 'running', startIndex: 0, delivered: false };
  chat.status = 'completed';
  chat.items.push({ id: randomUUID(), type: 'agentMessage', text: 'Retained evidence.' });
  agents.deliver(worker, chat);
  assert.equal(chat.delegation.delivered, false);
  assert.equal(chat.delegation.state, 'delivery-pending');
  assert.match(chat.delegation.deliveryError, /retained for review/);
  assert.equal(agents.pendingJobs().length, 1);
  chat.delegation.owner = source.id;
  agents.pump();
  assert.equal(chat.delegation.delivered, true);
  assert.equal(source.items.find(item => item.type === 'agentResult').text, 'Retained evidence.');
});

test('busy recipients persist FIFO assignments without changing active work or permissions', async t => {
  const { agents, primary, addWorker } = await setup(t);
  const worker = await addWorker('Builder'), other = await addWorker('Reviewer');
  const source = agents.conversation(primary, true), otherSource = agents.conversation(other, true);
  source.queuePaused = otherSource.queuePaused = true;
  source.access = 'read-only';
  const chat = agents.conversation(worker, true);
  await start(worker, chat);
  const active = { turn: chat.turnId, title: chat.title, access: chat.access };
  const first = agents.delegate(primary, source, worker.agentId, 'First assignment');
  const second = agents.delegate(other, otherSource, worker.agentId, 'Second assignment');
  assert.equal(first.status, 'queued');
  assert.deepEqual({ turn: chat.turnId, title: chat.title, access: chat.access }, active);
  assert.deepEqual(chat.delegationQueue.map(job => job.id), [first.jobId, second.jobId]);
  assert.equal(readSessionData(worker.filename).sessions.find(s => s.id === chat.id).delegationQueue.length, 2);
  await assert.rejects(agents.clearConversation(worker.agentId, async () => true), /is running/);
  assert.throws(() => agents.settings({ access: 'danger-full-access' }, worker.agentId), /Stop/);
  complete(worker, chat, 'Original task');
  await until(() => chat.delegation?.id === first.jobId && !!chat.turnId);
  assert.equal(chat.access, 'read-only');
  complete(worker, chat, 'First result');
  await until(() => chat.delegation?.id === second.jobId && !!chat.turnId);
  assert.equal(chat.access, 'read-only', 'a later assignment cannot escalate permissions');
  complete(worker, chat, 'Second result');
  await until(() => chat.delegation.delivered);
  assert.deepEqual(source.items.filter(item => item.type === 'agentResult').map(item => item.text), ['First result']);
  assert.deepEqual(otherSource.items.filter(item => item.type === 'agentResult').map(item => item.text), ['Second result']);
});

test('queued Stop and failed acceptance leave an unrelated active task intact', async t => {
  const { agents, primary, addWorker } = await setup(t);
  const worker = await addWorker('Builder'), source = agents.conversation(primary, true), chat = agents.conversation(worker, true);
  source.queuePaused = true;
  await start(worker, chat);
  const turn = chat.turnId;
  const save = worker.save;
  worker.save = () => { throw new Error('Disk full'); };
  try { assert.throws(() => agents.delegate(primary, source, worker.agentId, 'Unsaved work'), /Disk full/); }
  finally { worker.save = save; }
  assert.equal(chat.delegationQueue?.length || 0, 0);
  assert.equal(source.agentDelegations || 0, 0);
  const job = agents.delegate(primary, source, worker.agentId, 'Queued work');
  await agents.stop(job.jobId);
  assert.equal(chat.turnId, turn);
  assert.equal(worker.busy, chat.id);
  assert.equal(source.items.find(item => item.type === 'agentResult').status, 'cancelled');
  assert.equal(agents.pendingDelegations(source.id), false);
  const next = agents.delegate(primary, source, worker.agentId, 'Next queued assignment');
  complete(worker, chat);
  await until(() => chat.delegation?.id === next.jobId && !!chat.turnId);
  await agents.stop(next.jobId);
  await until(() => chat.delegation.delivered);
  await agents.stop(next.jobId);
  assert.equal(source.items.find(item => item.deliveryId === next.jobId).status, 'cancelled', 'the queued ID still targets the same assignment after promotion');
});

test('a cancelled queued job never starts when delivering its cancellation receipt fails', async t => {
  const { agents, primary, addWorker } = await setup(t);
  const worker = await addWorker('Builder'), source = agents.conversation(primary, true), chat = agents.conversation(worker, true);
  source.queuePaused = true;
  await start(worker, chat);
  const job = agents.delegate(primary, source, worker.agentId, 'Never start this');
  const save = primary.save;
  primary.save = () => { throw new Error('Disk full'); };
  try {
    await assert.rejects(agents.stop(job.jobId), /Disk full/);
    assert.equal(readSessionData(worker.filename).sessions.find(s => s.id === chat.id).delegationQueue[0].cancelled, true);
    complete(worker, chat);
    await until(() => !worker.busy);
    assert.equal(worker.client.calls.filter(call => call.method === 'turn/start').length, 1);
    assert.equal(source.items.filter(item => item.type === 'agentResult').length, 0);
  } finally { primary.save = save; }
  agents.pump();
  assert.equal(source.items.find(item => item.deliveryId === job.jobId).status, 'cancelled');
  assert.equal(worker.client.calls.filter(call => call.method === 'turn/start').length, 1);
});

test('queued dependency cycles and global overflow fail before another acceptance', async t => {
  const { agents, primary, addWorker } = await setup(t);
  const hub = agents.execution('main'); await agents.initializeController(hub);
  const worker = await addWorker('Builder'), source = agents.conversation(hub, true), chat = agents.conversation(worker, true);
  source.queuePaused = true;
  await start(worker, chat);
  agents.delegate(hub, source, worker.agentId, 'First request');
  assert.throws(() => agents.delegate(worker, chat, 'main', 'Cycle back'), /Circular/);
  for (let index = 1; index < 10; index++) {
    source.agentDelegations = 0;
    agents.delegate(hub, source, worker.agentId, `Independent request ${index}`);
  }
  source.agentDelegations = 0;
  assert.throws(() => agents.delegate(hub, source, worker.agentId, 'Overflow'), /queue is full/);
  assert.equal(chat.delegationQueue.length, 10);
  await agents.stop(source.id);
  assert.equal(worker.busy, chat.id, 'stopping the requester cancels queued children, not the recipient’s unrelated task');
  assert.equal(agents.pendingDelegations(source.id), false);
  complete(worker, chat);
});

test('mailbox questions reach a waiting owner, with correlated answers and duplicate suppression', async t => {
  const { agents, primary, addWorker } = await setup(t);
  const worker = await addWorker('Builder'), source = agents.conversation(primary, true);
  const job = agents.delegate(primary, source, worker.agentId, 'Build something');
  const chat = worker.session(job.sessionId);
  await until(() => !!chat.turnId);
  const question = await worker.bridgeTool(chat.id, 'agent_message', { agentId: 'main', messageId: 'question-1', kind: 'question', text: 'Which format?' });
  const duplicate = await worker.bridgeTool(chat.id, 'agent_message', { agentId: 'main', messageId: 'question-1', kind: 'question', text: 'Which format?' });
  assert.equal(duplicate.messageId, question.messageId);
  assert.equal(duplicate.duplicate, true);
  assert.equal(source.items.filter(item => item.type === 'agentMail').length, 1);
  assert.equal(readSessionData(primary.filename).sessions.find(s => s.id === source.id).items.filter(item => item.type === 'agentMail').length, 1);
  await until(() => !!source.turnId);
  assert.equal(chat.delegation.delivered, false, 'the helper is still working while the owner reads its question');
  const answer = await primary.bridgeTool(source.id, 'agent_message', { agentId: worker.agentId, messageId: 'answer-1', kind: 'answer', replyTo: question.messageId, text: 'Use JSON.' });
  assert.equal(chat.items.find(item => item.id === answer.messageId).replyTo, question.messageId);
  assert.equal(chat.items.find(item => item.id === answer.messageId).jobId, job.jobId);
  assert.equal(chat.queue.filter(message => message.agentMail).length, 1, 'a busy recipient retains the answer without interrupting its turn');
  await assert.rejects(worker.bridgeTool(chat.id, 'agent_message', { agentId: 'main', messageId: 'question-1', text: 'Changed text' }), /different message/);
  complete(primary, source, 'Answered the helper.');
  const firstTurn = chat.turnId;
  complete(worker, chat, 'Need the queued answer');
  await until(() => !!chat.turnId && chat.turnId !== firstTurn);
  assert.equal(chat.delegation.delivered, false);
  source.queuePaused = true;
  complete(worker, chat, 'Built using JSON.');
  await until(() => chat.delegation.delivered);
  assert.equal(source.items.filter(item => item.type === 'agentResult').length, 1);
});

test('a helper whose turn ends on an open question waits for the answer before its job is delivered', async t => {
  const { agents, primary, addWorker } = await setup(t);
  const worker = await addWorker('Builder'), source = agents.conversation(primary, true);
  const job = agents.delegate(primary, source, worker.agentId, 'Build something');
  const chat = worker.session(job.sessionId);
  await until(() => !!chat.turnId);
  const question = await worker.bridgeTool(chat.id, 'agent_message', { agentId: 'main', messageId: 'format', kind: 'question', text: 'Which format?' });
  const firstTurn = chat.turnId;
  complete(worker, chat, 'Waiting for the format.');
  await until(() => !!source.turnId);
  assert.equal(chat.delegation.delivered, false, 'the question is still being read');
  await primary.bridgeTool(source.id, 'agent_message', { agentId: worker.agentId, messageId: 'format-answer', kind: 'answer', replyTo: question.messageId, text: 'Use JSON.' });
  source.queuePaused = true;
  complete(primary, source, 'Answered the helper.');
  await until(() => !!chat.turnId && chat.turnId !== firstTurn);
  assert.equal(chat.delegation.delivered, false);
  complete(worker, chat, 'Built using JSON.');
  await until(() => chat.delegation.delivered);
  assert.match(JSON.stringify(source.items.filter(item => item.type === 'agentResult')), /Built using JSON/);
});

test('a question its recipient reads without answering does not hold the job forever', async t => {
  const { agents, primary, addWorker } = await setup(t);
  const worker = await addWorker('Builder'), source = agents.conversation(primary, true);
  const job = agents.delegate(primary, source, worker.agentId, 'Build something');
  const chat = worker.session(job.sessionId);
  await until(() => !!chat.turnId);
  await worker.bridgeTool(chat.id, 'agent_message', { agentId: 'main', messageId: 'format', kind: 'question', text: 'Which format?' });
  complete(worker, chat, 'Built with a default format.');
  await until(() => !!source.turnId);
  assert.equal(chat.delegation.delivered, false);
  source.queuePaused = true;
  complete(primary, source, 'No answer needed.');
  await until(() => chat.delegation.delivered);
});

test('a question its owner cannot read, paused or failed, releases the job instead of holding it', async t => {
  const { agents, primary, addWorker } = await setup(t);
  const worker = await addWorker('Builder'), source = agents.conversation(primary, true);
  const job = agents.delegate(primary, source, worker.agentId, 'Build something');
  const chat = worker.session(job.sessionId);
  await until(() => !!chat.turnId);
  source.queuePaused = true;
  await worker.bridgeTool(chat.id, 'agent_message', { agentId: 'main', messageId: 'format', kind: 'question', text: 'Which format?' });
  assert.equal(source.queue.length, 1);
  complete(worker, chat, 'Built with a default format.');
  await until(() => chat.delegation.delivered);
  assert.ok(!source.turnId, 'the paused owner never read the question');
});

test('mail retries keep their original receipt when job completion changes the destination context', async t => {
  const { agents, primary, addWorker } = await setup(t);
  const owner = agents.execution('main');
  await agents.initializeController(owner);
  const source = agents.conversation(owner, true), publicChat = agents.conversation(primary, true);
  source.queuePaused = true;
  const worker = await addWorker('Builder');
  const job = agents.delegate(owner, source, worker.agentId, 'Build something');
  const chat = worker.session(job.sessionId);
  await until(() => !!chat.turnId);
  const message = { agentId: 'main', messageId: 'saved-note', text: 'Retain this observation.' };
  const accepted = await worker.bridgeTool(chat.id, 'agent_message', message);
  assert.equal(accepted.sessionId, source.id);
  chat.delegation.delivered = true;
  const retry = await worker.bridgeTool(chat.id, 'agent_message', message);
  assert.equal(retry.duplicate, true);
  assert.equal(retry.sessionId, source.id);
  assert.equal(source.items.filter(item => item.id === accepted.messageId).length, 1);
  assert.equal(publicChat.items.some(item => item.id === accepted.messageId), false);
  await assert.rejects(worker.bridgeTool(chat.id, 'agent_message', { ...message, text: 'Changed text' }), /different message/);
});

test('mailboxes preserve access, reject bad replies and roll back failed saves', async t => {
  const { agents, primary, add } = await setup(t);
  const worker = await add('Builder'), source = agents.conversation(primary, true), chat = agents.conversation(worker, true);
  await start(primary, source);
  chat.queuePaused = true;
  const message = { agentId: worker.agentId, messageId: 'stable', text: 'A note' };
  source.access = 'read-only';
  await assert.rejects(primary.bridgeTool(source.id, 'agent_message', message), /exceeds/);
  source.access = 'workspace-write';
  await assert.rejects(primary.bridgeTool(source.id, 'agent_message', { ...message, kind: 'answer', replyTo: 'unknown' }), /received question/);
  await assert.rejects(primary.bridgeTool(source.id, 'agent_message', { ...message, jobId: 'unknown' }), /pending assignment/);
  const save = worker.save;
  worker.save = () => { throw new Error('Disk full'); };
  try { await assert.rejects(primary.bridgeTool(source.id, 'agent_message', message), /Disk full/); }
  finally { worker.save = save; }
  assert.equal(chat.queue?.length || 0, 0);
  assert.equal(chat.items.filter(item => item.type === 'agentMail').length, 0);
  for (let index = 0; index < 10; index++) {
    source.activeProvider = ['codex', 'claude-cli', 'cursor-cli'][index % 3];
    await primary.bridgeTool(source.id, 'agent_message', { ...message, messageId: `note-${index}` });
  }
  await assert.rejects(primary.bridgeTool(source.id, 'agent_message', { ...message, messageId: 'overflow' }), /coordination limit|mailbox is full/);
  assert.equal(chat.queue.length, 10);
  const other = await add('Other sender'), otherChat = agents.conversation(other, true);
  await start(other, otherChat);
  await assert.rejects(other.bridgeTool(otherChat.id, 'agent_message', { ...message, messageId: 'another-sender' }), /mailbox is full/);
  complete(other, otherChat);
  complete(primary, source);
});

test('direct user follow-ups run before queued coordination messages', async t => {
  const { agents, primary, add } = await setup(t);
  const worker = await add('Builder'), source = agents.conversation(primary, true), chat = agents.conversation(worker, true);
  await start(primary, source);
  await start(worker, chat);
  await worker.bridgeTool(chat.id, 'agent_message', { agentId: 'main', messageId: 'background-note', text: 'A background note.' });
  await primary.send({ id: source.id, text: 'User correction first', mode: 'terra-light', task: 'off' });
  const turn = source.turnId;
  complete(primary, source);
  await until(() => !!source.turnId && source.turnId !== turn);
  assert.match(source.items.filter(item => item.type === 'userMessage').at(-1).content[0].text, /User correction first/);
  assert.equal(source.queue.filter(message => message.agentMail).length, 1);
  const userTurn = source.turnId;
  complete(primary, source);
  await until(() => !!source.turnId && source.turnId !== userTurn);
  assert.match(source.items.filter(item => item.type === 'userMessage').at(-1).content[0].text, /background note/);
  complete(primary, source); complete(worker, chat);
});

test('queued internal agentReply reports do not block user messages or live queue delivery', async t => {
  const { agents, primary } = await setup(t);
  const source = agents.conversation(primary, true);
  await start(primary, source);
  source.queue = Array.from({ length: 10 }, (_, i) => ({
    id: `agent-result-${i}`, text: `Result ${i}`, images: [], mode: 'terra-light', task: 'off', agentReply: true,
  }));
  const first = await primary.send({ id: source.id, text: 'run the new maps', mode: 'terra-light', task: 'off' });
  assert.deepEqual(first, { queued: true });
  for (let i = 1; i < 10; i++) {
    await primary.send({ id: source.id, text: `follow-up ${i}`, mode: 'terra-light', task: 'off' });
  }
  await assert.rejects(
    primary.send({ id: source.id, text: 'eleventh user message', mode: 'terra-light', task: 'off' }),
    /The queue is full \(10 messages\)\./,
  );
  // flushLiveQueue must skip leading agentReply items to reach a triaged user message.
  const sentLive = [];
  const origQueuedMessage = primary.queuedMessage.bind(primary);
  primary.liveInput = {};
  primary.liveInputCaps = { liveQueue: true };
  primary.liveInputMode = 'terra-light';
  const triagedUser = source.queue.find(m => !m.agentReply);
  triagedUser.triaged = true;
  primary.queuedMessage = async (sid, mid, action) => { sentLive.push({ sid, mid, action }); };
  primary.flushLiveQueue(source);
  assert.deepEqual(sentLive, [{ sid: source.id, mid: triagedUser.id, action: 'live' }]);
  primary.queuedMessage = origQueuedMessage;
  primary.liveInput = null;
  delete triagedUser.triaged;
  // When the turn completes, the user message runs before the 10 queued agentReply reports.
  const turn = source.turnId;
  complete(primary, source);
  await until(() => !!source.turnId && source.turnId !== turn);
  assert.match(source.items.filter(item => item.type === 'userMessage').at(-1).content[0].text, /run the new maps/);
  assert.equal(source.queue.filter(m => m.agentReply).length, 10);
  assert.equal(source.queue.filter(m => !m.agentReply).length, 9);
  source.queuePaused = true;
  complete(primary, source);
});

test('five Full-access workers in the same workspace start independently and Stop targets one agent', async t => {
  const { agents, primary, add } = await setup(t);
  const workers = [primary];
  for (let i = 0; i < 4; i++) workers.push(await add(`Agent ${i}`));
  const sessions = workers.map(c => c.create(undefined, 'danger-full-access'));
  const starts = Promise.allSettled(workers.map((c, i) => start(c, sessions[i])));
  await until(() => sessions.every(s => !!s.turnId));
  assert.ok((await starts).every(result => result.status === 'fulfilled'));
  assert.equal(new Set(sessions.map(s => s.threadId)).size, 5, 'every worker has its own provider conversation');
  assert.ok(sessions.every(s => !s.waitingForAgent && s.access === 'danger-full-access'));
  await start(workers[0], sessions[0]);
  assert.equal(sessions[0].queue.length, 1, 'messages to the same busy agent still queue');
  assert.ok(sessions.slice(1).every(s => !s.queue?.length), 'other agents do not share that queue');
  sessions[0].queuePaused = true;
  await agents.stop(sessions[2].id);
  await until(() => !workers[2].busy);
  for (let i = 0; i < workers.length; i++) if (i !== 2) {
    assert.equal(workers[i].busy, sessions[i].id, 'Stopping one agent leaves the other agents running');
    complete(workers[i], sessions[i]);
  }
});

test('nested workspaces run independently without reducing permissions', async t => {
  const { agents, primary, add, workspace } = await setup(t);
  const nested = path.join(workspace, 'nested'); fs.mkdirSync(nested);
  const worker = await add('Nested', nested);
  const source = primary.create(), target = worker.create();
  await start(primary, source);
  await start(worker, target);
  assert.ok(target.turnId); assert.equal(target.access, 'workspace-write');
  await agents.stop(target.id);
  await until(() => !worker.busy);
  assert.equal(worker.client.calls.filter(c => c.method === 'turn/start').length, 1);
  assert.ok(primary.busy);
  complete(primary, source);
});

test('Full access does not block an independent worker in another workspace', async t => {
  const { agents, primary, add, directory } = await setup(t);
  const other = path.join(directory, 'other'); fs.mkdirSync(other);
  const worker = await add('Other', other);
  const source = primary.create(undefined, 'danger-full-access'), target = worker.create();
  await start(primary, source);
  await start(worker, target);
  assert.ok(source.turnId && target.turnId);
  assert.equal(primary.busy, source.id);
  complete(primary, source);
  complete(worker, target);
});

test('delegation inherits lower permissions and returns once across automatic follow-up requests', async t => {
  const { agents, primary, addWorker } = await setup(t);
  const worker = await addWorker('Researcher');
  const source = primary.create(undefined, 'read-only');
  await start(primary, source);
  const turn = source.turnId;
  await primary.helperToolCall({ id: 77, params: { threadId: source.threadId, turnId: turn, tool: 'agent_delegate', arguments: { agentId: worker.agentId, task: 'Find the relevant files.' } } });
  const output = primary.client.responses.find(r => r.id === 77);
  assert.equal(output.result.success, true);
  const { sessionId } = JSON.parse(output.result.contentItems[0].text);
  const child = worker.session(sessionId);
  assert.equal(child.access, 'read-only');
  assert.throws(() => agents.tool(worker, child, 'agent_delegate', { agentId: worker.agentId, task: 'recurse' }), /another|cannot delegate/);
  complete(primary, source); agents.pump();
  await until(() => !!child.turnId);
  complete(worker, child, 'The implementation is in src/example.cjs.');
  await worker.gateDone; agents.pump();
  await until(() => !!source.agentReplyActive && !!source.turnId);
  const replies = primary.client.calls.filter(c => c.method === 'turn/start' && c.params.input[0].text.includes('src/example.cjs'));
  assert.equal(replies.length, 1);
  agents.pump(); assert.equal(source.agentDeliveries.filter(id => id === child.delegation.id).length, 1);
  const followup = agents.tool(primary, source, 'agent_delegate', { agentId: worker.agentId, task: 'Verify the result with this pasted text:\n  const value = 42;\n' });
  assert.equal(followup.sessionId, child.id);
  assert.equal(source.agentDelegations, 2, 'automatic result continuations retain the task request count');
  complete(primary, source);
  await until(() => !!child.turnId);
  source.queuePaused = true;
  complete(worker, child);
});

test('every provider can send pasted text to Main and receive its result', async t => {
  const { agents, primary, add } = await setup(t);
  const requester = await add('Requester', undefined, 'read-only'), source = agents.conversation(requester, true);
  const pasted = 'Review this exact text:\n\n  const value = "<tag>";\n\tkeepIndent();\n';
  for (const provider of ['codex', 'claude-cli', 'cursor-cli']) {
    await start(requester, source);
    source.activeProvider = provider;
    const result = await requester.bridgeTool(source.id, 'agent_delegate', { agentId: 'main', task: pasted });
    assert.equal(result.agent, 'Assistant');
    const hub = agents.owner(result.sessionId), target = hub.session(result.sessionId);
    assert.ok(target.delegation.task.endsWith(pasted), 'pasted whitespace and content are preserved');
    assert.match(target.delegation.task, /Task from agent "Requester"/);
    assert.equal(target.access, 'read-only', 'Main keeps the lower permission level');
    source.activeProvider = 'codex';
    complete(requester, source); source.queuePaused = true;
    await until(() => !!target.turnId);
    complete(hub, target, `Reviewed pasted text for ${provider}.`);
    await hub.gateDone; agents.pump();
    assert.match(source.queue[0].text, /Result from agent "Assistant"/);
    assert.ok(source.queue[0].text.includes(provider));
    await requester.queuedMessage(source.id, source.queue[0].id, 'remove');
  }
});

test('nested requests wait for child results, reject cycles and return the completed result once', async t => {
  const { agents, primary, add, addWorker } = await setup(t);
  const requester = await add('Requester'), helper = await addWorker('Helper');
  const source = agents.conversation(requester, true);
  await start(requester, source);
  const mainJob = await requester.bridgeTool(source.id, 'agent_delegate', { agentId: 'main', task: 'Check the pasted evidence with Helper.' });
  complete(requester, source);
  const hub = agents.owner(mainJob.sessionId), main = hub.session(mainJob.sessionId);
  await until(() => !!main.turnId);
  const helperJob = await hub.bridgeTool(main.id, 'agent_delegate', { agentId: helper.agentId, task: 'Verify this quoted evidence.' });
  complete(hub, main, 'Asked Helper to verify it.');
  const child = helper.session(helperJob.sessionId);
  await until(() => !!child.turnId);
  assert.equal(main.delegation.delivered, false, 'Main must wait before returning the final result');
  assert.equal(source.queue?.length || 0, 0);
  assert.ok(agents.snapshot().executionStates.main.waitingForAgents.includes(main.id));
  await assert.rejects(helper.bridgeTool(child.id, 'agent_delegate', { agentId: requester.agentId, task: 'Create a cycle' }), /Circular/);
  await assert.rejects(helper.bridgeTool(child.id, 'agent_delegate', { agentId: 'main', task: 'Create a cycle' }), /Circular/);
  await assert.rejects(helper.bridgeTool(child.id, 'agent_delegate', { agentId: helper.agentId, task: 'Self request' }), /another agent/);
  complete(helper, child, 'Verified helper evidence.');
  await until(() => main.agentReplyActive && !!main.turnId);
  assert.equal(main.delegation.delivered, false);
  complete(hub, main, 'Final result incorporating verified helper evidence.');
  await until(() => source.agentReplyActive && !!source.turnId);
  const replies = requester.client.calls.filter(call => call.method === 'turn/start' && call.params.input[0].text.includes('Final result incorporating'));
  assert.equal(replies.length, 1);
  assert.equal(source.agentDeliveries.filter(id => id === main.delegation.id).length, 1);
  source.agentDelegations = 3;
  await assert.rejects(requester.bridgeTool(source.id, 'agent_delegate', { agentId: 'main', task: 'Over budget' }), /already sent three/);
  complete(requester, source);
});

test('stopping a requester cancels its nested tasks without restarting conversations', async t => {
  const { agents, primary, add, addWorker } = await setup(t);
  const requester = await add('Requester'), helper = await addWorker('Helper');
  const source = agents.conversation(requester, true);
  await start(requester, source);
  const mainJob = await requester.bridgeTool(source.id, 'agent_delegate', { agentId: 'main', task: 'Ask Helper for evidence.' });
  complete(requester, source);
  const hub = agents.owner(mainJob.sessionId), main = hub.session(mainJob.sessionId);
  await until(() => !!main.turnId);
  helper.connection = 'disconnected';
  const helperJob = await hub.bridgeTool(main.id, 'agent_delegate', { agentId: helper.agentId, task: 'Inspect evidence.' });
  complete(hub, main);
  const child = helper.session(helperJob.sessionId);
  assert.equal(child.delegation.state, 'queued');
  await agents.stop(source.id);
  await until(() => main.delegation.delivered);
  assert.equal(main.delegation.delivered, true);
  assert.equal(child.delegation.delivered, true);
  assert.equal(main.status, 'interrupted');
  assert.equal(child.status, 'interrupted');
  assert.equal(agents.pendingDelegations(source.id), false);
  for (const [controller, session] of [[requester, source], [hub, main], [helper, child]]) {
    assert.equal(controller.busy, null);
    assert.equal(session.queuePaused, true);
  }
});

test('inactive tools, broader workspaces and shared setting changes are rejected', async t => {
  const { agents, primary, add, directory } = await setup(t);
  const other = path.join(directory, 'other'); fs.mkdirSync(other);
  const worker = await add('Other', other);
  const source = primary.create();
  await primary.helperToolCall({ id: 1, params: { threadId: 'inactive', turnId: 'no', tool: 'agent_delegate', arguments: { agentId: worker.agentId, task: 'work' } } });
  assert.match(primary.client.responses[0].error, /inactive/);
  await start(primary, source);
  assert.throws(() => agents.tool(primary, source, 'agent_delegate', { agentId: worker.agentId, task: 'outside' }), /different workspace/);
  assert.throws(() => agents.settings({ routing: 'smart' }), /Stop all/);
  assert.throws(() => agents.tool(primary, source, 'agents_list', { unexpected: true }), /Invalid/);
  complete(primary, source);
});

test('agents search bounded visible context and Main through every provider bridge', async t => {
  const { agents, primary, add, workspace } = await setup(t);
  const worker = await add('Researcher'), target = agents.conversation(worker, true);
  target.items.push(
    { id: 'question', type: 'userMessage', content: [{ type: 'text', text: 'Investigate the renderer.' }, { type: 'image', url: 'PRIVATE_IMAGE_BYTES' }] },
    { id: 'private', type: 'reasoning', text: 'PRIVATE_REASONING' },
    { id: 'answer', type: 'agentMessage', text: 'Renderer evidence: wrong material binding.\n[task: done]' },
    { id: 'tool', type: 'commandExecution', command: 'rg material', aggregatedOutput: 'renderer.cpp:45 material binding', exitCode: 0 },
    { id: 'mcp', type: 'mcpToolCall', server: 'source', tool: 'read', result: { content: [{ type: 'text', text: 'Recorded tool evidence' }] } },
    { id: 'pending', type: 'userMessage', pending: true, content: [{ type: 'text', text: 'PRIVATE_PENDING_MESSAGE' }] },
  );
  target.instructions = 'PRIVATE_INSTRUCTIONS';
  const source = primary.create(workspace, 'read-only');
  await start(primary, source);
  const roster = await primary.bridgeTool(source.id, 'agents_list', {});
  assert.ok(roster.some(agent => agent.id === 'main' && agent.name === 'Assistant'));
  const result = await primary.bridgeTool(source.id, 'agent_read_context', { agentId: worker.agentId, query: 'MATERIAL' });
  assert.equal(result.origin.agentId, worker.agentId);
  assert.equal(result.origin.sessionId, target.id);
  assert.equal(result.excerpts.length, 3);
  assert.match(result.excerpts[0].text, /wrong material binding/);
  const full = await primary.bridgeTool(source.id, 'agent_read_context', { agentId: worker.agentId });
  assert.doesNotMatch(JSON.stringify(full), /PRIVATE_|\[task: done\]/);
  assert.match(JSON.stringify(full), /Recorded tool evidence/);
  const lines = await primary.bridgeTool(source.id, 'agent_read_context', { agentId: worker.agentId, line: result.excerpts[0].line });
  assert.equal(lines.excerpts[0].text, result.excerpts[0].text);
  assert.equal(lines.sha256, result.sha256);
  assert.equal(worker.busy, null, 'reading never starts a task on the target');
  await primary.helperToolCall({ id: 180, params: { threadId: source.threadId, turnId: source.turnId, tool: 'agent_read_context', arguments: { agentId: worker.agentId, query: 'Recorded tool' } } });
  assert.equal(primary.client.responses.find(r => r.id === 180).result.success, true);
  target.items.push({ id: 'large', type: 'agentMessage', text: ('evidence '.repeat(400) + '\n').repeat(40) });
  const page = await primary.bridgeTool(source.id, 'agent_read_context', { agentId: worker.agentId, query: 'evidence' });
  assert.ok(page.excerpts.length <= 30);
  assert.ok(page.excerpts.reduce((count, row) => count + row.text.length, 0) <= 8000);
  assert.equal(page.more, true);
  assert.notEqual(page.sha256, result.sha256, 'changed transcripts have a different fingerprint');
  const clipped = page.excerpts.find(row => row.clipped);
  assert.ok(clipped);
  const rest = await primary.bridgeTool(source.id, 'agent_read_context', { agentId: worker.agentId, line: clipped.line, column: 2001 });
  assert.equal(rest.excerpts[0].column, 2001);
  assert.ok(rest.excerpts[0].text.length);
  complete(primary, source, 'Main context evidence.');
  await start(worker, target);
  target.delegation = { delivered: false, state: 'running' };
  for (const provider of ['codex', 'claude-cli', 'cursor-cli']) {
    target.activeProvider = provider;
    const main = await worker.bridgeTool(target.id, 'agent_read_context', { agentId: 'main', query: 'Main context evidence' });
    assert.match(main.excerpts[0].text, /Main context evidence/);
    assert.equal(main.origin.name, 'Assistant');
  }
  delete target.delegation; target.activeProvider = 'codex';
  complete(worker, target);
});

test('context reads reject inactive, invalid and broader-access requests without exposing stored files', async t => {
  const { agents, primary, add, directory, workspace } = await setup(t);
  const other = path.join(directory, 'other-context'); fs.mkdirSync(other);
  const worker = await add('Outside', other), target = agents.conversation(worker, true);
  target.items.push({ id: 'outside', type: 'agentMessage', text: 'Outside context' });
  const source = primary.create(workspace, 'read-only'), args = { agentId: worker.agentId };
  await assert.rejects(primary.bridgeTool(source.id, 'agent_read_context', args), /no active turn/);
  await start(primary, source);
  await assert.rejects(primary.bridgeTool(source.id, 'agent_read_context', args), /requires Full access/);
  source.access = 'danger-full-access';
  assert.match(JSON.stringify(await primary.bridgeTool(source.id, 'agent_read_context', args)), /Outside context/);
  source.access = 'read-only'; target.workspace = workspace; target.access = 'danger-full-access';
  await assert.rejects(primary.bridgeTool(source.id, 'agent_read_context', args), /requires Full access/);
  target.access = 'read-only';
  for (const invalid of [{ agentId: '../sessions.json' }, { agentId: '' }, {}, { ...args, path: primary.filename }, { ...args, line: 0 }, { ...args, column: 1.5 }, { ...args, query: '' }, { ...args, query: 'x'.repeat(501) }]) {
    await assert.rejects(primary.bridgeTool(source.id, 'agent_read_context', invalid));
  }
  assert.deepEqual((await primary.bridgeTool(source.id, 'agent_read_context', { ...args, query: 'no matching evidence' })).excerpts, []);
  const empty = await add('Empty');
  assert.equal((await primary.bridgeTool(source.id, 'agent_read_context', { agentId: empty.agentId })).origin.sessionId, null);
  assert.equal(empty.data.sessions.length, 0, 'reading an empty agent does not create a conversation');
  await agents.deleteAgent(worker.agentId);
  await assert.rejects(primary.bridgeTool(source.id, 'agent_read_context', args), /Unknown agent/);
  complete(primary, source);
  await assert.rejects(primary.bridgeTool(source.id, 'agent_read_context', { agentId: 'main' }), /no active turn/);
});

test('restarting legacy delegated work requires review instead of resending it', async t => {
  const { agents, primary, addWorker, factory, workspace } = await setup(t);
  const worker = await addWorker('Researcher');
  const source = primary.create();
  worker.connection = 'disconnected';
  const { sessionId } = agents.delegate(primary, source, worker.agentId, 'Inspect files');
  const queued = agents.delegate(primary, source, worker.agentId, 'Later work');
  worker.save(); primary.save();
  const restoredRoot = factory(primary.filename, workspace);
  const restored = new Agents(restoredRoot, async () => {}, factory);
  const session = restored.owner(sessionId).session(sessionId);
  assert.equal(session.delegation.state, 'interrupted');
  assert.equal(session.delegation.delivered, false, 'the owner must still see unresolved work');
  assert.equal(session.delegation.recovery.kind, 'not-started');
  assert.match(session.error, /restart/);
  assert.equal(restored.owner(sessionId).client.calls.length, 0);
  assert.equal(session.delegationQueue[0].id, queued.jobId);
  assert.equal(session.delegationQueue[0].state, 'interrupted');
  assert.equal(session.delegationQueue[0].recovery.kind, 'not-started');
  assert.match(session.delegationQueue[0].error, /restarted/);
  restored.pump();
  assert.equal(restored.owner(sessionId).client.calls.length, 0, 'restart does not silently replay queued assignments');
  assert.ok(restored.snapshot().agentStates.main.waitingForAgents.includes(source.id));
  assert.equal(readSessionData(worker.filename).sessions.find(s => s.id === sessionId).delegation.delivered, false);
  for (const c of restored.allControllers()) c.close();
});

test('contained restart resumes never-submitted assignments once and retains their queue order', async t => {
  const { agents, primary, addWorker, factory, workspace } = await setup(t);
  primary.runnerRecoverySafe = true;
  const worker = await addWorker('Researcher'), source = primary.create();
  worker.connection = 'disconnected';
  const first = agents.delegate(primary, source, worker.agentId, 'First inspection');
  const second = agents.delegate(primary, source, worker.agentId, 'Second inspection');
  const root = factory(primary.filename, workspace);
  root.runnerRecoverySafe = true;
  const restored = new Agents(root, async () => {}, factory);
  t.after(() => { restored.closing = true; for (const c of restored.allControllers()) c.close(); });
  const target = restored.owner(first.sessionId), chat = target.session(first.sessionId);
  assert.equal(chat.delegation.state, 'queued');
  assert.equal(chat.delegation.recovery.resumed, true);
  assert.equal(target.client.calls.length, 0, 'recovery persists before provider initialization');
  await root.initialize();
  await restored.initialize();
  await until(() => target.activeTurns.has(chat.id));
  assert.equal(chat.delegation.id, first.jobId);
  assert.equal(chat.delegation.executionAttempts, 1);
  assert.equal(target.client.calls.filter(call => call.method === 'turn/start').length, 1);
  complete(target, chat);
  await until(() => chat.delegation.id === second.jobId && target.activeTurns.has(chat.id));
  assert.equal(target.client.calls.filter(call => call.method === 'turn/start').length, 2);
  assert.equal(chat.delegation.executionAttempts, 1);
});

test('a job still waiting for a background slot at a crash resumes once; admitted or older records stay held', async t => {
  for (const variant of ['tracked', 'legacy', 'admitted']) {
    const { agents, primary, addWorker, factory, workspace } = await setup(t);
    primary.runnerRecoverySafe = true;
    const source = primary.create();
    const workers = [await addWorker('First'), await addWorker('Second'), await addWorker('Third')];
    const accepted = workers.map((worker, index) => agents.delegate(primary, source, worker.agentId, `Inspection ${index + 1}`));
    const chats = workers.map((worker, index) => worker.session(accepted[index].sessionId));
    await until(() => workers[0].activeTurns.has(chats[0].id) && workers[1].activeTurns.has(chats[1].id) && chats[2].capacityWaiting);
    assert.ok(chats[0].delegation.admittedAt && chats[1].delegation.admittedAt, 'admission is saved before the provider call');
    assert.equal(chats[2].delegation.admittedAt, undefined, 'a job waiting for a slot has not been admitted');
    assert.equal(chats[2].delegation.state, 'running');
    if (variant === 'legacy') delete chats[2].delegation.admissionTracked;
    if (variant === 'admitted') chats[2].delegation.admittedAt = Date.now();
    for (const worker of workers) worker.save();

    // The crash: a new runner reads the same stores while the old one is gone.
    const root = factory(primary.filename, workspace);
    root.runnerRecoverySafe = true;
    const restored = new Agents(root, async () => {}, factory);
    t.after(() => { restored.closing = true; for (const c of restored.allControllers()) c.close(); });
    const job = index => restored.owner(chats[index].id).session(chats[index].id).delegation;
    for (const index of [0, 1]) {
      assert.equal(job(index).state, 'interrupted', `${variant}: an admitted job is never replayed`);
      assert.equal(job(index).recovery.kind, 'uncertain');
    }
    if (variant !== 'tracked') {
      assert.equal(job(2).state, 'interrupted', `${variant}: stays held for review`);
      assert.equal(job(2).recovery.kind, 'uncertain');
      continue;
    }

    const target = restored.owner(chats[2].id), chat = target.session(chats[2].id);
    assert.equal(chat.delegation.state, 'queued');
    assert.equal(chat.delegation.recovery.resumed, true);
    assert.equal(chat.delegation.executionAttempts, 0);
    assert.equal(chat.status, 'idle');
    assert.equal((chat.tasks || []).filter(task => task.assignmentId === chat.delegation.id).length, 0, 'the unchecked start leaves no stale task');
    await root.initialize();
    await restored.initialize();
    await until(() => target.activeTurns.has(chat.id));
    assert.equal(target.client.calls.filter(call => call.method === 'turn/start').length, 1);
    assert.ok(chat.delegation.admittedAt);
    complete(target, chat);
    const owner = restored.owner(source.id).session(source.id);
    await until(() => chat.delegation.delivered);
    assert.equal(owner.items.filter(item => item.type === 'agentResult' && item.deliveryId === accepted[2].jobId).length, 1, 'delivered once');
  }
});

test('restart refuses attempted, paused or permission-changed assignments even with containment', async t => {
  for (const reason of ['attempted', 'paused', 'permissions', 'owner permissions', 'parent revision', 'workspace', 'uncontained']) {
    const { agents, primary, addWorker, factory, workspace } = await setup(t);
    primary.runnerRecoverySafe = true;
    const worker = await addWorker('Researcher'), source = primary.create();
    worker.connection = 'disconnected';
    const accepted = agents.delegate(primary, source, worker.agentId, 'Inspect files');
    const chat = worker.session(accepted.sessionId);
    if (reason === 'attempted') chat.delegation.executionAttempts = 1;
    if (reason === 'paused') source.queuePaused = true;
    if (reason === 'permissions') source.access = 'read-only';
    if (reason === 'owner permissions') {
      const reviewer = await addWorker('Reviewer', workspace, 'read-only');
      chat.delegation.owner = agents.conversation(reviewer, true).id;
    }
    if (reason === 'parent revision') {
      source.delegation = { id: 'parent-assignment', revision: 2, delivered: true };
      chat.delegation.ancestorJobIds = ['parent-assignment'];
      chat.delegation.parentRevision = 1;
    }
    if (reason === 'workspace') chat.delegation.recoveryWorkspace = workspace + '-different';
    worker.save(); primary.save();
    const root = factory(primary.filename, workspace);
    root.runnerRecoverySafe = reason !== 'uncontained';
    const restored = new Agents(root, async () => {}, factory);
    t.after(() => { restored.closing = true; for (const c of restored.allControllers()) c.close(); });
    const target = restored.owner(chat.id);
    assert.equal(target.session(chat.id).delegation.state, 'interrupted', reason);
    await root.initialize(); await restored.initialize();
    assert.equal(target.client.calls.filter(call => call.method === 'turn/start').length, 0, reason);
  }
});

test('an interrupted assignment cannot resume automatically through a late result receipt', async t => {
  const { agents, primary, addWorker, factory, workspace } = await setup(t);
  primary.runnerRecoverySafe = true;
  const worker = await addWorker('Researcher'), source = primary.create();
  const accepted = agents.delegate(primary, source, worker.agentId, 'Inspect files');
  const chat = worker.session(accepted.sessionId);
  await until(() => worker.activeTurns.has(chat.id));
  worker.save(); primary.save();
  const root = factory(primary.filename, workspace);
  root.runnerRecoverySafe = true;
  const restored = new Agents(root, async () => {}, factory);
  t.after(() => { restored.closing = true; for (const c of restored.allControllers()) c.close(); });
  const target = restored.owner(chat.id), recovered = target.session(chat.id);
  assert.equal(recovered.queuePaused, true);
  recovered.queue = [{ id: 'late-result', text: 'A child finished.', images: [], agentReply: true, agentAssignmentId: accepted.jobId }];
  await root.initialize(); await restored.initialize();
  target.settle(recovered);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(target.client.calls.filter(call => call.method === 'turn/start').length, 0);
  assert.equal(recovered.delegation.delivered, false);
});

test('work a restart interrupted mid-run returns to its owner only by the user decision and never runs again', async t => {
  const { agents, primary, addWorker, factory, workspace } = await setup(t);
  primary.runnerRecoverySafe = true;
  const worker = await addWorker('Researcher'), source = primary.create();
  const accepted = agents.delegate(primary, source, worker.agentId, 'Inspect files');
  const chat = worker.session(accepted.sessionId);
  await until(() => worker.activeTurns.has(chat.id));
  worker.save(); primary.save();
  const root = factory(primary.filename, workspace);
  root.runnerRecoverySafe = true;
  const restored = new Agents(root, async () => {}, factory);
  t.after(() => { restored.closing = true; for (const c of restored.allControllers()) c.close(); });
  await root.initialize(); await restored.initialize();
  const target = restored.owner(chat.id), job = target.session(chat.id).delegation;
  assert.deepEqual([job.state, job.recovery.kind], ['interrupted', 'uncertain']);
  restored.pump();
  assert.equal(root.session(source.id).items.some(item => item.deliveryId === accepted.jobId), false, 'without a decision the owner never hears back');
  assert.throws(() => restored.reconcileJob({ jobId: accepted.jobId, action: 'start' }), /may already have run/);
  const save = root.save.bind(root);
  root.save = () => { throw new Error('Owner store unavailable'); };
  assert.throws(() => restored.reconcileJob({ jobId: accepted.jobId, action: 'return' }), /Owner store unavailable/);
  root.save = save;
  assert.deepEqual([job.state, job.delivered, job.recovery.decision], ['interrupted', false, undefined], 'a failed delivery keeps the job held');
  assert.equal(root.session(source.id).items.some(item => item.deliveryId === accepted.jobId), false);
  assert.deepEqual(restored.reconcileJob({ jobId: accepted.jobId, action: 'return' }), { jobId: accepted.jobId, status: 'interrupted' });
  const results = root.session(source.id).items.filter(item => item.deliveryId === accepted.jobId);
  assert.equal(results.length, 1);
  assert.equal(results[0].status, 'interrupted');
  assert.match(results[0].error, /not run again.*inspect its workspace/);
  const saved = readSessionData(target.filename).sessions.find(s => s.id === chat.id).delegation;
  assert.deepEqual([saved.delivered, saved.recovery.decision.action], [true, 'return']);
  assert.throws(() => restored.reconcileJob({ jobId: accepted.jobId, action: 'return' }), /already returned|Unknown assignment/);
  assert.equal(target.client.calls.filter(call => call.method === 'turn/start').length, 0, 'nothing was run again');
});

test('a Return whose worker save fails after the owner saved the result is delivered once after another restart', async t => {
  const { agents, primary, addWorker, factory, workspace } = await setup(t);
  primary.runnerRecoverySafe = true;
  const worker = await addWorker('Researcher'), source = primary.create();
  const accepted = agents.delegate(primary, source, worker.agentId, 'Inspect files');
  await until(() => worker.activeTurns.has(accepted.sessionId));
  worker.save(); primary.save();
  const restart = async () => {
    const root = factory(primary.filename, workspace);
    root.runnerRecoverySafe = true;
    const restored = new Agents(root, async () => {}, factory);
    t.after(() => { restored.closing = true; for (const c of restored.allControllers()) c.close(); });
    await root.initialize(); await restored.initialize();
    return { root, restored, target: restored.owner(accepted.sessionId) };
  };
  const first = await restart();
  first.target.save = () => { throw new Error('Worker store unavailable'); };
  assert.throws(() => first.restored.reconcileJob({ jobId: accepted.jobId, action: 'return' }), /Worker store unavailable/);
  first.restored.closing = true;
  const second = await restart();
  first.target.save = () => {}; // the crashed instance never writes again
  const job = second.target.session(accepted.sessionId).delegation;
  assert.deepEqual([job.state, job.delivered], ['interrupted', false], 'the worker store still holds the job');
  second.restored.reconcileJob({ jobId: accepted.jobId, action: 'return' });
  assert.equal(job.delivered, true);
  assert.equal(second.root.session(source.id).items.filter(item => item.deliveryId === accepted.jobId).length, 1, 'no second result');
});

test('a never-started assignment held after restart starts once on the user decision, after a failed save leaves it held', async t => {
  const { agents, primary, addWorker, factory, workspace } = await setup(t);
  primary.runnerRecoverySafe = true;
  const worker = await addWorker('Researcher'), source = primary.create();
  worker.connection = 'disconnected';
  const accepted = agents.delegate(primary, source, worker.agentId, 'Inspect files');
  const blocked = agents.delegate(primary, source, worker.agentId, 'Later inspection');
  source.queuePaused = true; // an owner pause holds queued work at restart
  worker.save(); primary.save();
  const root = factory(primary.filename, workspace);
  root.runnerRecoverySafe = true;
  const restored = new Agents(root, async () => {}, factory);
  t.after(() => { restored.closing = true; for (const c of restored.allControllers()) c.close(); });
  await root.initialize(); await restored.initialize();
  const target = restored.owner(accepted.sessionId), chat = target.session(accepted.sessionId), job = chat.delegation;
  assert.deepEqual([job.state, job.recovery.kind], ['interrupted', 'not-started']);
  assert.throws(() => restored.reconcileJob({ jobId: blocked.jobId, action: 'start' }), /earlier assignment/);
  const save = target.save.bind(target);
  target.save = () => { throw new Error('Worker store unavailable'); };
  assert.throws(() => restored.reconcileJob({ jobId: accepted.jobId, action: 'start' }), /Worker store unavailable/);
  target.save = save;
  assert.deepEqual([job.state, chat.queuePaused, job.recovery.resumed], ['interrupted', true, undefined]);
  assert.equal(target.client.calls.filter(call => call.method === 'turn/start').length, 0);
  assert.deepEqual(restored.reconcileJob({ jobId: accepted.jobId, action: 'start' }), { jobId: accepted.jobId, status: 'queued' });
  assert.equal(readSessionData(target.filename).sessions.find(s => s.id === chat.id).delegation.recovery.decision.action, 'start');
  await until(() => target.activeTurns.has(chat.id));
  assert.equal(target.client.calls.filter(call => call.method === 'turn/start').length, 1);
  assert.equal(job.executionAttempts, 1);
  assert.throws(() => restored.reconcileJob({ jobId: accepted.jobId, action: 'start' }), /held after a restart/);
  complete(target, chat);
  await until(() => job.delivered);
  restored.pump();
  assert.equal(chat.delegationQueue.find(entry => entry.id === blocked.jobId).state, 'interrupted', 'the second held job waits for its own decision');
  assert.equal(target.client.calls.filter(call => call.method === 'turn/start').length, 1);
  restored.reconcileJob({ jobId: blocked.jobId, action: 'start' });
  await until(() => chat.delegation.id === blocked.jobId && target.activeTurns.has(chat.id));
  assert.equal(target.client.calls.filter(call => call.method === 'turn/start').length, 2);
});

test('a second restart after resumed work started records that run as uncertain', async t => {
  const { agents, primary, addWorker, factory, workspace } = await setup(t);
  primary.runnerRecoverySafe = true;
  const worker = await addWorker('Researcher'), source = primary.create();
  worker.connection = 'disconnected';
  const accepted = agents.delegate(primary, source, worker.agentId, 'Inspect files');
  const restart = async () => {
    const root = factory(primary.filename, workspace);
    root.runnerRecoverySafe = true;
    const restored = new Agents(root, async () => {}, factory);
    t.after(() => { restored.closing = true; for (const c of restored.allControllers()) c.close(); });
    await root.initialize(); await restored.initialize();
    const target = restored.owner(accepted.sessionId);
    return { restored, target, job: target.session(accepted.sessionId).delegation };
  };
  const first = await restart();
  assert.equal(first.job.recovery.resumed, true);
  await until(() => first.target.activeTurns.has(accepted.sessionId));
  first.target.save();
  first.restored.closing = true;
  const second = await restart();
  assert.deepEqual([second.job.state, second.job.recovery.kind, second.job.recovery.resumed], ['interrupted', 'uncertain', undefined]);
  assert.throws(() => second.restored.reconcileJob({ jobId: accepted.jobId, action: 'start' }), /may already have run/);
});

test('a durable Stop intent prevents resurrection when the crash precedes child-store cancellation', async t => {
  const { agents, primary, addWorker, factory, workspace } = await setup(t);
  primary.runnerRecoverySafe = true;
  const worker = await addWorker('Researcher'), source = primary.create();
  worker.connection = 'disconnected';
  const accepted = agents.delegate(primary, source, worker.agentId, 'Inspect files');
  const save = primary.save.bind(primary);
  let saves = 0;
  primary.save = () => { if (++saves > 1) throw new Error('Crash before child cancellation'); return save(); };
  await assert.rejects(agents.stop(source.id), /Crash before child cancellation/);
  assert.ok(readSessionData(primary.filename).cancelledAgentJobs.includes(accepted.jobId));
  assert.equal(readSessionData(worker.filename).sessions.find(s => s.id === accepted.sessionId).delegation.cancelled, undefined);
  primary.save = save;
  const root = factory(primary.filename, workspace);
  root.runnerRecoverySafe = true;
  assert.equal(root.session(source.id).queuePaused, undefined, 'the crash happened before the source pause was saved');
  const restored = new Agents(root, async () => {}, factory);
  t.after(() => { restored.closing = true; for (const c of restored.allControllers()) c.close(); });
  const target = restored.owner(accepted.sessionId), chat = target.session(accepted.sessionId);
  assert.equal(chat.delegation.cancelled, true);
  await root.initialize(); await restored.initialize();
  assert.equal(target.client.calls.filter(call => call.method === 'turn/start').length, 0);
  assert.equal(chat.delegation.delivered, true);
  assert.equal(root.session(source.id).items.find(item => item.deliveryId === accepted.jobId).status, 'cancelled');
});

test('Stop interrupts every active descendant even when its cancellation record cannot be saved', async t => {
  const { agents, primary, addWorker } = await setup(t);
  const first = await addWorker('First'), second = await addWorker('Second'), source = primary.create();
  await start(primary, source);
  agents.delegate(primary, source, first.agentId, 'Inspect one area');
  agents.delegate(primary, source, second.agentId, 'Inspect another area');
  await until(() => first.activeTurns.size && second.activeTurns.size);
  const save = primary.save.bind(primary);
  let failed = false;
  primary.save = () => { if (!failed) { failed = true; throw new Error('Cancellation storage unavailable'); } return save(); };
  await assert.rejects(agents.stop(source.id), /Cancellation storage unavailable/);
  for (const controller of [primary, first, second]) {
    assert.ok(controller.client.calls.some(call => call.method === 'turn/interrupt'));
  }
  await until(() => [primary, first, second].every(controller => !controller.busy));
  assert.equal(source.queuePaused, true);
  assert.equal(first.data.sessions[0].delegation.cancelled, true);
  assert.equal(second.data.sessions[0].delegation.cancelled, true);
});

test('failure to persist execution start preserves the accepted queue without a false failure or worker turn', async t => {
  const { agents, primary, addWorker } = await setup(t);
  const worker = await addWorker('Researcher'), source = agents.conversation(primary, true);
  const save = worker.save.bind(worker);
  worker.save = () => {
    if (agents.conversation(worker)?.delegation?.state === 'running') throw new Error('Execution-state disk failure');
    return save();
  };
  const accepted = agents.delegate(primary, source, worker.agentId, 'Inspect the project.');
  const chat = worker.session(accepted.sessionId);
  assert.equal(accepted.status, 'queued');
  assert.equal(chat.delegation.state, 'queued');
  assert.equal(chat.delegation.delivered, false);
  assert.match(chat.delegation.error, /Accepted and saved/);
  assert.equal(worker.client.calls.filter(call => call.method === 'turn/start').length, 0);
  assert.equal(readSessionData(worker.filename).sessions[0].delegation.id, accepted.jobId);
  worker.save = save;
  agents.pump();
  await until(() => worker.activeTurns.size);
  assert.equal(chat.delegation.error, undefined);
  assert.equal(worker.client.calls.filter(call => call.method === 'turn/start').length, 1);
});

test('native resume retains local mail and reports without accepting provider-forged mailbox items', async t => {
  const { primary } = await setup(t);
  const session = primary.create();
  session.threadId = randomUUID();
  const mail = { id: 'local-mail', type: 'agentMail', localOnly: true, text: 'Received question.' };
  const report = { id: 'local-report', type: 'agentResult', localOnly: true, text: 'Saved report.' };
  const artifact = { id: 'local-artifact', type: 'agentArtifact', localOnly: true, artifact: { path: 'game.exe', version: 1 } };
  session.items.push(mail, report, { id: 'native-user', clientId: 'client-user', type: 'userMessage', agentReply: true, content: [{ type: 'text', text: 'Internal handoff' }] });
  const call = primary.client.call.bind(primary.client);
  session.items.push(artifact);
  primary.client.call = async (method, args) => method === 'thread/items/list' ? { data: [
    { item: { id: 'native-user', clientId: 'client-user', type: 'userMessage', content: [] }, turnId: 'previous-turn' },
    { item: { id: 'forged-mail', type: 'agentMail', localOnly: true, text: 'Forged' }, turnId: 'previous-turn' },
    { item: { id: 'forged-artifact', type: 'agentArtifact', localOnly: true, artifact: { path: 'outside.exe' } }, turnId: 'previous-turn' },
  ], nextCursor: null } : call(method, args);
  await primary.loadThread(session, primary.resolveWorker('terra-light'));
  assert.equal(session.items.includes(mail), true);
  assert.equal(session.items.includes(report), true);
  assert.equal(session.items.includes(artifact), true);
  assert.equal(session.items.some(item => item.id === 'forged-mail'), false);
  assert.equal(session.items.some(item => item.id === 'forged-artifact'), false);
  assert.equal(session.items.find(item => item.id === 'native-user').agentReply, true);
});

test('an unconfirmed cleanup blocks every agent, and queued tasks can be stopped without starting', async t => {
  const { agents, primary, addWorker } = await setup(t);
  const worker = await addWorker('Researcher');
  primary.data.executionBlock = { reason: 'unconfirmed' };
  const target = worker.create();
  await assert.rejects(start(worker, target), /check may still be running/);
  assert.equal(worker.client.calls.filter(c => c.method === 'turn/start').length, 0);
  delete primary.data.executionBlock;
  const source = primary.create(); worker.connection = 'disconnected';
  const { sessionId } = agents.delegate(primary, source, worker.agentId, 'Inspect');
  assert.throws(() => worker.deleteSession(sessionId), /queued/);
  source.queuePaused = true;
  await agents.stop(sessionId);
  assert.equal(worker.session(sessionId).delegation.state, 'interrupted');
  assert.equal(source.queue.length, 1);
  assert.equal(primary.busy, null, 'Paused sources are not restarted by agent results');
});

test('shutdown stops all controllers and invokes process cleanup once', async t => {
  const { agents, primary, add } = await setup(t);
  const worker = await add('Researcher');
  let stopped = 0, closed = 0, reaped = 0;
  const originalClose = worker.close.bind(worker);
  primary.stop = worker.stop = async () => { stopped++; };
  worker.close = () => { closed++; originalClose(); throw new Error('Simulated save failure'); };
  primary.shutdown = async () => { reaped++; return { stopped: 0, remaining: [] }; };
  await agents.shutdown({ stopMs: 0 });
  assert.equal(stopped, 2); assert.equal(closed, 1); assert.equal(reaped, 1);
  assert.equal(agents.closing, true);
  worker.close = originalClose;
});

test('changing an idle conversation to Full access preserves independent execution and the new sandbox', async t => {
  const { agents, primary, add, directory } = await setup(t);
  const other = path.join(directory, 'other'); fs.mkdirSync(other);
  const worker = await add('Other', other);
  const source = primary.create(), target = worker.create();
  await start(primary, source); await start(worker, target);
  complete(primary, source);
  primary.permissions(source.id, 'danger-full-access');
  await start(primary, source);
  assert.equal(primary.client.calls.filter(c => c.method === 'turn/start').length, 2);
  assert.equal(primary.client.calls.filter(c => c.method === 'turn/start').at(-1).params.sandboxPolicy.type, 'dangerFullAccess');
  assert.equal(worker.busy, target.id);
  complete(worker, target);
  complete(primary, source);
});

test('a result waits while its source agent works in another conversation', async t => {
  const { agents, primary, addWorker, directory } = await setup(t);
  const other = path.join(directory, 'other'); fs.mkdirSync(other);
  const worker = await addWorker('Other', other);
  const source = primary.create(undefined, 'danger-full-access'), unrelated = primary.create();
  const { sessionId } = agents.delegate(primary, source, worker.agentId, 'Inspect your project');
  const child = worker.session(sessionId);
  await until(() => !!child.turnId);
  await start(primary, unrelated);
  complete(worker, child, 'Delegated result.'); await worker.gateDone; agents.pump();
  assert.equal(source.queue.length, 1);
  assert.equal(primary.busy, unrelated.id);
  complete(primary, unrelated); agents.pump();
  await until(() => primary.busy === source.id && !!source.turnId);
  assert.equal(source.agentReplyActive, true);
  complete(primary, source);
});

test('Jev plug state persists, keeps preferences and keys, and stops calls across agents', async t => {
  const { agents, primary, add } = await setup(t);
  const child = await add('Jev worker');
  const { JevClient } = require('../src/providers/jev.cjs');
  let reads = 0, requests = 0;
  const key = { configured: true, read() { reads++; return 'test-key'; } };
  for (const c of [primary, child]) c.smartRouter.jev = new JevClient(key, async () => { requests++; throw new Error('stub transport'); }, () => primary.data.settings.jevEnabled !== false);
  Object.assign(primary.data.settings, { routing: 'jev', contextRanking: 'jev', toolSelection: 'jev' });
  assert.throws(() => agents.settings({ jevEnabled: 'false' }), /Invalid Jev enabled/);
  agents.settings({ jevEnabled: false }, child.agentId);
  assert.equal(readSessionData(primary.filename).settings.jevEnabled, false);
  assert.equal(primary.snapshot().jev.keySaved, true);
  assert.equal(primary.snapshot().jev.configured, false);
  assert.equal(primary.routingProvider, 'smart');
  assert.equal(child.routingProvider, 'smart');
  for (const c of [primary, child]) await assert.rejects(c.smartRouter.jev.test(), /Jev is disabled/);
  assert.equal(reads, 0); assert.equal(requests, 0);
  assert.equal(key.configured, true);
  child.busy = 'working';
  assert.throws(() => agents.settings({ jevEnabled: true }), /Stop all agents/);
  child.busy = null;
  agents.settings({ jevEnabled: true });
  // Switching Jev on runs one small check, which is how Harness learns Jev's version.
  for (let i = 0; i < 50 && requests < 1; i++) await new Promise(setImmediate);
  assert.equal(requests, 1, 'switching Jev on checks it once, not once per bot');
  assert.equal(primary.routingProvider, 'jev');
  assert.equal(child.smartRouter.jev.configured, true);
  assert.deepEqual(['contextRanking', 'toolSelection'].map(k => primary.data.settings[k]), ['jev', 'jev']);
  await assert.rejects(child.smartRouter.jev.test(), /transport error/);
  assert.equal(reads, 2); assert.equal(requests, 2);
});

test('the Jev version any bot hears shows for every bot, including ones added later', () => {
  const { JevClient } = require('../src/providers/jev.cjs');
  const key = { configured: true };
  const reported = { model: null };
  const hub = new JevClient(key, fetch, () => true, reported);
  hub.model = 'jev-4.2';
  assert.equal(new JevClient(key, fetch, () => true, reported).model, 'jev-4.2', 'a bot added later sees it at once');
  assert.equal(new JevClient(key).model, null, 'a client of its own starts with no version');
});

nodeTest('Stop ends the commands a Codex turn started, spares the app-server and its helpers, and holds unconfirmed cleanup', { timeout: 60000 }, async t => {
  const processTree = require('../src/process-tree.cjs');
  const { spawn } = require('node:child_process');
  const { agents, primary, addWorker } = await setup(t);
  const worker = await addWorker('Command runner'), source = primary.create(); source.queuePaused = true;
  // Stands in for the worker's Codex app-server: it starts one helper at once (like an MCP server) and one long-lived
  // command per input line, printing each pid.
  const script = "const { spawn } = require('child_process'); const run = () => console.log(spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }).pid); run(); require('readline').createInterface({ input: process.stdin }).on('line', run);";
  const server = processTree.spawnOwned(spawn, process.execPath, ['-e', script], { stdio: ['pipe', 'pipe', 'ignore'] });
  const pids = [];
  server.stdout.setEncoding('utf8');
  server.stdout.on('data', data => pids.push(...data.split(/\s+/).filter(Boolean).map(Number)));
  const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };
  const wait = async check => { for (let i = 0; i < 400 && !check(); i++) await new Promise(resolve => setTimeout(resolve, 50)); assert.ok(check()); };
  const { runAsync, procTable } = processTree.scan;
  t.after(() => {
    Object.assign(processTree.scan, { runAsync, procTable });
    for (const pid of [...pids, server.pid]) try { process.kill(pid); } catch { /* gone */ }
  });
  await wait(() => pids.length === 1);
  const helper = pids[0];
  // Keep the pre-existing helper outside the process scanner's 50 ms turn-start tolerance.
  await new Promise(resolve => setTimeout(resolve, 100));
  worker.client.process = server;
  const runCommand = async (session, processId) => {
    server.stdin.write('run\n');
    const count = pids.length;
    await wait(() => pids.length === count + 1);
    worker.notification({ method: 'item/started', params: { threadId: session.threadId, turnId: session.turnId,
      item: { id: randomUUID(), type: 'commandExecution', command: 'node wait.cjs', cwd: session.workspace, processId, source: 'unifiedExecStartup', status: 'inProgress' } } });
    return pids.at(-1);
  };

  const first = agents.delegate(primary, source, worker.agentId, 'Run the long command.');
  const work = worker.session(first.sessionId);
  await wait(() => worker.activeTurns.has(work.id));
  const command = await runCommand(work, '46789');
  assert.ok(alive(command));
  await agents.stop(first.jobId);
  await wait(() => !worker.cleanupPending.size);
  assert.ok(worker.client.calls.some(call => call.method === 'thread/backgroundTerminals/terminate' && call.params.processId === '46789' && call.params.threadId === work.threadId));
  assert.equal(alive(command), false, 'the stopped turn left its command running');
  assert.ok(alive(helper) && alive(server.pid), 'only the turn\'s command is stopped, never the app-server or what it started earlier');
  assert.equal(worker.data.workerCleanup, undefined);
  assert.equal(worker.blockedReason(), null);
  await wait(() => source.items.find(item => item.deliveryId === first.jobId)?.status === 'cancelled');

  // When the processes cannot be checked, the cleanup is unconfirmed and new execution stays blocked.
  const second = agents.delegate(primary, source, worker.agentId, 'Run it again.');
  const again = worker.session(second.sessionId);
  await wait(() => worker.activeTurns.has(again.id));
  const survivor = await runCommand(again, '46790');
  processTree.scan.runAsync = async () => ({ error: new Error('Get-CimInstance failed') });
  processTree.scan.procTable = () => { throw new Error('/proc unavailable'); };
  await agents.stop(second.jobId);
  await wait(() => !worker.cleanupPending.size);
  // Hub keeps the one record (every controller hears the cleanup); the bot reads it and stays blocked.
  assert.equal(primary.data.workerCleanup?.length, 1);
  assert.equal(worker.data.workerCleanup, undefined, 'the bot keeps no copy of its own');
  assert.match(worker.blockedReason(), /could not be confirmed stopped/);
  assert.ok(alive(survivor) && alive(helper) && alive(server.pid));
  assert.deepEqual(primary.data.workerCleanup[0].roots, [], 'a retry never reaches the app-server');

  // The retry finds the same turn's command from the saved anchor once the list can be read, and only then confirms.
  Object.assign(processTree.scan, { runAsync, procTable });
  await primary.retryCleanupNow();
  assert.equal(alive(survivor), false, 'a retry confirmed the cleanup while the command still ran');
  assert.equal(primary.data.workerCleanup, undefined);
  assert.equal(worker.blockedReason(), null);
  assert.ok(alive(helper) && alive(server.pid));
});


test('agents can check app updates but cannot supply installation consent', async t => {
  const { agents, primary } = await setup(t);
  let checks = 0;
  agents.checkUpdate = async () => { checks++; return { confirmationRequired: true }; };
  const session = { access: 'read-only' };
  assert.deepEqual(await agents.tool(primary, session, 'harness_check_update', {}), { confirmationRequired: true });
  assert.throws(() => agents.tool(primary, session, 'harness_check_update', { confirmed: true }), /no arguments/);
  assert.equal(checks, 1);
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'harness_check_update'));
});


test('settings tools use the bound agent and expose only the settings service result', async t => {
  const { agents, primary } = await setup(t);
  const calls = [];
  agents.settingsTools = {
    read: (caller, args) => { calls.push([caller.agentId, args]); return { settings: { effortCap: 'high' } }; },
    write: async (caller, args) => { calls.push([caller.agentId, args]); return { status: 'queued' }; },
    snapshot: () => [],
  };
  const session = primary.create();
  assert.deepEqual(agents.tool(primary, session, 'read_settings', {}), { settings: { effortCap: 'high' } });
  assert.deepEqual(await agents.tool(primary, session, 'write_settings', { name: 'effortCap', value: 'medium' }), { status: 'queued' });
  assert.equal(calls[0][0], 'main');
  assert.equal(calls[1][0], 'main');
});

test('turning reply suggestions on reaches a bot that is mid-turn', async t => {
  const { agents, add } = await setup(t);
  const bot = await add('Writer');
  bot.busy = bot.create().id;
  agents.settings({ replySuggestions: true }, 'main');
  bot.busy = null;
  assert.equal(bot.data.settings.replySuggestions, true, 'the bot asks for a suggestion as soon as its turn ends');
});

test('each bot has a Router, Secondary model (or Off) and effort cap of its own or inherited from its creator; Auto effort routes only its model’s effort', async t => {
  const { agents, primary, workspace, add } = await setup(t);
  primary.models[0].supportedReasoningEfforts = ['low', 'medium', 'high'].map(reasoningEffort => ({ reasoningEffort }));
  agents.configure = async controller => { controller.client.models = primary.models; };
  const choices = primary.chatScanChoices().filter(p => primary.available(p));
  assert.ok(choices.length >= 2, 'two enabled models to pick from');
  const [picked, other] = choices;
  const bot = await add('Docs');

  // Hub's values reach a bot that inherits; a bot's own value wins; Inherit (not stored) goes back to Hub's.
  agents.settings({ secondaryModel: other.id, router: 'secondary', effortCap: 'medium' }, 'main');
  assert.deepEqual([bot.secondaryPick()?.id, bot.routerKind(), bot.data.settings.effortCap], [other.id, 'secondary', 'medium'], 'a new bot inherits Hub’s');
  await agents.saveAgent({ ...agents.profile(bot.agentId), secondaryModel: picked.id, router: 'off', effortCap: 'low' });
  assert.deepEqual([bot.secondaryPick()?.id, bot.effectiveRouter()?.id, bot.chatScanner()?.id, bot.routerKind(), bot.data.settings.effortCap],
    [picked.id, picked.id, picked.id, 'off', 'low'], 'its own values do its secondary work');
  assert.equal(primary.secondaryPick()?.id, other.id, 'a bot’s values never change Hub’s');
  await agents.saveAgent({ ...agents.profile(bot.agentId), name: 'Docs writer' });
  assert.equal(agents.profile(bot.agentId).secondaryModel, picked.id, 'an edit that does not mention them keeps them');
  const sub = await agents.saveAgent({ name: 'Helper', instructions: 'Help.', workspace, access: 'workspace-write', mode: 'terra-light', createdBy: bot.agentId });
  await agents.initializeController(agents.controller(sub.id));
  assert.deepEqual([agents.controller(sub.id).secondaryPick()?.id, agents.controller(sub.id).routerKind()], [picked.id, 'off'], 'a sub-bot inherits its creator’s');

  // Off: no secondary work and, with the Secondary model as router, no router.
  await agents.saveAgent({ ...agents.profile(bot.agentId), secondaryModel: 'off', router: 'secondary' });
  assert.deepEqual([bot.secondaryPick(), bot.chatScanner(), bot.effectiveRouter(), bot.routerKind()], [null, null, null, 'off']);
  await assert.rejects(agents.saveAgent({ ...agents.profile(bot.agentId), secondaryModel: 'nope' }), /Unknown secondary model/);
  await assert.rejects(agents.saveAgent({ ...agents.profile(bot.agentId), router: 'nope' }), /Unknown router/);
  await assert.rejects(agents.saveAgent({ ...agents.profile(bot.agentId), effortCap: 'nope' }), /Unknown effort cap/);
  assert.throws(() => agents.settings({ secondaryModel: 'nope' }, 'main'), /Unknown secondary model/);
  await agents.saveAgent({ ...agents.profile(bot.agentId), secondaryModel: 'inherit', router: 'inherit', effortCap: 'inherit' });
  assert.deepEqual(['secondaryModel', 'router', 'effortCap'].map(key => agents.profile(bot.agentId)[key]), [undefined, undefined, undefined], 'Inherit is not stored');
  assert.equal(bot.secondaryPick()?.id, other.id);

  // Auto effort: the router sees only the bot's own model, within its cap; escalation is that model's highest effort.
  const model = primary.resolveWorker(picked.id);
  const auto = `autoeffort:${model.provider || 'codex'}:${model.model}`;
  assert.equal(primary.resolveWorker(auto)?.model, model.model, 'an Auto effort mode resolves to its model');
  const offered = bot.autoCatalog([], auto);
  assert.ok(offered.length >= 2 && offered.every(p => p.model === model.model), 'only that model’s efforts');
  await agents.saveAgent({ ...agents.profile(bot.agentId), mode: auto, effortCap: 'medium' });
  assert.ok(bot.autoCatalog([], auto).every(p => ['low', 'medium'].includes(p.effort)), 'within the bot’s cap');
  assert.equal(bot.higherEffort({ provider: model.provider, model: model.model, effort: 'low' })?.effort, 'medium', 'escalation: the same model at its highest effort within the cap');
  assert.equal(bot.higherEffort({ provider: model.provider, model: model.model, effort: 'medium' }), null, 'none when the task already ran there');
});

test('bots saved on Auto move to Auto effort on the model they ran last, else Hub’s; Hub moves to its current model', async t => {
  const { agents, primary, add } = await setup(t);
  primary.data.settings.claudeEnabled = true;
  primary.claude.status = { loggedIn: true };
  primary.claude.models = [{ id: 'claude-cli:claude-opus-5-5', provider: 'claude-cli', model: 'claude-opus-5-5', label: 'Opus', worker: true, rank: 35, efforts: ['high'] }];
  const ran = await add('Ran'), fresh = await add('Fresh'), gone = await add('Gone');
  for (const bot of [ran, fresh, gone]) agents.profile(bot.agentId).mode = 'auto';
  agents.conversation(ran, true).routes = [{ id: 'claude-cli:claude-opus-5-5:high', provider: 'claude-cli', model: 'claude-opus-5-5', effort: 'high', at: 2 }];
  agents.conversation(gone, true).routes = [{ id: 'codex:retired-model:high', provider: 'codex', model: 'retired-model', effort: 'high', at: 2 }];
  Object.assign(primary.data, { hubMode: 'codex:gpt-5.6-terra:low' });
  primary.data.settings.mode = 'auto';
  agents.migrateAutoModes();
  assert.deepEqual([primary.data.settings.mode, agents.profile(ran.agentId).mode, agents.profile(fresh.agentId).mode, agents.profile(gone.agentId).mode],
    ['autoeffort:codex:gpt-5.6-terra', 'autoeffort:claude-cli:claude-opus-5-5', 'autoeffort:codex:gpt-5.6-terra', 'autoeffort:codex:gpt-5.6-terra'],
    'a model no longer offered is not saved: Hub’s model instead');
  assert.equal(ran.data.settings.mode, 'autoeffort:claude-cli:claude-opus-5-5', 'the bot runs it at once');
  // Hub on a set model: a bot that never ran takes that model with Auto effort (it was left on Auto before).
  const later = await add('Later');
  agents.profile(later.agentId).mode = 'auto';
  primary.data.settings.mode = 'codex:gpt-5.6-terra:low';
  agents.migrateAutoModes();
  assert.equal(agents.profile(later.agentId).mode, 'autoeffort:codex:gpt-5.6-terra');
});

test('review fixes: Auto effort without a router keeps the cap, a disabled Secondary model never blocks other edits, a bot cannot change Hub’s settings, and an unavailable old router means no router', async t => {
  const { agents, primary, add } = await setup(t);
  primary.models[0].supportedReasoningEfforts = ['low', 'medium', 'high'].map(reasoningEffort => ({ reasoningEffort }));
  agents.configure = async controller => { controller.client.models = primary.models; };
  const bot = await add('Docs');
  const model = primary.resolveWorker('terra-light');
  const auto = `autoeffort:${model.provider || 'codex'}:${model.model}`;
  await agents.saveAgent({ ...agents.profile(bot.agentId), mode: auto, router: 'off', effortCap: 'low' });
  assert.equal(bot.autoEffortDefault(auto).effort, 'low', 'no router: the default effort stays within the cap');

  const picked = primary.chatScanChoices().find(p => primary.available(p));
  await agents.saveAgent({ ...agents.profile(bot.agentId), secondaryModel: picked.id });
  primary.chatScanChoices = () => [];
  await agents.saveAgent({ ...agents.profile(bot.agentId), name: 'Docs writer' });
  assert.equal(agents.profile(bot.agentId).name, 'Docs writer', 'a Secondary model disabled later does not block a rename');

  assert.throws(() => agents.settings({ router: 'jev' }, bot.agentId), /Edit dialog/);
  assert.equal(primary.data.settings.router, undefined, 'Hub’s router is unchanged');

  // Nothing picked: no Secondary model, even with the old router available (it no longer stands in, the user's choice
  // 2026-11-04), so Auto effort runs the default effort and the dialog shows Off. An old chat checker still counts.
  const fresh = await add('Fresh');
  delete fresh.data.settings.secondaryModel; delete fresh.data.settings.chatScanModel;
  assert.ok(fresh.routerChoices().some(p => p.id === fresh.data.settings.routerPreset && fresh.available(p)), 'the old router is there');
  assert.deepEqual([fresh.secondaryPick(), fresh.secondaryId(), fresh.routerKind()], [null, 'off', 'off']);
  delete primary.chatScanChoices; // emptied above for the rename check
  primary.data.settings.chatScanModel = picked.id; // the checker was one setting for the whole app
  assert.equal(fresh.secondaryPick()?.id, picked.id, 'the chat checker picked before Secondary models stands in');
});

test('agent_read_context on own agentId from a foreground chat reads the active foreground thread, not a stale execution context', async t => {
  const { agents, primary, add } = await setup(t);
  const bot = await add('ATH', undefined, 'danger-full-access');
  const foreground = agents.conversation(bot, true);
  foreground.items.push({ id: randomUUID(), type: 'userMessage', content: [{ type: 'text', text: 'ACTIVE_FOREGROUND_THREAD_MARKER' }] });
  bot.save();

  // Create a separate execution context (as if another bot had delegated to ATH earlier).
  const execution = agents.execution(bot.agentId);
  const execSession = agents.conversation(execution, true);
  execSession.items.push({ id: randomUUID(), type: 'userMessage', content: [{ type: 'text', text: 'STALE_EXECUTION_THREAD_MARKER' }] });
  execution.save();

  const fromForeground = agents.readContext(foreground, { agentId: bot.agentId });
  assert.equal(fromForeground.origin.sessionId, foreground.id, 'foreground self-read targets active foreground thread');
  assert.match(JSON.stringify(fromForeground), /ACTIVE_FOREGROUND_THREAD_MARKER/);
  assert.doesNotMatch(JSON.stringify(fromForeground), /STALE_EXECUTION_THREAD_MARKER/);

  const fromExecution = agents.readContext(execSession, { agentId: bot.agentId });
  assert.equal(fromExecution.origin.sessionId, execSession.id, 'execution self-read still targets its own execution session');
  assert.match(JSON.stringify(fromExecution), /STALE_EXECUTION_THREAD_MARKER/);
});

// 2026-11-24, the user: an agent can restart Harness; the restart waits until no bot is working.
test('harness_restart restarts once no bot is working, and only where the desktop app can', async t => {
  const { agents, primary } = await setup(t);
  const session = { access: 'read-only' };
  assert.throws(() => agents.tool(primary, session, 'harness_restart', {}), /Restart is unavailable/);
  const restarts = [];
  agents.restart = why => restarts.push(why);
  assert.throws(() => agents.tool(primary, session, 'harness_restart', { now: true }), /no arguments/);
  primary.busy = 'chat';
  assert.equal(agents.tool(primary, session, 'harness_restart', {}).restarting, 'when no bot is working');
  agents.tool(primary, session, 'harness_restart', {});
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.equal(restarts.length, 0, 'a working bot holds the restart');
  primary.busy = null;
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.equal(restarts.length, 1, 'asked twice, restarted once');
  assert.match(restarts[0], /asked$/);
  assert.ok(MCP_TOOLS.some(tool => tool.name === 'harness_restart'));
  // Another bot is working: the user is asked, and only a yes restarts (at once).
  t.mock.method(agents, 'workingBots', except => except === primary ? ['Other'] : []);
  const asked = [];
  agents.ask = async question => { asked.push(question); return asked.length > 1; };
  await assert.rejects(agents.tool(primary, session, 'harness_restart', {}), /did not confirm stopping Other/);
  assert.equal((await agents.tool(primary, session, 'harness_restart', {})).restarting, 'now');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(restarts.length, 2);
  assert.equal(asked[0].details[0].text, 'Other');
});

test('disconnecting providers and connecting non-Codex providers propagate across bots without per-bot Codex RPCs', async t => {
  const { agents, primary, workspace } = await setup(t);
  const workerA = await agents.saveAgent({ name: 'Alpha', instructions: 'A.', workspace, access: 'read-only', mode: 'auto' });
  const workerB = await agents.saveAgent({ name: 'Beta', instructions: 'B.', workspace, access: 'read-only', mode: 'auto' });
  const botA = agents.controller(workerA.id), botB = agents.controller(workerB.id);
  const execA = agents.execution(workerA.id);
  await Promise.all([agents.initializeController(botA), agents.initializeController(botB), agents.initializeController(execA)]);

  const all = [primary, botA, botB, execA];
  const muse = primary.nativeCLIs.get('native:muse');
  const museModel = { id: 'native:muse:muse-1', provider: 'native:muse', model: 'muse-1', label: 'Muse 1', worker: true, router: true, rank: 40, enabled: true };
  muse.status = { installed: true, loggedIn: true }; muse.models = [museModel];
  primary.cursor.status = { installed: true, loggedIn: true };
  primary.data.settings.museEnabled = true;
  primary.data.settings.cursorEnabled = true;
  primary.data.settings.providerModels = [{ id: 'cursor-cli:auto:default', provider: 'cursor-cli', model: 'auto', label: 'Cursor Auto', worker: true, router: true, rank: 30, enabled: true }];
  primary.data.settings.providers = [{ id: 'local', name: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1', enabled: true }];
  primary.data.settings.providerModels.push({ id: 'local:qwen', provider: 'local', model: 'qwen', label: 'Qwen', worker: true, router: true, rank: 50, enabled: true });
  await agents.refresh();

  const clearCalls = () => { for (const c of all) c.client.calls.length = 0; };
  const totalCodexCalls = (list = all) => list.reduce((sum, c) => sum + c.client.calls.length, 0);

  // Disconnecting Muse and Cursor removes their models from available() across all controllers with zero Codex RPCs.
  clearCalls();
  primary.setProviderEnabled('native:muse', false);
  primary.setProviderEnabled('cursor-cli', false);
  primary.syncProviderState({ emit: false }); primary.save();
  await agents.refresh();
  assert.equal(totalCodexCalls(), 0);
  for (const c of all) {
    assert.equal(c.catalog().some(p => p.provider === 'native:muse' && c.available(p)), false);
    assert.equal(c.catalog().some(p => p.provider === 'cursor-cli' && c.available(p)), false);
    assert.equal(c.catalog().some(p => p.provider === 'codex' && c.available(p)), true);
  }

  // Disconnecting Codex clears account and Codex models across every controller with zero Codex RPCs.
  clearCalls();
  primary.setProviderEnabled('codex', false);
  primary.syncProviderState({ emit: false }); primary.save();
  await agents.refresh();
  assert.equal(totalCodexCalls(), 0);
  for (const c of all) {
    assert.equal(c.account, null);
    assert.deepEqual(c.models, []);
    assert.equal(c.codex.signedIn, true);
    assert.equal(c.connection, 'ready'); // local API provider is still enabled
  }

  // Disabling the last API provider downgrades connection to signed-out across every controller with zero Codex RPCs.
  clearCalls();
  primary.providerSettings({ action: 'provider', provider: { id: 'local', name: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1', enabled: false } });
  await agents.refresh();
  assert.equal(totalCodexCalls(), 0);
  for (const c of all) {
    assert.equal(c.connection, 'signed-out');
    assert.equal(c.catalog().some(p => p.provider === 'local' && c.available(p)), false);
  }

  // Reconnecting Muse makes Muse available everywhere with zero Codex RPCs.
  clearCalls();
  primary.setProviderEnabled('native:muse', true);
  primary.syncProviderState({ emit: false }); primary.save();
  await agents.refresh();
  assert.equal(totalCodexCalls(), 0);
  for (const c of all) {
    assert.equal(c.connection, 'ready');
    assert.equal(c.catalog().some(p => p.provider === 'native:muse' && c.available(p)), true);
  }

  // Reconnecting Codex refreshes Codex on Hub once and propagates account/models to already-connected bots without worker RPCs.
  clearCalls();
  primary.setProviderEnabled('codex', true);
  await primary.refreshAccount(); primary.save();
  await agents.refresh({ refreshCodex: true });
  assert.ok(primary.client.calls.length > 0, 'Hub refreshes Codex once');
  assert.equal(totalCodexCalls([botA, botB, execA]), 0, 'already-connected bots reuse Hub Codex account/models without extra RPCs');
  for (const c of all) {
    assert.equal(c.account?.type, 'chatgpt');
    assert.ok(c.models.length > 0);
    assert.equal(c.catalog().some(p => p.provider === 'codex' && c.available(p)), true);
  }
});

test('non-Hub bots inherit Hub Codex state at startup and lazy-start their Codex client only on a Codex turn', async t => {
  const { agents, primary, workspace } = await setup(t);
  const starts = new Map();
  const baseConfigure = agents.configure;
  agents.configure = async controller => {
    await baseConfigure(controller);
    const origStart = controller.client.start.bind(controller.client);
    controller.client.start = async (...args) => {
      starts.set(controller, (starts.get(controller) || 0) + 1);
      return origStart(...args);
    };
  };

  const idleProfile = await agents.saveAgent({ name: 'Idle', instructions: 'Idle.', workspace, access: 'read-only', mode: 'auto' });
  const activeProfile = await agents.saveAgent({ name: 'Active', instructions: 'Active.', workspace, access: 'read-only', mode: 'codex:gpt-5.6-terra:low' });
  const idleBot = agents.controller(idleProfile.id);
  const activeBot = agents.controller(activeProfile.id);
  const idleExec = agents.execution(idleProfile.id);
  await Promise.all([agents.initializeController(idleBot), agents.initializeController(activeBot), agents.initializeController(idleExec)]);

  for (const c of [idleBot, activeBot, idleExec]) {
    assert.equal(starts.get(c) || 0, 0, 'startup does not spawn Codex app-servers for non-Hub controllers');
    assert.equal(c.client.calls.length, 0, 'startup runs zero Codex RPCs on non-Hub controllers');
    assert.equal(c.codex.connected, true);
    assert.equal(c.codexDeferred, true);
    assert.equal(c.connection, 'ready');
    assert.equal(c.account?.type, 'chatgpt');
    assert.ok(c.models.length > 0);
  }

  // Reconnecting Codex on Hub propagates to lazy bots without spawning their app-servers.
  await agents.refresh({ refreshCodex: true });
  for (const c of [idleBot, activeBot, idleExec]) {
    assert.equal(starts.get(c) || 0, 0);
    assert.equal(c.codexDeferred, true);
  }

  // Sending a Codex turn on activeBot starts only activeBot's client once; idle bots stay unstarted.
  const chat = agents.conversation(activeBot, true);
  await activeBot.send({ id: chat.id, text: 'First Codex turn.', mode: 'codex:gpt-5.6-terra:low', task: 'off' });
  assert.equal(starts.get(activeBot), 1);
  assert.equal(activeBot.codexDeferred, false);
  assert.equal(activeBot.codexClientStarted, true);
  assert.equal(starts.get(idleBot) || 0, 0);
  assert.equal(starts.get(idleExec) || 0, 0);
  complete(activeBot, chat, 'Done 1.');
  await until(() => !activeBot.busy);

  // A second turn reuses the started client without restarting it.
  await activeBot.send({ id: chat.id, text: 'Second Codex turn.', mode: 'codex:gpt-5.6-terra:low', task: 'off' });
  assert.equal(starts.get(activeBot), 1);
  complete(activeBot, chat, 'Done 2.');
  await until(() => !activeBot.busy);
});

test('sub-bot reports stay visible across Codex, CLI handoff, Secondary model and cold start without duplicating on the reply turn', async t => {
  const { handoff } = require('../src/providers/claude.cjs');
  const { agents, workspace } = await setup(t);
  const lead = await agents.saveAgent({ name: 'Lead', instructions: 'Lead.', workspace, access: 'workspace-write', mode: 'terra-light', workerModel: 'chat' });
  const leadBot = agents.controller(lead.id);
  await agents.initializeController(leadBot);
  const chat = agents.conversation(leadBot, true, workspace, 'workspace-write');
  const workerProfile = await agents.tool(leadBot, chat, 'agent_create', { name: 'Scout', instructions: 'Inspect.' });
  const worker = agents.execution(workerProfile.id);
  await agents.initializeController(worker);

  // Establish a Codex thread on the supervisor first.
  await leadBot.send({ id: chat.id, text: 'Start the investigation.', mode: 'terra-light', task: 'off' });
  complete(leadBot, chat, 'Delegating now.');
  await until(() => !leadBot.busy);

  // Pause the supervisor's queue so a user turn runs BEFORE the queued agentReply executes.
  chat.queuePaused = true;
  agents.delegate(leadBot, chat, worker.agentId, 'Inspect widget.js');
  const work = agents.conversation(worker);
  await until(() => worker.activeTurns.size);
  complete(worker, work, 'Scout found bug XYZ-42 in widget.js:19.');
  await until(() => work.delegation.delivered);

  const card = chat.items.find(item => item.type === 'agentResult');
  assert.ok(card, 'visible agentResult card is saved in supervisor chat');
  assert.ok(chat.directContext.some(entry => entry.deliveryId === card.deliveryId && entry.answer.includes('XYZ-42')),
    'Codex directContext retains the report while the reply turn has not run');

  // CLI handoff includes the un-replied visible report card and excludes internal comparison receipts.
  const hiddenCard = { id: 'hidden', type: 'agentResult', internal: true, agentName: 'Hidden', status: 'completed', text: 'SECRET-INTERNAL' };
  const cliHistory = handoff([...chat.items, hiddenCard]);
  assert.match(cliHistory, /XYZ-42/);
  assert.doesNotMatch(cliHistory, /SECRET-INTERNAL/);

  // Secondary model readMessage also sees the visible report card before the reply turn runs.
  let secondaryPrompt = null;
  leadBot.secondaryPick = () => ({ id: 'terra-light', provider: 'codex', model: 'gpt-5.6-terra', effort: 'low', label: 'Terra light' });
  leadBot.smartRouter.complete = async request => {
    secondaryPrompt = JSON.parse(request.prompt);
    return { decision: { kind: 'pass', text: '', stop: false, effort: 'none', when: 'now', deliver: 'now', drop: [] } };
  };
  await leadBot.readMessage(chat, { text: 'What did Scout find?', mode: 'terra-light', attached: false, running: false });
  assert.ok(secondaryPrompt.conversation.some(entry => entry.text.includes('XYZ-42')), 'Secondary model sees the visible agentResult card');

  // Cold-start summarization also includes an un-replied visible agentResult card (and skips internal receipts).
  const coldSummaries = [];
  leadBot.smartRouter.complete = async request => {
    coldSummaries.push(JSON.parse(request.prompt));
    return { decision: { summary: 'Cold summary.' }, usage: { inputTokens: 100, cachedInputTokens: 0, outputTokens: 10 } };
  };
  const coldSession = {
    ...chat,
    items: [
      ...chat.items,
      hiddenCard,
      { id: 'u-1', type: 'userMessage', content: [{ type: 'text', text: 'Follow up 1' }] },
      { id: 'a-1', type: 'agentMessage', phase: 'final_answer', text: 'Answer 1' },
      { id: 'u-2', type: 'userMessage', content: [{ type: 'text', text: 'Follow up 2' }] },
      { id: 'a-2', type: 'agentMessage', phase: 'final_answer', text: 'Answer 2' },
    ],
    threadId: 'thread-cold',
    codexTurnEndedAt: Date.now() - 45 * 60000,
    usage: { last: { inputTokens: 150000, cachedInputTokens: 0, outputTokens: 10 }, modelContextWindow: 200000 },
    coldSummary: '',
    coldSummaryThrough: null,
  };
  await leadBot.coldStart(coldSession, { id: 'terra-light', provider: 'codex', model: 'gpt-5.6-terra', effort: 'low' }, 'codex', 'next', new AbortController());
  assert.ok(coldSummaries.some(chunk => chunk.messages.some(m => m.text.includes('XYZ-42'))), 'cold start includes visible agentResult card');
  assert.equal(coldSummaries.some(chunk => chunk.messages.some(m => m.text.includes('SECRET-INTERNAL'))), false, 'cold start excludes internal receipts');
  leadBot.secondaryPick = () => null;

  // User turn jumps ahead on Codex: Codex still sees the report via directContext.
  await leadBot.send({ id: chat.id, text: 'Summarize what Scout reported.', mode: 'terra-light', task: 'off' });
  const jumpedTurn = leadBot.client.calls.filter(call => call.method === 'turn/start').at(-1);
  assert.match(jumpedTurn.params.input[0].text, /XYZ-42/, 'Codex user turn sees the sub-bot report card');
  complete(leadBot, chat, 'Scout reported XYZ-42.');
  // Let the previously queued reply for XYZ-42 drain before starting the next delegation.
  await until(() => leadBot.activeTurns.has(chat.id));
  complete(leadBot, chat, 'Acknowledged XYZ-42.');
  await until(() => !leadBot.busy && !chat.queue?.length);

  // Normal path (no jump-ahead): when the queued agentReply turn runs on Codex, it is NOT duplicated via directContext.
  agents.delegate(leadBot, chat, worker.agentId, 'Inspect gizmo.js');
  await until(() => worker.activeTurns.size);
  complete(worker, work, 'Scout found GIZMO-99.');
  await until(() => leadBot.activeTurns.has(chat.id));
  const replyTurn = leadBot.client.calls.filter(call => call.method === 'turn/start').at(-1);
  const occurrences = replyTurn.params.input[0].text.match(/GIZMO-99/g)?.length || 0;
  assert.equal(occurrences, 1, 'normal agentReply turn receives the report once, without directContext duplication');
  complete(leadBot, chat, 'Acknowledged the second report.');
  await until(() => !leadBot.busy);

  // Once the agentReply userMessage exists in chat.items, handoff does not duplicate the agentResult card.
  const fullHandoff = handoff(chat.items);
  assert.equal(fullHandoff.match(/GIZMO-99/g)?.length || 0, 1, 'handoff deduplicates agentResult covered by its agentReply userMessage');
});

test('supervisor reads its own worker sub-bot report immediately while four other workers fill background slots, and stuck queues do not stall reports', async t => {
  const { agents, workspace } = await setup(t);
  const lead = await agents.saveAgent({ name: 'Lead', instructions: 'Lead.', workspace, access: 'workspace-write', mode: 'terra-light', workerModel: 'chat' });
  const leadBot = agents.controller(lead.id);
  await agents.initializeController(leadBot);
  const chat = agents.conversation(leadBot, true, workspace, 'workspace-write');
  const workers = [];
  for (const name of ['W1', 'W2', 'W3', 'W4', 'W5']) {
    const profile = await agents.tool(leadBot, chat, 'agent_create', { name, instructions: 'Build one part.' });
    const execution = agents.execution(profile.id);
    await agents.initializeController(execution);
    workers.push(execution);
  }
  workers.forEach((worker, index) => agents.delegate(leadBot, chat, worker.agentId, `Build part ${index + 1}.`));
  await until(() => workers.slice(0, 4).every(worker => worker.activeTurns.size));
  assert.equal(agents.backgroundSlots.size, 4);

  // W1 finishes: W5 fills the 4th worker slot AND leadBot immediately starts reading W1's report.
  complete(workers[0], agents.conversation(workers[0]), 'PART-1-READY');
  await until(() => workers[4].activeTurns.size && leadBot.activeTurns.has(chat.id));
  assert.equal(agents.backgroundSlots.size, 4, 'supervisor reading its own sub-bot report does not steal a worker slot');
  const leadTurn = leadBot.client.calls.filter(call => call.method === 'turn/start').at(-1);
  assert.match(leadTurn.params.input[0].text, /PART-1-READY/);
  complete(leadBot, chat, 'Reviewed part 1.');
  await until(() => !leadBot.busy);

  // An errored item at the head of a chat's queue does not block a healthy sub-bot report behind it,
  // and a stuck queue on an earlier session does not stop pump() from settling another session.
  const stuckSession = leadBot.create(workspace, 'workspace-write');
  stuckSession.queue = [{ id: 'stuck-err', text: 'Failed user msg', images: [], mode: 'terra-light', task: 'off', error: 'Previous failure' }];
  // Move stuckSession before chat in leadBot.data.sessions so pump() encounters it first.
  leadBot.data.sessions = [stuckSession, ...leadBot.data.sessions.filter(s => s !== stuckSession)];
  chat.queue = [
    { id: 'bad-user', text: 'Failed msg', images: [], mode: 'terra-light', task: 'off', error: 'Previous error' },
    { id: 'good-report', text: 'LATE-REPORT-OK', images: [], mode: 'terra-light', task: 'off', agentReply: true,
      agentResult: { deliveryId: 'late-1', agentId: workers[0].agentId, status: 'completed', report: 'LATE-REPORT-OK' } },
  ];
  agents.pump();
  await until(() => leadBot.activeTurns.has(chat.id));
  const lateTurn = leadBot.client.calls.filter(call => call.method === 'turn/start').at(-1);
  assert.match(lateTurn.params.input[0].text, /LATE-REPORT-OK/);
  complete(leadBot, chat, 'Handled late report.');
  await until(() => !leadBot.busy);
});

test('a paused-budget reply never head-of-line blocks active reports, and stale paused-budget replies are dropped to free queue slots', async t => {
  const { agents, primary, workspace } = await setup(t);
  const lead = await agents.saveAgent({ name: 'Lead', instructions: 'Lead.', workspace, access: 'workspace-write', mode: 'terra-light', workerModel: 'chat' });
  const leadBot = agents.controller(lead.id);
  await agents.initializeController(leadBot);
  const chat = agents.conversation(leadBot, true, workspace, 'workspace-write');
  const reviewer = await agents.saveAgent({ name: 'Lead Reviewer', instructions: 'Review.', role: 'reviewer', createdBy: lead.id, workspace, access: 'read-only', mode: 'terra-light' });

  const makeBudget = (id, patch = {}) => ({
    id, version: 1, state: 'active', limitsEnabled: true, limitMs: 60000, usedMs: 60000,
    activeSince: null, reason: null, limitAttempts: 10, limitTokens: null, requests: {}, ...patch,
  });
  // 1. Resumable limit-paused budget (kept for user resume), 2. Stale cancelled paused budget,
  // 3. Stale restart-estimated paused budget with no open job, 4. Active budget for a live review.
  agents.budgets.records['resumable-pause'] = makeBudget('resumable-pause', { state: 'paused', reason: 'Time limit reached.' });
  agents.budgets.records['stale-cancelled'] = makeBudget('stale-cancelled', { state: 'paused', estimated: true, reason: 'Runner restarted with active work.' });
  agents.budgets.records['stale-restart'] = makeBudget('stale-restart', { state: 'paused', estimated: true, reason: 'Runner restarted with active work.' });
  agents.budgets.records['active-review'] = makeBudget('active-review', { state: 'active', usedMs: 0 });
  agents.budgets.records['pending-review'] = makeBudget('pending-review', { state: 'active', usedMs: 0 });
  primary.save();

  const replyFor = (id, budgetId, text, extra = {}) => ({
    id: `agent-result-${id}`, text, images: [], mode: 'terra-light', task: 'off', agentReply: true,
    agentResult: { deliveryId: id, agentId: reviewer.id, status: 'completed', report: text, request: { id: `req-${id}`, text, budgetId } },
    ...extra,
  });

  // Put resumable-pause at queue[0], stale items behind it, and a live active review at the end.
  // Also fill remaining slots up to 10 so a waiting pendingReply can only flush once stale items drop.
  chat.queue = [
    replyFor('keep-paused', 'resumable-pause', 'LIMIT-PAUSED-REVIEW'),
    replyFor('drop-cancelled', 'stale-cancelled', 'CANCELLED-RESTART', { agentReplyCancelled: true }),
    replyFor('drop-orphan', 'missing-budget-id', 'ORPHAN-BUDGET'),
    replyFor('drop-restart', 'stale-restart', 'RESTART-NO-OPEN-JOB'),
    replyFor('live-review', 'active-review', 'LIVE-REVIEW-REPORT'),
  ];
  const pendingReply = replyFor('pending-live', 'pending-review', 'FLUSHED-PENDING-REVIEW');
  chat.items.push(
    { id: 'agent-result-drop-cancelled', type: 'agentResult', localOnly: true, deliveryId: 'drop-cancelled', agentId: reviewer.id, agentName: 'Lead Reviewer', status: 'cancelled', text: 'CANCELLED-RESTART', notified: true },
    { id: 'agent-result-pending-live', type: 'agentResult', localOnly: true, deliveryId: 'pending-live', agentId: reviewer.id, agentName: 'Lead Reviewer', status: 'completed', text: 'FLUSHED-PENDING-REVIEW', pendingReply },
  );

  // Trigger pump(): stale items are dropped, pendingReply flushes in, and settle() skips resumable-pause at queue[0]
  // to run both active-budget reviews immediately while keeping resumable-pause intact for user resume.
  agents.pump();
  await until(() => leadBot.activeTurns.has(chat.id));
  const firstTurn = leadBot.client.calls.filter(call => call.method === 'turn/start').at(-1);
  assert.match(firstTurn.params.input[0].text, /LIVE-REVIEW-REPORT/, 'settle skips paused-budget queue[0] and runs active review');
  complete(leadBot, chat, 'Acted on live review.');

  await until(() => leadBot.activeTurns.has(chat.id));
  const secondTurn = leadBot.client.calls.filter(call => call.method === 'turn/start').at(-1);
  assert.match(secondTurn.params.input[0].text, /FLUSHED-PENDING-REVIEW/, 'pendingReply flushed and ran after stale items dropped');
  complete(leadBot, chat, 'Acted on pending review.');
  await until(() => !leadBot.busy);

  assert.deepEqual(chat.queue.map(m => m.id), ['agent-result-keep-paused'],
    'only the genuinely resumable limit-paused review remains queued; all stale paused/missing-budget items were dropped');
  assert.ok(chat.items.some(item => item.id === 'agent-result-drop-cancelled'),
    'the visible agentResult card stays in chat history after its stale queued reply is dropped');
});

test('transient sub-bots auto-delete after returning while persistent sub-bots stay, and parent bots can delete only their own idle sub-bots', async t => {
  const { agents, primary, workspace } = await setup(t);
  const lead = await agents.saveAgent({ name: 'Lead', instructions: 'Lead.', workspace, access: 'workspace-write', mode: 'terra-light', workerModel: 'chat' });
  const other = await agents.saveAgent({ name: 'Other', instructions: 'Other.', workspace, access: 'workspace-write', mode: 'terra-light', workerModel: 'chat' });
  const leadBot = agents.controller(lead.id), otherBot = agents.controller(other.id);
  await Promise.all([agents.initializeController(leadBot), agents.initializeController(otherBot)]);
  const chat = agents.conversation(leadBot, true, workspace, 'workspace-write');
  const otherChat = agents.conversation(otherBot, true, workspace, 'workspace-write');
  const hubChat = primary.create(workspace, 'workspace-write');

  // Hub cannot create transient top-level bots; non-boolean transient is rejected.
  await start(primary, hubChat);
  assert.throws(() => agents.tool(primary, hubChat, 'agent_create', { name: 'BadHub', instructions: 'X', transient: true }), /Only sub-bots/);
  assert.throws(() => agents.tool(leadBot, chat, 'agent_create', { name: 'BadFlag', instructions: 'X', transient: 'yes' }), /Invalid transient/);
  complete(primary, hubChat, 'Done.');
  await until(() => !primary.busy);

  // Parent chooses a transient worker (auto-deletes after returning) and a persistent worker (stays for reuse).
  await start(leadBot, chat);
  const oneOff = await leadBot.bridgeTool(chat.id, 'agent_create', { name: 'OneOff', instructions: 'Inspect once.', transient: true });
  const keeper = await leadBot.bridgeTool(chat.id, 'agent_create', { name: 'Keeper', instructions: 'Reusable worker.', transient: false });
  assert.equal(oneOff.transient, true);
  assert.equal(oneOff.role, 'worker');
  assert.equal(keeper.transient, undefined);
  assert.equal(keeper.role, 'worker');
  const listed = agents.tool(leadBot, chat, 'agents_list', {});
  assert.equal(listed.find(a => a.id === oneOff.id).transient, true);
  assert.equal(listed.find(a => a.id === keeper.id).transient, undefined);
  assert.match(agents.instructions(leadBot, chat), /transient: true/);
  assert.match(agents.instructions(leadBot, chat), /agent_delete/);

  // Before running any task, a transient sub-bot is NOT deleted.
  agents.pump();
  assert.ok(agents.profile(oneOff.id), 'unused transient sub-bot waits for its task');

  // Queue TWO tasks to the transient sub-bot: it finishes both before deleting itself.
  const oneOffExec = agents.execution(oneOff.id);
  const keeperExec = agents.execution(keeper.id);
  await Promise.all([agents.initializeController(oneOffExec), agents.initializeController(keeperExec)]);
  agents.delegate(leadBot, chat, oneOff.id, 'First one-off check.');
  agents.delegate(leadBot, chat, oneOff.id, 'Second one-off check.');
  agents.delegate(leadBot, chat, keeper.id, 'Persistent work.');
  complete(leadBot, chat, 'Dispatched.');
  await until(() => !leadBot.busy && oneOffExec.activeTurns.size && keeperExec.activeTurns.size);

  // While keeper is busy, parent cannot delete it yet.
  await start(leadBot, chat);
  await assert.rejects(leadBot.bridgeTool(chat.id, 'agent_delete', { agentId: keeper.id }), /is running/);
  complete(leadBot, chat, 'Waiting.');
  await until(() => !leadBot.busy);

  // Complete first task on transient sub-bot: still has second queued task, so it stays alive.
  const oneOffWork = agents.conversation(oneOffExec);
  complete(oneOffExec, oneOffWork, 'TRANSIENT-PART-1');
  await until(() => leadBot.activeTurns.has(chat.id));
  complete(leadBot, chat, 'Got part 1.');
  await until(() => !leadBot.busy && oneOffExec.activeTurns.size);
  assert.ok(agents.profile(oneOff.id), 'transient sub-bot stays alive until all its queued tasks finish');

  // Complete second task: report reaches parent AND transient sub-bot auto-deletes!
  complete(oneOffExec, oneOffWork, 'TRANSIENT-PART-2');
  await until(() => !agents.profile(oneOff.id) && leadBot.activeTurns.has(chat.id));
  assert.equal(agents.profile(oneOff.id), undefined, 'transient sub-bot is automatically deleted after returning');
  const reportCard = chat.items.findLast(item => item.type === 'agentResult' && item.text.includes('TRANSIENT-PART-2'));
  assert.ok(reportCard, 'parent chat retains the visible report card after transient sub-bot deletion');
  const leadReplyTurn = leadBot.client.calls.filter(call => call.method === 'turn/start').at(-1);
  assert.match(leadReplyTurn.params.input[0].text, /TRANSIENT-PART-2/, 'parent receives the report after auto-deletion');
  complete(leadBot, chat, 'Processed transient part 2.');
  await until(() => !leadBot.busy);

  // Persistent sub-bot completes and STAYS around after returning.
  const keeperWork = agents.conversation(keeperExec);
  complete(keeperExec, keeperWork, 'KEEPER-DONE');
  await until(() => leadBot.activeTurns.has(chat.id));
  complete(leadBot, chat, 'Processed keeper.');
  await until(() => !leadBot.busy);
  assert.ok(agents.profile(keeper.id), 'persistent sub-bot stays after returning');

  // Ownership boundaries for agent_delete:
  // 1) Another bot cannot delete Lead's sub-bot, top-level bots, or Main.
  await start(otherBot, otherChat);
  await assert.rejects(otherBot.bridgeTool(otherChat.id, 'agent_delete', { agentId: keeper.id }), /only delete your own sub-bots/);
  await assert.rejects(otherBot.bridgeTool(otherChat.id, 'agent_delete', { agentId: lead.id }), /only delete your own sub-bots/);
  await assert.rejects(otherBot.bridgeTool(otherChat.id, 'agent_delete', { agentId: other.id }), /Choose another agent/);
  complete(otherBot, otherChat, 'Done.');
  await until(() => !otherBot.busy);

  // 2) Inactive call cannot delete even an own sub-bot.
  await assert.rejects(leadBot.bridgeTool(chat.id, 'agent_delete', { agentId: keeper.id }), /no active turn/);

  // 3) Parent bot CAN delete its own idle sub-bot during an active turn.
  await start(leadBot, chat);
  const deleted = await leadBot.bridgeTool(chat.id, 'agent_delete', { agentId: keeper.id });
  assert.deepEqual(deleted, { agentId: keeper.id, name: 'Keeper', status: 'deleted' });
  assert.equal(agents.profile(keeper.id), undefined, 'parent bot deleted its own idle sub-bot');
  complete(leadBot, chat, 'Cleaned up Keeper.');
  await until(() => !leadBot.busy);
});

test('provider_usage and agent_set_model are restricted to Hub and top-level main bots', async t => {
  const { agents, primary, workspace, add } = await setup(t);
  const providerUsage = require('../src/provider-usage.cjs');
  const origBuilder = providerUsage.buildAgentUsageReport;
  const builderCalls = [];
  t.mock.method(providerUsage, 'buildAgentUsageReport', (agentsArg, controllerArg, usageArg) => {
    builderCalls.push({ agentsArg, controllerArg, usageArg });
    return origBuilder(agentsArg, controllerArg, usageArg);
  });

  const lead = await add('Lead');
  const leadChat = agents.conversation(lead, true);
  // Top-level main bot can call provider_usage (including optional filter).
  const report = await agents.tool(lead, leadChat, 'provider_usage', { filter: 'codex' });
  assert.equal(builderCalls.length, 1);
  assert.equal(builderCalls[0].agentsArg, agents);
  assert.equal(builderCalls[0].controllerArg, lead);
  assert.equal(builderCalls[0].usageArg.filter, 'codex');
  assert.equal(report.currentAgent.agentId, lead.agentId);
  assert.ok(Array.isArray(report.models));

  // Read-only cancelled/revising allowlists permit provider_usage, while agent_set_model is blocked.
  leadChat.delegation = { id: 'job-cancelled', cancelled: true, delivered: false };
  await agents.tool(lead, leadChat, 'provider_usage', {});
  await assert.rejects(Promise.resolve().then(() => agents.tool(lead, leadChat, 'agent_set_model', { mode: 'terra-light' })), /assignment was stopped/);
  leadChat.delegation = null;

  leadChat.agentReplyCancelledActive = true;
  await agents.tool(lead, leadChat, 'provider_usage', {});
  await assert.rejects(Promise.resolve().then(() => agents.tool(lead, leadChat, 'agent_set_model', { mode: 'terra-light' })), /cancelled result/);
  leadChat.agentReplyCancelledActive = false;

  leadChat.delegation = { id: 'job-revise', state: 'revising', delivered: false };
  await agents.tool(lead, leadChat, 'provider_usage', {});
  await assert.rejects(Promise.resolve().then(() => agents.tool(lead, leadChat, 'agent_set_model', { mode: 'terra-light' })), /accepted assignment change/);
  leadChat.delegation = null;

  // Worker sub-bot, advisor sub-bot, reviewer sub-bot, and batch worker are all rejected from both tools.
  const workerProfile = await agents.saveAgent({ name: 'WorkerSub', instructions: 'Work.', workspace, access: 'workspace-write', mode: 'terra-light', createdBy: lead.agentId, role: 'worker' });
  const advisorProfile = await agents.saveAgent({ name: 'AdvisorSub', instructions: 'Advise.', workspace, access: 'read-only', mode: 'terra-light', createdBy: lead.agentId, role: 'advisor' });
  const reviewerProfile = await agents.saveAgent({ name: 'ReviewerSub', instructions: 'Review.', workspace, access: 'read-only', mode: 'terra-light', createdBy: lead.agentId, role: 'reviewer' });
  const batchId = 'batch-test-1';
  agents.workspaces.record = dir => (path.resolve(dir) === path.resolve(workspace) ? { workspace, source: workspace, batchId, index: 1 } : null);
  const batchProfile = await agents.saveAgent({ name: 'BatchWorker', instructions: 'Batch.', workspace, access: 'workspace-write', mode: 'terra-light' }, batchId);

  for (const profile of [workerProfile, advisorProfile, reviewerProfile, batchProfile]) {
    const bot = agents.controller(profile.id);
    await agents.initializeController(bot);
    const botChat = agents.conversation(bot, true);
    assert.equal(agents.isMainBot(bot), false, `${profile.name} is not a main bot`);
    assert.doesNotMatch(agents.instructions(bot, botChat), /provider_usage|agent_set_model/);
    await assert.rejects(Promise.resolve().then(() => agents.tool(bot, botChat, 'provider_usage', {})),
      profile.role === 'reviewer' ? /reviewer uses no agent tools/ : /Only top-level bots and Hub/);
    await assert.rejects(Promise.resolve().then(() => agents.tool(bot, botChat, 'agent_set_model', { mode: 'terra-light' })),
      profile.role === 'reviewer' ? /reviewer uses no agent tools/ : /Only top-level bots and Hub/);
  }

  assert.equal(agents.isMainBot(primary), true);
  assert.equal(agents.isMainBot(lead), true);
  assert.match(agents.instructions(lead, leadChat), /provider_usage[\s\S]*agent_set_model/);
});

test('top-level main bot uses agent_set_model for mid-turn mode queueing, immediate workerModel, and worker pinning', async t => {
  const { agents, primary, workspace, add } = await setup(t);
  primary.models = [
    { model: 'gpt-5.6-terra', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }, { reasoningEffort: 'high' }] },
    { model: 'gpt-5.6-sol', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }] },
  ];
  agents.configure = async controller => { controller.client.models = primary.models; };
  await agents.initializeController(primary);
  const leadBot = await add('Lead');
  const otherBot = await add('Other');
  await agents.saveAgent({ ...agents.profile(leadBot.agentId), inheritMode: true, workerModel: 'chat' });
  const leadChat = agents.conversation(leadBot, true);

  // Persistent worker sub-bot + advisor/reviewer sub-bots under Lead.
  const workerProfile = await agents.tool(leadBot, leadChat, 'agent_create', { name: 'Helper', instructions: 'Build parts.' });
  assert.equal(workerProfile.role, 'worker');
  const workerExec = agents.execution(workerProfile.id);
  await agents.initializeController(workerExec);
  leadBot.smartRouter.choose = async () => ({ ...leadBot.resolveWorker('codex:gpt-5.6-sol:medium'), assessment: { needsChecks: false } });
  workerExec.smartRouter.choose = async () => ({ ...workerExec.resolveWorker('codex:gpt-5.6-sol:low'), assessment: { needsChecks: false } });
  const advisorProfile = await agents.saveAgent({ name: 'Lead Advisor', instructions: 'Advise.', workspace, access: 'read-only', mode: 'terra-light', createdBy: leadBot.agentId, role: 'advisor' });
  const reviewerProfile = await agents.saveAgent({ name: 'Lead Reviewer', instructions: 'Review.', workspace, access: 'read-only', mode: 'terra-light', createdBy: leadBot.agentId, role: 'reviewer' });

  // Mid-turn on Lead: switching own mode queues in pendingEdits with inheritMode: false.
  await start(leadBot, leadChat);
  const solAuto = 'autoeffort:codex:gpt-5.6-sol';
  const terraHigh = 'codex:gpt-5.6-terra:high';
  const queued = await leadBot.bridgeTool(leadChat.id, 'agent_set_model', { mode: solAuto });
  assert.equal(queued.status, 'pending');
  assert.equal(agents.primary.data.pendingEdits[leadBot.agentId].value.mode, solAuto);
  assert.equal(agents.primary.data.pendingEdits[leadBot.agentId].value.inheritMode, false);
  assert.equal(agents.profile(leadBot.agentId).mode, 'auto', 'active turn keeps current mode until idle');
  assert.equal(agents.profile(leadBot.agentId).inheritMode, true);

  // Mid-turn: switching own workerModel applies IMMEDIATELY, resolves autoeffort: to a concrete preset ID for the Edit dialog, and survives pending mode edit!
  const solMedium = 'codex:gpt-5.6-sol:medium';
  const workerUpdated = await leadBot.bridgeTool(leadChat.id, 'agent_set_model', { workerModel: solAuto });
  assert.equal(workerUpdated.status, 'updated');
  assert.equal(workerUpdated.workerModel, solMedium);
  assert.equal(agents.profile(leadBot.agentId).workerModel, solMedium);
  assert.equal(leadBot.data.settings.workerModel, solMedium);
  assert.equal(agents.primary.data.pendingEdits[leadBot.agentId].value.workerModel, solMedium);

  // Delegate in the SAME turn: worker sub-bot picks up the new concrete workerModel immediately!
  const job1 = agents.delegate(leadBot, leadChat, workerProfile.id, 'Task with new workerModel.');
  assert.equal(agents.findJob(job1.jobId).job.mode, solMedium);
  await until(() => workerExec.activeTurns.size > 0);
  complete(workerExec, agents.conversation(workerExec), 'Done 1.');
  await until(() => !workerExec.busy);

  // Finish Lead's turn (and deliver worker reply): pending mode edit applies while retaining workerModel!
  complete(leadBot, leadChat, 'Dispatched.');
  await until(() => leadBot.activeTurns.has(leadChat.id));
  complete(leadBot, leadChat, 'Handled reply.');
  await until(() => !leadBot.busy && !agents.primary.data.pendingEdits?.[leadBot.agentId]);
  assert.equal(agents.profile(leadBot.agentId).mode, solAuto);
  assert.equal(agents.profile(leadBot.agentId).inheritMode, false);
  assert.equal(agents.profile(leadBot.agentId).workerModel, solMedium);

  // Pinning worker sub-bot's mode sets pinnedMode: true so delegate() preserves it instead of overwriting with workerModel.
  const pinned = await agents.tool(leadBot, leadChat, 'agent_set_model', { agentId: workerProfile.id, mode: terraHigh });
  assert.deepEqual([pinned.status, pinned.mode, pinned.pinnedMode], ['updated', terraHigh, true]);
  assert.equal(agents.profile(workerProfile.id).pinnedMode, true);
  const job2 = agents.delegate(leadBot, leadChat, workerProfile.id, 'Task while pinned.');
  assert.equal(agents.findJob(job2.jobId).job.mode, terraHigh);
  await until(() => workerExec.activeTurns.size > 0);
  complete(workerExec, agents.conversation(workerExec), 'Done 2.');
  await until(() => !workerExec.busy);

  // Resetting worker sub-bot with mode: "inherit" unpins it so delegate() follows workerModel again.
  const unpinned = await agents.tool(leadBot, leadChat, 'agent_set_model', { agentId: workerProfile.id, mode: 'inherit' });
  assert.equal(unpinned.pinnedMode, false);
  assert.equal(agents.profile(workerProfile.id).pinnedMode, undefined);
  assert.equal(agents.profile(workerProfile.id).inheritMode, true);
  const job3 = agents.delegate(leadBot, leadChat, workerProfile.id, 'Task after unpin.');
  assert.equal(agents.findJob(job3.jobId).job.mode, solMedium);
  await until(() => workerExec.activeTurns.size > 0);
  complete(workerExec, agents.conversation(workerExec), 'Done 3.');
  await until(() => !workerExec.busy);

  // Authorization boundaries for top-level main bots: cannot change Hub, another top-level bot, or advisor/reviewer.
  await assert.rejects(agents.tool(leadBot, leadChat, 'agent_set_model', { agentId: 'main', mode: solAuto }), /only change your own model/);
  await assert.rejects(agents.tool(leadBot, leadChat, 'agent_set_model', { agentId: otherBot.agentId, mode: solAuto }), /only change your own model/);
  await assert.rejects(agents.tool(leadBot, leadChat, 'agent_set_model', { agentId: workerProfile.id, workerModel: 'off' }), /Role\/model options.*only be changed on your own bot/);
  await assert.rejects(agents.tool(leadBot, leadChat, 'agent_set_model', { agentId: advisorProfile.id, mode: solAuto }), /Advisor and Reviewer sub-bots/);
  await assert.rejects(agents.tool(leadBot, leadChat, 'agent_set_model', { agentId: reviewerProfile.id, mode: solAuto }), /Advisor and Reviewer sub-bots/);
  await assert.rejects(agents.tool(leadBot, leadChat, 'agent_set_model', { dreamModel: 'hub' }), /dreamModel can only be changed on Hub/);

  // Top-level main bots can manage ALL of their own role/model options (advisor, reviewer, secondary, router, effortCap).
  const roleRes = await agents.tool(leadBot, leadChat, 'agent_set_model', {
    advisorModel: 'chat:2',
    reviewerModel: solAuto,
    secondaryModel: 'codex:gpt-5.6-terra:low',
    router: 'secondary',
    effortCap: 'high',
  });
  assert.equal(roleRes.status, 'updated');
  assert.equal(roleRes.advisorModel, 'chat:2');
  assert.equal(roleRes.reviewerModel, 'codex:gpt-5.6-sol:medium');
  assert.equal(roleRes.secondaryModel, 'codex:gpt-5.6-terra:low');
  assert.equal(roleRes.router, 'secondary');
  assert.equal(roleRes.effortCap, 'high');
  assert.equal(agents.botSetting(leadBot.agentId, 'advisorModel'), 'chat:2');
  assert.equal(agents.botSetting(leadBot.agentId, 'reviewerModel'), 'codex:gpt-5.6-sol:medium');
  assert.equal(agents.botSetting(leadBot.agentId, 'secondaryModel'), 'codex:gpt-5.6-terra:low');
  assert.equal(agents.botSetting(leadBot.agentId, 'router'), 'secondary');
  assert.equal(agents.botSetting(leadBot.agentId, 'effortCap'), 'high');
  // Resolving an autoeffort mode for secondaryModel / advisorModel resolves to an available chatScan choice, and 'inherit' clears overrides.
  const scanRes = await agents.tool(leadBot, leadChat, 'agent_set_model', { advisorModel: solAuto, secondaryModel: solAuto, router: 'inherit', effortCap: 'inherit' });
  assert.equal(scanRes.advisorModel, 'codex:gpt-5.6-sol:medium');
  assert.equal(scanRes.secondaryModel, 'codex:gpt-5.6-sol:medium');
  assert.equal(agents.profile(leadBot.agentId).router, undefined);
  assert.equal(agents.profile(leadBot.agentId).effortCap, undefined);
});

test('Hub uses agent_set_model on main and top-level bots with workspace and access checks', async t => {
  const { agents, primary, workspace, directory, add } = await setup(t);
  primary.models = [
    { model: 'gpt-5.6-terra', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }, { reasoningEffort: 'high' }] },
    { model: 'gpt-5.6-sol', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }] },
  ];
  agents.configure = async controller => { controller.client.models = primary.models; };
  await agents.initializeController(primary);
  const source = primary.create(workspace, 'workspace-write');
  const topBot = await add('Top', workspace, 'read-only');
  const strongBot = await add('Strong', workspace, 'danger-full-access');
  const otherDir = path.join(directory, 'other-ws');
  fs.mkdirSync(otherDir);
  const remoteBot = await add('Remote', otherDir, 'read-only');
  const subBot = await agents.saveAgent({ name: 'TopWorker', instructions: 'Work.', workspace, access: 'workspace-write', mode: 'terra-light', createdBy: topBot.agentId, role: 'worker' });

  const solAuto = 'autoeffort:codex:gpt-5.6-sol';
  const own = await agents.tool(primary, source, 'agent_set_model', {
    mode: solAuto,
    workerModel: 'codex:gpt-5.6-terra:low',
    advisorModel: 'chat:max',
    reviewerModel: 'codex:gpt-5.6-terra:high',
    secondaryModel: 'codex:gpt-5.6-terra:low',
    router: 'secondary',
    effortCap: 'high',
    dreamModel: 'codex:gpt-5.6-sol:medium',
  });
  assert.equal(own.agentId, 'main');
  assert.equal(own.mode, solAuto);
  assert.equal(own.workerModel, 'codex:gpt-5.6-terra:low');
  assert.equal(own.advisorModel, 'chat:max');
  assert.equal(own.reviewerModel, 'codex:gpt-5.6-terra:high');
  assert.equal(own.secondaryModel, 'codex:gpt-5.6-terra:low');
  assert.equal(own.router, 'secondary');
  assert.equal(own.effortCap, 'high');
  assert.equal(own.dreamModel, 'codex:gpt-5.6-sol:medium');
  assert.equal(own.status, 'updated');
  assert.equal(primary.data.settings.mode, solAuto);
  assert.equal(primary.data.settings.workerModel, 'codex:gpt-5.6-terra:low');
  assert.equal(primary.data.settings.advisorModel, 'chat:max');
  assert.equal(primary.data.settings.reviewerModel, 'codex:gpt-5.6-terra:high');
  assert.equal(primary.data.settings.secondaryModel, 'codex:gpt-5.6-terra:low');
  assert.equal(primary.data.settings.router, 'secondary');
  assert.equal(primary.data.settings.effortCap, 'high');
  assert.equal(primary.data.settings.dreamModel, 'codex:gpt-5.6-sol:medium');

  await assert.rejects(agents.tool(primary, source, 'agent_set_model', { workerModel: 'inherit' }), /Hub has no Inherit/);
  await assert.rejects(agents.tool(primary, source, 'agent_set_model', { mode: 'inherit' }), /Use "inherit" only on a worker sub-bot/);

  const topUpdated = await agents.tool(primary, source, 'agent_set_model', { agentId: topBot.agentId, mode: solAuto, reviewerModel: 'codex:gpt-5.6-terra:high', effortCap: 'medium' });
  assert.deepEqual(topUpdated, { agentId: topBot.agentId, name: 'Top', mode: solAuto, reviewerModel: 'codex:gpt-5.6-terra:high', effortCap: 'medium', status: 'updated' });
  assert.equal(agents.profile(topBot.agentId).mode, solAuto);
  assert.equal(agents.profile(topBot.agentId).reviewerModel, 'codex:gpt-5.6-terra:high');
  assert.equal(agents.profile(topBot.agentId).effortCap, 'medium');

  await assert.rejects(agents.tool(primary, source, 'agent_set_model', { agentId: strongBot.agentId, mode: 'terra-light' }), /more access than this conversation/);
  await assert.rejects(agents.tool(primary, source, 'agent_set_model', { agentId: remoteBot.agentId, mode: 'terra-light' }), /another workspace requires Full access/);
  await assert.rejects(agents.tool(primary, source, 'agent_set_model', { agentId: subBot.id, mode: 'terra-light' }), /works for the bot that made it/);
});

test('state snapshots omit completed commandExecution output and commandActions while keeping inProgress output and serving full output via stepDetail', async t => {
  const { agents, add } = await setup(t);
  const bot = await add('Command owner');
  const chat = agents.conversation(bot, true);
  const doneOutput = 'FULL_COMPLETED_COMMAND_OUTPUT\n'.repeat(200);
  const failedOutput = 'FAILED_COMMAND_STDERR_OUTPUT';
  const liveOutput = 'LIVE_IN_PROGRESS_OUTPUT\n';
  chat.items.push(
    { id: 'cmd-done', type: 'commandExecution', command: 'npm test', status: 'completed', exitCode: 0, aggregatedOutput: doneOutput, commandActions: [{ type: 'exec', command: 'npm test' }] },
    { id: 'cmd-fail', type: 'commandExecution', command: 'npm run check', status: 'failed', exitCode: 1, aggregatedOutput: failedOutput, commandActions: [{ type: 'exec', command: 'npm run check' }] },
    { id: 'cmd-live', type: 'commandExecution', command: 'node watch.cjs', status: 'inProgress', aggregatedOutput: liveOutput, commandActions: [{ type: 'exec', command: 'node watch.cjs' }] },
    { id: 'cmd-empty', type: 'commandExecution', command: 'true', status: 'completed', exitCode: 0 },
    { id: 'reply-msg', type: 'agentMessage', text: 'Done.' },
  );

  const snapshot = agents.snapshot();
  const text = JSON.stringify(snapshot);
  const view = snapshot.agentStates[bot.agentId].sessions.find(session => session.id === chat.id);
  const byId = id => view.items.find(entry => entry.id === id);

  assert.equal(text.includes('FULL_COMPLETED_COMMAND_OUTPUT'), false, 'completed command output stays off the snapshot');
  assert.equal(text.includes('FAILED_COMMAND_STDERR_OUTPUT'), false, 'failed command output stays off the snapshot');
  assert.equal(text.includes('commandActions'), false, 'unused commandActions stay off the snapshot');
  assert.equal(text.includes('LIVE_IN_PROGRESS_OUTPUT'), true, 'inProgress command output remains live in the snapshot');

  assert.deepEqual(byId('cmd-done'), { id: 'cmd-done', type: 'commandExecution', command: 'npm test', status: 'completed', exitCode: 0 });
  assert.deepEqual(byId('cmd-fail'), { id: 'cmd-fail', type: 'commandExecution', command: 'npm run check', status: 'failed', exitCode: 1 });
  assert.deepEqual(byId('cmd-live'), { id: 'cmd-live', type: 'commandExecution', command: 'node watch.cjs', status: 'inProgress', aggregatedOutput: liveOutput });
  assert.equal('aggregatedOutput' in byId('cmd-done'), false);
  assert.equal('commandActions' in byId('cmd-live'), false);

  // Stored items stay completely intact in memory.
  assert.equal(chat.items.find(entry => entry.id === 'cmd-done').aggregatedOutput, doneOutput);
  assert.deepEqual(chat.items.find(entry => entry.id === 'cmd-done').commandActions, [{ type: 'exec', command: 'npm test' }]);
  assert.deepEqual(chat.items.find(entry => entry.id === 'cmd-live').commandActions, [{ type: 'exec', command: 'node watch.cjs' }]);

  // Opening any command card loads its full output via stepDetail; non-step items remain rejected.
  assert.deepEqual(bot.stepDetail(chat.id, 'cmd-done'), { aggregatedOutput: doneOutput });
  assert.deepEqual(bot.stepDetail(chat.id, 'cmd-fail'), { aggregatedOutput: failedOutput });
  assert.deepEqual(bot.stepDetail(chat.id, 'cmd-live'), { aggregatedOutput: liveOutput });
  assert.deepEqual(bot.stepDetail(chat.id, 'cmd-empty'), { aggregatedOutput: '' });
  assert.throws(() => bot.stepDetail(chat.id, 'reply-msg'), /no longer available/);
});

test('state snapshots omit archived chat items and routes while preserving archived history intact in memory', async t => {
  const { agents, add } = await setup(t);
  const bot = await add('Archive owner');
  const active = agents.conversation(bot, true);
  active.items.push({ id: 'active-msg', type: 'agentMessage', text: 'ACTIVE_VISIBLE_TEXT' });
  const archived = {
    id: 'archived-chat-1', title: 'Old cleared chat', workspace: active.workspace, access: active.access,
    created: Date.now() - 10000, updated: Date.now() - 5000, status: 'idle', archived: true,
    items: [{ id: 'old-msg', type: 'agentMessage', text: 'ARCHIVED_HISTORY_MUST_STAY_ON_DISK' }],
    routes: [{ turnId: 't1', label: 'Old route' }],
    tasks: [{ id: 'task-1', goal: 'Old goal', state: 'checks-passed' }],
  };
  bot.data.sessions.push(archived);

  const snapshot = agents.snapshot();
  const text = JSON.stringify(snapshot);
  const sessions = snapshot.agentStates[bot.agentId].sessions;
  const archivedView = sessions.find(s => s.id === archived.id);
  const activeView = sessions.find(s => s.id === active.id);

  assert.equal(text.includes('ACTIVE_VISIBLE_TEXT'), true, 'active chat items remain in snapshot');
  assert.equal(text.includes('ARCHIVED_HISTORY_MUST_STAY_ON_DISK'), false, 'archived chat items stay out of snapshot');
  assert.equal(activeView.items.length, 1);
  assert.deepEqual(archivedView.items, []);
  assert.deepEqual(archivedView.routes, []);
  assert.equal(archivedView.tasks.length, 1, 'archived session shell metadata remains intact');
  // Stored archived chat is completely untouched (zero trimming).
  assert.equal(archived.items.length, 1);
  assert.equal(archived.items[0].text, 'ARCHIVED_HISTORY_MUST_STAY_ON_DISK');
  assert.equal(archived.routes.length, 1);
});
