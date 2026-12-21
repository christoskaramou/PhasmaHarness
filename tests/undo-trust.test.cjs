const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const undo = require('../src/controller/undo.cjs');
const trust = require('../src/controller/trust.cjs');

// The controller methods on a minimal controller: one chat in a temporary workspace.
function controller(t, access = 'workspace-write') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-undo-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'project');
  fs.mkdirSync(workspace);
  const session = { id: 's1', workspace, access, items: [{ id: 'm1', type: 'userMessage', content: [{ type: 'text', text: 'Edit the notes.' }] }] };
  const warnings = [];
  const self = Object.assign(Object.create({ ...undo, ...trust }), {
    filename: path.join(root, 'data', 'sessions.json'), data: { settings: { workspace }, sessions: [session] },
    busy: null, activeTurns: new Map(), fileSnapshots: true, log: { warn: (message, fields) => warnings.push([message, fields]) },
    save() {}, changed() {}, session: id => { assert.equal(id, 's1'); return session; },
  });
  return { self, session, workspace, warnings, file: name => path.join(workspace, name) };
}

const settle = self => Promise.all([...(self.snapshotsPending?.values() || [])]);

test('a turn with write access can be undone once, and the bot hears about it on its next turn', async t => {
  const { self, session, file } = controller(t);
  fs.writeFileSync(file('notes.txt'), 'before');
  await self.turnCheckpoint(session, 'm1', null);
  fs.writeFileSync(file('notes.txt'), 'after'); fs.writeFileSync(file('added.txt'), 'new');
  self.turnEndCheckpoint(session, 'm1');
  await settle(self);

  const preview = await self.previewUndo('s1');
  assert.equal(preview.message, 'Edit the notes.');
  assert.deepEqual(preview.files.map(item => item.path).sort(), ['added.txt', 'notes.txt']);
  self.busy = 's1';
  await assert.rejects(self.undoTurn('s1', preview.snapshotId), /Wait for this chat's turn to finish/);
  self.busy = null;
  await self.undoTurn('s1', preview.snapshotId);
  assert.equal(fs.readFileSync(file('notes.txt'), 'utf8'), 'before');
  assert.equal(fs.existsSync(file('added.txt')), false);
  assert.match(session.items.at(-1).text, /Undid the file changes of a turn: restored notes\.txt; removed added\.txt\./);
  assert.match(self.takeUndoNote(session), /the user undid the file changes of one of your earlier turns/);
  assert.equal(self.takeUndoNote(session), '', 'the bot is told once');
  await assert.rejects(self.previewUndo('s1'), /No file changes from this chat can be undone/);
});

test('read-only turns take no snapshot, and a failed snapshot is named when undo is asked for', async t => {
  const readOnly = controller(t, 'read-only');
  await readOnly.self.turnCheckpoint(readOnly.session, 'm1', null);
  assert.equal(readOnly.session.snapshots, undefined);

  const { self, session } = controller(t);
  session.workspace = path.join(session.workspace, 'missing');
  await self.turnCheckpoint(session, 'm1', null);
  await assert.rejects(self.previewUndo('s1'), /The latest snapshot failed: /);
});

test('folders Harness already used stay trusted; a new folder is trusted only from its notice', async t => {
  const { self, session, workspace } = controller(t);
  assert.equal(self.workspaceTrusted(workspace), true, 'existing folders are trusted on the first run');
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-untrusted-'));
  t.after(() => fs.rmSync(other, { recursive: true, force: true }));
  assert.equal(self.workspaceTrusted(other), false);
  session.workspace = other;
  self.untrustedNotice(session); self.untrustedNotice(session);
  const notices = session.items.filter(item => item.workspaceTrust);
  assert.equal(notices.length, 1, 'one notice per folder');
  assert.match(notices[0].text, /is not a trusted folder, so Harness did not pass its AGENTS\.md/);
  self.trustWorkspace('s1', notices[0].id);
  assert.equal(self.workspaceTrusted(other), true);
  assert.ok(notices[0].trustedAt);
});

test('sessionChanges tracks multi-turn net diffs and preserves sessionBaseline past 20 trimmed turns', async t => {
  const { self, session, file } = controller(t);
  fs.writeFileSync(file('base.txt'), 'v0\n');
  fs.writeFileSync(file('counter.txt'), '0\n');

  // Turn 1 changes base.txt and creates early.txt.
  await self.turnCheckpoint(session, 'm1', null);
  const initialTree = session.sessionBaseline.tree;
  fs.writeFileSync(file('base.txt'), 'v1\n');
  fs.writeFileSync(file('early.txt'), 'from turn 1\n');
  self.turnEndCheckpoint(session, 'm1');
  await settle(self);

  // 21 more turns trim session.snapshots past KEPT (20), while sessionBaseline keeps turn 1's baseline.
  for (let i = 2; i <= 22; i++) {
    await self.turnCheckpoint(session, `m${i}`, null);
    fs.writeFileSync(file('counter.txt'), `${i}\n`);
    self.turnEndCheckpoint(session, `m${i}`);
    await settle(self);
  }
  assert.equal(session.snapshots.length, 20);
  assert.equal(session.sessionBaseline.tree, initialTree);

  const result = await self.sessionChanges('s1');
  assert.equal(result.available, true);
  assert.equal(result.source, 'snapshots');
  assert.deepEqual(result.entries.map(e => `${e.status} ${e.path}`).sort(), ['A early.txt', 'M base.txt', 'M counter.txt']);

  const diff = await self.sessionChangeDiff('s1', 'counter.txt');
  assert.match(diff.text, /-0/);
  assert.match(diff.text, /\+22/);
});

test('sessionChanges falls back to snapshots[0].before for pre-existing sessions without sessionBaseline', async t => {
  const { self, session, file } = controller(t);
  fs.writeFileSync(file('legacy.txt'), 'before\n');
  await self.turnCheckpoint(session, 'm1', null);
  fs.writeFileSync(file('legacy.txt'), 'after\n');
  self.turnEndCheckpoint(session, 'm1');
  await settle(self);

  delete session.sessionBaseline;
  const result = await self.sessionChanges('s1');
  assert.equal(result.available, true);
  assert.equal(result.source, 'snapshots');
  assert.deepEqual(result.entries.map(e => [e.path, e.status, e.added, e.removed]), [['legacy.txt', 'M', 1, 1]]);
});

test('sessionChanges excludes undone turns and reports 0 entries when all turns are undone', async t => {
  const { self, session, file } = controller(t);
  fs.writeFileSync(file('a.txt'), 'start\n');

  await self.turnCheckpoint(session, 'm1', null);
  fs.writeFileSync(file('a.txt'), 'turn1\n');
  self.turnEndCheckpoint(session, 'm1');
  await settle(self);

  await self.turnCheckpoint(session, 'm2', null);
  fs.writeFileSync(file('b.txt'), 'turn2\n');
  self.turnEndCheckpoint(session, 'm2');
  await settle(self);

  // Undo turn 2: net session changes still include turn 1 only.
  const preview2 = await self.previewUndo('s1');
  await self.undoTurn('s1', preview2.snapshotId);
  const afterUndo2 = await self.sessionChanges('s1');
  assert.equal(afterUndo2.available, true);
  assert.equal(afterUndo2.source, 'snapshots');
  assert.deepEqual(afterUndo2.entries.map(e => e.path), ['a.txt']);

  // Undo turn 1 as well: all turns undone -> 0 net changes.
  const preview1 = await self.previewUndo('s1');
  await self.undoTurn('s1', preview1.snapshotId);
  const afterUndoAll = await self.sessionChanges('s1');
  assert.deepEqual(afterUndoAll, { available: true, source: 'snapshots', entries: [], truncated: false });
});

test('sessionChanges stays empty after change turn -> no-change turn -> undo, and reflects post-turn edits', async t => {
  const { self, session, file } = controller(t);
  fs.writeFileSync(file('a.txt'), 'start\n');

  // Turn 1 edits a.txt
  await self.turnCheckpoint(session, 'm1', null);
  fs.writeFileSync(file('a.txt'), 'turn1\n');
  self.turnEndCheckpoint(session, 'm1');
  await settle(self);

  // Turn 2 is a question-only turn that changes nothing
  await self.turnCheckpoint(session, 'm2', null);
  self.turnEndCheckpoint(session, 'm2');
  await settle(self);

  // Undo reverts turn 1 even though turn 2 is not marked undoneAt
  const preview = await self.previewUndo('s1');
  await self.undoTurn('s1', preview.snapshotId);
  assert.equal(fs.readFileSync(file('a.txt'), 'utf8'), 'start\n');
  assert.deepEqual(await self.sessionChanges('s1'), { available: true, source: 'snapshots', entries: [], truncated: false });

  // Post-turn edit in the workspace is also picked up on the next Session refresh
  fs.writeFileSync(file('post.txt'), 'after\n');
  const afterManual = await self.sessionChanges('s1');
  assert.deepEqual(afterManual.entries.map(e => [e.path, e.status]), [['post.txt', 'A']]);
});

test('sessionChanges captures live workspace diffs during an in-progress or interrupted turn', async t => {
  const { self, session, file } = controller(t);
  fs.writeFileSync(file('wip.txt'), 'initial\n');

  await self.turnCheckpoint(session, 'm1', null);
  fs.writeFileSync(file('wip.txt'), 'edited mid-turn\n');
  // Turn has no `after` yet (in-progress or interrupted).
  const live = await self.sessionChanges('s1');
  assert.equal(live.available, true);
  assert.equal(live.source, 'snapshots');
  assert.deepEqual(live.entries.map(e => [e.path, e.status]), [['wip.txt', 'M']]);
  const diff = await self.sessionChangeDiff('s1', 'wip.txt');
  assert.match(diff.text, /\+edited mid-turn/);

  // Complete turn 1, then simulate an active turn (busy) writing another file.
  self.turnEndCheckpoint(session, 'm1');
  await settle(self);
  self.busy = 's1';
  fs.writeFileSync(file('streaming.txt'), 'live\n');
  const busyLive = await self.sessionChanges('s1');
  assert.deepEqual(busyLive.entries.map(e => e.path).sort(), ['streaming.txt', 'wip.txt']);
  self.busy = null;
});

test('read-only sessions without snapshots report unavailable, and browseWorkspace routes session actions', async t => {
  const readOnly = controller(t, 'read-only');
  await readOnly.self.turnCheckpoint(readOnly.session, 'm1', null);
  assert.deepEqual(await readOnly.self.sessionChanges('s1'), { available: false, source: 'none', entries: [], note: '' });
  await assert.rejects(readOnly.self.sessionChangeDiff('s1', 'any.txt'), /No workspace snapshot is available for this session\./);

  const { registerRunnerCommands } = require('../src/runner-commands.cjs');
  const commands = new Map(), calls = [];
  const owner = {
    sessionChanges: id => { calls.push(['session', id]); return { available: true, source: 'snapshots', entries: [] }; },
    sessionChangeDiff: (id, rel) => { calls.push(['sessionDiff', id, rel]); return { path: rel, absolutePath: null, text: '', truncated: false }; },
  };
  registerRunnerCommands((name, handler) => commands.set(name, handler), {
    runner: { agents: { closing: false, owner: () => owner }, controller: {}, updater: { state: { status: 'idle' } } },
  });
  assert.deepEqual(await commands.get('browseWorkspace')('', 'session'), { available: false, source: 'none', entries: [] });
  assert.deepEqual(await commands.get('browseWorkspace')('s1', 'session'), { available: true, source: 'snapshots', entries: [] });
  assert.deepEqual(await commands.get('browseWorkspace')('s1', 'sessionDiff', 'a.txt'), { path: 'a.txt', absolutePath: null, text: '', truncated: false });
  assert.deepEqual(calls, [['session', 's1'], ['sessionDiff', 's1', 'a.txt']]);
});
