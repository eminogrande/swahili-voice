// AudioWorklet: mic float32 @ context rate -> mono s16le 16 kHz, 3200-byte frames.
class Pcm16k extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.pos = 0;
    this.buf = new Int16Array(1600);
    this.n = 0;
  }

  process(inputs) {
    const ch = inputs[0]?.[0];
    if (!ch) return true;
    let p = this.pos;
    while (p < ch.length) {
      const i = Math.floor(p);
      const frac = p - i;
      const a = ch[i];
      const b = ch[i + 1] ?? a;
      let s = a + (b - a) * frac;
      s = Math.max(-1, Math.min(1, s));
      this.buf[this.n++] = s < 0 ? s * 0x8000 : s * 0x7fff;
      if (this.n === 1600) {
        const out = this.buf.buffer.slice(0);
        this.port.postMessage(out, [out]);
        this.n = 0;
      }
      p += this.ratio;
    }
    this.pos = p - ch.length;
    return true;
  }
}

registerProcessor('pcm16k', Pcm16k);