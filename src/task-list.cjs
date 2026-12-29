'use strict';
// A chat's Tasks panel: session.taskList, an array of { id, title, state, source, createdAt, updatedAt, agentId?, agentName? }.
// The bot's Secondary model ('secondary', controller/task-list.cjs) and the user ('user', editTasks) change it through
// changeTasks. Lists and entries are replaced, never edited in place: the snapshot caches compare them by reference.
const { randomUUID } = require('node:crypto');

const STATES = ['todo', 'doing', 'needs-you', 'done'];
const MAX_TASKS = 200;
const MAX_CHANGES = 50;
const MAX_TITLE = 200;
const NOTE_ENTRIES = 30;
const NOTE_CHARS = 3000;

const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const sameTitle = (a, b) => a.toLowerCase() === b.toLowerCase();

function titleOf(value) {
  const title = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  if (!title || title.length > MAX_TITLE) throw new Error(`Give the task a title of 1 to ${MAX_TITLE} characters.`);
  return title;
}
function stateOf(value) {
  if (!STATES.includes(value)) throw new Error(`Unknown task state. Use ${STATES.join(', ')}.`);
  return value;
}
function known(list, id) {
  const index = typeof id === 'string' ? list.findIndex(entry => entry.id === id) : -1;
  if (index < 0) throw new Error('This task is no longer in the list.');
  return index;
}
function newId(list) {
  for (;;) {
    const id = randomUUID().slice(0, 8);
    if (!list.some(entry => entry.id === id)) return id;
  }
}
// Nobody works on a 'todo' entry, so it names no bot.
function withBot({ agentId, agentName, ...entry }, bot) {
  if (entry.state === 'todo') return entry;
  if (bot) return { ...entry, agentId: bot.id, agentName: bot.name };
  return agentId ? { ...entry, agentId, agentName } : entry;
}

// Makes room for one more entry: the done entry finished longest ago goes first.
function makeRoom(list) {
  while (list.length >= MAX_TASKS) {
    const done = list.filter(entry => entry.state === 'done');
    if (!done.length) throw new Error(`The task list is full: ${MAX_TASKS} open tasks. Finish or remove some first.`);
    const oldest = done.reduce((a, b) => (b.updatedAt < a.updatedAt ? b : a));
    list.splice(list.indexOf(oldest), 1);
  }
}

// The user's change is checked strictly and applied whole or not at all (it throws).
function changeByUser(list, change, now) {
  if (!isObject(change) || Object.keys(change).some(key => !['tasks', 'remove'].includes(key))) throw new Error('Invalid task change.');
  const { tasks = [], remove = [] } = change;
  if (!Array.isArray(tasks) || !Array.isArray(remove)) throw new Error('Invalid task change.');
  if (tasks.length + remove.length > MAX_CHANGES) throw new Error(`Change at most ${MAX_CHANGES} tasks at once.`);
  if (tasks.some(task => !isObject(task) || Object.keys(task).some(key => !['id', 'title', 'state'].includes(key)))) throw new Error('Invalid task change.');

  const next = [...list];
  for (const id of remove) next.splice(known(next, id), 1);
  for (const task of tasks.filter(task => task.id !== undefined)) {
    const index = known(next, task.id), entry = next[index];
    next[index] = withBot({ ...entry, updatedAt: now,
      title: task.title === undefined ? entry.title : titleOf(task.title),
      state: task.state === undefined ? entry.state : stateOf(task.state) });
  }
  for (const task of tasks.filter(task => task.id === undefined)) {
    const title = titleOf(task.title), state = task.state === undefined ? 'todo' : stateOf(task.state);
    makeRoom(next);
    next.push({ id: newId(next), title, state, source: 'user', createdAt: now, updatedAt: now });
  }
  return next;
}

// The Secondary model's answer: a bad part (unknown id, bad title or state, unknown bot, a user's entry retitled or
// removed) is dropped and the rest applies. `locked` holds the entries the user changed while it answered; `bots` the
// bots it may name, the chat's own first. Returns the same list when nothing changed.
function changeBySecondary(list, change, now, { bots, locked }) {
  const attempt = make => { try { return make(); } catch { return undefined; } };
  const array = value => (Array.isArray(value) ? value : []);
  const next = [...list];
  let changed = false;
  for (const id of array(change?.remove).slice(0, MAX_CHANGES)) {
    const index = next.findIndex(entry => entry.id === id);
    if (index < 0 || locked.has(id) || next[index].source !== 'secondary') continue;
    next.splice(index, 1); changed = true;
  }

  const tasks = array(change?.tasks).filter(isObject).slice(0, MAX_CHANGES);
  const fields = task => ({ title: attempt(() => titleOf(task.title)), state: attempt(() => stateOf(task.state)),
    bot: bots.find(bot => bot.id === task.agentId) });
  for (const task of tasks.filter(task => task.id != null)) {
    const index = next.findIndex(entry => entry.id === task.id), entry = next[index];
    if (!entry || locked.has(entry.id)) continue;
    const { title, state = entry.state, bot } = fields(task);
    const fallback = task.state === 'doing' && !entry.agentId ? bots[0] : null;
    const updated = withBot({ ...entry, state, title: title && entry.source === 'secondary' ? title : entry.title }, bot || fallback);
    if (['title', 'state', 'agentId'].every(key => updated[key] === entry[key])) continue;
    next[index] = { ...updated, updatedAt: now }; changed = true;
  }
  for (const task of tasks.filter(task => task.id == null)) {
    const { title, state = 'todo', bot } = fields(task);
    if (!title || next.some(entry => entry.state !== 'done' && sameTitle(entry.title, title))) continue;
    if (attempt(() => { makeRoom(next); return true; }) === undefined) continue;
    next.push(withBot({ id: newId(next), title, state, source: 'secondary', createdAt: now, updatedAt: now },
      bot || (state === 'doing' ? bots[0] : null)));
    changed = true;
  }
  return changed ? next : list;
}

function changeTasks(list, change, { by, bots = [], locked = new Set(), now = Date.now() }) {
  return by === 'user' ? changeByUser(list || [], change, now) : changeBySecondary(list || [], change, now, { bots, locked });
}

// Nobody works on the chat any more: what the Secondary model left at 'doing' is not finished. The same list when none is.
const leftDoing = entry => entry.state === 'doing' && entry.source === 'secondary';
function settleDoing(list, now = Date.now()) {
  return list?.some(leftDoing) ? list.map(entry => (leftDoing(entry) ? withBot({ ...entry, state: 'todo', updatedAt: now }) : entry)) : list;
}

// The open tasks as the bot reads them with the user's own message (`end` follows them); '' when none is open.
function taskListNote(list, end = '') {
  const open = (list || []).filter(entry => entry.state !== 'done');
  if (!open.length) return '';
  const head = `<task-list>\nDone: ${list.length - open.length}. Open:`;
  const foot = '</task-list>\nThis chat\'s Tasks panel, shared with the user. The Secondary model and the user keep it up to date, so only say ' +
    'clearly in your reply what is finished and what is left. The current message takes priority over this list.';
  const lines = [];
  let size = head.length + foot.length + 60; // the line breaks and the "older" line
  for (const entry of open.slice(-NOTE_ENTRIES).reverse()) {
    const line = `- [${entry.id}] ${entry.state}: ${entry.title}${entry.agentName ? ` (${entry.agentName})` : ''}`.replace(/<(\/?)task-list/gi, '($1task-list');
    if (size + line.length + 1 > NOTE_CHARS) break;
    size += line.length + 1;
    lines.unshift(line);
  }
  const older = open.length - lines.length;
  return [head, ...(older ? [`(${older} older open tasks not shown)`] : []), ...lines, foot].join('\n') + end;
}

module.exports = { STATES, MAX_TASKS, MAX_CHANGES, changeTasks, settleDoing, taskListNote };
