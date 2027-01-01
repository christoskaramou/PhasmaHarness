'use strict';
const $ = selector => document.querySelector(selector);
// The chat follows its end (new messages, composer resizes) from its very end until the user scrolls up, by any amount
// (2026-11-12, the user: a 100 px margin snapped small scrolls back), and again once they are back at the end (2 px allows
// sub-pixel rounding). Kept as what the user did, not measured on each render (2026-11-21, the user: at the end, a sent
// message's reply was sometimes not followed): content that grew after the last follow, as a message's image loading, read
// as scrolled up, and nothing followed after that. Growth fires no scroll event, so it never turns this off.
let chatFollowing = true;
const INITIAL_MESSAGE_WINDOW = 80;
const MESSAGE_WINDOW_STEP = 80;
let messageWindow = INITIAL_MESSAGE_WINDOW;
let windowAnchorId = null;
let lastRenderedFirstId = null;
let hiddenMessageCount = 0;
let expandingMessageWindow = false;
let loadOlderButton = null;
{
  const conversation = $('#conversation');
  let height = conversation.clientHeight;
  let width = conversation.clientWidth;
  let lastTop = conversation.scrollTop;
  conversation.addEventListener('scroll', () => {
    const top = conversation.scrollTop;
    if (conversation.clientHeight === height && conversation.clientWidth === width) {
      if (conversation.scrollHeight - top - height < 2) { chatFollowing = true; windowAnchorId = null; }
      else if (top < lastTop) {
        if (chatFollowing && !windowAnchorId && hiddenMessageCount > 0) windowAnchorId = lastRenderedFirstId;
        chatFollowing = false;
      }
    }
    lastTop = top;
    if (top < 160 && !chatFollowing && !expandingMessageWindow && hiddenMessageCount > 0) {
      expandMessageWindow(MESSAGE_WINDOW_STEP);
      lastTop = conversation.scrollTop;
    }
  }, { passive: true });
  new ResizeObserver(() => {
    height = conversation.clientHeight;
    width = conversation.clientWidth;
    if (chatFollowing) conversation.scrollTo({ top: conversation.scrollHeight, behavior: 'instant' });
  }).observe(conversation);
}

// A column is resized at its divider: drag, arrow keys (Shift for bigger steps), Home and End; double-click or Enter resets
// it. `side` is 1 for a column left of its divider and -1 for one right of it.
function columnDivider(handle, column, key, side, maxWidth) {
  const divider = { width: null, describe };
  let drag = null;
  try {
    const saved = Number(localStorage.getItem(key));
    if (Number.isFinite(saved) && saved >= 200 && saved <= 520) divider.width = saved;
  } catch { /* Layout still works when storage is unavailable. */ }
  const size = () => column.getBoundingClientRect().width;
  function set(width) { divider.width = Math.round(Math.max(200, Math.min(maxWidth(), width))); renderSidebarWidth(); }
  function save() {
    try {
      if (divider.width === null) localStorage.removeItem(key);
      else localStorage.setItem(key, String(divider.width));
    } catch { /* Keep the current size even if it cannot be saved. */ }
  }
  function finish(keep) {
    if (!drag) return;
    const { id, saved } = drag; drag = null;
    if (keep) save(); else { divider.width = saved; renderSidebarWidth(); }
    document.body.classList.remove('resizing-sidebar');
    if (handle.hasPointerCapture(id)) handle.releasePointerCapture(id);
  }
  function describe() {
    const width = Math.round(size());
    for (const [name, value] of Object.entries({ valuemin: 200, valuemax: maxWidth(), valuenow: width, valuetext: `${width} pixels` }))
      handle.setAttribute(`aria-${name}`, String(value));
  }
  handle.onpointerdown = event => {
    if (event.button !== 0 || event.isPrimary === false) return;
    event.preventDefault(); handle.focus();
    drag = { id: event.pointerId, x: event.clientX, width: size(), saved: divider.width };
    handle.setPointerCapture(event.pointerId);
    document.body.classList.add('resizing-sidebar');
  };
  handle.onpointermove = event => { if (event.pointerId === drag?.id) set(drag.width + side * (event.clientX - drag.x)); };
  handle.onpointerup = event => { if (event.pointerId === drag?.id) finish(true); };
  handle.onpointercancel = handle.onlostpointercapture = event => { if (event.pointerId === drag?.id) finish(false); };
  handle.ondblclick = () => { divider.width = null; renderSidebarWidth(); save(); };
  handle.onkeydown = event => {
    if (event.key === 'Escape' && drag) { event.preventDefault(); finish(false); return; }
    if (drag) return;
    if (event.key === 'Enter') { event.preventDefault(); handle.ondblclick(); return; }
    const step = side * (event.shiftKey ? 50 : 10);
    const next = { ArrowLeft: size() - step, ArrowRight: size() + step, Home: 200, End: maxWidth() }[event.key];
    if (next === undefined) return;
    event.preventDefault(); set(next); save();
  };
  window.addEventListener('blur', () => finish(false));
  return divider;
}
// Phones show one screen at a time (showPhoneChat, and the same query in ui/style.css).
const phoneLayout = matchMedia('(max-width:720px), (max-height:500px)');
// The Tasks panel is a column right of the chat while the chat keeps its 480px, else it lies over the chat's right side.
const tasksPanel = $('#tasks-panel');
let tasksDocked = false, tasksBesideBrowser = false, tasksWidth = 280, tasksMaxWidth = 520;
try { tasksPanel.hidden = localStorage.getItem('tasksPanel') !== 'open'; } catch { tasksPanel.hidden = true; }
const botDivider = columnDivider($('#sidebar-resizer'), $('#agents-sidebar'), 'sidebarWidth', 1, () => sidebarMaxWidth());
const tasksDivider = columnDivider($('#tasks-resizer'), tasksPanel, 'tasksWidth', -1, () => tasksMaxWidth);
// Keep 480px for the conversation plus the 6px divider, and the Tasks panel's column.
function sidebarMaxWidth(panel = tasksDocked ? tasksWidth : 0) { return Math.max(200, Math.min(520, innerWidth - 486 - panel)); }
function renderSidebarWidth() {
  const sidebar = $('#agents-sidebar');
  if (botDivider.width === null) sidebar.style.removeProperty('width');
  else sidebar.style.width = `${Math.max(200, Math.min(sidebarMaxWidth(0), botDivider.width))}px`;
  const width = Math.round(sidebar.getBoundingClientRect().width);
  document.documentElement.style.setProperty('--sidebar-width', `${width}px`);
  placeTasksPanel(innerWidth - width - 486);
  botDivider.describe(); tasksDivider.describe();
}
// `room`: what the bot list and 480px of chat leave free.
function placeTasksPanel(room) {
  const open = !tasksPanel.hidden, root = document.documentElement.style;
  tasksDocked = open && room >= 200;
  tasksPanel.classList.toggle('overlay', !tasksDocked);
  // 584px: the smallest Session/Files/Changes dialog (560px) and its margins, which moves beside the panel when it fits.
  tasksMaxWidth = Math.max(200, Math.min(520, tasksDocked ? room : innerWidth - 584));
  tasksWidth = Math.min(tasksMaxWidth, tasksDivider.width ?? 280);
  tasksBesideBrowser = open && !phoneLayout.matches && innerWidth >= tasksWidth + 584;
  root.setProperty('--tasks-width', `${tasksWidth}px`);
  root.setProperty('--tasks-column', `${tasksDocked ? tasksWidth : 0}px`);
  root.setProperty('--browser-right', `${tasksBesideBrowser ? tasksWidth + 12 : 12}px`);
  $('#browse-tasks').classList.toggle('active', open);
  $('#browse-tasks').setAttribute('aria-pressed', String(open));
}
window.addEventListener('resize', renderSidebarWidth);
renderSidebarWidth();

// Backend capabilities come from the main process; unknown or missing providers run through Codex.
const CODEX_CAPS = { cli: false, steer: true, compact: true, usage: true, tasks: true };
function providerCaps(provider) {
  const all = state?.providerCapabilities || {};
  if (Object.hasOwn(all, provider) && all[provider]) return all[provider];
  // API providers (ids without a colon) run in Harness's own loop, as on the main process.
  if (typeof provider === 'string' && provider && !provider.includes(':') && all.api) return all.api;
  return all.codex || CODEX_CAPS;
}

// What Send now will actually do for this provider, so the button never claims more than happens.
function sendNowTitle(provider) {
  const caps = providerCaps(provider);
  if (state.coordinator || (!caps.steer && !caps.liveSteer && !caps.liveQueue)) return 'Stop the current turn, then send this message with conversation context';
  if (caps.liveSteer && caps.tasks) return 'Stop the current step and answer this now; background tasks keep running';
  if (caps.steer) return 'Send into the running turn now';
  if (caps.liveSteer && !caps.liveQueue) return 'Cancel the current step, then send this in the same session';
  if (caps.liveSteer) return 'Add this to the running turn now';
  return 'Send to the provider’s own queue; it answers after the current step';
}
const api = { ...window.router,
  settings: values => window.router.settings(values, selectedAgent),
  create: (workspace, access) => window.router.create(workspace, access, selectedAgent),
  stop: (id = selectedId) => id ? window.router.stop(id) : Promise.resolve(),
  answer: (id, answer) => window.router.answer(id, answer, selectedAgent),
  browseWorkspace: (id, action, relative, kind) => window.router.browseWorkspace(id, action, relative, kind, selectedAgent),
  preview: (id, text, mode) => window.router.preview(id, text, mode, selectedAgent),
  openFile: async target => {
    const linked = await window.router.openFile(selectedId, target, selectedAgent);
    if (linked?.path) await showLinkedFile(linked);
  },
  linkImage: target => window.router.linkImage(selectedId, target, selectedAgent),
};
function chatgptDetail(account) {
  if (!account || account.type !== 'chatgpt') return null;
  const plan = (account.plan || '').replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
  if (plan && account.email) return `${plan} as ${account.email}`;
  if (account.email) return account.email;
  return plan || 'connected';
}

function claudeDetail(account) {
  const plan = (account?.subscriptionType || '').replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
  return plan && account?.email ? `${plan} as ${account.email}` : account?.email || plan || account?.authMethod || 'connected';
}

// In use by the Harness: signed in to the CLI and not disconnected here. Disconnecting never signs the CLI out.
const claudeInUse = () => !!state?.claude?.loggedIn && state.claude.enabled !== false;
const cursorInUse = () => !!state?.cursor?.loggedIn && state.cursor.enabled !== false;
const KEPT_SIGNED_IN = 'disconnected';
const PROVIDER_PLUG_ICON = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a6 6 0 0 1-12 0V8z"/></svg>';

// Manual selection: pick a model, then one of the efforts it supports. A worker ID is claude-cli:<model>:<effort>,
// codex:<model>:<effort>, …; variants of one model share provider + model.
const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const PROVIDER_ORDER = ['codex', 'claude-cli', 'cursor-cli', 'native:muse', 'native:antigravity', 'native:deepseek'];
const PROVIDER_TITLES = { codex: 'Codex CLI / ChatGPT', 'claude-cli': 'Claude CLI', 'cursor-cli': 'Cursor CLI' };
const providerTitle = id => PROVIDER_TITLES[id] || state?.nativeCLIs?.[id]?.label || state?.settings?.providers?.find(p => p.id === id)?.name || id;
function presetGroups(presets = state?.presets || []) {
  const groups = new Map();
  for (const p of presets.filter(p => p.available)) {
    const provider = p.provider || 'codex';
    const key = `${provider}|${p.model}`;
    const group = groups.get(key) || { key, provider, variants: [] };
    group.variants.push(p);
    groups.set(key, group);
  }
  for (const group of groups.values()) {
    group.variants.sort((a, b) => EFFORT_ORDER.indexOf(a.effort) - EFFORT_ORDER.indexOf(b.effort));
    const only = group.variants[0];
    group.label = group.variants.length === 1 && !only.effort ? only.label : only.modelLabel || only.model;
  }
  // Grouped by provider (Codex, Claude, Cursor, then API providers by name), models by name within each.
  const rank = g => { const i = PROVIDER_ORDER.indexOf(g.provider); return i < 0 ? PROVIDER_ORDER.length : i; };
  return [...groups.values()].sort((a, b) => rank(a) - rank(b) || providerTitle(a.provider).localeCompare(providerTitle(b.provider))
    || a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: 'base' }));
}
// One section per provider, one entry per model; a model's efforts go in a second picker (fillEfforts).
function groupedOptions(groups) {
  const sections = [];
  for (const g of groups) {
    if (sections.at(-1)?.dataset.provider !== g.provider) {
      const section = document.createElement('optgroup');
      section.label = providerTitle(g.provider);
      section.dataset.provider = g.provider;
      sections.push(section);
    }
    sections.at(-1).append(new Option(g.label, g.key));
  }
  return sections;
}

// The chosen model's efforts, with `id`'s own picked; hidden when the model has one or none.
// `auto`: Auto effort comes first (the bot's router picks the effort per message), chosen for an Auto effort mode and for a
// model just picked.
function fillEfforts(effort, group, id, auto = false) {
  const variants = group?.variants || [];
  const autoOn = auto && variants.length > 1;
  const values = [...(autoOn ? ['auto'] : []), ...variants.map(p => p.effort || '')];
  if ([...effort.options].map(o => o.value).join('|') !== values.join('|'))
    effort.replaceChildren(...(autoOn ? [new Option('Auto effort', 'auto')] : []), ...variants.map(p => new Option(p.effort || 'default', p.effort || '')));
  const own = variants.find(p => p.id === id);
  // A model picked for the first time starts at its picker's preferred effort when it offers one (2026-11-13, the user):
  // workers high, the Secondary model low, the advisor xhigh (data-preferred in index.html). A saved effort stays.
  const preferred = !own && !HarnessAgentState.parseAutoEffort(id) && values.includes(effort.dataset.preferred) ? effort.dataset.preferred : null;
  effort.value = preferred ?? (autoOn && (HarnessAgentState.parseAutoEffort(id) || !own) ? 'auto' : own?.effort || values[0] || '');
  effort.hidden = variants.length < 2;
}
// The model group of a mode: an Auto effort mode's model, or the group holding that preset.
function groupOf(groups, id) {
  const auto = HarnessAgentState.parseAutoEffort(id);
  return auto ? groups.find(g => g.key === `${auto.provider}|${auto.model}`) : groups.find(g => g.variants.some(p => p.id === id));
}

// The composer's model picker, grouped by provider; "Connecting…" until every provider is ready. Returns whether it
// rebuilt.
function renderComposerModels() {
  const preset = $('#preset');
  if (providersConnecting().active)
    return showConnecting(preset);

  preset.disabled = !!readOnlyNote();
  const groups = presetGroups();
  const signature = `${!!state.coordinator}\n` + groups.map(g => `${g.provider}|${providerTitle(g.provider)}|${g.key}|${g.label}`).join('\n');
  if (preset.dataset.signature === signature)
    return false;

  const defaultOption = new Option('Choose a model', '');
  defaultOption.disabled = true;
  preset.replaceChildren(defaultOption, ...groupedOptions(groups));
  preset.dataset.signature = signature;
  return true;
}

function currentMode() {
  // While providers connect the picker shows no models; the saved choice still applies.
  if (providersConnecting().active)
    return state.coordinator && state.settings.mode === 'auto' ? state.hubMode || null : state.settings.mode;

  const group = presetGroups().find(g => g.key === $('#preset').value);
  // No model shown (none offered yet): the saved mode applies; the retired Auto is never sent for a bot.
  if (!group) return null;
  return preferredMode(group);
}
// Hub shows its pinned model; workers retain the Auto choice.
function showMode(id) {
  if (providersConnecting().active) {
    $('#effort').hidden = true;
    refreshLocalModel();
    return;
  }

  const groups = presetGroups();
  if (state.coordinator && id === 'auto') id = state.hubMode;
  const group = groupOf(groups, id);
  $('#preset').value = group ? group.key : '';
  fillEfforts($('#effort'), group, id, true);
  $('#effort').disabled = !!readOnlyNote();
  refreshLocalModel();
}

let localModelKey = '', localModelState = null, localModelChecked = 0, localModelPending = false, localModelAction = false;
function localModelChoice() {
  const auto = HarnessAgentState.parseAutoEffort(currentMode());
  const choice = state?.presets.find(p => p.id === currentMode()) || auto || (currentMode() === 'auto' ? current()?.routes?.findLast(p => !p.directAnswer && !p.overrideModel) : null);
  return choice && state.settings.providers?.some(p => p.id === choice.provider && p.enabled !== false) ? { provider: choice.provider, model: choice.model } : null;
}
function renderLocalModel() {
  const controls = $('#local-model-controls'), button = $('#local-model-toggle'), unload = $('#local-model-unload');
  controls.hidden = !localModelKey || (!localModelPending && !localModelAction && !localModelState?.supported && !localModelState?.error);
  const loaded = localModelState?.loaded;
  button.textContent = localModelAction ? 'Working…' : localModelState?.error ? 'Retry status' : localModelPending && !localModelState ? 'Checking…' : loaded ? '● Loaded' : '○ Load';
  if (localModelAction || (localModelPending && !localModelState))
    button.prepend(spinner());
  button.classList.toggle('loaded', !!loaded);
  button.title = localModelState?.error || (loaded ? `Loaded${localModelState.contextLength ? ` · ${localModelState.contextLength.toLocaleString()} context` : ''}${localModelState.canResize === false ? ' · Context is set on the server' : ''}` : 'Load this model. Sending a message also loads it automatically.');
  button.setAttribute('aria-label', loaded ? button.title : button.textContent);
  button.disabled = localModelAction || localModelPending || !!loaded || !!(state?.anyAgentBusy || state?.busy || localModelState?.busy);
  unload.hidden = !loaded;
  unload.disabled = localModelAction || !!(state?.anyAgentBusy || state?.busy || localModelState?.busy);
  unload.title = 'Unload this model from memory. Downloaded files stay on disk.';
}
async function refreshLocalModel(force = false) {
  if (!api.localModel) return;
  const choice = localModelChoice(), key = choice ? JSON.stringify(choice) : '';
  if (key !== localModelKey) { localModelKey = key; localModelState = null; localModelChecked = 0; localModelPending = false; localModelAction = false; }
  renderLocalModel();
  if (!key || localModelPending || localModelAction || (!force && Date.now() - localModelChecked < 10000)) return;
  localModelPending = true; renderLocalModel();
  try {
    const result = await api.localModel(choice, 'status');
    if (key === localModelKey) localModelState = result;
  } catch (error) { if (key === localModelKey) localModelState = { error: error.message }; }
  finally { if (key === localModelKey) { localModelPending = false; localModelChecked = Date.now(); renderLocalModel(); } }
}
async function changeLocalModel(action) {
  const choice = localModelChoice(), key = localModelKey;
  if (!choice || localModelAction) return;
  if (localModelState?.error) return refreshLocalModel(true);
  localModelAction = true; renderLocalModel();
  try {
    const result = await api.localModel(choice, action);
    if (key === localModelKey) localModelState = result;
  } catch (error) { notify(error); }
  finally { if (key === localModelKey) { localModelAction = false; localModelChecked = 0; refreshLocalModel(true); } }
}
$('#local-model-toggle').onclick = () => changeLocalModel('load');
$('#local-model-unload').onclick = () => changeLocalModel('unload');
setInterval(() => { if (!document.hidden) refreshLocalModel(); }, 10000);
window.addEventListener('focus', () => refreshLocalModel(true));

// Composer dropdowns are as wide as their selected text (not their longest option), like buttons.
const measure = document.createElement('canvas').getContext('2d');
let layoutMeasureEpoch = 0;
let composerLayoutDirty = true;
let composerLastPrompt = null, composerLastInlineWidth = null, composerLastPadding = 0;
let composerLastFont = '', composerLastLetterSpacing = '', composerLastEpoch = -1;

function invalidateLayoutMeasure(refit = false) {
  layoutMeasureEpoch++;
  composerLayoutDirty = true;
  if (refit && state) { fitComposer(); resizeComposer(true); }
}

function fitSelect(select) {
  if (select.hidden || !select.selectedOptions.length) return;
  // Panel selects fill their container; the access select fills its icon button.
  if (select.id === 'permissions') {
    if (select.style.width !== '') select.style.width = '';
    return;
  }
  const text = select.selectedOptions[0].textContent;
  const key = `${layoutMeasureEpoch}\0${text}`;
  if (select._fitKey === key) return;
  const style = getComputedStyle(select);
  measure.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  const extra = ['paddingLeft', 'paddingRight', 'borderLeftWidth', 'borderRightWidth'].reduce((sum, k) => sum + (parseFloat(style[k]) || 0), 0);
  const width = `${Math.ceil(measure.measureText(text).width + extra) + 2}px`;
  select._fitKey = key;
  if (select.style.width !== width) select.style.width = width;
}
function resizeComposer(force = false) {
  const prompt = $('#prompt');
  const value = prompt.value;
  if (!force && !composerLayoutDirty && composerLastEpoch === layoutMeasureEpoch && composerLastPrompt === value) return;
  const composer = $('#composer');
  if (force || composerLayoutDirty || composerLastEpoch !== layoutMeasureEpoch || composerLastInlineWidth === null) {
    const row = $('.composer-bottom');
    const style = getComputedStyle(prompt);
    const inlineWidth = parseFloat(getComputedStyle(row).gridTemplateColumns.split(' ')[1]);
    // Measure inline padding only while collapsed; expanded mode adds horizontal padding to align with the toolbar.
    if (composerLastInlineWidth === null || !composer.classList.contains('composer-expanded')) {
      composerLastPadding = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
    }
    composerLastInlineWidth = inlineWidth;
    composerLastFont = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    composerLastLetterSpacing = style.letterSpacing;
    composerLastEpoch = layoutMeasureEpoch;
    composerLayoutDirty = false;
  }
  composerLastPrompt = value;
  measure.font = composerLastFont;
  measure.letterSpacing = composerLastLetterSpacing;
  const expanded = value.includes('\n') || measure.measureText(value).width > composerLastInlineWidth - composerLastPadding;
  if (composer.classList.contains('composer-expanded') !== expanded) {
    composer.classList.toggle('composer-expanded', expanded);
  }
}

new ResizeObserver(() => {
  composerLayoutDirty = true;
  resizeComposer(true);
}).observe($('.composer-bottom'));

function fitComposer() { for (const id of ['#preset', '#effort', '#permissions']) fitSelect($(id)); }
document.fonts?.ready.then(() => invalidateLayoutMeasure(true));
window.addEventListener('resize', () => invalidateLayoutMeasure(true));
new MutationObserver(() => invalidateLayoutMeasure(true))
  .observe(document.documentElement, { attributes: true, attributeFilter: ['data-appearance', 'style', 'class'] });
matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', () => invalidateLayoutMeasure(true));
// Usage and limits as each provider reports them (Settings → Providers).
const clock = ms => new Date(ms).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' });

function spinner() {
  const node = element('span', 'models-spinner');
  node.setAttribute('aria-hidden', 'true');
  return node;
}

// A provider row shows the spinner and this label while an action on it runs (connect, install, keys, removal).
const providerActions = new Map();
async function withProviderAction(id, label, run) {
  providerActions.set(id, label);
  renderProviderConnections();
  try {
    return await run();
  } finally {
    providerActions.delete(id);
    renderProviderConnections();
  }
}

// Providers still connecting, signing in or fetching their models, across every agent; `active` also covers Codex's
// own connection.
function providersConnecting() {
  const snapshots = fleetState?.agentStates ? [...Object.values(fleetState.agentStates), ...Object.values(fleetState.executionStates || {})] : [state];
  const connecting = new Set([...snapshots.flatMap(s => s?.connectingProviders || []), ...(fleetState?.connectingProviders || []), ...modelFetches.keys(), ...providerActions.keys()]);
  if (testingJev) connecting.add('jev');
  return { connecting, active: connecting.size > 0 || snapshots.some(s => s?.connection === 'connecting') };
}

// While any provider is still connecting, a model picker offers no models, only this line, so a partial list can never
// be picked or saved. Returns whether it just switched to it.
function showConnecting(select) {
  select.disabled = true;
  if (select.dataset.signature === 'connecting')
    return false;

  select.replaceChildren(new Option('Connecting…', ''));
  select.dataset.signature = 'connecting';
  return true;
}

// Replaces a picker's options only when they changed, so live updates never reset an open list or an unsaved choice. A
// rebuilt list keeps the current choice when it is still offered, else takes `fallback`. Returns whether it rebuilt.
function fillPicker(select, options, fallback = '') {
  select.disabled = false;
  const signature = JSON.stringify(options.map(option => [option.value, option.label, option.textContent, option.disabled]));
  if (select.dataset.signature === signature)
    return false;

  const previous = select.dataset.signature === 'connecting' ? '' : select.value;
  select.replaceChildren(...options);
  select.dataset.signature = signature;
  select.value = [...select.options].some(option => option.value === previous && !option.disabled) ? previous : fallback;
  return true;
}

// Model pickers follow providers as they connect: "Connecting…" first, the full list once every provider is ready.
function renderModelPickers() {
  if (renderComposerModels()) {
    showMode(state.settings.mode);
    fitComposer();
  }
  if ($('#settings-dialog').open)
    renderDreamModels();
  if ($('#agent-dialog').open)
    renderAgentModels();
  if ($('#hub-dialog').open)
    renderHubModels();
}

function renderProviderConnections() {
  if (!state) return;
  const { connecting, active } = providersConnecting();
  const indicator = $('#provider-connection');
  indicator.hidden = !active;
  indicator.title = connecting.size ? `Connecting: ${[...connecting].map(id => id === 'jev' ? 'Jev' : providerTitle(id)).join(', ')}` : 'Connecting providers';
  indicator.setAttribute('aria-label', indicator.title);
  $('#usage').hidden = active;
  for (const row of document.querySelectorAll('[data-connection-provider]')) {
    const id = row.dataset.connectionProvider, pending = connecting.has(id);
    const wasPending = row.classList.contains('connecting');
    row.classList.toggle('connecting', pending);
    row.setAttribute('aria-busy', String(pending));
    row.querySelector('.provider-detail').hidden = pending;
    let status = row.querySelector('.provider-connecting');
    if (!status) {
      status = element('span', 'provider-connecting'); status.setAttribute('role', 'status');
      status.append(spinner(), element('span'));
      row.querySelector('.provider-account-text').append(status);
    }
    status.hidden = !pending;
    status.lastChild.textContent = !pending ? '' : providerActions.get(id) || (id === 'codex' && fleetState?.chatgptLoginPending ? 'Waiting for sign-in…' : 'Connecting…');
    // A check in progress has not found the CLI missing yet; Install shows only once it reports so.
    const install = row.querySelector('.provider-install');
    if (install)
      install.hidden = pending;
    if (pending || wasPending) row.querySelector('.provider-plug').disabled = pending || !!(state.anyAgentBusy || state.busy) || row.dataset.installed === 'false';
  }
  renderModelPickers();
}

// API providers: add (name, base URL, optional key), enable/disable, replace or clear the key, remove.
function renderApiProviders() {
  const list = $('#api-provider-list');
  const previous = new Map([...list.children].map(wrap => [wrap.dataset.providerId, { open: wrap.querySelector('details').open, key: wrap.querySelector('input[type=password]').value }]));
  list.replaceChildren(...(state.providers || []).map(p => {
    const saved = previous.get(p.id), busy = !!(state.anyAgentBusy || state.busy);
    // The plug sits beside the summary, not in it: a button inside <summary> is not reliably reachable by keyboard.
    const wrap = element('div', 'provider-plug-row');
    wrap.dataset.providerId = p.id;
    wrap.dataset.connectionProvider = p.id;
    const row = element('details', 'api-provider-row provider-settings');
    row.open = saved?.open || false;
    const summary = element('summary', 'provider-account-row');
    summary.title = `Manage ${p.name}`;
    const plug = element('button', `provider-plug ${p.enabled ? 'connected' : 'disconnected'}`);
    plug.type = 'button'; plug.disabled = busy;
    plug.title = `${p.enabled ? 'Disable' : 'Enable'} ${p.name}`;
    plug.setAttribute('aria-label', plug.title);
    plug.setAttribute('aria-pressed', String(!!p.enabled));
    plug.innerHTML = PROVIDER_PLUG_ICON;
    plug.onclick = event => {
      event.preventDefault(); event.stopPropagation(); plug.disabled = true;
      apiProviderAction(() => api.providerSettings({ action: 'provider', provider: { id: p.id, name: p.name, baseUrl: p.baseUrl, enabled: !p.enabled } }),
        p.id, p.enabled ? 'Disabling…' : 'Enabling…').finally(() => { plug.disabled = busy; });
    };
    const text = element('span', 'provider-account-text');
    text.append(element('strong', '', p.name), element('span', 'provider-detail', ` · ${p.enabled ? 'Enabled' : 'Disabled'}`));
    summary.append(text);
    const options = element('div', 'provider-options');
    const endpoint = element('p', 'provider-endpoint', p.baseUrl);
    const keyLabel = element('label', '', p.configured ? 'API key saved' : 'API key (optional)');
    const keyInput = document.createElement('input'); keyInput.type = 'password'; keyInput.placeholder = 'Paste a key'; keyInput.autocomplete = 'off';
    keyInput.value = p.configured ? '' : saved?.key || '';
    keyInput.hidden = !!p.configured; keyInput.disabled = busy; keyInput.setAttribute('aria-label', `API key for ${p.name}`);
    keyLabel.append(keyInput);
    const key = element('button', '', p.configured ? 'Clear key' : 'Save key'); key.type = 'button'; key.disabled = busy;
    key.onclick = () => {
      if (p.configured) return apiProviderAction(() => api.providerKey(p.id, null), p.id, 'Clearing key…');
      if (keyInput.value) apiProviderAction(() => api.providerKey(p.id, keyInput.value), p.id, 'Saving key…');
    };
    const remove = element('button', 'provider-remove', 'Remove'); remove.type = 'button'; remove.disabled = busy;
    remove.onclick = async () => {
      if (await confirmAction({ title: `Remove ${p.name}?`, message: 'This removes the provider, its saved API key and its models from Harness.', confirmLabel: 'Remove provider', danger: true }))
        apiProviderAction(() => api.providerSettings({ action: 'removeProvider', id: p.id }), p.id, 'Removing…');
    };
    const actions = element('div', 'jev-actions');
    actions.append(key, remove);
    options.append(endpoint, keyLabel, actions);
    row.append(summary, options);
    wrap.append(plug, row);
    return wrap;
  }));
  renderProviderConnections();
}
function showProviderError(message) {
  const status = $('#provider-status'); status.textContent = message;
  if ($('#settings-dialog').open && !$('#panel-providers').hidden) status.scrollIntoView({ block: 'center' });
}
async function apiProviderAction(run, id = null, label = null) {
  try {
    applyState(await (id ? withProviderAction(id, label, run) : run()));
    if (id) discoveredModels.delete(id);
    renderProviders(); $('#provider-status').textContent = '';
  }
  catch (error) { showProviderError(error.message); }
}
$('#api-add').onclick = () => {
  const name = $('#api-name').value.trim(), baseUrl = $('#api-url').value.trim(), key = $('#api-key').value;
  // IDs: lowercase letters, digits and hyphens, starting with a letter (validated again by the main process).
  let id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^[^a-z]+|-+$/g, '').slice(0, 40) || 'provider';
  for (let n = 2; (state.providers || []).some(p => p.id === id) || ['codex', 'claude-cli', 'cursor-cli'].includes(id); n++) id = `${id.replace(/-\d+$/, '')}-${n}`;
  apiProviderAction(async () => {
    let next = await api.providerSettings({ action: 'provider', provider: { id, name, baseUrl, enabled: true } });
    if (key) next = await api.providerKey(id, key);
    $('#api-name').value = ''; $('#api-url').value = ''; $('#api-key').value = '';
    $('#api-providers').open = false;
    return next;
  });
};

// Workers end final replies with [task: done|pending|needs-input] (and optionally [voice: off] to end Voice Mode);
// the Harness reads them and hides them, also while they stream in (same rules as src/routing/task-state.cjs).
const TASK_LINE = /^[\s>*_`+-]*\[task:[ \t]*(done|pending|needs-input)[ \t]*\][\s*_`.]*$/i;
const TASK_FENCE = /^\s*(```|~~~)\s*\w*\s*$/;
const TASK_PARTIAL = /(?:^|\n)[\s>*_`+-]*\[task(?::[^\]\n]*)?$/i;
const VOICE_OFF_LINE = /^[\s>*_`+-]*\[voice:[ \t]*off[ \t]*\][\s*_`.]*$/i;
const VOICE_OFF_PARTIAL = /(?:^|\n)[\s>*_`+-]*\[voice(?::[^\]\n]*)?$/i;
const TASK_STATUS_LABELS = { pending: 'Task pending', 'needs-input': 'Needs your input' };
const GROUP_STANCE_LABELS = { done: 'Done', more: 'More to say', stuck: 'Stuck · asks you', agree: 'Agrees', continue: 'Continues' };
function taskLine(text) {
  const value = String(text || '');
  let lines = value.trimEnd().split('\n');
  let status = null, endVoice = false;
  // Look at the last three non-empty lines only, so a status or voice marker quoted earlier in a reply is left alone.
  for (let i = lines.length - 1, seen = 0; i >= 0 && seen < 3 && !(status && endVoice); i--) {
    if (!lines[i].trim()) continue;
    const taskMatch = !status && TASK_LINE.exec(lines[i]);
    const voiceMatch = !taskMatch && !endVoice && VOICE_OFF_LINE.test(lines[i]);
    if (!taskMatch && !voiceMatch) { seen++; continue; }
    if (taskMatch) status = taskMatch[1].toLowerCase();
    else endVoice = true;
    // A code fence that holds only the marker line goes with it.
    let from = i, to = i;
    const before = lines.slice(0, i).findLastIndex(line => line.trim());
    const after = lines.findIndex((line, k) => k > i && line.trim());
    if (before >= 0 && after > i && TASK_FENCE.test(lines[before]) && TASK_FENCE.test(lines[after])) {
      from = before; to = after;
      seen = Math.max(0, seen - 1);
    }
    lines = [...lines.slice(0, from), ...lines.slice(to + 1)];
    // Do not leave a double blank line where the marker line was.
    if (from > 0 && from < lines.length && !lines[from - 1].trim() && !lines[from].trim()) lines.splice(from, 1);
    i = from;
  }
  if (status || endVoice) {
    let out = lines.join('\n').trimEnd();
    if (!status) out = out.replace(TASK_PARTIAL, '').trimEnd();
    if (!endVoice) out = out.replace(VOICE_OFF_PARTIAL, '').trimEnd();
    return { status, text: out, endVoice };
  }
  return { status: null, text: value.replace(TASK_PARTIAL, '').replace(VOICE_OFF_PARTIAL, ''), endVoice: false };
}

// A provider row shows only a usage limit in force (not plan usage percentages, which Claude and Cursor do not report
// reliably): the provider-wide limit, or else its model-family limits (for example Claude's weekly Opus window).
function limitLine(provider) {
  const limits = Object.entries(state?.providerLimits || {})
    .filter(([key, limit]) => (key === provider || key.startsWith(provider + ':')) && limit.until > Date.now());
  const wide = limits.find(([key]) => key === provider);
  const shown = (wide ? [wide] : limits).map(([, limit]) => {
    const what = limit.family ? `${limit.family[0].toUpperCase()}${limit.family.slice(1)} usage limit reached` : 'Usage limit reached';
    return limit.known ? `${what} · resets ${clock(limit.until)}` : `${what} · retried after ${clock(limit.until)}`;
  });
  return shown.length ? shown.join(' · ') : null;
}

marked.use({ extensions: [{
  name: 'equation', level: 'inline',
  start: src => src.search(/\\\[|\\\(|\$\$/),
  tokenizer(src) {
    const match = /^(?:\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|\$\$([\s\S]+?)\$\$)/.exec(src);
    if (match) return { type: 'equation', raw: match[0], text: match[1] ?? match[2] ?? match[3], display: match[2] === undefined };
  },
  renderer: token => `<span data-equation="${encodeURIComponent(token.text)}" data-display="${token.display}"></span>`,
}], renderer: {
  // Local paths (absolute, workspace-relative or file:) carry their raw target, which the sanitizer would drop from an href.
  link(token) {
    if (!localLinkTarget(token.href)) return false;
    return `<a href="#" data-path="${encodeURIComponent(token.href)}">${this.parser.parseInline(token.tokens)}</a>`;
  },
  image(token) {
    if (localLinkTarget(token.href)) return `<span data-image="${encodeURIComponent(token.href)}" data-alt="${encodeURIComponent(token.text)}"></span>`;
    // Web images stay links: loading them would tell the image host when the chat was read.
    const label = token.text ? token.tokens : [{ type: 'text', raw: token.href, text: token.href, escaped: false }];
    return /^https?:/i.test(token.href) ? this.link({ ...token, type: 'link', tokens: label }) : false;
  },
} });
function localLinkTarget(href) {
  return !!href && !href.startsWith('#') && (/^file:/i.test(href) || !/^[a-z][a-z0-9+-]+:/i.test(href));
}
// Raw HTML in a message can carry its own data-path/data-image, and a malformed one must not stop the chat rendering.
function linkTarget(value) {
  try { return decodeURIComponent(value || ''); } catch { return ''; }
}
// A `code` span that is only a path: a drive path, or a relative/POSIX path with a folder and a file extension (so
// `api.openFile`, `/clear` and globs stay plain), with an optional :line[:col] or #L suffix.
const BARE_PATH = /^(?:[a-z]:[\\/][^<>"|?*\r\n]*|(?:[\\/]|\.{1,2}[\\/])?(?:[\w@.+-]+[\\/])+[\w@.+-]*\.[a-z0-9]{1,8}(?::\d+(?:[:-]\d+)?|#L\d+(?:-L?\d+)?)?)$/i;
// The image types linkImage serves (src/workspace/linked-files.cjs), previewed as pictures in Workspace files.
const LINKED_IMAGE = /\.(?:png|jpe?g|gif|webp|bmp|avif|ico|svg)$/i;
let state = null;
let fleetState = null, selectedAgent = 'main';
let selectedId = null;
let sentHistory = null;
let sentHistoryIndex = -1;
let shownRequest = null;
let watchedAgent = null;
let routeVersion = 0;
let routePreviewTimer;
let toastTimer;
const drafts = new Map();
const imageDrafts = new Map();
const fileDrafts = new Map();
let readingImages = false;
function draftKey(id = selectedId) { return id || (selectedAgent === 'main' ? 'new' : `new:${selectedAgent}`); }
function attachedImages() { return imageDrafts.get(draftKey()) || []; }
function attachedFiles() { return fileDrafts.get(draftKey()) || []; }
function renderImages() {
  const tray = $('#image-previews'), images = attachedImages(), files = attachedFiles();
  // render() runs on every state update; rebuilding an unchanged tray would take focus from its remove buttons.
  if (images === tray.shownImages && files === tray.shownFiles) return;
  tray.shownImages = images;
  tray.shownFiles = files;
  tray.replaceChildren();
  images.forEach((url, i) => {
    const card = element('div', 'image-preview');
    const image = element('img'); image.src = url; image.alt = `Attached image ${i + 1}`;
    const remove = element('button', 'image-remove');
    remove.type = 'button';
    remove.setAttribute('aria-label', `Remove attached image ${i + 1}`);
    remove.innerHTML = '<svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true"><path d="M1 1l8 8M9 1 1 9" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
    remove.onclick = () => { imageDrafts.set(draftKey(), attachedImages().filter((_, n) => n !== i)); renderImages(); updatePreview(); };
    card.append(imageThumb(image, 'image-thumb', `View attached image ${i + 1}`), remove); tray.append(card);
  });
  files.forEach((file, i) => {
    const card = element('div', 'file-preview');
    const label = element('span', '', file.name + (file.format ? ' · text' : ''));
    label.title = file.format ? `${file.name} · Extracted text only; layout, images and annotations are excluded.` : file.name;
    const remove = element('button', 'file-remove', '×');
    remove.type = 'button'; remove.setAttribute('aria-label', `Remove ${file.name}`);
    remove.onclick = () => { fileDrafts.set(draftKey(), attachedFiles().filter((_, n) => n !== i)); renderImages(); updatePreview(); };
    card.append(label, remove); tray.append(card);
  });
}
async function readAttachments(files) {
  if (readingImages || submitting) return;
  const key = draftKey();
  readingImages = true; updatePreview();
  try {
    const images = [...(imageDrafts.get(key) || [])], textFiles = [...(fileDrafts.get(key) || [])];
    if (files.length + images.length + textFiles.length > 4) throw new Error('Attach up to four files or images.');
    for (const file of files) {
      if (file.type.startsWith('image/')) {
        if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 8 * 1024 * 1024)
          throw new Error('Use PNG, JPEG or WebP images under 8 MB total.');
        images.push(await new Promise((resolve, reject) => {
          const reader = new FileReader(); reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(new Error('Could not read image.')); reader.readAsDataURL(file);
        }));
      } else if (/\.(pdf|docx)$/i.test(file.name)) {
        if (file.size > HarnessDocuments.MAX_SOURCE) throw new Error('Use a PDF or DOCX document under 10 MB.');
        textFiles.push(await HarnessDocuments.read(file.name, await file.arrayBuffer()));
      } else {
        if (file.size > HarnessFiles.MAX_BYTES) throw new Error('Text attachments must be under 64 KB total.');
        textFiles.push(HarnessFiles.read(file.name, await file.arrayBuffer()));
      }
    }
    HarnessFiles.validate(textFiles);
    if (images.reduce((n, url) => n + url.length, 0) > 12 * 1024 * 1024) throw new Error('Attach images under 8 MB total.');
    imageDrafts.set(key, images); fileDrafts.set(key, textFiles);
  } catch (error) { notify(error); }
  finally { readingImages = false; renderImages(); updatePreview(); }
}
$('#attach-files').onclick = () => $('#file-input').click();
$('#file-input').onchange = event => {
  const files = [...event.target.files]; event.target.value = '';
  readAttachments(files);
};
$('#prompt').addEventListener('paste', event => {
  const files = [...(event.clipboardData?.items || [])].filter(item => item.kind === 'file').map(item => item.getAsFile()).filter(Boolean);
  if (!files.length) return;
  event.preventDefault();
  readAttachments(files);
});
const messageNodes = new Map();
let renderedSession = null;
// A send roll (scrollChatToEnd) in progress, and the newest one's number.
let sendScroll = 0, rollingToEnd = false;
let submitting = false;
let draftAccess = null;
let changingPermissions = false;
let testingJev = false;
let deletingAgent = false;

// A bot another bot made works for it (batch workers in a project copy excepted): it sits under its creator, follows its
// settings, and its chat is watched, not typed into.
const { isSubBot, backgroundView } = HarnessAgentState;
function subBotCreator(id = selectedAgent) {
  const profile = state?.agents?.find(agent => agent.id === id);
  return isSubBot(profile) ? state.agents.find(agent => agent.id === profile.createdBy)?.name || 'the bot that made it' : null;
}
const TRANSIENT_NOTE = 'Transient · auto-deletes after returning its result';
// Active delegated work uses the read-only execution view. Completed work also appears in the direct chat below.
// Sub-bots always use the read-only execution view.
function readOnlyNote() {
  const creator = subBotCreator();
  if (creator) {
    const profile = state?.agents?.find(agent => agent.id === selectedAgent);
    return profile?.transient
      ? `Read only: ${creator} gives this transient bot its work; it deletes itself after returning.`
      : `Read only: ${creator} gives this bot its work.`;
  }
  const background = fleetState?.executionStates?.[selectedAgent];
  const work = background?.sessions.find(chat => chat.id === background.conversationId);
  const job = work?.delegation;
  const own = fleetState?.agentStates?.[selectedAgent]?.sessions.some(chat => chat.id === (job?.owner || job?.source));
  return state?.watching || (job && !job.delivered && !own) ? 'Read only while this bot works on a task from another bot. You can write again when it returns.' : null;
}
function subBotsOf(id) {
  const found = [];
  for (const parents = [id]; parents.length;) {
    const parent = parents.shift();
    for (const agent of state?.agents || []) {
      if (isSubBot(agent) && agent.createdBy === parent && !found.includes(agent)) {
        found.push(agent);
        parents.push(agent.id);
      }
    }
  }
  return found;
}

function errorText(error) {
  return String(error.message || error).replace(/^Error invoking remote method '[^']+': Error: /, '');
}
// `sticky`: the note stays until it is clicked or replaced, for a failure that arrives after the user looked away.
function notify(error, sticky = false) {
  $('#toast').textContent = errorText(error);
  $('#toast').title = sticky ? 'Click to dismiss' : '';
  $('#toast').classList.toggle('sticky', sticky);
  $('#toast').onclick = () => { $('#toast').hidden = true; };
  // At the top of the visible chat history, never over the message box; the stylesheet's place when no chat is shown.
  const history = $('#conversation').getBoundingClientRect();
  $('#toast').style.top = history.height ? `${history.top + 12}px` : '';
  $('#toast').style.left = history.width ? `${history.left + history.width / 2}px` : '';
  $('#toast').hidden = false;
  clearTimeout(toastTimer);
  if (!sticky) toastTimer = setTimeout(() => { $('#toast').hidden = true; }, 9000);
}
// A slash command that waits on a model (/suggestion, /wiki, /tldr, /advisor, /review): its chat's working line names it
// until it ends, so it never runs unseen (2026-11-24, the user).
const commandWork = new Map(); // chat id -> labels of the commands running in it
function duringCommand(label, promise) {
  const id = selectedId;
  commandWork.set(id, [...(commandWork.get(id) || []), label]);
  render();
  return promise.finally(() => {
    const labels = commandWork.get(id) || [];
    labels.splice(labels.indexOf(label), 1);
    if (!labels.length) commandWork.delete(id);
    render();
  });
}
// One that is not awaited (the message box stays free): the runner writes its failure into the chat ({ failed }), or it
// is thrown when there is no chat to write in and then stays up until clicked. Either way the typed command goes back
// into an empty message box, so a long /advisor question is not lost. `done` gets a successful result.
function backgroundCommand(name, rest, label, promise, done) {
  const key = draftKey();
  const restore = () => {
    const prompt = $('#prompt');
    if (rest && draftKey() === key && !prompt.value.trim()) { prompt.value = `/${name} ${rest}`; prompt.dispatchEvent(new Event('input')); }
  };
  return duringCommand(label, promise).then(result => { if (result?.failed) restore(); else done?.(result); },
    error => { notify(`/${name} failed: ${errorText(error)}`, true); restore(); });
}

function current() { return state?.sessions.find(s => s.id === selectedId); }
function chatSessions(session) {
  return [session].filter(Boolean);
}
function basename(value) { return value?.split(/[\\/]/).filter(Boolean).at(-1) || 'Choose a folder'; }
function routerName(value, effort) {
  if (value?.startsWith('jev-')) return `Jev ${value.slice(4)}`;
  if (!value) return 'Router';
  const name = ({ 'gpt-6-astra': 'Astra', 'gpt-5.6-luna': 'Luna', 'gpt-5.6-sol': 'Sol', 'gpt-5.6-terra': 'Terra' })[value] || value;
  return name + (effort ? ` ${effort}` : '');
}
function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

// Attached images show as thumbnails, in the composer and in the chat; a click opens the full image.
function imageThumb(image, className, label) {
  const button = element('button', className);
  button.type = 'button'; button.setAttribute('aria-label', label); button.append(image);
  button.onclick = () => viewImage(image);
  return button;
}

// The viewer steps through the images sent or shown together: the composer's, one message's or one reply's.
let viewedImages = [], viewedIndex = 0;
function viewImage(image) {
  const group = image.closest('.message-body, #image-previews');
  viewedImages = group ? [...group.querySelectorAll('.image-thumb img, .linked-image img')] : [image];
  viewedIndex = Math.max(0, viewedImages.indexOf(image));
  stepImage(0);
  if (!$('#image-dialog').open) $('#image-dialog').showModal();
}
function stepImage(step) {
  const dialog = $('#image-dialog'), count = viewedImages.length;
  viewedIndex = (viewedIndex + step + count) % count;
  const image = viewedImages[viewedIndex], view = dialog.querySelector('img');
  view.src = image.src; view.alt = image.alt;
  dialog.querySelector('.image-count').textContent = `${viewedIndex + 1} / ${count}`;
  for (const node of dialog.querySelectorAll('.image-step, .image-count')) node.hidden = count < 2;
  dialog.querySelector('.image-file').hidden = !image.closest('a[data-path]');
}

// State snapshots omit inline images; each shown image is fetched once and cached.
const imageCache = new Map();
function showImage(image, url, sessionId, itemId, index) {
  const valid = value => /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(value || '');
  const key = `${sessionId}\n${itemId}\n${index}`;
  if (valid(url)) {
    image.src = url;
    return;
  }
  if (!imageCache.has(key)) {
    imageCache.set(key, api.image(sessionId, itemId, index).catch(() => {
      imageCache.delete(key);
      return null;
    }));
  }
  imageCache.get(key).then(source => {
    if (valid(source)) image.src = source;
    else image.alt = 'Image unavailable';
  });
}

var reportedSettingsChanges = new Set();
var appliedState;
function applyState(next) {
  // A command's reply older than the state shown is dropped; the updates carry what it held (acceptState).
  if (!HarnessAgentState.acceptState(next, appliedState ||= {})) return;
  // Updates leave out the chats that did not change; this window keeps its copies, or asks for everything when it has none.
  // A reply naming chats this page was not sent yet is dropped instead: the updates on their way bring them.
  const complete = HarnessAgentState.keepSessions(next, fleetState);
  if (!complete) { if (next?.stateBase === undefined) api.bootstrap(true).then(applyState).catch(notify); return; }
  next = complete;
  reportedSettingsChanges ||= new Set();
  for (const change of next.settingsChanges || []) {
    if (!['applied', 'failed', 'declined'].includes(change.status) || reportedSettingsChanges.has(change.id)) continue;
    reportedSettingsChanges.add(change.id);
    notify(change.status === 'failed' ? `Could not change ${change.name}: ${change.error}` : `${change.name}: ${change.status}.`);
    if ($('#settings-dialog').open) { loadRunnerSettings(); loadRemoteSettings(); }
  }
  const loginFinished = fleetState?.chatgptLoginPending && !next.chatgptLoginPending;
  fleetState = next;
  pruneChatCaches(next);
  const removed = next.agentStates && !next.agentStates[selectedAgent];
  if (removed) { selectedAgent = 'main'; selectedId = null; $('#prompt').value = ''; }
  const watched = next.agentStates && selectedAgent !== 'main' ? backgroundView(next, selectedAgent) : null;
  const returned = !!next.agentStates && watchedAgent === selectedAgent && !watched;
  watchedAgent = watched ? selectedAgent : null;
  state = next.agentStates ? { ...(watched || next.agentStates[selectedAgent]), agents: next.agents, anyAgentBusy: next.anyAgentBusy,
    updateBlockedReason: next.updateBlockedReason, watching: !!watched } : next;
  const selectedGroup = selectedAgent === 'main' && state.sessions.find(session => session.id === selectedId && session.group && !session.archived);
  const conversationId = selectedGroup?.id || state.conversationId;
  if (next.agentStates && selectedId !== conversationId) {
    const previousKey = draftKey();
    if (!removed && selectedId) drafts.set(selectedId, $('#prompt').value);
    if (!removed && !selectedId && state.conversationId) {
      drafts.set(state.conversationId, $('#prompt').value);
      if (imageDrafts.has(previousKey)) imageDrafts.set(state.conversationId, imageDrafts.get(previousKey));
      if (fileDrafts.has(previousKey)) fileDrafts.set(state.conversationId, fileDrafts.get(previousKey));
      drafts.delete(previousKey); imageDrafts.delete(previousKey); fileDrafts.delete(previousKey);
    }
    selectedId = conversationId || null;
    $('#prompt').value = drafts.get(draftKey()) || '';
  }
  render(); renderUpdate(); renderJobDetails();
  if (loginFinished && $('#settings-dialog').open) renderProviders();

  // The work returned: load the bot's own chat, as selecting the bot does.
  if (returned && selectedId)
    api.load(selectedId).then(applyState).catch(notify);
}

// Back/forward through the chats you opened, like a browser: buttons by the brand, Alt+Left/Right (Cmd+[ / ] on Mac)
// and the mouse's back/forward buttons. Opening a chat drops the forward entries. Bots deleted since are skipped.
// ponytail: in-memory only (resets on reload), capped at 50 entries.
const navBack = [], navForward = [];
const navHere = () => ({ id: selectedAgent,
  groupId: selectedId && selectedId !== fleetState?.agentStates?.[selectedAgent]?.conversationId ? selectedId : null });
const navValid = entry => entry.id === 'main' || !!state?.agents?.some(agent => agent.id === entry.id);
const navSame = (a, b) => a.id === b.id && (a.groupId || null) === (b.groupId || null);
function renderNav() {
  $('#nav-back').disabled = !navBack.some(navValid);
  $('#nav-forward').disabled = !navForward.some(navValid);
}
async function navigate(step) {
  const [from, to] = step < 0 ? [navBack, navForward] : [navForward, navBack];
  let entry;
  while ((entry = from.pop()) && !navValid(entry));
  if (!entry) return renderNav();
  const here = navHere();
  try { await selectAgent(entry.id, entry.groupId, false); }
  catch (error) { from.push(entry); renderNav(); throw error; }
  to.push(here); renderNav();
}
$('#nav-back').onclick = () => navigate(-1).catch(notify);
$('#nav-forward').onclick = () => navigate(1).catch(notify);
document.addEventListener('keydown', event => {
  if (document.querySelector('dialog:modal')) return;
  const mac = /Mac/.test(navigator.platform);
  const step = mac
    ? (event.metaKey && !event.altKey && !event.ctrlKey && !event.shiftKey ? { '[': -1, ']': 1 }[event.key] : 0)
    : (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey ? { ArrowLeft: -1, ArrowRight: 1 }[event.key] : 0);
  if (!step) return;
  event.preventDefault(); navigate(step).catch(notify);
});
addEventListener('mouseup', event => {
  if (event.button !== 3 && event.button !== 4 || document.querySelector('dialog:modal')) return;
  event.preventDefault(); navigate(event.button === 3 ? -1 : 1).catch(notify);
});

async function selectAgent(id, groupId = null, record = true) {
  if (submitting || readingImages || changingPermissions) throw new Error('Wait for the current input operation before switching agents.');
  closeBrowser();
  if (record && selectedAgent) {
    const here = navHere();
    if (!navSame(here, { id, groupId: groupId && groupId !== fleetState?.agentStates?.[id]?.conversationId ? groupId : null })) {
      navBack.push(here); if (navBack.length > 50) navBack.shift();
      navForward.length = 0; renderNav();
    }
  }
  window.HarnessDictation?.stopForNavigation();
  const nextId = groupId || fleetState.agentStates?.[id]?.conversationId || null;
  if (id !== selectedAgent || nextId !== selectedId) window.HarnessVoice?.end();
  drafts.set(draftKey(), $('#prompt').value);
  selectedAgent = id; selectedId = nextId; draftAccess = null; shownRequest = null;
  sentHistory = null; sentHistoryIndex = -1;
  $('#prompt').value = drafts.get(draftKey()) || '';
  applyState(fleetState);
  $('#prompt').value = drafts.get(draftKey()) || ''; renderImages(); updatePreview();
  // Before loading, so a chat that fails to load still opens and shows its error.
  showPhoneChat();
  if (selectedId && !state.watching) applyState(await api.load(selectedId));
  $('#agent-list .agent-nav[aria-pressed="true"]')?.scrollIntoView({ block: 'nearest' });
}

// Phones show one screen at a time, like phone chat apps: the bot list (body.phone-list) or the open chat. Opening a
// chat from the list adds one history entry, so the phone's back gesture returns to the list instead of leaving.
let phoneChatEntry = false;

function showPhoneChat() {
  if (!phoneLayout.matches || !document.body.classList.contains('phone-list'))
    return;

  document.body.classList.remove('phone-list');
  history.pushState({ phoneChat: true }, '');
  phoneChatEntry = true;
}

$('#phone-back').onclick = () => {
  window.HarnessDictation?.stopForNavigation();
  window.HarnessVoice?.end();
  if (phoneChatEntry)
    history.back();
  else
    document.body.classList.add('phone-list');
};
addEventListener('popstate', () => {
  phoneChatEntry = false;
  if (phoneLayout.matches) {
    window.HarnessDictation?.stopForNavigation();
    window.HarnessVoice?.end();
    document.body.classList.add('phone-list');
  }
});
if (phoneLayout.matches)
  document.body.classList.add('phone-list');

$('#agents-overview').onclick = () => $('#agents-dialog').showModal();
$('#agents-add').onclick = () => editAgent();
$('#groups-add').onclick = () => editGroup();

// The Edit dialogs save each change as it is made, like Settings: one save at a time, in order, and only when something
// changed. Text fields save on Enter or when focus leaves them. A refused change shows why and puts the saved values back.
// X and Esc save a change still in progress first. New agent and New group keep their Create button instead.
// Settings, Checks and the Edit dialogs say "Saved" in one popup pinned to the bottom-right corner of the dialog that
// saved, where scrolling the dialog cannot hide it. It is a popover, so it shows above that dialog. It stays for a moment
// and goes as soon as you edit again, so it never stands for a change made after it.
const savedPopup = $('#saved-popup');
let savedTimer;
function showSaved(dialog) {
  clearTimeout(savedTimer);
  if (savedPopup.matches(':popover-open'))
    savedPopup.hidePopover();
  // Inside the dialog it is not inert, so screen readers announce it while the dialog is modal.
  dialog.append(savedPopup);
  savedPopup.showPopover();
  // Clear of the dialog's scrollbar on the right.
  const box = dialog.getBoundingClientRect();
  savedPopup.style.right = `${Math.max(8, innerWidth - box.right + 28)}px`;
  savedPopup.style.bottom = `${Math.max(8, innerHeight - box.bottom + 16)}px`;
  savedTimer = setTimeout(clearSaved, 2000);
}

function clearSaved() {
  clearTimeout(savedTimer);
  if (savedPopup.matches(':popover-open'))
    savedPopup.hidePopover();
}

function autosaveEditor(dialog, { read, fill, save }) {
  const error = dialog.querySelector('[role=alert]');
  let saves = Promise.resolve();
  const commit = () => {
    saves = saves.catch(() => {}).then(async () => {
      if (!dialog.dataset.editing)
        return;

      const next = read(), saved = JSON.parse(dialog.dataset.saved);
      if (JSON.stringify(next) === dialog.dataset.saved)
        return;

      try {
        await save(next, saved);
        dialog.dataset.saved = JSON.stringify(next);
        error.textContent = '';
        showSaved(dialog);
      } catch (failure) {
        clearSaved();
        error.textContent = String(failure.message || failure).replace(/^Error invoking remote method '[^']+': Error: /, '');
        // Part of the change may have saved before the failure (failure.saved): show that, and keep it as saved.
        if (failure.saved) dialog.dataset.saved = JSON.stringify(failure.saved);
        fill(failure.saved || saved);
        throw failure;
      }
    });
    return saves;
  };
  // Resolves true once closed, false when the save failed and the dialog stays open.
  const close = () => commit().then(() => { dialog.close(); return true; }, () => false);
  dialog.addEventListener('cancel', event => {
    if (!dialog.dataset.editing)
      return;

    event.preventDefault();
    close();
  });
  dialog.querySelector('form').addEventListener('change', () => {
    if (dialog.dataset.editing)
      commit().catch(() => {});
  });
  dialog.querySelector('form').addEventListener('input', clearSaved);
  dialog.closeEditor = close;
  return {
    commit: () => commit().catch(() => {}),
    start: editing => {
      if (!editing) {
        delete dialog.dataset.editing;
        return;
      }

      dialog.dataset.editing = 'true';
      dialog.dataset.saved = JSON.stringify(read());
    },
  };
}

function editGroup(session) {
  const dialog = $('#group-dialog'); dialog.dataset.sessionId = session?.id || '';
  $('#group-heading').textContent = session ? 'Edit group' : 'New group';
  $('#group-name').value = session?.title || '';
  $('#group-dialog .dialog-footer').hidden = !!session;
  $('#group-members').replaceChildren(element('legend', '', 'Members'), element('p', 'muted', `${state.agents?.find(agent => agent.id === 'main')?.name || 'Assistant'} · coordinator`));
  for (const bot of (fleetState?.agents || []).filter(bot => bot.id !== 'main')) {
    const label = element('label', 'group-member');
    const checkbox = document.createElement('input'); checkbox.type = 'checkbox'; checkbox.value = bot.id;
    checkbox.checked = !!session?.group?.members.includes(bot.id);
    label.append(checkbox, document.createTextNode(bot.name)); $('#group-members').append(label);
  }
  if (!(fleetState?.agents || []).some(bot => bot.id !== 'main')) {
    $('#group-members').append(element('p', 'muted', 'Create a bot first, then add it to a group.'));
  }
  const order = session?.group?.replyOrder || [];
  renderRepliers(order, order);
  groupEditor.start(!!session);
  $('#group-error').textContent = ''; dialog.showModal(); $('#group-name').focus();
}
// Who replies: the row order is the reply order, and ticked rows reply.
const replierRows = () => [...$('#group-repliers').querySelectorAll('.group-replier')];
const replyOrder = () => replierRows().filter(row => row.querySelector('input').checked).map(row => row.dataset.id);
let draggedReplier = null;
function renderRepliers(ticked, sequence) {
  const members = [...$('#group-members').querySelectorAll('input:checked')].map(input => input.value);
  const bots = [...new Set([...sequence, ...members])].filter(id => members.includes(id))
    .map(id => (fleetState?.agents || []).find(bot => bot.id === id)).filter(Boolean);
  $('#group-repliers').replaceChildren(element('legend', '', 'Who replies'), ...bots.map(bot => replierRow(bot, ticked.includes(bot.id))));
  if (!bots.length) $('#group-repliers').append(element('p', 'muted', 'Choose members first.'));
  numberRepliers();
}
function replierRow(bot, checked) {
  const row = element('div', 'group-replier'); row.dataset.id = bot.id; row.draggable = true;
  const label = element('label', 'group-member'), checkbox = document.createElement('input');
  checkbox.type = 'checkbox'; checkbox.checked = checked; checkbox.onchange = numberRepliers;
  label.append(checkbox, element('span', 'replier-rank'), document.createTextNode(bot.name));
  const move = (text, direction, step) => {
    const button = element('button', 'icon-button', text); button.type = 'button'; button.dataset.step = step;
    button.title = `Move ${direction}`; button.setAttribute('aria-label', `Move ${bot.name} ${direction}`);
    button.onclick = () => {
      const other = step < 0 ? row.previousElementSibling : row.nextElementSibling;
      if (other?.classList.contains('group-replier')) step < 0 ? other.before(row) : other.after(row);
      numberRepliers(); button.focus();
      groupEditor.commit();
    };
    return button;
  };
  row.append(element('span', 'drag-handle', '⋮⋮'), label, move('↑', 'up', -1), move('↓', 'down', 1));
  row.ondragstart = event => { draggedReplier = row; event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', bot.id); };
  row.ondragover = event => {
    if (!draggedReplier || draggedReplier === row) return;
    event.preventDefault();
    const box = row.getBoundingClientRect();
    if (event.clientY > box.top + box.height / 2) row.after(draggedReplier); else row.before(draggedReplier);
    numberRepliers();
  };
  row.ondragend = () => {
    draggedReplier = null;
    groupEditor.commit();
  };
  return row;
}
function numberRepliers() {
  const rows = replierRows();
  let rank = 0;
  rows.forEach((row, index) => {
    row.querySelector('.replier-rank').textContent = row.querySelector('input').checked ? String(++rank) : '';
    row.querySelector('[data-step="-1"]').disabled = index === 0;
    row.querySelector('[data-step="1"]').disabled = index === rows.length - 1;
  });
}
$('#group-members').onchange = () => renderRepliers(replyOrder(), replierRows().map(row => row.dataset.id));
const groupForm = () => ({ id: $('#group-dialog').dataset.sessionId || undefined, name: $('#group-name').value,
  members: [...$('#group-members').querySelectorAll('input:checked')].map(input => input.value), replyOrder: replyOrder() });
const groupEditor = autosaveEditor($('#group-dialog'), {
  read: groupForm,
  fill: saved => {
    $('#group-name').value = saved.name;
    for (const input of $('#group-members').querySelectorAll('input'))
      input.checked = saved.members.includes(input.value);
    renderRepliers(saved.replyOrder, saved.replyOrder);
  },
  save: next => api.saveGroup(next),
});
$('#group-form').onsubmit = async event => {
  event.preventDefault();
  if ($('#group-dialog').dataset.editing)
    return groupEditor.commit();

  $('#group-save').disabled = true;
  try {
    const session = await api.saveGroup(groupForm());
    $('#group-dialog').close(); $('#agents-dialog').close();
    applyState(await api.bootstrap()); await selectAgent('main', session.id);
  } catch (error) { $('#group-error').textContent = error.message; }
  finally { $('#group-save').disabled = false; }
};
let groupRenderKey = '';
function mentionMembers() {
  const group = current()?.group;
  return group ? (fleetState?.agents || state.agents || []).filter(bot => bot.id === 'main' || group.members.includes(bot.id)) : [];
}
function renderGroups() {
  const sessions = fleetState?.agentStates?.main?.sessions || state.sessions;
  const groups = sessions.filter(session => session.group && !session.archived);
  $('#group-section').hidden = !groups.length;
  const members = mentionMembers();
  const key = JSON.stringify([groups.map(group => [group.id, group.title, group.group.members, group.groupTurn]), selectedAgent, selectedId,
    members.map(bot => [bot.id, bot.name]), submitting, readingImages, changingPermissions]);
  if (key === groupRenderKey) return;
  groupRenderKey = key;
  $('#group-list').replaceChildren(...groups.map(group => {
    const button = element('button', 'agent-nav group-nav'); button.type = 'button'; button.dataset.group = group.id;
    button.setAttribute('aria-pressed', String(selectedAgent === 'main' && selectedId === group.id));
    button.disabled = submitting || readingImages || changingPermissions;
    const label = element('span', 'agent-nav-label');
    const activity = group.groupTurn;
    label.append(element('strong', '', group.title), element('small', 'agent-nav-preview', activity
      ? `${activity.name} · ${activity.state === 'needs-input' ? 'Needs input' : activity.state === 'waiting' ? 'Waiting' : 'Replying'}`
      : `${group.group.members.length + 1} members`));
    button.append(element('span', 'agent-avatar', '#'), label);
    button.onclick = () => selectAgent('main', group.id).catch(notify);
    return button;
  }));
  $('#group-mention').replaceChildren(new Option('@mention…', ''),
    ...members.map(bot => new Option('@' + bot.name, bot.id)));
}
$('#group-mention').onchange = () => {
  const select = $('#group-mention'), bot = fleetState?.agents.find(bot => bot.id === select.value);
  if (!bot) return;
  const prompt = $('#prompt'), members = [...(fleetState?.agents || [])].sort((a, b) => b.name.length - a.name.length);
  let text = prompt.value.trimStart();
  const previous = members.find(member => text.toLowerCase().startsWith('@' + member.name.toLowerCase() + ' '));
  if (previous) text = text.slice(previous.name.length + 1).trimStart();
  prompt.value = '@' + bot.name + ' ' + text; select.value = ''; prompt.focus(); updatePreview();
};
// All bots under `ownerId` in DFS tree order (parent before its nested sub-bots), cycle-safe.
// For 'main' (Hub), lists every bot in state.agents (top-level bots, Hub's role sub-bots, nested sub-bots of sub-bots,
// and any orphan whose creator is missing). For a regular bot, lists all recursive non-temporaryBatch sub-bots under it.
function botTreeOf(ownerId) {
  const agents = (state?.agents || []).filter(agent => agent && agent.id !== 'main' && !agent.temporaryBatch);
  const byId = new Map(agents.map(agent => [agent.id, agent]));
  const result = [], seen = new Set();
  const visit = (parentId, depth) => {
    for (const agent of agents) {
      if (seen.has(agent.id)) continue;
      const creator = agent.createdBy || 'main';
      if (ownerId === 'main') {
        if (depth === 0 ? (creator !== 'main' && byId.has(creator)) : creator !== parentId) continue;
      } else if (!isSubBot(agent) || creator !== parentId) continue;
      seen.add(agent.id);
      const parentName = creator !== ownerId ? byId.get(creator)?.name || null : null;
      result.push({ agent, depth, parentId: creator, parentName });
      visit(agent.id, depth + 1);
    }
  };
  visit(ownerId, 0);
  return result;
}
const SUBBOT_ROLE_LABELS = { worker: 'Worker', advisor: 'Advisor', reviewer: 'Reviewer' };
function syncSubBotActions(section) {
  const checked = [...section.querySelectorAll('input[type=checkbox]:checked')];
  const delSelected = section.querySelector('.subbot-delete-selected');
  const delAll = section.querySelector('.subbot-delete-all');
  if (delSelected) {
    delSelected.textContent = checked.length ? `Delete selected (${checked.length})` : 'Delete selected';
    delSelected.disabled = !checked.length || deletingAgent;
  }
  if (delAll) delAll.disabled = deletingAgent || !section.querySelector('input[type=checkbox]');
}
function renderSubBots(section, ownerId, reset = false) {
  const list = section?.querySelector('ul');
  if (!list) return;
  const previous = reset ? new Set() : new Set([...section.querySelectorAll('input[type=checkbox]:checked')].map(input => input.value));
  section.dataset.ownerId = ownerId || '';
  const entries = ownerId ? botTreeOf(ownerId) : [];
  if (!entries.length) {
    list.replaceChildren();
    section.hidden = true;
    syncSubBotActions(section);
    return;
  }
  list.replaceChildren(...entries.map(({ agent, depth, parentName }) => {
    const item = element('li');
    item.style.setProperty('--depth', String(Math.min(depth, 6)));
    item.dataset.subbotId = agent.id;
    item.dataset.depth = String(depth);
    const label = element('label', 'subbot-row');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.value = agent.id;
    box.checked = previous.has(agent.id);
    box.disabled = deletingAgent;
    const stopBubble = event => { event.stopPropagation(); syncSubBotActions(section); };
    box.addEventListener('change', stopBubble);
    box.addEventListener('input', event => event.stopPropagation());
    const name = element('span', 'subbot-name', agent.name);
    const busy = !!(agent.busy || fleetState?.agentStates?.[agent.id]?.busy || fleetState?.executionStates?.[agent.id]?.busy);
    const parts = [SUBBOT_ROLE_LABELS[agent.role], agent.transient ? 'Transient' : null, parentName ? `under ${parentName}` : null, busy ? 'Working' : null].filter(Boolean);
    label.append(box, name);
    if (parts.length) label.append(element('span', 'hint subbot-meta', parts.join(' · ')));
    item.append(label);
    return item;
  }));
  section.hidden = false;
  syncSubBotActions(section);
}
async function deleteDialogBots(section, ownerId, ids, mode) {
  if (deletingAgent || !ownerId || !ids.length) return;
  const byId = new Map((state?.agents || []).map(agent => [agent.id, agent]));
  const idSet = new Set(ids);
  const hasSelectedAncestor = id => {
    const seen = new Set([id]);
    let cur = byId.get(id)?.createdBy;
    while (cur && cur !== 'main' && !seen.has(cur)) {
      if (idSet.has(cur)) return true;
      seen.add(cur);
      cur = byId.get(cur)?.createdBy;
    }
    return false;
  };
  const roots = ids.filter(id => byId.has(id) && !hasSelectedAncestor(id));
  if (!roots.length) return;
  const affected = new Map();
  for (const id of roots) {
    const bot = byId.get(id);
    if (bot) affected.set(id, bot);
    for (const sub of subBotsOf(id)) affected.set(sub.id, sub);
  }
  const names = [...affected.values()].map(agent => agent.name);
  const shown = names.length <= 6 ? names.join(', ') : `${names.slice(0, 6).join(', ')} and ${names.length - 6} more`;
  const title = mode === 'all'
    ? (names.length === 1 ? `Delete ${names[0]}?` : `Delete all ${names.length} bots?`)
    : (names.length === 1 ? `Delete ${names[0]}?` : `Delete ${names.length} bots?`);
  const accepted = await confirmAction({
    title,
    message: `${shown}. Their conversations and routines will be removed.`,
    confirmLabel: mode === 'all' ? 'Delete all' : 'Delete',
    danger: true,
  });
  if (!accepted) return;
  const dialog = section.closest('dialog');
  const errorBox = dialog?.querySelector('[role=alert]');
  if (errorBox) errorBox.textContent = '';
  deletingAgent = true;
  renderSubBots(section, ownerId);
  const failures = [];
  try {
    for (const id of roots) {
      if (!(state?.agents || fleetState?.agents)?.some(agent => agent.id === id)) continue;
      const goneIds = [id, ...subBotsOf(id).map(sub => sub.id)];
      const draftKeys = goneIds.flatMap(botId => [`new:${botId}`, ...(fleetState?.agentStates?.[botId]?.sessions || []).map(s => s.id)]);
      try {
        applyState(await api.deleteAgent(id));
        for (const key of draftKeys) { drafts.delete(key); imageDrafts.delete(key); fileDrafts.delete(key); }
      } catch (error) {
        failures.push(errorText(error));
      }
    }
    updatePreview();
  } finally {
    deletingAgent = false;
    renderSubBots(section, ownerId, !failures.length);
    if (errorBox && failures.length) errorBox.textContent = failures.join(' ');
    render();
  }
}
for (const [sectionId, getOwner] of [
  ['#agent-subbots', () => $('#agent-dialog').dataset.agentId],
  ['#hub-subbots', () => 'main'],
]) {
  const section = $(sectionId);
  const delSelected = section?.querySelector('.subbot-delete-selected');
  const delAll = section?.querySelector('.subbot-delete-all');
  if (delSelected) delSelected.onclick = () => {
    const ids = [...section.querySelectorAll('input[type=checkbox]:checked')].map(input => input.value);
    deleteDialogBots(section, getOwner(), ids, 'selected');
  };
  if (delAll) delAll.onclick = () => {
    const ids = [...section.querySelectorAll('input[type=checkbox]')].map(input => input.value);
    deleteDialogBots(section, getOwner(), ids, 'all');
  };
}

// Read-only: routines change only by asking in chat. Hub's list holds every bot's routines, so it names the owner.
async function showRoutines(section, agentId, withAgent) {
  section.hidden = true; section.dataset.agentId = agentId || '';
  const routines = agentId ? await api.routineList(agentId).catch(() => []) : [];
  if (section.dataset.agentId !== (agentId || '')) return; // the dialog reopened for another bot meanwhile
  section.querySelector('ul').replaceChildren(...routines.map(routine => {
    const item = element('li');
    item.append(element('strong', '', routine.name));
    const next = routine.nextRun ? 'next ' + new Date(routine.nextRun).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '';
    item.append(element('span', 'hint', [withAgent && routine.agent, routine.trigger, routine.state, next].filter(Boolean).join(' · ')));
    item.title = routine.text;
    return item;
  }));
  section.hidden = !routines.length;
}

// An edit saved while the bot works applies when it is done (2026-11-14, the user); the dialog shows the saved edit.
function showPendingEdit(name, pending) {
  $('#agent-pending').hidden = !pending;
  $('#agent-pending').textContent = pending ? `${name} is working. Your changes are saved and apply when it is done.` : '';
}
function editAgent(profile) {
  const worker = profile && fleetState?.agentStates?.[profile.id];
  const conversation = worker?.sessions.find(s => s.id === worker.conversationId);
  const pending = profile?.pendingEdit;
  if (pending) profile = { ...profile, ...pending };
  const dialog = $('#agent-dialog'); dialog.dataset.agentId = profile?.id || '';
  $('#agent-heading').textContent = profile ? 'Edit agent' : 'New agent';
  $('#agent-dialog .dialog-footer').hidden = !!profile;
  $('#agent-name').value = profile?.name || '';
  $('#agent-instructions').value = profile?.instructions || '';
  $('#agent-workspace').value = (pending && profile.workspace) || conversation?.workspace || profile?.workspace || state.settings.workspace;
  // New bots inherit their creator's workspace; bots made before Inherit existed keep their own folder.
  $('#agent-inherit').checked = profile ? profile.inheritWorkspace === true : true;
  showInherit();
  // A fresh list for this agent: nothing left from the last time the dialog was open.
  dialog.dataset.mode = profile?.mode || state.settings.mode;
  dialog.dataset.secondary = profile?.secondaryModel || 'inherit';
  dialog.dataset.advisor = profile?.advisorModel || 'inherit';
  dialog.dataset.workers = profile?.workerModel || 'inherit';
  dialog.dataset.reviewer = profile?.reviewerModel || 'inherit';
  delete dialog.dataset.advisorLast; delete dialog.dataset.advisorChoosing;
  delete dialog.dataset.workersLast; delete dialog.dataset.workersChoosing;
  delete dialog.dataset.reviewerLast; delete dialog.dataset.reviewerChoosing;
  $('#agent-advisor').dataset.signature = ''; $('#agent-workers').dataset.signature = ''; $('#agent-reviewer').dataset.signature = '';
  dialog.dataset.router = profile?.router || 'inherit';
  dialog.dataset.cap = profile?.effortCap || 'inherit';
  $('#agent-secondary').dataset.signature = '';
  $('#agent-model').dataset.signature = '';
  $('#agent-model').replaceChildren();
  $('#agent-save').disabled = false;
  renderAgentModels();
  $('#agent-access').replaceChildren(...state.accessModes.map(p => new Option(p.label, p.id)));
  $('#agent-access').value = (pending && profile.access) || conversation?.access || profile?.access || 'read-only';
  agentEditor.start(!!profile);
  renderSubBots($('#agent-subbots'), profile?.id, true);
  showRoutines($('#agent-routines'), profile?.id, false);
  showPendingEdit(profile?.name, !!pending && !pending.error);
  $('#agent-error').textContent = pending?.error ? `Your saved changes could not be applied: ${pending.error}` : '';
  dialog.showModal(); $('#agent-name').focus();
}
// The Edit dialogs pick a model like the composer: models grouped by provider, a model's efforts in a picker beside it.
// The dialog's data-mode holds the choice, so a redraw keeps it.
function dialogChoice(select, effort, groups) {
  const group = groups.find(g => g.key === select.value);
  return group ? preferredMode(group, effort) : select.value;
}

// Effort stays beside the model and is greyed out when the model has no choice of effort.
function showDialogEfforts(select, effort, groups, id, auto = false) {
  const group = groups.find(g => g.key === select.value);
  fillEfforts(effort, group, id, auto);
  effort.disabled = effort.hidden;
  effort.hidden = false;
  if (!group)
    effort.replaceChildren(new Option(select.value === 'auto' ? 'Chosen by Auto' : '—', ''));
}

// A bot's Router, Secondary model and Effort cap (the dialog's data-router, data-secondary and data-cap). A bot's dialog
// offers Inherit, its creator's values (Hub's, for a bot you made) shown beside it; Hub's dialog has none.
const ROUTER_LABELS = { off: 'Off', jev: 'Jev', secondary: 'Secondary model' };
const CAP_LABELS = { low: 'Up to low', medium: 'Up to medium', high: 'Up to high', xhigh: 'Up to xhigh', max: 'No cap' };
// Up the creator chain: a creator's live state holds its resolved values; without one (a browser before the fleet state
// arrives, a creator just deleted), its saved values, else its own creator's. Never the open chat's unless it is that
// creator's. Auto Advisor/Workers on an ancestor whose model has no separate effort resolves to Off. Unknown stays undefined.
const SAVED_KEYS = { router: 'router', secondary: 'secondaryModel', advisor: 'advisorModel', workers: 'workerModel', reviewer: 'reviewerModel', cap: 'effortCap' };
function inheritedSettings(dialog) {
  const profiles = state.agents || [];
  const chain = [], seen = new Set();
  let id = profiles.find(agent => agent.id === dialog.dataset.agentId)?.createdBy || 'main';
  while (id && !seen.has(id)) {
    seen.add(id);
    const live = fleetState?.agentStates?.[id] || (selectedAgent === id ? state : null);
    const profile = profiles.find(agent => agent.id === id);
    chain.push({ id, live, profile });
    if (live || id === 'main') break;
    id = profile?.createdBy || 'main';
  }
  const result = {};
  for (const { live, profile } of chain.reverse()) {
    if (live) {
      Object.assign(result, {
        router: live.routerKind || 'secondary',
        secondary: live.secondaryId || 'off',
        advisor: live.settings?.advisorModel || 'chat',
        workers: live.settings?.workerModel || 'off',
        reviewer: live.settings?.reviewerModel || 'off',
        cap: live.settings?.effortCap || 'high',
      });
      const liveMode = live.settings?.mode === 'auto' ? live.hubMode : (live.settings?.mode || profile?.mode);
      if (!modeHasSeparateEffort(liveMode, live.presets || state.presets))
        for (const key of Object.keys(ROLE_ROWS)) if (roleStep(key, result[key])) result[key] = 'off';
    } else if (profile) {
      for (const [key, saved] of Object.entries(SAVED_KEYS)) {
        if (profile[saved] !== undefined && !['inherit', 'auto'].includes(profile[saved]))
          result[key] = profile[saved];
      }
      if (!modeHasSeparateEffort(profile.mode, state.presets))
        for (const key of Object.keys(ROLE_ROWS)) if (roleStep(key, result[key])) result[key] = 'off';
    }
  }
  return result;
}
const secondaryLabel = id => id === 'off' ? 'Off' : (state.chatScanPresets || []).find(p => p.id === id)?.label || id;
// A bot's Advisor and Workers (2026-11-20, the user): one tick each to turn the sub-bots on, and one picker for their model.
// Auto ('chat'): the bot's model one effort above (Advisor, on by default) or below (Workers, off by default) the turn's.
// The Advisor takes any enabled model of any provider (chatScanPresets); Workers a worker model (presets).
// On Auto the Effort beside it is the step from the bot's effort (2026-11-20, the user: it can be changed, not fixed);
// its values ('chat', 'chat:<step>') are the setting's (ROLE_STEPS in agent-state.js).
const ROLE_ROWS = { advisor: { auto: 'Auto: bot’s model', setting: 'advisorModel', presets: () => state.chatScanPresets || [] },
  workers: { auto: 'Auto: bot’s model', setting: 'workerModel', presets: () => state.presets || [] } };
const roleSteps = key => HarnessAgentState.ROLE_STEPS[ROLE_ROWS[key].setting];
const roleStep = (key, id) => roleSteps(key).find(([value]) => value === id);
const roleLabel = (key, id) => id === 'off' ? 'Off' : roleStep(key, id) ? `${ROLE_ROWS[key].auto} · ${roleStep(key, id)[1].toLowerCase()}`
  : ROLE_ROWS[key].presets().find(p => p.id === id)?.label || autoEffortLabel(id) || id;
function modeHasSeparateEffort(mode, presets) {
  if (providersConnecting().active) return true;
  return HarnessAgentState.hasSeparateEffort(presets || [], mode);
}
function botCanStepEffort(prefix) {
  return modeHasSeparateEffort($(`#${prefix}-dialog`).dataset.mode, prefix === 'hub' ? (fleetState?.agentStates?.main || state).presets : state.presets);
}
function clearUnsupportedAuto(prefix) {
  if (botCanStepEffort(prefix)) return;
  const dialog = $(`#${prefix}-dialog`), d = dialog.dataset;
  for (const key of Object.keys(ROLE_ROWS)) {
    // Clear only an explicit Auto value; keep 'inherit' intact so a later explicit pick on the creator still inherits.
    if (roleStep(key, d[key])) d[key] = 'off';
    if (roleStep(key, d[`${key}Last`])) delete d[`${key}Last`];
    delete d[`${key}Choosing`];
  }
}
function renderRoleRow(prefix, key, from, inheritOption) {
  const d = $(`#${prefix}-dialog`).dataset, on = $(`#${prefix}-${key}-on`), select = $(`#${prefix}-${key}`), effort = $(`#${prefix}-${key}-effort`);
  const canAuto = botCanStepEffort(prefix);
  const inheritedAuto = !!roleStep(key, from?.[key]);
  const inheritedExplicit = !!from?.[key] && from[key] !== 'off' && !inheritedAuto;
  const inheritedOn = inheritedExplicit || (canAuto && inheritedAuto);
  const ownAuto = !!roleStep(key, d[key]);
  const ownExplicit = !!d[key] && !['off', 'inherit'].includes(d[key]) && !ownAuto;
  on.checked = canAuto
    ? (d[key] === 'inherit' ? inheritedOn : ownExplicit || ownAuto)
    : ((d[key] === 'inherit' && inheritedExplicit) || ownExplicit || !!d[`${key}Choosing`]);
  if (providersConnecting().active) { showConnecting(select); effort.disabled = true; return; }
  // Unticked, the picker keeps showing what ticking brings back.
  const shown = canAuto
    ? (d[key] === 'off' || (d[key] === 'inherit' && !inheritedOn) ? d[`${key}Last`] || 'chat' : d[key])
    : (ownExplicit ? d[key] : (d[key] === 'inherit' && inheritedExplicit) ? 'inherit' : (!roleStep(key, d[`${key}Last`]) ? d[`${key}Last`] : '') || '');
  const auto = canAuto && !!roleStep(key, shown);
  const first = [...(inheritedOn ? inheritOption(roleLabel(key, from[key])) : [])];
  if (canAuto) first.push(new Option(ROLE_ROWS[key].auto, 'chat'));
  else if (!shown) {
    const placeholder = new Option('Choose a model', '');
    placeholder.disabled = true;
    first.push(placeholder);
  }
  fillModelEffort(select, effort, ROLE_ROWS[key].presets(), auto ? 'chat' : shown, first);
  // Auto: its steps, rebuilt only when they differ, so a live update never closes an open list. Inherit/unset: —.
  if (select.value === 'chat') {
    const steps = roleSteps(key);
    if ([...effort.options].map(o => o.value).join('|') !== steps.map(([value]) => value).join('|'))
      effort.replaceChildren(...steps.map(([value, label]) => new Option(label, value)));
    effort.value = auto ? shown : 'chat';
    effort.disabled = !on.checked;
  } else {
    if (select.value === 'inherit' || !select.value) effort.replaceChildren(new Option('—', ''));
    if (!on.checked || select.value === 'inherit' || !select.value) effort.disabled = true;
  }
  select.disabled = !on.checked;
}
// A bot's Reviewer (2026-11-20, the user): an independent sub-bot that reviews the uncommitted changes on /review or when
// the bot asks. Off by default and no Auto: the user always picks its model, a worker model (presets). Hub's value is
// the default for its bots (Inherit). Ticked with no model picked yet, it shows "Choose a model" and stays as saved until
// one is picked (data-reviewer-choosing); unticked, it keeps the last model so ticking brings it back.
const reviewerModel = id => !!id && !['off', 'inherit'].includes(id);
const reviewerLabel = id => (state.presets || []).find(p => p.id === id)?.label || id;
function renderReviewerRow(prefix, from, inheritOption) {
  const d = $(`#${prefix}-dialog`).dataset, on = $(`#${prefix}-reviewer-on`), select = $(`#${prefix}-reviewer`), effort = $(`#${prefix}-reviewer-effort`);
  const inheritedOn = reviewerModel(from?.reviewer);
  on.checked = d.reviewer === 'inherit' && inheritedOn || reviewerModel(d.reviewer) || !!d.reviewerChoosing;
  if (providersConnecting().active) { showConnecting(select); effort.disabled = true; return; }
  // Unticked, the picker shows what ticking brings back.
  const shown = reviewerModel(d.reviewer) ? d.reviewer : inheritedOn ? 'inherit' : d.reviewerLast || '';
  const placeholder = new Option('Choose a model', '');
  placeholder.disabled = true;
  fillModelEffort(select, effort, state.presets || [], shown, [...(inheritedOn ? inheritOption(reviewerLabel(from.reviewer)) : []), ...(shown ? [] : [placeholder])]);
  if (select.value === 'inherit') effort.replaceChildren(new Option('—', ''));
  select.disabled = !on.checked;
  if (!on.checked || select.value === 'inherit') effort.disabled = true;
}
function renderBotSettings(prefix) {
  const dialog = $(`#${prefix}-dialog`), d = dialog.dataset, inherit = prefix === 'agent';
  const from = inherit ? inheritedSettings(dialog) : null;
  const inheritOption = label => inherit ? [new Option(label ? `Inherit (${label})` : 'Inherit', 'inherit')] : [];
  const router = $(`#${prefix}-router`), cap = $(`#${prefix}-effort-cap`);
  // Rebuilt only when the options change (fillPicker), so a live update never closes an open list.
  fillPicker(router, [...inheritOption(ROUTER_LABELS[from?.router]), ...Object.entries(ROUTER_LABELS).map(([value, label]) => new Option(label, value))], d.router);
  if (router.value !== d.router) router.value = d.router;
  fillPicker(cap, [...inheritOption(CAP_LABELS[from?.cap]), ...Object.entries(CAP_LABELS).map(([value, label]) => new Option(label, value))], d.cap);
  if (cap.value !== d.cap) cap.value = d.cap;
  const select = $(`#${prefix}-secondary`), effort = $(`#${prefix}-secondary-effort`);
  if (providersConnecting().active) {
    showConnecting(select);
    effort.disabled = true;
  } else
    fillModelEffort(select, effort, state.chatScanPresets || [], d.secondary, [...inheritOption(secondaryLabel(from?.secondary)), new Option('Off', 'off')]);
  for (const key of Object.keys(ROLE_ROWS)) renderRoleRow(prefix, key, from, inheritOption);
  renderReviewerRow(prefix, from, inheritOption);
  // Without a router, Auto effort runs the model's default effort; say why.
  const value = (key, inherited) => (d[key] === 'inherit' ? inherited : d[key]);
  const routerNow = value('router', from?.router), secondaryNow = value('secondary', from?.secondary);
  const note = $(`#${prefix}-router-note`);
  const secondaryOff = routerNow === 'secondary' && secondaryNow === 'off';
  // A saved Secondary model no longer offered is no router either (secondaryPick); not judged while providers connect.
  const secondaryGone = !!secondaryNow && secondaryNow !== 'off' && !providersConnecting().active && !(state.chatScanPresets || []).some(p => p.id === secondaryNow);
  // Jev without a saved key, or turned off in Providers, routes with the Secondary model (routerKind).
  const jevOff = routerNow === 'jev' && (secondaryNow === 'off' || secondaryGone) && !(state.jev?.configured && state.jev.enabled !== false);
  note.textContent = routerNow === 'off' ? 'No router: Auto effort runs the model’s default effort.'
    : secondaryOff ? 'No router: the Router is the Secondary model, which is Off, so Auto effort runs the model’s default effort.'
    : routerNow === 'secondary' && secondaryGone ? 'No router: the Secondary model is unavailable, so Auto effort runs the model’s default effort.'
    : jevOff ? `No router: Jev has no key saved or is off in Providers, and the Secondary model is ${secondaryGone ? 'unavailable' : 'Off'}, so Auto effort runs the model’s default effort.` : '';
  note.classList.toggle('secondary-off', secondaryOff);
  note.hidden = !note.textContent;
}
for (const prefix of ['agent', 'hub']) {
  const dialog = $(`#${prefix}-dialog`);
  $(`#${prefix}-router`).onchange = () => { dialog.dataset.router = $(`#${prefix}-router`).value; renderBotSettings(prefix); };
  $(`#${prefix}-effort-cap`).onchange = () => { dialog.dataset.cap = $(`#${prefix}-effort-cap`).value; renderBotSettings(prefix); };
  for (const key of Object.keys(ROLE_ROWS)) {
    for (const picker of [`#${prefix}-${key}`, `#${prefix}-${key}-effort`]) {
      $(picker).onchange = event => {
        const select = $(`#${prefix}-${key}`), effort = $(`#${prefix}-${key}-effort`);
        // Auto keeps the step picked beside it; switching to Auto from a model starts at the default step. A model just
        // picked starts at the row's preferred effort when it offers it: the effort list beside it is still the old one,
        // so it saved the model's lowest effort (found 2026-11-20).
        const group = event.target === select && presetGroups(ROLE_ROWS[key].presets()).find(g => g.key === select.value);
        const choice = select.value === 'chat' ? (roleStep(key, effort.value) ? effort.value : 'chat')
          : group ? (group.variants.find(p => p.effort === effort.dataset.preferred) || group.variants[0]).id
          : modelEffortChoice(select, effort, ROLE_ROWS[key].presets());
        if (choice) { dialog.dataset[key] = choice; delete dialog.dataset[`${key}Choosing`]; }
        renderBotSettings(prefix);
      };
    }
    // The tick: off, or back to the last pick (Inherit while the creator has it on, else Auto when the model steps efforts).
    $(`#${prefix}-${key}-on`).onchange = () => {
      const d = dialog.dataset, from = prefix === 'agent' ? inheritedSettings(dialog) : null;
      const canAuto = botCanStepEffort(prefix);
      const inheritedExplicit = !!from?.[key] && from[key] !== 'off' && !roleStep(key, from[key]);
      const hadExplicit = !['off', 'inherit'].includes(d[key]) && !roleStep(key, d[key]);
      if (!$(`#${prefix}-${key}-on`).checked) {
        if (hadExplicit || (canAuto && roleStep(key, d[key]))) d[`${key}Last`] = d[key];
        if (!d[`${key}Choosing`] || hadExplicit || (!canAuto && (roleStep(key, d[key]) || (d[key] === 'inherit' && roleStep(key, from?.[key])))))
          d[key] = 'off';
        delete d[`${key}Choosing`];
      } else if (canAuto) {
        d[key] = from?.[key] && from[key] !== 'off' ? 'inherit' : d[`${key}Last`] || 'chat';
      } else if (inheritedExplicit) {
        d[key] = 'inherit';
      } else if (d[`${key}Last`] && !roleStep(key, d[`${key}Last`])) {
        d[key] = d[`${key}Last`];
      } else {
        d[`${key}Choosing`] = '1';
      }
      renderBotSettings(prefix);
    };
  }
  for (const picker of [`#${prefix}-reviewer`, `#${prefix}-reviewer-effort`]) {
    $(picker).onchange = event => {
      const select = $(`#${prefix}-reviewer`), effort = $(`#${prefix}-reviewer-effort`);
      // A model just picked starts at the preferred effort (high) when it offers it; the effort list beside it is the old model's.
      const group = event.target === select && presetGroups(state.presets || []).find(g => g.key === select.value);
      const choice = group ? (group.variants.find(p => p.effort === effort.dataset.preferred) || group.variants[0]).id
        : modelEffortChoice(select, effort, state.presets || []);
      if (choice) { dialog.dataset.reviewer = choice; delete dialog.dataset.reviewerChoosing; }
      renderBotSettings(prefix);
    };
  }
  // The Reviewer tick: off (remembering the model), or back to Inherit while the creator has one, else the last model,
  // else "Choose a model" while the saved value stays as it is.
  $(`#${prefix}-reviewer-on`).onchange = () => {
    const d = dialog.dataset, from = prefix === 'agent' ? inheritedSettings(dialog) : null;
    if (!$(`#${prefix}-reviewer-on`).checked) {
      if (reviewerModel(d.reviewer)) d.reviewerLast = d.reviewer;
      if (!d.reviewerChoosing || reviewerModel(d.reviewer)) d.reviewer = 'off';
      delete d.reviewerChoosing;
    } else if (reviewerModel(from?.reviewer)) d.reviewer = 'inherit';
    else if (d.reviewerLast) d.reviewer = d.reviewerLast;
    else d.reviewerChoosing = '1';
    renderBotSettings(prefix);
  };
  for (const picker of [`#${prefix}-secondary`, `#${prefix}-secondary-effort`]) {
    $(picker).onchange = () => {
      dialog.dataset.secondary = modelEffortChoice($(`#${prefix}-secondary`), $(`#${prefix}-secondary-effort`), state.chatScanPresets || []);
      renderBotSettings(prefix);
    };
  }
}

// The agent dialog's model list; the agent's saved model stays chosen, or shows as unavailable. Saving waits for it.
function renderAgentModels() {
  renderBotSettings('agent');
  const select = $('#agent-model');
  const mode = $('#agent-dialog').dataset.mode;
  if (providersConnecting().active) {
    showConnecting(select);
    $('#agent-effort').disabled = true;
    $('#agent-save').disabled = true;
    return;
  }

  const wasConnecting = select.dataset.signature === 'connecting';
  const groups = presetGroups(state.presets);
  const placeholder = new Option('Choose a model', '');
  placeholder.disabled = true;
  const options = [placeholder, ...groupedOptions(groups)];
  const group = groupOf(groups, mode);
  if (mode && mode !== 'auto' && !group)
    options.push(new Option(mode + ' (unavailable)', mode));
  fillPicker(select, options, group?.key || (mode === 'auto' ? '' : mode));
  showDialogEfforts(select, $('#agent-effort'), groups, mode, true);
  if (wasConnecting)
    $('#agent-save').disabled = false;
}

function agentChoice() {
  return dialogChoice($('#agent-model'), $('#agent-effort'), presetGroups(state.presets));
}

for (const picker of ['#agent-model', '#agent-effort']) {
  $(picker).onchange = () => {
    $('#agent-dialog').dataset.mode = agentChoice();
    clearUnsupportedAuto('agent');
    if (!$('#agent-dialog').dataset.editing) $('#agent-error').textContent = '';
    renderAgentModels();
  };
}

// The Hub dialog's model list: every enabled model can run the Hub. Saving waits for it.
function hubGroups() {
  return presetGroups((fleetState?.agentStates?.main || state).presets);
}

function renderHubModels() {
  renderBotSettings('hub');
  const select = $('#hub-model');
  if (providersConnecting().active) {
    showConnecting(select);
    $('#hub-effort').disabled = true;
    return;
  }

  const groups = hubGroups();
  const placeholder = new Option('Choose a model', '');
  placeholder.disabled = true;
  const mode = $('#hub-dialog').dataset.mode;
  const group = groupOf(groups, mode);
  fillPicker(select, [placeholder, ...groupedOptions(groups)], group?.key || '');
  showDialogEfforts(select, $('#hub-effort'), groups, mode, true);
}

function hubChoice() {
  return dialogChoice($('#hub-model'), $('#hub-effort'), hubGroups());
}

for (const picker of ['#hub-model', '#hub-effort']) {
  $(picker).onchange = () => {
    $('#hub-dialog').dataset.mode = hubChoice();
    clearUnsupportedAuto('hub');
    renderHubModels();
  };
}

function editHub(profile) {
  const main = fleetState?.agentStates?.main || state;
  const conversation = main.sessions?.find(session => session.id === main.conversationId);
  const dialog = $('#hub-dialog');
  dialog.dataset.workspace = conversation?.workspace || main.settings.workspace;
  dialog.dataset.access = conversation?.access || main.settings.access;
  $('#hub-name').value = profile.name;
  $('#hub-workspace').value = dialog.dataset.workspace;
  $('#hub-access').replaceChildren(...state.accessModes.map(mode => new Option(mode.label, mode.id)));
  $('#hub-access').value = dialog.dataset.access;
  $('#hub-dialog').dataset.mode = main.settings.mode === 'auto' ? main.hubMode : main.settings.mode;
  $('#hub-dialog').dataset.secondary = main.secondaryId || 'off';
  $('#hub-dialog').dataset.advisor = main.settings.advisorModel || 'chat';
  $('#hub-dialog').dataset.workers = main.settings.workerModel || 'off';
  $('#hub-dialog').dataset.reviewer = main.settings.reviewerModel || 'off';
  delete dialog.dataset.advisorLast; delete dialog.dataset.advisorChoosing;
  delete dialog.dataset.workersLast; delete dialog.dataset.workersChoosing;
  delete dialog.dataset.reviewerLast; delete dialog.dataset.reviewerChoosing;
  $('#hub-advisor').dataset.signature = ''; $('#hub-workers').dataset.signature = ''; $('#hub-reviewer').dataset.signature = '';
  $('#hub-dialog').dataset.router = main.routerKind || 'secondary';
  $('#hub-dialog').dataset.cap = main.settings.effortCap || 'high';
  $('#hub-secondary').dataset.signature = '';
  $('#hub-model').dataset.signature = '';
  $('#hub-model').replaceChildren();
  renderHubModels();
  hubEditor.start(true);
  renderSubBots($('#hub-subbots'), 'main', true);
  showRoutines($('#hub-routines'), 'main', true);
  $('#hub-error').textContent = '';
  $('#hub-dialog').showModal();
  $('#hub-name').select();
}
// Workspace and access are the main bot's settings; name and model go through renameHub. Each save sends only what changed.
const hubEditor = autosaveEditor($('#hub-dialog'), {
  read: () => ({ name: $('#hub-name').value, workspace: $('#hub-workspace').value.trim(), access: $('#hub-access').value,
    mode: $('#hub-dialog').dataset.mode, secondaryModel: $('#hub-dialog').dataset.secondary, advisorModel: $('#hub-dialog').dataset.advisor,
    workerModel: $('#hub-dialog').dataset.workers, reviewerModel: $('#hub-dialog').dataset.reviewer, router: $('#hub-dialog').dataset.router,
    effortCap: $('#hub-dialog').dataset.cap }),
  fill: saved => {
    $('#hub-name').value = saved.name;
    $('#hub-workspace').value = saved.workspace;
    $('#hub-access').value = saved.access;
    $('#hub-dialog').dataset.mode = saved.mode;
    Object.assign($('#hub-dialog').dataset, { secondary: saved.secondaryModel, advisor: saved.advisorModel, workers: saved.workerModel, reviewer: saved.reviewerModel, router: saved.router, cap: saved.effortCap });
    renderHubModels();
  },
  save: async (next, saved) => {
    const changed = Object.fromEntries(['workspace', 'access', 'secondaryModel', 'advisorModel', 'workerModel', 'reviewerModel', 'router', 'effortCap'].filter(key => next[key] !== saved[key]).map(key => [key, next[key]]));
    if (Object.keys(changed).length)
      applyState(await window.router.settings(changed, 'main'));
    // The model is checked only when it changed, so a rename still works while providers reconnect.
    if (next.name !== saved.name || next.mode !== saved.mode) {
      try { await api.renameHub({ name: next.name, ...(next.mode !== saved.mode ? { mode: next.mode } : {}) }); }
      catch (error) { if (Object.keys(changed).length) error.saved = { ...saved, ...changed }; throw error; }
    }
  },
});
$('#hub-form').onsubmit = event => {
  event.preventDefault();
  hubEditor.commit();
};
$('#agent-new').onclick = () => editAgent();
$('#agent-browse').onclick = async () => {
  try {
    const folder = await api.chooseWorkspace();
    if (folder) {
      $('#agent-workspace').value = folder;
      agentEditor.commit();
    }
  } catch (error) { $('#agent-error').textContent = error.message; }
};
// Inherit hides the folder and leaves it out of the form's checks; the runner works out the inherited one.
function showInherit() {
  const inherit = $('#agent-inherit').checked;
  $('#agent-workspace-row').hidden = inherit;
  $('#agent-workspace').disabled = inherit;
}
$('#agent-inherit').onchange = showInherit;
$('#hub-browse').onclick = async () => {
  try {
    const folder = await api.chooseWorkspace();
    if (folder) {
      $('#hub-workspace').value = folder;
      hubEditor.commit();
    }
  } catch (error) { $('#hub-error').textContent = error.message; }
};
const agentForm = () => ({ id: $('#agent-dialog').dataset.agentId || undefined, name: $('#agent-name').value,
  instructions: $('#agent-instructions').value, workspace: $('#agent-workspace').value, inheritWorkspace: $('#agent-inherit').checked,
  mode: $('#agent-dialog').dataset.mode, access: $('#agent-access').value, secondaryModel: $('#agent-dialog').dataset.secondary || 'inherit',
  advisorModel: $('#agent-dialog').dataset.advisor || 'inherit', workerModel: $('#agent-dialog').dataset.workers || 'inherit',
  reviewerModel: $('#agent-dialog').dataset.reviewer || 'inherit',
  router: $('#agent-dialog').dataset.router || 'inherit', effortCap: $('#agent-dialog').dataset.cap || 'inherit' });
const agentEditor = autosaveEditor($('#agent-dialog'), {
  read: agentForm,
  fill: saved => {
    $('#agent-name').value = saved.name;
    $('#agent-instructions').value = saved.instructions;
    $('#agent-workspace').value = saved.workspace;
    $('#agent-inherit').checked = saved.inheritWorkspace;
    showInherit();
    $('#agent-dialog').dataset.mode = saved.mode;
    Object.assign($('#agent-dialog').dataset, { secondary: saved.secondaryModel, advisor: saved.advisorModel, workers: saved.workerModel, reviewer: saved.reviewerModel, router: saved.router, cap: saved.effortCap });
    renderAgentModels();
    $('#agent-access').value = saved.access;
  },
  save: async next => { const saved = await api.saveAgent(next); showPendingEdit(next.name, !!saved?.pendingEdit); },
});
$('#agent-form').onsubmit = async event => {
  event.preventDefault();
  if ($('#agent-dialog').dataset.editing)
    return agentEditor.commit();
  // A chat still on the retired Auto preselects no model; say so rather than send an empty one.
  if (!agentChoice()) {
    $('#agent-error').textContent = 'Choose a model for this bot.';
    return $('#agent-model').focus();
  }

  $('#agent-save').disabled = true; $('#agent-save').textContent = 'Saving…';
  try {
    const mode = agentChoice();
    $('#agent-dialog').dataset.mode = mode;
    clearUnsupportedAuto('agent');
    const profile = await api.saveAgent({ ...agentForm(), mode });
    $('#agent-dialog').close(); applyState(await api.bootstrap()); await selectAgent(profile.id);
  } catch (error) { $('#agent-error').textContent = error.message; }
  finally { $('#agent-save').disabled = false; $('#agent-save').textContent = 'Create agent'; }
};
async function agentAction(event) {
  const button = event.target.closest('button[data-agent]');
  if (!button || button.disabled) return;
  const id = button.dataset.agent, profile = state.agents.find(a => a.id === id);
  if (event.target.closest('.agent-bell') || button.dataset.action === 'alerts') return openBotAlerts(id, button);
  try {
    if (button.dataset.action === 'edit') return id === 'main' ? editHub(profile) : editAgent(profile);
    // The bot's activity log: every chat message, tool call and helper step (src/activity-log.cjs).
    if (button.dataset.action === 'log') {
      if (!api.openActivityLog) throw new Error('Open the activity log in the desktop app.');
      return await api.openActivityLog(id);
    }
    if (button.dataset.action === 'delete') {
      window.getSelection()?.removeAllRanges();
      delete $('#delete-dialog').dataset.groupId;
      $('#delete-heading').textContent = 'Delete agent?';
      $('#delete-description').textContent = agentDeleteText;
      $('#delete-dialog').dataset.agentId = id; $('#delete-title').textContent = profile.name;
      const subBots = subBotsOf(id);
      $('#delete-subbots').hidden = !subBots.length;
      $('#delete-subbots').textContent = `The bots it made go with it: ${subBots.map(agent => agent.name).join(', ')}.`;
      $('#delete-error').hidden = true; $('#delete-dialog').showModal(); return;
    }
    if (button.dataset.action === 'stop') {
      const contexts = [fleetState.agentStates[id], fleetState.executionStates?.[id]].filter(Boolean);
      const queued = contexts.flatMap(worker => worker.sessions).find(chat => chat.delegation?.state === 'queued');
      const target = profile.busy || queued?.delegation.id || contexts.flatMap(worker => worker.waitingForAgents || [])[0];
      if (target) await window.router.stop(target);
      return;
    }
    $('#agents-dialog').close();
    await selectAgent(id);
  } catch (error) { notify(error); }
}
$('#agent-list').onclick = agentAction;
$('#main-agent-list').onclick = agentAction;
$('#agent-cards').onclick = agentAction;
const agentMenu = $('#agent-menu');
let agentMenuOpener;
function closeAgentMenu(restoreFocus = false) {
  if (agentMenu.matches(':popover-open')) agentMenu.hidePopover();
  if (restoreFocus) agentMenuOpener?.focus();
}
function canClearAgent(id) {
  const profile = (state.agents || [{ id: 'main' }]).find(agent => agent.id === id);
  return !!profile && !isSubBot(profile);
}
function clearAgentDisabled(id) {
  const profile = state.agents?.find(agent => agent.id === id);
  const worker = fleetState?.agentStates?.[id] || (id === selectedAgent ? state : null);
  const execution = fleetState?.executionStates?.[id];
  const conversationId = worker?.conversationId ?? (id === selectedAgent && !current()?.group ? selectedId : null);
  return !conversationId || !!profile?.busy || !!worker?.requests?.length || !!execution?.busy || !!execution?.requests?.length
    || deletingAgent || (id === selectedAgent && (submitting || readingImages || changingPermissions));
}
// An Auto effort mode's label: its model, then Auto effort.
function autoEffortLabel(mode) {
  const auto = HarnessAgentState.parseAutoEffort(mode);
  return auto ? `${groupOf(presetGroups(), mode)?.label || auto.model} · Auto effort` : null;
}
function preferredMode(group, effort = $('#effort')) {
  // A model with one effort has no Auto effort (fillEfforts hides it): that effort is saved.
  if (effort.value === 'auto' && group.variants.length > 1)
    return HarnessAgentState.autoEffortMode(group.provider, group.variants[0].model);
  return (group.variants.find(p => (p.effort || '') === effort.value) || group.variants.find(p => p.effort === 'medium') || group.variants[0]).id;
}
const groupSession = id => (fleetState?.agentStates?.main?.sessions || state.sessions).find(chat => chat.id === id);
const agentDeleteText = $('#delete-description').textContent;
function confirmGroupDelete(session) {
  const dialog = $('#delete-dialog');
  delete dialog.dataset.agentId;
  dialog.dataset.groupId = session.id;
  $('#delete-heading').textContent = 'Delete group?';
  $('#delete-title').textContent = session.title;
  $('#delete-description').textContent = 'Remove this group chat and its messages from the app. Its bots stay.';
  $('#delete-subbots').hidden = true;
  $('#delete-error').hidden = true;
  dialog.showModal();
}

function agentContextMenu(event) {
  const entry = event.target.closest('.agent-nav, .agent-card');
  // Group rows carry their own options; bot rows mirror their Overview card's actions plus Clear chat.
  const group = entry?.dataset.group;
  const id = group ? null : entry?.dataset.agent || entry?.querySelector('button[data-agent]')?.dataset.agent;
  if (!id && !group) return;
  event.preventDefault();
  const replying = group && !!groupSession(group)?.groupTurn;
  const actions = group
    ? [{ action: 'open' }, { action: 'edit' }, { action: 'delete', disabled: replying }]
    : [...$('#agent-cards').querySelectorAll('button[data-agent]')].filter(button => button.dataset.agent === id)
      .map(button => ({ action: button.dataset.action, disabled: button.disabled }));
  if (!group && canClearAgent(id)) {
    const insertAt = actions.findIndex(item => item.action === 'delete' || item.action === 'stop');
    actions.splice(insertAt < 0 ? actions.length : insertAt, 0, { action: 'clear', disabled: clearAgentDisabled(id) });
  }
  closeAgentMenu();
  agentMenuOpener = entry.matches('button') ? entry : entry.querySelector('button[data-agent]');
  const labels = { open: 'Open', alerts: 'Notifications', log: 'Open activity log', rename: 'Rename', edit: 'Edit', clear: 'Clear chat', stop: 'Stop', delete: 'Delete' };
  agentMenu.replaceChildren(...actions.map(({ action, disabled }) => {
    const item = element('button', 'agent-menu-item', labels[action]);
    item.type = 'button'; item.tabIndex = -1; item.setAttribute('role', 'menuitem');
    if (group) item.dataset.group = group;
    else item.dataset.agent = id;
    item.dataset.action = action; item.disabled = !!disabled;
    return item;
  }));
  (entry.closest('dialog') || document.body).append(agentMenu);
  const anchor = agentMenuOpener.getBoundingClientRect();
  const keyboard = event.type === 'keydown';
  agentMenu.style.left = '0px'; agentMenu.style.top = '0px';
  agentMenu.showPopover();
  agentMenu.style.left = `${Math.max(8, Math.min(keyboard ? anchor.left : event.clientX, document.documentElement.clientWidth - agentMenu.offsetWidth - 8))}px`;
  agentMenu.style.top = `${Math.max(8, Math.min(keyboard ? anchor.bottom : event.clientY, document.documentElement.clientHeight - agentMenu.offsetHeight - 8))}px`;
  agentMenu.tabIndex = -1; agentMenu.focus();
}
agentMenu.addEventListener('click', event => {
  const item = event.target.closest('button');
  if (!item || item.disabled) return;
  if (item.dataset.group) {
    closeAgentMenu(true);
    const session = groupSession(item.dataset.group);
    if (!session)
      return;

    if (item.dataset.action === 'edit') editGroup(session);
    else if (item.dataset.action === 'delete') confirmGroupDelete(session);
    else selectAgent('main', session.id).catch(notify);
    return;
  }
  if (item.dataset.action === 'clear') {
    closeAgentMenu(true);
    clearConversation(item.dataset.agent).catch(notify);
    return;
  }
  const target = [...$('#agent-cards').querySelectorAll('button[data-agent]')].find(button => button.dataset.agent === item.dataset.agent && button.dataset.action === item.dataset.action && !button.disabled);
  closeAgentMenu(true); target?.click();
});
// Manual popover: on Linux Chromium fires contextmenu on right mouse-down, so popover="auto" light-dismisses
// the menu on the matching right mouse-up unless the pointer moved onto the menu first.
document.addEventListener('pointerdown', event => {
  if (agentMenu.matches(':popover-open') && !agentMenu.contains(event.target)) closeAgentMenu();
}, true);
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && agentMenu.matches(':popover-open')) {
    event.preventDefault(); event.stopPropagation(); closeAgentMenu(true);
  }
}, true);
document.addEventListener('beforetoggle', event => {
  if (event.newState === 'open' && event.target !== agentMenu && event.target !== savedPopup && agentMenu.matches(':popover-open')) closeAgentMenu();
}, true);
agentMenu.addEventListener('contextmenu', event => event.preventDefault());
agentMenu.addEventListener('keydown', event => {
  const items = [...agentMenu.querySelectorAll('button:not(:disabled)')];
  const index = items.indexOf(document.activeElement);
  if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    items[next]?.focus();
  } else if (event.key === 'Escape') {
    event.preventDefault(); event.stopPropagation(); closeAgentMenu(true);
  } else if (event.key === 'Tab') closeAgentMenu(true);
  else if (event.key === ' ') { event.preventDefault(); document.activeElement?.click(); }
});
for (const container of [$('#agent-list'), $('#main-agent-list'), $('#group-list'), $('#agent-cards')]) {
  container.addEventListener('contextmenu', agentContextMenu);
  container.addEventListener('keydown', event => {
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) agentContextMenu(event);
  });
}
let agentRenderKey = '';
// Each bot's bell: messages, notices and Harness steps (grey), warnings (orange), failed tool calls and other failures (red).
// Each entry stays unread (a dot) until hovered. Read keys are kept per bot in localStorage; botAlertsSeen is the
// older per-bot time below which everything counts as read. A key carries the level, so a step that later fails is new again.
const BELL_ICON = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0"/></svg>';
const ALERT_LEVELS = ['info', 'warning', 'error'];
const ALERT_FAILED = /fail|error/i;
const ALERT_TOOLS = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'webSearch', 'imageGeneration']);
const storedAlerts = name => { try { return JSON.parse(localStorage.getItem(name)) || {}; } catch { return {}; } };
const botAlerts = { popover: $('#bot-alerts'), id: null, seen: storedAlerts('botAlertsSeen'), read: storedAlerts('botAlertsRead'),
  cleared: storedAlerts('botAlertsCleared') };
const alertId = entry => entry.key + ':' + entry.level;
// Clear hides every entry the bell lists now; later entries, and a cleared condition that comes back, show again.
// ponytail: cleared keys are kept per entry (pruned to the bot's current history); switch to a time mark if a bot's history grows huge.
function clearAlerts(id) {
  botAlerts.cleared[id] = allAlertEntries(id).map(alertId);
  localStorage.setItem('botAlertsCleared', JSON.stringify(botAlerts.cleared));
  saveAlertsRead(id, []);
  fillBotAlerts();
}
// Read keys as a set per saved list (saveAlertsRead replaces the list): a list scanned once per entry cost O(entries²).
const readSets = new WeakMap();
function readKeys(id) {
  const list = botAlerts.read[id] || [];
  let keys = readSets.get(list);
  if (!keys) readSets.set(list, keys = new Set(list));
  return keys;
}
const alertRead = (id, entry) => (!entry.current && entry.at <= (botAlerts.seen[id] || 0)) || readKeys(id).has(entry.key + ':' + entry.level);
function saveAlertsRead(id, keys) {
  botAlerts.read[id] = keys;
  localStorage.setItem('botAlertsRead', JSON.stringify(botAlerts.read));
  agentRenderKey = '';
  renderAgents();
}
function markAllAlertsRead(id) {
  saveAlertsRead(id, botAlertEntries(id).map(entry => entry.key + ':' + entry.level));
  fillBotAlerts();
}
function markAlertRead(id, entry, row) {
  if (alertRead(id, entry)) return;
  // Keys of entries that are gone are dropped, so a cleared condition (needs input) is new when it comes back.
  const live = new Set(botAlertEntries(id).map(other => other.key + ':' + other.level));
  row.classList.remove('unread');
  saveAlertsRead(id, [...(botAlerts.read[id] || []).filter(key => live.has(key)), entry.key + ':' + entry.level]);
}
const alertMenu = element('div', 'bot-alert-menu');
alertMenu.setAttribute('role', 'menu'); alertMenu.hidden = true;
const alertCopy = element('button', 'agent-menu-item', 'Copy');
alertCopy.type = 'button'; alertCopy.setAttribute('role', 'menuitem');
alertMenu.append(alertCopy);
alertCopy.onclick = async () => {
  alertMenu.hidden = true;
  try { await api.copyText(alertMenu.dataset.text); } catch (error) { notify(error); }
};
botAlerts.popover.addEventListener('contextmenu', event => {
  const row = event.target.closest('.bot-alert');
  if (!row) return;
  event.preventDefault();
  alertMenu.dataset.text = row.dataset.copy;
  alertMenu.hidden = false;
  alertMenu.style.left = `${Math.min(event.clientX, document.documentElement.clientWidth - alertMenu.offsetWidth - 8)}px`;
  alertMenu.style.top = `${Math.min(event.clientY, document.documentElement.clientHeight - alertMenu.offsetHeight - 8)}px`;
  alertCopy.focus();
});
botAlerts.popover.addEventListener('click', event => { if (!alertMenu.contains(event.target)) alertMenu.hidden = true; });
botAlerts.popover.addEventListener('scroll', () => { alertMenu.hidden = true; });
botAlerts.popover.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !alertMenu.hidden) { event.preventDefault(); event.stopPropagation(); alertMenu.hidden = true; }
});
botAlerts.popover.addEventListener('toggle', event => { if (event.newState === 'closed') alertMenu.hidden = true; });
// "Bash · Run the tests" rather than "Claude CLI · Bash · completed": what the call worked on, from its input.
// Colour shows success; the status is spelled out only when the call did not succeed.
function toolAlertTitle(item, level) {
  // The state carries a step's subject in place of its input (Controller.snapshot); a step with its input shows as before.
  const input = item.arguments && typeof item.arguments === 'object' ? item.arguments : {};
  const subject = item.subject || ['description', 'command', 'file_path', 'path', 'pattern', 'url', 'query', 'prompt']
    .map(name => input[name]).find(value => typeof value === 'string' && value.trim());
  const status = level === 'info' ? '' : ` · ${item.status === 'declined' ? 'declined' : 'failed'}`;
  return `${item.tool}${subject ? ' · ' + subject.replace(/\s+/g, ' ').trim().slice(0, 200) : ''}${status}`;
}
function imageGenerationFailureText(failure) {
  if (!failure) return 'Image generation failed.';
  if (failure.type === 'usageLimitExceeded') {
    if (Number.isFinite(failure.resetsAt)) {
      const ms = failure.resetsAt < 1e12 ? failure.resetsAt * 1000 : failure.resetsAt;
      return `Image generation limit reached (resets ${new Date(ms).toLocaleString()}).`;
    }
    return 'Image generation limit reached.';
  }
  return failure.message || 'Image generation failed.';
}
const IMAGE_GEN_RUNNING = new Set(['inProgress', 'in_progress', 'generating', 'running', 'pending']);
function alertOf(item) {
  const failed = ALERT_FAILED.test(item.status || '') || !!item.error || !!item.failure;
  const level = failed ? 'error' : item.status === 'declined' ? 'warning' : 'info';
  switch (item.type) {
    case 'commandExecution': return { level: item.exitCode ? 'error' : level, title: `${item.status === 'inProgress' ? 'Running' : item.exitCode || failed ? 'Failed' : 'Ran'} · ${item.command}` };
    case 'fileChange': return { level, title: `${item.status === 'inProgress' ? 'Editing' : 'Changed'} ${item.changes?.length || 0} file${item.changes?.length === 1 ? '' : 's'}` };
    case 'mcpToolCall': case 'dynamicToolCall': return { level, title: toolAlertTitle(item, level) };
    case 'webSearch': return { level, title: `Web search · ${item.query || item.action?.query || ''}` };
    case 'imageGeneration': return { level, title: failed ? imageGenerationFailureText(item.failure)
      : IMAGE_GEN_RUNNING.has(item.status) ? 'Generating image…'
      : `Generated image${item.revisedPrompt ? ' · ' + item.revisedPrompt.replace(/\s+/g, ' ').trim().slice(0, 160) : ''}` };
    case 'toolStep': return { level, title: item.title };
    case 'contextCompaction': return { level: 'info', title: 'Conversation context compacted' };
    case 'agentMail': return { level: 'info', title: `${item.kind === 'answer' ? 'Answer' : item.kind === 'question' ? 'Question' : 'Message'} from ${item.fromName}` };
    case 'notice': return { level: item.groupFailure ? 'error' : item.skillStoreWarning || item.comparisonWarning || (item.workspaceTrust && !item.trustedAt) ? 'warning' : 'info', title: item.text };
    case 'userMessage': return item.error ? { level: 'error', title: `Not sent: ${item.error}` } : null;
    default: return null;
  }
}
function botAlertEntries(id) {
  const cleared = new Set(botAlerts.cleared[id] || []);
  return allAlertEntries(id).filter(entry => !cleared.has(alertId(entry)));
}
// The bell is worked out again only for what changed: a chat's entries are kept with its message list, a bot's with its
// chat list, and its badge with those and its read and cleared lists. State updates replace changed chats and lists and
// keep the rest (keepSessions, mergeChat); every bot's badge from scratch took about 10.5 ms of each sidebar redraw
// (15 bots, 2026-11-13).
const EMPTY_ARRAY = Object.freeze([]);
const chatAlerts = new WeakMap(), chatAlertsById = new Map(), botAlertLists = new Map(), botBadges = new Map();
function chatAlertEntries(chat) {
  const items = chat.items;
  if (!items?.length) {
    if (chat.id) chatAlertsById.delete(chat.id);
    return { title: chat.title, created: chat.created, entries: EMPTY_ARRAY, at: chat.created || 0 };
  }
  const kept = chatAlerts.get(items);
  if (kept && kept.title === chat.title && kept.created === chat.created) return kept;
  const baseAt = chat.created || 0;
  const cached = chat.id ? chatAlertsById.get(chat.id) : null;
  let matchLen = 0;
  if (cached && cached.title === chat.title && cached.created === chat.created) {
    const limit = Math.min(cached.items.length, items.length);
    while (matchLen < limit && items[matchLen] === cached.items[matchLen]) matchLen++;
  }
  const entries = matchLen > 0 ? cached.entries.slice(0, cached.entryOffsets[matchLen - 1]) : [];
  let at = matchLen > 0 ? cached.runningAts[matchLen - 1] : baseAt;
  const entryOffsets = new Int32Array(items.length);
  const runningAts = new Float64Array(items.length);
  if (matchLen > 0) {
    entryOffsets.set(cached.entryOffsets.subarray(0, matchLen));
    runningAts.set(cached.runningAts.subarray(0, matchLen));
  }
  for (let i = matchLen; i < items.length; i++) {
    const item = items[i];
    at = Math.max(at, item.createdAt || 0);
    const alert = !item.internal && alertOf(item);
    // Tool calls show only when they fail or are declined; messages, notices and Harness's own steps show in grey.
    if (alert?.title && !(ALERT_TOOLS.has(item.type) && alert.level === 'info')) entries.push({ ...alert, key: item.id, at, chat: chat.title });
    entryOffsets[i] = entries.length;
    runningAts[i] = at;
  }
  const result = { title: chat.title, created: chat.created, entries, at };
  chatAlerts.set(items, result);
  if (chat.id) chatAlertsById.set(chat.id, { items, title: chat.title, created: chat.created, entries, at, entryOffsets, runningAts });
  return result;
}
function allAlertEntries(id) {
  const worker = fleetState?.agentStates?.[id] || state, background = fleetState?.executionStates?.[id];
  const key = [worker.sessions, worker.sessions.length, background?.sessions, background?.sessions.length, !!worker.requests?.length, worker.connection, worker.error];
  const kept = botAlertLists.get(id);
  if (kept?.key.every((value, index) => value === key[index])) return kept.entries;
  const chats = new Map();
  for (const context of [worker, background].filter(Boolean))
    for (const chat of context.sessions) chats.set(chat.id, chat);
  const entries = [];
  for (const chat of chats.values()) {
    const { entries: own, at } = chatAlertEntries(chat);
    entries.push(...own);
    if (chat.error) entries.push({ level: 'error', title: `Turn failed: ${chat.error}`, key: chat.id + ':error', at, chat: chat.title });
    else if (turnWarning(chat)) entries.push({ level: 'warning', title: `Warning: ${turnWarning(chat)}`, key: chat.id + ':warning', at, chat: chat.title });
  }
  entries.sort((a, b) => b.at - a.at);
  const current = [];
  if (worker.requests?.length) current.push({ level: 'warning', title: 'Needs input', key: id + ':requests', current: true });
  if (!['ready', 'connecting'].includes(worker.connection) && worker.error) current.push({ level: 'error', title: worker.error, key: id + ':connection', current: true });
  const all = [...current, ...entries];
  botAlertLists.set(id, { key, entries: all });
  return all;
}
function alertBadge(id) {
  const entries = allAlertEntries(id), key = [entries, botAlerts.cleared[id], botAlerts.read[id], botAlerts.seen[id]];
  const kept = botBadges.get(id);
  if (kept?.key.every((value, index) => value === key[index])) return kept.badge;
  const unseen = botAlertEntries(id).filter(entry => !alertRead(id, entry));
  const badge = { count: unseen.length, level: ALERT_LEVELS[Math.max(0, ...unseen.map(entry => ALERT_LEVELS.indexOf(entry.level)))] };
  botBadges.set(id, { key, badge });
  return badge;
}
function fillBotAlerts() {
  const id = botAlerts.id, entries = botAlertEntries(id);
  const name = state.agents?.find(agent => agent.id === id)?.name || 'Bot';
  const list = element('ol', 'bot-alerts-list');
  // ponytail: newest 200 only; add paging if a bot's history needs more.
  for (const entry of entries.slice(0, 200)) {
    const row = element('li', `bot-alert ${entry.level}${alertRead(id, entry) ? '' : ' unread'}`);
    row.append(element('span', 'bot-alert-title', entry.title));
    const meta = [entry.current ? 'Now' : entry.at ? new Date(entry.at).toLocaleString() : '', entry.chat].filter(Boolean).join(' · ');
    if (meta) row.append(element('small', 'muted', meta));
    row.title = entry.title;
    row.dataset.copy = meta ? `${entry.title}
${meta}` : entry.title;
    row.onmouseenter = () => markAlertRead(id, entry, row);
    list.append(row);
  }
  const scroll = botAlerts.popover.scrollTop;
  const head = element('div', 'bot-alerts-head'), markAll = element('button', 'compact-action', 'Mark all as read');
  markAll.type = 'button'; markAll.disabled = entries.every(entry => alertRead(id, entry));
  markAll.onclick = () => markAllAlertsRead(id);
  const clear = element('button', 'compact-action', 'Clear');
  clear.type = 'button'; clear.disabled = !entries.length;
  clear.onclick = () => clearAlerts(id);
  const actions = element('div', 'bot-alerts-actions');
  actions.append(markAll, clear);
  head.append(element('h3', '', `${name} · Notifications`), actions);
  botAlerts.popover.replaceChildren(head, entries.length ? list : element('p', 'muted', 'Nothing yet.'), alertMenu);
  botAlerts.popover.scrollTop = scroll;
}
function openBotAlerts(id, anchor) {
  closeAgentMenu();
  botAlerts.id = id;
  // From Overview or the row menu the anchor may be hidden; fall back to the bot's sidebar row.
  if (!anchor.getClientRects().length) anchor = [...document.querySelectorAll('.agent-nav[data-agent]')].find(node => node.dataset.agent === id) || anchor;
  (anchor.closest('dialog[open]') || document.body).append(botAlerts.popover);
  fillBotAlerts();
  const popover = botAlerts.popover, rect = anchor.getBoundingClientRect();
  popover.style.left = '0px'; popover.style.top = '0px';
  popover.showPopover();
  const width = document.documentElement.clientWidth, height = document.documentElement.clientHeight;
  popover.style.left = `${Math.max(8, Math.min(rect.width ? rect.right + 6 : (width - popover.offsetWidth) / 2, width - popover.offsetWidth - 8))}px`;
  popover.style.top = `${Math.max(8, Math.min(rect.height ? rect.top : 80, height - popover.offsetHeight - 8))}px`;
}
// Sidebar sort and filter, kept across launches. Sub-bots still show under their creator.
const BOT_SORTS = {
  default: { label: 'Default order' },
  name: { label: 'Name (A–Z)', compare: (a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }) },
  recent: { label: 'Your latest message', compare: (a, b) => b.lastUserAt - a.lastUserAt || a.name.localeCompare(b.name) },
  oldest: { label: 'Longest without a message', compare: (a, b) => a.lastUserAt - b.lastUserAt || a.name.localeCompare(b.name) },
};
const BOT_FILTERS = {
  all: { label: 'All bots', test: () => true },
  working: { label: 'Working', test: status => ['Working', 'Waiting', 'Queued', 'Starting'].includes(status) },
  attention: { label: 'Needs attention', test: status => ['Needs input', 'Paused', 'Connection needed'].includes(status) },
  ready: { label: 'Idle', test: status => status === 'Ready' },
};
// New users see the bot they last messaged at the top; a sort chosen in the menu is kept.
let botSort = BOT_SORTS[localStorage.getItem('botSort')] ? localStorage.getItem('botSort') : 'recent';
let botFilter = BOT_FILTERS[localStorage.getItem('botFilter')] ? localStorage.getItem('botFilter') : 'all';
const sortMenu = $('#agent-sort-menu');
function renderSortMenu() {
  const group = (title, options, value, kind) => [element('div', 'agent-sort-heading', title), ...Object.entries(options).map(([id, option]) => {
    const item = element('button', 'agent-menu-item', option.label);
    item.type = 'button'; item.tabIndex = -1; item.setAttribute('role', 'menuitemradio');
    item.setAttribute('aria-checked', String(id === value)); item.dataset[kind] = id;
    return item;
  })];
  sortMenu.replaceChildren(...group('Sort by', BOT_SORTS, botSort, 'sort'), ...group('Show', BOT_FILTERS, botFilter, 'filter'));
}
// popovertarget keeps the button out of light dismiss; the click opens the menu here so it can be placed first.
$('#agent-sort').onclick = event => {
  event.preventDefault();
  if (sortMenu.matches(':popover-open')) return sortMenu.hidePopover();
  renderSortMenu();
  sortMenu.style.left = '0px'; sortMenu.style.top = '0px';
  sortMenu.showPopover();
  const anchor = $('#agent-sort').getBoundingClientRect();
  sortMenu.style.left = `${Math.max(8, Math.min(anchor.left, document.documentElement.clientWidth - sortMenu.offsetWidth - 8))}px`;
  sortMenu.style.top = `${Math.max(8, Math.min(anchor.bottom + 4, document.documentElement.clientHeight - sortMenu.offsetHeight - 8))}px`;
  sortMenu.querySelector('[aria-checked="true"]')?.focus();
};
sortMenu.addEventListener('toggle', event => $('#agent-sort').setAttribute('aria-expanded', String(event.newState === 'open')));
sortMenu.addEventListener('click', event => {
  const item = event.target.closest('button');
  if (!item) return;
  if (item.dataset.sort) localStorage.setItem('botSort', botSort = item.dataset.sort);
  if (item.dataset.filter) localStorage.setItem('botFilter', botFilter = item.dataset.filter);
  for (const other of sortMenu.querySelectorAll(item.dataset.sort ? '[data-sort]' : '[data-filter]'))
    other.setAttribute('aria-checked', String(other === item));
  renderAgents();
});
sortMenu.addEventListener('keydown', event => {
  const items = [...sortMenu.querySelectorAll('button')];
  const index = items.indexOf(document.activeElement);
  if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    items[next]?.focus();
  } else if (event.key === 'Escape') {
    event.preventDefault(); event.stopPropagation(); sortMenu.hidePopover(); $('#agent-sort').focus();
  } else if (event.key === 'Tab') sortMenu.hidePopover();
  else if (event.key === ' ') { event.preventDefault(); document.activeElement?.click(); }
});
$('#agent-search').addEventListener('input', () => renderAgents());
$('#agent-search').addEventListener('keydown', event => {
  if (event.key === 'Escape') { event.preventDefault(); event.target.value = ''; renderAgents(); }
});
// Unread replies: a bot whose latest reply came after you last had its chat open (in a focused window) shows an aura
// around its icon. The time of the last reply seen is kept per bot in localStorage; a bot seen for the first time starts
// read, so nothing glows after an update. A working bot shows its working animation instead.
const repliesSeen = storedAlerts('botRepliesSeen');
function replyUnread(id, at, status) {
  if (repliesSeen[id] === undefined || (id === selectedAgent && document.hasFocus())) {
    if (repliesSeen[id] !== at) { repliesSeen[id] = at; localStorage.setItem('botRepliesSeen', JSON.stringify(repliesSeen)); }
    return false;
  }
  return at > repliesSeen[id] && status !== 'Working';
}
window.addEventListener('focus', () => { if (state) renderAgents(); });

const EMPTY_CHAT_STATS = Object.freeze({ hasPendingReply: false, pendingReplies: EMPTY_ARRAY, comparisonBatches: new Set(), lastUserAt: 0, latestReply: undefined });
const chatStatsByItems = new WeakMap();
const chatStatsById = new Map();
function isReplyPreviewItem(item) {
  return !!(item.text && ((item.type === 'agentMessage' && item.phase !== 'commentary') ||
    (item.type === 'agentResult' && !item.internal && !item.superseded)));
}
function scanChatStats(items, startIdx, seed) {
  let lastUserAt = seed.lastUserAt;
  let latestReply = seed.latestReply;
  let pendingReplies = seed.pendingReplies;
  let pendingCopied = false;
  let comparisonBatches = seed.comparisonBatches;
  let batchesCopied = false;
  let prefix = null;

  for (let i = startIdx; i < items.length; i++) {
    if (i === items.length - 1) {
      prefix = { lastUserAt, latestReply, pendingReplies, comparisonBatches };
      // Keep prefix collections immutable if the last item mutates pendingReplies or comparisonBatches.
      pendingCopied = false;
      batchesCopied = false;
    }
    const item = items[i];
    if (item.type === 'userMessage' && !item.routineRun && item.createdAt > lastUserAt) lastUserAt = item.createdAt;
    if (isReplyPreviewItem(item)) latestReply = item;
    if (item.pendingReply) {
      if (!pendingCopied) { pendingReplies = pendingReplies.slice(); pendingCopied = true; }
      pendingReplies.push(item.pendingReply);
    }
    if (item.comparisonId && item.hubBatch) {
      if (!batchesCopied) { comparisonBatches = new Set(comparisonBatches); batchesCopied = true; }
      comparisonBatches.add(item.hubBatch.id);
    }
  }
  return {
    stats: { hasPendingReply: pendingReplies.length > 0, pendingReplies, comparisonBatches, lastUserAt, latestReply },
    prefix,
  };
}
function chatItemStats(chat) {
  const items = chat?.items;
  if (!items?.length) {
    if (chat?.id) chatStatsById.delete(chat.id);
    return EMPTY_CHAT_STATS;
  }
  const exact = chatStatsByItems.get(items);
  if (exact) return exact;

  const cached = chat.id ? chatStatsById.get(chat.id) : null;
  let scanned = null;
  if (cached && items.length > 0 && cached.items.length > 0 && items.length >= cached.items.length - 1) {
    const prefixLimit = cached.items.length - 1;
    let prefixMatch = true;
    for (let i = 0; i < prefixLimit; i++) {
      if (items[i] !== cached.items[i]) { prefixMatch = false; break; }
    }
    if (prefixMatch) {
      if (items.length >= cached.items.length && items[prefixLimit] === cached.items[prefixLimit]) {
        scanned = scanChatStats(items, cached.items.length, cached.stats);
        if (!scanned.prefix) scanned.prefix = cached.prefix;
      } else if (cached.prefix) {
        scanned = scanChatStats(items, prefixLimit, cached.prefix);
      }
    }
  }
  if (!scanned) {
    scanned = scanChatStats(items, 0, { lastUserAt: 0, latestReply: undefined, pendingReplies: [], comparisonBatches: new Set() });
  }
  chatStatsByItems.set(items, scanned.stats);
  if (chat.id) chatStatsById.set(chat.id, { items, stats: scanned.stats, prefix: scanned.prefix });
  return scanned.stats;
}

function pruneChatCaches(fleet) {
  if (!fleet) return;
  if (!chatAlertsById.size && !chatStatsById.size && !botAlertLists.size && !botBadges.size) return;
  const liveSessions = new Set();
  const liveAgents = new Set();
  if (fleet.agentStates || fleet.executionStates) {
    for (const group of [fleet.agentStates, fleet.executionStates]) {
      if (!group) continue;
      for (const [agentId, context] of Object.entries(group)) {
        liveAgents.add(agentId);
        for (const chat of context?.sessions || []) if (chat?.id) liveSessions.add(chat.id);
      }
    }
  } else {
    for (const chat of fleet.sessions || []) if (chat?.id) liveSessions.add(chat.id);
  }
  for (const id of chatAlertsById.keys()) if (!liveSessions.has(id)) chatAlertsById.delete(id);
  for (const id of chatStatsById.keys()) if (!liveSessions.has(id)) chatStatsById.delete(id);
  if (liveAgents.size) {
    for (const id of botAlertLists.keys()) if (!liveAgents.has(id)) botAlertLists.delete(id);
    for (const id of botBadges.keys()) if (!liveAgents.has(id)) botBadges.delete(id);
  }
}

const SPIN_MS = 5000; // one full turn of a working bot's icon (style.css agent-spin)
function renderAgents() {
  const agents = state.agents || [{ id: 'main', name: 'Assistant' }];
  const switching = submitting || readingImages || changingPermissions;
  const pendingWork = context => context && (context.busy || context.requests.length ||
    context.sessions.some(chat => chat.queue?.length || (chat.delegation && !chat.delegation.delivered) ||
      chat.delegationQueue?.some(job => !job.delivered) || chatItemStats(chat).hasPendingReply));
  const rows = agents.map(agent => {
    const worker = fleetState?.agentStates?.[agent.id] || state;
    const background = fleetState?.executionStates?.[agent.id];
    const backgroundPending = pendingWork(background);
    const activity = backgroundPending ? background : worker;
    const conversation = worker.sessions.find(s => s.id === worker.conversationId);
    const queued = activity.sessions.find(s => s.delegation?.state === 'queued' || s.delegationQueue?.some(job => !job.delivered));
    const waiting = activity.sessions.find(s => activity.waitingForAgents?.includes(s.id));
    const task = activity.sessions.find(s => s.id === activity.busy) || queued || waiting;
    const status = activity.requests.length ? 'Needs input' : task?.quotaWaiting || task?.delegation?.quotaPause ? 'Paused' : task?.capacityWaiting ? 'Queued' : task?.waitingForAgent || (!activity.busy && (queued || waiting)) ? 'Waiting' : activity.busy ? 'Working' : activity.connection === 'connecting' ? 'Starting' : activity.connection === 'ready' ? 'Ready' : 'Connection needed';
    const latest = chatItemStats(conversation).latestReply;
    const preview = (task?.title || latest?.text || '').slice(0, 100).replace(/\s+/g, ' ');
    let lastUserAt = 0;
    for (const chat of worker.sessions) {
      const chatLastUserAt = chatItemStats(chat).lastUserAt;
      if (chatLastUserAt > lastUserAt) lastUserAt = chatLastUserAt;
    }
    return { ...agent, status, preview, lastUserAt, unread: replyUnread(agent.id, latest?.createdAt || 0, status), alerts: alertBadge(agent.id), task: task?.title, waiting: task?.waitingForAgent, queued: !!queued || !!waiting,
      batchIdle: !!agent.temporaryBatch && !backgroundPending && !pendingWork(worker),
      workspace: conversation?.workspace || agent.workspace || worker.settings.workspace, modeLabel: worker.presets.find(p => p.id === worker.settings.mode)?.label || autoEffortLabel(worker.settings.mode) || 'Auto',
      accessLabel: worker.accessModes.find(a => a.id === (conversation?.access || worker.settings.access))?.label,
      error: !['ready', 'connecting'].includes(worker.connection) ? worker.error : null };
  });
  // A bot whose sub-bot (or one under that) is working animates its icon too, since its sub-bots are folded away unless it
  // is selected; its own status stays as it is (2026-11-10, the user).
  const working = new Set(rows.filter(row => row.status === 'Working').map(row => row.id));
  for (const row of rows) row.subWorking = row.status !== 'Working' && subBotsOf(row.id).some(bot => working.has(bot.id));
  const active = agents.filter(a => a.busy).length;
  const query = $('#agent-search').value.trim().toLocaleLowerCase();
  const filtering = !!query || botFilter !== 'all';
  const matches = new Set(rows.filter(row => row.id === 'main' || (`${row.name} ${row.workspace}`.toLocaleLowerCase().includes(query) &&
    BOT_FILTERS[botFilter].test(row.status))).map(row => row.id));
  // Keep matching children under their creators even when the creator's name doesn't match.
  if (filtering) for (const row of rows.filter(row => matches.has(row.id))) {
    const seen = new Set();
    for (let parent = row; isSubBot(parent) && !seen.has(parent.id);) {
      seen.add(parent.id); parent = rows.find(other => other.id === parent.createdBy);
      if (!parent) break;
      matches.add(parent.id);
    }
  }
  const visible = rows.filter(row => (!filtering || matches.has(row.id)) && (query || !row.batchIdle || row.id === selectedAgent));
  if (botSort !== 'default') visible.sort(BOT_SORTS[botSort].compare);
  // Sub-bots show under their creator only while it or one of its sub-bots is selected; a creator shows how many bots
  // are under it.
  const byId = new Map(visible.map(row => [row.id, row]));
  const creatorOf = row => (isSubBot(row) ? byId.get(row.createdBy) : null);
  const open = new Set(filtering ? visible.map(row => row.id) : []);
  for (let row = byId.get(selectedAgent); row && !open.has(row.id); row = creatorOf(row))
    open.add(row.id);
  const sidebar = [];
  const place = (row, depth) => {
    if (sidebar.some(entry => entry.id === row.id))
      return;

    sidebar.push({ ...row, depth, subBots: subBotsOf(row.id).length });
    if (!open.has(row.id))
      return;

    for (const child of visible.filter(other => creatorOf(other) === row))
      place(child, depth + 1);
  };
  // A creator chain that loops has no top, so its bots are listed at the top level.
  const looped = row => {
    const seen = new Set();
    for (let current = row; current; current = creatorOf(current)) {
      if (seen.has(current.id))
        return true;
      seen.add(current.id);
    }
    return false;
  };
  for (const row of visible.filter(row => !creatorOf(row) || looped(row)))
    place(row, 0);
  $('#agent-roster-label').textContent = `Other bots · ${visible.length - 1}`;
  $('#agents-summary').textContent = `${agents.length} agents · ${active} working`;
  $('#agent-sort').classList.toggle('active', botSort !== 'default' || botFilter !== 'all');
  if (botAlerts.popover.matches(':popover-open')) fillBotAlerts();
  const key = JSON.stringify([rows, selectedAgent, selectedId, switching, deletingAgent, query, botSort, botFilter]);
  if (key === agentRenderKey) return;
  closeAgentMenu();
  agentRenderKey = key;
  const focused = document.activeElement?.dataset;
  const focusArea = document.activeElement?.closest('#main-agent-list, #agent-list, #agent-cards')?.id;
  const button = (label, agent, action, disabled = false) => {
    const node = element('button', '', label); node.type = 'button'; node.dataset.agent = agent.id; node.dataset.action = action; node.disabled = disabled; return node;
  };
  const badge = row => element('span', `agent-badge ${row.status.toLowerCase().replaceAll(' ', '-')}`, row.status);
  const avatar = row => { const icon = HarnessMosaic.icon(row.id, row.id === 'main'); icon.classList.add('agent-avatar'); return icon; };
  const nav = row => {
    const isHub = row.id === 'main';
    const node = button('', row, 'open', switching);
    node.className = isHub ? 'agent-nav agent-nav-hub' : 'agent-nav';
    if (row.depth) {
      node.classList.add('agent-nav-sub');
      node.style.setProperty('--depth', row.depth);
    }
    if (row.transient) node.classList.add('agent-nav-transient');
    node.setAttribute('aria-pressed', String(row.id === selectedAgent && !current()?.group));
    const spoken = `${row.name}${row.transient ? ' · Transient' : ''} · ${row.status}${row.subWorking ? ' · a bot under it is working' : ''}`;
    node.setAttribute('aria-label', spoken);
    node.setAttribute('aria-haspopup', 'menu');
    const label = element('span', 'agent-nav-label');
    label.append(element('strong', '', row.name));
    if (row.status === 'Ready') node.classList.add('agent-idle');
    // Working, or a sub-bot under it is: the avatar turns a quarter at a time (style.css agent-spin), instead of a green
    // dot. The row is rebuilt whenever its preview changes, so the turn keeps to the page's clock instead of restarting.
    if (row.status === 'Working' || row.subWorking) {
      node.classList.add('agent-working');
      node.style.setProperty('--spin-delay', `${-((document.timeline.currentTime ?? performance.now()) % SPIN_MS)}ms`);
    }
    if (row.unread) { node.classList.add('agent-unread'); node.setAttribute('aria-label', `${spoken} · new reply`); }
    node.append(avatar(row), label);
    if (row.transient) {
      const tag = element('span', 'agent-transient', 'Transient');
      tag.title = TRANSIENT_NOTE;
      node.append(tag);
    }
    if (row.subBots) {
      const count = element('span', 'agent-subbots', String(row.subBots));
      count.title = `${row.subBots} ${row.subBots === 1 ? 'bot' : 'bots'} under it`;
      node.append(count);
    }
    // Not a nested button (invalid inside the row's button); keyboard users reach it from the row's menu.
    // A plain grey bell, fully shown while something is new; no count or severity colour on the icon (the user found them
    // aggressive, 2026-11-03). The list it opens keeps its colours.
    const bell = element('span', `agent-bell${row.alerts.count ? ' unseen' : ''}`);
    bell.innerHTML = BELL_ICON;
    bell.title = row.alerts.count ? `${row.alerts.count} new notification${row.alerts.count === 1 ? '' : 's'}` : 'Notifications';
    node.append(bell);
    node.title = `${row.name}${row.transient ? ` · ${TRANSIENT_NOTE}` : ''} · ${row.status}\n${row.error || row.waiting || row.preview || row.workspace}`;
    return node;
  };
  $('#main-agent-list').replaceChildren(...sidebar.filter(row => row.id === 'main').map(nav));
  $('#agent-list').replaceChildren(...sidebar.filter(row => row.id !== 'main').map(nav));
  if (sidebar.length === 1) $('#agent-list').append(element('p', 'muted', filtering ? 'No matching bots.' : rows.length > 1
    ? 'Finished batch workers are in Overview.' : 'Create an agent for a new conversation.'));
  $('#agent-cards').replaceChildren(...rows.map(row => {
    const card = element('article', `agent-card${row.id === selectedAgent ? ' selected' : ''}`);
    const heading = element('div', 'agent-card-heading');
    heading.append(avatar(row), element('h3', '', row.name));
    if (row.transient) {
      const tag = element('span', 'agent-badge transient', 'Transient');
      tag.title = TRANSIENT_NOTE;
      heading.append(tag);
    }
    heading.append(badge(row));
    const role = element('p', 'agent-role', row.instructions || 'General-purpose assistant for your workspace.'); role.title = row.instructions || '';
    const details = element('div', 'agent-details');
    const folder = element('span', '', row.workspace?.split(/[\\/]/).filter(Boolean).at(-1) || 'No workspace'); folder.title = row.workspace;
    details.append(folder, element('span', '', `${row.modeLabel} · ${row.accessLabel}`));
    const activity = element('p', `agent-activity${row.error ? ' agent-failure' : ''}`, row.error || row.waiting || row.task ||
      (row.batchIdle ? 'Batch worker · Edit and save to keep this bot.' : row.status === 'Starting' ? 'Connecting providers in the background…' : 'Ready for a new task'));
    activity.title = activity.textContent;
    const actions = element('div', 'agent-card-actions');
    actions.append(button('Open', row, 'open', switching), button('Notifications', row, 'alerts'), button('Activity log', row, 'log'));
    if (row.id === 'main')
      actions.append(button('Edit', row, 'edit'));
    else if (isSubBot(row))
      actions.append(button('Delete', row, 'delete', !!row.busy || row.queued || deletingAgent));
    else
      actions.append(button('Edit', row, 'edit'), button('Delete', row, 'delete', !!row.busy || row.queued || deletingAgent));
    if (row.busy || row.queued) { const stop = button('Stop', row, 'stop'); stop.className = 'stop'; actions.append(stop); }
    card.append(heading, role, details, activity, actions); return card;
  }));
  if (focusArea && focused?.agent) {
    [...$(`#${focusArea}`).querySelectorAll('button')].find(b => b.dataset.agent === focused.agent && b.dataset.action === focused.action)?.focus({ preventScroll: true });
  }
}
// Jev failing: say since when and which saved settings are on their fallbacks, so it is never silent.
function jevHealth() {
  const health = state.jev?.health, s = state.settings;
  if (!state.jev?.configured || !health?.since) return '';
  const uses = [];
  if (s.routing === 'jev') uses.push('the Smart router routes');
  if (s.contextRanking === 'jev') uses.push('project search uses local ranking');
  if (s.toolSelection === 'jev') uses.push('tool recommendations use local candidates');
  const since = new Date(health.since), today = since.toDateString() === new Date().toDateString();
  const time = since.toLocaleString([], today ? { hour: '2-digit', minute: '2-digit' } : { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  return `Unavailable since ${time}: ${health.error}${uses.length ? ` Meanwhile ${uses.join(', ')}.` : ''}`;
}
const BROWSER_HEADER_BUTTONS = '#browse-tasks, #browse-session, #browse-files, #browse-changes';
const BROWSER_MODIFIER_KEYS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'AltGraph', 'CapsLock', 'NumLock', 'ScrollLock']);
const BROWSER_MARKDOWN_RE = /\.(?:md|markdown|mdx)$/i;
const BROWSER_BINARY_MARKER = 'Binary file: text preview unavailable.';
const BROWSER_SVGS = {
  session: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z M14 2v6h6 M8 13h8 M8 17h5"/></svg>',
  list: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7V5a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z"/></svg>',
  changes: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="5" r="3"/><circle cx="6" cy="19" r="3"/><circle cx="18" cy="6" r="3"/><path d="M6 8v8m12-7a10 10 0 0 1-9 10"/></svg>',
  expand: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>',
  restore: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 14h6v6M20 10h-6V4M14 10l7-7M10 14l-7 7"/></svg>',
  chevron: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 6 6 6-6 6"/></svg>',
  folder: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7V5a2 2 0 0 1 2-2h4.5l2 2.5H19a2 2 0 0 1 2 2V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/></svg>',
  code: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m8 9-4 3 4 3M16 9l4 3-4 3M13 6l-2 12"/></svg>',
  web: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a13 13 0 0 1 0 18M12 3a13 13 0 0 0 0 18"/></svg>',
  style: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3a9 9 0 1 0 0 18h1.5a2.5 2.5 0 0 0 0-5H12a2 2 0 0 1 0-4h4.5A4.5 4.5 0 0 0 12 3Z"/></svg>',
  data: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M8 4H6a2 2 0 0 0-2 2v4a2 2 0 0 1-2 2 2 2 0 0 1 2 2v4a2 2 0 0 0 2 2h2M16 4h2a2 2 0 0 1 2 2v4a2 2 0 0 0 2 2 2 2 0 0 0-2 2v4a2 2 0 0 1-2 2h-2"/></svg>',
  doc: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z M14 2v6h6 M8 13h8 M8 17h6"/></svg>',
  shell: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3M13 15h4"/></svg>',
  image: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="m21 16-5-5L6 20"/></svg>',
  file: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z M14 2v6h6"/></svg>',
  clean: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="m8.5 12.5 2.5 2.5 4.5-5"/></svg>',
  nogit: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="5" r="3"/><circle cx="6" cy="19" r="3"/><circle cx="18" cy="6" r="3"/><path d="M6 8v8m12-7a10 10 0 0 1-9 10M3 3l18 18"/></svg>',
  emptySession: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z M14 2v6h6 M9 14h6"/></svg>',
  preview: '<svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z M14 2v6h6 M8 13h8 M8 17h5"/></svg>',
};

function workspaceFormat() {
  return typeof HarnessWorkspaceFormat !== 'undefined' && HarnessWorkspaceFormat ? HarnessWorkspaceFormat : null;
}
function wfDetectFileType(relativePath) {
  const wf = workspaceFormat();
  if (wf?.detectFileType) return wf.detectFileType(relativePath);
  const name = String(relativePath || '').split(/[\\/]/).at(-1) || '';
  const ext = name.includes('.') ? name.split('.').at(-1).toLowerCase() : '';
  if (LINKED_IMAGE.test(name)) return { language: 'image', category: 'image', label: ext.toUpperCase() || 'Image' };
  if (BROWSER_MARKDOWN_RE.test(name)) return { language: 'markdown', category: 'doc', label: 'Markdown' };
  return { language: 'plain', category: 'file', label: ext ? ext.toUpperCase() : 'Text' };
}
function wfTokenizeCode(text, language, maxLines = 3000) {
  const wf = workspaceFormat();
  if (wf?.tokenizeCode) return wf.tokenizeCode(text, language, maxLines);
  const raw = String(text ?? '').split('\n');
  const sliced = raw.slice(0, maxLines);
  return { lines: sliced.map(line => [{ type: 'plain', text: line }]), totalLines: raw.length, highlighted: false };
}
function wfParseUnifiedDiff(text, maxLines = 4000) {
  const wf = workspaceFormat();
  if (wf?.parseUnifiedDiff) return wf.parseUnifiedDiff(text, maxLines);
  const raw = String(text ?? '').split('\n');
  const metadata = [], lines = [];
  let inHunk = false, added = 0, removed = 0, hunks = 0, oldLine = 0, newLine = 0;
  for (const line of raw.slice(0, maxLines)) {
    if (line.startsWith('diff --git ')) inHunk = false;
    if (line.startsWith('@@')) {
      inHunk = true; hunks++;
      const m = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@(.*)$/.exec(line);
      if (m) { oldLine = Number(m[1]); newLine = Number(m[2]); }
      lines.push({ type: 'hunk', sign: '', content: line, range: m ? line.slice(0, line.indexOf('@@', 2) + 2) : line, heading: m ? m[3].trim() : '', oldLine: null, newLine: null, inline: null });
      continue;
    }
    if (!inHunk && /^(diff --git |index |--- |\+\+\+ |new file mode|deleted file mode|rename |similarity )/.test(line)) {
      metadata.push(line);
      continue;
    }
    if (inHunk && line.startsWith('+')) {
      added++;
      lines.push({ type: 'add', sign: '+', content: line.slice(1), oldLine: null, newLine: newLine++, inline: null });
    } else if (inHunk && line.startsWith('-')) {
      removed++;
      lines.push({ type: 'remove', sign: '-', content: line.slice(1), oldLine: oldLine++, newLine: null, inline: null });
    } else if (inHunk && line.startsWith('\\')) {
      lines.push({ type: 'meta', sign: '', content: line, oldLine: null, newLine: null, inline: null });
    } else if (inHunk) {
      lines.push({ type: 'context', sign: ' ', content: line.startsWith(' ') ? line.slice(1) : line, oldLine: oldLine++, newLine: newLine++, inline: null });
    } else if (line) {
      lines.push({ type: 'meta', sign: '', content: line, oldLine: null, newLine: null, inline: null });
    }
  }
  return { metadata, lines, added, removed, hunks, truncated: raw.length > maxLines, totalLines: raw.length, isDiff: hunks > 0 || metadata.length > 0 };
}
function wfSummarizeSessionDiff(diffText) {
  const wf = workspaceFormat();
  if (wf?.summarizeSessionDiff) return wf.summarizeSessionDiff(diffText);
  let added = 0, removed = 0;
  for (const line of String(diffText || '').split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) added++;
    else if (line.startsWith('-') && !line.startsWith('---')) removed++;
  }
  return { added, removed };
}
function wfFormatBytes(bytes) {
  const wf = workspaceFormat();
  if (wf?.formatBytes) return wf.formatBytes(bytes);
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
function wfSplitPath(relativePath) {
  const wf = workspaceFormat();
  if (wf?.splitPath) return wf.splitPath(relativePath);
  const norm = String(relativePath || '').replace(/\\/g, '/');
  const idx = norm.lastIndexOf('/');
  return idx === -1 ? { dir: '', name: norm } : { dir: norm.slice(0, idx), name: norm.slice(idx + 1) };
}
function wfDescribeStatus(status, kind) {
  const wf = workspaceFormat();
  if (wf?.describeStatus) return wf.describeStatus(status, kind);
  if (kind === 'untracked' || status === '?') return { code: 'U', label: 'Untracked', tone: 'untracked' };
  const s = String(status || '').toUpperCase();
  if (s === 'M') return { code: 'M', label: 'Modified', tone: 'modified' };
  if (s === 'A') return { code: 'A', label: 'Added', tone: 'added' };
  if (s === 'D') return { code: 'D', label: 'Deleted', tone: 'deleted' };
  if (s === 'R') return { code: 'R', label: 'Renamed', tone: 'renamed' };
  if (s === 'C') return { code: 'C', label: 'Copied', tone: 'renamed' };
  if (s === 'U') return { code: 'U', label: 'Conflict', tone: 'conflict' };
  return { code: s || '•', label: kind === 'session' ? 'Session edit' : 'Changed', tone: kind === 'session' ? 'session' : 'modified' };
}

function browserIconSpan(svgKey, className = '') {
  const span = element('span', className);
  span.setAttribute('aria-hidden', 'true');
  span.innerHTML = BROWSER_SVGS[svgKey] || BROWSER_SVGS.file;
  return span;
}

let browserWorkspace = '', browserSession = null, browserMode = 'list', browserFile = null, browserVersion = 0;
let browserPreviewVersion = 0;
let browserView = localStorage.getItem('browserView') === 'files' ? 'files' : 'tree';
let browserSelectedKey = null;
let browserFilterText = '';
let browserPreviewData = null;
let browserOpening = false;
let browserEntriesCache = null;
let browserCopyTimer = 0;
let probedWorkspace = '';

function browserEntryKey(entry) {
  return entry ? `${entry.kind || ''}:${entry.path || ''}` : '';
}
function isInsideBrowserDialog(target) {
  const dialog = $('#browser-dialog');
  return !!(dialog && target && (target === dialog || dialog.contains?.(target) || target.closest?.('#browser-dialog')));
}
// The Tasks panel is used beside the browser, so working in it is no outside action.
function keepsBrowserOpen(target) { return isInsideBrowserDialog(target) || !!target?.closest?.('#tasks-panel'); }
function isOutsideDialogRect(dialog, event) {
  if (typeof event?.clientX !== 'number' || typeof event?.clientY !== 'number') return false;
  const rect = dialog.getBoundingClientRect?.();
  if (!rect || (rect.width === 0 && rect.height === 0)) return false;
  return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom;
}
function syncBrowserTabDisabled() {
  const sessionBtn = $('#browse-session'), changesBtn = $('#browse-changes');
  const sessionTab = $('#browser-tab-session'), changesTab = $('#browser-tab-changes');
  if (sessionTab && sessionBtn) {
    sessionTab.disabled = !!sessionBtn.disabled;
    sessionTab.title = sessionBtn.title || 'Session changes';
  }
  if (changesTab && changesBtn) {
    changesTab.disabled = !!changesBtn.disabled;
    changesTab.title = changesBtn.title || 'View Git changes';
  }
}
function syncBrowserButtons() {
  const open = !!$('#browser-dialog')?.open;
  const headerMap = [
    ['session', $('#browse-session')],
    ['list', $('#browse-files')],
    ['changes', $('#browse-changes')],
  ];
  for (const [mode, btn] of headerMap) {
    if (!btn) continue;
    const active = open && browserMode === mode;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  }
  const tabMap = [
    ['session', $('#browser-tab-session')],
    ['list', $('#browser-tab-files')],
    ['changes', $('#browser-tab-changes')],
  ];
  for (const [mode, tab] of tabMap) {
    if (!tab) continue;
    const active = browserMode === mode;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', String(active));
  }
  syncBrowserTabDisabled();
}
function syncBrowserViewButtons() {
  const treeBtn = $('#browser-view-tree'), flatBtn = $('#browser-view-flat');
  if (treeBtn) treeBtn.setAttribute('aria-pressed', String(browserView === 'tree'));
  if (flatBtn) flatBtn.setAttribute('aria-pressed', String(browserView === 'files'));
}
function setBrowserEmptyState(show, iconKey = 'clean', title = '', desc = '', tone = '') {
  const dialog = $('#browser-dialog'), empty = $('#browser-empty');
  if (!dialog || !empty) return;
  dialog.classList.toggle('browser-empty-mode', !!show);
  empty.hidden = !show;
  if (!show) return;
  const iconEl = $('#browser-empty-icon');
  if (iconEl) {
    iconEl.className = `browser-empty-icon${tone ? ` tone-${tone}` : ''}`;
    iconEl.innerHTML = BROWSER_SVGS[iconKey] || BROWSER_SVGS.clean;
  }
  if ($('#browser-empty-title')) $('#browser-empty-title').textContent = title;
  if ($('#browser-empty-desc')) $('#browser-empty-desc').textContent = desc;
}
function setBrowserPreviewPlaceholder(title = 'Select a file to preview', desc = 'Choose a file from the explorer on the left to inspect its contents.') {
  browserPreviewData = null;
  browserFile = null;
  if ($('#browser-attach')) $('#browser-attach').disabled = true;
  if ($('#browser-preview-head')) $('#browser-preview-head').hidden = true;
  if ($('#browser-diff-meta')) $('#browser-diff-meta').hidden = true;
  const preview = $('#browser-preview');
  if (!preview) return;
  const box = element('div', 'browser-preview-empty');
  box.append(browserIconSpan('preview', 'browser-empty-icon'), element('strong', '', title), element('span', '', desc));
  preview.replaceChildren(box);
}
function closeBrowser() {
  const dialog = $('#browser-dialog');
  if (!dialog?.open) return;
  dialog.close();
  syncBrowserButtons();
}
function probeWorkspace() {
  const root = current()?.workspace || state.settings.workspace;
  if (root === probedWorkspace) return;
  probedWorkspace = root;
  $('#browse-changes').disabled = true;
  syncBrowserTabDisabled();
  closeBrowser();
  api.browseWorkspace(selectedId, 'repository').then(result => {
    if (probedWorkspace === root) {
      $('#browse-changes').disabled = !result.available;
      $('#browse-changes').title = result.available ? 'View Git changes' : 'Git unavailable or workspace is not a Git repository';
      syncBrowserTabDisabled();
    }
  }).catch(() => {});
}
async function showWorkspace(mode) {
  if (mode === 'session' && $('#browse-session')?.disabled) return;
  if (mode === 'changes' && $('#browse-changes')?.disabled) return;
  const nextWorkspace = current()?.workspace || state.settings.workspace;
  const switching = !$('#browser-dialog')?.open || browserMode !== mode || browserWorkspace !== nextWorkspace || browserSession !== selectedId;
  browserSession = selectedId;
  browserWorkspace = nextWorkspace;
  browserMode = mode;
  browserView = localStorage.getItem('browserView') === 'files' ? 'files' : 'tree';
  if (switching) {
    browserSelectedKey = null;
    browserFilterText = '';
    if ($('#browser-filter')) $('#browser-filter').value = '';
    if ($('#browser-filter-clear')) $('#browser-filter-clear').hidden = true;
  }
  syncBrowserViewButtons();
  $('#browser-heading').textContent = mode === 'session' ? 'Session changes' : mode === 'changes' ? 'Git changes' : 'Workspace files';
  if ($('#browser-mode-icon')) $('#browser-mode-icon').innerHTML = BROWSER_SVGS[mode] || BROWSER_SVGS.list;
  $('#browser-root').textContent = browserWorkspace;
  $('#browser-root').title = browserWorkspace;
  if ($('#browser-root-pill')) $('#browser-root-pill').title = browserWorkspace;
  const dialog = $('#browser-dialog');
  browserOpening = true;
  try {
    if (!dialog.open) dialog.show();
    syncBrowserButtons();
    dialog.focus?.({ preventScroll: true });
  } finally {
    browserOpening = false;
  }
  await refreshBrowser();
}
// Browser access gets a linked workspace file back instead of opening it on the computer, and shows it here.
async function showLinkedFile(linked) {
  await showWorkspace('list');
  await previewWorkspace(linked, browserVersion);
}
function setActiveBrowserRow(entry) {
  browserSelectedKey = browserEntryKey(entry);
  const list = $('#browser-list');
  if (!list) return;
  for (const btn of list.querySelectorAll('.browser-file')) {
    const active = btn.dataset.key === browserSelectedKey;
    btn.classList.toggle('active', active);
    if (active) {
      btn.setAttribute('aria-current', 'true');
      btn.scrollIntoView?.({ block: 'nearest' });
    } else btn.removeAttribute('aria-current');
  }
}
function normalizeBrowserRelPath(raw) {
  const parts = String(raw || '').replace(/\\/g, '/').split('/');
  const out = [];
  for (const seg of parts) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (!out.length) return '';
      out.pop();
    } else {
      out.push(seg);
    }
  }
  if (!out.length || out.some(seg => seg.toLowerCase() === '.git')) return '';
  return out.join('/');
}
function resolveBrowserLinkCandidates(rawTarget, currentFilePath = '', preferRootRelative = false) {
  const raw = String(rawTarget || '').trim();
  if (!raw || /^file:/i.test(raw) || /^[a-z]:[\\/]/i.test(raw)) return { candidates: [], fragment: '' };
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) || /^(?:mailto|tel|data|javascript|blob|about):/i.test(raw)) {
    return { candidates: [], fragment: '' };
  }
  const hashIdx = raw.indexOf('#');
  let targetPart = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
  let fragment = hashIdx >= 0 ? raw.slice(hashIdx + 1) : '';
  try { targetPart = decodeURIComponent(targetPart); } catch {}
  try { fragment = decodeURIComponent(fragment); } catch {}
  targetPart = targetPart.replace(/:\d+(?:[:-]\d+)?$/, '').replace(/\\/g, '/').trim();
  if (!targetPart) return { candidates: [], fragment };
  if (/^[a-z][a-z0-9+-]+:/i.test(targetPart) || /^[a-z]:\//i.test(targetPart)) {
    return { candidates: [], fragment: '' };
  }
  const dir = wfSplitPath(currentFilePath || '').dir;
  const rootLeading = targetPart.startsWith('/');
  const cleanTarget = targetPart.replace(/^\/+/, '');
  const relResolved = rootLeading ? '' : normalizeBrowserRelPath(dir ? `${dir}/${targetPart}` : targetPart);
  const rootResolved = normalizeBrowserRelPath(cleanTarget);
  const ordered = (preferRootRelative || rootLeading) ? [rootResolved, relResolved] : [relResolved, rootResolved];
  const candidates = [];
  for (const cand of ordered) {
    if (cand && !candidates.includes(cand)) candidates.push(cand);
  }
  return { candidates, fragment };
}
function slugifyBrowserHeading(text) {
  return String(text || '').toLowerCase().replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-');
}
function findBrowserMarkdownHeading(container, fragment) {
  if (!container || !fragment) return null;
  let raw = String(fragment).replace(/^#/, '');
  try { raw = decodeURIComponent(raw); } catch {}
  const lower = raw.toLowerCase();
  const slug = slugifyBrowserHeading(raw);
  const headings = [...container.querySelectorAll('h1, h2, h3, h4, h5, h6')];
  return headings.find(h => h.id === raw || (h.id && h.id.toLowerCase() === lower))
    || headings.find(h => h.dataset.slug === lower || h.dataset.slug === slug)
    || headings.find(h => slugifyBrowserHeading(h.textContent) === slug)
    || null;
}
function hydrateBrowserMarkdown(body, currentFilePath = '') {
  if (typeof katex !== 'undefined') {
    for (const equation of body.querySelectorAll('[data-equation]')) {
      try { katex.render(decodeURIComponent(equation.dataset.equation), equation, { displayMode: equation.dataset.display === 'true', throwOnError: false, trust: false, maxExpand: 100, maxSize: 20 }); }
      catch { equation.textContent = 'Equation could not be displayed.'; }
    }
  }
  for (const code of body.querySelectorAll(':not(pre) > code')) {
    if (code.closest('a') || !BARE_PATH.test(code.textContent)) continue;
    const link = element('a');
    link.href = '#';
    link.dataset.path = encodeURIComponent(code.textContent);
    link.dataset.rootRelative = '1';
    code.replaceWith(link);
    link.append(code);
  }
  for (const link of body.querySelectorAll('a[data-path]')) {
    link.title = linkTarget(link.dataset.path);
    if (!link.title) link.removeAttribute('data-path');
  }
  for (const holder of body.querySelectorAll('[data-image]')) {
    const target = linkTarget(holder.dataset.image), alt = linkTarget(holder.dataset.alt);
    if (!target) { holder.remove(); continue; }
    const link = element('a', 'linked-image'), image = element('img');
    link.href = '#'; link.dataset.path = holder.dataset.image; link.title = target; image.alt = alt || target;
    link.append(image); holder.replaceWith(link);
    const { candidates } = resolveBrowserLinkCandidates(target, currentFilePath);
    const tryPaths = candidates.length ? candidates : (/^file:/i.test(target) || /^[a-z]:[\\/]/i.test(target) ? [target] : []);
    (async () => {
      for (const cand of tryPaths) {
        try {
          const url = await api.linkImage(cand);
          if (image.isConnected) image.src = url;
          return;
        } catch { /* Try next candidate path. */ }
      }
      if (link.isConnected) link.replaceChildren(alt || target);
    })();
  }
  const seenSlugs = new Map();
  for (const heading of body.querySelectorAll('h1, h2, h3, h4, h5, h6')) {
    const base = slugifyBrowserHeading(heading.textContent);
    if (!base) continue;
    const count = seenSlugs.get(base) || 0;
    seenSlugs.set(base, count + 1);
    heading.dataset.slug = count ? `${base}-${count}` : base;
  }
}
async function handleBrowserMarkdownLink(link, mdContainer) {
  const rawHref = (link.getAttribute('href') || '').trim();
  const dataPath = linkTarget(link.dataset.path);
  if (!dataPath && rawHref.startsWith('#')) {
    if (rawHref.length > 1) {
      const heading = findBrowserMarkdownHeading(mdContainer, rawHref.slice(1));
      if (heading) heading.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    return;
  }
  if (!dataPath && /^https?:\/\//i.test(link.href)) {
    api.openLink(link.href).catch(notify);
    return;
  }
  const rawTarget = dataPath || (rawHref && rawHref !== '#' ? rawHref : '');
  if (!rawTarget) return;
  if (/^file:/i.test(rawTarget)) {
    api.openFile(rawTarget).catch(notify);
    return;
  }
  const currentPath = browserPreviewData?.entry?.path || '';
  const { candidates, fragment } = resolveBrowserLinkCandidates(rawTarget, currentPath, link.dataset.rootRelative === '1');
  if (!candidates.length) {
    if (fragment) {
      const heading = findBrowserMarkdownHeading(mdContainer, fragment);
      if (heading) heading.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    notify('Link points outside this workspace.');
    return;
  }
  const startVersion = browserVersion;
  const startPreviewVersion = browserPreviewVersion;
  for (const cand of candidates) {
    try {
      const result = await api.browseWorkspace(browserSession, 'read', cand);
      if (startVersion !== browserVersion || startPreviewVersion !== browserPreviewVersion) return;
      const nextEntry = { path: cand, name: wfSplitPath(cand).name, directory: false };
      await previewWorkspace(nextEntry, startVersion, { forceRead: true, prefetchedResult: result, fragment });
      return;
    } catch { /* Try next candidate path. */ }
  }
  if (startVersion !== browserVersion || startPreviewVersion !== browserPreviewVersion) return;
  notify(`File not found in workspace: ${candidates[0]}`);
}

function appendHighlightedTokens(parent, tokens) {
  for (const tok of tokens) {
    if (!tok.text) continue;
    if (!tok.type || tok.type === 'plain') parent.append(tok.text);
    else parent.append(element('span', `tok-${tok.type}`, tok.text));
  }
}
function renderBrowserPreviewBody() {
  const data = browserPreviewData;
  const preview = $('#browser-preview');
  if (!data || !preview) return;
  preview.replaceChildren();
  const { entry, result, type, isDiff, isMarkdown, isImage, isBinary, parsed, mdPreview } = data;
  const mdToggle = $('#browser-md-toggle');
  if (mdToggle) {
    mdToggle.hidden = !isMarkdown;
    if (isMarkdown) {
      mdToggle.textContent = mdPreview ? 'Source' : 'Preview';
      mdToggle.classList.toggle('active', mdPreview);
      mdToggle.title = mdPreview ? 'Show Markdown source' : 'Show rendered Markdown';
    }
  }
  const copyBtn = $('#browser-copy');
  if (copyBtn) copyBtn.hidden = isImage || isBinary;

  if (isDiff) {
    if (!parsed.isDiff) {
      preview.append(element('div', 'browser-notice-banner', result.text || 'No textual diff available.'));
      return;
    }
    const diffEl = element('div', 'browser-diff');
    const canColorDiff = type.language && type.language !== 'plain' && parsed.lines.length <= 1500 && !!workspaceFormat();
    for (const line of parsed.lines) {
      const row = element('div', `diff-row diff-${line.type}`);
      if (line.type === 'hunk') {
        const lnOld = element('span', 'diff-ln', '···');
        const lnNew = element('span', 'diff-ln', '···');
        const sign = element('span', 'diff-sign', '');
        const code = element('span', 'diff-code');
        code.append(element('span', 'diff-hunk-range', line.range || line.content));
        if (line.heading) code.append(element('span', 'diff-hunk-heading', line.heading));
        row.append(lnOld, lnNew, sign, code);
      } else {
        const lnOld = element('span', 'diff-ln diff-ln-old', line.oldLine == null ? '' : String(line.oldLine));
        const lnNew = element('span', 'diff-ln diff-ln-new', line.newLine == null ? '' : String(line.newLine));
        const sign = element('span', 'diff-sign', line.sign || '');
        const code = element('span', 'diff-code');
        if (line.inline && line.inline.length) {
          const inlineClass = line.type === 'add' ? 'diff-inline-add' : 'diff-inline-remove';
          for (const seg of line.inline) {
            if (!seg.text) continue;
            if (seg.changed) code.append(element('span', inlineClass, seg.text));
            else code.append(seg.text);
          }
        } else if (canColorDiff && (line.type === 'context' || line.type === 'add' || line.type === 'remove')) {
          const tokenized = wfTokenizeCode(line.content, type.language, 1);
          appendHighlightedTokens(code, tokenized.lines[0] || [{ type: 'plain', text: line.content }]);
        } else {
          code.append(line.content);
        }
        row.append(lnOld, lnNew, sign, code);
      }
      diffEl.append(row);
    }
    preview.append(diffEl);
    if (parsed.truncated) preview.append(element('div', 'browser-notice-banner warning', `Showing first ${parsed.lines.length.toLocaleString()} of ${parsed.totalLines.toLocaleString()} diff lines.`));
    else if (result.truncated) preview.append(element('div', 'browser-notice-banner warning', 'Diff preview truncated to the first 128 KB.'));
    return;
  }

  if (isImage) {
    const stage = element('div', 'browser-image-stage');
    const mat = element('div', 'browser-image-mat');
    const image = element('img');
    image.alt = entry.path;
    mat.append(image);
    stage.append(mat);
    preview.append(stage);
    api.linkImage(entry.path).then(url => {
      if (image.isConnected) image.src = url;
    }, error => {
      if (image.isConnected) preview.replaceChildren(element('div', 'browser-notice-banner error', error.message));
    });
    return;
  }

  if (isBinary) {
    preview.append(element('div', 'browser-notice-banner', result.text));
    return;
  }

  if (isMarkdown && mdPreview && typeof marked !== 'undefined' && typeof DOMPurify !== 'undefined') {
    const md = element('div', 'browser-markdown');
    md.innerHTML = renderMarkdownHTML(result.text);
    hydrateBrowserMarkdown(md, entry.path);
    preview.append(md);
    if (result.truncated) preview.append(element('div', 'browser-notice-banner warning', 'Preview truncated to the first 128 KB.'));
    return;
  }

  const tokenized = wfTokenizeCode(result.text, type.language, 3000);
  const codeEl = element('div', 'browser-code');
  for (let i = 0; i < tokenized.lines.length; i++) {
    const row = element('div', 'browser-code-line');
    const ln = element('span', 'browser-ln', String(i + 1));
    const textCell = element('span', 'browser-code-text');
    appendHighlightedTokens(textCell, tokenized.lines[i]);
    row.append(ln, textCell);
    codeEl.append(row);
  }
  preview.append(codeEl);
  if (tokenized.totalLines > tokenized.lines.length) {
    preview.append(element('div', 'browser-notice-banner warning', `Showing first ${tokenized.lines.length.toLocaleString()} of ${tokenized.totalLines.toLocaleString()} lines.`));
  } else if (result.truncated) {
    preview.append(element('div', 'browser-notice-banner warning', 'Preview truncated to the first 128 KB.'));
  }
}
async function previewWorkspace(entry, version, options = {}) {
  const ticket = ++browserPreviewVersion;
  const forceRead = !!options.forceRead;
  browserFile = null;
  browserPreviewData = null;
  $('#browser-attach').disabled = true;
  setActiveBrowserRow(entry);
  if ($('#browser-diff-meta')) $('#browser-diff-meta').hidden = true;
  const preview = $('#browser-preview');
  if (preview) preview.replaceChildren(element('div', 'browser-notice-banner', 'Loading…'));
  try {
    let result = options.prefetchedResult || null;
    if (!result) {
      if (!forceRead && browserMode === 'session') {
        result = (entry.source === 'snapshots' || entry.diff === undefined)
          ? await api.browseWorkspace(browserSession, 'sessionDiff', entry.path)
          : { path: entry.path, text: entry.diff || 'No recorded diff available for this file.' };
      } else {
        result = await api.browseWorkspace(browserSession, !forceRead && browserMode === 'changes' ? 'diff' : 'read', entry.path, entry.kind);
      }
    }
    if (version !== browserVersion || ticket !== browserPreviewVersion) return;

    const statusLine = result.path + (result.note ? ` · ${result.note}` : '');
    $('#browser-status').textContent = statusLine;

    const type = wfDetectFileType(entry.path);
    const { dir, name } = wfSplitPath(entry.path);
    const isDiff = !forceRead && ((browserMode === 'changes' && entry.kind !== 'untracked') || browserMode === 'session');
    const isImage = !isDiff && LINKED_IMAGE.test(entry.path);
    const isBinary = !isDiff && !isImage && result.text === BROWSER_BINARY_MARKER;
    const isMarkdown = !isDiff && !isImage && !isBinary && BROWSER_MARKDOWN_RE.test(entry.path) && typeof marked !== 'undefined' && typeof DOMPurify !== 'undefined';
    const parsed = isDiff ? wfParseUnifiedDiff(result.text, 4000) : null;

    const head = $('#browser-preview-head');
    if (head) {
      head.hidden = false;
      const iconEl = $('#browser-preview-icon');
      if (iconEl) {
        iconEl.className = `browser-file-icon cat-${type.category || 'file'}`;
        iconEl.innerHTML = BROWSER_SVGS[type.category] || BROWSER_SVGS.file;
      }
      if ($('#browser-preview-name')) $('#browser-preview-name').textContent = name || entry.path;
      const dirEl = $('#browser-preview-dir');
      if (dirEl) {
        dirEl.textContent = dir;
        dirEl.title = entry.path;
        dirEl.hidden = !dir;
      }
      const badges = $('#browser-preview-badges');
      if (badges) {
        badges.replaceChildren();
        if (!forceRead && ((browserMode === 'changes' && (entry.status || entry.kind)) || (browserMode === 'session' && entry.status))) {
          const st = wfDescribeStatus(entry.status, browserMode === 'session' ? 'session' : entry.kind);
          badges.append(element('span', `browser-status-badge tone-${st.tone}`, st.label));
        }
        if (isDiff && parsed?.isDiff) {
          if (parsed.added) badges.append(element('span', 'browser-stat-pill stat-add', `+${parsed.added}`));
          if (parsed.removed) badges.append(element('span', 'browser-stat-pill stat-del', `-${parsed.removed}`));
        }
        if (type.label) badges.append(element('span', 'browser-meta-pill', type.label));
        if (!isDiff && typeof result.size === 'number') badges.append(element('span', 'browser-meta-pill', wfFormatBytes(result.size)));
        if (!isDiff && !isImage && !isBinary) {
          const lineCount = result.text ? result.text.split('\n').length : 0;
          badges.append(element('span', 'browser-meta-pill', `${lineCount.toLocaleString()} ${lineCount === 1 ? 'line' : 'lines'}`));
        }
      }
    }

    const diffMeta = $('#browser-diff-meta');
    if (diffMeta) {
      const hasMeta = !!(isDiff && parsed?.metadata?.length);
      diffMeta.hidden = !hasMeta;
      diffMeta.open = false;
      const pre = $('#browser-diff-meta-pre') || diffMeta.querySelector('pre');
      if (pre) pre.textContent = hasMeta ? parsed.metadata.join('\n') : '';
    }

    browserPreviewData = {
      entry,
      result,
      type,
      isDiff,
      isMarkdown,
      isImage,
      isBinary,
      parsed,
      mdPreview: isMarkdown,
      copyText: result.text || '',
    };
    renderBrowserPreviewBody();
    if (options.fragment && isMarkdown && browserPreviewData.mdPreview) {
      const heading = findBrowserMarkdownHeading(preview?.querySelector('.browser-markdown'), options.fragment);
      if (heading) heading.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }

    browserFile = result.absolutePath;
    const attach = $('#browser-attach');
    attach.disabled = !browserFile || (!forceRead && entry.status === 'D');
    attach.title = !attach.disabled ? 'Add file path to your message'
      : (!forceRead && entry.status === 'D') ? 'Deleted files cannot be added to a message'
      : 'Available for existing workspace files';
  } catch (error) {
    if (version === browserVersion && ticket === browserPreviewVersion) {
      if ($('#browser-preview-head')) $('#browser-preview-head').hidden = true;
      if ($('#browser-diff-meta')) $('#browser-diff-meta').hidden = true;
      if ($('#browser-preview')) $('#browser-preview').replaceChildren(element('div', 'browser-notice-banner error', error.message));
    }
  }
}
function makeBrowserFolderSummary(name, count = null) {
  const summary = element('summary');
  summary.append(
    browserIconSpan('chevron', 'browser-chevron'),
    browserIconSpan('folder', 'browser-folder-icon'),
    element('span', 'browser-folder-name', name)
  );
  if (typeof count === 'number') summary.append(element('span', 'browser-count-pill', String(count)));
  return summary;
}
function makeBrowserFileRow(entry, isFlat) {
  const { dir, name } = wfSplitPath(entry.path);
  const type = wfDetectFileType(entry.path);
  const button = element('button', 'browser-file');
  button.type = 'button';
  button.dataset.key = browserEntryKey(entry);
  button.dataset.path = entry.path;
  button.title = entry.oldPath ? `${entry.oldPath} → ${entry.path}` : entry.path;
  if (entry.status === 'D') button.classList.add('status-deleted');
  if (button.dataset.key === browserSelectedKey) {
    button.classList.add('active');
    button.setAttribute('aria-current', 'true');
  }
  button.append(browserIconSpan(type.category || 'file', `browser-file-icon cat-${type.category || 'file'}`));
  const text = element('span', 'browser-file-text');
  text.append(element('span', 'browser-file-name', name || entry.name || entry.path));
  if (isFlat && dir) text.append(element('span', 'browser-file-dir', dir));
  button.append(text);
  if (browserMode === 'changes' && (entry.status || entry.kind)) {
    const st = wfDescribeStatus(entry.status, entry.kind);
    const badge = element('span', `browser-status-badge tone-${st.tone}`, st.code);
    badge.title = st.label;
    button.append(badge);
  } else if (browserMode === 'session') {
    if (entry.source === 'snapshots') {
      const added = typeof entry.added === 'number' && entry.added > 0 ? entry.added : 0;
      const removed = typeof entry.removed === 'number' && entry.removed > 0 ? entry.removed : 0;
      if (added || removed) {
        const box = element('span', 'browser-diff-stats');
        if (added) box.append(element('span', 'stat-add', `+${added}`));
        if (removed) box.append(element('span', 'stat-del', `-${removed}`));
        button.append(box);
      }
      if (entry.status) {
        const st = wfDescribeStatus(entry.status, 'session');
        const badge = element('span', `browser-status-badge tone-${st.tone}`, st.code);
        badge.title = st.label;
        button.append(badge);
      }
    } else {
      const stats = wfSummarizeSessionDiff(entry.diff || '');
      if (stats.added || stats.removed) {
        const box = element('span', 'browser-diff-stats');
        if (stats.added) box.append(element('span', 'stat-add', `+${stats.added}`));
        if (stats.removed) box.append(element('span', 'stat-del', `-${stats.removed}`));
        button.append(box);
      }
    }
  }
  button.onclick = () => previewWorkspace(entry, browserVersion);
  return button;
}
async function fillBrowser(parent, relative, version) {
  const result = await api.browseWorkspace(browserSession, 'list', relative);
  if (version !== browserVersion) return;
  for (const entry of result.entries) {
    if (entry.directory) {
      const folder = element('details');
      folder.dataset.path = entry.path;
      const title = makeBrowserFolderSummary(entry.name);
      const children = element('div', 'browser-children');
      folder.append(title, children);
      parent.append(folder);
      let loaded = false;
      folder.ontoggle = async () => {
        if (!folder.open || loaded) return;
        loaded = true;
        children.replaceChildren(element('div', 'browser-list-empty', 'Loading…'));
        try {
          children.replaceChildren();
          await fillBrowser(children, entry.path, version);
          if (browserFilterText) filterLazyBrowserTree();
        } catch (error) {
          children.replaceChildren(element('div', 'browser-list-empty', error.message));
          loaded = false;
        }
      };
    } else {
      parent.append(makeBrowserFileRow(entry, false));
    }
  }
  if (!result.entries.length) parent.append(element('div', 'browser-list-empty', 'Empty folder.'));
  if (result.truncated) parent.append(element('div', 'browser-list-empty', 'First 1,000 entries shown.'));
  if (browserFilterText) filterLazyBrowserTree();
}
function renderChangeTree(parent, entries, depth = 0, outOrder = null) {
  const isFlat = browserView === 'files';
  const folders = new Map(), files = [];
  for (const entry of entries) {
    const parts = entry.path.split('/');
    if (isFlat || parts.length === depth + 1) files.push(entry);
    else {
      if (!folders.has(parts[depth])) folders.set(parts[depth], []);
      folders.get(parts[depth]).push(entry);
    }
  }
  for (const [name, children] of [...folders].sort(([a], [b]) => a.localeCompare(b))) {
    const folder = element('details');
    folder.open = true;
    const title = makeBrowserFolderSummary(name, children.length);
    const list = element('div', 'browser-children');
    folder.append(title, list);
    parent.append(folder);
    renderChangeTree(list, children, depth + 1, outOrder);
  }
  for (const entry of files.sort((a, b) => a.path.localeCompare(b.path))) {
    if (outOrder) outOrder.push(entry);
    parent.append(makeBrowserFileRow(entry, isFlat));
  }
}
function filterLazyBrowserTree() {
  const list = $('#browser-list');
  if (!list) return;
  const needle = browserFilterText.trim().toLowerCase();
  const walk = container => {
    let anyVisible = false;
    for (const child of container.children) {
      if (child.classList.contains('browser-file')) {
        const match = !needle || (child.dataset.path || '').toLowerCase().includes(needle);
        child.hidden = !match;
        if (match) anyVisible = true;
      } else if (child.tagName === 'DETAILS') {
        const folderPath = (child.dataset.path || '').toLowerCase();
        const childrenBox = child.querySelector('.browser-children');
        const selfMatch = !needle || folderPath.includes(needle);
        const childVisible = childrenBox && childrenBox.children.length ? walk(childrenBox) : false;
        const show = !needle || selfMatch || childVisible;
        child.hidden = !show;
        if (show) anyVisible = true;
      }
    }
    return anyVisible;
  };
  walk(list);
}
function renderCachedBrowserList() {
  const list = $('#browser-list');
  if (!list || !browserEntriesCache) return [];
  list.replaceChildren();
  const needle = browserFilterText.trim().toLowerCase();
  const matches = entry => !needle || entry.path.toLowerCase().includes(needle) || (entry.oldPath || '').toLowerCase().includes(needle);
  const renderedOrder = [];
  if (browserEntriesCache.type === 'changes') {
    const labels = { staged: 'Staged', unstaged: 'Unstaged', untracked: 'Untracked' };
    for (const kind of ['staged', 'unstaged', 'untracked']) {
      const entries = browserEntriesCache.entries.filter(e => e.kind === kind && matches(e));
      if (!entries.length) continue;
      const heading = element('h3', 'browser-group-heading');
      heading.append(element('span', `browser-group-dot dot-${kind}`), element('span', '', labels[kind]), element('span', 'browser-count-pill', String(entries.length)));
      list.append(heading);
      renderChangeTree(list, entries, 0, renderedOrder);
    }
  } else {
    const entries = browserEntriesCache.entries.filter(matches);
    renderChangeTree(list, entries, 0, renderedOrder);
  }
  if (!renderedOrder.length && needle) {
    list.append(element('div', 'browser-list-empty', `No files match “${browserFilterText.trim()}”.`));
  }
  return renderedOrder;
}
function applyBrowserFilter() {
  browserFilterText = $('#browser-filter')?.value || '';
  if ($('#browser-filter-clear')) $('#browser-filter-clear').hidden = !browserFilterText;
  if (browserMode === 'list' && browserView === 'tree') filterLazyBrowserTree();
  else renderCachedBrowserList();
}
async function refreshBrowser() {
  const version = ++browserVersion;
  browserFile = null;
  browserEntriesCache = null;
  $('#browser-attach').disabled = true;
  const refreshBtn = $('#browser-refresh');
  if (refreshBtn) refreshBtn.classList.add('loading');
  setBrowserEmptyState(false);
  $('#browser-list').replaceChildren();
  setBrowserPreviewPlaceholder('Loading…', 'Fetching workspace entries.');
  $('#browser-status').textContent = 'Loading…';
  try {
    if (browserMode === 'list' && browserView === 'files') {
      const result = await api.browseWorkspace(browserSession, 'files');
      if (version !== browserVersion) return;
      browserEntriesCache = { type: 'files', entries: result.entries };
      renderCachedBrowserList();
      setBrowserPreviewPlaceholder('Select a file to preview', 'Choose any file from the list to inspect syntax-highlighted code, Markdown, or images.');
      $('#browser-status').textContent = result.truncated ? 'Partial file list: limited to 1,000 files and 200 folders. Use Tree to browse further.' : `${result.entries.length} ${result.entries.length === 1 ? 'file' : 'files'} · Select a file to preview.`;
    } else if (browserMode === 'list') {
      await fillBrowser($('#browser-list'), '', version);
      if (version !== browserVersion) return;
      setBrowserPreviewPlaceholder('Select a file to preview', 'Expand folders on demand and choose a file to inspect it.');
      $('#browser-status').textContent = 'Expand folders on demand · Select a file to preview.';
    } else if (browserMode === 'session') {
      const snap = await api.browseWorkspace(browserSession, 'session').catch(() => ({ available: false, entries: [] }));
      if (version !== browserVersion) return;
      const session = state.sessions.find(s => s.id === browserSession);
      const files = new Map();
      for (const item of session?.items || []) {
        if (item.type !== 'fileChange' || item.status !== 'completed') continue;
        for (const change of item.changes || []) {
          const path = change.path.replace(/\\/g, '/');
          const entry = files.get(path) || { path, status: '', kind: 'session', diff: '', source: 'items' };
          if (change.diff) entry.diff += (entry.diff ? '\n' : '') + change.diff;
          files.set(path, entry);
        }
      }
      const itemEntries = [...files.values()];
      const snapEntries = Array.isArray(snap?.entries) ? snap.entries : [];
      const useSnapshots = !!snap?.available;
      const entries = useSnapshots
        ? snapEntries.map(e => ({ ...e, kind: 'session', source: 'snapshots' }))
        : itemEntries;
      if (!entries.length) {
        const desc = snap?.note || 'Completed file edits recorded during this session will appear here.';
        setBrowserEmptyState(true, 'emptySession', 'No edits in this session yet', desc);
        $('#browser-status').textContent = snap?.note || 'No completed file edits recorded for this session.';
      } else {
        browserEntriesCache = { type: 'session', entries, source: useSnapshots ? 'snapshots' : 'items' };
        const renderedOrder = renderCachedBrowserList();
        $('#browser-status').textContent = useSnapshots
          ? `${entries.length} ${entries.length === 1 ? 'file' : 'files'} · All workspace edits in this session${snap.truncated ? ' (first 1,000 shown)' : ''}.`
          : `${entries.length} ${entries.length === 1 ? 'file' : 'files'} · Recorded edits in session order, not a net Git diff.`;
        const preferred = renderedOrder.find(e => browserEntryKey(e) === browserSelectedKey) || renderedOrder[0];
        if (preferred) await previewWorkspace(preferred, version);
        else setBrowserPreviewPlaceholder('No matching files', 'Clear the filter to view session edits.');
      }
    } else {
      const result = await api.browseWorkspace(browserSession, 'changes');
      if (version !== browserVersion) return;
      if (!result.available) {
        setBrowserEmptyState(true, 'nogit', 'Not a Git repository', 'Git is unavailable or this workspace is not inside a Git repository.');
        $('#browser-status').textContent = 'Git is unavailable or this is not a Git repository.';
      } else if (!result.entries.length) {
        setBrowserEmptyState(true, 'clean', 'Working tree is clean', 'There are no staged, unstaged, or untracked changes in this workspace.', 'clean');
        $('#browser-status').textContent = 'Working tree clean.';
      } else {
        browserEntriesCache = { type: 'changes', entries: result.entries };
        const renderedOrder = renderCachedBrowserList();
        $('#browser-status').textContent = result.truncated ? 'First 1,000 changes shown.' : `${result.entries.length} ${result.entries.length === 1 ? 'change' : 'changes'} · Select a file to view its diff.`;
        const preferred = renderedOrder.find(e => browserEntryKey(e) === browserSelectedKey) || renderedOrder[0];
        if (preferred) await previewWorkspace(preferred, version);
        else setBrowserPreviewPlaceholder('No matching changes', 'Clear the filter to view Git changes.');
      }
    }
  } catch (error) {
    if (version === browserVersion) {
      $('#browser-status').textContent = error.message;
      setBrowserPreviewPlaceholder('Unable to load workspace', error.message);
    }
  } finally {
    if (version === browserVersion && refreshBtn) refreshBtn.classList.remove('loading');
    const dialog = $('#browser-dialog');
    if (version === browserVersion && dialog?.open && (!document.activeElement || document.activeElement === document.body)) {
      browserOpening = true;
      try { dialog.focus?.({ preventScroll: true }); } finally { browserOpening = false; }
    }
  }
}
function toggleWorkspaceMode(mode) {
  if ($('#browser-dialog')?.open && browserMode === mode) closeBrowser();
  else showWorkspace(mode);
}
$('#browse-session').onclick = () => toggleWorkspaceMode('session');
$('#browse-files').onclick = () => toggleWorkspaceMode('list');
$('#browse-changes').onclick = () => toggleWorkspaceMode('changes');
if ($('#browser-tab-session')) $('#browser-tab-session').onclick = () => showWorkspace('session');
if ($('#browser-tab-files')) $('#browser-tab-files').onclick = () => showWorkspace('list');
if ($('#browser-tab-changes')) $('#browser-tab-changes').onclick = () => showWorkspace('changes');
$('#browser-refresh').onclick = refreshBrowser;
for (const [id, view] of [['#browser-view-tree', 'tree'], ['#browser-view-flat', 'files']]) {
  const btn = $(id);
  if (btn) btn.onclick = () => {
    if (browserView === view) return;
    browserView = view;
    localStorage.setItem('browserView', view);
    syncBrowserViewButtons();
    refreshBrowser();
  };
}
if ($('#browser-filter')) $('#browser-filter').addEventListener('input', applyBrowserFilter);
if ($('#browser-filter-clear')) $('#browser-filter-clear').onclick = () => {
  if ($('#browser-filter')) { $('#browser-filter').value = ''; $('#browser-filter').focus(); }
  applyBrowserFilter();
};
if ($('#browser-md-toggle')) $('#browser-md-toggle').onclick = () => {
  if (!browserPreviewData?.isMarkdown) return;
  browserPreviewData.mdPreview = !browserPreviewData.mdPreview;
  renderBrowserPreviewBody();
};
if ($('#browser-preview')) $('#browser-preview').addEventListener('click', event => {
  const link = event.target.closest?.('a');
  if (!link) return;
  const md = link.closest('#browser-preview .browser-markdown');
  if (!md) return;
  event.preventDefault();
  event.stopPropagation();
  handleBrowserMarkdownLink(link, md);
});
if ($('#browser-copy')) $('#browser-copy').onclick = async () => {
  const text = browserPreviewData?.copyText;
  if (text == null) return;
  try {
    await api.copyText(text);
    const label = $('#browser-copy-label');
    if (label) {
      label.textContent = 'Copied';
      clearTimeout(browserCopyTimer);
      browserCopyTimer = setTimeout(() => { if (label) label.textContent = 'Copy'; }, 1500);
    }
  } catch (error) { notify(error); }
};
$('#browser-maximize').onclick = () => {
  const expanded = $('#browser-dialog').classList.toggle('browser-expanded');
  const title = expanded ? 'Restore panel size' : 'Expand panel';
  $('#browser-maximize').title = title;
  $('#browser-maximize').setAttribute('aria-label', title);
  $('#browser-maximize').innerHTML = expanded ? BROWSER_SVGS.restore : BROWSER_SVGS.expand;
};
$('#browser-dialog').addEventListener('close', () => {
  ++browserVersion;
  ++browserPreviewVersion;
  browserOpening = false;
  clearTimeout(browserCopyTimer);
  if ($('#browser-copy-label')) $('#browser-copy-label').textContent = 'Copy';
  syncBrowserButtons();
});
$('#browser-attach').onclick = () => {
  if (!browserFile || browserSession !== selectedId) return;
  $('#prompt').value += `${$('#prompt').value ? '\n\n' : ''}File: ${JSON.stringify(browserFile)}`;
  $('#prompt').dispatchEvent(new Event('input', { bubbles: true }));
  closeBrowser();
  $('#prompt').focus();
};

// Close workspace browser immediately on ANY outside pointer, keyboard, focus, form, or popup action.
document.addEventListener('pointerdown', event => {
  const dialog = $('#browser-dialog');
  if (!dialog?.open || browserOpening) return;
  const target = event.target;
  const modalBackdrop = target === dialog && dialog.matches?.(':modal') && isOutsideDialogRect(dialog, event);
  if (!modalBackdrop && keepsBrowserOpen(target)) return;
  if (!modalBackdrop && event.button === 0 && target?.closest?.(BROWSER_HEADER_BUTTONS)) return;
  closeBrowser();
}, true);
document.addEventListener('click', event => {
  const dialog = $('#browser-dialog');
  if (!dialog?.open || browserOpening) return;
  const target = event.target;
  const modalBackdrop = target === dialog && dialog.matches?.(':modal') && isOutsideDialogRect(dialog, event);
  if (!modalBackdrop && keepsBrowserOpen(target)) return;
  if (!modalBackdrop && target?.closest?.(BROWSER_HEADER_BUTTONS)) return;
  closeBrowser();
}, true);
document.addEventListener('focusin', event => {
  const dialog = $('#browser-dialog');
  if (!dialog?.open || browserOpening) return;
  const target = event.target;
  if (keepsBrowserOpen(target)) return;
  if (target?.closest?.(BROWSER_HEADER_BUTTONS)) return;
  closeBrowser();
}, true);
document.addEventListener('keydown', event => {
  const dialog = $('#browser-dialog');
  if (!dialog?.open || browserOpening) return;
  if (BROWSER_MODIFIER_KEYS.has(event.key) || event.key === 'Escape') return;
  if (keepsBrowserOpen(event.target) || keepsBrowserOpen(document.activeElement)) return;
  if (event.target?.closest?.(BROWSER_HEADER_BUTTONS) && (event.key === 'Enter' || event.key === ' ')) return;
  closeBrowser();
}, true);
for (const outsideEvent of ['input', 'change', 'submit', 'contextmenu']) {
  document.addEventListener(outsideEvent, event => {
    const dialog = $('#browser-dialog');
    if (!dialog?.open || browserOpening) return;
    if (keepsBrowserOpen(event.target)) return;
    closeBrowser();
  }, true);
}
document.addEventListener('beforetoggle', event => {
  const dialog = $('#browser-dialog');
  if (!dialog?.open || browserOpening) return;
  const target = event.target;
  if (!target || target === dialog || target.id === 'saved-popup') return;
  if (keepsBrowserOpen(target)) return;
  if (event.newState === 'open' && (target.tagName === 'DIALOG' || target.hasAttribute?.('popover'))) {
    closeBrowser();
  }
}, true);

// The bot's running tasks, each with its output and its own Stop: Claude's background commands, Monitors and
// subagents, and Codex commands that have run a while (quick ones would only flash by).
const LONG_COMMAND_MS = 5000;
let taskOutput = null; // { sessionId, taskId, text } while one task's output is open
let taskOutputTimer = null;
let longCommandTimer = null;

function runningTasks(session) {
  if (!session || state.busy !== session.id)
    return [];

  const now = Date.now();
  // Only this turn's: an item a crash left "inProgress" is not running.
  const commands = session.items.filter(item => item.type === 'commandExecution' && item.status === 'inProgress' &&
    item.processId && item.turnId === session.turnId);
  const waiting = commands.filter(item => now - item.createdAt < LONG_COMMAND_MS);
  clearTimeout(longCommandTimer);
  if (waiting.length)
    longCommandTimer = setTimeout(() => { renderBackgroundTasks(); renderTasksPanel(); }, Math.min(...waiting.map(item => item.createdAt + LONG_COMMAND_MS - now)) + 50);

  const long = commands.filter(item => !waiting.includes(item))
    .map(item => ({ id: item.processId, description: item.command, type: 'command', startedAt: item.createdAt }));
  return [...(session.background?.tasks || []), ...long];
}

function closeTaskOutput() {
  clearInterval(taskOutputTimer);
  taskOutput = null;
}

async function openTaskOutput(sessionId, taskId) {
  closeTaskOutput();
  taskOutput = { sessionId, taskId, text: 'Reading output…' };
  const read = async () => {
    let text;
    try {
      const { output, truncated } = await api.backgroundTask(sessionId, taskId, 'output');
      // Claude keeps the last 8 KiB, escape sequences included.
      text = (truncated ? '…' : '') + (String(output || '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '') || '(no output yet)');
    } catch (error) { text = error.message; }
    if (taskOutput?.taskId !== taskId)
      return;

    taskOutput.text = text;
    renderBackgroundTasks();
  };
  taskOutputTimer = setInterval(read, 2000);
  renderBackgroundTasks();
  await read();
}

// Claude answered and only its background tasks are left running.
function backgroundWait(session) {
  const count = session?.background?.idle ? session.background.tasks.length : 0;
  return count ? `is waiting on ${count} background task${count === 1 ? '' : 's'}` : '';
}

let lastBackgroundTasksKey = null;
function renderBackgroundTasks() {
  const session = current();
  const tasks = runningTasks(session);
  if (taskOutput && (taskOutput.sessionId !== session?.id || !tasks.some(task => task.id === taskOutput.taskId)))
    closeTaskOutput();

  const list = $('#background-tasks');
  const activeOutput = taskOutput?.sessionId === session?.id ? taskOutput : null;
  const tasksKey = JSON.stringify([session?.id || null, tasks, activeOutput]);
  if (tasksKey === lastBackgroundTasksKey) return;
  lastBackgroundTasksKey = tasksKey;
  const focused = list.contains(document.activeElement) ? document.activeElement.dataset : null;
  list.replaceChildren();
  list.hidden = !tasks.length;
  for (const task of tasks) {
    const row = element('div', 'queued-message');
    const shell = ['local_bash', 'command'].includes(task.type);
    const kind = task.agent ? `Subagent (${task.agent})` : task.type === 'command' ? 'Running' : shell ? 'Background' : 'Task';
    const label = element('span', '', `${kind}: ${task.description}`);
    label.title = task.startedAt ? `${task.description}\nStarted ${new Date(task.startedAt).toLocaleTimeString()}` : task.description;
    row.append(label);
    if (shell) {
      const open = taskOutput?.taskId === task.id;
      const output = element('button', 'compact-action', open ? 'Hide output' : 'Output');
      output.type = 'button';
      output.dataset.taskId = task.id;
      output.dataset.taskAction = 'output';
      output.onclick = () => {
        if (!open)
          return openTaskOutput(session.id, task.id);

        closeTaskOutput();
        renderBackgroundTasks();
      };
      row.append(output);
    }
    const stop = element('button', 'compact-action', 'Stop');
    stop.type = 'button';
    stop.dataset.taskId = task.id;
    stop.dataset.taskAction = 'stop';
    stop.title = 'Stop only this task; the chat and its other tasks go on';
    stop.setAttribute('aria-label', `Stop background task: ${task.description}`);
    stop.onclick = async () => {
      stop.disabled = true;
      try { await api.backgroundTask(session.id, task.id, 'stop'); }
      catch (error) {
        stop.disabled = false;
        notify(error);
      }
    };
    row.append(stop);
    list.append(row);
    if (taskOutput?.taskId === task.id) {
      const output = element('pre', 'background-output', taskOutput.text);
      list.append(output);
      output.scrollTop = output.scrollHeight; // the newest lines, like a terminal
    }
  }
  if (focused?.taskId && focused?.taskAction) {
    [...list.querySelectorAll('button')].find(b => b.dataset.taskId === focused.taskId && b.dataset.taskAction === focused.taskAction && !b.disabled)?.focus({ preventScroll: true });
  }
}

let lastSessionIconKey = '';
let lastQueueKey = '';
function renderMessageQueue(session, ready) {
  const queueEl = $('#message-queue');
  // The user's queued messages, also those the Secondary model reads or holds (2026-11-06, the user: they are the user's,
  // not its queue). Only the steps it split off show in the chat instead (renderMessages).
  const items = (session?.queue || []).filter(message => !message.agentReply && !message.sending && !message.step);
  const revise = !!(session?.delegation && !session.delegation.delivered && !session.delegation.cancelled);
  const sendAction = (state.busy && !session?.groupTurn) || revise ? 'steer' : 'send';
  const steerBlocked = !!(state.busy && (state.busy !== selectedId || (!revise && ((!session?.turnId && providerCaps(session?.activeProvider).steer && !state.coordinator) || session?.compacting))));
  const steerTitle = sendAction === 'steer' && !revise ? sendNowTitle(session?.activeProvider) : '';
  const queueKey = JSON.stringify([
    session?.id || null,
    items.map(m => [m.id, !!m.waiting, m.error || '', !!m.triage, m.text, m.images?.length || 0, m.note || '', m.ack?.text || '', !!m.mayCancel, !!m.uncertain]),
    revise, session?.delegation?.state || null, !!session?.queueSending, !!session?.compacting,
    !!session?.groupTurn, ready, sendAction, steerBlocked, steerTitle,
  ]);
  if (queueKey === lastQueueKey) return;
  lastQueueKey = queueKey;
  const focused = queueEl.contains(document.activeElement) ? document.activeElement.dataset : null;
  const rows = [];
  for (const message of items) {
    const row = element('div', 'queued-message');
    const text = element('span', '', `${message.waiting ? 'Waiting' : message.error ? 'Paused' : message.triage ? 'Reading' : 'Queued'}: ${message.text}${message.images.length ? ` (${message.images.length} images)` : ''}`);
    text.title = message.waiting ? 'Claude has this message and takes it after its current step.' : message.triage ? 'The Secondary model is reading this message.' : message.error || message.text;
    // The Secondary model's note on a message it holds (when it runs, or its question) and its reply, which goes into the
    // chat with the message when it runs (controller/direct-answer.cjs).
    if (message.note) text.append(element('small', 'queued-note', message.note));
    if (message.ack?.text) text.append(element('small', 'queued-note', message.ack.text));
    // The Secondary model only suggests removing it (suggestDrop); the user decides with ×.
    if (message.mayCancel) text.append(element('small', 'queued-note', 'A newer message may cancel this one. Remove it with × if so.'));
    row.append(text);
    for (const [action, label] of [[sendAction, 'Send now'], ['edit', '✎'], ['remove', '×']]) {
      const button = element('button', 'compact-action', label);
      button.type = 'button';
      button.classList.add(`queue-${action}`);
      button.dataset.messageId = message.id;
      button.dataset.queueAction = action;
      if (action === 'steer' && !revise) button.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 5v7a3 3 0 0 1-3 3H5m4-4-4 4 4 4"/></svg><span>Send now</span>';
      if (action === 'edit') button.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 5 4 4M4 20l4-1L20 7a2.8 2.8 0 0 0-4-4L4 15Z"/></svg>';
      if (action === 'remove') button.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="m6 6 12 12M18 6 6 18"/></svg>';
      button.setAttribute('aria-label', action === 'remove' ? 'Remove queued message' : action === 'edit' ? 'Edit queued message' : label);
      // Send now waits while the Secondary model reads the message (queuedMessage refuses it meanwhile).
      button.disabled = (['steer', 'send'].includes(action) && message.triage) ||
        (action === 'steer' && (revise && !['queued', 'running'].includes(session.delegation.state))) || !!session.queueSending || (action !== 'steer' && message.waiting) || (action !== 'remove' && (message.uncertain || (action !== 'edit' && (!ready || steerBlocked))));
      button.title = ['steer', 'send'].includes(action) && message.triage ? 'The Secondary model is still reading this message'
        : action !== 'steer' && message.waiting ? 'Claude already has this message'
        : action === 'edit' ? 'Move back to the composer to edit and resend'
        : action === 'send' && session.groupTurn ? 'Stop the current group reply, then send this message'
        : action === 'steer' && !revise ? steerTitle
          : button.getAttribute('aria-label');
      button.onclick = () => queueAction(session.id, message.id, action);
      row.append(button);
    }
    rows.push(row);
  }
  queueEl.replaceChildren(...rows);
  if (focused?.messageId && focused?.queueAction) {
    [...queueEl.querySelectorAll('button')].find(b => b.dataset.messageId === focused.messageId && b.dataset.queueAction === focused.queueAction && !b.disabled)?.focus({ preventScroll: true });
  }
}

function render() {
  if (!state) return;
  renderSlashMenu();
  probeWorkspace();
  const session = current();
  renderAgents();
  renderGroups();
  $('#route-preview').hidden = !!state.coordinator;
  const ready = state.connection === 'ready';
  const selectedProfile = state.agents?.find(a => a.id === selectedAgent);
  $('#session-title').textContent = session?.group ? session.title : selectedProfile?.name || 'Assistant';
  const sessionTransient = $('#session-transient');
  sessionTransient.hidden = !!session?.group || !selectedProfile?.transient;
  sessionTransient.title = TRANSIENT_NOTE;
  const iconAgent = session?.group ? session.id : selectedAgent;
  const iconIsHub = !session?.group && selectedAgent === 'main';
  const sessionIconKey = `${iconAgent}\0${iconIsHub}`;
  if (sessionIconKey !== lastSessionIconKey) {
    lastSessionIconKey = sessionIconKey;
    $('#session-icon').replaceChildren(HarnessMosaic.icon(iconAgent, iconIsHub));
  }
  const readOnly = readOnlyNote();
  $('#prompt').placeholder = readOnly || `Message ${$('#session-title').textContent}…`;
  $('#prompt').readOnly = !!readOnly;
  $('#welcome .suggestions').hidden = !!readOnly;
  $('#group-owner').hidden = !session?.group;
  $('#group-mention').hidden = !session?.group;
  $('#group-mention').disabled = submitting || readingImages || changingPermissions;
  $('#session-path').textContent = session?.workspace || state.settings.workspace;
  const compactable = state.coordinator ? !!session?.items.length : providerCaps(session?.activeProvider).compact && (session?.activeProvider === 'claude-cli' ? !!session.claudeSessionId : !!session?.threadId);
  $('#context-meter').setAttribute('aria-disabled', String(!compactable || !ready || !session?.items.some(item => item.type === 'userMessage') || !!state.busy || submitting));
  const permission = state.accessModes.find(mode => mode.id === (session?.access || draftAccess || state.settings.access));
  if (!$('#permissions').options.length)
    // Chromium sizes the popup to the text and ignores the option's right padding, so trailing spaces keep the right edge clear.
    for (const mode of state.accessModes) $('#permissions').add(new Option(mode.label + '   ', mode.id));
  $('#permissions').value = permission.id;
  $('#permissions').title = `${permission.label}: ${permission.description}`;
  $('#permissions').setAttribute('aria-label', `Session permissions: ${permission.label}`);
  $('#permissions').disabled = changingPermissions || submitting || !!session?.groupTurn || !!(session && state.busy === session.id) || !!readOnlyNote();
  $('#permissions').classList.toggle('full-access', permission.id === 'danger-full-access');
  $('#browse-session').disabled = !selectedId;
  syncBrowserTabDisabled();
  const jevIssue = jevHealth();
  const jevKeySaved = state.jev.keySaved ?? state.jev.configured;
  const jevBusy = !!(state.anyAgentBusy || state.busy || testingJev);
  $('#jev-status').textContent = testingJev ? 'Testing…' : state.jev.enabled === false ? 'Disabled' : jevIssue ? 'Unavailable' : state.jev.configured ? 'Key saved' : 'No key saved';
  $('#jev-plug').className = `provider-plug ${jevIssue ? 'unavailable' : state.jev.configured ? 'connected' : 'disconnected'}`;
  $('#jev-plug').disabled = jevBusy;
  $('#jev-plug').title = !jevKeySaved ? 'Add Jev API key' : state.jev.enabled === false ? 'Enable Jev' : 'Disable Jev';
  $('#jev-plug').setAttribute('aria-label', $('#jev-plug').title);
  $('#jev-plug').setAttribute('aria-pressed', String(!!state.jev.configured));
  $('#jev-health').textContent = jevIssue;
  $('#jev-test').disabled = !state.jev.configured || jevBusy;
  $('#jev-remove').disabled = !jevKeySaved || jevBusy;
  $('#jev-save').disabled = jevBusy;
  renderComposerModels();
  showMode(state.settings.mode);
  fitComposer();
  $('#welcome').hidden = chatSessions(session).some(chat => chat.items.length || chat.pendingMessage);
  renderSendButton();
  renderGoalBar();
  renderMessageQueue(session, ready);
  renderBackgroundTasks();
  $('#send').disabled = ((!ready || (state.coordinator && !currentMode())) && !knownCommand($('#prompt').value)) || missingMessage($('#prompt').value) || !!session?.queueSending || !!session?.compacting || (state.busy && state.busy !== selectedId && !state.coordinator) || changingPermissions || submitting || readingImages || (!$('#prompt').value.trim() && !attachedImages().length && !attachedFiles().length);
  renderImages();
  const commands = commandWork.get(selectedId) || [];
  const botWorking = !!session?.groupTurn || (!!state.busy && state.busy === selectedId && !session?.pendingMessage);
  $('#working').hidden = !botWorking && !commands.length;
  const turnError = state.busy === selectedId ? '' : session?.error || '';
  const warning = state.busy === selectedId ? '' : turnWarning(session);
  $('#turn-error').textContent = turnError ? `${session.status === 'interrupted' ? 'Stopped' : 'Turn failed'}: ${turnError}`
    : warning ? `Warning: ${warning}` : '';
  $('#turn-error').hidden = !turnError && !warning;
  renderModelFetching();
  const botText = (session?.groupTurn ? `${session.groupTurn.round > 1 ? `Round ${session.groupTurn.round} · ` : ''}${session.groupTurn.name} ${session.groupTurn.state === 'needs-input' ? 'needs your input' : session.groupTurn.state === 'waiting' ? 'is waiting to reply' : 'is replying'}…` : '') || session?.waitingForAgent || (session?.compacting ? 'Compacting conversation context…' : state.routing === selectedId && state.routing
    ? '' : `${session?.routes.at(-1)?.label || 'Codex CLI'} ${backgroundWait(session) || 'is working'}…`);
  $('#working-text').textContent = [...commands, ...(botWorking && botText ? [botText] : [])].join(' · ');
  const usage = session?.usage;
  const total = usage?.total;
  const { contextWindow, contextTokens, contextKnown } = contextUsage(session);
  const contextPercent = contextKnown ? Math.min(100, Math.max(0, contextTokens / contextWindow * 100)) : 0;
  const contextLabel = contextKnown ? `${Math.round(contextPercent)}% context used (estimate from the latest provider report: ${contextTokens.toLocaleString()} / ${contextWindow.toLocaleString()} tokens)` : 'Context usage unavailable until the provider reports the context size and token usage.';
  $('#context-meter').style.setProperty('--context-used', `${contextPercent}%`);
  $('#context-meter').classList.toggle('unknown', !contextKnown);
  $('#context-meter').setAttribute('aria-label', `${contextLabel}. Compact context`);
  $('#context-detail').textContent = state.coordinator ? contextLabel + '\n' + (session?.compacting ? 'Compacting Hub context…' : 'Hub summarizes older context automatically. Click to compact now; visible history is kept.') : !providerCaps(session?.activeProvider).usage ? `${providerTitle(session?.activeProvider)} does not report token usage here.` : contextLabel + (session?.compacting ? '\nCompacting context…' : providerCaps(session?.activeProvider).compact ? '\nClick to compact context.' : '');
  const compact = n => new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 }).format(n);
  const hasBreakdown = !usage?.cacheUnknown && Number.isFinite(total?.inputTokens) && Number.isFinite(total?.cachedInputTokens) && Number.isFinite(total?.outputTokens);
  const providerHover = providerConnectionSummary();
  $('#usage').textContent = !providerCaps(session?.activeProvider).usage ? `Usage not reported by ${providerTitle(session?.activeProvider)}` : hasBreakdown
    ? `${compact(total.inputTokens)} input · ${total.inputTokens ? Math.round(total.cachedInputTokens / total.inputTokens * 100) : 0}% cached · ${compact(total.outputTokens)} output`
    : Number.isFinite(total?.inputTokens) && Number.isFinite(total?.outputTokens)
      ? `${compact(total.inputTokens)} reported input · ${compact(total.outputTokens)} output`
      : total?.totalTokens !== undefined ? `${compact(total.totalTokens)} reported tokens` : 'Usage not reported yet';
  if (usage?.incomplete && total) $('#usage').textContent += ' · partial';
  $('#usage').title = providerHover + (hasBreakdown
    ? `\n\nSession totals: ${total.inputTokens.toLocaleString()} input (${total.cachedInputTokens.toLocaleString()} cached, ${Math.max(0, total.inputTokens - total.cachedInputTokens).toLocaleString()} uncached), ${total.outputTokens.toLocaleString()} output. Reasoning is included in output. Latest request input: ${usage.last?.inputTokens?.toLocaleString() ?? 'unknown'}. These are token counts, not dollars or allowance usage.`
    : '\n\nHover lists providers. Token totals appear after the provider reports usage.');
  renderProviderConnections();
  window.HarnessTips?.render();
  renderJobActivity(session);
  renderTasksPanel();
  renderMessages(session);
  renderRequest();
  renderCommandPanel();
  renderUsageWidget();
  renderSuggestion();
  if ($('#agent-dialog').open && $('#agent-dialog').dataset.agentId) renderSubBots($('#agent-subbots'), $('#agent-dialog').dataset.agentId);
  if ($('#hub-dialog').open) renderSubBots($('#hub-subbots'), 'main');
}

let jobActivityKey = '';
function agentContexts() {
  return [...Object.entries(fleetState?.agentStates || {}), ...Object.entries(fleetState?.executionStates || {})];
}
let viewedJob = null;
let jobDraft = null;
function jobRecord(id) {
  for (const [agentId, worker] of agentContexts()) for (const chat of worker.sessions) {
    const job = [chat.delegation, ...(chat.delegationQueue || [])].find(entry => entry?.id === id);
    if (job) return { agentId, worker, chat, job };
  }
  for (const [agentId, worker] of agentContexts()) for (const chat of worker.sessions) {
    const task = (chat.tasks || []).find(task => task.id === id && task.foreground && task.budgetId);
    if (task) return { agentId, worker, chat, task,
      job: { id: task.id, title: task.goal.replace(/\s+/g, ' ').slice(0, 65), owner: chat.id, source: chat.id,
        access: task.access, budgetId: task.budgetId, state: task.budgetResumePending ? 'queued' : task.state,
        delivered: !task.budgetPaused && !task.budgetResumePending && ['checks-passed', 'not-checked', 'blocked', 'needs-you', 'cancelled'].includes(task.state),
        cancelled: !!task.cancelled, error: task.budgetResumeError, artifacts: task.artifacts } };
  }
  for (const [, worker] of agentContexts()) for (const chat of worker.sessions) {
    const receipt = chat.items.find(item => item.localOnly && item.type === 'agentResult' && item.deliveryId === id);
    if (receipt) return { agentId: receipt.agentId, worker, chat, receipt,
      job: { id, title: receipt.title, task: receipt.assignment, amendments: receipt.amendments,
        error: receipt.error, cancelled: receipt.status === 'cancelled', revision: receipt.revision, delivered: true, owner: chat.id,
        access: chat.access, artifacts: receipt.artifacts, budgetId: receipt.budgetId, workspaceCopy: receipt.workspaceCopy } };
  }
}
function saveJobDraft() {
  if (!viewedJob) return;
  jobDraft = { id: viewedJob.id, text: $('#job-update-text').value,
    budget: viewedJob.budgetDirty ? { version: viewedJob.budgetVersion, values: ['#job-budget-limit', '#job-budget-attempts', '#job-budget-tokens'].map(id => $(id).value) } : null };
}
function openJobDetails(id) {
  const record = jobRecord(id);
  if (!record) return notify(new Error('This assignment is no longer available. Its result remains in the owner chat.'));
  closeBrowser();
  saveJobDraft(); // the dialog's close event is queued, so a quick reopen can run before it
  viewedJob = { id, revision: record.job.revision || 1, amendmentId: null };
  $('#job-update-text').value = jobDraft?.id === id ? jobDraft.text : '';
  if (jobDraft?.id === id && jobDraft.budget) {
    Object.assign(viewedJob, { budgetDirty: true, budgetVersion: jobDraft.budget.version });
    [$('#job-budget-limit').value, $('#job-budget-attempts').value, $('#job-budget-tokens').value] = jobDraft.budget.values;
  }
  $('#job-update-feedback').hidden = true;
  $('#job-budget-feedback').hidden = true;
  $('#job-budget').open = false;
  renderJobDetails();
  if (!$('#job-dialog').open) $('#job-dialog').show();
  $('#job-dialog').focus();
}
function renderJobDetails() {
  if (!viewedJob) return;
  const record = jobRecord(viewedJob.id);
  if (!record) { $('#job-dialog').close(); return; }
  const { job, chat, agentId, worker, receipt, task } = record;
  const budget = fleetState?.jobBudgets?.[job.budgetId];
  const copy = job.workspaceCopy && (fleetState?.jobWorkspaces?.[job.workspaceCopy.workspace] || job.workspaceCopy);
  const name = id => state.agents?.find(agent => agent.id === id)?.name || 'Bot';
  $('#job-details-heading').textContent = 'Task';
  const status = job.cancelled ? (job.delivered ? 'Cancelled' : 'Stopping') : budget?.state === 'paused' && !job.delivered ? (budget.stopping ? 'Pausing…' : 'Paused') : task ? task.resumedAsJobId ? 'Continued in background' : task.budgetResumePending ? 'Queued to continue in background' : task.summary || 'Working' : job.delivered ? 'Result returned'
    : job.quotaPause || chat.quotaWaiting ? 'Paused'
    : worker.requests.length ? 'Needs input' : ({ queued: 'Queued', running: 'Working', revising: 'Updating' })[job.state] || 'Needs review';
  $('#job-copy-location').hidden = !copy;
  $('#job-copy-location').textContent = copy ? `Project copy: ${copy.workspace}\nChanges stay here until you apply them.` : '';
  $('#job-copy-apply').hidden = !copy || !job.delivered;
  $('#job-copy-apply').onclick = () => applyCopy(copy.workspace);
  const verification = fleetState?.jobVerification?.[job.id] || receipt?.verification;
  const verificationKey = JSON.stringify(verification || null);
  if ($('#job-verification').dataset.key !== verificationKey) {
    $('#job-verification').dataset.key = verificationKey;
    $('#job-verification').replaceChildren(renderVerification(verification, true));
    $('#job-verification').hidden = !$('#job-verification summary');
  }
  const copyStatus = !job.delivered && copy?.state === 'preparing' ? 'Preparing workspace' : !job.delivered && copy?.state === 'failed' ? 'Needs review' : status;
  $('#job-details-status').textContent = `${name(agentId)} · ${copyStatus}`;
  const failure = job.revisionError || job.deliveryError || job.error || job.quotaPause?.reason || chat.quotaWaiting?.reason || (job === chat.delegation && chat.error);
  $('#job-details-error').textContent = failure || '';
  $('#job-details-error').hidden = !failure;
  const recovery = !job.delivered && !job.cancelled && job.state === 'interrupted' && !job.recovery?.resumed ? job.recovery : null;
  $('#job-recovery').hidden = !recovery;
  if (recovery) {
    const fresh = recovery.kind === 'not-started';
    $('#job-recovery-text').textContent = fresh
      ? 'Harness restarted before this assignment started. Start it now, or return it to its owner without running it.'
      : 'Harness restarted while this assignment was running. It may have changed files or run commands, so it will not run again by itself. Check the evidence below, then return it to its owner as interrupted and ask again for a new run.';
    $('#job-recovery-start').hidden = !fresh || job.recoveryVersion !== 1;
    $('#job-recovery-start').disabled = $('#job-recovery-return').disabled = !!viewedJob.reconciling;
  }
  const published = $('#job-artifacts');
  const artifactKey = JSON.stringify([chat.id, receipt?.id, job.artifacts]);
  if (published.dataset.key !== artifactKey) {
    published.dataset.key = artifactKey;
    published.replaceChildren(renderArtifacts(job.artifacts, chat.id, receipt?.id));
  }
  published.hidden = !job.artifacts?.length;
  const assignment = task?.goal || job.originalRequest?.text || job.task?.replace(/^Task from agent [^\n]*\n\n/, '') || job.title || receipt?.title || '';
  const updates = (job.amendments || []).map(change => change.text).filter(Boolean);
  const transcript = [assignment, ...updates.map(text => 'Update: ' + text), task?.originalImageCount ? task.originalImageCount + ' attached image(s)' : ''].filter(Boolean).join('\n\n');
  if ($('#job-details-log').textContent !== transcript) $('#job-details-log').textContent = transcript;
  $('#job-details-log').hidden = !transcript;
  $('#job-update-form').hidden = !!task || !!job.delivered || !!job.cancelled;
  $('#job-budget').hidden = !budget || (budget.limitsEnabled === false && budget.state !== 'paused');
  if (budget) {
    const unlimited = budget.limitsEnabled === false;
    for (const field of $('#job-budget-form').querySelectorAll('label, input')) field.hidden = unlimited;
    const used = (budget.usedMs / 60000).toFixed(1), limit = budget.limitMs / 60000;
    $('#job-budget-summary').textContent = `Limits · ${budget.state === 'paused' ? (budget.stopping ? 'Pausing… · ' : 'Paused · ') : ''}${used} / ${limit} min`;
    if (unlimited) $('#job-budget-summary').textContent = budget.stopping ? 'Pausing…' : 'Paused';
    $('#job-budget-status').textContent = budget.reason || '';
    $('#job-budget-status').hidden = !budget.reason;
    const usage = budget.usage || {};
    $('#job-budget-usage').textContent = (usage.attempts || 0) + ' / ' + budget.limitAttempts + ' attempts';
    $('#job-budget-usage').hidden = unlimited;
    if (!viewedJob.budgetDirty) {
      viewedJob.budgetVersion = budget.version;
      $('#job-budget-limit').value = limit;
      $('#job-budget-attempts').value = budget.limitAttempts;
      $('#job-budget-tokens').value = budget.limitTokens ?? '';
    }
    $('#job-budget-save').textContent = budget.state === 'paused' ? 'Resume' : 'Save limit';
    $('#job-budget-save').disabled = !!viewedJob.budgetPending || !!budget.stopping;
  }
  const editable = !viewedJob.pending && !job.delivered && !job.cancelled && ['queued', 'running'].includes(job.state);
  $('#job-update-send').disabled = !editable;
  $('#job-update-text').disabled = !editable;
  const change = job.amendments?.find(entry => entry.id === viewedJob.sentAmendmentId);
  if (change) {
    $('#job-update-feedback').textContent = change.state === 'applied' ? 'Applied to the assignment.' : 'Received. Waiting for provider acceptance.';
    $('#job-update-feedback').hidden = false;
  }
}
function conversationJobs(session) {
  if (!session) return [];
  const workers = agentContexts();
  const owners = new Map(workers.flatMap(([agentId, worker]) => worker.sessions.map(chat => [chat.id, agentId])));
  const groups = new Map(workers.flatMap(([, worker]) => worker.sessions.filter(chat => chat.group).map(chat => [chat.id, chat])));
  const direct = workers.flatMap(([agentId, worker]) => worker.sessions.flatMap(chat => (chat.tasks || [])
    .filter(task => task.foreground && task.budgetId && !task.cancelled && !task.resumedAsJobId &&
      (!['checks-passed', 'not-checked', 'blocked', 'needs-you', 'cancelled'].includes(task.state) || task.budgetPaused || task.budgetResumePending) &&
      (chat.id === session.id || (selectedAgent !== 'main' && agentId === selectedAgent)))
    .map(task => {
      const budget = fleetState?.jobBudgets?.[task.budgetId], name = state.agents?.find(agent => agent.id === agentId)?.name || 'Bot';
      return { agentId, contextId: chat.id, id: task.id, jobId: task.id, directTask: true, title: task.goal.replace(/\s+/g, ' ').slice(0, 65),
        name, ownerId: agentId, owner: name, error: task.budgetResumeError || (budget?.state === 'paused' ? budget.reason : null),
        status: budget?.state === 'paused' ? budget.stopping ? 'Pausing…' : 'Paused' : task.budgetResumePending ? 'Queued' : 'Running' };
    })));
  return [...direct, ...workers.flatMap(([agentId, worker]) => worker.sessions.flatMap(chat =>
    [chat.delegation, ...(chat.delegationQueue || [])]
      .filter(job => job && !job.delivered && ((job.owner || job.source) === session.id || job.source === session.id ||
        chat.id === session.id || (selectedAgent !== 'main' && (agentId === selectedAgent || owners.get(job.owner || job.source) === selectedAgent))))
      .map(job => {
        const queued = job !== chat.delegation;
        const budget = fleetState?.jobBudgets?.[job.budgetId];
        const copy = job.workspaceCopy && fleetState?.jobWorkspaces?.[job.workspaceCopy.workspace];
        return { agentId, contextId: chat.id, id: queued ? job.id : chat.id, jobId: job.id, title: job.title || chat.title,
          change: job.amendments?.at(-1), error: budget?.state === 'paused' ? budget.reason : job.revisionError || job.deliveryError || job.error || job.quotaPause?.reason || chat.quotaWaiting?.reason,
          ownerId: owners.get(job.owner || job.source), ownerGroupId: groups.has(job.owner || job.source) ? job.owner || job.source : null,
          owner: (state.agents?.find(agent => agent.id === owners.get(job.owner || job.source))?.name || 'Bot') +
            (groups.has(job.owner || job.source) ? ' · ' + groups.get(job.owner || job.source).title : ''),
          name: state.agents?.find(agent => agent.id === agentId)?.name || 'Bot',
          status: job.cancelled ? 'Stopping…' : copy?.state === 'failed' ? 'Needs review' : copy?.state === 'preparing' ? 'Preparing workspace' : budget?.state === 'paused' ? (budget.stopping ? 'Pausing…' : 'Paused') : ['interrupted', 'delivery-pending', 'revision-blocked'].includes(job.state) ? 'Needs review'
            : job.quotaPause || chat.quotaWaiting ? 'Paused'
            : job.state === 'revising' ? 'Updating…' : queued || job.state === 'queued' || chat.capacityWaiting ? 'Queued'
            : worker.requests.length ? 'Needs input' : chat.waitingForAgent || worker.waitingForAgents?.includes(chat.id) ? 'Waiting' : 'Running' };
      })))];
}

function jobActivityRow(job) {
  const row = element('div', 'job-row');
  const text = element('div', 'job-description');
  text.append(element('strong', '', `${job.name} · ${job.status}`), element('p', '', `Owner: ${job.owner} · ${job.title}`));
  if (job.change) text.append(element('p', '', `Change ${job.change.state === 'applied' ? 'applied' : 'received'} · revision ${job.change.revision}`));
  if (job.error) text.append(element('p', 'muted', job.error));
  const open = element('button', 'compact-action', 'Details'); open.type = 'button';
  open.onclick = () => openJobDetails(job.jobId);
  row.append(text, open);
  if (job.ownerId && (job.ownerId !== selectedAgent || (job.ownerGroupId && job.ownerGroupId !== selectedId))) {
    const owner = element('button', 'compact-action', 'Open owner'); owner.type = 'button';
    owner.onclick = () => selectAgent(job.ownerId, job.ownerGroupId).catch(notify);
    row.append(owner);
  }
  if (job.status === 'Needs input') {
    const review = element('button', 'compact-action', 'Review'); review.type = 'button';
    review.onclick = () => { reviewingExecution = job.agentId; shownRequest = null; renderRequest(); };
    row.append(review);
  }
  const stop = element('button', 'compact-action', job.status === 'Stopping…' ? 'Stopping…' : 'Stop');
  stop.type = 'button'; stop.disabled = job.status === 'Stopping…';
  stop.setAttribute('aria-label', `Stop task from ${job.name}`);
  stop.onclick = async () => {
    stop.disabled = true; stop.textContent = 'Stopping…';
    try { await window.router.stop(job.id); }
    catch (error) { stop.disabled = false; stop.textContent = 'Stop'; notify(error); }
  };
  row.append(stop); return row;
}

function renderJobActivity(session) {
  const panel = $('#job-activity');
  if (panel.dataset.session !== (session?.id || '')) {
    panel.open = false;
    panel.dataset.session = session?.id || '';
  }
  const jobs = conversationJobs(session);
  const runs = fleetState?.artifactRuns || [];
  const downloads = fleetState?.downloads || { active: 0 };
  const stats = chatItemStats(session);
  const queued = [...(session?.queue || []), ...stats.pendingReplies];
  const replies = queued.filter(message => message.agentReply && !message.agentMail).length;
  const mail = queued.filter(message => message.agentMail).length;
  const owner = state.agents?.find(agent => agent.id === selectedAgent)?.name || 'Assistant';
  const comparisonBatches = stats.comparisonBatches;
  const batch = Object.values(fleetState?.batchReports || {}).findLast(report => report.sessionId === session?.id && !comparisonBatches.has(report.id));
  const key = JSON.stringify([session?.id, session?.queuePaused, jobs, runs, downloads, queued.map(message => message.id), replies, mail, owner, batch?.id, batch?.summary]);
  if (key === jobActivityKey) return;
  jobActivityKey = key;
  panel.hidden = !jobs.length && !runs.length && !downloads.active && !downloads.error && !replies && !mail && !batch;
  const directCount = jobs.filter(job => job.directTask).length, backgroundCount = jobs.length - directCount;
  $('#job-activity-summary').textContent = [directCount ? `${directCount} task${directCount === 1 ? '' : 's'}` : '',
    backgroundCount ? `${backgroundCount} background task${backgroundCount === 1 ? '' : 's'}` : '',
    replies ? `${replies} saved report${replies === 1 ? '' : 's'} · review ${session?.queuePaused ? 'paused' : 'queued'}` : '', mail ? `${mail} message${mail === 1 ? '' : 's'} waiting` : '',
    runs.length ? `${runs.length} running test${runs.length === 1 ? '' : 's'}` : '',
    downloads.error ? 'Download cleanup needs attention' : downloads.active ? `${downloads.active} download${downloads.active === 1 ? '' : 's'}` : '',
    batch ? `Batch report · ${batch.summary}` : '',
    jobs.some(job => job.ownerId !== selectedAgent) ? 'Owners shown below' : `Owner: ${owner}`].filter(Boolean).join(' · ');
  $('#job-activity-list').replaceChildren(...jobs.map(jobActivityRow));
  if (batch) {
    const report = element('button', 'compact-action', 'Batch report'); report.type = 'button';
    report.onclick = () => {
      ensureAllMessagesRendered();
      const target = [...document.querySelectorAll('.batch-report')].find(node => node.dataset.batchId === batch.id);
      if (target) { chatFollowing = false; target.open = true; target.scrollIntoView({ block: 'center', behavior: 'smooth' }); }
    };
    $('#job-activity-list').append(report);
  }
  for (const run of runs) {
    const row = element('div', 'job-row artifact-run');
    const description = element('div', 'job-description');
    description.append(element('strong', '', `${run.label} · ${run.status === 'cleanup-blocked' ? 'Needs cleanup' : run.status === 'stopping' ? 'Stopping…' : 'Test running'}`),
      element('p', '', run.error || run.path));
    const stop = element('button', 'compact-action', run.status === 'cleanup-blocked' ? 'Retry Stop' : 'Stop');
    stop.type = 'button'; stop.disabled = run.status === 'stopping';
    stop.setAttribute('aria-label', `Stop test ${run.label}`);
    stop.onclick = async () => {
      stop.disabled = true;
      try { await window.router.stopArtifactRun(run.id); }
      catch (error) { stop.disabled = false; notify(error); }
    };
    row.append(description, stop); $('#job-activity-list').append(row);
  }
  if (downloads.active || downloads.error) {
    const row = element('div', 'job-row');
    row.append(element('p', '', downloads.error || 'Preparing or transferring artifact files.'));
    const stop = element('button', 'compact-action', downloads.error ? 'Retry cleanup' : 'Stop downloads');
    stop.type = 'button';
    stop.onclick = async () => {
      stop.disabled = true;
      try { await window.router.stopDownloads(); }
      catch (error) { notify(error); }
      finally { stop.disabled = false; }
    };
    row.append(stop); $('#job-activity-list').append(row);
  }
  for (const message of queued.filter(message => message.agentReply && !message.agentMail)) {
    const receipt = session.items.find(item => item.type === 'agentResult' && item.id === message.id);
    $('#job-activity-list').append(element('p', 'muted', `${receipt?.agentName || 'Bot'} · ${(message.agentResult?.request?.text || receipt?.title || 'Saved report').replace(/\s+/g, ' ').slice(0, 200)}`));
  }
  if (replies) $('#job-activity-list').append(element('p', 'muted', session?.queuePaused
    ? 'These reports have already arrived. Review is paused. /clear archives them without running another review.'
    : `${owner} has these reports queued for review.`));
}

function renderArtifacts(records, sessionId, receiptId) {
  const list = element('div', 'artifact-list');
  if (!records?.length) return list;
  list.append(element('p', 'muted', 'Files available'));
  for (const artifact of records) {
    const row = element('div', 'artifact-row');
    row.append(element('span', 'artifact-path', artifact.path));
    const actions = window.router.remote ? [['download', artifact.kind === 'folder' ? 'Download ZIP' : 'Download file']]
      : [['folder', 'Open folder']];
    if (artifact.kind === 'program') actions.push(['run', window.router.remote ? 'Run on runner' : 'Run']);
    for (const [action, label] of actions) {
      const button = element('button', 'compact-action', label); button.type = 'button';
      button.onclick = async () => {
        button.disabled = true; button.textContent = action === 'run' ? 'Checking…' : action === 'download' ? 'Preparing…' : 'Opening…';
        try {
          await window.router.artifactAction({ action, sessionId,
            receiptId: receiptId || `artifact-${artifact.scopeId}-${artifact.id}`,
            artifactId: artifact.id, expectedVersion: artifact.version });
        } catch (error) { notify(error); }
        finally { button.disabled = false; button.textContent = label; }
      };
      row.append(button);
    }
    list.append(row);
  }
  return list;
}

const { reportAnswer } = HarnessReports;

function renderMarkdownHTML(text) {
  return DOMPurify.sanitize(marked.parse(text, { breaks: true }), {
    FORBID_TAGS: ['img', 'style', 'iframe', 'form', 'input', 'button', 'video', 'audio', 'svg', 'math'],
    FORBID_ATTR: ['style'],
  });
}

function hydrateMarkdown(body, images = new Map()) {
  for (const equation of body.querySelectorAll('[data-equation]')) {
    try { katex.render(decodeURIComponent(equation.dataset.equation), equation, { displayMode: equation.dataset.display === 'true', throwOnError: false, trust: false, maxExpand: 100, maxSize: 20 }); }
    catch { equation.textContent = 'Equation could not be displayed.'; }
  }
  for (const code of body.querySelectorAll(':not(pre) > code')) {
    if (code.closest('a') || !BARE_PATH.test(code.textContent)) continue;
    const link = element('a');
    link.href = '#'; link.dataset.path = encodeURIComponent(code.textContent);
    code.replaceWith(link); link.append(code);
  }
  for (const link of body.querySelectorAll('a[data-path]')) {
    link.title = linkTarget(link.dataset.path);
    if (!link.title) link.removeAttribute('data-path');
  }
  // A streaming reply re-renders on every update; `images` keeps one read per path for the message, so the picture neither
  // flickers nor is re-read, while a later message naming the same path still shows the file as it is then.
  for (const holder of body.querySelectorAll('[data-image]')) {
    const target = linkTarget(holder.dataset.image), alt = linkTarget(holder.dataset.alt);
    if (!target) { holder.remove(); continue; }
    const link = element('a', 'linked-image'), image = element('img');
    link.href = '#'; link.dataset.path = holder.dataset.image; link.title = target; image.alt = alt || target;
    link.append(image); holder.replaceWith(link);
    if (!images.has(target)) images.set(target, api.linkImage(target));
    images.get(target).then(url => { image.src = url; }, () => link.replaceChildren(alt || target));
  }
}

function renderMarkdown(body, text, images = new Map()) {
  body._stream = null;
  body.innerHTML = renderMarkdownHTML(text);
  hydrateMarkdown(body, images);
}

// Splits streaming Markdown into a completed top-level prefix and trailing active block so streaming ticks
// only re-parse, sanitize, and KaTeX-render the tail.
const HTML_VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
function updateHtmlTagStack(line, stack) {
  // Ignore inline code spans when scanning raw HTML tags on a line.
  const cleaned = line.replace(/`+[^`]*`+/g, '');
  const tagRe = /<(\/)?([A-Za-z][A-Za-z0-9-]*)(?:\s[^<>]*?)?(\/)?>/g;
  let match;
  while ((match = tagRe.exec(cleaned))) {
    const closing = !!match[1];
    const name = match[2].toLowerCase();
    const selfClosing = !!match[3];
    if (selfClosing || HTML_VOID_TAGS.has(name)) continue;
    if (!closing) {
      stack.push(name);
    } else {
      const idx = stack.lastIndexOf(name);
      if (idx !== -1) stack.length = idx;
    }
  }
}

function splitStreamingMarkdown(text) {
  if (!text || text.length < 400) return { prefix: '', tail: text || '' };
  // Reference link definitions can match links anywhere in the message.
  if (/^[ ]{0,3}\[[^\]\n]+\]:[ \t]*\S/m.test(text)) return { prefix: '', tail: text };

  let fence = null; // { char, len }
  let htmlEndRe = null;
  const htmlTagStack = [];
  let inList = false;
  let lastNonBlankLine = '';
  let lastSafeSplit = 0;
  let pos = 0;
  const len = text.length;

  while (pos < len) {
    const nl = text.indexOf('\n', pos);
    const lineEnd = nl === -1 ? len : nl;
    const line = text.slice(pos, lineEnd);
    const nextPos = nl === -1 ? len : nl + 1;

    if (htmlEndRe) {
      if (htmlEndRe.test(line)) htmlEndRe = null;
      lastNonBlankLine = line;
      pos = nextPos;
      continue;
    }

    if (fence) {
      const trimmed = line.trimStart();
      if ((inList || line.length - trimmed.length <= 3) && trimmed[0] === fence.char) {
        let count = 0;
        while (trimmed[count] === fence.char) count++;
        if (count >= fence.len && !trimmed.slice(count).trim()) fence = null;
      }
      lastNonBlankLine = line;
      pos = nextPos;
      continue;
    }

    if (!line.trim()) {
      let scan = nextPos;
      while (scan < len) {
        const snl = text.indexOf('\n', scan);
        const sEnd = snl === -1 ? len : snl;
        const sLine = text.slice(scan, sEnd);
        if (sLine.trim()) {
          const safeNext =
            htmlTagStack.length === 0 &&
            !/^[ \t]/.test(sLine) &&
            !/^(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/.test(sLine) &&
            !/^>/.test(sLine) &&
            !/^\|/.test(sLine) &&
            !/^\|/.test(lastNonBlankLine) &&
            !/^(?:=+|-+)[ \t]*$/.test(sLine);
          if (safeNext) {
            lastSafeSplit = scan;
            inList = false;
          }
          break;
        }
        scan = snl === -1 ? len : snl + 1;
      }
      pos = scan;
      continue;
    }

    const trimmed = line.trimStart();
    const indent = line.length - trimmed.length;
    if ((inList || indent <= 3) && (trimmed[0] === '`' || trimmed[0] === '~')) {
      const char = trimmed[0];
      let count = 0;
      while (trimmed[count] === char) count++;
      if (count >= 3 && (char !== '`' || !trimmed.slice(count).includes('`'))) {
        fence = { char, len: count };
        lastNonBlankLine = line;
        pos = nextPos;
        continue;
      }
    }

    if (indent <= 3 && /^(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/.test(trimmed)) {
      inList = true;
    } else if (indent === 0 && !/^[ \t]/.test(line)) {
      inList = false;
    }

    if (indent <= 3 && trimmed[0] === '<') {
      if (/^<!--/.test(trimmed) && !/-->/.test(trimmed)) htmlEndRe = /-->/;
      else if (/^<\?(?:[^?]|$)/.test(trimmed) && !/\?>/.test(trimmed)) htmlEndRe = /\?>/;
      else if (/^<!\[CDATA\[/.test(trimmed) && !/\]\]>/.test(trimmed)) htmlEndRe = /\]\]>/;
      else if (/^<![A-Za-z]/.test(trimmed) && !/>/.test(trimmed)) htmlEndRe = />/;
      else {
        const tag = /^<(pre|script|style|textarea)(?=[\s>/]|$)/i.exec(trimmed);
        if (tag && !new RegExp(`</${tag[1]}>`, 'i').test(trimmed)) {
          htmlEndRe = new RegExp(`</${tag[1]}>`, 'i');
        }
      }
    }
    if (!htmlEndRe && line.includes('<')) updateHtmlTagStack(line, htmlTagStack);

    lastNonBlankLine = line;
    pos = nextPos;
  }

  if (lastSafeSplit <= 0 || lastSafeSplit >= len) return { prefix: '', tail: text };
  return { prefix: text.slice(0, lastSafeSplit), tail: text.slice(lastSafeSplit) };
}

function renderStreamingMarkdown(body, text, images = new Map()) {
  const { prefix, tail } = splitStreamingMarkdown(text);
  if (!prefix) {
    renderMarkdown(body, text, images);
    return;
  }
  const prev = body._stream;
  if (prev && prev.prefix === prefix) {
    while (body.childNodes.length > prev.prefixCount) body.lastChild.remove();
  } else if (prev && prefix.startsWith(prev.prefix) && prev.prefix.length > 0) {
    while (body.childNodes.length > prev.prefixCount) body.lastChild.remove();
    const added = prefix.slice(prev.prefix.length);
    const addedContainer = document.createElement('div');
    renderMarkdown(addedContainer, added, images);
    body.append(...addedContainer.childNodes);
    prev.prefix = prefix;
    prev.prefixCount = body.childNodes.length;
  } else {
    renderMarkdown(body, prefix, images);
    body._stream = { prefix, prefixCount: body.childNodes.length };
  }
  if (tail) {
    const tailContainer = document.createElement('div');
    renderMarkdown(tailContainer, tail, images);
    body.append(...tailContainer.childNodes);
  }
}

function renderAgentResult(item, node, session) {
  node.className = 'message job-result';
  const checksFailed = Object.values(item.verification || {}).some(group => group.status === 'failed');
  node.dataset.status = checksFailed ? 'failed' : item.status;
  const status = checksFailed ? 'Checks failed' : { completed: 'Result received', failed: 'Failed', cancelled: 'Cancelled', interrupted: 'Interrupted' }[item.status] || 'Needs review';
  const label = element('div', 'message-label');
  label.append(HarnessMosaic.icon(item.agentId), element('strong', '', item.agentName), document.createTextNode(' · '), element('span', 'result-status', item.superseded ? 'Earlier revision' : status));
  const answer = reportAnswer(item);
  const report = [item.error, answer].filter(Boolean).filter((text, i, all) => all.indexOf(text) === i).join('\n\n');
  const preview = element('div', 'job-result-preview message-body');
  renderMarkdown(preview, report, node.linkedImages ??= new Map());
  const header = element('div', 'job-result-header'); header.append(label);
  if (item.deliveryId) {
    const assignment = element('button', 'compact-action', 'View task'); assignment.type = 'button';
    assignment.onclick = () => openJobDetails(item.deliveryId); header.append(assignment);
  }
  if (item.truncated) {
    const full = element('button', 'compact-action', 'Open full chat'); full.type = 'button';
    full.disabled = !state.agents?.some(agent => agent.id === item.agentId);
    full.onclick = () => selectAgent(item.agentId).catch(notify); header.append(full);
  }
  node.replaceChildren(header, preview);
}

function formatProviderEstimate(usage) {
  const value = usage?.providerEstimateUsd;
  if (!Number.isFinite(value) || value < 0) return 'Not reported';
  return (value > 0 && value < 0.0001 ? '<$0.0001' : '$' + value.toFixed(4)) + (usage.costComplete ? '' : ' (incomplete)');
}

function renderVerification(evidence, configuredOnly = false) {
  const container = element('div', 'job-verification');
  const states = { passed: 'Check passed', failed: 'Check failed', 'needs-review': 'Needs review', 'not-verified': 'Not verified' };
  for (const [kind, label] of [['build', 'Build'], ['launch', 'Launch'], ['gameplay', 'Gameplay'], ['test', 'Tests']]) {
    const group = evidence?.[kind];
    if (configuredOnly && !group?.checks?.length && !['failed', 'needs-review'].includes(group?.status)) continue;
    const row = element('details', 'verification-check');
    row.append(element('summary', '', `${label}: ${states[group?.status] || 'Not verified'}`));
    if (!group?.checks?.length) row.append(element('p', 'muted', 'No host check evidence. A bot report or an available file is not a passed check.'));
    for (const check of group?.checks || []) row.append(element('pre', '', `${check.name} · ${check.status}\n${JSON.stringify(check.argv)}\n${check.cwd}\nExit: ${check.exitCode ?? 'not run'}${check.detail ? '\n' + check.detail : ''}`));
    container.append(row);
  }
  return container;
}

// A two-run comparison (src/comparisons.cjs). Runs show by label while they work; once both are back the card shows the
// verdict, which run had the change, what landed in the project, and Undo for each.
function renderComparison(view, sessionId, opened = true) {
  const details = element('details', 'batch-report comparison-card'); details.open = opened;
  const returned = view.runs.filter(run => run.result).length;
  const verdicts = { helped: 'The change helped', hurt: 'The change hurt', cheaper: 'The change made it cheaper',
    confounded: 'Could not compare fairly', 'no observed effect': 'No clear difference' };
  const status = view.state === 'running' ? `Running · ${returned} of ${view.runs.length} back`
    : view.revealed ? verdicts[view.verdict] || view.verdict : view.state;
  const targets = { bot: 'worker instructions', project: 'project rules', skill: `${view.skill} skill` };
  details.append(element('summary', '', `Comparison${view.number ? ' ' + view.number : ''} · ${view.pairs * 2} runs on ${view.model} · ${status}`),
    element('p', '', `Task: ${view.task}`), element('p', '', `Change to the ${targets[view.target]}: ${view.change}`));
  if (view.error)
    details.append(element('p', 'muted', view.error));
  if (view.revealed)
    details.append(element('p', '', `Verdict: ${view.verdict}, ${view.confidence} confidence.`));

  const applied = view.applied?.files?.length && !view.applied.undoneAt;
  for (let pair = 1; pair <= view.pairs; pair++) {
    const runs = view.runs.filter(run => run.pair === pair);
    if (view.pairs > 1)
      details.append(element('strong', '', `Pair ${pair}`));

    const table = element('table', 'batch-table'), head = element('tr'), body = element('tbody');
    for (const label of ['Run', 'Status', 'Checks', 'Corrections', 'Tokens', 'Active time', '']) {
      const cell = element('th', '', label); cell.scope = 'col'; head.append(cell);
    }
    const thead = element('thead'); thead.append(head); table.append(thead);
    for (const run of runs) {
      const result = run.result, checks = Object.entries(result?.checks || {});
      const row = element('tr', 'batch-entry'), name = element('td');
      name.append(element('strong', '', run.label + (view.revealed ? (run.changed ? ' · with the change' : ' · current setup') : '')));
      if (run.name)
        name.append(element('small', 'muted', run.name));
      row.append(name, element('td', '', result ? result.status : 'Running'),
        element('td', '', result ? `${checks.filter(([, state]) => state === 'passed').length}/${checks.length} passed` : ''),
        element('td', '', String(result?.corrections ?? '')),
        element('td', '', result ? (Number.isFinite(result.tokens) ? result.tokens.toLocaleString() : 'Not fully reported') : ''),
        element('td', '', Number.isFinite(result?.activeMs) ? `${Math.round(result.activeMs / 1000)} s` : ''));
      const action = element('td');
      // By hand only when nothing landed by itself (no run passed, or the project changed meanwhile).
      if (view.revealed && result?.workspace && !applied) {
        const apply = element('button', 'compact-action', 'Apply'); apply.type = 'button';
        apply.setAttribute('aria-label', `Apply run ${run.label}'s changes to my project`);
        apply.onclick = () => applyCopy(result.workspace); action.append(apply);
      }
      // A finished comparison's bots are removed, and their job details with them.
      if (run.jobId && (!result || state.agents?.some(agent => agent.id === result.agentId))) {
        const button = element('button', 'compact-action', 'Details'); button.type = 'button';
        button.setAttribute('aria-label', `Details for run ${run.label}`);
        button.onclick = () => openJobDetails(run.jobId); action.append(button);
      }
      row.append(action); body.append(row);
    }
    table.append(body); details.append(table);

    const answers = element('div', 'comparison-answers');
    for (const run of runs.filter(entry => entry.result)) {
      const answer = element('details', 'activity');
      answer.append(element('summary', '', `Run ${run.label}: answer and diff`), element('pre', '', run.result.text || 'No answer.'),
        element('pre', '', run.result.diff || 'Diff unavailable.'));
      if (run.result.restored?.length)
        answer.append(element('p', 'muted', `Check files restored before its checks: ${run.result.restored.join(', ')}`));
      answers.append(answer);
    }
    details.append(answers);

    const verdict = view.revealed && view.pairVerdicts?.find(entry => entry.pair === pair);
    if (verdict)
      details.append(element('p', '', `${verdict.verdict}: ${verdict.reason}.`));
  }

  if (view.applied?.files?.length)
    details.append(comparisonOutcome(view.applied.undoneAt ? `Run ${view.applied.label}'s changes were undone.`
      : `Applied run ${view.applied.label}'s changes to your project: ${view.applied.files.join(', ')}.`, !view.applied.undoneAt, sessionId, view.id, 'apply'));
  else if (view.applied?.error)
    details.append(element('p', '', view.applied.error));
  if (view.adopted?.skill)
    details.append(comparisonOutcome(view.adopted.undoneAt ? `Restored the previous ${view.adopted.skill} skill.`
      : `Kept the ${view.adopted.skill} skill for this workspace.${view.adopted.expiredAt ? ' Undo expired with the 50-comparison history.' : ''}`,
    !view.adopted.undoneAt && !view.adopted.expiredAt, sessionId, view.id, 'skill'));
  else if (view.adopted?.trial)
    details.append(comparisonOutcome(view.adopted.undoneAt ? 'The rule was taken off its trial.'
      : 'Put the rule on trial: matching tasks carry it, and it is kept after 3 of them pass that check without this failure.',
    !view.adopted.undoneAt, sessionId, view.id, 'rule'));
  else if (view.adopted?.file)
    details.append(comparisonOutcome(view.adopted.undoneAt ? 'The rule was taken out of Harness\'s kept rules again.'
      : view.adopted.existing ? 'The rule was already in Harness\'s kept rules.' : 'Added the rule to Harness\'s kept rules for this workspace.',
    !view.adopted.undoneAt && !view.adopted.existing, sessionId, view.id, 'rule'));
  else if (view.adopted?.error)
    details.append(element('p', '', `The change was not kept: ${view.adopted.error}`));
  details.append(element('p', 'muted', 'One pair is weak evidence.'));
  return details;
}

// A line from Harness about the project's rules and notes (src/controller/trials.cjs, src/controller/chat-scan.cjs), with
// Undo where something changed.
function renderNotice(item, node, session) {
  node.className = 'message notice';
  const notice = item.ruleNotice || {};
  const line = element('p', 'muted', notice.undoneAt ? `${item.text} Undone.` : item.text);
  if (item.skillStoreWarning) {
    const dismiss = element('button', 'compact-action', 'Dismiss'); dismiss.type = 'button';
    dismiss.setAttribute('aria-label', 'Dismiss skill notice');
    dismiss.onclick = async () => {
      dismiss.disabled = true;
      try { await api.dismissSkillNotice(session.id, item.id); }
      catch (error) { dismiss.disabled = false; notify(error); }
    };
    line.append(' ', dismiss);
  }
  if (item.workspaceTrust && !item.trustedAt) {
    const trust = element('button', 'compact-action', 'Trust this folder'); trust.type = 'button';
    trust.setAttribute('aria-label', 'Trust this folder and pass its AGENTS.md to bots');
    trust.onclick = async () => {
      trust.disabled = true;
      try { await api.trustWorkspace(session.id, item.id); }
      catch (error) { trust.disabled = false; notify(error); }
    };
    line.append(' ', trust);
  }
  const undoLabel = { kept: 'Undo the kept rule', rolledBack: 'Put the rule back', trialStarted: 'Stop trying the rule', noteAdded: 'Remove the note',
    noteForgotten: 'Bring the note back' }[notice.kind];
  if (undoLabel && !notice.undoneAt) {
    const undo = element('button', 'compact-action', 'Undo'); undo.type = 'button';
    undo.setAttribute('aria-label', undoLabel);
    undo.onclick = async () => {
      undo.disabled = true;
      try {
        await api.undoRule(session.id, item.id);
      } catch (error) {
        undo.disabled = false;
        notify(error);
      }
    };
    line.append(' ', undo);
  }
  node.replaceChildren(line);
  if (item.wikiSuggestion) node.append(...wikiSuggestionParts(item.wikiSuggestion, session));
}

// /wiki's suggestions, and an Apply that asks this chat's bot to make them under the workspace's own rules.
function wikiSuggestionParts(suggestion, session) {
  const list = element('ol', 'wiki-suggestions');
  for (const entry of suggestion.suggestions) {
    const row = element('li');
    row.append(element('strong', '', entry.page), element('p', '', entry.change), element('p', 'muted', entry.reason));
    list.append(row);
  }
  const apply = element('button', 'compact-action', 'Apply'); apply.type = 'button';
  apply.setAttribute('aria-label', 'Ask this bot to apply the wiki suggestions');
  apply.onclick = () => {
    apply.disabled = true;
    const text = 'Apply these wiki suggestions to docs/wiki, following this workspace\'s rules (AGENTS.md). Check each against the ' +
      'current source first, skip any that no longer hold, and say what you changed:\n\n' +
      suggestion.suggestions.map((entry, index) => `${index + 1}. ${entry.page}: ${entry.change}`).join('\n\n');
    api.send({ id: session.id, text, mode: currentMode(), task: 'on' }).catch(error => {
      apply.disabled = false;
      notify(error);
    });
  };
  return [list, apply];
}

// One thing that happened to the project, with its Undo.
function comparisonOutcome(text, undoable, sessionId, comparisonId, part) {
  const line = element('p', 'comparison-outcome', text);
  if (undoable) {
    const undo = element('button', 'compact-action', 'Undo'); undo.type = 'button';
    undo.setAttribute('aria-label', part === 'apply' ? 'Undo the applied changes' : part === 'skill' ? 'Undo the skill change' : 'Undo the added rule');
    undo.onclick = async () => {
      undo.disabled = true;
      try {
        await api.undoComparison(sessionId, comparisonId, part);
      } catch (error) {
        undo.disabled = false;
        notify(error);
      }
    };
    line.append(' ', undo);
  }
  return line;
}

function renderBatchReport(report, opened = false) {
  const details = element('details', 'batch-report'); details.open = opened;
  details.dataset.batchId = report.id;
  details.append(element('summary', '', `Batch report · ${report.requested} jobs: ${report.summary}`));
  const labels = { returned: 'Returned', failed: 'Failed', interrupted: 'Interrupted', cancelled: 'Cancelled', stopping: 'Stopping', running: 'Running',
    preparing: 'Preparing workspace', paused: 'Paused', pausing: 'Pausing', queued: 'Queued', updating: 'Updating', waiting: 'Waiting for helper',
    'needs-input': 'Needs input', 'needs-review': 'Needs review', 'not-dispatched': 'Not dispatched' };
  const table = element('table', 'batch-table'), head = element('tr');
  const kinds = [['build', 'Build'], ['launch', 'Launch'], ['gameplay', 'Gameplay']];
  if (report.entries.some(job => job.verification?.test?.checks?.length)) kinds.push(['test', 'Tests']);
  for (const label of ['Job', 'Status', ...kinds.map(([, label]) => label), '']) {
    const cell = element('th', '', label); cell.scope = 'col'; head.append(cell);
  }
  const thead = element('thead'); thead.append(head); table.append(thead);
  const body = element('tbody');
  const checks = { passed: 'Check passed', failed: 'Check failed', 'needs-review': 'Needs review', 'not-verified': 'Not verified' };
  for (const job of report.entries) {
    const row = element('tr', 'batch-entry'), name = element('td');
    name.append(element('strong', '', `${job.index}. ${job.name}`));
    if (job.owner) name.append(element('small', 'muted', `Owner: ${job.owner}`));
    if (job.error || job.text) name.append(element('small', 'muted', (job.error || job.text).slice(0, 100)));
    name.title = [job.workspace, job.error || job.text].filter(Boolean).join('\n');
    row.append(name, element('td', '', labels[job.state] || 'Needs review'));
    for (const [kind] of kinds) {
      const cell = element('td', '', checks[job.verification?.[kind]?.status] || 'Not verified');
      cell.dataset.kind = kind; row.append(cell);
    }
    const action = element('td');
    if (job.jobId) {
      const button = element('button', 'compact-action', 'Details'); button.type = 'button';
      button.setAttribute('aria-label', `Details for job ${job.index}: ${job.name}`);
      button.onclick = () => openJobDetails(job.jobId); action.append(button);
    }
    const usage = job.usage;
    action.append(element('small', 'muted', `Estimate: ${formatProviderEstimate(usage)}`));
    row.append(action); body.append(row);
  }
  table.append(body); details.append(table);
  details.append(element('p', 'muted', 'Returned is not verified completion. Checks describe their execution time; later edits are not covered. Cost reports are provider estimates, not invoices.'));
  return details;
}

function contextUsage(session) {
  const usage = session?.usage, contextWindow = usage?.modelContextWindow;
  const contextTokens = usage?.last?.totalTokens ?? (Number.isFinite(usage?.last?.inputTokens) && Number.isFinite(usage?.last?.outputTokens) ? usage.last.inputTokens + usage.last.outputTokens : null);
  const contextKnown = providerCaps(session?.activeProvider).usage && Number.isFinite(contextTokens) && contextTokens >= 0 && Number.isFinite(contextWindow) && contextWindow > 0;
  return { contextWindow, contextTokens, contextKnown };
}

function providerConnectionSummary() {
  if (!state) return '';
  const lines = [
    `Codex CLI · ${state.account ? 'connected' : state.codex?.installed === false ? 'not installed' : 'not connected'}${state.account?.email ? ' · ' + state.account.email : ''}`,
    `Claude CLI · ${claudeInUse() ? claudeDetail(state.claude) : state.claude?.loggedIn ? KEPT_SIGNED_IN : state.claude?.installed === false ? 'not installed' : 'not connected'}`,
    `Cursor CLI · ${cursorInUse() ? (state.cursor.email || state.cursor.identity || 'connected') : state.cursor?.loggedIn ? KEPT_SIGNED_IN : state.cursor?.installed === false ? 'not installed' : 'not connected'}`,
  ];
  return lines.join('\n');
}

// Who wrote a reply: the provider of its turn's route (so older replies are labelled too). API providers run on the
// Codex runtime; a reply without a turn (older data) was Codex's.
const WRITERS = { codex: 'Codex CLI', 'claude-cli': 'Claude CLI', 'cursor-cli': 'Cursor CLI', 'native:muse': 'Muse Code CLI', 'native:antigravity': 'Antigravity CLI', 'native:deepseek': 'DeepSeek Harness CLI' };
function writer(item, session, routeIndex = null) {
  if (item.groupSpeaker) return item.groupSpeaker.name;
  if (item.type === 'plan') return 'Plan';
  if (item.commandFailure || item.commandOutput) return 'Harness';
  if (item.tldr || item.advisor) return WRITERS[item.provider || 'codex'] || 'Codex CLI';
  if (item.routeLabel === 'Jev · quick answer') return 'Jev';
  const route = item.turnId ? (routeIndex ? routeIndex.routeByTurnId.get(item.turnId) : (session.routes || []).find(r => r.turnId === item.turnId)) : null;
  return WRITERS[route?.provider || 'codex'] || 'Codex CLI';
}

function elapsedMessageTime(timestamp, now = Date.now()) {
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (seconds < 60) return 'Just now';
  const [unit, size] = [['year', 31536000], ['month', 2592000], ['day', 86400], ['hour', 3600], ['minute', 60]]
    .find(([, size]) => seconds >= size);
  const count = Math.floor(seconds / size);
  return `${count} ${unit}${count === 1 ? '' : 's'} ago`;
}
function refreshMessageTimes() {
  if (document.hidden) return;
  const now = Date.now();
  for (const time of document.querySelectorAll('#messages .message-actions time')) {
    time.textContent = elapsedMessageTime(new Date(time.dateTime).getTime(), now);
  }
}
setInterval(refreshMessageTimes, 30000);
document.addEventListener('visibilitychange', refreshMessageTimes);

// What a chat shows with tool and helper steps off: the conversation itself.
const CHAT_ITEM_TYPES = new Set(['userMessage', 'agentMessage', 'plan', 'agentResult', 'agentArtifact', 'imageGeneration', 'info']);

// A queue action: Send now, Edit or Remove on a queued message, Remove on a step the Secondary model split off, or Send
// again and Edit on one that ended without running. Edit moves the message into the composer.
async function queueAction(sessionId, messageId, action) {
  try {
    if (action === 'edit' && ($('#prompt').value.trim() || attachedImages().length || attachedFiles().length || readingImages || submitting)) throw new Error('Send or clear your current draft before editing a queued message.');
    const edited = await api.queuedMessage(sessionId, messageId, action);
    if (action !== 'edit') return;
    const attachment = HarnessFiles.unpack(edited.text, edited.fileMessage);
    drafts.set(sessionId, attachment?.displayText || edited.text); imageDrafts.set(sessionId, edited.images);
    fileDrafts.set(sessionId, attachment?.files || []);
    if (selectedId === sessionId) {
      $('#prompt').value = attachment?.displayText || edited.text; showMode(edited.mode);
      renderImages(); updatePreview(); $('#prompt').focus();
    }
  } catch (error) { notify(error); }
}

// The Secondary model's own queue, shown in the chat after the conversation with their status: the steps it split a request
// into (controller/direct-answer.cjs queueSteps). The user's own messages stay in the worker's queue, with Send now, Edit
// and Remove, whatever it decided for them (2026-11-06, the user: "i said the message was mine!!! not the secondary queued").
function secondaryQueued(chat) {
  return (chat.queue || []).filter(message => message.step && !message.sending && !message.waiting && !message.agentReply).map(message => ({
    id: `queued-${message.id}`, type: 'userMessage', createdAt: message.createdAt, ...(message.fileMessage ? { fileMessage: message.fileMessage } : {}),
    content: [{ type: 'text', text: message.text }, ...(message.images || []).map(url => ({ type: 'image', url }))],
    queued: { id: message.id, reply: message.ack?.text || null,
      status: message.triage ? 'Reading…' : message.error ? `Not sent: ${message.error}` : message.waitingAnswer ? 'Waits for your answer' : message.note && message.hold && (message.effort || message.hubEffort) ? message.note : 'Queued · runs after this turn' },
  }));
}

function renderImageGeneration(item, node, session, who) {
  const detailsOpened = node.querySelector('details')?.open || false;
  node.className = 'message assistant';
  node.tabIndex = 0;
  const label = element('div', 'message-label', who);
  if (item.routeLabel) label.append(element('span', 'model-label', item.routeLabel));
  const body = element('div', 'message-body');
  const failed = ALERT_FAILED.test(item.status || '') || !!item.failure;
  const inProgress = !failed && IMAGE_GEN_RUNNING.has(item.status);
  const hasInline = !!(item.hasImage || /^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(item.result || ''));
  if (failed) {
    body.append(element('p', 'routing-status', imageGenerationFailureText(item.failure)));
  } else if (inProgress && !hasInline && !item.savedPath) {
    body.append(element('p', 'muted', 'Generating image…'));
  } else if (hasInline || item.savedPath) {
    const image = element('img');
    image.alt = item.revisedPrompt || 'Generated image';
    if (item.savedPath) {
      const link = element('a', 'linked-image');
      link.href = '#'; link.dataset.path = encodeURIComponent(item.savedPath); link.title = item.savedPath;
      link.append(image); body.append(link);
    } else {
      body.append(imageThumb(image, 'image-thumb generated-image', 'View generated image'));
    }
    if (hasInline) {
      showImage(image, item.result, session.id, item.id, 0);
    } else {
      const images = (node.linkedImages ??= new Map());
      if (!images.has(item.savedPath)) images.set(item.savedPath, api.linkImage(item.savedPath));
      images.get(item.savedPath).then(url => { image.src = url; }, () => { image.alt = 'Image unavailable'; });
    }
  } else {
    body.append(element('p', 'muted', 'Generated image unavailable.'));
  }
  if (item.revisedPrompt || item.savedPath) {
    const details = element('details', 'activity');
    details.open = detailsOpened;
    details.append(element('summary', '', item.revisedPrompt ? 'Prompt' : 'Image file'));
    if (item.revisedPrompt) details.append(element('pre', '', item.revisedPrompt));
    if (item.savedPath) {
      const p = element('p', 'muted');
      const fileLink = element('a', '', item.savedPath);
      fileLink.href = '#'; fileLink.dataset.path = encodeURIComponent(item.savedPath); fileLink.title = item.savedPath;
      p.append(fileLink); details.append(p);
    }
    body.append(details);
  }
  const actions = element('div', 'message-actions');
  if (item.createdAt) {
    const time = element('time', '', elapsedMessageTime(item.createdAt));
    time.dateTime = new Date(item.createdAt).toISOString(); time.title = new Date(item.createdAt).toLocaleString();
    actions.append(time);
  }
  node.replaceChildren(label, body, ...(actions.childNodes.length ? [actions] : []));
}

function renderThinking(node, updates, active) {
  let details = node.firstElementChild;
  if (!details?.matches('details.chat-thinking')) {
    details = element('details', 'chat-thinking');
    details.append(element('summary'), element('ul'));
    node.className = 'message';
    node.replaceChildren(details);
  }
  // Treat provider text as text, not HTML. A streamed bold heading can still be missing its closing delimiter.
  const plain = text => text.trim().replace(/\*\*([^*\n]*?)(?:\*\*|\*?$)/gm, '$1').trim();
  const summaries = updates.map(update => plain(update.text || ''));
  const latest = summaries.findLast(Boolean);
  const count = updates.length + (updates.length === 1 ? ' update' : ' updates');
  details.firstElementChild.textContent = active ? (latest ? 'Thinking · ' + latest : 'Thinking') : 'Thinking · ' + count;
  const lines = updates.flatMap((update, index) => {
    const title = update.title?.trim();
    const text = summaries[index] || (title && !/^(?:thinking|reasoning(?: summary)?)$/i.test(title) ? plain(title) : '');
    return text ? [element('li', '', text)] : [];
  });
  details.lastElementChild.replaceChildren(...(lines.length ? lines : [element('li', '', 'No summary provided.')]));
}

function buildRouteIndex(routes) {
  const maintenanceMessageIds = new Set();
  const maintenanceTurnIds = new Set();
  const routeByMessageId = new Map();
  const routeByTurnId = new Map();
  for (const route of routes || []) {
    if (route.wikiMaintenanceTaskId) {
      if (route.messageId !== undefined) maintenanceMessageIds.add(route.messageId);
      if (route.turnId) maintenanceTurnIds.add(route.turnId);
    }
    if (route.messageId !== undefined && !routeByMessageId.has(route.messageId)) routeByMessageId.set(route.messageId, route);
    if (route.turnId && !routeByTurnId.has(route.turnId)) routeByTurnId.set(route.turnId, route);
  }
  return { maintenanceMessageIds, maintenanceTurnIds, routeByMessageId, routeByTurnId };
}

function sliceMessageWindow(visible, windowSize = INITIAL_MESSAGE_WINDOW, anchorId = null) {
  if (!Number.isFinite(windowSize) || windowSize >= visible.length) {
    return { shown: visible, hiddenCount: 0 };
  }
  const size = Math.max(0, windowSize);
  let start = visible.length - size;
  if (anchorId) {
    const anchorIdx = visible.findIndex(entry => entry.item?.id === anchorId);
    if (anchorIdx >= 0 && anchorIdx < start) start = anchorIdx;
  }
  return {
    shown: size === 0 && !anchorId ? [] : visible.slice(start),
    hiddenCount: start,
  };
}

function expandMessageWindow(step = MESSAGE_WINDOW_STEP) {
  const container = $('#conversation');
  const session = current();
  if (!session || hiddenMessageCount <= 0) return;
  expandingMessageWindow = true;
  try {
    const oldScrollHeight = container.scrollHeight;
    const oldScrollTop = container.scrollTop;
    const currentShown = messageNodes.size;
    messageWindow = step === Infinity ? Infinity : Math.max(messageWindow, currentShown) + step;
    windowAnchorId = null;
    chatFollowing = false;
    renderMessages(session, { scroll: false });
    if (step !== Infinity) {
      const delta = container.scrollHeight - oldScrollHeight;
      if (delta > 0) container.scrollTo({ top: oldScrollTop + delta, behavior: 'instant' });
    }
  } finally {
    expandingMessageWindow = false;
  }
}

function ensureAllMessagesRendered() {
  if (hiddenMessageCount > 0 && current()) {
    messageWindow = Infinity;
    windowAnchorId = null;
    renderMessages(current(), { scroll: false });
  }
}

function renderMessages(session, { scroll = true } = {}) {
  const container = $('#conversation');
  // A different bot's chat opens at its end, whatever the old chat's scroll position was.
  const switched = renderedSession !== selectedId;
  if (switched) {
    chatFollowing = true;
    messageWindow = INITIAL_MESSAGE_WINDOW;
    windowAnchorId = null;
    lastRenderedFirstId = null;
    hiddenMessageCount = 0;
    $('#messages').replaceChildren();
    messageNodes.clear();
    renderedSession = selectedId;
  }
  const ids = new Set();
  const chats = chatSessions(session);
  const routeIndices = new Map(chats.map(chat => [chat, buildRouteIndex(chat.routes)]));
  const entries = chats.flatMap(chat => {
    let at = chat.created || 0;
    return [...chat.items, ...(chat.pendingMessage ? [chat.pendingMessage] : []), ...(chat.pendingMessage && chat.pendingColdStep ? [chat.pendingColdStep] : []),
      ...secondaryQueued(chat)].map(item => {
      at = Math.max(at, item.createdAt || 0);
      return { item, session: chat, at };
    });
  });
  if (chats.length > 1) entries.sort((a, b) => a.at - b.at);
  // Settings > General > Tool and helper steps in chat off: only the conversation shows; the rest stays in the activity log.
  const hideSteps = state.settings.hideSteps !== false; // steps are hidden by default
  const visible = [];
  let thinking = null;
  for (const entry of entries) {
    const { item, session } = entry;
    if (thinking && (thinking.session !== session || (item.turnId && item.turnId !== thinking.item.turnId) ||
        item.type === 'userMessage' || item.type === 'agentMessage')) thinking = null;
    const routeIndex = routeIndices.get(session);
    const messageKey = item.clientId || item.id;
    const isMaintenance = (messageKey !== undefined && routeIndex.maintenanceMessageIds.has(messageKey)) ||
      (item.turnId && routeIndex.maintenanceTurnIds.has(item.turnId));
    // bellOnly: a notification (e.g. the test pool's passed and skipped tests) listed in the bot's bell, not the chat.
    if (item.internal || item.agentReply || item.bellOnly || isMaintenance) continue;
    if (item.type === 'info' && state.settings.showInfo === false) continue;
    // A /tldr summary, command output and an advisor's advice show even with steps hidden.
    if (hideSteps && !CHAT_ITEM_TYPES.has(item.type) && !item.tldr && !item.advisor && !item.commandFailure && !item.commandOutput) continue;
    if (item.type === 'info' && item.kind === 'reasoning') {
      if (thinking && item.turnId) { thinking.updates.push(item); continue; }
      thinking = entry;
      entry.updates = [item];
    } else thinking = null;
    visible.push(entry);
  }
  if (chatFollowing) windowAnchorId = null;
  const { shown, hiddenCount } = sliceMessageWindow(visible, messageWindow, chatFollowing ? null : windowAnchorId);
  hiddenMessageCount = hiddenCount;
  lastRenderedFirstId = shown[0]?.item?.id || null;
  if (!chatFollowing && hiddenCount > 0 && !windowAnchorId && lastRenderedFirstId) {
    windowAnchorId = lastRenderedFirstId;
  }
  let streamingItemId = null;
  for (let i = shown.length - 1; i >= 0; i--) {
    const candidate = shown[i];
    if (!candidate.updates && (candidate.item.type === 'agentMessage' || candidate.item.type === 'plan') &&
        state.busy === candidate.session.id && candidate.item.turnId && candidate.session.turnId === candidate.item.turnId) {
      streamingItemId = candidate.item.id;
      break;
    }
  }
  for (const { item, session, updates } of shown) {
    ids.add(item.id);
    let entry = messageNodes.get(item.id);
    const routeIndex = routeIndices.get(session);
    const messageKey = item.clientId || item.id;
    const selected = item.type === 'userMessage' && messageKey !== undefined ? routeIndex.routeByMessageId.get(messageKey) || null : null;
    const routine = ['test-pool', 'setup'].includes(item.routineRun?.id) ? item.routineRun.name : 'Routine · ' + item.routineRun?.name;
    const who = item.type === 'userMessage' ? item.routineRun ? routine : 'You' : writer(item, session, routeIndex);
    // A comparison's batch report is replaced by its comparison card.
    const batch = item.hubBatch && !item.comparisonId && fleetState?.batchReports?.[item.hubBatch.id];
    // Updates carry only the messages and routes that changed (chatDelta), so an unchanged one is the object drawn last
    // time: encoding every message took 3.4-4.9 ms per render on a 5,500-message chat (2026-11-12).
    const activeThinking = updates && !!item.turnId && session.turnId === item.turnId;
    const isStreaming = !updates && item.id === streamingItemId;
    const parts = updates ? [activeThinking, ...updates] : [item, selected, who, batch, hideSteps, isStreaming];
    if (entry?.parts?.length === parts.length && entry.parts.every((part, index) => part === parts[index])) continue;
    const signature = JSON.stringify(parts);
    if (entry?.signature === signature) { entry.parts = parts; continue; }
    if (!entry) {
      const node = document.createElement('div');
      entry = { node }; messageNodes.set(item.id, entry); $('#messages').append(node);
    }
    entry.signature = signature; entry.parts = parts;
    const node = entry.node;
    const batchOpened = node.querySelector('.batch-report:not(.comparison-card)')?.open || false;
    const comparisonOpened = node.querySelector('.comparison-card')?.open ?? true;
    if (updates) {
      entry.streamBody = null; entry.streamChromeKey = '';
      renderThinking(node, updates, activeThinking);
    } else if (item.type === 'info') {
      entry.streamBody = null; entry.streamChromeKey = '';
      node.className = 'message chat-info';
      const infoTitle = { agent: 'Agent', reasoning: 'Reasoning', progress: 'Progress' }[item.kind];
      const heading = element('h3', 'chat-info-heading', item.title || infoTitle || 'Update');
      if (item.status) heading.append(element('span', 'muted', item.status));
      node.replaceChildren(heading);
      if (item.text) node.append(element('div', 'chat-info-text', item.text));
    } else if (item.type === 'agentMail') {
      entry.streamBody = null; entry.streamChromeKey = '';
      node.className = 'message';
      const details = element('details', 'activity'); details.open = node.querySelector('details')?.open || false;
      details.append(element('summary', '', item.amendment ? `Assignment update from ${item.fromName} · ${item.amendment.state === 'applied' ? 'Applied' : 'Received'} · revision ${item.amendment.revision}`
        : item.handoff ? `Result ownership handoff · ${item.handoff.state === 'committed' ? 'Recorded' : 'Offer saved'}`
        : `${item.kind === 'answer' ? 'Answer' : item.kind === 'question' ? 'Question' : 'Message'} from ${item.fromName} · Received`),
        element('pre', '', item.text), element('p', 'muted', `Message: ${item.id}${item.replyTo ? ' · Reply to: ' + item.replyTo : ''}`));
      if (item.handoff?.ownerId && item.handoff.ownerId !== selectedAgent) {
        const open = element('button', 'compact-action', 'Open receiving chat');
        open.type = 'button';
        open.onclick = () => selectAgent(item.handoff.ownerId).catch(notify);
        details.append(open);
      }
      node.replaceChildren(details);
    } else if (item.type === 'agentResult') { entry.streamBody = null; entry.streamChromeKey = ''; renderAgentResult(item, node, session); }
    // A /tldr summary or command output reads like a normal answer: bubble, Copy, time and model label.
    else if (item.type === 'notice' && !item.tldr && !item.advisor && !item.commandFailure && !item.commandOutput) { entry.streamBody = null; entry.streamChromeKey = ''; renderNotice(item, node, session); }
    else if (item.type === 'agentArtifact' && item.localOnly) {
      entry.streamBody = null; entry.streamChromeKey = '';
      node.className = 'message';
      node.replaceChildren(element('div', 'message-label', 'Artifact available'), renderArtifacts([item.artifact], session.id, item.id));
    }
    else if (item.type === 'imageGeneration') { entry.streamBody = null; entry.streamChromeKey = ''; renderImageGeneration(item, node, session, who); }
    else if (item.type === 'userMessage' || item.type === 'agentMessage' || item.type === 'plan' || item.tldr || item.advisor || item.commandFailure || item.commandOutput) {
      const user = item.type === 'userMessage';
      const className = `message ${user ? 'user' : item.phase === 'commentary' ? 'commentary' : 'assistant'}`;
      const routeLabel = selected?.label || item.routeLabel;
      const reply = user ? null : taskLine(item.text || '');
      const sourceText = user ? item.content.filter(c => c.type === 'text').map(c => c.text).join('\n') : reply.text;
      const attachment = user ? HarnessFiles.unpack(sourceText, item.fileMessage) : null;
      const text = attachment?.displayText ?? sourceText;
      const timestamp = item.createdAt || selected?.at;
      const chromeKey = isStreaming && !user && !item.hubComparison
        ? JSON.stringify([className, who, routeLabel || '', !!item.groupSpeaker, timestamp || 0, !!text, reply?.status || null, item.groupStance || null])
        : '';
      if (isStreaming && entry.streamBody && entry.streamChromeKey === chromeKey) {
        entry.copyText = sourceText;
        renderStreamingMarkdown(entry.streamBody, text, node.linkedImages ??= new Map());
        continue;
      }
      node.className = className;
      node.tabIndex = 0;
      const label = element('div', 'message-label', who);
      if (routeLabel && !user) label.append(element('span', 'model-label', routeLabel));
      const body = element('div', 'message-body');
      const taskStatus = TASK_STATUS_LABELS[reply?.status] && item.phase !== 'commentary'
        ? element('span', 'task-status', TASK_STATUS_LABELS[reply.status]) : null;
      const stance = GROUP_STANCE_LABELS[item.groupStance] ? element('span', 'task-status', GROUP_STANCE_LABELS[item.groupStance]) : null;
      const actions = element('div', 'message-actions');
      if (timestamp) {
        const time = element('time', '', elapsedMessageTime(timestamp));
        time.dateTime = new Date(timestamp).toISOString(); time.title = new Date(timestamp).toLocaleString();
        actions.append(time);
      }
      entry.copyText = sourceText;
      if (text) {
        const copy = element('button', 'message-copy');
        const icon = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="8" width="12" height="12" rx="3"/><path d="M9 8V6a2 2 0 0 1 2-2h7a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-2"/></svg>';
        copy.innerHTML = icon;
        copy.type = 'button'; copy.title = 'Copy message text'; copy.setAttribute('aria-label', user ? 'Copy sent message' : 'Copy reply');
        copy.onclick = async () => {
          try { await api.copyText(entry.copyText); copy.textContent = '✓'; copy.title = 'Copied'; setTimeout(() => { copy.innerHTML = icon; copy.title = 'Copy message text'; }, 1500); }
          catch (error) { notify(error); }
        };
        actions.append(copy);
      }
      if ((!user || item.routineRun) && !item.groupSpeaker) actions.append(label);
      if (isStreaming) {
        renderStreamingMarkdown(body, text, node.linkedImages ??= new Map());
        entry.streamBody = body;
        entry.streamChromeKey = chromeKey;
      } else {
        renderMarkdown(body, text, node.linkedImages ??= new Map());
        entry.streamBody = null;
        entry.streamChromeKey = '';
      }
      if (user) {
        for (const file of attachment?.files || []) {
          const details = element('details', 'sent-file');
          details.append(element('summary', '', file.name + (file.format ? ' · extracted text' : '')), element('pre', '', file.text));
          body.append(details);
        }
      }
      const bubble = element('div', 'message-bubble');
      bubble.append(body);
      if (taskStatus) bubble.append(taskStatus);
      if (stance) bubble.append(stance);
      bubble.onclick = event => {
        if (!event.target.closest('a, button, summary, input, select, textarea')) node.focus({ preventScroll: true });
      };
      node.replaceChildren(bubble, actions);
      if (item.groupSpeaker) { label.classList.add('group-speaker'); node.prepend(label); }
      // A step in the Secondary model's queue: its status and Remove. Ended without running (Stop, dropped, a restart): Send
      // again and Edit, until it is sent again.
      if (user && (item.queued || item.queueState)) {
        node.classList.add(item.queued ? 'queued' : 'ended');
        actions.prepend(element('span', 'queue-state', item.queued ? item.queued.status : item.queueLabel));
        const buttons = item.queued ? [['remove', 'Remove', item.queued.id]] : item.resent ? [] : [['again', 'Send again', item.id], ['edit', 'Edit', item.id]];
        for (const [action, text, id] of buttons) {
          const button = element('button', 'compact-action', text);
          button.type = 'button';
          button.classList.add(`queue-${action}`);
          button.setAttribute('aria-label', `${text} this message`);
          button.onclick = () => queueAction(session.id, id, action);
          actions.append(button);
        }
      }
      if (user && batch) node.append(renderBatchReport(batch, batchOpened));
      if (item.hubComparison) node.append(renderComparison(item.hubComparison, session.id, comparisonOpened));
      if (user) {
        const images = item.content.filter(part => part.type === 'image');
        images.forEach((part, index) => {
          const image = element('img');
          image.alt = 'Attached image';
          body.append(imageThumb(image, 'image-thumb message-image', `View attached image ${index + 1}`));
          showImage(image, part.url, session.id, item.id, index);
        });
      }
      entry.routeNode?.remove(); entry.routeNode = null;
      if (item.pending || (selected && !['manual', 'hub-auto'].includes(selected.source) && !hideSteps)) {
        const row = element('div', 'routing-row');
        entry.routeNode = row; node.after(row);
        if (item.pending && !item.error && session.pendingAck) row.append(element('div', 'message-bubble quick-reply', session.pendingAck.text));
        // No stock phrase while it routes (removed 2026-11-04 at the user's request): the quick reply is the first word.
        else if (item.pending && (item.error || state.planRouting)) row.append(element('p', 'routing-status', item.error ? `Not sent: ${item.error}` : state.planRouting.reason));
      }
      // The Secondary model's reply to a message it holds, shown under it until the message runs.
      if (item.queued?.reply) {
        const row = element('div', 'routing-row');
        entry.routeNode = row; node.after(row);
        row.append(element('div', 'message-bubble quick-reply', item.queued.reply));
      }
      if (selected && selected.source !== 'manual' && selected.source !== 'hub-auto' && !hideSteps) {
        const details = element('details', 'activity');
        const meter = selected.router;
        const cost = meter ? ` · ${meter.skipped ? 'local preflight · no model call' : routerName(meter.model, meter.effort)} · ${(meter.durationMs / 1000).toFixed(1)}s${Number.isFinite(meter.usage?.totalTokens) ? ` · ${meter.usage.totalTokens.toLocaleString()} router tokens` : ''}` : ' · no model call';
        const chooser = selected.source === 'jev' ? routerName(meter?.model)
          : selected.source === 'model' ? routerName(meter?.model, meter?.effort)
          : selected.source === 'fallback' ? 'Fallback routing'
          : 'Local routing';
        details.append(element('summary', '', selected.directAnswer ? 'Secondary model answered directly' : `${chooser} selected ${selected.label}`), element('p', '', selected.directAnswer ? `${selected.reason} No worker call.` : `${selected.reason}${cost}`));
        if (meter?.provider === 'typesafe' && meter.estimatedCostUsd !== undefined) {
          details.append(element('p', '', `TypeSafe estimate: $${meter.estimatedCostUsd.toFixed(6)} · ${meter.usage.inputTokens.toLocaleString()} input tokens`));
          details.append(element('p', '', `Jev distribution confidence: ${(meter.confidence * 100).toFixed(0)}%. This is not a measured probability of choosing the right worker.`));
        }
        if (selected.assessment) details.append(element('p', '', `Task: ${selected.assessment.taskKind}${typeof selected.assessment.needsChecks === 'boolean' ? ' · Checks: ' + (selected.assessment.needsChecks ? 'run if configured' : 'not needed') : ''} · Risk: ${selected.assessment.risk} · Uncertainty: ${selected.assessment.uncertainty}`));
        if (meter?.evidence) {
          details.append(element('p', '', `Workspace: ${meter.evidence.changedFiles} changed files; ${meter.evidence.sampledFiles.length} sampled. ${meter.evidence.coverage} evidence.`));
          details.append(element('p', '', [...meter.evidence.signals, ...meter.evidence.limitations].join(' · ')));
        }
        entry.routeNode.append(details);
      }
    } else {
      entry.streamBody = null; entry.streamChromeKey = '';
      const opened = node.querySelector('details')?.open || false;
      const details = element('details', 'activity'); details.open = opened;
      let title = item.type, detail = '', readDetail = null;
      if (item.type === 'commandExecution') {
        title = `${item.status === 'inProgress' ? 'Running' : item.exitCode ? 'Failed' : 'Ran'} · ${item.command}`;
        if (item.status === 'inProgress' || item.aggregatedOutput !== undefined) {
          detail = item.aggregatedOutput || (item.status === 'inProgress' ? 'Waiting for output…' : 'No output.');
        } else {
          readDetail = () => api.stepDetail(session.id, item.id).then(step => step?.aggregatedOutput || 'No output.');
        }
      }
      if (item.type === 'fileChange') { title = `${item.status === 'inProgress' ? 'Editing' : 'Changed'} ${item.changes.length} file${item.changes.length === 1 ? '' : 's'}`; detail = item.changes.map(c => c.path + '\n' + (c.diff || '')).join('\n\n'); }
      if (item.type === 'mcpToolCall') {
        title = `${item.server} · ${item.tool} · ${item.status}`;
        // Cursor sends no output for some steps (a read of a larger file): show what the step worked on instead of [].
        const text = step => {
          const noOutput = !item.error && (step.result == null || (Array.isArray(step.result) && !step.result.length));
          return noOutput ? JSON.stringify(step.arguments || {}, null, 2) + (item.status === 'completed' ? `\n\n${item.server} reported no output for this step.` : '')
            : JSON.stringify(item.error || step.result, null, 2);
        };
        // The state leaves a step's input and output out (most of a long chat's bytes); they are read when it is opened.
        if (item.error || item.arguments !== undefined || item.result !== undefined) detail = text(item);
        else readDetail = () => api.stepDetail(session.id, item.id).then(text);
      }
      if (item.type === 'dynamicToolCall') { title = `${item.tool} · ${item.status}`; detail = JSON.stringify(item.contentItems || item.arguments, null, 2); }
      if (item.type === 'webSearch') { title = `Web search · ${item.query || item.action?.query || ''}`; detail = JSON.stringify(item.action || {}, null, 2); }
      if (item.type === 'contextCompaction') title = 'Conversation context compacted';
      // A step of a turn (Controller.recordStep): "Jev reads image 1", opening to its question and Jev's answer.
      if (item.type === 'toolStep') { title = item.title; detail = (item.lines || []).join('\n'); }
      const output = element('pre', '', detail);
      details.append(element('summary', '', title), output); node.replaceChildren(details);
      if (readDetail) {
        const read = () => {
          if (!details.open || !readDetail) return;
          const reading = readDetail; readDetail = null;
          reading().then(text => { output.textContent = text; }, error => { output.textContent = `Could not read this step: ${error.message}`; readDetail = reading; });
        };
        details.addEventListener('toggle', read); read();
      }
    }
  }
  const messagesEl = $('#messages');
  if (hiddenCount > 0) {
    if (!loadOlderButton) {
      loadOlderButton = element('button', 'load-older-messages compact-action');
      loadOlderButton.type = 'button';
      loadOlderButton.onclick = () => expandMessageWindow(MESSAGE_WINDOW_STEP);
    }
    const stepCount = Math.min(MESSAGE_WINDOW_STEP, hiddenCount);
    const label = `Show ${stepCount} earlier message${stepCount === 1 ? '' : 's'}`;
    if (loadOlderButton.textContent !== label) loadOlderButton.textContent = label;
    loadOlderButton.title = `${hiddenCount} earlier message${hiddenCount === 1 ? '' : 's'} hidden`;
    if (messagesEl.firstChild !== loadOlderButton) messagesEl.prepend(loadOlderButton);
  } else if (loadOlderButton?.parentNode) {
    loadOlderButton.remove();
  }
  let previousNode = hiddenCount > 0 ? loadOlderButton : null;
  for (const { item } of shown) {
    const entry = messageNodes.get(item.id);
    if (entry && ids.has(item.id)) for (const node of [entry.node, entry.routeNode].filter(Boolean)) {
      const next = previousNode ? previousNode.nextSibling : messagesEl.firstChild;
      if (next !== node) messagesEl.insertBefore(node, next);
      previousNode = node;
    }
  }
  for (const [id, entry] of messageNodes) if (!ids.has(id)) { entry.node.remove(); entry.routeNode?.remove(); messageNodes.delete(id); }
  // During a send roll the roll follows the end itself; a smooth scroll started here would take over its frames.
  // Instant: the chat's CSS smooth scrolling would animate a scrollTop assignment.
  if (scroll && chatFollowing && !rollingToEnd) requestAnimationFrame(() => container.scrollTo({ top: container.scrollHeight, behavior: 'instant' }));
}

async function selectSession(id) {
  if (submitting || readingImages || changingPermissions) return;
  closeBrowser();
  window.HarnessDictation?.stopForNavigation();
  if (id !== selectedId) window.HarnessVoice?.end();
  sentHistory = null; sentHistoryIndex = -1;
  drafts.set(draftKey(), $('#prompt').value);
  selectedId = id; $('#prompt').value = drafts.get(draftKey()) || '';
  render(); updatePreview();
  requestAnimationFrame(() => { $('#conversation').scrollTop = $('#conversation').scrollHeight; });
  if (id) try { applyState(await api.load(id)); } catch (error) { notify(error); }
}

const ATTACH_ICON_SVG = '<svg width="1em" height="1em" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
const SEND_ICON_SVG = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5m-6 6 6-6 6 6"/></svg>';
let attachButtonState = null;
let sendButtonIconReady = false;
function renderSendButton() {
  window.HarnessDictation?.render();
  window.HarnessVoice?.render();
  const hasDraft = !!$('#prompt').value.trim() || attachedImages().length > 0 || attachedFiles().length > 0;
  const busyHere = !!selectedId && (state?.busy === selectedId || !!current()?.groupTurn);
  const attach = $('#attach-files');
  attach.disabled = readingImages || submitting || changingPermissions || !!readOnlyNote();
  if (readOnlyNote())
    $('#dictate').disabled = true;
  const nextAttachState = readingImages ? 'reading' : 'idle';
  if (attachButtonState !== nextAttachState) {
    attachButtonState = nextAttachState;
    attach.innerHTML = readingImages ? '…' : ATTACH_ICON_SVG;
  }
  attach.title = readingImages ? 'Reading attachments…' : 'Attach text/code files, PDF, DOCX or images';
  attach.setAttribute('aria-busy', String(readingImages));
  const watchingWork = state?.watching && current()?.delegation && !current().delegation.delivered;
  const send = $('#send');
  const stop = $('#stop');
  const sendHidden = watchingWork || (busyHere && !hasDraft);
  const stopHidden = watchingWork || current()?.delegation?.state === 'queued' || (current()?.tasks || []).some(task => task.state === 'checking' || task.state === 'correcting') ? false : !busyHere || hasDraft;
  const layoutButtonsChanged = send.hidden !== sendHidden || stop.hidden !== stopHidden;
  send.hidden = sendHidden;
  if (!sendButtonIconReady) {
    sendButtonIconReady = true;
    send.innerHTML = SEND_ICON_SVG;
  }
  const sendTitle = state?.busy ? 'Queue message' : 'Send message';
  if (send.title !== sendTitle) {
    send.title = sendTitle;
    send.setAttribute('aria-label', sendTitle);
  }
  stop.hidden = stopHidden;
  if (layoutButtonsChanged) composerLayoutDirty = true;
  resizeComposer();
}

function updatePreview(typing = false) {
  clearTimeout(routePreviewTimer);
  renderSendButton();
  renderSlashMenu();
  const version = ++routeVersion;
  const prompt = $('#prompt').value;
  $('#send').disabled = (state?.connection !== 'ready' && !knownCommand(prompt)) || missingMessage(prompt) || changingPermissions || submitting || readingImages || (!prompt.trim() && !attachedImages().length && !attachedFiles().length) || !!readOnlyNote();
  if (state?.coordinator) return;
  // An unknown name that no command starts with goes out as a message, so it gets the message preview.
  const command = slashCommand(prompt);
  if (command && (COMMANDS[command] || Object.keys(COMMANDS).some(name => name.startsWith(command)))) {
    $('#route-preview').replaceChildren(element('strong', '', '/' + command), element('span', '', missingMessage(prompt) ? `Type your message after /${command}.`
      : COMMANDS[command]?.description || 'Choose a command from the menu, or send it as a message.'));
    return;
  }
  if (!prompt.trim()) {
    const selected = state?.presets.find(p => p.id === currentMode()), auto = autoEffortLabel(currentMode());
    $('#route-preview').replaceChildren(element('span', 'route-dot'), element('strong', '', selected?.label || auto || 'Auto'),
      ...(auto ? [] : [element('span', '', selected ? 'Your manual selection.' : 'Task context is checked when you send.')]));
    return;
  }
  // Auto effort: the effort is picked when the message is sent, so typing shows the model on Auto effort, not a guess.
  const mode = currentMode();
  const auto = autoEffortLabel(mode);
  if (auto) {
    $('#route-preview').replaceChildren(element('span', 'route-dot'), element('strong', '', auto));
    return;
  }
  const id = selectedId, agent = selectedAgent;
  const stillCurrent = () => version === routeVersion && id === selectedId && agent === selectedAgent &&
    !state?.coordinator && prompt === $('#prompt').value && mode === currentMode();
  async function requestPreview() {
    if (!stillCurrent()) return;
    try {
      const selected = await api.preview(id, prompt, mode);
      if (stillCurrent()) $('#route-preview').replaceChildren(element('span', 'route-dot'), element('strong', '', selected.provisional ? 'Auto' : selected.label), element('span', '', selected.reason));
    } catch (error) { if (stillCurrent()) notify(error); }
  }
  // Keep Send and slash suggestions immediate; only the remote lookup waits for a pause in typing.
  if (typing) routePreviewTimer = setTimeout(requestPreview, 300);
  else return requestPreview();
}

let reviewingExecution = null;
function renderRequest() {
  const groupTurn = current()?.groupTurn;
  const groupExecution = groupTurn?.sessionId && fleetState?.executionStates?.[groupTurn.agentId];
  const activeGroup = groupExecution?.busy === groupTurn?.sessionId && groupExecution?.requests.length ? groupTurn : null;
  const executionId = activeGroup?.agentId || reviewingExecution;
  const execution = executionId && fleetState?.executionStates?.[executionId];
  if (reviewingExecution && !execution?.requests.length) reviewingExecution = null;
  const request = executionId ? execution?.requests[0] : state.requests[0];
  const dialog = $('#request-dialog');
  if (!request) { if (dialog.open) dialog.close(); shownRequest = null; return; }
  const requestKey = `${executionId || selectedAgent}:${activeGroup?.sessionId || (executionId ? execution.conversationId : selectedId)}:${request.id}`;
  if (shownRequest === requestKey) return;
  shownRequest = requestKey;
  const content = $('#request-content'); content.replaceChildren();
  const session = activeGroup ? execution.sessions.find(s => s.id === activeGroup.sessionId) : (executionId ? execution : state).sessions.find(s => s.threadId === request.params.threadId);
  content.append(element('div', 'request-context', session?.title || 'Current task'));
  const agentId = executionId || selectedAgent;
  // A watched background chat answers in that background context.
  const contextId = executionId ? session?.id || execution.conversationId : state.watching ? session?.id || state.conversationId : undefined;
  const finish = async answer => { try { await window.router.answer(request.id, answer, agentId, contextId); } catch (error) { notify(error); } };
  if (/requestUserInput/.test(request.method)) {
    content.append(element('h2', '', 'Codex has a question'));
    const fields = [];
    for (const question of request.params.questions) {
      const label = element('label', '', question.question);
      const input = document.createElement('input'); input.type = question.isSecret ? 'password' : 'text';
      label.append(input); fields.push({ id: question.id, input });
      const options = element('div', 'answer-options');
      for (const option of question.options || []) {
        const button = element('button', '', option.label); button.title = option.description;
        button.onclick = () => { input.value = option.label; }; options.append(button);
      }
      label.append(options); content.append(label);
    }
    const button = element('button', 'primary', 'Send answers');
    button.onclick = () => finish({ answers: Object.fromEntries(fields.map(f => [f.id, f.input.value])) }); content.append(button);
  } else {
    const mcp = request.method === 'mcpServer/elicitation/request';
    const unsupported = mcp && !request.canAccept;
    content.append(element('h2', '', unsupported ? 'A connected tool needs input' : 'Permission requested'));
    if (mcp) {
      content.append(element('p', 'muted', `Connected tool: ${request.params.serverName}`));
      content.append(element('p', '', request.params.message));
      if (unsupported) content.append(element('p', 'muted', 'This request needs a form or URL flow that this client cannot display yet. Decline to let Codex continue another way.'));
      const details = element('details', 'activity');
      details.append(element('summary', '', 'Request details'), element('pre', '', JSON.stringify(request.params, null, 2)));
      content.append(details);
    } else {
      content.append(element('p', 'muted', request.params.reason || 'Review this action before allowing it.'));
      content.append(element('pre', '', request.params.command || JSON.stringify(request.params.permissions || request.params, null, 2)));
    }
    const actions = element('div', 'dialog-footer');
    const decline = element('button', '', 'Decline'); decline.onclick = () => finish({ decision: 'decline' }); actions.append(decline);
    if (request.canAllowSession) {
      const session = element('button', '', 'Allow for this session');
      session.title = request.method === 'router/tool/requestApproval'
        ? 'Allow this exact action again without asking until the session ends or its access changes.'
        : 'Codex allows this action again without asking for the rest of this conversation.';
      session.onclick = () => finish({ decision: 'acceptForSession' }); actions.append(session);
    }
    if (!unsupported) {
      const allow = element('button', 'primary', 'Allow once');
      allow.onclick = () => finish({ decision: 'accept' });
      actions.append(allow);
    }
    content.append(actions);
  }
  if (!dialog.open) dialog.showModal();
  if (document.activeElement?.matches('button')) dialog.focus({ preventScroll: true });
}

// A finished turn's warning (Claude tool calls that were denied), shown only while that turn is the chat's latest.
function turnWarning(chat) {
  const warning = chat?.warning;
  return warning && !chat.error && chat.status === 'completed' && warning.messageId === chat.routes?.at(-1)?.messageId ? warning.text : '';
}

// A message starting with "/" is a command only when one has that name; anything else is sent as written (2026-11-13, the user).
function knownCommand(text) {
  const name = slashCommand(text);
  return name && Object.hasOwn(COMMANDS, name) ? name : null;
}
// A command that needs a message (/advisor) typed without one: it cannot be sent yet (2026-11-13, the user).
function missingMessage(text) {
  const name = knownCommand(text);
  return !!name && COMMANDS[name].args === 'required' && !text.trim().slice(name.length + 1).trim();
}
function slashCommand(text) {
  return text.trim() === '/' ? 'help' : text.trim().match(/^\/([a-z][\w-]*)(?:\s|$)/i)?.[1].toLowerCase();
}
async function clearConversation(targetAgentId = null) {
  const fromMenu = targetAgentId !== null;
  const agentId = fromMenu ? targetAgentId : selectedAgent;
  const groupId = !fromMenu && current()?.group ? selectedId : undefined;
  const worker = fleetState?.agentStates?.[agentId] || (agentId === selectedAgent ? state : null);
  const newKey = agentId === 'main' ? 'new' : `new:${agentId}`;
  const key = groupId || worker?.conversationId || (fromMenu ? newKey : draftKey());
  const result = await api.clearConversation(agentId, groupId);
  if (!result.cleared) return false;
  const keys = new Set([key, ...(groupId ? [] : [newKey]), ...(result.sessionId ? [result.sessionId] : [])]);
  const clearDrafts = () => {
    for (const draft of keys) { drafts.delete(draft); imageDrafts.delete(draft); fileDrafts.delete(draft); }
  };
  const viewingCleared = groupId ? (!fromMenu || selectedId === groupId) : (selectedAgent === agentId && !current()?.group);
  if (viewingCleared) {
    window.HarnessVoice?.end();
    // The fresh chat starts empty; a group keeps its draft key for the old chat, so runCommand would not empty the box.
    $('#prompt').value = '';
    sentHistory = null; sentHistoryIndex = -1; draftAccess = null;
    if (groupId) selectedId = result.sessionId;
  }
  clearDrafts();
  applyState(result.state);
  clearDrafts();
  if (viewingCleared) { renderImages(); updatePreview(); }
}
// Sent as an ordinary message; the runner adds the skill of that name (commandNote), so it queues and works with every provider.
async function sendSkillCommand(name, scope) {
  if (readOnlyNote()) throw new Error(readOnlyNote());
  if (state.coordinator && !currentMode()) throw new Error('Choose a model in the main Bot’s Edit options.');
  const text = scope ? `/${name} ${scope}` : `/${name}`;
  if (!selectedId) { await createDraftSession(); clearVisualizeDraft(text); }
  const id = selectedId;
  scrollChatToEnd();
  api.send({ id, text, mode: currentMode(), task: 'on' }).catch(error => restoreDraft(id, text, [], error));
}

const COMMANDS = {
  help: { description: 'Show available commands.', run: () => $('#commands-dialog').showModal() },
  compact: { description: 'Compact model context; keep the visible chat. Codex and Claude only.', run: () => {
    if (!selectedId) throw new Error('Start a conversation before compacting.');
    return api.compact(selectedId);
  } },
  clear: { description: 'Start fresh after confirmation; archive the current chat locally.', run: () => clearConversation() },
  stop: { description: 'Stop this agent and the sub-bots working for it.', run: async () => {
    const working = !$('#working').hidden;
    const result = await stopBot();
    if (!working && !result?.stoppedSubBots?.length) notify('Stop sent. Nothing in this chat showed as working.');
  } },
  restart: { description: 'Restart Harness; asks first when a bot is working. Chats and settings are kept.', run: async () => (await api.restartRunner()).restarted },
  agents: { description: 'Open the agent overview.', run: () => $('#agents-overview').click() },
  settings: { description: 'Open Harness settings.', run: () => $('#settings').onclick() },
  context: { description: 'Show context usage, remaining capacity and last compaction.', run: () => openCommandPanel('context') },
  usage: { args: 'optional', description: 'Show plan usage, rate limits and reset times across all connected providers: /usage [provider].', run: filter => openUsagePanel(filter) },
  model: { description: 'Choose a model for this agent.', run: () => openCommandPanel('model') },
  effort: { description: 'Choose this agent’s model and effort in its Edit dialog.', run: () => openCommandPanel('effort') },
  access: { description: 'Change access for this agent’s conversation.', run: () => openCommandPanel('access') },
  switch: { description: 'Find and switch to another agent.', run: () => openCommandPanel('switch') },
  export: { description: 'Save conversation messages and plans as Markdown; images are noted as attachments.', run: async () => {
    if (!selectedId) throw new Error('Start a conversation before exporting.');
    const file = await api.exportConversation(selectedId);
    if (!file) return false;
    notify(`Conversation saved to ${file}`);
  } },
  status: { description: 'Show the current task, queued work and child agents.', run: () => openCommandPanel('status') },
  undo: { description: 'Put back the files this chat’s latest turn changed, after you review the list.', run: async () => {
    if (!selectedId) throw new Error('Open a chat first.');
    openUndoPanel(await api.previewUndo(selectedId));
  } },
  suggestion: { description: 'Suggest your next message from the last answer, even when Reply suggestions is off.', run: async () => {
    if (!selectedId) throw new Error('Open a chat first.');
    const result = await duringCommand('Writing a suggestion…', api.suggestNext(selectedId));
    if (!result) { notify('No suggestion yet: wait for the bot to finish its answer, and check that its model is available.'); return false; }
    forcedSuggestionItem = result.itemId;
    suggestion = result;
    showSuggestion();
    $('#prompt').focus();
  } },
  // Not awaited: the suggestion call can take a while, and a waiting command keeps the composer locked.
  wiki: { description: 'Suggest wiki updates from this chat; nothing is written until you click Apply.', run: () => {
    if (!selectedId) throw new Error('Open a chat first.');
    backgroundCommand('wiki', '', 'Looking for wiki updates in this chat…', api.suggestWiki(selectedId));
  } },
  // Not awaited, like /wiki: the summary appears as a notice when the call returns.
  tldr: { description: 'Summarize the last answer in a few lines, shown only to you.', run: () => {
    if (!selectedId) throw new Error('Open a chat first.');
    backgroundCommand('tldr', '', 'Summarizing the last answer…', api.summarizeLast(selectedId));
  } },
  advisor: { args: 'required', description: 'Ask the advisor model about this chat: /advisor <message>. Shown only to you.', run: question => {
    if (!selectedId) throw new Error('Open a chat first.');
    if (!question) throw new Error('Type your message after /advisor, then press Enter.');
    backgroundCommand('advisor', question, 'Asking the advisor…', api.adviseChat(selectedId, question));
  } },
  goal: { args: 'optional', description: 'Pin a goal to this chat: /goal <text>; /goal shows it, /goal clear removes it.', run: async text => {
    if (!selectedId) throw new Error('Open a chat first.');
    if (!text) { notify(current()?.goal ? `Goal: ${current().goal}` : 'No goal set. Use /goal <text> to pin one.'); return; }
    if (text.toLowerCase() === 'clear') return clearGoal();
    await api.setGoal(selectedId, text);
    notify('Goal pinned; every message in this chat now includes it.');
  } },
  // Not awaited, like /wiki: the Reviewer's report appears in the chat later as a bot message (the runner posts it).
  review: { args: 'optional', description: 'Ask the Reviewer for an independent review of the uncommitted changes: /review [focus]. It sees only your request and the changes.', run: text => {
    if (!selectedId) throw new Error('Open a chat first.');
    backgroundCommand('review', text, 'Starting the review…',
      api.requestReview(selectedId, text || ''), result => notify(`${result.reviewer} is reviewing the changes; its report will appear in this chat.`));
  } },
  validate: { args: 'optional', description: 'Run this project’s own checks and report, without fixing anything: /validate [quick | full | what to check]. Bots also check their own changes.',
    run: scope => sendSkillCommand('validate', scope) },
  setup: { args: 'optional', description: 'Put this project’s quick checks in its automatic tests and list what its bots are missing: /setup [focus]. Harness runs it once per project by itself.',
    run: focus => sendSkillCommand('setup', focus) },
  visualize: {
    args: 'optional',
    description: 'Create visual explanation image(s): /visualize [what to explain]. Prompts to pick another model if this one cannot create images.',
    run: runVisualizeCommand,
  },
};

function clearVisualizeDraft(expectedText, expectedKey = null) {
  const key = draftKey();
  if (expectedKey !== null && key !== expectedKey) return;
  if (expectedText && $('#prompt').value.trim() === expectedText) {
    $('#prompt').value = '';
    drafts.delete(key);
    updatePreview();
  }
}

async function createDraftSession() {
  const key = draftKey();
  const session = await api.create(state.settings.workspace, draftAccess || state.settings.access);
  selectedId = session.id;
  draftAccess = null;
  drafts.delete(key);
  imageDrafts.delete(key);
  fileDrafts.delete(key);
  if (!state.sessions.some(s => s.id === session.id)) state.sessions.unshift(session);
  return session;
}

async function runVisualizeCommand(prompt) {
  prompt = String(prompt || '').trim();
  if (readOnlyNote()) throw new Error(readOnlyNote());
  const submittedText = $('#prompt').value.trim();
  const originKey = draftKey();
  let createdSession = false;
  if (!selectedId) {
    if (!prompt) throw new Error('Type what to visualize after /visualize, or open a chat with messages first.');
    const presets = state?.presets || [];
    const mode = currentMode() || (state?.coordinator && state?.settings?.mode === 'auto' ? state.hubMode : state?.settings?.mode) || null;
    const auto = HarnessAgentState.parseAutoEffort(mode);
    const currentPreset = presets.find(p => p.id === mode)
      || (auto && presets.find(p => p.available && (p.provider || 'codex') === auto.provider && p.model === auto.model))
      || (auto && presets.find(p => (p.provider || 'codex') === auto.provider && p.model === auto.model))
      || null;
    const currentLabel = presets.find(p => p.id === mode)?.label || autoEffortLabel(mode) || currentPreset?.label || (mode && mode !== 'auto' ? mode : null);
    const access = draftAccess || state.settings.access;
    const currentProvider = currentPreset?.provider || auto?.provider || 'codex';
    const currentAntigravityNeedsAccess = !!currentPreset?.imageGeneration && currentProvider === 'native:antigravity' && access !== 'danger-full-access';
    const currentCursorNeedsAccess = !!currentPreset?.imageGeneration && currentProvider === 'cursor-cli' && access === 'read-only';
    const currentSupported = !!currentPreset?.imageGeneration && !currentAntigravityNeedsAccess && !currentCursorNeedsAccess;
    if (!currentSupported) {
      const alternatives = presetGroups(presets.filter(p => p.available && p.imageGeneration)).map(group => {
        const v = group.variants.find(p => p.preferred)
          || group.variants.find(p => p.effort === 'medium')
          || group.variants.find(p => p.effort === 'low')
          || group.variants[0];
        const provider = v.provider || 'codex';
        return {
          id: v.id,
          provider,
          model: v.model,
          label: v.label,
          modelLabel: v.modelLabel || v.model,
          effort: v.effort || null,
          requiresFullAccess: provider === 'native:antigravity',
          requiresWorkspaceAccess: provider === 'cursor-cli',
        };
      });
      const usableHere = a => !(a.requiresFullAccess && access !== 'danger-full-access') && !(a.requiresWorkspaceAccess && access === 'read-only');
      if (currentAntigravityNeedsAccess || currentCursorNeedsAccess) {
        const note = currentAntigravityNeedsAccess ? 'requires Full access' : 'requires Workspace or Full access';
        const err = currentAntigravityNeedsAccess
          ? 'Antigravity requires Full access to generate images. Switch access with /access, or choose another image-capable model.'
          : 'Cursor requires Workspace or Full access to generate images. Switch access with /access, or choose another image-capable model.';
        if (alternatives.some(usableHere)) {
          openVisualizePanel(prompt, `${currentLabel || (currentAntigravityNeedsAccess ? 'Antigravity' : 'Cursor')} (${note})`, alternatives, submittedText);
          return false;
        }
        throw new Error(err);
      }
      if (alternatives.length) {
        openVisualizePanel(prompt, currentLabel, alternatives, submittedText);
        return false;
      }
      throw new Error(`${currentLabel || 'This model'} does not support image creation, and no connected provider currently supports image creation.`);
    }
    await createDraftSession();
    createdSession = true;
  }
  const result = await duringCommand('Starting visualization…', api.visualize(selectedId, prompt));
  if (result?.needsModel) {
    openVisualizePanel(prompt, result.currentModel, result.alternatives || [], submittedText);
    return false;
  }
  if (result?.failed) return false;
  clearVisualizeDraft(submittedText, createdSession ? draftKey() : originKey);
  scrollChatToEnd();
  if (result?.queued) notify('Visualization queued.');
  return true;
}
// The Tasks panel (2026-12-29, the user): the chat's task list, which the bot's Secondary model keeps, and the work running
// now. The list is rebuilt only when what it shows changes; the message, the list's scroll box and the input stay in place.
const taskDrafts = new Map(); // chat id -> text typed in "Add a task…"
const tasksSaving = new Map(); // entry id -> the state being saved (null while removing)
let tasksKey = '', tasksDoneOpen = true;
let tasksFocus = null; // the control a redraw or a save took the focus from
function showTasksPanel(open) {
  tasksPanel.hidden = !open;
  try { localStorage.setItem('tasksPanel', open ? 'open' : 'closed'); } catch { /* It still opens and closes. */ }
  renderSidebarWidth();
  if (open && !tasksBesideBrowser) closeBrowser(); // it would open behind the browser
  renderTasksPanel();
}
$('#browse-tasks').onclick = () => showTasksPanel(tasksPanel.hidden);
$('#tasks-close').onclick = () => { showTasksPanel(false); $('#browse-tasks').focus(); };
$('#tasks-secondary-open').onclick = () => {
  const hub = selectedAgent === 'main', profile = state.agents?.find(agent => agent.id === selectedAgent);
  if (!profile) return;
  (hub ? editHub : editAgent)(profile);
  const select = $(hub ? '#hub-secondary' : '#agent-secondary');
  select.scrollIntoView({ block: 'center' });
  select.focus();
};
$('#tasks-add').oninput = event => taskDrafts.set(selectedId, event.target.value);
$('#tasks-add').onkeydown = async event => {
  const input = event.target, title = input.value.trim(), id = selectedId;
  // preventDefault also keeps the window's Escape (stop the running turn) from firing.
  if (event.key === 'Escape') event.preventDefault();
  if (event.key !== 'Enter' || event.isComposing) return;
  event.preventDefault();
  if (!title || !id || input.readOnly) return;
  input.readOnly = true;
  try {
    await saveTasks(id, { tasks: [{ title, state: 'todo' }] });
    taskDrafts.delete(id);
    if (selectedId === id) input.value = '';
  } catch (error) { notify(error); }
  finally { input.readOnly = false; renderTasksPanel(); }
};
async function saveTasks(id, change) {
  const list = await api.editTasks(id, change);
  const chat = state?.sessions.find(session => session.id === id);
  if (chat && Array.isArray(list)) chat.taskList = list; // the state update that brings it can come later
}
async function changeTask(entry, change, saving) {
  tasksSaving.set(entry.id, saving);
  renderTasksPanel();
  try { await saveTasks(selectedId, change); }
  catch (error) { notify(error); }
  finally { tasksSaving.delete(entry.id); renderTasksPanel(); }
}
function renderTasksPanel() {
  if (tasksPanel.hidden || !state) return;
  const session = current(), editable = !!session && !readOnlyNote();
  const jobs = conversationJobs(session).filter(job => !job.directTask);
  const entries = (session?.taskList || []).map(entry => {
    // A bot's current job is listed before its queued ones.
    const job = entry.state === 'doing' && entry.agentId ? jobs.find(job => job.agentId === entry.agentId) : null;
    return { ...entry, bot: state.agents?.find(agent => agent.id === entry.agentId)?.name || entry.agentName || '',
      jobId: job?.jobId, status: job?.status };
  });
  const joined = new Set(entries.map(entry => entry.jobId));
  const live = [...jobs.filter(job => !joined.has(job.jobId)).map(({ jobId, agentId, name, status, title }) => ({ jobId, agentId, name, status, title })),
    ...runningTasks(session).map(({ id, description }) => ({ id, title: description }))];
  const secondaryOff = !readOnlyNote() && state.secondaryId === 'off'; // also before a bot's first chat
  const list = $('#tasks-list'), input = $('#tasks-add'), sameChat = list.dataset.chat === (session?.id || '');
  const key = JSON.stringify([session?.id, editable, secondaryOff, entries, live, [...tasksSaving]]);
  if (key === tasksKey) return;
  tasksKey = key;
  $('#tasks-secondary').hidden = !secondaryOff;
  input.hidden = !editable;
  if (!sameChat) { input.value = taskDrafts.get(session?.id) || ''; tasksFocus = null; }
  list.dataset.chat = session?.id || '';
  const scroll = sameChat ? list.scrollTop : 0;
  if (list.contains(document.activeElement)) tasksFocus = { ...document.activeElement.dataset };
  const having = value => entries.filter(entry => entry.state === value);
  const rows = items => items.map(entry => taskRow(entry, editable));
  const sections = [
    taskSection('Working on', [...rows(having('doing')), ...live.map(liveTaskRow)]),
    taskSection('Needs you', rows(having('needs-you'))),
    taskSection('To do', rows(having('todo'))),
    taskSection('Done', rows(having('done').sort((a, b) => b.updatedAt - a.updatedAt)), true),
  ].filter(Boolean);
  list.replaceChildren(...(sections.length ? sections : [element('p', 'tasks-empty', 'No tasks yet.')]));
  list.scrollTop = scroll;
  if (!tasksFocus) return;
  // A control that is still being saved gets the focus back with a later redraw, unless the user went elsewhere.
  const control = [...list.querySelectorAll('[data-control]')].find(node => node.dataset.control === tasksFocus.control && node.dataset.id === tasksFocus.id);
  if (control?.disabled && [null, document.body].includes(document.activeElement)) return;
  if ([null, document.body].includes(document.activeElement)) control?.focus({ preventScroll: true });
  tasksFocus = null;
}
function taskSection(title, rows, collapsible = false) {
  if (!rows.length) return null;
  const section = element(collapsible ? 'details' : 'section', 'task-section'), heading = element('h3', '', `${title} `);
  heading.append(element('span', '', String(rows.length)));
  if (!collapsible) { section.append(heading, ...rows); return section; }
  const summary = element('summary');
  taskControl(summary, 'done', '');
  summary.append(heading);
  section.open = tasksDoneOpen;
  summary.onclick = () => { tasksDoneOpen = !section.open; }; // before the click toggles it
  section.append(summary, ...rows);
  return section;
}
function taskControl(node, control, id) { node.dataset.control = control; node.dataset.id = id; return node; }
function taskTitle(title) {
  const node = element('span', 'task-title', title);
  node.title = title;
  return node;
}
function taskRow(entry, editable) {
  const saving = tasksSaving.has(entry.id);
  const row = element('div', `task-row${entry.state === 'done' ? ' done' : ''}`), body = element('div', 'task-body');
  const check = taskControl(element('input'), 'check', entry.id);
  check.type = 'checkbox';
  check.checked = (tasksSaving.get(entry.id) || entry.state) === 'done';
  check.disabled = !editable || saving;
  check.setAttribute('aria-label', entry.title);
  check.onchange = () => {
    const next = check.checked ? 'done' : 'todo';
    changeTask(entry, { tasks: [{ id: entry.id, state: next }] }, next);
  };
  body.append(taskTitle(entry.title));
  if (entry.source === 'user' || entry.bot) {
    const by = element('small', 'task-by');
    if (entry.source === 'user') by.append(element('span', '', entry.bot ? 'You ·' : 'You'));
    if (entry.bot) {
      const name = entry.jobId ? taskControl(goalButton('task-bot', '', 'Show the task’s details', () => openJobDetails(entry.jobId)), 'job', entry.jobId)
        : element('span', 'task-bot');
      if (entry.jobId) name.setAttribute('aria-label', `${entry.bot}: show the task’s details`);
      name.append(HarnessMosaic.icon(entry.agentId, entry.agentId === 'main'), element('span', '', entry.bot));
      by.append(name);
    }
    if (entry.status) by.append(element('span', '', `· ${entry.status}`));
    body.append(by);
  }
  row.append(check, body);
  if (editable) {
    const remove = taskControl(goalButton('task-remove', '×', 'Remove task', () => changeTask(entry, { remove: [entry.id] }, null)), 'remove', entry.id);
    remove.setAttribute('aria-label', `Remove task: ${entry.title}`);
    remove.disabled = saving;
    row.append(remove);
  }
  return row;
}
function liveTaskRow(item) {
  const row = element(item.jobId ? 'button' : 'div', 'task-row live'), body = element('span', 'task-body');
  body.append(taskTitle(item.title));
  if (item.jobId) {
    row.type = 'button';
    taskControl(row, 'job', item.jobId);
    row.onclick = () => openJobDetails(item.jobId);
    const by = element('small', 'task-by'), name = element('span', 'task-bot');
    name.append(HarnessMosaic.icon(item.agentId, item.agentId === 'main'), element('span', '', item.name));
    by.append(name, element('span', '', `· ${item.status}`));
    body.append(by);
  }
  row.append(element('span', 'task-running'), body);
  return row;
}

// /goal clear and the Goal bar's ×.
async function clearGoal() {
  if (!selectedId) throw new Error('Open a chat first.');
  await api.setGoal(selectedId, '');
  notify('Goal cleared.');
}
// The Goal bar above the composer (2026-11-22, the user: its text was cut off and × was its only action). A click on the
// text shows all of it; Edit opens it in a box where Enter saves (empty clears), Shift+Enter adds a line and Esc cancels.
// The bar is rebuilt only when its chat, goal or mode changes, so renders keep focus and an open box keeps its typing.
let goalView = { chatId: null, expanded: false, editing: false };
function goalButton(className, text, label, onclick) {
  const button = element('button', className, text);
  button.type = 'button'; button.title = label; button.setAttribute('aria-label', label); button.onclick = onclick;
  return button;
}
function renderGoalBar() {
  const bar = $('#chat-goal'), goal = current()?.goal || '';
  if (goalView.chatId !== selectedId) goalView = { chatId: selectedId, expanded: false, editing: false };
  const { expanded, editing } = goalView;
  bar.hidden = !goal && !editing;
  bar.classList.toggle('expanded', expanded && !editing);
  const key = JSON.stringify([selectedId, editing || goal]);
  if (bar.dataset.key !== key) {
    bar.dataset.key = key;
    bar.replaceChildren(...(editing ? goalEditor(goal) : goal ? goalDisplay(goal) : []));
    if (editing) { const box = bar.querySelector('textarea'); box.focus(); box.setSelectionRange(box.value.length, box.value.length); }
  }
  const text = bar.querySelector('.chat-goal-text');
  if (text) { text.setAttribute('aria-expanded', String(expanded)); text.title = expanded ? 'Show less' : 'Show the full goal'; }
}
function goalDisplay(goal) {
  const text = element('button', 'chat-goal-text', goal);
  text.type = 'button';
  text.onclick = () => { goalView.expanded = !goalView.expanded; renderGoalBar(); };
  return [element('strong', '', 'Goal'), text,
    goalButton('chat-goal-action', 'Edit', 'Edit goal', () => { goalView.editing = true; renderGoalBar(); }),
    goalButton('chat-goal-clear', '×', 'Clear goal', () => clearGoal().catch(notify))];
}
function goalEditor(goal) {
  const box = element('textarea', 'chat-goal-input');
  box.value = goal; box.rows = 1; box.maxLength = 1000; box.placeholder = 'Goal for this chat; empty clears it';
  box.setAttribute('aria-label', 'Goal');
  const close = () => { goalView.editing = false; renderGoalBar(); };
  const save = goalButton('chat-goal-action', 'Save', 'Save goal (Enter)', async () => {
    const text = box.value.trim();
    if (text === (current()?.goal || '')) return close();
    save.disabled = true;
    try { await api.setGoal(selectedId, text); close(); notify(text ? 'Goal updated.' : 'Goal cleared.'); }
    catch (error) { save.disabled = false; notify(error); }
  });
  // preventDefault also keeps the window's Escape (stop the running turn) from firing.
  box.onkeydown = event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); save.click(); }
    else if (event.key === 'Escape') { event.preventDefault(); close(); }
  };
  return [element('strong', '', 'Goal'), box, save, goalButton('chat-goal-action', 'Cancel', 'Cancel (Esc)', close)];
}
let commandPanel = null, commandPicking = false;
let usagePanelState = { requestId: 0, loading: false, filter: '', data: null, error: null };
let usageWidgetState = { open: false, requestId: 0, loading: false, data: null, error: null };
const dismissedSwapKeys = new Set();

function currentBotProviderInfo() {
  let mode = currentMode();
  if (mode === 'auto' && state?.coordinator) mode = state.hubMode;
  const auto = HarnessAgentState.parseAutoEffort(mode);
  const preset = state?.presets?.find(p => auto
    ? (p.provider || 'codex') === auto.provider && p.model === auto.model
    : p.id === mode);
  const choice = preset || auto || current()?.routes?.at(-1);
  if (!choice?.model && !choice?.provider) return null;
  const provider = choice.provider || 'codex';
  return { provider, model: choice.model || '', label: choice.label || choice.model || providerTitle(provider) };
}

function stateUsageProviders() {
  if (usageWidgetState.data?.providers?.length) return usageWidgetState.data.providers;
  const ids = new Set((state?.presets || []).filter(p => p.available !== false).map(p => p.provider || 'codex'));
  const labels = { primary: '5-hour', secondary: 'Weekly', five_hour: '5-hour', seven_day: 'Weekly' };
  return Array.from(ids, id => {
    const limits = Object.entries(state?.providerLimits || {})
      .filter(([key, limit]) => (key === id || key.startsWith(id + ':')) && limit?.until > Date.now())
      .map(([, limit]) => limit);
    const windows = Object.entries(state?.providerQuotas?.[id] || {})
      .filter(([, w]) => Number.isFinite(w?.usedPercent))
      .map(([key, w]) => ({ ...w, label: w.label || labels[key] || key, remainingPercent: Math.max(0, 100 - w.usedPercent) }));
    return { id, label: providerTitle(id), connected: true, windows, limits };
  });
}

function currentSwapSuggestion(providers = null) {
  if (!state || current()?.group || subBotCreator() || typeof HarnessAgentState?.providerSwapSuggestion !== 'function') return null;
  const info = currentBotProviderInfo();
  return info && HarnessAgentState.providerSwapSuggestion(providers || stateUsageProviders(), info.provider,
    { currentModel: info.model, currentLabel: info.label });
}

function swapModelButton() {
  return goalButton('usage-swap-action', 'Switch model', 'Switch model', () => {
    if (subBotCreator()) return;
    closeUsageWidget();
    if ($('#command-dialog').open) $('#command-dialog').close();
    openCommandPanel('model');
  });
}

function renderUsageSwapNotice(data, suggestion = currentSwapSuggestion(data?.providers)) {
  if (!suggestion) return null;
  const notice = element('div', 'usage-swap-notice');
  notice.setAttribute('role', 'status');
  notice.append(element('span', '', suggestion.message), swapModelButton());
  return notice;
}

function renderUsageSwapBanner() {
  const banner = $('#usage-swap-banner'), suggestion = currentSwapSuggestion();
  banner.hidden = !suggestion || dismissedSwapKeys.has(suggestion.key);
  if (!banner.hidden && (banner.dataset.key !== suggestion.key || banner.firstChild?.textContent !== suggestion.message)) {
    const dismiss = goalButton('usage-swap-dismiss', '×', 'Dismiss provider swap suggestion', () => {
      dismissedSwapKeys.add(suggestion.key);
      banner.hidden = true;
      $('#prompt').focus();
    });
    banner.dataset.key = suggestion.key;
    banner.replaceChildren(element('span', '', suggestion.message), swapModelButton(), dismiss);
  }
  return suggestion;
}
function openUsagePanel(filter = '') {
  const trimmed = String(filter || '').trim();
  commandPanel = { name: 'usage', agent: selectedAgent, session: selectedId, filter: trimmed };
  $('#command-title').textContent = trimmed ? `Provider usage · ${trimmed}` : 'Provider usage';
  $('#command-description').textContent = COMMANDS.usage.description;
  $('#command-search').hidden = true;
  $('#command-search').value = ''; $('#command-error').textContent = '';
  $('#command-content').dataset.signature = '';
  usagePanelState = { requestId: usagePanelState.requestId, loading: true, filter: trimmed, data: null, error: null };
  loadProviderUsage(trimmed);
  const dialog = $('#command-dialog');
  if (!dialog.open) dialog.showModal();
  dialog.focus();
}
async function loadProviderUsage(filter = '') {
  const requestId = ++usagePanelState.requestId;
  usagePanelState.loading = true;
  usagePanelState.filter = filter;
  usagePanelState.error = null;
  renderCommandPanel();
  try {
    if (typeof api.providerUsage !== 'function') throw new Error('Provider usage is unavailable in this version.');
    const data = await api.providerUsage(filter);
    if (!filter) {
      usageWidgetState.data = data;
      usageWidgetState.error = null;
      renderUsageWidget();
    }
    if (requestId !== usagePanelState.requestId || commandPanel?.name !== 'usage') return;
    usagePanelState.data = data;
    usagePanelState.error = null;
  } catch (error) {
    if (requestId !== usagePanelState.requestId || commandPanel?.name !== 'usage') return;
    usagePanelState.error = String(error?.message || error).replace(/^Error invoking remote method '[^']+': Error: /, '');
  } finally {
    if (requestId === usagePanelState.requestId) {
      usagePanelState.loading = false;
      if (commandPanel?.name === 'usage') renderCommandPanel();
    }
  }
}
async function refreshUsageWidget() {
  const requestId = ++usageWidgetState.requestId;
  usageWidgetState.loading = true;
  usageWidgetState.error = null;
  renderUsageWidget();
  try {
    if (typeof api.providerUsage !== 'function') throw new Error('Provider usage is unavailable in this version.');
    const data = await api.providerUsage('');
    if (requestId !== usageWidgetState.requestId) return;
    usageWidgetState.data = data;
    usageWidgetState.error = null;
    if (commandPanel?.name === 'usage' && !commandPanel.filter) {
      usagePanelState.data = data;
      usagePanelState.error = null;
      renderCommandPanel();
    }
  } catch (error) {
    if (requestId !== usageWidgetState.requestId) return;
    usageWidgetState.error = String(error?.message || error).replace(/^Error invoking remote method '[^']+': Error: /, '');
  } finally {
    if (requestId === usageWidgetState.requestId) {
      usageWidgetState.loading = false;
      renderUsageWidget();
    }
  }
}
function closeUsageWidget() {
  if (!usageWidgetState.open) return;
  usageWidgetState.open = false;
  renderUsageWidget();
}
function toggleUsageWidget() {
  usageWidgetState.open = !usageWidgetState.open;
  if (usageWidgetState.open) closeBrowser();
  renderUsageWidget();
  if (usageWidgetState.open && !usageWidgetState.data && !usageWidgetState.loading) {
    refreshUsageWidget();
  }
}
function renderUsageWidget() {
  const toggle = $('#usage-widget-toggle'), widget = $('#usage-widget');
  if (!toggle || !widget) return;
  const hasLimit = Object.values(state?.providerLimits || {}).some(limit => limit?.until > Date.now());
  const suggestion = renderUsageSwapBanner();
  toggle.classList.toggle('limited', hasLimit || !!suggestion);
  toggle.setAttribute('aria-expanded', String(usageWidgetState.open));
  toggle.setAttribute('aria-pressed', String(usageWidgetState.open));
  widget.hidden = !usageWidgetState.open;
  if (!usageWidgetState.open) return;
  const status = $('#usage-widget-status'), refresh = $('#usage-widget-refresh'), body = $('#usage-widget-body'), errorNode = $('#usage-widget-error');
  const { requestId, loading, data, error } = usageWidgetState;
  refresh.disabled = loading;
  errorNode.textContent = error || '';
  const signature = JSON.stringify([requestId, loading, error, data, suggestion?.message]);
  if (body.dataset.signature === signature) return;
  body.dataset.signature = signature;
  if (loading) status.replaceChildren(spinner(), element('span', '', 'Checking…'));
  else if (data && Number.isFinite(data.checkedAt)) status.textContent = new Date(data.checkedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  else if (error) status.textContent = 'Unavailable';
  else status.textContent = '';
  const nodes = [];
  if (loading && !data) {
    nodes.push(element('p', 'muted', 'Checking connected providers…'));
  } else if (data) {
    const providers = Array.isArray(data.providers) ? data.providers : [];
    if (!providers.length) nodes.push(element('p', 'muted', 'No providers are connected.'));
    else {
      const notice = renderUsageSwapNotice(data, suggestion);
      if (notice) nodes.push(notice);
      for (const provider of providers) nodes.push(renderUsageProvider(provider));
    }
  }
  body.replaceChildren(...nodes);
}
function openCommandPanel(name) {
  if (['model', 'effort'].includes(name)) {
    if (subBotCreator())
      throw new Error(`This bot follows ${subBotCreator()}'s model and settings.`);
    const profile = state.agents?.find(agent => agent.id === selectedAgent);
    if (!profile) throw new Error('Select a bot to edit its model.');
    if (selectedAgent === 'main') editHub(profile);
    else editAgent(profile);
    const dialog = selectedAgent === 'main' ? 'hub' : 'agent';
    const effort = $(`#${dialog}-effort`);
    (name === 'effort' && !effort.disabled ? effort : $(`#${dialog}-model`)).focus();
    return;
  }
  usagePanelState.requestId++; usagePanelState.loading = false;
  commandPanel = { name, agent: selectedAgent, session: selectedId };
  $('#command-title').textContent = ({ context: 'Context usage', model: 'Choose model', effort: 'Choose effort', access: 'Conversation access', switch: 'Switch agent', status: 'Agent status' })[name];
  $('#command-description').textContent = COMMANDS[name].description;
  $('#command-search').hidden = ['context', 'status'].includes(name);
  $('#command-search').value = ''; $('#command-error').textContent = '';
  $('#command-content').dataset.signature = '';
  renderCommandPanel(); $('#command-dialog').showModal();
  ($('#command-search').hidden ? $('#command-dialog') : $('#command-search')).focus();
}
// /undo (src/controller/undo.cjs): the files the latest changing turn changed, put back only after the user confirms.
function openUndoPanel(preview) {
  usagePanelState.requestId++; usagePanelState.loading = false;
  commandPanel = { name: 'undo', agent: selectedAgent, session: selectedId, preview };
  $('#command-title').textContent = 'Undo file changes';
  $('#command-description').textContent = `${preview.message ? `The turn for \u201c${preview.message}\u201d` : 'This chat\u2019s latest turn'} changed these files. Undo puts back their earlier contents and removes the files it added.`;
  $('#command-search').hidden = true;
  $('#command-search').value = ''; $('#command-error').textContent = '';
  $('#command-content').dataset.signature = '';
  renderCommandPanel();
  const dialog = $('#command-dialog');
  if (!dialog.open) dialog.showModal();
  dialog.focus();
}
function renderUndoPanel(content) {
  const { preview } = commandPanel;
  const signature = JSON.stringify(['undo', preview, commandPicking]);
  if (content.dataset.signature === signature) return;
  content.dataset.signature = signature;
  const conflicts = new Set(preview.conflicts);
  const list = element('ul', 'undo-files');
  for (const file of preview.files)
    list.append(element('li', conflicts.has(file.path) ? 'error' : '', `${file.status}: ${file.path}${conflicts.has(file.path) ? ' (changed again since)' : ''}`));
  const rows = [list];
  if (conflicts.size)
    rows.push(element('p', 'error', 'Files marked as changed again since that turn would lose those later changes, so undo is unavailable.'));
  const undo = element('button', 'primary', 'Undo these changes'); undo.type = 'button';
  undo.disabled = commandPicking || conflicts.size > 0;
  undo.onclick = async () => {
    if (!commandPanel || commandPicking) return;
    const { session, preview: shown } = commandPanel;
    commandPicking = true; $('#command-error').textContent = ''; renderCommandPanel();
    try {
      if (session !== selectedId) throw new Error('The conversation changed. Open the command again.');
      await api.undoTurn(session, shown.snapshotId);
      $('#command-dialog').close();
    } catch (error) { $('#command-error').textContent = String(error.message || error).replace(/^Error invoking remote method '[^']+': Error: /, ''); }
    finally { commandPicking = false; renderCommandPanel(); }
  };
  const footer = element('div', 'dialog-footer'); footer.append(undo);
  content.replaceChildren(...rows, footer);
}
function openVisualizePanel(prompt, currentModel, alternatives = [], submittedText = '') {
  usagePanelState.requestId++; usagePanelState.loading = false;
  commandPanel = {
    name: 'visualize',
    agent: selectedAgent,
    session: selectedId,
    prompt: String(prompt || '').trim(),
    submittedText: submittedText || (prompt ? `/visualize ${String(prompt).trim()}` : '/visualize'),
    originKey: draftKey(),
    currentModel,
    alternatives,
  };
  $('#command-title').textContent = 'Visualize with another model';
  $('#command-description').textContent = `${currentModel || 'This model'} does not support image creation. Choose an image-capable model from your connected providers (this bot’s model stays unchanged):`;
  $('#command-search').hidden = false;
  $('#command-search').value = ''; $('#command-error').textContent = '';
  $('#command-content').dataset.signature = '';
  renderCommandPanel();
  const dialog = $('#command-dialog');
  if (!dialog.open) dialog.showModal();
  $('#command-search').focus();
}
function commandChoices(name) {
  if (name === 'access') return state.accessModes.map(a => ({ id: a.id, label: a.label, detail: a.description, selected: a.id === (current()?.access || draftAccess || state.settings.access), disabled: !!state.busy || !!state.waitingForAgents?.length }));
  if (name === 'switch') return (state.agents || [{ id: 'main', name: 'Assistant' }]).map(a => ({ id: a.id, label: a.name, detail: a.workspace || '', selected: a.id === selectedAgent }));
  if (name === 'visualize') {
    const access = current()?.access || draftAccess || state.settings.access;
    return (commandPanel?.alternatives || []).map(alt => ({
      id: alt.id,
      label: alt.label || alt.model,
      detail: providerTitle(alt.provider) + (
        alt.requiresFullAccess && access !== 'danger-full-access' ? ' · requires Full access'
          : alt.requiresWorkspaceAccess && access === 'read-only' ? ' · requires Workspace or Full access'
            : ''
      ),
      selected: false,
      disabled: false,
    }));
  }
  return [];
}
function commandDetails(name) {
  const session = current();
  const agentName = state.agents?.find(a => a.id === selectedAgent)?.name || 'Assistant';
  if (name === 'context') {
    const { contextTokens, contextWindow, contextKnown } = contextUsage(session);
    const timestamp = session?.lastCompactedAt;
    return [
      ['Agent', agentName],
      ['Context used', contextKnown ? `${contextTokens.toLocaleString()} / ${contextWindow.toLocaleString()} tokens (${Math.round(contextTokens / contextWindow * 100)}%)` : 'Unavailable — the provider has not reported current context usage.'],
      ['Remaining capacity', contextKnown ? `About ${Math.max(0, contextWindow - contextTokens).toLocaleString()} tokens` : 'Unknown'],
      ['Last compaction', session?.compacting ? 'Compacting now…' : timestamp ? new Date(timestamp).toLocaleString() : 'No compaction time recorded'],
      ['About these numbers', 'Estimates from the latest provider report, not a live token count. /compact retains the visible chat; /clear starts fresh after confirmation.'],
    ];
  }
  const task = session?.tasks?.at(-1);
  const children = Object.entries(fleetState?.agentStates || {}).flatMap(([id, worker]) => worker.sessions
    .filter(s => session && s.delegation?.source === session.id && !s.delegation.delivered)
    .map(s => `${state.agents?.find(a => a.id === id)?.name || id}: ${s.delegation.state}${s.waitingForAgent ? ` — ${s.waitingForAgent}` : ''}`));
  const queue = session?.queue || [];
  return [
    ['Agent', agentName], ['Connection', state.connection],
    ['Activity', session?.compacting ? 'Compacting' : session?.waitingForAgent || (state.waitingForAgents?.length ? 'Waiting for child agents' : state.busy ? 'Working' : session?.delegation?.state === 'queued' ? 'Queued' : 'Idle')],
    ['Current task', task ? `${task.goal}\n${task.state}` : session?.pendingMessage ? 'Sending message…' : 'No tracked task'],
    ['Model', state.presets.find(p => p.id === currentMode())?.label || autoEffortLabel(currentMode()) || (state.coordinator ? 'Choose a model' : state.settings.mode)],
    ['Access', state.accessModes.find(a => a.id === (session?.access || draftAccess || state.settings.access))?.label || 'Unknown'],
    ['Queued work', queue.length ? queue.map((m, i) => `${i + 1}. ${m.text || 'Image attachment'}${m.error ? ` — ${m.error}` : ''}`).join('\n') : 'None'],
    ['Child agents with pending work', children.join('\n') || 'None'],
    ['Requests needing input', String(state.requests.length)],
    ...(session?.error || state.error ? [['Error', session?.error || state.error]] : []),
  ];
}
function renderSessionUsageCard(usage) {
  const total = usage?.total;
  if (!total) return null;
  const hasIO = Number.isFinite(total.inputTokens) && Number.isFinite(total.outputTokens);
  const hasTotal = Number.isFinite(total.totalTokens);
  if (!hasIO && !hasTotal) return null;
  const card = element('section', 'usage-provider usage-session');
  const head = element('div', 'usage-provider-head');
  head.append(element('strong', '', 'This chat (session tokens)'));
  card.append(head);
  let summary;
  if (hasIO) {
    const hasCache = !usage.cacheUnknown && Number.isFinite(total.cachedInputTokens);
    const inputPart = hasCache
      ? `${total.inputTokens.toLocaleString()} input (${total.cachedInputTokens.toLocaleString()} cached, ${Math.max(0, total.inputTokens - total.cachedInputTokens).toLocaleString()} uncached)`
      : `${total.inputTokens.toLocaleString()} input`;
    summary = `${inputPart} · ${total.outputTokens.toLocaleString()} output`;
  } else {
    summary = `${total.totalTokens.toLocaleString()} total tokens`;
  }
  if (usage.incomplete) summary += ' · partial';
  card.append(element('p', 'usage-meta', summary));
  card.append(element('p', 'usage-note', 'Session token counts for this chat, not provider plan allowances.'));
  return card;
}
function resetCountdown(ms, now = Date.now()) {
  if (!Number.isFinite(ms)) return '';
  const diff = ms - now;
  if (diff <= 0) return '';
  const totalMins = Math.max(1, Math.round(diff / 60000));
  const days = Math.floor(totalMins / 1440);
  const hours = Math.floor((totalMins % 1440) / 60);
  const mins = totalMins % 60;
  const parts = [];
  if (days) parts.push(`${days}d`);
  if (hours) parts.push(`${hours}h`);
  if (mins || !parts.length) parts.push(`${mins}m`);
  return parts.join(' ');
}
function appendResetTime(parent, ms, verb = 'Resets') {
  const left = resetCountdown(ms);
  if (!left) return;
  const time = element('strong', 'usage-reset-time', left);
  time.title = `${verb} ${clock(ms)}`;
  parent.append(document.createTextNode(' · '), time, document.createTextNode(' left'));
}
function renderUsageProvider(provider) {
  const card = element('section', 'usage-provider');
  const head = element('div', 'usage-provider-head');
  head.append(element('strong', '', provider.label || provider.id || 'Provider'));
  const meta = element('div', 'usage-provider-meta');
  if (provider.plan) meta.append(element('span', 'usage-badge', String(provider.plan)));
  if (provider.account) meta.append(element('span', 'usage-badge', String(provider.account)));
  if (provider.cached) meta.append(element('span', 'usage-badge', Number.isFinite(provider.observedAt) ? `Cached · ${clock(provider.observedAt)}` : 'Cached'));
  if (meta.childNodes.length) head.append(meta);
  card.append(head);
  for (const limit of provider.limits || []) {
    const who = limit.family ? `${limit.family[0].toUpperCase()}${limit.family.slice(1)} limit reached` : 'Usage limit reached';
    const row = element('div', 'usage-limit', who);
    if (Number.isFinite(limit.until)) appendResetTime(row, limit.until, limit.known ? 'Resets' : 'Retried after');
    if (limit.reason) row.title = String(limit.reason);
    card.append(row);
  }
  if (provider.windows?.length) {
    const list = element('div', 'usage-windows');
    for (const win of provider.windows) {
      if (!Number.isFinite(win.usedPercent)) continue;
      const pct = Math.max(0, win.usedPercent);
      const row = element('div', 'usage-window');
      const wHead = element('div', 'usage-window-head');
      const pctText = `${Math.round(pct)}% used`;
      const stats = element('span', 'usage-window-stats', pctText);
      if (Number.isFinite(win.resetsAt)) appendResetTime(stats, win.resetsAt);
      wHead.append(element('span', '', win.label || 'Usage'), stats);
      const bar = element('div', 'usage-bar');
      bar.setAttribute('role', 'progressbar');
      bar.setAttribute('aria-valuemin', '0');
      bar.setAttribute('aria-valuemax', '100');
      bar.setAttribute('aria-valuenow', String(Math.round(Math.min(100, pct))));
      bar.setAttribute('aria-label', `${win.label || 'Usage'}: ${pctText}`);
      const isShareWindow = Number.isFinite(win.allowancePercentOfWeekly) || Number.isFinite(win.usedPercentOfWeekly);
      const fill = element('div', 'usage-bar-fill' + (pct >= 100 ? ' full' : pct >= 85 ? ' high' : isShareWindow ? ' share' : ''));
      fill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
      bar.append(fill);
      const shares = Array.isArray(win.shares) ? win.shares.filter(s => s && s.label) : [];
      let shareOffset = 0;
      const totalClamped = Math.max(0, Math.min(100, pct));
      for (const share of shares) {
        const hasUsed = Number.isFinite(share.usedPercentOfWeekly) && share.usedPercentOfWeekly >= 0;
        const hasCap = Number.isFinite(share.allowancePercentOfWeekly) && share.allowancePercentOfWeekly > 0;
        if (hasUsed && share.usedPercentOfWeekly > 0 && shareOffset < totalClamped) {
          const width = Math.min(totalClamped - shareOffset, share.usedPercentOfWeekly);
          const seg = element('div', 'usage-bar-share');
          seg.style.left = `${shareOffset}%`;
          seg.style.width = `${width}%`;
          seg.title = `${share.label}: ${Math.round(share.usedPercentOfWeekly)}% of weekly` + (hasCap ? ` (up to ${Math.round(share.allowancePercentOfWeekly)}% cap)` : '');
          bar.append(seg);
          shareOffset += width;
        }
        if (hasCap && share.allowancePercentOfWeekly < 100) {
          const cap = element('div', 'usage-bar-cap');
          cap.style.left = `${Math.max(0, Math.min(100, share.allowancePercentOfWeekly))}%`;
          cap.title = `${share.label} cap: ${Math.round(share.allowancePercentOfWeekly)}% of weekly limit`;
          bar.append(cap);
        }
      }
      row.append(wHead, bar);
      if (Number.isFinite(win.allowancePercentOfWeekly) || Number.isFinite(win.usedPercentOfWeekly)) {
        const parts = [];
        if (Number.isFinite(win.allowancePercentOfWeekly)) parts.push(`Up to ${Math.round(win.allowancePercentOfWeekly)}% of weekly limit`);
        if (Number.isFinite(win.usedPercentOfWeekly)) parts.push(`${Math.round(win.usedPercentOfWeekly)}% of weekly used`);
        if (parts.length) row.append(element('div', 'usage-window-sub', parts.join(' · ')));
      }
      list.append(row);
    }
    if (list.childNodes.length) card.append(list);
  }
  for (const extra of provider.extra || []) {
    if (extra) card.append(element('p', 'usage-meta', String(extra)));
  }
  if (provider.error) card.append(element('p', 'usage-error', String(provider.error)));
  if (provider.note) card.append(element('p', 'usage-note', String(provider.note)));
  return card;
}
function formatUsageReportText(data, sessionUsage) {
  const lines = [];
  for (const p of data?.providers || []) {
    const meta = [p.plan, p.account, p.cached ? 'cached' : null].filter(Boolean).join(' · ');
    lines.push(meta ? `${p.label} (${meta})` : (p.label || p.id || 'Provider'));
    for (const limit of p.limits || []) {
      const who = limit.family ? `${limit.family[0].toUpperCase()}${limit.family.slice(1)} limit reached` : 'Usage limit reached';
      const left = resetCountdown(limit.until);
      const when = left ? ` (${left} left)` : '';
      lines.push(`  - ${who}${when}`);
    }
    for (const win of p.windows || []) {
      if (!Number.isFinite(win.usedPercent)) continue;
      const left = resetCountdown(win.resetsAt);
      const reset = left ? ` · ${left} left` : '';
      const shareNote = Array.isArray(win.shares) && win.shares.length
        ? ' · ' + win.shares.map(s => {
          const parts = [];
          if (Number.isFinite(s.usedPercentOfWeekly)) parts.push(`${Math.round(s.usedPercentOfWeekly)}% of weekly`);
          if (Number.isFinite(s.allowancePercentOfWeekly)) parts.push(`${Math.round(s.allowancePercentOfWeekly)}% cap`);
          return parts.length ? `${s.label} ${parts.join(', ')}` : '';
        }).filter(Boolean).join('; ')
        : Number.isFinite(win.allowancePercentOfWeekly)
          ? ` · up to ${Math.round(win.allowancePercentOfWeekly)}% of weekly`
          : '';
      lines.push(`  - ${win.label || 'Usage'}: ${Math.round(Math.max(0, win.usedPercent))}% used${reset}${shareNote}`);
    }
    for (const extra of p.extra || []) if (extra) lines.push(`  - ${extra}`);
    if (p.error) lines.push(`  - Error: ${p.error}`);
    if (p.note) lines.push(`  - ${p.note}`);
  }
  const total = sessionUsage?.total;
  if (total && Number.isFinite(total.inputTokens) && Number.isFinite(total.outputTokens)) {
    lines.push(`This chat (session tokens): ${total.inputTokens.toLocaleString()} input · ${total.outputTokens.toLocaleString()} output${sessionUsage.incomplete ? ' · partial' : ''}`);
  }
  return lines.join('\n');
}
function renderUsagePanel(content) {
  const filter = commandPanel.filter || '';
  const sessionUsage = !filter ? current()?.usage || null : null;
  const { requestId, loading, data, error } = usagePanelState;
  $('#command-error').textContent = error || '';
  const suggestion = !filter && data?.providers?.length ? currentSwapSuggestion(data.providers) : null;
  const signature = JSON.stringify(['usage', suggestion?.message, filter, requestId, loading, error, data, sessionUsage?.total || null, !!sessionUsage?.cacheUnknown, !!sessionUsage?.incomplete]);
  if (content.dataset.signature === signature) return;
  const refocusRefresh = content.contains(document.activeElement) && document.activeElement.classList.contains('usage-refresh');
  content.dataset.signature = signature;
  const nodes = [];
  const toolbar = element('div', 'usage-toolbar');
  const status = element('span', 'usage-status');
  if (loading) status.append(spinner(), element('span', '', 'Checking provider usage…'));
  else if (data && Number.isFinite(data.checkedAt)) status.textContent = 'Checked ' + new Date(data.checkedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  else if (error) status.textContent = 'Unable to load provider usage';
  const actions = element('div', 'usage-toolbar-actions');
  const copy = element('button', 'usage-copy', 'Copy');
  copy.type = 'button';
  copy.disabled = loading || !data?.providers?.length;
  copy.onclick = () => {
    const text = formatUsageReportText(data, sessionUsage);
    if (!text) return;
    Promise.resolve(api.copyText(text)).then(() => notify('Usage summary copied.')).catch(notify);
  };
  const refresh = element('button', 'usage-refresh', 'Refresh');
  refresh.type = 'button';
  refresh.disabled = loading;
  refresh.onclick = () => { if (!usagePanelState.loading && commandPanel?.name === 'usage') loadProviderUsage(commandPanel.filter); };
  actions.append(copy, refresh);
  toolbar.append(status, actions);
  nodes.push(toolbar);
  if (loading && !data) {
    nodes.push(element('p', 'muted', 'Checking connected providers for plan usage and reset times…'));
  } else if (data) {
    const providers = Array.isArray(data.providers) ? data.providers : [];
    if (!providers.length) {
      nodes.push(element('p', 'muted', data.filter ? `No provider matched "${data.filter}".` : 'No providers are connected. Connect one in Settings → Providers.'));
    } else {
      const notice = renderUsageSwapNotice(data, suggestion);
      if (notice) nodes.push(notice);
      for (const provider of providers) nodes.push(renderUsageProvider(provider));
    }
  }
  const sessionCard = renderSessionUsageCard(sessionUsage);
  if (sessionCard) nodes.push(sessionCard);
  content.replaceChildren(...nodes);
  if (refocusRefresh) (refresh.disabled ? $('#command-dialog') : refresh).focus();
}
function renderCommandPanel() {
  if (!commandPanel) return;
  const dialog = $('#command-dialog');
  if (commandPanel.agent !== selectedAgent || commandPanel.session !== selectedId) { usagePanelState.requestId++; usagePanelState.loading = false; dialog.close(); commandPanel = null; return; }
  const name = commandPanel.name, search = $('#command-search'), content = $('#command-content');
  search.disabled = commandPicking;
  $('#command-dialog .close-dialog').disabled = commandPicking;
  if (name === 'usage') { renderUsagePanel(content); return; }
  if (name === 'undo') { renderUndoPanel(content); return; }
  const query = search.value.trim().toLocaleLowerCase();
  const choices = !search.hidden;
  const rows = choices ? commandChoices(name).filter(row => `${row.label} ${row.detail}`.toLocaleLowerCase().includes(query)) : commandDetails(name);
  const signature = JSON.stringify([name, rows, commandPicking]);
  if (content.dataset.signature === signature) return;
  const focused = content.contains(document.activeElement) ? document.activeElement.dataset.choice : null;
  content.dataset.signature = signature;
  content.replaceChildren(...rows.map(row => {
    if (!choices) {
      const detail = element('div', 'command-detail');
      detail.append(element('strong', '', row[0]), element('p', '', row[1])); return detail;
    }
    const button = element('button', 'command-choice'); button.type = 'button'; button.dataset.choice = row.id;
    button.setAttribute('aria-pressed', String(!!row.selected)); button.disabled = commandPicking || !!row.disabled;
    button.append(element('strong', '', row.label), element('span', '', row.detail));
    button.onclick = () => pickCommandChoice(row.id); return button;
  }));
  if (!rows.length) content.append(element('p', 'muted', query ? 'No matching choices.' : 'No available choices.'));
  if (focused !== null) ([...content.children].find(b => b.dataset.choice === focused && !b.disabled) || search).focus();
}
async function pickCommandChoice(id) {
  if (!commandPanel || commandPicking || submitting || readingImages || changingPermissions) return;
  const { name, agent, session } = commandPanel;
  commandPicking = true; $('#command-error').textContent = ''; renderCommandPanel();
  try {
    if (agent !== selectedAgent || session !== selectedId) throw new Error('The conversation changed. Open the command again.');
    const choice = commandChoices(name).find(row => row.id === id);
    if (!choice || choice.disabled) throw new Error('This choice is unavailable while work is pending.');
    if (name === 'access') {
      if (selectedId) await changeAccess(id);
      else { applyState(await api.settings({ access: id })); draftAccess = null; render(); }
    }
    if (name === 'switch') await selectAgent(id);
    if (name === 'visualize') {
      const promptText = commandPanel.prompt || '';
      const submittedText = commandPanel.submittedText || '';
      const originKey = commandPanel.originKey ?? null;
      let createdSession = false;
      if (!selectedId) {
        await createDraftSession();
        commandPanel.session = selectedId;
        createdSession = true;
      }
      const result = await api.visualize(selectedId, promptText, { model: id });
      if (result?.failed) throw new Error(result.error || 'Could not start visualization.');
      clearVisualizeDraft(submittedText, createdSession ? draftKey() : originKey);
      $('#command-dialog').close();
      scrollChatToEnd();
      if (result?.queued) notify('Visualization queued.');
      return;
    }
    $('#command-dialog').close();
  } catch (error) { $('#command-error').textContent = String(error.message || error).replace(/^Error invoking remote method '[^']+': Error: /, ''); }
  finally { commandPicking = false; renderCommandPanel(); }
}
$('#command-search').oninput = renderCommandPanel;
$('#command-dialog').addEventListener('close', () => {
  // A queued close event can arrive after another command has reopened the dialog.
  if ($('#command-dialog').open) return;
  usagePanelState.requestId++; usagePanelState.loading = false;
  commandPanel = null; $('#prompt').focus();
});
$('#command-dialog').addEventListener('cancel', event => { if (commandPicking) event.preventDefault(); });
$('#command-dialog').addEventListener('keydown', event => {
  if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return;
  const buttons = [...$('#command-content').querySelectorAll('button:not(:disabled)')];
  const index = buttons.indexOf(document.activeElement), searching = document.activeElement === $('#command-search');
  if (buttons.length && (searching || index >= 0) && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
    const next = searching ? (event.key === 'ArrowDown' ? 0 : buttons.length - 1) : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
    event.preventDefault(); buttons[next].focus();
  }
});
let slashIndex = 0, slashDismissed = false;
function groupMentionQuery() {
  if (!current()?.group) return;
  const prompt = $('#prompt'), query = prompt.value.slice(0, prompt.selectionStart).match(/^\s*@([^\r\n]*)$/)?.[1].toLowerCase();
  if (query === undefined) return;
  const names = mentionMembers().map(bot => bot.name.toLowerCase());
  // Only a leading mention routes a group message; stop suggesting once its body begins.
  if (!names.some(name => name.startsWith(query)) && names.some(name => query.startsWith(name + ' '))) return;
  return query;
}
function chooseGroupMention(id) {
  if (groupMentionQuery() === undefined || submitting || readingImages || changingPermissions || readOnlyNote()) return;
  const bot = mentionMembers().find(bot => bot.id === id);
  if (!bot) return;
  const prompt = $('#prompt'), mention = '@' + bot.name + ' ';
  prompt.value = mention + prompt.value.slice(prompt.selectionEnd).replace(/^[ \t]*/, '');
  prompt.setSelectionRange(mention.length, mention.length);
  prompt.focus(); prompt.dispatchEvent(new Event('input', { bubbles:true }));
  slashDismissed = true; hideSlashMenu();
}
function hideSlashMenu() {
  $('#slash-menu').hidden = true;
  $('#prompt').setAttribute('aria-expanded', 'false');
  $('#prompt').removeAttribute('aria-activedescendant');
}
function renderSlashMenu() {
  const prompt = $('#prompt'), menu = $('#slash-menu');
  const mention = groupMentionQuery();
  const query = mention ?? prompt.value.trim().match(/^\/([a-z_-]*)$/i)?.[1].toLowerCase();
  if (query === undefined || slashDismissed || document.activeElement !== prompt || submitting || readingImages || changingPermissions || readOnlyNote()) { hideSlashMenu(); return; }
  const entries = mention !== undefined ? mentionMembers().filter(bot => bot.name.toLowerCase().startsWith(query)).map(({ id, name }) => ({ id, name }))
    : Object.keys(COMMANDS).filter(name => name.startsWith(query)).map(name => ({ id:name, name }));
  slashIndex = Math.min(slashIndex, Math.max(0, entries.length - 1));
  const options = $('#slash-options');
  const key = JSON.stringify([mention !== undefined, query, entries]);
  if (options.dataset.query !== key) options.replaceChildren(...entries.map(({ id, name }) => {
    const button = element('button', 'slash-option');
    button.type = 'button'; button.tabIndex = -1; button.id = 'slash-' + id;
    button.setAttribute('role', 'option');
    if (mention !== undefined) {
      button.dataset.member = id;
      button.append(element('strong', '', '@' + name), element('span', '', id === 'main' ? 'Coordinator' : 'Group member'));
      button.onclick = () => chooseGroupMention(id);
    } else {
      button.dataset.command = name;
      button.append(element('code', '', '/' + name), element('span', '', COMMANDS[name].description));
      // A click only fills the command in; Enter runs it, so a command that takes text (/advisor) can get it first.
      button.onclick = () => chooseSlashCommand(name, false);
    }
    button.onmousedown = event => event.preventDefault();
    return button;
  }));
  options.dataset.query = key;
  options.setAttribute('aria-label', mention !== undefined ? 'Group members' : 'Slash commands');
  $('.slash-menu-heading span').textContent = mention !== undefined ? 'Mention a bot' : 'Commands';
  $('.slash-menu-heading span:last-child').textContent = mention !== undefined ? '↑ ↓ select · Enter or Tab mention' : '↑ ↓ select · Enter run · Tab complete';
  [...options.children].forEach((button, index) => button.setAttribute('aria-selected', String(index === slashIndex)));
  $('#slash-empty').textContent = mention !== undefined ? 'No matching group members' : 'No matching commands';
  $('#slash-empty').hidden = !!entries.length;
  menu.hidden = false;
  prompt.setAttribute('aria-expanded', 'true');
  if (entries.length) prompt.setAttribute('aria-activedescendant', options.children[slashIndex].id);
  else prompt.removeAttribute('aria-activedescendant');
}
function chooseSlashCommand(name, execute) {
  if (submitting || readingImages || changingPermissions) return;
  const prompt = $('#prompt');
  // One that needs a message is only filled in, even by Enter: the message comes first.
  if (COMMANDS[name]?.args === 'required') execute = false;
  prompt.value = '/' + name + (!execute && COMMANDS[name]?.args ? ' ' : ''); prompt.setSelectionRange(prompt.value.length, prompt.value.length);
  if (!execute) prompt.focus();
  sentHistory = null; sentHistoryIndex = -1; slashDismissed = true;
  hideSlashMenu(); updatePreview();
  if (execute) runCommand(name, prompt.value);
}
async function runCommand(name, text) {
  if (submitting || readingImages || changingPermissions) return;
  slashDismissed = true; hideSlashMenu();
  const key = draftKey();
  submitting = true; render();
  try {
    if (!Object.hasOwn(COMMANDS, name)) throw new Error('Unknown command. Use /help for available commands.');
    // A command marked args takes the text after its name (/advisor <question>); the others take none.
    const rest = text && text.trim().toLowerCase().startsWith('/' + name) ? text.trim().slice(name.length + 1).trim() : '';
    if (text && text !== '/' && text.toLowerCase() !== '/' + name && !(COMMANDS[name].args && rest)) throw new Error(`/${name} does not take arguments.`);
    if (text && (attachedImages().length || attachedFiles().length)) throw new Error('Remove attachments before running a slash command.');
    const result = await COMMANDS[name].run(rest);
    if (result !== false && text && draftKey() === key && $('#prompt').value.trim() === text) {
      $('#prompt').value = ''; drafts.delete(key); updatePreview();
    }
  } catch (error) { notify(error); }
  finally { submitting = false; render(); }
}
for (const [name, command] of Object.entries(COMMANDS)) {
  const button = element('button', 'command-option'); button.type = 'button';
  button.append(element('code', '', '/' + name), element('span', '', command.description));
  button.onclick = () => { $('#commands-dialog').close(); runCommand(name); };
  $('#commands-list').append(button);
}
$('#composer').addEventListener('pointerdown', event => {
  if (event.button !== 0 || event.target.closest('button, input, textarea, select, label, details, a, #slash-menu, #usage-widget, .image-preview')) return;
  event.preventDefault();
  $('#prompt').focus({ preventScroll: true });
});

$('#composer').addEventListener('submit', async event => {
  event.preventDefault();
  if (submitting || readingImages || changingPermissions) return;
  if (window.HarnessDictation?.active()) {
    submitting = true; render();
    try { await window.HarnessDictation.finish(); }
    catch (error) { notify(error); return; }
    finally { submitting = false; render(); }
  }
  const raw = $('#prompt').value;
  const trimmed = raw.trim();
  const stripped = raw.replace(/^(?:[ \t]*\n)+/, '').trimEnd();
  const text = trimmed && /^[ \t]+\d+\.[ \t]/.test(stripped) ? stripped : trimmed;
  if (text.length > $('#prompt').maxLength) { notify(new Error('Your draft is over the message limit. Shorten it before sending.')); return; }
  const command = knownCommand(text);
  if (command) { await runCommand(command, text); return; }
  if (state.coordinator && !currentMode()) { notify(new Error('Choose a model in the main Bot’s Edit options.')); return; }
  const images = attachedImages().slice();
  const files = attachedFiles().slice();
  if ((!text && !images.length && !files.length) || readingImages || submitting || changingPermissions || state.connection !== 'ready') return;
  submitting = true;
  $('#send').disabled = true;
  $('#permissions').disabled = true;
  try {
    if (!selectedId) await createDraftSession();
    sentHistory = null; sentHistoryIndex = -1;
    repliedItem = lastMessage(current())?.id;
    drafts.set(selectedId, ''); $('#prompt').value = ''; updatePreview();
    imageDrafts.delete(selectedId); fileDrafts.delete(selectedId); renderImages();
    scrollChatToEnd();
    // Not awaited: a Claude or Cursor send resolves only when its turn ends, which kept the composer locked. The main
    // process marks the session busy before it yields, so the next message sent meanwhile is queued, not doubled.
    const id = selectedId;
    api.send({ id, text, images, files, mode: currentMode(), task: 'on', spoken: !!window.HarnessVoice?.active() }).catch(error => restoreDraft(id, text, images, error, files));
  } catch (error) { restoreDraft(selectedId, text, images, error, files); }
  finally { submitting = false; render(); }
});

// Sending rolls the chat to its end in the same short time from any distance, so the sent message shows even from far
// back in history. The end is read every frame, so a message rendered meanwhile is included. Reduced motion jumps.
const SEND_SCROLL_MS = 300;
function scrollChatToEnd() {
  const chat = $('#conversation');
  // At the end it follows again, even when a message lands before the scroll event says so.
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
    chat.scrollTo({ top: chat.scrollHeight, behavior: 'instant' });
    chatFollowing = true;
    return;
  }

  const start = chat.scrollTop, began = performance.now(), run = ++sendScroll;
  rollingToEnd = true;
  const step = now => {
    if (run !== sendScroll)
      return;

    const t = Math.min(1, Math.max(0, now - began) / SEND_SCROLL_MS);
    const eased = t < 0.5 ? 4 * t ** 3 : 1 - (2 - 2 * t) ** 3 / 2;
    // Instant per frame: the chat's CSS smooth scrolling would otherwise animate every step.
    chat.scrollTo({ top: start + (chat.scrollHeight - chat.clientHeight - start) * eased, behavior: 'instant' });
    if (t < 1)
      requestAnimationFrame(step);
    else {
      rollingToEnd = false;
      chatFollowing = true;
    }
  };
  requestAnimationFrame(step);
}

// Scroll to the latest message (#scroll-latest): shown while the chat is scrolled up by more than 40% of its visible
// height (at least 160px), so a few lines above the end do not bring it up. New content or a resize updates it too.
{
  const chat = $('#conversation'), button = $('#scroll-latest');
  const update = () => { button.hidden = chat.scrollHeight - chat.scrollTop - chat.clientHeight <= Math.max(160, chat.clientHeight * 0.4); };
  chat.addEventListener('scroll', update, { passive: true });
  const sizes = new ResizeObserver(update);
  sizes.observe(chat); sizes.observe($('#messages'));
  button.onclick = () => scrollChatToEnd();
}

// Brings a project copy's changes into the project it came from; the runner shows the files and asks first.
async function applyCopy(workspace) {
  try {
    const result = await api.applyCopy(workspace);
    if (result.cancelled)
      return;

    const count = result.applied.length;
    notify(count ? `Applied ${count} file${count === 1 ? '' : 's'} to ${result.source}.` : result.message);
  } catch (error) {
    notify(error);
  }
}

// A message that could not be sent goes back to its chat's composer, unless something new was typed there meanwhile.
function restoreDraft(id, text, images, error, files = []) {
  const key = draftKey(id);
  repliedItem = null;
  if (!(drafts.get(key) || '').trim()) {
    drafts.set(key, text);
    if (key === draftKey() && !$('#prompt').value) $('#prompt').value = text;
  }
  if (images.length && !imageDrafts.get(key)?.length) imageDrafts.set(key, images);
  if (files.length) {
    const existing = fileDrafts.get(key) || [];
    fileDrafts.set(key, [...existing, ...files.filter(file => !existing.some(saved => saved.name === file.name && saved.text === file.text))]);
  }
  if (key === draftKey()) { renderImages(); updatePreview(); }
  notify(error);
}
const LIST_INDENT = '  ';
function numberedListEdit(value, start, end, key, shiftKey) {
  const lineStart = start === 0 ? 0 : value.lastIndexOf('\n', start - 1) + 1;
  const rawLineEnd = value.indexOf('\n', start);
  const lineEnd = rawLineEnd === -1 ? value.length : rawLineEnd;
  if (key === ' ') {
    const match = value.slice(lineStart, start).match(/^(\d+)\.$/);
    return match ? { from: lineStart, to: end, text: `${LIST_INDENT}${match[1]}. ` } : null;
  }
  if (key === 'Enter' && shiftKey && end <= lineEnd) {
    const line = value.slice(lineStart, lineEnd);
    const match = line.match(/^([ \t]*)(\d+)\.([ \t]+)/);
    if (!match) return null;
    const prefixEnd = lineStart + match[0].length;
    if (start < prefixEnd) return null;
    if (!line.slice(match[0].length).trim()) return { from: lineStart, to: lineEnd, text: '' };
    const next = Number(match[2]) + 1;
    return Number.isSafeInteger(next) ? { from: start, to: end, text: `\n${match[1]}${next}. ` } : null;
  }
  return null;
}
function applyPromptEdit(prompt, edit) {
  prompt.setSelectionRange(edit.from, edit.to);
  if (document.activeElement === prompt && typeof document.execCommand === 'function') {
    const ok = edit.text ? document.execCommand('insertText', false, edit.text) : document.execCommand('delete');
    if (ok) return;
  }
  prompt.setRangeText(edit.text, edit.from, edit.to, 'end');
  prompt.dispatchEvent(new Event('input', { bubbles: true }));
}
$('#prompt').addEventListener('input', () => { sentHistory = null; sentHistoryIndex = -1; slashIndex = 0; slashDismissed = false; updatePreview(true); });
$('#prompt').addEventListener('focus', () => { slashDismissed = false; renderSlashMenu(); });
$('#prompt').addEventListener('blur', hideSlashMenu);
$('#prompt').addEventListener('keydown', event => {
  if (!$('#slash-menu').hidden && !event.isComposing && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
    const options = [...$('#slash-options').children];
    if (event.key === 'Escape') { event.preventDefault(); slashDismissed = true; hideSlashMenu(); return; }
    if (options.length && ['ArrowUp', 'ArrowDown'].includes(event.key)) {
      event.preventDefault(); slashIndex = (slashIndex + (event.key === 'ArrowDown' ? 1 : -1) + options.length) % options.length;
      renderSlashMenu(); $('#slash-options').children[slashIndex].scrollIntoView({ block: 'nearest' }); return;
    }
    if (options.length && ['Enter', 'Tab'].includes(event.key)) {
      event.preventDefault();
      const option = options[slashIndex];
      if (option.dataset.member) chooseGroupMention(option.dataset.member);
      // Enter runs a command already typed in full; on a partial one it only completes it, like a click (2026-11-13, the user).
      else chooseSlashCommand(option.dataset.command, event.key === 'Enter' && $('#prompt').value.trim().toLowerCase() === '/' + option.dataset.command);
      return;
    }
    if (!options.length && event.key === 'Enter' && groupMentionQuery() !== undefined) { event.preventDefault(); return; }
  }
  if (!event.isComposing && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey && ['ArrowUp', 'ArrowDown'].includes(event.key)) {
    const prompt = $('#prompt');
    if (event.key === 'ArrowUp' && !prompt.value && !attachedImages().length && !attachedFiles().length && !sentHistory) {
      sentHistory = (current()?.items || []).filter(i => i.type === 'userMessage' && !i.pending && !i.routineRun)
        .map(i => {
          const text = (i.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n');
          return { text, attachment: HarnessFiles.unpack(text, i.fileMessage) };
        }).filter(entry => entry.text).reverse();
      sentHistoryIndex = -1;
    }
    if (sentHistory?.length) {
      event.preventDefault();
      sentHistoryIndex = Math.max(-1, Math.min(sentHistory.length - 1, sentHistoryIndex + (event.key === 'ArrowUp' ? 1 : -1)));
      const entry = sentHistory[sentHistoryIndex];
      prompt.value = entry?.attachment?.displayText ?? entry?.text ?? '';
      fileDrafts.set(draftKey(), entry?.attachment?.files || []); renderImages();
      prompt.setSelectionRange(prompt.value.length, prompt.value.length);
      updatePreview();
      // Recall sets the value without an input event, so the grey suggestion is laid out again here.
      showSuggestion();
      return;
    }
  }
  const prompt = $('#prompt');
  if (!event.isComposing && !event.ctrlKey && !event.metaKey && !event.altKey && !prompt.readOnly && !prompt.disabled) {
    const edit = numberedListEdit(prompt.value, prompt.selectionStart, prompt.selectionEnd, event.key, event.shiftKey);
    if (edit) { event.preventDefault(); applyPromptEdit(prompt, edit); return; }
  }
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); $('#composer').requestSubmit(); }
});

const changeMode = async mode => { applyState(await api.settings({ mode })); updatePreview(); };
const saveMode = async mode => { try { await changeMode(mode); } catch (error) { notify(error); showMode(state.settings.mode); } };
// A new model keeps the current effort when it supports it, else medium, else its lowest effort.
$('#preset').onchange = () => {
  const group = presetGroups().find(g => g.key === $('#preset').value);
  if (!group) return undefined;
  const mode = preferredMode(group);
  showMode(mode); saveMode(mode);
};
$('#effort').onchange = () => saveMode(currentMode());
async function changeAccess(access) {
  if (!selectedId) { draftAccess = access; render(); return; }
  changingPermissions = true; render();
  try { applyState(await api.permissions(selectedId, access)); }
  finally { changingPermissions = false; render(); }
}
$('#permissions').onchange = () => changeAccess($('#permissions').value).catch(notify);
// Stop also stops the sub-bots working for this bot and names them (2026-11-12, the user).
function stopBot(id) {
  return api.stop(id).then(result => {
    if (result?.stoppedSubBots?.length) notify(`Also stopped its sub-bots: ${result.stoppedSubBots.join(', ')}.`);
    return result;
  });
}
$('#stop').onclick = () => stopBot().catch(notify);

// Reply suggestions (Settings → General): after the AI answers, its suggested next message shows as grey text in the
// composer and stays grey while the draft matches its start. Right arrow at the end of the draft accepts it.
let suggestion = null, suggestionAsked = '', suggestionAskedAt = 0;
const promptGhost = Object.assign(document.createElement('div'), { id: 'prompt-ghost', hidden: true });
promptGhost.setAttribute('aria-hidden', 'true');
document.body.append(promptGhost);
function lastMessage(session) {
  return session?.items.findLast(item => !item.pending &&
    (item.type === 'userMessage' || (item.type === 'agentMessage' && item.phase !== 'commentary')));
}
// The answer a suggestion may follow: the chat's last message, from the AI, while nothing is running or waiting and you
// can write (never in a sub-bot's chat, nor while a bot works on another bot's task).
// /suggestion asks for one answer's suggestion even when Reply suggestions is off; it applies to that answer only.
let forcedSuggestionItem = null;
// The answer just replied to: its suggestion stays away from the emptied composer until the sent message shows in the
// chat, which takes a moment on a phone.
let repliedItem = null;
function suggestionTarget(session) {
  const last = lastMessage(session);
  const idle = session && state.busy !== session.id && !session.pendingMessage && !session.queue?.length && !session.compacting;
  const enabled = state.settings.replySuggestions !== false || forcedSuggestionItem === last?.id;
  return enabled && idle && last?.id !== repliedItem && !readOnlyNote() && last?.type === 'agentMessage' ? last : null;
}
function renderSuggestion() {
  const session = current(), target = suggestionTarget(session);
  if (suggestion?.itemId !== target?.id) suggestion = null;
  const key = target ? `${session.id}:${target.id}` : '';
  if (key && key !== suggestionAsked) {
    suggestionAsked = key;
    suggestionAskedAt = Date.now();
    api.replySuggestion(session.id).then(result => {
      // Checked again on arrival: the user may have sent, switched chats or turned suggestions off meanwhile.
      if (result && current()?.id === session.id && suggestionTarget(current())?.id === result.itemId) {
        suggestion = result;
        showSuggestion();
      }
    }).catch(() => {});
  }
  showSuggestion();
}
// Back after a break: ask again, so last night's "good night" is not offered in the morning. Harness answers with the same
// suggestion until it is hours old (SUGGESTION_STALE_MS), so this rarely costs a call, and never while nobody is there.
function refreshSuggestion() {
  if (!suggestionAsked || Date.now() - suggestionAskedAt < 600000 || state?.settings.replySuggestions === false) return;
  suggestion = null;
  suggestionAsked = '';
  renderSuggestion();
}
// Capture: a stale suggestion is gone before Right arrow or a tap could accept it.
for (const type of ['focus', 'pointermove', 'pointerdown', 'keydown']) window.addEventListener(type, refreshSuggestion, true);
function showSuggestion() {
  const prompt = $('#prompt'), typed = prompt.value, text = suggestion?.text || '';
  const matches = text.length > typed.length && text.toLowerCase().startsWith(typed.toLowerCase());
  const visible = matches && prompt.offsetParent !== null;
  promptGhost.hidden = !visible;
  $('#suggestion-accept').hidden = !visible;
  prompt.style.minHeight = '';
  if (visible) prompt.setAttribute('aria-description', `Suggested reply, Right arrow accepts: ${text}`);
  else prompt.removeAttribute('aria-description');
  if (!visible) return;

  const style = getComputedStyle(prompt);
  for (const key of ['font', 'letterSpacing', 'lineHeight', 'padding', 'borderWidth']) promptGhost.style[key] = style[key];
  // Wrap at the same width as the draft when the textarea shows a scrollbar.
  const scrollbar = prompt.offsetWidth - prompt.clientWidth - parseFloat(style.borderLeftWidth) - parseFloat(style.borderRightWidth);
  promptGhost.style.paddingRight = `${parseFloat(style.paddingRight) + scrollbar}px`;
  promptGhost.style.width = `${prompt.getBoundingClientRect().width}px`;
  promptGhost.style.height = '';
  promptGhost.replaceChildren(Object.assign(document.createElement('span'), { textContent: typed }), text.slice(typed.length));
  // Grow the composer to fit the grey text; the CSS max height still caps it.
  prompt.style.minHeight = `${Math.min(promptGhost.offsetHeight, parseFloat(style.maxHeight) || Infinity)}px`;
  if (!typed) prompt.placeholder = '';

  const box = prompt.getBoundingClientRect();
  Object.assign(promptGhost.style, { left: `${box.left}px`, top: `${box.top}px`, height: `${box.height}px` });
  promptGhost.scrollTop = prompt.scrollTop;
}
$('#prompt').addEventListener('input', showSuggestion);
$('#prompt').addEventListener('scroll', () => { promptGhost.scrollTop = $('#prompt').scrollTop; });
window.addEventListener('resize', showSuggestion);
$('#prompt').addEventListener('keydown', event => {
  const prompt = $('#prompt'), atEnd = prompt.selectionStart === prompt.value.length && prompt.selectionEnd === prompt.value.length;
  const plain = !event.isComposing && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey;
  if (event.key !== 'ArrowRight' || promptGhost.hidden || !atEnd || !plain) return;
  event.preventDefault();
  acceptSuggestion();
});
// Touch screens have no Right arrow: the button beside Send (shown only there, see #suggestion-accept in the CSS) does the
// same.
$('#suggestion-accept').onclick = acceptSuggestion;

function acceptSuggestion() {
  const prompt = $('#prompt');
  if (promptGhost.hidden || !suggestion)
    return;

  prompt.value += suggestion.text.slice(prompt.value.length);
  prompt.dispatchEvent(new Event('input', { bubbles: true }));
}
// Settings model pickers work like the Edit dialogs: the model, grouped by provider, and its effort in a picker beside
// it. `first` holds the choices that are not a model (Jev, Off, Auto). A saved model no longer offered shows as
// unavailable. The saved choice shows, except while its own change is being saved.
function fillModelEffort(select, effort, presets, saved, first) {
  const groups = presetGroups(presets);
  const parsedAuto = HarnessAgentState.parseAutoEffort(saved);
  const group = groups.find(g => g.variants.some(p => p.id === saved))
    || (parsedAuto ? groups.find(g => g.key === `${parsedAuto.provider}|${parsedAuto.model}`) : null);
  const matchedId = group && !group.variants.some(p => p.id === saved)
    ? (group.variants.find(p => p.preferred) || group.variants.find(p => p.effort === 'medium') || group.variants[0])?.id || saved
    : saved;
  const options = [...first, ...groupedOptions(groups)];
  if (saved && !group && !first.some(option => option.value === saved)) {
    const missing = new Option(`${saved} · unavailable`, saved);
    missing.disabled = true;
    options.push(missing);
  }
  fillPicker(select, options, group?.key || saved);
  if (!select.dataset.saving)
    select.value = group?.key || saved;
  showDialogEfforts(select, effort, groups, matchedId);
}

// The picked model at the effort beside it, or its lowest effort when it has no such level; any other choice as it is.
// Settings → General → Dream model: Hub's model at its highest effort (the default), or any worker model.
function renderDreamModels() {
  const select = $('#settings-dream-model');
  if (providersConnecting().active) {
    showConnecting(select);
    $('#settings-dream-effort').disabled = true;
    return;
  }

  fillModelEffort(select, $('#settings-dream-effort'), state.presets, state.settings.dreamModel || 'hub', [new Option('Hub’s model, highest effort', 'hub')]);
}

function modelEffortChoice(select, effort, presets) {
  const group = presetGroups(presets).find(g => g.key === select.value);
  if (!group)
    return select.value;

  return (group.variants.find(p => (p.effort || '') === effort.value) || group.variants[0]).id;
}

// Settings and the Edit dialogs are modal: a click outside one (the sidebar) closes it and then does what was clicked.
// Both press and release must be outside, so a text selection dragged out of the dialog does not close it. `close` gets
// the click to replay once the dialog has closed.
function closeOnOutsideClick(dialog, close, skip = () => false) {
  const outside = event => {
    const box = dialog.getBoundingClientRect();
    return event.target === dialog && (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom);
  };
  let pressedOutside = false;
  dialog.addEventListener('pointerdown', event => { pressedOutside = outside(event); });
  dialog.addEventListener('click', event => {
    if (!pressedOutside || !outside(event)) return;
    pressedOutside = false;
    const { clientX: x, clientY: y } = event;
    close(() => {
      const target = document.elementFromPoint(x, y);
      if (!target || skip(target)) return;
      target.closest('input, select, textarea')?.focus();
      target.click();
    });
  });
}
// The Settings button itself only closes Settings.
closeOnOutsideClick($('#settings-dialog'), replay => { $('#settings-dialog').close(); replay(); }, target => target.closest('#settings'));
// An Edit dialog saves as it closes (autosaveEditor's cancel path) and stays open if that save fails; a new bot's form,
// not saved yet, stays open so a stray click does not lose it.
for (const id of ['#agent-dialog', '#hub-dialog']) {
  const dialog = $(id);
  closeOnOutsideClick(dialog, replay => {
    if (!dialog.dataset.editing) return;
    const at = Date.now();
    // The click is replayed only when this save closed the dialog; a failed one leaves nothing to fire later.
    dialog.closeEditor().then(closed => { if (closed && Date.now() - at < 3000) replay(); });
  });
}
$('#settings').onclick = async () => {
  // A browser opens from the state the runner keeps pushing to it; fetching all of it again took seconds on a phone.
  if (!api.remote) {
    try { applyState(await api.bootstrap()); }
    catch (error) { notify(error); return; }
  }
  $('#settings-context').value = state.settings.contextRanking || 'local';
  $('#settings-tools').value = state.settings.toolSelection || 'off';
  $('#settings-jev-images').value = state.settings.jevImages !== false && state.jev?.configured ? 'on' : 'off';
  $('#settings-jev-images').disabled = !state.jev?.configured;
  $('#settings-reply-suggestions').value = state.settings.replySuggestions === false ? 'off' : 'on';
  $('#settings-chat-steps').value = state.settings.hideSteps === false ? 'off' : 'on';
  $('#settings-cold-start-minutes').value = state.settings.coldStartMinutes ?? 30;
  $('#settings-cold-start-percent').value = state.settings.coldStartPercent ?? 60;
  const voiceEngine = state.settings.voiceEngine;
  $('#settings-voice-engine').value = (voiceEngine === 'instant' || voiceEngine === 'auto') ? 'instant' : 'local';
  $('#settings-voice-live-provider').value = state.settings.voiceLiveProvider === 'openai' ? 'openai' : 'gemini';
  $('#settings-voice-gemini-name').value = state.settings.voiceGeminiVoice || 'Puck';
  $('#settings-voice-openai-name').value = state.settings.voiceOpenaiVoice || 'marin';
  syncVoiceInstantVisibility();
  $('#voice-key-gemini').value = '';
  $('#voice-key-openai').value = '';
  $('#settings-show-tips').value = state.settings.showTips === false ? 'off' : 'on';
  for (const [id, key] of Object.entries(ON_SWITCHES))
    $(`#${id}`).value = state.settings[key] === false ? 'off' : 'on';
  $('#jev-key').value = '';
  $('#jev-result').textContent = '';
  $('#jev-provider').open = false;
  renderDreamModels();
  renderProviders();
  renderChecks();
  $('#settings-save-status').textContent = '';
  showAbout();
  $('#settings-dialog').showModal();
  if (!$('#panel-connectors').hidden) HarnessConnectors.show();
  loadRunnerSettings();
  loadRemoteSettings();
  loadVoiceSettings();
};

function syncVoiceInstantVisibility() {
  const instant = $('#settings-voice-engine').value === 'instant';
  const provider = $('#settings-voice-live-provider').value;
  $('#voice-instant-options').hidden = !instant;
  $('#voice-gemini-group').hidden = !instant || provider !== 'gemini';
  $('#voice-openai-group').hidden = !instant || provider !== 'openai';
}

function renderVoiceKeyStatus(status) {
  const keys = status?.keys || {};
  for (const provider of ['gemini', 'openai']) {
    const entry = keys[provider] || {};
    $(`#voice-key-${provider}-status`).textContent = entry.source === 'voice' ? 'Saved'
      : entry.configured ? 'Using provider key'
      : 'Not set';
    $(`#voice-key-${provider}-remove`).disabled = entry.source !== 'voice';
  }
}

async function loadVoiceSettings() {
  $('#voice-key-gemini-row').hidden = !!api.remote;
  $('#voice-key-openai-row').hidden = !!api.remote;
  const status = typeof api.voiceLiveStatus === 'function'
    ? await api.voiceLiveStatus().catch(() => null)
    : null;
  if (!state.settings.voiceEngine && !$('#settings-voice-engine').dataset.saving) {
    $('#settings-voice-engine').value = 'local';
  }
  if ((!state.settings.voiceLiveProvider || state.settings.voiceLiveProvider === 'auto') && !$('#settings-voice-live-provider').dataset.saving) {
    const hasGemini = !!status?.keys?.gemini?.configured;
    const hasOpenai = !!status?.keys?.openai?.configured;
    $('#settings-voice-live-provider').value = hasOpenai && !hasGemini ? 'openai' : 'gemini';
  }
  syncVoiceInstantVisibility();
  if (!api.remote) renderVoiceKeyStatus(status);
}

$('#settings-voice-engine').onchange = async () => {
  const control = $('#settings-voice-engine');
  syncVoiceInstantVisibility();
  if (control.dataset.saving) return;
  await saveSetting(control, 'voiceEngine', control.value);
  syncVoiceInstantVisibility();
  window.HarnessVoice?.refresh?.();
};

$('#settings-voice-live-provider').onchange = async () => {
  const control = $('#settings-voice-live-provider');
  syncVoiceInstantVisibility();
  if (control.dataset.saving) return;
  await saveSetting(control, 'voiceLiveProvider', control.value);
  syncVoiceInstantVisibility();
  window.HarnessVoice?.refresh?.();
};

for (const [id, key] of [
  ['settings-voice-gemini-name', 'voiceGeminiVoice'],
  ['settings-voice-openai-name', 'voiceOpenaiVoice'],
]) {
  $(`#${id}`).onchange = async () => {
    const control = $(`#${id}`);
    if (control.dataset.saving) return;
    await saveSetting(control, key, control.value);
    window.HarnessVoice?.refresh?.();
  };
}

for (const provider of ['gemini', 'openai']) {
  $(`#voice-key-${provider}-save`).onclick = async () => {
    const input = $(`#voice-key-${provider}`);
    const saveButton = $(`#voice-key-${provider}-save`);
    const removeButton = $(`#voice-key-${provider}-remove`);
    const key = input.value.trim();
    if (!key) { input.focus(); return; }
    input.value = '';
    saveButton.disabled = removeButton.disabled = true;
    try {
      const status = await api.voiceKey(provider, key);
      renderVoiceKeyStatus(status);
      showSaved($('#settings-dialog'));
      window.HarnessVoice?.refresh?.();
    } catch (error) {
      notify(error);
      await loadVoiceSettings();
    } finally {
      saveButton.disabled = false;
    }
  };
  $(`#voice-key-${provider}-remove`).onclick = async () => {
    const input = $(`#voice-key-${provider}`);
    const saveButton = $(`#voice-key-${provider}-save`);
    const removeButton = $(`#voice-key-${provider}-remove`);
    input.value = '';
    saveButton.disabled = removeButton.disabled = true;
    try {
      const status = await api.voiceKey(provider, null);
      renderVoiceKeyStatus(status);
      showSaved($('#settings-dialog'));
      window.HarnessVoice?.refresh?.();
    } catch (error) {
      notify(error);
      await loadVoiceSettings();
    } finally {
      saveButton.disabled = false;
    }
  };
}

async function loadRunnerSettings() {
  const control = $('#settings-runner-start');
  const notifyControl = $('#settings-runner-notifications');
  $('#runner-exit-row').hidden = !!api.remote;
  $('#runner-notifications-row').hidden = $('#runner-notifications-detail').hidden = !!api.remote;
  $('#settings-runner-exit').disabled = true;
  control.disabled = true;
  notifyControl.disabled = true;
  try {
    const info = await api.runnerInfo();
    $('#settings-runner-exit').value = info.onExit || 'tray';
    $('#settings-runner-exit').disabled = !!api.remote;
    control.value = info.autostart.enabled ? 'on' : 'off';
    control.disabled = api.remote || !info.autostart.supported;
    notifyControl.value = info.notifications?.enabled ? 'on' : 'off';
    notifyControl.disabled = !!api.remote;
  } catch (error) { notify(error); }
}

let remoteInfo = null;
async function loadRemoteSettings() {
  if (api.remote) return;
  try {
    remoteInfo = await api.remoteInfo();
    $('#remote-status').textContent = remoteInfo.error || (remoteInfo.running ? `Running at ${remoteInfo.origin}` : 'Off. Jobs stay on this runner.');
    $('#remote-port').value = remoteInfo.port || 8788;
    $('#remote-origin').value = remoteInfo.origin?.startsWith('https:') ? remoteInfo.origin : '';
    $('#remote-port').disabled = $('#remote-origin').disabled = !!remoteInfo.running;
    $('#remote-toggle').textContent = remoteInfo.running ? 'Stop browser access' : 'Start browser access';
    $('#remote-copy').hidden = $('#remote-disconnect-all').hidden = $('#remote-reset-link').hidden = !remoteInfo.running;
  } catch (error) { $('#remote-status').textContent = error.message; }
}
$('#remote-toggle').onclick = async event => {
  const button = event.currentTarget; button.disabled = true;
  try {
    if (remoteInfo?.running) await api.remoteStop();
    else await api.remoteStart({ port: Number($('#remote-port').value), origin: $('#remote-origin').value.trim() || null });
    await loadRemoteSettings();
  } catch (error) { notify(error); }
  finally { button.disabled = false; }
};
$('#remote-copy').onclick = async () => {
  try {
    const info = await api.remoteInfo();
    if (!info.connectionURL) throw new Error('Start browser access first.');
    await api.copyText(info.connectionURL); $('#remote-status').textContent = 'Connection link copied.';
  } catch (error) { notify(error); }
};
$('#remote-disconnect-all').onclick = async () => {
  try { await api.remoteDisconnectAll(); $('#remote-status').textContent = 'Browsers disconnected. Existing jobs keep running.'; }
  catch (error) { notify(error); }
};
$('#remote-logout').onclick = () => api.disconnect?.().catch(notify);
$('#remote-reset-link').onclick = async () => {
  try { await api.remoteResetLink(); $('#remote-status').textContent = 'Link reset. Copy the new connection link to reconnect your browsers.'; }
  catch (error) { notify(error); }
};

$('#settings-runner-exit').onchange = async event => {
  const control = event.target;
  control.disabled = true;
  try {
    await api.runnerOnExit(control.value);
    showSaved($('#settings-dialog'));
  } catch (error) { notify(error); }
  finally { await loadRunnerSettings(); }
};
$('#settings-runner-start').onchange = async event => {
  const control = event.target;
  control.disabled = true;
  try {
    const saved = await api.runnerAutostart(control.value === 'on');
    control.value = saved.enabled ? 'on' : 'off';
    if (saved.needsApproval)
      $('#settings-save-status').textContent = 'Approve the login item in system settings.';
    else
      showSaved($('#settings-dialog'));
  } catch (error) { notify(error); await loadRunnerSettings(); }
  finally { control.disabled = false; }
};
$('#settings-runner-notifications').onchange = async event => {
  const control = event.target;
  control.disabled = true;
  try {
    const saved = await api.runnerNotifications(control.value === 'on');
    control.value = saved.enabled ? 'on' : 'off';
    if (saved.enabled && !saved.supported)
      $('#settings-save-status').textContent = 'OS notifications are unavailable here; taskbar flashing on approvals is on.';
    else
      showSaved($('#settings-dialog'));
  } catch (error) { notify(error); await loadRunnerSettings(); }
  finally { control.disabled = false; }
};
// Versions, provider state and recent log lines (no prompts, replies or keys), for bug reports.
$('#copy-diagnostics').onclick = async () => {
  $('#diagnostics-status').textContent = 'Collecting…';
  try { await api.copyText(await api.diagnostics()); $('#diagnostics-status').textContent = 'Diagnostics copied to the clipboard.'; }
  catch (error) { $('#diagnostics-status').textContent = error.message; }
};
$('#open-logs').onclick = () => api.openLogs().catch(notify);
let appInfo = null, releaseURL = null;
async function showAbout() {
  appInfo ??= await api.appInfo().catch(() => null);
  if (appInfo) $('#app-version').textContent = `Version ${appInfo.version}`;
}
// Asks GitHub for the latest release. The installed app can then update itself (Update and restart); a source folder
// only gets the link.
$('#check-updates').onclick = async () => {
  const button = $('#check-updates');
  button.disabled = true; $('#open-release').hidden = true; $('#install-update').hidden = true;
  $('#update-status').textContent = 'Checking…';
  try {
    const result = await api.checkUpdates();
    releaseURL = result.url;
    if (result.note) $('#update-status').textContent = result.note;
    else if (!result.newer) $('#update-status').textContent = `Up to date: ${result.latest} is the latest release.`;
    else if (result.installable) $('#update-status').textContent = `Version ${result.latest} is available. Update and restart downloads and installs it; your settings and sessions are kept.`;
    else $('#update-status').textContent = appInfo?.packaged === false
      ? `Version ${result.latest} is available. Update the source folder, then run Install Phasma Harness.cmd again.`
      : `Version ${result.latest} is available${result.installer ? ` (${result.installer})` : ''}. Download it from the release page and run it; your settings and sessions are kept.`;
    $('#install-update').hidden = !(result.newer && result.installable);
    $('#open-release').hidden = !(result.newer || result.note);
  } catch (error) { $('#update-status').textContent = error.message; }
  finally { button.disabled = false; }
};
$('#open-release').onclick = () => { if (releaseURL) api.openLink(releaseURL).catch(notify); };
// Automatic update (installed app): the main process checks, the banner offers it, and nothing installs until clicked.
var update = { status: 'idle' }, updateHidden = null, updateConfirmation = null; // var: applyState may render before this line has run
function renderUpdate() {
  const u = update || { status: 'idle' };
  const blocked = state?.updateBlockedReason || ((state?.anyAgentBusy || state?.busy)
    ? 'Finish or stop the current turn first; updating restarts the app.' : null);
  if (u.confirmationRequest && u.confirmationRequest !== updateConfirmation) {
    updateConfirmation = u.confirmationRequest;
    updateHidden = null;
  }
  $('#update-available').hidden = !u.latest || !['available', 'error', 'downloading', 'installing'].includes(u.status);
  $('#update-available').title = `Phasma Harness ${u.latest} is available`;
  $('#update-available').setAttribute('aria-label', $('#update-available').title);
  const shown = u.installable && (u.status === 'downloading' || u.status === 'installing' || u.status === 'error' || (u.status === 'available' && updateHidden !== u.latest));
  $('#update-banner').hidden = !shown;
  if (!shown) return;
  $('#update-text').textContent = u.status === 'downloading' ? `Downloading Phasma Harness ${u.latest}… ${u.progress ?? 0}%`
    : u.status === 'installing' ? `Installing Phasma Harness ${u.latest}. It restarts when the installer finishes.`
    : u.status === 'error' ? `Update failed: ${u.error}`
    : u.confirmationRequest ? `Download and install Phasma Harness ${u.latest}? The app will restart.`
    : `Phasma Harness ${u.latest} is available.`;
  const idle = u.status === 'available' || u.status === 'error';
  if (idle && blocked) $('#update-text').textContent += ` ${blocked}`;
  for (const id of ['#update-install', '#install-update']) {
    $(id).disabled = !!blocked || !idle;
    $(id).title = blocked || '';
  }
  $('#update-install').hidden = !idle;
  $('#update-install').textContent = u.status === 'error' ? 'Try again' : u.confirmationRequest ? 'Download and install' : 'Update and restart';
  $('#update-notes').hidden = !idle;
  $('#update-dismiss').hidden = u.status !== 'available' && u.status !== 'error';
}
const installUpdate = () => api.installUpdate().catch(error => { if (update.status !== 'error') notify(error); });
$('#update-available').onclick = () => {
  if (!update.installable) {
    if (update.url) api.openLink(update.url).catch(notify);
    return;
  }
  updateHidden = null;
  renderUpdate();
};
$('#update-install').onclick = installUpdate;
$('#install-update').onclick = () => { $('#settings-dialog').close(); installUpdate(); };
$('#update-notes').onclick = () => { if (update.url) api.openLink(update.url).catch(notify); };
$('#update-dismiss').onclick = () => { updateHidden = update.latest; if (update.status === 'error') update = { ...update, status: 'available' }; renderUpdate(); };
api.onUpdate?.(next => { update = next; renderUpdate(); });
api.updateStatus?.().then(next => { update = next; renderUpdate(); }).catch(() => {});
$('#jev-plug').onclick = async event => {
  event.preventDefault(); event.stopPropagation();
  if (!(state.jev.keySaved ?? state.jev.configured)) { $('#jev-provider').open = true; $('#jev-key').focus(); return; }
  $('#jev-plug').disabled = true;
  try { applyState(await api.settings({ jevEnabled: state.jev.enabled === false })); $('#jev-result').textContent = ''; }
  catch (error) { notify(error); }
  finally { render(); }
};
$('#jev-save').onclick = async () => {
  const key = $('#jev-key').value; $('#jev-key').value = '';
  try { applyState(await withProviderAction('jev', 'Saving key…', () => api.jevSaveKey(key))); $('#jev-result').textContent = state.jev.enabled === false ? 'Key saved. Use the plug to enable Jev.' : 'Key saved. Test the connection, then pick Jev as a bot’s Router in its Edit dialog.'; }
  catch (error) { notify(error); }
};
$('#jev-test').onclick = async () => {
  if (testingJev) return;
  testingJev = true; render(); $('#jev-result').textContent = 'Testing Jev with a small sample…';
  try {
    const result = await api.jevTest();
    $('#jev-result').textContent = `${routerName(result.model)} connected · ${(result.durationMs / 1000).toFixed(2)}s · ${result.usage.inputTokens} input tokens · estimated $${result.estimatedCostUsd.toFixed(6)}.`;
  } catch (error) { $('#jev-result').textContent = error.message.replace(/^Error invoking remote method '[^']+': Error: /, ''); }
  finally { testingJev = false; render(); }
};
$('#jev-remove').onclick = async () => {
  try { applyState(await withProviderAction('jev', 'Removing key…', () => api.jevRemoveKey())); $('#settings-context').value = state.settings.contextRanking || 'local'; $('#settings-tools').value = state.settings.toolSelection || 'off'; $('#jev-result').textContent = 'Saved key removed.'; }
  catch (error) { notify(error); }
};
let settingsWrites = Promise.resolve();
function queueSettingsWrite(write) {
  settingsWrites = settingsWrites.catch(() => {}).then(write);
  return settingsWrites;
}
async function saveSetting(control, key, value, agentId = selectedAgent) {
  control.disabled = true;
  control.dataset.saving = 'true';
  $('#settings-save-status').textContent = 'Saving…';
  try {
    if (key === 'workspace' && checksDirty) await saveChecks();
    const values = { [key]: value };
    applyState(await queueSettingsWrite(() => window.router.settings(values, agentId)));
    if (agentId === selectedAgent) control.value = typeof value === 'boolean' ? (value ? 'on' : 'off') : String(value);
    updatePreview();
    if (key === 'workspace' && agentId === selectedAgent) renderChecks();
    $('#settings-save-status').textContent = '';
    showSaved($('#settings-dialog'));
  } catch (error) {
    if (agentId === selectedAgent) {
      const saved = ((key === 'workspace' || key === 'access') ? current()?.[key] ?? state.settings[key] : state.settings[key])
        ?? { effortCap: 'high', contextRanking: 'local', toolSelection: 'off', voiceEngine: 'local',
          voiceLiveProvider: 'gemini', voiceGeminiVoice: 'Puck', voiceOpenaiVoice: 'marin',
          showTips: true, hideSteps: true, ...Object.fromEntries(Object.values(ON_SWITCHES).map(name => [name, true])) }[key];
      const normalized = key === 'voiceEngine' && saved === 'auto' ? 'instant' : saved;
      control.value = typeof value === 'boolean' ? (normalized ? 'on' : 'off') : String(normalized ?? '');
      control.onchange?.();
    }
    $('#settings-save-status').textContent = 'Change could not be saved.';
    notify(error);
  } finally {
    delete control.dataset.saving;
    // A model picker that switched to "Connecting…" meanwhile stays disabled.
    control.disabled = control.dataset.signature === 'connecting';
    // The Dream model's pickers hold a model and a level, not the saved preset ID; show the saved choice again.
    if (key === 'dreamModel') renderDreamModels();
  }
}
// The chat checker's switches (General) and failed-check escalation (Checks), each on unless turned off.
const ON_SWITCHES = {
  'settings-chat-info': 'showInfo',
  'settings-check-responses': 'checkResponses', 'settings-checker-revise': 'checkerRevise', 'settings-checker-escalate': 'checkerEscalate',
  'settings-scan-replies': 'scanReplies', 'settings-escalate-failed-checks': 'escalateFailedChecks', 'settings-dream': 'dream',
};
const settingsFields = {
  ...ON_SWITCHES,
  'settings-context': 'contextRanking', 'settings-tools': 'toolSelection',
  'settings-jev-images': 'jevImages',
  'settings-reply-suggestions': 'replySuggestions', 'settings-show-tips': 'showTips', 'settings-chat-steps': 'hideSteps',
  'settings-cold-start-minutes': 'coldStartMinutes', 'settings-cold-start-percent': 'coldStartPercent',
  'settings-dream-model': 'dreamModel', 'settings-dream-effort': 'dreamModel',
};
$('#settings-form').addEventListener('input', clearSaved);
$('#settings-form').addEventListener('change', event => {
  const control = event.target, key = settingsFields[control.id];
  if (!key) return;
  const toggle = ['jevImages', 'replySuggestions', 'showTips', 'hideSteps', ...Object.values(ON_SWITCHES)].includes(key);
  const value = toggle ? control.value === 'on' : control.type === 'number' ? Number(control.value)
    : key === 'dreamModel' ? modelEffortChoice($('#settings-dream-model'), $('#settings-dream-effort'), state.presets) : control.value;
  saveSetting(control, key, value);
});
$('#settings-form').onsubmit = event => event.preventDefault();
// Settings > General > Dream now: one dream for the open chat's project, with what it read and changed shown under the button.
function dreamSummary(run) {
  const read = run.read ? `Read ${run.read.messages} new message${run.read.messages === 1 ? '' : 's'} in ${run.read.chats} chat${run.read.chats === 1 ? '' : 's'}.` : '';
  if (run.error) return `${read} The dream failed: ${run.error}`.trim();
  const changed = (run.applied || []).map(action => ({ rule: `trying the rule "${action.text}"`, note: `saved the note "${action.text}"`,
    forget: `forgot the note "${action.text}"` })[action.kind]).filter(Boolean);
  const seen = run.seen ? ` Kept ${run.seen} mistake${run.seen === 1 ? '' : 's'} seen once, for a later dream to match.` : '';
  return `${read} ${changed.length ? `Changes (with Undo in the chat): ${changed.join('; ')}.` : 'Nothing to change.'}${seen} Details in dreams.md.`.trim();
}
$('#dream-now').onclick = async () => {
  const button = $('#dream-now'), status = $('#dream-now-status'), session = current();
  if (!session) { status.textContent = 'Open a chat in the project first, then try again.'; return; }
  button.disabled = true;
  status.textContent = 'Dreaming… this takes up to two minutes.';
  try { status.textContent = dreamSummary(await api.dreamNow(session.id)); }
  catch (error) { status.textContent = String(error.message || error).replace(/^Error invoking remote method '[^']+': Error: /, ''); }
  finally { button.disabled = false; }
};
async function closeSettings() {
  try {
    await settingsWrites.catch(() => {});
    if (checksDirty) await saveChecks();
    $('#settings-dialog').close();
  } catch (error) {
    $('#tab-checks').click();
    notify(error);
  }
}
$('#settings-dialog').addEventListener('cancel', event => { event.preventDefault(); closeSettings(); });
$('#usage-widget-toggle').onclick = toggleUsageWidget;
$('#usage-widget-refresh').onclick = () => { if (!usageWidgetState.loading) refreshUsageWidget(); };
$('#context-meter').onclick = () => {
  if ($('#context-meter').getAttribute('aria-disabled') !== 'true') runCommand('compact');
};
$('#delete-form').onsubmit = async event => {
  event.preventDefault();
  if (deletingAgent) return;
  const dialog = $('#delete-dialog');
  if (dialog.dataset.groupId)
    return deleteGroup(dialog.dataset.groupId);

  const id = dialog.dataset.agentId;
  const sessions = fleetState.agentStates[id]?.sessions || [];
  deletingAgent = true; $('#delete-confirm').disabled = true; render();
  try {
    applyState(await api.deleteAgent(id));
    dialog.close();
    for (const key of [`new:${id}`, ...sessions.map(s => s.id)]) { drafts.delete(key); imageDrafts.delete(key); fileDrafts.delete(key); }
    updatePreview();
  } catch (error) { $('#delete-error').textContent = error.message; $('#delete-error').hidden = false; }
  finally { deletingAgent = false; $('#delete-confirm').disabled = false; render(); }
};
// The runner refuses while the group is replying or still has work; that reason shows in the dialog.
async function deleteGroup(id) {
  deletingAgent = true; $('#delete-confirm').disabled = true; render();
  try {
    await api.deleteSession(id);
    $('#delete-dialog').close();
    drafts.delete(id); imageDrafts.delete(id); fileDrafts.delete(id);
    if (selectedAgent === 'main' && selectedId === id)
      await selectAgent('main');
    updatePreview();
  } catch (error) {
    $('#delete-error').textContent = String(error.message || error).replace(/^Error invoking remote method '[^']+': Error: /, '');
    $('#delete-error').hidden = false;
  } finally { deletingAgent = false; $('#delete-confirm').disabled = false; render(); }
}
$('#delete-dialog').addEventListener('close', () => window.getSelection()?.removeAllRanges());
document.querySelectorAll('.close-dialog').forEach(button => { button.onclick = () => {
  const dialog = button.closest('dialog');
  if (dialog.id === 'settings-dialog') closeSettings();
  else if (dialog.id === 'browser-dialog') closeBrowser();
  else if (dialog.dataset.editing) dialog.closeEditor();
  else dialog.close();
}; });
$('#request-dialog').addEventListener('cancel', event => {
  // Your own chat's approvals must be answered; background ones (reviewed, or in a watched chat) can wait. A watched one
  // keeps its key, so it does not reopen by itself; Review brings it back.
  if (!reviewingExecution && !state.watching) return event.preventDefault();
  if (reviewingExecution) {
    reviewingExecution = null;
    shownRequest = null;
  }
});
$('#image-dialog').onclick = event => { if (!event.target.closest('button')) $('#image-dialog').close(); };
$('#image-dialog').addEventListener('keydown', event => {
  const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
  if (step && viewedImages.length > 1) { event.preventDefault(); stepImage(step); }
});
$('#image-dialog').querySelectorAll('.image-step').forEach(button => { button.onclick = () => stepImage(Number(button.dataset.step)); });
$('#image-dialog .image-file').onclick = () => {
  const target = linkTarget(viewedImages[viewedIndex]?.closest('a[data-path]')?.dataset.path);
  if (target) api.openFile(target).catch(notify);
};
$('#job-dialog').addEventListener('close', () => {
  if ($('#job-dialog').open) return;
  saveJobDraft();
  viewedJob = null;
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && $('#browser-dialog').open && !document.querySelector('dialog:modal')) {
    event.preventDefault(); closeBrowser(); return;
  }
  if (event.key === 'Escape' && usageWidgetState.open && !document.querySelector('dialog:modal')) {
    event.preventDefault(); closeUsageWidget(); return;
  }
  if (event.key === 'Escape' && $('#job-dialog').open && !document.querySelector('dialog:modal')) {
    event.preventDefault(); $('#job-dialog').close();
  }
});
document.addEventListener('pointerdown', event => {
  if ($('#job-dialog').open && !event.target.closest('dialog')) $('#job-dialog').close();
  if (usageWidgetState.open && !event.target.closest('#usage-widget, #usage-widget-toggle')) closeUsageWidget();
});
$('#job-update-text').addEventListener('input', () => { if (viewedJob) viewedJob.amendmentId = null; });
for (const id of ['#job-budget-limit', '#job-budget-attempts', '#job-budget-tokens'])
  $(id).oninput = () => { if (viewedJob) viewedJob.budgetDirty = true; };
$('#job-budget-form').onsubmit = async event => {
  event.preventDefault();
  const selected = viewedJob, record = selected && jobRecord(selected.id);
  const budget = fleetState?.jobBudgets?.[record?.job.budgetId];
  if (!budget || selected.budgetPending) return;
  selected.budgetPending = true; renderJobDetails();
  const feedback = $('#job-budget-feedback');
  try {
    await window.router.jobBudget({ jobId: budget.id, expectedVersion: selected.budgetVersion,
      limitMinutes: Number($('#job-budget-limit').value), limitAttempts: Number($('#job-budget-attempts').value),
      limitTokens: $('#job-budget-tokens').value.trim() ? Number($('#job-budget-tokens').value) : null,
      ...(budget.limitsEnabled === false ? { limitsEnabled: false } : {}),
      resume: budget.state === 'paused' });
    selected.budgetDirty = false; feedback.textContent = budget.state === 'paused' ? 'Resume accepted.' : 'Time limit saved.';
  } catch (error) { feedback.textContent = error.message; }
  finally {
    selected.budgetPending = false;
    if (viewedJob === selected) { feedback.hidden = false; renderJobDetails(); }
  }
};
for (const [id, action] of [['#job-recovery-start', 'start'], ['#job-recovery-return', 'return']]) $(id).onclick = async () => {
  const selected = viewedJob;
  if (!selected || selected.reconciling) return;
  selected.reconciling = true; renderJobDetails();
  try { await api.reconcileJob({ jobId: selected.id, action }); }
  catch (error) { notify(error); }
  finally { selected.reconciling = false; if (viewedJob === selected) renderJobDetails(); }
};
$('#job-update-form').onsubmit = async event => {
  event.preventDefault();
  if (!viewedJob || !$('#job-update-text').value.trim()) return;
  const selected = viewedJob;
  selected.amendmentId ||= crypto.randomUUID();
  selected.pending = true; selected.sentAmendmentId = selected.amendmentId;
  renderJobDetails();
  try {
    const result = await api.reviseJob({ jobId: selected.id, expectedRevision: selected.revision,
      amendmentId: selected.amendmentId, text: $('#job-update-text').value });
    if (viewedJob !== selected) { if (jobDraft?.id === selected.id) jobDraft = null; return; }
    selected.revision = result.revision; selected.amendmentId = null;
    $('#job-update-text').value = '';
    $('#job-update-feedback').textContent = result.status === 'applied' ? 'Applied to the assignment.' : 'Received. Waiting for provider acceptance.';
    $('#job-update-feedback').hidden = false;
  } catch (error) { notify(error); }
  finally { selected.pending = false; if (viewedJob === selected) renderJobDetails(); }
};
document.querySelectorAll('[data-prompt]').forEach(button => { button.onclick = () => { $('#prompt').value = button.dataset.prompt; $('#prompt').focus(); updatePreview(); }; });
document.addEventListener('click', event => {
  const link = event.target.closest('a');
  if (!link) return;
  event.preventDefault();
  // A picture a reply shows opens in the viewer, which has Open file.
  const picture = link.classList.contains('linked-image') && link.querySelector('img');
  if (picture?.src) return viewImage(picture);
  const target = linkTarget(link.dataset.path);
  if (target) api.openFile(target).catch(notify);
  else if (/^https?:\/\//i.test(link.href)) api.openLink(link.href).catch(notify);
});
let lastStopEscape = { at: 0, agent: null, session: null };
document.addEventListener('keydown', event => {
  if (event.defaultPrevented) { lastStopEscape.at = 0; return; }
  const openDialogs = [...document.querySelectorAll('dialog[open]')];
  const blockingDialog = openDialogs.some(d => d.id !== 'browser-dialog') || !!document.querySelector('dialog:modal');
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'n' && !blockingDialog) {
    if ($('#browser-dialog').open) closeBrowser();
    event.preventDefault(); editAgent();
  }
  if (event.key !== 'Escape') { lastStopEscape.at = 0; return; }
  if (event.repeat || !(state?.busy === selectedId || current()?.groupTurn) || document.querySelector('dialog[open]')) {
    if (!event.repeat) lastStopEscape.at = 0;
    return;
  }
  const now = Date.now();
  const sameChat = lastStopEscape.agent === selectedAgent && lastStopEscape.session === selectedId;
  if (sameChat && now - lastStopEscape.at < 500) {
    lastStopEscape = { at: 0, agent: null, session: null };
    stopBot(selectedId).catch(notify);
  } else {
    lastStopEscape = { at: now, agent: selectedAgent, session: selectedId };
  }
});
// Ctrl+F finds text in the shown chat. Matches are painted with the CSS Highlight API, so the rendered messages are not
// changed. ponytail: a match must sit inside one text node; words split by inline formatting are not found.
const CHAT_FIND_STREAM_THROTTLE_MS = 200;
const chatFind = { ranges: [], index: -1, frame: 0, timer: 0, lastStreamAt: -Infinity };
const findObserver = new MutationObserver(() => {
  const streaming = !!(selectedId && (state?.busy === selectedId || current()?.groupTurn));
  if (!streaming) {
    clearTimeout(chatFind.timer); chatFind.timer = 0;
    cancelAnimationFrame(chatFind.frame);
    chatFind.frame = requestAnimationFrame(() => { chatFind.frame = 0; runChatFind(true); });
    return;
  }
  if (chatFind.timer) return;
  const elapsed = performance.now() - chatFind.lastStreamAt;
  const delay = elapsed >= CHAT_FIND_STREAM_THROTTLE_MS ? 0 : CHAT_FIND_STREAM_THROTTLE_MS - elapsed;
  chatFind.timer = setTimeout(() => {
    chatFind.timer = 0;
    cancelAnimationFrame(chatFind.frame);
    chatFind.frame = requestAnimationFrame(() => {
      chatFind.frame = 0;
      chatFind.lastStreamAt = performance.now();
      runChatFind(true);
    });
  }, delay);
});
function runChatFind(keep = false, scroll = !keep) {
  const needle = $('#chat-find-input').value.toLowerCase();
  if (needle) ensureAllMessagesRendered();
  const ranges = [];
  if (needle) {
    const walker = document.createTreeWalker($('#messages'), NodeFilter.SHOW_TEXT);
    for (let node; (node = walker.nextNode());) {
      if (node.parentElement.closest('[hidden], script, style')) continue;
      const text = node.data.toLowerCase();
      for (let at = text.indexOf(needle); at !== -1; at = text.indexOf(needle, at + needle.length)) {
        const range = new Range(); range.setStart(node, at); range.setEnd(node, at + needle.length); ranges.push(range);
      }
    }
  }
  chatFind.ranges = ranges;
  chatFind.index = !ranges.length ? -1 : keep ? Math.min(Math.max(chatFind.index, 0), ranges.length - 1) : 0;
  showChatFindMatch(scroll);
}
function showChatFindMatch(scroll) {
  const { ranges, index } = chatFind;
  CSS.highlights.set('chat-find', new Highlight(...ranges));
  CSS.highlights.set('chat-find-current', new Highlight(...(index >= 0 ? [ranges[index]] : [])));
  $('#chat-find-count').textContent = !$('#chat-find-input').value ? '' : ranges.length ? `${index + 1} of ${ranges.length}` : 'No results';
  $('#chat-find-input').classList.toggle('no-results', !!$('#chat-find-input').value && !ranges.length);
  if (!scroll || index < 0) return;
  const range = ranges[index];
  for (let details = range.startContainer.parentElement.closest('details:not([open])'); details; details = details.parentElement.closest('details:not([open])'))
    details.open = true;
  const chat = $('#conversation'), view = chat.getBoundingClientRect();
  const msg = range.startContainer.parentElement?.closest('.message');
  if (msg) {
    const msgBox = msg.getBoundingClientRect();
    if (msgBox.bottom < view.top || msgBox.top > view.bottom) {
      chatFollowing = false;
      msg.scrollIntoView({ block: 'center', behavior: 'instant' });
    }
  }
  const box = range.getBoundingClientRect();
  if (box.top < view.top + 40 || box.bottom > view.bottom - 20) {
    chatFollowing = false;
    chat.scrollTo({ top: chat.scrollTop + box.top - view.top - chat.clientHeight / 2, behavior: 'instant' });
  }
}
function stepChatFind(delta) {
  if (!chatFind.ranges.length) return;
  chatFind.index = (chatFind.index + delta + chatFind.ranges.length) % chatFind.ranges.length;
  showChatFindMatch(true);
}
function openChatFind() {
  closeBrowser();
  $('#chat-find').hidden = false;
  ensureAllMessagesRendered();
  findObserver.observe($('#messages'), { childList: true, subtree: true, characterData: true });
  $('#chat-find-input').focus(); $('#chat-find-input').select();
  runChatFind(true, true);
}
function closeChatFind() {
  $('#chat-find').hidden = true;
  findObserver.disconnect(); clearTimeout(chatFind.timer); chatFind.timer = 0;
  cancelAnimationFrame(chatFind.frame); chatFind.frame = 0;
  CSS.highlights.delete('chat-find'); CSS.highlights.delete('chat-find-current');
  chatFind.ranges = []; chatFind.index = -1;
  $('#prompt').focus();
}
$('#chat-find-input').addEventListener('input', () => runChatFind());
$('#chat-find-input').addEventListener('keydown', event => {
  if (event.key === 'Enter') { event.preventDefault(); stepChatFind(event.shiftKey ? -1 : 1); }
  else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); closeChatFind(); }
});
$('#chat-find-next').onclick = () => stepChatFind(1);
$('#chat-find-prev').onclick = () => stepChatFind(-1);
$('#chat-find-close').onclick = closeChatFind;
document.addEventListener('keydown', event => {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.key.toLowerCase() !== 'f' || document.querySelector('dialog:modal')) return;
  if ($('#browser-dialog').open && (isInsideBrowserDialog(event.target) || isInsideBrowserDialog(document.activeElement))) {
    event.preventDefault();
    const filter = $('#browser-filter');
    if (filter && !$('#browser-dialog').classList.contains('browser-empty-mode')) {
      filter.focus();
      filter.select?.();
    }
    return;
  }
  event.preventDefault(); openChatFind();
});
api.onState(applyState);
// The tray menu's Settings and Bots entries.
api.onTray?.(request => {
  if (request?.action === 'settings') $('#settings').onclick();
  else if (request?.action === 'bot' && state?.agents?.some(agent => agent.id === request.id)) selectAgent(request.id).catch(notify);
});
// This page holds nothing yet, so the window asks for every chat; a browser's event stream starts with them.
api.bootstrap(!api.remote).then(applyState).catch(notify);



function renderProviders() {
  const accounts = $('#provider-accounts');
  const list = $('#provider-model-list');
  if (!accounts || !list) return;
  accounts.replaceChildren();
  list.replaceChildren();

  const addAccount = ({ id, label, connected, installed, detail, connect, disconnect }) => {
    const row = element('div', 'provider-account-row');
    row.dataset.connectionProvider = id; row.dataset.installed = String(installed);
    const plug = document.createElement('button');
    plug.type = 'button';
    plug.className = `provider-plug ${connected ? 'connected' : 'disconnected'}`;
    plug.disabled = !!(state.anyAgentBusy || state.busy) || installed === false;
    plug.title = connected ? 'Connected — click to disconnect' : 'Not connected — click to connect';
    plug.setAttribute('aria-label', connected ? `Disconnect ${label}` : `Connect ${label}`);
    plug.innerHTML = PROVIDER_PLUG_ICON;
    plug.onclick = async () => {
      $('#provider-status').textContent = connected ? `Disconnecting ${label}…` : `Connecting ${label}…`;
      try {
        if (connected) applyState(await withProviderAction(id, 'Disconnecting…', disconnect));
        else {
          const result = await withProviderAction(id, 'Connecting…', connect);
          if (result && result !== state) applyState(result);
        }
        $('#provider-status').textContent = '';
        renderProviders();
        if (!connected) loadDiscoveredModels(id).catch(() => {});
      } catch (e) { showProviderError(e.message); }
    };
    const text = element('div', 'provider-account-text');
    text.append(element('strong', '', label), element('span', 'provider-detail', detail ? ` · ${detail}` : ''));
    const limit = limitLine(id);
    if (limit) text.append(element('small', 'provider-usage limited', limit));
    row.append(plug, text);
    // Shown only when the CLI is missing, or installed with a newer official release.
    // The Hub's controller checks for updates; a selected worker's state has none, so read the fleet state.
    const update = installed && fleetState?.cliUpdates?.[id];
    if (installed === false || update) {
      const install = element('button', 'provider-install', update ? 'Update' : 'Install');
      install.type = 'button';
      if (update)
        install.title = `${update.installed} → ${update.latest}`;
      install.disabled = !!(state.anyAgentBusy || state.busy);
      install.onclick = async () => {
        install.disabled = true;
        // Several installs can run at once and share this line; each clears only its own message.
        const progress = `${update ? 'Updating' : 'Installing'} ${label}…`;
        $('#provider-status').textContent = progress;
        try {
          applyState(await withProviderAction(id, update ? 'Updating…' : 'Installing…', () => api.installProvider(id)));
          if ($('#provider-status').textContent === progress)
            $('#provider-status').textContent = '';
          renderProviders();
        } catch (e) { showProviderError(e.message); install.disabled = false; }
      };
      row.append(install);
    }
    accounts.append(row);
  };

  addAccount({
    id: 'codex',
    label: 'Codex CLI',
    connected: !!state.account,
    installed: state.codex?.installed,
    detail: state.account ? (chatgptDetail(state.account) || 'connected')
      : state.codex?.installed === false ? 'not installed' : state.codex?.installed && !state.codex.connected ? 'Codex not running · restart the app'
        : state.codex?.signedIn ? KEPT_SIGNED_IN : 'not connected',
    connect: () => api.connectChatGPT(),
    disconnect: () => api.logoutChatGPT(),
  });
  addAccount({
    id: 'claude-cli',
    label: 'Claude CLI',
    connected: claudeInUse(),
    installed: state.claude?.installed,
    detail: claudeInUse() ? claudeDetail(state.claude) : state.claude?.loggedIn ? KEPT_SIGNED_IN : (state.claude?.installed === false ? 'not installed' : 'not connected'),
    connect: () => api.claudeLogin(),
    disconnect: () => api.claudeLogout(),
  });
  addAccount({
    id: 'cursor-cli',
    label: 'Cursor CLI',
    connected: cursorInUse(),
    installed: state.cursor?.installed,
    detail: cursorInUse()
      ? (state.cursor.email || state.cursor.identity || 'CLI connected')
      : state.cursor?.loggedIn ? KEPT_SIGNED_IN : (state.cursor?.installed === false ? 'not installed' : 'not connected'),
    connect: () => api.cursorLogin(),
    disconnect: () => api.cursorLogout(),
  });

  for (const [id, native] of Object.entries(state.nativeCLIs || {})) addAccount({
    id, label: native.label, connected: !!native.loggedIn && native.enabled !== false, installed: native.installed,
    detail: native.loggedIn ? native.enabled !== false ? `${native.account || 'Connected'}${native.version ? ' · ' + native.version : ''}` : KEPT_SIGNED_IN
      : native.installed ? 'Installed · connect native sign-in' : 'not installed',
    connect: () => api.nativeProviderAction(id, 'connect'), disconnect: () => api.nativeProviderAction(id, 'disconnect'),
  });
  renderApiProviders();
  const catalog = state.providerCatalog || [];
  const groups = [
    { id: 'codex', title: 'Codex CLI / ChatGPT', models: catalog.filter(m => !m.provider || m.provider === 'codex'), gated: !state.account },
    { id: 'claude-cli', title: 'Claude CLI', models: catalog.filter(m => m.provider === 'claude-cli'), gated: !claudeInUse() },
    // A model's "Fast off" entry is enabled with the model, so it has no toggle of its own.
    { id: 'cursor-cli', title: 'Cursor CLI', models: catalog.filter(m => m.provider === 'cursor-cli' && !m.fastOff), gated: !cursorInUse(), discover: true },
    ...Object.entries(state.nativeCLIs || {}).map(([id, native]) => ({ id, title: native.label,
      models: catalog.filter(model => model.provider === id), gated: !native.loggedIn || native.enabled === false })),
    // API providers run in Harness's own agent loop; their models come from the endpoint's /models list.
    ...(state.providers || []).map(p => ({ id: p.id, title: p.name, models: catalog.filter(m => m.provider === p.id), gated: !p.enabled, discover: true, api: true })),
  ];

  for (const group of groups) {
    // Each provider's models start collapsed under its name; one you open stays open while the list re-renders.
    const section = element('details', 'provider-model-section');
    section.open = openModelGroups.has(group.id);
    section.ontoggle = () => {
      if (section.open)
        openModelGroups.add(group.id);
      else
        openModelGroups.delete(group.id);
    };
    section.append(element('summary', 'provider-model-group', group.title));
    list.append(section);
    if (group.gated) {
      section.append(element('p', 'muted', 'Connect this provider to enable its models.'));
      continue;
    }
    if (group.id === 'claude-cli' && !group.models.length) {
      section.append(element('p', 'muted', state.claude?.modelsError || 'No Claude models returned. Click Renew to retry.'));
    }
    if (group.discover) {
      const discovered = discoveredModels.get(group.id) || [];
      // Enabled entries may hold Cursor's older variant ID (grok-4.7[effort=high,…]); list them under the base model.
      const baseName = id => String(id).split('[')[0];
      const discoveredIds = new Set(discovered.map(d => d.id));
      const enabledByModel = new Map(group.models.map(m => [discoveredIds.has(baseName(m.model)) ? baseName(m.model) : m.model, m]));
      const ids = new Set([...discovered.map(d => d.id), ...enabledByModel.keys()]);
      // Always load Cursor's full model list, not only when nothing is enabled yet; enabled models show meanwhile.
      // A failed fetch shows its error in the group and waits for Renew instead of retrying on every redraw.
      if (!discoveredModels.has(group.id) && !modelFetches.has(group.id) && !modelFetchErrors.has(group.id)) {
        loadDiscoveredModels(group.id).then(() => renderProviders()).catch(e => {
          modelFetchErrors.set(group.id, String(e.message || e).replace(/^Error invoking remote method '[^']+': Error: /, ''));
          renderProviders();
        });
      }
      if (modelFetchErrors.has(group.id)) section.append(element('p', 'turn-error', modelFetchErrors.get(group.id)));
      else if (!discoveredModels.has(group.id)) {
        const fetching = element('p', 'muted provider-loading');
        fetching.append(spinner(), document.createTextNode(`Fetching ${group.title} models…`));
        section.append(fetching);
      }
      else if (!ids.size) section.append(element('p', 'muted', 'No models returned.'));
      for (const modelId of [...ids].sort()) {
        const existing = enabledByModel.get(modelId);
        const labelText = discovered.find(d => d.id === modelId)?.label || existing?.modelLabel || existing?.label || modelId;
        appendModelToggle(section, {
          checked: !!(existing && existing.enabled !== false),
          label: `${labelText} · ${group.title}`,
          onChange: async checked => {
            if (existing) applyState(await api.providerSettings({ action: 'toggle', id: existing.id, enabled: checked }));
            else if (checked) applyState(await api.providerSettings({ action: 'enableDiscovered', provider: group.id, model: modelId, label: labelText }));
            else return;
            renderProviders();
          },
        });
      }
      continue;
    }
    if (group.id === 'codex') {
      const byModel = new Map();
      for (const entry of group.models) {
        const row = byModel.get(entry.model) || { model: entry.model, enabled: entry.enabled !== false, efforts: [] };
        if (entry.effort && !row.efforts.includes(entry.effort)) row.efforts.push(entry.effort);
        row.enabled = entry.enabled !== false;
        byModel.set(entry.model, row);
      }
      for (const row of byModel.values()) {
        const efforts = row.efforts.length ? row.efforts.join('/') : 'default';
        appendModelToggle(section, {
          checked: row.enabled,
          label: `${row.model} · ${efforts}`,
          onChange: async checked => {
            applyState(await api.providerSettings({ action: 'toggleCodexModel', model: row.model, enabled: checked }));
            renderProviders();
          },
        });
      }
      continue;
    }
    if (group.id === 'claude-cli') {
      // Like Codex: one toggle per model; the router picks among its efforts.
      const byModel = new Map();
      for (const entry of group.models) {
        const key = entry.baseId || entry.id;
        const row = byModel.get(key) || { id: key, model: entry.model, enabled: entry.enabled !== false, efforts: [] };
        if (entry.effort && !row.efforts.includes(entry.effort)) row.efforts.push(entry.effort);
        byModel.set(key, row);
      }
      for (const row of byModel.values()) {
        appendModelToggle(section, {
          checked: row.enabled,
          label: `${row.model} · ${row.efforts.length ? row.efforts.join('/') : 'default'}`,
          onChange: async checked => {
            applyState(await api.providerSettings({ action: 'toggle', id: row.id, enabled: checked }));
            renderProviders();
          },
        });
      }
      continue;
    }
    for (const model of group.models) {
      appendModelToggle(section, {
        checked: model.enabled !== false,
        label: `${model.label} · ${group.title}`,
        onChange: async checked => {
          applyState(await api.providerSettings({ action: 'toggle', id: model.id, enabled: checked }));
          renderProviders();
        },
      });
    }
  }

  renderProviderConnections();
}

const openModelGroups = new Set();
const discoveredModels = new Map();
const modelFetches = new Map();
const modelFetchErrors = new Map();
let renewingModels = false;
function renderModelFetching() {
  const fetching = renewingModels || modelFetches.size > 0;
  $('#models-loading').hidden = !fetching;
  $('#provider-model-list').setAttribute('aria-busy', String(fetching));
  $('#renew-models').disabled = fetching || !!state?.busy;
  renderProviderConnections();
}
function loadDiscoveredModels(providerId) {
  if (modelFetches.has(providerId)) return modelFetches.get(providerId);
  const pending = Promise.resolve().then(() => api.providerModels(providerId)).then(models => {
    discoveredModels.set(providerId, models.map(m => typeof m === 'string' ? { id: m, label: m } : m));
    modelFetchErrors.delete(providerId);
    return discoveredModels.get(providerId);
  }).finally(() => { modelFetches.delete(providerId); renderModelFetching(); });
  modelFetches.set(providerId, pending);
  renderModelFetching();
  return pending;
}

$('#renew-models').onclick = async () => {
  if (renewingModels || modelFetches.size) return;
  renewingModels = true;
  renderModelFetching();
  $('#provider-status').textContent = 'Refreshing models…';
  try {
    discoveredModels.delete('cursor-cli');
    modelFetchErrors.clear();
    const next = await api.renewModels();
    applyState(next);
    if (cursorInUse()) await loadDiscoveredModels('cursor-cli');
    renderProviders();
    $('#provider-status').textContent = next.modelRefreshNote || 'Models refreshed.';
  } catch (e) {
    showProviderError(e.message);
  } finally {
    renewingModels = false;
    renderModelFetching();
  }
};

function appendModelToggle(parent, { checked, label, onChange }) {
  const row = element('label', 'provider-model-row');
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = checked;
  input.disabled = !!state.busy;
  input.onchange = async () => {
    try { await onChange(input.checked); }
    catch (e) { input.checked = !input.checked; notify(e); }
  };
  row.append(input, document.createTextNode(label));
  parent.append(row);
}

// The tabs share one scrolling body; each keeps its own place in it.
const settingsScroll = {};
document.querySelectorAll('.settings-tab').forEach(tab => {
  tab.addEventListener('keydown', event => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const tabs = [...document.querySelectorAll('.settings-tab')];
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[event.key];
    if (!step) return;
    event.preventDefault();
    const next = tabs[(tabs.indexOf(tab) + step + tabs.length) % tabs.length];
    next.focus(); next.click();
  });
  tab.onclick = () => {
    const name = tab.dataset.tab;
    const body = $('.settings-body');
    settingsScroll[$('.settings-tab.active').dataset.tab] = body.scrollTop;
    document.querySelectorAll('.settings-tab').forEach(t => {
      const on = t.dataset.tab === name;
      t.classList.toggle('active', on);
      t.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    $('#panel-general').hidden = name !== 'general';
    $('#panel-browser').hidden = name !== 'browser';
    $('#panel-tools').hidden = name !== 'tools';
    $('#panel-providers').hidden = name !== 'providers';
    $('#panel-connectors').hidden = name !== 'connectors';
    $('#panel-checks').hidden = name !== 'checks';
    $('#panel-about').hidden = name !== 'about';
    if (name === 'connectors') HarnessConnectors.show();
    if (name === 'checks') renderChecks();
    if (name === 'providers') {
      renderProviders();
      if (cursorInUse()) loadDiscoveredModels('cursor-cli').then(() => renderProviders()).catch(e => { showProviderError(e.message); });
    }
    body.scrollTop = settingsScroll[name] || 0;
  };
});

// A link to a setting kept in another tab: opens that tab with the setting's row at the top, focuses it and outlines
// the row briefly.
document.querySelectorAll('#settings-dialog [data-setting]').forEach(link => {
  link.onclick = event => {
    event.preventDefault();
    const control = document.getElementById(link.dataset.setting);
    const row = control.closest('label') || control;
    $(`#tab-${control.closest('.settings-panel').id.replace('panel-', '')}`).click();

    // Removed and re-added so a second click replays the outline.
    row.classList.remove('setting-flash');
    void row.offsetWidth;
    row.classList.add('setting-flash');
    clearTimeout(row.flashTimer);
    row.flashTimer = setTimeout(() => row.classList.remove('setting-flash'), 1600);

    row.scrollIntoView({ block: 'start' });
    control.focus({ preventScroll: true });
  };
});

function splitCommand(text) {
  const args = [];
  for (const match of String(text).matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) args.push(match[1] ?? match[2] ?? match[3]);
  return args;
}

function checkRow(check = {}) {
  const row = document.createElement('div');
  row.className = 'check-row';
  const name = document.createElement('input');
  name.className = 'check-name';
  name.placeholder = 'Name';
  name.value = check.name || '';
  name.maxLength = 80;
  const command = document.createElement('input');
  command.className = 'check-command';
  command.placeholder = 'Command';
  command.value = (check.argv || []).map(part => /\s/.test(part) ? `"${part}"` : part).join(' ');
  const kind = document.createElement('select');
  kind.className = 'check-kind'; kind.setAttribute('aria-label', 'Check purpose');
  for (const [value, text] of [['test', 'Test'], ['build', 'Build'], ['launch', 'Launch'], ['gameplay', 'Gameplay']]) {
    const option = document.createElement('option'); option.value = value; option.textContent = text; kind.append(option);
  }
  kind.value = check.kind || 'test';
  const timeout = document.createElement('input');
  timeout.className = 'check-timeout';
  timeout.type = 'number';
  timeout.min = '1';
  timeout.max = '1800';
  timeout.value = String(Math.round((check.timeoutMs || 120000) / 1000));
  timeout.setAttribute('aria-label', 'Timeout seconds');
  const readOnly = document.createElement('label');
  const box = document.createElement('input');
  box.className = 'check-readonly';
  box.type = 'checkbox';
  box.checked = check.readOnlySafe === true;
  readOnly.append(box, document.createTextNode(' Read-only'));
  const remove = document.createElement('button');
  remove.type = 'button';
  remove.textContent = 'Remove';
  remove.onclick = () => { row.remove(); markChecksDirty(); saveChecks().catch(() => {}); };
  const field = (text, input, className) => {
    const label = document.createElement('label');
    label.className = className;
    label.append(document.createTextNode(text), input);
    return label;
  };
  readOnly.className = 'check-readonly-label';
  row.append(field('Name', name, 'check-name-field'), field('Verifies', kind, 'check-kind-field'), field('Command', command, 'check-command-field'),
    field('Timeout (s)', timeout, 'check-timeout-field'), readOnly, remove);
  return row;
}

let checksDirty = false, checksRevision = 0, checksWorkspace = null;
function markChecksDirty() { checksDirty = true; checksRevision++; }
$('#checks-list').addEventListener('input', markChecksDirty);
$('#checks-list').addEventListener('change', () => { markChecksDirty(); saveChecks().catch(() => {}); });
function renderChecks() {
  if (checksDirty) return;
  const workspace = current()?.workspace || state.settings.workspace;
  const checks = state.settings.checks?.[workspace] || [];
  const list = $('#checks-list');
  list.replaceChildren(...checks.map(checkRow));
  checksWorkspace = workspace;
  $('#checks-workspace').textContent = workspace || 'No workspace selected';
  $('#checks-status').textContent = '';
  showPhasmaChecks(workspace);
}

// Built-in build, launch and gameplay checks, offered when the workspace is a Phasma game with its own Player build.
let phasmaChecks = [];
function showPhasmaChecks(workspace) {
  $('#checks-phasma').hidden = true;
  if (!workspace)
    return;

  api.phasmaGameChecks(workspace).then(checks => {
    const have = new Set((state.settings.checks?.[workspace] || []).map(check => check.argv.join('\n')));
    phasmaChecks = (checks || []).filter(check => !have.has(check.argv.join('\n')));
    $('#checks-phasma').hidden = checksWorkspace !== workspace || !phasmaChecks.length;
  }).catch(() => {});
}
$('#checks-phasma').onclick = () => {
  $('#checks-list').append(...phasmaChecks.map(checkRow));
  $('#checks-phasma').hidden = true;
  markChecksDirty();
  saveChecks().catch(() => {});
};

$('#checks-add').onclick = () => {
  const row = checkRow(); $('#checks-list').append(row); markChecksDirty();
  $('#checks-status').textContent = 'Enter a name and command. Changes save when you leave a field.';
  row.querySelector('.check-name').focus();
};
async function saveChecks() {
  const workspace = checksWorkspace, revision = checksRevision;
  const list = [...$('#checks-list').children].map(row => ({
    name: row.querySelector('.check-name').value.trim(),
    argv: splitCommand(row.querySelector('.check-command').value),
    cwd: workspace,
    timeoutMs: Number(row.querySelector('.check-timeout').value) * 1000,
    readOnlySafe: row.querySelector('.check-readonly').checked,
    ...(row.querySelector('.check-kind').value !== 'test' ? { kind: row.querySelector('.check-kind').value } : {}),
  }));
  $('#checks-status').textContent = 'Saving…';
  try {
    const saved = await queueSettingsWrite(() => api.checks(workspace, list));
    state.settings.checks = { ...(state.settings.checks || {}), [workspace]: saved };
    if (checksRevision === revision) { checksDirty = false; $('#checks-status').textContent = ''; showSaved($('#settings-dialog')); }
  } catch (error) {
    $('#checks-status').textContent = 'Not saved: ' + String(error.message || error).replace(/^Error invoking remote method '[^']+': Error: /, '');
    throw error;
  }
}
