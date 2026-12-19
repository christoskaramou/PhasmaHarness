const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { Snapshots } = require('../workspace/snapshots.cjs');
const { accessMode } = require('./shared.cjs');

const KEPT = 20; // Snapshot records per chat; the newest are kept.

// /undo (after FreeHand's per-turn snapshots, 2026-12-19): each message turn that can write files records the workspace
// before it (send) and after it (finishTurn) in the workspace's private snapshot repository (workspace/snapshots.cjs).
// Undo puts back the files that chat's latest changing turn changed, only while none of them changed again since.
module.exports = {
  snapshotStore() {
    const owner = this.agents?.primary || this;
    return owner.snapshotRepository ||= new Snapshots(path.join(path.dirname(owner.filename), 'snapshots'));
  },

  // Never rejects: a failed snapshot only means this turn cannot be undone. Off under node --test (git processes in a
  // test's temporary folder keep it from being deleted on Windows) unless a test sets fileSnapshots.
  async turnCheckpoint(session, messageId, task) {
    try {
      if (!(this.fileSnapshots ?? !process.env.NODE_TEST_CONTEXT)) return;
      if (!session.workspace || accessMode(session.agentReplyCancelledActive ? 'read-only' : task?.access || session.access).id === 'read-only') return;
      const before = await this.snapshotStore().checkpoint(session.workspace);
      const records = session.snapshots ||= [];
      records.push({ id: randomUUID(), messageId, workspace: session.workspace, before, at: Date.now() });
      if (records.length > KEPT) records.splice(0, records.length - KEPT);
      delete session.snapshotError;
    } catch (error) {
      session.snapshotError = String(error.message).slice(0, 400);
      this.log.warn('File snapshot before a turn failed; that turn cannot be undone', { session: session.id, error: String(error.message).slice(0, 300) });
    }
  },

  turnEndCheckpoint(session, messageId) {
    const record = (session.snapshots || []).findLast(item => item.messageId === messageId && !item.after);
    if (!record) return;
    const done = this.snapshotStore().checkpoint(record.workspace).then(after => {
      record.after = after;
      record.changed = after !== record.before;
    }, error => this.log.warn('File snapshot after a turn failed; that turn cannot be undone', { session: session.id, error: String(error.message).slice(0, 300) }))
      .finally(() => { this.snapshotsPending.delete(record.id); this.save(); this.changed(); });
    (this.snapshotsPending ||= new Map()).set(record.id, done);
  },

  async undoTarget(session) {
    if (this.busy === session.id || this.activeTurns?.has(session.id))
      throw new Error('Wait for this chat\'s turn to finish, or stop it, before undoing its file changes.');
    await Promise.all([...(this.snapshotsPending?.values() || [])]);
    const record = (session.snapshots || []).findLast(item => item.changed && !item.undoneAt);
    if (!record)
      throw new Error('No file changes from this chat can be undone. Harness snapshots turns that run with Workspace or Full access.' +
        (session.snapshotError ? ` The latest snapshot failed: ${session.snapshotError}` : ''));
    return record;
  },

  // The latest changing turn's files and any changed again since; nothing is touched.
  async previewUndo(id) {
    const session = this.session(id), record = await this.undoTarget(session);
    const message = session.items.find(item => item.id === record.messageId || item.clientId === record.messageId);
    const text = (message?.content || []).filter(part => part.type === 'text').map(part => part.text).join(' ').trim().replace(/\s+/g, ' ');
    return { snapshotId: record.id, at: record.at, message: text.slice(0, 120), ...(await this.snapshotStore().preview(record.workspace, record.before, record.after)) };
  },

  async undoTurn(id, snapshotId) {
    const session = this.session(id), record = await this.undoTarget(session);
    if (record.id !== snapshotId) throw new Error('The chat changed since the preview. Run /undo again.');
    const result = await this.snapshotStore().restore(record.workspace, record.before, record.after);
    record.undoneAt = Date.now();
    const list = files => files.slice(0, 20).join(', ') + (files.length > 20 ? ` and ${files.length - 20} more` : '');
    const parts = [result.restored.length ? `restored ${list(result.restored)}` : '', result.removed.length ? `removed ${list(result.removed)}` : '',
      result.skipped.length ? `left links and nested repositories as they are: ${list(result.skipped)}` : ''].filter(Boolean);
    session.items.push({ id: randomUUID(), type: 'notice', localOnly: true, createdAt: Date.now(), text: `Undid the file changes of a turn: ${parts.join('; ')}.` });
    // The bot is told on its next turn, so it does not rely on the contents it wrote.
    session.undoNote = `[Harness: the user undid the file changes of one of your earlier turns (${parts.join('; ')}). Read those files again before relying on what you wrote.]\n\n`;
    this.save(); this.changed();
    return result;
  },

  takeUndoNote(session) {
    const note = session.undoNote || '';
    if (note) delete session.undoNote;
    return note;
  },
};
