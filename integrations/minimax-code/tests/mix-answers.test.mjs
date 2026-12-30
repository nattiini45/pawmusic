// What an agent reads back and how it asks: short answers, a file instead of base64, one bar numbering,
// the key and multiband shapes, history that names what it undid, and three masters from one call.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { cleanup, findPython, makeSong, pluginRoot, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

const python = findPython();
const NAMES = ['Kick', 'Snare', 'Clap', 'Hats', 'Shaker', 'Conga', 'Crash', 'Bass', 'Keys', 'Pad', 'Strings', 'Pluck', 'Vocal', 'Backing', 'Riser', 'Impact'];
let temp, dir, studio, mcp;

const text = (reply) => reply.result.content[0].text;
const raw = (name, args) => mcp.request('tools/call', { name, arguments: args });
async function tool(name, args = {}) {
  const reply = await raw(name, { songId: 'demo', ...args });
  assert.equal(reply.result.isError, false, name + ': ' + text(reply));
  return JSON.parse(text(reply));
}
async function ok(action, args = {}) {
  const reply = await raw('studio_action', { action, args: { id: 'demo', ...args } });
  assert.equal(reply.result.isError, false, action + ': ' + text(reply));
  return JSON.parse(text(reply));
}
async function refused(action, args, pattern) {
  const reply = await raw('studio_action', { action, args: { id: 'demo', ...args } });
  assert.equal(reply.result.isError, true, action + ' was accepted: ' + text(reply).slice(0, 300));
  assert.match(text(reply), pattern);
}
const song = async () => JSON.parse(await readFile(join(dir, 'song.json'), 'utf8'));
const bytes = () => readFile(join(dir, 'song.json'), 'utf8');
const base = async () => (await ok('get.tools')).base;
const channelCount = async () => NAMES.length + Object.keys((await song()).returns || {}).length + 1;
const stageOf = async (track, id) => (await song()).tracks[track].fx.find((stage) => stage.id === id);
const edit = async (ops) => ok('tools.edit', { base: await base(), ops });

before(async () => {
  temp = await tempDir('paw-answers-');
  dir = join(temp, 'song');
  const tracks = NAMES.map((id, i) => ({
    id,
    engine: { type: 'synth', name: id === 'Kick' || id === 'Bass' ? 'sub_bass' : 'pluck', preset: null, params: {} },
    notes: [0, 1, 2, 3].map((beat) => ({ beat: beat * 2, dur: 1, pitch: id === 'Kick' || id === 'Bass' ? 33 : 52 + i, vel: 100 })),
  }));
  await makeSong({ python, root: dir, name: 'Synthetic Harbour', bars: 4, tracks });
  studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }], python });
  mcp = startMcp({ mcpData: studio.dataDir });
});

after(async () => {
  mcp?.close();
  if (studio) await studio.close();
  if (temp) await cleanup(temp);
});

test('get.tools is short by default, even with tools on every track, and everything is one argument away', async () => {
  const bands = [1, 2, 3, 4, 5, 6].map((n) => ({ id: 'b' + n, type: 'bell', hz: 100 * n * n, db: -2, q: 1.2 }));
  await edit(NAMES.map((name) => ({ op: 'add', target: 'track:' + name, tool: 'paw:eq', params: { bands } })));
  await edit([{ op: 'automate', target: 'track:Keys', param: 'gain_db', points: [[0, -3], [2.5, -6]] }]);
  const short = await raw('studio_action', { action: 'get.tools', args: { id: 'demo' } });
  assert.ok(text(short).length < 8000, 'short answer is ' + text(short).length);
  const read = JSON.parse(text(short));
  assert.equal(Object.keys(read.channels).length, await channelCount());
  for (const name of NAMES) assert.match(read.channels['track:' + name].base, /^[0-9a-f]{12}$/);
  assert.ok(read.tools.some((item) => item.kind === 'paw:eq' && item.about && !item.controls));
  assert.ok(read.ops.add && read.more);
  // One tool in detail, one channel in detail, and the whole answer.
  const eq = await ok('get.tools', { kind: 'paw:eq' });
  assert.ok(eq.tools.length === 1 && eq.tools[0].groups[0].controls.some((control) => control.name === 'hz' && control.max > control.min));
  const keys = await ok('get.tools', { target: 'track:Keys' });
  assert.equal(keys.channels['track:Keys'].fx[0].params.bands.length, 6);
  assert.deepEqual(keys.channels['track:Keys'].automation.gain_db, [{ bar: 1, beat: 1, value: -3 }, { bar: 3, beat: 3, value: -6 }]);
  const full = await ok('get.tools', { detail: true });
  assert.ok(JSON.stringify(full).length > 40000 && full.tools.every((item) => item.controls));
  await ok('undo');
  await ok('undo');
});

test('a key may be a track name, and a shape that is not understood shows one that is', async () => {
  const was = await bytes();
  for (const key of ['Kick', 'track:Kick', ['Kick'], { track: 'track:Kick' }, { track: 'Kick' }]) {
    await edit([{ op: 'add', target: 'track:Pad', tool: 'paw:comp', id: 'duck', key }]);
    assert.deepEqual((await stageOf('Pad', 'duck')).key, { track: 'Kick' }, JSON.stringify(key));
    await ok('undo');
  }
  await edit([{ op: 'add', target: 'track:Pad', tool: 'paw:multiband', id: 'mb', params: { bands: [{ id: 'low', key: 'Kick' }, { id: 'high', ratio: 1 }] } }]);
  assert.deepEqual((await stageOf('Pad', 'mb')).params.bands[0].key, { track: 'Kick' });
  await ok('undo');
  await refused('tools.edit', { base: await base(), ops: [{ op: 'add', target: 'track:Pad', tool: 'paw:comp', key: 'Kik' }] }, /no track or return 'Kik'.*"track": "kick"/);
  await refused('tools.edit', { base: await base(), ops: [{ op: 'add', target: 'track:Pad', tool: 'paw:comp', key: { name: 'Kick' } }] }, /\{"track": "kick"\}/);
  assert.equal(await bytes(), was);
});

test('a split with no band above it is refused, and a multiband left with one band says so', async () => {
  const was = await bytes();
  const low = { id: 'low', threshold_db: -35, ratio: 4 };
  await refused('tools.edit', { base: await base(), ops: [{ op: 'add', target: 'track:Keys', tool: 'paw:multiband', params: { split1_hz: 200, bands: [low] } }] },
    /split1_hz.*1 band\(s\).*full range.*ratio 1/);
  assert.equal(await bytes(), was);
  const two = await edit([{ op: 'add', target: 'track:Keys', tool: 'paw:multiband', id: 'mb', params: { split1_hz: 200, bands: [low, { id: 'high', ratio: 1 }] } }]);
  assert.ok(!two.summary.join(' ').includes('whole range'), two.summary.join(' '));
  const one = await edit([{ op: 'set', target: 'track:Keys', tool: 'mb', params: { bands: [{ id: 'high', remove: true }] } }]);
  assert.match(one.summary.join(' '), /split1_hz dropped.*one band.*whole range/);
  assert.equal((await stageOf('Keys', 'mb')).params.split1_hz, undefined);
  await ok('undo');
  await ok('undo');
});

test('bars are numbered from 1 everywhere, and the older positions from 0 still work', async () => {
  const numbered = await ok('get.tools.measure', { target: 'track:Keys', bars: [2, 3] });
  const older = await ok('get.tools.measure', { target: 'track:Keys', start_bar: 1, end_bar: 3 });
  assert.deepEqual(numbered.passage, { bars: [2, 3] });
  assert.deepEqual(older.passage, { bars: [2, 3] });
  assert.equal(numbered.after.level.integrated_lufs, older.after.level.integrated_lufs);
  await refused('get.tools.measure', { bars: [2, 3], start_bar: 1 }, /bars or start_bar/);
  await refused('get.tools.measure', { bars: [0, 2] }, /from 1 to 4/);
  await edit([{ op: 'automate', target: 'track:Keys', param: 'gain_db', points: [{ bar: 2, value: -3 }, { bar: 3, beat: 3, value: -6 }] }]);
  assert.deepEqual((await song()).tracks.Keys.automation.gain_db, [[1, -3], [2.5, -6]]);
  const lane = await tool('studio_get_automation', { track: 'Keys' });
  assert.deepEqual(lane.automation.gain_db, [{ bar: 2, beat: 1, value: -3 }, { bar: 3, beat: 3, value: -6 }]);
  // What was read can be written back as it is.
  await tool('studio_set_automation', { track: 'Keys', automation: lane.automation });
  assert.deepEqual((await song()).tracks.Keys.automation.gain_db, [[1, -3], [2.5, -6]]);
  await tool('studio_sections', { sections: [{ id: 'verse', name: 'Verse', bars: [1, 2] }, { id: 'drop', name: 'Drop', start_bar: 2, end_bar: 4 }] });
  assert.deepEqual((await song()).sections.map((item) => [item.start_bar, item.end_bar]), [[0, 2], [2, 4]]);
  assert.deepEqual((await tool('studio_sections')).sections.map((item) => item.bars), [[1, 2], [3, 4]]);
});

test('one call measures every channel', async () => {
  const all = await ok('get.tools.measure', { target: 'all' });
  assert.equal(Object.keys(all.channels).length + all.not_heard.length, await channelCount());
  const one = await ok('get.tools.measure', { target: 'track:Bass', compare: 'none' });
  assert.equal(all.channels['track:Bass'].integrated_lufs, one.after.level.integrated_lufs);
  assert.ok(Number.isFinite(all.channels.master.true_peak_dbtp) && JSON.stringify(all).length < 8000);
});

test('history names what an Undo took back, what the next one would, and why each channel moved', async () => {
  // Levels move only what is clearly out of place, so two faders are put far out first.
  await edit([{ op: 'channel', target: 'track:Pad', gain_db: 12 }, { op: 'channel', target: 'track:Strings', gain_db: 12 }]);
  await tool('studio_set_master', { master: { gain_db: -1 } });
  const suggestion = await ok('tools.suggest', { kind: 'levels', first: true });
  assert.ok(suggestion.moves.length >= 2, JSON.stringify(suggestion.moves));
  const moved = suggestion.moves[0];
  await ok('tools.keep', { proposal: suggestion.proposal });
  const journal = await tool('studio_journal');
  const kept = journal.entries.at(-1);
  assert.equal(kept.reasons['track:' + moved.track], moved.reason);
  assert.equal(journal.next_undo, (await tool('studio_journal', { detail: true })).entries.at(-1).text);
  const channel = await tool('studio_journal', { track: moved.track });
  assert.deepEqual(Object.keys(channel.entries.at(-1).reasons), ['track:' + moved.track]);

  const undone = await tool('studio_undo');
  assert.equal(undone.undid, journal.next_undo);
  assert.match(undone.next_undo, /^Changed master settings/);
  assert.equal(undone.state.song, undefined, 'the whole song is not sent back');
  assert.match((await tool('studio_journal')).entries.at(-1).text, /^Undid: Suggested levels/);
  const redone = await tool('studio_redo');
  assert.equal(redone.redid, journal.next_undo);
  assert.equal((await ok('undo')).undid, journal.next_undo, 'the Studio route says the same');

  // An edit that left no journal row is described by what differs.
  execFileSync(python, ['-B', '-c', 'import sys\nfrom pathlib import Path\nsys.path.insert(0, sys.argv[2])\nimport project\ns = project.load_song(Path(sys.argv[1]))\ns["tracks"]["Hats"]["pan"] = 0.5\nproject.save_song(Path(sys.argv[1]), s)', dir, join(repoRoot, 'Tools')], { env: { ...process.env, PAWMUSIC_ACTOR: '{"kind":"agent"}' } });
  assert.equal((await tool('studio_undo')).undid, 'Hats pan');
});

test('three named masters come from one call as files that stay, and the song is left alone', async () => {
  // A master fader that is not at 0 still ends up at the asked loudness.
  await tool('studio_set_master', { master: { gain_db: -2 } });
  const was = await bytes();
  const made = await ok('tools.masters', { names: ['Open', 'Warm Tape', 'Punch'], target_lufs: -16 });
  assert.equal(await bytes(), was);
  assert.deepEqual(made.masters.map((item) => item.tag), ['master-open', 'master-warm-tape', 'master-punch']);
  const lengths = [];
  for (const item of made.masters) {
    assert.ok((await stat(item.path)).size > 100000, item.path);
    assert.ok(Math.abs(item.integrated_lufs + 16) < 0.6, item.name + ' is at ' + item.integrated_lufs);
    assert.ok(item.true_peak_dbtp <= -0.9, item.name + ' peaks at ' + item.true_peak_dbtp);
    lengths.push(item.seconds);
  }
  // As long as a render of the song, with its tail.
  const job = await tool('studio_render', { tag: 'plain' });
  let jobs;
  for (;;) {
    jobs = await tool('studio_jobs');
    if (jobs.jobs.find((item) => item.id === job.id).status !== 'running') break;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  const receipt = jobs.jobs.find((item) => item.id === job.id).result.receipt;
  assert.deepEqual(lengths, [receipt.seconds, receipt.seconds, receipt.seconds]);
  assert.ok(JSON.stringify(jobs).length < 8000 && receipt.track_stats === undefined);
  assert.ok((await tool('studio_jobs', { jobId: job.id })).jobs[0].result.receipt.track_stats, 'one job in full');

  const first = await stat(made.masters[0].path);
  const again = await ok('tools.masters', { names: ['Open', 'Warm Tape', 'Punch'], target_lufs: -16 });
  assert.deepEqual(again.masters.map((item) => item.tag), ['master-open-2', 'master-warm-tape-2', 'master-punch-2']);
  assert.equal((await stat(made.masters[0].path)).mtimeMs, first.mtimeMs, 'the first files stay');
  await ok('tools.keep', { proposal: made.masters[1].proposal });
  assert.ok((await song()).master.fx.length > 0);
  await ok('undo');
});

test('audio comes as a file and a snapshot without its waveforms', async () => {
  const reply = await raw('studio_action', { action: 'get.audio', args: { id: 'demo', tag: 'master-open', kind: 'master', name: 'master' } });
  assert.equal(reply.result.isError, false, text(reply));
  const audio = JSON.parse(text(reply));
  assert.ok(text(reply).length < 1000 && !audio.base64);
  assert.equal(audio.bytes, (await stat(audio.path)).size);
  assert.equal((await readFile(audio.path)).toString('ascii', 0, 4), 'RIFF');
  const piece = await ok('get.audio', { tag: 'master-open', kind: 'master', name: 'master', offset: 0 });
  assert.equal(Buffer.from(piece.base64, 'base64').toString('ascii', 0, 4), 'RIFF');
  await refused('get.audio', { tag: '../..', kind: 'master', name: 'master' }, /Invalid tag/);
  // Another route's own data argument still arrives.
  assert.ok('lanes' in await ok('levels', { data: await song(), stems: [] }));
  const saved = await raw('studio_snapshot', { songId: 'demo', message: 'Before the mix' });
  assert.equal(saved.result.isError, false, text(saved));
  assert.ok(text(saved).length < 8000 && JSON.parse(text(saved)).commit && !text(saved).includes('"peaks"'), text(saved).slice(0, 400));
});

test('the catalogue still reads without the sound core, and says what to install', async () => {
  const script = [
    'import json, sys',
    'sys.modules["wasmtime"] = None',
    'sys.path.insert(0, sys.argv[1])',
    'import pawmusic_helper as helper',
    'print(json.dumps(helper.COMMANDS["tools_describe"]({"engine": sys.argv[2], "song": sys.argv[3]})), file=helper.PROTOCOL_OUT, flush=True)',
  ].join('\n');
  const out = JSON.parse(execFileSync(python, ['-B', '-c', script, join(pluginRoot, 'miniapp', 'node'), repoRoot, dir], { encoding: 'utf8', maxBuffer: 1 << 24 }));
  assert.match(out.needs, /wasmtime.*pip install -r requirements\.txt/);
  assert.ok(out.tools.length > 5 && out.channels['track:Kick'].base);
});

test('clipping is listed once for each place', async () => {
  const script = [
    'import json, sys, numpy as np',
    'sys.path.insert(0, sys.argv[1])',
    'import mix_analysis as a',
    'audio = np.zeros((a.RATE * 8, 2))',
    'for second in (1, 3, 5): audio[a.RATE * second:a.RATE * second + 400] = 1.0',
    'print(json.dumps(a.events(audio, 0, 2.0, 4.0)["clipping"]))',
  ].join('\n');
  const found = JSON.parse(execFileSync(python, ['-B', '-c', script, join(pluginRoot, 'miniapp', 'node')], { encoding: 'utf8' }));
  assert.deepEqual(found, { samples: 1200, places: 3, at: [{ bar: 1, beat: 3 }, { bar: 2, beat: 3 }, { bar: 3, beat: 3 }] });
});

test('a suggestion that names problems keeps each track\'s reason, like one that names moves', () => {
  const code = 'import importlib.util,json,sys\n'
    + 'spec=importlib.util.spec_from_file_location("mix_tools",sys.argv[1]);module=importlib.util.module_from_spec(spec);spec.loader.exec_module(module)\n'
    + 'print(json.dumps(module.track_reasons(json.loads(sys.argv[2]))))';
  const given = { problems: [{ track: 'Bass', reason: 'Too wide below 160 Hz.' }, { track: 'Vocal', reason: 'Buried in the chorus.' }] };
  const out = JSON.parse(execFileSync(python, ['-c', code, join(pluginRoot, 'miniapp', 'node', 'mix_tools.py'), JSON.stringify(given)], { encoding: 'utf8' }));
  assert.deepEqual(out, { 'track:Bass': 'Too wide below 160 Hz.', 'track:Vocal': 'Buried in the chorus.' });
});
