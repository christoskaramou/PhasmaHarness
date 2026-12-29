(() => {
  if (window.router) return;
  const client = crypto.randomUUID();
  const listeners = new Map();
  let stream, connecting, ready, stopped = false, token = null, hasState = false;
  // The session ticket stays on this device until Disconnect (or the runner refuses it), so an installed app opens
  // signed in. A ticket a tab kept before this was per device moves over.
  const remember = value => {
    try {
      if (value) localStorage.setItem('runner-session', value);
      else localStorage.removeItem('runner-session');
      sessionStorage.removeItem('runner-session');
    } catch { /* Memory-only access still works. */ }
  };
  try { token = localStorage.getItem('runner-session') || sessionStorage.getItem('runner-session'); } catch { /* Memory-only access still works. */ }
  if (token) remember(token);
  const headers = () => token ? { Authorization: 'Bearer ' + token } : {};
  document.body.classList.add('remote-view');
  const notice = document.createElement('div');
  notice.className = 'remote-connection'; notice.setAttribute('role', 'status'); notice.hidden = true;
  document.body.append(notice);
  const login = document.createElement('section');
  login.className = 'remote-login'; login.hidden = true;
  login.innerHTML = '<form><h1>Connect to your runner</h1><p>Use the connection link or key from the runner’s Settings.</p>' +
    '<label>Connection key<input type="password" autocomplete="off" spellcheck="false" required aria-label="Connection key"></label>' +
    '<button class="primary" type="submit">Connect</button><p role="alert"></p></form>';
  document.body.append(login);

  const status = text => { notice.textContent = text; notice.hidden = !text; };
  async function pair(key) {
    const response = await fetch('/api/pair', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      credentials: 'omit', redirect: 'error', body: JSON.stringify({ key }) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Could not connect.');
    token = result.token;
    remember(token);
  }

  function credentials() {
    window.HarnessVoice?.end();
    login.hidden = false;
    const form = login.querySelector('form'), input = login.querySelector('input');
    const message = login.querySelector('[role=alert]'), button = login.querySelector('button');
    input.focus();
    return new Promise(resolve => {
      form.onsubmit = async event => {
        event.preventDefault(); button.disabled = true; message.textContent = '';
        try {
          await pair(input.value.trim()); input.value = ''; login.hidden = true;
          form.onsubmit = null; resolve();
        } catch (error) { message.textContent = error.message; }
        finally { button.disabled = false; }
      };
    });
  }

  let delay = 2000;
  async function events() {
    if (stopped) return;
    stream?.abort();
    const current = new AbortController(); stream = current;
    let reason = 'Disconnected.', retry = true;
    try {
      const response = await fetch('/api/events?client=' + encodeURIComponent(client), {
        headers: headers(), credentials: 'omit', redirect: 'error', signal: current.signal,
      });
      if (response.status === 401) { current.abort(); ready = connect(); return; }
      if (!response.ok) {
        reason = (await response.json().catch(() => null))?.error || 'The runner refused the connection.';
        // Only a busy or failing runner recovers by itself; other refusals need the user.
        retry = [408, 429].includes(response.status) || response.status >= 500;
        return;
      }
      status(''); delay = 2000;
      const reader = response.body.getReader(), decoder = new TextDecoder();
      // parts: a long state arrives as `part` events joined before the event that closes it (RemoteRunner.event).
      // from: where the search for the next event end resumes, so a long event is not rescanned on every chunk.
      let buffer = '', from = 0, parts = [], pendingChars = 0, loadingMB = 0;
      const showLargeLoad = () => {
        if (hasState) return;
        const mb = Math.floor((pendingChars + buffer.length) / (1024 * 1024));
        if (mb < 2 || mb === loadingMB) return;
        loadingMB = mb;
        status(`Loading large history (${mb} MB)…`);
      };
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        buffer += decoder.decode(next.value, { stream: true });
        if (buffer.length > 32 * 1024 * 1024) {
          reason = 'The runner sent an event too large for browser access.';
          retry = false;
          return;
        }
        let end;
        while ((end = buffer.indexOf('\n\n', from)) >= 0) {
          const event = buffer.slice(0, end); buffer = buffer.slice(end + 2); from = 0;
          if (event.startsWith(':')) continue;
          const type = /^event: (.+)$/m.exec(event)?.[1];
          const data = event.split('\n').find(line => line.startsWith('data: '))?.slice(6);
          if (!data) continue;
          if (type === 'part') { parts.push(data); pendingChars += data.length; continue; }
          const value = JSON.parse(parts.join('') + data);
          parts = []; pendingChars = 0;
          if (type === 'state') {
            hasState = true;
            if (loadingMB) { loadingMB = 0; status(''); }
          }
          for (const callback of listeners.get(type) || []) {
            try { callback(value); } catch (error) { console.error(error); }
          }
        }
        if (!hasState && (parts.length || buffer.length >= 2 * 1024 * 1024)) showLargeLoad();
        from = Math.max(0, buffer.length - 1);
      }
    } catch { /* Reconnect snapshots replace missing intermediate updates. */ }
    finally {
      if (!stopped && stream === current && !current.signal.aborted) {
        if (retry) {
          status(reason + ' Reconnecting…');
          setTimeout(events, delay);
          delay = Math.min(delay * 2, 60000);
        } else {
          current.abort();
          status(reason + ' Reload this page to try again.');
        }
      }
    }
  }

  function connect() {
    if (connecting) return connecting;
    connecting = (async () => {
      const fragment = new URLSearchParams(location.hash.slice(1));
      const key = fragment.get('key');
      if (key) history.replaceState(null, '', location.pathname + location.search);
      try { if (key) await pair(key); }
      catch { await credentials(); }
      // Only a rejected session asks for the key again; a network blip or restarting runner is retried.
      for (let wait = 2000; ; wait = Math.min(wait * 2, 60000)) {
        const response = await fetch('/api/status', { headers: headers(), credentials: 'omit', redirect: 'error' }).catch(() => null);
        if (response?.ok) break;
        if (response?.status === 401) {
          token = null;
          remember(null);
          await credentials();
          continue;
        }
        const reason = response ? (await response.json().catch(() => null))?.error || 'The runner refused the connection.' : 'Disconnected.';
        status(reason + ' Reconnecting…');
        await new Promise(resolve => setTimeout(resolve, wait));
      }
      status('');
      events();
    })().finally(() => { connecting = null; });
    return connecting;
  }

  async function call(method, args) {
    await ready;
    let response;
    try {
      response = await fetch('/api/call', { method: 'POST', credentials: 'omit', redirect: 'error',
        headers: { ...headers(), 'Content-Type': 'application/json' }, body: JSON.stringify({ client, method, args,
          undefinedArgs: args.flatMap((value, index) => value === undefined ? [index] : []) }) });
    } catch {
      status('Disconnected. Reconnecting…');
      throw new Error('Connection interrupted. The request may have been saved; reconnect and check before sending it again.');
    }
    const result = await response.json();
    if (!response.ok) {
      if (response.status === 401) { stream?.abort(); ready = connect(); }
      throw new Error(result.error || 'Runner request failed.');
    }
    return result.result;
  }

  const api = { remote: true };
  for (const method of ['bootstrap', 'saveAgent', 'renameHub', 'saveGroup', 'deleteAgent',
    'browseWorkspace', 'settings', 'create', 'permissions', 'load', 'image', 'stepDetail', 'rename',
    'archive', 'deleteSession', 'preview', 'send', 'stop', 'reviseJob', 'reconcileJob', 'jobBudget',
    'stopArtifactRun', 'artifactAction', 'stopDownloads', 'appInfo', 'runnerInfo', 'updateStatus', 'queuedMessage', 'backgroundTask', 'replySuggestion', 'suggestNext', 'suggestWiki', 'summarizeLast', 'adviseChat', 'setGoal', 'editTasks', 'requestReview', 'visualize', 'compact',
    'clearConversation', 'acknowledgeTask', 'applyCopy', 'undoComparison', 'undoRule', 'dreamNow', 'dismissSkillNotice', 'previewUndo', 'undoTurn', 'trustWorkspace', 'proposeWiki', 'answer', 'answerConfirmation', 'renewModels', 'providerModels', 'providerUsage',
    'connectorList', 'connectorSave', 'connectorAction', 'openFile', 'linkImage', 'routineList',
    'voiceInfo', 'speechInfo', 'speechPrepare', 'voicePlan', 'voiceLiveStatus', 'voiceLiveStart', 'voiceLiveStop'])
    api[method] = (...args) => call(method, args);
  for (const method of ['nativeProviderAction',
    'runnerAutostart', 'runnerNotifications', 'quitRunner', 'restartRunner','exportConversation', 'cursorLogin',
    'cursorRefresh', 'cursorLogout', 'claudeLogin', 'claudeRefresh', 'claudeLogout', 'connectChatGPT', 'logoutChatGPT',
    'installProvider', 'providerSettings', 'providerKey', 'voiceKey', 'localModel', 'jevSaveKey',
    'jevRemoveKey', 'jevTest', 'checks', 'phasmaGameChecks', 'diagnostics', 'openLogs', 'checkUpdates', 'installUpdate', 'chooseWorkspace',
    'remoteInfo', 'remoteStart', 'remoteStop', 'remoteDisconnectAll', 'remoteResetLink'])
    api[method] = async () => { throw new Error('Use the runner host for this action.'); };
  api.nativeProviderAction = (id, action) => call('providerConnection', [id, action]);
  for (const [prefix, id] of [['claude', 'claude-cli'], ['cursor', 'cursor-cli']]) {
    api[prefix + 'Login'] = () => call('providerConnection', [id, 'connect']);
    api[prefix + 'Refresh'] = () => call('providerConnection', [id, 'refresh']);
    api[prefix + 'Logout'] = () => call('providerConnection', [id, 'disconnect']);
  }
  api.connectChatGPT = () => call('providerConnection', ['codex', 'connect']);
  api.logoutChatGPT = () => call('providerConnection', ['codex', 'disconnect']);
  for (const [method, event] of Object.entries({ onState: 'state', onUpdate: 'update', onConfirmation: 'confirmation', onVoice: 'voice' }))
    api[method] = callback => {
      const callbacks = listeners.get(event) || new Set(); listeners.set(event, callbacks); callbacks.add(callback);
      return () => callbacks.delete(callback);
    };
  api.copyText = text => navigator.clipboard.writeText(text);
  api.artifactAction = async args => {
    if (args.action !== 'download') return call('artifactAction', [args]);
    const result = await call('artifactDownload', [args]);
    if (!/^\/api\/download\/[A-Za-z0-9_-]{43}$/.test(result.url)) throw new Error('Invalid download link.');
    const link = document.createElement('a');
    link.href = result.url; link.download = result.filename; link.rel = 'noreferrer';
    // Let the browser download instead of invoking the app's external-link handler.
    link.addEventListener('click', event => event.stopPropagation());
    document.body.append(link); link.click(); link.remove();
  };
  api.openLink = async value => {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Only web links can be opened.');
    window.open(url.href, '_blank', 'noopener,noreferrer');
  };
  const toBase64 = bytes => {
    let binary = '';
    for (let i = 0; i < bytes.length; i += 32768) binary += String.fromCharCode(...bytes.subarray(i, i + 32768));
    return btoa(binary);
  };
  // Voice mode: this page records and plays, the runner listens and speaks. Both calls change nothing there, so they are
  // asked once more after a lost connection, and a moment without signal does not cost what was said.
  const twice = (method, args) => call(method, args).catch(() => new Promise(resolve => setTimeout(resolve, 1000)).then(() => call(method, args)));
  // Loads the model meanwhile; what goes wrong with it comes back with the first words.
  api.voiceStart = async () => { call('voicePrepare', []).catch(() => {}); };
  api.voiceStop = async () => null;
  api.voiceTranscribe = (_id, audio, options) => twice('voiceHear', [toBase64(new Uint8Array(audio)), options]);
  api.voiceLiveAudio = (id, audio) => call('voiceLiveAudio', [id, toBase64(new Uint8Array(audio))]);
  api.speechSay = async value => {
    const sound = await twice('speechSay', [value]);
    return { ...sound, pcm: new Int16Array(Uint8Array.from(atob(sound.pcm), char => char.charCodeAt(0)).buffer) };
  };
  api.disconnect = async () => {
    window.HarnessVoice?.end();
    await ready;
    const response = await fetch('/api/logout', { method: 'POST', credentials: 'omit', redirect: 'error',
      headers: { ...headers(), 'Content-Type': 'application/json' }, body: '{}' });
    if (!response.ok) throw new Error('Could not disconnect.');
    stream?.abort(); token = null;
    remember(null);
    ready = connect();
  };
  api.readDocument = async ({ name, bytes }) => {
    if (!(bytes instanceof Uint8Array) || bytes.length > 10 * 1024 * 1024) throw new Error('Use a document under 10 MB.');
    return call('readDocument', [{ name, base64: toBase64(bytes) }]);
  };
  window.router = api;
  ready = connect();
  window.addEventListener('pagehide', () => { stopped = true; stream?.abort(); });
  window.addEventListener('pageshow', event => { if (event.persisted) { stopped = false; ready = connect(); } });
})();
