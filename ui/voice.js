// Voice mode: a live conversation with the open chat. The microphone stays open, what the user says is written down and
// sent when they stop talking, and the replies are read aloud sentence by sentence; talking over a reply stops it.
// Listening, transcription and the voice all run on the computer Harness runs on (src/dictation.cjs, src/speech.cjs); a phone
// in browser access is its microphone and speaker.
(() => {
  const core = HarnessVoiceCore;
  const button = element('button', 'icon-button dictation-button');
  button.id = 'talk'; button.type = 'button';
  button.innerHTML = '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M3 10v4M7.5 6v12M12 3v18M16.5 7v10M21 10v4"/></svg>';
  const status = element('span', 'dictation-status');
  status.id = 'voice-status';
  const label = element('span');
  label.setAttribute('role', 'status');
  // Told the language, Whisper is faster and surer than when it has to detect it from a few words.
  const language = element('select');
  language.setAttribute('aria-label', 'Language you speak');
  for (const [name, title] of [['en', 'I speak English'], ['el', 'I speak Greek'], ['auto', 'English or Greek']]) language.add(new Option(title, name));
  language.value = localStorage.getItem('voiceLanguage') || 'en';
  if (!language.value) language.value = 'en';
  language.onchange = () => localStorage.setItem('voiceLanguage', language.value);
  const choice = element('select');
  choice.setAttribute('aria-label', 'Voice of the replies');
  status.append(label, language, choice);
  $('#send').before(button);
  $('#composer').append(status);

  const LIVE_CHUNK_SAMPLES = 1920; // ~120 ms at 16 kHz (3840 bytes)
  const MAX_PENDING_AUDIO_SAMPLES = 16000 * 3; // ~3 s of 16 kHz mono PCM16 (96 KB max backlog)
  const MAX_POST_SAMPLES = 30000; // 60,000 bytes per POST (safely under 64 KB server cap)

  let info = null, localSupported = false, liveEnabled = false, live = null, connecting = null, download = null, startSeq = 0;
  let voice = localStorage.getItem('voiceName');

  const available = () => localSupported || liveEnabled;
  const chat = current => state?.sessions.find(session => session.id === current.sessionId);
  // What the bot said to the user, newest last.
  const replies = current => (chat(current)?.items || []).slice(-40)
    .filter(item => item.type === 'agentMessage' && !item.internal && !item.agentReply && !item.bellOnly);
  // The chat's last moment so far, by the clock of the computer that writes the replies: a phone's clock may differ.
  const newest = sessionId => {
    const session = state.sessions.find(other => other.id === sessionId);
    return Math.max(session?.updated || 0, ...(session?.items || []).map(item => item.createdAt || 0));
  };
  const blocked = () => submitting || readingImages || changingPermissions;
  // A reply is being read, or its next sentence is on its way.
  const hasLivePlayback = current => current.playing.length > 0 || !!current.livePlayerPlaying || !!(current.livePlayerQueue?.length);
  const speaking = current => hasLivePlayback(current) || current.queue.length > 0;
  const createDetector = current => new core.Detector({
    onStart: () => heardStart(current),
    onEnd: pcm => heardEnd(current, pcm),
  });

  function loadInfo() {
    const liveStatusPromise = typeof api.voiceLiveStatus === 'function'
      ? Promise.resolve().then(() => api.voiceLiveStatus()).catch(() => null)
      : Promise.resolve(null);
    return Promise.all([
      Promise.resolve().then(() => api.voiceInfo()).catch(error => ({ supported: false, reason: error.message })),
      Promise.resolve().then(() => api.speechInfo()).catch(error => ({ supported: false, reason: error.message })),
      liveStatusPromise,
    ]).then(([listening, speech, liveStatus]) => {
      info = !listening?.supported ? (listening || { supported: false }) : (speech || { supported: false });
      localSupported = !!(listening?.supported && speech?.supported);
      const picked = liveStatus?.liveProvider;
      const pickedKey = (picked === 'gemini' || picked === 'openai')
        ? !!liveStatus?.keys?.[picked]?.configured
        : !!(liveStatus?.keys?.gemini?.configured || liveStatus?.keys?.openai?.configured);
      liveEnabled = liveStatus?.setting !== 'local' && pickedKey;
      if (localSupported && !choice.options.length && Array.isArray(speech.voices))
        for (const name of speech.voices)
          choice.add(new Option(`${name[0] === 'M' ? 'Male' : 'Female'} voice ${name.slice(1)}`, name));
      if (localSupported && Array.isArray(speech.voices) && !speech.voices.includes(voice))
        voice = speech.voices[0];
      if (voice) choice.value = voice;
      renderVoice();
    }).catch(error => {
      info = { supported: false, reason: error.message };
      localSupported = false;
      liveEnabled = false;
      renderVoice();
    });
  }

  function stateText(current) {
    if (!current) {
      if (connecting) return connecting.label && connecting.label !== 'Voice' ? `Connecting to ${connecting.label}…` : 'Connecting…';
      if (download != null) return `Downloading the voice… ${download}%`;
      return '';
    }
    if (current.ending) return 'Ending voice…';
    if (current.mode !== 'local') {
      const prefix = current.label || 'Live voice';
      if (!current.microphone) return `${prefix} · Starting…`;
      if (current.liveState === 'hearing') return `${prefix} · Hearing you…`;
      if (current.liveState === 'speaking' || hasLivePlayback(current)) return `${prefix} · Speaking · talk to interrupt`;
      return `${prefix} · Listening…`;
    }
    let base;
    if (!current.microphone) base = 'Starting…';
    else if (current.progress) base = `Downloading the speech model… ${current.progress.percent}%`;
    else if (current.hearing) base = 'Hearing you…';
    else if (current.writing) base = 'Writing it down…';
    else if (current.heard) base = 'Go on…';
    else if (download != null) base = `Listening · downloading the voice… ${download}%`;
    else if (speaking(current)) base = 'Speaking · talk to interrupt';
    else base = state?.busy === current.sessionId ? 'Thinking…' : 'Listening…';
    return current.fallbackNote ? `${current.fallbackNote} · ${base}` : base;
  }

  function renderVoice() {
    if (live && (live.sessionId !== selectedId || live.agentId !== selectedAgent || readOnlyNote())) end();
    if (connecting && readOnlyNote()) end();
    const isActive = !!(live || connecting);
    button.disabled = !isActive && (blocked() || !available() || !!readOnlyNote());
    button.classList.toggle('active', isActive);
    button.setAttribute('aria-pressed', String(isActive));
    const firstUse = localSupported && info?.download ? ` · first use downloads a ${info.download} voice` : '';
    button.title = live ? 'End voice mode'
      : connecting ? 'Cancel voice connection'
      : available() ? `Voice mode: talk with this chat and hear its replies${firstUse}`
      : info?.reason || 'Checking voice mode…';
    button.setAttribute('aria-label', button.title);
    status.hidden = !(live || connecting || download != null);
    if (!live) {
      choice.hidden = true;
      if (connecting || download != null) {
        const text = stateText(null);
        if (label.textContent !== text) label.textContent = text;
      }
      return;
    }
    choice.hidden = live.mode !== 'local';
    // Set only when it changes, so screen readers do not repeat it on every update.
    const text = stateText(live);
    if (label.textContent !== text) label.textContent = text;
    if (live.mode === 'local') {
      follow(live);
      if (live?.unsent && !blocked() && state.connection === 'ready') setTimeout(submit);
    }
  }

  // ---- Listening ----

  function stopMicTracks(current) {
    const tracks = current?.microphone?.stream?.getTracks?.() || [];
    for (const track of tracks) {
      track.onended = null;
      try { track.stop(); } catch {}
    }
  }

  function finishAfterPlayback(current) {
    if (live !== current) return;
    current.ending = true;
    current.closingAfterAudio = true;
    clearTimeout(current.wait);
    if (current.pendingAudio) {
      current.pendingAudio = [];
      current.pendingAudioSamples = 0;
    }
    if (current.liveChunk) {
      current.liveChunk = [];
      current.liveChunkSamples = 0;
    }
    current.heard = '';
    current.hearing = false;
    current.unsent = false;
    stopMicTracks(current);
    current.livePlayer?.port.postMessage({ type: 'drain' });
    if (!current.making && !current.queue?.length && !hasLivePlayback(current)) {
      end();
      return;
    }
    if (!current.closeTimer) {
      current.closeTimer = setTimeout(() => { if (live === current) end(); }, 4000);
    }
    renderVoice();
  }

  function handleMicBlock(current, block) {
    if (live !== current || current.ending) return;
    if (current.mode === 'local') {
      current.detector?.push(block, speaking(current));
      return;
    }
    if (!block?.length) return;
    current.liveChunk.push(block);
    current.liveChunkSamples += block.length;
    if (current.liveChunkSamples < LIVE_CHUNK_SAMPLES) return;
    const merged = new Int16Array(current.liveChunkSamples);
    let offset = 0;
    for (const part of current.liveChunk) {
      merged.set(part, offset);
      offset += part.length;
    }
    let at = 0;
    for (; at + LIVE_CHUNK_SAMPLES <= merged.length; at += LIVE_CHUNK_SAMPLES) {
      enqueueLiveAudio(current, merged.slice(at, at + LIVE_CHUNK_SAMPLES));
    }
    const rest = merged.slice(at);
    current.liveChunk = rest.length ? [rest] : [];
    current.liveChunkSamples = rest.length;
  }

  function enqueueLiveAudio(current, chunk) {
    if (live !== current || current.mode === 'local' || current.ending || typeof api.voiceLiveAudio !== 'function') return;
    current.pendingAudioSamples = (current.pendingAudioSamples || 0) + chunk.length;
    current.pendingAudio.push(chunk);
    while (current.pendingAudioSamples > MAX_PENDING_AUDIO_SAMPLES && current.pendingAudio.length > 1) {
      const dropped = current.pendingAudio.shift();
      current.pendingAudioSamples = Math.max(0, current.pendingAudioSamples - dropped.length);
    }
    pumpLiveAudio(current);
  }

  async function pumpLiveAudio(current) {
    if (current.sendingAudio) return;
    current.sendingAudio = true;
    try {
      while (live === current && current.mode !== 'local' && !current.ending && current.pendingAudio.length) {
        const first = current.pendingAudio.shift();
        const parts = [first];
        let total = first.length;
        while (current.pendingAudio.length && total + current.pendingAudio[0].length <= MAX_POST_SAMPLES) {
          const next = current.pendingAudio.shift();
          parts.push(next);
          total += next.length;
        }
        current.pendingAudioSamples = Math.max(0, (current.pendingAudioSamples || 0) - total);
        let batch;
        if (parts.length === 1) {
          batch = (first.byteOffset === 0 && first.byteLength === first.buffer.byteLength) ? first : first.slice();
        } else {
          batch = new Int16Array(total);
          let offset = 0;
          for (const part of parts) {
            batch.set(part, offset);
            offset += part.length;
          }
        }
        try {
          await api.voiceLiveAudio(current.id, batch.buffer);
          current.audioFailures = 0;
        } catch {
          if (live !== current || current.mode === 'local' || current.ending) break;
          current.audioFailures = (current.audioFailures || 0) + 1;
          if (current.audioFailures >= 3) {
            if (localSupported) api.voiceLiveStop?.(current.id).catch(() => {});
            fallbackToLocal(current, 'Lost connection to live voice.');
            break;
          }
        }
      }
    } finally {
      current.sendingAudio = false;
    }
  }

  function heardStart(current) {
    if (live !== current || current.ending) return;
    current.hearing = true;
    clearTimeout(current.wait);
    current.overReply ||= speaking(current);
    pause(current);
    renderVoice();
  }

  async function heardEnd(current, pcm) {
    current.hearing = false; current.writing++;
    renderVoice();
    let text = '';
    try {
      // Terms from the bot's messages only: the user's own may hold words that were misheard.
      const words = core.vocabulary(replies(current).map(item => item.text || ''));
      text = (await api.voiceTranscribe(current.id, pcm.buffer, { words, language: language.value })).text || '';
    } catch (error) {
      if (live === current) notify(error);
    }
    current.writing--;
    // Voice mode ended meanwhile: the words wait in the draft.
    if (live !== current) { if (text) HarnessDictation.addWords(current.sessionId, text); return; }
    if (current.ending) return;
    if (current.overReply && core.echo(text, current.said.join(' '))) text = '';
    if (text) current.heard += (current.heard ? ' ' : '') + text;
    settle(current);
  }

  // Once nothing more is being said: sends what was heard, or goes on with the reply when it was only a noise.
  function settle(current) {
    if (current.ending || current.hearing || current.writing) return;
    if (current.heard) {
      clearTimeout(current.wait);
      if (core.unfinished(current.heard)) current.wait = setTimeout(() => send(current), 1300);
      else send(current);
    } else {
      current.overReply = false;
      pump(current);
    }
    renderVoice();
  }

  function send(current) {
    if (live !== current || current.ending) return;
    current.fallbackNote = null;
    // A leading slash would run a command.
    const text = current.heard.replace(/^[\s/]+/, '');
    current.heard = '';
    if (typeof core.wantsVoiceOff === 'function' && core.wantsVoiceOff(text)) {
      end();
      return;
    }
    // The rest of the reply that was talked over is not read any more.
    if (current.overReply) {
      current.queue = [];
      for (const item of replies(current)) current.taken.set(item.id, Infinity);
      current.overReply = false;
    }
    HarnessDictation.addWords(current.sessionId, text);
    submit();
  }

  // Through the composer, like a typed message: what cannot be sent now stays in the draft, and goes out once it can.
  function submit() {
    if (!live || !$('#prompt').value.trim()) { if (live) live.unsent = false; return; }
    live.unsent = blocked() || state.connection !== 'ready';
    if (!live.unsent && !knownCommand($('#prompt').value.trim())) $('#composer').requestSubmit();
    renderVoice();
  }

  // ---- Speaking ----

  // New sentences of the replies written since voice mode started.
  function follow(current) {
    if (current.mode !== 'local') return;
    const session = chat(current), last = session?.items.at(-1);
    for (const item of replies(current)) {
      const taken = current.taken.get(item.id) || 0;
      if (taken === Infinity || !(item.createdAt > current.since)) continue;
      const writing = item === last && state.busy === current.sessionId && !!item.turnId && session.turnId === item.turnId;
      const parsed = taskLine(item.text || '');
      const sentences = core.sentences(parsed.text, !writing, { earlyClause: true });
      current.taken.set(item.id, writing ? Math.max(taken, sentences.length) : Infinity);
      current.queue.push(...sentences.slice(taken).map(text => ({ text })));
      if (!writing && (item.endVoice === true || parsed.endVoice))
        current.endAfterReply = true;
    }
    pump(current);
    if (current.endAfterReply && !current.closingAfterAudio)
      finishAfterPlayback(current);
  }

  // Makes the next sentence's sound while the one before it plays.
  async function pump(current) {
    if (live !== current || current.mode !== 'local' || !current.microphone || current.making ||
        (!current.closingAfterAudio && (current.hearing || current.writing || current.heard)) ||
        !current.queue.length || current.playing.length > 1) return;
    const next = current.queue[0], pauses = current.pauses;
    current.making = true;
    try {
      next.sound ||= await api.speechSay({ text: next.text, voice });
      // Talked over meanwhile: the sentence stays first in line.
      if (live === current && pauses === current.pauses && current.queue[0] === next) {
        current.queue.shift();
        play(current, next);
      }
    } catch (error) {
      if (live === current) { current.queue = []; notify(new Error(`The reply could not be read aloud: ${errorText(error)}`)); }
    } finally {
      current.making = false;
    }
    if (live === current) {
      if (current.closingAfterAudio && !current.queue.length && !current.playing.length) { end(); return; }
      renderVoice();
      pump(current);
    }
  }

  // Played by the page itself, so the browser's echo cancellation can take it out of the microphone.
  function play(current, sentence) {
    const { pcm, sampleRate } = sentence.sound;
    if (!pcm.length) return;
    const { context } = current.microphone;
    const buffer = context.createBuffer(1, pcm.length, sampleRate);
    buffer.copyToChannel(Float32Array.from(pcm, sample => sample / 0x8000), 0);
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    const at = Math.max(context.currentTime + 0.02, current.until);
    source.start(at);
    current.until = at + buffer.duration;
    const entry = { source, sentence };
    current.playing.push(entry);
    current.said = [...current.said, sentence.text].slice(-6);
    source.onended = () => {
      current.playing = current.playing.filter(other => other !== entry);
      if (live === current) {
        if (current.closingAfterAudio && !current.making && !current.queue.length && !current.playing.length) { end(); return; }
        renderVoice();
        pump(current);
      }
    };
  }

  function decodePcm16(base64, current) {
    if (typeof base64 !== 'string' || !base64) return new Int16Array(0);
    const binary = atob(base64);
    const carry = current?.liveAudioCarry;
    const prefix = carry ? carry.length : 0;
    const total = prefix + binary.length;
    const usable = total - (total % 2);
    const bytes = new Uint8Array(usable);
    if (prefix && usable > 0) bytes[0] = carry[0];
    for (let i = 0; i < usable - prefix; i++) bytes[prefix + i] = binary.charCodeAt(i);
    if (current)
      current.liveAudioCarry = total % 2 ? new Uint8Array([binary.length ? binary.charCodeAt(binary.length - 1) : carry[0]]) : null;
    return new Int16Array(bytes.buffer, 0, usable / 2);
  }

  function setupLivePlayer(current) {
    const context = current?.microphone?.context;
    if (!context?.audioWorklet || typeof AudioWorkletNode !== 'function') {
      current.livePlayerFailed = true;
      drainLivePlayerQueue(current);
      return;
    }
    current.livePlayerLoading = true;
    context.audioWorklet.addModule('pcm-player.js').then(() => {
      if (live !== current || current.mode === 'local' || !current.microphone) return;
      const node = new AudioWorkletNode(context, 'pcm-player', { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [1] });
      node.port.onmessage = event => {
        if (live !== current) return;
        if (event.data?.type === 'state') {
          current.livePlayerPlaying = !!event.data.playing;
          if (!current.livePlayerPlaying && current.closingAfterAudio && !hasLivePlayback(current)) {
            end();
            return;
          }
          renderVoice();
        }
      };
      node.connect(context.destination);
      current.livePlayer = node;
      current.livePlayerLoading = false;
      drainLivePlayerQueue(current);
      if (current.closingAfterAudio) node.port.postMessage({ type: 'drain' });
    }).catch(() => {
      if (live !== current) return;
      current.livePlayerLoading = false;
      current.livePlayerFailed = true;
      drainLivePlayerQueue(current);
    });
  }

  function drainLivePlayerQueue(current) {
    const queued = current.livePlayerQueue;
    if (!queued?.length) return;
    current.livePlayerQueue = [];
    for (const item of queued) {
      if (live !== current || current.mode === 'local') return;
      if (current.livePlayer) {
        current.livePlayerPlaying = true;
        current.livePlayer.port.postMessage({ type: 'push', pcm: item.pcm, sampleRate: item.rate }, [item.pcm.buffer]);
      } else {
        playLiveAudioBuffer(current, item.pcm, item.rate);
      }
    }
  }

  function playLiveAudioBuffer(current, pcm, rate) {
    const { context } = current.microphone;
    const freshBurst = current.until <= context.currentTime + 0.005;
    const floats = Float32Array.from(pcm, sample => sample / 0x8000);
    if (freshBurst) {
      const ramp = Math.min(floats.length, Math.max(1, Math.round(rate * 0.002)));
      for (let i = 0; i < ramp; i++) floats[i] *= i / ramp;
    }
    const buffer = context.createBuffer(1, floats.length, rate);
    buffer.copyToChannel(floats, 0);
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    const at = freshBurst ? context.currentTime + 0.08 : current.until;
    source.start(at);
    current.until = at + buffer.duration;
    const entry = { source, sentence: null };
    current.playing.push(entry);
    source.onended = () => {
      current.playing = current.playing.filter(other => other !== entry);
      if (live === current) {
        if (current.closingAfterAudio && !hasLivePlayback(current)) { end(); return; }
        renderVoice();
      }
    };
  }

  function playLiveAudio(current, pcmBase64, sampleRate = 24000) {
    if (live !== current || current.mode === 'local' || !current.microphone) return;
    let pcm;
    try { pcm = decodePcm16(pcmBase64, current); } catch { return; }
    if (!pcm.length) return;
    const rate = Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : 24000;
    if (current.livePlayer) {
      current.livePlayerPlaying = true;
      current.livePlayer.port.postMessage({ type: 'push', pcm, sampleRate: rate }, [pcm.buffer]);
      return;
    }
    if (current.livePlayerLoading) {
      (current.livePlayerQueue ||= []).push({ pcm, rate });
      return;
    }
    playLiveAudioBuffer(current, pcm, rate);
  }

  // Stops the sound; what was not heard to its end is first in line again.
  function pause(current) {
    for (const { source } of current.playing) {
      source.onended = null;
      try { source.stop(); } catch {}
    }
    if (current.livePlayer) {
      try { current.livePlayer.port.postMessage({ type: 'flush' }); } catch {}
    }
    current.livePlayerQueue = [];
    current.livePlayerPlaying = false;
    const sentences = current.playing.map(entry => entry.sentence).filter(Boolean);
    if (sentences.length) current.queue.unshift(...sentences);
    current.playing = []; current.until = 0; current.liveAudioCarry = null; current.pauses++;
  }

  function fallbackToLocal(current, reason) {
    if (live !== current || current.mode === 'local' || current.ending) return;
    pause(current);
    try { current.livePlayer?.disconnect(); } catch {}
    current.livePlayer = null;
    current.livePlayerLoading = false;
    current.pendingAudio = [];
    current.pendingAudioSamples = 0;
    current.audioFailures = 0;
    current.liveChunk = [];
    current.liveChunkSamples = 0;
    if (!localSupported) {
      end();
      notify(new Error(reason || 'Live voice disconnected.'));
      return;
    }
    current.mode = 'local';
    current.label = 'Local fast';
    current.fallbackNote = 'Switched to Voice Mode';
    current.liveState = null;
    current.detector = createDetector(current);
    current.since = newest(current.sessionId);
    current.taken = new Map();
    current.queue = [];
    current.said = [];
    current.hearing = false;
    current.writing = 0;
    current.heard = '';
    current.overReply = false;
    current.unsent = false;
    current.making = false;
    renderVoice();
    api.voiceStart({ id: current.id, sessionId: current.sessionId, live: true }).then(() => {
      if (live !== current) {
        api.voiceStop(current.id).catch(() => {});
        return;
      }
      api.speechPrepare().then(loadInfo).catch(error => {
        if (live === current) notify(new Error(`Replies cannot be read aloud: ${errorText(error)}`));
      });
    }).catch(error => {
      if (live === current) { end(); notify(error); }
    });
  }

  // ---- Start and end ----

  // A phone would turn its screen off in the middle of a conversation, and the page would stop with it. Browsers drop the
  // lock whenever the page is hidden, so it is taken again when the user comes back.
  async function keepAwake(current) {
    if (!api.remote || !current || document.hidden) return;
    current.microphone?.context.resume().catch(() => {});
    const lock = await navigator.wakeLock?.request('screen').catch(() => null);
    if (live === current) current.awake = lock;
    else lock?.release();
  }

  async function start() {
    if (live || connecting || blocked() || !available() || readOnlyNote()) return;
    const seq = ++startSeq;
    const pending = { seq, id: null, mode: null, label: 'Voice', holdsSubmit: true, stopped: false };
    connecting = pending;
    submitting = true;
    renderVoice();
    renderSendButton();
    let startedLive = null, fallbackReason = null;
    try {
      if (window.HarnessDictation.active()) await window.HarnessDictation.finish();
      if (seq !== startSeq) return;
      if (!selectedId) await createDraftSession();
      if (seq !== startSeq) return;
      const id = crypto.randomUUID();
      const mode = typeof currentMode === 'function' ? currentMode() : undefined;
      const plan = typeof api.voicePlan === 'function'
        ? await api.voicePlan({ agentId: selectedAgent, sessionId: selectedId, mode }).catch(() => null)
        : null;
      if (seq !== startSeq || document.body.classList.contains('phone-list')) return;

      if (plan && plan.engine !== 'local' && typeof api.voiceLiveStart === 'function') {
        pending.id = id;
        pending.mode = plan.engine;
        pending.label = plan.label || 'Live voice';
        connecting = pending;
        renderVoice();
        const started = await api.voiceLiveStart({
          id, agentId: selectedAgent, sessionId: selectedId, mode, language: language.value,
        }).catch(err => ({ fallback: true, reason: err?.message || 'Live voice could not start.' }));
        if (seq !== startSeq || document.body.classList.contains('phone-list')) {
          const stopId = started?.id || id;
          if (!pending.stopped || stopId !== pending.id || (started && !started.fallback)) {
            api.voiceLiveStop?.(stopId).catch(() => {});
          }
          return;
        }
        if (started && !started.fallback) {
          startedLive = {
            id: started.id || id,
            agentId: selectedAgent,
            sessionId: selectedId,
            mode: started.engine || plan.engine,
            label: started.label || plan.label || 'Live voice',
            liveState: 'listening',
            liveChunk: [],
            liveChunkSamples: 0,
            sendingAudio: false,
            pendingAudio: [],
            pendingAudioSamples: 0,
            audioFailures: 0,
            since: newest(selectedId),
            microphone: null,
            hearing: false,
            writing: 0,
            heard: '',
            overReply: false,
            unsent: false,
            taken: new Map(),
            queue: [],
            playing: [],
            said: [],
            until: 0,
            pauses: 0,
            making: false,
            ending: false,
            closingAfterAudio: false,
            endAfterReply: false,
            serverClosed: false,
            closeTimer: null,
          };
          live = startedLive;
        } else {
          fallbackReason = started?.reason || 'Live voice unavailable.';
        }
      }

      if (!startedLive) {
        if (!localSupported) {
          notify(new Error(fallbackReason || plan?.reason || info?.reason || 'Voice mode is unavailable.'));
          return;
        }
        pending.id = id;
        pending.mode = 'local';
        pending.label = 'Voice';
        connecting = pending;
        renderVoice();
        await api.voiceStart({ id, sessionId: selectedId, live: true });
        if (seq !== startSeq || document.body.classList.contains('phone-list')) {
          api.voiceStop(id).catch(() => {});
          return;
        }
        live = {
          id,
          agentId: selectedAgent,
          sessionId: selectedId,
          mode: 'local',
          label: 'Local fast',
          fallbackNote: fallbackReason ? 'Switched to Voice Mode' : null,
          since: newest(selectedId),
          microphone: null,
          hearing: false,
          writing: 0,
          heard: '',
          overReply: false,
          unsent: false,
          taken: new Map(),
          queue: [],
          playing: [],
          said: [],
          until: 0,
          pauses: 0,
          making: false,
          ending: false,
          closingAfterAudio: false,
          endAfterReply: false,
          serverClosed: false,
          closeTimer: null,
        };
      }
    } catch (error) { notify(error); return; }
    finally {
      if (connecting?.seq === seq) connecting = null;
      if (pending.holdsSubmit) {
        pending.holdsSubmit = false;
        submitting = false;
      }
      render();
    }

    const current = live;
    if (!current) return;
    keepAwake(current);
    if (current.mode === 'local') {
      current.detector = createDetector(current);
      api.speechPrepare().then(loadInfo).catch(error => {
        if (live === current) notify(new Error(`Replies cannot be read aloud: ${errorText(error)}`));
      });
    }
    try {
      const microphone = await window.HarnessDictation.openMicrophone(block => handleMicBlock(current, block));
      if (live !== current) { microphone.close(); return; }
      current.microphone = microphone;
      if (current.mode !== 'local') setupLivePlayer(current);
      if (current.ending) {
        stopMicTracks(current);
      } else {
        for (const track of microphone.stream.getTracks())
          track.onended = () => { if (live === current) { end(); notify(new Error('Voice mode ended: the microphone was disconnected.')); } };
      }
      renderVoice();
    } catch (error) {
      if (live === current) { end(); notify(new Error(`The microphone could not start: ${error.message}`)); }
    }
  }

  function end() {
    startSeq++;
    const pending = connecting;
    connecting = null;
    if (pending) {
      if (pending.holdsSubmit) {
        pending.holdsSubmit = false;
        submitting = false;
      }
      if (pending.id && !pending.stopped) {
        pending.stopped = true;
        if (pending.mode && pending.mode !== 'local') api.voiceLiveStop?.(pending.id).catch(() => {});
        else api.voiceStop?.(pending.id).catch(() => {});
      }
    }
    const current = live;
    if (!current) {
      if (pending) render();
      return;
    }
    live = null;
    clearTimeout(current.wait);
    clearTimeout(current.closeTimer);
    current.closeTimer = null;
    if (current.pendingAudio) {
      current.pendingAudio = [];
      current.pendingAudioSamples = 0;
    }
    current.audioFailures = 0;
    if (current.liveChunk) { current.liveChunk = []; current.liveChunkSamples = 0; }
    pause(current);
    try { current.livePlayer?.disconnect(); } catch {}
    current.livePlayer = null;
    current.microphone?.close();
    current.awake?.release();
    if (current.heard) HarnessDictation.addWords(current.sessionId, current.heard);
    if (current.mode !== 'local') {
      if (!current.serverClosed) api.voiceLiveStop?.(current.id).catch(() => {});
    } else api.voiceStop(current.id).catch(() => {});
    renderSendButton();
  }

  button.onclick = () => ((live || connecting) ? end() : start().catch(notify));
  choice.onchange = () => {
    voice = choice.value;
    localStorage.setItem('voiceName', voice);
    if (live && live.mode === 'local' && !live.ending && !speaking(live)) { live.queue.push({ text: 'This is how I sound.' }); pump(live); }
  };
  api.onVoice(event => {
    if (event.type === 'speech') {
      download = event.percent;
    } else if (live && event.id === live.id) {
      if (event.type === 'liveAudio') {
        playLiveAudio(live, event.pcmBase64, event.sampleRate);
      } else if (event.type === 'liveInterrupt') {
        pause(live);
      } else if (event.type === 'liveState') {
        if (event.label) live.label = event.label;
        live.liveState = event.state;
        if (event.state === 'listening') {
          live.livePlayer?.port.postMessage({ type: 'drain' });
        } else if (event.state === 'ending') {
          live.ending = true;
          live.pendingAudio = [];
          live.pendingAudioSamples = 0;
          live.liveChunk = [];
          live.liveChunkSamples = 0;
          stopMicTracks(live);
        } else if (event.state === 'closed') {
          live.serverClosed = true;
          if (event.afterAudio && hasLivePlayback(live)) finishAfterPlayback(live);
          else end();
          return;
        }
      } else if (event.type === 'liveFallback') {
        fallbackToLocal(live, event.reason);
        return;
      } else if (event.type === 'liveTranscript') {
        return;
      } else {
        live.progress = event.progress || null;
        if (event.error && event.error !== live.error) { live.error = event.error; notify(new Error(event.error)); }
        // Harness was hidden, or the recording ended there.
        if (event.state === 'idle') { end(); return; }
      }
    } else return;
    renderVoice();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (api.remote) end();
    } else {
      keepAwake(live);
    }
  });
  addEventListener('pagehide', () => end());
  addEventListener('beforeunload', () => end());
  window.HarnessVoice = { render: renderVoice, active: () => !!(live || connecting), connecting: () => !!connecting, end, refresh: loadInfo };
  loadInfo();
  renderVoice();
})();
