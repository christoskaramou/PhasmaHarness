const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const zlib = require('node:zlib');
const { randomBytes, randomUUID } = require('node:crypto');
const { RemoteRunner, remoteKey, originValue } = require('../src/remote.cjs');
const { RemoteSettings } = require('../src/remote-settings.cjs');
const { ArtifactDownloads } = require('../src/artifact-downloads.cjs');
const { inspect } = require('../src/artifacts.cjs');

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function fixture(t, invoke = async (method, args) => ({ method, args }), options = {}) {
  const key = randomBytes(32).toString('base64url');
  const remote = new RemoteRunner({ key, invoke, snapshot: () => ({ jobs: ['kept'] }) });
  await remote.listen({ port: 0, ...options });
  t.after(() => remote.close());
  const url = `http://127.0.0.1:${remote.port}`;
  const request = (route, value, token, headers = {}) => new Promise((resolve, reject) => {
    const body = value === undefined ? null : JSON.stringify(value);
    const req = http.request(url + route, {
      method: body === null ? 'GET' : 'POST', signal: AbortSignal.timeout(5000),
      headers: { Origin: remote.origin, Host: new URL(remote.origin).host,
        ...(body === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }),
        ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode, headers: res.headers })));
    });
    req.on('error', reject); req.end(body);
  });
  const pair = async () => {
    const response = await request('/api/pair', { key });
    assert.equal(response.status, 200);
    return (await response.json()).token;
  };
  const call = (token, client, method, args = []) => request('/api/call', { client, method, args }, token);
  return { remote, key, url, request, pair, call };
}

async function stream(f, token, client) {
  const abort = new AbortController();
  const response = await fetch(`${f.url}/api/events?client=${client}`, { headers: { Authorization: 'Bearer ' + token }, signal: abort.signal });
  assert.equal(response.status, 200);
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let buffer = '';
  return { close() { abort.abort(); reader.cancel().catch(() => {}); }, async next() {
    for (;;) {
      const end = buffer.indexOf('\n\n');
      if (end >= 0) {
        const event = buffer.slice(0, end); buffer = buffer.slice(end + 2);
        if (event.startsWith(':')) continue;
        return { type: /^event: (.+)$/m.exec(event)?.[1], value: JSON.parse(/^data: (.+)$/m.exec(event)[1]) };
      }
      let timer;
      try {
        const value = await Promise.race([reader.read(), new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Timed out waiting for browser event.')), 3000);
        })]);
        if (value.done) return null;
        buffer += decoder.decode(value.value, { stream: true });
      } finally { clearTimeout(timer); }
    }
  } };
}

async function downloads(t, bytes = Buffer.from('published result')) {
  const f = await fixture(t);
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'harness-remote-download-')));
  const workspace = path.join(directory, 'project'); fs.mkdirSync(workspace);
  const filename = path.join(workspace, 'Αποτέλεσμα.bin'); fs.writeFileSync(filename, bytes);
  const manager = new ArtifactDownloads(path.join(directory, 'credentials.artifact-downloads'));
  const record = await inspect(workspace, path.basename(filename));
  f.remote.artifactDownload = (_args, signal) => manager.prepare(record, signal);
  t.after(async () => {
    await f.remote.close(); await manager.close();
    assert.equal(path.dirname(directory), fs.realpathSync(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith('harness-remote-download-'));
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const token = await f.pair(), client = randomUUID();
  const prepare = async () => {
    const response = await f.call(token, client, 'artifactDownload', [{ action: 'download' }]);
    assert.equal(response.status, 200, await response.clone().text());
    return (await response.json()).result;
  };
  return { ...f, manager, record, filename, token, client, prepare };
}

test('browser downloads require authenticated preparation, expose only one immutable file and reject cross-origin or replayed links', async t => {
  const f = await downloads(t);
  assert.equal((await f.call(null, f.client, 'artifactDownload', [{ action: 'download' }])).status, 401);
  assert.equal((await f.call(f.token, f.client, 'artifactAction', [{ action: 'folder' }])).status, 400);
  const link = await f.prepare();
  assert.match(link.url, /^\/api\/download\/[A-Za-z0-9_-]{43}$/);
  assert.ok(link.expires > Date.now() && link.expires <= Date.now() + 60000);
  assert.equal((await f.request(link.url, undefined, null, { Origin: 'https://attacker.example' })).status, 403);
  assert.equal((await f.request(link.url, undefined, null, { Host: 'attacker.example' })).status, 403);
  assert.equal((await f.request('/api/download/' + randomBytes(32).toString('base64url'))).status, 404);
  assert.equal((await f.request(link.url + '?path=../credentials.phasma-remote')).status, 404);
  fs.writeFileSync(f.filename, 'a later source change');
  const response = await f.request(link.url);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), 'published result');
  assert.equal(response.headers.get('etag'), '"' + f.record.sha256 + '"');
  assert.equal(response.headers.get('content-length'), String(f.record.size));
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(response.headers.get('content-disposition'), /attachment;.*filename\*=UTF-8''%/);
  assert.equal((await f.request(link.url)).status, 404, 'a consumed capability cannot be reused');
  for (let i = 0; i < 40 && f.manager.busy; i++) await pause(25);
  assert.equal(f.manager.busy, false);
  assert.equal((await f.request('/api/status')).status, 401, 'the file capability grants no runner access');
});

test('expiry, logout, revocation and Stop release unused download snapshots without disabling future downloads', async t => {
  const f = await downloads(t);
  const expired = await f.prepare();
  f.remote.downloads.get(expired.url.split('/').at(-1)).expires = Date.now() - 1;
  assert.equal((await f.request(expired.url)).status, 410);
  assert.equal(f.manager.busy, false);
  const stopped = await f.prepare();
  await f.remote.stopDownloads();
  assert.equal((await f.request(stopped.url)).status, 404);
  assert.equal(f.manager.busy, false);
  const loggedOut = await f.prepare();
  assert.equal((await f.request('/api/logout', {}, f.token)).status, 200);
  assert.equal((await f.request(loggedOut.url)).status, 404);
  assert.equal(f.manager.busy, false);
  const token = await f.pair();
  const response = await f.call(token, f.client, 'artifactDownload', [{ action: 'download' }]);
  assert.equal(response.status, 200);
  const revoked = (await response.json()).result;
  await f.remote.revokeSessions();
  assert.equal((await f.request(revoked.url)).status, 404);
  assert.equal(f.manager.busy, false);
});

test('Stop and server shutdown cancel preparation, while logout interrupts an already streaming file', async t => {
  const f = await downloads(t, Buffer.alloc(16 * 1024 * 1024, 27));
  const prepare = f.remote.artifactDownload;
  let entered;
  const started = new Promise(resolve => { entered = resolve; });
  f.remote.artifactDownload = (_args, signal) => new Promise((_, reject) => {
    entered(); signal.addEventListener('abort', () => reject(new Error('Preparation cancelled.')), { once: true });
  });
  const pending = f.call(f.token, f.client, 'artifactDownload', [{ action: 'download' }]);
  await started; await f.remote.stopDownloads();
  assert.equal((await pending).status, 400);
  assert.equal(f.remote.downloads.size, 0);
  f.remote.artifactDownload = prepare;
  const link = await f.prepare();
  let request;
  const response = await new Promise((resolve, reject) => {
    request = http.get(f.url + link.url, res => { res.pause(); res.on('error', () => {}); resolve(res); });
    request.once('error', reject);
  });
  t.after(() => request.destroy());
  assert.equal(response.statusCode, 200);
  assert.equal(f.manager.active.size, 1);
  assert.equal((await f.request(link.url)).status, 404, 'a capability is single-use even before its first stream finishes');
  const closed = new Promise(resolve => response.once('close', resolve));
  await f.request('/api/logout', {}, f.token);
  response.resume(); await closed;
  assert.equal(response.complete, false, 'revocation must end an incomplete transfer');
  assert.equal(f.manager.busy, false);
  const token = await f.pair();
  let closing;
  const shutdownEntered = new Promise(resolve => { closing = resolve; });
  f.remote.artifactDownload = (_args, signal) => new Promise((_, reject) => {
    closing(); signal.addEventListener('abort', () => reject(new Error('Shutdown cancelled.')), { once: true });
  });
  const shutdownRequest = f.call(token, f.client, 'artifactDownload', [{ action: 'download' }]).catch(() => null);
  await shutdownEntered; await f.remote.close(); await shutdownRequest;
  assert.equal(f.remote.downloads.size, 0);
  assert.equal(f.manager.busy, false);
});

test('a disconnected preparation request cancels its snapshot instead of retaining an unreachable download', async t => {
  const f = await downloads(t);
  let entered, cancelled;
  const started = new Promise(resolve => { entered = resolve; });
  const aborted = new Promise(resolve => { cancelled = resolve; });
  f.remote.artifactDownload = (_args, signal) => new Promise((_, reject) => {
    entered();
    signal.addEventListener('abort', () => { cancelled(); reject(new Error('Disconnected.')); }, { once: true });
  });
  const body = JSON.stringify({ client: f.client, method: 'artifactDownload', args: [{ action: 'download' }] });
  const request = http.request(f.url + '/api/call', { method: 'POST', headers: {
    Origin: f.remote.origin, Authorization: 'Bearer ' + f.token, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
  } });
  request.on('error', () => {}); request.end(body);
  await started; request.destroy();
  await Promise.race([aborted, pause(1000).then(() => { throw new Error('Disconnected preparation was not cancelled.'); })]);
  for (let i = 0; i < 40 && f.remote.downloads.size; i++) await pause(25);
  assert.equal(f.remote.downloads.size, 0);
});

test('desktop remote keys are sealed with OS key protection and plaintext keys migrate', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-remote-sealed-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const flip = value => Buffer.from(String(value)).map(byte => byte ^ 0x5a);
  const encryption = { isEncryptionAvailable: () => true, encryptString: flip, decryptString: bytes => flip(bytes.toString('latin1')).toString() };
  const plain = path.join(directory, 'credentials.phasma-remote'), sealed = path.join(directory, 'credentials.phasma-remote.enc');
  const old = remoteKey(directory);
  const settings = new RemoteSettings(directory, encryption);
  assert.equal(settings.key(), old);
  assert.equal(fs.existsSync(plain), false);
  assert.equal(fs.readFileSync(sealed).includes(old), false);
  assert.equal(new RemoteSettings(directory, encryption).key(), old);
  const replacement = settings.resetKey();
  assert.notEqual(replacement, old);
  assert.equal(settings.key(), replacement);
  assert.equal(fs.existsSync(plain), false);
  assert.equal(fs.readFileSync(sealed).includes(replacement), false);
  assert.throws(() => new RemoteSettings(directory, { isEncryptionAvailable: () => false }).key(), /key protection is unavailable/);
  fs.writeFileSync(sealed, 'garbage');
  assert.throws(() => settings.key(), /could not be decrypted|invalid/);
  assert.match(settings.resetKey(), /^[A-Za-z0-9_-]{43}$/);
});

test('remote keys persist privately, reject linked or malformed secrets and only allow HTTPS or local origins', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-remote-key-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const key = remoteKey(directory), file = path.join(directory, 'credentials.phasma-remote');
  assert.match(key, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(remoteKey(directory), key);
  await assert.rejects(require('../src/artifacts.cjs').inspect(directory, path.basename(file)), /private credential/);
  const replacement = remoteKey(directory, true);
  assert.notEqual(replacement, key);
  assert.equal(remoteKey(directory), replacement);
  fs.linkSync(file, path.join(directory, 'linked'));
  assert.throws(() => remoteKey(directory), /private ordinary file/);
  fs.unlinkSync(path.join(directory, 'linked'));
  fs.writeFileSync(file, 'wrong');
  assert.throws(() => remoteKey(directory), /private ordinary file/);
  assert.equal(originValue('https://runner.example/'), 'https://runner.example');
  assert.equal(originValue('http://127.0.0.1:8788'), 'http://127.0.0.1:8788');
  for (const origin of ['http://example.com', 'https://user:password@example.com', 'https://example.com/path',
    'https://example.com/?key=secret', 'https://example.com/#secret', 'file:///tmp/test'])
    assert.throws(() => originValue(origin));
});

test('remote pairing, tokens, origins and explicit command boundaries protect runner data and desktop-only operations', async t => {
  const calls = [];
  const f = await fixture(t, async (method, args) => { calls.push({ method, args }); return { saved: true }; });
  const client = randomUUID();
  assert.equal((await f.call(null, client, 'bootstrap')).status, 401);
  assert.equal((await f.request('/api/pair', { key: 'wrong' })).status, 401);
  assert.equal((await f.request('/api/pair', { key: f.key }, null, { Origin: 'https://attacker.example' })).status, 403);
  assert.equal((await f.request('/api/pair', { key: f.key }, null, { Origin: '' })).status, 403);
  assert.equal((await f.request('/api/pair', { key: f.key }, null, { Host: 'attacker.example' })).status, 403);
  assert.equal((await f.request('/api/pair', { key: f.key }, null, { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await f.request('/api/pair', { key: 'x'.repeat(2048) })).status, 413);
  const paired = await f.request('/api/pair', { key: f.key });
  const token = (await paired.json()).token;
  assert.match(token, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.equal(paired.headers.get('set-cookie'), null, 'loopback cookies must not expose access to other local ports');
  assert.equal(paired.headers.get('cache-control'), 'no-store');
  assert.equal((await f.request('/api/status', undefined, null, { Cookie: 'phasma_remote=' + token })).status, 401);
  const response = await f.call(token, client, 'send', [{ id: 'chat', text: 'saved request' }]);
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).result, { saved: true });
  assert.deepEqual(calls, [{ method: 'send', args: [{ id: 'chat', text: 'saved request' }] }]);
  for (const method of ['providerKey', 'installProvider', 'voiceStart', 'quitRunner', 'remoteInfo', '__proto__'])
    assert.equal((await f.call(token, client, method)).status, 403, method);
  assert.equal(calls.length, 1);
  assert.equal((await f.request('/api/call', { client, method: 'preview', args: [null, 'text', null], undefinedArgs: [2] }, token)).status, 200);
  assert.deepEqual(calls.at(-1), { method: 'preview', args: [null, 'text', undefined] });
  assert.equal((await f.request('/api/call', { client, method: 'preview', args: ['keep'], undefinedArgs: [0] }, token)).status, 400);
  assert.equal((await f.request('/api/status', undefined, token + 'x')).status, 401);
  const payload = Buffer.from(JSON.stringify({ id: randomUUID(), expires: Date.now() - 1 })).toString('base64url');
  assert.equal((await f.request('/api/status', undefined, `${payload}.${f.remote.sign(payload)}`)).status, 401);
  assert.equal((await f.request('/api/logout', {}, token)).status, 200);
  assert.equal((await f.request('/api/status', undefined, token)).status, 401, 'logout revokes the old token, not only its browser copy');
});

test('public browser assets expose the UI with a network CSP, while source, keys, traversal and escaping links stay private', async t => {
  const f = await fixture(t);
  const redirected = await f.request('/');
  assert.equal(redirected.status, 302);
  assert.equal(redirected.headers.get('location'), '/ui/index.html');
  const response = await f.request('/ui/index.html');
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
  const html = await response.text();
  assert.match(html, /remote-api\.js/);
  assert.match(html, /connectors\.js/);
  assert.equal((await f.request('/ui/connectors.js')).status, 200);
  assert.match(html, /connect-src 'self'/);
  assert.doesNotMatch(html, /connect-src 'none'/);
  // Installable on a phone: the page links a manifest, served with its type, and its icons are public UI assets.
  assert.match(html, /<link rel="manifest" href="manifest\.webmanifest">/);
  const manifest = await f.request('/ui/manifest.webmanifest');
  assert.equal(manifest.status, 200);
  assert.equal(manifest.headers.get('content-type'), 'application/manifest+json');
  const app = await manifest.json();
  assert.deepEqual([app.start_url, app.scope, app.display, app.icons.map(icon => [icon.sizes, icon.purpose])],
    ['/ui/index.html', '/ui/', 'standalone', [['192x192', undefined], ['512x512', undefined], ['512x512', 'maskable']]]);
  for (const icon of app.icons)
    assert.equal((await f.request('/ui/' + icon.src)).headers.get('content-type'), 'image/png', icon.src);
  assert.ok(!html.includes(f.key));
  for (const resource of ['/src/main.cjs', '/credentials.phasma-remote', '/ui/..%2fsrc/main.cjs', '/node_modules/../package.json',
    '/ui/%5c..%5csrc%5cmain.cjs', '/ui/%00'])
    assert.equal((await f.request(resource)).status, 404, resource);
  assert.equal((await f.request('/node_modules/marked/lib/marked.umd.js')).status, 200);
  const origin = await fixture(t, undefined, { origin: 'https://runner.example' });
  const paired = await origin.request('/api/pair', { key: origin.key });
  assert.equal(paired.status, 200);
  assert.ok((await paired.json()).token);
  assert.equal(paired.headers.get('set-cookie'), null);
  assert.equal((await origin.request('/api/status', undefined, undefined, { Origin: 'https://other.example' })).status, 403);
});

test('independent browser commands and state streams preserve asynchronous Stop and reconnect with current saved state', async t => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const f = await fixture(t, async method => {
    if (method === 'send') return held;
    if (method === 'stop') { release({ stopped: true }); return { stopped: true }; }
  });
  const token = await f.pair(), client = randomUUID();
  const events = await stream(f, token, client); t.after(() => events.close());
  const first = await events.next();
  assert.deepEqual([first.type, first.value.jobs, typeof first.value.stateSeq], ['state', ['kept'], 'number']);
  const work = f.call(token, client, 'send', [{ id: 'chat', text: 'long job' }]);
  f.remote.broadcast('state', { jobs: ['active'], receipt: 'durable' });
  assert.equal((await events.next()).value.receipt, 'durable');
  assert.equal((await f.call(token, client, 'stop', ['chat'])).status, 200);
  assert.equal((await work).status, 200);
  events.close();
  await pause(20);
  const reconnected = await stream(f, token, client); t.after(() => reconnected.close());
  assert.deepEqual((await reconnected.next()).value.jobs, ['kept']);
});

// 2026-10-26: every update sent the phone the whole fleet uncompressed (65 MB to it within minutes), while the desktop
// window already got only the bots that changed.
test('a browser gets only the bots whose chats changed, and one that falls behind gets the newest state with nothing skipped', async t => {
  const chat = (id, count) => ({ id, status: 'idle', items: Array.from({ length: count }, (_, i) => ({ id: `${id}-${i}`, text: 'x'.repeat(200) })) });
  const bot = (revision, chatId, count) => ({ stateRevision: revision, sessions: [chat(chatId, count)] });
  let current = { agentStates: { a: bot(1, 'a1', 2), b: bot(1, 'b1', 3) }, settings: {} };
  const f = await fixture(t);
  f.remote.snapshot = () => current;
  const token = await f.pair(), client = randomUUID();
  const events = await stream(f, token, client); t.after(() => events.close());
  const first = (await events.next()).value;
  assert.deepEqual([first.agentStates.a.sessions.length, first.agentStates.b.sessions.length], [1, 1], 'the first state is complete');

  current = { agentStates: { a: bot(2, 'a1', 3), b: bot(1, 'b1', 3) }, settings: {} };
  f.remote.broadcast('state', current);
  const next = (await events.next()).value;
  assert.equal(next.agentStates.a.sessions[0].items.length, 3, 'the changed bot comes in full');
  assert.deepEqual([next.agentStates.b.sessionsKept, next.agentStates.b.sessions], [true, undefined], 'the unchanged one is left out');

  // Behind: two states arrive while the connection is full; on drain only the newest is sent, with both changes in it.
  const [entry] = f.remote.clients.values();
  entry.blocked = true;
  f.remote.broadcast('state', { agentStates: { a: bot(3, 'a1', 4), b: bot(1, 'b1', 3) }, settings: {} });
  f.remote.broadcast('state', { agentStates: { a: bot(3, 'a1', 4), b: bot(2, 'b1', 4) }, settings: {} });
  entry.out.emit('drain');
  const caught = (await events.next()).value;
  // A chat sent before carries only its new message (chatDelta, ui/agent-state.js); itemCount is its full length.
  const count = sent => sent?.itemCount ?? sent?.items.length;
  assert.deepEqual([count(caught.agentStates.a.sessions?.[0]), count(caught.agentStates.b.sessions?.[0])], [4, 4],
    'a change made while behind is not lost to the state that replaced it');
  assert.deepEqual(caught.agentStates.a.sessions[0].items.map(item => item.id), ['a1-3']);
});

// 2026-11-10: every action's reply carried the whole fleet, 64 MB on the user's data and over the 32 MB limit, so the
// phone could neither load the history nor act on it.
test('a command reply carries only the chats that changed since the last pushed state, without counting them as sent', async t => {
  const chat = (id, count) => ({ id, status: 'idle', items: Array.from({ length: count }, (_, i) => ({ id: `${id}-${i}` })) });
  const bot = (revision, chatId, count) => ({ stateRevision: revision, sessions: [chat(chatId, count)] });
  let current = { agentStates: { a: bot(1, 'a1', 2), b: bot(1, 'b1', 3) }, settings: {} };
  const f = await fixture(t, async () => current);
  f.remote.snapshot = () => current;
  const token = await f.pair(), client = randomUUID();
  const result = async (method, args) => (await (await f.call(token, client, method, args)).json()).result;
  assert.deepEqual(await result('load', ['a1']), { stateBase: -1 }, 'a page with no event stream gets no chats');
  const events = await stream(f, token, client); t.after(() => events.close());
  const first = (await events.next()).value;

  current = { agentStates: { a: bot(2, 'a1', 3), b: bot(1, 'b1', 3) }, settings: {} };
  const reply = await result('load', ['a1']);
  assert.equal(reply.stateBase, first.stateSeq, 'the reply names the pushed state it builds on');
  assert.equal(reply.agentStates.a.sessions[0].items.length, 3, 'the changed bot comes in full');
  assert.deepEqual([reply.agentStates.b.sessionsKept, reply.agentStates.b.sessions], [true, undefined], 'the unchanged one is left out');
  const nested = await f.remote.reply([...f.remote.clients.values()][0], { method: 'clearConversation', args: [] }, { cleared: true, state: current });
  assert.deepEqual([nested.cleared, nested.state.stateBase, nested.state.agentStates.b.sessionsKept], [true, first.stateSeq, true]);
  f.remote.broadcast('state', current);
  const next = (await events.next()).value;
  assert.equal(next.agentStates.a.sessions?.[0].items.length, 3, 'the next pushed state still carries what the reply held');
  assert.ok(next.stateSeq > first.stateSeq);

  // A page that lost its copies asks for everything; it comes through the stream, in order with the other states.
  assert.deepEqual(await result('bootstrap', [true]), { stateBase: -1 });
  const full = (await events.next()).value;
  assert.deepEqual([full.agentStates.a.sessions?.length, full.agentStates.b.sessions?.length], [1, 1]);
  assert.ok(full.stateSeq > next.stateSeq);
});

test('the update stream, replies and UI files are gzip-compressed for a browser that accepts it, and plain otherwise', async t => {
  const f = await fixture(t, async () => ({ history: 'y'.repeat(5000) }));
  const token = await f.pair(), client = randomUUID();
  const raw = await new Promise((resolve, reject) => {
    const req = http.request(`${f.url}/api/events?client=${randomUUID()}`, { headers: { Host: new URL(f.remote.origin).host,
      Authorization: 'Bearer ' + token, 'Accept-Encoding': 'gzip' } }, resolve);
    req.on('error', reject); req.end();
  });
  t.after(() => raw.destroy());
  assert.equal(raw.headers['content-encoding'], 'gzip');
  const decoded = raw.pipe(zlib.createGunzip());
  const text = await new Promise(resolve => {
    let received = '';
    decoded.on('data', chunk => { received += chunk; if (received.includes('\n\n')) resolve(received); });
  });
  assert.match(text, /^event: state\ndata: \{"jobs":\["kept"\],"stateSeq":\d+\}\n\n/, 'each event arrives at once, not held for a full gzip block');

  const compressed = await f.request('/api/call', { client, method: 'bootstrap', args: [] }, token, { 'Accept-Encoding': 'gzip' });
  assert.equal(compressed.headers.get('content-encoding'), 'gzip');
  assert.equal(JSON.parse(zlib.gunzipSync(Buffer.from(await compressed.arrayBuffer()))).result.history.length, 5000);
  const plain = await f.call(token, client, 'bootstrap');
  assert.equal(plain.headers.get('content-encoding'), null);
  assert.equal((await plain.json()).result.history.length, 5000);
  assert.equal((await f.request('/ui/app.js', undefined, null, { 'Accept-Encoding': 'gzip' })).headers.get('content-encoding'), 'gzip');
});

test('remote confirmations belong to their originating authenticated view and disconnect declines pending changes', async t => {
  const f = await fixture(t, async (_method, _args, ask) => ({ accepted: await ask({ title: 'Confirm this view' }) }));
  const aCookie = await f.pair(), bCookie = await f.pair(), a = randomUUID(), b = randomUUID();
  const aStream = await stream(f, aCookie, a), bStream = await stream(f, bCookie, b);
  t.after(() => { aStream.close(); bStream.close(); });
  await aStream.next(); await bStream.next();
  const pending = f.call(aCookie, a, 'clearConversation', ['main']);
  const event = await aStream.next();
  assert.equal(event.type, 'confirmation');
  assert.equal((await f.call(bCookie, b, 'answerConfirmation', [event.value.id, true])).status, 403);
  assert.equal((await f.call(aCookie, a, 'answerConfirmation', [event.value.id, true])).status, 200);
  assert.deepEqual((await (await pending).json()).result, { accepted: true });
  const interrupted = f.call(aCookie, a, 'clearConversation', ['main']);
  await aStream.next(); aStream.close();
  assert.deepEqual((await (await interrupted).json()).result, { accepted: false });
  assert.equal(f.remote.pending.size, 0);
});

test('browser sessions persist before admission, survive restart and stay revoked after logout', async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-remote-sessions-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const settings = new RemoteSettings(directory);
  settings.save({ enabled: true, port: 8788, origin: 'https://runner.example' });
  const first = new RemoteRunner({ key: settings.key(), snapshot: () => ({}), invoke: async () => null,
    sessions: settings.value.sessions, saveSessions: sessions => settings.save({ sessions }) });
  await first.listen({ port: 0 }); t.after(() => first.close());
  const response = await fetch(first.origin + '/api/pair', { method: 'POST',
    headers: { Origin: first.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ key: settings.key() }) });
  const token = (await response.json()).token;
  assert.equal(settings.value.sessions.length, 1);
  await first.close();
  const restored = new RemoteSettings(directory);
  assert.equal(restored.value.enabled, true);
  assert.equal(restored.value.origin, 'https://runner.example');
  const second = new RemoteRunner({ key: restored.key(), snapshot: () => ({}), invoke: async () => null,
    sessions: restored.value.sessions, saveSessions: sessions => restored.save({ sessions }) });
  await second.listen({ port: 0 }); t.after(() => second.close());
  const headers = { Origin: second.origin, Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  assert.equal((await fetch(second.origin + '/api/status', { headers })).status, 200);
  assert.equal((await fetch(second.origin + '/api/logout', { method: 'POST', headers, body: '{}' })).status, 200);
  assert.deepEqual(new RemoteSettings(directory).value.sessions, []);
  second.saveSessions = () => { throw new Error('fixture write refused'); };
  const rejected = await fetch(second.origin + '/api/pair', { method: 'POST',
    headers: { Origin: second.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ key: restored.key() }) });
  assert.equal(rejected.status, 400);
  assert.equal(second.sessions.size, 0, 'a failed persistence cannot admit an unrecorded browser session');
  const saved = fs.readFileSync(settings.filename, 'utf8');
  assert.throws(() => restored.save({ origin: 'http://public.example' }));
  assert.equal(fs.readFileSync(settings.filename, 'utf8'), saved);
});

test('remote document bytes keep their type and provider authentication errors cannot invalidate browser access', async t => {
  let received;
  const f = await fixture(t, async (method, args) => {
    if (method === 'readDocument') { received = args[0]; return { text: 'Document proof', format: 'pdf' }; }
    throw Object.assign(new Error('Sign in to the native provider.'), { status: 401 });
  });
  const token = await f.pair(), client = randomUUID(), bytes = Buffer.from('%PDF-1.7\nproof');
  const response = await f.call(token, client, 'readDocument', [{ name: 'proof.pdf', base64: bytes.toString('base64') }]);
  assert.equal(response.status, 200);
  assert.equal(received.name, 'proof.pdf');
  assert.ok(received.bytes instanceof Uint8Array);
  assert.deepEqual(Buffer.from(received.bytes), bytes);
  assert.equal((await f.call(token, client, 'readDocument', [{ name: 'proof.pdf', base64: '#' }])).status, 400);
  assert.equal((await f.call(token, client, 'send', [{ text: 'hello' }])).status, 400);
  assert.equal((await f.request('/api/status', undefined, token)).status, 200);
});

test('voice mode sounds keep their samples both ways, only to a signed-in browser, and the voice download shows there', async t => {
  let heard;
  const pcm = new Int16Array([9, 0, -1, 32767, -32768]).subarray(1);
  const f = await fixture(t, async (method, args) => {
    if (method === 'voiceHear') { heard = args; return { text: 'hello' }; }
    if (method === 'speechSay') return { pcm, sampleRate: 24000 };
    return null;
  });
  const token = await f.pair(), client = randomUUID(), audio = Buffer.from(new Int16Array([1, -2, 300]).buffer);
  for (const method of ['voiceHear', 'speechSay']) assert.equal((await f.call(null, client, method, ['AAAA'])).status, 401);
  const options = { words: 'GTAO', language: 'en' };
  assert.deepEqual(await (await f.call(token, client, 'voiceHear', [audio.toString('base64'), options])).json(), { result: { text: 'hello' } });
  assert.ok(heard[0] instanceof Uint8Array);
  assert.deepEqual([Buffer.from(heard[0]), heard[1]], [audio, options]);
  for (const bad of [null, '#', { length: 1 }, 'A'.repeat(14 * 1024 * 1024 + 4)]) assert.equal((await f.call(token, client, 'voiceHear', [bad])).status, 400);
  const { result } = await (await f.call(token, client, 'speechSay', [{ text: 'Hello.', voice: 'M1' }])).json();
  assert.equal(result.sampleRate, 24000);
  assert.deepEqual(Buffer.from(result.pcm, 'base64'), Buffer.from(new Int16Array([0, -1, 32767, -32768]).buffer), 'only this sentence, not the memory around it');
  // The desktop window's own recordings stay out of reach.
  for (const method of ['voiceStart', 'voiceTranscribe', 'voiceStop']) assert.equal((await f.call(token, client, method)).status, 403);

  const events = await stream(f, token, client);
  t.after(() => events.close());
  assert.equal((await events.next()).type, 'state');
  f.remote.broadcast('voice', { type: 'speech', percent: 40 });
  assert.deepEqual(await events.next(), { type: 'voice', value: { type: 'speech', percent: 40 } });
});

// saved: the session ticket already on this device (local) or kept by the tab before tickets were per device (session).
function browserView(responses, saved = { local: 'saved-ticket', session: null }) {
  const timers = [], elements = [], requests = [];
  const store = initial => {
    const values = new Map(initial ? [['runner-session', initial]] : []);
    return { values, getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, String(value)), removeItem: key => values.delete(key) };
  };
  const localStorage = store(saved.local), sessionStorage = store(saved.session);
  const node = () => {
    const value = { hidden: false, textContent: '', children: {}, setAttribute() {}, append() {}, focus() {}, addEventListener() {} };
    value.querySelector = selector => (value.children[selector] ||= node());
    elements.push(value);
    return value;
  };
  const context = {
    window: { addEventListener() {} }, crypto, TextDecoder, URLSearchParams, AbortController, console, navigator: {},
    document: { body: { classList: { add() {} }, append() {} }, createElement: node },
    localStorage, sessionStorage, atob, btoa,
    location: { hash: '', pathname: '/ui/index.html', search: '' }, history: { replaceState() {} },
    setTimeout: callback => timers.push(callback),
    fetch: async (url, options) => { requests.push(url); return responses.shift()(options); },
  };
  require('node:vm').runInNewContext(fs.readFileSync(path.join(__dirname, '../ui/remote-api.js'), 'utf8'), context);
  const [notice, login] = elements;
  return { window: context.window, timers, requests, notice, login, localStorage, sessionStorage, settle: async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); } };
}

// 2026-10-26: an installed phone app opens in a new context, so a per-tab ticket signed it out on every launch.
test('the browser view keeps its session on the device until the runner refuses it, and moves a tab session over', async () => {
  const reply = (status, body) => () => ({ ok: status < 300, status, json: async () => body });
  const moved = browserView([reply(200, { connected: true })], { local: null, session: 'tab-ticket' });
  await moved.settle();
  assert.deepEqual([moved.localStorage.values.get('runner-session'), moved.sessionStorage.values.has('runner-session')], ['tab-ticket', false]);
  assert.equal(moved.login.hidden, true, 'the moved ticket connects without the key');
  const refused = browserView([reply(401, { error: 'Unknown browser session.' })]);
  await refused.settle();
  assert.equal(refused.localStorage.values.has('runner-session'), false, 'a refused ticket is forgotten on the device');
  assert.equal(refused.login.hidden, false, 'and the connection key is asked for');
});

// 2026-12-26: /suggestion and Settings > Connectors were shown in the browser view, which lacked the functions they call.
test('slash commands and the Connectors page call only functions the browser view has, and the runner accepts them', async () => {
  const { REMOTE_METHODS } = require('../src/remote.cjs');
  const { window } = browserView([() => ({ ok: false, status: 401, json: async () => ({}) })]);
  const commands = fs.readFileSync(path.join(__dirname, '../ui/app.js'), 'utf8').match(/^const COMMANDS = \{[\s\S]*?^\};/m)[0];
  const connectors = fs.readFileSync(path.join(__dirname, '../ui/connectors.js'), 'utf8');
  const used = [...new Set([...(commands + connectors).matchAll(/\bapi\.(\w+)\(/g)].map(match => match[1]))];
  assert.deepEqual(used.filter(method => typeof window.router[method] !== 'function'), []);
  for (const method of ['suggestNext', 'connectorList', 'connectorSave', 'connectorAction'])
    assert.ok(used.includes(method) && REMOTE_METHODS.has(method), method);
});

// 2026-11-19: the phone's first state outgrew the 32 MB event cap again and the page could not load. A long state now
// goes as parts, whatever its size.
test('a state longer than one event arrives as parts that join to the same value, without splitting a surrogate pair', async t => {
  const { EVENT_PART } = require('../src/remote.cjs');
  const f = await fixture(t);
  // {"text":" is 9 characters, so the first emoji's high surrogate sits on the last character of the first part.
  const big = { text: 'a'.repeat(EVENT_PART - 10) + '😀Ω'.repeat(EVENT_PART / 2) };
  f.remote.snapshot = () => big;
  const token = await f.pair(), abort = new AbortController();
  const response = await fetch(`${f.url}/api/events?client=${randomUUID()}`, { headers: { Authorization: 'Bearer ' + token }, signal: abort.signal });
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let text = '';
  while (!text.includes('event: state\n')) text += decoder.decode((await reader.read()).value, { stream: true });
  while (!text.endsWith('\n\n')) text += decoder.decode((await reader.read()).value, { stream: true });
  abort.abort(); reader.cancel().catch(() => {});
  const events = text.split('\n\n').filter(Boolean).map(event => [/^event: (.+)$/m.exec(event)[1], event.slice(event.indexOf('data: ') + 6)]);
  assert.ok(events.length > 2, 'the state was split');
  assert.deepEqual(events.slice(0, -1).map(([type]) => type), events.slice(0, -1).map(() => 'part'));
  assert.equal(events.at(-1)[0], 'state');
  assert.ok(events.every(([, data]) => data.length <= EVENT_PART));
  assert.ok(!text.includes('�'), 'no surrogate pair was cut');
  const joined = JSON.parse(events.map(([, data]) => data).join(''));
  assert.equal(joined.text, big.text);
});

test('the browser view joins a state sent as parts before handing it on', async () => {
  const value = { text: 'Γειά 😀 '.repeat(20) };
  const json = JSON.stringify(value), cut = 17;
  const wire = `event: part\ndata: ${json.slice(0, cut)}\n\n: heartbeat\n\nevent: state\ndata: ${json.slice(cut)}\n\n`;
  const bytes = new TextEncoder().encode(wire), chunks = [];
  for (let at = 0; at < bytes.length; at += 7) chunks.push(bytes.subarray(at, at + 7));
  const view = browserView([() => ({ ok: true, status: 200, json: async () => ({}) }),
    () => ({ ok: true, status: 200, body: { getReader: () => ({ read: async () => chunks.length ? { done: false, value: chunks.shift() } : new Promise(() => {}) }) } })]);
  const states = [];
  view.window.router.onState(state => states.push(state));
  await view.settle();
  assert.equal(JSON.stringify(states), JSON.stringify([value]));
});

test('the browser view sends what was said and gets playable sound, also when the connection drops for a moment', async () => {
  const reply = body => () => ({ ok: true, status: 200, json: async () => body }), bodies = [];
  const answer = result => options => { bodies.push(JSON.parse(options.body)); return reply({ result })(); };
  const lost = () => { throw new TypeError('Failed to fetch'); };
  const view = browserView([reply({ connected: true }), () => ({ ok: true, status: 200, body: { getReader: () => ({ read: () => new Promise(() => {}) }) } }),
    lost, answer({ text: 'hello' }), answer({ pcm: Buffer.from(new Int16Array([5, -6]).buffer).toString('base64'), sampleRate: 44100 }), lost, lost]);
  await view.settle();
  const { router } = view.window;
  const words = router.voiceTranscribe('unused', new Int16Array([1, -2, 300]).buffer, { language: 'en' });
  await view.settle();
  view.timers.shift()();
  assert.equal((await words).text, 'hello', 'asked again after the lost connection');
  assert.deepEqual([bodies[0].method, bodies[0].args[1]], ['voiceHear', { language: 'en' }]);
  assert.deepEqual(Buffer.from(bodies[0].args[0], 'base64'), Buffer.from(new Int16Array([1, -2, 300]).buffer));
  const sound = await router.speechSay({ text: 'Hello.', voice: 'M1' });
  assert.deepEqual([[...sound.pcm], sound.sampleRate], [[5, -6], 44100]);
  const gone = assert.rejects(router.speechSay({ text: 'Hello.', voice: 'M1' }), /Connection interrupted/);
  await view.settle();
  view.timers.shift()();
  await gone;
});

test('the browser view keeps its session through a network blip and shows runner refusals instead of looping', async () => {
  const reply = (status, body) => () => ({ ok: status < 300, status, json: async () => body });
  const blip = browserView([() => { throw new TypeError('Failed to fetch'); }, reply(200, { connected: true }),
    reply(413, { error: 'This history is too large for browser access.' })]);
  await blip.settle();
  assert.equal(blip.login.hidden, true);
  assert.equal(blip.notice.textContent, 'Disconnected. Reconnecting…');
  assert.equal(blip.timers.length, 1);
  blip.timers.shift()();
  await blip.settle();
  assert.equal(blip.login.hidden, true, 'a network blip must not ask for the connection key again');
  assert.match(blip.notice.textContent, /history is too large.*Reload this page/);
  assert.equal(blip.timers.length, 0, 'a refused stream is not retried in a loop');
  const busy = browserView([reply(200, { connected: true }), reply(503, { error: 'The browser connection is busy.' })]);
  await busy.settle();
  assert.match(busy.notice.textContent, /connection is busy\. Reconnecting/);
  assert.equal(busy.timers.length, 1);
});

test('streaming SSE honors backpressure across multi-part payloads, coalesces pending states, skips mid-frame heartbeats, and aborts cleanly on disconnect', async () => {
  const { EventEmitter } = require('node:events');
  const { EVENT_PART } = require('../src/remote.cjs');
  const key = randomBytes(32).toString('base64url');
  // Place an emoji high surrogate right on a 64 KB write boundary and right on the EVENT_PART cut.
  const firstText = 'a'.repeat(65535 - 9) + '😀' + 'b'.repeat(EVENT_PART - 65535 - 3) + '😀' + 'c'.repeat(200000);
  const initialState = { text: firstText };
  const remote = new RemoteRunner({ key, invoke: async () => null, snapshot: () => initialState });

  const timers = [];
  const originalSetInterval = global.setInterval;
  const originalClearInterval = global.clearInterval;
  global.setInterval = fn => {
    const handle = { fn, cleared: false, unref() {} };
    timers.push(handle);
    return handle;
  };
  global.clearInterval = handle => { if (handle) handle.cleared = true; };

  try {
    const writes = [];
    let writeCount = 0;
    const res = Object.assign(new EventEmitter(), {
      acceptsGzip: false,
      destroyed: false,
      writeHead() {},
      setTimeout() {},
      write(chunk) {
        writes.push(chunk);
        writeCount++;
        return writeCount % 3 !== 0;
      },
      end() { this.ended = true; },
      destroy() { this.destroyed = true; },
    });
    const session = { id: randomUUID(), expires: Date.now() + 60000 };
    const viewId = randomUUID();
    const clientKey = session.id + '/' + viewId;

    remote.events({}, res, session, viewId);
    const client = remote.clients.get(clientKey);
    assert.ok(client, 'client registered before streaming finishes');
    assert.equal(client.blocked, true, 'pauses on backpressure');
    assert.ok(client.streaming, 'generator remains suspended mid-stream');
    const pausedWrites = writes.length;
    assert.ok(pausedWrites > 0 && pausedWrites < 10, 'only a few chunks written before pausing');

    // Heartbeat must not interleave mid-frame while streaming/blocked.
    timers.at(-1).fn();
    assert.equal(writes.length, pausedWrites, 'no heartbeat written mid-frame');

    // Coalesce pending states and replaceable updates while mid-stream; non-replaceable confirmation fails cleanly.
    remote.broadcast('state', { version: 'dropped' });
    remote.broadcast('state', { version: 'newest' });
    remote.broadcast('update', { step: 1 });
    remote.broadcast('update', { step: 2 });
    assert.equal(await remote.ask(clientKey, { title: 'Blocked confirm' }), false);
    assert.ok(remote.clients.has(clientKey), 'blocked confirmation rejects cleanly without disconnecting');

    // Resume via drain until initial multi-part state, newest pending state, and newest update complete.
    let drains = 0;
    while (client.blocked || client.streaming) {
      timers.at(-1).fn(); // Still skipped whenever blocked/streaming.
      drains++;
      assert.ok(drains < 500, 'bounded drain steps');
      res.emit('drain');
    }
    assert.ok(drains > 5, 'required multiple drain cycles for multi-part payload');
    assert.ok(writes.every(chunk => chunk.length <= 64 * 1024 + 64), 'every write stays bounded near 64 KB');
    assert.ok(writes.every(chunk => {
      const code = chunk.charCodeAt(chunk.length - 1);
      return !(code >= 0xd800 && code <= 0xdbff);
    }), 'no write chunk ends on a high surrogate');

    // Parse streamed frames just like ui/remote-api.js.
    const wire = writes.join('');
    assert.equal(wire.includes(': heartbeat'), false, 'no heartbeat interleaved while streaming');
    const rawFrames = wire.split('\n\n').filter(Boolean);
    const events = [];
    let parts = [];
    for (const frame of rawFrames) {
      const type = /^event: (.+)$/m.exec(frame)[1];
      const data = frame.slice(frame.indexOf('data: ') + 6);
      assert.ok(data.length > 0 && data.length <= EVENT_PART);
      if (type === 'part') { parts.push(data); continue; }
      events.push({ type, value: JSON.parse(parts.join('') + data), partCount: parts.length });
      parts = [];
    }
    assert.equal(events.length, 3);
    assert.ok(events[0].partCount >= 1, 'large state split into part frames');
    assert.equal(events[0].type, 'state');
    assert.equal(events[0].value.text, firstText);
    assert.equal(events[1].type, 'state');
    assert.equal(events[1].value.version, 'newest');
    assert.equal(events[2].type, 'update');
    assert.deepEqual(events[2].value, { step: 2 });

    // Once idle, heartbeat writes normally.
    timers.at(-1).fn();
    assert.equal(writes.at(-1), ': heartbeat\n\n');
    remote.disconnect(clientKey, client);

    // Mid-stream disconnect with gzip (out !== res) destroys streams and halts all further writes.
    const gzWrites = [];
    let gzDestroyed = false, gzEnded = false, resDestroyed = false;
    const gzOut = Object.assign(new EventEmitter(), {
      write(chunk) { gzWrites.push(chunk); return false; },
      end() { gzEnded = true; },
      destroy() { gzDestroyed = true; },
    });
    const gzRes = Object.assign(new EventEmitter(), {
      destroyed: false,
      destroy() { resDestroyed = true; this.destroyed = true; },
    });
    const gzKey = randomUUID() + '/' + randomUUID();
    const gzTimer = { fn() {}, cleared: false, unref() {} };
    const gzClient = {
      key: gzKey, res: gzRes, out: gzOut, expires: Date.now() + 60000,
      blocked: false, streaming: null, pumping: false,
      latest: new Map([['update', { dropped: true }]]),
      stream: { push: value => value }, pendingState: null, timer: gzTimer,
    };
    gzOut.on('drain', () => {
      if (remote.clients.get(gzKey) !== gzClient) return;
      gzClient.blocked = false;
      remote.pump(gzClient);
    });
    remote.clients.set(gzKey, gzClient);
    remote.sendState(gzClient, initialState);
    assert.equal(gzWrites.length, 1);
    assert.equal(gzClient.blocked, true);
    assert.ok(gzClient.streaming);
    remote.disconnect(gzKey, gzClient);
    assert.equal(gzClient.streaming, null);
    assert.equal(gzClient.pendingState, null);
    assert.equal(gzClient.latest.size, 0);
    assert.equal(gzTimer.cleared, true);
    assert.equal(gzDestroyed, true, 'blocked gzip stream is destroyed instead of flushed');
    assert.equal(resDestroyed, true, 'underlying response is destroyed');
    assert.equal(gzEnded, false);
    gzOut.emit('drain');
    assert.equal(gzWrites.length, 1, 'no further writes after disconnect');
  } finally {
    global.setInterval = originalSetInterval;
    global.clearInterval = originalClearInterval;
  }
});

test('streaming JSON serializer matches JSON.stringify semantics without stringifying the root object whole', () => {
  const key = randomBytes(32).toString('base64url');
  const remote = new RemoteRunner({ key, invoke: async () => null, snapshot: () => ({}) });
  const shared = { reuse: 'ok' };
  // eslint-disable-next-line no-sparse-arrays
  const sparse = [1, , 3];
  const fnWithToJson = () => {};
  fnWithToJson.toJSON = () => 'callable-json';
  const payload = {
    undef: undefined,
    fn: () => 'ignored',
    sym: Symbol('ignored'),
    [Symbol('hidden')]: 'secret',
    kept: 'quote " slash \\ newline \n tab \t nul \u0000 lone \uD800 \uDFFF emoji 😀Ω',
    longStr: 'x'.repeat(65535) + '😀' + 'y'.repeat(1000),
    nums: [0, -0, 42, -3.5, NaN, Infinity, -Infinity],
    bools: [true, false, null],
    boxed: { n: new Number(7), nan: new Number(NaN), s: new String('boxed'), b: new Boolean(false) },
    arr: [1, undefined, () => {}, Symbol('s'), { toJSON(k) { return `arr-${k}`; } }, { toJSON() { return undefined; } }],
    sparse,
    date: new Date('2026-12-16T08:00:00.000Z'),
    buf: Buffer.from([1, 2, 3]),
    custom: { toJSON(k) { return { via: k, nested: [1, 2] }; } },
    omittedToJson: { toJSON() { return undefined; } },
    fnToJson: fnWithToJson,
    dag: [shared, shared],
    empty: { obj: {}, arr: [], allOmitted: { a: undefined, b: () => {} } },
  };
  const expected = JSON.stringify(payload);

  const originalStringify = JSON.stringify;
  const stringifyArgs = [];
  JSON.stringify = (value, ...rest) => {
    stringifyArgs.push(value);
    return originalStringify(value, ...rest);
  };
  let sse;
  try {
    sse = remote.event('state', payload);
  } finally {
    JSON.stringify = originalStringify;
  }

  assert.equal(stringifyArgs.includes(payload), false, 'root object is never passed to JSON.stringify');
  assert.equal(stringifyArgs.includes(payload.arr), false, 'nested arrays are streamed, not stringified whole');
  assert.equal(stringifyArgs.includes(payload.empty), false, 'nested plain objects are streamed, not stringified whole');
  assert.equal(sse, `event: state\ndata: ${expected}\n\n`);

  const circular = {};
  circular.self = circular;
  assert.throws(() => remote.event('state', circular), TypeError);
});

test('the browser view shows a steady large-history notice only during initial load and never blinks on later updates', async () => {
  const bigPart = '{"text":"' + 'a'.repeat(2 * 1024 * 1024);
  const endPart = '"}';
  const enc = new TextEncoder();
  const firstChunk = enc.encode(`event: part\ndata: ${bigPart}\n\n`);
  const secondChunk = enc.encode(`event: state\ndata: ${endPart}\n\n`);
  const laterPart = enc.encode(`event: part\ndata: ${bigPart}\n\n`);
  const laterState = enc.encode(`event: state\ndata: ${endPart}\n\n`);
  let releaseSecond, releaseLaterState;
  const secondReady = new Promise(resolve => { releaseSecond = resolve; });
  const laterStateReady = new Promise(resolve => { releaseLaterState = resolve; });
  let step = 0;
  const view = browserView([
    () => ({ ok: true, status: 200, json: async () => ({}) }),
    () => ({ ok: true, status: 200, body: { getReader: () => ({ read: async () => {
      if (step === 0) { step++; return { done: false, value: firstChunk }; }
      if (step === 1) { step++; await secondReady; return { done: false, value: secondChunk }; }
      if (step === 2) { step++; return { done: false, value: laterPart }; }
      if (step === 3) { step++; await laterStateReady; return { done: false, value: laterState }; }
      return new Promise(() => {});
    } }) } }),
  ]);
  const states = [];
  view.window.router.onState(state => states.push(state));
  await view.settle();
  assert.equal(view.notice.hidden, false, 'notice is visible during initial >= 2 MB load');
  assert.equal(view.notice.textContent, 'Loading large history (2 MB)…');
  releaseSecond();
  await view.settle();
  assert.equal(view.notice.hidden, true, 'notice clears once initial state finishes and stays hidden during subsequent large updates');
  assert.equal(view.notice.textContent, '');
  assert.equal(states.length, 1);
  assert.equal(states[0].text.length, 2 * 1024 * 1024);
  releaseLaterState();
  await view.settle();
  assert.equal(view.notice.hidden, true, 'notice never reappears after initial load');
  assert.equal(states.length, 2);
});

test('remote speechSay downsamples 44.1 kHz PCM to 22.05 kHz, live voice SSE preserves FIFO order and purges audio on interrupt, and voiceKey is host-only', async t => {
  const { EventEmitter } = require('node:events');
  const receivedAudio = [];
  const rawPcm = new Int16Array([99, 100, 300, -400, -200, 32767, 32767]).subarray(1);
  const f = await fixture(t, async (method, args) => {
    if (method === 'speechSay') return { pcm: rawPcm, sampleRate: 44100 };
    if (method === 'voiceLiveAudio') { receivedAudio.push(args); return { sent: true, bytes: args[1].byteLength }; }
    return { ok: true };
  });
  const token = await f.pair(), client = randomUUID();

  // 44.1 kHz speechSay downsamples 2:1 to 22.05 kHz before base64 encoding.
  const speechResp = await f.call(token, client, 'speechSay', [{ text: 'Hello.', voice: 'M1' }]);
  assert.equal(speechResp.status, 200);
  const speech = (await speechResp.json()).result;
  assert.equal(speech.sampleRate, 22050);
  const decodedBytes = Buffer.from(speech.pcm, 'base64');
  const samples = new Int16Array(decodedBytes.buffer, decodedBytes.byteOffset, decodedBytes.byteLength / 2);
  assert.equal(samples.length, rawPcm.length / 2);
  assert.deepEqual([...samples], [200, -300, 32767]);

  // voiceKey is desktop host-only and rejected over remote access.
  assert.equal((await f.call(token, client, 'voiceKey', ['gemini', 'secret-key'])).status, 403);
  assert.equal((await f.call(token, client, 'voiceKey', ['openai', null])).status, 403);

  // voiceLiveAudio decodes valid base64 audio to Uint8Array and rejects invalid/oversized chunks.
  const liveChunk = Buffer.from(new Int16Array([10, -20, 30, -40]).buffer);
  const liveId = randomUUID();
  const audioResp = await f.call(token, client, 'voiceLiveAudio', [liveId, liveChunk.toString('base64')]);
  assert.equal(audioResp.status, 200);
  assert.equal(receivedAudio.length, 1);
  assert.equal(receivedAudio[0][0], liveId);
  assert.ok(receivedAudio[0][1] instanceof Uint8Array);
  assert.deepEqual(Buffer.from(receivedAudio[0][1]), liveChunk);
  for (const bad of [null, '#', 'A'.repeat(96 * 1024 + 4)])
    assert.equal((await f.call(token, client, 'voiceLiveAudio', [liveId, bad])).status, 400);

  // Rapid liveAudio SSE broadcasts arrive in FIFO order without overwriting, and liveInterrupt purges queued liveAudio.
  const writes = [];
  const res = Object.assign(new EventEmitter(), {
    acceptsGzip: false,
    destroyed: false,
    writeHead() {},
    setTimeout() {},
    write(chunk) { writes.push(chunk); return false; },
    end() { this.ended = true; },
    destroy() { this.destroyed = true; },
  });
  const sseSession = { id: randomUUID(), expires: Date.now() + 60000 };
  const sseView = randomUUID();
  const sseKey = sseSession.id + '/' + sseView;
  f.remote.events({}, res, sseSession, sseView);
  const entry = f.remote.clients.get(sseKey);
  t.after(() => f.remote.disconnect(sseKey, entry));
  assert.equal(entry.blocked, true, 'initial state write triggers backpressure');

  // While blocked, queue 4 rapid liveAudio chunks in order.
  for (let seq = 1; seq <= 4; seq++)
    f.remote.broadcast('voice', { type: 'liveAudio', id: liveId, seq, pcmBase64: 'AAAA', sampleRate: 24000 });
  assert.equal(entry.voiceQueue.length, 4);

  while (entry.blocked || entry.streaming) res.emit('drain');
  const parseVoiceEvents = text => text.split('\n\n').filter(Boolean)
    .map(frame => ({ type: /^event: (.+)$/m.exec(frame)?.[1], value: JSON.parse(frame.slice(frame.indexOf('data: ') + 6)) }))
    .filter(ev => ev.type === 'voice')
    .map(ev => ev.value);

  const fifo = parseVoiceEvents(writes.join(''));
  assert.deepEqual(fifo.map(ev => ev.seq), [1, 2, 3, 4], 'rapid liveAudio chunks preserve FIFO order without overwriting');

  // Queue state + liveState + liveAudio chunks while blocked, then send liveInterrupt to purge queued liveAudio.
  writes.length = 0;
  entry.blocked = true;
  f.remote.broadcast('state', { jobs: ['after-voice'] });
  f.remote.broadcast('voice', { type: 'liveState', id: liveId, state: 'speaking' });
  f.remote.broadcast('voice', { type: 'liveAudio', id: liveId, seq: 10, pcmBase64: 'AAAA', sampleRate: 24000 });
  f.remote.broadcast('voice', { type: 'liveAudio', id: liveId, seq: 11, pcmBase64: 'AAAA', sampleRate: 24000 });
  f.remote.broadcast('voice', { type: 'liveInterrupt', id: liveId });
  assert.deepEqual(entry.voiceQueue.map(ev => ev.type), ['liveState', 'liveInterrupt'], 'liveInterrupt purges queued liveAudio while keeping liveState');

  entry.blocked = false;
  f.remote.pump(entry);
  while (entry.blocked || entry.streaming) res.emit('drain');
  const drainedFrames = writes.join('').split('\n\n').filter(Boolean)
    .map(frame => ({ type: /^event: (.+)$/m.exec(frame)?.[1], value: JSON.parse(frame.slice(frame.indexOf('data: ') + 6)) }));
  assert.deepEqual(drainedFrames.map(ev => ev.type === 'voice' ? ev.value.type : ev.type), ['liveState', 'liveInterrupt', 'state'],
    'live voice events drain ahead of pending state without dropped control frames');
});

test('remote live voice routes only to the owning client, bounds SSE queue by 1 MB instead of 64 items, passes client to invoke, and notifies onDisconnect', async t => {
  const { EventEmitter } = require('node:events');
  const { MAX_VOICE_QUEUE_BYTES } = require('../src/remote.cjs');
  const invokedClients = [];
  const disconnected = [];
  const key = randomBytes(32).toString('base64url');
  const remote = new RemoteRunner({
    key,
    snapshot: () => ({ ok: true }),
    onDisconnect: clientKey => disconnected.push(clientKey),
    invoke: async (method, args, _ask, client) => {
      invokedClients.push({ method, client });
      return { ok: true };
    },
  });
  await remote.listen({ port: 0 });
  const origin = remote.info().origin;
  t.after(() => remote.close());

  const makeMockSse = () => {
    const writes = [];
    const res = Object.assign(new EventEmitter(), {
      acceptsGzip: false,
      destroyed: false,
      writeHead() {},
      setTimeout() {},
      write(chunk) { writes.push(chunk); return false; },
      end() { this.ended = true; },
      destroy() { this.destroyed = true; },
    });
    return { res, writes };
  };

  const sessA = { id: randomUUID(), expires: Date.now() + 60000 };
  const viewA = randomUUID();
  const keyA = sessA.id + '/' + viewA;
  const mockA = makeMockSse();
  remote.events({}, mockA.res, sessA, viewA);
  const clientA = remote.clients.get(keyA);

  const sessB = { id: randomUUID(), expires: Date.now() + 60000 };
  const viewB = randomUUID();
  const keyB = sessB.id + '/' + viewB;
  const mockB = makeMockSse();
  remote.events({}, mockB.res, sessB, viewB);
  const clientB = remote.clients.get(keyB);

  // Drain initial states, then block both clients to inspect queued voice events cleanly.
  while (clientA.blocked || clientA.streaming) mockA.res.emit('drain');
  while (clientB.blocked || clientB.streaming) mockB.res.emit('drain');
  mockA.writes.length = 0;
  mockB.writes.length = 0;
  clientA.blocked = true;
  clientB.blocked = true;

  const liveId = randomUUID();
  // Owner-scoped live voice events go ONLY to clientA; desktop events go to no remote browser.
  remote.broadcast('voice', { type: 'liveState', id: liveId, state: 'listening', owner: keyA });
  remote.broadcast('voice', { type: 'liveAudio', id: liveId, seq: 1, pcmBase64: 'AAAA', sampleRate: 24000, owner: keyA });
  remote.broadcast('voice', { type: 'liveAudio', id: liveId, seq: 2, pcmBase64: 'BBBB', sampleRate: 24000, owner: 'desktop' });
  remote.broadcast('voice', { type: 'liveTranscript', id: liveId, role: 'assistant', text: 'desktop only', owner: 'desktop' });

  assert.equal(clientA.voiceQueue.length, 2, 'owning client receives its liveState and liveAudio');
  assert.equal(clientB.voiceQueue.length, 0, 'second browser receives zero live events for another owner');

  // Drain clientA to reset before byte-bound test.
  clientA.blocked = false;
  remote.pump(clientA);
  while (clientA.blocked || clientA.streaming) mockA.res.emit('drain');
  assert.equal(clientA.voiceBytes, 0, 'voiceBytes returns to zero after draining');

  // Long reply: >200 liveAudio chunks totaling < 1 MB must NOT drop chunks at the old 64-item limit.
  clientA.blocked = true;
  const smallChunk = 'A'.repeat(2048); // 2 KB base64 each -> 220 chunks = 440 KB < 1 MB
  for (let seq = 1; seq <= 220; seq++) {
    remote.broadcast('voice', { type: 'liveAudio', id: liveId, seq, pcmBase64: smallChunk, sampleRate: 24000, owner: keyA });
  }
  assert.equal(clientA.voiceQueue.length, 220, 'all 220 chunks under 1 MB are preserved');
  assert.equal(clientA.voiceBytes, 220 * 2048);

  // Exceeding 1 MB drops oldest liveAudio while preserving liveState and liveFallback control frames.
  remote.broadcast('voice', { type: 'liveState', id: liveId, state: 'speaking', owner: keyA });
  const bigChunk = 'B'.repeat(64 * 1024); // 64 KB each
  for (let seq = 221; seq <= 240; seq++) {
    remote.broadcast('voice', { type: 'liveAudio', id: liveId, seq, pcmBase64: bigChunk, sampleRate: 24000, owner: keyA });
  }
  remote.broadcast('voice', { type: 'liveFallback', id: liveId, reason: 'done', owner: keyA });
  assert.ok(clientA.voiceBytes <= MAX_VOICE_QUEUE_BYTES, 'voiceBytes stays within 1 MB cap');
  assert.ok(clientA.voiceQueue.some(ev => ev.type === 'liveState'), 'liveState is preserved during audio eviction');
  assert.ok(clientA.voiceQueue.some(ev => ev.type === 'liveFallback'), 'liveFallback is preserved during audio eviction');
  const audioSeqs = clientA.voiceQueue.filter(ev => ev.type === 'liveAudio').map(ev => ev.seq);
  assert.ok(audioSeqs[0] > 1, 'oldest liveAudio chunks were evicted first');
  assert.equal(audioSeqs.at(-1), 240, 'newest liveAudio chunk is kept');

  // Disconnecting immediately fires onDisconnect once per client.
  remote.disconnect(keyA, clientA, { immediate: true });
  remote.disconnect(keyA, clientA, { immediate: true });
  assert.deepEqual(disconnected, [keyA]);

  // Pair a real browser session, verify /api/call passes `session.id + '/' + client` as 4th invoke arg, and /api/logout fires onDisconnect.
  const pairResp = await fetch(`${origin}/api/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin },
    body: JSON.stringify({ key }),
  });
  const { token } = await pairResp.json();
  const payload = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf8'));
  const viewC = randomUUID();
  const keyC = payload.id + '/' + viewC;

  const callResp = await fetch(`${origin}/api/call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, Authorization: 'Bearer ' + token },
    body: JSON.stringify({ client: viewC, method: 'voiceLiveStatus', args: [] }),
  });
  assert.equal(callResp.status, 200);
  assert.deepEqual(invokedClients, [{ method: 'voiceLiveStatus', client: keyC }]);

  const mockC = makeMockSse();
  remote.events({}, mockC.res, payload, viewC);
  const logoutResp = await fetch(`${origin}/api/logout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: origin, Authorization: 'Bearer ' + token },
    body: JSON.stringify({}),
  });
  assert.equal(logoutResp.status, 200);
  assert.deepEqual(disconnected, [keyA, keyC]);
  remote.disconnect(keyB, clientB, { immediate: true });
  assert.deepEqual(disconnected, [keyA, keyC, keyB]);
});

test('remote SSE disconnect grace period suppresses onDisconnect on reconnect, fires after timeout, and flushes immediately on logout', async t => {
  const { EventEmitter } = require('node:events');
  const disconnected = [];
  const key = randomBytes(32).toString('base64url');
  const remote = new RemoteRunner({
    key,
    disconnectGraceMs: 80,
    snapshot: () => ({ ok: true }),
    onDisconnect: clientKey => disconnected.push(clientKey),
    invoke: async () => ({ ok: true }),
  });
  await remote.listen({ port: 0 });
  const origin = remote.info().origin;
  t.after(() => remote.close());

  const makeMockSse = () => Object.assign(new EventEmitter(), {
    acceptsGzip: false,
    destroyed: false,
    writeHead() {},
    setTimeout() {},
    write() { return true; },
    end() { this.ended = true; },
    destroy() { this.destroyed = true; },
  });

  const pair = async () => {
    const resp = await fetch(`${origin}/api/pair`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({ key }),
    });
    const { token } = await resp.json();
    const session = JSON.parse(Buffer.from(token.split('.')[0], 'base64url').toString('utf8'));
    return { token, session };
  };

  // 1. Replacing an active SSE stream with the same client id never fires onDisconnect.
  const first = await pair();
  const viewA = randomUUID();
  const keyA = first.session.id + '/' + viewA;
  const streamA1 = makeMockSse();
  remote.events({}, streamA1, first.session, viewA);
  const streamA2 = makeMockSse();
  remote.events({}, streamA2, first.session, viewA);
  streamA1.emit('close');
  assert.deepEqual(disconnected, [], 'replacing an active stream does not trigger onDisconnect');

  // 2. Closing a stream and reconnecting within disconnectGraceMs cancels the grace timer.
  streamA2.emit('close');
  assert.deepEqual(disconnected, [], 'transient close does not fire onDisconnect immediately');
  await new Promise(resolve => setTimeout(resolve, 25));
  const streamA3 = makeMockSse();
  remote.events({}, streamA3, first.session, viewA);
  await new Promise(resolve => setTimeout(resolve, 110));
  assert.deepEqual(disconnected, [], 'reconnecting within disconnectGraceMs cancels onDisconnect');

  // 3. Unrecovered SSE close fires onDisconnect once after disconnectGraceMs.
  streamA3.emit('close');
  assert.deepEqual(disconnected, [], 'still within grace window right after close');
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.deepEqual(disconnected, [keyA], 'unrecovered close fires onDisconnect after disconnectGraceMs');

  // 4. Explicit /api/logout fires onDisconnect immediately without waiting for disconnectGraceMs,
  //    for both active SSE streams and clients already waiting in the grace period.
  const slowRemote = new RemoteRunner({
    key,
    disconnectGraceMs: 5000,
    snapshot: () => ({ ok: true }),
    onDisconnect: clientKey => disconnected.push(clientKey),
    invoke: async () => ({ ok: true }),
  });
  await slowRemote.listen({ port: 0 });
  const slowOrigin = slowRemote.info().origin;
  t.after(() => slowRemote.close());

  const pairSlow = await fetch(`${slowOrigin}/api/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: slowOrigin },
    body: JSON.stringify({ key }),
  });
  const { token: slowToken } = await pairSlow.json();
  const slowSession = JSON.parse(Buffer.from(slowToken.split('.')[0], 'base64url').toString('utf8'));
  const activeView = randomUUID();
  const graceView = randomUUID();
  const activeKey = slowSession.id + '/' + activeView;
  const graceKey = slowSession.id + '/' + graceView;

  const activeStream = makeMockSse();
  const graceStream = makeMockSse();
  slowRemote.events({}, activeStream, slowSession, activeView);
  slowRemote.events({}, graceStream, slowSession, graceView);
  graceStream.emit('close');
  assert.equal(slowRemote.disconnectTimers.has(graceKey), true, 'dropped client has a pending grace timer');
  assert.deepEqual(disconnected, [keyA]);

  const logoutStarted = Date.now();
  const logoutResp = await fetch(`${slowOrigin}/api/logout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: slowOrigin, Authorization: 'Bearer ' + slowToken },
    body: JSON.stringify({}),
  });
  assert.equal(logoutResp.status, 200);
  assert.ok(Date.now() - logoutStarted < 2000, 'logout completes immediately without waiting for disconnectGraceMs');
  assert.deepEqual(disconnected, [keyA, activeKey, graceKey], 'logout immediately fires onDisconnect for active and grace-pending clients');
  assert.equal(slowRemote.disconnectTimers.size, 0, 'logout clears pending disconnect timers');
});
