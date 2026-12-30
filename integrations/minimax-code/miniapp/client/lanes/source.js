// The stems a worker reads: held whole, or fetched in pieces like the page's own.
import { Stem } from '../stream.js';
import { BLOCK } from '../core-host.js';

// A new stem takes over from the old one over 10 ms, as the page's own voices do.
export const SWAP_FRAMES = 480;

// Stereo samples given whole.
export class Samples {
  constructor(left, right) {
    this.left = left;
    this.right = right;
    this.length = left.length;
  }

  missing() {
    return null;
  }

  copy(from, count, left, right, at) {
    const have = Math.max(0, Math.min(count, this.length - from));
    if (have) {
      left.set(this.left.subarray(from, from + have), at);
      right.set(this.right.subarray(from, from + have), at);
    }
    if (have < count) {
      left.fill(0, at + have, at + count);
      right.fill(0, at + have, at + count);
    }
  }

  keep() {}
}

// A stem on the server, held in pieces.
export class Pieces {
  constructor({ url, name, data, frames, rate }) {
    this.stem = new Stem(url, name, { data, frames, rate });
    this.length = frames;
  }

  // A promise of the piece holding frame 'from', or null when it is here.
  missing(from) {
    if (from >= this.length) return null;
    const k = Math.floor(from / this.stem.size);
    return this.stem.get(k) ? null : this.stem.load(k);
  }

  copy(from, count, left, right, at) {
    const size = this.stem.size;
    for (let done = 0; done < count;) {
      const frame = from + done;
      const k = Math.floor(frame / size);
      const n = Math.min(count - done, (k + 1) * size - frame);
      const piece = frame < this.length ? this.stem.get(k) : null;
      if (piece) {
        left.set(piece[0].subarray(frame - k * size, frame - k * size + n), at + done);
        right.set(piece[1].subarray(frame - k * size, frame - k * size + n), at + done);
      } else {
        left.fill(0, at + done, at + done + n);
        right.fill(0, at + done, at + done + n);
      }
      done += n;
    }
  }

  // Lets go of pieces outside the frames being played and what comes next; frames are song frames.
  // Resolves when the pieces it keeps are here.
  keep(frames) {
    const size = this.stem.size;
    const wanted = new Set();
    for (const frame of frames) {
      const k = Math.floor(frame / size);
      wanted.add(k);
      wanted.add(k + 1);
    }
    for (const k of this.stem.pieces.keys()) if (!wanted.has(k)) this.stem.pieces.delete(k);
    return Promise.all([...wanted].filter((k) => k * size < this.length).map((k) => this.stem.load(k).catch(() => {})));
  }
}

// 'next' in place of 'old' from unwrapped frame 'at' on.
export class Swap {
  constructor(old, next, at) {
    this.old = old;
    this.next = next;
    this.at = at;
    this.length = Math.max(old.length, next.length);
    this.left = new Float32Array(BLOCK);
    this.right = new Float32Array(BLOCK);
  }

  missing(from) {
    return this.old.missing(from) || this.next.missing(from);
  }

  // 'count' is at most a block; u is the unwrapped frame the song frame 'from' is played at.
  copy(from, count, left, right, at, u) {
    if (u >= this.at + SWAP_FRAMES) {
      this.next.copy(from, count, left, right, at, u);
      return;
    }
    this.old.copy(from, count, left, right, at, u);
    if (u + count <= this.at) return;
    this.next.copy(from, count, this.left, this.right, 0, u);
    for (let i = 0; i < count; i += 1) {
      const share = Math.min(1, Math.max(0, (u + i - this.at) / SWAP_FRAMES));
      left[at + i] += (this.left[i] - left[at + i]) * share;
      right[at + i] += (this.right[i] - right[at + i]) * share;
    }
  }

  keep(frames) {
    return Promise.all([this.old.keep(frames), this.next.keep(frames)]);
  }
}
