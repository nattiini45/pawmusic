import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { cleanup, findPython, get, makeSong, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

const STEM = `
import sys
from pathlib import Path
sys.path.insert(0, sys.argv[2])
import numpy as np, soundfile as sf, project
t = np.arange(48000 * 3) / 48000
x = (0.2 * sum(np.sin(2 * np.pi * 220 * k * t) / k for k in range(1, 8))).astype(np.float32)
root = Path(sys.argv[1])
sf.write(root / "stems" / "take.wav", np.stack([x, x], 1), 48000, subtype="FLOAT")
project.add_track(root, "Vocal", "stem", "stems/take.wav")
`;

// The left channel of a 24-bit or float stereo WAV.
function leftOf(bytes) {
  const data = bytes.indexOf('data');
  const fmt = bytes.indexOf('fmt ');
  assert.ok(data > 0 && fmt > 0, 'not a WAV');
  const channels = bytes.readUInt16LE(fmt + 10);
  const bits = bytes.readUInt16LE(fmt + 22);
  assert.ok(channels === 2 && (bits === 24 || bits === 32), channels + ' channels, ' + bits + ' bits');
  const step = (channels * bits) / 8;
  const out = new Float32Array(Math.floor(bytes.readUInt32LE(data + 4) / step));
  for (let i = 0; i < out.length; i += 1) {
    const at = data + 8 + i * step;
    out[i] = bits === 24 ? bytes.readIntLE(at, 3) / 8388608 : bytes.readFloatLE(at);
  }
  return out;
}

test('clip edits are what Compare plays, and a snapshot brings the clips back as one Undo', async () => {
  const temp = await tempDir('paw-clip-compare-');
  const root = join(temp, 'song');
  const python = findPython();
  let studio;
  try {
    await makeSong({ python, root, bars: 2 });
    execFileSync(python, ['-B', '-c', STEM, root, join(repoRoot, 'Tools')], { timeout: 60000, windowsHide: true });
    studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir: root }], python });
    const ok = async (path, body) => {
      const res = await post(studio.base, path, body);
      assert.equal(res.status, 200, path + ' ' + JSON.stringify(res.data));
      return res.data;
    };
    const clips = async () => (await get(studio.base, '/api/clip?id=demo&track=Vocal')).data;
      // What a pane plays: its left channel.
    const played = async (ref) => {
      const pane = await ok('/api/versions/prepare', { id: 'demo', ref, tracks: ['Vocal'], context: 'solo' });
      const res = await studio.fetch(studio.base + '/api/audio?id=demo&kind=version&name=' + pane.audio);
      assert.equal(res.status, 200);
      return { audio: pane.audio, left: leftOf(Buffer.from(await res.arrayBuffer())) };
    };

    const taken = await ok('/api/versions/snapshot', { id: 'demo', tracks: ['Vocal'], message: 'Before the clip edits' });
    const before = await played(taken.commit);
    assert.equal((await played('current')).audio, before.audio, 'nothing edited yet, both panes are the same');

    const read = await clips();
    await ok('/api/clip/edit', { id: 'demo', track: 'Vocal', base: read.base, why: 'Fade and lift one word', ops: [
      { op: 'set', clip: 'c1', fade_in_s: 0.5 },
      { op: 'words', clip: 'c1', words: [{ a: 1.0, b: 1.5, text: 'tender' }] },
      { op: 'word', clip: 'c1', index: 0, set: { db: -12 } },
    ] });
    const after = await played('current');
    assert.notEqual(after.audio, before.audio);
    assert.equal((await played(taken.commit)).audio, before.audio, 'the snapshot still plays as it was');
    // Where they differ: the fade and the word, and nowhere between or after.
    const loud = (left, at) => {
      const from = Math.round(at * 48000);
      let sum = 0;
      for (let i = from; i < from + 4800; i += 1) sum += left[i] * left[i];
      return 10 * Math.log10(sum / 4800 + 1e-20);
    };
    const change = (at) => loud(after.left, at) - loud(before.left, at);
    assert.ok(change(0.02) < -10, 'the fade is not heard: ' + change(0.02));
    assert.ok(Math.abs(change(1.2) + 12) < 0.2, 'the word is not 12 dB down: ' + change(1.2));
    assert.ok(Math.abs(change(0.7)) < 0.1 && Math.abs(change(2.0)) < 0.1, 'it changed where nothing was edited: ' + change(0.7) + ' ' + change(2.0));

    // Bringing the track back from the snapshot takes the edits off; Undo puts them back.
    await ok('/api/versions/restore', { id: 'demo', ref: taken.commit, tracks: ['Vocal'] });
    assert.equal((await clips()).clips[0].words, undefined);
    assert.equal((await clips()).clips[0].fade_in_s, undefined);
    await sleep(100);
    await ok('/api/undo', { id: 'demo' });
    const back = (await clips()).clips[0];
    assert.deepEqual([back.fade_in_s, back.words.map((w) => [w.text, w.db])], [0.5, [['tender', -12]]]);
  } finally {
    await studio?.close();
    await cleanup(temp);
  }
});
