// Run with: electron tests/route-preview-ui-check.cjs (isolated desktop renderer, no provider calls).
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow, ipcMain } = require('electron');
const { Controller } = require('../src/controller.cjs');

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-preview-'));
app.setPath('userData', directory);
app.disableHardwareAcceleration();
const timeout = setTimeout(() => { console.error('Preview check timed out'); app.exit(1); }, 10000);
app.whenReady().then(async () => {
  const controller = new Controller(path.join(directory, 'sessions.json'), directory);
  controller.data.settings.mode = 'missing-fixture-preset';
  ipcMain.handle('bootstrap', () => controller.snapshot());
  ipcMain.handle('routineList', () => []);
  ipcMain.handle('replySuggestion', () => null);
  ipcMain.handle('setAppearance', () => {});
  ipcMain.handle('updateStatus', () => ({ status: 'idle' }));
  ipcMain.handle('voiceInfo', () => ({ available: false }));
  ipcMain.handle('browseWorkspace', () => ({ available: false, entries: [] }));
  const calls = [];
  let finishStale;
  ipcMain.handle('preview', (_event, id, text, mode) => {
    calls.push(text);
    if (text === 'hold') return new Promise((_, reject) => { finishStale = () => reject(new Error('Obsolete preview')); });
    return controller.preview(id, text, mode);
  });
  const window = new BrowserWindow({ show: false, webPreferences: {
    preload: path.resolve(__dirname, '../src/preload.cjs'), backgroundThrottling: false,
  } });
  await window.loadFile(path.resolve(__dirname, '../ui/index.html'));
  const run = script => window.webContents.executeJavaScript(script);
  await run(`function typePreview(value) {
    $('#prompt').value = value;
    $('#prompt').dispatchEvent(new Event('input', { bubbles: true }));
  }
  (async () => {
    for (let i = 1; i <= 12; i++) {
      typePreview('x'.repeat(i));
      await new Promise(resolve => setTimeout(resolve, 150));
    }
  })()`);
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  await pause(500);
  assert.equal(calls.length, 1, 'a burst of twelve edits should send only the final preview');
  assert.equal(calls[0], 'x'.repeat(12));
  assert.match(await run("$('#toast').textContent"), /Unknown model preset/);
  assert.equal(await run('state.settings.mode'), 'missing-fixture-preset');

  await run("typePreview('hold')");
  while (!finishStale) await pause(10);
  await run("typePreview('obsolete draft'); typePreview('/help')");
  assert.equal(await run("$('#route-preview strong').textContent"), '/help');
  finishStale();
  await pause(500);
  assert.doesNotMatch(await run("$('#toast').textContent"), /Obsolete preview/);
  assert.equal(calls.length, 2, 'the slash command stays local and cancels the scheduled draft preview');

  controller.data.settings.mode = 'sol-light';
  await run(`applyState(${JSON.stringify(controller.snapshot())}); typePreview('valid route')`);
  await pause(500);
  assert.equal(await run("$('#route-preview strong').textContent"), controller.preview(null, 'valid route', 'sol-light').label);
  assert.deepEqual(calls, ['x'.repeat(12), 'hold', 'valid route']);
  window.destroy();
  controller.close();
  clearTimeout(timeout);
  console.log('Preview burst, latest error, unchanged selection, stale-error cancellation and valid route passed.');
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
