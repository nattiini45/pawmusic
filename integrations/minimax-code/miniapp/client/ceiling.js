// The song's own true-peak ceiling in Live where the mix does not run in the sound core: the core's
// limiter, which ends the export there too, at the end of the output stage's effects.
import { Core, BLOCK } from './core-host.js';

// The ceiling in dB, or null for a song without a true-peak ceiling of its own.
export function ownCeiling(song) {
  const master = song?.master;
  return master?.limiter === 'true_peak' && typeof master.ceiling_db === 'number' ? master.ceiling_db : null;
}

// The song the core plays for the ceiling alone, with the master fader ahead of it, or null where Live
// plays none: a song of an earlier sound that says nothing about low notes (project.ceiling_in_core).
// The export's older limiter for `earlier` runs only there; Live plays the core's earlier one.
export function ceilingOnly(song) {
  const at = ownCeiling(song);
  if (at === null || !(song.master.low_end || (song.sound ?? 1) >= 3)) return null;
  const { gain_db: gain, low_end: way } = song.master;
  return { sound: song.sound ?? 1, tracks: { mix: {} },
    master: { mix: 'core', limiter: 'true_peak', ceiling_db: at, gain_db: Number(gain) || 0, ...(way ? { low_end: way } : {}) } };
}

// The limiter counts what lasts in milliseconds from where it starts, and the core takes whole blocks. So
// that Live counts as the export does, the input waits this many samples, and the core starts again in the
// block that holds song sample `offset`, which arrives at context frame `at`, on a millisecond of the song.
const MILLISECOND = 48;
export const ceilingPad = (at, offset) => ((((offset % MILLISECOND) - at) % BLOCK) + BLOCK) % BLOCK;

export class Ceiling {
  constructor(bytes) {
    this.core = new Core(bytes);
    this.buffer = null;
    this.latency = 0;
    // The last two blocks of input, and how far behind the core reads them.
    this.past = [new Float32Array(2 * BLOCK), new Float32Array(2 * BLOCK)];
    this.written = 0;
    this.pad = 0;
    // The context frame and song sample of a start still to come.
    this.from = null;
    this.offset = 0;
    this.next = 0;
  }

  // Song sample `offset` arrives at context frame `at`.
  start(at, offset) {
    this.next = ceilingPad(at, offset);
    this.from = at + this.next - (offset % MILLISECOND);
    this.offset = offset;
  }

  // A changed song loads over the one playing, and the sound carries on.
  load(song) {
    const { latency, outputs } = this.core.load(song);
    this.latency = latency;
    this.at = outputs.findIndex((output) => output.kind === 'master');
    this.buffer = null;
  }

  // Once nothing sounds, so that the next load has no sound to keep.
  rest() {
    this.core.w.paw_rest();
  }

  // The block at context frame `frame`; no input is silence. A number that is none is silence too, so the tool
  // is never bypassed for it.
  run(left, right, toLeft, toRight, frame = 0) {
    const { w } = this.core;
    if (this.from !== null && frame >= this.from) {
      this.from = null;
      this.pad = this.next;
      w.paw_seek(this.offset);
    }
    if (w.memory.buffer !== this.buffer) this.bind();
    const [pastLeft, pastRight] = this.past;
    for (let i = 0; i < BLOCK; i += 1) {
      const l = left ? left[i] : 0;
      const r = right ? right[i] : 0;
      const at = (this.written + i) % (2 * BLOCK);
      pastLeft[at] = l - l === 0 ? l : 0;
      pastRight[at] = r - r === 0 ? r : 0;
      const read = (at + 2 * BLOCK - this.pad) % (2 * BLOCK);
      this.input[0][i] = pastLeft[read];
      this.input[1][i] = pastRight[read];
    }
    this.written = (this.written + BLOCK) % (2 * BLOCK);
    w.paw_run();
    if (w.memory.buffer !== this.buffer) this.bind();
    toLeft.set(this.output[0]);
    toRight.set(this.output[1]);
  }

  bind() {
    const { w } = this.core;
    this.buffer = w.memory.buffer;
    this.input = this.core.view(w.paw_input(0));
    this.output = this.core.view(w.paw_output(this.at));
  }
}
