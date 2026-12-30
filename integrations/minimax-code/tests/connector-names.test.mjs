// The engine takes track names with spaces (its dict key, its stem file). Studio and the connector must
// take them too, every tool, and a refused write must say that nothing was changed.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { browserPost, cleanup, findPython, get, makeSong, post, rawRequest, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

const row = (beat, pitch, dur = 1) => ({ beat, dur, pitch, vel: 100, ch: 0, track: 0 });

const PREPARE = String.raw`
import json, sys
from pathlib import Path
import numpy as np, soundfile as sf
root = Path(sys.argv[1]); sys.path.insert(0, sys.argv[2])
import project, midi_ops, daw
bpm = 120.0
project.init_song(root, name='Names', bpm=bpm, bars=4)
for tid, notes in (('Lead Vocal', [{'beat': 0.05, 'dur': 1, 'pitch': 60, 'vel': 100, 'ch': 0, 'track': 0}, {'beat': 2, 'dur': 1, 'pitch': 64, 'vel': 90, 'ch': 0, 'track': 0}]),
                   ('Bass Guitar', [{'beat': 0, 'dur': 2, 'pitch': 36, 'vel': 100, 'ch': 0, 'track': 0}])):
    rel = 'midi/' + tid + '.mid'
    midi_ops.from_json({'bpm': bpm, 'time_signature': [4, 4], 'unit': 'beats', 'notes': notes}, root / rel)
    project.add_track(root, track_id=tid, kind='midi', source=rel, engine={'type': 'synth', 'name': 'pluck', 'preset': None, 'params': {}})
t = np.arange(48000 * 2) / 48000.0
wave = (0.1 * np.sin(2 * np.pi * 220.0 * t)).astype(np.float32)
(root / 'takes').mkdir(exist_ok=True)
sf.write(root / 'takes' / 'drum take.wav', np.stack([wave, wave], axis=1), 48000, subtype='FLOAT')
project.add_track(root, track_id='Drum Take', kind='stem', source='takes/drum take.wav', engine={'type': 'audio'}, gain_db=-6.0, pan=0.0, fx=[], sends={},
                  provenance={'origin': 'remote', 'role': 'generate', 'engine': 'test-stub', 'prompt': 'a beat', 'seed': 3, 'license': 'CC0', 'commercial_ok': 'yes', 'job_id': 'job-1'})
daw.render_song(root, tag='studio', encode_flac=False, measure_loudness=False)
print(json.dumps({'tracks': list(project.load_song(root)['tracks'])}))
`;

async function spacedSong(tmp) {
  const dir = join(tmp, 'song');
  const answer = JSON.parse(execFileSync(findPython(), ['-B', '-c', PREPARE, dir, join(repoRoot, 'Tools')], { encoding: 'utf8', timeout: 120000, windowsHide: true }));
  assert.deepEqual(answer.tracks, ['Lead Vocal', 'Bass Guitar', 'Drum Take'], 'the engine itself keeps these names');
  const studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }] });
  const mcp = startMcp({ mcpData: studio.dataDir });
  await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  const port = Number(new URL(studio.base).port);
  const current = async () => (await get(studio.base, '/api/song?id=demo&fresh=1')).data.revision;
  const slow = async (path, body) => {
    const cookie = (await rawRequest(port, 'GET', '/dashboard', { 'sec-fetch-site': 'none', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' })).headers['set-cookie'][0].split(';')[0];
    const res = await fetch(studio.base + path, { method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json', cookie, 'sec-fetch-site': 'same-origin' }, body: JSON.stringify({ id: 'demo', expect_revision: await current(), ...body }) });
    return { status: res.status, data: await res.json() };
  };
  const window = async (path, body) => {
    const key = JSON.parse(await readFile(join(studio.dataDir, 'window.json'), 'utf8')).key;
    const res = await fetch(studio.base + path, { method: 'POST', headers: { authorization: 'Window ' + key, 'content-type': 'application/json' }, body: JSON.stringify({ id: 'demo', expect_revision: await current(), ...body }) });
    return { status: res.status, data: await res.json() };
  };
  const tool = async (name, args) => {
    const reply = await mcp.request('tools/call', { name, arguments: args });
    const text = reply.result.content[0].text;
    let data = text;
    try { data = JSON.parse(text); } catch { /* a refusal is plain text */ }
    return { error: reply.result.isError, data, code: reply.result.structuredContent?.error?.code };
  };
  const action = (name, args = {}) => tool('studio_action', { action: name, args: { id: 'demo', ...args } });
  const ok = async (name, args, note = '') => {
    const out = await action(name, args);
    assert.equal(out.error, false, name + (note ? ' (' + note + ')' : '') + ': ' + JSON.stringify(out.data));
    return out.data;
  };
  const okTool = async (name, args) => {
    const out = await tool(name, args);
    assert.equal(out.error, false, name + ': ' + JSON.stringify(out.data));
    return out.data;
  };
  return { dir, studio, mcp, slow, window, tool, action, ok, okTool };
}

test('every connector tool takes a track name with spaces, from an engine-made song', { timeout: 300000 }, async (t) => {
  const tmp = await tempDir('paw-names-');
  const s = await spacedSong(tmp);
  t.after(async () => {
    s.mcp.close?.();
    await s.studio.close();
    await cleanup(tmp);
  });
  const song = async () => (await get(s.studio.base, '/api/song?id=demo&fresh=1')).data.song;
  assert.deepEqual(Object.keys((await song()).tracks), ['Lead Vocal', 'Bass Guitar', 'Drum Take'], 'Studio reads the song as the engine saved it');

  // The Studio page and the other window, through the routes they share with the connector's studio_action.
  const gain = await s.slow('/api/track/update', { track: 'Lead Vocal', gain_db: -4, solo: true });
  assert.equal(gain.status, 200);
  assert.equal((await song()).tracks['Lead Vocal'].gain_db, -4);
  assert.equal((await song()).tracks['Lead Vocal'].solo, true);
  assert.equal((await s.window('/api/track/update', { track: 'Lead Vocal', pan: 0.25, solo: false })).status, 200);
  assert.equal((await song()).tracks['Lead Vocal'].solo, false);
  for (const [path, body] of [
    ['/api/track/fx', { track: 'Lead Vocal', fx: [{ fx: 'Gain', gain_db: -2 }] }],
    ['/api/track/sends', { track: 'Lead Vocal', sends: { room: 0.25 } }],
    ['/api/track/engine', { track: 'Lead Vocal', type: 'synth', name: 'saw' }],
    ['/api/track/engine', { track: 'Lead Vocal', type: 'synth', name: 'pluck' }],
    ['/api/midi', { track: 'Lead Vocal', notes: [row(0, 67), row(2, 69)] }],
    ['/api/abc', { track: 'Lead Vocal', abc: 'X:1\nL:1/4\nK:C\nC D E F|' }],
    ['/api/midi/ops', { track: 'Lead Vocal', op: 'quantize', args: { grid: 0.25, strength: 1 } }],
    ['/api/midi/review', { track: 'Lead Vocal', notes: [row(1, 72)], base: null }],
    ['/api/track/automation', { track: 'Lead Vocal', automation: { gain_db: [[0, -6], [4, -9]] } }],
    ['/api/song/loop', { loop: { enabled: true, start_bar: 0, end_bar: 2 } }],
    ['/api/track/add', { track: 'Backing Vox 3', synth: 'pluck' }],
    ['/api/track/remove', { track: 'Backing Vox 3' }],
    ['/api/track/lock', { track: 'Lead Vocal', locked: true }],
    ['/api/track/lock', { track: 'Lead Vocal', locked: false }],
    ['/api/command', { operation: 'project.update-track', fields: { id: 'Lead Vocal', 'gain-db': -5 } }],
  ]) {
    const res = await s.slow(path, body);
    assert.equal(res.status, 200, path + ': ' + JSON.stringify(res.data));
  }
  assert.equal((await song()).tracks['Lead Vocal'].gain_db, -5);
  for (const [path, expected] of [
    ['/api/peaks?id=demo&kind=stem&name=' + encodeURIComponent('Lead Vocal') + '&tag=studio', 200],
    ['/api/peaks?id=demo&kind=raw&name=' + encodeURIComponent('Lead Vocal'), 200],
    ['/api/peaks?id=demo&kind=raw&name=' + encodeURIComponent('Drum Take'), 200],
    ['/api/midi?id=demo&track=' + encodeURIComponent('Lead Vocal'), 200],
    ['/api/abc?id=demo&track=' + encodeURIComponent('Lead Vocal'), 200],
    ['/api/take?id=demo&track=' + encodeURIComponent('Drum Take'), 200],
    ['/api/track/automation?id=demo&track=' + encodeURIComponent('Lead Vocal'), 200],
    ['/api/audio?id=demo&kind=stem&name=' + encodeURIComponent('Lead Vocal') + '&tag=studio', 200],
    ['/api/analyze?id=demo&kind=stem&name=' + encodeURIComponent('Lead Vocal') + '&tag=studio', 200],
    ['/api/analyze?id=demo&kind=raw&name=' + encodeURIComponent('Lead Vocal'), 200],
  ]) {
    const res = await get(s.studio.base, path);
    assert.equal(res.status, expected, path + ': ' + JSON.stringify(res.data));
  }
  const rawList = (await get(s.studio.base, '/api/raw?id=demo&tag=studio')).data;
  const rawFile = rawList.tracks['Lead Vocal'].raw;
  assert.match(rawFile, /^Lead Vocal_[0-9a-f]{16}\.wav$/);
  const { token } = JSON.parse(await readFile(join(s.studio.dataDir, 'session.json'), 'utf8'));
  for (const path of [
    '/api/audio?id=demo&kind=stem&name=' + encodeURIComponent('Lead Vocal') + '&tag=studio',
    '/api/audio?id=demo&kind=raw&name=' + encodeURIComponent('Lead Vocal') + '&tag=studio',
    '/api/audio?id=demo&kind=raw&name=' + encodeURIComponent('Lead Vocal') + '&tag=studio&file=' + encodeURIComponent(rawFile),
  ]) {
    const res = await fetch(s.studio.base + path, { headers: { authorization: 'Bearer ' + token, range: 'bytes=0-99' } });
    assert.equal(res.status, 206, path + ': Live streaming names the cached piece by its file');
  }

  // Connector MCP tools that name a track.
  const notes = [row(0, 62), row(2, 65)];
  assert.ok((await s.okTool('studio_write_midi', { songId: 'demo', track: 'Lead Vocal', notes })).inspect);
  assert.ok((await s.okTool('studio_add_track', { songId: 'demo', track: 'Backing Vox 2', synth: 'pluck' })).track);
  assert.ok((await s.okTool('studio_set_engine', { songId: 'demo', track: 'Lead Vocal', type: 'synth', name: 'saw' })).track);
  assert.ok((await s.okTool('studio_set_fx', { songId: 'demo', track: 'Lead Vocal', fx: [{ fx: 'Gain', gain_db: -3 }] })).track);
  assert.ok((await s.okTool('studio_set_sends', { songId: 'demo', track: 'Lead Vocal', sends: { hall: 0.1 } })).track);
  assert.ok((await s.okTool('studio_analyze', { songId: 'demo', kind: 'raw', name: 'Lead Vocal' })).loudness, 'studio_analyze raw');
  assert.ok((await s.okTool('studio_analyze', { songId: 'demo', kind: 'stem', name: 'Lead Vocal', tag: 'studio' })).loudness, 'studio_analyze stem');
  const abc = await s.okTool('studio_abc_read', { songId: 'demo', track: 'Lead Vocal' });
  assert.ok((await s.okTool('studio_abc_write', { songId: 'demo', track: 'Lead Vocal', abc: abc.abc })).inspect);
  const auto = await s.okTool('studio_get_automation', { songId: 'demo', track: 'Lead Vocal' });
  assert.ok((await s.okTool('studio_set_automation', { songId: 'demo', track: 'Lead Vocal', automation: auto.automation || { gain_db: [[0, -6], [4, -9]] } })).track);
  assert.ok((await s.okTool('studio_midi_ops', { songId: 'demo', track: 'Lead Vocal', op: 'transpose', args: { semitones: 1 } })).notes);

  // Connector studio_action names a track in its arguments and its target.
  const peaks = await s.ok('get.peaks', { kind: 'raw', name: 'Lead Vocal' });
  assert.ok(Array.isArray(peaks.peaks) || Array.isArray(peaks.lanes) || typeof peaks === 'object');
  await s.ok('get.peaks', { kind: 'stem', name: 'Lead Vocal', tag: 'studio' });
  const midi = await s.ok('get.midi', { track: 'Lead Vocal' });
  assert.equal(midi.track, 'Lead Vocal');
  assert.ok(midi.to_json, 'get.midi reads the track');
  assert.ok((await s.ok('get.abc', { track: 'Lead Vocal' })).abc);
  assert.equal((await s.ok('get.take', { track: 'Drum Take' })).recipe.prompt, 'a beat');
  assert.ok((await s.ok('get.analyze', { kind: 'stem', name: 'Lead Vocal', tag: 'studio' })).loudness);
  const file = await s.ok('get.audio', { kind: 'raw', name: 'Lead Vocal', tag: 'studio' });
  assert.ok(file.path, 'get.audio returns the cached file');
  const journal = await s.ok('get.journal', { track: 'Lead Vocal' });
  assert.ok(Array.isArray(journal.entries) && journal.entries.some((entry) => entry.target === 'Lead Vocal'), 'get.journal filters by the spaced name');
  await s.ok('track.update', { track: 'Lead Vocal', gain_db: -7, solo: true });
  await s.ok('track.update', { track: 'Lead Vocal', solo: false });
  await s.ok('track.fx', { track: 'Lead Vocal', fx: [{ fx: 'Gain', gain_db: -1 }] });
  await s.ok('track.sends', { track: 'Lead Vocal', sends: { room: 0.2 } });
  await s.ok('track.engine', { track: 'Lead Vocal', type: 'synth', name: 'pluck' });
  await s.ok('midi', { track: 'Lead Vocal', notes });
  await s.ok('midi.ops', { track: 'Lead Vocal', op: 'quantize', args: { grid: 0.25, strength: 1 } });
  await s.ok('midi.ops', { track: 'Lead Vocal', op: 'merge', args: { tracks: ['Bass Guitar'] } });
  await s.ok('midi.review', { track: 'Lead Vocal', notes: [row(2, 70)], base: null });
  await s.ok('track.automation', { track: 'Lead Vocal', automation: { gain_db: [[0, -6], [4, -9]] } });
  await s.ok('track.lock', { track: 'Lead Vocal', locked: true });
  await s.ok('track.lock', { track: 'Lead Vocal', locked: false });
  await s.ok('track.add', { track: 'Backing Vox 4', synth: 'pluck' });
  await s.ok('track.remove', { track: 'Backing Vox 4' });
  const tools = await s.ok('get.tools');
  const edited = await s.ok('tools.edit', { base: tools.base, ops: [{ op: 'channel', target: 'track:Lead Vocal', gain_db: -8 }] });
  assert.ok(edited.targets.includes('track:Lead Vocal'));
  const heard = await s.ok('get.tools.measure', { target: 'track:Lead Vocal', start_bar: 1, end_bar: 2 });
  assert.equal(heard.target, 'track:Lead Vocal');
  const snapshot = await s.ok('versions.snapshot', { tracks: ['Lead Vocal'], message: 'spaced names' });
  assert.ok(snapshot.ref);
  const prepared = await s.ok('versions.prepare', { ref: 'current', tracks: ['Lead Vocal'], context: 'solo' });
  assert.ok(prepared.audio || prepared.partial !== undefined);
  const restored = await s.ok('versions.restore', { ref: snapshot.ref, tracks: ['Lead Vocal'] });
  assert.equal(restored.restored[0].track, 'Lead Vocal');
  const command = await s.ok('command', { operation: 'project.update-track', fields: { id: 'Lead Vocal', 'gain-db': -9 } });
  assert.equal(command.result.id, 'Lead Vocal');
  assert.equal(command.result.gain_db, -9);
  await s.ok('abc', { track: 'Lead Vocal', abc: 'X:1\nL:1/4\nK:C\nC D E F|' });
  const files = await s.ok('get.audio', { kind: 'stem', name: 'Lead Vocal', tag: 'studio' });
  assert.ok(files.path, 'get.audio returns a stem file');
  const suggestion = await s.ok('tools.suggest', { kind: 'rider', target: 'track:Lead Vocal' });
  assert.ok(suggestion.suggestion || suggestion.proposal || suggestion.changes || suggestion, 'tools.suggest takes the spaced target');
  // generate names its track before it asks for a worker: with none running, that is the refusal, not the name.
  const generated = await s.action('generate', { track: 'Model Take', role: 'generate', engine: 'test-stub', prompt: 'a beat', where: 'local' });
  assert.equal(generated.code, 'worker_stopped', JSON.stringify(generated));
});

test('a solo that fails says nothing was changed and nothing is undoable for it', { timeout: 120000 }, async (t) => {
  const tmp = await tempDir('paw-solo-fail-');
  const dir = join(tmp, 'song');
  await makeSong({ python: findPython(), root: dir, bars: 8, tracks: [
    { id: 'keys', notes: [row(0, 60)] },
    { id: 'locked', notes: [row(0, 64)] },
  ] });
  const studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }] });
  const mcp = startMcp({ mcpData: studio.dataDir });
  await mcp.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
  t.after(async () => {
    mcp.close?.();
    await studio.close();
    await cleanup(tmp);
  });
  const tool = async (name, args) => {
    const reply = await mcp.request('tools/call', { name, arguments: args });
    const text = reply.result.content[0].text;
    let data = text;
    try { data = JSON.parse(text); } catch { /* plain refusal text */ }
    return { error: reply.result.isError, data, text };
  };
  const action = (name, args = {}) => tool('studio_action', { action: name, args: { id: 'demo', ...args } });
  const journal = async () => (await get(studio.base, '/api/journal?id=demo')).data.entries;
  const bytes = () => readFile(join(dir, 'song.json'), 'utf8');
  const nextUndo = async () => (await tool('studio_journal', { songId: 'demo' })).data.next_undo;

  assert.equal((await post(studio.base, '/api/track/lock', { id: 'demo', track: 'locked', locked: true })).status, 200);
  const earlier = await action('track.update', { track: 'keys', gain_db: -4 });
  assert.equal(earlier.error, false, JSON.stringify(earlier.data));
  const before = await bytes();
  const rows = await journal();
  assert.equal(await nextUndo(), 'Set keys gain -4 dB');

  const failed = [
    ['locked track', () => action('track.update', { track: 'locked', solo: true }), /locked/],
    ['bad track name', () => action('track.update', { track: 'bad/name', solo: true }), /Invalid track name/],
    ['unknown track', () => action('track.update', { track: 'Nobody', solo: true }), /not in this song/],
    ['bad solo value', () => action('track.update', { track: 'keys', solo: 'yes' }), /true or false/],
    ['locked through tools.edit', async () => {
      const base = (await action('get.tools')).data.base;
      return action('tools.edit', { base, ops: [{ op: 'channel', target: 'track:locked', solo: true }] });
    }, /locked/],
  ];
  for (const [label, run, why] of failed) {
    const res = await run();
    assert.equal(res.error, true, label);
    assert.match(res.text, why, label);
    assert.match(res.text, /Nothing was changed/, label + ': ' + res.text);
    assert.match(res.text, /nothing to undo/, label + ': ' + res.text);
    assert.equal(await bytes(), before, label + ': the song is untouched');
    assert.deepEqual((await journal()).map((entry) => entry.seq), rows.map((entry) => entry.seq), label + ': no journal row');
    assert.equal(await nextUndo(), 'Set keys gain -4 dB', label + ': next undo is unchanged');
  }
  const undone = await action('undo');
  assert.equal(undone.error, false, JSON.stringify(undone.data));
  assert.equal(undone.data.undid, 'Set keys gain -4 dB', 'Undo takes back the earlier change, not a failed solo');
  assert.equal(JSON.parse(await bytes()).tracks.keys.gain_db, 0);
  assert.equal(JSON.parse(await bytes()).tracks.locked.solo, false);
});

test('a track name the engine cannot hold as one file name is refused with the rule', async (t) => {
  const tmp = await tempDir('paw-names-bad-');
  const dir = join(tmp, 'song');
  await makeSong({ python: findPython(), root: dir, bars: 4, tracks: [{ id: 'keys', notes: [row(0, 60)] }] });
  const studio = await startStudio({ dataDir: join(tmp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir }] });
  t.after(async () => { await studio.close(); await cleanup(tmp); });
  for (const name of ['bad/name', 'bad\\name', 'a:b', 'star*', 'dot.', ' lead', 'trail ', '.hidden', '..', 'a..b', 'CON', 'com1', 'x'.repeat(81), '']) {
    const write = await post(studio.base, '/api/track/update', { id: 'demo', track: name, gain_db: -1 });
    assert.equal(write.status, 400, JSON.stringify(name));
    assert.equal(write.data.error.code, 'invalid_name', JSON.stringify(name));
    assert.match(write.data.error.message, /Invalid track name\. .*without/, JSON.stringify(name));
    assert.match(write.data.error.message, /Nothing was changed, so there is nothing to undo/, JSON.stringify(name));
    const read = await get(studio.base, '/api/midi?id=demo&track=' + encodeURIComponent(name));
    assert.equal(read.status, 400, JSON.stringify(name));
    assert.equal(read.data.error.code, 'invalid_name', JSON.stringify(name));
    assert.match(read.data.error.message, /without/, JSON.stringify(name));
  }
  const peaks = await get(studio.base, '/api/peaks?id=demo&kind=stem&name=' + encodeURIComponent('bad/name') + '&tag=studio');
  assert.equal(peaks.status, 400);
  assert.match(peaks.data.error.message, /without/);
});

// The rule is written twice, for the service and for the helper; each case goes through both.
const REFUSED = {
  'a path outside the song folder': ['..', '../up', '..\\up', 'a/../../b', '/etc/x', 'C:\\x', 'sub/name', 'sub\\name', 'a..b', '.hidden'],
  'an option to a program': ['-rf', '--output=x', '-', '- lead'],
  'a trailing dot or space': ['dot.', 'trail ', 'both. ', ' lead', 'tab\t'],
  'a Windows device name': ['CON', 'con', 'Con.wav', 'CON .wav', 'PRN', 'AUX', 'NUL', 'nul.mid', 'COM0', 'com1', 'COM9', 'LPT1', 'lpt9', 'COM¹', 'LPT³', 'CONIN$', 'conout$'],
  'a colon': ['a:b', 'CON:', 'take:stream', 'C:'],
  'other characters Windows refuses, or none': ['star*', 'what?', 'say "x"', '<in>', 'a|b', 'line\nbreak', 'nul\u0000byte', 'x'.repeat(81), ''],
};
const TAKEN = ['Lead Vocal', 'Drum Take', 'Vox (double) 2', 'Hi-Hat', 'Kick_01', 'v1.2 final', 'Consolidated', 'COM10', 'Nullable', 'Gesang Höhe', 'x'.repeat(80)];

test('the name rule refuses a path, an option, a trailing dot or space, a device name and a colon, in both places', async () => {
  const { isName } = await import(pathToFileURL(join(repoRoot, 'integrations/minimax-code/miniapp/node/lib.mjs')).href);
  const names = [...Object.values(REFUSED).flat(), ...TAKEN];
  const script = [
    'import json, os, sys',
    'sys.path.insert(0, sys.argv[1])',
    // The helper points stdout at stderr on import, so the answer goes to a copy taken first.
    'out = os.fdopen(os.dup(1), "w")',
    'import pawmusic_helper as h',
    'def takes(name):',
    '    try:',
    '        h._track(name)',
    '        return True',
    '    except h.BridgeError:',
    '        return False',
    'out.write(json.dumps([takes(n) for n in json.loads(sys.stdin.read())]))',
  ].join('\n');
  const helper = JSON.parse(execFileSync(findPython(), ['-B', '-c', script, join(repoRoot, 'integrations/minimax-code/miniapp/node')], { input: JSON.stringify(names), encoding: 'utf8', timeout: 60000, windowsHide: true }));
  const expected = (name) => TAKEN.includes(name);
  for (const [i, name] of names.entries()) {
    assert.equal(isName(name), expected(name), 'service: ' + JSON.stringify(name));
    assert.equal(helper[i], expected(name), 'helper: ' + JSON.stringify(name));
  }
});
