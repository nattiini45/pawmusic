// Arithmetic the effect pictures share. Nothing here makes sound.
export const RATE = 48000;
export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
export const logAt = (value, low, high) => Math.log(value / low) / Math.log(high / low);
export const logFrom = (u, low, high) => low * (high / low) ** u;
export const spread = (count, low, high) => Array.from({ length: count }, (_, i) => logFrom(i / (count - 1), low, high));
export const toDb = (v) => 20 * Math.log10(Math.max(1e-9, v));

// The turning factors of one transform size, worked out once.
const turns = new Map();
function turning(size) {
  let t = turns.get(size);
  if (!t) {
    t = [new Float64Array(size / 2), new Float64Array(size / 2)];
    for (let i = 0; i < size / 2; i += 1) {
      t[0][i] = Math.cos((2 * Math.PI * i) / size);
      t[1][i] = -Math.sin((2 * Math.PI * i) / size);
    }
    turns.set(size, t);
  }
  return t;
}

/**
 * How strong each of `freqs` is in `x`, as the sum over the samples; `window` fades the ends for a steady
 * sound. One transform, zero-padded, read between its two nearest lines, so a picture can follow a drag.
 */
export function strengths(x, freqs, { window = false, from = 0, length = x.length - from } = {}) {
  let size = window ? 32768 : 16384;
  while (size < length) size *= 2;
  const re = new Float64Array(size);
  const im = new Float64Array(size);
  for (let n = 0, j = 0; n < size; n += 1) {
    if (n < length) re[j] = window ? x[from + n] * (0.5 - 0.5 * Math.cos((2 * Math.PI * n) / (length - 1))) : x[from + n];
    let bit = size >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
  }
  const [cos, sin] = turning(size);
  for (let half = 1; half < size; half *= 2) {
    const stride = size / (2 * half);
    for (let start = 0; start < size; start += 2 * half) {
      for (let k = 0; k < half; k += 1) {
        const a = start + k;
        const b = a + half;
        const wr = cos[k * stride];
        const wi = sin[k * stride];
        const tr = re[b] * wr - im[b] * wi;
        const ti = re[b] * wi + im[b] * wr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
      }
    }
  }
  const line = (i) => Math.hypot(re[i], im[i]);
  return freqs.map((f) => {
    const at = clamp((f * size) / RATE, 0, size / 2 - 1);
    const i = Math.floor(at);
    return line(i) + (line(i + 1) - line(i)) * (at - i);
  });
}

/** Levels averaged over a third of an octave each side, so a comb of harmonics reads as its shape. */
export function smooth(freqs, values, octaves = 1 / 3) {
  const reach = 2 ** (octaves / 2);
  return freqs.map((f) => {
    let sum = 0;
    let count = 0;
    freqs.forEach((other, i) => {
      if (other >= f / reach && other <= f * reach) { sum += values[i] * values[i]; count += 1; }
    });
    return Math.sqrt(sum / count);
  });
}

const PITCH = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
export const noteName = (midi) => PITCH[((midi % 12) + 12) % 12] + (Math.floor(midi / 12) - 1);
export const NOTE_QUARTERS = [0.125, 0.25, 1 / 3, 0.5, 2 / 3, 0.75, 1, 1.5, 2, 4, 8, 16, 32];
