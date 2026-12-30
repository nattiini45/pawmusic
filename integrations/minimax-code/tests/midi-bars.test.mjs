// An agent changes some bars of a track without reading or sending the rest of it.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { test } from 'node:test';
import { cleanup, findPython, get, makeSong, repoRoot, startMcp, startStudio, tempDir } from './_harness.mjs';

const python = findPython();

test('notes are read and replaced by bars, and the rest of the track stays', async () => {
  const temp = await tempDir('paw-midi-bars-');
  // 16 bars of 4/4 with one note on every beat.
  const notes = Array.from({ length: 64 }, (_, beat) => ({ start_beat: beat, dur_beat: 0.5, pitch: 48 + (beat % 24), velocity: 90 }));
  const root = await makeSong({ python, root: join(temp, 'song'), bars: 16, tracks: [{ id: 'keys', notes }] });
  const dataDir = join(temp, 'data');
  const studio = await startStudio({ dataDir, engine: repoRoot, songs: [{ id: 'demo', dir: root }], python });
  const mcp = startMcp({ mcpData: dataDir });
  const call = async (name, args) => {
    const result = (await mcp.request('tools/call', { name, arguments: args })).result;
    const text = result.content[0].text;
    return { isError: result.isError, text, data: result.isError ? null : JSON.parse(text) };
  };
  const action = (name, args) => call('studio_action', { action: name, args });
  const saved = async () => (await get(studio.base, '/api/midi?id=demo&track=keys&fresh=1')).data;
  const rows = (read) => read.to_json.notes.map((n) => [n.start_beat, n.dur_beat, n.pitch, n.velocity]);
  try {
    const whole = await saved();
    const part = await action('get.midi', { id: 'demo', track: 'keys', bars: [9, 12] });
    assert.equal(part.isError, false, part.text);
    assert.deepEqual(part.data.bars, [9, 12]);
    assert.deepEqual(part.data.beats, [32, 48]);
    assert.equal(part.data.notes_total, 64);
    assert.deepEqual(part.data.to_json.notes.map((n) => n.start_beat), Array.from({ length: 16 }, (_, i) => 32 + i));
    assert.equal(part.data.file_sha, whole.file_sha);

    // Change one note, leave one out, keep the others.
    const sent = part.data.to_json.notes.slice(1).map((n) => ({ beat: n.start_beat, dur: n.dur_beat, pitch: n.pitch, vel: n.velocity }));
    sent[0].vel = 40;
    const write = await call('studio_write_midi', { songId: 'demo', track: 'keys', bars: [9, 12], base: part.data.file_sha, notes: sent });
    assert.equal(write.isError, false, write.text);
    assert.deepEqual([write.data.notes_in_bars, write.data.notes_total], [15, 63]);
    assert.deepEqual(write.data.changed.added.map((n) => [n.beat, n.vel]), [[33, 40]]);
    assert.deepEqual(write.data.changed.removed.map((n) => n.beat), [32, 33]);
    const after = await saved();
    const expected = rows(whole).filter(([beat]) => beat !== 32).map((row) => (row[0] === 33 ? [33, row[1], row[2], 40] : row));
    assert.deepEqual(rows(after), expected);

    // A note that starts outside the named bars is refused and nothing is written.
    const outside = await call('studio_write_midi', { songId: 'demo', track: 'keys', bars: 9, notes: [{ beat: 0, dur: 1, pitch: 60, vel: 90 }] });
    assert.equal(outside.isError, true);
    assert.match(outside.text, /With bars 9 to 9, everything sent must start from beat 32/);
    assert.deepEqual(rows(await saved()), rows(after));

    const moved = await action('midi.ops', { id: 'demo', track: 'keys', op: 'transpose', args: { semitones: 2, bars: 1 } });
    assert.equal(moved.isError, false, moved.text);
    assert.equal(moved.data.notes, undefined);
    assert.equal(moved.data.changed_count, 4);
    assert.equal(moved.data.notes_total, 63);
    assert.deepEqual(moved.data.changed.added.map((n) => n.pitch), [50, 51, 52, 53]);
  } finally {
    await mcp.close();
    await studio.close();
    await cleanup(temp);
  }
});
