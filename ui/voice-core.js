'use strict';
// The rules of voice mode (ui/voice.js), apart from the page so tests can run them: when the user starts and stops
// talking, what of a reply is worth saying aloud, and which words to expect.
const HarnessVoiceCore = (() => {
  const FRAME = 320; // 20 ms at 16 kHz
  const frames = ms => Math.round(ms / 20);

  // Cuts the microphone's 16 kHz blocks into utterances. A frame counts as talking when it is well above the room's own
  // noise; `careful` (a reply is playing) asks for louder and longer talking, so what is left of the reply in the
  // microphone does not interrupt it.
  // ponytail: loudness only, so a cough or a door can start an utterance (it then has no words and is dropped). A neural
  // detector (Silero) is the next step if that happens often.
  class Detector {
    constructor({ onStart, onEnd, endMs = 700, maxMs = 60000 }) {
      Object.assign(this, { onStart, onEnd, endMs, maxMs });
      this.rest = new Int16Array(0);
      this.floor = 100;
      this.before = [];
      this.recent = [];
      this.talking = null;
    }

    push(block, careful = false) {
      const samples = new Int16Array(this.rest.length + block.length);
      samples.set(this.rest);
      samples.set(block, this.rest.length);
      let at = 0;
      for (; at + FRAME <= samples.length; at += FRAME)
        this.frame(samples.slice(at, at + FRAME), careful);
      this.rest = samples.slice(at);
    }

    frame(samples, careful) {
      let sum = 0;
      for (const sample of samples)
        sum += sample * sample;
      const level = Math.sqrt(sum / FRAME);
      // The room's noise: follows quiet moments down at once and rises slowly, so steady noise ends up ignored.
      this.floor = level < this.floor ? this.floor * 0.9 + level * 0.1 : Math.min(level, this.floor * 1.002 + 0.05);
      // 500 is also where Dictation (src/dictation.cjs) tells speech from silence.
      const threshold = Math.max(500, this.floor * 3) * (careful ? 1.6 : 1);

      if (this.talking) {
        this.talking.push(samples);
        this.quiet = level > threshold * 0.6 ? 0 : this.quiet + 1;
        if (this.quiet >= frames(this.endMs) || this.talking.length >= frames(this.maxMs))
          this.end();
        return;
      }

      // Half a second from before the start is kept, so the first sound is not cut off.
      this.before.push(samples);
      if (this.before.length > frames(500))
        this.before.shift();
      this.recent.push(level > threshold);
      while (this.recent.length > (careful ? 18 : 12))
        this.recent.shift();
      if (this.recent.filter(Boolean).length < (careful ? 14 : 8))
        return;

      this.talking = this.before;
      this.before = [];
      this.recent = [];
      this.quiet = 0;
      this.onStart();
    }

    end() {
      // A little of the silence stays; Whisper needs none of the rest.
      const kept = this.talking.slice(0, this.talking.length - Math.max(0, this.quiet - frames(300)));
      const pcm = new Int16Array(kept.length * FRAME);
      kept.forEach((samples, index) => pcm.set(samples, index * FRAME));
      this.talking = null;
      this.onEnd(pcm);
    }
  }

  // One line of a reply as it would be said: no Markdown marks, links by their text, files by their name.
  function spoken(line) {
    if (/^\s*\|/.test(line) || /^\s*([-*_])(\s*\1){2,}\s*$/.test(line))
      return '';

    return line
      .replace(/^\s*(?:>\s?)*/, '')
      .replace(/^(?:#{1,6}|[-*+])\s+(?:\[[ xX]\]\s+)?/, '')
      .replace(/^(\d+)[.)]\s+/, '$1, ')
      .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
      .replace(/\[([^\]]+)\]\((?:<[^>]*>|[^)]*)\)/g, '$1')
      .replace(/https?:\/\/[^\s)]*[^\s).,;:!?]/g, 'a link')
      .replace(/(?:[\w.:-]*[\\/])+([\w.-]+\.[a-z]\w{0,5})\b/gi, '$1')
      .replace(/(\.[a-z]\w{0,5}):(\d+)(?:[-–](\d+))?/gi, (_all, type, from, to) => `${type}, line${to ? `s ${from} to ${to}` : ` ${from}`}`)
      .replace(/\(\)/g, '')
      .replace(/::|->|→|=>/g, ' ')
      .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
      .replace(/_/g, ' ')
      .replace(/[*`~]/g, '')
      .replace(/\p{Extended_Pictographic}\uFE0F?/gu, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  const SENTENCE_END = /[.!?…]+["')\]]*\s+/g;
  const ABBREV = /(?:^|[\s(])(?:e\.g|i\.e|etc|vs|approx|fig|mr|mrs|ms|dr|[a-z])\.\s+$/i;

  // A line's sentences. `open`: more of the line may follow, so only sentences that surely ended count.
  // `earlyClause`: for the very first spoken chunk, split once at the first natural clause break (>= 35 chars)
  // if no sentence ender comes earlier, deterministically whether `open` is true or false.
  function split(line, open, result, earlyClause = false) {
    let from = 0;
    if (earlyClause && result.length === 0) {
      let firstSentence = Infinity;
      for (const match of line.matchAll(SENTENCE_END)) {
        if (!ABBREV.test(line.slice(0, match.index + match[0].length))) {
          firstSentence = match.index;
          break;
        }
      }
      for (const match of line.matchAll(/[,;:—–]\s+/g)) {
        if (match.index >= firstSentence)
          break;
        if (match.index >= 35) {
          const end = match.index + match[0].length;
          add(line.slice(0, end), result);
          if (result.length > 0) {
            from = end;
            break;
          }
        }
      }
    }
    for (const match of line.matchAll(SENTENCE_END)) {
      if (match.index < from)
        continue;
      const end = match.index + match[0].length;
      const sentence = line.slice(from, end);
      if (ABBREV.test(sentence))
        continue;

      add(sentence, result);
      from = end;
    }
    if (!open)
      add(line.slice(from), result);
  }

  // Pieces of at most 300 characters, cut at a comma or a space: a long sentence is slow to turn into sound.
  function add(sentence, result) {
    let rest = sentence.trim();
    while (rest.length > 300) {
      const comma = rest.lastIndexOf(', ', 299);
      const cut = comma > 100 ? comma + 1 : rest.lastIndexOf(' ', 300) > 0 ? rest.lastIndexOf(' ', 300) : 300;
      result.push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (/[\p{L}\p{N}]/u.test(rest))
      result.push(rest);
  }

  // The sentences of a reply to say aloud; code blocks and tables are only for the screen. While the reply is still being
  // written (done: false), the sentences already returned stay the same and new ones follow them.
  function sentences(text, done, options = {}) {
    const earlyClause = Boolean(options && options.earlyClause);
    const lines = String(text).split('\n');
    const result = [];
    let fence = null;
    lines.forEach((line, index) => {
      const open = !done && index === lines.length - 1;
      const mark = /^\s*(```|~~~)/.exec(line)?.[1];
      if (fence) {
        if (mark === fence)
          fence = null;
      } else if (mark) {
        fence = mark;
      } else {
        split(spoken(line) + (open && /\s$/.test(line) ? ' ' : ''), open, result, earlyClause);
      }
    });
    return result;
  }

  // The names used in the chat (GTAO, CullingCS, draw_count), most used first, so Whisper spells them instead of guessing
  // everyday words.
  function vocabulary(texts) {
    const counts = new Map();
    for (const text of texts)
      for (const [word] of String(text).matchAll(/\b[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)*\b/g))
        if (word.length <= 30 && /[a-z0-9][A-Z]|[A-Z]{2}|_/.test(word))
          counts.set(word, (counts.get(word) || 0) + 1);

    let list = '';
    for (const [word] of [...counts].sort((a, b) => b[1] - a[1])) {
      if (list.length + word.length > 300)
        break;
      list += (list ? ', ' : '') + word;
    }
    return list;
  }

  // The user stopped in the middle of a sentence, so there is probably more to come.
  function unfinished(text) {
    const end = text.trim();
    return /(?:\.\.\.|[…,:\-–])$/.test(end) ||
      /(?:^|\s)(?:and|or|but|because|if|when|the|a|an|of|with|um|uh|hmm|και|κι|ή|αλλά|γιατί|επειδή|αν|όταν|ότι|που|να|με|σε|από|το|τη|την|τον|του|των|στο|στη|στην|στον)\.?$/iu.test(end);
  }

  // Whether what was heard is only the reply coming back through the microphone: nearly every pair of words in it was
  // just said. Two words or fewer are the user's ("stop", "go on").
  function echo(heard, said) {
    const pairs = text => {
      const words = text.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
      return words.slice(1).map((word, index) => `${words[index]} ${word}`);
    };
    const heardPairs = pairs(heard), saidPairs = new Set(pairs(said));
    return heardPairs.length >= 2 && heardPairs.filter(pair => saidPairs.has(pair)).length >= heardPairs.length * 0.75;
  }

  // Linearly resamples signed 16-bit PCM between sample rates.
  function resamplePcm16(pcm, fromRate, toRate) {
    if (!pcm || !pcm.length || !(fromRate > 0 && Number.isFinite(fromRate) && toRate > 0 && Number.isFinite(toRate)))
      return new Int16Array(0);
    if (fromRate === toRate)
      return Int16Array.from(pcm);
    const outLen = Math.max(1, Math.round(pcm.length * toRate / fromRate));
    const out = new Int16Array(outLen);
    const ratio = fromRate / toRate;
    const last = pcm.length - 1;
    for (let i = 0; i < outLen; i++) {
      const pos = i * ratio;
      const idx = Math.min(last, Math.floor(pos));
      const next = Math.min(last, idx + 1);
      const value = Math.round(pcm[idx] + (pcm[next] - pcm[idx]) * (pos - idx));
      out[i] = value < -32768 ? -32768 : value > 32767 ? 32767 : value;
    }
    return out;
  }

  // 2:1 anti-aliased average (e.g. halving 44.1 kHz speech for remote phone playback).
  function downsampleHalf(pcm) {
    const len = pcm ? Math.floor(pcm.length / 2) : 0;
    const out = new Int16Array(len);
    for (let i = 0; i < len; i++) {
      const value = Math.round((pcm[i * 2] + pcm[i * 2 + 1]) / 2);
      out[i] = value < -32768 ? -32768 : value > 32767 ? 32767 : value;
    }
    return out;
  }

  // Strict standalone voice-off command detector shared by local Voice Mode and live speech-to-speech.
  // Matches only short, direct requests to end the call / turn off voice mode (never coding prompts or compound tasks).
  const VOICE_OFF_LEAD = /^(?:(?:ok|okay|alright|all right|hey|well|so|now|thanks|thank you|please|εντάξει|ενταξει|οκ|παρακαλώ|παρακαλω|ευχαριστώ|ευχαριστω)\s+)*(?:(?:can you|could you|would you|will you|please|just|go ahead and|let's|lets|μπορείς να|μπορεις να)\s+)*/iu;
  const VOICE_OFF_TAIL = /(?:\s+(?:now|please|for me|right now|thanks|thank you|goodbye|bye|τώρα|τωρα|παρακαλώ|παρακαλω|ευχαριστώ|ευχαριστω))*$/iu;
  const VOICE_OFF_CORE = /^(?:(?:turn|switch|shut)\s+off\s+(?:the\s+|this\s+|my\s+)?(?:voice\s+mode|live\s+voice|voice\s+chat|voice\s+call|voice|call|mic|microphone)|(?:turn|switch|shut)\s+(?:the\s+|this\s+|my\s+)?(?:voice\s+mode|live\s+voice|voice\s+chat|voice\s+call|voice|mic|microphone)\s+off|(?:stop|end|exit|close|leave|quit|disable|cancel)\s+(?:the\s+|this\s+|my\s+)?(?:voice\s+mode|live\s+voice|voice\s+chat|voice\s+call|voice|call)|stop\s+listening|hang\s+up(?:\s+(?:the\s+|this\s+)?(?:call|phone))?|(?:κλείσε|κλεισε|σταμάτα|σταματα|απενεργοποίησε|απενεργοποιησε|σβήσε|σβησε)\s+(?:τη|την|το)\s+(?:φωνή|φωνη|κλήση|κληση|μικρόφωνο|μικροφωνο|voice\s+mode|voice))$/iu;

  function wantsVoiceOff(text) {
    if (typeof text !== 'string') return false;
    const raw = text.trim();
    if (!raw || raw.length > 90 || /[()[\]{}/\\`=#*<>0-9]/.test(raw)) return false;
    let cleaned = raw
      .toLowerCase()
      .replace(/[.,!?;:…'"“”‘’—–-]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleaned) return false;
    // Collapse immediate 1- or 2-word stutters like "can you can you stop the call".
    cleaned = cleaned.replace(/\b(\p{L}+(?: \p{L}+)?)\s+\1\b/gu, '$1');
    const core = cleaned.replace(VOICE_OFF_LEAD, '').replace(VOICE_OFF_TAIL, '').trim();
    return Boolean(core) && VOICE_OFF_CORE.test(core);
  }

  return { Detector, sentences, vocabulary, unfinished, echo, resamplePcm16, downsampleHalf, wantsVoiceOff };
})();

if (typeof module !== 'undefined') module.exports = HarnessVoiceCore;
