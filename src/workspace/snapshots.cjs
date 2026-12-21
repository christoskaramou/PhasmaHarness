const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');

// Per-turn file snapshots for /undo (after FreeHand's snapshots.py, 2026-12-19). Each workspace has one private Git
// repository in Harness's data folder whose work tree is the workspace; a checkpoint stores the files as a tree there.
// Nothing is written to the project's own repository, index or branches. Files the workspace's .gitignore excludes,
// files over 1 MiB and rebuildable folders are left out, so they are never restored either. Git filters, line-ending
// conversion and fsmonitor are off: what is stored and restored are the exact bytes.

const TIMEOUT = 30000;
const MAX_FILE_BYTES = 1024 * 1024;
const DIFF_LIMIT = 128 * 1024;
const MAX_SESSION_CHANGES = 1000;
// A first snapshot larger than this is refused rather than started: a whole folder of projects (25,000 files, 1 GiB
// measured 2026-12-19) ran past the timeout and left 350 MB behind. Later snapshots add only new files.
const MAX_NEW_FILES = 10000, MAX_NEW_BYTES = 200 * 1024 * 1024;
const LEFT_OUT = ['node_modules/', '.venv/', 'venv/', '__pycache__/', '*.pyc', '.mypy_cache/', '.pytest_cache/', '.ruff_cache/', '.tox/', '.DS_Store'];
const GIT = ['-c', 'core.fsmonitor=false', '-c', 'core.quotePath=false', '-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false',
  '-c', 'core.longpaths=true', '-c', 'gc.auto=0'];
const NONE = '0'.repeat(40);
const queues = new Map(); // One Git operation at a time per snapshot repository: bots in one workspace share it.

// Without inherited GIT_DIR, GIT_INDEX_FILE and the like, which would point these commands at another repository.
function cleanEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
}

function scopedSnapshotPath(root, relative) {
  if (typeof relative !== 'string' || !relative || relative.includes('\0') || path.isAbsolute(relative) || /^[a-zA-Z]:/.test(relative))
    throw new Error('Choose a workspace file.');
  const normalized = relative.replace(/\\/g, '/');
  if (path.isAbsolute(normalized) || normalized.toLowerCase().split('/').includes('.git'))
    throw new Error('Choose a workspace file.');
  const filename = path.resolve(root, normalized);
  const rel = path.relative(root, filename);
  if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel))
    throw new Error('Path is outside the workspace.');
  if (!rel || rel.toLowerCase().split(/[\\/]/).includes('.git'))
    throw new Error('Choose a workspace file.');
  return rel.replace(/\\/g, '/');
}

// True if any existing segment between root and full (inclusive) is a symbolic link, or any existing parent is not a directory.
function hasSymlinkPath(root, full) {
  const rel = path.relative(root, full);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return true;
  const parts = rel.split(path.sep);
  let cursor = root;
  for (let i = 0; i < parts.length; i++) {
    cursor = path.join(cursor, parts[i]);
    let stat;
    try { stat = fs.lstatSync(cursor); } catch { return false; }
    if (stat.isSymbolicLink()) return true;
    if (i < parts.length - 1 && !stat.isDirectory()) return true;
  }
  return false;
}

class Snapshots {
  constructor(directory) {
    this.directory = directory;
  }

  repo(workspace) {
    const root = fs.realpathSync(workspace);
    const identity = process.platform === 'win32' ? root.toLowerCase() : root;
    return { root, gitDir: path.join(this.directory, createHash('sha256').update(identity).digest('hex').slice(0, 20) + '.git') };
  }

  git({ root, gitDir }, args, { input, buffer = false } = {}) {
    return new Promise((resolve, reject) => {
      const subcommand = args.find(arg => !arg.startsWith('-')) || args[0];
      const child = execFile('git', ['--git-dir', gitDir, '--work-tree', root, ...GIT, ...args], {
        cwd: root, windowsHide: true, timeout: TIMEOUT, maxBuffer: 256 * 1024 * 1024, encoding: buffer ? 'buffer' : 'utf8',
        env: { ...cleanEnv(), GIT_TERMINAL_PROMPT: '0' },
      }, (error, stdout, stderr) => error ? reject(Object.assign(error, { message: `git ${subcommand}: ${String(stderr || error.message).trim().slice(0, 300)}` })) : resolve(stdout));
      if (input !== undefined) child.stdin.end(input);
    });
  }

  serial(gitDir, work) {
    const next = (queues.get(gitDir) || Promise.resolve()).then(work, work);
    const tail = next.then(() => {}, () => {});
    queues.set(gitDir, tail);
    tail.then(() => { if (queues.get(gitDir) === tail) queues.delete(gitDir); });
    return next;
  }

  async ensure(repo) {
    if (fs.existsSync(path.join(repo.gitDir, 'HEAD'))) return;
    fs.mkdirSync(this.directory, { recursive: true });
    await new Promise((resolve, reject) => execFile('git', ['init', '--bare', '--quiet', repo.gitDir], { windowsHide: true, timeout: TIMEOUT, env: cleanEnv() },
      error => error ? reject(error) : resolve()));
    fs.mkdirSync(path.join(repo.gitDir, 'info'), { recursive: true });
    fs.writeFileSync(path.join(repo.gitDir, 'info', 'exclude'), LEFT_OUT.join('\n') + '\n');
    // The highest-precedence attributes: no clean/smudge filter (LFS), line-ending or encoding conversion.
    fs.writeFileSync(path.join(repo.gitDir, 'info', 'attributes'), '* -text -filter -ident -working-tree-encoding\n');
  }

  // A new file over the size limit is left out for good, so a later undo never takes it for a file the turn added.
  // Throws, adding nothing, when the new files are more than a snapshot takes.
  async leaveOutLarge(repo) {
    const fresh = (await this.git(repo, ['ls-files', '-z', '--others', '--exclude-standard'])).split('\0').filter(Boolean);
    const large = [];
    let files = 0, bytes = 0;
    for (const file of fresh) {
      let size;
      try { size = fs.lstatSync(path.join(repo.root, file)).size; } catch { continue; }
      if (size > MAX_FILE_BYTES) large.push(file);
      else { files++; bytes += size; }
    }
    if (files > (this.maxNewFiles ?? MAX_NEW_FILES) || bytes > MAX_NEW_BYTES)
      throw new Error(`This workspace has ${files.toLocaleString('en-US')} new files (${Math.round(bytes / 1048576)} MB) that are not ignored, more than undo snapshots take (${(this.maxNewFiles ?? MAX_NEW_FILES).toLocaleString('en-US')} files or ${MAX_NEW_BYTES / 1048576} MB). Open a project folder, or ignore its generated files in .gitignore.`);
    if (large.length) fs.appendFileSync(path.join(repo.gitDir, 'info', 'exclude'), large.map(file => '/' + file.replace(/[\\*?[\]!# ]/g, '\\$&')).join('\n') + '\n');
  }

  // The workspace's files now, as a tree id; throws when Git is missing or fails.
  checkpoint(workspace) {
    const repo = this.repo(workspace);
    return this.serial(repo.gitDir, async () => {
      await this.ensure(repo);
      // Only Harness uses this repository, one operation at a time, so a lock left here is from a killed (timed-out) run.
      fs.rmSync(path.join(repo.gitDir, 'index.lock'), { force: true });
      await this.leaveOutLarge(repo);
      await this.git(repo, ['add', '--all', '--ignore-errors', '--', '.']).catch(error => { if (!/ignore-errors|unable to (index|read)/i.test(error.message)) throw error; });
      return (await this.git(repo, ['write-tree'])).trim();
    });
  }

  // What changed from one tree to the other: { path, before, after, mode } with blob ids (NONE where absent).
  async changes(repo, from, to) {
    const parts = (await this.git(repo, ['diff-tree', '-r', '-z', '--no-renames', from, to])).split('\0');
    const changes = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const [beforeMode, afterMode, before, after] = parts[i].slice(1).split(' ');
      if (!parts[i].startsWith(':')) break;
      changes.push({ path: parts[i + 1], beforeMode, afterMode, before, after });
    }
    return changes;
  }

  // Changed files whose current content is no longer what the turn left (a later edit by anyone).
  async conflicts(repo, changes) {
    const conflicts = [], hashed = [];
    for (const change of changes) {
      let stat = null;
      try { stat = fs.lstatSync(path.join(repo.root, change.path)); } catch { /* absent */ }
      if (!stat) { if (change.after !== NONE) conflicts.push(change.path); continue; }
      if (change.after === NONE || !stat.isFile() || change.afterMode === '120000') { conflicts.push(change.path); continue; }
      hashed.push(change);
    }
    if (hashed.length) {
      const ids = (await this.git(repo, ['hash-object', '--no-filters', '--stdin-paths'], { input: hashed.map(change => change.path).join('\n') + '\n' })).trim().split(/\r?\n/);
      hashed.forEach((change, index) => { if (ids[index] !== change.after) conflicts.push(change.path); });
    }
    return conflicts;
  }

  // The files a turn changed and those changed again since; nothing is touched.
  preview(workspace, before, after) {
    const repo = this.repo(workspace);
    return this.serial(repo.gitDir, async () => {
      const changes = await this.changes(repo, before, after);
      return { files: changes.map(change => ({ path: change.path, status: change.before === NONE ? 'added' : change.after === NONE ? 'deleted' : 'modified' })),
        conflicts: await this.conflicts(repo, changes) };
    });
  }

  // Puts back what the turn changed: files it edited or deleted get their earlier bytes, files it added are removed.
  // Refuses, touching nothing, when any of them changed again since the turn ended.
  restore(workspace, before, after) {
    const repo = this.repo(workspace);
    return this.serial(repo.gitDir, async () => {
      const changes = await this.changes(repo, before, after);
      const conflicts = await this.conflicts(repo, changes);
      if (conflicts.length) throw Object.assign(new Error(`These files changed again after that turn, so nothing was undone: ${conflicts.slice(0, 10).join(', ')}${conflicts.length > 10 ? ` and ${conflicts.length - 10} more` : ''}.`), { conflicts });
      const restored = [], removed = [], skipped = [];
      for (const change of changes) {
        const full = path.resolve(repo.root, change.path);
        const rel = path.relative(repo.root, full);
        if (rel.startsWith('..') || path.isAbsolute(rel) || hasSymlinkPath(repo.root, full)) { skipped.push(change.path); continue; }
        if (change.before === NONE) { fs.rmSync(full, { force: true }); removed.push(change.path); continue; }
        if (change.beforeMode === '120000' || change.beforeMode === '160000') { skipped.push(change.path); continue; }
        const bytes = await this.git(repo, ['cat-file', 'blob', change.before], { buffer: true });
        const parent = path.dirname(full);
        fs.mkdirSync(parent, { recursive: true });
        const realParent = fs.realpathSync(parent);
        const parentRel = path.relative(repo.root, realParent);
        if (parentRel.startsWith('..') || path.isAbsolute(parentRel)) { skipped.push(change.path); continue; }
        fs.writeFileSync(full, bytes);
        if (process.platform !== 'win32') fs.chmodSync(full, change.beforeMode === '100755' ? 0o755 : 0o644);
        restored.push(change.path);
      }
      return { restored, removed, skipped };
    });
  }

  // Files changed between two snapshot trees with per-file numstat counts; read-only.
  sessionChanges(workspace, from, to) {
    const repo = this.repo(workspace);
    return this.serial(repo.gitDir, async () => {
      if (!from || !to || from === to) return { available: true, entries: [], truncated: false };
      const changes = await this.changes(repo, from, to);
      const rawStats = (await this.git(repo, ['diff-tree', '-r', '-z', '--numstat', '--no-renames', from, to])).split('\0').filter(Boolean);
      const stats = new Map();
      for (const entry of rawStats) {
        const firstTab = entry.indexOf('\t');
        const secondTab = firstTab === -1 ? -1 : entry.indexOf('\t', firstTab + 1);
        if (firstTab === -1 || secondTab === -1) continue;
        const addedRaw = entry.slice(0, firstTab);
        const removedRaw = entry.slice(firstTab + 1, secondTab);
        const filePath = entry.slice(secondTab + 1).replace(/\\/g, '/');
        const binary = addedRaw === '-' || removedRaw === '-';
        stats.set(filePath, binary ? { added: null, removed: null, binary: true } : { added: Number(addedRaw), removed: Number(removedRaw), binary: false });
      }
      const entries = changes.slice(0, MAX_SESSION_CHANGES).map(change => {
        const normalizedPath = change.path.replace(/\\/g, '/');
        const stat = stats.get(normalizedPath) || { added: 0, removed: 0, binary: false };
        return {
          path: normalizedPath,
          kind: 'session',
          status: change.before === NONE ? 'A' : change.after === NONE ? 'D' : 'M',
          added: stat.added,
          removed: stat.removed,
          binary: stat.binary,
        };
      });
      return { available: true, entries, truncated: changes.length > MAX_SESSION_CHANGES };
    });
  }

  // Unified diff for a single workspace file between two snapshot trees; read-only.
  sessionDiff(workspace, from, to, relative) {
    const repo = this.repo(workspace);
    return this.serial(repo.gitDir, async () => {
      const normalizedPath = scopedSnapshotPath(repo.root, relative);
      const text = await this.git(repo, ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', from, to, '--', normalizedPath]);
      let absolutePath = null;
      const full = path.resolve(repo.root, normalizedPath);
      try {
        const actual = fs.realpathSync(full);
        const rel = path.relative(repo.root, actual);
        const inside = !!rel && rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)
          && !rel.toLowerCase().split(/[\\/]/).includes('.git');
        if (inside && fs.statSync(actual).isFile()) absolutePath = actual;
      } catch { /* deleted or inaccessible */ }
      return {
        path: normalizedPath,
        absolutePath,
        text: text.slice(0, DIFF_LIMIT) || 'No textual diff (possibly a binary file).',
        truncated: text.length > DIFF_LIMIT,
      };
    });
  }
}

module.exports = { Snapshots, MAX_FILE_BYTES };
