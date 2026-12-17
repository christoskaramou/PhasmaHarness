const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { EventEmitter } = require('node:events');
const { Controller } = require('../src/controller.cjs');
const { Agents } = require('../src/agents.cjs');
const { readSessionData } = require('../src/session-store.cjs');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('a steady stream of changes reaches the UI every 100 ms and saves at most once a second, ending saved', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-throttle-'));
  const controller = new Controller(path.join(directory, 'sessions.json'), directory, new EventEmitter(), { cancel() {}, close() {}, jev: null });
  t.after(() => { clearTimeout(controller.timer); clearTimeout(controller.saveTimer); fs.rmSync(directory, { recursive: true, force: true }); });
  const session = { id: 's1', items: [{ id: 'a1', type: 'agentMessage', text: '' }], routes: [] };
  controller.data.sessions.push(session); controller.save();
  const texts = [];
  controller.on('state', state => texts.push(state.sessions[0].items[0].text));
  let saves = 0; const save = controller.store.save.bind(controller.store);
  controller.store.save = data => { saves++; return save(data); };
  // Deltas every 20 ms used to keep resetting the timer, so nothing reached the UI until the stream paused.
  for (let i = 0; i < 25; i++) { session.items[0].text += 'x'; controller.changed(); await wait(20); }
  assert.ok(texts.length >= 4, `only ${texts.length} updates during the stream`);
  assert.ok(saves <= 2, `${saves} saves during half a second of streaming`);
  await wait(1200);
  assert.equal(texts.at(-1), 'x'.repeat(25));
  assert.equal(readSessionData(controller.filename).sessions[0].items[0].text, 'x'.repeat(25));
});

test('saves reuse one journal handle, a checkpoint releases it, and a failed write starts clean on the next save', t => {
  const { SessionStore } = require('../src/session-store.cjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-journal-'));
  const file = path.join(directory, 'sessions.json'), store = new SessionStore(file);
  t.after(() => { store.closeJournal(); fs.rmSync(directory, { recursive: true, force: true }); });
  const data = { version: 1, sessions: [{ id: 's1', items: [] }] };
  store.save(data);
  let opens = 0; const open = fs.openSync;
  t.mock.method(fs, 'openSync', (target, ...rest) => { if (String(target).endsWith('.journal')) opens++; return open(target, ...rest); });
  for (let i = 0; i < 5; i++) { data.sessions[0].items.push({ id: 'i' + i, type: 'agentMessage', text: 'x' + i }); store.save(data); }
  assert.equal(opens, 1, 'one journal open for five saves');
  assert.deepEqual(readSessionData(file).sessions[0].items.map(item => item.id), ['i0', 'i1', 'i2', 'i3', 'i4']);
  store.checkpoint(data);
  assert.equal(store.fd, null);
  const write = fs.writeSync;
  t.mock.method(fs, 'writeSync', () => { throw Object.assign(new Error('disk full'), { code: 'ENOSPC' }); });
  data.sessions[0].items.push({ id: 'lost', type: 'agentMessage', text: 'not saved' });
  assert.throws(() => store.save(data), /disk full/);
  assert.equal(store.fd, null, 'a failed write drops its handle');
  fs.writeSync = write;
  data.sessions[0].items.at(-1).id = 'kept';
  store.save(data);
  assert.deepEqual(readSessionData(file).sessions[0].items.map(item => item.id), ['i0', 'i1', 'i2', 'i3', 'i4', 'kept']);
});

test('the window gets at most one fleet state per 100 ms, the last built after the final change', async () => {
  const fleet = Object.assign(new EventEmitter(), { value: 0, snapshot() { return { value: this.value }; } });
  const emitted = [];
  fleet.on('state', state => emitted.push({ at: Date.now(), value: state.value }));
  const emitFleet = Agents.prototype.emitFleet.bind(fleet);
  const start = Date.now();
  emitFleet();
  assert.equal(emitted.length, 1, 'a change after a quiet spell is sent at once');
  for (let i = 1; i <= 30; i++) { fleet.value = i; emitFleet(); await wait(10); }
  await wait(150);
  const gaps = emitted.slice(1).map((entry, i) => entry.at - emitted[i].at);
  assert.ok(gaps.every(gap => gap >= 95), `pushes ${JSON.stringify(gaps)} ms apart`);
  assert.ok(emitted.length <= Math.ceil((Date.now() - start) / 100) + 1);
  assert.equal(emitted.at(-1).value, 30);
});

test('window updates carry only the bots whose chats changed, and the window keeps the rest', () => {
  const { trimFleet, keepSessions } = require('../ui/agent-state.js');
  const chats = id => [{ id: id + '-chat', items: [{ id: id + '-item', type: 'agentMessage', text: id }] }];
  const fleet = revisions => ({ sessions: chats('main'), settings: {},
    agentStates: { main: { stateRevision: revisions[0], sessions: chats('main') }, bot: { stateRevision: revisions[1], sessions: chats('bot') } },
    executionStates: { bot: { stateRevision: revisions[2], sessions: chats('job') } } });
  const sent = new Map();
  const first = trimFleet(fleet([1, 1, 1]), sent, false);
  assert.equal(first.sessions, undefined, 'the Main Bot chats are not repeated at the top level');
  assert.ok(first.agentStates.bot.sessions && first.executionStates.bot.sessions);
  const window = keepSessions(structuredClone(first), null);
  const second = trimFleet(fleet([1, 2, 1]), sent, false);
  assert.deepEqual([second.agentStates.main.sessionsKept, second.agentStates.bot.sessionsKept, second.executionStates.bot.sessionsKept], [true, undefined, true]);
  assert.equal(second.agentStates.main.sessions, undefined);
  const merged = keepSessions(structuredClone(second), window);
  assert.deepEqual(merged.agentStates.main.sessions, chats('main'));
  assert.deepEqual(merged.executionStates.bot.sessions, chats('job'));
  assert.equal(merged.agentStates.main.sessionsKept, undefined);
  assert.equal(keepSessions(structuredClone(second), null), null, 'a window without copies asks for a full state');
  // Another bot's code adds a message without this bot's own change notice: the message count still marks it changed.
  const added = fleet([1, 2, 1]); added.agentStates.main.sessions[0].items.push({ id: 'receipt', type: 'agentResult' });
  assert.equal(trimFleet(added, sent, false).agentStates.main.sessionsKept, undefined);
  assert.equal(trimFleet(added, sent, false).agentStates.main.sessionsKept, true);
  const full = trimFleet(fleet([1, 2, 1]), sent, true);
  assert.ok(Object.values(full.agentStates).every(context => context.sessions));
  const plain = { sessions: [], settings: {} };
  assert.equal(trimFleet(plain, sent, false), plain);
  assert.equal(keepSessions(plain, null), plain);
});

test('a change confined to one chat resends only that chat, and the window fills in the rest in order', () => {
  const { trimFleet, keepSessions } = require('../ui/agent-state.js');
  const chat = (id, text) => ({ id, status: 'idle', items: [{ id: id + '-item', type: 'agentMessage', text }] });
  const fleet = (shared, revisions, texts) => ({ agentStates: { main: { stateRevision: 9, sharedRevision: shared, chatRevisions: revisions,
    sessions: ['a', 'b', 'c'].map(id => chat(id, texts[id] || id)) } } });
  const sent = new Map();
  const window = keepSessions(structuredClone(trimFleet(fleet(1, {}, {}), sent, false)), null);
  const scoped = trimFleet(fleet(1, { b: 2 }, { b: 'streaming' }), sent, false);
  assert.deepEqual(scoped.agentStates.main.sessions.map(item => item.id), ['b'], 'only the changed chat is sent');
  assert.deepEqual(scoped.agentStates.main.sessionIds, ['a', 'b', 'c']);
  const merged = keepSessions(structuredClone(scoped), window);
  assert.deepEqual(merged.agentStates.main.sessions.map(item => item.items[0].text), ['a', 'streaming', 'c']);
  assert.equal(merged.agentStates.main.sessionIds, undefined);
  assert.equal(keepSessions(structuredClone(scoped), null), null, 'a window without copies asks for a full state');
  assert.equal(keepSessions(structuredClone(scoped), { agentStates: { main: { sessions: [chat('a', 'a')] } } }), null,
    'a missing kept chat asks for a full state');
  const shared = trimFleet(fleet(3, { b: 2 }, { b: 'streaming' }), sent, false);
  assert.equal(shared.agentStates.main.sessionIds, undefined, 'an unscoped change resends every chat');
  assert.equal(shared.agentStates.main.sessions.length, 3);
});

// 2026-11-10: the window got every bot's chats every 5 s and with every command's reply, 64 MB each on the user's data.
test('a state stream sends everything once and then only changes; a reply is not counted as sent and applies only on its own push', t => {
  const { stateStream, acceptState, keepSessions, FULL_STATE_MS } = require('../ui/agent-state.js');
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const chat = (id, text) => ({ id, status: 'idle', items: [{ id: id + '-item', type: 'agentMessage', text }] });
  const fleet = (a, b) => ({ agentStates: { a: { stateRevision: a, sessions: [chat('a1', 'a' + a)] }, b: { stateRevision: b, sessions: [chat('b1', 'b' + b)] } } });
  const texts = () => [page.agentStates.a.sessions[0].items[0].text, page.agentStates.b.sessions[0].items[0].text];
  const stream = stateStream(), applied = {};
  let page = null;
  const apply = sent => {
    const next = structuredClone(sent);
    if (!acceptState(next, applied)) return false;
    page = keepSessions(next, page);
    return true;
  };
  assert.equal(stream.started, false);
  const first = stream.push(fleet(1, 1));
  assert.ok(first.agentStates.a.sessions && first.agentStates.b.sessions && stream.started, 'the first state is complete');
  apply(first);
  t.mock.timers.tick(6000);
  const idle = stream.push(fleet(1, 1));
  assert.deepEqual([idle.agentStates.a.sessionsKept, idle.agentStates.b.sessionsKept], [true, true], 'nothing is sent again after 5 s');
  apply(idle);

  const reply = stream.reply(fleet(2, 1));
  assert.equal(reply.stateBase, idle.stateSeq, 'a reply names the push it builds on');
  assert.deepEqual([reply.agentStates.a.sessions[0].items[0].text, reply.agentStates.b.sessionsKept], ['a2', true]);
  const push = stream.push(fleet(3, 1));
  assert.equal(push.agentStates.a.sessions?.[0].items[0].text, 'a3', 'what a reply carried is not counted as sent');
  // The page applied the newer push first: the older reply is dropped, not put over the newer chats.
  assert.equal(apply(push), true);
  assert.equal(apply(reply), false);
  assert.deepEqual(texts(), ['a3', 'b1']);
  assert.equal(apply(stream.reply(fleet(4, 1))), true, 'a reply built on the push the page shows applies');
  assert.deepEqual(texts(), ['a4', 'b1']);
  assert.equal(acceptState({ sessions: [] }, applied), true, 'a state with no number applies as before');
  assert.equal(acceptState({ stateBase: -1 }, applied), false, 'a reply for a page with no stream is dropped');
  assert.equal(acceptState({ stateBase: applied.seq + 1 }, applied), true, 'a reply ahead of a lagging page applies; its pushes follow');
  assert.equal(acceptState({ stateBase: applied.seq }, {}), false, 'a page that holds nothing waits for its first state');

  t.mock.timers.tick(FULL_STATE_MS);
  assert.ok(stream.push(fleet(4, 1)).agentStates.b.sessions, 'everything goes again after FULL_STATE_MS, as a repair');
  assert.equal(stream.push(fleet(4, 1)).agentStates.b.sessionsKept, true);
  stream.reset();
  assert.equal(stream.started, false);
  assert.ok(stream.push(fleet(4, 1)).agentStates.b.sessions, 'a page that holds nothing gets everything');
});

test('changed(session) marks one chat, changed() and save() mark them all, and the throttled save marks nothing new', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-chat-revision-'));
  const controller = new Controller(path.join(directory, 'sessions.json'), directory, new EventEmitter(), { cancel() {}, close() {}, jev: null });
  t.after(() => { clearTimeout(controller.timer); clearTimeout(controller.saveTimer); controller.store.closeJournal(); fs.rmSync(directory, { recursive: true, force: true }); });
  const session = { id: 's1', items: [], routes: [] };
  controller.data.sessions.push(session);
  controller.save();
  const shared = controller.sharedRevision;
  controller.changed(session);
  assert.equal(controller.sharedRevision, shared);
  assert.ok(controller.chatRevisions.get('s1') > shared);
  controller.flushSave();
  assert.equal(controller.sharedRevision, shared, 'persisting reported changes is not a change to every chat');
  controller.changed();
  assert.ok(controller.sharedRevision > controller.chatRevisions.get('s1'));
  const before = controller.sharedRevision;
  controller.save();
  assert.ok(controller.sharedRevision > before);
});

test('a change notice and a save both advance the bot revision that decides whether its chats are resent', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-revision-'));
  const controller = new Controller(path.join(directory, 'sessions.json'), directory, new EventEmitter(), { cancel() {}, close() {}, jev: null });
  t.after(() => { clearTimeout(controller.timer); clearTimeout(controller.saveTimer); controller.store.closeJournal(); fs.rmSync(directory, { recursive: true, force: true }); });
  const start = controller.stateRevision || 0;
  controller.changed();
  controller.save();
  assert.equal(controller.stateRevision, start + 2);
});

// 2026-11-12, the user: a streaming chat went whole on every update (5.9 MB for 5,500 messages, up to 10 a second).
test('a resent chat carries only its changed and new messages, merged by id; reorders, duplicate ids and full states go whole', t => {
  const { stateStream, acceptState, keepSessions, FULL_STATE_MS } = require('../ui/agent-state.js');
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const fleet = (revision, items) => ({ agentStates: { main: { stateRevision: revision, sessions: [{ id: 'c', status: 'running', items }] } } });
  const message = (id, text) => ({ id, type: 'agentMessage', text });
  const stream = stateStream(), applied = {};
  let page = null;
  const apply = next => { next = structuredClone(next); if (!acceptState(next, applied)) return null; const merged = keepSessions(next, page); if (merged) page = merged; return merged; };
  const sentItems = next => next.agentStates.main.sessions[0];
  const shown = () => page.agentStates.main.sessions[0].items.map(item => item.text);

  let state = [message('a', 'A'), message('b', 'B'), message('c', 'C')];
  apply(stream.push(fleet(1, state)));
  assert.equal(sentItems(stream.push(fleet(2, state))).itemsFrom, undefined, 'the first change after a full state goes whole');
  apply(stream.push(fleet(2, state)));
  state = [message('a', 'A'), message('b', 'B, streamed'), message('c', 'C'), message('d', 'D')];
  const delta = stream.push(fleet(3, state));
  assert.deepEqual([sentItems(delta).items.map(item => item.id), sentItems(delta).itemsFrom, sentItems(delta).itemCount], [['b', 'd'], 3, 4]);
  const kept = page.agentStates.main.sessions[0].items[0];
  apply(delta);
  assert.deepEqual(shown(), ['A', 'B, streamed', 'C', 'D']);
  assert.equal(page.agentStates.main.sessions[0].items[0], kept, 'an unchanged message keeps the copy the window holds');
  assert.equal(page.agentStates.main.sessions[0].itemsFrom, undefined);

  // A reply trims against what the page was pushed, and records what it touched so the next push sends only a delta.
  state = [...state.slice(0, 3), message('d', 'D, done')];
  const reply = stream.reply(fleet(4, state));
  assert.deepEqual(sentItems(reply).items.map(item => item.id), ['d']);
  assert.ok(apply(reply));
  const postReply = stream.push(fleet(4, state));
  assert.notEqual(sentItems(postReply).itemsFrom, undefined);
  assert.deepEqual(sentItems(postReply).items.map(item => item.id), ['d']);
  assert.ok(apply(postReply));

  // A copy that does not match (a missed update) asks for a full state instead of merging.
  const mismatch = stream.push(fleet(5, [...state, message('e', 'E')]));
  const short = structuredClone(page); short.agentStates.main.sessions[0].items.pop();
  assert.equal(keepSessions(structuredClone(mismatch), short), null);
  page = keepSessions(structuredClone(mismatch), page);
  state = [...state, message('e', 'E')];
  assert.deepEqual(shown(), ['A', 'B, streamed', 'C', 'D, done', 'E']);

  // Removed or reordered earlier messages, and duplicate ids, go whole.
  state = [state[1], state[0], ...state.slice(2)];
  assert.equal(sentItems(stream.push(fleet(6, state))).itemsFrom, undefined, 'reordered');
  state = [...state, message('a', 'again')];
  assert.equal(sentItems(stream.push(fleet(7, state))).itemsFrom, undefined, 'duplicate id');
  state = state.slice(1, 3);
  assert.equal(sentItems(stream.push(fleet(8, state))).itemsFrom, undefined, 'removed');
  assert.ok(sentItems(stream.push(fleet(9, [...state, message('f', 'F')]))).itemsFrom !== undefined, 'deltas resume');

  // The 10-minute full state sends every chat whole while preserving delta baselines for previously tracked chats.
  t.mock.timers.tick(FULL_STATE_MS);
  const full = stream.push(fleet(10, [...state, message('f', 'F')]));
  assert.equal(sentItems(full).itemsFrom, undefined);
  assert.equal(sentItems(full).items.length, 3);
  assert.ok(sentItems(stream.push(fleet(11, [...state, message('f', 'F')]))).itemsFrom !== undefined);
  assert.ok(sentItems(stream.push(fleet(12, [...state, message('f', 'F2')]))).itemsFrom !== undefined);
});

// A send's reply adds the message and pendingMessage, and the turn then clears pendingMessage back to what the last push
// held: the next push sends a delta covering both a page that applied the reply and one that dropped it.
test('a chat a reply carried sends a delta on its next push and converges whether the reply was applied or dropped', () => {
  const { stateStream, acceptState, keepSessions } = require('../ui/agent-state.js');
  const fleet = (revision, chat) => ({ agentStates: { main: { stateRevision: revision, sessions: [chat] } } });
  const message = (id, text) => ({ id, type: 'agentMessage', text });
  const stream = stateStream(), applied = {};
  let page = null, droppedPage = null;
  const applyTo = (target, stateSeqState, next) => {
    next = structuredClone(next);
    if (!acceptState(next, stateSeqState)) return target;
    return keepSessions(next, target);
  };
  const apply = next => {
    const merged = applyTo(page, applied, next);
    if (merged) page = merged;
    return !!merged;
  };
  const held = () => page.agentStates.main.sessions[0];
  const items = [message('a', 'A'), message('b', 'B')];
  const p1 = stream.push(fleet(1, { id: 'c', status: 'idle', items }));
  apply(p1); droppedPage = keepSessions(structuredClone(p1), droppedPage);
  const p2 = stream.push(fleet(2, { id: 'c', status: 'idle', items }));
  apply(p2); droppedPage = keepSessions(structuredClone(p2), droppedPage);

  const reply = stream.reply(fleet(3, { id: 'c', status: 'idle', pendingMessage: 'Q', items: [...items, message('q', 'Q')] }));
  assert.ok(apply(reply));
  assert.equal(held().pendingMessage, 'Q');
  const started = { id: 'c', status: 'running', items: [...items, message('q', 'Q'), message('r', 'R')] };
  const next = stream.push(fleet(4, started));
  const deltaChat = next.agentStates.main.sessions[0];
  assert.notEqual(deltaChat.itemsFrom, undefined, 'the next push sends a delta instead of the whole chat');
  assert.deepEqual(deltaChat.items.map(item => item.id), ['q', 'r']);
  assert.deepEqual(deltaChat.removedFields, ['pendingMessage']);
  assert.ok(apply(next));
  assert.deepEqual(held(), started);
  // A page that dropped the reply converges to the exact same state on the same delta push.
  droppedPage = keepSessions(structuredClone(next), droppedPage);
  assert.deepEqual(droppedPage.agentStates.main.sessions[0], started);

  const streamed = { ...started, items: [...started.items.slice(0, 3), message('r', 'R, streamed')] };
  const delta = stream.push(fleet(5, streamed));
  assert.deepEqual(delta.agentStates.main.sessions[0].items.map(item => item.id), ['r'], 'deltas resume');
  assert.ok(apply(delta));
  assert.deepEqual(held(), streamed);
  // A reply that carried nothing for the chat leaves its deltas alone.
  stream.reply(fleet(5, streamed));
  assert.notEqual(stream.push(fleet(6, { ...streamed, title: 'T' })).agentStates.main.sessions[0].itemsFrom, undefined);
});

test('a chat delta sends only changed fields and route entries; a chat-scoped push compares only the newest messages, a reply all of them', () => {
  const { stateStream, acceptState, keepSessions } = require('../ui/agent-state.js');
  const many = Array.from({ length: 80 }, (_, i) => ({ id: 'm' + i, type: 'agentMessage', text: 'm' + i }));
  const fleet = (shared, own, chat) => ({ agentStates: { main: { stateRevision: shared, sharedRevision: shared, chatRevisions: { c: own }, sessions: [chat] } } });
  const chat = (items, extra = {}) => ({ id: 'c', status: 'running', title: 'T', items, routes: [{ messageId: 'm0', label: 'A' }], tasks: [], queue: [], ...extra });
  const stream = stateStream(), applied = {};
  let page = null;
  const apply = next => { next = structuredClone(next); if (!acceptState(next, applied)) return false; page = keepSessions(next, page); return !!page; };
  const held = () => page.agentStates.main.sessions[0];
  apply(stream.push(fleet(1, 0, chat(many))));
  apply(stream.push(fleet(2, 0, chat(many))));

  // Streamed text (a chat-scoped change): only the newest message goes, with no unchanged field.
  let items = many.map((item, i) => (i === 79 ? { ...item, text: 'm79 streaming' } : item));
  const streamed = stream.push(fleet(2, 3, chat(items)));
  assert.deepEqual(Object.keys(streamed.agentStates.main.sessions[0]).sort(), ['id', 'itemCount', 'items', 'itemsFrom']);
  assert.ok(apply(streamed));
  assert.equal(held().items[79].text, 'm79 streaming');
  assert.equal(held().title, 'T', 'unchanged fields stay');

  // An old message edited alongside a chat-scoped change is left to a later exact comparison.
  items = items.map((item, i) => (i === 3 ? { ...item, text: 'm3 undone' } : item));
  assert.deepEqual(stream.push(fleet(2, 4, chat(items))).agentStates.main.sessions[0].items, [], 'the tail had nothing new');

  // A shared change compares everything; fields, removed fields and route entries go as changes.
  const next = chat(items, { title: 'Renamed', routes: [{ messageId: 'm0', label: 'A, done' }, { messageId: 'm80', label: 'B' }] });
  delete next.queue;
  const shared = stream.push(fleet(6, 4, next)).agentStates.main.sessions[0];
  assert.deepEqual(shared.items.map(item => item.id), ['m3'], 'the exact comparison finds the old edit the tail missed');
  assert.equal(shared.title, 'Renamed');
  assert.deepEqual(shared.removedFields, ['queue']);
  assert.deepEqual(shared.listChanges.routes, { from: 1, length: 2, entries: [[0, { messageId: 'm0', label: 'A, done' }], [1, { messageId: 'm80', label: 'B' }]] });
  page = keepSessions(structuredClone({ agentStates: { main: { stateRevision: 6, sessions: [shared] } } }), page);
  assert.equal(held().title, 'Renamed');
  assert.equal('queue' in held(), false);
  assert.deepEqual(held().routes.map(route => route.label), ['A, done', 'B']);
  assert.equal(held().items[3].text, 'm3 undone');

  // A reply compares every message, so an old edit beside a chat-scoped change goes at once.
  items = items.map((item, i) => (i === 4 ? { ...item, text: 'm4 undone' } : item));
  const reply = stream.reply(fleet(6, 7, chat(items, { title: 'Renamed', routes: next.routes, queue: undefined })));
  assert.deepEqual(reply.agentStates.main.sessions[0].items.map(item => item.id), ['m4']);
  assert.ok(apply(reply));
  assert.equal(held().items[4].text, 'm4 undone');

  // A shorter route list cannot be patched by position: the chat goes whole.
  assert.equal(stream.push(fleet(7, 5, chat(items, { routes: [] }))).agentStates.main.sessions[0].itemsFrom, undefined);
});

// 2026-11-14: all 1,522 of the user's job budgets went with every update (0.56 MB, about 2.6 ms to send and read).
test('job budgets go whole once, then only the changed and removed ones; a page without them asks for everything', t => {
  const { stateStream, keepSessions, FULL_STATE_MS } = require('../ui/agent-state.js');
  const stream = stateStream();
  const fleet = jobBudgets => ({ agentStates: { main: { stateRevision: 1, sharedRevision: 1, sessions: [] } }, jobBudgets });
  const page = keepSessions(stream.push(fleet({ a: { state: 'active', usedMs: 1 }, b: { state: 'active', usedMs: 2 } })), null);
  assert.deepEqual(Object.keys(page.jobBudgets), ['a', 'b']);
  const quiet = stream.push(fleet({ a: { state: 'active', usedMs: 1 }, b: { state: 'paused', usedMs: 2 }, c: { state: 'active', usedMs: 0 } }));
  assert.deepEqual([Object.keys(quiet.jobBudgets), quiet.jobBudgetsDelta], [['b', 'c'], true], 'only the changed and new budgets');
  const merged = keepSessions(quiet, page);
  assert.deepEqual(merged.jobBudgets, { a: { state: 'active', usedMs: 1 }, b: { state: 'paused', usedMs: 2 }, c: { state: 'active', usedMs: 0 } });
  assert.equal(merged.jobBudgetsDelta, undefined);
  const removed = stream.push(fleet({ a: { state: 'active', usedMs: 1 }, c: { state: 'active', usedMs: 0 } }));
  assert.deepEqual([removed.jobBudgets, removed.jobBudgetsRemoved], [{}, ['b']]);
  assert.deepEqual(Object.keys(keepSessions(removed, merged).jobBudgets), ['a', 'c']);
  assert.equal(keepSessions(stream.push(fleet({ a: { state: 'paused', usedMs: 1 } })), { agentStates: {} }), null, 'no budgets held: ask for everything');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + FULL_STATE_MS });
  const repair = stream.push(fleet({ a: { state: 'paused', usedMs: 1 } }));
  assert.deepEqual([Object.keys(repair.jobBudgets), repair.jobBudgetsDelta], [['a'], undefined], 'the 10-minute full state sends them all');
});

test('reply touching early items, fields, or lists converges on both applied and dropped pages without full-chat resend', () => {
  const { stateStream, acceptState, keepSessions } = require('../ui/agent-state.js');
  const many = Array.from({ length: 80 }, (_, i) => ({ id: 'm' + i, type: 'agentMessage', text: 'm' + i }));
  const chat = (items, extra = {}) => ({ id: 'c', status: 'idle', title: 'Old', items, routes: [{ messageId: 'm0', label: 'A' }], tasks: [], ...extra });
  const fleet = (shared, own, c) => ({ agentStates: { main: { stateRevision: Math.max(shared, own), sharedRevision: shared, chatRevisions: { c: own }, sessions: [c] } } });
  const stream = stateStream(), applied = {};
  let pageA = null, pageB = null;
  const applyA = next => { next = structuredClone(next); if (!acceptState(next, applied)) return false; pageA = keepSessions(next, pageA); return !!pageA; };
  const p1 = stream.push(fleet(1, 0, chat(many, { draft: 'keep' })));
  applyA(p1); pageB = keepSessions(structuredClone(p1), pageB);
  const p2 = stream.push(fleet(2, 0, chat(many, { draft: 'keep' })));
  applyA(p2); pageB = keepSessions(structuredClone(p2), pageB);

  // Reply edits an old message (m3), modifies title, removes draft, adds a route, and appends q1.
  const r1Items = many.map((m, i) => (i === 3 ? { ...m, text: 'm3 reply' } : m)).concat([{ id: 'q1', type: 'agentMessage', text: 'Q1' }]);
  const reply1 = stream.reply(fleet(2, 3, chat(r1Items, { title: 'ReplyTitle', routes: [{ messageId: 'm0', label: 'A' }, { messageId: 'q1', label: 'Q' }] })));
  assert.ok(applyA(reply1));
  assert.equal(pageA.agentStates.main.sessions[0].title, 'ReplyTitle');
  assert.equal('draft' in pageA.agentStates.main.sessions[0], false);

  // Next chat-scoped push reverts m3, title, draft, and routes back to push 2's values, keeps q1, and adds q2.
  const finalChat = chat([...many, { id: 'q1', type: 'agentMessage', text: 'Q1' }, { id: 'q2', type: 'agentMessage', text: 'Q2' }], { draft: 'keep' });
  const push3 = stream.push(fleet(2, 4, finalChat));
  const delta = push3.agentStates.main.sessions[0];
  assert.notEqual(delta.itemsFrom, undefined, 'push after reply stays a delta');
  assert.deepEqual(delta.items.map(item => item.id), ['m3', 'q1', 'q2']);
  assert.ok(applyA(push3));
  pageB = keepSessions(structuredClone(push3), pageB);
  assert.deepEqual(pageA.agentStates.main.sessions[0], finalChat);
  assert.deepEqual(pageB.agentStates.main.sessions[0], finalChat);
});

test('jobBudgets diffing detects in-place mutations and nested usage changes without false negatives', () => {
  const { stateStream, keepSessions } = require('../ui/agent-state.js');
  const stream = stateStream();
  const budget = { state: 'active', usedMs: 1, usage: { inputTokens: 10, outputTokens: 5 } };
  const page = keepSessions(structuredClone(stream.push({ agentStates: { main: { stateRevision: 1, sessions: [] } }, jobBudgets: { a: budget } })), null);
  assert.equal(page.jobBudgets.a.usedMs, 1);
  // Fresh identical object produces empty delta.
  const same = stream.push({ agentStates: { main: { stateRevision: 1, sessions: [] } },
    jobBudgets: { a: { state: 'active', usedMs: 1, usage: { inputTokens: 10, outputTokens: 5 } } } });
  assert.deepEqual(same.jobBudgets, {});
  assert.equal(same.jobBudgetsDelta, true);
  // In-place mutation of the original object is still caught.
  budget.usage.outputTokens = 99;
  const mutated = stream.push({ agentStates: { main: { stateRevision: 1, sessions: [] } }, jobBudgets: { a: budget } });
  assert.deepEqual(Object.keys(mutated.jobBudgets), ['a']);
  assert.equal(mutated.jobBudgets.a.usage.outputTokens, 99);
});

test('Controller.resume local-item merge preserves order and dedup across 2,500 items quickly', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-resume-perf-'));
  const controller = new Controller(path.join(directory, 'sessions.json'), directory, new EventEmitter(), { cancel() {}, close() {}, jev: null });
  t.after(() => { clearTimeout(controller.timer); clearTimeout(controller.saveTimer); controller.store.closeJournal(); fs.rmSync(directory, { recursive: true, force: true }); });
  const remoteTotal = 2400;
  const remotePage = [];
  const previous = [];
  const routes = [];
  for (let i = 0; i < remoteTotal; i++) {
    const turnId = 'turn-' + i;
    routes.push({ turnId, label: 'Route ' + i });
    const user = { id: 'u-' + i, clientId: 'c-' + i, type: 'userMessage', content: [{ type: 'text', text: 'hi ' + i }], fileMessage: i % 50 === 0 ? { name: 'a.txt' } : undefined, routeLabel: 'Saved ' + i, createdAt: 1000 + i };
    const agent = { id: 'a-' + i, type: 'agentMessage', text: 'reply ' + i, createdAt: 1000 + i };
    previous.push(user, agent);
    if (i % 10 === 0) previous.push({ id: 'local-' + i, type: 'toolStep', localOnly: true, text: 'step ' + i });
    if (i % 100 === 0) previous.push({ id: 'info-' + i, type: 'info', localOnly: true, text: 'info ' + i });
    remotePage.push(
      { turnId, item: { id: 'ru-' + i, clientId: 'c-' + i, type: 'userMessage', content: [{ type: 'text', text: 'raw' }] } },
      { turnId, item: { id: 'ra-' + i, type: 'agentMessage', text: 'reply ' + i } },
    );
    if (i % 100 === 0) remotePage.push({ turnId, item: { id: 'info-' + i, type: 'contextCompaction' } });
  }
  previous.push({ id: 'local-tail-1', type: 'toolStep', localOnly: true, text: 'tail1' });
  previous.push({ id: 'local-tail-2', type: 'toolStep', localOnly: true, text: 'tail2' });
  const session = { id: 's1', threadId: 't1', workspace: directory, access: 'read-only', items: previous, routes };
  controller.data.sessions.push(session);
  controller.client = {
    async call(method) {
      if (method === 'thread/items/list') return { data: remotePage, nextCursor: null };
      return {};
    },
  };
  controller.codexInfoItem = (_s, _t, item) => item.type === 'contextCompaction' ? { id: item.id, type: 'info', text: 'Compacted' } : null;
  const start = performance.now();
  await controller.resume(session);
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 100, `resume took ${elapsed.toFixed(1)} ms`);
  const ids = session.items.map(item => item.id);
  // Every localOnly item not deduped as info/fileMessage stays in its exact relative position.
  assert.equal(ids.filter(id => id.startsWith('local-')).length, 242);
  assert.deepEqual(ids.slice(-2), ['local-tail-1', 'local-tail-2']);
  // fileMessage matched remote userMessage by clientId, so it was not duplicated.
  assert.equal(ids.filter(id => id === 'u-0').length, 0);
  assert.equal(session.items.find(item => item.id === 'ru-0').fileMessage.name, 'a.txt');
  assert.equal(ids.filter(id => id === 'info-0').length, 1);
  // routeLabel preserved from saved userMessage or looked up via routeByTurnId for agentMessage.
  assert.equal(session.items.find(item => item.id === 'ra-5').routeLabel, 'Route 5');
});

test('Controller.stateItems reuses unchanged prefix and catches tail in-place edits and shared-revision edits', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-stateitems-'));
  const controller = new Controller(path.join(directory, 'sessions.json'), directory, new EventEmitter(), { cancel() {}, close() {}, jev: null });
  t.after(() => { clearTimeout(controller.timer); clearTimeout(controller.saveTimer); controller.store.closeJournal(); fs.rmSync(directory, { recursive: true, force: true }); });
  const items = Array.from({ length: 120 }, (_, i) => ({ id: 'm' + i, type: 'mcpToolCall', arguments: { command: 'echo ' + i }, status: 'completed' }));
  const session = { id: 's1', status: 'running', items, routes: [] };
  controller.data.sessions.push(session);
  const first = controller.stateItems(session, items);
  assert.equal(first[0].subject, 'echo 0');
  // Chat-scoped change + in-place edit on tail item: prefix [0..69] reuses exact mapped object references.
  items[119].status = 'failed';
  items.push({ id: 'm120', type: 'agentMessage', text: 'done' });
  controller.changed(session);
  const second = controller.stateItems(session, items);
  assert.equal(second[0], first[0], 'unchanged prefix reuses mapped object');
  assert.equal(second[69], first[69]);
  assert.equal(second[119].status, 'failed', 'tail in-place edit is reflected');
  assert.equal(second[120].text, 'done');
  // Shared-revision change catches an in-place edit on an older prefix item.
  items[5].status = 'failed';
  controller.changed();
  const third = controller.stateItems(session, items);
  assert.equal(third[5].status, 'failed');
  assert.notEqual(third[5], second[5]);
});

test('batchReports cache skips unchanged sessions and catches pushed items and in-place mutations', () => {
  const { batchReports, verification } = require('../src/job-reports.cjs');
  const batch = { id: 'b1', count: 2, dispatched: 2, error: null };
  const owner = { id: 'owner', agentId: 'main', items: [
    ...Array.from({ length: 100 }, (_, i) => ({ id: 'x' + i, type: 'agentMessage', text: 'x' + i })),
    { id: 'req', type: 'userMessage', hubBatch: batch },
  ] };
  const data = { sessions: [owner], assignments: [], names: { main: 'Hub', worker: 'W' }, budgets: {}, copies: {} };
  const r1 = batchReports(data);
  assert.equal(r1.b1.entries[0].state, 'needs-review');
  // Push a receipt and verify incremental scan picks it up.
  const receipt = { id: 'res1', type: 'agentResult', localOnly: true, deliveryId: 'j1', agentId: 'worker', agentName: 'W',
    ownerId: 'main', ownerName: 'Hub', status: 'completed', createdAt: 10, batch: { id: 'b1', index: 1 }, batchAttempt: 1,
    verification: verification(null), artifacts: [] };
  owner.items.push(receipt);
  const r2 = batchReports(data);
  assert.equal(r2.b1.entries[0].state, 'returned');
  assert.equal(r2.b1.summary, '1 returned, not verified · 1 need review');
  // In-place mutation of verification and hubBatch is reflected without array replacement.
  receipt.verification = { build: { status: 'passed', checks: [{ status: 'passed' }] }, launch: { status: 'not-verified', checks: [] }, gameplay: { status: 'not-verified', checks: [] }, test: { status: 'not-verified', checks: [] } };
  batch.count = 1;
  const r3 = batchReports(data);
  assert.equal(r3.b1.requested, 1);
  assert.equal(r3.b1.summary, '1 returned, checks passed');
});

test('Agents.snapshot caches idle controller snapshots and invalidates on state, limits, and waiting changes', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-agents-snap-cache-'));
  const primary = new Controller(path.join(directory, 'sessions.json'), directory, new EventEmitter(), { cancel() {}, close() {}, jev: null });
  const workerId = '11111111-1111-4111-8111-111111111111';
  primary.data.agents = [{ id: workerId, name: 'Worker', instructions: 'Help.', workspace: directory, access: 'read-only', mode: 'auto' }];
  const agents = new Agents(primary);
  t.after(() => {
    for (const c of agents.allControllers()) { clearTimeout(c.timer); clearTimeout(c.saveTimer); c.store.closeJournal(); }
    clearTimeout(agents.fleetTimer);
    agents.budgets.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const worker = agents.controller(workerId);
  let primaryCalls = 0, workerCalls = 0;
  const origPrimarySnap = primary.snapshot.bind(primary);
  const origWorkerSnap = worker.snapshot.bind(worker);
  primary.snapshot = () => { primaryCalls++; return origPrimarySnap(); };
  worker.snapshot = () => { workerCalls++; return origWorkerSnap(); };

  const s1 = agents.snapshot();
  assert.deepEqual([primaryCalls, workerCalls], [1, 1]);
  // Repeated snapshot with no changes hits the cache for both idle controllers.
  const s2 = agents.snapshot();
  assert.deepEqual([primaryCalls, workerCalls], [1, 1]);
  assert.equal(s2.agentStates[workerId], s1.agentStates[workerId]);
  // Changing worker alone invalidates only worker, leaving primary cached.
  worker.changed();
  const s3 = agents.snapshot();
  assert.deepEqual([primaryCalls, workerCalls], [1, 2]);
  // Adding a pending delegation targeting a primary session invalidates primary's waitingForAgents.
  const mainSession = primary.create();
  worker.data.sessions.push({ id: 'w-job', items: [], routes: [], delegation: { id: 'j1', source: mainSession.id, owner: mainSession.id, delivered: false } });
  const s4 = agents.snapshot();
  assert.ok(s4.agentStates.main.waitingForAgents.includes(mainSession.id));
  // Adding a provider limit on primary invalidates snapshots so providerLimits updates.
  primary.limits.mark('claude-cli', { until: Date.now() + 60000, reason: 'limit' });
  const s5 = agents.snapshot();
  assert.ok(s5.providerLimits['claude-cli']);
  assert.ok(s5.agentStates[workerId].providerLimits['claude-cli']);
});

test('review regressions: batchReports in-place hubBatch, snapshot cache 60s expiry, live budget mutation, and reply removing routes', t => {
  const { batchReports, verification } = require('../src/job-reports.cjs');
  const { stateStream, keepSessions } = require('../ui/agent-state.js');

  // 1) In-place hubBatch attached to an existing message on the SAME array (tail and earlier than tail).
  const msgTail = { id: 'u-tail', type: 'userMessage' };
  const msgOld = { id: 'u-old', type: 'userMessage' };
  const filler = Array.from({ length: 40 }, (_, i) => ({ id: 'f-' + i, type: 'agentMessage', text: 'x' }));
  const owner = { id: 'main-s', agentId: 'main', items: [msgOld, ...filler, msgTail] };
  const data = { sessions: [owner], assignments: [], names: { main: 'Hub' }, budgets: {}, copies: {} };
  assert.deepEqual(batchReports(data), {});
  msgTail.hubBatch = { id: 'b-tail', count: 1, dispatched: 1 };
  assert.ok(batchReports(data)['b-tail'], 'hubBatch attached in place at tail is detected');
  msgOld.hubBatch = { id: 'b-old', count: 1, dispatched: 1 };
  const activeAssignment = [{ session: { id: 'w-s', workspace: '/w', tasks: [] }, job: { id: 'j-old', state: 'running', delivered: false, originalRequest: { batch: { id: 'b-old', index: 1 } } }, agentId: 'w', needsInput: false, waiting: false }];
  assert.ok(batchReports({ ...data, assignments: activeAssignment })['b-old'], 'hubBatch attached in place before tail is detected via active candidate rescan');

  // 2) jobBudgets cache must not retain caller's live object (mutate live object, then pass fresh copy).
  const streamB = stateStream();
  const liveBudget = { id: 'b1', state: 'active', usage: { inputTokens: 1 } };
  let pageB = keepSessions(structuredClone(streamB.push({ agentStates: { main: { stateRevision: 1, sessions: [] } }, jobBudgets: { b1: liveBudget } })), null);
  liveBudget.usage.inputTokens = 2;
  const deltaB = streamB.push({ agentStates: { main: { stateRevision: 1, sessions: [] } }, jobBudgets: { b1: { id: 'b1', state: 'active', usage: { inputTokens: 2 } } } });
  assert.equal(deltaB.jobBudgets.b1?.usage.inputTokens, 2, 'mutating live source then passing fresh copy still emits delta');
  pageB = keepSessions(structuredClone(deltaB), pageB);
  assert.equal(pageB.jobBudgets.b1.usage.inputTokens, 2);

  // 3) Reply removing routes then push restoring original routes must converge on a page that applied the reply.
  const streamR = stateStream();
  const baseItems = [{ id: 'm1', type: 'agentMessage', text: 'hi' }];
  const routes = [{ messageId: 'm1', label: 'A' }];
  const fleetR = (rev, extra) => ({ agentStates: { main: { stateRevision: rev, sharedRevision: rev, sessions: [{ id: 'c', status: 'idle', items: baseItems, ...extra }] } } });
  let pageR = keepSessions(structuredClone(streamR.push(fleetR(1, { routes }))), null);
  pageR = keepSessions(structuredClone(streamR.push(fleetR(2, { routes }))), pageR);
  const replyRemoved = streamR.reply(fleetR(3, {}));
  pageR = keepSessions(structuredClone(replyRemoved), pageR);
  assert.equal(pageR.agentStates.main.sessions[0].routes, undefined);
  const pushRestored = streamR.push(fleetR(4, { routes }));
  pageR = keepSessions(structuredClone(pushRestored), pageR);
  assert.deepEqual(pageR.agentStates.main.sessions[0].routes, routes, 'restored routes reach page that applied reply');

  // 4) Agents.snapshot cache expires after 60 s so same-length unbumped item edits repair.
  t.mock.timers.enable({ apis: ['Date'], now: 100000 });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-agents-snap-exp-'));
  const primary = new Controller(path.join(directory, 'sessions.json'), directory, new EventEmitter(), { cancel() {}, close() {}, jev: null });
  const agents = new Agents(primary);
  t.after(() => {
    for (const c of agents.allControllers()) { clearTimeout(c.timer); clearTimeout(c.saveTimer); c.store.closeJournal(); }
    clearTimeout(agents.fleetTimer);
    agents.budgets.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const sess = primary.create();
  sess.items.push({ id: 'x1', type: 'agentMessage', text: 'before' });
  primary.changed();
  assert.equal(agents.snapshot().agentStates.main.sessions[0].items[0].text, 'before');
  sess.items[0] = { id: 'x1', type: 'agentMessage', text: 'after' };
  t.mock.timers.tick(61000);
  assert.equal(agents.snapshot().agentStates.main.sessions[0].items[0].text, 'after', '60 s cache expiry repairs unbumped same-length replacement');
});

test('FULL_STATE_MS repair pushes full chats while preserving active delta baselines, clearing replyTouched, and leaving idle chats at { mark }', t => {
  const { stateStream, trimFleet, acceptState, keepSessions, FULL_STATE_MS } = require('../ui/agent-state.js');
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const msg = (id, text) => ({ id, type: 'agentMessage', text });
  const makeFleet = (shared, own, activeItems, idleItems, extra = {}) => ({
    agentStates: {
      main: {
        stateRevision: Math.max(shared, own),
        sharedRevision: shared,
        chatRevisions: own ? { active: own } : {},
        sessions: [
          { id: 'active', status: 'running', items: activeItems, ...extra },
          { id: 'idle', status: 'idle', items: idleItems },
        ],
      },
    },
  });

  // 1) Direct trimFleet verification: unchanged active record is reused by reference, idle stays { mark }.
  const sent = new Map();
  const baseActive = [msg('a1', 'one'), msg('a2', 'two')];
  const baseIdle = [msg('i1', 'idle')];
  trimFleet(makeFleet(1, 0, baseActive, baseIdle), sent, false);
  assert.equal(sent.get('agentStates:main').get('active').texts, undefined);
  assert.equal(sent.get('agentStates:main').get('idle').texts, undefined);
  // First edit builds delta baseline on active only.
  const activeV2 = [msg('a1', 'one'), msg('a2', 'two+1')];
  trimFleet(makeFleet(1, 2, activeV2, baseIdle), sent, false);
  const activeRecordBefore = sent.get('agentStates:main').get('active');
  assert.ok(Array.isArray(activeRecordBefore.texts), 'active chat has delta baseline');
  assert.equal(sent.get('agentStates:main').get('idle').texts, undefined, 'idle chat stays at { mark }');
  // Unchanged full repair reuses active record by reference and leaves idle at { mark }.
  const directRepair = trimFleet(makeFleet(1, 2, activeV2, baseIdle), sent, true);
  assert.equal(directRepair.agentStates.main.sessions[0].itemsFrom, undefined, 'repair pushes full active chat');
  assert.equal(directRepair.agentStates.main.sessions[1].itemsFrom, undefined, 'repair pushes full idle chat');
  assert.equal(sent.get('agentStates:main').get('active'), activeRecordBefore, 'unchanged active chat reuses record without re-encoding');
  assert.equal(sent.get('agentStates:main').get('idle').texts, undefined, 'idle chat still has no texts after repair');

  // 2) End-to-end stateStream across unchanged repair, simultaneous-edit repair, and replyTouched repair.
  const stream = stateStream(), applied = {};
  let page = null;
  const apply = next => {
    next = structuredClone(next);
    if (!acceptState(next, applied)) return false;
    page = keepSessions(next, page);
    return !!page;
  };
  apply(stream.push(makeFleet(1, 0, baseActive, baseIdle)));
  apply(stream.push(makeFleet(1, 2, activeV2, baseIdle))); // builds delta baseline for active

  // Unchanged repair at FULL_STATE_MS.
  t.mock.timers.tick(FULL_STATE_MS);
  const repair1 = stream.push(makeFleet(1, 2, activeV2, baseIdle));
  assert.equal(repair1.agentStates.main.sessions[0].itemsFrom, undefined, 'repair1 sends full active chat');
  assert.equal(repair1.agentStates.main.sessions[0].items.length, 2);
  assert.equal(repair1.agentStates.main.sessions[1].itemsFrom, undefined, 'repair1 sends full idle chat');
  assert.ok(apply(repair1));

  // Very next streamed token on active must be a small delta, NOT a full resend.
  const activeV3 = [msg('a1', 'one'), msg('a2', 'two+2')];
  const afterRepair1 = stream.push(makeFleet(1, 3, activeV3, baseIdle));
  const delta1 = afterRepair1.agentStates.main.sessions[0];
  assert.equal(delta1.id, 'active');
  assert.equal(delta1.itemsFrom, 2, 'token right after repair sends a delta');
  assert.deepEqual(delta1.items.map(i => i.id), ['a2']);
  assert.ok(apply(afterRepair1));
  assert.equal(page.agentStates.main.sessions[0].items[1].text, 'two+2');

  // Repair with replyTouched + simultaneous change clears replyTouched and keeps delta baseline updated.
  const replyItems = [msg('a1', 'one'), msg('a2', 'two+2'), msg('a3', 'from-reply')];
  const reply = stream.reply(makeFleet(1, 4, replyItems, baseIdle, { pendingMessage: 'draft' }));
  assert.ok(apply(reply));
  const repairItems = [msg('a1', 'one'), msg('a2', 'two+2'), msg('a3', 'from-reply'), msg('a4', 'repair-token')];
  t.mock.timers.tick(FULL_STATE_MS);
  const repair2 = stream.push(makeFleet(1, 5, repairItems, baseIdle));
  assert.equal(repair2.agentStates.main.sessions[0].itemsFrom, undefined, 'repair2 sends full chat');
  assert.equal(repair2.agentStates.main.sessions[0].items.length, 4);
  assert.ok(apply(repair2));
  assert.equal('pendingMessage' in page.agentStates.main.sessions[0], false);

  // Immediately after repair2 with no further change, active is skipped (replyTouched was cleared!).
  const quiet = stream.push(makeFleet(1, 5, repairItems, baseIdle));
  assert.equal(quiet.agentStates.main.sessionsKept, true, 'replyTouched cleared on repair so unchanged push is skipped');

  // Next streamed token after repair2 still sends a delta (only a4), and first edit on idle goes whole.
  const activeV5 = [msg('a1', 'one'), msg('a2', 'two+2'), msg('a3', 'from-reply'), msg('a4', 'repair-token+1')];
  const afterRepair2 = stream.push(makeFleet(1, 6, activeV5, baseIdle));
  assert.equal(afterRepair2.agentStates.main.sessions[0].itemsFrom, 4, 'delta resumes immediately after changed/replyTouched repair');
  assert.deepEqual(afterRepair2.agentStates.main.sessions[0].items.map(i => i.id), ['a4']);
  assert.ok(apply(afterRepair2));
  assert.equal(page.agentStates.main.sessions[0].items[3].text, 'repair-token+1');

  const idleEdited = stream.push(makeFleet(7, 6, activeV5, [msg('i1', 'idle-edited')]));
  const sentIdle = idleEdited.agentStates.main.sessions.find(c => c.id === 'idle');
  assert.equal(sentIdle.itemsFrom, undefined, 'previously idle chat had only { mark } so its first edit goes whole');
});

test('Controller.stateSessionShell skips walking routes on archived sessions and restores routes when unarchived or busy', t => {
  t.mock.timers.enable({ apis: ['Date'], now: 10000 });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-shell-archived-'));
  const controller = new Controller(path.join(directory, 'sessions.json'), directory, new EventEmitter(), { cancel() {}, close() {}, jev: null });
  t.after(() => { clearTimeout(controller.timer); clearTimeout(controller.saveTimer); controller.store.closeJournal(); fs.rmSync(directory, { recursive: true, force: true }); });

  let routeElementReads = 0;
  const routes = new Array(2);
  Object.defineProperty(routes, 0, {
    enumerable: true,
    get() { routeElementReads++; return { messageId: 'm1', label: 'Route 1', url: 'data:image/png;base64,abc' }; },
  });
  Object.defineProperty(routes, 1, {
    enumerable: true,
    get() { routeElementReads++; return { messageId: 'm2', label: 'Route 2' }; },
  });

  const session = {
    id: 'arch-1',
    archived: true,
    items: [{ id: 'm1', type: 'agentMessage', text: 'hi' }],
    routes,
    tasks: [],
  };
  controller.data.sessions.push(session);

  // Archived snapshot omits routes and never walks routes elements through withoutImages.
  const snap1 = controller.snapshot();
  assert.deepEqual(snap1.sessions[0].routes, []);
  assert.deepEqual(snap1.sessions[0].items, []);
  assert.equal(routeElementReads, 0, 'archived snapshot does not walk session.routes');

  // Even after the 60 s sessionShellCache expires, archived session still skips walking routes.
  t.mock.timers.tick(61000);
  const snap2 = controller.snapshot();
  assert.deepEqual(snap2.sessions[0].routes, []);
  assert.equal(routeElementReads, 0, 'cache expiry rebuild for archived session still skips session.routes');

  // If the archived session becomes busy, archived flag flips to false and cache invalidates immediately.
  controller.busy = session.id;
  const snapBusy = controller.snapshot();
  assert.equal(snapBusy.sessions[0].routes.length, 2);
  assert.equal(snapBusy.sessions[0].routes[0].url, null, 'withoutImages strips inline images when active');
  assert.ok(routeElementReads > 0, 'busy session walks routes');

  // Returning to idle archived state immediately drops routes again without re-walking them.
  const readsBeforeIdle = routeElementReads;
  controller.busy = null;
  const snapIdleAgain = controller.snapshot();
  assert.deepEqual(snapIdleAgain.sessions[0].routes, []);
  assert.equal(routeElementReads, readsBeforeIdle, 'returning to archived state does not walk routes');

  // Unarchiving restores routes immediately without waiting for cache expiry.
  session.archived = false;
  const snapUnarchived = controller.snapshot();
  assert.equal(snapUnarchived.sessions[0].routes.length, 2);
  assert.equal(snapUnarchived.sessions[0].routes[0].label, 'Route 1');
  assert.equal(snapUnarchived.sessions[0].routes[0].url, null);
  assert.ok(routeElementReads > readsBeforeIdle, 'unarchived session walks and restores routes');
});
