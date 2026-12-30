// Stems read in pieces: the pieces must lie end to end on the audio clock, from
// any place in the song and round a loop, with every sample where the whole
// stem has it, and hold only a few pieces at a time.
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const clientDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'miniapp', 'client');
const { Stem, StreamVoice, wavLayout } = await import(pathToFileURL(join(clientDir, 'stream.js')).href);

const RATE = 48000;
const FRAMES = 11 * RATE + 1234;
const HEADER = 44;

// A float stereo WAV whose left channel is the frame number and right its negative.
const file = new ArrayBuffer(HEADER + FRAMES * 8);
{
  const view = new DataView(file);
  const text = (at, value) => [...value].forEach((c, i) => view.setUint8(at + i, c.charCodeAt(0)));
  text(0, 'RIFF'); view.setUint32(4, HEADER - 8 + FRAMES * 8, true); text(8, 'WAVE');
  text(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 3, true); view.setUint16(22, 2, true);
  view.setUint32(24, RATE, true); view.setUint32(28, RATE * 8, true); view.setUint16(32, 8, true); view.setUint16(34, 32, true);
  text(36, 'data'); view.setUint32(40, FRAMES * 8, true);
  for (let i = 0; i < FRAMES; i += 1) {
    view.setFloat32(HEADER + i * 8, i, true);
    view.setFloat32(HEADER + i * 8 + 4, -i, true);
  }
}

let requests = [];
globalThis.fetch = async (url, options) => {
  const [from, to] = options.headers.range.slice(6).split('-').map(Number);
  requests.push([from, to]);
  return { ok: true, status: 206, arrayBuffer: async () => file.slice(from, Math.min(to + 1, file.byteLength)) };
};

function context() {
  const played = [];
  return {
    played,
    sampleRate: RATE,
    currentTime: 1,
    createBuffer(channels, length) {
      const data = [new Float32Array(length), new Float32Array(length)];
      return { length, getChannelData: (c) => data[c], copyToChannel: (from, c, at = 0) => data[c].set(from, at) };
    },
    createBufferSource() {
      const source = { buffer: null, connect() {}, disconnect() {}, start(when) { this.when = when; played.push(this); }, stop(when) { this.stopped = when; } };
      return source;
    },
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

// Runs the clock for 'seconds' and returns [context frame, song frame] of every sample played.
async function run(ctx, voice, seconds) {
  for (let t = 0; t < seconds; t += 0.1) {
    voice.pump();
    await settle();
    ctx.currentTime += 0.1;
  }
  const out = [];
  for (const source of ctx.played) {
    const at = source.when * RATE;
    assert.equal(at, Math.round(at), 'a piece starts on a whole frame');
    const left = source.buffer.getChannelData(0);
    for (let i = 0; i < left.length; i += 1) {
      assert.equal(source.buffer.getChannelData(1)[i], -left[i]);
      out.push([at + i, left[i]]);
    }
  }
  return out;
}

test('the header gives where the samples are', () => {
  assert.deepEqual(wavLayout(file.slice(0, 4096)), { data: HEADER, frames: FRAMES, rate: RATE });
  assert.throws(() => wavLayout(new ArrayBuffer(64)), /not a WAV/);
});

test('pieces lie end to end from any place and end with the stem', async () => {
  const stem = await Stem.open('/stem', 'a', RATE);
  const ctx = context();
  const voice = new StreamVoice(ctx, stem, () => assert.fail('nothing is late'));
  voice.connect({});
  await stem.ready(3 * RATE + 7);
  voice.start(1.5, (3 * RATE + 7) / RATE);
  const samples = await run(ctx, voice, 12);
  const first = 1.5 * RATE;
  assert.equal(samples.length, FRAMES - (3 * RATE + 7));
  assert.ok(samples.every(([at, song], i) => at === first + i && song === 3 * RATE + 7 + i));
  assert.ok(stem.pieces.size <= 4, 'only a few pieces are kept');
});

test('a loop goes round without a gap', async () => {
  const stem = await Stem.open('/stem', 'a', RATE);
  const ctx = context();
  const voice = new StreamVoice(ctx, stem, () => assert.fail('nothing is late'));
  voice.connect({});
  Object.assign(voice, { loop: true, loopStart: 1, loopEnd: 6.5 });
  await stem.ready(5 * RATE, RATE);
  voice.start(1.25, 5);
  const samples = await run(ctx, voice, 14);
  assert.ok(samples.length > 13 * RATE);
  const song = (i) => (i < 1.5 * RATE ? 5 * RATE + i : RATE + ((i - 1.5 * RATE) % (5.5 * RATE)));
  assert.ok(samples.every(([at, value], i) => at === 1.25 * RATE + i && value === song(i)));
});

test('audio that comes too late is skipped in step and reported', async () => {
  const stem = await Stem.open('/stem', 'a', RATE);
  const ctx = context();
  let lost = 0;
  const voice = new StreamVoice(ctx, stem, (seconds) => { lost += seconds; });
  voice.connect({});
  voice.start(1.05, 0);
  // Nothing was loaded and the clock has passed the start before it arrives.
  ctx.currentTime = 1.55;
  const samples = await run(ctx, voice, 1);
  assert.ok(lost > 0.49 && lost < 0.52, String(lost));
  assert.ok(samples.every(([at, song]) => at === 1.05 * RATE + song), 'still in step with the clock');
});

test('stop ends the pieces and tells once', async () => {
  const stem = await Stem.open('/stem', 'a', RATE);
  const ctx = context();
  const voice = new StreamVoice(ctx, stem, () => {});
  voice.connect({});
  await stem.ready(0);
  voice.start(1.05, 0);
  let ended = 0;
  voice.onended = () => { ended += 1; };
  voice.stop();
  assert.equal(ended, 1);
  assert.ok(ctx.played.every((source) => source.stopped === 1));
  const before = ctx.played.length;
  ctx.currentTime = 5;
  voice.pump();
  assert.equal(ctx.played.length, before, 'nothing more is scheduled');
});
