// pawmusic's own tool stages through the Studio server and the real engine: the helper stores them as given,
// has the sound core check the whole song, keeps automation with its tool, and writes nothing it refused.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { cleanup, findPython, get, makeSong, post, repoRoot, startStudio, tempDir } from './_harness.mjs';

let temp;
let studio;
let dir;

const notes = [{ beat: 0, dur: 1, pitch: 40, vel: 90 }];
const synth = { type: 'synth', name: 'sub_bass', preset: null, params: {} };
const onDisk = async () => JSON.parse(await readFile(join(dir, 'song.json'), 'utf8'));
const raw = () => readFile(join(dir, 'song.json'), 'utf8');
const ok = async (path, body) => {
  const answer = await post(studio.base, path, { id: 'demo', ...body });
  assert.equal(answer.status, 200, JSON.stringify(answer.data));
  return answer.data;
};
// A refused write says why and leaves the file byte for byte.
const refused = async (path, body, reason, status = 400) => {
  const was = await raw();
  const answer = await post(studio.base, path, { id: 'demo', ...body });
  assert.equal(answer.status, status, JSON.stringify(answer.data));
  assert.match(answer.data.error.message, reason);
  assert.equal(await raw(), was, 'nothing was written');
};
const duck = (id, from, extra = {}) => ({ fx: 'paw:trim', id, params: { duck_db: 9, threshold_db: -40 }, key: { track: from }, ...extra });

before(async () => {
  temp = await tempDir('paw-tools-');
  dir = join(temp, 'song');
  await makeSong({ python: findPython(), root: dir, name: 'Synthetic Quarry', bars: 4, tracks: ['kick', 'bass', 'pad', 'lead'].map((id) => ({ id, notes, engine: synth })) });
  studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }] });
});

after(async () => {
  if (studio) await studio.close();
  if (temp) await cleanup(temp);
});

test('a side-chain and a chain of side-chains are stored as given', async () => {
  await ok('/api/track/fx', { track: 'bass', fx: [duck('d1', 'kick')] });
  await ok('/api/track/fx', { track: 'pad', fx: [duck('d2', 'bass')] });
  const song = await onDisk();
  assert.deepEqual(song.tracks.bass.fx, [duck('d1', 'kick')]);
  assert.deepEqual(song.tracks.pad.fx, [duck('d2', 'bass')]);
});

test('what the core or the render would refuse is refused before anything is written', async () => {
  await refused('/api/track/fx', { track: 'kick', fx: [duck('d0', 'pad')] }, /circle/i);
  await refused('/api/track/fx', { track: 'lead', fx: [duck('d3', 'nobody')] }, /no track called 'nobody'/);
  await refused('/api/track/fx', { track: 'lead', fx: [{ fx: 'paw:trim', id: 't', params: { gain_db: 90 } }] }, /between -48 and 24/);
  await refused('/api/track/fx', { track: 'lead', fx: [{ fx: 'paw:trim', id: 't', params: { loudness: 1 } }] }, /unknown control 'loudness'; valid: gain_db/);
  await refused('/api/track/fx', { track: 'lead', fx: [{ fx: 'paw:trim', params: {} }] }, /needs an id/);
  await refused('/api/track/fx', { track: 'lead', fx: [{ fx: 'paw:nothing', id: 'n' }] }, /no tool called/);
  await refused('/api/track/fx', { track: 'lead', fx: [{ fx: 'paw:rider', id: 'v' }] }, /not built yet/);
  await refused('/api/song/returns', { returns: { verb: { chain: [{ fx: 'paw:trim', id: 'r', params: { gain_db: 99 } }] } } }, /between -48 and 24/);
  await refused('/api/song/master', { master: { fx: [{ fx: 'paw:trim', id: 'm', params: { gain_db: 99 } }] } }, /between -48 and 24/);
});

test('a track another tool listens to cannot be removed from under it', async () => {
  await refused('/api/track/remove', { track: 'kick' }, /no track called 'kick'/);
});

test('automation keeps the tool id and follows its tool when the chain changes', async () => {
  const lane = { stage: 0, param: 'gain_db', points: [[0, -6], [2, 0]] };
  await ok('/api/track/fx', { track: 'lead', fx: [{ fx: 'paw:trim', id: 'a', params: {} }] });
  // The automation editor sends stage, param and points; the tool id is added.
  await ok('/api/track/automation', { track: 'lead', automation: { fx: [lane] } });
  assert.deepEqual((await onDisk()).tracks.lead.automation.fx, [{ ...lane, tool: 'a' }]);
  await ok('/api/track/fx', { track: 'lead', fx: [{ fx: 'paw:trim', id: 'b', params: {} }, { fx: 'paw:trim', id: 'a', params: {} }] });
  assert.deepEqual((await onDisk()).tracks.lead.automation.fx, [{ ...lane, stage: 1, tool: 'a' }], 'the lane moved with its tool');
  await refused('/api/track/automation', { track: 'lead', automation: { fx: [{ tool: 'gone', param: 'gain_db', points: [[0, 0]] }] } }, /no built-in tool 'gone'/);
  await refused('/api/track/automation', { track: 'lead', automation: { fx: [{ tool: 'b', param: 'gain_db', points: [[0, 40]] }] } }, /between -48 and 24/);
  await ok('/api/track/fx', { track: 'lead', fx: [{ fx: 'paw:trim', id: 'b', params: {} }] });
  assert.equal((await onDisk()).tracks.lead.automation.fx, undefined, 'the lanes of a removed tool go with it');
});

test('a linked group of a locked track cannot be joined or left', async () => {
  await ok('/api/track/fx', { track: 'kick', fx: [{ fx: 'paw:trim', id: 'g', link: 'drums', params: {} }] });
  await ok('/api/track/lock', { track: 'kick', locked: true });
  try {
    await refused('/api/track/fx', { track: 'lead', fx: [{ fx: 'paw:trim', id: 'g', link: 'drums', params: {} }] }, /locked track shares that linked group/, 409);
  } finally {
    await ok('/api/track/lock', { track: 'kick', locked: false });
  }
});

test('the master mix can be set to run in the core', async () => {
  await ok('/api/song/master', { master: { mix: 'core' } });
  assert.equal((await onDisk()).master.mix, 'core');
  await refused('/api/song/master', { master: { mix: 'python' } }, /core or null/);
  await ok('/api/song/master', { master: { mix: null } });
  assert.equal((await onDisk()).master.mix, undefined);
});

test('a connection to a return with a preset chain is still refused', async () => {
  await ok('/api/song/returns', { returns: { verb: { chain: 'builtin:room', gain_db: 0 } } });
  const read = await get(studio.base, '/api/tools?id=demo');
  const keyed = { op: 'add', target: 'return:verb', tool: 'paw:comp', key: { track: 'lead' } };
  const answer = await post(studio.base, '/api/tools/edit', { id: 'demo', ops: [keyed], base: read.data.base });
  assert.match(JSON.stringify(answer.data), /preset chain/);
  assert.equal((await onDisk()).returns.verb.chain, 'builtin:room');
});

test('a tool added to a return with a preset chain goes behind that chain', async () => {
  await ok('/api/song/returns', { returns: { verb: { chain: 'builtin:room', gain_db: 0 } } });
  const read = await get(studio.base, '/api/tools?id=demo');
  assert.equal(read.status, 200, JSON.stringify(read.data));
  await ok('/api/tools/edit', { ops: [{ op: 'add', target: 'return:verb', tool: 'paw:reverb' }], base: read.data.base });
  const chain = (await onDisk()).returns.verb.chain;
  assert.deepEqual(chain.map((stage) => stage.fx), ['HighpassFilter', 'Reverb', 'LowpassFilter', 'paw:reverb']);
  await ok('/api/undo', {});
  assert.equal((await onDisk()).returns.verb.chain, 'builtin:room');
});
