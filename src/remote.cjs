'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { promisify } = require('node:util');
const zlib = require('node:zlib');
const { randomBytes, randomUUID, createHmac, timingSafeEqual } = require('node:crypto');
const { stateStream } = require('../ui/agent-state.js');
const { downsampleHalf } = require('../ui/voice-core.js');

const gzip = promisify(zlib.gzip);

const MAX_BODY = 16 * 1024 * 1024;
const MAX_EVENT = 32 * 1024 * 1024;
const EVENT_PART = 4 * 1024 * 1024;
const WRITE_CHUNK = 64 * 1024;
const MAX_VOICE_QUEUE_BYTES = 1024 * 1024;
const MAX_VOICE_QUEUE_EVENTS = 2048;
const SESSION_MS = 30 * 24 * 60 * 60 * 1000;
const CLIENT_ID = /^[a-f0-9-]{36}$/;
const REMOTE_METHODS = new Set([
  'bootstrap', 'saveAgent', 'renameHub', 'saveGroup', 'deleteAgent',
  'browseWorkspace', 'settings', 'create', 'permissions', 'load', 'image', 'stepDetail', 'rename', 'archive',
  'deleteSession', 'preview', 'send', 'stop', 'reviseJob', 'reconcileJob', 'jobBudget',
  'stopArtifactRun', 'artifactAction', 'artifactDownload', 'stopDownloads', 'appInfo', 'runnerInfo', 'updateStatus', 'queuedMessage', 'backgroundTask', 'replySuggestion', 'suggestNext', 'suggestWiki', 'summarizeLast', 'adviseChat', 'setGoal', 'editTasks', 'requestReview', 'visualize', 'compact',
  'clearConversation', 'acknowledgeTask', 'applyCopy', 'undoComparison', 'undoRule', 'dreamNow', 'dismissSkillNotice', 'previewUndo', 'undoTurn', 'trustWorkspace', 'proposeWiki', 'answer', 'readDocument', 'answerConfirmation',
  'providerConnection', 'renewModels', 'providerModels', 'providerUsage',
  'connectorList', 'connectorSave', 'connectorAction', 'openFile', 'linkImage', 'routineList',
  'voiceInfo', 'voicePrepare', 'voiceHear', 'voicePlan', 'voiceLiveStatus', 'voiceLiveStart', 'voiceLiveAudio', 'voiceLiveStop', 'speechInfo', 'speechPrepare', 'speechSay',
]);

function voiceEventBytes(item) {
  return item?.type === 'liveAudio' && typeof item.pcmBase64 === 'string' ? Buffer.byteLength(item.pcmBase64) : 0;
}

function failure(status, message) { return Object.assign(new Error(message), { status }); }
function same(a, b) {
  const left = Buffer.from(String(a)), right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
}
// Binary arguments travel as base64 text inside the JSON request; null when the text is not that, or is too long.
function bytesOf(text, limit) {
  return typeof text === 'string' && text.length <= limit && /^[A-Za-z0-9+/]*={0,2}$/.test(text)
    ? new Uint8Array(Buffer.from(text, 'base64')) : null;
}
function originValue(value) {
  const url = new URL(value);
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if ((!local && url.protocol !== 'https:') || !['http:', 'https:'].includes(url.protocol) ||
      url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    throw new Error('Use an HTTPS origin, or a loopback HTTP origin for local access.');
  return url.origin;
}

function remoteKey(directory, rotate = false, encryption = null) {
  if (encryption) return sealedKey(directory, rotate, encryption);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, 'credentials.phasma-remote');
  try { fs.writeFileSync(file, randomBytes(32).toString('base64url'), { flag: 'wx', mode: 0o600 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size !== 43 ||
      (process.platform !== 'win32' && (stat.mode & 0o077))) throw new Error('The remote key must be a private ordinary file.');
  const key = fs.readFileSync(file, 'utf8');
  if (!/^[A-Za-z0-9_-]{43}$/.test(key)) throw new Error('The saved remote key is invalid.');
  if (rotate) {
    const next = randomBytes(32).toString('base64url'), temporary = file + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temporary, next, { flag: 'wx', mode: 0o600, flush: true });
      fs.renameSync(temporary, file);
    } finally { try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
    return next;
  }
  return key;
}

// Desktop keys are sealed with OS key protection; a plaintext key from an earlier build is migrated and removed.
function sealedKey(directory, rotate, encryption) {
  if (!encryption.isEncryptionAvailable()) throw new Error('OS key protection is unavailable on this host.');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, 'credentials.phasma-remote.enc'), plain = path.join(directory, 'credentials.phasma-remote');
  let key;
  if (!rotate && fs.existsSync(file)) {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 4096) throw new Error('The remote key must be a private ordinary file.');
    try { key = encryption.decryptString(fs.readFileSync(file)); }
    catch { throw new Error('The saved remote key could not be decrypted. Reset the browser link.'); }
    if (!/^[A-Za-z0-9_-]{43}$/.test(key)) throw new Error('The saved remote key is invalid.');
  } else {
    key = !rotate && fs.existsSync(plain) ? remoteKey(directory) : randomBytes(32).toString('base64url');
    const temporary = file + '.' + randomUUID() + '.tmp';
    try {
      fs.writeFileSync(temporary, encryption.encryptString(key), { flag: 'wx', mode: 0o600, flush: true });
      fs.renameSync(temporary, file);
    } finally { try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
  }
  fs.rmSync(plain, { force: true });
  return key;
}

async function bodyJSON(req, limit = MAX_BODY) {
  if (String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/json')
    throw failure(415, 'Use JSON requests.');
  if (Number(req.headers['content-length']) > limit) throw failure(413, 'The request is too large.');
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw failure(413, 'The request is too large.');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw failure(400, 'Invalid JSON request.'); }
}

function unwrapJson(value, key) {
  if (value !== null && (typeof value === 'object' || typeof value === 'function' || typeof value === 'bigint') &&
      typeof value.toJSON === 'function')
    return value.toJSON(key);
  return value;
}

// Incremental JSON serializer so large fleet states never allocate one monolithic JSON.stringify string.
function* jsonChunks(root, chunkSize = WRITE_CHUNK) {
  const seen = new Set();
  const stack = [];
  let buf = '';
  let hasValue = true;
  let value = unwrapJson(root, '');
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return;

  try {
    for (;;) {
      if (hasValue) {
        hasValue = false;
        if (value === null || typeof value !== 'object') {
          if (typeof value === 'string' && value.length > chunkSize) {
            buf += '"';
            if (buf.length >= chunkSize) { yield buf; buf = ''; }
            let at = 0;
            while (at < value.length) {
              let end = Math.min(at + chunkSize, value.length);
              if (end < value.length) {
                const code = value.charCodeAt(end - 1);
                if (code >= 0xd800 && code <= 0xdbff) end = end - 1 > at ? end - 1 : end + 1;
              }
              buf += JSON.stringify(value.slice(at, end)).slice(1, -1);
              if (buf.length >= chunkSize) { yield buf; buf = ''; }
              at = end;
            }
            buf += '"';
          } else {
            buf += JSON.stringify(value);
          }
          if (buf.length >= chunkSize) { yield buf; buf = ''; }
        } else if (value instanceof Number || value instanceof String || value instanceof Boolean) {
          const prim = value instanceof String ? value.valueOf() : value;
          if (typeof prim === 'string' && prim.length > chunkSize) {
            value = prim;
            hasValue = true;
            continue;
          }
          buf += JSON.stringify(value);
          if (buf.length >= chunkSize) { yield buf; buf = ''; }
        } else {
          if (seen.has(value)) throw new TypeError('Converting circular structure to JSON');
          seen.add(value);
          if (Array.isArray(value)) {
            buf += '[';
            stack.push({ array: true, value, index: 0 });
          } else {
            buf += '{';
            stack.push({ array: false, value, keys: Object.keys(value), index: 0, first: true });
          }
          if (buf.length >= chunkSize) { yield buf; buf = ''; }
        }
        continue;
      }

      if (!stack.length) break;
      const frame = stack[stack.length - 1];
      if (frame.array) {
        if (frame.index >= frame.value.length) {
          stack.pop();
          seen.delete(frame.value);
          buf += ']';
          if (buf.length >= chunkSize) { yield buf; buf = ''; }
          continue;
        }
        if (frame.index > 0) buf += ',';
        const index = frame.index++;
        const elem = unwrapJson(frame.value[index], String(index));
        if (elem === undefined || typeof elem === 'function' || typeof elem === 'symbol') {
          buf += 'null';
          if (buf.length >= chunkSize) { yield buf; buf = ''; }
          continue;
        }
        value = elem;
        hasValue = true;
      } else {
        while (frame.index < frame.keys.length) {
          const key = frame.keys[frame.index++];
          const entry = unwrapJson(frame.value[key], key);
          if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') continue;
          buf += (frame.first ? '' : ',') + JSON.stringify(key) + ':';
          frame.first = false;
          if (buf.length >= chunkSize) { yield buf; buf = ''; }
          value = entry;
          hasValue = true;
          break;
        }
        if (!hasValue) {
          stack.pop();
          seen.delete(frame.value);
          buf += '}';
          if (buf.length >= chunkSize) { yield buf; buf = ''; }
        }
      }
    }
    if (buf) yield buf;
  } finally {
    seen.clear();
  }
}

// Streams SSE frames matching ui/remote-api.js: `part` frames of at most partLimit UTF-16 code units without
// cutting a surrogate pair, closed by `event: <type>`, yielded in writeChunk-sized pieces for bounded gzip buffers.
function* sseEventChunks(type, value, partLimit = EVENT_PART, writeChunk = WRITE_CHUNK) {
  const iter = jsonChunks(value, writeChunk);
  const queue = [];
  let queuedLen = 0;
  let done = false;
  let emitted = false;

  const pushPiece = chunk => {
    if (!chunk) return;
    if (chunk.length <= writeChunk) {
      queue.push(chunk);
      queuedLen += chunk.length;
      return;
    }
    let at = 0;
    while (at < chunk.length) {
      let end = Math.min(at + writeChunk, chunk.length);
      if (end < chunk.length) {
        const code = chunk.charCodeAt(end - 1);
        if (code >= 0xd800 && code <= 0xdbff) end = end - 1 > at ? end - 1 : end + 1;
      }
      const piece = chunk.slice(at, end);
      queue.push(piece);
      queuedLen += piece.length;
      at = end;
    }
  };

  try {
    for (;;) {
      while (!done && queuedLen <= partLimit) {
        const next = iter.next();
        if (next.done) { done = true; break; }
        pushPiece(next.value);
      }

      if (queuedLen <= partLimit) {
        if (!queue.length) {
          if (!emitted) throw new TypeError('Cannot serialize undefined SSE payload.');
          return;
        }
        let prefix = `event: ${type}\ndata: `;
        for (let i = 0; i < queue.length; i++) {
          const piece = queue[i];
          queue[i] = null;
          const suffix = i === queue.length - 1 ? '\n\n' : '';
          yield prefix + piece + suffix;
          prefix = '';
        }
        return;
      }

      let remaining = partLimit;
      let lastCode = 0;
      for (let i = 0; i < queue.length; i++) {
        const piece = queue[i];
        if (remaining <= piece.length) {
          lastCode = piece.charCodeAt(remaining - 1);
          break;
        }
        remaining -= piece.length;
      }
      let toEmit = (lastCode >= 0xd800 && lastCode <= 0xdbff && partLimit > 1) ? partLimit - 1 : partLimit;
      let prefix = 'event: part\ndata: ';
      while (toEmit > 0) {
        const head = queue[0];
        let piece;
        if (head.length <= toEmit) {
          queue.shift();
          queuedLen -= head.length;
          toEmit -= head.length;
          piece = head;
        } else {
          piece = head.slice(0, toEmit);
          queue[0] = head.slice(toEmit);
          queuedLen -= toEmit;
          toEmit = 0;
        }
        const suffix = toEmit === 0 ? '\n\n' : '';
        yield prefix + piece + suffix;
        prefix = '';
      }
      emitted = true;
    }
  } finally {
    try { iter.return?.(); } catch {}
    queue.length = 0;
  }
}

class RemoteRunner {
  constructor({ key, invoke, snapshot, artifactDownload, onDisconnect = null, disconnectGraceMs = 10000, sessions = [], saveSessions = () => {}, root = path.join(__dirname, '..') }) {
    if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(key)) throw new Error('A private 32-byte remote key is required.');
    this.key = key; this.invoke = invoke; this.snapshot = snapshot; this.root = root;
    this.artifactDownload = artifactDownload; this.onDisconnect = onDisconnect; this.downloads = new Map();
    this.disconnectGraceMs = typeof disconnectGraceMs === 'number' && Number.isFinite(disconnectGraceMs) && disconnectGraceMs >= 0 ? disconnectGraceMs : 10000;
    this.disconnectTimers = new Map();
    if (!Array.isArray(sessions) || sessions.length > 64 || sessions.some(row => !Array.isArray(row) ||
        row.length !== 2 || typeof row[0] !== 'string' || !CLIENT_ID.test(row[0]) || !Number.isFinite(row[1])))
      throw new Error('The saved browser sessions are invalid.');
    this.sessions = new Map(sessions); this.saveSessions = saveSessions;
    this.clients = new Map(); this.pending = new Map(); this.server = null;
  }

  async listen({ port = 8788, origin = null } = {}) {
    if (this.server) throw new Error('Browser access is already running.');
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Choose a valid browser-access port.');
    this.origin = origin ? originValue(origin) : null;
    const server = http.createServer((req, res) => {
      this.route(req, res).catch(error => {
        if (res.headersSent) { res.destroy(); return; }
        this.json(res, error.status || 400, { error: String(error.message || 'Request failed.').slice(0, 400) });
      });
    });
    server.requestTimeout = 15000; server.headersTimeout = 10000; server.keepAliveTimeout = 5000;
    this.server = server;
    try {
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
      this.port = server.address().port;
      this.origin ||= `http://127.0.0.1:${this.port}`;
      return this.info();
    } catch (error) { this.server = null; server.close(); throw error; }
  }

  info() { return { running: !!this.server, origin: this.origin || null, port: this.port || null }; }
  connectionURL() { return this.server ? `${this.origin}/ui/index.html#key=${this.key}` : null; }

  headers(res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
  }

  // Snapshots run to megabytes, so a browser that accepts gzip gets them compressed, off the main thread.
  json(res, status, value) {
    const body = JSON.stringify(value);
    if (Buffer.byteLength(body) > MAX_EVENT) throw failure(413, 'This response is too large for browser access.');
    this.headers(res);
    const plain = () => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(body);
    };
    if (!res.acceptsGzip || body.length < 1024) {
      plain();
      return;
    }

    gzip(body).then(compressed => {
      if (res.destroyed) return;
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' });
      res.end(compressed);
    }, () => { if (!res.destroyed) plain(); });
  }

  sign(value) { return createHmac('sha256', this.key).update(value).digest('base64url'); }
  session(req) {
    // Cookies cross loopback ports; an explicit bearer keeps access inside this browser origin.
    const authorization = String(req.headers.authorization || '');
    const value = authorization.startsWith('Bearer ') ? authorization.slice(7) : null;
    if (!value || value.length > 1024) throw failure(401, 'Connect to this runner first.');
    const [payload, signature, extra] = value.split('.');
    if (extra !== undefined || !signature || !same(this.sign(payload), signature)) throw failure(401, 'Reconnect to this runner.');
    let session;
    try { session = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')); } catch {}
    if (!session || typeof session.id !== 'string' || !CLIENT_ID.test(session.id) ||
        !Number.isFinite(session.expires) || session.expires <= Date.now() || this.sessions.get(session.id) !== session.expires)
      throw failure(401, 'Reconnect to this runner.');
    return session;
  }

  async pair(req, res) {
    const value = await bodyJSON(req, 1024);
    if (typeof value?.key !== 'string' || !same(value.key, this.key)) throw failure(401, 'The connection key is incorrect.');
    const session = { id: randomUUID(), expires: Date.now() + SESSION_MS };
    const sessions = new Map([...this.sessions].filter(([, expires]) => expires > Date.now()));
    if (sessions.size >= 64) throw failure(429, 'Disconnect old browser sessions on the runner before connecting another device.');
    sessions.set(session.id, session.expires); this.commitSessions(sessions);
    const payload = Buffer.from(JSON.stringify(session)).toString('base64url');
    this.json(res, 200, { connected: true, token: payload + '.' + this.sign(payload) });
  }

  commitSessions(sessions) { this.saveSessions([...sessions]); this.sessions = sessions; }

  async revokeSessions() {
    this.commitSessions(new Map());
    for (const [key, client] of [...this.clients]) this.disconnect(key, client, { immediate: true });
    this.flushDisconnectTimers();
    await this.stopDownloads();
  }

  async route(req, res) {
    this.headers(res);
    res.acceptsGzip = /\bgzip\b/.test(String(req.headers['accept-encoding'] || ''));
    if (req.headers.host !== new URL(this.origin).host) throw failure(403, 'Unexpected runner address.');
    if (req.headers.origin && req.headers.origin !== this.origin) throw failure(403, 'Use the runner’s own address.');
    const url = new URL(req.url, this.origin);
    if (!url.pathname.startsWith('/api/')) {
      if (!['GET', 'HEAD'].includes(req.method)) throw failure(405, 'Use GET.');
      return this.asset(req, res, url);
    }
    if (req.method === 'POST' && req.headers.origin !== this.origin) throw failure(403, 'An origin is required.');
    if (url.pathname === '/api/pair' && req.method === 'POST') return this.pair(req, res);
    if (url.pathname.startsWith('/api/download/') && req.method === 'GET') return this.download(req, res, url);
    const session = this.session(req);
    if (url.pathname === '/api/status' && req.method === 'GET') return this.json(res, 200, { connected: true });
    if (url.pathname === '/api/events' && req.method === 'GET') return this.events(req, res, session, url.searchParams.get('client'));
    if (url.pathname === '/api/logout' && req.method === 'POST') {
      await bodyJSON(req, 1024);
      const sessions = new Map(this.sessions); sessions.delete(session.id); this.commitSessions(sessions);
      for (const [key, client] of [...this.clients]) if (key.startsWith(session.id + '/')) this.disconnect(key, client, { immediate: true });
      this.flushDisconnectTimers(session.id + '/');
      await this.stopDownloads(session.id);
      return this.json(res, 200, { connected: false });
    }
    if (url.pathname !== '/api/call' || req.method !== 'POST') throw failure(404, 'Unknown runner request.');
    return this.call(req, res, session);
  }

  async call(req, res, session) {
    const value = await bodyJSON(req);
    if (!value || typeof value.client !== 'string' || !CLIENT_ID.test(value.client) || typeof value.method !== 'string' ||
        !Array.isArray(value.args) || value.args.length > 16) throw failure(400, 'Invalid runner command.');
    const missing = value.undefinedArgs || [];
    if (!Array.isArray(missing) || missing.length > value.args.length || new Set(missing).size !== missing.length ||
        missing.some(index => !Number.isInteger(index) || index < 0 || index >= value.args.length || value.args[index] !== null))
      throw failure(400, 'Invalid optional arguments.');
    for (const index of missing) value.args[index] = undefined;
    if (!REMOTE_METHODS.has(value.method)) throw failure(403, 'Use the runner host for this action.');
    if (value.method === 'artifactDownload') return this.prepareDownload(req, res, session, value.args);
    if (value.method === 'artifactAction' && value.args[0]?.action !== 'run')
      throw failure(400, 'Download the artifact to open it on this device.');
    const client = session.id + '/' + value.client;
    if (value.method === 'answerConfirmation') {
      this.answer(client, ...value.args); return this.json(res, 200, { result: null });
    }
    if (value.method === 'readDocument') {
      const document = value.args[0], bytes = bytesOf(document?.base64, 14 * 1024 * 1024);
      if (value.args.length !== 1 || typeof document?.name !== 'string' || !bytes)
        throw failure(400, 'Use a PDF or DOCX document under 10 MB.');
      value.args = [{ name: document.name, bytes }];
    }
    if (value.method === 'voiceHear') {
      const audio = bytesOf(value.args[0], 14 * 1024 * 1024);
      if (!audio) throw failure(400, 'Send the recorded audio.');
      value.args[0] = audio;
    }
    if (value.method === 'voiceLiveAudio') {
      const audio = bytesOf(value.args[1], 96 * 1024);
      if (!audio) throw failure(400, 'Send valid live audio.');
      value.args[1] = audio;
    }
    let result;
    try { result = await this.invoke(value.method, value.args, options => this.ask(client, options), client); }
    catch (error) { throw failure(400, error.message || 'Runner command failed.'); }
    // ponytail: plain 16-bit sound, about 3.5 MB compressed for a minute of talking. Compress it (Opus) if mobile data matters.
    if (value.method === 'speechSay') {
      if (result?.pcm && result.sampleRate >= 40000) {
        const half = downsampleHalf(result.pcm);
        result = { ...result, pcm: half, sampleRate: Math.floor(result.sampleRate / 2) };
      }
      result = { ...result, pcm: Buffer.from(result.pcm.buffer, result.pcm.byteOffset, result.pcm.byteLength).toString('base64') };
    }
    return this.json(res, 200, { result: this.reply(this.clients.get(client), value, result) ?? null });
  }

  // A command's snapshot as this browser gets it: only the chats that changed since its last pushed state (stateStream).
  // Whole snapshots here were 64 MB on the user's data (2026-11-10), over MAX_EVENT, so every action failed on the phone.
  // A page with no event stream gets no chats: its stream starts with everything, and it drops a reply it cannot place.
  // bootstrap(true) is a page that lost its copies: everything goes again through its stream, which keeps the order.
  reply(client, { method, args }, result) {
    const trim = state => client ? client.stream.reply(state) : { stateBase: -1 };
    if (method === 'bootstrap' && args[0] === true && client) {
      client.stream.reset();
      this.sendState(client, result);
      return { stateBase: -1 };
    }

    return result?.agentStates ? trim(result) : result?.state?.agentStates ? { ...result, state: trim(result.state) } : result;
  }

  async prepareDownload(req, res, session, args) {
    if (!this.artifactDownload || args.length !== 1) throw failure(400, 'Choose a published artifact.');
    if (this.closing || this.stoppingDownloads) throw failure(409, 'Downloads are stopping. Try again shortly.');
    const id = randomBytes(32).toString('base64url');
    const job = { session, abort: new AbortController() };
    job.prepared = new Promise(resolve => { job.resolve = resolve; });
    this.downloads.set(id, job); job.id = id;
    const abort = () => { if (!res.writableEnded) job.abort.abort(); };
    res.once('close', abort);
    let published = false;
    try {
      job.snapshot = await this.artifactDownload(args[0], job.abort.signal);
      if (job.abort.signal.aborted || this.closing || !this.validDownloadSession(job)) throw failure(410, 'Download cancelled.');
      const expires = Math.min(Date.now() + 60000, session.expires);
      job.timer = setTimeout(() => this.releaseDownload(job).catch(() => {}), Math.max(0, expires - Date.now()));
      job.timer.unref(); job.expires = expires;
      this.json(res, 200, { result: { url: '/api/download/' + id, filename: job.snapshot.filename, expires } });
      published = true;
    } finally {
      res.off('close', abort); job.resolve();
      if (!published) await this.releaseDownload(job);
    }
  }

  validDownloadSession(job) {
    return job.session.expires > Date.now() && this.sessions.get(job.session.id) === job.session.expires;
  }

  async download(req, res, url) {
    const id = url.pathname.slice('/api/download/'.length);
    const job = /^[A-Za-z0-9_-]{43}$/.test(id) && !url.search ? this.downloads.get(id) : null;
    if (!job || !job.snapshot || job.claimed) throw failure(404, 'This download link is unavailable. Request it again.');
    if (job.expires <= Date.now() || job.snapshot.closed || !this.validDownloadSession(job)) {
      await this.releaseDownload(job); throw failure(410, 'This download expired. Request it again.');
    }
    job.claimed = true; job.response = res; clearTimeout(job.timer);
    // A capability exposes one immutable file once; it never grants runner or filesystem access.
    job.timer = setTimeout(() => this.releaseDownload(job).catch(() => {}), Math.min(30 * 60000, job.session.expires - Date.now()));
    job.timer.unref(); res.setTimeout(60000, () => res.destroy());
    const filename = Buffer.from(job.snapshot.filename).toString('utf8');
    const encoded = encodeURIComponent(filename).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
    try {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': job.snapshot.size,
        'Content-Disposition': `attachment; filename="artifact"; filename*=UTF-8''${encoded}`,
        ETag: '"' + job.snapshot.sha256 + '"' });
      await pipeline(job.snapshot.stream(), res);
    } finally { await this.releaseDownload(job); }
  }

  releaseDownload(job) {
    if (!job.releasing) job.releasing = (async () => {
      clearTimeout(job.timer);
      if (job.response && !job.response.writableFinished) job.response.destroy();
      try { await job.snapshot?.close(); }
      finally { this.downloads.delete(job.id); }
    })();
    return job.releasing;
  }

  async stopDownloads(sessionId) {
    if (!sessionId) this.stoppingDownloads = (this.stoppingDownloads || 0) + 1;
    try {
      const jobs = [...this.downloads.values()].filter(job => !sessionId || job.session.id === sessionId);
      for (const job of jobs) { job.abort.abort(); job.response?.destroy(); }
      const results = await Promise.allSettled(jobs.map(async job => { await job.prepared; await this.releaseDownload(job); }));
      const failed = results.find(result => result.status === 'rejected');
      if (failed) throw failed.reason;
    } finally { if (!sessionId) this.stoppingDownloads--; }
  }

  events(req, res, session, id) {
    if (!CLIENT_ID.test(id || '')) throw failure(400, 'Choose a browser session.');
    const key = session.id + '/' + id;
    const previous = this.clients.get(key);
    if (!previous && this.clients.size >= 8) throw failure(429, 'Too many connected browser views.');
    this.clearDisconnectTimer(key);
    if (previous) this.disconnect(key, previous, { replaced: true });
    // The first state is complete and records what this browser holds; later ones carry only the chats that changed.
    const stream = stateStream();
    // A gzip stream flushed after every chunk: compressed, yet each update still arrives at once with bounded buffering.
    const out = res.acceptsGzip ? zlib.createGzip({ flush: zlib.constants.Z_SYNC_FLUSH }) : res;
    const client = {
      key, res, out, expires: session.expires,
      blocked: false, streaming: null, pumping: false,
      latest: new Map(), voiceQueue: [], voiceBytes: 0, stream, pendingState: null,
    };
    this.clients.set(key, client);
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
      ...(out === res ? {} : { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' }) });
    res.setTimeout(0);
    if (out !== res) {
      out.pipe(res);
      out.on('error', () => this.disconnect(key, client));
    }
    client.timer = setInterval(() => {
      if (Date.now() >= client.expires) this.disconnect(key, client, { immediate: true });
      else if (!client.blocked && !client.streaming) client.blocked = !out.write(': heartbeat\n\n');
    }, 20000);
    client.timer.unref();
    out.on('drain', () => {
      if (this.clients.get(key) !== client) return;
      client.blocked = false;
      this.pump(client);
    });
    res.once('close', () => {
      this.disconnect(key, client);
      if (out !== res) out.destroy();
    });
    try {
      this.sendState(client, this.snapshot());
    } catch {
      this.disconnect(key, client);
    }
  }

  pump(client) {
    if (client.pumping) return;
    client.pumping = true;
    try {
      while (!client.blocked && !client.res.destroyed && this.clients.get(client.key) === client) {
        if (Date.now() >= client.expires) { this.disconnect(client.key, client, { immediate: true }); return; }
        if (!client.streaming) {
          if (client.voiceQueue?.length) {
            const item = client.voiceQueue.shift();
            client.voiceBytes = Math.max(0, (client.voiceBytes || 0) - voiceEventBytes(item));
            client.streaming = sseEventChunks('voice', item);
          } else if (client.pendingState !== null) {
            const pending = client.pendingState;
            client.pendingState = null;
            client.streaming = sseEventChunks('state', client.stream.push(pending));
          } else if (client.latest.size) {
            const [type, value] = client.latest.entries().next().value;
            client.latest.delete(type);
            client.streaming = sseEventChunks(type, value);
          } else {
            return;
          }
        }
        const generator = client.streaming;
        const next = generator.next();
        if (next.done) {
          if (client.streaming === generator) client.streaming = null;
          continue;
        }
        const ok = client.out.write(next.value);
        if (this.clients.get(client.key) !== client || client.res.destroyed) return;
        if (!ok) {
          client.blocked = true;
          return;
        }
      }
    } catch {
      this.disconnect(client.key, client);
    } finally {
      client.pumping = false;
    }
  }

  // Only the chats that changed since this browser's last state, and everything every FULL_STATE_MS (stateStream).
  // While the browser is behind or mid-stream, only the newest state waits, trimmed when it is written: trimming records
  // what was sent, so a state replaced before sending would leave the browser holding chats it never got.
  sendState(client, value) {
    if (client.res.destroyed || this.clients.get(client.key) !== client) return;
    if (Date.now() >= client.expires) { this.disconnect(client.key, client, { immediate: true }); return; }
    client.pendingState = value;
    if (!client.blocked && !client.streaming) this.pump(client);
  }

  // A full state outgrows any single event as history builds up: over MAX_EVENT on the user's bots by 2026-11-19, so the
  // phone could not load at all. A long value goes as `part` events that the page joins before the event that closes it
  // (ui/remote-api.js). Every message stays under the page's buffer cap, whatever the history size. JSON text has no raw
  // newlines, and a cut never splits a surrogate pair.
  event(type, value) {
    let data = '';
    for (const chunk of sseEventChunks(type, value)) data += chunk;
    return data;
  }

  sendEvent(client, type, value, replaceable = false) {
    if (client.res.destroyed || this.clients.get(client.key) !== client) return;
    if (Date.now() >= client.expires) { this.disconnect(client.key, client, { immediate: true }); return; }
    if (client.blocked || client.streaming) {
      if (replaceable) { client.latest.set(type, value); return; }
      throw failure(503, 'The browser connection is busy. Retry after it reconnects.');
    }
    client.streaming = sseEventChunks(type, value);
    this.pump(client);
  }

  broadcast(type, value) {
    if (!['state', 'update', 'voice'].includes(type)) throw new Error('Only runner state, update and voice snapshots may be broadcast.');
    if (!this.clients.size) return;
    if (type === 'state') {
      for (const [key, client] of [...this.clients]) {
        try {
          this.sendState(client, value);
        } catch {
          this.disconnect(key, client);
        }
      }
      return;
    }

    if (type === 'voice' && typeof value?.type === 'string' && value.type.startsWith('live')) {
      const owner = typeof value.owner === 'string' && value.owner ? value.owner : null;
      if (owner === 'desktop') return;
      let targets;
      if (owner) {
        const target = this.clients.get(owner);
        if (!target) return;
        targets = [[owner, target]];
      } else {
        targets = [...this.clients];
      }
      const itemBytes = voiceEventBytes(value);
      for (const [key, client] of targets) {
        if (client.res.destroyed || this.clients.get(key) !== client) continue;
        if (Date.now() >= client.expires) { this.disconnect(key, client, { immediate: true }); continue; }
        client.voiceQueue ||= [];
        if (typeof client.voiceBytes !== 'number') client.voiceBytes = 0;
        if (value.type === 'liveInterrupt') {
          const kept = [];
          for (const item of client.voiceQueue) {
            if (item?.type === 'liveAudio') client.voiceBytes = Math.max(0, client.voiceBytes - voiceEventBytes(item));
            else kept.push(item);
          }
          client.voiceQueue = kept;
        }
        client.voiceQueue.push(value);
        client.voiceBytes += itemBytes;
        while (client.voiceBytes > MAX_VOICE_QUEUE_BYTES) {
          const audioIndex = client.voiceQueue.findIndex(item => item?.type === 'liveAudio');
          if (audioIndex < 0) { client.voiceBytes = 0; break; }
          const [dropped] = client.voiceQueue.splice(audioIndex, 1);
          client.voiceBytes = Math.max(0, client.voiceBytes - voiceEventBytes(dropped));
        }
        while (client.voiceQueue.length > MAX_VOICE_QUEUE_EVENTS) {
          const dropIndex = client.voiceQueue.findIndex(item => item?.type === 'liveAudio' || item?.type === 'liveTranscript');
          const [dropped] = client.voiceQueue.splice(dropIndex >= 0 ? dropIndex : 0, 1);
          client.voiceBytes = Math.max(0, client.voiceBytes - voiceEventBytes(dropped));
        }
        if (!client.blocked && !client.streaming) this.pump(client);
      }
      return;
    }

    for (const client of [...this.clients.values()]) this.sendEvent(client, type, value, true);
  }

  ask(client, options) {
    const stream = this.clients.get(client);
    if (!stream || this.pending.size >= 32) return Promise.resolve(false);
    return new Promise(resolve => {
      const id = randomUUID();
      const timer = setTimeout(() => this.settle(id, false), 120000);
      timer.unref();
      this.pending.set(id, { client, timer, resolve });
      try { this.sendEvent(stream, 'confirmation', { ...options, id }); }
      catch { this.settle(id, false); }
    });
  }

  answer(client, id, accepted) {
    if (typeof id !== 'string' || typeof accepted !== 'boolean') throw failure(400, 'Invalid confirmation.');
    const pending = this.pending.get(id);
    if (!pending || pending.client !== client) throw failure(403, 'This confirmation belongs to another browser request.');
    this.settle(id, accepted);
  }

  settle(id, accepted) {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id); clearTimeout(pending.timer); pending.resolve(accepted);
  }

  clearDisconnectTimer(key) {
    const timer = this.disconnectTimers.get(key);
    if (!timer) return;
    clearTimeout(timer);
    this.disconnectTimers.delete(key);
  }

  flushDisconnectTimers(prefix = '') {
    for (const [key, timer] of [...this.disconnectTimers]) {
      if (prefix && !key.startsWith(prefix)) continue;
      clearTimeout(timer);
      this.disconnectTimers.delete(key);
      if (!this.clients.has(key)) try { this.onDisconnect?.(key); } catch {}
    }
  }

  disconnect(key, client, { immediate = false, replaced = false } = {}) {
    if (this.clients.get(key) !== client) return;
    const active = !!(client.blocked || client.streaming);
    const streaming = client.streaming;
    client.streaming = null;
    client.pendingState = null;
    client.latest.clear();
    if (client.voiceQueue) client.voiceQueue.length = 0;
    client.voiceBytes = 0;
    this.clients.delete(key);
    clearInterval(client.timer);
    try { streaming?.return?.(); } catch {}
    if (client.out !== client.res && (active || client.res.destroyed)) {
      client.out.destroy();
      if (!client.res.destroyed) client.res.destroy();
    } else {
      // Ending the gzip stream flushes it and ends the response through the pipe.
      client.out.end();
    }
    for (const [id, pending] of this.pending) if (pending.client === key) this.settle(id, false);
    if (replaced) return;
    this.clearDisconnectTimer(key);
    if (immediate || this.closing || this.disconnectGraceMs <= 0) {
      try { this.onDisconnect?.(key); } catch {}
      return;
    }
    const timer = setTimeout(() => {
      if (this.disconnectTimers.get(key) === timer) this.disconnectTimers.delete(key);
      if (!this.clients.has(key)) try { this.onDisconnect?.(key); } catch {}
    }, this.disconnectGraceMs);
    timer.unref?.();
    this.disconnectTimers.set(key, timer);
  }

  async asset(req, res, url) {
    let pathname;
    try { pathname = decodeURIComponent(url.pathname); } catch { throw failure(400, 'Invalid path.'); }
    if (pathname === '/') { res.writeHead(302, { Location: '/ui/index.html' }); res.end(); return; }
    const vendors = new Set(['/node_modules/marked/lib/marked.umd.js', '/node_modules/dompurify/dist/purify.min.js',
      '/node_modules/katex/dist/katex.min.js', '/node_modules/katex/dist/katex.min.css']);
    const ui = pathname.startsWith('/ui/');
    const fonts = /^\/node_modules\/katex\/dist\/fonts\/[A-Za-z0-9_.-]+\.(woff2?|ttf)$/.test(pathname);
    if ((!ui && !fonts && !vendors.has(pathname)) || pathname.includes('\\') || pathname.includes('\0')) throw failure(404, 'Unknown asset.');
    const base = fs.realpathSync(path.join(this.root, ui ? 'ui' : 'node_modules'));
    let filename;
    try { filename = fs.realpathSync(path.join(this.root, pathname.slice(1))); } catch { throw failure(404, 'Unknown asset.'); }
    if (!filename.startsWith(base + path.sep) || !fs.statSync(filename).isFile()) throw failure(404, 'Unknown asset.');
    const extension = path.extname(filename).toLowerCase();
    const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml',
      '.png': 'image/png', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
      '.webmanifest': 'application/manifest+json' }[extension];
    if (!mime) throw failure(404, 'Unknown asset.');
    let body = await fs.promises.readFile(filename);
    // The browser page is also an installable app (ui/manifest.webmanifest); the desktop window has no use for it.
    if (ui && path.basename(filename) === 'index.html') body = Buffer.from(body.toString('utf8')
      .replace("connect-src 'none'", "connect-src 'self'")
      .replace('<meta name="viewport" content="width=device-width, initial-scale=1">', '<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
        '  <link rel="manifest" href="manifest.webmanifest">\n  <meta name="theme-color" content="#121212">')
      .replace('<script defer src="dialogs.js"></script>', '<script defer src="remote-api.js"></script>\n  <script defer src="dialogs.js"></script>'));
    const headers = { 'Content-Type': mime + (['.html', '.js', '.css'].includes(extension) ? '; charset=utf-8' : '') };
    if (res.acceptsGzip && ['.html', '.js', '.css', '.svg', '.webmanifest'].includes(extension)) {
      body = await gzip(body);
      Object.assign(headers, { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' });
    }
    res.writeHead(200, { ...headers, 'Content-Length': body.length });
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  async close() {
    this.closing = true;
    for (const [key, client] of [...this.clients]) this.disconnect(key, client, { immediate: true });
    this.flushDisconnectTimers();
    for (const id of this.pending.keys()) this.settle(id, false);
    const server = this.server;
    this.server = null;
    if (server) server.closeAllConnections();
    const stopped = server ? new Promise(resolve => server.close(resolve)) : Promise.resolve();
    await Promise.all([this.stopDownloads(), stopped]);
  }
}

module.exports = { RemoteRunner, remoteKey, originValue, REMOTE_METHODS, EVENT_PART, MAX_VOICE_QUEUE_BYTES };
