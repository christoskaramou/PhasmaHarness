// Audio worklet for live speech-to-speech playback (ui/voice.js): plays streaming 16-bit mono PCM chunks
// through a single continuous ring buffer on the real-time audio thread with linear resampling, an initial
// jitter buffer, and short fades on start, underrun, and interrupt so chunks never click or buzz.
class PcmPlayer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.capacity = 24000 * 20; // 20 seconds at 24 kHz
    this.buf = new Float32Array(this.capacity);
    this.read = 0;
    this.write = 0;
    this.available = 0;
    this.inRate = 24000;
    this.step = this.inRate / sampleRate;
    this.frac = 0;
    this.prevSample = 0;
    this.primed = false;
    this.draining = false;
    this.waitFrames = 0;
    this.playing = false;
    this.lastOut = 0;
    this.fadeInTotal = 0;
    this.fadeInLeft = 0;
    this.fadeOutTotal = 0;
    this.fadeOutLeft = 0;

    this.port.onmessage = event => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'flush') {
        this.read = 0;
        this.write = 0;
        this.available = 0;
        this.primed = false;
        this.draining = false;
        this.waitFrames = 0;
        this.frac = 0;
        this.prevSample = 0;
        this.fadeInLeft = 0;
        if (Math.abs(this.lastOut) > 1e-5) {
          this.fadeOutTotal = Math.max(1, Math.round(sampleRate * 0.002));
          this.fadeOutLeft = this.fadeOutTotal;
        } else {
          this.lastOut = 0;
          this.fadeOutLeft = 0;
        }
        if (this.playing) {
          this.playing = false;
          this.port.postMessage({ type: 'state', playing: false });
        }
        return;
      }
      if (msg.type === 'drain') {
        this.draining = true;
        if (this.available === 0 && this.fadeOutLeft === 0 && this.playing) {
          this.playing = false;
          this.draining = false;
          this.port.postMessage({ type: 'state', playing: false });
        }
        return;
      }
      if (msg.type === 'push') {
        const rate = Number.isFinite(msg.sampleRate) && msg.sampleRate > 0 ? msg.sampleRate : 24000;
        if (rate !== this.inRate) {
          this.inRate = rate;
          this.step = rate / sampleRate;
        }
        const pcm = msg.pcm instanceof Int16Array
          ? msg.pcm
          : msg.pcm instanceof Float32Array
            ? msg.pcm
            : msg.pcm ? new Int16Array(msg.pcm) : null;
        if (!pcm || !pcm.length) return;
        const isFloat = pcm instanceof Float32Array;
        const cap = this.capacity;
        for (let i = 0; i < pcm.length; i++) {
          this.buf[this.write] = isFloat ? pcm[i] : pcm[i] / 0x8000;
          this.write = (this.write + 1) % cap;
          if (this.available < cap) {
            this.available++;
          } else {
            this.read = (this.read + 1) % cap;
          }
        }
        this.draining = false;
        if (!this.playing && this.available > 0) {
          this.playing = true;
          this.port.postMessage({ type: 'state', playing: true });
        }
      }
    };
  }

  process(_inputs, outputs) {
    const out = outputs[0]?.[0];
    if (!out) return true;

    const cap = this.capacity;
    const prebufferSamples = Math.max(1, Math.round(this.inRate * 0.08));
    const maxWaitFrames = Math.max(1, Math.round(sampleRate * 0.08));

    for (let i = 0; i < out.length; i++) {
      if (!this.primed) {
        if (this.available > 0) {
          this.waitFrames++;
          if (this.available >= prebufferSamples || this.waitFrames >= maxWaitFrames || this.draining) {
            this.primed = true;
            this.waitFrames = 0;
            this.prevSample = this.buf[this.read];
            this.read = (this.read + 1) % cap;
            this.available--;
            this.frac = 0;
            this.fadeOutLeft = 0;
            this.fadeInTotal = Math.max(1, Math.round(sampleRate * 0.002));
            this.fadeInLeft = this.fadeInTotal;
          }
        }
      }

      if (this.primed && this.available > 0) {
        const nextSample = this.buf[this.read];
        let val = this.prevSample + (nextSample - this.prevSample) * this.frac;
        this.frac += this.step;
        while (this.frac >= 1 && this.available > 0) {
          this.prevSample = this.buf[this.read];
          this.read = (this.read + 1) % cap;
          this.available--;
          this.frac -= 1;
        }
        if (this.available === 0) this.frac = 0;
        if (this.fadeInLeft > 0) {
          val *= (this.fadeInTotal - this.fadeInLeft) / this.fadeInTotal;
          this.fadeInLeft--;
        }
        out[i] = val;
        this.lastOut = val;
      } else {
        if (this.primed) {
          this.primed = false;
          this.waitFrames = 0;
          this.frac = 0;
          this.draining = false;
          if (Math.abs(this.lastOut) > 1e-5) {
            this.fadeOutTotal = Math.max(1, Math.round(sampleRate * 0.002));
            this.fadeOutLeft = this.fadeOutTotal;
          } else {
            this.lastOut = 0;
          }
        }
        if (this.fadeOutLeft > 0) {
          out[i] = this.lastOut * (this.fadeOutLeft / this.fadeOutTotal);
          this.fadeOutLeft--;
          if (this.fadeOutLeft === 0) this.lastOut = 0;
        } else {
          out[i] = 0;
          if (this.playing && this.available === 0) {
            this.playing = false;
            this.draining = false;
            this.port.postMessage({ type: 'state', playing: false });
          }
        }
      }
    }
    return true;
  }
}

registerProcessor('pcm-player', PcmPlayer);
