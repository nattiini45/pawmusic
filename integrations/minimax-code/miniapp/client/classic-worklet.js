// The older effects on the audio thread: engine/classic-fx.wasm, the same source the export compiles.
export const CLASSIC = 'pawmusic-classic';
export const CLASSIC_WASM = '/engine/classic-fx.wasm';
const BLOCK = 128;

const Base = globalThis.AudioWorkletProcessor || class {};

// A chain of older effects, one block of BLOCK frames at a time.
export class Chain {
  constructor(bytes, chain, rate) {
    const none = () => 0;
    const wasm = new WebAssembly.Instance(new WebAssembly.Module(bytes), { wasi_snapshot_preview1: { fd_close: none, fd_seek: none, fd_write: none } }).exports;
    wasm._initialize();
    this.wasm = wasm;
    this.input = wasm.malloc(BLOCK * 8);
    this.output = wasm.malloc(BLOCK * 8);
    this.params = wasm.malloc(64);
    this.stages = chain.map(({ kind, values }) => ({ kind, values: [...values], handle: wasm.pawfx_new(kind, rate), fresh: 1 }));
  }

  values(stage, values) {
    if (this.stages[stage]) this.stages[stage].values = values;
  }

  reset() {
    for (const stage of this.stages) stage.fresh = 1;
  }

  // The memory can have grown since the last block, which leaves older views empty.
  views() {
    const { buffer } = this.wasm.memory;
    if (this.buffer !== buffer) {
      this.buffer = buffer;
      this.in = new Float32Array(buffer, this.input, BLOCK * 2);
      this.out = new Float32Array(buffer, this.output, BLOCK * 2);
      this.p = new Float64Array(buffer, this.params, 8);
    }
  }

  // Silence where there is no input, so that tails ring on. A mono output takes the left channel.
  run(left, right, toLeft, toRight) {
    this.views();
    if (left) {
      this.in.set(left, 0);
      this.in.set(right || left, BLOCK);
    } else this.in.fill(0);
    for (const stage of this.stages) {
      for (let i = 0; i < 8; i += 1) this.p[i] = stage.values[i] || 0;
      this.wasm.pawfx_process(stage.handle, this.params, this.input, this.output, 2, BLOCK, stage.fresh);
      stage.fresh = 0;
      this.views();
      this.in.set(this.out);
    }
    for (let i = 0; i < BLOCK; i += 1) toLeft[i] = this.in[i];
    if (toRight) for (let i = 0; i < BLOCK; i += 1) toRight[i] = this.in[BLOCK + i];
  }
}

export class ClassicChain extends Base {
  constructor(options) {
    super();
    const { bytes, chain } = options.processorOptions;
    this.chain = new Chain(bytes, chain, sampleRate);
    this.over = false;
    this.port.onmessage = ({ data }) => {
      if (data.type === 'values') this.chain.values(data.stage, data.values);
      else if (data.type === 'reset') this.chain.reset();
      else if (data.type === 'end') this.over = true;
    };
  }

  process(inputs, outputs) {
    if (this.over) return false;
    const [left, right] = inputs[0];
    this.chain.run(left, right, outputs[0][0], outputs[0][1]);
    return true;
  }
}

if (typeof globalThis.registerProcessor === 'function') globalThis.registerProcessor(CLASSIC, ClassicChain);
