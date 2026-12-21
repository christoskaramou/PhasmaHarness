const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const fmt = require('../ui/workspace-format.js');

const ALLOWED_TOKEN_TYPES = new Set([
  'plain',
  'comment',
  'string',
  'number',
  'keyword',
  'type',
  'property',
  'tag',
  'attr',
  'operator',
  'meta',
]);

function assertTokenInvariants(text, language, result) {
  const expectedLines = text === '' ? [] : text.replace(/\r\n?/g, '\n').split('\n');
  assert.equal(result.totalLines, expectedLines.length, `${language}: totalLines mismatch`);
  assert.equal(result.lines.length, expectedLines.length, `${language}: lines length mismatch`);
  for (let i = 0; i < expectedLines.length; i++) {
    const lineTokens = result.lines[i];
    const joined = lineTokens.map(t => t.text).join('');
    assert.equal(joined, expectedLines[i], `${language} line ${i}: text altered or dropped`);
    for (let j = 0; j < lineTokens.length; j++) {
      const tok = lineTokens[j];
      assert.ok(ALLOWED_TOKEN_TYPES.has(tok.type), `${language} line ${i}: invalid token type "${tok.type}"`);
      assert.ok(tok.text.length > 0, `${language} line ${i}: empty token emitted`);
      if (j > 0) {
        assert.notEqual(
          tok.type,
          lineTokens[j - 1].type,
          `${language} line ${i}: adjacent tokens of same type "${tok.type}" not coalesced`
        );
      }
    }
  }
}

test('UMD browser global and Node CommonJS exports expose the full API', () => {
  const expectedExports = [
    'detectFileType',
    'tokenizeCode',
    'parseUnifiedDiff',
    'computeInlineDiff',
    'summarizeSessionDiff',
    'formatBytes',
    'splitPath',
    'describeStatus',
  ];
  for (const key of expectedExports) {
    assert.equal(typeof fmt[key], 'function', `Node export missing ${key}`);
  }

  // Verify browser global loading without module/exports
  const src = fs.readFileSync(path.join(__dirname, '..', 'ui', 'workspace-format.js'), 'utf8');
  const sandbox = {};
  vm.runInNewContext(src, sandbox);
  assert.ok(sandbox.HarnessWorkspaceFormat, 'Browser global HarnessWorkspaceFormat missing');
  for (const key of expectedExports) {
    assert.equal(typeof sandbox.HarnessWorkspaceFormat[key], 'function', `Browser global missing ${key}`);
  }
});

test('detectFileType maps extensions, special basenames, case-insensitivity and fallback', () => {
  const cases = [
    ['ui/app.js', { language: 'js', category: 'code', label: 'JavaScript' }],
    ['tests/foo.CJS', { language: 'js', category: 'code', label: 'JavaScript' }],
    ['src/mod.mjs', { language: 'js', category: 'code', label: 'JavaScript' }],
    ['App.jsx', { language: 'js', category: 'code', label: 'JavaScript' }],
    ['src\\types.TS', { language: 'ts', category: 'code', label: 'TypeScript' }],
    ['a.cts', { language: 'ts', category: 'code', label: 'TypeScript' }],
    ['a.mts', { language: 'ts', category: 'code', label: 'TypeScript' }],
    ['Component.tsx', { language: 'ts', category: 'code', label: 'TypeScript' }],
    ['main.c', { language: 'c', category: 'code', label: 'C' }],
    ['header.h', { language: 'c', category: 'code', label: 'C' }],
    ['engine.cpp', { language: 'cpp', category: 'code', label: 'C++' }],
    ['math.hpp', { language: 'cpp', category: 'code', label: 'C++' }],
    ['inline.inl', { language: 'cpp', category: 'code', label: 'C++' }],
    ['Program.cs', { language: 'csharp', category: 'code', label: 'C#' }],
    ['Main.java', { language: 'java', category: 'code', label: 'Java' }],
    ['lib.rs', { language: 'rust', category: 'code', label: 'Rust' }],
    ['main.go', { language: 'go', category: 'code', label: 'Go' }],
    ['script.py', { language: 'python', category: 'code', label: 'Python' }],
    ['stubs.pyi', { language: 'python', category: 'code', label: 'Python' }],
    ['init.lua', { language: 'lua', category: 'code', label: 'Lua' }],
    ['lit.glsl', { language: 'shader', category: 'code', label: 'Shader' }],
    ['post.hlsl', { language: 'shader', category: 'code', label: 'Shader' }],
    ['pass.wgsl', { language: 'shader', category: 'code', label: 'Shader' }],
    ['sky.frag', { language: 'shader', category: 'code', label: 'Shader' }],
    ['mesh.vert', { language: 'shader', category: 'code', label: 'Shader' }],
    ['compute.comp', { language: 'shader', category: 'code', label: 'Shader' }],
    ['water.shader', { language: 'shader', category: 'code', label: 'Shader' }],
    ['schema.sql', { language: 'sql', category: 'code', label: 'SQL' }],
    ['index.html', { language: 'html', category: 'web', label: 'HTML' }],
    ['page.htm', { language: 'html', category: 'web', label: 'HTML' }],
    ['manifest.xml', { language: 'html', category: 'web', label: 'XML' }],
    ['Window.xaml', { language: 'html', category: 'web', label: 'XML' }],
    ['icon.svg', { language: 'html', category: 'web', label: 'SVG' }],
    ['style.css', { language: 'css', category: 'style', label: 'CSS' }],
    ['theme.scss', { language: 'css', category: 'style', label: 'CSS' }],
    ['vars.less', { language: 'css', category: 'style', label: 'CSS' }],
    ['package.json', { language: 'json', category: 'data', label: 'JSON' }],
    ['tsconfig.jsonc', { language: 'json', category: 'data', label: 'JSON' }],
    ['site.webmanifest', { language: 'json', category: 'data', label: 'JSON' }],
    ['ci.yml', { language: 'yaml', category: 'data', label: 'YAML' }],
    ['config.yaml', { language: 'yaml', category: 'data', label: 'YAML' }],
    ['Cargo.toml', { language: 'ini', category: 'data', label: 'Config' }],
    ['settings.ini', { language: 'ini', category: 'data', label: 'Config' }],
    ['.gitignore', { language: 'ini', category: 'data', label: 'Config' }],
    ['.editorconfig', { language: 'ini', category: 'data', label: 'Config' }],
    ['.npmrc', { language: 'ini', category: 'data', label: 'Config' }],
    ['.env', { language: 'ini', category: 'data', label: 'Config' }],
    ['README.MD', { language: 'markdown', category: 'doc', label: 'Markdown' }],
    ['notes.mdx', { language: 'markdown', category: 'doc', label: 'Markdown' }],
    ['notes.txt', { language: 'plain', category: 'doc', label: 'Text' }],
    ['run.log', { language: 'plain', category: 'doc', label: 'Text' }],
    ['doc.rst', { language: 'plain', category: 'doc', label: 'Text' }],
    ['build.sh', { language: 'shell', category: 'shell', label: 'Shell' }],
    ['deploy.ps1', { language: 'shell', category: 'shell', label: 'Shell' }],
    ['setup.cmd', { language: 'shell', category: 'shell', label: 'Shell' }],
    ['hero.png', { language: 'plain', category: 'image', label: 'Image' }],
    ['photo.JPEG', { language: 'plain', category: 'image', label: 'Image' }],
    ['fav.ico', { language: 'plain', category: 'image', label: 'Image' }],
    ['docker/Dockerfile', { language: 'shell', category: 'shell', label: 'Docker' }],
    ['MAKEFILE', { language: 'shell', category: 'shell', label: 'Makefile' }],
    ['sub/CMakeLists.txt', { language: 'ini', category: 'data', label: 'CMake' }],
    ['LICENSE', { language: 'plain', category: 'file', label: 'Plain text' }],
    ['archive.bin', { language: 'plain', category: 'file', label: 'Plain text' }],
    ['', { language: 'plain', category: 'file', label: 'Plain text' }],
  ];

  for (const [input, expected] of cases) {
    assert.deepEqual(fmt.detectFileType(input), expected, `Failed for ${input}`);
  }

  // Returned object must be a fresh copy
  const first = fmt.detectFileType('a.js');
  first.label = 'MUTATED';
  assert.equal(fmt.detectFileType('b.js').label, 'JavaScript');
});

test('tokenizeCode handles empty text, plain fallback, line ending normalization and maxLines limit', () => {
  assert.deepEqual(fmt.tokenizeCode('', 'js'), { lines: [], totalLines: 0, highlighted: false });
  assert.deepEqual(fmt.tokenizeCode(null, 'js'), { lines: [], totalLines: 0, highlighted: false });

  const plainRes = fmt.tokenizeCode('hello\r\n\rworld', 'plain');
  assert.equal(plainRes.highlighted, false);
  assert.equal(plainRes.totalLines, 3);
  assert.deepEqual(plainRes.lines, [
    [{ type: 'plain', text: 'hello' }],
    [],
    [{ type: 'plain', text: 'world' }],
  ]);

  const unknownLang = fmt.tokenizeCode('const x = 1;', 'nonexistent');
  assert.equal(unknownLang.highlighted, false);
  assertTokenInvariants('const x = 1;', 'nonexistent', unknownLang);

  const fourLines = 'const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;';
  const within = fmt.tokenizeCode(fourLines, 'js', 4);
  assert.equal(within.highlighted, true);
  assertTokenInvariants(fourLines, 'js', within);

  const over = fmt.tokenizeCode(fourLines, 'js', 3);
  assert.equal(over.highlighted, false);
  assert.equal(over.totalLines, 4);
  assertTokenInvariants(fourLines, 'js', over);
});

test('tokenizeCode highlights JS/TS, C/C++, Rust, Go, Java, C#, Shader and preserves all characters', () => {
  const tsCode = [
    '// Single line comment',
    '@Injectable()',
    'export async function greet(name: string): Promise<void> {',
    '  /* multi-line',
    '     block comment */',
    '  const count: number = 0x2a + 3.14;',
    '  const msg = `hello \\`world\\`',
    '  line 2`;',
    '  return undefined;',
    '}',
  ].join('\n');
  const tsRes = fmt.tokenizeCode(tsCode, 'ts');
  assert.equal(tsRes.highlighted, true);
  assertTokenInvariants(tsCode, 'ts', tsRes);
  assert.equal(tsRes.lines[0][0].type, 'comment');
  assert.equal(tsRes.lines[1][0].type, 'meta');
  assert.ok(tsRes.lines[2].some(t => t.type === 'keyword' && t.text === 'export'));
  assert.ok(tsRes.lines[2].some(t => t.type === 'type' && t.text === 'string'));
  assert.ok(tsRes.lines[2].some(t => t.type === 'type' && t.text === 'Promise'));
  assert.ok(tsRes.lines[2].some(t => t.type === 'type' && t.text === 'void'));
  assert.ok(tsRes.lines[3].some(t => t.type === 'comment'));
  assert.ok(tsRes.lines[4].some(t => t.type === 'comment'));
  assert.ok(tsRes.lines[5].some(t => t.type === 'number' && t.text === '0x2a'));
  assert.ok(tsRes.lines[5].some(t => t.type === 'number' && t.text === '3.14'));
  assert.ok(tsRes.lines[6].some(t => t.type === 'string' && t.text.startsWith('`hello')));
  assert.ok(tsRes.lines[7].some(t => t.type === 'string' && t.text.includes('line 2`')));

  const shaderCode = [
    '#version 450',
    'layout(location = 0) in vec3 aPos;',
    'uniform mat4 uMvp;',
    'void main() {',
    '  gl_Position = uMvp * vec4(aPos, 1.0);',
    '}',
  ].join('\n');
  const shaderRes = fmt.tokenizeCode(shaderCode, 'shader');
  assertTokenInvariants(shaderCode, 'shader', shaderRes);
  assert.equal(shaderRes.lines[0][0].type, 'meta');
  assert.ok(shaderRes.lines[1].some(t => t.type === 'type' && t.text === 'vec3'));
  assert.ok(shaderRes.lines[2].some(t => t.type === 'type' && t.text === 'mat4'));

  const rustCode = [
    '#[derive(Debug)]',
    "struct View<'a> { ch: char, text: &'a str }",
    "fn check() -> char { '\\n' }",
  ].join('\n');
  const rustRes = fmt.tokenizeCode(rustCode, 'rust');
  assertTokenInvariants(rustCode, 'rust', rustRes);
  assert.equal(rustRes.lines[0][0].type, 'meta');
  // Lifetimes should not swallow the rest of the line as a string
  assert.ok(rustRes.lines[1].some(t => t.type === 'type' && t.text === 'char'));
  assert.ok(rustRes.lines[1].some(t => t.type === 'type' && t.text === 'str'));
  assert.ok(rustRes.lines[2].some(t => t.type === 'string' && t.text === "'\\n'"));

  const cppCode = '#include <vector>\nstd::vector<int> xs = {1, 2}; // ok';
  const cppRes = fmt.tokenizeCode(cppCode, 'cpp');
  assertTokenInvariants(cppCode, 'cpp', cppRes);
  assert.equal(cppRes.lines[0][0].type, 'meta');
  assert.ok(cppRes.lines[1].some(t => t.type === 'type' && t.text === 'int'));
});

test('tokenizeCode highlights Python, Lua, JSON, CSS, HTML, Shell, YAML, INI, SQL, Markdown', () => {
  // Python
  const py = [
    '@dataclass',
    'def compute(x: int) -> str:',
    '    """multi-line',
    '    docstring"""',
    '    # comment',
    '    return f"val={x + 42}"',
  ].join('\n');
  const pyRes = fmt.tokenizeCode(py, 'python');
  assertTokenInvariants(py, 'python', pyRes);
  assert.equal(pyRes.lines[0][0].type, 'meta');
  assert.ok(pyRes.lines[1].some(t => t.type === 'keyword' && t.text === 'def'));
  assert.ok(pyRes.lines[2].some(t => t.type === 'string'));
  assert.ok(pyRes.lines[3].some(t => t.type === 'string'));
  assert.ok(pyRes.lines[4].some(t => t.type === 'comment'));
  assert.ok(pyRes.lines[5].some(t => t.type === 'string' && t.text === 'f"val={x + 42}"'));

  // Lua
  const lua = [
    '-- line comment',
    '--[[ multi',
    'comment ]]',
    'local msg = [[long',
    'string]]',
    'local function add(a, b) return a + b + 1 end',
  ].join('\n');
  const luaRes = fmt.tokenizeCode(lua, 'lua');
  assertTokenInvariants(lua, 'lua', luaRes);
  assert.equal(luaRes.lines[0][0].type, 'comment');
  assert.equal(luaRes.lines[1][0].type, 'comment');
  assert.equal(luaRes.lines[2][0].type, 'comment');
  assert.ok(luaRes.lines[3].some(t => t.type === 'string' && t.text === '[[long'));
  assert.ok(luaRes.lines[4].some(t => t.type === 'string' && t.text === 'string]]'));
  assert.ok(luaRes.lines[5].some(t => t.type === 'keyword' && t.text === 'local'));
  assert.ok(luaRes.lines[5].some(t => t.type === 'keyword' && t.text === 'function'));
  assert.ok(luaRes.lines[5].some(t => t.type === 'keyword' && t.text === 'end'));

  // JSON
  const json = '{\n  "name": "phasma",\n  "count": -42.5,\n  "ok": true,\n  "empty": null\n}';
  const jsonRes = fmt.tokenizeCode(json, 'json');
  assertTokenInvariants(json, 'json', jsonRes);
  assert.ok(jsonRes.lines[1].some(t => t.type === 'property' && t.text === '"name"'));
  assert.ok(jsonRes.lines[1].some(t => t.type === 'string' && t.text === '"phasma"'));
  assert.ok(jsonRes.lines[2].some(t => t.type === 'number' && t.text === '-42.5'));
  assert.ok(jsonRes.lines[3].some(t => t.type === 'keyword' && t.text === 'true'));
  assert.ok(jsonRes.lines[4].some(t => t.type === 'keyword' && t.text === 'null'));

  // CSS
  const css = [
    '/* theme */',
    '@media (max-width: 600px) {',
    '  .card {',
    '    color: #1e293b !important;',
    '    padding: 1.5rem;',
    '  }',
    '}',
  ].join('\n');
  const cssRes = fmt.tokenizeCode(css, 'css');
  assertTokenInvariants(css, 'css', cssRes);
  assert.equal(cssRes.lines[0][0].type, 'comment');
  assert.ok(cssRes.lines[1].some(t => t.type === 'meta' && t.text === '@media'));
  assert.ok(cssRes.lines[1].some(t => t.type === 'property' && t.text === 'max-width'));
  assert.ok(cssRes.lines[1].some(t => t.type === 'number' && t.text === '600px'));
  assert.ok(cssRes.lines[3].some(t => t.type === 'property' && t.text === 'color'));
  assert.ok(cssRes.lines[3].some(t => t.type === 'number' && t.text === '#1e293b'));
  assert.ok(cssRes.lines[3].some(t => t.type === 'keyword' && t.text === '!important'));
  assert.ok(cssRes.lines[4].some(t => t.type === 'number' && t.text === '1.5rem'));

  // HTML
  const html = [
    '<!DOCTYPE html>',
    '<!-- multi',
    'comment -->',
    '<div class="box" data-id="7">Hello</div>',
  ].join('\n');
  const htmlRes = fmt.tokenizeCode(html, 'html');
  assertTokenInvariants(html, 'html', htmlRes);
  assert.equal(htmlRes.lines[0][0].type, 'meta');
  assert.equal(htmlRes.lines[1][0].type, 'comment');
  assert.equal(htmlRes.lines[2][0].type, 'comment');
  assert.ok(htmlRes.lines[3].some(t => t.type === 'tag' && t.text === '<div'));
  assert.ok(htmlRes.lines[3].some(t => t.type === 'attr' && t.text === 'class'));
  assert.ok(htmlRes.lines[3].some(t => t.type === 'string' && t.text === '"box"'));
  assert.ok(htmlRes.lines[3].some(t => t.type === 'tag' && t.text === '</div>'));

  // Shell
  const sh = '#!/usr/bin/env bash\n# note\nexport PORT=8080\necho "hi $USER" --verbose';
  const shRes = fmt.tokenizeCode(sh, 'shell');
  assertTokenInvariants(sh, 'shell', shRes);
  assert.equal(shRes.lines[0][0].type, 'meta');
  assert.equal(shRes.lines[1][0].type, 'comment');
  assert.ok(shRes.lines[2].some(t => t.type === 'keyword' && t.text === 'export'));
  assert.ok(shRes.lines[3].some(t => t.type === 'string' && t.text === '"hi $USER"'));
  assert.ok(shRes.lines[3].some(t => t.type === 'attr' && t.text === '--verbose'));

  // YAML
  const yaml = '---\n# config\nname: "app"\nenabled: true\nretries: 3\n- item';
  const yamlRes = fmt.tokenizeCode(yaml, 'yaml');
  assertTokenInvariants(yaml, 'yaml', yamlRes);
  assert.equal(yamlRes.lines[0][0].type, 'meta');
  assert.equal(yamlRes.lines[1][0].type, 'comment');
  assert.ok(yamlRes.lines[2].some(t => t.type === 'property' && t.text === 'name'));
  assert.ok(yamlRes.lines[3].some(t => t.type === 'keyword' && t.text === 'true'));
  assert.ok(yamlRes.lines[4].some(t => t.type === 'number' && t.text === '3'));

  // INI
  const ini = '# comment\n[server]\nhost = "127.0.0.1"\nport = 3000\ndebug = true';
  const iniRes = fmt.tokenizeCode(ini, 'ini');
  assertTokenInvariants(ini, 'ini', iniRes);
  assert.equal(iniRes.lines[0][0].type, 'comment');
  assert.equal(iniRes.lines[1][0].type, 'meta');
  assert.ok(iniRes.lines[2].some(t => t.type === 'property' && t.text === 'host'));
  assert.ok(iniRes.lines[3].some(t => t.type === 'number' && t.text === '3000'));
  assert.ok(iniRes.lines[4].some(t => t.type === 'keyword' && t.text === 'true'));

  // SQL
  const sql = "-- query\nSELECT id, name FROM users WHERE active = TRUE AND age >= 18;\n/* block */";
  const sqlRes = fmt.tokenizeCode(sql, 'sql');
  assertTokenInvariants(sql, 'sql', sqlRes);
  assert.equal(sqlRes.lines[0][0].type, 'comment');
  assert.ok(sqlRes.lines[1].some(t => t.type === 'keyword' && t.text === 'SELECT'));
  assert.ok(sqlRes.lines[1].some(t => t.type === 'number' && t.text === '18'));
  assert.equal(sqlRes.lines[2][0].type, 'comment');

  // Markdown
  const md = '# Heading\n- Use `npm test` and [docs](https://example.com) **now**\n```js\nconst x = 1;\n```';
  const mdRes = fmt.tokenizeCode(md, 'markdown');
  assertTokenInvariants(md, 'markdown', mdRes);
  assert.equal(mdRes.lines[0][0].type, 'keyword');
  assert.ok(mdRes.lines[1].some(t => t.type === 'string' && t.text === '`npm test`'));
  assert.ok(mdRes.lines[1].some(t => t.type === 'keyword' && t.text === '**now**'));
  assert.equal(mdRes.lines[2][0].type, 'meta');
  assert.equal(mdRes.lines[3][0].type, 'string');
  assert.equal(mdRes.lines[4][0].type, 'meta');
});

test('computeInlineDiff handles guards, prefix/suffix diffing, pure insert/delete, and similarity cutoff', () => {
  assert.equal(fmt.computeInlineDiff('', 'abc'), null);
  assert.equal(fmt.computeInlineDiff('abc', ''), null);
  assert.equal(fmt.computeInlineDiff('same', 'same'), null);
  assert.equal(fmt.computeInlineDiff('a'.repeat(2001), 'a'.repeat(2000) + 'b'), null);
  assert.equal(fmt.computeInlineDiff('aaaaaaaaaa', 'bbbbbbbbbb'), null); // < 20% common

  const mid = fmt.computeInlineDiff('const foo = 1;', 'const bar = 1;');
  assert.deepEqual(mid, {
    oldParts: [
      { text: 'const ', changed: false },
      { text: 'foo', changed: true },
      { text: ' = 1;', changed: false },
    ],
    newParts: [
      { text: 'const ', changed: false },
      { text: 'bar', changed: true },
      { text: ' = 1;', changed: false },
    ],
  });

  // Pure insertion
  const ins = fmt.computeInlineDiff('hello world', 'hello brave world');
  assert.ok(ins);
  assert.equal(ins.oldParts.map(p => p.text).join(''), 'hello world');
  assert.equal(ins.newParts.map(p => p.text).join(''), 'hello brave world');
  assert.equal(ins.oldParts.some(p => p.changed), false);
  assert.ok(ins.newParts.some(p => p.changed && p.text === 'brave '));

  // Pure deletion
  const del = fmt.computeInlineDiff('hello brave world', 'hello world');
  assert.ok(del);
  assert.equal(del.oldParts.map(p => p.text).join(''), 'hello brave world');
  assert.equal(del.newParts.map(p => p.text).join(''), 'hello world');
  assert.ok(del.oldParts.some(p => p.changed && p.text === 'brave '));
  assert.equal(del.newParts.some(p => p.changed), false);
});

test('parseUnifiedDiff parses headers, hunks, line numbers, inline diffs, multi-file diffs, and truncation', () => {
  assert.deepEqual(fmt.parseUnifiedDiff(''), {
    metadata: [],
    lines: [],
    added: 0,
    removed: 0,
    hunks: 0,
    truncated: false,
    totalLines: 0,
    isDiff: false,
  });

  const nonDiff = fmt.parseUnifiedDiff('No recorded diff available for this file.');
  assert.equal(nonDiff.isDiff, false);
  assert.equal(nonDiff.hunks, 0);
  assert.deepEqual(nonDiff.lines, [
    {
      type: 'meta',
      sign: '',
      content: 'No recorded diff available for this file.',
      oldLine: null,
      newLine: null,
      inline: null,
    },
  ]);

  const diff = [
    'diff --git a/ui/app.js b/ui/app.js',
    'index 1111111..2222222 100644',
    '--- a/ui/app.js',
    '+++ b/ui/app.js',
    '@@ -10,4 +10,5 @@ function render() {',
    ' const a = 1;',
    '-const foo = 2;',
    '+const bar = 2;',
    '+const baz = 3;',
    ' return a;',
    '\\ No newline at end of file',
    'diff --git a/ui/other.js b/ui/other.js',
    '--- a/ui/other.js',
    '+++ b/ui/other.js',
    '@@ -1,2 +1,2 @@',
    '--- keep dash content',
    '+++ keep plus content',
    ' end',
    '',
  ].join('\r\n');

  const parsed = fmt.parseUnifiedDiff(diff);
  assert.equal(parsed.isDiff, true);
  assert.equal(parsed.truncated, false);
  assert.equal(parsed.hunks, 2);
  assert.equal(parsed.added, 3);
  assert.equal(parsed.removed, 2);
  assert.equal(parsed.metadata.length, 7);
  assert.equal(parsed.metadata[0], 'diff --git a/ui/app.js b/ui/app.js');
  assert.equal(parsed.metadata[4], 'diff --git a/ui/other.js b/ui/other.js');

  const hunk1 = parsed.lines[0];
  assert.equal(hunk1.type, 'hunk');
  assert.equal(hunk1.range, '@@ -10,4 +10,5 @@');
  assert.equal(hunk1.heading, 'function render() {');

  // Context line 10
  assert.equal(parsed.lines[1].oldLine, 10);
  assert.equal(parsed.lines[1].newLine, 10);
  assert.equal(parsed.lines[1].content, 'const a = 1;');

  // Unbalanced block (1 remove, 2 adds) -> no inline diff attached
  assert.equal(parsed.lines[2].type, 'remove');
  assert.equal(parsed.lines[2].oldLine, 11);
  assert.equal(parsed.lines[2].newLine, null);
  assert.equal(parsed.lines[2].inline, null);
  assert.equal(parsed.lines[3].type, 'add');
  assert.equal(parsed.lines[3].newLine, 11);
  assert.equal(parsed.lines[4].type, 'add');
  assert.equal(parsed.lines[4].newLine, 12);

  // Backslash meta line
  assert.equal(parsed.lines[6].type, 'meta');
  assert.equal(parsed.lines[6].content, '\\ No newline at end of file');

  // Second hunk: balanced 1 remove + 1 add starting with -- / ++ content (not misread as headers)
  const rem2 = parsed.lines[8];
  const add2 = parsed.lines[9];
  assert.equal(rem2.type, 'remove');
  assert.equal(rem2.content, '-- keep dash content');
  assert.equal(add2.type, 'add');
  assert.equal(add2.content, '++ keep plus content');
  assert.ok(rem2.inline, 'balanced 1-for-1 block should get inline diff');
  assert.ok(add2.inline, 'balanced 1-for-1 block should get inline diff');

  // Balanced block > 8 lines must skip inline diff
  const nineBlock = [
    '@@ -1,9 +1,9 @@',
    ...Array.from({ length: 9 }, (_, i) => `-const value_${i} = oldName;`),
    ...Array.from({ length: 9 }, (_, i) => `+const value_${i} = newName;`),
  ].join('\n');
  const nineParsed = fmt.parseUnifiedDiff(nineBlock);
  assert.equal(nineParsed.lines.filter(l => l.inline !== null).length, 0);

  // Balanced block of 8 lines gets inline diff
  const eightBlock = [
    '@@ -1,8 +1,8 @@',
    ...Array.from({ length: 8 }, (_, i) => `-const value_${i} = oldName;`),
    ...Array.from({ length: 8 }, (_, i) => `+const value_${i} = newName;`),
  ].join('\n');
  const eightParsed = fmt.parseUnifiedDiff(eightBlock);
  assert.equal(eightParsed.lines.filter(l => l.inline !== null).length, 16);

  // Truncation
  const trunc = fmt.parseUnifiedDiff(eightBlock, 5);
  assert.equal(trunc.truncated, true);
  assert.equal(trunc.totalLines, 17);
  assert.equal(trunc.lines.length, 5);
});

test('summarizeSessionDiff counts added/removed lines accurately without counting diff headers', () => {
  assert.deepEqual(fmt.summarizeSessionDiff(''), { added: 0, removed: 0 });
  assert.deepEqual(fmt.summarizeSessionDiff('No diff available'), { added: 0, removed: 0 });

  const sample = [
    'diff --git a/a.js b/a.js',
    '--- a/a.js',
    '+++ b/a.js',
    '@@ -1,3 +1,4 @@',
    ' line1',
    '-old',
    '+new1',
    '+new2',
    'diff --git a/b.js b/b.js',
    '--- a/b.js',
    '+++ b/b.js',
    '@@ -1 +1 @@',
    '--- real removed line',
    '+++ real added line',
  ].join('\n');
  assert.deepEqual(fmt.summarizeSessionDiff(sample), { added: 3, removed: 2 });

  // Large diff beyond parseUnifiedDiff default maxLines is still counted completely
  const big = '@@ -1,1 +1,5000 @@\n' + '+line\n'.repeat(5000);
  assert.deepEqual(fmt.summarizeSessionDiff(big), { added: 5000, removed: 0 });

  // Hunkless provider session patch fragments (e.g. "-old\n+new" without @@ headers)
  const hunkless = ' context\n-const mode = "fast";\n+const mode = "slow";\n';
  assert.deepEqual(fmt.summarizeSessionDiff(hunkless), { added: 1, removed: 1 });
  const parsedHunkless = fmt.parseUnifiedDiff(hunkless);
  assert.equal(parsedHunkless.isDiff, true);
  assert.equal(parsedHunkless.added, 1);
  assert.equal(parsedHunkless.removed, 1);
  assert.equal(parsedHunkless.lines[1].type, 'remove');
  assert.equal(parsedHunkless.lines[2].type, 'add');
  assert.ok(parsedHunkless.lines[1].inline?.some(p => p.changed && p.text === 'fast'));
  assert.ok(parsedHunkless.lines[2].inline?.some(p => p.changed && p.text === 'slow'));
});

test('formatBytes formats byte sizes and rejects invalid inputs', () => {
  assert.equal(fmt.formatBytes(-1), '');
  assert.equal(fmt.formatBytes(NaN), '');
  assert.equal(fmt.formatBytes(Infinity), '');
  assert.equal(fmt.formatBytes(-Infinity), '');
  assert.equal(fmt.formatBytes(null), '');
  assert.equal(fmt.formatBytes(undefined), '');
  assert.equal(fmt.formatBytes('123'), '');

  assert.equal(fmt.formatBytes(0), '0 B');
  assert.equal(fmt.formatBytes(512), '512 B');
  assert.equal(fmt.formatBytes(1023), '1023 B');
  assert.equal(fmt.formatBytes(1024), '1.0 KB');
  assert.equal(fmt.formatBytes(1536), '1.5 KB');
  assert.equal(fmt.formatBytes(10239), '10.0 KB');
  assert.equal(fmt.formatBytes(10240), '10 KB');
  assert.equal(fmt.formatBytes(1024 * 500), '500 KB');
  assert.equal(fmt.formatBytes(1024 * 1024), '1.0 MB');
  assert.equal(fmt.formatBytes(Math.round(2.5 * 1024 * 1024)), '2.5 MB');
});

test('splitPath normalizes slashes and extracts directory and filename', () => {
  assert.deepEqual(fmt.splitPath('ui/app.js'), { dir: 'ui', name: 'app.js' });
  assert.deepEqual(fmt.splitPath('src\\sub\\file.ts'), { dir: 'src/sub', name: 'file.ts' });
  assert.deepEqual(fmt.splitPath('ui/sub/'), { dir: 'ui', name: 'sub' });
  assert.deepEqual(fmt.splitPath('README.md'), { dir: '', name: 'README.md' });
  assert.deepEqual(fmt.splitPath(''), { dir: '', name: '' });
  assert.deepEqual(fmt.splitPath('///'), { dir: '', name: '' });
  assert.deepEqual(fmt.splitPath(null), { dir: '', name: '' });
});

test('describeStatus maps git and session file statuses', () => {
  assert.deepEqual(fmt.describeStatus('?', ''), { code: 'U', label: 'Untracked', tone: 'untracked' });
  assert.deepEqual(fmt.describeStatus('??', 'git'), { code: 'U', label: 'Untracked', tone: 'untracked' });
  assert.deepEqual(fmt.describeStatus('', 'untracked'), { code: 'U', label: 'Untracked', tone: 'untracked' });
  assert.deepEqual(fmt.describeStatus('M'), { code: 'M', label: 'Modified', tone: 'modified' });
  assert.deepEqual(fmt.describeStatus('m'), { code: 'M', label: 'Modified', tone: 'modified' });
  assert.deepEqual(fmt.describeStatus('A'), { code: 'A', label: 'Added', tone: 'added' });
  assert.deepEqual(fmt.describeStatus('D'), { code: 'D', label: 'Deleted', tone: 'deleted' });
  assert.deepEqual(fmt.describeStatus('R'), { code: 'R', label: 'Renamed', tone: 'renamed' });
  assert.deepEqual(fmt.describeStatus('C'), { code: 'C', label: 'Copied', tone: 'renamed' });
  assert.deepEqual(fmt.describeStatus('U'), { code: '!', label: 'Conflict', tone: 'conflict' });
  assert.deepEqual(fmt.describeStatus('T'), { code: 'T', label: 'Type changed', tone: 'modified' });
  assert.deepEqual(fmt.describeStatus('', 'session'), { code: 'E', label: 'Edited', tone: 'session' });
  assert.deepEqual(fmt.describeStatus('X'), { code: 'E', label: 'Edited', tone: 'session' });
  assert.deepEqual(fmt.describeStatus(undefined), { code: 'E', label: 'Edited', tone: 'session' });
});
