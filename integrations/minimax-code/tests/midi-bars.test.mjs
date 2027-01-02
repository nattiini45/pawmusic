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

test('studio_write_midi writes optional cc and wheel, defaults ch and track, preserves omitted controllers, and refuses bars', async () => {
  const temp = await tempDir('paw-midi-cc-');
  const notes = [
    { start_beat: 0, dur_beat: 2, pitch: 60, velocity: 90 },
    { start_beat: 2, dur_beat: 2, pitch: 64, velocity: 96 },
  ];
  const root = await makeSong({ python, root: join(temp, 'song'), bars: 4, tracks: [{ id: 'keys', notes }] });
  const dataDir = join(temp, 'data');
  const studio = await startStudio({ dataDir, engine: repoRoot, songs: [{ id: 'demo', dir: root }], python });
  const mcp = startMcp({ mcpData: dataDir });
  const call = async (name, args) => {
    const result = (await mcp.request('tools/call', { name, arguments: args })).result;
    const text = result.content[0].text;
    return { isError: result.isError, text, data: result.isError ? null : JSON.parse(text) };
  };
  const saved = async () => (await get(studio.base, '/api/midi?id=demo&track=keys&fresh=1')).data.to_json;
  const payloadNotes = [
    { beat: 0, dur: 2, pitch: 60, vel: 90 },
    { beat: 2, dur: 2, pitch: 64, vel: 96 },
  ];
  try {
    // Write both cc and wheel without ch/track; both default to 0.
    const both = await call('studio_write_midi', {
      songId: 'demo',
      track: 'keys',
      notes: payloadNotes,
      cc: [
        { beat: 0, control: 64, value: 127 },
        { beat: 4, control: 64, value: 0 },
      ],
      wheel: [
        { beat: 2, pitch: 2048 },
        { beat: 3.5, pitch: 0 },
      ],
    });
    assert.equal(both.isError, false, both.text);
    const afterBoth = await saved();
    assert.deepEqual(afterBoth.cc, [
      { beat: 0, ch: 0, track: 0, control: 64, value: 127 },
      { beat: 4, ch: 0, track: 0, control: 64, value: 0 },
    ]);
    assert.deepEqual(afterBoth.wheel, [
      { beat: 2, ch: 0, track: 0, pitch: 2048 },
      { beat: 3.5, ch: 0, track: 0, pitch: 0 },
    ]);

    // Replacing only cc keeps existing wheel intact.
    const onlyCc = await call('studio_write_midi', {
      songId: 'demo',
      track: 'keys',
      notes: payloadNotes,
      cc: [{ beat: 0, control: 11, value: 100 }],
    });
    assert.equal(onlyCc.isError, false, onlyCc.text);
    const afterCc = await saved();
    assert.deepEqual(afterCc.cc, [{ beat: 0, ch: 0, track: 0, control: 11, value: 100 }]);
    assert.deepEqual(afterCc.wheel, afterBoth.wheel);

    // Writing notes without cc or wheel preserves both existing controller lists.
    const notesOnly = await call('studio_write_midi', {
      songId: 'demo',
      track: 'keys',
      notes: [{ beat: 0, dur: 4, pitch: 62, vel: 88 }],
    });
    assert.equal(notesOnly.isError, false, notesOnly.text);
    const afterNotes = await saved();
    assert.deepEqual(afterNotes.cc, afterCc.cc);
    assert.deepEqual(afterNotes.wheel, afterBoth.wheel);

    // Combining cc or wheel with bars is refused and leaves the track unchanged.
    const withBars = await call('studio_write_midi', {
      songId: 'demo',
      track: 'keys',
      bars: 1,
      notes: [{ beat: 0, dur: 2, pitch: 60, vel: 90 }],
      cc: [{ beat: 0, control: 64, value: 127 }],
    });
    assert.equal(withBars.isError, true);
    assert.match(withBars.text, /cannot be combined with bars/i);
    assert.deepEqual(await saved(), afterNotes);

    // Unknown fields inside cc are refused before running.
    const stray = await call('studio_write_midi', {
      songId: 'demo',
      track: 'keys',
      notes: payloadNotes,
      cc: [{ beat: 0, control: 64, value: 127, cc_num: 64 }],
    });
    assert.equal(stray.isError, true);
    assert.match(stray.text, /cc_num/);
    assert.deepEqual(await saved(), afterNotes);
  } finally {
    await mcp.close();
    await studio.close();
    await cleanup(temp);
  }
});
