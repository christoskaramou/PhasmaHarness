const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { Updater } = require('../src/updater.cjs');
const { LATEST_URL } = require('../src/updates.cjs');

const DATA = Buffer.alloc(50000, 3);
const NAME = 'Phasma-Harness-Setup-0.2.0.exe';
const URL = `https://github.com/christoskaramou/PhasmaHarness/releases/download/v0.2.0/${NAME}`;
const RELEASE = { tag_name: 'v0.2.0', html_url: 'https://github.com/christoskaramou/PhasmaHarness/releases/tag/v0.2.0',
  assets: [{ name: NAME, size: DATA.length, digest: `sha256:${createHash('sha256').update(DATA).digest('hex')}`, browser_download_url: URL }] };

function setup(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-updater-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const log = { downloads: 0, spawned: [], quit: 0, states: [] };
  const fetch = async url => {
    if (url === LATEST_URL) return { status: 200, ok: true, json: async () => RELEASE };
    assert.equal(url, URL); log.downloads++; return new Response(DATA);
  };
  const spawn = (file, args) => {
    const child = new EventEmitter(); child.unref = () => {};
    log.spawned.push({ file, args }); setImmediate(() => child.emit(options.spawnFails ? 'error' : 'spawn', new Error('blocked')));
    return child;
  };
  let busy = false;
  const updater = new Updater({ current: '0.1.0', fetch, directory, installable: options.installable ?? true, busy: () => options.busy?.() ?? busy,
    pause: options.pause, quit: () => { log.quit++; options.quit?.(); }, spawn, launch: options.launch });
  updater.on('state', state => log.states.push(state.status));
  return { updater, log, directory, setBusy: value => { busy = value; } };
}

test('the installed app downloads, verifies, runs the installer silently and quits, only when asked and idle', async t => {
  const { updater, log, directory, setBusy } = setup(t);
  const result = await updater.check();
  assert.equal(result.installable, true);
  assert.equal(updater.state.status, 'available');
  assert.equal(log.downloads, 0, 'checking never downloads');
  setBusy(true);
  await assert.rejects(updater.install(), /Finish or stop the current turn first/);
  assert.equal(log.downloads, 0);
  setBusy(false);
  await updater.install();
  assert.equal(log.downloads, 1);
  assert.deepEqual(log.spawned, [{ file: path.join(directory, NAME), args: ['--updated', '/S', '--force-run'] }]);
  assert.equal(log.quit, 1);
  assert.deepEqual([...new Set(log.states)], ['available', 'downloading', 'installing']);
  assert.equal(updater.state.progress, 100);
});

test('install admission closes before the installer starts and reopens after a failed start', async t => {
  let paused = false, resumed = 0;
  const { updater, log } = setup(t, { spawnFails: true, pause: () => {
    paused = true;
    assert.equal(log.spawned.length, 0);
    return () => { paused = false; resumed++; };
  } });
  await updater.check();
  updater.on('state', state => { if (state.status === 'installing') assert.equal(paused, true); });
  await assert.rejects(updater.install(), /blocked/);
  assert.equal(resumed, 1);
  assert.equal(paused, false);
  assert.equal(log.quit, 0);
});

test('a quit error after installer launch keeps admission closed', async t => {
  let paused = false;
  const { updater, log } = setup(t, { pause: () => {
    paused = true;
    return () => { paused = false; };
  }, quit: () => { throw new Error('Quit failed'); } });
  await updater.check();
  await assert.rejects(updater.install(), /Quit failed/);
  assert.equal(log.spawned.length, 1);
  assert.equal(paused, true);
});

test('contained runners hand verified installers to the outside monitor before quitting', async t => {
  let handedOff = 0;
  const { updater, log } = setup(t, { launch: async file => {
    assert.ok(fs.readFileSync(file).equals(DATA), 'only the verified download is handed off');
    handedOff++;
  } });
  await updater.check();
  await updater.install();
  assert.equal(handedOff, 1);
  assert.equal(log.spawned.length, 0, 'the installer must not start inside the old runner job');
  assert.equal(log.quit, 1);
});

test('uncertain installer handoffs keep admission paused; a confirmed refusal permits retry', async t => {
  for (const uncertain of [false, true]) {
    let paused = false;
    const { updater, log } = setup(t, {
      pause: () => { paused = true; return () => { paused = false; }; },
      launch: async () => { throw Object.assign(new Error('Installer handoff was not confirmed.'), { launchUncertain: uncertain }); },
    });
    await updater.check();
    await assert.rejects(updater.install(), /handoff was not confirmed/);
    assert.equal(paused, uncertain);
    assert.equal(log.quit, 0);
  }
});

test('a failed installer start keeps the app running; a turn that starts during the download postpones the install', async t => {
  const failing = setup(t, { spawnFails: true });
  await failing.updater.check();
  await assert.rejects(failing.updater.install(), /Could not start the installer/);
  assert.equal(failing.log.quit, 0);
  assert.equal(failing.updater.state.status, 'error');
  let calls = 0;
  const racing = setup(t, { busy: () => calls++ > 0 });
  await racing.updater.check();
  await assert.rejects(racing.updater.install(), /A turn started during the download/);
  assert.equal(racing.log.spawned.length, 0);
  assert.ok(fs.existsSync(path.join(racing.directory, NAME)), 'the verified installer is kept for the next attempt');
});

test('a source folder or an unusable asset only reports the release', async t => {
  const { updater, log } = setup(t, { installable: false });
  const result = await updater.check();
  assert.equal(result.newer, true);
  assert.equal(result.installable, false);
  await assert.rejects(updater.install(), /installed app/);
  assert.equal(log.downloads, 0);
});

test('old installers and unfinished downloads are removed at start; a newer one is kept', async t => {
  const { updater, directory } = setup(t);
  for (const name of ['Phasma-Harness-Setup-0.0.9.exe', 'Phasma-Harness-Setup-0.1.0.exe', 'Phasma-Harness-Setup-0.2.0.exe', 'Phasma-Harness-Setup-0.2.0.exe.partial', 'notes.txt'])
    fs.writeFileSync(path.join(directory, name), 'x');
  updater.cleanup();
  assert.deepEqual(fs.readdirSync(directory).sort(), ['Phasma-Harness-Setup-0.2.0.exe', 'notes.txt']);
  new Updater({ current: '0.1.0', directory: path.join(directory, 'missing') }).cleanup();
});

test('clearing old downloads while an update is downloading leaves that download alone, so the install still runs', async t => {
  // 25 Sep, 0.1.3 → 0.1.4: Update and restart was clicked before start-up had finished; the start-up cleanup then
  // deleted the unfinished download and the install failed with ENOENT on renaming it.
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-updater-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.writeFileSync(path.join(directory, 'Phasma-Harness-Setup-0.0.9.exe'), 'old');
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const fetch = async url => {
    if (url === LATEST_URL) return { status: 200, ok: true, json: async () => RELEASE };
    const body = new ReadableStream({ async start(controller) {
      controller.enqueue(DATA.subarray(0, 1000));
      await gate; // the rest arrives once the cleanup has run
      controller.enqueue(DATA.subarray(1000)); controller.close();
    } });
    return new Response(body);
  };
  let quit = 0;
  const spawn = () => { const child = new EventEmitter(); child.unref = () => {}; setImmediate(() => child.emit('spawn')); return child; };
  const updater = new Updater({ current: '0.1.0', fetch, directory, installable: true, quit: () => quit++, spawn });
  await updater.check();
  const installing = updater.install();
  for (let i = 0; i < 100 && !fs.existsSync(path.join(directory, NAME + '.partial')); i++) await new Promise(r => setTimeout(r, 10));
  assert.ok(fs.existsSync(path.join(directory, NAME + '.partial')), 'the download is under way');
  updater.cleanup();
  assert.ok(fs.existsSync(path.join(directory, NAME + '.partial')), 'the unfinished download is kept');
  release();
  await installing;
  assert.equal(quit, 1, 'the installer ran');
  updater.cleanup();
  assert.equal(fs.existsSync(path.join(directory, 'Phasma-Harness-Setup-0.0.9.exe')), false, 'older installers are still cleared when idle');
});


test('agent checks request user confirmation without downloading or bypassing active work', async t => {
  const { updater, log, setBusy } = setup(t);
  setBusy(true);
  const result = await updater.checkFromAgent();
  assert.equal(result.current, '0.1.0');
  assert.equal(result.latest, '0.2.0');
  assert.equal(result.confirmationRequired, true);
  assert.equal(updater.state.confirmationRequest, 1);
  await updater.check();
  assert.equal(updater.state.confirmationRequest, 1);
  await updater.checkFromAgent();
  assert.equal(updater.state.confirmationRequest, 2);
  assert.equal(log.downloads, 0);
  assert.equal(log.quit, 0);
  await assert.rejects(updater.install(), /Finish or stop/);
  setBusy(false);
  await updater.install();
  assert.equal(log.downloads, 1);
});

test('a check that finishes during a download keeps the download state; a new version clears the agent request', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-updater-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  let release = RELEASE, holdCheck = false, releaseCheck = null, releaseDownload = null;
  let markCheckStarted, markDownloadStarted;
  const checkStarted = new Promise(resolve => { markCheckStarted = resolve; });
  const downloadStarted = new Promise(resolve => { markDownloadStarted = resolve; });
  const fetch = async url => {
    if (url === LATEST_URL) {
      if (holdCheck) await new Promise(resolve => { releaseCheck = resolve; markCheckStarted(); });
      return { status: 200, ok: true, json: async () => release };
    }
    await new Promise(resolve => { releaseDownload = resolve; markDownloadStarted(); });
    return new Response(DATA);
  };
  const spawn = () => {
    const child = new EventEmitter(); child.unref = () => {};
    setImmediate(() => child.emit('spawn'));
    return child;
  };
  const updater = new Updater({ current: '0.1.0', fetch, directory, installable: true, quit: () => {}, spawn });

  await updater.checkFromAgent();
  assert.equal(updater.state.confirmationRequest, 1);
  release = { ...RELEASE, tag_name: 'v0.3.0' };
  await updater.check();
  assert.equal(updater.state.confirmationRequest, 0, 'the agent request was for another version');
  release = RELEASE;
  await updater.check();

  holdCheck = true;
  const checking = updater.check();
  holdCheck = false;
  const installing = updater.install();
  await Promise.all([checkStarted, downloadStarted]);
  releaseCheck();
  await checking;
  assert.equal(updater.state.status, 'downloading', 'a late check result does not reset the download banner');
  releaseDownload();
  await installing;
});

test('agent checks do not offer installation for source runs or current versions', async t => {
  const { updater, log } = setup(t, { installable: false });
  assert.equal((await updater.checkFromAgent()).confirmationRequired, false);
  assert.equal(updater.state.confirmationRequest, undefined);
  updater.current = '0.2.0';
  const result = await updater.checkFromAgent();
  assert.equal(result.newer, false);
  assert.match(result.message, /up to date/);
  assert.equal(log.downloads, 0);
});


test('the updater reports the specific blocker and rechecks it after downloading', async t => {
  let reason = 'Resolve the pending permission request before updating.';
  const { updater, log } = setup(t, { busy: () => reason });
  await updater.check();
  await assert.rejects(updater.install(), /pending permission request/);
  assert.equal(log.downloads, 0);
  reason = null;
  updater.on('state', state => { if (state.status === 'downloading') reason = 'Wait for process cleanup before updating.'; });
  await assert.rejects(updater.install(), /process cleanup/);
  assert.equal(log.quit, 0);
  assert.equal(log.spawned.length, 0);
});
