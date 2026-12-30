// A fader change shows in the next song read without waiting out the read cache.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { cleanup, findPython, get, makeSong, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

test('a fader change is in the next song read', async () => {
  const temp = await tempDir('pawmusic-song-cache-');
  const python = findPython();
  const songDir = join(temp, 'song');
  await makeSong({
    python,
    root: songDir,
    name: 'demo',
    tracks: [{ id: 'bass', gain_db: -6, notes: [{ beat: 0, dur: 1, pitch: 40, vel: 100, ch: 0, track: 0 }] }],
  });
  let studio;
  try {
    studio = await startStudio({
      dataDir: join(temp, 'data'),
      engine: repoRoot,
      songs: [{ id: 'demo', dir: songDir }],
      python,
    });
    const before = await get(studio.base, '/api/song?id=demo');
    assert.equal(before.status, 200);
    assert.equal(before.data.song.tracks.bass.gain_db, -6);
    const saved = await post(studio.base, '/api/track/update', { id: 'demo', track: 'bass', gain_db: -12 });
    assert.equal(saved.status, 200);
    assert.equal(saved.data.track.gain_db, -12);
    const after = await get(studio.base, '/api/song?id=demo');
    assert.equal(after.status, 200);
    assert.equal(after.data.song.tracks.bass.gain_db, -12);
  } finally {
    if (studio) await studio.close();
    await cleanup(temp);
  }
});
