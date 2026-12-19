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
