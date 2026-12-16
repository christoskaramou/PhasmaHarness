const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fork, spawnSync } = require('node:child_process');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const { containRunner, handoffRestart } = require('../src/runner-containment.cjs');
const { buildDiagnostics } = require('../src/diagnostics.cjs');

const root = path.join(__dirname, '..');
const launchScript = path.join(root, 'src', 'launch-win.ps1');
const systemModules = path.join(process.env.WINDIR || 'C:/Windows', 'System32', 'WindowsPowerShell', 'v1.0');
const powershell = path.join(systemModules, 'powershell.exe');

async function containedRestartFixture() {
  const info = await containRunner();
  process.send({ runner: process.pid, helperPid: info.helperPid });
  process.on('message', async command => {
    if (command?.restart) {
      try {
        await info.relaunch(process.execPath, command.restart, command.cwd, command.stderrLog);
        process.exit(0);
      } catch (error) {
        process.stderr.write(error.stack + '\n');
        process.exit(1);
      }
    }
  });
}

if (process.argv.includes('--contained-restart-stderr')) {
  containedRestartFixture().catch(error => {
    process.stderr.write(error.stack + '\n');
    process.exit(1);
  });
} else {
  const tree = require('../src/process-tree.cjs');

  function runLauncher(args, extraEnv = {}) {
    const env = { ...process.env, PSModulePath: path.join(systemModules, 'Modules'), ...extraEnv };
    delete env.NODE_TEST_CONTEXT;
    return spawnSync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', launchScript, ...args], {
      windowsHide: true,
      encoding: 'utf8',
      timeout: 15000,
      env,
    });
  }

  async function waitFor(predicate, timeoutMs = 10000, stepMs = 50) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      if (predicate()) return true;
      await new Promise(resolve => setTimeout(resolve, stepMs));
    }
    return predicate();
  }

  test('src/launch-win.ps1 captures stderr, clears ELECTRON_RUN_AS_NODE, handles spaces and allows concurrent appends',
    { skip: process.platform !== 'win32', timeout: 30000 }, async t => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness stderr test '));
      const appDir = path.join(dir, 'app folder');
      const dataDir = path.join(dir, 'data dir');
      const logFile = path.join(dir, 'custom logs', 'stderr.log');
      const gateFile = path.join(dir, 'release.gate');
      fs.mkdirSync(appDir, { recursive: true });
      fs.writeFileSync(path.join(appDir, 'index.js'), `
        const fs = require('node:fs');
        const [tag, doneFile, gateFile, ...rest] = process.argv.slice(2);
        process.stderr.write('START:' + tag + '|NODE_MODE=' + (process.env.ELECTRON_RUN_AS_NODE || '') + '|REST=' + rest.join(',') + '\\n');
        const poll = setInterval(() => {
          if (!gateFile || fs.existsSync(gateFile)) {
            clearInterval(poll);
            process.stderr.write('END:' + tag + '\\n');
            if (doneFile) fs.writeFileSync(doneFile, String(process.pid));
            process.exit(0);
          }
        }, 30);
        setTimeout(() => process.exit(2), 15000).unref();
      `);
      t.after(() => {
        try { fs.writeFileSync(gateFile, 'go'); } catch {}
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      });

      const doneA = path.join(dir, 'done-a.txt');
      const doneB = path.join(dir, 'done-b.txt');
      const launchA = runLauncher(
        ['-AppFolder', appDir, '-Executable', process.execPath, '-LogFile', logFile, 'procA', doneA, gateFile, 'arg with spaces', 'trail\\'],
        { ELECTRON_RUN_AS_NODE: '1' }
      );
      assert.equal(launchA.status, 0, launchA.stderr || launchA.stdout);

      // Wait until procA has written its first stderr line and is still holding the log handle open.
      assert.ok(await waitFor(() => fs.existsSync(logFile) && fs.readFileSync(logFile, 'utf8').includes('START:procA')),
        'first process writes stderr while running');

      // Launch a second concurrent process targeting the exact same stderr.log (must not hit sharing violation).
      const launchB = runLauncher(
        ['-AppFolder', appDir, '-Executable', process.execPath, '-LogFile', logFile, 'procB', doneB, gateFile, 'second'],
        { ELECTRON_RUN_AS_NODE: '1' }
      );
      assert.equal(launchB.status, 0, launchB.stderr || launchB.stdout);

      assert.ok(await waitFor(() => fs.readFileSync(logFile, 'utf8').includes('START:procB')),
        'second concurrent process appends stderr without sharing violation');

      fs.writeFileSync(gateFile, 'release');
      assert.ok(await waitFor(() => fs.existsSync(doneA) && fs.existsSync(doneB)), 'both processes exited cleanly');
      assert.ok(await waitFor(() => {
        const text = fs.readFileSync(logFile, 'utf8');
        return text.includes('END:procA') && text.includes('END:procB');
      }), 'final stderr lines flushed from both concurrent processes');

      const text = fs.readFileSync(logFile, 'utf8');
      assert.match(text, /START:procA\|NODE_MODE=\|REST=arg with spaces,trail\\/);
      assert.match(text, /START:procB\|NODE_MODE=\|REST=second/);

      // Also verify default log path honors PHASMA_HARNESS_DATA_DIR when -LogFile is omitted.
      const doneC = path.join(dir, 'done-c.txt');
      const launchC = runLauncher(
        ['-AppFolder', appDir, '-Executable', process.execPath, 'procC', doneC, gateFile],
        { PHASMA_HARNESS_DATA_DIR: dataDir }
      );
      assert.equal(launchC.status, 0, launchC.stderr || launchC.stdout);
      const defaultLog = path.join(dataDir, 'logs', 'stderr.log');
      assert.ok(await waitFor(() => fs.existsSync(doneC) && fs.existsSync(defaultLog) && fs.readFileSync(defaultLog, 'utf8').includes('END:procC')),
        'default log path uses PHASMA_HARNESS_DATA_DIR\\logs\\stderr.log');
    });

  test('src/launch-win.ps1 rotates stderr.log above 1 MB keeping .1 and .2 backups',
    { skip: process.platform !== 'win32', timeout: 20000 }, async t => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-stderr-rotate-'));
      const appDir = path.join(dir, 'app');
      const logFile = path.join(dir, 'logs', 'stderr.log');
      const doneFile = path.join(dir, 'done.txt');
      fs.mkdirSync(appDir, { recursive: true });
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      fs.writeFileSync(path.join(appDir, 'index.js'), `
        const fs = require('node:fs');
        process.stderr.write('fresh-after-rotate\\n');
        fs.writeFileSync(process.argv[2], 'ok');
      `);
      t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

      const oversized = 'A'.repeat(1048576 + 64);
      fs.writeFileSync(logFile, oversized);
      fs.writeFileSync(`${logFile}.1`, 'previous-backup-1');
      fs.writeFileSync(`${logFile}.2`, 'previous-backup-2');

      const result = runLauncher(['-AppFolder', appDir, '-Executable', process.execPath, '-LogFile', logFile, doneFile]);
      assert.equal(result.status, 0, result.stderr || result.stdout);
      assert.ok(await waitFor(() => fs.existsSync(doneFile) && fs.existsSync(logFile) && fs.readFileSync(logFile, 'utf8').includes('fresh-after-rotate')),
        'fresh stderr written after rotation');

      assert.equal(fs.readFileSync(`${logFile}.1`, 'utf8'), oversized, 'oversized stderr.log rotated to .1');
      assert.equal(fs.readFileSync(`${logFile}.2`, 'utf8'), 'previous-backup-1', 'previous .1 rotated to .2');
      assert.equal(fs.readFileSync(logFile, 'utf8').trim(), 'fresh-after-rotate');
    });

  test('handoffRestart includes validated absolute stderrLog and rejects invalid values', async () => {
    const makeMonitor = () => Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    const absLog = path.join(os.tmpdir(), 'stderr.log');

    const withLog = makeMonitor();
    const sentWithLog = [];
    withLog.stdin.on('data', text => {
      sentWithLog.push(JSON.parse(text.toString()));
      withLog.stdout.write('restart-accepted\n');
    });
    await handoffRestart(withLog, process.execPath, ['--flag'], os.tmpdir(), absLog);
    assert.deepEqual(sentWithLog, [{ type: 'restart', file: process.execPath, args: ['--flag'], cwd: os.tmpdir(), stderrLog: absLog }]);

    const withoutLog = makeMonitor();
    const sentWithoutLog = [];
    withoutLog.stdin.on('data', text => {
      sentWithoutLog.push(JSON.parse(text.toString()));
      withoutLog.stdout.write('restart-accepted\n');
    });
    await handoffRestart(withoutLog, process.execPath, [], os.tmpdir());
    assert.deepEqual(sentWithoutLog, [{ type: 'restart', file: process.execPath, args: [], cwd: os.tmpdir() }]);

    for (const bad of ['relative/stderr.log', '', 123, path.join(os.tmpdir(), 'bad"quote.log'), path.join(os.tmpdir(), 'bad\nline.log')]) {
      await assert.rejects(handoffRestart(makeMonitor(), process.execPath, [], os.tmpdir(), bad), /Invalid restart request/);
    }
  });

  test('Windows runner-job.ps1 restart handoff captures restarted process stderr',
    { skip: process.platform !== 'win32', timeout: 30000 }, async t => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness restart stderr '));
      const stderrLog = path.join(dir, 'logs', 'stderr.log');
      const marker = path.join(dir, 'restarted.txt');
      const restartScript = path.join(dir, 'after-restart.cjs');
      fs.writeFileSync(restartScript, `
        const fs = require('node:fs');
        process.stderr.write('RESTARTED_STDERR:' + process.argv[3] + '\\n');
        fs.writeFileSync(process.argv[2], String(process.pid));
        setTimeout(() => {}, 20000);
      `);

      const env = { ...process.env };
      delete env.NODE_TEST_CONTEXT;
      const child = fork(__filename, ['--contained-restart-stderr'], {
        execArgv: [], env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      child.stdout.resume();
      let errors = '';
      child.stderr.on('data', text => { errors = (errors + text).slice(-2000); });
      const known = [];
      t.after(() => {
        if (child.exitCode === null && child.signalCode === null) child.kill();
        if (known.length) tree.stopRecord({ id: 'stderr-restart-fixture', roots: [], tags: [], children: known }, 2000);
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      });

      const info = await Promise.race([
        once(child, 'message').then(([message]) => message),
        once(child, 'exit').then(() => { throw new Error(`Fixture exited early: ${errors}`); }),
        new Promise((_, reject) => setTimeout(() => reject(new Error(`Fixture timed out: ${errors}`)), 12000).unref()),
      ]);
      const tableBefore = tree.windowsTable();
      known.push(...tableBefore.filter(row => row.pid === info.runner || row.pid === info.helperPid)
        .map(row => ({ pid: row.pid, startedMs: row.startedMs, exact: true })));

      const exited = once(child, 'exit');
      child.send({ restart: [restartScript, marker, 'from-restart'], cwd: dir, stderrLog });
      await exited;
      assert.equal(child.exitCode, 0, errors);

      assert.ok(await waitFor(() => fs.existsSync(marker), 12000), 'restarted process started outside old job: ' + errors);
      const restartedPid = Number(fs.readFileSync(marker, 'utf8'));
      const live = tree.windowsTable().find(row => row.pid === restartedPid);
      if (live) known.push({ pid: live.pid, startedMs: live.startedMs, exact: true });

      assert.ok(await waitFor(() => fs.existsSync(stderrLog) && fs.readFileSync(stderrLog, 'utf8').includes('RESTARTED_STDERR:from-restart'), 5000),
        'restarted process stderr was captured into stderrLog');
    });

  test('buildDiagnostics includes redacted stderrLines when present and omits section when empty', () => {
    const controller = {
      data: { settings: { routing: 'auto', routerPreset: 'balanced', mode: 'auto', access: 'ask', claudeEnabled: false, cursorEnabled: false }, sessions: [] },
      catalog: () => [],
      codex: { connected: false, signedIn: false },
      claude: { status: { loggedIn: false }, models: [] },
      cursor: { status: { loggedIn: false } },
      nativeCLIs: new Map(),
      busy: false,
      connection: 'ready',
    };

    const withoutStderr = buildDiagnostics({ controller, logLines: ['INFO started'] });
    assert.doesNotMatch(withoutStderr, /Recent stderr/);

    const withEmptyStderr = buildDiagnostics({ controller, logLines: ['INFO started'], stderrLines: [] });
    assert.equal(withEmptyStderr, withoutStderr);

    const withStderr = buildDiagnostics({
      controller,
      logLines: ['INFO started'],
      stderrLines: [
        'FATAL ERROR: Reached heap limit Allocation failed',
        'Authorization: Bearer secret-token-1234567890',
        'api_key=sk-1234567890abcdef',
      ],
    });
    assert.match(withStderr, /Recent stderr \(3 lines\):/);
    assert.match(withStderr, /FATAL ERROR: Reached heap limit Allocation failed/);
    assert.doesNotMatch(withStderr, /secret-token-1234567890|sk-1234567890abcdef/);
    assert.match(withStderr, /\[redacted\]/);
  });
}
