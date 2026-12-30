// The song's own ceiling in Live where the mix does not run in the sound core: the core's limiter at the end of
// the output stage's effects, the same samples as the export's, with the stage's own limiter doing nothing
// behind it.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const client = (name) => import(pathToFileURL(join(root, 'miniapp', 'client', name)).href);
globalThis.sampleRate = 48000;
const { LiveLimiter, latencyFrames } = await client('live-limiter.js');
const { Ceiling, ceilingOnly, ownCeiling } = await client('ceiling.js');
const wasm = await readFile(join(root, '..', '..', 'engine', 'paw-core.wasm'));

const HEADROOM = Math.fround(Math.pow(10, -6 / 20));
const FRAMES = 128 * 400;
const song = (master = {}, sound = 3) => ({ sound, master: { limiter: 'true_peak', ceiling_db: -1, ...master } });

// Hits far over full scale on a low note, with a bright tone near the top of the band.
const hot = Float32Array.from({ length: FRAMES }, (_, i) => {
  const hit = i % 12000 < 2400 ? Math.sin(i * 12.9898) * Math.sin(i * 78.233) * 2 * Math.exp(-(i % 12000) / 600) : 0;
  return 1.2 * Math.sin((2 * Math.PI * 55 * i) / 48000) + hit + 0.2 * Math.sin((2 * Math.PI * 19000 * i) / 48000);
});

function play(stage, input, frames = input.length) {
  const out = [new Float32Array(frames), new Float32Array(frames)];
  const block = new Float32Array(128);
  for (let at = 0; at < frames; at += 128) {
    block.fill(0);
    if (at < input.length) block.set(input.subarray(at, at + 128));
    stage.process([[block, block]], [[out[0].subarray(at, at + 128), out[1].subarray(at, at + 128)]]);
  }
  return out[0];
}

// What the core's limiter alone gives for the input, delay and all.
function limited(only, input) {
  const ceiling = new Ceiling(wasm);
  ceiling.load(only);
  const left = new Float32Array(input.length);
  const right = new Float32Array(128);
  for (let at = 0; at < input.length; at += 128) ceiling.run(input.subarray(at, at + 128), input.subarray(at, at + 128), left.subarray(at, at + 128), right);
  return { audio: left, latency: ceiling.latency };
}

function playing(master, behind = -1) {
  const stage = new LiveLimiter();
  stage.receive({ type: 'ceiling', behind, song: ceilingOnly(song(master)), bytes: wasm });
  stage.receive({ type: 'transport', on: true });
  return stage;
}

// The stage at a level of its own instead of Live's headroom, from its first sample on.
function atLevel(stage, gain) {
  stage.receive({ type: 'level', gain });
  stage.headroom = gain;
  return stage;
}

// The first frame where the output stage's output is not its input delayed and at its level.
function changed(out, input, level) {
  const delay = latencyFrames(48000);
  return out.findIndex((v, i) => v !== (i < delay ? 0 : Math.fround(input[i - delay] * level)));
}

test('a song of sound 3 on, or one that names what happens to low notes, gets the ceiling', () => {
  assert.equal(ownCeiling(song()), -1);
  assert.equal(ownCeiling(song({ limiter: 'maximizer' })), null);
  assert.equal(ownCeiling(song({ ceiling_db: null })), null);
  assert.ok(ceilingOnly(song()));
  assert.equal(ceilingOnly(song({}, 2)), null);
  assert.equal(ceilingOnly({ master: song().master }), null);
  assert.equal(ceilingOnly(song({ low_end: 'kick_whole' }, 1)).master.low_end, 'kick_whole');
  assert.equal(ceilingOnly(song({ limiter: 'maximizer' })), null);
});

test('the output stage ends the mix with the core limiter, fader first, and does nothing more to it', () => {
  for (const master of [{}, { low_end: 'bass_apart' }, { gain_db: -3 }]) {
    const expected = limited(ceilingOnly(song(master)), hot);
    const out = play(playing(master), hot);
    assert.equal(changed(out, expected.audio, HEADROOM), -1, JSON.stringify(master));
    assert.ok(expected.audio.some((v) => Math.abs(v) > 0.7), 'the material reaches the ceiling');
  }
});

test('at full level the stage still does not limit a second time behind a ceiling at or below -1 dB', () => {
  const expected = limited(ceilingOnly(song()), hot);
  const stage = atLevel(playing({}), 1);
  assert.equal(changed(play(stage, hot), expected.audio, 1), -1);
  // The same samples where no ceiling is in front: the stage's own -1 dBTP limiter takes them down.
  const bare = atLevel(new LiveLimiter(), 1);
  assert.notEqual(changed(play(bare, expected.audio), expected.audio, 1), -1, 'the check can fail');
  // And behind a ceiling above its own it keeps its promise.
  const higher = atLevel(playing({ ceiling_db: -0.1 }, -0.1), 1);
  assert.notEqual(changed(play(higher, hot), limited(ceilingOnly(song({ ceiling_db: -0.1 })), hot).audio, 1), -1);
  // Nor is it kept by a level above full, such as a render's own gain while Studio stands in for it.
  assert.notEqual(changed(play(atLevel(playing({}), 1.5), hot), expected.audio, 1.5), -1);
});

test('a mix the core has limited is left alone at full level too', () => {
  const expected = limited(ceilingOnly(song()), hot);
  const stage = new LiveLimiter();
  stage.receive({ type: 'ceiling', behind: -1, song: null });
  stage.receive({ type: 'transport', on: true });
  atLevel(stage, 1);
  assert.equal(changed(play(stage, expected.audio), expected.audio, 1), -1);
});

test('after a stop the held sound comes out, and what plays then is not delayed by the ceiling', () => {
  const stage = playing({});
  const expected = limited(ceilingOnly(song()), hot);
  const head = hot.subarray(0, 128 * 100);
  play(stage, head);
  stage.receive({ type: 'transport', on: false });
  const rest = play(stage, new Float32Array(0), 128 * 40);
  assert.ok(rest.some((v) => Math.abs(v) > 0.05), 'the held sound comes out');
  assert.ok(expected.latency > 1000);
  const tone = Float32Array.from({ length: 128 * 8 }, (_, i) => 0.25 * Math.sin(i / 20));
  assert.equal(changed(play(stage, tone), tone, HEADROOM), -1, 'an audition goes straight through');
});
