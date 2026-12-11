const { WORKER_INSTRUCTIONS } = require('../worker-instructions.cjs');
const { spawn } = require('node:child_process');
const { spawnOwned, stopTree, stopStartedSince } = require('../process-tree.cjs');
const { stepStopped } = require('./native-cli.cjs');
const { cursorLimitText } = require('./limits.cjs');
const { imageData } = require('../image-input.cjs');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { atomicWrite } = require('../session-store.cjs');
const { invalidResponse } = require('./structured.cjs');

const stop = stopTree;

// Cursor names a model's context option "300k", "272k" or "1m"; null for anything else.
const contextSize = value => {
  const match = /^(\d+(?:\.\d+)?)([km])$/i.exec(typeof value === 'string' ? value : '');
  return match ? Math.round(Number(match[1]) * (match[2].toLowerCase() === 'm' ? 1000000 : 1000)) : null;
};

// The Cursor CLI as [file, leading arguments].
function cursorExecutable() {
  if (process.platform === 'win32') {
    const script = path.join(process.env.LOCALAPPDATA || path.join(require('node:os').homedir(), 'AppData', 'Local'), 'cursor-agent', 'cursor-agent.ps1');
    if (!fs.existsSync(script)) throw Object.assign(new Error('Cursor CLI is not installed. Install it from Settings → Providers.'), { code: 'ENOENT' });
    const root = path.dirname(script);
    const version = fs.readdirSync(path.join(root, 'versions')).filter(v => /^\d{4}\.\d{2}\.\d{2}(?:-\d{2}-\d{2}-\d{2})?-[a-f0-9]+$/.test(v)).sort().at(-1);
    if (!version) throw new Error('Cursor CLI installation is incomplete. Run its installer again.');
    const directory = path.join(root, 'versions', version);
    return [path.join(directory, 'node.exe'), [path.join(directory, 'index.js')]];
  }
  const local = path.join(require('node:os').homedir(), '.local', 'bin', 'cursor-agent');
  return [fs.existsSync(local) ? local : 'cursor-agent', []];
}

function launchCursor(args, cwd) {
  const [file, leading] = cursorExecutable();
  return spawnOwned(spawn, file, [...leading, ...args], { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
}

// An ACP edit result carries the whole file before and after (190 KB per edit seen); keep the changed lines with three
// lines of context and the first kept line's number. Already-compact blocks come back unchanged.
function compactDiff(block) {
  if (block?.type !== 'diff' || typeof block.newText !== 'string' || (block.oldText != null && typeof block.oldText !== 'string')) return block;
  const before = block.oldText == null ? [] : block.oldText.split('\n'), after = block.newText.split('\n');
  let prefix = 0, suffix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++;
  while (suffix < before.length - prefix && suffix < after.length - prefix && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix++;
  const start = Math.max(0, prefix - 3), trimmed = Math.max(0, suffix - 3);
  if (!start && !trimmed) return block;
  return { ...block, ...(block.oldText == null ? {} : { oldText: before.slice(start, before.length - trimmed).join('\n') }),
    newText: after.slice(start, after.length - trimmed).join('\n'), startLine: (block.startLine || 1) + start };
}

// Cursor reports most tool output in rawOutput (a read's text, a grep's match count); content carries only edit diffs.
// shortcut: text values keep 64,000 characters (the largest skill file seen is 36 KB); raise it if a check needs more.
function toolOutput(update) {
  if (Array.isArray(update.content) && update.content.length) return update.content.map(compactDiff);
  const clip = value => typeof value === 'string' ? (value.length > 64000 ? value.slice(0, 64000) + `\n[… ${value.length - 64000} more characters not kept]` : value)
    : Array.isArray(value) ? value.map(clip) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clip(item)])) : value;
  return update.rawOutput === undefined ? update.content || [] : clip(update.rawOutput);
}

function parseStatus(output) {
  const text = String(output || '').replace(/\x1b\[[0-9;]*m/g, '');
  const match = text.match(/logged in as\s+(\S+)/i);
  if (!match) return { installed: true, loggedIn: false };
  const identity = match[1].replace(/[.,;:!?)]+$/, '');
  return { installed: true, loggedIn: true, email: /@/.test(identity) ? identity : null, identity };
}

function parseAbout(output) {
  const text = String(output || '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
  let tier = null, email = null, version = null;
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(Subscription Tier|User Email|CLI Version)(?:\s*:\s*|\t+|\s{2,})(.+?)\s*$/i.exec(line);
    if (!match) continue;
    const key = match[1].toLowerCase(), value = match[2].trim();
    if (!value) continue;
    if (key === 'subscription tier') tier = value;
    else if (key === 'user email') email = value;
    else if (key === 'cli version') version = value;
  }
  return { tier, email, version };
}

// A finished turn leaves its Cursor process running for the conversation's next turn, which then skips spawn,
// initialize, session/load and model setup (about 6 s, measured 2026-10-25). An idle process tree is about 270 MB, so at
// most three stay warm across all bots (every bot has its own CursorCLI), each for 10 minutes. Oldest first.
const WARM = new Map();
function drop(sessionId) {
  const entry = WARM.get(sessionId);
  if (!entry) return null;
  clearTimeout(entry.timer);
  WARM.delete(sessionId);
  return entry;
}

// A structured one-off (the Secondary model's quick replies, routing and checks) never resumes, so its next session is made
// ready ahead instead: process, initialize, session/new, model, parameters and mode, before the message exists. Measured
// 2026-11-06 on Grok 4.7: a cold one-off took 12-33 s, over the quick reply's limit (8 s then, 12 s now). One spare per bot, at most three across
// bots, each for 10 minutes. Oldest first.
const SPARES = new Map();
function dropSpare(owner) {
  const entry = SPARES.get(owner);
  if (!entry) return null;
  clearTimeout(entry.timer);
  SPARES.delete(owner);
  return entry;
}

class CursorCLI {
  constructor(launch = launchCursor) { this.launch = launch; this.children = new Set(); this.status = { installed: null, loggedIn: false }; this.models = []; }
  park(sessionId, entry) {
    drop(sessionId)?.rpc.close();
    entry.owner = this;
    entry.timer = setTimeout(() => drop(sessionId)?.rpc.close(), 10 * 60 * 1000);
    entry.timer.unref?.();
    WARM.set(sessionId, entry);
    while (WARM.size > 3) drop(WARM.keys().next().value)?.rpc.close();
  }
  unpark(sessionId) { return WARM.get(sessionId)?.owner === this ? drop(sessionId) : null; }
  warmCount() { return [...WARM.values()].filter(entry => entry.owner === this).length; }
  closeWarm() { for (const [id, entry] of [...WARM]) if (entry.owner === this) drop(id)?.rpc.close(); dropSpare(this)?.rpc.close(); }
  keepSpare(entry) {
    dropSpare(this)?.rpc.close();
    entry.timer = setTimeout(() => dropSpare(this)?.rpc.close(), 10 * 60 * 1000);
    entry.timer.unref?.();
    SPARES.set(this, entry);
    while (SPARES.size > 3) dropSpare(SPARES.keys().next().value)?.rpc.close();
  }
  takeSpare(sig) {
    const entry = SPARES.get(this);
    return entry && entry.sig === sig && entry.rpc.open?.() !== false ? dropSpare(this) : null;
  }
  // Readies the session the next structured one-off with these options starts from. Never throws.
  prepare(options) {
    if (this.preparing || this.loginPending) return this.preparing;
    this.preparing = this.run({ ...options, schema: options.schema || {}, prompt: '', prepareOnly: true }).catch(() => null)
      .finally(() => { this.preparing = null; });
    return this.preparing;
  }
  start(args, cwd) {
    const child = this.launch(args, cwd); this.children.add(child);
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8'); child.stdin.on('error', () => {});
    child.once('close', () => this.children.delete(child)); return child;
  }
  command(args, timeout = 20000) {
    return new Promise((resolve, reject) => {
      const child = this.start(args); let output = '';
      const timer = setTimeout(() => { stop(child); reject(new Error('Cursor CLI timed out.')); }, timeout);
      child.stdout.on('data', d => { output += d; if (output.length > 1000000) { stop(child); reject(new Error('Cursor CLI output is too large.')); } });
      child.stderr.on('data', () => {});
      child.once('error', e => { clearTimeout(timer); reject(e); });
      child.once('close', code => { clearTimeout(timer); code ? reject(new Error('Cursor CLI command failed. Check its login.')) : resolve(output.replace(/\x1b\[[0-9;]*m/g, '')); });
      child.stdin.end();
    });
  }
  async refresh() {
    try { this.status = parseStatus(await this.command(['status'])); }
    catch (e) { this.status = { installed: e.code !== 'ENOENT', loggedIn: false, error: e.message }; }
    return this.status;
  }
  async readUsage() {
    return parseAbout(await this.command(['about'], 10000));
  }
  // `terminal` (src/providers/terminal.cjs) shows the sign-in in a window the user can type into; else it runs hidden.
  async login(terminal) {
    if (this.loginPending) throw new Error('Cursor login is already running.');
    this.loginPending = true;
    // Warm processes belong to the account that started them.
    this.closeWarm();
    try {
      const [file, leading] = terminal ? cursorExecutable() : [];
      if (!terminal || !await terminal('Cursor sign-in', file, [...leading, 'login'], { timeoutMs: 600000 })) await this.command(['login'], 300000);
      return await this.refresh();
    }
    finally { this.loginPending = false; }
  }
  async logout() {
    if (this.loginPending) throw new Error('Cursor login is already running.');
    this.closeWarm();
    try { await this.command(['logout'], 60000); }
    catch (error) {
      if (error.code === 'ENOENT') throw new Error('Cursor CLI is not installed. Install it from Settings → Providers.');
    }
    return await this.refresh();
  }
  async discover() {
    const rpc = this.connect({ model: 'auto' });
    try {
      await rpc.call('initialize', { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'phasma-harness', version: '0.1.0' } });
      const session = await rpc.call('session/new', { cwd: require('node:os').homedir(), mcpServers: [] });
      let models = (session.models?.availableModels || []).map(m => ({ id: m.modelId, label: m.name }));
      // Current Cursor CLIs list every base model with its parameters through this extension (read-only, no model switch).
      // The reasoning parameter has category "thought_level"; its values are used exactly as Cursor reports them.
      try {
        const listed = await rpc.call('cursor/list_available_models', {});
        const parsed = (Array.isArray(listed?.models) ? listed.models : []).filter(m => typeof m?.value === 'string' && m.value).map(m => {
          const option = (Array.isArray(m.configOptions) ? m.configOptions : [])
            .find(o => o?.category === 'thought_level' && typeof o.id === 'string' && Array.isArray(o.options) && o.options.length > 1);
          const values = option ? option.options.filter(o => typeof o?.value === 'string' && o.value) : [];
          // Every parameter this model accepts, to validate values saved in older variant IDs (grok-4.7[fast=true,…]).
          const parameters = Object.fromEntries((Array.isArray(m.configOptions) ? m.configOptions : [])
            .filter(o => typeof o?.id === 'string' && Array.isArray(o.options))
            .map(o => [o.id, o.options.map(v => v?.value).filter(v => typeof v === 'string')]));
          return { id: m.value, label: typeof m.name === 'string' && m.name ? m.name : m.value, parameterized: true, parameters,
            ...(values.length > 1 ? { efforts: values.map(o => o.value), effortOption: option.id,
              effortNames: Object.fromEntries(values.map(o => [o.value, typeof o.name === 'string' && o.name ? o.name : o.value])) } : {}) };
        });
        if (parsed.length) models = parsed;
      } catch { /* Older CLI without the extension: keep the plain model list. */ }
      this.models = models;
      if (!this.models.length) throw new Error('Cursor returned no model IDs. Refresh its CLI and try again.');
      return this.models;
    } finally { rpc.close(); }
  }
  connect({ cwd, model, signal, noTools = false, onUpdate = () => {}, onRequest = async () => ({ outcome: 'cancelled' }) }) {
    if (noTools) {
      cwd = path.join(cwd, 'cursor-review');
      const directory = path.join(cwd, '.cursor');
      fs.mkdirSync(directory, { recursive: true });
      if (fs.realpathSync(directory) !== path.resolve(directory)) throw new Error('Cursor review settings must not be redirected through a link.');
      // Ask mode still has read tools; keep classifiers in an empty directory with explicit denials.
      const file = path.join(directory, 'cli.json');
      const text = JSON.stringify({ permissions: { allow: [], deny: ['Read(**)', 'Write(**)', 'Shell(*)', 'WebFetch(*)', 'Mcp(*:*)'] } });
      if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) atomicWrite(file, text);
    }
    // CLI aliases differ from ACP model IDs. run() selects the exact ACP ID before prompting.
    const child = this.start(['--model', 'auto', 'acp'], cwd);
    const pending = new Map(); let next = 0, buffer = '', closed = false;
    const write = value => { if (!closed) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n'); };
    const fail = e => { for (const p of pending.values()) { clearTimeout(p.timer); p.reject(e); } pending.clear(); };
    const close = () => { if (closed) return; closed = true; stop(child); fail(new Error('Cursor connection closed.')); signal?.removeEventListener('abort', close); };
    const call = (method, params, timeout = 20000) => new Promise((resolve, reject) => {
      if (closed) return reject(new Error('Cursor connection closed.'));
      const id = ++next;
      const timer = timeout ? setTimeout(() => { pending.delete(id); reject(new Error(`Cursor ${method} timed out.`)); close(); }, timeout) : null;
      pending.set(id, { resolve, reject, timer }); write({ id, method, params });
    });
    child.stdout.on('data', d => {
      if (closed) return;
      buffer += d;
      if (buffer.length > 16 * 1024 * 1024) { close(); return; }
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end).trim(); buffer = buffer.slice(end + 1); if (!line) continue;
        let msg; try { msg = JSON.parse(line); } catch { fail(new Error('Invalid Cursor ACP response.')); close(); return; }
        if (msg.method && msg.id !== undefined) {
          Promise.resolve().then(() => onRequest(msg.method, msg.params)).then(result => write({ id: msg.id, result }), () => write({ id: msg.id, error: { code: -32603, message: 'Request could not be completed.' } }));
        } else if (msg.method === 'session/update') onUpdate(msg.params);
        else if (pending.has(msg.id)) {
          const p = pending.get(msg.id); pending.delete(msg.id); clearTimeout(p.timer);
          msg.error ? p.reject(new Error(msg.error.message || 'Cursor request failed.')) : p.resolve(msg.result);
        }
      }
    });
    child.stderr.on('data', () => {});
    child.once('error', e => { fail(e); close(); }); child.once('close', () => { closed = true; fail(new Error('Cursor connection closed.')); signal?.removeEventListener('abort', close); });
    signal?.addEventListener('abort', close, { once: true }); if (signal?.aborted) close();
    return { call, close, child, cwd, open: () => !closed, notify: (method, params) => write({ method, params }) };
  }
  async run({ cwd, model, effort, effortOption, parameterized, parameters = [], prompt, images = [], resume, access, signal, onEvent = () => {}, onActivity, approve = async () => false, schema, schemaInHistory = false, helpers, onInput, instructions = WORKER_INSTRUCTIONS, spare = false, prepareOnly = false }) {
    // A model's "Fast off" entry (grok-4.7+nofast, providers.cjs) is that model with Cursor's fast option off.
    if (typeof model === 'string' && model.endsWith('+nofast')) {
      model = model.slice(0, -'+nofast'.length);
      parameters = [...parameters.filter(p => p?.id !== 'fast'), { id: 'fast', value: 'false' }];
      parameterized = true;
    }
    // Models from cursor/list_available_models are base names with separate parameters: Cursor accepts them, and their
    // reasoning option, only from a client that declares the parameterized model picker.
    const setEffort = typeof effort === 'string' && effort && typeof effortOption === 'string' && effortOption;
    const picker = parameterized === true || setEffort;
    // Each prompt has its own reply id, approval signal and start time (Send now replaces the prompt in this session).
    let sessionId, output = '', segment = '', prompting = false, toolError = null, messageId = randomUUID(), promptAbort = new AbortController(), promptStartedAt = Date.now();
    const tools = new Map();
    const imageCalls = new Map();
    const children = new Map(), thinking = new Set();
    const childCalls = new Map(), taskDetails = new Map();
    const reportChild = child => {
      const parent = children.get(child.parent);
      const text = [child.task, child.description !== child.task && child.description,
        child.role && 'Role: ' + child.role, child.model && 'Model: ' + child.model,
        child.durationMs !== undefined && 'Duration: ' + child.durationMs + ' ms',
        'Agent: ' + (child.agentId || child.id), 'Parent: ' + (parent?.name || child.parent)].filter(Boolean).join('\n');
      onEvent({ type: 'info', kind: 'agent', id: 'cursor:agent:' + child.id, title: child.name || 'Cursor agent', text,
        ...(child.state && { status: child.state }) });
    };
    const progress = (id, title, text) => onEvent({ type: 'info', kind: 'progress', id: 'cursor:' + id, title, text });
    const listText = entries => entries.filter(e => typeof e?.content === 'string' && e.content)
      .map(e => [e.status, e.priority, e.content].filter(s => typeof s === 'string' && s).join(' · ')).join('\n');
    // The conversation's parked connection is reused when it serves the same folder, tools and model picker.
    const mcpServers = (!schema && helpers?.cursorServers) ? helpers.cursorServers : [];
    const key = JSON.stringify([cwd, !!schema, !!picker, mcpServers]);
    const mode = schema || access === 'read-only' ? 'ask' : 'agent';
    // A one-off starts from this bot's ready session when it was readied with the same options (prepare).
    const sig = schema && !resume ? JSON.stringify([key, model, picker ? parameters : null, setEffort ? effort : null]) : null;
    const parked = resume ? this.unpark(resume) : sig ? this.takeSpare(sig) : null;
    let reused = parked?.key === key && parked.rpc.open?.() !== false ? parked : null;
    if (parked && !reused) parked.rpc.close();
    if (reused) {
      // The prompt call has no time limit, so a parked process must first answer a bounded call; a silent one is replaced.
      try {
        await reused.rpc.call('session/set_mode', { sessionId: reused.sessionId || resume, modeId: mode }, 20000);
        reused.applied.mode = mode;
      } catch {
        reused.rpc.close();
        reused = null;
      }
    }
    const rpc = reused?.rpc || this.connect({ cwd, model, noTools: !!schema,
      onUpdate: p => rpc.route.onUpdate(p), onRequest: (method, p) => rpc.route.onRequest(method, p) });
    const applied = reused?.applied || {};
    let init = reused?.init, keep = false, spared = false;
    // Stop closes this turn's connection, new or reused; a parked connection answers no one.
    const abort = () => rpc.close();
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) rpc.close();
    rpc.route = {
      onUpdate: p => {
        if (!prompting || (p.sessionId !== sessionId && !children.has(p.sessionId))) return;
        const u = p.update;
        if (!schema && ['subagent_spawned', 'subagent_state_update'].includes(u?.sessionUpdate)) {
          const id = u.subagentSessionId;
          if (typeof id !== 'string' || !id || id === sessionId) return;
          const child = children.get(id) || { id, parent: p.sessionId };
          if (child.parent !== p.sessionId) return;
          const meta = u._meta?.cursor;
          for (const [key, value] of Object.entries({ name: u.name, task: u.task, state: u.state, model: meta?.model, agentId: meta?.agentId })) {
            if (typeof value === 'string' && value) child[key] = value;
          }
          if (typeof meta?.toolCallId === 'string' && meta.toolCallId) {
            childCalls.set(meta.toolCallId, child);
            if (p.sessionId === sessionId) Object.assign(child, taskDetails.get(meta.toolCallId));
          }
          children.set(id, child);
          reportChild(child);
          return;
        }
        const sender = children.get(p.sessionId);
        if (u?.sessionUpdate === 'agent_thought_chunk' && !thinking.has(p.sessionId) &&
            !['completed', 'failed', 'cancelled', 'disconnected'].includes(sender?.state)) {
          thinking.add(p.sessionId);
          const name = sender?.name;
          onEvent({ type: 'info', kind: 'reasoning', id: 'cursor:reasoning:' + randomUUID(), title: name ? 'Reasoning · ' + name : 'Reasoning', text: '' });
        }
        if (['agent_message_chunk', 'tool_call'].includes(u?.sessionUpdate)) thinking.delete(p.sessionId);
        if (p.sessionId !== sessionId) return; // Child replies and tools do not belong to the parent's conversation.
        if (u?.sessionUpdate === 'plan' && Array.isArray(u.entries)) {
          const text = listText(u.entries);
          if (text || !u.entries.length) progress('plan:' + sessionId, 'Plan', text || 'No plan entries.');
        }
        if (u?.sessionUpdate === 'tool_call_update' && u.status === 'in_progress' && /^Create Plan(?::|$)/.test(tools.get(u.toolCallId)?.name)) {
          // Only these messages come from Cursor's plan-file progress presenter; never forward arbitrary tool output.
          for (const block of Array.isArray(u.content) ? u.content : []) {
            const text = block?.type === 'content' && block.content?.type === 'text' && block.content.text;
            if (typeof text === 'string' && /^(Processing plan\.\.\.|Creating plan file\.\.\.|Plan saved to [^\r\n]+)$/.test(text))
              progress('plan-file:' + u.toolCallId, 'Plan file', text);
          }
        }
        if (schema && u?.sessionUpdate === 'tool_call') {
          // Cursor can start read/search tools without a permission request. Never accept a tool-using classifier's result.
          toolError = invalidResponse();
          rpc.close();
          return;
        }
        if (['agent_message_chunk', 'agent_thought_chunk'].includes(u?.sessionUpdate) && u.content?.type === 'text' && u.content.text) onActivity?.();
        if (u?.sessionUpdate === 'agent_message_chunk' && u.content?.type === 'text') {
          if (!segment && output) output += '\n\n';
          output += u.content.text; segment += u.content.text;
          onEvent({ type: 'assistant', session_id: sessionId, message: { id: messageId, content: [{ type: 'text', text: segment }] } });
        }
        // Text written after a tool call is a new message below its card, not an addition to the text above it.
        if (u?.sessionUpdate === 'tool_call' && segment) { messageId = randomUUID(); segment = ''; }
        // Cursor often names a tool and fills its input in a later update (a grep starts as "grep" with {}).
        if (u?.sessionUpdate === 'tool_call' || (u?.sessionUpdate === 'tool_call_update' && (u.title || u.rawInput))) {
          const known = tools.get(u.toolCallId) || {};
          const tool = { name: u.title || known.name || u.kind || 'Cursor tool', input: u.rawInput || known.input || {} };
          tools.set(u.toolCallId, tool);
          onEvent({ type: 'assistant', session_id: sessionId, message: { content: [{ type: 'tool_use', id: u.toolCallId, ...tool }] } });
          if (u.rawInput?._toolName === 'generateImage' || imageCalls.has(u.toolCallId)) {
            const prev = imageCalls.get(u.toolCallId) || {};
            const entry = {
              prompt: typeof u.rawInput?.description === 'string' && u.rawInput.description ? u.rawInput.description : prev.prompt || null,
              filePath: typeof u.rawInput?.filename === 'string' && u.rawInput.filename ? u.rawInput.filename : prev.filePath || null,
              completed: !!prev.completed,
            };
            imageCalls.set(u.toolCallId, entry);
            onEvent({ type: 'imageGeneration', id: 'img:' + u.toolCallId, status: entry.completed ? 'completed' : 'in_progress',
              revisedPrompt: entry.prompt, savedPath: entry.filePath });
          }
        }
        if (u?.sessionUpdate === 'tool_call_update' && ['completed', 'failed'].includes(u.status)) {
          const out = toolOutput(u);
          onEvent({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: u.toolCallId, is_error: u.status === 'failed', content: out }] } });
          if (imageCalls.has(u.toolCallId)) {
            const entry = imageCalls.get(u.toolCallId);
            entry.completed = u.status === 'completed';
            const raw = u.rawOutput && typeof u.rawOutput === 'object' ? u.rawOutput : null;
            const filePath = (typeof raw?.filePath === 'string' && raw.filePath) || (typeof raw?.result?.filePath === 'string' && raw.result.filePath) || entry.filePath || null;
            const imageData = (typeof raw?.imageData === 'string' && raw.imageData) || (typeof raw?.result?.imageData === 'string' && raw.result.imageData) || '';
            if (filePath) entry.filePath = filePath;
            onEvent({ type: 'imageGeneration', id: 'img:' + u.toolCallId, status: u.status,
              revisedPrompt: entry.prompt, savedPath: filePath, result: imageData,
              output: out, is_error: u.status === 'failed' });
          }
        }
      },
      onRequest: async (method, p) => {
        // Cursor's presenter uses extension *requests* without a sessionId. Link them only by a current native call.
        if (method === 'cursor/task' || method === 'cursor/update_todos' || method === 'cursor/generate_image') {
          if (schema || !prompting || !p?.toolCallId || (p.sessionId && p.sessionId !== sessionId)) return {};
          if (method === 'cursor/generate_image') {
            const prev = imageCalls.get(p.toolCallId) || {};
            const entry = {
              prompt: typeof p.description === 'string' && p.description ? p.description : prev.prompt || null,
              filePath: typeof p.filePath === 'string' && p.filePath ? p.filePath : prev.filePath || null,
              completed: !!prev.completed,
            };
            imageCalls.set(p.toolCallId, entry);
            onEvent({ type: 'imageGeneration', id: 'img:' + p.toolCallId, status: entry.completed ? 'completed' : 'in_progress',
              revisedPrompt: entry.prompt, savedPath: entry.filePath });
            return {};
          }
          const child = childCalls.get(p.toolCallId);
          if (method === 'cursor/task' && (child || tools.has(p.toolCallId))) {
            const details = taskDetails.get(p.toolCallId) || {};
            if (Number.isSafeInteger(p.durationMs) && p.durationMs >= 0) details.durationMs = p.durationMs;
            for (const [key, value] of Object.entries({ description: p.description, role: p.subagentType?.custom ?? p.subagentType, model: p.model, agentId: p.agentId })) {
              if (typeof value === 'string' && value) details[key] = value;
            }
            taskDetails.set(p.toolCallId, details);
            if (child) { Object.assign(child, details); reportChild(child); }
          } else if (method === 'cursor/update_todos' && tools.has(p.toolCallId) && Array.isArray(p.todos)) {
            const todos = applied.todos ||= new Map();
            if (!p.merge) todos.clear();
            for (const todo of p.todos) {
              if (typeof todo?.id === 'string' && typeof todo.content === 'string') todos.set(todo.id, todo);
            }
            progress('todos:' + sessionId, 'Todos', listText([...todos.values()]) || 'No todos.');
          }
          return {};
        }
        if (method === 'session/request_permission') {
          // Ask and Workspace access both ask the user in the Harness, like Codex and Claude; classifiers never get tools.
          // The prompt's own signal: after Send now a late answer cannot approve the replacement prompt's tools.
          const asked = promptAbort.signal;
          const allowed = !schema && (access === 'danger-full-access' || await approve(p.toolCall, { signal: asked }) === true) && !asked.aborted;
          const option = p.options?.find(o => o.kind === (allowed ? 'allow_once' : 'reject_once'));
          return { outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } };
        }
        if (method === 'cursor/create_plan') return { outcome: { outcome: !schema && await approve({ title: p.name || 'Approve Cursor plan', rawInput: p.plan, kind: 'plan' }) ? 'accepted' : 'rejected' } };
        if (method === 'cursor/ask_question') return { outcome: { outcome: 'skipped', reason: 'Ask the user in the chat response.' } };
        return { outcome: 'cancelled' };
      } };
    try {
      init ??= await rpc.call('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false,
        _meta: { ...(!schema && { subagents: true }), ...(picker && { parameterizedModelPicker: true }) } }, clientInfo: { name: 'phasma-harness', version: '0.1.0' } });
      if (images.length && !init.agentCapabilities?.promptCapabilities?.image) throw new Error('Cursor CLI did not advertise image support.');
      // Authentication is completed by the official login command, never token extraction.
      // Classifiers keep an empty MCP list. Workers get the bundled helper MCP via session mcpServers.
      if (reused) sessionId = reused.sessionId || resume;
      else {
        const s = await rpc.call(resume ? 'session/load' : 'session/new', { ...(resume ? { sessionId: resume } : {}), cwd: rpc.cwd || cwd, mcpServers });
        if (resume && s.sessionId && s.sessionId !== resume) throw new Error('Cursor loaded a different conversation. No message was sent.');
        sessionId = resume || s.sessionId;
      }
      if (!sessionId) throw new Error('Cursor did not return a session ID.');
      onEvent({ type: 'system', session_id: sessionId });
      // A reused connection keeps its model, parameters and mode; only what differs is set again.
      if (applied.model !== model) {
        await rpc.call('session/set_model', { sessionId, modelId: model });
        applied.model = model; applied.config = null;
      }
      const config = JSON.stringify([picker ? parameters : null, setEffort ? effort : null]);
      if (applied.config !== config) {
        // Other saved parameters of the model (e.g. context, fast), then the reasoning level.
        // Each answer lists the session's options; its "context" value is the window in effect (checked 2026-11-04).
        let reported = null;
        const note = updated => { reported = contextSize((updated?.configOptions || []).find(o => o?.id === 'context')?.currentValue) ?? reported; };
        if (picker) for (const p of parameters) {
          if (typeof p?.id === 'string' && typeof p.value === 'string' && p.id !== effortOption)
            note(await rpc.call('session/set_config_option', { sessionId, configId: p.id, value: p.value }));
        }
        if (setEffort) {
          const updated = await rpc.call('session/set_config_option', { sessionId, configId: effortOption, value: effort });
          note(updated);
          const current = (updated?.configOptions || []).find(o => o?.id === effortOption);
          if (current?.currentValue !== effort) throw new Error(`Cursor did not apply ${effortOption}=${effort} for ${model}.`);
        }
        applied.config = config;
        // Otherwise a saved variant ID (claude-opus-5-5[context=300k,…]), else the model's first context option, which is
        // Cursor's default. Models without the option (Auto, some older ones) report no window.
        applied.contextWindow = reported ?? contextSize(/[[,]context=([^,\]]+)/.exec(model)?.[1])
          ?? contextSize(this.models.find(m => m.id === model)?.parameters?.context?.[0]);
      }
      if (applied.mode !== mode) {
        await rpc.call('session/set_mode', { sessionId, modeId: mode });
        applied.mode = mode;
      }
      if (prepareOnly) {
        if (signal?.aborted || rpc.open?.() === false) return null;
        this.keepSpare({ rpc, key, sig, sessionId, init, applied });
        spared = true;
        return null;
      }
      prompting = true;
      const helperNote = (!schema && helpers?.instructions) ? '\n\nApp helper note (not Cursor system policy):' + helpers.instructions : '';
      const pictures = urls => {
        if (urls.length && !init.agentCapabilities?.promptCapabilities?.image) throw new Error('Cursor CLI did not advertise image support.');
        return urls.map(url => imageData(url)).map(({ mime, data }) => ({ type: 'image', mimeType: mime, data }));
      };
      const send = parts => {
        children.clear(); thinking.clear(); tools.clear(); imageCalls.clear(); childCalls.clear(); taskDetails.clear();
        promptAbort = new AbortController(); promptStartedAt = Date.now(); messageId = randomUUID(); output = ''; segment = '';
        return rpc.call('session/prompt', { sessionId, prompt: parts }, 0);
      };
      let current = send([{ type: 'text', text: (schema || !instructions ? '' : 'Harness worker defaults (subject to user overrides):\n' + instructions + '\n\nCurrent request:\n') + prompt + helperNote + (schema && !(resume && schemaInHistory) ? '\nReturn only JSON matching this schema: ' + JSON.stringify(schema) : '') }, ...pictures(images)]);
      let steering = null, finished = false;
      // ACP runs one prompt at a time: Send now cancels the step, closes its approvals, stops what it started, then
      // prompts again in the same session and process. Unconfirmed cleanup keeps the message queued.
      const steer = async message => {
        const parts = [{ type: 'text', text: message.text }, ...pictures(message.images || [])];
        const previous = current;
        promptAbort.abort();
        const { interrupted, remaining } = stopStartedSince(rpc.child, promptStartedAt, `${rpc.child?.ownerKey || 'cursor'}/${randomUUID()}`,
          async () => {
            rpc.notify('session/cancel', { sessionId });
            return stepStopped(previous, 'Cursor');
          }, async () => {});
        await interrupted;
        if ((await remaining).length)
          throw new Error('Cursor has not confirmed that the cancelled step stopped. The message stays queued.');
        // A Stop or failure during cleanup ended the run: nothing may be sent on its closing connection.
        if (finished || signal?.aborted)
          throw new Error('Cursor stopped before the message was sent. The message stays queued.');

        current = send(parts);
      };
      if (!schema) onInput?.((message, { steer: now } = {}) => {
        if (!now)
          return Promise.reject(new Error('Cursor takes one prompt at a time. Use Send now to replace the current step.'));
        if (finished || steering || signal?.aborted)
          return Promise.reject(new Error('Cursor is no longer accepting messages.'));

        steering = steer(message).finally(() => { steering = null; });
        return steering;
      });

      let result;
      try {
        for (;;) {
          const mine = current;
          result = await mine;
          if (steering)
            await steering.catch(() => {});
          if (current === mine)
            break;
        }
      } finally {
        finished = true;
        onInput?.(null);
      }

      if (result.stopReason !== 'end_turn') throw new Error(`Cursor stopped: ${result.stopReason || 'unknown reason'}`);
      // Cursor reports usage and rate limits as a closing line of the reply, not as an error.
      const limit = cursorLimitText(output);
      if (limit) throw Object.assign(new Error(`Cursor: ${limit}.`), { limit: { until: null, reason: `Cursor: ${limit}.` } });
      keep = true;
      return { result: output, session_id: sessionId, ...(applied.contextWindow ? { contextWindow: applied.contextWindow } : {}) };
    } catch (error) { throw toolError || error; }
    finally {
      signal?.removeEventListener('abort', abort);
      // After its turn a connection approves nothing; only a structured one-off (never resumed) is not kept.
      rpc.route = { onUpdate: () => {}, onRequest: async () => ({ outcome: 'cancelled' }) };
      if (keep && (resume || !schema) && !signal?.aborted && rpc.open?.() !== false) this.park(sessionId, { rpc, key, init, applied });
      else if (!spared) rpc.close();
      // Its session was used once; the next one-off of these options starts from a new ready one.
      if (sig && spare && !prepareOnly) this.prepare({ cwd, model, effort, effortOption, parameterized, parameters, schema });
      if (toolError && rpc.child && (await stopTree(rpc.child)).length) throw new Error('Cursor review process cleanup is not confirmed.');
    }
  }
  close() { this.closeWarm(); for (const c of this.children) stop(c); }
}
module.exports = { CursorCLI, launchCursor, parseStatus, parseAbout, compactDiff, toolOutput };
