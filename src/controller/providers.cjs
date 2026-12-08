'use strict';
// Providers, model catalog and routing models: which workers exist, which are usable, and usage limits.
// These are Controller methods (see ../controller.cjs); `this` is the Controller.
const { randomUUID } = require('node:crypto');
const { validateModel, validateProvider } = require('../providers/providers.cjs');
const { capabilities } = require('../providers/capabilities.cjs');
const { EFFORTS: CLAUDE_EFFORTS } = require('../providers/claude.cjs');
const { NATIVE_CLI_INFO } = require('../providers/native-cli.cjs');
const { codexWindowReset } = require('../providers/limits.cjs');
const { PRESETS, ROUTER_PRESETS } = require('../routing/router.cjs');
const { capCatalog, EFFORT_ORDER } = require('../routing/effort-cap.cjs');
// "use higher effort", "more effort", "max effort", "effort to high", "use xhigh effort".
const EFFORT_WORDS = '(low|medium|high|xhigh|max(?:imum)?|higher|highest|more|bigger|stronger|extra)';
function askedEffort(text) {
  if (typeof text !== 'string') return null;
  const match = text.match(new RegExp(`\\b${EFFORT_WORDS}\\s+(?:reasoning\\s+)?effort\\b`, 'i')) ||
    text.match(new RegExp(`\\beffort\\s+(?:to\\s+|at\\s+|on\\s+)?${EFFORT_WORDS}\\b`, 'i'));
  if (!match) return null;
  const word = match[1].toLowerCase();
  return ['low', 'medium', 'high', 'xhigh'].includes(word) ? word : 'top';
}
const { parseAutoEffort, effortVariants, hasSeparateEffort } = require('../../ui/agent-state.js');
const { DEFAULT_ROUTER, LEGACY_CLAUDE_ROUTERS, PROVIDER_NAMES, cheapRouter } = require('./shared.cjs');

module.exports = {
  async withProviderConnection(id, action) {
    this.connectingProviders.set(id, (this.connectingProviders.get(id) || 0) + 1);
    this.changed();
    try { return await action(); }
    finally {
      const remaining = this.connectingProviders.get(id) - 1;
      if (remaining) this.connectingProviders.set(id, remaining);
      else this.connectingProviders.delete(id);
      this.changed();
    }
  },

  async loginChatGPT(open) {
    if (this.chatgptLoginPending) throw new Error('Complete the ChatGPT sign-in already open in your browser.');
    this.chatgptLoginPending = true;
    this.changed();
    try {
      await this.ensureCodexClient();
      const login = await this.client.call('account/login/start', { type: 'chatgpt' });
      const url = new URL(login.authUrl);
      if (url.protocol !== 'https:') throw new Error('Unexpected login URL.');
      await open(url.href);
      return { started: true };
    } catch (error) {
      this.chatgptLoginPending = false;
      this.changed();
      throw error;
    }
  },

  // A saved provider choice always wins; only the plug (setProviderEnabled) changes it.
  // Without one (first run, or a store from before this setting), record what is in use now:
  // a provider whose CLI is signed in starts enabled. A provider whose state is unknown this run
  // (CLI failed to start or its status could not be read) is left unset and recorded on a later run.
  recordProviderDefaults() {
    const settings = this.data.settings;
    let changed = false;
    const record = (key, known, signedIn) => {
      if (typeof settings[key] === 'boolean' || !known) return;
      settings[key] = !!signedIn; changed = true;
    };
    record('chatgptEnabled', !!this.codex?.connected && typeof this.codex.signedIn === 'boolean', this.codex?.signedIn);
    record('claudeEnabled', this.claude.status.installed === false || !this.claude.status.error, this.claude.status.loggedIn);
    record('cursorEnabled', this.cursor.status.installed === false || !this.cursor.status.error, this.cursor.status.loggedIn);
    if (changed) this.save();
  },

  // Codex is optional: a missing CLI leaves Claude/Cursor usable.
  async connectCodex() {
    return this.withProviderConnection('codex', async () => {
      try {
        await this.client.start();
        if (this.agents?.closing) { this.client.close(); return; }
        this.codexDeferred = false;
        this.codexClientStarted = true;
        this.codex = { installed: true, connected: true };
      } catch (error) {
        this.codexDeferred = false;
        this.codexClientStarted = false;
        this.codex = { installed: error.code !== 'ENOENT', connected: false, error: error.message };
      }
      await this.refreshAccount();
    });
  },

  // Non-Hub bots inherit Hub's Codex account/models at startup and lazy-start their own app-server only on a Codex turn
  // or sandboxed check, avoiding a thundering herd of dozens of codex.exe processes at launch.
  copyCodexFrom(shared) {
    const prevAccount = this.account;
    this.codex = { ...shared.codex };
    const nextAccount = shared.account ? { ...shared.account } : null;
    if (JSON.stringify(prevAccount) !== JSON.stringify(nextAccount)) this.smartRouter.close?.();
    this.account = nextAccount;
    this.models = shared.models || [];
    this.codexCapabilities = shared.codexCapabilities ? { ...shared.codexCapabilities } : null;
    if (shared.client?.version) this.client.version = shared.client.version;
    this.codexDeferred = !!shared.codex?.connected && !this.codexClientStarted;
    this.syncProviderState();
  },

  async ensureCodexClient() {
    if (!this.codexDeferred) return;
    if (this.codexClientStarting) return this.codexClientStarting;
    this.codexClientStarting = (async () => {
      await this.client.start();
      if (this.agents?.closing) { this.client.close(); return; }
      this.codexDeferred = false;
      this.codexClientStarted = true;
      this.codex = { ...this.codex, installed: true, connected: true };
      delete this.codex.error;
    })().catch(error => {
      this.codexDeferred = false;
      this.codexClientStarted = false;
      this.codex = { installed: error.code !== 'ENOENT', connected: false, error: error.message };
      this.account = null; this.models = []; this.codexCapabilities = null;
      this.syncProviderState();
      throw error;
    }).finally(() => { this.codexClientStarting = null; });
    return this.codexClientStarting;
  },

  cliInstalled(id) {
    if (id === 'codex')
      return this.codex.installed === true;
    if (id === 'claude-cli')
      return this.claude.status.installed === true;
    if (id === 'cursor-cli')
      return this.cursor.status.installed === true;

    return this.nativeCLIs.get(id)?.status.installed === true;
  },

  // Installed CLIs with a newer official release. The desktop app sets cliUpdateCheck; without it (tests, headless) nothing runs.
  // Jev names its version only in an answer, so one small test runs whenever it becomes usable: at start, after a key
  // is saved, and when it is switched on. A failure shows in its health like any Jev call.
  checkJev() {
    const jev = this.smartRouter.jev;
    if (!jev?.configured)
      return;

    jev.test()
      .catch(error => this.log.warn('Jev check failed', { error: error.message }))
      .finally(() => this.changed());
  },

  // Several CLIs can install at once, so checks can overlap and finish out of order: only the newest one's answer is
  // shown. Each caller gets its own.
  async refreshCliUpdates() {
    if (!this.cliUpdateCheck)
      return {};

    const ids = Object.keys(require('../providers/install.cjs').INSTALLERS).filter(id => this.cliInstalled(id));
    const check = this.cliUpdateChecks = (this.cliUpdateChecks || 0) + 1;
    const updates = await this.cliUpdateCheck(ids).catch(() => ({}));
    if (check === this.cliUpdateChecks) {
      this.cliUpdates = updates;
      this.changed();
    }
    return updates;
  },

  async refreshAccount() {
    let account = null, models = [], caps = null, featureImageGeneration = null;
    if (this.codex.connected) {
      // A failed Codex load only removes Codex for this refresh; Claude/Cursor stay usable and a later refresh can recover.
      try {
        await this.ensureCodexClient();
        account = (await this.client.call('account/read', { refreshToken: false })).account;
        this.codex.signedIn = !!account;
        // Disconnected in the Harness: the Codex CLI stays signed in, but ChatGPT and its models are not used here.
        if (this.data.settings.chatgptEnabled === false) account = null;
        if (account) {
          const readModels = async () => {
            let cursor = null;
            do {
              const page = await this.client.call('model/list', { limit: 100, includeHidden: true, ...(cursor ? { cursor } : {}) });
              models.push(...(page.data || []));
              cursor = page.nextCursor || null;
            } while (cursor && models.length < 500);
          };
          const readCaps = async () => {
            try { caps = await this.client.call('modelProvider/capabilities/read', {}); }
            catch { caps = null; }
          };
          const readFeatures = async () => {
            try {
              let fCursor = null;
              const features = [];
              do {
                const page = await this.client.call('experimentalFeature/list', { limit: 200, ...(fCursor ? { cursor: fCursor } : {}) });
                if (!Array.isArray(page?.data)) break;
                features.push(...page.data);
                fCursor = page.nextCursor || null;
              } while (fCursor && features.length < 500);
              const imgFeat = features.find(f => f?.name === 'image_generation');
              if (imgFeat && typeof imgFeat.enabled === 'boolean') featureImageGeneration = imgFeat.enabled;
            } catch { featureImageGeneration = null; }
          };
          const readRateLimits = async () => {
            if (account?.type !== 'chatgpt') return;
            try { this.codexUsage((await this.client.call('account/rateLimits/read', { excludeResetCreditDetails: true })).rateLimits); }
            catch { /* usage is informational */ }
          };
          await Promise.all([readModels(), readCaps(), readFeatures(), readRateLimits()]);
        }
        delete this.codex.error;
      } catch (error) {
        account = null; models = []; caps = null; featureImageGeneration = null; this.codex.error = error.message;
        this.log.warn('Codex account or model load failed; Codex models are unavailable until the next refresh', { message: error.message });
      }
    } else if (this.codex) this.codex.signedIn = false;
    this.codexCapabilities = this.codex.connected && account && caps && typeof caps === 'object'
      ? {
          imageGeneration: caps.imageGeneration === true,
          namespaceTools: caps.namespaceTools !== false,
          featureImageGeneration,
          webSearch: caps.webSearch === true,
        }
      : null;
    const nextAccount = account ? { type: account.type, plan: account.planType, email: account.email || null } : null;
    if (JSON.stringify(this.account) !== JSON.stringify(nextAccount)) this.smartRouter.close?.();
    this.account = nextAccount;
    this.models = models;
    this.syncProviderState();
  },

  // Recomputes local provider availability and router fallback without running Codex RPCs or CLI checks.
  syncProviderState({ emit = true } = {}) {
    if (this.data.settings.chatgptEnabled === false) {
      if (this.account) this.smartRouter.close?.();
      this.account = null;
      this.models = [];
      this.codexCapabilities = null;
    }
    this.connection = this.account || this.catalog().some(p => p.provider !== 'codex' && this.available(p)) ? 'ready' : 'signed-out';
    this.error = this.connection === 'ready' ? null
      : this.codex?.connected ? this.codex.error || 'Connect ChatGPT or enable an API provider in Settings.'
        : 'No provider is connected. Install or connect one in Settings → Providers.';
    this.adoptRouter();
    if (emit) this.changed();
  },

  // Disconnect only stops the Harness from using a provider. The CLI logins are shared with Codex CLI, Claude Code
  // and Cursor outside the Harness, so they are never signed out from here.
  setProviderEnabled(id, enabled) {
    if (this.busy) throw new Error('Stop the current turn before changing providers.');
    const key = { codex: 'chatgptEnabled', 'claude-cli': 'claudeEnabled', 'cursor-cli': 'cursorEnabled' }[id] || NATIVE_CLI_INFO[id]?.setting;
    if (!key || typeof enabled !== 'boolean') throw new Error('Unknown provider.');
    this.data.settings[key] = enabled;
  },

  // Without ChatGPT, fall back to an available router instead of keeping an unusable Codex one.
  adoptRouter() {
    if (this.account || this.connection !== 'ready' || this.routerChoices().some(p => p.id === this.data.settings.routerPreset && this.available(p))) return;
    const router = cheapRouter(this.routerChoices().filter(p => this.available(p)));
    if (router) this.data.settings.routerPreset = router.id;
  },

  catalog() {
    return [...this.codexWorkers(), ...this.claudeWorkers(), ...this.nativeWorkers(), ...this.providerWorkers()].sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id));
  },

  nativeWorkers() {
    const disabled = new Set(this.data.settings.disabledModels || []);
    return [...this.nativeCLIs].flatMap(([id, backend]) => backend.models.flatMap(model =>
      (model.efforts?.length ? model.efforts : [null]).map(effort => ({ ...model, baseId: model.id,
        id: effort ? `${model.id}:${effort}` : model.id, effort,
        label: effort ? `${model.label} · ${effort}` : model.label,
        enabled: !!this.data.settings[NATIVE_CLI_INFO[id].setting] && !disabled.has(model.id),
      }))));
  },

  // Enabled provider models. A Cursor model whose reasoning levels Cursor reports becomes one worker per level
  // (cursor-cli:<model>:<level>), like Codex and Claude; enabling stays per model (its saved entry).
  // Every Cursor model counts as able to see images (user, 2026-10-31): Cursor's list does not say which models take
  // them, so saved entries all held the default false, while the CLI advertises image prompts and the adapter refuses
  // images when it does not (cursor.cjs).
  providerWorkers() {
    return (this.data.settings.providerModels || []).flatMap(saved => {
      if (saved.provider !== 'cursor-cli') return [{ ...saved, images: true }];
      const entry = { ...saved, images: true };
      const found = (this.cursor.models || []).find(m => m.id === entry.model);
      const base = entry.parameterized || found?.parameterized ? { ...entry, parameterized: true, parameters: entry.cursorParameters || [] } : entry;
      // Before Cursor discovery loads a model's parameters, its effort support is unknown (not known-empty).
      const plain = !found?.efforts?.length ? [found ? base : { ...base, effortsUnknown: true }] : found.efforts.map((effort, i) => ({ ...base, baseId: entry.id, id: `cursor-cli:${found.id}:${effort}`,
        effort, effortOption: found.effortOption, preferred: effort === entry.cursorEffort,
        label: `${entry.label} · ${found.effortNames?.[effort] || effort}`, modelLabel: entry.label, rank: entry.rank + i / 100 }));
      // Where Cursor offers fast mode it is on by default (the user, 2026-11-06), and every model selection can turn it off:
      // the model is listed again without it (grok-4.7+nofast, "Grok 4.7 · Fast off"), which cursor.cjs runs as the model
      // with fast=false. That entry is enabled with its model and listed after it, so old saved IDs resolve to fast mode.
      const offered = ['true', 'false'].every(value => found?.parameters?.fast?.includes(value));
      if (!offered) return plain;
      const fast = (p, value) => [...(p.parameters || []).filter(q => q?.id !== 'fast'), { id: 'fast', value }];
      return [...plain.map(p => ({ ...p, parameters: fast(p, 'true') })),
        ...plain.map(p => ({ ...p, id: `cursor-cli:${found.id}+nofast:${p.effort || 'default'}`, model: `${found.id}+nofast`, fastOff: true,
          parameters: fast(p, 'false'), aliases: [], baseId: entry.id, rank: p.rank + 0.001, modelLabel: `${entry.label} · Fast off`,
          label: p.effort ? `${entry.label} · Fast off · ${found.effortNames?.[p.effort] || p.effort}` : `${entry.label} · Fast off` }))];
    });
  },

  // Older Cursor entries hold a variant ID from Cursor's old list (grok-4.7[context=256k,reasoning_effort=high,fast=true]);
  // the current list names the base model (grok-4.7) with separate parameters. Once that list is loaded, fold every
  // entry of a listed model into one entry per base model: enabled if any was, keeping the enabled variant's other
  // parameters and level (where the model still accepts them). Old IDs stay as aliases, and saved selections follow.
  migrateCursorEntries() {
    const models = (this.cursor.models || []).filter(m => m.parameterized);
    if (!models.length) return false;
    const settings = this.data.settings, groups = new Map(), result = [];
    for (const entry of settings.providerModels || []) {
      const found = entry.provider === 'cursor-cli' && models.find(m => m.id === String(entry.model).split('[')[0]);
      if (!found) { result.push(entry); continue; }
      if (!groups.has(found.id)) { groups.set(found.id, { found, entries: [] }); result.push(found.id); }
      groups.get(found.id).entries.push(entry);
    }
    let changed = false;
    const renamed = new Map();
    const merge = ({ found, entries }) => {
      const id = `cursor-cli:${found.id}:default`;
      const enabled = entries.filter(e => e.enabled !== false);
      const source = enabled.find(e => String(e.model).includes('[')) || enabled[0] || entries[0];
      const saved = (/\[(.*)\]$/.exec(source.model)?.[1] || '').split(',').map(pair => pair.split('='))
        .filter(([key, value]) => key && value !== undefined).map(([key, value]) => ({ id: key.trim(), value: value.trim() }))
        .filter(p => found.parameters?.[p.id]?.includes(p.value));
      const parameters = saved.length ? saved.filter(p => p.id !== found.effortOption) : (source.cursorParameters || []);
      const cursorEffort = saved.find(p => p.id === found.effortOption)?.value ?? source.cursorEffort;
      const aliases = [...new Set(entries.flatMap(e => [e.id, ...(e.aliases || [])]))].filter(a => a !== id);
      const merged = { ...(entries.find(e => e.model === found.id) || source), id, model: found.id, label: found.label, enabled: enabled.length > 0,
        parameterized: true, cursorParameters: parameters, ...(cursorEffort ? { cursorEffort } : {}), ...(aliases.length ? { aliases } : {}) };
      if (entries.length !== 1 || JSON.stringify(entries[0]) !== JSON.stringify(merged)) changed = true;
      for (const e of entries) if (e.id !== id) renamed.set(e.id, { merged, found });
      return merged;
    };
    settings.providerModels = result.map(item => typeof item === 'string' ? merge(groups.get(item)) : item);
    for (const key of ['mode', 'routerPreset']) {
      const hit = renamed.get(settings[key]);
      if (!hit) continue;
      const { merged, found } = hit;
      const effort = found.efforts?.includes(merged.cursorEffort) ? merged.cursorEffort : found.efforts?.includes('medium') ? 'medium' : found.efforts?.[0];
      settings[key] = effort ? `cursor-cli:${found.id}:${effort}` : merged.id;
      changed = true;
    }
    if (changed) this.save();
    return changed;
  },

  // Load Cursor's model list, then fold older saved entries into it.
  async discoverCursor() {
    const models = await this.cursor.discover();
    if (this.migrateCursorEntries()) this.loaded.clear();
    this.changed();
    return models;
  },

  // Like Codex: one worker per Claude model and supported effort (claude-cli:<model>:<effort>), so the router picks
  // the effort per task. A model without effort levels keeps one entry, claude-cli:<model>. Enabling is per model.
  claudeWorkers() {
    const disabled = new Set(this.data.settings.disabledModels || []);
    return this.claude.models.flatMap(p => {
      const enabled = !!this.data.settings.claudeEnabled && !disabled.has(p.id);
      const efforts = p.efforts?.length ? p.efforts : [null];
      return efforts.map(effort => ({
        ...p, baseId: p.id, id: effort ? `${p.id}:${effort}` : p.id, effort, enabled,
        label: effort ? `${p.label} · ${effort}` : p.label,
        rank: (Number.isFinite(p.rank) ? p.rank : 35) + (effort ? CLAUDE_EFFORTS.indexOf(effort) : 0),
      }));
    });
  },

  codexWorkers() {
    const models = this.models || [];
    const efforts = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
    const hasExplicit = Array.isArray(this.data.settings.disabledCodexModels);
    const disabled = new Set(this.data.settings.disabledCodexModels || []);
    // Default-on: existing worker models. Other discovered models require opt-in.
    const defaults = new Set(PRESETS.map(p => p.model));
    return models.flatMap((entry, index) => {
      const supported = (entry.supportedReasoningEfforts || []).map(e => e.reasoningEffort);
      const usable = efforts.filter(e => supported.includes(e));
      const list = usable.length ? usable : [null];
      const enabled = hasExplicit ? !disabled.has(entry.model) : defaults.has(entry.model);
      return list.map(effort => ({
        id: `codex:${entry.model}:${effort || 'default'}`,
        provider: 'codex',
        model: entry.model,
        effort,
        label: effort ? `${entry.model} · ${effort}` : entry.model,
        description: `Codex model ${entry.model}${effort ? ` at ${effort} reasoning effort` : ''}.`,
        rank: 20 + index * 10 + (effort ? efforts.indexOf(effort) : 0),
        enabled,
        worker: true,
        router: true,
        images: Array.isArray(entry.inputModalities) ? entry.inputModalities.includes('image') : true,
      }));
    });
  },

  resolveWorker(id) {
    if (!id || id === 'auto') return null;
    // Auto effort: the model at its preferred level, else medium, else its lowest (the effort used without a router).
    const auto = parseAutoEffort(id);
    if (auto) {
      const variants = this.catalog().filter(p => p.worker && (p.provider || 'codex') === auto.provider && p.model === auto.model);
      const usable = variants.filter(p => this.available(p));
      const pool = usable.length ? usable : variants;
      return pool.find(p => p.preferred) || pool.find(p => p.effort === 'medium') || pool[0] || null;
    }
    const direct = this.catalog().find(p => p.id === id && p.worker);
    if (direct) return direct;
    // An ID saved before efforts were per worker (claude-cli:<model>, cursor-cli:<model>:default, or an older Cursor
    // variant ID kept as an alias): that model at its saved level, else medium, else its lowest.
    const variants = this.catalog().filter(p => p.worker && (p.baseId === id || p.aliases?.includes(id)));
    if (variants.length) return variants.find(p => p.preferred) || variants.find(p => p.effort === 'medium') || variants[0];
    const legacy = [...PRESETS, ...ROUTER_PRESETS].find(p => p.id === id);
    if (!legacy) return null;
    const found = this.catalog().find(p => p.provider === 'codex' && p.model === legacy.model && p.effort === legacy.effort);
    return found
      ? { ...found, id: legacy.id, label: legacy.label, description: legacy.description }
      : { ...legacy, provider: 'codex', worker: true, router: false, images: true, enabled: true };
  },

  available(p) {
    if (this.nativeCLIs.has(p.provider)) return p.enabled !== false && !!this.data.settings[NATIVE_CLI_INFO[p.provider].setting] && this.nativeCLIs.get(p.provider).status.loggedIn;
    if (p.provider === 'cursor-cli') return p.enabled !== false && this.data.settings.cursorEnabled !== false && this.cursor.status.loggedIn;
    if (p.provider === 'claude-cli') return p.enabled !== false && !!this.data.settings.claudeEnabled && this.claude.status.loggedIn;
    // API providers run in Harness's own agent loop and need no Codex.
    if (p.provider && p.provider !== 'codex') return p.enabled !== false && !!this.data.settings.providers?.some(v => v.id === p.provider && v.enabled);
    const live = this.models.some(m => m.model === p.model && (!p.effort || m.supportedReasoningEfforts.some(e => e.reasoningEffort === p.effort)));
    if (!live || p.enabled === false) return false;
    if (!this.account) return false;
    if (['free', 'go'].includes(this.account.plan)) return p.model.includes('terra') && (p.effort === 'low' || !p.effort);
    return true;
  },

  supportsImageGeneration(choice) {
    if (!choice) return false;
    const provider = choice.provider || 'codex';
    if (provider === 'codex') {
      if (this.codexCapabilities?.imageGeneration !== true) return false;
      if (this.codexCapabilities?.namespaceTools === false) return false;
      if (this.codexCapabilities?.featureImageGeneration === false) return false;
      if (this.account?.type !== 'chatgpt' || this.account?.plan === 'free') return false;
      const entry = (this.models || []).find(m => m.model === choice.model);
      if (!entry) return false;
      if (Array.isArray(entry.inputModalities) && !entry.inputModalities.includes('image')) return false;
      return true;
    }
    return capabilities(provider).imageGeneration === true;
  },

  activeModelForVisualize(session) {
    const plan = this.planPreset();
    if (plan) return plan;
    const mode = this.isCoordinator?.() && (!this.data.settings.mode || this.data.settings.mode === 'auto')
      ? (this.data.hubMode || this.data.settings.mode)
      : this.data.settings.mode;
    if (mode && mode !== 'auto') return parseAutoEffort(mode) ? this.autoEffortDefault(mode) : this.resolveWorker(mode);
    return this.currentRoute(session);
  },

  imageGenerationModels() {
    const groups = new Map();
    for (const p of this.catalog()) {
      if (!p.worker || !this.available(p) || !this.supportsImageGeneration(p)) continue;
      const key = `${p.provider || 'codex'}|${p.model}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(p);
    }
    const rankProvider = provider => provider === 'codex' ? 0 : provider === 'cursor-cli' ? 1 : provider === 'native:antigravity' ? 2 : 3;
    const result = [];
    for (const variants of groups.values()) {
      const chosen = variants.find(p => p.preferred) || variants.find(p => p.effort === 'medium') || variants.find(p => p.effort === 'low') || variants[0];
      const provider = chosen.provider || 'codex';
      result.push({
        id: chosen.id,
        provider,
        model: chosen.model,
        label: chosen.label,
        modelLabel: chosen.modelLabel || chosen.model,
        effort: chosen.effort || null,
        requiresFullAccess: provider === 'native:antigravity',
        requiresWorkspaceAccess: provider === 'cursor-cli',
      });
    }
    return result.sort((a, b) =>
      rankProvider(a.provider) - rankProvider(b.provider) ||
      a.provider.localeCompare(b.provider) ||
      String(a.modelLabel || a.label).localeCompare(String(b.modelLabel || b.label))
    );
  },

  warmRouter() {
    if (this.connection !== 'ready' || !this.smartRouter.warm || this.planPreset()) return;
    const choice = this.secondaryPick();
    // Quick replies use the Secondary model whatever the router, so a Cursor one is kept ready even while Jev routes.
    if (choice && (this.routingProvider !== 'jev' || choice.provider === 'cursor-cli')) this.smartRouter.warm(choice);
  },

  // Claude IDs come from discovery (claude-cli:<resolved model>), so there is no fixed alias to fall back to.
  // Keep a working router if one is set; otherwise prefer the cheapest Claude tier, Haiku.
  claudeRouterFallback() {
    if (this.routerChoices().some(p => p.id === this.data.settings.routerPreset && this.available(p))) return;
    const router = cheapRouter(this.routerChoices().filter(p => p.provider === 'claude-cli' && this.available(p)));
    if (router) this.data.settings.routerPreset = router.id;
  },

  // The bot's Secondary model (its Edit dialog) does its secondary work: routing its messages when it is the router,
  // checking and revising its replies, finding rules from them, reply suggestions and cold-start summaries. Null while
  // Off, disabled or unavailable; never saved, the chat checker picked before Secondary models stands in (the user's
  // pick), and otherwise there is none: the old router no longer stands in (2026-11-04, the user's choice). At its usage
  // limit there is none either: a model the user picked is never swapped for another provider's (2026-11-04, the
  // user's rule), so routing, checks and the rest skip or run their defaults until the limit clears.
  secondaryPick() {
    const picked = this.secondaryChoice();
    return picked && this.available(picked) && !this.limits.limited(picked.provider || 'codex', picked.model) ? picked : null;
  },

  // The Secondary model the user picked (saved, or never saved: the chat checker picked before Secondary models).
  secondaryChoice() {
    const saved = this.secondarySaved();
    if (saved === 'off') return null;
    return saved ? this.chatScanChoices().find(p => p.id === saved) || null : this.sharedChatScanner();
  },


  // The Secondary model as saved: Off, a model, or null when never saved (a bot gets its own or its creator's, see
  // agents.sync). Never saved: the chat checker picked before Secondary models (secondaryPick).
  secondarySaved() {
    const id = this.data.settings.secondaryModel;
    return id && !['auto', 'inherit'].includes(id) ? id : null;
  },

  // The Secondary model shown for a bot: as saved, else the chat checker picked before Secondary models, else Off.
  secondaryId() {
    return this.secondarySaved() || this.secondaryChoice()?.id || 'off';
  },

  // The router as saved: Off, Jev or the Secondary model (Hub's, saved before per-bot routers, was its routing setting).
  routerKindSaved() {
    return this.data.settings.router || (this.data.settings.routing === 'jev' ? 'jev' : 'secondary');
  },

  // The router that runs: Jev, else the Secondary model, else none. Jev turned off in Providers, or without a saved key,
  // routes with the Secondary model; a Secondary model router with the Secondary model Off (or unavailable) means no
  // router: Auto effort then runs the model's default effort.
  routerKind() {
    const kind = this.routerKindSaved();
    // A Jev call that fails (down, key refused) routes that message with the Secondary model instead (send).
    const jev = kind === 'jev' && this.data.settings.jevEnabled !== false && this.smartRouter.jev?.configured !== false;
    if (jev) return 'jev';
    return kind !== 'off' && this.secondaryPick() ? 'secondary' : 'off';
  },

  // Routing turned off by the user: Router Off, or no router left with the Secondary model saved as Off. An old router
  // that is only unavailable is not this: legacy Auto then still finds another router.
  routerTurnedOff() {
    return this.routerKindSaved() === 'off' || (this.secondarySaved() === 'off' && this.routerKind() === 'off');
  },

  // The model that does a bot's secondary work: its Secondary model; none while that is Off.
  effectiveRouter() {
    return this.secondaryPick();
  },

  // The bot's one model (an Auto effort mode, or a model at a set effort; Hub's current model on legacy Auto) and its
  // efforts within the bot's cap, lowest first.
  ownVariants(mode = this.data.settings.mode) {
    const auto = parseAutoEffort(mode);
    const base = auto || (mode === 'auto' && this.isCoordinator?.() ? this.resolveWorker(this.data.hubMode) : this.resolveWorker(mode));
    if (!base?.model) return [];
    const same = this.catalog().filter(p => p.worker && this.available(p) &&
      (p.provider || 'codex') === (base.provider || 'codex') && p.model === base.model);
    return capCatalog(same, this.data.settings.effortCap).sort((a, b) => EFFORT_ORDER.indexOf(a.effort) - EFFORT_ORDER.indexOf(b.effort));
  },

  // Whether this bot's model has >= 2 separate explicit effort levels in the catalog for Auto stepping.
  // Checks catalogued capability (not transient availability) and treats undiscovered Cursor models as unknown
  // so a temporary disconnect or pre-discovery save never wipes saved Auto.
  canStepEffort(mode = this.data.settings.mode, session = null) {
    const allWorkers = this.catalog().filter(p => p.worker);
    if (!allWorkers.length) return true;
    if (!mode || mode === 'auto') {
      const base = (session?.routes || []).findLast(route => !route.directAnswer && !route.overrideModel && route.model) ||
        (this.isCoordinator?.() ? this.resolveWorker(this.data.hubMode) : null);
      if (!base?.model) return true;
      const matches = allWorkers.filter(p => p.id === base.id ||
        ((p.provider || 'codex') === (base.provider || 'codex') && p.model === base.model));
      if (!matches.length || matches.some(p => p.effortsUnknown)) return true;
      return effortVariants(allWorkers, base).length >= 2;
    }
    return hasSeparateEffort(allWorkers, mode);
  },

  // Auto effort without a router: the model's preferred effort, else medium, else its highest, within the bot's cap.
  autoEffortDefault(mode) {
    const variants = this.ownVariants(mode);
    return variants.find(p => p.preferred) || variants.find(p => p.effort === 'medium') || variants.at(-1) || this.resolveWorker(mode);
  },

  // An effort the user asked for in their message ("use higher effort", "use high effort"), on the model the bot runs:
  // a named level runs that level, never above the cap; "higher", "more", "max" or "highest" runs the highest within the
  // cap (the user's pick, 2026-11-04). The router is not asked, and a continuing task moves to it too. Null otherwise.
  // Hub reads its messages this way; a bot's Secondary model reads them instead (controller/direct-answer.cjs).
  requestedEffort(text, mode, session, { more = false } = {}) {
    const asked = askedEffort(text);
    // more: only "higher", "more", "max" (Hub, whose messages name efforts for the workers it starts).
    if (!asked || (more && asked !== 'top')) return null;
    return this.effortVariant(asked, mode, session);
  },

  // The bot's model at the effort asked for ('low' … 'xhigh', or 'top': the highest within the cap), or null.
  effortVariant(asked, mode, session) {
    const last = (session?.routes || []).findLast(route => !route.directAnswer && !route.overrideModel && route.model);
    const auto = parseAutoEffort(mode);
    const base = auto || (mode === 'auto' ? last : this.resolveWorker(mode));
    if (!base?.model) return null;
    const variants = this.ownVariants(auto ? mode : `autoeffort:${base.provider || 'codex'}:${base.model}`).filter(p => p.effort);
    if (!variants.length) return null;
    if (asked === 'top') return variants.at(-1);
    return variants.find(p => p.effort === asked) ||
      variants.filter(p => EFFORT_ORDER.indexOf(p.effort) <= EFFORT_ORDER.indexOf(asked)).at(-1) ||
      variants[0];
  },

  // Auto Advisor and Workers (2026-11-20, the user): the bot's model one effort above (step 1) or below (step -1) the
  // effort `route` ran at, within the bot's cap; the same effort when there is none further. An unknown effort takes the
  // highest (advisor) or lowest (workers). Null without a model or when the model has fewer than 2 separate effort levels.
  stepEffort(route, step) {
    if (!route?.model) return null;
    const allWorkers = this.catalog().filter(p => p.worker);
    if (allWorkers.length && effortVariants(allWorkers, route).length < 2) return null;
    const variants = this.ownVariants(`autoeffort:${route.provider || 'codex'}:${route.model}`).filter(p => p.effort);
    if (!allWorkers.length && variants.length < 2) return null;
    if (!variants.length) return null;
    const at = variants.findIndex(p => p.effort === route.effort);
    return variants[at < 0 ? (step > 0 ? variants.length - 1 : 0) : Math.min(variants.length - 1, Math.max(0, at + step))];
  },

  // The model and effort a chat runs at now: its last worker turn, else the bot's set model, else its Auto effort default.
  currentRoute(session) {
    const mode = this.data.settings.mode;
    return (session?.routes || []).findLast(route => !route.directAnswer && !route.overrideModel && route.model) ||
      (parseAutoEffort(mode) ? this.autoEffortDefault(mode) : this.resolveWorker(mode)) || null;
  },

  // Escalation: the bot's model at its highest effort within its cap, when that is higher than `route`'s. Without
  // `route` (rule writer / default Dream model), returns the bot's model at its highest effort (or its only preset for
  // models without separate effort levels). None while its provider is at a usage limit.
  higherEffort(route) {
    const variants = this.ownVariants(route ? `autoeffort:${route.provider || 'codex'}:${route.model}` : undefined);
    const top = variants.at(-1);
    if (!top || this.limits.limited(top.provider || 'codex', top.model)) return null;
    if (!route) return top;
    return top.effort && route.effort && EFFORT_ORDER.indexOf(top.effort) > EFFORT_ORDER.indexOf(route.effort) ? top : null;
  },

  // The workers Auto routes among: enabled, within the effort cap, image-capable for images, and without those of a
  // provider at its usage limit while another provider can take the message.
  autoCatalog(images = [], mode = null) {
    // Auto effort: only that model's efforts. Images do not filter it out: its one model runs, and a text-only one is
    // refused after routing unless Jev image assist describes the images (send), as with its router off.
    const auto = parseAutoEffort(mode);
    const all = this.catalog().filter(p => p.worker && this.available(p) && (!images.length || p.images || auto));
    const pool = auto ? all.filter(p => (p.provider || 'codex') === auto.provider && p.model === auto.model) : all;
    const usable = capCatalog(pool, this.data.settings.effortCap);
    const unlimited = usable.filter(p => !this.limits.limited(p.provider || 'codex', p.model));
    return unlimited.length ? unlimited : usable;
  },

  // After a worker turn: a success clears the provider's limit; a usage limit is recorded, and the same Auto message is
  // queued once more so the router picks another provider. Manual selections, repeats and non-Auto turns only report it.
  // A Stop (which pauses the queue) or a paused queue is never overridden by the retry.
  providerOutcome(session, provider, model, messageId, outcome) {
    provider ||= 'codex';
    const last = this.lastSends.get(session.id);
    if (outcome.status === 'completed') {
      // Only a limit that covers the model that just worked is lifted (a Claude Opus limit survives a Sonnet turn).
      if (this.limits.limited(provider, model)) { this.limits.clear(provider, model); this.save(); this.changed(); }
      if (last?.clientId === messageId) this.lastSends.delete(session.id);
      return;
    }
    if (!outcome.limit) return;
    const entry = this.limits.mark(provider, outcome.limit);
    this.log.warn('Usage limit', { provider, family: entry?.family || null, until: entry?.until, reason: String(outcome.limit.reason || '').slice(0, 200) });
    const family = entry?.family ? ` ${entry.family[0].toUpperCase()}${entry.family.slice(1)}` : '';
    const name = (PROVIDER_NAMES[provider] || this.data.settings.providers?.find(p => p.id === provider)?.name || provider) + family;
    const until = entry?.known ? ` until ${new Date(entry.until).toLocaleString()}` : '';
    const route = session.routes.find(route => route.messageId === messageId);
    const direct = this.agents && (session.tasks || []).find(task => task.foreground &&
      (task.messageId === messageId || task.budgetId === route?.budget?.budgetId));
    if (direct) {
      direct.budgetPaused = true; direct.resumeJobId ||= randomUUID();
      if (!direct.inputImages) direct.inputImages = (session.items.find(item => (item.clientId || item.id) === direct.messageId)?.content || [])
        .filter(part => part.type === 'image').map(part => part.url);
      const budget = this.agents.budgets.forJob(direct);
      if (budget?.state === 'active') this.agents.budgets.pause(budget, `${name} reached its usage limit${until}. Review the original task before continuing.`);
      session.queuePaused = true; session.error = `${name} reached its usage limit${until}. The tracked task is paused for review.`;
      this.lastSends.delete(session.id); this.save(); this.changed(); return;
    }
    if ((session.delegation && !session.delegation.delivered) || last?.agentReply) {
      session.queuePaused = true;
      session.error = `${name} reached its usage limit${until}. Background work is paused for review.`;
      if (session.delegation && !session.delegation.delivered) {
        session.delegation.state = 'interrupted';
        session.delegation.error = session.error;
        // The job continues by itself once this limit has passed (agents.pump); its Claude session link is kept.
        session.delegation.limitResume = { provider, model: model || null };
      } else session.limitResume = { provider, model: model || null }; // its queued reports run again once the limit passes (agents.pump)
      this.lastSends.delete(session.id);
      this.save(); this.changed(); return;
    }
    const retry = last && last.clientId === messageId && !last.failover && !session.queuePaused &&
      this.catalog().some(p => p.worker && this.available(p) && !this.limits.limited(p.provider || 'codex', p.model));
    this.lastSends.delete(session.id);
    if (!retry) {
      session.error = `${name} reached its usage limit${until}. ${outcome.error || ''}`.trim();
      this.save(); this.changed(); return;
    }
    (session.queue ||= []).unshift({ id: randomUUID(), text: last.text, images: last.images, mode: 'auto', task: last.task, failover: true,
      ...(last.fileMessage ? { fileMessage: last.fileMessage } : {}) });
    session.error = null;
    session.notice = `${name} reached its usage limit${until}; sending your message again with another provider.`;
    session.noticeExpiresAt = Date.now() + 10000;
    this.save(); this.changed(); this.settle(session);
  },

  // Codex (ChatGPT) usage windows; a window at 100% marks Codex limited until it resets.
  // A rolling update is merged into the last read only for the same limit bucket (other buckets are per-model quotas).
  // With credits, usage can continue past a full window, so only a failed turn marks the limit then.
  codexUsage(snapshot, merge = false) {
    if (!snapshot || typeof snapshot !== 'object') return;
    const previous = merge ? this.limits.usage.codex || {} : {};
    if (merge && snapshot.limitId && snapshot.limitId !== (previous.limitId || 'codex')) return;
    const pick = key => snapshot[key] ?? previous[key] ?? null;
    const usage = { limitId: pick('limitId'), primary: pick('primary'), secondary: pick('secondary'), credits: pick('credits'), planType: pick('planType'), rateLimitReachedType: pick('rateLimitReachedType') };
    this.limits.setUsage('codex', usage);
    if (usage.credits?.hasCredits || usage.credits?.unlimited) return;
    const reset = codexWindowReset(usage, Date.now());
    if (reset !== undefined) this.limits.mark('codex', { until: reset, reason: 'ChatGPT usage limit reached.' });
  },

  codexLimitReset() {
    const reset = codexWindowReset(this.limits.usage.codex, Date.now());
    return reset ?? null;
  },

  // Before discovery, Claude router IDs were aliases (claude-cli:haiku). Map a saved alias to a discovered model,
  // or back to the default Codex router, so routing does not fail on an ID that no longer exists.
  migrateLegacyRouter() {
    this.migrateClaudeEfforts();
    if (!LEGACY_CLAUDE_ROUTERS.includes(this.data.settings.routerPreset)) return;
    // Keep the family the user chose: the model the CLI alias resolves to, else a discovered model of that family.
    const family = this.data.settings.routerPreset.slice('claude-cli:'.length);
    const claude = this.routerChoices().filter(p => p.provider === 'claude-cli' && this.available(p));
    const named = claude.filter(p => p.model.toLowerCase().includes(family));
    const same = claude.find(p => p.aliases?.includes(family)) || named.find(p => !p.model.endsWith('[1m]')) || named[0];
    if (same) { this.data.settings.routerPreset = same.id; return; }
    this.claudeRouterFallback();
    const preset = this.data.settings.routerPreset;
    if (LEGACY_CLAUDE_ROUTERS.includes(preset) && !this.routerChoices().some(p => p.id === preset)) this.data.settings.routerPreset = DEFAULT_ROUTER;
  },

  // Claude selections saved as claude-cli:<model> before efforts were per worker: the router moves to that model's
  // lowest effort (cheapest), a manual worker selection to the effort chosen earlier in Settings, else medium.
  migrateClaudeEfforts() {
    const settings = this.data.settings;
    if (!this.claude.models.length) return;
    const variants = id => this.catalog().filter(p => p.provider === 'claude-cli' && p.baseId === id && p.id !== id);
    const router = variants(settings.routerPreset);
    if (router.length) settings.routerPreset = router[0].id;
    const mode = variants(settings.mode);
    if (mode.length) {
      const chosen = settings.claudeEfforts?.[mode[0].model];
      settings.mode = (mode.find(p => p.effort === chosen) || mode.find(p => p.effort === 'medium') || mode[0]).id;
    }
    delete settings.claudeEfforts;
  },

  routerChoices() {
    return this.catalog().filter(p => p.router && p.enabled !== false &&
      (['codex', 'claude-cli', 'cursor-cli'].includes(p.provider) || this.nativeCLIs.has(p.provider) ||
        this.data.settings.providers?.some(v => v.id === p.provider && v.enabled)));
  },

  providerSettings(value) {
    if (this.busy) throw new Error('Stop the current turn before changing providers or models.');
    if (value.action === 'provider') {
      const p = validateProvider(value.provider);
      const old = this.data.settings.providers?.find(v => v.id === p.id);
      if (old && old.baseUrl !== p.baseUrl) this.providers?.key(p.id).remove();
      this.data.settings.providers = old ? this.data.settings.providers.map(v => v.id === p.id ? p : v) : [...(this.data.settings.providers || []), p];
    } else if (value.action === 'removeProvider') {
      const provider = (this.data.settings.providers || []).find(p => p.id === value.id);
      if (!provider) throw new Error('Unknown provider.');
      this.providers?.key(provider.id).remove();
      this.data.settings.providers = this.data.settings.providers.filter(p => p.id !== provider.id);
      this.data.settings.providerModels = (this.data.settings.providerModels || []).filter(m => m.provider !== provider.id);
      // Nothing may keep pointing at the removed provider's models (other providers' choices are left alone).
      // An Auto effort mode names its provider after the prefix (autoeffort:<provider>:<model>).
      const settings = this.data.settings, removed = id => String(id || '').startsWith(provider.id + ':') || parseAutoEffort(id)?.provider === provider.id;
      // Hub then picks a model on its next message and moves to Auto effort on it (coordinatorChoice).
      if (removed(settings.mode)) settings.mode = 'auto';
      if (removed(settings.routerPreset))
        settings.routerPreset = cheapRouter(this.routerChoices().filter(p => this.available(p)))?.id || DEFAULT_ROUTER;
    } else if (value.action === 'model' || value.action === 'enableDiscovered') {
      const ranks = this.catalog().map(p => p.rank);
      const nextRank = Math.min(1000, Math.max(0, ...(ranks.length ? ranks : [30])) + 5);
      const draft = value.action === 'enableDiscovered' ? {
        provider: value.provider,
        model: value.model,
        label: (value.label || value.model || '').trim() || value.model,
        description: typeof value.description === 'string' ? value.description : '',
        effort: value.provider === 'cursor-cli' ? '' : (value.effort || ''),
        rank: Number.isFinite(value.rank) ? value.rank : nextRank,
        enabled: true,
        worker: true,
        router: true,
        images: value.images !== false,
      } : value.model;
      const m = validateModel(draft, [{ id: 'codex' }, { id: 'cursor-cli' }, ...(this.data.settings.providers || [])]);
      // A model from Cursor's current list is a base name: it runs with the parameterized model picker.
      if (m.provider === 'cursor-cli' && (this.cursor.models || []).some(c => c.id === m.model && c.parameterized)) m.parameterized = true;
      this.data.settings.providerModels = [...(this.data.settings.providerModels || []).filter(v => v.id !== m.id), m];
    } else if (value.action === 'toggleCodexModel') {
      if (typeof value.model !== 'string' || !value.model.trim() || typeof value.enabled !== 'boolean') throw new Error('Invalid Codex model selection.');
      if (!Array.isArray(this.data.settings.disabledCodexModels)) {
        const defaults = new Set(PRESETS.map(p => p.model));
        this.data.settings.disabledCodexModels = (this.models || []).map(m => m.model).filter(id => !defaults.has(id));
      }
      const disabled = new Set(this.data.settings.disabledCodexModels);
      if (value.enabled) disabled.delete(value.model); else disabled.add(value.model);
      this.data.settings.disabledCodexModels = [...disabled];
    } else if (value.action === 'toggle') {
      const m = this.catalog().find(p => p.id === value.id) || this.catalog().find(p => p.baseId === value.id) || this.routerChoices().find(p => p.id === value.id);
      if (!m || typeof value.enabled !== 'boolean') throw new Error('Invalid model selection.');
      if (m.provider === 'codex' && String(m.id).startsWith('codex:')) {
        return this.providerSettings({ action: 'toggleCodexModel', model: m.model, enabled: value.enabled });
      }
      if (m.provider === 'claude-cli' || this.nativeCLIs.has(m.provider) || ROUTER_PRESETS.some(p => p.id === m.id)) {
        // Claude models are enabled as a whole (all their efforts), like Codex.
        const key = m.baseId || m.id;
        this.data.settings.disabledModels = [...new Set([...(this.data.settings.disabledModels || []).filter(id => id !== key), ...(!value.enabled ? [key] : [])])];
      } else this.data.settings.providerModels.find(p => p.id === (m.baseId || m.id)).enabled = value.enabled;
    } else throw new Error('Unknown provider action.');
    if (this.connection === 'ready' || this.connection === 'signed-out') this.syncProviderState({ emit: false });
    this.loaded.clear(); this.save(); this.changed(); return this.snapshot();
  },

  planPreset(catalog = null) {
    // The plan check first: it is cheap, and every snapshot asks, while building the catalog is not.
    if (!(this.account?.type === 'chatgpt' && ['free', 'go'].includes(this.account.plan))) return null;
    if ((catalog || this.catalog()).some(p => p.enabled && p.worker && p.provider !== 'codex' && this.available(p))) return null;
    const terra = this.resolveWorker('terra-light') || { ...PRESETS.find(p => p.id === 'terra-light'), provider: 'codex', worker: true, images: true };
    return { ...terra, source: 'plan', reason: `Your ${this.account.plan} plan uses Terra light. No model-routing call is needed.` };
  },
};
