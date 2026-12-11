const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runInTerminal, terminalFor } = require('../src/providers/terminal.cjs');

test('a desktop without a terminal reports none, so callers run hidden', async () => {
  assert.equal(terminalFor('/tmp/run.command', { PATH: '' }, 'linux'), null, 'no display');
  assert.equal(terminalFor('/tmp/run.command', { PATH: '', DISPLAY: ':0' }, 'linux'), null, 'no terminal program');
  assert.deepEqual(terminalFor('C:\\t\\run.cmd', {}, 'win32'), ['cmd.exe', ['/d', '/c', 'C:\\t\\run.cmd']]);
  assert.deepEqual(terminalFor('/tmp/run.command', {}, 'darwin'), ['open', ['-a', 'Terminal', '/tmp/run.command']]);
  assert.equal(await runInTerminal('Nothing', 'true', [], { processEnv: { PATH: '' }, platform: 'linux' }), false);
});

test('a command runs in the terminal with its arguments and environment, and its exit code decides the result', { skip: process.platform === 'win32' }, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'terminal-test-'));
  try {
    // Stands in for a terminal emulator: `fake -e script` runs the script, with stdin closed so a failure does not wait for Enter.
    const fake = path.join(directory, 'fake-terminal');
    fs.writeFileSync(fake, '#!/bin/sh\nshift\nexec "$@" < /dev/null > /dev/null\n', { mode: 0o700 });
    const processEnv = { ...process.env, TERMINAL: fake };
    const out = path.join(directory, "it's out");
    assert.equal(await runInTerminal('Sign-in', 'sh', ['-c', 'printf "%s|%s" "$1" "$HARNESS_TEST" > "$2"', 'sh', "a 'quoted' $arg", out],
      { env: { HARNESS_TEST: 'set' }, processEnv }), true);
    assert.equal(fs.readFileSync(out, 'utf8'), "a 'quoted' $arg|set");
    await assert.rejects(runInTerminal('Sign-in', 'sh', ['-c', 'exit 7'], { processEnv }), /Sign-in failed \(exit 7\)/);
    await assert.rejects(runInTerminal('Sign-in', 'sh', ['-c', 'kill -9 $PPID'], { processEnv }), /window was closed before it finished/);
    await assert.rejects(runInTerminal('Sign-in', 'sleep', ['30'], { processEnv, timeoutMs: 400 }), /timed out/);
    assert.deepEqual(fs.readdirSync(os.tmpdir()).filter(name => name.startsWith('phasma-terminal-')), [], 'temporary scripts are removed');
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
