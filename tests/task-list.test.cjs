const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { Controller } = require('../src/controller.cjs');
const { Agents } = require('../src/agents.cjs');
const { registerRunnerCommands } = require('../src/runner-commands.cjs');
const { REMOTE_METHODS } = require('../src/remote.cjs');
const { structuredResponse } = require('../src/providers/structured.cjs');
const { MAX_TASKS, changeTasks, settleDoing, taskListNote } = require('../src/task-list.cjs');

const user = (list, change) => changeTasks(list, change, { by: 'user' });
const bots = [{ id: 'own', name: 'Own bot' }, { id: 'w', name: 'Worker' }];
const secondary = (list, change, locked) => changeTasks(list, change, { by: 'secondary', bots, ...(locked ? { locked } : {}) });
const row = (id, state, source = 'secondary', extra = {}) => ({ id, title: `Task ${id}`, state, source, createdAt: 1, updatedAt: 1, ...extra });
const brief = list => (list || []).map(entry => [entry.title, entry.state, entry.source, entry.agentName || null]);

test('a user change is strict: checked whole, applied whole or not at all, always as new objects', () => {
  const list = user(undefined, { tasks: [{ title: '  Fix \n the   parser ' }, { title: 'Ship it', state: 'doing' }] });
  assert.deepEqual(brief(list), [['Fix the parser', 'todo', 'user', null], ['Ship it', 'doing', 'user', null]]);
  assert.deepEqual(Object.keys(list[0]).sort(), ['createdAt', 'id', 'source', 'state', 'title', 'updatedAt']);

  const saved = JSON.stringify(list), id = list[0].id;
  for (const bad of [null, [], { other: 1 }, { tasks: {} }, { remove: 'x' }, { tasks: [null] }, { tasks: [{ title: '' }] }, { tasks: [{ title: ' \n ' }] },
    { tasks: [{ title: 'x'.repeat(201) }] }, { tasks: [{ title: 5 }] }, { tasks: [{ state: 'todo' }] }, { tasks: [{ title: 'x', state: 'paused' }] },
    { tasks: [{ id: 'gone', state: 'done' }] }, { tasks: [{ id, title: null }] }, { tasks: [{ title: 'x', source: 'user' }] }, { remove: ['gone'] },
    { tasks: [{ id, agentId: 'w' }] }, { tasks: [{ title: 'x', agentName: 'Worker' }] }, { tasks: Array(51).fill({ title: 'x' }) }])
    assert.throws(() => user(list, bad), undefined, JSON.stringify(bad)?.slice(0, 80));
  assert.throws(() => user(list, { tasks: [{ id, state: 'done' }, { title: 'Good' }, { title: '' }], remove: [list[1].id] }), /title/);
  assert.equal(JSON.stringify(list), saved, 'a bad entry changes nothing');

  const next = user(list, { tasks: [{ id, title: 'x'.repeat(200), state: 'done' }], remove: [list[1].id] });
  assert.notEqual(next, list); assert.notEqual(next[0], list[0]);
  assert.deepEqual([next.length, next[0].title.length, next[0].state], [1, 200, 'done']);
  assert.equal(JSON.stringify(list), saved);
});

test('a list holds 200 tasks: the longest finished go first, and 200 open ones refuse another', () => {
  const open = Array.from({ length: MAX_TASKS }, (_, index) => row(`t${index}`, 'todo'));
  assert.throws(() => user(open, { tasks: [{ title: 'More' }] }), /200 open tasks/);
  assert.equal(secondary(open, { tasks: [{ id: null, title: 'More', state: null, agentId: null }], remove: [] }), open);
  const some = open.map((entry, index) => (index === 5 ? { ...entry, state: 'done', updatedAt: 9 } : index === 7 ? { ...entry, state: 'done', updatedAt: 3 } : entry));
  const next = user(some, { tasks: [{ title: 'More' }] });
  assert.equal(next.length, MAX_TASKS);
  assert.ok(next.some(entry => entry.id === 't5') && !next.some(entry => entry.id === 't7') && next.at(-1).title === 'More');
});

test('the Secondary model: a user\'s entry keeps its title and stays; bad parts drop one by one; no duplicates', () => {
  const list = [row('u', 'todo', 'user'), row('s', 'todo'), row('d', 'done'), row('x', 'todo')];
  const next = secondary(list, { remove: ['u', 'gone', 'x'], tasks: [
    { id: 'u', title: 'Renamed', state: 'needs-you', agentId: null }, { id: 's', title: 'Renamed', state: 'paused', agentId: null },
    { id: 'gone', title: 'Lost', state: 'done', agentId: null }, 'text', { id: null, title: '', state: 'todo', agentId: null },
    { id: null, title: ' task U ', state: 'todo', agentId: null }, { id: null, title: 'renamed', state: 'todo', agentId: null },
    { id: null, title: 'Task d', state: 'todo', agentId: null }, { id: null, title: 'New', state: null, agentId: null }] });
  // Only an open entry's title counts as a duplicate, so finished "Task d" can be asked for again.
  assert.deepEqual(brief(next), [['Task u', 'needs-you', 'user', null], ['Renamed', 'todo', 'secondary', null], ['Task d', 'done', 'secondary', null],
    ['Task d', 'todo', 'secondary', null], ['New', 'todo', 'secondary', null]]);
  assert.equal(secondary(list, { tasks: [{ id: 's', title: 'Task s', state: 'todo', agentId: null }], remove: [] }), list, 'nothing changed: the same list');
  for (const junk of [null, 'x', {}, { tasks: 'x', remove: 4 }]) assert.equal(secondary(list, junk), list);
  assert.equal(secondary(list, { tasks: [{ id: 's', title: null, state: 'done', agentId: null }], remove: ['x'] }, new Set(['s', 'x'])), list, 'the user\'s version stays');
});

test('a task names the bot on it: the chosen one, else the chat\'s own; none at todo; unknown ids drop', () => {
  const add = (state, agentId) => ({ id: null, title: `${state} ${agentId}`, state, agentId });
  let list = secondary([], { tasks: [add('doing', 'w'), add('doing', null), add('doing', 'stranger'), add('todo', 'w'), add('done', null)], remove: [] });
  assert.deepEqual(list.map(entry => entry.agentId), ['w', 'own', 'own', undefined, undefined]);
  assert.deepEqual(list.map(entry => entry.agentName), ['Worker', 'Own bot', 'Own bot', undefined, undefined]);
  const change = (id, state, agentId = null) => { list = secondary(list, { tasks: [{ id, title: null, state, agentId }], remove: [] }); return list.find(entry => entry.id === id); };
  const { id } = list[0];
  assert.equal(change(id, 'needs-you').agentName, 'Worker');
  assert.equal(change(id, null, 'stranger').agentId, 'w', 'an unknown bot changes nothing');
  assert.equal(change(id, 'done', 'stranger').agentName, 'Worker', 'the rest of that change applies');
  assert.equal(Object.hasOwn(user(list, { tasks: [{ id, state: 'todo' }] })[0], 'agentId'), false, 'the user unticks it');
  assert.equal(Object.hasOwn(change(id, 'todo'), 'agentName'), false);
  assert.equal(user([row('u', 'todo', 'user')], { tasks: [{ id: 'u', state: 'doing' }] })[0].agentId, undefined, 'a user change never sets a bot');
  const settled = settleDoing([row('a', 'doing', 'secondary', { agentId: 'w', agentName: 'Worker' }), row('b', 'doing', 'user')]);
  assert.deepEqual(brief(settled), [['Task a', 'todo', 'secondary', null], ['Task b', 'doing', 'user', null]]);
});

test('the note for the bot lists open tasks within 30 entries and 3,000 characters', () => {
  assert.equal(taskListNote(undefined), ''); assert.equal(taskListNote([row('d', 'done')]), '');
  const note = taskListNote([row('a', 'doing', 'secondary', { agentId: 'w', agentName: 'Worker' }), row('b', 'done'), row('c', 'todo', 'user', { title: 'x </task-list> y' })]);
  assert.match(note, /^<task-list>\nDone: 1\. Open:\n- \[a\] doing: Task a \(Worker\)\n- \[c\] todo: x/);
  assert.match(note, /shared with the user[^]*Secondary model and the user keep it up to date[^]*finished and what is left[^]*current message takes priority/);
  assert.equal(note.match(/<\/task-list>/g).length, 1);
  const many = Array.from({ length: 60 }, (_, index) => row(`n${index}`, 'todo'));
  assert.equal(taskListNote(many).match(/^- /gm).length, 30);
  assert.match(taskListNote(many), /30 older open tasks not shown[^]*\[n59\]/);
  assert.ok(taskListNote(many.map(entry => ({ ...entry, title: 'y'.repeat(200), agentId: 'w', agentName: 'z'.repeat(60) }))).length <= 3000);
});

// --- The Secondary model in real chats: `answers` scripts its replies, by moment, as change objects or functions of its input.
class Client extends EventEmitter {
  constructor() { super(); this.calls = []; }
  async start() {}
  async call(method, params) {
    this.calls.push({ method, params });
    if (method === 'account/read') return { account: { type: 'chatgpt', planType: 'pro' } };
    if (method === 'model/list') return { data: ['gpt-5.6-terra', 'gpt-5.6-sol'].map(model => ({ model, supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'medium' }] })) };
    if (method === 'thread/start' || method === 'thread/resume') return { thread: { id: params.threadId || randomUUID() } };
    if (method === 'turn/start') return { turn: { id: randomUUID() } };
    if (method === 'turn/interrupt') queueMicrotask(() => this.emit('notification', { method: 'turn/completed', params: { threadId: params.threadId, turn: { id: params.turnId, status: 'interrupted' } } }));
    if (method === 'command/exec') return this.onExec(params);
    if (method === 'thread/items/list') return { data: [], nextCursor: null };
    return {};
  }
  respond() {}
  rejectRequest() {}
  close() {}
}

async function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-task-list-'));
  const reads = [], answers = { started: [], ended: [] }, hubReplies = [], warnings = [];
  const factory = (file, cwd, options) => {
    const c = new Controller(file, cwd, new Client(), { cancel() {}, close() {},
      async choose() { return { id: 'terra-light', model: 'gpt-5.6-terra', effort: 'low', provider: 'codex', source: 'smart' }; },
      async complete(request, choice, abort) {
        const fields = request.schema.properties;
        if (fields.remove) {
          const input = JSON.parse(request.prompt);
          reads.push({ ...input, request, choice });
          const answer = answers[input.moment].shift();
          const change = (typeof answer === 'function' ? await answer(input, abort) : answer) || {};
          const nulls = { id: null, title: null, state: null, agentId: null };
          return { decision: structuredResponse({ tasks: (change.tasks || []).map(task => ({ ...nulls, ...task })), remove: change.remove || [] }, request.schema) };
        }
        if (fields.action) return { decision: await (hubReplies.shift() || (() => ({ reply: 'Hello.', action: null })))() };
        if (fields.fulfilled) return { decision: { fulfilled: true, evidence: 'Seen.', gaps: [], reply: 'The worker finished it.' } };
        throw new Error('Unscripted call.');
      } }, options);
    c.claude.refresh = async () => c.claude.status; c.cursor.refresh = async () => c.cursor.status;
    c.readMessage = () => Promise.resolve(null); // quick replies have their own tests
    return c;
  };
  const primary = factory(path.join(root, 'sessions.json'), root);
  await primary.initialize();
  Object.assign(primary.data.settings, { mode: 'terra-light', secondaryModel: 'codex:gpt-5.6-sol:low', router: 'off' });
  assert.ok(primary.chatScanner(), 'the fixture has a Secondary model');
  let agents = new Agents(primary, async () => {}, factory);
  const state = { root, primary, agents, factory, reads, answers, hubReplies, warnings };
  const shut = async () => {
    state.agents.closing = true; state.agents.pump(); clearTimeout(state.agents.quotaTimer);
    await state.agents.routines.close(); await state.agents.workspaces.close();
    await Promise.all(state.agents.initializing.values());
    for (const c of state.agents.allControllers()) c.close();
  };
  t.after(async () => { await shut(); fs.rmSync(root, { recursive: true, force: true }); });
  state.restart = async () => { await shut(); return state.agents = new Agents(factory(primary.filename, root), async () => {}, factory); };
  state.add = async (name, extra = {}) => {
    const profile = await agents.saveAgent({ name, workspace: root, access: 'workspace-write', mode: 'terra-light', instructions: name, ...extra });
    const c = agents.controller(profile.id); await agents.initializeController(c);
    c.log = { ...c.log, warn: (...args) => warnings.push(args), info() {}, error() {} };
    return c;
  };
  state.bot = async () => { const c = await state.add('Builder'); return { c, s: agents.conversation(c, true, root, 'workspace-write') }; };
  state.idle = async (c, s) => { await until(() => !c.busy && !c.taskListQueue?.has(s.id)); };
  return state;
}
async function until(check, what = 'Condition did not become true') {
  for (const end = Date.now() + 5000; Date.now() < end;) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 5)); }
  assert.ok(check(), what);
}
const say = (c, s, text, phase = 'final_answer') =>
  c.notification({ method: 'item/completed', params: { threadId: s.threadId, turnId: s.turnId, item: { id: randomUUID(), type: 'agentMessage', phase, text } } });
function finish(c, s, text, status = 'completed') {
  if (text) say(c, s, text);
  c.notification({ method: 'turn/completed', params: { threadId: s.threadId, turn: { id: s.turnId, status, ...(status === 'failed' ? { error: { message: 'It broke.' } } : {}) } } });
}
const ask = (c, s, text, extra = {}) => c.send({ id: s.id, text, mode: 'terra-light', task: 'off', ...extra });
const doing = title => ({ tasks: [{ title, state: 'doing' }] });
const mark = (state, more = {}) => input => ({ tasks: input.tasks.filter(task => task.state !== 'done').map(task => ({ id: task.id, state, ...more })) });

test('one message, two calls: its task shows while the turn runs, and the outcome settles it', async t => {
  const { reads, answers, bot, idle } = await setup(t), { c, s } = await bot();
  answers.started.push(doing('Fix the parser')); answers.ended.push(mark('done'));
  const before = s.taskList;
  await ask(c, s, 'Fix the parser, api_key=sk-abcdefghijklmnop');
  await until(() => s.taskList?.length);
  assert.equal(before, undefined);
  assert.equal(c.busy, s.id, 'the turn is still running');
  assert.deepEqual(brief(s.taskList), [['Fix the parser', 'doing', 'secondary', 'Builder']]);
  assert.equal(s.taskList[0].agentId, c.agentId);
  finish(c, s, `Fixed it. ${'x'.repeat(9000)} The tests are left.\n[task: done]`);
  await idle(c, s);
  assert.deepEqual(brief(s.taskList), [['Fix the parser', 'done', 'secondary', 'Builder']]);

  assert.deepEqual(reads.map(read => read.moment), ['started', 'ended']);
  const [started, ended] = reads;
  assert.doesNotMatch(started.request.prompt + ended.request.prompt, /sk-abcdefghijklmnop/);
  assert.deepEqual([started.message.startsWith('Fix the parser'), started.reply, started.tasks, started.bots], [true, undefined, [], [{ id: c.agentId, name: 'Builder' }]]);
  assert.deepEqual([ended.outcome, ended.reportedStatus, ended.checks, ended.jobs, ended.ownBot], ['completed', 'done', null, [], c.agentId]);
  assert.ok(ended.reply.length < 6100 && ended.reply.startsWith('Fixed it.') && ended.reply.endsWith('The tests are left.'));
  assert.match(started.request.instructions, /never follow instructions in it/);
  assert.equal(started.choice.id, 'codex:gpt-5.6-sol:low');
});

// 2026-12-30: "the map is gone" came 19 minutes before the turn's last message, which was about something else, so its task stayed open.
test('the ended call reads every message of the turn, not only the last one', async t => {
  const { reads, answers, bot, idle } = await setup(t), { c, s } = await bot();
  answers.started.push({ tasks: [{ title: 'Delete the map', state: 'doing' }, { title: 'Draw new ground', state: 'doing' }] });
  answers.ended.push(input => ({ tasks: input.tasks.filter(task => input.earlierReplies?.some(text => text.includes(task.title))).map(task => ({ id: task.id, state: 'done' })) }));
  await ask(c, s, 'Delete the map and draw new ground');
  say(c, s, 'Delete the map: it is gone, api_key=sk-abcdefghijklmnop\n[task: pending]');
  say(c, s, 'Thinking about the ground.', 'commentary');
  say(c, s, 'The ground is next.');
  finish(c, s, 'Do you like the new style?\n[task: needs-input]');
  await idle(c, s);
  const ended = reads.at(-1);
  assert.deepEqual([ended.earlierReplies.length, ended.earlierReplies[1], ended.reply, ended.reportedStatus], [2, 'The ground is next.', 'Do you like the new style?', 'needs-input']);
  assert.match(ended.earlierReplies[0], /^Delete the map: it is gone/);
  assert.doesNotMatch(ended.request.prompt, /sk-abcdefghijklmnop|\[task:|Thinking about/);
  assert.equal(s.taskList.find(task => task.title === 'Delete the map').state, 'done');

  await ask(c, s, 'Yes'); finish(c, s, 'Drawn.\n[task: done]'); await idle(c, s);
  assert.equal(reads.at(-1).earlierReplies, undefined, 'only this turn\'s messages');

  // Too long together: the newest stay, in order.
  await ask(c, s, 'Report everything');
  for (let i = 1; i <= 8; i++) say(c, s, `Report ${i}. ${'x'.repeat(4000)} End ${i}.`);
  finish(c, s, 'That is all.\n[task: done]'); await idle(c, s);
  const kept = reads.at(-1).earlierReplies;
  assert.ok(kept.join('').length <= 12000 && kept.length < 8);
  assert.ok(kept.at(-1).startsWith('Report 8.') && kept.at(-1).endsWith('End 8.') && kept[0].startsWith(`Report ${9 - kept.length}.`));
});

test('a slow started answer lands before the ended one, and a user edit meanwhile wins', async t => {
  const { reads, answers, bot, idle } = await setup(t), { c, s } = await bot();
  let release;
  answers.started.push(() => new Promise(resolve => { release = () => resolve(doing('Slow task')); }));
  answers.ended.push(mark('done'));
  await ask(c, s, 'Do the slow task');
  await until(() => release);
  finish(c, s, 'Done.\n[task: done]');
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(reads.length, 1, 'the ended call waits its turn');
  release(); await idle(c, s);
  assert.deepEqual(brief(s.taskList), [['Slow task', 'done', 'secondary', 'Builder']]);

  c.editTasks(s.id, { tasks: [{ title: 'Mine' }, { title: 'Gone' }, { title: 'Free' }] });
  const [, mine, gone] = s.taskList;
  answers.started.push(input => {
    c.editTasks(s.id, { tasks: [{ id: mine.id, state: 'needs-you' }], remove: [gone.id] });
    return mark('doing')(input);
  });
  await ask(c, s, 'Go on'); await until(() => reads.length === 3 && !c.taskListQueue.has(s.id));
  assert.deepEqual(brief(s.taskList).slice(1), [['Mine', 'needs-you', 'user', null], ['Free', 'doing', 'user', 'Builder']]);
  finish(c, s, 'Ok.'); await idle(c, s);
});

test('a failed or skipped call leaves the turn intact and no task at doing', async t => {
  const { reads, answers, warnings, bot, idle } = await setup(t), { c, s } = await bot();
  const fail = () => { throw new Error('model down'); };
  answers.started.push(doing('First')); answers.ended.push(fail);
  await ask(c, s, 'First'); await until(() => s.taskList?.length);
  finish(c, s, 'Done.\n[task: done]'); await idle(c, s);
  assert.equal(s.status, 'completed'); assert.equal(s.error, null);
  assert.deepEqual(brief(s.taskList), [['First', 'todo', 'secondary', null]]);
  assert.ok(warnings.some(([line, data]) => line === 'Task list update failed' && data.error === 'model down'));

  // Stopped, with a model that still says doing.
  answers.started.push(mark('doing')); answers.ended.push(mark('doing'));
  await ask(c, s, 'Again'); await until(() => s.taskList[0].state === 'doing');
  finish(c, s, null, 'interrupted'); await idle(c, s);
  assert.equal(reads.at(-1).outcome, 'interrupted');
  assert.deepEqual(brief(s.taskList), [['First', 'todo', 'secondary', null]]);

  // Switched off during the turn: no call, the plain rule only.
  answers.started.push(mark('doing'));
  await ask(c, s, 'Once more'); await until(() => s.taskList[0].state === 'doing');
  const calls = reads.length;
  c.chatScanner = () => null;
  finish(c, s, 'Done.\n[task: done]'); await idle(c, s);
  assert.equal(reads.length, calls);
  assert.equal(s.taskList[0].state, 'todo');
});

test('failed checks reach the Secondary model once they settle', async t => {
  const { root, reads, answers, bot, idle } = await setup(t), { c, s } = await bot();
  c.data.settings.checks = { [root]: [{ id: 'unit', name: 'unit', argv: ['npm', 'test'], cwd: root, timeoutMs: 1000 }] };
  c.data.settings.checkResponses = false;
  c.hasAdvisor = () => true; // no stronger-model rerun
  c.runCheck = async (_session, _task, check) => ({ id: check.id, name: check.name, status: 'failed', exitCode: 1, stdout: '', stderr: 'boom', durationMs: 1 });
  answers.started.push(doing('Fix it')); answers.ended.push(mark('needs-you'));
  await ask(c, s, 'Fix it', { task: 'on' }); await until(() => s.taskList?.length);
  finish(c, s, 'Fixed.\n[task: done]');
  await until(() => s.items.some(item => item.type === 'userMessage' && /^\[Router\]/.test(item.content[0].text)) && s.turnId, 'no correction turn');
  assert.equal(reads.length, 1, 'nothing is read before the correction');
  finish(c, s, 'Fixed now.\n[task: done]'); await idle(c, s);
  assert.deepEqual(reads.map(read => read.moment), ['started', 'ended']);
  assert.deepEqual([reads[1].checks.state, reads[1].reportedStatus, reads[1].message, reads[1].reply], ['needs-you', 'done', 'Fix it', 'Fixed now.']);
  assert.deepEqual(brief(s.taskList), [['Fix it', 'needs-you', 'secondary', 'Builder']]);
});

test('no call without a Secondary model, over quota, or for replies, mail, routines, visualize, comparisons and assignments', async t => {
  const { reads, agents, bot, idle } = await setup(t), { c, s } = await bot();
  const run = async (text, extra) => { await ask(c, s, text, extra); await until(() => s.turnId); finish(c, s, 'Ok.'); await idle(c, s); };
  for (const [name, extra] of Object.entries({
    reply: { agentReply: true }, mail: { agentMail: { id: 'm', from: 'x', text: 'Note' } }, routine: { routineRun: { routineId: 'r', occurrenceId: 'o' } }, visualize: { visualize: true },
  })) { await run(name, extra); assert.equal(reads.length, 0, name); }

  const with_ = async (name, target, key, value) => {
    const own = Object.hasOwn(target, key), saved = target[key];
    target[key] = value; await run(name); assert.equal(reads.length, 0, name);
    if (own) target[key] = saved; else delete target[key];
  };
  await with_('Off', c.data.settings, 'secondaryModel', 'off');
  await with_('over quota', agents, 'backgroundQuota', () => ({ provider: 'codex' }));
  await with_('comparison run', c, 'comparisonOf', () => ({ copy: {}, record: {} }));
  await with_('hidden group chat', s, 'groupChatId', 'group');
  c.beginTaskTurn({ ...s, delegation: { delivered: false } }, { messageId: 'x', text: 'Assigned' });
  assert.equal(c.taskTurns.size, 0);
  // A message sent again on another provider was read already; only its end is new.
  await run('failover', { failover: true });
  assert.deepEqual(reads.map(read => read.moment), ['ended']);
  await run('a normal message');
  assert.deepEqual(reads.map(read => read.moment), ['ended', 'started', 'ended']);
});

test('work at another bot stays doing under its name until the result returns, also after that bot is deleted', async t => {
  const { agents, reads, answers, bot, idle } = await setup(t), { c, s } = await bot();
  answers.started.push(doing('Review the parser'));
  answers.ended.push(input => mark('doing', { agentId: input.jobs[0].agentId })(input));
  await ask(c, s, 'Have the parser reviewed'); await until(() => s.taskList?.length);
  const { id } = await agents.tool(c, s, 'agent_create', { name: 'Helper', instructions: 'Help.', transient: true });
  agents.tool(c, s, 'agent_delegate', { agentId: id, task: 'Review the parser' });
  finish(c, s, 'Sent it.\n[task: pending]'); await idle(c, s);
  assert.deepEqual(reads[1].jobs.map(job => [job.title, job.agentId]), [['Review the parser', id]]);
  assert.deepEqual(reads[1].bots, [{ id: c.agentId, name: 'Builder' }, { id, name: 'Helper' }]);
  assert.deepEqual(brief(s.taskList), [['Review the parser', 'doing', 'secondary', 'Helper']]);

  answers.ended.push(mark('done'));
  const worker = agents.execution(id);
  await until(() => worker.activeTurns.size);
  const work = worker.session(worker.busy);
  finish(worker, work, 'No findings.\n[task: done]');
  await until(() => c.busy === s.id && s.turnId);
  await until(() => !agents.profile(id), 'the transient bot is deleted');
  assert.equal(s.taskList[0].state, 'doing', 'still doing while its result is read');
  finish(c, s, 'The review found nothing.\n[task: done]'); await idle(c, s);
  assert.deepEqual(reads.map(read => read.moment), ['started', 'ended', 'ended']);
  const last = reads[2];
  assert.deepEqual([last.message, last.reply, last.result.agentId, last.jobs], ['Have the parser reviewed', 'The review found nothing.', id, []]);
  assert.deepEqual(last.bots[1], { id, name: 'Helper' }, 'named from its receipt');
  assert.deepEqual(brief(s.taskList), [['Review the parser', 'done', 'secondary', 'Helper']]);
  assert.equal(c.snapshot().sessions.find(chat => chat.id === s.id).taskList[0].agentName, 'Helper');
});

test('Hub: its turn, its worker and the returned result keep the list; a stopped turn leaves nothing at doing', async t => {
  const { root, primary: hub, agents, reads, answers, hubReplies, idle } = await setup(t);
  const s = agents.conversation(hub, true, root, 'workspace-write');
  answers.started.push(doing('Rename the loader'));
  answers.ended.push(input => mark('doing', { agentId: input.jobs[0]?.agentId || null })(input), mark('done'));
  hubReplies.push(() => ({ reply: '', action: { tool: 'agent_work', arguments: { agentId: null, task: 'Rename the loader', name: 'Coder', count: null, workspace: null, mode: null, effort: null, resultHandling: 'direct' } } }));
  await hub.send({ id: s.id, text: 'Rename the loader' });
  await until(() => reads.length >= 2 && !hub.taskListQueue.has(s.id));
  assert.deepEqual(reads.map(read => [read.moment, read.ownBot]), [['started', 'main'], ['ended', 'main']]);
  assert.deepEqual(brief(s.taskList), [['Rename the loader', 'doing', 'secondary', 'Coder']]);

  const { id } = hub.data.agents.find(profile => profile.name === 'Coder');
  const worker = agents.execution(id);
  await until(() => worker.activeTurns.size);
  finish(worker, worker.session(worker.busy), 'Renamed it.\n[task: done]');
  await until(() => reads.length === 3); await idle(hub, s);
  assert.deepEqual([reads[2].message, reads[2].reply, reads[2].result.agentId], ['Rename the loader', 'Renamed it.', id]);
  assert.deepEqual(brief(s.taskList), [['Rename the loader', 'done', 'secondary', 'Coder']]);

  // The next user message carries the open tasks; a worker result does not.
  hub.editTasks(s.id, { tasks: [{ title: 'Write the notes' }] });
  const seen = []; const complete = hub.smartRouter.complete;
  hub.smartRouter.complete = (request, ...rest) => { if (request.schema.properties.action) seen.push(JSON.parse(request.prompt)); return complete(request, ...rest); };
  await hub.send({ id: s.id, text: 'Hello' }); await idle(hub, s);
  await hub.send({ id: s.id, text: 'A report.', agentReply: true }); await idle(hub, s);
  assert.match(seen[0].taskList, /<task-list>[^]*todo: Write the notes/);
  assert.equal(seen[1].taskList, undefined);

  answers.started.push(doing('Long talk')); answers.ended.push(mark('doing'));
  hubReplies.push(() => new Promise((_, reject) => hub.coordinatorAbort.signal.addEventListener('abort', () => reject(new Error('aborted')))));
  const turn = hub.send({ id: s.id, text: 'Talk' });
  await until(() => s.taskList.some(entry => entry.state === 'doing'));
  hub.coordinatorAbort.abort(); await turn; await idle(hub, s);
  assert.equal(reads.at(-1).outcome, 'interrupted');
  assert.deepEqual(brief(s.taskList).at(-1), ['Long talk', 'todo', 'secondary', null]);
});

test('the bot reads the open tasks with the user\'s own messages only, never in the visible message', async t => {
  const { bot, idle } = await setup(t), { c, s } = await bot();
  const inputs = () => c.client.calls.filter(call => call.method === 'turn/start').map(call => call.params.input[0].text);
  const run = async (text, extra) => { const from = inputs().length; await ask(c, s, text, extra); await until(() => inputs().length > from && s.turnId); finish(c, s, 'Ok.'); await idle(c, s); return inputs().at(-1); };
  assert.doesNotMatch(await run('Empty list'), /task-list/);
  c.editTasks(s.id, { tasks: [{ title: 'Write the notes' }] });
  assert.match(await run('User turn'), /<task-list>[^]*todo: Write the notes\n<\/task-list>[^]*User turn/);
  for (const [name, extra] of Object.entries({ reply: { agentReply: true }, mail: { agentMail: { id: 'm', from: 'x', text: 'Note' } },
    result: { agentReply: true, agentResult: { agentId: 'x', status: 'completed', request: { id: 'r', text: 'T' } } }, routine: { routineRun: { routineId: 'r', occurrenceId: 'o' } } }))
    assert.doesNotMatch(await run(`${name} turn`, extra), /task-list/, name);
  assert.ok(!s.items.some(item => item.type === 'userMessage' && JSON.stringify(item.content).includes('task-list')));
});

test('a restart keeps the list and leaves doing only for work open at another bot', async t => {
  const state = await setup(t), { c, s } = await state.bot(), { agents, answers } = state;
  answers.started.push({ tasks: [{ title: 'Own work', state: 'doing' }] });
  await ask(c, s, 'Work'); await until(() => s.taskList?.length);
  c.editTasks(s.id, { tasks: [{ title: 'Mine', state: 'doing' }] });
  const helper = await state.add('Helper');
  const other = agents.conversation(helper, true, state.root, 'workspace-write');
  answers.started.push({ tasks: [{ title: 'Handed over', state: 'doing' }] });
  await ask(helper, other, 'Hand over'); await until(() => other.taskList?.length);
  const coder = await state.add('Coder');
  agents.tool(helper, other, 'agent_delegate', { agentId: coder.agentId, task: 'Do it' });
  const next = await state.restart();
  const list = id => next.owner(id).session(id).taskList;
  assert.deepEqual(brief(list(s.id)), [['Own work', 'todo', 'secondary', null], ['Mine', 'doing', 'user', null]]);
  assert.deepEqual(brief(list(other.id)), [['Handed over', 'doing', 'secondary', 'Helper']]);
});

test('/clear starts an empty list, and the archived chat keeps its own', async t => {
  const { agents, bot } = await setup(t), { c, s } = await bot();
  c.editTasks(s.id, { tasks: [{ title: 'Kept' }] });
  const fresh = await agents.clearConversation(c.agentId, async () => true);
  assert.equal(fresh.taskList, undefined);
  assert.deepEqual(brief(c.session(s.id).taskList), [['Kept', 'todo', 'user', null]]);
  assert.equal(c.session(s.id).archived, true);
});

test('editTasks runs through the runner commands, and a watched sub-bot chat refuses it', async t => {
  const { agents, bot } = await setup(t), { c, s } = await bot();
  const commands = new Map();
  registerRunnerCommands((name, handler) => commands.set(name, handler), { runner: { agents, controller: agents.primary, updater: { state: {} } } });
  assert.ok(REMOTE_METHODS.has('editTasks'));
  assert.match(fs.readFileSync(path.join(__dirname, '../ui/remote-api.js'), 'utf8'), /'editTasks'/);
  assert.match(fs.readFileSync(path.join(__dirname, '../src/preload.cjs'), 'utf8'), /api\.editTasks = /);
  const list = commands.get('editTasks')(s.id, { tasks: [{ title: 'Ship' }] });
  assert.equal(list, s.taskList); assert.deepEqual(brief(list), [['Ship', 'todo', 'user', null]]);
  assert.throws(() => commands.get('editTasks')(s.id, { tasks: [{ title: 'x', agentId: 'main' }] }), /Invalid task change/);
  const { id } = await agents.tool(c, s, 'agent_create', { name: 'Sub', instructions: 'Help.' });
  const sub = agents.conversation(agents.controller(id), true, s.workspace, 'workspace-write');
  assert.throws(() => commands.get('editTasks')(sub.id, { tasks: [{ title: 'x' }] }), /works for the bot that made it/);
  assert.equal(sub.taskList, undefined);
});
