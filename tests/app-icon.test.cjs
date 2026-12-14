const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');

// Windows needs 256 px for the exe and installer and small sizes for the taskbar and title bar.
test('the app icon is a Windows icon with small and 256 px images, used by the build, the window and the source setup', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const file = path.join(root, pkg.build.win.icon);
  assert.equal(pkg.build.win.icon, 'ui/icon.ico');
  assert.ok(pkg.build.files.includes('ui/**/*'), 'packaged with the app for the window icon');
  const data = fs.readFileSync(file);
  assert.equal(data.readUInt16LE(0), 0);
  assert.equal(data.readUInt16LE(2), 1, 'ICO type');
  const count = data.readUInt16LE(4);
  const sizes = Array.from({ length: count }, (_, i) => data[6 + i * 16] || 256);
  for (const size of [16, 24, 32, 48, 256]) assert.ok(sizes.includes(size), `has ${size} px`);
  for (let i = 0; i < count; i++) {
    const bytes = data.readUInt32LE(6 + i * 16 + 8), offset = data.readUInt32LE(6 + i * 16 + 12);
    assert.ok(offset + bytes <= data.length, 'image data inside the file');
  }
  const mainSource = fs.readFileSync(path.join(root, 'src', 'main.cjs'), 'utf8');
  assert.match(mainSource, /icon: path\.join\(__dirname, '\.\.', 'ui', 'icon\.ico'\)/);
  assert.match(fs.readFileSync(path.join(root, 'src', 'install.ps1'), 'utf8'), /IconLocation = \(Join-Path \$folder 'ui\\icon\.ico'\)/);
});

// Electron's Windows notification activator auto-creates Start Menu\Programs\Electron.lnk with electron.exe's default icon
// for unpackaged runs. Giving each source-run BrowserWindow its own appId and icon via setAppDetails keeps our taskbar icon.
test('source-folder Windows windows set distinct taskbar appDetails with ui/icon.ico', () => {
  const mainSource = fs.readFileSync(path.join(root, 'src', 'main.cjs'), 'utf8');
  assert.match(mainSource, /if \(process\.platform === 'win32' && app\.isPackaged\) app\.setAppUserModelId\('com\.phasma\.harness'\)/);
  assert.match(mainSource, /target\.setAppDetails\(\{[\s\S]*?appId:\s*'com\.phasma\.harness\.source'[\s\S]*?appIconPath:\s*path\.join\(appRoot, 'ui', 'icon\.ico'\)[\s\S]*?appIconIndex:\s*0[\s\S]*?relaunchCommand:[\s\S]*?relaunchDisplayName:\s*'Phasma Harness'/);
  const windows = (mainSource.match(/new BrowserWindow\(/g) || []).length;
  const applied = (mainSource.match(/applyWindowsTaskbarIcon\(window\);/g) || []).length;
  assert.ok(windows >= 2, 'covers both main and startup-error windows');
  assert.equal(applied, windows, 'every BrowserWindow applies Windows source taskbar details');
});
