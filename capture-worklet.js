// Hands the captured sound over in 100 ms blocks (16 kHz mono).
class Capture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.block = new Float32Array(1600);
    this.n = 0;
  }
  process([input]) {
    if (!input.length) return true;
    for (let i = 0; i < input[0].length; i++) {
      let s = 0;
      for (const ch of input) s += ch[i];
      this.block[this.n++] = s / input.length;
      if (this.n === 1600) {
        this.port.postMessage(this.block);
        this.block = new Float32Array(1600);
        this.n = 0;
      }
    }
    return true;
  }
}
registerProcessor('capture', Capture);
