const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { RunnerWindow, userBotActivity, pendingApprovals, autostart, loginOptions, hasPendingWork, backupStores } = require('../src/runner.cjs');

function fixture(settingsFile, { botActivity = null, approvals = null, focused = false, visible = true, minimized = false, notifySupported = true } = {}) {
  let quitting = false, status = 'Ready', startup = false;
  let winFocused = focused, winVisible = visible, winMinimized = minimized;
  const calls = [];
  const notifications = [];
  const app = { isPackaged: false, getAppPath: () => 'C:\\Work space\\Harness',
    getLoginItemSettings: options => { calls.push(['login-read', options]); return { openAtLogin: startup }; },
    setLoginItemSettings: options => { startup = options.openAtLogin; calls.push(['login-write', options]); } };
  const window = new EventEmitter();
  window.webContents = new EventEmitter();
  Object.assign(window, { isDestroyed: () => false, isMinimized: () => winMinimized,
    isFocused: () => winFocused, isVisible: () => winVisible,
    flashFrame: flag => calls.push(['flash', flag]),
    hide: () => { winVisible = false; calls.push('hide'); window.emit('hide'); },
    show: () => { winVisible = true; calls.push('show'); },
    focus: () => { winFocused = true; calls.push('focus'); window.emit('focus'); },
    reload: () => calls.push('reload') });
  class Tray extends EventEmitter {
    setToolTip(value) { calls.push(['tooltip', value]); }
    setContextMenu(menu) { this.menu = menu; }
    destroy() { calls.push('tray-destroyed'); }
  }
  class FakeNotification extends EventEmitter {
    static isSupported() { return notifySupported; }
    constructor(options) {
      super();
      this.options = options;
      this.shown = false;
      this.closed = false;
      notifications.push(this);
    }
    show() { this.shown = true; calls.push(['notify', this.options.title, this.options.body]); }
    close() { this.closed = true; this.emit('close'); }
  }
  let bots = [{ id: 'main', name: 'Assistant', working: false }];
  const desktop = new RunnerWindow({ app, window, Tray, Menu: { buildFromTemplate: value => value }, Notification: FakeNotification, icon: 'fixture',
    settingsFile, isQuitting: () => quitting, quit: () => { quitting = true; calls.push('quit'); }, status: () => status,
    bots: () => bots, botActivity, pendingApprovals: approvals, workingIcon: 'green-dot', openSettings: () => calls.push('settings'), openBot: id => calls.push(['bot', id]) });
  return { desktop, app, window, calls, notifications, setStatus: value => { status = value; }, setBots: value => { bots = value; },
    setFocused: value => { winFocused = value; if (value) window.emit('focus'); },
    setVisible: value => { winVisible = value; if (!value) window.emit('hide'); },
    setMinimized: value => { winMinimized = value; } };
}

test('closing a window detaches the view and reopening preserves the same runner and approval waits', () => {
  const { desktop, window, calls } = fixture();
  const work = { job: 'active', pendingApproval: new Map([['approval', 'waiting']]), draft: 'keep typing' };
  let prevented = false;
  window.on('closed', () => { work.job = 'stopped'; });
  window.emit('close', { preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(work.job, 'active');
  assert.equal(work.pendingApproval.size, 1);
  assert.equal(work.draft, 'keep typing');
  assert.ok(calls.includes('hide'));
  desktop.show();
  assert.deepEqual(calls.slice(-2), ['show', 'focus']);
  assert.equal(calls.includes('quit'), false);
});

test('a crashed renderer reconnects on open and explicit Quit is distinct from window close', () => {
  const { desktop, window, calls } = fixture();
  window.webContents.emit('render-process-gone');
  desktop.show();
  assert.deepEqual(calls.slice(-3), ['reload', 'show', 'focus']);
  desktop.tray.menu.find(item => item.label === 'Quit Harness').click();
  let prevented = false;
  window.emit('close', { preventDefault: () => { prevented = true; } });
  assert.equal(prevented, false);
  assert.equal(calls.at(-1), 'quit');
  desktop.dispose();
  assert.equal(calls.at(-1), 'tray-destroyed');
});

test('tray updates coalesce repeated worker output and display pending attention', () => {
  const { desktop, calls, setStatus } = fixture();
  const reads = calls.filter(call => call[0] === 'login-read').length;
  for (let i = 0; i < 100; i++) desktop.refresh();
  assert.equal(calls.filter(call => call[0] === 'login-read').length, reads);
  setStatus('Needs attention');
  desktop.refresh();
  assert.ok(calls.some(call => call[0] === 'tooltip' && call[1].includes('Needs attention')));
});

test('tray menu: Open Harness, Settings, a Bots submenu with green dots on working bots, and Quit Harness', () => {
  const { desktop, calls, setBots } = fixture();
  assert.deepEqual(desktop.tray.menu.map(item => item.label || item.type), ['Open Harness', 'Settings', 'Bots', 'separator', 'Quit Harness']);
  desktop.tray.menu.find(item => item.label === 'Settings').click();
  assert.deepEqual(calls.slice(-3), ['show', 'focus', 'settings']);
  setBots([{ id: 'main', name: 'Assistant', working: false }, { id: 'b1', name: 'Researcher', working: true }]);
  desktop.refresh();
  const bots = desktop.tray.menu.find(item => item.label === 'Bots').submenu;
  assert.deepEqual(bots.map(item => [item.label, item.icon || null]), [['Assistant', null], ['Researcher', 'green-dot']]);
  bots[1].click();
  assert.deepEqual(calls.at(-1), ['bot', 'b1']);
  setBots([]);
  desktop.refresh();
  assert.deepEqual(desktop.tray.menu.find(item => item.label === 'Bots').submenu.map(item => [item.label, item.enabled]), [['No bots', false]]);
});

test('start at sign-in uses matching executable arguments and never enables itself', () => {
  const { app, calls } = fixture();
  const options = loginOptions(app, 'C:\\Electron\\electron.exe');
  assert.deepEqual(options.args, ['C:\\Work space\\Harness', '--background']);
  assert.equal(autostart(app, undefined, 'win32').enabled, false);
  assert.equal(calls.some(call => call[0] === 'login-write'), false);
  assert.equal(autostart(app, true, 'win32').enabled, true);
  assert.deepEqual(calls.find(call => call[0] === 'login-write')[1].args, calls.at(-1)[1].args);
  assert.equal(autostart(app, false, 'win32').enabled, false);
  assert.throws(() => autostart(app, 'yes', 'win32'), /Choose whether/);
});

test('updates wait for routine admission, queued jobs, messages, approvals and cleanup as well as active turns', () => {
  const worker = { loading: new Set(), requests: new Map(), stopping: new Set(), blockedReason: () => null,
    data: { sessions: [{ queue: [] }] } };
  let pending = [];
  const background = { ...worker, data: { sessions: [] } };
  const agents = { busy: false, pendingJobs: () => pending, allControllers: () => [worker, background],
    initializing: new Map([[worker, Promise.resolve()]]) };
  assert.equal(hasPendingWork(agents), false);
  agents.routines = { busy: false, records: { future: { enabled: true } } };
  assert.equal(hasPendingWork(agents), false, 'future routines alone do not block an update');
  agents.routines.busy = true;
  assert.equal(hasPendingWork(agents), true);
  agents.routines.busy = false;
  agents.artifactRuns = { busy: true };
  assert.equal(hasPendingWork(agents), true);
  agents.artifactRuns.busy = false;
  agents.downloads = { busy: true };
  assert.equal(hasPendingWork(agents), true, 'updates wait for downloads and uncertain snapshot cleanup');
  agents.downloads.busy = false;
  agents.workspaces = { busy: true };
  assert.equal(hasPendingWork(agents), true);
  agents.workspaces.busy = false;
  agents.budgets = { inflight: new Map([['pending-inference', {}]]) };
  assert.equal(hasPendingWork(agents), true);
  agents.budgets.inflight.clear();
  agents.foregroundTasks = () => [{ task: { budgetPaused: true } }];
  assert.equal(hasPendingWork(agents), true);
  agents.foregroundTasks = () => [];
  pending = [{ id: 'accepted' }];
  assert.equal(hasPendingWork(agents), true);
  pending = [];
  worker.data.sessions[0].queue.push({ id: 'saved-message' });
  assert.equal(hasPendingWork(agents), true);
  worker.data.sessions[0].queue = [];
  worker.data.sessions[0].items = [{ pendingReply: { id: 'deferred-review' } }];
  assert.equal(hasPendingWork(agents), true);
  worker.data.sessions[0].items = [];
  agents.revisionOperations = new Map([['pending-change', {}]]);
  assert.equal(hasPendingWork(agents), true);
  agents.revisionOperations.clear();
  worker.requests.set('approval', {});
  assert.equal(hasPendingWork(agents), true);
  worker.requests.clear();
  background.connection = 'connecting';
  assert.equal(hasPendingWork(agents), true);
  background.connection = 'ready';
  background.connectingProviders = new Map([['native:deepseek', 1]]);
  assert.equal(hasPendingWork(agents), true);
  background.connectingProviders.clear();
  background.chatgptLoginPending = true;
  assert.equal(hasPendingWork(agents), true);
  background.chatgptLoginPending = false;
  background.data.sessions.push({ queue: [{ id: 'background-follow-up' }] });
  assert.equal(hasPendingWork(agents), true);
  background.data.sessions = [];
  worker.blockedReason = () => 'Cleanup unconfirmed';
  assert.equal(hasPendingWork(agents), true);
});

test('a failed unsent draft does not block updates or lose its retry content', () => {
  const session = { status: 'failed', submission: null,
    pendingMessage: { content: [{ type: 'text', text: 'Keep this draft' }], error: 'Selected model is disabled or not available.' } };
  const saved = JSON.stringify(session);
  const worker = { loading: new Set(), requests: new Map(), stopping: new Set(), blockedReason: () => null,
    data: { sessions: [session] } };
  const agents = { busy: false, pendingJobs: () => [], allControllers: () => [worker] };
  assert.equal(hasPendingWork(agents), false);
  assert.equal(JSON.stringify(session), saved);
  session.submission = { state: 'unconfirmed' };
  assert.equal(hasPendingWork(agents), true, 'uncertain delivery still blocks updates');
  session.submission = null;
  agents.busy = true;
  assert.equal(hasPendingWork(agents), true, 'other active work still blocks updates');
  agents.busy = false;
  session.status = 'running';
  assert.equal(hasPendingWork(agents), true);
  session.status = 'failed';
  delete session.pendingMessage.error;
  assert.equal(hasPendingWork(agents), true, 'a pending message without a confirmed failure remains protected');
  // Stopped (or crashed) before sending: restart keeps the draft, so it no longer blocks the update.
  session.status = 'interrupted';
  assert.equal(hasPendingWork(agents), false);
  session.submission = { state: 'unconfirmed' };
  assert.equal(hasPendingWork(agents), true, 'a stopped turn whose delivery is uncertain still blocks updates');
});

test('a restart keeps a draft that was stopped or cut off before sending, so the update exemption cannot lose it', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-draft-restart-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'sessions.json');
  const draft = id => ({ id, clientId: id, type: 'userMessage', pending: true, content: [{ type: 'text', text: 'Keep this draft' }] });
  fs.writeFileSync(file, JSON.stringify({ version: 1, settings: { workspace: directory, access: 'workspace-write' }, sessions: [
    { id: 'stopped', workspace: directory, status: 'interrupted', pendingMessage: draft('one'), submission: null, items: [], queue: [], routes: [] },
    { id: 'crashed', workspace: directory, status: 'running', pendingMessage: draft('two'), submission: { state: 'sending' }, items: [], queue: [], routes: [] },
  ] }));
  const { Controller } = require('../src/controller.cjs');
  const client = Object.assign(new EventEmitter(), { start: async () => {}, call: async () => ({}), close() {} });
  const controller = new Controller(file, directory, client, { cancel() {}, close() {}, jev: null });
  t.after(() => controller.close());
  for (const session of controller.data.sessions) {
    assert.equal(session.status, 'interrupted', session.id);
    assert.equal(session.submission, null, session.id);
    assert.equal(session.pendingMessage.content[0].text, 'Keep this draft', session.id);
  }
});

test('runner recovery keeps verified original stores once and refuses a broken backup', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-recovery-backup-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'sessions.json'), id = randomUUID();
  const original = JSON.stringify({ agents: [{ id }], workerContexts: ['main', id], sessions: [{ id: 'owner', status: 'running' }] });
  fs.writeFileSync(filename, original);
  const child = path.join(directory, 'agents', id, 'sessions.json');
  fs.mkdirSync(path.dirname(child), { recursive: true });
  fs.writeFileSync(child, JSON.stringify({ sessions: [{ id: 'worker', delegation: { state: 'running', delivered: false } }] }));
  const executions = ['main', id].map(agentId => path.join(directory, 'workers', agentId, 'sessions.json'));
  for (const file of executions) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ sessions: [{ id: randomUUID(), items: [{ text: 'Execution evidence' }] }] }));
  }
  backupStores(filename);
  const backup = filename + '.pre-runner-recovery-v1.bak', childBackup = child + '.pre-runner-recovery-v1.bak';
  assert.equal(fs.readFileSync(backup, 'utf8'), original);
  assert.equal(fs.readFileSync(childBackup, 'utf8'), fs.readFileSync(child, 'utf8'));
  for (const file of executions) assert.equal(fs.readFileSync(file + '.pre-runner-recovery-v1.bak', 'utf8'), fs.readFileSync(file, 'utf8'));
  fs.writeFileSync(filename, JSON.stringify({ agents: [{ id }], sessions: [{ id: 'owner', status: 'interrupted' }] }));
  backupStores(filename);
  assert.equal(fs.readFileSync(backup, 'utf8'), original, 'later launches do not overwrite the original recovery copy');
  fs.writeFileSync(backup, 'incomplete json');
  assert.throws(() => backupStores(filename), /Could not verify the recovery backup.*move sessions\.json\.pre-runner-recovery-v1\.bak aside/);
  assert.equal(JSON.parse(fs.readFileSync(filename)).sessions[0].status, 'interrupted', 'failed verification does not rewrite the live store');
});

test('an unreadable store never leaves a partial recovery backup that blocks later starts', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-recovery-partial-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'sessions.json'), id = randomUUID();
  const child = path.join(directory, 'agents', id, 'sessions.json');
  fs.writeFileSync(filename, JSON.stringify({ agents: [{ id }], sessions: [] }));
  fs.mkdirSync(path.dirname(child), { recursive: true });
  fs.writeFileSync(child, '{"sessions": [');
  assert.throws(() => backupStores(filename), /Could not verify the recovery backup for sessions\.json/);
  assert.deepEqual(fs.readdirSync(path.dirname(child)), ['sessions.json'], 'no partial backup or temporary copy is left');
  fs.writeFileSync(child, JSON.stringify({ sessions: [] }));
  backupStores(filename);
  assert.equal(fs.readFileSync(child + '.pre-runner-recovery-v1.bak', 'utf8'), JSON.stringify({ sessions: [] }));
});

test('runner recovery rejects an agent path outside its private store tree', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-recovery-path-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const filename = path.join(directory, 'sessions.json');
  fs.writeFileSync(filename, JSON.stringify({ agents: [{ id: '../outside' }], sessions: [] }));
  assert.throws(() => backupStores(filename), /Invalid saved agent ID/);
  assert.equal(fs.existsSync(filename + '.pre-runner-recovery-v1.bak'), false);
  const id = randomUUID();
  fs.writeFileSync(filename, JSON.stringify({ agents: [{ id }], workerContexts: ['../outside'], sessions: [] }));
  assert.throws(() => backupStores(filename), /Unknown saved worker context/);
  assert.equal(fs.existsSync(filename + '.pre-runner-recovery-v1.bak'), false);
});

test('a desktop startup failure keeps the runner lease so the error stays readable; a headless failure releases it', async t => {
  const containment = require.resolve('../src/runner-containment.cjs'), runnerPath = require.resolve('../src/runner.cjs');
  const original = require.cache[containment], detached = [];
  require.cache[containment] = { id: containment, filename: containment, loaded: true,
    exports: { containRunner: async () => ({ recoverySafe: true, detach: () => detached.push(true) }) } };
  delete require.cache[runnerPath];
  const { createRunner } = require(runnerPath);
  t.after(() => { require.cache[containment] = original; delete require.cache[runnerPath]; });
  for (const desktop of [true, false]) {
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-runner-failure-'));
    t.after(() => fs.rmSync(data, { recursive: true, force: true }));
    fs.writeFileSync(path.join(data, 'sessions.json'), JSON.stringify({ version: 1, settings: { workspace: data, mode: 'auto', access: 'workspace-write' }, sessions: [], jobBudgets: { broken: { id: 'another' } } }));
    const app = desktop ? { isPackaged: false, getAppPath: () => data, getVersion: () => '0.0.0', once() {} } : undefined;
    const log = { directory: data, info() {}, warn() {}, error() {} };
    detached.length = 0;
    await assert.rejects(createRunner({ app, data, log, safeStorage: { isEncryptionAvailable: () => false } }), /job budget is invalid/);
    assert.equal(detached.length, desktop ? 0 : 1);
  }
});


test('source, installed and headless runners share the data-directory Harness store across Main Bot, bots and delegated workers', async t => {
  const containment = require.resolve('../src/runner-containment.cjs'), runnerPath = require.resolve('../src/runner.cjs');
  const original = require.cache[containment];
  require.cache[containment] = { id: containment, filename: containment, loaded: true,
    exports: { containRunner: async () => ({ recoverySafe: true, detach() {} }) } };
  delete require.cache[runnerPath];
  const { createRunner } = require(runnerPath);
  t.after(() => { require.cache[containment] = original; delete require.cache[runnerPath]; });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-wiki-root-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, 'user-data'), source = path.join(root, 'source'), workspace = path.join(root, 'project');
  for (const folder of [data, source, workspace]) fs.mkdirSync(folder);
  const { WikiStore } = require('../src/workspace/wiki-store.cjs');
  const expected = new WikiStore(path.join(data, 'Wikis')).ensure(workspace);
  const old = new WikiStore(path.join(source, 'Wikis')).ensure(workspace);
  fs.writeFileSync(expected.index, '# Shared saved project knowledge\n');
  fs.writeFileSync(old.index, '# Old source-only knowledge\n');
  fs.writeFileSync(path.join(expected.root, 'kept-rules.md'), '- Shared kept rule.\n');
  fs.writeFileSync(path.join(old.root, 'kept-rules.md'), '- Old source-only rule.\n');
  const id = randomUUID();
  fs.writeFileSync(path.join(data, 'sessions.json'), JSON.stringify({ version: 1,
    settings: { workspace, mode: 'auto', access: 'read-only' }, sessions: [],
    agents: [{ id, name: 'Project bot', workspace, mode: 'auto', access: 'read-only' }] }));
  const log = { directory: data, info() {}, warn() {}, error() {} };
  for (const mode of ['source', 'installed', 'headless']) {
    const app = mode === 'headless' ? undefined : { isPackaged: mode === 'installed', getAppPath: () => source,
      getVersion: () => '0.0.0', once() {} };
    const runner = await createRunner({ app, data, log, safeStorage: { isEncryptionAvailable: () => false } });
    try {
      const controllers = [runner.controller, runner.agents.controller(id), runner.agents.execution(id)];
      for (const worker of controllers) {
        assert.equal(worker.wikiStore.ensure(workspace).index, expected.index, mode);
        const context = worker.projectContextInstructions({ workspace });
        assert.ok(context.includes('Shared kept rule') && !context.includes('Old source-only rule'), mode);
      }
      assert.equal(fs.readFileSync(expected.index, 'utf8'), '# Shared saved project knowledge\n');
      assert.equal(fs.readFileSync(old.index, 'utf8'), '# Old source-only knowledge\n', 'source content is preserved');
    } finally { await runner.shutdown({ stopMs: 0, graceMs: 0, killMs: 1000 }); }
  }
});

test('exit preference persists, validates and uses the normal quit path', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-exit-'));
  try {
    const file = path.join(directory, 'runner-window.json');
    const first = fixture(file);
    assert.equal(first.desktop.info().onExit, 'tray');
    first.desktop.setOnExit('close');
    const restored = fixture(file);
    assert.equal(restored.desktop.info().onExit, 'close');
    assert.throws(() => restored.desktop.setOnExit('invalid'), /Choose/);
    let prevented = false;
    restored.window.emit('close', { preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true);
    assert.ok(restored.calls.includes('quit'));
    assert.ok(!restored.calls.includes('hide'));
    first.desktop.setOnExit('tray');
    assert.equal(fixture(file).desktop.info().onExit, 'tray');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});


test('paused reports, interrupted assignments and cancelled drafts survive updates without blocking them', () => {
  const session = { status: 'completed', queuePaused: true, queue: [{ agentReply: true, agentReplyCancelled: true }],
    items: [{ pendingReply: { agentReply: true } }] };
  const cancelled = { status: 'interrupted', delegation: { cancelled: true, delivered: true },
    pendingMessage: { text: 'Retain for inspection' }, submission: null };
  const worker = { loading: new Set(), requests: new Map(), stopping: new Set(), activeTurns: new Map(),
    cleanupPending: new Set(), blockedReason: () => null, data: { sessions: [session, cancelled] } };
  const jobs = [{ job: { state: 'interrupted', recovery: { kind: 'uncertain' } } }];
  const agents = { busy: false, pendingJobs: () => jobs, allControllers: () => [worker] };
  const saved = JSON.stringify(worker.data);
  assert.equal(hasPendingWork(agents), false);
  assert.equal(JSON.stringify(worker.data), saved, 'checking never discards or resumes saved work');
  session.queuePaused = false;
  assert.equal(hasPendingWork(agents), true, 'runnable messages remain protected');
  session.queuePaused = true;
  cancelled.submission = { state: 'unconfirmed' };
  assert.equal(hasPendingWork(agents), true);
  cancelled.submission = null;
  worker.activeTurns.set('turn', 'active');
  assert.equal(hasPendingWork(agents), true);
  worker.activeTurns.clear();
  worker.cleanupPending.add('process');
  assert.equal(hasPendingWork(agents), true);
  worker.cleanupPending.clear();
  jobs[0].job.state = 'queued';
  assert.equal(hasPendingWork(agents), true, 'accepted queued jobs still block');
});

test('taskbar icon flashes when a bot finishes while unfocused or minimized and clears on focus', () => {
  const { desktop, calls, setBots, setFocused, setVisible, setMinimized } = fixture(undefined, { focused: false, visible: true });
  const flashes = () => calls.filter(call => Array.isArray(call) && call[0] === 'flash').map(call => call[1]);
  assert.deepEqual(flashes(), [], 'startup never flashes');

  // Unfocused visible window: working -> done flashes, and focusing clears it.
  setBots([{ id: 'main', name: 'Assistant', working: true }, { id: 'b1', name: 'Builder', working: false }]);
  desktop.refresh();
  assert.deepEqual(flashes(), []);
  setBots([{ id: 'main', name: 'Assistant', working: false }, { id: 'b1', name: 'Builder', working: false }]);
  desktop.refresh();
  assert.deepEqual(flashes(), [true]);
  setFocused(true);
  assert.deepEqual(flashes(), [true, false]);

  // Focused window: does not flash.
  setBots([{ id: 'main', name: 'Assistant', working: true }]);
  desktop.refresh();
  setBots([{ id: 'main', name: 'Assistant', working: false }]);
  desktop.refresh();
  assert.deepEqual(flashes(), [true, false]);

  // Minimized window: flashes when done; a second bot finishing re-triggers flash.
  setFocused(false);
  setMinimized(true);
  setBots([{ id: 'main', name: 'Assistant', working: true }, { id: 'b1', name: 'Builder', working: true }]);
  desktop.refresh();
  setBots([{ id: 'main', name: 'Assistant', working: false }, { id: 'b1', name: 'Builder', working: true }]);
  desktop.refresh();
  setBots([{ id: 'main', name: 'Assistant', working: false }, { id: 'b1', name: 'Builder', working: false }]);
  desktop.refresh();
  assert.deepEqual(flashes(), [true, false, true, true]);
  setMinimized(false);
  setVisible(false);
  assert.deepEqual(flashes(), [true, false, true, true, false], 'hiding to tray clears any active flash');

  // Hidden to tray: no taskbar button to flash.
  setBots([{ id: 'main', name: 'Assistant', working: true }]);
  desktop.refresh();
  setBots([{ id: 'main', name: 'Assistant', working: false }]);
  desktop.refresh();
  assert.deepEqual(flashes(), [true, false, true, true, false]);
});

test('taskbar flash tracks user-facing bot completion across sub-bots, /review, queues, stops and failures', () => {
  const mainSession = { id: 's-main', status: 'completed', error: null, queuePaused: false, queue: [], items: [] };
  const botSession = { id: 's-bot', status: 'completed', error: null, queuePaused: false, queue: [], items: [] };
  const workerSession = { id: 's-worker', status: 'completed', error: null, queuePaused: false, queue: [], items: [], delegation: null };
  const main = { agentId: 'main', busy: null, data: { sessions: [mainSession] } };
  const bot = { agentId: 'b1', busy: null, data: { sessions: [botSession] } };
  const sub = { agentId: 'w1', busy: null, data: { sessions: [workerSession] } };
  const agents = {
    controllers: new Map([['main', main], ['b1', bot], ['w1', sub]]),
    groupRuns: new Map(),
    allControllers: () => [main, bot, sub],
    isMainBot: controller => controller !== sub,
    canStartReply: () => true,
  };
  const { desktop, calls, setBots, setFocused } = fixture(undefined, { focused: false, visible: true, botActivity: () => userBotActivity(agents) });
  const flashes = () => calls.filter(call => Array.isArray(call) && call[0] === 'flash').map(call => call[1]);

  // Delegation to sub-bot: parent dispatches, waits for sub-bot, processes queued reply, then finishes once.
  bot.busy = 's-bot';
  desktop.refresh();
  workerSession.delegation = { id: 'j1', source: 's-bot', delivered: false };
  sub.busy = 's-worker';
  bot.busy = null; // parent ends dispatch turn while waiting on sub-bot
  desktop.refresh();
  assert.deepEqual(flashes(), [], 'dispatching to a sub-bot does not flash prematurely');
  botSession.queue.push({ id: 'r1', agentReply: true });
  sub.busy = null;
  workerSession.delegation.delivered = true;
  desktop.refresh();
  assert.deepEqual(flashes(), [], 'sub-bot finishing while reply is queued for parent does not flash');
  botSession.queue.length = 0;
  bot.busy = 's-bot';
  desktop.refresh();
  bot.busy = null;
  botSession.status = 'completed';
  desktop.refresh();
  assert.deepEqual(flashes(), [true], 'parent finishing final reply flashes once');
  setFocused(true);
  setFocused(false);

  // /review: parent is never busy itself, only waits on reviewer; delivery flashes even if tray menu key did not change.
  setBots([{ id: 'main', name: 'Assistant', working: false }, { id: 'b1', name: 'Builder', working: false }]);
  workerSession.delegation = { id: 'j2', source: 's-bot', delivered: false, review: 'user' };
  desktop.refresh();
  workerSession.delegation.delivered = true;
  desktop.refresh();
  assert.deepEqual(flashes(), [true, false, true], 'delivered /review flashes even without parent busy or tray key change');
  setFocused(true);
  setFocused(false);

  // Queued turns: stays active between steps, but flashes when a step waits on [task: needs-input].
  bot.busy = 's-bot';
  botSession.queue.push({ id: 'q1', step: true });
  desktop.refresh();
  bot.busy = null;
  botSession.job = { status: 'done' };
  desktop.refresh();
  assert.deepEqual(flashes(), [true, false, true, false], 'runnable queued step suppresses premature flash');
  botSession.job = { status: 'needs-input' };
  desktop.refresh();
  assert.deepEqual(flashes(), [true, false, true, false, true], 'waiting for user answer on [task: needs-input] flashes');
  botSession.queue.length = 0;
  botSession.job = null;
  setFocused(true);
  setFocused(false);

  // User Stop does not flash; failed turn and budget-paused turn do flash.
  main.busy = 's-main';
  desktop.refresh();
  main.busy = null;
  mainSession.status = 'interrupted';
  mainSession.queuePaused = true;
  desktop.refresh();
  assert.deepEqual(flashes(), [true, false, true, false, true, false], 'user-stopped turn does not flash');

  mainSession.status = 'running';
  mainSession.queuePaused = false;
  main.busy = 's-main';
  desktop.refresh();
  main.busy = null;
  mainSession.status = 'failed';
  mainSession.error = 'Usage limit reached.';
  mainSession.queuePaused = true;
  desktop.refresh();
  assert.deepEqual(flashes(), [true, false, true, false, true, false, true], 'failed or limit-paused turn flashes');
  setFocused(true);
  setFocused(false);

  mainSession.status = 'running';
  mainSession.error = null;
  mainSession.queuePaused = false;
  main.busy = 's-main';
  desktop.refresh();
  main.busy = null;
  mainSession.status = 'interrupted';
  mainSession.queuePaused = true;
  mainSession.queuePauseBudgetId = 'budget-1';
  desktop.refresh();
  assert.deepEqual(flashes(), [true, false, true, false, true, false, true, false, true], 'budget-paused turn flashes');
});

test('desktop notifications setting persists alongside On Exit and gates OS toasts and approval flashing', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-notify-'));
  try {
    const file = path.join(directory, 'runner-window.json');
    const first = fixture(file);
    assert.deepEqual(first.desktop.info().notifications, { supported: true, enabled: false });
    first.desktop.setOnExit('close');
    first.desktop.setNotifications(true);
    assert.throws(() => first.desktop.setNotifications('yes'), /desktop notifications/);
    const restored = fixture(file);
    assert.equal(restored.desktop.info().onExit, 'close', 'saving notifications keeps On Exit');
    assert.deepEqual(restored.desktop.info().notifications, { supported: true, enabled: true });
    restored.desktop.setOnExit('tray');
    assert.equal(fixture(file).desktop.info().notifications.enabled, true, 'saving On Exit keeps notifications');

    // Off by default: bot completion flashes only (no toast), mid-turn approvals neither flash nor toast.
    const mainSession = { id: 's-main', status: 'completed', error: null, queuePaused: false, queue: [], items: [] };
    const subSession = { id: 's-sub', status: 'running', error: null, queuePaused: false, queue: [], items: [] };
    const main = { agentId: 'main', busy: null, requests: new Map(), data: { sessions: [mainSession] } };
    const sub = { agentId: 'b1', busy: null, requests: new Map(), executionContext: true, data: { sessions: [subSession] } };
    const agents = {
      controllers: new Map([['main', main], ['b1', { agentId: 'b1', busy: null, requests: new Map(), data: { sessions: [] } }]]),
      groupRuns: new Map(),
      allControllers: () => [main, sub],
      isMainBot: controller => controller === main,
      agentName: id => (id === 'main' ? 'Hub' : 'Builder'),
      canStartReply: () => true,
    };
    const host = fixture(undefined, {
      focused: false, visible: true,
      botActivity: () => userBotActivity(agents),
      approvals: () => pendingApprovals(agents),
    });
    const flashes = () => host.calls.filter(call => Array.isArray(call) && call[0] === 'flash').map(call => call[1]);
    main.busy = 's-main';
    host.desktop.refresh();
    main.requests.set('req-off', { id: 'req-off', params: { reason: 'Run npm test?' } });
    host.desktop.refresh();
    host.desktop.notifyApproval({ title: 'Allow folder?', body: 'Hub asks for another folder.' });
    assert.deepEqual(flashes(), [], 'mid-turn approvals do not flash while toggle is off');
    assert.equal(host.notifications.length, 0, 'no OS notifications while toggle is off');
    main.requests.clear();
    main.busy = null;
    host.desktop.refresh();
    assert.deepEqual(flashes(), [true], 'bot completion still flashes while toggle is off');
    assert.equal(host.notifications.length, 0);
    host.setFocused(true);
    host.setFocused(false);

    // Toggle ON: completion and mid-turn approvals both notify; clicking opens the bot; focus dismisses open toasts.
    host.desktop.setNotifications(true);
    main.busy = 's-main';
    host.desktop.refresh();
    sub.requests.set('req-1', { id: 'req-1', params: { reason: 'Run git status?' } });
    host.desktop.refresh();
    host.desktop.refresh(); // repeated refresh while still pending must not duplicate
    assert.equal(host.notifications.length, 1);
    assert.equal(host.notifications[0].options.title, 'Builder needs approval');
    assert.equal(host.notifications[0].options.body, 'Run git status?');
    assert.equal(host.notifications[0].options.icon, 'fixture');
    assert.equal(flashes().at(-1), true, 'mid-turn approval flashes when toggle is on');
    host.notifications[0].emit('click');
    assert.deepEqual(host.calls.slice(-4), ['show', 'focus', ['flash', false], ['bot', 'b1']]);

    // Focused window suppresses both flash and OS notification.
    sub.requests.set('req-2', { id: 'req-2', params: { reason: 'Run checks?' } });
    host.desktop.refresh();
    assert.equal(host.notifications.length, 1, 'focused window does not pop OS notifications');

    // Hidden to tray: skips flashFrame but still sends OS notification when bot finishes, and clicking restores Harness.
    host.setFocused(false);
    host.setVisible(false);
    const flashCountBeforeTray = flashes().length;
    sub.requests.clear();
    main.busy = null;
    mainSession.status = 'completed';
    host.desktop.refresh();
    assert.equal(flashes().length, flashCountBeforeTray, 'hidden-to-tray window does not call flashFrame');
    assert.equal(host.notifications.length, 2, 'hidden-to-tray window still sends OS notification');
    assert.equal(host.notifications[1].options.title, 'Hub is done');
    assert.equal(host.notifications[1].options.body, 'Finished its reply.');
    host.setVisible(true);
    host.setFocused(true);
    assert.equal(host.notifications[1].closed, true, 'focusing Harness closes open OS notifications');

    // Confirmation dialog (confirmation.ask) while unfocused flashes and notifies when toggle is on.
    host.setFocused(false);
    host.desktop.notifyApproval({ title: 'Allow settings change?', body: 'Hub wants to change mode.' });
    assert.equal(host.notifications.length, 3);
    assert.equal(host.notifications[2].options.title, 'Allow settings change?');
    assert.equal(flashes().at(-1), true);

    // Unsupported OS notifications (e.g. minimal Linux without daemon) still flash on approvals cleanly.
    const noDaemon = fixture(undefined, { focused: false, visible: true, notifySupported: false });
    assert.deepEqual(noDaemon.desktop.setNotifications(true), { supported: false, enabled: true });
    assert.equal(noDaemon.desktop.notifyApproval({ title: 'Approval', body: 'Check' }), true);
    assert.equal(noDaemon.notifications.length, 0);
    assert.deepEqual(noDaemon.calls.filter(c => Array.isArray(c) && c[0] === 'flash'), [['flash', true]]);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
