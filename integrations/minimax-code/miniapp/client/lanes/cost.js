// What a block of the whole song costs this computer's core, as a share of the time the block lasts:
// the room the audio thread has left is what decides whether workers are needed.
import { Core, BLOCK } from '../core-host.js';

const RATE = 48000;
// Blocks timed together, so that one interruption spoils one reading only.
const SLICE = 8;
// Code runs slowly until the engine has compiled it for speed.
const WARM_MS = 120;
const READ_MS = 80;

// Noise that swells and falls, so that dynamics work as they do on music.
const NOISE = (() => {
  let seed = 1;
  return Array.from({ length: 64 }, (_, k) => Float32Array.from({ length: BLOCK }, () => {
    seed = (seed * 16807) % 2147483647;
    return ((seed / 2147483647) * 2 - 1) * (k < 24 ? 0.25 : 0.03);
  }));
})();

export function costOf(module, song, sounds = [], now = () => performance.now()) {
  const core = new Core(module);
  const count = core.load(song, sounds).inputs.length;
  const w = core.w;
  let views = null;
  let buffer = null;
  let block = 0;
  const run = () => {
    for (let n = 0; n < SLICE; n += 1) {
      if (buffer !== w.memory.buffer) {
        buffer = w.memory.buffer;
        views = Array.from({ length: count }, (_, i) => core.view(w.paw_input(i)));
      }
      for (let i = 0; i < count; i += 1) {
        const noise = NOISE[(block + 7 * i) % NOISE.length];
        views[i][0].set(noise);
        views[i][1].set(noise);
      }
      w.paw_run();
      block += 1;
    }
  };
  for (const until = now() + WARM_MS; now() < until;) run();
  const readings = [];
  for (const until = now() + READ_MS; now() < until || readings.length < 3;) {
    const from = now();
    run();
    readings.push(now() - from);
  }
  readings.sort((a, b) => a - b);
  return readings[Math.floor(readings.length / 2)] / ((SLICE * BLOCK * 1000) / RATE);
}
