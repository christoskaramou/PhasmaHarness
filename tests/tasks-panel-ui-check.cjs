// Run with: electron tests/tasks-panel-ui-check.cjs (isolated desktop renderer, no provider calls).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow, ipcMain } = require('electron');
const { Controller } = require('../src/controller.cjs');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-tasks-'));
const output = path.resolve(__dirname, '../.scratch');
fs.mkdirSync(output, { recursive: true });
app.setPath('userData', directory);
app.disableHardwareAcceleration();
const timeout = setTimeout(() => { console.error('Tasks panel check timed out'); app.exit(1); }, 90000);

const MODEL = 'claude-cli:claude-haiku-5-5:low';
const at = Date.now() - 60 * 60000;
const entry = (id, state, title, more = {}) => ({ id, title, state, source: 'secondary', createdAt: at, updatedAt: at, ...more });
const UNSAFE = 'Rename <img src=x onerror="window.injected = true"> safely';
const taskList = () => [
  entry('ship', 'done', 'Write down what the panel shows', { updatedAt: at + 1000, agentId: 'main', agentName: 'Hub' }),
  entry('panel', 'doing', 'Build the Tasks panel beside the bot list, with a button at the top right, in the light and dark looks, on phones and in narrow windows', { agentId: 'ui', agentName: 'Tasks Panel UI' }),
  entry('name', 'needs-you', 'Choose whether finished tasks are cleared after a week', { agentId: 'main', agentName: 'Hub' }),
  entry('mine', 'todo', 'Check the panel on my phone', { source: 'user' }),
  entry('unsafe', 'todo', UNSAFE),
  entry('backend', 'doing', 'Save each chat’s task list and send its changes to the window', { source: 'user', agentId: 'backend', agentName: 'Old backend name' }),
  entry('gone', 'done', 'Find where the header buttons are made', { updatedAt: at + 2000, agentId: 'deleted-bot', agentName: 'Code Scout' }),
];

app.whenReady().then(async () => {
  // Hub and one bot, each a real Controller; the sub-bots only have work.
  const hub = new Controller(path.join(directory, 'hub.json'), directory);
  const bot = new Controller(path.join(directory, 'bot.json'), directory);
  const chats = {};
  for (const [name, controller] of Object.entries({ hub, bot })) {
    controller.data.settings.secondaryModel = MODEL;
    controller.connection = 'ready'; // the Edit dialogs lock their model lists while a provider connects
    chats[name] = controller.create(directory, 'read-only');
    controller.data.conversationId = chats[name].id;
  }
  chats.hub.taskList = taskList();
  const agents = [
    { id: 'main', name: 'Hub' }, { id: 'bot', name: 'PhasmaHarness', mode: 'auto', access: 'read-only' },
    { id: 'ui', name: 'Tasks Panel UI', createdBy: 'main' }, { id: 'backend', name: 'Tasks Backend', createdBy: 'main' },
    { id: 'tests', name: 'Test Writer', createdBy: 'main' },
  ];
  const job = (id, state, title) => ({ id, title, task: title, state, source: chats.hub.id, owner: chats.hub.id, access: 'read-only', revision: 1 });
  const work = {
    ui: { delegation: job('job-ui', 'running', 'Build the Tasks panel') },
    backend: { delegation: job('job-backend-1', 'running', 'Read the state code'), delegationQueue: [job('job-backend-2', 'queued', 'Save the task list')] },
    tests: { delegation: job('job-tests', 'running', 'Write the regression tests for the task list') },
  };
  const fleet = () => {
    const main = hub.snapshot();
    const worker = id => ({ ...bot.snapshot(), busy: null, conversationId: `${id}-chat`, requests: [], sessions: work[id]
      ? [{ ...bot.snapshot().sessions[0], id: `${id}-chat`, items: [], taskList: [entry(`${id}-task`, 'todo', 'A sub-bot’s task')], ...work[id] }] : [] });
    const workers = Object.fromEntries(['ui', 'backend', 'tests'].filter(id => agents.some(agent => agent.id === id)).map(id => [id, worker(id)]));
    return structuredClone({ ...main, agents, anyAgentBusy: false,
      agentStates: { main, bot: bot.snapshot(), ...Object.fromEntries(Object.entries(workers).map(([id, state]) => [id, { ...state, sessions: [], conversationId: null }])) },
      executionStates: workers });
  };
  ipcMain.handle('bootstrap', () => fleet());
  ipcMain.handle('load', () => fleet());
  ipcMain.handle('routineList', () => []);
  for (const name of ['replySuggestion', 'setAppearance']) ipcMain.handle(name, () => null);
  ipcMain.handle('updateStatus', () => ({ status: 'idle' }));
  ipcMain.handle('voiceInfo', () => ({ available: false }));
  ipcMain.handle('speechInfo', () => ({ supported: false, voices: [] }));
  ipcMain.handle('voiceLiveStatus', () => ({ setting: 'local', keys: {}, voices: {} }));
  ipcMain.handle('browseWorkspace', () => ({ available: true, entries: [] }));
  ipcMain.handle('preview', (_event, id, text, mode) => hub.preview(id, text, mode));
  const edits = [];
  let failEdit = null, holdEdit = null;
  ipcMain.handle('editTasks', async (_event, id, change) => {
    edits.push([id, change]);
    if (holdEdit) await holdEdit;
    if (failEdit) throw new Error(failEdit);
    return [hub, bot].find(controller => controller.data.sessions.some(session => session.id === id)).editTasks(id, change);
  });

  const window = new BrowserWindow({ show: false, width: 1400, height: 860, useContentSize: true,
    ...(process.platform === 'win32' ? { titleBarStyle: 'hidden', titleBarOverlay: { height: 40 } } : {}),
    webPreferences: { preload: path.resolve(__dirname, '../src/preload.cjs'), backgroundThrottling: false, offscreen: true } });
  const problems = [];
  window.webContents.on('console-message', event => { if (event.level === 'error') problems.push(event.message); });
  const run = script => window.webContents.executeJavaScript(script);
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const frame = () => run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  const until = async (script, message) => {
    for (let i = 0; i < 100; i++) { if (await run(script)) return; await pause(30); }
    assert.fail(message);
  };
  const open = async () => {
    await window.loadFile(path.resolve(__dirname, '../ui/index.html'));
    await until('!!state && !!current()', 'the chat opens');
    window.webContents.setZoomFactor(1);
    await frame();
  };
  const push = async () => { window.webContents.send('state', fleet()); await pause(60); await frame(); };
  const resize = async (width, height = 860) => {
    window.setContentSize(width, height);
    await until(`innerWidth === ${width}`, `the window becomes ${width}px wide`);
    await frame();
  };
  const capture = async name => {
    await run('getSelection().removeAllRanges(); document.getAnimations().forEach(a => a.effect?.getTiming().iterations === Infinity || a.finish()); true');
    await frame(); await pause(150);
    try { fs.writeFileSync(path.join(output, `tasks-panel-${name}.png`), (await window.webContents.capturePage()).toPNG()); }
    catch (error) { if (!process.env.CI) throw error; console.log(`Screenshot skipped on CI: ${error.message}`); }
  };
  const press = async (keyCode, char = false) => {
    window.webContents.sendInputEvent({ type: 'keyDown', keyCode });
    if (char) window.webContents.sendInputEvent({ type: 'char', keyCode });
    window.webContents.sendInputEvent({ type: 'keyUp', keyCode });
    await pause(40);
  };
  const boxes = () => run(`(() => {
    const box = selector => { const { left, right, top, bottom, width } = $(selector).getBoundingClientRect(); return { left, right, top, bottom, width }; };
    return { panel: box('#tasks-panel'), heading: box('.tasks-heading'), header: box('main > header'), main: box('main'), bots: box('#agents-sidebar'), close: box('#tasks-close') };
  })()`);
  const sections = () => run(`[...document.querySelectorAll('#tasks-list .task-section')].map(section => [section.querySelector('h3').textContent,
    [...section.querySelectorAll('.task-title')].map(node => node.textContent)])`);
  const row = id => `$('#tasks-list [data-control="check"][data-id="${id}"]').closest('.task-row')`;
  const by = id => run(`${row(id)}.querySelector('.task-by')?.innerText.replace(/\\s+/g, ' ').trim() ?? null`);
  const click = selector => run(`(() => { const node = $('${selector}');
    node.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 })); node.focus(); node.click(); })()`);

  await open();
  assert.equal(await run('typeof window.router.editTasks'), 'function', 'src/preload.cjs offers editTasks');

  // The button, its place and the remembered choice.
  assert.deepEqual(await run(`[...document.querySelectorAll('.header-actions button')].map(b => b.id)`), ['browse-session', 'browse-files', 'browse-changes', 'browse-tasks']);
  const pressed = () => run(`[$('#tasks-panel').hidden, $('#browse-tasks').getAttribute('aria-pressed'), $('#browse-tasks').getAttribute('aria-controls'), $('#browse-tasks').classList.contains('active')]`);
  assert.deepEqual(await pressed(), [true, 'false', 'tasks-panel', false], 'closed by default');
  await click('#browse-tasks');
  assert.deepEqual(await pressed(), [false, 'true', 'tasks-panel', true]);
  await open();
  assert.deepEqual(await pressed(), [false, 'true', 'tasks-panel', true], 'an open panel is remembered');
  await click('#tasks-close');
  assert.deepEqual(await pressed(), [true, 'false', 'tasks-panel', false]);
  assert.equal(await run('document.activeElement.id'), 'browse-tasks', 'closing returns the focus to the button');
  await open();
  assert.equal((await pressed())[0], true, 'a closed panel is remembered');
  await click('#browse-tasks');

  // A column of its own at 1400px, right of the chat.
  let place = await boxes();
  assert.equal(place.panel.width, 280);
  assert.ok(place.main.left >= place.bots.right && place.panel.left >= place.main.right - 1 && place.panel.right === 1400, 'right of the chat, at the window edge');
  assert.ok(place.main.width >= 480, `the chat is ${place.main.width}px wide`);
  assert.deepEqual([place.heading.top, place.heading.bottom], [place.header.top, place.header.bottom], 'lines up with the chat header');
  assert.equal(await run(`getComputedStyle($('.tasks-heading')).webkitAppRegion + ' ' + getComputedStyle($('#tasks-close')).webkitAppRegion`), 'drag no-drag');
  const clear = await run(`(() => { const range = document.createRange(); range.selectNodeContents($('.tasks-heading h2')); const bar = navigator.windowControlsOverlay?.visible ? navigator.windowControlsOverlay.getTitlebarAreaRect().height : 0;
    return [range.getBoundingClientRect().top >= bar - 4, $('#tasks-close').getBoundingClientRect().top >= bar]; })()`);
  assert.deepEqual(clear, [true, true], 'the title and close button stay below the window buttons');

  // Both dividers: drag, Escape, keys, reset and the remembered width; the chat keeps its 480px.
  const key = (id, name, shiftKey = false) => run(`$('${id}').dispatchEvent(new KeyboardEvent('keydown', { key: '${name}', shiftKey: ${shiftKey}, bubbles: true, cancelable: true })); true`);
  const width = () => run(`$('#tasks-panel').getBoundingClientRect().width`);
  const savedWidth = () => run(`localStorage.getItem('tasksWidth')`);
  const drag = async (delta, cancel = false) => {
    const x = await run(`Math.round($('#tasks-resizer').getBoundingClientRect().left + 3)`);
    window.webContents.sendInputEvent({ type: 'mouseMove', x, y: 300 });
    window.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', x, y: 300, clickCount: 1 });
    window.webContents.sendInputEvent({ type: 'mouseMove', x: x + delta, y: 300 });
    await pause(60);
    const shown = await run(`[document.body.classList.contains('resizing-sidebar'), getComputedStyle($('#tasks-resizer'), '::after').backgroundColor !== 'rgba(0, 0, 0, 0)', getComputedStyle($('#sidebar-resizer'), '::after').backgroundColor !== 'rgba(0, 0, 0, 0)']`);
    if (cancel) await key('#tasks-resizer', 'Escape');
    window.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', x: x + delta, y: 300, clickCount: 1 });
    await until(`!document.body.classList.contains('resizing-sidebar')`, 'the drag ends');
    return shown;
  };
  assert.deepEqual(await drag(-90), [true, true, false], 'only the dragged divider lights up');
  assert.deepEqual([await width(), await savedWidth()], [370, '370'], 'dragging left makes it wider');
  assert.equal((await boxes()).panel.right, 1400);
  assert.deepEqual(await run(`['valuemin', 'valuemax', 'valuenow'].map(name => $('#tasks-resizer').getAttribute('aria-' + name))`), ['200', '520', '370']);
  await drag(60, true);
  assert.deepEqual([await width(), await savedWidth()], [370, '370'], 'Escape cancels a drag');
  await open();
  assert.equal(await width(), 370, 'the width is remembered');
  await key('#tasks-resizer', 'ArrowLeft'); assert.equal(await width(), 380);
  await key('#tasks-resizer', 'ArrowRight', true); assert.equal(await width(), 330);
  await key('#tasks-resizer', 'Home'); assert.equal(await width(), 200);
  await capture('smallest');
  await key('#tasks-resizer', 'End'); assert.equal(await width(), 520);
  await key('#sidebar-resizer', 'End');
  place = await boxes();
  assert.ok(place.main.width >= 480 && place.panel.width === 520, `the widest columns leave the chat ${place.main.width}px`);
  await resize(1200);
  place = await boxes();
  assert.ok(place.panel.left >= place.main.right - 1 && place.main.width >= 480 && place.panel.width < 520, 'a smaller window takes from the panel, not from the chat');
  await resize(1400);
  assert.deepEqual([await width(), await savedWidth()], [520, '520'], 'and gives it back');
  await run(`$('#sidebar-resizer').ondblclick(); $('#tasks-resizer').ondblclick(); true`);
  assert.deepEqual([await width(), await savedWidth()], [280, null], 'a double-click resets it');

  // Sections, order, counts, names and live work.
  const doing = taskList().filter(task => task.state === 'doing').map(task => task.title);
  assert.deepEqual(await sections(), [
    ['Working on 4', [...doing, 'Save the task list', 'Write the regression tests for the task list']],
    ['Needs you 1', ['Choose whether finished tasks are cleared after a week']],
    ['To do 2', ['Check the panel on my phone', UNSAFE]],
    ['Done 2', ['Find where the header buttons are made', 'Write down what the panel shows']],
  ]);
  assert.equal(await run(`!!window.injected || !!$('#tasks-list img')`), false, 'a title is never HTML');
  assert.equal(await run(`${row('panel')}.querySelector('.task-title').title`), doing[0]);
  assert.equal(await by('panel'), 'Tasks Panel UI · Running', 'the entry carries its job’s status');
  assert.equal(await by('backend'), 'You · Tasks Backend · Running', 'current name, running job; the queued one keeps its row');
  assert.equal(await by('gone'), 'Code Scout', 'a deleted bot keeps its saved name');
  assert.equal(await by('name'), 'Hub');
  assert.equal(await by('mine'), 'You');
  assert.equal(await by('unsafe'), null, 'nothing extra without a bot');
  assert.equal(await run(`$('#tasks-secondary').hidden`), true, 'no message with a Secondary model picked, available or not');
  agents.find(agent => agent.id === 'ui').name = 'Panel Builder'; await push();
  assert.equal(await by('panel'), 'Panel Builder · Running', 'a renamed bot shows its new name');
  agents.find(agent => agent.id === 'ui').name = 'Tasks Panel UI'; await push();
  assert.equal(await run(`document.querySelectorAll('#tasks-list .task-row.live input, #tasks-list .task-row.live .task-remove').length`), 0);
  for (const [selector, title] of [[`${row('backend')}.querySelector('button.task-bot')`, 'Read the state code'], [`$('#tasks-list .live[data-id="job-tests"]')`, 'Write the regression tests for the task list']]) {
    await run(`${selector}.click(); true`);
    assert.deepEqual(await run(`[$('#job-dialog').open, $('#job-details-log').textContent]`), [true, title]);
    assert.deepEqual(await run(`[$('main').getBoundingClientRect().width >= 480, $('main').getBoundingClientRect().right <= $('#job-dialog').getBoundingClientRect().left, getComputedStyle($('#tasks-panel')).display]`), [true, true, 'none'],
      'the Task details take the panel’s place beside the chat');
    await run(`$('#job-dialog').close(); true`);
    assert.equal(await width(), 280, 'the panel is back when they close');
  }

  // A long command joins by itself, without another state update.
  hub.busy = chats.hub.id;
  Object.assign(chats.hub, { turnId: 'turn' });
  chats.hub.items.push({ id: 'command', type: 'commandExecution', status: 'inProgress', processId: '7', turnId: 'turn', command: 'npm run smoke', createdAt: Date.now() - 4000 });
  await push();
  assert.equal((await sections())[0][0], 'Working on 4', 'a quick command is not listed');
  await pause(1300);
  assert.deepEqual((await sections())[0][1].at(-1), 'npm run smoke', 'a long command appears on time');

  // Escape in the input leaves the running turn alone.
  ipcMain.handle('stop', () => { throw new Error('stopped'); });
  await run(`$('#tasks-add').focus(); $('#toast').hidden = true; true`);
  await press('Escape'); await press('Escape'); await pause(100);
  assert.equal(await run(`$('#toast').hidden`), true, 'Escape in the input does not stop the turn');

  // A redraw keeps the typed text, the focus, the scroll position and the Done section's state.
  await resize(1400, 520);
  await window.webContents.insertText('half typed');
  await run(`$('#tasks-list summary').click(); $('#tasks-list').scrollTop = 60; true`);
  chats.hub.taskList[1].title += '.'; await push();
  assert.deepEqual(await run(`[$('#tasks-add').value, document.activeElement.id, $('#tasks-list').scrollTop, $('#tasks-list details').open]`), ['half typed', 'tasks-add', 60, false]);
  await run(`$('#tasks-list summary').click(); $('#tasks-list').scrollTop = 40; ${row('mine')}.querySelector('input').focus({ preventScroll: true }); true`);
  chats.hub.taskList[1].title = chats.hub.taskList[1].title.slice(0, -1); await push();
  assert.deepEqual(await run(`[document.activeElement.dataset.id, document.activeElement.dataset.control, $('#tasks-list').scrollTop, $('#tasks-list details').open]`), ['mine', 'check', 40, true]);
  assert.equal(await run(`(() => { const first = $('#tasks-list').firstChild; render(); render(); return first === $('#tasks-list').firstChild; })()`), true, 'unchanged data does not rebuild the list');
  // Text is kept per chat.
  await run(`selectAgent('bot')`); await frame();
  assert.deepEqual(await run(`[$('#tasks-add').value, $('#tasks-list').textContent]`), ['', 'No tasks yet.']);
  await run(`selectAgent('main')`); await frame();
  assert.equal(await run(`$('#tasks-add').value`), 'half typed');
  await resize(1400);

  // Edits send exactly what the contract says.
  const edited = async change => { await until(`tasksSaving.size === 0 && !$('#tasks-add').readOnly`, 'the change is saved'); assert.deepEqual(edits.splice(0), [[chats.hub.id, change]]); };
  let release; holdEdit = new Promise(resolve => { release = resolve; });
  await run(`${row('mine')}.querySelector('input').focus(); ${row('mine')}.querySelector('input').click(); true`);
  assert.deepEqual(await run(`[...${row('mine')}.querySelectorAll('input, button')].map(node => node.disabled)`), [true, true], 'a row waits for its save');
  release(); holdEdit = null;
  await edited({ tasks: [{ id: 'mine', state: 'done' }] });
  assert.equal(await run(`$('#tasks-list details .task-title').textContent`), 'Check the panel on my phone', 'the newest done entry comes first');
  assert.equal(await run('document.activeElement.dataset.id'), 'mine', 'the focus follows the ticked entry');
  await run(`${row('mine')}.querySelector('input').click(); true`);
  await edited({ tasks: [{ id: 'mine', state: 'todo' }] });
  failEdit = 'The disk is full';
  await run(`${row('mine')}.querySelector('input').click(); true`);
  await edited({ tasks: [{ id: 'mine', state: 'done' }] });
  assert.deepEqual(await run(`[${row('mine')}.querySelector('input').checked, $('#toast').textContent]`), [false, 'The disk is full'], 'a failed tick goes back');
  await run(`$('#tasks-add').value = ''; $('#tasks-add').focus(); true`);
  await window.webContents.insertText('  Add a screenshot to the README ');
  await press('Enter');
  await edited({ tasks: [{ title: 'Add a screenshot to the README', state: 'todo' }] });
  assert.equal(await run(`$('#tasks-add').value`), '  Add a screenshot to the README ', 'a failed add keeps the text');
  failEdit = null;
  await press('Enter');
  await edited({ tasks: [{ title: 'Add a screenshot to the README', state: 'todo' }] });
  assert.deepEqual(await run(`[$('#tasks-add').value, document.activeElement.id]`), ['', 'tasks-add']);
  assert.deepEqual((await sections())[2], ['To do 3', ['Check the panel on my phone', UNSAFE, 'Add a screenshot to the README']]);
  await press('Enter'); assert.deepEqual(edits, [], 'an empty line adds nothing');
  await run(`${row('unsafe')}.querySelector('.task-remove').click(); true`);
  await edited({ remove: ['unsafe'] });
  assert.equal((await sections())[2][0], 'To do 2');
  await run(`$('#toast').hidden = true; document.activeElement.blur(); true`);
  await push();

  // Beside the Session/Files/Changes dialog.
  await click('#browse-files'); await frame();
  const beside = await run(`(() => { const d = $('#browser-dialog').getBoundingClientRect(), p = $('#tasks-panel').getBoundingClientRect();
    const hit = document.elementFromPoint(p.left + 140, p.top + 200); return { open: $('#browser-dialog').open, clear: d.right <= p.left, fits: d.left >= 0, hit: !!hit.closest('#tasks-panel') }; })()`);
  assert.deepEqual(beside, { open: true, clear: true, fits: true, hit: true });
  await click('#tasks-add');
  assert.equal(await run(`$('#browser-dialog').open`), true, 'using the panel keeps the dialog');
  await click('#browse-tasks'); await click('#browse-tasks'); await frame();
  assert.deepEqual(await run(`[$('#browser-dialog').open, $('#browse-files').getAttribute('aria-pressed'), $('#tasks-panel').hidden]`), [true, 'true', false], 'the button works while the dialog is open');
  await run('closeBrowser(); document.activeElement.blur(); true');

  // The looks.
  const contrast = () => run(`(() => {
    const context = document.createElement('canvas').getContext('2d');
    const light = color => { context.fillStyle = color; context.fillRect(0, 0, 1, 1); const [r, g, b] = [...context.getImageData(0, 0, 1, 1).data].map(n => (n /= 255) <= .04045 ? n / 12.92 : ((n + .055) / 1.055) ** 2.4); return r * .2126 + g * .7152 + b * .0722; };
    const back = light(getComputedStyle($('#tasks-panel')).backgroundColor);
    return ['.task-title', '.task-row.done .task-title', '.task-by', '.task-section h3', '#tasks-secondary button', '#tasks-secondary span'].map(selector => {
      const front = light(getComputedStyle($('#tasks-panel').querySelector(selector)).color); return (Math.max(front, back) + .05) / (Math.min(front, back) + .05); });
  })()`);
  const look = async mode => { await run(`document.documentElement.dataset.appearance = '${mode}'; true`); await frame(); };
  for (const mode of ['light', 'dark']) {
    await look(mode);
    const ratios = await contrast();
    assert.ok(ratios.every(ratio => ratio >= 4.5), `${mode} text meets 4.5:1: ${ratios}`);
    await capture(mode);
  }

  // Narrow windows: over the chat's right side, between the header's buttons and the composer.
  await resize(900);
  place = await boxes();
  const composer = await run(`$('.composer-area').getBoundingClientRect().top`);
  assert.ok(place.panel.right === 900 && place.main.right === 900 && place.main.width >= 480, 'the panel lies over the chat');
  assert.deepEqual([place.panel.top, place.panel.bottom], [place.header.bottom, composer]);
  assert.equal(await run(`!!document.elementFromPoint(800, 300).closest('#tasks-panel')`), true);
  assert.deepEqual(await run(`['#browse-tasks', '#browse-changes', $('#send').hidden || !$('#send').getBoundingClientRect().width ? '#stop' : '#send'].map(id => { const r = $(id).getBoundingClientRect(); return !!document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2)?.closest(id); })`), [true, true, true], 'the header buttons and Send (Stop while a turn runs) stay in reach');
  await capture('narrow');
  await drag(-20);
  assert.equal(await width(), 300, 'it resizes over the chat too');
  await click('#browse-files'); await frame();
  assert.deepEqual(await run(`(() => { const d = $('#browser-dialog').getBoundingClientRect(), p = $('#tasks-panel').getBoundingClientRect(); return [d.right <= p.left, d.left >= 0, !$('#tasks-panel').hidden]; })()`), [true, true, true], 'the dialog fits beside it');
  await run('closeBrowser(); true');
  await resize(760);
  await click('#browse-files'); await click('#browse-tasks'); await click('#browse-tasks'); await frame();
  assert.deepEqual(await run(`[$('#browser-dialog').open, $('#browse-files').getAttribute('aria-pressed'), $('#tasks-panel').hidden]`), [false, 'false', false], 'without room for both the dialog gives way');
  await run(`$('#tasks-resizer').ondblclick(); true`);

  // Phones: the whole screen, never over the bot list.
  await resize(400, 800);
  await run(`document.body.classList.remove('phone-list'); true`); await frame();
  place = await boxes();
  assert.deepEqual(place.panel, { left: 0, right: 400, top: 0, bottom: 800, width: 400 });
  assert.equal(await run(`getComputedStyle($('#tasks-resizer')).display`), 'none', 'nothing to resize on a phone');
  await capture('phone');
  await run(`document.body.classList.add('phone-list'); true`);
  assert.equal(await run(`getComputedStyle($('#tasks-panel')).display`), 'none', 'not over the bot list');
  await run(`document.body.classList.remove('phone-list'); true`);
  await click('#tasks-close'); await frame();
  assert.deepEqual(await run(`[$('#tasks-panel').hidden, getComputedStyle($('main')).visibility, $('main').getBoundingClientRect().width, document.body.classList.contains('phone-list')]`), [true, 'visible', 400, false], 'closing returns to the chat');
  assert.equal(await run(`$('#browse-session').getBoundingClientRect().left >= 0 && $('#browse-tasks').getBoundingClientRect().right <= 400`), true, 'the header buttons fit a phone');
  await resize(1400);
  await click('#browse-tasks');

  // The Secondary model message, for Hub and for a bot.
  for (const [id, controller, dialog, select] of [['main', hub, '#hub-dialog', 'hub-secondary'], ['bot', bot, '#agent-dialog', 'agent-secondary']]) {
    await run(`selectAgent('${id}')`);
    assert.equal(await run(`$('#tasks-secondary').hidden`), true);
    controller.data.settings.secondaryModel = 'off'; await push();
    assert.deepEqual(await run(`[$('#tasks-secondary').hidden, $('#tasks-secondary button').textContent, $('#tasks-secondary span').textContent, $('#tasks-add').hidden, $('#tasks-secondary button').tabIndex]`),
      [false, 'Enable secondary model', 'It keeps this list up to date.', false, 0]);
    if (id === 'main') { assert.equal((await sections()).length, 4); await capture('secondary-off'); }
    else assert.equal(await run(`$('#tasks-list').textContent`), 'No tasks yet.');
    await click('#tasks-secondary-open'); await frame();
    assert.deepEqual(await run(`(() => { const box = $('#${select}').getBoundingClientRect(), dialog = $('${dialog}').getBoundingClientRect();
      return [$('${dialog}').open, document.activeElement.id, box.top >= dialog.top && box.bottom <= dialog.bottom]; })()`), [true, select, true]);
    assert.equal(controller.data.settings.secondaryModel, 'off', 'the user picks the model');
    await run(`$('${dialog}').close(); true`);
    controller.data.settings.secondaryModel = MODEL; await push();
    assert.equal(await run(`$('#tasks-secondary').hidden`), true, 'the message goes once a model is saved');
  }

  // A watched sub-bot chat is read only. Before a bot's first chat there is nothing to edit, but the message shows.
  hub.data.settings.secondaryModel = bot.data.settings.secondaryModel = 'off'; await push();
  await run(`selectAgent('ui')`); await frame();
  assert.deepEqual(await run(`[!!readOnlyNote(), state.secondaryId, $('#tasks-secondary').hidden, $('#tasks-add').hidden, document.querySelectorAll('.task-remove').length,
    [...document.querySelectorAll('#tasks-list input')].map(node => node.disabled)]`), [true, 'off', true, true, 0, [true]]);
  await run(`selectAgent('main')`);
  await run(`selectedId = null; renderTasksPanel(); true`);
  assert.deepEqual(await run(`[$('#tasks-secondary').hidden, $('#tasks-add').hidden, $('#tasks-list').textContent]`), [false, true, 'No tasks yet.']);
  await click('#tasks-secondary-open'); await frame();
  assert.deepEqual(await run(`[$('#hub-dialog').open, document.activeElement.id]`), [true, 'hub-secondary']);

  assert.deepEqual(problems, [], 'no renderer errors');
  window.destroy();
  hub.close(); bot.close();
  clearTimeout(timeout);
  console.log('Tasks panel: button, column, resizing, overlay and phone, sections, names and live work, edits, redraws, Secondary model message and read-only passed.');
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
