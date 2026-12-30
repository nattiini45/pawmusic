// What the clip view draws: each clip of a track laid by the core exactly as Live
// and the export lay it, with its envelope, and the map between times of the
// recording and places in the song.
export const RATE = 48000;
const BLOCK = 256;
const MAP_POINTS = 4096;

export function barSeconds(song) {
  const [top, bottom] = Array.isArray(song.time_signature) ? song.time_signature : [4, 4];
  return Number(top) * (4 / Number(bottom)) * (60 / Number(song.bpm));
}

// What the core adds to a note's target: the clip's transpose and its pitch line.
export function addedTo(clip, note) {
  const line = clip.pitch_line || [];
  const at = (t) => {
    const next = line.findIndex((point) => point[0] > t);
    if (next < 0) return line.at(-1)?.[1] ?? 0;
    if (!next) return line[0][1];
    const [a, x] = line[next - 1];
    const [b, y] = line[next];
    return x + ((t - a) / (b - a)) * (y - x);
  };
  let bend = 0;
  for (let i = 0; i < 16; i += 1) bend += at(note.a + ((i + 0.5) / 16) * (note.b - note.a)) / 16;
  return (clip.tune?.transpose || 0) + bend;
}

/** The target that makes a note heard at `heard`. */
export const aimFor = (clip, note, heard) => Math.min(127, Math.max(0, Math.round((heard - addedTo(clip, note)) * 1000) / 1000));

export const specOf = (part, clip, bar) => ({
  clip,
  from_s: part.from_s,
  source_frames: part.source_frames,
  warp: part.warp,
  start_s: (Number(clip.start_bar) || 0) * bar,
});

// Lowest, highest and summed squares of the left and right channel per block of samples.
function blocks(x) {
  const count = Math.ceil(x.length / 2 / BLOCK);
  const lo = new Float32Array(count);
  const hi = new Float32Array(count);
  const power = new Float32Array(count);
  for (let k = 0; k < count; k += 1) {
    let a = 0;
    let b = 0;
    let sum = 0;
    const end = Math.min(x.length, (k + 1) * BLOCK * 2);
    for (let i = k * BLOCK * 2; i < end; i += 1) {
      sum += x[i] * x[i];
      if (x[i] < a) a = x[i];
      else if (x[i] > b) b = x[i];
    }
    lo[k] = a;
    hi[k] = b;
    power[k] = sum;
  }
  return { lo, hi, power };
}

// The loudest the laid clip gets between two of its frames.
export function span(shape, from, to) {
  const x = shape.audio;
  const frames = x.length / 2;
  const a = Math.max(0, Math.floor(from));
  const b = Math.min(frames, Math.max(a + 1, Math.ceil(to)));
  let lo = 0;
  let hi = 0;
  if (b - a >= 2 * BLOCK) {
    for (let k = Math.floor(a / BLOCK); k < Math.ceil(b / BLOCK); k += 1) {
      lo = Math.min(lo, shape.blocks.lo[k] ?? 0);
      hi = Math.max(hi, shape.blocks.hi[k] ?? 0);
    }
  } else {
    for (let i = a * 2; i < b * 2; i += 1) {
      if (x[i] < lo) lo = x[i];
      else if (x[i] > hi) hi = x[i];
    }
  }
  return [lo, hi];
}

// How loud the laid clip is between two of its frames, as the ear takes it (RMS).
export function loudness(shape, from, to) {
  const x = shape.audio;
  const frames = x.length / 2;
  const a = Math.max(0, Math.floor(from));
  const b = Math.min(frames, Math.max(a + 1, Math.ceil(to)));
  if (b <= a) return 0;
  let sum = 0;
  if (b - a >= 2 * BLOCK) {
    const first = Math.floor(a / BLOCK);
    const last = Math.ceil(b / BLOCK);
    for (let k = first; k < last; k += 1) sum += shape.blocks.power[k] ?? 0;
    return Math.sqrt(sum / (2 * (Math.min(frames, last * BLOCK) - first * BLOCK)));
  }
  for (let i = a * 2; i < b * 2; i += 1) sum += x[i] * x[i];
  return Math.sqrt(sum / (2 * (b - a)));
}

const laid = new Map();

// One clip as it sounds: audio after gain, fades and level line, the gain it got
// per frame, and where each time of the recording lands.
export function shapeOf(core, part, audio, clip, bar) {
  const spec = specOf(part, clip, bar);
  const key = part.file + JSON.stringify(spec);
  let shape = laid.get(key);
  if (shape) return shape;
  const window = Math.round(spec.start_s * RATE);
  const frames = audio.length / 2;
  const sound = new Float32Array(frames * 2);
  core.mix({ ...spec, window }, audio, sound);
  const ones = new Float32Array(frames * 2).fill(1);
  const env = new Float32Array(frames * 2);
  core.mix({ ...spec, window }, ones, env);
  const gain = new Float32Array(frames);
  for (let i = 0; i < frames; i += 1) gain[i] = env[2 * i];
  const first = part.from_s;
  const length = part.source_frames / RATE;
  const source = new Float32Array(MAP_POINTS);
  for (let i = 0; i < MAP_POINTS; i += 1) source[i] = first + (length * i) / (MAP_POINTS - 1);
  const out = core.place(spec, source);
  shape = {
    start: spec.start_s,
    end: spec.start_s + frames / RATE,
    audio: sound,
    blocks: blocks(sound),
    gain,
    // Seconds of the recording to seconds of the song, and back.
    toSong: (t) => spec.start_s + between(source, out, t),
    toRecording: (s) => between(out, source, s - spec.start_s),
    from: first,
    to: first + length,
  };
  laid.set(key, shape);
  if (laid.size > 24) laid.delete(laid.keys().next().value);
  return shape;
}

// y at x on the rising line (xs, ys), held at its ends.
function between(xs, ys, x) {
  let a = 0;
  let b = xs.length - 1;
  if (x <= xs[a]) return ys[a] + (x - xs[a]);
  if (x >= xs[b]) return ys[b] + (x - xs[b]);
  while (b - a > 1) {
    const m = (a + b) >> 1;
    if (xs[m] <= x) a = m;
    else b = m;
  }
  return ys[a] + ((ys[b] - ys[a]) * (x - xs[a])) / (xs[b] - xs[a] || 1);
}
