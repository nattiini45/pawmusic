// Sound run through the core in the page, so a picture shows what plays. No picture has its own copy
// of an effect's arithmetic.
import { Core, BLOCK } from '/core-host.js';
import { coreBytes } from '/core-live.js';
import { RATE } from './fx-math.js';

let core = null;
let loading = null;
let serial = 0;

export function renderReady() {
  if (core) return Promise.resolve(true);
  if (!loading) {
    loading = coreBytes()
      .then((bytes) => { core = new Core(bytes); return true; })
      .catch((error) => { loading = null; console.debug('pictures unavailable', error.message); return false; });
  }
  return loading;
}

// A new id each time, so nothing rings on from the picture before.
const fresh = (stage, params) => {
  const { fx, ranges, mix, scope, file, notes } = stage;
  serial += 1;
  return { fx, id: 'p' + serial, params: { ...stage.params, ...params }, auto_level: false, ...(ranges ? { ranges } : {}), ...(mix === undefined ? {} : { mix }), ...(scope ? { scope } : {}), ...(file ? { file } : {}), ...(notes ? { notes } : {}) };
};

/**
 * What the stage makes of `input` (one array for both sides) as [left, right] of the same length, with its
 * delay taken off. `start` is the song sample the first one stands at. Null while there is no core.
 */
export function run(stage, input, { params, bpm = 120, start = 0, sounds = [] } = {}) {
  if (!core) return null;
  const w = core.w;
  let layout;
  // Nothing is playing here: without this the core would treat the next picture as an edit
  // during play and keep the last picture's tool, and its delay, in the chain.
  w.paw_rest();
  try {
    layout = core.load({ bpm, tracks: { T: { fx: [fresh(stage, params)] } } }, sounds);
  } catch (error) {
    console.debug('picture', error.message);
    return null;
  }
  const output = layout.outputs.findIndex((o) => o.kind === 'post' && o.name === 'T');
  const from = layout.inputs.findIndex((i) => i.kind === 'track' && i.name === 'T');
  const late = layout.stem_latency;
  const out = [new Float32Array(input.length), new Float32Array(input.length)];
  w.paw_seek(start);
  for (let at = 0; at < input.length + late; at += BLOCK) {
    const [left, right] = core.view(w.paw_input(from));
    left.fill(0);
    if (at < input.length) left.set(input.subarray(at, at + BLOCK));
    right.set(left);
    w.paw_run();
    const heard = core.view(w.paw_output(output));
    for (let c = 0; c < 2; c += 1) {
      const first = Math.max(0, late - at);
      const to = at + first - late;
      if (first < BLOCK && to < input.length) out[c].set(heard[c].subarray(first, Math.min(BLOCK, first + input.length - to)), to);
    }
  }
  return out;
}

/** What the chorus is doing at each position, or the chop at each step: { width, values }. */
export function drawn(stage, positions) {
  if (!core) return null;
  const w = core.w;
  const text = new TextEncoder().encode(JSON.stringify({ fx: stage.fx, params: stage.params || {} }));
  const room = positions.length * 96;
  const sizes = [text.length, 4 * positions.length, 4 * room];
  const at = sizes.map((size) => w.paw_alloc(size));
  try {
    new Uint8Array(w.memory.buffer, at[0], sizes[0]).set(text);
    new Uint8Array(w.memory.buffer, at[1], sizes[1]).set(new Uint8Array(Float32Array.from(positions).buffer));
    const width = w.paw_picture(at[0], sizes[0], at[1], positions.length, at[2], room);
    if (!width) return null;
    return { width, values: new Float32Array(new Uint8Array(w.memory.buffer, at[2], 4 * width * positions.length).slice().buffer) };
  } finally {
    at.forEach((pointer, i) => w.paw_free(pointer, sizes[i]));
  }
}

export const impulse = (length, size) => {
  const x = new Float32Array(length);
  x[0] = size;
  return x;
};
export const tone = (length, hz, size) => Float32Array.from({ length }, (_, i) => size * Math.sin((2 * Math.PI * hz * i) / RATE));
