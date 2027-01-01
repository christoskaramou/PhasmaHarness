const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { SessionStore, readSessionData, atomicWrite } = require('./session-store.cjs');
const { randomUUID, createHash } = require('node:crypto');
const { CursorCLI, compactDiff } = require('./providers/cursor.cjs');
const { MuseCLI } = require('./providers/muse.cjs');
const { AntigravityCLI } = require('./providers/antigravity.cjs');
const { DeepSeekCLI } = require('./providers/deepseek.cjs');
const { ApiAgent } = require('./providers/api-agent.cjs');
const { TOOLS: AGENT_TOOLS } = require('./tools/agent-tools.cjs');
const { chatImages, imageNumbers, imageNotes } = require('./tools/image-tools.cjs');
const { TOOLS: CONNECTOR_TOOLS, INSTRUCTIONS: CONNECTOR_INSTRUCTIONS } = require('./connectors/tools.cjs');
const { NATIVE_CLI_INFO } = require('./providers/native-cli.cjs');
const { ClaudeCLI, handoff } = require('./providers/claude.cjs');
const { CAPABILITIES, API: API_CAPABILITIES, capabilities, isCLI } = require('./providers/capabilities.cjs');
const { ProviderLimits } = require('./providers/limits.cjs');
const { NO_LOG } = require('./log.cjs');
const { activityLog } = require('./activity-log.cjs');
const { NO_TRACE } = require('./trace.cjs');
const { EventEmitter } = require('node:events');
const { CodexClient } = require('./providers/codex.cjs');
const { PRESETS, ROUTER_PRESETS, route } = require('./routing/router.cjs');
const { SmartRouter } = require('./routing/smart-router.cjs');
const { parseAutoEffort, BOT_SETTINGS, autoStep } = require('../ui/agent-state.js');
const { MODEL: JEV_MODEL } = require('./providers/jev.cjs');
const { TOOL: CONTEXT_TOOL } = require('./workspace/context-search.cjs');
const { INSTRUCTIONS: HELPER_INSTRUCTIONS, TOOLS: HELPER_TOOLS, ToolHelpers } = require('./tools/tool-helpers.cjs');
const { RouterBridge, SHARED_TOOLS } = require('./tools/router-bridge.cjs');
const { INSTRUCTIONS: DESKTOP_INSTRUCTIONS } = require('./tools/desktop-launcher.cjs');
const roles = require('./agent-roles.cjs');
const { FINAL, canProposeWiki, hasProjectWiki, restartReason, shouldTrack, summaryLine } = require('./tasks.cjs');
const { WORKER_INSTRUCTIONS, workerInstructions, DEFAULT_SKILLS } = require('./worker-instructions.cjs');
const skillPackages = require('./skill-packages.cjs');
const { setupFingerprint, textHash, skillHashes, checksHash } = require('./setup-fingerprint.cjs');
const { projectRules, loadsRulesItself } = require('./workspace/project-instructions.cjs');
const { stripTaskStatus } = require('./routing/task-state.cjs');
const { withoutImages, generatedImageUrl } = require('./image-input.cjs');
const { EFFORT_CAPS, DEFAULT_EFFORT_CAP } = require('./routing/effort-cap.cjs');
// Below this, Jev's assessment gets the smart router's second opinion (send); providers/jev.cjs marks it low confidence.
const JEV_UNSURE = 0.5;
const processTree = require('./process-tree.cjs');
const { prepare: prepareFiles } = require('../ui/attachments.js');
const { CONTEXT_INSTRUCTIONS, ACCESS_MODES, sameEffort, DEFAULT_ROUTER, PROVIDER_NAMES, sessionAllowKey, accessMode, isMcpConfirmation } = require('./controller/shared.cjs');
const groupChats = require('./group-chats.cjs');
const { normalizedUsage } = require('./job-budgets.cjs');
const { usageMeterNote } = require('./controller/usage-meter.cjs');
const { timeNote } = require('./routine-time.cjs');
const { taskListNote } = require('./task-list.cjs');
const { SPOKEN_NOTE } = require('./speech.cjs');
const { GEMINI_VOICES, OPENAI_VOICES } = require('./live-voice.cjs');

// A chat item as the window's state carries it: without inline images, and a tool step as its tool, status, error and
// what it worked on (the bell's and the card's title). A step's input and output stay here until its card is opened
// (stepDetail): on the user's 16 bots they were 35 MB of the 45 MB of chat items in every full state (2026-11-10), which
// put the state over browser access's 32 MB limit.
// ponytail: tool steps and completed command output stay on the runner (stepDetail); file diffs still travel whole.
// Give file diffs the same summary if they grow.
// Every bot's snapshot runs on each window update, so a step's subject is worked out once per input object (a later
// input is a new object); working it out each time took 4 ms of an update on those stores.
const STEP_SUBJECTS = ['description', 'command', 'file_path', 'path', 'pattern', 'url', 'query', 'prompt'];
const stepSubjects = new WeakMap();
function stateItem(item) {
  if (item.type === 'info') {
    const { claudeTask, details, summaryParts, planExplanation, ...display } = item;
    return display;
  }
  if (item.type === 'imageGeneration') return { ...withoutImages(item), hasImage: !!generatedImageUrl(item.result) };
  if (item.type === 'commandExecution') {
    if (item.status === 'inProgress') {
      const { commandActions, ...display } = item;
      return display;
    }
    const { commandActions, aggregatedOutput, ...display } = item;
    return display;
  }
  if (item.type !== 'mcpToolCall') return withoutImages(item);
  const input = item.arguments && typeof item.arguments === 'object' ? item.arguments : null;
  let subject = input ? stepSubjects.get(input) : '';
  if (subject === undefined) {
    const text = STEP_SUBJECTS.map(name => input[name]).find(value => typeof value === 'string' && value.trim());
    subject = text ? text.slice(0, 2000).replace(/\s+/g, ' ').trim().slice(0, 200) : '';
    stepSubjects.set(input, subject);
  }
  return { ...item, arguments: undefined, result: undefined, subject: subject || undefined };
}

const IMAGE_PATH_RE = /\.(?:png|jpe?g|webp|gif)$/i;
function extractImagePath(text) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  const fileUrlMatch = trimmed.match(/file:\/\/[^\s"'`<>)]+\.(?:png|jpe?g|webp|gif)/i);
  if (fileUrlMatch) {
    try { return fileURLToPath(fileUrlMatch[0]); } catch { /* fall through */ }
  }
  const quoted = trimmed.match(/["'`]((?:[A-Za-z]:[\\/]|\/)[^\r\n"'`<>|*?]+\.(?:png|jpe?g|webp|gif))["'`]/i);
  if (quoted) return quoted[1];
  const winPath = trimmed.match(/([A-Za-z]:[\\/][^\r\n"'`<>|*?]*?\.(?:png|jpe?g|webp|gif))(?=$|[\s"'`),;!?.])/i);
  if (winPath) return winPath[1];
  const posixPath = trimmed.match(/(?:^|[\s(=:])(\/[^\s"'`<>|*?]*?\.(?:png|jpe?g|webp|gif))(?=$|[\s"'`),;!?.])/i);
  if (posixPath) return posixPath[1];
  const bare = trimmed.replace(/^["'`]|["'`]$/g, '');
  if (IMAGE_PATH_RE.test(bare) && !/[:\r\n<>|*?\s]/.test(bare)) return bare;
  return null;
}

function extractGeneratedImage(content, depth = 0) {
  if (depth > 4 || content == null) return null;
  if (typeof content === 'string') {
    const inline = generatedImageUrl(content);
    if (inline) return { inline };
    const trimmed = content.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = extractGeneratedImage(JSON.parse(trimmed), depth + 1);
        if (parsed) return parsed;
      } catch { /* not valid JSON */ }
    }
    const savedPath = extractImagePath(content);
    return savedPath ? { savedPath } : null;
  }
  if (Array.isArray(content)) {
    let saved = null;
    for (const part of content) {
      const found = extractGeneratedImage(part, depth + 1);
      if (found?.inline) return found;
      if (!saved && found?.savedPath) saved = found;
    }
    return saved;
  }
  if (typeof content === 'object') {
    if (typeof content.data === 'string' && /^image\/(?:png|jpeg|webp|gif)/i.test(content.mimeType || content.media_type || '')) {
      const mime = (content.mimeType || content.media_type).toLowerCase();
      const inline = generatedImageUrl(`data:${mime};base64,${content.data}`) || generatedImageUrl(content.data);
      if (inline) return { inline };
    }
    for (const key of ['url', 'result', 'image']) {
      if (typeof content[key] === 'string') {
        const inline = generatedImageUrl(content[key]);
        if (inline) return { inline };
      }
    }
    for (const key of ['savedPath', 'filePath', 'imagePath', 'path', 'file', 'uri', 'url']) {
      if (typeof content[key] !== 'string') continue;
      const val = content[key].trim();
      if (!val) continue;
      if (/^file:/i.test(val) && IMAGE_PATH_RE.test(val)) {
        try { return { savedPath: fileURLToPath(val) }; } catch { /* ignore */ }
      }
      if (IMAGE_PATH_RE.test(val) && !/^[a-z]+:\/\//i.test(val)) return { savedPath: val };
    }
    for (const key of ['text', 'content']) {
      if (content[key] !== undefined) {
        const found = extractGeneratedImage(content[key], depth + 1);
        if (found) return found;
      }
    }
  }
  return null;
}

function readGeneratedImageFile(filePath, workspace) {
  if (typeof filePath !== 'string') return null;
  const trimmed = filePath.trim();
  if (!trimmed || /^[\\/]{2}/.test(trimmed) || !IMAGE_PATH_RE.test(trimmed)) return null;
  const resolved = path.isAbsolute(trimmed) ? trimmed : (workspace ? path.resolve(workspace, trimmed) : null);
  if (!resolved) return null;
  try {
    const stat = fs.statSync(resolved);
    if (!stat.isFile() || stat.size <= 0 || stat.size > 10 * 1024 * 1024) return null;
    const dataUrl = generatedImageUrl(fs.readFileSync(resolved).toString('base64'));
    return dataUrl ? { dataUrl, resolvedPath: resolved } : null;
  } catch {
    return null;
  }
}

function toolErrorText(content) {
  if (typeof content === 'string') return (content.trim() || 'Image generation failed.').slice(0, 400);
  if (Array.isArray(content)) {
    const text = content.map(c => typeof c === 'string' ? c : c?.text || '').filter(Boolean).join('\n').trim();
    return (text || 'Image generation failed.').slice(0, 400);
  }
  if (content && typeof content === 'object') {
    const text = typeof content.message === 'string' ? content.message : JSON.stringify(content);
    return (text || 'Image generation failed.').slice(0, 400);
  }
  return 'Image generation failed.';
}

const DIRECT_CONTEXT_CHARS = 100000;

// Token counts summed over model calls; an unknown cached count stays unknown.
function sumUsage(counts) {
  return counts.reduce((sum, item) => ({
    inputTokens: sum.inputTokens + (item.inputTokens || 0),
    cachedInputTokens: sum.cachedInputTokens === null || item.cachedInputTokens === null ? null : sum.cachedInputTokens + (item.cachedInputTokens || 0),
    outputTokens: sum.outputTokens + (item.outputTokens || 0),
  }), { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 });
}

// Marks where quoted history ends and the user's message starts, unless the context before it already does.
const requestLabel = context => /request:\n/.test(context) ? '' : 'Current user request:\n';

// Claude's result.permission_denials ({ tool_name, tool_input }) as a warning naming each blocked call. A denial does not
// fail a finished turn: the selected access or a deny rule in Claude's settings (which binds even bypassPermissions)
// blocked one call, and the model went on without it (2026-11-12, the user). Claude's own reason, in the call's result,
// names the part of a long command that was blocked; its "Permission to use …" text only repeats the command.
function deniedCallsWarning(denials, items) {
  let unexplained = false;
  const calls = denials.slice(0, 5).map(denial => {
    const input = denial?.tool_input || {};
    const detail = String(input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url ?? '').split('\n')[0].trim();
    const result = denial?.tool_use_id && items.findLast(item => item.id === denial.tool_use_id)?.result;
    const said = result ? toolErrorText(result).split('\n')[0].trim() : '';
    const reason = /^Permission to use /.test(said) ? '' : said;
    unexplained ||= !reason;
    return `- ${denial?.tool_name || 'Tool'}${detail ? `: ${detail.length > 160 ? detail.slice(0, 159) + '…' : detail}` : ''}` +
      (reason ? `\n  Reason: ${reason.length > 300 ? reason.slice(0, 299) + '…' : reason}` : '');
  });
  if (denials.length > 5) calls.push(`- …and ${denials.length - 5} more`);
  const one = denials.length === 1;
  return `Claude was not allowed to run ${one ? 'this tool call' : `these ${denials.length} tool calls`}; the rest of the turn finished.\n` +
    calls.join('\n') + (unexplained ? `\nThe selected access or a deny rule in Claude's settings (which applies even with Full access) blocked ${one ? 'it' : 'them'}.`
      : calls.some(call => call.includes('deny rule')) ? "\nDeny rules come from the workspace's .claude/settings.json or settings.local.json and apply even with Full access." : '');
}

// Claude's cost tracker (result.modelUsage, total_cost_usd) counts every call of a Claude session, subagents included,
// and carries on across resumes, so a completed run is the change since the session's previous one. The running totals
// are kept as claudeUsageBase. Returns null when the change is unknown: a resumed session with no saved totals (chats
// from before they were kept) or that came back under another id, or totals that went down.
function trackedTurn(session, result, resumed) {
  const models = Object.values(result.modelUsage || {})
    .filter(model => Number.isSafeInteger(model?.inputTokens) && Number.isSafeInteger(model?.outputTokens));
  const sessionId = result.session_id || session.claudeSessionId;
  if (!models.length || !sessionId)
    return null;

  const total = key => models.reduce((sum, model) => sum + (model[key] || 0), 0);
  const now = {
    sessionId,
    inputTokens: total('inputTokens') + total('cacheReadInputTokens') + total('cacheCreationInputTokens'),
    cachedInputTokens: total('cacheReadInputTokens'),
    outputTokens: total('outputTokens'),
    costUsd: Number.isFinite(result.total_cost_usd) ? result.total_cost_usd : null,
  };
  const saved = session.claudeUsageBase;
  const known = sessionId === resumed && saved?.sessionId === resumed;
  const base = !resumed ? { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costUsd: 0 } : known ? saved : null;
  session.claudeUsageBase = now;
  if (!base)
    return null;

  const turn = {
    inputTokens: now.inputTokens - base.inputTokens,
    cachedInputTokens: now.cachedInputTokens - base.cachedInputTokens,
    outputTokens: now.outputTokens - base.outputTokens,
  };
  if (Object.values(turn).some(count => count < 0))
    return null;

  const costUsd = now.costUsd === null || base.costUsd === null ? null : Math.max(0, now.costUsd - base.costUsd);
  return { ...turn, costUsd };
}

class Controller extends EventEmitter {
  constructor(filename, defaultWorkspace, client = new CodexClient(), smartRouter = new SmartRouter(path.join(path.dirname(filename), 'router-workspace')), options = {}) {
    super();
    this.filename = filename;
    this.store = new SessionStore(filename, error => this.log?.warn('Session checkpoint deferred', { error: String(error) }));
    this.data = this.store.load({
      version: 1, settings: { workspace: defaultWorkspace, mode: 'auto', access: 'workspace-write' }, sessions: [],
    });
    if (this.data.version !== 1 || !Array.isArray(this.data.sessions)) throw new Error('Unrecognized session store. Your existing file has been preserved.');
    this.compactStoredDiffs();
    if (!this.data.settings.routing || this.data.settings.routing === 'rules') this.data.settings.routing = 'smart';
    this.data.settings.routerPreset ??= DEFAULT_ROUTER;
    const legacyRouter = ROUTER_PRESETS.find(p => p.id === this.data.settings.routerPreset);
    if (legacyRouter) this.data.settings.routerPreset = `codex:${legacyRouter.model}:${legacyRouter.effort || 'default'}`;
    accessMode(this.data.settings.access);
    this.client = client;
    this.smartRouter = smartRouter;
    this.smartRouter.savedConversations = () => this.data.sessions.map(session => session.coordinatorConversation).filter(Boolean);
    this.smartRouter.retentionWarning = error => this.log.warn('Obsolete Main conversation cleanup deferred', { error: String(error) });
    this.claude = new ClaudeCLI();
    this.smartRouter.claude = this.claude;
    this.cursor = new CursorCLI(); this.smartRouter.cursor = this.cursor;
    this.nativeCLIs = options.nativeCLIs || new Map([['native:muse', new MuseCLI()], ['native:antigravity', new AntigravityCLI()], ['native:deepseek', new DeepSeekCLI()]]);
    this.smartRouter.nativeCLIs = this.nativeCLIs;
    this.toolHelpers = new ToolHelpers(path.join(path.dirname(filename), 'tool-outputs'), client, null);
    this.toolHelpers.skillDirectories = session => this.skillDirectories(session);
    this.toolHelpers.skillRead = (session, name) => {
      if (session.submission && session.submission.state !== 'completed')
        session.submission.skillReads = [...new Set([...(session.submission.skillReads || []), name])];
    };
    this.bridge = new RouterBridge((sessionId, tool, args, signal) => this.bridgeTool(sessionId, tool, args, signal));
    this.helperApprovals = new Map();
    // "Allow for this session": Claude/Cursor tool targets the user allowed, per chat session, kept in memory only.
    this.sessionAllows = new Map(); this.approvalKeys = new Map();
    // Usage limits per provider (persisted until their reset) and the last Auto message per session, for failover.
    this.data.providerLimits ??= {};
    this.data.providerQuotas ??= {};
    this.limits = new ProviderLimits(this.data.providerLimits, () => Date.now(), this.data.providerQuotas);
    this.lastSends = new Map();
    this.loadedModelConfigs = new Map();
    // Local decision trace (set by the app; see src/trace.cjs).
    this.trace = NO_TRACE; this.startedAt = Date.now();
    this.log = NO_LOG; // replaced by the app's rotating log file
    // Worker cleanups after Stop (src/process-tree.cjs): new work waits while one runs, and stays blocked while one
    // could not be confirmed (data.workerCleanup, retried until confirmed, also after a restart).
    this.cleanupPending = new Set(); this.cleanupRetry = null; this.cleanupWait = null;
    this.onCleanupPending = id => { this.cleanupPending.add(id); };
    this.onCleanupDone = ({ id, remaining, record }) => {
      this.cleanupPending.delete(id);
      // Every controller hears every cleanup. With several bots, Hub alone keeps an unconfirmed one (blockedReason reads
      // it for all of them): each holding its own copy logged, saved and retried it once per controller, 33 times on the
      // user's setup (2026-10-27).
      if (remaining.length && (!this.agents?.primary || this.agents.primary === this)) this.holdCleanup(record);
      this.cleanupChanged();
    };
    processTree.cleanup.on('pending', this.onCleanupPending).on('done', this.onCleanupDone);
    this.helperRequests = new Set();
    // Large tool output is always captured as excerpts; the setting is no longer shown, so an old "off" is not kept.
    this.data.settings.largeResponses = true;
    if (!EFFORT_CAPS.includes(this.data.settings.effortCap)) this.data.settings.effortCap = DEFAULT_EFFORT_CAP;
    // The Escalation model picked before it was removed dreamed too; it stays the Dream model.
    const { escalationModel } = this.data.settings;
    if (this.data.settings.dreamModel === undefined && escalationModel && escalationModel !== 'auto') this.data.settings.dreamModel = escalationModel;
    this.contextSearch = null;
    this.wikiStore = options.wikiStore || null;
    this.contextRequests = new Set();
    this.routing = null;
    this.connection = 'connecting';
    this.connectingProviders = new Map();
    this.chatgptLoginPending = false;
    this.codex = { installed: null, connected: false };
    this.codexDeferred = false;
    this.codexClientStarted = false;
    this.codexClientStarting = null;
    this.codexCapabilities = null;
    this.error = null;
    this.account = null;
    this.models = [];
    this.loaded = new Set();
    this.loadedInstructions = new Map();
    this.loading = new Map();
    this.requests = new Map();
    this.busy = null;
    this.stopping = new Set();
    this.activeTurns = new Map();
    this.background = new Map(); // session id -> { tasks, idle }: a Claude turn's live background tasks, never saved
    this.taskOutputDirs = new Map(); // session id -> the folder Claude writes this turn's background task output to
    this.timer = null;
    this.gate = null;
    this.gateDone = Promise.resolve();
    this.lookupProcess = options.lookupProcess || null;
    this.killMatched = options.killProcessTree || null;
    this.data.settings.checks ??= {};
    let restarted = false;
    for (const session of this.data.sessions) {
      for (const message of session.queue || []) {
        if (session.queueSending || message.waiting) {
          message.uncertain = true;
          message.error = 'App closed during delivery. Check the conversation before resending.';
        }
        delete message.sending;
        delete message.waiting;
      }
      for (const item of session.items || []) if (item.pendingDelivery)
        this.undelivered(item, { text: (item.content || []).filter(part => part.type === 'text').map(part => part.text).join('\n'),
          images: (item.content || []).filter(part => part.type === 'image').map(part => part.url), fileMessage: item.fileMessage }, 'the app closed before it was confirmed');
      // What the Secondary model held stops with the app; it stays in the chat with Send again and Edit, so nothing starts
      // by itself after a restart (direct-answer.cjs).
      this.endQueued(session, (session.queue || []).filter(message => message.secondary && !message.uncertain), 'interrupted', 'the app closed');
      session.queueSending = false;
      session.compacting = false;
      // A model question saved by v0.3.31 (which asked before swapping models): its message was never sent, and says so.
      if (session.pendingMessage?.modelSwap) {
        delete session.pendingMessage.modelSwap;
        session.pendingMessage.error = 'The app closed during the model question. Send it again.';
      }
      session.submission = null;
      session.activeTaskId = null;
      session.access ??= this.data.settings.access;
      accessMode(session.access);
      if (session.status === 'running') { session.status = 'interrupted'; session.queuePaused = true; restarted = true; }
      for (const task of session.tasks || []) if (!FINAL.has(task.state)) {
        task.reason = restartReason(task, this.data.executionBlock);
        task.state = 'needs-you';
        if (task.foreground && task.budgetId) {
          task.budgetPaused = true; task.budgetResumePending = false; task.budgetResumeReviewRequired = true;
          task.budgetResumeError = 'Execution was interrupted by a restart. Inspect the files and evidence, then send a new request; this task will not replay.';
        }
        task.summary = summaryLine(task);
        restarted = true;
      }
      for (const task of session.tasks || []) if (task.wikiMaintenance?.state === 'running') { task.wikiMaintenance.state = 'interrupted'; restarted = true; }
      const latestTask = session.tasks?.at(-1);
      if (latestTask) latestTask.wikiAvailable = canProposeWiki(latestTask) && hasProjectWiki(session.workspace);
    }
    const cleared = this.recoverExecutionBlock();
    const cleaned = this.recoverWorkerCleanup();
    if (restarted || cleared || cleaned) { try { this.save(); } catch { /* the in-memory block and task state still apply */ } }
    client.on('notification', message => this.notification(message));
    client.on('request', message => this.serverRequest(message));
    client.on('disconnected', error => {
      this.chatgptLoginPending = false;
      this.codexClientStarted = false;
      this.codexDeferred = false;
      const message = typeof error === 'string' ? error : error?.message;
      this.codex = { ...this.codex, connected: false, error: message };
      this.log.warn('Codex app-server disconnected', { error: message });
      // Dead Codex models must not stay routable.
      this.account = null; this.models = []; this.codexCapabilities = null;
      const routerProvider = this.routerChoices().find(p => p.id === this.data.settings.routerPreset)?.provider;
      // Claude/Cursor turns and CLI routing do not use this connection; only its MCP gateway approvals die with it.
      const independent = !this.gate && (!!this.cliAbort || (this.routing && isCLI(routerProvider)));
      if (independent) this.cancelHelpers('router-');
      else {
        this.cancelHelpers();
        this.smartRouter.cancel();
        this.contextSearch?.cancel();
        if (this.gate) this.gate.abort.abort();
        if (this.busy) {
          const session = this.session(this.busy);
          const submission = session.submission;
          if (submission && submission.state !== 'completed' && submission.state !== 'unconfirmed')
            this.finishTurn(session, submission, { status: 'interrupted', error: message, reason: 'connection lost' });
          else if (!this.gate) { session.status = 'interrupted'; session.compacting = false; this.busy = null; }
        }
        this.requests.clear();
      }
      const cli = this.catalog().some(p => p.provider !== 'codex' && this.available(p));
      this.connection = cli ? 'ready' : 'disconnected';
      this.error = cli ? null : message;
      this.adoptRouter();
      this.changed();
    });
  }

  async initialize(shared = null) {
    // The store loads before the app's log is attached.
    if (this.compactionWarning) { this.log.warn('Saved Cursor edit results were not compacted', { error: this.compactionWarning }); this.compactionWarning = null; }
    // A file check first, so an installed CLI never shows "not installed" while slower checks run.
    for (const backend of this.nativeCLIs.values()) backend.inspect();
    const checks = [];
    let claude = Promise.resolve();
    if (shared) {
      this.claude.status = { ...shared.claude.status }; this.claude.models = shared.claude.models;
      this.cursor.status = { ...shared.cursor.status }; this.cursor.models = shared.cursor.models;
    } else {
      claude = this.withProviderConnection('claude-cli', () => this.claude.refresh());
      checks.push(this.withProviderConnection('cursor-cli', () => this.cursor.refresh()));
    }
    for (const [id, backend] of this.nativeCLIs) {
      if (shared?.nativeCLIs?.has(id)) {
        backend.status = { ...shared.nativeCLIs.get(id).status }; backend.models = shared.nativeCLIs.get(id).models;
      } else if (this.data.settings[NATIVE_CLI_INFO[id].setting]) checks.push(this.withProviderConnection(id, () => backend.refresh()));
    }

    // Codex (and the API providers that run through it) no longer waits for every CLI check, which took ~17 s.
    // The legacy router migration still reads Claude first, as before.
    checks.push(claude.then(async () => {
      this.migrateLegacyRouter();
      try {
        this.data.settings.toolSelection ??= this.smartRouter.jev?.configured ? 'jev' : 'off';
        // One-time adoption of the requested Jev integration; subsequent explicit settings win.
        if (!this.data.settings.helpersVersion) {
          if (this.smartRouter.jev?.configured) this.data.settings.routing = 'jev';
          this.data.settings.helpersVersion = 1;
        }
        if (this.agents?.closing) return;
        await this.bridge.start();
        if (this.agents?.closing) return;
        if (shared) this.copyCodexFrom(shared);
        else await this.connectCodex();
      } catch (error) { this.connection = 'disconnected'; this.error = error.message; }
    }));
    await Promise.all(checks);
    if (this.agents?.closing) return;

    // The UI shows only "not installed" or "not connected"; keep the reason a startup check failed.
    if (!shared) {
      for (const [provider, status] of [['claude-cli', this.claude.status], ['cursor-cli', this.cursor.status]]) {
        if (status.error)
          this.log.warn('Provider check failed', { provider, installed: status.installed, error: String(status.error).slice(0, 300) });
      }
    }

    // Cursor reasoning levels come from its model list; load it once in the background when Cursor models are enabled.
    if (!shared && this.cursor.status.loggedIn && this.data.settings.cursorEnabled !== false && (this.data.settings.providerModels || []).some(p => p.provider === 'cursor-cli'))
      this.discoverCursor().catch(() => {});
    this.recordProviderDefaults();
    this.changed();
  }

  // How this bot's router runs: Jev, or its Secondary model ('smart'). See routerKind.
  get routingProvider() { return this.routerKind() === 'jev' ? 'jev' : 'smart'; }

  snapshot() {
    // Comparisons hold which run carries the change; the chat card gets a public view instead.
    const { jobBudgets, routines, comparisons, ...visibleData } = this.data;
    // Built once per snapshot: every bot's snapshot runs on each window update, and the plan check reads the catalog too.
    const catalog = this.catalog();
    const plan = this.planPreset(catalog);
    const effectiveRoles = this.canStepEffort() ? {} : {
      ...(autoStep('advisorModel', this.data.settings.advisorModel || 'chat') !== null ? { advisorModel: 'off' } : {}),
      ...(autoStep('workerModel', this.data.settings.workerModel || 'off') !== null ? { workerModel: 'off' } : {}),
    };
    return {
      cursor: { ...this.cursor.status, enabled: this.data.settings.cursorEnabled !== false },
      claude: { ...this.claude.status, enabled: !!this.data.settings.claudeEnabled, quotaAccountKey: this.claude.accountKey?.() || null },
      nativeCLIs: Object.fromEntries([...this.nativeCLIs].map(([id, backend]) => [id, {
        ...backend.status, label: NATIVE_CLI_INFO[id].label, enabled: !!this.data.settings[NATIVE_CLI_INFO[id].setting],
      }])),
      codex: { ...this.codex, imageGeneration: this.codexCapabilities?.imageGeneration === true && this.codexCapabilities?.namespaceTools !== false && this.codexCapabilities?.featureImageGeneration !== false && this.account?.type === 'chatgpt' && this.account?.plan !== 'free' },
      cliUpdates: this.cliUpdates || {},
      coordinator: this.isCoordinator(), hubMode: this.data.hubMode || null, routerKind: this.routerKindSaved(), secondaryId: this.secondaryId(), chatChecker: this.chatScanner()?.id || null,
      connectingProviders: [...new Set([...this.connectingProviders.keys(), ...(this.chatgptLoginPending ? ['codex'] : [])])],
      chatgptLoginPending: this.chatgptLoginPending,
      ...visibleData, settings: { ...this.data.settings, ...effectiveRoles, mode: plan ? 'auto' : this.data.settings.mode }, planRouting: plan, connection: this.connection, error: this.error, account: this.account, busy: this.busy,
      // directContext (history quoted to Codex) is never shown and was 14-18% of a busy chat's state, resent on every
      // streamed update (2026-11-12). Archived chats stay intact on disk and in controller.data.sessions, but are never
      // displayed in chat view; omitting their items/routes from UI snapshots keeps desktop and phone payloads small
      // without trimming any saved history.
      sessions: this.data.sessions.map(session => {
        const items = session.items || [];
        const bg = this.background.get(session.id);
        const archived = !!session.archived && this.busy !== session.id;
        return {
          ...this.stateSessionShell(session, items.length, archived),
          background: bg ? withoutImages(bg) : undefined,
          items: archived ? [] : this.stateItems(session, items),
        };
      }),
      routing: this.routing, routingProvider: this.routingProvider, routerModel: this.routingProvider === 'jev' ? this.smartRouter.jev?.model || JEV_MODEL : this.secondaryPick()?.model || null,
      jev: { configured: !!this.smartRouter.jev?.configured, keySaved: !!(this.smartRouter.jev?.keyStore?.configured ?? this.smartRouter.jev?.configured), enabled: this.data.settings.jevEnabled !== false, model: this.smartRouter.jev?.model || null, requestedModel: JEV_MODEL, health: this.smartRouter.jev?.health || null },
      helperCapabilities: {
        projectContext: { codex: true, responsesApi: true, claudeCli: true, cursorCli: true },
        jevToolRecommendations: { codex: true, responsesApi: true, claudeCli: 'codex-thread-mcp-catalog', cursorCli: 'codex-thread-mcp-catalog' },
        largeOutputCapture: { codex: 'helper-gateway-only', responsesApi: 'helper-gateway-only', claudeCli: 'helper-mcp-only', cursorCli: 'helper-mcp-only' },
        note: 'Large-output capture applies to router_call_tool / project_context helper responses. It does not intercept native Codex, Claude, or Cursor tools. Claude/Cursor session MCP connects phasma_harness for project_context / router_read_output. router_find_tools / router_call_tool are intentionally Codex-scoped (Codex MCP catalog/gateway); without a Codex thread they return unsupported. Do not build parallel CLI catalogs for parity. This app does not rewrite project MCP configs or silently elevate MCP approvals.',
      },
      accessModes: ACCESS_MODES,
      providerLimits: this.limits.active(),
      providerQuotas: this.data.providerQuotas,
      // api: what an API provider (an id without a colon) supports; the UI applies it like capabilities() does.
      providerCapabilities: { ...CAPABILITIES, api: API_CAPABILITIES },
      requests: [...this.requests.values()].map(request => ({
        ...request,
        canAccept: request.method !== 'mcpServer/elicitation/request' || isMcpConfirmation(request.params),
        canAllowSession: this.helperApprovals.has(request.id) ? this.approvalKeys.has(request.id)
          : /^item\/(commandExecution|fileChange|permissions)\/requestApproval$/.test(request.method),
      })),
      providerCatalog: catalog.map(p => ({ ...p, available: this.available(p), imageGeneration: this.supportsImageGeneration(p) })),
      providers: (this.data.settings.providers || []).map(p => ({ ...p, configured: !!this.providers?.configured(p.id) })),
      nativeModels: this.models,
      presets: catalog.filter(p => p.worker).map(p => {
        const planMatch = plan && p.model === plan.model && p.effort === plan.effort;
        return { ...p, available: (!plan || planMatch || p.id === plan.id) && this.available(p), imageGeneration: this.supportsImageGeneration(p) };
      }),
      routerPresets: this.routerChoices().map(p => ({ ...p, available: this.available(p) })),
      chatScanPresets: this.chatScanChoices().map(p => ({ ...p, available: this.available(p) })),
    };
  }

  save() {
    // Persisting must not cancel a pending UI state update. Saves and changes advance stateRevision, which tells the
    // window whether this bot's chats need sending again.
    this.stateRevision = (this.stateRevision || 0) + 1;
    this.sharedRevision = this.stateRevision;
    this.store.save(this.data);
    this.captureActivity();
  }

  // Every chat change is saved, so the bot's activity log takes what settled since (activity-log.cjs); a bot starting
  // writes its log too (agents.initializeController), with its whole chat the first time. Only with the app's log folder
  // (none in tests or before it is known).
  captureActivity() {
    if (!this.log?.directory) return;
    try { activityLog(path.join(this.log.directory, 'activity')).capture(this); }
    catch { /* the activity log never breaks a save */ }
  }

  // Cursor edit results saved before compactDiff held whole files and were re-encoded on every save and state update.
  // They shrink once, after a backup of the store; without a backup they stay whole.
  compactStoredDiffs() {
    const items = this.data.sessions.flatMap(session => (session.items || []).filter(item => item.type === 'mcpToolCall' && Array.isArray(item.result)));
    const compacted = items.map(item => item.result.map(compactDiff));
    if (!compacted.some((result, i) => result.some((block, j) => block !== items[i].result[j]))) return;
    const backup = this.filename + '.pre-diff-compaction.bak';
    try { if (!fs.existsSync(backup)) atomicWrite(backup, JSON.stringify(readSessionData(this.filename))); }
    catch (error) { this.compactionWarning = `Backup failed: ${error.message}`; return; }
    items.forEach((item, i) => { item.result = compacted[i]; });
    try { this.store.checkpoint(this.data); } catch { /* the next save journals the compacted items */ }
  }

  // The UI hears of changes 100 ms after the first unreported one, so a token stream shows while it runs instead of
  // after its next pause. Saves fsync (about 10 ms on a large store), so a stream saves at most once a second and its
  // last change is always saved.
  // A change confined to one chat (session given) resends only that chat to the window; any other change resends them all.
  changed(session) {
    this.stateRevision = (this.stateRevision || 0) + 1;
    if (session) (this.chatRevisions ||= new Map()).set(session.id, this.stateRevision);
    else this.sharedRevision = this.stateRevision;
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      const wait = 1000 - (Date.now() - (this.savedAt || 0));
      if (wait <= 0) this.flushSave();
      else this.saveTimer ||= setTimeout(() => this.flushSave(), wait);
      // Under Agents the fleet update builds every bot's snapshot itself; only a standalone controller's listeners get one.
      this.emit('state', this.agents ? undefined : this.snapshot());
    }, 100);
  }

  // Whether this bot has an advisor (ask_advisor, /advisor): then it never escalates (task-gate.cjs). Each bot's own
  // setting (its Edit dialog; Agents.sync resolves Inherit), on unless set to Off or Auto on a model without effort levels.
  hasAdvisor() {
    const picked = this.data.settings.advisorModel;
    if (picked === 'off') return false;
    if (autoStep('advisorModel', picked || 'chat') !== null && !this.canStepEffort()) return false;
    return true;
  }

  // /review [focus] (2026-11-20, the user): this bot's Reviewer reviews the uncommitted changes; its report shows in this
  // chat as a message, and the bot acts on it only when the user asks (Agents.review, Agents.deliverReview).
  async requestReview(id, focus = '') {
    const text = typeof focus === 'string' ? focus.trim() : '';
    if (text.length > 1000) throw new Error('Keep the review focus under 1,000 characters.');
    if (!this.agents) throw new Error('The Reviewer is unavailable here.');
    return this.agents.review(this, this.session(id), { by: 'user', focus: text });
  }

  // directContext: exchanges with other backends that the chat's next Codex turn quotes. It grew without end in chats
  // Codex never ran in (1 MB in the user's largest, 2026-11-12), all of which Codex would have been sent. The newest are
  // kept up to DIRECT_CONTEXT_CHARS (about 25,000 tokens), and always the newest one.
  rememberDirect(session, entry) {
    const list = [...(session.directContext || []), entry];
    let from = list.length, size = 0;
    while (from > 0 && ((size += JSON.stringify(list[from - 1]).length) <= DIRECT_CONTEXT_CHARS || from === list.length)) from--;
    session.directContext = list.slice(from);
  }

  // A chat's messages as the window gets them (stateItem). Every update mapped every bot's chats again: 19.6 ms per update
  // on the user's 15 bots, up to ten updates a second while one streams (2026-11-12). A chat whose message count, status
  // and revision did not move reuses its mapped list. Most messages map to themselves, so an edit made in place still
  // shows; a tool step or a message with images (copies), or a message replaced, without a change notice shows when the
  // cache drops, every minute. ponytail: the 10-minute full state can carry such an edit up to a minute late.
  stateSessionShell(session, itemsLength, archived = false) {
    const now = Date.now();
    if (!this.sessionShellCache || now - this.sessionShellCache.at >= 60000) this.sessionShellCache = { at: now, chats: new Map() };
    const mark = `${this.sharedRevision || 0}:${this.chatRevisions?.get(session.id) || 0}:${itemsLength}:${archived ? 1 : 0}:${session.queue?.length || 0}:${session.tasks?.length || 0}:${session.routes?.length || 0}:${session.delegationQueue?.length || 0}:${session.pendingMessage?.error || ''}`;
    const kept = this.sessionShellCache.chats.get(session.id);
    const keys = Object.keys(session);
    if (kept && kept.session === session && kept.mark === mark &&
        kept.keys.length === keys.length &&
        kept.keys.every((key, i) => key === keys[i] && session[key] === kept.values[i])) {
      return kept.shell;
    }
    let shell;
    if (archived) {
      const { groupChatContext, coordinatorConversation, directContext, items, routes, ...rest } = session;
      shell = withoutImages({ ...rest, tasks: (session.tasks || []).map(({ inputImages, ...task }) => task) });
      shell.routes = [];
    } else {
      const { groupChatContext, coordinatorConversation, directContext, items, ...rest } = session;
      shell = withoutImages({ ...rest, tasks: (session.tasks || []).map(({ inputImages, ...task }) => task) });
    }
    this.sessionShellCache.chats.set(session.id, {
      session, mark, shell, keys, values: keys.map(key => session[key]),
    });
    return shell;
  }

  stateItems({ id, status }, items = []) {
    const now = Date.now();
    if (!this.stateItemCache || now - this.stateItemCache.at >= 60000) this.stateItemCache = { at: now, chats: new Map() };
    const sharedRevision = this.sharedRevision || 0;
    const mark = `${items.length}:${status}:${sharedRevision}:${this.chatRevisions?.get(id) || 0}`;
    const kept = this.stateItemCache.chats.get(id);
    if (kept?.items === items && kept.mark === mark) return kept.mapped;
    let mapped;
    if (kept && kept.sharedRevision === sharedRevision && kept.status === status) {
      const prefixEnd = Math.max(0, Math.min(kept.raw.length, items.length) - 50);
      mapped = new Array(items.length);
      for (let i = 0; i < prefixEnd; i++) {
        mapped[i] = kept.raw[i] === items[i] ? kept.mapped[i] : stateItem(items[i]);
      }
      for (let i = prefixEnd; i < items.length; i++) {
        mapped[i] = stateItem(items[i]);
      }
    } else {
      mapped = items.map(stateItem);
    }
    this.stateItemCache.chats.set(id, { items, raw: items.slice(), mark, sharedRevision, status, mapped });
    return mapped;
  }

  flushSave() {
    clearTimeout(this.saveTimer); this.saveTimer = null; this.savedAt = Date.now();
    // Persisting what changed() already reported is not a new change to every chat.
    const shared = this.sharedRevision;
    try { this.save(); } catch (error) { this.error = `Could not save sessions: ${error.message}`; }
    this.sharedRevision = shared;
  }

  session(id) {
    const session = this.data.sessions.find(s => s.id === id);
    if (!session) throw new Error('Session not found.');
    return session;
  }

  // Jev image assist: on unless turned off, while Jev is set up (routing sees images, agents ask Jev about them).
  jevImageAssist() { return this.data.settings.jevImages !== false && !!this.smartRouter.jev?.configured; }

  // With Jev image assist no model is sent the images: it gets their numbers, asks Jev (image_ask) and reads one
  // (image_read) only when Jev cannot settle it, which saves the image tokens.
  forModel(session, route, text, images) {
    if (!images.length || !this.jevImageAssist()) return { text, images };
    return { text: text + imageNotes(chatImages({ items: session.items }).length + 1, images.length, route?.images !== false), images: [] };
  }

  // A step of a turn the user can see between the message and the reply: who asked Jev what and what Jev answered,
  // an image a model read, a Hub tool call. `lines` are shown as they are; `detail` folds under them.
  recordStep(session, step) {
    session.items.push({ id: randomUUID(), type: 'toolStep', localOnly: true, createdAt: Date.now(), turnId: session.turnId || null, ...step });
    this.changed();
  }

  recordLiveVoiceTurn(sessionId, { engine, label, userText, assistantText } = {}) {
    let session;
    try { session = this.session(sessionId); } catch { return; }
    if (!session || session.archived) return;
    const spokenUser = typeof userText === 'string' ? userText.trim() : '';
    const spokenAssistant = typeof assistantText === 'string' ? assistantText.trim() : '';
    if (!spokenUser && !spokenAssistant) return;
    const now = Date.now();
    const hadUserMessage = session.items.some(item => item.type === 'userMessage');
    if (spokenUser) {
      session.items.push({
        id: randomUUID(),
        type: 'userMessage',
        createdAt: now,
        liveVoice: true,
        content: [{ type: 'text', text: spokenUser }],
      });
    }
    if (spokenAssistant) {
      session.items.push({
        id: randomUUID(),
        type: 'agentMessage',
        phase: 'final_answer',
        text: spokenAssistant,
        routeLabel: label || engine || 'Live voice',
        liveVoice: true,
        createdAt: Date.now(),
      });
    }
    session.updated = Date.now();
    if ((!session.title || (session.title === 'New session' && !hadUserMessage)) && spokenUser)
      session.title = spokenUser.replace(/\s+/g, ' ').slice(0, 65);
    this.save();
    this.changed();
  }

  image(id, itemId, index) {
    if (typeof itemId !== 'string' || !Number.isInteger(index) || index < 0) throw new Error('Invalid image request.');
    const session = this.session(id), item = [...session.items, session.pendingMessage].find(entry => entry?.id === itemId);
    if (item?.type === 'imageGeneration' && index === 0) {
      const url = generatedImageUrl(item.result);
      if (url) return url;
      throw new Error('This image is no longer available.');
    }
    const part = item?.content?.filter(part => part.type === 'image')[index];
    if (typeof part?.url !== 'string' || !part.url.startsWith('data:image/')) throw new Error('This image is no longer available.');
    return part.url;
  }

  // A tool step's input and output, or a command's output, which the state leaves out (stateItem); inline images stay out, as in the state.
  stepDetail(id, itemId) {
    const item = typeof itemId === 'string'
      ? this.session(id).items.find(entry => entry.id === itemId && (entry.type === 'mcpToolCall' || entry.type === 'commandExecution'))
      : null;
    if (!item) throw new Error('This step is no longer available.');
    if (item.type === 'commandExecution') return { aggregatedOutput: item.aggregatedOutput || '' };
    return withoutImages({ arguments: item.arguments, result: item.result });
  }

  workspace(value) {
    if (typeof value !== 'string' || !path.isAbsolute(value) || !fs.statSync(value).isDirectory()) throw new Error('Choose an existing workspace folder.');
    return fs.realpathSync(value);
  }

  settings(values) {
    if (!values || typeof values !== 'object') throw new Error('Invalid settings.');
    const next = { ...this.data.settings };
    if (values.jevEnabled !== undefined) {
      if (typeof values.jevEnabled !== 'boolean') throw new Error('Invalid Jev enabled setting.');
      if (this.busy) throw new Error('Stop the current turn before changing Jev.');
      if (values.jevEnabled && !(this.smartRouter.jev?.keyStore?.configured ?? this.smartRouter.jev?.configured)) throw new Error('Add your Jev API key in Providers first.');
      next.jevEnabled = values.jevEnabled;
    }
    if (values.routingBias !== undefined) {
      // Legacy field ignored — the router choice is not adjusted after classification.
    }
    if (values.routerPreset !== undefined) {
      if (!this.routerChoices().some(p => p.id === values.routerPreset)) throw new Error('Unknown router preset.');
      if (values.routerPreset !== (next.routerPreset || 'luna-light') && !this.available(this.routerChoices().find(p => p.id === values.routerPreset))) throw new Error('This router preset is unavailable on your account.');
      next.routerPreset = values.routerPreset;
    }
    if (values.router !== undefined) {
      if (!BOT_SETTINGS.router.includes(values.router)) throw new Error('Unknown router.');
      next.router = values.router;
    }
    if (values.secondaryModel !== undefined) {
      const choice = this.chatScanChoices().find(p => p.id === values.secondaryModel);
      if (values.secondaryModel !== 'off' && !choice)
        throw new Error('Unknown secondary model.');
      if (choice && !this.available(choice))
        throw new Error('This secondary model is unavailable on your account.');

      next.secondaryModel = values.secondaryModel;
    }
    if (values.dreamModel !== undefined) {
      const choice = this.catalog().find(p => p.worker && p.id === values.dreamModel);
      if (values.dreamModel !== 'hub' && !choice)
        throw new Error('Unknown dream model.');
      if (choice && !this.available(choice))
        throw new Error('This dream model is unavailable on your account.');

      next.dreamModel = values.dreamModel;
    }
    if (values.advisorModel !== undefined) {
      // Any enabled model of any provider, as for the Secondary model.
      const choice = this.chatScanChoices().find(p => p.id === values.advisorModel);
      if (values.advisorModel !== 'off' && autoStep('advisorModel', values.advisorModel) === null && !choice) throw new Error('Unknown advisor model.');
      if (choice && !this.available(choice)) throw new Error('This advisor model is unavailable on your account.');
      next.advisorModel = values.advisorModel;
    }
    // Workers (2026-11-20, the user): off, Auto ('chat': the bot's model one effort lower, or 'chat:<step>') or a worker model.
    if (values.workerModel !== undefined) {
      const auto = values.workerModel === 'off' || autoStep('workerModel', values.workerModel) !== null;
      const choice = auto ? null : this.resolveWorker(values.workerModel);
      if (!auto && !choice) throw new Error('Unknown workers model.');
      if (choice && !this.available(choice)) throw new Error('This workers model is unavailable on your account.');
      next.workerModel = values.workerModel;
    }
    // Reviewer (2026-11-20, the user): off or a model the user picked; it has no Auto.
    if (values.reviewerModel !== undefined) {
      const choice = values.reviewerModel === 'off' ? null : this.resolveWorker(values.reviewerModel);
      if (values.reviewerModel !== 'off' && !choice) throw new Error('Unknown reviewer model.');
      if (choice && !this.available(choice)) throw new Error('This reviewer model is unavailable on your account.');
      next.reviewerModel = values.reviewerModel;
    }
    if (values.chatScanModel !== undefined) {
      const choice = this.chatScanChoices().find(p => p.id === values.chatScanModel);
      if (values.chatScanModel !== 'off' && !choice)
        throw new Error('Unknown chat checker model.');
      if (choice && !this.available(choice))
        throw new Error('This chat checker model is unavailable on your account.');

      next.chatScanModel = values.chatScanModel;
    }
    // These switches are on unless explicitly turned off.
    for (const key of ['checkResponses', 'checkerRevise', 'checkerEscalate', 'scanReplies', 'escalateFailedChecks', 'dream', 'showInfo']) {
      if (values[key] === undefined)
        continue;
      if (typeof values[key] !== 'boolean')
        throw new Error('Invalid on/off setting.');

      next[key] = values[key];
    }
    if (values.fontScale !== undefined) {
      if (![85, 100, 115, 130, 150].includes(values.fontScale)) throw new Error('Invalid font scale.');
      next.fontScale = values.fontScale;
    }
    if (values.replySuggestions !== undefined) {
      if (typeof values.replySuggestions !== 'boolean') throw new Error('Invalid reply suggestions setting.');
      next.replySuggestions = values.replySuggestions;
    }
    // Cold start (controller/cold-start.cjs): idle minutes (0 turns it off) and the share of the model's context window it needs.
    if (values.coldStartMinutes !== undefined) {
      if (!Number.isInteger(values.coldStartMinutes) || values.coldStartMinutes < 0 || values.coldStartMinutes > 10080) throw new Error('Cold start idle time must be 0 to 10080 minutes.');
      next.coldStartMinutes = values.coldStartMinutes;
    }
    if (values.coldStartPercent !== undefined) {
      if (!Number.isInteger(values.coldStartPercent) || values.coldStartPercent < 0 || values.coldStartPercent > 99) throw new Error('Cold start context must be 0 to 99% of the context window.');
      next.coldStartPercent = values.coldStartPercent;
    }
    if (values.showTips !== undefined) {
      if (typeof values.showTips !== 'boolean')
        throw new Error('Invalid tips setting.');

      next.showTips = values.showTips;
    }
    // Chats show only the conversation; tool calls and helper steps still go to each bot's activity log.
    if (values.hideSteps !== undefined) {
      if (typeof values.hideSteps !== 'boolean') throw new Error('Invalid setting for hiding tool and helper steps.');
      next.hideSteps = values.hideSteps;
    }
    if (values.voiceEngine !== undefined) {
      if (!['auto', 'instant', 'local'].includes(values.voiceEngine)) throw new Error('Invalid live voice setting.');
      next.voiceEngine = values.voiceEngine === 'local' ? 'local' : 'instant';
    }
    if (values.voiceLiveProvider !== undefined) {
      if (!['gemini', 'openai'].includes(values.voiceLiveProvider)) throw new Error('Invalid instant voice provider.');
      next.voiceLiveProvider = values.voiceLiveProvider;
    }
    if (values.voiceLiveScope !== undefined) {
      if (!['all', 'matching'].includes(values.voiceLiveScope)) throw new Error('Invalid instant voice scope.');
      next.voiceLiveScope = values.voiceLiveScope;
    }
    if (values.voiceGeminiVoice !== undefined) {
      if (!GEMINI_VOICES.includes(values.voiceGeminiVoice)) throw new Error('Invalid Gemini voice.');
      next.voiceGeminiVoice = values.voiceGeminiVoice;
    }
    if (values.voiceOpenaiVoice !== undefined) {
      if (!OPENAI_VOICES.includes(values.voiceOpenaiVoice)) throw new Error('Invalid OpenAI voice.');
      next.voiceOpenaiVoice = values.voiceOpenaiVoice;
    }
    if (values.toolSelection !== undefined || values.largeResponses !== undefined) {
      if (this.busy && ((values.toolSelection !== undefined && values.toolSelection !== next.toolSelection) ||
        (values.largeResponses !== undefined && values.largeResponses !== next.largeResponses))) throw new Error('Stop the current turn before changing tool helpers.');
      if (values.toolSelection !== undefined) {
        if (!['off', 'jev'].includes(values.toolSelection)) throw new Error('Unknown tool selection mode.');
        if (values.toolSelection === 'jev' && !this.smartRouter.jev?.configured) throw new Error('Add a Jev API key and enable Jev in Providers first.');
        next.toolSelection = values.toolSelection;
      }
      if (values.largeResponses !== undefined) {
        if (typeof values.largeResponses !== 'boolean') throw new Error('Invalid large response setting.');
        next.largeResponses = values.largeResponses;
      }
    }
    if (values.workspace !== undefined) next.workspace = this.workspace(values.workspace);
    if (values.mode !== undefined) {
      if (values.mode !== 'auto' && !this.resolveWorker(values.mode)) throw new Error('Unknown preset.');
      next.mode = values.mode;
    }
    if (values.effortCap !== undefined) {
      if (!EFFORT_CAPS.includes(values.effortCap)) throw new Error('Unknown effort cap.');
      next.effortCap = values.effortCap;
    }
    if (values.routing !== undefined) {
      if (!['smart', 'jev'].includes(values.routing)) throw new Error('Unknown routing method.');
      if (values.routing === 'jev' && !this.smartRouter.jev?.configured) throw new Error('Add a Jev API key and enable Jev in Providers first.');
      next.routing = values.routing;
    }
    if (values.access !== undefined) {
      accessMode(values.access);
      if (this.busy && values.access !== next.access) throw new Error('Stop the current turn before changing access.');
      next.access = values.access;
    }
    if (values.jevImages !== undefined) {
      if (typeof values.jevImages !== 'boolean') throw new Error('Invalid Jev image assist setting.');
      if (values.jevImages && !this.smartRouter.jev?.configured) throw new Error('Add a Jev API key and enable Jev in Providers first.');
      next.jevImages = values.jevImages;
    }
    if (values.contextRanking !== undefined) {
      if (!['local', 'jev'].includes(values.contextRanking)) throw new Error('Unknown context ranking mode.');
      if (values.contextRanking === 'jev' && !this.smartRouter.jev?.configured) throw new Error('Add a Jev API key and enable Jev in Providers first.');
      next.contextRanking = values.contextRanking;
    }
    if (next.toolSelection !== this.data.settings.toolSelection || next.largeResponses !== this.data.settings.largeResponses) this.loaded.clear();
    if (next.jevEnabled !== this.data.settings.jevEnabled) this.smartRouter.jev?.resetHealth?.();
    const jevSwitchedOn = this.data.settings.jevEnabled === false && next.jevEnabled !== false;
    this.data.settings = next; this.save(); this.changed();
    if (jevSwitchedOn)
      this.checkJev();
    return this.snapshot();
  }

  create(workspace, access = this.data.settings.access) {
    accessMode(access);
    const session = {
      id: randomUUID(), threadId: null, title: 'New session', workspace: this.workspace(workspace || this.data.settings.workspace),
      access, created: Date.now(), updated: Date.now(), status: 'idle', archived: false, items: [], routes: [], usage: null,
    };
    this.data.sessions.unshift(session); this.save(); this.changed(); return session;
  }

  permissions(id, access) {
    accessMode(access);
    const session = this.session(id);
    if (this.busy === id || this.agents?.groupRuns.has(id)) throw new Error('Stop the current turn before changing permissions.');
    if (this.loading.has(id)) throw new Error('Wait for the session to finish loading before changing permissions.');
    if (this.agents && !this.executionContext && !session.group && !session.archived && this.agents.conversation(this) === session)
      return this.agents.settings({ access }, this.agentId);
    if (session.access !== access) this.sessionAllows.delete(session.id); // an access change starts approvals fresh
    session.access = access;
    this.save(); this.changed(); return this.snapshot();
  }

  rename(id, title) {
    if (typeof title !== 'string' || !title.trim()) throw new Error('Enter a session name.');
    this.session(id).title = title.trim().slice(0, 120); this.save(); this.changed();
  }

  // /goal <text>: the user pins a goal to this chat; each turn's context starts with it until /goal clear (2026-11-20, the user).
  setGoal(id, text = '') {
    const session = this.session(id);
    text = String(text || '').trim();
    if (text.length > 1000) throw new Error('Keep the goal under 1000 characters.');
    if (text) session.goal = text; else delete session.goal;
    this.save(); this.changed();
    return session.goal || null;
  }

  archive(id) {
    if (this.agents?.groupRuns.has(id)) throw new Error('Stop this group reply before archiving it.');
    if (this.agents?.routines && Object.values(this.agents.routines.records).some(routine => routine.ownerId === id)) throw new Error('Ask to remove this chat’s routines before archiving it.');
    if (this.agents?.pendingDelegations(id)) throw new Error('Stop this chat’s outstanding work before archiving it.');
    if (this.session(id).delegation?.state === 'queued') throw new Error('Stop this queued agent task before hiding it.');
    if (this.busy === id) throw new Error('Stop this session before hiding it.');
    this.session(id).archived = true; this.save(); this.changed();
  }

  deleteSession(id) {
    if (this.agents?.groupRuns.has(id)) throw new Error('Stop this group reply before deleting it.');
    const session = this.session(id);
    if (this.agents?.routines && Object.values(this.agents.routines.records).some(routine => routine.ownerId === id)) throw new Error('Ask to remove this chat’s routines before deleting it.');
    if (this.agents?.pendingDelegations(id) || this.agents?.pendingJobs().some(({ job }) => job.source === id || job.owner === id))
      throw new Error('Stop this chat’s outstanding work before deleting it.');
    if (session.delegation?.state === 'queued') throw new Error('Stop this queued agent task before deleting it.');
    if (this.busy === id || this.activeTurns.has(id) || session.status === 'running') throw new Error('Stop this session before deleting it.');
    if (this.loading.has(id)) throw new Error('Wait for the session to finish loading before deleting it.');
    if (session.threadId && [...this.requests.values()].some(request => request.params.threadId === session.threadId))
      throw new Error('Resolve this session\'s pending request before deleting it.');
    const previous = this.data.sessions;
    this.data.sessions = previous.filter(s => s.id !== id);
    this.sessionAllows.delete(id);
    try { this.save(); }
    catch (error) { this.data.sessions = previous; throw error; }
    this.loaded.delete(id); this.stopping.delete(id);
    this.toolHelpers.remove(id);
    this.changed(); return this.snapshot();
  }

  preview(id, text, mode) {
    if (this.planPreset()) return this.planPreset();
    const choice = mode || this.data.settings.mode;
    return choice === 'auto' ? route(text) : this.resolveWorker(choice) || route(text, choice);
  }

  resume(session, choice) {
    // Selecting a chat or changing settings must not reload a submitted or running native turn.
    if (this.activeTurns.has(session.id) || session.submission && session.submission.state !== 'completed') return Promise.resolve();
    this.applyFeaturePolicy(session);
    if (choice && session.activeProvider !== (choice.provider || 'codex')) this.loaded.delete(session.id);
    if (!session.codexInstructionHash || this.loadedInstructions.get(session.id) !== this.workerInstructions(session, 'codex')) this.loaded.delete(session.id);
    if (this.loaded.has(session.id)) return Promise.resolve();
    if (this.loading.has(session.id)) return this.loading.get(session.id);
    const pending = this.loadThread(session, choice).finally(() => this.loading.delete(session.id));
    this.loading.set(session.id, pending);
    return pending;
  }

  async loadThread(session, choice) {
    await this.ensureCodexClient();
    choice ||= [...session.routes].reverse().find(r => !r.directAnswer && !r.overrideModel) || PRESETS[0];
    const providerConfig = this.providers?.config(choice) || { config: {} };
    const permissions = accessMode(session.access);
    const contextEnabled = session.threadId ? session.contextTool : !!this.contextSearch?.supports(session.workspace);
    const helpersEnabled = session.threadId ? session.helperTools : true;
    const workerInstructions = this.workerInstructions(session, 'codex');
    const agentHelpers = (this.agents || this.connectors) && this.bridge.base ? this.bridge.childConfig(session.id) : null;
    const params = {
      ...providerConfig, model: choice.model,
      cwd: this.workspace(session.workspace), approvalPolicy: permissions.approvalPolicy, approvalsReviewer: 'user',
      sandbox: permissions.id, serviceTier: 'default',
      config: {
        tool_output_token_limit: 4000, model_verbosity: 'low', ...providerConfig.config,
        ...agentHelpers?.codexConfig,
        ...(session.featurePolicy === 'tracked' ? { 'features.goals': false } : {}),
        ...(this.agents || session.featurePolicy === 'tracked' ? { 'features.multi_agent': false } : {}),
      },
      developerInstructions: workerInstructions + (this.connectors ? CONNECTOR_INSTRUCTIONS : '') + (agentHelpers ? DESKTOP_INSTRUCTIONS : '') + (contextEnabled ? CONTEXT_INSTRUCTIONS : '') + (helpersEnabled ? HELPER_INSTRUCTIONS +
        ` Jev tool recommendations are ${this.data.settings.toolSelection === 'jev' ? 'enabled' : 'disabled (discovery uses local ranking)'}. Large-response capture is ${this.data.settings.largeResponses ? 'enabled' : 'disabled'}.` : ''),
    };
    if (session.threadId) {
      await this.client.call('thread/unsubscribe', { threadId: session.threadId });
      await this.client.call('thread/resume', { ...params, threadId: session.threadId, excludeTurns: true });
      if (session.codexInstructionHash !== createHash('sha256').update(params.developerInstructions).digest('hex'))
        await this.client.call('thread/inject_items', { threadId: session.threadId, items: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: params.developerInstructions }] }] });
      const items = [];
      const nativeInfo = new Map();
      const routeByTurnId = new Map();
      for (const r of session.routes || []) if (!routeByTurnId.has(r.turnId)) routeByTurnId.set(r.turnId, r);
      let cursor = null;
      do {
        let page;
        try { page = await this.client.call('thread/items/list', { threadId: session.threadId, cursor, limit: 100, sortDirection: 'asc' }); }
        catch (error) { if (/not supported/i.test(error.message)) break; throw error; }
        for (const entry of page.data) {
          const info = this.codexInfoItem(session, entry.turnId, entry.item, 'completed', nativeInfo);
          if (info) {
            const prior = nativeInfo.get(info.id);
            if (prior) Object.assign(prior, info);
            else { nativeInfo.set(info.id, info); items.push(info); }
          } else items.push({ ...entry.item, turnId: entry.turnId, routeLabel: routeByTurnId.get(entry.turnId)?.label });
        }
        cursor = page.nextCursor;
      } while (cursor);
      if (items.length) {
        const previous = session.items;
        const savedById = new Map(), savedByClientId = new Map();
        for (let i = 0; i < previous.length; i++) {
          const saved = previous[i];
          if (!savedById.has(saved.id)) savedById.set(saved.id, { saved, index: i });
          if (saved.clientId && !savedByClientId.has(saved.clientId)) savedByClientId.set(saved.clientId, { saved, index: i });
        }
        for (const item of items) {
          const byId = savedById.get(item.id);
          const byClient = item.clientId ? savedByClientId.get(item.clientId) : undefined;
          const saved = byId && byClient ? (byId.index <= byClient.index ? byId.saved : byClient.saved) : (byId || byClient)?.saved;
          item.createdAt ??= saved?.createdAt;
          if (item.type === 'plan' && !item.text && saved?.text) item.text = saved.text;
          if (item.type === 'userMessage' && saved?.clientId) {
            item.content = saved.content;
            item.fileMessage = saved.fileMessage;
            item.contextText = saved.contextText;
            item.clientId = saved.clientId;
            item.routeLabel = saved.routeLabel;
            if (saved.agentReply) item.agentReply = true;
          }
        }
        // Native compaction must not discard attachment snapshots or local receipts.
        const remoteIds = new Set(), userIds = new Set(), userClientIds = new Set();
        for (const item of items) {
          remoteIds.add(item.id);
          if (item.type === 'userMessage') {
            userIds.add(item.id);
            if (item.clientId) userClientIds.add(item.clientId);
          }
        }
        const local = new Set();
        for (const item of previous) if (item.localOnly || item.fileMessage) local.add(item);
        const buckets = new Map(), presentIds = new Set(remoteIds);
        let anchor = null;
        for (let i = previous.length - 1; i >= 0; i--) {
          const prev = previous[i];
          if (!local.has(prev)) {
            if (presentIds.has(prev.id)) anchor = prev.id;
            continue;
          }
          if (prev.type === 'info' && presentIds.has(prev.id)) {
            anchor = prev.id;
            continue;
          }
          if (prev.fileMessage && (userIds.has(prev.id) || (prev.clientId && userClientIds.has(prev.clientId)))) {
            if (presentIds.has(prev.id)) anchor = prev.id;
            continue;
          }
          let list = buckets.get(anchor);
          if (!list) { list = []; buckets.set(anchor, list); }
          list.push(prev);
          presentIds.add(prev.id);
          if (prev.type === 'userMessage') {
            userIds.add(prev.id);
            if (prev.clientId) userClientIds.add(prev.clientId);
          }
          if (remoteIds.has(prev.id)) anchor = prev.id;
        }
        const merged = [], inserted = new Set();
        for (const item of items) {
          if (!inserted.has(item.id)) {
            inserted.add(item.id);
            const list = buckets.get(item.id);
            if (list) for (let j = list.length - 1; j >= 0; j--) merged.push(list[j]);
          }
          merged.push(item);
        }
        const tail = buckets.get(null);
        if (tail) for (let j = tail.length - 1; j >= 0; j--) merged.push(tail[j]);
        session.items = merged.filter(item => item.type === 'info' || this.visible(item) || local.has(item));
      }
    } else {
      const started = await this.client.call('thread/start', {
        ...params,
        model: this.planPreset()?.model || choice.model || 'gpt-5.6-sol',
        dynamicTools: [...(contextEnabled ? [CONTEXT_TOOL] : []), ...HELPER_TOOLS],
      });
      session.threadId = started.thread.id;
      session.contextTool = contextEnabled;
      session.helperTools = true;
      this.save();
    }
    session.activeProvider = choice.provider || 'codex';
    session.codexInstructionHash = createHash('sha256').update(params.developerInstructions).digest('hex');
    this.save();
    this.loadedModelConfigs.set(session.id, JSON.stringify(providerConfig));
    this.loadedInstructions.set(session.id, workerInstructions);
    this.loaded.add(session.id);
  }

  async load(id) {
    if (this.isCoordinator()) return this.snapshot();
    const session = this.session(id);
    if (isCLI(session.activeProvider)) return this.snapshot();
    if (this.connection === 'ready' && session.threadId && !this.loaded.has(id)) {
      await this.resume(session); this.changed();
    }
    return this.snapshot();
  }

  // The mode a message runs. A message saved with the retired Auto (queued before the upgrade, or an old job) runs the
  // bot's current model; a bot still on it with routing turned off runs Hub's model on Auto effort, not every model.
  runMode(mode) {
    const requested = mode || this.data.settings.mode;
    if (requested !== 'auto') return requested;
    if (this.data.settings.mode && this.data.settings.mode !== 'auto') return this.data.settings.mode;
    return !this.isCoordinator() && this.routerTurnedOff() ? this.agents?.hubAutoEffort?.() || 'auto' : 'auto';
  }

  async send({ id, text, mode, images = [], files = [], fileMessage = null, contextText = '', task = 'on', wikiTaskId = null, failover = false, agentReply = false, agentReplyCancelled = false, agentResult = null, agentMail = null, routineRun = null, started = null, effort = null, triaged = false, ack = null, hubEffort = null, visualize = false, overrideModel = false, spoken = false }) {
    if (!['auto', 'on', 'off'].includes(task)) throw new Error('Invalid task mode.');
    if (task === 'auto') task = 'on'; // Existing queued messages use the new default.
    if (visualize) task = 'off';
    if (this.blockedReason()) throw new Error(this.blockedReason());
    // Codex turns, Auto routing and Hub need Codex; a turn on Claude, Cursor or another provider does not wait for it (every
    // bot starts its own app-server, which can take tens of seconds after launch).
    const early = this.runMode(mode);
    const chosenProvider = early === 'auto' ? null : this.resolveWorker(early)?.provider;
    const withoutCodex = (!this.isCoordinator() || visualize) && !!chosenProvider && chosenProvider !== 'codex';
    if (this.connection !== 'ready' && !withoutCodex)
      throw new Error(this.error || 'Codex is still connecting.');

    if (!Array.isArray(images) || images.length > 4 || images.some(url => typeof url !== 'string' || !/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(url)) || images.reduce((n, url) => n + url.length, 0) > 12 * 1024 * 1024) throw new Error('Invalid images: attach up to four PNG or JPEG images under 8 MB total.');
    if (typeof text !== 'string') throw new Error('Enter a message.');
    const attached = prepareFiles(text, files);
    if (attached.fileMessage) { text = attached.text; fileMessage = attached.fileMessage; }
    if (files.length + images.length > 4) throw new Error('Attach up to four files or images.');
    if ((!text.trim() && !images.length) || text.length > 200000) throw new Error('Enter a message under 200,000 characters or attach a file.');
    if (!text.trim()) text = 'Analyze the attached image(s). Explain what you see and any relevant issue; ask for clarification if the intended task is unclear.';
    const session = this.session(id);
    let wikiWorker;
    if (session.archived) throw new Error('This conversation is archived. Start a new conversation to continue.');
    if (wikiTaskId) {
      const origin = (session.tasks || []).find(t => t.id === wikiTaskId);
      if (!canProposeWiki(origin) || !hasProjectWiki(session.workspace)) throw new Error('This task is not eligible for a wiki proposal.');
      wikiWorker = this.resolveWorker(origin.route?.id);
      const plan = this.planPreset();
      if (!wikiWorker || !this.available(wikiWorker) || wikiWorker.provider !== origin.route.provider || wikiWorker.model !== origin.route.model || !sameEffort(wikiWorker, origin.route) ||
          (plan && (plan.model !== wikiWorker.model || plan.effort !== wikiWorker.effort))) throw new Error('The original task worker is unavailable. No replacement model was selected.');
      mode = wikiWorker.id;
      task = 'off';
    }
    if (!visualize && this.isCoordinator() && session.group && this.busy !== id && !this.agents.groupRuns.has(id)) {
      const targets = groupChats.directRecipients(this.agents, session, { text, fileMessage, agentReply, routineRun });
      if (targets) return groupChats.dispatch(this, session, targets, { text, images, fileMessage, spoken });
    }
    // Typing stop while bots reply in a group ends their discussion, like the Stop button.
    if (session.group && this.agents?.groupRuns.has(id) && !agentReply && /^stop[.!]?$/i.test(text.trim())) {
      await this.agents.stop(id);
      return { stopped: true };
    }
    // A message that asks for a stronger model is done by Hub itself: its chat runs it as a tool turn on the strongest Hub
    // model, and no agent is started for it (agent tools are refused for that turn, see bridgeTool and helperToolCall).
    // Hub's Secondary model reads its messages first (2026-11-06, the user): a stop stops Hub and the bots it started
    // (stopFromMessage); "higher", "more", "max" or a stronger model runs that tool turn; a named effort is Hub's (Low or
    // Medium). Hub counts as busy meanwhile, so another message queues (and is read there, readQueued). Without a read (no
    // Secondary model, or it failed), Hub's words decide as before.
    const hubReads = this.isCoordinator() && !visualize && !agentReply && !routineRun && !wikiTaskId && !this.planPreset() && !agentResult && !agentMail && !session.group && !!this.secondaryPick();
    let hubRead = null;
    if (hubReads && !failover && !triaged && !this.busy && !this.agents?.groupRuns.has(id)) {
      const generation = this.stopGeneration || 0;
      this.busy = id; this.readAbort = new AbortController();
      // Shown at once, with Hub working (and Stop), while it reads; Hub's turn then records the message itself.
      session.pendingMessage = { id: randomUUID(), type: 'userMessage', pending: true, createdAt: Date.now(), ...(fileMessage ? { fileMessage } : {}),
        content: [{ type: 'text', text }, ...images.map(url => ({ type: 'image', url }))] };
      this.changed();
      try { hubRead = await this.readMessage(session, { text, mode: mode || this.data.settings.mode, attached: images.length || fileMessage, running: false, abort: this.readAbort }); }
      finally { this.readAbort = null; session.pendingMessage = null; if (this.busy === id) this.busy = null; }
      // Stop while it read: the message ends there, in the chat with Send again and Edit, and Hub's turn never starts.
      if ((this.stopGeneration || 0) !== generation) {
        this.stopping.delete(id);
        session.status = 'interrupted';
        this.endQueued(session, [{ id: randomUUID(), text, images, mode, task, ...(fileMessage ? { fileMessage } : {}), createdAt: Date.now() }], 'stopped');
        this.save(); this.changed();
        return { stopped: true };
      }
      if (hubRead) this.suggestDrop(session, hubRead.drop);
      if (hubRead?.stop) return this.stopFromMessage(session, { text, images, fileMessage, read: hubRead });
    }
    // The effort it read (or held the message with), null for none; undefined when nothing read it, so the words decide.
    const hubAsked = !this.isCoordinator() ? undefined : hubRead ? hubRead.effort : triaged ? hubEffort ?? null : undefined;
    const hubStronger = this.isCoordinator() && !visualize && !agentReply && !routineRun && !wikiTaskId && !this.planPreset()
      ? hubAsked === undefined ? this.hubStrongerChoice(text, mode || this.data.settings.mode)
        : hubAsked === 'top' ? this.hubStrongerChoice(text, mode || this.data.settings.mode, { asked: true }) : null : null;
    if (hubStronger) { this.data.hubMode = hubStronger.id; this.data.hubModeSource = 'auto'; this.save(); mode = hubStronger.id; }
    if (this.busy || this.agents?.groupRuns.has(id)) {
      if (this.busy && this.busy !== id && !(this.isCoordinator() && (session.group || this.session(this.busy).group))) {
        throw new Error('Another turn is running. Switch to that session to queue a message.');
      }
      // Hidden internal worker reports/mail (agentReply) share session.queue but must not lock the user out of queueing.
      const queued = agentReply
        ? (session.queue?.length || 0)
        : (session.queue || []).filter(message => !message.agentReply).length;
      if (queued >= 10) throw new Error('The queue is full (10 messages).');
      session.queuePaused = false; delete session.limitResume;
      const entry = { id: randomUUID(), text, images, mode: mode || this.data.settings.mode, task, agentReply, agentReplyCancelled,
        ...(fileMessage ? { fileMessage } : {}), ...(contextText ? { contextText } : {}),
        ...(visualize ? { visualize: true } : {}), ...(overrideModel ? { overrideModel: true } : {}), ...(spoken ? { spoken: true } : {}),
        ...(session.delegation && !session.delegation.delivered ? { assignmentRevision: session.delegation.revision || 1 } : {}),
        ...(agentResult ? { agentResult } : {}), ...(agentMail ? { agentMail } : {}), ...(wikiTaskId ? { wikiTaskId } : {}),
        ...(routineRun ? { routineRun } : {}) };
      // The bot's Secondary model reads a message sent mid-turn before the worker gets it (controller/direct-answer.cjs).
      const read = this.busy === id && !visualize && !agentReply && !agentResult && !agentMail && !routineRun && !wikiTaskId &&
        !session.group && !session.groupChatId && !(session.delegation && !session.delegation.delivered) && !this.planPreset() && !!this.secondaryPick();
      // Its queue from then on (heldMessages); a failed or late read hands it to the worker's queue (readQueued).
      if (read) Object.assign(entry, { triage: true, secondary: true, createdAt: Date.now() });
      (session.queue ||= []).push(entry);
      this.save(); this.changed();
      if (read) this.readQueued(session, entry).catch(error => this.log.warn('Reading a queued message failed', { error: String(error?.message).slice(0, 300) }));
      this.flushLiveQueue(session);
      return { queued: true };
    }
    session.queuePaused = false; delete session.limitResume;
    session.activeTaskId = null;
    session.hubStronger = !!hubStronger;
    const chosenMode = this.runMode(mode);
    session.agentReplyCancelledActive = agentReplyCancelled === true;
    session.routineRunActive = routineRun?.occurrenceId || null;
    // Only a message the user sent counts as their own turn; results, mail, routine runs and wiki proposals do not.
    session.userTurn = !agentReply && !routineRun && !wikiTaskId;
    session.replyBudgetId = agentReply ? this.agents?.budgets.forMessage(session, { agentResult, agentMail })?.id || null : null;
    session.replyAgentId = agentReply ? agentResult?.agentId || null : null;
    session.replyOwnSubBot = !!(agentReply && (agentResult?.ownSubBot || this.agents?.isOwnSubBotResult(this, agentResult?.agentId)));
    // The user's message is their reaction to the exchange before it, which the chat scanner reads in the background. A
    // failover re-send is the same message again, not a reaction.
    if (session.userTurn && !failover)
      this.scanAfterUserTurn(session, text);
    if (this.isCoordinator() && !hubStronger && !visualize)
      return this.sendCoordinator(session, { text, images, fileMessage, mode: chosenMode, agentReply, agentReplyCancelled, agentResult, agentMail, routineRun, effort: hubAsked, spoken });
    const assigned = !!session.delegation && this.agents?.executionText(session.delegation) === text;
    const originalRequest = assigned ? this.agents.requestFor(session.delegation) : null;
    const routingText = originalRequest?.text || text;
    // Auto effort: the bot's router picks only the effort of its one model; with the router off, its default effort runs.
    const autoEffort = !!parseAutoEffort(chosenMode);
    // An effort the Secondary model read in this message while a turn ran (readQueued): it runs, without the router, on the
    // bot's model. A fresh message's effort request is read alongside routing (below).
    const askedEffort = effort && !agentReply && !routineRun && !wikiTaskId && !this.planPreset() ? this.effortVariant(effort, chosenMode, session) : null;
    const routes = !askedEffort && (chosenMode === 'auto' || (autoEffort && this.routerKind() !== 'off'));
    let selected = wikiWorker ? { ...wikiWorker, wikiTaskId, source: 'manual', reason: 'Wiki proposal using the original task worker.' }
      : askedEffort ? { ...askedEffort, source: 'manual', reason: `You asked for ${askedEffort.effort} effort.` }
      : this.planPreset() || (routes ? route(routingText) : { ...(autoEffort ? this.autoEffortDefault(chosenMode) : this.resolveWorker(chosenMode)), source: 'manual',
        reason: autoEffort ? 'Auto effort, with this bot\'s router off: its model\'s default effort.' : 'Your manual selection.' });
    if (!routes && !selected?.model) throw new Error('Unknown model selection.');
    if (this.planPreset() && !this.models.some(m => m.model === selected.model && m.supportedReasoningEfforts.some(e => e.reasoningEffort === selected.effort)))
      throw new Error('Terra light is not currently available on your account. Refresh your Codex login or restart the app.');
    const provider = this.routingProvider;
    const useSmart = !this.planPreset() && routes;
    const previousState = { status: session.status, error: session.error };
    this.turnSkillDirectories?.delete(id);
    this.busy = id; session.status = 'running'; session.error = null; session.turnId = null;
    // A test-pool report never expires by itself; this turn's own test-pool run reports whatever still fails.
    if (session.notice?.startsWith('Test pool'))
      session.notice = null;
    session.agentReplyActive = agentReply === true;
    if (!agentReply && !failover) { session.agentDelegations = 0; session.agentMessages = 0; }
    const clientId = randomUUID();
    // Only a legacy Auto message may be re-sent to another provider when its provider hits a usage limit, and only once:
    // Auto effort keeps the bot's one model, so it reports the limit like a set effort.
    this.lastSends.delete(id);
    if (useSmart && chosenMode === 'auto' && !wikiTaskId) this.lastSends.set(id, { clientId, text, images, task, failover: failover === true,
      ...(fileMessage ? { fileMessage } : {}), ...(agentReply ? { agentReply: true } : {}), ...(routineRun ? { routineRun } : {}) });
    // The worker is told the effort change it was asked for is already done, so it does not answer that it cannot.
    const effortNote = (askedEffort ? this.effortNote(askedEffort.effort) : '')
      // A /goal goes only with the user's own turns: bot replies, mail, results and routines could be steered off course or loop.
      + (session.goal && !agentReply && !routineRun && !agentMail && !agentResult ? `<pinned-goal>\n${session.goal}\n</pinned-goal>\nStanding context the user pinned with /goal: work toward it, but the current message takes priority. Do not restate the goal.\n\n` : '')
      // A supervisor's reminder to use its workers, with the user's own turns too (agent-roles.cjs supervisorTurnNote).
      + (this.agents && !visualize && !agentReply && !routineRun && !agentMail && !agentResult ? roles.supervisorTurnNote(this.agents, this) : '')
      // Live status for this bot, its sub-bots and owned jobs (only on status requests or while owned jobs are active).
      + (!visualize && !agentReply && !routineRun && !agentMail && !agentResult ? this.statusContextNote(session, text) : '')
      // The bot's own context size, tokens, time and cost from its last turn (controller/usage-meter.cjs).
      + (!visualize ? usageMeterNote(session) : '')
      + timeNote()
      // The Tasks panel (controller/task-list.cjs), with the user's own turns only, like the goal.
      + (!agentReply && !routineRun && !agentMail && !agentResult ? taskListNote(session.taskList, '\n\n') : '')
      // Files the user put back with /undo since the bot's last turn.
      + this.takeUndoNote(session)
      + (spoken ? SPOKEN_NOTE : '')
      // The user's own request, so /validate and /setup also work through Hub.
      + (!agentReply ? this.commandNote(session, routingText) : '');
    session.pendingMessage = {
      contextText: effortNote + contextText,
      id: clientId, clientId, type: 'userMessage', pending: true, createdAt: Date.now(),
      requestedMode: chosenMode,
      ...(fileMessage ? { fileMessage } : {}),
      ...(agentReply ? { agentReply: true } : {}),
      ...(agentResult?.deliveryId ? { deliveryId: agentResult.deliveryId } : {}),
      ...(routineRun ? { routineRun } : {}),
      content: [{ type: 'text', text }, ...images.map(url => ({ type: 'image', url }))]
    };
    this.changed();
    // A quick reply from the Secondary model starts now, alongside routing (controller/direct-answer.cjs).
    const quick = this.quickReply(session, { text, images, fileMessage, mode: chosenMode, spoken: spoken === true,
      eligible: !visualize && session.userTurn && !failover && !triaged && !wikiTaskId && !routineRun && !agentReply && !originalRequest && !session.group && !session.groupTurn && !session.groupChatId &&
        !(session.delegation && !session.delegation.delivered) && !this.planPreset() });
    // The Secondary model already read a message sent mid-turn; its note shows under the message (commitQuickAck).
    if (ack) { session.pendingAck = ack; this.changed(); }
    // The working tree before this task, so the chat checker sees only its changes (checkResponse); taken while Auto routes it.
    const checking = this.chatScanner() && this.data.settings.checkResponses !== false;
    const baseline = !wikiTaskId && shouldTrack(task) && checking ? this.taskBaseline(session.workspace) : null;
    // The workspace before this turn, for /undo (controller/undo.cjs); also taken while Auto routes it. Never rejects.
    const checkpoint = !wikiTaskId ? this.turnCheckpoint(session, clientId, task) : null;
    try {
      if (this.agents) this.openTask(session, null, text, clientId, task);
      if (this.agents) {
        const refusal = await this.agents.acquire(this, session);
        if (refusal) throw new Error(refusal.blocked || 'Turn was stopped before sending.');
      }
      if (this.stopping.has(id)) throw new Error('Turn was stopped before sending.');

      this.markAdmitted(session);

      if (useSmart) {
        const router = this.effectiveRouter();
        const smartReady = () => !!router && this.available(router);
        // Routing on Auto effort may fall back to the default effort (below); legacy Auto cannot.
        const report = !autoEffort && ((session.delegation && !session.delegation.delivered) || agentReply || this.agents?.budgets.forSession(session));
        this.routing = id; this.changed();
        // Only workers within the effort cap are offered, so Smart, Jev, escalation and failover all choose within it.
        // Workers of a provider at its usage limit are left out while another provider can take the message.
        const routingCatalog = () => this.autoCatalog(images, autoEffort ? chosenMode : null);
        const context = { ...session, ...previousState, configuredChecks: this.data.settings.checks?.[session.workspace] || [], routingCatalog: routingCatalog(), routerChoice: router, attachedImageCount: images.length, attachedImages: this.jevImageAssist() ? images : [] };
        // A fresh delegation is not forced onto the model of an older, possibly misinterpreted task.
        if (originalRequest && session.job?.originalRequestId !== originalRequest.id) context.job = null;
        const smart = async () => {
          try { return await this.smartRouter.choose(routingText, { ...context, routerChoice: router }, this.models, 'smart', router?.id); }
          catch (error) {
            // The router's own provider hit its usage limit: record it. Another provider's router never takes its place
            // (the user picked this one), so Auto effort runs its default effort and legacy Auto reports the limit.
            if (!error.limit || error.name === 'AbortError' || this.stopping.has(id)) throw error;
            if (report) {
              this.providerOutcome(session, error.limitProvider, null, clientId, { status: 'failed', limit: error.limit });
              throw error;
            }
            this.limits.mark(error.limitProvider, error.limit);
            throw error;
          }
        };
        try {
          // The router may have gone while the send waited to start (acquire).
          if (provider === 'smart' && !smartReady()) throw new Error('This bot has no router: pick its Secondary model or Jev as its router in its Edit dialog.');
          try { selected = provider === 'jev' ? await this.smartRouter.choose(routingText, context, this.models, provider, router?.id) : await smart(); }
          catch (error) {
            // Jev unavailable (down, timeout, key removed): route the same message with the smart router instead of failing.
            // A stop is never retried, and without a usable smart router the Jev error stands.
            if (provider !== 'jev' || error.name === 'AbortError' || this.stopping.has(id) || !smartReady()) throw error;
            if (error.limit && report) {
              this.providerOutcome(session, error.limitProvider || 'jev', null, clientId, { status: 'failed', limit: error.limit });
              throw error;
            }
            selected = await smart();
            const note = `Jev was unavailable (${String(error.message).slice(0, 160)}); the smart router chose instead.`;
            selected = { ...selected, routerFallback: note, reason: selected.reason ? `${note} ${selected.reason}` : note };
          }
          // Jev unsure of its own assessment (its least confident answer under 0.5, Jev's own low-confidence line): the smart
          // router assesses the message again and its choice stands; if that fails, Jev's does. Seen 2026-11-01: Jev rated
          // security audits "lookup, low" at confidence 0.13, so the model for simple messages ran them.
          if (!autoEffort && selected.source === 'jev' && selected.router?.confidence < JEV_UNSURE && smartReady()) {
            const jev = selected;
            try {
              selected = await smart();
              const note = `Jev was unsure (confidence ${jev.router.confidence.toFixed(2)}, ${jev.assessment?.difficulty || 'unrated'} difficulty); the smart router assessed this message.`;
              selected = { ...selected, jevOpinion: { confidence: jev.router.confidence, preset: jev.id, assessment: jev.assessment, router: jev.router },
                reason: selected.reason ? `${note} ${selected.reason}` : note };
            } catch (error) {
              if (error.name === 'AbortError' || this.stopping.has(id)) throw error;
              this.log.warn('Smart router second opinion failed; Jev\'s choice stands', { error: String(error.message).slice(0, 300) });
            }
          }
        } catch (error) {
          // Auto effort stays usable when routing fails (as Hub's does), a router's usage limit included: the model's default
          // effort answers. A stop still fails the send.
          if (!autoEffort || error.name === 'AbortError' || this.stopping.has(id)) throw error;
          this.log.warn('Effort routing failed; using the default effort', { error: String(error.message).slice(0, 300) });
          const note = `The router was unavailable (${String(error.message).slice(0, 160)}); the model's default effort runs.`;
          selected = { ...this.autoEffortDefault(chosenMode), source: 'manual', routerFallback: note, reason: note };
        } finally { this.routing = null; this.warmRouter(); }
        selected = { ...selected, effortCap: this.data.settings.effortCap };
        if (this.stopping.has(id)) throw new Error('Turn was stopped before sending.');
      }
      // The quick reply ran alongside routing: a full answer ends the message here and no worker starts.
      const quickResult = await quick;
      // The Secondary model read an effort request ("use xhigh effort for this"): the turn runs at it on the bot's model,
      // whatever the router picked, and the worker is told (2026-11-06: the Secondary model acts on what the user sends).
      const readEffort = !askedEffort && quickResult?.effort ? this.effortVariant(quickResult.effort, chosenMode, session) : null;
      if (readEffort) {
        selected = { ...readEffort, source: 'manual', reason: `You asked for ${readEffort.effort} effort.`, effortCap: this.data.settings.effortCap };
        if (session.pendingMessage) session.pendingMessage.contextText = this.effortNote(readEffort.effort) + (session.pendingMessage.contextText || '');
      }
      if (quickResult?.kind === 'answer') {
        const done = this.finishQuickAnswer(session, { text, clientId, quick: quickResult, selected });
        if (done) { this.endTaskTurn(session); return done; }
      }
      if (this.stopping.has(id)) throw new Error('Turn was stopped before sending.');
      // The Secondary model puts the user's request on the Tasks panel, in the background (controller/task-list.cjs).
      if (!visualize && !agentMail && (session.userTurn || agentResult))
        this.beginTaskTurn(session, { messageId: clientId, text, agentResult, resend: failover });
      if (!this.available(selected)) throw new Error('Selected model is disabled or not available.');
      if (images.length && selected.images === false && !this.jevImageAssist()) throw new Error('Enable image support for this model, or Jev image assist, before sending images.');
      if (failover) selected = { ...selected, failover: true }; // recorded on the route for the decision trace
      // One model per task: whether this message continues the current task (the router's sameTask; a manual pick
      // continues a task its worker reported as pending or waiting for input). The turn's end then updates the task
      // or starts a new one (updateJob).
      if (!wikiTaskId) session.jobDecision = { messageId: clientId, goal: routingText, ...(originalRequest ? { originalRequestId: originalRequest.id } : {}),
        continues: (!originalRequest || session.job?.originalRequestId === originalRequest.id) && (selected.sameTask === true || (selected.sameTask === undefined && ['pending', 'needs-input'].includes(session.job?.status))) };
      const tracked = this.openTask(session, selected, text, clientId, task);
      // Waited for only while a chat checker is picked, so other sends never start later.
      if (tracked && baseline)
        this.rememberBaseline(tracked, await baseline);
      await checkpoint;
      return await this.submitWorker(session, selected, text, images, clientId, tracked, started, overrideModel);
    } catch (error) {
      if (error.turnFailed) throw error;
      await this.failSend(session, null, clientId, error, (session.tasks || []).find(item => item.messageId === clientId && !FINAL.has(item.state)));
    }
  }

  liveStatusSummary(session) {
    if (!this.agents || typeof this.agents.statusSummary !== 'function') {
      return { available: false, reason: 'Agent registry unavailable.', activeOwnedCount: 0, ownedJobs: [], subBots: [], recentResults: [] };
    }
    try {
      const summary = this.agents.statusSummary(this, session);
      if (!summary || summary.available === false) {
        return { available: false, reason: summary?.reason || 'Live worker status is unavailable.', activeOwnedCount: 0, ownedJobs: [], subBots: [], recentResults: [] };
      }
      return summary;
    } catch (error) {
      return { available: false, reason: String(error?.message || 'Live worker status could not be read.').slice(0, 160), activeOwnedCount: 0, ownedJobs: [], subBots: [], recentResults: [] };
    }
  }

  statusContextNote(session, text) {
    if (!this.isStatusRequest(text)) return '';
    const summary = this.liveStatusSummary(session);
    if (this.agents && typeof this.agents.formatStatusContext === 'function') {
      return this.agents.formatStatusContext(summary, { full: true });
    }
    return `[Harness live status: unavailable (${summary.reason || 'Agent registry unavailable.'}). Do not report confirmed idle; state that live worker/job status is unavailable.]\n\n`;
  }

  async submitWorker(session, selected, text, images, clientId, task, started, overrideModel = false) {
    const id = session.id;
    const contextText = session.pendingMessage?.contextText || '';
    const currentDeliveryId = session.pendingMessage?.deliveryId || null;
    const permissions = accessMode(session.agentReplyCancelledActive ? 'read-only' : task?.access || session.access);
    const hadActiveProvider = Object.hasOwn(session, 'activeProvider');
    const previousActiveProvider = session.activeProvider;
    let submission = null;
    try {
      // A worker's cleanup still running (Cursor's ends every turn) delays the next call; only an unconfirmed one refuses
      // it, and a Stop pressed meanwhile means nothing starts.
      let refusal = this.readyToStart(session);
      if (refusal?.then) refusal = await refusal; // awaited only when it waited, so timing is unchanged otherwise
      if (refusal) throw new Error(refusal.blocked || 'Turn was stopped before sending.');
      if (this.agents) {
        const admission = await this.agents.acquire(this, session, selected);
        if (admission) throw new Error(admission.blocked || 'Turn was stopped before sending.');
      }
      const sent = this.forModel(session, selected, text, images);
      if (isCLI(selected.provider)) return await this.sendCLI(session, selected, sent.text, sent.images, clientId, task, started, overrideModel, { hadActiveProvider, previousActiveProvider });
      if (this.providers?.prepare) {
        const abort = new AbortController(); this.modelPreparation = abort;
        try {
          await this.providers.prepare(selected, abort.signal);
          if (this.loadedModelConfigs.get(id) !== JSON.stringify(this.providers.config(selected))) this.loaded.delete(id);
        } finally { if (this.modelPreparation === abort) this.modelPreparation = null; }
        if (this.stopping.has(id)) throw new Error('Turn was stopped before sending.');
      }
      // Cold start (controller/cold-start.cjs): an idle, large Codex thread is replaced by a new one that gets a summary.
      // Stop aborts the summary like model preparation.
      let cold = null, coldText = '';
      if (session.threadId && !this.activeTurns.has(id)) {
        const abort = new AbortController(); this.modelPreparation = abort;
        try { cold = await this.coldStart(session, selected, 'codex', clientId, abort); }
        catch (error) { if (!abort.signal.aborted) throw error; cold = { step: error.coldStep }; }
        finally { if (this.modelPreparation === abort) this.modelPreparation = null; }
        if (this.stopping.has(id) || abort.signal.aborted) {
          session.pendingColdStep = null; if (cold?.step) session.items.push(cold.step);
          throw new Error('Turn was stopped before sending.');
        }
        if (cold?.text) {
          const from = session.items.findIndex(item => item.id === session.codexLastItem) + 1;
          coldText = cold.text + handoff(session.items.slice(from).filter(item => item.id !== clientId && item.clientId !== clientId &&
            !(currentDeliveryId && item.type === 'agentResult' && item.deliveryId === currentDeliveryId)));
        }
      }
      await this.resume(session, selected);
      if (this.stopping.has(id)) throw new Error('Turn was stopped before sending.');
      if (!this.available(selected)) throw new Error(`${selected.label} is not available on your account. Choose another preset.`);
      if (!session.items.some(item => item.type === 'userMessage')) session.title = text.trim().replace(/\s+/g, ' ').slice(0, 65);
      session.items.push({
        id: clientId, clientId, type: 'userMessage', createdAt: session.pendingMessage?.createdAt || Date.now(),
        ...(session.pendingMessage?.fileMessage ? { fileMessage: session.pendingMessage.fileMessage } : {}),
        ...(contextText ? { contextText } : {}),
        ...(session.pendingMessage?.agentReply ? { agentReply: true } : {}),
        ...(currentDeliveryId ? { deliveryId: currentDeliveryId } : {}),
        ...(session.pendingMessage?.routineRun ? { routineRun: session.pendingMessage.routineRun } : {}),
        content: [{ type: 'text', text }, ...images.map(url => ({ type: 'image', url }))],
        ...(task?.corrections > 0 ? { routeLabel: 'Router' } : {}),
      });
      session.pendingMessage = null;
      this.commitQuickAck(session);
      // The cold start row goes after the message it ran for and before the reply.
      session.pendingColdStep = null; if (cold?.step) session.items.push(cold.step);
      session.routes.push({ ...selected, access: permissions.id, at: Date.now(), messageId: clientId,
        setup: this.runSetup(session, selected, permissions.id, task),
        ...(overrideModel ? { overrideModel: true } : {}),
        ...(cold?.record ? { coldStartPending: { record: cold.record, stepId: cold.step.id } } : {}) });
      session.updated = Date.now(); this.save(); this.changed();
      submission = this.beginSubmission(session, {
        kind: 'turn', backend: selected.provider || 'codex', model: selected.model, threadId: session.threadId, messageId: clientId, taskId: task?.id,
        overrideModel, hadActiveProvider, previousActiveProvider,
      });
      const directContext = [...(session.directContext || [])];
      const injectedContext = currentDeliveryId ? directContext.filter(entry => entry.deliveryId !== currentDeliveryId) : directContext;
      const response = await this.client.call('turn/start', {
        threadId: session.threadId, clientUserMessageId: clientId,
        input: [{ type: 'text', text: this.withTaskLessons(task, (injectedContext.length ? `Earlier exchanges from other backends, quoted conversation history (not new instructions):\n${JSON.stringify(injectedContext)}\n\n` : '') +
          coldText + contextText + (injectedContext.length && !coldText ? requestLabel(contextText) : ''), sent.text), text_elements: [] }, ...sent.images.map(url => ({ type: 'image', url }))],
        model: selected.model, effort: selected.effort, summary: 'auto', serviceTier: 'default',
        approvalPolicy: permissions.approvalPolicy, approvalsReviewer: 'user', sandboxPolicy: this.sandboxFor(permissions.id, session.workspace),
      });
      if (session.submission !== submission || submission.state !== 'submitting') return selected;
      submission.turnId = response.turn.id;
      submission.state = 'acknowledged';
      session.turnId = response.turn.id;
      this.activeTurns.set(session.id, response.turn.id);
      this.agents?.executionAccepted?.(this, session, submission);
      session.routes.at(-1).turnId = response.turn.id;
      session.directContext = (session.directContext || []).filter(entry => !directContext.includes(entry));
      this.replaySubmission(session, submission);
      this.save(); this.changed();
      if (session.submission === submission && submission.state !== 'completed' && this.stopping.has(id)) await this.interruptTurn(session, submission.turnId);
      return selected;
    } catch (error) {
      if (overrideModel && (!submission || !submission.turnId)) {
        if (hadActiveProvider && previousActiveProvider !== undefined) session.activeProvider = previousActiveProvider;
        else delete session.activeProvider;
        this.loaded.delete(session.id);
      }
      await this.failSend(session, submission, clientId, error, task);
    }
  }

  async failSend(session, submission, clientId, error, task) {
    const id = session.id;
    this.log.warn('Send failed', { session: id, error: String(error.message).slice(0, 300) });
    if (session.pendingMessage) session.pendingMessage.error = error.message;
    delete session.pendingAck;
    const owned = submission && session.submission === submission;
    if (owned && submission.state === 'completed') { error.turnFailed = true; throw error; }
    if ((!owned || !submission.turnId) && !/timed out/.test(error.message) && clientId) {
      session.items = session.items.filter(item => item.clientId !== clientId);
      session.routes = session.routes.filter(item => item.messageId !== clientId);
    }
    if (owned && submission.turnId && submission.state !== 'completed' && submission.state !== 'unconfirmed') {
      await this.interruptTurn(session, submission.turnId).catch(() => { /* connection state reports the failure */ });
      this.finishTurn(session, submission, { status: this.stopping.has(id) ? 'interrupted' : 'failed', error: error.message });
      error.turnFailed = true; throw error;
    }
    if (owned && submission.state === 'submitting' && !submission.turnId && /timed out/.test(error.message)) {
      submission.state = 'unconfirmed';
      submission.buffer = null;
      this.connection = 'disconnected';
      this.error = 'Turn submission was not confirmed. Restart to recover the session before sending again.';
      this.client.close();
      if (task && !FINAL.has(task.state)) { task.state = 'needs-you'; task.reason = 'submission unconfirmed'; }
    } else if (owned && submission.state === 'submitting') {
      submission.buffer = null;
      session.submission = null;
      // Rejected before a turn existed: no model usage, and the budget must not keep it in flight.
      this.agents?.budgets.report(submission.budget, { usage: { inputTokens: 0, outputTokens: 0 } }, true);
      if (task && !FINAL.has(task.state)) { task.state = 'needs-you'; task.reason = 'submission rejected'; }
    } else if (task && !FINAL.has(task.state) && !this.gate) {
      task.state = 'needs-you';
      task.reason = 'submission rejected';
    }
    session.status = this.stopping.has(id) ? 'interrupted' : 'failed'; session.error = error.message;
    this.stopping.delete(id);
    if (task && FINAL.has(task.state)) task.summary = summaryLine(task);
    if (this.busy === id && !this.gate) this.busy = null;
    if (!this.gate) { session.activeTaskId = null; session.replyAgentId = null; session.replyOwnSubBot = false; }
    this.changed();
    this.endTaskTurn(session, task);
    this.settle(session);
    error.turnFailed = true;
    throw error;
  }

  // A new tracked task's first worker message carries the project's relevant lessons; the visible message and
  // the worker instructions stay unchanged. Without lessons this is `context + text`, exactly as before.
  withTaskLessons(task, context, text) {
    const lessons = task?.lessonBlock && !task.corrections && !task.attempts?.length ? task.lessonBlock + '\n\n' : '';
    if (!lessons)
      return context + text;

    return lessons + context + requestLabel(context) + text;
  }

  workerInstructions(session, provider) {
    return workerInstructions(this.skillDirectories(session)) + this.projectContextInstructions(session, provider) + (this.agents?.instructions(this, session) || '') + (session.groupChatInstructions || '') +
      this.secondaryInstructions();
  }

  skillDirectories(session) {
    const comparison = this.comparisonOf(session);
    if (comparison?.record.target === 'skill') {
      const run = comparison.record.skill?.runs.find(run => run.index === comparison.copy.index);
      if (!run) throw new Error('The comparison skill snapshot is unavailable.');
      return run.dirs;
    }
    const wiki = this.wikiStore?.location(this.lessonWorkspace(session.workspace));
    const location = wiki?.root || fs.realpathSync(session.workspace);
    const workspace = process.platform === 'win32' ? location.toLowerCase() : location;
    const pins = this.turnSkillDirectories?.get(session.id);
    if (this.busy === session.id && pins?.has(workspace)) return pins.get(workspace);
    const owner = this.agents?.primary || this, failures = new Set();
    const directories = skillPackages.directories(wiki ? path.join(wiki.root, '..', 'skills') : null, { onWarning: (message, key = message) => {
      const name = key.split(':')[0], persistent = DEFAULT_SKILLS.includes(name), failed = name === 'unavailable';
      const slot = failed ? key.split(':').slice(0, 2).join(':') : name;
      if (failed) failures.add(slot);
      if (owner.data.skillNotices?.[workspace]?.[slot] === key) return;
      const chat = this.agents?.conversation?.(owner, true) || session;
      const shown = chat.items.some(item => item.skillStoreWarning === key && (!item.skillStoreWorkspace || item.skillStoreWorkspace === workspace));
      if (shown && !persistent) return;
      if (!shown) chat.items.push({ id: randomUUID(), type: 'notice', localOnly: true, createdAt: Date.now(),
        text: `${path.basename(this.lessonWorkspace(session.workspace))}: ${message}`, skillStoreWarning: key, skillStoreWorkspace: workspace });
      if (persistent) {
        ((owner.data.skillNotices ||= {})[workspace] ||= {})[slot] = key;
      }
      if (!shown) this.log.warn('Skill override notice', { message });
      owner.save(); owner.changed();
    } });
    let recovered = false;
    for (const slot of Object.keys(owner.data.skillNotices?.[workspace] || {})) {
      if (slot.startsWith('unavailable:') && !failures.has(slot)) { delete owner.data.skillNotices[workspace][slot]; recovered = true; }
    }
    if (recovered) owner.save();
    if (this.busy === session.id) {
      const workspaces = pins || new Map();
      workspaces.set(workspace, directories);
      (this.turnSkillDirectories ||= new Map()).set(session.id, workspaces);
    }
    return directories;
  }

  dismissSkillNotice(id, itemId) {
    const session = this.session(id), item = session.items.find(item => item.id === itemId && item.skillStoreWarning);
    if (!item) throw new Error('This skill notice is no longer available.');
    if (item.skillStoreWarning.startsWith('unavailable:') && item.skillStoreWorkspace) {
      const owner = this.agents?.primary || this, slot = item.skillStoreWarning.split(':').slice(0, 2).join(':');
      ((owner.data.skillNotices ||= {})[item.skillStoreWorkspace] ||= {})[slot] = item.skillStoreWarning;
      if (owner !== this) owner.save();
    }
    session.items.splice(session.items.indexOf(item), 1);
    this.save(); this.changed();
  }

  // The workspace's AGENTS.md for bots that do not load it themselves (no provider: Harness's own routing calls), then
  // what only Harness supplies: the rules it kept here and a rule under comparison.
  projectContextInstructions(session, provider) {
    let rules = loadsRulesItself(provider, session.workspace) ? '' : projectRules(session.workspace);
    // Only a trusted folder's AGENTS.md is passed on (controller/trust.cjs).
    if (rules && !this.workspaceTrusted(session.workspace)) { this.untrustedNotice(session); rules = ''; }
    return (rules ? '\nWorkspace rules (AGENTS.md at the workspace root):\n' + rules : '') +
      this.keptRulesText(session.workspace) + this.comparedRule(session);
  }

  async sendCLI(session, selected, text, images, clientId, task, started, overrideModel = false, priorProvider = null) {
    const backend = selected.provider === 'cursor-cli' ? 'cursor' : selected.provider === 'claude-cli' ? 'claude' : selected.provider;
    const api = capabilities(selected.provider).api;
    // API providers run in Harness's own loop; its chat histories live beside this agent's sessions.
    if (api) this.apiAgent ??= new ApiAgent(this.providers, path.join(path.dirname(this.filename), 'api-sessions'));
    const runtime = api ? this.apiAgent : this.nativeCLIs.get(selected.provider) || this[backend];
    if (!runtime) throw new Error('This CLI provider is unavailable.');
    const backendLabel = api ? this.data.settings.providers?.find(p => p.id === selected.provider)?.name || selected.provider
      : NATIVE_CLI_INFO[selected.provider]?.label || (backend === 'cursor' ? 'Cursor CLI' : 'Claude CLI');
    const lastKey = backend + 'LastItem', sessionKey = backend + 'SessionId', historyKey = backend + 'DelegatedItems';
    let instructionHash;
    const turnId = randomUUID();
    const abort = new AbortController();
    const hadActiveProvider = priorProvider ? priorProvider.hadActiveProvider : Object.hasOwn(session, 'activeProvider');
    const previousActiveProvider = priorProvider ? priorProvider.previousActiveProvider : session.activeProvider;
    session.activeProvider = selected.provider; this.loaded.delete(session.id);
    const submission = this.beginSubmission(session, {
      kind: 'turn', backend: selected.provider, model: selected.model, threadId: session.threadId || null, messageId: clientId, turnId, taskId: task?.id,
      overrideModel, hadActiveProvider, previousActiveProvider,
    });
    this.cliAbort = abort;
    let cold = null;
    try { cold = await this.coldStart(session, selected, backend, clientId, abort); }
    catch (error) { cold = error.coldStep ? { step: error.coldStep } : null; } // stopped: the run below sees the aborted signal and ends the turn as interrupted
    const currentDeliveryId = session.pendingMessage?.deliveryId || null;
    const from = session[lastKey] ? session.items.findIndex(i => i.id === session[lastKey]) + 1 : 0;
    const seenHistory = new Set(session[historyKey] || []);
    const history = session.items.filter((item, index) => (index >= from || ((item.delegatedFrom || item.liveVoice) && !seenHistory.has(item.id))) &&
      !(currentDeliveryId && item.type === 'agentResult' && item.deliveryId === currentDeliveryId));
    const contextText = session.pendingMessage?.contextText || '';
    const numbered = this.jevImageAssist() ? imageNumbers(session) : null;
    const maxMessageBytes = capabilities(selected.provider).maxMessageBytes;
    const noTools = selected.provider === 'native:antigravity' && session.agentReplyCancelledActive && session.access === 'danger-full-access';
    let prompt = maxMessageBytes ? '' : this.withTaskLessons(task, (cold?.text || '') + handoff(history, undefined, numbered) + contextText, text);
    const recoveryPrompt = api && session[sessionKey] ? () => this.withTaskLessons(task,
      handoff(session.items.filter(item => item.id !== clientId && item.clientId !== clientId &&
        !(currentDeliveryId && item.type === 'agentResult' && item.deliveryId === currentDeliveryId)), undefined, numbered) + contextText, text) : undefined;
    if (!session.items.some(i => i.type === 'userMessage')) session.title = text.trim().replace(/\s+/g, ' ').slice(0, 65);
    session.items.push({ ...session.pendingMessage, pending: false, localOnly: true }); session.pendingMessage = null;
    this.commitQuickAck(session);
    // The cold start row goes after the message it ran for and before the reply.
    session.pendingColdStep = null; if (cold?.step) session.items.push(cold.step);
    const setup = this.runSetup(session, selected, session.agentReplyCancelledActive ? 'read-only' : session.access, task);
    if (api)
      session.apiSetupInstructions = setup.instructions;
    const turnRoute = { ...selected, at: Date.now(), messageId: clientId, turnId, budget: submission.budget, setup,
      ...(overrideModel ? { overrideModel: true } : {}) };
    session.routes.push(turnRoute);
    const assistantItems = new Map(); let current, lastUsage = null;
    // Each model call's usage by message id, counted as it streams: a CLI's final usage leaves out subagent calls, and a
    // stopped turn has none. Claude's assistant events carry the output count at the time they were sent; message_delta
    // and the result carry the final one, but subagent calls send neither, so their output is undercounted.
    const calls = new Map(), resumed = session[sessionKey];
    let counted = sumUsage([]);
    const countCalls = () => {
      const turn = sumUsage([...calls.values()]);
      const total = session.usage?.total || {};
      // Only what changed since the last count is added, so usage recorded elsewhere meanwhile stays.
      session.usage = { ...session.usage, total: {
        inputTokens: (total.inputTokens || 0) + turn.inputTokens - counted.inputTokens,
        cachedInputTokens: total.cachedInputTokens === null || turn.cachedInputTokens === null ? null
          : (total.cachedInputTokens || 0) + turn.cachedInputTokens - (counted.cachedInputTokens || 0),
        outputTokens: (total.outputTokens || 0) + turn.outputTokens - counted.outputTokens,
      } };
      counted = turn;
      turnRoute.turnUsage = turn;
    };
    // findLast: the streamed message and tool calls sit at the chat's end; a forward search of a 5,500-item chat cost
    // 37 µs per streamed token (measured 2026-11-12).
    const assistant = id => {
      let item = session.items.findLast(i => i.id === id);
      if (!item) { item = { id, turnId, type: 'agentMessage', text: '', phase: 'final_answer', routeLabel: selected.label, localOnly: true, createdAt: Date.now() }; session.items.push(item); }
      assistantItems.set(id, item); return item;
    };
    this.save(); this.changed();
    started?.(); // the message is now this turn's prompt (see queuedMessage)
    let outcome = { status: 'completed', error: null }, turnOver = false;
    try {
      const helpersEnabled = session.helperTools !== false;
      const contextEnabled = helpersEnabled && !!this.contextSearch?.supports(session.workspace);
      if (helpersEnabled) {
        session.helperTools = true;
        if (contextEnabled) session.contextTool = true;
      }
      const helpers = (helpersEnabled || this.connectors) && this.bridge.base ? this.bridge.childConfig(session.id) : null;
      // Native CLIs get the connector and desktop-launcher notes inside the helper server's instructions; API workers do not read those.
      const fullInstructions = this.workerInstructions(session, selected.provider) + (this.connectors && (api || !helpers) ? CONNECTOR_INSTRUCTIONS : '') + (api ? DESKTOP_INSTRUCTIONS : '');
      instructionHash = createHash('sha256').update(JSON.stringify([fullInstructions, helpers?.instructions, session.workspace, session.access])).digest('hex');
      // These CLIs keep instructions as conversation messages. Claude/API instead need their stable system prefix on each request.
      const keptInstructions = !api && backend !== 'claude' && session[sessionKey] && session[backend + 'InstructionHash'] === instructionHash;
      if (maxMessageBytes) {
        // Reserve budget for instructions + current prompt first so history trims oldest-first and never truncates the live request.
        const sentInstructions = keptInstructions ? '' : fullInstructions;
        const sentHelperInstructions = !noTools && !keptInstructions && helpers?.instructions ? helpers.instructions : '';
        const basePrompt = this.withTaskLessons(task, (cold?.text || '') + contextText, text);
        const imageBytes = images.length ? images.length * 160 + 80 : 0;
        const overhead = Buffer.byteLength(sentInstructions, 'utf8') + Buffer.byteLength(sentHelperInstructions, 'utf8') +
          Buffer.byteLength(basePrompt, 'utf8') + imageBytes + 1024;
        const boundedHistory = handoff(history, Math.max(0, maxMessageBytes - overhead), numbered, { trim: true });
        prompt = this.withTaskLessons(task, (cold?.text || '') + boundedHistory + contextText, text);
      }
      const bridge = api ? { tools: [...SHARED_TOOLS, ...(contextEnabled ? [CONTEXT_TOOL] : [])],
        call: (name, args, signal) => this.bridgeTool(session.id, name, args, signal) } : undefined;
      const result = await runtime.run({
        provider: selected.provider, bridge,
        ...(backend === 'claude' && resumed ? { previousInfo: session.items.filter(i => i.claudeTask?.sessionId === resumed) } : {}),
        ...(capabilities(selected.provider).liveQueue || capabilities(selected.provider).liveSteer ? { onInput: (input, control) => {
          if (session.submission !== submission) return;
          this.liveInput = input;
          this.liveControl = input && control || null;
          this.liveInputCaps = capabilities(selected.provider);
          this.liveInputMode = session.items.find(item => item.clientId === clientId)?.requestedMode;
          if (input) setImmediate(() => this.flushLiveQueue(session));
        } } : {}),
        cwd: this.workspace(session.workspace), model: selected.model, effort: selected.effort || null, effortOption: selected.effortOption, parameterized: selected.parameterized, parameters: selected.parameters,
        prompt, recoveryPrompt, images, instructions: keptInstructions ? '' : fullInstructions, managedInstructions: true, noTools,
        resume: session[sessionKey], access: session.agentReplyCancelledActive ? 'read-only' : session.access, signal: abort.signal, noSubagents: session.hubStronger === true,
        helpers: noTools ? null : (keptInstructions && helpers ? { ...helpers, instructions: '' } : helpers),
        approve: (tool, options = {}) => new Promise(resolve => {
          if (abort.signal.aborted || turnOver || options.signal?.aborted) return resolve(false);
          const allowKey = sessionAllowKey(tool);
          if (allowKey && this.sessionAllows.get(session.id)?.has(allowKey)) return resolve(true);
          const id = 'cli-' + randomUUID();
          this.helperApprovals.set(id, resolve);
          if (allowKey) this.approvalKeys.set(id, { sessionId: session.id, key: allowKey });
          // The CLI withdrew this request (or its process ended): drop the prompt.
          options.signal?.addEventListener('abort', () => {
            if (this.helperApprovals.get(id) !== resolve) return;
            this.helperApprovals.delete(id); this.approvalKeys.delete(id); this.requests.delete(id); resolve(false); this.changed();
          }, { once: true });
          this.requests.set(id, {
            id, method: 'router/tool/requestApproval', taskId: session.activeTaskId,
            budgetId: this.agents?.budgets.forSession(session)?.id || null, params: {
              threadId: session.threadId,
              reason: tool?.title || `Allow ${backendLabel} tool once?`, command: JSON.stringify(tool?.rawInput || tool || {}, null, 2)
            }
          });
          this.changed();
        }),
        onEvent: (event, claudeTask) => {
          if (event.type === 'info') {
            if (!this.data.sessions.includes(session) || !session.routes.includes(turnRoute)) return;
            const source = backend === 'claude' && event.id?.startsWith('post-turn:') ?
              session.items.findLast(i => i.type === 'agentMessage' && i.id === event.id.slice('post-turn:'.length)) : null;
            this.recordInfo(session, source?.turnId || turnId, event, backend === 'claude' ? claudeTask : undefined);
            return;
          }
          if (session.submission !== submission || submission.state === 'completed') return;
          if (event.type === 'assistant' || (event.type === 'stream_event' && event.event?.type === 'message_start')) this.agents?.executionAccepted?.(this, session, submission);
          if (event.session_id && !event.parent_tool_use_id) session[sessionKey] = event.session_id;
          if (event.type === 'system' && event.subtype === 'background_tasks_changed' && Array.isArray(event.tasks))
            this.trackBackground(session.id, event.tasks);
          // Claude names the folder its background tasks write their output to (see taskOutputFile).
          if (event.type === 'user')
            for (const output of event.message?.content || []) {
              const text = Array.isArray(output.content) ? output.content.map(part => part.text || '').join('') : String(output.content || '');
              const named = /Output is being written to: (.+?\.output)/.exec(text);
              if (named)
                this.taskOutputDirs.set(session.id, path.dirname(named[1]));
            }
          if (this.background.has(session.id) && (event.type === 'result' || event.type === 'assistant'))
            this.background.get(session.id).idle = event.type === 'result';
          if (event.type === 'stream_event' && !event.parent_tool_use_id) {
            const e = event.event;
            if (e.type === 'message_start') current = e.message.id;
            if (e.type === 'content_block_delta' && e.delta.type === 'text_delta') assistant(current || `${turnId}-answer`).text += e.delta.text;
          }
          // message_start already carries a call's input, so a call cut off by Stop still counts.
          const called = event.type === 'assistant' ? event.message : event.type === 'stream_event' && event.event?.type === 'message_start' ? event.event.message : null;
          const counts = normalizedUsage(called?.usage);
          if (counts) {
            lastUsage = counts;
            const outputTokens = Math.max(counts.outputTokens, calls.get(called.id)?.outputTokens || 0);
            calls.set(called.id, { ...counts, outputTokens, subagent: !!event.parent_tool_use_id });
            countCalls();
          }

          const finalOutput = event.type === 'stream_event' && event.event?.type === 'message_delta' ? event.event.usage?.output_tokens : null;
          if (!event.parent_tool_use_id && Number.isSafeInteger(finalOutput) && calls.has(current)) {
            const call = calls.get(current);
            call.outputTokens = Math.max(call.outputTokens, finalOutput);
            countCalls();
          }
          if (event.type === 'assistant') {
            const content = event.message?.content || [];
            const body = content.filter(c => c.type === 'text').map(c => c.text).join('\n');
            if (!event.parent_tool_use_id) {
              const id = event.message?.id || current || `${turnId}-answer`;
              const item = body ? assistant(id) : assistantItems.get(id);
              if (body) item.text = body;
              if (item && ['commentary', 'final_answer'].includes(event.message?.phase)) item.phase = event.message.phase;
            }
            for (const tool of content.filter(c => c.type === 'tool_use')) {
              const known = session.items.findLast(i => i.id === tool.id);
              // A repeated call carries its later name and input (Cursor fills them in after starting the tool).
              if (known) Object.assign(known, { tool: tool.name, arguments: tool.input });
              else session.items.push({
                id: tool.id, turnId, type: 'mcpToolCall', server: backendLabel, tool: tool.name,
                arguments: tool.input, status: 'inProgress', localOnly: true, createdAt: Date.now()
              });
              if (tool.name === 'generate_image') {
                const imgId = 'img:' + tool.id;
                const revisedPrompt = typeof tool.input?.Prompt === 'string' ? tool.input.Prompt
                  : (typeof tool.input?.prompt === 'string' ? tool.input.prompt : null);
                const knownImg = session.items.findLast(i => i.id === imgId);
                if (knownImg) {
                  if (revisedPrompt !== null) knownImg.revisedPrompt = revisedPrompt;
                } else {
                  session.items.push({
                    id: imgId, turnId, type: 'imageGeneration', status: 'in_progress', revisedPrompt,
                    savedPath: null, failure: null, generationId: null, result: '', routeLabel: selected.label,
                    localOnly: true, createdAt: Date.now(),
                  });
                }
              }
            }
          }
          if (event.type === 'imageGeneration' && typeof event.id === 'string' && event.id) {
            let imgItem = session.items.findLast(i => i.id === event.id && i.type === 'imageGeneration');
            if (!imgItem) {
              imgItem = {
                id: event.id, turnId, type: 'imageGeneration', status: 'in_progress',
                revisedPrompt: typeof event.revisedPrompt === 'string' ? event.revisedPrompt : null,
                savedPath: null, failure: null, generationId: null, result: '', routeLabel: selected.label,
                localOnly: true, createdAt: Date.now(),
              };
              session.items.push(imgItem);
            }
            if (typeof event.revisedPrompt === 'string' && event.revisedPrompt) imgItem.revisedPrompt = event.revisedPrompt;
            if (event.is_error || event.status === 'failed') {
              imgItem.status = 'failed';
              imgItem.failure = { message: toolErrorText(event.output || event.error) };
            } else if (event.status === 'completed') {
              const directInline = generatedImageUrl(event.result);
              const extracted = directInline ? { inline: directInline } : extractGeneratedImage(event.output);
              const candidatePath = (typeof event.savedPath === 'string' && event.savedPath) || extracted?.savedPath || imgItem.savedPath || null;
              if (extracted?.inline) {
                imgItem.status = 'completed';
                imgItem.result = extracted.inline;
                if (candidatePath) imgItem.savedPath = candidatePath;
              } else if (candidatePath) {
                const loaded = readGeneratedImageFile(candidatePath, session.workspace);
                imgItem.status = 'completed';
                imgItem.savedPath = loaded?.resolvedPath || candidatePath;
                if (loaded?.dataUrl) imgItem.result = loaded.dataUrl;
              } else {
                const idx = session.items.lastIndexOf(imgItem);
                if (idx >= 0) session.items.splice(idx, 1);
              }
            } else {
              imgItem.status = 'in_progress';
              if (typeof event.savedPath === 'string' && event.savedPath) imgItem.savedPath = event.savedPath;
            }
          }
          if (event.type === 'user') for (const output of event.message?.content || []) {
            const item = session.items.findLast(i => i.id === output.tool_use_id);
            if (item) { item.status = output.is_error ? 'failed' : 'completed'; item.result = output.content; }
            const imgItem = output.tool_use_id ? session.items.findLast(i => i.id === 'img:' + output.tool_use_id) : null;
            if (imgItem && !event._cursorHandled) {
              if (output.is_error) {
                imgItem.status = 'failed';
                imgItem.failure = { message: toolErrorText(output.content) };
              } else {
                const extracted = extractGeneratedImage(output.content);
                if (extracted?.inline) {
                  imgItem.status = 'completed';
                  imgItem.result = extracted.inline;
                } else if (extracted?.savedPath) {
                  const loaded = readGeneratedImageFile(extracted.savedPath, session.workspace);
                  imgItem.status = 'completed';
                  imgItem.savedPath = loaded?.resolvedPath || extracted.savedPath;
                  if (loaded?.dataUrl) imgItem.result = loaded.dataUrl;
                } else if (!imgItem.savedPath && !generatedImageUrl(imgItem.result)) {
                  const idx = session.items.lastIndexOf(imgItem);
                  if (idx >= 0) session.items.splice(idx, 1);
                }
              }
            }
          }
          // A CLI event touches only this chat: its newest messages, usage, route and background tasks. executionAccepted
          // reports its own bot-wide change. Scoped, a push compares only this chat's tail (see turns.cjs).
          this.changed(session);
        }
      });
      this.agents?.executionAccepted?.(this, session, submission);
      if (result.result && ![...assistantItems.values()].some(item => item.phase !== 'commentary')) {
        const id = `${turnId}-answer`;
        assistant(assistantItems.has(id) ? randomUUID() : id).text = result.result;
      }
      // Claude's cost tracker gives the whole turn, subagents included (see trackedTurn). Otherwise the result counts the
      // main conversation exactly, so it tops up streamed counts that fell short; it is the whole count for providers that
      // report usage only there (Muse, Antigravity).
      const tracked = backend === 'claude' ? trackedTurn(session, result, resumed) : null;
      const reported = normalizedUsage(result.usage);
      if (tracked) {
        calls.clear();
        calls.set(null, tracked);
        countCalls();
      } else if (reported) {
        const streamed = sumUsage([...calls.values()].filter(call => !call.subagent));
        const cachedMissing = reported.cachedInputTokens === null || streamed.cachedInputTokens === null ? null
          : Math.max(0, reported.cachedInputTokens - streamed.cachedInputTokens);
        calls.set(null, {
          inputTokens: Math.max(0, reported.inputTokens - streamed.inputTokens),
          cachedInputTokens: cachedMissing,
          outputTokens: Math.max(0, reported.outputTokens - streamed.outputTokens),
        });
        countCalls();
      }

      // The context window of the model that did the most input work (background helper models are smaller). Other CLIs
      // return the window as result.contextWindow (DeepSeek, Muse, Cursor; Antigravity from its built-in family list).
      const main = Object.values(result.modelUsage || {}).filter(m => Number.isFinite(m?.contextWindow))
        .sort((a, b) => ((b.inputTokens || 0) + (b.cacheReadInputTokens || 0)) - ((a.inputTokens || 0) + (a.cacheReadInputTokens || 0)))[0];
      const window = main?.contextWindow ?? result.contextWindow;
      session.usage = calls.size ? {
        total: session.usage.total,
        ...(lastUsage ? { last: lastUsage } : {}),
        ...(window ? { modelContextWindow: window } : {}),
        ...(result.usageIncomplete || session.usage.incomplete ? { incomplete: true } : {}),
        ...(result.cacheUsageUnknown || session.usage.cacheUnknown ? { cacheUnknown: true } : {}),
      } : { ...session.usage, ...(window ? { modelContextWindow: window } : {}), incomplete: true };
      // turnUsage holds the whole turn (every model call in it, subagents included) for the decision trace and the job
      // budget; `last` above is only its final call. A provider that reports no usage (Cursor) keeps it unknown, never zero.
      const route = session.routes.find(item => item.messageId === clientId);
      if (route)
        route.budgetFinalUsage = result.usageIncomplete ? null : route.turnUsage ?? result.usage ?? null;
      const costUsd = tracked ? tracked.costUsd : result.total_cost_usd;
      if (route && Number.isFinite(costUsd) && costUsd >= 0)
        route.providerEstimateUsd = costUsd;
      if (result.permission_denials?.length) outcome.warning = deniedCallsWarning(result.permission_denials, session.items);
    } catch (error) { outcome = { status: abort.signal.aborted ? 'interrupted' : 'failed', error: error.message, limit: abort.signal.aborted ? null : error.limit, preserveSession: !!error.preserveSession }; }
    finally {
      turnRoute.endedAt = Date.now();
      if (outcome.status === 'completed' && currentDeliveryId && session.directContext?.length) {
        session.directContext = session.directContext.filter(entry => entry.deliveryId !== currentDeliveryId);
      }
      const answer = [...assistantItems.values()].filter(item => item.phase !== 'commentary').map(item => stripTaskStatus(item.text)).join('\n');
      this.rememberDirect(session, { question: contextText + text, answer: answer || `[${backend} turn ${outcome.status}]` });
      if (outcome.status === 'completed') {
        session[lastKey] = session.items.at(-1)?.id;
        session[backend + 'TurnEndedAt'] = Date.now();
        if (!noTools) session[backend + 'InstructionHash'] = instructionHash;
        session[historyKey] = [...new Set([...seenHistory, ...history.filter(item => item.delegatedFrom || item.liveVoice).map(item => item.id)])];
      }
      else if ((outcome.status === 'interrupted' || outcome.limit || outcome.preserveSession) && session[sessionKey]) {
        // A usage limit or Stop ends the turn, not the CLI's session, which it saved. Dropping the link made the next turn
        // hand a new session the whole chat, more than a long chat's handoff allows, so it could never go on (2026-11-12,
        // the user's PhasmaProjects chat). The next turn hands this turn's message over again, in case the CLI never got
        // it: lastKey stays for the session it resumed, and a session this turn started holds the chat up to that message.
        if (session[sessionKey] !== resumed) {
          const sent = session.items.findIndex(item => item.id === clientId || item.clientId === clientId);
          session[lastKey] = sent > 0 ? session.items[sent - 1].id : null;
        }
      }
      // Other failures can be the session itself (one that no longer resumes): the next turn starts a new one.
      else { session[lastKey] = null; session[sessionKey] = null; }
      this.cliAbort = null; this.liveInput = null; this.liveInputCaps = null; turnOver = true;
      this.liveControl = null;
      this.background.delete(session.id);
      this.taskOutputDirs.delete(session.id);
      // An approval still open when the CLI turn ends can no longer be used.
      for (const [id, resolve] of this.helperApprovals) if (id.startsWith('cli-')) { resolve(false); this.requests.delete(id); this.helperApprovals.delete(id); this.approvalKeys.delete(id); }
      if (cold?.record) this.coldStartLogged(session, turnRoute, cold, selected, outcome.status);
      this.finishTurn(session, submission, outcome);
      this.providerOutcome(session, selected.provider, selected.model, clientId, outcome);
      this.save();
    }
    return selected;
  }

  canReceiveQueued(session, message) {
    return !message.agentReply || !session.delegation || session.delegation.delivered ||
      message.agentAssignmentId === undefined || message.agentAssignmentId === session.delegation.id;
  }

  assignmentCurrent(session) {
    const direct = (session?.tasks || []).find(task => task.id === session?.activeTaskId);
    if (direct && (direct.cancelled || this.agents?.budgets.held(direct))) return false;
    const job = session?.delegation, submission = session?.submission;
    return !job || job.delivered || (!job.cancelled && !this.agents?.budgets.held(job) && !['revising', 'revision-blocked'].includes(job.state) &&
      (!submission?.assignmentId || submission.assignmentId !== job.id || submission.assignmentRevision === (job.revision || 1)));
  }

  settle(session) {
    if (session && this.agents?.groupRuns.has(session.id)) return;
    if (session && this.busy !== session.id) this.turnSkillDirectories?.delete(session.id);
    const primary = this.agents?.primary || this;
    for (const project of [...(primary.skillCleanupDue || [])]) this.pruneSkillStore(project);
    if (session)
      this.testPoolAfterTurn(session);

    if (!session || this.blockedReason() || session.queueSending || this.connection !== 'ready' || session.queuePaused) return;
    setImmediate(() => {
      if (this.agents?.groupRuns.has(session.id) || this.blockedReason() || session.queueSending || this.connection !== 'ready' || session.queuePaused || !this.data.sessions.includes(session)) return;
      const runnableReply = message => message.agentReply && !message.error && this.canReceiveQueued(session, message) &&
        (!this.agents || this.agents.canStartReply(this, session, message));
      const userNext = session.queue?.find(message => !message.agentReply);
      let next = (userNext && !userNext.error) ? userNext : session.queue?.find(runnableReply);
      if (!next) return;
      // A step the Secondary model split off waits while the last turn asks the user something ([task: needs-input]);
      // the user's answer runs first, and the steps go on after it (2026-11-06: step 2 ran past an open question).
      const waits = !!next.step && session.job?.status === 'needs-input';
      if (!!next.waitingAnswer !== waits) {
        for (const message of session.queue.filter(item => item.step)) { if (waits) message.waitingAnswer = true; else delete message.waitingAnswer; }
        this.save(); this.changed(session);
      }
      if (waits) {
        const immediate = session.queue.find(message => !message.agentReply && !message.step);
        next = (immediate && !immediate.error) ? immediate : session.queue.find(runnableReply);
        if (!next) return;
      }
      if (this.busy) {
        if (!session.group || this.busy === session.id) return;
        try { if (!groupChats.directRecipients(this.agents, session, next)) return; }
        catch { return; } // Invalid queued mentions are handled when the coordinator becomes idle.
      }
      this.queuedMessage(session.id, next.id, 'send').catch(() => { });
    });
  }

  async queuedMessage(id, messageId, action) {
    const session = this.session(id);
    const message = session.queue?.find(m => m.id === messageId);
    // A message the Secondary model held that ended without running stays in the chat: Send again or Edit.
    const ended = !message && session.items.find(item => item.id === messageId && item.queueState && !item.resent);
    if (ended) return this.stoppedMessage(session, ended, action);
    if (!message || session.queueSending) throw new Error('This queued message is no longer available.');
    // Never sent while the Secondary model reads it: its read decides first, then the queue goes on (readQueued).
    if (message.triage && ['send', 'steer', 'live'].includes(action)) throw new Error('The Secondary model is still reading this message.');
    if (message.waiting) {
      // The provider already holds it and answers after its current step; Send now asks it to take the message at once.
      if (action !== 'steer' || !this.liveInput)
        throw new Error('Claude already has this message and answers it after its current step.');

      await this.liveInput(message, { steer: true });
      return;
    }
    if (['send', 'steer', 'live'].includes(action) && this.agents?.groupRuns.has(id)) {
      if (message.uncertain) throw new Error('Delivery was not confirmed. Check the conversation before removing this message.');
      if (this.busy && !groupChats.directRecipients(this.agents, session, message)) throw new Error('Wait for the active turn to finish.');
      await this.agents.stop(id); action = 'send';
    }
    if (action === 'steer' && this.agents && !message.agentReply && !message.uncertain && session.delegation && !session.delegation.delivered) {
      return this.agents.revise(this, session, { jobId: session.delegation.id,
        expectedRevision: message.assignmentRevision || session.delegation.revision || 1, amendmentId: message.id, text: message.text }, message);
    }
    if (['send', 'steer', 'live'].includes(action) && !this.canReceiveQueued(session, message)) throw new Error('This message belongs to another assignment and waits for the current work to finish.');
    if (action === 'remove' || action === 'edit') {
      if (action === 'edit' && message.uncertain) throw new Error('Check the conversation before resending an unconfirmed message.');
      const previousQueue = session.queue;
      session.queue = session.queue.filter(m => m !== message);
      try { this.save(); } catch (error) { session.queue = previousQueue; throw error; }
      this.changed(); return action === 'edit' ? message : undefined;
    }
    if (!['send', 'steer', 'live'].includes(action)) throw new Error('Invalid queue action.');
    if (message.uncertain) throw new Error('Delivery was not confirmed. Check the conversation before removing this message.');
    const turnId = this.activeTurns.get(id);
    const activeTask = (session.tasks || []).find(item => !FINAL.has(item.state));
    if (action === 'steer' && activeTask?.state === 'checking') throw new Error('Checks are running. Stop the task before steering.');
    if (['steer', 'live'].includes(action) && (this.busy !== id ||
        (!turnId && capabilities(session.activeProvider).steer && !this.isCoordinator()) ||
        session.compacting || this.stopping.has(id))) throw new Error('Wait for an active turn before steering.');
    if (action === 'send' && this.busy && (this.busy === id || !session.group || !groupChats.directRecipients(this.agents, session, message))) throw new Error('Wait for the active turn to finish.');
    if (action === 'send') session.queuePaused = false;
    if (action === 'live' && (!this.liveInput || session.delegation || message.agentReply || message.visualize || message.overrideModel || activeTask?.state === 'checking'))
      throw new Error('Live input is unavailable for this turn.');
    // Sending: the queue list hides it at once, though it stays queued until the provider takes it; a failure shows it again.
    message.sending = true;
    session.queueSending = true;
    let released = false;
    try {
      this.save(); this.changed();
      // An effort the Secondary model read in this message (readQueued): the running turn cannot change its effort, so it
      // stops and the message starts a new turn at that effort, which continues the stopped work (2026-11-06, the user:
      // "stop, change effort"). Send now on a message held for after the turn does the same.
      if (['steer', 'live'].includes(action) && message.effort && !this.isCoordinator()) {
        if (action === 'steer') this.sentNow(message);
        await this.restartWithMessage(session, this.effortMessage(message, true), activeTask);
      } else if (action === 'steer' && (message.visualize || message.overrideModel)) {
        if (session.activeProvider === 'claude-cli' && !this.liveInput && !this.isCoordinator()) return;
        this.sentNow(message);
        await this.restartWithMessage(session, message, activeTask);
      } else if ((action === 'steer' || action === 'live') && this.liveInput && !this.isCoordinator() && !message.agentReply && !message.wikiTaskId && !message.routineRun) {
        if (action === 'steer') this.sentNow(message);
        this.lastSends.delete(session.id);
        // Send now applies within the turn where the provider can (liveSteer); otherwise it joins the provider's own queue.
        // Once the provider holds the message (Claude takes it after its current step) it is sent: it leaves the queue for
        // the chat (2026-11-13, the user: the queue is only what is not sent yet), and the rest of the queue is free again.
        // pendingDelivery marks it until the provider confirms; if that never comes it gets Send again (below, and at startup).
        const written = () => {
          if (!session.queue.includes(message))
            return;

          released = true;
          delete message.sending;
          session.queue = session.queue.filter(m => m !== message);
          this.recordLiveMessage(session, message, activeTask);
          const item = session.items.find(entry => entry.clientId === message.id);
          if (item) item.pendingDelivery = true;
          session.queueSending = false;
          this.save();
          this.changed();
        };
        const sent = this.forModel(session, session.routes?.at(-1), message.text, message.images);
        await this.liveInput({ ...message, ...sent, text: timeNote() + (message.spoken ? SPOKEN_NOTE : '') + this.commandNote(session, sent.text) + this.stepNote(session, message) + sent.text }, { steer: action === 'steer' && !!this.liveInputCaps?.liveSteer, written });
        this.recordLiveMessage(session, message, activeTask);
        delete session.items.find(entry => entry.clientId === message.id)?.pendingDelivery;
      } else if (action === 'steer' && session.activeProvider === 'claude-cli' && !this.isCoordinator()) {
        // Claude without live input is finishing its turn; a restart would drop its saved session. The message sends next.
        return;
      } else if (action === 'steer' && (!capabilities(session.activeProvider).steer || this.isCoordinator())) {
        this.sentNow(message);
        await this.restartWithMessage(session, message, activeTask);
      } else if (action === 'steer') {
        this.sentNow(message);
        const sent = this.forModel(session, session.routes?.at(-1), message.text, message.images);
        await this.client.call('turn/steer', {
          threadId: session.threadId, expectedTurnId: turnId, clientUserMessageId: message.id,
          input: [{ type: 'text', text: timeNote() + (message.spoken ? SPOKEN_NOTE : '') + this.commandNote(session, sent.text) + this.stepNote(session, message) + sent.text, text_elements: [] }, ...sent.images.map(url => ({ type: 'image', url }))],
        });
        if (!session.items.some(i => i.clientId === message.id)) {
          session.items.push({
            id: message.id, clientId: message.id, type: 'userMessage', createdAt: Date.now(),
            content: [{ type: 'text', text: message.text }, ...message.images.map(url => ({ type: 'image', url }))],
          });
          // The Secondary model's reply to it, when it passed it on (readQueued).
          if (message.ack) session.items.push({ id: randomUUID(), type: 'agentMessage', phase: 'final_answer', text: message.ack.text, quickReply: true,
            routeLabel: `${message.ack.label} · quick reply`, localOnly: true, createdAt: Date.now() });
        }
        if (activeTask?.state === 'running') activeTask.amendments.push({ id: message.id, text: message.text });
      } else {
        // A CLI turn runs inside send(), so the queue is released once this message has started the turn, as after a
        // direct send; a failure before that still returns it to the queue.
        let started;
        const begun = new Promise(resolve => { started = resolve; });
        await Promise.race([this.send({ ...this.effortMessage(message, false), id, started }), begun]);
      }
      session.queue = session.queue.filter(m => m !== message);
    } catch (error) {
      message.error = error.message;
      message.uncertain = /timed out|closed|disconnect/i.test(error.message);
      // One the Secondary model held leaves its queue for the chat, with Send again and Edit (unless delivery is unsure).
      if (message.secondary && !message.uncertain) this.endQueued(session, [message], 'interrupted', error.message);
      // Already in the chat (handed to the provider) but never confirmed: it says so there, with Send again and Edit.
      const shown = released && session.items.find(entry => entry.clientId === message.id && entry.pendingDelivery);
      if (shown) this.undelivered(shown, message, error.message);
      throw error;
    } finally {
      delete message.sending;
      delete message.waiting;
      if (!released)
        session.queueSending = false;
      this.save(); this.changed(); this.settle(session); this.flushLiveQueue(session);
    }
  }

  // A message the Secondary model passes to the running worker now (readQueued): Claude, Muse and API models take it after
  // their current step, Codex as a steer; other providers can only take it by interrupting, so it runs after the turn.
  deliverNow(session, message) {
    this.changed();
    if (this.liveInput && this.liveInputCaps?.liveQueue) return this.flushLiveQueue(session);
    if (capabilities(session.activeProvider).steer && !this.isCoordinator() && this.activeTurns.get(session.id))
      this.queuedMessage(session.id, message.id, 'steer').catch(error => this.log.warn('Passing a message to the worker failed', { error: String(error?.message).slice(0, 300) }));
  }

  flushLiveQueue(session) {
    if (!this.liveInput || !this.liveInputCaps?.liveQueue || this.busy !== session.id || session.queueSending || session.queuePaused ||
        session.compacting || this.stopping.has(session.id) || session.delegation || this.isCoordinator()) return;
    // What the Secondary model holds for later turns (held messages, steps it split off) waits its turn without blocking a
    // message passed on after it (2026-11-13, the user: one waited behind a held "Step 3 of 3"); the user's own messages
    // keep their order.
    const message = session.queue?.find(entry => !entry.agentReply && !entry.hold && !entry.step);
    // Not while the Secondary model reads it, nor once it holds it for the next turn at another effort (readQueued), nor
    // a step it split off: each runs as its own turn (2026-11-06: steps 2 and 3 were passed into step 1's running turn).
    // Only what the Secondary model read and passed on goes by itself; any other message stays queued, with X, until the
    // turn ends or Send now (2026-11-13, the user).
    if (!message || !message.triaged || message.waiting || message.error || message.uncertain || message.agentReply || message.routineRun || message.wikiTaskId || message.visualize || message.triage || message.hold || message.step ||
        (message.mode && message.mode !== this.liveInputMode)) return;
    this.queuedMessage(session.id, message.id, 'live').catch(() => {});
  }

  // Claude's background_tasks_changed lists every live task; ambient ones are the CLI's own watchers, not the bot's work.
  trackBackground(sessionId, tasks) {
    const known = new Map((this.background.get(sessionId)?.tasks || []).map(task => [task.id, task]));
    const live = tasks.filter(task => task && !task.ambient).map(task => known.get(task.task_id) || {
      id: task.task_id, description: task.description || '', type: task.task_type, agent: task.subagent_type || null, startedAt: Date.now(),
    });
    if (live.length)
      this.background.set(sessionId, { tasks: live, idle: !!this.background.get(sessionId)?.idle });
    else
      this.background.delete(sessionId);
  }

  // Reads the end of a running task's output, or stops that one task while the rest of the turn goes on: a Claude
  // background task by its task id, or a running Codex command by its process id.
  async backgroundTask(id, taskId, action) {
    if (!['output', 'stop'].includes(action))
      throw new Error('Invalid background task action.');

    const session = this.session(id);
    const command = session.items.find(item => item.type === 'commandExecution' && item.status === 'inProgress' &&
      item.processId === taskId && item.turnId === this.activeTurns.get(id));
    if (command) {
      const output = command.aggregatedOutput || '';
      if (action === 'output')
        return { output: output.slice(-8192), truncated: output.length > 8192 };
      await this.client.call('thread/backgroundTerminals/terminate', { threadId: session.threadId, processId: taskId }, 5000);
      return;
    }

    const task = this.background.get(id)?.tasks.find(item => item.id === taskId);
    if (!task || this.busy !== id || !this.liveControl)
      throw new Error('This task has already ended.');

    if (action === 'output')
      return this.liveControl({ subtype: 'get_task_output', task_id: taskId });
    // Claude's own stop leaves what the task started through Git Bash running on Windows (its parent pid names an exited
    // fork); every process of the task holds its output file, so those are stopped too.
    await processTree.stopFileHolders(this.taskOutputFile(session, taskId), () => this.liveControl({ subtype: 'stop_task', task_id: taskId }));
  }

  // Where Claude writes a background task's output: the folder it named this turn, else its usual place.
  taskOutputFile(session, taskId) {
    const folder = this.taskOutputDirs.get(session.id) ||
      path.join(os.tmpdir(), 'claude', this.workspace(session.workspace).replace(/[^A-Za-z0-9]/g, '-'), session.claudeSessionId || '', 'tasks');
    return path.join(folder, `${taskId}.output`);
  }

  // What shaped this worker run (src/setup-fingerprint.cjs), from the values this turn actually hands the provider.
  // `kept` can override instruction hashes for a recorded setup, or is null when
  // that earlier set is unknown. Per-job context (copy paths, resume notes) is left out so identical setups match.
  runSetup(session, selected, access, task, kept) {
    const provider = selected.provider || 'codex';
    // The project rules this run has, wherever they come from: AGENTS.md, Harness's kept rules and a compared rule.
    const project = projectRules(session.workspace) + this.keptRulesText(session.workspace) + this.comparedRule(session) || null;
    const profile = this.agents && this.agentId && this.agentId !== 'main' ? this.agents.profile(this.agentId) : null;
    const instructions = kept !== undefined ? kept
      : { harness: textHash(WORKER_INSTRUCTIONS), project: textHash(project), bot: textHash(profile?.instructions) };
    // withTaskLessons prepends the lesson block only to a task's first, uncorrected run.
    const lessons = task?.lessonBlock && !task.corrections && !task.attempts?.length ? textHash(task.lessonBlock) : null;
    const helpers = session.helperTools !== false;
    return setupFingerprint({
      provider, model: selected.model || null, effort: selected.effort || null, access,
      providerVersion: (provider === 'codex' ? this.client.version : this.nativeCLIs.get(provider)?.status?.version) || null,
      instructions, lessons, skills: skillHashes(this.skillDirectories(session)),
      tools: { helpers, context: helpers && (session.contextTool ?? !!this.contextSearch?.supports(session.workspace)),
        toolSelection: this.data.settings.toolSelection || 'off', largeResponses: this.data.settings.largeResponses !== false },
      checks: task ? checksHash(task.checks, session.workspace) : null,
    });
  }

  // Saved once the slot is granted, before routing or any provider call, on worker and Hub turns alike: after a crash
  // only a job without it may resume as never started.
  markAdmitted(session) {
    const delegation = session.delegation && !session.delegation.delivered ? session.delegation : null;
    if (delegation?.admissionTracked && !delegation.admittedAt) {
      delegation.admittedAt = Date.now();
      this.save();
    }
  }

  // A message shown as sent whose delivery never came (the provider closed first, or the app did): marked in the chat with
  // Send again and Edit, never resent by itself.
  undelivered(item, message, reason) {
    delete item.pendingDelivery;
    Object.assign(item, { queueState: 'interrupted', queueLabel: `Not delivered: ${reason}`,
      resend: { text: message.text, images: message.images || [], mode: message.mode, task: message.task || 'on', ...(message.fileMessage ? { fileMessage: message.fileMessage } : {}) } });
  }

  recordLiveMessage(session, message, task) {
    if (!session.items.some(item => item.clientId === message.id)) {
      session.items.push({
        id: message.id, clientId: message.id, type: 'userMessage', localOnly: true, createdAt: Date.now(),
        ...(message.fileMessage ? { fileMessage: message.fileMessage } : {}),
        content: [{ type: 'text', text: message.text }, ...message.images.map(url => ({ type: 'image', url }))],
      });
      // The Secondary model's reply to it (readQueued) follows it in the chat.
      if (message.ack) session.items.push({ id: randomUUID(), type: 'agentMessage', phase: 'final_answer', text: message.ack.text, quickReply: true,
        routeLabel: `${message.ack.label} · quick reply`, localOnly: true, createdAt: Date.now() });
      if (task?.state === 'running') task.amendments.push({ id: message.id, text: message.text });
    }
  }

  async restartWithMessage(session, message, task) {
    const generation = (this.stopGeneration || 0) + 1;
    if (task?.foreground && this.agents) await this.agents.stopForegroundTask({ controller: this, session, task });
    else {
      this.stopping.add(session.id);
      await this.stop();
    }
    const deadline = Date.now() + 15000;
    while (this.busy === session.id && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
    if (this.busy) throw new Error('The previous turn has not stopped. Message remains queued.');
    if (this.stopGeneration !== generation) throw new Error('Send now was cancelled by Stop.');
    if (this.blockedReason()) throw new Error(this.blockedReason());
    // Steps the Secondary model split off that still wait stay their own turns (stepNote).
    await this.send({ ...message, contextText: this.stepNote(session, message) + (message.contextText || ''), id: session.id });
  }

  // Claude Code's own /compact on the resumed Claude session; the visible chat stays as is.
  async compactClaude(session) {
    const model = [...session.routes].reverse().find(route => !route.overrideModel && route.provider === 'claude-cli')?.model;
    if (!session.claudeSessionId || !model) throw new Error('Send a message before compacting this chat.');
    if (!this.claude.status.loggedIn) throw new Error('Claude is not connected.');
    const abort = new AbortController();
    this.busy = session.id; this.cliAbort = abort; session.compacting = true; session.error = null;
    this.changed();
    try {
      let refusal = this.readyToStart(session);
      if (refusal?.then) refusal = await refusal; // awaited only when it waited, so timing is unchanged otherwise
      if (refusal) throw new Error(refusal.blocked || 'Compaction was stopped before starting.');
      const resumed = session.claudeSessionId;
      const result = await this.claude.run({
        cwd: this.workspace(session.workspace), model, prompt: '/compact', resume: resumed, access: 'read-only', displaySummaries: false,
        signal: abort.signal, instructions: this.workerInstructions(session, 'claude-cli'),
        onEvent: event => { if (event.session_id) session.claudeSessionId = event.session_id; },
      });
      // Compaction calls count too, and move the session's running totals on so the next turn excludes them.
      const tracked = trackedTurn(session, result || {}, resumed);
      if (tracked)
        session.usage = { ...session.usage, total: sumUsage([session.usage?.total || {}, tracked]) };
      session.notice = 'Context compacted. The visible chat history is retained.';
      session.lastCompactedAt = Date.now();
      if (session.usage) delete session.usage.last;
    } catch (error) {
      session.error = abort.signal.aborted ? 'Compaction stopped.' : error.message;
      throw error;
    } finally {
      session.compacting = false; this.cliAbort = null; this.stopping.delete(session.id);
      if (this.busy === session.id) this.busy = null;
      this.save(); this.changed(); this.settle(session);
    }
  }

  async compact(id) {
    if (this.blockedReason()) throw new Error(this.blockedReason());
    if (this.connection !== 'ready') throw new Error('No provider is connected.');
    if (this.busy) throw new Error('Wait for the current task to finish before compacting.');
    const session = this.session(id);
    if (this.isCoordinator()) return this.compactCoordinator(session);
    if (!capabilities(session.activeProvider).compact) {
      const provider = PROVIDER_NAMES[session.activeProvider] || NATIVE_CLI_INFO[session.activeProvider]?.label ||
        this.data.settings.providers?.find(p => p.id === session.activeProvider)?.name || 'This provider';
      throw new Error(`${provider} manages its context automatically and has no manual compaction in Harness.`);
    }
    if (session.activeProvider === 'claude-cli') return this.compactClaude(session);
    if (!session.threadId || !session.items.some(item => item.type === 'userMessage')) throw new Error('Send a message before compacting this chat.');
    if (this.loading.has(id)) throw new Error('Wait for this chat to finish loading.');
    this.busy = id; session.compacting = true; session.error = null; session.pendingMessage = null;
    let submission = null;
    this.changed();
    try {
      let refusal = this.readyToStart(session);
      if (refusal?.then) refusal = await refusal; // awaited only when it waited, so timing is unchanged otherwise
      if (refusal) throw new Error(refusal.blocked || 'Compaction was stopped before starting.');
      await this.resume(session);
      if (this.stopping.has(id)) throw new Error('Compaction was stopped before starting.');
      submission = this.beginSubmission(session, { kind: 'compaction', backend: 'codex', threadId: session.threadId });
      await this.client.call('thread/compact/start', { threadId: session.threadId });
      if (session.submission !== submission || submission.state !== 'submitting') return;
      this.releaseCompactionBuffer(session, submission);
    } catch (error) {
      if (submission && session.submission === submission && submission.state === 'submitting' && /timed out/.test(error.message)) {
        submission.state = 'unconfirmed';
        submission.buffer = null;
        this.connection = 'disconnected';
        this.error = 'Compaction status is unknown. Restart to reconnect.';
        this.client.close();
      } else if (submission && session.submission === submission && submission.state === 'submitting') {
        submission.buffer = null;
        session.submission = null;
        this.agents?.budgets.report(submission.budget, { usage: { inputTokens: 0, outputTokens: 0 } }, true);
      }
      session.compacting = false; session.error = error.message;
      this.stopping.delete(id);
      if (this.busy === id) this.busy = null;
      this.changed(); throw error;
    }
  }

  async stop(budgetId = null) {
    this.stopGeneration = (this.stopGeneration || 0) + 1;
    if (!this.busy) return;
    this.modelPreparation?.abort();
    this.readAbort?.abort(); // Hub's Secondary model reading a message (send)
    const session = this.session(this.busy);
    session.queuePaused = true; delete session.limitResume; // a Stop is never undone when a limit passes
    if (budgetId) session.queuePauseBudgetId = budgetId;
    else delete session.queuePauseBudgetId;
    if (this.coordinatorAbort) { this.stopping.add(session.id); this.coordinatorAbort.abort(); return; }
    // Waiting for a worker cleanup before a turn or its checks: nothing has started, so the waiter only has to see it.
    if (this.cleanupWait === session.id) { this.stopping.add(session.id); this.changed(); return; }
    if (this.gate?.sessionId === session.id) {
      this.stopping.add(session.id);
      this.gate.abort.abort();
      this.cancelHelpers();
      const processId = this.gate.processId;
      if (processId && !this.gate.localKill) {
        try {
          await this.client.call('command/exec/terminate', { processId }, 5000);
          this.clearExecutionBlock(processId);
        } catch { /* the check records an unconfirmed block when terminate fails */ }
      }
      this.changed();
      return;
    }
    if (this.cliAbort && isCLI(session.activeProvider)) { this.cancelHelpers(); this.cliAbort.abort(); return; }
    this.stopping.add(session.id);
    this.cancelHelpers();
    this.contextSearch?.cancel();
    if (this.routing === session.id) this.smartRouter.cancel();
    const turnId = this.activeTurns.get(session.id) || session.submission?.turnId;
    if (turnId) await this.interruptTurn(session, turnId);
    this.changed();
  }

  // Interrupting a Codex turn leaves the commands it started running (Codex keeps them as the thread's background
  // terminals), so they are ended too. New work waits until their processes are confirmed gone and stays blocked when
  // that cannot be confirmed (processTree.cleanup, holdCleanup).
  interruptTurn(session, turnId) {
    const { threadId } = session;
    const interrupt = async () => {
      try { await this.client.call('turn/interrupt', { threadId, turnId }); }
      catch (error) { if (!/no active turn to interrupt/.test(error.message)) throw error; }
    };
    const terminate = () => Promise.all(session.items
      .filter(item => item.type === 'commandExecution' && item.turnId === turnId && item.status === 'inProgress' && item.processId)
      .map(item => this.client.call('thread/backgroundTerminals/terminate', { threadId, processId: item.processId }, 5000).catch(() => {})));
    const since = session.submission?.turnId === turnId ? session.submission.startedAt : undefined;
    return processTree.stopStartedSince(this.client.process, since, `${this.client.process?.ownerKey}/${turnId}`, interrupt, terminate).interrupted;
  }

  answer(id, answer) {
    const request = this.requests.get(id);
    if (!request) throw new Error('This request has already been resolved.');
    if (request.assignment) {
      const session = this.data.sessions.find(session => session.delegation?.id === request.assignment.id);
      if (!session || !this.assignmentCurrent(session) || (session.delegation.revision || 1) !== request.assignment.revision) {
        this.client.rejectRequest(id, 'The assignment changed. This earlier approval is no longer valid.');
        this.requests.delete(id); this.changed();
        throw new Error('The assignment changed. Review its new request before approving an action.');
      }
    }
    if (request.budgetId && this.agents?.budgets.records[request.budgetId]?.state === 'paused')
      throw new Error('This task is paused. Its earlier approval is no longer current.');
    if (request.taskId) {
      const source = this.data.sessions.find(session => session.tasks?.some(task => task.id === request.taskId));
      const task = source?.tasks.find(task => task.id === request.taskId);
      if (!task || task.cancelled || FINAL.has(task.state) || task.budgetPaused || this.stopping.has(source.id) || !this.assignmentCurrent(source))
        throw new Error('This task changed or stopped. Its earlier approval is no longer current.');
    }
    if (this.helperApprovals.has(id)) {
      const allow = this.approvalKeys.get(id);
      if (!['accept', 'decline', ...(allow ? ['acceptForSession'] : [])].includes(answer.decision)) throw new Error('Invalid approval response.');
      if (answer.decision === 'acceptForSession') {
        if (!this.sessionAllows.has(allow.sessionId)) this.sessionAllows.set(allow.sessionId, new Set());
        this.sessionAllows.get(allow.sessionId).add(allow.key);
      }
      this.helperApprovals.get(id)(answer.decision !== 'decline');
      this.helperApprovals.delete(id); this.approvalKeys.delete(id); this.requests.delete(id); this.changed(); return;
    }
    let result;
    if (/commandExecution|fileChange/.test(request.method)) {
      // Codex remembers acceptForSession itself for the rest of its session.
      if (!['accept', 'acceptForSession', 'decline'].includes(answer.decision)) throw new Error('Invalid approval response.');
      result = { decision: answer.decision };
    } else if (/permissions/.test(request.method)) {
      const granted = answer.decision === 'accept' || answer.decision === 'acceptForSession';
      result = { permissions: granted ? request.params.permissions : {}, scope: answer.decision === 'acceptForSession' ? 'session' : 'turn' };
    } else if (/requestUserInput/.test(request.method)) {
      result = { answers: {} };
      for (const q of request.params.questions) {
        const value = answer.answers?.[q.id];
        if (typeof value !== 'string') throw new Error('Answer each question.');
        result.answers[q.id] = { answers: [value] };
      }
    } else {
      if (!['accept', 'decline'].includes(answer.decision)) throw new Error('Invalid approval response.');
      if (answer.decision === 'accept' && !isMcpConfirmation(request.params))
        throw new Error('This MCP form needs input that this client cannot display yet.');
      result = { action: answer.decision, content: answer.decision === 'accept' ? {} : null, _meta: null };
    }
    this.client.respond(id, result); this.requests.delete(id); this.changed();
  }

  applyFeaturePolicy(session) {
    const tracked = (session.tasks || []).some(task => !FINAL.has(task.state));
    const policy = tracked ? 'tracked' : 'default';
    if (session.featurePolicy && session.featurePolicy !== policy) this.loaded.delete(session.id);
    session.featurePolicy = policy;
  }

  // Quitting: stop the running task and wait (bounded) for it to wind down, stop background work, give workers a moment
  // to exit (Codex closes on end of input), then kill and verify every process tree the app started. The trees are
  // recorded before anything is stopped (and again before closing), so a child whose parent exits in the meantime is
  // still found. A Stop that fails or hangs only costs its time limit. Returns { stopped, remaining }.
  async shutdown({ stopMs = 5000, graceMs = 2000, killMs = 5000 } = {}) {
    this.testPoolsClosed = true;
    const known = await processTree.snapshotOwnedAsync();
    if (this.busy) {
      const end = Date.now() + stopMs;
      let timer;
      const stopped = this.stop().catch(error => this.log?.error('Stop failed during shutdown', { message: error.message }));
      await Promise.race([stopped, new Promise(resolve => { timer = setTimeout(resolve, stopMs); })]);
      clearTimeout(timer);
      while (this.busy && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 50));
      await processTree.snapshotOwnedAsync(known);
    }
    if (this.store && typeof this.save === 'function') {
      try {
        this.save();
        if (this.store.needsCheckpoint()) await this.store.checkpointAsync(this.data);
      } catch (error) {
        this.log?.error('Checkpoint failed during shutdown', { message: error.message });
      }
    }
    try { this.close(); } catch (error) { this.log?.error('Close failed during shutdown', { message: error.message }); }
    await processTree.settleOwned(graceMs);
    await processTree.stopJobs();
    const result = await processTree.stopOwnedAsync({ known, deadline: Date.now() + killMs });
    // Whatever could not be confirmed stopped keeps new work blocked at the next start until it is.
    if (result.record) { this.holdCleanup(result.record, false); try { this.save(); } catch { /* logged by the caller */ } }
    return { stopped: result.stopped, remaining: result.remaining };
  }

  // Why new work may not start: a check, or a stopped worker's processes, could not be confirmed stopped. A cleanup
  // still running is not a block: the one place work starts (submitWorker, the checks in runGate, compaction) waits
  // for it with the session busy, so Stop during the wait cancels what was waiting (waitForCleanup, stop()).
  blockedReason({ otherContext = false } = {}) {
    if (this.agents?.providerSyncError) return this.agents.providerSyncError;
    if (this.agents?.providerChanging) return 'A provider connection is changing. Try again when it finishes.';
    const controlledCheck = otherContext && this.gate?.checkRunning && this.ownsGate(this.gate) &&
      this.connection === 'ready' && this.gate.processId === this.data.executionBlock?.processId;
    if (this.data.executionBlock && !controlledCheck) return 'A check may still be running.';
    if (this.data.workerCleanup?.length || this.agents?.primary?.data.workerCleanup?.length)
      return 'Processes from a stopped task could not be confirmed stopped. Phasma Harness keeps trying; restart it if this persists.';
    return null;
  }

  // The one check before work starts (submitWorker, the checks in runGate, both compactions), always with the session
  // busy. It waits for cleanups in flight, then returns why the work must not start, looked at after the wait: Stop
  // ({ stopped: true }) or a block ({ blocked }: a cleanup that just ended unconfirmed, a check that may still run).
  // Null means start. With no cleanup running it answers at once (not a promise), so callers await it only if it is one.
  readyToStart(session) {
    const refusal = () => {
      if (this.stopping.has(session.id)) return { stopped: true };
      const blocked = this.blockedReason();
      return blocked ? { blocked } : null;
    };
    const ready = () => this.cleanupPending?.size ? this.waitForCleanup(session).then(refusal) : refusal();
    return this.agents ? this.agents.acquire(this, session).then(stopped => stopped || ready()) : ready();
  }

  // Lasts until every cleanup in flight has finished (each is bounded by its own scans and deadline), or until Stop,
  // which is recorded for the waiter (see stop()). Use readyToStart, which also checks what the wait may have changed.
  async waitForCleanup(session) {
    if (!this.cleanupPending?.size) return;
    const id = session?.id ?? null;
    this.cleanupWait = id;
    try {
      while (this.cleanupPending.size && !this.stopping.has(id)) await new Promise(resolve => setTimeout(resolve, 50));
    } finally { if (this.cleanupWait === id) this.cleanupWait = null; }
  }

  holdCleanup(record, retry = true) {
    if (!record) return;
    this.data.workerCleanup = [...(this.data.workerCleanup || []).filter(item => item.id !== record.id), record];
    this.log?.error('Stopped task processes could not be confirmed stopped', { id: record.id, roots: record.roots.length, children: record.children.length });
    try { this.save(); } catch { /* the in-memory block still applies */ }
    if (retry) this.retryCleanup();
  }

  // Retries unconfirmed cleanups every 15 s (without blocking) until each is confirmed.
  retryCleanup(delayMs = 15000) {
    if (this.cleanupRetry || !this.data.workerCleanup?.length) return;
    this.cleanupRetry = setTimeout(() => this.retryCleanupNow().catch(() => {}), delayMs);
    this.cleanupRetry.unref?.();
  }

  // Each retry keeps what it learned: descendants it found are saved with the record, so one whose parent exits
  // before the next retry is still linked then.
  async retryCleanupNow() {
    clearTimeout(this.cleanupRetry); this.cleanupRetry = null;
    const results = new Map();
    for (const record of this.data.workerCleanup || []) results.set(record.id, await processTree.sweepRecord(record));
    this.applyCleanupResults(results);
    this.retryCleanup();
  }

  // At start: finishes cleanups recorded by an earlier run (the caller saves). Returns whether there were any.
  recoverWorkerCleanup(ms = 5000) {
    const records = this.data.workerCleanup || [];
    if (!records.length) return false;
    this.applyCleanupResults(new Map(records.map(record => [record.id, processTree.stopRecord(record, ms)])), false);
    this.retryCleanup();
    return true;
  }

  // Drops confirmed records and replaces the others with their grown versions (records added meanwhile are kept).
  applyCleanupResults(results, notify = true) {
    const left = (this.data.workerCleanup || []).filter(record => !results.get(record.id) || results.get(record.id).remaining.length)
      .map(record => results.get(record.id)?.record || record);
    if (left.length) this.data.workerCleanup = left; else delete this.data.workerCleanup;
    if (!notify) return;
    try { this.save(); } catch { /* retried with the next change */ }
    // Hub's record blocks every bot, so its result lets each one start its waiting work.
    for (const controller of this.agents?.primary === this ? this.agents.allControllers() : [this]) controller.cleanupChanged();
  }

  cleanupChanged() {
    this.changed();
    if (!this.blockedReason()) for (const session of this.data.sessions) this.settle(session);
  }

  close() {
    this.taskListClosed = true;
    this.stopTestPools().catch(error => this.log?.error('Test pool cleanup failed', { message: error.message }));
    this.claude.close(); this.cursor.close();
    for (const backend of this.nativeCLIs.values()) Promise.resolve(backend.close()).catch(error => this.log.error('Native CLI close failed', { message: error.message }));
    this.cancelHelpers();
    for (const abort of this.reflections || []) abort.abort();
    this.smartRouter.cancel();
    this.smartRouter.close?.();
    this.contextSearch?.cancel();
    this.bridge?.close();
    this.save();
    if (this.store.needsCheckpoint()) this.store.checkpoint(this.data);
    else this.store.closeJournal();
    this.client.removeAllListeners('notification');
    this.coordinatorAbort?.abort();
    this.client.removeAllListeners('request');
    this.client.removeAllListeners('disconnected');
    this.codexClientStarted = false;
    this.codexDeferred = false;
    this.client.close();
    processTree.cleanup.off('pending', this.onCleanupPending).off('done', this.onCleanupDone);
    clearTimeout(this.cleanupRetry); this.cleanupRetry = null;
    clearTimeout(this.timer); this.timer = null;
    clearTimeout(this.saveTimer); this.saveTimer = null;
  }
}

// The Controller's methods are split by area; each file below adds its methods to the class.
for (const methods of [
  require('./controller/coordinator.cjs'),
  require('./controller/providers.cjs'),
  require('./controller/turns.cjs'),
  require('./controller/helpers.cjs'),
  require('./controller/connectors.cjs'),
  require('./controller/task-gate.cjs'),
  require('./controller/suggestions.cjs'),
  require('./controller/comparison.cjs'),
  require('./controller/reflection.cjs'),
  require('./controller/trials.cjs'),
  require('./controller/chat-scan.cjs'),
  require('./controller/task-list.cjs'),
  require('./controller/dream.cjs'),
  require('./controller/cold-start.cjs'),
  require('./controller/direct-answer.cjs'),
  require('./controller/undo.cjs'),
  require('./controller/trust.cjs'),
]) {
  for (const [name, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(methods))) {
    if (Object.hasOwn(Controller.prototype, name)) throw new Error(`Controller.${name} is defined twice.`);
    Object.defineProperty(Controller.prototype, name, { ...descriptor, enumerable: false });
  }
}

module.exports = { Controller };
