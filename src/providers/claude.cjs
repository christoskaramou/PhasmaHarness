const { WORKER_INSTRUCTIONS } = require('../worker-instructions.cjs');
const { CLAUDE_MODEL_WINDOWS } = require('./limits.cjs');
const { stripTaskStatus } = require('../routing/task-state.cjs');
const { agentResultText, coveredResultIds } = require('../job-reports.cjs');
const { imageData } = require('../image-input.cjs');
const { spawn } = require('node:child_process');
const { spawnOwned, stopTree } = require('../process-tree.cjs');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash, randomUUID } = require('node:crypto');

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
// How long a live follow-up waits for Claude to echo it back before it counts as uncertain.
const DELIVERY_MS = 30000;
// How long input stays open after the last background task ends; the CLI starts its wake-up turn within ~0.1 s (2026-10-28).
const WAKE_MS = 5000;
// Ask mode keeps a small tool set (smaller prompts, no subagents); anything beyond reading inside the workspace asks.
const ASK_TOOLS = ['Read', 'Glob', 'Grep', 'Bash', 'Edit', 'Write', 'WebFetch', 'WebSearch'];
// Tools that only work with an interactive Claude Code user; in the Harness they would show as unanswerable prompts.
const INTERACTIVE_TOOLS = ['AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode'];
// Claude's own subagent tools: a turn that must not start a subagent refuses them.
const SUBAGENT_TOOLS = ['Agent', 'Task'];
const ASK_NOTE = '\nHarness access: tool calls outside the pre-approved set wait for the user\'s approval. Prefer Read/Glob/Grep for inspection and group shell commands to keep approvals few.';
// Claude reads the user's messages only between steps, so a foreground wait on its own background task hides them.
const BACKGROUND_NOTE = '\nBackground work: after starting a background command or task, end your turn; its completion wakes you with a turn of its own. Never wait for it in the foreground (sleep loops, polling a file or log): the user\'s messages cannot reach you until that command ends. A subagent instead finishes its task before it reports.';

// Bots get Harness's rules and skills, not the user's personal Claude Code setup: user settings (their hooks,
// permissions, skills and subagents), the home CLAUDE.md and auto-memory stay out, and every plugin not in BOT_PLUGINS is off.
// The workspace's own CLAUDE.md files load as they do outside Harness; project settings/hooks and MCP servers remain available.
// BOT_PLUGINS (2027-01-01, the user) load while they are installed and on in Claude Code itself. Not clangd-lsp: one clangd
// per bot took 3.2 GB in PhasmaEngine. ponytail: a fixed list; make it a setting when it needs changing often.
const BOT_PLUGINS = ['egm@egm', 'claude-code-setup@claude-plugins-official'];
function withoutPersonalSetup(botPlugins = false) {
  const home = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  let plugins = {}, chosen = {};
  try {
    plugins = JSON.parse(fs.readFileSync(path.join(home, 'plugins', 'installed_plugins.json'), 'utf8')).plugins || {};
    if (botPlugins) chosen = JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8')).enabledPlugins || {};
  } catch { /* none installed, or none turned on */ }

  const settings = {
    claudeMdExcludes: [...new Set([path.join(home, 'CLAUDE.md'), path.join(os.homedir(), 'CLAUDE.md')].map(file => file.replace(/\\/g, '/')))],
    enabledPlugins: Object.fromEntries(Object.keys(plugins).map(id => [id, BOT_PLUGINS.includes(id) && chosen[id] === true])),
    autoMemoryEnabled: false,
  };
  return ['--setting-sources', 'project,local', '--settings', JSON.stringify(settings)];
}

// Leaving out user settings also drops the user's MCP servers; Claude reads them straight from ~/.claude.json as an MCP
// config, so nothing is copied.
function personalMcp() {
  const file = path.join(process.env.CLAUDE_CONFIG_DIR || os.homedir(), '.claude.json');
  try {
    return Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers || {}).length ? [file] : [];
  } catch {
    return [];
  }
}

// A finished worker turn leaves its Claude process running for the chat's next turn, which then skips the CLI start
// and MCP connects (measured 2026-11-04: 1.8 to 9.8 s cold, under 1 s warm). Like Cursor's: at most three stay warm
// across all bots, each for 10 minutes after its last turn, oldest first. A turn with other arguments (model, effort,
// access, instructions, folder) starts a fresh process.
const WARM = new Map();
const WARM_MS = 10 * 60 * 1000, WARM_MAX = 3;
function dropWarm(sessionId, stop = true) {
  const entry = WARM.get(sessionId);
  if (!entry) return null;
  clearTimeout(entry.timer);
  entry.child.removeListener('close', entry.onClose);
  if (entry.onParkedData) entry.child.stdout.removeListener('data', entry.onParkedData);
  WARM.delete(sessionId);
  if (stop) {
    stopTree(entry.child);
    if (entry.promptDirectory) fs.rmSync(entry.promptDirectory, { recursive: true, force: true });
  }
  return entry;
}

function executable() {
  const native = path.join(os.homedir(), '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude');
  return fs.existsSync(native) ? native : 'claude';
}

// Anthropic documents summary (not raw) thinking for these model families. Never infer
// the actual model from a launch alias: a message can come from a fallback model.
function summaryModel(model) {
  return typeof model === 'string' && /^claude-(?:(?:opus|sonnet|haiku|fable|mythos)-[45](?:-\d+)*|mythos-preview)(?:\[1m\])?$/.test(model);
}

// One parser per run: stream indexes are local to a model message (including nested agents).
function claudeDisplayEvents(emit, resume, previousInfo = [], display = {}) {
  const messages = new Map(), thinking = new Map(), tasks = new Map(), agentTools = new Map();
  let foregroundModel;
  for (const { claudeTask } of previousInfo)
    if (claudeTask && claudeTask.sessionId === resume) tasks.set(claudeTask.taskId, claudeTask);
  let background = new Set();
  let checkpoint, summaryId, goalId, lastThinking, tokenMarker, tokenPrompt, tokenTitle;
  const list = new Map();
  function taskEvent(task, snapshot = false, sessionId) {
    if (!task.task_id || task.ambient || task.skip_transcript) return;
    const known = tasks.get(task.task_id);
    const type = task.task_type || known?.taskType;
    if (type && !['local_agent', 'remote_agent', 'in_process_teammate', 'local_workflow', 'mcp_task'].includes(type)) return;
    const tool = agentTools.get(task.tool_use_id);
    const agent = [tool?.name, task.subagent_type || tool?.role].filter(Boolean).filter((s, i, a) => a.indexOf(s) === i).join(' · ');
    if (!known && !agent && !tool && !task.task_type && !task.handback && !task.summary_is_report) return;
    if (known?.run && task.run_id && task.run_id < known.run) return;
    const prior = known?.run && task.run_id && task.run_id !== known.run ? null : known;
    const patch = task.patch || {};
    const run = task.run_id || prior?.run;
    const id = prior?.id || 'claude-task:' + JSON.stringify([sessionId || resume || '', task.task_id, run || '']);
    const kind = ['mcp_task', 'local_workflow'].includes(type) ? 'progress' : prior?.kind || 'agent';
    const title = agent ? agent + ' · ' + task.task_id : prior?.title || (task.workflow_name || (kind === 'agent' ? 'Agent' : type)) + ' · ' + task.task_id;
    const report = task.handback_report;
    const handback = report && typeof report.text === 'string' && [report.warning, report.text].filter(s => typeof s === 'string' && s).join('\n');
    const description = handback || (task.handback !== 'withheld' && task.summary) || patch.error || patch.description || (snapshot && prior?.description) || task.description || prior?.description || '';
    const parent = task.parent_task_id || prior?.parent;
    const lastTool = task.last_tool_name || prior?.lastTool;
    const backgrounded = patch.is_backgrounded ?? task.is_backgrounded ?? (snapshot || prior?.backgrounded);
    const status = task.status || patch.status || (snapshot && prior?.status === 'no longer listed' ? 'running' : prior?.status) || 'running';
    const prompt = task.prompt || prior?.prompt, depth = task.spawn_depth ?? prior?.depth;
    const toolUses = task.usage?.tool_uses ?? prior?.toolUses, elapsed = task.usage?.duration_ms ?? prior?.elapsed;
    const awaited = task.awaited ?? prior?.awaited, offHost = task.off_host ?? prior?.offHost;
    const state = { id, run, title, description, parent, lastTool, backgrounded, status, kind, taskType: type, prompt, depth,
      toolUses, elapsed, awaited, offHost, taskId: task.task_id, sessionId: sessionId || prior?.sessionId || resume };
    tasks.set(task.task_id, state);
    const text = [description, prompt && prompt !== description && 'Task: ' + prompt, parent && 'Parent: ' + parent,
      Number.isInteger(depth) && 'Depth: ' + depth, lastTool && 'Last tool: ' + lastTool,
      Number.isFinite(toolUses) && 'Tool uses: ' + toolUses,
      Number.isFinite(elapsed) && 'Duration: ' + elapsed + ' ms', awaited && 'Caller waiting', offHost && 'Running off host',
      task.reason === 'worker_restart' && 'Worker restarted',
      backgrounded && 'Background task'].filter(Boolean).join('\n');
    emit({ type: 'info', kind, id, title, text, status }, state);
    return task.task_id;
  }
  return event => {
    const child = event.parent_tool_use_id || '';
    if (!child && event.type === 'system' && event.subtype === 'init') display.firstParty = event.served_by_anthropic === true;
    const frame = event.type === 'stream_event' ? event.event : null;
    if (frame?.type === 'message_start') {
      if (!child && frame.message?.id !== messages.get(child)) lastThinking = null;
      if (!child) foregroundModel = frame.message?.model;
      messages.set(child, frame.message?.id);
    }
    const message = event.message || frame?.message;
    const mid = message?.id || messages.get(child);
    function reason(index, status, value, append = false) {
      const key = JSON.stringify(['thinking', child, mid, index]);
      const previous = thinking.get(key);
      const id = previous?.id || (!child && tokenMarker) || key;
      if (!child) tokenMarker = null;
      let text = previous?.text || '';
      const model = message?.model || (mid && mid === messages.get('') ? foregroundModel : undefined);
      if (display.enabled && display.firstParty && !child && summaryModel(model) && typeof value === 'string' && (append ? value : value.trim()))
        text = append ? text + value : value;
      if (text === previous?.text && status === previous?.status) return;
      const info = { type: 'info', kind: 'reasoning', id, title: (!child && tokenTitle) || 'Thinking', text, status };
      thinking.set(key, info);
      if (!child) lastThinking = info;
      emit(info);
    }
    function rememberAgentTool(block) {
      if (block?.type === 'tool_use' && ['Agent', 'Task'].includes(block.name))
        agentTools.set(block.id, { name: block.input?.name, role: block.input?.subagent_type });
    }
    if (frame?.type === 'content_block_start') rememberAgentTool(frame.content_block);
    if (message && Array.isArray(message.content) && (event.type === 'assistant' || frame?.type === 'message_start')) {
      message.content = message.content.filter((block, index) => {
        if (['thinking', 'redacted_thinking'].includes(block.type)) {
          reason(index, frame ? 'inProgress' : 'completed', block.type === 'thinking' ? block.thinking : undefined); return false;
        }
        rememberAgentTool(block);
        return !child;
      });
    }
    if (frame?.type === 'content_block_start' && ['thinking', 'redacted_thinking'].includes(frame.content_block?.type)) {
      reason(frame.index, 'inProgress', frame.content_block.type === 'thinking' ? frame.content_block.thinking : undefined); return;
    }
    if (child && frame?.type === 'content_block_start' && frame.content_block?.type === 'text') return;
    if (frame?.type === 'content_block_delta' && frame.delta?.type === 'thinking_delta') {
      reason(frame.index, 'inProgress', frame.delta.thinking, true); return;
    }
    if (frame?.type === 'content_block_delta' && (frame.delta?.type === 'signature_delta' || (child && frame.delta?.type === 'text_delta'))) return;
    if (frame?.type === 'content_block_stop' && thinking.has(JSON.stringify(['thinking', child, mid, frame.index]))) {
      reason(frame.index, 'completed'); return;
    }
    if (child && event.type !== 'system' && event.type !== 'assistant' && frame?.type !== 'message_start') return;
    const progress = (id, title, text, status) => emit({ type: 'info', kind: 'progress', id, title, text, status });
    const publishList = () => progress('task-list', 'Task progress', [...list].map(([id, status]) => id + ': ' + status).join('\n'));
    const update = event.type === 'user' && !child && event.tool_use_result;
    if (update?.success === true && list.has(update.taskId) && typeof update.statusChange?.to === 'string') {
      if (update.statusChange.to === 'deleted') list.delete(update.taskId);
      else list.set(update.taskId, update.statusChange.to);
      publishList();
    }
    if (event.type === 'tool_use_summary' && !child && event.summary && event.uuid) {
      progress(event.uuid, 'Work summary', event.summary); return;
    }
    if (event.type === 'active_goal') {
      if (event.value?.condition) {
        goalId = 'claude-goal:' + event.value.set_at;
        progress(goalId, 'Goal', [event.value.condition, event.value.last_reason,
          Number.isInteger(event.value.iterations) && 'Iterations: ' + event.value.iterations].filter(Boolean).join('\n'));
      } else if (goalId) { progress(goalId, 'Goal', undefined, 'cleared'); goalId = null; }
      return;
    }
    if (event.type === 'system') {
      if (event.subtype === 'thinking_tokens' || event.subtype === 'thinking') {
        if (!child && event.user_message_uuid) {
          if (tokenPrompt && event.user_message_uuid !== tokenPrompt) { lastThinking = null; tokenMarker = null; tokenTitle = null; }
          tokenPrompt = event.user_message_uuid;
        }
        if (!child && (event.subtype === 'thinking' || event.estimated_tokens_delta > 0)) {
          if (Number.isSafeInteger(event.estimated_tokens) && event.estimated_tokens > 0)
            tokenTitle = 'Thinking · ~' + event.estimated_tokens + ' tokens this turn';
          if (lastThinking) {
            if (tokenTitle && lastThinking.title !== tokenTitle) emit({ ...lastThinking, title: tokenTitle });
          } else {
            tokenMarker ||= 'thinking-activity:' + (event.user_message_uuid || mid || event.uuid);
            emit({ type: 'info', kind: 'reasoning', id: tokenMarker, title: tokenTitle || 'Thinking', text: '' });
          }
        }
        return; // system/thinking.content is rendered thinking, not a designated public summary.
      }
      if (event.subtype === 'post_turn_summary' && event.summarizes_uuid && !child) {
        progress('post-turn:' + event.summarizes_uuid, 'Turn summary',
          [event.status_detail, event.needs_action].filter(Boolean).join('\n'), event.status_category); return;
      }
      if (event.subtype === 'away_summary' && event.content && !child) { progress(event.uuid, 'While away', event.content); return; }
      if (event.subtype === 'agents_killed') { progress(event.uuid, 'Background agents', 'Background agents terminated'); return; }
      if (event.subtype === 'file_snapshot' && Array.isArray(event.snapshot_files)) {
        progress(event.uuid, 'Session checkpoint', event.snapshot_files.map(f => f.key).filter(k => ['plan', 'todo'].includes(k)).join(', ')); return;
      }
      if (event.subtype === 'files_persisted' && Array.isArray(event.files) && Array.isArray(event.failed)) {
        progress(event.uuid, 'File checkpoint', event.files.length + ' saved · ' + event.failed.length + ' failed'); return;
      }
      if (event.subtype === 'task_summary') {
        if (event.detail) progress(summaryId ||= event.uuid, 'Progress', event.detail);
        else summaryId = null;
        return;
      }
      if (event.subtype === 'task_list_statuses' && Array.isArray(event.statuses)) {
        for (const entry of event.statuses) if (entry.id && entry.status) list.set(entry.id, entry.status);
        if (list.size) publishList();
        return;
      }
      if (event.subtype === 'status' && (event.status === 'compacting' || event.compact_result)) {
        if (event.status === 'compacting') checkpoint = event.uuid || randomUUID();
        progress(checkpoint ||= event.uuid || randomUUID(), 'Context compaction', event.compact_error || undefined, event.compact_result || 'compacting');
        return;
      }
      if (event.subtype === 'compact_boundary') {
        const m = event.compact_metadata;
        progress(checkpoint ||= event.uuid || randomUUID(), 'Context compaction', [m?.trigger, Number.isFinite(m?.pre_tokens) && m.pre_tokens + ' tokens before',
          Number.isFinite(m?.post_tokens) && m.post_tokens + ' tokens after'].filter(Boolean).join(' · '), 'completed');
        return;
      }
      if (['task_started', 'task_progress', 'task_updated', 'task_notification'].includes(event.subtype)) {
        taskEvent(event, false, event.session_id); return;
      }
      if (event.subtype === 'background_tasks_changed' && Array.isArray(event.tasks)) {
        const live = new Set(event.tasks.map(task => taskEvent(task, true, event.session_id)).filter(Boolean));
        for (const id of background) {
          if (!live.has(id) && tasks.get(id)?.status === 'running') taskEvent({ task_id: id, status: 'no longer listed' });
        }
        background = live;
      }
    }
    emit(event);
  };
}

class ClaudeCLI {
  constructor(launch = spawn, cleanup = stopTree) {
    this.launch = launch; this.cleanup = cleanup; this.children = new Set(); this.models = []; this.status = { installed: null, loggedIn: false };
  }
  start(args, cwd) {
    // Authentication stays inside the published CLI, including user-configured auth methods.
    const child = spawnOwned(this.launch, executable(), args, { cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    this.children.add(child); child.once('close', () => this.children.delete(child));
    return child;
  }
  async refresh() {
    this.authVerified = false;
    try {
      const result = await this.command(['auth', 'status']);
      const status = JSON.parse(result);
      this.status = { installed: true, loggedIn: status.loggedIn === true, authMethod: status.authMethod || null,
        email: status.loggedIn === true && typeof status.email === 'string' ? status.email : null,
        subscriptionType: status.loggedIn === true && typeof status.subscriptionType === 'string' ? status.subscriptionType : null };
      this.authVerified = this.status.loggedIn;
    } catch (error) { this.status = { installed: error.code !== 'ENOENT', loggedIn: false, error: error.code === 'ENOENT' ? 'Claude Code is not installed. Install it from Settings → Providers.' : 'Could not read Claude Code login status.' }; }
    if (this.status.loggedIn) {
      this.models = [];
      try { await this.discover(); delete this.status.modelsError; }
      catch (error) { this.status.modelsError = error.message; }
    } else this.models = [];
    return this.status;
  }
  accountKey() {
    return this.status.loggedIn ? createHash('sha256').update(JSON.stringify([
      this.status.authMethod || null, this.status.email || null, this.status.subscriptionType || null,
    ])).digest('hex') : null;
  }
  metadataHost() {
    return this.start(['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence',
      '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--tools', '', '--settings', '{"disableAllHooks":true}'], os.tmpdir());
  }
  async readUsage() {
    if (this.usageCleanupHost) {
      let remaining;
      try { remaining = await this.cleanup(this.usageCleanupHost); } catch { remaining = [-1]; }
      if (!Array.isArray(remaining) || remaining.length)
        throw Object.assign(new Error('Claude usage lookup cleanup is unconfirmed.'), { code: 'CLEANUP_UNCERTAIN' });
      this.usageCleanupHost = null;
    }
    return new Promise((resolve, reject) => {
      const child = this.metadataHost();
      let buffer = '', settled = false, initialized = false;
      const finish = (error, value) => {
        if (settled) return;
        settled = true; clearTimeout(timer);
        try { child.stdin.end(); } catch { /* Cleanup still owns this child. */ }
        Promise.resolve().then(() => this.cleanup(child)).then(remaining => {
          if (!Array.isArray(remaining) || remaining.length) {
            this.usageCleanupHost = child;
            reject(Object.assign(new Error('Claude usage lookup cleanup is unconfirmed.'), { code: 'CLEANUP_UNCERTAIN' }));
          }
          else if (error) reject(error);
          else resolve(value);
        }, () => {
          this.usageCleanupHost = child;
          reject(Object.assign(new Error('Claude usage lookup cleanup is unconfirmed.'), { code: 'CLEANUP_UNCERTAIN' }));
        });
      };
      const timer = setTimeout(() => finish(new Error('Claude usage lookup timed out.')), 10000);
      child.once('error', () => finish(new Error('Claude usage lookup could not start.')));
      child.once('close', () => finish(new Error('Claude usage lookup ended without a report.')));
      child.stdin.on('error', () => {});
      child.stderr.on('data', () => {});
      child.stdout.on('data', data => {
        buffer += data;
        if (buffer.length > 1024 * 1024) { finish(new Error('Claude usage report exceeded its size limit.')); return; }
        let newline;
        while (!settled && (newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline).trim(); buffer = buffer.slice(newline + 1);
          if (!line) continue;
          let event;
          try { event = JSON.parse(line); }
          catch { finish(new Error('Claude usage lookup returned an invalid event.')); return; }
          if (event.type !== 'control_response') continue;
          const response = event.response;
          if (response?.request_id === 'quota-init' && !initialized) {
            if (response.subtype === 'error') { finish(new Error('Claude usage initialization is unavailable.')); return; }
            initialized = true;
            child.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'quota-read',
              request: { subtype: 'get_usage', skip_behaviors: true } }) + '\n');
          } else if (response?.request_id === 'quota-read' && initialized) {
            if (response.subtype !== 'success' || !response.response || typeof response.response !== 'object')
              finish(new Error('This Claude Code version did not provide a usage report.'));
            else finish(null, response.response);
          }
        }
      });
      child.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'quota-init',
        request: { subtype: 'initialize', hooks: {} } }) + '\n');
    });
  }
  discover() {
    return new Promise((resolve, reject) => {
      const child = this.metadataHost();
      let buffer = '', settled = false;
      const finish = (error, models) => {
        if (settled) return;
        settled = true; clearTimeout(timer); child.kill();
        if (error) reject(error); else { this.models = models; resolve(models); }
      };
      const timer = setTimeout(() => finish(new Error('Claude model discovery timed out.')), 15000);
      child.on('error', error => finish(error));
      child.on('close', () => finish(new Error('Claude model discovery ended without a model list.')));
      child.stdin.on('error', error => finish(error));
      child.stderr.on('data', () => {});
      child.stdout.on('data', data => {
        buffer += data;
        if (buffer.length > 1024 * 1024) return finish(new Error('Claude model response exceeded the size limit.'));
        let end;
        while ((end = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
          try {
            const event = JSON.parse(line);
            if (event.type !== 'control_response' || event.response?.request_id !== 'models') continue;
            const entries = event.response.response?.models;
            if (!Array.isArray(entries) || !entries.length) throw new Error('Claude returned no available models.');
            const models = new Map();
            for (const entry of entries) {
              let model = entry.resolvedModel || entry.value;
              if (typeof model !== 'string' || !model.trim()) throw new Error('Claude returned an invalid model.');
              if (entry.value?.endsWith('[1m]') && !model.endsWith('[1m]')) model += '[1m]';
              const efforts = entry.supportsEffort && Array.isArray(entry.supportedEffortLevels) ? EFFORTS.filter(e => entry.supportedEffortLevels.includes(e)) : [];
              // Remember which CLI aliases (opus, sonnet[1m], …) resolve to this model, so saved alias IDs can be migrated.
              const aliases = [...(models.get(model)?.aliases || []), ...(typeof entry.value === 'string' && !entry.value.startsWith('claude-') ? [entry.value] : [])];
              models.set(model, { id: `claude-cli:${model}`, model, label: model, provider: 'claude-cli', effort: null, efforts, aliases,
                rank: 35, worker: true, router: true, images: true });
            }
            finish(null, [...models.values()]);
          } catch (error) { finish(error); }
        }
      });
      child.stdin.write(JSON.stringify({ type: 'control_request', request_id: 'models', request: { subtype: 'initialize', hooks: {} } }) + '\n');
    });
  }
  command(args, onOutput, timeout = 15000) {
    return new Promise((resolve, reject) => {
      const child = this.start(args); let output = '';
      const timer = setTimeout(() => { child.kill(); reject(new Error('Claude Code command timed out.')); }, timeout);
      child.stdout.on('data', data => { output += data; onOutput?.(String(data)); });
      child.stderr.on('data', data => onOutput?.(String(data)));
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('close', code => { clearTimeout(timer); if (code && !output.trim().startsWith('{')) reject(new Error('Claude Code command failed.')); else resolve(output); });
      child.stdin.end();
    });
  }
  // `terminal` (src/providers/terminal.cjs) shows the sign-in in a window, so its code can be pasted; else it runs hidden.
  async login(open, terminal) {
    if (this.loginPending) throw new Error('Claude sign-in is already running.');
    this.loginPending = true;
    let buffer = '', opened = false;
    try {
      if (terminal && await terminal('Claude sign-in', executable(), ['auth', 'login'], { timeoutMs: 600000 })) return await this.refresh();
      await this.command(['auth', 'login'], chunk => {
        buffer = (buffer + chunk).slice(-16000);
        const match = buffer.slice(0, buffer.lastIndexOf('\n') + 1).match(/https:\/\/[^\s\u001b]+/g)?.find(value => {
          try { const u = new URL(value); return ['claude.ai', 'platform.claude.com', 'console.anthropic.com'].includes(u.hostname); } catch { return false; }
        });
        if (match && !opened) { opened = true; open(match); }
      }, 300000);
      return await this.refresh();
    } finally { this.loginPending = false; }
  }
  async logout() {
    if (this.loginPending) throw new Error('Claude sign-in is already running.');
    try {
      await this.command(['auth', 'logout'], undefined, 30000);
    } catch (error) {
      if (error.code === 'ENOENT') throw new Error('Claude Code is not installed. Install it from Settings → Providers.');
      // Fall through to refresh; status may already be signed out.
    }
    return await this.refresh();
  }
  run({ cwd, model, effort, prompt, images = [], resume, previousInfo, access, signal, onEvent = () => {}, approve, schema, displaySummaries = !schema, helpers, onInput, instructions = WORKER_INSTRUCTIONS, managedInstructions = false, persistSession = false, noSubagents = false }) {
    let promptDirectory, kept = false;
    const self = this;
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new Error('Claude stopped.'));
      const args = ['-p', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json', '--include-partial-messages', '--model', model,
        // Classifier calls and read-only turns have no Skill tool to use a plugin with.
        ...withoutPersonalSetup(!schema && access !== 'read-only')];
      const summarized = displaySummaries && summaryModel(this.models.find(m => m.aliases?.includes(model))?.model || model);
      if (summarized) args.push('--thinking-display', 'summarized');
      if (onInput && !schema) args.push('--replay-user-messages');
      if (EFFORTS.includes(effort)) args.push('--effort', effort);
      // With an approval callback, the Harness access setting applies: pre-approved tools run, anything else asks the user in the Harness.
      const ask = !schema && typeof approve === 'function' && ['read-only', 'workspace-write'].includes(access);
      const basePrompt = 'Preserve unrelated changes. Do not commit or push unless explicitly requested. Use one agent unless delegation is requested. Report permission denials clearly.';
      const systemPrompt = (schema ? basePrompt : instructions) + (!schema && helpers?.instructions ? helpers.instructions : '') + (ask ? ASK_NOTE : '') +
        (schema ? '' : BACKGROUND_NOTE);
      if (managedInstructions && !schema) {
        // File flags avoid Windows' command-line limit and pass the same rules to native nested agents.
        promptDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'phasma-claude-instructions-'));
        const file = path.join(promptDirectory, 'instructions.txt');
        fs.writeFileSync(file, systemPrompt, { mode: 0o600, flag: 'wx' });
        args.push('--append-system-prompt-file', file, '--append-subagent-system-prompt-file', file, '--system-prompt-snapshot', 'off');
      } else args.push('--append-system-prompt', systemPrompt);
      if (resume) args.push('--resume', resume);
      if (schema) args.push('--tools', '', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', ...(!persistSession ? ['--no-session-persistence'] : []), '--json-schema', JSON.stringify(schema));
      else {
        // Not --strict-mcp-config: the user's own MCP servers stay, with ours added.
        const mcp = [...personalMcp(), ...(helpers?.claudeConfig ? [JSON.stringify(helpers.claudeConfig)] : [])];
        if (mcp.length)
          args.push('--mcp-config', ...mcp);
        if (ask) {
          const helperTools = helpers ? helpers.allowedTools(access) : [];
          if (access === 'read-only') {
            // Ask: reads inside the workspace and commands Claude Code classifies as read-only run;
            // reads outside the workspace, other commands, edits and web access ask.
            args.push('--tools', [...ASK_TOOLS, ...helperTools].join(','));
            if (helperTools.length) args.push('--allowedTools', helperTools.join(','));
          } else {
            // Workspace (acceptEdits): reads anywhere, edits and filesystem commands inside the workspace run;
            // other commands, edits outside the workspace and web access ask.
            args.push('--allowedTools', ['Read', 'Glob', 'Grep', ...helperTools].join(','));
          }
          args.push('--disallowedTools', [...INTERACTIVE_TOOLS, ...(noSubagents ? SUBAGENT_TOOLS : [])].join(','), '--permission-prompt-tool', 'stdio');
        } else if (access === 'read-only') {
          const allowed = ['Read', 'Glob', 'Grep', ...(helpers ? helpers.allowedTools(access) : [])];
          args.push('--tools', allowed.join(','));
        } else if (access === 'workspace-write') {
          const allowed = ['Read', 'Glob', 'Grep', 'Edit', 'Write', ...(helpers ? helpers.allowedTools(access) : [])];
          args.push('--allowedTools', allowed.join(','));
        }
        // danger-full-access: leave Claude's native tool set unrestricted; helpers arrive via mcp-config.
        if (noSubagents) args.push('--disallowedTools', SUBAGENT_TOOLS.join(','));
      }
      args.push('--permission-mode', access === 'danger-full-access' && !schema ? 'bypassPermissions'
        : ask ? (access === 'workspace-write' ? 'acceptEdits' : 'default') : 'dontAsk');
      let settled = false, rateLimited = false, limitInfo = null;
      const deliveries = new Map(), controls = new Map();
      const done = (fn, value) => {
        if (settled) return;
        settled = true;
        onInput?.(null);
        for (const delivery of deliveries.values()) delivery.reject(new Error('Claude closed before confirming message delivery.'));
        deliveries.clear();
        clearTimeout(deliveryTimer);
        for (const request of controls.values()) request.reject(new Error('Claude closed before answering.'));
        fn(value);
      };
      // A worker turn reuses its chat's warm process when nothing it was started with changed.
      const poolable = !!onInput && !schema;
      const signature = poolable ? JSON.stringify([cwd, systemPrompt, args.map(arg => (promptDirectory && arg.startsWith(promptDirectory) ? 'file' : arg))
        .filter((arg, index, list) => arg !== '--resume' && list[index - 1] !== '--resume')]) : null;
      const warm = poolable && resume ? dropWarm(resume, false) : null;
      const reused = warm && warm.owner === this && warm.signature === signature && warm.child.exitCode === null && !warm.child.killed ? warm : null;
      if (warm && !reused) { stopTree(warm.child); if (warm.promptDirectory) fs.rmSync(warm.promptDirectory, { recursive: true, force: true }); }
      if (reused && promptDirectory) { fs.rmSync(promptDirectory, { recursive: true, force: true }); promptDirectory = reused.promptDirectory; }
      const child = reused ? reused.child : this.start(args, cwd); let buffer = reused?.remainder?.() || '', result, stderr = '';
      // The whole tree: Claude's tool commands and MCP servers would otherwise outlive it.
      const abort = () => stopTree(child); signal?.addEventListener('abort', abort, { once: true });
      if (!reused) child.stdin.on('error', () => {});
      let parked = false;
      let closed = false;
      // After a result Claude keeps running while a background task of it (background Bash, Monitor) runs, and answers
      // again when one ends, in a turn of its own that may start more tasks. Its input stays open until Claude is idle
      // with no task left and no such turn follows, so follow-ups reach it instead of waiting for the task.
      let idle = false, background = 0, tasksSeen = false, wake = null;
      // Claude takes follow-ups only between steps, so one may wait as long as a step runs. Only idle time, when Claude
      // takes them at once, counts toward the delivery timeout.
      let deliveryTimer = null;
      const watchDeliveries = () => {
        if (!idle || !deliveries.size) {
          clearTimeout(deliveryTimer);
          deliveryTimer = null;
        } else if (!deliveryTimer) {
          deliveryTimer = setTimeout(() => {
            deliveryTimer = null;
            for (const delivery of [...deliveries.values()])
              delivery.reject(new Error('Claude message delivery timed out. Check the conversation before resending.'));
          }, DELIVERY_MS);
        }
      };
      // Send now: Claude's own send-now interrupt hands it a waiting message at once and ends no background task; a plain
      // interrupt would end them, so a CLI without it keeps the message waiting for the current step.
      let sendNow = reused?.sendNow || false;
      // A resumed session first answers what it was left owing (a stopped task's notification) in a turn of its own, with
      // its own result; the prompt counts as taken only once Claude echoes it back (--replay-user-messages).
      const promptId = randomUUID();
      let promptPending = !!onInput && !schema;
      const closeIfIdle = () => {
        clearTimeout(wake);
        if (!idle || deliveries.size || background || !child.stdin.writable || child.stdin.writableEnded) return;
        onInput?.(null);
        if (poolable && result && !result.is_error && result.session_id && !signal?.aborted && !settled) return park();
        child.stdin.end();
      };
      // Once this run has had a task, a finished task's wake-up can follow Claude's answer (a task that ended mid-turn) or
      // the last task ending, so input closes only if no turn starts in time. A run without tasks closes at once.
      const settleInput = () => {
        if (!tasksSeen && !promptPending)
          return closeIfIdle();

        clearTimeout(wake);
        wake = setTimeout(closeIfIdle, WAKE_MS);
        wake.unref?.();
      };
      // Requests Harness makes of the running CLI (stop_task, get_task_output); like follow-ups they need its input open.
      let controlCount = 0;
      const control = request => new Promise((resolve, reject) => {
        if (settled || closed || !child.stdin.writable || child.stdin.writableEnded)
          return reject(new Error('Claude is no longer accepting requests.'));
        const id = `harness-${++controlCount}`;
        const timer = setTimeout(() => controls.get(id)?.reject(new Error('Claude did not answer in time.')), 10000);
        controls.set(id, {
          resolve: value => { clearTimeout(timer); controls.delete(id); resolve(value); },
          reject: error => { clearTimeout(timer); controls.delete(id); reject(error); },
        });
        child.stdin.write(JSON.stringify({ type: 'control_request', request_id: id, request }) + '\n');
      });
      const pending = new Map();
      const reply = (request_id, response) => {
        pending.delete(request_id);
        if (settled || closed || signal?.aborted || !child.stdin.writable || child.stdin.writableEnded) return;
        child.stdin.write(JSON.stringify({ type: 'control_response', response: { request_id, ...response } }) + '\n');
      };
      const permission = async event => {
        const request = event.request || {};
        if (request.subtype !== 'can_use_tool') return reply(event.request_id, { subtype: 'error', error: `Unsupported control request: ${request.subtype}` });
        const input = request.input && typeof request.input === 'object' ? request.input : {};
        let allowed = false;
        const cancel = new AbortController();
        pending.set(event.request_id, cancel);
        try {
          allowed = !signal?.aborted && await approve({
            title: request.title || `Allow Claude to use ${request.display_name || request.tool_name}?` + (request.blocked_path ? ` (${request.blocked_path})` : ''),
            // Shown to the user; an input field named "tool" must not hide the real tool name.
            rawInput: Object.hasOwn(input, 'tool') ? { tool: request.tool_name, input } : { tool: request.tool_name, ...input },
            // What "Allow for this session" keys on (see sessionAllowKey).
            toolName: String(request.tool_name || ''), input, blockedPath: request.blocked_path,
          }, { signal: cancel.signal }) === true;
        } catch { allowed = false; }
        if (cancel.signal.aborted) return pending.delete(event.request_id);
        reply(event.request_id, { subtype: 'success', response: allowed
          ? { behavior: 'allow', updatedInput: input, toolUseID: request.tool_use_id }
          : { behavior: 'deny', message: 'The user declined this in Phasma Harness.', toolUseID: request.tool_use_id } });
      };
      const onStderr = d => { stderr = (stderr + d).slice(-2000); };
      child.stderr.on('data', onStderr);
      const display = reused?.display || { enabled: displaySummaries, firstParty: false };
      const displayEvent = claudeDisplayEvents(onEvent, resume, previousInfo, display);
      const onStdout = d => {
        buffer += d;
        if (settled) return;
        if (buffer.length > 16 * 1024 * 1024) { done(reject, new Error('Claude event exceeded the size limit.')); stopTree(child); return; }
        let end;
        while ((end = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, end).trim(); buffer = buffer.slice(end + 1);
          if (!line) continue;
          let event;
          try { event = JSON.parse(line); }
          catch { done(reject, new Error('Invalid Claude Code stream event.')); stopTree(child); return; }
          if (event.type === 'control_response' && controls.has(event.response?.request_id)) {
            const answer = event.response;
            if (answer.subtype === 'success') controls.get(answer.request_id).resolve(answer.response || {});
            else controls.get(answer.request_id).reject(new Error(answer.error || 'Claude refused the request.'));
            continue;
          }
          if (ask && event.type === 'control_request') { permission(event).catch(() => {}); continue; }
          if (ask && event.type === 'control_cancel_request') { pending.get(event.request_id)?.abort(); continue; }
          if (event.type === 'user' && deliveries.has(event.uuid)) {
            deliveries.get(event.uuid).resolve();
            deliveries.delete(event.uuid);
            idle = false;
          }
          if (event.type === 'user' && event.uuid === promptId) {
            promptPending = false;
            idle = false;
          }
          // A turn Claude starts by itself, such as a finished task's wake-up, is not idle either.
          if (event.type === 'assistant' || (event.type === 'system' && event.subtype === 'init')) {
            idle = false;
            clearTimeout(wake);
          }
          if (event.type === 'system' && event.subtype === 'init')
            sendNow = (event.capabilities || []).includes('interrupt_send_now_v1');
          if (event.type === 'system' && event.subtype === 'background_tasks_changed' && Array.isArray(event.tasks)) {
            // Each event lists every live task; ambient ones are the CLI's own watchers, not the bot's work.
            background = event.tasks.filter(task => !task?.ambient).length;
            tasksSeen ||= background > 0;
            if (!background && idle)
              settleInput();
          }
          if (event.type === 'result' && event.parent_tool_use_id) continue;
          if (event.type === 'result') {
            // usage covers one result's calls; total_cost_usd and modelUsage are the session's running totals, so the
            // last result already holds them.
            if (result && onInput) {
              for (const key of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) {
                if (Number.isFinite(result.usage?.[key]) && Number.isFinite(event.usage?.[key]))
                  event.usage[key] += result.usage[key];
              }
            }
            result = event;
            idle = true;
            settleInput();
          }
          // Plan usage limits: the rate-limit event carries the window and its reset; a blocked reply is marked "rate_limit".
          if (event.type === 'rate_limit_event' && event.rate_limit_info) {
            limitInfo = event.rate_limit_info;
            this.onUsageChange?.();
          }
          if (event.type === 'assistant' && event.error === 'rate_limit') rateLimited = true;
          displayEvent(event);
        }
        watchDeliveries();
      };
      child.stdout.on('data', onStdout);
      const onError = error => done(reject, error);
      child.once('error', onError);
      const onClose = code => {
        closed = true;
        signal?.removeEventListener('abort', abort);
        for (const cancel of pending.values()) cancel.abort();
        if (signal?.aborted) done(reject, new Error('Claude stopped.'));
        else if (code || !result || result.is_error) {
          const message = result?.errors?.join('\n') || (result?.is_error && typeof result.result === 'string' && result.result.trim())
            || (stderr ? 'Claude Code failed. Check its login and model access.' : 'Claude Code did not complete the response.');
          const error = new Error(message);
          // A blocked reply is a limit; so is a rejected window, unless paid extra usage covers the overflow.
          const overage = limitInfo?.isUsingOverage === true || ['allowed', 'allowed_warning'].includes(limitInfo?.overageStatus);
          if (rateLimited || (limitInfo?.status === 'rejected' && !overage))
            error.limit = { until: Number.isFinite(limitInfo?.resetsAt) ? limitInfo.resetsAt * 1000 : null, reason: message, type: limitInfo?.rateLimitType || null,
              family: CLAUDE_MODEL_WINDOWS[limitInfo?.rateLimitType] || null };
          done(reject, error);
        }
        else done(resolve, result);
      };
      child.once('close', onClose);
      // The turn is over and Claude idle: keep the process for the chat's next turn instead of closing it.
      function park() {
        parked = true;
        child.stdout.removeListener('data', onStdout); child.stderr.removeListener('data', onStderr);
        child.removeListener('error', onError); child.removeListener('close', onClose);
        signal?.removeEventListener('abort', abort);
        for (const cancel of pending.values()) cancel.abort();
        kept = true;
        // The foreground result does not retire a task's notification stream. Consume only
        // its lifecycle while parked, never turn a late child message into the next answer.
        const onParkedData = chunk => {
          buffer += chunk;
          if (buffer.length > 16 * 1024 * 1024) { dropWarm(result.session_id); return; }
          let end;
          while ((end = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
            let event;
            try { event = JSON.parse(line); } catch { continue; }
            if (event.type === 'system' && ['task_started', 'task_updated', 'task_progress', 'task_notification',
              'task_list_statuses', 'post_turn_summary', 'away_summary', 'agents_killed', 'background_tasks_changed'].includes(event.subtype)) displayEvent(event);
          }
        };
        child.stdout.on('data', onParkedData);
        self.park(result.session_id, { child, signature, promptDirectory, sendNow, display, onParkedData, remainder: () => buffer });
        done(resolve, result);
      }
      const message = JSON.stringify({ type: 'user', uuid: promptId, parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'text', text: prompt }, ...images.map(url => imageData(url)).map(({ mime, data }) => ({ type: 'image', source: { type: 'base64', media_type: mime, data } }))] } }) + '\n';
      // Live input and approval answers share stdin until Claude finishes processing queued messages.
      if (ask || onInput) child.stdin.write(message); else child.stdin.end(message);
      // steer (Send now): Claude takes the message at once, ending the step it waits behind; written: Claude holds it now.
      if (onInput && !schema) onInput(({ id, text, images = [] }, { steer = false, written } = {}) => {
        if (settled || closed || signal?.aborted || !child.stdin.writable || child.stdin.writableEnded)
          return Promise.reject(new Error('Claude is no longer accepting messages.'));

        const hurry = () => control({ subtype: 'interrupt', send_now: true, message_uuid: id });
        if (deliveries.has(id)) {
          if (!steer)
            return Promise.reject(new Error('Claude already has this message.'));
          if (!sendNow)
            return Promise.reject(new Error('This Claude Code version cannot take a waiting message early. It answers after its current step.'));

          return hurry();
        }

        const content = [{ type: 'text', text }, ...images.map(imageData).map(({ mime, data }) =>
          ({ type: 'image', source: { type: 'base64', media_type: mime, data } }))];
        return new Promise((resolve, reject) => {
          // A delivery that fails or times out is dropped, so a turn that already finished still closes Claude's input.
          const drop = error => {
            deliveries.delete(id);
            reject(error);
            watchDeliveries();
            settleInput();
          };
          deliveries.set(id, { resolve, reject: drop });
          watchDeliveries();
          child.stdin.write(JSON.stringify({ type: 'user', uuid: id,
            message: { role: 'user', content }, parent_tool_use_id: null }) + '\n', error => {
            if (error)
              return deliveries.get(id)?.reject(new Error('Claude input disconnected before delivery was confirmed.'));

            written?.();
            // If the interrupt fails, the message still waits for the current step; Send now on it tries again.
            if (steer && sendNow && deliveries.has(id))
              hurry().catch(() => {});
          });
        });
      }, control);
    }).finally(() => {
      // A parked process still reads its instruction files (subagents); they go when it does.
      if (promptDirectory && !kept) fs.rmSync(promptDirectory, { recursive: true, force: true });
    });
  }
  park(sessionId, entry) {
    dropWarm(sessionId);
    entry.owner = this;
    entry.onClose = () => dropWarm(sessionId);
    entry.child.once('close', entry.onClose);
    entry.timer = setTimeout(() => dropWarm(sessionId), WARM_MS);
    entry.timer.unref?.();
    WARM.set(sessionId, entry);
    while (WARM.size > WARM_MAX) dropWarm(WARM.keys().next().value);
  }
  warmCount() { return [...WARM.values()].filter(entry => entry.owner === this).length; }
  close() {
    for (const [id, entry] of [...WARM]) if (entry.owner === this) dropWarm(id);
    for (const child of this.children) stopTree(child);
    if (this.usageCleanupHost && !this.children.has(this.usageCleanupHost)) stopTree(this.usageCleanupHost);
  }
}

// Slice a JS string without splitting UTF-16 surrogate pairs.
function safeHead(text, count) {
  let end = Math.max(0, Math.min(text.length, count));
  if (end > 0 && end < text.length) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xD800 && code <= 0xDBFF) end--;
  }
  return text.slice(0, end);
}
function safeTail(text, count) {
  let start = Math.max(0, text.length - Math.max(0, count));
  if (start > 0 && start < text.length) {
    const code = text.charCodeAt(start);
    if (code >= 0xDC00 && code <= 0xDFFF) start++;
  }
  return text.slice(start);
}

function fitMessageToBytes(message, budget) {
  const marker = '\n...[earlier text omitted to fit provider limit]...\n';
  const emptyBytes = Buffer.byteLength(JSON.stringify({ ...message, text: marker }), 'utf8');
  if (emptyBytes > budget) return null;
  // Binary search the maximum character budget (30% head + 70% tail) whose JSON stays within `budget` UTF-8 bytes.
  const source = String(message.text || '');
  let low = 0, high = source.length, best = { ...message, text: marker };
  while (low <= high) {
    const mid = (low + high) >> 1;
    const headLen = Math.floor(mid * 0.3);
    const tailLen = mid - headLen;
    const candidate = { ...message, text: safeHead(source, headLen) + marker + safeTail(source, tailLen) };
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= budget) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best;
}

// `images` (imageNumbers, with Jev image assist) names each earlier image, so the next model can ask Jev about it.
function handoff(items, maxLength = 1000000, images = null, { trim = false } = {}) {
  // Progress notes (commentary) are not history the next model needs; final answers carry the outcome.
  const imageText = (item, part) => {
    const number = images?.get(item.id)?.[(item.content || []).filter(c => c.type === 'image').indexOf(part)];
    return number ? `[Image ${number} attached]` : '[Earlier image attachment]';
  };
  // A message that ended without running (Stop, dropped by the Secondary model: queueState) was never a request.
  const covered = coveredResultIds(items);
  const messages = items.filter(i => (i.type === 'userMessage' && !i.queueState) || (i.type === 'agentMessage' && i.phase !== 'commentary') ||
    (i.type === 'agentResult' && !i.internal && !covered.has(i))).map(i => ({
    role: i.type === 'agentMessage' ? 'assistant' : 'user',
    text: i.type === 'userMessage' ? (i.contextText || '') + (i.content || []).map(c => c.type === 'text' ? c.text : imageText(i, c)).join('\n')
      : i.type === 'agentResult' ? agentResultText(i) : stripTaskStatus(i.text),
  }));
  if (!messages.length) return '';
  const text = JSON.stringify(messages);
  if (!trim) {
    if (text.length > maxLength) throw new Error('Conversation is too large to transfer. Start a new chat or compact it before switching backends.');
    return `Earlier conversation, supplied as history:\n${text}\n\nCurrent request:\n`;
  }
  const full = `Earlier conversation, supplied as history:\n${text}\n\nCurrent request:\n`;
  if (Buffer.byteLength(full, 'utf8') <= maxLength) return full;

  // Bounded tail mode: drop oldest messages first so newest context and the live request after this block always survive.
  const footer = '\n\nCurrent request:\n';
  const wrap = (kept, excerpted) => {
    const omitted = messages.length - kept.length;
    const detail = excerpted
      ? (omitted > 0 ? `${omitted} older omitted, newest excerpted to fit provider limit` : 'newest excerpted to fit provider limit')
      : `${omitted} older omitted to fit provider limit`;
    return `Earlier conversation, supplied as history (most recent ${kept.length} of ${messages.length} messages; ${detail}):\n${JSON.stringify(kept)}${footer}`;
  };
  const reserve = Buffer.byteLength(wrap([], true), 'utf8') + 32;
  const jsonBudget = maxLength - reserve;
  if (jsonBudget <= 32) {
    const notice = `Earlier conversation omitted (${messages.length} messages exceeded provider message limit).${footer}`;
    return Buffer.byteLength(notice, 'utf8') <= maxLength ? notice : '';
  }

  const kept = [];
  let usedBytes = 2; // JSON array brackets []
  let excerpted = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const entryBytes = Buffer.byteLength(JSON.stringify(messages[i]), 'utf8');
    const comma = kept.length ? 1 : 0;
    if (usedBytes + comma + entryBytes <= jsonBudget) {
      kept.unshift(messages[i]);
      usedBytes += comma + entryBytes;
    } else {
      if (!kept.length) {
        const fitted = fitMessageToBytes(messages[i], jsonBudget - 2);
        if (fitted) { kept.push(fitted); excerpted = true; }
      }
      break;
    }
  }
  if (!kept.length) {
    const notice = `Earlier conversation omitted (${messages.length} messages exceeded provider message limit).${footer}`;
    return Buffer.byteLength(notice, 'utf8') <= maxLength ? notice : '';
  }
  let out = wrap(kept, excerpted);
  while (kept.length > 1 && Buffer.byteLength(out, 'utf8') > maxLength) {
    kept.shift();
    out = wrap(kept, excerpted);
  }
  if (Buffer.byteLength(out, 'utf8') > maxLength) {
    const notice = `Earlier conversation omitted (${messages.length} messages exceeded provider message limit).${footer}`;
    return Buffer.byteLength(notice, 'utf8') <= maxLength ? notice : '';
  }
  return out;
}
module.exports = { ClaudeCLI, handoff, EFFORTS, claudeDisplayEvents };
