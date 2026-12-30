// A long song's kept levels are many megabytes: Live must get them back, or it
// measures the whole song again at every open.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { cleanup, findPython, makeSong, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

const temp = await tempDir('paw-levels-');
let studio;
after(async () => {
  await studio?.close();
  await cleanup(temp);
});

test('levels larger than one helper answer are found again', async () => {
  const python = findPython();
  const dir = join(temp, 'song');
  await makeSong({ python, root: dir, name: 'Levels', bpm: 120, bars: 4, tracks: [] });
  studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }], python });
  const data = { bpm: 120, tracks: {} };
  const ask = async (lanes) => {
    const answer = await post(studio.base, '/api/levels', { id: 'demo', data, stems: [], ...(lanes ? { lanes } : {}) });
    assert.equal(answer.status, 200, JSON.stringify(answer.data).slice(0, 300));
    return answer.data;
  };
  assert.equal((await ask()).lanes, null);
  const lanes = { lanes: Array.from({ length: 60 }, (_, i) => ({ name: 'lane ' + i, values: Array.from({ length: 12000 }, (_, k) => (((i * 7919 + k) % 9973) + 1) / -997) })) };
  assert.ok(JSON.stringify(lanes).length > 9 * 1024 * 1024);
  assert.deepEqual(await ask(lanes), { saved: true });
  assert.deepEqual((await ask()).lanes, lanes);
});
