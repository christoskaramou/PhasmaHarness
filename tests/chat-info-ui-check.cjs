const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Run with: electron tests/ui-startup-smoke.cjs --chat-info-only
module.exports = async (window, controller) => {
  const run = source => window.webContents.executeJavaScript(source);
  const session = controller.create();
  const thought = (id, text) => ({ id, type: 'info', kind: 'reasoning', title: 'Thinking', status: 'completed', text, turnId: 'turn' });
  session.status = 'running';
  session.turnId = 'turn';
  controller.busy = session.id;
  session.items = [
    { id: 'question', type: 'userMessage', createdAt: Date.now(), content: [{ type: 'text', text: 'Compare the source and test results.' }] },
    { id: 'child', type: 'info', kind: 'agent', title: 'Reviewer', text: 'Check <main> layout', status: 'running' },
    thought('first', '**Preparing source comparisons**'),
    thought('second', 'Checking live test logs.'),
  ];
  controller.settings({ hideSteps: true });
  const draw = async () => {
    await run(`applyState(${JSON.stringify(controller.snapshot())}); selectedId = ${JSON.stringify(session.id)}; render();`);
    await run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  };
  const messages = "document.querySelector('#messages')";
  const groups = `[...${messages}.querySelectorAll('summary')].filter(el => /^Thinking\\s*·/.test(el.innerText.trim()))`;
  const labels = () => run(`${groups}.map(el => el.innerText.trim())`);
  const clickFirst = () => run(`${groups}[0].click()`);
  const visible = () => run(`${messages}.innerText`);
  const capture = async (name, target = `${groups}[0].closest('details')`) => {
    const bounds = await run(`(() => {
      const group = ${target};
      group.scrollIntoView({block: group === ${messages} ? 'start' : 'center'});
      const rect = group.getBoundingClientRect();
      const view = document.querySelector('#conversation').getBoundingClientRect();
      const x = Math.max(0, Math.floor(rect.left - 8)), y = Math.max(view.top, Math.floor(rect.top - 4));
      return { x, y, width: Math.min(innerWidth - x, Math.ceil(rect.width + 16)), height: Math.min(view.bottom - y, Math.ceil(rect.bottom - y + 4)), viewport: innerWidth };
    })()`);
    const page = await window.webContents.capturePage();
    const scale = page.getSize().width / bounds.viewport;
    const clip = Object.fromEntries(['x', 'y', 'width', 'height'].map(key => [key, Math.round(bounds[key] * scale)]));
    const image = page.crop(clip);
    assert.ok(!image.isEmpty());
    fs.writeFileSync(path.resolve(__dirname, '../.scratch', name), image.toPNG());
  };

  await draw();
  assert.deepEqual(await labels(), ['Thinking · Checking live test logs.'], 'one live disclosure previews the latest update');
  assert.doesNotMatch(await visible(), /Preparing source comparisons/);
  await clickFirst();
  session.items.push(thought('third', 'Comparing'));
  await draw();
  assert.deepEqual(await labels(), ['Thinking · Comparing']);
  session.items.at(-1).text = 'Comparing <main> output.';
  controller.changed(session);
  await draw();
  assert.deepEqual(await labels(), ['Thinking · Comparing <main> output.']);
  assert.equal(await run(`${groups}[0].closest('details').open`), true, 'streaming preserves the open disclosure');
  session.status = 'idle';
  session.turnId = null;
  controller.busy = null;
  await draw();
  assert.deepEqual(await labels(), ['Thinking · 3 updates']);
  const expanded = await run(`${groups}[0].closest('details').innerText.replace(/\\s+/g, ' ').trim()`);
  assert.equal(expanded, 'Thinking · 3 updates Preparing source comparisons Checking live test logs. Comparing <main> output.',
    'all summaries appear in order, without repeated headers or Markdown markers');
  assert.equal(await run(`${groups}[0].closest('details').querySelector('strong,b,main') === null`), true);
  await capture('chat-info-expanded.png');
  await clickFirst();
  assert.doesNotMatch(await visible(), /Preparing source comparisons|Checking live test logs|Comparing <main>/);
  const appearance = await run(`(() => {
    const summary = ${groups}[0];
    const timestamp = ${messages}.querySelector('time');
    let undecorated = true;
    for (let row = summary; row !== ${messages}; row = row.parentElement) {
      const style = getComputedStyle(row);
      undecorated &&= style.backgroundColor === 'rgba(0, 0, 0, 0)' && style.backgroundImage === 'none' &&
        ['Top', 'Right', 'Bottom', 'Left'].every(side => style['border' + side + 'Width'] === '0px');
    }
    return { muted: getComputedStyle(summary).color === getComputedStyle(timestamp).color,
      weight: getComputedStyle(summary).fontWeight, undecorated };
  })()`);
  assert.deepEqual(appearance, { muted: true, weight: '400', undecorated: true });
  await capture('chat-info-completed.png');

  session.items.push(
    { id: 'checkpoint', type: 'info', kind: 'progress', text: 'Checkpoint saved' },
    thought('fourth', 'Reading layout.'),
    { id: 'tool', type: 'toolStep', title: 'Read layout.css', lines: ['body { margin: 0; }'] },
    thought('fifth', 'Verifying layout.'),
    { ...thought('sixth', 'Reading new input.'), turnId: 'new-turn' },
    { id: 'reply', type: 'agentMessage', text: 'Review complete.' },
    { ...thought('seventh', 'Checking follow-up.'), turnId: 'new-turn' },
  );
  controller.settings({ hideSteps: false });
  await draw();
  assert.deepEqual(await labels(), ['Thinking · 3 updates', ...Array(4).fill('Thinking · 1 update')],
    'progress Info, tools, turn changes and replies each interrupt a run');
  const text = await visible();
  assert.doesNotMatch(text, /\bInfo\b/, 'agent and progress rows have no repeated Info label');
  assert.deepEqual(await run(`[...${messages}.querySelectorAll('.chat-info')].map(row => {
    const style = getComputedStyle(row);
    return style.borderInlineStartWidth === '0px' && style.color === getComputedStyle(${messages}.querySelector('time')).color;
  })`), [true, true], 'agent and progress rows are muted and have no accent bar');
  assert.match(text, /Reviewer[\s\S]*running[\s\S]*Check <main> layout/);
  assert.match(text, /3 updates[\s\S]*Progress[\s\S]*Checkpoint saved[\s\S]*1 update[\s\S]*Read layout\.css[\s\S]*1 update/);
  assert.equal(await run(`${messages}.querySelector('main') === null`), true);
  await capture('chat-info-mixed.png', messages);
  controller.settings({ hideSteps: true });
  await draw();
  assert.doesNotMatch(await visible(), /Read layout\.css/);
  assert.match(await visible(), /Thinking · 3 updates/);

  // Exercise the real General settings change handler, controller write and a fresh disk read.
  await run(`const picker = document.querySelector('#settings-chat-info');
    picker.value = 'off'; picker.dispatchEvent(new Event('change', { bubbles: true }));`);
  await run('settingsWrites');
  assert.equal(controller.data.settings.showInfo, false);
  assert.equal(require('../src/session-store.cjs').readSessionData(controller.filename).settings.showInfo, false);
  controller.settings({ hideSteps: false });
  await draw();
  assert.deepEqual(await labels(), []);
  assert.doesNotMatch(await visible(), /Thinking|Reviewer|Checkpoint saved|Preparing source comparisons|Checking live test logs/);
  assert.match(await visible(), /Read layout\.css/);
  console.log('Chat Info grouping, live preview, expansion, completion, boundaries and independent visibility passed.');
};
