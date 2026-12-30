// Saved settings and lettered states through the connector: what is saved on one track has to sound the
// same when it is put on another, so the renders are compared, not only the numbers in the song file.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { cleanup, findPython, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

// Two tracks play the very same file, a third is a kick; the second song has no Kick.
const MAKE = String.raw`
import sys
from pathlib import Path
import numpy as np
import soundfile as sf
root = Path(sys.argv[1]); sys.path.insert(0, sys.argv[2])
import project
R = 48000
rng = np.random.default_rng(11)
x = (0.12 * rng.standard_normal((4 * R, 2))).astype(np.float32)
x[: R // 2] *= 4
kick = np.zeros_like(x)
for at in range(0, 4 * R, R // 2):
    n = np.arange(4800)
    kick[at : at + 4800] = (0.8 * np.sin(2 * np.pi * 60 * n / R) * np.exp(-n / 1500))[:, None]
project.init_song(root, name=root.name, bpm=120.0, bars=2)
(root / 'audio').mkdir(exist_ok=True)
sf.write(root / 'audio' / 'take.wav', x, R, subtype='FLOAT')
sf.write(root / 'audio' / 'kick.wav', kick, R, subtype='FLOAT')
for tid in sys.argv[3].split(','):
    project.add_track(root, track_id=tid, kind='stem', source='audio/kick.wav' if tid in ('Kick', 'BD') else 'audio/take.wav',
                      engine={'type': 'audio'}, gain_db=-12.0, pan=0.0, fx=[], sends={})
`;

const STEMS = String.raw`
import json, sys, hashlib
from pathlib import Path
import numpy as np
import soundfile as sf
root = Path(sys.argv[1]); sys.path.insert(0, sys.argv[2])
import daw
daw.render_song(root, tag='check', encode_flac=False, measure_loudness=False)
stems = {p.stem: sf.read(p, dtype='float32')[0] for p in (root / 'renders' / 'check' / 'stems').glob('*.wav')}
a, b = stems[sys.argv[3]], stems[sys.argv[4]]
print(json.dumps(float(np.abs(a - b).max())))
`;

let temp;
let studio;
let mcp;
const dirs = {};
const python = findPython();
const raw = (id = 'demo') => readFile(join(dirs[id], 'song.json'), 'utf8');
const song = async (id) => JSON.parse(await raw(id));
const put = async (edit, id = 'demo') => {
  const data = await song(id);
  edit(data);
  execFileSync(python, ['-B', '-c', 'import json,sys\nfrom pathlib import Path\nsys.path.insert(0, sys.argv[2])\nimport project\nproject.save_song(Path(sys.argv[1]), json.loads(sys.stdin.read()))', dirs[id], join(repoRoot, 'Tools')], { input: JSON.stringify(data) });
};
// The largest difference between two rendered stems, as a sample value.
const apart = (first, second) => JSON.parse(execFileSync(python, ['-B', '-c', STEMS, dirs.demo, join(repoRoot, 'Tools'), first, second], { encoding: 'utf8', timeout: 120000 }));

const call = async (action, args = {}, id = 'demo') => {
  const reply = await mcp.request('tools/call', { name: 'studio_action', arguments: { action, args: { id, ...args } } });
  const text = reply.result.content[0].text;
  return reply.result.isError ? { error: text, code: reply.result.structuredContent.error.code } : JSON.parse(text);
};
const ok = async (action, args, id) => {
  const answer = await call(action, args, id);
  assert.equal(answer.error, undefined, action + ': ' + answer.error);
  return answer;
};
const base = async (id) => (await ok('get.tools', {}, id)).base;
const edit = async (ops, id) => ok('tools.edit', { base: await base(id), ops }, id);
const apply = async (args, id) => ok('tools.settings.apply', { base: await base(id), ...args }, id);
const state = async (args) => ok('tools.state', { base: await base(), ...args });
const refused = async (action, args, reason, id = 'demo') => {
  const was = await raw(id);
  const answer = await call(action, args, id);
  assert.match(answer.error ?? 'it was accepted', reason);
  assert.equal(await raw(id), was, 'nothing was written to the song');
};
async function oneUndo(write, id = 'demo') {
  const was = await raw(id);
  const answer = await write();
  const now = await raw(id);
  assert.notEqual(now, was, 'the call changed the song');
  await ok('undo', {}, id);
  assert.equal(await raw(id), was, 'one Undo restores the exact file');
  await ok('redo', {}, id);
  assert.equal(await raw(id), now);
  return answer;
}
const chain = async (track, id) => (await song(id)).tracks[track].fx || [];
const bare = (stages) => stages.map(({ id, v, ...rest }) => rest);
const save = async (args, id) => (await ok('tools.settings.save', args, id)).saved;
const find = async (args, id) => (await ok('get.tools.settings', args, id)).settings;

before(async () => {
  temp = await tempDir('paw-settings-');
  for (const [id, tracks] of [['demo', 'Vocal,Double,Kick,Track 4'], ['other', 'Vocal,BD']]) {
    dirs[id] = join(temp, id);
    execFileSync(python, ['-B', '-c', MAKE, dirs[id], join(repoRoot, 'Tools'), tracks], { timeout: 120000 });
  }
  studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir: dirs.demo }, { id: 'other', dir: dirs.other }], python });
  mcp = startMcp({ mcpData: studio.dataDir });
});

after(async () => {
  mcp?.close();
  if (studio) await studio.close();
  if (temp) await cleanup(temp);
});

test('a channel saved on one track sounds the same put on another, as one Undo', async () => {
  await edit([
    { op: 'add', target: 'track:Vocal', tool: 'paw:eq', id: 'tone', params: { bands: [{ id: 'b1', type: 'bell', hz: 2500, db: 7, q: 1.4 }] } },
    { op: 'add', target: 'track:Vocal', tool: 'paw:comp', id: 'glue', params: { threshold_db: -30, ratio: 6 } },
  ]);
  assert.ok(apart('Vocal', 'Double') > 0.02, 'the saved tools are audible');
  const saved = await save({ target: 'track:Vocal', name: 'Forward voice', folder: 'Voices/Lead', notes: 'for the chorus', tags: ['bright', 'close'] });
  assert.deepEqual([saved.what, saved.scope, saved.tools.map((t) => t.fx)], ['channel', 'user', ['paw:eq', 'paw:comp']]);
  await oneUndo(() => apply({ target: 'track:Double', setting: 'Forward voice' }));
  assert.deepEqual(bare(await chain('Double')), bare(await chain('Vocal')));
  assert.equal(apart('Vocal', 'Double'), 0, 'the same source through the same setting');
});

test('one tool is saved and replaces its own kind, keeping the id and its automation', async () => {
  const saved = await save({ target: 'track:Vocal', tool: 'glue', name: 'Firm' });
  await edit([
    { op: 'set', target: 'track:Double', tool: 'glue', params: { threshold_db: -12, ratio: 2 } },
    { op: 'automate', target: 'track:Double', tool: 'glue', param: 'threshold_db', points: [[0, -20], [1, -24]] },
  ]);
  const reply = await apply({ target: 'track:Double', setting: saved.id });
  assert.deepEqual((await chain('Double')).map((s) => [s.id, s.fx]), [['tone', 'paw:eq'], ['glue', 'paw:comp']]);
  assert.equal((await chain('Double'))[1].params.threshold_db, -30);
  assert.equal((await song()).tracks.Double.automation.fx.length, 1, 'the lane stays with the tool');
  assert.match(reply.summary.join(), /saved setting 'Firm'/);
  await edit([{ op: 'add', target: 'track:Double', tool: 'paw:comp', id: 'second' }]);
  await refused('tools.settings.apply', { target: 'track:Double', setting: 'Firm', base: await base() }, /several of paw:comp \(glue, second\)/);
  await refused('tools.settings.apply', { target: 'track:Double', setting: 'Firm', tool: 'tone', base: await base() }, /'tone' is paw:eq/);
});

test('a setting keeps the version that made it, so it keeps its sound', async () => {
  // The old limiter, as a song made before the new one holds it.
  await put((data) => {
    data.tracks.Vocal.fx = [{ fx: 'paw:limit', id: 'lim', v: 1, params: { ceiling_db: -18, release_ms: 60 } }];
    data.tracks.Double.fx = [{ fx: 'paw:limit', id: 'lim', v: 2, params: { ceiling_db: -18, release_ms: 60 } }];
  });
  // The same setting renders to identical samples (the first test), so any difference is the version.
  assert.ok(apart('Vocal', 'Double') > 1e-5, 'the two versions sound different on this material');
  const saved = await save({ target: 'track:Vocal', tool: 'lim', name: 'Old ceiling' });
  assert.equal(saved.tools[0].v, 1);
  await apply({ target: 'track:Double', setting: saved.id });
  assert.equal((await chain('Double'))[0].v, 1);
  assert.equal(apart('Vocal', 'Double'), 0);

  const file = join(studio.dataDir, 'settings', saved.id + '.json');
  const record = JSON.parse(await readFile(file, 'utf8'));
  record.stages[0].v = 9;
  await writeFile(file, JSON.stringify(record));
  await refused('tools.settings.apply', { target: 'track:Double', setting: saved.id, base: await base() }, /version 9 of paw:limit, which this engine does not have/);
  await ok('tools.settings.delete', { setting: saved.id });
});

test('a key the song lacks is named, and only replaced or left out when asked', async () => {
  await edit([{ op: 'add', target: 'track:Double', tool: 'paw:comp', id: 'duck', params: { threshold_db: -40, ratio: 20, range_db: 9 }, key: { track: 'Kick' } }]);
  const saved = await save({ target: 'track:Double', tool: 'duck', name: 'Under the kick' });
  assert.deepEqual(saved.listens_to, { tracks: ['Kick'], returns: [] });
  const [row] = await find({ target: 'track:Vocal', query: 'under' }, 'other');
  assert.deepEqual(row.missing, ['Kick']);
  const args = async (keys) => ({ target: 'track:Vocal', setting: saved.id, base: await base('other'), ...(keys ? { keys } : {}) });
  await refused('tools.settings.apply', await args(), /listens to the track 'Kick', which this song does not have/, 'other');
  await refused('tools.settings.apply', await args({ Kick: 'Nobody' }), /the track 'Nobody', which this song does not have/, 'other');
  await refused('tools.settings.apply', await args({ Snare: null }), /does not listen to 'Snare'/, 'other');
  await refused('tools.settings.apply', await args({ Kick: 'Vocal' }), /would listen to itself/, 'other');
  await oneUndo(async () => apply(await args({ Kick: 'BD' }), 'other'), 'other');
  assert.deepEqual((await chain('Vocal', 'other'))[0].key, { track: 'BD' });
  const without = await apply(await args({ Kick: null }), 'other');
  assert.equal((await chain('Vocal', 'other'))[0].key, undefined);
  assert.match(without.summary.join(), /without listening to Kick/);
});

test('a locked track refuses settings and states, and can still be saved from', async () => {
  await ok('track.lock', { track: 'Vocal', locked: true });
  await refused('tools.settings.apply', { target: 'track:Vocal', setting: 'Forward voice', base: await base() }, /Vocal is locked/);
  await refused('tools.state', { target: 'track:Vocal', tool: 'lim', state: 'B', base: await base() }, /Vocal is locked/);
  assert.equal((await save({ target: 'track:Vocal', name: 'From a locked one' })).what, 'channel');
  await ok('track.lock', { track: 'Vocal', locked: false });
});

test('settings are found by folder, tag and words, renamed, replaced and set aside', async () => {
  assert.deepEqual((await find({ folder: 'voices' })).map((s) => s.name), ['Forward voice']);
  assert.deepEqual((await find({ tag: 'bright' })).map((s) => s.name), ['Forward voice']);
  assert.deepEqual((await find({ query: 'chorus' })).map((s) => s.name), ['Forward voice']);
  assert.deepEqual((await find({ tool: 'comp' })).map((s) => s.name).sort(), ['Firm', 'Under the kick']);
  const [first] = await find({ query: 'forward' });
  const one = await find({ setting: first.id });
  assert.equal(one[0].stages[0].params.bands[0].db, 7);

  await refused('tools.settings.save', { target: 'track:Vocal', name: 'Forward voice', folder: 'Voices/Lead' }, /already a setting 'Forward voice'/);
  const again = await save({ target: 'track:Vocal', name: 'Forward voice', folder: 'Voices/Lead', replace: true });
  assert.equal(again.id, first.id);
  assert.ok((await readdir(join(studio.dataDir, 'settings', '.deleted'))).some((name) => name.startsWith(first.id)), 'the replaced file is kept');

  await ok('tools.settings.rename', { setting: first.id, name: 'Chorus voice', folder: 'Mine', tags: ['wide'] });
  assert.deepEqual((await find({ folder: 'Mine' })).map((s) => [s.name, s.tags]), [['Chorus voice', ['wide']]]);
  const gone = await ok('tools.settings.delete', { setting: 'Chorus voice' });
  assert.ok(existsSync(gone.kept_at));
  assert.deepEqual(await find({ query: 'chorus voice' }), []);
  await refused('tools.settings.apply', { target: 'track:Vocal', setting: '../../config', base: await base() }, /no saved setting/);
  await refused('tools.settings.save', { target: 'track:Kick', name: 'Nothing' }, /no built-in tools to save/);
  await refused('tools.settings.save', { target: 'track:Vocal', name: 'default' }, /taken by the library/);
  await writeFile(join(studio.dataDir, 'settings', 's000000000000.json'), '{"format":1,"what":"channel","stages":[{"fx":"plugin"}]}');
  assert.deepEqual((await ok('get.tools.settings', {})).unreadable, ['user: s000000000000.json']);
});

test('a song keeps its own settings, and each kind of track has one default', async () => {
  const mine = await save({ target: 'track:Vocal', name: 'Only here', scope: 'song', role: 'lead_vocal' });
  assert.ok(existsSync(join(dirs.demo, '.pawmusic', 'settings', mine.id + '.json')));
  assert.deepEqual(await find({ query: 'only here' }, 'other'), []);
  await edit([{ op: 'add', target: 'track:Double', tool: 'paw:eq', id: 'air', params: { bands: [{ id: 'b1', type: 'high_shelf', hz: 9000, db: 3 }] } }]);
  const next = await save({ target: 'track:Double', name: 'The usual voice', role: 'lead_vocal' });
  assert.deepEqual((await find({ role: 'lead_vocal' })).map((s) => s.id), [next.id], 'the new default takes over');
  await oneUndo(() => apply({ target: 'track:Vocal', setting: 'default' }));
  assert.ok((await chain('Vocal')).some((s) => s.fx === 'paw:eq'));
  await refused('tools.settings.apply', { target: 'track:Track 4', setting: 'default', base: await base() }, /pass role/);
  await refused('tools.settings.apply', { target: 'track:Kick', setting: 'default', base: await base() }, /no default channel setting for kick/);
  await apply({ target: 'track:Track 4', setting: 'default', role: 'lead_vocal' });
});

test('a setting can be tried beside the mix first and then kept', async () => {
  await put((data) => { data.tracks['Track 4'].fx = []; });
  const was = await raw();
  const tried = await ok('tools.try', { target: 'track:Track 4', proposals: [{ name: 'Usual', why: 'Hear the saved voice setting.', ops: [{ op: 'use', setting: 'The usual voice' }] }] });
  assert.equal(await raw(), was);
  await oneUndo(() => ok('tools.keep', { proposal: tried.versions[1].proposal }));
  assert.ok((await chain('Track 4')).some((stage) => stage.fx === 'paw:eq'));
});

test('four lettered states switch a tool back and forth, each switch one Undo', async () => {
  await put((data) => { data.tracks.Double.fx = [{ fx: 'paw:comp', id: 'glue', params: { threshold_db: -30, ratio: 6 } }]; delete data.tracks.Double.automation; });
  const a = (await chain('Double'))[0];
  await oneUndo(() => state({ target: 'track:Double', tool: 'glue', state: 'B' }));
  assert.deepEqual((await chain('Double'))[0], a, 'an unused letter starts as the one just left');
  await edit([{ op: 'set', target: 'track:Double', tool: 'glue', params: { threshold_db: -10, ratio: null }, mix: 0.5 }]);
  const b = (await chain('Double'))[0];
  await oneUndo(() => state({ target: 'track:Double', tool: 'glue', state: 'A' }));
  assert.deepEqual((await chain('Double'))[0], a, 'A is exactly what it was');
  await state({ target: 'track:Double', tool: 'glue', state: 'B' });
  assert.deepEqual((await chain('Double'))[0], b);
  assert.deepEqual((await ok('get.tools')).channels['track:Double'].states, { glue: { now: 'B', kept: ['A', 'B'] } });
  await refused('tools.state', { target: 'track:Double', tool: 'glue', state: 'E', base: await base() }, /A, B, C or D/);
  await refused('tools.state', { target: 'track:Double', tool: 'glue', state: 'B', base: await base() }, /changes nothing/);
  await edit([{ op: 'remove', target: 'track:Double', tool: 'glue' }]);
  assert.equal((await song()).tracks.Double.quick_states, undefined, 'the letters go with their tool');
});

test('the channel has its own letters, and editing a return keeps them', async () => {
  const room = (data) => data.returns.room;
  await put((data) => { data.returns.room = { chain: [{ fx: 'paw:eq', id: 'r', params: { bands: [{ id: 'b1', type: 'bell', hz: 400, db: -3 }] } }], gain_db: 0 }; });
  await state({ target: 'return:room', state: 'C' });
  assert.deepEqual(room(await song()).quick_states.channel.now, 'C');
  await ok('song.returns', { returns: { room: { chain: room(await song()).chain, gain_db: -2 } } });
  assert.equal(room(await song()).quick_states.channel.now, 'C');
});
