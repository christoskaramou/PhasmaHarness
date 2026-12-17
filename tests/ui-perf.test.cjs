'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { Marked } = require('marked');

const ROOT = path.resolve(__dirname, '..');
const APP_SOURCE = fs.readFileSync(path.join(ROOT, 'ui/app.js'), 'utf8');
const STYLE_SOURCE = fs.readFileSync(path.join(ROOT, 'ui/style.css'), 'utf8');
const AGENT_STATE_SOURCE = fs.readFileSync(path.join(ROOT, 'ui/agent-state.js'), 'utf8');
const REPORT_FORMAT_SOURCE = fs.readFileSync(path.join(ROOT, 'ui/report-format.js'), 'utf8');

function createHarness() {
  const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
  const decodeEntities = s => s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
  const encodeAttr = s => String(s)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const encodeText = s => String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

  class FakeText {
    constructor(data = '') {
      this.nodeType = 3;
      this.data = String(data);
      this.parentNode = null;
    }
    get textContent() { return this.data; }
    set textContent(v) { this.data = String(v); }
    get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; }
    get nextSibling() {
      if (!this.parentNode) return null;
      const list = this.parentNode.childNodes;
      return list[list.indexOf(this) + 1] || null;
    }
    remove() {
      if (!this.parentNode) return;
      const list = this.parentNode.childNodes;
      const idx = list.indexOf(this);
      if (idx >= 0) list.splice(idx, 1);
      this.parentNode = null;
    }
    serialize() { return encodeText(this.data); }
  }

  function parseHtmlInto(parent, html) {
    parent.childNodes.length = 0;
    const stack = [parent];
    const tokenRe = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9-]+)\s*>|<([a-zA-Z0-9-]+)((?:\s+[^<>]*?)?)\s*(\/?)>/g;
    let lastIndex = 0;
    for (let match; (match = tokenRe.exec(html));) {
      if (match.index > lastIndex) {
        const txt = decodeEntities(html.slice(lastIndex, match.index));
        if (txt) stack.at(-1).append(new FakeText(txt));
      }
      lastIndex = tokenRe.lastIndex;
      if (match[0].startsWith('<!--')) continue;
      if (match[1]) {
        const closing = match[1].toLowerCase();
        for (let i = stack.length - 1; i > 0; i--) {
          if (stack[i].tagName.toLowerCase() === closing) {
            stack.length = i;
            break;
          }
        }
        continue;
      }
      const tag = match[2].toLowerCase();
      const el = new FakeElement(tag);
      const attrSrc = match[3] || '';
      const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
      for (let am; (am = attrRe.exec(attrSrc));) {
        const name = am[1];
        const val = am[2] ?? am[3] ?? am[4] ?? '';
        el.setAttribute(name, decodeEntities(val));
      }
      stack.at(-1).append(el);
      if (!match[4] && !VOID_TAGS.has(tag)) stack.push(el);
    }
    if (lastIndex < html.length) {
      const txt = decodeEntities(html.slice(lastIndex));
      if (txt) stack.at(-1).append(new FakeText(txt));
    }
  }

  class FakeClassList {
    constructor(el) { this.el = el; }
    _set() { return new Set(String(this.el._className || '').split(/\s+/).filter(Boolean)); }
    _write(set) { this.el._className = [...set].join(' '); }
    add(...names) { const s = this._set(); for (const n of names) if (n) s.add(n); this._write(s); }
    remove(...names) { const s = this._set(); for (const n of names) s.delete(n); this._write(s); }
    contains(name) { return this._set().has(name); }
    toggle(name, force) {
      const s = this._set();
      const next = force === undefined ? !s.has(name) : !!force;
      if (next) s.add(name); else s.delete(name);
      this._write(s);
      return next;
    }
  }

  function selectorMatches(el, selector) {
    return selector.split(',').some(part => {
      const s = part.trim();
      if (!s) return false;
      if (s === 'button') return el.tagName === 'BUTTON';
      if (s === 'details') return el.tagName === 'DETAILS';
      if (s === 'details.chat-thinking') return el.tagName === 'DETAILS' && el.classList.contains('chat-thinking');
      if (s === '[hidden]') return el.hidden;
      if (s === '[data-equation]') return el.dataset.equation !== undefined;
      if (s === '[data-image]') return el.dataset.image !== undefined;
      if (s === 'a[data-path]') return el.tagName === 'A' && el.dataset.path !== undefined;
      if (s === ':not(pre) > code') return el.tagName === 'CODE' && el.parentNode?.tagName !== 'PRE';
      if (s === 'a') return el.tagName === 'A';
      if (s === 'details:not([open])') return el.tagName === 'DETAILS' && !el.open;
      if (s === '.batch-report') return el.classList.contains('batch-report');
      if (s === '.batch-report:not(.comparison-card)') return el.classList.contains('batch-report') && !el.classList.contains('comparison-card');
      if (s === '.comparison-card') return el.classList.contains('comparison-card');
      if (s === '.message') return el.classList.contains('message');
      if (s === 'button[data-agent]') return el.tagName === 'BUTTON' && el.dataset.agent !== undefined;
      if (s.startsWith('#')) return el.id === s.slice(1);
      if (s.startsWith('.')) return el.classList.contains(s.slice(1));
      return el.tagName === s.toUpperCase();
    });
  }

  class FakeElement {
    constructor(tagName = 'div') {
      this.nodeType = 1;
      this.tagName = tagName.toUpperCase();
      this.id = '';
      this._className = '';
      this.classList = new FakeClassList(this);
      this.childNodes = [];
      this.parentNode = null;
      this.attributes = new Map();
      this.listeners = new Map();
      this.style = {
        _props: new Map(),
        width: '',
        left: '',
        top: '',
        right: '',
        bottom: '',
        setProperty(k, v) { this._props.set(k, String(v)); },
        removeProperty(k) { this._props.delete(k); },
      };
      this.dataset = new Proxy({}, {
        get: (_, key) => this.attributes.get('data-' + String(key).replace(/[A-Z]/g, m => '-' + m.toLowerCase())),
        set: (_, key, val) => {
          this.attributes.set('data-' + String(key).replace(/[A-Z]/g, m => '-' + m.toLowerCase()), String(val));
          return true;
        },
        deleteProperty: (_, key) => {
          this.attributes.delete('data-' + String(key).replace(/[A-Z]/g, m => '-' + m.toLowerCase()));
          return true;
        },
      });
      this.hidden = false;
      this.disabled = false;
      this.open = false;
      this.checked = false;
      this.value = '';
      this.title = '';
      this.tabIndex = -1;
      this.options = [];
      this.selectedOptions = [];
      this.scrollTop = 0;
      this.scrollHeight = 1000;
      this.clientHeight = 500;
      this.clientWidth = 800;
      this._innerHTML = '';
    }
    get className() { return this._className; }
    set className(v) { this._className = String(v || ''); }
    get children() { return this.childNodes.filter(n => n.nodeType === 1); }
    get firstChild() { return this.childNodes[0] || null; }
    get lastChild() { return this.childNodes[this.childNodes.length - 1] || null; }
    get firstElementChild() { return this.children[0] || null; }
    get lastElementChild() { const c = this.children; return c[c.length - 1] || null; }
    get parentElement() { return this.parentNode && this.parentNode.nodeType === 1 ? this.parentNode : null; }
    get nextSibling() {
      if (!this.parentNode) return null;
      const list = this.parentNode.childNodes;
      return list[list.indexOf(this) + 1] || null;
    }
    get textContent() {
      return this.childNodes.map(n => n.textContent).join('');
    }
    set textContent(v) {
      this.replaceChildren();
      if (v !== '' && v !== null && v !== undefined) this.append(new FakeText(String(v)));
    }
    get innerHTML() {
      return this.childNodes.map(n => n.serialize()).join('');
    }
    set innerHTML(v) {
      this.innerHTMLSets = (this.innerHTMLSets || 0) + 1;
      this._innerHTML = String(v);
      for (const c of this.childNodes) c.parentNode = null;
      parseHtmlInto(this, String(v));
    }
    serialize() {
      const tag = this.tagName.toLowerCase();
      const attrs = [];
      if (this.id) attrs.push(`id="${encodeAttr(this.id)}"`);
      if (this._className) attrs.push(`class="${encodeAttr(this._className)}"`);
      for (const [k, v] of this.attributes) {
        if (k === 'class' || k === 'id') continue;
        attrs.push(`${k}="${encodeAttr(v)}"`);
      }
      const open = attrs.length ? `<${tag} ${attrs.join(' ')}>` : `<${tag}>`;
      if (VOID_TAGS.has(tag)) return open;
      return `${open}${this.innerHTML}</${tag}>`;
    }
    setAttribute(k, v) {
      if (k === 'id') this.id = String(v);
      else if (k === 'class') this._className = String(v);
      else this.attributes.set(k, String(v));
    }
    getAttribute(k) {
      if (k === 'id') return this.id || null;
      if (k === 'class') return this._className || null;
      return this.attributes.has(k) ? this.attributes.get(k) : null;
    }
    removeAttribute(k) { this.attributes.delete(k); }
    hasAttribute(k) { return this.attributes.has(k); }
    add(opt) {
      this.options.push(opt);
      if (!this.selectedOptions.length) {
        this.selectedOptions = [opt];
        this.value = opt.value;
      }
    }
    _attach(node) {
      const n = typeof node === 'string' ? new FakeText(node) : node;
      if (n.parentNode) n.remove();
      n.parentNode = this;
      return n;
    }
    append(...nodes) {
      for (const node of nodes) this.childNodes.push(this._attach(node));
    }
    prepend(...nodes) {
      for (let i = nodes.length - 1; i >= 0; i--) this.childNodes.unshift(this._attach(nodes[i]));
    }
    insertBefore(node, ref) {
      const n = this._attach(node);
      if (!ref) { this.childNodes.push(n); return n; }
      const idx = this.childNodes.indexOf(ref);
      if (idx === -1) this.childNodes.push(n);
      else this.childNodes.splice(idx, 0, n);
      return n;
    }
    replaceChildren(...nodes) {
      this.replaceChildrenCount = (this.replaceChildrenCount || 0) + 1;
      for (const c of this.childNodes) c.parentNode = null;
      this.childNodes = [];
      this.append(...nodes);
    }
    replaceWith(...nodes) {
      if (!this.parentNode) return;
      const parent = this.parentNode;
      const idx = parent.childNodes.indexOf(this);
      const attached = nodes.map(n => parent._attach(n));
      parent.childNodes.splice(idx, 1, ...attached);
      this.parentNode = null;
    }
    after(...nodes) {
      if (!this.parentNode) return;
      const parent = this.parentNode;
      const idx = parent.childNodes.indexOf(this);
      const attached = nodes.map(n => parent._attach(n));
      parent.childNodes.splice(idx + 1, 0, ...attached);
    }
    remove() {
      if (!this.parentNode) return;
      const idx = this.parentNode.childNodes.indexOf(this);
      if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
      this.parentNode = null;
    }
    contains(target) {
      for (let cur = target; cur; cur = cur.parentNode) if (cur === this) return true;
      return false;
    }
    matches(selector) { return selectorMatches(this, selector); }
    closest(selector) {
      for (let cur = this; cur; cur = cur.parentElement) {
        if (selectorMatches(cur, selector)) return cur;
      }
      return null;
    }
    querySelectorAll(selector) {
      const out = [];
      const walk = node => {
        for (const c of node.childNodes) {
          if (c.nodeType === 1) {
            if (selectorMatches(c, selector)) out.push(c);
            walk(c);
          }
        }
      };
      walk(this);
      return out;
    }
    querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    dispatchEvent(event) {
      event.target ??= this;
      event.preventDefault ??= () => { event.defaultPrevented = true; };
      event.stopPropagation ??= () => {};
      for (const fn of this.listeners.get(event.type) || []) fn(event);
    }
    focus() { documentMock.activeElement = this; }
    select() {}
    click() { this.onclick?.({ target: this, preventDefault() {} }); }
    showModal() { this.open = true; }
    show() { this.open = true; }
    close() { this.open = false; }
    showPopover() { this._popoverOpen = true; }
    hidePopover() { this._popoverOpen = false; }
    getBoundingClientRect() { return { top: 0, bottom: 100, left: 0, right: 400, width: 400, height: 100 }; }
    getClientRects() { return [this.getBoundingClientRect()]; }
    scrollIntoView() { this.scrolledIntoView = (this.scrolledIntoView || 0) + 1; }
    scrollTo(opts) {
      if (typeof opts === 'object' && opts && opts.top !== undefined) this.scrollTop = opts.top;
    }
  }

  const byId = new Map();
  const makeEl = (id, tag = 'div') => {
    const el = new FakeElement(tag);
    el.id = id;
    byId.set(id, el);
    return el;
  };
  const INDEX_HTML = fs.readFileSync(path.join(ROOT, 'ui/index.html'), 'utf8');
  for (const m of INDEX_HTML.matchAll(/\bid="([^"]+)"/g)) {
    const id = m[1];
    if (!byId.has(id)) makeEl(id, id === 'prompt' ? 'textarea' : id.includes('select') ? 'select' : 'div');
  }

  byId.get('composer').append(
    (() => {
      const bottom = new FakeElement('div');
      bottom.className = 'composer-bottom';
      bottom.append(byId.get('prompt'), byId.get('attach-files'), byId.get('send'), byId.get('stop'));
      return bottom;
    })()
  );
  for (const [dlgId, formId, footer] of [
    ['group-dialog', 'group-form', true],
    ['agent-dialog', 'agent-form', true],
    ['hub-dialog', 'hub-form', false],
    ['settings-dialog', 'settings-form', false],
    ['delete-dialog', 'delete-form', false],
  ]) {
    const form = makeEl(formId, 'form');
    if (footer) {
      const f = new FakeElement('div'); f.className = 'dialog-footer'; form.append(f);
    }
    byId.get(dlgId).append(form);
  }
  const imgFile = new FakeElement('button'); imgFile.className = 'image-file';
  byId.get('image-dialog').append(new FakeElement('img'), imgFile);
  byId.get('conversation').append(byId.get('messages'));
  const suggestions = new FakeElement('div'); suggestions.className = 'suggestions';
  byId.get('welcome').append(suggestions);
  byId.get('send').innerHTML = '↑';
  byId.get('preset').selectedOptions = [{ textContent: 'Auto' }];
  byId.get('effort').selectedOptions = [{ textContent: 'high' }];

  let computedStyleCalls = 0;
  let computedInlineWidth = '420px';
  const resizeCallbacks = [];
  const mutationObservers = [];
  let rafId = 1;
  const rafQueue = new Map();
  let fontsResolve;
  const fontsReady = new Promise(resolve => { fontsResolve = resolve; });

  const documentMock = {
    documentElement: new FakeElement('html'),
    body: new FakeElement('body'),
    hidden: false,
    activeElement: null,
    timeline: { currentTime: 0 },
    fonts: { ready: fontsReady },
    hasFocus: () => true,
    createElement: tag => {
      const el = new FakeElement(tag);
      if (tag === 'canvas') {
        el.getContext = () => ({ font: '', letterSpacing: '', measureText: t => ({ width: String(t).length * 7 }) });
      }
      return el;
    },
    createTreeWalker: (root) => {
      const nodes = [];
      const walk = n => {
        for (const c of n.childNodes) {
          if (c.nodeType === 3) nodes.push(c);
          else walk(c);
        }
      };
      walk(root);
      let idx = 0;
      return { nextNode: () => nodes[idx++] || null };
    },
    getElementById: id => byId.get(id) || null,
    querySelector: sel => {
      if (sel.startsWith('#') && !sel.includes(' ')) return byId.get(sel.slice(1)) || null;
      if (sel === '.composer-bottom') return byId.get('composer').children[0];
      if (sel === '.settings-tab.active') return { dataset: { tab: 'general' } };
      if (sel.startsWith('#') && sel.includes(' ')) {
        const [rootSel, ...rest] = sel.split(/\s+/);
        const root = byId.get(rootSel.slice(1));
        return root ? root.querySelector(rest.join(' ')) : null;
      }
      return null;
    },
    querySelectorAll: sel => {
      if (sel === '.batch-report') return byId.get('messages').querySelectorAll('.batch-report');
      if (sel === '.agent-nav[data-agent]') return [];
      return [];
    },
    addEventListener: (type, fn) => documentMock.documentElement.addEventListener(type, fn),
  };

  const highlights = new Map();
  const windowListeners = new Map();
  let intervalId = 1;
  const markedInstance = new Marked();

  const ctx = {
    console, setTimeout, clearTimeout, setInterval: () => intervalId++, clearInterval: () => {},
    performance, Date, Math, Number, String, Boolean, Array, Object, Map, Set, WeakMap,
    Int32Array, Float64Array, JSON, RegExp, Error, Promise,
    encodeURIComponent, decodeURIComponent, parseFloat,
    document: documentMock,
    localStorage: { _m: new Map(), getItem(k) { return this._m.get(k) ?? null; }, setItem(k, v) { this._m.set(k, String(v)); }, removeItem(k) { this._m.delete(k); } },
    navigator: { platform: 'Win32' },
    innerWidth: 1280, innerHeight: 800,
    Option: class Option { constructor(text = '', value = '') { this.textContent = text; this.label = text; this.value = value; } },
    Range: class Range {
      setStart(node, offset) { this.startContainer = node; this.startOffset = offset; }
      setEnd(node, offset) { this.endContainer = node; this.endOffset = offset; }
      getBoundingClientRect() { return { top: 20, bottom: 40, left: 10, right: 60, width: 50, height: 20 }; }
    },
    Highlight: class Highlight { constructor(...ranges) { this.ranges = ranges; } },
    CSS: { highlights },
    NodeFilter: { SHOW_TEXT: 4 },
    ResizeObserver: class ResizeObserver {
      constructor(cb) { this.cb = cb; resizeCallbacks.push(cb); }
      observe() {}
    },
    MutationObserver: class MutationObserver {
      constructor(cb) { this.cb = cb; this.observing = false; mutationObservers.push(this); }
      observe() { this.observing = true; }
      disconnect() { this.observing = false; }
    },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    requestAnimationFrame: fn => { const id = rafId++; rafQueue.set(id, fn); return id; },
    cancelAnimationFrame: id => { rafQueue.delete(id); },
    getComputedStyle: el => {
      computedStyleCalls++;
      if (el.classList?.contains('composer-bottom')) {
        return { gridTemplateColumns: `auto ${computedInlineWidth} auto auto auto auto auto` };
      }
      return { fontWeight: '400', fontSize: '14px', fontFamily: 'sans-serif', letterSpacing: 'normal', paddingLeft: '6', paddingRight: '6', borderLeftWidth: '1', borderRightWidth: '1' };
    },
    marked: markedInstance,
    DOMPurify: { sanitize: html => html },
    katex: { render: (expr, el, opts) => { el.textContent = `katex(${opts.displayMode ? 'block' : 'inline'}):${expr}`; } },
    HarnessAgentState: vm.runInNewContext(`${AGENT_STATE_SOURCE}; HarnessAgentState;`, {}),
    HarnessReports: vm.runInNewContext(`${REPORT_FORMAT_SOURCE}; HarnessReports;`, {}),
    HarnessMosaic: { icon: (id, hub) => { const n = new FakeElement('span'); n.dataset.icon = `${id}:${hub}`; return n; } },
    HarnessFiles: { unpack: text => ({ displayText: text, files: [] }) },
    HarnessDocuments: { MAX_SOURCE: 10 * 1024 * 1024 },
    HarnessConnectors: { show() {} },
    crypto: { randomUUID: () => 'uuid-1' },
    addEventListener: (type, fn) => {
      if (!windowListeners.has(type)) windowListeners.set(type, []);
      windowListeners.get(type).push(fn);
    },
    window: null,
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  ctx.router = {
    onState() {},
    onTray() {},
    bootstrap: () => new Promise(() => {}),
    browseWorkspace: async () => ({ available: false, entries: [] }),
    load: async () => null,
    replySuggestion: async () => null,
    preview: async () => ({ label: 'Auto', reason: 'test' }),
    linkImage: async target => `data:image/png;base64,${Buffer.from(target).toString('base64')}`,
    stop: async () => {},
  };

  vm.runInNewContext(APP_SOURCE, ctx);

  return {
    ctx,
    byId,
    documentMock,
    highlights,
    mutationObservers,
    resizeCallbacks,
    getComputedStyleCalls: () => computedStyleCalls,
    resetComputedStyleCalls: () => { computedStyleCalls = 0; },
    setInlineWidth: px => { computedInlineWidth = px; },
    triggerWindowEvent: type => { for (const fn of windowListeners.get(type) || []) fn({}); },
    resolveFonts: async () => { fontsResolve(); await new Promise(r => setImmediate(r)); },
    flushRaf: () => {
      const pending = [...rafQueue.values()];
      rafQueue.clear();
      for (const fn of pending) fn(performance.now());
    },
    makeState: (sessions, extra = {}) => {
      const base = {
        connection: 'ready',
        busy: null,
        settings: { workspace: 'C:/repo', access: 'workspace-write', mode: 'codex:gpt:medium', hideSteps: true, showInfo: true },
        accessModes: [{ id: 'workspace-write', label: 'Workspace write', description: 'Write in workspace' }],
        presets: [{ id: 'codex:gpt:medium', provider: 'codex', model: 'gpt', effort: 'medium', available: true, label: 'GPT medium' }],
        agents: [{ id: 'main', name: 'Hub', workspace: 'C:/repo' }],
        jev: { configured: false },
        providerCapabilities: { codex: { steer: true, compact: true, usage: true } },
        sessions,
        conversationId: sessions[0]?.id || null,
        requests: [],
        ...extra,
      };
      return {
        ...base,
        agentStates: { main: base },
      };
    },
  };
}

test('CSS containment and load-older button styling exist in ui/style.css', () => {
  assert.match(STYLE_SOURCE, /\.message\s*\{[^}]*content-visibility:\s*auto;\s*contain-intrinsic-size:\s*auto\s+96px/s);
  assert.match(STYLE_SOURCE, /\.load-older-messages\s*\{/);
});

test('Requirement 1: buildRouteIndex hoists maintenance filtering and preserves first-match route lookup', () => {
  const h = createHarness();
  const routes = [
    { messageId: 'm1', label: 'First', provider: 'claude-cli', turnId: 't1' },
    { messageId: 'm1', label: 'Duplicate', provider: 'codex', turnId: 't1' },
    { messageId: 'm-wiki', turnId: 't-wiki', wikiMaintenanceTaskId: 'task-1' },
  ];
  const idx = h.ctx.buildRouteIndex(routes);
  assert.equal(idx.routeByMessageId.get('m1').label, 'First');
  assert.equal(idx.routeByTurnId.get('t1').provider, 'claude-cli');
  assert.equal(idx.maintenanceMessageIds.has('m-wiki'), true);
  assert.equal(idx.maintenanceTurnIds.has('t-wiki'), true);

  const session = {
    id: 's1',
    routes,
    items: [
      { id: 'm1', type: 'userMessage', content: [{ type: 'text', text: 'Hello' }] },
      { id: 'r1', type: 'agentMessage', turnId: 't1', text: 'Reply' },
      { id: 'm-wiki', type: 'userMessage', content: [{ type: 'text', text: 'Wiki prompt' }] },
      { id: 'r-wiki', type: 'agentMessage', turnId: 't-wiki', text: 'Wiki reply' },
    ],
  };
  h.ctx.applyState(h.makeState([session]));
  const msgs = h.byId.get('messages').children;
  assert.equal(msgs.length, 2, 'wiki maintenance items are filtered out');
  assert.match(msgs[1].innerHTML, /Claude CLI/, 'writer uses routeByTurnId first match');
});

test('Requirement 2: fitSelect, resizeComposer, renderSendButton, and render avoid redundant reflows and DOM rebuilds', async () => {
  const h = createHarness();
  const session = {
    id: 's1',
    routes: [],
    queue: [{ id: 'q1', text: 'Queued item', images: [] }],
    items: [{ id: 'u1', type: 'userMessage', content: [{ type: 'text', text: 'Hi' }] }],
  };
  const st = h.makeState([session]);
  h.ctx.applyState(st);

  const attachBtn = h.byId.get('attach-files');
  const sendBtn = h.byId.get('send');
  const iconEl = h.byId.get('session-icon');
  const queueEl = h.byId.get('message-queue');
  const bgEl = h.byId.get('background-tasks');

  // Focus a queue button and verify unchanged renders preserve it and skip DOM rebuilds
  const removeBtn = queueEl.querySelector('button');
  removeBtn.focus();
  assert.equal(h.documentMock.activeElement, removeBtn);

  h.resetComputedStyleCalls();
  const prevAttachSets = attachBtn.innerHTMLSets;
  const prevSendSets = sendBtn.innerHTMLSets;
  const prevIconReplaces = iconEl.replaceChildrenCount;
  const prevQueueReplaces = queueEl.replaceChildrenCount;
  const prevBgReplaces = bgEl.replaceChildrenCount;

  for (let i = 0; i < 10; i++) h.ctx.render();

  assert.equal(h.getComputedStyleCalls(), 0, 'repeated render() calls skip getComputedStyle');
  assert.equal(attachBtn.innerHTMLSets, prevAttachSets, '#attach-files innerHTML not overwritten');
  assert.equal(sendBtn.innerHTMLSets, prevSendSets, '#send innerHTML not overwritten');
  assert.equal(iconEl.replaceChildrenCount, prevIconReplaces, '#session-icon not rebuilt');
  assert.equal(queueEl.replaceChildrenCount, prevQueueReplaces, '#message-queue not rebuilt when unchanged');
  assert.equal(bgEl.replaceChildrenCount, prevBgReplaces, '#background-tasks not rebuilt when unchanged');
  assert.equal(h.documentMock.activeElement, removeBtn, 'focus preserved on queue button');

  // Typing updates prompt value without calling getComputedStyle when inlineWidth/font are cached
  h.byId.get('prompt').value = 'a'.repeat(200);
  h.ctx.renderSendButton();
  assert.equal(h.getComputedStyleCalls(), 0, 'typing uses cached inlineWidth and font');
  assert.equal(h.byId.get('composer').classList.contains('composer-expanded'), true);

  // Resize and fonts.ready invalidate cached measurements
  h.setInlineWidth('2000px');
  h.triggerWindowEvent('resize');
  assert.ok(h.getComputedStyleCalls() > 0, 'window resize invalidates cached measurements');
  assert.equal(h.byId.get('composer').classList.contains('composer-expanded'), false);

  h.resetComputedStyleCalls();
  await h.resolveFonts();
  assert.ok(h.getComputedStyleCalls() > 0, 'fonts.ready invalidates cached select and composer widths');
});

test('Requirement 4a: message windowing, scroll-preserving expansion, chat switch reset, Ctrl+F and Batch report expansion', () => {
  const h = createHarness();
  const makeItems = (count, prefix) => Array.from({ length: count }, (_, i) => ({
    id: `${prefix}-${i}`,
    type: i % 2 === 0 ? 'userMessage' : 'agentMessage',
    createdAt: 1000 + i,
    ...(i % 2 === 0 ? { content: [{ type: 'text', text: `Message ${prefix} ${i}` }] } : { text: `Reply ${prefix} ${i}` }),
  }));

  const s1 = { id: 's1', routes: [], items: makeItems(200, 's1') };
  const s2 = { id: 's2', routes: [], items: makeItems(120, 's2') };
  h.ctx.applyState(h.makeState([s1, s2]));

  const messagesEl = h.byId.get('messages');
  const conv = h.byId.get('conversation');
  assert.equal(messagesEl.children.length, 81, 'renders 80 newest messages + 1 top load-older button');
  assert.equal(messagesEl.firstElementChild.classList.contains('load-older-messages'), true);
  assert.equal(messagesEl.firstElementChild.textContent, 'Show 80 earlier messages');
  assert.doesNotMatch(messagesEl.innerHTML, /Message s1 0\b/);
  assert.match(messagesEl.innerHTML, /Reply s1 199\b/);

  // Click button to load 80 more while preserving scroll position
  conv.scrollHeight = 4000;
  conv.scrollTop = 50;
  const origRender = h.ctx.renderMessages;
  // Simulate scrollHeight growth during expansion
  const btn = messagesEl.firstElementChild;
  const origScrollTo = conv.scrollTo.bind(conv);
  let expandedDeltaApplied = false;
  conv.scrollTo = opts => {
    origScrollTo(opts);
    if (opts?.behavior === 'instant') expandedDeltaApplied = true;
  };
  // Intercept renderMessages so scrollHeight increases before delta calculation
  conv.scrollHeight = 4000;
  h.ctx.expandMessageWindow = (step => {
    const origExpand = h.ctx.expandMessageWindow;
    return () => origExpand(step);
  })(80);
  // Actually test real button onclick while updating scrollHeight in a getter/mock:
  let simHeight = 4000;
  Object.defineProperty(conv, 'scrollHeight', {
    get: () => 4000 + Math.max(0, messagesEl.children.length - 81) * 40,
    set: () => {},
    configurable: true,
  });
  conv.scrollTop = 50;
  btn.click();
  assert.equal(messagesEl.children.length, 161, 'expanded by 80 messages');
  assert.equal(messagesEl.firstElementChild.textContent, 'Show 40 earlier messages');
  assert.equal(conv.scrollTop, 50 + 80 * 40, 'scrollTop adjusted by exact scrollHeight delta');
  assert.equal(expandedDeltaApplied, true);

  // Scrolling near top (< 160) while not following expands remaining 40 messages
  conv.scrollTop = 300;
  conv.dispatchEvent({ type: 'scroll' });
  conv.scrollTop = 100; // top < lastTop => chatFollowing = false, top < 160 => expand
  conv.dispatchEvent({ type: 'scroll' });
  assert.equal(messagesEl.children.length, 200, 'all 200 messages rendered and load-older button removed');
  assert.equal(messagesEl.firstElementChild.classList.contains('load-older-messages'), false);

  // Switching chats resets window to 80 and cleans up old nodes
  h.ctx.selectSession('s2');
  assert.equal(messagesEl.children.length, 81, 'switched chat resets window to 80 + load-older button');
  assert.doesNotMatch(messagesEl.innerHTML, /Reply s1 199/);
  assert.match(messagesEl.innerHTML, /Reply s2 119/);

  // Ctrl+F expands all messages so oldest message is found
  h.byId.get('chat-find-input').value = 'Message s2 0';
  h.ctx.openChatFind();
  assert.equal(messagesEl.children.length, 120, 'openChatFind expands all hidden messages');
  assert.equal(h.byId.get('chat-find-count').textContent, '1 of 1');

  // Switch back to s1 (with a batch report in oldest item) and verify Batch report jump expands all
  s1.items[0].hubBatch = { id: 'batch-1' };
  const batchReport = { id: 'batch-1', sessionId: 's1', requested: 1, summary: '1 done', entries: [] };
  h.ctx.applyState(h.makeState([s1, s2], { batchReports: { 'batch-1': batchReport } }));
  h.ctx.selectSession('s1');
  assert.equal(messagesEl.children.length, 81, 's1 back to 80 + button');
  const jumpBtn = [...h.byId.get('job-activity-list').children].find(c => c.textContent === 'Batch report');
  assert.ok(jumpBtn, 'Batch report button present');
  jumpBtn.click();
  assert.equal(messagesEl.children.length, 200, 'Batch report jump expands all messages');
  assert.equal(messagesEl.querySelector('.batch-report').open, true);
});

test('Requirement 4b: incremental streaming Markdown matches canonical renderMarkdown and preserves prefix nodes & linkedImages', () => {
  const h = createHarness();
  const sample = [
    '# Title',
    'Intro paragraph with **bold** and `ui/app.js:10` and inline $a$ and \\(x^2\\). ' + 'Longer streaming context sentence. '.repeat(12),
    '```js\nconst a = 1;\n\nconst b = 2;\n```',
    '- item 1\n\n  continuation para\n\n- item 2',
    '1. ordered 1\n2. ordered 2',
    '| Col A | Col B |\n| --- | --- |\n| 1 | 2 |',
    '> blockquote line 1\n> line 2',
    '$$E = mc^2$$\n\n![alt text](docs/img.png)\n\nFinal streaming paragraph with `src/main.cjs`',
  ].join('\n\n');

  // Simulate progressive character/chunk streaming into a live message node
  const streamBody = h.documentMock.createElement('div');
  const images = new Map();
  let capturedPrefixNode = null;
  const steps = [];
  for (let len = 500; len <= sample.length; len += 35) steps.push(sample.slice(0, len));
  if (steps.at(-1) !== sample) steps.push(sample);

  for (const chunk of steps) {
    h.ctx.renderStreamingMarkdown(streamBody, chunk, images);
    if (!capturedPrefixNode && streamBody.childNodes.length >= 2 && streamBody._stream) {
      capturedPrefixNode = streamBody.childNodes[0];
    }
    const canonicalBody = h.documentMock.createElement('div');
    h.ctx.renderMarkdown(canonicalBody, chunk, new Map());
    assert.equal(streamBody.innerHTML, canonicalBody.innerHTML, `stream HTML matches canonical at length ${chunk.length}`);
  }
  assert.ok(capturedPrefixNode && streamBody.childNodes[0] === capturedPrefixNode, 'prefix DOM node stayed mounted without replacement');
  assert.equal(images.has('docs/img.png'), true, 'linked image cached once in images map');

  // Mid-stream edit in prefix falls back cleanly and still matches canonical
  const edited = sample.replace('Intro paragraph', 'Edited intro paragraph');
  h.ctx.renderStreamingMarkdown(streamBody, edited, images);
  const canonicalEdited = h.documentMock.createElement('div');
  h.ctx.renderMarkdown(canonicalEdited, edited, new Map());
  assert.equal(streamBody.innerHTML, canonicalEdited.innerHTML, 'mid-stream prefix edit matches canonical HTML');

  // Test renderMessages switching from streaming -> finished runs final canonical renderMarkdown
  const longText = 'First paragraph '.repeat(35) + '\n\nSecond paragraph streaming';
  const session = {
    id: 's-stream',
    turnId: 'turn-1',
    routes: [],
    items: [{ id: 'a1', type: 'agentMessage', turnId: 'turn-1', text: longText }],
  };
  h.ctx.applyState(h.makeState([session], { busy: 's-stream' }));
  const node = h.byId.get('messages').children[0];
  const bodyDuringStream = node.querySelector('.message-body');
  assert.ok(bodyDuringStream._stream, 'streaming message uses incremental split');
  const linkedImagesRef = node.linkedImages;

  // Finish streaming (busy becomes null, same item object!)
  session.turnId = null;
  h.ctx.applyState(h.makeState([session], { busy: null }));
  const bodyAfterStream = node.querySelector('.message-body');
  assert.equal(bodyAfterStream._stream, null, 'final canonical renderMarkdown cleared streaming state');
  assert.equal(node.linkedImages, linkedImagesRef, 'node.linkedImages preserved across stream completion');
});

test('Requirement 5: incremental chatAlertEntries and chatItemStats match full scans across appends, tail edits, prefix edits, and clears', () => {
  const h = createHarness();
  const ALERT_TOOLS = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'webSearch', 'imageGeneration']);
  const naiveAlerts = chat => {
    const entries = [];
    let at = chat.created || 0;
    for (const item of chat.items) {
      at = Math.max(at, item.createdAt || 0);
      const alert = !item.internal && h.ctx.alertOf(item);
      if (alert?.title && !(ALERT_TOOLS.has(item.type) && alert.level === 'info')) {
        entries.push({ ...alert, key: item.id, at, chat: chat.title });
      }
    }
    return { title: chat.title, created: chat.created, entries, at };
  };
  const naiveStats = chat => {
    let lastUserAt = 0;
    let latestReply;
    const pendingReplies = [];
    const comparisonBatches = new Set();
    for (const item of chat.items) {
      if (item.type === 'userMessage' && !item.routineRun && item.createdAt > lastUserAt) lastUserAt = item.createdAt;
      if (item.text && ((item.type === 'agentMessage' && item.phase !== 'commentary') ||
        (item.type === 'agentResult' && !item.internal && !item.superseded))) latestReply = item;
      if (item.pendingReply) pendingReplies.push(item.pendingReply);
      if (item.comparisonId && item.hubBatch) comparisonBatches.add(item.hubBatch.id);
    }
    return { hasPendingReply: pendingReplies.length > 0, pendingReplies, comparisonBatches, lastUserAt, latestReply };
  };

  const baseItems = [
    { id: 'u1', type: 'userMessage', createdAt: 100, content: [{ type: 'text', text: 'hi' }] },
    { id: 'c1', type: 'commandExecution', command: 'npm test', exitCode: 1, createdAt: 200 },
    { id: 'a1', type: 'agentMessage', text: 'Working on it', createdAt: 300 },
  ];
  const clone = v => JSON.parse(JSON.stringify(v));
  const assertMatches = (chat, label) => {
    assert.deepEqual(clone(h.ctx.chatAlertEntries(chat)), clone(naiveAlerts(chat)), `alerts match: ${label}`);
    const actualStats = h.ctx.chatItemStats(chat);
    const expectedStats = naiveStats(chat);
    assert.deepEqual(clone({ ...actualStats, comparisonBatches: [...actualStats.comparisonBatches] }),
      clone({ ...expectedStats, comparisonBatches: [...expectedStats.comparisonBatches] }), `stats match: ${label}`);
  };

  let chat = { id: 'c-inc', title: 'Chat 1', created: 50, items: baseItems };
  assertMatches(chat, 'initial');

  // Append item (new array reference, same prefix refs)
  chat = { ...chat, items: [...chat.items, { id: 'a2', type: 'agentMessage', text: 'Part 1', createdAt: 400 }] };
  assertMatches(chat, 'append');

  // Verify prefix alertOf is NOT re-called on tail edit!
  let alertCalls = 0;
  const origAlertOf = h.ctx.alertOf;
  chat = { ...chat, items: [...chat.items.slice(0, 3), { id: 'a2', type: 'agentMessage', text: 'Part 1 + 2', createdAt: 450, pendingReply: { id: 'p1', agentReply: true } }] };
  h.ctx.alertOf = item => { alertCalls++; return origAlertOf(item); };
  const tailAlerts = h.ctx.chatAlertEntries(chat);
  h.ctx.alertOf = origAlertOf;
  assert.equal(alertCalls, 1, 'tail edit scanned only the 1 changed tail item for alerts');
  assert.deepEqual(clone(tailAlerts), clone(naiveAlerts(chat)), 'alerts match: tail edit');
  assertMatches(chat, 'tail edit');

  // Prefix edit (index 0 replaced, item 1 replaced)
  chat = {
    ...chat,
    items: [
      { id: 'u1', type: 'userMessage', createdAt: 500, error: 'boom', content: [{ type: 'text', text: 'hi' }] },
      { id: 'c1', type: 'commandExecution', command: 'npm test', exitCode: 0, createdAt: 200 },
      chat.items[2],
      { ...chat.items[3], comparisonId: 'cmp1', hubBatch: { id: 'b1' } },
    ],
  };
  assertMatches(chat, 'prefix edit');

  // Title change
  chat = { ...chat, title: 'Renamed chat', items: chat.items.slice() };
  assertMatches(chat, 'title change');

  // Clear items
  chat = { ...chat, items: [] };
  assertMatches(chat, 'cleared');
});

test('Requirement 5: findObserver throttles during streaming and runs immediately on idle or input', async () => {
  const h = createHarness();
  const session = {
    id: 's-find',
    turnId: 't1',
    routes: [],
    items: [{ id: 'a1', type: 'agentMessage', turnId: 't1', text: 'alpha one' }],
  };
  h.ctx.applyState(h.makeState([session], { busy: 's-find' }));
  h.ctx.openChatFind();
  const input = h.byId.get('chat-find-input');
  input.value = 'alpha';
  input.dispatchEvent({ type: 'input' });
  assert.equal(h.byId.get('chat-find-count').textContent, '1 of 1', 'typing updates find immediately');

  // Simulate two streaming mutations in quick succession; second should be throttled (~200ms)
  const observer = h.mutationObservers.findLast(o => o.observing);
  assert.ok(observer, 'findObserver is active');
  const msgNode = h.byId.get('messages').querySelector('.message-body');
  msgNode.textContent = 'alpha one alpha two';
  observer.cb([]);
  await new Promise(r => setTimeout(r, 20));
  h.flushRaf();
  assert.equal(h.byId.get('chat-find-count').textContent, '1 of 2', 'first streaming mutation updates on leading edge');

  msgNode.textContent = 'alpha one alpha two alpha three';
  observer.cb([]);
  await new Promise(r => setTimeout(r, 30));
  h.flushRaf();
  assert.equal(h.byId.get('chat-find-count').textContent, '1 of 2', 'rapid follow-up streaming mutation throttled');

  await new Promise(r => setTimeout(r, 210));
  h.flushRaf();
  assert.equal(h.byId.get('chat-find-count').textContent, '1 of 3', 'throttled trailing update completes after ~200ms');

  // When idle, runs on next rAF without 200ms delay
  h.ctx.applyState(h.makeState([{ ...session, turnId: null }], { busy: null }));
  h.byId.get('messages').querySelector('.message-body').textContent = 'alpha one alpha two alpha three alpha four';
  observer.cb([]);
  h.flushRaf();
  assert.equal(h.byId.get('chat-find-count').textContent, '1 of 4', 'idle mutation runs on next rAF');
});

test('review regressions: immutable chatItemStats prefix, scrolled-up window anchor, open <details> HTML split, and cache pruning', () => {
  const h = createHarness();

  // 1) chatItemStats prefix collections must stay immutable when the last item has pendingReply / comparisonId.
  const firstPending = { id: 'i1', type: 'agentResult', pendingReply: { id: 'p1', agentReply: true }, comparisonId: 'cmp1', hubBatch: { id: 'b1' } };
  const secondPending = { id: 'i2', type: 'agentResult', pendingReply: { id: 'p2', agentReply: true }, comparisonId: 'cmp2', hubBatch: { id: 'b2' } };
  let chat = { id: 'c-mut', items: [firstPending, secondPending] };
  assert.deepEqual(Array.from(h.ctx.chatItemStats(chat).pendingReplies, p => p.id), ['p1', 'p2']);
  assert.deepEqual([...h.ctx.chatItemStats(chat).comparisonBatches], ['b1', 'b2']);
  // Clear pendingReply and comparisonId on last item (simulating chatDelta replacing tail item).
  chat = { id: 'c-mut', items: [firstPending, { id: 'i2', type: 'agentResult' }] };
  assert.deepEqual(Array.from(h.ctx.chatItemStats(chat).pendingReplies, p => p.id), ['p1'], 'clearing last pendingReply does not leak p2 from prefix');
  assert.deepEqual([...h.ctx.chatItemStats(chat).comparisonBatches], ['b1'], 'clearing last comparisonBatch does not leak b2 from prefix');

  // 2) Scrolled-up message window anchors top message ID so incoming messages do not evict what the user is reading.
  const items = Array.from({ length: 120 }, (_, i) => ({ id: 'm-' + i, type: 'agentMessage', text: 'msg ' + i }));
  const sess = { id: 's-anchor', routes: [], items };
  h.ctx.applyState(h.makeState([sess]));
  // Scroll up so chatFollowing becomes false; first shown item is m-40.
  const conv = h.byId.get('conversation');
  conv.scrollHeight = 5000;
  conv.scrollTop = 4500; conv.dispatchEvent({ type: 'scroll' });
  conv.scrollTop = 3000; conv.dispatchEvent({ type: 'scroll' });
  assert.equal(vm.runInContext('chatFollowing', h.ctx), false, 'scrolling up turns follow mode off');
  // Append 10 new incoming messages while scrolled up.
  const nextItems = [...items, ...Array.from({ length: 10 }, (_, i) => ({ id: 'm-' + (120 + i), type: 'agentMessage', text: 'new ' + i }))];
  h.ctx.applyState(h.makeState([{ ...sess, items: nextItems }]));
  assert.equal(vm.runInContext('messageNodes.has("m-40")', h.ctx), true, 'anchored top message m-40 stays mounted while scrolled up');
  assert.equal(vm.runInContext('messageNodes.has("m-129")', h.ctx), true, 'newest incoming message m-129 is also rendered');

  // 3) splitStreamingMarkdown must not split across a blank line inside an open <details> HTML block.
  const openDetails = '<details><summary>Long disclosure</summary>\n\n' + 'Paragraph inside details. '.repeat(25) + '\n\nSecond paragraph inside details.</details>';
  const split = h.ctx.splitStreamingMarkdown(openDetails);
  assert.equal(split.prefix, '', 'does not split inside open <details> block');
  const closedThenNext = openDetails + '\n\nTrailing paragraph after details block.';
  const splitClosed = h.ctx.splitStreamingMarkdown(closedThenNext);
  assert.ok(splitClosed.prefix.includes('</details>'), 'splits cleanly only after </details> closes');
  assert.equal(splitClosed.tail, 'Trailing paragraph after details block.');

  // 4) pruneChatCaches evicts deleted chats from chatAlertsById and chatStatsById.
  const tempChat = { id: 'temp-chat-1', items: [{ id: 'u1', type: 'userMessage', createdAt: 100, content: [{ type: 'text', text: 'hi' }] }] };
  h.ctx.chatAlertEntries(tempChat);
  h.ctx.chatItemStats(tempChat);
  assert.equal(vm.runInContext('chatAlertsById.has("temp-chat-1")', h.ctx), true);
  assert.equal(vm.runInContext('chatStatsById.has("temp-chat-1")', h.ctx), true);
  h.ctx.applyState(h.makeState([{ id: 's-anchor', routes: [], items: nextItems }]));
  assert.equal(vm.runInContext('chatAlertsById.has("temp-chat-1")', h.ctx), false, 'deleted session pruned from chatAlertsById');
  assert.equal(vm.runInContext('chatStatsById.has("temp-chat-1")', h.ctx), false, 'deleted session pruned from chatStatsById');
});

test('chatAlertEntries and chatItemStats fast-path empty/archived chats, clear stale caches, and resume scanning on new items', () => {
  const h = createHarness();

  // 1) Empty / archived sessions (with fresh [] each snapshot) share immutable empty results and do not populate ID caches.
  const empty1 = { id: 'arch-empty', title: 'Archived', created: 123, items: [] };
  const empty2 = { id: 'arch-empty', title: 'Archived', created: 123, items: [] };
  const a1 = h.ctx.chatAlertEntries(empty1);
  const a2 = h.ctx.chatAlertEntries(empty2);
  assert.equal(a1.entries, a2.entries, 'empty chats share frozen entries array');
  assert.equal(Object.isFrozen(a1.entries), true);
  assert.equal(a1.entries.length, 0);
  assert.equal(a1.at, 123);
  assert.equal(vm.runInContext('chatAlertsById.has("arch-empty")', h.ctx), false, 'empty chat does not churn chatAlertsById');

  const s1 = h.ctx.chatItemStats(empty1);
  const s2 = h.ctx.chatItemStats(empty2);
  const sNull = h.ctx.chatItemStats(null);
  assert.equal(s1, s2, 'empty chats share EMPTY_CHAT_STATS');
  assert.equal(s1, sNull, 'null chat also returns EMPTY_CHAT_STATS');
  assert.equal(Object.isFrozen(s1), true);
  assert.equal(Object.isFrozen(s1.pendingReplies), true);
  assert.equal(s1.hasPendingReply, false);
  assert.equal(s1.lastUserAt, 0);
  assert.equal(s1.latestReply, undefined);
  assert.equal(s1.comparisonBatches.size, 0);
  assert.equal(vm.runInContext('chatStatsById.has("arch-empty")', h.ctx), false, 'empty chat does not churn chatStatsById');

  // 2) Transition non-empty -> empty evicts stale cache entries cleanly.
  const active = {
    id: 'chat-clear-resume',
    title: 'Active',
    created: 50,
    items: [
      { id: 'u1', type: 'userMessage', createdAt: 200, content: [{ type: 'text', text: 'hello' }] },
      { id: 'c1', type: 'commandExecution', command: 'npm test', exitCode: 1, createdAt: 250 },
      { id: 'a1', type: 'agentMessage', text: 'first reply', createdAt: 300, pendingReply: { id: 'p1', agentReply: true }, comparisonId: 'cmp1', hubBatch: { id: 'b1' } },
    ],
  };
  const activeAlerts = h.ctx.chatAlertEntries(active);
  const activeStats = h.ctx.chatItemStats(active);
  assert.equal(activeAlerts.entries.length, 1);
  assert.equal(activeAlerts.entries[0].key, 'c1');
  assert.equal(activeStats.hasPendingReply, true);
  assert.equal(activeStats.lastUserAt, 200);
  assert.equal(activeStats.latestReply.id, 'a1');
  assert.equal(activeStats.comparisonBatches.has('b1'), true);
  assert.equal(vm.runInContext('chatAlertsById.has("chat-clear-resume")', h.ctx), true);
  assert.equal(vm.runInContext('chatStatsById.has("chat-clear-resume")', h.ctx), true);

  const cleared = { ...active, items: [] };
  const clearedAlerts = h.ctx.chatAlertEntries(cleared);
  const clearedStats = h.ctx.chatItemStats(cleared);
  assert.equal(clearedAlerts.entries.length, 0);
  assert.equal(clearedAlerts.at, 50);
  assert.equal(clearedStats, s1);
  assert.equal(vm.runInContext('chatAlertsById.has("chat-clear-resume")', h.ctx), false, 'stale alert cache cleared on non-empty -> empty');
  assert.equal(vm.runInContext('chatStatsById.has("chat-clear-resume")', h.ctx), false, 'stale stats cache cleared on non-empty -> empty');

  // 3) Adding items back resumes normal scanning cleanly without stale remnants.
  const resumed = {
    ...active,
    items: [
      { id: 'u2', type: 'userMessage', createdAt: 900, content: [{ type: 'text', text: 'again' }] },
      { id: 'a2', type: 'agentMessage', text: 'fresh reply', createdAt: 950 },
      { id: 'n2', type: 'notice', text: 'Resumed notice', createdAt: 960 },
    ],
  };
  const resumedAlerts = h.ctx.chatAlertEntries(resumed);
  const resumedStats = h.ctx.chatItemStats(resumed);
  assert.equal(resumedAlerts.entries.length, 1);
  assert.equal(resumedAlerts.entries[0].key, 'n2');
  assert.equal(resumedAlerts.at, 960);
  assert.equal(resumedStats.hasPendingReply, false);
  assert.equal(resumedStats.lastUserAt, 900);
  assert.equal(resumedStats.latestReply.id, 'a2');
  assert.equal(resumedStats.comparisonBatches.size, 0);
  assert.equal(vm.runInContext('chatAlertsById.has("chat-clear-resume")', h.ctx), true);
  assert.equal(vm.runInContext('chatStatsById.has("chat-clear-resume")', h.ctx), true);
});
