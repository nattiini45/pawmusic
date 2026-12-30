// No call drops an argument it does not know: it is refused, naming the accepted ones. Bars an agent
// gives count from 1.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { endpoint } from '../miniapp/client/actions.mjs';
import { cleanup, findPython, get, makeSong, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

const BARS = 16;
// One note on every beat, off the grid by a sixteenth of a beat, so quantizing shows.
const notes = (pitch) => Array.from({ length: BARS * 4 }, (_, i) => ({ start_beat: i + 0.0625, dur_beat: 0.5, pitch, velocity: 90, channel: 0 }));

async function withStudio(run) {
  const temp = await tempDir('paw-args-');
  const root = join(temp, 'song');
  const python = findPython();
  let studio, mcp;
  try {
    await makeSong({ python, root, bars: BARS, tracks: [
      { id: 'keys', notes: notes(60), engine: { type: 'synth', name: 'pluck', preset: null, params: {} } },
    ] });
    studio = await startStudio({ dataDir: join(temp, 'data'), engine: repoRoot, songs: [{ id: 'demo', dir: root }], python });
    mcp = startMcp({ mcpData: studio.dataDir });
    const call = async (name, args) => {
      const reply = await mcp.request('tools/call', { name, arguments: args });
      return { error: reply.result.isError, text: reply.result.content[0].text };
    };
    const ok = async (name, args) => {
      const reply = await call(name, args);
      assert.equal(reply.error, false, name + ': ' + reply.text);
      return JSON.parse(reply.text);
    };
    const refused = async (name, args, ...words) => {
      const before = await readFile(join(root, 'song.json'), 'utf8') + await readFile(join(root, 'midi', 'keys.mid'), 'base64');
      const reply = await call(name, args);
      assert.equal(reply.error, true, name + ' ' + JSON.stringify(args) + ' was accepted: ' + reply.text.slice(0, 200));
      for (const word of words) assert.match(reply.text, word);
      const after = await readFile(join(root, 'song.json'), 'utf8') + await readFile(join(root, 'midi', 'keys.mid'), 'base64');
      assert.equal(after, before, name + ' changed the song although it was refused');
    };
    const read = async () => (await get(studio.base, '/api/midi?id=demo&track=keys&fresh=1')).data.to_json.notes;
    await run({ call, ok, refused, read, studio, root });
  } finally {
    await mcp?.close?.();
    await studio?.close();
    await cleanup(temp);
  }
}

test('studio_action refuses an argument its action does not take, and names the ones it does', async () => {
  await withStudio(async ({ refused }) => {
    await refused('studio_action', { action: 'track.update', args: { id: 'demo', track: 'keys', gain_db: -9, volume_db: -40 } }, /volume_db/, /gain_db/, /Nothing was run/);
    await refused('studio_action', { action: 'get.midi', args: { id: 'demo', track: 'keys', from_bar: 9 } }, /from_bar/, /track/);
    await refused('studio_action', { action: 'get.song', args: { id: 'demo', track: 'keys' } }, /track/);
    await refused('studio_action', { action: 'track.update', args: { id: 'demo', track: 'keys', track_engine: { type: 'synth', name: 'pad', params: { cutoff: 1 } } } }, /params/);
    await refused('studio_action', { action: 'command', args: { id: 'demo', operation: 'midi.inspect', fields: { inptu: 'midi/keys.mid' } } }, /inptu/, /input/);
    await refused('studio_action', { action: 'midi', args: { id: 'demo', track: 'keys', notes: [], startBeat: 0 } }, /startBeat outside live/);
  });
});

test('a direct tool refuses what its own schema does not list', async () => {
  await withStudio(async ({ refused, ok }) => {
    await refused('studio_set_sends', { songId: 'demo', track: 'keys', sends: { room: -9 }, bus: 'x' }, /bus/, /sends/);
    await refused('studio_render', { songId: 'demo', bar: [1, 2] }, /\bbar\b/, /bars/);
    await refused('studio_measure', { songId: 'demo', track: 'keys' }, /track/);
    await refused('studio_write_midi', { songId: 'demo', track: 'keys', notes: [{ beat: 0, dur: 1, pitch: 60, vel: 90, velocity: 100 }] }, /velocity/);
    await refused('studio_midi_ops', { songId: 'demo', track: 'keys', op: 'transpose', args: { semitones: 1 }, dry_run: true }, /dry_run/);
    // why and title say what a call is for on any tool, and change nothing it does.
    await ok('studio_song', { songId: 'demo', why: 'Looking first.' });
  });
});

test('midi_ops refuses options its operation does not have', async () => {
  await withStudio(async ({ refused }) => {
    await refused('studio_midi_ops', { songId: 'demo', track: 'keys', op: 'humanize', args: { amount: 0 } }, /amount/, /vel_jitter/);
    await refused('studio_midi_ops', { songId: 'demo', track: 'keys', op: 'transpose', args: { semitones: 1, bar: [9, 12] } }, /\bbar\b/, /bars/);
    await refused('studio_action', { action: 'midi.ops', args: { id: 'demo', track: 'keys', op: 'merge', args: { bars: [1, 2] } } }, /bars/, /tracks/);
  });
});

test('midi_ops takes bars counted from 1 and changes only the notes that start in them', async () => {
  await withStudio(async ({ ok, read, refused }) => {
    const before = await read();
    const inside = (note) => note.start_beat >= 8 * 4 && note.start_beat < 12 * 4;
    await ok('studio_midi_ops', { songId: 'demo', track: 'keys', op: 'transpose', args: { semitones: 2, bars: [9, 12] } });
    let after = await read();
    assert.deepEqual(after.map((n) => n.pitch), before.map((n) => (inside(n) ? 62 : 60)));

    await ok('studio_midi_ops', { songId: 'demo', track: 'keys', op: 'quantize', args: { grid: 1, strength: 1, bars: [9, 12] } });
    after = await read();
    for (const [index, note] of after.entries()) {
      assert.equal(note.start_beat, inside(before[index]) ? Math.round(before[index].start_beat) : before[index].start_beat, 'note ' + index);
    }

    const quantized = after;
    await ok('studio_midi_ops', { songId: 'demo', track: 'keys', op: 'humanize', args: { timing_beats: 0, vel_jitter: 20, bars: 2 } });
    after = await read();
    const second = (note) => note.start_beat >= 4 && note.start_beat < 8;
    assert.ok(after.some((n, i) => second(n) && n.velocity !== quantized[i].velocity), 'bar 2 was humanized');
    assert.deepEqual(after.filter((n) => !second(n)), quantized.filter((n) => !second(n)), 'other bars stayed');

    await refused('studio_midi_ops', { songId: 'demo', track: 'keys', op: 'transpose', args: { semitones: 1, bars: [9, 40] } }, /16/);
    await refused('studio_midi_ops', { songId: 'demo', track: 'keys', op: 'transpose', args: { semitones: 1, bars: [1, 2], from_bar: 0 } }, /bars/);
    // Scripts keep their positions from 0.
    const was = await read();
    await ok('studio_midi_ops', { songId: 'demo', track: 'keys', op: 'transpose', args: { semitones: 1, from_bar: 0, to_bar: 1 } });
    assert.deepEqual((await read()).map((n) => n.pitch), was.map((n) => n.pitch + (n.start_beat < 4 ? 1 : 0)));
  });
});

test('a loop takes bars counted from 1', async () => {
  await withStudio(async ({ ok, root }) => {
    await ok('studio_action', { action: 'song.loop', args: { id: 'demo', loop: { enabled: true, bars: [3, 4] } } });
    const loop = JSON.parse(await readFile(join(root, 'song.json'), 'utf8')).loop;
    assert.equal(loop.start_bar, 2);
    assert.equal(loop.end_bar, 4);
  });
});

test('every field Studio reads for an action is one the action takes', () => {
  for (const [action, args] of [
    ['get.peaks', { id: 'a', tag: 'studio', kind: 'raw', name: 'keys', file: 'x.wav', buckets: 100 }],
    ['get.analyze', { id: 'a', tag: 'studio', kind: 'raw', name: 'keys', file: 'x.wav' }],
    ['track.engine', { id: 'a', track: 'keys', type: 'strings', name: 'recorded', preset: null, path: '', params: {}, bank: 'x', tuning: 'standard', settings: {}, branch: 'x', expect_revision: '0' }],
    ['midi', { id: 'a', track: 'keys', notes: [], cc: [], wheel: [], ticks_per_beat: 960, beforeNotes: 0, base: 'x', expect_file_sha: 'x', choice: 'mine' }],
    ['batch.plan', { id: 'a', folder: '/x', limit: 3 }],
    ['compare', { id: 'a', action: 'status', local: true }],
    ['tools.keep', { id: 'a', proposal: 'p', drop: [], why: 'x' }],
    ['get.song', { id: 'a', detail: true }],
  ]) assert.doesNotThrow(() => endpoint(action, args), action);
});
