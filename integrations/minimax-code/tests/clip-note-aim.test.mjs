// A note aimed with the clip view's rule is heard at the pitch that was asked for, with the clip
// transposed and its pitch line drawn.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import test from 'node:test';
import { aimFor } from '../miniapp/client/clip/model.js';
import { cleanup, findPython, get, makeSong, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

const STEM = `
import sys
from pathlib import Path
sys.path.insert(0, sys.argv[2])
import numpy as np, soundfile as sf, project
t = np.arange(48000 * 2) / 48000
x = (0.2 * sum(np.sin(2 * np.pi * 220 * k * t) / k for k in range(1, 8))).astype(np.float32)
root = Path(sys.argv[1])
sf.write(root / "stems" / "take.wav", np.stack([x, x], 1), 48000, subtype="FLOAT")
project.add_track(root, "Vocal", "stem", "stems/take.wav")
`;

test('a note aimed on a transposed, bent clip is heard where it was aimed', async () => {
  const temp = await tempDir('paw-aim-');
  const root = join(temp, 'song');
  const python = findPython();
  let studio;
  try {
    await makeSong({ python, root, bars: 2 });
    execFileSync(python, ['-B', '-c', STEM, root, join(repoRoot, 'Tools')], { timeout: 60000, windowsHide: true });
    studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir: root }], python });
    const read = async () => (await get(studio.base, '/api/clip?id=demo&track=Vocal&notes=curves')).data;
    const edit = async (ops) => {
      const res = await post(studio.base, '/api/clip/edit', { id: 'demo', track: 'Vocal', base: (await read()).base, ops });
      assert.equal(res.status, 200, JSON.stringify(res.data));
    };
    await edit([{ op: 'tune', clip: 'c1', transpose: 2 }, { op: 'pitch_line', clip: 'c1', points: [[0, 1], [2, 1]] }]);
    const was = await read();
    const heard = was.sung.c1.sings.notes[0].pitch;
    assert.ok(Math.abs(heard - 60) < 0.2, 'A3 up three semitones is heard as C4, not ' + heard);
    await edit([{ op: 'note', clip: 'c1', note: 0, to: aimFor(was.clips[0], was.sung.c1.notes[0], 61) }]);
    const now = (await read()).sung.c1.sings.notes[0].pitch;
    assert.ok(Math.abs(now - 61) < 0.02, 'asked for 61, heard ' + now);
  } finally {
    await studio?.close();
    await cleanup(temp);
  }
});
