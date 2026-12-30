const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const { Controller } = require('./controller.cjs');
const { Agents } = require('./agents.cjs');
const { WikiStore } = require('./workspace/wiki-store.cjs');
const { Providers } = require('./providers/providers.cjs');
const { JevKey } = require('./providers/jev-key.cjs');
const { JevClient } = require('./providers/jev.cjs');
const { ContextSearch } = require('./workspace/context-search.cjs');
const { DecisionLog } = require('./trace.cjs');
const { containRunner } = require('./runner-containment.cjs');
const { Updater } = require('./updater.cjs');
const { Dictation } = require('./dictation.cjs');
const { Speech } = require('./speech.cjs');
const { LiveVoice } = require('./live-voice.cjs');
const { parseAutoEffort } = require('../ui/agent-state.js');
const { DocumentReader } = require('./documents.cjs');
const { sweepAgentFiles } = require('./providers/antigravity.cjs');
const { readSessionData, atomicWrite } = require('./session-store.cjs');
const { Connectors } = require('./connectors.cjs');

// The fixed wikis folder. The earlier one ("workspace-data") is renamed once; if that fails, it stays in use so no
// project knowledge is lost.
function wikisFolder(base, log) {
  const wikis = path.join(base, 'Wikis');
  const previous = path.join(base, 'workspace-data');
  if (fs.existsSync(wikis) || !fs.existsSync(previous))
    return wikis;

  try {
    fs.renameSync(previous, wikis);
    return wikis;
  } catch (error) {
    log?.warn('Wikis folder not renamed; using the previous one', { error: error.message });
    return previous;
  }
}

async function createRunner({ app, data = app?.getPath('userData'), safeStorage, fetch = globalThis.fetch, log, quit, restart }) {
  if (!data || !path.isAbsolute(data)) throw new Error('Choose an absolute runner data directory.');
  const version = app?.getVersion() || require('../package.json').version;
  const wikiStore = new WikiStore(wikisFolder(data, log));
  const store = path.join(data, 'sessions.json');
  backupStores(store);
  const containment = await containRunner(data);
  if (!app && !containment.recoverySafe) throw new Error('Start the headless runner through its managed systemd service.');
  app?.once('will-quit', () => containment.detach?.());
  const workspace = app ? os.homedir() : path.join(data, 'projects');
  if (!app) fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
  const controller = new Controller(store, workspace, undefined, undefined, { wikiStore });
  controller.runnerRecoverySafe = containment.recoverySafe === true;
  controller.log = log;
  controller.trace = new DecisionLog(path.join(log.directory, 'decisions.jsonl'));
  const jevKey = new JevKey(path.join(data, 'jev-key.enc'), safeStorage);
  const connectors = new Connectors(data, safeStorage);
  connectors.log = log;
  const jevReported = { model: null };
  const configure = async worker => {
    worker.connectors = connectors;
    worker.log = log;
    worker.trace = controller.trace;
    worker.smartRouter.benchmarks = controller.smartRouter.benchmarks;
    worker.providers = new Providers(path.join(data, 'provider-keys'), safeStorage, () => controller.data.settings.providers || [], fetch);
    if (worker !== controller) worker.providers.local = controller.providers.local;
    worker.smartRouter.providers = worker.providers;
    worker.smartRouter.jev = new JevClient(jevKey, fetch, () => controller.data.settings.jevEnabled !== false, jevReported);
    worker.contextSearch = new ContextSearch(os.homedir(), worker.smartRouter.jev);
  };
  let agents;
  try {
    await configure(controller);
    agents = new Agents(controller, configure);
  } catch (error) {
    await controller.shutdown();
    // Losing the lease ends this process within 5 s, so the desktop keeps it while it shows the error; will-quit releases it.
    if (!app) containment.detach?.();
    throw error;
  }
  agents.settingsTools = new (require('./settings-tools.cjs').SettingsTools)({ agents, controller, wikiStore });
  const voice = new Dictation({ modelDirectory: path.join(data, 'speech-models'), fetch });
  const speech = new Speech({ modelDirectory: path.join(data, 'speech-models', 'supertonic-3'), fetch });
  let voiceBridge = null;
  const liveVoice = new LiveVoice({
    keyDirectory: path.join(data, 'voice-keys'),
    safeStorage,
    getSettings: () => controller.data.settings || {},
    getProviders: () => controller.data.settings.providers || [],
    hasProviderKey: id => !!controller.providers?.configured(id),
    readProviderKey: id => controller.providers.key(id).read(),
    resolveTarget({ agentId, sessionId, mode } = {}) {
      let worker = controller;
      try {
        worker = sessionId ? agents.owner(sessionId) : agents.controller(agentId || 'main');
      } catch {
        worker = controller;
      }
      let session = null;
      if (sessionId) {
        try { session = worker.session(sessionId); } catch { session = null; }
      }
      const profile = agents.profile(worker.agentId);
      const isGroup = !!(session?.group || session?.groupChatId || profile?.group);
      const chosen = worker.runMode(mode || worker.data.settings.mode);
      const choice = parseAutoEffort(chosen)
        ? worker.autoEffortDefault(chosen)
        : chosen !== 'auto'
          ? worker.resolveWorker(chosen)
          : null;
      const provider = choice?.provider || null;
      const model = choice?.model || null;
      const effectiveMode = choice?.id || chosen;
      const history = (session?.items || [])
        .filter(item => item && !item.internal && (item.type === 'userMessage' || item.type === 'agentMessage'))
        .map(item => {
          const text = item.type === 'userMessage'
            ? (Array.isArray(item.content) ? item.content.map(part => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : '')).join(' ') : typeof item.text === 'string' ? item.text : '').trim()
            : (typeof item.text === 'string' ? item.text : '').trim();
          return text ? { role: item.type === 'userMessage' ? 'user' : 'assistant', text } : null;
        })
        .filter(Boolean)
        .slice(-12);
      const workspaceName = path.basename(session?.workspace || worker.data.settings.workspace || '');
      const botName = agents.agentName(worker.agentId);
      const systemPrompt = workspaceName
        ? `You are ${botName} in workspace ${workspaceName}.`
        : `You are ${botName}.`;
      return { mode: effectiveMode, provider, model, isGroup, systemPrompt, history };
    },
    recordTurn({ sessionId, engine, label, userText, assistantText }) {
      if (!sessionId) return;
      agents.owner(sessionId).recordLiveVoiceTurn(sessionId, { engine, label, userText, assistantText });
    },
    dispatchTask({ sessionId, request }) {
      return dispatchLiveVoiceTask({ agents, sessionId, request, voiceBridge, liveVoice, log });
    },
    log: message => log?.warn('Live voice', { message }),
  });
  voiceBridge = createLiveVoiceBridge({ agents, liveVoice });
  const documents = new DocumentReader();
  agents.updateBlockedReason = () => voice.busy ? 'Finish dictation before updating.'
    : liveVoice.active ? 'End voice mode before updating.'
    : speech.busy ? 'Wait for the voice download before updating.'
    : documents.busy ? 'Wait for document processing before updating.' : updateBlockedReason(agents);
  const updater = new Updater({ current: version, fetch, directory: path.join(data, 'updates'),
    ...(containment.launchInstaller ? { launch: containment.launchInstaller } : {}),
    installable: !!app?.isPackaged && process.platform === 'win32', busy: () => agents.updateBlockedReason(),
    pause: () => {
      agents.closing = true;
      return () => { agents.closing = false; agents.pump(); };
    },
    quit: () => { log.info('Installing update', { from: version, to: updater.state.latest }); quit(); },
  });
  agents.checkUpdate = () => updater.checkFromAgent();
  if (restart) agents.restart = async why => {
    log.info('Restarting', { why });
    try { await restart(); }
    catch (error) { log.error('Restart failed', { message: error.message }); throw error; }
  };
  return { controller, agents, wikiStore, updater, voice, liveVoice, speech, documents, containment, connectors,
    async initialize() {
      sweepAgentFiles([...agents.allControllers().flatMap(context => [context.data.settings.workspace,
        ...context.data.sessions.map(session => session.workspace)]), ...(controller.data.agents || []).map(profile => profile.workspace),
      ...Object.values(agents.workspaces.records).map(record => record?.workspace)]);
      await agents.downloads.recover();
      if (agents.downloads.error) log.warn('Download cleanup needs review', { message: agents.downloads.error });
      if (agents.closing) return;
      await controller.initialize();
      if (agents.closing) return;
      await agents.initialize();
      if (agents.closing) return;
      agents.routines.start();
      controller.warmRouter();
      connectors.connectEnabled(); // Background: slow servers must not delay startup.
    },
    async shutdown(options) {
      voiceBridge?.dispose();
      try {
        const [work, dictation, live, sounds, files, connections] = await Promise.allSettled([agents.shutdown(options), voice.close(), liveVoice.close(), speech.close(), documents.close(), connectors.close()]);
        if (connections.status === 'rejected') throw connections.reason;
        if (files.status === 'rejected') throw files.reason;
        if (dictation.status === 'rejected') throw dictation.reason;
        if (live.status === 'rejected') throw live.reason;
        if (sounds.status === 'rejected') throw sounds.reason;
        if (work.status === 'rejected') throw work.reason;
        return work.value;
      }
      finally {
        containment.detach?.();
      }
    },
  };
}

function hasPendingWork(agents) {
  return !!updateBlockedReason(agents);
}

function updateBlockedReason(agents) {
  if (agents.settingsTools?.busy) return 'Wait for settings changes to finish before updating.';
  if (agents.busy) return 'Finish or stop the current turn first; updating restarts the app.';
  if (agents.routines?.busy || agents.workspaces?.busy || agents.artifactRuns?.busy || agents.downloads?.busy ||
      agents.revisionOperations?.size || agents.budgets?.inflight.size)
    return 'Wait for background work or cleanup to finish before updating.';
  if (agents.pendingJobs().some(({ job }) => !job || !['interrupted', 'revision-blocked', 'delivery-pending'].includes(job.state)) ||
      agents.foregroundTasks?.().length)
    return 'Finish or stop pending tasks in Overview before updating.';
  for (const controller of agents.allControllers()) {
    if (controller.connection === 'connecting' || controller.connectingProviders?.size || controller.chatgptLoginPending)
      return 'Wait for provider sign-in or connection to finish before updating.';
    if (controller.requests.size) return 'Resolve the pending permission request before updating.';
    if (controller.loading.size || controller.activeTurns?.size || controller.stopping.size ||
        controller.cleanupPending?.size || controller.blockedReason())
      return 'Wait for active work or process cleanup to finish before updating.';
    for (const session of controller.data.sessions) {
      // A finished turn keeps its submission until the app restarts; only one that has not ended is still pending.
      const submission = session.submission?.state === 'completed' ? null : session.submission;
      const failedDraft = session.status === 'failed' && session.pendingMessage?.error && !submission;
      // Stopped or crashed before sending (cancelled assignments included): restart keeps the draft for retry.
      const stoppedDraft = session.status === 'interrupted' && !submission;
      if (submission || session.queueSending || (session.pendingMessage && !failedDraft && !stoppedDraft))
        return 'Resolve the pending message submission before updating.';
      // Paused messages and saved reports survive restart and cannot start work on their own.
      if (!session.queuePaused && (session.queue?.length || session.items?.some(item => item.pendingReply)))
        return 'Send or pause queued messages and results before updating.';
    }
  }
  return null;
}

function backupStores(filename) {
  if (!fs.existsSync(filename)) return;
  const data = readSessionData(filename);
  const files = [filename];
  for (const profile of data.agents || []) {
    if (!/^[a-f0-9-]{36}$/.test(profile.id)) throw new Error('Invalid saved agent ID; recovery backup was not changed.');
    files.push(path.join(path.dirname(filename), 'agents', profile.id, 'sessions.json'));
  }
  if (data.workerContexts !== undefined && !Array.isArray(data.workerContexts)) throw new Error('Invalid saved worker contexts.');
  if (new Set(data.workerContexts || []).size !== (data.workerContexts || []).length) throw new Error('Duplicate saved worker contexts.');
  for (const id of data.workerContexts || []) {
    if (id !== 'main' && !(data.agents || []).some(profile => profile.id === id)) throw new Error('Unknown saved worker context.');
    files.push(path.join(path.dirname(filename), 'workers', id, 'sessions.json'));
  }
  for (const file of files) {
    if (!fs.existsSync(file)) continue;
    const backup = file + '.pre-runner-recovery-v1.bak';
    try {
      if (!fs.existsSync(backup)) {
        // Verified before it takes the backup name: an interrupted copy or an unreadable store never leaves a backup that blocks startup.
        const temporary = backup + '.' + randomUUID() + '.tmp';
        try {
          atomicWrite(temporary, JSON.stringify(readSessionData(file)));
          JSON.parse(fs.readFileSync(temporary, 'utf8'));
          fs.renameSync(temporary, backup);
        } finally { fs.rmSync(temporary, { force: true }); }
      }
      if (!fs.lstatSync(backup).isFile()) throw new Error('The backup path is not a regular file.');
      JSON.parse(fs.readFileSync(backup, 'utf8'));
    } catch (error) {
      throw new Error(`Could not verify the recovery backup for ${path.basename(file)}: ${error.message} ` +
        `Check ${file}, then move ${path.basename(backup)} aside to start again.`);
    }
  }
}

function loginOptions(app, executable = process.execPath) {
  return { path: executable, args: [...(app.isPackaged ? [] : [app.getAppPath()]), '--background'] };
}

function autostart(app, enabled, platform = process.platform) {
  if (!['win32', 'darwin'].includes(platform)) {
    if (enabled !== undefined) throw new Error('Start at sign-in is supported on Windows and macOS.');
    return { supported: false, enabled: false };
  }
  const options = loginOptions(app);
  if (enabled !== undefined) {
    if (typeof enabled !== 'boolean') throw new Error('Choose whether to start at sign-in.');
    app.setLoginItemSettings({ ...options, openAtLogin: enabled, enabled });
  }
  const saved = app.getLoginItemSettings(options);
  return { supported: true, enabled: !!saved.openAtLogin && saved.executableWillLaunchAtLogin !== false,
    ...(saved.status === 'requires-approval' ? { needsApproval: true } : {}) };
}

function sessionStopped(session) {
  return Boolean(session.archived || (session.queuePaused && !session.queuePauseBudgetId &&
    (session.status === 'interrupted' || (session.status !== 'failed' && !session.error))));
}

function sessionOutcome(session) {
  if (session.queuePauseBudgetId) return { kind: 'budget', body: 'Paused at its time budget.' };
  if (session.status === 'failed' || session.error) {
    const detail = typeof session.error === 'string' && session.error.trim()
      ? session.error.trim().replace(/\s+/g, ' ').slice(0, 140)
      : 'Stopped with an error.';
    return { kind: 'failed', body: detail };
  }
  if (session.job?.status === 'needs-input') return { kind: 'needs-input', body: 'Waiting for your answer.' };
  return { kind: 'done', body: 'Finished its reply.' };
}

function doneTitle(name, kind) {
  if (kind === 'needs-input') return `${name} needs input`;
  if (kind === 'budget') return `${name} paused`;
  if (kind === 'failed') return `${name} stopped`;
  return `${name} is done`;
}

// Per-bot foreground activity for user-facing bots (Hub and top-level bots, never sub-bots or batch workers), so the
// taskbar flashes once when a bot actually finishes rather than on internal sub-bot turns, between queued steps or on Stop.
function userBotActivity(agents) {
  const waitingSessions = new Set();
  for (const controller of agents.allControllers()) {
    for (const session of controller.data?.sessions || []) {
      if (session.delegation && !session.delegation.delivered) {
        const target = session.delegation.owner || session.delegation.source;
        if (target) waitingSessions.add(target);
      }
      for (const job of session.delegationQueue || []) {
        if (job && !job.delivered) {
          const target = job.owner || job.source;
          if (target) waitingSessions.add(target);
        }
      }
    }
  }
  const result = [];
  for (const [id, worker] of agents.controllers) {
    if (agents.isMainBot && !agents.isMainBot(worker)) continue;
    const sessions = worker.data?.sessions || [];
    const activeSessions = [];
    const liveSessions = new Set();
    const stoppedSessions = new Set();
    const sessionOutcomes = new Map();
    for (const session of sessions) {
      liveSessions.add(session.id);
      if (sessionStopped(session)) stoppedSessions.add(session.id);
      else sessionOutcomes.set(session.id, sessionOutcome(session));
      const runnableQueue = !session.queuePaused && (
        (session.queue || []).some(message => !message.error && (
          message.agentReply
            ? (!agents.canStartReply || agents.canStartReply(worker, session, message))
            : (!message.waitingAnswer && !(message.step && session.job?.status === 'needs-input'))
        )) ||
        (session.items || []).some(item => item.pendingReply && !item.pendingReply.error &&
          (!agents.canStartReply || agents.canStartReply(worker, session, item.pendingReply)))
      );
      if (worker.busy === session.id || agents.groupRuns?.has(session.id) || session.queueSending ||
          waitingSessions.has(session.id) || runnableQueue) {
        activeSessions.push(session.id);
      }
    }
    if (worker.busy && !activeSessions.includes(worker.busy)) {
      activeSessions.push(worker.busy);
      liveSessions.add(worker.busy);
    }
    const name = typeof agents.agentName === 'function' ? agents.agentName(id) : id;
    result.push({ id, name, activeSessions, liveSessions, stoppedSessions, sessionOutcomes });
  }
  return result;
}

// Mid-turn approval requests across every controller (including sub-bots and background executions).
function pendingApprovals(agents) {
  const result = [];
  for (const controller of agents.allControllers()) {
    if (!controller.requests?.size) continue;
    const botId = controller.agentId || 'main';
    const botName = typeof agents.agentName === 'function' ? agents.agentName(botId) : botId;
    const scope = controller.executionContext ? 'exec' : 'fg';
    for (const [reqId, request] of controller.requests) {
      const reason = typeof request?.params?.reason === 'string' && request.params.reason.trim()
        ? request.params.reason.trim().replace(/\s+/g, ' ').slice(0, 140)
        : 'Waiting for your confirmation to continue.';
      result.push({
        key: `${botId}:${scope}:${reqId}`,
        botId,
        botName,
        title: `${botName} needs approval`,
        body: reason,
      });
    }
  }
  return result;
}

function latestBotMessage(session) {
  const items = session?.items || [];
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item && item.type === 'agentMessage' && !item.liveVoice && !item.internal &&
        typeof item.text === 'string' && item.text.trim()) {
      return item;
    }
  }
  return null;
}

function approvalDetail(request) {
  const reason = typeof request?.params?.reason === 'string'
    ? request.params.reason.trim().replace(/\s+/g, ' ').slice(0, 160)
    : '';
  if (reason) return reason;
  const method = String(request?.method || '');
  if (/commandExecution/.test(method)) {
    const command = typeof request?.params?.command === 'string'
      ? request.params.command.trim().replace(/\s+/g, ' ').slice(0, 120)
      : '';
    return command ? `run a command: ${command}` : 'run a command';
  }
  if (/fileChange/.test(method)) return 'edit files';
  if (/router\/tool/.test(method)) return 'use a tool';
  return 'continue';
}

function sessionApprovals(agents, worker, session) {
  const result = [];
  for (const controller of agents.allControllers?.() || []) {
    if (!controller?.requests?.size) continue;
    const botId = controller.agentId || 'main';
    const botName = typeof agents.agentName === 'function' ? agents.agentName(botId) : botId;
    const scope = controller.executionContext ? 'exec' : 'fg';
    if (controller === worker) {
      for (const [reqId, request] of controller.requests) {
        const reqThreadId = request?.params?.threadId || null;
        if (reqThreadId) {
          if (session.threadId) {
            if (reqThreadId !== session.threadId) continue;
          } else if ((worker.data?.sessions || []).some(other => other && other.id !== session.id && other.threadId === reqThreadId)) {
            continue;
          }
        }
        result.push({ key: `${botId}:${scope}:${reqId}`, botName, detail: approvalDetail(request) });
      }
      continue;
    }
    const linked = (controller.data?.sessions || []).filter(s =>
      s && (
        s.delegation?.source === session.id ||
        s.delegation?.owner === session.id ||
        (s.delegationQueue || []).some(j => j?.source === session.id || j?.owner === session.id)
      )
    );
    if (!linked.length) continue;
    for (const [reqId, request] of controller.requests) {
      const reqThreadId = request?.params?.threadId || null;
      if (reqThreadId && !linked.some(s => !s.threadId || s.threadId === reqThreadId)) continue;
      result.push({ key: `${botId}:${scope}:${reqId}`, botName, detail: approvalDetail(request) });
    }
  }
  return result;
}

function isSessionWorking(agents, worker, session) {
  if (!worker || !session) return false;
  if (worker.busy === session.id) return true;
  if (worker.activeTurns?.has?.(session.id)) return true;
  if (agents?.controllers) {
    const botId = worker.agentId || 'main';
    const entry = userBotActivity(agents).find(item => item.id === botId);
    if (entry?.activeSessions?.includes(session.id)) return true;
  }
  return false;
}

async function dispatchLiveVoiceTask({ agents, worker, sessionId, request, voiceBridge, liveVoice, log }) {
  if (agents?.closing)
    throw new Error('The app is closing.');
  const targetWorker = worker || agents.owner(sessionId);
  if (agents.isSubBot?.(agents.profile?.(targetWorker.agentId)))
    throw new Error('This bot works for the bot that made it; only that bot gives it work.');
  const session = targetWorker.session(sessionId);
  if (!session || session.archived)
    throw new Error('Choose an active chat.');
  agents.sync?.(targetWorker);
  voiceBridge?.noteDispatch(sessionId);

  let status = 'pending';
  let outcome;
  let failure;
  let returned = false;
  const sendPromise = Promise.resolve(targetWorker.send({ id: sessionId, text: request, task: 'on', spoken: true }));
  const settled = sendPromise.then(
    result => {
      status = 'fulfilled';
      outcome = result;
      if (returned) voiceBridge?.sync();
    },
    error => {
      status = 'rejected';
      failure = error;
      if (!returned) return;
      log?.warn('Live voice task failed', { sessionId, message: String(error?.message || error).slice(0, 300) });
      voiceBridge?.sync();
      const activeId = liveVoice?.activeSessionId !== undefined
        ? liveVoice.activeSessionId
        : (liveVoice?.session && !liveVoice.session.closing ? liveVoice.session.sessionId : null);
      if (session.status !== 'failed' && !session.error && activeId === sessionId) {
        liveVoice?.notifyUpdate?.({
          sessionId,
          kind: 'failed',
          botName: typeof agents.agentName === 'function' ? agents.agentName(targetWorker.agentId) : (targetWorker.agentId || 'Workspace bot'),
          detail: error?.message || 'Task failed.',
        });
      }
    },
  );

  // Race against setImmediate so synchronous/microtask admission rejections and immediate queuing settle before returning,
  // while long-running CLI/API turns return promptly so live voice can reply and narrate approvals.
  await new Promise(resolve => {
    const timer = setImmediate(resolve);
    settled.finally(() => { clearImmediate(timer); resolve(); });
  });
  returned = true;
  if (status === 'rejected') throw failure;
  voiceBridge?.sync();
  if (status === 'fulfilled' && outcome?.queued)
    return { ok: true, status: 'queued', summary: 'Queued for the workspace bot.' };
  return { ok: true, status: 'sent', summary: 'Sent to the workspace bot.' };
}

// Bridges active live voice calls with workspace bot completions, failures, needs-input waits, and approval prompts.
function createLiveVoiceBridge({ agents, liveVoice }) {
  let trackedCallKey = null;
  let trackedSessionId = null;
  let wasActive = false;
  let dispatched = false;
  let seenApprovals = new Set();
  let lastReportedItemId = null;
  let lastReportedError = null;

  const activeSessionId = () =>
    (liveVoice?.activeSessionId !== undefined
      ? liveVoice.activeSessionId
      : (liveVoice?.session && !liveVoice.session.closing ? liveVoice.session.sessionId : null)) || null;

  const reset = () => {
    trackedCallKey = null;
    trackedSessionId = null;
    wasActive = false;
    dispatched = false;
    seenApprovals = new Set();
    lastReportedItemId = null;
    lastReportedError = null;
  };

  const resolveSession = sessionId => {
    if (!sessionId) return null;
    try {
      const worker = agents.owner(sessionId);
      const session = worker?.session(sessionId);
      if (!worker || !session || session.archived) return null;
      return { worker, session };
    } catch {
      return null;
    }
  };

  const ensureBaseline = (callKey, sessionId, worker, session) => {
    if (trackedCallKey === callKey && trackedSessionId === sessionId) return;
    trackedCallKey = callKey;
    trackedSessionId = sessionId;
    seenApprovals = new Set(sessionApprovals(agents, worker, session).map(a => a.key));
    lastReportedItemId = latestBotMessage(session)?.id || null;
    lastReportedError = session.error || null;
    wasActive = isSessionWorking(agents, worker, session);
    dispatched = false;
  };

  const noteDispatch = sessionId => {
    const activeId = activeSessionId();
    if (!activeId || activeId !== sessionId) return;
    const target = resolveSession(sessionId);
    if (!target) return;
    const callKey = `${liveVoice?.session?.id || sessionId}:${sessionId}`;
    ensureBaseline(callKey, sessionId, target.worker, target.session);
    dispatched = true;
  };

  const sync = () => {
    const sessionId = activeSessionId();
    if (!sessionId || typeof liveVoice?.notifyUpdate !== 'function') {
      reset();
      return;
    }
    const target = resolveSession(sessionId);
    if (!target) {
      reset();
      return;
    }
    const { worker, session } = target;
    const callKey = `${liveVoice?.session?.id || sessionId}:${sessionId}`;
    ensureBaseline(callKey, sessionId, worker, session);
    const botName = typeof agents.agentName === 'function' ? agents.agentName(worker.agentId) : (worker.agentId || 'Workspace bot');

    // Step A — Approvals
    const currentApprovals = sessionApprovals(agents, worker, session);
    const liveKeys = new Set(currentApprovals.map(a => a.key));
    const freshApprovals = currentApprovals.filter(a => !seenApprovals.has(a.key));
    seenApprovals = liveKeys;
    for (const approval of freshApprovals) {
      liveVoice.notifyUpdate({
        sessionId,
        kind: 'approval',
        botName: approval.botName || botName,
        detail: approval.detail,
      });
    }

    // Step B — Bot turn completion / needs-input / failure
    const active = isSessionWorking(agents, worker, session);
    if (active) {
      wasActive = true;
    } else if (wasActive || dispatched) {
      if (sessionStopped(session)) {
        lastReportedItemId = latestBotMessage(session)?.id || lastReportedItemId;
        wasActive = false;
        dispatched = false;
      } else {
        const outcome = sessionOutcome(session);
        const latest = latestBotMessage(session);
        if (outcome.kind === 'failed') {
          const errKey = session.error || outcome.body;
          if (wasActive || errKey !== lastReportedError) {
            lastReportedError = errKey;
            lastReportedItemId = latest?.id || lastReportedItemId;
            wasActive = false;
            dispatched = false;
            liveVoice.notifyUpdate({ sessionId, kind: 'failed', botName, detail: outcome.body });
          }
        } else if (latest && latest.id !== lastReportedItemId) {
          lastReportedItemId = latest.id;
          lastReportedError = null;
          wasActive = false;
          dispatched = false;
          const kind = outcome.kind === 'needs-input' ? 'needs-input' : 'completed';
          liveVoice.notifyUpdate({ sessionId, kind, botName, text: latest.text });
        } else if (wasActive) {
          wasActive = false;
          dispatched = false;
          if (outcome.kind === 'budget') {
            liveVoice.notifyUpdate({ sessionId, kind: 'failed', botName, detail: outcome.body });
          }
        }
      }
    }
  };

  const onState = () => sync();
  const onVoiceEvent = event => {
    if (event?.type === 'liveState' || event?.type === 'liveFallback') sync();
  };
  agents.on?.('state', onState);
  liveVoice?.on?.('event', onVoiceEvent);

  const dispose = () => {
    if (typeof agents.off === 'function') agents.off('state', onState);
    else agents.removeListener?.('state', onState);
    if (typeof liveVoice?.off === 'function') liveVoice.off('event', onVoiceEvent);
    else liveVoice?.removeListener?.('event', onVoiceEvent);
    reset();
  };

  return { sync, noteDispatch, dispose };
}

class RunnerWindow {
  constructor({ app, window, Tray, Menu, Notification = null, icon, isQuitting, quit, status = () => 'Ready', onError = () => {}, settingsFile,
    bots = () => [], botActivity = null, pendingApprovals = null, workingIcon = null, openSettings = () => {}, openBot = () => {} }) {
    Object.assign(this, { app, window, Menu, Notification, icon, isQuitting, quit, status, onError, bots, botActivity, pendingApprovals, workingIcon, openSettings, openBot });
    this.settingsFile = settingsFile;
    this.onExit = 'tray';
    this.notifications = false;
    this.activeBots = new Map();
    this.flashing = false;
    this.seenApprovals = new Set();
    this.approvalsInitialized = false;
    this.activeNotifications = new Set();
    if (settingsFile) {
      try {
        const saved = JSON.parse(fs.readFileSync(settingsFile, 'utf8'));
        if (['close', 'tray'].includes(saved.onExit)) this.onExit = saved.onExit;
        if (typeof saved.notifications === 'boolean') this.notifications = saved.notifications;
      } catch (error) {
        if (error.code !== 'ENOENT') onError(error);
      }
    }
    this.tray = new Tray(icon);
    this.tray.on('click', () => this.show());
    window.on('focus', () => { this.clearFlash(); this.clearNotifications(); });
    window.on('hide', () => this.clearFlash());
    window.on('close', event => {
      if (isQuitting()) return;
      event.preventDefault();
      if (this.onExit === 'close') quit();
      else window.hide();
    });
    window.webContents.on('render-process-gone', () => { this.rendererGone = true; });
    this.refresh();
  }

  saveSettings() {
    if (!this.settingsFile) return;
    fs.writeFileSync(this.settingsFile + '.tmp', JSON.stringify({ onExit: this.onExit, notifications: this.notifications }));
    fs.renameSync(this.settingsFile + '.tmp', this.settingsFile);
  }

  notificationsSupported() {
    return Boolean(this.Notification && (typeof this.Notification.isSupported !== 'function' || this.Notification.isSupported()));
  }

  flash() {
    if (this.isQuitting() || this.window.isDestroyed()) return false;
    if (this.window.isFocused?.()) return false;
    if (typeof this.window.isVisible === 'function' && !this.window.isVisible() && !this.window.isMinimized?.()) return false;
    if (typeof this.window.flashFrame !== 'function') return false;
    this.flashing = true;
    this.window.flashFrame(true);
    return true;
  }

  clearFlash() {
    if (!this.flashing) return;
    this.flashing = false;
    if (!this.window.isDestroyed() && typeof this.window.flashFrame === 'function') this.window.flashFrame(false);
  }

  notifyDesktop({ title, body, botId = null } = {}) {
    if (!this.notifications || this.isQuitting() || this.window.isDestroyed()) return false;
    if (this.window.isFocused?.()) return false;
    if (!this.notificationsSupported()) return false;
    try {
      const note = new this.Notification({
        title: String(title || 'Phasma Harness').slice(0, 120),
        body: String(body || '').replace(/\s+/g, ' ').trim().slice(0, 200),
        ...(this.icon ? { icon: this.icon } : {}),
      });
      this.activeNotifications.add(note);
      note.once?.('close', () => this.activeNotifications.delete(note));
      note.on?.('click', () => {
        this.activeNotifications.delete(note);
        this.show();
        if (botId) this.openBot(botId);
      });
      note.show();
      return true;
    } catch (error) {
      this.onError(error);
      return false;
    }
  }

  clearNotifications() {
    for (const note of [...this.activeNotifications]) {
      this.activeNotifications.delete(note);
      try { note.close?.(); } catch { /* OS may already have dismissed it */ }
    }
  }

  notifyApproval({ title = 'Approval needed', body = 'Waiting for your confirmation.', botId = null } = {}) {
    if (!this.notifications) return false;
    const flashed = this.flash();
    const notified = this.notifyDesktop({ title, body, botId });
    return flashed || notified;
  }

  trackDone(bots) {
    const entries = this.botActivity
      ? this.botActivity()
      : bots.map(bot => ({ id: bot.id, name: bot.name || bot.id, activeSessions: bot.working ? [bot.id] : [], liveSessions: new Set([bot.id]), stoppedSessions: new Set(), sessionOutcomes: new Map() }));
    const present = new Set();
    const finished = [];
    for (const entry of entries) {
      present.add(entry.id);
      const active = entry.activeSessions || [];
      if (active.length) {
        const tracked = this.activeBots.get(entry.id) || new Set();
        for (const sessionId of active) tracked.add(sessionId);
        this.activeBots.set(entry.id, tracked);
      } else if (this.activeBots.has(entry.id)) {
        const previous = this.activeBots.get(entry.id);
        this.activeBots.delete(entry.id);
        for (const sessionId of previous) {
          if (entry.liveSessions.has(sessionId) && !entry.stoppedSessions.has(sessionId)) {
            const outcome = entry.sessionOutcomes?.get(sessionId) || { kind: 'done', body: 'Finished its reply.' };
            finished.push({ id: entry.id, name: entry.name || entry.id, outcome });
            break;
          }
        }
      }
    }
    for (const id of [...this.activeBots.keys()]) if (!present.has(id)) this.activeBots.delete(id);
    if (finished.length) {
      this.flash();
      if (this.notifications) {
        for (const bot of finished) {
          this.notifyDesktop({ title: doneTitle(bot.name, bot.outcome.kind), body: bot.outcome.body, botId: bot.id });
        }
      }
    }
  }

  trackApprovals() {
    if (!this.pendingApprovals) return;
    const current = this.pendingApprovals();
    const live = new Set();
    const fresh = [];
    for (const item of current) {
      live.add(item.key);
      if (!this.seenApprovals.has(item.key)) fresh.push(item);
    }
    this.seenApprovals = live;
    if (this.approvalsInitialized && fresh.length) {
      for (const item of fresh) this.notifyApproval(item);
    }
    this.approvalsInitialized = true;
  }

  show() {
    if (this.isQuitting() || this.window.isDestroyed()) return;
    if (this.rendererGone) { this.rendererGone = false; this.window.reload(); }
    if (this.window.isMinimized()) this.window.restore();
    this.window.show();
    this.window.focus();
  }

  info() {
    return {
      running: true, background: true, onExit: this.onExit, status: this.status(),
      autostart: autostart(this.app),
      notifications: { supported: this.notificationsSupported(), enabled: this.notifications },
    };
  }

  setOnExit(value) {
    if (!['close', 'tray'].includes(value)) throw new Error('Choose Close App or Stay on Tray.');
    const previous = this.onExit;
    this.onExit = value;
    try { this.saveSettings(); }
    catch (error) { this.onExit = previous; throw error; }
    return value;
  }

  setNotifications(enabled) {
    if (typeof enabled !== 'boolean') throw new Error('Choose whether desktop notifications are on or off.');
    const previous = this.notifications;
    this.notifications = enabled;
    try { this.saveSettings(); }
    catch (error) { this.notifications = previous; throw error; }
    if (!enabled) this.clearNotifications();
    return { supported: this.notificationsSupported(), enabled: this.notifications };
  }

  setAutostart(enabled) {
    return autostart(this.app, enabled);
  }

  // Bots lists every bot; a working one gets a green dot beside its name. Start at sign-in lives in Settings.
  refresh(force = false) {
    const status = this.status(), bots = this.bots();
    this.trackDone(bots);
    this.trackApprovals();
    const key = JSON.stringify([status, bots]);
    if (!force && key === this.menuKey) return;
    this.menuKey = key;
    this.tray.setToolTip(`Phasma Harness · ${status}`);
    const open = action => () => { this.show(); action(); };
    this.tray.setContextMenu(this.Menu.buildFromTemplate([
      { label: 'Open Harness', click: () => this.show() },
      { label: 'Settings', click: open(() => this.openSettings()) },
      { label: 'Bots', submenu: bots.length ? bots.map(bot => ({ label: bot.name, click: open(() => this.openBot(bot.id)),
        ...(bot.working ? this.workingIcon ? { icon: this.workingIcon } : { label: `● ${bot.name}` } : {}) }))
        : [{ label: 'No bots', enabled: false }] },
      { type: 'separator' },
      { label: 'Quit Harness', click: this.quit },
    ]));
  }

  dispose() { this.clearFlash(); this.clearNotifications(); this.tray.destroy(); }
}

module.exports = { createRunner, createLiveVoiceBridge, dispatchLiveVoiceTask, hasPendingWork, updateBlockedReason, RunnerWindow, userBotActivity, pendingApprovals, autostart, loginOptions, backupStores };
