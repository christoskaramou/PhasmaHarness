'use strict';

const { test: nodeTest } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { Controller } = require('../src/controller.cjs');
const { Agents } = require('../src/agents.cjs');
const { isStatusRequest } = require('../src/controller/direct-answer.cjs');

const test = (name, run) => nodeTest(name, { timeout: 15000 }, run);

class FakeCodex extends EventEmitter {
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
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-worker-status-'));
  const workspace = path.join(directory, 'project');
  fs.mkdirSync(workspace);
  const factory = (file, cwd, options) => {
    const c = new Controller(file, cwd, new FakeCodex(), { cancel() {}, close() {}, async choose() { throw new Error('Unexpected routing'); } }, options);
    c.isCoordinator = () => false;
    c.claude.refresh = async () => c.claude.status;
    c.cursor.refresh = async () => c.cursor.status;
    return c;
  };
  const primary = factory(path.join(directory, 'sessions.json'), workspace);
  await primary.initialize();
  primary.data.settings.mode = 'terra-light';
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
  const addBot = async (name, access = 'danger-full-access') => {
    const profile = await agents.saveAgent({ name, workspace, access, mode: 'terra-light', instructions: `Role: ${name}` });
    await agents.initializeController(agents.controller(profile.id));
    return agents.controller(profile.id);
  };
  return { agents, primary, workspace, directory, factory, addBot };
}

async function until(check) {
  for (let i = 0; i < 100; i++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.ok(check(), 'Condition did not become true within one second');
}

function complete(c, s, text = 'Done.') {
  c.notification({ method: 'item/completed', params: { threadId: s.threadId, turnId: s.turnId, item: { id: randomUUID(), type: 'agentMessage', phase: 'final_answer', text } } });
  c.notification({ method: 'turn/completed', params: { threadId: s.threadId, turn: { id: s.turnId, status: 'completed' } } });
}

test('isStatusRequest detects status questions without over-triggering on ordinary prompts', () => {
  for (const q of ['status', 'status?', 'what is running?', 'any workers still going?', 'is the visual rerun done?', 'check progress on sub-bots']) {
    assert.equal(isStatusRequest(q), true, `expected status request: ${q}`);
  }
  for (const q of ['fix the status bar color', 'why codex dont have access to it', 'stop', '2 + 2?']) {
    assert.equal(isStatusRequest(q), false, `expected non-status prompt: ${q}`);
  }
});

test('idle parent with active transient worker never reports idle, excludes unrelated bots, and bypasses stale Secondary quick answers', async t => {
  const { agents, addBot } = await setup(t);
  const lead = await addBot('PhasmaEngine');
  const other = await addBot('UnrelatedBot');
  const leadChat = lead.create();
  const otherChat = other.create();

  // Start Lead turn so it can create and delegate a transient worker.
  await lead.send({ id: leadChat.id, text: 'Start the visual rerun', mode: 'terra-light', task: 'off' });
  const created = await agents.tool(lead, leadChat, 'agent_create', {
    name: 'PE-Visual-Rerun',
    instructions: 'Run all 51 visual scenes.',
    transient: true,
  });
  const receipt = await agents.tool(lead, leadChat, 'agent_delegate', {
    agentId: created.id,
    task: 'Visual rerun for all 51 scenes on Vulkan and DX12',
  });
  const worker = agents.execution(created.id);
  await until(() => worker.activeTurns.has(receipt.sessionId));
  const workerSession = worker.session(receipt.sessionId);
  // Record live progress on the running worker.
  workerSession.items.push({
    id: 'step-1', type: 'mcpToolCall', tool: 'launch_desktop_app', status: 'inProgress',
  });

  // Also start an unrelated worker under OtherBot to verify isolation.
  await other.send({ id: otherChat.id, text: 'Other work', mode: 'terra-light', task: 'off' });
  const unrelated = await agents.tool(other, otherChat, 'agent_create', {
    name: 'Unrelated-Worker',
    instructions: 'Unrelated job.',
    transient: true,
  });
  const unrelatedReceipt = await agents.tool(other, otherChat, 'agent_delegate', {
    agentId: unrelated.id,
    task: 'Unrelated background task',
  });
  await until(() => agents.execution(unrelated.id).activeTurns.has(unrelatedReceipt.sessionId));

  // Parent finishes its own turn (parent is now idle while PE-Visual-Rerun is still running).
  complete(lead, leadChat, 'Visual rerun delegated.');
  assert.equal(lead.busy, null);

  // 1) agents_list exposes worker name, transient, model, state, task and live progress on ownedJobs.
  const roster = agents.tool(lead, leadChat, 'agents_list', {});
  const leadEntry = roster.find(entry => entry.id === lead.agentId);
  assert.equal(leadEntry.ownedJobs.length, 1);
  assert.equal(leadEntry.ownedJobs[0].workerName, 'PE-Visual-Rerun');
  assert.equal(leadEntry.ownedJobs[0].transient, true);
  assert.equal(leadEntry.ownedJobs[0].state, 'running');
  assert.match(leadEntry.ownedJobs[0].model, /Terra|gpt-5\.6-terra/i);
  assert.match(leadEntry.ownedJobs[0].task, /Visual rerun for all 51 scenes/);
  assert.match(leadEntry.ownedJobs[0].progress, /launch_desktop_app/);
  const workerEntry = roster.find(entry => entry.id === created.id);
  assert.equal(workerEntry.status, 'running');
  assert.equal(workerEntry.transient, true);
  assert.match(workerEntry.progress, /launch_desktop_app/);

  // 2) Secondary model receives live ownedWork and CANNOT short-circuit "status" with a stale idle quick answer.
  const secondaryPrompts = [];
  lead.secondaryPick = () => ({ id: 'terra-light', provider: 'codex', model: 'gpt-5.6-terra', effort: 'low', label: 'Terra light' });
  lead.smartRouter.complete = async req => {
    secondaryPrompts.push(JSON.parse(req.prompt));
    return {
      decision: {
        kind: 'answer',
        text: 'No task is running or queued.',
        stop: false, effort: 'none', when: 'now', deliver: 'now', drop: [],
      },
    };
  };

  await lead.send({ id: leadChat.id, text: 'status', mode: 'terra-light', task: 'off' });
  assert.equal(secondaryPrompts.length, 1);
  assert.equal(secondaryPrompts[0].taskInProgress, true);
  assert.equal(secondaryPrompts[0].ownedWork.available, true);
  assert.equal(secondaryPrompts[0].ownedWork.activeCount, 1);
  assert.equal(secondaryPrompts[0].ownedWork.ownedJobs[0].workerName, 'PE-Visual-Rerun');

  // The Secondary model's wrong "No task is running or queued." quick answer must NOT be posted.
  assert.equal(leadChat.items.some(item => item.text === 'No task is running or queued.'), false);
  // Instead, the main model turn started with the live status context note (and without unrelated bots).
  const turnCall = lead.client.calls.findLast(call => call.method === 'turn/start');
  const promptText = turnCall.params.input[0].text;
  assert.match(promptText, /\[Harness live status \(confirmed/);
  assert.match(promptText, /PE-Visual-Rerun/);
  assert.match(promptText, /transient/);
  assert.match(promptText, /running/);
  assert.match(promptText, /Visual rerun for all 51 scenes/);
  assert.match(promptText, /launch_desktop_app/);
  assert.doesNotMatch(promptText, /Unrelated-Worker/);
  assert.doesNotMatch(promptText, /UnrelatedBot/);

  complete(lead, leadChat, 'PE-Visual-Rerun is still running.');

  // 3) Even on a non-status phrasing, a Secondary quick answer claiming nothing is running is blocked while an owned job is active.
  await lead.send({ id: leadChat.id, text: 'anything left?', mode: 'terra-light', task: 'off' });
  assert.equal(leadChat.items.some(item => item.text === 'No task is running or queued.'), false);
  complete(lead, leadChat, 'PE-Visual-Rerun is still active.');

  // Clean up both workers cleanly.
  complete(worker, workerSession, 'All 51 scenes passed.');
  complete(agents.execution(unrelated.id), agents.execution(unrelated.id).session(unrelatedReceipt.sessionId), 'Done.');
  await until(() => !agents.controllers.has(created.id));
});

test('status distinguishes running, queued, paused, blocked, failed, and completed transient workers', async t => {
  const { agents, addBot } = await setup(t);
  const lead = await addBot('Supervisor');
  const leadChat = lead.create();

  await lead.send({ id: leadChat.id, text: 'Run work', mode: 'terra-light', task: 'off' });
  const w1 = await agents.tool(lead, leadChat, 'agent_create', { name: 'Worker-One', instructions: 'Do task 1', transient: true });
  const r1 = await agents.tool(lead, leadChat, 'agent_delegate', { agentId: w1.id, task: 'First active task' });
  const exec1 = agents.execution(w1.id);
  await until(() => exec1.activeTurns.has(r1.sessionId));
  // Queue a second assignment behind the running job on the same worker.
  const r1b = await agents.tool(lead, leadChat, 'agent_delegate', { agentId: w1.id, task: 'Second queued task' });

  const w2 = await agents.tool(lead, leadChat, 'agent_create', { name: 'Worker-Paused', instructions: 'Paused job', transient: false });
  const r2 = await agents.tool(lead, leadChat, 'agent_delegate', { agentId: w2.id, task: 'Quota paused task' });
  const exec2 = agents.execution(w2.id);
  await until(() => exec2.activeTurns.has(r2.sessionId));
  const s2 = exec2.session(r2.sessionId);
  s2.delegation.quotaPause = { reason: 'Background work paused: quota window exhausted' };

  // Start a fresh user turn on Lead (each user turn is capped at 3 delegations).
  complete(lead, leadChat, 'First batch started.');
  await lead.send({ id: leadChat.id, text: 'Start second batch', mode: 'terra-light', task: 'off' });

  const w3 = await agents.tool(lead, leadChat, 'agent_create', { name: 'Worker-Blocked', instructions: 'Blocked job', transient: false });
  const r3 = await agents.tool(lead, leadChat, 'agent_delegate', { agentId: w3.id, task: 'Approval blocked task' });
  const exec3 = agents.execution(w3.id);
  await until(() => exec3.session(r3.sessionId)?.delegation);
  exec3.requests.set('req-1', { id: 'req-1', method: 'command/requestApproval', params: { reason: 'Allow running editor' } });

  const w4 = await agents.tool(lead, leadChat, 'agent_create', { name: 'Worker-Failed', instructions: 'Failing job', transient: false });
  const r4 = await agents.tool(lead, leadChat, 'agent_delegate', { agentId: w4.id, task: 'Failing build task' });
  const exec4 = agents.execution(w4.id);
  await until(() => exec4.session(r4.sessionId)?.delegation);
  const s4 = exec4.session(r4.sessionId);
  s4.delegation.state = 'failed';
  s4.delegation.error = 'Build exited with code 1';

  const summary = agents.statusSummary(lead, leadChat);
  assert.equal(summary.available, true);
  assert.equal(summary.activeOwnedCount, 4, 'running + queued + paused + blocked count as active owned jobs');
  const states = new Map(summary.ownedJobs.map(job => [job.task, job.state]));
  assert.equal(states.get('First active task'), 'running');
  assert.equal(states.get('Second queued task'), 'queued');
  assert.equal(states.get('Quota paused task'), 'paused');
  assert.equal(states.get('Approval blocked task'), 'blocked');
  assert.equal(states.get('Failing build task'), 'failed');
  assert.match(summary.ownedJobs.find(job => job.task === 'Approval blocked task').progress, /Waiting for approval/);
  assert.match(summary.ownedJobs.find(job => job.task === 'Quota paused task').progress, /quota window exhausted/);

  // Complete all active/queued workers so transient Worker-One auto-deletes, then verify completed result remains visible.
  exec3.requests.clear();
  delete s2.delegation.quotaPause;
  s4.delegation.delivered = true;
  complete(lead, leadChat, 'Waiting for workers.');
  const s1 = exec1.session(r1.sessionId);
  complete(exec2, s2, 'Done.');
  await until(() => exec3.activeTurns.has(r3.sessionId));
  complete(exec3, exec3.session(r3.sessionId), 'Done.');
  complete(exec1, s1, 'First active task succeeded.');
  const s1b = exec1.session(r1b.sessionId);
  await until(() => /Second queued task/.test(s1b.delegation?.task || '') && exec1.activeTurns.has(r1b.sessionId));
  complete(exec1, s1b, 'Second queued task succeeded.');
  await until(() => !agents.controllers.has(w1.id));

  const after = agents.statusSummary(lead, leadChat);
  assert.equal(after.activeOwnedCount, 0);
  const completedTransient = after.recentResults.find(item => item.workerName === 'Worker-One');
  assert.ok(completedTransient, 'auto-deleted transient worker remains visible in recentResults');
  assert.equal(completedTransient.state, 'completed');
  assert.equal(completedTransient.transient, true);
  assert.ok(completedTransient.model);
  const formatted = agents.formatStatusContext(after, { full: true });
  assert.match(formatted, /Owned jobs: none \(confirmed/);
  assert.match(formatted, /Recent result: Worker-One \(transient/);
  assert.match(formatted, /: completed —/);

  // Non-status prompt when idle adds zero token overhead.
  assert.equal(lead.statusContextNote(leadChat, 'refactor helper function'), '');
});

test('provider switching from Codex to Claude CLI keeps live worker status and shared status instructions', async t => {
  const { agents, addBot } = await setup(t);
  const lead = await addBot('SwitchBot');
  const leadChat = lead.create();

  // Enable a mock Claude CLI model on the bot.
  const claudeModel = {
    id: 'claude-cli:claude-sonnet-5-5:medium',
    provider: 'claude-cli',
    model: 'claude-sonnet-5-5',
    effort: 'medium',
    label: 'claude-sonnet-5-5 · medium',
    enabled: true,
    worker: true,
    router: false,
  };
  lead.data.settings.claudeEnabled = true;
  lead.claude.status = { available: true, loggedIn: true };
  lead.claude.authVerified = true;
  lead.data.settings.providerModels = [claudeModel];
  const claudeCalls = [];
  lead.claude.run = async opts => {
    claudeCalls.push(opts);
    return { status: 'completed', text: 'PE-Visual-Rerun is running.', sessionId: 'claude-sess-1', usage: {} };
  };

  // Start on Codex and spawn a running transient worker.
  await lead.send({ id: leadChat.id, text: 'Delegate visual rerun', mode: 'terra-light', task: 'off' });
  const created = await agents.tool(lead, leadChat, 'agent_create', {
    name: 'PE-Visual-Rerun',
    instructions: 'Run visual scenes.',
    transient: true,
  });
  const receipt = await agents.tool(lead, leadChat, 'agent_delegate', {
    agentId: created.id,
    task: 'Visual rerun after provider switch',
  });
  const worker = agents.execution(created.id);
  await until(() => worker.activeTurns.has(receipt.sessionId));
  complete(lead, leadChat, 'Delegated on Codex.');

  // Verify Codex developerInstructions included the shared status rule.
  const codexStart = lead.client.calls.find(call => call.method === 'thread/start');
  assert.match(codexStart.params.developerInstructions, /For any status request, check live Harness state/);

  // Now switch the parent bot to Claude CLI and ask "status".
  await lead.send({ id: leadChat.id, text: 'status', mode: claudeModel.id, task: 'off' });
  assert.equal(claudeCalls.length, 1);
  assert.match(claudeCalls[0].instructions, /For any status request, check live Harness state/);
  assert.match(claudeCalls[0].prompt, /\[Harness live status \(confirmed/);
  assert.match(claudeCalls[0].prompt, /PE-Visual-Rerun/);
  assert.match(claudeCalls[0].prompt, /running/);
  assert.match(claudeCalls[0].prompt, /Visual rerun after provider switch/);

  complete(worker, worker.session(receipt.sessionId), 'Finished.');
  await until(() => !agents.controllers.has(created.id));
});

test('unavailable status is explicitly distinguished from confirmed idle in both Secondary and main paths', async t => {
  const { agents, addBot, factory, directory, workspace } = await setup(t);

  // Case 1: Controller without agent registry.
  const standalone = factory(path.join(directory, 'standalone.json'), workspace);
  await standalone.initialize();
  standalone.data.settings.mode = 'terra-light';
  t.after(() => standalone.close());
  const standaloneChat = standalone.create();

  const summary = standalone.liveStatusSummary(standaloneChat);
  assert.equal(summary.available, false);
  const note = standalone.statusContextNote(standaloneChat, 'status');
  assert.match(note, /unavailable/i);
  assert.match(note, /Do not report confirmed idle/i);
  assert.equal(standalone.statusContextNote(standaloneChat, 'hello'), '');

  // Case 2: Agents registry present, but statusSummary throws an error.
  const lead = await addBot('BrokenStatusBot');
  const leadChat = lead.create();
  const originalStatusSummary = agents.statusSummary;
  agents.statusSummary = () => { throw new Error('store read failed'); };
  t.after(() => { agents.statusSummary = originalStatusSummary; });

  const secondaryPrompts = [];
  lead.secondaryPick = () => ({ id: 'terra-light', provider: 'codex', model: 'gpt-5.6-terra', effort: 'low', label: 'Terra light' });
  lead.smartRouter.complete = async req => {
    secondaryPrompts.push(JSON.parse(req.prompt));
    return { decision: { kind: 'answer', text: 'Idle.', stop: false, effort: 'none', when: 'now', deliver: 'now', drop: [] } };
  };

  await lead.send({ id: leadChat.id, text: 'status', mode: 'terra-light', task: 'off' });
  assert.equal(secondaryPrompts.length, 1);
  assert.deepEqual(secondaryPrompts[0].ownedWork, { available: false, reason: 'store read failed' });
  assert.equal(leadChat.items.some(item => item.text === 'Idle.'), false, 'Secondary quick answer must not claim idle when status is unavailable');
  const turnCall = lead.client.calls.findLast(call => call.method === 'turn/start');
  assert.match(turnCall.params.input[0].text, /Harness live status: unavailable \(store read failed\)/);
  assert.match(turnCall.params.input[0].text, /Do not report confirmed idle/);
  complete(lead, leadChat, 'Live worker status is currently unavailable.');
});
