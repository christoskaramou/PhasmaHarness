// Harness's own agent loop for API providers (LM Studio, DeepSeek API, any OpenAI-compatible endpoint), so they never
// need Codex. It streams chat completions, runs the model's tool calls and reports Claude-style events to sendCLI.
const fs = require('node:fs');
const { cacheUsage, expiringCache } = require('./prompt-cache.cjs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { spawnOwned, stopTree } = require('../process-tree.cjs');

const RG = path.join(__dirname, '..', '..', 'tools', 'bin', process.platform === 'win32' ? 'rg.exe' : 'rg');
const MAX_STEPS = 100;
// Cache refreshes while tools run (ApiAgent.keepCacheWarm): four minutes after the last request began, at most 12 per wait.
const KEEPALIVE_MS = 240000, KEEPALIVES = 12;
const OUTPUT_LIMIT = 30000;
const PROMPT_PROGRESS = [
  ['processed', 'Processed', 'tokens'], ['total', 'Total', 'tokens'], ['cache', 'Cached', 'tokens'], ['time_ms', 'Elapsed', 'ms'],
];
const READS = new Set(['read_file', 'list_files', 'search']);
const SHELL = process.platform === 'win32' ? 'PowerShell' : 'bash';

const TOOLS = [
  { name: 'read_file', description: 'Read a text file. Returns numbered lines; use offset and limit for large files.',
    parameters: { type: 'object', properties: { path: { type: 'string' }, offset: { type: 'integer', minimum: 1 }, limit: { type: 'integer', minimum: 1 } }, required: ['path'] } },
  { name: 'list_files', description: 'List files under a folder (respects .gitignore). Optional glob, for example "*.cjs".',
    parameters: { type: 'object', properties: { path: { type: 'string' }, glob: { type: 'string' } } } },
  { name: 'search', description: 'Search file contents with a regular expression (ripgrep). Returns path:line:text.',
    parameters: { type: 'object', properties: { pattern: { type: 'string' }, path: { type: 'string' }, glob: { type: 'string' } }, required: ['pattern'] } },
  { name: 'write_file', description: 'Create or replace a whole file.',
    parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } },
  { name: 'edit_file', description: 'Replace one exact, unique occurrence of old_text with new_text in a file.',
    parameters: { type: 'object', properties: { path: { type: 'string' }, old_text: { type: 'string' }, new_text: { type: 'string' } }, required: ['path', 'old_text', 'new_text'] } },
  { name: 'run_command', description: `Run a ${SHELL} command in the workspace and return its output.`,
    parameters: { type: 'object', properties: { command: { type: 'string' }, timeout_seconds: { type: 'integer', minimum: 1, maximum: 1800 } }, required: ['command'] } },
];

// The Claude/Cursor rules: reads inside the workspace run; edits run with Workspace access; commands and anything
// outside the workspace ask, unless the session has Full access.
function needsApproval(name, inside, access) {
  if (access === 'danger-full-access') return false;
  if (READS.has(name)) return !inside;
  if (name === 'write_file' || name === 'edit_file') return !(inside && access === 'workspace-write');
  return true;
}

// Real paths, so a link inside the workspace cannot reach outside it.
function inside(root, full) {
  let probe = full;
  while (!fs.existsSync(probe) && path.dirname(probe) !== probe) probe = path.dirname(probe);
  const real = path.join(fs.realpathSync.native(probe), path.relative(probe, full));
  const relative = path.relative(fs.realpathSync.native(root), real);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function bounded(text) {
  return text.length > OUTPUT_LIMIT ? text.slice(0, OUTPUT_LIMIT) + `\n[truncated ${text.length - OUTPUT_LIMIT} characters]` : text;
}

async function runProcess(file, args, cwd, signal, timeoutMs = 120000) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawnOwned(spawn, file, args, { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  const collect = data => { if (output.length < OUTPUT_LIMIT * 2) output += data; };
  child.stdout.on('data', collect); child.stderr.on('data', collect);
  const stop = () => stopTree(child);
  const timer = setTimeout(stop, timeoutMs);
  signal?.addEventListener('abort', stop, { once: true });
  try {
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
    if (signal?.aborted) throw new Error('Stopped.');
    return { code, output: bounded(output) };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', stop);
    await stopTree(child);
  }
}

async function execute(name, args, cwd, full, signal) {
  if (name === 'read_file') {
    const lines = (await fs.promises.readFile(full, 'utf8')).split(/\r?\n/);
    const start = Math.max(1, args.offset || 1), end = Math.min(lines.length, start - 1 + (args.limit || 2000));
    return bounded(lines.slice(start - 1, end).map((line, index) => `${start + index}\t${line}`).join('\n') +
      (end < lines.length ? `\n[${lines.length - end} more lines; use offset ${end + 1}]` : ''));
  }
  if (name === 'list_files' || name === 'search') {
    // A relative target keeps ripgrep's output paths relative to the workspace.
    const target = path.relative(cwd, full) || '.', glob = args.glob ? ['-g', String(args.glob)] : [];
    const rg = name === 'list_files' ? ['--files', ...glob, target] : ['-n', '--no-heading', ...glob, '-e', String(args.pattern), target];
    const { code, output } = await runProcess(RG, rg, cwd, signal);
    if (code > 1) throw new Error(output || 'Search failed.');
    return output.trim() || 'No matches.';
  }
  if (name === 'write_file') {
    await fs.promises.mkdir(path.dirname(full), { recursive: true });
    await fs.promises.writeFile(full, String(args.content));
    return `Wrote ${path.relative(cwd, full) || full}.`;
  }
  if (name === 'edit_file') {
    const text = await fs.promises.readFile(full, 'utf8'), old = String(args.old_text);
    const count = old ? text.split(old).length - 1 : 0;
    if (count !== 1) throw new Error(count ? `old_text occurs ${count} times; include more context.` : 'old_text was not found.');
    await fs.promises.writeFile(full, text.replace(old, () => String(args.new_text)));
    return `Edited ${path.relative(cwd, full) || full}.`;
  }
  const shell = process.platform === 'win32' ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', String(args.command)]] : ['/bin/bash', ['-lc', String(args.command)]];
  const { code, output } = await runProcess(shell[0], shell[1], cwd, signal, (args.timeout_seconds || 600) * 1000);
  return `Exit code ${code}\n${output}`;
}

async function* events(body) {
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    for (let index; (index = buffer.indexOf('\n')) >= 0;) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') return;
      try { yield JSON.parse(data); } catch { /* keep-alive or a partial vendor line */ }
    }
  }
}

class ApiAgent {
  constructor(providers, directory) {
    this.providers = providers; this.directory = directory;
  }

  load(id) {
    try {
      if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error('Invalid conversation ID.');
      const saved = JSON.parse(fs.readFileSync(path.join(this.directory, `${id}.json`), 'utf8'));
      if (!Array.isArray(saved.messages) || !saved.messages.length) throw new Error('Missing conversation messages.');
      return saved.messages;
    } catch (error) {
      if (error.code && error.code !== 'ENOENT') throw error;
      throw Object.assign(new Error('The saved API conversation is unavailable. No request was sent. Retry to restore it from Harness chat history.'), { code: 'API_HISTORY_UNAVAILABLE' });
    }
  }

  save(id, messages) {
    fs.mkdirSync(this.directory, { recursive: true });
    // Preserve provider reasoning/tool messages too: they are part of the reusable prefix.
    const file = path.join(this.directory, `${id}.json`);
    fs.writeFileSync(file + '.tmp', JSON.stringify({ version: 1, messages }), { mode: 0o600 });
    fs.renameSync(file + '.tmp', file);
  }

  async complete(choice, body, signal, onText, cacheKey, onSummary, onServerTool, onPromptProgress) {
    const local = await this.providers.local.inspect(choice, signal);
    const llama = local.kind === 'llama.cpp';
    if (llama) {
      // llama.cpp's legacy/none formats can put the private trace in ordinary content.
      body.reasoning_format = 'deepseek';
      body.return_progress = true;
    }
    const response = await this.providers.modelRequest(choice, body, local, signal, 'chat/completions', cacheKey);
    if (!response.ok) throw new Error((await response.json().catch(() => null))?.error?.message || `Provider request failed (HTTP ${response.status}).`);
    const message = { role: 'assistant', content: '' }, calls = [];
    const summaries = [], byId = new Map(), byIndex = new Map(), byPosition = new Map();
    const progress = {};
    let usage = null, reasoning = '', reportedThinking = false;
    // LM Studio can return the leading <think> envelope inside content instead of a separate reasoning field.
    // Retain the exact native message for replay; stream only the answer, even when a delimiter spans chunks.
    let phase = ['lm-studio', 'llama.cpp'].includes(local.kind) ? 'prefix' : 'answer', searchFrom = 0, answerStart = 0;
    const emitContent = text => {
      message.content += text;
      if (phase === 'answer') { onText(text); return; }
      if (phase === 'prefix') {
        const prefix = message.content.trimStart();
        if (!prefix.startsWith('<think>')) {
          if ('<think>'.startsWith(prefix)) return;
          phase = 'answer'; onText(message.content); return;
        }
        phase = 'thinking';
        if (!reportedThinking && !summaries.length) { reportedThinking = true; onSummary?.(0, ''); }
      }
      const end = message.content.indexOf('</think>', searchFrom);
      if (end < 0) { searchFrom = Math.max(0, message.content.length - 7); return; }
      phase = 'answer'; answerStart = end + '</think>'.length;
      if (answerStart < message.content.length) onText(message.content.slice(answerStart));
    };
    for await (const chunk of events(response.body)) {
      if (chunk.usage) usage = chunk.usage;
      if (llama && chunk.prompt_progress) {
        let changed = false;
        for (const [key] of PROMPT_PROGRESS) {
          const value = chunk.prompt_progress[key];
          const valid = key === 'time_ms' ? Number.isFinite(value) : Number.isSafeInteger(value);
          if (valid && value >= 0 && value !== progress[key]) { progress[key] = value; changed = true; }
        }
        if (changed) {
          const text = PROMPT_PROGRESS.filter(([key]) => progress[key] !== undefined)
            .map(([key, label, unit]) => `${label}: ${progress[key]} ${unit}`).join(' · ');
          onPromptProgress?.(text);
        }
      }
      const delta = chunk.choices?.[0]?.delta;
      if (!delta) continue;
      if (delta.content) emitContent(delta.content);
      if (delta.reasoning_content) reasoning += delta.reasoning_content;
      if (delta.reasoning) message.reasoning = (message.reasoning || '') + delta.reasoning;
      if (Array.isArray(delta.reasoning_details)) {
        // Preserve the provider's original details for replay; only public summary deltas feed Info.
        (message.reasoning_details ||= []).push(...delta.reasoning_details);
        for (const [position, part] of delta.reasoning_details.entries()) {
          if (part?.type === 'reasoning.server_tool_call' && typeof part.tool_name === 'string' && part.tool_name) {
            onServerTool?.(part.tool_call_id ?? part.id ?? part.index ?? position, part.tool_name);
          }
          if (part?.type !== 'reasoning.summary' || typeof part.summary !== 'string' || !part.summary) continue;
          const positional = byPosition.get(position);
          let slot = byId.get(part.id) ?? byIndex.get(part.index);
          if (slot === undefined && (part.index == null || summaries[positional]?.index == null)) slot = positional;
          if (slot === undefined || (part.id && summaries[slot].id && summaries[slot].id !== part.id)) {
            slot = summaries.push({ text: '', id: part.id }) - 1;
          }
          byPosition.set(position, slot);
          if (part.index != null) {
            summaries[slot].index = part.index;
            byIndex.set(part.index, slot);
          }
          if (part.id) {
            summaries[slot].id = part.id;
            byId.set(part.id, slot);
          }
          summaries[slot].text += part.summary;
          onSummary?.(slot, summaries[slot].text);
        }
      }
      if (!reportedThinking && !summaries.length && (delta.reasoning_content || delta.reasoning ||
          (Array.isArray(delta.reasoning_details) && delta.reasoning_details.some(part => part?.type === 'reasoning.text' || part?.type === 'reasoning.encrypted')))) {
        reportedThinking = true;
        onSummary?.(0, ''); // The first public summary, if one follows, updates this same row.
      }
      for (const call of delta.tool_calls || []) {
        const slot = calls[call.index ?? calls.length] ||= { id: '', type: 'function', function: { name: '', arguments: '' } };
        if (call.id) slot.id = call.id;
        if (call.function?.name) slot.function.name += call.function.name;
        if (call.function?.arguments) slot.function.arguments += call.function.arguments;
      }
    }
    const reasoningTokens = usage?.completion_tokens_details?.reasoning_tokens;
    if (Number.isSafeInteger(reasoningTokens) && reasoningTokens > 0) {
      const count = reasoningTokens + (reasoningTokens === 1 ? ' reasoning token this step' : ' reasoning tokens this step');
      onSummary?.(0, [summaries[0]?.text, count].filter(Boolean).join('\n\n'));
    }
    const toolCalls = calls.filter(Boolean).map(call => ({ ...call, id: call.id || `call_${randomUUID()}` }));
    if (toolCalls.length) message.tool_calls = toolCalls;
    if (reasoning) message.reasoning_content = reasoning;
    if (message.reasoning_details?.length) delete message.reasoning;
    if (phase === 'prefix' && message.content) onText(message.content);
    return { message, usage, publicText: phase === 'thinking' ? '' : message.content.slice(answerStart) };
  }

  async tool(call, { cwd, access, approve, bridge, signal }) {
    const name = call.function.name;
    let args;
    try { args = JSON.parse(call.function.arguments || '{}'); } catch { return { error: true, text: 'Tool arguments were not valid JSON.' }; }
    if (bridge?.tools.some(tool => tool.name === name)) {
      try {
        const result = await bridge.call(name, args, signal);
        // A tool message carries only text, so a returned image follows as a user message (step).
        const pictures = Array.isArray(result?.content) ? result.content.filter(part => part.type === 'image') : [];
        if (pictures.length) return { error: result.isError === true, text: [...result.content.filter(part => part.type === 'text').map(part => part.text), 'The returned image follows in the next message.'].join('\n'),
          images: pictures.map(part => `data:${part.mimeType};base64,${part.data}`) };
        return { error: result?.isError === true, text: bounded(typeof result === 'string' ? result : JSON.stringify(result)) };
      } catch (error) { return { error: true, text: error.message }; }
    }
    if (!TOOLS.some(tool => tool.name === name)) return { error: true, text: `Unknown tool: ${name}.` };
    const full = name === 'run_command' ? cwd : path.resolve(cwd, String(args.path || '.'));
    if (needsApproval(name, name === 'run_command' || inside(cwd, full), access)) {
      const what = name === 'run_command' ? String(args.command) : full;
      const allowed = await approve({ title: `Allow ${name.replace('_', ' ')}: ${what.slice(0, 200)}?`, toolName: name,
        input: name === 'run_command' ? { command: what } : { path: full }, rawInput: args }, { signal });
      if (!allowed) return { error: true, text: 'The user declined this action under the current access setting.' };
    }
    try { return { error: false, text: await execute(name, args, cwd, full, signal) }; }
    catch (error) { return { error: true, text: error.message }; }
  }

  async run(options) {
    const { provider, model, effort, cwd, images = [], instructions, resume, access, signal, approve, onEvent, bridge, onInput } = options;
    let previous = null, prompt = options.prompt;
    if (resume) {
      try { previous = this.load(resume); }
      catch (error) {
        if (error.code !== 'API_HISTORY_UNAVAILABLE' || typeof options.recoveryPrompt !== 'function') throw error;
        // No request has been sent: recover only from the owning Harness chat, never retry an accepted call.
        signal.throwIfAborted();
        prompt = options.recoveryPrompt();
        if (typeof prompt !== 'string' || !prompt) throw error;
      }
    }
    const id = previous ? resume : randomUUID();
    const messages = previous || [];
    const system = { role: 'system', content: `${instructions || ''}\n\nYou work in ${cwd} on ${process.platform}. ` +
      'Use the tools to inspect and change files and to run commands; relative paths start at the workspace. Report what you changed and verified.' };
    if (messages[0]?.role === 'system') messages[0] = system;
    else messages.unshift(system);
    const userContent = (text, urls) => urls.length ? [{ type: 'text', text }, ...urls.map(url => ({ type: 'image_url', image_url: { url } }))] : text;
    messages.push({ role: 'user', content: userContent(prompt, images) });
    const tools = [...TOOLS, ...(bridge?.tools || []).map(tool => ({ name: tool.name, description: tool.description, parameters: tool.inputSchema }))]
      .map(tool => ({ type: 'function', function: tool }));
    const total = { input_tokens: 0, total_input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    let reported = false, usageIncomplete = false, answer = '';
    // Harness owns this loop, so a follow-up joins the conversation before the next model call. It counts as
    // delivered only once that call succeeds; one still waiting when the turn ends goes back to the Harness queue.
    const pending = [], sent = [];
    let accepting = true;
    onInput?.(message => {
      if (!accepting || signal.aborted)
        return Promise.reject(new Error('This turn is no longer accepting messages.'));
      return new Promise((resolve, reject) => pending.push({ message, resolve, reject }));
    });
    const deliver = () => {
      for (const item of pending.splice(0)) {
        messages.push({ role: 'user', content: userContent(item.message.text, item.message.images || []) });
        sent.push(item);
      }
    };

    try {
      onEvent({ type: 'system', session_id: id });
      for (let step = 0; ; step++) {
        if (step === MAX_STEPS) throw new Error(`The model was still calling tools after ${MAX_STEPS} steps, so the turn was stopped.`);
        signal.throwIfAborted();
        deliver();
        const answered = await this.step({ provider, model, effort, cwd, access, approve, bridge, signal, onEvent, messages, tools, total, cacheKey: id });
        for (const item of sent.splice(0))
          item.resolve();
        if (answered.reported)
          reported = true;
        else usageIncomplete = true;

        if (answered.final && !pending.length) {
          answer = answered.final.content;
          break;
        }
      }
    } finally {
      accepting = false;
      onInput?.(null);
      for (const item of pending.splice(0)) item.reject(new Error('The turn ended before this message reached the model.'));
      // The call carrying these failed: the provider may or may not have read them, so they stay queued as uncertain.
      for (const item of sent.splice(0))
        item.reject(new Error('The model call with this message failed and its connection closed. Check the conversation before resending.'));
    }

    this.save(id, messages);
    return { result: answer, session_id: id, ...(reported ? { usage: total } : {}), ...(usageIncomplete ? { usageIncomplete: true } : {}) };
  }

  // One model call and the tools it asked for. Returns the final message when the model asked for no tools.
  async step({ provider, model, effort, cwd, access, approve, bridge, signal, onEvent, messages, tools, total, cacheKey }) {
    const messageId = randomUUID();
    onEvent({ type: 'stream_event', event: { type: 'message_start', message: { id: messageId } } });
    const body = { model, messages, tools, stream: true, stream_options: { include_usage: true }, ...(effort ? { reasoning_effort: effort } : {}) };
    const startedAt = Date.now(), sent = messages.slice();
    const { message, usage, publicText } = await this.complete({ provider, model }, body, signal,
      text => onEvent({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text } } }), cacheKey,
      (slot, text) => onEvent({ type: 'info', id: `api:reasoning:${messageId}:${slot}`, kind: 'reasoning', title: 'Reasoning', text }),
      (id, name) => onEvent({ type: 'info', id: `api:server-tool:${messageId}:${id}`, kind: 'progress', title: 'Provider tool', text: name }),
      text => onEvent({ type: 'info', id: `api:prompt-progress:${messageId}`, kind: 'progress', title: 'Prompt processing', text }));
    const counts = cacheUsage(usage);
    const stepUsage = usageCounts(counts);
    if (stepUsage) addUsage(total, stepUsage);

    const calls = message.tool_calls || [];
    onEvent({ type: 'assistant', message: { id: messageId, ...(stepUsage ? { usage: stepUsage } : {}), content: [
      ...(publicText ? [{ type: 'text', text: publicText }] : []),
      ...calls.map(call => ({ type: 'tool_use', id: call.id, name: call.function.name, input: (() => { try { return JSON.parse(call.function.arguments || '{}'); } catch { return call.function.arguments; } })() })),
    ] } });
    messages.push(message);
    const pictures = [];
    const stopWarming = calls.length ? this.keepCacheWarm({ provider, model, body: { ...body, messages: sent }, startedAt, counts, signal, onEvent, total, cacheKey }) : () => {};
    try {
      for (const call of calls) {
        const output = await this.tool(call, { cwd, access, approve, bridge, signal });
        onEvent({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: call.id, is_error: output.error, content: output.text }] } });
        messages.push({ role: 'tool', tool_call_id: call.id, content: output.text });
        pictures.push(...(output.images || []));
      }
    } finally { stopWarming(); }
    if (pictures.length) messages.push({ role: 'user', content: [{ type: 'text', text: 'The images your tool calls returned:' }, ...pictures.map(url => ({ type: 'image_url', image_url: { url } }))] });

    return { reported: !!stepUsage, final: calls.length ? null : { content: publicText } };
  }

  // While tools run, refresh an expiring prompt cache (prompt-cache.cjs expiringCache) with zero-output copies of the last
  // request, so a wait longer than its five-minute lifetime does not make the next call write the whole context again
  // (after FreeHand #715, 2026-12-19). A refresh reads the cache at about a tenth of the input price and a new write costs
  // 1.25 times it, so at most 12 run per wait. Each is counted like a model call. A refused refresh (HTTP 400/404/422)
  // turns them off for that model; any other failure only ends this wait's refreshes. Returns the function that stops them.
  keepCacheWarm({ provider, model, body, startedAt, counts, signal, onEvent, total, cacheKey }) {
    const baseUrl = this.providers.provider?.(provider)?.baseUrl, key = `${provider}\0${model}`;
    if (!baseUrl || !expiringCache(baseUrl, model) || this.keepaliveOff?.has(key) || !((counts?.cachedInputTokens || 0) + (counts?.cacheWriteInputTokens || 0)))
      return () => {};

    // Zero output is non-streaming. modelRequest adds OpenRouter's reasoning summary only to streamed calls, so it is kept
    // here: the refreshed prefix must match the request that wrote the cache.
    const { stream_options: _, ...rest } = body;
    const refreshBody = { ...rest, stream: false, max_tokens: 0, ...(body.reasoning_effort !== 'none' ? { reasoning: { summary: 'auto', ...body.reasoning } } : {}) };
    const stop = new AbortController(), linked = AbortSignal.any([signal, stop.signal]);
    let timer = null, last = startedAt, refreshes = 0;
    const refresh = async () => {
      if (linked.aborted || refreshes >= KEEPALIVES) return;
      refreshes++; last = Date.now();
      try {
        const local = await this.providers.local.inspect({ provider, model }, linked);
        const response = await this.providers.modelRequest({ provider, model }, structuredClone(refreshBody), local, linked, 'chat/completions', cacheKey);
        if (!response.ok) {
          if ([400, 404, 422].includes(response.status)) (this.keepaliveOff ||= new Set()).add(key);
          return;
        }
        const usage = usageCounts(cacheUsage((await response.json()).usage));
        if (linked.aborted) return;
        if (usage) {
          addUsage(total, usage);
          onEvent({ type: 'stream_event', event: { type: 'message_start', message: { id: randomUUID(), usage } } });
        }
        schedule();
      } catch { /* Stopped or failed: if the cache lapses, the next call writes it again. */ }
    };
    const schedule = () => { timer = setTimeout(refresh, Math.max(0, last + (this.keepaliveMs ?? KEEPALIVE_MS) - Date.now())); };
    schedule();
    return () => { clearTimeout(timer); stop.abort(); };
  }
}

// A provider's usage (prompt-cache.cjs cacheUsage) in the Anthropic-style fields the turn's total and events carry.
function usageCounts(counts) {
  return counts ? { total_input_tokens: counts.inputTokens, input_tokens: counts.inputTokens - (counts.cachedInputTokens || 0) - (counts.cacheWriteInputTokens || 0),
    output_tokens: counts.outputTokens, cache_read_input_tokens: counts.cachedInputTokens, cache_creation_input_tokens: counts.cacheWriteInputTokens } : null;
}

function addUsage(total, usage) {
  for (const key of Object.keys(total)) total[key] = total[key] === null || usage[key] === null ? null : total[key] + usage[key];
}

module.exports = { ApiAgent, TOOLS, needsApproval };
