const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

// Folder trust (after FreeHand's trusted folders, 2026-12-19): Harness passes a workspace's AGENTS.md to a bot
// (workspace/project-instructions.cjs, for bots that do not read it themselves) only once the user trusted that folder,
// so a cloned project cannot steer a bot before the user has looked at it. The first run with folder trust trusts every
// folder Harness already works in. Codex, Cursor, Antigravity, DeepSeek and Claude Code read the project's own rule
// files under their own rules; this does not change that.

function trustKey(workspace) {
  const root = fs.realpathSync(workspace);
  return process.platform === 'win32' ? root.toLowerCase() : root;
}

module.exports = {
  trustOwner() {
    const owner = this.agents?.primary || this;
    if (!owner.data.workspaceTrust) {
      const controllers = [owner, ...(this.agents?.controllers?.values() || [])].filter(controller => controller?.data);
      owner.data.workspaceTrust = {};
      for (const folder of new Set(controllers.flatMap(controller => [controller.data.settings?.workspace, ...(controller.data.sessions || []).map(session => session.workspace)]))) {
        try { if (folder) owner.data.workspaceTrust[trustKey(folder)] = { at: Date.now(), seeded: true }; } catch { /* a folder that no longer exists */ }
      }
      owner.save();
    }
    return owner;
  },

  workspaceTrusted(workspace) {
    try { return !!this.trustOwner().data.workspaceTrust[trustKey(workspace)]; }
    catch { return false; }
  },

  // A line in the chat, once per folder, saying what Harness held back and offering to trust the folder.
  untrustedNotice(session) {
    let key;
    try { key = trustKey(session.workspace); } catch { return; }
    if (session.items.some(item => item.workspaceTrust === key && !item.trustedAt)) return;
    session.items.push({ id: randomUUID(), type: 'notice', localOnly: true, createdAt: Date.now(), workspaceTrust: key,
      text: `${path.basename(session.workspace)} is not a trusted folder, so Harness did not pass its AGENTS.md to the bot. Trust it once you have checked its rule files.` });
    this.changed();
  },

  trustWorkspace(id, itemId) {
    const session = this.session(id), item = session.items.find(item => item.id === itemId && item.workspaceTrust);
    if (!item) throw new Error('This folder notice is no longer available.');
    const owner = this.trustOwner();
    owner.data.workspaceTrust[item.workspaceTrust] = { at: Date.now() };
    item.trustedAt = Date.now();
    item.text = `${path.basename(session.workspace)} is trusted: Harness passes its AGENTS.md from the next turn on.`;
    owner.save(); if (owner !== this) this.save();
    this.changed();
  },
};
