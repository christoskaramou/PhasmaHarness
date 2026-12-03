// Finds and stops every process a local check (or any worker the app started) started, including detached or
// reparented descendants. Linux: an inherited environment tag, found in /proc/<pid>/environ. Windows: each worker's own
// job object (see jobs) plus orphans keeping ParentProcessId, so a tree recorded while the process runs (plus a final
// snapshot) links detached children back to it.
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFile, spawn, spawnSync, ChildProcess } = require('node:child_process');
const { EventEmitter } = require('node:events');

const TAG = 'PHASMA_HARNESS_CHECK';
// Every worker process this app run starts carries OWNER=<run>/<n>; see spawnOwned.
const OWNER = 'PHASMA_HARNESS_OWNER';
const RUN = randomUUID();
const FILETIME_EPOCH_MS = 11644473600000;
// Enumeration errors must terminate: a non-terminating CIM error otherwise exits 0 with no rows, which would read as "nothing left".
const LIST = 'foreach ($p in Get-CimInstance Win32_Process -ErrorAction Stop) { "$($p.ProcessId) $($p.ParentProcessId) $($p.CreationDate.ToFileTimeUtc())" }';
const END = 'END-OF-PROCESS-LIST';
const defaultRun = (file, args, options) => spawnSync(file, args, options);
const defaultRunAsync = (file, args, options) => new Promise(resolve => {
  let child;
  try { child = spawn(file, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (error) { resolve({ error }); return; }
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', data => { stdout += data; }); child.stderr.on('data', data => { stderr += data; });
  const timer = setTimeout(() => child.kill(), options?.timeout || 15000);
  child.once('error', error => { clearTimeout(timer); resolve({ error }); });
  child.once('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
});
const scan = { // replaceable in tests
  run: defaultRun,
  // The same without blocking: resolves with { status, stdout, stderr } or { error }.
  runAsync: defaultRunAsync,
  taskkill: args => spawn('taskkill.exe', args, { windowsHide: true, stdio: 'ignore' }),
  taskkillAsync: args => new Promise(resolve => execFile('taskkill.exe', args, { windowsHide: true, timeout: 15000 }, error => resolve({ error, status: error ? 1 : 0 }))),
  taskkillSync: args => spawnSync('taskkill.exe', args, { windowsHide: true, timeout: 15000, stdio: 'ignore' }),
  procTable,
};
const TABLE = ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; ${LIST}; '${END}'`];
const TABLE_OPTIONS = { encoding: 'utf8', timeout: 15000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 };

function parseRows(text) {
  return String(text || '').split(/\r?\n/).map(line => line.trim().split(' ')).filter(parts => parts.length === 3 && parts.every(part => /^\d+$/.test(part)))
    .map(([pid, ppid, filetime]) => ({ pid: Number(pid), ppid: Number(ppid), startedMs: Number(filetime) / 10000 - FILETIME_EPOCH_MS }));
}

// Throws unless the scan provably completed: exit 0, nothing on stderr, the end marker last, and at least one row.
const windowsTable = () => tableFrom(scan.run('powershell.exe', TABLE, TABLE_OPTIONS));
const windowsTableAsync = async () => tableFrom(
  scan.runAsync === defaultRunAsync && scan.run !== defaultRun
    ? scan.run('powershell.exe', TABLE, TABLE_OPTIONS)
    : await scan.runAsync('powershell.exe', TABLE, TABLE_OPTIONS)
);
function tableFrom(result) {
  const lines = String(result?.stdout || '').trim().split(/\r?\n/);
  if (result?.error || result?.status !== 0 || String(result?.stderr || '').trim() || lines.at(-1)?.trim() !== END) throw new Error('Process list unavailable.');
  const rows = parseRows(lines.slice(0, -1).join('\n'));
  if (!rows.length) throw new Error('Process list unavailable.');
  return rows;
}

// Linux: the same rows from /proc, plus the process name. Start times count from the boot second (USER_HZ is 100), so
// they stay the same across restarts but can be up to a second early against the wall clock.
function procTable() {
  const boot = Number(/^btime (\d+)$/m.exec(fs.readFileSync('/proc/stat', 'utf8'))[1]) * 1000;
  const rows = [];
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = fs.readFileSync(`/proc/${name}/stat`, 'utf8');
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (fields[0] === 'Z') continue; // exited, only waiting to be reaped
      rows.push({ pid: Number(name), ppid: Number(fields[1]), startedMs: boot + Number(fields[19]) * 10, name: stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')')) });
    } catch { /* exited, or another user's process */ }
  }
  return rows;
}
// Windows reads ancestry for every target; Linux only for one without an owner tag (found by ancestry instead).
const tableFor = target => (process.platform === 'win32' ? windowsTable() : target.tags.length ? null : scan.procTable());
const tableForAsync = target => (process.platform === 'win32' ? windowsTableAsync() : tableFor(target));

// `known` maps pid -> { startedMs, exact, endedMs? }. Observed processes must match their creation time exactly; only a
// root, recorded from the wall clock just before spawn and not yet observed, gets a narrow window. endedMs is when the
// process was known to be gone: a child of it must have started by then, and a later process with its pid is not ours.
const same = (entry, startedMs) => entry.exact ? Math.abs(startedMs - entry.startedMs) < 1 : startedMs >= entry.startedMs - 1000 && startedMs <= entry.startedMs + 2000;
const after = (parent, startedMs) => startedMs >= parent.startedMs - (parent.exact ? 0 : 1000) && (parent.endedMs === undefined || startedMs <= parent.endedMs);
const alive = (entry, row) => !!entry && entry.endedMs === undefined && same(entry, row.startedMs);

// Grows `known` with every process whose known parent started before it (and, for an ended parent, before it ended).
// `now` is when `table` was read. Returns whether `known` changed.
function linkDescendants(table, known, now = Date.now()) {
  let changed = false;
  const live = new Map(table.map(row => [row.pid, row]));
  for (const [pid, entry] of known) {
    const row = live.get(pid);
    if (entry.endedMs !== undefined) {
      // Ended, so never ours again; a newcomer with its pid started after it ended, which tightens the bound.
      if (row && !same(entry, row.startedMs) && row.startedMs <= entry.endedMs) { entry.endedMs = row.startedMs - 1; changed = true; }
      continue;
    }
    if (!row) { entry.endedMs = now; changed = true; continue; }
    if (!same(entry, row.startedMs)) { known.delete(pid); changed = true; } // reused before we saw it end: neither it nor its children are ours
    else if (!entry.exact) { known.set(pid, { startedMs: row.startedMs, exact: true }); changed = true; }
  }
  for (let grew = true; grew;) {
    grew = false;
    for (const row of table) {
      const existing = known.get(row.pid);
      if (existing && (existing.endedMs === undefined || same(existing, row.startedMs))) continue; // known; an ended one is not revived
      const parent = known.get(row.ppid);
      if (parent && after(parent, row.startedMs)) { known.set(row.pid, { startedMs: row.startedMs, exact: true }); grew = changed = true; }
    }
  }
  return changed;
}

const hasProc = () => process.platform === 'linux' && fs.existsSync('/proc/self/environ');
const linuxTagged = id => tagged(`${TAG}=${id}\0`);

// Live (not zombie) processes whose environment contains `needle`, except this one.
function tagged(needle) {
  const found = [];
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    try {
      if (!fs.readFileSync(`/proc/${name}/environ`, 'latin1').includes(needle)) continue;
      const stat = fs.readFileSync(`/proc/${name}/stat`, 'utf8');
      if (stat.slice(stat.lastIndexOf(')') + 2)[0] !== 'Z') found.push(Number(name));
    } catch { /* exited, or another user's process */ }
  }
  return found;
}

// Live processes that belong to the check `id` rooted at `pid` (recorded at `spawnedAt`).
function leftovers({ id, pid, spawnedAt, known = new Map() }) {
  if (process.platform !== 'win32') return linuxTagged(id);
  if (!pid) throw new Error('Check process was never recorded.');
  if (!known.has(pid)) known.set(pid, { startedMs: spawnedAt, exact: false });
  const table = windowsTable();
  linkDescendants(table, known, Date.now());
  return table.filter(row => alive(known.get(row.pid), row)).map(row => row.pid);
}

async function leftoversAsync({ id, pid, spawnedAt, known = new Map() }) {
  if (process.platform !== 'win32') return linuxTagged(id);
  if (!pid) throw new Error('Check process was never recorded.');
  if (!known.has(pid)) known.set(pid, { startedMs: spawnedAt, exact: false });
  const table = await windowsTableAsync();
  linkDescendants(table, known, Date.now());
  return table.filter(row => alive(known.get(row.pid), row)).map(row => row.pid);
}

function kill(pid) {
  if (process.platform === 'win32') spawnSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 15000 });
  else try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
}

function killAsync(pid) {
  if (process.platform === 'win32') return scan.taskkillAsync(['/PID', String(pid), '/T', '/F']);
  try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  return Promise.resolve();
}

const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Kills everything the check left behind and re-scans until nothing remains (or 5 s pass).
// Returns { stopped, remaining }; a failed scan counts as unconfirmed.
function stopLeftovers(owner) {
  let found;
  try { found = leftovers(owner); } catch { return { stopped: 0, remaining: [owner.pid || -1] }; }
  const stopped = found.length;
  for (let deadline = Date.now() + 5000; found.length && Date.now() < deadline;) {
    for (const pid of found) kill(pid);
    sleep(100);
    try { found = leftovers(owner); } catch { return { stopped, remaining: [owner.pid || -1] }; }
  }
  return { stopped, remaining: found };
}

async function stopLeftoversAsync(owner) {
  let found;
  try { found = await leftoversAsync(owner); } catch { return { stopped: 0, remaining: [owner.pid || -1] }; }
  const stopped = found.length;
  for (let deadline = Date.now() + 5000; found.length && Date.now() < deadline;) {
    await Promise.all(found.map(pid => killAsync(pid)));
    await new Promise(resolve => setTimeout(resolve, 100));
    try { found = await leftoversAsync(owner); } catch { return { stopped, remaining: [owner.pid || -1] }; }
  }
  return { stopped, remaining: found };
}

// Windows only: records the check's tree every ~400 ms so short-lived intermediates still link their children.
class Watch {
  constructor(pid, spawnedAt, onChange = () => {}) {
    this.known = new Map([[pid, { startedMs: spawnedAt, exact: false }]]);
    if (process.platform !== 'win32' || !pid) return;
    let buffer = '', rows = '';
    // A failed snapshot prints ERR and is discarded, never merged as a partial tree.
    this.child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `$ProgressPreference = 'SilentlyContinue'; while ($true) { try { $rows = @(${LIST}); $rows; '--' } catch { 'ERR' }; Start-Sleep -Milliseconds 400 }`], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    this.child.on('error', () => {});
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', data => {
      buffer += data;
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end).trim(); buffer = buffer.slice(end + 1);
        if (line === 'ERR') { rows = ''; continue; }
        if (line !== '--') { rows += line + '\n'; continue; }
        const changed = linkDescendants(parseRows(rows), this.known);
        rows = '';
        if (changed) onChange(this.known);
      }
    });
  }
  stop() {
    const child = this.child;
    if (!child) return;
    child.stdout?.destroy();
    if (child.pid && child.exitCode == null && child.signalCode == null) {
      scan.taskkillAsync(['/PID', String(child.pid), '/T', '/F']).then(res => {
        if (res?.error) try { child.kill(); } catch { /* already gone */ }
      });
    }
  }
}

// Worker processes this app run started (Codex app-servers, Claude and Cursor CLIs, local checks), recorded with their
// spawn and exit times so their trees, and nothing else, can be stopped when the app quits.
const owned = new Map(); // key -> { pid, startedMs, endedMs? }
let spawned = 0;

// spawn() through `launch`, tagging the process (and so, on Linux, its descendants) and recording it.
// Windows: every worker process gets its own job object (src/worker-job.ps1), which everything it starts joins, so
// stopping the worker ends all of it. A parent-pid walk cannot: Git Bash runs each command through a short-lived fork, so
// the command's parent pid names a process that already exited (2026-10-28: a Claude turn's background render script
// and its progress monitors outlived Stop). One helper serves the app run; its replies come back in command order.
let jobHelper = null;
function jobs() {
  if (jobHelper)
    return jobHelper;

  // Source checkouts rebuild the job DLL after a pull; installed apps ship it (see DocumentReader).
  const builder = path.join(__dirname, '../tools/build-document-job.cjs');
  if (fs.existsSync(builder)) try { require(builder).buildDocumentJob(); } catch { /* the helper then fails: no jobs, as before */ }
  const shell = path.join(process.env.WINDIR || 'C:/Windows', 'System32', 'WindowsPowerShell', 'v1.0');
  const helper = spawn(path.join(shell, 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', path.join(__dirname, 'worker-job.ps1')],
  { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, PSModulePath: path.join(shell, 'Modules') } });
  const replies = [];
  const ended = () => {
    if (jobHelper?.helper === helper) jobHelper = null;
    for (const reply of replies.splice(0)) reply(null);
  };
  let buffer = '';
  helper.stdout.setEncoding('utf8');
  helper.stdout.on('data', text => {
    buffer += text;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      replies.shift()?.(buffer.slice(0, end).trim());
      buffer = buffer.slice(end + 1);
    }
  });
  helper.once('error', ended);
  helper.once('close', ended);
  helper.stdin.on('error', ended);
  // An idle helper must not keep the app alive; it exits when the app's end of its input closes.
  helper.unref();
  helper.stdout.unref?.();
  helper.stdin.unref?.();
  replies.push(() => {}); // the "ready" line
  // A caller awaiting a reply must keep Node alive (2026-10-29: CI's test files exited mid-await with nothing else left).
  let waiting = 0;
  const ask = line => new Promise(resolve => {
    if (waiting++ === 0)
      helper.stdout.ref?.();

    replies.push(reply => {
      if (--waiting === 0)
        helper.stdout.unref?.();
      resolve(reply);
    });
    helper.stdin.write(line + '\n', error => { if (error) ended(); });
  });
  return jobHelper = { helper, ask };
}

// At app start: a helper that starts later can join a worker to its job only after its first children (about 0.3 s).
function startJobs() {
  if (process.platform === 'win32')
    jobs();
}

// Ends a worker's job (resolves once done, or at once without one).
function stopJob(key) {
  const job = owned.get(key)?.job;
  return job ? job.then(added => added && jobHelper?.ask(`stop ${key}`)).catch(() => {}) : Promise.resolve();
}

// Stops one task of a worker by the processes holding its output `file` open, which finds them also where a parent-pid
// walk cannot (Windows Restart Manager, through the job helper). `stopTask` (the worker's own stop) runs between listing
// them and killing what is left; what they started is killed and checked too. The workers themselves and this app are
// never among them. Elsewhere only `stopTask` runs. Resolves with the pids still running ([-1]: unconfirmed).
async function stopFileHolders(file, stopTask) {
  if (process.platform !== 'win32') {
    await stopTask();
    return [];
  }

  const reply = await jobs().ask(`holders ${file}`);
  const workers = [...owned.values()].filter(root => root.endedMs === undefined).map(root => root.pid);
  const known = new Map(String(reply || '').replace(/^holders:/, '').split(',').filter(Boolean)
    .map(entry => entry.split('@').map(Number))
    .filter(([pid]) => pid !== process.pid && !workers.includes(pid))
    .map(([pid, filetime]) => [pid, { startedMs: filetime / 10000 - FILETIME_EPOCH_MS, exact: true }]));
  await stopTask();
  if (!known.size)
    return [];

  return sweepTarget({ roots: () => [], tags: [], known }, Date.now() + 5000).catch(() => [-1]);
}

// Quitting: ends every worker job of this app run, so nothing a worker started outlives the app.
function stopJobs() {
  return jobHelper ? jobHelper.ask('stopall').catch(() => {}) : Promise.resolve();
}

function spawnOwned(launch, file, args, options = {}) {
  const key = `${RUN}/${++spawned}`;
  const startedMs = Date.now();
  const child = launch(file, args, { ...options, env: { ...(options.env || process.env), [OWNER]: key } });
  if (!child) return child;
  child.ownerKey = key;
  if (Number.isInteger(child.pid)) {
    const entry = { pid: child.pid, startedMs };
    owned.set(key, entry);
    // Only a real child of ours: a test's stand-in pid could name someone else's process.
    if (process.platform === 'win32' && child instanceof ChildProcess)
      entry.job = jobs().ask(`add ${key} ${child.pid}`).then(reply => reply === `added:${key}`);
    child.once('exit', () => { entry.endedMs = Date.now(); });
    // Bounded: the oldest ended entries go first.
    for (const [old, item] of owned) { if (owned.size <= 1000) break; if (item.endedMs !== undefined) owned.delete(old); }
  }
  return child;
}

// Cleanup of worker processes. A target names what to stop: `roots()` gives root records { pid, startedMs, endedMs? }
// (re-read on every scan), `tags` the Linux owner tags, `known` the tree recorded so far (Windows, or Linux without tags;
// it grows), `adopt(table)` optionally adds to it on each scan. A running Linux root (`spare`) gets until `graceUntil`
// to exit on its own signal before it is killed too.
function aliveIn(target, table) {
  if (table) {
    target.adopt?.(table);
    linkDescendants(table, withRoots(target.known, target.roots()), Date.now());
    return table.filter(row => alive(target.known.get(row.pid), row)).map(row => row.pid);
  }
  if (hasProc()) return target.tags.flatMap(tag => tagged(tag));
  return [...target.roots()].filter(root => root.endedMs === undefined).map(root => root.pid);
}
const killable = (target, pids) => (Date.now() < (target.graceUntil || 0) ? pids.filter(pid => pid !== target.spare) : pids);
// Only verified pids (no /T: taskkill's own tree walk goes by parent pid alone); new children show up on the rescan.
const taskkillArgs = pids => { const batches = []; for (let i = 0; i < pids.length; i += 40) batches.push(['/F', ...pids.slice(i, i + 40).flatMap(pid => ['/PID', String(pid)])]); return batches; };
const exited = proc => new Promise(resolve => { proc.once('exit', resolve); proc.once('error', resolve); });

// Blocking: kills the target's live processes and re-checks until none remain or the deadline passes.
// Returns { stopped, remaining }; a failed scan counts as unconfirmed (-1).
function stopTarget(target, deadline) {
  const scanNow = () => aliveIn(target, tableFor(target));
  let found;
  try { found = scanNow(); } catch { return { stopped: 0, remaining: [-1] }; }
  const stopped = found.length;
  while (found.length && Date.now() < deadline) {
    const pids = killable(target, found);
    if (process.platform === 'win32') for (const args of taskkillArgs(pids)) scan.taskkillSync(args);
    else for (const pid of pids) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
    sleep(150);
    try { found = scanNow(); } catch { return { stopped, remaining: [-1] }; }
  }
  return { stopped, remaining: found };
}

// The same without blocking. Resolves with the pids still running ([-1] when the process list could not be read).
async function sweepTarget(target, deadline) {
  for (;;) {
    let found;
    try { found = aliveIn(target, await tableForAsync(target)); } catch { return [-1]; }
    if (!found.length || Date.now() >= deadline) return found;
    const pids = killable(target, found);
    if (process.platform === 'win32') for (const args of taskkillArgs(pids)) await exited(scan.taskkill(args));
    else for (const pid of pids) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
    await new Promise(resolve => setTimeout(resolve, 150));
  }
}

const workerTarget = key => ({ roots: () => (owned.has(key) ? [owned.get(key)] : []), tags: [`${OWNER}=${key}\0`], known: new Map() });
const runTarget = known => ({ roots: () => owned.values(), tags: [`${OWNER}=${RUN}/`], known });

// A cleanup that could not be confirmed, in a form that survives a restart: the roots and the recorded tree
// (Windows) and the owner tag (Linux), or the anchor of what a worker started during a stopped turn.
function cleanupRecord(id, target) {
  const entry = (pid, e) => ({ pid, startedMs: e.startedMs, exact: e.exact === true, ...(e.endedMs !== undefined && { endedMs: e.endedMs }) });
  return {
    id, tags: target.tags,
    roots: [...target.roots()].map(root => ({ pid: root.pid, startedMs: root.startedMs, ...(root.endedMs !== undefined && { endedMs: root.endedMs }) })),
    children: [...target.known].slice(-500).map(([pid, e]) => entry(pid, e)),
    ...(target.anchor && { anchor: { ...target.anchor } }),
  };
}
function recordTarget(record) {
  const roots = (record.roots || []).filter(root => Number.isInteger(root?.pid));
  const target = {
    roots: () => roots, tags: (record.tags || []).filter(tag => typeof tag === 'string' && tag.startsWith(`${OWNER}=`)),
    known: new Map((record.children || []).map(c => [c.pid, { startedMs: c.startedMs, exact: c.exact === true, ...(c.endedMs !== undefined && { endedMs: c.endedMs }) }])),
  };
  const anchor = record.anchor;
  if (Number.isInteger(anchor?.pid) && [anchor.startedMs, anchor.sinceMs, anchor.untilMs].every(Number.isFinite))
    Object.assign(target, { anchor, adopt: table => adoptStartedSince(table, anchor, target.known) });
  return target;
}
// Retrying a recorded cleanup: blocking (at start-up) or not (while the app runs). A record is confirmed clean when
// nothing remains; `record` is its grown version (descendants found by this retry included), to keep for the next.
function stopRecord(record, ms = 5000) {
  const target = recordTarget(record);
  return { ...stopTarget(target, Date.now() + ms), record: cleanupRecord(record.id, target) };
}
async function sweepRecord(record, ms = 5000) {
  const target = recordTarget(record);
  return { remaining: await sweepTarget(target, Date.now() + ms), record: cleanupRecord(record.id, target) };
}

// Stop-time cleanups report here: 'pending' (id) when one starts, 'done' ({ id, remaining, record }) when it ends;
// `record` is set only when something could not be confirmed stopped. The controller keeps new work blocked meanwhile.
const cleanup = new EventEmitter();
cleanup.setMaxListeners(0);
const sweeps = new Map(); // id -> in-flight cleanup

// Stops a process the app started together with everything it started, also after the process itself has exited
// (a detached tool can outlive it and hold its output open). Windows: taskkill /T at once while the root still lives,
// never by pid once it has exited (the pid may be someone else's by then). Then, without blocking, whatever is left of
// its tree is killed and checked again (Windows: its recorded tree, verified by creation time; Linux: its owner tag).
// Once the root has exited, our ends of its pipes are closed, so a turn waiting for its output ends even if something
// that could not be found still holds them. Resolves with what is still running (see `cleanup`).
function stopTree(child) {
  if (!child) return Promise.resolve([]);
  // A real ChildProcess whose spawn failed (e.g. ENOENT) has no pid yet; calling child.kill() while its libuv handle
  // is still open on Linux can signal pid 0 (the caller's process group).
  const spawnFailed = child instanceof ChildProcess && !(Number.isInteger(child.pid) && child.pid > 0);
  const running = !spawnFailed && child.exitCode == null && child.signalCode == null;
  if (process.platform === 'win32' && child.pid) {
    if (running) scan.taskkill(['/PID', String(child.pid), '/T', '/F']).on('error', () => child.kill());
  } else if (running) child.kill();
  const release = () => { for (const stream of [child.stdin, child.stdout, child.stderr]) stream?.destroy?.(); };
  if (!running) release(); else child.once?.('exit', release);
  const id = child.ownerKey;
  if (!id || !owned.has(id)) return Promise.resolve([]);
  if (sweeps.has(id)) return sweeps.get(id);
  const target = workerTarget(id);
  if (running && process.platform !== 'win32') Object.assign(target, { spare: child.pid, graceUntil: Date.now() + 1000 });
  cleanup.emit('pending', id);
  // Its job first: that reaches what the parent-pid sweep cannot (see jobs).
  const sweep = stopJob(id).then(() => sweepTarget(target, Date.now() + 5000)).catch(() => [-1]).then(remaining => {
    sweeps.delete(id);
    cleanup.emit('done', { id, remaining, record: remaining.length ? cleanupRecord(id, target) : null });
    return remaining;
  });
  sweeps.set(id, sweep);
  return sweep;
}

// Adds to `known` what the running worker anchor.pid (or, on Linux, the native `codex` its npm launcher started) started
// between anchor.sinceMs and anchor.untilMs (open while unset). The worker's own row gives the table's clock offset
// (Linux counts from the boot second).
function adoptStartedSince(table, anchor, known) {
  const own = table.find(row => row.pid === anchor.pid && same({ startedMs: anchor.startedMs, exact: false }, row.startedMs));
  if (!own) return; // exited: what it started is recorded already, or ended with it
  const offset = Math.max(0, anchor.startedMs - own.startedMs);
  const before = row => row.startedMs + offset < anchor.sinceMs - 50;
  const during = row => !before(row) && (anchor.untilMs === undefined || row.startedMs + offset <= anchor.untilMs + 50);
  const servers = new Set([anchor.pid, ...table.filter(row => row.ppid === anchor.pid && row.name === 'codex' && before(row)).map(row => row.pid)]);
  for (const row of table) {
    const seen = known.get(row.pid);
    if (servers.has(row.ppid) && !servers.has(row.pid) && during(row) && !(seen && same(seen, row.startedMs))) known.set(row.pid, { startedMs: row.startedMs, exact: true });
  }
}

// Stops what a running worker started from `sinceMs` until `interrupt` settles (a stopped Codex turn's commands) and
// everything those started, but never the worker itself or what it started earlier or later (its MCP helpers).
// `interrupt` runs at once; the tree is recorded, then `terminate` asks the worker to end them, then whatever is left is
// killed and checked again. Returns { interrupted: interrupt()'s promise, remaining } and reports through `cleanup` like
// stopTree. A saved record keeps the worker only as its anchor, so a retry finds the same processes but never stops it.
function stopStartedSince(child, sinceMs, id, interrupt, terminate) {
  const root = owned.get(child?.ownerKey);
  if (!root || root.endedMs !== undefined || !Number.isFinite(sinceMs) || sweeps.has(id)) {
    const interrupted = interrupt();
    return { interrupted: interrupted.then(terminate), remaining: sweeps.get(id) || interrupted.then(() => [], () => []) };
  }
  const anchor = { pid: root.pid, startedMs: root.startedMs, sinceMs };
  const target = { roots: () => [], tags: [], known: new Map(), anchor, adopt: table => adoptStartedSince(table, anchor, target.known) };
  cleanup.emit('pending', id);
  const interrupted = interrupt();
  const sweep = Promise.resolve().then(() => tableForAsync(target)).then(target.adopt, () => {})
    .then(() => interrupted.catch(() => {})).then(() => { anchor.untilMs = Date.now(); return terminate(); }).catch(() => {})
    .then(() => sweepTarget(target, Date.now() + 5000)).catch(() => [-1]).then(remaining => {
      sweeps.delete(id);
      cleanup.emit('done', { id, remaining, record: remaining.length ? cleanupRecord(id, target) : null });
      return remaining;
    });
  sweeps.set(id, sweep);
  return { interrupted, remaining: sweep };
}

// Adds recorded roots to `known` (Windows). The newest process with a pid wins; an ended root keeps its exit time.
function withRoots(known, roots = owned.values()) {
  for (const root of roots) {
    const mine = { startedMs: root.startedMs, exact: false }, seen = known.get(root.pid);
    if (seen && same(mine, seen.startedMs)) {
      if (root.endedMs !== undefined && !(seen.endedMs <= root.endedMs)) seen.endedMs = root.endedMs;
      continue;
    }
    if (seen && seen.startedMs > root.startedMs) continue; // a later process holds this pid
    known.set(root.pid, root.endedMs === undefined ? mine : { ...mine, endedMs: root.endedMs });
  }
  return known;
}

// Windows: records the live worker trees (adding to `known`) before anything is asked to exit, so a child whose parent
// exits first is still linked. Returns the map to pass to stopOwned (empty elsewhere, or when the scan fails).
function snapshotOwned(known = new Map()) {
  if (process.platform === 'win32' && [...owned.values()].some(root => root.endedMs === undefined)) try { aliveIn(runTarget(known), windowsTable()); } catch { /* stopOwned rescans */ }
  return known;
}

async function snapshotOwnedAsync(known) {
  if (module.exports.snapshotOwned !== snapshotOwned) return module.exports.snapshotOwned(known);
  known ||= new Map();
  if (process.platform === 'win32' && [...owned.values()].some(root => root.endedMs === undefined)) {
    try { aliveIn(runTarget(known), await windowsTableAsync()); } catch { /* stopOwned rescans */ }
  }
  return known;
}

// Resolves once every recorded worker has exited, or after `ms`.
async function settleOwned(ms) {
  for (const end = Date.now() + ms; [...owned.values()].some(root => root.endedMs === undefined) && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 50));
}

// Quitting: kills whatever this app run's workers left running and re-checks until nothing remains or the deadline
// passes. Returns { stopped, remaining, record } (record: what to retry at the next start when something remains).
function stopOwned({ known = new Map(), deadline = Date.now() + 5000 } = {}) {
  if (!owned.size) return { stopped: 0, remaining: [], record: null };
  const target = runTarget(known);
  const result = stopTarget(target, deadline);
  return { ...result, record: result.remaining.length ? cleanupRecord(`run:${RUN}`, target) : null };
}

// Non-blocking variant for Electron's shutdown path so quitting never freezes the main thread with spawnSync/Atomics.wait.
async function stopOwnedAsync({ known = new Map(), deadline = Date.now() + 5000 } = {}) {
  if (module.exports.stopOwned !== stopOwned) return module.exports.stopOwned({ known, deadline });
  if (!owned.size) return { stopped: 0, remaining: [], record: null };
  const target = runTarget(known);
  let remaining;
  try { remaining = aliveIn(target, await tableForAsync(target)); } catch {
    return { stopped: 0, remaining: [-1], record: cleanupRecord(`run:${RUN}`, target) };
  }
  const stopped = remaining.length;
  while (remaining.length && Date.now() < deadline) {
    const pids = killable(target, remaining);
    if (process.platform === 'win32') for (const args of taskkillArgs(pids)) await exited(scan.taskkill(args));
    else for (const pid of pids) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
    await new Promise(resolve => setTimeout(resolve, 150));
    try { remaining = aliveIn(target, await tableForAsync(target)); } catch { remaining = [-1]; break; }
  }
  return { stopped, remaining, record: remaining.length ? cleanupRecord(`run:${RUN}`, target) : null };
}

// PowerShell 7 puts its own module folders (...\PowerShell\..., never ...\WindowsPowerShell\...) in PSModulePath and passes them to
// every descendant. Windows PowerShell started below Harness then loads PowerShell 7 modules and loses built-ins such as
// Get-FileHash (the Claude installer failed this way). pwsh drops these entries itself only when it starts powershell.exe.
function cleanPowerShellModulePath(env = process.env) {
  if (!env.PSModulePath)
    return;

  const kept = env.PSModulePath.split(';').filter(entry => !/\\PowerShell\\/i.test(entry)).join(';');
  if (kept)
    env.PSModulePath = kept;
  else
    delete env.PSModulePath;
}

module.exports = { cleanPowerShellModulePath, TAG, OWNER, Watch, leftovers, leftoversAsync, stopLeftovers, stopLeftoversAsync, linkDescendants, parseRows, windowsTable, scan,
  spawnOwned, stopTree, stopStartedSince, snapshotOwned, snapshotOwnedAsync, settleOwned, stopOwned, stopOwnedAsync, startJobs, stopJobs, stopFileHolders, stopRecord, sweepRecord,
  cleanup, owned };
