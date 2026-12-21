const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Snapshots, MAX_FILE_BYTES } = require('../src/workspace/snapshots.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-snapshots-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'project');
  fs.mkdirSync(path.join(workspace, 'src'), { recursive: true });
  const write = (file, text) => { fs.mkdirSync(path.dirname(path.join(workspace, file)), { recursive: true }); fs.writeFileSync(path.join(workspace, file), text); };
  const read = file => fs.readFileSync(path.join(workspace, file), 'utf8');
  return { snapshots: new Snapshots(path.join(root, 'data', 'snapshots')), workspace, write, read, exists: file => fs.existsSync(path.join(workspace, file)) };
}

test('undo restores edited and deleted files byte for byte and removes added ones, outside the project repository', async t => {
  const { snapshots, workspace, write, read, exists } = fixture(t);
  execFileSync('git', ['init', '--quiet', workspace]);
  write('.gitignore', 'build/\n');
  write('src/a.txt', 'one\r\ntwo\r\n');
  write('src/gone.txt', 'keep me');
  write('build/out.txt', 'ignored');
  write('node_modules/x/index.js', 'left out');
  const before = await snapshots.checkpoint(workspace);
  write('src/a.txt', 'changed\n');
  fs.rmSync(path.join(workspace, 'src/gone.txt'));
  write('src/new.txt', 'added');
  write('build/out.txt', 'ignored, changed');
  const after = await snapshots.checkpoint(workspace);

  const preview = await snapshots.preview(workspace, before, after);
  assert.deepEqual(preview.files.map(file => `${file.status} ${file.path}`).sort(), ['added src/new.txt', 'deleted src/gone.txt', 'modified src/a.txt']);
  assert.deepEqual(preview.conflicts, []);

  const result = await snapshots.restore(workspace, before, after);
  assert.deepEqual(result.restored.sort(), ['src/a.txt', 'src/gone.txt']);
  assert.deepEqual(result.removed, ['src/new.txt']);
  assert.equal(read('src/a.txt'), 'one\r\ntwo\r\n', 'line endings are kept exactly');
  assert.equal(read('src/gone.txt'), 'keep me');
  assert.equal(exists('src/new.txt'), false);
  assert.equal(read('build/out.txt'), 'ignored, changed', 'ignored files are never touched');
  assert.equal(execFileSync('git', ['-C', workspace, 'status', '--porcelain']).toString().includes('??'), true);
  assert.throws(() => execFileSync('git', ['-C', workspace, 'rev-parse', '--verify', 'HEAD'], { stdio: 'ignore' }), 'the project repository gets no commit');
});

test('undo refuses, touching nothing, when a changed file was edited again after the turn', async t => {
  const { snapshots, workspace, write, read, exists } = fixture(t);
  write('a.txt', 'v1');
  const before = await snapshots.checkpoint(workspace);
  write('a.txt', 'v2'); write('b.txt', 'new');
  const after = await snapshots.checkpoint(workspace);
  write('a.txt', 'v3 by someone else');
  assert.deepEqual((await snapshots.preview(workspace, before, after)).conflicts, ['a.txt']);
  await assert.rejects(snapshots.restore(workspace, before, after), /changed again after that turn, so nothing was undone: a\.txt/);
  assert.equal(read('a.txt'), 'v3 by someone else');
  assert.equal(exists('b.txt'), true);
});

test('a new file over the size limit is left out of every snapshot', async t => {
  const { snapshots, workspace, write, exists } = fixture(t);
  write('small.txt', 'x');
  const before = await snapshots.checkpoint(workspace);
  write('big.bin', Buffer.alloc(MAX_FILE_BYTES + 1));
  const after = await snapshots.checkpoint(workspace);
  assert.deepEqual((await snapshots.preview(workspace, before, after)).files, []);
  await snapshots.restore(workspace, before, after);
  assert.equal(exists('big.bin'), true);
});

test('a first snapshot of too many files is refused before anything is stored, and a stale lock does not block the next', async t => {
  const { snapshots, workspace, write } = fixture(t);
  for (let i = 0; i < 6; i++) write(`f${i}.txt`, String(i));
  snapshots.maxNewFiles = 5;
  await assert.rejects(snapshots.checkpoint(workspace), /6 new files .* more than undo snapshots take \(5 files/);
  snapshots.maxNewFiles = 10;
  const repo = snapshots.repo(workspace);
  fs.writeFileSync(path.join(repo.gitDir, 'index.lock'), '');
  assert.match(await snapshots.checkpoint(workspace), /^[0-9a-f]{40}$/);
});

test('restore refuses to write through a symlinked parent directory outside the workspace', async t => {
  const { snapshots, workspace, write } = fixture(t);
  const outside = path.join(path.dirname(workspace), 'outside');
  fs.mkdirSync(outside, { recursive: true });
  write('linked/secret.txt', 'original');
  const before = await snapshots.checkpoint(workspace);
  fs.rmSync(path.join(workspace, 'linked'), { recursive: true, force: true });
  const after = await snapshots.checkpoint(workspace);
  // Replace deleted parent directory with a symlink/junction pointing outside the workspace before restore.
  fs.symlinkSync(outside, path.join(workspace, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  const result = await snapshots.restore(workspace, before, after);
  assert.deepEqual(result.restored, []);
  assert.deepEqual(result.skipped, ['linked/secret.txt']);
  assert.equal(fs.existsSync(path.join(outside, 'secret.txt')), false, 'outside directory stays untouched');
});

test('leaveOutLarge checks link size with lstatSync rather than following a symlink to a large file', async t => {
  const { snapshots, workspace, write } = fixture(t);
  const bigOutside = path.join(path.dirname(workspace), 'huge.bin');
  fs.writeFileSync(bigOutside, Buffer.alloc(MAX_FILE_BYTES + 1));
  write('small.txt', 'ok');
  let linked = false;
  try {
    fs.symlinkSync(bigOutside, path.join(workspace, 'ref.bin'), 'file');
    linked = true;
  } catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code)) return;
    throw error;
  }
  assert.equal(linked, true);
  await snapshots.checkpoint(workspace);
  const exclude = fs.readFileSync(path.join(snapshots.repo(workspace).gitDir, 'info', 'exclude'), 'utf8');
  assert.equal(exclude.includes('/ref.bin'), false, 'symlink pointing at a large file is not excluded by target size');
});

test('sessionChanges and sessionDiff report added, modified, deleted and binary files with accurate stats and safe paths', async t => {
  const { snapshots, workspace, write } = fixture(t);
  write('src/mod.txt', 'line 1\nline 2\nline 3\n');
  write('src/del.txt', 'old a\nold b\n');
  const from = await snapshots.checkpoint(workspace);

  assert.deepEqual(await snapshots.sessionChanges(workspace, from, from), { available: true, entries: [], truncated: false });

  write('src/mod.txt', 'line 1\nline two\nline 3\nline 4\n');
  fs.rmSync(path.join(workspace, 'src/del.txt'));
  write('src/add.txt', 'hello\nworld\n');
  write('src/pic.bin', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0x03]));
  const to = await snapshots.checkpoint(workspace);

  const changes = await snapshots.sessionChanges(workspace, from, to);
  assert.equal(changes.available, true);
  assert.equal(changes.truncated, false);
  const byPath = new Map(changes.entries.map(entry => [entry.path, entry]));
  assert.deepEqual(byPath.get('src/add.txt'), { path: 'src/add.txt', kind: 'session', status: 'A', added: 2, removed: 0, binary: false });
  assert.deepEqual(byPath.get('src/mod.txt'), { path: 'src/mod.txt', kind: 'session', status: 'M', added: 2, removed: 1, binary: false });
  assert.deepEqual(byPath.get('src/del.txt'), { path: 'src/del.txt', kind: 'session', status: 'D', added: 0, removed: 2, binary: false });
  assert.deepEqual(byPath.get('src/pic.bin'), { path: 'src/pic.bin', kind: 'session', status: 'A', added: null, removed: null, binary: true });

  const modDiff = await snapshots.sessionDiff(workspace, from, to, 'src\\mod.txt');
  assert.equal(modDiff.path, 'src/mod.txt');
  assert.equal(modDiff.absolutePath, fs.realpathSync(path.join(workspace, 'src/mod.txt')));
  assert.equal(modDiff.truncated, false);
  assert.match(modDiff.text, /-line 2/);
  assert.match(modDiff.text, /\+line two/);
  assert.match(modDiff.text, /\+line 4/);

  const delDiff = await snapshots.sessionDiff(workspace, from, to, 'src/del.txt');
  assert.equal(delDiff.path, 'src/del.txt');
  assert.equal(delDiff.absolutePath, null);
  assert.match(delDiff.text, /-old a/);

  const binDiff = await snapshots.sessionDiff(workspace, from, to, 'src/pic.bin');
  assert.equal(binDiff.path, 'src/pic.bin');
  assert.equal(binDiff.absolutePath, fs.realpathSync(path.join(workspace, 'src/pic.bin')));
  assert.match(binDiff.text, /Binary files|No textual diff/);

  // Symlinked parent directory escaping workspace yields absolutePath: null.
  const outside = path.join(path.dirname(workspace), 'outside-diff');
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
  fs.symlinkSync(outside, path.join(workspace, 'escaped'), process.platform === 'win32' ? 'junction' : 'dir');
  const escapedDiff = await snapshots.sessionDiff(workspace, from, to, 'escaped/secret.txt');
  assert.equal(escapedDiff.absolutePath, null);

  for (const bad of ['', null, 123, '.', './', path.resolve(workspace, 'src/mod.txt'), '.git/config', 'sub/.GIT/HEAD'])
    await assert.rejects(snapshots.sessionDiff(workspace, from, to, bad), /Choose a workspace file\./);
  for (const outsidePath of ['..', '../outside.txt', 'src/../../outside.txt'])
    await assert.rejects(snapshots.sessionDiff(workspace, from, to, outsidePath), /Path is outside the workspace\./);
});
