const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Sign-in, install and update commands run in a window the user can type into: a first sign-in may ask for a pasted
// code, and an installer may ask a question. Each entry is a terminal and the flags that go before the command.
const LINUX_TERMINALS = [['x-terminal-emulator', '-e'], ['gnome-terminal', '--'], ['ptyxis', '--'], ['kgx', '-e'], ['konsole', '-e'],
  ['xfce4-terminal', '-x'], ['kitty'], ['alacritty', '-e'], ['foot'], ['xterm', '-e']];

function onPath(name, env) {
  for (const directory of (env.PATH || '').split(path.delimiter)) {
    const file = path.join(directory, name);
    try { fs.accessSync(file, fs.constants.X_OK); return file; } catch {}
  }
  return null;
}

// The command that opens `script` in a visible terminal, or null when this desktop has none (a headless session).
function terminalFor(script, env = process.env, platform = process.platform) {
  if (platform === 'win32') return ['cmd.exe', ['/d', '/c', script]];
  if (platform === 'darwin') return ['open', ['-a', 'Terminal', script]];
  if (env.TERMINAL) return [env.TERMINAL, ['-e', script]];
  if (!env.DISPLAY && !env.WAYLAND_DISPLAY) return null;
  for (const [name, ...flags] of LINUX_TERMINALS) {
    const file = onPath(name, env);
    if (file) return [file, [...flags, script]];
  }
  return null;
}

const sh = value => `'${String(value).replace(/'/g, `'\\''`)}'`;
// ponytail: batch quoting covers the commands Harness runs (paths, flags, one PowerShell -Command string); `call` halves
// doubled percent signs. An argument holding a double quote would need real escaping.
const bat = value => /^[\w.:\\\/=-]+$/.test(value) ? value : `"${String(value).replace(/%/g, '%%')}"`;

function wrapper(label, file, args, env, directory, platform) {
  const status = path.join(directory, 'status'), pid = path.join(directory, 'pid');
  if (platform === 'win32') return ['@echo off', `title ${label.replace(/[&|<>^%]/g, '')}`,
    ...Object.entries(env).map(([key, value]) => `set "${key}=${value}"`),
    `call ${[file, ...args].map(bat).join(' ')}`,
    'set "code=%errorlevel%"',
    `> "${status}.tmp" echo %code%`, `move /y "${status}.tmp" "${status}" >nul`,
    `if not "%code%"=="0" (echo. & echo ${label.replace(/[&|<>^%()]/g, '')} failed, exit %code%. & pause)`, ''].join('\r\n');
  return ['#!/bin/sh', `echo $$ > ${sh(pid)}`,
    ...Object.entries(env).map(([key, value]) => `export ${key}=${sh(value)}`),
    `${[file, ...args].map(sh).join(' ')}`,
    'code=$?',
    `echo "$code" > ${sh(status + '.tmp')} && mv ${sh(status + '.tmp')} ${sh(status)}`,
    `if [ "$code" -ne 0 ]; then printf '\\n%s failed (exit %s). Press Enter to close this window. ' ${sh(label)} "$code"; read -r _; fi`, ''].join('\n');
}

const alive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };

// Runs file+args in a visible terminal and waits for it. Resolves true on exit 0 and false when no terminal can be
// opened (callers then run hidden, as before); rejects on a non-zero exit, a closed window or the timeout.
// `env` is added to the command's environment: a terminal started through its own server does not inherit ours.
function runInTerminal(label, file, args = [], { env = {}, timeoutMs = 15 * 60 * 1000, processEnv = process.env, platform = process.platform, spawnProcess = spawn } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'phasma-terminal-'));
  // macOS Terminal opens .command files; Windows runs .cmd.
  const script = path.join(directory, platform === 'win32' ? 'run.cmd' : 'run.command');
  const status = path.join(directory, 'status'), pidFile = path.join(directory, 'pid');
  const remove = () => fs.rmSync(directory, { recursive: true, force: true });
  const command = terminalFor(script, processEnv, platform);
  if (!command) { remove(); return Promise.resolve(false); }
  fs.writeFileSync(script, wrapper(label, file, args, env, directory, platform), { mode: 0o700 });

  return new Promise((resolve, reject) => {
    let child, exited = null, settled = false;
    const started = Date.now();
    const finish = (error, value) => {
      if (settled) return;
      settled = true; clearInterval(poll);
      // cmd.exe reads its batch file line by line, so on Windows the script stays until the window closes.
      if (platform === 'win32' && exited === null) child.once('exit', remove); else remove();
      error ? reject(error) : resolve(value);
    };
    const wrapperPid = () => { try { return Number(fs.readFileSync(pidFile, 'utf8')) || null; } catch { return null; } };
    const code = () => { try { return Number(fs.readFileSync(status, 'utf8').trim()); } catch { return null; } };
    const check = () => {
      const result = code();
      if (result === 0) return finish(null, true);
      if (result !== null) return finish(new Error(`${label} failed (exit ${result}).`));
      if (Date.now() - started > timeoutMs) {
        const pid = wrapperPid();
        try { if (pid) process.kill(pid, 'SIGHUP'); else child.kill(); } catch {}
        return finish(new Error(`${label} timed out after ${Math.round(timeoutMs / 1000)} s and was stopped.`));
      }
      // The window closed before the command finished: its wrapper is gone and left no exit code.
      const pid = platform === 'win32' ? null : wrapperPid();
      const closed = platform === 'win32' ? exited !== null : pid ? !alive(pid) : exited !== null && Date.now() - exited > 30000;
      if (closed && code() === null)
        finish(new Error(pid || platform === 'win32' ? `${label} window was closed before it finished.` : `${label} terminal window could not open.`));
    };
    const poll = setInterval(check, 300);
    try {
      child = spawnProcess(command[0], command[1], { detached: true, windowsHide: false, stdio: 'ignore', env: processEnv });
    } catch (error) { return finish(new Error(`${label} terminal could not start: ${error.message}`)); }
    child.once('error', error => finish(new Error(`${label} terminal could not start: ${error.message}`)));
    child.once('exit', () => { exited = Date.now(); });
    child.unref?.();
  });
}

module.exports = { runInTerminal, terminalFor };
