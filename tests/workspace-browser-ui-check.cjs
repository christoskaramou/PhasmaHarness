// Verifies the Session, Files, and Changes workspace browser visual structure, formatting,
// empty states, zoom/titlebar safety, and immediate outside-click / outside-action dismissal.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// Run standalone with: electron tests/ui-startup-smoke.cjs --workspace-browser-only
module.exports = async (window, controller, { captureDir = null } = {}) => {
  const run = source => window.webContents.executeJavaScript(source);
  const frame = () => run('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
  const capture = async name => {
    if (!captureDir) return;
    fs.mkdirSync(captureDir, { recursive: true });
    await frame();
    const image = await window.webContents.capturePage();
    if (!image.isEmpty()) fs.writeFileSync(path.join(captureDir, `${name}.png`), image.toPNG());
  };

  const [origWidth, origHeight] = window.getSize();
  const origZoom = window.webContents.getZoomFactor();
  if (captureDir) {
    window.setSize(1280, 840);
    window.webContents.setZoomFactor(1);
    await frame();
  }
  await run(`window.__savedAppearance = document.documentElement.dataset.appearance || ''; document.documentElement.dataset.appearance = 'dark'; true`);
  await frame();

  // Seed a session with completed fileChange items (both unified and hunkless diffs).
  const session = controller.create();
  session.items = [
    { id: 'u1', type: 'userMessage', createdAt: Date.now() - 5000, content: [{ type: 'text', text: 'Polish the workspace browser.' }] },
    {
      id: 'fc1',
      type: 'fileChange',
      status: 'completed',
      changes: [
        {
          path: 'ui/app.js',
          diff: [
            'diff --git a/ui/app.js b/ui/app.js',
            'index 1111111..2222222 100644',
            '--- a/ui/app.js',
            '+++ b/ui/app.js',
            '@@ -2720,6 +2720,8 @@ async function showWorkspace(mode) {',
            '   browserMode = mode;',
            '-  if (!$("#browser-dialog").open) $("#browser-dialog").showModal();',
            '+  if (!$("#browser-dialog").open) $("#browser-dialog").show();',
            '+  syncBrowserButtons();',
            '   await refreshBrowser();',
            ' }',
          ].join('\n'),
        },
        {
          path: 'src/config.js',
          diff: ' const retries = 2;\n-const mode = "legacy";\n+const mode = "mosaic";\n',
        },
      ],
    },
    { id: 'a1', type: 'agentMessage', createdAt: Date.now() - 1000, text: 'Updated the workspace browser panel.', phase: 'final_answer' },
  ];
  await run(`applyState(${JSON.stringify(controller.snapshot())}); selectedId = ${JSON.stringify(session.id)}; render(); true`);
  await frame();

  // Install deterministic workspace fixture data in the renderer and save originals to restore later.
  await run(`(() => {
    window.__savedBrowseWorkspace = api.browseWorkspace;
    window.__savedLinkImage = api.linkImage;
    window.__savedCopyText = api.copyText;
    window.__copiedTexts = [];
    window.__browserFixtureMode = 'populated';
    window.__sessionFixtureMode = 'legacy';
    api.copyText = async text => { window.__copiedTexts.push(text); };
    const sampleJs = [
      '// Workspace helper module',
      'export async function loadProject(root, options = {}) {',
      '  const limit = options.limit ?? 1000;',
      '  if (!root) throw new Error("Missing workspace root");',
      '  /* Fetch workspace entries lazily */',
      '  return { root, limit, ready: true };',
      '}',
    ].join('\\n');
    const sampleMd = [
      '# Phasma Harness',
      '',
      'Local multi-provider desktop harness with **Mosaic** appearance.',
      '',
      '- Session changes',
      '- Workspace files',
      '- Git changes',
      '',
      '\`\`\`js',
      'const ready = true;',
      '\`\`\`',
    ].join('\\n');
    const wikiIndexMd = [
      '# Wiki Index',
      '',
      'See [Mosaic UI](mosaic-ui.md), [Design](../design.md), [Heading](#overview), and \`ui/app.js\`.',
      '',
      'Broken: [Missing](missing-page.md)',
      '',
      '## Overview',
      '',
      'Overview details inside the workspace wiki.',
    ].join('\\n');
    const wikiMosaicMd = [
      '# Mosaic UI',
      '',
      'Jump to [Design](../design.md) or back to [Index](index.md).',
    ].join('\\n');
    const designMd = [
      '# Design Doc',
      '',
      'Implementation lives in \`ui/app.js\`.',
    ].join('\\n');
    const sampleDiff = [
      'diff --git a/ui/style.css b/ui/style.css',
      'index 88210af..c9412b0 100644',
      '--- a/ui/style.css',
      '+++ b/ui/style.css',
      '@@ -1784,5 +1784,6 @@ body:has(#browser-dialog[open])::after {',
      ' #browser-dialog {',
      '-  padding: 20px;',
      '-  background: var(--panel);',
      '+  padding: 0;',
      '+  background: var(--bg);',
      '   color: var(--text);',
      '+  border-radius: 14px;',
      ' }',
    ].join('\\n');
    const stagedDiff = [
      'diff --git a/src/runner.cjs b/src/runner.cjs',
      'index a123456..b654321 100644',
      '--- a/src/runner.cjs',
      '+++ b/src/runner.cjs',
      '@@ -40,3 +40,4 @@ function startRunner() {',
      '   const port = 0;',
      '+  const host = "127.0.0.1";',
      '   return { port };',
    ].join('\\n');
    const sessionSnapModDiff = [
      'diff --git a/ui/app.js b/ui/app.js',
      'index 1000000..2000000 100644',
      '--- a/ui/app.js',
      '+++ b/ui/app.js',
      '@@ -10,3 +10,5 @@ function copyPreview() {',
      '-  await navigator.clipboard?.writeText(text);',
      '+  if (api.copyText) await api.copyText(text);',
      '+  else await navigator.clipboard?.writeText(text);',
      '+  return true;',
      ' }',
    ].join('\\n');
    const sessionSnapAddDiff = [
      'diff --git a/docs/new-note.md b/docs/new-note.md',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/docs/new-note.md',
      '@@ -0,0 +1,2 @@',
      '+# New Note',
      '+Added during this session.',
    ].join('\\n');
    const sessionSnapDelDiff = [
      'diff --git a/src/old-helper.cjs b/src/old-helper.cjs',
      'deleted file mode 100644',
      '--- a/src/old-helper.cjs',
      '+++ /dev/null',
      '@@ -1,2 +0,0 @@',
      '-// legacy helper',
      '-module.exports = {};',
    ].join('\\n');
    const readFixtures = {
      'README.md': { text: sampleMd, size: sampleMd.length },
      'logo.png': { text: 'Binary file: text preview unavailable.', size: 128 },
      'ui/app.js': { text: sampleJs, size: sampleJs.length },
      'ui/style.css': { text: sampleJs, size: sampleJs.length },
      'src/runner.cjs': { text: sampleJs, size: sampleJs.length },
      'docs/wiki/index.md': { text: wikiIndexMd, size: wikiIndexMd.length },
      'docs/wiki/mosaic-ui.md': { text: wikiMosaicMd, size: wikiMosaicMd.length },
      'docs/design.md': { text: designMd, size: designMd.length },
    };
    api.browseWorkspace = async (_id, action, relative, kind) => {
      if (action === 'repository') return { available: true };
      if (action === 'list') {
        if (!relative) {
          return {
            entries: [
              { name: 'docs', path: 'docs', directory: true },
              { name: 'src', path: 'src', directory: true },
              { name: 'ui', path: 'ui', directory: true },
              { name: 'README.md', path: 'README.md', directory: false },
              { name: 'logo.png', path: 'logo.png', directory: false },
            ],
            truncated: false,
          };
        }
        if (relative === 'docs') {
          return {
            entries: [
              { name: 'wiki', path: 'docs/wiki', directory: true },
              { name: 'design.md', path: 'docs/design.md', directory: false },
            ],
            truncated: false,
          };
        }
        if (relative === 'docs/wiki') {
          return {
            entries: [
              { name: 'index.md', path: 'docs/wiki/index.md', directory: false },
              { name: 'mosaic-ui.md', path: 'docs/wiki/mosaic-ui.md', directory: false },
            ],
            truncated: false,
          };
        }
        if (relative === 'ui') {
          return {
            entries: [
              { name: 'app.js', path: 'ui/app.js', directory: false },
              { name: 'style.css', path: 'ui/style.css', directory: false },
            ],
            truncated: false,
          };
        }
        return { entries: [{ name: 'runner.cjs', path: 'src/runner.cjs', directory: false }], truncated: false };
      }
      if (action === 'files') {
        return {
          entries: [
            { name: 'README.md', path: 'README.md', directory: false },
            { name: 'logo.png', path: 'logo.png', directory: false },
            { name: 'design.md', path: 'docs/design.md', directory: false },
            { name: 'index.md', path: 'docs/wiki/index.md', directory: false },
            { name: 'mosaic-ui.md', path: 'docs/wiki/mosaic-ui.md', directory: false },
            { name: 'runner.cjs', path: 'src/runner.cjs', directory: false },
            { name: 'app.js', path: 'ui/app.js', directory: false },
            { name: 'style.css', path: 'ui/style.css', directory: false },
          ],
          truncated: false,
        };
      }
      if (action === 'read') {
        const hit = readFixtures[relative];
        if (!hit) throw new Error('ENOENT: no such file ' + relative);
        return { path: relative, absolutePath: 'C:/repo/' + relative, size: hit.size, truncated: false, text: hit.text };
      }
      if (action === 'session') {
        if (window.__sessionFixtureMode === 'snapshots-empty') {
          return { available: true, source: 'snapshots', entries: [], truncated: false };
        }
        if (window.__sessionFixtureMode === 'snapshots') {
          return {
            available: true,
            source: 'snapshots',
            entries: [
              { path: 'ui/app.js', kind: 'session', status: 'M', added: 3, removed: 1 },
              { path: 'docs/new-note.md', kind: 'session', status: 'A', added: 2, removed: 0 },
              { path: 'src/old-helper.cjs', kind: 'session', status: 'D', added: 0, removed: 2 },
            ],
            truncated: false,
          };
        }
        return { available: false, entries: [] };
      }
      if (action === 'sessionDiff') {
        if (relative === 'docs/new-note.md') return { path: relative, absolutePath: 'C:/repo/' + relative, text: sessionSnapAddDiff, truncated: false };
        if (relative === 'src/old-helper.cjs') return { path: relative, absolutePath: null, text: sessionSnapDelDiff, truncated: false };
        return { path: relative, absolutePath: 'C:/repo/' + relative, text: sessionSnapModDiff, truncated: false };
      }
      if (action === 'changes') {
        if (window.__browserFixtureMode === 'clean') return { available: true, entries: [], truncated: false };
        if (window.__browserFixtureMode === 'nogit') return { available: false, entries: [], truncated: false };
        return {
          available: true,
          entries: [
            { path: 'src/runner.cjs', kind: 'staged', status: 'M' },
            { path: 'ui/style.css', kind: 'unstaged', status: 'M' },
            { path: 'ui/deleted-old.js', kind: 'unstaged', status: 'D' },
            { path: 'ui/workspace-format.js', kind: 'untracked', status: '?' },
          ],
          truncated: false,
        };
      }
      if (action === 'diff') {
        if (kind === 'untracked') return { path: relative, absolutePath: 'C:/repo/' + relative, size: sampleJs.length, truncated: false, text: sampleJs, note: 'Untracked file (not a Git diff).' };
        if (kind === 'staged') return { path: relative, absolutePath: 'C:/repo/' + relative, text: stagedDiff, truncated: false };
        return { path: relative, absolutePath: 'C:/repo/' + relative, text: sampleDiff, truncated: false };
      }
      return { available: false, entries: [] };
    };
    api.linkImage = async () => 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    $('#browse-changes').disabled = false;
    $('#browse-session').disabled = false;
    syncBrowserTabDisabled();
    true;
  })()`);

  // 1. Clean working tree empty state (Dark & Light) — verifies no giant empty black box!
  await run(`window.__browserFixtureMode = 'clean'; $('#browse-changes').click(); true`);
  await frame();
  const cleanState = await run(`(() => {
    const dialog = $('#browser-dialog');
    return {
      open: dialog.open,
      modal: dialog.matches(':modal'),
      emptyMode: dialog.classList.contains('browser-empty-mode'),
      emptyVisible: !$('#browser-empty').hidden,
      layoutHidden: getComputedStyle($('#browser-layout')).display === 'none',
      title: $('#browser-empty-title').textContent,
      headerActive: $('#browse-changes').getAttribute('aria-pressed'),
    };
  })()`);
  assert.deepEqual(cleanState, {
    open: true,
    modal: false,
    emptyMode: true,
    emptyVisible: true,
    layoutHidden: true,
    title: 'Working tree is clean',
    headerActive: 'true',
  }, 'clean Git working tree shows centered empty state and opens non-modally');
  await capture('changes-clean-dark');

  // Switch to Light theme for comparison capture
  await run(`document.documentElement.dataset.appearance = 'light'; true`);
  await capture('changes-clean-light');
  await run(`document.documentElement.dataset.appearance = 'dark'; true`);

  // 2. Populated Changes view — auto-selects first diff, dual line numbers, blue hunk, inline diff, group headings
  await run(`window.__browserFixtureMode = 'populated'; $('#browser-refresh').click(); true`);
  await frame();
  await run(`[...document.querySelectorAll('#browser-list .browser-file')].find(b => b.dataset.path === 'ui/style.css')?.click(); true`);
  await frame();
  const changesPopulated = await run(`(() => {
    const groups = [...document.querySelectorAll('#browser-list .browser-group-heading')].map(h => h.textContent.trim());
    const hunk = document.querySelector('.diff-row.diff-hunk');
    const add = document.querySelector('.diff-row.diff-add');
    const rem = document.querySelector('.diff-row.diff-remove');
    const inlineChanged = document.querySelectorAll('.diff-inline-add, .diff-inline-remove').length;
    const hasMeta = !$('#browser-diff-meta').hidden;
    const badges = [...document.querySelectorAll('#browser-preview-badges > *')].map(el => el.textContent);
    const hunkBg = hunk ? getComputedStyle(hunk).backgroundColor : '';
    const addBg = add ? getComputedStyle(add).backgroundColor : '';
    return {
      emptyMode: $('#browser-dialog').classList.contains('browser-empty-mode'),
      groupsCount: groups.length,
      hasHunk: !!hunk,
      hasAdd: !!add,
      hasRem: !!rem,
      hunkDistinctFromAdd: hunkBg !== addBg,
      inlineChanged: inlineChanged > 0,
      hasMeta,
      badges,
      dualLineNums: !!add?.querySelector('.diff-ln-old') && !!add?.querySelector('.diff-ln-new'),
    };
  })()`);
  assert.equal(changesPopulated.emptyMode, false);
  assert.equal(changesPopulated.groupsCount, 3, 'renders Staged, Unstaged, and Untracked groups');
  assert.equal(changesPopulated.hasHunk, true);
  assert.equal(changesPopulated.hasAdd, true);
  assert.equal(changesPopulated.hasRem, true);
  assert.equal(changesPopulated.hunkDistinctFromAdd, true, 'hunk separator has distinct color from added lines');
  assert.equal(changesPopulated.inlineChanged, true, 'balanced modified lines highlight inline spans');
  assert.equal(changesPopulated.hasMeta, true);
  assert.equal(changesPopulated.dualLineNums, true);
  assert.ok(changesPopulated.badges.includes('+3') && changesPopulated.badges.includes('-2'));
  await capture('changes-diff-dark');
  await run(`document.documentElement.dataset.appearance = 'light'; true`);
  await capture('changes-diff-light');
  await run(`document.documentElement.dataset.appearance = 'dark'; true`);

  // 3. Switch via internal tab to Files — Tree view, expand folder, syntax-highlighted code, Markdown preview/source, image mat, filter
  await run(`$('#browser-tab-files').click(); true`);
  await frame();
  const filesInitial = await run(`(() => ({
    heading: $('#browser-heading').textContent,
    filesActive: $('#browse-files').getAttribute('aria-pressed'),
    changesActive: $('#browse-changes').getAttribute('aria-pressed'),
    hasEmptyPreview: !!document.querySelector('#browser-preview .browser-preview-empty'),
    previewHeadHidden: $('#browser-preview-head').hidden,
  }))()`);
  assert.deepEqual(filesInitial, {
    heading: 'Workspace files',
    filesActive: 'true',
    changesActive: 'false',
    hasEmptyPreview: true,
    previewHeadHidden: true,
  }, 'Files mode shows clean preview placeholder without auto-reading files');

  // Expand `ui` folder and open `ui/app.js`
  await run(`(async () => {
    const folder = [...document.querySelectorAll('#browser-list details')].find(d => d.dataset.path === 'ui');
    folder.open = true;
    folder.dispatchEvent(new Event('toggle'));
    await new Promise(r => setTimeout(r, 40));
    document.querySelector('#browser-list .browser-file[data-path="ui/app.js"]').click();
  })()`);
  await frame();
  const codeView = await run(`(() => ({
    lineCount: document.querySelectorAll('#browser-preview .browser-code-line').length,
    highlightedTokens: document.querySelectorAll('#browser-preview [class^="tok-"]').length,
    previewName: $('#browser-preview-name').textContent,
    previewDir: $('#browser-preview-dir').textContent,
    attachEnabled: !$('#browser-attach').disabled,
  }))()`);
  assert.equal(codeView.lineCount, 7);
  assert.ok(codeView.highlightedTokens > 5, 'syntax highlighter produces colored token spans');
  assert.equal(codeView.previewName, 'app.js');
  assert.equal(codeView.previewDir, 'ui');
  assert.equal(codeView.attachEnabled, true);
  await capture('files-code-dark');
  await run(`document.documentElement.dataset.appearance = 'light'; true`);
  await capture('files-code-light');
  await run(`document.documentElement.dataset.appearance = 'dark'; true`);

  // Copy button uses api.copyText without clipboard permission error toast
  const copyCheck = await run(`(async () => {
    window.__copiedTexts = [];
    $('#toast').hidden = true;
    $('#browser-copy').click();
    await new Promise(r => setTimeout(r, 20));
    return {
      calls: window.__copiedTexts.length,
      startsWithComment: (window.__copiedTexts[0] || '').startsWith('// Workspace helper module'),
      toastHidden: $('#toast').hidden,
      label: $('#browser-copy-label').textContent,
    };
  })()`);
  assert.deepEqual(copyCheck, {
    calls: 1,
    startsWithComment: true,
    toastHidden: true,
    label: 'Copied',
  }, 'Copy button uses api.copyText without clipboard permission error');

  // Click README.md -> Markdown preview + toggle to Source
  await run(`document.querySelector('#browser-list .browser-file[data-path="README.md"]').click(); true`);
  await frame();
  const mdState = await run(`(() => {
    const rendered = !!document.querySelector('#browser-preview .browser-markdown h1');
    const toggleBefore = $('#browser-md-toggle').textContent;
    $('#browser-md-toggle').click();
    const sourceLines = document.querySelectorAll('#browser-preview .browser-code-line').length;
    const toggleAfter = $('#browser-md-toggle').textContent;
    $('#browser-md-toggle').click();
    return { rendered, toggleBefore, sourceLines, toggleAfter };
  })()`);
  assert.deepEqual(mdState, { rendered: true, toggleBefore: 'Source', sourceLines: 11, toggleAfter: 'Preview' });
  await capture('files-markdown-dark');

  // Switch to Flat view and test live filter + Ctrl+F inside dialog
  await run(`$('#browser-view-flat').click(); true`);
  await frame();
  const filterTest = await run(`(() => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', ctrlKey: true, bubbles: true, cancelable: true }));
    const focusedFilter = document.activeElement === $('#browser-filter');
    const chatFindStillHidden = $('#chat-find').hidden;
    $('#browser-filter').value = 'style';
    $('#browser-filter').dispatchEvent(new Event('input', { bubbles: true }));
    const visibleFiltered = [...document.querySelectorAll('#browser-list .browser-file')].map(b => b.dataset.path);
    $('#browser-filter-clear').click();
    const visibleAll = document.querySelectorAll('#browser-list .browser-file').length;
    return { focusedFilter, chatFindStillHidden, visibleFiltered, visibleAll };
  })()`);
  assert.deepEqual(filterTest, {
    focusedFilter: true,
    chatFindStillHidden: true,
    visibleFiltered: ['ui/style.css'],
    visibleAll: 8,
  });

  // 3b. Wiki & relative Markdown links inside #browser-preview (sibling, ../parent, #anchor, inline bare path, missing toast)
  await run(`document.querySelector('#browser-list .browser-file[data-path="docs/wiki/index.md"]').click(); true`);
  await frame();
  const wikiLinksCheck = await run(`(async () => {
    $('#toast').hidden = true;
    const wait = () => new Promise(r => setTimeout(r, 40));
    const initial = { name: $('#browser-preview-name').textContent, dir: $('#browser-preview-dir').textContent };

    // In-page #overview heading anchor
    let scrolledOverview = false;
    const overviewHeading = [...document.querySelectorAll('#browser-preview .browser-markdown h2')].find(h => h.textContent.trim() === 'Overview');
    if (overviewHeading) overviewHeading.scrollIntoView = () => { scrolledOverview = true; };
    const anchorLink = [...document.querySelectorAll('#browser-preview .browser-markdown a')].find(a => a.getAttribute('href') === '#overview');
    anchorLink?.click();
    await wait();
    const afterAnchor = { scrolledOverview, name: $('#browser-preview-name').textContent, toastHidden: $('#toast').hidden };

    // Relative sibling link [Mosaic UI](mosaic-ui.md) -> docs/wiki/mosaic-ui.md
    const siblingLink = [...document.querySelectorAll('#browser-preview .browser-markdown a')].find(a => a.textContent.trim() === 'Mosaic UI');
    siblingLink?.click();
    await wait();
    const afterSibling = {
      name: $('#browser-preview-name').textContent,
      dir: $('#browser-preview-dir').textContent,
      h1: document.querySelector('#browser-preview .browser-markdown h1')?.textContent || '',
      toastHidden: $('#toast').hidden,
    };

    // Parent-relative link [Design](../design.md) -> docs/design.md
    const parentLink = [...document.querySelectorAll('#browser-preview .browser-markdown a')].find(a => a.textContent.trim() === 'Design');
    parentLink?.click();
    await wait();
    const afterParent = {
      name: $('#browser-preview-name').textContent,
      dir: $('#browser-preview-dir').textContent,
      h1: document.querySelector('#browser-preview .browser-markdown h1')?.textContent || '',
      toastHidden: $('#toast').hidden,
    };

    // Inline code root-relative link \`ui/app.js\` -> ui/app.js with syntax highlighting
    const inlineCodeLink = [...document.querySelectorAll('#browser-preview .browser-markdown a[data-root-relative="1"]')].find(a => a.textContent.trim() === 'ui/app.js');
    inlineCodeLink?.click();
    await wait();
    const afterInlineCode = {
      name: $('#browser-preview-name').textContent,
      dir: $('#browser-preview-dir').textContent,
      tokens: document.querySelectorAll('#browser-preview [class^="tok-"]').length,
      toastHidden: $('#toast').hidden,
    };

    // Missing relative link shows friendly toast instead of raw error
    document.querySelector('#browser-list .browser-file[data-path="docs/wiki/index.md"]').click();
    await wait();
    const missingLink = [...document.querySelectorAll('#browser-preview .browser-markdown a')].find(a => a.textContent.trim() === 'Missing');
    missingLink?.click();
    await wait();
    const afterMissing = {
      toastHidden: $('#toast').hidden,
      toastText: $('#toast').textContent,
    };
    $('#toast').hidden = true;
    return { initial, afterAnchor, afterSibling, afterParent, afterInlineCode, afterMissing };
  })()`);
  assert.deepEqual(wikiLinksCheck.initial, { name: 'index.md', dir: 'docs/wiki' });
  assert.deepEqual(wikiLinksCheck.afterAnchor, { scrolledOverview: true, name: 'index.md', toastHidden: true }, 'in-page #heading anchor scrolls cleanly');
  assert.deepEqual(wikiLinksCheck.afterSibling, { name: 'mosaic-ui.md', dir: 'docs/wiki', h1: 'Mosaic UI', toastHidden: true }, 'relative sibling wiki link opens inside preview');
  assert.deepEqual(wikiLinksCheck.afterParent, { name: 'design.md', dir: 'docs', h1: 'Design Doc', toastHidden: true }, 'parent-relative ../ link opens inside preview');
  assert.equal(wikiLinksCheck.afterInlineCode.name, 'app.js');
  assert.equal(wikiLinksCheck.afterInlineCode.dir, 'ui');
  assert.ok(wikiLinksCheck.afterInlineCode.tokens > 5, 'inline code bare path opens with syntax highlighting');
  assert.equal(wikiLinksCheck.afterInlineCode.toastHidden, true);
  assert.equal(wikiLinksCheck.afterMissing.toastHidden, false);
  assert.equal(wikiLinksCheck.afterMissing.toastText, 'File not found in workspace: docs/wiki/missing-page.md');
  await run(`$('#browser-view-tree').click(); true`);
  await frame();

  // 4. Switch to Session tab — first verify legacy fallback (fileChange items, unified + hunkless diffs)
  await run(`$('#browser-tab-session').click(); true`);
  await frame();
  const sessionView = await run(`(() => {
    const rows = [...document.querySelectorAll('#browser-list .browser-file')];
    const stats = rows.map(r => r.querySelector('.browser-diff-stats')?.textContent || '');
    const hunklessBtn = rows.find(r => r.dataset.path === 'src/config.js');
    hunklessBtn?.click();
    return { count: rows.length, stats };
  })()`);
  await frame();
  const hunklessRendered = await run(`(() => ({
    hasAdd: !!document.querySelector('#browser-preview .diff-row.diff-add'),
    hasRemove: !!document.querySelector('#browser-preview .diff-row.diff-remove'),
    inlineCount: document.querySelectorAll('#browser-preview .diff-inline-add, #browser-preview .diff-inline-remove').length,
  }))()`);
  assert.equal(sessionView.count, 2);
  assert.deepEqual(sessionView.stats, ['+1-1', '+2-1']);
  assert.deepEqual(hunklessRendered, { hasAdd: true, hasRemove: true, inlineCount: 2 }, 'hunkless session diffs render as formatted diffs');
  // Re-select ui/app.js for a rich screenshot
  await run(`document.querySelector('#browser-list .browser-file[data-path="ui/app.js"]')?.click(); true`);
  await frame();
  await capture('session-diff-dark');

  // 4b. Snapshot-backed Session mode — A/M/D badges, +N/-M stats, sessionDiff preview, attach enabled/disabled
  await run(`window.__sessionFixtureMode = 'snapshots'; $('#browser-refresh').click(); true`);
  await frame();
  const snapSessionCheck = await run(`(async () => {
    const wait = () => new Promise(r => setTimeout(r, 40));
    const statusText = $('#browser-status').textContent;
    const rows = [...document.querySelectorAll('#browser-list .browser-file')].map(r => ({
      path: r.dataset.path,
      stats: r.querySelector('.browser-diff-stats')?.textContent || '',
      badge: r.querySelector('.browser-status-badge')?.textContent || '',
    }));
    document.querySelector('#browser-list .browser-file[data-path="ui/app.js"]')?.click();
    await wait();
    const modPreview = {
      badges: [...document.querySelectorAll('#browser-preview-badges > *')].map(el => el.textContent),
      hasAdd: !!document.querySelector('#browser-preview .diff-row.diff-add'),
      hasRemove: !!document.querySelector('#browser-preview .diff-row.diff-remove'),
      attachEnabled: !$('#browser-attach').disabled,
    };
    document.querySelector('#browser-list .browser-file[data-path="src/old-helper.cjs"]')?.click();
    await wait();
    const delPreview = {
      badges: [...document.querySelectorAll('#browser-preview-badges > *')].map(el => el.textContent),
      hasRemove: !!document.querySelector('#browser-preview .diff-row.diff-remove'),
      attachDisabled: $('#browser-attach').disabled,
    };
    document.querySelector('#browser-list .browser-file[data-path="docs/new-note.md"]')?.click();
    await wait();
    const addPreview = {
      badges: [...document.querySelectorAll('#browser-preview-badges > *')].map(el => el.textContent),
      hasAdd: !!document.querySelector('#browser-preview .diff-row.diff-add'),
      attachEnabled: !$('#browser-attach').disabled,
    };
    return { statusText, rows, modPreview, delPreview, addPreview };
  })()`);
  assert.deepEqual(snapSessionCheck.rows, [
    { path: 'docs/new-note.md', stats: '+2', badge: 'A' },
    { path: 'src/old-helper.cjs', stats: '-2', badge: 'D' },
    { path: 'ui/app.js', stats: '+3-1', badge: 'M' },
  ], 'snapshot-backed session rows show +N/-M stats and A/M/D badges');
  assert.ok(snapSessionCheck.modPreview.badges.includes('Modified'), 'modified session file shows Modified badge');
  assert.equal(snapSessionCheck.modPreview.hasAdd, true);
  assert.equal(snapSessionCheck.modPreview.hasRemove, true);
  assert.equal(snapSessionCheck.modPreview.attachEnabled, true, 'modified snapshot session file enables attach');
  assert.ok(snapSessionCheck.delPreview.badges.includes('Deleted'), 'deleted session file shows Deleted badge');
  assert.equal(snapSessionCheck.delPreview.hasRemove, true);
  assert.equal(snapSessionCheck.delPreview.attachDisabled, true, 'deleted snapshot session file disables attach');
  assert.ok(snapSessionCheck.addPreview.badges.includes('Added'), 'added session file shows Added badge');
  assert.equal(snapSessionCheck.addPreview.hasAdd, true);
  assert.equal(snapSessionCheck.addPreview.attachEnabled, true, 'added snapshot session file enables attach');

  // 4c. When snapshots are available and empty (e.g. after /undo), Session shows empty state instead of stale fileChange items
  await run(`window.__sessionFixtureMode = 'snapshots-empty'; $('#browser-refresh').click(); true`);
  await frame();
  const snapEmptyState = await run(`(() => ({
    emptyMode: $('#browser-dialog').classList.contains('browser-empty-mode'),
    emptyTitle: $('#browser-empty-title').textContent,
    rowCount: document.querySelectorAll('#browser-list .browser-file').length,
  }))()`);
  assert.deepEqual(snapEmptyState, {
    emptyMode: true,
    emptyTitle: 'No edits in this session yet',
    rowCount: 0,
  }, 'available empty snapshots do not fall back to stale recorded fileChange items');

  // 5. Titlebar safe-area check at 50% zoom and expanded!
  window.webContents.setZoomFactor(0.5);
  await frame();
  await run(`$('#browser-maximize').click(); true`);
  await frame();
  const safeCheck = await run(`(() => {
    const close = document.querySelector('#browser-dialog .close-dialog').getBoundingClientRect();
    const overlay = navigator.windowControlsOverlay;
    const safe = overlay?.getTitlebarAreaRect();
    return {
      visible: close.width > 0 && close.height > 0 && close.top >= 0 && close.right <= innerWidth + 1,
      clear: !overlay?.visible || close.top >= safe.bottom - 1 || close.right <= safe.right,
    };
  })()`);
  assert.deepEqual(safeCheck, { visible: true, clear: true }, 'expanded browser close button stays clear of native titlebar at 50% zoom');
  await run(`$('#browser-maximize').click(); true`);
  window.webContents.setZoomFactor(1);
  await frame();

  // 6. Comprehensive outside-click & outside-action dismissal tests!
  // 6a. Clicking inside the dialog keeps it open
  const insideClick = await run(`(() => {
    $('#browser-preview').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
    $('#browser-preview').click();
    return $('#browser-dialog').open;
  })()`);
  assert.equal(insideClick, true, 'clicking inside the workspace browser keeps it open');

  // 6b. Clicking the same header button toggles it closed
  const sameHeaderToggle = await run(`(() => {
    $('#browse-session').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
    $('#browse-session').click();
    return { open: $('#browser-dialog').open, pressed: $('#browse-session').getAttribute('aria-pressed') };
  })()`);
  assert.deepEqual(sameHeaderToggle, { open: false, pressed: 'false' }, 'clicking the active header button toggles the browser closed');

  // 6c. Reopen Files, click different header button Changes -> switches seamlessly without closing
  await run(`$('#browse-files').click(); true`);
  await frame();
  const switchHeader = await run(`(() => {
    $('#browse-changes').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
    $('#browse-changes').click();
    return { open: $('#browser-dialog').open, heading: $('#browser-heading').textContent };
  })()`);
  assert.deepEqual(switchHeader, { open: true, heading: 'Git changes' }, 'clicking another mode header button switches cleanly');

  // 6d. Pointerdown outside on conversation area closes immediately
  const outsideConversation = await run(`(() => {
    $('#conversation').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
    return $('#browser-dialog').open;
  })()`);
  assert.equal(outsideConversation, false, 'clicking outside on conversation closes the browser');

  // 6e. Pointerdown on composer closes immediately AND lets focus reach composer
  await run(`$('#browse-files').click(); true`);
  await frame();
  const outsideComposer = await run(`(() => {
    $('#prompt').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0 }));
    $('#prompt').focus();
    return { open: $('#browser-dialog').open, focused: document.activeElement === $('#prompt') };
  })()`);
  assert.deepEqual(outsideComposer, { open: false, focused: true }, 'clicking composer closes browser and focuses composer');

  // 6f. Escape closes browser
  await run(`$('#browse-files').click(); true`);
  await frame();
  const escapeClose = await run(`(() => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    return $('#browser-dialog').open;
  })()`);
  assert.equal(escapeClose, false, 'Escape closes the browser');

  // 6g. Focus moving outside closes browser (offscreen BrowserWindow has no OS focus, so dispatch focusin after focus if Chromium suppressed it)
  await run(`$('#browse-files').click(); true`);
  await frame();
  const focusOutClose = await run(`(() => {
    let sawFocusIn = false;
    const probe = () => { sawFocusIn = true; };
    document.addEventListener('focusin', probe, true);
    $('#agent-search').focus();
    document.removeEventListener('focusin', probe, true);
    if (!sawFocusIn) $('#agent-search').dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    return $('#browser-dialog').open;
  })()`);
  assert.equal(focusOutClose, false, 'moving focus outside closes the browser');

  // 6h. Opening another popover/dialog (usage widget / agent sort menu) closes browser; saved-popup does NOT close it; closing unrelated popover does NOT close it
  await run(`$('#browse-files').click(); true`);
  await frame();
  const popoverChecks = await run(`(() => {
    const savedUsage = api.providerUsage;
    api.providerUsage = async () => ({ providers: [], fetchedAt: Date.now() });
    try {
      // Closing an unrelated popover must NOT close browser-dialog
      const sortMenu = $('#agent-sort-menu');
      sortMenu.dispatchEvent(new ToggleEvent('beforetoggle', { oldState: 'open', newState: 'closed' }));
      const survivedClosedEvent = $('#browser-dialog').open;
      // Opening #saved-popup must NOT close browser-dialog
      $('#saved-popup').dispatchEvent(new ToggleEvent('beforetoggle', { oldState: 'closed', newState: 'open' }));
      const survivedSavedPopup = $('#browser-dialog').open;
      // Opening #usage-widget closes browser-dialog
      $('#usage-widget-toggle').click();
      const closedOnUsage = !$('#browser-dialog').open;
      closeUsageWidget();
      return { survivedClosedEvent, survivedSavedPopup, closedOnUsage };
    } finally {
      api.providerUsage = savedUsage;
    }
  })()`);
  assert.deepEqual(popoverChecks, { survivedClosedEvent: true, survivedSavedPopup: true, closedOnUsage: true });

  // 6i. Right-click (contextmenu) outside closes browser
  await run(`$('#browse-files').click(); true`);
  await frame();
  const contextOutside = await run(`(() => {
    $('#messages').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    return $('#browser-dialog').open;
  })()`);
  assert.equal(contextOutside, false, 'right-clicking outside closes the browser');

  // 6j. Add to message works and closes dialog + focuses prompt
  await run(`$('#browse-files').click(); true`);
  await frame();
  await run(`document.querySelector('#browser-list .browser-file[data-path="README.md"]').click(); true`);
  await frame();
  const attachResult = await run(`(() => {
    $('#prompt').value = '';
    $('#browser-attach').click();
    const out = { open: $('#browser-dialog').open, prompt: $('#prompt').value, focused: document.activeElement === $('#prompt') };
    $('#prompt').value = '';
    $('#prompt').dispatchEvent(new Event('input', { bubbles: true }));
    return out;
  })()`);
  assert.deepEqual(attachResult, { open: false, prompt: 'File: "C:/repo/README.md"', focused: true });

  // Restore mocks cleanly
  await run(`(() => {
    api.browseWorkspace = window.__savedBrowseWorkspace;
    api.linkImage = window.__savedLinkImage;
    api.copyText = window.__savedCopyText;
    delete window.__savedBrowseWorkspace;
    delete window.__savedLinkImage;
    delete window.__savedCopyText;
    delete window.__copiedTexts;
    delete window.__browserFixtureMode;
    delete window.__sessionFixtureMode;
    $('#toast').hidden = true;
    closeBrowser();
    if (window.__savedAppearance) document.documentElement.dataset.appearance = window.__savedAppearance;
    else delete document.documentElement.dataset.appearance;
    delete window.__savedAppearance;
    true;
  })()`);
  if (captureDir) {
    window.setSize(origWidth, origHeight);
    window.webContents.setZoomFactor(origZoom);
    await frame();
  }
  console.log('Workspace browser UI (Session/Files/Changes formatting, empty states, zoom safety, outside-dismiss) passed');
};
