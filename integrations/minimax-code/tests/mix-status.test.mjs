// Refusals from the mix tools reach HTTP with their own codes and fitting 4xx
// statuses, never a generic 500 while the song is left untouched.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { cleanup, findPython, get, makeSong, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

let temp;
let songDir;
let studio;

before(async () => {
  temp = await tempDir('paw-mix-status-');
  songDir = join(temp, 'song');
  const python = findPython();
  await makeSong({
    python,
    root: songDir,
    name: 'Synthetic Lantern',
    bars: 2,
    tracks: [{ id: 'Pad', gain_db: -3, engine: { type: 'synth', name: 'pluck', preset: null, params: {} }, notes: [{ beat: 0, dur: 1, pitch: 60, vel: 90 }] }],
  });
  studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir: songDir }], python });
});

after(async () => {
  if (studio) await studio.close();
  if (temp) await cleanup(temp);
});

test('mix refusals carry 4xx statuses and leave the song unchanged', async () => {
  const was = await readFile(join(songDir, 'song.json'), 'utf8');
  const tools = await get(studio.base, '/api/tools?id=demo');
  assert.equal(tools.status, 200, JSON.stringify(tools.data));
  const pad = tools.data.channels['track:Pad'];
  assert.ok(pad && typeof pad.base === 'string' && pad.base.length === 12, JSON.stringify(tools.data.channels));

  const stale = await post(studio.base, '/api/tools/edit', {
    id: 'demo', target: 'track:Pad', base: '000000000000', ops: [{ op: 'channel', pan: 0.2 }],
  });
  assert.equal(stale.data.error?.code, 'stale_channel');
  assert.equal(stale.status, 409);

  const saved = JSON.parse(was).tracks.Pad.gain_db ?? 0;
  const same = await post(studio.base, '/api/tools/edit', {
    id: 'demo', target: 'track:Pad', base: pad.base, ops: [{ op: 'channel', gain_db: saved }],
  });
  assert.equal(same.data.error?.code, 'no_change');
  assert.equal(same.status, 409);

  const proposal = await post(studio.base, '/api/tools/keep', { id: 'demo', proposal: 'p00000000-1' });
  assert.equal(proposal.data.error?.code, 'unknown_proposal');
  assert.equal(proposal.status, 404);

  const setting = await get(studio.base, '/api/tools/settings?id=demo&setting=does-not-exist');
  assert.equal(setting.data.error?.code, 'unknown_setting');
  assert.equal(setting.status, 404);

  assert.equal(await readFile(join(songDir, 'song.json'), 'utf8'), was, 'nothing was written');
});
