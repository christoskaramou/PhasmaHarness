const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { RunnerWindow, createLiveVoiceBridge, dispatchLiveVoiceTask, userBotActivity, pendingApprovals, autostart, loginOptions, hasPendingWork, backupStores } = require('../src/runner.cjs');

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

function liveVoiceBridgeFixture({ useActiveGetter = true } = {}) {
  const mainSession = { id: 's-main', threadId: 't-main', status: 'completed', error: null, queuePaused: false, queue: [], items: [] };
  const otherSession = { id: 's-other', threadId: 't-other', status: 'completed', error: null, queuePaused: false, queue: [], items: [] };
  const subSession = { id: 's-sub', threadId: 't-sub', status: 'completed', error: null, queuePaused: false, queue: [], items: [], delegation: null };
  const unrelatedSubSession = { id: 's-unrel', threadId: 't-unrel', status: 'completed', error: null, queuePaused: false, queue: [], items: [], delegation: null };
  const makeWorker = (agentId, sessions, extra = {}) => ({
    agentId,
    busy: null,
    activeTurns: new Map(),
    requests: new Map(),
    data: { sessions },
    session(id) {
      const found = this.data.sessions.find(s => s.id === id);
      if (!found) throw new Error('Session not found');
      return found;
    },
    ...extra,
  });
  const main = makeWorker('main', [mainSession, otherSession]);
  const sub = makeWorker('w1', [subSession, unrelatedSubSession]);
  const names = { main: 'Hub', w1: 'Worker' };
  const agents = Object.assign(new EventEmitter(), {
    controllers: new Map([['main', main], ['w1', sub]]),
    groupRuns: new Map(),
    allControllers: () => [main, sub],
    owner(sessionId) {
      for (const worker of [main, sub]) {
        if (worker.data.sessions.some(s => s.id === sessionId)) return worker;
      }
      throw new Error('Unknown session');
    },
    agentName: id => names[id] || id,
    isMainBot: controller => controller === main,
    canStartReply: () => true,
  });
  const updates = [];
  const liveVoice = new EventEmitter();
  liveVoice.session = null;
  if (useActiveGetter) {
    Object.defineProperty(liveVoice, 'activeSessionId', {
      configurable: true,
      get() { return this.session && !this.session.closing ? this.session.sessionId : null; },
    });
  }
  liveVoice.notifyUpdate = payload => updates.push(payload);
  const bridge = createLiveVoiceBridge({ agents, liveVoice });
  return { agents, liveVoice, bridge, updates, main, sub, mainSession, otherSession, subSession, unrelatedSubSession };
}

test('live voice bridge ignores pre-existing history and approvals when a call starts', () => {
  const { agents, liveVoice, bridge, updates, main, mainSession } = liveVoiceBridgeFixture();
  try {
    mainSession.items.push({ id: 'old-msg', type: 'agentMessage', text: 'Earlier reply before call.' });
    main.requests.set('req-old', { id: 'req-old', method: 'commandExecution/requestApproval', params: { threadId: 't-main', reason: 'Old approval' } });

    liveVoice.session = { id: 'call-1', sessionId: 's-main', closing: false };
    liveVoice.emit('event', { type: 'liveState', id: 'call-1', state: 'listening' });
    agents.emit('state');
    assert.deepEqual(updates, [], 'pre-existing messages and approvals must not be re-announced');

    // Ending and starting a new live call re-baselines cleanly.
    liveVoice.session = null;
    liveVoice.emit('event', { type: 'liveState', id: 'call-1', state: 'idle' });
    mainSession.items.push({ id: 'between-calls', type: 'agentMessage', text: 'Posted while voice was off.' });
    liveVoice.session = { id: 'call-2', sessionId: 's-main', closing: false };
    liveVoice.emit('event', { type: 'liveState', id: 'call-2', state: 'listening' });
    agents.emit('state');
    assert.deepEqual(updates, [], 'messages posted between calls are baselined and not re-narrated');
  } finally {
    bridge.dispose();
  }
});

test('live voice bridge narrates owning bot and delegated sub-bot approvals once without duplicates', () => {
  const { agents, liveVoice, bridge, updates, main, sub, subSession } = liveVoiceBridgeFixture();
  try {
    liveVoice.session = { id: 'call-1', sessionId: 's-main', closing: false };
    liveVoice.emit('event', { type: 'liveState', id: 'call-1', state: 'listening' });

    // Owning bot approval matching session threadId is narrated; other threadId on same bot is ignored.
    main.requests.set('req-other', { id: 'req-other', method: 'fileChange/requestApproval', params: { threadId: 't-other', reason: 'Other chat edit' } });
    main.requests.set('req-1', { id: 'req-1', method: 'commandExecution/requestApproval', params: { threadId: 't-main', reason: '  Run   npm test?  ' } });
    agents.emit('state');
    agents.emit('state'); // still pending -> must not re-announce
    assert.deepEqual(updates, [{
      sessionId: 's-main',
      kind: 'approval',
      botName: 'Hub',
      detail: 'Run npm test?',
    }]);

    // Delegated sub-bot approval matching linked session is narrated (with method fallback); unrelated sub-bot thread is ignored.
    subSession.delegation = { id: 'job-1', source: 's-main', delivered: false };
    sub.requests.set('sub-unrel', { id: 'sub-unrel', method: 'fileChange/requestApproval', params: { threadId: 't-unrel' } });
    sub.requests.set('sub-1', { id: 'sub-1', method: 'fileChange/requestApproval', params: { threadId: 't-sub' } });
    agents.emit('state');
    agents.emit('state');
    assert.deepEqual(updates.slice(1), [{
      sessionId: 's-main',
      kind: 'approval',
      botName: 'Worker',
      detail: 'edit files',
    }]);

    // Command execution fallback without reason includes command snippet, router/tool and default fallbacks work too.
    main.requests.set('req-cmd', { id: 'req-cmd', method: 'item/commandExecution/requestApproval', params: { threadId: 't-main', command: 'git status' } });
    main.requests.set('req-tool', { id: 'req-tool', method: 'router/tool/requestApproval', params: {} });
    main.requests.set('req-def', { id: 'req-def', method: 'custom/approval', params: {} });
    agents.emit('state');
    assert.deepEqual(updates.slice(2).map(u => u.detail), ['run a command: git status', 'use a tool', 'continue']);
  } finally {
    bridge.dispose();
  }
});

test('live voice bridge narrates bot completion and ignores liveVoice and internal messages', () => {
  const { agents, liveVoice, bridge, updates, main, mainSession } = liveVoiceBridgeFixture();
  try {
    liveVoice.session = { id: 'call-1', sessionId: 's-main', closing: false };
    liveVoice.emit('event', { type: 'liveState', id: 'call-1', state: 'listening' });

    // Live-voice transcript turn alone never triggers a completion update.
    mainSession.items.push({ id: 'lv-1', type: 'agentMessage', liveVoice: true, text: 'Sure, checking now.' });
    agents.emit('state');
    assert.deepEqual(updates, []);

    // Workspace bot starts and finishes a turn, with an internal and a liveVoice message appended after its real reply.
    main.busy = 's-main';
    agents.emit('state');
    mainSession.items.push({ id: 'bot-1', type: 'agentMessage', text: 'All 12 tests passed.' });
    mainSession.items.push({ id: 'int-1', type: 'agentMessage', internal: true, text: 'Internal note.' });
    mainSession.items.push({ id: 'lv-2', type: 'agentMessage', liveVoice: true, text: 'Live transcript.' });
    main.busy = null;
    mainSession.status = 'completed';
    agents.emit('state');
    agents.emit('state'); // repeated state event must not duplicate
    assert.deepEqual(updates, [{
      sessionId: 's-main',
      kind: 'completed',
      botName: 'Hub',
      text: 'All 12 tests passed.',
    }]);

    // A liveVoice-only turn while briefly active does not loop back as a bot completion.
    main.busy = 's-main';
    agents.emit('state');
    mainSession.items.push({ id: 'lv-3', type: 'agentMessage', liveVoice: true, text: 'Spoken reply.' });
    main.busy = null;
    agents.emit('state');
    assert.equal(updates.length, 1);
  } finally {
    bridge.dispose();
  }
});

test('live voice bridge waits for delegated sub-bot work and narrates once the main bot finishes', () => {
  const { agents, liveVoice, bridge, updates, main, sub, mainSession, subSession } = liveVoiceBridgeFixture();
  try {
    liveVoice.session = { id: 'call-1', sessionId: 's-main', closing: false };
    liveVoice.emit('event', { type: 'liveState', id: 'call-1', state: 'listening' });

    main.busy = 's-main';
    agents.emit('state');
    mainSession.items.push({ id: 'mid-1', type: 'agentMessage', text: 'Delegating to Worker now.' });
    subSession.delegation = { id: 'job-1', source: 's-main', delivered: false };
    sub.busy = 's-sub';
    main.busy = null; // main pauses while sub-bot runs
    agents.emit('state');
    assert.deepEqual(updates, [], 'must not prematurely narrate while delegated sub-bot is still running');

    // Sub-bot finishes and queues reply for main bot.
    mainSession.queue.push({ id: 'reply-1', agentReply: true });
    sub.busy = null;
    subSession.delegation.delivered = true;
    agents.emit('state');
    assert.deepEqual(updates, [], 'must not narrate while reply is queued for main bot');

    // Main bot processes reply and posts final answer.
    mainSession.queue.length = 0;
    main.busy = 's-main';
    agents.emit('state');
    mainSession.items.push({ id: 'final-1', type: 'agentMessage', text: 'Refactor complete and verified.' });
    main.busy = null;
    mainSession.status = 'completed';
    agents.emit('state');
    assert.deepEqual(updates, [{
      sessionId: 's-main',
      kind: 'completed',
      botName: 'Hub',
      text: 'Refactor complete and verified.',
    }]);
  } finally {
    bridge.dispose();
  }
});

test('live voice bridge narrates needs-input, failed, and budget pauses, and stays silent on manual Stop', () => {
  const { agents, liveVoice, bridge, updates, main, mainSession } = liveVoiceBridgeFixture();
  try {
    liveVoice.session = { id: 'call-1', sessionId: 's-main', closing: false };
    liveVoice.emit('event', { type: 'liveState', id: 'call-1', state: 'listening' });

    // needs-input
    main.busy = 's-main';
    agents.emit('state');
    mainSession.items.push({ id: 'q-1', type: 'agentMessage', text: 'Should I keep the legacy export?' });
    mainSession.job = { status: 'needs-input' };
    main.busy = null;
    agents.emit('state');
    assert.deepEqual(updates[0], {
      sessionId: 's-main',
      kind: 'needs-input',
      botName: 'Hub',
      text: 'Should I keep the legacy export?',
    });

    // failed
    mainSession.job = null;
    main.busy = 's-main';
    agents.emit('state');
    main.busy = null;
    mainSession.status = 'failed';
    mainSession.error = 'Usage limit reached.';
    agents.emit('state');
    assert.deepEqual(updates[1], {
      sessionId: 's-main',
      kind: 'failed',
      botName: 'Hub',
      detail: 'Usage limit reached.',
    });

    // manual Stop -> silent
    mainSession.status = 'running';
    mainSession.error = null;
    mainSession.queuePaused = false;
    main.busy = 's-main';
    agents.emit('state');
    main.busy = null;
    mainSession.status = 'interrupted';
    mainSession.queuePaused = true;
    mainSession.items.push({ id: 'stop-1', type: 'agentMessage', text: 'Partial stopped output.' });
    agents.emit('state');
    assert.equal(updates.length, 2, 'manual stop must stay silent');

    // budget pause without a new bot message -> failed detail
    mainSession.status = 'running';
    mainSession.queuePaused = false;
    main.busy = 's-main';
    agents.emit('state');
    main.busy = null;
    mainSession.status = 'interrupted';
    mainSession.queuePaused = true;
    mainSession.queuePauseBudgetId = 'budget-1';
    agents.emit('state');
    assert.deepEqual(updates[2], {
      sessionId: 's-main',
      kind: 'failed',
      botName: 'Hub',
      detail: 'Paused at its time budget.',
    });
  } finally {
    bridge.dispose();
  }
});

test('live voice bridge handles fast synchronous noteDispatch completion, session fallback, and clean dispose', () => {
  const { agents, liveVoice, bridge, updates, mainSession } = liveVoiceBridgeFixture({ useActiveGetter: false });
  assert.equal(agents.listenerCount('state'), 1);
  assert.equal(liveVoice.listenerCount('event'), 1);

  // Stub without activeSessionId getter uses liveVoice.session.sessionId fallback.
  liveVoice.session = { id: 'call-fast', sessionId: 's-main', closing: false };
  bridge.noteDispatch('s-main');
  mainSession.items.push({ id: 'fast-1', type: 'agentMessage', text: 'Quick synchronous reply.' });
  bridge.sync();
  assert.deepEqual(updates, [{
    sessionId: 's-main',
    kind: 'completed',
    botName: 'Hub',
    text: 'Quick synchronous reply.',
  }]);

  // Fallback event resets state when session closes.
  liveVoice.session = { id: 'call-fast', sessionId: 's-main', closing: true };
  liveVoice.emit('event', { type: 'liveFallback', id: 'call-fast' });

  bridge.dispose();
  assert.equal(agents.listenerCount('state'), 0);
  assert.equal(liveVoice.listenerCount('event'), 0);

  // Further events after dispose do nothing.
  liveVoice.session = { id: 'call-after', sessionId: 's-main', closing: false };
  mainSession.items.push({ id: 'after-1', type: 'agentMessage', text: 'Should not be narrated.' });
  agents.emit('state');
  assert.equal(updates.length, 1);
});

test('dispatchLiveVoiceTask returns immediately for slow turns, surfaces fast rejections and queues, and reports late failures', async () => {
  const makeFixture = (sendImpl, { archived = false, subBot = false } = {}) => {
    const session = { id: 's-main', status: 'idle', error: null, archived };
    const sent = [];
    const worker = {
      agentId: subBot ? 'sub-1' : 'main',
      session(id) {
        if (id !== session.id) throw new Error('Unknown session.');
        return session;
      },
      send(payload) {
        sent.push(payload);
        return sendImpl(payload, session);
      },
    };
    let synced = 0;
    const agents = {
      owner: id => { if (id !== session.id) throw new Error('Unknown session.'); return worker; },
      profile: id => (id === 'sub-1' ? { id, createdBy: 'main' } : null),
      isSubBot: profile => !!profile?.createdBy,
      agentName: () => 'Hub',
      sync: () => { synced++; },
    };
    const bridgeCalls = [];
    const voiceBridge = {
      noteDispatch: id => bridgeCalls.push(['noteDispatch', id]),
      sync: () => bridgeCalls.push(['sync']),
    };
    const updates = [];
    const liveVoice = {
      activeSessionId: 's-main',
      notifyUpdate: payload => updates.push(payload),
    };
    const warnings = [];
    const log = { warn: (msg, meta) => warnings.push([msg, meta]) };
    return { session, sent, worker, agents, voiceBridge, bridgeCalls, liveVoice, updates, warnings, log, getSynced: () => synced };
  };

  // 1. Slow CLI/API turn returns promptly without awaiting worker.send() completion, then syncs when done.
  let resolveSlow;
  const slow = makeFixture(() => new Promise(resolve => { resolveSlow = resolve; }));
  const slowResult = await dispatchLiveVoiceTask({
    agents: slow.agents, sessionId: 's-main', request: 'Run tests',
    voiceBridge: slow.voiceBridge, liveVoice: slow.liveVoice, log: slow.log,
  });
  assert.deepEqual(slowResult, { ok: true, status: 'sent', summary: 'Sent to the workspace bot.' });
  assert.deepEqual(slow.sent, [{ id: 's-main', text: 'Run tests', task: 'on', spoken: true }]);
  assert.equal(slow.getSynced(), 1);
  assert.deepEqual(slow.bridgeCalls, [['noteDispatch', 's-main'], ['sync']]);
  resolveSlow({ ok: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(slow.bridgeCalls, [['noteDispatch', 's-main'], ['sync'], ['sync']]);
  assert.deepEqual(slow.updates, []);

  // 2. Microtask and synchronous validation rejections surface immediately to ask_bot.
  const microReject = makeFixture(async () => { throw new Error('The queue is full'); });
  await assert.rejects(
    dispatchLiveVoiceTask({ agents: microReject.agents, sessionId: 's-main', request: 'More work', voiceBridge: microReject.voiceBridge, liveVoice: microReject.liveVoice, log: microReject.log }),
    /The queue is full/,
  );
  assert.deepEqual(microReject.updates, []);
  assert.deepEqual(microReject.warnings, []);

  const syncThrow = makeFixture(() => { throw new Error('Another turn is running'); });
  await assert.rejects(
    dispatchLiveVoiceTask({ agents: syncThrow.agents, sessionId: 's-main', request: 'Overlap', voiceBridge: syncThrow.voiceBridge, liveVoice: syncThrow.liveVoice, log: syncThrow.log }),
    /Another turn is running/,
  );

  // Sub-bot, archived, and closing-app dispatches are rejected before calling worker.send().
  const closing = makeFixture(() => { throw new Error('should not send'); });
  closing.agents.closing = true;
  await assert.rejects(
    dispatchLiveVoiceTask({ agents: closing.agents, sessionId: 's-main', request: 'Hi', voiceBridge: closing.voiceBridge, liveVoice: closing.liveVoice, log: closing.log }),
    /^Error: The app is closing\.$/,
  );
  assert.equal(closing.sent.length, 0);

  const sub = makeFixture(() => { throw new Error('should not send'); }, { subBot: true });
  await assert.rejects(
    dispatchLiveVoiceTask({ agents: sub.agents, sessionId: 's-main', request: 'Hi', voiceBridge: sub.voiceBridge, liveVoice: sub.liveVoice, log: sub.log }),
    /only that bot gives it work/,
  );
  assert.equal(sub.sent.length, 0);

  const archived = makeFixture(() => { throw new Error('should not send'); }, { archived: true });
  await assert.rejects(
    dispatchLiveVoiceTask({ agents: archived.agents, sessionId: 's-main', request: 'Hi', voiceBridge: archived.voiceBridge, liveVoice: archived.liveVoice, log: archived.log }),
    /Choose an active chat/,
  );
  assert.equal(archived.sent.length, 0);

  // 3. Immediate queued response returns status: 'queued'.
  const queued = makeFixture(async () => ({ queued: true }));
  const queuedResult = await dispatchLiveVoiceTask({
    agents: queued.agents, sessionId: 's-main', request: 'Queue this',
    voiceBridge: queued.voiceBridge, liveVoice: queued.liveVoice, log: queued.log,
  });
  assert.deepEqual(queuedResult, { ok: true, status: 'queued', summary: 'Queued for the workspace bot.' });

  // 4. Late async rejection after dispatch returns logs a warning and notifies liveVoice without unhandledRejection.
  let rejectLate;
  const late = makeFixture(() => new Promise((_resolve, reject) => { rejectLate = reject; }));
  let unhandled = null;
  const onUnhandled = reason => { unhandled = reason; };
  process.on('unhandledRejection', onUnhandled);
  try {
    const lateResult = await dispatchLiveVoiceTask({
      agents: late.agents, sessionId: 's-main', request: 'Slow fail',
      voiceBridge: late.voiceBridge, liveVoice: late.liveVoice, log: late.log,
    });
    assert.equal(lateResult.status, 'sent');
    rejectLate(new Error('Provider crashed mid-turn'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(unhandled, null, 'late send rejection must never become an unhandledRejection');
    assert.equal(late.warnings.length, 1);
    assert.equal(late.warnings[0][0], 'Live voice task failed');
    assert.deepEqual(late.updates, [{
      sessionId: 's-main',
      kind: 'failed',
      botName: 'Hub',
      detail: 'Provider crashed mid-turn',
    }]);

    // If session already recorded failure state, late handler does not duplicate notifyUpdate.
    let rejectAlreadyFailed;
    const alreadyFailed = makeFixture(() => new Promise((_resolve, reject) => { rejectAlreadyFailed = reject; }));
    await dispatchLiveVoiceTask({
      agents: alreadyFailed.agents, sessionId: 's-main', request: 'Already failed',
      voiceBridge: alreadyFailed.voiceBridge, liveVoice: alreadyFailed.liveVoice, log: alreadyFailed.log,
    });
    alreadyFailed.session.status = 'failed';
    alreadyFailed.session.error = 'CLI exited 1';
    rejectAlreadyFailed(new Error('CLI exited 1'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(alreadyFailed.warnings.length, 1);
    assert.deepEqual(alreadyFailed.updates, []);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('sendCLI hands off mid-turn liveVoice exchanges on the next CLI turn once without duplicating them later', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-live-voice-handoff-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'sessions.json');
  const { Controller } = require('../src/controller.cjs');
  const client = Object.assign(new EventEmitter(), { start: async () => {}, call: async () => ({}), close() {} });
  const controller = new Controller(file, directory, client, { cancel() {}, close() {}, jev: null });
  t.after(() => controller.close());

  const session = controller.create(directory, 'workspace-write');
  const prompts = [];
  let turn = 0;
  controller.claude.run = async ({ prompt, onEvent }) => {
    turn++;
    prompts.push(prompt);
    onEvent({ type: 'system', session_id: 'cli-sess-voice' });
    if (turn === 1) {
      // Appended mid-turn before sendCLI appends its own answer and advances claudeLastItem.
      controller.recordLiveVoiceTurn(session.id, {
        engine: 'gemini',
        label: 'Gemini Live',
        userText: 'Mid-turn voice question about deploy',
        assistantText: 'Mid-turn voice reply about staging',
      });
    }
    return { result: `CLI reply ${turn}` };
  };

  const selected = { provider: 'claude-cli', model: 'claude-sonnet-4-6', label: 'Claude Sonnet' };
  const runTurn = (id, text) => {
    session.pendingMessage = { id, clientId: id, type: 'userMessage', pending: true, content: [{ type: 'text', text }] };
    return controller.sendCLI(session, selected, text, [], id, null, null);
  };

  await runTurn('u1', 'First CLI turn');
  const voiceItems = session.items.filter(item => item.liveVoice);
  assert.equal(voiceItems.length, 2, 'recordLiveVoiceTurn appended user and assistant liveVoice items');
  const lastIndex = session.items.findIndex(item => item.id === session.claudeLastItem);
  assert.ok(lastIndex > session.items.indexOf(voiceItems[1]), 'claudeLastItem advanced past mid-turn liveVoice items');

  await runTurn('u2', 'Second CLI turn');
  assert.match(prompts[1], /Mid-turn voice question about deploy/, 'next CLI handoff includes mid-turn liveVoice user item');
  assert.match(prompts[1], /Mid-turn voice reply about staging/, 'next CLI handoff includes mid-turn liveVoice assistant item');
  assert.doesNotMatch(prompts[1], /CLI reply 1/, 'already-seen CLI reply before claudeLastItem is not re-sent');
  assert.ok(voiceItems.every(item => (session.claudeDelegatedItems || []).includes(item.id)), 'seen liveVoice item ids are recorded in historyKey');

  await runTurn('u3', 'Third CLI turn');
  assert.doesNotMatch(prompts[2], /Mid-turn voice question about deploy/, 'already-handed-off liveVoice user item is not duplicated');
  assert.doesNotMatch(prompts[2], /Mid-turn voice reply about staging/, 'already-handed-off liveVoice assistant item is not duplicated');
});
