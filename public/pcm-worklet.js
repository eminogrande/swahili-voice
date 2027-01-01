// AudioWorklet (issue #5): mic float32 at the context rate -> mono s16le 16 kHz,
// frames of exactly 3200 bytes (1600 samples = 100 ms).
//
// Resampling: continuous-phase linear interpolation. The read position carries across
// render quanta, and the last sample of the previous quantum is kept as look-behind so
// interpolation never breaks at a block boundary (a held sample there would buzz at
// ~344 Hz). Every emitted frame is full: a partial frame is kept for the next quantum
// and discarded on Stop, so the consumer only ever sees 3200 bytes.
const TARGET_RATE = 16000;
const FRAME_SAMPLES = 1600;

class Pcm16k extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / TARGET_RATE; // 48000 -> 3, 44100 -> 2.75625, 16000 -> 1
    this.pos = 0; // fractional read position inside the current scratch block
    this.buf = new Int16Array(FRAME_SAMPLES);
    this.n = 0;
    this.scratch = []; // per channel: [last sample of previous quantum, ...this quantum]
    this.primed = false;
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || input.length === 0) return true; // disconnected: stay alive, emit nothing
    const frames = input[0].length;
    if (!frames) return true;
    const channels = input.length;

    if (this.scratch.length !== channels || this.scratch[0].length !== frames + 1) {
      this.scratch = Array.from({ length: channels }, () => new Float32Array(frames + 1));
      this.primed = false;
    }
    for (let c = 0; c < channels; c++) {
      const s = this.scratch[c];
      s[0] = s[frames]; // last sample of the previous quantum becomes the look-behind
      s.set(input[c], 1);
    }
    if (!this.primed) {
      // No history yet: start at index 1 (= first real sample of this quantum).
      for (let c = 0; c < channels; c++) this.scratch[c][0] = input[c][0];
      this.pos = 1;
      this.primed = true;
    }

    let p = this.pos;
    while (p < frames) {
      const i = Math.floor(p);
      const frac = p - i;
      let acc = 0;
      for (let c = 0; c < channels; c++) {
        const s = this.scratch[c];
        acc += s[i] + (s[i + 1] - s[i]) * frac; // linear interpolation, look-ahead always valid
      }
      let v = acc / channels; // mono downmix
      v = v < -1 ? -1 : v > 1 ? 1 : v;
      this.buf[this.n++] = Math.round(v < 0 ? v * 0x8000 : v * 0x7fff);
      if (this.n === FRAME_SAMPLES) {
        const out = this.buf.buffer.slice(0); // copy, then transfer: buf stays usable
        this.port.postMessage(out, [out]);
        this.n = 0;
      }
      p += this.ratio;
    }
    // The scratch window slides by exactly `frames` samples on the next quantum.
    this.pos = p - frames;
    return true;
  }
}

registerProcessor('pcm16k', Pcm16k);