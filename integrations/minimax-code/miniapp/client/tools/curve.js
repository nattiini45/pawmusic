// The EQ curve is drawn from the sound core itself (paw_eq_curve), so the picture is what plays.
import { Core } from '/core-host.js';
import { coreBytes } from '/core-live.js';

let core = null;
let loading = null;

export function curveReady() {
  if (core) return Promise.resolve(true);
  if (!loading) {
    loading = coreBytes()
      .then((bytes) => { core = new Core(bytes); return true; })
      .catch((error) => { loading = null; console.debug('EQ curve unavailable', error.message); return false; });
  }
  return loading;
}

/** Four dB values per frequency (left, right, mid, side), or null while the core is not at hand. */
export function eqCurve(stage, freqs) {
  if (!core || !stage) return null;
  const w = core.w;
  const text = new TextEncoder().encode(JSON.stringify(stage));
  const count = freqs.length;
  const sizes = [text.length, 4 * count, 16 * count];
  const at = sizes.map((size) => w.paw_alloc(size));
  try {
    new Uint8Array(w.memory.buffer, at[0], sizes[0]).set(text);
    new Uint8Array(w.memory.buffer, at[1], sizes[1]).set(new Uint8Array(Float32Array.from(freqs).buffer));
    if (w.paw_eq_curve(at[0], sizes[0], at[1], count, at[2])) return null;
    return new Float32Array(new Uint8Array(w.memory.buffer, at[2], sizes[2]).slice().buffer);
  } finally {
    at.forEach((pointer, i) => w.paw_free(pointer, sizes[i]));
  }
}
