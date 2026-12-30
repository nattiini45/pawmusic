// Restoring a version over changes no snapshot holds is refused, and the refusal says what to do.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { cleanup, findPython, makeSong, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

const python = findPython();

test('a restore over unsaved changes is a clear refusal, not a server error', async () => {
  const temp = await tempDir('paw-restore-unsaved-');
  const root = await makeSong({ python, root: join(temp, 'song'), bars: 1, tracks: [{ id: 'keys', notes: [{ start_beat: 0, dur_beat: 1, pitch: 60, velocity: 90 }] }] });
  const studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir: root }], python });
  try {
    const taken = await post(studio.base, '/api/snapshot', { id: 'demo', message: 'Version one' });
    assert.equal(taken.status, 200, JSON.stringify(taken.data));
    assert.equal((await post(studio.base, '/api/track/update', { id: 'demo', track: 'keys', gain_db: -6 })).status, 200);
    const before = await readFile(join(root, 'song.json'), 'utf8');
    const refused = await post(studio.base, '/api/snapshot/restore', { id: 'demo', ref: taken.data.commit });
    assert.equal(refused.status, 409, JSON.stringify(refused.data));
    assert.equal(refused.data.error.code, 'unsaved_changes');
    assert.match(refused.data.error.message, /nothing was restored.*snapshot.*restore again/i);
    assert.equal(await readFile(join(root, 'song.json'), 'utf8'), before);
  } finally {
    await studio.close();
    await cleanup(temp);
  }
});
