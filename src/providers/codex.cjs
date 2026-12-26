const { spawn, execFile } = require('node:child_process');
const { spawnOwned, stopTree } = require('../process-tree.cjs');
const execFileAsync = require('node:util').promisify(execFile);
const { EventEmitter } = require('node:events');
const { createInterface } = require('node:readline');
const { createRequire } = require('node:module');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

// npm's shim needs `node` on PATH, which a desktop-launched app may lack; Electron runs the script as node instead.
function posixCodex(filename) {
  const real = fs.realpathSync(filename);
  return real.endsWith('.js') ? { command: process.execPath, args: [real] } : { command: filename, args: [] };
}

// Every npm copy found. A stale root-owned copy in /usr/local must not hide a newer user-level one (0.118.0 rejected
// --stdio while 0.177.1 sat in ~/.local, 2026-12-11); discoverCodex picks the newest.
function npmCodex() {
  const roots = [
    path.join(process.env.APPDATA || '', 'npm/node_modules/@openai/codex'),
    path.join(os.homedir(), '.npm-global/lib/node_modules/@openai/codex'),
    path.join(os.homedir(), '.local/lib/node_modules/@openai/codex'),
    '/usr/local/lib/node_modules/@openai/codex',
  ];
  const copies = [];
  for (const root of roots) {
    const script = path.join(root, 'bin/codex.js');
    if (!fs.existsSync(script)) continue;
    if (process.platform !== 'win32') { copies.push(posixCodex(script)); continue; }
    // The npm wrapper spawns its native child without windowsHide.
    const target = { x64: 'x86_64', arm64: 'aarch64' }[process.arch];
    if (!target) continue;
    let vendor = path.join(root, 'vendor');
    try {
      const manifest = createRequire(script).resolve(`@openai/codex-win32-${process.arch}/package.json`);
      vendor = path.join(path.dirname(manifest), 'vendor');
    } catch {}
    const command = path.join(vendor, `${target}-pc-windows-msvc`, 'bin/codex.exe');
    if (fs.existsSync(command)) return [{ command, args: [] }];
  }
  return copies;
}

function installedCodexExes() {
  if (process.platform !== 'win32') return [];
  const roots = [
    path.join(process.env.LOCALAPPDATA || '', 'OpenAI', 'Codex', 'bin'),
    path.join(os.homedir(), '.codex', 'plugins', '.plugin-appserver'),
  ];
  const exes = [];
  for (const root of roots) {
    const direct = path.join(root, 'codex.exe');
    if (fs.existsSync(direct)) exes.push(direct);
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const exe = path.join(root, entry.name, 'codex.exe');
      if (fs.existsSync(exe)) exes.push(exe);
    }
  }
  return exes;
}

function parseCodexVersion(text) {
  const match = String(text || '').match(/(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
  if (!match) return null;
  return { core: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] ? match[4].split('.') : null };
}

function compareCodexVersions(a, b) {
  for (let i = 0; i < 3; i++) if (a.core[i] !== b.core[i]) return a.core[i] - b.core[i];
  if (!a.pre && !b.pre) return 0;
  if (!a.pre) return 1;
  if (!b.pre) return -1;
  const length = Math.max(a.pre.length, b.pre.length);
  for (let i = 0; i < length; i++) {
    if (a.pre[i] === undefined) return -1;
    if (b.pre[i] === undefined) return 1;
    const left = /^\d+$/.test(a.pre[i]) ? Number(a.pre[i]) : a.pre[i];
    const right = /^\d+$/.test(b.pre[i]) ? Number(b.pre[i]) : b.pre[i];
    if (left === right) continue;
    if (typeof left === 'number' && typeof right === 'number') return left - right;
    return String(left) < String(right) ? -1 : 1;
  }
  return 0;
}

function formatCodexVersion(version) {
  if (!version?.core) return null;
  const label = version.core.join('.');
  return version.pre?.length ? `${label}-${version.pre.join('.')}` : label;
}

async function codexVersion(candidate) {
  const result = await execFileAsync(candidate.command, [...(candidate.args || []), '--version'], {
    windowsHide: true, encoding: 'utf8', timeout: 15000,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  }).catch(error => error);
  return parseCodexVersion(`${result.stdout || ''}\n${result.stderr || ''}`);
}

let found = null;
let finding = null;
// fresh: re-probe every install, so an update to either the npm or the app copy is seen without restarting Harness.
async function findCodex(fresh = false) {
  if (!fresh && found && fs.existsSync(found.command)) return found;
  if (finding) return finding;
  finding = discoverCodex();
  try { return await finding; } finally { finding = null; }
}
async function discoverCodex() {
  const candidates = npmCodex();
  for (const command of installedCodexExes()) candidates.push({ command, args: [] });
  // POSIX always adds PATH copies (nvm, a custom npm prefix), so the newest install wins over a fixed-root one.
  if (!candidates.length || process.platform !== 'win32') {
    for (const directory of (process.env.PATH || '').split(path.delimiter)) {
      const filename = path.join(directory, process.platform === 'win32' ? 'codex.exe' : 'codex');
      if (fs.existsSync(filename)) candidates.push(process.platform === 'win32' ? { command: filename, args: [] } : posixCodex(filename));
    }
  }
  if (!candidates.length && process.platform !== 'win32') {
    const shell = await execFileAsync('bash', ['-lc', 'command -v codex'], { encoding: 'utf8', timeout: 15000 }).catch(() => null);
    const filename = shell?.stdout.trim();
    if (filename && fs.existsSync(filename)) candidates.push(posixCodex(filename));
  }
  if (!candidates.length) throw Object.assign(new Error('Codex CLI is not installed. Install it from Settings → Providers.'), { code: 'ENOENT' });
  let best = candidates[0];
  const versions = await Promise.all(candidates.map(codexVersion));
  let bestVersion = versions[0];
  for (const [index, candidate] of candidates.entries()) {
    const version = versions[index];
    if (version && (!bestVersion || compareCodexVersions(version, bestVersion) > 0)) {
      best = candidate;
      bestVersion = version;
    }
  }
  best.version = bestVersion;
  return (found = best);
}

// Bots get Harness's rules and skills, not the user's personal Codex setup: hooks (Codex only turns them all off),
// plugins, the notify program, the memories store, the personality, and each skill in ~/.agents/skills and
// ~/.codex/skills (Codex's own .system skills stay). Login, MCP servers and the project's AGENTS.md are untouched.
// Codex 0.163 has no switch for ~/.codex/AGENTS.md or the saved approvals in ~/.codex/rules.
// shortcut: of the user's other [features] flags only memories differed from Codex's defaults (2026-10-22); pin any
// new personal flag here if one starts to change how bots work.
// shortcut: every bot starts its own app-server, so start-up read the skill folders once per bot; the answer for the same
// folders is kept for 10 s, so a skill added in that window stays on in app-servers started during it.
let recentSetup = null;
function withoutPersonalSetup() {
  const roots = [
    path.join(os.homedir(), '.agents', 'skills'),
    path.join(process.env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'skills'),
  ];
  const key = roots.join('\n');
  if (recentSetup?.key === key && Date.now() - recentSetup.at < 10000)
    return recentSetup.args;

  const skills = roots.flatMap(root => {
    let names = [];
    try {
      names = fs.readdirSync(root).filter(name => !name.startsWith('.'));
    } catch { /* no such folder */ }
    return names.map(name => path.join(root, name, 'SKILL.md')).filter(file => fs.existsSync(file));
  });

  // JSON string escapes are valid TOML basic-string escapes.
  const off = skills.map(file => `{path=${JSON.stringify(file.replace(/\\/g, '/'))}, enabled=false}`);
  const args = ['-c', 'features.hooks=false', '-c', 'features.plugins=false', '-c', 'features.memories=false', '-c', 'notify=[]',
    '-c', 'personality="none"'];
  if (off.length)
    args.push('-c', `skills.config=[${off.join(', ')}]`);
  recentSetup = { key, at: Date.now(), args };
  return args;
}

class CodexClient extends EventEmitter {
  constructor(cwd) {
    super();
    this.cwd = cwd;
    this.pending = new Map();
    this.counter = 0;
    this.process = null;
    this.stderr = '';
  }

  async start() {
    this.closed = false;
    const executable = await findCodex(true);
    if (this.closed) throw new Error('Codex connection closed during discovery.');
    this.version = formatCodexVersion(executable.version);
    this.process = spawnOwned(spawn, executable.command, [...executable.args, 'app-server', ...withoutPersonalSetup(), '--stdio'], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: this.cwd,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });
    this.process.stdin.on('error', error => this.fail(error));
    this.process.on('error', error => this.fail(error));
    this.process.on('exit', (code, signal) => this.fail(new Error(`Codex disconnected (${signal || code}). Restart the app to reconnect.`)));
    this.process.stderr.on('data', data => { this.stderr = (this.stderr + data.toString()).slice(-12000); });
    createInterface({ input: this.process.stdout }).on('line', line => {
      let message;
      try { message = JSON.parse(line); } catch { return; }
      if (message.method && message.id !== undefined) this.emit('request', message);
      else if (message.method) this.emit('notification', message);
      else if (this.pending.has(message.id)) {
        const pending = this.pending.get(message.id);
        this.pending.delete(message.id);
        clearTimeout(pending.timer);
        if (message.error) pending.reject(new Error(message.error.message || JSON.stringify(message.error)));
        else pending.resolve(message.result);
      }
    });
    await this.call('initialize', {
      clientInfo: { name: 'phasma_harness', title: 'Phasma Harness', version: '0.1.0' },
      capabilities: { experimentalApi: true },
    });
    this.write({ method: 'initialized', params: {} });
  }

  // The Codex CLI's own sign-in, as Claude, Cursor and Muse run theirs: `codex login` opens the browser and saves the
  // login in ~/.codex itself; a running app-server reads it on the next account/read (checked on 0.177.1, 2026-12-11).
  // `terminal` (src/providers/terminal.cjs) shows it in a window, so a code can be pasted; without one it runs hidden.
  async login(terminal) {
    const executable = await findCodex();
    if (terminal && await terminal('Codex sign-in', executable.command, [...(executable.args || []), 'login'], { env: { ELECTRON_RUN_AS_NODE: '1' }, timeoutMs: 600000 }))
      return;
    await execFileAsync(executable.command, [...executable.args, 'login'], {
      windowsHide: true, timeout: 300000, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    }).catch(error => { throw new Error(error.killed ? 'Codex sign-in timed out.' : 'Codex sign-in did not complete. Run codex login in your terminal, then reconnect.'); });
  }

  write(message) {
    if (!this.process || this.process.killed || !this.process.stdin.writable) throw new Error('Codex is not connected.');
    this.process.stdin.write(JSON.stringify(message) + '\n');
  }

  call(method, params = {}, timeout = 90000) {
    const id = ++this.counter;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out. Check Codex connectivity before retrying.`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try { this.write({ id, method, params }); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }

  respond(id, result) { this.write({ id, result }); }
  rejectRequest(id, message) { this.write({ id, error: { code: -32601, message } }); }

  fail(error) {
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.pending.clear();
    this.emit('disconnected', error.message);
  }

  close(force = false) {
    this.closed = true;
    if (this.process && !this.process.killed) this.process.stdin.end();
    if (force) {
      this.fail(new Error('Routing connection closed.'));
      if (this.process?.pid && this.process.exitCode === null) stopTree(this.process);
    }
  }
}

// Only the public summary is displayable. Never copy the reasoning item or its content/encrypted fields.
function codexChildText(meta) {
  return [meta.name, meta.role, meta.path, meta.model, meta.effort, meta.state,
    meta.parent && 'Parent: ' + meta.parent, meta.depth != null && 'Depth: ' + meta.depth].filter(Boolean).join(' · ');
}
function codexDetailsText(details) {
  return Object.entries(details).map(([key, value]) => typeof value === 'string' ? value : key.startsWith('thread:') ? codexChildText(value) :
    [value.id, value.status, value.message].filter(Boolean).join(' · ')).join('\n');
}
function appendCodexSummary(previous, index = 0, delta) {
  if (!Number.isSafeInteger(index) || index < 0 || typeof delta !== 'string') return null;
  const parts = { ...previous, [index]: (previous?.[index] || '') + delta };
  return { parts, text: Object.values(parts).join('\n\n') };
}

function codexInfo(item, fallbackStatus, previous, children) {
  if (!item?.id) return null;
  if (item.type === 'reasoning') {
    const summary = Array.isArray(item.summary) && item.summary.filter(s => typeof s === 'string').join('\n\n');
    return { id: item.id, kind: 'reasoning', title: 'Thinking', text: summary && summary.trim() ? summary : undefined, status: fallbackStatus };
  }
  if (!['collabAgentToolCall', 'subAgentActivity'].includes(item.type)) return null;
  const details = { ...previous?.details };
  for (const key of ['prompt', 'model', 'reasoningEffort', 'senderThreadId', 'agentPath', 'agentThreadId', 'kind']) {
    if (typeof item[key] === 'string' && item[key]) details[key] = item[key];
  }
  for (const id of item.receiverThreadIds || []) details['agent:' + id] ??= { id };
  for (const [id, state] of Object.entries(item.agentsStates || {})) {
    const agent = { ...details['agent:' + id], id };
    if (typeof state?.status === 'string') agent.status = state.status;
    if (typeof state?.message === 'string') agent.message = state.message;
    details['agent:' + id] = agent;
  }
  const title = item.tool || (item.type === 'subAgentActivity' ? 'Subagent' : previous?.title || 'Agent');
  for (const id of [item.agentThreadId, ...(item.receiverThreadIds || []), ...Object.keys(item.agentsStates || {})]) {
    if (children?.has(id)) details['thread:' + id] = children.get(id);
  }
  const text = codexDetailsText(details);
  return { id: item.id, kind: 'agent', title, details, text,
    status: item.status || (item.type === 'subAgentActivity' ? item.kind : fallbackStatus) };
}

module.exports = { CodexClient, findCodex, codexVersion, parseCodexVersion, compareCodexVersions, withoutPersonalSetup, codexInfo, codexDetailsText, appendCodexSummary };
